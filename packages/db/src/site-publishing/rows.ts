import type { SiteLimitProfileKindValue } from "./errors";

/**
 * Published Sites storage (migration 0782). Every read and write runs in the
 * Site's workspace RLS context, except the hostname lane: a label lookup that
 * names exactly one row of `site_hostnames` (and of `site_hostname_holds`)
 * through the `opengeni.site_hostname_label` setting (the api_keys hash
 * pattern; a row-level policy, not a SECURITY DEFINER function). The API
 * decides who may do what; these functions enforce shapes, uniqueness, the
 * release hold, platform holds, single use and the spend reservations.
 *
 * Everything that claims, releases or publishes one hostname runs under a
 * transaction advisory lock on that label, so edge writes for a hostname
 * happen in generation order.
 */

export type SitePublishingScope = { accountId: string; workspaceId: string };

/**
 * A hold on a label. `platform`: a taken-down label no workspace may claim
 * until the operator lifts it. `release`: the label of a deleted Site or
 * workspace, kept for that workspace until `expiresAt` (written by the
 * database when the hostname row is deleted).
 */
export type SiteHostnameHoldRecord = {
  label: string;
  siteId: string;
  workspaceId: string;
  reason: string;
  heldBy: string;
  kind: "platform" | "release";
  expiresAt: Date | null;
  createdAt: Date;
};

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export const LABEL = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u;

export function isSitePublishingUuid(value: string): boolean {
  return UUID.test(value);
}

export function date(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

export function nullableDate(value: unknown): Date | null {
  return value === null || value === undefined ? null : date(value);
}

export function jsonValue<T>(value: unknown): T {
  return (typeof value === "string" ? JSON.parse(value) : value) as T;
}

// --- limit profiles --------------------------------------------------------------

/** Keep the on-disk spelling readable by the previous release during rollout. */
export function storedSiteLimitKind(kind: SiteLimitProfileKindValue | null) {
  return kind === "standard" ? "free" : kind;
}

// --- platform moderation (global read) ------------------------------------------------

export const READ_ONLY = { accessMode: "read only" } as const;
