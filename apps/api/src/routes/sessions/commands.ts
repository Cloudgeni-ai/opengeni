import { environmentsEncryptionKeyBytes } from "@opengeni/config";
import {
  type AccessGrant,
  ClientSessionEvent,
  HumanInputRequestStatus,
  SECRET_ANSWER_NOT_SAVED_CODE,
  SessionControlRequest,
  SessionRetryRequest,
  SteerSessionMessageRequest,
  SubmitComposerDraftRequest,
  VAULT_ERROR_HTTP_STATUS,
  type VaultApiError,
  WORKSPACE_CONTROL_ACTOR_MAX_BYTES,
  workspaceControlUtf8Bytes,
} from "@opengeni/contracts";
import {
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  acceptSessionUserMessage,
  controlHumanSessionWorkstream,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireSessionAuthorization,
  retryFailedSession,
  submitComposerDraftForRequest,
  turnAppActionGrant,
  validateSessionMcpCredentialUpdates,
  workflowIdForSession,
} from "@opengeni/core";
import {
  HumanInputResponseValidationError,
  SessionApprovalAnswerError,
  SessionRetryConflictError,
  SkillHumanResponseError,
  acceptSessionApprovalDecision,
  acceptSessionHumanInputResponse,
  getSession,
  getSessionHumanInputRequest,
  isVaultError,
  listSessionHumanInputRequests,
  projectEffectiveControlForRelatedAccess,
  vaultErrorFromDatabase,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { recordAcceptedApiAdmission } from "../../admission-trace";
import { ApiHttpError, approvalForbiddenHttpError } from "../../http/api-error";
import {
  SESSION_SEQUENCE_HEADER,
  assertSessionExists,
  requireSessionSequence,
} from "../../http/common";
import { parseRequestBody } from "../../http/request-body";
import {
  canSavePrivateSecretAnswer,
  humanSecretWriteContext,
  isSignedInSecretAnswerer,
  prepareSecretAnswers,
  refusedAfterSaveMessage,
  projectSecretAnswerTargets,
  saveAnswersInChosenVault,
  splitSecretAnswers,
} from "../../secret-answers";
import { withOptionalSiteCommandOrigin } from "../../site-session-origin";
import { requireAiProcessingConsent } from "../ai-processing-consent";
import { vaultProviderRegistryFor } from "../vault-providers";
import { commandConflictResponse, sessionAuthorizationHttpError } from "./http-responses";
import type { SessionRouteDeps, SessionRouteHelpers } from "./route-context";

/**
 * Bounded responder kind recorded on a child's requires-action resolution
 * notice for its parent: a key principal is `api`, a signed agent attempt is
 * `agent_attempt`, and every other HTTP caller is a human. Never a subject id.
 */
function childRequiresActionRespondedByKindForGrant(
  grant: Pick<AccessGrant, "principalKind">,
): "human" | "api" | "agent_attempt" | "system" {
  if (grant.principalKind === "api_key" || grant.principalKind === "configured_key") return "api";
  if (grant.principalKind === "agent_attempt") return "agent_attempt";
  if (grant.principalKind === "service") return "system";
  return "human";
}

export function registerSessionCommandRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { settings, db, bus, workflowClient } = deps;
  const { relatedSessionAccessFor } = helpers;
  const withSiteCommandOrigin = <T>(c: Context, grant: AccessGrant, run: () => Promise<T>) =>
    withOptionalSiteCommandOrigin(
      db,
      grant,
      c.req.header("x-opengeni-site-id"),
      c.req.header("x-opengeni-site-version"),
      run,
    );

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/retry", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    await requireAiProcessingConsent(c, deps);
    const parsed = parseRequestBody(SessionRetryRequest, await c.req.json().catch(() => null), {
      status: 400,
      message: "invalid session retry request",
    });
    try {
      return c.json(
        await retryFailedSession(deps, grant, workspaceId, c.req.param("sessionId"), parsed),
      );
    } catch (error) {
      if (error instanceof SessionRetryConflictError)
        return c.json({ code: error.code, message: error.message }, 409);
      return commandConflictResponse(c, error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/control", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    if (workspaceControlUtf8Bytes(grant.subjectId) > WORKSPACE_CONTROL_ACTOR_MAX_BYTES) {
      throw new HTTPException(400, {
        message: "workspace-control actor is too large",
      });
    }
    const sessionId = c.req.param("sessionId");
    const parsed = parseRequestBody(SessionControlRequest, await c.req.json().catch(() => null), {
      status: 400,
      message: "invalid session control request",
    });
    if (parsed.action === "resume") await requireAiProcessingConsent(c, deps);
    try {
      const response = await controlHumanSessionWorkstream(
        deps,
        {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          subjectId: grant.subjectId,
        },
        parsed,
      );
      return c.json({
        ...response,
        effectiveControl: projectEffectiveControlForRelatedAccess(
          response.effectiveControl,
          sessionId,
          relatedSessionAccessFor(c),
        ),
      });
    } catch (error) {
      return commandConflictResponse(c, error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/steer", async (c) => {
    await requireAiProcessingConsent(c, deps);
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const grant = authorization.grant;
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = parseRequestBody(
      SteerSessionMessageRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid steer request" },
    );
    let result: Awaited<ReturnType<typeof acceptSessionUserMessage>>;
    try {
      result = await withSiteCommandOrigin(c, grant, () =>
        acceptSessionUserMessage(deps, grant, workspaceId, sessionId, {
          text: payload.text,
          annotations: payload.annotations,
          modelContext: payload.modelContext ?? null,
          timeZone: payload.timeZone ?? null,
          dictationRecordingIds: payload.dictationRecordingIds ?? null,
          resources: payload.resources,
          model: payload.model ?? null,
          reasoningEffort: payload.reasoningEffort ?? null,
          latencyMode: payload.latencyMode ?? null,
          mcpCredentialUpdates: payload.mcpCredentialUpdates ?? [],
          connectionAccounts: payload.connectionAccounts,
          ...(payload.personalResourceAttachment
            ? { personalResourceAttachment: payload.personalResourceAttachment }
            : {}),
          authorization,
          // `steer_or_send` is resolved atomically with turn state inside
          // the prompt transaction.
          delivery: payload.delivery ?? "steer",
          origin: "human",
          ...(payload.controlEtag !== undefined ? { controlEtag: payload.controlEtag } : {}),
          ...(payload.expectedDraftRevision !== undefined
            ? { expectedDraftRevision: payload.expectedDraftRevision }
            : {}),
          ...(payload.clientEventId ? { clientEventId: payload.clientEventId } : {}),
        }),
      );
    } catch (error) {
      // Core re-checks Steer authority for `steer` and `steer_or_send`; a
      // refusal reads as "session not found", like the HTTP gate's.
      if (
        error instanceof SessionAuthorizationDeniedError ||
        error instanceof SessionAuthorizationUnavailableError
      ) {
        throw sessionAuthorizationHttpError(error);
      }
      return commandConflictResponse(c, error);
    }
    recordAcceptedApiAdmission(deps.observability, result);
    return c.json(result, 202);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/composer-draft/submit", async (c) => {
    await requireAiProcessingConsent(c, deps);
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const grant = authorization.grant;
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = parseRequestBody(
      SubmitComposerDraftRequest,
      await c.req.json().catch(() => null),
    );
    let result: Awaited<ReturnType<typeof submitComposerDraftForRequest>>;
    try {
      result = await withSiteCommandOrigin(c, grant, () =>
        submitComposerDraftForRequest(deps, grant, workspaceId, sessionId, payload, {
          authorization,
        }),
      );
    } catch (error) {
      return commandConflictResponse(c, error);
    }
    recordAcceptedApiAdmission(deps.observability, result);
    return c.json(result, 202);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/events", async (c) => {
    await requireAiProcessingConsent(c, deps);
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const grant = authorization.grant;
    const sessionId = c.req.param("sessionId");
    const event = parseRequestBody(ClientSessionEvent, await c.req.json().catch(() => null), {
      status: 422,
      message: "invalid session event",
    });
    const refinedOperation =
      event.type === "user.approvalDecision"
        ? "session.approval.write"
        : event.type === "user.humanInputResponse"
          ? "session.human_input.write"
          : null;
    if (refinedOperation) {
      try {
        await requireSessionAuthorization(deps, grant, {
          sessionId,
          operation: refinedOperation,
          surface: "http",
        });
      } catch (error) {
        throw sessionAuthorizationHttpError(error);
      }
    }
    if (event.type === "user.message") {
      let result: Awaited<ReturnType<typeof acceptSessionUserMessage>>;
      try {
        result = await withSiteCommandOrigin(c, grant, () =>
          acceptSessionUserMessage(deps, grant, workspaceId, sessionId, {
            text: event.payload.text,
            annotations: event.payload.annotations,
            modelContext: event.payload.modelContext ?? null,
            timeZone: event.payload.timeZone ?? null,
            dictationRecordingIds: event.payload.dictationRecordingIds ?? null,
            resources: event.payload.resources ?? [],
            model: event.payload.model ?? null,
            reasoningEffort: event.payload.reasoningEffort ?? null,
            latencyMode: event.payload.latencyMode ?? null,
            mcpCredentialUpdates: event.payload.mcpCredentialUpdates ?? [],
            connectionAccounts: event.payload.connectionAccounts,
            ...(event.payload.personalResourceAttachment
              ? { personalResourceAttachment: event.payload.personalResourceAttachment }
              : {}),
            authorization,
            ...(event.payload.controlEtag !== undefined
              ? { controlEtag: event.payload.controlEtag }
              : {}),
            ...(event.payload.expectedDraftRevision !== undefined
              ? { expectedDraftRevision: event.payload.expectedDraftRevision }
              : {}),
            ...(event.clientEventId ? { clientEventId: event.clientEventId } : {}),
          }),
        );
      } catch (error) {
        return commandConflictResponse(c, error);
      }
      recordAcceptedApiAdmission(deps.observability, result);
      return c.json(result.accepted, 202);
    }

    // Responses use the same header-only validation, permission and encryption
    // boundary as Send/Steer. Persistence belongs to the response transaction,
    // never a separate rotation that could commit without accepting the reply.
    const updates = event.payload.mcpCredentialUpdates ?? [];
    let mcpCredentialUpdates = [] as ReturnType<typeof validateSessionMcpCredentialUpdates>;
    if (updates.length) {
      const session = await getSession(db, workspaceId, sessionId);
      if (!session) throw new HTTPException(404, { message: "session not found" });
      mcpCredentialUpdates = validateSessionMcpCredentialUpdates({
        settings,
        grant,
        session,
        updates,
      });
    }

    if (event.type === "user.approvalDecision") {
      const { mcpCredentialUpdates: _writeOnlyCredentials, ...payload } = event.payload;
      let accepted;
      try {
        accepted = await acceptSessionApprovalDecision(db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          subjectId: grant.subjectId,
          respondedByKind: childRequiresActionRespondedByKindForGrant(grant),
          // The same rule that decides whether a message may confirm app-action
          // changes: the app's own sign-in, or an embed the deployment opted in.
          // A key, chat integration or other token with this identity can't.
          decidedBySignedInPerson:
            turnAppActionGrant({
              grant,
              authorization,
              delegatedSignInChangesEnabled:
                settings.delegatedSignInAppActionChangesEnabled === true,
              // Only `changes` is read here; nothing is frozen.
              workspaceSettings: false,
            })?.changes === "confirm",
          payload,
          mcpCredentialUpdates,
          clientEventId: event.clientEventId ?? null,
        });
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Unknown session MCP server")) {
          throw new HTTPException(422, { message: error.message });
        }
        if (error instanceof SessionApprovalAnswerError) {
          throw new HTTPException(422, { message: error.message });
        }
        const forbidden = approvalForbiddenHttpError(error);
        if (forbidden) throw forbidden;
        throw error;
      }
      if (accepted.action === "conflict") {
        // A still-undecided approval is never refused while the session
        // resumes; what is left is a decision that cannot change anything.
        throw new HTTPException(409, { message: accepted.message });
      }
      await publishDurableSessionEvents(bus, workspaceId, sessionId, accepted.events);
      const workflowId = workflowIdForSession(sessionId);
      await workflowClient.signalApprovalDecision({
        accountId: grant.accountId,
        workspaceId,
        sessionId,
        eventId: accepted.event.id,
        workflowId,
        workflowWakeRevision: accepted.workflowWakeRevision,
      });
      return c.json(accepted.event, 202);
    }

    if (event.type === "user.humanInputResponse") {
      // Secret values are write-only: split them off before anything else sees
      // the response, generate/encrypt them, and let the accept transaction
      // write them to vaults. The stored response and event get references.
      const { response, secretAnswers: rawSecretAnswers } = splitSecretAnswers(
        event.payload.response,
        event.payload.secretAnswers,
      );
      let accepted;
      let saved: Awaited<ReturnType<typeof saveAnswersInChosenVault>>["saved"] = [];
      let done = async () => {};
      try {
        // Answers for the connected vault this person chose are saved there first.
        const chosenVault = await saveAnswersInChosenVault(
          {
            db,
            encryptionKey: environmentsEncryptionKeyBytes(settings) ?? null,
            providers: vaultProviderRegistryFor(deps, { workspaceId, subjectId: grant.subjectId }),
          },
          authorization,
          { sessionId, requestId: event.payload.requestId, response, answers: rawSecretAnswers },
        );
        ({ saved, done } = chosenVault);
        const order = rawSecretAnswers.map((answer) => answer.questionId);
        const secretAnswers = [
          ...saved,
          ...prepareSecretAnswers(settings, chosenVault.remaining, "human"),
        ].sort((a, b) => order.indexOf(a.questionId) - order.indexOf(b.questionId));
        accepted = await acceptSessionHumanInputResponse(db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          requestId: event.payload.requestId,
          response,
          ...(secretAnswers.length
            ? {
                secretAnswers,
                privateSecretAnswerAuthorized: canSavePrivateSecretAnswer(authorization),
                secretWriteContext: humanSecretWriteContext({
                  accountId: grant.accountId,
                  workspaceId,
                  subjectId: grant.subjectId,
                }),
              }
            : {}),
          respondedBy: grant.subjectId,
          canonicalHumanSession: isSignedInSecretAnswerer(authorization),
          // An agent or personal key acting as the person is not the person
          // for a secret approval card.
          personSignedIn:
            authorization.canonicalManagedHumanSession || authorization.canonicalLocalHumanSession,
          respondedByKind: childRequiresActionRespondedByKindForGrant(grant),
          clientEventId: event.clientEventId ?? null,
          mcpCredentialUpdates,
        });
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Unknown session MCP server")) {
          throw new HTTPException(422, { message: error.message });
        }
        if (error instanceof SkillHumanResponseError) {
          throw new HTTPException(
            error.code === "conflict" ? 409 : error.code === "forbidden" ? 403 : 422,
            {
              message: error.message,
            },
          );
        }
        if (error instanceof HumanInputResponseValidationError) {
          throw new HTTPException(
            error.code === "HUMAN_AUTH_REQUIRED"
              ? 403
              : error.code === "SKIP_NOT_ALLOWED"
                ? 409
                : 422,
            {
              message: error.message,
            },
          );
        }
        const vaultError = isVaultError(error) ? error : vaultErrorFromDatabase(error);
        if (vaultError) {
          const body: VaultApiError = {
            error: vaultError.code,
            message: saved.length
              ? refusedAfterSaveMessage(saved, vaultError.message)
              : vaultError.message,
            ...(saved.length
              ? { details: { ...vaultError.details, code: SECRET_ANSWER_NOT_SAVED_CODE } }
              : vaultError.details
                ? { details: vaultError.details }
                : {}),
          };
          return c.json(body, VAULT_ERROR_HTTP_STATUS[vaultError.code] as ContentfulStatusCode);
        }
        throw error;
      } finally {
        await done();
      }
      if (accepted.action === "not_found") {
        throw new HTTPException(404, {
          message: "human-input request not found",
        });
      }
      await publishDurableSessionEvents(bus, workspaceId, sessionId, accepted.events);
      if (accepted.workflowWakeRevision !== null) {
        await workflowClient.signalApprovalDecision({
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          eventId: accepted.events[0]?.id ?? event.payload.requestId,
          workflowId: workflowIdForSession(sessionId),
          workflowWakeRevision: accepted.workflowWakeRevision,
        });
      }
      if (accepted.action === "conflict") {
        if (saved.length)
          throw new ApiHttpError(409, {
            code: "conflict",
            message: refusedAfterSaveMessage(saved, "this question can't be answered right now"),
            retryable: false,
            details: { code: SECRET_ANSWER_NOT_SAVED_CODE },
          });
        throw new HTTPException(409, {
          message: "human-input request is not currently actionable",
        });
      }
      return c.json(accepted.event, accepted.action === "completed" ? 200 : 202);
    }
  });
}

