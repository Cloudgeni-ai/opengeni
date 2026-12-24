import {
  type SiteDbMeter,
  type SiteLimitProfileKind,
  type SiteSqlErrorCode,
  type SiteSqlQueryAudience,
  type SiteSqlValue,
  compileSiteSql,
  isSiteSqlPrincipalParam,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  SiteDataError,
  type SiteSqlDatabase,
  type SiteSqlScope,
  SiteSqlStoreError,
  getSiteSqlDatabase,
  getVerifiedSubjectEmail,
} from "@opengeni/db";
import { requireAppDataReader } from "../app-data-audience";
import {
  type SiteDataAccess,
  type SiteDataSurface,
  isPublishedViewer,
  resolveSiteDataAccess,
} from "../site-data/service";
import { SITE_DB_OPERATION_METRIC, SITE_TIMING_BUCKETS } from "../site-live/metrics";
import { siteToolDataTarget, toolDataReaderOf } from "../site-tool-data";
import {
  SiteDbCallError,
  type SiteDbFetch,
  type SiteSqlGatewayConfig,
  siteSqlGatewayConfig,
  siteSqlOffered,
} from "./gateway";

/**
 * Site SQL: optional per-Site Cloudflare storage. One SQLite Durable Object
 * per Site holds the rows; Postgres holds whether the owner turned it on, the
 * ordered migrations and the named queries (so the database can always be
 * rebuilt), usage counters and call windows. Every surface (Site pages through
 * the workspace API or site-runtime, the console and first-party agent tools)
 * goes through here: it resolves the caller with Site Data's rules (a Site
 * frame is always a viewer; managers manage), checks audiences, binds the
 * viewer's principal into `:viewer` parameters, applies limits, meters usage
 * in `usage_only` mode, and only then calls the gateway, which re-checks every
 * statement in the Durable Object.
 */

export type SiteSqlDeps = Pick<ApiRouteDeps, "db" | "settings"> &
  Partial<Pick<ApiRouteDeps, "observability">>;

/** The gateway config with the round-trip histogram (docs/application-observability.md, "Sites"). */
export function measuredGateway(deps: SiteSqlDeps): SiteSqlGatewayConfig | null {
  const gateway = siteSqlGatewayConfig(deps.settings);
  const observability = deps.observability;
  if (!gateway || !observability) return gateway;
  return {
    ...gateway,
    observe: (operation, outcome, seconds) =>
      observability.observeHistogram({
        ...SITE_DB_OPERATION_METRIC,
        labels: { operation, outcome },
        value: seconds,
        buckets: SITE_TIMING_BUCKETS,
      }),
  };
}

/** Who is calling: whatever Site Data accepts (an access grant, or a published Site viewer). */
export type SiteSqlAuthority = Parameters<typeof resolveSiteDataAccess>[1];

export class SiteSqlError extends Error {
  constructor(
    readonly code: SiteSqlErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "SiteSqlError";
  }
}

/** The transport to the gateway; tests replace `fetch`. */
export const siteSqlTransport: { fetch: SiteDbFetch } = {
  fetch: (input, init) => fetch(input, init),
};

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

const DB_CODES: Record<string, SiteSqlErrorCode> = {
  validation: "validation",
  sql_error: "sql_error",
  quota_exceeded: "quota_exceeded",
  conflict: "conflict",
  too_large: "validation",
};

/** Typed errors from every layer as SiteSqlError. */
export function toSiteSqlError(error: unknown): unknown {
  if (error instanceof SiteSqlError) return error;
  if (error instanceof SiteDataError)
    return new SiteSqlError(
      error.code === "quota_exceeded" ? "quota_exceeded" : error.code,
      error.message,
      error.details,
    );
  if (error instanceof SiteSqlStoreError)
    return new SiteSqlError(error.code, error.message, error.details);
  if (error instanceof SiteDbCallError) {
    if (error.code === "replayed")
      return new SiteSqlError("unavailable", "The app database saw this request already", {
        retryable: true,
      });
    const code = DB_CODES[error.code] ?? "unavailable";
    return new SiteSqlError(code, error.message, {
      ...(code === "unavailable" ? { retryable: !error.outcomeUnknown } : {}),
      ...(error.outcomeUnknown ? { outcomeUnknown: true } : {}),
    });
  }
  return error;
}

