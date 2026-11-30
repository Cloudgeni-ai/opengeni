import { describe, expect, test } from "bun:test";
import {
  Manifest,
  SandboxUnsupportedFeatureError,
  SandboxWorkspaceReadNotFoundError,
} from "@openai/agents/sandbox";
import {
  BoxdSandboxClient,
  SandboxConfigError,
  SandboxExactResumeInstanceUnavailableError,
  setBoxdApplyDiff,
  type BoxdApi,
  type BoxdClientOptions,
  type BoxdSandboxSessionState,
} from "../src/sandbox";
import { spawnSync } from "node:child_process";
import { boxdKeepaliveCommand, boxdPath } from "../src/sandbox/providers/boxd-adapter";
import { PROVIDER_REGISTRY } from "../src/sandbox/providers";
import { executeSynchronousCommand } from "../src/sandbox/synchronous-command";
import { testSettings } from "@opengeni/testing";

/** The command inside the keepalive wrapper. */
function inner(command: string): string {
  const quoted = command.replace(/^\/bin\/bash -c /u, "");
  const lines = quoted.slice(1, -1).replaceAll(`'\\''`, "'").split("\n");
  return lines.slice(1, lines.indexOf(") &")).join("\n");
}

function marker(command: string): string {
  return command.match(/<opengeni-boxd-keepalive:[0-9a-f-]+>/u)![0];
}

// Named like the SDK's error classes: the adapter classifies by class name.
class NotFoundError extends Error {}
class ConflictError extends Error {}
class FilesystemError extends Error {
  constructor(
    message: string,
    readonly reason: string,
  ) {
    super(message);
  }
}
class MachineFileNotFoundError extends FilesystemError {
  constructor(message: string) {
    super(message, "not_found");
  }
}

type ExecCall = {
  id: string;
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  region?: string;
  timeout?: number;
};
type ExecReply = { stdout: string; stderr: string; exitCode: number } | Error;

class FakeBoxd {
  readonly calls: string[] = [];
  readonly execs: ExecCall[] = [];
  readonly files = new Map<string, Uint8Array>();
  readonly proxies: Array<{ name: string | null; domain: string; port: number }> = [];
  createParams: Parameters<BoxdApi["machines"]["create"]>[0] | null = null;
  status = "starting";
  exists = true;
  createdRegion: string | null = "fra";
  readonly replies: ExecReply[] = [];
  /** Statuses `get` reports, in order, before falling back to `status`. */
  readonly statusQueue: string[] = [];
  createError: Error | null = null;
  readonly listed: Array<{ id: string; name: string; region?: string | null }> = [];
  truncatedListing = false;

