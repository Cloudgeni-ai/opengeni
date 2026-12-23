import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  completeSelfServiceOrganizationSetupWithSignupNetwork,
  createDb,
  evaluateSignupNetworkAccounts,
  freePlanCreditEligible,
  getBillingBalance,
  getSpendableCreditBalance,
  grantPlanCreditPeriod,
  readSignupNetworkVelocitySettings,
  recordCardVerification,
  resolveSandboxComputeStanding,
  setSignupNetworkVelocitySettings,
  spendableCreditMicros,
  switchCardClearsHolds,
  upsertOrganizationPlan,
  type DbClient,
  type SignupNetworkSource,
  type SignupNetworkVelocityChanges,
} from "../src";
import { evaluateRuntimeDatabasePosture } from "../src/runtime-posture/contract";
import { inspectRuntimeDatabasePosture } from "../src/runtime-posture/inspection";

// Migration 2161: a verified card clears an automatic signup hold. Synthetic
// accounts, networks, domains and card fingerprints only.
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let ownerClient: DbClient | null = null;
const M = 1_000_000;
const HOUR = 3_600_000;
const ASKED = { decision: "verification_required", actor: "service:promotion-detector" };
const HELD = { decision: "held", actor: "service:promotion-detector" };
const CLEARED = { decision: "eligible", actor: "service:card-verification" };
const LIMITS = { restricted: { maxBoxes: 0 }, new: { maxBoxes: 1 }, free: { maxBoxes: 1 } };

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("card-clears-hold", "card_clears_hold");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: shared.schema });
  ownerClient = createDb(shared.ownerUrl, { max: 2, searchPath: shared.schema });
  await shared.admin`select opengeni_private.set_promotion_enforcement(true,'test','card clears hold test',true)`;
  await configure({ mode: "enforce" });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await ownerClient?.close();
  await shared?.release();
}, 180_000);

const hex = (label: string) => new Bun.CryptoHasher("sha256").update(label).digest("hex");
function network(): SignupNetworkSource {
  const name = crypto.randomUUID();
  return { addressHash: hex(`address:${name}`), prefixHash: hex(`prefix:${name}`) };
}
const fingerprint = () => `fp_${crypto.randomUUID()}`;
type Owner = { accountId: string; userId: string };

