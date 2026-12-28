import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  applyCreditLedgerEntry,
  bootstrapWorkspace,
  checkUsageAllowanceBalances,
  createDb,
  grantWorkspaceCredits,
  maintainWorkspaceAllowances,
  setWorkspaceAllowance,
  usageAllowanceBalanceCheckAvailable,
  withRlsContext,
} from "../src/index";

// 2148: allowance balances recomputed from the credit ledger, incrementally.

setDefaultTimeout(180_000);
let shared: SharedTestDatabase;
let app: ReturnType<typeof createDb>;
const CHECK = "opengeni_private.check_usage_allowance_balances_v1(integer,integer)";

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("usage-allowance-balance-check");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  app = createDb(shared.appUrl, { max: 10 });
}, 180_000);
afterAll(async () => {
  await app?.close();
  await shared?.release();
});

type Scope = { accountId: string; workspaceId: string; actorSubjectId: string; subjectId: string };

async function fixture(options: { included?: number; unbilled?: boolean; grant?: number } = {}) {
  const subjectId = `user:balance:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "balance-check",
    accountExternalId: crypto.randomUUID(),
    accountName: "Balance check",
    workspaceExternalSource: "balance-check",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Balance check",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const personalId = crypto.randomUUID();
  await shared.admin`insert into workspaces(id,account_id,name) values(${personalId},${grant.accountId},'Personal')`;
  await shared.admin`insert into organization_memberships(account_id,subject_id,role,status,personal_workspace_id)
    values(${grant.accountId},${subjectId},'owner','active',${personalId})`;
  const scope: Scope = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    actorSubjectId: subjectId,
    subjectId,
  };
  await setWorkspaceAllowance(app.db, {
    ...scope,
    includedCredits: options.included ?? 1_000,
    period: "monthly",
    unbilledUsage: options.unbilled ? "list_price" : "ignore",
    expectedVersion: 0,
  });
  if (options.grant) {
    await grantWorkspaceCredits(app.db, { ...scope, operationId: "g1", credits: options.grant });
  }
  return scope;
}

async function debit(scope: Scope, micros: number) {
  await applyCreditLedgerEntry(app.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    type: "model_usage_debit",
    amountMicros: -micros,
    sourceType: "test",
    sourceId: crypto.randomUUID(),
    idempotencyKey: crypto.randomUUID(),
  });
}

async function unbilled(scope: Scope, micros: number) {
  await shared.admin`select count_unbilled_allowance_usage(${scope.accountId}::uuid,
    ${scope.workspaceId}::uuid,${scope.subjectId},${micros},'public')`;
}

type VideoEntry = { kind: "debit" | "refund"; operationId: string; micros: number };

/** Settles video entries in one transaction, in the workspace's own context. */
async function video(scope: Scope, ...entries: VideoEntry[]) {
  await withRlsContext(app.db, scope, async (tx) => {
    for (const { kind, operationId, micros } of entries) {
      await tx.execute(sql`insert into credit_ledger_entries
        (account_id,workspace_id,type,amount_micros,source_type,source_id,idempotency_key)
        values (${scope.accountId},${scope.workspaceId},${`video_generation_${kind}`},
          ${kind === "debit" ? -micros : micros},'video_generation_operation',${operationId},
          ${`credit:video_generation_${kind}:${operationId}`})`);
    }
  });
}

async function fold() {
  await maintainWorkspaceAllowances(app.db, { limit: 100 });
}

/** One whole round now, whenever the last one was. */
async function round() {
  await shared.admin`update opengeni_private.usage_allowance_balance_rounds set next_at='-infinity'`;
  return await checkUsageAllowanceBalances(app.db, { accounts: 2, budgetMs: 60_000 });
}

async function saved(scope: Scope) {
  const [row] = await shared.admin`select used_drift::int as used,grant_drift::int as grants,
      drifted_since is not null as drifted,ledger_base::int as base,ledger_from
    from opengeni_private.usage_allowance_balance_checks where workspace_id=${scope.workspaceId}`;
  return row as
    | { used: number; grants: number; drifted: boolean; base: number; ledger_from: Date }
    | undefined;
}

/** Moves what a workspace has settled and checked `hours` into the past. */
async function age(scope: Scope, hours: number) {
  await shared.admin`update credit_ledger_entries set created_at=created_at-make_interval(hours=>${hours})
    where workspace_id=${scope.workspaceId}`;
  await shared.admin`update opengeni_private.usage_allowance_balance_checks
    set ledger_from=ledger_from-make_interval(hours=>${hours}),
      baseline_at=baseline_at-make_interval(hours=>${hours})
    where workspace_id=${scope.workspaceId}`;
}

describe("allowance balances checked against the ledger", () => {
  test("the runtime role gets the check only with a later grant", async () => {
    const [before] =
      await shared.admin`select has_function_privilege('opengeni_app',${CHECK},'EXECUTE') as ok`;
    if (!before!.ok) {
      expect(await usageAllowanceBalanceCheckAvailable(app.db)).toBe(false);
      await shared.admin.unsafe(`grant execute on function ${CHECK} to opengeni_app`);
    }
    expect(await usageAllowanceBalanceCheckAvailable(app.db)).toBe(true);
    await expect(
      app.db.execute(`select * from opengeni_private.usage_allowance_balance_checks`),
    ).rejects.toThrow();
  });

  test("an existing workspace starts from where it stands; later debits must all be counted", async () => {
    const scope = await fixture({ grant: 500 });
    await debit(scope, 700);
    await fold();
    // An old balance that never matched its ledger is not reported.
    await shared.admin`update opengeni_private.workspace_allowance_counters set used=used+10_000
      where workspace_id=${scope.workspaceId} and subject_id=''`;
    expect((await round()).drifted).toBe(0);
    // Counted, still queued, from included credit and from the grant.
    await debit(scope, 600);
    await fold();
    await debit(scope, 25);
    const state = await round();
    expect(state).toMatchObject({ drifted: 0, driftMicros: 0, failed: 0, found: [] });
    expect(state.roundAgeSeconds).toBeLessThan(60);
    expect(await saved(scope)).toMatchObject({ used: 0, grants: 0, drifted: false });
  });

  test("a lost debit, a double count and a lost grant are each reported until repaired", async () => {
    const scope = await fixture({ included: 100, grant: 500 });
    await debit(scope, 200);
    await fold();
    await round();
    // Lost: the ledger has it, neither the queue nor the counters do.
    await debit(scope, 40);
    await shared.admin`delete from opengeni_private.usage_allowance_pending where workspace_id=${scope.workspaceId}`;
    const lost = await round();
    expect(lost).toMatchObject({
      drifted: 1,
      driftMicros: 40,
      found: [{ workspaceId: scope.workspaceId, usedDriftMicros: -40, grantDriftMicros: 0 }],
    });
    // It stays reported by the gauge, is logged once, and is not forgotten
    // when its ledger row falls behind the range a check reads.
    await age(scope, 3);
    await debit(scope, 5);
    await round();
    await age(scope, 3);
    const later = await round();
    expect(later).toMatchObject({ drifted: 1, driftMicros: 40, found: [] });
    // Double counted on top: the net is what is wrong.
    await shared.admin`update opengeni_private.workspace_allowance_counters set used=used+140
      where workspace_id=${scope.workspaceId} and subject_id=''`;
    expect((await round()).driftMicros).toBe(100);
    await shared.admin`update opengeni_private.workspace_allowance_counters set used=used-100
      where workspace_id=${scope.workspaceId} and subject_id=''`;
    expect(await round()).toMatchObject({ drifted: 0, driftMicros: 0 });
    // A grant that lost credit nobody spent.
    await fold();
    await shared.admin`update opengeni_private.workspace_allowance_grants set remaining=remaining-7
      where workspace_id=${scope.workspaceId}`;
    expect(await round()).toMatchObject({
      drifted: 1,
      found: [{ workspaceId: scope.workspaceId, usedDriftMicros: 0, grantDriftMicros: 7 }],
    });
    await shared.admin`update opengeni_private.workspace_allowance_grants set remaining=remaining+7
      where workspace_id=${scope.workspaceId}`;
    expect((await round()).drifted).toBe(0);
  });

  test("a workspace created since the checks began is compared from its first debit", async () => {
    await round();
    const scope = await fixture();
    await debit(scope, 30);
    await fold();
    // Lost before this workspace was ever checked.
    await debit(scope, 12);
    await shared.admin`delete from opengeni_private.usage_allowance_pending where workspace_id=${scope.workspaceId}`;
    expect((await round()).found).toEqual([
      { workspaceId: scope.workspaceId, usedDriftMicros: -12, grantDriftMicros: 0 },
    ]);
    await shared.admin`delete from workspaces where id=${scope.workspaceId}`;
    expect((await round()).drifted).toBe(0);
  });

  test("usage that debits no credits, counted or not, is not drift", async () => {
    const counted = await fixture({ unbilled: true });
    const ignored = await fixture();
    for (const scope of [counted, ignored]) {
      await unbilled(scope, 300);
      await debit(scope, 20);
    }
    await fold();
    expect((await round()).drifted).toBe(0);
    for (const scope of [counted, ignored]) {
      await unbilled(scope, 50);
      await debit(scope, 5);
    }
    expect((await round()).drifted).toBe(0);
    // Turned off and on again between two checks.
    await setWorkspaceAllowance(app.db, {
      ...counted,
      includedCredits: 10,
      period: "monthly",
      unbilledUsage: "ignore",
      expectedVersion: 1,
    });
    await unbilled(counted, 70);
    await fold();
    expect((await round()).drifted).toBe(0);
    const [row] = await shared.admin`select used::int as used,unbilled_used::int as unbilled
      from opengeni_private.workspace_allowance_counters
      where workspace_id=${counted.workspaceId} and subject_id=''`;
    expect(row).toEqual({ used: 375, unbilled: 350 });
  });

  test("refunded videos come off both sides, before and after the start, folded or queued", async () => {
    const scope = await fixture({ included: 10, grant: 1_000 });
    const before = crypto.randomUUID();
    await video(scope, { kind: "debit", operationId: before, micros: 50 });
    await fold();
    await round();
    const folded = crypto.randomUUID();
    const queued = crypto.randomUUID();
    await video(scope, { kind: "debit", operationId: folded, micros: 80 });
    await fold();
    await video(scope, { kind: "debit", operationId: queued, micros: 90 });
    await video(scope, { kind: "refund", operationId: before, micros: 50 });
    await video(scope, { kind: "refund", operationId: folded, micros: 80 });
    await video(scope, { kind: "refund", operationId: queued, micros: 90 });
    expect((await round()).drifted).toBe(0);
    // Two refunds in one transaction: the second cancels a debit that is
    // still queued, so it never gets an allocation.
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    await video(scope, { kind: "debit", operationId: first, micros: 11 });
    await fold();
    await video(
      scope,
      { kind: "refund", operationId: first, micros: 11 },
      { kind: "debit", operationId: second, micros: 13 },
      { kind: "refund", operationId: second, micros: 13 },
    );
    await fold();
    expect((await round()).drifted).toBe(0);
    await debit(scope, 9);
    expect((await round()).drifted).toBe(0);
  });

  test("checks agree while debits and folds commit around them", async () => {
    const scopes = [await fixture({ grant: 400 }), await fixture({ unbilled: true })];
    await round();
    const load = { running: true };
    const writers = scopes.flatMap((scope) =>
      [1, 2, 3].map(async (n) => {
        while (load.running) await debit(scope, n);
      }),
    );
    const folds = (async () => {
      while (load.running) await fold();
    })();
    for (let i = 0; i < 15; i += 1) expect((await round()).drifted).toBe(0);
    load.running = false;
    await Promise.all([...writers, folds]);
    expect((await round()).drifted).toBe(0);
  });

  test("a second worker reads the state without waiting; between rounds nothing is compared", async () => {
    await round();
    expect((await checkUsageAllowanceBalances(app.db)).checked).toBe(0);
    await shared.admin`update opengeni_private.usage_allowance_balance_rounds set next_at='-infinity'`;
    await shared.admin.begin(async (tx) => {
      await tx`select 1 from opengeni_private.usage_allowance_balance_rounds for update`;
      expect(await checkUsageAllowanceBalances(app.db)).toMatchObject({ checked: 0, drifted: 0 });
    });
    expect((await checkUsageAllowanceBalances(app.db)).checked).toBeGreaterThan(0);
  });

  test("an organization that can never be checked keeps the round from counting as done", async () => {
    const healthy = await fixture();
    const broken = await fixture();
    for (const scope of [healthy, broken]) await debit(scope, 5);
    await fold();
    await shared.admin.unsafe(`
      create function public.refuse_balance_check() returns trigger language plpgsql as
        $$ begin raise exception 'refused'; end $$;
      create trigger refuse_balance_check before insert on opengeni_private.usage_allowance_balance_checks
        for each row when (new.account_id='${broken.accountId}') execute function public.refuse_balance_check()`);
    try {
      // As if no round had ever checked everything.
      await shared.admin`update opengeni_private.usage_allowance_balance_rounds
        set completed_at=null,started_at=clock_timestamp()-interval '4 hours'`;
      for (let i = 0; i < 2; i += 1) {
        const state = await round();
        expect(state.failed).toBe(1);
        expect(state.roundAgeSeconds).toBeGreaterThan(3 * 3_600);
      }
      expect(await saved(healthy)).toBeDefined();
      expect(await saved(broken)).toBeUndefined();
      // The same after rounds that did check everything.
      await shared.admin`update opengeni_private.usage_allowance_balance_rounds
        set completed_at=clock_timestamp()-interval '5 hours'`;
      expect((await round()).roundAgeSeconds).toBeGreaterThan(4 * 3_600);
    } finally {
      await shared.admin.unsafe(`drop trigger refuse_balance_check
        on opengeni_private.usage_allowance_balance_checks; drop function public.refuse_balance_check()`);
    }
    const repaired = await round();
    expect(repaired.failed).toBe(0);
    expect(repaired.roundAgeSeconds).toBeLessThan(60);
  });

  test("the age of the oldest waiting usage", async () => {
    await fold();
    expect((await checkUsageAllowanceBalances(app.db)).oldestPendingSeconds).toBe(0);
    const scope = await fixture();
    await debit(scope, 1);
    await shared.admin`update opengeni_private.usage_allowance_pending
      set settled_at=settled_at-interval '10 minutes' where workspace_id=${scope.workspaceId}`;
    const waiting = (await checkUsageAllowanceBalances(app.db)).oldestPendingSeconds;
    expect(waiting).toBeGreaterThan(599);
    expect(waiting).toBeLessThan(700);
  });

  test("a check reads only the ledger rows since the last one", async () => {
    const scope = await fixture();
    await debit(scope, 3);
    await fold();
    await round();
    await age(scope, 5);
    await shared.admin`insert into credit_ledger_entries
      (account_id,workspace_id,type,amount_micros,source_type,source_id,idempotency_key,created_at)
      select ${scope.accountId},null,'credit_purchase',1,'test',i::text,gen_random_uuid()::text,now()-interval '1 day'
      from generate_series(1,20000) i`;
    await shared.admin`analyze credit_ledger_entries`;
    await round();
    await debit(scope, 4);
    await shared.admin`update opengeni_private.usage_allowance_balance_rounds set next_at='-infinity'`;
    const rows = await shared.admin.begin(async (tx) => {
      await tx`select opengeni_private.check_usage_allowance_balances_v1(1000,3600)`;
      const [row] =
        await tx`select coalesce(sum(coalesce(idx_tup_fetch,0)+seq_tup_read),0)::int as n
        from pg_stat_xact_user_tables where relname='credit_ledger_entries'`;
      return row!.n as number;
    });
    expect(rows).toBeLessThan(5_000);
    expect(await saved(scope)).toMatchObject({ used: 0 });
  });
});
