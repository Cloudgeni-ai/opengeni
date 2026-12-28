import type { CapabilityCatalogItem } from "./capabilities";

export type BundledSkillId =
  | "builtin:opengeni-help"
  | "builtin:opengeni-client"
  | "builtin:visualize"
  | "builtin:document-parsing"
  | "builtin:code-review"
  | "builtin:skill-management"
  | "builtin:projects"
  | "builtin:schedules"
  | "builtin:event-triggers"
  | "builtin:documents"
  | "builtin:spreadsheets"
  | "builtin:presentations"
  | "builtin:sites"
  | "builtin:video-generation"
  | "builtin:secrets"
  | "builtin:agents"
  | LegacyBundledSkillId;

/**
 * @deprecated Renamed to the neutral ids above; still accepted and resolved to them.
 */
export type LegacyBundledSkillId =
  | "builtin:opengeni-visualize"
  | "builtin:opengeni-skills"
  | "builtin:opengeni-projects"
  | "builtin:opengeni-schedules"
  | "builtin:opengeni-documents"
  | "builtin:opengeni-spreadsheets"
  | "builtin:opengeni-presentations"
  | "builtin:opengeni-sites"
  | "builtin:opengeni-video-generation"
  | "builtin:opengeni-secrets";

export type SkillArtifactFile = {
  path: string;
  content: string;
};

export type SkillArtifactDefinition = {
  name: string;
  description?: string | undefined;
  /** Omitted means workspace-wide; session_selected requires explicit session attachment. */
  activationMode?: "workspace_managed" | "session_selected" | undefined;
  files: SkillArtifactFile[];
};

export type SessionSkill = Omit<SkillArtifactDefinition, "activationMode">;

/** SKILL.md owns metadata; supplied legacy fields must exactly match it. */
export type SkillArtifactDefinitionInput = Omit<SkillArtifactDefinition, "name" | "description"> & {
  name?: string | undefined;
  description?: string | undefined;
};

export type SessionSkillInput = Omit<SkillArtifactDefinitionInput, "activationMode">;

export type SkillImportSource = "github" | "skills_sh";

export type SkillInstallationSource = "library" | "github" | "skills_sh";

export type PreviewSkillImportRequest = {
  url: string;
};

export type SkillImportFileSummary = {
  path: string;
  byteSize: number;
  contentSha256: string;
};

export type SkillImportPreview = {
  markdown?: string;
  source: SkillImportSource;
  sourceUrl: string;
  repositoryUrl: string;
  owner: string;
  repository: string;
  sourcePath: string;
  sourceCommit: string;
  name: string;
  description: string;
  contentSha256: string;
  totalBytes: number;
  files: SkillImportFileSummary[];
  warnings: string[];
  installed: boolean;
  installationVersion: number | null;
  /** The installed Skill belongs to the whole organization: its owners and admins update it. */
  belongsToOrganization?: boolean | undefined;
};

export type InstallSkillRequest = {
  url: string;
  expectedSourceCommit: string;
  expectedContentSha256: string;
  expectedInstallationVersion?: number | undefined;
};

export type InstallLibrarySkillRequest = {
  expectedVersion: string;
  expectedContentSha256: string;
  expectedInstallationVersion?: number | undefined;
};

export type InstalledSkill = {
  skillReceipt?: import("../skills").SkillWriteReceipt | undefined;
  capabilityId: string;
  pluginId: string;
  pluginVersionId: string;
  facetId: string;
  pluginInstallationId: string;
  facetInstallationId: string;
  installationVersion: number;
  source: SkillInstallationSource;
  version: string;
  sourceUrl: string;
  sourceCommit: string;
  contentSha256: string;
  name: string;
  status: "installed";
};

export type CapabilityComponentOwner = {
  kind: "direct" | "plugin" | "migration";
  id: string;
  removable: boolean;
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
  source: SkillInstallationSource;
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
  owners: CapabilityComponentOwner[];
  /** The Skill belongs to the whole organization: its owners and admins update it. */
  belongsToOrganization?: boolean | undefined;
};

export type ListInstalledSkillsResponse = {
  skills: InstalledSkillSummary[];
};

/** Reviewed library skills to add, `enabled` once added. */
export type ListLibrarySkillsResponse = {
  skills: CapabilityCatalogItem[];
};

export type SkillUninstallPreview = {
  capabilityId: string;
  installed: boolean;
  installationVersion: number | null;
  directOwner: CapabilityComponentOwner | null;
  remainingOwners: CapabilityComponentOwner[];
  removesRuntimeSkill: boolean;
};

export type UninstallSkillRequest = {
  expectedInstallationVersion: number;
};

export type UninstallSkillResult = {
  skillReleases?: import("../skills").SkillSourceReleaseReceipt[] | undefined;
  capabilityId: string;
  status: "not_installed" | "uninstalled" | "retained_by_other_owners";
  remainingOwners: CapabilityComponentOwner[];
};
