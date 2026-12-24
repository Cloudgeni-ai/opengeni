import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ChangeConnectorAddressRequest, McpServerConnectionRef } from "@opengeni/contracts";
import {
  buildConnectionTokenResolver,
  createConnection,
  createDb,
  decryptEnvironmentValue,
  encryptEnvironmentValue,
  getCapabilityCatalogItem,
  getConnectionMetadata,
} from "@opengeni/db";
import { mcpServerApprovalConnectionId } from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import type postgres from "postgres";
import { changeWorkspaceConnectorAddress } from "../src/domain/capabilities/change-address";
import { createCatalogItem } from "../src/domain/capabilities/custom-items";
import { settingsWithEnabledCapabilityMcpServers } from "../src/domain/capabilities/runtime-servers";
import { changeOrganizationConnectorAddress } from "../src/domain/organization-connector-address";
import { createOrganizationConnector } from "../src/domain/organization-connectors";

// Changing a custom MCP connector's address in place: it stays the same
// connector, and no saved credential reaches a host the admin did not choose.

const key = Buffer.alloc(32, 7);
const settings = testSettings({
  sandboxBackend: "none",
  environmentsEncryptionKey: key.toString("base64"),
});
const OLD = "https://old.example.test/mcp";
const SAME_HOST = "https://old.example.test/v2/mcp";
const NEW = "https://new.example.test/mcp";

let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb>;
let sql: postgres.Sql;
let accountId = "";
let workspaceId = "";
const admin = `user:address-admin-${crypto.randomUUID()}`;

type Contact = { url: string; headers?: Record<string, string> | undefined };
let contacted: Contact[] = [];
let unreachable = false;
let signInKind: "oauth2" | "none" | "unknown" = "oauth2";

const probeMcpServer = async (input: { url: string; headers?: Record<string, string> }) => {
  contacted.push({ url: input.url, headers: input.headers });
  if (unreachable) throw new Error("fetch failed");
  return { toolCount: 2 };
};
const inspectSignIn = async (url: string) => {
  contacted.push({ url });
  return { kind: signInKind };
};

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("core-connector-address");
  if (!shared) throw new Error("Real PostgreSQL fixture required");
  client = createDb(shared.appUrl);
  sql = shared.admin;
  const [org] = await sql<{ id: string }[]>`
    insert into managed_accounts (name) values ('connector address') returning id`;
  accountId = org!.id;
  const [workspace] = await sql<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${accountId}, 'Team') returning id`;
  workspaceId = workspace!.id;
  const [personal] = await sql<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${accountId}, 'Personal') returning id`;
  await sql`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspaceId}, ${accountId})`;
  await sql`insert into organization_memberships
    (account_id, subject_id, role, status, personal_workspace_id)
    values (${accountId}, ${admin}, 'admin', 'active', ${personal!.id})`;
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

beforeEach(() => {
  contacted = [];
  unreachable = false;
  signInKind = "oauth2";
});

async function addServer(
  installation: {
    connectionRef?: McpServerConnectionRef;
    headers?: Record<string, string>;
    status?: string;
  } | null = {},
  endpointUrl = OLD,
): Promise<string> {
  const item = await createCatalogItem({
    db: client.db,
    accountId,
    workspaceId,
    payload: {
      kind: "mcp",
      source: "manual",
      name: `Tools ${crypto.randomUUID().slice(0, 8)}`,
      category: "custom",
      tags: [],
      endpointUrl,
      metadata: { previousEndpointUrls: ["https://forged.example.test/mcp"] },
    },
  });
  if (installation) {
    const config = {
      allowedTools: ["search"],
      ...(installation.connectionRef ? { connectionRef: installation.connectionRef } : {}),
      ...(installation.headers
        ? {
            headersEncrypted: Object.fromEntries(
              Object.entries(installation.headers).map(([name, value]) => [
                name,
                encryptEnvironmentValue(key, value),
              ]),
            ),
          }
        : {}),
    };
    await sql`insert into capability_installations
      (account_id, workspace_id, capability_id, kind, status, config, metadata, installed_by_subject_id)
      values (${accountId}, ${workspaceId}, ${item.id}, 'mcp', ${installation.status ?? "active"},
        ${sql.json(config as never)}, ${sql.json({ mcpConnectivity: { status: "ok" } })}, 'user:installer')`;
  }
  return item.id;
}

