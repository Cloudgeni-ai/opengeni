import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  bootstrapWorkspace,
  createApiKey,
  createDb,
  ensureCanonicalHumanIdentityForAuthUser,
  saveEntraSsoConnection,
  synchronizeCanonicalHumanLoginBindings,
  updateEntraSsoConnection,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { organizationApiKeyPermissionsForAccess } from "../src/routes/api-keys";
import { registerEntraSsoRoutes } from "../src/routes/entra-sso";

// Who may connect Entra ID SSO and which Microsoft tenant a deployment accepts
// (docs/entra-sso.md), through the real routes against migrated PostgreSQL.
setDefaultTimeout(60_000);

const signInTenant = "017dcee4-abab-4d45-9546-a26f65d15431";
const otherTenant = "9d2f4b8e-1c3a-4f6b-8e7d-2a5c9b1e0f43";
const publicBaseUrl = "https://app.example.test";

let shared: SharedTestDatabase | null;
let client: DbClient;
let accountId: string;
let token: string;

/** An organization with no plan row, and a full-access organization API key for it. */
async function organization(): Promise<{ accountId: string; token: string }> {
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "entra-sso-routes-test",
    accountExternalId: crypto.randomUUID(),
    accountName: "SSO routes",
    workspaceExternalSource: "entra-sso-routes-test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "SSO routes",
    subjectId: `user:entra-sso-routes:${crypto.randomUUID()}`,
  });
  const created = {
    accountId: access.workspaceGrants[0]!.accountId,
    token: `ogk_${crypto.randomUUID().replaceAll("-", "")}`,
  };
  await createApiKey(client.db, {
    accountId: created.accountId,
    workspaceId: null,
    name: "SSO admin",
    prefix: created.token.slice(0, 14),
    keyHash: new Bun.CryptoHasher("sha256").update(created.token).digest("hex"),
    credentialKind: "organization",
    permissions: organizationApiKeyPermissionsForAccess("full"),
  });
  return created;
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("entra-sso-routes");
  if (!shared) throw new Error("PostgreSQL test database unavailable");
  client = createDb(shared.appUrl);
  ({ accountId, token } = await organization());
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

