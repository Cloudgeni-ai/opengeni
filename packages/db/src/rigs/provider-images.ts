import {
  type RigProviderImage,
  RigProviderImage as RigProviderImageContract,
  type RigProviderImages,
  type SandboxBackend,
} from "@opengeni/contracts";
import { and, eq, inArray } from "drizzle-orm";
import { createHash } from "node:crypto";
import * as schema from "../schema";
import { type Database, withWorkspaceRls } from "../database";

export type RigProviderImageBuildClaim =
  | {
      status: "claimed";
      image: RigProviderImage;
      /** The record this claim replaced, if any: a provider image it named is
       * no longer referenced once the new build is published. */
      replaced: RigProviderImage | null;
    }
  | {
      status: "ready" | "in_progress" | "unsupported" | "conflict";
      image: RigProviderImage;
    };

export async function retainRigProviderImageArtifacts(
  db: Database,
  workspaceId: string,
  images: RigProviderImages,
): Promise<RigProviderImages> {
  const retained: RigProviderImages = {};
  for (const [backend, image] of Object.entries(images) as Array<
    [SandboxBackend, RigProviderImage]
  >) {
    if (image.status !== "ready" || backend !== "modal") {
      retained[backend] = image;
      continue;
    }
    if (!image.artifactId || !image.imageId || !image.providerBindingKeyHash) continue;
    const [artifact] = await db
      .select({
        id: schema.sandboxCheckpointArtifacts.id,
        providerBindingKey: schema.sandboxCheckpointArtifacts.providerBindingKey,
      })
      .from(schema.sandboxCheckpointArtifacts)
      .where(
        and(
          eq(schema.sandboxCheckpointArtifacts.id, image.artifactId),
          eq(schema.sandboxCheckpointArtifacts.workspaceId, workspaceId),
          eq(schema.sandboxCheckpointArtifacts.providerBackend, "modal"),
          eq(schema.sandboxCheckpointArtifacts.objectKind, "modal_filesystem_snapshot"),
          eq(schema.sandboxCheckpointArtifacts.objectId, image.imageId),
          inArray(schema.sandboxCheckpointArtifacts.state, ["candidate", "current"]),
        ),
      )
      .for("update")
      .limit(1);
    const bindingHash = artifact
      ? `sha256:${createHash("sha256").update(artifact.providerBindingKey, "utf8").digest("hex")}`
      : null;
    if (!artifact || bindingHash !== image.providerBindingKeyHash) continue;
    // Checkpoint states `current` and `previous` are reserved for exact lease
    // references by the ledger's deferred integrity trigger. Rig ownership is
    // the transactionally published providerImages.artifactId reference, so a
    // rig-owned artifact remains a candidate and the global GC function skips
    // it while that ready reference exists.
    retained[backend] = image;
  }
  return retained;
}

/**
 * Claim the one provider-image build slot for an existing immutable rig
 * version. The setup hash fences definition drift. Deployment base-image and
 * provider-image protocol rotations may replace operational metadata for the
 * same setup; late finalizers remain fenced by the build request id.
 */
