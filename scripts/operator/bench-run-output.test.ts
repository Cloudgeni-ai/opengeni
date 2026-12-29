import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { latestRun, runThenWrite, writeRunFiles } from "./bench-run-output";

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "bench-run-output-test-"));
  directories.push(directory);
  return directory;
}

describe("run output", () => {
  test("latest names both files of one finished run", async () => {
    const out = scratch();
    const first = await writeRunFiles(
      out,
      [
        ["results.json", "first results"],
        ["summary.md", "first summary"],
      ],
      true,
    );
    expect(await latestRun(out)).toBe(first);
    const second = await writeRunFiles(
      out,
      [
        ["results.json", "second results"],
        ["summary.md", "second summary"],
      ],
      true,
    );
    expect(second).not.toBe(first);
    const latest = (await latestRun(out))!;
    expect(readFileSync(join(latest, "results.json"), "utf8")).toBe("second results");
    expect(readFileSync(join(latest, "summary.md"), "utf8")).toBe("second summary");
    expect(readFileSync(join(first, "results.json"), "utf8")).toBe("first results");
  });

  test("a failed second file leaves latest on the previous run's pair", async () => {
    const out = scratch();
    const saved = await writeRunFiles(
      out,
      [
        ["results.json", "saved results"],
        ["summary.md", "saved summary"],
      ],
      true,
    );
    // The second file cannot be written: its directory does not exist.
    await expect(
      writeRunFiles(
        out,
        [
          ["results.json", "new results"],
          ["missing/summary.md", "new summary"],
        ],
        true,
      ),
    ).rejects.toThrow();
    expect(await latestRun(out)).toBe(saved);
    expect(readFileSync(join(saved, "results.json"), "utf8")).toBe("saved results");
    expect(readFileSync(join(saved, "summary.md"), "utf8")).toBe("saved summary");
  });

  test("an unpublished run leaves latest alone", async () => {
    const out = scratch();
    const saved = await writeRunFiles(out, [["results.json", "saved"]], true);
    const partial = await writeRunFiles(out, [["results.json", "partial"]], false);
    expect(await latestRun(out)).toBe(saved);
    expect(readFileSync(join(partial, "results.json"), "utf8")).toBe("partial");
    expect(readdirSync(join(out, "runs"))).toHaveLength(2);
  });
});

describe("a run and its results write", () => {
  const tierFailed = new Error("tier 2 failed");
  const notADirectory = new Error("ENOTDIR: not a directory");

  test("when both fail, both errors are reported, the run's first", async () => {
    const thrown = await runThenWrite(
      async () => {
        throw tierFailed;
      },
      async () => {
        throw notADirectory;
      },
    ).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([tierFailed, notADirectory]);
    expect((thrown as AggregateError).message).toContain("tier 2 failed");
    expect((thrown as AggregateError).message).toContain("ENOTDIR");
  });

  test("a failed run alone is reported as itself, after its partial write", async () => {
    const written: boolean[] = [];
    const thrown = await runThenWrite(
      async () => {
        throw tierFailed;
      },
      async (finished) => {
        written.push(finished);
      },
    ).catch((error: unknown) => error);
    expect(thrown).toBe(tierFailed);
    expect(written).toEqual([false]);
  });

  test("a failed write alone is reported as itself", async () => {
    const written: boolean[] = [];
    const thrown = await runThenWrite(
      async () => undefined,
      async (finished) => {
        written.push(finished);
        throw notADirectory;
      },
    ).catch((error: unknown) => error);
    expect(thrown).toBe(notADirectory);
    expect(written).toEqual([true]);
  });
});
