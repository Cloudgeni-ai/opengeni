// Proves every bundled command in an assembled API runtime loads on the shipped
// base. The image build runs it (docker/opengeni.Dockerfile) against /app.
//
// Importing a command never runs it (finalizeCommandEntry requires an
// `if (import.meta.main)` guard), so the imports happen in a child process that
// reports how many commands it loaded once it reaches the end. The check passes
// only on that report: a module that exits during import can't end it early.
//
// Runs on the bare image, so it may import only Bun and node built-ins.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const COMMAND_ENTRIES_MANIFEST = "command-entries.json";
const LOADED_MARKER = "opengeni-commands-loaded";
const IMPORT_EACH = "--import-each";
// Only ends a hang: main builds the arm64 image under emulation, where loading
// the API-graph bundles is many times slower than the few seconds on amd64.
const DEFAULT_TIMEOUT_MS = 15 * 60_000;

type CommandEntry = { command: string; path: string };

function readEntries(runtimeRoot: string): CommandEntry[] {
  const entries: unknown = JSON.parse(
    readFileSync(join(runtimeRoot, COMMAND_ENTRIES_MANIFEST), "utf8"),
  );
  if (!Array.isArray(entries)) throw new Error(`${COMMAND_ENTRIES_MANIFEST} is not a list`);
  return entries as CommandEntry[];
}

async function importEach(runtimeRoot: string): Promise<void> {
  let loaded = 0;
  for (const { command, path } of readEntries(runtimeRoot)) {
    try {
      await import(resolve(runtimeRoot, path));
    } catch (error) {
      console.error(`${command} does not load: ${error}`);
      process.exit(1);
    }
    loaded += 1;
  }
  process.stdout.write(`\n${LOADED_MARKER} ${loaded}\n`);
  process.exit(0);
}

/** Returns why the runtime's commands don't all load, or null when they do. */
export function checkImageCommands(
  runtimeRoot: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): string | null {
  const entries = readEntries(runtimeRoot);
  if (entries.length === 0) return `${COMMAND_ENTRIES_MANIFEST} lists no commands`;
  const child = Bun.spawnSync(
    [process.execPath, "--no-env-file", import.meta.path, IMPORT_EACH, runtimeRoot],
    { cwd: runtimeRoot, stdout: "pipe", stderr: "inherit", timeout: timeoutMs },
  );
  const output = child.stdout.toString();
  if (child.exitedDueToTimeout) {
    return `a command did not finish loading within ${timeoutMs / 1000}s`;
  }
  if (child.exitCode !== 0) return `a command failed to load (exit ${child.exitCode})`;
  const report = output.trimEnd().split("\n").at(-1) ?? "";
  if (report !== `${LOADED_MARKER} ${entries.length}`) {
    return `the check ended before loading all ${entries.length} commands: a command exits when imported`;
  }
  return null;
}

if (import.meta.main) {
  const [first, second] = process.argv.slice(2);
  if (first === IMPORT_EACH && second) {
    await importEach(second);
  } else {
    const failure = checkImageCommands(resolve(first ?? "."));
    if (failure) {
      console.error(failure);
      process.exit(1);
    }
    console.log("every bundled command loads");
  }
}
