import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  type AccessGrant,
  FIRST_PARTY_MCP_CALLER_META_KEY,
  FIRST_PARTY_MCP_MODEL_CALL_ID_META_KEY,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  type ApiRouteDeps,
  SessionAuthorizationDeniedError,
  requireLiveAgentAttemptAuthorization,
} from "@opengeni/core";
import {
  acknowledgeConsumedChildEvents,
  hasPendingSteerForTurn,
  listOutstandingSessionSystemUpdates,
  listOutstandingSessionSystemUpdatesForAttempt,
  recordConsumedChildAnswers,
} from "@opengeni/db";
import { exactAgentAttemptClaims } from "../sandbox/agent-fleet-context";
import type { ElsewhereCall, SessionAdminReach } from "./session-admin-access-tools";
import {
  type OtherWorkspaceSessionTool,
  reachSessionInOtherWorkspace,
  sessionToolDenialHint,
} from "./session-other-workspace";
import { sessionChatUrl } from "./user-setup-card";

/** Links, refusals and read bookkeeping that the session tools below share. */
export function createSessionToolHelpers(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  callerSessionId: string | null,
  sessionAdminReach: SessionAdminReach | null,
) {
  // A chat's canonical link, from the deployment's web base URL and this
  // workspace, so agents never build one themselves; null when none is set.
  // A chat in another workspace gets its link there, where the tool runs.
  const chatUrlFor = (sessionId: string): string | null =>
    sessionChatUrl(
      deps.settings.webBaseUrl ?? deps.settings.publicBaseUrl,
      grant.workspaceId,
      sessionId,
    );

  const withChatUrl = <T extends object>(value: T, sessionId: string): T => {
    const chatUrl = chatUrlFor(sessionId);
    return chatUrl ? { ...value, chatUrl } : value;
  };

  // A not-found-or-denied answer tells an agent how a chat in another
  // workspace is reached, never whether this one exists anywhere else.
  const denialHint =
    callerSessionId !== null
      ? sessionToolDenialHint(
          sessionAdminReach && (sessionAdminReach.inWorkspaceOnly ? "workspace" : "everywhere"),
        )
      : undefined;

  const explainDenial = (error: unknown): unknown => {
    if (
      denialHint !== undefined &&
      error instanceof SessionAuthorizationDeniedError &&
      (error.reason === "not_found" || error.reason === "forbidden") &&
      !error.message.includes(denialHint)
    ) {
      error.message = `${error.message}. ${denialHint}`;
    }
    return error;
  };

  // Session tools that take workspaceId: this workspace runs the tool here;
  // another workspace runs the same tool there as the person who gave this
  // session full access, through the one authority admin_action_call uses.
  const inThisWorkspaceOr =
    <A extends { workspaceId?: string | undefined }, E, R>(
      toolName: OtherWorkspaceSessionTool,
      toolInput: ElsewhereCall["input"],
      handler: (args: Omit<A, "workspaceId">, extra: E) => Promise<R>,
      adjust?: (value: unknown, args: Omit<A, "workspaceId">) => Promise<unknown>,
    ) =>
    async (args: A, extra: E): Promise<R | CallToolResult> => {
      const { workspaceId, ...rest } = args;
      if (workspaceId !== undefined && workspaceId !== grant.workspaceId) {
        return await reachSessionInOtherWorkspace({
          reach: sessionAdminReach,
          db: deps.db,
          here: { accountId: grant.accountId, workspaceId: grant.workspaceId },
          workspaceId,
          toolName,
          arguments: rest as Record<string, unknown>,
          toolInput,
          ...(adjust ? { adjust: async (value: unknown) => await adjust(value, rest) } : {}),
        });
      }
      try {
        return await handler(rest, extra);
      } catch (error) {
        throw explainDenial(error);
      }
    };

  const acknowledgeReads = async (children: { sessionId: string; sequences: number[] }[]) => {
    if (
      !callerSessionId ||
      !exactAgentAttemptClaims(grant) ||
      !children.some((child) => child.sequences.length > 0)
    )
      return;
    // Never use grant.subjectId, session creator, or the latest queue human.
    // Reauthorize after the bounded read, including after a blocking wait.
    const actor = await requireLiveAgentAttemptAuthorization(deps.db, grant, callerSessionId);
    if (!actor.initiatingHumanSubjectId) return;
    await acknowledgeConsumedChildEvents(deps.db, {
      workspaceId: grant.workspaceId,
      sessionId: callerSessionId,
      subjectId: actor.initiatingHumanSubjectId,
      children,
    });
  };

  // The caller's exact live attempt just returned a direct child's complete
  // answer to its model. Record it on the reading turn: when that attempt
  // completes its turn, a pending terminal result repeating only answers the
  // model already holds is superseded instead of starting another inference.
  // The model's call id lets a later attempt of the same turn, which resumes
  // from durable history holding this read's output, count it too.
  // A Codemode call (for example `ogtool call` in a shell command) is recorded
  // apart: a script may keep the output to itself, so it counts only when the
  // turn's durable history shows the model received the answer. An unmarked
  // call proves nothing. Best-effort: a failure leaves that result to be
  // delivered.
  const recordConsumedChildResults = async (
    children: { sessionId: string; sequences: number[] }[],
    extra: { _meta?: Record<string, unknown> } | undefined,
  ): Promise<void> => {
    const claims = exactAgentAttemptClaims(grant);
    const caller = extra?._meta?.[FIRST_PARTY_MCP_CALLER_META_KEY];
    if (
      (caller !== "model" && caller !== "codemode") ||
      !callerSessionId ||
      !claims ||
      claims.sessionId !== callerSessionId ||
      !children.some((child) => child.sequences.length > 0)
    )
      return;
    const callId =
      caller === "model" ? extra?._meta?.[FIRST_PARTY_MCP_MODEL_CALL_ID_META_KEY] : undefined;
    try {
      await recordConsumedChildAnswers(deps.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: callerSessionId,
        turnId: claims.turnId,
        attemptId: claims.attemptId,
        executionGeneration: claims.executionGeneration,
        via: caller,
        ...(typeof callId === "string" ? { callId } : {}),
        children,
      });
    } catch (error) {
      deps.observability?.warn("Failed to record a consumed child answer", {
        error: errorMessage(error),
      });
    }
  };

  // The caller's own pending input, less each child result its model already
  // holds whole: waiting for, or ending the turn to receive, such a result
  // would only repeat an answer it has.
  const listOwnPendingUpdates = async (ownSessionId: string) => {
    const claims = exactAgentAttemptClaims(grant);
    return claims && claims.sessionId === ownSessionId
      ? await listOutstandingSessionSystemUpdatesForAttempt(
          deps.db,
          grant.workspaceId,
          ownSessionId,
          { turnId: claims.turnId, attemptId: claims.attemptId },
        )
      : await listOutstandingSessionSystemUpdates(deps.db, grant.workspaceId, ownSessionId);
  };

  // Whether a Steer is waiting for the caller's own running turn. A foreground
  // wait then returns early so the turn reaches its next model step, where the
  // Steer is read; whatever was waited on keeps running.
  const callerTurnSteerPending = async (ownSessionId: string): Promise<boolean> => {
    const claims = exactAgentAttemptClaims(grant);
    if (!claims || claims.sessionId !== ownSessionId) return false;
    try {
      return await hasPendingSteerForTurn(deps.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: ownSessionId,
        turnId: claims.turnId,
      });
    } catch {
      // The next model step checks on its own; a failed read only delays it.
      return false;
    }
  };

  const listOwnPendingKinds = async (ownSessionId: string): Promise<string[]> => {
    const [updates, steer] = await Promise.all([
      listOwnPendingUpdates(ownSessionId),
      callerTurnSteerPending(ownSessionId),
    ]);
    const kinds = updates.map((update) => update.kind);
    // An agent Steer is already listed as its own pending update.
    return steer && !kinds.includes("agent_steer_instruction") ? [...kinds, "steer"] : kinds;
  };

  return {
    chatUrlFor,
    withChatUrl,
    denialHint,
    inThisWorkspaceOr,
    acknowledgeReads,
    recordConsumedChildResults,
    callerTurnSteerPending,
    listOwnPendingKinds,
  };
}

export type SessionToolHelpers = ReturnType<typeof createSessionToolHelpers>;
