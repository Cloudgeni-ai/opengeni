import type { Workspace } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  setRlsContext,
  setSubjectRlsContext,
  withRlsContext,
} from "../database";
import { mapWorkspace, workspaceControlProjection, workspaceKindProjection } from "./rows";
import { requireWorkspace } from "./workspaces";

export async function createWorkspace(
  db: Database,
  input: {
    accountId: string;
    name: string;
    slug?: string | null;
    externalSource?: string | null;
    externalId?: string | null;
    agentInstructions?: string | null;
    maxWorkspacesPerAccount?: number | null;
  },
): Promise<Workspace> {
  return await db.transaction(async (tx) => {
    const transaction = tx as unknown as Database;
    if (workspaceLimitConfigured(input.maxWorkspacesPerAccount)) {
      await setRlsContext(transaction, { accountId: input.accountId, workspaceId: null });
    }
    await acquireWorkspaceLimitLock(transaction, input.accountId, input.maxWorkspacesPerAccount);
    await assertWorkspaceCapacity(transaction, input.accountId, input.maxWorkspacesPerAccount);
    const [row] = await tx
      .insert(schema.workspaces)
      .values({
        accountId: input.accountId,
        name: input.name,
        slug: input.slug ?? null,
        externalSource: input.externalSource ?? null,
        externalId: input.externalId ?? null,
        agentInstructions: input.agentInstructions ?? null,
      })
      .returning();
    if (!row) {
      throw new Error("Failed to create workspace");
    }
    await setRlsContext(transaction, {
      accountId: row.accountId,
      workspaceId: row.id,
    });
    await tx.insert(schema.workspaceInferenceControls).values({
      workspaceId: row.id,
      accountId: row.accountId,
    });
    return mapWorkspace(
      row,
      {
        state: "active",
        revision: 0,
        reason: null,
        changedBy: null,
        changedAt: null,
      },
      "shared",
    );
  });
}

export class WorkspaceExternalIdentityConflictError extends Error {
  constructor() {
    super("External workspace identity is already in use");
    this.name = "WorkspaceExternalIdentityConflictError";
  }
}

export async function findWorkspaceByExternalIdentity(
  db: Database,
  input: {
    accountId: string;
    externalSource: string;
    externalId: string;
  },
): Promise<Workspace | null> {
  const [row] = await db
    .select()
    .from(schema.workspaces)
    .where(
      and(
        eq(schema.workspaces.externalSource, input.externalSource),
        eq(schema.workspaces.externalId, input.externalId),
        eq(schema.workspaces.accountId, input.accountId),
      ),
    )
    .limit(1);
  if (!row) return null;
  const kind = await workspaceKindProjection(db, row);
  return mapWorkspace(row, await workspaceControlProjection(db, row.id), kind);
}

export class WorkspaceLimitExceededError extends Error {
  constructor(readonly limit: number) {
    super(`Workspace limit reached (${limit})`);
    this.name = "WorkspaceLimitExceededError";
  }
}

function workspaceLimitConfigured(limit: number | null | undefined): limit is number {
  return limit !== null && limit !== undefined;
}

