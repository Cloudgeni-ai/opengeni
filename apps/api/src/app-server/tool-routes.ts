import type { AccessGrant, AppServerManifest, ToolGatewayIdentity } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { WorkspaceArtifactOperationError } from "@opengeni/db";
import { PERSONAL_GITHUB_TOOLS_SERVER_ID } from "../personal-github-tools";
import { liveMemberGrant, memberToolInventory } from "../site-tool-data";
import type { SiteToolAccountInventory } from "../site-tool-routing";
import { AppServerError, appServerActingSubject, forbidden } from "./context";

/**
 * A publish check that couldn't run right now (the vault didn't answer), as
 * opposed to one that refuses the code. A publish reports it like any
 * refusal; an app package install or upgrade fails and can be retried
 * instead of leaving the code out.
 */
export class AppServerChecksUnavailableError extends WorkspaceArtifactOperationError {}

/** First-party servers act as whoever calls them, so server code never calls them. */
const FIRST_PARTY_SERVERS = new Set(["opengeni", "files", "docs", "codex_apps"]);

const ACCOUNT_ALIAS = /_([0-9a-f]{6})$/u;

/** An account route id: it may be shared with others even when the publisher can't see it. */
const ACCOUNT_ROUTE = /^account-[0-9a-f]{64}$/u;

/** Whether a server id is an account route (`account-<64 hex>`): one workspace's own connection. */
export function isAppServerAccountRoute(serverId: string): boolean {
  return ACCOUNT_ROUTE.test(serverId);
}

const connectorSlug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");

/** The shared account route an unknown declared server most likely means, if one. */
function sharedRouteFor(inventory: SiteToolAccountInventory, serverId: string): string | undefined {
  const shared = inventory.accounts.filter((account) => account.shared === true);
  const hex = ACCOUNT_ALIAS.exec(serverId)?.[1];
  const byAlias = hex
    ? shared.filter((account) => account.serverId.startsWith(`account-${hex}`))
    : [];
  if (byAlias.length === 1) return byAlias[0]!.serverId;
  const slug = connectorSlug(serverId.replace(ACCOUNT_ALIAS, ""));
  const byConnector = shared.filter((account) => connectorSlug(account.connector) === slug);
  return byConnector.length === 1 ? byConnector[0]!.serverId : undefined;
}

/**
 * The live member an app package's server code would run as here (its runs
 * need one, `serverAuthority`): the installing person, or the person behind
 * an agent's turn. Null for a caller without a person (a workspace API key,
 * a turn without a person) or one who isn't a live member. Membership that
 * can't be read is retryable.
 */
export async function appServerPackageDeployer(
  deps: ApiRouteDeps,
  grant: AccessGrant,
): Promise<AccessGrant | null> {
  const person = await appServerActingSubject(deps, grant);
  if (!person) return null;
  return await liveMemberGrant(
    deps,
    { accountId: grant.accountId, workspaceId: grant.workspaceId },
    person,
  ).catch((error: unknown) => {
    throw new AppServerChecksUnavailableError(
      "The server code's publisher couldn't be checked. Try again shortly.",
      { cause: error },
    );
  });
}

/** A deployer's tool inventory, as the code's runs read it; unreadable is retryable. */
export async function appServerPackageInventory(
  deps: ApiRouteDeps,
  member: AccessGrant,
): Promise<SiteToolAccountInventory> {
  return await memberToolInventory(deps, member).catch((error: unknown) => {
    throw new AppServerChecksUnavailableError(
      "The server code's tools couldn't be checked. Try again shortly.",
      { cause: error },
    );
  });
}

/**
 * Refuse a publish whose server code names a tool that doesn't exist here
 * (for example the model-facing name `linear_4f9650` instead of the tool's
 * identity), so it fails now with the exact id to use, not later on every
 * run. Judged by the publishing person's own tools, as the runs will be;
 * an account route id they can't see (one shared with a group they aren't
 * in) and an unreadable inventory let the publish go ahead, and runs check
 * as usual.
 */
