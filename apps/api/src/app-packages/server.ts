import {
  APP_SERVER_MAX_TOOLS,
  AppServerBundle,
  parseAppPackage,
  type AccessGrant,
  type AppPackageProblem,
  type AppServerManifest,
  type ParsedAppPackage,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { getAppServerManifest, WorkspaceArtifactOperationError } from "@opengeni/db";
import { errorMessage } from "@opengeni/contracts/values";
import {
  AppServerChecksUnavailableError,
  AppServerError,
  appServerAvailable,
  appServerDeclaredTools,
  appServerManifestOf,
  isAppServerAccountRoute,
  readAppServerBundle,
  requireAppServerPublishable,
  storeAppServerFiles,
} from "../app-server/service";
import {
  connectorToolIdentity,
  readSiteToolAccountInventory,
  type SiteToolAccountInventory,
} from "../site-tool-routing";

/**
 * App server code in packages (docs/app-packages.md#server-code): the
 * package carries the version's code as an upload bundle; install and
 * upgrade publish it with the app's version after the same checks as an
 * ordinary publish (requireAppServerPublishable), with the caller's own
 * authority.
 */

/** The fields a server bundle has; a newer Opengeni's additions are ignored, like a package's other unknown fields. */
const SERVER_BUNDLE_FIELDS = ["main", "files", "egress", "secrets", "tools", "toolResults"] as const;

/**
 * Read a package as `parseAppPackage` does, plus its server code, which the
 * API checks here rather than in the shared lenient parser (the browser runs
 * that one and needn't carry the server schemas). `serverInvalid` says why
 * a bundle that is there isn't valid; the package then has no `app.server`,
 * and the caller decides: an install leaves the code out, an upgrade stops.
 */
export function parseAppPackageWithServer(
  raw: unknown,
): ParsedAppPackage & { serverInvalid: string | null } {
  const parsed = parseAppPackage(raw);
  // parseAppPackage has already checked the package and its app are objects.
  const value = (raw as { app: Record<string, unknown> }).app.server;
  if (value === undefined || value === null) return { ...parsed, serverInvalid: null };
  const fields =
    typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          SERVER_BUNDLE_FIELDS.filter((field) => field in value).map((field) => [
            field,
            (value as Record<string, unknown>)[field],
          ]),
        )
      : value;
  const bundle = AppServerBundle.safeParse(fields);
  if (!bundle.success)
    return {
      ...parsed,
      serverInvalid: bundle.error.issues
        .slice(0, 2)
        .map((entry) => `${entry.path.join(".") || "value"}: ${entry.message}`)
        .join("; "),
    };
  return {
    ...parsed,
    package: { ...parsed.package, app: { ...parsed.package.app, server: bundle.data } },
    serverInvalid: null,
  };
}

/**
 * Server code's tools as a copy in another workspace can call them. A tool
 * named by an account route (`account-<hex>`) exists only in this
 * workspace; its connector-level identity is declared beside it, so the
 * code's unchanged call routes to the destination's shared account of the
 * same connector (`routeAppServerTool`). A route whose connector isn't known
 * here is returned in `unresolved`.
 */
export function portableServerTools(
  inventory: Pick<SiteToolAccountInventory, "canonical" | "plain" | "accounts">,
  bundle: AppServerBundle,
): { bundle: AppServerBundle; unresolved: string[] } {
  const declared = appServerDeclaredTools({ tools: bundle.tools ?? [] });
  const tools = [...(bundle.tools ?? [])];
  const unresolved: string[] = [];
  for (const tool of declared) {
    if (!isAppServerAccountRoute(tool.serverId)) continue;
    // Already paired with a connector's tool of the same name: that routes it.
    if (
      declared.some(
        (item) => item.toolName === tool.toolName && !isAppServerAccountRoute(item.serverId),
      )
    )
      continue;
    const portable = connectorToolIdentity(inventory, declared, tool);
    if (isAppServerAccountRoute(portable.serverId) || tools.length >= APP_SERVER_MAX_TOOLS) {
      unresolved.push(`${tool.serverId}/${tool.toolName}`);
      continue;
    }
    const reference = `${portable.serverId}/${portable.toolName}`;
    if (!tools.includes(reference)) tools.push(reference);
  }
  return {
    bundle: tools.length > 0 ? { ...bundle, tools } : bundle,
    unresolved,
  };
}

/**
 * A version's server code for its package: the bundle with portable tool
 * names (`portableServerTools`), or undefined when it has none. Code that
 * can't be read, whatever the reason, is left out and reported in
 * `notExported`; the rest of the app still exports.
 */