function move(capabilityId: string, payload: Partial<ChangeConnectorAddressRequest> = {}) {
  return changeWorkspaceConnectorAddress({
    db: client.db,
    accountId,
    workspaceId,
    settings,
    capabilityId,
    subjectId: admin,
    payload: { currentEndpointUrl: OLD, endpointUrl: NEW, ...payload },
    probeMcpServer,
    inspectSignIn,
  });
}

async function stored(capabilityId: string) {
  const item = await getCapabilityCatalogItem(client.db, workspaceId, capabilityId);
  const [installation] = await sql<
    {
      id: string;
      status: string;
      config: Record<string, unknown>;
      installed_by_subject_id: string | null;
    }[]
  >`select id, status, config, installed_by_subject_id from capability_installations
    where workspace_id = ${workspaceId} and capability_id = ${capabilityId}`;
  return { endpointUrl: item?.endpointUrl, metadata: item?.metadata, installation };
}

async function runtimeServer(capabilityId: string) {
  const effective = await settingsWithEnabledCapabilityMcpServers(client.db, workspaceId, settings);
  const { metadata } = await stored(capabilityId);
  return effective.mcpServers.find((server) => server.id === metadata?.mcpServerId);
}

async function sharedConnection(
  kind: "oauth2" | "api_key",
  credential: Record<string, unknown>,
  metadata: Record<string, unknown> = {},
): Promise<string> {
  const connection = await createConnection(client.db, {
    accountId,
    workspaceId,
    subjectId: null,
    providerDomain: "old.example.test",
    kind,
    credentialEncrypted: encryptEnvironmentValue(key, JSON.stringify(credential)),
    metadata: { mcpUrl: OLD, resource: OLD, ...metadata },
    ...(kind === "oauth2"
      ? {
          oauthClient: {
            source: "connection" as const,
            clientId: "client-1",
            tokenEndpoint: "https://login.example.test/token",
          },
        }
      : {}),
  } as never);
  return connection.id;
}

const oauthCredential = {
  access_token: "shared-token",
  token_type: "Bearer",
  mcp_url: OLD,
  resource: OLD,
  token_endpoint: "https://login.example.test/token",
  client_id: "client-1",
};

/** What the broker would really send to `url` for the connector as it is stored now. */
async function sentTo(capabilityId: string, url: string): Promise<Record<string, string> | null> {
  const { installation } = await stored(capabilityId);
  const connectionRef = installation!.config.connectionRef as McpServerConnectionRef;
  const resolved = await buildConnectionTokenResolver(
    client.db,
    settings,
  )({
    workspaceId,
    serverId: "address-test",
    toolName: "tools/list",
    connectionRef,
    destinationUrl: url,
  });
  return resolved.status === "ok" ? resolved.headers : null;
}

