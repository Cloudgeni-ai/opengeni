import {
  resolveStreamTokenSecret,
  sandboxComputePolicy,
  sandboxWarmRateMicrosPerSecond,
} from "@opengeni/config";
import {
  type AccessGrant,
  BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX,
  COMPUTER_CONTROL_WEBSOCKET_PROTOCOL,
  ComputerActionCommand,
  ComputerActionRequest,
  ComputerNativeCallRequest,
  ComputerNativeCommand,
  type ComputerSession as ComputerSessionValue,
  ComputerSessionAttachment,
  ComputerSessionAttachmentRequest,
  ComputerSessionHeartbeatResponse,
  ComputerSessionInputPosture,
  ComputerSessionLifecycleRequest,
  ComputerSessionListResponse,
  ComputerSessionMutationResponse,
  ComputerTargetListResponse,
  CreateComputerSessionRequest,
  type CreateComputerSessionRequest as CreateComputerSessionRequestValue,
  INTERACTION_PROTOCOL_VERSION,
  InteractionActor,
  type InteractionPlacement,
  type Session,
  computerActionSecretTexts,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  requireAccessGrant,
  resolveSessionSandboxRuntime,
} from "@opengeni/core";
import {
  type ComputerSessionControlRecord,
  ComputerSessionOperationConflictError,
  ComputerSessionStateError,
  acquireLease,
  activateComputerSession,
  completeComputerSessionEnd,
  dispatchComputerSessionOperation,
  failComputerSessionOperation,
  findComputerSessionControlRecordByOperation,
  getComputerSessionControlRecord,
  getSessionAuthorityEpoch,
  interactionControllerGone,
  listComputerSessions,
  prepareComputerSessionCreate,
  prepareComputerSessionEnd,
  recordLeaseControllerDataPlaneUrl,
} from "@opengeni/db";
import {
  BrowserControlClient,
  BrowserControlProtocolError,
  BrowserControlRequestError,
  BrowserControlServerError,
  BrowserControlServerUnsupportedError,
  BrowserControlTransportError,
  BrowserControlUnsupportedError,
  ComputerFrameEvidenceMismatchError,
  buildStreamUrl,
  mintStreamToken,
  provisionBrowserControlClient,
  renewSandboxProviderExpiration,
} from "@opengeni/runtime/sandbox";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { attachedBrowserViewer } from "../attached-browser-viewer";
import {
  deriveBrowserControllerAdminToken,
  deriveComputerSessionControllerTokens,
  deriveComputerViewGrantToken,
} from "../browser-controller-authority";
import {
  captureZoomedComputerFrame,
  parseComputerFrameRegionQuery,
  parseComputerFrameSizeQuery,
  translateZoomedComputerAction,
} from "../computer-frame-zoom";
import { controllerCachedUrlIsUsable, withCachedController } from "../controller-data-plane";
import {
  recordSourcePlacementMove,
  retireFormerPlacementControllers,
  retireSourceFormerPlacements,
} from "../former-placement-retirement";
import { validateInteractionRequestOrigin } from "../http/cors";
import { requireInteractionAttachmentAccess } from "../http/interaction-attachment";
import { interactionControlApiError } from "../http/interaction-control-error";
import { parseRequestBody } from "../http/request-body";
import { withoutRequestIdleTimeout } from "../http/request-idle-timeout";
import {
  filterInteractionSessionsForGrant,
  parseInteractionSessionListQuery,
} from "../interaction-agent-access";
import { requirePlacementAcceptsSecretValues } from "../interaction-agent-version";
import {
  createInteractionFrameProxyAttachment,
  placementUsesInteractionFrameProxy,
} from "../interaction-frame-proxy";
import { withInteractionHolderHeartbeat } from "../interaction-holder-heartbeat";
import {
  observeComputerActionResult,
  observeComputerFrameEvidenceMismatch,
  observeLifecycleControllerFailure,
  observeLifecycleResult,
} from "../interaction-metrics";
import {
  type InteractionSecretsPort,
  collectStringsDeep,
  resolveInteractionSecretValues,
} from "../interaction-secrets";
import {
  sandboxActingPerson,
  sandboxComputeRefusal,
  sandboxComputeStandingFallbackObserver,
} from "../sandbox/compute-bounds";
import { computerCursorIdentity } from "./computer-cursor-identity";
import {
  type ActiveComputerControllers,
  type ComputerPlacements,
  controllerOnlySession,
  createActiveComputerControllers,
  createComputerPlacements,
} from "./computer-sessions/controllers";
import {
  captureModelComputerFrame,
  computerScreenshotResponse,
  validateComputerFrameForApi,
} from "./computer-sessions/frames";
import {
  type ComputerPlacement,
  MODEL_COMPUTER_FRAME_MAX_BYTES,
  authorizeSourceSession,
  computerRouteError,
  controllerAuthorityRoot,
  controllerRequestTracking,
  interactionHolderId,
  nativeControllerAuthority,
  requireSourceSession,
  requireUuidParam,
} from "./computer-sessions/requests";

function registerComputerCollectionRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: ComputerPlacements,
): void {
  const { withComputerPlacement, cacheComputerControllerPlacement, releaseInteractionHolder } =
    placements;
  app.get("/v1/workspaces/:workspaceId/computer-sessions", async (context) => {
    const workspaceId = context.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:read");
    // Reading a list changes nothing. A Desktop, and a browser that shares its
    // controller, on a machine its chat has moved away from keeps running
    // there, so the chat can move back and continue; only its End retires it.
    const listed = await listComputerSessions(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      ...parseInteractionSessionListQuery(context.req.query()),
    });
    return context.json(
      ComputerSessionListResponse.parse({
        ...listed,
        sessions: await filterInteractionSessionsForGrant(deps, grant, listed.sessions),
      }),
    );
  });

  app.get("/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId", async (context) => {
    const workspaceId = context.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:read");
    const computerSessionId = requireUuidParam(context, "computerSessionId");
    try {
      const record = await getComputerSessionControlRecord(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        computerSessionId,
      });
      await authorizeSourceSession(deps, grant, record.sourceSessionId, "session.read");
      return context.json(record.session);
    } catch (error) {
      throw computerRouteError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/computer-sessions", async (context) => {
    const workspaceId = context.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:control");
    const request = await parseJsonBody(context, CreateComputerSessionRequest);
    const startedAtMs = performance.now();
    await authorizeSourceSession(deps, grant, request.sessionId, "session.control");
    const origin = requestOrigin(context, deps.settings);
    const authority = controllerAuthorityRoot(deps);
    let prepared: Awaited<ReturnType<typeof prepareComputerSessionCreate>> | null = null;

    try {
      const existing = await findComputerSessionControlRecordByOperation(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        operationId: request.operationId,
      });
      if (existing && existing.sourceSessionId !== request.sessionId) {
        throw new ComputerSessionOperationConflictError(
          "ComputerSession create operation belongs to another source session",
        );
      }
      if (existing) assertCreateReplay(request, existing.session);
      prepared = existing
        ? await prepareComputerSessionCreate(
            deps.db,
            computerCreateInput(grant, workspaceId, request, existing.session.placement),
          )
        : null;
      if (prepared && isTerminalOperation(prepared.operation.state)) {
        const parsed = ComputerSessionMutationResponse.parse(prepared);
        observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
        return context.json(parsed, 200);
      }

      const sourceSession = await requireSourceSession(deps, workspaceId, request.sessionId);
      const response = await withComputerPlacement(
        sourceSession,
        grant,
        existing?.session.placement ?? request.placement ?? null,
        existing?.deviceWorkspaceId ?? null,
        existing?.session.controller?.placementInstanceId ?? null,
        "computer.create",
        context.req.raw.signal,
        async (placement) => {
          if (!prepared) {
            prepared = await prepareComputerSessionCreate(
              deps.db,
              computerCreateInput(
                grant,
                workspaceId,
                request,
                placement.placement,
                placement.attachedDeviceWorkspaceId,
              ),
            );
          }
          if (isTerminalOperation(prepared.operation.state)) return prepared;

          const interactionHeld = await ensureInteractionHolder(
            grant,
            sourceSession,
            prepared.session.id,
            placement,
            context.req.raw.signal,
          );
          const record = await ensureDispatchedGeneration(
            grant,
            workspaceId,
            prepared.session.id,
            request.operationId,
            placement.placementInstanceId,
          ).catch(async (error: unknown) => {
            if (interactionHeld) {
              await releaseInteractionHolder(
                grant,
                workspaceId,
                prepared!.session.id,
                placement.placement,
              ).catch(() => undefined);
            }
            throw error;
          });
          const preparedSession = prepared.session;
          const controllerGeneration = requireOperationGeneration(record);
          const adminToken = deriveBrowserControllerAdminToken({
            rootSecret: authority,
            accountId: grant.accountId,
            workspaceId,
            placement: placement.placement,
            placementInstanceId: placement.placementInstanceId,
          });
          const tokens = deriveComputerSessionControllerTokens({
            rootSecret: authority,
            accountId: grant.accountId,
            workspaceId,
            computerSessionId: prepared.session.id,
            placement: placement.placement,
            placementInstanceId: placement.placementInstanceId,
            controllerGeneration,
            tokenGeneration: record.tokenGeneration,
          });
          let physical;
          try {
            // The heartbeat covers everything after dispatch, including
            // provisioning the controller, so a slow machine never lets the
            // transition expire while this request is still working on it.
            physical = await withInteractionHolderHeartbeat(
              deps,
              {
                grant,
                workspaceId,
                sandboxGroupId:
                  placement.placement.kind === "sandbox_group"
                    ? placement.placement.sandboxGroupId
                    : null,
                holderId: interactionHolderId(preparedSession.id),
                operationId: request.operationId,
                resourceId: preparedSession.id,
                controllerGeneration,
              },
              async () =>
                await withComputerCreationController(
                  grant,
                  workspaceId,
                  placement,
                  adminToken,
                  origin,
                  async (client) =>
                    await client.createComputerSession({
                      computerSessionId: preparedSession.id,
                      cursorIdentity: await computerCursorIdentity(deps, grant, sourceSession),
                      controllerGeneration,
                      tokenGeneration: record.tokenGeneration,
                      ...tokens,
                    }),
                ),
            );
            await cacheComputerControllerPlacement(grant, workspaceId, placement).catch(
              () => placement,
            );
          } catch (error) {
            const retryableRequestFailure =
              error instanceof BrowserControlRequestError &&
              error.retryable &&
              error.error.code !== "machine_locked";
            const outcomeUnknown =
              error instanceof BrowserControlProtocolError ||
              error instanceof BrowserControlTransportError ||
              isAbort(error);
            const rethrowAfterFailure =
              error instanceof BrowserControlTransportError ||
              retryableRequestFailure ||
              isAbort(error);
            const failed = await failComputerSessionOperation(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              operationId: request.operationId,
              computerSessionId: preparedSession.id,
              ...(outcomeUnknown ? { state: "outcome_unknown" as const } : {}),
              error: interactionFailure(error),
            });
            if (interactionHeld && !outcomeUnknown) {
              await releaseInteractionHolder(
                grant,
                workspaceId,
                prepared.session.id,
                placement.placement,
              ).catch(() => undefined);
            }
            if (rethrowAfterFailure) throw error;
            observeLifecycleControllerFailure(deps.observability, "computer.create", error);
            return failed;
          }
          // These facts come from the physical adapter after its native helper
          // and seat are live. The API never guesses a platform or display.
          return await activateComputerSession(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            operationId: request.operationId,
            computerSessionId: preparedSession.id,
            controller: {
              controllerId: "opengeni-browserd",
              controllerGeneration,
              placementInstanceId: placement.placementInstanceId,
            },
            platform: physical.platform,
            adapter: physical.adapter,
            seatId: physical.seatId,
            displayId: physical.displayId,
            capabilities: physical.capabilities,
          });
        },
      );
      const parsed = ComputerSessionMutationResponse.parse(response);
      observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
      return context.json(
        parsed,
        parsed.operation.state === "completed" && !parsed.operation.replayed ? 201 : 200,
      );
    } catch (error) {
      if (prepared) {
        // A concurrent dispatch owns its exact binding, even if this request's
        // placement failed. Settle only the still-undispatched create receipt.
        await failComputerSessionOperation(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          operationId: request.operationId,
          computerSessionId: prepared.session.id,
          onlyIfPreparedCreate: true,
          error: interactionFailure(error),
        }).catch(() => undefined);
      }
      throw computerRouteError(error, "open");
    }
  });

  async function withComputerCreationController<T>(
    grant: AccessGrant,
    workspaceId: string,
    placement: ComputerPlacement,
    adminToken: string,
    origin: string | null,
    operation: (client: BrowserControlClient) => Promise<T>,
  ): Promise<T> {
    const cachedUrl = placement.lease?.controllerDataPlaneUrl;
    const sandboxGroupId =
      placement.placement.kind === "sandbox_group" ? placement.placement.sandboxGroupId : null;
    return await withCachedController({
      cachedUrl:
        sandboxGroupId && cachedUrl && controllerCachedUrlIsUsable(cachedUrl) ? cachedUrl : null,
      createCachedClient: (url) =>
        new BrowserControlClient(controllerOnlySession(url), {
          adminToken,
          ...controllerRequestTracking(placement),
        }),
      prepareCachedClient: async (client) => {
        if (origin) await client.addAllowedOrigins([origin]);
      },
      invalidateCachedUrl: async () => {
        if (!sandboxGroupId || !placement.lease) return;
        await recordLeaseControllerDataPlaneUrl(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          sandboxGroupId,
          expectedEpoch: placement.lease.leaseEpoch,
          expectedInstanceId: placement.placementInstanceId,
          controllerDataPlaneUrl: null,
        });
      },
      provisionClient: async () => {
        const { client } = await provisionBrowserControlClient(placement.session, {
          adminToken,
          nativeAuthority: nativeControllerAuthority(workspaceId, placement),
          ...(origin ? { allowedOrigins: [origin] } : {}),
          ...controllerRequestTracking(placement),
        });
        return client;
      },
      use: operation,
    });
  }

  async function ensureInteractionHolder(
    grant: AccessGrant,
    sourceSession: Session,
    computerSessionId: string,
    placement: ComputerPlacement,
    waitSignal: AbortSignal,
  ): Promise<boolean> {
    if (placement.placement.kind !== "sandbox_group") return false;
    if (!placement.lease?.instanceId) {
      throw new ComputerSessionStateError("ComputerSession lease placement is unavailable");
    }
    const sandboxRuntime = await resolveSessionSandboxRuntime(
      deps.db,
      deps.settings,
      sourceSession,
      { grant },
    );
    const acquired = await acquireLease(deps.db, {
      accountId: grant.accountId,
      workspaceId: sourceSession.workspaceId,
      sandboxGroupId: placement.placement.sandboxGroupId,
      kind: "interaction",
      holderId: interactionHolderId(computerSessionId),
      subjectId: sourceSession.id,
      backend: placement.lease.backend,
      warmBilling: {
        mode: deps.settings.sandboxWarmBillingMode,
        rateMicrosPerSecond: sandboxWarmRateMicrosPerSecond(deps.settings, placement.lease.backend),
      },
      os: placement.lease.os,
      image: sandboxRuntime.image,
      imagePolicy: "new_creates_only",
      rigVersionId: sourceSession.rigVersionId,
      leaseTtlMs: deps.settings.sandboxLeaseTtlMs,
      expectedEpoch: placement.lease.leaseEpoch,
      // The plan's compute bounds apply to a computer session's box like any
      // other holder's (a held or denied organization, a spent daily budget).
      computePolicy: sandboxComputePolicy(deps.settings),
      actingSubjectId: sandboxActingPerson(grant.subjectId),
      onComputeStandingFallback: sandboxComputeStandingFallbackObserver(deps.observability),
      waitSignal,
    }).catch((error: unknown) => {
      throw sandboxComputeRefusal(error) ?? error;
    });
    if (acquired.role === "blocked" || acquired.role === "fenced") {
      throw new ComputerSessionStateError("ComputerSession placement is transitioning; retry", {
        rejectionReason: "controller_stale",
      });
    }
    if (
      acquired.role === "spawner" ||
      acquired.lease.leaseEpoch !== placement.lease.leaseEpoch ||
      acquired.lease.instanceId !== placement.placementInstanceId
    ) {
      await releaseInteractionHolder(
        grant,
        sourceSession.workspaceId,
        computerSessionId,
        placement.placement,
      ).catch(() => undefined);
      throw new ComputerSessionStateError("ComputerSession placement fence changed; retry", {
        rejectionReason: "controller_stale",
      });
    }
    await renewSandboxProviderExpiration({
      backend: acquired.lease.backend as ApiRouteDeps["settings"]["sandboxBackend"],
      settings: deps.settings,
      instanceId: acquired.lease.instanceId,
    }).catch(() => false);
    return true;
  }

  async function ensureDispatchedGeneration(
    grant: AccessGrant,
    workspaceId: string,
    computerSessionId: string,
    operationId: string,
    placementInstanceId: string,
  ): Promise<ComputerSessionControlRecord> {
    let record = await getComputerSessionControlRecord(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      computerSessionId,
      operationId,
    });
    if (record.operation?.state === "prepared") {
      const controllerGeneration = randomUUID();
      try {
        await dispatchComputerSessionOperation(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          operationId,
          computerSessionId,
          controllerGeneration,
          controller: {
            controllerId: "opengeni-browserd",
            controllerGeneration,
            placementInstanceId,
          },
        });
      } catch (error) {
        if (!(error instanceof ComputerSessionOperationConflictError)) throw error;
      }
      record = await getComputerSessionControlRecord(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        computerSessionId,
        operationId,
      });
    }
    if (record.operation?.state !== "dispatched") {
      throw new ComputerSessionStateError("ComputerSession create operation is not dispatchable");
    }
    if (
      !record.session.controller ||
      record.session.controller.controllerGeneration !== record.operation.controllerGeneration ||
      record.session.controller.placementInstanceId !== placementInstanceId
    ) {
      throw new ComputerSessionOperationConflictError(
        "ComputerSession dispatch controller binding is inconsistent",
      );
    }
    return record;
  }
}

function registerComputerTargetRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: ComputerPlacements,
  controllers: ActiveComputerControllers,
): void {
  const { authorizeHumanFrameInput, routePreamble } = placements;
  const { withActiveComputerController } = controllers;
  app.get(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/input-posture",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:read",
      );
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.read",
        "computer.read",
        async ({ record, binding, placement }) =>
          ComputerSessionInputPosture.parse({
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
            inputAllowed: await authorizeHumanFrameInput(grant, record, placement),
          }),
        false,
      );
      context.header("cache-control", "no-store");
      return context.json(result);
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/targets",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:read",
      );
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.read",
        "computer.read",
        async ({ sessionClient, binding }) =>
          ComputerTargetListResponse.parse({
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
            targets: await sessionClient.listTargets(),
          }),
      );
      return context.json(result);
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/targets/:targetId/observation",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:read",
      );
      const targetId = requireOpaqueParam(context, "targetId");
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.read",
        "computer.read",
        async ({ sessionClient }) => await sessionClient.observe(targetId),
      );
      return context.json(result);
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/targets/:targetId/screenshot",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:read",
      );
      const targetId = requireOpaqueParam(context, "targetId");
      const region = parseComputerFrameRegionQuery(context.req.query("region"));
      const regionFrame = region
        ? parseComputerFrameSizeQuery(context.req.query("regionFrame"))
        : null;
      const frame = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.read",
        "computer.read",
        async ({ sessionClient, binding }) => {
          const expected = {
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
            targetId,
          };
          try {
            return region
              ? await captureZoomedComputerFrame(
                  sessionClient,
                  targetId,
                  region,
                  regionFrame,
                  MODEL_COMPUTER_FRAME_MAX_BYTES,
                  (captured) => validateComputerFrameForApi(captured, expected),
                )
              : await captureModelComputerFrame(sessionClient, expected);
          } catch (error) {
            if (error instanceof ComputerFrameEvidenceMismatchError) {
              observeComputerFrameEvidenceMismatch(deps.observability, error.reason);
            }
            throw error;
          }
        },
      );
      return computerScreenshotResponse(frame);
    },
  );
}

function registerComputerActionRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  options: { interactionSecrets?: InteractionSecretsPort | null },
  placements: ComputerPlacements,
  controllers: ActiveComputerControllers,
): void {
  const { routePreamble } = placements;
  const { withActiveComputerController } = controllers;
  const interactionSecrets = options.interactionSecrets ?? null;

  app.get(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/clipboard",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:read",
      );
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.read",
        "computer.read",
        async ({ sessionClient }) => await sessionClient.readClipboard(),
      );
      return context.json(result);
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/native-calls",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:control",
      );
      if (grant.principalKind === "agent_attempt") {
        const selected = grant.metadata?.firstPartyMcpTools;
        if (!Array.isArray(selected) || !selected.includes("computer_act"))
          throw new HTTPException(403, {
            message: "Computer control is not selected for this attempt",
          });
      }
      const request = await parseJsonBody(context, ComputerNativeCallRequest);
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.control",
        "computer.action",
        async ({ sessionClient, binding, record }) => {
          if (
            record.session.placement.kind === "sandbox_group" &&
            deps.settings.sandboxDesktopInteractive === false &&
            grant.principalKind !== "agent_attempt"
          )
            throw new HTTPException(403, { message: "Human desktop input is disabled" });
          const commandFields = {
            ...request,
            protocolVersion: INTERACTION_PROTOCOL_VERSION,
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
            targetId: null,
            actor: interactionActorForGrant(grant),
          };
          ComputerNativeCommand.parse(commandFields);
          const secretValues = await resolveInteractionSecretValues({
            port: interactionSecrets,
            grant,
            texts: collectStringsDeep(request.arguments),
            use: { surface: "desktop", toolName: request.tool, operationId: request.operationId },
            beforeResolve: requirePlacementAcceptsSecretValues(
              deps.db,
              grant,
              workspaceId,
              record.session.placement,
            ),
          });
          return await sessionClient.nativeCall(
            ComputerNativeCommand.parse({
              ...commandFields,
              ...(secretValues === undefined ? {} : { secretValues }),
            }),
          );
        },
      );
      return context.json(result);
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/actions",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:control",
      );
      const request = await parseJsonBody(context, ComputerActionRequest);
      const startedAtMs = performance.now();
      // The response waits for the whole batch, which may outlast the
      // server's idle timeout.
      const result = await withoutRequestIdleTimeout(
        context,
        async () =>
          await withActiveComputerController(
            context,
            grant,
            workspaceId,
            computerSessionId,
            "session.control",
            "computer.action",
            async ({ sessionClient, binding, record }) => {
              if (
                record.session.placement.kind === "sandbox_group" &&
                deps.settings.sandboxDesktopInteractive === false &&
                grant.principalKind !== "agent_attempt"
              ) {
                throw new HTTPException(403, { message: "Human desktop input is disabled" });
              }
              // A pointer action on a zoomed frame acts on the native frame
              // the zoom was cut from, in that frame's pixels.
              const translated = translateZoomedComputerAction({
                expectedFrameId: request.expectedFrameId,
                action: request.action,
              });
              const commandFields = {
                protocolVersion: INTERACTION_PROTOCOL_VERSION,
                operationId: request.operationId,
                computerSessionId,
                controllerGeneration: binding.controllerGeneration,
                targetId: request.targetId,
                expectedTargetGeneration: request.expectedTargetGeneration,
                expectedObservationId: request.expectedObservationId,
                expectedFrameId: translated.expectedFrameId,
                actor: interactionActorForGrant(grant),
                action: translated.action,
              };
              ComputerActionCommand.parse(commandFields);
              const secretValues = await resolveInteractionSecretValues({
                port: interactionSecrets,
                grant,
                texts: computerActionSecretTexts(request.action),
                use: {
                  surface: "desktop",
                  toolName: "computer_act",
                  operationId: request.operationId,
                },
                beforeResolve: requirePlacementAcceptsSecretValues(
                  deps.db,
                  grant,
                  workspaceId,
                  record.session.placement,
                ),
              });
              return await sessionClient.action(
                ComputerActionCommand.parse({
                  ...commandFields,
                  ...(secretValues === undefined ? {} : { secretValues }),
                }),
              );
            },
          ),
      );
      observeComputerActionResult(deps.observability, startedAtMs, request, result, context);
      return context.json(result);
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/operations/:operationId",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:read",
      );
      const operationId = requireUuidParam(context, "operationId");
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.read",
        "computer.read",
        async ({ sessionClient }) => await sessionClient.receipt(operationId),
      );
      return context.json(result);
    },
  );
}

function registerComputerAttachmentRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: ComputerPlacements,
  controllers: ActiveComputerControllers,
): void {
  const { authorizeHumanFrameInput } = placements;
  const { withActiveComputerController } = controllers;
  app.post(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/attachments",
    async (context) => {
      const { workspaceId, grant, origin } = await requireInteractionAttachmentAccess(
        context,
        deps,
      );
      const computerSessionId = requireUuidParam(context, "computerSessionId");
      const request = await parseJsonBody(context, ComputerSessionAttachmentRequest);
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.viewer.read",
        "computer.attach",
        async ({ client, sessionClient, record, binding, placement }) => {
          if (origin) await client.addAllowedOrigins([origin]);
          const reference = {
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
          };
          const target = (await sessionClient.listTargets()).find(
            (candidate) => candidate.id === request.targetId,
          );
          if (!target) {
            throw new BrowserControlRequestError(404, {
              code: "target_not_found",
              message: "computer target does not exist",
              retryable: false,
            });
          }
          if (target.kind === "app") {
            throw new BrowserControlRequestError(409, {
              code: "unsupported",
              message:
                "application targets support semantic control but do not provide a visual stream; select a window or screen",
              retryable: false,
            });
          }
          const grantId = randomUUID();
          const expiresAt = new Date(Date.now() + request.expiresInSeconds * 1_000).toISOString();
          const token = deriveComputerViewGrantToken({
            rootSecret: controllerAuthorityRoot(deps),
            accountId: grant.accountId,
            workspaceId,
            placement: record.session.placement,
            placementInstanceId: placement.placementInstanceId,
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
            tokenGeneration: record.tokenGeneration,
            grantId,
            expiresAt,
          });
          // Keep the old strict-key request. Human input uses canonical
          // actions; this grant authorizes only the frame producer. An older
          // controller's reusable RFB bearer must stay behind the proxy.
          const viewGrant = await client.createComputerViewGrant(reference, {
            grantId,
            token,
            expiresAt,
          });
          const managedLinuxPlacement =
            record.session.placement.kind === "sandbox_group" &&
            record.session.platform === "linux";
          const inputAllowed = await authorizeHumanFrameInput(grant, record, placement);
          const relaySecret = placement.session.openComputerFrames
            ? resolveStreamTokenSecret(deps.settings)
            : null;
          if (placement.session.openComputerFrames && !relaySecret) {
            throw new BrowserControlUnsupportedError(
              "computer frame relay authority is unavailable",
            );
          }
          let relayed = null;
          try {
            relayed = await client.openRelayedComputerFrameStream({
              reference,
              targetId: request.targetId,
              viewToken: token,
              expiresAt,
              ...(request.stream ? { stream: request.stream } : {}),
            });
          } catch (error) {
            const publicFailure = interactionControlApiError(error, "computer", "live_view");
            console.error("computer frame relay open failed", {
              computerSessionId,
              targetId: request.targetId,
              failureCode: publicFailure?.details?.controlFailureCode ?? "unclassified",
              retryable: publicFailure?.retryable ?? false,
              outcomeUnknown: publicFailure?.outcomeUnknown ?? false,
              controlRequestId: publicFailure?.details?.controlRequestId ?? null,
            });
            throw error;
          }
          const stream = relayed
            ? await (async () => {
                // 0281: stamp the authenticated viewer subject and the live
                // session authority epoch into the relay stream token.
                const relayAuthorityEpoch = await getSessionAuthorityEpoch(deps.db, {
                  accountId: grant.accountId,
                  workspaceId,
                  sessionId: record.sourceSessionId,
                });
                if (relayAuthorityEpoch === null) {
                  throw new BrowserControlUnsupportedError(
                    "stream authority is unavailable for this session",
                  );
                }
                // The machine may be enrolled in another workspace than this
                // chat; the token is for its exact relay channel.
                const relayToken = await mintStreamToken(relaySecret!, {
                  workspaceId,
                  relayChannel: {
                    workspaceId: relayed.channel.workspaceId,
                    agentId: relayed.channel.agentId,
                    channelId: relayed.channel.channelId,
                  },
                  sessionId: record.sourceSessionId,
                  viewerId: grantId,
                  leaseEpoch: record.tokenGeneration,
                  port: relayed.channel.port,
                  ttlSeconds: request.expiresInSeconds,
                  subjectId: grant.subjectId,
                  authorityEpoch: relayAuthorityEpoch,
                });
                return {
                  kind: "relay" as const,
                  url: buildStreamUrl(relayed.endpoint),
                  token: relayToken,
                  channel: {
                    channelId: relayed.channel.channelId,
                    workspaceId: relayed.channel.workspaceId,
                    agentId: relayed.channel.agentId,
                    kind: 4 as const,
                    port: relayed.channel.port,
                  },
                };
              })()
            : await (async () => {
                const protocols = [
                  COMPUTER_CONTROL_WEBSOCKET_PROTOCOL,
                  `${BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX}${token}`,
                ];
                const upstreamUrl = await client.computerFrameStreamUrl(
                  reference,
                  request.targetId,
                  request.stream,
                );
                const attachment =
                  (!viewGrant.scopedRfbInput && managedLinuxPlacement) ||
                  placementUsesInteractionFrameProxy(placement.lease?.backend)
                    ? createInteractionFrameProxyAttachment({
                        requestUrl: context.req.url,
                        publicBaseUrl: deps.settings.publicBaseUrl,
                        webBaseUrl: deps.settings.webBaseUrl,
                        forwardedProto: context.req.header("x-forwarded-proto"),
                        forwardedHost:
                          context.req.header("x-forwarded-host") ?? context.req.header("host"),
                        rootSecret: controllerAuthorityRoot(deps),
                        upstreamUrl,
                        upstreamProtocols: protocols,
                        origin,
                        expiresAt,
                      })
                    : { url: upstreamUrl, protocols };
                return { kind: "direct_websocket" as const, ...attachment };
              })();
          return ComputerSessionAttachment.parse({
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
            targetId: request.targetId,
            inputAllowed,
            stream,
            expiresAt,
          });
        },
      );
      return context.json(result, 201);
    },
  );
}

function registerComputerLifecycleRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: ComputerPlacements,
  controllers: ActiveComputerControllers,
): void {
  const { channelServices, withComputerPlacement, releaseInteractionHolder, routePreamble } =
    placements;
  const { withActiveComputerController } = controllers;
  app.post(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/heartbeat",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:read",
      );
      await parseEmptyJsonBody(context);
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.read",
        "computer.read",
        async ({ sessionClient, binding }) => {
          await sessionClient.heartbeat();
          return ComputerSessionHeartbeatResponse.parse({
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
            alive: true,
          });
        },
        false,
      );
      return context.json(result);
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/end",
    async (context) => {
      const workspaceId = context.req.param("workspaceId") ?? "";
      const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:control");
      const computerSessionId = requireUuidParam(context, "computerSessionId");
      const request = await parseJsonBody(context, ComputerSessionLifecycleRequest);
      const startedAtMs = performance.now();
      const origin = requestOrigin(context, deps.settings);
      try {
        let before = await getComputerSessionControlRecord(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          computerSessionId,
        });
        await authorizeSourceSession(deps, grant, before.sourceSessionId, "session.control");
        // Still live on a machine its task has since moved away from: record
        // the move now, so the retirement below ends it there in this call.
        if (
          before.session.lifecycle !== "lost" &&
          before.session.controller &&
          before.session.placement.kind === "connected_machine" &&
          (await recordSourcePlacementMove(channelServices, {
            grant,
            sourceSessionId: before.sourceSessionId,
            connectedSandboxId: before.session.placement.sandboxId,
          }))
        ) {
          before = await getComputerSessionControlRecord(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            computerSessionId,
          });
        }
        if (
          before.session.lifecycle === "lost" &&
          before.session.failureCode === "source_placement_changed" &&
          before.session.controller &&
          before.session.placement.kind === "connected_machine"
        ) {
          // The task moved away, so its route no longer reaches the machine
          // this Desktop controller still runs on. Stop it there first; the
          // end below then has no controller left to reach.
          const retirement = await retireFormerPlacementControllers(channelServices, {
            grant,
            sourceSessionId: before.sourceSessionId,
            connectedSandboxId: before.session.placement.sandboxId,
            browserSessionIds: [],
            computerSessionIds: [computerSessionId],
            origin,
            waitSignal: context.req.raw.signal,
          });
          if (retirement.remaining.length > 0) {
            throw new ComputerSessionStateError(
              "This computer session still runs on the Connected Machine its task moved away from, and that machine could not stop it now. Try again when the machine is online.",
            );
          }
          // The machine is reachable again: end anything else this task left
          // on it too, without making this request wait.
          void retireSourceFormerPlacements(channelServices, {
            grant,
            sourceSessionId: before.sourceSessionId,
            origin: null,
          });
        }
        if (before.session.controller) controllerAuthorityRoot(deps);
        const prepared = await prepareComputerSessionEnd(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          computerSessionId,
          operationId: request.operationId,
          actorSubjectId: grant.subjectId,
        });
        if (isTerminalOperation(prepared.operation.state)) {
          if (prepared.operation.state === "completed") {
            await releaseInteractionHolder(
              grant,
              workspaceId,
              computerSessionId,
              before.session.placement,
            ).catch(() => undefined);
          }
          const parsed = ComputerSessionMutationResponse.parse(prepared);
          observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
          return context.json(parsed, 200);
        }

        const record = await getComputerSessionControlRecord(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          computerSessionId,
          operationId: request.operationId,
        });
        const binding = record.session.controller;
        // A computer with no controller, or in a Chrome profile that can never
        // be reached again, ends here; completing under the bound generation
        // fences that controller off.
        if (
          !binding ||
          (record.session.placement?.kind === "attached_device" &&
            (await interactionControllerGone(
              deps.db,
              await attachedBrowserViewer(deps, grant, workspaceId),
              {
                ...record.session.placement,
                deviceWorkspaceId: record.deviceWorkspaceId,
                placementInstanceId: binding.placementInstanceId,
              },
            )))
        ) {
          const completed = await completeComputerSessionEnd(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            operationId: request.operationId,
            computerSessionId,
            expectedControllerGeneration: binding?.controllerGeneration ?? null,
          });
          await releaseInteractionHolder(
            grant,
            workspaceId,
            computerSessionId,
            record.session.placement,
          ).catch(() => undefined);
          const parsed = ComputerSessionMutationResponse.parse(completed);
          observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
          return context.json(parsed, 200);
        }

        const sourceSession = await requireSourceSession(deps, workspaceId, record.sourceSessionId);
        const response = await withComputerPlacement(
          sourceSession,
          grant,
          record.session.placement,
          record.deviceWorkspaceId,
          binding.placementInstanceId,
          "computer.end",
          context.req.raw.signal,
          async (placement) => {
            await dispatchComputerSessionOperation(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              operationId: request.operationId,
              computerSessionId,
              controllerGeneration: binding.controllerGeneration,
            });
            // The heartbeat covers everything after dispatch, including
            // provisioning the controller.
            await withInteractionHolderHeartbeat(
              deps,
              {
                grant,
                workspaceId,
                sandboxGroupId:
                  placement.placement.kind === "sandbox_group"
                    ? placement.placement.sandboxGroupId
                    : null,
                holderId: interactionHolderId(computerSessionId),
                operationId: request.operationId,
                resourceId: computerSessionId,
                controllerGeneration: binding.controllerGeneration,
              },
              async () => {
                const client = await provisionController(grant, record, placement, origin);
                try {
                  await client.endComputerSession(
                    {
                      computerSessionId,
                      controllerGeneration: binding.controllerGeneration,
                    },
                    { removeState: true },
                  );
                } catch (error) {
                  if (!(error instanceof BrowserControlRequestError && error.status === 404)) {
                    throw error;
                  }
                }
              },
            );
            const completed = await completeComputerSessionEnd(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              operationId: request.operationId,
              computerSessionId,
              expectedControllerGeneration: binding.controllerGeneration,
            });
            await releaseInteractionHolder(
              grant,
              workspaceId,
              computerSessionId,
              record.session.placement,
            ).catch(() => undefined);
            return completed;
          },
        );
        const parsed = ComputerSessionMutationResponse.parse(response);
        observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
        return context.json(parsed, 200);
      } catch (error) {
        throw computerRouteError(error);
      }
    },
  );

  async function provisionController(
    grant: AccessGrant,
    record: ComputerSessionControlRecord,
    placement: ComputerPlacement,
    origin: string | null,
  ): Promise<BrowserControlClient> {
    const adminToken = deriveBrowserControllerAdminToken({
      rootSecret: controllerAuthorityRoot(deps),
      accountId: grant.accountId,
      workspaceId: record.session.workspaceId,
      placement: record.session.placement,
      placementInstanceId: placement.placementInstanceId,
    });
    return (
      await provisionBrowserControlClient(placement.session, {
        adminToken,
        nativeAuthority: nativeControllerAuthority(record.session.workspaceId, placement),
        ...(origin ? { allowedOrigins: [origin] } : {}),
        ...controllerRequestTracking(placement),
      })
    ).client;
  }
}

