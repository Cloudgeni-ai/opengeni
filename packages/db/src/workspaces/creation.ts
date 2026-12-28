import type { Workspace } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, setRlsContext } from "../database";
import { nestedPostgresSqlState, safeDatabaseErrorFacts } from "../persistence-errors";
import { mapWorkspace, workspaceControlProjection, workspaceKindProjection } from "./rows";

export class WorkspaceExternalIdentityConflictError extends Error {
  constructor() {
    super("External workspace identity is already in use");
    this.name = "WorkspaceExternalIdentityConflictError";
  }
}

/** Another workspace in the organization already uses the requested slug. */
export class WorkspaceSlugConflictError extends Error {
  constructor() {
    super("Workspace slug is already in use");
    this.name = "WorkspaceSlugConflictError";
  }
}

/** Names the unique value a failed workspace write clashed on; other errors pass through. */
export function workspaceConflictError(error: unknown): unknown {
  if (nestedPostgresSqlState(error) !== "23505") return error;
  const { constraint } = safeDatabaseErrorFacts(error);
  if (constraint === "workspaces_account_slug_idx") return new WorkspaceSlugConflictError();
  if (constraint === "workspaces_external_idx") return new WorkspaceExternalIdentityConflictError();
  return error;
}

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
  const create = db.transaction(async (tx) => {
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
  return await create.catch((error: unknown) => {
    throw workspaceConflictError(error);
  });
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
 * A slug another workspace uses is refused with WorkspaceSlugConflictError.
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
      // No target: a simultaneous identical call can clash on the slug first.
      .onConflictDoNothing()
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
    if (!existing && (input.slug ?? null) !== null) throw new WorkspaceSlugConflictError();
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
