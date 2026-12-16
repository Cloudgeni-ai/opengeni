// The routing session streams private files (secret files, the secret leak
// ledger, placement-private writes) into a decoder that reads its payload from
// stdin. When the provider's writeStdin fails, that decoder must end on its
// own instead of waiting on stdin until the box stops (incident
// inc-prod-direct-op-stdin-loop follow-up).
import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boundedStdinReadToFile } from "../src/sandbox/bounded-stdin-read";
import { RoutingSandboxSession, type RoutableBackendSession } from "../src/sandbox";

const root = join(tmpdir(), `opengeni-bounded-stdin-${randomUUID()}`);
mkdirSync(root, { recursive: true });
// The read limits are minutes long. A `sleep` that returns after 10 ms lets
// the watchdog count through its limit within seconds, while every other
// command in the decoder runs unchanged.
const fastSleepDir = join(root, "fast-sleep");
mkdirSync(fastSleepDir);
const realSleep = Bun.which("sleep") ?? "/bin/sleep";
writeFileSync(join(fastSleepDir, "sleep"), `#!/bin/sh\nexec ${realSleep} 0.01\n`);
chmodSync(join(fastSleepDir, "sleep"), 0o755);
const fastPath = `${fastSleepDir}:${process.env.PATH ?? "/usr/bin:/bin"}`;
const placementRoot = `/tmp/opengeni-private/bounded-stdin-test-${randomUUID()}`;

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(placementRoot, { recursive: true, force: true });
});

type Spawned = ReturnType<typeof Bun.spawn>;

/** A backend that runs each command in a real shell and whose stdin writes
 * always fail, as a provider's writeStdin does during an outage. */
function failingStdinBackend(shape: "execCommand" | "exec") {
  const spawned: Spawned[] = [];
  const start = (cmd: string): Spawned => {
    const child = Bun.spawn(["sh", "-c", cmd], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PATH: fastPath },
    });
    spawned.push(child);
    return child;
  };
  const backend: RoutableBackendSession =
    shape === "execCommand"
      ? {
          async execCommand(args) {
            start((args as { cmd: string }).cmd);
            return "Process running with session ID 41\n\nOutput:\n";
          },
          async writeStdin() {
            throw new Error("provider writeStdin failed");
          },
        }
      : {
          async exec(args) {
            start((args as { cmd: string }).cmd);
            return { stdout: "", stderr: "", sessionId: 41, exitCode: null };
          },
          async writeStdin() {
            throw new Error("provider writeStdin failed");
          },
        };
  return { backend, spawned };
}

function routingFor(backend: RoutableBackendSession, kind: string): RoutingSandboxSession {
  return new RoutingSandboxSession({
    readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
    resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind }),
    beforeMutation: async () => ({}),
    afterMutation: async () => undefined,
  });
}

async function exitWithin(child: Spawned, ms: number): Promise<number | "still waiting"> {
  const exited = await Promise.race([
    child.exited,
    Bun.sleep(ms).then(() => "still waiting" as const),
  ]);
  if (exited === "still waiting") child.kill();
  return exited;
}

describe("routing-session stdin decoders when writeStdin fails", () => {
  test("the secret-file decoder ends on its own and leaves no partial files", async () => {
    const { backend, spawned } = failingStdinBackend("execCommand");
    const dir = join(root, "secret");
    const path = join(dir, "ledger");
    await expect(
      routingFor(backend, "docker").writeSecretLedger({
        path,
        content: new TextEncoder().encode("secret-ledger-value"),
      }),
    ).rejects.toThrow("provider writeStdin failed");
    expect(spawned).toHaveLength(1);
    // Before: `head -c N` waited on stdin until the box stopped.
    const exited = await exitWithin(spawned[0]!, 20_000);
    expect(exited).not.toBe("still waiting");
    expect(exited).not.toBe(0);
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  }, 30_000);

  test("the placement-private decoder ends on its own and leaves no encoded file", async () => {
    const { backend, spawned } = failingStdinBackend("exec");
    const path = `${placementRoot}/grant`;
    // A different private file that happens to be named `<path>.b64`.
    mkdirSync(placementRoot, { recursive: true });
    writeFileSync(`${path}.b64`, "neighbouring private file");
    await expect(
      routingFor(backend, "docker").writePlacementPrivate({
        path,
        content: "signed-url-is-private",
        createParents: true,
      }),
    ).rejects.toThrow("provider writeStdin failed");
    expect(spawned).toHaveLength(1);
    // Before: `dd bs=1 count=N` waited on stdin until the box stopped.
    const exited = await exitWithin(spawned[0]!, 20_000);
    expect(exited).not.toBe("still waiting");
    expect(exited).not.toBe(0);
    // The transfer staged into its own file, never the neighbour, and removed it.
    expect(readFileSync(`${path}.b64`, "utf8")).toBe("neighbouring private file");
    expect(readdirSync(placementRoot)).toEqual(["grant.b64"]);
    expect(await new Response(spawned[0]!.stdout as ReadableStream).text()).not.toContain(
      "__OPENGENI_PLACEMENT_PRIVATE_WRITE_OK__",
    );
  }, 30_000);

  test("a placement-private file whose name is near the 255-byte limit still stages", async () => {
    const { backend, spawned } = failingStdinBackend("exec");
    // Before: staging appended a 41-byte suffix to this name, past the limit.
    const path = `${placementRoot}/${"g".repeat(215)}`;
    const content = "signed-url-is-private";
    await expect(
      routingFor(backend, "docker").writePlacementPrivate({
        path,
        content,
        createParents: true,
      }),
    ).rejects.toThrow("provider writeStdin failed");
    expect(spawned).toHaveLength(1);
    // Deliver the payload the provider's write would have carried.
    const decoder = spawned[0]!;
    const stdin = decoder.stdin as import("bun").FileSink;
    stdin.write(Buffer.from(content).toString("base64"));
    await stdin.flush();
    expect(await exitWithin(decoder, 20_000)).toBe(0);
    expect(await new Response(decoder.stdout as ReadableStream).text()).toContain(
      "__OPENGENI_PLACEMENT_PRIVATE_WRITE_OK__",
    );
    expect(readFileSync(path, "utf8")).toBe(content);
    // The staging directory is gone.
    expect(
      readdirSync(placementRoot).filter((name) => name.startsWith(".opengeni-stdin-")),
    ).toEqual([]);
    stdin.end();
  }, 30_000);
});

