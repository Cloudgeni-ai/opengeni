import {
  type AccessGrant,
  AttachedBrowserDevice,
  AttachedBrowserDeviceListResponse,
  type BrowserSession as BrowserSessionValue,
  BrowserSessionListResponse,
  BrowserSessionMutationResponse,
  CreateBrowserSessionRequest,
  type CreateBrowserSessionRequest as CreateBrowserSessionRequestValue,
  EPHEMERAL_CHROMIUM_DRIVER_ID,
  type InteractionPlacement,
  browserSessionStorageMode,
} from "@opengeni/contracts";
import { type ApiRouteDeps, requireAccessGrant } from "@opengeni/core";
import {
  ATTACHED_BROWSER_SESSION_CAPABILITIES,
  AttachedBrowserDeviceNotFoundError,
  BrowserIdentityStateError,
  type BrowserRevisionArtifactAuthority,
  BrowserSessionOperationConflictError,
  EXTERNAL_BROWSER_SESSION_CAPABILITIES,
  LIGHTPANDA_BROWSER_SESSION_CAPABILITIES,
  activateBrowserSession,
  failBrowserSessionOperation,
  findBrowserSessionControlRecordByOperation,
  getAttachedBrowserDevice,
  getBrowserIdentity,
  getBrowserRevisionArtifactAuthority,
  getBrowserSessionControlRecord,
  listAttachedBrowserDevices,
  listBrowserSessions,
  prepareBrowserSessionCreate,
} from "@opengeni/db";
import {
  type BrowserControlClient,
  BrowserControlProtocolError,
  BrowserControlRequestError,
  BrowserControlTransportError,
  BrowserControlUnsupportedError,
} from "@opengeni/runtime/sandbox";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  attachedBrowserViewer,
  explainMachineAsAttachedBrowser,
} from "../../attached-browser-viewer";
import {
  deriveBrowserControllerAdminToken,
  deriveBrowserSessionControllerTokens,
} from "../../browser-controller-authority";
import { assertEphemeralBrowserCreateEnabled } from "../../browser-ephemeral";
import { legacyInteractionCapacityError } from "../../http/interaction-control-error";
import {
  filterInteractionSessionsForGrant,
  parseInteractionSessionListQuery,
} from "../../interaction-agent-access";
import { withInteractionHolderHeartbeat } from "../../interaction-holder-heartbeat";
import {
  observeLifecycleControllerFailure,
  observeLifecycleResult,
} from "../../interaction-metrics";
import {
  InteractionRouteStages,
  reportInteractionRouteStages,
} from "../../interaction-route-stages";
import { browserRouteError } from "./errors";
import {
  type BrowserPlacements,
  ensureLinkedComputerController,
  withBrowserCreationController,
} from "./placements";
import {
  BROWSER_DRIVER_ID,
  BrowserControllerFull,
  authorizeSourceSession,
  browserAuthorityRoot,
  browserControllerCapacityExhausted,
  browserRuntimeTransport,
  ensureDispatchedGeneration,
  ensureHeadedBrowserDisplayStack,
  ensureInteractionHolder,
  interactionFailure,
  interactionHolderId,
  isTerminalOperation,
  parseJsonBody,
  provisionController,
  releaseInteractionHolder,
  requestOrigin,
  requireOperationGeneration,
  requireSourceSession,
  requireUuidParam,
  sameInteractionPlacement,
} from "./requests";
import { createStoredBrowserCleanup } from "./stored-browsers";
import { endBrowserOpenedForStoppedTurn } from "./stopped-opening";
import { prepareBrowserStateRestore, resolveBrowserNetworkRouteLaunch } from "./restore";
import type { BrowserSuspension } from "./suspension";
import { withInitialView } from "./targets";

const LIGHTPANDA_DRIVER_ID = "opengeni.lightpanda.cdp.v1";

const EXTERNAL_BROWSER_DRIVER_ID = "opengeni.external.cdp.v1";

