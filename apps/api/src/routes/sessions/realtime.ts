import {
  isAzureLiveRealtimeModel,
  realtimeModelCapabilities,
  resolveOpenAiLiveModel,
  voiceSpokenStopEnabled,
} from "@opengeni/config";
import {
  ActivateCodexRealtimeConnectionRequest,
  ReleaseSessionRealtimeConnectionRequest,
  BeginSessionRealtimeRequest,
  CheckSessionRealtimeSpokenStopRequest,
  CodexRealtimeWebrtcRequest,
  EndSessionRealtimeRequest,
  type ErrorCode,
  PrepareSessionRealtimeConnectionRequest,
  RenewSessionRealtimeRequest,
  type SessionRealtimeStopInstruction,
  SessionRealtimeWebsocketRequest,
  SyncSessionRealtimeLedgerRequest,
  ReportSessionRealtimeSpokenStopRequest,
  type SessionRealtimeModel,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  RealtimeVoiceUnavailableError,
  TranscriptionBillingRefusedError,
  createRealtimeVoiceBilling,
  externalContinuationCommitAuthorizer,
  freezeSessionRealtimeConnectionAccounts,
  grantFromLimitedCredential,
  prepareExternalLinkTurnAdmission,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  resolveRealtimeDelegationAdmission,
  resolveTurnAppActionGrant,
  settingsWithInferenceResidency,
  workflowIdForSession,
} from "@opengeni/core";
import {
  type CreditDebitAttribution,
  type Database,
  SessionRealtimeConflictError,
  activateSessionRealtimeConnectionInTransaction,
  releaseSessionRealtimeConnectionInTransaction,
  beginSessionRealtimeInTransaction,
  claimSessionRealtimeConnectionInTransaction,
  completeSessionRealtimeConnectionInTransaction,
  endSessionRealtimeInTransaction,
  failSessionRealtimeConnectionInTransaction,
  getSessionEvent,
  loadSessionRealtimeBillingFacts,
  renewSessionRealtimeInTransaction,
  requireWorkspace,
  syncSessionRealtimeLedgerInTransaction,
  withWorkspaceRls,
  withWorkspaceSessionActivityRls,
  workspaceControlRequestLockTimeoutMs,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import { InferenceRegionRestrictedError } from "@opengeni/runtime/model-call";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { creditDebitAttributionForGrant } from "../../access-grant-rls";
import { buildSessionAzureLiveBroker } from "../../azure-live";
import {
  CodexRealtimeBrokerError,
  buildSessionCodexRealtimeBroker,
  codexRealtimeFailureLogAttributes,
} from "../../codex-realtime";
import { INSTANT_CONNECT_RATE_LIMIT, observeInstantConnect } from "../../gpt-live-instant-connect";
import { ApiHttpError } from "../../http/api-error";
import {
  isNativeIosRequest,
  purchaseRefusalMessage,
} from "../../http/native-purchase-presentation";
import { parseRequestBody } from "../../http/request-body";
import { createConnectionRateLimiter } from "../../mcp/connection-rate-limit";
import {
  buildSessionOpenAiLiveBroker,
  prepareSessionOpenAiLiveConnection,
} from "../../openai-live";
import {
  RealtimeWebsocketBrokerError,
  createRealtimeWebsocketConnection,
  realtimeWebsocketProvider,
} from "../../realtime-websocket";
import {
  SPOKEN_STOP_RATE_LIMIT,
  judgeSpokenStop,
  observeSpokenStopCheck,
  observeSpokenStopEnd,
} from "../../spoken-stop";
import { transcriptionBillingRefusal } from "../../transcription/billing-refusal";
import { requireAiProcessingConsent } from "../ai-processing-consent";
import type { SessionRouteDeps } from "./route-context";

export function registerRealtimeRoutes(app: Hono, deps: SessionRouteDeps): void {
  const { settings, db, bus, workflowClient } = deps;
  const realtimeVoiceBilling = createRealtimeVoiceBilling({ db, settings });

  /** Per-user budget for preparing call connections (eager, so bounded). */
  const instantConnectRateLimit = createConnectionRateLimiter(INSTANT_CONNECT_RATE_LIMIT);

  /** Per-user budget for checking words spoken over the voice. */
  const spokenStopRateLimit = createConnectionRateLimiter(SPOKEN_STOP_RATE_LIMIT);

  /**
   * Whether this call mutes the voice when the caller asks it to be quiet.
   * Reads nothing where the deployment has it off.
   */
  const spokenStopOn = async (
    accountId: string,
    workspaceId: string,
    model: SessionRealtimeModel,
  ): Promise<boolean> => {
    if (settings.voiceSpokenStopMode === "off" || !deps.spokenStopDecisions) return false;
    if (!resolveOpenAiLiveModel(model) && !isAzureLiveRealtimeModel(model)) return false;
    const [workspaceSettings, workspace] = await Promise.all([
      settingsWithInferenceResidency(db, { accountId, workspaceId, settings }),
      requireWorkspace(db, workspaceId),
    ]);
    return voiceSpokenStopEnabled(workspaceSettings, workspace.settings);
  };

  /** For the answer that opens a connection. A call never fails over it. */
  const spokenStopField = async (
    accountId: string,
    workspaceId: string,
    model: SessionRealtimeModel,
  ): Promise<{ spokenStop?: true }> =>
    (await spokenStopOn(accountId, workspaceId, model).catch(() => false))
      ? { spokenStop: true }
      : {};

  /** Credit refusal / unavailable deployment voice as an HTTP response, else null. */
  const realtimeVoiceRefusalResponse = async (
    c: Context,
    error: unknown,
  ): Promise<Response | null> => {
    if (error instanceof TranscriptionBillingRefusedError) {
      return transcriptionBillingRefusal(c, error, "live voice", await isNativeIosRequest(c, deps));
    }
    if (error instanceof InferenceRegionRestrictedError) {
      return c.json(
        {
          error: {
            status: 422,
            code: error.code,
            message: error.message,
            retryable: false,
          },
        },
        422,
      );
    }
    if (error instanceof RealtimeVoiceUnavailableError) {
      return c.json(
        {
          error: {
            status: 409,
            code: "realtime_voice_unavailable",
            message: error.message,
            retryable: false,
            details: { reason: error.code },
          },
        },
        409,
      );
    }
    return null;
  };

  /**
   * Bill every started minute observed so far for a deployment-funded call.
   * Owner attribution only when the caller is the voice owner. A settlement
   * failure is logged and retried idempotently on the next heartbeat.
   */
  const settleRealtimeVoice = async (input: {
    grant: { subjectId: string };
    attribution: CreditDebitAttribution;
    workspaceId: string;
    sessionId: string;
    realtimeId: string;
  }) => {
    try {
      return await realtimeVoiceBilling.settle({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        realtimeId: input.realtimeId,
        callerSubjectId: input.grant.subjectId,
        attribution: input.attribution,
      });
    } catch (error) {
      console.error("realtime voice settlement failed", {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        realtimeId: input.realtimeId,
        error: errorMessage(error),
      });
      return null;
    }
  };

  const publishRealtimeMutation = async (
    accountId: string,
    workspaceId: string,
    sessionId: string,
    result: {
      eventIds: string[];
      workflowWakeRevision: number | null;
    },
  ): Promise<void> => {
    const events = (
      await Promise.all(result.eventIds.map((eventId) => getSessionEvent(db, workspaceId, eventId)))
    ).filter((event) => event !== null);
    await publishDurableSessionEvents(bus, workspaceId, sessionId, events);
    if (result.workflowWakeRevision !== null) {
      await workflowClient.wakeSessionWorkflow({
        accountId,
        workspaceId,
        sessionId,
        workflowId: workflowIdForSession(sessionId),
        wakeRevision: result.workflowWakeRevision,
      });
    }
  };

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/realtime", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    await requireAiProcessingConsent(c, deps);
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(400, { message: "invalid session id" });
    }
    const parsed = parseRequestBody(
      BeginSessionRealtimeRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "invalid session realtime request" },
    );
    try {
      await realtimeVoiceBilling.admit({
        accountId: grant.accountId,
        workspaceId,
        model: parsed.model,
        attribution: creditDebitAttributionForGrant(grant),
      });
    } catch (error) {
      const refused = await realtimeVoiceRefusalResponse(c, error);
      if (refused) return refused;
      throw error;
    }
    try {
      const result = await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) => {
        const accounts = await freezeSessionRealtimeConnectionAccounts({
          db: scopedDb as unknown as Database,
          settings,
          grant,
          workspaceId,
          sessionId,
        });
        return beginSessionRealtimeInTransaction(scopedDb, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          ownerSubjectId: grant.subjectId,
          ...parsed,
          ...accounts,
          limitedCredential: grantFromLimitedCredential(grant),
        });
      });
      await publishRealtimeMutation(grant.accountId, workspaceId, sessionId, result);
      c.header("cache-control", "private, no-store");
      return c.json({ mode: result.mode, replay: result.replay }, result.replay ? 200 : 201);
    } catch (error) {
      throw sessionRealtimeHttpError(error);
    }
  });

  app.patch(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/:realtimeId/heartbeat",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const sessionId = c.req.param("sessionId");
      const realtimeId = c.req.param("realtimeId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      if (
        !z.string().uuid().safeParse(sessionId).success ||
        !z.string().uuid().safeParse(realtimeId).success
      ) {
        throw new HTTPException(400, {
          message: "invalid realtime lifecycle id",
        });
      }
      const parsed = parseRequestBody(
        RenewSessionRealtimeRequest,
        await c.req.json().catch(() => null),
        { status: 400, message: "invalid realtime heartbeat request" },
      );
      try {
        // Settle observed minutes before renewing; out of credits keeps the
        // current lease so the call drains and ends instead of running free.
        const settlement = await settleRealtimeVoice({
          grant,
          attribution: creditDebitAttributionForGrant(grant),
          workspaceId,
          sessionId,
          realtimeId,
        });
        const stop = settlement?.stop ?? null;
        const result = await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) =>
          renewSessionRealtimeInTransaction(scopedDb, {
            workspaceId,
            sessionId,
            realtimeId,
            ownerSubjectId: grant.subjectId,
            ...parsed,
            extendLease: stop === null,
          }),
        );
        await publishRealtimeMutation(grant.accountId, workspaceId, sessionId, result);
        c.header("cache-control", "private, no-store");
        return c.json({
          mode: result.mode,
          replay: result.replay,
          ...(stop && result.mode.state === "active"
            ? {
                stop: {
                  code: stop.code,
                  message: purchaseRefusalMessage(
                    stop.code,
                    stop.message,
                    "live voice",
                    await isNativeIosRequest(c, deps),
                  ),
                  ...allowanceFields(stop),
                },
              }
            : {}),
        });
      } catch (error) {
        throw sessionRealtimeHttpError(error);
      }
    },
  );

  app.delete("/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/:realtimeId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const realtimeId = c.req.param("realtimeId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const grant = authorization.grant;
    if (
      !z.string().uuid().safeParse(sessionId).success ||
      !z.string().uuid().safeParse(realtimeId).success
    ) {
      throw new HTTPException(400, {
        message: "invalid realtime lifecycle id",
      });
    }
    const parsed = parseRequestBody(
      EndSessionRealtimeRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "invalid realtime end request" },
    );
    try {
      // What was said last still goes to the agent, with this person's access.
      const appActionGrant = await resolveTurnAppActionGrant(deps, {
        grant,
        authorization,
        workspaceId,
      });
      const result = await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) =>
        endSessionRealtimeInTransaction(scopedDb, {
          workspaceId,
          sessionId,
          realtimeId,
          ownerSubjectId: grant.subjectId,
          ownerSubjectLabel: grant.subjectLabel ?? null,
          appActionGrant,
          limitedCredential: grantFromLimitedCredential(grant),
          ...parsed,
        }),
      );
      await publishRealtimeMutation(grant.accountId, workspaceId, sessionId, result);
      await settleRealtimeVoice({
        grant,
        attribution: creditDebitAttributionForGrant(grant),
        workspaceId,
        sessionId,
        realtimeId,
      });
      c.header("cache-control", "private, no-store");
      return c.json({ mode: result.mode, replay: result.replay });
    } catch (error) {
      throw sessionRealtimeHttpError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/webrtc", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    await requireAiProcessingConsent(c, deps);
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const parsed = parseRequestBody(
      CodexRealtimeWebrtcRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid Codex realtime WebRTC request" },
    );

    c.header("cache-control", "private, no-store");
    try {
      const {
        realtimeId,
        operationId,
        browserInstanceId,
        ownerKey,
        expectedVersion,
        expectedConnectionEpoch,
        rotate,
        browserActivation,
        // Deprecated: the voice's instructions come from the session, never the client.
        instructions: _clientInstructions,
        ...providerRequest
      } = parsed;
      const claim = await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
        scopedDb.transaction(async (tx) => {
          const claimed = await claimSessionRealtimeConnectionInTransaction(
            tx as unknown as Database,
            {
              workspaceId,
              sessionId,
              realtimeId,
              operationId,
              ownerSubjectId: grant.subjectId,
              browserInstanceId,
              ownerKey,
              expectedVersion,
              expectedConnectionEpoch,
              rotate,
              promotionMode: browserActivation === "required" ? "staged" : "legacy",
            },
          );
          if (realtimeModelCapabilities(claimed.mode.model).transport !== "webrtc") {
            throw new CodexRealtimeBrokerError(
              "invalid_request",
              "This voice model does not use WebRTC negotiation",
            );
          }
          return claimed;
        }),
      );
      if (claim.replay) {
        if (
          (claim.connection.state !== "ready" && claim.connection.state !== "active") ||
          !claim.connection.sdpAnswer
        ) {
          throw new SessionRealtimeConflictError(
            "REALTIME_CONNECTION_STATE_CHANGED",
            "Realtime connection operation cannot be replayed; rotate with a new operation",
          );
        }
        const legacyActivation =
          browserActivation !== "required" && claim.connection.state === "ready"
            ? await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
                scopedDb.transaction(async (tx) =>
                  activateSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
                    workspaceId,
                    sessionId,
                    realtimeId,
                    connectionId: claim.connection.id,
                    operationId,
                    ownerSubjectId: grant.subjectId,
                    browserInstanceId,
                    ownerKey,
                    expectedVersion,
                    expectedConnectionEpoch,
                    connectionEpoch: claim.connection.connectionEpoch,
                  }),
                ),
              )
            : null;
        return c.json({
          sdp: claim.connection.sdpAnswer,
          version: "v3" as const,
          model: claim.mode.model,
          connectionId: claim.connection.id,
          connectionEpoch: claim.connection.connectionEpoch,
          startupFenceSequence: claim.connection.startupFenceSequence,
          modeVersion: legacyActivation?.mode.version ?? claim.modeVersion,
          replay: true,
          ...(await spokenStopField(grant.accountId, workspaceId, claim.mode.model)),
        });
      }
      try {
        await realtimeVoiceBilling.admit({
          accountId: grant.accountId,
          workspaceId,
          model: claim.mode.model,
          attribution: creditDebitAttributionForGrant(grant),
        });
      } catch (error) {
        const refused = await realtimeVoiceRefusalResponse(c, error);
        await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
          scopedDb.transaction(async (tx) =>
            failSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
              workspaceId,
              sessionId,
              realtimeId,
              connectionId: claim.connection.id,
              operationId,
              connectionEpoch: claim.connection.connectionEpoch,
              failureCode:
                error instanceof InferenceRegionRestrictedError ? error.code : "billing_refused",
            }),
          ),
        ).catch(() => undefined);
        if (!refused) throw error;
        return refused;
      }
      const broker = resolveOpenAiLiveModel(claim.mode.model)
        ? buildSessionOpenAiLiveBroker(
            db,
            settings,
            { accountId: grant.accountId, workspaceId, sessionId, subjectId: grant.subjectId },
            claim.mode.model,
            deps.codexFetch,
            { onTicket: (outcome) => observeInstantConnect(deps.observability, outcome) },
          )
        : isAzureLiveRealtimeModel(claim.mode.model)
          ? buildSessionAzureLiveBroker(
              db,
              settings,
              { accountId: grant.accountId, workspaceId, sessionId },
              claim.mode.model,
              deps.codexFetch,
            )
          : buildSessionCodexRealtimeBroker(
              db,
              settings,
              { accountId: grant.accountId, workspaceId, sessionId },
              deps.codexFetch,
              {
                onTiming: (realtimeSetupPhase, durationMs) =>
                  deps.observability?.info("Realtime setup phase completed", {
                    realtimeSetupPhase,
                    durationMs: Math.round(durationMs),
                  }),
                onConnectionRefused: (refusal) =>
                  deps.observability?.warn(
                    "Realtime WebRTC connection refused; trying the next connected subscription",
                    codexRealtimeFailureLogAttributes(refusal),
                  ),
              },
            );
      try {
        if (
          providerRequest.dataChannelId !== undefined &&
          !resolveOpenAiLiveModel(claim.mode.model)
        ) {
          // Only GPT-Live on the OpenAI API takes a pre-negotiated data
          // channel (its broker decides per region).
          throw new CodexRealtimeBrokerError(
            "invalid_request",
            "This voice model does not take a pre-negotiated data channel",
          );
        }
        const [answer, spokenStop] = await Promise.all([
          broker({
            request: providerRequest,
            signal: c.req.raw.signal,
          }),
          spokenStopField(grant.accountId, workspaceId, claim.mode.model),
        ]);
        const completed = await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
          scopedDb.transaction(async (tx) =>
            completeSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
              workspaceId,
              sessionId,
              realtimeId,
              connectionId: claim.connection.id,
              operationId,
              connectionEpoch: claim.connection.connectionEpoch,
              sdpAnswer: answer.sdp,
            }),
          ),
        );
        const legacyActivation =
          browserActivation !== "required"
            ? await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
                scopedDb.transaction(async (tx) =>
                  activateSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
                    workspaceId,
                    sessionId,
                    realtimeId,
                    connectionId: completed.connection.id,
                    operationId,
                    ownerSubjectId: grant.subjectId,
                    browserInstanceId,
                    ownerKey,
                    expectedVersion,
                    expectedConnectionEpoch,
                    connectionEpoch: completed.connection.connectionEpoch,
                  }),
                ),
              )
            : null;
        await settleRealtimeVoice({
          grant,
          attribution: creditDebitAttributionForGrant(grant),
          workspaceId,
          sessionId,
          realtimeId,
        });
        return c.json({
          ...answer,
          connectionId: completed.connection.id,
          connectionEpoch: completed.connection.connectionEpoch,
          startupFenceSequence: completed.connection.startupFenceSequence,
          modeVersion: legacyActivation?.mode.version ?? claim.modeVersion,
          replay: false,
          ...spokenStop,
        });
      } catch (error) {
        if (error instanceof CodexRealtimeBrokerError) {
          await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
            scopedDb.transaction(async (tx) =>
              failSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
                workspaceId,
                sessionId,
                realtimeId,
                connectionId: claim.connection.id,
                operationId,
                connectionEpoch: claim.connection.connectionEpoch,
                failureCode: error.reason,
              }),
            ),
          ).catch(() => undefined);
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof SessionRealtimeConflictError) {
        throw sessionRealtimeHttpError(error);
      }
      if (!(error instanceof CodexRealtimeBrokerError)) throw error;
      const failure = codexRealtimeHttpFailure(error);
      // Told that a replacement can't be retried, SDKs released before this
      // refusal had its own reason stop, but keep the microphone on until the
      // person hangs up. Retrying, they end the call by themselves after three
      // minutes. Newer ones end it at once from `details.reason`.
      const refusedReplacement =
        parsed.rotate && error.reason === "invalid_request" && error.providerStatus !== null;
      deps.observability?.warn(
        "Realtime WebRTC negotiation rejected",
        codexRealtimeFailureLogAttributes(error),
      );
      return c.json(
        {
          error: {
            status: failure.status,
            code: failure.code,
            message: error.message,
            retryable: failure.retryable || refusedReplacement,
            details: {
              reason: error.reason,
              ...(error.providerStatus === null ? {} : { providerStatus: error.providerStatus }),
              ...(error.retryAfterSeconds === null
                ? {}
                : { retryAfterSeconds: error.retryAfterSeconds }),
            },
          },
        },
        failure.status,
      );
    }
  });

  /**
   * Prepare (or refresh) a WebRTC connection for a call the caller is likely
   * to start (OpenAI Instant Connect), so starting it makes no provider
   * request. Nothing starts, is recorded or billed here: the provider's answer
   * stays sealed in the returned ticket until the call starts with it as
   * `connectionTicket`. Admission is checked now only so a call that would be
   * refused prepares nothing.
   */
  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/webrtc/connections",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const sessionId = c.req.param("sessionId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      await requireAiProcessingConsent(c, deps);
      if (!z.string().uuid().safeParse(sessionId).success) {
        throw new HTTPException(404, { message: "session not found" });
      }
      const parsed = parseRequestBody(
        PrepareSessionRealtimeConnectionRequest,
        await c.req.json().catch(() => null),
        { status: 422, message: "invalid realtime connection request" },
      );
      c.header("cache-control", "private, no-store");
      const retryAfterSeconds = instantConnectRateLimit.admit(
        `${grant.accountId}:${grant.subjectId}`,
      );
      if (retryAfterSeconds > 0) {
        observeInstantConnect(deps.observability, "rate_limited");
        c.header("retry-after", String(retryAfterSeconds));
        return c.json(
          {
            error: {
              status: 429,
              code: "rate_limited",
              message: "Too many call connections prepared; try again shortly",
              retryable: true,
              details: { retryAfterSeconds },
            },
          },
          429,
        );
      }
      try {
        await realtimeVoiceBilling.admit({
          accountId: grant.accountId,
          workspaceId,
          model: parsed.model,
          attribution: creditDebitAttributionForGrant(grant),
        });
      } catch (error) {
        const refused = await realtimeVoiceRefusalResponse(c, error);
        if (refused) return refused;
        throw error;
      }
      try {
        if (!resolveOpenAiLiveModel(parsed.model)) {
          throw new CodexRealtimeBrokerError(
            "invalid_request",
            "This voice model cannot prepare a connection in advance",
          );
        }
        const prepared = await prepareSessionOpenAiLiveConnection(
          db,
          settings,
          { accountId: grant.accountId, workspaceId, sessionId, subjectId: grant.subjectId },
          {
            model: parsed.model,
            sdp: parsed.sdp,
            dataChannelId: parsed.dataChannelId,
            ticket: parsed.ticket,
            signal: c.req.raw.signal,
            ...(deps.codexFetch ? { fetch: deps.codexFetch } : {}),
          },
        );
        observeInstantConnect(deps.observability, parsed.ticket ? "refreshed" : "prepared");
        return c.json({ ticket: prepared.ticket, expiresAt: prepared.expiresAt.toISOString() });
      } catch (error) {
        if (!(error instanceof CodexRealtimeBrokerError)) throw error;
        observeInstantConnect(deps.observability, "failed");
        const failure = codexRealtimeHttpFailure(error);
        deps.observability?.warn(
          "Realtime WebRTC connection preparation rejected",
          codexRealtimeFailureLogAttributes(error),
        );
        return c.json(
          {
            error: {
              status: failure.status,
              code: failure.code,
              message: error.message,
              retryable: failure.retryable,
              details: {
                reason: error.reason,
                ...(error.providerStatus === null ? {} : { providerStatus: error.providerStatus }),
              },
            },
          },
          failure.status,
        );
      }
    },
  );

  /**
   * Open (or rotate) the provider WebSocket of an active realtime mode: claim
   * the connection, admit billing, mint the provider client secret, and record
   * the connection before the browser opens the socket itself. One handler
   * serves every WebSocket provider; the older per-provider paths stay as
   * aliases for clients loaded before the unified path existed.
   */
  const negotiateRealtimeWebsocket = async (c: Context) => {
    const workspaceId = c.req.param("workspaceId") ?? "";
    const sessionId = c.req.param("sessionId") ?? "";
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    await requireAiProcessingConsent(c, deps);
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const parsed = parseRequestBody(
      SessionRealtimeWebsocketRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid realtime WebSocket request" },
    );
    c.header("cache-control", "private, no-store");
    const {
      realtimeId,
      operationId,
      browserInstanceId,
      ownerKey,
      expectedVersion,
      expectedConnectionEpoch,
      rotate,
      language,
      voiceSettings,
    } = parsed;
    let claim: Awaited<ReturnType<typeof claimSessionRealtimeConnectionInTransaction>> | null =
      null;
    let provider: ReturnType<typeof realtimeWebsocketProvider> = null;
    let connectionCompleted = false;
    try {
      claim = await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
        scopedDb.transaction(async (tx) =>
          claimSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
            workspaceId,
            sessionId,
            realtimeId,
            operationId,
            ownerSubjectId: grant.subjectId,
            browserInstanceId,
            ownerKey,
            expectedVersion,
            expectedConnectionEpoch,
            rotate,
            promotionMode: "staged",
          }),
        ),
      );
      if (claim.replay) {
        throw new SessionRealtimeConflictError(
          "REALTIME_CONNECTION_STATE_CHANGED",
          "Realtime client secrets are single-use; reconnect with a new operation",
        );
      }
      provider = realtimeWebsocketProvider(claim.mode.model);
      if (!provider) {
        throw new RealtimeWebsocketBrokerError(
          "model_unavailable",
          "This voice model does not use a WebSocket connection",
        );
      }
      await realtimeVoiceBilling.admit({
        accountId: grant.accountId,
        workspaceId,
        model: claim.mode.model,
        attribution: creditDebitAttributionForGrant(grant),
      });
      const connection = await createRealtimeWebsocketConnection({
        db,
        settings,
        accountId: grant.accountId,
        workspaceId,
        sessionId,
        model: claim.mode.model,
        language,
        voiceSettings,
        fetchImpls: {
          "ai-gateway": deps.codexFetch,
          supergrok: deps.xaiFetch,
          elevenlabs: deps.codexFetch,
        },
      });
      const claimed = claim;
      const completed = await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
        scopedDb.transaction(async (tx) =>
          completeSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
            workspaceId,
            sessionId,
            realtimeId,
            connectionId: claimed.connection.id,
            operationId,
            connectionEpoch: claimed.connection.connectionEpoch,
            sdpAnswer: `${connection.provider}-client-secret-minted`,
          }),
        ),
      );
      connectionCompleted = true;
      // Finish the first-minute settlement before returning the usable connection.
      // A heartbeat may never arrive; do not detach this debit from the request.
      await settleRealtimeVoice({
        grant,
        attribution: creditDebitAttributionForGrant(grant),
        workspaceId,
        sessionId,
        realtimeId,
      });
      const { provider: _provider, ...answer } = connection;
      return c.json({
        ...answer,
        connectionId: completed.connection.id,
        connectionEpoch: completed.connection.connectionEpoch,
        startupFenceSequence: completed.connection.startupFenceSequence,
        modeVersion: claimed.modeVersion,
        // The prior conversation travels in the provider's instructions;
        // clients from earlier releases still read this list.
        initialItems: [],
        replay: false as const,
      });
    } catch (error) {
      if (claim !== null && !claim.replay && !connectionCompleted) {
        const claimed = claim;
        await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
          scopedDb.transaction(async (tx) =>
            failSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
              workspaceId,
              sessionId,
              realtimeId,
              connectionId: claimed.connection.id,
              operationId,
              connectionEpoch: claimed.connection.connectionEpoch,
              failureCode:
                error instanceof RealtimeWebsocketBrokerError
                  ? error.code
                  : error instanceof InferenceRegionRestrictedError
                    ? error.code
                    : error instanceof TranscriptionBillingRefusedError ||
                        error instanceof RealtimeVoiceUnavailableError
                      ? "billing_refused"
                      : `${provider?.id ?? "websocket"}_error`,
            }),
          ),
        ).catch(() => undefined);
      }
      const refused = await realtimeVoiceRefusalResponse(c, error);
      if (refused) return refused;
      if (error instanceof SessionRealtimeConflictError) throw sessionRealtimeHttpError(error);
      if (!(error instanceof RealtimeWebsocketBrokerError)) throw error;
      const status =
        error.code === "credential_unavailable" || error.code === "voice_unavailable" ? 409 : 502;
      return c.json(
        {
          error: {
            status,
            code: `${provider?.errorCodePrefix ?? "REALTIME"}_${error.code.toUpperCase()}`,
            message: error.message,
            retryable: error.code === "provider_error",
            // The provider-neutral reason, which clients word in their own language.
            details: { reason: error.code },
          },
        },
        status,
      );
    }
  };

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/websocket",
    negotiateRealtimeWebsocket,
  );

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/gateway",
    negotiateRealtimeWebsocket,
  );

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/supergrok",
    negotiateRealtimeWebsocket,
  );

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/:realtimeId/connections/:connectionId/activate",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const sessionId = c.req.param("sessionId");
      const realtimeId = c.req.param("realtimeId");
      const connectionId = c.req.param("connectionId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      await requireAiProcessingConsent(c, deps);
      if (
        !z.string().uuid().safeParse(sessionId).success ||
        !z.string().uuid().safeParse(realtimeId).success ||
        !z.string().uuid().safeParse(connectionId).success
      ) {
        throw new HTTPException(400, {
          message: "invalid realtime connection id",
        });
      }
      const parsed = parseRequestBody(
        ActivateCodexRealtimeConnectionRequest,
        await c.req.json().catch(() => null),
        { status: 422, message: "invalid realtime connection activation" },
      );
      try {
        const result = await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
          scopedDb.transaction(async (tx) =>
            activateSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
              workspaceId,
              sessionId,
              realtimeId,
              connectionId,
              ownerSubjectId: grant.subjectId,
              ...parsed,
            }),
          ),
        );
        c.header("cache-control", "private, no-store");
        return c.json({ mode: result.mode, replay: result.replay });
      } catch (error) {
        throw sessionRealtimeHttpError(error);
      }
    },
  );

  /**
   * The owner dropped a negotiated replacement without using it. Closing its
   * connection at once keeps the provider cost recorded for it accurate; the
   * caller pays nothing for the overlap whether or not this arrives.
   */
  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/:realtimeId/connections/:connectionId/release",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const sessionId = c.req.param("sessionId");
      const realtimeId = c.req.param("realtimeId");
      const connectionId = c.req.param("connectionId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      if (
        ![sessionId, realtimeId, connectionId].every(
          (id) => z.string().uuid().safeParse(id).success,
        )
      ) {
        throw new HTTPException(400, { message: "invalid realtime connection id" });
      }
      const parsed = parseRequestBody(
        ReleaseSessionRealtimeConnectionRequest,
        await c.req.json().catch(() => null),
        { status: 422, message: "invalid realtime connection release" },
      );
      try {
        const result = await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
          scopedDb.transaction(async (tx) =>
            releaseSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
              workspaceId,
              sessionId,
              realtimeId,
              connectionId,
              ownerSubjectId: grant.subjectId,
              ...parsed,
            }),
          ),
        );
        c.header("cache-control", "private, no-store");
        return c.json({ mode: result.mode, replay: result.replay });
      } catch (error) {
        throw sessionRealtimeHttpError(error);
      }
    },
  );

  /**
   * Whether words the caller spoke over the voice only ask it to be quiet. Only
   * for the call's owner while it runs. The words are not logged or stored.
   */
  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/:realtimeId/spoken-stop",
    async (c) => {
      const { workspaceId, sessionId, realtimeId } = c.req.param();
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      await requireAiProcessingConsent(c, deps);
      requireRealtimeIds(sessionId, realtimeId);
      const words = parseRequestBody(
        CheckSessionRealtimeSpokenStopRequest,
        await c.req.json().catch(() => null),
        { status: 422, message: "invalid spoken stop check" },
      );
      c.header("cache-control", "private, no-store");
      const call = await loadSessionRealtimeBillingFacts(db, {
        workspaceId,
        sessionId,
        realtimeId,
      });
      const service = deps.spokenStopDecisions;
      if (
        !service ||
        call?.state !== "active" ||
        call.ownerSubjectId !== grant.subjectId ||
        !(await spokenStopOn(grant.accountId, workspaceId, call.model))
      ) {
        throw new HTTPException(404, { message: "spoken stop is not available on this call" });
      }
      const retryAfterSeconds = spokenStopRateLimit.admit(`${grant.accountId}:${grant.subjectId}`);
      if (retryAfterSeconds > 0) {
        observeSpokenStopCheck(deps.observability, "rate_limited");
        c.header("retry-after", String(retryAfterSeconds));
        throw new ApiHttpError(429, {
          code: "limit_exceeded",
          message: "Too many spoken stop checks; try again shortly",
          retryable: true,
          details: { retryAfterSeconds },
        });
      }
      const startedAt = performance.now();
      try {
        const stop = await judgeSpokenStop(
          service,
          {
            grant,
            accountId: grant.accountId,
            workspaceId,
            subjectId: grant.subjectId,
            requestId: crypto.randomUUID(),
            signal: c.req.raw.signal,
          },
          words,
        );
        observeSpokenStopCheck(
          deps.observability,
          stop ? "stop" : "other",
          performance.now() - startedAt,
        );
        return c.json({ stop });
      } catch {
        // The provider's own text may repeat the words, so nothing of it is kept.
        observeSpokenStopCheck(deps.observability, "failed", performance.now() - startedAt);
        throw new ApiHttpError(502, {
          code: "upstream_unavailable",
          message: "The words could not be checked",
          retryable: true,
        });
      }
    },
  );

  /** Count one finished mute after a spoken stop. */
  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/:realtimeId/spoken-stop/ended",
    async (c) => {
      const { workspaceId, sessionId, realtimeId } = c.req.param();
      await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      requireRealtimeIds(sessionId, realtimeId);
      const mute = parseRequestBody(
        ReportSessionRealtimeSpokenStopRequest,
        await c.req.json().catch(() => null),
        { status: 422, message: "invalid spoken stop report" },
      );
      if (settings.voiceSpokenStopMode !== "off") observeSpokenStopEnd(deps.observability, mute);
      return c.body(null, 204);
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/:realtimeId/sync",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const sessionId = c.req.param("sessionId");
      const realtimeId = c.req.param("realtimeId");
      const authorization = await requireAccessGrantAuthorization(
        c,
        deps,
        workspaceId,
        "sessions:control",
      );
      const grant = authorization.grant;
      await requireAiProcessingConsent(c, deps);
      // Sync only reads membership. Use the shared fence throughout, including
      // linked delegation: a provisioning read would lock the member row before
      // the session, while a personal machine claim checks it after the session.
      const membership = { membershipFence: "shared" } as const;
      const beforeCommit = externalContinuationCommitAuthorizer(authorization, membership);
      const captureLinked = prepareExternalLinkTurnAdmission(authorization, membership);
      if (
        !z.string().uuid().safeParse(sessionId).success ||
        !z.string().uuid().safeParse(realtimeId).success
      ) {
        throw new HTTPException(400, { message: "invalid realtime ledger id" });
      }
      const parsed = parseRequestBody(
        SyncSessionRealtimeLedgerRequest,
        await c.req.json().catch(() => null),
        { status: 422, message: "invalid realtime ledger sync request" },
      );
      try {
        // Decided before the transaction, like a typed message's model.
        const delegationAdmission = parsed.entries?.some(
          (entry) => entry.kind === "delegation_call",
        )
          ? await resolveRealtimeDelegationAdmission(deps, authorization, {
              workspaceId,
              sessionId,
              ...(captureLinked
                ? { captureTurnAuthority: (tx, turnId) => captureLinked(tx, sessionId, turnId) }
                : {}),
            })
          : undefined;
        const result = await withWorkspaceSessionActivityRls(
          db,
          workspaceId,
          async (scopedDb) => {
            // Acquire origin authority before inference/session locks. A deferred
            // realtime session has no initial worker turn; capture its exact
            // linked actor when the ledger actually admits ordinary agent work.
            await beforeCommit?.(scopedDb as unknown as Database);
            return syncSessionRealtimeLedgerInTransaction(
              scopedDb,
              {
                workspaceId,
                sessionId,
                realtimeId,
                ownerSubjectId: grant.subjectId,
                ownerSubjectLabel: grant.subjectLabel ?? null,
                ...parsed,
                limitedCredential: grantFromLimitedCredential(grant),
                controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
              },
              { delegationAdmission },
            );
          },
          undefined,
          // External reauthorization takes the organization-membership lock,
          // which precedes the tenancy fence and the canonical session prefix.
          beforeCommit ? membership.membershipFence : false,
        );
        await publishRealtimeMutation(grant.accountId, workspaceId, sessionId, result);
        c.header("cache-control", "private, no-store");
        return c.json({ accepted: result.accepted, outbound: result.outbound });
      } catch (error) {
        throw sessionRealtimeHttpError(error);
      }
    },
  );
}

