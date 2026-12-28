import {
  type SkillActor,
  type SkillRecord,
  type SkillWriteReceipt,
  readSkillMetadata,
  stableJson,
} from "@opengeni/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { createHash, randomUUID } from "node:crypto";
import * as schema from "../schema";
import {
  assertCapabilityComponentVersionCanChange,
  effectiveCapabilityOwnerSql,
  lockCapabilityComponentIdentity,
} from "../capability-components";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import { nestedErrorRecords } from "../persistence-errors";
import { lockSkillPublication } from "../skill-publication";
import { type SkillSourceReleaseReceipt, releaseOrphanedSkillHeads } from "../skill-source-release";
import {
  applySkillLifecycle,
  assertSkillReadAttempt,
  listSkillRecords,
  skillFilesContentHash,
} from "../skills";

export type InstallPortableSkillInput = {
  accountId: string;
  workspaceId: string;
  subjectId: string;
  /** Required at runtime after 0426; omission fails before distribution writes. */
  skillActor?: SkillActor;
  skillOperationId?: string;
  /** Host-canonical original request, including source/options/owner/explicit CAS, before resolution. */
  skillRequestIdentity?: Record<string, unknown>;
  capabilityId: string;
  pluginKey: string;
  source: "library" | "github" | "skills_sh";
  sourceUrl: string;
  repositoryUrl: string;
  version?: string;
  sourceCommit: string;
  sourcePath: string;
  name: string;
  description: string;
  activationMode?: "workspace_managed" | "session_selected";
  category?: string;
  tags?: string[];
  provenance?: "platform" | "deployment" | "registry" | "workspace";
  sourceProvenance?: string;
  contentSha256: string;
  totalBytes: number;
  license?: string | null;
  files: Array<{
    path: string;
    content: string;
    byteSize: number;
    contentSha256: string;
  }>;
  owner?: PortableSkillOwner;
  expectedInstallationVersion?: number;
  /** For an organization Skill only; as on SkillSaveInput. Not part of the request identity. */
  learningPolicy?: "follow" | "review";
};

export type InstalledPortableSkill = {
  skillReceipt: SkillWriteReceipt;
  created: boolean;
  capabilityId: string;
  pluginId: string;
  pluginVersionId: string;
  facetId: string;
  pluginInstallationId: string;
  facetInstallationId: string;
  installationVersion: number;
  source: "library" | "github" | "skills_sh";
  version: string;
  sourceUrl: string;
  sourceCommit: string;
  contentSha256: string;
  name: string;
};

export type PortableSkillRuntime = {
  capabilityId: string;
  source: "library" | "github" | "skills_sh";
  version: string;
  name: string;
  description: string;
  activationMode: "workspace_managed" | "session_selected";
  sourceUrl: string;
  sourceCommit: string;
  sourcePath: string;
  contentSha256: string;
  files: Array<{ path: string; content: string }>;
};

export type InstalledSkillSummary = {
  capabilityId: string;
  pluginKey: string;
  installationVersion: number;
  name: string;
  description: string;
  category: string;
  tags: string[];
  provenance: string;
  source: "library" | "github" | "skills_sh";
  version: string;
  sourceUrl: string;
  repositoryUrl: string;
  sourceCommit: string;
  sourcePath: string;
  contentSha256: string;
  fileCount: number;
  totalBytes: number;
  license: string | null;
  installedAt: string;
  updatedAt: string;
  owners: PortableSkillOwner[];
  /** Set when the Skill now belongs to the whole organization. */
  belongsToOrganization?: boolean;
};

export type PortableSkillOwner = {
  kind: "direct" | "plugin" | "migration";
  id: string;
  removable: boolean;
};

export type PortableSkillUninstallPreview = {
  capabilityId: string;
  installed: boolean;
  installationVersion: number | null;
  directOwner: PortableSkillOwner | null;
  remainingOwners: PortableSkillOwner[];
  removesRuntimeSkill: boolean;
};

export type UninstallPortableSkillResult = {
  capabilityId: string;
  status: "not_installed" | "uninstalled" | "retained_by_other_owners";
  remainingOwners: PortableSkillOwner[];
  skillReleases?: SkillSourceReleaseReceipt[];
};

export class PortableSkillInstallationVersionConflictError extends Error {
  readonly name = "PortableSkillInstallationVersionConflictError";

  constructor(
    readonly capabilityId: string,
    readonly expectedVersion: number,
    readonly actualVersion: number,
  ) {
    super(
      `Portable Skill installation ${capabilityId} changed: expected version ${expectedVersion}, current version ${actualVersion}`,
    );
  }
}

export class PortableSkillInstallationVersionRequiredError extends Error {
  readonly name = "PortableSkillInstallationVersionRequiredError";
}

export class PortableSkillSourcePathConflictError extends Error {
  readonly name = "PortableSkillSourcePathConflictError";
}

/** The Skill's metadata (for example its description) cannot be stored. */
export class PortableSkillMetadataError extends Error {
  readonly name = "PortableSkillMetadataError";
}

/** Row checks on a Skill's own metadata and files: rejected input, not a fault. */
const PORTABLE_SKILL_METADATA_CONSTRAINT =
  /^(?:capability_skill_facets_[a-z_]+_chk|capability_skill_files_[a-z_]+_chk|capability_plugins_text_chk)$/u;

