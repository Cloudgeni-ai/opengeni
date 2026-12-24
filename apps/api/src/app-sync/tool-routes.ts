import type {
  AccessGrant,
  AppSyncAccountChoice,
  AppSyncAction,
  ToolGatewayIdentity,
} from "@opengeni/contracts";
import {
  type SiteToolAccountInventory,
  connectorToolIdentity,
  declareSiteToolsForEveryViewer,
} from "../site-tool-routing";
import { callWorkspaceToolGateway } from "../workspace-tool-gateway/call";
import { prepareWorkspaceToolGatewayForGrant } from "../workspace-tool-gateway/prepare";
import {
  type AppSyncDeps,
  type AppSyncToolCaller,
  type RoutedTool,
  forbidden,
  invalid,
  readInventory,
  sameTool,
} from "./context";
import { liveMemberGrant } from "../site-tool-data";

// --- calling the tool ------------------------------------------------------------

const accountChanged = () =>
  invalid(
    "The connected account changed or was disconnected while the sync was running, so the sync stopped. The next run uses the account connected then.",
  );

/** The ordinary workspace tool gateway, as the person: their catalog, approvals and blocks. */
export const callAppSyncToolThroughGateway: AppSyncToolCaller = async ({
  deps,
  grant,
  identity,
  arguments: args,
  account,
}) => {
  let refused = false;
  const prepared = await prepareWorkspaceToolGatewayForGrant(deps, grant, [identity], {
    onAccountUse: (current) => {
      if (!account) return;
      if (account.usedInTool !== undefined && account.usedInTool !== current) {
        refused = true;
        throw accountChanged();
      }
      account.usedInTool = current;
    },
  });
  try {
    if (account) {
      const connected = prepared.connectedAccount?.(identity.serverId);
      const current = connected
        ? `${connected.connectionId}:${connected.connectionAuthorityGeneration ?? ""}`
        : null;
      // Pages of two accounts must not become one result.
      if (account.used !== undefined && account.used !== current) throw accountChanged();
      account.used = current;
    }
    const response = await callWorkspaceToolGateway(
      prepared,
      grant,
      { catalogDigest: prepared.toolGatewayCatalog.digest, identity, arguments: args },
      deps.db,
    );
    // The tool turned the refusal into its own error result.
    if (refused) throw accountChanged();
    return response.result;
  } finally {
    await prepared.close().catch(() => undefined);
  }
};

/**
 * The connector-level identity of a sync's tool: stored on syncs saved since
 * it existed, else the one other identity `declaredTools` pairs with the same
 * tool name, else the tool itself.
 */
export function connectorToolOf(
  action: Pick<AppSyncAction, "tool" | "declaredTools" | "connectorTool">,
): ToolGatewayIdentity {
  if (action.connectorTool) return action.connectorTool;
  const paired = action.declaredTools.filter(
    (item) => item.toolName === action.tool.toolName && item.serverId !== action.tool.serverId,
  );
  return paired.length === 1 ? paired[0]! : action.tool;
}

function uniqueTools(items: readonly ToolGatewayIdentity[]): ToolGatewayIdentity[] {
  const result: ToolGatewayIdentity[] = [];
  for (const item of items)
    if (!result.some((existing) => sameTool(existing, item))) result.push(item);
  return result;
}

export type AppSyncToolRoute =
  /** Call exactly this identity. */
  | { kind: "route"; identity: ToolGatewayIdentity }
  /** The person has no account of the connector. */
  | { kind: "connect"; connector: string }
  /** A personal sync, and the person has only the workspace's shared account. */
  | { kind: "no_own_account"; connector: string };

/**
 * Which identity one person's run calls. The saved route when it is that
 * person's own account; otherwise that person's own account of the same
 * connector (a shared sync may also use a workspace-shared account); a tool
 * without accounts runs as itself. Never another person's account.
 */
