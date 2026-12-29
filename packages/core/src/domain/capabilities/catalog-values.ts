import type { CapabilityCatalogItem } from "@opengeni/contracts";

/**
 * The connection an installation was enabled with, when the enable-time
 * connectionRef fully resolved to one (config.connectionRef is set only by
 * the enable path — see enableCapability). Headers-enabled and credential-
 * free installations never set it, so this returns null for them.
 */
export function installationConnectionRef(
  config: Record<string, unknown>,
): CapabilityCatalogItem["connectionRef"] {
  const ref = config.connectionRef;
  if (!ref || typeof ref !== "object") {
    return null;
  }
  const { authoritySource, connectionId, providerDomain, kind, subjectScope, accountSelection } =
    ref as Record<string, unknown>;
  if (typeof providerDomain !== "string" || typeof kind !== "string") {
    return null;
  }
  if (authoritySource === "host") {
    // The internal installation/runtime ref retains the exact host binding.
    // Public capability catalogs use the existing null representation for an
    // enabled capability without a native Opengeni connection, so indefinitely
    // open old browser bundles cannot treat a host UUID as native OAuth state.
    return null;
  }
  if (accountSelection === "all_eligible" && connectionId === undefined) {
    return {
      providerDomain,
      kind,
      accountSelection,
      ...(subjectScope === "subject" ? { subjectScope } : {}),
    };
  }
  if (subjectScope === "subject") {
    // Never project a native personal connection UUID through workspace-visible
    // capability configuration, including legacy rows that still contain one.
    return {
      providerDomain,
      kind,
      subjectScope: "subject",
    };
  }
  if (typeof connectionId !== "string") {
    return null;
  }
  return { connectionId, providerDomain, kind };
}

export function uniqueTags(tags: string[]): string[] {
  return [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))];
}

export function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "capability"
  );
}

export function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36).padStart(7, "0").slice(0, 7);
}

export function storedConnectionRef(config: Record<string, unknown>): boolean {
  const ref = config.connectionRef;
  return (
    !!ref &&
    typeof ref === "object" &&
    !Array.isArray(ref) &&
    typeof (ref as { providerDomain?: unknown }).providerDomain === "string"
  );
}
