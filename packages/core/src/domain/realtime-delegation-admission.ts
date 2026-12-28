import {
  TurnExecutionPolicyModelUnavailableError,
  UnsupportedLatencyModeError,
} from "@opengeni/config";
import { LatencyMode, ReasoningEffort } from "@opengeni/contracts";
import {
  getComposerDraftInTransaction,
  recordTurnAppActionGrant,
  requireSession,
  SessionRealtimeDelegationRefusedError,
  withWorkspaceSubjectSessionActivityRls,
  type Database,
  type SessionRealtimeDelegationAdmission,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";

import { type AccessGrantAuthorization, grantFromLimitedCredential } from "../access";
import { resolveTurnAppActionGrant } from "../app-action-turn-grant";
import { resolveTurnBillingOrigin } from "../billing-origin";
import type { ApiRouteDeps } from "../dependencies";
import { isWorkspaceCustomModelId } from "../model-catalog";
import { admitPromptModel, requireActiveCustomModelAtCommit } from "./prompt-model-admission";
import { initiatingHumanForAllowance } from "./sessions/initiator";
import { modelUnavailableHttpException } from "./sessions/model-policy";

/** The reason to tell the person when an error refuses the request; null for a fault to retry. */
function refusalReason(error: unknown): string | null {
  return error instanceof HTTPException && error.status >= 400 && error.status < 500
    ? error.message
    : null;
}

/** Inside the sync's transaction a refusal undoes one delegation, not the sync. */
async function refusing(check: () => Promise<void>): Promise<void> {
  try {
    await check();
  } catch (error) {
    const reason = refusalReason(error);
    if (reason === null) throw error;
    throw new SessionRealtimeDelegationRefusedError(reason, { cause: error });
  }
}

/**
 * Decide the model, effort and speed of work the voice hands to the session,
 * with the checks a typed message gets, before the sync's transaction.
 *
 * A pick in the chat's composer is saved at once in the person's own server
 * draft, on every client. A typed message carries it in its request; a voice
 * delegation comes from the call, which may outlive the composer, so it reads
 * that draft. A draft without a pick follows the chat, as does no draft.
 */
export async function resolveRealtimeDelegationAdmission(
  deps: ApiRouteDeps,
  authorization: AccessGrantAuthorization,
  input: {
    workspaceId: string;
    sessionId: string;
    /** Linked-actor capture for an admitted turn, inside its transaction. */
    captureTurnAuthority?: ((tx: Database, turnId: string) => Promise<void>) | undefined;
  },
): Promise<SessionRealtimeDelegationAdmission> {
  const { db } = deps;
  const { grant } = authorization;
  const { workspaceId, sessionId } = input;
  const { accountId, subjectId } = grant;
  const session = await requireSession(db, workspaceId, sessionId);
  const draft = await withWorkspaceSubjectSessionActivityRls(
    db,
    workspaceId,
    subjectId,
    async (scopedDb) =>
      await getComposerDraftInTransaction(scopedDb, { workspaceId, sessionId, subjectId }),
  );
  const pick = draft && !draft.policyFollowsSession ? draft : null;
  const chosen = pick ?? session;
  let selection: SessionRealtimeDelegationAdmission["selection"] = {
    model: chosen.model,
    reasoningEffort: ReasoningEffort.parse(chosen.reasoningEffort),
    latencyMode: LatencyMode.parse(chosen.latencyMode),
  };
  try {
    const billingOrigin = await resolveTurnBillingOrigin(db, {
      grant,
      authorization,
      requestedSurface: "voice",
    });
    const promptModel = await admitPromptModel(deps, {
      grant,
      authorization,
      workspaceId,
      session,
      picked: pick ? selection : {},
      billingOrigin,
      boundary: "steer",
    });
    const { model, settings, turnExecutionPolicy } = promptModel;
    selection = { ...selection, model };
    const initiatingHumanSubjectId = initiatingHumanForAllowance({
      initiator: { kind: "subject", subjectId },
    });
    await promptModel.requireFunding(initiatingHumanSubjectId);
    // The call's owner is speaking, signed in: the turn is theirs, with the
    // same access as a message they type.
    const appActionGrant = await resolveTurnAppActionGrant(deps, {
      grant,
      authorization,
      workspaceId,
    });
    // That check counted one run, before the transaction. One sync can accept
    // several delegations, so each later one is checked again inside it, where
    // the runs accepted before it are visible, as a typed message's check sees
    // the messages sent before it.
    let accepted = 0;
    return {
      selection,
      turnExecutionPolicy,
      billingOrigin,
      ...(grantFromLimitedCredential(grant) ? { limitedCredential: true as const } : {}),
      captureTurnAuthority: async (tx, turnId) => {
        await input.captureTurnAuthority?.(tx, turnId);
        if (appActionGrant)
          await recordTurnAppActionGrant(tx, {
            accountId,
            workspaceId,
            turnId,
            grant: appActionGrant,
          });
        const afterOtherAcceptedWork = accepted++ > 0;
        await refusing(() =>
          promptModel.requireAcceptedFunding(
            tx,
            { sessionId, turnId },
            initiatingHumanSubjectId,
            afterOtherAcceptedWork,
          ),
        );
      },
      ...(model !== session.model && isWorkspaceCustomModelId(settings, model)
        ? {
            beforeFreshPromptCommit: (tx, authority) =>
              refusing(() =>
                requireActiveCustomModelAtCommit(tx, settings, {
                  accountId,
                  workspaceId,
                  model,
                  authority,
                }),
              ),
          }
        : {}),
    };
  } catch (error) {
    const refusal =
      error instanceof TurnExecutionPolicyModelUnavailableError
        ? modelUnavailableHttpException(selection.model).message
        : error instanceof UnsupportedLatencyModeError
          ? error.message
          : refusalReason(error);
    if (refusal === null) throw error;
    return { selection, refusal };
  }
}
