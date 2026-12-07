import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { signDelegatedAccessToken, type PluginPreview } from "@opengeni/contracts";
import type { ApiRouteDeps, GitHubSkillSourceClient } from "@opengeni/core";
import {
  bootstrapWorkspace,
  changePreferenceRegistryScope,
  applySkillLifecycle,
  listSkillRecords,
  createDb,
  deleteWorkspace,
  listEnabledMcpCapabilityServers,
  listInstalledApiIntegrations,
  listInstalledPortableSkills,
  type DbClient,
} from "@opengeni/db";
import { migrate } from "@opengeni/db/migrate";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import postgres from "postgres";

import { registerPluginRoutes } from "../src/routes/plugins";

const DELEGATION_SECRET = "plugin-route-delegation";
const fixtureAccountExternalId = `plugin-route-account-${crypto.randomUUID()}`;
const fixtureWorkspaceExternalId = `plugin-route-workspace-${crypto.randomUUID()}`;
let skillCommit = "a".repeat(40);
let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;
let app: Hono;
let accountId = "";
let workspaceId = "";
let subjectId = "";
let pluginBVersion = 1;

const skillUrl = "https://github.com/example/capabilities/tree/main/skills/research";

function openApiDocument() {
  return {
    openapi: "3.1.0",
    info: { title: "Plugin Inventory", version: "1.0.0" },
    servers: [{ url: "https://inventory.example.com/v1/" }],
    paths: {
      "/items": {
        get: {
          operationId: "inventory.list",
          responses: { "200": { description: "Items" } },
        },
      },
    },
  };
}

function pluginA() {
  return {
    schemaVersion: 1,
    pluginKey: "example/plugin-a",
    version: "1.0.0",
    name: "Plugin A",
    description: "Skill, API, and configured MCP.",
    components: [
      { key: "research", kind: "skill", url: skillUrl },
      {
        key: "inventory",
        kind: "integration",
        source: { kind: "openapi", url: "https://127.0.0.1/inventory.json" },
      },
      { key: "docs", kind: "mcp", serverId: "docs_mcp" },
    ],
  };
}

function pluginB() {
  return {
    schemaVersion: 1,
    pluginKey: "example/plugin-b",
    version: pluginBVersion === 1 ? "1.0.0" : "2.0.0",
    name: "Plugin B",
    description: "Shared Skill and configured MCP.",
    components:
      pluginBVersion === 1
        ? [
            { key: "research", kind: "skill", url: skillUrl },
            { key: "docs", kind: "mcp", serverId: "docs_mcp" },
          ]
        : [
            { key: "docs", kind: "mcp", serverId: "docs_mcp" },
            { key: "research", kind: "skill", url: skillUrl },
          ],
  };
}

function sharedSkillPlugin(pluginKey: string) {
  return {
    schemaVersion: 1,
    pluginKey,
    version: "1.0.0",
    name: pluginKey,
    description: "Concurrent shared Skill owner.",
    components: [{ key: "research", kind: "skill", url: skillUrl }],
  };
}

function mcpOnlyPlugin(pluginKey: string, serverId: string) {
  return {
    schemaVersion: 1,
    pluginKey,
    version: "1.0.0",
    name: pluginKey,
    description: "Configured MCP reference.",
    components: [{ key: "mcp", kind: "mcp", serverId }],
  };
}

const github: GitHubSkillSourceClient = {
  resolveCommit: async () => skillCommit,
  listTree: async () => [
    { path: "skills/research/SKILL.md", type: "blob", mode: "100644", sha: "skill-md", size: 96 },
    {
      path: "skills/research/references/guide.md",
      type: "blob",
      mode: "100644",
      sha: "guide",
      size: 20,
    },
  ],
  readBlob: async (_owner, _repository, sha) =>
    new TextEncoder().encode(
      sha === "skill-md"
        ? "---\nname: research\ndescription: Research safely.\n---\nUse cited primary sources.\n"
        : "# Guide\nStay bounded.\n",
    ),
};

