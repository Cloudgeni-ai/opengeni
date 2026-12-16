import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { getConnectorToolPermissions, updateConnectorToolPermissions } from "@opengeni/core";
import { sql } from "drizzle-orm";
import postgres from "postgres";

import {
  ApiIntegrationInstallationVersionConflictError,
  bootstrapWorkspace,
  configureIntegrationFacet,
  createConnection,
  createDb,
  deleteWorkspace,
  grantWorkspaceAccess,
  getApiIntegrationUninstallPreview,
  getApiIntegrationReconciliationSnapshot,
  getConnectionMetadata,
  installApiIntegration,
  IntegrationChangeRequiresAdminError,
  IntegrationFacetBindingOwnershipConflictError,
  IntegrationFacetBindingVersionConflictError,
  IntegrationFacetConfigError,
  IntegrationFacetNotFoundError,
  IntegrationFacetOperationIdempotencyError,
  listIntegrationInstanceFacets,
  listInstalledApiIntegrations,
  removeIntegrationFacet,
  setIntegrationFacetLifecycle,
  uninstallApiIntegration,
  withWorkspaceSubjectRls,
  type DbClient,
  type InstallApiIntegrationInput,
} from "../src";
import { migrate } from "../src/migrate";

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let available = true;
let first: Awaited<ReturnType<typeof bootstrapWorkspace>>["workspaceGrants"][number];
let second: Awaited<ReturnType<typeof bootstrapWorkspace>>["workspaceGrants"][number];

beforeAll(async () => {
  const adminUrl = process.env.OPENGENI_API_INTEGRATIONS_TEST_POSTGRES_ADMIN_URL;
  const appUrl = process.env.OPENGENI_API_INTEGRATIONS_TEST_POSTGRES_APP_URL;
  if ((adminUrl && !appUrl) || (!adminUrl && appUrl)) {
    throw new Error(
      "OPENGENI_API_INTEGRATIONS_TEST_POSTGRES_ADMIN_URL and OPENGENI_API_INTEGRATIONS_TEST_POSTGRES_APP_URL must be set together",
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
    shared = await acquireSharedTestDatabase("api-integrations");
  }
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1")
      throw new Error("Real database required for API integration verification");
    available = false;
    console.warn("[api-integrations] docker unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
  first = (
    await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `api-integration-account-${crypto.randomUUID()}`,
      accountName: "API Integration account",
      workspaceExternalSource: "test",
      workspaceExternalId: `api-integration-workspace-${crypto.randomUUID()}`,
      workspaceName: "API Integration workspace",
      subjectId: "user:api-integration-owner",
    })
  ).workspaceGrants[0]!;
  second = (
    await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `api-integration-foreign-account-${crypto.randomUUID()}`,
      accountName: "Foreign API account",
      workspaceExternalSource: "test",
      workspaceExternalId: `api-integration-foreign-workspace-${crypto.randomUUID()}`,
      workspaceName: "Foreign API workspace",
      subjectId: "user:api-integration-foreign",
    })
  ).workspaceGrants[0]!;
}, 180_000);

afterAll(async () => {
  if (client && first?.workspaceId)
    await deleteWorkspace(client.db, first.workspaceId).catch(() => undefined);
  if (client && second?.workspaceId)
    await deleteWorkspace(client.db, second.workspaceId).catch(() => undefined);
  await client?.close();
  await shared?.release();
}, 60_000);

function integrationInput(connectionId?: string, suffix = "inventory"): InstallApiIntegrationInput {
  return {
    accountId: first.accountId,
    workspaceId: first.workspaceId,
    subjectId: first.subjectId,
    capabilityId: `api:${suffix}`,
    pluginKey: `integration/${suffix}`,
    serverId: `${suffix.replaceAll("-", "_")}_api`,
    name: "Inventory API",
    description: "Read and update inventory.",
    category: "operations",
    tags: ["inventory", "openapi"],
    definitionId: suffix,
    definitionProvenance: "workspace",
    providerDomain: "inventory.example.com",
    protocol: "openapi",
    baseUrl: "https://inventory.example.com/v1/",
    sourceUrl: "https://inventory.example.com/openapi.json",
    authScheme: connectionId
      ? { kind: "api_key", carrier: "header", name: "Authorization" }
      : { kind: "none" },
    ...(connectionId ? { connectionId } : {}),
    requiredScopes: connectionId ? ["inventory.read", "inventory.write"] : [],
    ownership: "workspace",
    revision: {
      id: "openapi:111111111111111111111111",
      protocol: "openapi",
      definitionId: suffix,
      contentSha256: "1".repeat(64),
      source: { url: "https://inventory.example.com/openapi.json" },
      title: "Inventory API",
      tools: [
        {
          id: "list_items",
          operationKey: "listItems",
          name: "List items",
          description: "List inventory items.",
          inputSchema: { type: "object", properties: {} },
          safety: "read",
          approvalMode: "never",
          deprecated: false,
        },
        {
          id: "update_item",
          operationKey: "updateItem",
          name: "Update item",
          description: "Update an inventory item.",
          inputSchema: { type: "object", properties: { id: { type: "string" } } },
          safety: "write",
          approvalMode: "ask",
          deprecated: false,
        },
      ],
      bindings: {
        list_items: {
          method: "get",
          pathTemplate: "/items",
          serverUrl: "https://inventory.example.com/v1/",
          parameters: [],
        },
        update_item: {
          method: "patch",
          pathTemplate: "/items/{id}",
          serverUrl: "https://inventory.example.com/v1/",
          parameters: [],
        },
      },
    },
  };
}

async function removePolicyFixtureInstallation(installed: {
  capabilityId: string;
  instanceKey: string;
}) {
  if (!client) throw new Error("API integration fixture unavailable");
  const preview = await getApiIntegrationUninstallPreview(
    client.db,
    first.workspaceId,
    first.subjectId,
    installed.capabilityId,
    installed.instanceKey,
  );
  if (preview.installed)
    await uninstallApiIntegration(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      subjectId: first.subjectId,
      capabilityId: installed.capabilityId,
      instanceKey: installed.instanceKey,
      expectedInstallationVersion: preview.installationVersion!,
      expectedInstanceVersion: preview.instanceVersion!,
    });
}

