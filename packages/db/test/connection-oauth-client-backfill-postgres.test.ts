import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { Settings } from "@opengeni/config";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import postgres from "postgres";

import {
  bootstrapWorkspace,
  createConnection,
  createDb,
  decryptEnvironmentValue,
  encryptEnvironmentValue,
  loadConnectionCredentialForBroker,
  refreshOAuthConnectionCredential,
  type ConnectionOAuthClient,
  type DbClient,
} from "../src";
import {
  backfillConnectionOAuthClients,
  planConnectionOAuthClient,
} from "../src/connection-oauth-client-backfill";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

// Replaying the full migration ledger is slow and grows with every migration.
setDefaultTimeout(180_000);

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

const rawKey = randomBytes(32);
const settings = {
  ...testSettings({ environmentsEncryptionKey: rawKey.toString("base64") }),
  microsoftDynamicsClientId: "dynamics-client-id",
  microsoftDynamicsClientSecret: "dynamics-secret-current",
  slackClientId: "slack-client-id",
  slackClientSecret: "slack-secret-rotated",
  integrationsOauthClientsJson: JSON.stringify({
    "https://auth.configured.example": {
      clientId: "configured-client-id",
      clientSecret: "configured-secret",
      tokenEndpointAuthMethod: "client_secret_basic",
    },
  }),
} as Settings;
const key = new Uint8Array(rawKey);

const MICROSOFT_TOKEN_ENDPOINT = "https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token";
const SLACK_TOKEN_ENDPOINT = "https://slack.com/api/oauth.v2.user.access";
const CONFIGURED_TOKEN_ENDPOINT = "https://auth.configured.example/token";
const FOREIGN_TOKEN_ENDPOINT = "https://auth.other-server.example/token";

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let ownerSql: postgres.Sql | null = null;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("connection-oauth-client-backfill");
  if (!owned) {
    if (requireRealDatabase) throw new Error("backfill PostgreSQL fixture is unavailable");
    return;
  }
  // The NOSUPERUSER NOBYPASSRLS owner, exactly like production: the backfill
  // must read and write FORCE-RLS connections without any tenant context.
  await migrate(owned.ownerUrl);
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword, rlsStrategy: "force" });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 4, rlsStrategy: "force" });
  ownerSql = postgres(owned.ownerUrl, { max: 1, onnotice: () => undefined });
}, 900_000);

afterAll(async () => {
  await Promise.allSettled([client?.close(), ownerSql?.end()]);
  await owned?.release();
}, 180_000);

type Snapshot = {
  id: string;
  version: number;
  oauth_client: ConnectionOAuthClient | null;
  credential: Record<string, unknown>;
};

async function snapshot(): Promise<Map<string, Snapshot>> {
  const rows = await owned!.admin<
    {
      id: string;
      version: number;
      oauth_client: ConnectionOAuthClient | null;
      credential_encrypted: string;
    }[]
  >`select id::text, version, oauth_client, credential_encrypted from connections
    where kind = 'oauth2' order by id`;
  return new Map(
    rows.map((row) => [
      row.id,
      {
        id: row.id,
        version: row.version,
        oauth_client: row.oauth_client,
        credential: JSON.parse(decryptEnvironmentValue(key, row.credential_encrypted)),
      },
    ]),
  );
}

