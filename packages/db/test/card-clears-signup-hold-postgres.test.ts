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
import { sql } from "drizzle-orm";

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
function card(
  org: Owner,
  print = fingerprint(),
  subjectId = `user:${org.userId}`,
  numberEntered = true,
) {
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
    numberEntered,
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
async function standing(org: Owner, actingSubjectId: string | null = null) {
  return await resolveSandboxComputeStanding(client!.db, {
    accountId: org.accountId,
    limits: LIMITS as never,
    actingSubjectId,
    subscriptionPlansEnabled: true,
  });
}
/** Adds a person to another organization. */
async function join(org: Owner, person: Owner, role: "owner" | "admin" | "member") {
  const [workspace] = await shared!.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${org.accountId}, 'Personal') returning id`;
  await shared!.admin`
    insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
    values (${org.accountId}, ${`user:${person.userId}`}, ${role}, 'active', ${workspace!.id})`;
}
/** A schedule every five minutes: one farm signal. */
async function keepalive(org: Owner) {
  const [workspace] = await shared!.admin<{ id: string }[]>`select id::text as id from workspaces
    where account_id = ${org.accountId} limit 1`;
  await shared!.admin`insert into scheduled_tasks
      (account_id, workspace_id, name, schedule, temporal_schedule_id, agent_config, execution_digest, status)
    values (${org.accountId}, ${workspace!.id}, 'Keepalive',
      ${shared!.admin.json({ type: "interval", everySeconds: 300 })}, ${`t-${crypto.randomUUID()}`},
      ${shared!.admin.json({})}, ${"d".repeat(64)}, 'active')`;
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
    remaining: 0,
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
    ["held", "machine-rotation-v1", detector],
    ["held", "linked-owner-v1", detector],
    ["held", "email-denied-domain-v1", detector],
    ["denied", "operator-v1", "operator:test"],
    ["held", "operator-v1", "operator:test"],
    ["verification_required", "operator-v1", "operator:test"],
  ] as const) {
    const org = await owner(network());
    await decide(org, value, policy, actor);
    // Nor is a card asked for: also not for an operator's verification request.
    expect(await standing(org)).toMatchObject({ cardRequired: false });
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
  await keepalive(org);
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

test("farm signals hold an organization that still waits for a card, also in the moment it adds one", async () => {
  if (!shared) return;
  await configure({ farmSignalsMode: "enforce", farmSignalsHoldMinSignals: 1 });
  try {
    const [first, second] = await burst();
    await keepalive(first);
    expect(await freePlanCreditEligible(client!.db, first.accountId)).toBe(false);
    expect((await history(first)).at(-1)).toMatchObject({
      decision: "held",
      policy_version: "farm-signals-v1",
    });
    await freePlanCreditEligible(client!.db, second.accountId);
    expect(await decision(second)).toMatchObject(ASKED);
    const [lookedAt] = await shared.admin<{ data_schema: string; evaluated_at: Date }[]>`
      select data_schema, evaluated_at from opengeni_private.farm_signal_evaluations
      where account_id = ${second.accountId}`;
    await keepalive(second);
    // A new schedule makes the organization due at once. Put the time it was
    // looked at back, so that only adding a card can look again within six hours.
    await shared.admin`
      insert into opengeni_private.farm_signal_evaluations (account_id, data_schema, evaluated_at)
      values (${second.accountId}, ${lookedAt!.data_schema}, ${lookedAt!.evaluated_at})`;
    await card(second);
    expect((await history(second)).map((row) => row.policy_version)).toEqual([
      "ip-velocity-v1",
      "farm-signals-v1",
    ]);
    expect(await decision(second)).toMatchObject(HELD);
  } finally {
    await configure({ farmSignalsMode: "off" });
  }
}, 180_000);

test("a card clears nothing while the setting is off", async () => {
  if (!shared) return;
  const [org] = await burst();
  await configure({ cardClearsHoldsMode: "off" });
  try {
    await card(org);
    expect(await freePlanCreditEligible(client!.db, org.accountId)).toBe(false);
    expect(await decision(org)).toMatchObject({ ...ASKED, revision: 1 });
  } finally {
    await configure({ cardClearsHoldsMode: "enforce" });
  }
  expect(await freePlanCreditEligible(client!.db, org.accountId)).toBe(true);
}, 180_000);

test("a wallet card doesn't lift the hold, and the same card entered by number does", async () => {
  if (!shared) return;
  const [org] = await burst();
  const print = fingerprint();
  expect((await card(org, print, undefined, false)).numberEntered).toBe(false);
  expect(await freePlanCreditEligible(client!.db, org.accountId)).toBe(false);
  expect(await decision(org)).toMatchObject(ASKED);
  expect(await standing(org)).toMatchObject({ cardRequired: true });
  expect((await card(org, print)).numberEntered).toBe(true);
  expect(await decision(org)).toMatchObject(CLEARED);
}, 180_000);

test("a card the previous release records later doesn't count as entered", async () => {
  if (!shared) return;
  const [first, second] = await burst();
  // The card already cleared the first one, so the second keeps waiting.
  const print = fingerprint();
  await card(first, print);
  await card(second, print);
  expect(await decision(second)).toMatchObject(ASKED);
  // The previous release replaces the card without knowing the new column.
  await shared.admin`update billing_card_verifications
    set payment_method_id = ${`pm_${crypto.randomUUID()}`}, fingerprint = ${fingerprint()}
    where account_id = ${second.accountId}`;
  expect(await freePlanCreditEligible(client!.db, second.accountId)).toBe(false);
  expect(await decision(second)).toMatchObject(ASKED);
  expect(await standing(second)).toMatchObject({ cardRequired: true });
}, 180_000);

test("a card doesn't clear while its person or an owner runs a denied or operator-held organization", async () => {
  if (!shared) return;
  for (const [value, role, clears] of [
    ["denied", "owner", false],
    ["denied", "admin", false],
    ["held", "admin", false],
    ["verification_required", "admin", false],
    ["denied", "member", true],
    ["eligible", "admin", true],
  ] as const) {
    const [org] = await burst();
    const other = await owner(network());
    await decide(other, value);
    await join(other, org, role);
    await card(org);
    expect([value, role, (await decision(org))!.actor]).toEqual([
      value,
      role,
      clears ? "service:card-verification" : "service:promotion-detector",
    ]);
  }
  // Someone else's card doesn't get around it either: the owner still counts.
  const [org] = await burst();
  const denied = await owner(network());
  const friend = await owner(network());
  await decide(denied, "denied");
  await join(denied, org, "admin");
  await join(org, friend, "owner");
  await card(org, fingerprint(), `user:${friend.userId}`);
  expect((await decision(org))!.actor).toBe("service:promotion-detector");
}, 180_000);

test("a card verified for another organization doesn't lift the request of a waiting one", async () => {
  if (!shared) return;
  const verified = await owner(network());
  await card(verified);
  const [waiting] = await burst();
  await join(waiting, verified, "owner");
  expect(await standing(waiting, `user:${verified.userId}`)).toMatchObject({
    personOwnsOrganization: true,
    cardRequired: true,
  });
}, 180_000);

test("a card recorded on a denied organization clears nothing, whoever adds it", async () => {
  if (!shared) return;
  const denied = await owner(network());
  const print = fingerprint();
  await card(denied, print);
  await decide(denied, "denied");
  // Nobody in these organizations has anything to do with the denied one.
  const [first, second] = await burst();
  await card(first, print);
  expect(await freePlanCreditEligible(client!.db, first.accountId)).toBe(false);
  expect(await decision(first)).toMatchObject(ASKED);
  // A card of their own does, and so does the first one once the denial is lifted.
  await card(second);
  expect(await decision(second)).toMatchObject(CLEARED);
  await decide(denied, "eligible");
  expect(await freePlanCreditEligible(client!.db, first.accountId)).toBe(true);
  expect(await decision(first)).toMatchObject(CLEARED);
  // The app role still can't read another organization's card.
  const cards = await client!.db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('opengeni.account_id', ${first.accountId}, true)`);
    return await tx.execute(sql`select account_id::text as id from billing_card_verifications`);
  });
  expect([...(cards as unknown as { id: string }[])]).toEqual([{ id: first.accountId }]);
}, 180_000);

