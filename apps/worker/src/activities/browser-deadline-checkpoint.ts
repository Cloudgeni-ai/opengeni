import { Context } from "@temporalio/activity";
import {
  environmentsEncryptionKeyring,
  resolveFirstPartyDelegationSecret,
  type Settings,
} from "@opengeni/config";
import { BROWSER_STATE_ARTIFACT_CONTENT_TYPE } from "@opengeni/contracts";
import { retainCompletedBrowserDownloads, type RetainedDownloadSource } from "@opengeni/core";
import {
  browserDeadlineCheckpoint,
  clearSuspendedBrowserSessionController,
  commitBrowserSessionSuspension,
  dispatchBrowserSessionOperation,
  failBrowserSessionSuspension,
  getBrowserSessionControlRecord,
  listBrowserDeadlineCheckpoints,
  listRetainedBrowserDownloads,
  readLease,
  releaseLeaseHolder,
  withRlsContext,
  type BrowserDeadlineCheckpointTarget,
} from "@opengeni/db";
import {
  deriveBrowserControllerAdminToken,
  deriveBrowserSessionControllerTokens,
} from "@opengeni/interaction/browser-controller-authority";
import {
  browserStateArtifactAad,
  browserStateManifestDigest,
  browserStateObjectKey,
  deriveBrowserStateDataKey,
  wrapBrowserStateDataKey,
} from "@opengeni/interaction/browser-state-authority";
import {
  BrowserControlClient,
  BrowserControlRequestError,
  createSandboxClientForBackend,
  deserializeSandboxSessionStateEnvelope,
  isMissingBrowserControllerSession,
  resumeExactSandboxSession,
  type BrowserControlPlacementSession,
} from "@opengeni/runtime";
import type { ControlActivityServices } from "./types";
import { errorMessage } from "@opengeni/contracts/values";

const UPLOAD_CLEANUP_GRACE_MS = 24 * 60 * 60_000;

function heartbeat(): void {
  try {
    Context.current().heartbeat();
  } catch {
    // Direct embedded calls have no Temporal context. In-flight controller
    // operations still settle under their exact durable database claim.
  }
}

async function withActivityHeartbeat<T>(run: () => Promise<T>): Promise<T> {
  heartbeat();
  const timer = setInterval(heartbeat, 5_000);
  try {
    return await run();
  } finally {
    clearInterval(timer);
  }
}

type CheckpointController = Pick<BrowserControlClient, "captureState" | "endSession"> & {
  /** The browser's own downloads, kept as workspace files before it stops. */
  downloads?: (tokens: { controlToken: string; viewToken: string }) => RetainedDownloadSource;
};
type CheckpointPlacement = {
  target: BrowserDeadlineCheckpointTarget;
  lease: NonNullable<Awaited<ReturnType<typeof readLease>>>;
  settings: Settings;
  controllerRoot: string;
};

async function resumeCheckpointController({
  target,
  lease,
  settings,
  controllerRoot,
}: CheckpointPlacement): Promise<CheckpointController> {
  // This edge cannot create a box or route through a user's current machine.
  const provider = createSandboxClientForBackend("modal", settings) as Parameters<
    typeof deserializeSandboxSessionStateEnvelope
  >[0];
  const envelope = lease.resumeState as { sessionState?: unknown };
  const state = await deserializeSandboxSessionStateEnvelope(
    provider,
    envelope.sessionState ?? lease.resumeState,
    target.instanceId,
  );
  const resumed = await resumeExactSandboxSession(provider, "modal", state, target.instanceId);
  const client = new BrowserControlClient(resumed.session as BrowserControlPlacementSession, {
    adminToken: deriveBrowserControllerAdminToken({
      rootSecret: controllerRoot,
      accountId: target.accountId,
      workspaceId: target.workspaceId,
      placement: { kind: "sandbox_group", sandboxGroupId: target.sandboxGroupId },
      placementInstanceId: target.instanceId,
    }),
  });
  return {
    captureState: client.captureState.bind(client),
    endSession: client.endSession.bind(client),
    downloads: (tokens) =>
      client.sessionClient({
        reference: {
          browserSessionId: target.browserSessionId,
          controllerGeneration: target.controllerGeneration,
        },
        ...tokens,
      }),
  };
}

