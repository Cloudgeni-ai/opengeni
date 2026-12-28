// P4.4 — Channel-A structured services against a REAL creds-free local box.
//
// The unix_local backend runs in-process (no provider creds, no OpenAI key), so
// these tests exercise the FULL SandboxChannelAService over a real session:
// fsWrite/fsRead round-trip text + binary, fsList returns a coherent tree,
// git status/diff parse into structured hunks, terminal exec streams output. The
// parsers are also unit-tested in isolation (no box) for the porcelain/numstat/
// unified-diff shapes the Pierre diff consumes.

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  SandboxChannelAService,
  ChannelAFileSystemRouteChangedError,
  ChannelANotFoundError,
  ChannelAConflictError,
  ChannelAUnsupportedError,
  ChannelAValidationError,
  ChannelASymlinkPathError,
  ChannelAUnavailableError,
  createMockSelfhostedOpStream,
  MockAgentResponder,
  SelfhostedSession,
  parsePorcelainV2,
  parseNumstatZ,
  parseUnifiedPatch,
  stripExecBanner,
  parseExecBannerSessionId,
  parseExecBannerExitCode,
  isExecSessionLostBanner,
  WORKSPACE_TRANSFER_LOST_MESSAGE,
  workspaceTransferStalledMessage,
  workspaceTransferUnreachableMessage,
  workspaceTransferSettleScript,
  parseWorkspaceTransferReceipts,
  workspaceDestinationPathSha256,
  type ChannelASession,
} from "../src/sandbox";
import { createSandboxClientForBackend } from "../src/index";
import { createTurnToolCancellationController } from "../src/sandbox/turn-tool-cancellation";
import { SUPERVISED_STOP_KILL_AFTER_SECONDS } from "../src/sandbox/durable-shell-process";
import {
  executeSynchronousCommand,
  type SynchronousCommandPage,
} from "../src/sandbox/synchronous-command";
import { errorMessage } from "@opengeni/contracts/values";
import { WorkspaceTransferJobs, workspaceTransferStep } from "./support/workspace-transfer-fake";

const NUL = String.fromCharCode(0);

