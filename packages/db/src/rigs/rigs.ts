import {
  type OrganizationComputeReach,
  type Rig,
  type RigChange,
  RigChange as RigChangeContract,
  type RigChangeKind,
  type RigChangeStatus,
  type RigCheck,
  type RigVerificationHealth,
  type RigVersion,
} from "@opengeni/contracts";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  setSubjectRlsContext,
  withRlsContext,
  withWorkspaceRls,
} from "../database";
import { fromPostgresLosslessJson } from "../lossless-json";

// ---------------------------------------------------------------------------
// Rigs (migration 0047). Workspace-scoped, versioned sandbox machine definitions.
// Versions are append-only + content-immutable: NO function below ever UPDATEs a
// content column of rig_versions — only activateRigVersion flips the `active`
// boolean. Every function runs through withWorkspaceRls / withRlsContext.
// ---------------------------------------------------------------------------

// Thrown when a rig_change status transition is illegal (merged/rejected are
// terminal). The domain/route layer maps this to a 409.
export class RigChangeTransitionError extends Error {
  constructor(
    public readonly changeId: string,
    public readonly fromStatus: string,
    public readonly toStatus: string,
  ) {
    super(
      `Sandbox Environment change ${changeId} is ${fromStatus} (terminal); cannot transition to ${toStatus}`,
    );
    this.name = "RigChangeTransitionError";
  }
}

export class RigActiveVersionChangedError extends Error {
  constructor(
    public readonly rigId: string,
    public readonly expectedVersionId: string,
    public readonly actualVersionId: string | null,
  ) {
    super(
      `Sandbox Environment ${rigId} moved since verification: expected active ${expectedVersionId}, current active ${actualVersionId ?? "none"}`,
    );
    this.name = "RigActiveVersionChangedError";
  }
}

export class RigChangeAlreadyVerifyingError extends Error {
  constructor(public readonly changeId: string) {
    super(`Sandbox Environment change ${changeId} is already verifying`);
    this.name = "RigChangeAlreadyVerifyingError";
  }
}

export class RigImageOverrideUnsupportedError extends Error {
  constructor() {
    super(
      "Sandbox environment image overrides are unsupported; sandbox environments use the deployment platform sandbox image",
    );
    this.name = "RigImageOverrideUnsupportedError";
  }
}

export type RigVersionContentInput = {
  /** @deprecated Rig versions always use the deployment platform sandbox image. */
  image?: string | null;
  setupScript?: string | null;
  checks?: RigCheck[];
  credentialHooks?: string[];
  changelog?: string | null;
  createdBy?: string | null;
};

export function assertRigUsesPlatformImage(input: RigVersionContentInput | undefined): void {
  if (input?.image != null) {
    throw new RigImageOverrideUnsupportedError();
  }
}

export function mapRigVersion(row: typeof schema.rigVersions.$inferSelect): RigVersion {
  return {
    id: row.id,
    rigId: row.rigId,
    version: row.version,
    image: row.image,
    setupScript: row.setupScript,
    checks: row.checks,
    credentialHooks: row.credentialHooks,
    changelog: row.changelog,
    providerImages: row.providerImages,
    createdBy: row.createdBy,
    active: row.active,
    createdAt: row.createdAt.toISOString(),
  };
}

export function unknownRigHealth(activeVersion: RigVersion | null): RigVerificationHealth | null {
  return activeVersion ? { checkHealth: "unknown", lastVerifiedAt: null } : null;
}

/** Where an organization machine or rig works (migration 1190); null for
 * workspace and personal ones, whose reach is their owner's. */
export function organizationComputeReach(row: {
  authorityScope: string;
  workspaceId: string;
  allowedWorkspaceIds: string[] | null;
  allowPersonalWorkspaces: boolean;
  allowManagedWorkspaces: boolean;
}): OrganizationComputeReach | null {
  if (row.authorityScope !== "organization") return null;
  return {
    homeWorkspaceId: row.workspaceId,
    allowedWorkspaceIds: row.allowedWorkspaceIds ?? null,
    allowPersonalWorkspaces: row.allowPersonalWorkspaces,
    allowManagedWorkspaces: row.allowManagedWorkspaces,
  };
}

