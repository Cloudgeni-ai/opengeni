import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import type { ApiRouteDeps, GitHubSkillSourceClient } from "@opengeni/core";
import { bootstrapWorkspace, createDb, deleteWorkspace, type DbClient } from "@opengeni/db";
import { migrate } from "@opengeni/db/migrate";
import { listSkillLibraryEntries } from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import postgres from "postgres";

import { registerSkillRoutes } from "../src/routes/skills";
import { registerPreferenceRegistryRoutes } from "../src/routes/preference-registry";

const delegationSecret = "portable-skill-route-secret";
let skillMarkdown = `---
name: release-operator
description: Prepare, verify, and publish a safe release.
---
# Release operator
`;

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let app: Hono | null = null;
let available = true;
let accountId = "";
let workspaceId = "";
let subjectId = "";
let sourceCommit = "a".repeat(40);

const github: GitHubSkillSourceClient = {
  resolveCommit: async () => sourceCommit,
  listTree: async () => [
    {
      path: "release-operator/SKILL.md",
      type: "blob",
      mode: "100644",
      sha: "b".repeat(40),
      size: Buffer.byteLength(skillMarkdown),
    },
  ],
  readBlob: async () => new TextEncoder().encode(skillMarkdown),
};

beforeAll(async () => {
  const adminUrl = process.env.OPENGENI_API_PORTABLE_SKILLS_TEST_POSTGRES_ADMIN_URL;
  const appUrl = process.env.OPENGENI_API_PORTABLE_SKILLS_TEST_POSTGRES_APP_URL;
  if ((adminUrl && !appUrl) || (!adminUrl && appUrl)) {
    throw new Error(
      "OPENGENI_API_PORTABLE_SKILLS_TEST_POSTGRES_ADMIN_URL and OPENGENI_API_PORTABLE_SKILLS_TEST_POSTGRES_APP_URL must be set together",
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
    shared = await acquireSharedTestDatabase("api-portable-skills");
  }
  if (!shared) {
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[api-portable-skills] docker unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
  subjectId = `user:portable-skill-route-${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `portable-skill-route-account-${crypto.randomUUID()}`,
    accountName: "Portable Skill route account",
    workspaceExternalSource: "test",
    workspaceExternalId: `portable-skill-route-workspace-${crypto.randomUUID()}`,
    workspaceName: "Portable Skill route workspace",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  accountId = grant.accountId;
  workspaceId = grant.workspaceId;
  app = new Hono();
  registerPreferenceRegistryRoutes(app, {
    db: client.db,
    settings: testSettings({ productAccessMode: "managed", delegationSecret }),
  } as ApiRouteDeps);
  registerSkillRoutes(
    app,
    {
      db: client.db,
      settings: testSettings({
        productAccessMode: "managed",
        delegationSecret,
      }),
    } as ApiRouteDeps,
    { github },
  );
}, 180_000);

afterAll(async () => {
  if (client && workspaceId) await deleteWorkspace(client.db, workspaceId).catch(() => undefined);
  await client?.close();
  await shared?.release();
}, 60_000);

async function auth(): Promise<string> {
  return `Bearer ${await signDelegatedAccessToken(delegationSecret, {
    accountId,
    workspaceId,
    subjectId,
    permissions: ["workspace:read", "capabilities:manage", "workspace:admin"],
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1_000) + 3_600,
  })}`;
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  return await app!.request(`http://x/v1/workspaces/${workspaceId}${path}`, {
    ...init,
    headers: {
      authorization: await auth(),
      "content-type": "application/json",
      ...init.headers,
    },
  });
}

