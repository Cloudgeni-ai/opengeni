import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { bootstrapWorkspace, createDb, createSession, type DbClient } from "../src";

// Three SECURITY DEFINER routines read every tenant's rows. Under the owner
// posture docs/deployment.md describes (NOSUPERUSER NOBYPASSRLS, FORCE RLS)
// they found nothing before 1717-1721, because they opened no capability:
// the Slack answer pump's claim and open-thread check, and the scheduled-task
// lifecycle branch of the idle pumps' due-time reader. These tests call them
// as the restricted runtime role, under that owner and under one that bypasses
// row security (production's), and require the same answer and side effects
// from both. No capability may outlive the call, on success or error, and the
// runtime role must see nothing more.

let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;

// Every table the routines read or write, and the new owner policies on it.
const POLICIES = [
  ["session_events", "maintenance_slack_delivery_select"],
  ["sessions", "workspace_slack_delivery_select"],
  ["slack_interactions", "maintenance_slack_delivery_select"],
  ["slack_interactions", "maintenance_slack_delivery_update"],
] as const;
const TABLES = [
  "slack_interactions",
  "session_events",
  "sessions",
  "scheduled_task_schedule_outbox",
];
const ROUTINES = [
  "claim_slack_interaction_delivery",
  "queue_earliest_due_v1",
  "slack_interaction_delivery_open_v1",
];
const QUEUES = [
  "workspace_webhook",
  "event_trigger",
  "event_subscription",
  "account_deletion",
  "scheduled_task_lifecycle",
] as const;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase(
    "slack-delivery-due-owner-rls",
    "slack_due_rls_data",
  );
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

class Rollback extends Error {}

/**
 * Run `body` in one transaction that the restricted runtime role starts, then
 * roll it back so each owner posture finds the same fixtures. The body may
 * RESET ROLE to read the transaction's own effects as the superuser.
 */
