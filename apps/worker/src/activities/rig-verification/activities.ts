import { randomUUID } from "node:crypto";
import type { Rig, RigChange, RigVersion, SandboxBackend } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  type RigProviderImageDefinition,
  classifyRigVerificationOutcome,
  promoteSetupAppendChange,
  recordRigAuditEvent,
  rigChangeVerificationAttemptOf,
  rigProviderImageBuildRequestId,
  rigProviderImageBuildSupported,
  rigProviderImageContentHash,
  rigProviderImageContentSourceImage,
  rigProviderImageSetupHash,
} from "@opengeni/core";
import {
  type Database,
  type RigVerificationRunIdentity,
  RigVerificationSupersededError,
  beginRigChangeVerificationAttempt,
  getRig,
  getRigChange,
  getRigVersionById,
  updateRigChangeStatus,
} from "@opengeni/db";
import type { TurnSandboxCommandSession } from "@opengeni/runtime/sandbox";
import type { ControlActivityServices } from "../types";
import { currentActivityContext } from "../streaming";
import {
  rigPlatformChecksForSettings,
  runCommand,
  runRigChecks,
  setupAppendCommand,
} from "./checks";
import {
  RIG_VERIFICATION_OWNER_TTL_MS,
  type RigVerificationActivityLifecycle,
  abortReason,
  createRigVerificationActivityLifecycle,
  systemGrant,
  throwIfAborted,
} from "./lifecycle";
import {
  assertRigVerificationComputeAdmitted,
  runWithOwnedRigVerificationSandbox,
} from "./owned-sandbox";
import {
  type BuildVerifiedRigProviderImageDependencies,
  buildVerifiedRigProviderImage,
  candidateVersionForChange,
  defaultBuildVerifiedRigProviderImageDependencies,
  providerImageDefinitionForChange,
  rigProviderImageContentMarkerCommand,
} from "./provider-image";

type RigSetupHook = typeof import("@opengeni/runtime").runRigSetupHook;

let rigSetupHookPromise: Promise<RigSetupHook> | null = null;

async function runRigSetupHook(...args: Parameters<RigSetupHook>): Promise<void> {
  rigSetupHookPromise ??= import("@opengeni/runtime").then((runtime) => runtime.runRigSetupHook);
  const hook = await rigSetupHookPromise;
  await hook(...args);
}

export type RigVerificationWorkflowInput =
  | { workspaceId: string; changeId: string; versionId?: never }
  | { workspaceId: string; versionId: string; changeId?: never };

/**
 * Record that a compute Sandbox Environment version could not be built for
 * its current content because its verification failed before any build. A
 * turn then sees a failed build of this exact content, which it does not ask
 * to rebuild, instead of an unbuilt version, which it would ask to verify
 * again every day. The content changes with each release, so a release gets
 * one more attempt. A ready template for older content that the record
 * replaces is deleted. Best effort: a failure here leaves the version as it
 * was.
 */
export async function recordComputeEnvironmentVerificationFailure(
  input: {
    settings: ControlActivityServices["settings"];
    db: Database;
    observability: ControlActivityServices["observability"];
    workspaceId: string;
    version: RigProviderImageDefinition & { id: string };
    message: string;
  },
  dependencies: Pick<
    BuildVerifiedRigProviderImageDependencies,
    "claim" | "finalize" | "deleteComputeTemplate"
  > = defaultBuildVerifiedRigProviderImageDependencies,
): Promise<boolean> {
  const backend = input.settings.sandboxBackend as SandboxBackend;
  if (
    backend !== "compute" ||
    !rigProviderImageBuildSupported(input.settings, backend) ||
    !(input.version.setupScript ?? "").trim()
  ) {
    return false;
  }
  try {
    const sourceImage = rigProviderImageContentSourceImage(input.settings, backend);
    const contentHash = rigProviderImageContentHash({
      backend,
      sourceImage,
      definition: input.version,
    });
    const claim = await dependencies.claim(input.db, {
      workspaceId: input.workspaceId,
      versionId: input.version.id,
      image: {
        backend,
        provider: backend,
        status: "building",
        contentHash,
        setupHash: rigProviderImageSetupHash(input.version),
        sourceImage,
        buildRequestId: rigProviderImageBuildRequestId({
          targetId: input.version.id,
          backend,
          contentHash,
        }),
        imageId: null,
        imageDigest: null,
        artifactId: null,
        providerBindingKeyHash: null,
        provenance: { kind: "rig_verification", targetKind: "version", targetId: input.version.id },
        startedAt: new Date().toISOString(),
        finishedAt: null,
        error: null,
      },
      staleAfterMs: RIG_VERIFICATION_OWNER_TTL_MS,
      retryUnsupported: true,
    });
    if (claim.status !== "claimed") return false;
    const recorded = await dependencies.finalize(input.db, {
      workspaceId: input.workspaceId,
      versionId: input.version.id,
      image: {
        ...claim.image,
        status: "failed",
        finishedAt: new Date().toISOString(),
        error: {
          code: "provider_image_verification_failed",
          message: input.message.slice(0, 2000) || "Sandbox Environment verification failed",
          retryable: true,
        },
      },
    });
    const stale = claim.replaced;
    if (recorded && stale?.backend === "compute" && stale.status === "ready" && stale.imageId) {
      const template = stale.imageId;
      await dependencies.deleteComputeTemplate(input.settings, template).catch((error: unknown) => {
        input.observability.warn("replaced compute environment template was not deleted", {
          template,
          error: errorMessage(error),
        });
      });
    }
    return recorded;
  } catch (error) {
    input.observability.warn("compute environment verification failure was not recorded", {
      versionId: input.version.id,
      error: errorMessage(error),
    });
    return false;
  }
}

