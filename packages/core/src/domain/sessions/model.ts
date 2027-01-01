import {
  type Settings,
  TurnExecutionPolicyModelUnavailableError,
  UnsupportedLatencyModeError,
  canonicalizeConfiguredModelId,
  resolveModelProviderForTurn,
  resolveTurnExecutionPolicyV1,
} from "@opengeni/config";
import {
  type AccessGrant,
  type Session,
  type SessionAuthorizationSurface,
  type SessionEvent,
  SetSessionModelRequest,
  type SetSessionModelSettingsRequest,
  type TurnExecutionPolicyV1,
} from "@opengeni/contracts";
import {
  type SessionCommandActor,
  getSession,
  getSessionEvent,
  getSessionTurn,
  getSessionTurnInitiatingHumanSubjectId,
  readTurnBillingOrigin,
  requireSession,
  runIdempotentPersistenceTransaction,
  setSessionModelInTransaction,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectSessionActivityRls,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import { HTTPException } from "hono/http-exception";
import { requirePermission } from "../../access";
import {
  CLAUDE_CODE_REFUSED_MESSAGE,
  claudeCodeRefusedFor,
  requireLimit,
} from "../../billing/limits";
import { assertReasoningEffortOffered } from "../../default-session-model";
import type { ApiRouteDeps } from "../../dependencies";
import { withDeveloperSetupCredentialRestriction } from "../../developer-setup-credential-ceiling";
import { requireSessionAuthorization } from "../../session-authorization";
import { initiatingHumanForAllowance, serviceInitiatorForGrant } from "./initiator";
import {
  assertWorkspaceModelPolicyAllows,
  canonicalConfiguredModel,
  resolveWorkspaceModelBoundarySettings,
} from "./model-policy";

/**
 * Change the chat's model for future turns. A turn that is waiting for
 * subscription capacity moves onto the new model too and continues, because
 * switching away from a model without capacity is how the wait ends sooner.
 */
export async function setSessionModel(
  deps: Pick<
    ApiRouteDeps,
    "db" | "bus" | "settings" | "catalogSourceSettings" | "sessionAuthorization"
  > &
    Partial<Pick<ApiRouteDeps, "workflowClient">>,
  grant: AccessGrant,
  sessionId: string,
  request: SetSessionModelRequest &
    Partial<Pick<SetSessionModelSettingsRequest, "latencyMode" | "expected">>,
  surface: SessionAuthorizationSurface = "core",
) {
  requirePermission(grant, "sessions:control");
  const { latencyMode, expected, ...base } = request;
  // The MCP contract deliberately still rejects the REST-only fields.
  const input = SetSessionModelRequest.parse(surface === "first_party_mcp" ? request : base);
  const extended = latencyMode !== undefined || expected !== undefined;
  const authorization = await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.model.write",
    surface,
  });
  const settings = await resolveWorkspaceModelBoundarySettings(deps, grant, grant.workspaceId, [
    input.model,
  ]);
  const model = extended
    ? canonicalizeConfiguredModelId(settings, input.model)
    : canonicalConfiguredModel(settings, input.model)!;
  if (!extended) {
    await assertWorkspaceModelPolicyAllows(deps.db, settings, grant.workspaceId, model);
  }
  const caller = authorization?.actor;
  const service = serviceInitiatorForGrant(grant);
  const actor: SessionCommandActor =
    caller?.kind === "agent_attempt"
      ? {
          type: "agent_attempt",
          sessionId: caller.callerSessionId,
          turnId: caller.turnId,
          attemptId: caller.attemptId,
          executionGeneration: caller.executionGeneration,
        }
      : service
        ? { type: "service", subjectId: service.initiator.subjectId, context: service.context }
        : { type: "human", subjectId: grant.subjectId };
  // Work an agent or service starts is checked against its person when it runs.
  if (actor.type === "human" && claudeCodeRefusedFor(settings, model, actor.subjectId))
    throw new HTTPException(422, { message: CLAUDE_CODE_REFUSED_MESSAGE });
  const capacityRelease = await capacityWaitReleaseForModelSwitch(deps, grant, settings, {
    sessionId,
    model,
    requestedModel: input.model,
    reasoningEffort: input.reasoningEffort,
    deferValidation: extended,
    ...(latencyMode !== undefined ? { latencyMode } : {}),
  });
  const result = await runIdempotentPersistenceTransaction(
    {
      stage: "session.model_settings",
      eventTypes: [
        "session.model_settings.updated",
        "turn.recovery.requested",
        "session.status.changed",
      ],
      maxAttempts: 3,
    },
    async () => {
      const write = async (tx: Parameters<typeof setSessionModelInTransaction>[0]) =>
        await setSessionModelInTransaction(tx, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId,
          actor,
          operationKey: input.idempotencyKey,
          model,
          ...(extended ? { requestedModel: input.model } : {}),
          reasoningEffort: input.reasoningEffort,
          ...(latencyMode !== undefined ? { latencyMode } : {}),
          ...(expected !== undefined ? { expected } : {}),
          ...(capacityRelease ? { capacityRelease } : {}),
          validate: async (replacement) => {
            if (extended) {
              // A committed retry must not be rejected by a newer model policy,
              // and a failed comparison must return the locked current settings.
              canonicalConfiguredModel(settings, input.model);
              await assertWorkspaceModelPolicyAllows(tx, settings, grant.workspaceId, model);
            }
            assertReasoningEffortOffered(settings, model, input.reasoningEffort);
            try {
              // Validate fresh selection/provider and preserved latency exactly as
              // prompt admission does; never silently clamp requested settings.
              resolveTurnExecutionPolicyV1(settings, {
                modelId: model,
                requestedModelId: input.model,
                modelSource: "explicit",
                reasoningEffort: input.reasoningEffort,
                reasoningSource: "explicit",
                latencyMode: replacement.latencyMode,
                latencyModeSource: latencyMode === undefined ? "session" : "explicit",
              });
              if (latencyMode !== undefined) {
                const reasoning = resolveModelProviderForTurn(settings, model)!.model.capabilities
                  .reasoning;
                const allowed = reasoning.runnable ? reasoning.efforts : ["none"];
                if (!allowed.includes(replacement.reasoningEffort)) {
                  throw new Error(
                    `Reasoning effort ${replacement.reasoningEffort} is not runnable for model ${model} (allowed: ${allowed.join(", ")})`,
                  );
                }
              }
            } catch (error) {
              throw new HTTPException(422, {
                message: error instanceof Error ? error.message : "Invalid model settings",
                cause: error,
              });
            }
          },
        });
      return actor.type === "agent_attempt"
        ? await withWorkspaceSessionActivityRls(deps.db, grant.workspaceId, write)
        : await withWorkspaceSubjectSessionActivityRls(
            deps.db,
            grant.workspaceId,
            grant.subjectId,
            write,
          );
    },
  );
  const events = (
    await Promise.all(
      [result.eventId, ...result.releaseEventIds].map((id) =>
        getSessionEvent(deps.db, grant.workspaceId, id),
      ),
    )
  ).filter((event): event is SessionEvent => event !== null);
  if (events.length > 0) {
    await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, events);
  }
  if (result.releaseEventIds.length > 0) {
    // The durable wake is committed; this only skips the dispatcher's tick.
    void deps.workflowClient?.requestSessionWorkflowWakeDispatch?.()?.catch(() => {
      console.warn("[sessions] capacity release wake dispatch failed; durable wake remains", {
        errorCode: "session_capacity_release_wake_dispatch_failed",
      });
    });
  }
  return { sessionId, ...result, effectiveFrom: "future_turns" as const };
}