export function registerBrowserCollectionRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: BrowserPlacements,
  suspension: BrowserSuspension,
): void {
  const { withBrowserPlacement, cacheBrowserControllerPlacement } = placements;
  const { suspendLeastRecentlyUsedBrowser } = suspension;
  const cleanUpAfterOpening = createStoredBrowserCleanup(deps, placements);
  app.get("/v1/workspaces/:workspaceId/attached-browsers", async (context) => {
    const workspaceId = context.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:read");
    const includeDisconnected = context.req.query("includeDisconnected") === "true";
    return context.json(
      AttachedBrowserDeviceListResponse.parse(
        await listAttachedBrowserDevices(deps.db, {
          ...(await attachedBrowserViewer(deps, grant, workspaceId)),
          includeDisconnected,
        }),
      ),
    );
  });

  app.get("/v1/workspaces/:workspaceId/attached-browsers/:deviceId", async (context) => {
    const workspaceId = context.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:read");
    const deviceId = requireUuidParam(context, "deviceId");
    try {
      return context.json(
        AttachedBrowserDevice.parse(
          await getAttachedBrowserDevice(deps.db, {
            ...(await attachedBrowserViewer(deps, grant, workspaceId)),
            deviceId,
          }),
        ),
      );
    } catch (error) {
      if (error instanceof AttachedBrowserDeviceNotFoundError) {
        throw new HTTPException(404, { message: error.message });
      }
      throw error;
    }
  });

  app.get("/v1/workspaces/:workspaceId/browser-sessions", async (context) => {
    const workspaceId = context.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:read");
    // Reading a list changes nothing. A browser on a machine its chat has
    // moved away from keeps running there with its profile, so the chat can
    // move back and continue in it; only its End retires it.
    const listed = await listBrowserSessions(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      ...parseInteractionSessionListQuery(context.req.query()),
    });
    return context.json(
      BrowserSessionListResponse.parse({
        ...listed,
        sessions: await filterInteractionSessionsForGrant(deps, grant, listed.sessions),
      }),
    );
  });

  app.get("/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId", async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:read");
    const browserSessionId = requireUuidParam(context, "browserSessionId");
    try {
      const record = await getBrowserSessionControlRecord(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        browserSessionId,
      });
      await authorizeSourceSession(deps, grant, record.sourceSessionId, "session.read");
      return context.json(record.session);
    } catch (error) {
      throw browserRouteError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/browser-sessions", async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:control");
    const request = await parseJsonBody(context, CreateBrowserSessionRequest);
    const startedAtMs = performance.now();
    const stages = new InteractionRouteStages("create");
    // The replay lookup and the source session are read alongside the
    // authorization check. A denial still wins, and neither read is used
    // until the request is authorized; each failure surfaces where it did.
    const [authorized, existingRead, sourceRead] = await Promise.allSettled([
      authorizeSourceSession(deps, grant, request.sessionId, "session.control"),
      findBrowserSessionControlRecordByOperation(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        operationId: request.operationId,
      }),
      requireSourceSession(deps, workspaceId, request.sessionId),
    ]);
    if (authorized.status === "rejected") throw authorized.reason;
    stages.mark("authorize");
    const origin = requestOrigin(context, deps.settings);
    const authority = browserAuthorityRoot(deps);
    let prepared: Awaited<ReturnType<typeof prepareBrowserSessionCreate>> | null = null;
    // What the controller showed when it launched this browser, returned so
    // the caller can present the opened tab without two more reads.
    const launch: { result: Awaited<ReturnType<BrowserControlClient["createSession"]>> | null } = {
      result: null,
    };

    try {
      assertEphemeralBrowserCreateEnabled(
        request,
        deps.settings.experimentalBrowserContextPoolEnabled,
      );
      if (existingRead.status === "rejected") throw existingRead.reason;
      const existing = existingRead.value;
      if (existing && existing.sourceSessionId !== request.sessionId) {
        throw new BrowserSessionOperationConflictError(
          "BrowserSession create operation belongs to another source session",
        );
      }
      if (existing) assertCreateReplay(request, existing.session);
      stages.mark("replay_check");
      prepared = existing
        ? await prepareBrowserSessionCreate(
            deps.db,
            browserCreateInput(grant, workspaceId, request, existing.session.placement),
          )
        : null;
      if (prepared && isTerminalOperation(prepared.operation.state)) {
        const parsed = BrowserSessionMutationResponse.parse(prepared);
        observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
        return context.json(parsed, 200);
      }

      // Reject an unavailable explicit identity before acquiring or waking the
      // browser placement. prepareBrowserSessionCreate repeats this check in its
      // transaction, so an archive racing this preflight is still fenced.
      if (!existing && request.identityId) {
        const identity = await getBrowserIdentity(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          identityId: request.identityId,
        });
        if (identity.status !== "active") {
          throw new BrowserIdentityStateError("BrowserIdentity is archived");
        }
      }

      if (sourceRead.status === "rejected") throw sourceRead.reason;
      const sourceSession = sourceRead.value;
      stages.mark("source_session");
      // A full controller makes room once by saving its least recently used
      // idle browser; the create then runs again under the same operation.
      let capacitySuspendAllowed = true;
      const createOnPlacement = async () =>
        await withBrowserPlacement(
          sourceSession,
          grant,
          existing?.session.placement ?? request.placement ?? null,
          existing?.deviceWorkspaceId ?? null,
          existing?.session.controller?.placementInstanceId ?? null,
          "browser.create",
          context.req.raw.signal,
          async (placement) => {
            stages.mark("placement_resolve");
            let revisionAuthority: BrowserRevisionArtifactAuthority | null = null;
            if (!prepared) {
              prepared = await prepareBrowserSessionCreate(
                deps.db,
                browserCreateInput(
                  grant,
                  workspaceId,
                  request,
                  placement.placement,
                  placement.attachedDeviceWorkspaceId,
                ),
              );
            }
            stages.mark("prepare");
            if (isTerminalOperation(prepared.operation.state)) return prepared;

            if (prepared.session.baseRevisionId && !revisionAuthority) {
              if (!prepared.session.identityId) {
                throw new BrowserIdentityStateError("BrowserSession base revision has no identity");
              }
              revisionAuthority = await getBrowserRevisionArtifactAuthority(deps.db, {
                accountId: grant.accountId,
                workspaceId,
                identityId: prepared.session.identityId,
                revisionId: prepared.session.baseRevisionId,
              });
            }
            const restore = await prepareBrowserStateRestore(
              deps,
              grant,
              prepared.session,
              placement.placement,
              revisionAuthority,
            );
            stages.mark("restore");

            try {
              const networkRoute = await resolveBrowserNetworkRouteLaunch({
                deps,
                grant,
                workspaceId,
                browserSessionId: prepared.session.id,
                operationId: request.operationId,
                rootSecret: authority,
                placement: placement.placement,
              });
              stages.mark("network_route");
              const interactionHeld = await ensureInteractionHolder(
                deps,
                grant,
                sourceSession,
                prepared.session.id,
                placement,
                context.req.raw.signal,
              );
              stages.mark("holder");
              const record = await ensureDispatchedGeneration(
                deps,
                grant,
                workspaceId,
                prepared.session.id,
                request.operationId,
                placement.placementInstanceId,
              ).catch(async (error: unknown) => {
                if (interactionHeld) {
                  await releaseInteractionHolder(
                    deps,
                    grant,
                    workspaceId,
                    prepared!.session.id,
                    placement.controllerHostSandboxGroupId,
                  ).catch(() => undefined);
                }
                throw error;
              });
              stages.mark("generation");
              const preparedSession = prepared.session;
              const controllerGeneration = requireOperationGeneration(record);
              const adminToken = deriveBrowserControllerAdminToken({
                rootSecret: authority,
                accountId: grant.accountId,
                workspaceId,
                placement: placement.placement,
                placementInstanceId: placement.placementInstanceId,
              });
              const tokens = deriveBrowserSessionControllerTokens({
                rootSecret: authority,
                accountId: grant.accountId,
                workspaceId,
                browserSessionId: prepared.session.id,
                placement: placement.placement,
                placementInstanceId: placement.placementInstanceId,
                controllerGeneration,
                tokenGeneration: record.tokenGeneration,
              });
              try {
                // The heartbeat covers everything after dispatch, including
                // provisioning the controller, so a slow machine never lets the
                // transition expire while this request is still working on it.
                await withInteractionHolderHeartbeat(
                  deps,
                  {
                    grant,
                    workspaceId,
                    sandboxGroupId: placement.controllerHostSandboxGroupId,
                    holderId: interactionHolderId(preparedSession.id),
                    operationId: request.operationId,
                    resourceId: preparedSession.id,
                    controllerGeneration,
                  },
                  async () =>
                    await withBrowserCreationController(
                      deps,
                      grant,
                      workspaceId,
                      placement,
                      adminToken,
                      origin,
                      async (client) => {
                        const linkedComputer = await ensureLinkedComputerController(
                          deps,
                          grant,
                          preparedSession,
                          placement,
                          client,
                        );
                        stages.mark("provision");
                        await ensureHeadedBrowserDisplayStack(
                          placement.session,
                          preparedSession.headless,
                          linkedComputer !== null,
                        );
                        stages.mark("display");
                        launch.result = await client.createSession({
                          browserSessionId: preparedSession.id,
                          controllerGeneration,
                          tokenGeneration: record.tokenGeneration,
                          ...tokens,
                          headed: !preparedSession.headless,
                          transport: browserRuntimeTransport(
                            preparedSession,
                            placement.transport,
                            placement.placementInstanceId,
                            authority,
                          ),
                          ...(linkedComputer ? { linkedComputer } : {}),
                          ...(networkRoute ? { networkRoute } : {}),
                          ...(request.initialUrl ? { initialUrl: request.initialUrl } : {}),
                          ...(restore ? { restore } : {}),
                        });
                        return launch.result;
                      },
                    ),
                );
                stages.mark("launch");
                await cacheBrowserControllerPlacement(grant, workspaceId, placement).catch(
                  () => placement,
                );
                stages.mark("placement_cache_write");
              } catch (error) {
                // A full supervisor from an older agent claims to be retryable,
                // but nothing frees capacity on its own: fail the create so it
                // does not sit in "starting" until the transition expires.
                if (
                  error instanceof BrowserControlTransportError ||
                  (error instanceof BrowserControlRequestError &&
                    error.retryable &&
                    !legacyInteractionCapacityError(error, "browser")) ||
                  isAbort(error)
                )
                  throw error;
                if (capacitySuspendAllowed && browserControllerCapacityExhausted(error)) {
                  capacitySuspendAllowed = false;
                  throw new BrowserControllerFull(
                    placement.placement,
                    placement.placementInstanceId,
                    {
                      operationId: request.operationId,
                      browserSessionId: preparedSession.id,
                      sandboxGroupId: placement.controllerHostSandboxGroupId,
                      controllerGeneration,
                    },
                  );
                }
                const failure = interactionFailure(error);
                const failed = await failBrowserSessionOperation(deps.db, {
                  accountId: grant.accountId,
                  workspaceId,
                  operationId: request.operationId,
                  browserSessionId: prepared.session.id,
                  ...(error instanceof BrowserControlProtocolError
                    ? { state: "outcome_unknown" as const }
                    : {}),
                  error: failure,
                });
                if (interactionHeld && !(error instanceof BrowserControlProtocolError)) {
                  await releaseInteractionHolder(
                    deps,
                    grant,
                    workspaceId,
                    prepared.session.id,
                    placement.controllerHostSandboxGroupId,
                  ).catch(() => undefined);
                }
                observeLifecycleControllerFailure(deps.observability, "browser.create", error);
                return failed;
              }
              // Once the controller has accepted the exact binding, a persistence
              // failure is retried against that same idempotent physical session.
              // Never terminalize or release its placement authority here.
              const activated = await activateBrowserSession(deps.db, {
                accountId: grant.accountId,
                workspaceId,
                operationId: request.operationId,
                browserSessionId: prepared.session.id,
                controller: {
                  controllerId: "opengeni-browserd",
                  controllerGeneration,
                  placementInstanceId: placement.placementInstanceId,
                },
                engineVersion: null,
                display: launch.result?.display ?? null,
              });
              stages.mark("activate");
              return await endBrowserOpenedForStoppedTurn(deps, {
                grant,
                workspaceId,
                operationId: request.operationId,
                opened: activated,
                controllerHostSandboxGroupId: placement.controllerHostSandboxGroupId,
                connect: async () =>
                  await provisionController(deps, grant, record, placement, origin),
              });
            } finally {
              restore?.dataKey.fill(0);
              restore?.aad.fill(0);
            }
          },
        );
      let response: Awaited<ReturnType<typeof createOnPlacement>>;
      try {
        response = await createOnPlacement();
      } catch (error) {
        if (!(error instanceof BrowserControllerFull)) throw error;
        await suspendLeastRecentlyUsedBrowser(
          context,
          grant,
          workspaceId,
          sourceSession,
          error,
          prepared!.session.id,
        );
        response = await createOnPlacement();
      }
      const parsed = BrowserSessionMutationResponse.parse(withInitialView(response, launch.result));
      observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
      reportInteractionRouteStages(context, deps.observability, stages);
      if (parsed.operation.state === "completed" && !parsed.operation.replayed)
        void cleanUpAfterOpening(grant, sourceSession, parsed.session);
      return context.json(
        parsed,
        parsed.operation.state === "completed" && !parsed.operation.replayed ? 201 : 200,
      );
    } catch (error) {
      if (prepared) {
        // The operation lock fences a concurrent dispatch. Once a controller
        // binding exists, retain its exact receipt for physical reconciliation.
        await failBrowserSessionOperation(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          operationId: request.operationId,
          browserSessionId: prepared.session.id,
          onlyIfPreparedCreate: true,
          error: interactionFailure(error),
        }).catch(() => undefined);
      }
      throw browserRouteError(
        await explainMachineAsAttachedBrowser(deps, grant, workspaceId, error),
        "open",
      );
    }
  });
}

