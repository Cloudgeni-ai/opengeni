import type { AccessGrant, AppServerManifest } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  hasIntegrationAdminPermission,
  hasPermission,
  resolveServiceConnectionHeaders,
  siteViewerForGrant,
} from "@opengeni/core";
import { type AppServerDeployment, SiteDataError } from "@opengeni/db";
import type { AppSyncToolCaller } from "../app-sync/context";
import { vaultProviderRegistryFor } from "../routes/vault-providers";
import { type SiteDataAccess, resolveSiteDataAccess } from "../site-data/service";
import type { SiteToolAccountInventory } from "../site-tool-routing";

/**
 * App server code (docs/app-server-code.md). An app version may carry a
 * small server program. It runs in its own Cloudflare Dynamic Worker
 * isolate that the Sites gateway loads, as the app and never as the viewer:
 *
 * - Authority: the app's own principal `server:<appId>`, owned by the
 *   workspace. Each version's code (by digest) is granted to it once, by the
 *   person who made the version current while they manage the app (and, for
 *   vault secrets or tools with outside hosts, are a workspace admin who may
 *   use secrets); after that its runs depend on no one person. The code
 *   reaches only
 *   - tools its server manifest declares, on the workspace's shared
 *     connections (or servers configured for the whole workspace without
 *     accounts), never anyone's personal connection;
 *   - the app's shared data, as that principal (shared-account data only
 *     into members-only collections);
 *   - HTTPS to the hosts the version lists, with vault secrets the version
 *     lists filled into headers under the workspace's own vault reach.
 * - The viewer's identity is passed to the code as data; their credentials
 *   never are, and no call made by the code uses them.
 * - Every run is recorded for the app's managers (status, logs, errors).
 *   A run is a row from its start: the rate limits count started runs, and
 *   each call back to Opengeni is counted on the live run, so the per-run
 *   limits hold whatever the code does inside its isolate.
 */

export type AppServerDeps = ApiRouteDeps & {
  /** Test seams; production passes none. */
  appServerGatewayFetch?: (url: string, init: RequestInit) => Promise<Response>;
  appServerOutboundFetch?: (url: string, init: RequestInit) => Promise<Response>;
  appServerToolCaller?: AppSyncToolCaller;
  appServerToolInventory?: (
    deps: ApiRouteDeps,
    grant: AccessGrant,
  ) => Promise<SiteToolAccountInventory>;
  appServerDeployerGrant?: (deployment: AppServerDeployment) => Promise<AccessGrant | null>;
};

export type AppServerErrorCode =
  | "validation"
  | "not_found"
  | "forbidden"
  | "rate_limited"
  | "unavailable"
  | "conflict"
  /** The tool itself reported an error. */
  | "tool_failed";

export class AppServerError extends Error {
  constructor(
    readonly code: AppServerErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "AppServerError";
  }
}

export const invalid = (message: string, details?: Record<string, unknown>) =>
  new AppServerError("validation", message, details);

export const forbidden = (message: string, details?: Record<string, unknown>) =>
  new AppServerError("forbidden", message, details);

/** Server code writes and its change events count as one automated hop, like a webhook's. */
export const APP_SERVER_CHAIN_DEPTH = 1;

/** Code that calls tools and may also reach outside hosts can send tool data out of the workspace. */
export function sendsToolDataOut(manifest: AppServerManifest): boolean {
  return (manifest.tools?.length ?? 0) > 0 && manifest.egress.length > 0;
}

/** Whether a grant may bind workspace vault secrets (an integration admin with secrets:use). */
export function mayUseWorkspaceSecrets(grant: AccessGrant): boolean {
  return (
    hasIntegrationAdminPermission(grant) &&
    hasPermission(grant.permissions, "secrets:use", grant.permissionMode)
  );
}

export async function resolveSecretHeaders(
  deps: ApiRouteDeps,
  scope: { accountId: string; workspaceId: string },
  headers: Record<string, string>,
  destinationUrl: string,
  app?: { siteId: string; versionId: string },
): Promise<Record<string, string>> {
  return await resolveServiceConnectionHeaders(
    {
      db: deps.db,
      settings: deps.settings,
      providers: (vaultWorkspaceId) =>
        vaultProviderRegistryFor(deps, { workspaceId: vaultWorkspaceId, subjectId: null }),
    },
    {
      // The workspace's own reach (a shared service connection's), never a person's.
      connection: {
        id: null,
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        providerDomain: new URL(destinationUrl).hostname,
      },
      headers,
      serverId: "app_server",
      // The vault's use record names the app and version that sent the secret.
      toolName: app ? `app_server:${app.siteId}:${app.versionId}` : "app_server_publish_check",
      destinationUrl,
    },
  );
}

const NOT_PERMITTED =
  "This app's server code uses the workspace's connections, so only members of its workspace who may use them can run it.";

export function notPermitted(message = NOT_PERMITTED, details: Record<string, unknown> = {}) {
  return forbidden(message, { ...details, reason: "not_permitted" });
}

/** `user:<subject>` -> subject; a guest or no viewer -> null. */
export function viewerSubjectOf(viewerId: string | null | undefined): string | null {
  return viewerId?.startsWith("user:") ? viewerId.slice("user:".length) || null : null;
}

export type ServerAuthority = {
  grant: AccessGrant;
  access: SiteDataAccess;
  /** Declared server id -> connector, as granted (`AppServerGrant.toolConnectors`). */
  toolConnectors: Readonly<Record<string, string>>;
};

export function issueText(
  issues: ReadonlyArray<{ path: readonly PropertyKey[]; message: string }>,
) {
  return issues
    .slice(0, 3)
    .map((issue) => `${issue.path.map(String).join(".") || "input"}: ${issue.message}`)
    .join("; ");
}

/**
 * The person a grant acts for, as app data resolves it: its own subject, or
 * for an agent the person behind its live turn. Null for a turn without a
 * person (a schedule, a key).
 */
export async function appServerActingSubject(
  deps: Pick<ApiRouteDeps, "db">,
  grant: AccessGrant,
): Promise<string | null> {
  return await siteViewerForGrant(deps.db, grant).then(
    (viewer) => viewer.subjectId,
    () => null,
  );
}

// --- status and runs (managers) ------------------------------------------------

export async function managerScope(deps: AppServerDeps, grant: AccessGrant, siteId: string) {
  let access: SiteDataAccess;
  try {
    access = await resolveSiteDataAccess(deps, grant, siteId, { management: true });
  } catch (error) {
    if (error instanceof SiteDataError)
      throw new AppServerError(
        error.code === "not_found" ? "not_found" : "forbidden",
        error.code === "not_found"
          ? error.message
          : "Only the app's managers can see its server code",
      );
    throw error;
  }
  return { access, scope: { accountId: grant.accountId, workspaceId: grant.workspaceId } };
}
