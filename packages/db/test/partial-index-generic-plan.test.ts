import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  type Database,
  listTurnCodemodeApprovals,
  withRlsContext,
} from "../src";
import { readTurnBudgetTx } from "../src/codemode-turn-budget";
import { rawRows } from "../src/database";
import {
  backgroundCommandActivityForSessions,
  listSessionBackgroundCommands,
} from "../src/session-background-commands/commands";
import { settleInterruptedCodemodeCallsInTransaction } from "../src/session-tool-call-settlement";

// These reads look for a few open rows among many finished ones and rely on a
// partial index for it. In a prepared statement's reusable (generic) plan,
// PostgreSQL uses such an index only when the states are written in the
// statement. A bound state makes it read the turn's or the chat's whole
// history, which grows with every call. Each case runs the real function with
// generic plans forced and counts the rows it fetched.

const FINISHED = 2_000;
const MOST_ROWS = 50;

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let scope: { accountId: string; workspaceId: string; sessionId: string; turnId: string };

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("partial-index-generic-plan");
  if (!acquired) throw new Error("PostgreSQL application-role plan fixture unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2 });
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Partial index plans",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Partial index plans",
    subjectId: `partial-index-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none" as const,
  });
  scope = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    turnId: crypto.randomUUID(),
  };
  // A long turn's history, written by the disposable harness administrator with
  // writer triggers and foreign keys off.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    const digest = "a".repeat(64);
    const attemptId = crypto.randomUUID();
    await tx`
      insert into session_attempt_codemode_calls (
        operation_id, account_id, workspace_id, session_id, turn_id, attempt_id,
        execution_generation, catalog_digest, request_digest, server_id, tool_name, arguments,
        caller_subject_id, state, durable_approval, claim_id, claimed_at, claim_expires_at,
        execution_started_at, result, completed_at
      ) select gen_random_uuid(), ${scope.accountId}::uuid, ${scope.workspaceId}::uuid,
        ${scope.sessionId}::uuid, ${scope.turnId}::uuid, ${attemptId}::uuid, 1, ${digest},
        ${digest}, 'docs', 'search', '{}'::jsonb, 'agent:test', 'completed', true,
        gen_random_uuid(), now(), now(), now(), '{}'::jsonb, now()
      from generate_series(1, ${FINISHED})`;
    await tx`
      insert into session_attempt_codemode_calls (
        operation_id, account_id, workspace_id, session_id, turn_id, attempt_id,
        execution_generation, catalog_digest, request_digest, server_id, tool_name, arguments,
        caller_subject_id, state, durable_approval
      ) select gen_random_uuid(), ${scope.accountId}::uuid, ${scope.workspaceId}::uuid,
        ${scope.sessionId}::uuid, ${scope.turnId}::uuid, ${attemptId}::uuid, 1, ${digest},
        ${digest}, 'docs', 'search', '{}'::jsonb, 'agent:test', 'queued', true
      from generate_series(1, 3)`;
    const command = (state: "exited" | "running", count: number) => tx`
      insert into session_background_commands (
        id, account_id, workspace_id, session_id, provider, state, control_workspace_id,
        enrollment_id, connection_instance_id, op_id, exit_code, settlement_reason, settled_at
      ) select command.id, ${scope.accountId}::uuid, ${scope.workspaceId}::uuid,
        ${scope.sessionId}::uuid, 'connected_machine', ${state}, ${scope.workspaceId}::uuid,
        gen_random_uuid(), 'launch', command.id::text,
        ${state === "exited" ? 0 : null}::integer,
        ${state === "exited" ? "process_exit" : null}::text,
        ${state === "exited" ? new Date().toISOString() : null}::timestamptz
      from (select gen_random_uuid() as id from generate_series(1, ${count})) command`;
    await command("exited", FINISHED);
    await command("running", 2);
  });
  await shared.admin`analyze session_attempt_codemode_calls`;
  await shared.admin`analyze session_background_commands`;
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

/** Runs `read` with generic plans forced; returns its answer and the rows of `table` it fetched. */
async function fetching<T>(table: string, read: (tx: Database) => Promise<T>) {
  return await withRlsContext(client.db, scope, async (tx) => {
    await tx.execute(sql`set local plan_cache_mode = force_generic_plan`);
    const fetched = async () => {
      const [row] = await rawRows<{ rows: string }>(
        tx,
        sql`select seq_tup_read + coalesce(idx_tup_fetch, 0) as rows
          from pg_stat_xact_user_tables where relname = ${table}`,
      );
      return Number(row!.rows);
    };
    const before = await fetched();
    const answer = await read(tx);
    return { answer, rows: (await fetched()) - before };
  });
}

test("the turn's Code Mode budget reads only unsettled calls", async () => {
  const { answer, rows } = await fetching("session_attempt_codemode_calls", (tx) =>
    readTurnBudgetTx(tx, scope, "exclusive"),
  );
  expect(answer).toBe("fits");
  expect(rows).toBeLessThan(MOST_ROWS);
});

test("listing a turn's programmatic approvals reads only unsettled calls", async () => {
  const { answer, rows } = await fetching("session_attempt_codemode_calls", (tx) =>
    listTurnCodemodeApprovals(tx, scope),
  );
  expect(answer).toHaveLength(3);
  expect(rows).toBeLessThan(MOST_ROWS);
});

test("counting and listing a chat's running commands reads only running ones", async () => {
  const counted = await fetching("session_background_commands", (tx) =>
    backgroundCommandActivityForSessions(tx, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      sessionIds: [scope.sessionId],
    }),
  );
  expect(counted.answer.get(scope.sessionId)?.count).toBe(2);
  expect(counted.rows).toBeLessThan(MOST_ROWS);
  const listed = await fetching("session_background_commands", (tx) =>
    listSessionBackgroundCommands(tx, { ...scope, activeOnly: true }),
  );
  expect(listed.answer).toHaveLength(2);
  expect(listed.rows).toBeLessThan(MOST_ROWS);
});

test("settling a turn's open Code Mode calls reads only those", async () => {
  const { rows } = await fetching("session_attempt_codemode_calls", (tx) =>
    settleInterruptedCodemodeCallsInTransaction(tx, {
      ...scope,
      reason: "turn_cancelled",
      now: new Date(),
    }),
  );
  expect(rows).toBeLessThan(MOST_ROWS);
  const left = await shared.admin`select count(*)::int as open
    from session_attempt_codemode_calls where turn_id = ${scope.turnId}::uuid and state = 'queued'`;
  expect(left[0]!.open).toBe(0);
});