function mapRig(
  row: typeof schema.rigs.$inferSelect,
  activeVersion: RigVersion | null,
  versionCount: number,
  activeVersionHealth: RigVerificationHealth | null = unknownRigHealth(activeVersion),
): Rig {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    scope: row.authorityScope as Rig["scope"],
    generation: Number(row.generation),
    status: row.status as Rig["status"],
    name: row.name,
    description: row.description,
    createdBy: row.createdBy,
    activeVersion,
    activeVersionHealth,
    versionCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    reach: organizationComputeReach(row),
  };
}

export function mapRigChange(row: typeof schema.rigChanges.$inferSelect): RigChange {
  const payload = fromPostgresLosslessJson(row.payload, row.payloadCodecVersion);
  const verification = fromPostgresLosslessJson(row.verification, row.verificationCodecVersion);
  return {
    id: row.id,
    rigId: row.rigId,
    baseVersionId: row.baseVersionId,
    kind: row.kind as RigChangeKind,
    payload: RigChangeContract.shape.payload.parse(payload),
    status: row.status as RigChangeStatus,
    proposedBy: row.proposedBy,
    verification: (verification ?? null) as RigChange["verification"],
    resultVersionId: row.resultVersionId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// Load a rig's active version + total version count within an existing RLS scope.
async function loadRigActiveAndCount(
  scopedDb: Database,
  workspaceId: string,
  rigId: string,
): Promise<{ activeVersion: RigVersion | null; versionCount: number }> {
  const [activeRow] = await scopedDb
    .select()
    .from(schema.rigVersions)
    .where(
      and(
        eq(schema.rigVersions.workspaceId, workspaceId),
        eq(schema.rigVersions.rigId, rigId),
        eq(schema.rigVersions.active, true),
      ),
    )
    .limit(1);
  const [{ count } = { count: 0 }] = await scopedDb
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.rigVersions)
    .where(
      and(eq(schema.rigVersions.workspaceId, workspaceId), eq(schema.rigVersions.rigId, rigId)),
    );
  return {
    activeVersion: activeRow ? mapRigVersion(activeRow) : null,
    versionCount: Number(count),
  };
}

type RigHealthCandidate = {
  versionId: string;
  checkHealth: "passing" | "failing";
  verifiedAt: string;
};

function latestRigHealth(candidates: RigHealthCandidate[]): RigVerificationHealth {
  let latest: RigHealthCandidate | null = null;
  for (const candidate of candidates) {
    if (!latest || Date.parse(candidate.verifiedAt) >= Date.parse(latest.verifiedAt)) {
      latest = candidate;
    }
  }
  return latest
    ? { checkHealth: latest.checkHealth, lastVerifiedAt: latest.verifiedAt }
    : { checkHealth: "unknown", lastVerifiedAt: null };
}

function verificationTimestamp(
  verification: Record<string, unknown> | null | undefined,
  fallback: Date,
): string {
  return typeof verification?.finishedAt === "string"
    ? verification.finishedAt
    : fallback.toISOString();
}

export async function loadRigHealthByActiveVersion(
  scopedDb: Database,
  workspaceId: string,
  activeVersions: RigVersion[],
): Promise<Map<string, RigVerificationHealth>> {
  const versionIds = activeVersions.map((version) => version.id);
  const healthByVersion: Map<string, RigVerificationHealth> = new Map(
    versionIds.map((versionId) => [versionId, { checkHealth: "unknown", lastVerifiedAt: null }]),
  );
  if (versionIds.length === 0) {
    return healthByVersion;
  }
  const candidatesByVersion = new Map<string, RigHealthCandidate[]>();
  const pushCandidate = (candidate: RigHealthCandidate) => {
    candidatesByVersion.set(candidate.versionId, [
      ...(candidatesByVersion.get(candidate.versionId) ?? []),
      candidate,
    ]);
  };

  const changes = await scopedDb
    .select({
      resultVersionId: schema.rigChanges.resultVersionId,
      verification: schema.rigChanges.verification,
      verificationCodecVersion: schema.rigChanges.verificationCodecVersion,
      updatedAt: schema.rigChanges.updatedAt,
    })
    .from(schema.rigChanges)
    .where(
      and(
        eq(schema.rigChanges.workspaceId, workspaceId),
        inArray(schema.rigChanges.resultVersionId, versionIds),
      ),
    );
  for (const change of changes) {
    if (!change.resultVersionId) {
      continue;
    }
    const verification = fromPostgresLosslessJson(
      change.verification,
      change.verificationCodecVersion,
    ) as Record<string, unknown> | null;
    if (verification?.passed === true) {
      pushCandidate({
        versionId: change.resultVersionId,
        checkHealth: "passing",
        verifiedAt: verificationTimestamp(verification, change.updatedAt),
      });
    } else if (verification?.passed === false) {
      pushCandidate({
        versionId: change.resultVersionId,
        checkHealth: "failing",
        verifiedAt: verificationTimestamp(verification, change.updatedAt),
      });
    }
  }

  const auditRows = await scopedDb
    .select({
      action: schema.auditEvents.action,
      metadata: schema.auditEvents.metadata,
      metadataCodecVersion: schema.auditEvents.metadataCodecVersion,
      occurredAt: schema.auditEvents.occurredAt,
    })
    .from(schema.auditEvents)
    .where(
      and(
        eq(schema.auditEvents.workspaceId, workspaceId),
        eq(schema.auditEvents.targetType, "rig"),
        inArray(schema.auditEvents.action, ["rig.verification.passed", "rig.verification.failed"]),
        inArray(sql<string>`${schema.auditEvents.metadata}->>'versionId'`, versionIds),
      ),
    );
  for (const row of auditRows) {
    const metadata = fromPostgresLosslessJson(row.metadata, row.metadataCodecVersion) ?? {};
    const versionId = typeof metadata.versionId === "string" ? metadata.versionId : null;
    if (!versionId || !healthByVersion.has(versionId)) {
      continue;
    }
    const passed =
      typeof metadata.passed === "boolean"
        ? metadata.passed
        : row.action === "rig.verification.passed";
    pushCandidate({
      versionId,
      checkHealth: passed ? "passing" : "failing",
      verifiedAt: row.occurredAt.toISOString(),
    });
  }

  for (const versionId of versionIds) {
    healthByVersion.set(versionId, latestRigHealth(candidatesByVersion.get(versionId) ?? []));
  }
  return healthByVersion;
}

// Creates the rig row AND its version 1 (active) in one transaction: a failure
// leaves nothing behind. version-1 content comes from `initialVersion`.
export async function createRig(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    scope?: Rig["scope"];
    subjectId?: string;
    allowOrganization?: boolean;
    name: string;
    description?: string | null;
    createdBy?: string | null;
    initialVersion?: RigVersionContentInput;
  },
): Promise<Rig> {
  assertRigUsesPlatformImage(input.initialVersion);
  if (input.scope !== undefined || input.subjectId !== undefined) {
    return await withRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (scopedDb) => {
        if (input.subjectId) await setSubjectRlsContext(scopedDb, input.subjectId);
        const content = input.initialVersion ?? {};
        const [row] = await rawRows<{ value: Rig }>(
          scopedDb,
          sql`select create_scoped_rig(
            ${input.accountId}::uuid, ${input.workspaceId}::uuid,
            ${input.scope ?? "workspace"}, ${input.name}, ${input.description ?? null},
            ${input.createdBy ?? null}, ${JSON.stringify({
              image: null,
              setupScript: content.setupScript ?? null,
              checks: content.checks ?? [],
              credentialHooks: content.credentialHooks ?? [],
              changelog: content.changelog ?? null,
              createdBy: content.createdBy ?? input.createdBy ?? null,
            })}::jsonb, ${input.allowOrganization === true}
          ) as value`,
        );
        if (!row) throw new Error("Failed to create scoped sandbox environment");
        return row.value;
      },
    );
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [rigRow] = await scopedDb
        .insert(schema.rigs)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          name: input.name,
          description: input.description ?? null,
          createdBy: input.createdBy ?? null,
        })
        .returning();
      if (!rigRow) {
        throw new Error("Failed to create sandbox environment");
      }
      const content = input.initialVersion ?? {};
      const [versionRow] = await scopedDb
        .insert(schema.rigVersions)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          rigId: rigRow.id,
          version: 1,
          image: null,
          setupScript: content.setupScript ?? null,
          checks: content.checks ?? [],
          credentialHooks: content.credentialHooks ?? [],
          changelog: content.changelog ?? null,
          providerImages: {},
          createdBy: content.createdBy ?? input.createdBy ?? null,
          active: true,
        })
        .returning();
      if (!versionRow) {
        throw new Error("Failed to create initial sandbox environment version");
      }
      return mapRig(rigRow, mapRigVersion(versionRow), 1);
    },
  );
}