/**
 * The policy a capacity-waiting turn would run with on the new model, or null
 * when there is no such turn, the model is unchanged, or the new model is not
 * admissible for it now (then only future turns change).
 */
async function capacityWaitReleaseForModelSwitch(
  deps: Pick<ApiRouteDeps, "db" | "settings">,
  grant: AccessGrant,
  settings: Settings,
  input: {
    sessionId: string;
    model: string;
    requestedModel: string;
    reasoningEffort: SetSessionModelRequest["reasoningEffort"];
    latencyMode?: Session["latencyMode"];
    deferValidation: boolean;
  },
): Promise<{ turnId: string; executionPolicy: TurnExecutionPolicyV1 } | null> {
  const session = input.deferValidation
    ? await getSession(deps.db, grant.workspaceId, input.sessionId)
    : await requireSession(deps.db, grant.workspaceId, input.sessionId);
  if (!session?.activeTurnId) return null;
  const turn = await getSessionTurn(deps.db, grant.workspaceId, session.activeTurnId);
  if (
    !turn ||
    turn.activeAttemptId !== null ||
    (turn.status !== "waiting_capacity" && turn.status !== "recovering") ||
    turn.model === input.model
  ) {
    return null;
  }
  try {
    const executionPolicy = withDeveloperSetupCredentialRestriction(
      resolveTurnExecutionPolicyV1(settings, {
        modelId: input.model,
        requestedModelId: input.requestedModel,
        modelSource: "explicit",
        reasoningEffort: input.reasoningEffort,
        reasoningSource: "explicit",
        latencyMode: input.latencyMode ?? turn.latencyMode,
        latencyModeSource: input.latencyMode === undefined ? "session" : "explicit",
      }),
      { grant, trustedMetadata: [session.metadata, turn.metadata] },
    );
    // Moving the turn is a new model request, billed as that turn was.
    await requireLimit(
      { ...deps, settings },
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        initiatingHumanSubjectId: initiatingHumanForAllowance({
          initiator: turn.initiator,
          initiatingHumanSubjectId: await getSessionTurnInitiatingHumanSubjectId(
            deps.db,
            grant.workspaceId,
            turn.id,
          ),
        }),
        action: "agent_run:create",
        quantity: 1,
        model: input.model,
        acceptedTurn: { sessionId: session.id, turnId: turn.id },
        billingOrigin:
          (await readTurnBillingOrigin(deps.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            turnId: turn.id,
          })) ?? "app",
      },
    );
    return { turnId: turn.id, executionPolicy };
  } catch (error) {
    if (error instanceof HTTPException) return null;
    // REST compares and checks replay under the lock before validating the
    // replacement. An optional capacity release must not preempt that result.
    if (
      input.deferValidation &&
      (error instanceof TurnExecutionPolicyModelUnavailableError ||
        error instanceof UnsupportedLatencyModeError)
    ) {
      return null;
    }
    throw error;
  }
}
