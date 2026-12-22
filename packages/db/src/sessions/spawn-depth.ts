import {
  type SessionRemovedRepository,
  parseSessionRemovedRepositories,
} from "@opengeni/contracts";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceRls } from "../database";
import { SessionControlConflictError } from "../session-control/errors";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { admitRequestedRepositories } from "../session-resource-removal";
import type { NestedAgentDepthPolicySource, SessionCreateInput } from "./creation-input";

export type SessionDepthPolicy = {
  rootSessionId: string;
  nestedAgentDepth: number;
  maxNestedAgentDepthOverride: number | null;
  effectiveMaxNestedAgentDepth: number;
  nestedAgentDepthPolicySource: NestedAgentDepthPolicySource;
  nestedAgentDepthPolicySessionId: string | null;
};

export type SessionSpawnDenialCode =
  | "nested_agent_depth_exceeded"
  | "nested_agent_depth_override_forbidden";

export type SessionSpawnDenial = {
  id: string;
  accountId: string;
  workspaceId: string;
  parentSessionId: string | null;
  rootSessionId: string | null;
  currentDepth: number;
  attemptedDepth: number;
  effectiveMaxNestedAgentDepth: number;
  requestedMaxNestedAgentDepthOverride: number | null;
  policySource: NestedAgentDepthPolicySource;
  policySessionId: string | null;
  subjectId: string | null;
  code: SessionSpawnDenialCode;
  idempotencyKey: string | null;
  createdAt: string;
};

export type NestedAgentDepthDeploymentPolicy = {
  maxNestedAgentDepth: number;
  policySource: "deployment" | "default";
};

type DeploymentDepthPolicy = NestedAgentDepthDeploymentPolicy;

/** Read the persisted deployment fallback; process configuration is not policy authority. */
export async function getNestedAgentDepthDeploymentPolicy(
  db: Database,
): Promise<NestedAgentDepthDeploymentPolicy> {
  const [row] = await db
    .select({
      maxNestedAgentDepth: schema.nestedAgentDepthConfiguration.maxNestedAgentDepth,
      policySource: schema.nestedAgentDepthConfiguration.policySource,
    })
    .from(schema.nestedAgentDepthConfiguration)
    .where(eq(schema.nestedAgentDepthConfiguration.singleton, true))
    .limit(1);
  if (!row) throw new Error("Nested-agent deployment policy is not configured");
  return {
    maxNestedAgentDepth: row.maxNestedAgentDepth,
    policySource: row.policySource,
  };
}

type SessionDepthDecision =
  | ({ denied: false } & SessionDepthPolicy)
  | {
      denied: true;
      id: string;
      parentSessionId: string | null;
      rootSessionId: string | null;
      currentParentDepth: number;
      attemptedDepth: number;
      effectiveMaxNestedAgentDepth: number;
      requestedOverride: number | null;
      nestedAgentDepthPolicySource: NestedAgentDepthPolicySource;
      nestedAgentDepthPolicySessionId: string | null;
      code: SessionSpawnDenialCode;
    };

function nonNegativeIntegerOrNull(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 2_147_483_647
    ? value
    : null;
}

function requireDepthInput(value: number | null | undefined, name: string): number | null {
  if (value === null || value === undefined) return null;
  const normalized = nonNegativeIntegerOrNull(value);
  if (normalized === null) {
    throw new Error(`${name} must be a non-negative 32-bit integer`);
  }
  return normalized;
}

function workspaceDepthPolicy(
  workspace: typeof schema.workspaces.$inferSelect,
  deploymentPolicy: DeploymentDepthPolicy,
): Pick<
  SessionDepthPolicy,
  | "effectiveMaxNestedAgentDepth"
  | "nestedAgentDepthPolicySource"
  | "nestedAgentDepthPolicySessionId"
> {
  const workspaceValue = nonNegativeIntegerOrNull(workspace.settings?.maxNestedAgentDepth);
  if (workspaceValue !== null) {
    return {
      effectiveMaxNestedAgentDepth: workspaceValue,
      nestedAgentDepthPolicySource: "workspace",
      nestedAgentDepthPolicySessionId: null,
    };
  }
  return {
    effectiveMaxNestedAgentDepth: deploymentPolicy.maxNestedAgentDepth,
    nestedAgentDepthPolicySource: deploymentPolicy.policySource,
    nestedAgentDepthPolicySessionId: null,
  };
}

