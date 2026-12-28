import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type {
  ManagedEmailDeliveryResult,
  ManagedEmailMessage,
  ManagedEmailTransport,
} from "@opengeni/core";
import { createDb, type DbClient } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";

import { createApp } from "../src/app";
import { createManagedAuth } from "../src/auth/managed-auth";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";
import { apiRequestBindingsForTransportPeer } from "../src/http/request-source";

// When the email provider does not accept a verification email, a signed-out
// request must answer exactly like one for an address without an account
// (Better Auth otherwise passes the error on as a 500 that only an existing
// unverified account can trigger), and a signed-in one gets a clear, coded
// answer instead of a 500.

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let clientAddress = 10;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("managed-auth-email-refusal");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("managed auth email refusal tests require PostgreSQL");
  }
  if (shared) client = createDb(shared.appUrl, { max: 8, rlsStrategy: "force" });
}, 900_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

// Signed-out sends finish after their answer; none may outlive its test.
afterEach(async () => {
  await settleDeferredManagedAuthEmails();
});

const SECRET = "managed-auth-email-refusal-test-secret-32-bytes";
const SENT: ManagedEmailDeliveryResult = { status: "sent", providerMessageId: null };
const RECIPIENT_REFUSED: ManagedEmailDeliveryResult = {
  status: "failed",
  errorClass: "recipient_refused",
};

const attempts: ManagedEmailMessage[] = [];
let answer: ManagedEmailDeliveryResult | "throw" = SENT;
const transport: ManagedEmailTransport = {
  sender: "auth@example.test",
  idempotency: { scope: "test:email-refusal", retentionSeconds: 86_400 },
  send: async (message) => {
    attempts.push(message);
    if (answer === "throw") throw new Error("transport exploded");
    return answer;
  },
};

function requestHeaders(cookie?: string): Record<string, string> {
  return {
    "content-type": "application/json",
    origin: "http://opengeni.test",
    "sec-fetch-site": "same-origin",
    ...(cookie ? { cookie } : {}),
  };
}

/** Each request comes from its own client address, so the per-address rate
 * limits never apply across tests. */
function fromNewClient() {
  clientAddress += 1;
  return apiRequestBindingsForTransportPeer(
    `198.51.${Math.floor(clientAddress / 250) % 250}.${clientAddress % 250}`,
  );
}

let addressCounter = 0;
function freshAddress(label: string): string {
  addressCounter += 1;
  return `${label}-${addressCounter}-${Date.now()}@people.opengeni.ai`;
}

function harness(options: { requireEmailVerification: boolean }) {
  const settings = testSettings({
    databaseUrl: shared!.appUrl,
    productAccessMode: "managed",
    publicBaseUrl: "http://opengeni.test",
    betterAuthSecret: SECRET,
    managedAuthRequireEmailVerification: options.requireEmailVerification,
    managedAuthSessionSetMode: "legacy",
  });
  const auth = createManagedAuth(settings, client!.db, transport)!;
  const app = createApp({
    settings,
    db: client!.db,
    managedAuth: auth,
    managedEmailTransport: transport,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
  // A sign-up that requires verification creates the account and sends its
  // email after the answer; each call waits for that.
  const signUp = async (email: string) => {
    const response = await app.request(
      "/v1/auth/sign-up/email",
      {
        method: "POST",
        headers: requestHeaders(),
        body: JSON.stringify({ name: "Person", email, password: "a-long-unique-pass-1234" }),
      },
      fromNewClient(),
    );
    await settleDeferredManagedAuthEmails();
    return response;
  };
  const resend = async (email: string, cookie?: string) => {
    const startedAt = performance.now();
    const response = await app.request(
      "/v1/auth/send-verification-email",
      { method: "POST", headers: requestHeaders(cookie), body: JSON.stringify({ email }) },
      fromNewClient(),
    );
    const body = await response.text();
    return { response, body, elapsedMs: performance.now() - startedAt };
  };
  return { app, signUp, resend };
}

function sessionCookie(response: Response): string {
  // Only the session token: a cached session cookie would carry the user as
  // it was at sign-up.
  const token = response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0]!)
    .find((pair) => pair.startsWith("better-auth.session_token=") && !pair.endsWith("="));
  expect(token).toBeDefined();
  return token!;
}

