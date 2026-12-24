import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { type PgWireProxy, startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";

import {
  callInRlsScope,
  createDb,
  type Database,
  rawRows,
  withRlsContext,
  withSessionRlsActorContext,
} from "../src/database";
import { withSharedReads } from "../src/database/shared-reads";
import {
  bootstrapWorkspace,
  checkSessionUsageLimitAdmission,
  checkWorkspaceAllowance,
  createSession,
  hasPendingSteerForTurn,
  hasPendingTurnAdditionForTurn,
  readSessionUsageLimit,
} from "../src/index";

// `callInRlsScope` runs one function in its own transaction and scope with one
// statement. The function must meet what an ordinary scoped transaction gives
// it: the tenant, the actor, the locks, and rows committed before it ran.

let shared: SharedTestDatabase;
let proxy: PgWireProxy;
let client: ReturnType<typeof createDb>;
let db: Database;

type Tenant = { accountId: string; workspaceId: string; subjectId: string };
let tenantA: Tenant;
let tenantB: Tenant;

async function tenant(label: string): Promise<Tenant> {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `account-${label}-${suffix}`,
    accountName: label,
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${label}-${suffix}`,
    workspaceName: label,
    subjectId: `subject-${label}-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
  };
}

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("rls-scope-call");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  proxy = await startPgWireProxy(shared.appUrl, { trace: true });
  // One connection: what a call leaves behind, the next statement would meet.
  client = createDb(proxy.url, { max: 1 });
  db = client.db;
  tenantA = await tenant("a");
  tenantB = await tenant("b");
  await shared.admin`create table scope_call_probe (workspace_id text not null, note text not null)`;
  await shared.admin`alter table scope_call_probe enable row level security`;
  await shared.admin`alter table scope_call_probe force row level security`;
  await shared.admin`
    create policy tenant_scope on scope_call_probe
      using (workspace_id = current_setting('opengeni.workspace_id', true))
      with check (workspace_id = current_setting('opengeni.workspace_id', true))`;
  await shared.admin`grant select, insert on scope_call_probe to opengeni_app`;
  // Runs with the caller's rights, so row security judges what it reads.
  await shared.admin.unsafe(`
    create function scope_call_probe_command(p_note text, p_fail boolean default false)
    returns jsonb language plpgsql volatile security invoker as $$
    begin
      if p_note is not null then
        insert into scope_call_probe values (current_setting('opengeni.workspace_id', true), p_note);
      end if;
      if p_fail then raise exception 'refused by the probe' using errcode = 'P0001'; end if;
      return jsonb_build_object(
        'notes', (select coalesce(jsonb_agg(note order by note), '[]') from scope_call_probe),
        'account', current_setting('opengeni.account_id', true),
        'workspace', current_setting('opengeni.workspace_id', true),
        'subject', current_setting('opengeni.subject_id', true),
        'initiator', current_setting('opengeni.initiating_human_subject_id', true));
    end $$;
    grant execute on function scope_call_probe_command(text, boolean) to opengeni_app;`);
}, 180_000);

beforeEach(async () => {
  await shared.admin`truncate scope_call_probe`;
  for (const { workspaceId } of [tenantA, tenantB]) {
    await shared.admin`insert into scope_call_probe values (${workspaceId}, 'first')`;
  }
});

afterAll(async () => {
  await client?.close();
  await proxy?.close();
  await shared?.release();
}, 60_000);

type Seen = {
  notes: string[];
  account: string;
  workspace: string;
  subject: string | null;
  initiator: string | null;
};
const probe = (note: string | null = null, fail = false) =>
  sql`scope_call_probe_command(${note}::text, ${fail}::boolean)`;

test("a call runs in its tenant and actor scope with one statement and one wait", async () => {
  const actor = { subjectId: "service:probe", initiatingHumanSubjectId: "user:probe" };
  const call = () =>
    withSessionRlsActorContext(actor, () => callInRlsScope<Seen>(db, tenantA, probe()));
  // The first use of a connection also prepares the statement.
  await call();
  proxy.reset();
  expect(await call()).toEqual({
    notes: ["first"],
    account: tenantA.accountId,
    workspace: tenantA.workspaceId,
    subject: actor.subjectId,
    initiator: actor.initiatingHumanSubjectId,
  });
  expect(proxy.statements()).toHaveLength(1);
  expect(proxy.flights()).toBe(1);
  expect((await callInRlsScope<Seen>(db, tenantB, probe()))?.workspace).toBe(tenantB.workspaceId);
});

