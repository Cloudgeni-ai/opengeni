import {
  type AccessGrant,
  BROWSER_STATE_ARTIFACT_CONTENT_TYPE,
  BrowserSessionMutationResponse,
  type Session,
  browserSessionStorageMode,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { type ApiRouteDeps, retainCompletedBrowserDownloads } from "@opengeni/core";
import {
  type BrowserCapacitySuspendClaim,
  BrowserCapacitySuspendClaimRejectedError,
  type BrowserSessionControlRecord,
  BrowserSessionStateError,
  clearSuspendedBrowserSessionController,
  commitBrowserSessionSuspension,
  dispatchBrowserSessionOperation,
  failBrowserSessionSuspension,
  failPreparedBrowserSessionSuspend,
  getBrowserSessionControlRecord,
  listBrowserCapacitySuspendCandidates,
  prepareBrowserSessionSuspend,
} from "@opengeni/db";
import {
  type BrowserControlClient,
  BrowserControlRequestError,
  BrowserControlUnsupportedError,
  type PlacementBrowserStateCaptureReceipt,
  isMissingBrowserControllerSession,
} from "@opengeni/runtime/sandbox";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { randomUUID } from "node:crypto";
import { deriveBrowserSessionControllerTokens } from "../../browser-controller-authority";
import {
  browserStateArtifactAad,
  browserStateManifestDigest,
  browserStateObjectKey,
  deriveBrowserStateDataKey,
  wrapBrowserStateDataKey,
} from "../../browser-state-authority";
import { withInteractionHolderHeartbeat } from "../../interaction-holder-heartbeat";
import type { ActiveBrowserControllers } from "./active-controllers";
import type { BrowserPlacements } from "./placements";
import {
  BROWSER_STATE_UPLOAD_CLEANUP_GRACE_MS,
  type BrowserControllerFull,
  type BrowserPlacement,
  browserAuthorityRoot,
  browserRevisionMaterialization,
  browserRouteSession,
  interactionFailure,
  interactionHolderId,
  isTerminalOperation,
  provisionController,
  releaseInteractionHolder,
  requestOrigin,
  requireBrowserStateRoot,
  requireSourceSession,
  signedUrlAudienceForPlacement,
} from "./requests";

/** Saves a browser session's state and releases its controller. */
export function createBrowserSuspension(
  deps: ApiRouteDeps,
  placements: BrowserPlacements,
  controllers: ActiveBrowserControllers,
) {
  const { withBrowserPlacement } = placements;
  const { withActiveBrowserController } = controllers;
  /**
   * Makes room on a full browser controller by saving and stopping its least
   * recently used idle browser, which resumes from that save on its next open.
   * Each candidate is claimed atomically: one used again, already saved by a
   * concurrent create, or with an operation in flight is skipped. A save that
   * fails after it was handed to the controller leaves its browser for the
   * normal transition reconciliation and stops the search, so one outage
   * strands at most one browser. When nothing is freed the retried create or
   * resume reports the controller's own capacity error. The waiting create or
   * resume keeps its operation and holder alive throughout.
   */
  async function suspendLeastRecentlyUsedBrowser(
    context: Context,
    grant: AccessGrant,
    workspaceId: string,
    routeSourceSession: Session,
    full: BrowserControllerFull,
    creatingBrowserSessionId: string,
  ): Promise<boolean> {
    if (!deps.objectStorage) return false;
    return await withInteractionHolderHeartbeat(
      deps,
      {
        grant,
        workspaceId,
        sandboxGroupId: full.waiting.sandboxGroupId,
        holderId: interactionHolderId(full.waiting.browserSessionId),
        operationId: full.waiting.operationId,
        resourceId: full.waiting.browserSessionId,
        controllerGeneration: full.waiting.controllerGeneration,
      },
      async () =>
        await saveLeastRecentlyUsedBrowser(
          context,
          grant,
          workspaceId,
          routeSourceSession,
          full,
          creatingBrowserSessionId,
        ),
    );
  }

  async function saveLeastRecentlyUsedBrowser(
    context: Context,
    grant: AccessGrant,
    workspaceId: string,
    routeSourceSession: Session,
    full: BrowserControllerFull,
    creatingBrowserSessionId: string,
  ): Promise<boolean> {
    const idleBefore = Date.now() - BROWSER_CAPACITY_SUSPEND_IDLE_MS;
    const candidates = await listBrowserCapacitySuspendCandidates(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      placement: full.placement,
      placementInstanceId: full.placementInstanceId,
      excludeBrowserSessionId: creatingBrowserSessionId,
      idleBefore: new Date(idleBefore),
      limit: BROWSER_CAPACITY_SUSPEND_CANDIDATES,
    }).catch((error: unknown) => {
      console.warn("browser.capacity_suspend_failed", {
        workspaceId,
        browserSessionId: null,
        failure: interactionFailure(error),
      });
      return [];
    });
    for (const browserSessionId of candidates) {
      try {
        const before = await getBrowserSessionControlRecord(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          browserSessionId,
        });
        if (
          before.session.lifecycle !== "active" ||
          !before.session.controller ||
          Date.parse(before.session.lastUsedAt) >= idleBefore
        ) {
          continue;
        }
        const result = await suspendBrowserSessionCheckpoint(
          context,
          grant,
          workspaceId,
          browserSessionId,
          randomUUID(),
          {
            before,
            recoverController: false,
            capacityFor: {
              routeSourceSession,
              claim: {
                idleBefore: new Date(idleBefore),
                placementInstanceId: full.placementInstanceId,
                controllerGeneration: before.session.controller.controllerGeneration,
              },
            },
          },
        );
        if (result.operation.state === "completed") {
          console.info("browser.capacity_suspended", {
            workspaceId,
            browserSessionId,
            forBrowserSessionId: creatingBrowserSessionId,
          });
          return true;
        }
        if (result.session.lifecycle !== "active") return false;
      } catch (error) {
        if (error instanceof BrowserCapacitySuspendClaimRejectedError) continue;
        console.warn("browser.capacity_suspend_failed", {
          workspaceId,
          browserSessionId,
          failure: interactionFailure(error),
        });
        // A save restored before it reached the controller leaves the browser
        // active; any other outcome is uncertain, so stop here.
        const after = await getBrowserSessionControlRecord(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          browserSessionId,
        }).catch(() => null);
        if (after?.session.lifecycle !== "active") return false;
      }
    }
    return false;
  }

  /**
   * Saves one browser's encrypted private working copy and stops its process.
   * The suspend route and capacity eviction share this. `routeSourceSession`
   * reaches the placement through another chat on the same machine, because
   * the browser's own chat may have moved elsewhere since it last used it.
   */
  async function suspendBrowserSessionCheckpoint(
    context: Context,
    grant: AccessGrant,
    workspaceId: string,
    browserSessionId: string,
    operationId: string,
    checkpoint: {
      before: BrowserSessionControlRecord;
      recoverController: boolean;
      /** Set for a save the system makes to free capacity: the browser's own
       * chat may have moved, and neither the save nor the downloads it keeps
       * belong to the caller. */
      capacityFor?: { routeSourceSession: Session; claim: BrowserCapacitySuspendClaim };
    },
  ): Promise<ReturnType<typeof BrowserSessionMutationResponse.parse>> {
    const origin = requestOrigin(context, deps.settings);
    const { before } = checkpoint;
    let preparedForDispatch = false;
    try {
      if (!before.session.capabilities.privateCheckpoint) {
        throw new BrowserControlUnsupportedError(
          "this browser placement does not support private checkpoint suspension",
        );
      }
      browserAuthorityRoot(deps);
      if (!deps.objectStorage) {
        throw new HTTPException(503, {
          message: "browser state storage is not configured",
        });
      }
      if (checkpoint.recoverController) {
        await recoverRestartedBrowserControllerBeforeSuspend(context, grant, workspaceId, before);
      }
      const prepared = await prepareBrowserSessionSuspend(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        browserSessionId,
        operationId,
        actorSubjectId: checkpoint.capacityFor ? BROWSER_CAPACITY_SUSPEND_ACTOR : grant.subjectId,
        ...(checkpoint.capacityFor ? { capacityClaim: checkpoint.capacityFor.claim } : {}),
      });
      if (isTerminalOperation(prepared.operation.state)) {
        if (prepared.operation.state === "completed") {
          await finishSuspendedBrowserControllerCleanup(
            context,
            grant,
            workspaceId,
            browserSessionId,
          );
          return BrowserSessionMutationResponse.parse({
            session: (
              await getBrowserSessionControlRecord(deps.db, {
                accountId: grant.accountId,
                workspaceId,
                browserSessionId,
              })
            ).session,
            operation: prepared.operation,
          });
        }
        return BrowserSessionMutationResponse.parse(prepared);
      }

      preparedForDispatch = true;

      const record = await getBrowserSessionControlRecord(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        browserSessionId,
        operationId,
      });
      const binding = record.session.controller;
      if (!binding) {
        throw new BrowserSessionStateError("BrowserSession suspension controller is absent");
      }
      const sourceSession =
        checkpoint.capacityFor?.routeSourceSession ??
        (await browserRouteSession(
          deps,
          grant,
          record,
          await requireSourceSession(deps, workspaceId, record.sourceSessionId),
          "session.control",
        ));
      const response = await withBrowserPlacement(
        sourceSession,
        grant,
        record.session.placement,
        record.deviceWorkspaceId,
        binding.placementInstanceId,
        "browser.suspend",
        context.req.raw.signal,
        async (placement) => {
          const objectStorage = deps.objectStorage!;
          const rootKey = requireBrowserStateRoot(deps);
          const objectKey = browserStateObjectKey(workspaceId, operationId);
          const dataKey = deriveBrowserStateDataKey(rootKey, {
            accountId: grant.accountId,
            workspaceId,
            browserSessionId,
            operationId: operationId,
            objectKey,
          });
          const aad = browserStateArtifactAad({
            accountId: grant.accountId,
            workspaceId,
            objectKey,
          });
          try {
            // Everything that can fail before the controller is asked to
            // capture runs while the operation is still only prepared, so a
            // failure here restores the browser instead of stranding it.
            const signed = await objectStorage.createPutUrl({
              key: objectKey,
              contentType: BROWSER_STATE_ARTIFACT_CONTENT_TYPE,
              audience: signedUrlAudienceForPlacement(record.session.placement),
            });
            const client = await provisionController(deps, grant, record, placement, origin);
            await dispatchBrowserSessionOperation(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              operationId: operationId,
              browserSessionId,
              controllerGeneration: binding.controllerGeneration,
              stateUpload: {
                objectKey,
                cleanupAfter: new Date(Date.now() + BROWSER_STATE_UPLOAD_CLEANUP_GRACE_MS),
              },
            });
            let receipt: PlacementBrowserStateCaptureReceipt;
            try {
              // The heartbeat covers everything after dispatch, including
              // keeping downloads, so slow exports never let the transition
              // expire before capture.
              receipt = await withInteractionHolderHeartbeat(
                deps,
                {
                  grant,
                  workspaceId,
                  sandboxGroupId: record.controllerHostSandboxGroupId,
                  holderId: interactionHolderId(browserSessionId),
                  operationId: operationId,
                  resourceId: browserSessionId,
                  controllerGeneration: binding.controllerGeneration,
                },
                async () => {
                  // Suspension removes the browser's working directory, and
                  // with it every download. Keep completed ones as files,
                  // private to the chat's owner when the chat is private.
                  // Best effort: never throws.
                  await retainBrowserDownloads(
                    grant,
                    workspaceId,
                    record,
                    binding,
                    placement,
                    client,
                    { subjectId: checkpoint.capacityFor ? null : grant.subjectId },
                  );
                  return await client.captureState({
                    browserSessionId,
                    controllerGeneration: binding.controllerGeneration,
                    operationId: operationId,
                    objectKey,
                    afterCapture: "stop",
                    dataKey,
                    aad,
                    upload: {
                      url: signed.url,
                      requiredHeaders: signed.requiredHeaders,
                      expiresAt: signed.expiresAt.toISOString(),
                    },
                  });
                },
              );
            } catch (error) {
              const failed = await settleBrowserSessionSuspensionCaptureFailure(
                deps,
                {
                  accountId: grant.accountId,
                  workspaceId,
                  operationId: operationId,
                  browserSessionId,
                  controllerGeneration: binding.controllerGeneration,
                },
                error,
              );
              if (failed) return failed;
              throw error;
            }
            const materialization = browserRevisionMaterialization(
              receipt.manifest,
              record.session.placement,
            );
            const manifestDigest = browserStateManifestDigest(receipt.manifest);
            const encryptedDataKey = wrapBrowserStateDataKey(rootKey, dataKey, {
              accountId: grant.accountId,
              workspaceId,
              objectKey,
              artifactDigest: receipt.artifactDigest,
              contentDigest: receipt.contentDigest,
            });
            const committed = await commitBrowserSessionSuspension(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              operationId: operationId,
              browserSessionId,
              controllerGeneration: binding.controllerGeneration,
              artifact: {
                kind: "chromium_profile",
                format: receipt.format,
                artifactDigest: receipt.artifactDigest,
                contentDigest: receipt.contentDigest,
                manifestDigest,
                objectKey,
                encryptedDataKey,
                sizeBytes: receipt.sizeBytes,
                materialization,
              },
            });
            await endCapturedBrowserController(client, browserSessionId, binding);
            await clearSuspendedBrowserSessionController(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              browserSessionId,
              expectedControllerGeneration: binding.controllerGeneration,
            });
            await releaseInteractionHolder(
              deps,
              grant,
              workspaceId,
              browserSessionId,
              record.controllerHostSandboxGroupId,
            );
            return BrowserSessionMutationResponse.parse({
              session: (
                await getBrowserSessionControlRecord(deps.db, {
                  accountId: grant.accountId,
                  workspaceId,
                  browserSessionId,
                })
              ).session,
              operation: committed.operation,
            });
          } finally {
            dataKey.fill(0);
            rootKey.fill(0);
            aad.fill(0);
          }
        },
      );
      return BrowserSessionMutationResponse.parse(response);
    } catch (error) {
      if (preparedForDispatch) {
        await failPreparedBrowserSessionSuspend(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          browserSessionId,
          operationId,
          error: interactionFailure(error),
        });
      }
      throw error;
    }
  }

  /** Keep a running browser's completed downloads as workspace files before
   * suspension removes its working directory. Never blocks the suspension. */
  async function retainBrowserDownloads(
    grant: AccessGrant,
    workspaceId: string,
    record: BrowserSessionControlRecord,
    binding: NonNullable<BrowserSessionControlRecord["session"]["controller"]>,
    placement: BrowserPlacement,
    client: BrowserControlClient,
    attribution: { subjectId: string | null },
  ): Promise<void> {
    const objectStorage = deps.objectStorage;
    if (!objectStorage || !record.session.capabilities.downloads) return;
    const browserSessionId = record.session.id;
    try {
      const source = client.sessionClient({
        reference: { browserSessionId, controllerGeneration: binding.controllerGeneration },
        ...deriveBrowserSessionControllerTokens({
          rootSecret: browserAuthorityRoot(deps),
          accountId: grant.accountId,
          workspaceId,
          placement: record.session.placement,
          placementInstanceId: placement.placementInstanceId,
          browserSessionId,
          controllerGeneration: binding.controllerGeneration,
          tokenGeneration: record.tokenGeneration,
        }),
      });
      const result = await retainCompletedBrowserDownloads(
        { db: deps.db, settings: deps.settings, objectStorage },
        {
          accountId: grant.accountId,
          workspaceId,
          subjectId: attribution.subjectId,
          browserSessionId,
          sourceSessionId: record.sourceSessionId,
          source,
          uploadAudience: signedUrlAudienceForPlacement(record.session.placement),
        },
      );
      for (const failure of result.failed) {
        console.warn("browser.download_retention_failed", {
          workspaceId,
          browserSessionId,
          ...failure,
        });
      }
    } catch (error) {
      console.warn("browser.download_retention_failed", {
        workspaceId,
        browserSessionId,
        downloadId: null,
        error: errorMessage(error),
      });
    }
  }

  /**
   * A controller restart (an agent update, a crash) forgets its live browsers
   * while their private profiles stay on disk. Every use relaunches such a
   * browser from that working copy, but suspension captures through the
   * controller and would otherwise record the browser as lost, discarding a
   * profile that was intact. Reach the controller the way a use does first,
   * so suspension saves what the browser actually had. A browser that cannot
   * be recovered falls through to suspension, which records the loss as
   * before.
   */
  async function recoverRestartedBrowserControllerBeforeSuspend(
    context: Context,
    grant: AccessGrant,
    workspaceId: string,
    before: BrowserSessionControlRecord,
  ): Promise<void> {
    if (
      before.session.lifecycle !== "active" ||
      !before.session.controller ||
      browserSessionStorageMode(before.session) !== "private_profile"
    ) {
      return;
    }
    try {
      await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        before.session.id,
        "session.control",
        "browser.read",
        async ({ sessionClient }) => {
          await sessionClient.listTargets();
        },
      );
    } catch (error) {
      console.warn("browser.suspend_controller_recovery_failed", {
        workspaceId,
        browserSessionId: before.session.id,
        failure: interactionFailure(error),
      });
    }
  }

  async function finishSuspendedBrowserControllerCleanup(
    context: Context,
    grant: AccessGrant,
    workspaceId: string,
    browserSessionId: string,
  ): Promise<void> {
    const record = await getBrowserSessionControlRecord(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      browserSessionId,
    });
    if (record.session.lifecycle !== "suspended") {
      throw new BrowserSessionStateError("BrowserSession is not suspended");
    }
    const binding = record.session.controller;
    if (binding) {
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
        "browser.suspend",
        context.req.raw.signal,
        async (placement) => {
          const client = await provisionController(
            deps,
            grant,
            record,
            placement,
            requestOrigin(context, deps.settings),
          );
          await endCapturedBrowserController(client, browserSessionId, binding);
          await clearSuspendedBrowserSessionController(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            browserSessionId,
            expectedControllerGeneration: binding.controllerGeneration,
          });
        },
      );
    }
    await releaseInteractionHolder(
      deps,
      grant,
      workspaceId,
      browserSessionId,
      record.controllerHostSandboxGroupId,
    );
  }

  return {
    suspendLeastRecentlyUsedBrowser,
    suspendBrowserSessionCheckpoint,
    finishSuspendedBrowserControllerCleanup,
  };
}