export function resolveAppSyncTool(
  inventory: SiteToolAccountInventory,
  action: Pick<AppSyncAction, "tool" | "declaredTools" | "connectorTool">,
  mode: "shared" | "personal",
): AppSyncToolRoute {
  const { tool } = action;
  const personal = mode === "personal";
  const own = inventory.accounts.find((account) => account.serverId === tool.serverId);
  if (own && !(personal && own.shared === true)) return { kind: "route", identity: tool };
  const connectorTool = connectorToolIdentity(
    inventory,
    uniqueTools([connectorToolOf(action), ...action.declaredTools]),
    own ? tool : connectorToolOf(action),
  );
  const canonicalId = inventory.canonical.has(connectorTool.serverId)
    ? connectorTool.serverId
    : null;
  // No connector with accounts behind it: the tool runs as itself.
  if (!canonicalId) return { kind: "route", identity: tool };
  const accounts = inventory.accounts.filter(
    (account) => account.canonicalServerId === canonicalId,
  );
  const mine = accounts.filter((account) => account.shared !== true);
  const pick = mine[0] ?? (personal ? undefined : accounts[0]);
  if (pick)
    return { kind: "route", identity: { serverId: pick.serverId, toolName: tool.toolName } };
  const connector = inventory.canonical.get(canonicalId)?.name ?? "the tool's connector";
  return accounts.length > 0
    ? { kind: "no_own_account", connector }
    : { kind: "connect", connector };
}

/**
 * The accounts of a sync's connector one person can choose from: their own
 * (and, for a shared sync, the workspace's shared ones). Empty for a tool
 * without accounts.
 */
export function appSyncAccountChoices(
  inventory: SiteToolAccountInventory,
  action: Pick<AppSyncAction, "tool" | "declaredTools" | "connectorTool">,
  mode: "shared" | "personal",
): { connector: string | null; accounts: AppSyncAccountChoice[] } {
  const own = inventory.accounts.find((account) => account.serverId === action.tool.serverId);
  const connectorTool = connectorToolIdentity(
    inventory,
    uniqueTools([connectorToolOf(action), ...action.declaredTools]),
    own ? action.tool : connectorToolOf(action),
  );
  const canonicalId = inventory.canonical.has(connectorTool.serverId)
    ? connectorTool.serverId
    : (own?.canonicalServerId ?? null);
  if (!canonicalId) return { connector: null, accounts: [] };
  const accounts = inventory.accounts
    .filter(
      (account) =>
        account.canonicalServerId === canonicalId && (mode === "shared" || account.shared !== true),
    )
    .map((account) => ({
      id: account.serverId,
      label: account.account,
      connector: account.connector,
      shared: account.shared === true,
    }));
  return {
    connector: inventory.canonical.get(canonicalId)?.name ?? own?.connector ?? null,
    accounts,
  };
}

/** A readable list of accounts to choose from, for an error. */
export function choiceList(accounts: readonly AppSyncAccountChoice[]): string {
  return accounts.map((account) => `${account.label} (${account.id})`).join(", ");
}

/**
 * The identity this person's call uses. With an account they chose, exactly
 * that account while it is still theirs, else a readable failure; without
 * one, see `resolveAppSyncTool`.
 */
export async function toolForPerson(
  deps: AppSyncDeps,
  grant: AccessGrant,
  action: AppSyncAction,
  chosen: string | null,
): Promise<ToolGatewayIdentity> {
  let inventory: SiteToolAccountInventory;
  try {
    inventory = await readInventory(deps, grant);
  } catch {
    // Without the inventory the gateway still decides what a shared sync's
    // call may use: only the person's own routes resolve. A personal sync
    // must run on the person's own account, which can't be confirmed, so
    // their run fails instead.
    if (action.mode === "shared")
      return chosen ? { ...action.tool, serverId: chosen } : action.tool;
    throw forbidden(
      "Couldn't check your connected accounts for this sync. It will try again next run.",
    );
  }
  if (chosen) {
    const { accounts } = appSyncAccountChoices(inventory, action, action.mode);
    if (accounts.some((account) => account.id === chosen))
      return { serverId: chosen, toolName: action.tool.toolName };
    throw forbidden(
      action.mode === "shared"
        ? "The account chosen for this sync is no longer connected for its owner. Someone who manages the app should save the sync again and pick an account."
        : "The account you chose for this sync is no longer connected for you. Opt in again and pick one of your accounts.",
    );
  }
  const route = resolveAppSyncTool(inventory, action, action.mode);
  if (route.kind === "route") return route.identity;
  if (route.kind === "connect")
    throw forbidden(`Connect ${route.connector} in Opengeni first, then the sync can use it.`);
  throw forbidden(
    `This personal sync runs on each person's own ${route.connector} account, and only the workspace's shared one is connected for you. Connect your own account in Opengeni.`,
  );
}