describe("connection OAuth client backfill (real PostgreSQL)", () => {
  test("binds legacy connections, drops copied configured secrets, and is idempotent", async () => {
    if (!owned || !client || !ownerSql) return;
    const tenant = crypto.randomUUID();
    const grant = (
      await bootstrapWorkspace(client.db, {
        accountExternalSource: "oauth-client-backfill",
        accountExternalId: tenant,
        accountName: "Backfill tenant",
        workspaceExternalSource: "oauth-client-backfill",
        workspaceExternalId: tenant,
        workspaceName: "Backfill workspace",
        subjectId: "user:backfill-owner",
      })
    ).workspaceGrants[0]!;
    const connect = async (
      providerDomain: string,
      credential: Record<string, unknown>,
      extra: { oauthClient?: ConnectionOAuthClient; kind?: "oauth2" | "api_key" } = {},
    ) =>
      (
        await createConnection(client!.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          subjectId: null,
          providerDomain,
          kind: extra.kind ?? "oauth2",
          credentialEncrypted: encryptEnvironmentValue(
            key,
            JSON.stringify({ access_token: "access", refresh_token: "refresh", ...credential }),
          ),
          grantedScopes: [],
          metadata: {},
          ...(extra.oauthClient ? { oauthClient: extra.oauthClient } : {}),
          createdBySubjectId: "user:backfill-owner",
        })
      ).id;

    // Saved by the deployment's own connect flows before bindings existed,
    // each with a copy of the configured secret (Slack's since rotated).
    const dynamics = await connect("dynamics.example", {
      token_endpoint: MICROSOFT_TOKEN_ENDPOINT,
      client_id: "dynamics-client-id",
      client_secret: "dynamics-secret-current",
      token_endpoint_auth_method: "client_secret_post",
    });
    const slack = await connect("slack.com", {
      token_endpoint: SLACK_TOKEN_ENDPOINT,
      client_id: "slack-client-id",
      client_secret: "slack-secret-before-rotation",
      token_endpoint_auth_method: "client_secret_post",
    });
    const configured = await connect("configured.example", {
      token_endpoint: CONFIGURED_TOKEN_ENDPOINT,
      client_id: "configured-client-id",
      client_secret: "configured-secret",
      token_endpoint_auth_method: "client_secret_basic",
    });
    // Its own clients: one an authorization server registered under a
    // configured client's ID, and one with its own registered secret.
    const claimed = await connect("claimed.example", {
      token_endpoint: FOREIGN_TOKEN_ENDPOINT,
      client_id: "dynamics-client-id",
      token_endpoint_auth_method: "client_secret_post",
    });
    const ownClient = await connect("own-client.example", {
      token_endpoint: FOREIGN_TOKEN_ENDPOINT,
      client_id: "registered-client",
      client_secret: "registered-secret",
      token_endpoint_auth_method: "client_secret_basic",
    });
    // Already bound, but a previous release's refresh wrote a copy back.
    const bound = await connect(
      "bound.example",
      {
        token_endpoint: MICROSOFT_TOKEN_ENDPOINT,
        client_id: "dynamics-client-id",
        client_secret: "dynamics-secret-current",
      },
      {
        oauthClient: {
          source: "operator",
          key: "microsoft-dynamics",
          clientId: "dynamics-client-id",
          tokenEndpoint: MICROSOFT_TOKEN_ENDPOINT,
        },
      },
    );
    await connect(
      "api-key.example",
      { client_secret: "dynamics-secret-current" },
      { kind: "api_key" },
    );

    const before = await snapshot();
    expect(before.size).toBe(6);
    expect([...before.values()].filter((row) => row.oauth_client === null)).toHaveLength(5);

    // Counts only: nothing changes.
    const dryRun = await backfillConnectionOAuthClients(ownerSql, settings, { apply: false });
    expect(dryRun).toMatchObject({
      apply: false,
      scanned: 6,
      alreadyBound: 1,
      boundToConfiguredClient: {
        "microsoft-dynamics": 1,
        slack: 1,
        "integrations:https://auth.configured.example": 1,
      },
      boundToOwnClient: 2,
      secretCopiesDropped: 4,
      unprovenConfiguredClientIds: [claimed],
      unreadable: [],
      raced: 0,
    });
    expect(await snapshot()).toEqual(before);

    // One-row batches: every batch is its own short transaction.
    const applied = await backfillConnectionOAuthClients(ownerSql, settings, {
      apply: true,
      batchSize: 1,
    });
    expect({ ...applied, apply: false }).toEqual(dryRun);

    const after = await snapshot();
    expect([...after.values()].filter((row) => row.oauth_client === null)).toHaveLength(0);
    expect(after.get(dynamics)!.oauth_client).toEqual({
      source: "operator",
      key: "microsoft-dynamics",
      clientId: "dynamics-client-id",
      tokenEndpoint: MICROSOFT_TOKEN_ENDPOINT,
    });
    expect(after.get(slack)!.oauth_client).toMatchObject({ source: "operator", key: "slack" });
    expect(after.get(configured)!.oauth_client).toMatchObject({
      source: "operator",
      key: "integrations:https://auth.configured.example",
    });
    expect(after.get(claimed)!.oauth_client).toEqual({
      source: "connection",
      clientId: "dynamics-client-id",
      tokenEndpoint: FOREIGN_TOKEN_ENDPOINT,
    });
    expect(after.get(ownClient)!.oauth_client).toEqual({
      source: "connection",
      clientId: "registered-client",
      tokenEndpoint: FOREIGN_TOKEN_ENDPOINT,
    });
    expect(after.get(bound)!.oauth_client).toEqual(before.get(bound)!.oauth_client);
    for (const id of [dynamics, slack, configured, bound]) {
      expect(after.get(id)!.credential).not.toHaveProperty("client_secret");
      expect(after.get(id)!.credential).toMatchObject({ refresh_token: "refresh" });
      // A credential change advances the version, like a refresh.
      expect(after.get(id)!.version).toBe(before.get(id)!.version + 1);
    }
    expect(after.get(ownClient)!.credential).toMatchObject({ client_secret: "registered-secret" });
    expect(after.get(ownClient)!.version).toBe(before.get(ownClient)!.version);
    expect(after.get(claimed)!.version).toBe(before.get(claimed)!.version);

    // The table keeps forcing row-level security on its owner.
    const [table] = await owned.admin<{ relforcerowsecurity: boolean }[]>`
      select relforcerowsecurity from pg_class where oid = 'connections'::regclass`;
    expect(table!.relforcerowsecurity).toBe(true);

    // The broker reads the binding.
    const loaded = await loadConnectionCredentialForBroker(client.db, settings, {
      workspaceId: grant.workspaceId!,
      connectionId: slack,
      providerDomain: "slack.com",
    });
    expect(loaded?.oauthClient).toMatchObject({ source: "operator", key: "slack" });

    // A rerun changes nothing.
    const rerun = await backfillConnectionOAuthClients(ownerSql, settings, { apply: true });
    expect(rerun).toMatchObject({
      scanned: 6,
      alreadyBound: 6,
      boundToConfiguredClient: {},
      boundToOwnClient: 0,
      secretCopiesDropped: 0,
      unprovenConfiguredClientIds: [claimed],
      raced: 0,
    });
    expect(await snapshot()).toEqual(after);
  });
});

