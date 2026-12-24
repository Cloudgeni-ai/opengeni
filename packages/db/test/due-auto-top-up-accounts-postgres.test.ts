import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  applyCreditDebitAfterUse,
  applyCreditLedgerEntry,
  billingAutoTopUpStore,
  createDb,
  dueAutoTopUpAccountsAvailable,
  enqueueBillingAutoTopUpNotification,
  ensureManagedAccessForUser,
  grantPlanCreditPeriod,
  listDueAutoTopUpAccounts,
  nestedPostgresSqlState,
  upsertBillingCustomer,
  upsertOrganizationPlan,
  type AutoTopUpAccountStore,
  type AutoTopUpIntent,
  type DbClient,
} from "../src";

// The list may name an organization with nothing to do, but must never leave
// one out that StripeAutoTopUps.process would act on. `work` asks the same
// questions process does, so the two can be compared.

let fixture: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
const routine = "opengeni_private.due_auto_top_up_accounts_v1(boolean, uuid, integer)";
const M = 1_000_000;

beforeAll(async () => {
  fixture = await acquireRestrictedRuntimeTestDatabase("due-auto-top-up", "due_topup_data");
  if (!fixture) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(fixture.appUrl, { max: 4, searchPath: fixture.schema });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await fixture?.release();
}, 180_000);

test("the runtime cannot use the list until a later release grants it, and nobody else ever can", async () => {
  if (!client || !fixture) return;
  expect(await dueAutoTopUpAccountsAvailable(client.db)).toBe(false);
  let error: unknown;
  try {
    await listDueAutoTopUpAccounts(client.db, { unfinished: false, after: null, limit: 10 });
  } catch (caught) {
    error = caught;
  }
  expect(nestedPostgresSqlState(error)).toBe("42501");
  const [definition] = await fixture.admin`
    select p.prosecdef as definer, p.proconfig as config, exists (
        select 1 from aclexplode(p.proacl) acl where acl.grantee = 0) as public_execute,
      pg_get_function_result(p.oid) as result
    from pg_proc p where p.oid = ${routine}::regprocedure`;
  expect(definition).toEqual({
    definer: true,
    config: [`search_path=pg_catalog, ${fixture.schema}, pg_temp`],
    public_execute: false,
    result: "TABLE(account_id uuid)",
  });
  await fixture.admin.unsafe(`grant execute on function ${routine} to opengeni_app`);
  expect(await dueAutoTopUpAccountsAvailable(client.db)).toBe(true);
}, 180_000);

const store = () => billingAutoTopUpStore(client!.db, enqueueBillingAutoTopUpNotification);
const locked = <T>(accountId: string, run: (account: AutoTopUpAccountStore) => Promise<T>) =>
  store().locked(accountId, run);

async function organization(input: { cap?: number; card?: boolean } = {}) {
  const userId = crypto.randomUUID();
  const access = await ensureManagedAccessForUser(client!.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Top-up owner",
  });
  const accountId = access.defaultAccountId!;
  const subject = `user:${userId}`;
  const request = {
    accountId,
    enabled: true,
    thresholdMicros: 10 * M,
    amountMicros: 25 * M,
    monthlyCapMicros: input.cap ?? 100 * M,
    idempotencyKey: crypto.randomUUID(),
  };
  await locked(accountId, (account) => account.update(subject, request));
  if (input.card !== false) {
    await upsertBillingCustomer(client!.db, {
      accountId,
      provider: "stripe:test",
      providerCustomerId: `cus_${userId}`,
      email: null,
    });
    const key = crypto.randomUUID();
    await locked(accountId, async (account) => {
      await account.startSetup(subject, key, "stripe:test", `cus_${userId}`);
      await account.finishSetup({
        key,
        subject,
        provider: "stripe:test",
        customerId: `cus_${userId}`,
        methodId: `pm_${userId}`,
        brand: "visa",
        last4: "4242",
      });
    });
  }
  const intent: AutoTopUpIntent = {
    provider: "stripe:test",
    customerId: `cus_${userId}`,
    paymentMethodId: `pm_${userId}`,
    consentSubject: subject,
    settingsRevision: request.idempotencyKey,
    taxCalculationId: "taxcalc_test",
    taxExpiresAt: 2_000_000_000,
    receiptEmail: null,
  };
  const reserve = () =>
    locked(accountId, async (account) => {
      const operation = await account.reserve({
        key: crypto.randomUUID(),
        creditMicros: 25 * M,
        chargeMicros: 27_500_000,
        intent,
      });
      await account.bind(operation.operation_key, `pi_${operation.operation_key}`);
      return (await account.operation(operation.operation_key))!;
    });
  const charge = async () => {
    const operation = await reserve();
    await locked(accountId, (account) => account.succeeded(operation, new Date().toISOString()));
  };
  const change = (terms: Partial<typeof request>) =>
    locked(accountId, (account) =>
      account.update(subject, { ...request, ...terms, idempotencyKey: crypto.randomUUID() }),
    );
  return { accountId, subject, reserve, charge, change };
}

