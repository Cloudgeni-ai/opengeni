/** How long signing out waits for the server to confirm, before the phone forgets the account anyway. */
export const REVOKE_WAIT_MS = 10_000;

/** The server's answer, or an error when it takes longer than `waitMs`. */
export async function answerWithin<T>(waitMs: number, answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      answer,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("The server did not answer in time")), waitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask the server to end the account's session, as far as that is possible now.
 * A credential that can't be read, a refusal and a server that never answers
 * are all reported to `onProblem`; none of them keeps the person signed in.
 * When the server didn't confirm, `keep` gets the credential to try again later.
 */
export async function revokeSignIn(options: {
  read: () => Promise<string | null>;
  revoke: (token: string) => Promise<unknown>;
  keep: (token: string) => Promise<unknown>;
  onProblem: (problem: unknown) => void;
  waitMs?: number;
}): Promise<void> {
  try {
    const token = await options.read();
    if (!token) throw new Error("No stored credential for the account");
    try {
      await answerWithin(options.waitMs ?? REVOKE_WAIT_MS, options.revoke(token));
    } catch (problem) {
      options.onProblem(problem);
      await options.keep(token);
    }
  } catch (problem) {
    options.onProblem(problem);
  }
}
