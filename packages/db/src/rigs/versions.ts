import type {
  RigChange,
  RigProviderImages,
  RigVerificationHealth,
  RigVersion,
} from "@opengeni/contracts";
import { and, desc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  setSubjectRlsContext,
  withRlsContext,
  withWorkspaceRls,
} from "../database";
import { retainRigProviderImageArtifacts } from "./provider-images";
import {
  type RigAccessContext,
  RigActiveVersionChangedError,
  RigChangeTransitionError,
  type RigVersionContentInput,
  assertRigUsesPlatformImage,
  loadRigHealthByActiveVersion,
  mapRigChange,
  mapRigVersion,
  unknownRigHealth,
} from "./rigs";

// Mints the next version for a rig (promote/rollback-mint paths, M4). Row-locks
// the rig so concurrent mints get strictly-monotonic version numbers. When
// `activate` is set, atomically deactivates the current active version first.
export async function createRigVersion(
  db: Database,
  workspaceId: string,
  rigId: string,
  input: RigVersionContentInput,
  options: { activate?: boolean } = {},
): Promise<RigVersion> {
  assertRigUsesPlatformImage(input);
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [rig] = await scopedDb
      .select({ id: schema.rigs.id, accountId: schema.rigs.accountId })
      .from(schema.rigs)
      .where(and(eq(schema.rigs.workspaceId, workspaceId), eq(schema.rigs.id, rigId)))
      .for("update")
      .limit(1);
    if (!rig) {
      throw new Error(`Sandbox Environment not found: ${rigId}`);
    }
    const [{ max } = { max: 0 }] = await scopedDb
      .select({
        max: sql<number>`coalesce(max(${schema.rigVersions.version}), 0)::int`,
      })
      .from(schema.rigVersions)
      .where(
        and(eq(schema.rigVersions.workspaceId, workspaceId), eq(schema.rigVersions.rigId, rigId)),
      );
    const nextVersion = Number(max) + 1;
    if (options.activate) {
      await scopedDb
        .update(schema.rigVersions)
        .set({ active: false })
        .where(
          and(
            eq(schema.rigVersions.workspaceId, workspaceId),
            eq(schema.rigVersions.rigId, rigId),
            eq(schema.rigVersions.active, true),
          ),
        );
    }
    const [row] = await scopedDb
      .insert(schema.rigVersions)
      .values({
        accountId: rig.accountId,
        workspaceId,
        rigId,
        version: nextVersion,
        image: null,
        setupScript: input.setupScript ?? null,
        checks: input.checks ?? [],
        credentialHooks: input.credentialHooks ?? [],
        changelog: input.changelog ?? null,
        providerImages: {},
        createdBy: input.createdBy ?? null,
        active: options.activate ?? false,
      })
      .returning();
    if (!row) {
      throw new Error("Failed to create sandbox environment version");
    }
    await scopedDb
      .update(schema.rigs)
      .set({ updatedAt: new Date() })
      .where(and(eq(schema.rigs.workspaceId, workspaceId), eq(schema.rigs.id, rigId)));
    return mapRigVersion(row);
  });
}

