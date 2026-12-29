import type { IntegrationSource } from "./integrations";

export type PluginManifestComponent =
  | { key: string; kind: "skill"; url: string }
  | { key: string; kind: "integration"; source: IntegrationSource }
  | { key: string; kind: "mcp"; serverId: string };

export type PluginManifest = {
  schemaVersion: 1;
  pluginKey: string;
  version: string;
  name: string;
  description: string;
  category: string;
  tags: string[];
  components: PluginManifestComponent[];
};

export type PluginComponentBinding = {
  connectionId?: string | undefined;
  instanceKey?: string | undefined;
  displayName?: string | undefined;
};

export type PreviewPluginRequest = {
  url: string;
  bindings?: Record<string, PluginComponentBinding> | undefined;
};

export type PluginComponentPreview = {
  key: string;
  kind: "skill" | "integration" | "mcp";
  name: string;
  capabilityId: string;
  digest: string;
  connectionRequired: boolean;
  connectionId: string | null;
  instanceKey: string | null;
  displayName: string | null;
  facts: Record<string, unknown>;
};

export type PluginUpdateDiff = {
  fromVersion: string | null;
  toVersion: string;
  added: string[];
  removed: string[];
  changed: string[];
  unchanged: string[];
};

export type PluginPreview = {
  sourceUrl: string;
  manifest: PluginManifest;
  manifestDigest: string;
  installed: boolean;
  installationVersion: number | null;
  components: PluginComponentPreview[];
  diff: PluginUpdateDiff;
};

export type InstallPluginRequest = {
  url: string;
  expectedManifestDigest: string;
  expectedComponents: Array<{ key: string; digest: string }>;
  bindings?: Record<string, PluginComponentBinding> | undefined;
  idempotencyKey: string;
  expectedInstallationVersion?: number | undefined;
};

export type InstalledPlugin = {
  skillPublications?: import("../skills").SkillPublicationReceipt[] | undefined;
  skillWrites?: import("../skills").SkillWriteReceipt[] | undefined;
  skillReleases?: import("../skills").SkillSourceReleaseReceipt[] | undefined;
  pluginKey: string;
  version: string;
  pluginId: string;
  pluginVersionId: string;
  pluginInstallationId: string;
  installationVersion: number;
  componentCount: number;
  status: "installed";
};

export type PluginInstallationSummary = {
  pluginKey: string;
  version: string;
  name: string;
  description: string;
  category: string;
  tags: string[];
  logoUrl?: string | null | undefined;
  sourceUrl: string | null;
  manifestDigest: string;
  installationVersion: number;
  componentCount: number;
  status: "active" | "needs_attention";
  installedAt: string;
  updatedAt: string;
  /**
   * Whether the caller may remove this plugin: admins remove any, a member
   * only one they added. Older servers omit it.
   */
  canRemove?: boolean | undefined;
};

export type ListInstalledPluginsResponse = {
  plugins: PluginInstallationSummary[];
};

export type PluginUninstallComponentImpact = {
  capabilityId: string;
  kind: "skill" | "integration" | "mcp";
  retainedByOtherOwners: boolean;
  name: string;
  disposition: "removed" | "retained" | "inactive";
  retentionReasons: Array<"other_owners" | "customized" | "re_scoped" | "registry_unavailable">;
  remainingOwners: Array<{
    kind: "direct" | "plugin" | "migration";
    name: string;
  }>;
  skillId?: string | undefined;
};

export type PluginUninstallPreview = {
  pluginKey: string;
  installed: boolean;
  version: string | null;
  installationVersion: number | null;
  previewToken?: string | undefined;
  components: PluginUninstallComponentImpact[];
};

export type UninstallPluginRequest = {
  expectedInstallationVersion: number;
  expectedPreviewToken?: string | undefined;
  idempotencyKey: string;
};

export type UninstallPluginResult = {
  skillReleases?: import("../skills").SkillSourceReleaseReceipt[] | undefined;
  pluginKey: string;
  status: "not_installed" | "uninstalled";
  retainedComponents: string[];
};
