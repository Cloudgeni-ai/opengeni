/**
 * Where a benchmark run's result files go. Each run writes into a new
 * directory of its own, `<out>/runs/<time>-<pid>-<random>/`. A finished run then
 * points `<out>/latest` at that directory, replacing the link by rename, which
 * is atomic. `latest` therefore always names a complete set of files from one
 * run: a failure or a crash at any step leaves it pointing at the previous
 * run, and the files of the new run stay where they were written.
 */
import { mkdir, readlink, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type RunFiles = readonly (readonly [name: string, content: string])[];

/**
 * Writes `files` into a new run directory under `out` and returns it. When
 * `publish` is true and every file was written, `<out>/latest` then points at it.
 */
export async function writeRunFiles(
  out: string,
  files: RunFiles,
  publish: boolean,
): Promise<string> {
  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const directory = join(out, "runs", id);
  await mkdir(join(out, "runs"), { recursive: true });
  // Not recursive: a directory that already exists is another run's.
  await mkdir(directory);
  for (const [name, content] of files) await writeFile(join(directory, name), content);
  if (publish) {
    const link = join(out, `latest.${id}.tmp`);
    await symlink(join("runs", id), link);
    await rename(link, join(out, "latest"));
  }
  return directory;
}

/**
 * Runs `run`, then `write(finished)` whether or not it failed. A failure of
 * one is thrown as it is. When both fail, an AggregateError carries both,
 * the run's first, and its message names both, so neither hides the other.
 */
export async function runThenWrite(
  run: () => Promise<void>,
  write: (finished: boolean) => Promise<void>,
): Promise<void> {
  let runFailed = false;
  let runError: unknown;
  try {
    await run();
  } catch (error) {
    runFailed = true;
    runError = error;
  }
  let writeFailed = false;
  let writeError: unknown;
  try {
    await write(!runFailed);
  } catch (error) {
    writeFailed = true;
    writeError = error;
  }
  if (runFailed && writeFailed)
    throw new AggregateError(
      [runError, writeError],
      `the run failed (${String(runError)}), and writing its results also failed (${String(writeError)})`,
    );
  if (runFailed) throw runError;
  if (writeFailed) throw writeError;
}

/** The run directory `<out>/latest` points at, or null. */
export async function latestRun(out: string): Promise<string | null> {
  try {
    return join(out, await readlink(join(out, "latest")));
  } catch {
    return null;
  }
}
