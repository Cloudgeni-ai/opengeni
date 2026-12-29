export const TURN_PROVIDER_YIELD_SLICE_MS = 250;

const TURN_DEFAULT_MODEL_WAIT_MS = 10_000;

/**
 * The ordinary window: a wait longer than this returns once output produced
 * during the call has gone quiet (CUT_POLLING_OUTPUT_QUIET_MS).
 */
const TURN_ORDINARY_MODEL_WAIT_MS = 30_000;

/**
 * Cut polling: honor the model's requested foreground wait up to this ceiling
 * instead of a 30-second cap.
 * Models request 60-300 s for builds and test suites; the silent 30-second cap
 * turned each such command into repeated empty `write_stdin` polls, each a
 * full-context model request. The wait still returns on exit and stays
 * cancellable between provider slices. The ceiling stays under the default
 * 5-minute Claude prompt-cache TTL (and typical OpenAI in-memory retention) so
 * the next request still reads the cached prefix instead of rewriting it.
 */
const CUT_POLLING_MAX_MODEL_WAIT_MS = 240_000;

/**
 * Finish floor: an `exec_command` without a TTY that the
 * model did not explicitly background waits at least this long for its exit,
 * however short a wait it asked for, and still returns the moment it exits.
 * Models often ask for a wait of a second or less and then poll the
 * background handle with `command_read`, each poll a full-context model
 * request, although most such commands (tests, builds, lint) finish within a
 * minute. Servers, watchers and deliberate parallel runs pass
 * `background: true` (or use a TTY) to get the requested short wait. A
 * floored command that printed and then went quiet returns only once the floor
 * has passed (CUT_POLLING_OUTPUT_QUIET_MS): test runners commonly print a
 * header and then stay silent for tens of seconds. Output that ends in an input
 * prompt still returns after a short silence, and a waiting Steer, Pause or
 * turn cancellation ends the wait at the next slice as before.
 */
export const COMMAND_FINISH_FLOOR_MS = 60_000;

/**
 * A long wait must not hold a dev server, watcher, tail or
 * REPL for minutes after it printed what the model needs. Once the ordinary
 * (30-second) window has passed, a command that produced output during this
 * call and then stayed quiet this long returns control. The 30-second floor
 * keeps the result identical to the default for every command the default
 * already returned inline: in DeepSWE runs, output-then-silence gaps of 5-30 s
 * are common in builds and tests, and a shorter floor would add model polls.
 */
export const CUT_POLLING_OUTPUT_QUIET_MS = 5_000;

/** Output that ends in an input prompt returns after this much silence. */
export const CUT_POLLING_PROMPT_QUIET_MS = 2_000;

export function cappedYield(value: unknown, cap: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? Math.min(value, cap)
    : cap;
}

function boundedModelWaitMs(value: unknown, max: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? Math.min(value, max)
    : TURN_DEFAULT_MODEL_WAIT_MS;
}

/** The model's requested foreground wait, capped at CUT_POLLING_MAX_MODEL_WAIT_MS. */
export function modelWaitMs(value: unknown): number {
  return boundedModelWaitMs(value, CUT_POLLING_MAX_MODEL_WAIT_MS);
}

/** The requested wait within the ordinary window. */
function ordinaryWaitMs(value: unknown): number {
  return boundedModelWaitMs(value, TURN_ORDINARY_MODEL_WAIT_MS);
}

// A title or link sequence ends at BEL or ESC \, so its text never contains ESC.
// oxlint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

const INPUT_PROMPT_TAIL = /(?:[?:>$#]|\[[yn]\/[yn]\]|\((?:y|yes)\/(?:n|no)\))[ \t]?$/i;

/**
 * True when the visible last line of command output looks like a prompt that
 * is waiting for input (a REPL `>>> `/`> `, a shell `$ `, `Password: `,
 * `Continue? [y/N] `): non-empty, not newline-terminated, short, and ending in a
 * prompt marker. Progress output (`.....`, `[ 45%]`) does not match.
 */
export function looksLikeInputPrompt(output: string): boolean {
  if (output.length === 0 || output.endsWith("\n")) return false;
  const lastLine = output.slice(output.lastIndexOf("\n") + 1);
  const visible = lastLine.slice(lastLine.lastIndexOf("\r") + 1).replace(ANSI_ESCAPE, "");
  return visible.trim().length > 0 && visible.length <= 200 && INPUT_PROMPT_TAIL.test(visible);
}

/** Model-facing foreground wait for one exec/read call. */
export function foregroundWait(
  value: unknown,
  options: { finishFloor?: boolean } = {},
): { waitMs: number; quietReturnAfterMs: number } {
  if (options.finishFloor === true) {
    const requested = modelWaitMs(value);
    const waitMs = Math.max(requested, COMMAND_FINISH_FLOOR_MS);
    // A wait the model itself asked to make longer than the ordinary window
    // keeps its ordinary quiet return; only a raised short wait delays it to
    // the floor.
    return requested > TURN_ORDINARY_MODEL_WAIT_MS
      ? { waitMs, quietReturnAfterMs: ordinaryWaitMs(value) }
      : { waitMs, quietReturnAfterMs: COMMAND_FINISH_FLOOR_MS };
  }
  return { waitMs: modelWaitMs(value), quietReturnAfterMs: ordinaryWaitMs(value) };
}

/**
 * The model-facing wait of one `exec_command` call. A command without a TTY
 * that is not explicitly backgrounded waits at least COMMAND_FINISH_FLOOR_MS;
 * `tty: true` and `background: true` keep the requested wait.
 */
export function execCommandForegroundWait(args: {
  yield_time_ms?: unknown;
  tty?: unknown;
  background?: unknown;
}): { waitMs: number; quietReturnAfterMs: number } {
  return foregroundWait(args.yield_time_ms, {
    finishFloor: args.tty === false && args.background !== true,
  });
}