describe("a credential an earlier release replaced under a binding (real PostgreSQL)", () => {
  test("without the backfill, legacy connections still refresh with the configured client's current secret", async () => {
    if (!owned || !client) return;
    const tenant = crypto.randomUUID();
    const grant = (
      await bootstrapWorkspace(client.db, {
        accountExternalSource: "oauth-client-no-backfill",
        accountExternalId: tenant,
        accountName: "No backfill tenant",
        workspaceExternalSource: "oauth-client-no-backfill",
        workspaceExternalId: tenant,
        workspaceName: "No backfill workspace",
        subjectId: "user:no-backfill-owner",
      })
    ).workspaceGrants[0]!;
    // Saved before bindings existed, each with the copy of the configured
    // secret that release wrote, and never backfilled: one client proven by
    // its provider's fixed endpoint, one only by that copy.
    const legacy = async (providerDomain: string, credential: Record<string, unknown>) =>
      (
        await createConnection(client!.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          subjectId: null,
          providerDomain,
          kind: "oauth2",
          credentialEncrypted: encryptEnvironmentValue(
            key,
            JSON.stringify({ access_token: "access", refresh_token: "refresh", ...credential }),
          ),
          grantedScopes: [],
          metadata: {},
          createdBySubjectId: "user:no-backfill-owner",
        })
      ).id;
    const cases = [
      {
        providerDomain: "dynamics.example",
        connectionId: await legacy("dynamics.example", {
          token_endpoint: MICROSOFT_TOKEN_ENDPOINT,
          client_id: "dynamics-client-id",
          client_secret: "dynamics-secret-current",
          token_endpoint_auth_method: "client_secret_post",
        }),
        tokenEndpoint: MICROSOFT_TOKEN_ENDPOINT,
        basic: null,
        postedSecret: "dynamics-secret-current",
      },
      {
        providerDomain: "configured.example",
        connectionId: await legacy("configured.example", {
          token_endpoint: CONFIGURED_TOKEN_ENDPOINT,
          client_id: "configured-client-id",
          client_secret: "configured-secret",
          token_endpoint_auth_method: "client_secret_basic",
        }),
        tokenEndpoint: CONFIGURED_TOKEN_ENDPOINT,
        basic: `Basic ${Buffer.from("configured-client-id:configured-secret").toString("base64")}`,
        postedSecret: null,
      },
    ];
    for (const expected of cases) {
      const [row] = await owned.admin<{ oauth_client: unknown }[]>`
        select oauth_client from connections where id = ${expected.connectionId}`;
      expect(row!.oauth_client).toBeNull();
      const loaded = await loadConnectionCredentialForBroker(client.db, settings, {
        workspaceId: grant.workspaceId!,
        connectionId: expected.connectionId,
        providerDomain: expected.providerDomain,
      });
      const requests: { url: string; authorization: string | null; body: URLSearchParams }[] = [];
      const refreshed = await refreshOAuthConnectionCredential(
        loaded!,
        { providerDomain: expected.providerDomain, kind: "oauth2", subjectScope: "workspace" },
        settings,
        {
          dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
          fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
            requests.push({
              url: String(url),
              authorization: new Headers(init?.headers).get("authorization"),
              body: new URLSearchParams(String(init?.body)),
            });
            return Response.json({ access_token: "fresh", expires_in: 3600 });
          }) as unknown as typeof fetch,
        },
      );
      expect(refreshed.credential).toMatchObject({ access_token: "fresh" });
      expect(requests).toHaveLength(1);
      expect(requests[0]!.url).toBe(expected.tokenEndpoint);
      expect(requests[0]!.authorization).toBe(expected.basic);
      expect(requests[0]!.body.get("client_secret")).toBe(expected.postedSecret);
    }
  });

  test("refreshes as the replacement's own client and the backfill rebinds it", async () => {
    if (!owned || !client || !ownerSql) return;
    const tenant = crypto.randomUUID();
    const grant = (
      await bootstrapWorkspace(client.db, {
        accountExternalSource: "oauth-client-rebind",
        accountExternalId: tenant,
        accountName: "Rebind tenant",
        workspaceExternalSource: "oauth-client-rebind",
        workspaceExternalId: tenant,
        workspaceName: "Rebind workspace",
        subjectId: "user:rebind-owner",
      })
    ).workspaceGrants[0]!;
    // Saved by this release's connect flow: bound to the configured client.
    const created = await createConnection(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      subjectId: null,
      providerDomain: "slack.com",
      kind: "oauth2",
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({
          access_token: "access",
          refresh_token: "refresh",
          token_endpoint: SLACK_TOKEN_ENDPOINT,
          client_id: "slack-client-id",
        }),
      ),
      grantedScopes: [],
      metadata: {},
      oauthClient: {
        source: "operator",
        key: "slack",
        clientId: "slack-client-id",
        tokenEndpoint: SLACK_TOKEN_ENDPOINT,
      },
      createdBySubjectId: "user:rebind-owner",
    });
    // An earlier release replaces the credential and knows nothing of the binding.
    await owned.admin`
      update connections
      set credential_encrypted = ${encryptEnvironmentValue(
        key,
        JSON.stringify({
          access_token: "replaced-access",
          refresh_token: "replaced-refresh",
          token_endpoint: FOREIGN_TOKEN_ENDPOINT,
          client_id: "replacement-client",
          client_secret: "replacement-secret",
          token_endpoint_auth_method: "client_secret_post",
        }),
      )}, version = version + 1, expires_at = now() - interval '1 minute'
      where id = ${created.id}`;

    const loaded = await loadConnectionCredentialForBroker(client.db, settings, {
      workspaceId: grant.workspaceId!,
      connectionId: created.id,
      providerDomain: "slack.com",
    });
    expect(loaded?.oauthClient).toMatchObject({ source: "operator", key: "slack" });
    const requests: { url: string; body: URLSearchParams }[] = [];
    const refreshed = await refreshOAuthConnectionCredential(
      loaded!,
      { providerDomain: "slack.com", kind: "oauth2", subjectScope: "workspace" },
      settings,
      {
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          requests.push({ url: String(url), body: new URLSearchParams(String(init?.body)) });
          return Response.json({ access_token: "fresh", expires_in: 3600 });
        }) as unknown as typeof fetch,
      },
    );
    expect(refreshed.credential).toMatchObject({ access_token: "fresh" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(FOREIGN_TOKEN_ENDPOINT);
    expect(requests[0]!.body.get("client_id")).toBe("replacement-client");
    expect(requests[0]!.body.get("client_secret")).toBe("replacement-secret");

    await backfillConnectionOAuthClients(ownerSql, settings, { apply: true });
    const [row] = await owned.admin<{ oauth_client: unknown }[]>`
      select oauth_client from connections where id = ${created.id}`;
    expect(row!.oauth_client).toEqual({
      source: "connection",
      clientId: "replacement-client",
      tokenEndpoint: FOREIGN_TOKEN_ENDPOINT,
    });
  });

  test("a configured client's credential written over an own-client binding refreshes with the current secret and is rebound", async () => {
    if (!owned || !client || !ownerSql) return;
    const tenant = crypto.randomUUID();
    const grant = (
      await bootstrapWorkspace(client.db, {
        accountExternalSource: "oauth-client-rebind-own",
        accountExternalId: tenant,
        accountName: "Rebind own tenant",
        workspaceExternalSource: "oauth-client-rebind-own",
        workspaceExternalId: tenant,
        workspaceName: "Rebind own workspace",
        subjectId: "user:rebind-own-owner",
      })
    ).workspaceGrants[0]!;
    // Saved by this release's generic route: bound to its own client.
    const created = await createConnection(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      subjectId: null,
      providerDomain: "slack.com",
      kind: "oauth2",
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({
          access_token: "access",
          refresh_token: "refresh",
          token_endpoint: FOREIGN_TOKEN_ENDPOINT,
          client_id: "own-client",
        }),
      ),
      grantedScopes: [],
      metadata: {},
      oauthClient: {
        source: "connection",
        clientId: "own-client",
        tokenEndpoint: FOREIGN_TOKEN_ENDPOINT,
      },
      createdBySubjectId: "user:rebind-own-owner",
    });
    // An earlier release's reconnect writes the configured client's credential,
    // with its secret copy, and knows nothing of the binding.
    await owned.admin`
      update connections
      set credential_encrypted = ${encryptEnvironmentValue(
        key,
        JSON.stringify({
          access_token: "replaced-access",
          refresh_token: "replaced-refresh",
          token_endpoint: SLACK_TOKEN_ENDPOINT,
          client_id: "slack-client-id",
          client_secret: "slack-secret-before-rotation",
          token_endpoint_auth_method: "client_secret_post",
        }),
      )}, version = version + 1, expires_at = now() - interval '1 minute'
      where id = ${created.id}`;

    const loaded = await loadConnectionCredentialForBroker(client.db, settings, {
      workspaceId: grant.workspaceId!,
      connectionId: created.id,
      providerDomain: "slack.com",
    });
    const requests: { url: string; body: URLSearchParams }[] = [];
    const refreshed = await refreshOAuthConnectionCredential(
      loaded!,
      { providerDomain: "slack.com", kind: "oauth2", subjectScope: "workspace" },
      settings,
      {
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          requests.push({ url: String(url), body: new URLSearchParams(String(init?.body)) });
          return Response.json({ access_token: "fresh", expires_in: 3600 });
        }) as unknown as typeof fetch,
      },
    );
    expect(refreshed.credential).toMatchObject({ access_token: "fresh" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(SLACK_TOKEN_ENDPOINT);
    expect(requests[0]!.body.get("client_id")).toBe("slack-client-id");
    expect(requests[0]!.body.get("client_secret")).toBe("slack-secret-rotated");

    await backfillConnectionOAuthClients(ownerSql, settings, { apply: true });
    const [row] = await owned.admin<{ oauth_client: unknown; credential_encrypted: string }[]>`
      select oauth_client, credential_encrypted from connections where id = ${created.id}`;
    expect(row!.oauth_client).toEqual({
      source: "operator",
      key: "slack",
      clientId: "slack-client-id",
      tokenEndpoint: SLACK_TOKEN_ENDPOINT,
    });
    expect(JSON.parse(decryptEnvironmentValue(key, row!.credential_encrypted))).not.toHaveProperty(
      "client_secret",
    );
  });
});

