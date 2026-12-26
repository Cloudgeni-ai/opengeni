import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { Hono } from "hono";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  createAdditionalManagedOrganization,
  createDb,
  ensureManagedAccessForUser,
  recordCardVerification,
  resetCardVerificationGateCache,
  resetSandboxPersonStandingCache,
  type DbClient,
} from "@opengeni/db";
import { stampDelegatedHumanAuthorization, type ApiRouteDeps } from "@opengeni/core";
import { cardVerificationConfirmationSettled, type Permission } from "@opengeni/contracts";
import { apiRequestBindingsForTransportPeer } from "../src/http/request-source";

// Card verification started by an agent acting as the organization's owner
// (an app action the server runs in process: no cookie, no bearer). Stripe is
// replaced; the access context, the owner check and the Stripe customer row
// run against PostgreSQL.
const createSession = mock(async (_params: Record<string, unknown>, _options?: unknown) => ({
  url: "https://checkout.stripe.test/c/pay/cs_test_agent",
}));
const expireSession = mock(async (id: string) => ({ id }));
/** What Stripe answers for the checkout being confirmed. */
const returned: {
  session: Record<string, unknown> | null;
  setupIntent: (() => Record<string, unknown>) | null;
  method: Record<string, unknown>;
} = { session: null, setupIntent: null, method: {} };
class FakeStripe {
  customers = {
    create: async (params: { email?: string }) => ({ id: "cus_agent", email: params.email }),
    update: async (id: string, params: { email?: string }) => ({ id, email: params.email }),
  };
  checkout = {
    sessions: {
      create: createSession,
      retrieve: async () => returned.session,
      list: async () => ({
        data: [
          { id: "cs_open_card", metadata: { opengeni_card_verification: "1" } },
          { id: "cs_open_credits", metadata: {} },
        ],
      }),
      expire: expireSession,
    },
  };
  setupIntents = { retrieve: async () => returned.setupIntent!() };
  paymentMethods = {
    retrieve: async () => ({ id: "pm_1", type: "card", livemode: false, ...returned.method }),
  };
}
mock.module("stripe", () => ({ default: FakeStripe }));
const { registerBillingCardVerificationRoutes } =
  await import("../src/routes/billing-card-verification");
const { admitCardAttempt, cardAttemptNetwork, handleFailedCardAttempt } =
  await import("../src/routes/billing-card-attempts");

let fixture: RestrictedRuntimeTestDatabase | null = null,
  client: DbClient | null = null;
beforeAll(async () => {
  fixture = await acquireRestrictedRuntimeTestDatabase("card-verify-agent", "card_verify_agent");
  if (!fixture) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(fixture.appUrl, { searchPath: fixture.schema, max: 4 });
}, 180_000);
afterAll(async () => {
  mock.restore();
  await client?.close();
  await fixture?.release();
}, 180_000);
beforeEach(() => {
  createSession.mockClear();
  expireSession.mockClear();
});

async function organization() {
  const id = crypto.randomUUID();
  await fixture!
    .admin`insert into auth_users(id,name,email,email_verified) values(${id},'Card owner',${`${id}@example.test`},true)`;
  const access = await ensureManagedAccessForUser(client!.db, {
    userId: id,
    email: `${id}@example.test`,
    name: "Card owner",
  });
  return { accountId: access.defaultAccountId!, subjectId: `user:${id}` };
}

function app(overrides: Parameters<typeof testSettings>[0] = {}) {
  const hono = new Hono();
  registerBillingCardVerificationRoutes(hono, {
    db: client!.db,
    settings: testSettings({
      productAccessMode: "managed",
      billingMode: "stripe",
      stripeSecretKey: "sk_test_agent",
      publicBaseUrl: "https://app.opengeni.test",
      ...overrides,
    }),
    managedAuth: null,
  } as ApiRouteDeps);
  return hono;
}

