import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as capabilities from "@opengeni/capabilities";
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { environmentsEncryptionKeyBytes, type Settings } from "@opengeni/config";
import { CapabilityCatalogItem, type AccessGrant } from "@opengeni/contracts";
import {
  createConnection,
  beginConnectAttempt,
  createDb,
  createSocialConnection,
  enableCapabilityInstallation,
  disableCapabilityInstallation,
  encryptEnvironmentValue,
  getCapabilityInstallation,
  getConnectionMetadata,
  listEnabledMcpCapabilityServers,
  listConnectorToolPermissionPolicies,
  upsertCapabilityCatalogItem,
  updateWorkspaceSettings,
  withWorkspaceSubjectRls,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { migrate } from "@opengeni/db/migrate";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import postgres from "postgres";
import { listSkillLibraryEntries, loadSkillLibrarySkill } from "@opengeni/runtime/skill-library";
import {
  applyCapabilityEnablement,
  buildCapabilityCatalog,
  codexAppsCatalogItem,
  enableCapability,
  prepareCapabilityEnable,
  executeConnectOperation,
  getConnectorToolPermissions,
  updateConnectorToolPermissions,
  settingsWithMcpCapabilityServers,
  freezeConnectionAccounts,
  turnOnOwnLoginHere,
  workspaceSessionToolPolicyContext,
} from "../src";
import { mcpAccountBindingsFromVisibleConnections } from "../src/domain/mcp-account-bindings";
import { moduleSource } from "@opengeni/testing/module-source";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;
let db: Database;
let settings: Settings;
let encryptionKey: Uint8Array;

beforeAll(async () => {
  const adminUrl = process.env.OPENGENI_CORE_CAPABILITIES_TEST_POSTGRES_ADMIN_URL;
  const appUrl = process.env.OPENGENI_CORE_CAPABILITIES_TEST_POSTGRES_APP_URL;
  if ((adminUrl && !appUrl) || (!adminUrl && appUrl)) {
    throw new Error(
      "OPENGENI_CORE_CAPABILITIES_TEST_POSTGRES_ADMIN_URL and OPENGENI_CORE_CAPABILITIES_TEST_POSTGRES_APP_URL must be set together",
    );
  }
  if (adminUrl && appUrl) {
    await migrate(adminUrl);
    const admin = postgres(adminUrl, { max: 4 });
    shared = {
      admin,
      adminUrl,
      appUrl,
      release: async () => await admin.end().catch(() => undefined),
    };
  } else {
    shared = await acquireSharedTestDatabase("core-capability-subject-connections");
  }
  if (!shared) {
    available = false;
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("[capability-subject-connections] PostgreSQL is required but unavailable");
    }
    console.warn("[capability-subject-connections] docker unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
  db = client.db;
  settings = testSettings({
    environmentsEncryptionKey: randomBytes(32).toString("base64"),
  }) as Settings;
  encryptionKey = environmentsEncryptionKeyBytes(settings)!;
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

async function freshWorkspace(): Promise<{ accountId: string; workspaceId: string }> {
  const [account] = await shared!.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('capability subject acct') returning id`;
  const [workspace] = await shared!.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'capability subject ws') returning id`;
  await shared!
    .admin`insert into workspace_inference_controls (workspace_id, account_id) values (${workspace!.id}, ${account!.id})`;
  return { accountId: account!.id, workspaceId: workspace!.id };
}

async function addConnectionOwner(
  workspace: { accountId: string; workspaceId: string },
  subjectId: string,
) {
  const [personal] = await shared!
    .admin`insert into workspaces (account_id, name) values (${workspace.accountId}, 'personal account fixture') returning id`;
  await shared!
    .admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${workspace.accountId}, ${subjectId}, 'active', ${personal!.id})`;
  await shared!
    .admin`insert into workspace_memberships (account_id, workspace_id, subject_id) values (${workspace.accountId}, ${workspace.workspaceId}, ${subjectId})`;
  return { accountId: workspace.accountId, workspaceId: personal!.id as string };
}

function grant(
  workspace: { accountId: string; workspaceId: string },
  subjectId: string,
): AccessGrant {
  return {
    ...workspace,
    subjectId,
    permissions: ["capabilities:read", "capabilities:write"],
    metadata: {},
  };
}

function encryptedFixture(): string {
  return encryptEnvironmentValue(encryptionKey, JSON.stringify({ fixture: true }));
}

// The reviewed Gmail OAuth profile records these provider-reported grants.
// Synthetic credentials stay token-free; discovery uses only this metadata.
const gmailGrantedScopes = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/gmail.modify",
];

async function createMcpCapability(
  workspace: { accountId: string; workspaceId: string },
  id: string,
  overrides: {
    endpointUrl?: string;
    metadata?: Record<string, unknown>;
    authModel?: string | null;
  } = {},
): Promise<void> {
  await upsertCapabilityCatalogItem(db, {
    ...workspace,
    id,
    kind: "mcp",
    source: "manual",
    name: id,
    description: "Subject-isolation fixture",
    category: "integrations",
    tags: ["fixture"],
    endpointUrl: overrides.endpointUrl ?? "https://mcp.slack.com/mcp",
    authModel: overrides.authModel === undefined ? "credential_ref" : overrides.authModel,
    metadata: { mcpServerId: `${id}-runtime`, ...overrides.metadata },
  });
}

describe("subject-owned capability connection references", () => {
  test("a personal account connected in another of the owner's workspaces enables here", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const personal = await addConnectionOwner(workspace, "subject-alice");
    const capabilityId = `mcp:gmail-personal-${crypto.randomUUID()}`;
    await createMcpCapability(workspace, capabilityId, {
      endpointUrl: "https://gmailmcp.googleapis.com/mcp/v1",
      metadata: { defaultConnectionOwnership: "personal" },
    });
    const alice = await createConnection(db, {
      ...personal,
      subjectId: "subject-alice",
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2",
      grantedScopes: gmailGrantedScopes,
      credentialEncrypted: encryptedFixture(),
    });
    expect(alice.authorityId).toBeTruthy();
    const enable = (subjectId: string, connectionId?: string) =>
      enableCapability({
        db,
        grant: grant(workspace, subjectId),
        ...workspace,
        settings,
        capabilityId,
        payload: {
          config: {},
          metadata: {},
          headers: {},
          connectionRef: {
            ...(connectionId ? { connectionId } : {}),
            providerDomain: "gmailmcp.googleapis.com",
            kind: "oauth2",
            subjectScope: "subject",
          },
        },
      });
    await expect(enable("subject-bob", alice.id)).rejects.toThrow("visible active connection");
    await enable("subject-alice", alice.id);
    await enable("subject-alice");
    const installation = await getCapabilityInstallation(db, workspace.workspaceId, capabilityId);
    expect(installation?.config.connectionRef).toEqual({
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2",
      subjectScope: "subject",
    });
  });

  test("catalog reads serialize savepoints and preserve the enclosing actor", async () => {
    if (!available) throw new Error("Catalog transaction regression requires PostgreSQL");
    const workspace = await freshWorkspace();
    await withWorkspaceSubjectRls(db, workspace.workspaceId, "catalog-owner", async (tx) => {
      const transaction = tx.transaction.bind(tx);
      let active = 0;
      let maximum = 0;
      const spy = spyOn(tx, "transaction").mockImplementation(async (...args) => {
        active += 1;
        maximum = Math.max(maximum, active);
        try {
          return await transaction(...args);
        } finally {
          active -= 1;
        }
      });
      try {
        await buildCapabilityCatalog({ db: tx, ...workspace, settings });
      } finally {
        spy.mockRestore();
      }
      expect(maximum).toBe(1);
      expect(active).toBe(0);
      const rows = await tx.execute(sql`select
        current_setting('opengeni.account_id') as account,
        current_setting('opengeni.workspace_id') as workspace,
        current_setting('opengeni.subject_id') as subject`);
      expect(rows[0]).toEqual({
        account: workspace.accountId,
        workspace: workspace.workspaceId,
        subject: "catalog-owner",
      });
    });
  });

  test.each([
    {
      provider: "gmailmcp.googleapis.com",
      endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
      reviewed: true,
    },
    {
      provider: "service.example.test",
      endpoint: "https://service.example.test/mcp",
      reviewed: false,
    },
  ])(
    "permissions follow owned $provider accounts across origin workspaces",
    async ({ provider, endpoint, reviewed }) => {
      if (!available) throw new Error("Real PostgreSQL fixture required");
      const workspace = await freshWorkspace();
      await addConnectionOwner(workspace, "subject-alice");
      await addConnectionOwner(workspace, "subject-bob");
      const [owner] = await shared!.admin<{ personal_workspace_id: string }[]>`
      select personal_workspace_id from organization_memberships
      where account_id = ${workspace.accountId} and subject_id = 'subject-alice'`;
      const origin = { accountId: workspace.accountId, workspaceId: owner!.personal_workspace_id };
      const capabilityId = `mcp:portable-permissions-${crypto.randomUUID()}`;
      await createMcpCapability(workspace, capabilityId, { endpointUrl: endpoint });
      const create = (scope: typeof workspace, subjectId: string, token: string) =>
        createConnection(db, {
          ...scope,
          subjectId,
          providerDomain: provider,
          kind: "oauth2",
          grantedScopes: reviewed ? gmailGrantedScopes : [],
          credentialEncrypted: encryptEnvironmentValue(
            encryptionKey,
            JSON.stringify({ access_token: token }),
          ),
        });
      const local = await create(workspace, "subject-alice", "synthetic-local");
      const remote = await create(origin, "subject-alice", "synthetic-origin");
      const foreign = await create(workspace, "subject-bob", "synthetic-foreign");
      // Added in Alice's Personal workspace, her login works in this shared
      // workspace once she turns it on here (D-54).
      await turnOnOwnLoginHere(db, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "subject-alice",
        authorityId: remote.authorityId!,
      });
      await enableCapabilityInstallation(db, {
        ...workspace,
        capabilityId,
        kind: "mcp",
        config: {
          connectionRef: { providerDomain: provider, kind: "oauth2", subjectScope: "subject" },
        },
        metadata: { mcpConnectivity: { status: "auth_deferred" } },
      });
      const authorization: string[] = [];
      const transport = spyOn(capabilities, "createPinnedIntegrationTransport").mockReturnValue({
        fetch: async (_url, init) => {
          if (init?.method !== "POST") return new Response(null, { status: 405 });
          authorization.push(new Headers(init.headers).get("authorization") ?? "");
          const request = JSON.parse(String(init.body));
          if (request.id === undefined) return new Response(null, { status: 202 });
          const result =
            request.method === "initialize"
              ? {
                  protocolVersion: request.params.protocolVersion,
                  capabilities: { tools: {} },
                  serverInfo: { name: "synthetic", version: "1" },
                }
              : {
                  tools: [
                    {
                      name: "inspect_fixture",
                      inputSchema: { type: "object" },
                      annotations: { readOnlyHint: true },
                    },
                    {
                      name: "change_fixture",
                      inputSchema: { type: "object" },
                      _meta: { "opengeni/recommendedPermission": "ask" },
                    },
                  ],
                };
          return Response.json({ jsonrpc: "2.0", id: request.id, result });
        },
      });
      try {
        const input = {
          db,
          settings,
          workspaceId: workspace.workspaceId,
          capabilityId,
          personalOwnerVerified: true,
          grant: { ...grant(workspace, "subject-alice"), permissions: ["capabilities:manage"] },
          connectionId: remote.id,
        };
        const before = await getConnectorToolPermissions(input);
        expect(before.discoveryError).toBeNull();
        expect(before.accounts.map((account) => account.connectionId).sort()).toEqual(
          [local.id, remote.id].sort(),
        );
        expect(before.connectionId).toBe(remote.id);
        expect(before.tools.map((tool) => tool.name)).toContain(
          reviewed ? "search_messages" : "inspect_fixture",
        );
        if (!reviewed) {
          expect(authorization.length).toBeGreaterThan(0);
          expect(new Set(authorization)).toEqual(new Set(["Bearer synthetic-origin"]));
          // A tool's own tools/list recommendation is its default when nothing is saved.
          const byName = new Map(before.tools.map((tool) => [tool.name, tool]));
          expect(byName.get("inspect_fixture")).toMatchObject({
            permission: "allow",
            source: "recommended",
          });
          expect(byName.get("change_fixture")).toMatchObject({
            permission: "ask",
            source: "recommended",
          });
        }
        await updateConnectorToolPermissions({
          ...input,
          payload: {
            connectionId: remote.id,
            target: "default",
            permission: "block",
            expectedRevision: before.revision,
          },
        });
        expect((await getConnectorToolPermissions(input)).defaultPermission).toBe("block");
        // The choice belongs to the login: it is kept where the login was
        // connected, not in the workspace it was made from.
        expect(
          (
            await listConnectorToolPermissionPolicies(db, { ...origin, connectionId: remote.id })
          ).map((row) => row.policy),
        ).toEqual(["block"]);
        expect(
          await listConnectorToolPermissionPolicies(db, { ...workspace, connectionId: remote.id }),
        ).toEqual([]);
        expect(
          await listConnectorToolPermissionPolicies(db, { ...workspace, connectionId: local.id }),
        ).toEqual([]);
        for (const denied of [
          { ...input, connectionId: foreign.id },
          { ...input, personalOwnerVerified: false },
          { ...input, grant: { ...input.grant, principalKind: "service" as const } },
          { ...input, grant: { ...input.grant, metadata: { delegated: true } } },
        ]) {
          await expect(getConnectorToolPermissions(denied)).rejects.toThrow();
          await expect(
            updateConnectorToolPermissions({
              ...denied,
              payload: {
                connectionId: denied.connectionId,
                target: "default",
                permission: "allow",
              },
            }),
          ).rejects.toThrow();
        }
        await shared!
          .admin`delete from workspace_memberships where workspace_id = ${workspace.workspaceId} and subject_id = 'subject-alice'`;
        await expect(getConnectorToolPermissions(input)).rejects.toThrow();
        await expect(
          updateConnectorToolPermissions({
            ...input,
            payload: {
              connectionId: remote.id,
              target: "default",
              permission: "allow",
            },
          }),
        ).rejects.toThrow();
        expect(
          (
            await listConnectorToolPermissionPolicies(db, { ...origin, connectionId: remote.id })
          ).map((row) => row.policy),
        ).toEqual(["block"]);
      } finally {
        transport.mockRestore();
      }
    },
  );

  test("an accountless connector reports a connection requirement without provider discovery", async () => {
    if (!available) throw new Error("Real PostgreSQL fixture required");
    const workspace = await freshWorkspace();
    const capabilityId = `mcp:missing-account-${crypto.randomUUID()}`;
    await createMcpCapability(workspace, capabilityId, {
      endpointUrl: "https://missing.example.test/mcp",
    });
    await enableCapabilityInstallation(db, {
      ...workspace,
      capabilityId,
      kind: "mcp",
      config: {
        connectionRef: {
          providerDomain: "missing.example.test",
          kind: "oauth2",
          accountSelection: "all_eligible",
        },
      },
      metadata: { mcpConnectivity: { status: "auth_deferred" } },
    });
    await expect(
      getConnectorToolPermissions({
        db,
        settings,
        workspaceId: workspace.workspaceId,
        capabilityId,
        grant: grant(workspace, "subject-alice"),
        personalOwnerVerified: true,
      }),
    ).rejects.toMatchObject({
      status: 409,
      message: "Connect an account to manage its tool permissions",
    });
  });

  test("tool permissions enumerate eligible accounts and honor an explicit account choice", async () => {
    if (!available) throw new Error("Real PostgreSQL fixture required");
    const workspace = await freshWorkspace();
    const capabilityId = `mcp:selector-${crypto.randomUUID()}`;
    await createMcpCapability(workspace, capabilityId, {
      endpointUrl: "https://service.example.test/mcp",
    });
    const selected = await createConnection(db, {
      ...workspace,
      subjectId: null,
      providerDomain: "service.example.test",
      kind: "oauth2",
      credentialEncrypted: encryptedFixture(),
    });
    const selector = {
      providerDomain: "service.example.test",
      kind: "oauth2" as const,
      accountSelection: "all_eligible" as const,
    };
    await enableCapabilityInstallation(db, {
      ...workspace,
      capabilityId,
      kind: "mcp",
      config: { connectionRef: selector },
      metadata: { mcpConnectivity: { status: "auth_deferred" } },
    });
    const input = {
      db,
      settings,
      workspaceId: workspace.workspaceId,
      capabilityId,
      grant: grant(workspace, "subject-alice"),
      personalOwnerVerified: true,
    };
    const permissions = await getConnectorToolPermissions(input);
    expect(permissions.connectionId).toBe(selected.id);
    // This credential fixture contains no real token; discovery stays offline.
    expect(permissions.discoveryError).not.toBeNull();
    expect(
      (await getCapabilityInstallation(db, workspace.workspaceId, capabilityId))?.config
        .connectionRef,
    ).toEqual(selector);
    const second = await createConnection(db, {
      ...workspace,
      subjectId: null,
      providerDomain: "service.example.test",
      kind: "oauth2",
      credentialEncrypted: encryptedFixture(),
    });
    const accounts = await getConnectorToolPermissions(input);
    expect(accounts.accounts.map((account) => account.connectionId).sort()).toEqual(
      [selected.id, second.id].sort(),
    );
    for (const connection of [selected, second])
      expect(
        (await getConnectorToolPermissions({ ...input, connectionId: connection.id })).connectionId,
      ).toBe(connection.id);
    expect(
      (await getCapabilityInstallation(db, workspace.workspaceId, capabilityId))?.config
        .connectionRef,
    ).toEqual(selector);
  });

  test("new Slack catalog selectors survive enable/storage/projection and admit workspace plus only the sender's accounts", async () => {
    if (!available) throw new Error("Real PostgreSQL fixture required");
    const workspace = await freshWorkspace();
    for (const subjectId of ["subject-alice", "subject-bob"]) {
      const [personal] = await shared!
        .admin`insert into workspaces (account_id, name) values (${workspace.accountId}, 'personal selector fixture') returning id`;
      await shared!
        .admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${workspace.accountId}, ${subjectId}, 'active', ${personal!.id})`;
      await shared!
        .admin`insert into workspace_memberships (account_id, workspace_id, subject_id) values (${workspace.accountId}, ${workspace.workspaceId}, ${subjectId})`;
    }
    const capabilityId = `mcp:slack-selector-${crypto.randomUUID()}`;
    await createMcpCapability(workspace, capabilityId);
    const connections = await Promise.all(
      [null, "subject-alice", "subject-bob"].map((subjectId) =>
        createConnection(db, {
          ...workspace,
          subjectId,
          providerDomain: "slack.com",
          kind: "oauth2",
          credentialEncrypted: encryptedFixture(),
        }),
      ),
    );
    const selector = {
      providerDomain: "slack.com",
      kind: "oauth2" as const,
      subjectScope: "workspace" as const,
      accountSelection: "all_eligible" as const,
    };
    await enableCapability({
      db,
      ...workspace,
      settings,
      grant: grant(workspace, "subject-alice"),
      capabilityId,
      payload: {
        config: {},
        metadata: {},
        headers: {},
        connectionRef: selector,
        onlyIfUninstalled: true,
      },
    });
    expect(
      (await getCapabilityInstallation(db, workspace.workspaceId, capabilityId))?.config
        .connectionRef,
    ).toEqual(selector);
    const servers = await listEnabledMcpCapabilityServers(db, workspace.workspaceId);
    const server = servers.find((entry) => entry.capabilityId === capabilityId)!;
    expect(server.connectionRef).toEqual(selector);
    const catalog = await buildCapabilityCatalog({
      db,
      workspaceId: workspace.workspaceId,
      settings,
    });
    const projected = catalog.items.find((entry) => entry.id === capabilityId)!;
    expect(projected.enabled).toBe(true);
    expect(projected.authKind).toBe("oauth2");
    expect(projected.connectionRef).toMatchObject({
      accountSelection: "all_eligible",
      providerDomain: "slack.com",
    });
    expect(projected.connectionRef).not.toHaveProperty("connectionId");
    const frozen = await freezeConnectionAccounts({
      db,
      ...workspace,
      settings: settingsWithMcpCapabilityServers(settings, servers),
      tools: [{ kind: "mcp", id: server.id }],
      source: { kind: "subject", subjectId: "subject-alice", accountId: workspace.accountId },
    });
    expect(frozen.mcpAccountBindings?.map((binding) => binding.connectionId).sort()).toEqual(
      [connections[0]!.id, connections[1]!.id].sort(),
    );
    expect(
      frozen.mcpAccountBindings?.every(
        (binding) => binding.connectionRef.accountSelection === undefined,
      ),
    ).toBe(true);
    // Persisted exact refs, even with an invalid selector field from an older
    // writer, must never become account selectors in the DB reconstruction.
    await enableCapabilityInstallation(db, {
      ...workspace,
      capabilityId,
      kind: "mcp",
      config: { connectionRef: { ...selector, connectionId: connections[0]!.id } },
      metadata: { mcpConnectivity: { status: "auth_deferred" } },
    });
    const pinned = (await listEnabledMcpCapabilityServers(db, workspace.workspaceId)).find(
      (entry) => entry.capabilityId === capabilityId,
    )!;
    expect(pinned.connectionRef?.connectionId).toBe(connections[0]!.id);
    expect(pinned.connectionRef?.accountSelection).toBeUndefined();
    const exact = await freezeConnectionAccounts({
      db,
      ...workspace,
      settings: settingsWithMcpCapabilityServers(settings, [pinned]),
      tools: [{ kind: "mcp", id: pinned.id }],
      source: { kind: "subject", subjectId: "subject-alice", accountId: workspace.accountId },
    });
    expect(exact.mcpAccountBindings?.map((binding) => binding.connectionId)).toEqual([
      connections[0]!.id,
    ]);
    const restricted = await getCapabilityInstallation(db, workspace.workspaceId, capabilityId);
    const autoEnable = () =>
      enableCapability({
        db,
        ...workspace,
        settings,
        grant: grant(workspace, "subject-alice"),
        capabilityId,
        payload: {
          config: {},
          metadata: {},
          headers: {},
          connectionRef: selector,
          onlyIfUninstalled: true,
        },
      });
    expect(await autoEnable()).toEqual(restricted);
    const disabled = await disableCapabilityInstallation(db, workspace.workspaceId, capabilityId);
    expect(await autoEnable()).toEqual(disabled);
    expect((await getCapabilityInstallation(db, workspace.workspaceId, capabilityId))?.status).toBe(
      "disabled",
    );
    // A deliberate ordinary enable remains available to an authorized caller.
    expect(
      (await enableCapabilityInstallation(db, { ...workspace, capabilityId, kind: "mcp" })).status,
    ).toBe("active");
  });

  test("concurrent create-only capability completions preserve the exact winning installation", async () => {
    if (!available) throw new Error("Real PostgreSQL fixture required");
    const workspace = await freshWorkspace();
    const capabilityId = `mcp:create-only-${crypto.randomUUID()}`;
    await createMcpCapability(workspace, capabilityId);
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        enableCapabilityInstallation(db, {
          ...workspace,
          capabilityId,
          kind: "mcp",
          onlyIfUninstalled: true,
          config: { winner: index, allowedTools: ["read_only"] },
          metadata: { setup: index },
        }),
      ),
    );
    expect(new Set(results.map((result) => result.id)).size).toBe(1);
    for (const result of results) expect(result).toEqual(results[0]);
    expect(await getCapabilityInstallation(db, workspace.workspaceId, capabilityId)).toEqual(
      results[0],
    );
  });

  test("deployment-managed personal selectors expose account choice without fixed identifiers", async () => {
    if (!available) throw new Error("Real PostgreSQL fixture required");
    const workspace = await freshWorkspace();
    const selector = {
      providerDomain: "mail.example.test",
      kind: "oauth2" as const,
      subjectScope: "subject" as const,
    };
    const fixedId = crypto.randomUUID();
    const catalog = await buildCapabilityCatalog({
      db,
      workspaceId: workspace.workspaceId,
      settings: {
        ...settings,
        mcpServers: [
          { id: "mail", url: "https://mail.example.test/mcp", connectionRef: selector },
          {
            id: "fixed-mail",
            url: "https://mail.example.test/mcp",
            connectionRef: { ...selector, connectionId: fixedId },
          },
        ],
      },
    });
    expect(catalog.items.find((item) => item.id === "mcp:mail")?.connectionRef).toEqual(selector);
    expect(catalog.items.find((item) => item.id === "mcp:fixed-mail")?.connectionRef).toBeNull();
    expect(JSON.stringify(catalog)).not.toContain(fixedId);
  });

  test("Connect completion composes MCP persistence and receipt replay under the policy fence", async () => {
    if (!available) throw new Error("Real PostgreSQL fixture required");
    const workspace = await freshWorkspace();
    const scope = { ...workspace, subjectId: "subject-alice" };
    const capabilityId = `mcp:connect-policy-${crypto.randomUUID()}`;
    await createMcpCapability(workspace, capabilityId, {
      endpointUrl: "https://public.example.test/mcp",
      authModel: null,
    });
    const attemptId = crypto.randomUUID();
    await beginConnectAttempt(db, scope, {
      idempotencyKey: attemptId,
      requestDigest: "a".repeat(64),
      returnUrl: "https://host.example.test/return",
      attempt: {
        id: attemptId,
        workspaceId: workspace.workspaceId,
        providerId: "mcp-install",
        ownership: "workspace",
        revision: 1,
        state: "requires_user_action",
        credentialsCommitted: false,
        integrationInstalled: false,
        completionRequirement: "integration",
        nextAction: { type: "authorize", url: "https://host.example.test/authorize" },
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    });
    let probes = 0;
    const operation = {
      db,
      scope,
      attemptId,
      expectedRevision: 1,
      operationId: crypto.randomUUID(),
      inputDigest: "b".repeat(64),
      authorize: async () => {},
      execute: async () => {
        const prepared = await prepareCapabilityEnable({
          db,
          ...workspace,
          settings,
          capabilityId,
          grant: grant(workspace, scope.subjectId),
          payload: { config: {}, metadata: {}, headers: {} },
          probeMcpServer: async () => {
            probes++;
            return { toolCount: 1 };
          },
        });
        return {
          commit: async (
            tx: Database,
            current: import("@opengeni/contracts/connect").ConnectAttempt,
          ) => {
            await prepared.commit(tx);
            return {
              ...current,
              revision: current.revision + 1,
              state: "complete" as const,
              integrationInstalled: true,
              nextAction: { type: "none" as const },
            };
          },
        };
      },
    };
    const completed = await executeConnectOperation(operation);
    expect(completed.state).toBe("complete");
    expect((await getCapabilityInstallation(db, workspace.workspaceId, capabilityId))?.status).toBe(
      "active",
    );
    await shared!.admin`insert into organization_integration_policies
      (account_id, mode, allowed_integration_keys, revision)
      values (${workspace.accountId}, 'restricted', ${shared!.admin.json([])}, 1)`;
    expect(await executeConnectOperation(operation)).toEqual(completed);
    expect(probes).toBe(1);
  });
  test("organization policy denies MCP probes and late enable commits without hiding installed results", async () => {
    if (!available) throw new Error("Real PostgreSQL fixture required");
    const workspace = await freshWorkspace();
    const capabilityId = `mcp:policy-${crypto.randomUUID()}`;
    await createMcpCapability(workspace, capabilityId, {
      endpointUrl: "https://public.example.test/mcp",
      authModel: null,
    });
    const setAllowed = async (allowed: boolean) => {
      await shared!.admin`insert into organization_integration_policies
        (account_id, mode, allowed_integration_keys, revision)
        values (${workspace.accountId}, 'restricted', ${shared!.admin.json(allowed ? ["custom:mcp"] : [])}, 1)
        on conflict (account_id) do update set allowed_integration_keys = excluded.allowed_integration_keys`;
    };
    let probes = 0;
    const input = {
      db,
      ...workspace,
      settings,
      capabilityId,
      grant: grant(workspace, "subject-alice"),
      payload: { config: {}, metadata: {}, headers: {} },
      probeMcpServer: async () => {
        probes++;
        return { toolCount: 1 };
      },
    };
    await setAllowed(false);
    await expect(prepareCapabilityEnable(input)).rejects.toMatchObject({
      name: "OrganizationIntegrationDeniedError",
    });
    expect(probes).toBe(0);
    await setAllowed(true);
    const prepared = await prepareCapabilityEnable(input);
    expect(probes).toBe(1);
    await setAllowed(false);
    await expect(prepared.commit(db)).rejects.toMatchObject({
      name: "OrganizationIntegrationDeniedError",
    });
    expect(await getCapabilityInstallation(db, workspace.workspaceId, capabilityId)).toBeNull();
    await setAllowed(true);
    const installed = await enableCapability(input);
    await setAllowed(false);
    const probesBeforeReplay = probes;
    expect(await enableCapability(input)).toEqual(installed);
    expect(probes).toBe(probesBeforeReplay);
    await expect(
      enableCapability({
        ...input,
        payload: { ...input.payload, config: { allowedTools: ["new-tool"] } },
      }),
    ).rejects.toMatchObject({ name: "OrganizationIntegrationDeniedError" });
    expect((await getCapabilityInstallation(db, workspace.workspaceId, capabilityId))?.id).toBe(
      installed.id,
    );
    const unchanged = await prepareCapabilityEnable(input);
    await disableCapabilityInstallation(db, workspace.workspaceId, capabilityId);
    await expect(unchanged.commit(db)).rejects.toMatchObject({ status: 409 });
    expect((await getCapabilityInstallation(db, workspace.workspaceId, capabilityId))?.status).toBe(
      "disabled",
    );
    await expect(enableCapability(input)).rejects.toMatchObject({
      name: "OrganizationIntegrationDeniedError",
    });
  });
  test("restricted reconciliation compares explicit credentials and remains no-effect across a catalog edit", async () => {
    if (!available) throw new Error("Real PostgreSQL fixture required");
    const workspace = await freshWorkspace();
    const capabilityId = `mcp:reconcile-headers-${crypto.randomUUID()}`;
    await createMcpCapability(workspace, capabilityId, {
      endpointUrl: "https://public.example.test/mcp",
      authModel: null,
    });
    let probes = 0;
    const input = {
      db,
      ...workspace,
      settings,
      capabilityId,
      grant: grant(workspace, "subject-alice"),
      payload: {
        config: {},
        metadata: {},
        headers: { Authorization: "Bearer synthetic-original" },
      },
      probeMcpServer: async () => {
        probes++;
        return { toolCount: 1 };
      },
    };
    const installed = await enableCapability(input);
    await shared!.admin`insert into organization_integration_policies
      (account_id, mode, allowed_integration_keys, revision)
      values (${workspace.accountId}, 'restricted', ${shared!.admin.json([])}, 1)`;
    expect(await enableCapability(input)).toEqual(installed);
    await expect(
      enableCapability({
        ...input,
        payload: { ...input.payload, headers: { Authorization: "Bearer synthetic-changed" } },
      }),
    ).rejects.toMatchObject({ name: "OrganizationIntegrationDeniedError" });
    const prepared = await prepareCapabilityEnable(input);
    await createMcpCapability(workspace, capabilityId, {
      endpointUrl: "https://changed.example.test/mcp",
      authModel: null,
    });
    expect(await prepared.commit(db)).toEqual(installed);
    expect(await getCapabilityInstallation(db, workspace.workspaceId, capabilityId)).toEqual(
      installed,
    );
    expect(probes).toBe(1);
  });
  test("MCP preparation probes without publishing and commits without creating a credential", async () => {
    if (!available) throw new Error("Real PostgreSQL fixture required");
    const workspace = await freshWorkspace();
    const capabilityId = `mcp:public-${crypto.randomUUID()}`;
    await createMcpCapability(workspace, capabilityId, {
      endpointUrl: "https://public.example.test/mcp",
      authModel: null,
    });
    let probes = 0;
    const prepared = await prepareCapabilityEnable({
      db,
      ...workspace,
      settings,
      capabilityId,
      grant: grant(workspace, "subject-alice"),
      payload: { config: {}, metadata: {}, headers: {} },
      probeMcpServer: async (input) => {
        probes++;
        expect(input.headers).toBeUndefined();
        return { toolCount: 2 };
      },
    });
    expect(await getCapabilityInstallation(db, workspace.workspaceId, capabilityId)).toBeNull();
    const installed = await prepared.commit(db);
    expect(installed.status).toBe("active");
    expect(installed.config.connectionRef).toBeUndefined();
    expect(installed.config.headersEncrypted).toBeUndefined();
    expect(probes).toBe(1);
  });
  test("projects Codex Apps with truthful designation state without generic built-in widening", () => {
    const availableItem = codexAppsCatalogItem(true);
    expect(availableItem).toMatchObject({
      id: "mcp:codex_apps",
      surfaceType: "codex_apps",
      enabled: true,
      runtime: { available: true, mcpServerId: "codex_apps" },
      enabledReason: "designated Apps credential",
    });
    expect(applyCapabilityEnablement(availableItem, undefined, new Set())).toMatchObject({
      enabled: true,
      enabledReason: "designated Apps credential",
    });

    const unavailableItem = codexAppsCatalogItem(false);
    expect(unavailableItem).toMatchObject({
      enabled: false,
      enabledReason: "no active Apps designation",
      runtime: { available: false, notes: expect.stringContaining("active Codex Apps credential") },
    });
    expect(unavailableItem.runtime.mcpServerId).toBeUndefined();
    expect(applyCapabilityEnablement(unavailableItem, undefined, new Set())).toMatchObject({
      enabled: false,
      enabledReason: "no active Apps designation",
    });
  });

  test("does not publish Personal Slack as a built-in catalog capability", () => {
    const source = moduleSource("packages/core/src/domain/capabilities");
    expect(source).not.toContain('id: "mcp:personal-slack"');
    expect(source).not.toContain("personalSlackMcpCatalogItem");
  });

  test("does not mistake a browseable social provider integration for a connection", () => {
    const item = CapabilityCatalogItem.parse({
      id: "api:x",
      kind: "api",
      source: "built_in",
      name: "X",
      category: "social-media",
      surfaceType: "provider_integration",
      enabled: false,
      enabledReason: null,
      metadata: {
        providerAdapter: "social",
        provider: "x",
        connectionCounts: { connected: 0, needsReauth: 0, disabled: 0, total: 0 },
      },
    });
    expect(applyCapabilityEnablement(item, undefined, new Set())).toMatchObject({
      enabled: false,
      enabledReason: null,
      connectionRef: null,
    });
  });

  test("does not treat built-in provenance as lifecycle enablement", () => {
    const item = CapabilityCatalogItem.parse({
      id: "plugin:platform-example",
      kind: "plugin",
      source: "built_in",
      name: "Platform example",
      category: "examples",
      runtime: { available: true },
    });
    expect(applyCapabilityEnablement(item, undefined, new Set())).toMatchObject({
      enabled: false,
      enabledReason: null,
      connectionRef: null,
    });
  });

  test("keeps native and uninstalled library Skills out of the catalog and marks external config as managed", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const catalog = await buildCapabilityCatalog({
      db,
      workspaceId: workspace.workspaceId,
      settings: {
        ...settings,
        mcpServers: [
          { id: "opengeni", name: "Opengeni", url: "http://localhost:8000/mcp" },
          { id: "files", name: "Files", url: "http://localhost:8000/mcp/files" },
          { id: "docs", name: "Document Search", url: "http://localhost:8000/mcp/docs" },
          {
            id: "team-search",
            name: "Team Search",
            url: "https://search.example.test/mcp",
          },
        ],
      },
    });

    const ids = new Set(catalog.items.map((item) => item.id));
    for (const nativeId of [
      "mcp:opengeni",
      "mcp:files",
      "mcp:docs",
      "api:github-app",
      "api:documents",
      "api:social",
      "api:scheduled-tasks",
    ]) {
      expect(ids.has(nativeId)).toBe(false);
    }
    // The workspace catalog projects installed Skills, not the available
    // library. Discovery must retain these artifacts without implicitly
    // installing or enabling them in a fresh workspace.
    for (const libraryId of ["terraform-style-guide", "social-media-marketing"]) {
      expect(ids.has(`skill:${libraryId}`)).toBe(false);
      const entry = listSkillLibraryEntries().find((item) => item.id === libraryId);
      expect(entry).toBeDefined();
      const loaded = loadSkillLibrarySkill(libraryId, entry!.version);
      expect(loaded.entry.contentSha256).toBe(entry!.contentSha256);
      expect(
        loaded.skill.files.some((file) => file.path === "SKILL.md" && file.content.length > 0),
      ).toBe(true);
    }
    expect(catalog.items.find((item) => item.id === "mcp:team-search")).toMatchObject({
      source: "configured",
      enabled: true,
      enabledReason: "managed by deployment",
      lifecycle: {
        status: "managed",
        readiness: "ready",
        managedBy: "deployment",
      },
      actions: ["inspect"],
    });
  });

  test("publishes X and Reddit as multi-account provider integrations with truthful state", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const disconnectedCatalog = await buildCapabilityCatalog({
      db,
      workspaceId: workspace.workspaceId,
      settings,
    });
    expect(disconnectedCatalog.items.find((item) => item.id === "api:x")).toMatchObject({
      kind: "api",
      surfaceType: "provider_integration",
      enabled: false,
      lifecycle: { status: "available", readiness: "setup_required", managedBy: null },
      metadata: {
        providerAdapter: "social",
        provider: "x",
        connectionCounts: { connected: 0, needsReauth: 0, disabled: 0, total: 0 },
      },
      tools: [{ kind: "mcp", id: "opengeni" }],
    });
    expect(disconnectedCatalog.items.find((item) => item.id === "api:reddit")).toMatchObject({
      surfaceType: "provider_integration",
      enabled: false,
      metadata: { providerAdapter: "social", provider: "reddit" },
    });

    const connected = await createSocialConnection(db, {
      ...workspace,
      provider: "x",
      accountHandle: "opengeni",
      externalAccountId: "x-opengeni",
      status: "connected",
      scopes: ["tweet.read", "users.read"],
    });
    const needsReauth = await createSocialConnection(db, {
      ...workspace,
      provider: "x",
      accountHandle: "opengeni_support",
      externalAccountId: "x-opengeni-support",
      status: "needs_reauth",
      scopes: ["tweet.read", "users.read"],
    });
    const disabled = await createSocialConnection(db, {
      ...workspace,
      provider: "x",
      accountHandle: "opengeni_archive",
      externalAccountId: "x-opengeni-archive",
      status: "disabled",
      scopes: ["tweet.read", "users.read"],
    });
    const connectedCatalog = await buildCapabilityCatalog({
      db,
      workspaceId: workspace.workspaceId,
      settings,
    });
    expect(connectedCatalog.items.find((item) => item.id === "api:x")).toMatchObject({
      // Connections own account state. The browseable Integration Definition
      // must not become a second, generic enablement authority.
      enabled: false,
      enabledReason: null,
      lifecycle: { status: "needs_attention", readiness: "attention", managedBy: null },
      actions: ["repair", "connect", "disconnect", "inspect"],
      metadata: {
        connectionCounts: { connected: 1, needsReauth: 1, disabled: 1, total: 3 },
      },
    });
    const projected = JSON.stringify(connectedCatalog);
    expect(projected).not.toContain(connected.id);
    expect(projected).not.toContain(needsReauth.id);
    expect(projected).not.toContain(disabled.id);
  });

  test("resolves Alice's generic ref and never persists or projects a personal UUID", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const capabilityId = `mcp:subject-generic-${crypto.randomUUID()}`;
    await createMcpCapability(workspace, capabilityId);
    const alice = await createConnection(db, {
      ...workspace,
      subjectId: "subject-alice",
      providerDomain: "slack.com",
      kind: "oauth2",
      credentialEncrypted: encryptedFixture(),
    });
    const bob = await createConnection(db, {
      ...workspace,
      subjectId: "subject-bob",
      providerDomain: "slack.com",
      kind: "oauth2",
      credentialEncrypted: encryptedFixture(),
    });

    await enableCapability({
      db,
      grant: grant(workspace, "subject-alice"),
      ...workspace,
      settings,
      capabilityId,
      payload: {
        config: {},
        metadata: {},
        headers: {},
        connectionRef: {
          providerDomain: "slack.com",
          subjectScope: "subject",
        },
      },
    });

    const installation = await getCapabilityInstallation(db, workspace.workspaceId, capabilityId);
    expect(installation?.config.connectionRef).toEqual({
      providerDomain: "slack.com",
      kind: "oauth2",
      subjectScope: "subject",
    });
    const servers = await listEnabledMcpCapabilityServers(db, workspace.workspaceId);
    expect(servers.find((server) => server.capabilityId === capabilityId)?.connectionRef).toEqual({
      providerDomain: "slack.com",
      kind: "oauth2",
      subjectScope: "subject",
    });
    const catalog = await buildCapabilityCatalog({
      db,
      workspaceId: workspace.workspaceId,
      settings,
    });
    expect(catalog.items.find((item) => item.id === "mcp:personal-slack")).toBeUndefined();
    expect(catalog.items.find((item) => item.id === capabilityId)?.connectionRef).toEqual({
      providerDomain: "slack.com",
      kind: "oauth2",
      subjectScope: "subject",
    });
    const projected = JSON.stringify({ installation, servers, catalog });
    expect(projected).not.toContain(alice.id);
    expect(projected).not.toContain(bob.id);
  });

  test("rejects opaque and UUID-shaped retired host capability bindings", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const cases = [
      {
        suffix: "opaque-workspace",
        connectionRef: {
          authoritySource: "host" as const,
          connectionId: "cloudgeni-capability",
          providerDomain: "cloudgeni.example",
          kind: "delegated" as const,
          subjectScope: "workspace" as const,
        },
      },
      {
        suffix: "uuid-subject",
        connectionRef: {
          authoritySource: "host" as const,
          connectionId: "11111111-1111-4111-8111-111111111111",
          providerDomain: "cloudgeni.example",
          kind: "delegated" as const,
          subjectScope: "subject" as const,
        },
      },
    ];

    for (const testCase of cases) {
      const capabilityId = `mcp:host-${testCase.suffix}-${crypto.randomUUID()}`;
      await createMcpCapability(workspace, capabilityId, {
        endpointUrl: `https://${testCase.suffix}.example.test/mcp`,
      });
      await expect(
        enableCapability({
          db,
          grant: grant(workspace, "subject-alice"),
          ...workspace,
          settings,
          capabilityId,
          payload: {
            config: {},
            metadata: {},
            headers: {},
            connectionRef: testCase.connectionRef,
          },
        }),
      ).rejects.toThrow(/host-owned MCP connection refs are no longer supported/);
      const servers = await listEnabledMcpCapabilityServers(db, workspace.workspaceId);
      expect(servers.find((server) => server.capabilityId === capabilityId)).toBeUndefined();
    }
  });

  test("an explicitly workspace-scoped Slack MCP installation is runnable", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const capabilityId = `mcp:legacy-workspace-slack-${crypto.randomUUID()}`;
    await createMcpCapability(workspace, capabilityId);
    const legacy = await createConnection(db, {
      ...workspace,
      subjectId: null,
      providerDomain: "slack.com",
      kind: "oauth2",
      credentialEncrypted: encryptedFixture(),
    });
    await enableCapabilityInstallation(db, {
      ...workspace,
      capabilityId,
      kind: "mcp",
      config: {
        connectionRef: {
          providerDomain: "slack.com",
          kind: "oauth2",
          subjectScope: "workspace",
          connectionId: legacy.id,
        },
      },
      metadata: { mcpConnectivity: { status: "ok" } },
    });

    const installation = await getCapabilityInstallation(db, workspace.workspaceId, capabilityId);
    expect(installation?.status).toBe("active");

    const servers = await listEnabledMcpCapabilityServers(db, workspace.workspaceId);
    expect(
      servers.find((server) => server.capabilityId === capabilityId)?.connectionRef?.subjectScope,
    ).toBe("workspace");
    const catalog = await buildCapabilityCatalog({
      db,
      workspaceId: workspace.workspaceId,
      settings,
    });
    const entry = catalog.items.find((item) => item.id === capabilityId);
    expect(entry?.enabled).toBe(true);
    expect(entry?.runtime.available).toBe(true);
    expect(entry?.actions).toContain("disconnect");
  });

  test("Gmail enables only an exact personal-owned connection and preserves legacy shared rows", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    await addConnectionOwner(workspace, "subject-alice");
    const capabilityId = `mcp:gmail-personal-${crypto.randomUUID()}`;
    await createMcpCapability(workspace, capabilityId, {
      endpointUrl: "https://gmailmcp.googleapis.com/mcp/v1",
      metadata: { defaultConnectionOwnership: "personal" },
    });
    const alice = await createConnection(db, {
      ...workspace,
      subjectId: "subject-alice",
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2",
      grantedScopes: gmailGrantedScopes,
      credentialEncrypted: encryptedFixture(),
    });
    const sharedConnection = await createConnection(db, {
      ...workspace,
      subjectId: null,
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2",
      credentialEncrypted: encryptedFixture(),
    });
    expect(alice.authorityId).toBeTruthy();

    for (const credentials of [
      {
        connectionRef: {
          connectionId: sharedConnection.id,
          providerDomain: "gmailmcp.googleapis.com",
          kind: "oauth2" as const,
          subjectScope: "workspace" as const,
        },
      },
      {
        connectionRef: {
          connectionId: sharedConnection.id,
          providerDomain: "gmailmcp.googleapis.com",
          kind: "oauth2" as const,
        },
      },
      { headers: { authorization: "Bearer synthetic" } },
      {
        headers: { authorization: "Bearer synthetic" },
        connectionRef: {
          connectionId: alice.id,
          providerDomain: "gmailmcp.googleapis.com",
          kind: "oauth2" as const,
          subjectScope: "subject" as const,
        },
      },
      {},
    ]) {
      await expect(
        enableCapability({
          db,
          grant: grant(workspace, "subject-alice"),
          ...workspace,
          settings,
          capabilityId,
          probeMcpServer: async () => {
            throw new Error("Gmail admission must precede provider probing");
          },
          payload: { config: {}, metadata: {}, headers: {}, ...credentials },
        }),
      ).rejects.toThrow("personal-owned connection reference");
    }
    expect(
      await getConnectionMetadata(db, workspace.workspaceId, sharedConnection.id, "subject-alice"),
    ).toEqual(sharedConnection);

    // Each person signs in to their own Gmail: someone who has not connected
    // their own account can still turn it on, and no account is recorded.
    const turnedOn = await enableCapability({
      db,
      grant: grant(workspace, "subject-bob"),
      ...workspace,
      settings,
      capabilityId,
      probeMcpServer: async () => {
        throw new Error("a per-person OAuth server is not probed without a person's account");
      },
      payload: {
        config: {},
        metadata: {},
        headers: {},
        connectionRef: {
          providerDomain: "gmailmcp.googleapis.com",
          kind: "oauth2",
          subjectScope: "subject",
        },
      },
    });
    expect(turnedOn.config.connectionRef).toEqual({
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2",
      subjectScope: "subject",
    });

    await enableCapability({
      db,
      grant: grant(workspace, "subject-alice"),
      ...workspace,
      settings,
      capabilityId,
      payload: {
        config: {},
        metadata: {},
        headers: {},
        connectionRef: {
          providerDomain: "gmailmcp.googleapis.com",
          kind: "oauth2",
          subjectScope: "subject",
        },
      },
    });
    const installation = await getCapabilityInstallation(db, workspace.workspaceId, capabilityId);
    expect(installation?.config.connectionRef).toEqual({
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2",
      subjectScope: "subject",
    });
    expect(JSON.stringify(installation)).not.toContain(alice.id);
    expect(JSON.stringify(installation)).not.toContain(sharedConnection.id);
    // Tool discovery must use the same reviewed REST bridge as execution. The
    // fixture has no usable OAuth token and cannot probe Google's hosted MCP.
    const permissions = await getConnectorToolPermissions({
      db,
      settings,
      workspaceId: workspace.workspaceId,
      grant: grant(workspace, "subject-alice"),
      capabilityId,
      personalOwnerVerified: true,
    });
    expect(permissions.discoveryError).toBeNull();
    expect(permissions.connectionId).toBe(alice.id);
    expect(permissions.accounts.map((account) => account.connectionId)).toEqual([alice.id]);
    expect(permissions.tools.map((tool) => tool.name)).toContain("search_threads");
    expect(permissions.tools.map((tool) => tool.name)).toContain("send_message");
    const permissionInput = {
      db,
      settings,
      workspaceId: workspace.workspaceId,
      grant: {
        ...grant(workspace, "subject-alice"),
        permissions: ["capabilities:manage"],
      },
      capabilityId,
      personalOwnerVerified: true,
    };
    await expect(
      getConnectorToolPermissions({ ...permissionInput, connectionId: sharedConnection.id }),
    ).rejects.toThrow("Connect an account to manage its tool permissions");
    await expect(
      updateConnectorToolPermissions({
        ...permissionInput,
        payload: { connectionId: sharedConnection.id, target: "default", permission: "allow" },
      }),
    ).rejects.toThrow("Connect an account to manage its tool permissions");
    expect(
      await listConnectorToolPermissionPolicies(db, {
        ...workspace,
        connectionId: sharedConnection.id,
      }),
    ).toEqual([]);
    await updateConnectorToolPermissions({
      ...permissionInput,
      payload: {
        connectionId: alice.id,
        target: "default",
        permission: "block",
        expectedRevision: permissions.revision,
      },
    });
    expect((await getConnectorToolPermissions(permissionInput)).defaultPermission).toBe("block");
    await expect(
      getConnectorToolPermissions({
        db,
        settings,
        workspaceId: workspace.workspaceId,
        grant: grant(workspace, "subject-bob"),
        capabilityId,
        personalOwnerVerified: true,
      }),
    ).rejects.toThrow("Connect an account to manage its tool permissions");
  });

  test.each([
    { label: "missing", scopes: [], canSearch: false, canSend: false },
    {
      label: "readonly",
      scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      canSearch: true,
      canSend: false,
    },
    {
      label: "compose",
      scopes: ["https://www.googleapis.com/auth/gmail.compose"],
      canSearch: false,
      canSend: true,
    },
  ])(
    "Gmail discovery respects Alice's $label scopes without borrowing broader accounts",
    async ({ scopes, canSearch, canSend }) => {
      if (!available) throw new Error("Real PostgreSQL fixture required");
      const workspace = await freshWorkspace();
      await addConnectionOwner(workspace, "subject-alice");
      await addConnectionOwner(workspace, "subject-bob");
      const capabilityId = `mcp:gmail-scopes-${crypto.randomUUID()}`;
      await createMcpCapability(workspace, capabilityId, {
        endpointUrl: "https://gmailmcp.googleapis.com/mcp/v1",
        metadata: { defaultConnectionOwnership: "personal" },
      });
      const alice = await createConnection(db, {
        ...workspace,
        subjectId: "subject-alice",
        providerDomain: "gmailmcp.googleapis.com",
        kind: "oauth2",
        grantedScopes: scopes,
        credentialEncrypted: encryptedFixture(),
      });
      const bob = await createConnection(db, {
        ...workspace,
        subjectId: "subject-bob",
        providerDomain: "gmailmcp.googleapis.com",
        kind: "oauth2",
        grantedScopes: gmailGrantedScopes,
        credentialEncrypted: encryptedFixture(),
      });
      expect(alice.authorityId).toBeTruthy();
      expect(bob.authorityId).toBeTruthy();
      await createConnection(db, {
        ...workspace,
        subjectId: null,
        providerDomain: "gmailmcp.googleapis.com",
        kind: "oauth2",
        grantedScopes: gmailGrantedScopes,
        credentialEncrypted: encryptedFixture(),
      });
      await enableCapability({
        db,
        settings,
        ...workspace,
        grant: grant(workspace, "subject-alice"),
        capabilityId,
        payload: {
          config: {},
          metadata: {},
          headers: {},
          connectionRef: {
            providerDomain: "gmailmcp.googleapis.com",
            kind: "oauth2",
            subjectScope: "subject",
          },
        },
      });
      const input = {
        db,
        settings,
        workspaceId: workspace.workspaceId,
        capabilityId,
        personalOwnerVerified: true,
      };
      const alicePermissions = await getConnectorToolPermissions({
        ...input,
        grant: grant(workspace, "subject-alice"),
      });
      expect(alicePermissions.discoveryError).toBeNull();
      expect(alicePermissions.connectionId).toBe(alice.id);
      const aliceTools = new Set(alicePermissions.tools.map((tool) => tool.name));
      expect(aliceTools.has("search_threads")).toBe(canSearch);
      expect(aliceTools.has("send_message")).toBe(canSend);
      if (scopes.length === 0) expect(alicePermissions.tools).toEqual([]);

      const bobPermissions = await getConnectorToolPermissions({
        ...input,
        grant: grant(workspace, "subject-bob"),
      });
      expect(bobPermissions.discoveryError).toBeNull();
      expect(bobPermissions.connectionId).toBe(bob.id);
      expect(bobPermissions.tools.map((tool) => tool.name)).toContain("search_threads");
      expect(bobPermissions.tools.map((tool) => tool.name)).toContain("send_message");
      await expect(
        getConnectorToolPermissions({
          ...input,
          grant: grant(workspace, "subject-alice"),
          personalOwnerVerified: false,
        }),
      ).rejects.toThrow("authenticated connection owner");
    },
  );

  test("an admin turns on an each-person-signs-in custom OAuth MCP without an account of their own", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const capabilityId = `mcp:custom-per-person-${crypto.randomUUID()}`;
    await createMcpCapability(workspace, capabilityId, {
      endpointUrl: "https://mcp.per-person.example/mcp",
      authModel: null,
    });
    const perPerson = (providerDomain: string, subjectScope: "subject" | "workspace") => ({
      config: {},
      metadata: {},
      headers: {},
      connectionRef: { providerDomain, kind: "oauth2" as const, subjectScope },
    });
    const noProbe = async () => {
      throw new Error("an OAuth-protected server answers 401 to an anonymous probe");
    };
    const admin = grant(workspace, "subject-admin");

    // Another provider's accounts never become this server's accounts, and a
    // shared reference still needs the shared account. A reference that picks
    // accounts or resources is not a plain per-person one.
    const own = perPerson("mcp.per-person.example", "subject");
    for (const payload of [
      perPerson("github.com", "subject"),
      perPerson("mcp.per-person.example", "workspace"),
      { ...own, connectionRef: { ...own.connectionRef, accountSelection: "all_eligible" } },
      {
        ...own,
        connectionRef: {
          ...own.connectionRef,
          selectedResources: [{ id: "one", kind: "repository" }],
        },
      },
    ])
      await expect(
        enableCapability({
          db,
          grant: admin,
          ...workspace,
          settings,
          capabilityId,
          probeMcpServer: noProbe,
          payload: payload as never,
        }),
      ).rejects.toThrow("visible active connection");
    expect(await getCapabilityInstallation(db, workspace.workspaceId, capabilityId)).toBeNull();

    // Members still cannot turn on a custom server, and are told what to do.
    await expect(
      enableCapability({
        db,
        grant: grant(workspace, "subject-member"),
        personalSetup: true,
        ...workspace,
        settings,
        capabilityId,
        probeMcpServer: noProbe,
        payload: perPerson("mcp.per-person.example", "subject"),
      }),
    ).rejects.toThrow(
      `Only an admin can turn on ${capabilityId}. Ask an admin to turn it on first, then connect your account.`,
    );
    expect(await getCapabilityInstallation(db, workspace.workspaceId, capabilityId)).toBeNull();

    const installation = await enableCapability({
      db,
      grant: admin,
      ...workspace,
      settings,
      capabilityId,
      probeMcpServer: noProbe,
      payload: perPerson("MCP.Per-Person.example", "subject"),
    });
    expect(installation.status).toBe("active");
    // Stored the way each person's sign-in records the provider.
    expect(installation.config.connectionRef).toEqual({
      providerDomain: "mcp.per-person.example",
      kind: "oauth2",
      subjectScope: "subject",
    });
    expect((installation.metadata.mcpConnectivity as { status?: string } | undefined)?.status).toBe(
      "auth_deferred",
    );

    // Each member then connects their own account; it is theirs alone and
    // binds when they use the server.
    const member = await createConnection(db, {
      ...workspace,
      subjectId: "subject-member",
      providerDomain: "mcp.per-person.example",
      kind: "oauth2",
      credentialEncrypted: encryptedFixture(),
    });
    const servers = await listEnabledMcpCapabilityServers(db, workspace.workspaceId);
    const server = servers.find((entry) => entry.capabilityId === capabilityId)!;
    expect(server.connectionRef).toEqual({
      providerDomain: "mcp.per-person.example",
      kind: "oauth2",
      subjectScope: "subject",
    });
    expect(JSON.stringify(servers)).not.toContain(member.id);
    const ownAccount = { ...member, authorityId: crypto.randomUUID() };
    const bind = (subjectId: string) =>
      mcpAccountBindingsFromVisibleConnections({
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId,
        servers: [server],
        connections: [ownAccount],
      }).map((binding) => binding.connectionId);
    expect(bind("subject-member")).toEqual([member.id]);
    expect(bind("subject-admin")).toEqual([]);
  });

  test("hosted Slack MCP respects explicit connection ownership", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const capabilityId = `mcp:slack-personal-${crypto.randomUUID()}`;
    await createMcpCapability(workspace, capabilityId, {
      endpointUrl: "https://mcp.slack.com/mcp",
    });
    const legacyShared = await createConnection(db, {
      ...workspace,
      subjectId: null,
      providerDomain: "slack.com",
      kind: "oauth2",
      credentialEncrypted: encryptedFixture(),
      metadata: { mcpUrl: "https://mcp.slack.com/mcp" },
    });
    await createConnection(db, {
      ...workspace,
      subjectId: "subject-alice",
      providerDomain: "slack.com",
      kind: "oauth2",
      credentialEncrypted: encryptedFixture(),
      metadata: { mcpUrl: "https://mcp.slack.com/mcp" },
    });

    for (const connectionRef of [
      {
        connectionId: legacyShared.id,
        providerDomain: "slack.com",
        kind: "oauth2" as const,
        subjectScope: "workspace" as const,
      },
    ]) {
      await enableCapability({
        db,
        grant: grant(workspace, "subject-alice"),
        ...workspace,
        settings,
        capabilityId,
        payload: { config: {}, metadata: {}, headers: {}, connectionRef },
      });
    }

    await enableCapability({
      db,
      grant: grant(workspace, "subject-alice"),
      ...workspace,
      settings,
      capabilityId,
      payload: {
        config: {},
        metadata: {},
        headers: {},
        connectionRef: { providerDomain: "slack.com", kind: "oauth2", subjectScope: "subject" },
      },
    });
    expect(
      (await getCapabilityInstallation(db, workspace.workspaceId, capabilityId))?.config
        .connectionRef,
    ).toEqual({ providerDomain: "slack.com", kind: "oauth2", subjectScope: "subject" });
  });

  test("rejects cross-subject and workspace misuse while preserving shared app-install refs", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const personalCapabilityId = `mcp:subject-explicit-${crypto.randomUUID()}`;
    const sharedCapabilityId = `mcp:workspace-explicit-${crypto.randomUUID()}`;
    // Ownership checks apply independently of the provider endpoint.
    await createMcpCapability(workspace, personalCapabilityId, {
      endpointUrl: "https://mcp.example.test/personal",
    });
    await createMcpCapability(workspace, sharedCapabilityId, {
      endpointUrl: "https://mcp.example.test/shared",
    });
    const alice = await createConnection(db, {
      ...workspace,
      subjectId: "subject-alice",
      providerDomain: "slack.com",
      kind: "oauth2",
      credentialEncrypted: encryptedFixture(),
    });
    const sharedBot = await createConnection(db, {
      ...workspace,
      subjectId: null,
      providerDomain: "slack.com",
      kind: "app_install",
      credentialEncrypted: encryptedFixture(),
    });

    const personalPayload = {
      config: {},
      metadata: {},
      headers: {},
      connectionRef: {
        connectionId: alice.id,
        providerDomain: "slack.com",
        kind: "oauth2" as const,
        subjectScope: "subject" as const,
      },
    };
    await expect(
      enableCapability({
        db,
        grant: grant(workspace, "subject-bob"),
        ...workspace,
        settings,
        capabilityId: personalCapabilityId,
        payload: personalPayload,
      }),
    ).rejects.toThrow("visible active connection");
    await expect(
      enableCapability({
        db,
        grant: grant(workspace, "subject-alice"),
        ...workspace,
        settings,
        capabilityId: personalCapabilityId,
        payload: {
          ...personalPayload,
          connectionRef: { ...personalPayload.connectionRef, subjectScope: "workspace" },
        },
      }),
    ).rejects.toThrow("workspace-owned connection");

    await enableCapability({
      db,
      grant: grant(workspace, "subject-alice"),
      ...workspace,
      settings,
      capabilityId: personalCapabilityId,
      payload: personalPayload,
    });
    expect(
      (await getCapabilityInstallation(db, workspace.workspaceId, personalCapabilityId))?.config
        .connectionRef,
    ).toEqual({
      providerDomain: "slack.com",
      kind: "oauth2",
      subjectScope: "subject",
    });

    await enableCapability({
      db,
      grant: grant(workspace, "subject-alice"),
      ...workspace,
      settings,
      capabilityId: sharedCapabilityId,
      payload: {
        config: {},
        metadata: {},
        headers: {},
        connectionRef: {
          connectionId: sharedBot.id,
          providerDomain: "slack.com",
          kind: "app_install",
          subjectScope: "workspace",
        },
      },
    });
    expect(
      (await getCapabilityInstallation(db, workspace.workspaceId, sharedCapabilityId))?.config
        .connectionRef,
    ).toEqual({
      connectionId: sharedBot.id,
      providerDomain: "slack.com",
      kind: "app_install",
      subjectScope: "workspace",
    });
  });
  test("session-page policy resolves current workspace defaults and installations together", async () => {
    if (!available) throw new Error("Real PostgreSQL fixture required");
    const workspace = await freshWorkspace();
    const otherWorkspace = await freshWorkspace();
    const policySettings = {
      ...settings,
      mcpServers: ["opengeni", "docs", "example"].map((id) => ({
        id,
        url: `https://${id}.example.test/mcp`,
        cacheToolsList: false,
      })),
    };
    const capabilityId = `mcp:policy-${crypto.randomUUID()}`;
    await createMcpCapability(workspace, capabilityId, {
      endpointUrl: "https://connector.example.test/mcp",
      authModel: null,
    });
    await enableCapabilityInstallation(db, {
      ...workspace,
      capabilityId,
      kind: "mcp",
      metadata: { mcpConnectivity: { status: "ok" } },
    });
    const runtimeId = (await listEnabledMcpCapabilityServers(db, workspace.workspaceId))[0]!.id;
    await updateWorkspaceSettings(db, workspace.workspaceId, {
      sessionToolDefaults: {
        mcpServerIds: ["example", "removed"],
        inheritConnectedMcpServers: false,
      },
    });
    const read = (workspaceId: string) =>
      workspaceSessionToolPolicyContext(db, workspaceId, policySettings, "subject-alice");
    expect(await read(workspace.workspaceId)).toEqual({
      workspaceServerIds: ["docs", "example", runtimeId, "opengeni"].sort(),
      workspaceDefaultServerIds: ["example"],
    });
    expect(await read(otherWorkspace.workspaceId)).toEqual({
      workspaceServerIds: ["docs", "example", "opengeni"],
      workspaceDefaultServerIds: ["docs", "example"],
    });
    await disableCapabilityInstallation(db, workspace.workspaceId, capabilityId);
    await updateWorkspaceSettings(db, workspace.workspaceId, {
      sessionToolDefaults: { mcpServerIds: ["docs"], inheritConnectedMcpServers: false },
    });
    expect(await read(workspace.workspaceId)).toEqual({
      workspaceServerIds: ["docs", "example", "opengeni"],
      workspaceDefaultServerIds: ["docs"],
    });
  });
});