function isPortableSkillMetadataViolation(error: unknown): boolean {
  for (const record of nestedErrorRecords(error)) {
    const constraint = record.constraint_name ?? record.constraint;
    if (typeof constraint === "string" && PORTABLE_SKILL_METADATA_CONSTRAINT.test(constraint))
      return true;
  }
  return false;
}

const SKILL_FACET_DESCRIPTION_MAX_CHARS = 2048;

/**
 * The Skill facet stores a one-line summary. SKILL.md descriptions may be YAML
 * block scalars (`description: |` or `>`) that keep line breaks; fold every
 * whitespace run to one space. The plugin row and the SKILL.md content keep the
 * original text, and nothing compares the facet summary back to SKILL.md.
 */
export function portableSkillFacetDescription(description: string): string {
  const line = description.replace(/\s+/gu, " ").trim();
  if (line.length === 0 || line.length > SKILL_FACET_DESCRIPTION_MAX_CHARS) {
    throw new PortableSkillMetadataError(
      `A Skill description must be 1 to ${SKILL_FACET_DESCRIPTION_MAX_CHARS} characters`,
    );
  }
  return line;
}

function portableSkillManifestIdentity(manifest: Record<string, unknown>): string {
  // The version column is already the immutable version identity. Older rows
  // predate the duplicate manifest field, so including it in the digest would
  // make an unchanged Skill conflict with itself after an upgrade.
  const identity = { ...manifest };
  delete identity.version;
  return stableJson(identity);
}