beforeAll(async () => {
  const adminUrl = process.env.OPENGENI_PLUGIN_ROUTE_TEST_POSTGRES_ADMIN_URL;
  const appUrl = process.env.OPENGENI_PLUGIN_ROUTE_TEST_POSTGRES_APP_URL;
  if ((adminUrl && !appUrl) || (!adminUrl && appUrl)) {
    throw new Error(
      "OPENGENI_PLUGIN_ROUTE_TEST_POSTGRES_ADMIN_URL and OPENGENI_PLUGIN_ROUTE_TEST_POSTGRES_APP_URL must be set together",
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
    shared = await acquireSharedTestDatabase("plugin-routes");
  }
  if (!shared) {
    available = false;
    console.warn("[plugin-routes] docker unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
  subjectId = `user:plugin-route-${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: fixtureAccountExternalId,
    accountName: "Plugin route account",
    workspaceExternalSource: "test",
    workspaceExternalId: fixtureWorkspaceExternalId,
    workspaceName: "Plugin route workspace",
    subjectId,
  });
  accountId = access.workspaceGrants[0]!.accountId;
  workspaceId = access.workspaceGrants[0]!.workspaceId;
  app = new Hono();
  registerPluginRoutes(
    app,
    {
      db: client.db,
      settings: testSettings({
        productAccessMode: "managed",
        delegationSecret: DELEGATION_SECRET,
        mcpServers: [
          {
            id: "docs_mcp",
            name: "Docs MCP",
            url: "https://docs.example.com/mcp",
            allowedTools: ["search", "read"],
            cacheToolsList: true,
            requireApproval: false,
          },
          {
            id: "header_mcp",
            name: "Header MCP",
            url: "https://headers.example.com/mcp",
            headers: { Authorization: "Bearer never-copy-this" },
            cacheToolsList: false,
          },
          {
            id: "member_shared_mcp",
            name: "Member shared MCP",
            url: "https://member-shared.example.com/mcp",
            cacheToolsList: false,
            requireApproval: false,
          },
          {
            id: "member_new_mcp",
            name: "Member new MCP",
            url: "https://member-new.example.com/mcp",
            cacheToolsList: false,
          },
          ...[1, 2, 3, 4].map((n) => ({
            id: `removal_${n}_mcp`,
            name: `Removal ${n} MCP`,
            url: `https://removal-${n}.example.com/mcp`,
            cacheToolsList: false,
          })),
          {
            id: "personal_mcp",
            name: "Personal MCP",
            url: "https://personal.example.com/mcp",
            cacheToolsList: false,
            connectionRef: {
              connectionId: "00000000-0000-4000-8000-000000000099",
              providerDomain: "personal.example.com",
              kind: "oauth2",
              subjectScope: "subject",
            },
          },
        ],
      }),
    } as ApiRouteDeps,
    {
      github,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url === "https://127.0.0.1/plugin-a.json") return Response.json(pluginA());
        if (url === "https://127.0.0.1/plugin-b.json") return Response.json(pluginB());
        if (url === "https://127.0.0.1/plugin-c.json") {
          return Response.json(sharedSkillPlugin("example/plugin-c"));
        }
        if (url === "https://127.0.0.1/plugin-d.json") {
          return Response.json(sharedSkillPlugin("example/plugin-d"));
        }
        if (url === "https://127.0.0.1/plugin-drift.json") {
          return Response.json(sharedSkillPlugin("example/plugin-drift"));
        }
        if (url === "https://127.0.0.1/plugin-visibility.json") {
          return Response.json(sharedSkillPlugin("example/plugin-visibility"));
        }
        if (url === "https://127.0.0.1/plugin-header-mcp.json") {
          return Response.json(mcpOnlyPlugin("example/plugin-header-mcp", "header_mcp"));
        }
        if (url === "https://127.0.0.1/plugin-personal-mcp.json") {
          return Response.json(mcpOnlyPlugin("example/plugin-personal-mcp", "personal_mcp"));
        }
        if (url === "https://127.0.0.1/plugin-missing-mcp.json") {
          return Response.json(mcpOnlyPlugin("example/plugin-missing-mcp", "missing_mcp"));
        }
        if (url === "https://127.0.0.1/plugin-admin-shared-mcp.json") {
          return Response.json(mcpOnlyPlugin("example/plugin-admin-shared", "member_shared_mcp"));
        }
        if (url === "https://127.0.0.1/plugin-member-shared-mcp.json") {
          return Response.json(mcpOnlyPlugin("example/plugin-member-shared", "member_shared_mcp"));
        }
        if (url === "https://127.0.0.1/plugin-member-new-mcp.json") {
          return Response.json(mcpOnlyPlugin("example/plugin-member-new", "member_new_mcp"));
        }
        const removal = /^https:\/\/127\.0\.0\.1\/plugin-removal-(\d)\.json$/.exec(url);
        if (removal) {
          return Response.json(
            mcpOnlyPlugin(`example/plugin-removal-${removal[1]}`, `removal_${removal[1]}_mcp`),
          );
        }
        if (url === "https://127.0.0.1/inventory.json") {
          return Response.json(openApiDocument());
        }
        return new Response(null, { status: 404 });
      },
    },
  );
}, 180_000);

afterAll(async () => {
  if (client && workspaceId) await deleteWorkspace(client.db, workspaceId).catch(() => undefined);
  await client?.close();
  await shared?.release();
}, 60_000);

const ADMIN = ["workspace:read", "capabilities:manage"];
const MEMBER = ["workspace:read", "connections:read", "connections:write"];

async function authorization(permissions: string[] = ADMIN): Promise<string> {
  return `Bearer ${await signDelegatedAccessToken(DELEGATION_SECRET, {
    accountId,
    workspaceId,
    subjectId,
    permissions: permissions as never,
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}`;
}

async function request(path: string, init: RequestInit = {}, permissions: string[] = ADMIN) {
  return await app.request(`http://x/v1/workspaces/${workspaceId}${path}`, {
    ...init,
    headers: {
      authorization: await authorization(permissions),
      "content-type": "application/json",
      ...init.headers,
    },
  });
}

async function preview(url: string): Promise<PluginPreview> {
  const response = await request("/plugins/preview", {
    method: "POST",
    body: JSON.stringify({ url }),
  });
  if (response.status !== 200) {
    throw new Error(`Plugin preview failed: ${response.status} ${await response.text()}`);
  }
  expect(response.status).toBe(200);
  return (await response.json()) as PluginPreview;
}

async function installResponse(
  url: string,
  previewed: PluginPreview,
  idempotencyKey: string,
  permissions: string[] = ADMIN,
) {
  const expectedComponents = previewed.components.map(({ key, digest }) => ({ key, digest }));
  return await request(
    "/plugins/install",
    {
      method: "POST",
      body: JSON.stringify({
        url,
        expectedManifestDigest: previewed.manifestDigest,
        expectedComponents,
        idempotencyKey,
        ...(previewed.installationVersion
          ? { expectedInstallationVersion: previewed.installationVersion }
          : {}),
      }),
    },
    permissions,
  );
}

async function install(url: string, previewed: PluginPreview, idempotencyKey: string) {
  const response = await installResponse(url, previewed, idempotencyKey);
  if (response.status >= 400) {
    throw new Error(`Plugin install failed: ${response.status} ${await response.text()}`);
  }
  return response;
}