/** The setup action as the server dispatches it for an agent acting as `person`. */
async function setup(
  hono: Hono,
  person: { accountId: string; subjectId: string },
  permissions: Permission[],
  body: Record<string, unknown>,
) {
  const request = new Request("http://api.test/v1/billing/card-verification/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  stampDelegatedHumanAuthorization(request, {
    organizationId: person.accountId,
    subjectId: person.subjectId,
    permissions,
    workspaceScope: { kind: "all" },
  });
  const response = await hono.fetch(request);
  return { status: response.status, text: await response.text() };
}

test("an agent acting as the owner gets the Stripe page, which returns to Billing to confirm the card", async () => {
  if (!client) return;
  const owner = await organization();
  const started = await setup(app(), owner, ["billing:read", "billing:manage"], {
    idempotencyKey: crypto.randomUUID(),
  });
  expect(started.status).toBe(200);
  expect(JSON.parse(started.text)).toEqual({
    url: "https://checkout.stripe.test/c/pay/cs_test_agent",
  });
  expect(createSession).toHaveBeenCalledTimes(1);
  const params = createSession.mock.calls[0]![0] as {
    mode: string;
    customer: string;
    success_url: string;
    cancel_url: string;
    metadata: Record<string, string>;
    setup_intent_data: { metadata: Record<string, string> };
  };
  expect(params.mode).toBe("setup");
  expect(params.customer).toBe("cus_agent");
  // The owner is the person the agent acts as, checked again when Stripe completes.
  expect(params.metadata).toMatchObject({
    opengeni_card_verification: "1",
    opengeni_account_id: owner.accountId,
    opengeni_setup_subject: owner.subjectId,
  });
  expect(params.setup_intent_data.metadata).toEqual(params.metadata);
  // No return page was named: Billing, with the query the app confirms from
  // and Stripe's placeholder left for Stripe to fill in.
  expect(params.success_url).toBe(
    `https://app.opengeni.test/billing?cardVerification=success&cardAccount=${owner.accountId}&cardSession={CHECKOUT_SESSION_ID}`,
  );
  expect(params.cancel_url).toBe(
    `https://app.opengeni.test/billing?cardVerification=cancelled&cardAccount=${owner.accountId}`,
  );
}, 180_000);

test("an agent acting as an admin, who is not the owner, is still refused", async () => {
  if (!client) return;
  const person = await organization();
  await fixture!
    .admin`update organization_memberships set role='admin' where account_id=${person.accountId} and subject_id=${person.subjectId}`;
  // Whatever the agent was given, the person's live role decides: an admin
  // holds no billing authority, so nothing reaches Stripe.
  const refused = await setup(app(), person, ["billing:read", "billing:manage", "account:admin"], {
    idempotencyKey: crypto.randomUUID(),
  });
  expect(refused.status).toBe(403);
  expect(createSession).not.toHaveBeenCalled();
}, 180_000);

test("an agent whose access leaves out billing changes cannot start it", async () => {
  if (!client) return;
  const owner = await organization();
  const refused = await setup(app(), owner, ["billing:read"], {
    idempotencyKey: crypto.randomUUID(),
  });
  expect(refused.status).toBe(403);
  expect(createSession).not.toHaveBeenCalled();
}, 180_000);

