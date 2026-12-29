import { lastErrorLine } from "../agent-cli";
import type { RunResult } from "./command";
import { ThisComputerError } from "./contract";

/** A request that never got an answer: fetch's TypeError, or the SDK's transport failure. */
function transportFailure(caught: unknown): boolean {
  if (caught instanceof TypeError) return true;
  if (typeof caught !== "object" || caught === null) return false;
  const { status, code } = caught as { status?: unknown; code?: unknown };
  return status === 0 || code === "network_error";
}

export function serverFailure(caught: unknown, failure: string): ThisComputerError {
  if (caught instanceof ThisComputerError) return caught;
  if (transportFailure(caught)) {
    return new ThisComputerError("offline", `${failure}: the server couldn't be reached.`, {
      cause: caught,
    });
  }
  if (
    typeof caught === "object" &&
    caught !== null &&
    (caught as { status?: unknown }).status === 401
  ) {
    return new ThisComputerError("signed_out", `${failure}: sign in again, then try again.`, {
      cause: caught,
    });
  }
  return new ThisComputerError("connect_failed", `${failure}: ${errorText(caught)}`, {
    cause: caught,
  });
}

/** A network failure as fetch implementations report it, not a server's answer. */
const NETWORK_FAILURE =
  /fetch failed|failed to fetch|networkerror|net::err_|econnrefused|econnreset|enotfound|etimedout|eai_again/iu;

/**
 * Why the server's list of machines couldn't be read: no network, the
 * account needs to sign in again, or the server answered with an error. A
 * server that answered is never reported as unreachable.
 */
export function machineReadFailure(caught: unknown): ThisComputerError {
  if (caught instanceof ThisComputerError) return caught;
  if (transportFailure(caught)) {
    return new ThisComputerError(
      "offline",
      "Couldn't reach the server to check this computer's connection. Check your connection and try again.",
      { cause: caught },
    );
  }
  const status =
    typeof caught === "object" && caught !== null && "status" in caught
      ? (caught as { status: unknown }).status
      : undefined;
  if (typeof status === "number") {
    if (status === 401) {
      return new ThisComputerError(
        "signed_out",
        "Sign in again to check this computer's connection.",
        { cause: caught },
      );
    }
    return new ThisComputerError(
      "unknown",
      `Couldn't check this computer's connection: ${errorText(caught)}`,
      { cause: caught },
    );
  }
  if (caught instanceof TypeError || NETWORK_FAILURE.test(errorText(caught))) {
    return new ThisComputerError(
      "offline",
      "Couldn't reach the server to check this computer's connection. Check your connection and try again.",
      { cause: caught },
    );
  }
  return new ThisComputerError(
    "unknown",
    `Couldn't check this computer's connection: ${errorText(caught)}`,
    { cause: caught },
  );
}

export function errorText(caught: unknown): string {
  if (caught instanceof Error) return caught.message;
  const message =
    typeof caught === "object" && caught !== null
      ? (caught as { message?: unknown }).message
      : null;
  return typeof message === "string" ? message : String(caught);
}

/** A plain sentence for a failed agent command: what failed, then why. */
export function failureMessage(failure: string, result: RunResult): string {
  if (result.timedOut) return `${failure}: it took too long. Check your connection and try again.`;
  const detail = lastErrorLine(result.output);
  return detail ? `${failure}: ${detail}` : `${failure}.`;
}