export async function requireAppServerToolsKnown(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  manifest: AppServerManifest,
  /**
   * An app package's code: account routes must route here too, every
   * routing refusal (no shared account, a tool that acts as a person) is
   * reported, and an inventory that can't be read is retryable rather than
   * taken as verified.
   */
  strict = false,
): Promise<void> {
  const declared = appServerDeclaredTools(manifest);
  if (declared.length === 0) return;
  const person = await appServerActingSubject(deps, grant);
  const unreadable = (error: unknown): never => {
    throw new AppServerChecksUnavailableError(
      "The server code's tools couldn't be checked. Try again shortly.",
      { cause: error },
    );
  };
  const member = person
    ? await liveMemberGrant(
        deps,
        { accountId: grant.accountId, workspaceId: grant.workspaceId },
        person,
      ).catch((error: unknown) => (strict ? unreadable(error) : null))
    : null;
  if (!member) return;
  const inventory = await memberToolInventory(deps, member).catch((error: unknown) =>
    strict ? unreadable(error) : null,
  );
  if (!inventory) return;
  const unknown: ToolGatewayIdentity[] = [];
  const refused: string[] = [];
  for (const tool of declared) {
    if (!strict && ACCOUNT_ROUTE.test(tool.serverId)) continue;
    try {
      routeAppServerTool(inventory, declared, tool, manifest.accountRoutes);
    } catch (error) {
      if (!(error instanceof AppServerError)) {
        if (strict) unreadable(error);
        continue;
      }
      if (error.details["reason"] === "tool_unavailable") unknown.push(tool);
      else if (strict) refused.push(`${tool.serverId}/${tool.toolName}: ${error.message}`);
    }
  }
  if (refused.length > 0)
    throw new WorkspaceArtifactOperationError(
      `The server code can't call these tools here: ${refused.join(" ")}`,
    );
  if (unknown.length === 0) return;
  const named = unknown.map((tool) => {
    if (ACCOUNT_ROUTE.test(tool.serverId))
      return `${tool.serverId}/${tool.toolName} (an account route from the workspace the code was made in)`;
    const route = sharedRouteFor(inventory, tool.serverId);
    return route
      ? `${tool.serverId}/${tool.toolName} (use ${route}/${tool.toolName})`
      : `${tool.serverId}/${tool.toolName}`;
  });
  throw new WorkspaceArtifactOperationError(
    `The server code names tools that aren't available to you here: ${named.join(", ")}. Name each tool by its identity, serverId/toolName as \`ogtool show <path>\` lists it, in both the bundle's tools and env.tools.call, then upload again and publish.`,
  );
}

const sameTool = (left: ToolGatewayIdentity, right: ToolGatewayIdentity) =>
  left.serverId === right.serverId && left.toolName === right.toolName;

function toolNotDeclared(tool: ToolGatewayIdentity): AppServerError {
  return forbidden(
    `The server code doesn't declare ${tool.serverId}/${tool.toolName}. Add it to the server bundle's tools and publish again.`,
    { reason: "tool_not_declared" },
  );
}

/** The tools a version's server code declares, as identities. */
export function appServerDeclaredTools(
  manifest: Pick<AppServerManifest, "tools">,
): ToolGatewayIdentity[] {
  return (manifest.tools ?? []).flatMap((reference) => {
    const at = reference.indexOf("/");
    return at > 0 ? [{ serverId: reference.slice(0, at), toolName: reference.slice(at + 1) }] : [];
  });
}

/**
 * The identity a tool call from server code runs: only tools the server
 * manifest declares, and only on a workspace-shared account of their
 * connector, or on a server configured for the whole workspace with no
 * connection at all. Never a person's own connection: not a personal
 * account route, not a host-authority connection, not a server someone
 * enabled from the catalog (it may carry their credentials).
 */