async function rolledBack<T>(body: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  let result: T | undefined;
  await shared.admin
    .begin(async (tx) => {
      // The runtime's own protocol marker (lossless-json.ts); session reads need it.
      await tx`set local application_name = 'opengeni-lossless-v1-session-variable-sets-v1'`;
      await tx`set local role opengeni_app`;
      result = await body(tx);
      throw new Rollback();
    })
    .catch((error) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return result as T;
}

/** What the runtime and the owner see, and the open capabilities, mid-transaction. */
async function leftovers(tx: postgres.TransactionSql) {
  const counts = async () => {
    const seen: Record<string, number> = {};
    for (const table of TABLES) {
      const [row] = await tx<{ count: number }[]>`select count(*)::int as count from ${tx(table)}`;
      seen[table] = row!.count;
    }
    return seen;
  };
  await tx`reset role`;
  const [claims] = await tx<{ maintenance: number; inventory: number }[]>`
    select
      (select count(*)::int from opengeni_private.maintenance_claim_capabilities) as maintenance,
      (select count(*)::int from opengeni_private.session_tenancy_fence_inventory_capabilities) as inventory`;
  await tx`set local role opengeni_app`;
  const runtime = await counts();
  await tx.unsafe(`set local role "${shared.ownerRole}"`);
  const owner = await counts();
  await tx`reset role`;
  const [posture] = await tx<{ bypass: boolean }[]>`
    select rolbypassrls as bypass from pg_roles where rolname = ${shared.ownerRole}`;
  await tx`set local role opengeni_app`;
  return { claims, runtime, owner: posture!.bypass ? "bypasses" : owner };
}

const nothingVisible = Object.fromEntries(TABLES.map((table) => [table, 0]));
const noLeftovers = {
  claims: { maintenance: 0, inventory: 0 },
  runtime: nothingVisible,
  owner: expect.anything(),
};

/** Run `body` once per owner posture, ending without BYPASSRLS as the harness set it up. */
async function underEachPosture<T>(
  body: () => Promise<T>,
): Promise<Record<"nobypassrls" | "bypassrls", T>> {
  const results: Partial<Record<"nobypassrls" | "bypassrls", T>> = {};
  try {
    for (const posture of ["nobypassrls", "bypassrls"] as const) {
      await shared.admin.unsafe(`alter role "${shared.ownerRole}" ${posture}`);
      results[posture] = await body();
    }
  } finally {
    await shared.admin.unsafe(`alter role "${shared.ownerRole}" nobypassrls`);
  }
  return results as Record<"nobypassrls" | "bypassrls", T>;
}

/**
 * One tenant with a chat whose answer waits for its open Slack thread, and a
 * schedule reconciliation due later. Rows that need no runtime path skip
 * foreign keys and triggers, as the pump tests do.
 */
async function tenant(name: string, dueInMinutes: number) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "slack-delivery-owner-rls",
    accountExternalId: `account-${suffix}`,
    accountName: name,
    workspaceExternalSource: "slack-delivery-owner-rls",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: name,
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const accountId = grant.accountId;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const interactionId = crypto.randomUUID();
  const dueAt = new Date(Date.now() + dueInMinutes * 60_000);
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into slack_interactions
      (id, account_id, workspace_id, connection_id, slack_team_id, slack_channel_id,
       slack_thread_ts, route_key, triggering_provider_event_id, owning_subject_id,
       visibility, session_reservation_id, session_id, terminal_delivery_state)
      values (${interactionId}, ${accountId}, ${workspaceId}, ${crypto.randomUUID()}, 'T1', 'C1',
       ${`${Date.now()}.000`}, ${`route-${suffix}`}, ${`event-${interactionId}`}, 'subject',
       'workspace', ${session.id}, ${session.id}, 'open')`;
    // The chat answers after its first events.
    await tx`insert into session_events (account_id, workspace_id, session_id, sequence, type, payload)
      values (${accountId}, ${workspaceId}, ${session.id}, 1000, 'agent.message.completed',
        ${tx.json({ text: "answer" } as never)})`;
    await tx`insert into scheduled_task_schedule_outbox
      (task_id, account_id, workspace_id, temporal_schedule_id, next_attempt_at)
      values (${crypto.randomUUID()}, ${accountId}, ${workspaceId}, ${`schedule-${suffix}`}, ${dueAt})`;
    // Every other queue the due reader answers, due later, so its answer under
    // each owner posture is compared on real rows.
    const later = (minutes: number) => new Date(dueAt.getTime() + minutes * 60_000);
    for (const table of ["workspace_webhook_deliveries", "organization_webhook_deliveries"]) {
      await tx`insert into ${tx(table)}
        (account_id, workspace_id, webhook_id, event_id, event_type, payload, next_attempt_at)
        values (${accountId}, ${workspaceId}, ${crypto.randomUUID()}, ${crypto.randomUUID()},
          'turn.completed', ${tx.json({} as never)}, ${later(table.startsWith("workspace") ? 1 : 2)})`;
    }
    await tx`insert into scheduled_task_event_settings (task_id, account_id, workspace_id, dispatch_due_at)
      values (${crypto.randomUUID()}, ${accountId}, ${workspaceId}, ${later(3)})`;
    await tx`insert into mcp_event_subscriptions
      (account_id, workspace_id, source_id, stream_key, event_name, next_action_at)
      values (${accountId}, ${workspaceId}, ${crypto.randomUUID()}, ${suffix.replaceAll("-", "").repeat(2)}, 'event', ${later(4)})`;
    await tx`insert into event_source_feeds (source_id, account_id, workspace_id, next_action_at)
      values (${crypto.randomUUID()}, ${accountId}, ${workspaceId}, ${later(5)})`;
    await tx`insert into account_deletion_requests
      (auth_user_id, identity_id, subject_id, operation_id, plan, next_dispatch_check_at)
      values (${`user-${suffix}`}, ${crypto.randomUUID()}, ${`user:user-${suffix}`}, ${crypto.randomUUID()},
        ${tx.json({} as never)}, ${later(6)})`;
  });
  return { accountId, workspaceId, sessionId: session.id, interactionId, dueAt };
}

let fixture: { a: Awaited<ReturnType<typeof tenant>>; b: Awaited<ReturnType<typeof tenant>> };
async function fixtures() {
  fixture ??= { a: await tenant("Tenant A", 30), b: await tenant("Tenant B", 10) };
  return fixture;
}

const holder = crypto.randomUUID();

/** Every routine's call, as SQL the runtime role runs. */
const CALLS = [
  "select opengeni_private.slack_interaction_delivery_open_v1()",
  `select * from opengeni_private.claim_slack_interaction_delivery('${holder}'::uuid, 60000)`,
  ...QUEUES.map((queue) => `select opengeni_private.queue_earliest_due_v1('${queue}')`),
];

const CAPABILITY_TABLES = [
  "opengeni_private.maintenance_claim_capabilities",
  "opengeni_private.session_tenancy_fence_inventory_capabilities",
];

/**
 * Which calls wrote a capability row (counted by a test trigger in a
 * transaction-local setting, which assigns no transaction id, though each row
 * is deleted again), and which left a read-only call's transaction with a
 * transaction id. The claim itself writes when it finds a thread, so only its
 * capability writes are compared: the answer does not depend on the fixtures.
 */
async function writes() {
  const wrote: Record<string, { capability: boolean; xid: boolean | null }> = {};
  for (const call of CALLS) {
    wrote[call] = await rolledBack(async (tx) => {
      const before = await tx`select pg_current_xact_id_if_assigned() is not null as assigned`;
      expect(before[0]!.assigned).toBe(false);
      await tx.unsafe(call);
      const [after] = await tx<{ assigned: boolean; count: string | null }[]>`
        select pg_current_xact_id_if_assigned() is not null as assigned,
          current_setting('slack_due_rls.capability_writes', true) as count`;
      return {
        capability: Number(after!.count || 0) > 0,
        xid: call.includes("claim_slack_interaction_delivery") ? null : after!.assigned,
      };
    });
  }
  return wrote;
}

test("a call writes nothing under an owner that bypasses row security", async () => {
  await fixtures();
  await shared.admin.unsafe(`
    create function slack_due_rls_count_capability() returns trigger language plpgsql as $$
    begin
      perform set_config('slack_due_rls.capability_writes',
        (coalesce(nullif(current_setting('slack_due_rls.capability_writes', true), ''), '0')::int + 1)::text,
        true);
      return null;
    end $$;
    ${CAPABILITY_TABLES.map(
      (table) => `create trigger slack_due_rls_count_capability after insert on ${table}
        for each row execute function slack_due_rls_count_capability();`,
    ).join("\n")}`);
  let results!: Record<"nobypassrls" | "bypassrls", Awaited<ReturnType<typeof writes>>>;
  try {
    results = await underEachPosture(writes);
  } finally {
    await shared.admin.unsafe(`
      ${CAPABILITY_TABLES.map((table) => `drop trigger slack_due_rls_count_capability on ${table};`).join("\n")}
      drop function slack_due_rls_count_capability();`);
  }
  const readOnly = (call: string) =>
    call.includes("claim_slack_interaction_delivery") ? null : false;
  // Production's owner: no capability is opened, and the reads stay read-only.
  expect(results.bypassrls).toEqual(
    Object.fromEntries(CALLS.map((call) => [call, { capability: false, xid: readOnly(call) }])),
  );
  // Without BYPASSRLS only the Slack routines and the lifecycle branch open one.
  const opens = (call: string) =>
    call.includes("slack") || call.includes("'scheduled_task_lifecycle'");
  expect(results.nobypassrls).toEqual(
    Object.fromEntries(
      CALLS.map((call) => [
        call,
        { capability: opens(call), xid: readOnly(call) === null ? null : opens(call) },
      ]),
    ),
  );
}, 60_000);

/** Each routine's answer and effects, from one rolled-back runtime transaction. */
async function findAll() {
  return await rolledBack(async (tx) => {
    const [open] = await tx<{ open: boolean }[]>`
      select opengeni_private.slack_interaction_delivery_open_v1() as open`;
    const claims: unknown[] = [];
    // Both tenants' threads are due; the third claim finds none left.
    for (let attempt = 0; attempt < 3; attempt++) {
      claims.push([
        ...(await tx`
          select id::text, account_id::text, workspace_id::text, session_id::text,
            delivery_claim_holder_id::text as holder, delivery_attempt_count as attempts
          from opengeni_private.claim_slack_interaction_delivery(${holder}::uuid, 60000)`),
      ]);
    }
    const due: Record<string, string | null> = {};
    for (const queue of QUEUES) {
      const [row] = await tx<{ due: Date | null }[]>`
        select opengeni_private.queue_earliest_due_v1(${queue}) as due`;
      due[queue] = row!.due?.toISOString() ?? null;
    }
    const after = await leftovers(tx);
    await tx`reset role`;
    const effects = await tx`
      select id::text, delivery_claim_holder_id::text as holder, delivery_attempt_count as attempts
      from slack_interactions order by id`;
    return { open: open!.open, claims, due, effects: [...effects], after };
  });
}

test("Slack answers and the lifecycle due time are found under either owner posture", async () => {
  const { a, b } = await fixtures();
  const results = await underEachPosture(findAll);
  const claimed = (scope: typeof a) => ({
    id: scope.interactionId,
    account_id: scope.accountId,
    workspace_id: scope.workspaceId,
    session_id: scope.sessionId,
    holder,
    attempts: 1,
  });
  // Before 1717-1721 the owner without BYPASSRLS saw no open thread, claimed
  // nothing and found no lifecycle due time.
  const after = (minutes: number) => new Date(b.dueAt.getTime() + minutes * 60_000).toISOString();
  expect(results.nobypassrls).toMatchObject({
    open: true,
    // Each queue's earliest later due time is tenant B's, the earlier tenant.
    due: {
      workspace_webhook: after(1),
      event_trigger: after(3),
      event_subscription: after(4),
      account_deletion: after(6),
      scheduled_task_lifecycle: b.dueAt.toISOString(),
    },
    effects: [a, b]
      .map((scope) => ({ id: scope.interactionId, holder, attempts: 1 }))
      .sort((x, y) => x.id.localeCompare(y.id)),
    after: noLeftovers,
  });
  const nobypass = results.nobypassrls;
  expect(nobypass.claims.slice(0, 2).flat()).toHaveLength(2);
  expect(nobypass.claims[2]).toEqual([]);
  expect(
    (nobypass.claims.slice(0, 2).flat() as { id: string }[]).sort((x, y) =>
      x.id.localeCompare(y.id),
    ),
  ).toEqual([claimed(a), claimed(b)].sort((x, y) => x.id.localeCompare(y.id)));
  // Without BYPASSRLS, the owner outside a call holds no capability and sees no row.
  expect(nobypass.after.owner).toEqual(nothingVisible);
  // Identical answers, claim order and effects under production's owner.
  expect(results.bypassrls).toEqual({
    ...nobypass,
    after: { ...nobypass.after, owner: "bypasses" },
  });
}, 120_000);

test("the runtime role still sees only its own tenant", async () => {
  const { a, b } = await fixtures();
  const seen = await rolledBack(async (tx) => {
    const visible = async () =>
      Object.fromEntries(
        await Promise.all(
          ["slack_interactions", "scheduled_task_schedule_outbox"].map(async (table) => [
            table,
            (
              await tx<{ workspace_id: string }[]>`
                select workspace_id::text from ${tx(table)} order by 1`
            ).map((row) => row.workspace_id),
          ]),
        ),
      );
    const without = await visible();
    await tx`select set_config('opengeni.account_id', ${a.accountId}, true),
      set_config('opengeni.workspace_id', ${a.workspaceId}, true)`;
    // A runtime call inside tenant A's context still claims for every tenant,
    // as under production's owner; what the runtime role itself can read
    // afterwards stays tenant A's.
    const claimedInA: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const row of await tx<{ workspace_id: string }[]>`
        select workspace_id::text
        from opengeni_private.claim_slack_interaction_delivery(${holder}::uuid, 60000)`)
        claimedInA.push(row.workspace_id);
    }
    const tenantA = await visible();
    // The runtime role cannot open a capability itself.
    const insert = await tx
      .savepoint(
        (sp) =>
          sp`insert into opengeni_private.maintenance_claim_capabilities
            values (gen_random_uuid(), pg_backend_pid(), pg_current_xact_id(), 'slack_delivery')`,
      )
      .then(
        () => "inserted",
        (error: Error) => error.message,
      );
    return { without, claimedInA, tenantA, insert };
  });
  expect(seen.without).toEqual({ slack_interactions: [], scheduled_task_schedule_outbox: [] });
  expect(seen.claimedInA.sort()).toEqual([a.workspaceId, b.workspaceId].sort());
  expect(seen.tenantA).toEqual({
    slack_interactions: [a.workspaceId],
    scheduled_task_schedule_outbox: [a.workspaceId],
  });
  expect(seen.tenantA.slack_interactions).not.toContain(b.workspaceId);
  expect(seen.insert).toContain("permission denied");
}, 60_000);

test("concurrent claimers each take a different thread without waiting", async () => {
  const { a, b } = await fixtures();
  const claim = async (tx: postgres.TransactionSql) =>
    (
      await tx<{ id: string }[]>`
        select id::text
        from opengeni_private.claim_slack_interaction_delivery(${holder}::uuid, 60000)`
    ).map((row) => row.id);
  const results = await underEachPosture(async () => {
    let firstClaimed!: () => void;
    const claimedFirst = new Promise<void>((resolve) => (firstClaimed = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    // The first replica claims one thread and keeps its transaction open.
    const first = rolledBack(async (tx) => {
      const ids = await claim(tx);
      firstClaimed();
      await released;
      return ids;
    });
    await claimedFirst;
    try {
      // Two more claims elsewhere: the other thread, then nothing; never blocked.
      const second = await rolledBack(async (tx) => {
        await tx`set local lock_timeout = '2s'`;
        return [await claim(tx), await claim(tx)];
      });
      release();
      return { first: await first, second };
    } finally {
      release();
    }
  });
  for (const { first, second } of Object.values(results)) {
    expect(first).toHaveLength(1);
    expect(second[0]).toHaveLength(1);
    expect(second[1]).toEqual([]);
    expect([...first, ...second[0]!].sort()).toEqual(
      [a.interactionId, b.interactionId].sort() as string[],
    );
  }
}, 60_000);

// Every open thread the claim scans looks up its chat's sessions row through
// the restrictive session_visibility_isolation policy, and that row passes the
// owner's permissive sessions policies, ORed in reverse name order. The
// claim's own policy has to come first, or each caught-up thread also runs the
// row-by-row capability checks of every policy before it.
const CAUGHT_UP_THREADS = 300;

test("the claim reads a few buffers per caught-up open thread without BYPASSRLS", async () => {
  const { a } = await fixtures();
  const buffers = await rolledBack(async (tx) => {
    const statement = `explain (analyze, buffers, timing off, format json)
      select * from opengeni_private.claim_slack_interaction_delivery('${holder}'::uuid, 60000)`;
    type Plan = { Plan: { "Shared Hit Blocks": number; "Shared Read Blocks": number } };
    const steady = async () => {
      let most = 0;
      for (let call = 0; call < 4; call += 1) {
        const [row] = await tx.unsafe<{ "QUERY PLAN": Plan[] }[]>(statement);
        const plan = row!["QUERY PLAN"][0]!.Plan;
        if (call > 0) most = Math.max(most, plan["Shared Hit Blocks"] + plan["Shared Read Blocks"]);
      }
      return most;
    };
    // Nothing due: both fixture threads are held by another claimer.
    await tx`reset role`;
    await tx`update slack_interactions set delivery_claim_holder_id = gen_random_uuid(),
      delivery_claim_expires_at = now() + interval '1 hour'`;
    await tx`set local role opengeni_app`;
    const base = await steady();
    await tx`reset role`;
    await tx`set local session_replication_role = replica`;
    // One chat per thread, copied from tenant A's, its answer already delivered.
    await tx`create temporary table caught_up on commit drop as
      select gen_random_uuid() as id, n from generate_series(1, ${CAUGHT_UP_THREADS}) n`;
    await tx`insert into sessions
      select (jsonb_populate_record(null::sessions, to_jsonb(s) || jsonb_build_object('id', c.id))).*
      from sessions s cross join caught_up c where s.id = ${a.sessionId}`;
    await tx`insert into slack_interactions
      (id, account_id, workspace_id, connection_id, slack_team_id, slack_channel_id,
       slack_thread_ts, route_key, triggering_provider_event_id, owning_subject_id,
       visibility, session_reservation_id, session_id, terminal_delivery_state,
       last_delivered_session_event_sequence)
      select gen_random_uuid(), ${a.accountId}, ${a.workspaceId}, gen_random_uuid(), 'T1', 'C1',
        n || '.000', 'caught-up-' || n, 'caught-up-event-' || n, 'subject',
        'workspace', id, id, 'open', 1000
      from caught_up`;
    await tx`analyze sessions, slack_interactions`;
    await tx`set local session_replication_role = origin`;
    await tx`set local role opengeni_app`;
    const loaded = await steady();
    return { base, loaded, perThread: (loaded - base) / CAUGHT_UP_THREADS };
  });
  // About 6 with the claim's policy first, about 21 behind the others.
  expect(buffers.perThread).toBeLessThan(10);
}, 120_000);

test("no capability outlives a failed call, and the transaction can claim again", async () => {
  const { a, b } = await fixtures();
  await shared.admin.unsafe(`
    create function slack_due_rls_forced_failure() returns trigger language plpgsql as $$
    begin
      if current_setting('slack_due_rls.fail', true) = 'on' then
        raise exception 'forced Slack claim failure';
      end if;
      return new;
    end $$;
    create trigger slack_due_rls_forced_failure before update on slack_interactions
      for each row execute function slack_due_rls_forced_failure();`);
  try {
    const outcome = await rolledBack(async (tx) => {
      const claim = `select id::text from opengeni_private.claim_slack_interaction_delivery('${holder}'::uuid, 60000)`;
      // An argument error raises before any capability is written.
      await expect(
        tx.savepoint(
          (sp) =>
            sp`select * from opengeni_private.claim_slack_interaction_delivery(${holder}::uuid, 1)`,
        ),
      ).rejects.toThrow("invalid Slack delivery claim lease");
      const argumentError = await leftovers(tx);
      // A failure after the capability is written, rolled back to a savepoint.
      await tx`select set_config('slack_due_rls.fail', 'on', true)`;
      await expect(tx.savepoint((sp) => sp.unsafe(claim))).rejects.toThrow(
        "forced Slack claim failure",
      );
      const savepoint = await leftovers(tx);
      // The same failure caught by a PL/pgSQL exception block.
      await tx.unsafe(`do $$ begin
          perform opengeni_private.claim_slack_interaction_delivery('${holder}'::uuid, 60000);
        exception when raise_exception then null;
        end $$`);
      const exceptionBlock = await leftovers(tx);
      await tx`select set_config('slack_due_rls.fail', 'off', true)`;
      const claimed = await tx.unsafe<{ id: string }[]>(claim);
      return {
        argumentError,
        savepoint,
        exceptionBlock,
        claimed: [...claimed],
        after: await leftovers(tx),
      };
    });
    const clean = { ...noLeftovers, owner: nothingVisible };
    expect(outcome).toEqual({
      argumentError: clean,
      savepoint: clean,
      exceptionBlock: clean,
      claimed: [{ id: expect.any(String) }],
      after: clean,
    });
    expect([a.interactionId, b.interactionId] as string[]).toContain(outcome.claimed[0]!.id);
  } finally {
    await shared.admin.unsafe(`
      drop trigger slack_due_rls_forced_failure on slack_interactions;
      drop function slack_due_rls_forced_failure();`);
  }
}, 60_000);

test("a held claim admits only the transaction that opened it, and only its tables", async () => {
  await fixtures();
  const connect = () =>
    postgres(shared.ownerUrl, {
      max: 1,
      onnotice: () => undefined,
      connection: {
        search_path: shared.schema,
        application_name: "opengeni-lossless-v1-session-variable-sets-v1",
      },
    });
  const owner = connect();
  const other = connect();
  const visible = async (sql: postgres.Sql | postgres.TransactionSql) =>
    Object.fromEntries(
      await Promise.all(
        TABLES.map(async (table) => [
          table,
          (await sql<{ count: number }[]>`select count(*)::int as count from ${sql(table)}`)[0]!
            .count,
        ]),
      ),
    );
  try {
    let held: Record<string, number> = {};
    let elsewhere: Record<string, number> = {};
    await owner.begin(async (tx) => {
      await tx`
        insert into opengeni_private.maintenance_claim_capabilities
        values (gen_random_uuid(), pg_backend_pid(), pg_current_xact_id(), 'slack_delivery')`;
      held = await visible(tx);
      // Another session of the same owner, while the claim is held.
      elsewhere = await visible(other);
    });
    expect(held.slack_interactions).toBe(2);
    expect(held.session_events).toBeGreaterThan(0);
    expect(held.sessions).toBeGreaterThanOrEqual(2);
    // The Slack claim opens nothing else.
    expect(held.scheduled_task_schedule_outbox).toBe(0);
    expect(elsewhere).toEqual(nothingVisible);
    // The committed row outlives its transaction but admits no later one,
    // even on the same connection (same backend pid).
    expect(await owner.begin((tx) => visible(tx))).toEqual(nothingVisible);
    expect(await visible(other)).toEqual(nothingVisible);
  } finally {
    await owner.end();
    await other.end();
    await shared.admin`
      delete from opengeni_private.maintenance_claim_capabilities where operation = 'slack_delivery'`;
  }
}, 60_000);

test("the claim's grants and the owner-only policies that test them are in place", async () => {
  // The maintenance_claim_* migrations replaced the per-operation policies (1717-1721) with a grant per
  // table and command, tested by one owner-only policy per table and command.
  const policies = await shared.admin<
    { table: string; policy: string; command: string; roles: string[]; permissive: boolean }[]
  >`
    select c.relname as table, p.polname as policy, p.polcmd::text as command,
      array(select pg_get_userbyid(role) from unnest(p.polroles) role order by 1) as roles,
      p.polpermissive as permissive
    from pg_policy p join pg_class c on c.oid = p.polrelid
    where c.relnamespace = ${shared.schema}::regnamespace
      and c.relname = any(${TABLES})
      and (starts_with(p.polname, 'zz_maintenance_claim_')
        or p.polname = any(${POLICIES.map(([, policy]) => policy)}))`;
  const grants = await shared.admin<{ capability: string }[]>`
    select capability from opengeni_private.maintenance_claim_grants
    where operation = 'slack_delivery'`;
  const commands: Record<string, string> = { select: "r", update: "w" };
  for (const [table, policy] of POLICIES) {
    const command = policy.slice(policy.lastIndexOf("_") + 1);
    expect(grants).toContainEqual({ capability: `${command}:${shared.schema}.${table}` });
    expect(policies).toContainEqual({
      table,
      policy: `zz_maintenance_claim_${command}`,
      command: commands[command]!,
      roles: [shared.ownerRole],
      permissive: true,
    });
  }
  // As before, the claim does not pass the restrictive session visibility
  // policies: the delivery worker sets no subject, so they admit every chat.
  expect(grants).not.toContainEqual({ capability: `visibility:${shared.schema}.sessions` });
  for (const policy of policies) {
    expect(policy.policy).toStartWith("zz_maintenance_claim_");
    expect(policy.roles).toEqual([shared.ownerRole]);
  }
  const routines = await shared.admin<
    {
      name: string;
      owner: string;
      definer: boolean;
      config: string[];
      runtime: boolean;
      public: boolean;
    }[]
  >`
    select proname as name, pg_get_userbyid(proowner) as owner, prosecdef as definer,
      proconfig as config,
      has_function_privilege('opengeni_app', oid, 'execute') as runtime,
      exists (
        select from aclexplode(proacl) acl
        where acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
      ) as public
    from pg_proc where pronamespace = 'opengeni_private'::regnamespace
      and proname = any(${ROUTINES})
    order by 1`;
  // Runtime EXECUTE is kept and PUBLIC still has none.
  expect([...routines]).toEqual(
    ROUTINES.map((name) => ({
      name,
      owner: shared.ownerRole,
      definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
      runtime: true,
      public: false,
    })),
  );
  // row_security_active is true for the owner exactly when it lacks
  // BYPASSRLS only if every table it checks is forced and owner-owned.
  const tables = await shared.admin<{ table: string; forced: boolean; owner: string }[]>`
    select relname as table, relforcerowsecurity as forced,
      pg_get_userbyid(relowner) as owner
    from pg_class where relnamespace = ${shared.schema}::regnamespace
      and relname = any(${TABLES})`;
  expect(tables).toHaveLength(TABLES.length);
  for (const table of tables) {
    expect(table).toEqual({ table: table.table, forced: true, owner: shared.ownerRole });
  }
}, 60_000);

test("a held automation event's retry is found under either owner posture", async () => {
  const { b } = await fixtures();
  const taskId = crypto.randomUUID();
  const results = await underEachPosture(() =>
    rolledBack(async (tx) => {
      const retryAt = async (at: Date) => {
        await tx`reset role`;
        await tx`set local session_replication_role = replica`;
        await tx`delete from scheduled_task_event_inbox where task_id = ${taskId}`;
        await tx`insert into scheduled_task_event_inbox
          (task_id, account_id, workspace_id, event_id, trigger_ids, occurred_at, status, retry_at)
          values (${taskId}, ${b.accountId}, ${b.workspaceId}, ${crypto.randomUUID()},
            array[gen_random_uuid()], now(), 'held', ${at})`;
        await tx`set local session_replication_role = origin`;
        await tx`set local role opengeni_app`;
      };
      const soon = new Date(Date.now() + 60_000);
      await retryAt(soon);
      const [next] = await tx<{ due: Date }[]>`
        select opengeni_private.queue_earliest_due_v1('event_trigger') as due`;
      await retryAt(new Date(Date.now() - 60_000));
      const listed = await tx<{ task_id: string }[]>`
        select task_id from opengeni_private.list_due_event_trigger_tasks_v2(200)`;
      return {
        next: next!.due.getTime() === soon.getTime(),
        listed: listed.some((row) => row.task_id === taskId),
      };
    }),
  );
  const found = { next: true, listed: true };
  expect(results).toEqual({ nobypassrls: found, bypassrls: found });
}, 60_000);