/** The checkpoint activity's own limit (see WORKFLOW_ACTIVITY_OPTIONS). */
const CHECKPOINT_ACTIVITY_MS = 25 * 60_000;
/** Time kept after retention for committing, stopping and cleanup. */
const RETENTION_STOP_MARGIN_MS = 3 * 60_000;

/** When keeping downloads must end: before the activity's own limit and the
 * provider's deadline for the box, leaving time to stop the browser. */
export function downloadRetentionDeadline(input: {
  activityStartedAt: number;
  providerDeadlineAt: Date | null;
}): number {
  const activityEnd = input.activityStartedAt + CHECKPOINT_ACTIVITY_MS;
  const providerEnd = input.providerDeadlineAt?.getTime() ?? Number.POSITIVE_INFINITY;
  return Math.min(activityEnd, providerEnd) - RETENTION_STOP_MARGIN_MS;
}

type PendingRetention = {
  source: RetainedDownloadSource;
  sourceSessionId: string;
};

/** The browser's completed downloads not yet kept as workspace files, or null
 * when there are none (or they cannot be read). Suspension removes the
 * browser's working directory, and with it every download. */
async function pendingDownloadRetention(
  services: Pick<ControlActivityServices, "db">,
  target: BrowserDeadlineCheckpointTarget,
  controllerRoot: string,
  client: CheckpointController,
): Promise<PendingRetention | null> {
  if (!client.downloads) return null;
  try {
    const record = await getBrowserSessionControlRecord(services.db, target);
    if (
      !record.session.capabilities.downloads ||
      record.session.controller?.controllerGeneration !== target.controllerGeneration
    ) {
      return null;
    }
    const source = client.downloads(
      deriveBrowserSessionControllerTokens({
        rootSecret: controllerRoot,
        accountId: target.accountId,
        workspaceId: target.workspaceId,
        placement: { kind: "sandbox_group", sandboxGroupId: target.sandboxGroupId },
        placementInstanceId: target.instanceId,
        browserSessionId: target.browserSessionId,
        controllerGeneration: target.controllerGeneration,
        tokenGeneration: record.tokenGeneration,
      }),
    );
    const completed = (await source.listDownloads()).downloads.filter(
      (download) =>
        download.browserSessionId === target.browserSessionId &&
        download.status === "completed" &&
        download.sha256 !== null,
    );
    if (completed.length === 0) return null;
    const kept = new Set(
      (await listRetainedBrowserDownloads(services.db, target)).map((entry) => entry.download.id),
    );
    if (completed.every((download) => kept.has(download.id))) return null;
    return { source, sourceSessionId: record.sourceSessionId };
  } catch (error) {
    console.warn("browser.download_retention_failed", {
      workspaceId: target.workspaceId,
      browserSessionId: target.browserSessionId,
      downloadId: null,
      error: errorMessage(error),
    });
    return null;
  }
}

/** Keep the pending downloads until `deadlineAt`. Best effort: each download
 * not kept by then is logged as failed, and nothing blocks the stop. */
async function retainPendingDownloads(
  services: Pick<ControlActivityServices, "db" | "settings"> & {
    objectStorage: NonNullable<ControlActivityServices["objectStorage"]>;
  },
  target: BrowserDeadlineCheckpointTarget,
  pending: PendingRetention,
  deadlineAt: number,
): Promise<void> {
  try {
    const result = await retainCompletedBrowserDownloads(services, {
      accountId: target.accountId,
      workspaceId: target.workspaceId,
      subjectId: null,
      browserSessionId: target.browserSessionId,
      sourceSessionId: pending.sourceSessionId,
      source: pending.source,
      uploadAudience: "sandbox",
      deadlineAt,
    });
    for (const failure of result.failed) {
      console.warn("browser.download_retention_failed", {
        workspaceId: target.workspaceId,
        browserSessionId: target.browserSessionId,
        ...failure,
      });
    }
  } catch (error) {
    console.warn("browser.download_retention_failed", {
      workspaceId: target.workspaceId,
      browserSessionId: target.browserSessionId,
      downloadId: null,
      error: errorMessage(error),
    });
  }
}

/** Whether this worker can save browser profiles: ownership, object storage,
 * the controller delegation secret and the environments encryption key. */
