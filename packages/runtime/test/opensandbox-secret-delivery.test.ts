/**
 * Secret references and credential profiles on OpenSandbox (docs/secrets.md).
 *
 * The real OpenSandbox SDK adapters (commands and files) talk HTTP to an
 * emulator of execd's wire API that is backed by this host's filesystem and
 * `bash`, so every assertion is about what the provider actually receives:
 * the value travels only in the body of a file upload, lands as a 0600 file
 * in a 0700 directory outside the workspace, reaches the command's process,
 * and is gone afterwards. The emulator follows the execd build the OpenSandbox
 * stack pins (v1.0.21): an upload is created with the process umask and its
 * mode is applied afterwards, a directory mode applies only to a directory
 * the request creates, the entries of one directory request have no fixed
 * order, a rename refuses an existing destination, and a mode is the decimal
 * digits of the octal value. The box's `/workspace` and private root live
 * under a temporary directory of each emulator, so a test never reads,
 * changes or removes this host's own `/tmp/opengeni-private`. Every value
 * here is fake.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Tool } from "@openai/agents";
import { shell } from "@openai/agents/sandbox";
import {
  DefaultAdapterFactory,
  type AdapterFactory,
  type CreateSandboxRequest,
} from "@alibaba-group/opensandbox";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { EffectiveCredentialProfile, SecretPrincipal } from "@opengeni/contracts";
import { createStaticSecretResolver } from "@opengeni/vaults/testing";
import { OpenSandboxClient, type OpenSandboxSession } from "../src/sandbox";
import { createCredentialEnvironment } from "../src/sandbox/credential-profile-delivery";
import { RoutingSandboxSession } from "../src/sandbox/routing/routing-session";
import { SECRET_FILE_ROOT, secretScopeFor } from "../src/sandbox/secret-delivery";
import {
  createTurnToolCancellationController,
  wrapCapabilityToolsForTurnCancellation,
} from "../src/sandbox/turn-tool-cancellation";

const IMAGE = `registry.example.com/opengeni@sha256:${"a".repeat(64)}`;
const CANARY = "OGCANARY-osb-41c7 'single' \"double\" $HOME `id` $(id) \\ * {a,b}\nsecond line ";
const TOKEN = "ghp_fakeOpenSandboxProfile0001";
/** A secret reference, assembled so no tool on the way resolves it early. */
const ref = (path: string, kind = "secret") => ["{", `{${kind}:`, path, "}}"].join("");
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
/** GNU and BSD spell the hashing tool differently. */
const HASH = "{ sha256sum 2>/dev/null || shasum -a 256; }";
const LEDGER_DIRECTORY = "/tmp/opengeni-private/secret-ledger";
/** The box paths the emulator keeps under its own temporary directory. */
const BOX_ROOTS = ["/workspace", "/tmp/opengeni-private"] as const;
const modeOf = (path: string) => (statSync(path).mode & 0o777).toString(8);
/** execd reads the decimal digits of a mode as octal. */
const execdMode = (mode: unknown) => Number.parseInt(String(mode), 8);

type RecordedRequest = {
  method: string;
  /** Path and query, as execd's access log would print it. */
  url: string;
  headers: string;
  /** Body of every request except an upload's file part. */
  body: string;
};
type RecordedUpload = {
  path: string;
  mode: unknown;
  bytes: Uint8Array;
  /** Mode of the directory at the moment the bytes landed. */
  directoryMode: string;
  /** Mode the file had before execd applied the requested one. */
  createdMode: string;
};
type RecordedCommand = { command: string; envs: Record<string, string>; cwd: string };

