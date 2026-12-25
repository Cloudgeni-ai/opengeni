import type {
  IntegrationChip,
  IntegrationMark,
  IntegrationViewModel,
} from "@opengeni/react/app/components/capabilities/integration-view-model";
import type { InstalledSourceSkill } from "@/components/capabilities/source-import-flow";
import type { CapabilityCatalogItem, PluginInstallationSummary } from "@opengeni/react/app/types";

export type BundleKind = "skill" | "plugin";

export type BundleProvenance = "built_in" | "installed_from_source";

export type BundleDetail =
  | { kind: "sheet"; model: IntegrationViewModel }
  | { kind: "catalog-sheet"; item: CapabilityCatalogItem };

export type BundleRow = {
  /** Stable across reloads; unique across all three sources. */
  id: string;
  kind: BundleKind;

  provenance: BundleProvenance | null;
  name: string;
  /** The kind, the provenance, then the bundle's own one-line description. */
  description: string;

  accessibleDetail?: string;
  mark: IntegrationMark;
  chip: IntegrationChip;
  /** True while this row's own mutation is in flight, from its source's state. */
  busy: boolean;
  detail: BundleDetail;
  /** Everything the bundle-scoped search matches against, already lowercased. */
  searchText: string;
};

export function bundleKindLabel(kind: BundleKind): string {
  switch (kind) {
    case "skill":
      return "Skill";
    case "plugin":
      return "Plugin";
  }
}

function bundleProvenanceSpokenLabel(provenance: BundleProvenance): string {
  switch (provenance) {
    case "built_in":
      return "curated by Opengeni";
    case "installed_from_source":
      return "imported from source";
  }
}

/**
 * The taxonomy a screen reader hears between the bundle's name and its state.
 * An unknown provenance contributes nothing rather than a guess.
 */
export function bundleAccessibleDetail(
  kind: BundleKind,
  provenance: BundleProvenance | null,
): string {
  const kindLabel = bundleKindLabel(kind);
  return provenance ? `${kindLabel}, ${bundleProvenanceSpokenLabel(provenance)}` : kindLabel;
}

