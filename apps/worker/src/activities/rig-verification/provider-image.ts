import type { RigChange, RigProviderImage, RigVersion, SandboxBackend } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  type RigProviderImageDefinition,
  appendRigSetupCommand,
  rigProviderImageBuildRequestId,
  rigProviderImageBuildSupported,
  rigProviderImageContentHash,
  rigProviderImageContentSourceImage,
  rigProviderImageProviderBindingKeyHash,
  rigProviderImageSetupHash,
  settingsWithProviderImageId,
} from "@opengeni/core";
import {
  type Database,
  SandboxCheckpointArtifactRegistrationConflictError,
  claimRigVersionProviderImageBuild,
  finalizeRigVersionProviderImageBuild,
  getRigVersionById,
  markSandboxCheckpointArtifactDeletePending,
  registerSandboxCheckpointArtifact,
} from "@opengeni/db";
import {
  type EstablishedSandboxSession,
  type TurnSandboxCommandSession,
  buildImmutableProviderImage,
  deleteComputeTemplate,
  deleteModalCheckpointSnapshot,
  describeNativeSnapshotArchive,
  encodeNativeSnapshotRef,
  providerSupportsImmutableImageBuild,
} from "@opengeni/runtime/sandbox";
import type { ControlActivityServices } from "../types";
import { rigPlatformChecksForSettings, runCommand, setupAppendCommand } from "./checks";
import {
  RIG_VERIFICATION_OWNER_TTL_MS,
  type RigVerificationActivityLifecycle,
  abortReason,
  throwIfAborted,
} from "./lifecycle";
import {
  type RigVerificationSandboxRunContext,
  runWithOwnedRigVerificationSandbox,
} from "./owned-sandbox";

export function candidateVersionForChange(baseVersion: RigVersion, change: RigChange): RigVersion {
  if (change.kind !== "definition_edit") {
    return { ...baseVersion, image: null, providerImages: {} };
  }
  const payload = change.payload as {
    setupScript?: unknown;
    checks?: unknown;
    credentialHooks?: unknown;
    changelog?: unknown;
  };
  return {
    ...baseVersion,
    image: null,
    setupScript:
      payload.setupScript === undefined
        ? baseVersion.setupScript
        : (payload.setupScript as string | null),
    checks: Array.isArray(payload.checks)
      ? (payload.checks as RigVersion["checks"])
      : baseVersion.checks,
    credentialHooks: Array.isArray(payload.credentialHooks)
      ? (payload.credentialHooks as string[])
      : baseVersion.credentialHooks,
    changelog: typeof payload.changelog === "string" ? payload.changelog : baseVersion.changelog,
    providerImages: {},
  };
}

export function providerImageDefinitionForChange(
  baseVersion: RigVersion,
  change: RigChange,
  candidateVersion: RigVersion,
): RigProviderImageDefinition {
  if (change.kind !== "setup_append") return candidateVersion;
  const command = setupAppendCommand(change);
  return {
    setupScript: command
      ? appendRigSetupCommand(baseVersion.setupScript, command)
      : baseVersion.setupScript,
    checks: baseVersion.checks,
    credentialHooks: baseVersion.credentialHooks,
  };
}

export function rigProviderImageContentMarkerCommand(
  contentHash: string,
  markerRoot = "/var/opengeni",
): string {
  const { marker, normalizedRoot } = rigProviderImageContentMarker(contentHash, markerRoot);
  return `mkdir -p '${normalizedRoot}' && touch '${marker}'`;
}

function rigProviderImageContentMarker(
  contentHash: string,
  markerRoot = "/var/opengeni",
): { marker: string; normalizedRoot: string } {
  if (!/^sha256:[0-9a-f]{64}$/u.test(contentHash)) {
    throw new Error(
      "Sandbox Environment provider image content marker requires a canonical SHA-256 value",
    );
  }
  if (!/^\/[A-Za-z0-9._/-]+$/u.test(markerRoot)) {
    throw new Error("Sandbox Environment provider image marker root must be a safe absolute path");
  }
  const normalizedRoot = markerRoot.replace(/\/+$/u, "") || "/";
  const marker = `${normalizedRoot === "/" ? "" : normalizedRoot}/rig-setup-content-${contentHash.slice("sha256:".length)}.done`;
  return { marker, normalizedRoot };
}

