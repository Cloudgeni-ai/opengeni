import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  LIGHTPANDA_BINARY_SHA256,
  LIGHTPANDA_VERSION,
  LightpandaRunner,
  lazyPinnedLightpandaBinary,
  resolvePinnedLightpandaBinary,
  type ResolvedLightpandaBinary,
} from "../src";

describe("Lightpanda native lifecycle", () => {
  test("verifies the binary on first use and does not remember a failed check", async () => {
    const directory = await mkdtemp("/tmp/ogb-lightpanda-lazy-");
    const binary = join(directory, "lightpanda");
    try {
      // Creating the resolver reads nothing, so a missing binary costs startup nothing.
      const resolveBinary = lazyPinnedLightpandaBinary({ binaryPath: binary });
      await expect(resolveBinary()).rejects.toThrow("ENOENT");
      await writeFile(binary, "not the pinned executable", { mode: 0o755 });
      await expect(resolveBinary()).rejects.toThrow("digest mismatch");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("rejects unpinned and indirect native executables", async () => {
    const directory = await mkdtemp("/tmp/ogb-lightpanda-binary-");
    const binary = join(directory, "lightpanda");
    const link = join(directory, "lightpanda-link");
    try {
      await writeFile(binary, "not the pinned executable", { mode: 0o755 });
      await symlink(binary, link);
      await expect(resolvePinnedLightpandaBinary({ binaryPath: binary })).rejects.toThrow(
        "digest mismatch",
      );
      await expect(resolvePinnedLightpandaBinary({ binaryPath: link })).rejects.toThrow(
        "exact regular file",
      );
      await expect(
        resolvePinnedLightpandaBinary({
          binaryPath: binary,
          platform: "win32",
          architecture: "arm64",
        }),
      ).rejects.toThrow("does not publish a binary");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("starts once, reuses its private endpoint, and terminates the exact child", async () => {
    const directory = await mkdtemp("/tmp/ogb-lightpanda-runner-");
    const binaryPath = join(directory, "fixture-lightpanda");
    const startsPath = join(directory, "starts");
    const script = `#!${process.execPath}\nimport { appendFile } from 'node:fs/promises';\nawait appendFile(${JSON.stringify(startsPath)}, 'start\\n');\nawait Bun.sleep(80);\nprocess.stderr.write('$msg="server running" address=127.0.0.1:43210\\n');\nawait new Promise((resolve) => process.once('SIGTERM', resolve));\n`;
    await writeFile(binaryPath, script, { mode: 0o700 });
    await chmod(binaryPath, 0o700);
    const binary: ResolvedLightpandaBinary = {
      path: binaryPath,
      name:
        process.platform === "darwin"
          ? process.arch === "arm64"
            ? "lightpanda-aarch64-macos"
            : "lightpanda-x86_64-macos"
          : process.arch === "arm64"
            ? "lightpanda-aarch64-linux"
            : "lightpanda-x86_64-linux",
      version: LIGHTPANDA_VERSION,
      sha256:
        LIGHTPANDA_BINARY_SHA256[
          process.platform === "darwin"
            ? process.arch === "arm64"
              ? "lightpanda-aarch64-macos"
              : "lightpanda-x86_64-macos"
            : process.arch === "arm64"
              ? "lightpanda-aarch64-linux"
              : "lightpanda-x86_64-linux"
        ],
    };
    const runner = await LightpandaRunner.create({
      binary,
      sessionDirectory: join(directory, "session"),
    });
    try {
      const abort = new AbortController();
      const abandoned = runner.run<{ cdpUrl: string }>(["get", "cdp-url"], {
        signal: abort.signal,
      });
      abort.abort();
      await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
      expect(await runner.run<{ cdpUrl: string }>(["get", "cdp-url"])).toEqual({
        cdpUrl: "ws://127.0.0.1:43210/",
      });
      expect(await runner.run<{ cdpUrl: string }>(["get", "cdp-url"])).toEqual({
        cdpUrl: "ws://127.0.0.1:43210/",
      });
      expect(await readFile(startsPath, "utf8")).toBe("start\n");
    } finally {
      await runner.terminate();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("a server whose start terminate() overtakes is never left running", async () => {
    const directory = await mkdtemp("/tmp/ogb-lightpanda-overtaken-");
    const binaryPath = join(directory, "fixture-lightpanda");
    const pidPath = join(directory, "pid");
    await writeFile(
      binaryPath,
      `#!${process.execPath}\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidPath)}, String(process.pid));\nprocess.stderr.write('$msg="server running" address=127.0.0.1:43212\\n');\nawait Bun.sleep(60_000);\n`,
      { mode: 0o700 },
    );
    const runner = await LightpandaRunner.create({
      binary: { ...fixtureBinary(), path: binaryPath },
      sessionDirectory: join(directory, "session"),
    });
    try {
      const pending = runner.run(["get", "cdp-url"]);
      await runner.terminate();
      await expect(pending).rejects.toThrow();
      await Bun.sleep(500);
      const pid = Number(await readFile(pidPath, "utf8").catch(() => "0"));
      if (pid > 0) expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      await runner.terminate();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
    "a server whose controller stops renewing its lease is stopped by its guard",
    async () => {
      const directory = await mkdtemp("/tmp/ogb-lightpanda-orphan-");
      const binaryPath = join(directory, "fixture-lightpanda");
      const pidPath = join(directory, "pid");
      await writeFile(
        binaryPath,
        `#!${process.execPath}\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidPath)}, String(process.pid));\nprocess.stderr.write('$msg="server running" address=127.0.0.1:43211\\n');\nawait Bun.sleep(60_000);\n`,
        { mode: 0o700 },
      );
      const previousTiming = process.env.OPENGENI_BROWSERD_TEST_LEASE_TIMING;
      // A one-second lease the controller does not renew in time, as if it died.
      process.env.OPENGENI_BROWSERD_TEST_LEASE_TIMING = "1000,600000,100,3";
      const runner = await LightpandaRunner.create({
        binary: { ...fixtureBinary(), path: binaryPath },
        sessionDirectory: join(directory, "session"),
      });
      try {
        await runner.run(["get", "cdp-url"]);
        const pid = Number(await readFile(pidPath, "utf8"));
        const alive = () => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        };
        expect(alive()).toBe(true);
        const deadline = Date.now() + 10_000;
        while (alive() && Date.now() < deadline) await Bun.sleep(100);
        expect(alive()).toBe(false);
      } finally {
        if (previousTiming === undefined) delete process.env.OPENGENI_BROWSERD_TEST_LEASE_TIMING;
        else process.env.OPENGENI_BROWSERD_TEST_LEASE_TIMING = previousTiming;
        await runner.terminate();
        await rm(directory, { recursive: true, force: true });
      }
    },
    20_000,
  );
});

function fixtureBinary(): ResolvedLightpandaBinary {
  const name =
    process.platform === "darwin"
      ? process.arch === "arm64"
        ? "lightpanda-aarch64-macos"
        : "lightpanda-x86_64-macos"
      : process.arch === "arm64"
        ? "lightpanda-aarch64-linux"
        : "lightpanda-x86_64-linux";
  return { path: "", name, version: LIGHTPANDA_VERSION, sha256: LIGHTPANDA_BINARY_SHA256[name] };
}