describe("Plugin Skill components with public Skill sources turned off", () => {
  test("a Plugin with a Skill component is refused without reading its source; one without still previews", async () => {
    if (!available || !client) return;
    const sourceReads: string[] = [];
    const recording: GitHubSkillSourceClient = {
      resolveCommit: async (owner, repository) => {
        sourceReads.push(`commit:${owner}/${repository}`);
        return skillCommit;
      },
      listTree: async () => {
        sourceReads.push("tree");
        return [];
      },
      readBlob: async () => {
        sourceReads.push("blob");
        return new Uint8Array();
      },
    };
    const off = new Hono();
    registerPluginRoutes(
      off,
      {
        db: client.db,
        settings: testSettings({
          productAccessMode: "managed",
          delegationSecret: DELEGATION_SECRET,
          publicSkillSourcesEnabled: false,
          mcpServers: [
            {
              id: "docs_mcp",
              name: "Docs MCP",
              url: "https://docs.example.com/mcp",
              allowedTools: ["search", "read"],
              cacheToolsList: true,
              requireApproval: false,
            },
          ],
        }),
      } as ApiRouteDeps,
      {
        github: recording,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url === "https://127.0.0.1/plugin-skill.json") {
            return Response.json(sharedSkillPlugin("example/plugin-skill-off"));
          }
          if (url === "https://127.0.0.1/plugin-mcp.json") {
            return Response.json(mcpOnlyPlugin("example/plugin-mcp-off", "docs_mcp"));
          }
          // A component that fails on its own (an MCP server this deployment
          // does not configure) before or after the Skill.
          const unconfigured = mcpOnlyPlugin("example/plugin-order-off", "missing_mcp")
            .components[0]!;
          const skill = sharedSkillPlugin("example/plugin-order-off").components[0]!;
          if (url === "https://127.0.0.1/plugin-mcp-then-skill.json") {
            return Response.json({
              ...sharedSkillPlugin("example/plugin-mcp-then-skill-off"),
              components: [unconfigured, skill],
            });
          }
          if (url === "https://127.0.0.1/plugin-skill-then-mcp.json") {
            return Response.json({
              ...sharedSkillPlugin("example/plugin-skill-then-mcp-off"),
              components: [skill, unconfigured],
            });
          }
          return new Response(null, { status: 404 });
        },
      },
    );
    const previewOff = async (url: string) =>
      await off.request(`http://x/v1/workspaces/${workspaceId}/plugins/preview`, {
        method: "POST",
        headers: { authorization: await authorization(), "content-type": "application/json" },
        body: JSON.stringify({ url }),
      });
    const refused = await previewOff("https://127.0.0.1/plugin-skill.json");
    expect(refused.status).toBe(404);
    expect(await refused.text()).toContain(
      "Public Skill search and import are turned off on this deployment",
    );
    expect(sourceReads).toEqual([]);
    expect((await previewOff("https://127.0.0.1/plugin-mcp.json")).status).toBe(200);
    // The same answer whichever component comes first.
    for (const url of [
      "https://127.0.0.1/plugin-mcp-then-skill.json",
      "https://127.0.0.1/plugin-skill-then-mcp.json",
    ]) {
      const response = await previewOff(url);
      expect(response.status).toBe(404);
      expect(await response.text()).toContain(
        "Public Skill search and import are turned off on this deployment",
      );
    }
    expect(sourceReads).toEqual([]);
  }, 60_000);
});

