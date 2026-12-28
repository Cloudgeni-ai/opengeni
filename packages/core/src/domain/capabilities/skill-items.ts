import { CapabilityCatalogItem } from "@opengeni/contracts";
import { type Database, type InstalledSkillSummary, listInstalledSkills } from "@opengeni/db";
import { type SkillLibraryEntry, listSkillLibraryEntries } from "@opengeni/runtime/skill-library";

/**
 * Curated skills are catalogued independently from the always-mounted bundle.
 * The runtime helper only returns entries whose reviewed artifact is present,
 * so a deployment that omits optional library assets does not advertise a
 * skill it cannot materialize.
 */
export async function discoverCuratedSkillLibraryItems(): Promise<CapabilityCatalogItem[]> {
  return listSkillLibraryEntries().map((entry) => curatedSkillCatalogItem(entry));
}

/**
 * Every reviewed library skill this deployment can install, `enabled` once
 * the workspace added it directly. The capability catalog lists only added
 * ones; this is the list to add from.
 */
export async function listLibrarySkillCatalogItems(
  db: Database,
  workspaceId: string,
): Promise<CapabilityCatalogItem[]> {
  const installed = new Set(
    (await listInstalledSkills(db, workspaceId))
      .filter((skill) => skill.owners.some((owner) => owner.kind === "direct"))
      .map((skill) => skill.capabilityId),
  );
  return (await discoverCuratedSkillLibraryItems()).map((item) =>
    installed.has(item.id) ? { ...item, enabled: true } : item,
  );
}

function curatedSkillCatalogItem(entry: SkillLibraryEntry): CapabilityCatalogItem {
  return CapabilityCatalogItem.parse({
    id: `skill:${entry.id}`,
    kind: "skill",
    source: "library",
    name: entry.name,
    description: entry.description,
    category: entry.category,
    tags: [...entry.tags],
    homepageUrl: entry.sourceUrl,
    provenance: entry.provenance,
    tier: "verified",
    runtime: {
      available: true,
      notes: "Available as an explicit immutable opt-in skill selection.",
    },
    metadata: {
      libraryId: entry.id,
      version: entry.version,
      ...(entry.team ? { team: entry.team } : {}),
      contentSha256: entry.contentSha256,
      sourceCommit: entry.sourceCommit,
      sourceUrl: entry.sourceUrl,
      provenance: entry.provenance,
      license: entry.license,
      documentationUrl: entry.documentationUrl,
      compatibility: entry.compatibility,
      upgrade: entry.upgrade,
      artifactPath: entry.relativePath,
    },
  });
}

export function installedSkillCatalogItem(skill: InstalledSkillSummary): CapabilityCatalogItem {
  return CapabilityCatalogItem.parse({
    id: skill.capabilityId,
    kind: "skill",
    source: skill.source === "library" ? "library" : "manual",
    name: skill.name,
    description: skill.description,
    category: skill.category,
    tags: skill.tags,
    homepageUrl: skill.repositoryUrl,
    installUrl: skill.sourceUrl,
    provenance: skill.provenance,
    tier: skill.source === "library" ? "verified" : "community",
    runtime: {
      available: true,
      notes: "Available from an immutable Skill installation.",
    },
    metadata: {
      version: skill.version,
      contentSha256: skill.contentSha256,
      sourceCommit: skill.sourceCommit,
      sourcePath: skill.sourcePath,
      sourceUrl: skill.sourceUrl,
      repositoryUrl: skill.repositoryUrl,
      provenance: skill.provenance,
      license: skill.license,
      installedSkill: installedSkillMetadata(skill),
    },
  });
}

function installedSkillMetadata(skill: InstalledSkillSummary): Record<string, unknown> {
  return {
    pluginKey: skill.pluginKey,
    installationVersion: skill.installationVersion,
    source: skill.source,
    version: skill.version,
    sourceCommit: skill.sourceCommit,
    contentSha256: skill.contentSha256,
    fileCount: skill.fileCount,
    totalBytes: skill.totalBytes,
    installedAt: skill.installedAt,
    updatedAt: skill.updatedAt,
    owners: skill.owners.map((owner) => ({ ...owner })),
    ...(skill.belongsToOrganization ? { belongsToOrganization: true } : {}),
  };
}

function stringMetadata(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function applyInstalledSkillEnablement(
  item: CapabilityCatalogItem,
  installation: InstalledSkillSummary | undefined,
): CapabilityCatalogItem {
  if (!installation) {
    return { ...item, enabled: false, enabledReason: null, connectionRef: null };
  }
  const catalogVersion = stringMetadata(item.metadata.version);
  const current =
    catalogVersion === null ||
    (catalogVersion === installation.version &&
      stringMetadata(item.metadata.contentSha256) === installation.contentSha256 &&
      stringMetadata(item.metadata.sourceCommit) === installation.sourceCommit);
  return {
    ...item,
    enabled: true,
    enabledReason: current
      ? "explicitly installed"
      : `version ${installation.version} installed; update available`,
    connectionRef: null,
    metadata: {
      ...item.metadata,
      installedSkill: installedSkillMetadata(installation),
      updateAvailable: !current,
    },
  };
}
