import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import type { ManagedEmailMessage, ManagedEmailTransport } from "@opengeni/core";
import { createDb, listSelfOrganizationMemberships, type DbClient } from "@opengeni/db";
import { createObservability, type Observability } from "@opengeni/observability";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";

import { createApp } from "../src/app";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";

// A self-hosted deployment's default organization (OPENGENI_DEFAULT_ORGANIZATION_ID,
// docs/deployment.md) through the real sign-up, verification, sign-in hooks and
// organization onboarding routes.
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let clientAddress = 10;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("default-organization-routes");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("default organization route tests require PostgreSQL");
  }
  if (shared) client = createDb(shared.appUrl, { max: 8, rlsStrategy: "force" });
}, 900_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

function runtimeSettings(overrides: Partial<Settings> = {}) {
  return testSettings({
    databaseUrl: shared!.appUrl,
    productAccessMode: "managed",
    publicBaseUrl: "http://opengeni.test",
    betterAuthSecret: "default-organization-routes-test-secret-32-bytes",
    managedAuthSessionSetMode: "legacy",
    ...overrides,
  });
}

type LogLine = { level: string; message: string; attributes: Record<string, unknown> };

function deployment(overrides: Partial<Settings> = {}) {
  const settings = runtimeSettings(overrides);
  const messages: ManagedEmailMessage[] = [];
  const transport: ManagedEmailTransport = {
    sender: "auth@example.test",
    idempotency: { scope: "test:default-organization-routes", retentionSeconds: 86_400 },
    send: async (message) => {
      messages.push(message);
      return { status: "sent" as const, providerMessageId: null };
    },
  };
  const logs: LogLine[] = [];
  const observability: Observability = createObservability(settings, { component: "api" });
  observability.info = (message, attributes = {}) =>
    void logs.push({ level: "info", message, attributes });
  observability.warn = (message, attributes = {}) =>
    void logs.push({ level: "warn", message, attributes });
  observability.error = () => undefined;
  const app = createApp({
    settings,
    db: client!.db,
    observability,
    managedEmailTransport: transport,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
  return { app, messages, logs };
}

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

/** Signs up with email and password and follows the verification link: a signed-in session. */
async function signUp(target: ReturnType<typeof deployment>, email: string): Promise<string> {
  const response = await target.app.request("/v1/auth/sign-up/email", {
    method: "POST",
    headers: requestHeaders(),
    body: JSON.stringify({ name: "Staff Person", email, password: "default-org-password-123" }),
  });
  await settleDeferredManagedAuthEmails();
  expect(response.status).toBeLessThan(300);
  const verification = target.messages.findLast(
    (message) => message.kind === "email_verification" && message.to === email,
  );
  const link = new URL(verification!.text.match(/https?:\/\/\S+/)![0]);
  const verified = await target.app.request(`${link.pathname}${link.search}`, {
    headers: requestHeaders(),
  });
  expect(verified.status).toBeLessThan(400);
  const session = cookiePairs(verified);
  expect(session).toContain("better-auth.session_token=");
  return session;
}

async function authUserId(email: string): Promise<string> {
  const [row] = await shared!.admin<
    { id: string }[]
  >`select id from auth_users where email = ${email}`;
  return row!.id;
}

async function onboarding(target: ReturnType<typeof deployment>, session: string) {
  const response = await target.app.request("/v1/auth/organization-onboarding", {
    headers: requestHeaders(session),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { state: string }).state;
}

async function setUpOwnOrganization(
  target: ReturnType<typeof deployment>,
  session: string,
  operationId: string = crypto.randomUUID(),
) {
  return await target.app.request("/v1/auth/organization-onboarding", {
    method: "POST",
    headers: requestHeaders(session),
    body: JSON.stringify({ organizationName: "Staff", operationId }),
  });
}

const placements = (logs: LogLine[], authUser: string) =>
  logs
    .filter((log) => log.attributes.managedAuthUserId === authUser)
    .map((log) => [
      log.message,
      log.attributes.placementVia,
      log.attributes.placementOrganizationId,
    ]);

describe("default organization through the routes", () => {
  test("a new person joins as a member and never sets up an organization; others onboard as usual", async () => {
    if (!shared || !client) return;
    const domain = `${crypto.randomUUID().slice(0, 8)}.example`;

    // Unset: the founder sets up the company organization through onboarding.
    const unset = deployment();
    const ownerEmail = `owner@${domain}`;
    const ownerSession = await signUp(unset, ownerEmail);
    expect(await onboarding(unset, ownerSession)).toBe("required");
    const operationId = crypto.randomUUID();
    const created = await setUpOwnOrganization(unset, ownerSession, operationId);
    expect(created.status).toBe(200);
    const { organizationId } = (await created.json()) as { organizationId: string };
    // A retried setup replays without logging a second join.
    expect((await setUpOwnOrganization(unset, ownerSession, operationId)).status).toBe(200);
    const owner = await authUserId(ownerEmail);
    expect(placements(unset.logs, owner)).toEqual([
      ["Managed account created", "onboarding", "none"],
      ["Managed account joined an organization", "self_created", organizationId],
    ]);

    // Set, with the company's domain.
    const company = deployment({
      defaultOrganizationId: organizationId,
      defaultOrganizationEmailDomains: [domain],
    });
    const staffEmail = `staff@${domain}`;
    const staffSession = await signUp(company, staffEmail);
    const staff = await authUserId(staffEmail);
    expect(await onboarding(company, staffSession)).toBe("complete");
    // A client that still shows setup gets "refresh", not a second organization.
    expect((await setUpOwnOrganization(company, staffSession)).status).toBe(409);
    expect(
      (await listSelfOrganizationMemberships(client.db, `user:${staff}`)).map((membership) => [
        membership.organizationId,
        membership.role,
        membership.status,
      ]),
    ).toEqual([[organizationId, "member", "active"]]);
    // The account was created unverified (email sign-up), then joined on its
    // verified sign-in: one creation line and one join line, ids only.
    expect(placements(company.logs, staff)).toEqual([
      ["Managed account created", "onboarding", "none"],
      ["Managed account joined an organization", "default_organization", organizationId],
    ]);
    expect(JSON.stringify(company.logs)).not.toContain(staffEmail);

    // Outside the domain list: ordinary onboarding, their own organization.
    const contractorEmail = `contractor@other-${domain}`;
    const contractorSession = await signUp(company, contractorEmail);
    expect(await onboarding(company, contractorSession)).toBe("required");
    expect((await setUpOwnOrganization(company, contractorSession)).status).toBe(200);
    const contractor = await authUserId(contractorEmail);
    expect(
      (await listSelfOrganizationMemberships(client.db, `user:${contractor}`)).map(
        (membership) => membership.organizationId,
      ),
    ).not.toContain(organizationId);
    expect(company.logs.filter((log) => log.level === "warn")).toEqual([]);
  });
});
