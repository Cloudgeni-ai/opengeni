import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";

/**
 * Read-only organization tenancy inventory (0285): content-free counts of
 * every legacy-attribution population the backfill/parity program gates on.
 * Integers only - no identities, names, keys, or values.
 */
export async function inventoryOrganizationTenancy(
  db: Database,
  input: { organizationId: string },
): Promise<Record<string, unknown>> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select inventory_organization_tenancy(${input.organizationId}) as result`,
      );
      return (row?.result ?? {}) as Record<string, unknown>;
    },
  );
}

/**
 * How much independent evidence a parity gate carries.
 *
 * - `constraint` / `trigger`: the property is already enforced by the physical
 *   schema, so the gate is a shadow verification that the enforcement is still
 *   present and validated - it cannot be the first line of defence.
 * - `runtime`: nothing in the schema prevents the violation. These are the
 *   gates that carry real evidence about a cutover.
 */
export type TenancyParityGateBasis = "constraint" | "trigger" | "runtime";

export interface TenancyParityGateDefinition {
  readonly id: string;
  readonly title: string;
  readonly basis: TenancyParityGateBasis;
  /** What a violation means, and why it must never resolve to user authority. */
  readonly rule: string;
}

export interface TenancyParityGateResult extends TenancyParityGateDefinition {
  readonly status: "pass" | "fail";
  readonly violations: number;
  /** Bounded row identifiers only - never subjects, names, keys, or values. */
  readonly evidence: readonly string[];
  readonly evidenceTruncated: boolean;
}

export interface TenancyParityLaneDefinition {
  readonly id: string;
  readonly title: string;
  /**
   * `drainable`: a backfill can take it to zero.
   * `observation`: immutable history, reported over a bounded recent window so
   * that "the lane stopped being exercised" is still a reachable zero.
   */
  readonly kind: "drainable" | "observation";
  /** The workstream that owns draining this lane, when it is not this one. */
  readonly owner?: string;
}

export interface TenancyParityLaneResult extends TenancyParityLaneDefinition {
  readonly count: number;
  readonly drained: boolean;
}

export interface TenancyParityUnverifiable {
  readonly id: string;
  readonly title: string;
  /** Why no honest number exists for this property today. */
  readonly reason: string;
}

export interface TenancyParityReport {
  readonly schemaVersion: 1;
  readonly organizationId: string;
  readonly generatedAt: string;
  readonly evidenceLimit: number;
  readonly observationWindowDays: number;
  /** `fail` when any invariant gate has at least one violation. */
  readonly status: "pass" | "fail";
  /** Every gate passes AND every compatibility lane is drained. */
  readonly cutoverReady: boolean;
  readonly summary: {
    readonly gates: number;
    readonly gatesFailed: number;
    readonly violations: number;
    readonly lanes: number;
    readonly lanesUndrained: number;
    readonly unverifiable: number;
  };
  readonly gates: readonly TenancyParityGateResult[];
  readonly lanes: readonly TenancyParityLaneResult[];
  readonly unverifiable: readonly TenancyParityUnverifiable[];
}

/**
 * Ordered catalog of the organization-tenancy parity gates (phase E). Every id
 * matches a key emitted by `check_organization_tenancy_parity` (migration
 * 0298); a gate present here but absent from the seam is reported as a
 * structural mismatch rather than silently passing.
 */
export const TENANCY_PARITY_GATES: readonly TenancyParityGateDefinition[] = [
  {
    id: "membership_personal_workspace_pointer",
    title: "Every active organization membership identifies a personal workspace",
    basis: "constraint",
    rule: "organization_memberships_active_personal_workspace_check (0218).",
  },
  {
    id: "membership_personal_workspace_exclusive",
    title: "A personal workspace identifies at most one organization membership",
    basis: "constraint",
    rule: "organization_memberships_personal_workspace_idx (0218) partial unique index.",
  },
  {
    id: "membership_personal_workspace_same_organization",
    title: "A personal workspace belongs to the membership's organization",
    basis: "constraint",
    rule: "organization_memberships_personal_workspace_account_fk (0218) composite FK.",
  },
  {
    id: "personal_workspace_has_no_membership_row",
    title: "A managed personal workspace's only workspace_memberships row is its active owner's",
    basis: "runtime",
    rule:
      "Migration 1231 keeps exactly one row there: the active owner's, role member with " +
      "personal_workspace_owner_permissions(). Any other row (another subject's, an " +
      "administering one, or one whose owner is no longer active) is exactly how " +
      "membership CRUD and the subject-membership fallback would widen it into shared access.",
  },
  {
    id: "authority_resource_single_owner",
    title: "One owning membership per user resource",
    basis: "runtime",
    rule:
      "The physical unique index is per (account, membership, kind, resource), so two " +
      "different memberships can still claim one resource. The ambiguity is reported; " +
      "it must never be resolved toward either claimant's user authority.",
  },
  {
    id: "grant_delegation_fence_complete",
    title: "Zero partial delegations",
    basis: "constraint",
    rule: "organization_user_resource_grants_session_fence_check (0218).",
  },
  {
    id: "grant_owner_membership_active",
    title: "An active grant's owning organization membership is active",
    basis: "runtime",
    rule:
      "Suspension revokes personal-resource grants and offboarding runs the same " +
      "teardown. A live delegation owned by a suspended or revoked human is a fallback " +
      "to user authority.",
  },
  {
    id: "grant_authority_live",
    title: "An active grant's user-resource authority is not revoked",
    basis: "runtime",
    rule: "Revocation is immediate; an active grant over a revoked authority outlives it.",
  },
  {
    id: "grant_session_fence_not_ahead",
    title: "A session-fenced grant's epoch is never ahead of its session",
    basis: "runtime",
    rule:
      "Authority epochs are monotonic and the fence is copied from the session at " +
      "issuance, so a higher grant epoch would survive the advance meant to revoke it.",
  },
  {
    id: "session_owner_provenance_paired",
    title: "Session owner provenance is complete and paired",
    basis: "trigger",
    rule:
      "guard_session_authority_write (0225) raises 23514 on a half-set owner pair or a " +
      "user_private session with no owner.",
  },
  {
    id: "session_owner_subject_matches_membership",
    title: "A session's denormalized owner subject names its owning membership",
    basis: "runtime",
    rule: "The pair is written together but nothing keeps it consistent afterwards.",
  },
  {
    id: "session_owner_membership_same_organization",
    title: "A session's owning membership exists in the session's organization",
    basis: "constraint",
    rule: "sessions_owner_membership_fk (0218) composite FK.",
  },
  {
    id: "login_binding_dispute_propagated",
    title: "A disputed login binding disputed its canonical identity",
    basis: "runtime",
    rule:
      "The (provider, provider_account) unique index makes a duplicate binding " +
      "impossible, so a provider-account collision is recorded by disputing the " +
      "existing binding AND both identities. A disputed binding whose identity is still " +
      "usable is a collision that never fenced its identity.",
  },
  {
    id: "identity_active_binding_owned",
    title: "A canonical identity's active login binding is its own",
    basis: "runtime",
    rule: "canonical_human_identities_active_binding_fk proves existence, never ownership.",
  },
  {
    id: "user_scoped_resource_live_anchor",
    title: "Shadow scope comparison: every user-scope claim has a live anchor",
    basis: "runtime",
    rule:
      "Legacy effective scope is workspace for every resource. A connection, variable " +
      "set, rig, Connected Machine, or Document whose proposed effective scope is user " +
      "must have an active authority owned by an active membership. Without one there " +
      "is no reachable user resolution: it must fall back to workspace or deny.",
  },
];

/**
 * Compatibility lanes. These are legacy populations, NOT invariant violations:
 * a non-zero lane blocks a cutover but is not schema corruption.
 */
export const TENANCY_PARITY_LANES: readonly TenancyParityLaneDefinition[] = [
  {
    // Migration 0340 bounds this lane with a deterministic subject + active
    // same-organization membership repair. Activation then fences new minting
    // and hides any unresolved legacy row from runtime reads.
    id: "connectionsLegacyUser",
    title:
      "Connections on the legacy_user authority lane (drainable after the membership backfill)",
    kind: "drainable",
    owner: "organization-membership backfill",
  },
  {
    id: "workspaceWriterAdmissionsLegacyUnattributedInWindow",
    title:
      "Workspace writer admissions with legacy_unattributed authority in the observation window",
    kind: "observation",
  },
  {
    id: "workspaceWriterProcessesLegacyUnattributedInWindow",
    title:
      "Retained workspace processes with legacy_unattributed authority in the observation window",
    kind: "observation",
  },
  {
    id: "documentsLegacyPersonalNullAuthority",
    title: "Legacy personal Documents with no common authority",
    kind: "drainable",
    owner: "document authority migration",
  },
  {
    id: "codexCredentialsUnattributedConnector",
    title: "Codex subscription credentials with no recorded connecting human",
    kind: "drainable",
    owner: "Codex connector ownership repair",
  },
  {
    id: "workspaceMemberSubjectsWithoutMembershipAnchor",
    title: "Humans with workspace access but no organization-membership anchor",
    kind: "drainable",
  },
  {
    id: "sessionsAttributableButUnattributed",
    title: "Ownerless sessions whose creator today's write fence would attribute",
    kind: "drainable",
  },
  {
    id: "connectionUseLegacyResolutionsInWindow",
    title: "Legacy/pre-snapshot connection resolutions inside the observation window",
    kind: "observation",
  },
];

/**
 * Properties phase E names that have no honest measurement today. They are
 * reported explicitly instead of being emitted as a counter that can never
 * reach zero.
 */
export const TENANCY_PARITY_UNVERIFIABLE: readonly TenancyParityUnverifiable[] = [
  {
    id: "variableSetsLegacyClassification",
    title: "Variable Sets awaiting explicit authority classification",
    reason:
      "workspace_variable_sets.authority_scope defaults to 'workspace' and " +
      "workspace_variable_sets_authority_shape_check REQUIRES authority_id IS NULL for " +
      "organization/workspace scope. A never-classified legacy row and a deliberately " +
      "workspace-owned row are therefore byte-identical: no discriminator exists. Any " +
      "'unclassified' counter here is structurally total minus user-scoped and can " +
      "never drain to zero.",
  },
  {
    id: "rigsLegacyClassification",
    title: "Rigs awaiting explicit authority classification",
    reason:
      "Same shape as Variable Sets (rigs_authority_shape_check, 0262): a legacy row and " +
      "a deliberate workspace row are indistinguishable.",
  },
  {
    id: "machinesLegacyClassification",
    title: "Connected Machines awaiting explicit authority classification",
    reason:
      "Same shape as Variable Sets (enrollments_authority_shape_check, 0262): a legacy " +
      "row and a deliberate workspace row are indistinguishable.",
  },
  {
    id: "sessionsDefaultVisibility",
    title: "Sessions still on the default visibility",
    reason:
      "'workspace_shared' is the permanent correct visibility for a shared session, not " +
      "a legacy marker. Counting it would count the intended steady state forever.",
  },
  {
    id: "sessionsOwnerless",
    title: "Sessions with no owning organization membership",
    reason:
      "A null owner is legitimate forever for API-key, delegated, and service-created " +
      "sessions, and for creators with no active organization membership - " +
      "guard_session_authority_write (0225, repaired by 0302) attributes only " +
      "subject-created sessions whose creator holds an active organization membership " +
      "AND stated authority over that workspace: a workspace_memberships row, or the " +
      "membership's own personal_workspace_id pointer. Only that attributable subset " +
      "is drainable; migration 0340 measures both stated-authority forms in the " +
      "'sessionsAttributableButUnattributed' lane.",
  },
];

interface RawTenancyParityGate {
  violations?: number;
  evidence?: unknown;
  truncated?: boolean;
}

/**
 * Compose the operator-facing parity report from the raw seam output. Pure and
 * total: an id the seam did not emit is reported as a failing gate with an
 * explicit structural-mismatch violation rather than silently passing.
 */
export function composeTenancyParityReport(
  raw: Record<string, unknown>,
  options?: { generatedAt?: string },
): TenancyParityReport {
  const rawGates = (raw.gates ?? {}) as Record<string, RawTenancyParityGate | undefined>;
  const rawLanes = (raw.lanes ?? {}) as Record<string, number | undefined>;
  const gates: TenancyParityGateResult[] = TENANCY_PARITY_GATES.map((definition) => {
    const observed = rawGates[definition.id];
    if (!observed || typeof observed.violations !== "number") {
      return {
        ...definition,
        status: "fail" as const,
        violations: Number.NaN,
        evidence: [],
        evidenceTruncated: false,
      };
    }
    const evidence = Array.isArray(observed.evidence)
      ? observed.evidence.filter((entry): entry is string => typeof entry === "string")
      : [];
    return {
      ...definition,
      status: observed.violations === 0 ? ("pass" as const) : ("fail" as const),
      violations: observed.violations,
      evidence,
      evidenceTruncated: observed.truncated === true,
    };
  });
  const lanes: TenancyParityLaneResult[] = TENANCY_PARITY_LANES.map((definition) => {
    const count = rawLanes[definition.id];
    const resolved = typeof count === "number" ? count : Number.NaN;
    return { ...definition, count: resolved, drained: resolved === 0 };
  });
  const gatesFailed = gates.filter((gate) => gate.status === "fail").length;
  const lanesUndrained = lanes.filter((lane) => !lane.drained).length;
  const violations = gates.reduce(
    (total, gate) => total + (Number.isFinite(gate.violations) ? gate.violations : 0),
    0,
  );
  return {
    schemaVersion: 1,
    organizationId: String(raw.organizationId ?? ""),
    generatedAt: options?.generatedAt ?? new Date().toISOString(),
    evidenceLimit: typeof raw.evidenceLimit === "number" ? raw.evidenceLimit : 0,
    observationWindowDays:
      typeof raw.observationWindowDays === "number" ? raw.observationWindowDays : 0,
    status: gatesFailed === 0 ? "pass" : "fail",
    cutoverReady: gatesFailed === 0 && lanesUndrained === 0,
    summary: {
      gates: gates.length,
      gatesFailed,
      violations,
      lanes: lanes.length,
      lanesUndrained,
      unverifiable: TENANCY_PARITY_UNVERIFIABLE.length,
    },
    gates,
    lanes,
    unverifiable: TENANCY_PARITY_UNVERIFIABLE,
  };
}

/**
 * Read-only organization tenancy parity check (0298, phase E). Verifies the
 * structural tenancy invariants, reports the compatibility lanes, and names the
 * properties that are currently unverifiable. It never writes, repairs, or
 * widens anything, and no reported mismatch is resolved toward user authority.
 */
export async function checkOrganizationTenancyParity(
  db: Database,
  input: {
    organizationId: string;
    evidenceLimit?: number;
    observationWindowDays?: number;
    generatedAt?: string;
  },
): Promise<TenancyParityReport> {
  const raw = await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select check_organization_tenancy_parity(
          ${input.organizationId},
          ${input.evidenceLimit ?? 10},
          ${input.observationWindowDays ?? 30}
        ) as result`,
      );
      return (row?.result ?? {}) as Record<string, unknown>;
    },
  );
  return composeTenancyParityReport(
    raw,
    input.generatedAt === undefined ? undefined : { generatedAt: input.generatedAt },
  );
}

/**
 * Organization-tenancy phase D classification assertion (0291) for Variable Sets, Rigs, and
 * Connected Machines. Read-only over every resource table: it proves each row
 * already carries an explicit terminal authority classification and never
 * rewrites one. Supplying `runKey` additionally records the verdicts durably
 * through the 0286 tenancy backfill ledger (one receipt per family plus one
 * append-only unresolved row per resource that could not be proven); the
 * result reports `ledgerAvailable` so a run that could not record its
 * obligations is visible rather than silent. A run key may be used once - the
 * ledger refuses to re-open a settled receipt.
 */
export async function verifyOrganizationResourceClassification(
  db: Database,
  input: { organizationId: string; runKey?: string | null },
): Promise<Record<string, unknown>> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select verify_organization_resource_classification(
          ${input.organizationId}, ${input.runKey ?? null}::text
        ) as result`,
      );
      return (row?.result ?? {}) as Record<string, unknown>;
    },
  );
}
