import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

// A command may print any amount, and its worker serves other turns too. Only
// the shown part of the output is held, so the memory a command takes must not
// follow what it prints. Holding all of it took about seven times its size.
const OUTPUT_BYTES = 256 * 1024 * 1024;
const MAX_PEAK_GROWTH_BYTES = 400 * 1024 * 1024;

const fixture = fileURLToPath(new URL("./fixtures/command-output-memory.ts", import.meta.url));

test.skipIf(process.platform !== "linux")(
  "a command that prints 256 MiB takes a bounded amount of memory and reports its exact size",
  async () => {
    const child = Bun.spawn([process.execPath, fixture, String(OUTPUT_BYTES)], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    const report = JSON.parse(stdout) as { peakGrowthBytes: number; text: string };
    expect(report.text).toContain(`Original token count: ${OUTPUT_BYTES / 4}`);
    expect(report.text.length).toBeLessThan(25_000);
    expect(report.peakGrowthBytes).toBeLessThan(MAX_PEAK_GROWTH_BYTES);
  },
  60_000,
);
