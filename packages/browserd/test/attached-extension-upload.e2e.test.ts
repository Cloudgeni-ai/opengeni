import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server, type Socket } from "node:net";
import type { Readable, Writable } from "node:stream";
import { join, resolve } from "node:path";
import { BrowserInteractionController } from "@opengeni/interaction";
import { AttachedBrowserBridgeError } from "../src/attached-bridge";
import { AttachedChromeCdpConnection } from "../src/attached-cdp";
import { AgentBrowserDriver } from "../src/cdp-driver";

// An upload through the Opengeni Browser extension, built from this
// repository, into a real Chromium tab whose extension has no file URL access:
// the file's bytes cross Chrome's native messaging channel in chunks, with no
// size limit. Prints the throughput and the tab renderer's peak memory.
// OPENGENI_BROWSERD_UPLOAD_E2E_BYTES sets the file size (default 64 MiB) and
// OPENGENI_BROWSERD_UPLOAD_E2E_DIR where the file and profile live.
// OPENGENI_BROWSERD_UPLOAD_E2E_OVER_LIMIT=1 also runs an upload larger than
// Chrome's blob storage holds, with the profile on a small tmpfs (needs root
// to mount it), and checks that nothing is selected.
const e2e = process.env.OPENGENI_BROWSERD_E2E === "1" ? test : test.skip;
const overLimitE2e =
  process.env.OPENGENI_BROWSERD_E2E === "1" &&
  process.env.OPENGENI_BROWSERD_UPLOAD_E2E_OVER_LIMIT === "1"
    ? test
    : test.skip;

const EXTENSION_ROOT = resolve(import.meta.dir, "../../../apps/browser-extension");
const SIZE_BYTES = Number(process.env.OPENGENI_BROWSERD_UPLOAD_E2E_BYTES ?? 64 * 1024 * 1024 + 5);
const byteAt = (offset: number) => (offset * 31) % 251;

async function writePatternFile(path: string, sizeBytes: number): Promise<void> {
  const handle = await open(path, "w");
  try {
    const chunk = Buffer.alloc(8 * 1024 * 1024);
    for (let offset = 0; offset < sizeBytes; offset += chunk.length) {
      const length = Math.min(chunk.length, sizeBytes - offset);
      for (let index = 0; index < length; index += 1) chunk[index] = byteAt(offset + index);
      await handle.write(chunk, 0, length, offset);
    }
  } finally {
    await handle.close();
  }
}

/** Peak and current resident memory of Chrome's processes, by type. */
async function chromeMemory(
  rootPid: number,
): Promise<{ type: string; pid: number; hwm: number; rss: number }[]> {
  const parents = new Map<number, number>();
  for (const entry of await readdir("/proc")) {
    const pid = Number(entry);
    if (!Number.isInteger(pid)) continue;
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    if (Number.isInteger(parent)) parents.set(pid, parent);
  }
  const descends = (pid: number): boolean => {
    for (let current = pid, hops = 0; current > 1 && hops < 16; hops += 1) {
      if (current === rootPid) return true;
      current = parents.get(current) ?? 0;
    }
    return false;
  };
  const result: { type: string; pid: number; hwm: number; rss: number }[] = [];
  for (const pid of parents.keys()) {
    if (!descends(pid)) continue;
    const cmdline = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
    const status = await readFile(`/proc/${pid}/status`, "utf8").catch(() => "");
    const kib = (field: string) => Number(new RegExp(`${field}:\\s+(\\d+)`).exec(status)?.[1] ?? 0);
    const type = /--type=([a-z-]+)/.exec(cmdline)?.[1] ?? (pid === rootPid ? "browser" : "other");
    const extension = cmdline.includes("--extension-process") ? "-extension" : "";
    result.push({
      type: `${type}${extension}`,
      pid,
      hwm: kib("VmHWM") * 1024,
      rss: kib("VmRSS") * 1024,
    });
  }
  return result;
}

