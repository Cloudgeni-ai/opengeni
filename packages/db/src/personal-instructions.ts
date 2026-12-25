import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type {
  PersonalInstructionChange,
  PersonalInstructionHistory,
  PersonalInstructionRevision,
  PersonalInstructions,
} from "@opengeni/contracts";
import type { Database } from "./database";
import { withWorkspaceSubjectRls } from "./database";
import type { PrivateSubjectId } from "./private-subject";
import * as schema from "./schema";

/**
 * Personal instructions: one person's own standing instruction text in one
 * workspace. Every read and write runs as that person (RLS: own subject
 * only), so no other subject, admins included, can read or change them.
 */
type PersonKey = { workspaceId: string; subjectId: PrivateSubjectId };

/** The head moved since the caller read it (or a change is no longer current). */
export class PersonalInstructionsConflictError extends Error {
  readonly code = "personal_instructions_conflict";
  constructor(message = "Your instructions changed meanwhile. Reload and try again.") {
    super(message);
    this.name = "PersonalInstructionsConflictError";
  }
}

/** The operation ID was used before with different content. */
export class PersonalInstructionsOperationReusedError extends Error {
  readonly code = "personal_instructions_operation_reused";
  constructor() {
    super("This operation ID was already used with different input.");
    this.name = "PersonalInstructionsOperationReusedError";
  }
}

export class PersonalInstructionNotFoundError extends Error {
  readonly code = "personal_instruction_not_found";
  constructor() {
    super("That instruction change was not found.");
    this.name = "PersonalInstructionNotFoundError";
  }
}

type RevisionRow = typeof schema.personalInstructionRevisions.$inferSelect;

function mapRevision(row: RevisionRow): PersonalInstructionRevision {
  return {
    id: row.id,
    content: row.content,
    source: row.source,
    status: row.status,
    baseRevisionId: row.baseRevisionId,
    sessionId: row.sessionId,
    reason: row.reason,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    ...(row.undoneByAgent ? { undoneByAgent: true } : {}),
  };
}

function personWhere(table: typeof schema.personalInstructionRevisions, input: PersonKey) {
  return and(eq(table.workspaceId, input.workspaceId), eq(table.subjectId, input.subjectId));
}

async function readHead(tx: Database, input: PersonKey, lock: boolean) {
  const query = tx
    .select({
      revisionId: schema.personalInstructionHeads.revisionId,
      version: schema.personalInstructionHeads.version,
      updatedAt: schema.personalInstructionHeads.updatedAt,
      content: schema.personalInstructionRevisions.content,
    })
    .from(schema.personalInstructionHeads)
    .innerJoin(
      schema.personalInstructionRevisions,
      eq(schema.personalInstructionRevisions.id, schema.personalInstructionHeads.revisionId),
    )
    .where(
      and(
        eq(schema.personalInstructionHeads.workspaceId, input.workspaceId),
        eq(schema.personalInstructionHeads.subjectId, input.subjectId),
      ),
    )
    .limit(1);
  const [row] = lock
    ? await query.for("update", { of: schema.personalInstructionHeads })
    : await query;
  return row ?? null;
}

async function readRevision(tx: Database, input: PersonKey, revisionId: string) {
  const [row] = await tx
    .select()
    .from(schema.personalInstructionRevisions)
    .where(
      and(
        personWhere(schema.personalInstructionRevisions, input),
        eq(schema.personalInstructionRevisions.id, revisionId),
      ),
    )
    .limit(1);
  return row ?? null;
}

async function moveHead(
  tx: Database,
  input: PersonKey & { accountId: string },
  head: { version: number } | null,
  revisionId: string,
): Promise<number> {
  const version = (head?.version ?? 0) + 1;
  // Compare-and-set: with no head yet, FOR UPDATE locked nothing, so two
  // first saves race on the insert; the loser conflicts instead of
  // overwriting the winner (the caller's transaction rolls back its revision).
  const moved = head
    ? await tx
        .update(schema.personalInstructionHeads)
        .set({ revisionId, version, updatedAt: new Date() })
        .where(
          and(
            eq(schema.personalInstructionHeads.workspaceId, input.workspaceId),
            eq(schema.personalInstructionHeads.subjectId, input.subjectId),
            eq(schema.personalInstructionHeads.version, head.version),
          ),
        )
        .returning({ version: schema.personalInstructionHeads.version })
    : await tx
        .insert(schema.personalInstructionHeads)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId,
          revisionId,
          version,
        })
        .onConflictDoNothing({
          target: [
            schema.personalInstructionHeads.workspaceId,
            schema.personalInstructionHeads.subjectId,
          ],
        })
        .returning({ version: schema.personalInstructionHeads.version });
  if (moved.length === 0) throw new PersonalInstructionsConflictError();
  return version;
}

