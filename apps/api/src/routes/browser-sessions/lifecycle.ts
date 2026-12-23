import {
  type AccessGrant,
  BROWSER_STATE_ARTIFACT_CONTENT_TYPE,
  type BrowserSession as BrowserSessionValue,
  BrowserSessionHeartbeatResponse,
  BrowserSessionLifecycleRequest,
  BrowserSessionMutationResponse,
  type InteractionPlacement,
  PublishBrowserRevisionRequest,
  PublishBrowserRevisionResponse,
  browserSessionStorageMode,
} from "@opengeni/contracts";
import { type ApiRouteDeps, requireAccessGrant } from "@opengeni/core";
import {
  BrowserIdentityConflictError,
  type BrowserPrivateCheckpointAuthority,
  type BrowserRevisionArtifactAuthority,
  BrowserSessionStateError,
  activateBrowserSession,
  commitBrowserRevisionPublication,
  completeBrowserSessionEnd,
  continueExpiredBrowserSessionResume,
  dispatchBrowserRevisionPublication,
  dispatchBrowserSessionOperation,
  failBrowserRevisionPublication,
  failBrowserSessionResume,
  failBrowserSessionResumePreparation,
  failPreparedBrowserSessionEnd,
  getBrowserPrivateCheckpointAuthority,
  getBrowserRevisionArtifactAuthority,
  getBrowserSessionControlRecord,
  getExpiredBrowserSessionResume,
  interactionControllerGone,
  prepareBrowserRevisionPublication,
  prepareBrowserSessionEnd,
  prepareBrowserSessionResume,
  settleExpiredBrowserSessionResume,
} from "@opengeni/db";
import {
  type BrowserControlClient,
  BrowserControlRequestError,
  type RestorePlacementBrowserStateInput,
  provisionBrowserControlClient,
} from "@opengeni/runtime/sandbox";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { attachedBrowserViewer } from "../../attached-browser-viewer";
import {
  deriveBrowserControllerAdminToken,
  deriveBrowserSessionControllerTokens,
} from "../../browser-controller-authority";
import { logStalledBrowserFrames } from "../../browser-frame-health";
import {
  endBrowserDiscardingLostRuntime,
  endExpiredResumeSettingAsideInterruptedLaunch,
} from "../../browser-lost-runtime-end";
import {
  browserStateArtifactAad,
  browserStateManifestDigest,
  browserStateObjectKey,
  deriveBrowserStateDataKey,
  wrapBrowserStateDataKey,
} from "../../browser-state-authority";
import {
  recordSourcePlacementMove,
  retireFormerPlacementControllers,
  retireSourceFormerPlacements,
} from "../../former-placement-retirement";
import { withInteractionHolderHeartbeat } from "../../interaction-holder-heartbeat";
import {
  observeBrowserRevisionPublication,
  observeLifecycleResult,
} from "../../interaction-metrics";
import { releaseBrowserPasskeys } from "../../interaction-secrets";
import type { ActiveBrowserControllers } from "./active-controllers";
import { browserRouteError } from "./errors";
import { type BrowserPlacements, ensureLinkedComputerController } from "./placements";
import {
  BROWSER_STATE_UPLOAD_CLEANUP_GRACE_MS,
  BrowserControllerFull,
  authorizeSourceSession,
  browserAuthorityRoot,
  browserControllerCapacityExhausted,
  browserRevisionMaterialization,
  browserRouteSession,
  browserRuntimeTransport,
  ensureDispatchedGeneration,
  ensureHeadedBrowserDisplayStack,
  ensureInteractionHolder,
  interactionFailure,
  interactionHolderId,
  isTerminalOperation,
  nativeBrowserControllerAuthority,
  parseEmptyJsonBody,
  parseJsonBody,
  placementClientOptions,
  prepareBrowserArtifactRestore,
  provisionController,
  releaseInteractionHolder,
  requestOrigin,
  requireBrowserStateRoot,
  requireOperationGeneration,
  requireSourceSession,
  requireUuidParam,
  signedUrlAudienceForPlacement,
} from "./requests";
import {
  prepareBrowserStateRestore,
  resolveActiveBrowserNetworkRouteLaunch,
  resolveBrowserNetworkRouteLaunch,
} from "./restore";
import type { BrowserSuspension } from "./suspension";