export async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw toSiteSqlError(error);
  }
}

/** The limit profile kinds of published Sites (docs/published-sites.md). */
export type SiteSqlProfileKind = SiteLimitProfileKind;

// ---------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------

export type Resolved = {
  access: SiteDataAccess;
  scope: SiteSqlScope;
  /** The gateway, when its origin and secret are configured (reaching existing databases). */
  gateway: SiteSqlGatewayConfig | null;
  /** Whether this deployment offers Site SQL (the flag and the gateway). */
  offered: boolean;
  guest: boolean;
};

export async function resolve(
  deps: SiteSqlDeps,
  authority: SiteSqlAuthority,
  siteId: string,
  surface: SiteDataSurface,
): Promise<Resolved> {
  const access = await resolveSiteDataAccess(deps, authority, siteId, surface);
  return {
    access,
    scope: {
      accountId: access.caller.accountId,
      workspaceId: access.caller.workspaceId,
      siteId,
    },
    gateway: measuredGateway(deps),
    offered: siteSqlOffered(deps.settings),
    guest: (access.caller as { guest?: boolean }).guest === true,
  };
}

function unavailable(): SiteSqlError {
  return new SiteSqlError("unavailable", "App SQL is not available on this deployment");
}

/**
 * The gateway for an operation. `offered` (turning on, migrating, rebuilding,
 * importing and running SQL) needs Site SQL offered; `configured` (export,
 * inspect, dropping the data) only needs the gateway, so data can always
 * leave even after the flag is turned off.
 */
/**
 * Stored shared-account tool data is read only by members who may use it
 * (site-tool-data.ts), and a members-only database only by live members
 * (app-data-audience.ts): the whole database, since SQL can join any table.
 */
export async function requireSqlReader(deps: SiteSqlDeps, resolved: Resolved): Promise<void> {
  const database = await getSiteSqlDatabase(deps.db, resolved.scope);
  await requireAppDataReader(deps, {
    scope: { accountId: resolved.scope.accountId, workspaceId: resolved.scope.workspaceId },
    siteId: resolved.scope.siteId,
    target: siteToolDataTarget("sql"),
    audience: database?.audience ?? "app",
    name: "This app's database",
    reader: resolved.guest ? { subjectId: null } : toolDataReaderOf(resolved.access),
  });
}

export const SHARED_DATA_NEEDS_MEMBERS =
  "This app's database isn't for workspace members only, so data from the workspace's shared accounts can't be stored in it. Set its audience to members with app_data_set_audience, then try again.";

/** Shared-account data goes only into a members-only database. */
export function requireMembersDatabase(database: SiteSqlDatabase): void {
  if (database.audience !== "members")
    throw new SiteSqlError("forbidden", SHARED_DATA_NEEDS_MEMBERS, {
      reason: "audience_too_broad",
    });
}

export function requireGateway(
  resolved: Resolved,
  need: "offered" | "configured" = "offered",
): SiteSqlGatewayConfig {
  if (!resolved.gateway || (need === "offered" && !resolved.offered)) throw unavailable();
  return resolved.gateway;
}

/** The Site's database row; `enabled` requires the owner to have turned it on. */
export async function requireDatabase(
  deps: SiteSqlDeps,
  resolved: Resolved,
  options: { enabled: boolean },
): Promise<SiteSqlDatabase> {
  const database = await getSiteSqlDatabase(deps.db, resolved.scope);
  if (!database || (options.enabled && !database.enabled))
    throw new SiteSqlError(
      "disabled",
      database
        ? "App SQL is turned off for this app"
        : "App SQL is not turned on for this app; turn it on first",
    );
  return database;
}

/** What the Durable Object calls of one operation did together. */
export type Usage = SiteDbMeter & { calls: number };

/**
 * Why a caller may not run a named query of this audience, or null. Managers
 * (outside a Site frame) run every query; `managers` admits nobody else;
 * `signed_in` needs a person (not a guest, and not a service key, agent or
 * schedule acting on its own); `everyone` admits all.
 */