export type RigAccessContext = {
  accountId: string;
  workspaceId: string;
  subjectId: string;
};

export async function listRigs(db: Database, access: string | RigAccessContext): Promise<Rig[]> {
  if (typeof access !== "string") {
    return await withRlsContext(db, access, async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, access.subjectId);
      const rows = await rawRows<{ value: Rig }>(
        scopedDb,
        sql`select value from list_scoped_rigs(
          ${access.accountId}::uuid, ${access.workspaceId}::uuid, null, null, null
        ) value`,
      );
      return rows.map((row) => row.value);
    });
  }
  const workspaceId = access;
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.rigs)
      .where(eq(schema.rigs.workspaceId, workspaceId))
      .orderBy(asc(schema.rigs.createdAt));
    if (rows.length === 0) {
      return [];
    }
    const activeRows = await scopedDb
      .select()
      .from(schema.rigVersions)
      .where(
        and(eq(schema.rigVersions.workspaceId, workspaceId), eq(schema.rigVersions.active, true)),
      );
    const activeByRig = new Map(activeRows.map((row) => [row.rigId, mapRigVersion(row)]));
    const healthByVersion = await loadRigHealthByActiveVersion(scopedDb, workspaceId, [
      ...activeByRig.values(),
    ]);
    const countRows = await scopedDb
      .select({
        rigId: schema.rigVersions.rigId,
        count: sql<number>`count(*)::int`,
      })
      .from(schema.rigVersions)
      .where(eq(schema.rigVersions.workspaceId, workspaceId))
      .groupBy(schema.rigVersions.rigId);
    const countByRig = new Map(countRows.map((row) => [row.rigId, Number(row.count)]));
    return rows.map((row) => {
      const activeVersion = activeByRig.get(row.id) ?? null;
      return mapRig(
        row,
        activeVersion,
        countByRig.get(row.id) ?? 0,
        activeVersion
          ? (healthByVersion.get(activeVersion.id) ?? unknownRigHealth(activeVersion))
          : null,
      );
    });
  });
}