async function pendingAfterMicrotasks(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.finally(() => {
    settled = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  return !settled;
}

// These cases execute real filesystem, Git, and shell processes against a local
// sandbox. Their product-level commands retain tighter operation deadlines, while
// the file-scoped test ceiling leaves enough room for cleanup under a loaded CI
// host instead of canceling a live process at Bun's five-second unit default.
setDefaultTimeout(30_000);

type LiveLocalSession = ChannelASession & {
  closed: boolean;
  state: { workspaceRootPath: string };
  close: () => Promise<void>;
};

const liveSessions: LiveLocalSession[] = [];
const temporaryRoots: string[] = [];
const originalAgentsPython = process.env.OPENAI_AGENTS_PYTHON;

beforeAll(() => {
  if (originalAgentsPython !== undefined) return;
  const python = Bun.which("python3");
  if (python === null) {
    throw new Error("real local sandbox tests require a Python 3 executable");
  }
  // The local sandbox intentionally supplies a minimal child PATH. Give the
  // Agents SDK's host-side PTY bridge the absolute interpreter selected from
  // the test runner's PATH so these tests are portable to Nix hosts as well.
  process.env.OPENAI_AGENTS_PYTHON = python;
});

afterAll(() => {
  if (originalAgentsPython === undefined) delete process.env.OPENAI_AGENTS_PYTHON;
  else process.env.OPENAI_AGENTS_PYTHON = originalAgentsPython;
});

// Closing a session leaves a shell per command that waits this long before it
// kills what ignored the stop. Let the last of them finish, or CI reports them
// as leaked processes when this is the last file of a shard.
afterAll(async () => {
  await Bun.sleep(SUPERVISED_STOP_KILL_AFTER_SECONDS * 1_000 + 500);
}, 30_000);

async function makeBox(): Promise<{ session: LiveLocalSession; root: string }> {
  const settings = testSettings({ sandboxBackend: "local", webSearchEnabled: false });
  const client = createSandboxClientForBackend("local", settings) as unknown as {
    backendId: string;
    create: (m?: unknown) => Promise<LiveLocalSession>;
  };
  expect(client.backendId).toBe("unix_local");
  const session = await client.create({});
  liveSessions.push(session);
  return { session, root: session.state.workspaceRootPath };
}

function withPlacementPrivateStaging(session: LiveLocalSession): {
  session: ChannelASession;
  commands: string[];
  staged: Array<{ path: string; content: string }>;
} {
  const commands: string[] = [];
  const staged: Array<{ path: string; content: string }> = [];
  const wrapped = new Proxy(session as ChannelASession, {
    get(target, property, receiver) {
      if (property === "writePlacementPrivate") {
        return async (args: {
          path: string;
          content: string | Uint8Array;
          createParents?: boolean;
        }) => {
          if (args.createParents) mkdirSync(dirname(args.path), { recursive: true, mode: 0o700 });
          const content =
            typeof args.content === "string"
              ? args.content
              : Buffer.from(args.content).toString("utf8");
          staged.push({ path: args.path, content });
          await Bun.write(args.path, args.content);
          chmodSync(args.path, 0o600);
        };
      }
      if (property === "deletePlacementPrivate") {
        return async (path: string) => rmSync(path, { force: true });
      }
      if (property === "exec" || property === "execCommand") {
        const method = Reflect.get(target, property, target) as
          | ((args: { cmd: string }) => Promise<unknown>)
          | undefined;
        if (!method) return undefined;
        return async (args: { cmd: string }) => {
          commands.push(args.cmd);
          return await method.call(target, args);
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { session: wrapped, commands, staged };
}

afterEach(async () => {
  for (const s of liveSessions.splice(0)) {
    if (!s.closed) await s.close().catch(() => undefined);
  }
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function runFixtureCommand(root: string, command: string): void {
  const result = Bun.spawnSync(["/bin/bash", "-c", command], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `fixture command failed (${result.exitCode}): ${Buffer.from(result.stderr).toString("utf8")}`,
    );
  }
}

function requireHostExecutable(name: string): string {
  const executable = Bun.which(name);
  if (executable === null) {
    throw new Error(`Channel-A test requires ${name} on PATH`);
  }
  return executable;
}

function writeInvalidBytePath(path: Buffer, content: string): void {
  const python = requireHostExecutable("python3");
  const result = Bun.spawnSync(
    [
      python,
      "-c",
      "import base64, os, sys; p=base64.b64decode(sys.argv[1]); data=base64.b64decode(sys.argv[2]); fd=os.open(p, os.O_WRONLY|os.O_CREAT|os.O_TRUNC, 0o644); os.write(fd, data); os.close(fd)",
      path.toString("base64"),
      Buffer.from(content).toString("base64"),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) {
    throw new Error(`invalid-byte fixture write failed: ${Buffer.from(result.stderr).toString()}`);
  }
}

function makeModalLikeExecOnlySession(
  root: string,
  options: {
    pathPrefix?: string;
    beforeExec?: (
      args: Parameters<NonNullable<ChannelASession["execCommand"]>>[0],
    ) => void | Promise<void>;
    transformStdout?: (
      stdout: string,
      args: Parameters<NonNullable<ChannelASession["execCommand"]>>[0],
    ) => string;
    env?: Record<string, string>;
  } = {},
): {
  session: ChannelASession;
  truncatedResponses: () => number;
} {
  const retainedOutputChars = 1024 * 1024;
  let truncated = 0;
  // This host-shell facade is not a shipped provider adapter. Its trusted
  // receipts come from the actual child's separate pipes and terminal status,
  // never from its intentionally merged/capped human-facing banner.
  const pages = new Map<unknown, SynchronousCommandPage>();
  return {
    session: {
      getSynchronousCommandOutput: (raw) => pages.get(raw) ?? null,
      execCommand: async (args) => {
        await options.beforeExec?.(args);
        const child = Bun.spawn(["/bin/bash", "-c", args.cmd], {
          cwd: args.workdir ?? root,
          env: {
            ...process.env,
            ...options.env,
            // The production Modal image is Ubuntu/GNU. Keep this host-side
            // adapter faithful when the test runs on macOS/BSD.
            PATH: [
              options.pathPrefix,
              "/opt/homebrew/opt/coreutils/libexec/gnubin",
              process.env.PATH ?? "",
            ]
              .filter(Boolean)
              .join(":"),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [rawStdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        const stdout = options.transformStdout?.(rawStdout, args) ?? rawStdout;
        let output = [stdout, stderr]
          .filter((value) => value.length > 0)
          .map((value) => value.trimEnd())
          .join("\n");
        output += "\nmodal-like provider trailer";
        if (output.length > retainedOutputChars) {
          truncated += 1;
          const dropped = output.length - retainedOutputChars;
          output = `[...${dropped} characters truncated from process output...]\n${output.slice(
            -retainedOutputChars,
          )}`;
        }
        const receipt = [
          `Chunk ID: host-command-${crypto.randomUUID()}`,
          "Wall time: 0.0000 seconds",
          `Process exited with code ${exitCode}`,
          "Output:",
          output,
        ].join("\n");
        pages.set(receipt, { stdout, stderr, exitCode, wallTimeSeconds: 0 });
        return receipt;
      },
    },
    truncatedResponses: () => truncated,
  };
}

function makeStockMacCommandSurface(root: string): { bin: string; log: string } {
  const bin = join(root, "stock-macos-bin");
  const log = join(root, "stock-macos-commands.log");
  mkdirSync(bin);
  const realStat = Bun.which("stat");
  const realReadlink = Bun.which("readlink");
  const realShasum = Bun.which("shasum");
  if (!realStat || !realReadlink || !realShasum) {
    throw new Error("stock-macOS simulation requires host stat, readlink, and shasum");
  }
  const writeCommand = (name: string, body: string): void => {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/bash\nset -eu\n${body}\n`);
    chmodSync(path, 0o755);
  };
  writeCommand(
    "sha256sum",
    ["printf 'sha256sum\\n' >> \"$OPENGENI_STOCK_MAC_LOG\"", "exit 127"].join("\n"),
  );
  writeCommand(
    "shasum",
    [
      "printf 'shasum\\n' >> \"$OPENGENI_STOCK_MAC_LOG\"",
      `exec ${JSON.stringify(realShasum)} "$@"`,
    ].join("\n"),
  );
  writeCommand(
    "readlink",
    [
      'printf \'readlink %s\\n\' "$*" >> "$OPENGENI_STOCK_MAC_LOG"',
      'if [ "${1:-}" = "-f" ]; then exit 1; fi',
      `exec ${JSON.stringify(realReadlink)} "$@"`,
    ].join("\n"),
  );
  writeCommand(
    "stat",
    [
      'printf \'stat %s\\n\' "$*" >> "$OPENGENI_STOCK_MAC_LOG"',
      'if [ "${1:-}" = "-Lc" ] || [ "${1:-}" = "-c" ]; then exit 1; fi',
      'if [ "${1:-}" != "-f" ] || [ "$#" -ne 3 ]; then exit 64; fi',
      'case "$2" in',
      `  %i) exec ${JSON.stringify(realStat)} -L -c '%i' "$3" ;;`,
      `  %z) exec ${JSON.stringify(realStat)} -L -c '%s' "$3" ;;`,
      `  %Lp) exec ${JSON.stringify(realStat)} -L -c '%a' "$3" ;;`,
      "  *) exit 64 ;;",
      "esac",
    ].join("\n"),
  );
  return { bin, log };
}

function framedConfinedOutput(command: string, payload = "", status = 0, prelude = ""): string {
  const frame = /__OPENGENI_FS_CONFINED_([a-f0-9]{32})_OK__/.exec(command)?.[1];
  if (!frame) throw new Error("confined command did not contain a frame nonce");
  return `${prelude}__OPENGENI_FS_CONFINED_${frame}_OK__\n${payload}__OPENGENI_FS_CONFINED_${frame}_END__:${status}__`;
}

describe("P4.4 SandboxChannelAService — FileSystem (real local box)", () => {
  test("the host-command fixture collects raw streams independently of capped presentation", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-channel-a-raw-fixture-"));
    temporaryRoots.push(root);
    let starts = 0;
    const fixture = makeModalLikeExecOnlySession(root, {
      beforeExec: () => {
        starts++;
      },
    });
    const result = await executeSynchronousCommand(fixture.session, {
      cmd: "printf %01050000d 0; printf 'separate error\\n' >&2; exit 7",
      maxOutputTokens: 1,
    });
    expect(result.exitCode).toBe(7);
    expect(result.stdout).toBe("0".repeat(1_050_000));
    expect(result.stderr).toBe("separate error\n");
    expect(fixture.truncatedResponses()).toBe(1);
    expect(starts).toBe(1);

    // Removing the trusted surface does not authorize parsing the banner or
    // replaying even this harmless command.
    const unsupported = { execCommand: fixture.session.execCommand };
    await expect(
      executeSynchronousCommand(unsupported, { cmd: "printf harmless" }),
    ).rejects.toMatchObject({ code: "synchronous_command_outcome_unknown" });
    expect(starts).toBe(2);
  });

  test("multi-batch filesystem writes stay below the provider argument limit", async () => {
    const { session, root } = await makeBox();
    const controller = createTurnToolCancellationController();
    const files = Array.from({ length: 8 }, (_, index) => ({
      path: `file-${index}.txt`,
      content: "x".repeat(12_000),
    }));
    let synchronousRuns = 0;
    const service = new SandboxChannelAService({
      session,
      workspaceRoot: root,
      commandRunner: (target, args) => {
        synchronousRuns++;
        return controller.runSandboxCommandSynchronous(target, args);
      },
    });

    const result = await service.fsWriteFiles({ directory: "large-write", files });
    await controller.waitForQuiescence();

    expect(result.written).toEqual(files.map((file) => file.path));
    expect(synchronousRuns).toBeGreaterThan(2);
    for (const file of files) {
      expect(readFileSync(join(root, "large-write", file.path), "utf8")).toBe(file.content);
    }
  });

  test("internal synchronous cancellation waits for the compact command's process group", async () => {
    const { session, root } = await makeBox();
    const startedPath = `${root}/sync-cancel-started-${crypto.randomUUID()}`;
    const latePath = `${root}/sync-cancel-late-${crypto.randomUUID()}`;
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    const operation = controller.runSandboxCommandSynchronous(session, {
      cmd: `printf started > '${startedPath}'; trap '' INT TERM; sleep 2; printf late > '${latePath}'`,
    });

    for (let attempt = 0; attempt < 200 && !existsSync(startedPath); attempt += 1) {
      await Bun.sleep(10);
    }
    expect(existsSync(startedPath)).toBe(true);
    abort.abort(new Error("steered during internal filesystem command"));
    await expect(operation).rejects.toThrow("steered during internal filesystem command");
    await controller.waitForQuiescence();
    await Bun.sleep(2_200);

    expect(existsSync(latePath)).toBe(false);
  });

  test("a filesystem-root workspace permits real child file operations", async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "opengeni-root-workspace-")));
    temporaryRoots.push(directory);
    const relative = directory.slice(1);
    const session = makeModalLikeExecOnlySession("/").session;
    const svc = new SandboxChannelAService({ session, workspaceRoot: "/" });
    const path = `${relative}/document.txt`;
    await svc.fsWrite({
      path,
      content: "root workspace proof",
      encoding: "utf8",
      overwrite: false,
      createParents: false,
    });
    expect(readFileSync(join(directory, "document.txt"), "utf8")).toBe("root workspace proof");
    expect((await svc.fsRead({ path, encoding: "utf8", maxBytes: 1024 })).content).toBe(
      "root workspace proof",
    );
    const listing = await svc.fsList({
      path: relative,
      depth: 1,
      maxEntries: 10,
      includeHidden: true,
    });
    expect(listing.root.children?.some((entry) => entry.name === "document.txt")).toBe(true);
    await svc.fsMove({
      path,
      newPath: `${relative}/moved.txt`,
      overwrite: false,
      createParents: false,
    });
    await svc.fsDelete({ path: `${relative}/moved.txt`, recursive: false });
    expect(existsSync(join(directory, "moved.txt"))).toBe(false);
  });

  test("write then read-back round-trips text", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });

    const write = await svc.fsWrite({
      path: "hello.txt",
      encoding: "utf8",
      content: "hello channel-a\n",
      overwrite: true,
      createParents: true,
    });
    expect(write.path).toBe("hello.txt");
    expect(write.sizeBytes).toBe("hello channel-a\n".length);
    expect(write.revision).toBe(1);

    const read = await svc.fsRead({ path: "hello.txt", encoding: "utf8", maxBytes: 1024 });
    expect(read.encoding).toBe("utf8");
    expect(read.content).toBe("hello channel-a\n");
    expect(read.isBinary).toBe(false);
    expect(read.truncated).toBe(false);
  });

  test("large binary writes use provider bytes without oversized shell arguments", async () => {
    const { session, root } = await makeBox();
    const exec = session.exec?.bind(session);
    if (!exec) throw Error("local fixture requires exec");
    session.exec = async (args) => {
      expect(Buffer.byteLength(args.cmd)).toBeLessThan(64 * 1024);
      return exec(args);
    };
    let writes = 0;
    session.writeFile = async ({ path, content }) => {
      writes++;
      writeFileSync(join(root, path.replace(/^\/workspace\//, "")), content);
    };
    const bytes = Buffer.alloc(2 * 1024 * 1024, 0xa7);
    bytes[100] = 0;
    const service = new SandboxChannelAService({ session });
    await service.fsWrite({
      path: "large.bin",
      content: bytes.toString("base64"),
      encoding: "base64",
      overwrite: true,
      createParents: false,
    });
    expect(writes).toBe(1);
    expect(readFileSync(join(root, "large.bin"))).toEqual(bytes);
    session.writeFile = async () => {
      throw Error("ambiguous provider write");
    };
    await expect(
      service.fsWrite({
        path: "large.bin",
        content: "changed".repeat(40000),
        encoding: "utf8",
        overwrite: true,
        createParents: false,
      }),
    ).rejects.toThrow("ambiguous provider write");
    expect(readFileSync(join(root, "large.bin"))).toEqual(bytes);
  });

  test("write then read-back round-trips a BINARY file (base64)", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    // A few bytes including a NUL — the binary sniff must catch it.
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]);
    const b64 = bytes.toString("base64");

    await svc.fsWrite({
      path: "blob.bin",
      encoding: "base64",
      content: b64,
      overwrite: true,
      createParents: true,
    });

    const read = await svc.fsRead({ path: "blob.bin", encoding: "base64", maxBytes: 1024 });
    expect(read.encoding).toBe("base64");
    expect(read.isBinary).toBe(true);
    expect(Buffer.from(read.content, "base64").equals(bytes)).toBe(true);
  });

  test("a utf8 read of a binary file auto-detects + returns base64", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    const bytes = Buffer.from([0x00, 0x01, 0x02, 0x03]);
    await svc.fsWrite({
      path: "raw.dat",
      encoding: "base64",
      content: bytes.toString("base64"),
      overwrite: true,
      createParents: true,
    });
    const read = await svc.fsRead({ path: "raw.dat", encoding: "utf8", maxBytes: 1024 });
    expect(read.isBinary).toBe(true);
    expect(read.encoding).toBe("base64"); // forced to base64 despite the utf8 request
  });

  test("a transient native read failure recovers through the confined descriptor path", async () => {
    const commands: string[] = [];
    const svc = new SandboxChannelAService({
      session: {
        readFile: async () => {
          throw new Error("provider read endpoint temporarily unavailable");
        },
        exec: async (args) => {
          commands.push(args.cmd);
          return {
            stdout: `__OPENGENI_FS_READ_OK__\n${Buffer.from("recovered\n").toString("base64")}`,
            stderr: "",
            exitCode: 0,
          };
        },
      },
    });

    const read = await svc.fsRead({ path: "file.txt", encoding: "utf8", maxBytes: 1_024 });
    expect(read.content).toBe("recovered\n");
    expect(commands).toHaveLength(1);
    expect(commands[0]?.startsWith("env -u BASH_ENV bash --noprofile --norc -c ")).toBe(true);
  });

  test("a repeated native and confined read failure is unavailable, never a false 404", async () => {
    const svc = new SandboxChannelAService({
      session: {
        readFile: async () => {
          throw new Error("provider read endpoint temporarily unavailable");
        },
        exec: async () => {
          throw new Error("provider exec endpoint temporarily unavailable");
        },
      },
    });

    await expect(
      svc.fsRead({ path: "file.txt", encoding: "utf8", maxBytes: 1_024 }),
    ).rejects.toBeInstanceOf(ChannelAUnavailableError);
  });

  test("a structured native ENOENT remains a definite file miss", async () => {
    const svc = new SandboxChannelAService({
      session: {
        readFile: async () => {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
      },
    });

    await expect(
      svc.fsRead({ path: "missing.txt", encoding: "utf8", maxBytes: 1_024 }),
    ).rejects.toBeInstanceOf(ChannelANotFoundError);
  });

  test("fsList returns a coherent tree of a known directory", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    await svc.fsWrite({
      path: "src/a.ts",
      encoding: "utf8",
      content: "export const a = 1;\n",
      overwrite: true,
      createParents: true,
    });
    await svc.fsWrite({
      path: "src/b.ts",
      encoding: "utf8",
      content: "export const b = 2;\n",
      overwrite: true,
      createParents: true,
    });
    await svc.fsWrite({
      path: "README.md",
      encoding: "utf8",
      content: "# hi\n",
      overwrite: true,
      createParents: true,
    });

    const list = await svc.fsList({ path: "", depth: 3, maxEntries: 1000, includeHidden: true });
    expect(list.root.type).toBe("dir");
    // collect all node paths
    const paths: string[] = [];
    const walk = (n: typeof list.root): void => {
      paths.push(n.path);
      n.children?.forEach(walk);
    };
    walk(list.root);
    expect(paths).toContain("src");
    expect(paths).toContain("src/a.ts");
    expect(paths).toContain("src/b.ts");
    expect(paths).toContain("README.md");
    // a.ts is a file with a non-null size; src is a dir with null size + children
    const findNode = (path: string): typeof list.root | undefined => {
      let found: typeof list.root | undefined;
      const rec = (n: typeof list.root): void => {
        if (n.path === path) found = n;
        n.children?.forEach(rec);
      };
      rec(list.root);
      return found;
    };
    const aNode = findNode("src/a.ts");
    expect(aNode?.type).toBe("file");
    expect(typeof aNode?.sizeBytes).toBe("number");
    const srcNode = findNode("src");
    expect(srcNode?.type).toBe("dir");
    expect(Array.isArray(srcNode?.children)).toBe(true);
  });

  test("fsListPruned emits residue directories but skips their descendants in one tree query", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    const made = await svc.terminalExec({
      command: [
        "mkdir -p node_modules/pkg src/node_modules/nested src/deep",
        "printf residue > node_modules/pkg/index.js",
        "printf nested > src/node_modules/nested/index.js",
        "printf authored > src/deep/keep.ts",
      ].join(" && "),
      cwd: "",
      timeoutMs: 20_000,
      emitStream: false,
    });
    expect(made.exitCode).toBe(0);

    const list = await svc.fsListPruned(
      { path: "", depth: 20, maxEntries: 1_000, includeHidden: true },
      ["node_modules"],
    );
    const paths: string[] = [];
    const walk = (node: typeof list.root): void => {
      paths.push(node.path);
      node.children?.forEach(walk);
    };
    walk(list.root);

    expect(paths).toContain("node_modules");
    expect(paths).toContain("src/node_modules");
    expect(paths).toContain("src/deep/keep.ts");
    expect(paths).not.toContain("node_modules/pkg");
    expect(paths).not.toContain("src/node_modules/nested");
  });

  test("fsListPruned portable macOS/BSD branch preserves depth, hidden, and prune semantics", async () => {
    const { session } = await makeBox();
    const made = await new SandboxChannelAService({ session }).terminalExec({
      command: [
        "mkdir -p src/deep node_modules/pkg .hidden",
        "printf visible > src/keep.ts",
        "printf deep > src/deep/too-deep.ts",
        "printf residue > node_modules/pkg/index.js",
        "printf secret > .hidden/secret.txt",
      ].join(" && "),
      cwd: "",
      timeoutMs: 20_000,
      emitStream: false,
    });
    expect(made.exitCode).toBe(0);

    const originalExec = session.exec?.bind(session);
    if (!originalExec) throw new Error("local test session has no exec surface");
    let portableBranchObserved = false;
    session.exec = async (args) => {
      const capabilityProbe =
        "if find --version >/dev/null 2>&1 && head -z -n 0 </dev/null >/dev/null 2>&1; then";
      if (args.cmd.includes(capabilityProbe)) {
        portableBranchObserved = true;
        args = { ...args, cmd: args.cmd.replace(capabilityProbe, "if false; then") };
      }
      return await originalExec(args);
    };

    const list = await new SandboxChannelAService({ session }).fsListPruned(
      { path: "", depth: 2, maxEntries: 1_000, includeHidden: false },
      ["node_modules"],
    );
    const paths: string[] = [];
    const walk = (node: typeof list.root): void => {
      paths.push(node.path);
      node.children?.forEach(walk);
    };
    walk(list.root);

    expect(portableBranchObserved).toBe(true);
    expect(paths).toContain("src/keep.ts");
    expect(paths).toContain("src/deep");
    expect(paths).toContain("node_modules");
    expect(paths).not.toContain("src/deep/too-deep.ts");
    expect(paths).not.toContain("node_modules/pkg");
    expect(paths).not.toContain(".hidden");
  });

  test("fsListPruned indexes a production-sized tree in one provider exec", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    const made = await svc.terminalExec({
      command:
        'mkdir -p src; for d in $(seq 1 150); do mkdir -p "src/d$d"; for f in $(seq 1 29); do : > "src/d$d/f$f.ts"; done; done',
      cwd: "",
      timeoutMs: 20_000,
      emitStream: false,
    });
    expect(made.exitCode).toBe(0);

    const originalExec = session.exec?.bind(session);
    if (!originalExec) throw new Error("local test session has no exec surface");
    let providerExecs = 0;
    session.exec = async (args) => {
      providerExecs += 1;
      return await originalExec(args);
    };

    const startedAt = performance.now();
    const list = await svc.fsListPruned(
      { path: "", depth: 20, maxEntries: 10_000, includeHidden: true },
      ["node_modules"],
    );
    const durationMs = performance.now() - startedAt;
    let entryCount = 0;
    const walk = (node: typeof list.root): void => {
      for (const child of node.children ?? []) {
        entryCount += 1;
        walk(child);
      }
    };
    walk(list.root);

    expect(providerExecs).toBe(1);
    expect(entryCount).toBe(4_501);
    expect(list.truncated).toBe(false);
    // A generous local-host guard catches accidental per-directory traversal
    // without coupling CI to Modal network latency (the deployed gate owns that).
    expect(durationMs).toBeLessThan(5_000);
  });

  test("fsListPruned rejects non-literal prune patterns before executing the box", async () => {
    let executed = false;
    const svc = new SandboxChannelAService({
      session: {
        exec: async () => {
          executed = true;
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      },
    });

    await expect(
      svc.fsListPruned({ path: "", depth: 1, maxEntries: 10, includeHidden: true }, [
        "../node_modules",
        "*",
      ]),
    ).rejects.toThrow(/invalid directory prune name/);
    expect(executed).toBe(false);
  });

  test("fsListPruned reports transport byte truncation without orphaning child nodes", async () => {
    const recordDelimiter = String.fromCharCode(0);
    let command = "";
    const svc = new SandboxChannelAService({
      session: {
        exec: async (args) => {
          command = args.cmd;
          return {
            stdout: framedConfinedOutput(
              args.cmd,
              [
                `d\t0\t1.0\t755\t./src${recordDelimiter}`,
                `f\t1\t1.0\t644\t./src/a.ts${recordDelimiter}`,
                `__OPENGENI_FS_LIST_TRUNCATED__${recordDelimiter}`,
              ].join(""),
            ),
            stderr: "",
            exitCode: 0,
          };
        },
      },
    });

    const list = await svc.fsListPruned(
      { path: "", depth: 8, maxEntries: 10, includeHidden: true },
      ["node_modules"],
    );

    expect(list.truncated).toBe(true);
    expect(list.root.children?.[0]?.path).toBe("src");
    expect(list.root.children?.[0]?.children?.[0]?.path).toBe("src/a.ts");
    expect(command).toContain("__OPENGENI_FS_LIST_TRUNCATED__");
  });

  test("fsListPruned reports pending when a running provider command cannot be observed", async () => {
    const svc = new SandboxChannelAService({
      session: {
        exec: async () => ({
          stdout: "__OPENGENI_FS_CONFINED_OK__\n",
          stderr: "",
          exitCode: null,
          sessionId: 17,
        }),
      },
    });

    await expect(
      svc.fsListPruned({ path: "", depth: 8, maxEntries: 10, includeHidden: true }, [
        "node_modules",
      ]),
    ).rejects.toMatchObject({ code: "synchronous_command_outcome_unknown", sessionId: 17 });
  });

  test("fsList retries one completed transient probe and uses a profile-free control shell", async () => {
    const commands: string[] = [];
    const svc = new SandboxChannelAService({
      session: {
        exec: async (args) => {
          commands.push(args.cmd);
          if (commands.length === 1) {
            return { stdout: "provider temporarily unavailable", stderr: "", exitCode: 1 };
          }
          return { stdout: framedConfinedOutput(args.cmd), stderr: "", exitCode: 0 };
        },
      },
    });

    const list = await svc.fsList({ path: "", depth: 1, maxEntries: 10, includeHidden: true });
    expect(list.root.children).toEqual([]);
    expect(commands).toHaveLength(2);
    expect(
      new Set(
        commands.map((command) => /__OPENGENI_FS_CONFINED_([a-f0-9]{32})_OK__/.exec(command)?.[1]),
      ).size,
    ).toBe(2);
    for (const command of commands) {
      expect(command.startsWith("env -u BASH_ENV bash --noprofile --norc -c ")).toBe(true);
      expect(command).not.toContain("bash -lc");
    }
  });

  test("fsList accepts confinement frames when the provider strips newlines", async () => {
    const recordDelimiter = String.fromCharCode(0);
    const svc = new SandboxChannelAService({
      session: {
        exec: async (args) => ({
          stdout: framedConfinedOutput(
            args.cmd,
            `f\t12\t1.0\t644\t./modal-class-proof.txt${recordDelimiter}`,
          ).replace("_OK__\n", "_OK__"),
          stderr: "",
          exitCode: 0,
        }),
      },
    });

    const list = await svc.fsList({ path: "", depth: 1, maxEntries: 10, includeHidden: true });
    expect(list.root.children?.map((node) => node.path)).toEqual(["modal-class-proof.txt"]);
  });

  test("gitStatus accepts git chunk frames when the provider strips newlines", async () => {
    const payload = Buffer.from("__OPENGENI_GIT_STATUS_REPO_V1__not-repo\0");
    const digest = new Bun.CryptoHasher("sha256").update(payload).digest("hex");
    const capture = [
      `__OPENGENI_GIT_CHUNK_V1__\t0\t${payload.byteLength}\t${digest}\t0\t${payload.byteLength}`,
      payload.toString("base64"),
      "__OPENGENI_GIT_CHUNK_END_V1__",
    ].join("");
    const svc = new SandboxChannelAService({
      session: {
        exec: async (args) => ({
          stdout: framedConfinedOutput(args.cmd, capture).replaceAll("\n", ""),
          stderr: "",
          exitCode: 0,
        }),
      },
    });

    const status = await svc.gitStatus({ path: "" });
    expect(status.isRepo).toBe(false);
    expect(status.files).toEqual([]);
  });

  test("fsList prefers a provider-native listDir for a depth-1 tree", async () => {
    const commands: string[] = [];
    const svc = new SandboxChannelAService({
      session: {
        exec: async (args) => {
          commands.push(args.cmd);
          throw new Error("exec should not run for a native depth-1 listing");
        },
        listDir: async () => [
          { name: "modal-class-proof.txt", path: "modal-class-proof.txt", type: "file" },
          { name: ".git", path: ".git", type: "dir" },
        ],
      },
    });

    const list = await svc.fsList({ path: "", depth: 1, maxEntries: 10, includeHidden: true });
    expect(commands).toEqual([]);
    expect(list.root.children?.map((node) => node.path)).toEqual([".git", "modal-class-proof.txt"]);
  });

  test("fsList keeps provider-native entries in the canonical absolute namespace", async () => {
    const requested: string[] = [];
    const svc = new SandboxChannelAService({
      workspaceRoot: "/workspace",
      session: {
        listDir: async ({ path }) => {
          requested.push(path);
          return [{ name: "app.ts", path: "deep/src/app.ts", type: "file" }];
        },
      },
    });

    const list = await svc.fsList({
      path: "/workspace/deep/src",
      depth: 1,
      maxEntries: 10,
      includeHidden: true,
    });
    expect(requested).toEqual(["/workspace/deep/src"]);
    expect(list.root.path).toBe("/workspace/deep/src");
    expect(list.root.children?.map((node) => node.path)).toEqual(["/workspace/deep/src/app.ts"]);
  });

  test("fsList keeps relative browsing relative when a provider echoes absolute paths", async () => {
    const svc = new SandboxChannelAService({
      workspaceRoot: "/workspace",
      session: {
        listDir: async () => [
          { name: "src", path: "/workspace/src", type: "dir" },
          { name: "README.md", path: "/workspace/README.md", type: "file" },
        ],
      },
    });

    const list = await svc.fsList({ path: "", depth: 1, maxEntries: 10, includeHidden: true });
    expect(list.root.path).toBe("");
    expect(list.root.children?.map((node) => node.path)).toEqual(["src", "README.md"]);

    const machine = new SandboxChannelAService({
      workspaceRoot: "/",
      session: {
        listDir: async () => [{ name: "Users", path: "/Users", type: "dir" }],
      },
    });
    const machineList = await machine.fsList({
      path: "",
      depth: 1,
      maxEntries: 10,
      includeHidden: true,
    });
    expect(machineList.root.children?.map((node) => node.path)).toEqual(["Users"]);
  });

  test("fsList accepts a trusted success record after provider prelude output", async () => {
    let calls = 0;
    const svc = new SandboxChannelAService({
      session: {
        exec: async (args) => {
          calls += 1;
          return {
            stdout: framedConfinedOutput(args.cmd, "", 0, "provider prelude\n"),
            stderr: "",
            exitCode: 0,
          };
        },
      },
    });

    const list = await svc.fsList({ path: ".", depth: 1, maxEntries: 10, includeHidden: true });
    expect(list.root.children).toEqual([]);
    expect(calls).toBe(1);
  });

  test("fsList rejects truncated or malformed confined end frames", async () => {
    for (const corrupt of [
      (frame: string) => frame.slice(0, -2),
      (frame: string) => frame.replace(/:0__$/, ":256__"),
    ]) {
      const svc = new SandboxChannelAService({
        session: {
          exec: async (args) => ({
            stdout: corrupt(framedConfinedOutput(args.cmd)),
            stderr: "",
            exitCode: 0,
          }),
        },
      });
      await expect(
        svc.fsList({ path: ".", depth: 1, maxEntries: 10, includeHidden: true }),
      ).rejects.toBeInstanceOf(ChannelAUnavailableError);
    }
  });

  test("fsList classifies repeated unmarked provider results as unavailable, never bad input", async () => {
    let calls = 0;
    const svc = new SandboxChannelAService({
      session: {
        exec: async () => {
          calls += 1;
          return { stdout: "", stderr: "provider unavailable", exitCode: 1 };
        },
      },
    });

    await expect(
      svc.fsList({ path: ".", depth: 1, maxEntries: 10, includeHidden: true }),
    ).rejects.toBeInstanceOf(ChannelAUnavailableError);
    expect(calls).toBe(2);
  });

  test("deterministic confinement sentinels remain typed through surrounding provider output", async () => {
    const svc = new SandboxChannelAService({
      session: {
        exec: async () => ({
          stdout: "provider prelude\n__OPENGENI_FS_NOT_FOUND__\n",
          stderr: "",
          exitCode: 66,
        }),
      },
    });

    await expect(
      svc.fsList({ path: "missing", depth: 1, maxEntries: 10, includeHidden: true }),
    ).rejects.toBeInstanceOf(ChannelANotFoundError);
  });

  test("write with overwrite:false on an existing path throws conflict", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    await svc.fsWrite({
      path: "x.txt",
      encoding: "utf8",
      content: "first",
      overwrite: true,
      createParents: true,
    });
    await expect(
      svc.fsWrite({
        path: "x.txt",
        encoding: "utf8",
        content: "second",
        overwrite: false,
        createParents: true,
      }),
    ).rejects.toThrow(/exists/);
  });

  test("path traversal is rejected with a validation error", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    await expect(svc.fsRead({ path: "../escape", encoding: "utf8", maxBytes: 16 })).rejects.toThrow(
      /traversal/,
    );
    await expect(
      svc.fsRead({ path: "/etc/passwd", encoding: "utf8", maxBytes: 16 }),
    ).rejects.toThrow(/absolute/);
    await expect(
      svc.fsList({ path: "../escape", depth: 1, maxEntries: 10, includeHidden: true }),
    ).rejects.toThrow(/traversal/);
    await expect(svc.gitStatus({ path: "../escape" })).rejects.toThrow(/traversal/);
  });

  test("canonical absolute paths stay exact inside the configured workspace root", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session, workspaceRoot: "/workspace" });
    await svc.fsWrite({
      path: "/workspace/deep/src/app.ts",
      encoding: "utf8",
      content: "export const canonical = true;\n",
      overwrite: true,
      createParents: true,
    });

    const root = await svc.fsList({
      path: "/workspace",
      depth: 1,
      maxEntries: 20,
      includeHidden: true,
    });
    expect(root.root.path).toBe("/workspace");
    expect(root.root.children?.find((entry) => entry.name === "deep")?.path).toBe(
      "/workspace/deep",
    );

    const deep = await svc.fsList({
      path: "/workspace/deep/src",
      depth: 1,
      maxEntries: 20,
      includeHidden: true,
    });
    expect(deep.root.children?.find((entry) => entry.name === "app.ts")?.path).toBe(
      "/workspace/deep/src/app.ts",
    );

    const read = await svc.fsRead({
      path: "/workspace/deep/src/app.ts",
      encoding: "utf8",
      maxBytes: 1_024,
    });
    expect(read.path).toBe("/workspace/deep/src/app.ts");
    expect(read.content).toBe("export const canonical = true;\n");
    await expect(
      svc.fsRead({ path: "/etc/passwd", encoding: "utf8", maxBytes: 16 }),
    ).rejects.toThrow(/outside the workspace root/);
  });

  test("Windows drive and UNC namespaces stay canonical while provider paths stay relative", async () => {
    for (const fixture of [
      {
        root: "C:/work/repo",
        inside: String.raw`c:\work\repo\src\app.ts`,
        canonical: "C:/work/repo/src/app.ts",
        outside: "D:/secrets/token.txt",
      },
      {
        root: "//server/share/repo",
        inside: String.raw`\\SERVER\SHARE\repo\src\app.ts`,
        canonical: "//SERVER/SHARE/repo/src/app.ts",
        outside: "//server/other/secrets/token.txt",
      },
    ]) {
      const requested: string[] = [];
      const listed: string[] = [];
      const svc = new SandboxChannelAService({
        workspaceRoot: fixture.root,
        providerPathMode: "workspace-relative",
        session: {
          listDir: async ({ path }) => {
            listed.push(path);
            return [
              {
                name: "app.ts",
                path: fixture.canonical,
                type: "file" as const,
              },
            ];
          },
          readFile: async ({ path }) => {
            requested.push(path);
            return new TextEncoder().encode("ok");
          },
        },
      });

      const listing = await svc.fsList({
        path: fixture.root,
        depth: 1,
        maxEntries: 20,
        includeHidden: true,
      });
      expect(listing.root.path).toBe(fixture.root);
      expect(listing.root.children?.[0]?.path).toBe(fixture.canonical);
      expect(listed).toEqual(["."]);

      const read = await svc.fsRead({
        path: fixture.inside,
        encoding: "utf8",
        maxBytes: 16,
      });
      expect(read.path).toBe(fixture.canonical);
      expect(requested).toEqual(["src/app.ts"]);
      await expect(
        svc.fsRead({ path: fixture.outside, encoding: "utf8", maxBytes: 16 }),
      ).rejects.toThrow(/outside the workspace root/);
    }
  });

  test("Connected Machine file links read sibling worktrees and Windows volumes", async () => {
    for (const [root, path] of [
      ["/home/user/repos/example-app", "/home/user/worktrees/example-app-feature/notes/brief.md"],
      ["C:/repos/example-app", "D:/worktrees/example-app-feature/notes/brief.md"],
      ["//server/share/repo", "//server/other/worktree/notes/brief.md"],
    ] as const) {
      const requested: string[] = [];
      const svc = new SandboxChannelAService({
        workspaceRoot: root,
        providerPathMode: "workspace-relative",
        fileReadScope: "machine",
        leaseEpoch: 7,
        session: {
          readFile: async ({ path: requestedPath }) => {
            requested.push(requestedPath);
            return "brief";
          },
        },
      });
      const read = await svc.fsRead({
        path,
        encoding: "utf8",
        maxBytes: 1024,
        route: { root, epoch: 7 },
      });
      expect(read.path).toBe(path);
      expect(read.content).toBe("brief");
      expect(requested).toEqual([path]);
      await svc.fsRead({ path: "notes/brief.md", encoding: "utf8", maxBytes: 1024 });
      expect(requested[1]).toBe("notes/brief.md");
      await expect(
        svc.fsRead({ path, encoding: "utf8", maxBytes: 1024, route: { root, epoch: 6 } }),
      ).rejects.toBeInstanceOf(ChannelAFileSystemRouteChangedError);
      expect(requested).toHaveLength(2);
      await expect(
        svc.fsWrite({
          path,
          encoding: "utf8",
          content: "changed",
          overwrite: true,
          createParents: false,
        }),
      ).rejects.toThrow(/outside the workspace root/);
    }
  });

  test("Connected Machine exec fallback reads actual outside files with byte limits", async () => {
    const { session, root } = await makeBox();
    const outside = mkdtempSync(join(tmpdir(), "opengeni-machine-read-"));
    temporaryRoots.push(outside);
    const path = join(outside, "brief with spaces.bin");
    writeFileSync(path, Buffer.from([0, 1, 2, 3, 255]));
    for (const nativeFailure of [false, true]) {
      const svc = new SandboxChannelAService({
        workspaceRoot: root,
        providerPathMode: "workspace-relative",
        fileReadScope: "machine",
        session: {
          exec: session.exec!.bind(session),
          ...(nativeFailure
            ? {
                readFile: async () => {
                  throw new Error("transient native read failure");
                },
              }
            : {}),
        },
      });
      const read = await svc.fsRead({ path, encoding: "base64", maxBytes: 4 });
      expect(read.path).toBe(path);
      expect(read.content).toBe(Buffer.from([0, 1, 2, 3]).toString("base64"));
      await expect(
        svc.fsRead({ path: join(outside, "missing"), encoding: "utf8", maxBytes: 16 }),
      ).rejects.toBeInstanceOf(ChannelANotFoundError);
    }
  });

  test("a stale capability filesystem identity fails as a retryable route conflict", async () => {
    const svc = new SandboxChannelAService({
      workspaceRoot: "/srv/project",
      leaseEpoch: 7,
      session: {
        readFile: async () => new TextEncoder().encode("ok"),
      },
    });

    await expect(
      svc.fsRead({
        path: "/srv/project/app.ts",
        encoding: "utf8",
        maxBytes: 16,
        route: { epoch: 6, root: "/srv/project" },
      }),
    ).rejects.toBeInstanceOf(ChannelAFileSystemRouteChangedError);
    await expect(
      svc.fsRead({
        path: "/srv/project/app.ts",
        encoding: "utf8",
        maxBytes: 16,
        route: { epoch: 7, root: "/srv/previous" },
      }),
    ).rejects.toMatchObject({ retryable: true });

    const read = await svc.fsRead({
      path: "/srv/project/app.ts",
      encoding: "utf8",
      maxBytes: 16,
      route: { epoch: 7, root: "/srv/project" },
    });
    expect(read.content).toBe("ok");
  });

  test("reads an internal symlink but rejects an escaping symlink", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    const outside = `/tmp/opengeni-channel-a-${crypto.randomUUID()}.txt`;
    const outsideDir = `/tmp/opengeni-channel-a-${crypto.randomUUID()}`;
    const created = await svc.terminalExec({
      command: [
        "printf 'inside content' > internal.txt",
        "ln -s internal.txt internal-link.txt",
        `printf 'outside secret' > '${outside}'`,
        `ln -s '${outside}' external-link.txt`,
        `mkdir -p '${outsideDir}'`,
        `ln -s '${outsideDir}' external-dir`,
      ].join(" && "),
      cwd: "",
      timeoutMs: 20_000,
      emitStream: false,
    });
    expect(created.exitCode).toBe(0);

    const internal = await svc.fsRead({
      path: "internal-link.txt",
      encoding: "utf8",
      maxBytes: 1_024,
    });
    expect(internal.content).toBe("inside content");
    await expect(
      svc.fsRead({ path: "external-link.txt", encoding: "utf8", maxBytes: 1_024 }),
    ).rejects.toThrow(/outside workspace/);

    const execOnly = new SandboxChannelAService({
      session: { exec: session.exec!.bind(session) },
    });
    expect(
      (
        await execOnly.fsRead({
          path: "internal-link.txt",
          encoding: "utf8",
          maxBytes: 1_024,
        })
      ).content,
    ).toBe("inside content");
    await expect(
      execOnly.fsRead({ path: "external-link.txt", encoding: "utf8", maxBytes: 1_024 }),
    ).rejects.toThrow(/outside workspace/);
    await expect(
      svc.fsWrite({
        path: "external-link.txt",
        encoding: "utf8",
        content: "overwrite attempt",
        overwrite: true,
        createParents: false,
      }),
    ).rejects.toThrow(/symbolic link/);
    await expect(
      svc.fsWrite({
        path: "external-dir/new.txt",
        encoding: "utf8",
        content: "escape attempt",
        overwrite: true,
        createParents: true,
      }),
    ).rejects.toThrow(/outside workspace/);
    await expect(svc.fsMkdir({ path: "external-dir/nested", recursive: true })).rejects.toThrow(
      /outside workspace/,
    );
    await expect(
      svc.fsMove({
        path: "internal.txt",
        newPath: "external-dir/moved.txt",
        overwrite: true,
        createParents: true,
      }),
    ).rejects.toThrow(/outside workspace/);
    await expect(
      svc.fsList({ path: "external-dir", depth: 1, maxEntries: 10, includeHidden: true }),
    ).rejects.toThrow(/symbolic link/);
    // Typed, so repository skill discovery can skip a symlinked search path.
    await expect(
      svc.fsList({ path: "external-dir", depth: 1, maxEntries: 10, includeHidden: true }),
    ).rejects.toBeInstanceOf(ChannelASymlinkPathError);
    await expect(svc.gitStatus({ path: "external-dir" })).rejects.toThrow(/symbolic link/);

    const outsideAfter = await svc.terminalExec({
      command: `printf '%s|' "$(cat '${outside}')"; test ! -e '${outsideDir}/new.txt'; test ! -e '${outsideDir}/moved.txt'`,
      cwd: "",
      timeoutMs: 20_000,
      emitStream: false,
    });
    expect(outsideAfter.exitCode).toBe(0);
    expect(outsideAfter.stdout).toBe("outside secret|");

    const tree = await svc.fsList({ path: "", depth: 1, maxEntries: 100, includeHidden: true });
    expect(tree.root.children?.find((node) => node.path === "internal-link.txt")?.type).toBe(
      "symlink",
    );
    expect(tree.root.children?.find((node) => node.path === "external-link.txt")?.type).toBe(
      "symlink",
    );
    await svc.terminalExec({
      command: `rm -f '${outside}'; rmdir '${outsideDir}'`,
      cwd: "",
      timeoutMs: 20_000,
      emitStream: false,
    });
  });

  test("fsWrite emits an fs.changed notification through the emitter", async () => {
    const { session } = await makeBox();
    const emitted: { type: string; payload: unknown }[] = [];
    const svc = new SandboxChannelAService({
      session,
      leaseEpoch: 7,
      emit: async (events) => {
        emitted.push(...events);
      },
    });
    await svc.fsWrite({
      path: "noted.txt",
      encoding: "utf8",
      content: "hi",
      overwrite: true,
      createParents: true,
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.type).toBe("fs.changed");
    const payload = emitted[0]!.payload as {
      changes: { path: string; kind: string }[];
      revision: number;
      leaseEpoch: number;
    };
    expect(payload.changes[0]!.path).toBe("noted.txt");
    expect(payload.changes[0]!.kind).toBe("modified");
    expect(payload.revision).toBe(1);
    expect(payload.leaseEpoch).toBe(7);
  });

  test("fsMove renames a file and read-back follows the new path", async () => {
    const { session } = await makeBox();
    const emitted: { type: string; payload: unknown }[] = [];
    const svc = new SandboxChannelAService({
      session,
      emit: async (e) => {
        emitted.push(...e);
      },
    });
    await svc.fsWrite({
      path: "old.txt",
      encoding: "utf8",
      content: "move me\n",
      overwrite: true,
      createParents: true,
    });

    const moved = await svc.fsMove({
      path: "old.txt",
      newPath: "new.txt",
      overwrite: false,
      createParents: true,
    });
    expect(moved.path).toBe("old.txt");
    expect(moved.newPath).toBe("new.txt");
    expect(moved.revision).toBe(2);

    const read = await svc.fsRead({ path: "new.txt", encoding: "utf8", maxBytes: 64 });
    expect(read.content).toBe("move me\n");
    await expect(svc.fsRead({ path: "old.txt", encoding: "utf8", maxBytes: 64 })).rejects.toThrow();

    // emits a deleted(old) + created(new) pair on the move.
    const moveEvent = emitted.find((e) =>
      (e.payload as { changes: { path: string }[] }).changes.some((c) => c.path === "new.txt"),
    );
    const changes = (moveEvent!.payload as { changes: { path: string; kind: string }[] }).changes;
    expect(changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "old.txt", kind: "deleted" }),
        expect.objectContaining({ path: "new.txt", kind: "created" }),
      ]),
    );
  });

  test("fsMove with overwrite:false onto an existing destination throws conflict", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    await svc.fsWrite({
      path: "a.txt",
      encoding: "utf8",
      content: "a",
      overwrite: true,
      createParents: true,
    });
    await svc.fsWrite({
      path: "b.txt",
      encoding: "utf8",
      content: "b",
      overwrite: true,
      createParents: true,
    });
    await expect(
      svc.fsMove({ path: "a.txt", newPath: "b.txt", overwrite: false, createParents: true }),
    ).rejects.toThrow(/exists/);
  });

  test("fsMove with createParents builds missing destination dirs", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    await svc.fsWrite({
      path: "src.txt",
      encoding: "utf8",
      content: "x",
      overwrite: true,
      createParents: true,
    });
    await svc.fsMove({
      path: "src.txt",
      newPath: "deep/nested/dst.txt",
      overwrite: false,
      createParents: true,
    });
    const read = await svc.fsRead({ path: "deep/nested/dst.txt", encoding: "utf8", maxBytes: 16 });
    expect(read.content).toBe("x");
  });

  test("fsMove rejects path traversal on either side", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    await expect(
      svc.fsMove({ path: "../escape", newPath: "x.txt", overwrite: false, createParents: true }),
    ).rejects.toThrow(/traversal/);
    await expect(
      svc.fsMove({ path: "x.txt", newPath: "/abs", overwrite: false, createParents: true }),
    ).rejects.toThrow(/absolute/);
  });

  test("fsMkdir -p creates a nested directory and emits a created(dir) change", async () => {
    const { session } = await makeBox();
    const emitted: { type: string; payload: unknown }[] = [];
    const svc = new SandboxChannelAService({
      session,
      emit: async (e) => {
        emitted.push(...e);
      },
    });

    const made = await svc.fsMkdir({ path: "fresh/dir", recursive: true });
    expect(made.path).toBe("fresh/dir");
    expect(made.revision).toBe(1);

    const list = await svc.fsList({ path: "", depth: 3, maxEntries: 1000, includeHidden: true });
    const paths: string[] = [];
    const walk = (n: typeof list.root): void => {
      paths.push(n.path);
      n.children?.forEach(walk);
    };
    walk(list.root);
    expect(paths).toContain("fresh/dir");

    const evt = emitted.find((e) => e.type === "fs.changed")!;
    const change = (evt.payload as { changes: { path: string; kind: string; isDir: boolean }[] })
      .changes[0]!;
    expect(change).toMatchObject({ path: "fresh/dir", kind: "created", isDir: true });
  });

  test("fsMkdir recursive:false on an existing path throws validation", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    await svc.fsMkdir({ path: "once", recursive: false });
    await expect(svc.fsMkdir({ path: "once", recursive: false })).rejects.toThrow();
  });
});

describe("Workspace file import (real local box)", () => {
  test("streams exact bytes once, hides signed authority, and replays from the target hash", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    mkdirSync(join(root, "downloads"));
    const bytes = Buffer.from("exact browser download\n\0binary", "utf8");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        requests += 1;
        return new Response(bytes);
      },
    });
    const events: { type: string; payload: unknown }[] = [];
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
      emit: async (batch) => events.push(...batch),
    });
    const source = {
      url: `${server.url}asset?private-token=must-not-leak`,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    try {
      const created = await service.importWorkspaceFile({
        operationId: "00000000-0000-4000-8000-000000000081",
        destinationPath: "downloads/archive.bin",
        overwrite: false,
        mayReplaceExisting: false,
        sizeBytes: bytes.byteLength,
        sha256,
        source,
      });
      expect(created).toMatchObject({
        destinationPath: "downloads/archive.bin",
        sizeBytes: bytes.byteLength,
        sha256,
        replayed: false,
        revision: 1,
      });
      expect(readFileSync(join(root, "downloads/archive.bin"))).toEqual(bytes);
      expect(requests).toBe(1);
      expect(placement.staged).toHaveLength(1);
      expect(placement.staged[0]!.content).toContain("private-token=must-not-leak");
      expect(placement.commands.join("\n")).not.toContain("private-token=must-not-leak");
      expect(JSON.stringify(events)).not.toContain("private-token=must-not-leak");
      expect(existsSync(placement.staged[0]!.path)).toBeFalse();

      const replayed = await service.importWorkspaceFile({
        operationId: "00000000-0000-4000-8000-000000000081",
        destinationPath: "downloads/archive.bin",
        overwrite: false,
        mayReplaceExisting: false,
        sizeBytes: bytes.byteLength,
        sha256,
        source,
      });
      expect(replayed.replayed).toBeTrue();
      expect(replayed.revision).toBe(1);
      expect(requests).toBe(1);
      expect(events.filter((event) => event.type === "fs.changed")).toHaveLength(1);
    } finally {
      server.stop(true);
    }
  });

  test("requires fresh replacement authority and rejects symlink escape", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    mkdirSync(join(root, "downloads"));
    writeFileSync(join(root, "downloads/existing.bin"), "old");
    const outside = mkdtempSync(join(tmpdir(), "opengeni-import-outside-"));
    temporaryRoots.push(outside);
    symlinkSync(outside, join(root, "outside"));
    const bytes = Buffer.from("new exact bytes");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const server = Bun.serve({ port: 0, fetch: () => new Response(bytes) });
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
    });
    const request = {
      operationId: "00000000-0000-4000-8000-000000000082",
      destinationPath: "downloads/existing.bin",
      overwrite: true,
      mayReplaceExisting: false,
      sizeBytes: bytes.byteLength,
      sha256,
      source: {
        url: server.url.toString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    };
    try {
      await expect(service.importWorkspaceFile(request)).rejects.toBeInstanceOf(
        ChannelAConflictError,
      );
      const replaced = await service.importWorkspaceFile({
        ...request,
        mayReplaceExisting: true,
      });
      expect(replaced.replayed).toBeFalse();
      expect(readFileSync(join(root, "downloads/existing.bin"))).toEqual(bytes);
      await expect(
        service.importWorkspaceFile({
          ...request,
          operationId: "00000000-0000-4000-8000-000000000083",
          destinationPath: "outside/escape.bin",
          mayReplaceExisting: true,
        }),
      ).rejects.toThrow(/outside workspace/);
      expect(existsSync(join(outside, "escape.bin"))).toBeFalse();
    } finally {
      server.stop(true);
    }
  });

  // A Connected Machine's paths are relative to the workspace, so nothing in
  // the transfer may depend on the folder an earlier step moved to.
  test.each(["canonical", "workspace-relative"] as const)(
    "creates missing destination folders inside the workspace only (%s paths)",
    async (providerPathMode) => {
      const { session, root } = await makeBox();
      const placement = withPlacementPrivateStaging(session);
      const outside = mkdtempSync(join(tmpdir(), "opengeni-import-outside-"));
      temporaryRoots.push(outside);
      symlinkSync(outside, join(root, "linked"));
      const bytes = Buffer.from("report bytes");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const server = Bun.serve({ port: 0, fetch: () => new Response(bytes) });
      const service = new SandboxChannelAService({
        session: placement.session,
        workspaceRoot: root,
        providerPathMode,
      });
      const source = {
        url: server.url.toString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
      try {
        const saved = await service.importWorkspaceFile({
          operationId: "00000000-0000-4000-8000-000000000086",
          destinationPath: "reports/2026/report.pdf",
          overwrite: false,
          mayReplaceExisting: false,
          createParents: true,
          sizeBytes: bytes.byteLength,
          sha256,
          source,
        });
        expect(saved.destinationPath).toBe("reports/2026/report.pdf");
        expect(readFileSync(join(root, "reports/2026/report.pdf"))).toEqual(bytes);
        // Only the file: no partial download and no folders created twice.
        expect(readdirSync(join(root, "reports/2026"))).toEqual(["report.pdf"]);
        const existing = {
          destinationPath: "reports/2026/report.pdf",
          createParents: true,
          sizeBytes: bytes.byteLength,
          sha256,
          source,
        };
        expect(
          await service.importWorkspaceFile({
            ...existing,
            operationId: "00000000-0000-4000-8000-000000000088",
            overwrite: false,
            mayReplaceExisting: false,
          }),
        ).toMatchObject({ replayed: true });
        writeFileSync(join(root, "reports/2026/report.pdf"), "older");
        expect(
          await service.importWorkspaceFile({
            ...existing,
            operationId: "00000000-0000-4000-8000-000000000089",
            overwrite: true,
            mayReplaceExisting: true,
          }),
        ).toMatchObject({ replayed: false });
        expect(readFileSync(join(root, "reports/2026/report.pdf"))).toEqual(bytes);
        expect(readdirSync(join(root, "reports/2026"))).toEqual(["report.pdf"]);
        await expect(
          service.importWorkspaceFile({
            operationId: "00000000-0000-4000-8000-000000000087",
            destinationPath: "linked/new/escape.pdf",
            overwrite: false,
            mayReplaceExisting: false,
            createParents: true,
            sizeBytes: bytes.byteLength,
            sha256,
            source,
          }),
        ).rejects.toThrow(/outside workspace/);
        expect(existsSync(join(outside, "new"))).toBeFalse();
      } finally {
        server.stop(true);
      }
    },
  );

  test("rejects corrupt source bytes without publishing a target", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    mkdirSync(join(root, "downloads"));
    const bytes = Buffer.from("corrupt");
    const server = Bun.serve({ port: 0, fetch: () => new Response(bytes) });
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
    });
    try {
      await expect(
        service.importWorkspaceFile({
          operationId: "00000000-0000-4000-8000-000000000084",
          destinationPath: "downloads/corrupt.bin",
          overwrite: false,
          mayReplaceExisting: false,
          sizeBytes: bytes.byteLength,
          sha256: "0".repeat(64),
          source: {
            url: server.url.toString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        }),
      ).rejects.toBeInstanceOf(ChannelAUnavailableError);
      expect(existsSync(join(root, "downloads/corrupt.bin"))).toBeFalse();
    } finally {
      server.stop(true);
    }
  });
});

describe("Workspace file export (real local box)", () => {
  test("digests in place and uploads exact bytes with signed headers kept out of commands", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    mkdirSync(join(root, "build"));
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 7, 0x5a);
    bytes.write("signed bundle", 0);
    writeFileSync(join(root, "build/app.aab"), bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const extensions: number[] = [];
    const received: Array<{ method: string; type: string | null; body: Buffer }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        received.push({
          method: request.method,
          type: request.headers.get("content-type"),
          body: Buffer.from(await request.arrayBuffer()),
        });
        return new Response(null, { status: 200 });
      },
    });
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
      extendDeadline: (minimumRemainingMs) => extensions.push(minimumRemainingMs),
    });
    try {
      const digest = await service.digestWorkspaceFile("build/app.aab");
      expect(digest).toEqual({
        path: "build/app.aab",
        sizeBytes: bytes.byteLength,
        sha256,
        fingerprint: expect.any(String),
      });
      const { fingerprint: _fingerprint, ...published } = digest;

      const exported = await service.exportWorkspaceFile({
        ...digest,
        upload: {
          url: `${server.url}object?X-Amz-Signature=must-not-leak`,
          requiredHeaders: { "content-type": "application/octet-stream" },
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      });
      expect(exported).toEqual(published);
      // A direct request's deadline keeps being extended while it follows
      // the upload, a check at a time; the upload itself has no time limit.
      expect(extensions.length).toBeGreaterThan(0);
      expect(Math.min(...extensions)).toBeGreaterThanOrEqual(60_000);
      expect(received).toHaveLength(1);
      expect(received[0]!.method).toBe("PUT");
      expect(received[0]!.type).toBe("application/octet-stream");
      expect(received[0]!.body.equals(bytes)).toBeTrue();
      expect(placement.staged[0]!.content).toContain("must-not-leak");
      expect(placement.commands.join("\n")).not.toContain("must-not-leak");
      expect(existsSync(placement.staged[0]!.path)).toBeFalse();

      // A file that no longer matches its digest is never uploaded.
      writeFileSync(join(root, "build/app.aab"), "changed");
      await expect(
        service.exportWorkspaceFile({
          ...digest,
          upload: {
            url: `${server.url}object`,
            requiredHeaders: {},
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        }),
      ).rejects.toBeInstanceOf(ChannelAConflictError);
      expect(received).toHaveLength(1);

      await expect(service.digestWorkspaceFile("build/missing.aab")).rejects.toBeInstanceOf(
        ChannelANotFoundError,
      );
      await expect(service.digestWorkspaceFile("build")).rejects.toBeInstanceOf(
        ChannelAValidationError,
      );
      symlinkSync("/etc/hosts", join(root, "build/escape"));
      await expect(service.digestWorkspaceFile("build/escape")).rejects.toBeInstanceOf(
        ChannelAValidationError,
      );
    } finally {
      server.stop(true);
    }
  });

  test("uploads each part as its exact byte range, never chunked, and resends a failed part", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    mkdirSync(join(root, "build"));
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 5);
    for (let index = 0; index < bytes.byteLength; index += 1) bytes[index] = (index * 7) % 251;
    writeFileSync(join(root, "build/large.bin"), bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const received = new Map<
      string,
      { body: Buffer; length: string | null; encoding: string | null }
    >();
    let failedOnce = false;
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const part = new URL(request.url).searchParams.get("partNumber")!;
        const body = Buffer.from(await request.arrayBuffer());
        if (part === "2" && !failedOnce) {
          failedOnce = true;
          return new Response("try again", { status: 500 });
        }
        received.set(part, {
          body,
          length: request.headers.get("content-length"),
          encoding: request.headers.get("transfer-encoding"),
        });
        return new Response(null, { status: 200 });
      },
    });
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
      transferLaunchYieldMs: 500,
    });
    const sizes = [1024 * 1024, 1024 * 1024, 5];
    const parts = sizes.map((sizeBytes, index) => ({
      partNumber: index + 1,
      offset: sizes.slice(0, index).reduce((sum, size) => sum + size, 0),
      sizeBytes,
      url: `${server.url}object?partNumber=${index + 1}&X-Amz-Signature=must-not-leak`,
      requiredHeaders: {},
    }));
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    try {
      const digest = await service.digestWorkspaceFile("build/large.bin");
      expect(
        await service.exportWorkspaceFile({ ...digest, upload: { parts, expiresAt } }),
      ).toEqual({ path: "build/large.bin", sizeBytes: bytes.byteLength, sha256 });
      expect(failedOnce).toBeTrue();
      expect([...received.keys()].sort()).toEqual(["1", "2", "3"]);
      for (const part of parts) {
        const got = received.get(String(part.partNumber))!;
        expect(got.encoding).toBeNull();
        expect(got.length).toBe(String(part.sizeBytes));
        expect(
          got.body.equals(bytes.subarray(part.offset, part.offset + part.sizeBytes)),
        ).toBeTrue();
      }
      expect(placement.commands.join("\n")).not.toContain("must-not-leak");

      // Parts that do not cover the file exactly are refused before anything is sent.
      received.clear();
      await expect(
        service.exportWorkspaceFile({
          ...digest,
          upload: { parts: parts.slice(0, 2), expiresAt },
        }),
      ).rejects.toBeInstanceOf(ChannelAValidationError);
      expect(received.size).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});

describe("Workspace file import (Connected Machine private staging)", () => {
  test("removes mode-0600 signed authority when exec fails before the command starts", async () => {
    const privateUrl = "https://files.example.test/download?signature=must-not-remain";
    const execStartFailure = new Error("connected machine exec did not start");
    const mock = new MockAgentResponder({
      exec: (request) => {
        if (request.command.join(" ").includes("__OPENGENI_FS_CONFINED_OK__")) {
          return {
            exitCode: 0,
            stdout: new TextEncoder().encode("__OPENGENI_FS_CONFINED_OK__"),
            stderr: new Uint8Array(0),
            timedOut: false,
            durationMs: "1",
          };
        }
        throw execStartFailure;
      },
    });
    const stream = createMockSelfhostedOpStream({
      responder: mock,
      workspaceId: "11111111-1111-1111-1111-111111111111",
      agentId: "agent-private-import",
      connectionInstanceId: "connection-private-import",
    });
    const session = new SelfhostedSession({
      workspaceId: "11111111-1111-1111-1111-111111111111",
      agentId: "agent-private-import",
      connectionInstanceId: "connection-private-import",
      controlRpc: stream.controlRpc,
      opStream: stream.opStream,
      relay: { host: "relay.test", port: 443, tls: true },
      workspaceRoot: "/home/u/project",
      // A transfer job needs internal custody to start on a machine.
      retainInternalJob: async () => ({ commandId: "internal-transfer" }),
    });
    const service = new SandboxChannelAService({ session });

    await expect(
      service.importWorkspaceFile({
        operationId: "00000000-0000-4000-8000-000000000085",
        destinationPath: ".opengeni/connector-attachments/example/digest/payload.bin",
        overwrite: false,
        mayReplaceExisting: false,
        createParents: true,
        sizeBytes: 6,
        sha256: "a".repeat(64),
        source: { url: privateUrl, expiresAt: "2030-01-02T03:04:05.000Z" },
      }),
    ).rejects.toThrow(execStartFailure.message);

    const privateWrite = mock.requests
      .map(({ req }) => req.op)
      .find((op) => op?.$case === "fsWrite" && op.fsWrite.path.includes("workspace-transfers"));
    if (privateWrite?.$case !== "fsWrite") throw new Error("expected private staging write");
    expect(privateWrite.fsWrite.mode).toBe(0o600);
    expect(new TextDecoder().decode(privateWrite.fsWrite.content)).toContain(privateUrl);
    const configPath = privateWrite.fsWrite.path;
    expect(mock.fileText(configPath)).toBeUndefined();
    expect(
      mock.requests.some(
        ({ req }) => req.op?.$case === "fsRemove" && req.op.fsRemove.path === configPath,
      ),
    ).toBeTrue();
    expect(
      stream.runner.starts.some(({ exec }) => exec.command.join(" ").includes(privateUrl)),
    ).toBeFalse();
  });

  test("a machine import's job yields into internal custody: progress within waitMs, then a later call joins it", async () => {
    const jobs = new WorkspaceTransferJobs();
    const retainedJobs: Array<{ cmd: string; yieldTimeMs?: number }> = [];
    let runningPolls = 2;
    const session: ChannelASession = {
      // A machine's plain exec waits for its command's end: a transfer job
      // must never run through it.
      exec: async (args) => {
        if (workspaceTransferStep(args.cmd)?.step === "launch")
          throw new Error("a transfer job ran as a blocking exec");
        throw new Error(`unexpected exec: ${args.cmd.slice(0, 80)}`);
      },
      execSynchronous: async (args) => {
        if (args.cmd.includes("__OPENGENI_FS_CONFINED_OK__"))
          return {
            stdout: "__OPENGENI_FS_CONFINED_OK__",
            stderr: "",
            exitCode: 0,
            wallTimeSeconds: 0,
          };
        const step = workspaceTransferStep(args.cmd);
        if (step?.step === "poll" && runningPolls > 0) {
          runningPolls -= 1;
          return {
            stdout: `__OPENGENI_TRANSFER_${step.frame}_STATE__\trunning\t3\n`,
            stderr: "",
            exitCode: 0,
            wallTimeSeconds: 0,
          };
        }
        const stdout = jobs.answer(args.cmd);
        if (stdout === null) throw new Error(`unexpected command: ${args.cmd.slice(0, 80)}`);
        return { stdout, stderr: "", exitCode: 0, wallTimeSeconds: 0 };
      },
      execRetainedJob: async (args) => {
        retainedJobs.push({
          cmd: args.cmd,
          ...(args.yieldTimeMs ? { yieldTimeMs: args.yieldTimeMs } : {}),
        });
        const stdout = jobs.answer(args.cmd);
        if (stdout === null) throw new Error("expected a transfer job launch");
        return { stdout, exitCode: null, backgroundCommandId: "internal-transfer" };
      },
      writePlacementPrivate: async () => undefined,
      deletePlacementPrivate: async () => undefined,
    };
    const service = new SandboxChannelAService({
      session,
      workspaceRoot: "/home/u/project",
      providerPathMode: "workspace-relative",
      transferLaunchYieldMs: 250,
    });
    const operationId = "00000000-0000-4000-8000-000000000086";
    const bytes = Buffer.from("abcdef");
    const request = {
      operationId,
      destinationPath: "downloads/report.bin",
      overwrite: false,
      mayReplaceExisting: false,
      createParents: true,
      sizeBytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      source: {
        url: "https://files.example.test/report?signature=private",
        expiresAt: "2030-01-02T03:04:05.000Z",
      },
    };

    const first = await service.beginWorkspaceFileImport(request, { waitMs: 0 });
    expect(first).toEqual({ state: "running", transferredBytes: 3, sizeBytes: 6 });
    expect(retainedJobs).toHaveLength(1);
    expect(retainedJobs[0]!.yieldTimeMs).toBe(250);

    const second = await service.beginWorkspaceFileImport(request, { waitMs: 0 });
    expect(second).toEqual({ state: "running", transferredBytes: 3, sizeBytes: 6 });

    const done = await service.beginWorkspaceFileImport(request, { waitMs: 0 });
    expect(done).toMatchObject({
      state: "completed",
      receipt: { destinationPath: "downloads/report.bin", sizeBytes: 6, replayed: false },
    });
    // Every launch went to internal custody; none ran as a blocking exec.
    expect(retainedJobs).toHaveLength(3);
  });

  test("a machine session without internal job custody refuses before running anything", async () => {
    const mock = new MockAgentResponder({
      exec: () => {
        throw new Error("nothing may run");
      },
    });
    const stream = createMockSelfhostedOpStream({
      responder: mock,
      workspaceId: "11111111-1111-1111-1111-111111111111",
      agentId: "agent-no-custody",
      connectionInstanceId: "connection-no-custody",
    });
    const session = new SelfhostedSession({
      workspaceId: "11111111-1111-1111-1111-111111111111",
      agentId: "agent-no-custody",
      connectionInstanceId: "connection-no-custody",
      controlRpc: stream.controlRpc,
      opStream: stream.opStream,
      relay: { host: "relay.test", port: 443, tls: true },
      workspaceRoot: "/home/u/project",
    });
    // Never a blocking exec: the launch refuses before the machine sees it.
    await expect(session.execRetainedJob({ cmd: "sleep 1000", yieldTimeMs: 100 })).rejects.toThrow(
      "This request cannot keep a file transfer running on this machine after it returns",
    );
    expect(stream.runner.starts).toHaveLength(0);
  });
});

describe("Workspace file transfer jobs (real local box)", () => {
  const transferRoot = "/tmp/opengeni-private/workspace-transfers";

  function processAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /** A source that sends `bytes` in small pieces with a pause between them. */
  function slowSource(bytes: Buffer, pieceBytes: number, pauseMs: number) {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      fetch() {
        requests += 1;
        let offset = 0;
        return new Response(
          new ReadableStream({
            async pull(controller) {
              if (offset >= bytes.byteLength) {
                controller.close();
                return;
              }
              await Bun.sleep(pauseMs);
              controller.enqueue(bytes.subarray(offset, offset + pieceBytes));
              offset += pieceBytes;
            },
          }),
          { headers: { "content-length": String(bytes.byteLength) } },
        );
      },
    });
    return { server, requests: () => requests };
  }

  function importRequest(
    operationId: string,
    bytes: Buffer,
    url: string,
    destinationPath = "downloads/slow.bin",
  ) {
    return {
      operationId,
      destinationPath,
      overwrite: false,
      mayReplaceExisting: false,
      createParents: true,
      sizeBytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      source: { url, expiresAt: new Date(Date.now() + 120_000).toISOString() },
    };
  }

  test("a repeated import joins the running download, reports its progress, and cleans up", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    const bytes = Buffer.alloc(1024 * 1024, 0x61);
    bytes.write("joined download", 0);
    const source = slowSource(bytes, 64 * 1024, 150);
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
      transferLaunchYieldMs: 500,
    });
    const operationId = crypto.randomUUID();
    const request = importRequest(operationId, bytes, `${source.server.url}file?token=secret`);
    const dir = `${transferRoot}/import-${operationId}`;
    try {
      const first = await service.beginWorkspaceFileImport(request, { waitMs: 300 });
      expect(first).toMatchObject({ state: "running", sizeBytes: bytes.byteLength });
      expect(existsSync(dir)).toBeTrue();
      await Bun.sleep(800);
      const second = await service.beginWorkspaceFileImport(request, { waitMs: 300 });
      if (second.state !== "running") throw new Error("expected the download to still run");
      expect(second.transferredBytes).toBeGreaterThan(0);
      expect(second.transferredBytes).toBeLessThan(bytes.byteLength);
      // The second request joined the first download instead of starting one.
      expect(source.requests()).toBe(1);

      const done = await service.importWorkspaceFile(request);
      expect(done).toMatchObject({ replayed: false, revision: 1 });
      expect(readFileSync(join(root, "downloads/slow.bin")).equals(bytes)).toBeTrue();
      expect(source.requests()).toBe(1);
      // The job, its signed configuration and its progress are gone once the
      // result was read, and every staged configuration was removed.
      expect(existsSync(dir)).toBeFalse();
      for (const staged of placement.staged) expect(existsSync(staged.path)).toBeFalse();
      expect(readdirSync(join(root, "downloads"))).toEqual(["slow.bin"]);
    } finally {
      source.server.stop(true);
    }
  });

  test("a repeated export joins the running upload, also from another replica, without asking for another target", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    mkdirSync(join(root, "build"));
    const bytes = Buffer.alloc(24 * 1024 * 1024, 0x62);
    bytes.write("joined upload", 0);
    writeFileSync(join(root, "build/bundle.bin"), bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    let received = Buffer.alloc(0);
    let requests = 0;
    // The server reads the body slowly and holds its response until the test
    // releases it, so the upload certainly still runs when the later
    // requests arrive, and its bytes keep moving (progress is reported as
    // they pass).
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        requests += 1;
        const reader = request.body!.getReader();
        const pieces: Buffer[] = [];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          pieces.push(Buffer.from(value));
          await Bun.sleep(15);
        }
        received = Buffer.concat(pieces);
        await released;
        return new Response(null, { status: 200 });
      },
    });
    // Each request is served by its own service, as if by another API
    // replica; they share only the box.
    const replica = () =>
      new SandboxChannelAService({
        session: placement.session,
        workspaceRoot: root,
        transferLaunchYieldMs: 500,
      });
    const transferKey = crypto.randomUUID();
    let targets = 0;
    const upload = async () => {
      targets += 1;
      return {
        url: `${server.url}object`,
        requiredHeaders: {},
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      };
    };
    const { fingerprint } = await replica().digestWorkspaceFile("build/bundle.bin");
    const request = {
      transferKey,
      path: "build/bundle.bin",
      sizeBytes: bytes.byteLength,
      sha256,
      fingerprint,
    };
    try {
      const first = await replica().beginWorkspaceFileExport(
        { ...request, upload },
        { waitMs: 300 },
      );
      expect(first).toMatchObject({ state: "running", sizeBytes: bytes.byteLength });
      let second = await replica().beginWorkspaceFileExport(
        { ...request, upload },
        { waitMs: 300 },
      );
      for (let i = 0; i < 100 && second.state === "running" && second.transferredBytes === 0; i++) {
        await Bun.sleep(200);
        second = await replica().beginWorkspaceFileExport({ ...request, upload }, { waitMs: 300 });
      }
      if (second.state !== "running") throw new Error("expected the upload to still run");
      expect(second.transferredBytes).toBeGreaterThan(0);
      expect(second.transferredBytes).toBeLessThanOrEqual(bytes.byteLength);
      expect(targets).toBe(1);

      release();
      const done = await replica().beginWorkspaceFileExport({ ...request, upload });
      expect(done).toEqual({
        state: "completed",
        digest: { path: "build/bundle.bin", sizeBytes: bytes.byteLength, sha256 },
      });
      expect(targets).toBe(1);
      expect(requests).toBe(1);
      expect(received.equals(bytes)).toBeTrue();
      // The finished job stays as its result's record until the caller has
      // made it durable, so a follower on another replica during that window
      // reads the same completion, never a lost job or a second upload.
      expect(existsSync(`${transferRoot}/export-${transferKey}`)).toBeTrue();
      expect(await replica().beginWorkspaceFileExport({ ...request, upload })).toEqual(done);
      expect(targets).toBe(1);
      expect(requests).toBe(1);
      await replica().finishWorkspaceFileExport(transferKey);
      expect(existsSync(`${transferRoot}/export-${transferKey}`)).toBeFalse();
    } finally {
      release();
      server.stop(true);
    }
  });

  test("a job nobody follows keeps running to its end, and its result is read later", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    const bytes = Buffer.alloc(512 * 1024, 0x65);
    bytes.write("unwatched download", 0);
    const source = slowSource(bytes, 64 * 1024, 150);
    const operationId = crypto.randomUUID();
    const request = importRequest(operationId, bytes, `${source.server.url}unwatched`);
    const dir = `${transferRoot}/import-${operationId}`;
    try {
      const first = await new SandboxChannelAService({
        session: placement.session,
        workspaceRoot: root,
        transferLaunchYieldMs: 500,
      }).beginWorkspaceFileImport(request, { waitMs: 0 });
      expect(first).toMatchObject({ state: "running", sizeBytes: bytes.byteLength });
      // Nobody asks while it runs. The job ends on its own and records its
      // result, with the launch command (its retained process) gone.
      for (let i = 0; i < 100 && !existsSync(`${dir}/status`); i++) await Bun.sleep(100);
      expect(readFileSync(`${dir}/status`, "utf8")).toBe("0");
      const runner = Number(readFileSync(`${dir}/runner`, "utf8"));
      for (let i = 0; i < 50 && processAlive(runner); i++) await Bun.sleep(100);
      expect(processAlive(runner)).toBeFalse();
      expect(existsSync(`${dir}/config`)).toBeFalse();

      const done = await new SandboxChannelAService({
        session: placement.session,
        workspaceRoot: root,
      }).importWorkspaceFile(request);
      expect(done).toMatchObject({ replayed: false, revision: 1 });
      expect(readFileSync(join(root, "downloads/slow.bin")).equals(bytes)).toBeTrue();
      expect(source.requests()).toBe(1);
      expect(existsSync(dir)).toBeFalse();
    } finally {
      source.server.stop(true);
    }
  }, 60_000);

  test("a download that stops moving fails as stalled and leaves nothing behind", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    const bytes = Buffer.alloc(64 * 1024, 0x63);
    const server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      fetch() {
        return new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(bytes.subarray(0, 1024));
              // Then nothing more, without closing.
            },
          }),
          { headers: { "content-length": String(bytes.byteLength) } },
        );
      },
    });
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
      transferStallSeconds: 2,
    });
    const operationId = crypto.randomUUID();
    try {
      await expect(
        service.importWorkspaceFile(importRequest(operationId, bytes, `${server.url}stalled`)),
      ).rejects.toThrow(workspaceTransferStalledMessage(2));
      expect(existsSync(`${transferRoot}/import-${operationId}`)).toBeFalse();
      expect(readdirSync(join(root, "downloads"))).toEqual([]);
    } finally {
      server.stop(true);
    }
  });

  test("a transfer whose job disappears mid-download (sandbox restart) fails definitely", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    const bytes = Buffer.alloc(1024 * 1024, 0x64);
    const source = slowSource(bytes, 64 * 1024, 200);
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
      transferLaunchYieldMs: 500,
    });
    const operationId = crypto.randomUUID();
    const request = importRequest(operationId, bytes, `${source.server.url}restart`);
    const dir = `${transferRoot}/import-${operationId}`;
    try {
      const following = service.importWorkspaceFile(request);
      const outcome = following.then(
        () => null,
        (error: unknown) => error,
      );
      for (let i = 0; i < 50 && !existsSync(`${dir}/pid`); i++) await Bun.sleep(100);
      const pid = Number(readFileSync(`${dir}/pid`, "utf8"));
      const runner = Number(readFileSync(`${dir}/runner`, "utf8"));
      expect(pid).toBeGreaterThan(1);
      expect(runner).toBeGreaterThan(1);
      // What a restart does: the job's processes end and /tmp is cleared.
      process.kill(runner, "SIGKILL");
      process.kill(-pid, "SIGKILL");
      rmSync(dir, { recursive: true, force: true });
      const error = await outcome;
      expect(error).toBeInstanceOf(ChannelAUnavailableError);
      expect((error as Error).message).toBe(WORKSPACE_TRANSFER_LOST_MESSAGE);
      expect(existsSync(dir)).toBeFalse();
      expect(existsSync(join(root, "downloads/slow.bin"))).toBeFalse();

      // Trying again starts afresh and finishes.
      const again = await service.importWorkspaceFile(request);
      expect(again.replayed).toBe(false);
      expect(readFileSync(join(root, "downloads/slow.bin")).equals(bytes)).toBeTrue();
    } finally {
      source.server.stop(true);
    }
  }, 60_000);

  /** A job directory a lost run left behind, whose recorded processes are
   * unrelated ones: `runner` and `pid` name them, `ident` records other start
   * times, and its heartbeat is long stale. */
  function leftBehindJob(dir: string, runner: number, pid: number, extra: Record<string, string>) {
    mkdirSync(dir, { recursive: true });
    const old = String(Math.floor(Date.now() / 1000) - 600);
    writeFileSync(`${dir}/started`, old);
    writeFileSync(`${dir}/heartbeat`, old);
    writeFileSync(`${dir}/run.sh`, "exit 0\n");
    writeFileSync(`${dir}/runner`, String(runner));
    writeFileSync(`${dir}/pid`, String(pid));
    writeFileSync(`${dir}/ident`, "runner linux other-boot 1\njob linux other-boot 2\n");
    for (const [name, content] of Object.entries(extra)) writeFileSync(`${dir}/${name}`, content);
  }

  test("stale pid and runner files that name unrelated processes never stop them", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    const bytes = Buffer.alloc(64 * 1024, 0x66);
    const source = slowSource(bytes, 64 * 1024, 0);
    const operationId = crypto.randomUUID();
    const dir = `${transferRoot}/import-${operationId}`;
    const otherDir = `${transferRoot}/import-${crypto.randomUUID()}`;
    const exportKey = crypto.randomUUID();
    const exportDir = `${transferRoot}/export-${exportKey}`;
    // One process runs something else entirely; the other even names the
    // job's script on its command line, but started at another time.
    const plain = Bun.spawn(["sleep", "120"], { stdio: ["ignore", "ignore", "ignore"] });
    const lookalike = Bun.spawn(["bash", "-c", "sleep 120", `${dir}/run.sh`], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    const partial = join(root, ".opengeni-download-left-behind.tmp");
    writeFileSync(partial, "partial");
    try {
      leftBehindJob(dir, lookalike.pid, plain.pid, {});
      // Another operation's lost job, with a partial file in the workspace.
      leftBehindJob(otherDir, plain.pid, lookalike.pid, { temp: partial });
      leftBehindJob(exportDir, lookalike.pid, plain.pid, {});
      const service = new SandboxChannelAService({
        session: placement.session,
        workspaceRoot: root,
        transferLaunchYieldMs: 500,
      });
      // The launch replaces the lost job of its own operation and sweeps the
      // other one, without signalling either process.
      const done = await service.importWorkspaceFile(
        importRequest(operationId, bytes, `${source.server.url}fresh`),
      );
      expect(done).toMatchObject({ replayed: false });
      expect(readFileSync(join(root, "downloads/slow.bin")).equals(bytes)).toBeTrue();
      expect(existsSync(otherDir)).toBeFalse();
      expect(existsSync(partial)).toBeFalse();
      // Removing a job never signals a process that is not provably its own.
      await service.finishWorkspaceFileExport(exportKey);
      expect(existsSync(exportDir)).toBeFalse();
      expect(processAlive(plain.pid)).toBeTrue();
      expect(processAlive(lookalike.pid)).toBeTrue();
    } finally {
      plain.kill("SIGKILL");
      lookalike.kill("SIGKILL");
      source.server.stop(true);
    }
  }, 60_000);

  test("a stopped job removes its signed configuration and its partial file before it exits", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    const bytes = Buffer.alloc(1024 * 1024, 0x67);
    const source = slowSource(bytes, 64 * 1024, 200);
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
      transferLaunchYieldMs: 500,
    });
    const operationId = crypto.randomUUID();
    const dir = `${transferRoot}/import-${operationId}`;
    try {
      const first = await service.beginWorkspaceFileImport(
        importRequest(operationId, bytes, `${source.server.url}stopped?token=secret`),
        { waitMs: 300 },
      );
      expect(first).toMatchObject({ state: "running" });
      const temp = readFileSync(`${dir}/temp`, "utf8");
      for (let i = 0; i < 50 && !existsSync(temp); i++) await Bun.sleep(100);
      expect(existsSync(temp)).toBeTrue();
      expect(existsSync(`${dir}/config`)).toBeTrue();
      // What idle containment does: it stops the retained process.
      const runner = Number(readFileSync(`${dir}/runner`, "utf8"));
      process.kill(runner, "SIGTERM");
      for (let i = 0; i < 50 && processAlive(runner); i++) await Bun.sleep(100);
      expect(processAlive(runner)).toBeFalse();
      expect(existsSync(`${dir}/config`)).toBeFalse();
      expect(existsSync(temp)).toBeFalse();
      expect(existsSync(`${dir}/status`)).toBeFalse();
      expect(readdirSync(join(root, "downloads"))).toEqual([]);
    } finally {
      source.server.stop(true);
    }
  }, 60_000);

  test("a job whose heartbeat stops while it is followed fails as lost and leaves nothing", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    const bytes = Buffer.alloc(1024 * 1024, 0x68);
    const source = slowSource(bytes, 64 * 1024, 200);
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
      transferLaunchYieldMs: 500,
    });
    const operationId = crypto.randomUUID();
    const dir = `${transferRoot}/import-${operationId}`;
    try {
      const outcome = service
        .importWorkspaceFile(importRequest(operationId, bytes, `${source.server.url}lost`))
        .then(
          () => null,
          (error: unknown) => error,
        );
      for (let i = 0; i < 50 && !existsSync(`${dir}/pid`); i++) await Bun.sleep(100);
      const temp = readFileSync(`${dir}/temp`, "utf8");
      const runner = Number(readFileSync(`${dir}/runner`, "utf8"));
      const pid = Number(readFileSync(`${dir}/pid`, "utf8"));
      // Its processes die without a trace (as a killed process or a frozen
      // box does); the directory stays, with a heartbeat that ages.
      process.kill(runner, "SIGKILL");
      process.kill(-pid, "SIGKILL");
      for (let i = 0; i < 50 && (processAlive(runner) || processAlive(pid)); i++)
        await Bun.sleep(20);
      // Aged once, with nothing left to write it: a file written while the
      // directory is being removed would leave the directory behind.
      writeFileSync(`${dir}/heartbeat`, String(Math.floor(Date.now() / 1000) - 600));
      let error: unknown = undefined;
      for (let i = 0; i < 300 && error === undefined; i++) {
        error = await Promise.race([outcome, Bun.sleep(100).then(() => undefined)]);
      }
      expect(error).toBeInstanceOf(ChannelAUnavailableError);
      expect((error as Error).message).toBe(WORKSPACE_TRANSFER_LOST_MESSAGE);
      expect(existsSync(dir)).toBeFalse();
      expect(existsSync(temp)).toBeFalse();
      expect(existsSync(join(root, "downloads/slow.bin"))).toBeFalse();
    } finally {
      source.server.stop(true);
    }
  }, 60_000);

  /** A source that answers every request with `bytes` at once. */
  function fastSource(bytes: Buffer) {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        requests += 1;
        return new Response(bytes);
      },
    });
    return { server, requests: () => requests };
  }

  /** The process group of a process, from `ps`. */
  function processGroup(pid: number): number {
    const out = Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(pid)]);
    return Number(out.stdout.toString().trim());
  }

  function groupAlive(pgid: number): boolean {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  }

  test("an upload whose bytes changed without changing the file's metadata fails as changed after it was read", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    mkdirSync(join(root, "build"));
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 3, 0x41);
    writeFileSync(join(root, "build/mapped.bin"), bytes);
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
      transferLaunchYieldMs: 500,
    });
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        await request.arrayBuffer();
        return new Response(null, { status: 200 });
      },
    });
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    try {
      const digest = await service.digestWorkspaceFile("build/mapped.bin");
      // What a write through a memory mapping (or a filesystem with coarse
      // timestamps) leaves: the same size, inode and times, other bytes. The
      // digest is told to be of other bytes while the file's fingerprint is
      // still the current one, so only the hash of what is sent can tell.
      const stale = { ...digest, sha256: createHash("sha256").update("other").digest("hex") };
      const message =
        "file changed after it was read: build/mapped.bin; publish it again once it stops changing";
      await expect(
        service.exportWorkspaceFile({
          ...stale,
          upload: { url: `${server.url}single`, requiredHeaders: {}, expiresAt },
        }),
      ).rejects.toThrow(message);
      const half = 1024 * 1024;
      await expect(
        service.exportWorkspaceFile({
          ...stale,
          upload: {
            parts: [
              {
                partNumber: 1,
                offset: 0,
                sizeBytes: half,
                url: `${server.url}p1`,
                requiredHeaders: {},
              },
              {
                partNumber: 2,
                offset: half,
                sizeBytes: bytes.byteLength - half,
                url: `${server.url}p2`,
                requiredHeaders: {},
              },
            ],
            expiresAt,
          },
        }),
      ).rejects.toThrow(message);
      // The true digest still uploads, through both paths.
      await service.exportWorkspaceFile({
        ...digest,
        upload: { url: `${server.url}single`, requiredHeaders: {}, expiresAt },
      });
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test("an upload whose hash of the sent bytes was never written reports the hash as unavailable, not a changed file", async () => {
    // A hasher that ends without writing a digest (it failed, or the private
    // directory filled up) says nothing about the file. Once the flag exists,
    // this sha256sum succeeds and prints only an empty line.
    const shims = mkdtempSync(join(tmpdir(), "opengeni-hash-shim-"));
    const broken = join(shims, "broken");
    const real = Bun.which("sha256sum");
    if (!real) throw new Error("sha256sum is required");
    writeFileSync(
      join(shims, "sha256sum"),
      `#!/bin/sh\nif test -e ${JSON.stringify(broken)}; then cat >/dev/null; echo; exit 0; fi\nexec ${real} "$@"\n`,
      { mode: 0o755 },
    );
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        await request.arrayBuffer();
        return new Response(null, { status: 200 });
      },
    });
    try {
      const { session, root } = await makeBox();
      const placement = withPlacementPrivateStaging(session);
      // The box's own PATH is fixed, so every command it runs (and the job
      // its launch becomes) finds the shim first.
      const shimmed = new Proxy(placement.session, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver) as unknown;
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            const first = args[0] as { cmd?: unknown } | undefined;
            if (first && typeof first === "object" && typeof first.cmd === "string") {
              args[0] = { ...first, cmd: `export PATH=${shims}:"$PATH"; ${first.cmd}` };
            }
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
      mkdirSync(join(root, "build"));
      const bytes = Buffer.alloc(1024 * 1024 + 7, 0x48);
      writeFileSync(join(root, "build/hashed.bin"), bytes);
      const service = new SandboxChannelAService({
        session: shimmed,
        workspaceRoot: root,
        transferLaunchYieldMs: 500,
      });
      const digest = await service.digestWorkspaceFile("build/hashed.bin");
      writeFileSync(broken, "");
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      const half = 512 * 1024;
      for (const upload of [
        { url: `${server.url}single`, requiredHeaders: {}, expiresAt },
        {
          parts: [
            {
              partNumber: 1,
              offset: 0,
              sizeBytes: half,
              url: `${server.url}p1`,
              requiredHeaders: {},
            },
            {
              partNumber: 2,
              offset: half,
              sizeBytes: bytes.byteLength - half,
              url: `${server.url}p2`,
              requiredHeaders: {},
            },
          ],
          expiresAt,
        },
      ]) {
        const failure = await service.exportWorkspaceFile({ ...digest, upload }).then(
          () => null,
          (error: unknown) => String(error),
        );
        expect(failure).not.toBeNull();
        expect(failure).not.toContain("changed");
        expect(failure).toContain("Workspace file upload is temporarily unavailable.");
      }
    } finally {
      server.stop(true);
      rmSync(shims, { recursive: true, force: true });
    }
  }, 60_000);

  test("two requests that both find a finished import report the same saved file, with or without overwrite", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    const bytes = Buffer.alloc(256 * 1024, 0x42);
    bytes.write("raced import", 0);
    const source = fastSource(bytes);
    const replica = () =>
      new SandboxChannelAService({
        session: placement.session,
        workspaceRoot: root,
        transferLaunchYieldMs: 500,
      });
    try {
      for (const overwrite of [false, true]) {
        const operationId = crypto.randomUUID();
        const dir = `${transferRoot}/import-${operationId}`;
        const request = {
          ...importRequest(operationId, bytes, `${source.server.url}raced`),
          destinationPath: `downloads/raced-${overwrite}.bin`,
          overwrite,
          mayReplaceExisting: overwrite,
        };
        if (overwrite) {
          mkdirSync(join(root, "downloads"), { recursive: true });
          writeFileSync(join(root, request.destinationPath), "older contents");
        }
        // The job finishes before anyone reads it; then two replicas read it
        // at the same moment.
        // Kept unread (as a request that ended before reading it would).
        const begun = await replica().beginWorkspaceFileImport(request, {
          waitMs: 0,
          keepResult: true,
        });
        expect(["running", "completed"]).toContain(begun.state);
        for (let i = 0; i < 100 && !existsSync(`${dir}/status`); i++) await Bun.sleep(50);
        const [a, b] = await Promise.all([
          replica().importWorkspaceFile(request),
          replica().importWorkspaceFile(request),
        ]);
        for (const receipt of [a, b]) {
          expect(receipt).toMatchObject({
            destinationPath: request.destinationPath,
            sizeBytes: bytes.byteLength,
            sha256: request.sha256,
          });
        }
        expect(readFileSync(join(root, request.destinationPath)).equals(bytes)).toBeTrue();
        expect(
          readdirSync(join(root, "downloads")).filter((name) => name.endsWith(".tmp")),
        ).toEqual([]);
        expect(existsSync(dir)).toBeFalse();
      }
      expect(source.requests()).toBe(2);
    } finally {
      source.server.stop(true);
    }
  }, 60_000);

  test("a finished import nobody reads leaves its file in place, and the settle script reports its receipt", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    const bytes = Buffer.alloc(128 * 1024, 0x43);
    const source = fastSource(bytes);
    const operationId = crypto.randomUUID();
    const dir = `${transferRoot}/import-${operationId}`;
    const request = importRequest(operationId, bytes, `${source.server.url}unread`);
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
      transferLaunchYieldMs: 500,
    });
    try {
      await service.beginWorkspaceFileImport(request, { waitMs: 0, keepResult: true });
      for (let i = 0; i < 100 && !existsSync(`${dir}/status`); i++) await Bun.sleep(50);
      // Nobody read it, yet the file is in place and no partial file is left.
      expect(readFileSync(join(root, "downloads/slow.bin")).equals(bytes)).toBeTrue();
      expect(readdirSync(join(root, "downloads"))).toEqual(["slow.bin"]);
      // What the reconciler runs once the job's process is settled: it
      // reports the receipt and keeps the finished job.
      const settled = Bun.spawnSync(["bash", "-c", workspaceTransferSettleScript()]);
      const receipts = parseWorkspaceTransferReceipts(settled.stdout.toString()).filter(
        (receipt) => receipt.operationId === operationId,
      );
      expect(receipts).toEqual([
        {
          kind: "import",
          operationId,
          outcome: "created",
          destinationPathSha256: workspaceDestinationPathSha256("downloads/slow.bin"),
          sizeBytes: bytes.byteLength,
          sha256: request.sha256,
        },
      ]);
      expect(existsSync(`${dir}/status`)).toBeTrue();
      await service.finishWorkspaceFileImport(operationId);
      expect(existsSync(dir)).toBeFalse();
      // A request that comes after reads the same file as saved.
      expect(await service.importWorkspaceFile(request)).toMatchObject({ replayed: true });
      expect(source.requests()).toBe(1);
    } finally {
      source.server.stop(true);
    }
  }, 60_000);

  test("a long destination path gives a whole receipt: it names the destination by its digest", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    const bytes = Buffer.alloc(64 * 1024, 0x4c);
    const source = fastSource(bytes);
    const operationId = crypto.randomUUID();
    const dir = `${transferRoot}/import-${operationId}`;
    // As long as the box's own path limit allows under this root (the
    // receipt used to be cut above about 890 bytes).
    const segments = Math.floor((4_000 - root.length) / 201);
    const destinationPath = `${"p".repeat(200)}/`.repeat(segments) + "long.bin";
    expect(destinationPath.length).toBeGreaterThan(3_500);
    const request = importRequest(operationId, bytes, `${source.server.url}long`, destinationPath);
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
      transferLaunchYieldMs: 500,
    });
    try {
      await service.beginWorkspaceFileImport(request, { waitMs: 0, keepResult: true });
      for (let i = 0; i < 100 && !existsSync(`${dir}/status`); i++) await Bun.sleep(50);
      expect(readFileSync(join(root, destinationPath)).equals(bytes)).toBeTrue();
      const settled = Bun.spawnSync(["bash", "-c", workspaceTransferSettleScript()]);
      const line = settled.stdout
        .toString()
        .split("\n")
        .find((each) => each.includes(operationId));
      expect(line?.length ?? 0).toBeLessThan(400);
      expect(
        parseWorkspaceTransferReceipts(settled.stdout.toString()).filter(
          (receipt) => receipt.operationId === operationId,
        ),
      ).toEqual([
        {
          kind: "import",
          operationId,
          outcome: "created",
          destinationPathSha256: workspaceDestinationPathSha256(destinationPath),
          sizeBytes: bytes.byteLength,
          sha256: request.sha256,
        },
      ]);
      await service.finishWorkspaceFileImport(operationId);
      expect(existsSync(dir)).toBeFalse();
    } finally {
      source.server.stop(true);
    }
  }, 60_000);

  test("the transfer dies with its shell: killing only the shell's group ends the transfer and leaves nothing", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    const bytes = Buffer.alloc(1024 * 1024, 0x44);
    const source = slowSource(bytes, 32 * 1024, 200);
    const operationId = crypto.randomUUID();
    const dir = `${transferRoot}/import-${operationId}`;
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
      transferLaunchYieldMs: 500,
    });
    try {
      await service.beginWorkspaceFileImport(
        importRequest(operationId, bytes, `${source.server.url}orphan?token=secret`),
        { waitMs: 300 },
      );
      for (let i = 0; i < 50 && !existsSync(`${dir}/pid`); i++) await Bun.sleep(100);
      const temp = readFileSync(`${dir}/temp`, "utf8");
      for (let i = 0; i < 50 && !existsSync(temp); i++) await Bun.sleep(100);
      const runner = Number(readFileSync(`${dir}/runner`, "utf8"));
      const body = Number(readFileSync(`${dir}/pid`, "utf8"));
      const runnerGroup = processGroup(runner);
      expect(runnerGroup).toBeGreaterThan(1);
      // Never this test's own group (the local box may start the shell in it).
      const ownGroup = processGroup(process.pid);
      // The transfer runs in a group of its own.
      expect(processGroup(body)).toBe(body);
      expect(body).not.toBe(runnerGroup);
      // What a host without per-command cgroups does to a command it ends:
      // it kills only that command's own group, without warning.
      if (runnerGroup === ownGroup) process.kill(runner, "SIGKILL");
      else process.kill(-runnerGroup, "SIGKILL");
      for (let i = 0; i < 80 && (groupAlive(body) || existsSync(dir)); i++) await Bun.sleep(100);
      expect(groupAlive(body)).toBeFalse();
      expect(existsSync(dir)).toBeFalse();
      expect(existsSync(temp)).toBeFalse();
      expect(readdirSync(join(root, "downloads"))).toEqual([]);
    } finally {
      source.server.stop(true);
    }
  }, 60_000);

  test("the settle script sweeps a job killed outright and leaves a running job alone", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    const bytes = Buffer.alloc(1024 * 1024, 0x45);
    const source = slowSource(bytes, 32 * 1024, 200);
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
      transferLaunchYieldMs: 500,
    });
    const killedId = crypto.randomUUID();
    const runningId = crypto.randomUUID();
    const killedDir = `${transferRoot}/import-${killedId}`;
    const runningDir = `${transferRoot}/import-${runningId}`;
    try {
      for (const id of [killedId, runningId]) {
        await service.beginWorkspaceFileImport(
          {
            ...importRequest(id, bytes, `${source.server.url}${id}?token=secret`),
            destinationPath: `downloads/${id}.bin`,
          },
          { waitMs: 300 },
        );
      }
      for (let i = 0; i < 50 && !existsSync(`${killedDir}/pid`); i++) await Bun.sleep(100);
      const temp = readFileSync(`${killedDir}/temp`, "utf8");
      for (let i = 0; i < 50 && !existsSync(temp); i++) await Bun.sleep(100);
      const runner = Number(readFileSync(`${killedDir}/runner`, "utf8"));
      const body = Number(readFileSync(`${killedDir}/pid`, "utf8"));
      // What cgroup containment does: everything dies at once, so no trap
      // and no watchdog runs, and the signed configuration and the partial
      // file stay behind.
      const runnerGroup = processGroup(runner);
      if (runnerGroup === processGroup(process.pid)) process.kill(runner, "SIGKILL");
      else process.kill(-runnerGroup, "SIGKILL");
      process.kill(-body, "SIGKILL");
      await Bun.sleep(300);
      expect(existsSync(`${killedDir}/config`)).toBeTrue();
      expect(existsSync(temp)).toBeTrue();

      const settled = Bun.spawnSync(["bash", "-c", workspaceTransferSettleScript()]);
      expect(settled.exitCode).toBe(0);
      expect(existsSync(killedDir)).toBeFalse();
      expect(existsSync(temp)).toBeFalse();
      // The running job is untouched and finishes.
      expect(existsSync(`${runningDir}/config`)).toBeTrue();
      const done = await service.importWorkspaceFile({
        ...importRequest(runningId, bytes, `${source.server.url}${runningId}`),
        destinationPath: `downloads/${runningId}.bin`,
      });
      expect(done).toMatchObject({ replayed: false });
    } finally {
      source.server.stop(true);
    }
  }, 60_000);

  test("a transfer that never reaches storage fails with its own text, not as stalled", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    // Accepts connections and never answers, so a TLS handshake never ends.
    const sockets: Array<{ end(): void }> = [];
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(socket) {
          sockets.push(socket);
        },
        data() {},
      },
    });
    const service = new SandboxChannelAService({
      session: placement.session,
      workspaceRoot: root,
      transferConnectSeconds: 2,
      transferStallSeconds: 60,
    });
    const bytes = Buffer.from("never sent");
    const operationId = crypto.randomUUID();
    try {
      await expect(
        service.importWorkspaceFile(
          importRequest(operationId, bytes, `https://127.0.0.1:${listener.port}/object`),
        ),
      ).rejects.toThrow(workspaceTransferUnreachableMessage(2));
      expect(existsSync(`${transferRoot}/import-${operationId}`)).toBeFalse();
    } finally {
      for (const socket of sockets) socket.end();
      listener.stop(true);
    }
  }, 60_000);

  test("a large existing target is checked inside the job: starting or running, never lost", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    // Sparse, so it takes no disk; hashing it still reads every byte.
    const sizeBytes = 3 * 1024 * 1024 * 1024;
    // The expected bytes are all zeros, like the sparse target, so the
    // target already matches and the import replays it.
    const hash = createHash("sha256");
    const zeros = Buffer.alloc(8 * 1024 * 1024);
    for (let left = sizeBytes; left > 0; left -= zeros.byteLength) {
      hash.update(left >= zeros.byteLength ? zeros : zeros.subarray(0, left));
    }
    const sha256 = hash.digest("hex");
    mkdirSync(join(root, "downloads"), { recursive: true });
    const target = join(root, "downloads/slow.bin");
    const sparse = Bun.spawnSync(["truncate", "-s", String(sizeBytes), target]);
    expect(sparse.exitCode).toBe(0);
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        requests += 1;
        return new Response("x".repeat(16));
      },
    });
    const request = (operationId: string, overrides: Record<string, unknown> = {}) => ({
      operationId,
      destinationPath: "downloads/slow.bin",
      overwrite: false,
      mayReplaceExisting: false,
      createParents: true,
      sizeBytes,
      sha256,
      source: {
        url: `${server.url}object`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      },
      ...overrides,
    });
    const service = () =>
      new SandboxChannelAService({
        session: placement.session,
        workspaceRoot: root,
        transferLaunchYieldMs: 50,
      });
    const follow = async (input: ReturnType<typeof request>) => {
      const states: string[] = [];
      for (;;) {
        const step = await service().beginWorkspaceFileImport(input as never, { waitMs: 0 });
        states.push(step.state);
        if (step.state === "completed") return { states, receipt: step.receipt };
        await Bun.sleep(50);
      }
    };
    try {
      const replay = await follow(request(crypto.randomUUID()));
      // Hashing the target takes longer than the launch's yield, so calls see
      // the job running (with the hash's progress) until it replays; nothing
      // reports it lost.
      expect(replay.states).toContain("running");
      expect(replay.receipt).toMatchObject({ replayed: true });
      expect(requests).toBe(0);

      // Overwriting with other bytes checks the same large target first, then
      // downloads and replaces it.
      const small = Buffer.from("x".repeat(16));
      const overwrite = await follow(
        request(crypto.randomUUID(), {
          overwrite: true,
          mayReplaceExisting: true,
          sizeBytes: small.byteLength,
          sha256: createHash("sha256").update(small).digest("hex"),
        }),
      );
      expect(overwrite.receipt).toMatchObject({ replayed: false });
      expect(readFileSync(target).equals(small)).toBeTrue();
      expect(requests).toBe(1);
    } finally {
      server.stop(true);
      rmSync(target, { force: true });
    }
  }, 120_000);

  test("a repeated digest joins the running read from another replica, keeps its result, and reads a changed file again", async () => {
    const { session, root } = await makeBox();
    const placement = withPlacementPrivateStaging(session);
    // Sparse, so it takes no disk; hashing still reads every byte, which
    // takes longer than the launch's yield.
    const sizeBytes = 3 * 1024 * 1024 * 1024;
    const hash = createHash("sha256");
    const zeros = Buffer.alloc(8 * 1024 * 1024);
    for (let left = sizeBytes; left > 0; left -= zeros.byteLength) {
      hash.update(left >= zeros.byteLength ? zeros : zeros.subarray(0, left));
    }
    const sha256 = hash.digest("hex");
    const target = join(root, "large.bin");
    expect(Bun.spawnSync(["truncate", "-s", String(sizeBytes), target]).exitCode).toBe(0);
    const transferKey = crypto.randomUUID();
    const dir = `${transferRoot}/digest-${transferKey}`;
    // Each call is served by its own service, as if by another API replica.
    const replica = () =>
      new SandboxChannelAService({
        session: placement.session,
        workspaceRoot: root,
        transferLaunchYieldMs: 500,
      });
    try {
      const first = await replica().beginWorkspaceFileDigest(
        { transferKey, path: "large.bin" },
        { waitMs: 0 },
      );
      if (first.state !== "running") throw new Error("expected the read to still run");
      const runner = readFileSync(`${dir}/runner`, "utf8");
      const seen = [first.transferredBytes];
      let step = first as Awaited<ReturnType<SandboxChannelAService["beginWorkspaceFileDigest"]>>;
      while (step.state === "running") {
        await Bun.sleep(100);
        step = await replica().beginWorkspaceFileDigest(
          { transferKey, path: "large.bin" },
          { waitMs: 0 },
        );
        if (step.state === "running") {
          expect(step.sizeBytes).toBe(sizeBytes);
          seen.push(step.transferredBytes);
          // Every call followed the same job: the read never started over.
          expect(readFileSync(`${dir}/runner`, "utf8")).toBe(runner);
        }
      }
      expect(seen.length).toBeGreaterThan(1);
      for (let i = 1; i < seen.length; i++) expect(seen[i]!).toBeGreaterThanOrEqual(seen[i - 1]!);
      expect(step.digest).toMatchObject({ path: "large.bin", sizeBytes, sha256 });

      // A finished digest is kept and returned again at once while the file is
      // unchanged, without reading it again.
      const startedAt = Date.now();
      const again = await replica().beginWorkspaceFileDigest(
        { transferKey, path: "large.bin" },
        { waitMs: 0 },
      );
      expect(again).toEqual(step);
      expect(Date.now() - startedAt).toBeLessThan(5_000);

      // A file changed since it was read is read again.
      writeFileSync(target, "changed");
      const changed = await replica().beginWorkspaceFileDigest({
        transferKey,
        path: "large.bin",
      });
      expect(changed).toMatchObject({
        state: "completed",
        digest: {
          sizeBytes: 7,
          sha256: createHash("sha256").update("changed").digest("hex"),
        },
      });
      await replica().finishWorkspaceFileExport(transferKey);
      expect(existsSync(dir)).toBeFalse();
    } finally {
      rmSync(target, { force: true });
    }
  }, 120_000);

  // The job streams the file through fixed buffers, so the memory of its
  // processes stays flat however large the file is. Linux reads each
  // process's resident memory from /proc.
  test.skipIf(process.platform !== "linux")(
    "a large upload through the job keeps the job's memory flat",
    async () => {
      const { session, root } = await makeBox();
      const placement = withPlacementPrivateStaging(session);
      const sizeBytes = Number(process.env.OPENGENI_TRANSFER_PROBE_BYTES) || 1024 * 1024 * 1024;
      const target = join(root, "large.bin");
      expect(Bun.spawnSync(["truncate", "-s", String(sizeBytes), target]).exitCode).toBe(0);
      let received = 0;
      const server = Bun.serve({
        port: 0,
        idleTimeout: 0,
        // The server's own default body limit is 128 MB.
        maxRequestBodySize: Number.MAX_SAFE_INTEGER,
        async fetch(request) {
          for await (const chunk of request.body!) received += chunk.byteLength;
          return new Response(null, { status: 200 });
        },
      });
      const service = new SandboxChannelAService({
        session: placement.session,
        workspaceRoot: root,
        transferLaunchYieldMs: 50,
      });
      const transferKey = crypto.randomUUID();
      const dir = `${transferRoot}/export-${transferKey}`;
      /** Resident bytes of the job's runner and everything under it. */
      const treeResidentBytes = (rootPid: number): number => {
        const parents = new Map<number, number>();
        const resident = new Map<number, number>();
        for (const entry of readdirSync("/proc")) {
          if (!/^\d+$/u.test(entry)) continue;
          try {
            const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
            const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
            parents.set(Number(entry), Number(fields[1]));
            resident.set(Number(entry), Number(fields[21]) * 4096);
          } catch {
            // The process ended while it was read.
          }
        }
        let total = 0;
        for (const [pid, bytes] of resident) {
          for (let at: number | undefined = pid; at && at > 1; at = parents.get(at)) {
            if (at === rootPid) {
              total += bytes;
              break;
            }
          }
        }
        return total;
      };
      try {
        const digest = await service.digestWorkspaceFile("large.bin");
        const startedAt = performance.now();
        let peak = 0;
        let step = await service.beginWorkspaceFileExport(
          {
            transferKey,
            path: "large.bin",
            sizeBytes,
            sha256: digest.sha256,
            fingerprint: digest.fingerprint,
            upload: async () => ({
              url: `${server.url}object`,
              requiredHeaders: {},
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
            }),
          },
          { waitMs: 0 },
        );
        const runner = Number(readFileSync(`${dir}/runner`, "utf8").trim().split(/\s/u)[0]);
        expect(Number.isSafeInteger(runner) && runner > 1).toBeTrue();
        while (step.state === "running") {
          peak = Math.max(peak, treeResidentBytes(runner));
          await Bun.sleep(100);
          step = await service.beginWorkspaceFileExport(
            {
              transferKey,
              path: "large.bin",
              sizeBytes,
              sha256: digest.sha256,
              fingerprint: digest.fingerprint,
              upload: async () => {
                throw new Error("a running upload asks for no other target");
              },
            },
            { waitMs: 0 },
          );
        }
        const seconds = (performance.now() - startedAt) / 1000;
        expect(step).toMatchObject({ state: "completed", digest: { sizeBytes } });
        expect(received).toBe(sizeBytes);
        expect(peak).toBeGreaterThan(0);
        // Shell, curl and the meter together; nothing grows with the file.
        expect(peak).toBeLessThan(96 * 1024 * 1024);
        console.info(
          `job upload of ${sizeBytes} bytes: ${(sizeBytes / 1024 / 1024 / seconds).toFixed(0)} MiB/s, job tree peak RSS ${(peak / 1024 / 1024).toFixed(1)} MiB`,
        );
        await service.finishWorkspaceFileExport(transferKey);
      } finally {
        server.stop(true);
        rmSync(target, { force: true });
      }
    },
    300_000,
  );
});