/** execd's HTTP API for commands, files and directories, on this host. */
class HostExecd {
  readonly requests: RecordedRequest[] = [];
  readonly uploads: RecordedUpload[] = [];
  readonly commands: RecordedCommand[] = [];
  /** Holds this box's `/workspace` and private root. */
  private readonly root = mkdtempSync(join(tmpdir(), "opengeni-opensandbox-secret-test-"));
  readonly workspace = join(this.root, "workspace");
  /** Runs when a command arrives, before it starts. */
  onCommand: ((command: string) => void) | null = null;
  /** Runs once an upload's bytes are on disk, before its response. */
  onUpload: ((path: string) => void) | null = null;
  /** Fail the next uploads with a provider error. */
  failUploads = 0;
  /** Commit the next renames, then answer them with a provider error, as
   * when a proxy drops execd's response. */
  loseMoveResponses = 0;
  /** Fail the next renames before execd handles them, as when a proxy
   * rejects the request. */
  failMovesBeforeCommit = 0;
  private executions = 0;
  private readonly server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => await this.handle(request),
  });

  constructor() {
    mkdirSync(this.workspace);
    mkdirSync(join(this.root, "tmp"));
  }

  get origin(): string {
    return this.server.url.origin;
  }

  async close(): Promise<void> {
    await this.server.stop(true);
    rmSync(this.root, { recursive: true, force: true });
  }

  /** The host path of a path in the box. The box's own `/tmp` is a plain
   * directory, as in the sandbox image (this host's may be a link). */
  host(path: string): string {
    if (path === "/tmp") return join(this.root, "tmp");
    for (const box of BOX_ROOTS) {
      if (path === box || path.startsWith(`${box}/`)) {
        return join(this.root, box, path.slice(box.length));
      }
    }
    return path;
  }

  /** Box paths in text that runs on this host (command text, environment,
   * uploaded env files), and the way back for what the command prints. */
  private toHost(text: string): string {
    return BOX_ROOTS.reduce((out, box) => out.split(box).join(join(this.root, box)), text);
  }

  private toBox(text: string): string {
    return BOX_ROOTS.reduce((out, box) => out.split(join(this.root, box)).join(box), text);
  }

  private failure(status: number, message: string): Response {
    return Response.json({ code: "RUNTIME_ERROR", message }, { status });
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    const record = (body: string) =>
      this.requests.push({
        method: request.method,
        url: `${url.pathname}${url.search}`,
        headers: JSON.stringify([...request.headers]),
        body,
      });
    if (route === "GET /ping") return new Response("pong");
    if (route === "POST /files/upload") {
      const form = await request.formData();
      const metadata = JSON.parse(await (form.get("metadata") as File).text()) as {
        path: string;
        mode?: unknown;
      };
      record(JSON.stringify(metadata));
      if (this.failUploads > 0) {
        this.failUploads -= 1;
        return this.failure(500, "error copying file");
      }
      const bytes = new Uint8Array(await (form.get("file") as File).arrayBuffer());
      const path = this.host(metadata.path);
      mkdirSync(dirname(path), { recursive: true });
      // An env file names secret files by their box paths, which the host's
      // bash must find under this emulator's root.
      writeFileSync(
        path,
        metadata.path.includes("/env-") ? this.toHost(new TextDecoder().decode(bytes)) : bytes,
        { mode: 0o777 },
      );
      this.uploads.push({
        path: metadata.path,
        mode: metadata.mode,
        bytes,
        directoryMode: modeOf(dirname(path)),
        createdMode: modeOf(path),
      });
      if (metadata.mode) chmodSync(path, execdMode(metadata.mode));
      this.onUpload?.(metadata.path);
      return Response.json({});
    }
    const text =
      request.method === "GET" || request.method === "DELETE" ? "" : await request.text();
    record(text);
    try {
      if (route === "POST /directories") {
        // No fixed order within one request, as in execd.
        for (const [path, permission] of Object.entries(
          JSON.parse(text) as Record<string, { mode?: unknown }>,
        ).reverse()) {
          const directory = this.host(path);
          const existed = existsSync(directory);
          mkdirSync(directory, { recursive: true });
          if (!existed && permission.mode) chmodSync(directory, execdMode(permission.mode));
        }
        return Response.json({});
      }
      if (route === "POST /files/permissions") {
        for (const [path, permission] of Object.entries(
          JSON.parse(text) as Record<string, { mode?: unknown }>,
        )) {
          if (!existsSync(this.host(path))) return this.failure(500, "no such file or directory");
          if (permission.mode) chmodSync(this.host(path), execdMode(permission.mode));
        }
        return Response.json({});
      }
      if (route === "POST /files/mv") {
        if (this.failMovesBeforeCommit > 0) {
          this.failMovesBeforeCommit -= 1;
          return this.failure(502, "upstream connection refused");
        }
        for (const item of JSON.parse(text) as Array<{ src: string; dest: string }>) {
          if (!existsSync(this.host(item.src))) return this.failure(404, "source path not found");
          if (existsSync(this.host(item.dest))) {
            return this.failure(500, "destination path already exists");
          }
          renameSync(this.host(item.src), this.host(item.dest));
          if (this.loseMoveResponses > 0) {
            this.loseMoveResponses -= 1;
            return this.failure(502, "upstream connection reset");
          }
        }
        return Response.json({});
      }
      if (route === "DELETE /files") {
        for (const path of url.searchParams.getAll("path"))
          rmSync(this.host(path), { force: true });
        return Response.json({});
      }
      if (route === "DELETE /directories") {
        for (const path of url.searchParams.getAll("path")) {
          rmSync(this.host(path), { recursive: true, force: true });
        }
        return Response.json({});
      }
      if (route === "GET /files/info") {
        const info: Record<string, unknown> = {};
        for (const path of url.searchParams.getAll("path")) {
          if (!existsSync(this.host(path))) return this.failure(404, "file not found");
          const stat = lstatSync(this.host(path));
          info[path] = {
            path,
            type: stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "directory" : "file",
            size: stat.size,
            mode: Number((stat.mode & 0o777).toString(8)),
            owner: "",
            group: "",
            modified_at: stat.mtime.toISOString(),
            created_at: stat.birthtime.toISOString(),
          };
        }
        return Response.json(info);
      }
      if (route === "POST /command") {
        const body = JSON.parse(text) as {
          command: string;
          cwd?: string;
          envs?: Record<string, string>;
        };
        this.commands.push({
          command: body.command,
          envs: body.envs ?? {},
          cwd: body.cwd ?? "",
        });
        this.onCommand?.(body.command);
        const id = `exec-${++this.executions}`;
        const child = Bun.spawn(["bash", "-c", this.toHost(body.command)], {
          cwd: this.host(body.cwd ?? "/workspace"),
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: this.workspace,
            ...Object.fromEntries(
              Object.entries(body.envs ?? {}).map(([name, value]) => [name, this.toHost(value)]),
            ),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text().then((output) => this.toBox(output)),
          new Response(child.stderr).text().then((output) => this.toBox(output)),
          child.exited,
        ]);
        const event = (value: Record<string, unknown>) =>
          `data: ${JSON.stringify({ timestamp: Date.now(), ...value })}\n\n`;
        return new Response(
          event({ type: "init", text: id }) +
            (stdout ? event({ type: "stdout", text: stdout }) : "") +
            (stderr ? event({ type: "stderr", text: stderr }) : "") +
            (exitCode === 0
              ? ""
              : event({
                  type: "error",
                  error: {
                    ename: "CommandExecutionError",
                    evalue: String(exitCode),
                    traceback: [],
                  },
                })) +
            event({ type: "execution_complete", execution_time: 1 }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
    } catch (error) {
      return this.failure(500, error instanceof Error ? error.message : "failed");
    }
    return this.failure(404, `unexpected fixture request ${route}`);
  }
}

/** Lifecycle is a fixture; commands and files are the SDK's own adapters,
 * talking to the execd at `origin`. */
function execdAdapterFactory(origin: string): AdapterFactory {
  const sandbox = () => ({
    id: "sbx-secret",
    image: { uri: IMAGE },
    entrypoint: ["tail", "-f", "/dev/null"],
    metadata: {},
    extensions: {},
    status: { state: "Running" },
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  });
  const lifecycle = {
    createSandbox: async (_request: CreateSandboxRequest) => sandbox(),
    getSandbox: async () => sandbox(),
    deleteSandbox: async () => undefined,
    renewSandboxExpiration: async (_id: string, request: { expiresAt: string }) => ({
      expiresAt: new Date(request.expiresAt),
    }),
    getSandboxEndpoint: async () => ({ endpoint: new URL(origin).host, headers: {} }),
    invalidateEndpointCache() {},
  };
  const defaults = new DefaultAdapterFactory();
  return {
    createLifecycleStack: () => ({ sandboxes: lifecycle as never }),
    createEgressStack: (options) => defaults.createEgressStack(options),
    createExecdStack: (options) => defaults.createExecdStack({ ...options, execdBaseUrl: origin }),
  };
}

const execds: HostExecd[] = [];
// Closing an emulator removes its box, ledger files included.
afterEach(async () => {
  await Promise.all(execds.splice(0).map(async (execd) => await execd.close()));
});

function profileOf(entries: Array<[string, string]>): EffectiveCredentialProfile {
  return {
    entries: entries.map(([name, reference]) => ({
      name,
      reference,
      source: { scope: "workspace" as const, sessionId: null },
    })),
    gitHelper: false,
  };
}

/** A real `OpenSandboxSession` on the execd at `origin`, behind the routing
 * session and the model-facing `exec_command` wrapper. */
async function openSession(
  origin: string,
  options: {
    values?: Record<string, string>;
    profile?: EffectiveCredentialProfile;
  } = {},
) {
  const session: OpenSandboxSession = await new OpenSandboxClient({
    baseUrl: "https://opensandbox.example.test",
    apiKey: "fake-opensandbox-api-key",
    image: IMAGE,
    ttlSeconds: 60,
    useServerProxy: true,
    readyTimeoutSeconds: 5,
    resourceLimits: { cpu: "1", memory: "1Gi" },
    resourceRequests: { cpu: "250m", memory: "512Mi" },
    adapterFactory: execdAdapterFactory(origin),
  }).create();
  const routing = new RoutingSandboxSession({
    readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
    resolveActiveBackend: async () => ({
      session: session as never,
      sandboxId: null,
      kind: "opensandbox",
      leaseEpoch: 1,
      providerInstanceId: "sbx-secret",
      activeEpoch: 0,
    }),
    beforeMutation: async () => ({}),
    afterMutation: async () => undefined,
    adoptProcessAsBackgroundCommand: async () => undefined,
  });
  await routing.prime();
  // An attempt of its own, so its private directory is not shared with any
  // other test process on this host.
  const principal: SecretPrincipal = {
    kind: "attempt",
    accountId: "00000000-0000-4000-8000-000000000001",
    workspaceId: "00000000-0000-4000-8000-000000000002",
    sessionId: "00000000-0000-4000-8000-000000000003",
    turnId: "00000000-0000-4000-8000-000000000004",
    attemptId: crypto.randomUUID(),
    executionGeneration: 1,
  };
  const values = options.values ?? {
    Canary: CANARY,
    Plain: "plain-osb-value",
    Big: "x".repeat(101 * 1024),
    "cloud-auth/GITHUB_TOKEN/value": TOKEN,
  };
  const resolver = createStaticSecretResolver(values, { principal });
  const scopeDir = `${SECRET_FILE_ROOT}/${secretScopeFor(resolver)}`;
  const controller = createTurnToolCancellationController(undefined, {
    secretResolver: resolver,
    ...(options.profile
      ? {
          credentials: createCredentialEnvironment({
            resolver,
            load: async () => options.profile!,
          }),
        }
      : {}),
  });
  const capability = shell();
  wrapCapabilityToolsForTurnCancellation(capability as never, controller);
  const exec = (
    capability
      .clone()
      .bind(routing as never)
      .tools() as Tool<unknown>[]
  ).find(
    (tool): tool is Extract<Tool<unknown>, { type: "function" }> =>
      tool.type === "function" && tool.name === "exec_command",
  )!;
  const inputs: string[] = [];
  async function run(cmd: string): Promise<string> {
    const input = JSON.stringify({ cmd, tty: false, yield_time_ms: 10_000 });
    inputs.push(input);
    return (await exec.invoke({} as never, input, {
      toolCall: { callId: `call_${crypto.randomUUID()}` },
    } as never)) as string;
  }
  return { session, routing, resolver, controller, values, scopeDir, inputs, run };
}

async function harness(options: Parameters<typeof openSession>[1] = {}) {
  const execd = new HostExecd();
  execds.push(execd);
  const opened = await openSession(execd.origin, options);
  /** Uploads into this attempt's private directory (not the ledger's). */
  const scopeUploads = () =>
    execd.uploads.filter((upload) => upload.path.startsWith(opened.scopeDir));
  /** Everything the provider received outside an upload's file part. */
  const providerText = () =>
    execd.requests.map((request) => `${request.url}\n${request.headers}\n${request.body}`);
  /** The host path of a path in the box. */
  const host = (path: string) => execd.host(path);
  return { ...opened, execd, scopeUploads, providerText, host };
}

function expectNoValue(texts: readonly string[], ...values: string[]): void {
  for (const text of texts) {
    for (const value of ["OGCANARY", ...values]) expect(text.includes(value)).toBe(false);
  }
}

describe("secret references on OpenSandbox", () => {
  test("the value reaches the command and travels only as an uploaded private file", async () => {
    const h = await harness();
    const command = `printf %s "${ref("Canary")}" | ${HASH}`;
    const output = await h.run(command);
    expect(output).toContain(sha256(CANARY));
    // The model-visible result, the stored arguments and every request the
    // provider logs or can record hold the reference or a variable name.
    expectNoValue([output]);
    expect(JSON.parse(h.inputs[0]!).cmd).toBe(command);
    expect(h.execd.commands).toHaveLength(1);
    const sent = h.execd.commands[0]!;
    expect(sent.command).toContain('printf %s "${OPENGENI_SECRET_0}"');
    expect(sent.command).toContain(`if . '${h.scopeDir}/env-`);
    expect(sent.cwd).toBe("/workspace");
    expectNoValue([sent.command, JSON.stringify(sent.envs)]);
    expectNoValue(h.providerText());
    // The one carrier: the body of one upload, sent as a 0600 file.
    const uploads = h.scopeUploads();
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.mode).toBe(600);
    expect(new TextDecoder().decode(uploads[0]!.bytes)).toContain("OGCANARY");
    expect(h.resolver.calls).toEqual([
      { refs: [ref("Canary")], use: expect.objectContaining({ surface: "shell" }) },
    ]);
  }, 60_000);

  test("every quoting context delivers the exact bytes", async () => {
    const h = await harness();
    const output = await h.run(
      [
        `a=${ref("Canary")}`,
        `b='${ref("Canary")}'`,
        `c="pre-${ref("Plain")}-post"`,
        `printf "%s|%s|%s" "$a" "$b" "$c" | ${HASH}`,
      ].join("\n"),
    );
    expect(output).toContain(sha256(`${CANARY}|${CANARY}|pre-plain-osb-value-post`));
    expectNoValue(h.providerText(), "plain-osb-value");
  }, 60_000);

  test("the env file is 0600 in a 0700 directory and gone after success and failure", async () => {
    const h = await harness();
    const atStart: Array<{ file: string; mode: string; directoryMode: string }> = [];
    h.execd.onCommand = (command) => {
      const file = /\. '([^']+\/env-[0-9a-f-]+)'/.exec(command)?.[1];
      if (file) {
        const onHost = h.host(file);
        atStart.push({
          file: onHost,
          mode: modeOf(onHost),
          directoryMode: modeOf(dirname(onHost)),
        });
      }
    };
    await h.run(`true ${ref("Plain")}`);
    const failed = await h.run(`printf %s ${ref("Plain")} >/dev/null; exit 7`);
    expect(failed).toContain("Process exited with code 7");
    expect(atStart).toHaveLength(2);
    for (const entry of atStart) {
      expect(entry.mode).toBe("600");
      expect(entry.directoryMode).toBe("700");
      expect(existsSync(entry.file)).toBe(false);
    }
    // execd creates an upload with its umask before it applies the mode, so
    // the directory was already private when the bytes arrived.
    for (const upload of h.scopeUploads()) {
      expect(upload.directoryMode).toBe("700");
      expect(upload.mode).toBe(600);
    }
    // Nothing is left on disk: no env file, no temporary upload name.
    expect(readdirSync(h.host(h.scopeDir))).toEqual([]);
    expect(modeOf(dirname(h.host(h.scopeDir)))).toBe("700");
    await h.routing.clearSecretFilesForAttempt();
    expect(existsSync(h.host(h.scopeDir))).toBe(false);
  }, 60_000);

  test("a secretfile is a 0600 file that an identical redelivery keeps in place", async () => {
    const h = await harness();
    const command = `f=${ref("Canary", "secretfile")}; ${HASH} < "$f"; echo "path=$f"`;
    const first = await h.run(command);
    expect(first).toContain(sha256(CANARY));
    const path = /path=(\S+)/.exec(first)?.[1];
    expect(path?.startsWith(`${h.scopeDir}/`)).toBe(true);
    const onHost = h.host(path!);
    expect(modeOf(onHost)).toBe("600");
    expect(modeOf(h.host(h.scopeDir))).toBe("700");
    expect(readFileSync(onHost, "utf8")).toBe(CANARY);
    expectNoValue(h.providerText());
    const inode = statSync(onHost).ino;
    const sent = () => h.scopeUploads().filter((upload) => upload.path.startsWith(`${path}.`));
    expect(sent()).toHaveLength(1);

    // The same bytes again: the file is not uploaded, removed or renamed, so
    // a command that is reading it never finds it missing.
    await Promise.all([h.run(command), h.run(command)]);
    expect(sent()).toHaveLength(1);
    expect(statSync(onHost).ino).toBe(inode);
    expect(h.execd.requests.filter((request) => request.method === "DELETE")).toEqual([]);

    // New bytes for the same reference (a rotated value) replace the file.
    h.values.Canary = "OGCANARY-osb-rotated";
    const rotated = await h.run(command);
    expect(rotated).toContain(sha256("OGCANARY-osb-rotated"));
    expect(readFileSync(onHost, "utf8")).toBe("OGCANARY-osb-rotated");
    expect(modeOf(onHost)).toBe("600");
    expect(readdirSync(h.host(h.scopeDir))).toEqual([path!.slice(h.scopeDir.length + 1)]);

    // Attempt end removes the file and its directory.
    await h.controller.waitForQuiescence();
    await h.controller.clearSecretFiles!();
    expect(existsSync(onHost)).toBe(false);
    expect(existsSync(h.host(h.scopeDir))).toBe(false);
  }, 60_000);

  test("parallel first uses of one secretfile write it once", async () => {
    const h = await harness();
    const command = `${HASH} < ${ref("Canary", "secretfile")}`;
    const outputs = await Promise.all([h.run(command), h.run(command), h.run(command)]);
    for (const output of outputs) expect(output).toContain(sha256(CANARY));
    const files = h.scopeUploads().filter((upload) => !upload.path.includes("/env-"));
    expect(files).toHaveLength(1);
    expect(h.execd.requests.filter((r) => r.method === "DELETE")).toEqual([]);
  }, 60_000);

  test("a failed reference dispatches nothing, as on every other backend", async () => {
    const h = await harness();
    for (const [cmd, code] of [
      [`printf %s ${ref("Missing")}`, "not_found"],
      [`printf %s ${ref("Big")}`, "too_large"],
      [`printf %s ${ref("")}`, "invalid_reference"],
    ] as const) {
      const parsed = JSON.parse(await h.run(cmd)) as {
        error: string;
        failures: Array<{ code: string }>;
      };
      expect(parsed.error).toBe("secret_reference_error");
      expect(parsed.failures[0]?.code).toBe(code);
    }
    expect(h.execd.commands).toEqual([]);
    expect(h.execd.uploads).toEqual([]);
  }, 60_000);

  test("a command whose env file cannot be written is not run", async () => {
    const h = await harness();
    // The ledger write and the env file write both fail.
    h.execd.failUploads = 8;
    const outcome = await h.run(`printf '<%s>' ${ref("Canary")}`).then(
      (output) => output,
      (error: unknown) => String(error),
    );
    expect(outcome).toContain("Upload failed");
    expect(h.execd.commands).toEqual([]);
    expectNoValue([outcome, ...h.providerText()]);
    // The failed upload left nothing behind.
    const scopeDir = h.host(h.scopeDir);
    expect(existsSync(scopeDir) ? readdirSync(scopeDir) : []).toEqual([]);
  }, 60_000);
});