  readonly api: BoxdApi = {
    machines: {
      create: async (params) => {
        this.calls.push("create");
        this.createParams = params;
        if (this.createError) throw this.createError;
        return { id: "machine-1", name: params.name, region: this.createdRegion };
      },
      get: async (id, opts) => {
        this.calls.push(`get:${id}:${opts?.region ?? ""}`);
        if (!this.exists) throw new NotFoundError("VM not found");
        return { id, status: this.statusQueue.shift() ?? this.status };
      },
      list: async (params) => {
        this.calls.push(`list:${JSON.stringify(params)}`);
        return [...this.listed];
      },
      wake: async (id) => {
        this.calls.push(`wake:${id}`);
        this.status = "starting";
      },
      delete: async (id, opts) => {
        this.calls.push(`delete:${id}:${opts?.region ?? ""}`);
        if (!this.exists) throw new NotFoundError("VM not found");
        this.exists = false;
      },
      start: async (id) => {
        this.calls.push(`start:${id}`);
        this.status = "starting";
      },
      waitUntilReady: async (id) => {
        this.calls.push(`wait:${id}`);
        this.status = "running";
        return {};
      },
      exec: async (id, params) => {
        this.calls.push("exec");
        this.execs.push({ id, ...params });
        const reply = this.replies.shift() ?? { stdout: "", stderr: "", exitCode: 0 };
        if (reply instanceof Error) throw reply;
        return reply;
      },
      files: {
        upload: async (_id, path, source) => {
          this.calls.push(`upload:${path}`);
          const bytes = typeof source === "string" ? new TextEncoder().encode(source) : source;
          this.files.set(path, bytes);
          return bytes.byteLength;
        },
        download: async (_id, path) => {
          this.calls.push(`download:${path}`);
          if (!this.exists) throw new NotFoundError("VM not found");
          const bytes = this.files.get(path);
          if (!bytes) throw new NotFoundError(`no such file: ${path}`);
          return bytes;
        },
        listDir: async (_id, path) => {
          this.calls.push(`listDir:${path}`);
          if (path === "/workspace/missing") throw new MachineFileNotFoundError("no such folder");
          return {
            entries: [
              { name: "src", isDir: true, permissions: "drwxr-xr-x" },
              { name: "a.txt", isDir: false, permissions: "-rw-r--r--" },
              { name: "link", isDir: false, permissions: "lrwxrwxrwx" },
            ],
            truncated: this.truncatedListing,
          };
        },
      },
      fs: {
        read: async (_id, path, opts) => {
          this.calls.push(`fsread:${path}:${opts?.length ?? ""}`);
          const bytes = this.files.get(path);
          if (!bytes) throw new MachineFileNotFoundError(`no such file: ${path}`);
          const offset = opts?.offset ?? 0;
          return bytes.subarray(
            offset,
            opts?.length === undefined ? undefined : offset + opts.length,
          );
        },
        write: async (_id, path, data, opts) => {
          this.calls.push(`fswrite:${path}:${opts?.mode?.toString(8) ?? ""}`);
          this.files.set(path, typeof data === "string" ? new TextEncoder().encode(data) : data);
          return {};
        },
      },
      proxies: {
        create: async (_machine, name, port) => {
          this.calls.push(`proxy:${name}:${port}`);
          this.proxies.push({ name, domain: `${name}.box.boxd.example`, port });
          return {};
        },
        list: async () => [...this.proxies],
      },
    },
  };
}

function client(fake: FakeBoxd, options: Partial<BoxdClientOptions> = {}) {
  return new BoxdSandboxClient({ apiKey: "test-api-key", api: fake.api, ...options });
}