export async function getRig(
  db: Database,
  access: string | RigAccessContext,
  rigId: string,
): Promise<Rig | null> {
  if (typeof access !== "string") {
    return await withRlsContext(db, access, async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, access.subjectId);
      const [row] = await rawRows<{ value: Rig }>(
        scopedDb,
        sql`select value from list_scoped_rigs(
          ${access.accountId}::uuid, ${access.workspaceId}::uuid,
          ${rigId}::uuid, null, null
        ) value`,
      );
      return row?.value ?? null;
    });
  }
  const workspaceId = access;
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.rigs)
      .where(and(eq(schema.rigs.workspaceId, workspaceId), eq(schema.rigs.id, rigId)))
      .limit(1);
    if (!row) {
      return null;
    }
    const { activeVersion, versionCount } = await loadRigActiveAndCount(
      scopedDb,
      workspaceId,
      rigId,
    );
    const healthByVersion = await loadRigHealthByActiveVersion(
      scopedDb,
      workspaceId,
      activeVersion ? [activeVersion] : [],
    );
    return mapRig(
      row,
      activeVersion,
      versionCount,
      activeVersion
        ? (healthByVersion.get(activeVersion.id) ?? unknownRigHealth(activeVersion))
        : null,
    );
  });
}

export async function getRigByName(
  db: Database,
  access: string | RigAccessContext,
  name: string,
  scope?: Rig["scope"],
): Promise<Rig | null> {
  if (typeof access !== "string") {
    return await withRlsContext(db, access, async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, access.subjectId);
      const [row] = await rawRows<{ value: Rig }>(
        scopedDb,
        sql`select value from list_scoped_rigs(
          ${access.accountId}::uuid, ${access.workspaceId}::uuid,
          null, ${name}, ${scope ?? null}
        ) value`,
      );
      return row?.value ?? null;
    });
  }
  const workspaceId = access;
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.rigs)
      .where(and(eq(schema.rigs.workspaceId, workspaceId), eq(schema.rigs.name, name)))
      .limit(1);
    if (!row) {
      return null;
    }
    const { activeVersion, versionCount } = await loadRigActiveAndCount(
      scopedDb,
      workspaceId,
      row.id,
    );
    const healthByVersion = await loadRigHealthByActiveVersion(
      scopedDb,
      workspaceId,
      activeVersion ? [activeVersion] : [],
    );
    return mapRig(
      row,
      activeVersion,
      versionCount,
      activeVersion
        ? (healthByVersion.get(activeVersion.id) ?? unknownRigHealth(activeVersion))
        : null,
    );
  });
}

