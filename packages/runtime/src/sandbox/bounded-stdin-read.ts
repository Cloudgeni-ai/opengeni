// Shell fragment that reads an exact number of stdin bytes into a file, bounded
// in time. Commands that receive a private payload over a provider's stdin
// channel use it, so a writer that stops or whose `writeStdin` fails never
// leaves a process in the sandbox waiting on stdin until the box stops.

/** Extra seconds a stdin read gets on top of its caller's own wait. */
export const BOUNDED_STDIN_READ_MARGIN_SECONDS = 60;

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
 * POSIX shell that reads exactly `length` bytes of stdin into `path`, a
 * staging file the caller names uniquely for this transfer.
 *
 * `path` is reserved exclusively first: if anything already exists there, the
 * shell exits `failureExitCode` without touching it, so a staging file can
 * never overwrite or delete another file. `dd` then runs in the background
 * with stdin handed to it explicitly (a
 * non-interactive shell would otherwise point it at /dev/null). A watchdog that
 * holds none of the command's pipes kills it after `readLimitSeconds`. If the
 * read is killed, fails or ends short, `path` is removed and the shell exits
 * `failureExitCode`. Statements are newline-separated, so the fragment can be
 * joined into a larger script with either `\n` or `; `.
 */
export function boundedStdinReadToFile(input: {
  path: string;
  length: number;
  readLimitSeconds: number;
  failureExitCode?: number;
}): string {
  const length = positiveSafeInteger(input.length, "stdin read length");
  const limit = positiveSafeInteger(input.readLimitSeconds, "stdin read limit");
  const failure = positiveSafeInteger(input.failureExitCode ?? 70, "stdin read exit code");
  const target = shellQuote(input.path);
  return [
    `( set -C; : > ${target} ) 2>/dev/null || exit ${failure}`,
    "exec 3<&0",
    `dd bs=1 count=${length} 2>/dev/null <&3 >|${target} & opengeni_stdin_reader=$!`,
    "exec 3<&-",
    `( opengeni_waited=0; while kill -0 "$opengeni_stdin_reader" 2>/dev/null; do if [ "$opengeni_waited" -ge ${limit} ]; then kill "$opengeni_stdin_reader" 2>/dev/null; exit 0; fi; sleep 1; opengeni_waited=$((opengeni_waited + 1)); done ) </dev/null >/dev/null 2>&1 &`,
    `if ! wait "$opengeni_stdin_reader"; then rm -f -- ${target}; exit ${failure}; fi`,
    `if [ "$(wc -c < ${target} | tr -d ' ')" != ${length} ]; then rm -f -- ${target}; exit ${failure}; fi`,
  ].join("\n");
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
