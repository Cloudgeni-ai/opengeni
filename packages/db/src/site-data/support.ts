import { type SQL, sql } from "drizzle-orm";
import type { SiteDataCaller, SiteDataChangeKind } from "./types";

// --- change events ---------------------------------------------------------

/** What one transaction changed, for the change outbox. Never record data. */
export type SiteDataChangeFact = {
  kind: SiteDataChangeKind;
  collections: string[];
  opCounts?: Record<string, number>;
  recordIds?: string[];
};

/** Stored JSON (jsonb keeps keys in one order), compared by value. */
export function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Who wrote, coarsely: never the principal itself. */
export function siteDataActorKind(
  caller: Pick<SiteDataCaller, "principal" | "actor" | "guest">,
): "user" | "guest" | "agent" | "schedule" | "service" | "other" {
  if (caller.guest === true || caller.principal.startsWith("guest:")) return "guest";
  if (caller.principal.startsWith("schedule:")) return "schedule";
  const prefix = caller.actor.split(":", 1)[0];
  // An app webhook (`webhook:<id>`) writes as a service.
  if (prefix === "webhook") return "service";
  return prefix === "user" || prefix === "agent" || prefix === "service" ? prefix : "other";
}

const SITE_DATA_NOW_MAX_OFFSET_MS = 100 * 366 * 86_400_000;

/**
 * Server-evaluated time in a filter value: `$now`, or `$now` plus or minus a
 * whole number of ms, s, m, h or d (`$now-5m`), clamped to a century. Returns the
 * offset in milliseconds, or null when the value is not a `$now` expression.
 */
export function siteDataNowOffsetMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^\$now(?:([+-])(\d{1,9})(ms|s|m|h|d))?$/u.exec(value);
  if (!match) return null;
  if (!match[1]) return 0;
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[3]!]!;
  // Beyond a century is not a lease; clamping keeps timestamps in range.
  const amount = Math.min(Number(match[2]) * unit, SITE_DATA_NOW_MAX_OFFSET_MS);
  return match[1] === "-" ? -amount : amount;
}

/** The database's transaction time shifted by `offsetMs`, as a timestamptz. */
export function nowPlus(offsetMs: number): SQL {
  return sql`(now() + ${offsetMs}::bigint * interval '1 millisecond')`;
}

/**
 * The same instant as an ISO 8601 string in UTC with milliseconds, as
 * JavaScript's toISOString writes it, so it compares with stored ISO strings.
 */
export function nowIsoPlus(offsetMs: number): SQL {
  return sql`to_char(${nowPlus(offsetMs)} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}