type UploadOutcome = {
  receipt: { state: string; error: { code?: string; message?: string } | null };
  fileInputResults: string[];
  largestCommand: number;
  /** What the page's change handler saw, or null when it never ran. */
  uploaded: { name: string; size: number; samples: { offset: number; bytes: number[] }[] } | null;
  /** Files on the input after the action. */
  inputFiles: number;
};

async function uploadThroughExtension(setup: {
  sizeBytes: number;
  /** A file of zeros that takes no disk, for uploads Chrome cannot keep. */
  sparse?: boolean;
  /** Put the profile, and so Chrome's blob storage, on a tmpfs of this size. */
  profileTmpfsMiB?: number;
}): Promise<UploadOutcome> {
  {
    const base = process.env.OPENGENI_BROWSERD_UPLOAD_E2E_DIR ?? "/tmp";
    const directory = await mkdtemp(join(base, "ogb-extension-upload-e2e-"));
    const extension = join(directory, "extension");
    const build = Bun.spawnSync(
      [process.execPath, join(EXTENSION_ROOT, "scripts/build.ts"), "--out", extension],
      { cwd: EXTENSION_ROOT, stdout: "ignore", stderr: "pipe" },
    );
    if (build.exitCode !== 0) throw new Error(`extension build failed: ${build.stderr.toString()}`);
    const filePath = join(directory, "large-upload.bin");
    const sizeBytes = setup.sizeBytes;
    if (setup.sparse) {
      const handle = await open(filePath, "w");
      await handle.truncate(sizeBytes);
      await handle.close();
    } else {
      await writePatternFile(filePath, sizeBytes);
    }

    const site = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          `<!doctype html><title>Upload</title>
<input id="file" type="file" aria-label="Upload input">
<script>
globalThis.uploaded = null;
document.getElementById("file").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  // Sample bytes across the file without reading it whole.
  const samples = [];
  for (const offset of [0, Math.floor(file.size / 3), Math.floor(file.size / 2), file.size - 16]) {
    samples.push({ offset, bytes: Array.from(new Uint8Array(await file.slice(offset, offset + 16).arrayBuffer())) });
  }
  globalThis.uploaded = { name: file.name, size: file.size, samples };
});
</script>`,
          { headers: { "content-type": "text/html" } },
        ),
    });

    // A native messaging host that relays the extension's messages to this test.
    const profile = join(directory, "profile");
    if (setup.profileTmpfsMiB) {
      await mkdir(profile);
      const mounted = Bun.spawnSync(
        ["mount", "-t", "tmpfs", "-o", `size=${setup.profileTmpfsMiB}m`, "tmpfs", profile],
        { stdout: "ignore", stderr: "pipe" },
      );
      if (mounted.exitCode !== 0) {
        throw new Error(`could not mount a tmpfs profile: ${mounted.stderr.toString()}`);
      }
    }
    const socketPath = join(directory, "bridge.sock");
    const hostScript = join(directory, "host.ts");
    await writeFile(
      hostScript,
      `import { connect } from "node:net";
const socket = connect(${JSON.stringify(socketPath)});
let input = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk]);
  while (input.length >= 4) {
    const length = input.readUInt32LE(0);
    if (input.length < length + 4) return;
    socket.write(input.subarray(4, length + 4).toString("utf8") + "\\n");
    input = input.subarray(length + 4);
  }
});
let lines = "";
socket.on("data", (chunk) => {
  lines += chunk.toString("utf8");
  for (let at = lines.indexOf("\\n"); at >= 0; at = lines.indexOf("\\n")) {
    const body = Buffer.from(lines.slice(0, at));
    lines = lines.slice(at + 1);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(body.length, 0);
    process.stdout.write(Buffer.concat([length, body]));
  }
});
socket.on("close", () => process.exit(0));
process.stdin.on("end", () => process.exit(0));
`,
    );
    const hostLauncher = join(directory, "host.sh");
    await writeFile(hostLauncher, `#!/bin/sh\nexec '${process.execPath}' '${hostScript}'\n`);
    await chmod(hostLauncher, 0o755);
    const manifest = JSON.parse(await readFile(join(extension, "manifest.json"), "utf8"));
    const extensionId = [
      ...createHash("sha256")
        .update(Buffer.from(manifest.key, "base64"))
        .digest("hex")
        .slice(0, 32),
    ]
      .map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
      .join("");
    await mkdir(join(profile, "NativeMessagingHosts"), { recursive: true });
    await writeFile(
      join(profile, "NativeMessagingHosts", "ai.opengeni.browser.json"),
      JSON.stringify({
        name: "ai.opengeni.browser",
        description: "Test bridge",
        path: hostLauncher,
        type: "stdio",
        allowed_origins: [`chrome-extension://${extensionId}/`],
      }),
    );

    let device = { id: "", generation: "" };
    let send: ((message: unknown) => void) | null = null;
    const replies = new Map<string, (reply: any) => void>();
    let hellos = 0;
    const connected = () => {
      hellos += 1;
    };
    const server: Server = createServer((socket: Socket) => {
      let lines = "";
      socket.on("data", (chunk) => {
        lines += chunk.toString("utf8");
        for (let at = lines.indexOf("\n"); at >= 0; at = lines.indexOf("\n")) {
          const message = JSON.parse(lines.slice(0, at));
          lines = lines.slice(at + 1);
          if (message.type === "hello") {
            device = { id: message.device.id, generation: message.device.connectionGeneration };
            send = (value) => socket.write(`${JSON.stringify(value)}\n`);
            send({
              type: "ready",
              protocolVersion: 1,
              deviceId: device.id,
              connectionGeneration: device.generation,
            });
            connected();
          } else if (message.type === "command_result") {
            replies.get(message.requestId)?.(message);
            replies.delete(message.requestId);
          }
        }
      });
    });
    await new Promise<void>((listening) => server.listen(socketPath, listening));
    // Current Chrome builds load an unpacked extension only through the
    // DevTools pipe (Extensions.loadUnpacked), not from the command line.
    const chrome: ChildProcess = spawn(
      process.env.OPENGENI_BROWSER_EXECUTABLE ?? "chromium",
      [
        "--headless=new",
        "--no-first-run",
        "--no-default-browser-check",
        "--remote-debugging-pipe",
        "--enable-unsafe-extension-debugging",
        `--user-data-dir=${profile}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
    );
    const exited = new Promise<void>((done) => chrome.once("exit", () => done()));
    const toChrome = chrome.stdio[3] as Writable;
    const fromChrome = chrome.stdio[4] as Readable;
    const pending = new Map<number, (message: any) => void>();
    let nextId = 0;
    let buffered = "";
    fromChrome.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      for (let at = buffered.indexOf("\0"); at >= 0; at = buffered.indexOf("\0")) {
        const message = JSON.parse(buffered.slice(0, at));
        buffered = buffered.slice(at + 1);
        pending.get(message.id)?.(message);
        pending.delete(message.id);
      }
    });
    const pipe = async (
      method: string,
      params: Record<string, unknown> = {},
      sessionId?: string,
    ) => {
      const id = ++nextId;
      const reply = await new Promise<any>((settle) => {
        pending.set(id, settle);
        toChrome.write(
          `${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`,
        );
      });
      if (reply.error) throw new Error(`${method} failed: ${reply.error.message}`);
      return reply.result;
    };
    /** Load the extension and turn off its file URL access, as a person
     * would on chrome://extensions (Chrome allows it for unpacked ones). */
    const loadExtensionWithoutFileAccess = async () => {
      const { id } = await pipe("Extensions.loadUnpacked", { path: extension });
      await connectedAfter(0);
      const before = hellos;
      const { targetId } = await pipe("Target.createTarget", {
        url: `chrome://extensions/?id=${id}`,
      });
      const { sessionId } = await pipe("Target.attachToTarget", { targetId, flatten: true });
      const evaluate = async (expression: string) => {
        for (let attempt = 0; ; attempt++) {
          const result = await pipe(
            "Runtime.evaluate",
            { expression, awaitPromise: true, returnByValue: true },
            sessionId,
          ).catch((error: unknown) => ({ exceptionDetails: String(error) }));
          if (!result.exceptionDetails) return result.result?.value;
          if (attempt >= 50)
            throw new Error(`chrome://extensions: ${JSON.stringify(result.exceptionDetails)}`);
          await Bun.sleep(100);
        }
      };
      // Branded Chrome keeps a reloaded unpacked extension enabled only in
      // developer mode, which a person loading one has turned on.
      await evaluate(
        `chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })`,
      );
      await evaluate(
        `chrome.developerPrivate.updateExtensionConfiguration({ extensionId: ${JSON.stringify(id)}, fileAccess: false })`,
      );
      await pipe("Target.closeTarget", { targetId });
      // Turning file access off reloads the extension, which connects again.
      await connectedAfter(before);
      const check = await pipe("Target.createTarget", { url: `chrome://extensions/?id=${id}` });
      const checkSession = await pipe("Target.attachToTarget", {
        targetId: check.targetId,
        flatten: true,
      });
      const info = await pipe(
        "Runtime.evaluate",
        {
          expression: `chrome.developerPrivate.getExtensionInfo(${JSON.stringify(id)}).then((info) => info.fileAccess.isActive)`,
          awaitPromise: true,
          returnByValue: true,
        },
        checkSession.sessionId,
      );
      await pipe("Target.closeTarget", { targetId: check.targetId });
      const allowed = info.result?.value;
      return allowed as boolean;
    };
    const connectedAfter = async (count: number) => {
      // The native host's socket handler updates these as the extension connects.
      const ready = () => hellos > count && send !== null;
      for (let waited = 0; !ready(); waited += 100) {
        if (waited > 30_000) {
          throw new Error(`the extension did not connect to its native host (${hellos} hellos)`);
        }
        await Bun.sleep(100);
      }
    };
    let driver: AgentBrowserDriver | null = null;
    try {
      const fileAccess = await loadExtensionWithoutFileAccess();
      expect(fileAccess).toBe(false);

      const request = async (payload: Record<string, unknown>): Promise<any> => {
        const requestId = randomUUID();
        const reply = await new Promise<any>((settle) => {
          replies.set(requestId, settle);
          send!({
            type: "command",
            protocolVersion: 1,
            requestId,
            deviceId: device.id,
            connectionGeneration: device.generation,
            payload,
          });
        });
        if (reply.ok) return reply.payload;
        throw new AttachedBrowserBridgeError(
          "driver_rejected",
          reply.error.message,
          reply.error.retryable,
          { extensionCode: reply.error.code },
        );
      };
      await request({ type: "tabs.create", url: `http://127.0.0.1:${site.port}/` });
      const connection = new AttachedChromeCdpConnection(
        { request, close: () => undefined },
        { browserName: "Chrome", browserVersion: "156.0.0.0" },
      );
      // What Chrome answered when asked to pick the file itself, and the
      // largest command sent through the extension.
      const fileInputResults: string[] = [];
      let largestCommand = 0;
      const browserSessionId = randomUUID();
      const controllerGeneration = `extension-upload-${randomUUID()}`;
      const fileId = randomUUID();
      driver = new AgentBrowserDriver({
        browserSessionId,
        controllerGeneration,
        engine: "chrome",
        runner: {
          async run<T>() {
            return { cdpUrl: "opengeni-attached://local" } as T;
          },
        },
        resolveWorkspaceFiles: async () => [filePath],
        connect: async () => {
          const relay = async (
            method: string,
            params?: Record<string, unknown>,
            options?: never,
          ) => {
            largestCommand = Math.max(
              largestCommand,
              JSON.stringify({ method, params: params ?? {} }).length,
            );
            if (method !== "DOM.setFileInputFiles") {
              return await connection.send(method, params, options);
            }
            try {
              const result = await connection.send(method, params, options);
              fileInputResults.push("selected");
              return result;
            } catch (error) {
              fileInputResults.push(error instanceof Error ? error.message : String(error));
              throw error;
            }
          };
          return new Proxy(connection, {
            get(target, property) {
              if (property === "send") return relay;
              const value = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }) as never;
        },
      });
      await driver.start();
      const controller = new BrowserInteractionController({
        browserSessionId,
        controllerGeneration,
        driver,
      });
      let targetId = "";
      for (let attempt = 0; attempt < 50 && !targetId; attempt++) {
        targetId =
          (await driver.listTargets()).find((target) => target.url.includes(`:${site.port}/`))
            ?.id ?? "";
        if (!targetId) await Bun.sleep(100);
      }
      const observation = await controller.observe(targetId);

      const sampling = { on: true };
      const peaks = new Map<string, number>();
      const sampler = (async () => {
        while (sampling.on) {
          for (const process of await chromeMemory(chrome.pid!)) {
            peaks.set(process.type, Math.max(peaks.get(process.type) ?? 0, process.rss));
          }
          await Bun.sleep(100);
        }
      })();
      const before = await chromeMemory(chrome.pid!);
      const started = performance.now();
      const receipt = await controller.run({
        protocolVersion: 1,
        actor: { kind: "agent", subjectId: "agent:e2e" },
        operationId: randomUUID(),
        browserSessionId,
        controllerGeneration,
        targetId,
        expectedTargetGeneration: observation.target.targetGeneration,
        expectedDocumentGeneration: observation.target.documentGeneration!,
        expectedFrameId: observation.frameId,
        action: {
          type: "upload",
          locator: { kind: "css", selector: "#file" },
          workspaceFileIds: [fileId],
        },
      });
      const seconds = (performance.now() - started) / 1_000;
      sampling.on = false;
      await sampler;
      const after = await chromeMemory(chrome.pid!);
      const page = await connection.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      const inputFiles = async () =>
        (
          await connection.send<{ result: { value: number } }>(
            "Runtime.evaluate",
            { expression: "document.getElementById('file').files.length", returnByValue: true },
            { sessionId: page.sessionId },
          )
        ).result.value;
      if (receipt.state !== "completed") {
        await Bun.sleep(1_000);
        const read = await connection.send<{ result: { value: unknown } }>(
          "Runtime.evaluate",
          { expression: "globalThis.uploaded", returnByValue: true },
          { sessionId: page.sessionId },
        );
        console.log(
          JSON.stringify({
            sizeMiB: Math.round(sizeBytes / 1024 ** 2),
            seconds: Math.round(seconds * 10) / 10,
            state: receipt.state,
            error: receipt.error,
          }),
        );
        return {
          receipt: receipt as UploadOutcome["receipt"],
          fileInputResults,
          largestCommand,
          uploaded: (read.result.value as UploadOutcome["uploaded"]) ?? null,
          inputFiles: await inputFiles(),
        };
      }
      let uploaded: any = null;
      for (let attempt = 0; attempt < 100 && !uploaded; attempt++) {
        const read = await connection.send<{ result: { value: unknown } }>(
          "Runtime.evaluate",
          { expression: "globalThis.uploaded", returnByValue: true },
          { sessionId: page.sessionId },
        );
        uploaded = read.result.value;
        if (!uploaded) await Bun.sleep(100);
      }
      // What the page keeps once the upload is done: the File's bytes live in
      // Chrome's blob storage, not the renderer's JavaScript heap.
      await Bun.sleep(3_000);
      const settled = await chromeMemory(chrome.pid!);
      const heap = await connection
        .send<{ usedSize: number; backingStorageSize?: number }>(
          "Runtime.getHeapUsage",
          {},
          { sessionId: page.sessionId },
        )
        .catch(() => null);
      const mib = (bytes: number) => Math.round((bytes / 1024 ** 2) * 10) / 10;
      const hwm = (list: typeof after, type: string) =>
        Math.max(
          0,
          ...list.filter((process) => process.type === type).map((process) => process.hwm),
        );
      console.log(
        JSON.stringify({
          sizeMiB: mib(sizeBytes),
          seconds: Math.round(seconds * 10) / 10,
          mibPerSecond: Math.round((sizeBytes / 1024 ** 2 / seconds) * 10) / 10,
          largestCommandBytes: largestCommand,
          rendererPeakRssMiB: mib(hwm(after, "renderer")),
          rendererRssBeforeMiB: mib(
            Math.max(0, ...before.filter((p) => p.type === "renderer").map((p) => p.rss)),
          ),
          sampledPeakRssMiB: Object.fromEntries(
            [...peaks].map(([type, bytes]) => [type, mib(bytes)]),
          ),
          browserPeakRssMiB: mib(hwm(after, "browser")),
          rendererRssAfterMiB: mib(
            Math.max(0, ...settled.filter((p) => p.type === "renderer").map((p) => p.rss)),
          ),
          browserRssAfterMiB: mib(
            Math.max(0, ...settled.filter((p) => p.type === "browser").map((p) => p.rss)),
          ),
          pageHeapUsedMiB: heap ? mib(heap.usedSize) : null,
          pageBackingStoreMiB: heap?.backingStorageSize ? mib(heap.backingStorageSize) : null,
        }),
      );
      return {
        receipt: receipt as UploadOutcome["receipt"],
        fileInputResults,
        largestCommand,
        uploaded,
        inputFiles: await inputFiles(),
      };
    } finally {
      await driver?.close().catch(() => undefined);
      chrome.kill();
      await exited;
      server.close();
      site.stop(true);
      // Chrome's child processes may still hold the profile for a moment.
      for (let attempt = 0; setup.profileTmpfsMiB && attempt < 100; attempt++) {
        if (Bun.spawnSync(["umount", profile]).exitCode === 0) break;
        await Bun.sleep(100);
      }
      await rm(directory, { recursive: true, force: true });
    }
  }
}

