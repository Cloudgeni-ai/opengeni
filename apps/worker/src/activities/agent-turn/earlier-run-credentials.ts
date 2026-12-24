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
import { sleep } from "./sandbox-provision";

/** Tries of the check and removal before the turn stops. Each try waits up to
 * 30 seconds for the pointer lock, which a background renewal may hold for up
 * to 60. */
const WITHDRAWAL_ATTEMPTS = 3;
const WITHDRAWAL_RETRY_DELAY_MS = 500;

/**
 * The sandbox answered, but an earlier turn's credential files are still there
 * (a program made them root's, or its disk is read-only), or it could not say
 * whether any are. The turn runs nothing there, and the next turn tries again.
 * No answer from the sandbox is not this error and keeps its own recovery.
 */
export class RunCredentialFilesNotRemovedError extends Error {
  override readonly name = "RunCredentialFilesNotRemovedError";
  readonly code: "run_credential_files_not_removed" | "run_credential_files_not_checked";

  constructor(found: boolean, cause: unknown) {
    super(
      `${
        found
          ? "Sign-in files from an earlier turn couldn't be removed from the workspace machine"
          : "The workspace machine couldn't be checked for sign-in files from an earlier turn"
      }, so nothing was run there. Retry, or start a new chat if it keeps failing.`,
      { cause },
    );
    this.code = found ? "run_credential_files_not_removed" : "run_credential_files_not_checked";
  }
}

/** What happened to files an earlier turn left. */
export type EarlierRunCredentialOutcome =
  | "removed"
  | "kept_for_command"
  | "refused"
  | "check_failed";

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
 * runs commands beside files it could not remove; a command the sandbox
 * answered but did not complete is tried again first. An attempt repeats its setup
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
  sleep?: (ms: number) => Promise<void>;
}): WithdrawEarlierRunCredentials {
  let settledBox: string | null = null;
  let keptBox: string | null = null;
  /** Resolves to whether files stay for a running command. */
  const removeFiles = async (
    session: RunCredentialCommandSession,
    sandbox: ResumedTurnSandbox,
  ): Promise<boolean> => {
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
        providerInstanceId: sandbox.established.instanceId,
      }));
    const clear = inUse ? clearRunCredentialsExceptLive : clearRunCredentials;
    await deps.runWorkspaceMutation(sandbox, "runCredentialClear", () =>
      clear(session, deps.sessionId, deps.commandRunner()),
    );
    return inUse;
  };
  return async (session, sandbox) => {
    const { instanceId, backendId } = sandbox.established;
    // A Connected Machine holds no credential files of ours.
    if (backendId === "selfhosted") return;
    const box = `${sandbox.leaseEpoch}:${instanceId}`;
    if (settledBox === box) return;
    for (let attempt = 1; ; attempt += 1) {
      let found = false;
      try {
        found = await runCredentialFilesRemain(session, deps.sessionId, deps.commandRunner());
        if (!found) break;
        if (await removeFiles(session, sandbox)) {
          if (keptBox !== box) deps.onOutcome("kept_for_command");
          keptBox = box;
          return;
        }
        deps.onOutcome("removed");
        break;
      } catch (error) {
        if (!(error instanceof RunCredentialCommandFailedError)) throw error;
        if (attempt < WITHDRAWAL_ATTEMPTS) {
          await (deps.sleep ?? sleep)(WITHDRAWAL_RETRY_DELAY_MS);
          continue;
        }
        deps.onOutcome(found ? "refused" : "check_failed");
        throw new RunCredentialFilesNotRemovedError(found, error);
      }
    }
    settledBox = box;
  };
}
