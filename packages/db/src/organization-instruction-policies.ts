import { createHash } from "node:crypto";
import {
  ORGANIZATION_INSTRUCTION_POLICY_CONTENT_MAX_UTF8_BYTES,
  ORGANIZATION_INSTRUCTION_POLICY_HISTORY_LIMIT,
  OrganizationInstructionPolicy,
  type OrganizationInstructionPolicyActivationEvent,
  OrganizationInstructionPolicyRevision,
  type OrganizationInstructionPolicyRevisionSummary,
  ResolvedOrganizationInstructionPolicySnapshot,
  organizationInstructionPolicyContentUtf8Bytes,
} from "@opengeni/contracts";
import { and, desc, eq, sql } from "drizzle-orm";

import { type Database, rawRows, withRlsContext, withWorkspaceRls } from "./database";
import { assertOrganizationAdministrationAuthority } from "./organization-administration-directory";
import { nestedPostgresSqlState } from "./persistence-errors";
import * as schema from "./schema";
import {
  resolveSubscriptionAdministration,
  setSubscriptionAdministrationSubject,
} from "./subscription-core/account-administrator";
import { WorkspaceInstructionPolicySnapshotAuthorityError } from "./workspace-instruction-policies";

/**
 * Organization instructions (docs/workspace-instruction-policies.md). Every
 * read and write here is for an organization owner or admin acting as
 * themselves, or an account administrator the request proved; anyone else is
 * refused with SQLSTATE 42501. Agents never reach these writers: the API
 * refuses an agent before calling them, and the agent tools have no
 * organization instruction target.
 */

export class OrganizationInstructionPolicyConflictError extends Error {
  readonly name = "OrganizationInstructionPolicyConflictError";
  readonly code = "ORGANIZATION_INSTRUCTION_POLICY_CONFLICT";

  constructor(readonly current: OrganizationInstructionPolicy) {
    super("The organization instructions changed since they were read");
  }
}

export class OrganizationInstructionPolicyNotFoundError extends Error {
  readonly name = "OrganizationInstructionPolicyNotFoundError";
  readonly code = "ORGANIZATION_INSTRUCTION_POLICY_NOT_FOUND";

  constructor() {
    super("Organization instruction revision not found");
  }
}

export class OrganizationInstructionPolicyOversizedError extends Error {
  readonly name = "OrganizationInstructionPolicyOversizedError";
  readonly code = "ORGANIZATION_INSTRUCTION_POLICY_OVERSIZED";

  constructor(readonly actualUtf8Bytes: number) {
    super(
      `Organization instructions are ${actualUtf8Bytes} UTF-8 bytes; the limit is ${ORGANIZATION_INSTRUCTION_POLICY_CONTENT_MAX_UTF8_BYTES}`,
    );
  }
}

export type OrganizationInstructionPolicyActor = {
  organizationId: string;
  actorSubjectId: string;
};

type RevisionRow = typeof schema.organizationInstructionPolicyRevisions.$inferSelect;
type HeadRow = typeof schema.organizationInstructionPolicyHeads.$inferSelect;
type EventRow = typeof schema.organizationInstructionPolicyActivationEvents.$inferSelect;

function iso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function contentHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** Blank text clears the instructions and is stored as exactly ''. */
export function normalizeOrganizationInstructionPolicyContent(content: string): string {
  return content.trim() === "" ? "" : content;
}

function revisionSummary(row: RevisionRow): OrganizationInstructionPolicyRevisionSummary {
  return {
    id: row.id,
    revision: Number(row.revision),
    contentHash: row.contentHash,
    contentUtf8Bytes: organizationInstructionPolicyContentUtf8Bytes(row.content),
    createdBySubjectId: row.createdBySubjectId,
    reason: row.reason,
    createdAt: iso(row.createdAt),
  };
}

function eventFromRow(row: EventRow): OrganizationInstructionPolicyActivationEvent {
  return {
    id: row.id,
    type: row.type,
    revisionId: row.revisionId,
    revision: Number(row.revision),
    previousRevisionId: row.previousRevisionId,
    activationVersion: Number(row.activationVersion),
    actorSubjectId: row.actorSubjectId,
    reason: row.reason,
    createdAt: iso(row.createdAt),
  };
}

/**
 * Run `use` for an organization owner or admin (or a proven account
 * administrator), holding the organization membership fence shared so the
 * actor's role cannot be removed between the check and the write. The fence
 * is the transaction's first lock; nothing here ever takes it exclusively.
 */