let serial = 0;
const credit = (
  accountId: string,
  amountMicros: number,
  extra: { type?: string; eligibleModelIds?: string[] } = {},
) =>
  applyCreditLedgerEntry(client!.db, {
    accountId,
    type: extra.type ?? "credit_topup",
    amountMicros,
    idempotencyKey: `due-test-${++serial}`,
    ...(extra.eligibleModelIds ? { eligibleModelIds: extra.eligibleModelIds } : {}),
  } as Parameters<typeof applyCreditLedgerEntry>[1]);

async function plan(accountId: string) {
  const period = {
    accountId,
    planKey: "pro" as const,
    periodStart: new Date(Date.now() - 1000),
    periodEnd: new Date(Date.now() + 3_600_000),
    stripeSubscriptionId: `sub_${crypto.randomUUID()}`,
  };
  await upsertOrganizationPlan(client!.db, {
    ...period,
    status: "active",
    currentPeriodStart: period.periodStart,
    currentPeriodEnd: period.periodEnd,
  });
  await grantPlanCreditPeriod(client!.db, period);
}

/** Rewrites history no supported path can change: past months, missing totals. */
const rewrite = (statement: string) =>
  fixture!.admin.begin(async (tx) => {
    await tx.unsafe(`set local search_path to ${fixture!.schema}, public`);
    await tx.unsafe("set local session_replication_role = replica");
    await tx.unsafe(statement);
  });

async function listed(unfinished: boolean, limit = 100): Promise<string[]> {
  const all: string[] = [];
  for (;;) {
    const page = await listDueAutoTopUpAccounts(client!.db, {
      unfinished,
      after: all.at(-1) ?? null,
      limit,
    });
    all.push(...page);
    if (page.length < limit) return all;
  }
}

/** What process would find for one organization, asked its way. */
const work = (accountId: string) =>
  locked(accountId, async (account) => {
    const settings = await account.settings();
    const undelivered = await fixture!.admin`
      select 1 from ${fixture!.admin(fixture!.schema)}.billing_auto_top_up_operations
      where account_id = ${accountId} and state <> 'pending' and notification_delivered_at is null`;
    if ((await account.pending()) || undelivered.length > 0) return "unfinished";
    if (!settings?.enabled || !settings.payment_method_id || settings.failure_reason) return null;
    if ((await account.balance()) >= settings.threshold_micros) return null;
    // At the cap process only sends one notice a month per settings revision.
    const required = settings.cap_required_micros ?? settings.amount_micros;
    if ((await account.spent()) + required > settings.monthly_cap_micros) {
      const key = `auto-top-up:cap:${accountId}:${(await account.clock()).month}:${settings.revision}`;
      const told = await fixture!.admin`
        select 1 from ${fixture!.admin(fixture!.schema)}.billing_credit_notifications
        where account_id = ${accountId} and operation_key = ${key}`;
      if (told.length > 0) return null;
    }
    return "fresh";
  });

async function where(accountId: string) {
  const [unfinished, fresh] = [await listed(true), await listed(false)];
  const found = await work(accountId);
  if (found === "unfinished") expect(unfinished).toContain(accountId);
  return { unfinished: unfinished.includes(accountId), fresh: fresh.includes(accountId) };
}
const NOWHERE = { unfinished: false, fresh: false };
const FRESH = { unfinished: false, fresh: true };
const UNFINISHED = { unfinished: true, fresh: false };

test("only organizations with top-ups on, a card and too little purchased credit are listed", async () => {
  if (!client) return;
  const org = await organization();
  expect(await where(org.accountId)).toEqual(FRESH);
  await credit(org.accountId, 10 * M);
  // Exactly the threshold is enough, as for process.
  expect(await work(org.accountId)).toBeNull();
  expect(await where(org.accountId)).toEqual(NOWHERE);
  await org.change({ thresholdMicros: 20 * M });
  expect(await where(org.accountId)).toEqual(FRESH);
  await org.change({ enabled: false, thresholdMicros: 20 * M });
  expect(await where(org.accountId)).toEqual(NOWHERE);

  const noCard = await organization({ card: false });
  expect(await where(noCard.accountId)).toEqual(NOWHERE);
}, 180_000);