// name/description only — never touches versions (content immutability).
export async function updateRig(
  db: Database,
  workspaceId: string,
  rigId: string,
  input: {
    name?: string;
    description?: string | null;
  },
): Promise<Rig> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .update(schema.rigs)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(schema.rigs.workspaceId, workspaceId), eq(schema.rigs.id, rigId)))
      .returning();
    if (!row) {
      throw new Error(`Sandbox Environment not found: ${rigId}`);
    }
    const { activeVersion, versionCount } = await loadRigActiveAndCount(
      scopedDb,
      workspaceId,
      rigId,
    );
    const healthByVersion = await loadRigHealthByActiveVersion(
      scopedDb,
      workspaceId,
      activeVersion ? [activeVersion] : [],
    );
    return mapRig(
      row,
      activeVersion,
      versionCount,
      activeVersion
        ? (healthByVersion.get(activeVersion.id) ?? unknownRigHealth(activeVersion))
        : null,
    );
  });
}

export async function deleteRig(
  db: Database,
  workspaceId: string,
  rigId: string,
): Promise<boolean> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .delete(schema.rigs)
      .where(and(eq(schema.rigs.workspaceId, workspaceId), eq(schema.rigs.id, rigId)))
      .returning({ id: schema.rigs.id });
    return rows.length > 0;
  });
}

export async function deleteRigIfNoActiveSessions(
  db: Database,
  workspaceId: string,
  rigId: string,
): Promise<{ deleted: boolean; activeSessionCount: number }> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [rig] = await scopedDb
      .select({ id: schema.rigs.id })
      .from(schema.rigs)
      .where(and(eq(schema.rigs.workspaceId, workspaceId), eq(schema.rigs.id, rigId)))
      .for("update")
      .limit(1);
    if (!rig) {
      return { deleted: false, activeSessionCount: 0 };
    }
    const [{ count } = { count: 0 }] = await scopedDb
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, workspaceId),
          eq(schema.sessions.rigId, rigId),
          sql`${schema.sessions.status} not in ('failed', 'cancelled')`,
        ),
      );
    const activeSessionCount = Number(count);
    if (activeSessionCount > 0) {
      return { deleted: false, activeSessionCount };
    }
    const rows = await scopedDb
      .delete(schema.rigs)
      .where(and(eq(schema.rigs.workspaceId, workspaceId), eq(schema.rigs.id, rigId)))
      .returning({ id: schema.rigs.id });
    return { deleted: rows.length > 0, activeSessionCount };
  });
}

export async function updateScopedRig(
  db: Database,
  access: RigAccessContext,
  rigId: string,
  input: {
    name?: string;
    description?: string | null;
    allowOrganization?: boolean;
  },
): Promise<Rig> {
  return await withRlsContext(db, access, async (scopedDb) => {
    await setSubjectRlsContext(scopedDb, access.subjectId);
    const [row] = await rawRows<{ value: Rig | null }>(
      scopedDb,
      sql`select mutate_scoped_rig(
        ${access.accountId}::uuid, ${access.workspaceId}::uuid, ${rigId}::uuid,
        'update', ${input.name ?? null}, ${input.name !== undefined},
        ${input.description ?? null}, ${input.description !== undefined},
        ${input.allowOrganization === true}
      ) as value`,
    );
    if (!row?.value) throw new Error(`Sandbox Environment not found: ${rigId}`);
    return row.value;
  });
}