export async function lockWorkspaceForSessionCreate(
  tx: Database,
  workspaceId: string,
  accountId: string,
): Promise<{
  workspace: typeof schema.workspaces.$inferSelect;
  deploymentPolicy: DeploymentDepthPolicy;
}> {
  await lockWorkspaceInferenceControl(tx, workspaceId, "share");
  const [workspace] = await tx
    .select()
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, workspaceId))
    .limit(1);
  if (!workspace) {
    throw new Error(`Workspace not found: ${workspaceId}`);
  }
  if (workspace.accountId !== accountId) {
    throw new Error(`Workspace ${workspaceId} does not belong to account ${accountId}`);
  }
  // PostgreSQL requires UPDATE privilege for SELECT ... FOR SHARE. The app role
  // deliberately cannot mutate this singleton, so use the target-schema-local
  // SECURITY DEFINER lock/read capability; its row lock remains held by this
  // outer transaction.
  const [deploymentPolicy] = await tx.execute<DeploymentDepthPolicy>(sql`
    select
      max_nested_agent_depth as "maxNestedAgentDepth",
      policy_source as "policySource"
    from lock_nested_agent_depth_configuration()
  `);
  if (!deploymentPolicy) {
    throw new Error("Nested-agent deployment policy is not configured");
  }
  return { workspace, deploymentPolicy };
}

function mapSessionSpawnDenial(
  row: typeof schema.sessionSpawnDenials.$inferSelect,
): SessionSpawnDenial {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    parentSessionId: row.parentSessionId ?? null,
    rootSessionId: row.rootSessionId ?? null,
    currentDepth: row.currentDepth,
    attemptedDepth: row.attemptedDepth,
    effectiveMaxNestedAgentDepth: row.effectiveMaxNestedAgentDepth,
    requestedMaxNestedAgentDepthOverride: row.requestedMaxNestedAgentDepthOverride ?? null,
    policySource: row.policySource as NestedAgentDepthPolicySource,
    policySessionId: row.policySessionId ?? null,
    subjectId: row.subjectId ?? null,
    code: row.code as SessionSpawnDenialCode,
    idempotencyKey: row.idempotencyKey ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * A child inherits its parent's repository removal records, read from the
 * parent row the depth decision already holds FOR SHARE: a removal either
 * commits first and is seen here, or waits for this create and then narrows
 * the new child too. An agent cannot give a child a removed repository; a
 * person (or API caller) creating the child with one attaches it again there.
 */
export async function childSessionRemovedRepositories(
  tx: Database,
  input: SessionCreateInput,
  parentSessionId: string,
): Promise<SessionRemovedRepository[]> {
  const [parent] = await tx
    .select({ removedRepositories: schema.sessions.removedRepositories })
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.id, parentSessionId),
      ),
    )
    .for("share")
    .limit(1);
  return admitRequestedRepositories({
    removedRepositories: parseSessionRemovedRepositories(parent?.removedRepositories),
    requested: input.resources,
    requester: input.createdByActor ? "agent" : "person",
  }).removedRepositories;
}

export async function parentSessionCodeSearchEnabled(
  tx: Database,
  workspaceId: string,
  parentSessionId: string,
): Promise<boolean> {
  const [parent] = await tx
    .select({ codeSearchEnabled: schema.sessions.codeSearchEnabled })
    .from(schema.sessions)
    .where(
      and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, parentSessionId)),
    )
    .limit(1);
  return parent?.codeSearchEnabled === true;
}