export function settingsForRigVerification(
  settings: ControlActivityServices["settings"],
  rigImage: string | null,
): ControlActivityServices["settings"] {
  // Rig verification must prove setup and provider-image materialization on
  // the deployment-owned platform base. Historical Rig image values are ignored.
  void rigImage;
  return settings;
}

async function loadChangeTarget(
  db: Database,
  workspaceId: string,
  changeId: string,
): Promise<{ rig: Rig; baseVersion: RigVersion; change: RigChange }> {
  const change = await getRigChange(db, workspaceId, changeId);
  if (!change) {
    throw new RigVerificationTargetNotFoundError(
      `Sandbox Environment change not found: ${changeId}`,
    );
  }
  const rig = await getRig(db, workspaceId, change.rigId);
  if (!rig) {
    throw new RigVerificationTargetNotFoundError(
      `Sandbox Environment not found for change: ${change.rigId}`,
    );
  }
  if (!change.baseVersionId) {
    throw new Error(`Sandbox Environment change ${change.id} has no base version`);
  }
  const baseVersion = await getRigVersionById(db, workspaceId, change.baseVersionId);
  if (!baseVersion || baseVersion.rigId !== rig.id) {
    throw new RigVerificationTargetNotFoundError(
      `Base sandbox environment version not found: ${change.baseVersionId}`,
    );
  }
  return { rig, baseVersion, change };
}

/**
 * A verification's change or version, or its rig, is not in the workspace the
 * verification was started for, so nothing there can be verified or recorded.
 * The message is code-authored with only ids, so the logs keep its wording.
 */
export class RigVerificationTargetNotFoundError extends Error {
  readonly name = "RigVerificationTargetNotFoundError";
}

async function loadVersionTarget(
  db: Database,
  workspaceId: string,
  versionId: string,
): Promise<{ rig: Rig; version: RigVersion }> {
  const version = await getRigVersionById(db, workspaceId, versionId);
  if (!version) {
    throw new RigVerificationTargetNotFoundError(
      `Sandbox Environment version not found: ${versionId}`,
    );
  }
  const rig = await getRig(db, workspaceId, version.rigId);
  if (!rig) {
    throw new RigVerificationTargetNotFoundError(
      `Sandbox Environment not found for version: ${version.rigId}`,
    );
  }
  return { rig, version };
}

async function withRigVerificationActivityLifecycle<T>(
  run: (lifecycle: RigVerificationActivityLifecycle) => Promise<T>,
): Promise<T> {
  // Context.current() and the immediate heartbeat happen before lazy service
  // construction, so Temporal can deliver cancellation even while the worker
  // is opening its first database/provider dependencies.
  const lifecycle = createRigVerificationActivityLifecycle();
  try {
    throwIfAborted(lifecycle.signal);
    return await run(lifecycle);
  } finally {
    lifecycle.dispose();
  }
}