/** Up to two letters from the bundle's own name; the last-resort mark. */
export function bundleMonogram(name: string): string {
  const words = name
    .split(/[^\p{L}\p{N}]+/u)
    .map((word) => word.trim())
    .filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0]!}${words[1]![0]!}`.toUpperCase();
}

function mark(name: string, logoSrc: string | null): IntegrationMark {
  const monogram = bundleMonogram(name);
  return logoSrc ? { logoSrc, monogram } : { monogram };
}

function searchText(values: Array<string | null | undefined>): string {
  return values
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join(" ")
    .toLowerCase();
}

export function sourceHost(value: string): string {
  try {
    return new URL(value).host;
  } catch {
    return value;
  }
}

/**
 * A Skill that is a catalog row - the curated reviewed library Opengeni ships,
 * and any other directly owned Skill the catalog projects. It keeps the catalog
 * detail sheet: that sheet already owns install/update/remove under the
 * reviewed library identity plus the immutable provenance panel, and
 * reimplementing either onto the four-block frame would lose facts rather than
 * add any.
 */
export function catalogSkillBundleRow(
  item: CapabilityCatalogItem,
  options: { logoSrc: string | null; busy: boolean; provenance: BundleProvenance },
): BundleRow {
  const updateAvailable = item.metadata.updateAvailable === true;
  const chip: IntegrationChip = item.enabled
    ? updateAvailable
      ? { label: "Update available", tone: "warn" }
      : { label: "Installed", tone: "ok" }
    : { label: "Not installed", tone: "idle" };
  const description = item.description ?? "";
  return {
    id: item.id,
    kind: "skill",
    provenance: options.provenance,
    name: item.name,
    description: description.trim(),
    accessibleDetail: bundleAccessibleDetail("skill", options.provenance),
    mark: mark(item.name, options.logoSrc),
    chip,
    busy: options.busy,
    detail: { kind: "catalog-sheet", item },
    searchText: searchText([item.name, description, item.category, ...item.tags]),
  };
}

/**
 * A Skill imported from GitHub or skills.sh. Its facts are its immutable pinned
 * identity; its verbs are update and remove, so the sheet footer is `actions`
 * rather than connect/disconnect.
 */
export function importedSkillBundleRow(
  skill: InstalledSourceSkill,
  options: {
    canManage: boolean;
    busy: boolean;
    /**
     * False where the deployment turned public Skill sources off
     * (`clientConfig.publicSkillSources`): updating from the source would only
     * be refused, so the sheet offers Remove alone.
     */
    canUpdate?: boolean;
    /** Owners and admins of the organization update the Skills that belong to it. */
    canUpdateOrganizationSkills?: boolean;
    onUpdate: () => void;
    onRemove: () => void;
  },
): BundleRow {
  const updateLocked =
    skill.belongsToOrganization === true && options.canUpdateOrganizationSkills !== true;
  const chip: IntegrationChip = { label: "Installed", tone: "ok" };
  const name = skill.name;
  const rawDescription = skill.description ?? "";
  const description = rawDescription.trim();
  return {
    // Namespaced so it can never collide with the catalog Skill row of the
    // same capability id.
    id: `imported:${skill.capabilityId}`,
    kind: "skill",
    provenance: "installed_from_source",
    name,
    description,
    accessibleDetail: bundleAccessibleDetail("skill", "installed_from_source"),
    mark: mark(name, null),
    chip,
    busy: options.busy,
    detail: {
      kind: "sheet",
      model: {
        id: `bundle-skill-${skill.capabilityId}`,
        name,
        description: rawDescription,
        mark: mark(name, null),
        chip,
        connection: [
          { label: "Source", value: sourceHost(skill.sourceUrl) },
          { label: "Source version", value: skill.sourceCommit.slice(0, 12) },
          { label: "Content digest", value: skill.contentSha256.slice(0, 12) },
          { label: "Reviewed files", value: String(skill.fileCount) },
          { label: "Installation version", value: String(skill.installationVersion) },
          ...(updateLocked
            ? [{ label: "Updates", value: "By an owner or admin of the organization" }]
            : []),
        ],
        options: [],
        footer: options.canManage
          ? {
              kind: "actions",
              ...(options.canUpdate === false || updateLocked
                ? {}
                : { primary: { label: "Check for update", onClick: options.onUpdate } }),
              secondary: { label: "Remove", onClick: options.onRemove, destructive: true },
              busy: options.busy,
            }
          : {
              kind: "locked",
              message: "Ask a workspace admin to update or remove this.",
            },
      },
    },
    searchText: searchText([name, rawDescription, skill.category, ...skill.tags, skill.sourceUrl]),
  };
}

/** A Plugin installed from a reviewed manifest URL. */
/**
 * Why an installed plugin can't be updated here, or nothing when it can.
 * Updating a plugin that is already installed is integration admin work.
 */
export function pluginUpdateUnavailable(
  plugin: Pick<PluginInstallationSummary, "sourceUrl">,
  canUpdate: boolean,
): { updateUnavailableReason?: string } {
  if (!canUpdate) return { updateUnavailableReason: "Only an admin can update this plugin." };
  return plugin.sourceUrl
    ? {}
    : { updateUnavailableReason: "This plugin didn't keep its source link." };
}

/**
 * Whether the viewer may remove this plugin. The server decides it (admins
 * remove any plugin, a member only one they added); an older server omits
 * it, so the viewer's removal permission stands in.
 */
export function pluginRemovable(
  plugin: Pick<PluginInstallationSummary, "canRemove">,
  canRemovePlugins: boolean,
): boolean {
  return plugin.canRemove ?? canRemovePlugins;
}

export function pluginBundleRow(
  plugin: PluginInstallationSummary,
  options: {
    /** Remove plugins (members, connections:write); the plugin's own `canRemove` wins. */
    canManage: boolean;
    /** Update it (integration admins); defaults to canManage. */
    canUpdate?: boolean;
    busy: boolean;
    onUpdate: () => void;
    onRemove: () => void;
  },
): BundleRow {
  const active = plugin.status === "active";
  const canRemove = pluginRemovable(plugin, options.canManage);
  const chip: IntegrationChip = active
    ? { label: "Installed", tone: "ok" }
    : { label: "Needs attention", tone: "warn" };

  // every Plugin that never supplied its own description.
  const rawDescription = plugin.description || "A portable set of tools and instructions.";
  const sourceAvailable = plugin.sourceUrl !== null;
  const updateUnavailable = !(options.canUpdate ?? options.canManage)
    ? "Only an admin can update this plugin."
    : sourceAvailable
      ? undefined
      : "This installed Plugin did not retain a source URL.";
  return {
    id: `plugin:${plugin.pluginKey}`,
    kind: "plugin",
    provenance: "installed_from_source",
    name: plugin.name,
    description: rawDescription.trim(),
    accessibleDetail: bundleAccessibleDetail("plugin", "installed_from_source"),
    mark: mark(plugin.name, null),
    chip,
    busy: options.busy,
    detail: {
      kind: "sheet",
      model: {
        id: `bundle-plugin-${plugin.pluginKey}`,
        name: plugin.name,
        description: rawDescription,
        mark: mark(plugin.name, null),
        chip,
        connection: [
          { label: "Version", value: `v${plugin.version}` },
          {
            label: "Components",
            value: `${plugin.componentCount} owned by this Plugin`,
          },
          { label: "Manifest digest", value: plugin.manifestDigest.slice(0, 12) },
          {
            label: "Source",
            value: plugin.sourceUrl ? sourceHost(plugin.sourceUrl) : "Source unavailable",
          },
          { label: "Installation version", value: String(plugin.installationVersion) },
        ],
        options: [],
        footer: canRemove
          ? {
              kind: "actions",
              primary: {
                label: "Review update",
                onClick: options.onUpdate,
                disabled: updateUnavailable !== undefined,
                ...(updateUnavailable ? { unavailableReason: updateUnavailable } : {}),
              },
              secondary: { label: "Remove", onClick: options.onRemove, destructive: true },
              busy: options.busy,
            }
          : {
              kind: "locked",
              message: "Ask a workspace admin to update or remove this.",
            },
        ...(active
          ? {}
          : {
              notice: {
                tone: "waiting" as const,
                title: "This Plugin installation needs attention",
                description:
                  "Review its manifest again to repair the installation, or remove it if it is no longer wanted.",
              },
            }),
      },
    },
    searchText: searchText([
      plugin.name,
      rawDescription,
      plugin.category,
      plugin.pluginKey,
      ...plugin.tags,
      plugin.sourceUrl,
    ]),
  };
}

export function filterBundleRows(rows: readonly BundleRow[], query: string): BundleRow[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...rows];
  return rows.filter(
    (row) => matchesBundleKindWord(row.kind, normalized) || row.searchText.includes(normalized),
  );
}

function matchesBundleKindWord(kind: BundleKind, normalizedQuery: string): boolean {
  const word = bundleKindLabel(kind).toLowerCase();
  return normalizedQuery === word || normalizedQuery === `${word}s`;
}

export function sortBundleRows(rows: readonly BundleRow[]): BundleRow[] {
  const rank: Record<BundleKind, number> = { plugin: 0, skill: 1 };
  return [...rows].sort(
    (left, right) =>
      rank[left.kind] - rank[right.kind] ||
      left.name.localeCompare(right.name) ||
      left.id.localeCompare(right.id),
  );
}