describe("boxd adapter", () => {
  test("create returns the accepted machine before readiness, exec or manifest work", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake, { org: "acme", region: "fra", vcpu: 4 }).create({
      manifest: new Manifest({ entries: { "hello.txt": { type: "file", content: "hi" } } }),
    });
    expect(fake.calls).toEqual(["create"]);
    expect(session.state.machineId).toBe("machine-1");
    expect(session.state.region).toBe("fra");
    expect(session.state.workspaceReady).toBe(false);
    expect(fake.createParams).toMatchObject({
      org: "acme",
      region: "fra",
      isolated: true,
      labels: { "managed-by": "opengeni" },
      config: { vcpu: 4, memory: "16G", autoSuspendTimeout: 0 },
    });
    expect(fake.createParams!.name).toMatch(/^opengeni-[0-9a-f]{12}$/u);
  });

  test("every machine is isolated, whatever the options say", async () => {
    const fake = new FakeBoxd();
    await client(fake, { isolated: false } as never).create();
    expect(fake.createParams?.isolated).toBe(true);
  });

  test("a snapshot and a name prefix reach create", async () => {
    const fake = new FakeBoxd();
    await client(fake, { fromSnapshot: "prepared", namePrefix: "t-ci-" }).create();
    expect(fake.createParams?.fromSnapshot).toBe("prepared");
    expect(fake.createParams?.name).toMatch(/^t-ci-[0-9a-f]{12}$/u);
  });

  test("a repeated create that finds its own name taken adopts that machine", async () => {
    const fake = new FakeBoxd();
    fake.createError = new ConflictError("name already in use");
    const original = fake.api.machines.create;
    fake.api.machines.create = async (params) => {
      fake.listed.push({ id: "machine-9", name: params.name, region: "fra" });
      return await original(params);
    };
    const session = await client(fake, { org: "acme", region: "fra" }).create();
    expect(session.state.machineId).toBe("machine-9");
    expect(fake.calls[1]).toBe(
      'list:{"org":"acme","region":"fra","labels":{"managed-by":"opengeni"}}',
    );
    fake.listed.length = 0;
    fake.api.machines.create = original;
    await expect(client(fake).create()).rejects.toThrow("name already in use");
  });

  test("a snapshot keeps its own size, so a size with a snapshot is refused", () => {
    const fake = new FakeBoxd();
    expect(() => client(fake, { fromSnapshot: "prepared", vcpu: 4 })).toThrow(
      "cannot be combined with OPENGENI_BOXD_SNAPSHOT",
    );
  });

  test("invalid size or name prefix fails at construction", () => {
    const fake = new FakeBoxd();
    expect(() => client(fake, { vcpu: 3 })).toThrow(SandboxConfigError);
    expect(() => client(fake, { namePrefix: "Bad_Prefix" })).toThrow(SandboxConfigError);
  });

  test("first use waits for the machine, prepares /workspace and materializes the manifest once", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create({
      manifest: new Manifest({ entries: { "hello.txt": { type: "file", content: "hi" } } }),
    });
    await session.exec({ cmd: "echo one" });
    await session.exec({ cmd: "echo two" });
    expect(fake.calls.slice(0, 6)).toEqual([
      "create",
      "get:machine-1:fra",
      "wait:machine-1",
      "exec",
      "upload:/workspace/hello.txt",
      "exec",
    ]);
    expect(inner(fake.execs[0]!.command)).toContain("mkdir -p '/workspace'");
    expect(fake.calls.filter((call) => call.startsWith("upload:"))).toEqual([
      "upload:/workspace/hello.txt",
    ]);
    expect(session.state.workspaceReady).toBe(true);
  });

  test("env goes with every agent command, which runs in bash under /workspace", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake, { environment: { TOKEN: "abc" } }).create();
    fake.replies.push({ stdout: "", stderr: "", exitCode: 0 });
    fake.replies.push({ stdout: "out\n", stderr: "err\n", exitCode: 3 });
    fake.replies.push({ stdout: "", stderr: "", exitCode: 0 });
    const result = await session.exec({ cmd: "make test" });
    await session.exec({ cmd: "ls", workdir: "src" });
    const [first, second] = fake.execs.slice(1);
    expect(first).toMatchObject({ cwd: "/workspace", env: { TOKEN: "abc" }, region: "fra" });
    expect(inner(first!.command)).toBe("'/bin/bash' -c 'make test'");
    expect(second).toMatchObject({ cwd: "/workspace/src", env: { TOKEN: "abc" } });
    expect(result).toMatchObject({ stdout: "out\n", stderr: "err\n", exitCode: 3 });
    expect(result.sessionId).toBeUndefined();
  });

  test("an explicit shell runs as a login shell unless login is false", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    await session.exec({ cmd: "echo", shell: "/bin/zsh" });
    await session.exec({ cmd: "echo", shell: "/bin/zsh", login: false });
    expect(inner(fake.execs[1]!.command)).toBe("'/bin/zsh' -l -c 'echo'");
    expect(inner(fake.execs[2]!.command)).toBe("'/bin/zsh' -c 'echo'");
  });

  test("internal synchronous commands receive complete separate streams", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    fake.replies.push({ stdout: "", stderr: "", exitCode: 0 });
    fake.replies.push({ stdout: "x".repeat(50_000), stderr: "warn", exitCode: 0 });
    const result = await executeSynchronousCommand(session as never, {
      cmd: "cat big",
      maxOutputTokens: 10,
    });
    expect(result.stdout).toHaveLength(50_000);
    expect(result.stderr).toBe("warn");
    expect(result.exitCode).toBe(0);
  });

  test("the formatted agent reply carries the exit code and truncates to the token limit", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    fake.replies.push({ stdout: "", stderr: "", exitCode: 0 });
    fake.replies.push({ stdout: "y".repeat(10_000), stderr: "", exitCode: 7 });
    const text = await session.execCommand({ cmd: "noisy", maxOutputTokens: 20 });
    expect(text).toContain("exited with code 7");
    expect(text.length).toBeLessThan(2_000);
  });

  test("long silent commands keep their stream active; the marker never reaches output", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    await session.start();
    const originalExec = fake.api.machines.exec;
    fake.api.machines.exec = async (id, params) => {
      await originalExec(id, params);
      const mark = marker(params.command);
      return { stdout: "built\n", stderr: `${mark}warn\n${mark}${mark}`, exitCode: 0 };
    };
    const result = await session.exec({ cmd: "make" });
    expect(result.stderr).toBe("warn\n");
    expect(result.output).toBe("built\nwarn\n");
    const command = fake.execs.at(-1)!.command;
    expect(command).toContain("-ge 600 ]");
    expect(command).toContain('wait "$child"');
    expect(marker(command)).not.toBe(marker(fake.execs[0]!.command));
  });

  test("a hibernated machine is woken before first use", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    fake.status = "hibernated";
    await session.exec({ cmd: "echo up" });
    expect(fake.calls.slice(1, 4)).toEqual([
      "get:machine-1:fra",
      "wake:machine-1",
      "wait:machine-1",
    ]);
  });

  test("a stopped machine is started and waited for until it leaves stopped", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    fake.status = "stopped";
    fake.statusQueue.push("stopped", "stopped");
    await session.exec({ cmd: "echo up" });
    expect(fake.calls.slice(1, 6)).toEqual([
      "get:machine-1:fra",
      "start:machine-1",
      "get:machine-1:fra",
      "get:machine-1:fra",
      "wait:machine-1",
    ]);
  });

  test("Opengeni's short commands are bounded; agent commands are not", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    await session.exec({ cmd: "make build" });
    await session.pathExists("a.txt");
    expect(fake.execs[0]!.timeout).toBe(120_000);
    expect(fake.execs[1]!.timeout).toBeUndefined();
    expect(fake.execs[2]!.timeout).toBe(120_000);
  });

  test("the keepalive wrapper keeps the exit status and leaves no process behind", () => {
    const run = (command: string) =>
      spawnSync("/bin/bash", ["-c", boxdKeepaliveCommand(command, "<mark>", 2, 1)], {
        encoding: "utf8",
        timeout: 20_000,
      });
    const slow = run("sleep 3; echo out; echo err >&2; exit 3");
    expect(slow.status).toBe(3);
    expect(slow.stdout).toBe("out\n");
    expect(slow.stderr).toContain("<mark>");
    expect(slow.stderr.split("<mark>").join("")).toBe("err\n");
    expect(run("echo hi # trailing comment").stdout).toBe("hi\n");
    // The wrapper itself killed: the call still returns instead of waiting on
    // the watcher.
    const killed = run("kill -TERM $$");
    expect(killed.error).toBeUndefined();
    expect(killed.signal === "SIGTERM" || killed.status === 143).toBe(true);
    const watchers = spawnSync("pgrep", ["-f", "^sleep 1$"], { encoding: "utf8" });
    expect(watchers.stdout).toBe("");
  });

  test("a stopped machine is started and the command runs once more", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    await session.start();
    fake.status = "stopped";
    fake.replies.push(new ConflictError("machine is stopped"));
    fake.replies.push({ stdout: "ok", stderr: "", exitCode: 0 });
    const result = await session.exec({ cmd: "echo ok" });
    expect(result.stdout).toBe("ok");
    expect(fake.calls.slice(-6)).toEqual([
      "exec",
      "get:machine-1:fra",
      "start:machine-1",
      "get:machine-1:fra",
      "wait:machine-1",
      "exec",
    ]);
  });

  test("a conflict on a running machine is not retried", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    await session.start();
    fake.replies.push(new ConflictError("busy"));
    await expect(session.exec({ cmd: "echo" })).rejects.toThrow("busy");
    expect(fake.calls.filter((call) => call === "exec")).toHaveLength(2);
  });

  test("a command stream without an exit status is an error, never exit -1", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    await session.start();
    fake.replies.push({ stdout: "partial", stderr: "", exitCode: -1 });
    await expect(session.exec({ cmd: "long" })).rejects.toThrow("without an exit status");
  });

  test("tty runs with plain pipes; runAs is refused before anything runs", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    await expect(session.exec({ cmd: "id", runAs: "root" })).rejects.toBeInstanceOf(
      SandboxUnsupportedFeatureError,
    );
    expect(fake.calls).toEqual(["create"]);
    fake.replies.push({ stdout: "", stderr: "", exitCode: 0 });
    fake.replies.push({ stdout: "done", stderr: "", exitCode: 0 });
    const result = await session.exec({ cmd: "echo done", tty: true });
    expect(result).toMatchObject({ stdout: "done", exitCode: 0 });
    expect(result.sessionId).toBeUndefined();
    expect(session.supportsPty()).toBe(false);
  });

  test("relative paths stay in /workspace; absolute paths address the machine", () => {
    expect(boxdPath("src/a.ts")).toBe("/workspace/src/a.ts");
    expect(boxdPath("/tmp/opengeni-private/x")).toBe("/tmp/opengeni-private/x");
    expect(() => boxdPath("../etc/passwd")).toThrow();
    expect(boxdPath("")).toBe("/workspace");
    expect(() => boxdPath("a\0b")).toThrow();
  });

  test("a missing file is a read miss only while the machine exists", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    await session.writeFile({ path: "notes.txt", content: "abc" });
    expect(new TextDecoder().decode(await session.readFile({ path: "notes.txt" }))).toBe("abc");
    expect(await session.readFile({ path: "notes.txt", maxBytes: 2 })).toEqual(
      new TextEncoder().encode("ab"),
    );
    await expect(session.readFile({ path: "nope.txt" })).rejects.toBeInstanceOf(
      SandboxWorkspaceReadNotFoundError,
    );
    fake.exists = false;
    await expect(session.readFile({ path: "notes.txt" })).rejects.toBeInstanceOf(
      SandboxExactResumeInstanceUnavailableError,
    );
  });

  test("a missing file reported as a filesystem error is still a read miss", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    fake.api.machines.files.download = async () => {
      throw new MachineFileNotFoundError("no such file");
    };
    await expect(session.readFile({ path: "gone.txt" })).rejects.toBeInstanceOf(
      SandboxWorkspaceReadNotFoundError,
    );
    await expect(session.readFile({ path: "gone.txt", maxBytes: 10 })).rejects.toBeInstanceOf(
      SandboxWorkspaceReadNotFoundError,
    );
  });

  test("a bounded read asks boxd for only that many bytes", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    fake.files.set("/workspace/big.log", new TextEncoder().encode("0123456789"));
    expect(await session.readFile({ path: "big.log", maxBytes: 4 })).toEqual(
      new TextEncoder().encode("0123"),
    );
    expect(fake.calls).toContain("fsread:/workspace/big.log:4");
    expect(fake.calls.some((call) => call.startsWith("download:"))).toBe(false);
  });

  test("a listing boxd cut short is listed again with find", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    await session.start();
    fake.truncatedListing = true;
    fake.replies.push({ stdout: "d\tsrc\0f\ta b.txt\0l\tlink\0", stderr: "", exitCode: 0 });
    expect(await session.listDir({ path: "" })).toEqual([
      { name: "src", path: "src", type: "dir" },
      { name: "a b.txt", path: "a b.txt", type: "file" },
      { name: "link", path: "link", type: "other" },
    ]);
    expect(inner(fake.execs.at(-1)!.command)).toContain(
      "find '/workspace' -mindepth 1 -maxdepth 1",
    );
  });

  test("listDir maps folders, files and symlinks", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    expect(await session.listDir({ path: "" })).toEqual([
      { name: "src", path: "src", type: "dir" },
      { name: "a.txt", path: "a.txt", type: "file" },
      { name: "link", path: "link", type: "other" },
    ]);
    expect((await session.listDir({ path: "/workspace" }))[0]!.path).toBe("/workspace/src");
    await expect(session.listDir({ path: "missing" })).rejects.toBeInstanceOf(
      SandboxWorkspaceReadNotFoundError,
    );
  });

  test("the editor applies diffs through files and removes moved sources", async () => {
    setBoxdApplyDiff((input, diff) => `${input}${diff}`);
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    fake.replies.push({ stdout: "", stderr: "", exitCode: 0 }); // workspace root
    fake.replies.push({ stdout: "", stderr: "", exitCode: 1 }); // test -e: absent
    const editor = session.createEditor();
    await editor.createFile({ path: "a.txt", diff: "one" });
    await editor.updateFile({ path: "a.txt", diff: "+two", moveTo: "b.txt" });
    expect(new TextDecoder().decode(fake.files.get("/workspace/b.txt"))).toBe("one+two");
    expect(inner(fake.execs.at(-1)!.command)).toBe("rm -rf -- '/workspace/a.txt'");
  });

  test("private files are written 0600 in a 0700 folder through the file API", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    await session.writePlacementPrivate({
      path: "/tmp/opengeni-private/secrets/a/token",
      content: "s3cr3t",
    });
    expect(fake.calls).toContain("fswrite:/tmp/opengeni-private/secrets/a/token:600");
    expect(inner(fake.execs.at(-1)!.command)).toBe(
      "mkdir -p -- '/tmp/opengeni-private/secrets/a' && chmod 700 -- '/tmp/opengeni-private/secrets/a'",
    );
    expect(fake.execs.some((exec) => exec.command.includes("s3cr3t"))).toBe(false);
    await session.deletePlacementPrivate("/tmp/opengeni-private/secrets/a/token");
    expect(inner(fake.execs.at(-1)!.command)).toBe(
      "rm -f -- '/tmp/opengeni-private/secrets/a/token'",
    );
  });

  test("ports are published once through a named proxy", async () => {
    const fake = new FakeBoxd();
    const session = await client(fake).create();
    const first = await session.resolveExposedPort(3000);
    const second = await session.resolveExposedPort(3000);
    expect(first).toMatchObject({
      host: "p3000.box.boxd.example",
      port: 443,
      tls: true,
      url: "https://p3000.box.boxd.example/",
    });
    expect(second.host).toBe(first.host);
    expect(fake.calls.filter((call) => call.startsWith("proxy:"))).toEqual(["proxy:p3000:3000"]);
  });

  test("exact resume addresses the persisted id and region and never creates", async () => {
    const fake = new FakeBoxd();
    const boxd = client(fake);
    const created = await boxd.create();
    fake.status = "running";
    const resumed = await boxd.resumeExact(created.state);
    expect(resumed.state.machineId).toBe("machine-1");
    fake.status = "failed";
    await expect(boxd.resumeExact(created.state)).rejects.toBeInstanceOf(
      SandboxExactResumeInstanceUnavailableError,
    );
    fake.exists = false;
    await expect(boxd.resume(created.state)).rejects.toBeInstanceOf(
      SandboxExactResumeInstanceUnavailableError,
    );
    expect(fake.calls.filter((call) => call === "create")).toHaveLength(1);
    expect(fake.calls.filter((call) => call.startsWith("get:"))).toEqual([
      "get:machine-1:fra",
      "get:machine-1:fra",
      "get:machine-1:fra",
    ]);
  });

  test("delete addresses the machine by id and treats an absent machine as deleted", async () => {
    const fake = new FakeBoxd();
    const boxd = client(fake);
    const created = await boxd.create();
    await boxd.delete(created.state);
    await boxd.delete(created.state);
    expect(fake.calls.filter((call) => call.startsWith("delete:"))).toEqual([
      "delete:machine-1:fra",
      "delete:machine-1:fra",
    ]);
  });

  test("state round-trips and is bound to the configured org", async () => {
    const fake = new FakeBoxd();
    const boxd = client(fake, { org: "acme" });
    const session = await boxd.create({
      manifest: new Manifest({ entries: { "a.txt": { type: "file", content: "a" } } }),
    });
    await session.resolveExposedPort(8080);
    const serialized = await boxd.serializeSessionState(session.state);
    expect(JSON.parse(JSON.stringify(serialized))).toEqual(serialized);
    const restored = await boxd.deserializeSessionState(serialized);
    expect(restored.machineId).toBe("machine-1");
    expect(restored.region).toBe("fra");
    expect(restored.exposedPorts).toEqual(session.state.exposedPorts);
    expect(Object.keys(restored.manifest.entries)).toEqual(["a.txt"]);
    await expect(
      client(fake, { org: "other" }).deserializeSessionState(serialized),
    ).rejects.toThrow(SandboxConfigError);
    await expect(
      client(fake, { org: "other" }).delete(session.state as BoxdSandboxSessionState),
    ).rejects.toThrow(SandboxConfigError);
    await expect(boxd.deserializeSessionState({ ...serialized, stateVersion: 2 })).rejects.toThrow(
      SandboxConfigError,
    );
  });

  test("the registry builds a boxd client only with an API key", () => {
    expect(() =>
      PROVIDER_REGISTRY.boxd.validateCredentials(testSettings({ sandboxBackend: "boxd" })),
    ).toThrow("OPENGENI_BOXD_API_KEY is required");
    const built = PROVIDER_REGISTRY.boxd.build({
      settings: testSettings({
        sandboxBackend: "boxd",
        boxdApiKey: "test-api-key",
        boxdRegion: "nyc",
        boxdVcpu: 2,
      }),
      environment: {},
      exposedPorts: [],
    }) as BoxdSandboxClient;
    expect(built.backendId).toBe("boxd");
    expect(typeof built.resumeExact).toBe("function");
  });
});