test("a call refused as stale runs in its own tenant, not in a transaction queued behind it", async () => {
  // Another result type makes the statement stale on connections that prepared it.
  const returning = async (type: string) => {
    await shared.admin.unsafe(`
      drop function if exists scope_call_probe_workspace();
      create function scope_call_probe_workspace() returns ${type} language sql volatile
        as $$ select to_json(current_setting('opengeni.workspace_id', true))::${type} $$;
      grant execute on function scope_call_probe_workspace() to opengeni_app;`);
  };
  const call = () => callInRlsScope<string>(db, tenantA, sql`scope_call_probe_workspace()`);
  const transaction = () =>
    withRlsContext(db, tenantB, async (tx) => {
      const [seen] = await rawRows<{ workspace: string }>(
        tx,
        sql`select current_setting('opengeni.workspace_id') as workspace`,
      );
      return seen!.workspace;
    });
  await returning("json");
  await call();
  await transaction();
  await returning("jsonb");
  // One connection, so BEGIN and its scope are sent before the call is refused.
  proxy.reset();
  const calling = call();
  for (let step = 0; step < 20; step += 1) await Promise.resolve();
  const running = transaction();
  const [called, seen] = await Promise.all([calling, running]);
  expect(proxy.statements()[0]).toContain("scope_call_probe_workspace()");
  expect(proxy.statements()[1]).toStartWith("begin");
  expect(seen).toBe(tenantB.workspaceId);
  expect(called).toBe(tenantA.workspaceId);
});

test("a call leaves no tenant or actor behind on its connection", async () => {
  await withSessionRlsActorContext({ subjectId: "service:probe" }, () =>
    callInRlsScope<Seen>(db, tenantA, probe()),
  );
  const [left] = await rawRows<Record<string, string | null>>(
    db,
    sql`select nullif(current_setting('opengeni.account_id', true), '') as account,
      nullif(current_setting('opengeni.workspace_id', true), '') as workspace,
      nullif(current_setting('opengeni.subject_id', true), '') as subject,
      nullif(current_setting('opengeni.private_file_owner', true), '') as owner`,
  );
  expect(left).toEqual({ account: null, workspace: null, subject: null, owner: null });
});

test("a call commits what it wrote, and nothing when it raises", async () => {
  expect((await callInRlsScope<Seen>(db, tenantA, probe("second")))?.notes).toEqual([
    "first",
    "second",
  ]);
  await expect(callInRlsScope<Seen>(db, tenantA, probe("third", true))).rejects.toMatchObject({
    cause: { code: "P0001" },
  });
  expect((await callInRlsScope<Seen>(db, tenantA, probe()))?.notes).toEqual(["first", "second"]);
});

test("a call that waited for its lock sees what the holder committed", async () => {
  await callInRlsScope<Seen>(db, tenantA, probe());
  let calling!: Promise<Seen | null>;
  await shared.admin.begin(async (holder) => {
    await holder`select pg_advisory_xact_lock(
      hashtextextended(${`session-tenancy:${tenantA.workspaceId}`}, 0))`;
    calling = callInRlsScope<Seen>(db, tenantA, probe());
    for (;;) {
      const [waiting] = await shared.admin<{ count: number }[]>`
        select count(*)::int as count from pg_locks
        where locktype = 'advisory' and not granted
          and database = (select oid from pg_database where datname = current_database())`;
      if (waiting?.count) break;
      await Bun.sleep(5);
    }
    await holder`insert into scope_call_probe values (${tenantA.workspaceId}, 'while it waited')`;
  });
  expect((await calling)?.notes).toEqual(["first", "while it waited"]);
});

test("a call inside a transaction is part of it and restores its scope", async () => {
  await expect(
    withRlsContext(db, tenantA, async (tx) => {
      expect((await callInRlsScope<Seen>(tx, tenantB, probe("nested")))?.notes).toEqual([
        "first",
        "nested",
      ]);
      const [scope] = await rawRows<{ workspace: string }>(
        tx,
        sql`select current_setting('opengeni.workspace_id', true) as workspace`,
      );
      expect(scope?.workspace).toBe(tenantA.workspaceId);
      throw new Error("roll back");
    }),
  ).rejects.toThrow("roll back");
  expect((await callInRlsScope<Seen>(db, tenantB, probe()))?.notes).toEqual(["first"]);
});

const chat = () =>
  createSession(db, {
    accountId: tenantA.accountId,
    workspaceId: tenantA.workspaceId,
    initialMessage: "hello",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });

test("a check whose allowance policy can't be read refuses", async () => {
  const check = () => checkWorkspaceAllowance(db, tenantA);
  expect(await check()).toBeNull();
  await shared.admin`revoke select on organization_privacy_preferences from opengeni_app`;
  try {
    for (const read of [check, () => withSharedReads(check)])
      await expect(read()).rejects.toMatchObject({ cause: { code: "42501" } });
  } finally {
    await shared.admin`grant select on organization_privacy_preferences to opengeni_app`;
  }
  expect(await check()).toBeNull();
});