test("confirming answers a rejected card for good, and a Stripe failure as one to try again", async () => {
  if (!client) return;
  const owner = await organization();
  const confirm = async () => {
    const request = new Request("http://api.test/v1/billing/card-verification/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: owner.accountId, checkoutSessionId: "cs_test_agent" }),
    });
    stampDelegatedHumanAuthorization(request, {
      organizationId: owner.accountId,
      subjectId: owner.subjectId,
      permissions: ["billing:read", "billing:manage"],
      workspaceScope: { kind: "all" },
    });
    return (await app().fetch(request)).status;
  };
  returned.session = {
    id: "cs_test_agent",
    mode: "setup",
    status: "complete",
    livemode: false,
    setup_intent: "seti_1",
    customer: "cus_agent",
    metadata: {
      opengeni_card_verification: "1",
      opengeni_account_id: owner.accountId,
      opengeni_setup_subject: owner.subjectId,
    },
  };

  // Stripe does not confirm the card: refused for good, so the page drops the checkout.
  returned.setupIntent = () => ({
    id: "seti_1",
    status: "requires_payment_method",
    livemode: false,
    customer: "cus_agent",
    payment_method: "pm_1",
    metadata: { opengeni_account_id: owner.accountId },
  });
  const rejected = await confirm();
  expect(rejected).toBe(409);
  expect(cardVerificationConfirmationSettled(rejected)).toBe(true);

  // Stripe could not be read: a server failure, so the page keeps the checkout and tries again.
  returned.setupIntent = () => {
    throw new Error("Stripe is unavailable");
  };
  const failed = await confirm();
  expect(failed).toBe(500);
  expect(cardVerificationConfirmationSettled(failed)).toBe(false);
}, 180_000);