export async function resolveSessionDepthDecision(
  tx: Database,
  input: SessionCreateInput,
  id: string,
  workspace: typeof schema.workspaces.$inferSelect,
  deploymentPolicy: DeploymentDepthPolicy,
): Promise<SessionDepthDecision> {
  const parentSessionId = input.parentSessionId ?? null;
  const requestedOverride = requireDepthInput(
    input.maxNestedAgentDepthOverride,
    "maxNestedAgentDepthOverride",
  );
  const explicitOverride = requestedOverride !== null;
  if (input.frozenNestedAgentDepthPolicy) {
    if (parentSessionId !== null) {
      throw new Error("Frozen root session depth policy cannot create a child session");
    }
    const effectiveMaxNestedAgentDepth = requireDepthInput(
      input.frozenNestedAgentDepthPolicy.effectiveMaxNestedAgentDepth,
      "frozenNestedAgentDepthPolicy.effectiveMaxNestedAgentDepth",
    );
    if (effectiveMaxNestedAgentDepth === null) {
      throw new Error("Frozen root session depth policy has no effective maximum");
    }
    return {
      denied: false,
      rootSessionId: id,
      nestedAgentDepth: 0,
      maxNestedAgentDepthOverride: requestedOverride,
      effectiveMaxNestedAgentDepth,
      nestedAgentDepthPolicySource: input.frozenNestedAgentDepthPolicy.nestedAgentDepthPolicySource,
      nestedAgentDepthPolicySessionId:
        input.frozenNestedAgentDepthPolicy.nestedAgentDepthPolicySource === "session" ? id : null,
    };
  }
  let parent: typeof schema.sessions.$inferSelect | undefined;
  if (parentSessionId) {
    [parent] = await tx
      .select()
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, parentSessionId),
        ),
      )
      .for("share")
      .limit(1);
    if (!parent) {
      throw new Error(`Parent session not found: ${parentSessionId}`);
    }
    if (parent.status === "cancelled") {
      throw new SessionControlConflictError("Cancelled session subtree cannot create children");
    }
  }

  const currentParentDepth = parent?.nestedAgentDepth ?? 0;
  const attemptedDepth = parent ? currentParentDepth + 1 : 0;
  const rootSessionId = parent?.rootSessionId ?? null;
  const inheritedPolicy =
    parent?.nestedAgentDepthPolicySource === "session"
      ? {
          effectiveMaxNestedAgentDepth: parent.effectiveMaxNestedAgentDepth,
          nestedAgentDepthPolicySource:
            parent.nestedAgentDepthPolicySource as NestedAgentDepthPolicySource,
          nestedAgentDepthPolicySessionId: parent.nestedAgentDepthPolicySessionId ?? null,
        }
      : workspaceDepthPolicy(workspace, deploymentPolicy);

  if (
    explicitOverride &&
    requestedOverride > inheritedPolicy.effectiveMaxNestedAgentDepth &&
    input.allowNestedAgentDepthIncrease !== true
  ) {
    return {
      denied: true,
      id,
      parentSessionId,
      rootSessionId,
      currentParentDepth,
      attemptedDepth,
      effectiveMaxNestedAgentDepth: inheritedPolicy.effectiveMaxNestedAgentDepth,
      requestedOverride,
      nestedAgentDepthPolicySource: inheritedPolicy.nestedAgentDepthPolicySource,
      nestedAgentDepthPolicySessionId: inheritedPolicy.nestedAgentDepthPolicySessionId,
      code: "nested_agent_depth_override_forbidden",
    };
  }

  const selected = explicitOverride
    ? {
        effectiveMaxNestedAgentDepth: requestedOverride,
        nestedAgentDepthPolicySource: "session" as const,
        nestedAgentDepthPolicySessionId: id,
      }
    : inheritedPolicy;
  if (attemptedDepth > selected.effectiveMaxNestedAgentDepth) {
    return {
      denied: true,
      id,
      parentSessionId,
      rootSessionId,
      currentParentDepth,
      attemptedDepth,
      effectiveMaxNestedAgentDepth: selected.effectiveMaxNestedAgentDepth,
      requestedOverride,
      nestedAgentDepthPolicySource: selected.nestedAgentDepthPolicySource,
      nestedAgentDepthPolicySessionId:
        selected.nestedAgentDepthPolicySource === "session" &&
        selected.nestedAgentDepthPolicySessionId === id
          ? null
          : selected.nestedAgentDepthPolicySessionId,
      code: "nested_agent_depth_exceeded",
    };
  }

  return {
    denied: false,
    rootSessionId: rootSessionId ?? id,
    nestedAgentDepth: attemptedDepth,
    maxNestedAgentDepthOverride: explicitOverride ? requestedOverride : null,
    effectiveMaxNestedAgentDepth: selected.effectiveMaxNestedAgentDepth,
    nestedAgentDepthPolicySource: selected.nestedAgentDepthPolicySource,
    nestedAgentDepthPolicySessionId: selected.nestedAgentDepthPolicySessionId,
  };
}