async function acquireWorkspaceLimitLock(
  db: Database,
  accountId: string,
  limit: number | null | undefined,
): Promise<void> {
  if (!workspaceLimitConfigured(limit)) return;
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`workspace-limit:${accountId}`}, 0))`,
  );
}

async function assertWorkspaceCapacity(
  db: Database,
  accountId: string,
  limit: number | null | undefined,
): Promise<void> {
  if (!workspaceLimitConfigured(limit)) return;
  const [{ count } = { count: 0 }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.workspaces)
    .where(eq(schema.workspaces.accountId, accountId));
  if (Number(count) >= limit) {
    throw new WorkspaceLimitExceededError(limit);
  }
}

/**
 * Create an organization workspace exactly once for a stable external tenant
 * identity. The organization-scoped unique index is the concurrency arbiter. A replay never
 * mutates presentation fields supplied by the original create.
 */
export async function ensureWorkspaceByExternalIdentity(
  db: Database,
  input: {
    accountId: string;
    externalSource: string;
    externalId: string;
    name: string;
    slug?: string | null;
    agentInstructions?: string | null;
    maxWorkspacesPerAccount?: number | null;
  },
): Promise<{ workspace: Workspace; created: boolean }> {
  return await db.transaction(async (tx) => {
    const transaction = tx as unknown as Database;
    await setRlsContext(transaction, { accountId: input.accountId, workspaceId: null });
    await acquireWorkspaceLimitLock(transaction, input.accountId, input.maxWorkspacesPerAccount);

    const [existingBeforeCreate] = await tx
      .select()
      .from(schema.workspaces)
      .where(
        and(
          eq(schema.workspaces.externalSource, input.externalSource),
          eq(schema.workspaces.externalId, input.externalId),
          eq(schema.workspaces.accountId, input.accountId),
        ),
      )
      .limit(1);
    if (existingBeforeCreate) {
      if (existingBeforeCreate.accountId !== input.accountId) {
        throw new WorkspaceExternalIdentityConflictError();
      }
      const kind = await workspaceKindProjection(transaction, existingBeforeCreate);
      if (kind !== "shared") {
        throw new WorkspaceExternalIdentityConflictError();
      }
      return {
        workspace: mapWorkspace(
          existingBeforeCreate,
          await workspaceControlProjection(transaction, existingBeforeCreate.id),
          kind,
        ),
        created: false,
      };
    }

    await assertWorkspaceCapacity(transaction, input.accountId, input.maxWorkspacesPerAccount);

    const [inserted] = await tx
      .insert(schema.workspaces)
      .values({
        accountId: input.accountId,
        name: input.name,
        slug: input.slug ?? null,
        externalSource: input.externalSource,
        externalId: input.externalId,
        agentInstructions: input.agentInstructions ?? null,
      })
      .onConflictDoNothing({
        target: [
          schema.workspaces.accountId,
          schema.workspaces.externalSource,
          schema.workspaces.externalId,
        ],
      })
      .returning();

    if (inserted) {
      await setRlsContext(transaction, {
        accountId: inserted.accountId,
        workspaceId: inserted.id,
      });
      await tx.insert(schema.workspaceInferenceControls).values({
        workspaceId: inserted.id,
        accountId: inserted.accountId,
      });
      return {
        workspace: mapWorkspace(
          inserted,
          {
            state: "active",
            revision: 0,
            reason: null,
            changedBy: null,
            changedAt: null,
          },
          "shared",
        ),
        created: true,
      };
    }

    const [existing] = await tx
      .select()
      .from(schema.workspaces)
      .where(
        and(
          eq(schema.workspaces.externalSource, input.externalSource),
          eq(schema.workspaces.externalId, input.externalId),
          eq(schema.workspaces.accountId, input.accountId),
        ),
      )
      .limit(1);
    if (!existing || existing.accountId !== input.accountId) {
      throw new WorkspaceExternalIdentityConflictError();
    }
    const kind = await workspaceKindProjection(transaction, existing);
    if (kind !== "shared") {
      throw new WorkspaceExternalIdentityConflictError();
    }
    return {
      workspace: mapWorkspace(
        existing,
        await workspaceControlProjection(transaction, existing.id),
        kind,
      ),
      created: false,
    };
  });
}

/**
 * Create one shared workspace through the direct managed-human organization
 * control plane. Organization authority is rechecked inside the lifecycle
 * function, the operation id is replay-safe, and no operational
 * workspace_memberships row is created for the actor.
 */
export async function createOrganizationSharedWorkspace(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    name: string;
    slug?: string | null;
    agentInstructions?: string | null;
    operationId: string;
  },
): Promise<Workspace> {
  return await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    return await withRlsContext(
      txDb,
      { accountId: input.organizationId, workspaceId: null },
      async (scopedDb) => {
        await setSubjectRlsContext(scopedDb, input.actorSubjectId);
        const [result] = await rawRows<{ result: { workspaceId?: unknown } }>(
          scopedDb,
          sql`select create_organization_shared_workspace(
            ${input.organizationId}::uuid,
            ${input.actorSubjectId},
            ${input.name},
            ${input.slug ?? null},
            ${input.agentInstructions ?? null},
            ${input.operationId}::uuid
          ) as result`,
        );
        const workspaceId = result?.result?.workspaceId;
        if (typeof workspaceId !== "string") {
          throw new Error("Organization shared-workspace creation returned no workspace id");
        }
        return await requireWorkspace(scopedDb, workspaceId);
      },
    );
  });
}