e2e(
  "uploads a file of any size through the extension without file access",
  async () => {
    const outcome = await uploadThroughExtension({ sizeBytes: SIZE_BYTES });
    expect(outcome.receipt.error).toBeNull();
    expect(outcome.receipt.state).toBe("completed");
    // The extension has no file URL access, so the bytes went through it.
    expect(outcome.fileInputResults).toEqual(["Not allowed"]);
    // Every command fits Chrome's one-megabyte native messaging limit.
    expect(outcome.largestCommand).toBeLessThan(1024 * 1024 - 4096);
    expect(outcome.inputFiles).toBe(1);
    expect(outcome.uploaded?.name).toBe("large-upload.bin");
    expect(outcome.uploaded?.size).toBe(SIZE_BYTES);
    // The page read the file back across its whole length.
    for (const sample of outcome.uploaded!.samples) {
      expect(sample.bytes).toEqual(
        Array.from({ length: sample.bytes.length }, (_, index) => byteAt(sample.offset + index)),
      );
    }
  },
  30 * 60_000,
);

overLimitE2e(
  "selects nothing and says why when Chrome cannot keep the upload for the page",
  async () => {
    // Chrome's blob storage holds 2 GiB in memory plus a tenth of the
    // profile's disk on 64-bit desktop; a 128 MiB profile tmpfs makes that
    // about 2 GiB + 13 MiB, which this file exceeds.
    const outcome = await uploadThroughExtension({
      sizeBytes: 2 * 1024 ** 3 + 512 * 1024 ** 2,
      sparse: true,
      profileTmpfsMiB: 128,
    });
    expect(outcome.fileInputResults).toEqual(["Not allowed"]);
    expect(outcome.receipt.state).toBe("failed");
    expect(outcome.receipt.error?.code).toBe("resource_unavailable");
    expect(outcome.receipt.error?.message).toContain("Allow access to file URLs");
    // The page never received a file it could not read.
    expect(outcome.inputFiles).toBe(0);
    expect(outcome.uploaded).toBeNull();
  },
  30 * 60_000,
);
