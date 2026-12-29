import postgres from "postgres";
import { acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import { bootstrapWorkspace, createDb, createSession } from "../../packages/db/src/index";
import { createSessionListChangeSource } from "../../packages/db/src/session-list-notifications";

// Commit throughput of writes that change what a session list shows, on a
// real PostgreSQL (migration 2018). Each writer owns one session and commits
// `updated_at = clock_timestamp()` (a listed column, so the list trigger
// fires) in a loop:
//   direct    no pump registered: the trigger notifies in the writer's
//             transaction, as before migration 2018;
//   pumped    a notification listener drains (production defaults): the
//             trigger queues the hint and the pump sends it after commit;
//   unlisted  the same writers change an unlisted column: no hint at all,
//             the ceiling without the list trigger.
// Point OPENGENI_TEST_PG_URL at a server with the default settings (fsync and
// synchronous_commit on), so each commit flushes WAL, which a notifying
// transaction does while holding the database-wide notify lock. The shared
// test container runs with fsync off and would give faster numbers.
//
//   OPENGENI_TEST_PG_URL=… BENCH_WRITERS=32 BENCH_SECONDS=8 bun scripts/operator/bench-session-list-hints.ts
const writers = Number(process.env.BENCH_WRITERS ?? 32);
const seconds = Number(process.env.BENCH_SECONDS ?? 8);
const rounds = Number(process.env.BENCH_ROUNDS ?? 2);
// A database before migration 2018 (to measure it) runs only direct,unlisted.
const modes = (process.env.BENCH_MODES ?? "direct,pumped,unlisted").split(",") as Array<
  "direct" | "pumped" | "unlisted"
>;

const shared = await acquireSharedTestDatabase("session-list-hints-bench");
if (!shared) throw new Error("Real PostgreSQL required");
const client = createDb(shared.appUrl);
const id = crypto.randomUUID();
const access = await bootstrapWorkspace(client.db, {
  accountExternalSource: "bench",
  accountExternalId: id,
  accountName: "List hint bench",
  workspaceExternalSource: "bench",
  workspaceExternalId: id,
  workspaceName: "List hint bench",
  subjectId: `bench:${id}`,
});
const grant = access.workspaceGrants[0]!;
const sessionIds: string[] = [];
for (let i = 0; i < writers; i++) {
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: `Bench ${i}`,
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    resources: [],
    metadata: {},
  });
  sessionIds.push(session.id);
}
const pool = postgres(shared.adminUrl, { max: writers, prepare: true, onnotice: () => {} });
const listener = postgres(shared.adminUrl, { max: 1 });
let hints = 0;
const hinted = new Set<string>();
await listener.listen("opengeni_session_lists", (payload) => {
  const change = JSON.parse(payload) as { sessionId?: string | null };
  if (change.sessionId) hinted.add(change.sessionId);
  hints++;
});

async function measure(mode: "direct" | "pumped" | "unlisted") {
  const source =
    mode === "pumped"
      ? createSessionListChangeSource(shared!.appUrl, { reconnectDelayMs: 50 })
      : null;
  const release = source?.subscribe(() => {});
  if (source) {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [row] = await pool<{ live: number }[]>`
        select count(*)::int as live from session_list_hint_pumps where alive_until > clock_timestamp()`;
      if (row!.live > 0) break;
      if (Date.now() > deadline) throw new Error("pump did not register");
      await Bun.sleep(10);
    }
  }
  hints = 0;
  hinted.clear();
  let commits = 0;
  const until = performance.now() + seconds * 1000;
  await Promise.all(
    sessionIds.map(async (sessionId) => {
      while (performance.now() < until) {
        if (mode === "unlisted")
          await pool`update sessions set metadata = jsonb_set(metadata, '{bench}', to_jsonb(clock_timestamp()))
            where id = ${sessionId}`;
        else await pool`update sessions set updated_at = clock_timestamp() where id = ${sessionId}`;
        commits++;
      }
    }),
  );
  release?.();
  // A closing pump sends what is still queued.
  await source?.close();
  const marker = crypto.randomUUID();
  await pool`select pg_notify('opengeni_session_lists', ${JSON.stringify({ sessionId: marker })})`;
  for (let i = 0; i < 500 && !hinted.has(marker); i++) await Bun.sleep(10);
  hinted.delete(marker);
  hints--;
  const [left] = await pool<{ queued: number }[]>`
    select coalesce((xpath('/row/c/text()',
      query_to_xml('select count(*) as c from session_list_hint_outbox', false, true, '')))[1]::text::int, 0)
      as queued where to_regclass('session_list_hint_outbox') is not null
    union all select 0 where to_regclass('session_list_hint_outbox') is null`;
  console.log(
    `${mode.padEnd(8)} ${Math.round(commits / seconds)
      .toString()
      .padStart(6)} commits/s  ${hints.toString().padStart(7)} hints  ` +
      `${hinted.size}/${mode === "unlisted" ? 0 : writers} sessions hinted  ${left!.queued} left queued`,
  );
}

console.log(
  `${(await pool<{ version: string }[]>`select version()`)[0]!.version.split(" on ")[0]}, ${writers} writers, ${seconds} s per run`,
);
for (let round = 0; round < rounds; round++) {
  for (const mode of modes) await measure(mode);
}
await listener.end();
await pool.end();
await client.close();
await shared.release();
