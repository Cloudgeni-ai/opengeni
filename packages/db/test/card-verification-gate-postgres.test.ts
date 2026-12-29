import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { DEFAULT_SANDBOX_PLAN_LIMITS, type SandboxPlanLimits } from "@opengeni/config";
import {
  acquireLease as acquireLeaseUnscoped,
  commitWarmingToWarm,
  createAdditionalManagedOrganization,
  createDb,
  ensureManagedAccessForUserWithOrganizationMemberships,
  readCardVerification,
  readCardVerificationGate,
  recordCardVerification,
  resetCardVerificationGateCache,
  resetOrganizationSuspensionCache,
  resetSandboxPersonStandingCache,
  resolveSandboxComputeStanding,
  sandboxCardTrialUsedUp,
  SandboxOrganizationBoxLimitError,
  withCreditDebitAttribution,
  type AcquireLeaseInput,
  type Database,
  type DbClient,
} from "../src/index";

// The card verification gate (migration 1494, docs/signup-abuse-protection.md,
// "Card verification") through the real admission path: while it is on, an
// unpaid organization without a verified card cannot start a sandbox box;
// joining a running box, paid, Enterprise, host-provisioned and credit-buying
// organizations, and a Connected Machine are unaffected; another organization
// of the same owner inherits the owner's verified card. Until the tier's card
// trial box time is used, an agent turn may still start one box.

const acquireLease: typeof acquireLeaseUnscoped = (db, input) =>
  withCreditDebitAttribution({ kind: "service" }, () => acquireLeaseUnscoped(db, input));

let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("card-verification-gate");
  if (!shared) throw new Error("Real PostgreSQL required for the card verification gate");
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
  await admin.unsafe(
    "grant execute on function opengeni_private.organization_warm_sandbox_counts_v1(uuid, text, uuid) to opengeni_app",
  );
}, 180_000);

afterAll(async () => {
  await setGate(false);
  await client?.close();
  await shared?.release();
}, 60_000);

function forgetCaches(): void {
  resetSandboxPersonStandingCache();
  resetOrganizationSuspensionCache();
  resetCardVerificationGateCache();
}

async function setGate(enabled: boolean): Promise<void> {
  await admin`insert into card_verification_gate_revisions (enabled, changed_by, reason)
    values (${enabled}, 'test', 'card verification gate test')`;
  forgetCaches();
}

/** The default limits without the card trial: the gate refuses every box. */
const NO_TRIAL_LIMITS: SandboxPlanLimits = Object.fromEntries(
  Object.entries(DEFAULT_SANDBOX_PLAN_LIMITS).map(([tier, limit]) => [
    tier,
    { ...limit, cardTrialBoxSeconds: 0 },
  ]),
);

type Org = { accountId: string; workspaceId: string };

async function organization(options: { plan?: string; source?: string } = {}): Promise<Org> {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name, external_source)
    values ('acct', ${options.source ?? null}) returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'ws') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  if (options.plan) {
    await admin`insert into organization_plans (account_id, plan_key, status)
      values (${account!.id}, ${options.plan}, 'active')`;
  }
  return { accountId: account!.id, workspaceId: workspace!.id };
}

function card(accountId: string, subjectId: string, fingerprint = crypto.randomUUID()) {
  return recordCardVerification(db, {
    accountId,
    subjectId,
    provider: "stripe:test",
    customerId: "cus_test",
    paymentMethodId: `pm_${crypto.randomUUID()}`,
    setupIntentId: `seti_${crypto.randomUUID()}`,
    setupIntentCreatedAt: new Date(),
    fingerprint,
    brand: "visa",
    last4: "4242",
    numberEntered: true,
  });
}

function acquire(
  org: Org,
  kind: AcquireLeaseInput["kind"],
  options: {
    group?: string;
    subjectId?: string;
    backend?: string;
    limits?: SandboxPlanLimits;
  } = {},
) {
  return acquireLease(db, {
    accountId: org.accountId,
    workspaceId: org.workspaceId,
    sandboxGroupId: options.group ?? crypto.randomUUID(),
    kind,
    holderId: `${kind}-${crypto.randomUUID()}`,
    backend: options.backend ?? "modal",
    leaseTtlMs: 90_000,
    computePolicy: {
      planLimits: options.limits ?? NO_TRIAL_LIMITS,
      subscriptionPlansEnabled: true,
      fleetLimits: {},
    },
    ...(options.subjectId
      ? {
          actingSubjectId: options.subjectId,
          ...(kind === "viewer" ? { viewerSubjectId: options.subjectId } : {}),
        }
      : {}),
  });
}