async function withOrganizationInstructionAdministrator<T>(
  db: Database,
  input: OrganizationInstructionPolicyActor,
  use: (scopedDb: Database) => Promise<T>,
): Promise<T> {
  const administration = await resolveSubscriptionAdministration({
    accountId: input.organizationId,
    subjectId: input.actorSubjectId,
  });
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await scopedDb.execute(
        sql`select pg_advisory_xact_lock_shared(hashtextextended(${`organization-membership:${input.organizationId}`}, 0))`,
      );
      // An account administrator the request proved (an account:admin
      // credential) has no organization membership; its recorded authority
      // is the check instead. Everyone else must be an active owner or admin.
      const accountAdministrator = await setSubscriptionAdministrationSubject(
        scopedDb,
        administration,
      );
      if (!accountAdministrator) {
        await assertOrganizationAdministrationAuthority(
          scopedDb,
          input.organizationId,
          input.actorSubjectId,
        );
      }
      return await use(scopedDb);
    },
  );
}

/** Serializes the organization's instruction writers, after the membership fence. */
async function lockOrganizationInstructionWriters(scopedDb: Database, organizationId: string) {
  await scopedDb.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`organization-instruction-policy:${organizationId}`}, 0))`,
  );
}

async function readHead(scopedDb: Database, organizationId: string): Promise<HeadRow | null> {
  const [head] = await scopedDb
    .select()
    .from(schema.organizationInstructionPolicyHeads)
    .where(eq(schema.organizationInstructionPolicyHeads.accountId, organizationId))
    .limit(1);
  return head ?? null;
}

async function readRevision(
  scopedDb: Database,
  organizationId: string,
  revisionId: string,
): Promise<RevisionRow | null> {
  const [row] = await scopedDb
    .select()
    .from(schema.organizationInstructionPolicyRevisions)
    .where(
      and(
        eq(schema.organizationInstructionPolicyRevisions.accountId, organizationId),
        eq(schema.organizationInstructionPolicyRevisions.id, revisionId),
      ),
    )
    .limit(1);
  return row ?? null;
}

async function readState(
  scopedDb: Database,
  organizationId: string,
): Promise<OrganizationInstructionPolicy> {
  const [head, revisions, events] = await Promise.all([
    readHead(scopedDb, organizationId),
    scopedDb
      .select()
      .from(schema.organizationInstructionPolicyRevisions)
      .where(eq(schema.organizationInstructionPolicyRevisions.accountId, organizationId))
      .orderBy(desc(schema.organizationInstructionPolicyRevisions.revision))
      .limit(ORGANIZATION_INSTRUCTION_POLICY_HISTORY_LIMIT),
    scopedDb
      .select()
      .from(schema.organizationInstructionPolicyActivationEvents)
      .where(eq(schema.organizationInstructionPolicyActivationEvents.accountId, organizationId))
      .orderBy(desc(schema.organizationInstructionPolicyActivationEvents.activationVersion))
      .limit(ORGANIZATION_INSTRUCTION_POLICY_HISTORY_LIMIT),
  ]);
  const active = head
    ? (revisions.find((revision) => revision.id === head.revisionId) ??
      (await readRevision(scopedDb, organizationId, head.revisionId)))
    : null;
  if (head && !active) throw new Error("The active organization instruction revision is missing");
  return OrganizationInstructionPolicy.parse({
    content: active?.content ?? "",
    revisionId: head?.revisionId ?? null,
    activationVersion: Number(head?.activationVersion ?? 0),
    activatedAt: head ? iso(head.activatedAt) : null,
    activatedBySubjectId: head?.activatedBySubjectId ?? null,
    maxContentUtf8Bytes: ORGANIZATION_INSTRUCTION_POLICY_CONTENT_MAX_UTF8_BYTES,
    revisions: revisions.map(revisionSummary),
    activationEvents: events.map(eventFromRow),
  });
}

/** The organization's instructions with their recent history (owners and admins). */
export async function getOrganizationInstructionPolicy(
  db: Database,
  input: OrganizationInstructionPolicyActor,
): Promise<OrganizationInstructionPolicy> {
  return await withOrganizationInstructionAdministrator(db, input, (scopedDb) =>
    readState(scopedDb, input.organizationId),
  );
}

/** One revision with its full text (owners and admins). */
export async function getOrganizationInstructionPolicyRevision(
  db: Database,
  input: OrganizationInstructionPolicyActor & { revisionId: string },
): Promise<OrganizationInstructionPolicyRevision> {
  return await withOrganizationInstructionAdministrator(db, input, async (scopedDb) => {
    const row = await readRevision(scopedDb, input.organizationId, input.revisionId);
    if (!row) throw new OrganizationInstructionPolicyNotFoundError();
    return OrganizationInstructionPolicyRevision.parse({
      ...revisionSummary(row),
      content: row.content,
    });
  });
}

async function activate(
  scopedDb: Database,
  input: OrganizationInstructionPolicyActor & {
    type: "activate" | "rollback";
    revision: RevisionRow;
    previous: HeadRow | null;
    reason: string | null;
  },
): Promise<void> {
  const activationVersion = Number(input.previous?.activationVersion ?? 0) + 1;
  const [event] = await scopedDb
    .insert(schema.organizationInstructionPolicyActivationEvents)
    .values({
      accountId: input.organizationId,
      type: input.type,
      revisionId: input.revision.id,
      revision: input.revision.revision,
      contentHash: input.revision.contentHash,
      previousRevisionId: input.previous?.revisionId ?? null,
      activationVersion,
      actorSubjectId: input.actorSubjectId,
      reason: input.reason,
      // The column default: the clock after this writer took the lock.
      createdAt: sql`clock_timestamp()`,
    })
    .returning();
  if (!event) throw new Error("Organization instruction activation was not recorded");
  const head = {
    revisionId: input.revision.id,
    revision: input.revision.revision,
    contentHash: input.revision.contentHash,
    activationVersion,
    activatedBySubjectId: input.actorSubjectId,
    activatedAt: event.createdAt,
  };
  if (input.previous) {
    await scopedDb
      .update(schema.organizationInstructionPolicyHeads)
      .set(head)
      .where(eq(schema.organizationInstructionPolicyHeads.accountId, input.organizationId));
  } else {
    await scopedDb
      .insert(schema.organizationInstructionPolicyHeads)
      .values({ accountId: input.organizationId, ...head });
  }
}

/**
 * Save new organization instructions and make them active, compare-and-set
 * against the activation version the editor read. Blank text clears them
 * (stored as an empty revision, so rollback can restore any earlier text).
 * Turns accepted afterwards compose the new text; a turn already running
 * keeps the text its first attempt froze.
 */
export async function saveOrganizationInstructionPolicy(
  db: Database,
  input: OrganizationInstructionPolicyActor & {
    content: string;
    expectedActivationVersion: number;
    reason?: string | null;
  },
): Promise<OrganizationInstructionPolicy> {
  const content = normalizeOrganizationInstructionPolicyContent(input.content);
  const bytes = organizationInstructionPolicyContentUtf8Bytes(content);
  if (bytes > ORGANIZATION_INSTRUCTION_POLICY_CONTENT_MAX_UTF8_BYTES) {
    throw new OrganizationInstructionPolicyOversizedError(bytes);
  }
  return await withOrganizationInstructionAdministrator(db, input, async (scopedDb) => {
    await lockOrganizationInstructionWriters(scopedDb, input.organizationId);
    const previous = await readHead(scopedDb, input.organizationId);
    if (Number(previous?.activationVersion ?? 0) !== input.expectedActivationVersion) {
      throw new OrganizationInstructionPolicyConflictError(
        await readState(scopedDb, input.organizationId),
      );
    }
    const [latest] = await scopedDb
      .select({ revision: schema.organizationInstructionPolicyRevisions.revision })
      .from(schema.organizationInstructionPolicyRevisions)
      .where(eq(schema.organizationInstructionPolicyRevisions.accountId, input.organizationId))
      .orderBy(desc(schema.organizationInstructionPolicyRevisions.revision))
      .limit(1);
    const [revision] = await scopedDb
      .insert(schema.organizationInstructionPolicyRevisions)
      .values({
        accountId: input.organizationId,
        revision: Number(latest?.revision ?? 0) + 1,
        content,
        contentHash: contentHash(content),
        createdBySubjectId: input.actorSubjectId,
        reason: input.reason ?? null,
      })
      .returning();
    if (!revision) throw new Error("Organization instruction revision was not recorded");
    await activate(scopedDb, {
      ...input,
      type: "activate",
      revision,
      previous,
      reason: input.reason ?? null,
    });
    return await readState(scopedDb, input.organizationId);
  });
}

/** Make an earlier revision active again as a new activation (history is kept). */
export async function rollbackOrganizationInstructionPolicy(
  db: Database,
  input: OrganizationInstructionPolicyActor & {
    revisionId: string;
    expectedActivationVersion: number;
    reason?: string | null;
  },
): Promise<OrganizationInstructionPolicy> {
  return await withOrganizationInstructionAdministrator(db, input, async (scopedDb) => {
    await lockOrganizationInstructionWriters(scopedDb, input.organizationId);
    const previous = await readHead(scopedDb, input.organizationId);
    if (Number(previous?.activationVersion ?? 0) !== input.expectedActivationVersion) {
      throw new OrganizationInstructionPolicyConflictError(
        await readState(scopedDb, input.organizationId),
      );
    }
    const revision = await readRevision(scopedDb, input.organizationId, input.revisionId);
    if (!revision) throw new OrganizationInstructionPolicyNotFoundError();
    await activate(scopedDb, {
      ...input,
      type: "rollback",
      revision,
      previous,
      reason: input.reason ?? null,
    });
    return await readState(scopedDb, input.organizationId);
  });
}

export type OrganizationInstructionPolicyAttemptClaims = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
};

type SnapshotRow = {
  id: string;
  attemptId: string;
  executionGeneration: number;
  turnId: string;
  revisionId: string | null;
  revision: string | number | null;
  contentHash: string | null;
  activationVersion: string | number | null;
  activatedAt: Date | string | null;
  resolvedAt: Date | string;
  content: string | null;
  revisionContentHash: string | null;
};

/**
 * Freeze (or replay) the organization instructions for one exact turn
 * attempt. The insert trigger is the only authority on the snapshot's
 * revision: it refuses an attempt that is not the turn's current active one
 * and copies an earlier attempt's revision of the same turn, so recovery and
 * replacement attempts compose the same text. An empty active revision (the
 * instructions were cleared) resolves to no entry.
 */
export async function getOrCreateOrganizationInstructionPolicySnapshot(
  db: Database,
  claims: OrganizationInstructionPolicyAttemptClaims,
): Promise<ResolvedOrganizationInstructionPolicySnapshot> {
  try {
    return await withWorkspaceRls(db, claims.workspaceId, async (scopedDb) => {
      await scopedDb.execute(sql`
        INSERT INTO organization_instruction_policy_snapshots (
          account_id, workspace_id, session_id, turn_id, attempt_id, execution_generation
        ) VALUES (
          ${claims.accountId}::uuid, ${claims.workspaceId}::uuid, ${claims.sessionId}::uuid,
          ${claims.turnId}::uuid, ${claims.attemptId}::uuid, ${claims.executionGeneration}
        )
        ON CONFLICT (attempt_id) DO NOTHING
      `);
      const [row] = await rawRows<SnapshotRow>(
        scopedDb,
        sql`
          SELECT
            snapshot.id,
            snapshot.attempt_id AS "attemptId",
            snapshot.execution_generation AS "executionGeneration",
            snapshot.turn_id AS "turnId",
            snapshot.revision_id AS "revisionId",
            snapshot.revision,
            snapshot.content_hash AS "contentHash",
            snapshot.activation_version AS "activationVersion",
            snapshot.activated_at AS "activatedAt",
            snapshot.resolved_at AS "resolvedAt",
            revision.content,
            revision.content_hash AS "revisionContentHash"
          FROM organization_instruction_policy_snapshots snapshot
          LEFT JOIN organization_instruction_policy_revisions revision
            ON revision.account_id = snapshot.account_id
            AND revision.id = snapshot.revision_id
            AND revision.revision = snapshot.revision
          WHERE snapshot.account_id = ${claims.accountId}::uuid
            AND snapshot.workspace_id = ${claims.workspaceId}::uuid
            AND snapshot.session_id = ${claims.sessionId}::uuid
            AND snapshot.attempt_id = ${claims.attemptId}::uuid
        `,
      );
      if (
        !row ||
        row.turnId !== claims.turnId ||
        Number(row.executionGeneration) !== claims.executionGeneration
      ) {
        throw new WorkspaceInstructionPolicySnapshotAuthorityError(
          "Organization instruction snapshot conflicts with the accepted attempt",
        );
      }
      if (row.revisionId !== null && row.revisionContentHash !== row.contentHash) {
        throw new Error("Organization instruction snapshot references an inexact revision");
      }
      const entry =
        row.revisionId === null || !row.content
          ? null
          : {
              revisionId: row.revisionId,
              revision: Number(row.revision),
              contentHash: row.contentHash,
              activationVersion: Number(row.activationVersion),
              activatedAt: iso(row.activatedAt!),
              content: row.content,
            };
      return ResolvedOrganizationInstructionPolicySnapshot.parse({
        id: row.id,
        attemptId: row.attemptId,
        resolvedAt: iso(row.resolvedAt),
        entry,
      });
    });
  } catch (error) {
    if (["40001", "42501"].includes(nestedPostgresSqlState(error) ?? "")) {
      throw new WorkspaceInstructionPolicySnapshotAuthorityError(
        "Organization instruction snapshot requires the exact current attempt and generation",
      );
    }
    throw error;
  }
}
