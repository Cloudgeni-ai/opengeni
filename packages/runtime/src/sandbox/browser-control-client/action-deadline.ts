import { BrowserControlActionDeadlineError, BrowserControlTransportError } from "./errors";

/** Every transport bounds a request by its timeoutMs and then fails with a
 * transport error (curl max-time, the fetch abort, the runner's own deadline
 * or its reply timer). A transport failure that arrives once the deadline has
 * elapsed is that deadline; an earlier one remains an ordinary transport fault. */
const ACTION_DEADLINE_DETECTION_SLACK_MS = 1_000;

/** Connected Machine runners released before the 20-minute request maximum
 * clamp every request to 15 minutes, so on them a longer deadline ends there. */
const LEGACY_RUNNER_REQUEST_MAX_MS = 15 * 60_000;

/** The deadline a transport failure after `elapsedMs` proves was reached, if any. */
function reachedActionDeadline(deadlineMs: number, elapsedMs: number): number | null {
  if (elapsedMs >= deadlineMs - ACTION_DEADLINE_DETECTION_SLACK_MS) return deadlineMs;
  if (
    deadlineMs > LEGACY_RUNNER_REQUEST_MAX_MS &&
    elapsedMs >= LEGACY_RUNNER_REQUEST_MAX_MS - ACTION_DEADLINE_DETECTION_SLACK_MS
  )
    return LEGACY_RUNNER_REQUEST_MAX_MS;
  return null;
}

export async function withActionDeadline<T>(
  surface: "browser" | "computer",
  deadlineMs: number,
  request: (timeoutMs: number) => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  try {
    return await request(deadlineMs);
  } catch (error) {
    const reached =
      error instanceof BrowserControlTransportError
        ? reachedActionDeadline(deadlineMs, Date.now() - startedAt)
        : null;
    if (reached !== null) {
      throw new BrowserControlActionDeadlineError(surface, reached, { cause: error });
    }
    throw error;
  }
}