export type RigProviderImageColdBootDependencies = {
  runOwnedSandbox: typeof runWithOwnedRigVerificationSandbox;
  now: () => Date;
};

const defaultRigProviderImageColdBootDependencies: RigProviderImageColdBootDependencies = {
  runOwnedSandbox: runWithOwnedRigVerificationSandbox,
  now: () => new Date(),
};

/** Prove a provider image from a second clean sandbox before runtime selection. */
export async function verifyRigProviderImageColdBoot(
  input: {
    settings: ControlActivityServices["settings"];
    db: Database;
    observability: ControlActivityServices["observability"];
    accountId: string;
    workspaceId: string;
    rigVersionId: string;
    sessionIdPrefix: string;
    imageId: string;
    contentHash: string;
    checks: RigProviderImageDefinition["checks"];
    lifecycle: RigVerificationActivityLifecycle;
  },
  dependencies: RigProviderImageColdBootDependencies = defaultRigProviderImageColdBootDependencies,
): Promise<string> {
  const { marker } = rigProviderImageContentMarker(input.contentHash);
  const backend = input.settings.sandboxBackend as SandboxBackend;
  await dependencies.runOwnedSandbox(
    {
      settings:
        backend === "modal"
          ? {
              ...input.settings,
              modalImageId: input.imageId,
              // The full-machine provider image is the immutable rig base. Any future
              // workspace recovery must layer /workspace onto it, never replace it.
              modalWorkspacePersistence: "snapshot_directory",
            }
          : settingsWithProviderImageId(input.settings, backend, input.imageId),
      db: input.db,
      observability: input.observability,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      rigVersionId: input.rigVersionId,
      sessionIdPrefix: input.sessionIdPrefix,
      lifecycle: input.lifecycle,
    },
    async (established, runContext) => {
      const markerResult = await runCommand(
        established.session as TurnSandboxCommandSession,
        `test -f '${marker}'`,
        input.settings.rigSetupTimeoutMs,
        runContext.commandRunner,
      );
      if (markerResult.exitCode !== 0) {
        throw new Error(
          "built provider image is missing its exact sandbox environment-content marker",
        );
      }
      for (const check of rigPlatformChecksForSettings(input.settings)) {
        const result = await runCommand(
          established.session as TurnSandboxCommandSession,
          check.command,
          input.settings.rigSetupTimeoutMs,
          runContext.commandRunner,
        );
        if (result.exitCode !== 0) {
          throw new Error(
            `built provider image failed mandatory platform check ${JSON.stringify(check.name)}: ${result.output.slice(-2000)}`,
          );
        }
      }
      for (const check of input.checks) {
        const result = await runCommand(
          established.session as TurnSandboxCommandSession,
          check.command,
          input.settings.rigSetupTimeoutMs,
          runContext.commandRunner,
        );
        if (result.exitCode !== 0) {
          throw new Error(
            `built provider image failed check ${JSON.stringify(check.name)}: ${result.output.slice(-2000)}`,
          );
        }
      }
    },
  );
  return dependencies.now().toISOString();
}

export type BuildVerifiedRigProviderImageDependencies = {
  buildImage: typeof buildImmutableProviderImage;
  verifyColdBoot: typeof verifyRigProviderImageColdBoot;
  claim: typeof claimRigVersionProviderImageBuild;
  finalize: typeof finalizeRigVersionProviderImageBuild;
  /** The version's current record for the backend, as stored now. */
  currentImage: (
    db: Database,
    workspaceId: string,
    versionId: string,
    backend: SandboxBackend,
  ) => Promise<RigProviderImage | null>;
  deleteComputeTemplate: typeof deleteComputeTemplate;
};

export const defaultBuildVerifiedRigProviderImageDependencies: BuildVerifiedRigProviderImageDependencies =
  {
    buildImage: buildImmutableProviderImage,
    verifyColdBoot: verifyRigProviderImageColdBoot,
    claim: claimRigVersionProviderImageBuild,
    finalize: finalizeRigVersionProviderImageBuild,
    currentImage: async (db, workspaceId, versionId, backend) =>
      (await getRigVersionById(db, workspaceId, versionId))?.providerImages[backend] ?? null,
    deleteComputeTemplate,
  };