test("an unanswered request counts for the denied-network rule as a hold did, a cleared one doesn't", async () => {
  if (!shared) return;
  await configure({ deniedNetworkMode: "enforce" });
  try {
    const source = network();
    const group = [await owner(source), await owner(source), await owner(source)];
    // Two days ago: too old for the burst rule, not for this one.
    await shared.admin`update opengeni_private.signup_network_sources
      set set_up_at = set_up_at - interval '2 days'
      where account_id = any(${group.map((org) => org.accountId)}::uuid[])`;
    const next = await owner(source);
    expect((await history(next)).at(-1)).toMatchObject({
      decision: "verification_required",
      policy_version: "denied-network-v1",
    });
    await card(next);
    expect(await decision(next)).toMatchObject(CLEARED);
    for (const org of group) {
      await card(org);
      expect(await decision(org)).toMatchObject(CLEARED);
    }
    expect((await decision(await owner(source)))?.decision ?? "eligible").toBe("eligible");
  } finally {
    await configure({ deniedNetworkMode: "off" });
  }
}, 180_000);

test("retention keeps the signup network of an organization that waits for a card", async () => {
  if (!shared) return;
  const [waiting, cleared] = await burst();
  await card(cleared);
  await shared.admin`update opengeni_private.signup_network_sources
    set set_up_at = set_up_at - interval '91 days'
    where account_id = any(${[waiting.accountId, cleared.accountId]}::uuid[])`;
  await owner(network());
  const kept = await shared.admin`select account_id::text as id
    from opengeni_private.signup_network_sources
    where account_id = any(${[waiting.accountId, cleared.accountId]}::uuid[])`;
  expect(kept.map((row) => row.id)).toEqual([waiting.accountId]);
}, 180_000);

