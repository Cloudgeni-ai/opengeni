import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";

import {
  bootstrapWorkspace,
  createDb,
  deactivatePreferenceRegistry,
  deleteWorkspace,
  getPortableSkillUninstallPreview,
  installPortableSkill,
  skillFilesContentHash,
  listInstalledSkills,
  listInstalledPortableSkills,
  PortableSkillInstallationVersionConflictError,
  PortableSkillInstallationVersionRequiredError,
  PortableSkillMetadataError,
  portableSkillFacetDescription,
  uninstallPortableSkill,
  type DbClient,
  type InstallPortableSkillInput,
} from "../src";
import { migrate } from "../src/migrate";
import { stableJson } from "@opengeni/contracts/values";

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let available = true;
let first: Awaited<ReturnType<typeof bootstrapWorkspace>>["workspaceGrants"][number];
let second: Awaited<ReturnType<typeof bootstrapWorkspace>>["workspaceGrants"][number];

beforeAll(async () => {
  const adminUrl = process.env.OPENGENI_PORTABLE_SKILLS_TEST_POSTGRES_ADMIN_URL;
  const appUrl = process.env.OPENGENI_PORTABLE_SKILLS_TEST_POSTGRES_APP_URL;
  if ((adminUrl && !appUrl) || (!adminUrl && appUrl)) {
    throw new Error(
      "OPENGENI_PORTABLE_SKILLS_TEST_POSTGRES_ADMIN_URL and OPENGENI_PORTABLE_SKILLS_TEST_POSTGRES_APP_URL must be set together",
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
    shared = await acquireSharedTestDatabase("portable-skills");
  }
  if (!shared) {
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[portable-skills] docker unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
  first = (
    await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `portable-skill-account-${crypto.randomUUID()}`,
      accountName: "Portable Skill account",
      workspaceExternalSource: "test",
      workspaceExternalId: `portable-skill-workspace-${crypto.randomUUID()}`,
      workspaceName: "Portable Skill workspace",
      subjectId: "user:portable-skill-owner",
    })
  ).workspaceGrants[0]!;
  second = (
    await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `portable-skill-foreign-account-${crypto.randomUUID()}`,
      accountName: "Foreign account",
      workspaceExternalSource: "test",
      workspaceExternalId: `portable-skill-foreign-workspace-${crypto.randomUUID()}`,
      workspaceName: "Foreign workspace",
      subjectId: "user:portable-skill-foreign",
    })
  ).workspaceGrants[0]!;
}, 180_000);

afterAll(async () => {
  if (client && first?.workspaceId) {
    await deleteWorkspace(client.db, first.workspaceId).catch(() => undefined);
  }
  if (client && second?.workspaceId) {
    await deleteWorkspace(client.db, second.workspaceId).catch(() => undefined);
  }
  await client?.close();
  await shared?.release();
}, 60_000);

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function skillInput(slug: string): InstallPortableSkillInput {
  const content = `---\nname: ${slug}\ndescription: Verify ${slug} safely.\n---\n# ${slug}\n`;
  const contentSha256 = sha256(content);
  return {
    accountId: first.accountId,
    workspaceId: first.workspaceId,
    subjectId: first.subjectId,
    skillActor: { kind: "human", subjectId: first.subjectId, principalKind: "human_session" },
    skillOperationId: crypto.randomUUID(),
    capabilityId: `skill:${slug}-${sha256(slug).slice(0, 12)}`,
    pluginKey: `skill/acme/skills/${slug}`,
    source: "github",
    sourceUrl: `https://github.com/acme/skills/tree/${"a".repeat(40)}/${slug}`,
    repositoryUrl: "https://github.com/acme/skills",
    sourceCommit: "a".repeat(40),
    sourcePath: slug,
    name: slug,
    description: `Verify ${slug} safely.`,
    contentSha256,
    totalBytes: Buffer.byteLength(content),
    files: [
      {
        path: "SKILL.md",
        content,
        byteSize: Buffer.byteLength(content),
        contentSha256,
      },
    ],
  };
}