export async function createRigVersionForChangePromotion(
  db: Database,
  workspaceId: string,
  rigId: string,
  changeId: string,
  input: RigVersionContentInput & {
    expectedActiveVersionId: string;
    providerImages?: RigProviderImages;
  },
): Promise<{ version: RigVersion; change: RigChange }> {
  assertRigUsesPlatformImage(input);
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [rig] = await scopedDb
      .select({ id: schema.rigs.id, accountId: schema.rigs.accountId })
      .from(schema.rigs)
      .where(and(eq(schema.rigs.workspaceId, workspaceId), eq(schema.rigs.id, rigId)))
      .for("update")
      .limit(1);
    if (!rig) {
      throw new Error(`Sandbox Environment not found: ${rigId}`);
    }
    const [currentChange] = await scopedDb
      .select()
      .from(schema.rigChanges)
      .where(
        and(
          eq(schema.rigChanges.workspaceId, workspaceId),
          eq(schema.rigChanges.rigId, rigId),
          eq(schema.rigChanges.id, changeId),
        ),
      )
      .for("update")
      .limit(1);
    if (!currentChange) {
      throw new Error(`Sandbox Environment change not found: ${changeId}`);
    }
    if (currentChange.status === "merged" || currentChange.status === "rejected") {
      throw new RigChangeTransitionError(changeId, currentChange.status, "merged");
    }
    if (currentChange.baseVersionId !== input.expectedActiveVersionId) {
      throw new RigActiveVersionChangedError(
        rigId,
        input.expectedActiveVersionId,
        currentChange.baseVersionId,
      );
    }
    const [active] = await scopedDb
      .select({ id: schema.rigVersions.id })
      .from(schema.rigVersions)
      .where(
        and(
          eq(schema.rigVersions.workspaceId, workspaceId),
          eq(schema.rigVersions.rigId, rigId),
          eq(schema.rigVersions.active, true),
        ),
      )
      .limit(1);
    if (active?.id !== input.expectedActiveVersionId) {
      throw new RigActiveVersionChangedError(
        rigId,
        input.expectedActiveVersionId,
        active?.id ?? null,
      );
    }
    const [{ max } = { max: 0 }] = await scopedDb
      .select({
        max: sql<number>`coalesce(max(${schema.rigVersions.version}), 0)::int`,
      })
      .from(schema.rigVersions)
      .where(
        and(eq(schema.rigVersions.workspaceId, workspaceId), eq(schema.rigVersions.rigId, rigId)),
      );
    const nextVersion = Number(max) + 1;
    const providerImages = await retainRigProviderImageArtifacts(
      scopedDb,
      workspaceId,
      input.providerImages ?? {},
    );
    await scopedDb
      .update(schema.rigVersions)
      .set({ active: false })
      .where(
        and(
          eq(schema.rigVersions.workspaceId, workspaceId),
          eq(schema.rigVersions.rigId, rigId),
          eq(schema.rigVersions.active, true),
        ),
      );
    const [versionRow] = await scopedDb
      .insert(schema.rigVersions)
      .values({
        accountId: rig.accountId,
        workspaceId,
        rigId,
        version: nextVersion,
        image: null,
        setupScript: input.setupScript ?? null,
        checks: input.checks ?? [],
        credentialHooks: input.credentialHooks ?? [],
        changelog: input.changelog ?? null,
        providerImages,
        createdBy: input.createdBy ?? null,
        active: true,
      })
      .returning();
    if (!versionRow) {
      throw new Error("Failed to create sandbox environment version");
    }
    const [changeRow] = await scopedDb
      .update(schema.rigChanges)
      .set({
        status: "merged",
        resultVersionId: versionRow.id,
        updatedAt: new Date(),
      })
      .where(
        and(eq(schema.rigChanges.workspaceId, workspaceId), eq(schema.rigChanges.id, changeId)),
      )
      .returning();
    if (!changeRow) {
      throw new Error(`Sandbox Environment change not found: ${changeId}`);
    }
    await scopedDb
      .update(schema.rigs)
      .set({ updatedAt: new Date() })
      .where(and(eq(schema.rigs.workspaceId, workspaceId), eq(schema.rigs.id, rigId)));
    return {
      version: mapRigVersion(versionRow),
      change: mapRigChange(changeRow),
    };
  });
}

export async function listRigVersions(
  db: Database,
  workspaceId: string,
  rigId: string,
): Promise<RigVersion[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.rigVersions)
      .where(
        and(eq(schema.rigVersions.workspaceId, workspaceId), eq(schema.rigVersions.rigId, rigId)),
      )
      .orderBy(desc(schema.rigVersions.version));
    return rows.map(mapRigVersion);
  });
}

export type RigVersionMonitoringSummary = {
  id: string;
  rigId: string;
  version: number;
  active: boolean;
  image: string | null;
  imageOriginalChars: number | null;
  setupScriptBytes: number;
  checkCount: number;
  credentialHookCount: number;
  changelog: string | null;
  changelogOriginalChars: number | null;
  createdBy: string | null;
  createdAt: string;
};

