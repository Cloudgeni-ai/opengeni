/**
 * GitHub's REST API answers some reads with a 5xx now and then, most often the
 * jobs of a long main CI run with several attempts. A read is safe to repeat,
 * so a 5xx, a dropped connection or a timed-out attempt is retried a few
 * times with growing waits. Any other answer, including a 4xx, is returned at
 * once; after the last attempt the final 5xx is returned, or the final error
 * thrown, for the caller to report as before.
 */

export const GITHUB_READ_ATTEMPTS = 4;

/** Waits before the 2nd, 3rd and 4th attempt: 1 s, 2 s, 4 s. */
export function githubReadDelayMs(retry: number): number {
  return 1_000 * 2 ** retry;
}

export type GitHubReadOptions = {
  attempts?: number;
  /** A fresh timeout for each attempt. */
  timeoutMs?: number;
  fetch?: typeof fetch;
  sleep?: (milliseconds: number) => Promise<void>;
};

export async function fetchGitHubRead(
  url: string,
  init: Omit<RequestInit, "signal" | "method" | "body"> = {},
  options: GitHubReadOptions = {},
): Promise<Response> {
  const attempts = Math.max(1, options.attempts ?? GITHUB_READ_ATTEMPTS);
  const request = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((milliseconds: number) => Bun.sleep(milliseconds));
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await request(url, {
        ...init,
        method: "GET",
        ...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
      });
    } catch (error) {
      if (attempt >= attempts || !transientNetworkError(error)) throw error;
      await sleep(githubReadDelayMs(attempt - 1));
      continue;
    }
    if (response.status < 500 || attempt >= attempts) return response;
    await response.body?.cancel();
    await sleep(githubReadDelayMs(attempt - 1));
  }
}

const NETWORK_ERROR_CODE =
  /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ConnectionRefused|ConnectionClosed|UND_ERR_\w+)$/;

function networkErrorCode(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && NETWORK_ERROR_CODE.test(code);
}

/**
 * A failed request that never got an answer: a reset, refused or timed-out
 * connection. A TypeError counts only as fetch's own "fetch failed" or when
 * its cause is such a connection error, never a programming error.
 */
export function transientNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || networkErrorCode(error)) return true;
  if (error instanceof TypeError) {
    return error.message === "fetch failed" || networkErrorCode(error.cause);
  }
  return false;
}

/** Whether a failed `gh api` call was GitHub answering with a 5xx. */
export function ghServerError(stderr: string): boolean {
  return /\bHTTP 5\d\d\b/.test(stderr);
}