export function routeAppServerTool(
  inventory: SiteToolAccountInventory,
  declared: readonly ToolGatewayIdentity[],
  tool: ToolGatewayIdentity,
  /** The version's `accountRoutes`: another workspace's routes and their connectors here. */
  accountRoutes?: Readonly<Record<string, string>>,
  /** Declared server id -> connector, as the version was granted (`AppServerGrant`). */
  toolConnectors: Readonly<Record<string, string>> = {},
): ToolGatewayIdentity {
  const viaConnector = (canonicalServerId: string): ToolGatewayIdentity => {
    const [shared] = inventory.accounts
      .filter(
        (account) => account.canonicalServerId === canonicalServerId && account.shared === true,
      )
      .sort((left, right) => left.serverId.localeCompare(right.serverId));
    if (shared) return { serverId: shared.serverId, toolName: tool.toolName };
    const name = inventory.canonical.get(canonicalServerId)?.name ?? "this tool's connector";
    // Your GitHub is only ever a person's own account, never shared.
    if (canonicalServerId === PERSONAL_GITHUB_TOOLS_SERVER_ID)
      throw forbidden(
        `Server code can't use ${name}: it runs only on each person's own GitHub account. Call it from the app's page instead.`,
        { reason: "tool_acts_as_person", connector: name },
      );
    throw forbidden(
      `Server code uses only the workspace's shared accounts, and no shared ${name} account is connected. A workspace admin can connect one and share it with the workspace.`,
      { reason: "shared_account_required", connector: name },
    );
  };
  const declares = (identity: ToolGatewayIdentity) =>
    declared.some((item) => sameTool(item, identity));
  const own = inventory.accounts.find((account) => account.serverId === tool.serverId);
  if (own) {
    const canonical = { serverId: own.canonicalServerId, toolName: tool.toolName };
    if (!declares(tool) && !declares(canonical)) throw toolNotDeclared(tool);
    // A shared account route runs as itself; a personal one goes to the shared account.
    return own.shared === true ? tool : viaConnector(own.canonicalServerId);
  }
  if (!declares(tool)) throw toolNotDeclared(tool);
  if (inventory.canonical.has(tool.serverId)) return viaConnector(tool.serverId);
  if (inventory.plain.has(tool.serverId)) {
    const server = inventory.servers?.get(tool.serverId);
    if (
      FIRST_PARTY_SERVERS.has(tool.serverId) ||
      !server?.url ||
      server.connectionRef !== undefined ||
      inventory.capabilityServers?.has(tool.serverId) !== false
    )
      throw forbidden(
        `Server code can't call ${tool.serverId} tools: they may act as a person. It calls connectors on shared accounts, and servers the workspace configures without accounts.`,
        { reason: "tool_acts_as_person" },
      );
    return tool;
  }
  // Another workspace's account route, installed with its connector here: through that connector.
  const bound = appServerBoundConnector(accountRoutes, tool.serverId);
  if (bound !== undefined && inventory.canonical.has(bound)) return viaConnector(bound);
  // The granting person's own account route: through its connector's shared account.
  const granted = toolConnectors[tool.serverId];
  if (granted) return viaConnector(granted);
  // Another member's account route: through the connector the version declares for the same tool.
  const candidates = declared.filter(
    (item) => item.toolName === tool.toolName && inventory.canonical.has(item.serverId),
  );
  if (bound === undefined && candidates.length === 1) return viaConnector(candidates[0]!.serverId);
  throw forbidden("This tool isn't available to the app's server code here.", {
    reason: "tool_unavailable",
  });
}

/** The connector a version's `accountRoutes` names for a route, if it names one. */
export function appServerBoundConnector(
  accountRoutes: Readonly<Record<string, string>> | undefined,
  serverId: string,
): string | undefined {
  return accountRoutes && Object.hasOwn(accountRoutes, serverId)
    ? accountRoutes[serverId]
    : undefined;
}

/**
 * The connector each declared account route that isn't one of the deployer's
 * accounts here (one of the workspace an app package was made in) runs on
 * here: the one connector the code declares the same tool for, as
 * `routeAppServerTool` pairs it. A route whose tools pair with no connector,
 * or not all with the same one, gets none (the package check then reports
 * it). Stored on the installed version as its `accountRoutes`, so later runs
 * and exports keep that connector without touching the code.
 */
export function appServerAccountRouteBindings(
  inventory: Pick<SiteToolAccountInventory, "accounts" | "canonical">,
  declared: readonly ToolGatewayIdentity[],
): Record<string, string> {
  const own = new Set(inventory.accounts.map((account) => account.serverId));
  const connectors = new Map<string, string | null>();
  for (const tool of declared) {
    if (!ACCOUNT_ROUTE.test(tool.serverId) || own.has(tool.serverId)) continue;
    const candidates = declared.filter(
      (item) => item.toolName === tool.toolName && inventory.canonical.has(item.serverId),
    );
    const connector = candidates.length === 1 ? candidates[0]!.serverId : null;
    const before = connectors.get(tool.serverId);
    connectors.set(tool.serverId, before === undefined || before === connector ? connector : null);
  }
  return Object.fromEntries(
    [...connectors].flatMap(([route, connector]) => (connector ? [[route, connector]] : [])),
  );
}

/**
 * Whether a viewer may use the routed identity themselves: the same shared
 * account route is in their own tool inventory (the connection reaches them
 * as it would in their chats), or the account-less server is configured for
 * them.
 */
export function appServerViewerMayUse(
  viewerInventory: SiteToolAccountInventory,
  identity: ToolGatewayIdentity,
): boolean {
  if (
    viewerInventory.accounts.some(
      (account) => account.serverId === identity.serverId && account.shared === true,
    )
  )
    return true;
  return (
    viewerInventory.plain.has(identity.serverId) &&
    !viewerInventory.canonical.has(identity.serverId)
  );
}