export function createRigVerificationActivities(services: () => Promise<ControlActivityServices>) {
  return {
    verifyRigChange: (input: { workspaceId: string; changeId: string }) =>
      withRigVerificationActivityLifecycle(async (lifecycle) => {
        const { settings, db, observability } = await services();
        throwIfAborted(lifecycle.signal);
        const target = await loadChangeTarget(db, input.workspaceId, input.changeId);
        const { rig, baseVersion } = target;
        const grant = systemGrant(rig);
        const startedAt = new Date().toISOString();
        // From here on the change accepts results from this run only. A worker
        // declared lost keeps running, and by the time it reports, its change
        // may have been settled and verified again.
        const runId = randomUUID();
        const run = currentActivityContext()?.info;
        const runAttempt = run?.workflowExecution
          ? rigChangeVerificationAttemptOf(target.change.id, run.workflowExecution.workflowId)
          : null;
        const discardLateResult = async (attempt: number | null): Promise<RigChange> => {
          observability.warn("late sandbox environment verification result was discarded", {
            workspaceId: input.workspaceId,
            changeId: target.change.id,
            attempt,
          });
          if (lifecycle.signal.aborted) throw abortReason(lifecycle.signal);
          return (await getRigChange(db, input.workspaceId, target.change.id)) ?? target.change;
        };
        throwIfAborted(lifecycle.signal);
        let change: RigChange;
        try {
          change = await beginRigChangeVerificationAttempt(
            db,
            input.workspaceId,
            target.change.id,
            {
              startedAt,
              allowAlreadyVerifying: true,
              runId,
              ...(run && runAttempt !== null
                ? { runAttempt, runScheduledAtMs: run.currentAttemptScheduledTimestampMs }
                : {}),
            },
          );
        } catch (error) {
          if (!(error instanceof RigVerificationSupersededError)) throw error;
          return await discardLateResult(runAttempt);
        }
        const expectedRun: RigVerificationRunIdentity = {
          attempt: Number(change.verification?.attempt),
          runId,
        };
        await recordRigAuditEvent(db, {
          grant,
          action: "rig.verification.started",
          rigId: rig.id,
          metadata: { changeId: change.id },
        });

        const verification: Record<string, unknown> = { startedAt, checkResults: [] };
        try {
          await assertRigVerificationComputeAdmitted(db, settings, rig.accountId);
          const candidateVersion = candidateVersionForChange(baseVersion, change);
          const providerImageDefinition = providerImageDefinitionForChange(
            baseVersion,
            change,
            candidateVersion,
          );
          const runSettings = settingsForRigVerification(settings, candidateVersion.image);
          const providerImageContentHash = rigProviderImageContentHash({
            backend: runSettings.sandboxBackend,
            sourceImage: rigProviderImageContentSourceImage(
              runSettings,
              runSettings.sandboxBackend,
            ),
            definition: providerImageDefinition,
          });
          return await runWithOwnedRigVerificationSandbox(
            {
              settings: runSettings,
              db,
              observability,
              accountId: rig.accountId,
              workspaceId: input.workspaceId,
              rigVersionId: candidateVersion.id,
              sessionIdPrefix: `rig-verification-${change.id}`,
              lifecycle,
            },
            async (established, runContext) => {
              if ((candidateVersion.setupScript ?? "").trim()) {
                await runRigSetupHook(established.session as never, {
                  environment: {},
                  runAs: "root",
                  commandRunner: runContext.commandRunner,
                  rigSetup: {
                    rigId: rig.id,
                    rigName: rig.name,
                    versionId: candidateVersion.id,
                    script: candidateVersion.setupScript ?? "",
                    timeoutMs: settings.rigSetupTimeoutMs,
                    contentHash: providerImageContentHash,
                  },
                });
                verification.setupResult = { exitCode: 0, output: "" };
              }
              const command = setupAppendCommand(change);
              if (command) {
                const commandResult = await runCommand(
                  established.session as TurnSandboxCommandSession,
                  command,
                  settings.rigSetupTimeoutMs,
                  runContext.commandRunner,
                );
                verification.commandResult = commandResult;
                if (commandResult.exitCode !== 0) {
                  verification.finishedAt = new Date().toISOString();
                  verification.passed = false;
                  const updated = await updateRigChangeStatus(db, input.workspaceId, change.id, {
                    status: "rejected",
                    verification,
                    expectedRun,
                  });
                  await recordRigAuditEvent(db, {
                    grant,
                    action: "rig.verification.failed",
                    rigId: rig.id,
                    metadata: { changeId: change.id, status: "rejected" },
                  });
                  await recordRigAuditEvent(db, {
                    grant,
                    action: "rig.change.rejected",
                    rigId: rig.id,
                    metadata: { changeId: change.id },
                  });
                  return updated;
                }
              }
              const markerResult = await runCommand(
                established.session as TurnSandboxCommandSession,
                rigProviderImageContentMarkerCommand(providerImageContentHash),
                settings.rigSetupTimeoutMs,
                runContext.commandRunner,
              );
              if (markerResult.exitCode !== 0) {
                throw new Error(
                  `Failed to seal sandbox environment provider image content marker: ${markerResult.output.slice(-2000)}`,
                );
              }
              const platformCheckResults = await runRigChecks(
                established.session as TurnSandboxCommandSession,
                rigPlatformChecksForSettings(runSettings),
                settings.rigSetupTimeoutMs,
                runContext.commandRunner,
              );
              verification.platformCheckResults = platformCheckResults;
              const checkResults = await runRigChecks(
                established.session as TurnSandboxCommandSession,
                candidateVersion.checks,
                settings.rigSetupTimeoutMs,
                runContext.commandRunner,
              );
              verification.checkResults = checkResults;
              const passed =
                platformCheckResults.every((result) => result.exitCode === 0) &&
                checkResults.every((result) => result.exitCode === 0);
              if (passed) {
                verification.providerImage = await buildVerifiedRigProviderImage({
                  settings: runSettings,
                  db,
                  observability,
                  accountId: rig.accountId,
                  workspaceId: input.workspaceId,
                  definition: providerImageDefinition,
                  target: { kind: "change", id: change.id },
                  established,
                  ownership: runContext.ownership,
                  lifecycle,
                  signal: runContext.signal,
                });
              }
              verification.finishedAt = new Date().toISOString();
              verification.passed = passed;
              const classified = classifyRigVerificationOutcome({ kind: change.kind, passed });
              if (classified.action === "auto_promote") {
                // Keep the change `verifying` (NOT `proposed`) across the write→promote
                // gap: promoteSetupAppendChange accepts `verifying`, and leaving it
                // `verifying` keeps beginRigChangeVerificationAttempt blocking a
                // concurrent /verify — resetting to `proposed` would reopen that race
                // (a second run could reject a change whose first verification passed).
                await updateRigChangeStatus(db, input.workspaceId, change.id, {
                  status: "verifying",
                  verification,
                  expectedRun,
                });
                const { change: merged } = await promoteSetupAppendChange(
                  { db },
                  grant,
                  rig,
                  { ...change, verification },
                  expectedRun,
                );
                await recordRigAuditEvent(db, {
                  grant,
                  action: "rig.verification.passed",
                  rigId: rig.id,
                  metadata: { changeId: change.id },
                });
                return merged;
              }
              const updated = await updateRigChangeStatus(db, input.workspaceId, change.id, {
                status: classified.status,
                verification,
                expectedRun,
              });
              await recordRigAuditEvent(db, {
                grant,
                action: passed ? "rig.verification.passed" : "rig.verification.failed",
                rigId: rig.id,
                metadata: { changeId: change.id, status: classified.status },
              });
              if (!passed) {
                await recordRigAuditEvent(db, {
                  grant,
                  action: "rig.change.rejected",
                  rigId: rig.id,
                  metadata: { changeId: change.id },
                });
              }
              return updated;
            },
          );
        } catch (error) {
          verification.finishedAt = new Date().toISOString();
          verification.passed = false;
          verification.error = errorMessage(error);
          let updated: RigChange;
          try {
            if (error instanceof RigVerificationSupersededError) throw error;
            updated = await updateRigChangeStatus(db, input.workspaceId, change.id, {
              status: "failed",
              verification,
              expectedRun,
            });
          } catch (writeError) {
            if (!(writeError instanceof RigVerificationSupersededError)) throw writeError;
            return await discardLateResult(expectedRun.attempt);
          }
          await recordRigAuditEvent(db, {
            grant,
            action: "rig.verification.failed",
            rigId: rig.id,
            metadata: { changeId: change.id, status: "failed" },
          });
          await recordRigAuditEvent(db, {
            grant,
            action: "rig.change.failed",
            rigId: rig.id,
            metadata: { changeId: change.id },
          });
          if (lifecycle.signal.aborted) throw abortReason(lifecycle.signal);
          return updated;
        }
      }),

    verifyRigVersion: (input: { workspaceId: string; versionId: string }) =>
      withRigVerificationActivityLifecycle(async (lifecycle) => {
        const { settings, db, observability } = await services();
        throwIfAborted(lifecycle.signal);
        const { rig, version } = await loadVersionTarget(db, input.workspaceId, input.versionId);
        const grant = systemGrant(rig);
        const startedAt = new Date().toISOString();
        await recordRigAuditEvent(db, {
          grant,
          action: "rig.verification.started",
          rigId: rig.id,
          metadata: { versionId: version.id },
        });
        try {
          await assertRigVerificationComputeAdmitted(db, settings, rig.accountId);
          const runSettings = settingsForRigVerification(settings, version.image);
          const providerImageContentHash = rigProviderImageContentHash({
            backend: runSettings.sandboxBackend,
            sourceImage: rigProviderImageContentSourceImage(
              runSettings,
              runSettings.sandboxBackend,
            ),
            definition: version,
          });
          return await runWithOwnedRigVerificationSandbox(
            {
              settings: runSettings,
              db,
              observability,
              accountId: rig.accountId,
              workspaceId: input.workspaceId,
              rigVersionId: version.id,
              sessionIdPrefix: `rig-version-verification-${version.id}`,
              lifecycle,
            },
            async (established, runContext) => {
              if ((version.setupScript ?? "").trim()) {
                await runRigSetupHook(established.session as never, {
                  environment: {},
                  runAs: "root",
                  commandRunner: runContext.commandRunner,
                  rigSetup: {
                    rigId: rig.id,
                    rigName: rig.name,
                    versionId: version.id,
                    script: version.setupScript ?? "",
                    timeoutMs: settings.rigSetupTimeoutMs,
                    contentHash: providerImageContentHash,
                  },
                });
              }
              const markerResult = await runCommand(
                established.session as TurnSandboxCommandSession,
                rigProviderImageContentMarkerCommand(providerImageContentHash),
                settings.rigSetupTimeoutMs,
                runContext.commandRunner,
              );
              if (markerResult.exitCode !== 0) {
                throw new Error(
                  `Failed to seal sandbox environment provider image content marker: ${markerResult.output.slice(-2000)}`,
                );
              }
              const platformCheckResults = await runRigChecks(
                established.session as TurnSandboxCommandSession,
                rigPlatformChecksForSettings(runSettings),
                settings.rigSetupTimeoutMs,
                runContext.commandRunner,
              );
              const checkResults = await runRigChecks(
                established.session as TurnSandboxCommandSession,
                version.checks,
                settings.rigSetupTimeoutMs,
                runContext.commandRunner,
              );
              const passed =
                platformCheckResults.every((result) => result.exitCode === 0) &&
                checkResults.every((result) => result.exitCode === 0);
              if (!passed) {
                await recordComputeEnvironmentVerificationFailure({
                  settings: runSettings,
                  db,
                  observability,
                  workspaceId: input.workspaceId,
                  version,
                  message: "Sandbox Environment checks failed",
                });
              }
              const providerImage = passed
                ? await buildVerifiedRigProviderImage({
                    settings: runSettings,
                    db,
                    observability,
                    accountId: rig.accountId,
                    workspaceId: input.workspaceId,
                    existingVersionId: version.id,
                    definition: version,
                    target: { kind: "version", id: version.id },
                    established,
                    ownership: runContext.ownership,
                    lifecycle,
                    signal: runContext.signal,
                  })
                : null;
              await recordRigAuditEvent(db, {
                grant,
                action: passed ? "rig.verification.passed" : "rig.verification.failed",
                rigId: rig.id,
                metadata: {
                  versionId: version.id,
                  startedAt,
                  finishedAt: new Date().toISOString(),
                  passed,
                  platformCheckResults,
                  checkResults,
                  providerImage,
                },
              });
              return {
                versionId: version.id,
                passed,
                platformCheckResults,
                checkResults,
                providerImage,
              };
            },
          );
        } catch (error) {
          // Infra failure (sandbox establish / setup / check exec threw) — record
          // rig.verification.failed so activeVersionHealth reflects the failed
          // re-run instead of staying stale, symmetric to verifyRigChange. Then
          // rethrow so the Temporal activity still surfaces the failure.
          const detail = errorMessage(error);
          if (!lifecycle.signal.aborted) {
            // A cancelled run leaves the version for the next attempt; any
            // other failure is recorded so turns stop asking for a rebuild of
            // this exact content.
            await recordComputeEnvironmentVerificationFailure({
              settings: settingsForRigVerification(settings, version.image),
              db,
              observability,
              workspaceId: input.workspaceId,
              version,
              message: detail,
            });
          }
          await recordRigAuditEvent(db, {
            grant,
            action: "rig.verification.failed",
            rigId: rig.id,
            metadata: {
              versionId: version.id,
              startedAt,
              finishedAt: new Date().toISOString(),
              passed: false,
              error: detail,
            },
          });
          throw error;
        }
      }),
  };
}