function requireRealtimeIds(sessionId: string, realtimeId: string): void {
  if (
    !z.string().uuid().safeParse(sessionId).success ||
    !z.string().uuid().safeParse(realtimeId).success
  ) {
    throw new HTTPException(404, { message: "call not found" });
  }
}

function codexRealtimeHttpFailure(error: CodexRealtimeBrokerError): {
  status: ContentfulStatusCode;
  code: ErrorCode;
  retryable: boolean;
} {
  switch (error.reason) {
    case "invalid_request":
    case "incompatible":
      return { status: 422, code: "validation_failed", retryable: false };
    case "entitlement_denied":
      return { status: 403, code: "forbidden", retryable: false };
    case "rate_limited":
      return { status: 429, code: "limit_exceeded", retryable: true };
    case "timeout":
      return { status: 504, code: "upstream_unavailable", retryable: true };
    case "cancelled":
      return { status: 408, code: "upstream_unavailable", retryable: true };
    case "provider_error":
    case "invalid_provider_response":
    case "network_error":
      return { status: 502, code: "upstream_unavailable", retryable: true };
    case "subscription_disabled":
    case "credential_unavailable":
    case "reconnect_required":
      return { status: 409, code: "conflict", retryable: false };
  }
}

/**
 * Conflicts a person can hit by starting voice, in plain words. Clients word
 * them from `details.reason` (the lowercased conflict code).
 */
