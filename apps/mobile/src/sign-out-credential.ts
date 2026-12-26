/** How long signing out waits for the server to confirm, before the phone forgets the account anyway. */
export const REVOKE_WAIT_MS = 10_000;

/**
 * Ask the server to end the account's session, as far as that is possible now.
 * A credential that can't be read, a refusal and a server that never answers
 * are all reported to `onProblem`; none of them keeps the person signed in.
 */
export async function revokeSignIn(options: {
  read: () => Promise<string | null>;
  revoke: (token: string) => Promise<unknown>;
  onProblem: (problem: unknown) => void;
  waitMs?: number;
}): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const token = await options.read();
    if (!token) throw new Error("No stored credential for the account");
    await Promise.race([
      options.revoke(token),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("The server did not answer in time")),
          options.waitMs ?? REVOKE_WAIT_MS,
        );
      }),
    ]);
  } catch (problem) {
    options.onProblem(problem);
  } finally {
    clearTimeout(timer);
  }
}