export function registerBrowserLifecycleRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: BrowserPlacements,
  controllers: ActiveBrowserControllers,
  suspension: BrowserSuspension,
): void {
  const { withBrowserPlacement, browserRoutePreamble } = placements;
  const { withActiveBrowserController } = controllers;
  const {
    suspendLeastRecentlyUsedBrowser,
    suspendBrowserSessionCheckpoint,
    finishSuspendedBrowserControllerCleanup,
  } = suspension;
  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/heartbeat",
    async (context) => {
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:read",
      );
      await parseEmptyJsonBody(context);
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.read",
        "browser.read",
        async ({ sessionClient, binding }) => {
          await sessionClient.listTargets();
          // Live views send this heartbeat while they are open, so a view
          // whose picture stopped is recorded here with the reason.
          await logStalledBrowserFrames(sessionClient, browserSessionId);
          return BrowserSessionHeartbeatResponse.parse({
            browserSessionId,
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
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/revisions",
    async (context) => {
      const workspaceId = context.req.param("workspaceId") ?? "";
      const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:control");
      const browserSessionId = requireUuidParam(context, "browserSessionId");
      const request = await parseJsonBody(context, PublishBrowserRevisionRequest);
      const startedAtMs = performance.now();
      try {
        const record = await getBrowserSessionControlRecord(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          browserSessionId,
        });
        await authorizeSourceSession(deps, grant, record.sourceSessionId, "session.control");
        const publicationInput = {
          accountId: grant.accountId,
          workspaceId,
          operationId: request.operationId,
          browserSessionId,
          identityId: request.identityId,
          expectedHeadGeneration: request.expectedHeadGeneration,
          advanceDefault: request.advanceDefault,
          actorSubjectId: grant.subjectId,
        };
        const prepared = await prepareBrowserRevisionPublication(deps.db, publicationInput);
        if (prepared.kind === "completed") {
          const parsed = PublishBrowserRevisionResponse.parse(prepared.response);
          observeBrowserRevisionPublication(deps.observability, startedAtMs, parsed);
          return context.json(parsed, 200);
        }
        const objectStorage = deps.objectStorage;
        if (!objectStorage) {
          throw new HTTPException(503, {
            message: "browser state storage is not configured",
          });
        }

        const response = await withActiveBrowserController(
          context,
          grant,
          workspaceId,
          browserSessionId,
          "session.control",
          "browser.control",
          async ({ client, binding, record: activeRecord }) => {
            if (
              prepared.browserSessionId !== browserSessionId ||
              prepared.controllerGeneration !== binding.controllerGeneration
            ) {
              throw new BrowserIdentityConflictError(
                "BrowserRevision publication belongs to a stale controller",
              );
            }
            const rootKey = requireBrowserStateRoot(deps);
            const objectKey = browserStateObjectKey(workspaceId, request.operationId);
            const dataKey = deriveBrowserStateDataKey(rootKey, {
              accountId: grant.accountId,
              workspaceId,
              browserSessionId,
              operationId: request.operationId,
              objectKey,
            });
            const aad = browserStateArtifactAad({
              accountId: grant.accountId,
              workspaceId,
              objectKey,
            });
            try {
              const dispatched = await dispatchBrowserRevisionPublication(deps.db, {
                ...publicationInput,
                controllerGeneration: binding.controllerGeneration,
                stateUpload: {
                  objectKey,
                  cleanupAfter: new Date(Date.now() + BROWSER_STATE_UPLOAD_CLEANUP_GRACE_MS),
                },
              });
              if (dispatched.kind === "completed") return dispatched.response;
              const signed = await objectStorage.createPutUrl({
                key: objectKey,
                contentType: BROWSER_STATE_ARTIFACT_CONTENT_TYPE,
                audience: signedUrlAudienceForPlacement(activeRecord.session.placement),
              });

              let receipt;
              try {
                receipt = await client.captureState({
                  browserSessionId,
                  controllerGeneration: binding.controllerGeneration,
                  operationId: request.operationId,
                  objectKey,
                  afterCapture: "restart",
                  dataKey,
                  aad,
                  upload: {
                    url: signed.url,
                    requiredHeaders: signed.requiredHeaders,
                    expiresAt: signed.expiresAt.toISOString(),
                  },
                });
              } catch (error) {
                await settleBrowserRevisionCaptureFailure(
                  deps,
                  {
                    accountId: grant.accountId,
                    workspaceId,
                    operationId: request.operationId,
                    browserSessionId,
                    controllerGeneration: binding.controllerGeneration,
                  },
                  error,
                );
                throw error;
              }

              const materialization = browserRevisionMaterialization(
                receipt.manifest,
                activeRecord.session.placement,
              );
              const encryptedDataKey = wrapBrowserStateDataKey(rootKey, dataKey, {
                accountId: grant.accountId,
                workspaceId,
                objectKey,
                artifactDigest: receipt.artifactDigest,
                contentDigest: receipt.contentDigest,
              });
              return await commitBrowserRevisionPublication(deps.db, {
                ...publicationInput,
                controllerGeneration: binding.controllerGeneration,
                manifestDigest: browserStateManifestDigest(receipt.manifest),
                artifacts: [
                  {
                    kind: "chromium_profile",
                    format: receipt.format,
                    artifactDigest: receipt.artifactDigest,
                    contentDigest: receipt.contentDigest,
                    manifestDigest: browserStateManifestDigest(receipt.manifest),
                    objectKey,
                    encryptedDataKey,
                    sizeBytes: receipt.sizeBytes,
                    materialization,
                  },
                ],
              });
            } finally {
              dataKey.fill(0);
              rootKey.fill(0);
              aad.fill(0);
            }
          },
        );
        const parsed = PublishBrowserRevisionResponse.parse(response);
        observeBrowserRevisionPublication(deps.observability, startedAtMs, parsed);
        return context.json(parsed, parsed.replayed ? 200 : 201);
      } catch (error) {
        throw browserRouteError(error);
      }
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/suspend",
    async (context) => {
      const workspaceId = context.req.param("workspaceId");
      const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:control");
      const browserSessionId = requireUuidParam(context, "browserSessionId");
      const request = await parseJsonBody(context, BrowserSessionLifecycleRequest);
      const startedAtMs = performance.now();
      try {
        const before = await getBrowserSessionControlRecord(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          browserSessionId,
        });
        await authorizeSourceSession(deps, grant, before.sourceSessionId, "session.control");
        const parsed = await suspendBrowserSessionCheckpoint(
          context,
          grant,
          workspaceId,
          browserSessionId,
          request.operationId,
          { before, recoverController: true },
        );
        observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
        return context.json(parsed, 200);
      } catch (error) {
        throw browserRouteError(error);
      }
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/resume",
    async (context) => {
      const workspaceId = context.req.param("workspaceId");
      const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:control");
      const browserSessionId = requireUuidParam(context, "browserSessionId");
      const request = await parseJsonBody(context, BrowserSessionLifecycleRequest);
      const startedAtMs = performance.now();
      const origin = requestOrigin(context, deps.settings);
      let restore: RestorePlacementBrowserStateInput | null = null;
      let preparedForDispatch = false;
      try {
        let before = await getBrowserSessionControlRecord(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          browserSessionId,
        });
        await authorizeSourceSession(deps, grant, before.sourceSessionId, "session.control");
        if (
          before.session.lifecycle === "lost" &&
          (before.session.failureCode === "controller_transition_expired" ||
            before.session.failureCode === "controller_resource_missing")
        ) {
          // A resume whose transition expired never activated; a browser whose
          // suspension found its controller restarted kept running past its
          // checkpoint. When the controller still holds that generation's
          // working copy, continue the same browser from it; nothing is
          // restored over it or discarded.
          const continued = await continueExpiredBrowserResume(
            context,
            grant,
            workspaceId,
            browserSessionId,
            request.operationId,
          );
          if ("continued" in continued) {
            const parsed = BrowserSessionMutationResponse.parse(continued.continued);
            observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
            return context.json(parsed, 200);
          }
          // Otherwise end an expired resume's retained controller generation,
          // then resume normally from the same durable state.
          await settleExpiredBrowserResume(
            context,
            grant,
            workspaceId,
            browserSessionId,
            continued.unavailable,
          );
          before = await getBrowserSessionControlRecord(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            browserSessionId,
          });
        }
        if (before.session.lifecycle === "suspended" && before.session.controller) {
          await finishSuspendedBrowserControllerCleanup(
            context,
            grant,
            workspaceId,
            browserSessionId,
          );
          before = await getBrowserSessionControlRecord(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            browserSessionId,
          });
        }
        const authority = browserAuthorityRoot(deps);
        const prepared = await prepareBrowserSessionResume(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          browserSessionId,
          operationId: request.operationId,
          actorSubjectId: grant.subjectId,
        });
        if (isTerminalOperation(prepared.operation.state)) {
          const parsed = BrowserSessionMutationResponse.parse(prepared);
          observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
          return context.json(parsed, 200);
        }
        // From here until controller dispatch, any failure (state restore,
        // an offline or moved placement, dispatch itself) returns the browser
        // to suspended in the catch below, so a later resume can start over.
        preparedForDispatch = true;

        const privateCheckpoint = await getBrowserPrivateCheckpointAuthority(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          browserSessionId,
        });
        const revisionAuthority = privateCheckpoint
          ? null
          : await requireBrowserRevisionRestoreAuthority(deps, grant, prepared.session);
        // Signed for a short time, so a retry after making room signs anew.
        const prepareRestore = async () => {
          restore?.dataKey.fill(0);
          restore?.aad.fill(0);
          restore = privateCheckpoint
            ? await prepareBrowserPrivateCheckpointRestore(
                deps,
                grant,
                prepared.session,
                privateCheckpoint,
              )
            : await prepareBrowserStateRestore(
                deps,
                grant,
                prepared.session,
                prepared.session.placement,
                revisionAuthority,
              );
          if (!restore) {
            throw new BrowserSessionStateError("BrowserSession has no restorable durable state");
          }
        };
        await prepareRestore();

        const sourceSession = await browserRouteSession(
          deps,
          grant,
          before,
          await requireSourceSession(deps, workspaceId, before.sourceSessionId),
          "session.control",
        );
        // A full controller saves its least recently used idle browser once,
        // as for a create, so a saved browser can come back while the machine
        // is at its limit.
        let capacitySuspendAllowed = true;
        const resumeOnPlacement = () =>
          withBrowserPlacement(
            sourceSession,
            grant,
            prepared.session.placement,
            before.deviceWorkspaceId,
            null,
            "browser.resume",
            context.req.raw.signal,
            async (placement) => {
              const networkRoute = await resolveBrowserNetworkRouteLaunch({
                deps,
                grant,
                workspaceId,
                browserSessionId,
                operationId: request.operationId,
                rootSecret: authority,
                placement: placement.placement,
              });
              const interactionHeld = await ensureInteractionHolder(
                deps,
                grant,
                sourceSession,
                browserSessionId,
                placement,
                context.req.raw.signal,
              );
              const record = await ensureDispatchedGeneration(
                deps,
                grant,
                workspaceId,
                browserSessionId,
                request.operationId,
                placement.placementInstanceId,
              ).catch(async (error: unknown) => {
                if (interactionHeld) {
                  await releaseInteractionHolder(
                    deps,
                    grant,
                    workspaceId,
                    browserSessionId,
                    placement.controllerHostSandboxGroupId,
                  ).catch(() => undefined);
                }
                throw error;
              });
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
                browserSessionId,
                placement: placement.placement,
                placementInstanceId: placement.placementInstanceId,
                controllerGeneration,
                tokenGeneration: record.tokenGeneration,
              });
              let client: BrowserControlClient | undefined;
              const resumed: {
                result: Awaited<ReturnType<BrowserControlClient["createSession"]>> | null;
              } = { result: null };
              try {
                // The heartbeat covers everything after dispatch, including
                // provisioning the controller.
                await withInteractionHolderHeartbeat(
                  deps,
                  {
                    grant,
                    workspaceId,
                    sandboxGroupId: placement.controllerHostSandboxGroupId,
                    holderId: interactionHolderId(browserSessionId),
                    operationId: request.operationId,
                    resourceId: browserSessionId,
                    controllerGeneration,
                  },
                  async () => {
                    ({ client } = await provisionBrowserControlClient(placement.session, {
                      adminToken,
                      nativeAuthority: nativeBrowserControllerAuthority(workspaceId, placement),
                      ...(origin ? { allowedOrigins: [origin] } : {}),
                      ...placementClientOptions(placement),
                    }));
                    const linkedComputer = await ensureLinkedComputerController(
                      deps,
                      grant,
                      prepared.session,
                      placement,
                      client,
                    );
                    await ensureHeadedBrowserDisplayStack(
                      placement.session,
                      prepared.session.headless,
                      linkedComputer !== null,
                    );
                    resumed.result = await client.createSession({
                      browserSessionId,
                      controllerGeneration,
                      tokenGeneration: record.tokenGeneration,
                      ...tokens,
                      headed: !prepared.session.headless,
                      transport: browserRuntimeTransport(prepared.session, placement.transport),
                      ...(linkedComputer ? { linkedComputer } : {}),
                      ...(networkRoute ? { networkRoute } : {}),
                      restore: restore!,
                    });
                    return resumed.result;
                  },
                );
              } catch (error) {
                // A provisioning failure propagates unchanged: no controller
                // was reached, so there is nothing to clean up.
                if (!client) throw error;
                if (capacitySuspendAllowed && browserControllerCapacityExhausted(error)) {
                  capacitySuspendAllowed = false;
                  throw new BrowserControllerFull(
                    placement.placement,
                    placement.placementInstanceId,
                    {
                      operationId: request.operationId,
                      browserSessionId,
                      sandboxGroupId: placement.controllerHostSandboxGroupId,
                      controllerGeneration,
                    },
                  );
                }
                if (!isDefiniteBrowserControllerFailure(error)) throw error;
                try {
                  await client.endSession(
                    { browserSessionId, controllerGeneration },
                    { removeState: true },
                  );
                } catch (cleanupError) {
                  if (
                    !(
                      cleanupError instanceof BrowserControlRequestError &&
                      cleanupError.status === 404
                    )
                  ) {
                    throw cleanupError;
                  }
                }
                const failed = await failBrowserSessionResume(deps.db, {
                  accountId: grant.accountId,
                  workspaceId,
                  operationId: request.operationId,
                  browserSessionId,
                  controllerGeneration,
                  error: interactionFailure(error),
                });
                if (interactionHeld) {
                  await releaseInteractionHolder(
                    deps,
                    grant,
                    workspaceId,
                    browserSessionId,
                    placement.controllerHostSandboxGroupId,
                  ).catch(() => undefined);
                }
                return failed;
              }
              return await activateBrowserSession(deps.db, {
                accountId: grant.accountId,
                workspaceId,
                operationId: request.operationId,
                browserSessionId,
                controller: {
                  controllerId: "opengeni-browserd",
                  controllerGeneration,
                  placementInstanceId: placement.placementInstanceId,
                },
                engineVersion: null,
                display: resumed.result?.display ?? null,
              });
            },
          );
        let response: Awaited<ReturnType<typeof resumeOnPlacement>>;
        try {
          response = await resumeOnPlacement();
        } catch (error) {
          if (!(error instanceof BrowserControllerFull)) throw error;
          await suspendLeastRecentlyUsedBrowser(
            context,
            grant,
            workspaceId,
            sourceSession,
            error,
            browserSessionId,
          );
          await prepareRestore();
          response = await resumeOnPlacement();
        }
        const parsed = BrowserSessionMutationResponse.parse(response);
        observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
        return context.json(parsed, 200);
      } catch (error) {
        if (preparedForDispatch) {
          // A no-op once the operation was dispatched: that path settles
          // through the controller result or the transition reaper instead.
          await failBrowserSessionResumePreparation(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            operationId: request.operationId,
            browserSessionId,
            error: interactionFailure(error),
          }).catch(() => undefined);
        }
        throw browserRouteError(error);
      } finally {
        // Assigned inside prepareRestore, which narrowing cannot follow.
        const preparedRestore = restore as RestorePlacementBrowserStateInput | null;
        preparedRestore?.dataKey.fill(0);
        preparedRestore?.aad.fill(0);
      }
    },
  );

  /** Continue an expired resume on its retained controller generation when the
   * controller still holds that generation's own working copy (a resident
   * browser, or its preserved profile and launch receipt after the controller
   * restarted). The controller's existing same-generation recovery adopts or
   * relaunches it from that directory, so the record, its history and the
   * possibly newer working profile all survive. When the browser cannot be
   * continued this way it returns why, leaving the record unchanged for the
   * settle-and-restore path. */
  async function continueExpiredBrowserResume(
    context: Context,
    grant: AccessGrant,
    workspaceId: string,
    browserSessionId: string,
    operationId: string,
  ): Promise<ExpiredBrowserResumeContinuation> {
    const expired = await getExpiredBrowserSessionResume(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      browserSessionId,
    });
    if (!expired?.controllerGeneration) return { unavailable: null };
    const controllerGeneration = expired.controllerGeneration;
    const record = await getBrowserSessionControlRecord(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      browserSessionId,
    });
    const retained = record.session.controller;
    // A restarted controller's binding was cleared when its suspension failed;
    // the generation of that suspension still owns the working copy.
    if (retained ? retained.controllerGeneration !== controllerGeneration : expired.settleable) {
      throw new BrowserSessionStateError("BrowserSession controller authority changed", {
        rejectionReason: "controller_stale",
      });
    }
    // Only a private profile has a working copy the controller can adopt.
    if (browserSessionStorageMode(record.session) !== "private_profile") {
      return { unavailable: "It kept no private profile to continue" };
    }
    const rootSecret = browserAuthorityRoot(deps);
    const sourceSession = await browserRouteSession(
      deps,
      grant,
      record,
      await requireSourceSession(deps, workspaceId, record.sourceSessionId),
      "session.control",
    );
    if (
      record.session.placement.kind === "connected_machine" &&
      sourceSession.activeSandboxId !== record.session.placement.sandboxId
    ) {
      return {
        unavailable:
          "The chat that created it is no longer attached to the machine the browser ran on",
      };
    }
    return await withBrowserPlacement(
      sourceSession,
      grant,
      record.session.placement,
      record.deviceWorkspaceId,
      retained?.placementInstanceId ?? null,
      "browser.resume",
      context.req.raw.signal,
      async (placement): Promise<ExpiredBrowserResumeContinuation> => {
        const binding = retained ?? {
          controllerId: "opengeni-browserd",
          controllerGeneration,
          placementInstanceId: placement.placementInstanceId,
        };
        const transport = browserRuntimeTransport(record.session, placement.transport);
        if (
          transport.kind !== "managed" ||
          transport.engine !== "chromium" ||
          transport.ephemeralPartition
        ) {
          return { unavailable: "Its browser keeps no working copy that can be continued" };
        }
        const client = await provisionController(
          deps,
          grant,
          record,
          placement,
          requestOrigin(context, deps.settings),
        );
        let linkedComputer: Awaited<ReturnType<typeof ensureLinkedComputerController>>;
        try {
          linkedComputer = await ensureLinkedComputerController(
            deps,
            grant,
            record.session,
            placement,
            client,
          );
        } catch (error) {
          // Its working copy was launched on a desktop that is gone.
          if (error instanceof BrowserSessionStateError) {
            return { unavailable: "The desktop it was launched on is gone" };
          }
          throw error;
        }
        const networkRoute = await resolveActiveBrowserNetworkRouteLaunch({
          deps,
          grant,
          record,
          placement: placement.placement,
        });
        const tokens = deriveBrowserSessionControllerTokens({
          rootSecret,
          accountId: grant.accountId,
          workspaceId,
          browserSessionId,
          placement: placement.placement,
          placementInstanceId: placement.placementInstanceId,
          controllerGeneration: binding.controllerGeneration,
          tokenGeneration: record.tokenGeneration,
        });
        const interactionHeld = await ensureInteractionHolder(
          deps,
          grant,
          sourceSession,
          browserSessionId,
          placement,
          context.req.raw.signal,
        );
        const release = async () => {
          if (!interactionHeld) return;
          await releaseInteractionHolder(
            deps,
            grant,
            workspaceId,
            browserSessionId,
            placement.controllerHostSandboxGroupId,
          ).catch(() => undefined);
        };
        const adopted: {
          result: Awaited<ReturnType<BrowserControlClient["createSession"]>> | null;
        } = { result: null };
        try {
          await withInteractionHolderHeartbeat(
            deps,
            {
              grant,
              workspaceId,
              sandboxGroupId: placement.controllerHostSandboxGroupId,
              holderId: interactionHolderId(browserSessionId),
              operationId,
              // This operation is recorded only after the controller adopts
              // the working copy; until then the expired resume holds authority.
              continuesExpiredBrowserResume: true,
              resourceId: browserSessionId,
              controllerGeneration: binding.controllerGeneration,
            },
            async () => {
              await ensureHeadedBrowserDisplayStack(
                placement.session,
                record.session.headless,
                linkedComputer !== null,
              );
              adopted.result = await client.createSession({
                browserSessionId,
                controllerGeneration: binding.controllerGeneration,
                tokenGeneration: record.tokenGeneration,
                ...tokens,
                headed: !record.session.headless,
                transport,
                recoverExistingWorkingDirectory: true,
                ...(linkedComputer ? { linkedComputer } : {}),
                ...(networkRoute ? { networkRoute } : {}),
              });
            },
          );
        } catch (error) {
          // The controller proves no adoptable working copy for this generation
          // (none was completed, or its authority or profile changed): leave
          // the record for the settle-and-restore path.
          if (
            isDefiniteBrowserControllerFailure(error) &&
            error instanceof BrowserControlRequestError &&
            error.error.code === "resource_unavailable"
          ) {
            await release();
            console.warn("browser working copy could not be continued", {
              browserSessionId,
              controllerGeneration: binding.controllerGeneration,
              failure: interactionFailure(error),
            });
            return { unavailable: error.error.message };
          }
          throw error;
        }
        return {
          continued: await continueExpiredBrowserSessionResume(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            browserSessionId,
            operationId,
            actorSubjectId: grant.subjectId,
            controller: binding,
            display: adopted.result?.display ?? null,
          }),
        };
      },
    );
  }

  /** End the retained controller generation of an expired resume and return
   * the browser to suspended. Other lost browsers are left unchanged so the
   * normal resume preparation refuses them. */
  async function settleExpiredBrowserResume(
    context: Context,
    grant: AccessGrant,
    workspaceId: string,
    browserSessionId: string,
    unavailable: string | null,
  ): Promise<void> {
    const expired = await getExpiredBrowserSessionResume(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      browserSessionId,
    });
    if (!expired) return;
    if (!expired.settleable) {
      // It ran past its checkpoint, so returning it to that checkpoint would
      // silently discard newer state.
      throw new BrowserSessionStateError(
        unavailable
          ? `BrowserSession was lost when its controller restarted, and its working copy could not be recovered. ${unavailable}`
          : "BrowserSession was lost when its controller restarted, and its working copy could not be recovered",
      );
    }
    const record = await getBrowserSessionControlRecord(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      browserSessionId,
    });
    const binding = record.session.controller;
    if ((binding?.controllerGeneration ?? null) !== expired.controllerGeneration) {
      throw new BrowserSessionStateError("BrowserSession controller authority changed", {
        rejectionReason: "controller_stale",
      });
    }
    if (binding) {
      browserAuthorityRoot(deps);
      const sourceSession = await browserRouteSession(
        deps,
        grant,
        record,
        await requireSourceSession(deps, workspaceId, record.sourceSessionId),
        "session.control",
      );
      await withBrowserPlacement(
        sourceSession,
        grant,
        record.session.placement,
        record.deviceWorkspaceId,
        binding.placementInstanceId,
        "browser.resume",
        context.req.raw.signal,
        async (placement) => {
          const client = await provisionController(
            deps,
            grant,
            record,
            placement,
            requestOrigin(context, deps.settings),
          );
          // A resident or provably never-completed launch is ended exactly; an
          // interrupted launch whose profile no browser runs is set aside
          // intact; a launch that completed (adoptable) or whose profile may
          // be in use stays preserved and refuses this resume.
          await endExpiredResumeSettingAsideInterruptedLaunch(client, {
            browserSessionId,
            controllerGeneration: binding.controllerGeneration,
          });
        },
      );
    }
    await settleExpiredBrowserSessionResume(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      browserSessionId,
      expectedControllerGeneration: expired.controllerGeneration,
    });
    await releaseInteractionHolder(
      deps,
      grant,
      workspaceId,
      browserSessionId,
      record.controllerHostSandboxGroupId,
    ).catch(() => undefined);
  }
}