export function browserCheckpointPrerequisites(
  settings: Settings,
  objectStorage: ControlActivityServices["objectStorage"],
): boolean {
  if (
    !settings.sandboxOwnershipEnabled ||
    !objectStorage ||
    !resolveFirstPartyDelegationSecret(settings)
  )
    return false;
  return environmentsEncryptionKeyring(settings) !== null;
}

export function createBrowserDeadlineCheckpointActivities(
  services: () => Promise<ControlActivityServices>,
  connectController: (
    placement: CheckpointPlacement,
  ) => Promise<CheckpointController> = resumeCheckpointController,
) {
  return {
    async listDueBrowserCheckpoints() {
      return await withActivityHeartbeat(async () => {
        const { db, settings, objectStorage } = await services();
        if (!browserCheckpointPrerequisites(settings, objectStorage)) return [];
        return await listBrowserDeadlineCheckpoints(db);
      });
    },
    async checkpointBrowserBeforeDeadline(target: BrowserDeadlineCheckpointTarget) {
      const activityStartedAt = Date.now();
      return await withActivityHeartbeat(async () => {
        const { db, settings, objectStorage } = await services();
        // New data keys are derived from and wrapped under the current key.
        const rootKey = environmentsEncryptionKeyring(settings)?.current;
        const controllerRoot = resolveFirstPartyDelegationSecret(settings);
        if (!rootKey || !objectStorage || !controllerRoot) {
          rootKey?.fill(0);
          throw new Error("browser deadline checkpoint storage or encryption is unavailable");
        }
        let dataKey: Buffer | null = null;
        let aad: Buffer | null = null;
        let timer: ReturnType<typeof setInterval> | null = null;
        try {
          // Only the reaper's locked idle decision prepares an idle save; this
          // activity continues it. A deadline save prepares here.
          const claim = await browserDeadlineCheckpoint(db, target, {
            prepare: target.reason !== "idle",
            touch: true,
          });
          if (!claim) return { status: "skipped" as const };
          let pulseRunning = false;
          let authorityLost = false;
          const pulse = async () => {
            if (pulseRunning) return;
            pulseRunning = true;
            try {
              if (!(await browserDeadlineCheckpoint(db, target, { touch: true })))
                authorityLost = true;
            } finally {
              pulseRunning = false;
            }
          };
          timer = setInterval(() => {
            void pulse().catch(() => undefined);
          }, 5_000);
          const lease = await readLease(db, target.workspaceId, target.sandboxGroupId);
          if (
            !lease ||
            lease.instanceId !== target.instanceId ||
            lease.leaseEpoch !== target.leaseEpoch ||
            !lease.resumeState
          ) {
            throw new Error("browser deadline checkpoint placement changed");
          }
          const placement = {
            kind: "sandbox_group" as const,
            sandboxGroupId: target.sandboxGroupId,
          };
          const client = await connectController({ target, lease, settings, controllerRoot });
          if (authorityLost || !(await browserDeadlineCheckpoint(db, target, { touch: true }))) {
            throw new Error("browser deadline checkpoint authority changed");
          }
          // The mandatory save comes first. When downloads wait to be kept,
          // the browser keeps running after its state is captured, the
          // downloads are kept in the time left, and only then it stops. A
          // retry after the save finds the save done and keeps the rest.
          const pendingRetention = await pendingDownloadRetention(
            { db },
            target,
            controllerRoot,
            client,
          );
          if (claim.state !== "completed") {
            const scope = { ...target, operationId: claim.operationId };
            const objectKey = browserStateObjectKey(target.workspaceId, claim.operationId);
            dataKey = deriveBrowserStateDataKey(rootKey, { ...scope, objectKey });
            aad = browserStateArtifactAad({ ...scope, objectKey });
            await dispatchBrowserSessionOperation(db, {
              ...scope,
              deadlineTarget: target,
              stateUpload: {
                objectKey,
                cleanupAfter: new Date(Date.now() + UPLOAD_CLEANUP_GRACE_MS),
              },
            });
            const signed = await objectStorage.createPutUrl({
              key: objectKey,
              contentType: BROWSER_STATE_ARTIFACT_CONTENT_TYPE,
              audience: "sandbox",
            });
            const receipt = await client
              .captureState({
                ...scope,
                objectKey,
                afterCapture: pendingRetention ? "restart" : "stop",
                dataKey,
                aad,
                upload: {
                  url: signed.url,
                  requiredHeaders: signed.requiredHeaders,
                  expiresAt: signed.expiresAt.toISOString(),
                },
              })
              .catch(async (error: unknown) => {
                if (
                  error instanceof BrowserControlRequestError &&
                  (error.error.code === "outcome_unknown" || !error.error.retryable)
                ) {
                  // A controller that no longer has the browser ends it as
                  // lost, as a person's suspend does. Back to active, its
                  // interaction holder would pin the box until the provider
                  // deadline and block the mandatory deadline save; lost, the
                  // reaper releases that holder on its next sweep.
                  const missingControllerSession =
                    error.status === 404 && isMissingBrowserControllerSession(error);
                  await failBrowserSessionSuspension(db, {
                    ...scope,
                    missingControllerSession,
                    error: error.error,
                  });
                  if (missingControllerSession) return null;
                }
                throw error;
              });
            if (!receipt) return { status: "lost" as const };
            if (authorityLost) throw new Error("browser deadline checkpoint authority changed");
            const portable = receipt.manifest.profileCrypto !== "platform_bound";
            await commitBrowserSessionSuspension(db, {
              ...scope,
              deadlineTarget: target,
              artifact: {
                kind: "chromium_profile",
                format: receipt.format,
                objectKey,
                artifactDigest: receipt.artifactDigest,
                contentDigest: receipt.contentDigest,
                manifestDigest: browserStateManifestDigest(receipt.manifest),
                sizeBytes: receipt.sizeBytes,
                encryptedDataKey: wrapBrowserStateDataKey(rootKey, dataKey, {
                  ...scope,
                  objectKey,
                  artifactDigest: receipt.artifactDigest,
                  contentDigest: receipt.contentDigest,
                }),
                materialization: {
                  portability: portable ? "portable" : "placement_bound",
                  reason: portable
                    ? null
                    : "Profile encryption depends on the source operating-system credential store.",
                  platform: receipt.manifest.platform,
                  architecture: receipt.manifest.architecture,
                  engine: receipt.manifest.engine,
                  engineVersion: receipt.manifest.engineVersion,
                  driverId: receipt.manifest.driverId,
                  driverSchemaVersion: receipt.manifest.driverSchemaVersion,
                  profileCrypto: receipt.manifest.profileCrypto,
                  providerId: null,
                  placement: portable ? null : placement,
                },
              },
            });
          }
          if (pendingRetention) {
            await retainPendingDownloads(
              { db, settings, objectStorage },
              target,
              pendingRetention,
              downloadRetentionDeadline({
                activityStartedAt,
                providerDeadlineAt: lease.providerDeadlineAt,
              }),
            );
          }
          // Only remove the local profile after the encrypted artifact and its
          // authority committed. A crash resumes this cleanup, never capture.
          await client.endSession(target, { removeState: true }).catch((error: unknown) => {
            if (!(error instanceof BrowserControlRequestError && error.status === 404)) throw error;
          });
          await withRlsContext(
            db,
            target,
            async (tx) => {
              if ((await browserDeadlineCheckpoint(tx, target))?.state !== "completed") {
                throw new Error("browser deadline checkpoint cleanup authority changed");
              }
              await clearSuspendedBrowserSessionController(tx, {
                ...target,
                expectedControllerGeneration: target.controllerGeneration,
              });
              // One transaction prevents a human resume from acquiring a new
              // same-browser holder between clearing and releasing the old one.
              await releaseLeaseHolder(tx, {
                ...target,
                kind: "interaction",
                holderId: `browser-session:${target.browserSessionId}`,
                // The idle window already elapsed before this save began, so
                // a box the saved browser was last to hold drains now.
                idleGraceMs: target.reason === "idle" ? 0 : settings.sandboxIdleGraceMs,
                preserveHoldersChangedAt: target.reason === "idle",
              });
            },
            undefined,
            "none",
          );
          return { status: "suspended" as const };
        } finally {
          if (timer) clearInterval(timer);
          dataKey?.fill(0);
          aad?.fill(0);
          rootKey.fill(0);
        }
      });
    },
  };
}