describe("planConnectionOAuthClient", () => {
  test("replaces a binding an earlier release left on a credential it replaced", () => {
    const plan = planConnectionOAuthClient(settings, {
      credential: {
        token_endpoint: FOREIGN_TOKEN_ENDPOINT,
        client_id: "replacement-client",
        client_secret: "replacement-secret",
      },
      metadata: {},
      oauthClient: {
        source: "operator",
        key: "slack",
        clientId: "slack-client-id",
        tokenEndpoint: SLACK_TOKEN_ENDPOINT,
      },
    });
    expect(plan).toMatchObject({
      oauthClient: {
        source: "connection",
        clientId: "replacement-client",
        tokenEndpoint: FOREIGN_TOKEN_ENDPOINT,
      },
      bindingChanged: true,
      credential: null,
    });
  });

  test("rebinds an own-client binding whose credential a configured client's replaced", () => {
    const plan = planConnectionOAuthClient(settings, {
      credential: {
        token_endpoint: SLACK_TOKEN_ENDPOINT,
        client_id: "slack-client-id",
        client_secret: "slack-secret-before-rotation",
      },
      metadata: {},
      oauthClient: {
        source: "connection",
        clientId: "own-client",
        tokenEndpoint: FOREIGN_TOKEN_ENDPOINT,
      },
    });
    expect(plan.oauthClient).toEqual({
      source: "operator",
      key: "slack",
      clientId: "slack-client-id",
      tokenEndpoint: SLACK_TOKEN_ENDPOINT,
    });
    expect(plan.bindingChanged).toBe(true);
    expect(plan.credential).not.toHaveProperty("client_secret");
  });

  test("a configured client ID at its provider's endpoint binds without any secret copy", () => {
    const plan = planConnectionOAuthClient(settings, {
      credential: { token_endpoint: SLACK_TOKEN_ENDPOINT, client_id: "slack-client-id" },
      metadata: {},
      oauthClient: null,
    });
    expect(plan).toEqual({
      oauthClient: {
        source: "operator",
        key: "slack",
        clientId: "slack-client-id",
        tokenEndpoint: SLACK_TOKEN_ENDPOINT,
      },
      bindingChanged: true,
      credential: null,
      unprovenConfiguredClientId: false,
    });
  });

  test("a configured client without a fixed provider needs its current secret as proof", () => {
    const plan = planConnectionOAuthClient(settings, {
      credential: {
        token_endpoint: FOREIGN_TOKEN_ENDPOINT,
        client_id: "configured-client-id",
        client_secret: "configured-secret-old",
      },
      metadata: {},
      oauthClient: null,
    });
    expect(plan.oauthClient).toEqual({
      source: "connection",
      clientId: "configured-client-id",
      tokenEndpoint: FOREIGN_TOKEN_ENDPOINT,
    });
    expect(plan.unprovenConfiguredClientId).toBe(true);
    // It names a configured client, so its stored secret is dropped too.
    expect(plan.credential).not.toHaveProperty("client_secret");
  });
});
