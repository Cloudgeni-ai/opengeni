import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  MANAGED_AUTH_SIGNUP_EMAIL_NOT_ALLOWED_CODE,
  MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY_CODE,
} from "@opengeni/contracts";
import type { ManagedEmailTransport } from "@opengeni/core";
import { createDb, type DbClient } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";

import { createApp } from "../src/app";
import { createManagedAuth } from "../src/auth/managed-auth";

// Sign-up by company domain and Microsoft-only sign-up, through the real
// sign-up endpoint. This file's database starts with no accounts.

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let clientAddress = 10;
const CODE = "0123456789abcdef01234567";
const OWNER = `owner-${crypto.randomUUID()}@example.test`;
const COLLEAGUE = `colleague-${crypto.randomUUID()}@example.test`;
const DOMAIN = "corp.example.test";

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("managed-auth-domain-signup");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("domain sign-up tests require PostgreSQL");
  }
  if (shared) client = createDb(shared.appUrl, { max: 8, rlsStrategy: "force" });
}, 900_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

const transport: ManagedEmailTransport = {
  sender: "auth@example.test",
  idempotency: { scope: "test:managed-auth-domain-signup", retentionSeconds: 86_400 },
  send: async () => ({ status: "sent" as const, providerMessageId: null }),
};

function requestHeaders(): Record<string, string> {
  clientAddress += 1;
  return {
    "content-type": "application/json",
    origin: "http://opengeni.test",
    "sec-fetch-site": "same-origin",
    "x-forwarded-for": `198.51.100.${clientAddress % 250}`,
  };
}

async function authUserCount(): Promise<number> {
  const [row] = await shared!.admin<{ count: number }[]>`
    select count(*)::int as count from auth_users`;
  return row!.count;
}

function appFor(signUpMicrosoftOnly: boolean) {
  const settings = testSettings({
    databaseUrl: shared!.appUrl,
    productAccessMode: "managed",
    publicBaseUrl: "http://opengeni.test",
    betterAuthSecret: "managed-auth-domain-signup-test-secret-at-least-32-bytes",
    managedAuthSessionSetMode: "legacy",
    managedAuthRequireEmailVerification: false,
    managedAuthMicrosoftClientId: "00000000-0000-0000-0000-000000000001",
    managedAuthMicrosoftClientSecret: "microsoft-secret",
    allowedUserEmails: [OWNER, COLLEAGUE],
    allowedUserEmailDomains: [DOMAIN],
    managedAuthSignUpMicrosoftOnly: signUpMicrosoftOnly,
    firstAccountSetupCode: CODE,
  });
  return createApp({
    settings,
    db: client!.db,
    managedAuth: createManagedAuth(settings, client!.db, transport)!,
    managedEmailTransport: transport,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
}

describe("company domain and Microsoft-only sign-up", () => {
  test("email sign-up is refused with the reason, except the first account's", async () => {
    if (!shared || !client) return;
    const microsoftOnly = appFor(true);
    const signUp = (app: ReturnType<typeof appFor>, email: string, setupCode?: string) =>
      app.request("/v1/auth/sign-up/email", {
        method: "POST",
        headers: requestHeaders(),
        body: JSON.stringify({
          name: "Human",
          email,
          password: "new-password-123",
          ...(setupCode === undefined ? {} : { setupCode }),
        }),
      });
    const refusalCode = async (response: Response) => {
      expect(response.status).toBe(403);
      return ((await response.json()) as { code?: string }).code;
    };

    const config = (await (await microsoftOnly.request("/v1/config/client")).json()) as {
      auth: Record<string, unknown>;
    };
    expect(config.auth.signUpMicrosoftOnly).toBe(true);
    expect(config.auth.setupCodeRequired).toBe(true);
    expect(config.auth.passkeySignUp).toBe(false);

    // The installer's first account: email and the setup code.
    expect((await signUp(microsoftOnly, OWNER, CODE)).status).toBeLessThan(300);
    expect(await authUserCount()).toBe(1);

    // Then only Microsoft creates accounts, listed or at the domain.
    expect(await refusalCode(await signUp(microsoftOnly, COLLEAGUE))).toBe(
      MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY_CODE,
    );
    expect(await refusalCode(await signUp(microsoftOnly, `a@${DOMAIN}`))).toBe(
      MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY_CODE,
    );
    // An address that isn't admitted at all names the address.
    expect(await refusalCode(await signUp(microsoftOnly, "x@elsewhere.test"))).toBe(
      MANAGED_AUTH_SIGNUP_EMAIL_NOT_ALLOWED_CODE,
    );

    // Without Microsoft-only, email sign-up at the domain still needs proof
    // of the address, which this install (no email) can't give, so the
    // person is told to use Microsoft.
    const domainOnly = appFor(false);
    expect(await refusalCode(await signUp(domainOnly, `b@${DOMAIN}`))).toBe(
      MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY_CODE,
    );
    expect(await refusalCode(await signUp(domainOnly, `c@team.${DOMAIN}`))).toBe(
      MANAGED_AUTH_SIGNUP_EMAIL_NOT_ALLOWED_CODE,
    );
    expect((await signUp(domainOnly, COLLEAGUE)).status).toBeLessThan(300);
    expect(await authUserCount()).toBe(2);
  }, 120_000);
});
