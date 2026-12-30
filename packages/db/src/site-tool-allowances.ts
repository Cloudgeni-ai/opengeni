import { createHash } from "node:crypto";
import { connectionAccountIdentityLabel } from "@opengeni/contracts/connection-account-label";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { connectionSubjectVisibility, withConnectionSubjectRls } from "./connection-metadata";
import type { Database } from "./database";
import { withWorkspaceSubjectRls } from "./database";
import * as schema from "./schema";

/**
 * "Always allow for this Site": one person's standing consent for one Site to
 * run one tool on one connection. Personal (RLS: own subject only). The
 * connector is the canonical server, never an account route, and a tool
 * without a connection uses the empty connection id.
 */
export type SiteToolAllowanceKey = {
  accountId: string;
  workspaceId: string;
  subjectId: string;
  siteId: string;
  serverId: string;
  toolName: string;
  connectionId: string | null;
};

/** The verified provider account a choice was made for; hashes, never a name. */
export type SiteToolAllowanceAccount = { identityKey: string; labelHash: string };

export type SiteToolAllowance = Omit<
  SiteToolAllowanceKey,
  "accountId" | "workspaceId" | "subjectId"
> & {
  createdAt: string;
  /** Null for a choice made before accounts were recorded, or on an unverified account. */
  account?: SiteToolAllowanceAccount | null;
};

/**
 * Whether a choice was made for another provider account than the one its
 * connection holds now. Both must be verified. The identity key of one account
 * can change form and its label can be renamed, so only a change of both shows
 * that somebody signed in to a different account.
 */
export function isAnotherSiteToolAccount(
  chosen: SiteToolAllowanceAccount | null | undefined,
  current: SiteToolAllowanceAccount | null | undefined,
): boolean {
  return (
    !!chosen &&
    !!current &&
    chosen.identityKey !== current.identityKey &&
    chosen.labelHash !== current.labelHash
  );
}

/**
 * The verified account each connection is signed in to now. `workspaceId` is
 * the workspace the connections live in. An unverified account is left out.
 */
export async function readSiteToolConnectionAccounts(
  db: Database,
  input: { workspaceId: string; subjectId: string; connectionIds: readonly string[] },
): Promise<Map<string, SiteToolAllowanceAccount>> {
  const ids = [...new Set(input.connectionIds)];
  if (ids.length === 0) return new Map();
  const rows = await withConnectionSubjectRls(
    db,
    input.workspaceId,
    input.subjectId,
    async (tx) =>
      await tx
        .select({
          id: schema.connections.id,
          identityKey: schema.connections.accountIdentityKey,
          metadata: schema.connections.metadata,
        })
        .from(schema.connections)
        .where(
          and(
            eq(schema.connections.workspaceId, input.workspaceId),
            inArray(schema.connections.id, ids),
            connectionSubjectVisibility(input.subjectId),
          ),
        ),
  );
  return new Map(
    rows.flatMap(({ id, identityKey, metadata }) => {
      const label = connectionAccountIdentityLabel(metadata, "").trim().toLowerCase();
      return identityKey && label
        ? [[id, { identityKey, labelHash: createHash("sha256").update(label).digest("hex") }]]
        : [];
    }),
  );
}

function storedAccount(row: {
  accountIdentityKey: string | null;
  accountLabelHash: string | null;
}): SiteToolAllowanceAccount | null {
  return row.accountIdentityKey && row.accountLabelHash
    ? { identityKey: row.accountIdentityKey, labelHash: row.accountLabelHash }
    : null;
}

function keyWhere(input: Omit<SiteToolAllowanceKey, "accountId">) {
  return and(
    eq(schema.siteToolAllowances.workspaceId, input.workspaceId),
    eq(schema.siteToolAllowances.subjectId, input.subjectId),
    eq(schema.siteToolAllowances.siteId, input.siteId),
    eq(schema.siteToolAllowances.serverId, input.serverId),
    eq(schema.siteToolAllowances.toolName, input.toolName),
    eq(schema.siteToolAllowances.connectionId, input.connectionId ?? ""),
  );
}

/**
 * Saves the choice for the account the person approved. Approving again
 * replaces that account, except with none: a known account stays recorded
 * while the connection's account can't be verified.
 */
