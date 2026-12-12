// Shell fragment that reads an exact number of stdin bytes into a file, bounded
// in time. Commands that receive a private payload over a provider's stdin
// channel use it, so a writer that stops or whose `writeStdin` fails never
// leaves a process in the sandbox waiting on stdin until the box stops.

/** Extra seconds a stdin read gets on top of its caller's own wait. */
export const BOUNDED_STDIN_READ_MARGIN_SECONDS = 60;

/**
 * A fresh staging directory for one transfer to `targetPath`: a short random
 * name in the target's own directory. The name never includes the target's
 * basename, so a target whose name is near the filesystem's component limit
 * still stages.
 */
export function stdinStagingDirectory(targetPath: string): string {
  const slash = targetPath.lastIndexOf("/");
  const name = `.opengeni-stdin-${crypto.randomUUID()}`;
  if (slash < 0) return name;
  return `${targetPath.slice(0, slash)}/${name}`;
}

/** Read limit for a payload the caller delivers with its first stdin write:
 * the caller's wait plus a margin, plus one second per 64 KiB so a large
 * payload copied byte by byte still finishes. */
export function boundedStdinReadLimitSeconds(input: {
  callerWaitMs: number;
  length: number;
}): number {
  return (
    Math.ceil(Math.max(0, input.callerWaitMs) / 1_000) +
    BOUNDED_STDIN_READ_MARGIN_SECONDS +
    Math.ceil(Math.max(0, input.length) / 65_536)
  );
}

/**
 * POSIX shell that reads exactly `length` bytes of stdin into a staging file
 * inside `directory`, a fresh path the caller names uniquely for this transfer.
 * Returns the script and the staging file's path; the caller removes the whole
 * directory with `rm -rf` when it is done (the script already removes it when
 * the read fails).
 *
 * `directory` is created with `mkdir`, which fails on any existing entry
 * (file, symlink, FIFO, device or directory), so the transfer only ever writes
 * into, and removes, a directory it created itself. `dd` then runs in the
 * background with stdin handed to it explicitly (a non-interactive shell would
 * otherwise point it at /dev/null). A watchdog that holds none of the command's
 * pipes kills it after `readLimitSeconds`. If the read is killed, fails or ends
 * short, the directory is removed and the shell exits `failureExitCode`. An
 * empty payload creates an empty staging file without reading. Statements are
 * newline-separated, so the fragment can be joined into a larger script with
 * either `\n` or `; `.
 */
export function boundedStdinReadToFile(input: {
  directory: string;
  length: number;
  readLimitSeconds: number;
  failureExitCode?: number;
}): { script: string; file: string } {
  const length = nonNegativeSafeInteger(input.length, "stdin read length");
  const limit = positiveSafeInteger(input.readLimitSeconds, "stdin read limit");
  const failure = positiveSafeInteger(input.failureExitCode ?? 70, "stdin read exit code");
  const directory = input.directory.replace(/\/+$/u, "");
  if (directory === "") throw new RangeError("stdin read directory is invalid");
  const file = `${directory}/payload`;
  const dir = shellQuote(directory);
  const target = shellQuote(file);
  const reserve = `mkdir -m 0700 -- ${dir} 2>/dev/null || exit ${failure}`;
  if (length === 0) {
    return {
      script: [reserve, `: > ${target} || { rm -rf -- ${dir}; exit ${failure}; }`].join("\n"),
      file,
    };
  }
  return {
    script: [
      reserve,
      "exec 3<&0",
      `dd bs=1 count=${length} 2>/dev/null <&3 > ${target} & opengeni_stdin_reader=$!`,
      "exec 3<&-",
      `( opengeni_waited=0; while kill -0 "$opengeni_stdin_reader" 2>/dev/null; do if [ "$opengeni_waited" -ge ${limit} ]; then kill "$opengeni_stdin_reader" 2>/dev/null; exit 0; fi; sleep 1; opengeni_waited=$((opengeni_waited + 1)); done ) </dev/null >/dev/null 2>&1 &`,
      `if ! wait "$opengeni_stdin_reader"; then rm -rf -- ${dir}; exit ${failure}; fi`,
      `if [ "$(wc -c < ${target} | tr -d ' ')" != ${length} ]; then rm -rf -- ${dir}; exit ${failure}; fi`,
    ].join("\n"),
    file,
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function positiveSafeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} is invalid`);
  }
  return value;
}

function nonNegativeSafeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} is invalid`);
  }
  return value;
}
