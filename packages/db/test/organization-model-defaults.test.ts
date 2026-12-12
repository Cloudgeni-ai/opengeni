import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

import {
  createDb,
  deleteWorkspaceModelPolicy,
  getOrganizationModelDefaults,
  getOrganizationModelDefaultsForAdministrator,
  getWorkspaceModelPolicy,
  getWorkspaceModelPolicyLayers,
  updateOrganizationModelDefaults,
  updateWorkspaceSettings,
  upsertWorkspaceModelPolicy,
  type DbClient,
} from "../src";
import { evaluateWorkspaceModelPolicy } from "@opengeni/contracts";

// Organization model defaults: every workspace follows them until it saves
// its own value, field by field.
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("organization-model-defaults");
  if (!shared && requireRealDatabase) throw new Error("PostgreSQL test database unavailable");
  if (shared) client = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

async function organization(label: string) {
  const [account] = await shared!.admin<{ id: string }[]>`
    insert into managed_accounts (name) values (${label}) returning id`;
  const [personal] = await shared!.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'Personal') returning id`;
  const [workspace] = await shared!.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'Shared') returning id`;
  await shared!.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const owner = `user:${crypto.randomUUID()}`;
  const member = `user:${crypto.randomUUID()}`;
  const [memberPersonal] = await shared!.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'Personal') returning id`;
  await shared!.admin`
    insert into organization_memberships
      (account_id, subject_id, role, status, personal_workspace_id)
    values (${account!.id}, ${owner}, 'owner', 'active', ${personal!.id})`;
  await shared!.admin`
    insert into organization_memberships
      (account_id, subject_id, role, status, personal_workspace_id)
    values (${account!.id}, ${member}, 'member', 'active', ${memberPersonal!.id})`;
  return { accountId: account!.id, workspaceId: workspace!.id, owner, member };
}

describe("organization model defaults", () => {
  test("a workspace's own allowlist only narrows the organization's", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("org-defaults-policy");
    expect(await getWorkspaceModelPolicy(db, org.workspaceId)).toBeNull();

    await updateOrganizationModelDefaults(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      patch: { modelPolicy: { allowedProviders: null, allowedModels: ["model-a"] } },
    });
    expect(await getWorkspaceModelPolicy(db, org.workspaceId)).toEqual({
      allowedProviders: null,
      allowedModels: ["model-a"],
      allowCreditModels: true,
    });

    // "Allow every model" in a workspace means every model the organization allows.
    await upsertWorkspaceModelPolicy(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      allowedProviders: null,
      allowedModels: null,
    });
    expect(await getWorkspaceModelPolicyLayers(db, org.workspaceId)).toEqual({
      workspace: { allowedProviders: null, allowedModels: null, includeNewerModels: false },
      organization: {
        allowedProviders: null,
        allowedModels: ["model-a"],
        includeNewerModels: false,
      },
      allowCreditModels: true,
    });
    expect(await getWorkspaceModelPolicy(db, org.workspaceId)).toEqual({
      allowedProviders: null,
      allowedModels: ["model-a"],
      allowCreditModels: true,
    });

    // Its own list keeps only what the organization allows.
    await upsertWorkspaceModelPolicy(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      allowedProviders: ["openai"],
      allowedModels: ["model-a", "model-b"],
    });
    expect(await getWorkspaceModelPolicy(db, org.workspaceId)).toEqual({
      allowedProviders: ["openai"],
      allowedModels: ["model-a"],
      allowCreditModels: true,
    });
    // Providers narrow the same way.
    await updateOrganizationModelDefaults(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      patch: { modelPolicy: { allowedProviders: ["openai", "anthropic"], allowedModels: null } },
    });
    await upsertWorkspaceModelPolicy(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      allowedProviders: ["anthropic", "xai"],
      allowedModels: null,
    });
    expect(await getWorkspaceModelPolicy(db, org.workspaceId)).toEqual({
      allowedProviders: ["anthropic"],
      allowedModels: null,
      allowCreditModels: true,
    });
    await updateOrganizationModelDefaults(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      patch: { modelPolicy: { allowedProviders: null, allowedModels: ["model-a"] } },
    });

    // Removing it uses the organization's list as is.
    await deleteWorkspaceModelPolicy(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
    });
    expect(await getWorkspaceModelPolicy(db, org.workspaceId)).toEqual({
      allowedProviders: null,
      allowedModels: ["model-a"],
      allowCreditModels: true,
    });

    // Another organization's defaults never reach this workspace.
    const other = await organization("org-defaults-policy-other");
    await updateOrganizationModelDefaults(db, {
      organizationId: other.accountId,
      actorSubjectId: other.owner,
      patch: { modelPolicy: { allowedProviders: null, allowedModels: [] } },
    });
    expect(await getWorkspaceModelPolicy(db, org.workspaceId)).toEqual({
      allowedProviders: null,
      allowedModels: ["model-a"],
      allowCreditModels: true,
    });
  });

  test("the workspace credit switch holds whichever allowlist the workspace follows", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("org-defaults-credit-switch");
    await updateOrganizationModelDefaults(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      patch: { modelPolicy: { allowedProviders: null, allowedModels: ["model-a"] } },
    });

    // Turning credits off is a workspace setting: no policy row, so the
    // workspace keeps following the organization's allowlist.
    await updateWorkspaceSettings(db, org.workspaceId, { allowCreditModels: false });
    expect(await getWorkspaceModelPolicyLayers(db, org.workspaceId)).toEqual({
      workspace: null,
      organization: {
        allowedProviders: null,
        allowedModels: ["model-a"],
        includeNewerModels: false,
      },
      allowCreditModels: false,
    });
    expect(await getWorkspaceModelPolicy(db, org.workspaceId)).toEqual({
      allowedProviders: null,
      allowedModels: ["model-a"],
      allowCreditModels: false,
    });

    // Saving or removing the workspace's own allowlist never turns it back on.
    await upsertWorkspaceModelPolicy(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      allowedProviders: null,
      allowedModels: null,
    });
    expect(await getWorkspaceModelPolicy(db, org.workspaceId)).toEqual({
      allowedProviders: null,
      allowedModels: ["model-a"],
      allowCreditModels: false,
    });
    await deleteWorkspaceModelPolicy(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
    });
    expect((await getWorkspaceModelPolicy(db, org.workspaceId))?.allowCreditModels).toBe(false);

    // An unrelated settings write keeps it (top-level merge).
    await updateWorkspaceSettings(db, org.workspaceId, { agentHumanInputEnabled: false });
    expect((await getWorkspaceModelPolicy(db, org.workspaceId))?.allowCreditModels).toBe(false);

    // With nothing else restricted, credits off still reads as a policy.
    await updateOrganizationModelDefaults(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      patch: { modelPolicy: null },
    });
    expect(await getWorkspaceModelPolicy(db, org.workspaceId)).toEqual({
      allowedProviders: null,
      allowedModels: null,
      allowCreditModels: false,
    });

    await updateWorkspaceSettings(db, org.workspaceId, { allowCreditModels: true });
    expect(await getWorkspaceModelPolicy(db, org.workspaceId)).toBeNull();
  });

  test("newer versions are allowed only where a list's owner turns them on", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("org-defaults-newer-models");
    const newer = { providerId: "codex-subscription", chargesCredits: false };
    const allows = async (modelId: string, predecessorModelIds: readonly string[]) => {
      const policy = await getWorkspaceModelPolicy(db, org.workspaceId);
      return evaluateWorkspaceModelPolicy(policy, { ...newer, modelId, predecessorModelIds })
        .allowed;
    };
    // A saved exact list keeps its exact meaning.
    await updateOrganizationModelDefaults(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      patch: { modelPolicy: { allowedProviders: null, allowedModels: ["codex/gpt-6.1-sol"] } },
    });
    expect((await getOrganizationModelDefaults(db, org.accountId)).includeNewerModels).toBe(false);
    expect(await getWorkspaceModelPolicy(db, org.workspaceId)).toEqual({
      allowedProviders: null,
      allowedModels: ["codex/gpt-6.1-sol"],
      allowCreditModels: true,
    });
    expect(await allows("codex/gpt-6.2-sol", ["codex/gpt-6.1-sol"])).toBe(false);

    // The organization opts in: a newer version of a listed model passes.
    await updateOrganizationModelDefaults(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      patch: {
        modelPolicy: {
          allowedProviders: null,
          allowedModels: ["codex/gpt-6.1-sol"],
          includeNewerModels: true,
        },
      },
    });
    expect(await getWorkspaceModelPolicy(db, org.workspaceId)).toEqual({
      allowedProviders: null,
      allowedModels: ["codex/gpt-6.1-sol"],
      allowCreditModels: true,
      modelAllowlists: [{ allowedModels: ["codex/gpt-6.1-sol"], includeNewerModels: true }],
    });
    expect(await allows("codex/gpt-6.2-sol", ["codex/gpt-6.1-sol"])).toBe(true);
    expect(await allows("codex/gpt-6.2-astra", ["codex/gpt-6-astra"])).toBe(false);
    expect(await allows("codex/gpt-6.2-sol", [])).toBe(false);

    // A later patch that doesn't name the choice keeps it.
    await updateOrganizationModelDefaults(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      patch: { modelPolicy: { allowedProviders: null, allowedModels: ["codex/gpt-6.1-sol"] } },
    });
    expect((await getOrganizationModelDefaults(db, org.accountId)).includeNewerModels).toBe(true);

    // A workspace's own exact list stays exact under an opted-in organization.
    await upsertWorkspaceModelPolicy(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      allowedProviders: null,
      allowedModels: ["codex/gpt-6.1-sol"],
    });
    expect(await allows("codex/gpt-6.1-sol", [])).toBe(true);
    expect(await allows("codex/gpt-6.2-sol", ["codex/gpt-6.1-sol"])).toBe(false);
    // Its own opt-in lets it through both lists.
    await upsertWorkspaceModelPolicy(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      allowedProviders: null,
      allowedModels: ["codex/gpt-6.1-sol"],
      includeNewerModels: true,
    });
    expect(await allows("codex/gpt-6.2-sol", ["codex/gpt-6.1-sol"])).toBe(true);
    // An older client's PUT, which never names the choice, keeps it.
    await upsertWorkspaceModelPolicy(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      allowedProviders: null,
      allowedModels: ["codex/gpt-6.1-sol"],
    });
    expect((await getWorkspaceModelPolicyLayers(db, org.workspaceId)).workspace).toEqual({
      allowedProviders: null,
      allowedModels: ["codex/gpt-6.1-sol"],
      includeNewerModels: true,
    });
    // "Allow every model" in the workspace leaves the organization's list deciding.
    await upsertWorkspaceModelPolicy(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      allowedProviders: null,
      allowedModels: null,
      includeNewerModels: false,
    });
    expect(await allows("codex/gpt-6.2-sol", ["codex/gpt-6.1-sol"])).toBe(true);
    expect(await allows("codex/gpt-6-luna", [])).toBe(false);

    // Allowing every model in the organization clears its choice.
    await updateOrganizationModelDefaults(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      patch: { modelPolicy: null },
    });
    expect((await getOrganizationModelDefaults(db, org.accountId)).includeNewerModels).toBe(false);
  });

  test("the first organization list can include newer versions, and clearing the list clears it", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("org-defaults-first-newer");
    const read = () =>
      getOrganizationModelDefaultsForAdministrator(db, {
        organizationId: org.accountId,
        actorSubjectId: org.owner,
      });
    const update = (patch: Parameters<typeof updateOrganizationModelDefaults>[1]["patch"]) =>
      updateOrganizationModelDefaults(db, {
        organizationId: org.accountId,
        actorSubjectId: org.owner,
        patch,
      });
    // No row yet: the switch is still reported, so the first list can turn it on.
    expect((await read()).includeNewerModels).toBe(false);
    expect((await getOrganizationModelDefaults(db, org.accountId)).includeNewerModels).toBe(false);
    const created = await update({
      modelPolicy: {
        allowedProviders: null,
        allowedModels: ["codex/gpt-6.1-sol"],
        includeNewerModels: true,
      },
    });
    expect(created).toMatchObject({
      allowedModels: ["codex/gpt-6.1-sol"],
      includeNewerModels: true,
    });

    // Allowing every model clears it, whether the policy is null or has no list.
    expect(await update({ modelPolicy: null })).toMatchObject({
      allowedModels: null,
      includeNewerModels: false,
    });
    await update({
      modelPolicy: {
        allowedProviders: null,
        allowedModels: ["codex/gpt-6.1-sol"],
        includeNewerModels: true,
      },
    });
    expect(
      await update({ modelPolicy: { allowedProviders: ["codex"], allowedModels: null } }),
    ).toMatchObject({ allowedModels: null, includeNewerModels: false });
    // A list saved later without the field starts exact.
    expect(
      await update({
        modelPolicy: { allowedProviders: null, allowedModels: ["codex/gpt-6.1-sol"] },
      }),
    ).toMatchObject({ includeNewerModels: false });
  }, 60_000);

  test("a list cleared by an older release never brings its newer-versions choice back", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("org-defaults-old-clear");
    const list = ["codex/gpt-6.1-sol"];
    // Opt in on both lists.
    await updateOrganizationModelDefaults(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      patch: {
        modelPolicy: { allowedProviders: null, allowedModels: list, includeNewerModels: true },
      },
    });
    await upsertWorkspaceModelPolicy(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      allowedProviders: null,
      allowedModels: list,
      includeNewerModels: true,
    });
    // The previous release clears each list without naming the flag.
    await shared!.admin`
      update organization_model_defaults set allowed_models = null, updated_at = now()
      where account_id = ${org.accountId}::uuid`;
    await shared!.admin`
      update workspace_model_policies set allowed_models = null, updated_at = now()
      where workspace_id = ${org.workspaceId}::uuid`;
    const stored = await shared!.admin<{ table: string; include_newer_models: boolean | null }[]>`
      select 'organization' as table, include_newer_models from organization_model_defaults
        where account_id = ${org.accountId}::uuid
      union all
      select 'workspace', include_newer_models from workspace_model_policies
        where workspace_id = ${org.workspaceId}::uuid`;
    expect(stored.map((row) => row.include_newer_models)).toEqual([false, false]);
    // Even a write that names the flag can't keep it on a row without a list.
    await shared!.admin`
      update workspace_model_policies set include_newer_models = true
      where workspace_id = ${org.workspaceId}::uuid`;
    const [forced] = await shared!.admin<{ include_newer_models: boolean | null }[]>`
      select include_newer_models from workspace_model_policies
      where workspace_id = ${org.workspaceId}::uuid`;
    expect(forced!.include_newer_models).toBe(false);

    // A client that omits the field recreates each list: it starts exact.
    expect(
      await updateOrganizationModelDefaults(db, {
        organizationId: org.accountId,
        actorSubjectId: org.owner,
        patch: { modelPolicy: { allowedProviders: null, allowedModels: list } },
      }),
    ).toMatchObject({ allowedModels: list, includeNewerModels: false });
    expect(
      await upsertWorkspaceModelPolicy(db, {
        accountId: org.accountId,
        workspaceId: org.workspaceId,
        allowedProviders: null,
        allowedModels: list,
      }),
    ).toMatchObject({ allowedModels: list, includeNewerModels: false });
    expect((await getWorkspaceModelPolicyLayers(db, org.workspaceId)).workspace).toMatchObject({
      includeNewerModels: false,
    });
  }, 60_000);

  test("updates field by field and merges compaction limits by model", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("org-defaults-merge");
    const update = (patch: Parameters<typeof updateOrganizationModelDefaults>[1]["patch"]) =>
      updateOrganizationModelDefaults(db, {
        organizationId: org.accountId,
        actorSubjectId: org.owner,
        patch,
      });
    await update({ sessionDefaults: { model: "model-a", reasoningEffort: "high" } });
    await update({ modelCompactionThresholds: { "model-a": 300_000, "model-b": 90_000 } });
    await update({ modelCompactionThresholds: { "model-b": null, "model-c": 120_000 } });
    const saved = await getOrganizationModelDefaults(db, org.accountId);
    expect(saved.sessionDefaults).toEqual({ model: "model-a", reasoningEffort: "high" });
    expect(saved.allowedModels).toBeNull();
    expect(saved.modelCompactionThresholds).toEqual({ "model-a": 300_000, "model-c": 120_000 });

    await update({ sessionDefaults: null });
    const cleared = await getOrganizationModelDefaults(db, org.accountId);
    expect(cleared.sessionDefaults).toBeNull();
    expect(cleared.modelCompactionThresholds).toEqual({ "model-a": 300_000, "model-c": 120_000 });
  });

  test("only owners and admins read or change them through the administrator path", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("org-defaults-admin");
    await expect(
      updateOrganizationModelDefaults(db, {
        organizationId: org.accountId,
        actorSubjectId: org.member,
        patch: { sessionDefaults: { model: "model-a", reasoningEffort: "low" } },
      }),
    ).rejects.toThrow();
    await expect(
      getOrganizationModelDefaultsForAdministrator(db, {
        organizationId: org.accountId,
        actorSubjectId: org.member,
      }),
    ).rejects.toThrow();
    expect((await getOrganizationModelDefaults(db, org.accountId)).sessionDefaults).toBeNull();
  });

  test("newest model versions only: off until saved, kept by unrelated patches, never policy", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("org-defaults-newest-versions");
    expect((await getOrganizationModelDefaults(db, org.accountId)).newestModelVersionsOnly).toBe(
      false,
    );
    const saved = await updateOrganizationModelDefaults(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      patch: { newestModelVersionsOnly: true },
    });
    expect(saved.newestModelVersionsOnly).toBe(true);
    const policy = await getWorkspaceModelPolicy(db, org.workspaceId);
    // An unrelated patch keeps the choice.
    await updateOrganizationModelDefaults(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      patch: { sessionDefaults: { model: "model-a", reasoningEffort: "low" } },
    });
    const kept = await getOrganizationModelDefaults(db, org.accountId);
    expect(kept.newestModelVersionsOnly).toBe(true);
    expect(kept.sessionDefaults).toEqual({ model: "model-a", reasoningEffort: "low" });
    await updateOrganizationModelDefaults(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      patch: { newestModelVersionsOnly: false },
    });
    const off = await getOrganizationModelDefaults(db, org.accountId);
    expect(off.newestModelVersionsOnly).toBe(false);
    expect(off.sessionDefaults).toEqual({ model: "model-a", reasoningEffort: "low" });
    // Visibility only: model access is unchanged by it.
    expect(await getWorkspaceModelPolicy(db, org.workspaceId)).toEqual(policy);
  });

  test("clearing a workspace default removes it so the organization's applies", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("org-defaults-workspace-clear");
    await updateWorkspaceSettings(db, org.workspaceId, {
      sessionDefaults: { model: "model-b", reasoningEffort: "low" },
    });
    const cleared = await updateWorkspaceSettings(db, org.workspaceId, { sessionDefaults: null });
    expect(Object.hasOwn(cleared.settings as object, "sessionDefaults")).toBe(false);
  });
});
