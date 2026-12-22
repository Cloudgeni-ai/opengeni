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
  appServerAccountRouteBindings,
  appServerBoundConnector,
  appServerDeclaredTools,
  appServerPackageDeployer,
  appServerPackageInventory,
  isAppServerAccountRoute,
} from "../app-server/tool-routes";
import { AppServerError, type AppServerDeps } from "../app-server/context";
import {
  appServerAvailable,
  appServerManifestOf,
  readAppServerBundle,
  requireAppServerPublishable,
  storeAppServerFiles,
} from "../app-server/publish";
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
  // Only an absent field is an older package without code; `{ files: [] }`
  // removes the code, and anything else must be a valid bundle.
  if (value === undefined) return { ...parsed, serverInvalid: null };
  const fields =
    value !== null && typeof value === "object" && !Array.isArray(value)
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
 * The connector behind a route of the workspace the code was installed
 * from is the one its version's `accountRoutes` names, so a copy exports
 * again as it came. A route is returned in `unresolved`, and nothing is paired for it, when
 * its connection isn't visible here or the pairing would be ambiguous (the
 * code also declares the same tool name for another connector). Such a route
 * is dropped from the declared tools when the destination would otherwise
 * pair it with that other connector by name; else it stays, and the
 * destination's check reports it.
 */
export function portableServerTools(
  inventory: Pick<SiteToolAccountInventory, "accounts">,
  bundle: AppServerBundle,
  /** The version's `accountRoutes`: routes of the workspace it was installed from. */
  accountRoutes?: Readonly<Record<string, string>>,
): { bundle: AppServerBundle; unresolved: string[] } {
  const declared = appServerDeclaredTools({ tools: bundle.tools ?? [] });
  const connectorOf = (serverId: string) =>
    inventory.accounts.find((account) => account.serverId === serverId)?.canonicalServerId ??
    appServerBoundConnector(accountRoutes, serverId);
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
  const portable = portableServerTools(inventory, bundle, manifest.accountRoutes);
  for (const tool of portable.unresolved)
    notExported.push({
      part: "tools",
      name: tool,
      reason:
        "The server code calls this tool on an account route only this workspace has, and its connector couldn't be determined (the route's connection isn't visible to you, or the code also names this tool for another connector), so the code can't call it elsewhere. Name the tool by its connector (serverId/toolName, as `ogtool show` lists it) in the bundle and in env.tools.call, publish, and export again",
    });
  return portable.bundle;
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
 * Check a package's server code as a publish would: the deployment runs server code, the bundle fits, the
 * caller is a live member its runs can act for, its tools exist here, and its
 * vault secrets and outside hosts are allowed for the caller. Returns the code to publish,
 * or the reason it can't be. Nothing is stored. A check that couldn't run
 * (the vault didn't answer) throws, so the caller fails and can retry
 * instead of leaving the code out. Tools named by an account route must
 * route here (an ordinary publish lets a route the publisher can't see go
 * ahead; a package's may come from another workspace). The code and its
 * declared tools are kept exactly as the package has them; a route of the
 * workspace the package was made in is bound to the connector a run here
 * pairs it with, in the manifest's `accountRoutes` (checked with it). A
 * route whose tools pair with different connectors can't be bound, so the
 * code is refused rather than installed with each tool paired on its own
 * (a later export couldn't name its connector). `savedAccountRoutes` are
 * the bindings of a version of this app the code is restored from (going
 * back): they keep each route on the connector that version ran it on,
 * and only routes they don't bind are derived. A package never supplies
 * them.
 */
export async function checkPackageServerCode(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  bundle: AppServerBundle,
  savedAccountRoutes?: Readonly<Record<string, string>> | null,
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
  const deployer = await appServerPackageDeployer(deps, grant);
  if (!deployer) return { ok: false, reason: APP_SERVER_NO_DEPLOYER_REASON };
  let manifest = parsed.manifest;
  const declared = appServerDeclaredTools(manifest);
  if (declared.some((tool) => isAppServerAccountRoute(tool.serverId))) {
    const inventory = await appServerPackageInventory(deps, deployer);
    const own = new Set(inventory.accounts.map((account) => account.serverId));
    // A saved binding of a route that is one of the deployer's accounts here
    // is moot (the account runs as itself), so only foreign ones are kept.
    const saved = Object.fromEntries(
      Object.entries(savedAccountRoutes ?? {}).filter(
        ([route]) =>
          !own.has(route) &&
          declared.some((tool) => tool.serverId === route) &&
          isAppServerAccountRoute(route),
      ),
    );
    const accountRoutes = { ...appServerAccountRouteBindings(inventory, declared), ...saved };
    const mixed = mixedAccountRoutes(inventory, declared, accountRoutes);
    if (mixed.length > 0)
      return {
        ok: false,
        reason: `The server code calls tools on an account route of the workspace it was made in, and it declares those tools for different connectors (${mixed
          .map((entry) => `${entry.route}: ${entry.connectors.join(", ")}`)
          .join(
            "; ",
          )}), so the route can't be bound to one connector here. Name each tool by its connector (serverId/toolName, as \`ogtool show\` lists it) in the bundle and in env.tools.call, publish, and export again`,
      };
    if (Object.keys(accountRoutes).length > 0) manifest = { ...manifest, accountRoutes };
  }
  try {
    await requireAppServerPublishable(
      deps,
      grant,
      manifest,
      Object.fromEntries(bundle.files.map((file) => [file.path, file.content])),
      { accountRoutes: "require" },
    );
  } catch (error) {
    if (error instanceof AppServerChecksUnavailableError) throw error;
    if (error instanceof WorkspaceArtifactOperationError)
      return { ok: false, reason: error.message };
    throw error;
  }
  return { ok: true, code: { manifest, files: parsed.files } };
}

/**
 * Foreign account routes (not the deployer's accounts here) left unbound
 * whose tools would each pair, by name, with a different connector: the
 * per-tool pairing a run falls back to would accept them, but no single
 * connector stands behind the route, so an export couldn't name it. A route
 * whose tools pair with no connector is left to the tool check, which
 * reports it.
 */
function mixedAccountRoutes(
  inventory: Pick<SiteToolAccountInventory, "accounts" | "canonical">,
  declared: readonly ToolGatewayIdentity[],
  accountRoutes: Readonly<Record<string, string>>,
): Array<{ route: string; connectors: string[] }> {
  const own = new Set(inventory.accounts.map((account) => account.serverId));
  const paired = new Map<string, Set<string>>();
  for (const tool of declared) {
    if (
      !isAppServerAccountRoute(tool.serverId) ||
      own.has(tool.serverId) ||
      Object.hasOwn(accountRoutes, tool.serverId)
    )
      continue;
    const candidates = declared.filter(
      (item) => item.toolName === tool.toolName && inventory.canonical.has(item.serverId),
    );
    let connectors = paired.get(tool.serverId);
    if (!connectors) paired.set(tool.serverId, (connectors = new Set()));
    if (candidates.length === 1) connectors.add(candidates[0]!.serverId);
  }
  return [...paired].flatMap(([route, connectors]) =>
    connectors.size > 1 ? [{ route, connectors: [...connectors].sort() }] : [],
  );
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

/**
 * What identifies a version's code for comparing: its digest and what tool
 * calls return. A version's `accountRoutes` aren't part of it: they follow
 * from the code and the workspace it runs in, and unchanged code keeps the
 * ones checked when it was installed.
 */
export function serverCodeIdentity(manifest: AppServerManifest | null): string | null {
  return manifest ? `${manifest.digest}:${manifest.toolResults ?? "raw"}` : null;
}
