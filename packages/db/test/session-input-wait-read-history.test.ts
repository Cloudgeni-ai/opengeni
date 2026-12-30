import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { and, eq, sql } from "drizzle-orm";
import { bootstrapWorkspace, createDb, createSession, withWorkspaceSubjectRls } from "../src";
import * as schema from "../src/schema";
import { childIdleResultDedupeKey } from "../src/session-meaningful-events";
import {
  currentSessionInputWaitTurnsQuery,
  sessionInputWaitDecidingTurnSql,
} from "../src/sessions/input-wait-state";
import { sqlParameterLiteral } from "./helpers/sql-literal";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-input-wait-read-history");
  if (!acquired) throw new Error("PostgreSQL application-role fixture unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Answer = { childSessionId: string; sequence: number; attemptId: string };
type Turn = {
  id: string;
  attemptId: string;
  attemptCompleted: boolean;
  finishedAt: number;
  consumedChildAnswers: Answer[];
  codemodeChildAnswerReads: Answer[];
};
type Result = { child: string; episode: number; state: string; finalAnswer: FinalAnswer };
type FinalAnswer = {
  sequence: number;
  goalContinuations?: { sequence: number }[];
  omittedSequences?: number[];
  text?: string;
};
type Grant = { accountId: string; workspaceId: string; subjectId: string };

async function workspace(): Promise<Grant> {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Input wait reads",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Input wait reads",
    subjectId: `input-wait-reads-${suffix}`,
  });
  return access.workspaceGrants[0]! as Grant;
}

