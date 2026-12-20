import {
  APP_SERVER_MAX_TOOLS,
  AppServerBundle,
  parseAppPackage,
  type AccessGrant,
  type AppPackageProblem,
  type AppServerManifest,
  type ParsedAppPackage,
  type ToolGatewayIdentity,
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
  appServerPackageDeployer,
  appServerPackageInventory,
  isAppServerAccountRoute,
  readAppServerBundle,
  requireAppServerPublishable,
  storeAppServerFiles,
  type AppServerDeps,
} from "../app-server/service";
import { readSiteToolAccountInventory, type SiteToolAccountInventory } from "../site-tool-routing";

/**
 * App server code in packages (docs/app-packages.md#server-code): the
 * package carries the version's code as an upload bundle; install and
 * upgrade publish it with the app's version after the same checks as an
 * ordinary publish (requireAppServerPublishable), with the caller's own
 * authority.
 */

/** The fields a server bundle has; a newer Opengeni's additions are ignored, like a package's other unknown fields. */
const SERVER_BUNDLE_FIELDS = [
  "main",
  "files",
  "egress",
  "secrets",
  "tools",
  "toolResults",
] as const;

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
  // What the schema checks file by file (the combined size): the manifest a
  // publish would build, so install and upgrade judge the same code alike.
  try {
    appServerManifestOf(bundle.data);
  } catch (error) {
    if (error instanceof AppServerError) return { ...parsed, serverInvalid: error.message };
    throw error;
  }
  return {
    ...parsed,
    package: { ...parsed.package, app: { ...parsed.package.app, server: bundle.data } },
    serverInvalid: null,
  };
}

const sameList = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((item, index) => item === right[index]);

/**
 * Server code's tools as a copy in another workspace can call them. A tool
 * named by an account route (`account-<hex>`) exists only in this
 * workspace. Its connector is the one behind that route here (the route's
 * own connection, never a same-named tool of another connector), and it is
 * declared beside the route, so the code's unchanged call routes to the
 * destination's shared account of that connector (`routeAppServerTool`
 * pairs an unknown route with the one connector declaring the same tool).
 * A route is returned in `unresolved`, and nothing is paired for it, when
 * its connection isn't visible here or the pairing would be ambiguous (the
 * code also declares the same tool name for another connector). Such a route
 * is dropped from the declared tools when the destination would otherwise
 * pair it with that other connector by name; else it stays, and the
 * destination's check reports it.
 */