describe("credential profiles on OpenSandbox", () => {
  const profile = profileOf([["GH_TOKEN", ref("cloud-auth/GITHUB_TOKEN/value")]]);

  test("the variable reaches the process; command text, arguments and requests hold no value", async () => {
    const h = await harness({ profile });
    const command = `printf %s "$GH_TOKEN" | ${HASH}; printf '<%s>' "$OPENGENI_CREDENTIAL_PROFILE_VARS"`;
    const output = await h.run(command);
    expect(output).toContain(sha256(TOKEN));
    expect(output).toContain("<GH_TOKEN>");
    expect(output).not.toContain("[Note:");
    expect(JSON.parse(h.inputs[0]!).cmd).toBe(command);
    expect(h.execd.commands).toHaveLength(1);
    const sent = h.execd.commands[0]!;
    expect(sent.command).toContain(command);
    expect(sent.command).toContain(`if . '${h.scopeDir}/env-`);
    // Nothing is placed in the sandbox environment the provider keeps.
    expect(Object.keys(sent.envs)).not.toContain("GH_TOKEN");
    expectNoValue([output, ...h.providerText()], TOKEN);
    expect(h.scopeUploads()).toHaveLength(1);
    expect(readdirSync(h.host(h.scopeDir))).toEqual([]);
  }, 60_000);

  test("a variable the command sets itself wins", async () => {
    const h = await harness({ profile });
    const output = await h.run(`GH_TOKEN=command-own bash -c 'printf "<%s>" "$GH_TOKEN"'`);
    expect(output).toContain("<command-own>");
  }, 60_000);

  test("a profile that cannot be delivered never fails the command and is noted once", async () => {
    const h = await harness({ profile });
    h.execd.failUploads = 8;
    const first = await h.run('printf "<%s>" "${GH_TOKEN-unset}"');
    expect(first).toContain("<unset>");
    expect(first).toContain(
      "[Note: credential profile not applied: this sandbox could not receive it]",
    );
    const second = await h.run('printf "<%s>" "${GH_TOKEN-unset}"');
    expect(second).toContain("<unset>");
    expect(second).not.toContain("[Note:");
    expectNoValue(h.providerText(), TOKEN);
  }, 60_000);
});