async function owner(source: SignupNetworkSource | null, domain = "example.test"): Promise<Owner> {
  const userId = crypto.randomUUID();
  await shared!.admin`insert into auth_users(id,name,email,email_verified)
    values (${userId},'Card owner',${`${userId}@${domain}`},true)`;
  const { setup, evaluateAccountIds } = await completeSelfServiceOrganizationSetupWithSignupNetwork(
    client!.db,
    {
      authUserId: userId,
      actorSubjectId: `user:${userId}`,
      organizationName: "Card organization",
      operationId: crypto.randomUUID(),
      requestFingerprint: "a".repeat(64),
      trialCreditsEnabled: true,
      trialCreditModelIds: ["model-a"],
      signupNetwork: source,
    },
  );
  await evaluate(evaluateAccountIds);
  return { accountId: setup.organizationId, userId };
}
async function evaluate(accountIds: string[]) {
  const failures: unknown[] = [];
  await evaluateSignupNetworkAccounts(client!.db, accountIds, (_id, error) => failures.push(error));
  expect(failures).toEqual([]);
}
/** Three signups from one network: the third holds all of them. */
async function burst(): Promise<[Owner, Owner, Owner]> {
  const source = network();
  return [await owner(source), await owner(source), await owner(source)];
}
async function freePeriod(accountId: string) {
  const periodStart = new Date(Date.now() - 1000);
  const periodEnd = new Date(Date.now() + HOUR);
  await upsertOrganizationPlan(client!.db, {
    accountId,
    planKey: "free",
    status: "active",
    currentPeriodStart: periodStart,
    currentPeriodEnd: periodEnd,
  });
  await grantPlanCreditPeriod(client!.db, { accountId, planKey: "free", periodStart, periodEnd });
}
async function spendable(accountId: string) {
  return spendableCreditMicros(await getBillingBalance(client!.db, accountId), "model-a");
}
function card(org: Owner, print = fingerprint(), subjectId = `user:${org.userId}`) {
  return recordCardVerification(client!.db, {
    accountId: org.accountId,
    subjectId,
    provider: "stripe:test",
    customerId: "cus_test",
    paymentMethodId: `pm_${crypto.randomUUID()}`,
    setupIntentId: `seti_${crypto.randomUUID()}`,
    setupIntentCreatedAt: new Date(),
    fingerprint: print,
    brand: "visa",
    last4: "4242",
  });
}
async function configure(changes: SignupNetworkVelocityChanges) {
  return await setSignupNetworkVelocitySettings(ownerClient!.db, {
    changes,
    operator: "operator:test",
    reason: "card clears hold test",
    expectedRevision: (await readSignupNetworkVelocitySettings(ownerClient!.db)).revision,
  });
}
async function decision(org: Owner) {
  const [row] = await shared!.admin`select decision, revision::int as revision, actor
    from promotion_decisions where account_id = ${org.accountId}`;
  return row ?? null;
}
async function history(org: Owner) {
  return await shared!.admin`select decision, actor, policy_version, rule_id, evidence
    from opengeni_private.promotion_decision_history
    where account_id = ${org.accountId} order by revision`;
}
async function decide(org: Owner, value: string, policy = "operator-v1", actor = "operator:test") {
  await shared!.admin`select opengeni_private.set_promotion_decision(${org.accountId}::uuid,
    ${value}, ${policy}, ${policy}, '{"reason":"test"}'::jsonb, ${actor},
    ${(await decision(org))?.revision ?? 0}::bigint)`;
}
async function standing(org: Owner) {
  return await resolveSandboxComputeStanding(client!.db, {
    accountId: org.accountId,
    limits: LIMITS as never,
    subscriptionPlansEnabled: true,
  });
}
const switchTo = (enabled: boolean, dryRun = false) =>
  switchCardClearsHolds(ownerClient!.db, {
    enabled,
    dryRun,
    operator: "operator:test",
    reason: "card clears hold switch test",
  });

test("off by default: a hold stays held and a verified card changes nothing", async () => {
  if (!shared) return;
  expect(
    (await readSignupNetworkVelocitySettings(ownerClient!.db)).cardClearsHoldsMode ?? "off",
  ).toBe("off");
  const [first] = await burst();
  expect(await decision(first)).toMatchObject(HELD);
  await card(first);
  expect(await freePlanCreditEligible(client!.db, first.accountId)).toBe(false);
  expect(await decision(first)).toMatchObject({ ...HELD, revision: 1 });
  expect(await standing(first)).toMatchObject({ tier: "restricted", cardRequired: false });
}, 180_000);

test("one command switches on and back: a dry run only counts and a second run changes nothing", async () => {
  if (!shared) return;
  const [waiting, withCard, farm] = await burst();
  await card(withCard);
  await decide(farm, "held", "farm-signals-v1", "service:promotion-detector");
  const manual = await owner(network());
  await decide(manual, "held");

  const preview = await switchTo(true, true);
  expect(preview).toMatchObject({
    dryRun: true,
    mode: { previous: "off", current: "off" },
    keptHeld: { "farm-signals-v1": 1 },
    withVerifiedCard: 2, // this one and the previous test's
    converted: 0,
    cleared: 0,
  });
  expect(preview.convert).toEqual({ "ip-velocity-v1": 5 });
  expect(await decision(waiting)).toMatchObject({ ...HELD, revision: 1 });

  const applied = await switchTo(true);
  expect(applied).toMatchObject({
    mode: { previous: "off", current: "enforce" },
    converted: 3,
    cleared: 2,
    skipped: 0,
  });
  expect(await decision(waiting)).toMatchObject({ ...ASKED, revision: 2 });
  expect((await history(waiting))[1]).toMatchObject({ rule_id: "ip-velocity-exact-v1" });
  expect(await decision(withCard)).toMatchObject(CLEARED);
  expect(await decision(farm)).toMatchObject(HELD);
  expect(await decision(manual)).toMatchObject({ decision: "held", actor: "operator:test" });

  const again = await switchTo(true);
  expect(again).toMatchObject({ convert: {}, converted: 0, cleared: 0, clearedByCard: 2 });
  expect(await decision(waiting)).toMatchObject({ revision: 2 });

  // Back: open requests are holds again, organizations a card cleared stay.
  expect(await switchTo(false)).toMatchObject({ converted: 3, cleared: 0, clearedByCard: 2 });
  expect(await decision(waiting)).toMatchObject({ ...HELD, revision: 3 });
  expect(await decision(withCard)).toMatchObject(CLEARED);
  expect(await switchTo(false)).toMatchObject({ convert: {}, converted: 0 });
  expect(await decision(waiting)).toMatchObject({ revision: 3 });
  expect(await switchTo(true)).toMatchObject({ converted: 3 });
}, 180_000);