export async function claimRigVersionProviderImageBuild(
  db: Database,
  input: {
    workspaceId: string;
    versionId: string;
    image: RigProviderImage;
    staleAfterMs: number;
    /** Retry a same-content unsupported record only after runtime support exists. */
    retryUnsupported?: boolean;
  },
): Promise<RigProviderImageBuildClaim> {
  const candidate = RigProviderImageContract.parse(input.image);
  if (candidate.status !== "building") {
    throw new Error("Sandbox Environment provider image build claims require status=building");
  }
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.rigVersions)
      .where(
        and(
          eq(schema.rigVersions.workspaceId, input.workspaceId),
          eq(schema.rigVersions.id, input.versionId),
        ),
      )
      .for("update")
      .limit(1);
    if (!row) throw new Error(`Sandbox Environment version not found: ${input.versionId}`);

    const existing = row.providerImages[candidate.backend];
    if (existing) {
      const sameContent =
        existing.contentHash === candidate.contentHash &&
        existing.setupHash === candidate.setupHash &&
        existing.sourceImage === candidate.sourceImage;
      const sameSetup = existing.setupHash === candidate.setupHash;
      if (existing.status === "ready") {
        if (sameContent) {
          const retained = await retainRigProviderImageArtifacts(scopedDb, input.workspaceId, {
            [existing.backend]: existing,
          });
          if (retained[existing.backend] && existing.coldBootValidation?.version === 1) {
            return { status: "ready", image: existing };
          }
        }
      }
      if (existing.status === "unsupported" && sameContent && !input.retryUnsupported) {
        return { status: "unsupported", image: existing };
      }
      if (!sameContent && !sameSetup) {
        return { status: "conflict", image: existing };
      }
      if (sameContent && existing.status === "building") {
        const startedAtMs = Date.parse(existing.startedAt);
        if (
          Number.isFinite(startedAtMs) &&
          Date.now() - startedAtMs < Math.max(1, input.staleAfterMs)
        ) {
          return { status: "in_progress", image: existing };
        }
      }
    }

    // Failed or stale retries retain the provider idempotency key only when it
    // belongs to the current build protocol. A protocol upgrade deliberately
    // mints a new key so an older immutable image cannot masquerade as a newly
    // validated build of the same logical definition.
    const claimed = RigProviderImageContract.parse({
      ...candidate,
      ...(existing?.buildRequestId === candidate.buildRequestId
        ? { buildRequestId: existing.buildRequestId }
        : {}),
    });
    const providerImages: RigProviderImages = {
      ...row.providerImages,
      [claimed.backend]: claimed,
    };
    await scopedDb
      .update(schema.rigVersions)
      .set({ providerImages })
      .where(
        and(
          eq(schema.rigVersions.workspaceId, input.workspaceId),
          eq(schema.rigVersions.id, input.versionId),
        ),
      );
    return { status: "claimed", image: claimed, replaced: existing ?? null };
  });
}

/** Finalize only the exact claimed build request; late callbacks are fenced.
 * A build that takes over an abandoned claim of the same content keeps the
 * deterministic build request id, so the claim's start time tells the two
 * builds apart: the stopped build cannot publish over the one that replaced
 * it. */
export async function finalizeRigVersionProviderImageBuild(
  db: Database,
  input: {
    workspaceId: string;
    versionId: string;
    image: RigProviderImage;
  },
): Promise<boolean> {
  const finalized = RigProviderImageContract.parse(input.image);
  if (finalized.status === "building") {
    throw new Error("Sandbox Environment provider image finalization requires a terminal status");
  }
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.rigVersions)
      .where(
        and(
          eq(schema.rigVersions.workspaceId, input.workspaceId),
          eq(schema.rigVersions.id, input.versionId),
        ),
      )
      .for("update")
      .limit(1);
    if (!row) throw new Error(`Sandbox Environment version not found: ${input.versionId}`);
    const current = row.providerImages[finalized.backend];
    if (
      current?.status !== "building" ||
      current.buildRequestId !== finalized.buildRequestId ||
      current.startedAt !== finalized.startedAt ||
      current.contentHash !== finalized.contentHash ||
      current.setupHash !== finalized.setupHash
    ) {
      return (
        current?.status === finalized.status &&
        current.buildRequestId === finalized.buildRequestId &&
        current.startedAt === finalized.startedAt &&
        current.contentHash === finalized.contentHash
      );
    }
    if (finalized.status === "ready") {
      const retained = await retainRigProviderImageArtifacts(scopedDb, input.workspaceId, {
        [finalized.backend]: finalized,
      });
      if (!retained[finalized.backend]) return false;
    }
    const providerImages: RigProviderImages = {
      ...row.providerImages,
      [finalized.backend]: finalized,
    };
    await scopedDb
      .update(schema.rigVersions)
      .set({ providerImages })
      .where(
        and(
          eq(schema.rigVersions.workspaceId, input.workspaceId),
          eq(schema.rigVersions.id, input.versionId),
        ),
      );
    return true;
  });
}