describe("signed-out verification email the provider does not accept", () => {
  test("answers exactly like an address without an account", async () => {
    if (!shared) return;
    const { signUp, resend } = harness({ requireEmailVerification: true });
    const existing = freshAddress("unverified");
    answer = SENT;
    expect((await signUp(existing)).status).toBe(200);

    answer = RECIPIENT_REFUSED;
    const before = attempts.length;
    const refused = await resend(existing);
    // The refused send was attempted, so this is the existing-account path.
    // It runs after the answer (managed-auth-deferred-email.ts).
    await settleDeferredManagedAuthEmails();
    expect(attempts.slice(before).map((message) => message.to)).toEqual([existing]);
    const missing = await resend(freshAddress("no-account"));

    expect(refused.response.status).toBe(200);
    expect(refused.response.status).toBe(missing.response.status);
    expect(refused.body).toBe(missing.body);
    expect(JSON.parse(refused.body)).toEqual({ status: true });
    expect(refused.response.headers.get("content-type")).toBe(
      missing.response.headers.get("content-type"),
    );
    expect(refused.response.headers.getSetCookie()).toEqual(
      missing.response.headers.getSetCookie(),
    );
    expect(refused.response.headers.get("retry-after")).toBeNull();
    // Both wait out Better Auth's same minimum response time.
    expect(refused.elapsedMs).toBeGreaterThanOrEqual(490);
    expect(missing.elapsedMs).toBeGreaterThanOrEqual(490);
  }, 60_000);

  test("every other undelivered outcome also answers like no account", async () => {
    if (!shared) return;
    const { signUp, resend } = harness({ requireEmailVerification: true });
    const missing = await resend(freshAddress("no-account"));
    const outcomes: Array<ManagedEmailDeliveryResult | "throw"> = [
      { status: "outcome_unknown", errorClass: "provider_throttled" },
      { status: "outcome_unknown", errorClass: "provider_ambiguous" },
      { status: "failed", errorClass: "validation_error" },
      { status: "failed", errorClass: "provider_not_configured" },
      "throw",
    ];
    for (const outcome of outcomes) {
      const existing = freshAddress("unverified");
      answer = SENT;
      expect((await signUp(existing)).status).toBe(200);
      answer = outcome;
      const before = attempts.length;
      const refused = await resend(existing);
      await settleDeferredManagedAuthEmails();
      expect(attempts.slice(before).map((message) => message.to)).toEqual([existing]);
      expect({ outcome, status: refused.response.status, body: refused.body }).toEqual({
        outcome,
        status: missing.response.status,
        body: missing.body,
      });
      expect(refused.response.headers.get("retry-after")).toBeNull();
    }
  }, 120_000);

  test("sign-up and password reset still answer 200 when the provider refuses", async () => {
    if (!shared) return;
    const { app, signUp } = harness({ requireEmailVerification: true });
    const email = freshAddress("refused-sign-up");
    answer = RECIPIENT_REFUSED;
    expect((await signUp(email)).status).toBe(200);
    const reset = await app.request(
      "/v1/auth/request-password-reset",
      {
        method: "POST",
        headers: requestHeaders(),
        body: JSON.stringify({ email, redirectTo: "/" }),
      },
      fromNewClient(),
    );
    expect(reset.status).toBe(200);
  }, 60_000);

  test("a repeated sign-up for an unverified address still answers 200 and logs no address", async () => {
    if (!shared) return;
    const { signUp } = harness({ requireEmailVerification: true });
    for (const outcome of [RECIPIENT_REFUSED, "throw"] as const) {
      const existing = freshAddress("repeat-unverified");
      answer = SENT;
      expect((await signUp(existing)).status).toBe(200);

      answer = outcome;
      const before = attempts.length;
      const methods = ["log", "info", "warn", "error", "debug"] as const;
      const spies = methods.map((method) => spyOn(console, method));
      let repeated: Response;
      let calls: unknown[][];
      try {
        // Sent after the answer, through onExistingUserSignUp, which passes
        // on no error.
        repeated = await signUp(existing);
        await settleDeferredManagedAuthEmails();
        // Read before mockRestore, which clears them.
        calls = spies.flatMap((spy) => [...spy.mock.calls]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      expect({ outcome, status: repeated.status }).toEqual({ outcome, status: 200 });
      // The refused send ran, so this was the existing-account path.
      expect(attempts.slice(before).map((message) => message.to)).toEqual([existing]);
      const localPart = existing.split("@")[0]!;
      // The undelivered email was logged, just without the address.
      expect(calls.length).toBeGreaterThan(0);
      const logged = calls
        .map((call) => call.map((argument) => Bun.inspect(argument)).join(" "))
        .filter((line) => line.includes(localPart));
      expect(logged).toEqual([]);
    }
  }, 60_000);
});

describe("signed-in verification email the provider does not accept", () => {
  const cases: Array<{
    name: string;
    outcome: ManagedEmailDeliveryResult | "throw";
    status: number;
    code: string;
    retryAfter: string | null;
  }> = [
    {
      name: "a refused recipient is a permanent 422",
      outcome: RECIPIENT_REFUSED,
      status: 422,
      code: "EMAIL_UNDELIVERABLE",
      retryAfter: null,
    },
    {
      name: "a throttled provider is a retryable 503",
      outcome: { status: "outcome_unknown", errorClass: "provider_throttled" },
      status: 503,
      code: "EMAIL_DELIVERY_UNAVAILABLE",
      retryAfter: "60",
    },
    {
      name: "a used-up provider quota is a 503 without a retry hint",
      outcome: { status: "outcome_unknown", errorClass: "daily_quota_exceeded" },
      status: 503,
      code: "EMAIL_DELIVERY_UNAVAILABLE",
      retryAfter: null,
    },
    {
      name: "an unknown outcome (provider 5xx) is a retryable 502",
      outcome: { status: "outcome_unknown", errorClass: "provider_ambiguous" },
      status: 502,
      code: "EMAIL_DELIVERY_FAILED",
      retryAfter: "30",
    },
    {
      name: "a transport that throws is a retryable 502",
      outcome: "throw",
      status: 502,
      code: "EMAIL_DELIVERY_FAILED",
      retryAfter: "30",
    },
    {
      name: "a sender or configuration refusal is a 503 the operator must fix",
      outcome: { status: "failed", errorClass: "validation_error" },
      status: 503,
      code: "EMAIL_DELIVERY_UNAVAILABLE",
      retryAfter: null,
    },
  ];
  for (const testCase of cases) {
    test(
      testCase.name,
      async () => {
        if (!shared) return;
        const { signUp, resend } = harness({ requireEmailVerification: false });
        const email = freshAddress("signed-in");
        answer = SENT;
        const signedUp = await signUp(email);
        expect(signedUp.status).toBe(200);
        const cookie = sessionCookie(signedUp);
        // Without required verification a new account is verified at once;
        // a signed-in, unverified account is what reaches this send.
        await shared!.admin`
          update auth_users set email_verified = false where lower(email) = lower(${email})`;

        answer = testCase.outcome;
        const refused = await resend(email, cookie);
        expect(refused.response.status).toBe(testCase.status);
        expect(JSON.parse(refused.body)).toMatchObject({ code: testCase.code });
        expect(refused.body).not.toContain(email);
        expect(refused.response.headers.get("retry-after")).toBe(testCase.retryAfter);

        answer = SENT;
        expect((await resend(email, cookie)).response.status).toBe(200);
      },
      60_000,
    );
  }

  test("an invalid session cookie is treated as signed out", async () => {
    if (!shared) return;
    const { signUp, resend } = harness({ requireEmailVerification: true });
    const existing = freshAddress("unverified");
    answer = SENT;
    expect((await signUp(existing)).status).toBe(200);
    const bogus = "better-auth.session_token=not-a-session.forged-signature";
    const missing = await resend(freshAddress("no-account"), bogus);

    answer = RECIPIENT_REFUSED;
    const refused = await resend(existing, bogus);
    expect(refused.response.status).toBe(missing.response.status);
    expect(refused.body).toBe(missing.body);
  }, 60_000);
});