export function registerBrowserEndRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: BrowserPlacements,
): void {
  const { interactionSecrets, channelServices, withBrowserPlacement } = placements;
  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/end",
    async (context) => {
      const workspaceId = context.req.param("workspaceId");
      const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:control");
      const browserSessionId = requireUuidParam(context, "browserSessionId");
      const request = await parseJsonBody(context, BrowserSessionLifecycleRequest);
      const startedAtMs = performance.now();
      const origin = requestOrigin(context, deps.settings);
      let endPreparation: {
        restoreLifecycle: BrowserSessionValue["lifecycle"];
        restoreFailureCode: string | null;
        expectedControllerGeneration: string | null;
      } | null = null;
      try {
        let before = await getBrowserSessionControlRecord(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          browserSessionId,
        });
        await authorizeSourceSession(deps, grant, before.sourceSessionId, "session.control");
        // Still live on a machine its task has since moved away from: record
        // the move now, so the retirement below ends it there in this call.
        if (
          before.session.lifecycle !== "lost" &&
          before.session.controller &&
          before.session.placement?.kind === "connected_machine" &&
          (await recordSourcePlacementMove(channelServices, {
            grant,
            sourceSessionId: before.sourceSessionId,
            connectedSandboxId: before.session.placement.sandboxId,
          }))
        ) {
          before = await getBrowserSessionControlRecord(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            browserSessionId,
          });
        }
        if (
          before.session.lifecycle === "lost" &&
          before.session.failureCode === "source_placement_changed" &&
          before.session.controller &&
          before.session.placement?.kind === "connected_machine"
        ) {
          // The task moved away, so its route no longer reaches the machine
          // this browser still runs on. Stop it there first; the end below
          // then has no controller left to reach.
          const retirement = await retireFormerPlacementControllers(channelServices, {
            grant,
            sourceSessionId: before.sourceSessionId,
            connectedSandboxId: before.session.placement.sandboxId,
            browserSessionIds: [browserSessionId],
            computerSessionIds: [],
            origin,
            waitSignal: context.req.raw.signal,
          });
          if (retirement.remaining.length > 0) {
            throw new BrowserSessionStateError(
              "This browser still runs on the Connected Machine its task moved away from, and that machine could not stop it now. Try again when the machine is online.",
            );
          }
          // The machine is reachable again: end anything else this task left
          // on it too, without making this request wait.
          void retireSourceFormerPlacements(channelServices, {
            grant,
            sourceSessionId: before.sourceSessionId,
            origin: null,
          });
          before = await getBrowserSessionControlRecord(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            browserSessionId,
          });
        }
        if (before.session.controller) browserAuthorityRoot(deps);
        const prepared = await prepareBrowserSessionEnd(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          browserSessionId,
          operationId: request.operationId,
          actorSubjectId: grant.subjectId,
          expectedLifecycle: before.session.lifecycle,
          expectedFailureCode: before.session.failureCode,
          expectedControllerGeneration: before.session.controller?.controllerGeneration ?? null,
        });
        if (isTerminalOperation(prepared.operation.state)) {
          if (prepared.operation.state === "completed") {
            await releaseInteractionHolder(
              deps,
              grant,
              workspaceId,
              browserSessionId,
              before.controllerHostSandboxGroupId,
            ).catch(() => undefined);
            await releaseBrowserPasskeys(interactionSecrets, browserSessionId);
          }
          const parsed = BrowserSessionMutationResponse.parse(prepared);
          observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
          return context.json(parsed, 200);
        }
        if (before.session.lifecycle !== "ending") {
          endPreparation = {
            restoreLifecycle: before.session.lifecycle,
            restoreFailureCode: before.session.failureCode,
            expectedControllerGeneration: before.session.controller?.controllerGeneration ?? null,
          };
        }

        const record = await getBrowserSessionControlRecord(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          browserSessionId,
          operationId: request.operationId,
        });
        const binding = record.session.controller;
        // A browser with no controller, or whose controller can never be
        // reached again, ends here: nothing physical remains to clean up, and
        // completing under the bound generation fences that controller off.
        if (
          !binding ||
          (await browserControllerGone(
            grant,
            workspaceId,
            record.session.placement,
            record.deviceWorkspaceId,
            binding.placementInstanceId,
          ))
        ) {
          const completed = await completeBrowserSessionEnd(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            operationId: request.operationId,
            browserSessionId,
            expectedControllerGeneration: binding?.controllerGeneration ?? null,
          });
          await releaseInteractionHolder(
            deps,
            grant,
            workspaceId,
            browserSessionId,
            record.controllerHostSandboxGroupId,
          ).catch(() => undefined);
          await releaseBrowserPasskeys(interactionSecrets, browserSessionId);
          const parsed = BrowserSessionMutationResponse.parse(completed);
          observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
          return context.json(parsed, 200);
        }
        const sourceSession = await requireSourceSession(deps, workspaceId, record.sourceSessionId);
        const response = await withBrowserPlacement(
          sourceSession,
          grant,
          record.session.placement,
          record.deviceWorkspaceId,
          binding.placementInstanceId,
          "browser.end",
          context.req.raw.signal,
          async (placement) => {
            await dispatchBrowserSessionOperation(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              operationId: request.operationId,
              browserSessionId,
              controllerGeneration: binding.controllerGeneration,
            });
            // The heartbeat covers everything after dispatch, including
            // provisioning the controller.
            await withInteractionHolderHeartbeat(
              deps,
              {
                grant,
                workspaceId,
                sandboxGroupId: placement.controllerHostSandboxGroupId,
                holderId: interactionHolderId(browserSessionId),
                operationId: request.operationId,
                resourceId: browserSessionId,
                controllerGeneration: binding.controllerGeneration,
              },
              async () => {
                const client = await provisionController(deps, grant, record, placement, origin);
                try {
                  await endBrowserDiscardingLostRuntime(client, {
                    browserSessionId,
                    controllerGeneration: binding.controllerGeneration,
                  });
                } catch (error) {
                  // Physical absence already satisfies an exact end. A stale live
                  // generation is 409 and transport uncertainty remains retryable.
                  if (!(error instanceof BrowserControlRequestError && error.status === 404)) {
                    throw error;
                  }
                }
              },
            );
            const completed = await completeBrowserSessionEnd(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              operationId: request.operationId,
              browserSessionId,
              expectedControllerGeneration: binding.controllerGeneration,
            });
            await releaseInteractionHolder(
              deps,
              grant,
              workspaceId,
              browserSessionId,
              placement.controllerHostSandboxGroupId,
            ).catch(() => undefined);
            await releaseBrowserPasskeys(interactionSecrets, browserSessionId);
            return completed;
          },
        );
        const parsed = BrowserSessionMutationResponse.parse(response);
        observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
        return context.json(parsed, 200);
      } catch (error) {
        if (endPreparation) {
          await failPreparedBrowserSessionEnd(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            browserSessionId,
            operationId: request.operationId,
            ...endPreparation,
            error: interactionFailure(error),
          });
        }
        throw browserRouteError(error);
      }
    },
  );

  /** See `interactionControllerGone`: a removed machine, or a Chrome profile
   * that is disconnected, restarted, gone or no longer reachable here; a
   * managed browser on a machine that is only offline waits. */
  async function browserControllerGone(
    grant: AccessGrant,
    workspaceId: string,
    placement: InteractionPlacement | null,
    deviceWorkspaceId: string | null,
    placementInstanceId: string | null,
  ): Promise<boolean> {
    if (placement?.kind !== "connected_machine" && placement?.kind !== "attached_device") {
      return false;
    }
    return await interactionControllerGone(
      deps.db,
      await attachedBrowserViewer(deps, grant, workspaceId),
      placement.kind === "attached_device"
        ? { ...placement, deviceWorkspaceId, placementInstanceId }
        : placement,
    );
  }
}

