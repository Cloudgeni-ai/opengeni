/** Write amplification of a session event append, per event.
 * bun packages/db/test/session-event-append-writes.bench.ts [events=400]
 * Uses only the disposable PostgreSQL fixture, never a live application database.
 *
 * Appends `events` events one statement at a time through the real writers
 * (a generic semantic append, a turn attempt's semantic append, and a raw
 * delta for reference) and reports, per event: time, WAL bytes, updates of the
 * `sessions` row and how many of them were HOT, updates of the event cursor,
 * and the index tuples written (every insert and every non-HOT update writes
 * one entry into each index of its table). Run it on a checkout before and
 * after a migration to compare; nothing else should use the PostgreSQL
 * instance meanwhile, since the WAL position is instance-wide.
 */
import { acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  appendSessionEvents,
  appendSessionEventsForTurnAttempt,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
} from "../src";
import { submitTestHumanPrompt } from "../../../test/integration/helpers/session-control";

const events = Number(process.argv[2] ?? 400);
if (!Number.isInteger(events) || events < 1 || events > 100_000)
  throw new Error("Expected 1..100000 events");

const TABLES = ["sessions", "session_event_cursors", "session_events"] as const;
type Counters = Record<(typeof TABLES)[number], { ins: number; upd: number; hot: number }>;

const shared = await acquireSharedTestDatabase("session-event-append-writes-bench");
if (!shared) throw new Error("Real PostgreSQL is required");
try {
  const indexes = Object.fromEntries(
    (
      await shared.admin<Array<{ table: string; count: number }>>`
        select c.relname as table, count(i.indexrelid)::int as count
        from pg_class c left join pg_index i on i.indrelid = c.oid
        where c.relname in ${shared.admin([...TABLES])}
          and c.relnamespace = current_schema()::regnamespace
        group by c.relname`
    ).map((row) => [row.table, row.count]),
  ) as Record<(typeof TABLES)[number], number>;
  const counters = async (): Promise<Counters> => {
    const rows = await shared.admin<
      Array<{ table: (typeof TABLES)[number]; ins: number; upd: number; hot: number }>
    >`
      select relname as table, n_tup_ins::int as ins, n_tup_upd::int as upd,
        n_tup_hot_upd::int as hot
      from pg_stat_user_tables
      where relname in ${shared.admin([...TABLES])} and schemaname = current_schema()`;
    return Object.fromEntries(rows.map(({ table, ...rest }) => [table, rest])) as Counters;
  };
  // Statistics reach the shared view when a backend flushes them (at the
  // latest when it exits), so each case closes its own client and waits for
  // the counters to settle.
  const settled = async () => {
    let previous = JSON.stringify(await counters());
    for (;;) {
      await Bun.sleep(1_200);
      const current = JSON.stringify(await counters());
      if (current === previous) return JSON.parse(current) as Counters;
      previous = current;
    }
  };
  const walPosition = async () =>
    BigInt(
      (
        await shared.admin<
          Array<{ bytes: string }>
        >`select (pg_current_wal_lsn() - '0/0'::pg_lsn)::text as bytes`
      )[0]!.bytes,
    );

  const prepare = async () => {
    const client = createDb(shared.appUrl);
    const suffix = crypto.randomUUID();
    const subjectId = `subject-${suffix}`;
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "bench",
      accountExternalId: suffix,
      accountName: "Bench",
      workspaceExternalSource: "bench",
      workspaceExternalId: suffix,
      workspaceName: "Bench",
      subjectId,
    });
    const grant = access.workspaceGrants[0]!;
    const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId!, subjectId };
    const session = await createSession(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      initialMessage: "Bench",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    return { client, scope, sessionId: session.id };
  };

  const cases: Array<{
    name: string;
    run: (
      prepared: Awaited<ReturnType<typeof prepare>>,
    ) => Promise<(index: number) => Promise<void>>;
  }> = [
    {
      name: "generic semantic append (session.route.reconciled)",
      run:
        async ({ client, scope, sessionId }) =>
        async (index) => {
          await appendSessionEvents(client.db, scope.workspaceId, sessionId, [
            { type: "session.route.reconciled", payload: { index } },
          ]);
        },
    },
    {
      name: "turn attempt semantic append (agent.message.completed)",
      run: async ({ client, scope, sessionId }) => {
        await submitTestHumanPrompt(client.db, {
          ...scope,
          sessionId,
          text: "Bench",
          resources: [],
          tools: [],
          reasoningEffortFallback: "medium",
        });
        const attemptId = crypto.randomUUID();
        const claim = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
          sessionId,
          attemptId,
          dispatchId: crypto.randomUUID(),
          workflowId: `session-${sessionId}`,
          workflowRunId: crypto.randomUUID(),
          trigger: { kind: "next" },
        });
        if (claim.action !== "claimed") throw new Error(`claim failed: ${claim.action}`);
        return async (index) => {
          const result = await appendSessionEventsForTurnAttempt(
            client.db,
            scope.workspaceId,
            sessionId,
            claim.turn.id,
            claim.turn.executionGeneration,
            attemptId,
            [{ type: "agent.message.completed", payload: { text: `answer ${index}` } }],
          );
          if (!result.accepted) throw new Error("attempt append was refused");
        };
      },
    },
    {
      name: "raw delta append (agent.message.delta), reference",
      run:
        async ({ client, scope, sessionId }) =>
        async (index) => {
          await appendSessionEvents(client.db, scope.workspaceId, sessionId, [
            { type: "agent.message.delta", payload: { text: `fragment ${index}` } },
          ]);
        },
    },
  ];

  const perEvent = (value: number | bigint) => (Number(value) / events).toFixed(2);
  for (const entry of cases) {
    const prepared = await prepare();
    const append = await entry.run(prepared);
    await append(-1);
    await prepared.client.close();
    const measured = await prepare();
    const measuredAppend = await entry.run(measured);
    const before = await settled();
    const walBefore = await walPosition();
    const took: number[] = [];
    for (let index = 0; index < events; index += 1) {
      const startedAt = performance.now();
      await measuredAppend(index);
      took.push(performance.now() - startedAt);
    }
    const walAfter = await walPosition();
    await measured.client.close();
    const after = await settled();
    const delta = (table: (typeof TABLES)[number]) => ({
      ins: after[table].ins - before[table].ins,
      upd: after[table].upd - before[table].upd,
      hot: after[table].hot - before[table].hot,
    });
    const sessions = delta("sessions");
    const cursors = delta("session_event_cursors");
    const indexTuples = TABLES.reduce((total, table) => {
      const { ins, upd, hot } = delta(table);
      return total + (ins + upd - hot) * indexes[table];
    }, 0);
    console.log(
      JSON.stringify({
        case: entry.name,
        events,
        medianMs: [...took].sort((a, b) => a - b)[Math.floor(events / 2)]!.toFixed(2),
        walBytesPerEvent: perEvent(walAfter - walBefore),
        sessionsUpdatesPerEvent: perEvent(sessions.upd),
        sessionsHotRatio: sessions.upd ? (sessions.hot / sessions.upd).toFixed(3) : null,
        cursorUpdatesPerEvent: perEvent(cursors.upd),
        cursorHotRatio: cursors.upd ? (cursors.hot / cursors.upd).toFixed(3) : null,
        indexTuplesPerEvent: perEvent(indexTuples),
        indexes,
      }),
    );
  }
} finally {
  await shared.release();
}