describe("the OpenSandbox secret file write", () => {
  test("refuses any path outside a private directory before sending a byte", async () => {
    const h = await harness();
    const before = h.execd.requests.length;
    const content = new TextEncoder().encode("fake-value");
    for (const path of [
      "/workspace/secret",
      "secret",
      "/tmp/opengeni-private/secret",
      "/tmp/opengeni-private/secrets/../../../etc/secret",
      "/tmp/opengeni-private/secrets//double",
      "/tmp/opengeni-browserd/config/secret",
      "/tmp/opengeni-private-other/secrets/secret",
    ]) {
      await expect(h.session.writeSecretFile({ path, content })).rejects.toThrow(
        "OpenSandbox secret files must be written below a directory of /tmp/opengeni-private",
      );
    }
    await expect(
      h.session.writeSecretFile({
        path: `${h.scopeDir}/too-large`,
        content: new Uint8Array(16 * 1024 * 1024 + 1),
      }),
    ).rejects.toThrow("limited to");
    expect(h.execd.requests.length).toBe(before);
    expect(h.execd.uploads).toEqual([]);
  }, 60_000);

  test("restores a private directory the sandbox removed or opened up", async () => {
    const h = await harness();
    const content = new TextEncoder().encode("fake-value-one");
    const path = `${h.scopeDir}/file`;
    const scopeDir = h.host(h.scopeDir);
    await h.session.writeSecretFile({ path, content });
    expect(modeOf(scopeDir)).toBe("700");
    chmodSync(scopeDir, 0o755);
    await h.session.writeSecretFile({ path: `${h.scopeDir}/other`, content });
    expect(modeOf(scopeDir)).toBe("700");
    rmSync(scopeDir, { recursive: true, force: true });
    await h.session.writeSecretFile({ path, content });
    expect(modeOf(scopeDir)).toBe("700");
    expect(modeOf(h.host(path))).toBe("600");
    expect(readFileSync(h.host(path), "utf8")).toBe("fake-value-one");
    for (const upload of h.execd.uploads) expect(upload.directoryMode).toBe("700");
  }, 60_000);

  test("refuses a private directory the sandbox replaced with a link before sending a byte", async () => {
    const h = await harness();
    const content = new TextEncoder().encode("fake-value-one");
    // The private root is a link into the archived workspace.
    const redirected = join(h.execd.workspace, "redirected");
    mkdirSync(redirected);
    rmSync(h.host("/tmp/opengeni-private"), { recursive: true, force: true });
    symlinkSync(redirected, h.host("/tmp/opengeni-private"));
    const uploads = h.execd.uploads.length;
    await expect(
      h.session.writeSecretFile({ path: `${h.scopeDir}/file`, content }),
    ).rejects.toThrow("/tmp/opengeni-private is not a directory");
    expect(h.execd.uploads.length).toBe(uploads);
    expect(readdirSync(redirected)).toEqual([]);

    // A level replaced after an earlier delivery is refused the same way.
    rmSync(h.host("/tmp/opengeni-private"));
    await h.session.writeSecretFile({ path: `${h.scopeDir}/file`, content });
    rmSync(h.host(h.scopeDir), { recursive: true, force: true });
    symlinkSync(redirected, h.host(h.scopeDir));
    await expect(
      h.session.writeSecretFile({ path: `${h.scopeDir}/other`, content }),
    ).rejects.toThrow(`${h.scopeDir} is not a directory`);
    expect(h.execd.uploads.length).toBe(uploads + 1);
    expect(readdirSync(redirected)).toEqual([]);
  }, 60_000);

  test("a private directory swapped for a link during the upload leaves no file behind", async () => {
    const h = await harness();
    const content = new TextEncoder().encode("fake-value-one");
    const root = h.host("/tmp/opengeni-private");
    const moved = join(h.execd.workspace, "moved");
    // The bytes are on disk when the sandbox moves the private root into the
    // workspace and links it back, so the rename lands in the workspace.
    h.execd.onUpload = () => {
      h.execd.onUpload = null;
      renameSync(root, moved);
      symlinkSync(moved, root);
    };
    await expect(
      h.session.writeSecretFile({ path: `${h.scopeDir}/file`, content }),
    ).rejects.toThrow("/tmp/opengeni-private is not a directory");
    expect(readdirSync(join(moved, h.scopeDir.slice("/tmp/opengeni-private/".length)))).toEqual([]);
  }, 60_000);

  test("writes the leak guard's ledger file privately", async () => {
    const h = await harness();
    const path = `${LEDGER_DIRECTORY}/opensandbox-test-${crypto.randomUUID()}`;
    await h.routing.writeSecretLedger({ path, content: new TextEncoder().encode("ledger\n") });
    expect(modeOf(h.host(path))).toBe("600");
    expect(modeOf(h.host(LEDGER_DIRECTORY))).toBe("700");
  }, 60_000);

  test("a rename execd committed but whose response was lost counts as done", async () => {
    const h = await harness();
    const path = `${h.scopeDir}/file`;
    const encode = (text: string) => new TextEncoder().encode(text);
    const deletes = () => h.execd.requests.filter((request) => request.method === "DELETE");

    // First delivery: the rename lands, its response does not.
    h.execd.loseMoveResponses = 1;
    await h.session.writeSecretFile({ path, content: encode("fake-value-one") });
    expect(h.execd.loseMoveResponses).toBe(0);
    expect(readFileSync(h.host(path), "utf8")).toBe("fake-value-one");
    expect(modeOf(h.host(path))).toBe("600");
    expect(deletes()).toEqual([]);

    // New bytes: execd refuses the first rename (the old file is there), the
    // old file is removed, and the second rename lands with its response lost.
    h.execd.loseMoveResponses = 1;
    await h.session.writeSecretFile({ path, content: encode("fake-value-two") });
    expect(h.execd.loseMoveResponses).toBe(0);
    expect(readFileSync(h.host(path), "utf8")).toBe("fake-value-two");
    expect(
      deletes().map((request) =>
        new URL(request.url, "http://execd.test").searchParams.getAll("path"),
      ),
    ).toEqual([[path]]);
    expect(readdirSync(h.host(h.scopeDir))).toEqual(["file"]);

    // The same bytes again are recognised as delivered: nothing is sent.
    const uploads = h.execd.uploads.length;
    await h.session.writeSecretFile({ path, content: encode("fake-value-two") });
    expect(h.execd.uploads.length).toBe(uploads);
  }, 60_000);

  test("a rename that fails before execd handles it deletes no delivered file", async () => {
    const h = await harness();
    const path = `${h.scopeDir}/file`;
    const encode = (text: string) => new TextEncoder().encode(text);
    const deletedPaths = () =>
      h.execd.requests
        .filter((request) => request.method === "DELETE")
        .flatMap((request) =>
          new URL(request.url, "http://execd.test").searchParams.getAll("path"),
        );

    // First delivery, nothing at the target: the failure surfaces, only the
    // temporary file is removed, and no target delete is sent.
    h.execd.failMovesBeforeCommit = 1;
    await expect(
      h.session.writeSecretFile({ path, content: encode("fake-value-one") }),
    ).rejects.toThrow();
    expect(h.execd.failMovesBeforeCommit).toBe(0);
    expect(deletedPaths()).not.toContain(path);
    expect(readdirSync(h.host(h.scopeDir))).toEqual([]);

    // The next delivery lands.
    await h.session.writeSecretFile({ path, content: encode("fake-value-one") });
    expect(readFileSync(h.host(path), "utf8")).toBe("fake-value-one");

    // A file removed underneath a delivery (the attempt ended) and a rename
    // that fails before execd handles it: still no delete of the target.
    rmSync(h.host(path));
    h.execd.failMovesBeforeCommit = 1;
    await expect(
      h.session.writeSecretFile({ path, content: encode("fake-value-two") }),
    ).rejects.toThrow();
    expect(deletedPaths()).not.toContain(path);
    expect(readdirSync(h.host(h.scopeDir))).toEqual([]);
  }, 60_000);

  test("remembers secretfiles it delivered, never a per-command env file", async () => {
    const h = await harness();
    const command = `${HASH} < ${ref("Canary", "secretfile")}`;
    for (let index = 0; index < 3; index += 1) {
      expect(await h.run(command)).toContain(sha256(CANARY));
    }
    const delivered = (h.session as unknown as { deliveredSecretFiles: Map<string, unknown> })
      .deliveredSecretFiles;
    const remembered = [...delivered.keys()].filter((key) => key.startsWith(h.scopeDir));
    expect(remembered).toHaveLength(1);
    expect(remembered[0]).not.toContain("/env-");
    // Three env files were written, one per command, and none was remembered.
    const envUploads = h.scopeUploads().filter((upload) => upload.path.includes("/env-"));
    expect(envUploads).toHaveLength(3);
  }, 60_000);
});

