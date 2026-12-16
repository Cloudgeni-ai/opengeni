import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { Hono } from "hono";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { createDb, ensureManagedAccessForUser, type DbClient } from "@opengeni/db";
import { stampDelegatedHumanAuthorization, type ApiRouteDeps } from "@opengeni/core";
import { cardVerificationConfirmationSettled, type Permission } from "@opengeni/contracts";

// Card verification started by an agent acting as the organization's owner
// (an app action the server runs in process: no cookie, no bearer). Stripe is
// replaced; the access context, the owner check and the Stripe customer row
// run against PostgreSQL.
const createSession = mock(async (_params: Record<string, unknown>, _options?: unknown) => ({
  url: "https://checkout.stripe.test/c/pay/cs_test_agent",
}));
/** What Stripe answers for the checkout being confirmed. */
const returned: {
  session: Record<string, unknown> | null;
  setupIntent: (() => Record<string, unknown>) | null;
} = { session: null, setupIntent: null };
class FakeStripe {
  customers = {
    create: async (params: { email?: string }) => ({ id: "cus_agent", email: params.email }),
    update: async (id: string, params: { email?: string }) => ({ id, email: params.email }),
  };
  checkout = { sessions: { create: createSession, retrieve: async () => returned.session } };
  setupIntents = { retrieve: async () => returned.setupIntent!() };
  paymentMethods = { retrieve: async () => ({ id: "pm_1", type: "card", livemode: false }) };
}
mock.module("stripe", () => ({ default: FakeStripe }));
const { registerBillingCardVerificationRoutes } =
  await import("../src/routes/billing-card-verification");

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
beforeEach(() => createSession.mockClear());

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

function app() {
  const hono = new Hono();
  registerBillingCardVerificationRoutes(hono, {
    db: client!.db,
    settings: testSettings({
      productAccessMode: "managed",
      billingMode: "stripe",
      stripeSecretKey: "sk_test_agent",
      publicBaseUrl: "https://app.opengeni.test",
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