/** Replay before remote resolution; callers must provide the same canonical original request used at install. */
export async function replayPortableSkillInstall(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    actor: SkillActor;
    operationId: string;
    requestIdentity: Record<string, unknown>;
    learningPolicy?: "follow" | "review";
  },
): Promise<InstalledPortableSkill | null> {
  return withWorkspaceRls(db, input.workspaceId, async (tx) => {
    await lockSkillPublication(tx, input.workspaceId);
    if (input.actor.kind === "agent")
      await assertSkillReadAttempt(tx, { ...input, actor: input.actor });
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`skill-operation:${input.workspaceId}:${input.operationId}`},0))`,
    );
    const [prior] = await tx
      .select()
      .from(schema.skillWriteReceipts)
      .where(
        and(
          eq(schema.skillWriteReceipts.workspaceId, input.workspaceId),
          eq(schema.skillWriteReceipts.operationId, input.operationId),
        ),
      )
      .limit(1);
    if (!prior) return null;
    const envelope = (
      prior.receipt as unknown as {
        portableInstall?: {
          requestHash: string;
          result: Omit<InstalledPortableSkill, "skillReceipt">;
        };
      }
    ).portableInstall;
    if (
      prior.accountId !== input.accountId ||
      !envelope ||
      envelope.requestHash !==
        createHash("sha256").update(stableJson(input.requestIdentity)).digest("hex")
    ) {
      throw new Error(
        "Skill operation key reused with different input or without a portable install receipt",
      );
    }
    const skillReceipt = await applySkillLifecycle(tx, input, {
      operation: "install",
      operationId: input.operationId,
      skillFacetId: envelope.result.facetId,
      reason: "Install portable Skill through the unified registry head",
      portableInstall: envelope,
      ...(input.learningPolicy ? { learningPolicy: input.learningPolicy } : {}),
    });
    return { ...envelope.result, skillReceipt };
  });
}

/**
 * Install one immutable, already-validated Skill through the authoritative
 * Plugin/Skill-Facet ownership model. Repeating an operation replays its original
 * result; a new operation cannot rewrite an immutable commit's content.
 */
export async function installPortableSkill(
  db: Database,
  input: InstallPortableSkillInput,
): Promise<InstalledPortableSkill> {
  if (!input.skillActor)
    throw new Error("Portable Skill installation requires a truthful unified Skill actor");
  // Fail fast, before any write, with the named error every caller maps.
  const facetDescription = portableSkillFacetDescription(input.description);
  try {
    return await installPortableSkillRows(db, input, facetDescription);
  } catch (error) {
    if (!(error instanceof PortableSkillMetadataError) && isPortableSkillMetadataViolation(error))
      throw new PortableSkillMetadataError("The Skill's metadata cannot be stored", {
        cause: error,
      });
    throw error;
  }
}

async function installPortableSkillRows(
  db: Database,
  input: InstallPortableSkillInput,
  facetDescription: string,
): Promise<InstalledPortableSkill> {
  const skillActor = input.skillActor!;
  const skillOperationId = input.skillOperationId ?? randomUUID();
  const {
    skillActor: _actor,
    skillOperationId: _operation,
    skillRequestIdentity: originalIdentity,
    learningPolicy,
    ...resolvedIdentity
  } = input;
  const requestIdentity = originalIdentity ?? resolvedIdentity;
  return await withRlsContext(
    db,
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
    },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        await lockSkillPublication(tx as unknown as Database, input.workspaceId);
        const replay = await replayPortableSkillInstall(tx as unknown as Database, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          actor: skillActor,
          operationId: skillOperationId,
          requestIdentity,
          ...(learningPolicy ? { learningPolicy } : {}),
        });
        if (replay) return replay;
        const now = new Date();
        const version = input.version ?? input.sourceCommit;
        await lockCapabilityComponentIdentity(
          tx as unknown as Database,
          input.workspaceId,
          input.pluginKey,
        );
        let [plugin] = await tx
          .select()
          .from(schema.capabilityPlugins)
          .where(
            and(
              eq(schema.capabilityPlugins.workspaceId, input.workspaceId),
              eq(schema.capabilityPlugins.pluginKey, input.pluginKey),
            ),
          )
          .for("update")
          .limit(1);
        if (!plugin) {
          [plugin] = await tx
            .insert(schema.capabilityPlugins)
            .values({
              pluginKey: input.pluginKey,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              name: input.name,
              description: input.description,
              category: input.category ?? "skills",
              tags: input.tags ?? ["skill", "imported", input.source],
              provenance: input.provenance ?? "workspace",
            })
            .returning();
        } else if (plugin.accountId !== input.accountId) {
          throw new Error("Portable Skill plugin tenant mismatch");
        } else if (plugin.name !== input.name || plugin.description !== input.description) {
          [plugin] = await tx
            .update(schema.capabilityPlugins)
            .set({
              name: input.name,
              description: input.description,
              category: input.category ?? "skills",
              tags: input.tags ?? ["skill", "imported", input.source],
              provenance: input.provenance ?? "workspace",
              updatedAt: now,
            })
            .where(eq(schema.capabilityPlugins.id, plugin.id))
            .returning();
        }
        if (!plugin) throw new Error("Failed to create portable Skill plugin");

        // Legacy source IDs fold path case. Preserve those IDs for existing
        // installations, but never let a distinct Git folder overwrite one.
        if (input.source === "github" || input.source === "skills_sh") {
          const [collision] = await tx
            .select({ id: schema.capabilityPluginVersions.id })
            .from(schema.capabilityPluginVersions)
            .where(
              and(
                eq(schema.capabilityPluginVersions.pluginId, plugin.id),
                sql`lower(${schema.capabilityPluginVersions.manifest}->>'sourcePath') = lower(${input.sourcePath})`,
                sql`${schema.capabilityPluginVersions.manifest}->>'sourcePath' <> ${input.sourcePath}`,
              ),
            )
            .limit(1);
          if (collision)
            throw new PortableSkillSourcePathConflictError(
              "This repository folder differs only by case from an existing Skill source. Legacy source IDs cannot distinguish these folders; use a uniquely named source folder.",
            );
        }

        const manifest = {
          schemaVersion: 1,
          kind: "skill",
          source: input.source,
          sourceUrl: input.sourceUrl,
          repositoryUrl: input.repositoryUrl,
          version,
          sourceCommit: input.sourceCommit,
          sourcePath: input.sourcePath,
          ...(input.sourceProvenance ? { sourceProvenance: input.sourceProvenance } : {}),
          contentSha256: input.contentSha256,
          fileCount: input.files.length,
          totalBytes: input.totalBytes,
        };
        const manifestDigest = createHash("sha256").update(stableJson(manifest)).digest("hex");
        const [versionByName] = await tx
          .select()
          .from(schema.capabilityPluginVersions)
          .where(
            and(
              eq(schema.capabilityPluginVersions.pluginId, plugin.id),
              eq(schema.capabilityPluginVersions.version, version),
            ),
          )
          .for("update")
          .limit(1);
        if (
          versionByName &&
          versionByName.manifestDigest !== manifestDigest &&
          portableSkillManifestIdentity(versionByName.manifest) !==
            portableSkillManifestIdentity(manifest)
        ) {
          throw new Error(`Skill version ${version} conflicts with immutable stored content`);
        }
        let pluginVersion = versionByName;
        if (!pluginVersion) {
          [pluginVersion] = await tx
            .insert(schema.capabilityPluginVersions)
            .values({
              pluginId: plugin.id,
              version,
              manifestDigest,
              manifest,
              status: "published",
            })
            .returning();
        }
        if (!pluginVersion) throw new Error("Failed to create portable Skill plugin version");

        const activationMode = input.activationMode ?? "workspace_managed";
        let [facet] = await tx
          .select()
          .from(schema.capabilityFacets)
          .where(
            and(
              eq(schema.capabilityFacets.pluginVersionId, pluginVersion.id),
              eq(schema.capabilityFacets.facetKey, "skill"),
            ),
          )
          .limit(1);
        if (!facet) {
          [facet] = await tx
            .insert(schema.capabilityFacets)
            .values({
              pluginVersionId: pluginVersion.id,
              facetKey: "skill",
              kind: "skill",
              activationMode,
              required: true,
            })
            .returning();
        }
        if (!facet) throw new Error("Failed to create portable Skill facet");
        if (facet.activationMode !== activationMode) {
          throw new Error(
            `Portable Skill ${input.capabilityId} activation mode conflicts with immutable stored content`,
          );
        }

        const [existingSkill] = await tx
          .select()
          .from(schema.capabilitySkillFacets)
          .where(eq(schema.capabilitySkillFacets.facetId, facet.id))
          .limit(1);
        if (
          existingSkill &&
          (existingSkill.contentSha256 !== input.contentSha256 ||
            existingSkill.capabilityId !== input.capabilityId)
        ) {
          throw new Error("Portable Skill facet conflicts with immutable stored content");
        }
        if (!existingSkill) {
          await tx.insert(schema.capabilitySkillFacets).values({
            facetId: facet.id,
            capabilityId: input.capabilityId,
            name: input.name,
            description: facetDescription,
            sourceUrl: input.sourceUrl,
            sourceCommit: input.sourceCommit,
            sourcePath: input.sourcePath,
            contentSha256: input.contentSha256,
            fileCount: input.files.length,
            totalBytes: input.totalBytes,
            license: input.license ?? null,
          });
          await tx.insert(schema.capabilitySkillFiles).values(
            input.files.map((file) => ({
              skillFacetId: facet.id,
              path: file.path,
              content: file.content,
              byteSize: file.byteSize,
              contentSha256: file.contentSha256,
            })),
          );
        }

        let [pluginInstallation] = await tx
          .select()
          .from(schema.capabilityPluginInstallations)
          .where(
            and(
              eq(schema.capabilityPluginInstallations.workspaceId, input.workspaceId),
              eq(schema.capabilityPluginInstallations.pluginId, plugin.id),
            ),
          )
          .for("update")
          .limit(1);
        const owner = input.owner ?? {
          kind: "direct" as const,
          id: input.capabilityId,
          removable: true,
        };
        const [existingOwner] = pluginInstallation
          ? await tx
              .select({ id: schema.capabilityComponentOwners.id })
              .from(schema.capabilityComponentOwners)
              .innerJoin(
                schema.capabilityFacetInstallations,
                eq(
                  schema.capabilityFacetInstallations.id,
                  schema.capabilityComponentOwners.facetInstallationId,
                ),
              )
              .where(
                and(
                  eq(
                    schema.capabilityFacetInstallations.pluginInstallationId,
                    pluginInstallation.id,
                  ),
                  eq(schema.capabilityComponentOwners.ownerKind, owner.kind),
                  eq(schema.capabilityComponentOwners.ownerId, owner.id),
                ),
              )
              .limit(1)
          : [];
        const changesInstalledVersion = Boolean(
          pluginInstallation &&
          pluginInstallation.status !== "disabled" &&
          (pluginInstallation.pluginVersionId !== pluginVersion.id ||
            pluginInstallation.status !== "active"),
        );
        const directInstall = owner.kind === "direct";
        if (changesInstalledVersion && directInstall) {
          if (input.expectedInstallationVersion === undefined) {
            throw new PortableSkillInstallationVersionRequiredError(
              "Updating a Skill requires the previewed installation version",
            );
          }
          if (pluginInstallation!.version !== input.expectedInstallationVersion) {
            throw new PortableSkillInstallationVersionConflictError(
              input.capabilityId,
              input.expectedInstallationVersion,
              pluginInstallation!.version,
            );
          }
        }
        if (pluginInstallation && pluginInstallation.pluginVersionId !== pluginVersion.id) {
          await assertCapabilityComponentVersionCanChange(tx as unknown as Database, {
            workspaceId: input.workspaceId,
            pluginKey: input.pluginKey,
            pluginInstallationId: pluginInstallation.id,
            owner: {
              kind: owner.kind,
              id: owner.id,
            },
          });
        }
        if (!pluginInstallation) {
          [pluginInstallation] = await tx
            .insert(schema.capabilityPluginInstallations)
            .values({
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              pluginId: plugin.id,
              pluginVersionId: pluginVersion.id,
              status: "active",
              installedBySubjectId: input.subjectId,
            })
            .returning();
        } else if (
          pluginInstallation.pluginVersionId !== pluginVersion.id ||
          pluginInstallation.status !== "active"
        ) {
          await tx
            .delete(schema.capabilityFacetInstallations)
            .where(
              eq(schema.capabilityFacetInstallations.pluginInstallationId, pluginInstallation.id),
            );
          [pluginInstallation] = await tx
            .update(schema.capabilityPluginInstallations)
            .set({
              pluginVersionId: pluginVersion.id,
              status: "active",
              version: pluginInstallation.version + 1,
              installedBySubjectId: input.subjectId,
              installedAt: now,
              updatedAt: now,
            })
            .where(eq(schema.capabilityPluginInstallations.id, pluginInstallation.id))
            .returning();
        }
        if (!pluginInstallation) {
          throw new Error("Failed to create portable Skill plugin installation");
        }

        let [facetInstallation] = await tx
          .select()
          .from(schema.capabilityFacetInstallations)
          .where(
            and(
              eq(schema.capabilityFacetInstallations.pluginInstallationId, pluginInstallation.id),
              eq(schema.capabilityFacetInstallations.facetId, facet.id),
            ),
          )
          .limit(1);
        if (!facetInstallation) {
          [facetInstallation] = await tx
            .insert(schema.capabilityFacetInstallations)
            .values({
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              pluginInstallationId: pluginInstallation.id,
              facetId: facet.id,
              status: "active",
            })
            .returning();
        }
        if (!facetInstallation) throw new Error("Failed to create portable Skill installation");

        await tx
          .insert(schema.capabilityComponentOwners)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            facetInstallationId: facetInstallation.id,
            ownerKind: owner.kind,
            ownerId: owner.id,
            removable: owner.removable,
          })
          .onConflictDoNothing();

        const result = {
          created: !existingOwner,
          capabilityId: input.capabilityId,
          pluginId: plugin.id,
          pluginVersionId: pluginVersion.id,
          facetId: facet.id,
          pluginInstallationId: pluginInstallation.id,
          facetInstallationId: facetInstallation.id,
          installationVersion: pluginInstallation.version,
          source: input.source,
          version,
          sourceUrl: input.sourceUrl,
          sourceCommit: input.sourceCommit,
          contentSha256: input.contentSha256,
          name: input.name,
        };
        const skillReceipt = await applySkillLifecycle(
          tx as unknown as Database,
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            actor: skillActor,
          },
          {
            operation: "install",
            operationId: skillOperationId,
            skillFacetId: facet.id,
            reason: "Install portable Skill through the unified registry head",
            portableInstall: {
              requestHash: createHash("sha256").update(stableJson(requestIdentity)).digest("hex"),
              result,
            },
            ...(learningPolicy ? { learningPolicy } : {}),
          },
        );
        return {
          skillReceipt,
          ...result,
        };
      }),
  );
}

/**
 * Return exact text artifacts for active authoritative Skill installations.
 * Session-selected Skills are excluded from ambient runtime resolution unless
 * the caller is explicitly materializing one during session admission.
 */
export async function listInstalledPortableSkills(
  db: Database,
  workspaceId: string,
  options: { includeSessionSelected?: boolean } = {},
): Promise<PortableSkillRuntime[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [workspace] = await scopedDb
      .select({ accountId: schema.workspaces.accountId })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, workspaceId))
      .limit(1);
    if (!workspace) return [];
    const currentSkills = new Map<string, SkillRecord>();
    let after: { stableKey: string; id: string } | undefined;
    for (;;) {
      const page = await listSkillRecords(
        scopedDb,
        { accountId: workspace.accountId, workspaceId },
        { limit: 1000, ...(after ? { after } : {}) },
      );
      for (const record of page) {
        if (record.source) currentSkills.set(record.source.skillFacetId, record);
      }
      if (page.length < 1000) break;
      const last = page[page.length - 1]!;
      after = { stableKey: last.stableKey, id: last.id };
    }
    const rows = await scopedDb
      .select({
        capabilityId: schema.capabilitySkillFacets.capabilityId,
        facetId: schema.capabilitySkillFacets.facetId,
        activationMode: schema.capabilityFacets.activationMode,
        manifest: schema.capabilityPluginVersions.manifest,
        version: schema.capabilityPluginVersions.version,
        name: schema.capabilitySkillFacets.name,
        description: schema.capabilitySkillFacets.description,
        sourceUrl: schema.capabilitySkillFacets.sourceUrl,
        sourceCommit: schema.capabilitySkillFacets.sourceCommit,
        sourcePath: schema.capabilitySkillFacets.sourcePath,
        contentSha256: schema.capabilitySkillFacets.contentSha256,
        path: schema.capabilitySkillFiles.path,
        content: schema.capabilitySkillFiles.content,
      })
      .from(schema.capabilityPluginInstallations)
      .innerJoin(
        schema.capabilityPluginVersions,
        eq(
          schema.capabilityPluginVersions.id,
          schema.capabilityPluginInstallations.pluginVersionId,
        ),
      )
      .innerJoin(
        schema.capabilityFacetInstallations,
        eq(
          schema.capabilityFacetInstallations.pluginInstallationId,
          schema.capabilityPluginInstallations.id,
        ),
      )
      .innerJoin(
        schema.capabilityFacets,
        eq(schema.capabilityFacets.id, schema.capabilityFacetInstallations.facetId),
      )
      .innerJoin(
        schema.capabilitySkillFacets,
        eq(schema.capabilitySkillFacets.facetId, schema.capabilityFacetInstallations.facetId),
      )
      .innerJoin(
        schema.capabilitySkillFiles,
        eq(schema.capabilitySkillFiles.skillFacetId, schema.capabilitySkillFacets.facetId),
      )
      .where(
        and(
          eq(schema.capabilityPluginInstallations.workspaceId, workspaceId),
          eq(schema.capabilityPluginInstallations.status, "active"),
          eq(schema.capabilityFacetInstallations.status, "active"),
          sql`exists (
            select 1
            from ${schema.capabilityComponentOwners} owner
            where owner.facet_installation_id = ${schema.capabilityFacetInstallations.id}
              and ${effectiveCapabilityOwnerSql(sql`owner.owner_kind`, sql`owner.owner_id`)}
          )`,
        ),
      )
      .orderBy(asc(schema.capabilitySkillFacets.name), asc(schema.capabilitySkillFiles.path));
    const skills = new Map<string, PortableSkillRuntime>();
    for (const row of rows) {
      const current = currentSkills.get(row.facetId);
      if (!current || current.status !== "active" || !current.activeRevisionId) continue;
      if (row.activationMode !== "workspace_managed" && row.activationMode !== "session_selected") {
        throw new Error(
          `Installed Skill ${row.capabilityId} has invalid activation mode ${row.activationMode}`,
        );
      }
      if (current.activationMode === "session_selected" && !options.includeSessionSelected) {
        continue;
      }
      const source = skillSourceFromManifest(row.manifest, row.capabilityId);
      const existing = skills.get(row.facetId);
      if (existing) {
        existing.files.push({ path: row.path, content: row.content });
        continue;
      }
      skills.set(row.facetId, {
        capabilityId: row.capabilityId,
        source,
        version: row.version,
        name: row.name,
        description: row.description,
        activationMode: current.activationMode,
        sourceUrl: row.sourceUrl,
        sourceCommit: row.sourceCommit,
        sourcePath: row.sourcePath,
        contentSha256: row.contentSha256,
        files: [{ path: row.path, content: row.content }],
      });
    }
    return [...skills.entries()].flatMap(([facetId, skill]) => {
      const current = currentSkills.get(facetId);
      if (!current || current.status !== "active" || !current.activeRevisionId) return [];
      const metadata = readSkillMetadata(
        current.files.find((file) => file.path === "SKILL.md")?.content ?? "",
      );
      return [
        {
          ...skill,
          // The active folder owns descriptors even after an upstream Skill
          // was renamed locally. Source labels remain provenance only.
          name: metadata.name,
          description: metadata.description,
          contentSha256: skillFilesContentHash(current.files),
          files: current.files,
        },
      ];
    });
  });
}

/**
 * Return secret-free lifecycle summaries from the authoritative Skill ledger.
 * An installed version of an organization Skill can wait for approval, or have
 * been declined; the summary describes the version agents use.
 */
export async function listInstalledSkills(
  db: Database,
  workspaceId: string,
): Promise<InstalledSkillSummary[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const usedFacet = alias(schema.capabilitySkillFacets, "used_skill_facet");
    const usedVersion = alias(schema.capabilityPluginVersions, "used_plugin_version");
    const rows = await scopedDb
      .select({
        facetInstallationId: schema.capabilityFacetInstallations.id,
        capabilityId: schema.capabilitySkillFacets.capabilityId,
        pluginKey: schema.capabilityPlugins.pluginKey,
        pluginName: schema.capabilityPlugins.name,
        pluginDescription: schema.capabilityPlugins.description,
        category: schema.capabilityPlugins.category,
        tags: schema.capabilityPlugins.tags,
        provenance: schema.capabilityPlugins.provenance,
        manifest: schema.capabilityPluginVersions.manifest,
        version: schema.capabilityPluginVersions.version,
        installationVersion: schema.capabilityPluginInstallations.version,
        installedAt: schema.capabilityPluginInstallations.installedAt,
        updatedAt: schema.capabilityPluginInstallations.updatedAt,
        sourceUrl: schema.capabilitySkillFacets.sourceUrl,
        sourceCommit: schema.capabilitySkillFacets.sourceCommit,
        sourcePath: schema.capabilitySkillFacets.sourcePath,
        contentSha256: schema.capabilitySkillFacets.contentSha256,
        fileCount: schema.capabilitySkillFacets.fileCount,
        totalBytes: schema.capabilitySkillFacets.totalBytes,
        license: schema.capabilitySkillFacets.license,
        ownerKind: schema.capabilityComponentOwners.ownerKind,
        ownerId: schema.capabilityComponentOwners.ownerId,
        ownerRemovable: schema.capabilityComponentOwners.removable,
        skillScope: schema.preferenceRegistryPreferences.scope,
        usedVersion: usedVersion.version,
        used: {
          sourceUrl: usedFacet.sourceUrl,
          sourceCommit: usedFacet.sourceCommit,
          sourcePath: usedFacet.sourcePath,
          contentSha256: usedFacet.contentSha256,
          fileCount: usedFacet.fileCount,
          totalBytes: usedFacet.totalBytes,
          license: usedFacet.license,
        },
      })
      .from(schema.capabilityPluginInstallations)
      .innerJoin(
        schema.capabilityPlugins,
        eq(schema.capabilityPlugins.id, schema.capabilityPluginInstallations.pluginId),
      )
      .innerJoin(
        schema.capabilityPluginVersions,
        eq(
          schema.capabilityPluginVersions.id,
          schema.capabilityPluginInstallations.pluginVersionId,
        ),
      )
      .innerJoin(
        schema.capabilityFacetInstallations,
        eq(
          schema.capabilityFacetInstallations.pluginInstallationId,
          schema.capabilityPluginInstallations.id,
        ),
      )
      .innerJoin(
        schema.capabilitySkillFacets,
        eq(schema.capabilitySkillFacets.facetId, schema.capabilityFacetInstallations.facetId),
      )
      .innerJoin(
        schema.capabilityComponentOwners,
        eq(
          schema.capabilityComponentOwners.facetInstallationId,
          schema.capabilityFacetInstallations.id,
        ),
      )
      .leftJoin(
        schema.skillSourceBindings,
        and(
          eq(schema.skillSourceBindings.workspaceId, workspaceId),
          eq(schema.skillSourceBindings.skillFacetId, schema.capabilityFacetInstallations.facetId),
        ),
      )
      .leftJoin(
        schema.preferenceRegistryPreferences,
        eq(schema.preferenceRegistryPreferences.id, schema.skillSourceBindings.preferenceId),
      )
      .leftJoin(
        schema.preferenceRegistryRevisions,
        and(
          eq(schema.preferenceRegistryPreferences.scope, "organization"),
          eq(
            schema.preferenceRegistryRevisions.id,
            schema.preferenceRegistryPreferences.activeRevisionId,
          ),
          eq(schema.preferenceRegistryRevisions.provenanceSource, "portable_skill"),
        ),
      )
      .leftJoin(
        usedFacet,
        sql`${usedFacet.facetId} = ${schema.preferenceRegistryRevisions.provenanceSourceId}::uuid`,
      )
      .leftJoin(schema.capabilityFacets, eq(schema.capabilityFacets.id, usedFacet.facetId))
      .leftJoin(usedVersion, eq(usedVersion.id, schema.capabilityFacets.pluginVersionId))
      .where(
        and(
          eq(schema.capabilityPluginInstallations.workspaceId, workspaceId),
          eq(schema.capabilityPluginInstallations.status, "active"),
          eq(schema.capabilityFacetInstallations.status, "active"),
          effectiveCapabilityOwnerSql(
            schema.capabilityComponentOwners.ownerKind,
            schema.capabilityComponentOwners.ownerId,
          ),
        ),
      )
      .orderBy(
        asc(schema.capabilityPlugins.name),
        asc(schema.capabilityComponentOwners.ownerKind),
        asc(schema.capabilityComponentOwners.ownerId),
      );
    const summaries = new Map<string, InstalledSkillSummary>();
    for (const row of rows) {
      const source = skillSourceFromManifest(row.manifest, row.capabilityId);
      const owner = portableSkillOwner(row.ownerKind, row.ownerId, row.ownerRemovable);
      const existing = summaries.get(row.facetInstallationId);
      if (existing) {
        if (
          !existing.owners.some(
            (candidate) => candidate.kind === owner.kind && candidate.id === owner.id,
          )
        ) {
          existing.owners.push(owner);
        }
        continue;
      }
      const repositoryUrl = row.manifest.repositoryUrl;
      const sourceProvenance = row.manifest.sourceProvenance;
      const version = row.used && row.usedVersion ? row.used : row;
      summaries.set(row.facetInstallationId, {
        capabilityId: row.capabilityId,
        pluginKey: row.pluginKey,
        installationVersion: row.installationVersion,
        name: row.pluginName,
        description: row.pluginDescription ?? "",
        category: row.category,
        tags: [...row.tags],
        provenance:
          typeof sourceProvenance === "string" && sourceProvenance.length > 0
            ? sourceProvenance
            : row.provenance,
        source,
        version: row.usedVersion ?? row.version,
        sourceUrl: version.sourceUrl,
        repositoryUrl:
          typeof repositoryUrl === "string" && repositoryUrl.length > 0
            ? repositoryUrl
            : version.sourceUrl,
        sourceCommit: version.sourceCommit,
        sourcePath: version.sourcePath,
        contentSha256: version.contentSha256,
        fileCount: version.fileCount,
        totalBytes: version.totalBytes,
        license: version.license,
        installedAt: row.installedAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        owners: [owner],
        ...(row.skillScope === "organization" ? { belongsToOrganization: true } : {}),
      });
    }
    return [...summaries.values()];
  });
}

export async function getPortableSkillUninstallPreview(
  db: Database,
  workspaceId: string,
  capabilityId: string,
): Promise<PortableSkillUninstallPreview> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const context = await portableSkillOwnerContext(scopedDb, workspaceId, capabilityId);
    if (!context) {
      return {
        capabilityId,
        installed: false,
        installationVersion: null,
        directOwner: null,
        remainingOwners: [],
        removesRuntimeSkill: false,
      };
    }
    const owners = await portableSkillOwners(scopedDb, context.facetInstallationId);
    const directOwner = owners.find(
      (owner) => owner.kind === "direct" && owner.id === capabilityId,
    );
    const remainingOwners = owners.filter(
      (owner) => !(owner.kind === "direct" && owner.id === capabilityId),
    );
    return {
      capabilityId,
      installed: true,
      installationVersion: context.installationVersion,
      directOwner: directOwner ?? null,
      remainingOwners,
      removesRuntimeSkill: remainingOwners.length === 0,
    };
  });
}

export async function uninstallPortableSkill(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    capabilityId: string;
    expectedInstallationVersion: number;
    skillActor?: SkillActor;
  },
): Promise<UninstallPortableSkillResult> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const context = await portableSkillOwnerContext(
          tx as unknown as Database,
          input.workspaceId,
          input.capabilityId,
          true,
        );
        if (!context) {
          return {
            capabilityId: input.capabilityId,
            status: "not_installed",
            remainingOwners: [],
          };
        }
        if (context.installationVersion !== input.expectedInstallationVersion) {
          throw new PortableSkillInstallationVersionConflictError(
            input.capabilityId,
            input.expectedInstallationVersion,
            context.installationVersion,
          );
        }
        await tx
          .delete(schema.capabilityComponentOwners)
          .where(
            and(
              eq(schema.capabilityComponentOwners.facetInstallationId, context.facetInstallationId),
              eq(schema.capabilityComponentOwners.ownerKind, "direct"),
              eq(schema.capabilityComponentOwners.ownerId, input.capabilityId),
            ),
          );
        const remainingOwners = await portableSkillOwners(
          tx as unknown as Database,
          context.facetInstallationId,
        );
        if (remainingOwners.length > 0) {
          await tx
            .update(schema.capabilityPluginInstallations)
            .set({
              version: context.installationVersion + 1,
              updatedAt: new Date(),
            })
            .where(eq(schema.capabilityPluginInstallations.id, context.pluginInstallationId));
          return {
            capabilityId: input.capabilityId,
            status: "retained_by_other_owners",
            remainingOwners,
          };
        }

        const skillReleases = await releaseOrphanedSkillHeads(tx as unknown as Database, {
          workspaceId: input.workspaceId,
          facetInstallationIds: [context.facetInstallationId],
          ...(input.skillActor ? { skillActor: input.skillActor } : {}),
        });

        const now = new Date();
        await tx
          .delete(schema.capabilityFacetInstallations)
          .where(eq(schema.capabilityFacetInstallations.id, context.facetInstallationId));
        const siblingFacets = await tx
          .select({ id: schema.capabilityFacetInstallations.id })
          .from(schema.capabilityFacetInstallations)
          .where(
            eq(
              schema.capabilityFacetInstallations.pluginInstallationId,
              context.pluginInstallationId,
            ),
          )
          .limit(1);
        await tx
          .update(schema.capabilityPluginInstallations)
          .set({
            status: siblingFacets.length === 0 ? "disabled" : "active",
            version: context.installationVersion + 1,
            updatedAt: now,
          })
          .where(eq(schema.capabilityPluginInstallations.id, context.pluginInstallationId));
        return {
          capabilityId: input.capabilityId,
          status: "uninstalled",
          remainingOwners: [],
          ...(skillReleases.length ? { skillReleases } : {}),
        };
      }),
  );
}

async function portableSkillOwnerContext(
  db: Database,
  workspaceId: string,
  capabilityId: string,
  lock = false,
): Promise<{
  pluginInstallationId: string;
  facetInstallationId: string;
  installationVersion: number;
} | null> {
  let query = db
    .select({
      pluginInstallationId: schema.capabilityPluginInstallations.id,
      facetInstallationId: schema.capabilityFacetInstallations.id,
      installationVersion: schema.capabilityPluginInstallations.version,
    })
    .from(schema.capabilityComponentOwners)
    .innerJoin(
      schema.capabilityFacetInstallations,
      eq(
        schema.capabilityFacetInstallations.id,
        schema.capabilityComponentOwners.facetInstallationId,
      ),
    )
    .innerJoin(
      schema.capabilityPluginInstallations,
      eq(
        schema.capabilityPluginInstallations.id,
        schema.capabilityFacetInstallations.pluginInstallationId,
      ),
    )
    .innerJoin(
      schema.capabilitySkillFacets,
      eq(schema.capabilitySkillFacets.facetId, schema.capabilityFacetInstallations.facetId),
    )
    .where(
      and(
        eq(schema.capabilityComponentOwners.workspaceId, workspaceId),
        eq(schema.capabilityComponentOwners.ownerKind, "direct"),
        eq(schema.capabilityComponentOwners.ownerId, capabilityId),
      ),
    )
    .limit(2);
  if (lock) query = query.for("update") as typeof query;
  const rows = await query;
  if (rows.length > 1) {
    throw new Error(`Portable Skill ${capabilityId} has duplicate direct owners`);
  }
  return rows[0] ?? null;
}

async function portableSkillOwners(
  db: Database,
  facetInstallationId: string,
): Promise<PortableSkillOwner[]> {
  const rows = await db
    .select({
      kind: schema.capabilityComponentOwners.ownerKind,
      id: schema.capabilityComponentOwners.ownerId,
      removable: schema.capabilityComponentOwners.removable,
    })
    .from(schema.capabilityComponentOwners)
    .where(eq(schema.capabilityComponentOwners.facetInstallationId, facetInstallationId))
    .orderBy(
      asc(schema.capabilityComponentOwners.ownerKind),
      asc(schema.capabilityComponentOwners.ownerId),
    );
  return rows.map((row) => {
    if (row.kind !== "direct" && row.kind !== "plugin" && row.kind !== "migration") {
      throw new Error(`Unknown portable Skill owner kind: ${row.kind}`);
    }
    return { kind: row.kind, id: row.id, removable: row.removable };
  });
}

function portableSkillOwner(kind: string, id: string, removable: boolean): PortableSkillOwner {
  if (kind !== "direct" && kind !== "plugin" && kind !== "migration") {
    throw new Error(`Unknown Skill owner kind: ${kind}`);
  }
  return { kind, id, removable };
}

function skillSourceFromManifest(
  manifestValue: Record<string, unknown>,
  capabilityId: string,
): InstalledSkillSummary["source"] {
  const source = manifestValue.source;
  if (source === "library" || source === "github" || source === "skills_sh") {
    return source;
  }
  // Migration 0482 removed Packs but deliberately kept Skills that another
  // owner still holds. Their immutable plugin versions still record "pack".
  // Those Skills carried inline, Opengeni-managed content with no external
  // origin to re-import from, which "library" is the only public source to
  // express. Rejecting them failed every catalog read and turn in the workspace.
  if (source === "pack") {
    return "library";
  }
  throw new Error(`Installed Skill ${capabilityId} has invalid immutable source metadata`);
}
