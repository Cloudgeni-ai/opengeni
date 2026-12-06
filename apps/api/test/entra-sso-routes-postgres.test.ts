import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import type { ApiRouteDeps } from "@opengeni/core";
import { bootstrapWorkspace, createApiKey, createDb, type DbClient } from "@opengeni/db";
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

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("entra-sso-routes");
  if (!shared) throw new Error("PostgreSQL test database unavailable");
  client = createDb(shared.appUrl);
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "entra-sso-routes-test",
    accountExternalId: crypto.randomUUID(),
    accountName: "SSO routes",
    workspaceExternalSource: "entra-sso-routes-test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "SSO routes",
    subjectId: `user:entra-sso-routes:${crypto.randomUUID()}`,
  });
  ({ accountId } = access.workspaceGrants[0]!);
  token = `ogk_${crypto.randomUUID().replaceAll("-", "")}`;
  await createApiKey(client.db, {
    accountId,
    workspaceId: null,
    name: "SSO admin",
    prefix: token.slice(0, 14),
    keyHash: new Bun.CryptoHasher("sha256").update(token).digest("hex"),
    credentialKind: "organization",
    permissions: organizationApiKeyPermissionsForAccess("full"),
  });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

/** The SSO routes of a deployment with these settings; the organization has no plan row. */
function deployment(overrides: Partial<Settings> = {}) {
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
  const request = (method: string, path: string) =>
    app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(method === "GET" ? {} : { "content-type": "application/json" }),
      },
      ...(method === "GET" ? {} : { body: "{}" }),
    });
  const base = () => `/v1/organizations/${accountId}/sso/microsoft`;
  return {
    get: () => request("GET", base()),
    connect: () => request("POST", `${base()}/connect`),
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