describe("bounded stdin read in a real shell", () => {
  const shells = ["sh", "bash"].filter((shell) => Bun.which(shell) !== null);
  const script = (directory: string, length: number, limit: number) =>
    [
      boundedStdinReadToFile({ directory, length, readLimitSeconds: limit }).script,
      "printf READ_OK",
    ].join("; ");

  // An occupied path is rejected before reading stdin. Supply the full payload
  // at spawn so a fast shell cannot close the pipe before the parent writes.
  const occupiedInput = join(root, "occupied-input");
  writeFileSync(occupiedInput, "abcdefghijkl");

  for (const shell of shells) {
    test(`${shell}: reads exactly the payload`, async () => {
      const directory = join(root, `${shell}-full-${randomUUID()}`);
      const child = Bun.spawn([shell, "-c", script(directory, 12, 30)], {
        stdin: "pipe",
        stdout: "pipe",
      });
      child.stdin.write("abcdefghijkl-and-more");
      await child.stdin.flush();
      expect(await exitWithin(child, 10_000)).toBe(0);
      expect(await new Response(child.stdout).text()).toBe("READ_OK");
      expect(await Bun.file(join(directory, "payload")).text()).toBe("abcdefghijkl");
      expect(lstatSync(directory).mode & 0o777).toBe(0o700);
      child.stdin.end();
    });

    test(`${shell}: an empty payload stages an empty file without reading`, async () => {
      const directory = join(root, `${shell}-empty-${randomUUID()}`);
      const child = Bun.spawn([shell, "-c", script(directory, 0, 30)], {
        stdin: "pipe",
        stdout: "pipe",
      });
      expect(await exitWithin(child, 10_000)).toBe(0);
      expect(await Bun.file(join(directory, "payload")).text()).toBe("");
      child.stdin.end();
    });

    test(`${shell}: a payload that ends short fails and removes the file`, async () => {
      const directory = join(root, `${shell}-short-${randomUUID()}`);
      const child = Bun.spawn([shell, "-c", script(directory, 12, 30)], {
        stdin: "pipe",
        stdout: "pipe",
      });
      child.stdin.write("abc");
      child.stdin.end();
      expect(await exitWithin(child, 10_000)).toBe(70);
      expect(await new Response(child.stdout).text()).toBe("");
      expect(existsSync(directory)).toBe(false);
    });

    test(`${shell}: a payload that never arrives ends at the limit`, async () => {
      const directory = join(root, `${shell}-none-${randomUUID()}`);
      const started = performance.now();
      const child = Bun.spawn([shell, "-c", script(directory, 4 * 7907, 1)], {
        stdin: "pipe",
        stdout: "pipe",
      });
      expect(await exitWithin(child, 10_000)).toBe(70);
      expect(performance.now() - started).toBeGreaterThanOrEqual(900);
      expect(existsSync(directory)).toBe(false);
      await Bun.sleep(1_500);
      const processes = Bun.spawnSync(["ps", "-eo", "args"]).stdout.toString();
      expect(processes).not.toContain(`count=${4 * 7907}`);
      child.stdin.end();
    }, 20_000);

    // Any entry already at the staging path is refused and left in place:
    // the transfer never writes into or removes anything it did not create.
    // Before: a FIFO, or a symlink to one, passed the reservation and received
    // the payload, and the failure cleanup then deleted it.
    const occupants: Array<[string, (path: string) => void]> = [
      ["a regular file", (path) => writeFileSync(path, "someone else's file")],
      ["a directory", (path) => mkdirSync(path)],
      ["a FIFO", (path) => mkfifo(path)],
      [
        "a symlink to a FIFO",
        (path) => {
          mkfifo(`${path}.fifo`);
          symlinkSync(`${path}.fifo`, path);
        },
      ],
    ];
    for (const [name, occupy] of occupants) {
      test(`${shell}: ${name} at the staging path is refused and left in place`, async () => {
        const directory = join(root, `${shell}-taken-${randomUUID()}`);
        occupy(directory);
        const before = lstatSync(directory);
        const child = Bun.spawn([shell, "-c", script(directory, 12, 30)], {
          stdin: Bun.file(occupiedInput),
          stdout: "pipe",
        });
        expect(await exitWithin(child, 10_000)).toBe(70);
        expect(await new Response(child.stdout).text()).toBe("");
        const after = lstatSync(directory);
        expect(after.ino).toBe(before.ino);
        expect(after.mode).toBe(before.mode);
        if (after.isFile()) {
          expect(readFileSync(directory, "utf8")).toBe("someone else's file");
        }
        if (after.isDirectory()) expect(readdirSync(directory)).toEqual([]);
      });
    }
  }
});

function mkfifo(path: string): void {
  const made = Bun.spawnSync(["mkfifo", path]);
  if (made.exitCode !== 0) throw new Error(`mkfifo failed: ${made.stderr.toString()}`);
}