export function browserCreateInput(
  grant: AccessGrant,
  workspaceId: string,
  request: CreateBrowserSessionRequestValue,
  placement: InteractionPlacement,
  attachedDeviceWorkspaceId?: string,
) {
  if (request.storageMode === "ephemeral_context" && placement.kind !== "sandbox_group") {
    throw new BrowserControlUnsupportedError(
      "Ephemeral contexts require a managed sandbox placement",
    );
  }
  const attached = placement.kind === "attached_device";
  const external = placement.kind === "external_provider";
  const engine = attached ? ("chrome" as const) : external ? ("external" as const) : request.engine;
  if (
    request.engine === "lightpanda" &&
    placement.kind !== "sandbox_group" &&
    placement.kind !== "connected_machine"
  ) {
    throw new BrowserControlUnsupportedError(
      "Lightpanda requires a managed sandbox or Connected Machine browser placement",
    );
  }
  return {
    accountId: grant.accountId,
    workspaceId,
    operationId: request.operationId,
    associatedSessionId: request.sessionId,
    actorSubjectId: grant.subjectId,
    name: request.name ?? "Browser",
    initialUrl: request.initialUrl ?? null,
    placement,
    driverId:
      request.storageMode === "ephemeral_context"
        ? EPHEMERAL_CHROMIUM_DRIVER_ID
        : engine === "lightpanda"
          ? LIGHTPANDA_DRIVER_ID
          : external
            ? EXTERNAL_BROWSER_DRIVER_ID
            : BROWSER_DRIVER_ID,
    engine,
    headless: attached ? false : request.headless,
    identityId: request.identityId ?? null,
    baseRevisionId: request.baseRevisionId ?? null,
    networkRouteId: request.networkRouteId ?? null,
    linkedComputerSessionId: request.linkedComputerSessionId ?? null,
    resolveDefaultRevision:
      !attached &&
      !external &&
      request.identityId !== undefined &&
      request.baseRevisionId === undefined,
    ...(attached
      ? { capabilities: ATTACHED_BROWSER_SESSION_CAPABILITIES }
      : external
        ? { capabilities: EXTERNAL_BROWSER_SESSION_CAPABILITIES }
        : engine === "lightpanda"
          ? { capabilities: LIGHTPANDA_BROWSER_SESSION_CAPABILITIES }
          : {}),
    attachedDeviceWorkspaceId: attached ? (attachedDeviceWorkspaceId ?? null) : null,
  };
}

