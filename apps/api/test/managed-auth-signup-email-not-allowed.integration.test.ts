import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MANAGED_AUTH_SIGNUP_EMAIL_NOT_ALLOWED_CODE } from "@opengeni/contracts";
import type { ManagedEmailMessage, ManagedEmailTransport } from "@opengeni/core";
import { createDb, type DbClient } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";

import { createApp } from "../src/app";
import { createManagedAuth } from "../src/auth/managed-auth";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";

// A deployment restricted to allowedUserEmails refuses an unlisted address
// with a typed reason, so the sign-in page can say who to ask instead of a
// generic "try again" that can never succeed.

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let clientAddress = 10;
const INVITED = `invited-${crypto.randomUUID()}@example.test`;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("managed-auth-signup-email-not-allowed");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("allowed-email sign-up tests require PostgreSQL");
  }
  if (shared) client = createDb(shared.appUrl, { max: 8, rlsStrategy: "force" });
}, 900_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

const mail: ManagedEmailMessage[] = [];
const transport: ManagedEmailTransport = {
  sender: "auth@example.test",
  idempotency: { scope: "test:signup-email-not-allowed", retentionSeconds: 86_400 },
  send: async (message) => {
    mail.push(message);
    return { status: "sent" as const, providerMessageId: null };
  },
};

function requestHeaders(cookie?: string): Record<string, string> {
  clientAddress += 1;
  return {
    "content-type": "application/json",
    origin: "http://opengeni.test",
    "sec-fetch-site": "same-origin",
    "x-forwarded-for": `198.51.100.${clientAddress % 250}`,
    ...(cookie ? { cookie } : {}),
  };
}

function cookiePairs(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";", 1)[0]!)
    .filter((pair) => !pair.endsWith("="))
    .join("; ");
}

async function authUserCount(email: string): Promise<number> {
  const [row] = await shared!.admin<{ count: number }[]>`
    select count(*)::int as count from auth_users where lower(email) = lower(${email})`;
  return row!.count;
}

async function harness() {
  const settings = testSettings({
    databaseUrl: shared!.appUrl,
    productAccessMode: "managed",
    publicBaseUrl: "http://opengeni.test",
    betterAuthSecret: "managed-signup-email-not-allowed-test-secret-at-least-32-bytes",
    managedAuthGoogleClientId: "google-test",
    managedAuthGoogleClientSecret: "google-secret",
    managedAuthSessionSetMode: "legacy",
    allowedUserEmails: [INVITED],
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
  const context = await auth.$context;
  const google = context.socialProviders.find((provider) => provider.id === "google")!;
  google.validateAuthorizationCode = async () => ({
    accessToken: "test-provider-token",
    tokenType: "Bearer",
  });
  return {
    app,
    googleUser: (user: { id: string; email: string }) => {
      google.getUserInfo = async () => ({
        user: { name: "Provider Human", email: user.email, emailVerified: true },
        data: { sub: user.id },
      });
    },
  };
}

describe("sign-up restricted to allowed emails", () => {
  test("email sign-up for an unlisted address is refused with a typed reason", async () => {
    if (!shared || !client) return;
    const h = await harness();
    const email = `uninvited-${crypto.randomUUID()}@example.test`;
    const mailBefore = mail.length;
    const refused = await h.app.request("/v1/auth/sign-up/email", {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify({ name: "New Human", email, password: "new-password-123" }),
    });
    await settleDeferredManagedAuthEmails();
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { code?: string }).code).toBe(
      MANAGED_AUTH_SIGNUP_EMAIL_NOT_ALLOWED_CODE,
    );
    expect(mail.length).toBe(mailBefore);
    expect(await authUserCount(email)).toBe(0);

    const admitted = await h.app.request("/v1/auth/sign-up/email", {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify({ name: "Invited Human", email: INVITED, password: "new-password-123" }),
    });
    await settleDeferredManagedAuthEmails();
    expect(admitted.status).toBeLessThan(300);
    expect(await authUserCount(INVITED)).toBe(1);
  }, 120_000);

  test("Google sign-up for an unlisted address redirects with signup_email_not_allowed", async () => {
    if (!shared || !client) return;
    const h = await harness();
    const id = crypto.randomUUID();
    const email = `uninvited-social-${id}@example.test`;
    h.googleUser({ id, email });
    const start = await h.app.request("/v1/auth/sign-in/social", {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify({
        provider: "google",
        callbackURL: "http://opengeni.test/",
        errorCallbackURL: "http://opengeni.test/",
        disableRedirect: true,
      }),
    });
    expect(start.status).toBe(200);
    const authorization = new URL(((await start.json()) as { url: string }).url);
    const callback = await h.app.request(
      `/v1/auth/callback/google?state=${authorization.searchParams.get("state")}&code=simulated-provider-code`,
      { headers: requestHeaders(cookiePairs(start)) },
    );
    expect(callback.status).toBe(302);
    const location = new URL(callback.headers.get("location")!);
    expect(location.origin).toBe("http://opengeni.test");
    expect(location.searchParams.get("error")).toBe("signup_email_not_allowed");
    expect(callback.headers.getSetCookie().some((value) => value.includes("session_token="))).toBe(
      false,
    );
    expect(await authUserCount(email)).toBe(0);
  }, 120_000);
});