export async function existingSpawnDenialForKey(
  tx: Database,
  workspaceId: string,
  createIdempotencyKey: string,
): Promise<SessionSpawnDenial | null> {
  const [existing] = await tx
    .select()
    .from(schema.sessionSpawnDenials)
    .where(
      and(
        eq(schema.sessionSpawnDenials.workspaceId, workspaceId),
        eq(schema.sessionSpawnDenials.idempotencyKey, createIdempotencyKey),
      ),
    )
    .limit(1);
  return existing ? mapSessionSpawnDenial(existing) : null;
}

export async function recordSessionSpawnDenial(
  tx: Database,
  input: SessionCreateInput,
  decision: Extract<SessionDepthDecision, { denied: true }>,
): Promise<SessionSpawnDenial> {
  const [inserted] = await tx
    .insert(schema.sessionSpawnDenials)
    .values({
      id: decision.id,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      parentSessionId: decision.parentSessionId,
      rootSessionId: decision.rootSessionId,
      currentDepth: decision.currentParentDepth,
      attemptedDepth: decision.attemptedDepth,
      effectiveMaxNestedAgentDepth: decision.effectiveMaxNestedAgentDepth,
      requestedMaxNestedAgentDepthOverride: decision.requestedOverride,
      policySource: decision.nestedAgentDepthPolicySource,
      policySessionId: decision.nestedAgentDepthPolicySessionId,
      subjectId: input.subjectId ?? null,
      code: decision.code,
      idempotencyKey: input.createIdempotencyKey ?? null,
    })
    .onConflictDoNothing({
      target: [schema.sessionSpawnDenials.workspaceId, schema.sessionSpawnDenials.idempotencyKey],
      where: sql`${schema.sessionSpawnDenials.idempotencyKey} is not null`,
    })
    .returning();
  if (inserted) return mapSessionSpawnDenial(inserted);
  const key = input.createIdempotencyKey;
  if (key !== null && key !== undefined) {
    const existing = await existingSpawnDenialForKey(tx, input.workspaceId, key);
    if (existing) return existing;
  }
  throw new Error("Failed to record session spawn denial");
}

export async function getSessionSpawnDenial(
  db: Database,
  workspaceId: string,
  denialId: string,
): Promise<SessionSpawnDenial | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sessionSpawnDenials)
      .where(
        and(
          eq(schema.sessionSpawnDenials.workspaceId, workspaceId),
          eq(schema.sessionSpawnDenials.id, denialId),
        ),
      )
      .limit(1);
    return row ? mapSessionSpawnDenial(row) : null;
  });
}

export async function getSessionSpawnDenialByIdempotencyKey(
  db: Database,
  workspaceId: string,
  createIdempotencyKey: string,
): Promise<SessionSpawnDenial | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sessionSpawnDenials)
      .where(
        and(
          eq(schema.sessionSpawnDenials.workspaceId, workspaceId),
          eq(schema.sessionSpawnDenials.idempotencyKey, createIdempotencyKey),
        ),
      )
      .limit(1);
    return row ? mapSessionSpawnDenial(row) : null;
  });
}

export async function listSessionSpawnDenials(
  db: Database,
  workspaceId: string,
  options: { limit?: number; parentSessionId?: string | null } = {},
): Promise<SessionSpawnDenial[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.sessionSpawnDenials)
      .where(
        and(
          eq(schema.sessionSpawnDenials.workspaceId, workspaceId),
          options.parentSessionId === undefined
            ? undefined
            : options.parentSessionId === null
              ? isNull(schema.sessionSpawnDenials.parentSessionId)
              : eq(schema.sessionSpawnDenials.parentSessionId, options.parentSessionId),
        ),
      )
      .orderBy(desc(schema.sessionSpawnDenials.createdAt), desc(schema.sessionSpawnDenials.id))
      .limit(Math.max(1, Math.min(options.limit ?? 100, 1000)));
    return rows.map(mapSessionSpawnDenial);
  });
}