describe("API Integration persistence", () => {
  test("a workspace with no plugin installation lists none without planning the runtime join", async () => {
    if (!available || !client) return;
    const empty = (
      await bootstrapWorkspace(client.db, {
        accountExternalSource: "test",
        accountExternalId: `api-integration-empty-account-${crypto.randomUUID()}`,
        accountName: "Empty API account",
        workspaceExternalSource: "test",
        workspaceExternalId: `api-integration-empty-workspace-${crypto.randomUUID()}`,
        workspaceName: "Empty API workspace",
        subjectId: "user:api-integration-empty",
      })
    ).workspaceGrants[0]!;
    const driver = (client.db as unknown as { $client: postgres.Sql }).$client;
    const previous = driver.options.debug;
    const statements: string[] = [];
    driver.options.debug = (_connection, query) => statements.push(query);
    try {
      expect(await listInstalledApiIntegrations(client.db, empty.workspaceId)).toEqual([]);
      expect(
        await listInstalledApiIntegrations(
          client.db,
          empty.workspaceId,
          "user:api-integration-empty",
        ),
      ).toEqual([]);
    } finally {
      driver.options.debug = previous;
      await deleteWorkspace(client.db, empty.workspaceId).catch(() => undefined);
    }
    // The eleven-table join costs tens of milliseconds to plan per call.
    expect(statements.filter((query) => query.includes('"capability_api_facets"'))).toEqual([]);
  });

  test("edits and cosmetic revisions preserve choices; changed effects and explicit resets restore recommendations", async () => {
    if (!available || !client) return;
    const input = integrationInput(undefined, `approval-preservation-${crypto.randomUUID()}`);
    const installed = await installApiIntegration(client.db, {
      ...input,
      autoApprovedTools: ["update_item"],
    });
    const read = async () =>
      (await listInstalledApiIntegrations(client!.db, first.workspaceId)).find(
        (row) => row.capabilityId === input.capabilityId,
      )!;
    const update = async (next: InstallApiIntegrationInput) =>
      await installApiIntegration(client!.db, {
        ...next,
        expectedInstanceVersion: (await read()).instanceVersion,
      });
    const permissionInput = {
      db: client.db,
      settings: testSettings(),
      workspaceId: first.workspaceId,
      grant: { ...first, principalKind: "human_session" as const },
      capabilityId: input.capabilityId,
      personalOwnerVerified: true,
    };
    try {
      expect((await read()).requireApproval).toEqual([]);
      await update({ ...input, displayName: "Renamed inventory" });
      expect((await read()).requireApproval).toEqual([]);
      const revised = {
        ...input,
        revision: {
          ...input.revision,
          id: `openapi:${"3".repeat(24)}`,
          contentSha256: "3".repeat(64),
          title: "New catalog title",
          tools: input.revision.tools.map((tool) => ({
            ...tool,
            description: "Clearer documentation",
          })),
        },
      };
      await update(revised);
      expect((await read()).requireApproval).toEqual([]);
      const permissions = await getConnectorToolPermissions(permissionInput);
      expect(permissions.tools.find((tool) => tool.name === "update_item")?.permission).toBe(
        "allow",
      );
      await updateConnectorToolPermissions({
        ...permissionInput,
        payload: {
          connectionId: permissions.connectionId,
          target: "tools",
          toolNames: ["update_item"],
          permission: "allow",
          expectedRevision: permissions.revision,
        },
      });
      const changed = {
        ...revised,
        revision: {
          ...revised.revision,
          id: `openapi:${"4".repeat(24)}`,
          contentSha256: "4".repeat(64),
          tools: revised.revision.tools.map((tool) =>
            tool.id === "update_item"
              ? {
                  ...tool,
                  inputSchema: { type: "object", properties: { all: { type: "boolean" } } },
                }
              : tool,
          ),
        },
      };
      await update(changed);
      expect((await read()).requireApproval).toEqual(["update_item"]);
      expect(
        (await getConnectorToolPermissions(permissionInput)).tools.find(
          (tool) => tool.name === "update_item",
        )?.permission,
      ).toBe("ask");
      expect(
        (await getConnectorToolPermissions(permissionInput)).tools.find(
          (tool) => tool.name === "update_item",
        )?.resetReason,
      ).toBe("operation_changed");
      await update({ ...changed, autoApprovedTools: ["update_item"] });
      expect((await read()).requireApproval).toEqual([]);
      expect(
        (await getConnectorToolPermissions(permissionInput)).tools.find(
          (tool) => tool.name === "update_item",
        )?.permission,
      ).toBe("allow");
      expect(
        (await getConnectorToolPermissions(permissionInput)).tools.find(
          (tool) => tool.name === "update_item",
        )?.resetReason,
      ).toBeUndefined();
      await update({ ...changed, autoApprovedTools: [] });
      expect((await read()).requireApproval).toEqual(["update_item"]);
      expect(
        (await getConnectorToolPermissions(permissionInput)).tools.find(
          (tool) => tool.name === "update_item",
        )?.permission,
      ).toBe("ask");
    } finally {
      await removePolicyFixtureInstallation(installed);
    }
  });
  test("a stored reconciliation snapshot cannot restore subsequently removed authority", async () => {
    if (!client || !shared) throw new Error("Snapshot regression requires PostgreSQL");
    for (const change of ["owner", "disabled", "tools"] as const) {
      const input = integrationInput(undefined, `snapshot-${change}-${crypto.randomUUID()}`);
      const installed = await installApiIntegration(client.db, input);
      try {
        const snapshot = await getApiIntegrationReconciliationSnapshot(client.db, {
          accountId: first.accountId,
          workspaceId: first.workspaceId,
          subjectId: first.subjectId,
          source: { kind: "openapi", url: input.sourceUrl! },
          expectedRevisionId: input.revision.id,
          expectedContentSha256: input.revision.contentSha256,
        });
        expect(snapshot?.runtime.instanceId).toBe(installed.instanceId);
        await shared.admin`insert into organization_integration_policies (account_id, mode, allowed_integration_keys, revision)
          values (${first.accountId}, 'restricted', '[]'::jsonb, 1)`;
        // Simulate another committed lifecycle writer after the read-only snapshot.
        if (change === "owner")
          await shared.admin`delete from integration_facet_binding_owners where binding_id = ${installed.instanceId} and owner_kind = 'direct'`;
        else if (change === "disabled")
          await shared.admin`update integration_facet_bindings set status = 'disabled', version = version + 1 where id = ${installed.instanceId}`;
        else
          await shared.admin`update integration_facet_bindings set config = jsonb_set(config, '{allowedTools}', '["list_items"]'::jsonb), version = version + 1 where id = ${installed.instanceId}`;
        await expect(installApiIntegration(client.db, input)).rejects.toThrow(
          "organization policy",
        );
        const [binding] =
          await shared.admin`select status, config from integration_facet_bindings where id = ${installed.instanceId}`;
        if (change === "owner") {
          const owners =
            await shared.admin`select id from integration_facet_binding_owners where binding_id = ${installed.instanceId} and owner_kind = 'direct'`;
          expect(owners).toHaveLength(0);
        } else if (change === "disabled") expect(binding!.status).toBe("disabled");
        else expect(binding!.config.allowedTools).toEqual(["list_items"]);
      } finally {
        await shared.admin`delete from organization_integration_policies where account_id = ${first.accountId}`;
        // Restore only fixture state so the normal exact-target uninstaller can clean up.
        if (change === "owner")
          await shared.admin`insert into integration_facet_binding_owners (account_id, workspace_id, binding_id, owner_kind, owner_id, removable) values (${first.accountId}, ${first.workspaceId}, ${installed.instanceId}, 'direct', ${input.capabilityId}, true) on conflict do nothing`;
        if (change === "disabled")
          await shared.admin`update integration_facet_bindings set status = 'active' where id = ${installed.instanceId}`;
        await removePolicyFixtureInstallation(installed);
      }
    }
  });
  test("restricted policy permits exact API reconciliation and tool reductions but no acquired authority", async () => {
    if (!client || !shared) throw new Error("API reconciliation regression requires PostgreSQL");
    const input = integrationInput(undefined, `reconcile-${crypto.randomUUID()}`);
    const installed = await installApiIntegration(client.db, input);
    const connection = await createConnection(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      subjectId: null,
      providerDomain: input.providerDomain,
      kind: "api_key",
      credentialEncrypted: "fixture-only",
      grantedScopes: [],
      metadata: {},
      createdBySubjectId: first.subjectId,
    });
    try {
      await shared.admin`insert into organization_integration_policies (account_id, mode, allowed_integration_keys, revision)
        values (${first.accountId}, 'restricted', '[]'::jsonb, 1)`;
      expect((await installApiIntegration(client.db, input)).instanceVersion).toBe(
        installed.instanceVersion,
      );
      const reduced = await installApiIntegration(client.db, {
        ...input,
        allowedTools: ["list_items"],
        expectedInstanceVersion: installed.instanceVersion,
      });
      expect(reduced.instanceVersion).toBe(installed.instanceVersion + 1);
      const renamed = await installApiIntegration(client.db, {
        ...input,
        allowedTools: ["list_items"],
        displayName: "Renamed fixture",
        expectedInstanceVersion: reduced.instanceVersion,
      });
      expect(renamed.displayName).toBe("Renamed fixture");
      for (const next of [
        { ...input, expectedInstanceVersion: renamed.instanceVersion },
        {
          ...input,
          allowedTools: ["list_items"],
          connectionId: connection.id,
          instanceKey: installed.instanceKey,
          expectedInstanceVersion: renamed.instanceVersion,
        },
        {
          ...input,
          allowedTools: ["list_items"],
          owner: { kind: "direct" as const, id: "new-owner", removable: true },
        },
        {
          ...input,
          revision: {
            ...input.revision,
            id: `openapi:${"2".repeat(24)}`,
            contentSha256: "2".repeat(64),
          },
          allowedTools: ["list_items"],
        },
      ]) {
        await expect(installApiIntegration(client.db, next)).rejects.toThrow("organization policy");
      }
      await shared.admin`update integration_facet_bindings
        set config = jsonb_set(config, '{requireApproval}', '["list_items"]'::jsonb)
        where id = ${renamed.instanceId}`;
      await expect(
        installApiIntegration(client.db, {
          ...input,
          allowedTools: ["list_items"],
          displayName: "Renamed fixture",
          expectedInstanceVersion: renamed.instanceVersion,
          autoApprovedTools: [],
        }),
      ).rejects.toThrow("organization policy");
      const current = (await listInstalledApiIntegrations(client.db, first.workspaceId)).find(
        (row) => row.capabilityId === input.capabilityId,
      )!;
      expect(current.allowedTools).toEqual(["list_items"]);
      expect(current.connectionRef).toBeNull();
      expect(current.instanceVersion).toBe(renamed.instanceVersion);
    } finally {
      await shared.admin`delete from organization_integration_policies where account_id = ${first.accountId}`;
      await removePolicyFixtureInstallation(installed);
    }
  });
  test("organization acquisition policy denies custom installation but preserves installed visibility", async () => {
    if (!client || !shared) throw new Error("Integration policy regression requires PostgreSQL");
    const input = integrationInput(undefined, `policy-${crypto.randomUUID()}`);
    const installed = await installApiIntegration(client.db, input);
    let allowed: Awaited<ReturnType<typeof installApiIntegration>> | null = null;
    try {
      await shared.admin`insert into organization_integration_policies (account_id, mode, allowed_integration_keys, revision)
        values (${first.accountId}, 'restricted', '[]'::jsonb, 1)`;
      await expect(
        installApiIntegration(
          client.db,
          integrationInput(undefined, `denied-${crypto.randomUUID()}`),
        ),
      ).rejects.toThrow("organization policy");
      expect(
        (await listInstalledApiIntegrations(client.db, first.workspaceId)).some(
          (item) => item.capabilityId === installed.capabilityId,
        ),
      ).toBe(true);
      await shared.admin`update organization_integration_policies set allowed_integration_keys = '["custom:openapi"]'::jsonb where account_id = ${first.accountId}`;
      allowed = await installApiIntegration(
        client.db,
        integrationInput(undefined, `allowed-${crypto.randomUUID()}`),
      );
      expect(allowed.capabilityId).toStartWith("api:allowed-");
    } finally {
      await shared.admin`delete from organization_integration_policies where account_id = ${first.accountId}`;
      await removePolicyFixtureInstallation(installed);
      if (allowed) await removePolicyFixtureInstallation(allowed);
    }
  });
  test("accepts provider-equivalent Google OIDC scope names", async () => {
    if (!available || !client) return;
    const ownerSubjectId = "user:api-integration-google-owner";
    const connection = await createConnection(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      subjectId: ownerSubjectId,
      providerDomain: "gmail.googleapis.com",
      kind: "oauth2",
      credentialEncrypted: "test-only-google-encrypted-bundle",
      grantedScopes: [
        "openid",
        "https://www.googleapis.com/auth/userinfo.email",
        "https://www.googleapis.com/auth/userinfo.profile",
        "https://mail.google.com/",
      ],
      createdBySubjectId: ownerSubjectId,
    });
    const base = integrationInput(connection.id, "gmail-scope-aliases");
    const input: InstallApiIntegrationInput = {
      ...base,
      subjectId: ownerSubjectId,
      ownership: "subject",
      providerDomain: "gmail.googleapis.com",
      baseUrl: "https://gmail.googleapis.com/",
      sourceUrl: "https://www.googleapis.com/discovery/v1/apis/gmail/v1/rest",
      authScheme: { kind: "oauth2" },
      requiredScopes: ["openid", "email", "profile", "https://mail.google.com/"],
      revision: {
        ...base.revision,
        source: { url: "https://www.googleapis.com/discovery/v1/apis/gmail/v1/rest" },
        bindings: Object.fromEntries(
          Object.entries(base.revision.bindings).map(([key, binding]) => [
            key,
            { ...binding, serverUrl: "https://gmail.googleapis.com/" },
          ]),
        ),
      },
    };

    const installed = await installApiIntegration(client.db, input);
    expect(installed).toMatchObject({ status: "installed" });
  }, 60_000);

  test("keeps personal runtime projection and removal exact-subject", async () => {
    if (!available || !client) return;
    const ownerSubjectId = "user:api-integration-personal-owner";
    const otherSubjectId = "user:api-integration-personal-other";
    const connection = await createConnection(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      subjectId: ownerSubjectId,
      providerDomain: "inventory.example.com",
      kind: "api_key",
      credentialEncrypted: "test-only-personal-encrypted-bundle",
      grantedScopes: ["inventory.read", "inventory.write"],
      createdBySubjectId: ownerSubjectId,
    });
    const input = {
      ...integrationInput(connection.id, "inventory-personal-subject"),
      subjectId: ownerSubjectId,
      ownership: "subject" as const,
    };
    const installed = await installApiIntegration(client.db, input);

    expect(
      await listInstalledApiIntegrations(client.db, first.workspaceId, ownerSubjectId),
    ).toEqual([expect.objectContaining({ instanceId: installed.instanceId })]);
    expect(
      await listInstalledApiIntegrations(client.db, first.workspaceId, otherSubjectId),
    ).toEqual([]);
    expect(await listInstalledApiIntegrations(client.db, first.workspaceId)).toEqual([]);
    expect(
      await getApiIntegrationUninstallPreview(
        client.db,
        first.workspaceId,
        otherSubjectId,
        input.capabilityId,
        installed.instanceKey,
      ),
    ).toMatchObject({ installed: false, installationVersion: null, instanceVersion: null });
    expect(
      await uninstallApiIntegration(client.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        subjectId: otherSubjectId,
        capabilityId: input.capabilityId,
        instanceKey: installed.instanceKey,
        expectedInstallationVersion: installed.installationVersion,
        expectedInstanceVersion: installed.instanceVersion,
      }),
    ).toMatchObject({ status: "not_installed", definitionStatus: "retained" });
    expect(
      await listInstalledApiIntegrations(client.db, first.workspaceId, ownerSubjectId),
    ).toHaveLength(1);

    await uninstallApiIntegration(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      subjectId: ownerSubjectId,
      capabilityId: input.capabilityId,
      instanceKey: installed.instanceKey,
      expectedInstallationVersion: installed.installationVersion,
      expectedInstanceVersion: installed.instanceVersion,
    });
  }, 60_000);

  test("a new revision installed by one person moves other people's personal instances too", async () => {
    // Each person's personal Connection is visible only to them, but a new
    // revision moves every instance of the integration in the workspace.
    if (!available || !client) return;
    const suffix = crypto.randomUUID();
    const earlierSubjectId = `user:api-integration-upgrade-earlier-${suffix}`;
    const laterSubjectId = `user:api-integration-upgrade-later-${suffix}`;
    const personalInstall = async (subjectId: string, revision: "1" | "2") => {
      const connection = await createConnection(client!.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        subjectId,
        providerDomain: "inventory.example.com",
        kind: "api_key",
        credentialEncrypted: "test-only-personal-encrypted-bundle",
        grantedScopes: ["inventory.read", "inventory.write"],
        createdBySubjectId: subjectId,
      });
      const base = integrationInput(connection.id, `inventory-upgrade-${suffix.slice(0, 8)}`);
      const installed = await installApiIntegration(client!.db, {
        ...base,
        subjectId,
        ownership: "subject",
        // The earlier person let the change tool run without asking.
        ...(revision === "1" ? { autoApprovedTools: ["update_item"] } : {}),
        revision: {
          ...base.revision,
          id: `openapi:${revision.repeat(24)}`,
          contentSha256: revision.repeat(64),
          // The newer revision changes a selected tool, so moving the earlier
          // person's instance also resets their preferences for it.
          tools: base.revision.tools.map((tool) =>
            revision === "2" && tool.id === "update_item"
              ? {
                  ...tool,
                  description: "Update an inventory item's fields.",
                  inputSchema: {
                    type: "object",
                    properties: { id: { type: "string" }, name: { type: "string" } },
                  },
                }
              : tool,
          ),
        },
      });
      return { ...installed, connectionId: connection.id, input: base };
    };
    const earlier = await personalInstall(earlierSubjectId, "1");
    expect(
      (await listInstalledApiIntegrations(client.db, first.workspaceId, earlierSubjectId))[0]!
        .requireApproval,
    ).toEqual([]);
    const later = await personalInstall(laterSubjectId, "2");

    expect(later.instanceId).not.toBe(earlier.instanceId);
    // The changed tool asks the earlier person again, though the later
    // person made the change.
    expect(
      (await listInstalledApiIntegrations(client.db, first.workspaceId, earlierSubjectId))[0]!
        .requireApproval,
    ).toEqual(["update_item"]);
    const expectInstances = async () => {
      for (const [subjectId, own] of [
        [earlierSubjectId, earlier],
        [laterSubjectId, later],
      ] as const)
        expect(
          await listInstalledApiIntegrations(client!.db, first.workspaceId, subjectId),
        ).toEqual([
          expect.objectContaining({
            instanceId: own.instanceId,
            revision: expect.objectContaining({ id: `openapi:${"2".repeat(24)}` }),
            connectionRef: expect.objectContaining({ connectionId: own.connectionId }),
            connectionStatus: "active",
          }),
        ]);
    };
    await expectInstances();

    // Moving the earlier person's instance gives the later person no hold on
    // it: they still cannot bind it to their own Connection.
    await expect(
      installApiIntegration(client.db, {
        ...later.input,
        subjectId: laterSubjectId,
        ownership: "subject",
        connectionId: later.connectionId,
        instanceKey: earlier.instanceKey,
        displayName: "Later person's inventory",
        revision: {
          ...later.input.revision,
          id: `openapi:${"2".repeat(24)}`,
          contentSha256: "2".repeat(64),
        },
      }),
    ).rejects.toBeInstanceOf(IntegrationFacetBindingOwnershipConflictError);
    await expectInstances();
  }, 60_000);

  test("moving other people's instances to a new revision never narrows what they can reach", async () => {
    if (!available || !client) return;
    const suffix = crypto.randomUUID();
    const key = `inventory-reach-${suffix.slice(0, 8)}`;
    const install = async (
      subjectId: string,
      revision: InstallApiIntegrationInput["revision"],
      choices: Partial<InstallApiIntegrationInput> = {},
    ) => {
      const connection = await createConnection(client!.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        subjectId,
        providerDomain: "inventory.example.com",
        kind: "api_key",
        credentialEncrypted: "test-only-personal-encrypted-bundle",
        grantedScopes: ["inventory.read", "inventory.write"],
        createdBySubjectId: subjectId,
      });
      return await installApiIntegration(client!.db, {
        ...integrationInput(connection.id, key),
        subjectId,
        ownership: "subject",
        revision,
        ...choices,
      });
    };
    const base = integrationInput(undefined, key).revision;
    if (base.protocol !== "openapi") throw new Error("The fixture is an OpenAPI revision");
    // The newer revision drops update_item, adds archive_item and a generic
    // change tool that reaches operations no other tool covers.
    const newer: InstallApiIntegrationInput["revision"] = {
      ...base,
      id: `openapi:${"2".repeat(24)}`,
      contentSha256: "2".repeat(64),
      tools: [
        base.tools[0]!,
        { ...base.tools[1]!, id: "archive_item", operationKey: "archiveItem", name: "Archive" },
        {
          ...base.tools[1]!,
          id: "call_change_operation",
          operationKey: "callChangeOperation",
          name: "Call API change operation",
          safety: "destructive",
        },
      ],
      bindings: {
        list_items: base.bindings.list_items!,
        archive_item: { ...base.bindings.update_item!, pathTemplate: "/items/{id}/archive" },
        call_change_operation: {
          method: "post",
          pathTemplate: "/",
          serverUrl: "https://inventory.example.com/v1/",
          parameters: [],
          genericPath: { role: "change" },
        },
      },
    };
    const everything = `user:api-integration-reach-all-${suffix}`;
    const some = `user:api-integration-reach-some-${suffix}`;
    const kept = `user:api-integration-reach-kept-${suffix}`;
    const later = `user:api-integration-reach-later-${suffix}`;
    await install(everything, base);
    await install(some, base, { allowedTools: ["update_item"] });
    await install(kept, base, { allowedTools: ["list_items"] });
    await install(later, newer);

    const allowed = async (subjectId: string) => {
      const [instance] = await listInstalledApiIntegrations(
        client!.db,
        first.workspaceId,
        subjectId,
      );
      expect(instance!.revision.id).toBe(newer.id);
      return [...instance!.allowedTools].sort();
    };
    // Every tool before: every tool after.
    expect(await allowed(everything)).toEqual(
      ["archive_item", "call_change_operation", "list_items"].sort(),
    );
    // A chosen tool that was dropped stays reachable through the generic tool.
    expect(await allowed(some)).toEqual(["call_change_operation"]);
    // A choice the new revision keeps is left exactly as it was.
    expect(await allowed(kept)).toEqual(["list_items"]);
  }, 60_000);

  test("keeps a victim personal instance unchanged across cross-subject rebind attempts", async () => {
    if (!available || !client || !shared) return;
    const suffix = crypto.randomUUID();
    const victimSubjectId = `user:api-integration-rebind-victim-${suffix}`;
    const attackerSubjectId = `user:api-integration-rebind-attacker-${suffix}`;
    for (const subjectId of [victimSubjectId, attackerSubjectId]) {
      await grantWorkspaceAccess(client.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        subjectId,
        role: "admin",
        permissions: ["workspace:read", "workspace:admin"],
      });
    }
    const victimConnection = await createConnection(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      subjectId: victimSubjectId,
      providerDomain: "inventory.example.com",
      kind: "api_key",
      credentialEncrypted: "test-only-victim-personal-encrypted-bundle",
      grantedScopes: ["inventory.read", "inventory.write"],
      createdBySubjectId: victimSubjectId,
    });
    const replacementVictimConnection = await createConnection(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      subjectId: victimSubjectId,
      providerDomain: "inventory.example.com",
      kind: "api_key",
      credentialEncrypted: "test-only-victim-replacement-encrypted-bundle",
      grantedScopes: ["inventory.read", "inventory.write"],
      createdBySubjectId: victimSubjectId,
    });
    const attackerConnection = await createConnection(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      subjectId: attackerSubjectId,
      providerDomain: "inventory.example.com",
      kind: "api_key",
      credentialEncrypted: "test-only-attacker-personal-encrypted-bundle",
      grantedScopes: ["inventory.read", "inventory.write"],
      createdBySubjectId: attackerSubjectId,
    });
    const instanceKey = `personal-${suffix}`;
    const victimInput: InstallApiIntegrationInput = {
      ...integrationInput(victimConnection.id, `inventory-personal-rebind-${suffix}`),
      subjectId: victimSubjectId,
      ownership: "subject",
      instanceKey,
      displayName: "Victim inventory",
    };
    const installed = await installApiIntegration(client.db, victimInput);
    const [before] = await shared.admin<
      {
        id: string;
        runtimeKey: string | null;
        connectionId: string | null;
        displayName: string;
        version: number;
      }[]
    >`
      select
        id,
        runtime_key as "runtimeKey",
        connection_id as "connectionId",
        display_name as "displayName",
        version
      from integration_facet_bindings
      where id = ${installed.instanceId}`;
    expect(before).toEqual({
      id: installed.instanceId,
      runtimeKey: installed.serverId,
      connectionId: victimConnection.id,
      displayName: "Victim inventory",
      version: installed.instanceVersion,
    });

    await expect(
      installApiIntegration(client.db, {
        ...victimInput,
        subjectId: attackerSubjectId,
        connectionId: attackerConnection.id,
        displayName: "Attacker inventory",
        expectedInstanceVersion: installed.instanceVersion,
      }),
    ).rejects.toBeInstanceOf(IntegrationFacetBindingOwnershipConflictError);

    let boundaryError: unknown = null;
    try {
      await withWorkspaceSubjectRls(
        client.db,
        first.workspaceId,
        attackerSubjectId,
        async (scopedDb) => {
          await scopedDb.execute(sql`
            update integration_facet_bindings
            set connection_id = ${attackerConnection.id},
                display_name = 'Attacker inventory',
                version = version + 1,
                updated_at = now()
            where id = ${installed.instanceId}
          `);
        },
      );
    } catch (error) {
      boundaryError = error;
    }
    expect(boundaryError).toMatchObject({ cause: { code: "42501" } });

    const [after] = await shared.admin<
      {
        id: string;
        runtimeKey: string | null;
        connectionId: string | null;
        displayName: string;
        version: number;
      }[]
    >`
      select
        id,
        runtime_key as "runtimeKey",
        connection_id as "connectionId",
        display_name as "displayName",
        version
      from integration_facet_bindings
      where id = ${installed.instanceId}`;
    expect(after).toEqual(before);
    expect(
      await listInstalledApiIntegrations(client.db, first.workspaceId, victimSubjectId),
    ).toEqual([
      expect.objectContaining({
        instanceId: installed.instanceId,
        instanceKey,
        instanceVersion: installed.instanceVersion,
        serverId: installed.serverId,
        displayName: "Victim inventory",
        connectionRef: expect.objectContaining({ connectionId: victimConnection.id }),
      }),
    ]);
    expect(
      await listInstalledApiIntegrations(client.db, first.workspaceId, attackerSubjectId),
    ).toEqual([]);

    const reconnected = await installApiIntegration(client.db, {
      ...victimInput,
      connectionId: replacementVictimConnection.id,
      expectedInstanceVersion: installed.instanceVersion,
    });
    expect(reconnected).toMatchObject({
      instanceId: installed.instanceId,
      instanceKey,
      serverId: installed.serverId,
      instanceVersion: installed.instanceVersion + 1,
    });
    expect(
      await listInstalledApiIntegrations(client.db, first.workspaceId, victimSubjectId),
    ).toEqual([
      expect.objectContaining({
        instanceId: installed.instanceId,
        serverId: installed.serverId,
        connectionRef: expect.objectContaining({ connectionId: replacementVictimConnection.id }),
      }),
    ]);
  }, 60_000);

  test("installs idempotently, projects runtime policy, isolates tenants, and OCC-uninstalls", async () => {
    if (!available || !client) return;
    const input = integrationInput();
    const installed = await installApiIntegration(client.db, input);
    expect(await installApiIntegration(client.db, input)).toEqual(installed);
    expect(await listInstalledApiIntegrations(client.db, first.workspaceId)).toEqual([
      expect.objectContaining({
        capabilityId: input.capabilityId,
        serverId: installed.serverId,
        instanceId: installed.instanceId,
        instanceKey: "default",
        displayName: input.name,
        instanceVersion: 1,
        authScheme: { kind: "none" },
        connectionRef: null,
        allowedTools: ["list_items", "update_item"],
        requireApproval: ["update_item"],
        revision: expect.objectContaining({ contentSha256: "1".repeat(64) }),
      }),
    ]);
    expect(await listInstalledApiIntegrations(client.db, second.workspaceId)).toEqual([]);

    const preview = await getApiIntegrationUninstallPreview(
      client.db,
      first.workspaceId,
      first.subjectId,
      input.capabilityId,
      installed.instanceKey,
    );
    expect(preview).toMatchObject({
      installed: true,
      installationVersion: 1,
      instanceVersion: 1,
      directOwner: { kind: "direct", id: input.capabilityId },
      remainingOwners: [],
      removesRuntimeIntegration: true,
      removesDefinition: true,
    });
    await expect(
      uninstallApiIntegration(client.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        subjectId: first.subjectId,
        capabilityId: input.capabilityId,
        instanceKey: installed.instanceKey,
        expectedInstallationVersion: 2,
        expectedInstanceVersion: installed.instanceVersion,
      }),
    ).rejects.toBeInstanceOf(ApiIntegrationInstallationVersionConflictError);
    expect(
      await uninstallApiIntegration(client.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        subjectId: first.subjectId,
        capabilityId: input.capabilityId,
        instanceKey: installed.instanceKey,
        expectedInstallationVersion: 1,
        expectedInstanceVersion: installed.instanceVersion,
      }),
    ).toEqual({
      capabilityId: input.capabilityId,
      instanceKey: installed.instanceKey,
      status: "uninstalled",
      remainingOwners: [],
      definitionStatus: "disabled",
    });
    expect(await listInstalledApiIntegrations(client.db, first.workspaceId)).toEqual([]);

    const emptySelectionInput = {
      ...integrationInput(undefined, "inventory-empty-selection"),
      allowedTools: [],
    } satisfies InstallApiIntegrationInput;
    const emptySelection = await installApiIntegration(client.db, emptySelectionInput);
    expect(await listInstalledApiIntegrations(client.db, first.workspaceId)).toEqual([
      expect.objectContaining({
        capabilityId: emptySelectionInput.capabilityId,
        authScheme: { kind: "none" },
        allowedTools: [],
      }),
    ]);
    await uninstallApiIntegration(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      subjectId: first.subjectId,
      capabilityId: emptySelectionInput.capabilityId,
      instanceKey: emptySelection.instanceKey,
      expectedInstallationVersion: emptySelection.installationVersion,
      expectedInstanceVersion: emptySelection.instanceVersion,
    });
  }, 60_000);

  test("binds an exact workspace Connection and preserves independently owned runtime components", async () => {
    if (!available || !client || !shared) return;
    const wrongKindConnection = await createConnection(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      providerDomain: "inventory.example.com",
      kind: "oauth2",
      credentialEncrypted: "test-only-wrong-kind-encrypted-bundle",
      grantedScopes: ["inventory.read", "inventory.write"],
      createdBySubjectId: first.subjectId,
    });
    await expect(
      installApiIntegration(
        client.db,
        integrationInput(wrongKindConnection.id, "inventory-wrong-kind"),
      ),
    ).rejects.toThrow("credential Connection");

    const connection = await createConnection(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      providerDomain: "inventory.example.com",
      kind: "api_key",
      credentialEncrypted: "test-only-encrypted-bundle",
      grantedScopes: ["inventory.read", "inventory.write"],
      createdBySubjectId: first.subjectId,
    });
    const input = integrationInput(connection.id, "inventory-connected");
    const installed = await installApiIntegration(client.db, input);
    expect(await listInstalledApiIntegrations(client.db, first.workspaceId)).toEqual([
      expect.objectContaining({
        authScheme: { kind: "api_key", carrier: "header", name: "Authorization" },
        connectionRef: {
          connectionId: connection.id,
          providerDomain: "inventory.example.com",
          kind: "api_key",
          scopes: ["inventory.read", "inventory.write"],
          subjectScope: "workspace",
        },
      }),
    ]);
    await shared.admin`
      insert into capability_component_owners
        (account_id, workspace_id, facet_installation_id, owner_kind, owner_id, removable)
      values
        (${first.accountId}, ${first.workspaceId}, ${installed.integrationFacetInstallationId},
         'migration', 'inventory-operations', false),
        (${first.accountId}, ${first.workspaceId}, ${installed.apiFacetInstallationId},
         'migration', 'inventory-operations', false)
    `;
    await shared.admin`
      insert into integration_facet_binding_owners
        (account_id, workspace_id, binding_id, owner_kind, owner_id, removable)
      values
        (${first.accountId}, ${first.workspaceId}, ${installed.instanceId},
         'migration', 'inventory-operations', false)
    `;
    const preview = await getApiIntegrationUninstallPreview(
      client.db,
      first.workspaceId,
      first.subjectId,
      input.capabilityId,
      installed.instanceKey,
    );
    expect(preview).toMatchObject({
      removesRuntimeIntegration: false,
      removesDefinition: false,
      remainingOwners: [{ kind: "migration", id: "inventory-operations", removable: false }],
    });
    expect(
      await uninstallApiIntegration(client.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        subjectId: first.subjectId,
        capabilityId: input.capabilityId,
        instanceKey: installed.instanceKey,
        expectedInstallationVersion: 1,
        expectedInstanceVersion: installed.instanceVersion,
      }),
    ).toEqual({
      capabilityId: input.capabilityId,
      instanceKey: installed.instanceKey,
      status: "retained_by_other_owners",
      remainingOwners: [{ kind: "migration", id: "inventory-operations", removable: false }],
      definitionStatus: "retained",
    });
    expect(await listInstalledApiIntegrations(client.db, first.workspaceId)).toHaveLength(1);
  }, 60_000);

  test("keeps two Linear-like GraphQL Connections and named instances independently updateable and removable", async () => {
    if (!available || !client) return;
    const financeConnection = await createConnection(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      providerDomain: "linear.example.test",
      kind: "oauth2",
      credentialEncrypted: "finance-encrypted-bundle",
      grantedScopes: ["issues:read", "issues:write"],
      createdBySubjectId: first.subjectId,
    });
    const salesConnection = await createConnection(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      providerDomain: "linear.example.test",
      kind: "oauth2",
      credentialEncrypted: "sales-encrypted-bundle",
      grantedScopes: ["issues:read", "issues:write"],
      createdBySubjectId: first.subjectId,
    });
    const inventoryBase = integrationInput(financeConnection.id, "linear-like-graphql");
    const base: InstallApiIntegrationInput = {
      ...inventoryBase,
      definitionId: "linear-like-graphql",
      name: "Linear-like GraphQL",
      description: "Deterministic issue-tracker GraphQL emulator.",
      providerDomain: "linear.example.test",
      protocol: "graphql",
      baseUrl: "https://linear.example.test/graphql",
      sourceUrl: "https://linear.example.test/graphql",
      authScheme: { kind: "oauth2" },
      requiredScopes: ["issues:read", "issues:write"],
      revision: {
        id: "graphql:111111111111111111111111",
        protocol: "graphql",
        definitionId: "linear-like-graphql",
        contentSha256: "1".repeat(64),
        source: { url: "https://linear.example.test/graphql" },
        title: "Linear-like GraphQL",
        tools: inventoryBase.revision.tools,
        bindings: {
          list_items: {
            kind: "query",
            fieldName: "issues",
            operationName: "ListIssues",
            variableDefinitions: [],
            variableNames: [],
            defaultSelection: "nodes { id title }",
            selectionAllowed: true,
          },
          update_item: {
            kind: "mutation",
            fieldName: "issueUpdate",
            operationName: "UpdateIssue",
            variableDefinitions: ["$id: ID!"],
            variableNames: ["id"],
            defaultSelection: "id",
            selectionAllowed: true,
          },
        },
      },
    };
    const finance = await installApiIntegration(client.db, {
      ...base,
      instanceKey: "finance",
      displayName: "Linear — Finance",
    });
    const sales = await installApiIntegration(client.db, {
      ...base,
      connectionId: salesConnection.id,
      instanceKey: "sales",
      displayName: "Linear — Sales",
    });
    expect(finance.instanceId).not.toBe(sales.instanceId);
    expect(finance.serverId).not.toBe(sales.serverId);
    expect(sales.installationVersion).toBe(finance.installationVersion + 1);

    const both = (await listInstalledApiIntegrations(client.db, first.workspaceId)).filter(
      (integration) => integration.capabilityId === base.capabilityId,
    );
    expect(both).toHaveLength(2);
    expect(
      both.map((integration) => ({
        instanceKey: integration.instanceKey,
        serverId: integration.serverId,
        connectionId: integration.connectionRef?.connectionId,
      })),
    ).toEqual([
      {
        instanceKey: "finance",
        serverId: finance.serverId,
        connectionId: financeConnection.id,
      },
      {
        instanceKey: "sales",
        serverId: sales.serverId,
        connectionId: salesConnection.id,
      },
    ]);

    const upgradedSales = await installApiIntegration(client.db, {
      ...base,
      connectionId: salesConnection.id,
      instanceKey: "sales",
      displayName: "Linear — Sales",
      expectedInstanceVersion: sales.instanceVersion,
      revision: {
        ...base.revision,
        id: "graphql:222222222222222222222222",
        contentSha256: "2".repeat(64),
      },
    });
    expect(upgradedSales).toMatchObject({
      instanceId: sales.instanceId,
      serverId: sales.serverId,
      instanceVersion: sales.instanceVersion + 1,
      installationVersion: sales.installationVersion + 1,
      revisionId: "graphql:222222222222222222222222",
    });
    const afterUpgrade = (await listInstalledApiIntegrations(client.db, first.workspaceId)).filter(
      (integration) => integration.capabilityId === base.capabilityId,
    );
    expect(afterUpgrade).toHaveLength(2);
    expect(
      afterUpgrade.map((integration) => ({
        instanceId: integration.instanceId,
        instanceKey: integration.instanceKey,
        instanceVersion: integration.instanceVersion,
        serverId: integration.serverId,
        connectionId: integration.connectionRef?.connectionId,
        revisionId: integration.revision.id,
      })),
    ).toEqual([
      {
        instanceId: finance.instanceId,
        instanceKey: "finance",
        instanceVersion: finance.instanceVersion + 1,
        serverId: finance.serverId,
        connectionId: financeConnection.id,
        revisionId: upgradedSales.revisionId,
      },
      {
        instanceId: sales.instanceId,
        instanceKey: "sales",
        instanceVersion: sales.instanceVersion + 1,
        serverId: sales.serverId,
        connectionId: salesConnection.id,
        revisionId: upgradedSales.revisionId,
      },
    ]);

    const financePreview = await getApiIntegrationUninstallPreview(
      client.db,
      first.workspaceId,
      first.subjectId,
      base.capabilityId,
      finance.instanceKey,
    );
    expect(financePreview).toMatchObject({
      instanceVersion: finance.instanceVersion + 1,
      removesRuntimeIntegration: true,
      removesDefinition: false,
    });
    expect(
      await uninstallApiIntegration(client.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        subjectId: first.subjectId,
        capabilityId: base.capabilityId,
        instanceKey: finance.instanceKey,
        expectedInstallationVersion: upgradedSales.installationVersion,
        expectedInstanceVersion: finance.instanceVersion + 1,
      }),
    ).toEqual({
      capabilityId: base.capabilityId,
      instanceKey: "finance",
      status: "uninstalled",
      remainingOwners: [],
      definitionStatus: "retained",
    });

    const [remaining] = (await listInstalledApiIntegrations(client.db, first.workspaceId)).filter(
      (integration) => integration.capabilityId === base.capabilityId,
    );
    expect(remaining).toMatchObject({
      instanceId: sales.instanceId,
      instanceKey: "sales",
      serverId: sales.serverId,
      connectionRef: { connectionId: salesConnection.id },
    });
    const renamed = await installApiIntegration(client.db, {
      ...base,
      connectionId: salesConnection.id,
      instanceKey: "sales",
      displayName: "Linear — Sales primary",
      expectedInstanceVersion: upgradedSales.instanceVersion,
      revision: {
        ...base.revision,
        id: upgradedSales.revisionId,
        contentSha256: "2".repeat(64),
      },
    });
    expect(renamed).toMatchObject({
      instanceId: sales.instanceId,
      instanceKey: "sales",
      displayName: "Linear — Sales primary",
      instanceVersion: upgradedSales.instanceVersion + 1,
      serverId: sales.serverId,
    });
    expect(
      await Promise.all([
        getConnectionMetadata(client.db, first.workspaceId, financeConnection.id),
        getConnectionMetadata(client.db, first.workspaceId, salesConnection.id),
      ]),
    ).toEqual([
      expect.objectContaining({ status: "active" }),
      expect.objectContaining({ status: "active" }),
    ]);
  }, 60_000);

  test("manages adapter-owned facets generically and preserves their state across definition upgrades", async () => {
    if (!available || !client) return;
    const googleConnection = await createConnection(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      providerDomain: "drive.example.test",
      kind: "oauth2",
      credentialEncrypted: "google-drive-facet-encrypted-bundle",
      grantedScopes: ["files.read"],
      createdBySubjectId: first.subjectId,
    });
    const baseInput = integrationInput(googleConnection.id, "generic-google-drive");
    const googleInput: InstallApiIntegrationInput = {
      ...baseInput,
      name: "Generic Google Drive",
      providerDomain: "drive.example.test",
      baseUrl: "https://drive.example.test/v1/",
      sourceUrl: "https://drive.example.test/openapi.json",
      authScheme: { kind: "oauth2" },
      requiredScopes: ["files.read"],
      instanceKey: "finance",
      facetDefinitions: [
        {
          facetKey: "drive-content",
          kind: "inbound_trigger",
          configSchema: {
            type: "object",
            required: ["sources"],
            properties: {
              sources: {
                type: "array",
                minItems: 1,
                maxItems: 2,
                items: {
                  type: "object",
                  required: ["sourceId", "sourceKind"],
                  properties: {
                    sourceId: { type: "string", minLength: 1, maxLength: 512 },
                    sourceKind: { type: "string", enum: ["my_drive", "folder"] },
                    includeDescendants: { type: "boolean" },
                  },
                  additionalProperties: false,
                },
              },
            },
            additionalProperties: false,
          },
          capabilities: {
            provider: "google-drive",
            connectionRequired: true,
            cursor: "page_token",
          },
        },
        {
          facetKey: "account-identity",
          kind: "identity_link",
          configSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
          capabilities: { provider: "google", connectionRequired: true },
        },
      ],
      revision: {
        ...baseInput.revision,
        bindings: Object.fromEntries(
          Object.entries(baseInput.revision.bindings).map(([key, binding]) => [
            key,
            { ...binding, serverUrl: "https://drive.example.test/v1/" },
          ]),
        ),
      },
    };
    const installed = await installApiIntegration(client.db, googleInput);
    expect(
      await listIntegrationInstanceFacets(
        client.db,
        first.workspaceId,
        first.subjectId,
        googleInput.capabilityId,
        installed.instanceKey,
      ),
    ).toMatchObject({
      capabilityId: googleInput.capabilityId,
      instanceKey: "finance",
      providerDomain: "drive.example.test",
      connectionId: googleConnection.id,
      facets: [
        {
          definition: { facetKey: "account-identity", kind: "identity_link" },
          binding: null,
        },
        {
          definition: { facetKey: "drive-content", kind: "inbound_trigger" },
          binding: null,
        },
      ],
    });

    const configureKey = crypto.randomUUID();
    const configured = await configureIntegrationFacet(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      subjectId: first.subjectId,
      capabilityId: googleInput.capabilityId,
      instanceKey: "finance",
      facetKey: "drive-content",
      displayName: "Finance source",
      config: {
        sources: [
          {
            sourceId: "folder:finance",
            sourceKind: "folder",
            includeDescendants: true,
          },
        ],
      },
      idempotencyKey: configureKey,
    });
    expect(configured).toMatchObject({
      status: "configured",
      binding: {
        connectionId: googleConnection.id,
        status: "active",
        version: 1,
        hasCursor: false,
        directlyOwned: true,
        owners: [
          {
            kind: "direct",
            id: expect.stringMatching(/^facet:[0-9a-f]{64}$/),
            removable: true,
          },
        ],
      },
    });
    expect(
      await configureIntegrationFacet(client.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        subjectId: first.subjectId,
        capabilityId: googleInput.capabilityId,
        instanceKey: "finance",
        facetKey: "drive-content",
        displayName: "Finance source",
        config: {
          sources: [
            {
              sourceId: "folder:finance",
              sourceKind: "folder",
              includeDescendants: true,
            },
          ],
        },
        idempotencyKey: configureKey,
      }),
    ).toEqual(configured);
    await expect(
      configureIntegrationFacet(client.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        subjectId: "user:api-integration-facet-other-admin",
        capabilityId: googleInput.capabilityId,
        instanceKey: "finance",
        facetKey: "drive-content",
        displayName: "Finance source",
        config: {
          sources: [
            {
              sourceId: "folder:finance",
              sourceKind: "folder",
              includeDescendants: true,
            },
          ],
        },
        idempotencyKey: configureKey,
      }),
    ).rejects.toBeInstanceOf(IntegrationFacetOperationIdempotencyError);
    await expect(
      configureIntegrationFacet(client.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        subjectId: first.subjectId,
        capabilityId: googleInput.capabilityId,
        instanceKey: "finance",
        facetKey: "drive-content",
        displayName: "Different source",
        config: { sources: [{ sourceId: "folder:other", sourceKind: "folder" }] },
        idempotencyKey: configureKey,
      }),
    ).rejects.toBeInstanceOf(IntegrationFacetOperationIdempotencyError);
    await expect(
      configureIntegrationFacet(client.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        subjectId: first.subjectId,
        capabilityId: googleInput.capabilityId,
        instanceKey: "finance",
        facetKey: "drive-content",
        displayName: "Invalid source",
        config: {
          sources: [{ sourceId: "folder:bad", sourceKind: "unsupported" }],
        },
        idempotencyKey: crypto.randomUUID(),
      }),
    ).rejects.toBeInstanceOf(IntegrationFacetConfigError);

    const upgraded = await installApiIntegration(client.db, {
      ...googleInput,
      expectedInstanceVersion: installed.instanceVersion,
      revision: {
        ...googleInput.revision,
        id: "openapi:222222222222222222222222",
        contentSha256: "2".repeat(64),
      },
    });
    const afterUpgrade = await listIntegrationInstanceFacets(
      client.db,
      first.workspaceId,
      first.subjectId,
      googleInput.capabilityId,
      installed.instanceKey,
    );
    const upgradedSource = afterUpgrade.facets.find(
      (facet) => facet.definition.facetKey === "drive-content",
    )!.binding!;
    expect(upgradedSource).toMatchObject({
      id: configured.binding.id,
      version: configured.binding.version + 1,
      status: "active",
      directlyOwned: true,
      owners: configured.binding.owners,
      config: {
        sources: [
          {
            sourceId: "folder:finance",
            sourceKind: "folder",
            includeDescendants: true,
          },
        ],
      },
    });

    const paused = await setIntegrationFacetLifecycle(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      subjectId: first.subjectId,
      capabilityId: googleInput.capabilityId,
      instanceKey: "finance",
      facetKey: "drive-content",
      action: "pause",
      expectedVersion: upgradedSource.version,
      idempotencyKey: crypto.randomUUID(),
    });
    expect(paused).toMatchObject({
      status: "paused",
      binding: { status: "paused" },
    });
    await expect(
      setIntegrationFacetLifecycle(client.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        subjectId: first.subjectId,
        capabilityId: googleInput.capabilityId,
        instanceKey: "finance",
        facetKey: "drive-content",
        action: "resume",
        expectedVersion: upgradedSource.version,
        idempotencyKey: crypto.randomUUID(),
      }),
    ).rejects.toBeInstanceOf(IntegrationFacetBindingVersionConflictError);
    const resumed = await setIntegrationFacetLifecycle(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      subjectId: first.subjectId,
      capabilityId: googleInput.capabilityId,
      instanceKey: "finance",
      facetKey: "drive-content",
      action: "resume",
      expectedVersion: paused.binding.version,
      idempotencyKey: crypto.randomUUID(),
    });
    expect(resumed).toMatchObject({
      status: "active",
      binding: { status: "active" },
    });
    const removed = await removeIntegrationFacet(client.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      subjectId: first.subjectId,
      capabilityId: googleInput.capabilityId,
      instanceKey: "finance",
      facetKey: "drive-content",
      expectedVersion: resumed.binding.version,
      idempotencyKey: crypto.randomUUID(),
    });
    expect(removed).toMatchObject({
      status: "removed",
      binding: { status: "disabled", version: resumed.binding.version + 1 },
      remainingOwners: [],
    });

    await expect(
      listIntegrationInstanceFacets(
        client.db,
        second.workspaceId,
        second.subjectId,
        googleInput.capabilityId,
        installed.instanceKey,
      ),
    ).rejects.toBeInstanceOf(IntegrationFacetNotFoundError);
    expect(upgraded.installationVersion).toBeGreaterThan(installed.installationVersion);
  }, 60_000);

  test("a member's add is create only and follows the organization's setup policy", async () => {
    if (!available || !client || !shared) return;
    const own = (
      await bootstrapWorkspace(client.db, {
        accountExternalSource: "test",
        accountExternalId: `api-integration-member-account-${crypto.randomUUID()}`,
        accountName: "Member add account",
        workspaceExternalSource: "test",
        workspaceExternalId: `api-integration-member-workspace-${crypto.randomUUID()}`,
        workspaceName: "Member add workspace",
        subjectId: "user:api-integration-member",
      })
    ).workspaceGrants[0]!;
    try {
      const base = {
        ...integrationInput(undefined, "member-add"),
        accountId: own.accountId,
        workspaceId: own.workspaceId,
        subjectId: own.subjectId,
        memberCreate: true,
      };
      const listed = async () =>
        (await listInstalledApiIntegrations(client!.db, own.workspaceId)).map((instance) => ({
          instanceKey: instance.instanceKey,
          displayName: instance.displayName,
          revision: instance.revision.contentSha256,
        }));
      await installApiIntegration(client.db, base);
      // Another instance is an add too.
      await installApiIntegration(client.db, {
        ...base,
        instanceKey: "second",
        displayName: "Second inventory",
      });
      const before = await listed();
      expect(before).toHaveLength(2);

      // Changing an instance that is already set up is not.
      await expect(
        installApiIntegration(client.db, { ...base, displayName: "Renamed by a member" }),
      ).rejects.toBeInstanceOf(IntegrationChangeRequiresAdminError);
      // Nor is a new revision, which would move the instances already set up.
      await expect(
        installApiIntegration(client.db, {
          ...base,
          instanceKey: "third",
          displayName: "Third inventory",
          revision: {
            ...base.revision,
            id: "openapi:222222222222222222222222",
            contentSha256: "2".repeat(64),
          },
        }),
      ).rejects.toBeInstanceOf(IntegrationChangeRequiresAdminError);
      expect(await listed()).toEqual(before);

      // An organization that keeps turning integrations on for admins wins,
      // checked under the policy fence.
      await shared.admin`insert into organization_integration_policies
        (account_id, mode, allowed_integration_keys, personal_integration_setup, revision)
        values (${own.accountId}, 'unrestricted', '[]'::jsonb, 'admins', 1)
        on conflict (account_id) do update set personal_integration_setup = 'admins'`;
      await expect(
        installApiIntegration(client.db, {
          ...base,
          instanceKey: "fourth",
          displayName: "Fourth inventory",
        }),
      ).rejects.toBeInstanceOf(IntegrationChangeRequiresAdminError);
      expect(await listed()).toEqual(before);

      // An admin's install still updates in place.
      const { memberCreate: _member, ...adminInput } = base;
      await installApiIntegration(client.db, {
        ...adminInput,
        displayName: "Renamed by an admin",
        expectedInstanceVersion: 1,
      });
      expect((await listed()).find((row) => row.instanceKey === "default")?.displayName).toBe(
        "Renamed by an admin",
      );
    } finally {
      await deleteWorkspace(client.db, own.workspaceId).catch(() => undefined);
      await shared.admin`delete from organization_integration_policies
        where account_id = ${own.accountId}`.catch(() => undefined);
    }
  }, 60_000);
});