/** Public ComputerSession resource surface. Physical app/window authority stays
 * in the same placement controller used by BrowserSession; this route owns only
 * durable authorization, placement fencing, lifecycle receipts, and routing. */
export function registerComputerSessionRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  options: { interactionSecrets?: InteractionSecretsPort | null } = {},
): void {
  const placements = createComputerPlacements(deps);
  const controllers = createActiveComputerControllers(deps, placements);
  registerComputerCollectionRoutes(app, deps, placements);
  registerComputerTargetRoutes(app, deps, placements, controllers);
  registerComputerActionRoutes(app, deps, options, placements, controllers);
  registerComputerAttachmentRoutes(app, deps, placements, controllers);
  registerComputerLifecycleRoutes(app, deps, placements, controllers);
}

function computerCreateInput(
  grant: AccessGrant,
  workspaceId: string,
  request: CreateComputerSessionRequestValue,
  placement: InteractionPlacement,
  attachedDeviceWorkspaceId?: string,
) {
  return {
    accountId: grant.accountId,
    workspaceId,
    operationId: request.operationId,
    associatedSessionId: request.sessionId,
    actorSubjectId: grant.subjectId,
    name: request.name ?? "Computer",
    placement,
    attachedDeviceWorkspaceId: attachedDeviceWorkspaceId ?? null,
  };
}

