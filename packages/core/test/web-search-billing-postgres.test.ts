import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  applyCreditLedgerEntry,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getBillingBalance,
  grantPlanCreditPeriod,
  setMemberAllowance,
  setWorkspaceAllowance,
  submitHumanPromptInTransaction,
  upsertOrganizationPlan,
  withWorkspaceSubjectSessionActivityRls,
} from "@opengeni/db";
import {
  acquireSharedTestDatabase,
  foldUsageAllowances,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  WEB_SEARCH_CREDITS_DISABLED_MESSAGE,
  WEB_SEARCH_DEBIT_TYPE,
  WebSearchBillingRefusedError,
  createWebSearchBilling,
  settleHostedWebSearchUsage,
  type WebSearchCallScope,
} from "../src/domain/web-search-billing";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("web-search-billing");
  if (!acquired) throw new Error("Web search billing verification requires PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const billed = testSettings({
  billingMode: "stripe",
  usageLimitsMode: "none",
  sandboxBackend: "none",
});

async function fixture(
  options: {
    credits?: number;
    modelScopedCredits?: number;
    billingOrigin?: "app" | "api";
    /** A Free plan period whose monthly credit is scoped to another model. */
    freePlan?: boolean;
  } = {},
) {
  const human = `user:web-search:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "web-search-billing",
    accountExternalId: crypto.randomUUID(),
    accountName: "Web search",
    workspaceExternalSource: "web-search-billing",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Web search",
    subjectId: human,
  });
  const grant = access.workspaceGrants[0]!;
  const personalId = crypto.randomUUID();
  await shared.admin`insert into workspaces(id,account_id,name)
    values(${personalId},${grant.accountId},'Personal')`;
  await shared.admin`insert into organization_memberships
    (account_id,subject_id,role,status,personal_workspace_id)
    values(${grant.accountId},${human},'owner','active',${personalId})`;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "Find the news",
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: human },
  });
  await withWorkspaceSubjectSessionActivityRls(client.db, grant.workspaceId, human, (tx) =>
    submitHumanPromptInTransaction(tx, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      subjectId: human,
      actor: { type: "human", subjectId: human },
      operationKey: crypto.randomUUID(),
      delivery: "send",
      text: "Search the web",
      resources: [],
      model: "scripted-model",
      reasoningEffort: "medium",
      reasoningEffortFallback: "medium",
      source: "user",
      ...(options.billingOrigin ? { billingOrigin: options.billingOrigin } : {}),
    }),
  );
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`Fixture claim failed: ${claimed.reason}`);
  if (options.credits) {
    await applyCreditLedgerEntry(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      type: "grant",
      amountMicros: options.credits,
      sourceType: "test_grant",
      sourceId: crypto.randomUUID(),
      idempotencyKey: `test:web-search-grant:${grant.workspaceId}`,
    });
  }
  if (options.modelScopedCredits) {
    // Like the Free plan's monthly credit: spendable on the turn's model only.
    await applyCreditLedgerEntry(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      type: "grant",
      amountMicros: options.modelScopedCredits,
      eligibleModelIds: ["scripted-model"],
      sourceType: "test_grant",
      sourceId: crypto.randomUUID(),
      idempotencyKey: `test:web-search-scoped-grant:${grant.workspaceId}`,
    });
  }
  if (options.freePlan) {
    // The Free plan's monthly credit takes its model scope from the
    // verified-signup trial: here a model other than the turn's.
    await applyCreditLedgerEntry(client.db, {
      accountId: grant.accountId,
      type: "grant",
      amountMicros: 1_000_000,
      sourceType: "verified_signup_trial",
      sourceId: human,
      idempotencyKey: `verified-signup-trial:v1:${human}`,
      eligibleModelIds: ["other-model"],
    });
    const period = {
      accountId: grant.accountId,
      planKey: "free",
      periodStart: new Date(Date.now() - 1000),
      periodEnd: new Date(Date.now() + 3_600_000),
    };
    await upsertOrganizationPlan(client.db, {
      ...period,
      status: "active",
      currentPeriodStart: period.periodStart,
      currentPeriodEnd: period.periodEnd,
    });
    await grantPlanCreditPeriod(client.db, period);
  }
  const scope: WebSearchCallScope = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    turnId: claimed.turn.id,
    attemptId,
  };
  return { scope, human };
}

describe("web search credit billing", () => {
  test("settlement records the receipt and one idempotent debit attributed to the turn's human", async () => {
    const { scope, human } = await fixture({ credits: 1_000_000 });
    await setWorkspaceAllowance(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      actorSubjectId: human,
      includedCredits: 1_000_000,
      period: "monthly",
      expectedVersion: 0,
    });
    const billing = createWebSearchBilling({ db: client.db, settings: billed });
    await billing.admit(scope, 5_000);
    const cost = {
      operationId: crypto.randomUUID(),
      operation: "search" as const,
      provider: "brave",
      providerMicros: 5_000,
      creditMicros: 5_250,
      marginBps: 500,
      basis: "list_price" as const,
    };
    await billing.settle(scope, cost);
    // A retried settlement of the same call never charges twice.
    await billing.settle(scope, cost);
    const ledger = await shared.admin<
      {
        type: string;
        amount_micros: string;
        source_type: string;
        metadata: Record<string, unknown>;
      }[]
    >`select type, amount_micros, source_type, metadata from credit_ledger_entries
        where account_id=${scope.accountId} and type=${WEB_SEARCH_DEBIT_TYPE}`;
    expect(ledger).toHaveLength(1);
    expect(Number(ledger[0]!.amount_micros)).toBe(-5_250);
    expect(ledger[0]!.source_type).toBe("web_search");
    expect(ledger[0]!.metadata).toMatchObject({
      turnId: scope.turnId,
      initiatingHumanSubjectId: human,
      provider: "brave",
      providerCostMicros: 5_000,
      marginBps: 500,
    });
    const usage = await shared.admin<
      { event_type: string; quantity: string; turn_attempt_id: string }[]
    >`select event_type, quantity, turn_attempt_id from usage_events
        where account_id=${scope.accountId} and source_resource_type='web_search'
        order by event_type`;
    expect(usage.map((row) => [row.event_type, Number(row.quantity)])).toEqual([
      ["web_search.cost", 5_250],
      ["web_search.search_requests", 1],
    ]);
    expect(usage.every((row) => row.turn_attempt_id === scope.attemptId)).toBe(true);
    await foldUsageAllowances(shared.admin, scope.workspaceId);
    const counters = await shared.admin<{ subject_id: string; used: string }[]>`
        select subject_id, used from opengeni_private.workspace_allowance_counters
        where workspace_id=${scope.workspaceId} order by subject_id`;
    expect(counters.map((row) => [row.subject_id, Number(row.used)])).toEqual([
      ["", 5_250],
      [human, 5_250],
    ]);
  }, 180_000);

  test("paid calls are refused without credits or with an exhausted member allowance", async () => {
    const broke = await fixture();
    const billing = createWebSearchBilling({ db: client.db, settings: billed });
    const refusal = await billing.admit(broke.scope, 5_000).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(WebSearchBillingRefusedError);
    expect((refusal as WebSearchBillingRefusedError).code).toBe("insufficient_credits");
    // Free calls are never refused.
    await billing.admit(broke.scope, 0);

    const limited = await fixture({ credits: 1_000_000 });
    const policy = {
      accountId: limited.scope.accountId,
      workspaceId: limited.scope.workspaceId,
      actorSubjectId: limited.human,
    };
    await setWorkspaceAllowance(client.db, {
      ...policy,
      includedCredits: 1_000_000,
      period: "monthly",
      expectedVersion: 0,
    });
    await setMemberAllowance(client.db, {
      ...policy,
      subjectId: limited.human,
      rule: { credits: 1_000 },
      expectedVersion: 0,
    });
    await billing.settle(limited.scope, {
      operationId: crypto.randomUUID(),
      operation: "fetch",
      provider: "exa",
      providerMicros: 1_000,
      creditMicros: 1_050,
      marginBps: 500,
      basis: "provider_reported",
    });
    const exhausted = await billing.admit(limited.scope, 1_000).catch((error: unknown) => error);
    expect((exhausted as WebSearchBillingRefusedError).code).toBe("allowance_exhausted");
  }, 180_000);

  test("a workspace that turned Opengeni credits off is refused paid calls and never debited", async () => {
    const { scope } = await fixture({ credits: 1_000_000 });
    const setCredits = async (allow: boolean) =>
      await shared.admin`update workspaces
        set settings = settings || ${shared.admin.json({ allowCreditModels: allow })}
        where id=${scope.workspaceId}`;
    await setCredits(false);
    const billing = createWebSearchBilling({ db: client.db, settings: billed });
    const refusal = await billing.admit(scope, 5_000).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(WebSearchBillingRefusedError);
    expect((refusal as WebSearchBillingRefusedError).code).toBe("credits_disabled");
    expect((refusal as Error).message).toBe(WEB_SEARCH_CREDITS_DISABLED_MESSAGE);
    // Free providers stay available with credits off.
    await billing.admit(scope, 0);
    // A call admitted before the switch flipped (or priced only by the
    // provider's reported cost) settles without a debit.
    const cost = {
      operationId: crypto.randomUUID(),
      operation: "search" as const,
      provider: "brave",
      providerMicros: 5_000,
      creditMicros: 5_250,
      marginBps: 500,
      basis: "provider_reported" as const,
    };
    await billing.settle(scope, cost);
    const usage = await shared.admin<{ event_type: string }[]>`
        select event_type from usage_events where account_id=${scope.accountId}
          and source_resource_type='web_search'`;
    expect(usage.map((row) => row.event_type)).toEqual(["web_search.search_requests"]);
    const debits = await shared.admin`select 1 from credit_ledger_entries
        where account_id=${scope.accountId} and type=${WEB_SEARCH_DEBIT_TYPE}`;
    expect(debits).toHaveLength(0);

    // Turning credits back on restores paid search.
    await setCredits(true);
    await billing.admit(scope, 5_000);
    await billing.settle(scope, { ...cost, operationId: crypto.randomUUID() });
    const after = await shared.admin`select 1 from credit_ledger_entries
        where account_id=${scope.accountId} and type=${WEB_SEARCH_DEBIT_TYPE}`;
    expect(after).toHaveLength(1);
  }, 180_000);

  test("deployments without credit billing record request counts only", async () => {
    const { scope } = await fixture();
    const billing = createWebSearchBilling({
      db: client.db,
      settings: testSettings({ billingMode: "disabled", usageLimitsMode: "none" }),
    });
    await billing.admit(scope, 5_000);
    await billing.settle(scope, {
      operationId: crypto.randomUUID(),
      operation: "search",
      provider: "tavily",
      providerMicros: 8_000,
      creditMicros: 8_400,
      marginBps: 500,
      basis: "provider_reported",
    });
    const rows = await shared.admin<{ event_type: string }[]>`
        select event_type from usage_events where account_id=${scope.accountId}
          and source_resource_type='web_search'`;
    expect(rows.map((row) => row.event_type)).toEqual(["web_search.search_requests"]);
    const debits = await shared.admin`select 1 from credit_ledger_entries
        where account_id=${scope.accountId} and type=${WEB_SEARCH_DEBIT_TYPE}`;
    expect(debits).toHaveLength(0);
  }, 180_000);

  test("hosted searches of a credit-billed response settle one idempotent debit per response", async () => {
    const { scope, human } = await fixture({ credits: 1_000_000 });
    const response = {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      sessionId: scope.sessionId,
      turnId: scope.turnId,
      turnAttemptId: scope.attemptId,
      sourceId: `${scope.turnId}:resp_hosted`,
      model: "scripted-model",
      requests: 3,
    };
    expect(await settleHostedWebSearchUsage(client.db, billed, response)).toEqual({
      creditMicros: 31_500,
    });
    // A retried settlement of the same response never charges twice.
    await settleHostedWebSearchUsage(client.db, billed, response);
    // Another response of the same turn is its own charge.
    await settleHostedWebSearchUsage(client.db, billed, {
      ...response,
      sourceId: `${scope.turnId}:resp_hosted_2`,
      requests: 1,
    });
    const ledger = await shared.admin<
      { amount_micros: string; source_id: string; metadata: Record<string, unknown> }[]
    >`select amount_micros, source_id, metadata from credit_ledger_entries
        where account_id=${scope.accountId} and type=${WEB_SEARCH_DEBIT_TYPE}
        order by amount_micros`;
    expect(ledger.map((row) => [Number(row.amount_micros), row.source_id])).toEqual([
      [-31_500, `hosted:${scope.turnId}:resp_hosted`],
      [-10_500, `hosted:${scope.turnId}:resp_hosted_2`],
    ]);
    expect(ledger[0]!.metadata).toMatchObject({
      turnId: scope.turnId,
      initiatingHumanSubjectId: human,
      provider: "hosted",
      requests: 3,
      providerCostMicros: 30_000,
      marginBps: 500,
      basis: "list_price",
    });
    const usage = await shared.admin<{ event_type: string; quantity: string }[]>`
        select event_type, quantity from usage_events where account_id=${scope.accountId}
          and source_resource_type='web_search' order by event_type, quantity`;
    expect(usage.map((row) => [row.event_type, Number(row.quantity)])).toEqual([
      ["web_search.cost", 10_500],
      ["web_search.cost", 31_500],
      ["web_search.search_requests", 1],
      ["web_search.search_requests", 3],
    ]);
    // Billing off: nothing is recorded or charged.
    const off = await fixture();
    await settleHostedWebSearchUsage(
      client.db,
      testSettings({ billingMode: "disabled", usageLimitsMode: "none" }),
      { ...response, ...off.scope, turnAttemptId: off.scope.attemptId },
    );
    const offRows = await shared.admin`select 1 from usage_events
        where account_id=${off.scope.accountId} and source_resource_type='web_search'`;
    expect(offRows).toHaveLength(0);
  }, 180_000);

  test("a grant scoped to the turn's model pays web search on a turn whose hosted tools bill credits", async () => {
    const { scope } = await fixture({ modelScopedCredits: 1_000_000 });
    const billing = createWebSearchBilling({ db: client.db, settings: billed });
    // Without the turn's model, only general credit counts, as before.
    const refusal = await billing.admit(scope, 5_000).catch((error: unknown) => error);
    expect((refusal as WebSearchBillingRefusedError).code).toBe("insufficient_credits");
    const billedTurn = { ...scope, creditUsageModelId: "scripted-model" };
    await billing.admit(billedTurn, 5_000);
    await billing.settle(billedTurn, {
      operationId: crypto.randomUUID(),
      operation: "search",
      provider: "parallel",
      providerMicros: 1_000,
      creditMicros: 1_050,
      marginBps: 500,
      basis: "list_price",
    });
    await settleHostedWebSearchUsage(client.db, billed, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      sessionId: scope.sessionId,
      turnId: scope.turnId,
      turnAttemptId: scope.attemptId,
      sourceId: `${scope.turnId}:resp_scoped`,
      model: "scripted-model",
      requests: 1,
    });
    const allocated = await shared.admin<{ amount: string; total: string }[]>`
        select e.amount_micros::text as amount, sum(a.amount_micros)::text as total
          from credit_ledger_entries e
          join credit_debit_allocations a on a.debit_entry_id = e.id
         where e.account_id=${scope.accountId} and e.type=${WEB_SEARCH_DEBIT_TYPE}
         group by e.id, e.amount_micros order by e.amount_micros`;
    // Both charges were paid in full by the model-scoped grant.
    expect(allocated.map((row) => [Number(row.amount), Number(row.total)])).toEqual([
      [-10_500, 10_500],
      [-1_050, 1_050],
    ]);
  }, 180_000);

  test("an API-origin turn pays its web search from credits only, never plan or grant credit", async () => {
    const { scope } = await fixture({ modelScopedCredits: 1_000_000, billingOrigin: "api" });
    const billing = createWebSearchBilling({ db: client.db, settings: billed });
    const billedTurn = { ...scope, creditUsageModelId: "scripted-model" };
    // Model-scoped credit does not admit API work.
    const refusal = await billing.admit(billedTurn, 5_000).catch((error: unknown) => error);
    expect((refusal as WebSearchBillingRefusedError).code).toBe("insufficient_credits");
    // Post-use charges (a call admitted as free; hosted searches) carry the origin.
    await billing.settle(billedTurn, {
      operationId: crypto.randomUUID(),
      operation: "search",
      provider: "parallel",
      providerMicros: 1_000,
      creditMicros: 1_050,
      marginBps: 500,
      basis: "provider_reported",
    });
    await settleHostedWebSearchUsage(client.db, billed, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      sessionId: scope.sessionId,
      turnId: scope.turnId,
      turnAttemptId: scope.attemptId,
      sourceId: `${scope.turnId}:resp_api`,
      model: "scripted-model",
      requests: 1,
    });
    const debits = await shared.admin<{ amount: string; origin: string; allocated: string }[]>`
        select e.amount_micros::text as amount, e.usage_origin as origin,
               coalesce((select sum(a.amount_micros) from credit_debit_allocations a
                          where a.debit_entry_id = e.id), 0)::text as allocated
          from credit_ledger_entries e
         where e.account_id=${scope.accountId} and e.type=${WEB_SEARCH_DEBIT_TYPE}
         order by e.amount_micros`;
    expect(debits.map((row) => [Number(row.amount), row.origin, Number(row.allocated)])).toEqual([
      [-10_500, "api", 0],
      [-1_050, "api", 0],
    ]);
  }, 180_000);

  test("Free plan credit pays web search on a model outside its scope; API work never uses it", async () => {
    const { scope } = await fixture({ freePlan: true });
    const balance = await getBillingBalance(client.db, scope.accountId);
    const plan = balance.promotionalCredits?.find((grant) => grant.planCredit);
    // Precondition: the Free plan's credit does not cover the turn's model.
    expect(plan?.remainingMicros).toBeGreaterThan(0);
    expect(plan?.eligibleModelIds).not.toContain("scripted-model");
    const billing = createWebSearchBilling({ db: client.db, settings: billed });
    const billedTurn = { ...scope, creditUsageModelId: "scripted-model" };
    // Admitted although the account has no general credit.
    await billing.admit(billedTurn, 5_000);
    await billing.settle(billedTurn, {
      operationId: crypto.randomUUID(),
      operation: "search",
      provider: "parallel",
      providerMicros: 1_000,
      creditMicros: 1_050,
      marginBps: 500,
      basis: "list_price",
    });
    await settleHostedWebSearchUsage(client.db, billed, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      sessionId: scope.sessionId,
      turnId: scope.turnId,
      turnAttemptId: scope.attemptId,
      sourceId: `${scope.turnId}:resp_free`,
      model: "scripted-model",
      requests: 1,
    });
    const allocated = await shared.admin<{ amount: string; grant: string; total: string }[]>`
        select e.amount_micros::text as amount, a.grant_entry_id::text as grant,
               sum(a.amount_micros)::text as total
          from credit_ledger_entries e
          join credit_debit_allocations a on a.debit_entry_id = e.id
         where e.account_id=${scope.accountId} and e.type=${WEB_SEARCH_DEBIT_TYPE}
         group by e.id, e.amount_micros, a.grant_entry_id order by e.amount_micros`;
    // Both charges were paid in full by the Free plan's monthly credit.
    expect(allocated.map((row) => [Number(row.amount), row.grant, Number(row.total)])).toEqual([
      [-10_500, plan!.grantId, 10_500],
      [-1_050, plan!.grantId, 1_050],
    ]);

    // API work on the same plan pays from credits only.
    const api = await fixture({ freePlan: true, billingOrigin: "api" });
    const refusal = await billing
      .admit({ ...api.scope, creditUsageModelId: "scripted-model" }, 5_000)
      .catch((error: unknown) => error);
    expect((refusal as WebSearchBillingRefusedError).code).toBe("insufficient_credits");
  }, 180_000);
});
