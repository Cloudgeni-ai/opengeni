import type { Database } from "@opengeni/db";
import { sessionHasRunningBackgroundCommandOnBox } from "@opengeni/db/session-background-commands";
import {
  clearRunCredentials,
  clearRunCredentialsExceptLive,
  RunCredentialCommandFailedError,
  runCredentialFilesRemain,
  type RunCredentialCommandRunner,
  type RunCredentialCommandSession,
} from "@opengeni/runtime/sandbox";
import type { ResumedTurnSandbox } from "../../sandbox-resume/services";

export const RUN_CREDENTIAL_FILES_NOT_REMOVED_CODE = "run_credential_files_not_removed";

/**
 * The sandbox answered but did not remove an earlier turn's credential files
 * (a program made them root's, or its disk is read-only), so the turn stops
 * before it runs anything there. The next turn tries again. No answer from the
 * sandbox is not this error and keeps its own recovery.
 */
export class RunCredentialFilesNotRemovedError extends Error {
  override readonly name = "RunCredentialFilesNotRemovedError";

  constructor(cause: unknown) {
    super(
      "Sign-in files from an earlier turn couldn't be removed from the workspace machine, so this turn stopped. Retry, or start a new chat if it keeps failing.",
      { cause },
    );
  }
}

/** What happened to files an earlier turn left. */
export type EarlierRunCredentialOutcome = "removed" | "kept_for_command" | "refused";

export type WithdrawEarlierRunCredentials = (
  session: RunCredentialCommandSession,
  sandbox: ResumedTurnSandbox,
) => Promise<void>;

/**
 * For a turn without credentials of its own: remove the files an earlier turn
 * left in this session's folder on a box (its cleanup failed, or its worker
 * was lost), before this turn runs anything there. A turn with credentials
 * does this with its first write.
 *
 * A box with nothing left costs one read-only command. While a background
 * command of this session runs on the box, the files such a command keeps
 * after a normal turn end stay (clearRunCredentialsExceptLive), unless
 * `keepForRunningCommands` is false. Every failure is thrown, so the turn never
 * runs commands beside files it could not remove. An attempt repeats its setup
 * for each model stream; a box is checked once, or until the files kept for a
 * running command are gone too.
 */
export function createEarlierRunCredentialWithdrawal(deps: {
  db: Database;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  sandboxGroupId: () => string | null;
  keepForRunningCommands: boolean;
  runWorkspaceMutation: (
    sandbox: ResumedTurnSandbox,
    operation: string,
    mutation: () => Promise<void>,
  ) => Promise<void>;
  commandRunner: () => RunCredentialCommandRunner | undefined;
  onOutcome: (outcome: EarlierRunCredentialOutcome) => void;
  hasRunningCommand?: typeof sessionHasRunningBackgroundCommandOnBox;
}): WithdrawEarlierRunCredentials {
  let settledBox: string | null = null;
  let keptBox: string | null = null;
  return async (session, sandbox) => {
    const { instanceId, backendId } = sandbox.established;
    // A Connected Machine holds no credential files of ours.
    if (backendId === "selfhosted") return;
    const box = `${sandbox.leaseEpoch}:${instanceId}`;
    if (settledBox === box) return;
    try {
      if (await runCredentialFilesRemain(session, deps.sessionId, deps.commandRunner())) {
        const sandboxGroupId = deps.sandboxGroupId();
        const inUse =
          deps.keepForRunningCommands &&
          sandboxGroupId !== null &&
          (await (deps.hasRunningCommand ?? sessionHasRunningBackgroundCommandOnBox)(deps.db, {
            accountId: deps.accountId,
            workspaceId: deps.workspaceId,
            sessionId: deps.sessionId,
            sandboxGroupId,
            leaseEpoch: sandbox.leaseEpoch,
            providerInstanceId: instanceId,
          }));
        const clear = inUse ? clearRunCredentialsExceptLive : clearRunCredentials;
        await deps.runWorkspaceMutation(sandbox, "runCredentialClear", () =>
          clear(session, deps.sessionId, deps.commandRunner()),
        );
        if (inUse) {
          if (keptBox !== box) deps.onOutcome("kept_for_command");
          keptBox = box;
          return;
        }
        deps.onOutcome("removed");
      }
    } catch (error) {
      if (!(error instanceof RunCredentialCommandFailedError)) throw error;
      deps.onOutcome("refused");
      throw new RunCredentialFilesNotRemovedError(error);
    }
    settledBox = box;
  };
}