async function deactivateInstalledSkill(
  installed: Awaited<ReturnType<typeof installPortableSkill>>,
) {
  await deactivatePreferenceRegistry(client!.db, {
    accountId: first.accountId,
    workspaceId: first.workspaceId,
    actorSubjectId: first.subjectId,
    principalKind: "human_session",
    preferenceId: installed.skillReceipt.skillId,
    expectedCurrentRevisionId: installed.skillReceipt.revisionId,
    expectedScopeVersion: 1,
    authorizeScope: (scope) => {
      expect(scope).toBe("workspace");
    },
    reason: "Deactivate before removing source",
  });
}

describe("portable Skill persistence", () => {
  test("folds a block-scalar description into the one-line facet summary", () => {
    expect(portableSkillFacetDescription("Review releases.\nUse when\r\n  shipping.\n")).toBe(
      "Review releases. Use when shipping.",
    );
    expect(() => portableSkillFacetDescription(" \n\t")).toThrow(PortableSkillMetadataError);
    expect(() => portableSkillFacetDescription("x".repeat(2049))).toThrow(
      PortableSkillMetadataError,
    );
  });

  test("installs a Skill whose SKILL.md description is a YAML block scalar", async () => {
    if (!available || !client || !shared) return;
    const base = skillInput("block-description");
    const description = "Review releases safely.\nUse when shipping a\nversion.\n";
    const content = `---\nname: block-description\ndescription: |\n  Review releases safely.\n  Use when shipping a\n  version.\n---\n# Block\n`;
    const contentSha256 = sha256(content);
    const input: InstallPortableSkillInput = {
      ...base,
      description,
      contentSha256,
      totalBytes: Buffer.byteLength(content),
      files: [{ path: "SKILL.md", content, byteSize: Buffer.byteLength(content), contentSha256 }],
    };
    const installed = await installPortableSkill(client.db, input);
    expect(installed.created).toBe(true);
    const [facet] = await shared.admin<Array<{ description: string }>>`
      select description from capability_skill_facets where capability_id = ${input.capabilityId}
    `;
    expect(facet?.description).toBe("Review releases safely. Use when shipping a version.");
    expect(await installPortableSkill(client.db, input)).toEqual({
      ...installed,
      skillReceipt: { ...installed.skillReceipt, replayed: true },
    });
    await deactivateInstalledSkill(installed);
    await uninstallPortableSkill(client.db, {
      skillActor: { kind: "human", subjectId: first.subjectId, principalKind: "human_session" },
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      capabilityId: input.capabilityId,
      expectedInstallationVersion: installed.installationVersion,
    });
  }, 60_000);

  test("rejects Skill metadata its rows cannot store with a named error", async () => {
    if (!available || !client) return;
    const blank = skillInput("blank-description");
    await expect(
      installPortableSkill(client.db, { ...blank, description: " \n " }),
    ).rejects.toBeInstanceOf(PortableSkillMetadataError);
    const badName = skillInput("bad-name");
    await expect(
      installPortableSkill(client.db, { ...badName, name: "bad\nname" }),
    ).rejects.toBeInstanceOf(PortableSkillMetadataError);
    expect(await listInstalledPortableSkills(client.db, first.workspaceId)).toEqual([]);
  }, 60_000);

  test("installs idempotently, isolates tenants, and removes an unowned runtime Skill", async () => {
    if (!available || !client) return;
    const input = skillInput("release-operator");
    const installed = await installPortableSkill(client.db, input);
    const replay = await installPortableSkill(client.db, input);
    expect(installed.created).toBe(true);
    expect(replay).toEqual({
      ...installed,
      skillReceipt: { ...installed.skillReceipt, replayed: true },
    });
    expect(await listInstalledPortableSkills(client.db, first.workspaceId)).toEqual([
      expect.objectContaining({
        capabilityId: input.capabilityId,
        contentSha256: skillFilesContentHash(input.files),
        files: [{ path: "SKILL.md", content: input.files[0]!.content }],
      }),
    ]);
    expect(await listInstalledPortableSkills(client.db, second.workspaceId)).toEqual([]);

    const preview = await getPortableSkillUninstallPreview(
      client.db,
      first.workspaceId,
      input.capabilityId,
    );
    expect(preview).toMatchObject({
      installed: true,
      installationVersion: 1,
      directOwner: { kind: "direct", id: input.capabilityId },
      remainingOwners: [],
      removesRuntimeSkill: true,
    });
    await expect(
      uninstallPortableSkill(client.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        capabilityId: input.capabilityId,
        expectedInstallationVersion: 2,
      }),
    ).rejects.toBeInstanceOf(PortableSkillInstallationVersionConflictError);
    await deactivateInstalledSkill(installed);
    expect(
      await uninstallPortableSkill(client.db, {
        skillActor: { kind: "human", subjectId: first.subjectId, principalKind: "human_session" },
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        capabilityId: input.capabilityId,
        expectedInstallationVersion: 1,
      }),
    ).toMatchObject({
      capabilityId: input.capabilityId,
      status: "uninstalled",
      remainingOwners: [],
    });
    expect(await listInstalledPortableSkills(client.db, first.workspaceId)).toEqual([]);
  }, 60_000);

  test("replays a Skill version stored before the redundant manifest version field", async () => {
    if (!available || !client || !shared) return;
    const input = skillInput("legacy-manifest-replay");
    const installed = await installPortableSkill(client.db, input);
    const [stored] = await shared.admin<
      Array<{ manifest: Record<string, postgres.JSONValue | undefined> }>
    >`
      select manifest
      from capability_plugin_versions
      where id = ${installed.pluginVersionId}
    `;
    expect(stored).toBeDefined();
    const legacyManifest = { ...stored!.manifest };
    delete legacyManifest.version;
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        update capability_plugin_versions
        set manifest = ${tx.json(legacyManifest)}::jsonb,
            manifest_digest = ${sha256(stableJson(legacyManifest))}
        where id = ${installed.pluginVersionId}
      `;
    });

    expect(await installPortableSkill(client.db, input)).toEqual({
      ...installed,
      skillReceipt: { ...installed.skillReceipt, replayed: true },
    });
    await expect(
      installPortableSkill(client.db, { ...input, totalBytes: input.totalBytes + 1 }),
    ).rejects.toThrow("reused with different input");
    await expect(
      installPortableSkill(client.db, {
        ...input,
        skillOperationId: crypto.randomUUID(),
        totalBytes: input.totalBytes + 1,
      }),
    ).rejects.toThrow("conflicts with immutable stored content");
    await deactivateInstalledSkill(installed);
    await uninstallPortableSkill(client.db, {
      skillActor: { kind: "human", subjectId: first.subjectId, principalKind: "human_session" },
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      capabilityId: input.capabilityId,
      expectedInstallationVersion: installed.installationVersion,
    });
  }, 60_000);

  test("reads a Skill kept through Pack removal whose stored source is still pack", async () => {
    if (!available || !client || !shared) return;
    const input = skillInput("retained-pack-skill");
    const installed = await installPortableSkill(client.db, input);
    const [stored] = await shared.admin<
      Array<{ manifest: Record<string, postgres.JSONValue | undefined> }>
    >`
      select manifest
      from capability_plugin_versions
      where id = ${installed.pluginVersionId}
    `;
    expect(stored).toBeDefined();
    const packManifest = { ...stored!.manifest, source: "pack" };
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        update capability_plugin_versions
        set manifest = ${tx.json(packManifest)}::jsonb,
            manifest_digest = ${sha256(stableJson(packManifest))}
        where id = ${installed.pluginVersionId}
      `;
    });

    const listed = await listInstalledSkills(client.db, first.workspaceId);
    expect(listed.find((skill) => skill.capabilityId === input.capabilityId)?.source).toBe(
      "library",
    );
    expect(
      (await listInstalledPortableSkills(client.db, first.workspaceId)).map(
        (skill) => skill.capabilityId,
      ),
    ).toContain(input.capabilityId);

    await deactivateInstalledSkill(installed);
    await uninstallPortableSkill(client.db, {
      skillActor: { kind: "human", subjectId: first.subjectId, principalKind: "human_session" },
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      capabilityId: input.capabilityId,
      expectedInstallationVersion: installed.installationVersion,
    });
  }, 60_000);

  test("keeps session-selected Skills out of workspace runtime until explicitly requested", async () => {
    if (!available || !client) return;
    const input = {
      ...skillInput("implementation-only"),
      activationMode: "session_selected" as const,
    };
    const installed = await installPortableSkill(client.db, input);

    expect(
      (await listInstalledPortableSkills(client.db, first.workspaceId)).some(
        (skill) => skill.capabilityId === input.capabilityId,
      ),
    ).toBe(false);
    expect(
      await listInstalledPortableSkills(client.db, first.workspaceId, {
        includeSessionSelected: true,
      }),
    ).toContainEqual(
      expect.objectContaining({
        capabilityId: input.capabilityId,
        activationMode: "session_selected",
      }),
    );

    await deactivateInstalledSkill(installed);
    await uninstallPortableSkill(client.db, {
      skillActor: { kind: "human", subjectId: first.subjectId, principalKind: "human_session" },
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      capabilityId: input.capabilityId,
      expectedInstallationVersion: installed.installationVersion,
    });
  }, 60_000);

  test("removing a direct owner preserves a Skill with an independent owner", async () => {
    if (!available || !client || !shared) return;
    const input = skillInput("incident-responder");
    const installed = await installPortableSkill(client.db, input);
    await shared.admin`
      insert into capability_component_owners
        (account_id, workspace_id, facet_installation_id, owner_kind, owner_id, removable)
      values
        (${first.accountId}, ${first.workspaceId}, ${installed.facetInstallationId},
         'migration', 'production-operations', false)
    `;

    const preview = await getPortableSkillUninstallPreview(
      client.db,
      first.workspaceId,
      input.capabilityId,
    );
    expect(preview).toMatchObject({
      installed: true,
      installationVersion: 1,
      remainingOwners: [{ kind: "migration", id: "production-operations", removable: false }],
      removesRuntimeSkill: false,
    });
    expect(
      await uninstallPortableSkill(client.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        capabilityId: input.capabilityId,
        expectedInstallationVersion: 1,
      }),
    ).toEqual({
      capabilityId: input.capabilityId,
      status: "retained_by_other_owners",
      remainingOwners: [{ kind: "migration", id: "production-operations", removable: false }],
    });
    expect(await listInstalledPortableSkills(client.db, first.workspaceId)).toEqual([
      expect.objectContaining({ capabilityId: input.capabilityId }),
    ]);
  }, 60_000);

  test("requires and validates the current installation version before a direct update", async () => {
    if (!available || !client) return;
    const initial = skillInput("deployment-reviewer");
    const installed = await installPortableSkill(client.db, initial);
    const updated = skillInput("deployment-reviewer");
    updated.sourceCommit = "b".repeat(40);
    updated.sourceUrl = updated.sourceUrl.replace("a".repeat(40), "b".repeat(40));

    await expect(installPortableSkill(client.db, updated)).rejects.toBeInstanceOf(
      PortableSkillInstallationVersionRequiredError,
    );
    await expect(
      installPortableSkill(client.db, { ...updated, expectedInstallationVersion: 9 }),
    ).rejects.toBeInstanceOf(PortableSkillInstallationVersionConflictError);
    expect(
      await installPortableSkill(client.db, {
        ...updated,
        expectedInstallationVersion: installed.installationVersion,
      }),
    ).toMatchObject({
      sourceCommit: "b".repeat(40),
      installationVersion: installed.installationVersion + 1,
    });
  }, 60_000);
});