async function refusal(attempt: Promise<unknown>): Promise<SandboxOrganizationBoxLimitError> {
  try {
    await attempt;
  } catch (error) {
    if (error instanceof SandboxOrganizationBoxLimitError) return error;
    throw error;
  }
  throw new Error("expected a compute-bounds refusal");
}

describe("card verification gate (real PostgreSQL)", () => {
  test("off by default: an unverified Free organization starts a box", async () => {
    forgetCaches();
    expect(await readCardVerificationGate(db)).toBe(false);
    const org = await organization({ plan: "free" });
    expect((await acquire(org, "direct")).role).toBe("spawner");
  }, 120_000);

  test("on: an unverified Free or plan-less organization starts no box until a card is verified", async () => {
    await setGate(true);
    expect(await readCardVerificationGate(db)).toBe(true);
    for (const planKey of ["free", undefined]) {
      const org = await organization(planKey ? { plan: planKey } : {});
      for (const kind of ["viewer", "direct", "interaction", "turn"] as const) {
        const refused = await refusal(acquire(org, kind));
        expect(refused.reason).toBe("card_required");
        expect(refused.code).toBe("sandbox_card_required");
        expect(refused.limit).toBe(0);
        expect(refused.message).toContain("Add a card");
      }
      // A Connected Machine is the person's own computer and never counts.
      expect((await acquire(org, "turn", { backend: "selfhosted" })).role).toBe("spawner");
      expect(await readCardVerification(db, org.accountId)).toBeNull();
      const verified = await card(org.accountId, `user:${crypto.randomUUID()}`);
      expect(verified).toMatchObject({ brand: "visa", last4: "4242", provider: "stripe:test" });
      forgetCaches();
      expect((await acquire(org, "direct")).role).toBe("spawner");
    }
  }, 120_000);

  test("on: paid, Enterprise, host-provisioned and credit-buying organizations are unaffected", async () => {
    await setGate(true);
    const toppedUp = await organization({ plan: "free" });
    await admin`insert into credit_ledger_entries (account_id, type, amount_micros, idempotency_key)
      values (${toppedUp.accountId}::uuid, 'credit_topup', 5000000, ${crypto.randomUUID()})`;
    for (const org of [
      await organization({ plan: "pro" }),
      await organization({ plan: "enterprise" }),
      await organization({ source: "host:embedded-product" }),
      toppedUp,
    ]) {
      forgetCaches();
      expect((await acquire(org, "direct")).role).toBe("spawner");
    }
  }, 120_000);

  test("on: joining a box that is already running is admitted", async () => {
    await setGate(false);
    const org = await organization({ plan: "free" });
    const group = crypto.randomUUID();
    expect((await acquire(org, "turn", { group })).role).toBe("spawner");
    await commitWarmingToWarm(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      sandboxGroupId: group,
      expectedEpoch: 0,
      instanceId: `box-${group}`,
      leaseTtlMs: 90_000,
    });
    await setGate(true);
    expect((await acquire(org, "viewer", { group })).role).not.toBe("spawner");
    // A new box is still refused.
    expect((await refusal(acquire(org, "direct"))).reason).toBe("card_required");
  }, 120_000);

  test("another organization of the same owner inherits their verified card for sandboxes", async () => {
    await setGate(true);
    const userId = `card-gate-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUserWithOrganizationMemberships(db, {
      userId,
      email: `${userId}@example.test`,
      name: "Card person",
    });
    await admin`insert into auth_users (id, name, email, email_verified)
      values (${userId}, 'Card person', ${`${userId}@example.test`}, true)
      on conflict (id) do update set email_verified = true`;
    const first = access.organizationMemberships[0]!;
    const second = await createAdditionalManagedOrganization(db, {
      subjectId,
      subjectLabel: "Card person",
      name: `Second ${crypto.randomUUID().slice(0, 8)}`,
      workspaceName: "Team",
      operationId: crypto.randomUUID(),
    });
    const one = { accountId: first.organizationId, workspaceId: first.personalWorkspaceId! };
    const two = { accountId: second.organization.id, workspaceId: second.workspaceId };
    for (const org of [one, two]) {
      await admin`insert into workspace_inference_controls (workspace_id, account_id)
        values (${org.workspaceId}, ${org.accountId}) on conflict do nothing`;
      await admin`insert into organization_plans (account_id, plan_key, status)
        values (${org.accountId}, 'free', 'active')
        on conflict (account_id) do update set plan_key = 'free', status = 'active'`;
    }
    forgetCaches();
    expect((await refusal(acquire(two, "direct", { subjectId }))).reason).toBe("card_required");
    const standingOf = (org: Org, actingSubjectId?: string) =>
      resolveSandboxComputeStanding(db, {
        accountId: org.accountId,
        limits: NO_TRIAL_LIMITS,
        subscriptionPlansEnabled: true,
        ...(actingSubjectId ? { actingSubjectId } : {}),
      });
    // No card anywhere: it is asked for, not inherited.
    expect(await standingOf(two, subjectId)).toMatchObject({
      cardRequired: true,
      cardInherited: false,
    });
    const fingerprint = crypto.randomUUID();
    await card(one.accountId, subjectId, fingerprint);
    forgetCaches();
    expect(await standingOf(two, subjectId)).toMatchObject({
      cardRequired: false,
      cardInherited: true,
    });
    expect(await standingOf(one, subjectId)).toMatchObject({
      cardRequired: false,
      cardInherited: false,
    });
    expect((await acquire(two, "direct", { subjectId })).role).toBe("spawner");
    // Work no person or another person acts for needs the organization's own card.
    const other = `user:${crypto.randomUUID()}`;
    for (const actor of [undefined, other]) {
      expect(await standingOf(two, actor)).toMatchObject({
        cardRequired: true,
        cardInherited: false,
      });
      const refused = acquire(two, "direct", actor ? { subjectId: actor } : {});
      expect((await refusal(refused)).reason).toBe("card_required");
    }
    // So an automation of this owner is not one that needs a card; another's is.
    await admin`insert into usage_events
      (account_id, workspace_id, event_type, quantity, unit, idempotency_key, occurred_at)
      values (${two.accountId}, ${two.workspaceId}, 'sandbox.warm_seconds', 600, 'seconds',
        ${crypto.randomUUID()}, now() - interval '2 days')`;
    for (const [person, expected] of [
      [subjectId, false],
      [other, true],
      [null, true],
    ] as const) {
      expect(
        await sandboxCardTrialUsedUp(db, {
          accountId: two.accountId,
          subjectId: person,
          limits: DEFAULT_SANDBOX_PLAN_LIMITS,
          subscriptionPlansEnabled: true,
        }),
      ).toBe(expected);
    }
    // Off, nobody needs a card, so none is inherited.
    await setGate(false);
    expect(await standingOf(two, subjectId)).toMatchObject({ cardInherited: false });
    await setGate(true);
    // The same card verified here covers everyone's work here.
    await card(two.accountId, subjectId, fingerprint);
    forgetCaches();
    expect(await standingOf(two, subjectId)).toMatchObject({
      cardRequired: false,
      cardInherited: false,
    });
    expect((await acquire(two, "direct")).role).toBe("spawner");
    expect(await standingOf(two, other)).toMatchObject({ cardRequired: false });
  }, 120_000);

  test("card trial: an agent turn starts one box before the card; nothing else does", async () => {
    await setGate(true);
    const limits = DEFAULT_SANDBOX_PLAN_LIMITS;
    expect(limits.free?.cardTrialBoxSeconds).toBe(600);
    for (const planKey of ["free", undefined]) {
      const org = await organization(planKey ? { plan: planKey } : {});
      forgetCaches();
      const standing = await resolveSandboxComputeStanding(db, {
        accountId: org.accountId,
        limits,
        subscriptionPlansEnabled: true,
      });
      expect(standing).toMatchObject({
        cardRequired: true,
        cardTrial: true,
        cardTrialSpent: false,
      });
      // Terminals, processes, desktops and viewers still need the card.
      for (const kind of ["viewer", "direct", "interaction"] as const) {
        expect((await refusal(acquire(org, kind, { limits }))).reason).toBe("card_required");
      }
      const group = crypto.randomUUID();
      expect((await acquire(org, "turn", { group, limits })).role).toBe("spawner");
      // One trial box at a time: a second chat is asked for the card.
      expect((await refusal(acquire(org, "turn", { limits }))).reason).toBe("card_required");
      // The same turn's box stays admitted while it runs.
      await commitWarmingToWarm(db, {
        accountId: org.accountId,
        workspaceId: org.workspaceId,
        sandboxGroupId: group,
        expectedEpoch: 0,
        instanceId: `box-${group}`,
        leaseTtlMs: 90_000,
      });
      expect((await acquire(org, "viewer", { group, limits })).role).not.toBe("spawner");
    }
  }, 120_000);

  test("card trial used: no new box, and no join of a box no turn holds", async () => {
    await setGate(false);
    const limits = DEFAULT_SANDBOX_PLAN_LIMITS;
    const org = await organization({ plan: "free" });
    // One box only a terminal holds and one a turn holds, started before the gate.
    const idle = crypto.randomUUID();
    const busy = crypto.randomUUID();
    for (const [group, kind] of [
      [idle, "direct"],
      [busy, "turn"],
    ] as const) {
      expect((await acquire(org, kind, { group, limits })).role).toBe("spawner");
      await commitWarmingToWarm(db, {
        accountId: org.accountId,
        workspaceId: org.workspaceId,
        sandboxGroupId: group,
        expectedEpoch: 0,
        instanceId: `box-${group}`,
        leaseTtlMs: 90_000,
      });
    }
    await admin`insert into usage_events
      (account_id, workspace_id, event_type, quantity, unit, idempotency_key, occurred_at)
      values (${org.accountId}, ${org.workspaceId}, 'sandbox.warm_seconds', 600, 'seconds',
        ${crypto.randomUUID()}, now() - interval '2 days')`;
    await setGate(true);
    const standing = await resolveSandboxComputeStanding(db, {
      accountId: org.accountId,
      limits,
      subscriptionPlansEnabled: true,
    });
    expect(standing).toMatchObject({
      cardRequired: true,
      cardTrial: false,
      cardTrialSpent: true,
    });
    expect((await refusal(acquire(org, "turn", { limits }))).reason).toBe("card_required");
    expect((await refusal(acquire(org, "turn", { group: idle, limits }))).reason).toBe(
      "card_required",
    );
    // A box a turn still holds keeps admitting that work until the turn ends.
    expect((await acquire(org, "viewer", { group: busy, limits })).role).not.toBe("spawner");
    // A card lifts it.
    await card(org.accountId, `user:${crypto.randomUUID()}`);
    forgetCaches();
    expect((await acquire(org, "turn", { group: idle, limits })).role).not.toBe("spawner");
  }, 120_000);

  test("card trial used up: true only while a card is needed and the trial time is really used", async () => {
    await setGate(true);
    const usedUp = (
      org: Org,
      subjectId: string | null = null,
      limits: SandboxPlanLimits = DEFAULT_SANDBOX_PLAN_LIMITS,
    ) =>
      // Its answers are current without the caches being reset here.
      sandboxCardTrialUsedUp(db, {
        accountId: org.accountId,
        subjectId,
        limits,
        subscriptionPlansEnabled: true,
      });
    const use = (org: Org, seconds: number) => admin`insert into usage_events
      (account_id, workspace_id, event_type, quantity, unit, idempotency_key, occurred_at)
      values (${org.accountId}, ${org.workspaceId}, 'sandbox.warm_seconds', ${seconds}, 'seconds',
        ${crypto.randomUUID()}, now() - interval '2 days')`;
    const org = await organization({ plan: "free" });
    expect(await usedUp(org)).toBe(false);
    await use(org, 599);
    expect(await usedUp(org)).toBe(false);
    await use(org, 1);
    expect(await usedUp(org)).toBe(true);
    // No trial to use up.
    expect(await usedUp(org, null, NO_TRIAL_LIMITS)).toBe(false);
    // Its state can't be read: never true.
    await expect(
      sandboxCardTrialUsedUp(
        { transaction: () => Promise.reject(new Error("connection lost")) } as unknown as Database,
        {
          accountId: org.accountId,
          subjectId: null,
          limits: DEFAULT_SANDBOX_PLAN_LIMITS,
          subscriptionPlansEnabled: true,
        },
      ),
    ).rejects.toThrow("connection lost");
    // A signup hold asks for a card before the trial time is used.
    await admin`select opengeni_private.set_promotion_enforcement(true, 'test', 'card trial used up test', true)`;
    const held = await organization({ plan: "free" });
    await admin`select opengeni_private.set_promotion_decision(${held.accountId}::uuid,
      'verification_required', 'test', 'test', '{"reason":"test"}'::jsonb,
      'service:promotion-detector', 0::bigint)`;
    forgetCaches();
    expect(
      await resolveSandboxComputeStanding(db, {
        accountId: held.accountId,
        limits: DEFAULT_SANDBOX_PLAN_LIMITS,
        subscriptionPlansEnabled: true,
      }),
    ).toMatchObject({ cardRequired: true, cardTrialSpent: true });
    expect(await usedUp(held)).toBe(false);
    await use(held, 600);
    expect(await usedUp(held)).toBe(true);
    await admin`select opengeni_private.set_promotion_enforcement(false, 'test', 'card trial used up test', true)`;
    // Bought credit, then its own card, lift it at once.
    const credited = await organization({ plan: "free" });
    await use(credited, 600);
    expect(await usedUp(credited)).toBe(true);
    await admin`insert into credit_ledger_entries (account_id, type, amount_micros, idempotency_key)
      values (${credited.accountId}::uuid, 'credit_topup', 5000000, ${crypto.randomUUID()})`;
    expect(await usedUp(credited)).toBe(false);
    await card(org.accountId, `user:${crypto.randomUUID()}`);
    expect(await usedUp(org)).toBe(false);
    // Organizations the card rule doesn't cover.
    for (const exempt of [
      await organization({ plan: "pro" }),
      await organization({ plan: "enterprise" }),
      await organization({ source: "host:embedded-product" }),
    ]) {
      await use(exempt, 6_000);
      expect(await usedUp(exempt)).toBe(false);
    }
    // The rule switched off, as self-hosted setups have it.
    const off = await organization({ plan: "free" });
    await use(off, 600);
    expect(await usedUp(off)).toBe(true);
    await admin`insert into card_verification_gate_revisions (enabled, changed_by, reason)
      values (false, 'test', 'card trial used up test')`;
    expect(await usedUp(off)).toBe(false);
  }, 120_000);

  test("the audited setter switches the gate and validates its value", async () => {
    const [before] = await admin<
      { settings: { revision: number; cardVerificationMode: string } }[]
    >`
      select opengeni_private.signup_network_velocity_settings(current_schema()::text) as settings`;
    const target = before!.settings.cardVerificationMode === "enforce" ? "off" : "enforce";
    const [changed] = await admin<{ result: { current: { cardVerificationMode: string } } }[]>`
      select opengeni_private.set_signup_network_velocity(
        ${JSON.stringify({ cardVerificationMode: target })}::text::jsonb, 'tester', 'card gate test',
        ${before!.settings.revision}) as result`;
    expect(changed!.result.current.cardVerificationMode).toBe(target);
    forgetCaches();
    expect(await readCardVerificationGate(db)).toBe(target === "enforce");
    await expect(
      admin`select opengeni_private.set_signup_network_velocity(
        ${JSON.stringify({ cardVerificationMode: "maybe" })}::text::jsonb, 'tester', 'card gate test',
        ${before!.settings.revision + 1})`,
    ).rejects.toThrow("cardVerificationMode must be off or enforce");
    // Runtime roles read the switch but never write it.
    await expect(
      Promise.resolve(
        db.execute(
          (await import("drizzle-orm"))
            .sql`insert into card_verification_gate_revisions (enabled, changed_by, reason) values (false, 'x', 'forged change')`,
        ),
      ),
    ).rejects.toThrow();
  }, 120_000);
});