/** Stores a chat of finished person turns and the results its children sent. */
async function chat(grant: Grant, turns: Turn[], results: Result[]): Promise<string> {
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none" as const,
  });
  const rows = results.map(({ child, episode, state, finalAnswer }) => ({
    child,
    state,
    key: childIdleResultDedupeKey(child, episode),
    payload: { type: "child_terminal_result", childSessionId: child, status: "idle", finalAnswer },
  }));
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into session_turns (
        id, account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
        status, source, position, prompt, model, reasoning_effort, latency_mode,
        sandbox_backend, resources, tools, metadata, started_at, finished_at
      ) select (turn ->> 'id')::uuid, ${grant.accountId}::uuid, ${grant.workspaceId}::uuid,
        ${session.id}::uuid, gen_random_uuid(), ${`session-${session.id}`}, 'completed', 'user',
        position, 'turn', 'test-model', 'medium', 'standard', 'none', '[]'::jsonb, '[]'::jsonb,
        jsonb_build_object('consumedChildAnswers', turn -> 'consumedChildAnswers',
          'codemodeChildAnswerReads', turn -> 'codemodeChildAnswerReads'),
        now() - interval '1 day', now() - interval '1 day'
          + make_interval(secs => (turn ->> 'finishedAt')::int)
      from jsonb_array_elements(${JSON.stringify(turns)}::text::jsonb)
        with ordinality as listed(turn, position)`;
    await tx`
      insert into session_turn_attempts (
        id, account_id, workspace_id, session_id, turn_id, execution_generation, state, outcome,
        temporal_workflow_id, temporal_workflow_run_id, temporal_activity_id,
        verified_control_revision, authority_epoch, authority_visibility, mcp_approval_policies,
        closed_at
      ) select (turn ->> 'attemptId')::uuid, ${grant.accountId}::uuid, ${grant.workspaceId}::uuid,
        ${session.id}::uuid, (turn ->> 'id')::uuid, 1, 'closed',
        case when (turn ->> 'attemptCompleted')::boolean then 'completed' else 'failed' end,
        'workflow', 'run', turn ->> 'attemptId', 0, 1, 'workspace_shared', '{}'::jsonb, now()
      from jsonb_array_elements(${JSON.stringify(turns)}::text::jsonb) turn`;
    await tx`
      insert into session_system_updates (
        account_id, workspace_id, session_id, kind, source_id, dedupe_key, summary, state, payload
      ) select ${grant.accountId}::uuid, ${grant.workspaceId}::uuid, ${session.id}::uuid,
        'child_terminal_result', result ->> 'child', result ->> 'key', 'fixture',
        result ->> 'state', result -> 'payload'
      from jsonb_array_elements(${JSON.stringify(rows)}::text::jsonb) result`;
  });
  return session.id;
}

const answersOf = (turn: Turn) => [...turn.consumedChildAnswers, ...turn.codemodeChildAnswerReads];

/** The rule in plain steps: a turn that finished at or after the declaring one
 * read a part of a superseded result that no completed attempt had read when
 * the declaring turn finished. */
function decides(turn: Turn, declaring: Turn, turns: Turn[], results: Result[]): boolean {
  if (turn.id === declaring.id) return true;
  if (turn.finishedAt < declaring.finishedAt) return false;
  const same = (a: Answer, b: Answer) =>
    a.childSessionId === b.childSessionId && a.sequence === b.sequence;
  return answersOf(turn).some(
    (answer) =>
      results.some(
        ({ child, state, finalAnswer }) =>
          state === "superseded" &&
          child === answer.childSessionId &&
          [
            finalAnswer.sequence,
            ...(finalAnswer.goalContinuations ?? []).map((continuation) => continuation.sequence),
            ...(finalAnswer.omittedSequences ?? []),
          ].includes(answer.sequence),
      ) &&
      !turns.some(
        (earlier) =>
          earlier.finishedAt <= declaring.finishedAt &&
          earlier.attemptCompleted &&
          answersOf(earlier).some(
            (known) => same(known, answer) && known.attemptId === earlier.attemptId,
          ),
      ),
  );
}

test("generated histories: the turns that decide a wait follow the rule", async () => {
  let seed = 20261230;
  const below = (limit: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed >> 8) % limit;
  };
  const parts = [1, 2, 9, 10, 11, 100];
  const part = () => parts[below(parts.length)]!;
  const grant = await workspace();
  let byReading = 0;
  let compared = 0;
  for (let history = 0; history < 40; history += 1) {
    const children = Array.from({ length: 1 + below(3) }, () => crypto.randomUUID());
    const child = () => children[below(children.length)]!;
    const turns: Turn[] = [];
    for (let position = 0; position < 3 + below(7); position += 1) {
      const attemptId = crypto.randomUUID();
      const answers = (count: number): Answer[] =>
        Array.from({ length: count }, () => ({
          childSessionId: child(),
          sequence: part(),
          attemptId: below(4) === 0 ? (turns[0]?.attemptId ?? "not-an-id") : attemptId,
        }));
      turns.push({
        id: crypto.randomUUID(),
        attemptId,
        attemptCompleted: below(3) > 0,
        // Few distinct times, so turns also finish at the same moment.
        finishedAt: below(8),
        consumedChildAnswers: answers(below(3)),
        codemodeChildAnswerReads: answers(below(4) === 0 ? 1 : 0),
      });
    }
    const results = new Map<string, Result>();
    for (let count = below(12); count > 0; count -= 1) {
      const result: Result = {
        child: child(),
        episode: part() * (below(4) === 0 ? 10_000_000 : 1),
        state: below(4) === 0 ? "pending" : "superseded",
        finalAnswer: {
          sequence: part(),
          ...(below(3) === 0 ? { goalContinuations: [{ sequence: part() }] } : {}),
          ...(below(3) === 0 ? { omittedSequences: [part(), part()] } : {}),
        },
      };
      results.set(`${result.child}:${result.episode}`, result);
    }
    const sent = [...results.values()];
    const sessionId = await chat(grant, turns, sent);
    await withWorkspaceSubjectRls(client.db, grant.workspaceId, grant.subjectId, async (tx) => {
      const table = schema.sessionTurns;
      for (const declaring of turns) {
        const rows = await tx
          .select({
            id: table.id,
            decides: sql<boolean>`coalesce(${sessionInputWaitDecidingTurnSql(table, declaring.id)}, false)`,
          })
          .from(table)
          .where(and(eq(table.workspaceId, grant.workspaceId), eq(table.sessionId, sessionId)));
        const expected = turns
          .filter((turn) => decides(turn, declaring, turns, sent))
          .map((turn) => turn.id);
        expect(
          rows
            .filter((row) => row.decides)
            .map((row) => row.id)
            .sort(),
        ).toEqual([...expected].sort());
        compared += rows.length;
        byReading += expected.length - 1;
      }
    });
  }
  // The histories exercise both outcomes, not only the declaring turn.
  expect(byReading).toBeGreaterThan(50);
  expect(compared).toBeGreaterThan(byReading * 3);
});

test("a wait behind many reading turns and superseded results stays cheap", async () => {
  const grant = await workspace();
  const childCount = 20;
  const history = (turnCount: number, resultCount: number) => {
    const children = Array.from({ length: childCount }, () => crypto.randomUUID());
    const turns = Array.from({ length: turnCount + 1 }, (_, position): Turn => {
      const attemptId = crypto.randomUUID();
      return {
        id: crypto.randomUUID(),
        attemptId,
        attemptCompleted: true,
        finishedAt: position,
        // The first turn declared the wait. Later ones read unrelated answers.
        consumedChildAnswers:
          position === 0
            ? []
            : [
                {
                  childSessionId: children[position % childCount]!,
                  sequence: 999_999,
                  attemptId,
                },
              ],
        codemodeChildAnswerReads: [],
      };
    });
    const results = Array.from({ length: resultCount }, (_, index) => ({
      child: children[index % childCount]!,
      episode: index + 1,
      state: "superseded",
      finalAnswer: { sequence: index + 1, text: "answer ".repeat(150) },
    }));
    return { turns, results };
  };
  // Other chats of the workspace share its indexes.
  for (let other = 0; other < 3; other += 1) {
    const { turns, results } = history(20, 1_000);
    await chat(grant, turns, results);
  }
  const { turns, results } = history(100, 2_000);
  const sessionId = await chat(grant, turns, results);
  await shared.admin`update sessions set input_wait_turn_id = ${turns[0]!.id}::uuid,
    input_wait_until = now() + interval '1 hour', input_wait_reason = 'fixture',
    input_wait_set_at = now() where id = ${sessionId}::uuid`;
  await shared.admin`vacuum analyze session_turns`;
  await shared.admin`vacuum analyze session_system_updates`;
  for (const mode of ["force_generic_plan", "force_custom_plan"] as const) {
    await withWorkspaceSubjectRls(client.db, grant.workspaceId, grant.subjectId, async (tx) => {
      const query = currentSessionInputWaitTurnsQuery(tx, grant.workspaceId, [sessionId]);
      expect(await query).toEqual([{ id: sessionId, turnId: turns[0]!.id }]);
      const { sql: text, params } = query.toSQL();
      await tx.execute(sql.raw(`set local plan_cache_mode = ${mode}`));
      await tx.execute(sql.raw(`prepare input_wait_reads as ${text}`));
      const [explained] = await tx.execute(
        sql.raw(
          `explain (analyze, buffers, format json) execute input_wait_reads(${params
            .map(sqlParameterLiteral)
            .join(", ")})`,
        ),
      );
      await tx.execute(sql.raw("deallocate input_wait_reads"));
      const plan = explained!["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>;
      const root = plan[0]!.Plan;
      const buffers =
        Number(root["Shared Hit Blocks"] ?? 0) + Number(root["Shared Read Blocks"] ?? 0);
      // One check per turn read every result for each of them: 441,217 blocks.
      if (buffers >= 20_000) console.error("input wait read plan", mode, JSON.stringify(plan));
      expect(buffers).toBeLessThan(20_000);
      expect(JSON.stringify(plan)).toContain("session_system_updates_dedupe_uq");
    });
  }
});

/** Rows every plan node produced or discarded, over all its loops. */
function rowsProcessed(node: Record<string, unknown>): number {
  const perLoop = [
    "Actual Rows",
    "Rows Removed by Filter",
    "Rows Removed by Join Filter",
    "Rows Removed by Index Recheck",
  ].reduce((total, key) => total + Number(node[key] ?? 0), 0);
  const children = (node.Plans ?? []) as Array<Record<string, unknown>>;
  return children.reduce(
    (total, child) => total + rowsProcessed(child),
    perLoop * Number(node["Actual Loops"] ?? 1),
  );
}

test("many reading turns before and after a wait do not multiply each other", async () => {
  const grant = await workspace();
  const childCount = 20;
  const readingTurns = 1_000;
  const answersPerTurn = 4;
  const children = Array.from({ length: childCount }, () => crypto.randomUUID());
  // The turn in the middle declared the wait. Those after it reread exactly
  // what those before it had read, so the wait still holds.
  const turns = Array.from({ length: readingTurns * 2 + 1 }, (_, position): Turn => {
    const attemptId = crypto.randomUUID();
    const reader = position < readingTurns ? position : position - readingTurns - 1;
    return {
      id: crypto.randomUUID(),
      attemptId,
      attemptCompleted: true,
      finishedAt: position,
      consumedChildAnswers:
        position === readingTurns
          ? []
          : Array.from({ length: answersPerTurn }, (_answer, index) => {
              const part = reader * answersPerTurn + index;
              return {
                childSessionId: children[part % childCount]!,
                sequence: part + 1,
                attemptId,
              };
            }),
      codemodeChildAnswerReads: [],
    };
  });
  const results = Array.from({ length: 5_000 }, (_, index) => ({
    child: children[index % childCount]!,
    episode: index + 1,
    state: "superseded",
    finalAnswer: { sequence: index + 1 },
  }));
  const sessionId = await chat(grant, turns, results);
  const declaring = turns[readingTurns]!;
  await shared.admin`update sessions set input_wait_turn_id = ${declaring.id}::uuid,
    input_wait_until = now() + interval '1 hour', input_wait_reason = 'fixture',
    input_wait_set_at = now() where id = ${sessionId}::uuid`;
  await shared.admin`vacuum analyze session_turns`;
  await shared.admin`vacuum analyze session_turn_attempts`;
  await shared.admin`vacuum analyze session_system_updates`;
  for (const mode of ["force_generic_plan", "force_custom_plan"] as const) {
    await withWorkspaceSubjectRls(client.db, grant.workspaceId, grant.subjectId, async (tx) => {
      const query = currentSessionInputWaitTurnsQuery(tx, grant.workspaceId, [sessionId]);
      expect(await query).toEqual([{ id: sessionId, turnId: declaring.id }]);
      const { sql: text, params } = query.toSQL();
      await tx.execute(sql.raw(`set local plan_cache_mode = ${mode}`));
      await tx.execute(sql.raw(`prepare input_wait_both_sides as ${text}`));
      const [explained] = await tx.execute(
        sql.raw(
          `explain (analyze, format json) execute input_wait_both_sides(${params
            .map(sqlParameterLiteral)
            .join(", ")})`,
        ),
      );
      await tx.execute(sql.raw("deallocate input_wait_both_sides"));
      const [plan] = explained!["QUERY PLAN"] as Array<Record<string, unknown>>;
      const rows = rowsProcessed(plan!.Plan as Record<string, unknown>);
      // Block counts hide this: comparing each earlier answer with each awaited
      // part reads no more blocks, but far more rows.
      expect(rows).toBeLessThan(1_000_000);
    });
  }
}, 60_000);
