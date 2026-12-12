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
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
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
});

describe("bounded stdin read in a real shell", () => {
  const shells = ["sh", "bash"].filter((shell) => Bun.which(shell) !== null);
  const script = (path: string, length: number, limit: number) =>
    [boundedStdinReadToFile({ path, length, readLimitSeconds: limit }), "printf READ_OK"].join(
      "; ",
    );

  for (const shell of shells) {
    test(`${shell}: reads exactly the payload`, async () => {
      const path = join(root, `${shell}-full-${randomUUID()}`);
      const child = Bun.spawn([shell, "-c", script(path, 12, 30)], {
        stdin: "pipe",
        stdout: "pipe",
      });
      child.stdin.write("abcdefghijkl-and-more");
      await child.stdin.flush();
      expect(await exitWithin(child, 10_000)).toBe(0);
      expect(await new Response(child.stdout).text()).toBe("READ_OK");
      expect(await Bun.file(path).text()).toBe("abcdefghijkl");
      child.stdin.end();
    });

    test(`${shell}: a payload that ends short fails and removes the file`, async () => {
      const path = join(root, `${shell}-short-${randomUUID()}`);
      const child = Bun.spawn([shell, "-c", script(path, 12, 30)], {
        stdin: "pipe",
        stdout: "pipe",
      });
      child.stdin.write("abc");
      child.stdin.end();
      expect(await exitWithin(child, 10_000)).toBe(70);
      expect(await new Response(child.stdout).text()).toBe("");
      expect(existsSync(path)).toBe(false);
    });

    test(`${shell}: a payload that never arrives ends at the limit`, async () => {
      const path = join(root, `${shell}-none-${randomUUID()}`);
      const started = performance.now();
      const child = Bun.spawn([shell, "-c", script(path, 4 * 7907, 1)], {
        stdin: "pipe",
        stdout: "pipe",
      });
      expect(await exitWithin(child, 10_000)).toBe(70);
      expect(performance.now() - started).toBeGreaterThanOrEqual(900);
      expect(existsSync(path)).toBe(false);
      await Bun.sleep(1_500);
      const processes = Bun.spawnSync(["ps", "-eo", "args"]).stdout.toString();
      expect(processes).not.toContain(`count=${4 * 7907}`);
      child.stdin.end();
    }, 20_000);

    test(`${shell}: an existing file at the staging path is left untouched`, async () => {
      const path = join(root, `${shell}-taken-${randomUUID()}`);
      writeFileSync(path, "someone else's file");
      const child = Bun.spawn([shell, "-c", script(path, 12, 30)], {
        stdin: "pipe",
        stdout: "pipe",
      });
      child.stdin.write("abcdefghijkl");
      await child.stdin.flush();
      expect(await exitWithin(child, 10_000)).toBe(70);
      expect(await new Response(child.stdout).text()).toBe("");
      expect(readFileSync(path, "utf8")).toBe("someone else's file");
      child.stdin.end();
    });
  }
});
