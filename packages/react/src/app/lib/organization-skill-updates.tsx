import type { CapabilityCatalogItem } from "../types";

/** Shown instead of Update to someone who can't change the organization's Skills. */
export const ORGANIZATION_SKILL_UPDATE_NOTICE =
  "This skill belongs to the whole organization. Only an owner or admin of the organization can update it.";

/** The installed Skill behind this catalog item belongs to the whole organization. */
export function belongsToOrganization(item: Pick<CapabilityCatalogItem, "metadata">): boolean {
  const installed = item.metadata.installedSkill;
  return (
    typeof installed === "object" &&
    installed !== null &&
    (installed as { belongsToOrganization?: unknown }).belongsToOrganization === true
  );
}