export async function revokeScopedRig(
  db: Database,
  access: RigAccessContext,
  rigId: string,
  options: { allowOrganization?: boolean } = {},
): Promise<void> {
  await withRlsContext(db, access, async (scopedDb) => {
    await setSubjectRlsContext(scopedDb, access.subjectId);
    await scopedDb.execute(sql`select mutate_scoped_rig(
      ${access.accountId}::uuid, ${access.workspaceId}::uuid, ${rigId}::uuid,
      'revoke', null, false, null, false, ${options.allowOrganization === true}
    )`);
  });
}

/** Input for changing where an organization machine or rig works. The caller
 * has checked that the subject is an organization owner or admin. */
export type OrganizationComputeReachInput = {
  accountId: string;
  /** The workspace the machine was connected from or the rig was made in. */
  homeWorkspaceId: string;
  allowedWorkspaceIds: string[] | null;
  allowPersonalWorkspaces: boolean;
  /** Every workspace the product manages (1512); omitted keeps the current setting. */
  allowManagedWorkspaces?: boolean | undefined;
  subjectId: string;
};

export type OrganizationComputeReachUpdate =
  | { status: "updated"; reach: OrganizationComputeReach }
  | { status: "not_found" }
  | { status: "unknown_workspaces"; workspaceIds: string[] };

/** The listed ids, without duplicates or the home workspace (which always has
 * it), checked against the organization's shared workspaces. */
export async function normalizeOrganizationComputeReach(
  db: Database,
  input: OrganizationComputeReachInput,
): Promise<
  { ok: true; allowedWorkspaceIds: string[] | null } | { ok: false; workspaceIds: string[] }
> {
  if (input.allowedWorkspaceIds === null) return { ok: true, allowedWorkspaceIds: null };
  const listed = [...new Set(input.allowedWorkspaceIds)].filter(
    (workspaceId) => workspaceId !== input.homeWorkspaceId,
  );
  if (listed.length === 0) return { ok: true, allowedWorkspaceIds: [] };
  const shared = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: null },
    async (scopedDb) =>
      await rawRows<{ workspace_id: string }>(
        scopedDb,
        sql`select workspace_id from list_organization_workspace_ids(${input.accountId}::uuid)`,
      ),
  );
  const sharedIds = new Set(shared.map((row) => row.workspace_id));
  const unknown = listed.filter((workspaceId) => !sharedIds.has(workspaceId));
  if (unknown.length > 0) return { ok: false, workspaceIds: unknown };
  return { ok: true, allowedWorkspaceIds: listed.sort() };
}

/** Change where an organization rig works. Its home workspace always has it;
 * chats and schedules in a workspace it no longer works in fail at their next
 * attempt instead of using it. */
export async function updateOrganizationRigReach(
  db: Database,
  rigId: string,
  input: OrganizationComputeReachInput,
): Promise<OrganizationComputeReachUpdate> {
  const normalized = await normalizeOrganizationComputeReach(db, input);
  if (!normalized.ok)
    return { status: "unknown_workspaces", workspaceIds: normalized.workspaceIds };
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.homeWorkspaceId },
    async (scopedDb) => {
      const where = and(
        eq(schema.rigs.accountId, input.accountId),
        eq(schema.rigs.workspaceId, input.homeWorkspaceId),
        eq(schema.rigs.id, rigId),
        eq(schema.rigs.authorityScope, "organization"),
        eq(schema.rigs.status, "active"),
      );
      const [before] = await scopedDb
        .select({
          allowedWorkspaceIds: schema.rigs.allowedWorkspaceIds,
          allowPersonalWorkspaces: schema.rigs.allowPersonalWorkspaces,
          allowManagedWorkspaces: schema.rigs.allowManagedWorkspaces,
        })
        .from(schema.rigs)
        .where(where)
        .for("update")
        .limit(1);
      if (!before) return { status: "not_found" };
      const [row] = await scopedDb
        .update(schema.rigs)
        .set({
          allowedWorkspaceIds: normalized.allowedWorkspaceIds,
          allowPersonalWorkspaces: input.allowPersonalWorkspaces,
          ...(input.allowManagedWorkspaces !== undefined
            ? { allowManagedWorkspaces: input.allowManagedWorkspaces }
            : {}),
          updatedAt: new Date(),
        })
        .where(where)
        .returning();
      if (!row) return { status: "not_found" };
      await scopedDb.insert(schema.auditEvents).values({
        accountId: input.accountId,
        workspaceId: input.homeWorkspaceId,
        subjectId: input.subjectId,
        action: "rig.reach.changed",
        targetType: "rig",
        targetId: rigId,
        metadata: {
          from: before,
          to: {
            allowedWorkspaceIds: row.allowedWorkspaceIds,
            allowPersonalWorkspaces: row.allowPersonalWorkspaces,
            allowManagedWorkspaces: row.allowManagedWorkspaces,
          },
        },
      });
      return {
        status: "updated",
        reach: {
          homeWorkspaceId: row.workspaceId,
          allowedWorkspaceIds: row.allowedWorkspaceIds ?? null,
          allowPersonalWorkspaces: row.allowPersonalWorkspaces,
          allowManagedWorkspaces: row.allowManagedWorkspaces,
        },
      };
    },
  );
}