test("a wallet card doesn't answer a hold that asks for a card, the entered number does", async () => {
  if (!client) return;
  const owner = await organization();
  await fixture!
    .admin`select opengeni_private.set_promotion_enforcement(true,'test','wallet card test',true)`;
  await fixture!.admin`select opengeni_private.set_signup_network_velocity(
    '{"cardClearsHoldsMode":"enforce"}'::jsonb,'operator:test','wallet card test',0)`;
  await fixture!
    .admin`select opengeni_private.set_promotion_decision(${owner.accountId}::uuid,'held',
    'ip-velocity-v1','ip-velocity-exact-v1','{}'::jsonb,'service:promotion-detector',0)`;
  const request = async (path: string, body?: unknown) => {
    const made = new Request(`http://api.test/v1/billing/card-verification${path}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    stampDelegatedHumanAuthorization(made, {
      organizationId: owner.accountId,
      subjectId: owner.subjectId,
      permissions: ["billing:read", "billing:manage"],
      workspaceScope: { kind: "all" },
    });
    const response = await app().fetch(made);
    expect(response.status).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  };
  const metadata = {
    opengeni_card_verification: "1",
    opengeni_account_id: owner.accountId,
    opengeni_setup_subject: owner.subjectId,
  };
  const complete = async (id: string, wallet: unknown) => {
    returned.session = {
      id: "cs_test_agent",
      mode: "setup",
      status: "complete",
      livemode: false,
      setup_intent: id,
      customer: "cus_agent",
      metadata,
    };
    returned.setupIntent = () => ({
      id,
      status: "succeeded",
      livemode: false,
      customer: "cus_agent",
      payment_method: `pm_${id}`,
      created: Math.floor(Date.now() / 1000),
      metadata,
    });
    returned.method = {
      id: `pm_${id}`,
      card: { fingerprint: "fp_wallet", brand: "visa", last4: "4242", funding: "credit", wallet },
    };
    await request("/confirm", { accountId: owner.accountId, checkoutSessionId: "cs_test_agent" });
    return await request(`?accountId=${owner.accountId}`);
  };
  try {
    const status = await request(`?accountId=${owner.accountId}`);
    expect(status).toMatchObject({ required: true, verified: false });
    expect(await complete("seti_wallet", { type: "apple_pay" })).toMatchObject({
      required: true,
      verified: false,
    });
    expect(await complete("seti_entered", null)).toMatchObject({ required: false, verified: true });
  } finally {
    returned.method = {};
  }
}, 180_000);

test("an owner's card from another organization leaves this one's own missing until the same card is verified here", async () => {
  if (!client) return;
  const owner = await organization();
  const second = await createAdditionalManagedOrganization(client.db, {
    subjectId: owner.subjectId,
    subjectLabel: "Card owner",
    name: "Second",
    workspaceName: "Team",
    operationId: crypto.randomUUID(),
  });
  const accountId = second.organization.id;
  const gate = async (enabled: boolean) => {
    await fixture!.admin`insert into card_verification_gate_revisions (enabled, changed_by, reason)
      values (${enabled}, 'test', 'own card test')`;
    resetCardVerificationGateCache();
    resetSandboxPersonStandingCache();
  };
  const request = async (subjectId: string, path: string, body?: unknown) => {
    const made = new Request(`http://api.test/v1/billing/card-verification${path}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    stampDelegatedHumanAuthorization(made, {
      organizationId: accountId,
      subjectId,
      permissions: ["billing:read", "billing:manage"],
      workspaceScope: { kind: "all" },
    });
    const response = await app({ subscriptionPlansEnabled: true }).fetch(made);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const read = async (subjectId: string) =>
    (await request(subjectId, `?accountId=${accountId}`)).body;
  await recordCardVerification(client.db, {
    accountId: owner.accountId,
    subjectId: owner.subjectId,
    provider: "stripe:test",
    customerId: "cus_first",
    paymentMethodId: "pm_first",
    setupIntentId: "seti_first",
    setupIntentCreatedAt: new Date(),
    fingerprint: "fp_same",
    brand: "visa",
    last4: "4242",
    numberEntered: true,
  });
  try {
    await gate(true);
    expect(await read(owner.subjectId)).toMatchObject({
      required: false,
      verified: false,
      canVerify: true,
      ownCardMissing: true,
      card: null,
    });
    // The existing flow, with the card the first organization used.
    await fixture!.admin`delete from billing_customers`;
    expect(
      (
        await request(owner.subjectId, "/setup", {
          accountId,
          idempotencyKey: crypto.randomUUID(),
        })
      ).status,
    ).toBe(200);
    const metadata = {
      opengeni_card_verification: "1",
      opengeni_account_id: accountId,
      opengeni_setup_subject: owner.subjectId,
    };
    returned.session = {
      id: "cs_test_agent",
      mode: "setup",
      status: "complete",
      livemode: false,
      setup_intent: "seti_second",
      customer: "cus_agent",
      metadata,
    };
    returned.setupIntent = () => ({
      id: "seti_second",
      status: "succeeded",
      livemode: false,
      customer: "cus_agent",
      payment_method: "pm_second",
      created: Math.floor(Date.now() / 1000),
      metadata,
    });
    returned.method = {
      id: "pm_second",
      card: {
        fingerprint: "fp_same",
        brand: "visa",
        last4: "4242",
        funding: "credit",
        wallet: null,
      },
    };
    expect(
      await request(owner.subjectId, "/confirm", { accountId, checkoutSessionId: "cs_test_agent" }),
    ).toMatchObject({
      status: 200,
      body: { required: false, verified: true, ownCardMissing: false },
    });
    await gate(false);
    expect(await read(owner.subjectId)).toMatchObject({ required: false, ownCardMissing: false });
  } finally {
    await gate(false);
    returned.method = {};
  }
}, 180_000);

function attemptDeps() {
  return {
    db: client!.db,
    settings: testSettings({ billingMode: "stripe", betterAuthSecret: "s".repeat(32) }),
  } as ApiRouteDeps;
}
/** Stripe reports a card that failed in a card verification checkout. */
async function fail(input: { accountId?: string; subjectId?: string; network?: string }) {
  return await handleFailedCardAttempt(
    attemptDeps(),
    new FakeStripe() as never,
    {
      customer: "cus_agent",
      metadata: {
        opengeni_card_verification: "1",
        opengeni_account_id: input.accountId ?? crypto.randomUUID(),
        opengeni_setup_subject: input.subjectId ?? `user:${crypto.randomUUID()}`,
        ...(input.network ? { opengeni_setup_network: input.network } : {}),
      },
    } as never,
  );
}
const refused = async (input: Parameters<typeof admitCardAttempt>[1]) => {
  try {
    await admitCardAttempt(attemptDeps(), input);
    return null;
  } catch (error) {
    return error as { status: number; message: string; details: { retryAfterSeconds: number } };
  }
};