describe("Plugin routes", () => {
  test("rolls back when another subject makes a private Skill visible after token comparison", async () => {
    if (!available || !shared) return;
    const subjectB = `user:plugin-visibility-${crypto.randomUUID()}`;
    await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: fixtureAccountExternalId,
      accountName: "Plugin route account",
      workspaceExternalSource: "test",
      workspaceExternalId: fixtureWorkspaceExternalId,
      workspaceName: "Plugin route workspace",
      subjectId: subjectB,
    });
    const source = "https://127.0.0.1/plugin-visibility.json";
    const installed = await (
      await install(source, await preview(source), crypto.randomUUID())
    ).json();
    const path = "/plugins/example%2Fplugin-visibility";
    const visible = await (await request(`${path}/uninstall-preview`)).json();
    const skillId = visible.components[0].skillId as string;
    expect(typeof skillId).toBe("string");
    await changePreferenceRegistryScope(client.db, {
      accountId,
      workspaceId,
      actorSubjectId: subjectB,
      principalKind: "human_session",
      preferenceId: skillId,
      scope: "user",
      expectedScopeVersion: 1,
      authorizeScope: () => {},
      reason: "Move source Skill into subject B private scope",
    });
    const [privateHead] = await shared.admin<
      { provenance: string; scope: string; subject: string }[]
    >`
      SELECT r.provenance_source AS provenance, h.scope, h.scope_subject_id AS subject
      FROM preference_registry_preferences h JOIN preference_registry_revisions r ON r.id=h.active_revision_id
      WHERE h.id=${skillId}::uuid`;
    expect(privateHead).toEqual({ provenance: "portable_skill", scope: "user", subject: subjectB });
    const hiddenPreview = await (await request(`${path}/uninstall-preview`)).json();
    expect(hiddenPreview.components[0].retentionReasons).toEqual(["registry_unavailable"]);
    expect(JSON.stringify(hiddenPreview)).not.toContain(skillId);
    const [owner] = await shared.admin<{ id: string }[]>`
      SELECT pi.id FROM capability_plugin_installations pi
      JOIN capability_plugins p ON p.id=pi.plugin_id
      WHERE pi.workspace_id=${workspaceId}::uuid AND p.plugin_key='example/plugin-visibility'`;
    if (!owner) throw new Error("Plugin installation missing from race fixture");
    // A real database barrier runs at owner DELETE, strictly after comparison.
    // No production hook or timing-based sleep determines the interleaving.
    await shared.admin.unsafe(`CREATE TABLE test_plugin_visibility_barriers (
      workspace_id uuid PRIMARY KEY, owner_id text NOT NULL, lock_key bigint NOT NULL)`);
    await shared.admin.unsafe(`CREATE FUNCTION test_plugin_visibility_barrier() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
      DECLARE barrier_key bigint;
      BEGIN
        SELECT lock_key INTO barrier_key FROM public.test_plugin_visibility_barriers
          WHERE workspace_id=OLD.workspace_id AND owner_id=OLD.owner_id AND OLD.owner_kind='plugin';
        IF barrier_key IS NOT NULL THEN PERFORM pg_advisory_xact_lock(barrier_key); END IF;
        RETURN OLD;
      END $$`);
    await shared.admin.unsafe(`CREATE TRIGGER test_plugin_visibility_barrier
      BEFORE DELETE ON capability_component_owners FOR EACH ROW
      EXECUTE FUNCTION test_plugin_visibility_barrier()`);
    const barrierKey = 739281;
    await shared.admin`INSERT INTO test_plugin_visibility_barriers VALUES (${workspaceId},${owner.id},${barrierKey})`;
    const removalKey = crypto.randomUUID();
    let removal: Promise<Response> | undefined;
    try {
      await shared.admin.begin(async (barrier) => {
        await barrier`SELECT pg_advisory_xact_lock(${barrierKey}::bigint)`;
        const [backend] = await barrier<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        removal = request(path, {
          method: "DELETE",
          body: JSON.stringify({
            expectedInstallationVersion: installed.installationVersion,
            expectedPreviewToken: hiddenPreview.previewToken,
            idempotencyKey: removalKey,
          }),
        });
        const deadline = Date.now() + 10_000;
        let blocked = false;
        while (Date.now() < deadline) {
          const [state] = await shared!.admin<{ blocked: boolean }[]>`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity
              WHERE ${backend!.pid} = ANY(pg_blocking_pids(pid))) AS blocked`;
          if (state?.blocked) {
            blocked = true;
            break;
          }
          await Bun.sleep(10);
        }
        expect(blocked).toBe(true);
        await changePreferenceRegistryScope(client.db, {
          accountId,
          workspaceId,
          actorSubjectId: subjectB,
          principalKind: "human_session",
          preferenceId: skillId,
          scope: "workspace",
          expectedScopeVersion: 2,
          authorizeScope: () => {},
          reason: "Publish B private Skill while A confirmation is paused",
        });
      });
      if (!removal) throw new Error("Removal was not started");
      const response = await removal;
      expect(response.status).toBe(409);
      const conflict = await response.json();
      expect(conflict.code).toBe("plugin_uninstall_preview_changed");
      expect(conflict.preview.components[0].skillId).toBe(skillId);
      expect(conflict.preview.components[0].disposition).toBe("removed");
      const [record] = await listSkillRecords(
        client.db,
        { accountId, workspaceId, subjectId },
        { skillId },
      );
      expect(record?.status).toBe("active");
      const [journal] = await shared.admin<{ count: number }[]>`
        SELECT count(*)::int AS count FROM capability_operations
        WHERE workspace_id=${workspaceId}::uuid AND idempotency_key=${removalKey}`;
      expect(journal?.count).toBe(0);
      expect(await listInstalledPortableSkills(client.db, workspaceId)).toHaveLength(1);
      await shared.admin`DELETE FROM test_plugin_visibility_barriers`;
      const confirmed = await request(path, {
        method: "DELETE",
        body: JSON.stringify({
          expectedInstallationVersion: installed.installationVersion,
          expectedPreviewToken: conflict.preview.previewToken,
          idempotencyKey: removalKey,
        }),
      });
      expect(confirmed.status).toBe(200);
      expect((await confirmed.json()).skillReleases[0].disposition).toBe("deactivated");
    } finally {
      await removal?.catch(() => undefined);
      await shared.admin.unsafe(
        "DROP TRIGGER test_plugin_visibility_barrier ON capability_component_owners",
      );
      await shared.admin.unsafe("DROP FUNCTION test_plugin_visibility_barrier()");
      await shared.admin.unsafe("DROP TABLE test_plugin_visibility_barriers");
    }
  }, 60_000);

  test("installs, shares, updates, resumes idempotently, and safely uninstalls a component BOM", async () => {
    if (!available) return;
    const previewA = await preview("https://127.0.0.1/plugin-a.json");
    expect(previewA).toMatchObject({
      installed: false,
      diff: { added: ["docs", "inventory", "research"], removed: [] },
    });
    expect(previewA.components.map(({ key, kind }) => ({ key, kind }))).toEqual([
      { key: "research", kind: "skill" },
      { key: "inventory", kind: "integration" },
      { key: "docs", kind: "mcp" },
    ]);
    const operationA = crypto.randomUUID();
    const installedA = await install("https://127.0.0.1/plugin-a.json", previewA, operationA);
    expect(installedA.status).toBe(201);
    const installedABody = await installedA.json();
    expect(installedABody).toMatchObject({
      pluginKey: "example/plugin-a",
      version: "1.0.0",
      componentCount: 3,
      status: "installed",
    });
    const listedA = await request("/plugins");
    expect(listedA.status).toBe(200);
    expect(await listedA.json()).toEqual({
      plugins: [
        expect.objectContaining({
          pluginKey: "example/plugin-a",
          version: "1.0.0",
          sourceUrl: "https://127.0.0.1/plugin-a.json",
          manifestDigest: previewA.manifestDigest,
          installationVersion: installedABody.installationVersion,
          componentCount: 3,
          status: "active",
        }),
      ],
    });
    const replayA = await install("https://127.0.0.1/plugin-a.json", previewA, operationA);
    expect(replayA.status).toBe(200);
    expect(await replayA.json()).toEqual(installedABody);
    const currentPreviewA = await preview("https://127.0.0.1/plugin-a.json");
    const missingUpdateFenceA = await request("/plugins/install", {
      method: "POST",
      body: JSON.stringify({
        url: "https://127.0.0.1/plugin-a.json",
        expectedManifestDigest: currentPreviewA.manifestDigest,
        expectedComponents: currentPreviewA.components.map(({ key, digest }) => ({ key, digest })),
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    expect(missingUpdateFenceA.status).toBe(400);
    expect(await missingUpdateFenceA.text()).toBe(
      "Updating a Plugin requires the previewed installation version",
    );
    const reusedOperationA = await installResponse(
      "https://127.0.0.1/plugin-a.json",
      currentPreviewA,
      operationA,
    );
    expect(reusedOperationA.status).toBe(409);
    expect(await reusedOperationA.text()).toBe("Plugin idempotency key was already used");
    expect(await listInstalledPortableSkills(client.db, workspaceId)).toHaveLength(1);
    expect(await listInstalledApiIntegrations(client.db, workspaceId)).toHaveLength(1);
    expect(
      (await listEnabledMcpCapabilityServers(client.db, workspaceId)).map((server) => server.id),
    ).toEqual(["docs_mcp"]);

    const previewB = await preview("https://127.0.0.1/plugin-b.json");
    const installedB = await install(
      "https://127.0.0.1/plugin-b.json",
      previewB,
      crypto.randomUUID(),
    );
    expect(installedB.status).toBe(201);
    const installedBBody = await installedB.json();

    pluginBVersion = 2;
    skillCommit = "b".repeat(40);
    const updatePreviewB = await preview("https://127.0.0.1/plugin-b.json");
    expect(updatePreviewB.diff).toMatchObject({
      changed: ["research"],
      removed: [],
      unchanged: ["docs"],
    });
    const updateOperationB = crypto.randomUUID();
    const conflictedUpdateB = await installResponse(
      "https://127.0.0.1/plugin-b.json",
      updatePreviewB,
      updateOperationB,
    );
    expect(conflictedUpdateB.status).toBe(409);
    expect(await conflictedUpdateB.text()).toBe(
      "Plugin component research is pinned to another version by an installed owner. Update or remove that owner before retrying with the same idempotency key.",
    );

    const uninstallAPreviewResponse = await request(
      "/plugins/example%2Fplugin-a/uninstall-preview",
    );
    const uninstallAPreview = await uninstallAPreviewResponse.json();
    expect(uninstallAPreview.components).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "skill", retainedByOtherOwners: true }),
        expect.objectContaining({ kind: "mcp", retainedByOtherOwners: true }),
        expect.objectContaining({ kind: "integration", retainedByOtherOwners: false }),
      ]),
    );
    expect(uninstallAPreview.previewToken).toMatch(/^[0-9a-f]{64}$/);
    expect(
      uninstallAPreview.components.find((item: { kind: string }) => item.kind === "skill"),
    ).toMatchObject({
      disposition: "retained",
      remainingOwners: [{ kind: "plugin", name: "Plugin B" }],
    });
    const uninstallA = await request("/plugins/example%2Fplugin-a", {
      method: "DELETE",
      body: JSON.stringify({
        expectedInstallationVersion: installedABody.installationVersion,
        expectedPreviewToken: uninstallAPreview.previewToken,
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    expect(uninstallA.status).toBe(200);
    expect((await uninstallA.json()).retainedComponents).toHaveLength(2);
    expect(await listInstalledApiIntegrations(client.db, workspaceId)).toHaveLength(0);
    expect(await listInstalledPortableSkills(client.db, workspaceId)).toHaveLength(0);
    expect(await listEnabledMcpCapabilityServers(client.db, workspaceId)).toHaveLength(0);
    const updatedB = await install(
      "https://127.0.0.1/plugin-b.json",
      updatePreviewB,
      updateOperationB,
    );
    expect(updatedB.status).toBe(200);
    const updatedBBody = await updatedB.json();
    expect(updatedBBody.installationVersion).toBe(installedBBody.installationVersion + 1);
    expect(await listInstalledPortableSkills(client.db, workspaceId)).toHaveLength(1);
    expect(await listEnabledMcpCapabilityServers(client.db, workspaceId)).toHaveLength(1);

    const finalPreview = await (
      await request("/plugins/example%2Fplugin-b/uninstall-preview")
    ).json();
    const finalSkill = finalPreview.components.find(
      (item: { kind: string }) => item.kind === "skill",
    );
    // Keep the database input independent of subsequent receipt assertions.
    const finalSkillId = finalSkill.skillId;
    expect(typeof finalSkillId).toBe("string");
    expect(finalSkill).toMatchObject({
      disposition: "removed",
      retentionReasons: [],
      remainingOwners: [],
    });
    const uninstallB = await request("/plugins/example%2Fplugin-b", {
      method: "DELETE",
      body: JSON.stringify({
        expectedInstallationVersion: updatedBBody.installationVersion,
        expectedPreviewToken: finalPreview.previewToken,
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    expect(uninstallB.status).toBe(200);
    expect((await uninstallB.json()).skillReleases).toEqual([
      expect.objectContaining({
        skillId: finalSkillId,
        disposition: "deactivated",
        eventId: expect.any(String),
      }),
    ]);
    expect(
      await listSkillRecords(
        client.db,
        { accountId, workspaceId, subjectId },
        { skillId: finalSkillId },
      ),
    ).toEqual([expect.objectContaining({ status: "inactive", activeRevisionId: null })]);
    expect(await listInstalledPortableSkills(client.db, workspaceId)).toHaveLength(0);
    expect(await listInstalledApiIntegrations(client.db, workspaceId)).toHaveLength(0);
    expect(await listEnabledMcpCapabilityServers(client.db, workspaceId)).toHaveLength(0);
    expect(await (await request("/plugins")).json()).toEqual({ plugins: [] });
  }, 120_000);

  test("serializes concurrent Plugins that install one shared component identity", async () => {
    if (!available) return;
    const [previewC, previewD] = await Promise.all([
      preview("https://127.0.0.1/plugin-c.json"),
      preview("https://127.0.0.1/plugin-d.json"),
    ]);
    const [installedCResponse, installedDResponse] = await Promise.all([
      install("https://127.0.0.1/plugin-c.json", previewC, crypto.randomUUID()),
      install("https://127.0.0.1/plugin-d.json", previewD, crypto.randomUUID()),
    ]);
    expect(installedCResponse.status).toBe(201);
    expect(installedDResponse.status).toBe(201);
    const installedC = await installedCResponse.json();
    const installedD = await installedDResponse.json();
    expect(await listInstalledPortableSkills(client.db, workspaceId)).toHaveLength(1);
    const [sharedPreviewC, sharedPreviewD] = await Promise.all([
      request("/plugins/example%2Fplugin-c/uninstall-preview").then((response) => response.json()),
      request("/plugins/example%2Fplugin-d/uninstall-preview").then((response) => response.json()),
    ]);

    const sharedUninstallKey = crypto.randomUUID();
    const [uninstallC, uninstallD] = await Promise.all([
      request("/plugins/example%2Fplugin-c", {
        method: "DELETE",
        body: JSON.stringify({
          expectedInstallationVersion: installedC.installationVersion,
          idempotencyKey: sharedUninstallKey,
        }),
      }),
      request("/plugins/example%2Fplugin-d", {
        method: "DELETE",
        body: JSON.stringify({
          expectedInstallationVersion: installedD.installationVersion,
          idempotencyKey: sharedUninstallKey,
        }),
      }),
    ]);
    expect([uninstallC.status, uninstallD.status].sort()).toEqual([200, 409]);
    const completedUninstall = uninstallC.status === 200 ? uninstallC : uninstallD;
    const rejectedUninstall = uninstallC.status === 409 ? uninstallC : uninstallD;
    expect((await completedUninstall.json()).retainedComponents).toHaveLength(1);
    expect(await rejectedUninstall.text()).toBe("Plugin idempotency key was already used");
    expect(await listInstalledPortableSkills(client.db, workspaceId)).toHaveLength(1);

    const retainedPluginKey =
      uninstallC.status === 409 ? "example%2Fplugin-c" : "example%2Fplugin-d";
    const retainedInstallation = uninstallC.status === 409 ? installedC : installedD;
    const staleSharedPreview = uninstallC.status === 409 ? sharedPreviewC : sharedPreviewD;
    const staleOwnerRemoval = await request(`/plugins/${retainedPluginKey}`, {
      method: "DELETE",
      body: JSON.stringify({
        expectedInstallationVersion: retainedInstallation.installationVersion,
        expectedPreviewToken: staleSharedPreview.previewToken,
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    expect(staleOwnerRemoval.status).toBe(409);
    const refreshed = await staleOwnerRemoval.json();
    expect(refreshed.code).toBe("plugin_uninstall_preview_changed");
    expect(refreshed.preview.components[0]).toMatchObject({
      disposition: "removed",
      remainingOwners: [],
      retainedByOtherOwners: false,
    });
    const finalUninstall = await request(`/plugins/${retainedPluginKey}`, {
      method: "DELETE",
      body: JSON.stringify({
        expectedInstallationVersion: retainedInstallation.installationVersion,
        expectedPreviewToken: refreshed.preview.previewToken,
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    expect(finalUninstall.status).toBe(200);
    expect(await listInstalledPortableSkills(client.db, workspaceId)).toHaveLength(0);
  }, 120_000);

  test("rejects source drift and unsafe configured MCP references before mutation", async () => {
    if (!available) return;
    skillCommit = "c".repeat(40);
    const driftPreview = await preview("https://127.0.0.1/plugin-drift.json");
    skillCommit = "d".repeat(40);
    const driftedInstall = await installResponse(
      "https://127.0.0.1/plugin-drift.json",
      driftPreview,
      crypto.randomUUID(),
    );
    expect(driftedInstall.status).toBe(409);
    expect(await driftedInstall.text()).toBe(
      "A Plugin component changed after preview. Review the updated bill of materials.",
    );
    const driftUninstallPreview = await request(
      "/plugins/example%2Fplugin-drift/uninstall-preview",
    );
    expect(await driftUninstallPreview.json()).toMatchObject({ installed: false, components: [] });
    skillCommit = "b".repeat(40);

    const headerMcp = await request("/plugins/preview", {
      method: "POST",
      body: JSON.stringify({ url: "https://127.0.0.1/plugin-header-mcp.json" }),
    });
    expect(headerMcp.status).toBe(422);
    expect(await headerMcp.text()).toBe(
      "Plugin MCP reference header_mcp cannot copy deployment header credentials",
    );
    const personalMcp = await request("/plugins/preview", {
      method: "POST",
      body: JSON.stringify({ url: "https://127.0.0.1/plugin-personal-mcp.json" }),
    });
    expect(personalMcp.status).toBe(422);
    expect(await personalMcp.text()).toBe(
      "Plugin MCP reference personal_mcp cannot auto-activate a Personal Connection",
    );
    const missingMcp = await request("/plugins/preview", {
      method: "POST",
      body: JSON.stringify({ url: "https://127.0.0.1/plugin-missing-mcp.json" }),
    });
    expect(missingMcp.status).toBe(422);
    expect(await missingMcp.text()).toBe(
      "Plugin references MCP server missing_mcp, which is not configured by this deployment",
    );
  }, 120_000);

  test("fences customization after preview and preserves the named Skill after refreshed confirmation", async () => {
    if (!available) return;
    const source = "https://127.0.0.1/plugin-drift.json";
    const installed = await (
      await install(source, await preview(source), crypto.randomUUID())
    ).json();
    const path = "/plugins/example%2Fplugin-drift";
    const before = await (await request(`${path}/uninstall-preview`)).json();
    const component = before.components[0];
    expect(component).toMatchObject({
      kind: "skill",
      disposition: "removed",
      retainedByOtherOwners: false,
    });
    const serviceAuthorization = `Bearer ${await signDelegatedAccessToken(DELEGATION_SECRET, {
      accountId,
      workspaceId,
      subjectId,
      permissions: ["workspace:read", "capabilities:manage"],
      principalKind: "service",
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}`;
    const forbidden = await request(path, {
      method: "DELETE",
      headers: { authorization: serviceAuthorization },
      body: JSON.stringify({
        expectedInstallationVersion: installed.installationVersion,
        expectedPreviewToken: before.previewToken,
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    expect(forbidden.status).toBe(403);
    expect(await listInstalledPortableSkills(client.db, workspaceId)).toHaveLength(1);
    const [record] = await listSkillRecords(
      client.db,
      { accountId, workspaceId, subjectId },
      { skillId: component.skillId },
    );
    expect(record).toBeDefined();
    const files = [
      {
        path: "SKILL.md",
        content:
          "---\nname: my-custom-research\ndescription: User-owned research guidance\n---\nKeep this customized guidance.\n",
      },
    ];
    const customized = await applySkillLifecycle(
      client.db,
      {
        accountId,
        workspaceId,
        actor: { kind: "human", principalKind: "human_session", subjectId },
      },
      {
        operation: "save",
        operationId: crypto.randomUUID(),
        skillId: component.skillId,
        expectedRevisionId: record!.revisionId,
        expectedScopeVersion: record!.scopeVersion,
        files,
        reason: "Customize before removal confirmation",
      },
    );
    const key = crypto.randomUUID();
    const stale = await request(path, {
      method: "DELETE",
      body: JSON.stringify({
        expectedInstallationVersion: installed.installationVersion,
        expectedPreviewToken: before.previewToken,
        idempotencyKey: key,
      }),
    });
    expect(stale.status).toBe(409);
    const conflict = await stale.json();
    expect(conflict.code).toBe("plugin_uninstall_preview_changed");
    expect(conflict.preview.previewToken).not.toBe(before.previewToken);
    expect(conflict.preview.components[0]).toMatchObject({
      name: "my-custom-research",
      skillId: component.skillId,
      disposition: "retained",
      retentionReasons: ["customized"],
      remainingOwners: [],
      retainedByOtherOwners: false,
    });
    expect(await listInstalledPortableSkills(client.db, workspaceId)).toHaveLength(1);
    const confirmedRequest = {
      expectedInstallationVersion: installed.installationVersion,
      expectedPreviewToken: conflict.preview.previewToken,
      idempotencyKey: key,
    };
    const removed = await request(path, {
      method: "DELETE",
      body: JSON.stringify(confirmedRequest),
    });
    expect(removed.status).toBe(200);
    const receipt = await removed.json();
    expect(receipt.retainedComponents).toEqual([component.capabilityId]);
    expect(receipt.skillReleases).toEqual([
      expect.objectContaining({
        skillId: component.skillId,
        disposition: "preserved",
        revisionId: customized.revisionId,
      }),
    ]);
    expect(
      await listSkillRecords(
        client.db,
        { accountId, workspaceId, subjectId },
        { skillId: component.skillId },
      ),
    ).toEqual([expect.objectContaining({ files })]);
    expect(await listInstalledPortableSkills(client.db, workspaceId)).toHaveLength(0);
    // The failed comparison did not consume the key, and successful replay does
    // not compare against the now-disabled installation or remove the Skill.
    const replay = await request(path, {
      method: "DELETE",
      body: JSON.stringify(confirmedRequest),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(receipt);
  }, 120_000);

  test("a member adds a new plugin, never updates one or rewrites a configured server", async () => {
    if (!available || !shared) return;
    const status = async (capabilityId: string) => {
      const [row] = await shared!.admin<{ status: string; config: Record<string, unknown> }[]>`
        select status, config from capability_installations
        where workspace_id = ${workspaceId} and capability_id = ${capabilityId}`;
      return row ?? null;
    };
    // A member adds a plugin whose components are all new.
    const newUrl = "https://127.0.0.1/plugin-member-new-mcp.json";
    const firstPreview = await preview(newUrl);
    const key = crypto.randomUUID();
    const added = await installResponse(newUrl, firstPreview, key, MEMBER);
    expect(added.status).toBe(201);
    expect((await status("mcp:configured:member_new_mcp"))?.status).toBe("active");
    // Retrying the same request replays it.
    const replayed = await installResponse(newUrl, firstPreview, key, MEMBER);
    expect(replayed.status).toBe(200);
    expect(((await replayed.json()) as { status: string }).status).toBe("installed");
    // An install that stopped partway resumes when the member retries it.
    await shared.admin`update capability_operations set status = 'running', result = null, completed_at = null
      where workspace_id = ${workspaceId} and idempotency_key = ${key}`;
    await shared.admin`update capability_plugin_installations set status = 'needs_attention'
      where workspace_id = ${workspaceId} and id = (
        select (metadata ->> 'pluginOwnerInstallationId')::uuid from capability_installations
        where workspace_id = ${workspaceId} and capability_id = 'mcp:configured:member_new_mcp')`;
    const resumed = await installResponse(newUrl, firstPreview, key, MEMBER);
    expect(resumed.status).toBeLessThan(300);
    const [plugin] = await shared.admin<{ status: string }[]>`
      select status from capability_plugin_installations where workspace_id = ${workspaceId} and id = (
        select (metadata ->> 'pluginOwnerInstallationId')::uuid from capability_installations
        where workspace_id = ${workspaceId} and capability_id = 'mcp:configured:member_new_mcp')`;
    expect(plugin?.status).toBe("active");
    // Updating it once it is installed stays with admins.
    const update = await installResponse(
      newUrl,
      await preview(newUrl),
      crypto.randomUUID(),
      MEMBER,
    );
    expect(update.status).toBe(403);
    expect(await update.text()).toContain("Only an admin can update it");

    // An admin's plugin set up a configured server, then an admin turned it off.
    const adminUrl = "https://127.0.0.1/plugin-admin-shared-mcp.json";
    await install(adminUrl, await preview(adminUrl), crypto.randomUUID());
    await shared.admin`update capability_installations set status = 'disabled'
      where workspace_id = ${workspaceId} and capability_id = 'mcp:configured:member_shared_mcp'`;
    const before = await status("mcp:configured:member_shared_mcp");
    // A member's other plugin with the same server never turns it back on or rewrites it.
    const memberUrl = "https://127.0.0.1/plugin-member-shared-mcp.json";
    const refused = await installResponse(
      memberUrl,
      await preview(memberUrl),
      crypto.randomUUID(),
      MEMBER,
    );
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("Only an admin can install this plugin");
    expect(await status("mcp:configured:member_shared_mcp")).toEqual(before);
    expect(before?.status).toBe("disabled");
  }, 60_000);

  test("a member removes only plugins they added; an admin removes any", async () => {
    if (!available || !shared) return;
    const urlFor = (n: number) => `https://127.0.0.1/plugin-removal-${n}.json`;
    const keyFor = (n: number) => `example/plugin-removal-${n}`;
    // 1: the member's own. 2: an admin's. 3: another member's. 4: no recorded installer.
    const memberAdd = await installResponse(
      urlFor(1),
      await preview(urlFor(1)),
      crypto.randomUUID(),
      MEMBER,
    );
    expect(memberAdd.status).toBe(201);
    for (const n of [2, 3, 4])
      await install(urlFor(n), await preview(urlFor(n)), crypto.randomUUID());
    const installers: Record<number, string> = {
      2: `user:plugin-route-admin-${crypto.randomUUID()}`,
      3: `user:plugin-route-member-${crypto.randomUUID()}`,
      4: "unattributed-legacy",
    };
    for (const [n, installer] of Object.entries(installers)) {
      await shared.admin`update capability_plugin_installations set installed_by_subject_id = ${installer}
        where workspace_id = ${workspaceId} and plugin_id = (
          select id from capability_plugins where workspace_id = ${workspaceId} and plugin_key = ${keyFor(Number(n))})`;
    }
    const removable = async (permissions: string[]) => {
      const listed = (await (await request("/plugins", {}, permissions)).json()) as {
        plugins: { pluginKey: string; canRemove?: boolean; installedBySubjectId?: unknown }[];
      };
      const rows = listed.plugins.filter((plugin) =>
        plugin.pluginKey.startsWith("example/plugin-removal-"),
      );
      // The installer stays on the server; the list carries only the decision.
      expect(rows.some((plugin) => "installedBySubjectId" in plugin)).toBe(false);
      return Object.fromEntries(rows.map((plugin) => [plugin.pluginKey, plugin.canRemove]));
    };
    expect(await removable(MEMBER)).toEqual({
      [keyFor(1)]: true,
      [keyFor(2)]: false,
      [keyFor(3)]: false,
      [keyFor(4)]: false,
    });
    expect(await removable(ADMIN)).toEqual({
      [keyFor(1)]: true,
      [keyFor(2)]: true,
      [keyFor(3)]: true,
      [keyFor(4)]: true,
    });
    const remove = async (n: number, permissions: string[]) => {
      const impact = await (
        await request(
          `/plugins/${encodeURIComponent(keyFor(n))}/uninstall-preview`,
          {},
          permissions,
        )
      ).json();
      return await request(
        `/plugins/${encodeURIComponent(keyFor(n))}`,
        {
          method: "DELETE",
          body: JSON.stringify({
            expectedInstallationVersion: impact.installationVersion,
            expectedPreviewToken: impact.previewToken,
            idempotencyKey: crypto.randomUUID(),
          }),
        },
        permissions,
      );
    };
    for (const n of [2, 3, 4]) {
      const refused = await remove(n, MEMBER);
      expect(refused.status).toBe(403);
      expect(await refused.text()).toContain(
        "Only an admin can remove a plugin someone else added",
      );
    }
    expect((await remove(1, MEMBER)).status).toBe(200);
    for (const n of [2, 3, 4]) expect((await remove(n, ADMIN)).status).toBe(200);
    expect(await removable(ADMIN)).toEqual({});
  }, 90_000);
});