test("plan and promotional credit do not hide an organization out of purchased credit", async () => {
  if (!client) return;
  const onPlan = await organization();
  await plan(onPlan.accountId);
  expect(await work(onPlan.accountId)).toBe("fresh");
  expect(await where(onPlan.accountId)).toEqual(FRESH);
  // Enough purchased credit on top of the untouched plan: not listed.
  await credit(onPlan.accountId, 50 * M);
  expect(await work(onPlan.accountId)).toBeNull();
  expect(await where(onPlan.accountId)).toEqual(NOWHERE);

  const promotional = await organization();
  await credit(promotional.accountId, 40 * M, { type: "grant", eligibleModelIds: ["model-a"] });
  expect(await work(promotional.accountId)).toBe("fresh");
  expect(await where(promotional.accountId)).toEqual(FRESH);
  await credit(promotional.accountId, 10 * M);
  expect(await work(promotional.accountId)).toBeNull();
  expect(await where(promotional.accountId)).toEqual(NOWHERE);
}, 180_000);

test("a plan period that ended without its expiry entry still counts against the balance", async () => {
  if (!client || !fixture) return;
  const org = await organization();
  await plan(org.accountId);
  await rewrite(`update plan_credit_periods set period_end = now() - interval '1 second'
    where account_id = '${org.accountId}'`);
  expect(await work(org.accountId)).toBe("fresh");
  expect(await where(org.accountId)).toEqual(FRESH);
}, 180_000);

test("promotional credit already spent is not taken off again", async () => {
  if (!client) return;
  const org = await organization();
  await credit(org.accountId, 40 * M, { type: "grant", eligibleModelIds: ["model-a"] });
  await credit(org.accountId, 10 * M);
  const key = crypto.randomUUID();
  const spent = await applyCreditDebitAfterUse(client.db, {
    accountId: org.accountId,
    type: "model_debit",
    amountMicros: 40 * M,
    usage: "model-a",
    sourceType: "model_response",
    sourceId: key,
    idempotencyKey: key,
  });
  expect(spent.grantDebitedMicros).toBe(40 * M);
  expect(await work(org.accountId)).toBeNull();
  expect(await where(org.accountId)).toEqual(NOWHERE);
}, 180_000);

test("an organization without ready totals is listed, never assumed to have credit", async () => {
  if (!client || !fixture) return;
  const org = await organization();
  await credit(org.accountId, 50 * M);
  expect(await where(org.accountId)).toEqual(NOWHERE);
  await rewrite(`update credit_ledger_account_totals set ready = false
    where account_id = '${org.accountId}'`);
  expect(await where(org.accountId)).toEqual(FRESH);
  await rewrite(`delete from credit_ledger_account_totals where account_id = '${org.accountId}'`);
  expect(await where(org.accountId)).toEqual(FRESH);
}, 180_000);

test("at its cap an organization is listed until its notice exists, then again next month or with new settings", async () => {
  if (!client || !fixture) return;
  const org = await organization({ cap: 30 * M });
  await org.charge();
  await credit(org.accountId, -20 * M, { type: "adjustment" });
  expect(await work(org.accountId)).toBe("fresh");
  // Capped, but nobody was told yet.
  expect(await where(org.accountId)).toEqual(FRESH);
  const tell = () =>
    locked(org.accountId, async (account) => account.capReached((await account.settings())!));
  await tell();
  expect(await where(org.accountId)).toEqual(NOWHERE);

  // A higher cap is a new revision.
  await org.change({ monthlyCapMicros: 60 * M });
  expect(await where(org.accountId)).toEqual(FRESH);
  await org.change({ monthlyCapMicros: 30 * M });
  await tell();
  expect(await where(org.accountId)).toEqual(NOWHERE);

  // The same charge and notice one month earlier no longer hold it back.
  await rewrite(`
    update billing_auto_top_up_operations set
      reservation_month = (reservation_month - interval '1 month')::date,
      charged_at = charged_at - interval '32 days' where account_id = '${org.accountId}';
    update billing_credit_notifications n set operation_key =
      'auto-top-up:cap:' || n.account_id || ':'
        || to_char(date_trunc('month', now() at time zone 'UTC') - interval '1 month', 'YYYY-MM-DD')
        || ':' || s.revision
      from billing_auto_top_up_settings s
      where s.account_id = n.account_id and n.account_id = '${org.accountId}'
        and n.operation_key like '%' || s.revision`);
  expect(await where(org.accountId)).toEqual(FRESH);
}, 180_000);