export function portableServerTools(
  inventory: Pick<SiteToolAccountInventory, "accounts">,
  bundle: AppServerBundle,
): { bundle: AppServerBundle; unresolved: string[] } {
  const declared = appServerDeclaredTools({ tools: bundle.tools ?? [] });
  const connectorOf = (serverId: string) =>
    inventory.accounts.find((account) => account.serverId === serverId)?.canonicalServerId;
  const routes = declared.filter((tool) => isAppServerAccountRoute(tool.serverId));
  // Each tool name's connectors: those declared by name, and those behind its routes.
  const connectorsByName = new Map<string, Set<string>>();
  const connectorsOf = (toolName: string) => {
    let set = connectorsByName.get(toolName);
    if (!set) connectorsByName.set(toolName, (set = new Set()));
    return set;
  };
  for (const tool of declared)
    if (!isAppServerAccountRoute(tool.serverId)) connectorsOf(tool.toolName).add(tool.serverId);
  for (const tool of routes) {
    const connector = connectorOf(tool.serverId);
    if (connector) connectorsOf(tool.toolName).add(connector);
  }
  const tools = [...(bundle.tools ?? [])];
  const unresolved: ToolGatewayIdentity[] = [];
  for (const tool of routes) {
    const connector = connectorOf(tool.serverId);
    if (!connector || connectorsOf(tool.toolName).size !== 1) {
      unresolved.push(tool);
      continue;
    }
    const reference = `${connector}/${tool.toolName}`;
    if (tools.includes(reference)) continue;
    if (tools.length >= APP_SERVER_MAX_TOOLS) {
      unresolved.push(tool);
      continue;
    }
    tools.push(reference);
  }
  // A route left unresolved never stays beside a same-named connector
  // declaration, which the destination would route it to by name.
  const pairedByName = (toolName: string) =>
    appServerDeclaredTools({ tools }).some(
      (item) => item.toolName === toolName && !isAppServerAccountRoute(item.serverId),
    );
  const dropped = new Set(
    unresolved
      .filter((tool) => pairedByName(tool.toolName))
      .map((tool) => `${tool.serverId}/${tool.toolName}`),
  );
  const kept = tools.filter((reference) => !dropped.has(reference));
  return {
    bundle: sameList(kept, bundle.tools ?? []) ? bundle : { ...bundle, tools: kept },
    unresolved: unresolved.map((tool) => `${tool.serverId}/${tool.toolName}`),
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
  // Read as the code's runs read it (tests may substitute the inventory).
  const inventory = await (
    (deps as AppServerDeps).appServerToolInventory ?? readSiteToolAccountInventory
  )(deps, grant).catch(() => ({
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
        "The server code calls this tool on an account route only this workspace has, and its connector couldn't be determined (the route's connection isn't visible to you, or the code also names this tool for another connector), so the code can't call it elsewhere. Name the tool by its connector (serverId/toolName, as `ogtool show` lists it) in the bundle and in env.tools.call, publish, and export again",
    });
  return portable.bundle;
}

/**
 * Server code's account routes as a run here would route them, written into
 * the code. A route that isn't one of the deployer's accounts here (one from
 * the workspace the package was exported from) runs on the one connector
 * the code declares the same tool for (`routeAppServerTool`); that connector
 * replaces the route in the code and its declared tools, so the installed
 * code names what it runs on and exports again from here unchanged. A route
 * the deployer has keeps running as itself, and one whose tools don't all
 * pair with one connector stays as it is (the check reports it).
 */
export function localizeServerTools(
  inventory: Pick<SiteToolAccountInventory, "accounts" | "canonical">,
  bundle: AppServerBundle,
): AppServerBundle {
  const declared = appServerDeclaredTools({ tools: bundle.tools ?? [] });
  const own = new Set(inventory.accounts.map((account) => account.serverId));
  // Each foreign route's connector; null once its tools pair differently or not at all.
  const connectors = new Map<string, string | null>();
  for (const tool of declared) {
    if (!isAppServerAccountRoute(tool.serverId) || own.has(tool.serverId)) continue;
    const candidates = declared.filter(
      (item) => item.toolName === tool.toolName && inventory.canonical.has(item.serverId),
    );
    const connector = candidates.length === 1 ? candidates[0]!.serverId : null;
    const before = connectors.get(tool.serverId);
    connectors.set(tool.serverId, before === undefined || before === connector ? connector : null);
  }
  const rewrites = [...connectors].flatMap(([route, connector]) =>
    connector ? [[route, connector] as const] : [],
  );
  if (rewrites.length === 0) return bundle;
  // A route id is 64 hex digits, so its text stands for nothing else.
  const rewrite = (text: string) =>
    rewrites.reduce((result, [route, connector]) => result.split(route).join(connector), text);
  return {
    ...bundle,
    files: bundle.files.map((file) => ({ ...file, content: rewrite(file.content) })),
    tools: [...new Set((bundle.tools ?? []).map(rewrite))],
  };
}

/**
 * A package's server code as it would be installed here: its foreign account
 * routes written as the deployer's runs route them (`localizeServerTools`).
 * Code without account routes, or a caller the code can't run as (the check
 * then reports it), is returned as it is.
 */
export async function localizePackageServerCode(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  bundle: AppServerBundle,
): Promise<AppServerBundle> {
  if (
    !appServerDeclaredTools({ tools: bundle.tools ?? [] }).some((tool) =>
      isAppServerAccountRoute(tool.serverId),
    )
  )
    return bundle;
  const deployer = await appServerPackageDeployer(deps, grant);
  if (!deployer) return bundle;
  return localizeServerTools(await appServerPackageInventory(deps, deployer), bundle);
}

/** Why a package's server code can't run when installed by a caller without a person. */
export const APP_SERVER_NO_DEPLOYER_REASON =
  "Server code runs on the authority of the person who publishes it, and this request has none (a workspace API key, or an agent turn without a person), so the code couldn't run here. Install it as a workspace member, or from an agent acting for one";

/** Server code ready to publish: its manifest (null: the version has none) and files to store. */
export type PackageServerCode = {
  manifest: AppServerManifest | null;
  files: Array<{ sha256: string; bytes: Uint8Array }>;
};

/** Why a package's server code can't be published here, as a problem's reason. */
export const APP_SERVER_UNAVAILABLE_REASON =
  "App server code isn't available on this deployment (app_server_unavailable), so the app's page can't call its server code here";

/**
 * Check a package's server code (as `localizePackageServerCode` returns it)
 * as a publish would: the deployment runs server code, the bundle fits, the
 * caller is a live member its runs can act for, its tools exist here, and its
 * vault secrets and outside hosts are allowed for the caller. Returns the code to publish,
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
  // Every run needs its deployer to be a live member (`serverAuthority`), so
  // code installed without one would never run, whatever it calls.
  if (!(await appServerPackageDeployer(deps, grant)))
    return { ok: false, reason: APP_SERVER_NO_DEPLOYER_REASON };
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