export function registerHumanInputRoutes(app: Hono, deps: SessionRouteDeps): void {
  const { db } = deps;
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/human-input-requests", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:read",
    );
    const sessionId = c.req.param("sessionId");
    const observedSequence = await requireSessionSequence(db, workspaceId, sessionId);
    const rawStatus = c.req.query("status");
    const status = rawStatus ? HumanInputRequestStatus.safeParse(rawStatus) : null;
    if (status && !status.success) {
      throw new HTTPException(400, {
        message: "invalid human-input request status",
      });
    }
    const requests = await listSessionHumanInputRequests(db, workspaceId, sessionId, {
      ...(status?.success ? { status: status.data } : {}),
    });
    c.header(SESSION_SEQUENCE_HEADER, String(observedSequence));
    return c.json({ requests: await projectSecretAnswerTargets(db, authorization, requests) });
  });

  app.get(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/human-input-requests/:requestId",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const authorization = await requireAccessGrantAuthorization(
        c,
        deps,
        workspaceId,
        "sessions:read",
      );
      const sessionId = c.req.param("sessionId");
      const request = await getSessionHumanInputRequest(
        db,
        workspaceId,
        sessionId,
        c.req.param("requestId"),
      );
      if (!request)
        throw new HTTPException(404, {
          message: "human-input request not found",
        });
      const [projected] = await projectSecretAnswerTargets(db, authorization, [request]);
      return c.json(projected!);
    },
  );
}