/** The SSO routes of a deployment with these settings; the organization has no plan row. */
function deployment(
  overrides: Partial<Settings> = {},
  as: { accountId: string; token: string } = { accountId, token },
) {
  const app = new Hono();
  registerEntraSsoRoutes(app, {
    db: client.db,
    settings: testSettings({
      productAccessMode: "managed",
      delegationSecret: "entra-sso-routes-delegation-secret",
      betterAuthSecret: "entra-sso-routes-better-auth-secret",
      publicBaseUrl,
      managedAuthMicrosoftClientId: "microsoft-client",
      managedAuthMicrosoftClientSecret: "microsoft-secret",
      ...overrides,
    }),
  } as ApiRouteDeps);
  const request = (method: string, path: string, body: unknown = {}) =>
    app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${as.token}`,
        ...(method === "GET" ? {} : { "content-type": "application/json" }),
      },
      ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
    });
  const base = () => `/v1/organizations/${as.accountId}/sso/microsoft`;
  return {
    get: () => request("GET", base()),
    connect: () => request("POST", `${base()}/connect`),
    update: (change: Record<string, unknown>) => request("PATCH", base(), change),
    disconnect: () => request("DELETE", base()),
    /** Microsoft returning the admin to the callback with `query`. */
    callback: (query: string) => request("GET", `/v1/sso/microsoft/callback?${query}`),
    /** Microsoft returning the admin to the callback after consent in `tenant`. */
    consented: async (tenant: string) => {
      const started = (await (await request("POST", `${base()}/connect`)).json()) as {
        url: string;
      };
      const state = new URL(started.url).searchParams.get("state")!;
      return request(
        "GET",
        `/v1/sso/microsoft/callback?admin_consent=True&tenant=${tenant}&state=${encodeURIComponent(state)}`,
      );
    },
  };
}

describe("Entra SSO availability and sign-in tenant (PostgreSQL)", () => {
  test("by default only an organization on the enterprise plan may connect", async () => {
    const routes = deployment();
    expect(await (await routes.get()).json()).toEqual({ available: false, connection: null });
    const refused = await routes.connect();
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("Enterprise plan");
  });

  test("a deployment that offers SSO to every organization needs no plan row", async () => {
    const routes = deployment({ entraSsoAvailability: "all_organizations" });
    expect(await (await routes.get()).json()).toEqual({ available: true, connection: null });
    const started = await routes.connect();
    expect(started.status).toBe(200);
    const url = new URL(((await started.json()) as { url: string }).url);
    expect(url.origin).toBe("https://login.microsoftonline.com");
    expect(url.pathname).toBe("/organizations/v2.0/adminconsent");
    expect(url.searchParams.get("client_id")).toBe("microsoft-client");
    expect(url.searchParams.get("redirect_uri")).toBe(`${publicBaseUrl}/v1/sso/microsoft/callback`);

    // Any work or school tenant may connect; the next step signs in to exactly it.
    const next = await routes.consented(otherTenant);
    expect(next.status).toBe(303);
    expect(new URL(next.headers.get("location")!).pathname).toBe(
      `/${otherTenant}/oauth2/v2.0/authorize`,
    );
  });

  test("offering SSO to every organization still needs the Microsoft sign-in app", async () => {
    const routes = deployment({
      entraSsoAvailability: "all_organizations",
      managedAuthMicrosoftClientId: undefined,
      managedAuthMicrosoftClientSecret: undefined,
    });
    expect(await (await routes.get()).json()).toEqual({ available: false, connection: null });
    expect((await routes.connect()).status).toBe(404);
  });

  test("a deployment restricted to one Microsoft tenant connects only that tenant", async () => {
    const routes = deployment({
      entraSsoAvailability: "all_organizations",
      managedAuthMicrosoftTenantId: signInTenant,
    });
    const url = new URL(((await (await routes.connect()).json()) as { url: string }).url);
    expect(url.pathname).toBe(`/${signInTenant}/v2.0/adminconsent`);

    const refused = await routes.consented(otherTenant);
    expect(refused.status).toBe(303);
    const back = new URL(refused.headers.get("location")!);
    expect(back.origin).toBe(publicBaseUrl);
    expect(back.searchParams.get("entra_sso")).toBe("tenant_not_allowed");

    const accepted = await routes.consented(signInTenant);
    expect(accepted.status).toBe(303);
    const authorize = new URL(accepted.headers.get("location")!);
    expect(authorize.origin).toBe("https://login.microsoftonline.com");
    expect(authorize.pathname).toBe(`/${signInTenant}/oauth2/v2.0/authorize`);
  });

  test("the tenant restriction alone does not offer SSO", async () => {
    const routes = deployment({ managedAuthMicrosoftTenantId: signInTenant });
    expect(await (await routes.get()).json()).toEqual({ available: false, connection: null });
    expect((await routes.connect()).status).toBe(403);
  });
});

describe("An existing connection to a tenant the deployment no longer accepts (PostgreSQL)", () => {
  /** An organization connected to a tenant other than `signInTenant`, with SSO on for one domain. */
  async function connectedToOtherTenant() {
    const org = await organization();
    const covered = `${crypto.randomUUID().slice(0, 8)}.example`;
    const added = `${crypto.randomUUID().slice(0, 8)}.example`;
    await saveEntraSsoConnection(client.db, {
      accountId: org.accountId,
      tenantId: crypto.randomUUID(),
      tenantName: null,
      verifiedDomains: [covered, added],
      connectedBySubjectId: "user:entra-sso-routes-connector",
      connectedByLabel: null,
    });
    await updateEntraSsoConnection(client.db, org.accountId, {
      expectedRevision: 1,
      domains: [covered],
      enabled: true,
    });
    return { org, covered, added };
  }

  /** A person at `domain` signed in with a password, which Require SSO would end. */
  async function signedInPerson(domain: string) {
    const userId = crypto.randomUUID();
    await shared!.admin`insert into auth_users (id, name, email, email_verified)
      values (${userId}, 'Covered person', ${`person@${domain}`}, true)`;
    await shared!.admin`insert into auth_identities (id, user_id, provider_id, account_id)
      values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})`;
    await ensureCanonicalHumanIdentityForAuthUser(client.db, userId);
    const identity = await synchronizeCanonicalHumanLoginBindings(client.db, userId);
    await shared!.admin`insert into auth_sessions (
        id, user_id, token, expires_at, identity_id, identity_revision, auth_revision
      ) values (
        ${crypto.randomUUID()}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
        ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
      )`;
    return async () =>
      Number(
        (
          await shared!
            .admin`select count(*)::int as count from auth_sessions where user_id = ${userId}`
        )[0]!.count,
      );
  }

  test("turning SSO on or widening it is refused, turning it off and disconnecting are not", async () => {
    const { org, covered, added } = await connectedToOtherTenant();
    const sessions = await signedInPerson(covered);
    const routes = deployment(
      { entraSsoAvailability: "all_organizations", managedAuthMicrosoftTenantId: signInTenant },
      org,
    );
    const connection = async () =>
      ((await (await routes.get()).json()) as { connection: Record<string, unknown> }).connection;
    const before = await connection();
    expect(before).toMatchObject({ enabled: true, requireSso: false, domains: [covered] });

    for (const change of [
      { requireSso: true },
      { domains: [covered, added] },
      { enabled: true, requireSso: true },
    ]) {
      const refused = await routes.update({ expectedRevision: before.revision, ...change });
      expect(refused.status).toBe(422);
      expect(await refused.text()).toContain("only accepts Microsoft sign-in from another tenant");
    }
    // Nothing changed: no Require SSO, no new domain, the password session kept.
    expect(await connection()).toEqual(before);
    expect(await sessions()).toBe(1);

    // Narrowing and turning SSO off stay available, but not turning it back on.
    const narrowed = await routes.update({ expectedRevision: before.revision, domains: [] });
    expect(narrowed.status).toBe(200);
    let revision = (await connection()).revision as number;
    const off = await routes.update({ expectedRevision: revision, enabled: false });
    expect(off.status).toBe(200);
    revision = (await connection()).revision as number;
    const on = await routes.update({ expectedRevision: revision, enabled: true });
    expect(on.status).toBe(422);
    expect(await connection()).toMatchObject({ enabled: false, requireSso: false, revision });
    expect((await routes.disconnect()).status).toBe(204);
    expect(await (await routes.get()).json()).toEqual({ available: true, connection: null });
    expect(await sessions()).toBe(1);
  });

  test("the same connection may still be widened while the deployment accepts its tenant", async () => {
    const { org, covered, added } = await connectedToOtherTenant();
    const routes = deployment({ entraSsoAvailability: "all_organizations" }, org);
    const before = ((await (await routes.get()).json()) as { connection: { revision: number } })
      .connection;
    const widened = await routes.update({
      expectedRevision: before.revision,
      domains: [covered, added],
    });
    expect(widened.status).toBe(200);
  });

  test("a restriction set between consent and verification refuses the verification", async () => {
    // Consent while the deployment accepted any tenant.
    const open = deployment({ entraSsoAvailability: "all_organizations" });
    const consented = await open.consented(otherTenant);
    const verifyState = new URL(consented.headers.get("location")!).searchParams.get("state")!;

    // The operator restricts sign-in before Microsoft sends the admin back.
    const restricted = deployment({
      entraSsoAvailability: "all_organizations",
      managedAuthMicrosoftTenantId: signInTenant,
    });
    const back = await restricted.callback(
      `code=authorization-code&state=${encodeURIComponent(verifyState)}`,
    );
    expect(back.status).toBe(303);
    const location = new URL(back.headers.get("location")!);
    expect(location.origin).toBe(publicBaseUrl);
    expect(location.searchParams.get("entra_sso")).toBe("tenant_not_allowed");
    expect(await (await restricted.get()).json()).toMatchObject({ connection: null });
  });
});

describe("A deployment that stops offering SSO to every organization (PostgreSQL)", () => {
  test("a connected organization without a plan can still remove domains and turn SSO off", async () => {
    // Connected and turned on while every organization was offered SSO.
    const org = await organization();
    const covered = `${crypto.randomUUID().slice(0, 8)}.example`;
    const kept = `${crypto.randomUUID().slice(0, 8)}.example`;
    const added = `${crypto.randomUUID().slice(0, 8)}.example`;
    await saveEntraSsoConnection(client.db, {
      accountId: org.accountId,
      tenantId: crypto.randomUUID(),
      tenantName: null,
      verifiedDomains: [covered, kept, added],
      connectedBySubjectId: "user:entra-sso-routes-connector",
      connectedByLabel: null,
    });
    const open = deployment({ entraSsoAvailability: "all_organizations" }, org);
    const revisionOf = async (routes: ReturnType<typeof deployment>) =>
      ((await (await routes.get()).json()) as { connection: { revision: number } }).connection
        .revision;
    expect(
      (
        await open.update({
          expectedRevision: await revisionOf(open),
          domains: [covered, kept],
          enabled: true,
        })
      ).status,
    ).toBe(200);

    // The operator goes back to the plan gate; this organization has no plan row.
    const gated = deployment({}, org);
    const widened = await gated.update({
      expectedRevision: await revisionOf(gated),
      domains: [covered, kept, added],
    });
    expect(widened.status).toBe(403);
    expect(await widened.text()).toContain("Enterprise plan");

    const narrowed = await gated.update({
      expectedRevision: await revisionOf(gated),
      domains: [kept],
    });
    expect(narrowed.status).toBe(200);
    // Saving the same list again is not a widening either.
    const unchanged = await gated.update({
      expectedRevision: await revisionOf(gated),
      domains: [kept.toUpperCase()],
    });
    expect(unchanged.status).toBe(200);
    expect(
      (await gated.update({ expectedRevision: await revisionOf(gated), domains: [] })).status,
    ).toBe(200);
    expect(
      (await gated.update({ expectedRevision: await revisionOf(gated), enabled: false })).status,
    ).toBe(200);
    const on = await gated.update({ expectedRevision: await revisionOf(gated), enabled: true });
    expect(on.status).toBe(403);
    expect(await (await gated.get()).json()).toMatchObject({
      connection: { domains: [], enabled: false },
    });
  });

  test("connecting started while SSO was offered does not finish after it stops", async () => {
    const org = await organization();
    const open = deployment({ entraSsoAvailability: "all_organizations" }, org);
    const started = (await (await open.connect()).json()) as { url: string };
    const consentState = new URL(started.url).searchParams.get("state")!;
    const consented = await open.consented(otherTenant);
    const verifyState = new URL(consented.headers.get("location")!).searchParams.get("state")!;

    // The operator goes back to the plan gate before Microsoft sends the admin back.
    const gated = deployment({}, org);
    for (const query of [
      `admin_consent=True&tenant=${otherTenant}&state=${encodeURIComponent(consentState)}`,
      `code=authorization-code&state=${encodeURIComponent(verifyState)}`,
    ]) {
      const back = await gated.callback(query);
      expect(back.status).toBe(303);
      const location = new URL(back.headers.get("location")!);
      expect(location.origin).toBe(publicBaseUrl);
      expect(location.searchParams.get("entra_sso")).toBe("sso_not_offered");
    }
    expect(await (await gated.get()).json()).toEqual({ available: false, connection: null });
  });
});