describe("public Skill sources setting", () => {
  test("turned off, search, preview and install refuse without an outbound request; uploads and the library still work", async () => {
    if (!available || !client) return;
    const sourceReads: string[] = [];
    const recordingGithub: GitHubSkillSourceClient = {
      downloadSnapshot: async (owner, repository, slug) => {
        sourceReads.push(`snapshot:${owner}/${repository}/${slug}`);
        return [{ path: "SKILL.md", content: skillMarkdown }];
      },
      resolveCommit: async (owner, repository) => {
        sourceReads.push(`commit:${owner}/${repository}`);
        return sourceCommit;
      },
      listTree: async () => {
        sourceReads.push("tree");
        return [];
      },
      readBlob: async () => {
        sourceReads.push("blob");
        return new TextEncoder().encode(skillMarkdown);
      },
    };
    const offSettings = testSettings({
      productAccessMode: "managed",
      delegationSecret,
      publicSkillSourcesEnabled: false,
    });
    // Once with a source client the route was handed, once with its own.
    const handed = new Hono();
    registerSkillRoutes(handed, { db: client.db, settings: offSettings } as ApiRouteDeps, {
      github: recordingGithub,
    });
    const own = new Hono();
    registerSkillRoutes(own, { db: client.db, settings: offSettings } as ApiRouteDeps);
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      requests.push(String(input instanceof Request ? input.url : input));
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;
    try {
      for (const offApp of [handed, own]) {
        const call = async (path: string, init: RequestInit = {}) =>
          await offApp.request(`http://x/v1/workspaces/${workspaceId}${path}`, {
            ...init,
            headers: { authorization: await auth(), "content-type": "application/json" },
          });
        const refusals = [
          await call("/skills/search?q=release"),
          await call("/skills/preview", {
            method: "POST",
            body: JSON.stringify({ url: "https://skills.sh/acme/skills/release-operator" }),
          }),
          await call("/skills/preview", {
            method: "POST",
            body: JSON.stringify({ url: "https://github.com/acme/skills/tree/main/release" }),
          }),
          await call("/skills/install", {
            method: "POST",
            body: JSON.stringify({
              url: "https://skills.sh/acme/skills/release-operator",
              expectedSourceCommit: "a".repeat(40),
              expectedContentSha256: "0".repeat(64),
            }),
          }),
        ];
        for (const refusal of refusals) {
          expect(refusal.status).toBe(404);
          expect(await refusal.text()).toContain(
            "Public Skill search and import are turned off on this deployment",
          );
        }
        // Installed Skills and the built-in library are still listed.
        expect((await call("/skills")).status).toBe(200);
        expect((await call("/skills/library")).status).toBe(200);
      }
      // A Skill uploaded directly is saved as before.
      const skillId = crypto.randomUUID();
      const saved = await handed.request(
        `http://x/v1/workspaces/${workspaceId}/skills/content/save`,
        {
          method: "POST",
          headers: { authorization: await auth(), "content-type": "application/json" },
          body: JSON.stringify({
            skillId,
            operationId: crypto.randomUUID(),
            expectedRevisionId: null,
            expectedScopeVersion: 1,
            scope: "workspace",
            stableKey: `uploaded-${skillId}`,
            files: [{ path: "SKILL.md", content: skillMarkdown }],
            reason: "Uploaded with public sources off",
          }),
        },
      );
      expect(saved.status).toBe(200);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(sourceReads).toEqual([]);
    expect(requests).toEqual([]);
  }, 60_000);
});

describe("portable Skill routes", () => {
  test("a key-only deployment's operator saves and removes workspace Skills with its key", async () => {
    if (!available || !shared || !client) throw new Error("PostgreSQL required");
    // Configured mode without delegation: the deployment-key check runs in the
    // global auth middleware, and routes see the operator's configured grant.
    const configured = new Hono();
    registerSkillRoutes(
      configured,
      {
        db: client.db,
        settings: testSettings({ productAccessMode: "configured", delegationSecret: undefined }),
      } as ApiRouteDeps,
      { github },
    );
    const context = await bootstrapWorkspace(client.db, {
      accountExternalSource: "opengeni:configured",
      accountExternalId: "default",
      accountName: "Configured",
      workspaceExternalSource: "opengeni:configured",
      workspaceExternalId: "default",
      workspaceName: "Configured",
      subjectId: "configured:key",
      subjectLabel: "Configured key",
    });
    const grant = context.workspaceGrants[0]!;
    expect(grant.principalKind).toBe("configured_key");
    const call = async (path: string, body: unknown) =>
      await configured.request(`http://x/v1/workspaces/${grant.workspaceId}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const skillId = crypto.randomUUID();
    const created = await call("/skills/content/save", {
      skillId,
      operationId: crypto.randomUUID(),
      expectedRevisionId: null,
      expectedScopeVersion: 1,
      scope: "workspace",
      stableKey: `operator-${skillId}`,
      files: [{ path: "SKILL.md", content: skillMarkdown }],
      reason: "Operator fixture",
    });
    expect(created.status).toBe(200);
    const saved = await created.json();
    const removed = await call(`/skills/content/${skillId}/remove`, {
      operationId: crypto.randomUUID(),
      expectedRevisionId: saved.revisionId,
      expectedScopeVersion: 1,
      reason: "Operator removal",
    });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ removed: true, outcome: "applied" });
  });

  test("human removal rejects stale versions and replays after deleting saved Skills", async () => {
    if (!available || !shared) throw new Error("PostgreSQL required for removal verification");
    const skillId = crypto.randomUUID();
    const created = await request("/skills/content/save", {
      method: "POST",
      body: JSON.stringify({
        skillId,
        operationId: crypto.randomUUID(),
        expectedRevisionId: null,
        expectedScopeVersion: 1,
        stableKey: `remove-direct-${skillId}`,
        files: [{ path: "SKILL.md", content: skillMarkdown }],
        reason: "Removal fixture",
      }),
    });
    expect(created.status).toBe(200);
    const saved = await created.json();
    const body = {
      operationId: crypto.randomUUID(),
      expectedRevisionId: saved.revisionId,
      expectedScopeVersion: 1,
      reason: "Remove saved skill",
    };
    const remove = (input: unknown, headers?: HeadersInit) =>
      request(`/skills/content/${skillId}/remove`, {
        method: "POST",
        body: JSON.stringify(input),
        headers,
      });
    expect((await remove({ ...body, expectedScopeVersion: 2 })).status).toBe(409);
    const limited = await signDelegatedAccessToken(delegationSecret, {
      accountId,
      workspaceId,
      subjectId,
      permissions: ["workspace:read"],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    expect((await remove(body, { authorization: `Bearer ${limited}` })).status).toBe(403);
    const service = await signDelegatedAccessToken(delegationSecret, {
      accountId,
      workspaceId,
      subjectId,
      permissions: ["workspace:read", "workspace:admin"],
      principalKind: "service",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    expect((await remove(body, { authorization: `Bearer ${service}` })).status).toBe(403);
    const response = await remove(body);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      removed: true,
      outcome: "applied",
      replayed: false,
    });
    expect((await request(`/skills/content/${skillId}`)).status).toBe(404);
    const replay = await remove(body);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ removed: true, replayed: true });
    expect((await remove({ ...body, reason: "Changed payload" })).status).toBe(409);
    expect((await remove({ ...body, operationId: crypto.randomUUID() })).status).toBe(404);
  });
  test("permanent deletion approval replays through HTTP after the Skill is gone", async () => {
    if (!available || !shared) return;
    const skillId = crypto.randomUUID();
    const created = await request("/skills/content/save", {
      method: "POST",
      body: JSON.stringify({
        skillId,
        operationId: crypto.randomUUID(),
        expectedRevisionId: null,
        expectedScopeVersion: 1,
        stableKey: `remove-${skillId}`,
        files: [{ path: "SKILL.md", content: skillMarkdown }],
        reason: "Removal fixture",
      }),
    });
    expect(created.status).toBe(200);
    const saved = await created.json();
    const removalOperationId = crypto.randomUUID();
    // Seed the same immutable pending proposal emitted by the agent lifecycle;
    // the HTTP surface only admits human decisions, not agent writes.
    const [proposal] = await shared.admin`INSERT INTO preference_registry_revisions
      (account_id,preference_id,title,description,content,content_hash,conflict_strategy,
       provenance_source,provenance_source_id,trust,created_by_subject_id,corrects_revision_id,
       skill_files,skill_activation_mode,skill_removal_operation_id)
      SELECT account_id,preference_id,title,description,content,content_hash,'override',
        'agent',${crypto.randomUUID()},'untrusted_proposal',${subjectId},id,
        skill_files,skill_activation_mode,${removalOperationId}
      FROM preference_registry_revisions WHERE id=${saved.revisionId} RETURNING id`;
    const skillReview = {
      sourceOperationId: removalOperationId,
      removalOperationId,
      skillId,
      revisionId: proposal!.id,
      expectedRevisionId: saved.revisionId,
      expectedScopeVersion: 1,
    };
    await shared.admin`INSERT INTO skill_write_receipts(account_id,workspace_id,operation_id,fingerprint,actor,receipt)
      VALUES(${accountId},${workspaceId},${removalOperationId},'http-removal-fixture',
        ${shared.admin.json({ kind: "agent" })},${shared.admin.json({ outcome: "pending", skillId, skillReview })})`;
    const body = {
      operationId: crypto.randomUUID(),
      revisionId: proposal!.id,
      expectedRevisionId: saved.revisionId,
      expectedScopeVersion: 1,
      removalOperationId,
      reason: "Approve deletion",
    };
    const apply = () =>
      request(`/skills/content/${skillId}/approve`, { method: "POST", body: JSON.stringify(body) });
    const first = await apply();
    expect(first.status).toBe(200);
    const receipt = await first.json();
    expect(receipt).toMatchObject({ removed: true, replayed: false });
    expect((await request(`/skills/content/${skillId}`)).status).toBe(404);
    const retry = await apply();
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ ...receipt, replayed: true });
    const changed = await request(`/skills/content/${skillId}/approve`, {
      method: "POST",
      body: JSON.stringify({ ...body, reason: "Changed retry" }),
    });
    expect(changed.status).toBe(409);
  });
  test("legacy metadata-writing endpoints are retired without changing content", async () => {
    if (!available) return;
    const before = await request("/skills/content").then((response) => response.json());
    for (const path of [
      "proposals",
      `${crypto.randomUUID()}/activate`,
      `${crypto.randomUUID()}/correct`,
    ]) {
      const response = await request(`/preferences/${path}`, { method: "POST", body: "{}" });
      expect(response.status).toBe(410);
      expect(await response.json()).toMatchObject({ code: "SKILL_FILE_LIFECYCLE_REQUIRED" });
    }
    expect(await request("/skills/content").then((response) => response.json())).toEqual(before);
  });

  test("the Skills list filters by scope, server-side", async () => {
    if (!available) return;
    const save = async (scope: "workspace" | "user") => {
      const skillId = crypto.randomUUID();
      const response = await request("/skills/content/save", {
        method: "POST",
        body: JSON.stringify({
          skillId,
          operationId: crypto.randomUUID(),
          expectedRevisionId: null,
          expectedScopeVersion: 1,
          scope,
          stableKey: `filter-${scope}-${skillId}`,
          files: [{ path: "SKILL.md", content: skillMarkdown }],
          reason: "Filter fixture",
        }),
      });
      expect(response.status).toBe(200);
      return skillId;
    };
    const team = await save("workspace");
    const mine = await save("user");
    const list = async (query: string) =>
      (
        (await (await request(`/skills/content?limit=250&${query}`)).json()) as {
          skills: { id: string; scope: string; source: unknown }[];
        }
      ).skills;
    const user = await list("scope=user");
    expect(user.map((skill) => skill.id)).toContain(mine);
    expect(user.map((skill) => skill.id)).not.toContain(team);
    expect(user.every((skill) => skill.scope === "user")).toBe(true);
    const workspace = await list("scope=workspace");
    expect(workspace.map((skill) => skill.id)).toContain(team);
    expect(workspace.every((skill) => skill.scope === "workspace")).toBe(true);
    expect((await request("/skills/content?scope=everyone")).status).toBe(422);
  });

  test("an invalid save names the fields it is missing", async () => {
    if (!available) return;
    const response = await request("/skills/content/save", {
      method: "POST",
      body: JSON.stringify({
        skillId: crypto.randomUUID(),
        operationId: crypto.randomUUID(),
        expectedRevisionId: null,
        expectedScopeVersion: 1,
        scope: "team",
        files: [{ path: "SKILL.md", content: skillMarkdown }],
        reason: "Create test Skill",
      }),
    });
    expect(response.status).toBe(422);
    const message = await response.text();
    expect(message).toStartWith("Invalid Skill request: ");
    expect(message).toContain("scope: ");
    expect(message).toContain("stableKey: ");
  });
  test("shared content routes preserve folders, replay saves, reject stale heads and restore history", async () => {
    if (!available) return;
    const skillId = crypto.randomUUID();
    const initial = {
      skillId,
      operationId: crypto.randomUUID(),
      expectedRevisionId: null,
      expectedScopeVersion: 1,
      stableKey: `authored-${skillId}`,
      files: [
        { path: "SKILL.md", content: skillMarkdown },
        { path: "references/checks.txt", content: "Original checks" },
      ],
      reason: "Create test Skill",
    };
    const create = await request("/skills/content/save", {
      method: "POST",
      body: JSON.stringify(initial),
    });
    expect(create.status).toBe(200);
    const first = await create.json();
    expect(first).toMatchObject({ skillId, outcome: "applied", replayed: false });
    const replay = await request("/skills/content/save", {
      method: "POST",
      body: JSON.stringify(initial),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ revisionId: first.revisionId, replayed: true });
    const update = {
      ...initial,
      operationId: crypto.randomUUID(),
      expectedRevisionId: first.revisionId,
      files: [{ path: "references/checks.txt", content: "Updated checks" }],
    };
    const saved = await request("/skills/content/save", {
      method: "POST",
      body: JSON.stringify(update),
    });
    expect(saved.status).toBe(200);
    const second = await saved.json();
    const read = await request(`/skills/content/${skillId}`);
    expect(read.status).toBe(200);
    const currentContent = await read.json();
    expect(currentContent.title).toBe("release-operator");
    expect(currentContent.description).toBe("Prepare, verify, and publish a safe release.");
    expect(currentContent.files).toEqual([
      { path: "SKILL.md", content: skillMarkdown },
      { path: "references/checks.txt", content: "Updated checks" },
    ]);
    const stale = await request("/skills/content/save", {
      method: "POST",
      body: JSON.stringify({ ...update, operationId: crypto.randomUUID() }),
    });
    expect(stale.status).toBe(409);
    const restore = await request(`/skills/content/${skillId}/restore`, {
      method: "POST",
      body: JSON.stringify({
        operationId: crypto.randomUUID(),
        revisionId: first.revisionId,
        expectedRevisionId: second.revisionId,
        expectedScopeVersion: 1,
        reason: "Restore original checks",
      }),
    });
    expect(restore.status).toBe(200);
    expect((await restore.json()).revisionId).not.toBe(first.revisionId);
    const restored = await request(`/skills/content/${skillId}`).then((response) =>
      response.json(),
    );
    expect(restored.files).toEqual(initial.files);
    const inventory = await request("/skills/content").then((response) => response.json());
    expect(
      inventory.skills.find((skill: { id: string }) => skill.id === skillId),
    ).not.toHaveProperty("files");
    const invalid = await request("/skills/content/save", {
      method: "POST",
      body: JSON.stringify({
        ...initial,
        skillId: crypto.randomUUID(),
        operationId: crypto.randomUUID(),
        files: [{ path: "../SKILL.md", content: "Invalid" }],
      }),
    });
    expect(invalid.status).toBe(400);
    const missingFrontmatter = await request("/skills/content/save", {
      method: "POST",
      body: JSON.stringify({
        ...initial,
        skillId: crypto.randomUUID(),
        operationId: crypto.randomUUID(),
        files: [{ path: "SKILL.md", content: "Instructions without metadata" }],
      }),
    });
    expect(missingFrontmatter.status).toBe(400);
    const separateMetadata = await request("/skills/content/save", {
      method: "POST",
      body: JSON.stringify({
        ...initial,
        title: "Competing name",
        description: "Competing summary",
      }),
    });
    expect(separateMetadata.status).toBe(422);
    const malformed = await request("/skills/content/save", { method: "POST", body: "{" });
    expect(malformed.status).toBe(422);
    const secondSkillId = crypto.randomUUID();
    const additional = await request("/skills/content/save", {
      method: "POST",
      body: JSON.stringify({
        ...initial,
        skillId: secondSkillId,
        operationId: crypto.randomUUID(),
        stableKey: `authored-${secondSkillId}`,
      }),
    });
    expect(additional.status).toBe(200);
    const firstPage = await request("/skills/content?limit=1").then((response) => response.json());
    expect(firstPage.skills).toHaveLength(1);
    expect(firstPage.nextCursor).toBeString();
    const secondPage = await request(
      `/skills/content?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
    ).then((response) => response.json());
    expect(secondPage.skills).toHaveLength(1);
    expect(secondPage.skills[0].id).not.toBe(firstPage.skills[0].id);
    expect((await request("/skills/content?cursor=invalid")).status).toBe(422);
  }, 60_000);

  test("installs and lists an exact reviewed curated-library Skill", async () => {
    if (!available) return;
    const entry = listSkillLibraryEntries()[0]!;
    const encodedLibraryId = encodeURIComponent(entry.id);

    const drifted = await request(`/skills/library/${encodedLibraryId}/install`, {
      method: "POST",
      body: JSON.stringify({
        expectedVersion: entry.version,
        expectedContentSha256: "0".repeat(64),
      }),
    });
    expect(drifted.status).toBe(409);

    const installedResponse = await request(`/skills/library/${encodedLibraryId}/install`, {
      method: "POST",
      body: JSON.stringify({
        expectedVersion: entry.version,
        expectedContentSha256: entry.contentSha256,
      }),
    });
    expect(installedResponse.status).toBe(201);
    const installed = await installedResponse.json();
    expect(installed).toMatchObject({
      capabilityId: `skill:${entry.id}`,
      source: "library",
      version: entry.version,
      sourceCommit: entry.sourceCommit,
      contentSha256: entry.contentSha256,
      status: "installed",
    });

    const listedResponse = await request("/skills");
    expect(listedResponse.status).toBe(200);
    expect(await listedResponse.json()).toEqual({
      skills: [
        expect.objectContaining({
          capabilityId: `skill:${entry.id}`,
          pluginKey: `skill/library/${entry.id}`,
          installationVersion: installed.installationVersion,
          source: "library",
          version: entry.version,
          sourceCommit: entry.sourceCommit,
          contentSha256: entry.contentSha256,
          owners: [
            {
              kind: "direct",
              id: `skill:${entry.id}`,
              removable: true,
            },
          ],
        }),
      ],
    });

    const replayedResponse = await request(`/skills/library/${encodedLibraryId}/install`, {
      method: "POST",
      body: JSON.stringify({
        expectedVersion: entry.version,
        expectedContentSha256: entry.contentSha256,
      }),
    });
    expect(replayedResponse.status).toBe(200);
    expect(await replayedResponse.json()).toMatchObject({
      capabilityId: `skill:${entry.id}`,
      installationVersion: installed.installationVersion,
      source: "library",
      version: entry.version,
    });

    const updatedResponse = await request(`/skills/library/${encodedLibraryId}/install`, {
      method: "POST",
      body: JSON.stringify({
        expectedVersion: entry.version,
        expectedContentSha256: entry.contentSha256,
        expectedInstallationVersion: installed.installationVersion,
      }),
    });
    expect(updatedResponse.status).toBe(200);
    expect(await updatedResponse.json()).toMatchObject({
      capabilityId: `skill:${entry.id}`,
      installationVersion: installed.installationVersion,
      source: "library",
      version: entry.version,
    });
  }, 60_000);

  test("previews exact content, fences source drift, installs, and OCC-uninstalls", async () => {
    if (!available) return;
    const sourceUrl = "https://skills.sh/acme/skills/release-operator";
    const previewResponse = await request("/skills/preview", {
      method: "POST",
      body: JSON.stringify({ url: sourceUrl }),
    });
    expect(previewResponse.status).toBe(200);
    const preview = await previewResponse.json();
    expect(preview).toMatchObject({
      source: "skills_sh",
      sourceCommit: "a".repeat(40),
      name: "release-operator",
      files: [{ path: "SKILL.md" }],
      installed: false,
      installationVersion: null,
    });

    sourceCommit = "c".repeat(40);
    const drifted = await request("/skills/install", {
      method: "POST",
      body: JSON.stringify({
        url: sourceUrl,
        expectedSourceCommit: preview.sourceCommit,
        expectedContentSha256: preview.contentSha256,
      }),
    });
    expect(drifted.status).toBe(409);

    sourceCommit = "a".repeat(40);
    const installedResponse = await request("/skills/install", {
      method: "POST",
      body: JSON.stringify({
        url: sourceUrl,
        expectedSourceCommit: preview.sourceCommit,
        expectedContentSha256: preview.contentSha256,
      }),
    });
    expect(installedResponse.status).toBe(201);
    const installed = await installedResponse.json();
    expect(installed).toMatchObject({
      source: "skills_sh",
      sourceCommit: preview.sourceCommit,
      contentSha256: preview.contentSha256,
      status: "installed",
    });

    sourceCommit = "b".repeat(40);
    const updatePreview = await request("/skills/preview", {
      method: "POST",
      body: JSON.stringify({ url: sourceUrl }),
    }).then(async (response) => await response.json());
    expect(updatePreview).toMatchObject({
      installed: true,
      installationVersion: installed.installationVersion,
    });
    const missingUpdateFence = await request("/skills/install", {
      method: "POST",
      body: JSON.stringify({
        url: sourceUrl,
        expectedSourceCommit: updatePreview.sourceCommit,
        expectedContentSha256: updatePreview.contentSha256,
      }),
    });
    expect(missingUpdateFence.status).toBe(400);
    const staleUpdate = await request("/skills/install", {
      method: "POST",
      body: JSON.stringify({
        url: sourceUrl,
        expectedSourceCommit: updatePreview.sourceCommit,
        expectedContentSha256: updatePreview.contentSha256,
        expectedInstallationVersion: installed.installationVersion + 1,
      }),
    });
    expect(staleUpdate.status).toBe(409);
    const updatedResponse = await request("/skills/install", {
      method: "POST",
      body: JSON.stringify({
        url: sourceUrl,
        expectedSourceCommit: updatePreview.sourceCommit,
        expectedContentSha256: updatePreview.contentSha256,
        expectedInstallationVersion: installed.installationVersion,
      }),
    });
    expect(updatedResponse.status).toBe(200);
    const updated = await updatedResponse.json();
    expect(updated.installationVersion).toBe(installed.installationVersion + 1);

    const encodedCapabilityId = encodeURIComponent(updated.capabilityId);
    const uninstallPreviewResponse = await request(
      `/skills/${encodedCapabilityId}/uninstall-preview`,
    );
    expect(uninstallPreviewResponse.status).toBe(200);
    const uninstallPreview = await uninstallPreviewResponse.json();
    expect(uninstallPreview).toMatchObject({
      installed: true,
      installationVersion: updated.installationVersion,
      removesRuntimeSkill: true,
    });

    const stale = await request(`/skills/${encodedCapabilityId}`, {
      method: "DELETE",
      body: JSON.stringify({
        expectedInstallationVersion: uninstallPreview.installationVersion + 1,
      }),
    });
    expect(stale.status).toBe(409);

    const removed = await request(`/skills/${encodedCapabilityId}`, {
      method: "DELETE",
      body: JSON.stringify({
        expectedInstallationVersion: uninstallPreview.installationVersion,
      }),
    });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({
      capabilityId: updated.capabilityId,
      status: "uninstalled",
      remainingOwners: [],
      skillReleases: [
        {
          skillId: expect.any(String),
          revisionId: expect.any(String),
          disposition: "deactivated",
          eventId: expect.any(String),
          warning: null,
        },
      ],
    });
  }, 60_000);

  test("installs a Skill whose description is a YAML block scalar", async () => {
    if (!available) return;
    const original = skillMarkdown;
    skillMarkdown = `---
name: release-operator
description: >
  Prepare, verify, and publish
  a safe release.
---
# Release operator
`;
    sourceCommit = "d".repeat(40);
    try {
      const sourceUrl = "https://skills.sh/acme/skills/release-operator";
      const preview = await request("/skills/preview", {
        method: "POST",
        body: JSON.stringify({ url: sourceUrl }),
      }).then(async (response) => await response.json());
      const installedResponse = await request("/skills/install", {
        method: "POST",
        body: JSON.stringify({
          url: sourceUrl,
          expectedSourceCommit: preview.sourceCommit,
          expectedContentSha256: preview.contentSha256,
          ...(preview.installationVersion === null
            ? {}
            : { expectedInstallationVersion: preview.installationVersion }),
        }),
      });
      expect(installedResponse.status).toBeLessThan(300);
      const installed = await installedResponse.json();
      const [facet] = await shared!.admin<Array<{ description: string }>>`
        select description from capability_skill_facets
        where capability_id = ${installed.capabilityId} and source_commit = ${"d".repeat(40)}
      `;
      expect(facet?.description).toBe("Prepare, verify, and publish a safe release.");
    } finally {
      skillMarkdown = original;
      sourceCommit = "a".repeat(40);
    }
  }, 60_000);
});
