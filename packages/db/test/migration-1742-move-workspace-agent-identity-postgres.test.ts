import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { bootstrapWorkspace, createDb, type DbClient } from "../src";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import {
  activateWorkspaceInstructionPolicyRevision,
  createWorkspaceInstructionPolicyDraft,
} from "../src/workspace-instruction-policies";

const MIGRATION = "1742_move_workspace_agent_identity_into_instructions.sql";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const subjectId = "user:retire-agent-identity";
const ACTOR = "service:migration:retire-workspace-agent-identity";

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let before: string | null = null;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("move-workspace-agent-identity");
  if (!owned) {
    if (requireRealDatabase) throw new Error("1742 PostgreSQL fixture is unavailable");
    return;
  }
  const source = join(import.meta.dir, "../drizzle");
  before = await mkdtemp(join(tmpdir(), "opengeni-before-1725-"));
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name < MIGRATION)
      await copyFile(join(source, name), join(before, name));
  }
  // The NOSUPERUSER NOBYPASSRLS owner, exactly like production.
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: before });
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 2 });
}, 900_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
  if (before) await rm(before, { recursive: true, force: true });
}, 180_000);

type Workspace = { accountId: string; workspaceId: string };

async function activate(
  target: Workspace,
  kind: "charter" | "policy",
  content: string,
): Promise<string> {
  const draft = await createWorkspaceInstructionPolicyDraft(client!.db, {
    ...target,
    kind,
    scope: "global",
    roleKey: null,
    content,
    provenanceSource: "human",
    provenanceSourceId: null,
    supersedesRevisionId: null,
    createdBySubjectId: subjectId,
  });
  await activateWorkspaceInstructionPolicyRevision(client!.db, {
    ...target,
    revisionId: draft.id,
    expectedCurrentRevisionId: null,
    actorSubjectId: subjectId,
    reason: "Before the move",
  });
  return draft.id;
}

async function workspace(
  name: string,
  settings: Record<string, unknown>,
  agentInstructions: string | null = null,
): Promise<Workspace> {
  const access = await bootstrapWorkspace(client!.db, {
    accountExternalSource: "retire-agent-identity-test",
    accountExternalId: crypto.randomUUID(),
    accountName: name,
    workspaceExternalSource: "retire-agent-identity-test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: name,
    subjectId,
  });
  const result = { accountId: access.defaultAccountId!, workspaceId: access.defaultWorkspaceId! };
  await owned!.admin`
    update workspaces
    set settings = settings || ${owned!.admin.json(settings as never)}::jsonb,
      agent_instructions = ${agentInstructions}
    where id = ${result.workspaceId}`;
  return result;
}

async function activeText(target: Workspace) {
  return await owned!.admin<
    {
      content: string;
      activationVersion: string;
      provenance: string;
      sourceId: string | null;
      createdBy: string;
      supersedes: string | null;
    }[]
  >`
    select r.content, h.activation_version::text as "activationVersion",
      r.provenance_source as provenance, r.provenance_source_id as "sourceId",
      r.created_by_subject_id as "createdBy", r.supersedes_revision_id as supersedes
    from workspace_instruction_policy_heads h
    join workspace_instruction_policy_revisions r on r.id = h.revision_id
    where h.workspace_id = ${target.workspaceId} and h.kind = 'policy' and h.scope = 'global'`;
}

async function settingsOf(target: Workspace) {
  const [row] = await owned!.admin<{ settings: Record<string, unknown> }[]>`
    select settings from workspaces where id = ${target.workspaceId}`;
  return row!.settings;
}

async function revisionCount(target: Workspace): Promise<number> {
  const [row] = await owned!.admin<{ count: number }[]>`
    select count(*)::int as count from workspace_instruction_policy_revisions
    where workspace_id = ${target.workspaceId}`;
  return row!.count;
}

