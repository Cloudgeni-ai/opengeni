import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IsolatedProcessStoppedError, runIsolatedProcess } from "../src/isolated-process";

const MIB = 1024 * 1024;
const limits = { milliseconds: 30_000, resultBytes: MIB };
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const onLinux = test.skipIf(process.platform !== "linux");

/** Starts a process that outlives its starter, then reports both ids to `args.file`. */
const WITH_DESCENDANT = `
import { spawn } from "node:child_process";
import { writeFileSync, renameSync } from "node:fs";
export default async ({ args }) => {
  const child = spawn("sleep", ["300"], { stdio: "ignore" });
  writeFileSync(args.file + ".part", JSON.stringify([process.pid, child.pid]));
  renameSync(args.file + ".part", args.file);
  await new Promise((resolve) => setTimeout(resolve, 300_000));
};
`;

async function until<T>(read: () => Promise<T | null>): Promise<T> {
  const end = Date.now() + 15_000;
  for (;;) {
    const value = await read().catch(() => null);
    if (value !== null) return value;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const processIds = (file: string) =>
  until(async () => JSON.parse(await readFile(file, "utf8")) as number[]);

/** Gone, or a zombie its new parent hasn't collected yet. */
const gone = (pid: number) =>
  until(async () => {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => null);
    return stat === null || stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z") ? true : null;
  });

/**
 * As a released process runs. CI's `bun test --no-orphans` hands its setting
 * down in the environment. With it, Bun has the kernel end a direct child the
 * moment its parent dies, before that child can end what it started itself.
 */
const parentEnvironment = (scratch: string) => ({
  ...process.env,
  BUN_FEATURE_FLAG_NO_ORPHANS: undefined,
  TMPDIR: scratch,
});

async function inScratch<T>(work: (scratch: string) => Promise<T>): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), "isolated-test-"));
  try {
    return await work(scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

describe("isolated process", () => {
  test("returns what the script writes and removes its private directory", async () => {
    process.env.ISOLATED_TEST_SECRET = "not inherited";
    try {
      const result = JSON.parse(
        text(
          await runIsolatedProcess({
            script: `
              import { readFileSync } from "node:fs";
              export default ({ args, write }) => write(JSON.stringify({
                args,
                file: readFileSync("input", "utf8"),
                directory: process.cwd(),
                temporary: process.env.TMPDIR,
                added: process.env.ADDED,
                secret: process.env.ISOLATED_TEST_SECRET ?? null,
              }));
            `,
            args: { a: 1 },
            files: { input: new TextEncoder().encode("héllo") },
            env: { ADDED: "yes" },
            limits,
          }),
        ),
      );
      expect(result).toMatchObject({ args: { a: 1 }, file: "héllo", added: "yes", secret: null });
      expect(result.temporary.startsWith(result.directory)).toBe(true);
      expect(await readdir(await realpath(tmpdir()))).not.toContain(
        result.directory.split("/").pop(),
      );
    } finally {
      delete process.env.ISOLATED_TEST_SECRET;
    }
  });

  test("passes on the script's error and reports a crash", async () => {
    await expect(
      runIsolatedProcess({
        script: `export default () => { throw new Error("PDF error: password required"); };`,
        limits,
      }),
    ).rejects.toThrow("PDF error: password required");
    await expect(
      runIsolatedProcess({
        script: `export default () => process.kill(process.pid, "SIGKILL");`,
        limits,
      }),
    ).rejects.toBeInstanceOf(IsolatedProcessStoppedError);
  });

  test("ends work that writes too much or takes too much disk", async () => {
    await expect(
      runIsolatedProcess({
        script: `export default ({ write }) => { for (;;) write("x".repeat(100_000)); };`,
        limits,
      }),
    ).rejects.toMatchObject({ limit: "result" });
    await expect(
      runIsolatedProcess({
        script: `
          import { writeFileSync } from "node:fs";
          export default async () => {
            writeFileSync("tmp/large", new Uint8Array(${4 * MIB}));
            await new Promise((resolve) => setTimeout(resolve, 300_000));
          };
        `,
        limits: { ...limits, directoryBytes: MIB },
      }),
    ).rejects.toMatchObject({ limit: "disk" });
  }, 40_000);

  onLinux(
    "ends work that takes too much memory, counting what it started",
    async () => {
      await expect(
        runIsolatedProcess({
          script: `
          import { spawn } from "node:child_process";
          export default async () => {
            spawn(process.execPath, ["-e",
              "globalThis.kept = new Uint8Array(${300 * MIB}).fill(1); setTimeout(() => {}, 300000)"],
              { stdio: "ignore" });
            await new Promise((resolve) => setTimeout(resolve, 300_000));
          };
        `,
          limits: { ...limits, memoryBytes: 250 * MIB },
        }),
      ).rejects.toMatchObject({ limit: "memory" });
    },
    40_000,
  );

  onLinux(
    "the time limit ends every process it started",
    async () => {
      await inScratch(async (scratch) => {
        const file = join(scratch, "ids");
        await expect(
          runIsolatedProcess({
            script: WITH_DESCENDANT,
            args: { file },
            limits: { ...limits, milliseconds: 3_000 },
          }),
        ).rejects.toMatchObject({ limit: "time" });
        for (const pid of await processIds(file)) await gone(pid);
      });
    },
    40_000,
  );

  onLinux(
    "a cancelled run ends every process and rejects with the reason",
    async () => {
      await inScratch(async (scratch) => {
        const file = join(scratch, "ids");
        const stop = new AbortController();
        const run = runIsolatedProcess({
          script: WITH_DESCENDANT,
          args: { file },
          limits,
          signal: stop.signal,
        });
        const outcome = run.then(
          () => null,
          (error: unknown) => error,
        );
        const ids = await processIds(file);
        stop.abort(new Error("cancelled"));
        expect(await outcome).toMatchObject({ message: "cancelled" });
        for (const pid of ids) await gone(pid);
      });
    },
    40_000,
  );

  onLinux(
    "every process ends when the process that started the run is killed",
    async () => {
      await inScratch(async (scratch) => {
        const file = join(scratch, "ids");
        const parent = spawn(
          process.execPath,
          [
            "-e",
            `const { runIsolatedProcess } = await import(${JSON.stringify(
              new URL("../src/isolated-process.ts", import.meta.url).href,
            )});
          await runIsolatedProcess(${JSON.stringify({ script: WITH_DESCENDANT, args: { file }, limits })});`,
          ],
          { stdio: "ignore", env: parentEnvironment(scratch) },
        );
        const ids = await processIds(file);
        parent.kill("SIGKILL");
        for (const pid of ids) await gone(pid);
      });
    },
    40_000,
  );

  onLinux(
    "work that keeps its process busy also ends with the process that started it",
    async () => {
      await inScratch(async (scratch) => {
        const file = join(scratch, "ids");
        const script = WITH_DESCENDANT.replace(/await new Promise.*;/u, "for (;;);");
        expect(script).toContain("for (;;);");
        const parent = spawn(
          process.execPath,
          [
            "-e",
            `const { runIsolatedProcess } = await import(${JSON.stringify(
              new URL("../src/isolated-process.ts", import.meta.url).href,
            )});
          await runIsolatedProcess(${JSON.stringify({ script, args: { file }, limits })});`,
          ],
          { stdio: "ignore", env: parentEnvironment(scratch) },
        );
        const ids = await processIds(file);
        parent.kill("SIGKILL");
        for (const pid of ids) await gone(pid);
      });
    },
    40_000,
  );

  const node = Bun.which("node");
  test.skipIf(!node)(
    "a Node host gets the result, the error and the crash of work that takes a while",
    async () => {
      await inScratch(async (scratch) => {
        const built = await Bun.build({
          entrypoints: [new URL("../src/isolated-process.ts", import.meta.url).pathname],
          target: "node",
          outdir: scratch,
          naming: "isolated-process.mjs",
        });
        expect(built.success).toBe(true);
        const main = join(scratch, "main.mjs");
        const after = (work: string) =>
          `export default async ({ write }) => {
            await new Promise((resolve) => setTimeout(resolve, 500));
            ${work}
          };`;
        await writeFile(
          main,
          `import { runIsolatedProcess } from "./isolated-process.mjs";
          const outcomes = await Promise.all(${JSON.stringify([
            after(`write("done");`),
            after(`throw new Error("refused");`),
            after(`setTimeout(() => { throw new Error("crash"); }); await new Promise(() => {});`),
          ])}.map((script) =>
            runIsolatedProcess({ script, limits: ${JSON.stringify({ ...limits, milliseconds: 5_000 })} }).then(
              (bytes) => new TextDecoder().decode(bytes),
              (error) => error.name + ": " + error.message,
            ),
          ));
          process.stdout.write(JSON.stringify(outcomes));`,
        );
        const run = Bun.spawn([node!, main], { env: parentEnvironment(scratch) });
        expect(JSON.parse(await new Response(run.stdout).text())).toEqual([
          "done",
          "Error: refused",
          "IsolatedProcessStoppedError: The isolated process stopped unexpectedly",
        ]);
      });
    },
    40_000,
  );
});
