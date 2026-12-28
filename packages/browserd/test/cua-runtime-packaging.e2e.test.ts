import { expect, test } from "bun:test";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stageCuaRuntime } from "../scripts/stage-cua-runtime";

/** GitHub's Windows runner can keep a finished executable open for a few
 * seconds (4 s seen). Wait for that, but fail if the folder stays in use.
 * Bun ignores rm's own maxRetries. */
async function removeFolder(folder: string) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      return await rm(folder, { recursive: true, force: true });
    } catch (error) {
      const inUse =
        process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EBUSY";
      if (!inUse || Date.now() >= deadline) throw error;
      await Bun.sleep(100);
    }
  }
}

// This can run headless. It does not grant permissions,
// capture the desktop, discover apps or deliver input.
test.skipIf(
  !["darwin", "linux", "win32"].includes(process.platform) ||
    process.env.OPENGENI_CUA_PACKAGING_E2E !== "1",
)(
  "compiled CUA loads only its adjacent release-contained assets",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "opengeni-cua-package-"));
    const windows = process.platform === "win32";
    const workerName = windows ? "cua-driver.exe" : "cua-driver";
    try {
      const staged = dirname(await stageCuaRuntime(process.arch));
      if (process.platform === "darwin") {
        const native = join(staged, "node_modules", `@trycua/cua-driver-darwin-${process.arch}`);
        for (const file of await readdir(native)) {
          if (!file.endsWith(".dylib") && !file.endsWith(".node")) continue;
          const child = Bun.spawn(["lipo", "-archs", join(native, file)], { stdout: "pipe" });
          const architectures = (await new Response(child.stdout).text()).trim();
          expect(await child.exited).toBe(0);
          expect(architectures).toBe(process.arch === "arm64" ? "arm64" : "x86_64");
        }
      }
      for (const directory of ["cua-sdk", "node_modules", workerName, "cua-source.json"])
        await cp(join(staged, directory), join(root, directory), { recursive: true });
      const binary = join(root, windows ? "probe.exe" : "probe");
      const run = async (args: string[]) => {
        const child = Bun.spawn(args, {
          cwd: root,
          stdout: "pipe",
          stderr: "pipe",
          // Development overrides must not bypass the immutable compiled assets.
          env: { ...process.env, OPENGENI_CUA_DRIVER_BINARY: join(staged, "cua-driver") },
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { stdout, stderr, exitCode };
      };
      const build = await run([
        process.execPath,
        "build",
        "--compile",
        join(import.meta.dir, "fixtures/cua/PackagedProbe.ts"),
        "--outfile",
        binary,
      ]);
      if (build.exitCode !== 0) throw new Error(build.stderr);
      if (process.platform === "darwin") {
        const signed = await run([
          "codesign",
          "--force",
          "--sign",
          "-",
          "--timestamp=none",
          binary,
        ]);
        if (signed.exitCode !== 0) throw new Error(signed.stderr);
      }
      const loaded = await run([binary]);
      if (loaded.exitCode !== 0) throw new Error(loaded.stderr);
      expect(JSON.parse(loaded.stdout)).toEqual({
        permissionsRead: true,
        cursorAvailable: true,
        workerStopped: true,
      });
      {
        await rm(join(root, workerName));
        const missingWorker = await run([binary]);
        expect(missingWorker.exitCode).not.toBe(0);
        expect(missingWorker.stderr).toContain("does not contain the CUA worker");
      }
      await rm(join(root, "cua-sdk"), { recursive: true });
      const absent = await run([binary]);
      expect(absent.exitCode).not.toBe(0);
      expect(absent.stderr).toContain("does not contain the experimental CUA SDK");
    } finally {
      await removeFolder(root);
    }
  },
  120_000,
);