describe("1742 moves the workspace agent identity into the instructions (real PostgreSQL)", () => {
  test("appends the identity to the active instructions, clears the setting, and reruns as a no-op", async () => {
    if (!owned || !client) return;
    // A: active instructions and an identity, plus capabilities to keep.
    const withInstructions = await workspace("With instructions", {
      sessionAgentDefaults: {
        capabilities: "all",
        identity: "  You are Acme's support agent.  ",
      },
    });
    const draft = await createWorkspaceInstructionPolicyDraft(client!.db, {
      accountId: withInstructions.accountId,
      workspaceId: withInstructions.workspaceId,
      kind: "policy",
      scope: "global",
      roleKey: null,
      content: "Keep answers short.",
      provenanceSource: "human",
      provenanceSourceId: null,
      supersedesRevisionId: null,
      createdBySubjectId: subjectId,
    });
    await activateWorkspaceInstructionPolicyRevision(client!.db, {
      accountId: withInstructions.accountId,
      workspaceId: withInstructions.workspaceId,
      revisionId: draft.id,
      expectedCurrentRevisionId: null,
      actorSubjectId: subjectId,
      reason: "First instructions",
    });
    // B: no instructions yet, earlier-settings instructions with {{core}}.
    const legacyOnly = await workspace(
      "Legacy only",
      { sessionAgentDefaults: { identity: "You are Voxco's assistant." } },
      "{{core}}\n\nAlways answer in Norwegian.",
    );
    // C: a blank identity moves nothing but is still removed.
    const blank = await workspace("Blank identity", {
      sessionAgentDefaults: { identity: "   ", capabilities: { from: "all", web: false } },
    });
    // D: no identity at all: untouched.
    const untouched = await workspace("No identity", {
      sessionAgentDefaults: { capabilities: "all" },
    });
    const untouchedBefore = await settingsOf(untouched);
    // E: an active charter already turned the earlier-settings instructions
    // off, so only the identity moves.
    const withCharter = await workspace(
      "With charter",
      { sessionAgentDefaults: { identity: "You are Contoso's agent." } },
      "{{core}}\n\nOld persona.",
    );
    await activate(withCharter, "charter", "Our charter.");
    // F: a cleared global version composes nothing, so the earlier-settings
    // instructions still apply and come first.
    const cleared = await workspace(
      "Cleared instructions",
      { sessionAgentDefaults: { identity: "You are Fabrikam's agent." } },
      "Use metric units.\n\n{{core}}",
    );
    const clearedRevision = await activate(cleared, "policy", "");

    await migrate(owned!.ownerUrl);

    const [moved] = await activeText(withInstructions);
    expect(moved).toEqual({
      content: "Keep answers short.\n\nYou are Acme's support agent.",
      activationVersion: "2",
      provenance: "legacy_import",
      sourceId: "settings.sessionAgentDefaults.identity",
      createdBy: ACTOR,
      supersedes: draft.id,
    });
    const [event] = await owned!.admin<
      { oldRevisionId: string | null; type: string; actor: string; version: string }[]
    >`
        select old_revision_id as "oldRevisionId", type, actor_subject_id as actor,
          activation_version::text as version
        from workspace_instruction_policy_activation_events
        where workspace_id = ${withInstructions.workspaceId}
        order by activation_version desc limit 1`;
    expect(event).toEqual({
      oldRevisionId: draft.id,
      type: "activate",
      actor: ACTOR,
      version: "2",
    });
    expect(await settingsOf(withInstructions)).toMatchObject({
      sessionAgentDefaults: { capabilities: "all" },
    });
    expect(
      (await settingsOf(withInstructions)).sessionAgentDefaults as Record<string, unknown>,
    ).not.toHaveProperty("identity");

    const [legacy] = await activeText(legacyOnly);
    expect(legacy).toMatchObject({
      content: "Always answer in Norwegian.\n\nYou are Voxco's assistant.",
      activationVersion: "1",
      supersedes: null,
    });
    // An object left empty is removed: Opengeni's defaults.
    expect(await settingsOf(legacyOnly)).not.toHaveProperty("sessionAgentDefaults");

    expect(await activeText(blank)).toHaveLength(0);
    expect(await revisionCount(blank)).toBe(0);
    expect((await settingsOf(blank)).sessionAgentDefaults).toEqual({
      capabilities: { from: "all", web: false },
    });

    expect(await activeText(untouched)).toHaveLength(0);
    expect(await settingsOf(untouched)).toEqual(untouchedBefore);

    expect((await activeText(withCharter))[0]).toMatchObject({
      content: "You are Contoso's agent.",
      activationVersion: "1",
    });
    expect((await activeText(cleared))[0]).toMatchObject({
      content: "Use metric units.\n\nYou are Fabrikam's agent.",
      activationVersion: "2",
      supersedes: clearedRevision,
    });

    // The application continues from the moved head with its own
    // compare-and-set save.
    const target = { kind: "policy", scope: "global", roleKey: null } as const;
    const [head] = await owned!.admin<{ revisionId: string; activationVersion: string }[]>`
      select revision_id as "revisionId", activation_version::text as "activationVersion"
      from workspace_instruction_policy_heads
      where workspace_id = ${legacyOnly.workspaceId} and kind = 'policy' and scope = 'global'`;
    expect(head!.activationVersion).toBe("1");
    const baseline = {
      expectedCurrentRevisionId: head!.revisionId,
      expectedActivationVersion: Number(head!.activationVersion),
    };
    const next = await createWorkspaceInstructionPolicyDraft(client.db, {
      accountId: legacyOnly.accountId,
      workspaceId: legacyOnly.workspaceId,
      ...target,
      content: "Always answer in Norwegian.",
      provenanceSource: "human",
      provenanceSourceId: null,
      supersedesRevisionId: baseline.expectedCurrentRevisionId,
      createdBySubjectId: subjectId,
    });
    const activated = await activateWorkspaceInstructionPolicyRevision(client.db, {
      accountId: legacyOnly.accountId,
      workspaceId: legacyOnly.workspaceId,
      revisionId: next.id,
      ...baseline,
      actorSubjectId: subjectId,
      reason: "Edited after the move",
    });
    expect(activated.head.activationVersion).toBe(2);

    // Running it again finds nothing left to move.
    await owned.admin`
        update workspaces set settings = settings
          || '{"sessionAgentDefaults":{"capabilities":"all"}}'::jsonb
        where id = ${legacyOnly.workspaceId}`;
    const revisionsBefore =
      (await revisionCount(withInstructions)) + (await revisionCount(legacyOnly));
    const sql = await readFile(join(import.meta.dir, "../drizzle", MIGRATION), "utf8");
    await owned!.admin.begin(async (tx) => {
      await tx.unsafe(sql);
    });
    expect((await revisionCount(withInstructions)) + (await revisionCount(legacyOnly))).toBe(
      revisionsBefore,
    );
    expect((await activeText(withInstructions))[0]!.activationVersion).toBe("2");
  }, 180_000);
});