export function siteSqlAudienceRefusal(
  audience: SiteSqlQueryAudience,
  caller: { manager: boolean; guest: boolean; person: boolean },
): SiteSqlError | null {
  if (caller.manager) return null;
  if (audience === "managers")
    return new SiteSqlError("forbidden", "Only the app's managers can run this query");
  if (audience === "signed_in" && (caller.guest || !caller.person))
    return new SiteSqlError("forbidden", "Sign in to use this", { reason: "sign_in_required" });
  return null;
}

export function compileOrThrow(sql: string, profile: "named" | "agent" | "script") {
  const compiled = compileSiteSql(sql, profile);
  if (!compiled.ok)
    throw new SiteSqlError("validation", compiled.message, { problem: compiled.problem });
  return compiled;
}

// ---------------------------------------------------------------------------
// Running SQL
// ---------------------------------------------------------------------------

/**
 * How the viewer reaches the Site and their verified email, for
 * `:viewer_access` and `:viewer_email`; nulls for callers with no person.
 */
export type SiteSqlViewerIdentity = {
  access: "member" | "invited" | "user" | "guest" | null;
  email: string | null;
};

/**
 * The viewer's identity for a statement that names `params`. A published
 * Site's viewer carries it from their verified site session; anyone else
 * reaching the Site through the workspace (a member's console frame, their
 * agent, the Data view) is a workspace member, whose verified email is
 * read only when the statement asks for `:viewer_email`.
 */
export async function siteSqlViewerIdentity(
  deps: SiteSqlDeps,
  authority: SiteSqlAuthority,
  resolved: Resolved,
  params: readonly string[],
): Promise<SiteSqlViewerIdentity> {
  if (isPublishedViewer(authority))
    return {
      access: authority.access ?? (resolved.guest ? "guest" : null),
      email: resolved.guest ? null : (authority.email ?? null),
    };
  const subjectId = resolved.guest ? null : resolved.access.subjectId;
  if (!subjectId) return { access: null, email: null };
  const email = params.includes("viewer_email")
    ? await getVerifiedSubjectEmail(deps.db, subjectId).catch(() => null)
    : null;
  return { access: "member", email };
}

/** The values Opengeni binds for `:viewer`, `:viewer_kind`, `:viewer_signed_in`, `:viewer_access` and `:viewer_email`. */
export function siteSqlPrincipalParams(
  access: Pick<SiteDataAccess, "caller" | "subjectId">,
  guest: boolean,
  identity: SiteSqlViewerIdentity = { access: guest ? "guest" : null, email: null },
): Record<string, SiteSqlValue> {
  const principal = access.caller.principal;
  const kind = principal.includes(":") ? principal.slice(0, principal.indexOf(":")) : principal;
  return {
    viewer: principal,
    viewer_kind: kind,
    viewer_signed_in: !guest && access.subjectId !== null ? 1 : 0,
    viewer_access: identity.access,
    viewer_email: guest ? null : identity.email,
  };
}

/** Check caller parameters against a statement's names and add the principal ones. */
export function bindParams(
  names: readonly string[],
  given: Readonly<Record<string, SiteSqlValue>>,
  principal: Record<string, SiteSqlValue>,
  options: { requireAll: boolean },
): Record<string, SiteSqlValue> {
  const known = new Set(names);
  for (const key of Object.keys(given)) {
    if (isSiteSqlPrincipalParam(key))
      throw new SiteSqlError(
        "validation",
        `:${key} is set by the app host from the signed-in viewer; do not send it`,
        { param: key },
      );
    if (!known.has(key))
      throw new SiteSqlError("validation", `This query has no parameter :${key}`, { param: key });
  }
  const bound: Record<string, SiteSqlValue> = {};
  for (const name of names) {
    if (isSiteSqlPrincipalParam(name)) {
      if (!Object.hasOwn(principal, name))
        throw new SiteSqlError("validation", `:${name} is reserved for the app host`, {
          param: name,
        });
      bound[name] = principal[name]!;
    } else if (Object.hasOwn(given, name)) bound[name] = given[name]!;
    else if (options.requireAll)
      throw new SiteSqlError("validation", `Missing parameter :${name}`, { param: name });
    else bound[name] = null;
  }
  return bound;
}
