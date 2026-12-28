// Migration 1899 marks the open requests that nothing can settle any more:
// requests of turns that already finished, and of attempts that lost their
// worker. It runs as the production migration owner (NOSUPERUSER NOBYPASSRLS),
// for whom FORCE ROW LEVEL SECURITY hides every row outside an owner window,
// so a backfill outside one would mark nothing and still succeed.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  advanceWorkspaceGeneration,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  initializeSessionStartAtomically,
} from "../src/index";
import { migrate } from "../src/migrate";
import { dropAgentTaskStandIns, standInAgentTasks } from "./fixtures/before-agent-tasks";

const migration = "1899_orphaned_requests_of_finished_turns.sql";
const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let owned: OwnerMigratedTestDatabase | null = null;
let client: ReturnType<typeof createDb> | null = null;
let prefix: string | null = null;
const requests: Record<string, string> = {};

/** One session whose running turn admitted one request on a warm box. The
 * caller then leaves the turn and attempt in the shape under test, as the
 * release before 1899 left them. */
async function openRequest(label: string) {
  const admin = owned!.admin;
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values (${label}) returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, ${label}) returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const ids = { accountId: account!.id, workspaceId: workspace!.id };
  const db = client!.db;
  const session = await createSession(db, {
    ...ids,
    initialMessage: label,
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(db, {
    ...ids,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(db, ids.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `backfill-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`fixture turn not claimed: ${claim.reason}`);
  const holderId = `turn-attempt:${attemptId}`;
  const instanceId = `box-${crypto.randomUUID()}`;
  const [lease] = await admin<{ id: string }[]>`
    insert into sandbox_leases (account_id, workspace_id, sandbox_group_id, liveness, refcount,
      turn_holders, viewer_holders, instance_id, backend, lease_epoch, resume_backend_id,
      resume_state, expires_at)
    values (${ids.accountId}, ${ids.workspaceId}, ${session.sandboxGroupId}, 'warm', 1, 1, 0,
      ${instanceId}, 'compute', 1, 'compute',
      ${JSON.stringify({ backendId: "compute", sessionState: { providerState: { sandboxId: instanceId } } })}::text::jsonb,
      now() + interval '10 minutes')
    returning id`;
  await admin`insert into sandbox_lease_holders
    (account_id, lease_id, workspace_id, kind, holder_id, subject_id, last_heartbeat_at)
    values (${ids.accountId}, ${lease!.id}, ${ids.workspaceId}, 'turn', ${holderId},
      ${session.id}, now())`;
  const request = await advanceWorkspaceGeneration(db, {
    ...ids,
    sessionId: session.id,
    turnId: claim.turn.id,
    executionGeneration: claim.turn.executionGeneration,
    attemptId,
    holderId,
    sandboxGroupId: session.sandboxGroupId,
    expectedEpoch: 1,
    expectedInstanceId: instanceId,
    operation: "execCommand",
    routeKind: "home",
    routeTargetId: null,
    routeEpoch: 0,
  });
  return { requestId: request.id, turnId: claim.turn.id, attemptId };
}

async function leave(
  fixture: Awaited<ReturnType<typeof openRequest>>,
  shape: { outcome?: string; turnStatus?: string; settled?: boolean },
) {
  const admin = owned!.admin;
  if (shape.outcome) {
    await admin`update session_turn_attempts set state = 'closed', outcome = ${shape.outcome},
      closed_at = now() where id = ${fixture.attemptId}`;
  }
  if (shape.turnStatus) {
    await admin`update session_turns set status = ${shape.turnStatus},
      finished_at = case when ${shape.turnStatus} in ('completed', 'failed', 'cancelled', 'superseded')
        then now() else finished_at end,
      active_attempt_id = null where id = ${fixture.turnId}`;
  }
  if (shape.settled) {
    await admin`update sandbox_workspace_mutation_admissions
      set provider_outcome = 'resolved', settled_at = now() where id = ${fixture.requestId}`;
  }
}

beforeAll(async () => {
  if (!realDatabase) return;
  owned = await acquireOwnerMigratedTestDatabase("orphaned-requests-backfill");
  if (!owned) throw new Error("Real PostgreSQL is required for the 1899 backfill");
  prefix = await mkdtemp(join(tmpdir(), "opengeni-before-orphaned-requests-"));
  const source = join(import.meta.dir, "../drizzle");
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name < migration) {
      await copyFile(join(source, name), join(prefix, name));
    }
  }
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: prefix });
  // createSession writes today's sessions columns; add the ones later
  // migrations introduce (each adds them idempotently) so seeding works on
  // the pre-1899 schema.
  await owned.admin`alter table sessions add column if not exists scheduled_task_id text`;
  await owned.admin`alter table sessions add column if not exists sandbox_size text`;
  await owned.admin`alter table session_event_cursors
    add column if not exists scheduled_task_id text,
    add column if not exists usage_settled_sequence integer not null default 0`;
  await owned.admin`alter table session_history_items add column if not exists tool_call_id text`;
  await owned.admin`alter table session_history_items add column if not exists pasted_text_projection jsonb`;
  await owned.admin`alter table session_history_items add column if not exists image_note text`;
  // And item_file_id, which 2303 adds.
  await owned.admin`alter table session_history_items add column item_file_id uuid`;
  // Today's session code counts only visible background commands, which
  // 2075's purpose column marks.
  await owned.admin`alter table session_background_commands add column if not exists purpose text`;
  // Today's claim asks whether an automation run interrupts the chat, which
  // 2184's columns record. No fixture has a run.
  await owned.admin`alter table scheduled_tasks
    add column if not exists steers_any_turn boolean not null default false`;
  await owned.admin`alter table scheduled_tasks add column if not exists limited_credential boolean`;
  await owned.admin`alter table session_realtime_modes add column if not exists limited_credential boolean`;
  await owned.admin`alter table scheduled_task_runs add column if not exists steer_outcome text`;
  // And it writes the attempt, whose provider_refusal 2278 adds.
  await owned.admin`alter table session_turn_attempts add column if not exists provider_refusal jsonb`;
  // Today's claim reads realtime owners, whose video_intervals 2053 adds.
  await owned.admin`alter table session_realtime_modes add column if not exists video_intervals jsonb`;
  // Today's advanceWorkspaceGeneration reads the physical reader ID when
  // locking the lease. These pre-1899 requests have no archive in progress.
  await owned.admin`alter table sandbox_leases add column if not exists archive_tar_reader_id uuid`;
  await standInAgentTasks(owned.admin);
  // Today's claim drops schedule fires from before the session-work cutover,
  // which 1961 records (keeping one that already exists); record it here so
  // the claim runs on the pre-1899 schema. No fixture has a schedule fire.
  await owned.admin`
    create function opengeni_private.session_work_cutover_v1() returns timestamptz
      language sql immutable parallel safe set search_path to 'pg_catalog', 'pg_temp'
      as $$ select '-infinity'::pg_catalog.timestamptz $$`;
  client = createDb(owned.adminUrl);

  const shapes: Record<string, { outcome?: string; turnStatus?: string; settled?: boolean }> = {
    stopped: { outcome: "cancelled", turnStatus: "cancelled" },
    steered: { outcome: "superseded", turnStatus: "superseded" },
    finishedAfterPause: { outcome: "interrupted_recoverable", turnStatus: "completed" },
    lostWorker: { outcome: "lease_lost_recoverable", turnStatus: "recovering" },
    paused: { outcome: "interrupted_recoverable", turnStatus: "recovering" },
    running: {},
    settledOfFinishedTurn: { outcome: "completed", turnStatus: "completed", settled: true },
  };
  for (const [label, shape] of Object.entries(shapes)) {
    const fixture = await openRequest(label);
    await leave(fixture, shape);
    requests[label] = fixture.requestId;
  }
  await dropAgentTaskStandIns(owned.admin);
  await owned.admin`alter table session_history_items drop column item_file_id`;
  await migrate(owned.ownerUrl);
}, 900_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await owned?.release();
  if (prefix) await rm(prefix, { recursive: true, force: true });
}, 180_000);

describe.skipIf(!realDatabase)("1899 backfill of requests nothing can settle", () => {
  test("marks exactly the open requests of finished turns and lost attempts", async () => {
    const rows = await owned!.admin<{ id: string; marked: boolean }[]>`
      select id, orphaned_at is not null as marked
      from sandbox_workspace_mutation_admissions
      where id in ${owned!.admin(Object.values(requests))}`;
    const marked = Object.fromEntries(
      Object.entries(requests).map(([label, id]) => [
        label,
        rows.find((row) => row.id === id)?.marked ?? null,
      ]),
    );
    expect(marked).toEqual({
      stopped: true,
      steered: true,
      finishedAfterPause: true,
      lostWorker: true,
      paused: false,
      running: false,
      settledOfFinishedTurn: false,
    });
  }, 60_000);

  test("restores FORCE ROW LEVEL SECURITY on all three tables", async () => {
    const rows = await owned!.admin<{ relname: string; forced: boolean }[]>`
      select relname, relforcerowsecurity as forced from pg_class
      where relname in ('session_turns', 'session_turn_attempts',
        'sandbox_workspace_mutation_admissions')
        and relnamespace = 'public'::regnamespace
      order by relname`;
    expect(rows.map((row) => ({ relname: row.relname, forced: row.forced }))).toEqual([
      { relname: "sandbox_workspace_mutation_admissions", forced: true },
      { relname: "session_turn_attempts", forced: true },
      { relname: "session_turns", forced: true },
    ]);
  }, 60_000);
});
