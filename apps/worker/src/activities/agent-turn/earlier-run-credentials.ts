import type { Database } from "@opengeni/db";
import { sessionHasRunningBackgroundCommandOnBox } from "@opengeni/db/session-background-commands";
import {
  clearRunCredentials,
  runCredentialFilesRemain,
  type RunCredentialCommandRunner,
  type RunCredentialCommandSession,
} from "@opengeni/runtime/sandbox";
import type { ResumedTurnSandbox } from "../../sandbox-resume/services";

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
 * A box with nothing left costs one read-only command. Files stay while a
 * background command of this session runs on the box, which may be using them,
 * unless `keepForRunningCommands` is false. Every failure is thrown, so the
 * turn never runs commands beside files it could not remove. Once per box: an
 * attempt repeats its setup for each model stream, and nothing writes older
 * files in between.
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
  hasRunningCommand?: typeof sessionHasRunningBackgroundCommandOnBox;
}): WithdrawEarlierRunCredentials {
  let settledBox: string | null = null;
  return async (session, sandbox) => {
    const { instanceId, backendId } = sandbox.established;
    // A Connected Machine holds no credential files of ours.
    if (backendId === "selfhosted") return;
    const box = `${sandbox.leaseEpoch}:${instanceId}`;
    if (settledBox === box) return;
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
      if (!inUse) {
        await deps.runWorkspaceMutation(sandbox, "runCredentialClear", () =>
          clearRunCredentials(session, deps.sessionId, deps.commandRunner()),
        );
      }
    }
    settledBox = box;
  };
}