test("the hold asks for a card, and recording the owner's card clears it", async () => {
  if (!shared) return;
  const source = network();
  const first = await owner(source);
  await freePeriod(first.accountId);
  const second = await owner(source);
  // Before the third signup crosses the limit the credit is usable.
  expect(await spendable(first.accountId)).toBe(10 * M);
  const third = await owner(source);
  // The signup that crosses it stops the others there at once: no Free credit
  // can be used between the two.
  for (const org of [first, second, third]) expect(await decision(org)).toMatchObject(ASKED);
  expect(await spendable(first.accountId)).toBe(0);
  expect(await freePlanCreditEligible(client!.db, first.accountId)).toBe(false);
  expect(await standing(first)).toMatchObject({ cardRequired: true, cardTrial: false });

  await card(first);
  expect(await decision(first)).toMatchObject({ ...CLEARED, revision: 2 });
  expect(await history(first)).toMatchObject([
    { decision: "verification_required", rule_id: "ip-velocity-exact-v1" },
    {
      decision: "eligible",
      policy_version: "card-verification-v1",
      rule_id: "card-verified-v1",
      evidence: {
        clearedRevision: 1,
        clearedPolicyVersion: "ip-velocity-v1",
        clearedRuleId: "ip-velocity-exact-v1",
      },
    },
  ]);
  expect(await spendable(first.accountId)).toBe(10 * M);
  expect(await standing(first)).toMatchObject({ cardRequired: false });
  // The next model call and another signup there do not hold it again; the
  // others still wait.
  await getSpendableCreditBalance(client!.db, first.accountId);
  await owner(source);
  await evaluate([first.accountId]);
  expect(await decision(first)).toMatchObject({ ...CLEARED, revision: 2 });
  expect(await decision(second)).toMatchObject(ASKED);
}, 180_000);

test("a card verified before the rule matched clears at once", async () => {
  if (!shared) return;
  const source = network();
  const early = await owner(source);
  await card(early);
  await owner(source);
  await owner(source);
  expect((await history(early)).map((row) => row.decision)).toEqual([
    "verification_required",
    "eligible",
  ]);
}, 180_000);

test("a card never clears farm signals, linked owners, denials or operator decisions", async () => {
  if (!shared) return;
  const detector = "service:promotion-detector";
  for (const [value, policy, actor] of [
    ["held", "farm-signals-v1", detector],
    ["held", "linked-owner-v1", detector],
    ["denied", "operator-v1", "operator:test"],
    ["held", "operator-v1", "operator:test"],
    ["verification_required", "operator-v1", "operator:test"],
  ] as const) {
    const org = await owner(network());
    await decide(org, value, policy, actor);
    await card(org);
    expect(await freePlanCreditEligible(client!.db, org.accountId)).toBe(false);
    expect(await decision(org)).toMatchObject({ decision: value, actor, revision: 1 });
  }
}, 180_000);

