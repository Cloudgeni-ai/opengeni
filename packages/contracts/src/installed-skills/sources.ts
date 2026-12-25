import { z } from "zod";
import * as primitives from "../primitives";
import { CapabilityCatalogItem } from "../capabilities/catalog";
import { defineSchema } from "../define-schema";
import { SKILL_MAX_FILES, SKILL_MAX_FILE_BYTES, SKILL_MAX_TOTAL_BYTES } from "../skill-files";
import { SkillSourceReleaseReceipt, SkillWriteReceipt } from "../skills";
import { defineSkillContractSchema } from "./session-skills";

export const SkillImportSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["github", "skills_sh"]),
);

export type SkillImportSource = z.infer<typeof SkillImportSource>;

export const SkillInstallationSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["library", "github", "skills_sh"]),
);

export type SkillInstallationSource = z.infer<typeof SkillInstallationSource>;

export const PreviewSkillImportRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    url: z.string().url().max(2048),
  }),
);

export type PreviewSkillImportRequest = z.infer<typeof PreviewSkillImportRequest>;

export const SkillImportFileSummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: z.string().min(1).max(1024),
    byteSize: primitives.nonnegativeInteger.max(SKILL_MAX_FILE_BYTES),
    contentSha256: primitives.string.regex(/^[0-9a-f]{64}$/),
  }),
);

export type SkillImportFileSummary = z.infer<typeof SkillImportFileSummary>;

export const SkillImportPreview = /* @__PURE__ */ defineSchema(() =>
  z.object({
    markdown: primitives.string.max(SKILL_MAX_FILE_BYTES).optional(),
    source: SkillImportSource,
    sourceUrl: z.string().url(),
    repositoryUrl: z.string().url(),
    owner: z.string().min(1).max(100),
    repository: z.string().min(1).max(100),
    sourcePath: z.string().min(1).max(1024),
    sourceCommit: primitives.string.regex(/^[0-9a-f]{40,64}$/),
    name: primitives.string.regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    description: z.string().min(1).max(2048),
    contentSha256: primitives.string.regex(/^[0-9a-f]{64}$/),
    totalBytes: primitives.positiveInteger.max(SKILL_MAX_TOTAL_BYTES),
    files: z.array(SkillImportFileSummary).min(1).max(SKILL_MAX_FILES),
    warnings: z.array(z.string().min(1).max(500)).max(32).default([]),
    installed: primitives.boolean.default(false),
    installationVersion: z.number().int().positive().nullable().default(null),
    /** The installed Skill belongs to the whole organization: its owners and admins update it. */
    belongsToOrganization: primitives.boolean.optional(),
  }),
);

export type SkillImportPreview = z.infer<typeof SkillImportPreview>;

export const InstallSkillRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    url: z.string().url().max(2048),
    expectedSourceCommit: primitives.string.regex(/^[0-9a-f]{40,64}$/),
    expectedContentSha256: primitives.string.regex(/^[0-9a-f]{64}$/),
    expectedInstallationVersion: z.number().int().positive().optional(),
  }),
);

export type InstallSkillRequest = z.infer<typeof InstallSkillRequest>;

export const InstallLibrarySkillRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      expectedVersion: z.string().min(1).max(96),
      expectedContentSha256: primitives.string.regex(/^[0-9a-f]{64}$/),
      expectedInstallationVersion: z.number().int().positive().optional(),
    })
    .strict(),
);

export type InstallLibrarySkillRequest = z.infer<typeof InstallLibrarySkillRequest>;