describe("a workspace's own connector", () => {
  test("without a sign-in it moves and stays the same connector", async () => {
    const id = await addServer();
    const before = await stored(id);
    const serverBefore = (await runtimeServer(id))!;
    expect(await move(id)).toEqual({ capabilityId: id, endpointUrl: NEW, signIn: "none" });
    expect(contacted).toEqual([{ url: NEW, headers: undefined }]);
    const after = await stored(id);
    expect(after.endpointUrl).toBe(NEW);
    expect(after.installation).toEqual(before.installation);
    expect(after.metadata?.mcpServerId).toBe(before.metadata?.mcpServerId);

    // Allow/Ask choices of a connector without an account are keyed by this.
    const serverAfter = (await runtimeServer(id))!;
    expect(serverAfter).toMatchObject({ id: serverBefore.id, url: NEW });
    expect(mcpServerApprovalConnectionId(serverAfter)).toBe(
      mcpServerApprovalConnectionId(serverBefore),
    );
    // A second move still leads back to the first address.
    await move(id, { currentEndpointUrl: NEW, endpointUrl: "https://third.example.test/mcp" });
    expect(mcpServerApprovalConnectionId((await runtimeServer(id))!)).toBe(
      mcpServerApprovalConnectionId(serverBefore),
    );
  });

  test("a stale address, the same address and an unreachable one change nothing", async () => {
    const id = await addServer({ headers: { "X-Key": "saved" } });
    const before = await stored(id);
    await expect(
      move(id, { currentEndpointUrl: "https://earlier.example.test/mcp" }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(move(id, { endpointUrl: OLD })).rejects.toMatchObject({ status: 422 });
    expect(contacted).toEqual([]);
    unreachable = true;
    await expect(move(id, { endpointUrl: SAME_HOST })).rejects.toMatchObject({ status: 422 });
    expect(contacted).toHaveLength(1);
    expect(await stored(id)).toEqual(before);
  });

  test("a saved key follows a path change, and goes to a new host only when chosen", async () => {
    const id = await addServer({ headers: { "X-Key": "saved" } });
    expect((await move(id, { endpointUrl: SAME_HOST })).signIn).toBe("kept");
    expect(contacted).toEqual([{ url: SAME_HOST, headers: { "X-Key": "saved" } }]);

    contacted = [];
    const here = { currentEndpointUrl: SAME_HOST };
    for (const endpointUrl of [
      NEW,
      "http://old.example.test/mcp",
      "https://old.example.test:8443/mcp",
    ])
      await expect(move(id, { ...here, endpointUrl })).rejects.toMatchObject({ status: 422 });
    expect(contacted).toEqual([]);
    expect((await stored(id)).endpointUrl).toBe(SAME_HOST);

    expect((await move(id, { ...here, headers: { "X-Key": "fresh" } })).signIn).toBe("replaced");
    expect(contacted).toEqual([{ url: NEW, headers: { "X-Key": "fresh" } }]);
    expect((await runtimeServer(id))?.headers).toEqual({ "X-Key": "fresh" });

    expect(
      (
        await move(id, {
          currentEndpointUrl: NEW,
          endpointUrl: "https://third.example.test/mcp",
          keepSavedSignIn: true,
        })
      ).signIn,
    ).toBe("kept");
    expect((await runtimeServer(id))?.headers).toEqual({ "X-Key": "fresh" });
  });

  test("a shared OAuth sign-in the admin didn't keep can't reach the new address", async () => {
    const connectionId = await sharedConnection("oauth2", oauthCredential, {
      email: "someone@old.example.test",
      oauthDiscovery: { mode: "standard" },
    });
    const id = await addServer({
      connectionRef: {
        providerDomain: "old.example.test",
        kind: "oauth2",
        connectionId,
        resource: OLD,
        subjectScope: "workspace",
      },
    });
    expect(await sentTo(id, OLD)).toMatchObject({ authorization: "Bearer shared-token" });
    expect((await move(id)).signIn).toBe("sign_in_again");
    expect(contacted).toEqual([{ url: NEW }]);
    const connection = (await getConnectionMetadata(client.db, workspaceId, connectionId))!;
    // The same connection, waiting for one sign-in at the new address.
    expect(connection).toMatchObject({
      status: "needs_reauth",
      providerDomain: "new.example.test",
    });
    expect(connection.metadata).toEqual({
      mcpUrl: NEW,
      resource: NEW,
      oauthDiscovery: { mode: "standard" },
    });
    // Even if its status were wrong, the credential itself is bound to the old address.
    await sql`update connections set status = 'active' where id = ${connectionId}`;
    expect(await sentTo(id, NEW)).toBeNull();
  });

  test("a shared OAuth sign-in the admin keeps works at the new address only", async () => {
    const connectionId = await sharedConnection("oauth2", oauthCredential);
    const id = await addServer({
      connectionRef: { providerDomain: "old.example.test", kind: "oauth2", connectionId },
    });
    signInKind = "none";
    await expect(move(id, { keepSavedSignIn: true })).rejects.toMatchObject({ status: 422 });
    signInKind = "oauth2";
    expect((await move(id, { keepSavedSignIn: true })).signIn).toBe("kept");
    expect(await sentTo(id, NEW)).toMatchObject({ authorization: "Bearer shared-token" });
    expect(await sentTo(id, OLD)).toBeNull();
    const [row] = await sql<{ oauth_client: { clientId: string } }[]>`
      select oauth_client from connections where id = ${connectionId}`;
    expect(row!.oauth_client.clientId).toBe("client-1");
  });

  test("a shared key connection follows the same rules as a key", async () => {
    const connectionId = await sharedConnection("api_key", { headers: { "X-Key": "saved" } });
    const id = await addServer({
      connectionRef: { providerDomain: "old.example.test", kind: "api_key", connectionId },
    });
    expect((await move(id, { endpointUrl: SAME_HOST })).signIn).toBe("kept");
    expect(await sentTo(id, SAME_HOST)).toMatchObject({ "X-Key": "saved" });
    contacted = [];
    const here = { currentEndpointUrl: SAME_HOST };
    await expect(move(id, here)).rejects.toMatchObject({ status: 422 });
    expect(contacted).toEqual([]);
    expect((await move(id, { ...here, headers: { "X-Key": "fresh" } })).signIn).toBe("replaced");
    expect(await sentTo(id, NEW)).toMatchObject({ "X-Key": "fresh" });
  });

  test("the host a key is bound to decides, whatever the connector's entry says", async () => {
    // The entry was edited to another host earlier; its key never went there.
    const connectionId = await sharedConnection("api_key", { headers: { "X-Key": "saved" } });
    const id = await addServer(
      { connectionRef: { providerDomain: "old.example.test", kind: "api_key", connectionId } },
      NEW,
    );
    await expect(
      move(id, { currentEndpointUrl: NEW, endpointUrl: "https://new.example.test/v2" }),
    ).rejects.toMatchObject({ status: 422 });
    expect(contacted).toEqual([]);
  });

  test("people's own sign-ins are never moved for them", async () => {
    const id = await addServer({
      connectionRef: {
        providerDomain: "old.example.test",
        kind: "oauth2",
        subjectScope: "subject",
        resource: OLD,
      },
    });
    await expect(move(id, { keepSavedSignIn: true })).rejects.toMatchObject({ status: 422 });
    expect((await move(id)).signIn).toBe("sign_in_again");
    expect((await stored(id)).installation!.config.connectionRef).toEqual({
      providerDomain: "new.example.test",
      kind: "oauth2",
      subjectScope: "subject",
      resource: NEW,
    });
  });

  test("a connection two connectors share, and services with their own sign-in, are refused", async () => {
    const connectionId = await sharedConnection("oauth2", oauthCredential);
    const connectionRef = {
      providerDomain: "old.example.test",
      kind: "oauth2" as const,
      connectionId,
    };
    const id = await addServer({ connectionRef });
    await addServer({ connectionRef });
    await expect(move(id, { keepSavedSignIn: true })).rejects.toMatchObject({ status: 409 });
    const plain = await addServer();
    for (const endpointUrl of [
      "https://gmailmcp.googleapis.com/mcp/v1",
      "https://mcp.slack.com/mcp",
      "ftp://new.example.test/mcp",
    ])
      await expect(move(plain, { endpointUrl })).rejects.toMatchObject({ status: 422 });
    expect(contacted).toEqual([]);
  });

  test("a server that is turned off stays off and moves by the same rules", async () => {
    const id = await addServer({ headers: { "X-Key": "saved" }, status: "disabled" });
    await expect(move(id)).rejects.toMatchObject({ status: 422 });
    await move(id, { keepSavedSignIn: true });
    expect((await stored(id)).installation).toMatchObject({
      status: "disabled",
      installed_by_subject_id: "user:installer",
    });
  });

  test("a server that was never turned on just moves", async () => {
    const id = await addServer(null);
    expect((await move(id)).signIn).toBe("none");
    expect(contacted).toEqual([]);
    expect((await stored(id)).endpointUrl).toBe(NEW);
  });
});

describe("adding a server again", () => {
  const add = (payload: Record<string, unknown>) =>
    createCatalogItem({
      db: client.db,
      accountId,
      workspaceId,
      payload: {
        kind: "mcp",
        source: "manual",
        category: "custom",
        tags: [],
        metadata: {},
        ...payload,
      } as never,
    });

  test("can't carry a saved sign-in to another host, and can't forge earlier addresses", async () => {
    const id = await addServer({ headers: { "X-Key": "saved" } });
    expect((await stored(id)).metadata).not.toHaveProperty("previousEndpointUrls");
    await expect(add({ id, name: "Tools", endpointUrl: NEW })).rejects.toMatchObject({
      status: 409,
    });
    await add({
      id,
      name: "Tools",
      endpointUrl: SAME_HOST,
      metadata: { previousEndpointUrls: ["https://forged.example.test/mcp"] },
    });
    expect((await stored(id)).metadata?.previousEndpointUrls).toEqual([OLD]);
  });

  test("a new server at an address another one left is its own server", async () => {
    const name = `Reports ${crypto.randomUUID().slice(0, 8)}`;
    const first = await add({ name, endpointUrl: OLD });
    await move(first.id);
    const second = await add({ name, endpointUrl: OLD });
    expect(second.id).not.toBe(first.id);
    expect(second.metadata.mcpServerId).not.toBe(first.metadata.mcpServerId);
    expect((await add({ name, endpointUrl: OLD })).id).toBe(second.id);
    expect((await stored(first.id)).endpointUrl).toBe(NEW);
  });
});

describe("an organization's connector", () => {
  const administration = () => ({
    db: client.db,
    settings,
    accountId,
    authorize: async () => ({ accountId, subjectId: admin }),
    probeMcpServer,
  });
  const create = (name: string, login: "organization_key" | "each_person" | "none") =>
    createOrganizationConnector({
      ...administration(),
      payload: {
        custom: { name, endpointUrl: OLD },
        login,
        ...(login === "organization_key" ? { headers: { "X-Key": "saved" } } : {}),
        availability: { allowedWorkspaceIds: null, allowPersonalWorkspaces: false },
      } as never,
    });
  const moveOrganization = (connectorId: string, payload = {}) =>
    changeOrganizationConnectorAddress({
      ...administration(),
      connectorId,
      payload: { currentEndpointUrl: OLD, endpointUrl: NEW, ...payload },
      inspectSignIn,
    });
  const served = async (url: string, id: string) =>
    (
      await settingsWithEnabledCapabilityMcpServers(client.db, workspaceId, settings)
    ).mcpServers.find((server) => server.url === url && server.id === id);

  test("keeps its id, and sends the organization key to a new host only when kept", async () => {
    const created = await create("Company tools", "organization_key");
    const [before] = (
      await settingsWithEnabledCapabilityMcpServers(client.db, workspaceId, settings)
    ).mcpServers.filter((server) => server.url === OLD && server.name === "Company tools");
    contacted = [];
    await expect(moveOrganization(created.id)).rejects.toMatchObject({ status: 422 });
    expect(contacted).toEqual([]);
    const moved = await moveOrganization(created.id, { keepSavedSignIn: true });
    expect(moved).toMatchObject({
      signIn: "kept",
      connector: { id: created.id, capabilityId: created.capabilityId, endpointUrl: NEW },
    });
    expect((await served(NEW, before!.id))?.headers).toEqual({ "X-Key": "saved" });
    // Another server at the address it left is its own connector.
    const again = await create("Company tools", "organization_key");
    expect(again.capabilityId).not.toBe(created.capabilityId);
  });

  test("without a sign-in it keeps the identity its tool choices use", async () => {
    const created = await create("Open company tools", "none");
    const { mcpServers } = await settingsWithEnabledCapabilityMcpServers(
      client.db,
      workspaceId,
      settings,
    );
    const before = mcpServers.find((server) => server.name === "Open company tools")!;
    await moveOrganization(created.id);
    const after = (await served(NEW, before.id))!;
    expect(mcpServerApprovalConnectionId(after)).toBe(mcpServerApprovalConnectionId(before));
    await expect(moveOrganization(created.id)).rejects.toMatchObject({ status: 409 });
  });

  test("each person signs in again", async () => {
    const created = await create("Personal company tools", "each_person");
    await expect(moveOrganization(created.id, { keepSavedSignIn: true })).rejects.toMatchObject({
      status: 422,
    });
    expect(await moveOrganization(created.id)).toMatchObject({ signIn: "sign_in_again" });
    const [row] = await sql<{ config: { connectionRef: { providerDomain: string } } }[]>`
      select config from organization_connectors where id = ${created.id}`;
    expect(row!.config.connectionRef.providerDomain).toBe("new.example.test");
  });
});

test("the stored key is never kept in plain text", async () => {
  const id = await addServer({ headers: { "X-Key": "saved" } });
  await move(id, { keepSavedSignIn: true });
  const headers = (await stored(id)).installation!.config.headersEncrypted as Record<
    string,
    string
  >;
  expect(headers["X-Key"]).not.toContain("saved");
  expect(decryptEnvironmentValue(key, headers["X-Key"]!)).toBe("saved");
});