/** The person's current text, its compare-and-set version, and waiting suggestions. */
export async function getPersonalInstructions(
  db: Database,
  input: PersonKey,
): Promise<PersonalInstructions> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const head = await readHead(tx, input, false);
    const pending = await tx
      .select()
      .from(schema.personalInstructionRevisions)
      .where(
        and(
          personWhere(schema.personalInstructionRevisions, input),
          eq(schema.personalInstructionRevisions.status, "pending"),
        ),
      )
      .orderBy(desc(schema.personalInstructionRevisions.createdAt))
      .limit(20);
    return {
      content: head?.content ?? "",
      revisionId: head?.revisionId ?? null,
      version: head?.version ?? 0,
      changedAt: head?.updatedAt.toISOString() ?? null,
      // Only suggestions made against the current text can still be applied.
      pending: pending
        .filter((row) => row.baseRevisionId === (head?.revisionId ?? null))
        .map(mapRevision),
    };
  });
}

/** The text a turn this person starts reads; null when they have none. */
export async function readPersonalInstructionsForPrompt(
  db: Database,
  input: PersonKey,
): Promise<string | null> {
  const state = await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, (tx) =>
    readHead(tx, input, false),
  );
  return state?.content.trim() || null;
}

export async function listPersonalInstructionHistory(
  db: Database,
  input: PersonKey & { limit?: number },
): Promise<PersonalInstructionHistory> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const head = await readHead(tx, input, false);
    const rows = await tx
      .select()
      .from(schema.personalInstructionRevisions)
      .where(personWhere(schema.personalInstructionRevisions, input))
      // A suggestion applied later became current when it was decided.
      .orderBy(
        desc(
          sql`coalesce(${schema.personalInstructionRevisions.decidedAt}, ${schema.personalInstructionRevisions.createdAt})`,
        ),
      )
      .limit(Math.min(Math.max(input.limit ?? 50, 1), 200));
    return { currentRevisionId: head?.revisionId ?? null, revisions: rows.map(mapRevision) };
  });
}

/**
 * Save a new text. Applied saves become current when `expectedVersion` still
 * matches; a pending save (an agent suggestion under Review first) records
 * the text against the current revision and leaves it current. An exact
 * retry of an operation returns its first result.
 */
export async function savePersonalInstructions(
  db: Database,
  input: PersonKey & {
    accountId: string;
    content: string;
    expectedVersion: number;
    /** Also require this current revision (agent saves read it with the version). */
    expectedRevisionId?: string | null;
    source: "human" | "agent";
    status: "applied" | "pending";
    operationId?: string | null;
    sessionId?: string | null;
    reason?: string | null;
  },
): Promise<{ revision: PersonalInstructionRevision; version: number; replayed: boolean }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const head = await readHead(tx, input, true);
    if (input.operationId) {
      const [prior] = await tx
        .select()
        .from(schema.personalInstructionRevisions)
        .where(
          and(
            personWhere(schema.personalInstructionRevisions, input),
            eq(schema.personalInstructionRevisions.operationId, input.operationId),
          ),
        )
        .limit(1);
      if (prior) {
        // An agent's text is derived from the text it read, so a retry after
        // its own change landed differs; the operation identifies the change.
        if (prior.source !== input.source) throw new PersonalInstructionsOperationReusedError();
        return { revision: mapRevision(prior), version: head?.version ?? 0, replayed: true };
      }
    }
    if (
      (head?.version ?? 0) !== input.expectedVersion ||
      (input.expectedRevisionId !== undefined &&
        (head?.revisionId ?? null) !== input.expectedRevisionId)
    )
      throw new PersonalInstructionsConflictError();
    const [row] = await tx
      .insert(schema.personalInstructionRevisions)
      .values({
        id: crypto.randomUUID(),
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: input.subjectId,
        content: input.content,
        source: input.source,
        status: input.status,
        baseRevisionId: head?.revisionId ?? null,
        sessionId: input.sessionId ?? null,
        operationId: input.operationId ?? null,
        reason: input.reason ?? null,
        decidedAt: input.status === "applied" ? new Date() : null,
        acceptedByPerson: input.source === "agent" && input.status === "applied" ? false : null,
      })
      .returning();
    if (!row) throw new Error("personal instructions were not saved");
    const version =
      input.status === "applied" ? await moveHead(tx, input, head, row.id) : (head?.version ?? 0);
    return { revision: mapRevision(row), version, replayed: false };
  });
}

/**
 * Undo one applied change while it is still current: the text it replaced
 * becomes current again, as a new revision. An agent undoes only what an agent
 * changed without the person: never their own edit, nor a suggestion they
 * accepted or may have accepted (older rows don't say).
 */