export const InstalledSkill = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.object({
    skillReceipt: SkillWriteReceipt.optional(),
    capabilityId: primitives.nonEmptyString,
    pluginId: primitives.uuid,
    pluginVersionId: primitives.uuid,
    facetId: primitives.uuid,
    pluginInstallationId: primitives.uuid,
    facetInstallationId: primitives.uuid,
    installationVersion: primitives.positiveInteger,
    source: SkillInstallationSource,
    version: z.string().min(1).max(96),
    sourceUrl: z.string().url(),
    sourceCommit: primitives.string.regex(/^[0-9a-f]{40,64}$/),
    contentSha256: primitives.string.regex(/^[0-9a-f]{64}$/),
    name: primitives.string,
    status: z.literal("installed"),
  }),
);

export type InstalledSkill = z.infer<typeof InstalledSkill>;

export const CapabilityComponentOwner = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: z.enum(["direct", "plugin", "migration"]),
    id: z.string().min(1).max(512),
    removable: primitives.boolean,
  }),
);

export type CapabilityComponentOwner = z.infer<typeof CapabilityComponentOwner>;

export const InstalledSkillSummary = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      capabilityId: primitives.nonEmptyString,
      pluginKey: z.string().min(1).max(200),
      installationVersion: primitives.positiveInteger,
      name: z.string().min(1).max(200),
      description: z.string().max(4000),
      category: z.string().min(1).max(100),
      tags: z.array(z.string().min(1).max(100)).max(64),
      provenance: z.string().min(1).max(4000),
      source: SkillInstallationSource,
      version: z.string().min(1).max(96),
      sourceUrl: z.string().url().max(2048),
      repositoryUrl: z.string().url().max(2048),
      sourceCommit: primitives.string.regex(/^[0-9a-f]{40,64}$/),
      sourcePath: z.string().min(1).max(1024),
      contentSha256: primitives.string.regex(/^[0-9a-f]{64}$/),
      fileCount: z.number().int().positive().max(128),
      totalBytes: z.number().int().positive().max(1048576),
      license: z.string().min(1).max(200).nullable(),
      installedAt: primitives.string.datetime({ offset: true }),
      updatedAt: primitives.string.datetime({ offset: true }),
      owners: z.array(CapabilityComponentOwner).min(1),
      /** The Skill belongs to the whole organization: its owners and admins update it. */
      belongsToOrganization: primitives.boolean.optional(),
    })
    .strict(),
);

export type InstalledSkillSummary = z.infer<typeof InstalledSkillSummary>;

export const ListInstalledSkillsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ skills: z.array(InstalledSkillSummary).max(1000) }).strict(),
);

export type ListInstalledSkillsResponse = z.infer<typeof ListInstalledSkillsResponse>;

/** GET /v1/workspaces/:workspaceId/skills/library: reviewed library skills, `enabled` once added. */
export const ListLibrarySkillsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ skills: z.array(CapabilityCatalogItem).max(1000) }).strict(),
);

export type ListLibrarySkillsResponse = z.infer<typeof ListLibrarySkillsResponse>;

export const SkillUninstallPreview = /* @__PURE__ */ defineSchema(() =>
  z.object({
    capabilityId: primitives.nonEmptyString,
    installed: primitives.boolean,
    installationVersion: z.number().int().positive().nullable(),
    directOwner: CapabilityComponentOwner.nullable(),
    remainingOwners: z.array(CapabilityComponentOwner),
    removesRuntimeSkill: primitives.boolean,
  }),
);

export type SkillUninstallPreview = z.infer<typeof SkillUninstallPreview>;

export const UninstallSkillRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    expectedInstallationVersion: primitives.positiveInteger,
  }),
);

export type UninstallSkillRequest = z.infer<typeof UninstallSkillRequest>;

export const UninstallSkillResult = /* @__PURE__ */ defineSchema(() =>
  z.object({
    skillReleases: z.array(SkillSourceReleaseReceipt).optional(),
    capabilityId: primitives.nonEmptyString,
    status: z.enum(["not_installed", "uninstalled", "retained_by_other_owners"]),
    remainingOwners: z.array(CapabilityComponentOwner),
  }),
);

export type UninstallSkillResult = z.infer<typeof UninstallSkillResult>;