test("an agent's Steer that can't be read is not taken for none", async () => {
  const { accountId, workspaceId } = tenantA;
  const { id: sessionId } = await chat();
  const pending = () =>
    hasPendingSteerForTurn(db, { accountId, workspaceId, sessionId, turnId: crypto.randomUUID() });
  expect(await pending()).toBe(false);
  await shared.admin`
    insert into session_system_updates (
      account_id, workspace_id, session_id, kind, classification, source_id,
      dedupe_key, summary, payload, lineage, state
    ) values (
      ${accountId}, ${workspaceId}, ${sessionId}, 'agent_steer_instruction', 'action_required',
      ${sessionId}, ${`steer:${sessionId}`}, 'a newer direction',
      ${shared.admin.json({
        type: "agent_steer_instruction",
        instruction: "a newer direction",
        operationId: crypto.randomUUID(),
      })}, ${shared.admin.json({})}, 'pending')`;
  // Only a read that finds this row fails: the other Steer checks find none.
  await shared.admin.unsafe(`
    create function unreadable_steer(kind text) returns boolean language plpgsql as $$
    begin
      if kind = 'agent_steer_instruction' then raise exception 'the Steer is unreadable'; end if;
      return true;
    end $$;
    create policy unreadable_steer on session_system_updates as restrictive for select
      using (unreadable_steer(kind::text))`);
  try {
    for (const read of [pending, () => withSharedReads(pending)])
      await expect(read()).rejects.toMatchObject({
        cause: { message: "the Steer is unreadable" },
      });
  } finally {
    await shared.admin.unsafe(`
      drop policy unreadable_steer on session_system_updates;
      drop function unreadable_steer(text)`);
  }
  expect(await pending()).toBe(true);
});

test("a usage limit read for a person runs in that person's scope", async () => {
  // The first read of a chat's limit creates its row, which tells who read it.
  await shared.admin.unsafe(`
    create table limit_readers (session_id uuid not null, subject text not null);
    grant insert on limit_readers to public;
    create function note_limit_reader() returns trigger language plpgsql as $$
    begin
      insert into public.limit_readers
        values (new.root_session_id, coalesce(current_setting('opengeni.subject_id', true), ''));
      return new;
    end $$;
    create trigger note_limit_reader before insert on opengeni_private.session_usage_limit_roots
      for each row execute function note_limit_reader()`);
  try {
    const { accountId, workspaceId, subjectId } = tenantA;
    const readers = [];
    for (const input of [{}, { subjectId }, { subjectId, runtime: true }, { runtime: true }]) {
      const { id: sessionId } = await chat();
      await shared.admin`delete from opengeni_private.session_usage_limit_roots
        where root_session_id = ${sessionId}`;
      await shared.admin`truncate limit_readers`;
      const read = await readSessionUsageLimit(db, { accountId, workspaceId, sessionId, ...input });
      expect(read.outcome).toBe("ok");
      const rows = await shared.admin<{ subject: string }[]>`select subject from limit_readers`;
      readers.push(rows.map((row) => row.subject));
    }
    expect(readers).toEqual([[""], [subjectId], [subjectId], [""]]);
  } finally {
    await shared.admin.unsafe(`
      drop trigger note_limit_reader on opengeni_private.session_usage_limit_roots;
      drop function note_limit_reader();
      drop table limit_readers`);
  }
});

test("the checks before a model request wait on the database once", async () => {
  const session = await chat();
  const delayMs = 40;
  const slow = await startPgWireProxy(shared.appUrl, { delayMs, trace: true });
  const pool = createDb(slow.url, { max: 4 });
  const scope = { accountId: tenantA.accountId, workspaceId: tenantA.workspaceId };
  const turn = { ...scope, sessionId: session.id, turnId: crypto.randomUUID() };
  const check = () =>
    withSharedReads(() =>
      Promise.all([
        checkSessionUsageLimitAdmission(pool.db, {
          ...scope,
          sessionId: session.id,
          runtime: true,
        }),
        checkWorkspaceAllowance(pool.db, { ...scope, subjectId: tenantA.subjectId }),
        hasPendingSteerForTurn(pool.db, turn),
        hasPendingTurnAdditionForTurn(pool.db, turn),
      ]),
    );
  try {
    // A connection's first use of a statement waits once more to prepare it, so
    // the pool first runs every statement on every connection.
    for (let round = 0; round < 24; round++) await check();
    // Each wait lasts the delay, so two of them take twice as long. The time is
    // measured because nobody waits for the COMMIT, which the proxy also counts.
    // A busy machine only ever takes longer.
    let fastestMs = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 10 && fastestMs >= 2 * delayMs; round++) {
      await Bun.sleep(100);
      slow.reset();
      const started = performance.now();
      const [limit, allowance, steer, addition] = await check();
      fastestMs = Math.min(fastestMs, performance.now() - started);
      expect([limit.allowed, allowance, steer, addition]).toEqual([true, null, false, false]);
    }
    expect(fastestMs).toBeLessThan(2 * delayMs);
    await Bun.sleep(100);
    expect(slow.statements().filter((text) => /^begin/i.test(text.trim()))).toHaveLength(1);
  } finally {
    await pool.close();
    await slow.close();
  }
});