test("farm signals still hold an organization a card cleared", async () => {
  if (!shared) return;
  const [org] = await burst();
  await card(org);
  expect(await decision(org)).toMatchObject(CLEARED);
  const [workspace] = await shared.admin<{ id: string }[]>`select id::text as id from workspaces
    where account_id = ${org.accountId} limit 1`;
  await shared.admin`insert into scheduled_tasks
      (account_id, workspace_id, name, schedule, temporal_schedule_id, agent_config, execution_digest, status)
    values (${org.accountId}, ${workspace!.id}, 'Keepalive',
      ${shared.admin.json({ type: "interval", everySeconds: 300 })}, ${`t-${crypto.randomUUID()}`},
      ${shared.admin.json({})}, ${"d".repeat(64)}, 'active')`;
  await configure({ farmSignalsMode: "enforce", farmSignalsHoldMinSignals: 1 });
  try {
    expect(await freePlanCreditEligible(client!.db, org.accountId)).toBe(false);
    expect(await decision(org)).toMatchObject(HELD);
    // And that hold stays, whatever card is added.
    await card(org);
    expect(await decision(org)).toMatchObject(HELD);
  } finally {
    await configure({ farmSignalsMode: "off" });
  }
}, 180_000);

test("one card clears one organization, also when two verify it at once", async () => {
  if (!shared) return;
  for (let round = 0; round < 5; round += 1) {
    const [a, b] = await burst();
    const print = fingerprint();
    await Promise.all([card(a, print), card(b, print)]);
    const decisions = [(await decision(a))!.decision, (await decision(b))!.decision].sort();
    expect(decisions).toEqual(["eligible", "verification_required"]);
    const refused = (await decision(a))!.decision === "eligible" ? b : a;
    // The refused one has a card, so it is not asked again but stays held.
    expect(await standing(refused)).toMatchObject({ tier: "restricted", cardRequired: false });
    expect(await freePlanCreditEligible(client!.db, refused.accountId)).toBe(false);
    // Its own card clears it.
    await card(refused);
    expect(await decision(refused)).toMatchObject(CLEARED);
  }
}, 180_000);

test("one person clears one organization, whatever cards they use", async () => {
  if (!shared) return;
  const [first, second] = await burst();
  await card(first);
  await card(second, fingerprint(), `user:${first.userId}`);
  expect(await decision(first)).toMatchObject(CLEARED);
  expect(await decision(second)).toMatchObject(ASKED);
}, 180_000);

test("a clearing that failed never fails the card and is tried again at the next check", async () => {
  if (!shared) return;
  const [org] = await burst();
  await shared.admin.unsafe(
    `alter table opengeni_private.free_trial_card_claims add constraint test_refuse check (false) not valid`,
  );
  try {
    expect((await card(org)).last4).toBe("4242");
    expect(await decision(org)).toMatchObject(ASKED);
    expect(await freePlanCreditEligible(client!.db, org.accountId)).toBe(false);
  } finally {
    await shared.admin.unsafe(
      `alter table opengeni_private.free_trial_card_claims drop constraint test_refuse`,
    );
  }
  expect(await freePlanCreditEligible(client!.db, org.accountId)).toBe(true);
  expect(await decision(org)).toMatchObject(CLEARED);
}, 180_000);

test("a group on one domain that asked for cards still releases itself once a colleague works", async () => {
  if (!shared) return;
  await configure({ slowDomainMode: "enforce", slowDomainHoldThreshold: 3 });
  try {
    const domain = `team-${crypto.randomUUID().slice(0, 8)}.com`;
    const team = [await owner(null, domain), await owner(null, domain), await owner(null, domain)];
    for (const org of team) expect(await decision(org)).toMatchObject(ASKED);
    await getSpendableCreditBalance(client!.db, team[0]!.accountId);
    expect(await decision(team[0]!)).toMatchObject({
      decision: "eligible",
      actor: "service:promotion-detector",
    });
  } finally {
    await configure({ slowDomainMode: "off" });
  }
}, 180_000);

test("the runtime posture accepts the new routine, which the app role cannot call", async () => {
  if (!shared || !client) return;
  const options = {
    expectedRole: "opengeni_app",
    targetSchema: shared.schema,
    rlsStrategy: "force" as const,
  };
  const posture = await inspectRuntimeDatabasePosture(client.db, options);
  expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
  const rows = await shared.admin`select p.proname,
      has_function_privilege('opengeni_app', p.oid, 'execute') as callable
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'opengeni_private'
      and p.proname = 'clear_promotion_hold_with_card'`;
  expect(rows).toMatchObject([{ callable: false }]);
}, 180_000);