async function requireBrowserRevisionRestoreAuthority(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  session: BrowserSessionValue,
): Promise<BrowserRevisionArtifactAuthority> {
  if (!session.identityId || !session.baseRevisionId) {
    throw new BrowserSessionStateError("BrowserSession has no revision recovery authority");
  }
  return await getBrowserRevisionArtifactAuthority(deps.db, {
    accountId: grant.accountId,
    workspaceId: session.workspaceId,
    identityId: session.identityId,
    revisionId: session.baseRevisionId,
  });
}

async function prepareBrowserPrivateCheckpointRestore(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  session: BrowserSessionValue,
  authority: BrowserPrivateCheckpointAuthority,
): Promise<RestorePlacementBrowserStateInput> {
  if (authority.sourceBrowserSessionId !== session.id) {
    throw new BrowserSessionStateError("BrowserSession private checkpoint belongs elsewhere");
  }
  return await prepareBrowserArtifactRestore(
    deps,
    grant,
    session,
    session.placement,
    authority,
    authority.manifestDigest,
  );
}

/** A lost browser continued from its retained working copy, or why it could
 * not be (null when it has no such copy at all). */
type ExpiredBrowserResumeContinuation =
  | { continued: Awaited<ReturnType<typeof continueExpiredBrowserSessionResume>> }
  | { unavailable: string | null };

function isDefiniteBrowserControllerFailure(error: unknown): boolean {
  return (
    error instanceof BrowserControlRequestError &&
    !error.error.retryable &&
    error.error.code !== "outcome_unknown"
  );
}

async function settleBrowserRevisionCaptureFailure(
  deps: ApiRouteDeps,
  input: {
    accountId: string;
    workspaceId: string;
    operationId: string;
    browserSessionId: string;
    controllerGeneration: string;
  },
  error: unknown,
): Promise<void> {
  if (!(error instanceof BrowserControlRequestError)) return;
  const outcomeUnknown = error.error.code === "outcome_unknown";
  if (!outcomeUnknown && error.error.retryable) return;
  await failBrowserRevisionPublication(deps.db, {
    ...input,
    state: outcomeUnknown ? "outcome_unknown" : "failed",
    error: error.error,
  });
}
