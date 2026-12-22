import { sql } from "drizzle-orm";
import { type Database, rawRows, setSubjectRlsContext, withRlsContext } from "../database";
import type { EnrollmentRecord } from "./enrollment-rows";
import { setMachineAttemptSubject } from "./sandboxes";

export async function assertPersonalMachineForAttempt(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string | null;
    sessionId: string;
    turnId: string;
    attemptId: string;
    executionGeneration: number;
    enrollmentId: string;
    requireActiveSandbox?: boolean;
  },
): Promise<boolean> {
  return await withRlsContext(db, input, async (scopedDb) => {
    await setMachineAttemptSubject(scopedDb, input.subjectId);
    const [row] = await rawRows<{ authorized: boolean }>(
      scopedDb,
      sql`select assert_session_attempt_personal_machine(
        ${input.accountId}::uuid, ${input.workspaceId}::uuid,
        ${input.sessionId}::uuid, ${input.turnId}::uuid,
        ${input.attemptId}::uuid, ${input.executionGeneration}::integer,
        ${input.enrollmentId}::uuid, ${input.requireActiveSandbox !== false}
      ) as authorized`,
    );
    return row?.authorized === true;
  });
}

/** Resolve one personal Connected Machine's live runner only after the exact
 * accepted attempt and its immutable snapshot/current grant pass pre-use in the
 * same transaction and PostgreSQL snapshot. This is the last DB boundary used
 * immediately before a worker or one-off provider dispatch. */
export async function resolvePersonalMachineConnectionForAttempt(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string | null;
    sessionId: string;
    turnId: string;
    attemptId: string;
    executionGeneration: number;
    enrollmentId: string;
    requireActiveSandbox?: boolean;
  },
): Promise<EnrollmentRecord | null> {
  return (await resolvePersonalMachineRouteForAttempt(db, input))?.liveConnection ?? null;
}

/** Preserve authorized machine metadata while its runner is offline. Admission
 * and liveness are separate: startup may bind the normal offline transport. */
export async function resolvePersonalMachineRouteForAttempt(
  db: Database,
  input: Parameters<typeof resolvePersonalMachineConnectionForAttempt>[1],
): Promise<{ enrollment: EnrollmentRecord; liveConnection: EnrollmentRecord | null } | null> {
  return await withRlsContext(db, input, async (scopedDb) => {
    await setMachineAttemptSubject(scopedDb, input.subjectId);
    const [row] = await rawRows<{ value: EnrollmentRecord | null; live: boolean | null }>(
      scopedDb,
      sql`select machine.value->'enrollment' as value,
          nullif(machine.value->'enrollment'->>'connectionInstanceId', '') is not null
          and nullif(machine.value->'enrollment'->>'connectionLeaseExpiresAt', '')::timestamptz
            > clock_timestamp() as live
        from get_session_attempt_machine(
            ${input.accountId}::uuid, ${input.workspaceId}::uuid,
            ${input.sessionId}::uuid, ${input.turnId}::uuid,
            ${input.attemptId}::uuid, ${input.executionGeneration}::integer,
            null, ${input.enrollmentId}::uuid, ${input.requireActiveSandbox !== false}, false
        ) machine(value)
        limit 1`,
    );
    if (!row?.value) return null;
    return { enrollment: row.value, liveConnection: row.live ? row.value : null };
  });
}

export async function authorizePersonalMachineForAttempt(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    executionGeneration: number;
    enrollmentId: string;
    requireActiveSandbox?: boolean;
  },
): Promise<boolean> {
  return await withRlsContext(db, input, async (scopedDb) => {
    await setSubjectRlsContext(scopedDb, input.subjectId);
    await scopedDb.execute(sql`select set_config(
      'opengeni.initiating_human_subject_id', ${input.subjectId}, true
    )`);
    const [row] = await rawRows<{ authorized: boolean }>(
      scopedDb,
      sql`select authorize_session_attempt_personal_machine(
        ${input.accountId}::uuid, ${input.workspaceId}::uuid,
        ${input.sessionId}::uuid, ${input.turnId}::uuid,
        ${input.attemptId}::uuid, ${input.executionGeneration}::integer,
        ${input.enrollmentId}::uuid
      ) and assert_session_attempt_personal_machine(
        ${input.accountId}::uuid, ${input.workspaceId}::uuid,
        ${input.sessionId}::uuid, ${input.turnId}::uuid,
        ${input.attemptId}::uuid, ${input.executionGeneration}::integer,
        ${input.enrollmentId}::uuid, ${input.requireActiveSandbox !== false}
      ) as authorized`,
    );
    return row?.authorized === true;
  });
}