test("a check that can't clear answers at once and refuses as before: locks held elsewhere, read-only", async () => {
  if (!shared) return;
  const [org] = await burst();
  const print = fingerprint();
  const key = `stripe:test:${print}`;
  await shared.admin.begin(async (holder) => {
    await holder`select pg_advisory_xact_lock(hashtextextended('free-trial-card-claim:card:' ||
      session_tenancy_fence_target_schema()::regnamespace::text || ':' || ${key}, 0))`;
    await card(org, print);
    expect(await decision(org)).toMatchObject(ASKED);
    const started = performance.now();
    expect(await freePlanCreditEligible(client!.db, org.accountId)).toBe(false);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
  await shared.admin.begin(async (holder) => {
    await holder`select pg_advisory_xact_lock(hashtext(${org.accountId}))`;
    expect(await freePlanCreditEligible(client!.db, org.accountId)).toBe(false);
  });
  const readOnly = (accountId: string) =>
    client!.db.transaction(async (tx) => {
      await tx.execute(sql`set transaction read only`);
      await tx.execute(sql`select set_config('opengeni.account_id', ${accountId}, true)`);
      const [row] = (await tx.execute(
        sql`select free_plan_credit_eligible(${accountId}::uuid) as eligible`,
      )) as unknown as { eligible: boolean }[];
      return row!.eligible;
    });
  expect(await readOnly(org.accountId)).toBe(false);
  expect(await decision(org)).toMatchObject({ ...ASKED, revision: 1 });
  expect(await freePlanCreditEligible(client!.db, org.accountId)).toBe(true);
  expect(await readOnly(org.accountId)).toBe(true);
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