export type BrowserSuspension = ReturnType<typeof createBrowserSuspension>;

/** How long a browser must sit unused before a full controller may save it to
 * make room. Longer than an agent's ordinary pause between browser steps. */
const BROWSER_CAPACITY_SUSPEND_IDLE_MS = 5 * 60_000;

/** Candidates tried, in least-recently-used order, before giving up. */
const BROWSER_CAPACITY_SUSPEND_CANDIDATES = 3;

const BROWSER_CAPACITY_SUSPEND_ACTOR = "system:browser-capacity";

async function endCapturedBrowserController(
  client: BrowserControlClient,
  browserSessionId: string,
  binding: NonNullable<BrowserSessionControlRecord["session"]["controller"]>,
): Promise<void> {
  try {
    await client.endSession(
      {
        browserSessionId,
        controllerGeneration: binding.controllerGeneration,
      },
      { removeState: true },
    );
  } catch (error) {
    if (!(error instanceof BrowserControlRequestError && error.status === 404)) throw error;
  }
}

async function settleBrowserSessionSuspensionCaptureFailure(
  deps: ApiRouteDeps,
  input: {
    accountId: string;
    workspaceId: string;
    operationId: string;
    browserSessionId: string;
    controllerGeneration: string;
  },
  error: unknown,
) {
  if (!(error instanceof BrowserControlRequestError)) return null;
  const outcomeUnknown = error.error.code === "outcome_unknown";
  if (!outcomeUnknown && error.error.retryable) return null;
  return await failBrowserSessionSuspension(deps.db, {
    ...input,
    ...(outcomeUnknown ? { state: "outcome_unknown" as const } : {}),
    missingControllerSession: error.status === 404 && isMissingBrowserControllerSession(error),
    error: error.error,
  });
}
