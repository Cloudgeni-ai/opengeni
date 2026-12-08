import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MANAGED_AUTH_SETUP_CODE_REQUIRED_CODE } from "@opengeni/contracts";
import type { ManagedEmailTransport } from "@opengeni/core";
import { createDb, managedAccountsExist, type DbClient } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";

import { createApp } from "../src/app";
import { createManagedAuth } from "../src/auth/managed-auth";

// A new install asks for its setup code on the first email sign-up, so nobody
// who learns the allowed address and the URL can take that account first.
// This file's database starts with no accounts.

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let clientAddress = 10;
const CODE = "0123456789abcdef01234567";
const OWNER = `owner-${crypto.randomUUID()}@example.test`;
const COLLEAGUE = `colleague-${crypto.randomUUID()}@example.test`;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("first-account-setup-code");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("first-account setup code tests require PostgreSQL");
  }
  if (shared) client = createDb(shared.appUrl, { max: 8, rlsStrategy: "force" });
}, 900_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

const transport: ManagedEmailTransport = {
  sender: "auth@example.test",
  idempotency: { scope: "test:first-account-setup-code", retentionSeconds: 86_400 },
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

describe("first-account setup code", () => {
  test("only the first email sign-up needs the code", async () => {
    if (!shared || !client) return;
    const settings = testSettings({
      databaseUrl: shared.appUrl,
      productAccessMode: "managed",
      publicBaseUrl: "http://opengeni.test",
      betterAuthSecret: "first-account-setup-code-test-secret-at-least-32-bytes",
      managedAuthSessionSetMode: "legacy",
      managedAuthRequireEmailVerification: false,
      allowedUserEmails: [OWNER, COLLEAGUE],
      firstAccountSetupCode: CODE,
    });
    const app = createApp({
      settings,
      db: client.db,
      managedAuth: createManagedAuth(settings, client.db, transport)!,
      managedEmailTransport: transport,
      bus: new MemoryEventBus(),
      workflowClient: {} as never,
    });
    const clientAuth = async () =>
      ((await (await app.request("/v1/config/client")).json()) as { auth: Record<string, unknown> })
        .auth;
    const signUp = (email: string, setupCode?: string) =>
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

    expect(await managedAccountsExist(client.db)).toBe(false);
    expect((await clientAuth()).setupCodeRequired).toBe(true);

    for (const code of [undefined, "", "wrong-code-wrong-code"]) {
      const refused = await signUp(OWNER, code);
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { code?: string }).code).toBe(
        MANAGED_AUTH_SETUP_CODE_REQUIRED_CODE,
      );
    }
    expect(await authUserCount()).toBe(0);

    const admitted = await signUp(OWNER, ` ${CODE} `);
    expect(admitted.status).toBeLessThan(300);
    expect(await authUserCount()).toBe(1);
    expect(await managedAccountsExist(client.db)).toBe(true);

    // Spent: no longer offered or needed; the allowlist still applies.
    expect((await clientAuth()).setupCodeRequired).toBeUndefined();
    const colleague = await signUp(COLLEAGUE);
    expect(colleague.status).toBeLessThan(300);
    const unlisted = await signUp(`unlisted-${crypto.randomUUID()}@example.test`, CODE);
    expect(unlisted.status).toBe(403);
    expect(await authUserCount()).toBe(2);
  }, 120_000);
});