export async function undoPersonalInstructionChange(
  db: Database,
  input: PersonKey & {
    accountId: string;
    revisionId: string;
    /** An agent undoes it for the person; saved with the Undo. */
    byAgent?: boolean;
  },
): Promise<PersonalInstructionChange> {
  await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const head = await readHead(tx, input, true);
    const target = await readRevision(tx, input, input.revisionId);
    if (!target) throw new PersonalInstructionNotFoundError();
    if (head?.revisionId !== target.id)
      throw new PersonalInstructionsConflictError(
        "This change is no longer current, so it can't be undone here. Edit your instructions instead.",
      );
    if (input.byAgent && (target.source !== "agent" || target.acceptedByPerson !== false))
      throw new PersonalInstructionsConflictError(
        "An agent can only undo a change an agent made, when it is certain that the person didn't approve it. The person can undo this one in the app: in History, under Knowledge > Instructions > Personal.",
      );
    const base = target.baseRevisionId
      ? await readRevision(tx, input, target.baseRevisionId)
      : null;
    const [row] = await tx
      .insert(schema.personalInstructionRevisions)
      .values({
        id: crypto.randomUUID(),
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: input.subjectId,
        content: base?.content ?? "",
        source: "undo",
        undoneByAgent: input.byAgent ? true : null,
        status: "applied",
        baseRevisionId: target.id,
        decidedAt: new Date(),
      })
      .returning({ id: schema.personalInstructionRevisions.id });
    if (!row) throw new Error("undo was not saved");
    await moveHead(tx, input, head, row.id);
  });
  return await getPersonalInstructionChange(db, input);
}

/** Apply or dismiss an agent suggestion saved under Review first. */
export async function decidePendingPersonalInstruction(
  db: Database,
  input: PersonKey & { accountId: string; revisionId: string; decision: "apply" | "dismiss" },
): Promise<PersonalInstructionChange> {
  await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const head = await readHead(tx, input, true);
    const target = await readRevision(tx, input, input.revisionId);
    if (!target) throw new PersonalInstructionNotFoundError();
    if (target.status !== "pending")
      throw new PersonalInstructionsConflictError("This suggestion was already decided.");
    if (input.decision === "apply" && (head?.revisionId ?? null) !== target.baseRevisionId)
      throw new PersonalInstructionsConflictError(
        "Your instructions changed after this suggestion, so it can't be applied as is. Dismiss it or ask the agent again.",
      );
    await tx
      .update(schema.personalInstructionRevisions)
      .set({
        status: input.decision === "apply" ? "applied" : "dismissed",
        decidedAt: new Date(),
        ...(input.decision === "apply" ? { acceptedByPerson: true } : {}),
      })
      .where(
        and(
          personWhere(schema.personalInstructionRevisions, input),
          eq(schema.personalInstructionRevisions.id, target.id),
        ),
      );
    if (input.decision === "apply") await moveHead(tx, input, head, target.id);
  });
  return await getPersonalInstructionChange(db, input);
}

/**
 * One change as its chat receipt shows it. `acceptedByPerson` stays on the
 * server: null when nobody can tell whether they accepted it.
 */
export async function getPersonalInstructionChange(
  db: Database,
  input: PersonKey & { revisionId: string },
): Promise<PersonalInstructionChange & { acceptedByPerson: boolean | null }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const target = await readRevision(tx, input, input.revisionId);
    if (!target) throw new PersonalInstructionNotFoundError();
    const head = await readHead(tx, input, false);
    const related = await tx
      .select()
      .from(schema.personalInstructionRevisions)
      .where(
        and(
          personWhere(schema.personalInstructionRevisions, input),
          inArray(
            schema.personalInstructionRevisions.id,
            [target.baseRevisionId, head?.revisionId].filter((id): id is string => Boolean(id)),
          ),
        ),
      );
    const base = related.find((row) => row.id === target.baseRevisionId) ?? null;
    const [undo] = await tx
      .select({ id: schema.personalInstructionRevisions.id })
      .from(schema.personalInstructionRevisions)
      .where(
        and(
          personWhere(schema.personalInstructionRevisions, input),
          eq(schema.personalInstructionRevisions.source, "undo"),
          eq(schema.personalInstructionRevisions.baseRevisionId, target.id),
        ),
      )
      .limit(1);
    // A suggestion made against text that has changed since can no longer be
    // applied as is.
    const state: PersonalInstructionChange["state"] =
      target.status === "pending" && (head?.revisionId ?? null) !== target.baseRevisionId
        ? "superseded"
        : target.status !== "applied"
          ? target.status
          : head?.revisionId === target.id
            ? "applied"
            : undo
              ? "undone"
              : "superseded";
    return {
      revision: mapRevision(target),
      state,
      previousContent: base?.content ?? "",
      acceptedByPerson: target.acceptedByPerson,
    };
  });
}