/** Compact-by-query historical rig versions for the model-facing MCP surface. */
export async function listRigVersionMonitoringSummaries(
  db: Database,
  workspaceId: string,
  rigId: string,
  limit = 20,
): Promise<{
  versions: RigVersionMonitoringSummary[];
  hasMore: boolean;
  total: number;
}> {
  const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        id: schema.rigVersions.id,
        rigId: schema.rigVersions.rigId,
        version: schema.rigVersions.version,
        active: schema.rigVersions.active,
        image: sql<string | null>`left(${schema.rigVersions.image}, 512)`,
        imageOriginalChars: sql<number | null>`char_length(${schema.rigVersions.image})::int`,
        setupScriptBytes: sql<number>`octet_length(coalesce(${schema.rigVersions.setupScript}, ''))::int`,
        checkCount: sql<number>`jsonb_array_length(${schema.rigVersions.checks})::int`,
        credentialHookCount: sql<number>`jsonb_array_length(${schema.rigVersions.credentialHooks})::int`,
        changelog: sql<string | null>`left(${schema.rigVersions.changelog}, 600)`,
        changelogOriginalChars: sql<
          number | null
        >`char_length(${schema.rigVersions.changelog})::int`,
        createdBy: sql<string | null>`left(${schema.rigVersions.createdBy}, 200)`,
        createdAt: schema.rigVersions.createdAt,
      })
      .from(schema.rigVersions)
      .where(
        and(eq(schema.rigVersions.workspaceId, workspaceId), eq(schema.rigVersions.rigId, rigId)),
      )
      .orderBy(desc(schema.rigVersions.version), desc(schema.rigVersions.id))
      .limit(boundedLimit + 1);
    const [{ total } = { total: 0 }] = await scopedDb
      .select({ total: sql<number>`count(*)::int` })
      .from(schema.rigVersions)
      .where(
        and(eq(schema.rigVersions.workspaceId, workspaceId), eq(schema.rigVersions.rigId, rigId)),
      );
    return {
      versions: rows.slice(0, boundedLimit).map((row) => ({
        ...row,
        setupScriptBytes: Number(row.setupScriptBytes),
        checkCount: Number(row.checkCount),
        credentialHookCount: Number(row.credentialHookCount),
        imageOriginalChars: row.imageOriginalChars === null ? null : Number(row.imageOriginalChars),
        changelogOriginalChars:
          row.changelogOriginalChars === null ? null : Number(row.changelogOriginalChars),
        createdAt: row.createdAt.toISOString(),
      })),
      hasMore: rows.length > boundedLimit,
      total: Number(total),
    };
  });
}

export async function getRigVersion(
  db: Database,
  workspaceId: string,
  rigId: string,
  versionId: string,
): Promise<RigVersion | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.rigVersions)
      .where(
        and(
          eq(schema.rigVersions.workspaceId, workspaceId),
          eq(schema.rigVersions.rigId, rigId),
          eq(schema.rigVersions.id, versionId),
        ),
      )
      .limit(1);
    return row ? mapRigVersion(row) : null;
  });
}

/** Credential-free exact retained Rig metadata under the target workspace's
 * scoped organization/user authority. Unlike the physical-workspace helpers,
 * this remains valid for a personal-origin Rig granted into another workspace. */
export async function getScheduledScopedRigVersionMetadata(
  db: Database,
  access: RigAccessContext,
  rigId: string,
  versionId: string,
): Promise<{
  name: string;
  version: RigVersion;
  health: RigVerificationHealth;
} | null> {
  return await withRlsContext(db, access, async (scopedDb) => {
    await setSubjectRlsContext(scopedDb, access.subjectId);
    const [row] = await rawRows<{
      value: {
        name: string;
        version: RigVersion;
        health: RigVerificationHealth;
      } | null;
    }>(
      scopedDb,
      sql`select scheduled_scoped_rig_version_metadata(
        ${access.accountId}::uuid, ${access.workspaceId}::uuid, ${access.subjectId},
        ${rigId}::uuid, ${versionId}::uuid
      ) as value`,
    );
    return row?.value ?? null;
  });
}

export async function materializeRigVersionForAttempt(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string | null;
    sessionId: string;
    turnId: string;
    attemptId: string;
    executionGeneration: number;
  },
): Promise<{
  rigName: string;
  version: RigVersion;
  /**
   * The workspace the version's rows live in (migration 2074). An
   * organization or personal rig's version can live outside the chat's
   * workspace. Absent from a database function before 2074.
   */
  homeWorkspaceId?: string;
} | null> {
  return await withRlsContext(db, input, async (scopedDb) => {
    if (input.subjectId) {
      await setSubjectRlsContext(scopedDb, input.subjectId);
      await scopedDb.execute(sql`select set_config(
        'opengeni.initiating_human_subject_id', ${input.subjectId}, true
      )`);
    }
    const [row] = await rawRows<{
      value: { rigName: string; version: RigVersion; homeWorkspaceId?: string } | null;
    }>(
      scopedDb,
      sql`select materialize_scoped_rig_version_for_attempt(
        ${input.accountId}::uuid, ${input.workspaceId}::uuid,
        ${input.sessionId}::uuid, ${input.turnId}::uuid,
        ${input.attemptId}::uuid, ${input.executionGeneration}::integer
      ) as value`,
    );
    return row?.value ?? null;
  });
}