test("an organization's card checkouts are bounded per day, and refused before Stripe is asked", async () => {
  if (!client) return;
  // The fake Stripe has one customer; an earlier test's organization holds it.
  await fixture!.admin`delete from billing_customers`;
  const owner = await organization();
  const hono = app();
  const start = () =>
    setup(hono, owner, ["billing:read", "billing:manage"], { idempotencyKey: crypto.randomUUID() });
  for (let n = 0; n < 15; n += 1) expect((await start()).status).toBe(200);
  const over = await start();
  expect(over.status).toBe(429);
  expect(over.text).toContain("Too many attempts to add a card today");
  expect(createSession).toHaveBeenCalledTimes(15);
  // Another organization is unaffected.
  const other = await organization();
  expect(await refused({ ...other, network: null })).toBeNull();
}, 180_000);

test("failed cards count for the organization, the person and the network, and the last one closes the open checkout", async () => {
  if (!client) return;
  // One organization, a new person each time.
  const accountId = crypto.randomUUID();
  for (let n = 0; n < 14; n += 1) await fail({ accountId });
  expect(expireSession).not.toHaveBeenCalled();
  await fail({ accountId });
  // Only card checkouts are closed, not one that buys credit.
  expect(expireSession.mock.calls).toEqual([["cs_open_card"]]);
  expect(await refused({ accountId, subjectId: "user:new", network: null })).toMatchObject({
    status: 429,
  });

  // One person across organizations.
  const subjectId = `user:${crypto.randomUUID()}`;
  for (let n = 0; n < 15; n += 1) await fail({ subjectId });
  expect(await refused({ accountId: crypto.randomUUID(), subjectId, network: null })).toMatchObject(
    { status: 429 },
  );

  // One network across people and organizations. Starting checkouts there
  // never counts against the others on it.
  const network = "ab".repeat(32);
  const fresh = () => ({
    accountId: crypto.randomUUID(),
    subjectId: `user:${crypto.randomUUID()}`,
    network,
  });
  for (let n = 0; n < 70; n += 1) expect(await refused(fresh())).toBeNull();
  for (let n = 0; n < 59; n += 1) await fail({ network });
  expect(await refused(fresh())).toBeNull();
  await fail({ network });
  const over = await refused(fresh());
  expect(over).toMatchObject({ status: 429 });
  expect(over!.details.retryAfterSeconds).toBeGreaterThan(23 * 3600);
  expect(await refused({ ...fresh(), network: "cd".repeat(32) })).toBeNull();
}, 180_000);

test("a failed SetupIntent of anything else is not a card attempt; the network is a keyed hash or unknown", async () => {
  if (!client) return;
  expect(
    await handleFailedCardAttempt(
      attemptDeps(),
      new FakeStripe() as never,
      {
        customer: "cus_agent",
        metadata: {},
      } as never,
    ),
  ).toBe(false);
  const seen: (string | null)[] = [];
  const hono = new Hono();
  hono.get("/", (c) => {
    seen.push(cardAttemptNetwork(c, attemptDeps()));
    return c.text("ok");
  });
  const at = (address: string | null) =>
    hono.fetch(new Request("http://api.test/"), apiRequestBindingsForTransportPeer(address));
  await at("198.51.100.7");
  await at("198.51.100.7");
  await at("2001:db8:1:2::1");
  await at("2001:db8:1:2::ffff");
  await at(null);
  expect(seen[0]).toMatch(/^[0-9a-f]{64}$/);
  expect(seen[1]).toBe(seen[0]!);
  expect(seen[3]).toBe(seen[2]!);
  expect(seen[2]).not.toBe(seen[0]);
  expect(seen[4]).toBeNull();
}, 180_000);