function assertCreateReplay(
  request: CreateComputerSessionRequestValue,
  session: ComputerSessionValue,
): void {
  if (request.placement && !sameInteractionPlacement(request.placement, session.placement)) {
    throw new ComputerSessionOperationConflictError(
      "ComputerSession create operation is bound to another placement",
    );
  }
}

function sameInteractionPlacement(
  left: InteractionPlacement,
  right: InteractionPlacement,
): boolean {
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case "sandbox_group":
      return right.kind === "sandbox_group" && left.sandboxGroupId === right.sandboxGroupId;
    case "connected_machine":
      return right.kind === "connected_machine" && left.sandboxId === right.sandboxId;
    case "attached_device":
      return right.kind === "attached_device" && left.deviceId === right.deviceId;
    case "external_provider":
      return (
        right.kind === "external_provider" &&
        left.providerId === right.providerId &&
        left.placementId === right.placementId
      );
  }
}

function requireOperationGeneration(record: ComputerSessionControlRecord): string {
  const generation = record.operation?.controllerGeneration;
  if (!generation) {
    throw new ComputerSessionStateError("ComputerSession controller fence is absent");
  }
  return generation;
}

async function parseJsonBody<Schema extends z.ZodType>(
  context: Context,
  schema: Schema,
): Promise<z.output<Schema>> {
  return parseRequestBody(schema, await context.req.json().catch(() => undefined), {
    status: 400,
    message: "invalid request body",
  });
}

async function parseEmptyJsonBody(context: Context): Promise<void> {
  const text = await context.req.text();
  if (!text.trim()) return;
  try {
    const value = JSON.parse(text) as unknown;
    if (
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value) ||
      Object.keys(value).length !== 0
    ) {
      throw new Error("not empty");
    }
  } catch {
    throw new HTTPException(400, { message: "invalid request body" });
  }
}

function requireOpaqueParam(context: Context, name: string): string {
  const value = context.req.param(name) ?? "";
  if (value.length < 1 || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new HTTPException(404, { message: "computer target not found" });
  }
  return value;
}

function requestOrigin(context: Context, settings: ApiRouteDeps["settings"]): string | null {
  return validateInteractionRequestOrigin(context.req.header("origin"), settings);
}

function interactionActorForGrant(grant: AccessGrant): ReturnType<typeof InteractionActor.parse> {
  if (grant.principalKind !== "agent_attempt") {
    return InteractionActor.parse({
      kind: grant.principalKind === "service" ? "system" : "human",
      subjectId: grant.subjectId,
    });
  }
  return InteractionActor.parse({
    kind: "agent",
    subjectId: grant.subjectId,
    sessionId: grant.metadata?.["sessionId"],
    turnId: grant.metadata?.["turnId"],
    attemptId: grant.metadata?.["attemptId"],
    executionGeneration: grant.metadata?.["executionGeneration"],
  });
}

function isTerminalOperation(state: string): boolean {
  return state === "completed" || state === "failed" || state === "outcome_unknown";
}

function interactionFailure(error: unknown) {
  if (error instanceof BrowserControlRequestError) return error.error;
  if (
    error instanceof BrowserControlUnsupportedError ||
    error instanceof BrowserControlServerUnsupportedError
  ) {
    return {
      code: "unsupported" as const,
      message: error.message,
      retryable: false,
    };
  }
  if (error instanceof BrowserControlServerError) {
    return {
      code:
        error.stage === "engine_unavailable"
          ? ("unsupported" as const)
          : ("driver_failed" as const),
      message: error.message,
      retryable: error.stage !== "engine_unavailable",
    };
  }
  return {
    code: "driver_failed" as const,
    message: error instanceof Error ? error.message : "computer controller failed",
    retryable: false,
  };
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