test("a cap notice alone hides nobody whose cap has room again", async () => {
  if (!client || !fixture) return;
  const org = await organization({ cap: 30 * M });
  await org.charge();
  await credit(org.accountId, -20 * M, { type: "adjustment" });
  await locked(org.accountId, async (account) => account.capReached((await account.settings())!));
  expect(await where(org.accountId)).toEqual(NOWHERE);
  await rewrite(`update billing_auto_top_up_operations set
      reservation_month = (reservation_month - interval '1 month')::date,
      charged_at = charged_at - interval '32 days' where account_id = '${org.accountId}'`);
  expect(await where(org.accountId)).toEqual(FRESH);
}, 180_000);

test("a charge reserved last month but paid this month still counts towards this month's cap", async () => {
  if (!client || !fixture) return;
  const org = await organization({ cap: 30 * M });
  await org.charge();
  await credit(org.accountId, -20 * M, { type: "adjustment" });
  await locked(org.accountId, async (account) => account.capReached((await account.settings())!));
  await rewrite(`update billing_auto_top_up_operations set
      reservation_month = (reservation_month - interval '1 month')::date
    where account_id = '${org.accountId}'`);
  expect(await locked(org.accountId, (account) => account.spent())).toBe(27_500_000);
  expect(await where(org.accountId)).toEqual(NOWHERE);
}, 180_000);

test("the cap is compared with the full charge, tax included, once that is known", async () => {
  if (!client) return;
  // 27.5 spent: another 25 would fit, but the 27.5 it costs with tax does not.
  const org = await organization({ cap: 54 * M });
  await org.charge();
  await credit(org.accountId, -20 * M, { type: "adjustment" });
  await locked(org.accountId, async (account) =>
    account.capReached((await account.settings())!, 27_500_000),
  );
  expect(await where(org.accountId)).toEqual(NOWHERE);
}, 180_000);

test("payments in progress and undelivered results are unfinished work, also after switching top-ups off", async () => {
  if (!client || !fixture) return;
  const org = await organization();
  const operation = await org.reserve();
  expect(await where(org.accountId)).toEqual(UNFINISHED);
  await org.change({ enabled: false });
  expect(await where(org.accountId)).toEqual(UNFINISHED);
  // Settled by a process that could not pass the result on.
  await billingAutoTopUpStore(client.db).locked(org.accountId, (account) =>
    account.succeeded(operation, new Date().toISOString()),
  );
  expect(await where(org.accountId)).toEqual(UNFINISHED);
  await locked(org.accountId, (account) => account.deliverOutstanding());
  expect(await where(org.accountId)).toEqual(NOWHERE);

  const declined = await organization();
  const failed = await declined.reserve();
  await locked(declined.accountId, (account) => account.failed(failed, "Card declined."));
  expect(await where(declined.accountId)).toEqual(NOWHERE);
}, 180_000);

test("pages are bounded and in id order, and together equal the whole list", async () => {
  if (!client) return;
  for (let i = 0; i < 5; i++) {
    const org = await organization();
    if (i % 2 === 0) await org.reserve();
  }
  for (const unfinished of [true, false]) {
    const whole = await listed(unfinished);
    expect(whole.length).toBeGreaterThanOrEqual(2);
    expect(whole).toEqual([...new Set(whole)].sort());
    expect(await listed(unfinished, 1)).toEqual(whole);
    expect(await listed(unfinished, 2)).toEqual(whole);
    const none = { unfinished, after: null, limit: 0 };
    expect(await listDueAutoTopUpAccounts(client.db, none)).toEqual([]);
    expect(await listDueAutoTopUpAccounts(client.db, { ...none, limit: -5 })).toEqual([]);
  }
}, 180_000);

test("nobody process would act on is missing from the lists", async () => {
  if (!client || !fixture) return;
  const [unfinished, fresh] = [await listed(true), await listed(false)];
  const everyone = await fixture.admin<{ account_id: string }[]>`
    select account_id from ${fixture.admin(fixture.schema)}.billing_auto_top_up_settings`;
  expect(everyone.length).toBeGreaterThan(10);
  for (const { account_id } of everyone) {
    const found = await work(account_id);
    if (found === "unfinished") expect(unfinished).toContain(account_id);
    if (found === "fresh") expect(fresh).toContain(account_id);
  }
}, 180_000);