async function declaredToolsFor(
  deps: AppSyncDeps,
  grant: AccessGrant,
  tool: ToolGatewayIdentity,
): Promise<ToolGatewayIdentity[]> {
  try {
    return (await declareSiteToolsForEveryViewer(deps, grant, [tool])).slice(0, 8);
  } catch {
    // Without the pairing the sync still runs for its owner.
    return [tool];
  }
}

/**
 * The tool a sync stores when someone saves it. `requested` may be the
 * saver's (or their agent's) account route, a connector, or a tool without
 * accounts. The connector-level identity is kept for exports and for other
 * people's runs; a shared sync is pinned to the new owner's own account of
 * that connector, never the previous owner's.
 */
export async function routeToolForOwner(
  deps: AppSyncDeps,
  grant: AccessGrant,
  ownerSubjectId: string,
  requested: ToolGatewayIdentity,
  mode: "shared" | "personal",
  previous?: RoutedTool,
  account?: string,
  keepAccount?: string | null,
): Promise<RoutedTool & { ownerAccount: string | null }> {
  const declared = await declaredToolsFor(deps, grant, requested);
  const inherited = previous ? [...previous.declaredTools, connectorToolOf(previous)] : [];
  let connector = connectorToolOf({
    tool: requested,
    declaredTools: declared,
    connectorTool: null,
  });
  let inventory: SiteToolAccountInventory | null = null;
  try {
    const owner = await liveMemberGrant(deps, grant, ownerSubjectId);
    inventory = owner ? await readInventory(deps, owner) : null;
  } catch {
    inventory = null;
  }
  // The saver's own route maps through their accounts; another person's (an
  // edit by a new owner) through the connector it was saved with.
  if (inventory)
    connector = connectorToolIdentity(
      inventory,
      uniqueTools([...declared, ...inherited]),
      requested,
    );
  let tool = requested;
  let ownerAccount: string | null = null;
  if (mode === "shared") {
    if (!inventory) {
      if (account)
        throw forbidden(
          "Couldn't check your connected accounts. Try saving the sync again shortly.",
        );
      // Accounts unreadable for now: keep an earlier choice; runs check it.
      ownerAccount = keepAccount ?? null;
    } else {
      const routed = {
        tool: requested,
        declaredTools: [...declared, ...inherited],
        connectorTool: connector,
      };
      const { connector: connectorName, accounts } = appSyncAccountChoices(
        inventory,
        routed,
        "shared",
      );
      // An account the owner chose: given now, or chosen earlier and still
      // theirs. Without one the sync runs as before choosing existed (the
      // route it was saved with, else the owner's first own account), and
      // nothing is stored, so older releases still read the sync.
      const picked = account
        ? accounts.find((choice) => choice.id === account)
        : keepAccount
          ? accounts.find((choice) => choice.id === keepAccount)
          : undefined;
      if (account && !picked)
        throw invalid(
          accounts.length > 0
            ? `That account isn't one of yours for ${connectorName ?? "this tool"}. Pick one of: ${choiceList(accounts)}.`
            : `You have no ${connectorName ?? "account for this tool"} connected. Connect it in Opengeni first.`,
          { accounts },
        );
      if (picked) {
        tool = { serverId: picked.id, toolName: requested.toolName };
        ownerAccount = picked.id;
      } else {
        const route = resolveAppSyncTool(inventory, routed, "shared");
        if (route.kind === "route") tool = route.identity;
      }
    }
  }
  const declaredTools = uniqueTools([tool, connector, ...declared]).slice(0, 8);
  return { tool, declaredTools, connectorTool: connector, ownerAccount };
}
