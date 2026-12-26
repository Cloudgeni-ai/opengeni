import type { AccessGrant, CreateSessionRequest } from "@opengeni/contracts";
import { applySessionAccessDefault, type Database, saveAgentLearningSettings } from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import type { AccessGrantAuthorization } from "../../../access";
import type { externalContinuationCommitAuthorizer } from "../../../application/external-continuation";
import type { ApiRouteDeps } from "../../../dependencies";
import {
  type HostSessionUsageLimit,
  currentHostSessionUsageLimit,
} from "../../../host-session-usage-limit";
import { recordSessionUsageLimitEvent } from "../../../session-usage-limit-metrics";
import {
  SessionUsageLimitHttpError,
  applyInitialSessionUsageLimit,
  sessionUsageLimitWriteActorForAccess,
  sessionUsageLimitsProducerEnabled,
} from "../../../session-usage-limits";
import { knowledgeContextForAccess } from "../../knowledge";
import type { SessionCreateScope } from "../create-scope";

/** The spending limit a chat starts with, and who set it. Only a person or the trusted host may set one. */
export function resolveCreationUsageLimit({
  unresolvedDeps,
  grant,
  authorization,
  payload,
  parentSessionId,
}: {
  unresolvedDeps: ApiRouteDeps;
  grant: AccessGrant;
  authorization: AccessGrantAuthorization | undefined;
  payload: CreateSessionRequest;
  parentSessionId: string | null;
}) {
  // a create-time usage limit belongs to a new ROOT task and only a
  // person or the trusted host may set it. Agents (including children, which
  // always share their root's limit) are rejected even when the value is null.
  let initialUsageLimitActor: ReturnType<typeof sessionUsageLimitWriteActorForAccess> | null = null;
  if (payload.usageLimitMicros !== undefined) {
    try {
      if (parentSessionId || !authorization) {
        throw new SessionUsageLimitHttpError(
          403,
          "session_usage_limit_forbidden",
          "Only a person or the application's server can set a task usage limit.",
        );
      }
      initialUsageLimitActor = sessionUsageLimitWriteActorForAccess(authorization);
    } catch (error) {
      recordSessionUsageLimitEvent(unresolvedDeps.observability, "create", "forbidden");
      throw error;
    }
  }
  if (
    payload.usageLimitMicros !== undefined &&
    payload.usageLimitMicros !== null &&
    !sessionUsageLimitsProducerEnabled(unresolvedDeps.settings)
  ) {
    recordSessionUsageLimitEvent(unresolvedDeps.observability, "create", "disabled");
    throw new SessionUsageLimitHttpError(
      422,
      "session_usage_limit_disabled",
      "Usage limits are not enabled on this server.",
    );
  }
  // The trusted server in this process (published Site runtime) may attach a
  // limit to a root session it creates as its own service principal, so the
  // limit is in place before the first model call. Requests cannot set it.
  const hostUsageLimit = currentHostSessionUsageLimit();
  const hostInitialUsageLimit =
    payload.usageLimitMicros === undefined &&
    !parentSessionId &&
    hostUsageLimit !== undefined &&
    hostUsageLimit.subjectId === grant.subjectId
      ? hostUsageLimit
      : null;
  if (hostInitialUsageLimit && !sessionUsageLimitsProducerEnabled(unresolvedDeps.settings)) {
    recordSessionUsageLimitEvent(unresolvedDeps.observability, "create", "disabled");
    throw new SessionUsageLimitHttpError(
      422,
      "session_usage_limit_disabled",
      "Usage limits are not enabled on this server.",
    );
  }
  return { initialUsageLimitActor, hostInitialUsageLimit };
}

/** What commits together with the new chat: its host's own work, its spending limit and its learning settings. */
export async function prepareCreateCommitHook({
  unresolvedDeps,
  grant,
  workspaceId,
  authorization,
  payload,
  externalBeforeCreateCommit,
  initialUsageLimitActor,
  hostInitialUsageLimit,
  effectiveVisibility,
  sessionScope,
  deps,
  accessDefaultPerson,
}: {
  unresolvedDeps: ApiRouteDeps;
  grant: AccessGrant;
  workspaceId: string;
  authorization: AccessGrantAuthorization | undefined;
  payload: CreateSessionRequest;
  externalBeforeCreateCommit: ReturnType<typeof externalContinuationCommitAuthorizer>;
  initialUsageLimitActor: ReturnType<typeof sessionUsageLimitWriteActorForAccess> | null;
  hostInitialUsageLimit: HostSessionUsageLimit | null;
  effectiveVisibility: "user_private" | "workspace_shared";
  sessionScope: SessionCreateScope;
  deps: ApiRouteDeps;
  /** Whose choice for new sessions this one starts with, if anyone's. */
  accessDefaultPerson: string | null;
}) {
  const initialLearning =
    payload.agentLearning && Object.keys(payload.agentLearning).length
      ? payload.agentLearning
      : null;
  const initialLearningContext =
    initialLearning && authorization
      ? await knowledgeContextForAccess(deps, authorization, "sessions:control")
      : null;
  if (initialLearning && initialLearningContext?.actor.kind !== "human") {
    throw new HTTPException(403, {
      message: "Chat learning settings require authenticated human session control",
    });
  }
  const initialLearningScope =
    effectiveVisibility === "user_private" || sessionScope.memoryScope === "user"
      ? ("personal" as const)
      : ("workspace" as const);
  const initialLearningActor = initialLearningContext?.actor;
  const initialUsageLimit =
    initialUsageLimitActor && payload.usageLimitMicros != null
      ? { actor: initialUsageLimitActor, limitMicros: payload.usageLimitMicros }
      : hostInitialUsageLimit
        ? {
            actor: { type: "host" as const, subjectId: hostInitialUsageLimit.subjectId },
            limitMicros: hostInitialUsageLimit.limitMicros,
          }
        : null;
  const applyInitialUsageLimit = initialUsageLimit
    ? async (tx: Database, sessionId: string) =>
        await applyInitialSessionUsageLimit(tx, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          limitMicros: initialUsageLimit.limitMicros,
          actor: initialUsageLimit.actor,
          producerEnabled: sessionUsageLimitsProducerEnabled(unresolvedDeps.settings),
        })
    : null;
  const beforeCreateCommit =
    initialLearning && initialLearningContext && initialLearningActor?.kind === "human"
      ? async (tx: Database, sessionId: string) => {
          await externalBeforeCreateCommit?.(tx);
          await applyInitialUsageLimit?.(tx, sessionId);
          await saveAgentLearningSettings(
            tx,
            {
              ...initialLearningContext,
              actor: { ...initialLearningActor, settingsScopes: [initialLearningScope] },
            },
            {
              scope: initialLearningScope,
              source: { kind: "chat", id: sessionId },
              operationId: sessionId,
              expectedVersion: 0,
              settings: initialLearning,
            },
          );
        }
      : applyInitialUsageLimit
        ? async (tx: Database, sessionId: string) => {
            await externalBeforeCreateCommit?.(tx);
            await applyInitialUsageLimit(tx, sessionId);
          }
        : externalBeforeCreateCommit;
  if (accessDefaultPerson === null) return { beforeCreateCommit };
  return {
    beforeCreateCommit: async (tx: Database, sessionId: string) => {
      await beforeCreateCommit?.(tx, sessionId);
      await applySessionAccessDefault(tx, {
        accountId: grant.accountId,
        workspaceId,
        sessionId,
        subjectId: accessDefaultPerson,
      });
    },
  };
}