export async function exportPackageServerCode(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  appId: string,
  versionId: string,
  notExported: AppPackageProblem[],
): Promise<AppServerBundle | undefined> {
  const manifest = await getAppServerManifest(deps.db, grant.workspaceId, appId, versionId);
  if (!manifest) return undefined;
  let bundle: AppServerBundle;
  try {
    if (!deps.objectStorage) throw new Error("Object storage is not configured");
    bundle = await readAppServerBundle(deps.objectStorage, grant.workspaceId, manifest);
  } catch (error) {
    if (!(error instanceof AppServerError))
      console.warn("[app-packages] reading server code failed", { error: errorMessage(error) });
    // Without it an upgrade keeps the target's code; an install has none.
    notExported.push({
      part: "version",
      name: "server",
      reason:
        error instanceof AppServerError
          ? error.message
          : "The app's server code couldn't be read right now. Export again shortly to include it",
    });
    return undefined;
  }
  if (!appServerDeclaredTools(manifest).some((tool) => isAppServerAccountRoute(tool.serverId)))
    return bundle;
  const inventory = await readSiteToolAccountInventory(deps, grant).catch(() => ({
    canonical: new Map(),
    plain: new Set<string>(),
    accounts: [],
  }));
  const portable = portableServerTools(inventory, bundle);
  for (const tool of portable.unresolved)
    notExported.push({
      part: "tools",
      name: tool,
      reason:
        "The server code calls this tool on an account route only this workspace has, and its connector couldn't be found, so the code can't call it elsewhere. Name the tool by its connector (serverId/toolName, as `ogtool show` lists it) in the bundle and in env.tools.call, publish, and export again",
    });
  return portable.bundle;
}

/** Server code ready to publish: its manifest (null: the version has none) and files to store. */
export type PackageServerCode = {
  manifest: AppServerManifest | null;
  files: Array<{ sha256: string; bytes: Uint8Array }>;
};

/** Why a package's server code can't be published here, as a problem's reason. */
export const APP_SERVER_UNAVAILABLE_REASON =
  "App server code isn't available on this deployment (app_server_unavailable), so the app's page can't call its server code here";

/**
 * Check a package's server code as a publish would: the deployment runs
 * server code, the bundle fits, its tools exist here, and its vault secrets
 * and outside hosts are allowed for the caller. Returns the code to publish,
 * or the reason it can't be. Nothing is stored. A check that couldn't run
 * (the vault didn't answer) throws, so the caller fails and can retry
 * instead of leaving the code out. Tools named by an account route must
 * route here (an ordinary publish lets a route the publisher can't see go
 * ahead; a package's may come from another workspace).
 */
export async function checkPackageServerCode(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  bundle: AppServerBundle,
): Promise<{ ok: true; code: PackageServerCode } | { ok: false; reason: string }> {
  let parsed: ReturnType<typeof appServerManifestOf>;
  try {
    parsed = appServerManifestOf(bundle);
  } catch (error) {
    if (error instanceof AppServerError) return { ok: false, reason: error.message };
    throw error;
  }
  if (!parsed) return { ok: true, code: { manifest: null, files: [] } };
  if (!appServerAvailable(deps.settings))
    return { ok: false, reason: APP_SERVER_UNAVAILABLE_REASON };
  try {
    await requireAppServerPublishable(
      deps,
      grant,
      parsed.manifest,
      Object.fromEntries(bundle.files.map((file) => [file.path, file.content])),
      { accountRoutes: "require" },
    );
  } catch (error) {
    if (error instanceof AppServerChecksUnavailableError) throw error;
    if (error instanceof WorkspaceArtifactOperationError)
      return { ok: false, reason: error.message };
    throw error;
  }
  return { ok: true, code: parsed };
}

/** Store checked server code's files (content-addressed); returns the manifest to publish. */
export async function storePackageServerCode(
  deps: ApiRouteDeps,
  workspaceId: string,
  code: PackageServerCode,
): Promise<AppServerManifest | null> {
  if (code.manifest && code.files.length > 0) {
    if (!deps.objectStorage) throw new Error("Object storage is not configured");
    await storeAppServerFiles(deps.objectStorage, workspaceId, code.files);
  }
  return code.manifest;
}

/**
 * The identity of a package's server code, compared with a version's; an
 * invalid bundle has one of its own, so it counts as a change (and its check
 * then reports why).
 */
export function packageServerCodeIdentity(bundle: AppServerBundle): string | null {
  try {
    return serverCodeIdentity(appServerManifestOf(bundle)?.manifest ?? null);
  } catch (error) {
    if (error instanceof AppServerError) return "invalid";
    throw error;
  }
}

/** What identifies a version's code for comparing: its digest and what tool calls return. */
export function serverCodeIdentity(manifest: AppServerManifest | null): string | null {
  return manifest ? `${manifest.digest}:${manifest.toolResults ?? "raw"}` : null;
}