/** An organization machine or rig, wherever it works: its name and reach only. */
export type OrganizationComputeSummaryRow = {
  id: string;
  name: string;
  /** Machines: the machine's sandbox, which their pages open by. */
  sandboxId?: string | null;
  reach: OrganizationComputeReach;
};

/**
 * Every active organization machine or rig in the account, wherever it works
 * (migration 1224), for the people who decide where they work; the caller
 * checks organization administration (the owner or an admin) and refuses
 * agent runs.
 */
export async function listOrganizationCompute(
  db: Database,
  access: RigAccessContext,
  kind: "machine" | "rig",
): Promise<OrganizationComputeSummaryRow[]> {
  return await withRlsContext(db, access, async (scopedDb) => {
    await setSubjectRlsContext(scopedDb, access.subjectId);
    const rows = await rawRows<{
      value: {
        id: string;
        name?: string;
        sandboxId?: string | null;
        sandboxName?: string | null;
        os?: string | null;
        reach: OrganizationComputeReach;
      };
    }>(
      scopedDb,
      sql`select value from opengeni_private.list_organization_compute_v1(
        ${access.accountId}::uuid, ${access.workspaceId}::uuid, ${kind}
      ) value`,
    );
    return rows.map(({ value }) =>
      kind === "machine"
        ? {
            id: value.id,
            // As the machine list names it.
            name: value.sandboxName ?? `${value.os} machine`,
            sandboxId: value.sandboxId ?? null,
            reach: value.reach,
          }
        : { id: value.id, name: value.name ?? "", reach: value.reach },
    );
  });
}

export async function countRigs(
  db: Database,
  access: string | RigAccessContext,
  scope: Rig["scope"] = "workspace",
): Promise<number> {
  if (typeof access !== "string") {
    return await withRlsContext(db, access, async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, access.subjectId);
      const [row] = await rawRows<{ count: number }>(
        scopedDb,
        sql`select count_scoped_rigs(
          ${access.accountId}::uuid, ${access.workspaceId}::uuid, ${scope}
        ) as count`,
      );
      return Number(row?.count ?? 0);
    });
  }
  const workspaceId = access;
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [{ count } = { count: 0 }] = await scopedDb
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.rigs)
      .where(eq(schema.rigs.workspaceId, workspaceId));
    return Number(count);
  });
}

export async function countSessionsUsingRig(
  db: Database,
  workspaceId: string,
  rigId: string,
): Promise<number> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [{ count } = { count: 0 }] = await scopedDb
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.rigId, rigId)));
    return Number(count);
  });
}

// M3 default-rig fallback: the workspace's default rig id (workspaces.default_rig_id),
// read WITHOUT surfacing it through the Workspace contract (a workspace-settings
// UI concern deferred to M5). A create with no explicit rigId falls back to this.
// Not RLS-scoped for the same reason getWorkspace is not: the workspace row is
// addressed by its primary key and the caller already holds the workspace grant.
export async function getWorkspaceDefaultRigId(
  db: Database,
  workspaceId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ defaultRigId: schema.workspaces.defaultRigId })
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, workspaceId))
    .limit(1);
  return row?.defaultRigId ?? null;
}