export async function buildVerifiedRigProviderImage(
  input: {
    settings: ControlActivityServices["settings"];
    db: Database;
    observability: ControlActivityServices["observability"];
    accountId: string;
    workspaceId: string;
    existingVersionId?: string;
    definition: RigProviderImageDefinition;
    target: { kind: "change" | "version"; id: string };
    established: EstablishedSandboxSession;
    ownership: RigVerificationSandboxRunContext["ownership"];
    lifecycle: RigVerificationActivityLifecycle;
    signal: AbortSignal;
  },
  dependencies: BuildVerifiedRigProviderImageDependencies = defaultBuildVerifiedRigProviderImageDependencies,
): Promise<RigProviderImage> {
  const backend = input.settings.sandboxBackend as SandboxBackend;
  // A compute template only saves the setup script's work, and a sandbox
  // from a template boots cold, so an environment without setup is not
  // captured.
  const computeWithoutSetup = backend === "compute" && !(input.definition.setupScript ?? "").trim();
  const providerSupportsBuild =
    providerSupportsImmutableImageBuild(backend) &&
    rigProviderImageBuildSupported(input.settings, backend) &&
    !computeWithoutSetup;
  const sourceImage = rigProviderImageContentSourceImage(input.settings, backend);
  const contentHash = rigProviderImageContentHash({
    backend,
    sourceImage,
    definition: input.definition,
  });
  const startedAt = new Date().toISOString();
  let building: RigProviderImage = {
    backend,
    provider: backend,
    status: "building",
    contentHash,
    setupHash: rigProviderImageSetupHash(input.definition),
    sourceImage,
    buildRequestId: rigProviderImageBuildRequestId({
      targetId: input.target.id,
      backend,
      contentHash,
    }),
    imageId: null,
    imageDigest: null,
    artifactId: null,
    providerBindingKeyHash: null,
    provenance: {
      kind: "rig_verification",
      targetKind: input.target.kind,
      targetId: input.target.id,
    },
    startedAt,
    finishedAt: null,
    error: null,
  };

  let replaced: RigProviderImage | null = null;
  if (input.existingVersionId) {
    const claim = await dependencies.claim(input.db, {
      workspaceId: input.workspaceId,
      versionId: input.existingVersionId,
      image: building,
      staleAfterMs: RIG_VERIFICATION_OWNER_TTL_MS,
      retryUnsupported: providerSupportsBuild,
    });
    if (
      claim.status === "ready" ||
      claim.status === "in_progress" ||
      claim.status === "unsupported"
    ) {
      return claim.image;
    }
    if (claim.status === "conflict") {
      return {
        ...building,
        status: "failed",
        finishedAt: new Date().toISOString(),
        error: {
          code: "provider_image_content_conflict",
          message:
            "this exact sandbox environment version already records a provider image for different effective content; mint and verify a new version",
          retryable: false,
        },
      };
    }
    building = claim.image;
    if (claim.status === "claimed") replaced = claim.replaced;
  }

  const finalize = async (image: RigProviderImage): Promise<RigProviderImage> => {
    if (input.existingVersionId) {
      const persisted = await dependencies.finalize(input.db, {
        workspaceId: input.workspaceId,
        versionId: input.existingVersionId,
        image,
      });
      if (!persisted) {
        if (image.artifactId) {
          await markSandboxCheckpointArtifactDeletePending(input.db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            artifactId: image.artifactId,
            reason: "rig_provider_image_publication_fenced",
          }).catch(() => false);
        }
        return {
          ...image,
          status: "failed",
          imageId: null,
          imageDigest: null,
          artifactId: null,
          providerBindingKeyHash: null,
          finishedAt: new Date().toISOString(),
          error: {
            code: "provider_image_publication_fenced",
            message: "provider image ownership changed before this build could be published",
            retryable: true,
          },
        };
      }
    }
    return image;
  };

  if (!providerSupportsBuild) {
    const unsupported = await finalize({
      ...building,
      status: "unsupported",
      finishedAt: new Date().toISOString(),
      error: {
        code: "provider_image_build_unsupported",
        message: computeWithoutSetup
          ? "compute builds only Sandbox Environments with a setup script"
          : backend === "compute"
            ? "compute builds need a configured compute image and a deployment revision that identifies it"
            : `sandbox backend ${backend} does not support immutable provider image builds`,
        retryable: false,
      },
    });
    if (
      unsupported.status === "unsupported" &&
      replaced?.backend === "compute" &&
      replaced.status === "ready" &&
      replaced.imageId
    ) {
      // The record no longer names the template it replaced.
      const template = replaced.imageId;
      await dependencies.deleteComputeTemplate(input.settings, template).catch((error: unknown) => {
        input.observability.warn("replaced compute environment template was not deleted", {
          template,
          error: errorMessage(error),
        });
      });
    }
    return unsupported;
  }

  throwIfAborted(input.signal);
  let builtIdentity: {
    imageId: string;
    providerBindingKey: string;
  } | null = null;
  // Whether this build made its compute template. A template found under
  // the build's name is an earlier or concurrent build's, and stays.
  let builtCreated = false;
  let artifactId: string | null = null;
  let coldBootValidatedAt: string | null = null;
  /**
   * Delete the compute template this build made, unless another build of the
   * same name now owns it: a build that took over a stale claim captures
   * under the same name and reuses the template, and may already have
   * published it. When the record cannot be read, the template stays; the
   * next build of the same content reuses it.
   */
  const releaseOwnComputeTemplate = async (): Promise<void> => {
    if (backend !== "compute" || !builtIdentity || !builtCreated) return;
    const template = builtIdentity.imageId;
    if (input.existingVersionId) {
      let current: RigProviderImage | null;
      try {
        current = await dependencies.currentImage(
          input.db,
          input.workspaceId,
          input.existingVersionId,
          backend,
        );
      } catch {
        return;
      }
      if (current?.imageId === template) return;
      if (
        current?.buildRequestId === building.buildRequestId &&
        current.startedAt !== building.startedAt
      ) {
        return;
      }
    }
    await dependencies.deleteComputeTemplate(input.settings, template).catch((error: unknown) => {
      input.observability.warn("unused compute environment template was not deleted", {
        template,
        error: errorMessage(error),
      });
    });
  };
  // Only a snapshot that ran out of time is worth an automatic rebuild; every
  // other failure (an incomplete identity, a failed cold boot, a provider
  // refusal) would fail the same way again.
  let snapshotting = false;
  try {
    snapshotting = true;
    const built = await dependencies.buildImage({
      backend,
      settings: input.settings,
      session: input.established.session,
      requestId: building.buildRequestId,
      timeoutMs: input.settings.rigProviderImageSnapshotTimeoutMs,
      signal: input.signal,
    });
    snapshotting = false;
    if (!built || (!built.imageId && !built.imageDigest)) {
      throw new Error("provider image builder returned no immutable image identity");
    }
    if (backend === "modal") {
      if (!built.imageId || !built.providerBindingKey || !built.providerBinding) {
        throw new Error("Modal provider image build returned incomplete ownership identity");
      }
      builtIdentity = {
        imageId: built.imageId,
        providerBindingKey: built.providerBindingKey,
      };
      const archiveBytes = encodeNativeSnapshotRef({
        provider: "modal_snapshot_filesystem",
        snapshotId: built.imageId,
        workspacePersistence: "snapshot_filesystem",
      });
      const descriptor = describeNativeSnapshotArchive(archiveBytes);
      if (!descriptor) {
        throw new Error("Modal provider image build returned an invalid snapshot identity");
      }
      const artifact = await registerSandboxCheckpointArtifact(input.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sandboxGroupId: input.target.id,
        sourceLeaseId: input.ownership.leaseId,
        sourceLeaseEpoch: input.ownership.leaseEpoch,
        sourceInstanceId: input.ownership.instanceId,
        sourceWorkspaceGeneration: input.ownership.workspaceGeneration,
        providerBindingKey: built.providerBindingKey,
        providerBinding: built.providerBinding,
        workspaceArchive: Buffer.from(archiveBytes).toString("base64"),
        workspaceArchiveMeta: descriptor,
        registrationIdentity: "provider_object",
      });
      artifactId = artifact.id;

      // A snapshot receipt is not proof that the artifact can cold-start. Boot
      // a second, independently owned sandbox from the exact image before it
      // can become runtime-selectable.
      coldBootValidatedAt = await dependencies.verifyColdBoot({
        settings: input.settings,
        db: input.db,
        observability: input.observability,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        rigVersionId: input.target.id,
        sessionIdPrefix: `rig-provider-image-${input.target.id}`,
        imageId: built.imageId,
        contentHash,
        checks: input.definition.checks,
        lifecycle: input.lifecycle,
      });
    } else if (backend === "compute") {
      if (!built.imageId || !built.providerBindingKey) {
        throw new Error("compute template build returned incomplete ownership identity");
      }
      builtIdentity = {
        imageId: built.imageId,
        providerBindingKey: built.providerBindingKey,
      };
      builtCreated = built.created !== false;
      // A captured template is not proof that it boots. Start a second,
      // independently owned sandbox from it before runtime can select it.
      coldBootValidatedAt = await dependencies.verifyColdBoot({
        settings: input.settings,
        db: input.db,
        observability: input.observability,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        rigVersionId: input.target.id,
        sessionIdPrefix: `rig-provider-image-${input.target.id}`,
        imageId: built.imageId,
        contentHash,
        checks: input.definition.checks,
        lifecycle: input.lifecycle,
      });
    }
    if (!coldBootValidatedAt) {
      throw new Error(`${backend} provider image build has no independent cold-boot validator`);
    }
    if (input.signal.aborted) {
      if (artifactId) {
        await markSandboxCheckpointArtifactDeletePending(input.db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          artifactId,
          reason: "rig_provider_image_build_cancelled",
        }).catch(() => false);
      }
      throw abortReason(input.signal);
    }
    const published = await finalize({
      ...building,
      provider: built.provider,
      status: "ready",
      imageId: built.imageId,
      imageDigest: built.imageDigest,
      artifactId,
      providerBindingKeyHash: built.providerBindingKey
        ? rigProviderImageProviderBindingKeyHash(built.providerBindingKey)
        : null,
      coldBootValidation: {
        version: 1,
        checkedAt: coldBootValidatedAt,
      },
      finishedAt: new Date().toISOString(),
      error: null,
    });
    if (backend === "compute" && published.status !== "ready") {
      // Fenced: another build owns the record now.
      await releaseOwnComputeTemplate();
    } else if (backend === "compute") {
      if (
        replaced?.backend === "compute" &&
        replaced.imageId &&
        replaced.imageId !== published.imageId
      ) {
        // Nothing references the template this rebuild replaced. Sandboxes
        // already started from it keep running; a create racing the delete
        // boots the plain image and runs setup.
        await dependencies
          .deleteComputeTemplate(input.settings, replaced.imageId)
          .catch((error: unknown) => {
            input.observability.warn("replaced compute environment template was not deleted", {
              template: replaced!.imageId,
              error: errorMessage(error),
            });
          });
      }
    }
    return published;
  } catch (error) {
    if (input.signal.aborted) {
      await releaseOwnComputeTemplate();
      throw abortReason(input.signal);
    }
    if (artifactId) {
      await markSandboxCheckpointArtifactDeletePending(input.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        artifactId,
        reason: "rig_provider_image_build_failed",
      }).catch(() => false);
    } else if (
      backend === "modal" &&
      builtIdentity &&
      !(error instanceof SandboxCheckpointArtifactRegistrationConflictError)
    ) {
      await deleteModalCheckpointSnapshot(
        input.settings,
        builtIdentity.providerBindingKey,
        builtIdentity.imageId,
      ).catch(() => "not_found" as const);
    } else if (backend === "compute") {
      await releaseOwnComputeTemplate();
    }
    const message = errorMessage(error).slice(0, 2000);
    return await finalize({
      ...building,
      status: "failed",
      artifactId: null,
      finishedAt: new Date().toISOString(),
      error: {
        code: "provider_image_build_failed",
        message: message || "provider image build failed",
        retryable: snapshotting && isProviderTimeoutError(error),
      },
    });
  }
}

/** A provider call that ran out of its time budget (transient by nature). */
function isProviderTimeoutError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth++) {
    if (typeof current !== "object") return false;
    const { name, code, message } = current as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
    };
    if (name === "TimeoutError" || code === "DEADLINE_EXCEEDED" || code === "ETIMEDOUT")
      return true;
    if (
      typeof message === "string" &&
      /\b(timeout expired|timed out|deadline exceeded)\b/i.test(message)
    ) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
