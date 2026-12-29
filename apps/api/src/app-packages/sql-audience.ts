import type { AppPackage, AppPackageProblem, SiteDataAudience } from "@opengeni/contracts";

/**
 * What a package does to the app's SQL database's audience (docs/app-packages.md,
 * "Who data is for"). Install, the upgrade's dry run and its apply all follow
 * this one plan, so what is shown is what runs.
 *
 * The audience is a setting of the database row, never a reason to have a
 * database: a package that states one for an app without a database, or
 * with a database that is turned off, sets it on the row that exists (or
 * leaves nothing to set) and never turns the database on or creates it.
 * Only migrations and queries need the database on.
 *
 * - Narrowing to `members` hides rows from people who see them now, so an
 *   upgrade lists it as destructive. It needs no gateway: it only changes
 *   the row.
 * - Widening to `app` opens rows that may be the workspace's shared-account
 *   data. The store allows it only while every table is empty, which takes
 *   the gateway to check. An empty database widens as a plain change. When
 *   it holds rows, or can't be checked, an upgrade stops before anything is
 *   written (a conflict); going back to a saved state (`previous`) keeps the
 *   database members-only instead and says so, so going back still restores
 *   the rest of the app and opens nothing. A package that doesn't state an
 *   audience keeps the app's.
 */
export type SqlAudiencePlan = {
  /** The audience to set, or null to leave the row as it is. */
  set: SiteDataAudience | null;
  /** Whether the database row exists (an audience is set only on one that does). */
  exists: boolean;
  /**
   * The audience a database the package's migrations or queries create is
   * created with (in the same change that turns it on, like install), when
   * the app has none yet; null keeps the default.
   */
  create: SiteDataAudience | null;
  destructive: AppPackageProblem[];
  conflicts: AppPackageProblem[];
  problems: AppPackageProblem[];
};

/**
 * Going back to a saved state that didn't say who a target is for keeps the
 * choice made since (never undone silently, in either direction), and says so.
 */
export function audienceKeptOnRestore(what: string, audience: SiteDataAudience): string {
  return `Stays ${audience === "members" ? "for workspace members only" : "set for everyone the app reaches"}: the saved state didn't say who ${what} is for, so the choice made since is kept`;
}

/** Why members-only data isn't opened, for an upgrade (a conflict) or going back (kept). */
export function membersOnlyKept(what: string, held: string | null, restoring: boolean): string {
  const why = held
    ? `it holds ${held}, which may be data from the workspace's shared accounts`
    : "its data can't be checked on this deployment";
  return restoring
    ? `Stays for workspace members only: ${why}. Reset it to open it to everyone the app reaches`
    : `Opens ${what} to everyone the app reaches, which works only while it is empty, but ${why}`;
}

export function planSqlAudience(input: {
  /** The package's database audience (after legacy inference); undefined keeps the app's. */
  wanted: AppPackage["sql"]["audience"];
  /**
   * The app's database now: null when it has none. Its audience is
   * undefined while none was chosen (read as app).
   */
  current: { audience: SiteDataAudience | undefined; rows: number | null } | null;
  /** Whether the API can reach the app's database (the gateway is configured). */
  gateway: boolean;
  /** Going back to a saved state of the app (`previous`). */
  restoring: boolean;
}): SqlAudiencePlan {
  const plan: SqlAudiencePlan = {
    set: null,
    exists: input.current !== null,
    create: input.current === null ? (input.wanted ?? null) : null,
    destructive: [],
    conflicts: [],
    problems: [],
  };
  const wanted = input.wanted;
  const current = input.current;
  if (wanted === undefined && input.restoring && current?.audience !== undefined)
    plan.problems.push({
      part: "sql",
      reason: audienceKeptOnRestore("the app's database", current!.audience!),
    });
  if (wanted === undefined || current === null || wanted === current.audience) return plan;
  if (wanted === "members") {
    plan.set = wanted;
    plan.destructive.push({
      part: "sql",
      reason: "Limits the app's database to workspace members",
    });
    return plan;
  }
  // Stating app where none was chosen records it: nothing opens, but a shared
  // sync can no longer fill it, so it is a change like any other.
  if (current.audience !== "members" || (input.gateway && current.rows === 0)) {
    plan.set = wanted;
    return plan;
  }
  const held =
    input.gateway && current.rows !== null
      ? `${current.rows} ${current.rows === 1 ? "row" : "rows"}`
      : null;
  const reason = membersOnlyKept("the app's members-only database", held, input.restoring);
  (input.restoring ? plan.problems : plan.conflicts).push({ part: "sql", reason });
  return plan;
}