/** Metadata-only health for one exact frozen rig version. Never reads setup,
 * variable values, credential material, or the currently active version. */
export async function getRigVersionHealth(
  db: Database,
  workspaceId: string,
  rigId: string,
  versionId: string,
): Promise<RigVerificationHealth | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.rigVersions)
      .where(
        and(
          eq(schema.rigVersions.workspaceId, workspaceId),
          eq(schema.rigVersions.rigId, rigId),
          eq(schema.rigVersions.id, versionId),
        ),
      )
      .limit(1);
    if (!row) return null;
    const version = mapRigVersion(row);
    const healthByVersion = await loadRigHealthByActiveVersion(scopedDb, workspaceId, [version]);
    return healthByVersion.get(version.id) ?? unknownRigHealth(version);
  });
}

export async function getRigVersionById(
  db: Database,
  workspaceId: string,
  versionId: string,
): Promise<RigVersion | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.rigVersions)
      .where(
        and(eq(schema.rigVersions.workspaceId, workspaceId), eq(schema.rigVersions.id, versionId)),
      )
      .limit(1);
    return row ? mapRigVersion(row) : null;
  });
}

// M3 runtime: the rig's display name only (for the turn's doctrine block + setup
// events/errors), without the extra active-version + count reads getRig does.
export async function getRigName(
  db: Database,
  workspaceId: string,
  rigId: string,
): Promise<string | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ name: schema.rigs.name })
      .from(schema.rigs)
      .where(and(eq(schema.rigs.workspaceId, workspaceId), eq(schema.rigs.id, rigId)))
      .limit(1);
    return row?.name ?? null;
  });
}

// Flips which version is active (rollback / promote-activate). Row-locks the rig
// to serialize concurrent activations, deactivates the current active, activates
// the target. Only touches the `active` flag — never content.
export async function activateRigVersion(
  db: Database,
  workspaceId: string,
  rigId: string,
  versionId: string,
): Promise<RigVersion> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [rig] = await scopedDb
      .select({ id: schema.rigs.id })
      .from(schema.rigs)
      .where(and(eq(schema.rigs.workspaceId, workspaceId), eq(schema.rigs.id, rigId)))
      .for("update")
      .limit(1);
    if (!rig) {
      throw new Error(`Sandbox Environment not found: ${rigId}`);
    }
    const [target] = await scopedDb
      .select({ id: schema.rigVersions.id })
      .from(schema.rigVersions)
      .where(
        and(
          eq(schema.rigVersions.workspaceId, workspaceId),
          eq(schema.rigVersions.rigId, rigId),
          eq(schema.rigVersions.id, versionId),
        ),
      )
      .limit(1);
    if (!target) {
      throw new Error(`Sandbox Environment version not found: ${versionId}`);
    }
    await scopedDb
      .update(schema.rigVersions)
      .set({ active: false })
      .where(
        and(
          eq(schema.rigVersions.workspaceId, workspaceId),
          eq(schema.rigVersions.rigId, rigId),
          eq(schema.rigVersions.active, true),
        ),
      );
    const [row] = await scopedDb
      .update(schema.rigVersions)
      .set({ active: true })
      .where(
        and(
          eq(schema.rigVersions.workspaceId, workspaceId),
          eq(schema.rigVersions.rigId, rigId),
          eq(schema.rigVersions.id, versionId),
        ),
      )
      .returning();
    if (!row) {
      throw new Error(`Sandbox Environment version not found: ${versionId}`);
    }
    await scopedDb
      .update(schema.rigs)
      .set({ updatedAt: new Date() })
      .where(and(eq(schema.rigs.workspaceId, workspaceId), eq(schema.rigs.id, rigId)));
    return mapRigVersion(row);
  });
}
