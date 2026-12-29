import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { ActiveSandboxPointer } from "../active-sandbox";
import { UUID_PATTERN } from "../column-values";
import {
  type Database,
  rawRows,
  setSubjectRlsContext,
  withRlsContext,
  withSessionReadRls,
  withWorkspaceRls,
} from "../database";
import { type SandboxKind, type SandboxRecord, mapSandbox } from "./enrollment-rows";

// ---- sandboxes ------------------------------------------------------------

// Create a first-class named sandbox (the pointer target a session swaps to). The
// DB CHECK pins selfhosted<->enrollment_id: a selfhosted sandbox MUST carry an
// enrollment; a modal sandbox MUST NOT. We surface that as a typed pre-check so
// the caller gets a clear error rather than a raw constraint violation.
export async function createSandbox(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    kind: SandboxKind;
    name: string;
    enrollmentId?: string | null;
  },
): Promise<SandboxRecord> {
  const enrollmentId = input.enrollmentId ?? null;
  if (input.kind === "selfhosted" && !enrollmentId) {
    throw new Error("A selfhosted sandbox requires an enrollmentId.");
  }
  if (input.kind !== "selfhosted" && enrollmentId) {
    throw new Error(`A ${input.kind} sandbox must not carry an enrollmentId.`);
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .insert(schema.sandboxes)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          kind: input.kind,
          name: input.name,
          enrollmentId,
        })
        .returning();
      if (!row) {
        throw new Error("Failed to create sandbox");
      }
      return mapSandbox(row);
    },
  );
}

export async function getSandbox(
  db: Database,
  access: string | { accountId: string; workspaceId: string; subjectId: string },
  sandboxId: string,
): Promise<SandboxRecord | null> {
  // Sandbox ids are UUIDs. Anything else (for example a machine's display name)
  // names no sandbox, so answer "not found" rather than failing the uuid cast.
  if (!UUID_PATTERN.test(sandboxId)) return null;
  if (typeof access !== "string") {
    return await withRlsContext(db, access, async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, access.subjectId);
      const [row] = await rawRows<{ value: SandboxRecord | null }>(
        scopedDb,
        sql`select get_scoped_sandbox(
          ${access.accountId}::uuid, ${access.workspaceId}::uuid, ${sandboxId}::uuid
        ) as value`,
      );
      return row?.value ?? null;
    });
  }
  const workspaceId = access;
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sandboxes)
      .where(and(eq(schema.sandboxes.workspaceId, workspaceId), eq(schema.sandboxes.id, sandboxId)))
      .limit(1);
    return row ? mapSandbox(row) : null;
  });
}

/** Exact-turn machine consent can expose one route without exposing the owner's
 * machine list or borrowing their authority for any other resource. */
export async function getSandboxForAttempt(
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
  sandboxId: string,
): Promise<SandboxRecord | null> {
  if (!UUID_PATTERN.test(sandboxId)) return null;
  const projection = await withRlsContext(db, input, async (scopedDb) => {
    await setMachineAttemptSubject(scopedDb, input.subjectId);
    const [row] = await rawRows<{ value: { sandbox: SandboxRecord | null } | null }>(
      scopedDb,
      sql`select get_session_attempt_machine(
        ${input.accountId}::uuid, ${input.workspaceId}::uuid,
        ${input.sessionId}::uuid, ${input.turnId}::uuid,
        ${input.attemptId}::uuid, ${input.executionGeneration}::integer,
        ${sandboxId}::uuid, null, false, true
      ) as value`,
    );
    return row?.value ?? null;
  });
  if (projection) return projection.sandbox;
  return await getSandbox(
    db,
    input.subjectId
      ? { accountId: input.accountId, workspaceId: input.workspaceId, subjectId: input.subjectId }
      : input.workspaceId,
    sandboxId,
  );
}

export async function setMachineAttemptSubject(
  db: Database,
  subjectId: string | null,
): Promise<void> {
  if (subjectId) await setSubjectRlsContext(db, subjectId);
  // A service turn has no human. Explicitly clear any ambient actor rather than
  // borrowing the owner who consented to its machine route.
  await db.execute(sql`select
    set_config('opengeni.subject_id', ${subjectId ?? ""}, true),
    set_config('opengeni.initiating_human_subject_id', ${subjectId ?? ""}, true)
  `);
}

// List a workspace's sandboxes, newest first (the sandboxes_list tool surface).
export async function listSandboxes(db: Database, workspaceId: string): Promise<SandboxRecord[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.sandboxes)
      .where(eq(schema.sandboxes.workspaceId, workspaceId))
      .orderBy(desc(schema.sandboxes.createdAt));
    return rows.map(mapSandbox);
  });
}

// ---- the per-session active-sandbox pointer (epoch-fenced swap) -----------
// The swap itself lives in ./active-sandbox.

// The INVERSE of readActiveSandbox: every session in a workspace whose ACTIVE
// SANDBOX resolves to enrollment X AND that has a RUNNING TURN — i.e. "sessions
// with an active op on machine X". This is the fan-out target set for the
// machine-link session events (a machine's control link changing only concerns the
// sessions actively using it; an idle-machine blip must never spam historical
// sessions). ONE indexed lookup: the query drives from `sandboxes` via the partial
// `sandboxes_enrollment_idx` (enrollment_id WHERE NOT NULL), joins `sessions` on
// the active-sandbox pointer, and keeps only rows with a non-null active_turn_id (a
// running turn). Deliberately a v1 OVER-APPROXIMATION — no per-op tracking table.
export async function sessionsWithActiveOpOnEnrollment(
  db: Database,
  input: { workspaceId: string; enrollmentId: string },
): Promise<Array<{ sessionId: string; activeTurnId: string }>> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        sessionId: schema.sessions.id,
        activeTurnId: schema.sessions.activeTurnId,
      })
      .from(schema.sandboxes)
      .innerJoin(schema.sessions, eq(schema.sessions.activeSandboxId, schema.sandboxes.id))
      .where(
        and(
          eq(schema.sandboxes.workspaceId, input.workspaceId),
          eq(schema.sandboxes.kind, "selfhosted"),
          eq(schema.sandboxes.enrollmentId, input.enrollmentId),
          isNotNull(schema.sessions.activeTurnId),
        ),
      )
      // Stable fan-out order (oldest session first): makes the emission
      // deterministic + replayable, so a per-session emission failure is isolated
      // predictably rather than depending on the planner's row order.
      .orderBy(asc(schema.sessions.createdAt), asc(schema.sessions.id));
    // active_turn_id is non-null by the WHERE guard; the map narrows the type.
    return rows.flatMap((row) =>
      row.activeTurnId ? [{ sessionId: row.sessionId, activeTurnId: row.activeTurnId }] : [],
    );
  });
}

// Read the session's current pointer (the routing proxy re-reads this PER TOOL
// CALL). NULL active_sandbox_id == "use the session's own group sandbox".
export async function readActiveSandbox(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<ActiveSandboxPointer | null> {
  return await withSessionReadRls(db, { workspaceId }, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        activeSandboxId: schema.sessions.activeSandboxId,
        activeEpoch: schema.sessions.activeEpoch,
        workingDir: schema.sessions.workingDir,
      })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    if (!row) {
      return null;
    }
    return {
      activeSandboxId: row.activeSandboxId ?? null,
      activeEpoch: Number(row.activeEpoch),
      workingDir: row.workingDir ?? null,
    };
  });
}