function assertCreateReplay(
  request: CreateBrowserSessionRequestValue,
  session: BrowserSessionValue,
): void {
  if (request.placement && !sameInteractionPlacement(request.placement, session.placement)) {
    throw new BrowserSessionOperationConflictError(
      "BrowserSession create operation is bound to another placement",
    );
  }
  if (request.storageMode !== browserSessionStorageMode(session)) {
    throw new BrowserSessionOperationConflictError(
      "BrowserSession create operation is bound to another storage mode",
    );
  }
  const expectedEngine =
    session.placement.kind === "attached_device"
      ? "chrome"
      : session.placement.kind === "external_provider"
        ? "external"
        : request.engine;
  if (session.engine !== expectedEngine) {
    throw new BrowserSessionOperationConflictError(
      "BrowserSession create operation is bound to another browser engine",
    );
  }
  if ((request.identityId ?? null) !== session.identityId) {
    throw new BrowserSessionOperationConflictError(
      "BrowserSession create operation is bound to another identity",
    );
  }
  if ((request.networkRouteId ?? null) !== session.networkRouteId) {
    throw new BrowserSessionOperationConflictError(
      "BrowserSession create operation is bound to another network route",
    );
  }
  if (request.baseRevisionId !== undefined && request.baseRevisionId !== session.baseRevisionId) {
    throw new BrowserSessionOperationConflictError(
      "BrowserSession create operation is bound to another revision",
    );
  }
  if ((request.linkedComputerSessionId ?? null) !== session.linkedComputerSessionId) {
    throw new BrowserSessionOperationConflictError(
      "BrowserSession create operation is bound to another ComputerSession",
    );
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