const SESSION_REALTIME_USER_MESSAGES: Partial<Record<string, string>> = {
  REALTIME_ACTIVE:
    "Voice is already on for this session in another tab or window. End it there, or try again in a minute.",
  CONTROL_NOT_ACTIVE: "Resume this session to start voice.",
  SESSION_CANCELLED: "This session was cancelled, so voice can't start.",
};

/** Whose allowance ended the call and when it resets, as a refused start says it. */
function allowanceFields(
  stop: Error,
): Pick<SessionRealtimeStopInstruction, "scope" | "resetsAt"> | null {
  if (!(stop instanceof TranscriptionBillingRefusedError)) return null;
  const { scope, resetsAt } = stop.details;
  return scope === "workspace" || scope === "member" ? { scope, resetsAt: resetsAt ?? null } : null;
}

export function sessionRealtimeHttpError(error: unknown): HTTPException {
  if (error instanceof HTTPException) return error;
  if (error instanceof SessionRealtimeConflictError) {
    const missing = error.code === "REALTIME_NOT_FOUND";
    return new ApiHttpError(missing ? 404 : 409, {
      code: missing ? "not_found" : "conflict",
      message: SESSION_REALTIME_USER_MESSAGES[error.code] ?? error.message,
      retryable: false,
      details: { reason: error.code.toLowerCase() },
    });
  }
  throw error;
}