export async function recordSiteToolAllowance(
  db: Database,
  input: SiteToolAllowanceKey & { account?: SiteToolAllowanceAccount | null },
): Promise<void> {
  const account = {
    accountIdentityKey: input.account?.identityKey ?? null,
    accountLabelHash: input.account?.labelHash ?? null,
  };
  await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const insert = tx.insert(schema.siteToolAllowances).values({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      subjectId: input.subjectId,
      siteId: input.siteId,
      serverId: input.serverId,
      toolName: input.toolName,
      connectionId: input.connectionId ?? "",
      ...account,
    });
    const target = [
      schema.siteToolAllowances.workspaceId,
      schema.siteToolAllowances.subjectId,
      schema.siteToolAllowances.siteId,
      schema.siteToolAllowances.serverId,
      schema.siteToolAllowances.toolName,
      schema.siteToolAllowances.connectionId,
    ];
    await (input.account
      ? insert.onConflictDoUpdate({ target, set: account })
      : insert.onConflictDoNothing({ target }));
  });
}

/**
 * Whether the choice covers a call now. With `connectionWorkspaceId` (where the
 * connection lives) it no longer does once the connection is signed in to
 * another account; otherwise the account it holds now is recorded, so a choice
 * saved without one gets it the first time it is used. `runsOn` is the account
 * the call runs on when the choice was made on the account's other connection;
 * it decides when that connection has no verified account of its own.
 */
export async function hasSiteToolAllowance(
  db: Database,
  input: SiteToolAllowanceKey & {
    connectionWorkspaceId?: string | undefined;
    runsOn?: SiteToolAllowanceAccount | null;
  },
): Promise<boolean> {
  const where = and(keyWhere(input), eq(schema.siteToolAllowances.accountId, input.accountId));
  const row = await withWorkspaceSubjectRls(
    db,
    input.workspaceId,
    input.subjectId,
    async (tx) =>
      (
        await tx
          .select({
            accountIdentityKey: schema.siteToolAllowances.accountIdentityKey,
            accountLabelHash: schema.siteToolAllowances.accountLabelHash,
          })
          .from(schema.siteToolAllowances)
          .where(where)
          .limit(1)
      )[0],
  );
  if (!row) return false;
  if (!input.connectionId || !input.connectionWorkspaceId) return true;
  const current = (
    await readSiteToolConnectionAccounts(db, {
      workspaceId: input.connectionWorkspaceId,
      subjectId: input.subjectId,
      connectionIds: [input.connectionId],
    })
  ).get(input.connectionId);
  const chosen = storedAccount(row);
  if (isAnotherSiteToolAccount(chosen, current ?? input.runsOn)) return false;
  if (
    current &&
    (chosen?.identityKey !== current.identityKey || chosen.labelHash !== current.labelHash)
  )
    await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
      await tx
        .update(schema.siteToolAllowances)
        .set({ accountIdentityKey: current.identityKey, accountLabelHash: current.labelHash })
        .where(
          and(
            where,
            // Only what was read: a choice approved meanwhile keeps its account.
            row.accountIdentityKey === null
              ? isNull(schema.siteToolAllowances.accountIdentityKey)
              : eq(schema.siteToolAllowances.accountIdentityKey, row.accountIdentityKey),
            row.accountLabelHash === null
              ? isNull(schema.siteToolAllowances.accountLabelHash)
              : eq(schema.siteToolAllowances.accountLabelHash, row.accountLabelHash),
          ),
        );
    });
  return true;
}

export async function listSiteToolAllowances(
  db: Database,
  input: { workspaceId: string; subjectId: string; siteId: string },
): Promise<SiteToolAllowance[]> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const rows = await tx
      .select()
      .from(schema.siteToolAllowances)
      .where(
        and(
          eq(schema.siteToolAllowances.workspaceId, input.workspaceId),
          eq(schema.siteToolAllowances.subjectId, input.subjectId),
          eq(schema.siteToolAllowances.siteId, input.siteId),
        ),
      )
      .orderBy(
        asc(schema.siteToolAllowances.serverId),
        asc(schema.siteToolAllowances.toolName),
        asc(schema.siteToolAllowances.connectionId),
      )
      .limit(500);
    return rows.map((row) => ({
      siteId: row.siteId,
      serverId: row.serverId,
      toolName: row.toolName,
      connectionId: row.connectionId === "" ? null : row.connectionId,
      createdAt: row.createdAt.toISOString(),
      account: storedAccount(row),
    }));
  });
}

/** Removes every standing consent this person gave the Site. */
export async function clearSiteToolAllowances(
  db: Database,
  input: { workspaceId: string; subjectId: string; siteId: string },
): Promise<number> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const removed = await tx
      .delete(schema.siteToolAllowances)
      .where(
        and(
          eq(schema.siteToolAllowances.workspaceId, input.workspaceId),
          eq(schema.siteToolAllowances.subjectId, input.subjectId),
          eq(schema.siteToolAllowances.siteId, input.siteId),
        ),
      )
      .returning({ siteId: schema.siteToolAllowances.siteId });
    return removed.length;
  });
}