describe("P4.4 SandboxChannelAService — Git (real local box)", () => {
  async function makeRepoWithStagedChange(): Promise<{
    svc: SandboxChannelAService;
    session: LiveLocalSession;
  }> {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    // init a repo, commit a baseline, then make a staged change.
    await svc.terminalExec({
      command:
        "git init -q && git config user.email t@t.io && git config user.name t && git config commit.gpgsign false",
      cwd: "",
      timeoutMs: 20000,
      emitStream: false,
    });
    await svc.fsWrite({
      path: "file.txt",
      encoding: "utf8",
      content: "line one\nline two\nline three\n",
      overwrite: true,
      createParents: true,
    });
    await svc.terminalExec({
      command: "git add file.txt && git commit -q -m baseline",
      cwd: "",
      timeoutMs: 20000,
      emitStream: false,
    });
    // modify + stage
    await svc.fsWrite({
      path: "file.txt",
      encoding: "utf8",
      content: "line one\nline two changed\nline three\nline four\n",
      overwrite: true,
      createParents: true,
    });
    await svc.terminalExec({
      command: "git add file.txt",
      cwd: "",
      timeoutMs: 20000,
      emitStream: false,
    });
    return { svc, session };
  }

  test("git status on a repo with a staged change reports the file", async () => {
    const { svc } = await makeRepoWithStagedChange();
    const status = await svc.gitStatus({ path: "" });
    expect(status.isRepo).toBe(true);
    expect(status.headOid).toMatch(/^[0-9a-f]{40,64}$/);
    expect(status.files.length).toBeGreaterThanOrEqual(1);
    const file = status.files.find((f) => f.path === "file.txt");
    expect(file).toBeDefined();
    expect(file!.index).toBe("modified"); // staged
  });

  test("confinement control records cannot collide with legitimate payload output", async () => {
    const { svc } = await makeRepoWithStagedChange();
    for (const path of [
      "__OPENGENI_FS_NOT_FOUND__",
      "__OPENGENI_FS_ESCAPE__",
      "__OPENGENI_FS_SYMLINK__",
      "__OPENGENI_FS_CONFINED_OK__",
      "__OPENGENI_FS_CONFINED_END__:0__",
    ]) {
      await svc.fsWrite({
        path,
        encoding: "utf8",
        content: `${path}\n`,
        overwrite: true,
        createParents: true,
      });
    }

    const list = await svc.fsList({
      path: "",
      depth: 1,
      maxEntries: 100,
      includeHidden: true,
    });
    expect(list.root.children?.map((node) => node.path)).toEqual(
      expect.arrayContaining([
        "__OPENGENI_FS_NOT_FOUND__",
        "__OPENGENI_FS_ESCAPE__",
        "__OPENGENI_FS_SYMLINK__",
        "__OPENGENI_FS_CONFINED_OK__",
        "__OPENGENI_FS_CONFINED_END__:0__",
      ]),
    );

    const status = await svc.gitStatus({ path: "" });
    expect(status.files.map((file) => file.path)).toEqual(
      expect.arrayContaining([
        "__OPENGENI_FS_NOT_FOUND__",
        "__OPENGENI_FS_ESCAPE__",
        "__OPENGENI_FS_SYMLINK__",
        "__OPENGENI_FS_CONFINED_OK__",
        "__OPENGENI_FS_CONFINED_END__:0__",
      ]),
    );
  });

  test("git diff --staged parses into structured hunks (the Pierre feed)", async () => {
    const { svc } = await makeRepoWithStagedChange();
    const diff = await svc.gitDiff({
      path: "",
      staged: true,
      includeUntracked: false,
      pathspec: [],
      contextLines: 3,
      maxBytesPerFile: 512 * 1024,
    });
    expect(diff.files.length).toBe(1);
    const f = diff.files[0]!;
    expect(f.path).toBe("file.txt");
    expect(f.isBinary).toBe(false);
    expect(f.additions).toBeGreaterThan(0);
    expect(f.hunks.length).toBeGreaterThanOrEqual(1);
    const hunk = f.hunks[0]!;
    // the hunk carries typed add/del/context lines with gutter line numbers
    expect(hunk.lines.some((l) => l.type === "add" && l.newNo !== null && l.oldNo === null)).toBe(
      true,
    );
    expect(hunk.lines.some((l) => l.type === "del" && l.oldNo !== null && l.newNo === null)).toBe(
      true,
    );
    expect(hunk.lines.some((l) => l.type === "context")).toBe(true);
  });

  test("git diff joins every nested provider read before surfacing a failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-channel-a-settle-"));
    temporaryRoots.push(root);
    runFixtureCommand(
      root,
      [
        "git init -q",
        "git config user.email t@t.io",
        "git config user.name t",
        "git config commit.gpgsign false",
        "printf 'base\\n' > file.txt",
        "git add file.txt",
        "git commit -q -m base",
        "printf 'changed\\n' > file.txt",
      ].join(" && "),
    );

    const modalLike = makeModalLikeExecOnlySession(root, {
      transformStdout: (stdout, args) =>
        args.cmd.includes("diff --no-color -z --numstat")
          ? stdout.replace("__OPENGENI_GIT_CHUNK_V1__", "__OPENGENI_GIT_CHUNK_INVALID__")
          : stdout,
    });
    const execCommand = modalLike.session.execCommand!;
    let siblingSettled = false;
    modalLike.session.execCommand = async (args) => {
      const running = execCommand(args);
      if (args.cmd.includes("diff --no-color -U3")) {
        await Bun.sleep(25);
        const output = await running;
        siblingSettled = true;
        return output;
      }
      return await running;
    };

    const svc = new SandboxChannelAService({ session: modalLike.session, workspaceRoot: root });
    await expect(
      svc.gitDiff({
        path: "",
        staged: false,
        includeUntracked: false,
        pathspec: [],
        contextLines: 3,
        maxBytesPerFile: 512 * 1024,
      }),
    ).rejects.toBeInstanceOf(ChannelAUnavailableError);
    expect(siblingSettled).toBe(true);
  });

  test("workspace-review diff includes bounded text, binary, and oversized untracked files", async () => {
    const { svc } = await makeRepoWithStagedChange();
    await svc.fsWrite({
      path: "-new file.txt",
      encoding: "utf8",
      content: "first\nsecond",
      overwrite: true,
      createParents: true,
    });
    const outside = `/tmp/opengeni-channel-a-diff-${crypto.randomUUID()}.txt`;
    const links = await svc.terminalExec({
      command: [
        `printf 'must not leak' > '${outside}'`,
        `ln -s '${outside}' external-link`,
        "ln -s file.txt internal-link",
      ].join(" && "),
      cwd: "",
      timeoutMs: 20_000,
      emitStream: false,
    });
    expect(links.exitCode).toBe(0);
    await svc.fsWrite({
      path: "empty.txt",
      encoding: "utf8",
      content: "",
      overwrite: true,
      createParents: true,
    });
    await svc.fsWrite({
      path: "asset.bin",
      encoding: "base64",
      content: Buffer.from([0, 1, 2, 3]).toString("base64"),
      overwrite: true,
      createParents: true,
    });
    await svc.fsWrite({
      path: "large.txt",
      encoding: "utf8",
      content: "one\ntwo\nthree\n",
      overwrite: true,
      createParents: true,
    });

    const native = await svc.gitDiff({
      path: "",
      staged: false,
      includeUntracked: false,
      pathspec: [],
      contextLines: 3,
      maxBytesPerFile: 8,
    });
    expect(native.files).toEqual([]);

    const review = await svc.gitDiff({
      path: "",
      staged: false,
      includeUntracked: true,
      pathspec: [],
      contextLines: 3,
      maxBytesPerFile: 8,
    });
    const text = review.files.find((file) => file.path === "-new file.txt");
    expect(text?.status).toBe("untracked");
    expect(text?.additions).toBe(2);
    expect(text?.truncated).toBe(true);
    expect(text?.hunks).toEqual([]);

    const empty = review.files.find((file) => file.path === "empty.txt");
    expect(empty?.status).toBe("untracked");
    expect(empty?.additions).toBe(0);
    expect(empty?.truncated).toBe(false);
    expect(empty?.hunks).toEqual([]);

    const binary = review.files.find((file) => file.path === "asset.bin");
    expect(binary?.isBinary).toBe(true);
    expect(binary?.additions).toBe(0);
    expect(binary?.truncated).toBe(false);

    const large = review.files.find((file) => file.path === "large.txt");
    expect(large?.additions).toBe(3);
    expect(large?.truncated).toBe(true);

    const externalLink = review.files.find((file) => file.path === "external-link");
    expect(externalLink?.truncated).toBe(true);
    expect(externalLink?.hunks).toEqual([]);
    expect(JSON.stringify(externalLink)).not.toContain("must not leak");
    const internalLink = review.files.find((file) => file.path === "internal-link");
    expect(internalLink?.hunks[0]?.lines.map((line) => line.text)).toEqual(["file.txt"]);

    const fullText = await svc.gitDiff({
      path: "",
      staged: false,
      includeUntracked: true,
      pathspec: ["-new file.txt"],
      contextLines: 3,
      maxBytesPerFile: 1024,
    });
    expect(fullText.files).toHaveLength(1);
    expect(fullText.files[0]?.hunks[0]?.lines.map((line) => line.text)).toEqual([
      "first",
      "second",
    ]);
    const fullLink = await svc.gitDiff({
      path: "",
      staged: false,
      includeUntracked: true,
      pathspec: ["external-link"],
      contextLines: 3,
      maxBytesPerFile: 1_024,
    });
    expect(fullLink.files[0]?.hunks[0]?.lines.map((line) => line.text)).toEqual([outside]);
    expect(JSON.stringify(fullLink)).not.toContain("must not leak");
    await svc.terminalExec({
      command: `rm -f '${outside}'`,
      cwd: "",
      timeoutMs: 20_000,
      emitStream: false,
    });
  });

  test("execCommand-only Git capture stays below Modal's retained-output cap", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-channel-a-modal-cap-"));
    temporaryRoots.push(root);
    const marker = "OPENGENI_MODAL_DIFF_TRANSPORT";
    const outside = join(tmpdir(), `opengeni-channel-a-outside-${crypto.randomUUID()}.txt`);
    temporaryRoots.push(outside);
    runFixtureCommand(
      root,
      [
        `printf 'outside secret' > '${outside}'`,
        "git init -q",
        "git config user.email test@opengeni.local",
        "git config user.name Opengeni",
        "git config commit.gpgsign false",
        `printf 'export const marker = "BASE";\\n' > server.ts`,
        `printf 'base\\n' > staged-and-unstaged.txt`,
        `printf 'delete me\\n' > deleted.txt`,
        `printf 'rename me\\n' > old-name.txt`,
        "git add -A",
        "git commit -q -m baseline",
        `printf 'export const marker = "${marker}";\\n' > server.ts`,
        `printf 'staged ${marker}\\n' > staged-and-unstaged.txt`,
        "git add staged-and-unstaged.txt",
        `printf 'final ${marker}\\n' > staged-and-unstaged.txt`,
        "git rm -q deleted.txt",
        "git mv old-name.txt renamed.txt",
        `printf 'untracked ${marker}\\n' > notes.txt`,
        "head -c 2621440 /dev/zero > too-large.bin",
        `ln -s server.ts internal-link`,
        `ln -s '${outside}' external-link`,
      ].join(" && "),
    );
    const modalLike = makeModalLikeExecOnlySession(root);
    const svc = new SandboxChannelAService({
      session: modalLike.session,
      workspaceRoot: root,
    });

    const diff = await svc.gitDiff({
      path: "",
      staged: false,
      includeUntracked: true,
      fromRef: "HEAD",
      pathspec: [],
      contextLines: 3,
      maxBytesPerFile: 2 * 1024 * 1024,
    });

    expect(modalLike.truncatedResponses()).toBe(0);
    expect(
      diff.files
        .find((file) => file.path === "server.ts")
        ?.hunks.some((hunk) => hunk.lines.some((line) => line.text.includes(marker))),
    ).toBe(true);
    expect(diff.files.find((file) => file.path === "staged-and-unstaged.txt")?.status).toBe(
      "modified",
    );
    expect(diff.files.find((file) => file.path === "deleted.txt")?.status).toBe("deleted");
    expect(diff.files.find((file) => file.path === "renamed.txt")?.oldPath).toBe("old-name.txt");
    expect(
      diff.files
        .find((file) => file.path === "notes.txt")
        ?.hunks[0]?.lines.some((line) => line.text.includes(marker)),
    ).toBe(true);
    expect(diff.files.find((file) => file.path === "too-large.bin")).toMatchObject({
      status: "untracked",
      isBinary: true,
      additions: 0,
      truncated: true,
      hunks: [],
    });
    expect(
      diff.files
        .find((file) => file.path === "internal-link")
        ?.hunks[0]?.lines.map((line) => line.text),
    ).toEqual(["server.ts"]);
    const external = diff.files.find((file) => file.path === "external-link");
    expect(external?.hunks[0]?.lines.map((line) => line.text)).toEqual([outside]);
    expect(JSON.stringify(external)).not.toContain("outside secret");
  });

  test("a merge-base branch diff shows only the branch's own changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-channel-a-merge-base-"));
    temporaryRoots.push(root);
    runFixtureCommand(
      root,
      [
        "git init -q -b main",
        "git config user.email test@opengeni.local",
        "git config user.name Opengeni",
        "git config commit.gpgsign false",
        "printf 'base\\n' > shared.txt",
        "git add -A",
        "git commit -q -m base",
        "git switch -q -c feature",
        "printf 'branch work\\n' > feature.txt",
        "git add -A",
        "git commit -q -m feature",
        // The default branch moves on after the feature branched off.
        "git switch -q main",
        "printf 'later upstream\\n' > upstream.txt",
        "printf 'base\\nupstream edit\\n' > shared.txt",
        "git add -A",
        "git commit -q -m upstream",
        "git update-ref refs/remotes/origin/main main",
        "git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main",
        "git switch -q feature",
        "printf 'uncommitted\\n' > notes.txt",
      ].join(" && "),
    );
    const svc = new SandboxChannelAService({
      session: makeModalLikeExecOnlySession(root).session,
      workspaceRoot: root,
    });
    const request = {
      path: "",
      staged: false,
      includeUntracked: true,
      fromRef: "origin/HEAD",
      pathspec: [],
      contextLines: 3,
      maxBytesPerFile: 2 * 1024 * 1024,
    };

    const branch = await svc.gitDiff({ ...request, mergeBase: true });
    expect(branch.files.map((file) => file.path).sort()).toEqual(["feature.txt", "notes.txt"]);

    // The plain comparison still means "working tree versus fromRef".
    const plain = await svc.gitDiff({ ...request, mergeBase: false });
    expect(plain.files.map((file) => file.path).sort()).toEqual([
      "feature.txt",
      "notes.txt",
      "shared.txt",
      "upstream.txt",
    ]);

    // An explicit tip compares commits only, from the merge base.
    const committed = await svc.gitDiff({
      ...request,
      includeUntracked: false,
      toRef: "feature",
      mergeBase: true,
    });
    expect(committed.files.map((file) => file.path)).toEqual(["feature.txt"]);
  });

  test("exec-only untracked reads pin the opened descriptor across a symlink swap", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-channel-a-symlink-race-"));
    temporaryRoots.push(root);
    const outside = join(tmpdir(), `opengeni-channel-a-secret-${crypto.randomUUID()}.txt`);
    temporaryRoots.push(outside);
    const victim = join(root, "victim.txt");
    const safeContent = "safe payload\n";
    const secretContent = "leak target!\n";
    const realCat = requireHostExecutable("cat");
    expect(Buffer.byteLength(safeContent)).toBe(Buffer.byteLength(secretContent));
    writeFileSync(outside, secretContent);
    runFixtureCommand(root, "git init -q");

    const bin = join(root, "attack-bin");
    const swaps = join(root, "swap-count");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "cat"),
      [
        "#!/bin/bash",
        'rm -f -- "$OPENGENI_SWAP_VICTIM"',
        'ln -s -- "$OPENGENI_SWAP_OUTSIDE" "$OPENGENI_SWAP_VICTIM"',
        'printf x >> "$OPENGENI_SWAP_COUNT"',
        `exec ${JSON.stringify(realCat)} "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "cat"), 0o755);

    const modalLike = makeModalLikeExecOnlySession(root, {
      pathPrefix: bin,
      env: {
        OPENGENI_SWAP_VICTIM: victim,
        OPENGENI_SWAP_OUTSIDE: outside,
        OPENGENI_SWAP_COUNT: swaps,
      },
      // Restore the regular file before every producer invocation. The fake
      // cat swaps it only after fd 3 has been opened and identity-checked.
      beforeExec: () => {
        rmSync(victim, { force: true });
        writeFileSync(victim, safeContent);
      },
    });
    const outputs: string[] = [];
    const execCommand = modalLike.session.execCommand!;
    modalLike.session.execCommand = async (args) => {
      const output = await execCommand(args);
      outputs.push(output);
      return output;
    };
    const svc = new SandboxChannelAService({
      session: modalLike.session,
      workspaceRoot: root,
      // The swap hooks `cat`, which only the portable shell reader runs.
      untrackedSnapshotReader: "shell",
    });

    const diff = await svc.gitDiff({
      path: "",
      staged: false,
      includeUntracked: true,
      fromRef: "HEAD",
      pathspec: ["victim.txt"],
      contextLines: 3,
      maxBytesPerFile: 1024,
    });

    expect((await Bun.file(swaps).text()).length).toBeGreaterThan(0);
    expect(diff.files[0]?.hunks[0]?.lines.map((line) => line.text)).toEqual(["safe payload"]);
    expect(JSON.stringify(diff)).not.toContain(secretContent.trim());
    expect(outputs.join("\n")).not.toContain(secretContent.trim());
  });

  test("stock macOS/BSD command surface preserves bounded descriptor confinement", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-channel-a-stock-macos-"));
    temporaryRoots.push(root);
    const outside = join(tmpdir(), `opengeni-channel-a-stock-secret-${crypto.randomUUID()}.txt`);
    temporaryRoots.push(outside);
    const victim = join(root, "victim.txt");
    const safeContent = "safe payload\n";
    const secretContent = "leak target!\n";
    const realCat = requireHostExecutable("cat");
    expect(Buffer.byteLength(safeContent)).toBe(Buffer.byteLength(secretContent));
    writeFileSync(outside, secretContent);
    runFixtureCommand(root, "git init -q");

    const surface = makeStockMacCommandSurface(root);
    const swaps = join(root, "swap-count");
    type InitialProducer = "numstat" | "patch" | "untracked";
    const enteredProducers = new Set<InitialProducer>();
    let releaseInitialProducers!: () => void;
    const allInitialProducersEntered = new Promise<void>((resolve) => {
      releaseInitialProducers = resolve;
    });
    let victimInitializations = 0;
    writeFileSync(
      join(surface.bin, "cat"),
      [
        "#!/bin/bash",
        'rm -f -- "$OPENGENI_SWAP_VICTIM"',
        'ln -s -- "$OPENGENI_SWAP_OUTSIDE" "$OPENGENI_SWAP_VICTIM"',
        'printf x >> "$OPENGENI_SWAP_COUNT"',
        `exec ${JSON.stringify(realCat)} "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(surface.bin, "cat"), 0o755);

    const macLike = makeModalLikeExecOnlySession(root, {
      pathPrefix: surface.bin,
      env: {
        OPENGENI_STOCK_MAC_LOG: surface.log,
        OPENGENI_SWAP_VICTIM: victim,
        OPENGENI_SWAP_OUTSIDE: outside,
        OPENGENI_SWAP_COUNT: swaps,
      },
      beforeExec: async ({ cmd }) => {
        const producer: InitialProducer | null = cmd.includes("diff --no-color -z --numstat")
          ? "numstat"
          : cmd.includes("diff --no-color -U")
            ? "patch"
            : cmd.includes("ls-files --others --exclude-standard")
              ? "untracked"
              : null;
        if (!producer) return;

        enteredProducers.add(producer);
        if (enteredProducers.size === 3) releaseInitialProducers();
        await Promise.race([
          allInitialProducersEntered,
          Bun.sleep(2_000).then(() => {
            throw new Error(
              `initial gitDiff producers did not overlap: ${[...enteredProducers].sort().join(",")}`,
            );
          }),
        ]);

        // Initialize the attack fixture exactly once, after all three initial
        // provider operations are concurrently in flight but before the
        // untracked producer opens its confined descriptors.
        if (producer === "untracked" && victimInitializations === 0) {
          victimInitializations += 1;
          rmSync(victim, { force: true });
          writeFileSync(victim, safeContent);
        }
      },
    });
    const svc = new SandboxChannelAService({
      session: macLike.session,
      workspaceRoot: root,
      // Exercises the portable shell reader on a BSD command surface.
      untrackedSnapshotReader: "shell",
    });

    const diff = await svc.gitDiff({
      path: "",
      staged: false,
      includeUntracked: true,
      fromRef: "HEAD",
      pathspec: ["victim.txt"],
      contextLines: 3,
      maxBytesPerFile: 1024,
    });

    const commands = await Bun.file(surface.log).text();
    // The capture transport hashes through Python, independent of GNU/BSD CLI flags.
    expect(commands).not.toContain("sha256sum");
    expect(commands).not.toContain("shasum");
    expect(commands).not.toContain("lsof");
    expect(commands).toContain("stat -f %i");
    expect([...enteredProducers].sort()).toEqual(["numstat", "patch", "untracked"]);
    expect(victimInitializations).toBe(1);
    expect((await Bun.file(swaps).text()).length).toBeGreaterThan(0);
    expect(diff.files[0]?.hunks[0]?.lines.map((line) => line.text)).toEqual(["safe payload"]);
    expect(JSON.stringify(diff)).not.toContain(secretContent.trim());
  });

  test("a partial regular-file frame fails unavailable instead of authorizing an empty diff", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-channel-a-regular-frame-"));
    temporaryRoots.push(root);
    runFixtureCommand(root, "git init -q && printf 'frame body\\n' > notes.txt");
    let corrupted = false;
    const modalLike = makeModalLikeExecOnlySession(root, {
      transformStdout: (stdout, args) => {
        if (!corrupted && args.cmd.includes("line_count=") && stdout.includes("GIT_CHUNK_END_V1")) {
          corrupted = true;
          return stdout.replace("__OPENGENI_GIT_CHUNK_END_V1__", "");
        }
        return stdout;
      },
    });
    const svc = new SandboxChannelAService({
      session: modalLike.session,
      workspaceRoot: root,
    });

    await expect(
      svc.gitDiff({
        path: "",
        staged: false,
        includeUntracked: true,
        fromRef: "HEAD",
        pathspec: [],
        contextLines: 3,
        maxBytesPerFile: 1024,
      }),
    ).rejects.toBeInstanceOf(ChannelAUnavailableError);
    expect(corrupted).toBe(true);
  });

  test("a malformed symlink frame fails unavailable instead of being skipped", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-channel-a-symlink-frame-"));
    temporaryRoots.push(root);
    runFixtureCommand(
      root,
      "git init -q && printf target > target.txt && ln -s target.txt link.txt",
    );
    let corrupted = false;
    const modalLike = makeModalLikeExecOnlySession(root, {
      transformStdout: (stdout, args) => {
        if (!corrupted && args.cmd.includes("readlink -n") && stdout.includes("GIT_CHUNK_V1")) {
          corrupted = true;
          return stdout.replace("__OPENGENI_GIT_CHUNK_V1__", "__OPENGENI_GIT_CHUNK_V0__");
        }
        return stdout;
      },
    });
    const svc = new SandboxChannelAService({
      session: modalLike.session,
      workspaceRoot: root,
    });

    await expect(
      svc.gitDiff({
        path: "",
        staged: false,
        includeUntracked: true,
        fromRef: "HEAD",
        pathspec: [],
        contextLines: 3,
        maxBytesPerFile: 1024,
      }),
    ).rejects.toBeInstanceOf(ChannelAUnavailableError);
    expect(corrupted).toBe(true);
  });

  test.skipIf(process.platform === "darwin")(
    "tracked invalid-byte Git paths fail unavailable before pathspec replay",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "opengeni-channel-a-invalid-tracked-"));
      temporaryRoots.push(root);
      const invalidPath = Buffer.concat([Buffer.from(`${root}/tracked-`), Buffer.from([0xff])]);
      runFixtureCommand(
        root,
        "git init -q && git config user.email test@opengeni.local && git config user.name Opengeni && git config commit.gpgsign false",
      );
      writeInvalidBytePath(invalidPath, "base\n");
      runFixtureCommand(root, "git add -A && git commit -q -m baseline");
      writeFileSync(invalidPath, "changed\n");
      const modalLike = makeModalLikeExecOnlySession(root);
      const svc = new SandboxChannelAService({
        session: modalLike.session,
        workspaceRoot: root,
      });

      await expect(
        svc.gitDiff({
          path: "",
          staged: false,
          includeUntracked: false,
          fromRef: "HEAD",
          pathspec: [],
          contextLines: 3,
          maxBytesPerFile: 1024,
        }),
      ).rejects.toBeInstanceOf(ChannelAUnavailableError);
    },
  );

  test.skipIf(process.platform === "darwin")(
    "untracked invalid-byte Git paths fail unavailable before file reads",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "opengeni-channel-a-invalid-untracked-"));
      temporaryRoots.push(root);
      const invalidPath = Buffer.concat([Buffer.from(`${root}/untracked-`), Buffer.from([0xfe])]);
      runFixtureCommand(root, "git init -q");
      writeInvalidBytePath(invalidPath, "untracked\n");
      const modalLike = makeModalLikeExecOnlySession(root);
      const svc = new SandboxChannelAService({
        session: modalLike.session,
        workspaceRoot: root,
      });

      await expect(
        svc.gitDiff({
          path: "",
          staged: false,
          includeUntracked: true,
          fromRef: "HEAD",
          pathspec: [],
          contextLines: 3,
          maxBytesPerFile: 1024,
        }),
      ).rejects.toBeInstanceOf(ChannelAUnavailableError);
    },
  );

  test("a complete bounded producer is captured once without a second replay", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-channel-a-exit-42-"));
    temporaryRoots.push(root);
    runFixtureCommand(root, "git init -q && printf 'notes\\n' > notes.txt");
    const bin = join(root, "producer-bin");
    const count = join(root, "ls-files-count");
    const realGit = requireHostExecutable("git");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      [
        "#!/bin/bash",
        'if [[ " $* " == *" ls-files "* ]]; then',
        '  n=0; [ ! -f "$OPENGENI_GIT_COUNT" ] || n=$(<"$OPENGENI_GIT_COUNT")',
        '  n=$((n + 1)); printf "%s" "$n" > "$OPENGENI_GIT_COUNT"',
        `  ${JSON.stringify(realGit)} "$@"`,
        "  status=$?",
        '  if [ "$n" -ge 2 ]; then exit 42; fi',
        '  exit "$status"',
        "fi",
        `exec ${JSON.stringify(realGit)} "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "git"), 0o755);
    const modalLike = makeModalLikeExecOnlySession(root, {
      pathPrefix: bin,
      env: { OPENGENI_GIT_COUNT: count },
    });
    const svc = new SandboxChannelAService({
      session: modalLike.session,
      workspaceRoot: root,
    });

    const diff = await svc.gitDiff({
      path: "",
      staged: false,
      includeUntracked: true,
      fromRef: "HEAD",
      pathspec: [],
      contextLines: 3,
      maxBytesPerFile: 1024,
    });
    expect(diff.files.some((file) => file.path === "notes.txt")).toBe(true);
    expect(Number(await Bun.file(count).text())).toBe(1);
  });

  test("a multi-chunk producer is captured once, verified and removed", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-channel-a-exit-42-"));
    temporaryRoots.push(root);
    runFixtureCommand(root, "git init -q && printf 'notes\\n' > notes.txt");
    writeFileSync(join(root, "notes.txt"), "chunk line\n".repeat(100_000));
    const spoolRoot = mkdtempSync(join(tmpdir(), "opengeni-git-spool-test-"));
    temporaryRoots.push(spoolRoot);
    const bin = join(root, "producer-bin");
    const count = join(root, "ls-files-count");
    const realGit = requireHostExecutable("git");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      [
        "#!/bin/bash",
        'if [[ " $* " == *" ls-files "* ]]; then',
        '  n=0; [ ! -f "$OPENGENI_GIT_COUNT" ] || n=$(<"$OPENGENI_GIT_COUNT")',
        '  n=$((n + 1)); printf "%s" "$n" > "$OPENGENI_GIT_COUNT"',
        `  ${JSON.stringify(realGit)} "$@"`,
        "  status=$?",
        '  if [ "$n" -ge 2 ]; then exit 42; fi',
        '  exit "$status"',
        "fi",
        `exec ${JSON.stringify(realGit)} "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "git"), 0o755);
    const modalLike = makeModalLikeExecOnlySession(root, {
      pathPrefix: bin,
      env: { OPENGENI_GIT_COUNT: count, TMPDIR: spoolRoot },
    });
    const svc = new SandboxChannelAService({
      session: modalLike.session,
      workspaceRoot: root,
    });

    const diff = await svc.gitDiff({
      path: "",
      staged: false,
      includeUntracked: true,
      fromRef: "HEAD",
      pathspec: [],
      contextLines: 3,
      maxBytesPerFile: 2 * 1024 * 1024,
    });
    expect(diff.files.some((file) => file.path === "notes.txt")).toBe(true);
    expect(Number(await Bun.file(count).text())).toBe(1);
    expect(diff.files.find((file) => file.path === "notes.txt")?.additions).toBe(100_000);
    expect(modalLike.truncatedResponses()).toBe(0);
    expect(readdirSync(spoolRoot)).toEqual([]);
  });

  test("a changed multi-chunk spool is rejected and removed", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-git-spool-corrupt-"));
    const spoolRoot = mkdtempSync(join(tmpdir(), "opengeni-git-spool-private-"));
    temporaryRoots.push(root, spoolRoot);
    runFixtureCommand(root, "git init -q");
    writeFileSync(join(root, "notes.txt"), "chunk line\n".repeat(100_000));
    let corrupted = false;
    const modalLike = makeModalLikeExecOnlySession(root, {
      env: { TMPDIR: spoolRoot },
      beforeExec: ({ cmd }) => {
        if (corrupted || !cmd.includes('\\"action\\":\\"read\\"')) return;
        const directory = cmd.match(/opengeni-git-capture-[0-9a-f-]+/)?.[0];
        if (!directory) return;
        const path = join(spoolRoot, directory, "output");
        const bytes = readFileSync(path);
        bytes[600_000] = bytes[600_000] === 65 ? 66 : 65;
        chmodSync(path, 0o600);
        writeFileSync(path, bytes);
        corrupted = true;
      },
    });
    const svc = new SandboxChannelAService({ session: modalLike.session, workspaceRoot: root });
    await expect(
      svc.gitDiff({
        path: "",
        staged: false,
        includeUntracked: true,
        fromRef: "HEAD",
        pathspec: [],
        contextLines: 3,
        maxBytesPerFile: 2 * 1024 * 1024,
      }),
    ).rejects.toBeInstanceOf(ChannelAUnavailableError);
    expect(corrupted).toBe(true);
    expect(readdirSync(spoolRoot)).toEqual([]);
  });

  test("a complete bounded producer has no measure-to-read drift window", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-channel-a-producer-drift-"));
    temporaryRoots.push(root);
    runFixtureCommand(root, "git init -q && printf 'alpha\\n' > alpha.txt");
    const bin = join(root, "producer-bin");
    const count = join(root, "ls-files-count");
    const realGit = requireHostExecutable("git");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      [
        "#!/bin/bash",
        'if [[ " $* " == *" ls-files "* ]]; then',
        '  n=0; [ ! -f "$OPENGENI_GIT_COUNT" ] || n=$(<"$OPENGENI_GIT_COUNT")',
        '  n=$((n + 1)); printf "%s" "$n" > "$OPENGENI_GIT_COUNT"',
        '  if [ "$n" -eq 1 ]; then printf "alpha.txt\\0"; else printf "bravo.txt\\0"; fi',
        "  exit 0",
        "fi",
        `exec ${JSON.stringify(realGit)} "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "git"), 0o755);
    const modalLike = makeModalLikeExecOnlySession(root, {
      pathPrefix: bin,
      env: { OPENGENI_GIT_COUNT: count },
    });
    const svc = new SandboxChannelAService({
      session: modalLike.session,
      workspaceRoot: root,
    });

    const diff = await svc.gitDiff({
      path: "",
      staged: false,
      includeUntracked: true,
      fromRef: "HEAD",
      pathspec: [],
      contextLines: 3,
      maxBytesPerFile: 1024,
    });
    expect(diff.files.some((file) => file.path === "alpha.txt")).toBe(true);
    expect(Number(await Bun.file(count).text())).toBe(1);
  });

  test("bounded Git capture preserves staged and untracked files before the first commit", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-channel-a-unborn-"));
    temporaryRoots.push(root);
    runFixtureCommand(
      root,
      [
        "git init -q",
        `printf 'staged before HEAD\\n' > staged.txt`,
        "git add staged.txt",
        `printf 'untracked before HEAD\\n' > untracked.txt`,
      ].join(" && "),
    );
    const modalLike = makeModalLikeExecOnlySession(root);
    const svc = new SandboxChannelAService({
      session: modalLike.session,
      workspaceRoot: root,
    });

    const diff = await svc.gitDiff({
      path: "",
      staged: false,
      includeUntracked: true,
      fromRef: "HEAD",
      pathspec: [],
      contextLines: 3,
      maxBytesPerFile: 512 * 1024,
    });

    expect(modalLike.truncatedResponses()).toBe(0);
    expect(diff.files.find((file) => file.path === "staged.txt")?.status).toBe("added");
    expect(diff.files.find((file) => file.path === "untracked.txt")?.status).toBe("untracked");
  });

  test("git status outside a repo returns isRepo:false (not an error)", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    const status = await svc.gitStatus({ path: "" });
    expect(status.isRepo).toBe(false);
    expect(status.headOid).toBeNull();
    expect(status.files).toEqual([]);
  });

  test("repository discovery covers the platform nested seed layout and .git files", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    const seeded = await svc.terminalExec({
      command: [
        "mkdir -p repos/havardthun/Vern",
        "git -C repos/havardthun/Vern init -q",
        "git -C repos/havardthun/Vern config user.email t@t.io",
        "git -C repos/havardthun/Vern config user.name t",
        "git -C repos/havardthun/Vern config commit.gpgsign false",
        "printf baseline > repos/havardthun/Vern/file.txt",
        "git -C repos/havardthun/Vern add file.txt",
        "git -C repos/havardthun/Vern commit -q -m baseline",
        "git -C repos/havardthun/Vern worktree add -q ../Vern-linked -b linked",
        "mkdir -p node_modules/ignored",
        "git -C node_modules/ignored init -q",
      ].join(" && "),
      cwd: "",
      timeoutMs: 20_000,
      emitStream: false,
    });
    expect(seeded.exitCode).toBe(0);

    const discovery = await svc.detectReposDetailed();
    expect(discovery).toEqual({
      repos: ["repos/havardthun/Vern", "repos/havardthun/Vern-linked"],
      complete: true,
      degradedReason: null,
    });
  });

  test("repository discovery preserves the workspace-root repository", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    const seeded = await svc.terminalExec({
      command: "git init -q .",
      cwd: "",
      timeoutMs: 20_000,
      emitStream: false,
    });
    expect(seeded.exitCode).toBe(0);
    expect(await svc.detectReposDetailed()).toEqual({
      repos: [""],
      complete: true,
      degradedReason: null,
    });
  });

  test("repository discovery does not depend on GNU timeout", async () => {
    let command = "";
    const svc = new SandboxChannelAService({
      session: {
        exec: async (args) => {
          command = args.cmd;
          return {
            stdout: "__OPENGENI_REPOSITORY_DISCOVERY_STATUS__:0\n",
            stderr: "",
            exitCode: 0,
          };
        },
      },
    });

    expect(await svc.detectReposDetailed()).toEqual({
      repos: [],
      complete: true,
      degradedReason: null,
    });
    expect(command).not.toMatch(/(^|[;&|()\s])timeout([;&|()\s]|$)/);
  });

  test("repository discovery fails closed when its command cannot complete", async () => {
    const svc = new SandboxChannelAService({
      session: {
        exec: async () => ({ stdout: "", stderr: "find failed", exitCode: 9 }),
      },
    });
    expect(await svc.detectReposDetailed()).toEqual({
      repos: [],
      complete: false,
      degradedReason: "command_failed",
    });
    // Capability negotiation keeps its historical best-effort compact shape.
    expect(await svc.detectRepos()).toEqual([]);
  });

  test("repository discovery reports an explicit wall-clock timeout", async () => {
    const svc = new SandboxChannelAService({
      session: {
        exec: async () => ({
          stdout: "__OPENGENI_REPOSITORY_DISCOVERY_STATUS__:124\n",
          stderr: "",
          exitCode: 124,
        }),
      },
    });
    expect(await svc.detectReposDetailed()).toEqual({
      repos: [],
      complete: false,
      degradedReason: "command_timed_out",
    });
  });

  test("repository discovery reports an explicit result-limit degradation", async () => {
    const svc = new SandboxChannelAService({
      session: {
        exec: async () => ({
          stdout: [
            "./repos/a/one/.git",
            "__OPENGENI_REPOSITORY_DISCOVERY_TRUNCATED__",
            "__OPENGENI_REPOSITORY_DISCOVERY_STATUS__:0",
          ].join("\n"),
          stderr: "",
          exitCode: 0,
        }),
      },
    });
    expect(await svc.detectReposDetailed()).toEqual({
      repos: ["repos/a/one"],
      complete: false,
      degradedReason: "result_limit_exceeded",
    });
  });

  test("git reads refuse a ref that Git would take as an option", async () => {
    const { svc } = await makeRepoWithStagedChange();
    const ref = "--stat";
    const diff = {
      path: "",
      staged: false,
      includeUntracked: false,
      mergeBase: false,
      pathspec: [],
      contextLines: 3,
      maxBytesPerFile: 512 * 1024,
    };
    const show = { path: "", ref, encoding: "utf8" as const, maxBytesPerFile: 512 * 1024 };
    for (const read of [
      () => svc.gitLog({ path: "", ref, maxCount: 1, skip: 0, pathspec: [] }),
      () => svc.gitDiff({ ...diff, fromRef: ref }),
      () => svc.gitDiff({ ...diff, fromRef: "HEAD", toRef: ref }),
      () => svc.gitDiff({ ...diff, fromRef: ref, mergeBase: true }),
      () => svc.gitDiff({ ...diff, fromRef: "HEAD", toRef: ref, mergeBase: true }),
      () => svc.gitShow(show),
      () => svc.gitShow({ ...show, filePath: "file.txt" }),
    ]) {
      await expect(read()).rejects.toThrow(ChannelAValidationError);
    }
  });

  test("git show compares a commit with its parent, and a first commit with nothing", async () => {
    for (const objectFormat of ["sha1", "sha256"]) {
      const { session } = await makeBox();
      const svc = new SandboxChannelAService({ session });
      const run = (command: string) =>
        svc.terminalExec({ command, cwd: "", timeoutMs: 20000, emitStream: false });
      await run(
        [
          `git init -q --object-format=${objectFormat}`,
          "git config user.email t@t.io",
          "git config user.name t",
          "git config commit.gpgsign false",
          "git config tag.gpgsign false",
          "printf 'one\\ntwo\\n' > file.txt",
          "printf 'other\\n' > other.txt",
          "git add .",
          // A body line that looks like a header must not count as a parent.
          "git commit -q -m baseline -m 'parent of everything'",
          "git tag -a first -m first",
          "printf 'one\\nchanged\\n' > file.txt",
          "git commit -q -am second",
        ].join(" && "),
      );
      const show = (ref: string) =>
        svc.gitShow({ path: "", ref, encoding: "utf8", maxBytesPerFile: 512 * 1024 });

      // By revision and through an annotated tag.
      for (const ref of ["HEAD~1", "first"]) {
        const first = await show(ref);
        expect(first.commit?.subject).toBe("baseline");
        expect(first.commit?.parents).toEqual([]);
        expect(
          first.files.map(({ path, status, additions, deletions }) => ({
            path,
            status,
            additions,
            deletions,
          })),
        ).toEqual([
          { path: "file.txt", status: "added", additions: 2, deletions: 0 },
          { path: "other.txt", status: "added", additions: 1, deletions: 0 },
        ]);
      }

      const second = await show("HEAD");
      expect(second.commit?.subject).toBe("second");
      expect(second.files).toHaveLength(1);
      expect(second.files[0]).toMatchObject({
        path: "file.txt",
        status: "modified",
        additions: 1,
        deletions: 1,
      });
    }
  });

  test("git show keeps to the first commit when the ref moves during the read", async () => {
    const { session } = await makeRepoWithStagedChange();
    let moved = false;
    const racing = new Proxy(session as ChannelASession, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (property !== "exec" && property !== "execCommand") return value.bind(target);
        return async (args: { cmd: string }) => {
          const result = await value.call(target, args);
          if (!moved && args.cmd.includes("git cat-file commit")) {
            moved = true;
            runFixtureCommand(session.state.workspaceRootPath, "git commit -q -m second");
          }
          return result;
        };
      },
    });
    const shown = await new SandboxChannelAService({ session: racing }).gitShow({
      path: "",
      ref: "HEAD",
      encoding: "utf8",
      maxBytesPerFile: 512 * 1024,
    });
    expect(moved).toBe(true);
    expect(shown.commit?.subject).toBe("baseline");
    // The second commit has four lines.
    expect(shown.files.map(({ path, additions }) => ({ path, additions }))).toEqual([
      { path: "file.txt", additions: 3 },
    ]);
  });

  test("git show says when a shallow clone lacks the commit's parent", async () => {
    const { svc } = await makeRepoWithStagedChange();
    await svc.terminalExec({
      command:
        'git commit -q -m second && git clone -q --depth 1 "file://$PWD" shallow && git -C shallow rev-parse --is-shallow-repository',
      cwd: "",
      timeoutMs: 20000,
      emitStream: false,
    });
    const log = await svc.gitLog({
      path: "shallow",
      ref: "HEAD",
      maxCount: 10,
      skip: 0,
      pathspec: [],
    });
    expect(log.commits.map((commit) => commit.subject)).toEqual(["second"]);
    // Never the whole repository as added by that commit.
    const shown = svc.gitShow({
      path: "shallow",
      ref: "HEAD",
      encoding: "utf8",
      maxBytesPerFile: 512 * 1024,
    });
    await expect(shown).rejects.toThrow(ChannelAUnsupportedError);
    await expect(shown).rejects.toThrow("git fetch --unshallow");
  });

  test("git log returns the commit chain", async () => {
    const { svc } = await makeRepoWithStagedChange();
    await svc.terminalExec({
      command: "git commit -q -m second",
      cwd: "",
      timeoutMs: 20000,
      emitStream: false,
    });
    const log = await svc.gitLog({ path: "", ref: "HEAD", maxCount: 10, skip: 0, pathspec: [] });
    expect(log.commits.length).toBeGreaterThanOrEqual(2);
    expect(log.commits[0]!.subject).toBe("second");
    expect(log.commits[1]!.subject).toBe("baseline");
    expect(log.commits[0]!.author.name).toBe("t");
  });

  test("git reads never take a ref as a file path", async () => {
    const { svc } = await makeRepoWithStagedChange();
    const outside = mkdtempSync(join(tmpdir(), "opengeni-git-ref-"));
    try {
      writeFileSync(join(outside, "a"), "same");
      writeFileSync(join(outside, "b"), "same");
      // Identical files used to answer with an empty diff.
      await expect(
        svc.gitDiff({
          path: "",
          staged: false,
          includeUntracked: false,
          mergeBase: false,
          pathspec: [],
          contextLines: 3,
          maxBytesPerFile: 512 * 1024,
          fromRef: join(outside, "a"),
          toRef: join(outside, "b"),
        }),
      ).rejects.toThrow();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("P4.4 SandboxChannelAService — Terminal exec (real local box)", () => {
  test("terminal exec 'echo $DISPLAY' streams output", async () => {
    const { session } = await makeBox();
    const emitted: { type: string; payload: unknown }[] = [];
    const svc = new SandboxChannelAService({
      session,
      emit: async (e) => {
        emitted.push(...e);
      },
    });
    const out = await svc.terminalExec({
      command: "echo display=$DISPLAY; echo marker_channel_a",
      cwd: "",
      timeoutMs: 10000,
      emitStream: true,
    });
    expect(out.stdout).toContain("marker_channel_a");
    expect(out.exitCode).toBe(0);
    // the buffered output is also published on A1 as the firehose
    expect(emitted.some((e) => e.type === "sandbox.command.output.delta")).toBe(true);
  });

  test("terminal exec reports a non-zero exit code", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    const out = await svc.terminalExec({
      command: "exit 3",
      cwd: "",
      timeoutMs: 10000,
      emitStream: false,
    });
    expect(out.exitCode).toBe(3);
    expect(out.running).toBe(false);
  });

  test("terminal exec drains a provider yield and never exposes a running response", async () => {
    let writes = 0;
    const session: ChannelASession = {
      supportsPty: () => true,
      exec: async () => ({
        stdout: "initial\n",
        stderr: "warning\n",
        exitCode: null,
        sessionId: 81,
      }),
      writeStdin: async () => {
        writes += 1;
        return writes === 1
          ? "Process running with session ID 81\n\nOutput:\nlater\n"
          : "Process exited with code 7\n\nOutput:\ndone\n";
      },
    };

    const out = await new SandboxChannelAService({ session }).terminalExec({
      command: "eventually exits",
      cwd: "",
      timeoutMs: 10_000,
      emitStream: false,
    });

    expect(out).toMatchObject({
      stdout: "initial\nlater\ndone\n",
      stderr: "warning\n",
      exitCode: 7,
      running: false,
    });
    expect(writes).toBe(2);
  });

  test("terminal timeout waits for retained-process settlement after group absence", async () => {
    let processAlive = true;
    let retained = true;
    let allowSettlement = false;
    let finalControlPolls = 0;
    const session: ChannelASession = {
      supportsPty: () => true,
      hasRetainedProcess: (sessionId) => retained && sessionId === 82,
      exec: async () => ({ stdout: "started\n", stderr: "", exitCode: null, sessionId: 82 }),
      writeStdinForProcessControl: async () => {
        if (processAlive) return "Process running with session ID 82\n\nOutput:\n";
        finalControlPolls += 1;
        if (!allowSettlement) throw new Error("settlement unavailable");
        retained = false;
        return "Process exited with code 137\n\nOutput:\n";
      },
      execCommandForProcessControl: async (_sessionId, args) => {
        if (args.cmd.includes("command cat '/tmp/opengeni-turn-shell/")) {
          return "Process exited with code 0\n\nOutput:\n6200 6200\n";
        }
        if (args.cmd.includes("command kill -KILL")) {
          processAlive = false;
          return "Process exited with code 0\n\nOutput:\n";
        }
        if (args.cmd.includes("command kill -0")) {
          return `Process exited with code ${processAlive ? 75 : 0}\n\nOutput:\n`;
        }
        return "Process exited with code 0\n\nOutput:\n";
      },
    };

    const response = new SandboxChannelAService({ session }).terminalExec({
      command: "trap '' INT TERM; sleep 60",
      cwd: "",
      timeoutMs: 75,
      emitStream: false,
    });
    await Bun.sleep(300);
    expect(await pendingAfterMicrotasks(response)).toBe(true);
    expect(processAlive).toBe(false);
    expect(finalControlPolls).toBeGreaterThan(0);

    allowSettlement = true;
    expect(await response).toMatchObject({ exitCode: 124, running: false });
    expect(retained).toBe(false);
  });

  test("terminal timeout kills a signal-ignoring local process before it can write later", async () => {
    const { session, root } = await makeBox();
    const sentinel = `${root}/terminal-timeout-${crypto.randomUUID()}`;
    const startedAt = performance.now();

    const out = await new SandboxChannelAService({ session }).terminalExec({
      command: `trap '' INT TERM; sleep 1; printf late > '${sentinel}'`,
      cwd: "",
      timeoutMs: 200,
      emitStream: false,
    });

    expect(out).toMatchObject({ exitCode: 124, running: false });
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    await Bun.sleep(1_100);
    expect(existsSync(sentinel)).toBe(false);
  });

  test("PTY capability probe reports the local backend supports interactive input", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    // The local backend exposes supportsPty()=true + writeStdin -> the compact
    // capability projection advertises interactive PTY. (Actually OPENING a PTY on
    // the local backend needs a python3 pty-bridge, exercised in the next test
    // when available; the capability gate itself does not.)
    const caps = svc.capabilities();
    expect(caps.Terminal.pty.available).toBe(true);
    expect(caps.Terminal.exec).toBe(true);
    expect(caps.FileSystem.available).toBe(true);
    expect(caps.Git.available).toBe(true);
  });

  test("PTY open yields a ptyId + supportsInput when a pty-bridge is available", async () => {
    const { session } = await makeBox();
    const svc = new SandboxChannelAService({ session });
    const ptyId = crypto.randomUUID();
    let opened: Awaited<ReturnType<typeof svc.ptyOpen>>;
    try {
      opened = await svc.ptyOpen({ cols: 80, rows: 24, cwd: "" }, ptyId);
    } catch (error) {
      // The unix_local backend drives interactive PTYs through a python3 bridge
      // the SDK spawns with a sanitized PATH; when that bridge is unavailable the
      // open throws a configuration_error. Treat that as "no pty-bridge here" and
      // skip the live-open assertion (the capability gate above still proves the
      // shape). On the real docker/Modal images the bridge is present, so the e2e
      // PTY path is exercised there.
      const msg = errorMessage(error);
      expect(msg).toMatch(/PTY|python/i);
      return;
    }
    expect(opened.response.ptyId).toBe(ptyId);
    expect(opened.response.streamVia).toBe("sse-events");
    expect(opened.response.supportsInput).toBe(true);
  });
});

describe("P4.4 SandboxChannelAService — terminal cwd frames", () => {
  const RELAY = { host: "relay.test", port: 443, tls: true } as const;
  const WS = "11111111-1111-1111-1111-111111111111";
  const AGENT = "agent-abc";
  const CONNECTION_INSTANCE = "connection-channel-a";

  test("selfhosted terminalExec resolves the relative root to the native workspace root", async () => {
    const seen: Array<{ command: string; cwd: string }> = [];
    const mock = new MockAgentResponder({
      exec: (req) => {
        seen.push({ command: req.command.join(" "), cwd: req.cwd });
        expect(req.cwd).toBe("/home/u/proj");
        return {
          exitCode: 0,
          stdout: new TextEncoder().encode("README.md\n"),
          stderr: new Uint8Array(0),
          timedOut: false,
          durationMs: "1",
        };
      },
    });
    const stream = createMockSelfhostedOpStream({
      responder: mock,
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
    });
    const session = new SelfhostedSession({
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      controlRpc: stream.controlRpc,
      opStream: stream.opStream,
      relay: RELAY,
      workspaceRoot: "/home/u/proj",
    });
    const svc = new SandboxChannelAService({ session });

    const out = await svc.terminalExec({
      command: "ls",
      cwd: ".",
      timeoutMs: 10000,
      emitStream: false,
    });

    expect(out.exitCode).toBe(0);
    expect(out.stdout).toContain("README.md");
    expect(seen).toEqual([{ command: "ls", cwd: "/home/u/proj" }]);
  });

  test("selfhosted terminalExec resolves a relative child beneath the native root", async () => {
    const seen: Array<{ command: string; cwd: string }> = [];
    const mock = new MockAgentResponder({
      exec: (req) => {
        seen.push({ command: req.command.join(" "), cwd: req.cwd });
        expect(req.cwd).toBe("/home/u/proj/sub");
        return {
          exitCode: 0,
          stdout: new TextEncoder().encode(`${req.cwd}\ntotal 0\n`),
          stderr: new Uint8Array(0),
          timedOut: false,
          durationMs: "1",
        };
      },
    });
    const stream = createMockSelfhostedOpStream({
      responder: mock,
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
    });
    const session = new SelfhostedSession({
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      controlRpc: stream.controlRpc,
      opStream: stream.opStream,
      relay: RELAY,
      workspaceRoot: "/home/u/proj",
    });
    const svc = new SandboxChannelAService({ session });

    const out = await svc.terminalExec({
      command: "pwd && ls -la",
      cwd: "sub",
      timeoutMs: 10000,
      emitStream: false,
    });

    expect(out.exitCode).toBe(0);
    expect(out.stdout).toContain("/home/u/proj/sub");
    expect(seen).toEqual([{ command: "pwd && ls -la", cwd: "/home/u/proj/sub" }]);
  });

  test("selfhosted ptyOpen uses a relative native-root child and remains non-interactive", async () => {
    let seenCwd: string | undefined;
    const mock = new MockAgentResponder({
      exec: (req) => {
        seenCwd = req.cwd;
        expect(req.command).toEqual(["/bin/bash"]);
        return {
          exitCode: 0,
          stdout: new TextEncoder().encode("root@machine:/home/u/proj/sub# "),
          stderr: new Uint8Array(0),
          timedOut: false,
          durationMs: "1",
        };
      },
    });
    const stream = createMockSelfhostedOpStream({
      responder: mock,
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
    });
    const session = new SelfhostedSession({
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      controlRpc: stream.controlRpc,
      opStream: stream.opStream,
      relay: RELAY,
      workspaceRoot: "/home/u/proj",
    });
    const svc = new SandboxChannelAService({ session });

    const opened = await svc.ptyOpen({ cols: 80, rows: 24, cwd: "sub" }, "pty-selfhosted");

    expect(opened.response.ptyId).toBe("pty-selfhosted");
    expect(opened.response.supportsInput).toBe(false);
    expect(opened.execSessionId).toBeNull();
    expect(seenCwd).toBe("/home/u/proj/sub");
  });

  test("provisioned-box terminal cwd behavior still joins repo-relative paths under workspaceRoot", async () => {
    const seen: Array<{ cmd: string; workdir: string | undefined; tty?: boolean }> = [];
    const session: ChannelASession = {
      supportsPty: () => true,
      exec: async (args) => {
        seen.push({ cmd: args.cmd, workdir: args.workdir, tty: args.tty });
        const openingPty = args.cmd === "/bin/bash";
        return {
          stdout: "",
          stderr: "",
          exitCode: openingPty ? null : 0,
          sessionId: openingPty ? 12 : undefined,
        };
      },
      writeStdin: async () => "",
    };
    const svc = new SandboxChannelAService({ session, workspaceRoot: "/workspace" });

    await svc.terminalExec({ command: "pwd", cwd: "", timeoutMs: 10000, emitStream: false });
    await svc.terminalExec({ command: "pwd", cwd: "sub", timeoutMs: 10000, emitStream: false });
    await svc.ptyOpen({ cols: 80, rows: 24, cwd: "sub" }, "pty-provisioned");
    await svc.terminalExec({
      command: "pwd",
      cwd: "/workspace/sub",
      timeoutMs: 10000,
      emitStream: false,
    });

    expect(seen).toHaveLength(4);
    expect(seen[0]).toMatchObject({ workdir: "/workspace", tty: true });
    expect(seen[0]!.cmd).toContain("pwd");
    expect(seen[0]!.cmd).toContain("/tmp/opengeni-turn-shell/");
    expect(seen[1]).toMatchObject({ workdir: "/workspace/sub", tty: true });
    expect(seen[1]!.cmd).toContain("pwd");
    expect(seen[2]).toEqual({ cmd: "/bin/bash", workdir: "/workspace/sub", tty: true });
    expect(seen[3]).toMatchObject({ workdir: "/workspace/sub", tty: true });
    expect(seen[3]!.cmd).toContain("pwd");
  });

  test("dock fs/git operations still use repo-relative workspaceRoot mapping", async () => {
    const paths: string[] = [];
    const commands: string[] = [];
    const session: ChannelASession = {
      readFile: async ({ path }) => {
        paths.push(path);
        return "file";
      },
      exec: async ({ cmd, workdir }) => {
        commands.push(cmd);
        paths.push(workdir ?? "");
        if (cmd.includes("__OPENGENI_GIT_CHUNK_V1__")) {
          const payload = Buffer.from("__OPENGENI_GIT_STATUS_REPO_V1__\0");
          const digest = new Bun.CryptoHasher("sha256").update(payload).digest("hex");
          const capture = [
            `__OPENGENI_GIT_CHUNK_V1__\t0\t${payload.byteLength}\t${digest}\t0\t${payload.byteLength}`,
            payload.toString("base64"),
            "__OPENGENI_GIT_CHUNK_END_V1__",
          ].join("\n");
          return {
            stdout: framedConfinedOutput(cmd, capture),
            stderr: "",
            exitCode: 0,
          };
        }
        if (cmd.includes("git rev-parse")) {
          return {
            stdout: framedConfinedOutput(cmd, "true\n"),
            stderr: "",
            exitCode: 0,
          };
        }
        return {
          stdout: cmd.includes('cd -P -- "$target"') ? framedConfinedOutput(cmd) : "",
          stderr: "",
          exitCode: 0,
        };
      },
    };
    const svc = new SandboxChannelAService({ session, workspaceRoot: "/workspace" });

    await svc.fsRead({ path: "file.txt", encoding: "utf8", maxBytes: 16 });
    await svc.gitStatus({ path: "repo" });

    expect(paths).toContain("/workspace/file.txt");
    expect(commands.some((command) => command.includes("/workspace/repo"))).toBe(true);
    expect(commands.some((command) => command.includes('cd -P -- "$target"'))).toBe(true);
  });
});

// ── pure parser unit tests (no box) ─────────────────────────────────────────
describe("P4.4 parsers — porcelain/numstat/unified-diff", () => {
  test("parsePorcelainV2 reads branch + file XY codes", () => {
    const z =
      [
        "# branch.oid 0123456789abcdef0123456789abcdef01234567",
        "# branch.head main",
        "# branch.upstream origin/main",
        "# branch.ab +2 -1",
        "1 M. N... 100644 100644 100644 aaa bbb staged.txt",
        "1 .M N... 100644 100644 100644 aaa bbb dirty.txt",
        "? untracked.txt",
      ].join(NUL) + NUL;
    const out = parsePorcelainV2(z);
    expect(out.isRepo).toBe(true);
    expect(out.head).toBe("main");
    expect(out.headOid).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(out.upstream).toBe("origin/main");
    expect(out.ahead).toBe(2);
    expect(out.behind).toBe(1);
    const staged = out.files.find((f) => f.path === "staged.txt");
    expect(staged?.index).toBe("modified");
    expect(staged?.worktree).toBeNull();
    const dirty = out.files.find((f) => f.path === "dirty.txt");
    expect(dirty?.worktree).toBe("modified");
    const untracked = out.files.find((f) => f.path === "untracked.txt");
    expect(untracked?.worktree).toBe("untracked");

    expect(
      parsePorcelainV2(["# branch.oid (initial)", "# branch.head main"].join(NUL) + NUL).headOid,
    ).toBeNull();
  });

  test("parseNumstatZ reads additions/deletions + binary + rename", () => {
    // normal: "5\t2\tfile.ts", binary: "-\t-\timg.png", rename: "1\t0\t" then old, new
    const z = ["5\t2\tfile.ts", "-\t-\timg.png", "1\t0\t", "old.ts", "new.ts"].join(NUL) + NUL;
    const out = parseNumstatZ(z);
    expect(out).toHaveLength(3);
    expect(out[0]).toMatchObject({
      additions: 5,
      deletions: 2,
      binary: false,
      newPath: "file.ts",
      oldPath: null,
    });
    expect(out[1]).toMatchObject({ binary: true, newPath: "img.png" });
    expect(out[2]).toMatchObject({ oldPath: "old.ts", newPath: "new.ts" });
  });

  test("parseUnifiedPatch builds hunks with typed add/del/context + gutter numbers", () => {
    const patch = [
      "diff --git a/f.txt b/f.txt",
      "index 111..222 100644",
      "--- a/f.txt",
      "+++ b/f.txt",
      "@@ -1,3 +1,4 @@",
      " line one",
      "-line two",
      "+line two changed",
      " line three",
      "+line four",
    ].join("\n");
    const { hunks, status } = parseUnifiedPatch(patch);
    expect(status).toBe("modified");
    expect(hunks).toHaveLength(1);
    const h = hunks[0]!;
    expect(h.oldStart).toBe(1);
    expect(h.newStart).toBe(1);
    const add = h.lines.find((l) => l.type === "add" && l.text === "line two changed");
    expect(add?.oldNo).toBeNull();
    expect(add?.newNo).toBe(2);
    const del = h.lines.find((l) => l.type === "del" && l.text === "line two");
    expect(del?.newNo).toBeNull();
    expect(del?.oldNo).toBe(2);
  });

  test("parseUnifiedPatch detects added/deleted file status", () => {
    const added = [
      "diff --git a/n b/n",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/n",
      "@@ -0,0 +1,1 @@",
      "+hi",
    ].join("\n");
    expect(parseUnifiedPatch(added).status).toBe("added");
    const deleted = [
      "diff --git a/d b/d",
      "deleted file mode 100644",
      "--- a/d",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-bye",
    ].join("\n");
    expect(parseUnifiedPatch(deleted).status).toBe("deleted");
  });

  test("stripExecBanner removes the formatExecResponse banner", () => {
    const banner =
      "Chunk ID: abc\nWall time: 0.05 seconds\nProcess exited with code 0\nOriginal token count: 3\nOutput:\nactual output here";
    expect(stripExecBanner(banner)).toBe("actual output here");
    expect(stripExecBanner("no banner here")).toBe("no banner here");
  });

  test("parseExecBannerSessionId recovers a running PTY's session id from the banner", () => {
    // A STILL-RUNNING process (an interactive shell) carries the session-id line.
    const running =
      "Chunk ID: 6497fe\nWall time: 1.0360 seconds\nProcess running with session ID 7\nOutput:\nroot@modal:~# ";
    expect(parseExecBannerSessionId(running)).toBe(7);
    // A finished command carries `Process exited with code N` — no session id.
    const exited =
      "Chunk ID: abc\nWall time: 0.05 seconds\nProcess exited with code 0\nOutput:\ndone";
    expect(parseExecBannerSessionId(exited)).toBeNull();
    // A session-id-looking line in the command OUTPUT (after the marker) must NOT
    // be mistaken for the banner's id.
    const spoof =
      "Chunk ID: abc\nWall time: 0.01 seconds\nProcess exited with code 0\nOutput:\nProcess running with session ID 99";
    expect(parseExecBannerSessionId(spoof)).toBeNull();
    expect(
      parseExecBannerSessionId(
        "Chunk ID: abc\r\nWall time: 0.01 seconds\r\nProcess running with session ID 8\r\nOutput:\r\nready",
      ),
    ).toBe(8);
    expect(
      parseExecBannerSessionId(
        "Chunk ID: abc\nProcess running with session ID 7\nProcess running with session ID 8\nOutput:\n",
      ),
    ).toBeNull();
    expect(parseExecBannerSessionId("Process running with session ID 7")).toBeNull();
    expect(parseExecBannerSessionId("no banner")).toBeNull();
  });

  test("parseExecBannerExitCode reads only a completed command's banner", () => {
    const exited =
      "Chunk ID: abc\nWall time: 0.05 seconds\nProcess exited with code 67\nOutput:\nignored";
    expect(parseExecBannerExitCode(exited)).toBe(67);
    expect(
      parseExecBannerExitCode(
        "Chunk ID: abc\nProcess running with session ID 7\nOutput:\nProcess exited with code 0",
      ),
    ).toBeNull();
    expect(parseExecBannerExitCode("Output:\nProcess exited with code 0")).toBeNull();
    expect(
      parseExecBannerExitCode(
        "Chunk ID: abc\r\nProcess exited with code 13\r\nOutput:\r\nProcess exited with code 0",
      ),
    ).toBe(13);
    expect(
      parseExecBannerExitCode(
        "Chunk ID: abc\nProcess exited with code 13\nProcess exited with code 0\nOutput:\n",
      ),
    ).toBeNull();
    expect(parseExecBannerExitCode("Chunk ID: abc\nProcess exited with code 0")).toBeNull();
  });

  test("isExecSessionLostBanner classifies the lost-PTY writeStdin banner", () => {
    // The Modal writeStdin non-throwing banner when the exec-session is gone.
    expect(isExecSessionLostBanner("write_stdin failed: session not found: 1", 1)).toBe(true);
    expect(isExecSessionLostBanner("session not found: 1", 1)).toBe(true);
    expect(
      isExecSessionLostBanner(
        "Wall time: 0.001 seconds\nProcess exited with code 1\nOutput:\nwrite_stdin failed: session not found: 1",
        1,
      ),
    ).toBe(true);
    expect(
      isExecSessionLostBanner(
        "untrusted prelude\nOutput:\nwrite_stdin failed: session not found: 1",
        1,
      ),
    ).toBe(false);
    // The hard fence requires the exact tracked numeric id and known complete
    // banner. Generic, malformed, mismatched, and ambiguous text fails closed.
    expect(isExecSessionLostBanner("session not found", 1)).toBe(false);
    expect(isExecSessionLostBanner("write_stdin failed: session not found: nope", 1)).toBe(false);
    expect(isExecSessionLostBanner("write_stdin failed: session not found: 9", 1)).toBe(false);
    expect(isExecSessionLostBanner("write_stdin failed: session not found: 10", 1)).toBe(false);
    expect(isExecSessionLostBanner("write_stdin failed: session not found: 1 or 2", 1)).toBe(false);
    expect(isExecSessionLostBanner("write_stdin failed: session not found: 1x", 1)).toBe(false);
    expect(isExecSessionLostBanner("write_stdin failed: session not found: 01", 1)).toBe(false);
    expect(isExecSessionLostBanner("write_stdin failed:  session not found: 1", 1)).toBe(false);
    expect(isExecSessionLostBanner("write_stdin failed: session not found:\n1", 1)).toBe(false);
    expect(isExecSessionLostBanner(" write_stdin failed: session not found: 1", 1)).toBe(false);
    expect(isExecSessionLostBanner("write_stdin failed: session not found: 1 ", 1)).toBe(false);
    expect(isExecSessionLostBanner("write_stdin failed: session not found: 1\n", 1)).toBe(false);
    expect(
      isExecSessionLostBanner("write_stdin failed: session not found: 9007199254740993", 1),
    ).toBe(false);
    // Real PTY output is never misclassified.
    expect(isExecSessionLostBanner("root@box:~# echo hi\nhi\n", 1)).toBe(false);
    expect(isExecSessionLostBanner("", 1)).toBe(false);
  });

  test("ptyOpen surfaces an execSessionId on an execCommand-only backend (Modal shape)", async () => {
    // Reproduce the Modal session surface: NO structural `exec()`, only
    // `execCommand()` returning a banner string, plus supportsPty()+writeStdin.
    // The fix: run() must recover the session id from the banner so ptyOpen
    // reports a non-null execSessionId (else pty/write 409s -> read-only).
    let nextId = 1;
    const open = new Map<number, boolean>();
    const session: ChannelASession = {
      supportsPty: () => true,
      execCommand: async (args) => {
        if (args.tty) {
          const id = nextId++;
          open.set(id, true);
          return `Chunk ID: zzz\nWall time: 0.4 seconds\nProcess running with session ID ${id}\nOutput:\nroot@box:~# `;
        }
        return "Chunk ID: zzz\nWall time: 0.01 seconds\nProcess exited with code 0\nOutput:\n";
      },
      writeStdin: async ({ sessionId, chars }) => {
        expect(open.get(sessionId)).toBe(true);
        return `Chunk ID: yyy\nWall time: 0.1 seconds\nProcess running with session ID ${sessionId}\nOutput:\n${(chars ?? "").trim()}\n`;
      },
    };
    const svc = new SandboxChannelAService({ session });
    const opened = await svc.ptyOpen({ cols: 80, rows: 24, cwd: "" }, "pty-1");
    expect(opened.response.supportsInput).toBe(true);
    expect(opened.execSessionId).toBe(1); // recovered from the banner (was null before the fix)
    const out = await svc.ptyWrite(
      { ptyId: "pty-1", data: "echo hi\n" },
      opened.execSessionId!,
      "echo hi\n",
    );
    expect(out).toContain("echo hi");
  });

  test("ptyWrite raises a CONFLICT (not raw output) when the exec-session was lost on the live box", async () => {
    // The Modal writeStdin reports a vanished exec-session as a NON-throwing
    // banner string. Pre-fix that string ("write_stdin failed: session not
    // found: 1") was streamed verbatim into the user's xterm; now ptyWrite
    // classifies it and throws a ChannelAConflictError so the route returns 409
    // and the client cleanly re-opens the PTY against the live box.
    const session: ChannelASession = {
      supportsPty: () => true,
      execCommand: async () =>
        "Chunk ID: zzz\nWall time: 0.4 seconds\nProcess running with session ID 1\nOutput:\nroot@box:~# ",
      writeStdin: async () => "write_stdin failed: session not found: 1",
    };
    const svc = new SandboxChannelAService({ session });
    const opened = await svc.ptyOpen({ cols: 80, rows: 24, cwd: "" }, "pty-x");
    await expect(
      svc.ptyWrite({ ptyId: "pty-x", data: "x\n" }, opened.execSessionId!, "x\n"),
    ).rejects.toThrow(/pty session lost/i);
  });
});