/**
 * The same path against a real execd, for example the pinned image's binary in
 * a throwaway container with bash:
 *
 *   OPENGENI_TEST_OPENSANDBOX_EXECD_URL=http://127.0.0.1:<port> \
 *     bun test ./packages/runtime/test/opensandbox-secret-delivery.test.ts
 *
 * Everything is observed from inside the box, through commands.
 */
const liveExecd = process.env.OPENGENI_TEST_OPENSANDBOX_EXECD_URL?.trim();
describe.skipIf(!liveExecd)("secret delivery on a real execd", () => {
  const profile = profileOf([["GH_TOKEN", ref("cloud-auth/GITHUB_TOKEN/value")]]);

  test("references, a secretfile and a credential profile reach the command and leave nothing", async () => {
    const h = await openSession(liveExecd!, { profile });
    try {
      const referenced = await h.run(`printf %s "${ref("Canary")}" | sha256sum`);
      expect(referenced).toContain(sha256(CANARY));
      expectNoValue([referenced]);

      const profiled = await h.run('printf %s "$GH_TOKEN" | sha256sum');
      expect(profiled).toContain(sha256(TOKEN));
      expect(profiled).not.toContain("[Note:");

      const file = `f=${ref("Canary", "secretfile")}; stat -c 'file=%a:%U' "$f"; stat -c 'dir=%a' "$(dirname "$f")"; sha256sum < "$f"; echo "path=$f"`;
      const first = await h.run(file);
      expect(first).toContain("file=600:");
      expect(first).toContain("dir=700");
      expect(first).toContain(sha256(CANARY));
      const path = /path=(\S+)/.exec(first)?.[1];
      expect(path?.startsWith(`${h.scopeDir}/`)).toBe(true);
      const inode = async () =>
        /inode=(\d+)/.exec(await h.run(`stat -c 'inode=%i' '${path}'`))?.[1];
      const before = await inode();
      expect(before).toBeDefined();
      const again = await Promise.all([h.run(file), h.run(file)]);
      for (const output of again) expect(output).toContain(sha256(CANARY));
      expect(await inode()).toBe(before);

      h.values.Canary = "OGCANARY-osb-rotated";
      const rotated = await h.run(file);
      expect(rotated).toContain(sha256("OGCANARY-osb-rotated"));
      expect(rotated).toContain("file=600:");

      // Only the secretfile is left: no env file, no temporary upload name.
      const listing = await h.run(`ls -A '${h.scopeDir}'; stat -c 'root=%a' '${SECRET_FILE_ROOT}'`);
      expect(listing).toContain(path!.slice(h.scopeDir.length + 1));
      expect(listing).not.toContain("env-");
      expect(listing).not.toContain(".partial-");

      const failed = JSON.parse(await h.run(`printf %s ${ref("Missing")}`)) as { error: string };
      expect(failed.error).toBe("secret_reference_error");

      await h.controller.waitForQuiescence();
      await h.controller.clearSecretFiles!();
      expect(await h.session.pathExists(h.scopeDir)).toBe(false);
    } finally {
      await h.routing.clearSecretFilesForAttempt().catch(() => undefined);
      await h.session.close();
    }
  }, 120_000);
});
