import {
  connectionAccountLabel,
  normalizeConnectionLabel,
} from "@opengeni/contracts/connection-account-label";
import {
  NOTIFICATION_SUBTITLE_MAX_CHARS,
  NOTIFICATION_TITLE_MAX_CHARS,
  platformNotificationOrigin,
  SessionNotificationPostedPayload,
  type ConnectionMetadata,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  getConnectionMetadata,
  listConnectionsMetadata,
  getSessionTurn,
  getSessionTurnInitiatingHumanSubjectId,
  getSessionVisibility,
  isSubjectOwnPersonalWorkspace,
  listEnabledMcpCapabilityServers,
  listSessionEvents,
  type ConnectionNeedsReauth,
  type Database,
} from "@opengeni/db";
import { appendAndPublishEvents, type EventBus } from "@opengeni/events";
import type { Observability } from "@opengeni/observability";
import { type OmittedConnectionAccount } from "./personal-connection-delegations";
import { listOwnConnectionMetadata } from "./own-connection-metadata";
import {
  catalogProviderDomain,
  INTEGRATION_BACKEND_PROJECTION_KEY,
  projectConnectionsForBackends,
  type NangoBackends,
} from "./nango-integrations";

/**
 * A connection that exists but stopped working: its provider rejected the
 * stored sign-in (`needs_reauth`), so nothing can use it until its owner signs
 * in again. Reconnecting keeps the same connection, its settings and grants.
 */
export type ConnectionNeedingReconnect = {
  connectionId: string;
  providerDomain: string;
  /** The MCP endpoint it was connected for, when it is an MCP account. */
  mcpUrl: string | null;
  /** The person's own account, or a connection the whole workspace shares. */
  ownership: "personal" | "workspace";
  /** Which account it is, as the provider named it (for example an email). */
  account: string;
  /** When it stopped working: its last status change. */
  since: string;
  /**
   * Added in this workspace, so a card here can reconnect it. A personal
   * account added in another workspace is reconnected where it was added.
   */
  addedHere: boolean;
};

function needingReconnect(
  connection: ConnectionMetadata,
  workspaceId: string,
): ConnectionNeedingReconnect {
  const mcpUrl = connection.metadata.mcpUrl;
  return {
    connectionId: connection.id,
    providerDomain: connection.providerDomain,
    mcpUrl: typeof mcpUrl === "string" && mcpUrl ? mcpUrl : null,
    ownership: connection.subjectId === null ? "workspace" : "personal",
    account: connectionAccountLabel(connection, connection.providerDomain),
    since: connection.updatedAt,
    addedHere: connection.workspaceId === workspaceId,
  };
}

/**
 * The connections this person could reconnect that stopped working: the
 * workspace's shared connections and the person's own accounts, wherever in
 * the organization they were added. Read only to tell the person and offer
 * the right reconnect card; never used to select or resolve credentials.
 * `subjectId` null lists only the workspace's shared connections.
 */
export async function listConnectionsNeedingReconnect(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string | null;
    /** The integration backend switch; native accounts of a Nango-backed service need reconnecting. */
    integrationBackends?: NangoBackends;
  },
): Promise<ConnectionNeedingReconnect[]> {
  const backends = input.integrationBackends ?? new Map();
  const shared = projectConnectionsForBackends(
    await listConnectionsMetadata(db, input.workspaceId, null),
    backends,
  ).filter(
    (connection) =>
      connection.subjectId === null &&
      connection.accountId === input.accountId &&
      connection.status === "needs_reauth",
  );
  // `db` may be one bounded transaction: these reads must not overlap.
  const own = input.subjectId
    ? projectConnectionsForBackends(
        await listOwnConnectionMetadata(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId,
          reach: "anywhere",
          includeInactive: true,
        }),
        backends,
      ).filter((connection) => connection.status === "needs_reauth")
    : [];
  return (
    [...shared, ...own]
      // Already replaced by a Nango connection of the same owner.
      .filter(
        (connection) => connection.metadata[INTEGRATION_BACKEND_PROJECTION_KEY] !== "superseded",
      )
      .map((connection) => needingReconnect(connection, input.workspaceId))
      .sort(
        (left, right) =>
          left.providerDomain.localeCompare(right.providerDomain) ||
          left.account.localeCompare(right.account) ||
          left.connectionId.localeCompare(right.connectionId),
      )
  );
}

function sameEndpoint(left: string, right: string): boolean {
  const normalize = (value: string) => value.trim().replace(/\/+$/u, "").toLowerCase();
  return normalize(left) === normalize(right);
}

/**
 * The ones that belong to one connector or catalog entry: same provider and,
 * when both name one, the same MCP endpoint.
 */
export function connectionsNeedingReconnectFor(
  connections: readonly ConnectionNeedingReconnect[],
  target: { providerDomain?: string | null | undefined; mcpUrl?: string | null | undefined },
): ConnectionNeedingReconnect[] {
  const domain = target.providerDomain?.trim().toLowerCase();
  if (!domain) return [];
  // A connector served through Nango still names its catalog service.
  const service = catalogProviderDomain(domain);
  return connections.filter(
    (connection) =>
      catalogProviderDomain(connection.providerDomain.toLowerCase()) === service &&
      (!connection.mcpUrl || !target.mcpUrl || sameEndpoint(connection.mcpUrl, target.mcpUrl)),
  );
}

/** "2026-10-29": the day it stopped working, for the agent's own words. */
export function connectionReconnectDay(since: string): string {
  const parsed = new Date(since);
  return Number.isNaN(parsed.getTime()) ? since : parsed.toISOString().slice(0, 10);
}

/**
 * A connector's account that was connected but stopped working: its provider
 * rejected the saved sign-in, so nothing can use it until it is reconnected.
 */
export type McpConnectorAccountNeedingReconnect = {
  /** The connector it belongs to, as configured for this chat. */
  connector: { id: string; name?: string | undefined };
  account: string;
  ownership: "personal" | "workspace";
  /** The day it stopped working, YYYY-MM-DD. */
  stoppedWorkingOn: string;
  /** Added in this workspace, so a card in this chat can reconnect it. */
  reconnectHere: boolean;
};

/**
 * Pair a chat's connection-backed connectors with the accounts of theirs that
 * stopped working. Matched by provider: a connector's address can be a bridge
 * to the same provider rather than the endpoint it was connected for. The one
 * meaning of "this chat's connector needs reconnecting", shared by the turn's
 * notice and the chat's details.
 */
export function mcpAccountsNeedingReconnect(
  servers: readonly {
    id: string;
    name?: string | undefined;
    connectionRef?: { providerDomain: string } | undefined;
  }[],
  inventory: readonly ConnectionNeedingReconnect[],
): McpConnectorAccountNeedingReconnect[] {
  const accounts: McpConnectorAccountNeedingReconnect[] = [];
  const seen = new Set<string>();
  for (const server of servers) {
    if (!server.connectionRef) continue;
    for (const connection of connectionsNeedingReconnectFor(inventory, {
      providerDomain: server.connectionRef.providerDomain,
    })) {
      if (seen.has(connection.connectionId)) continue;
      seen.add(connection.connectionId);
      accounts.push({
        connector: { id: server.id, name: server.name },
        account: connection.account,
        ownership: connection.ownership,
        stoppedWorkingOn: connectionReconnectDay(connection.since),
        reconnectHere: connection.addedHere,
      });
    }
  }
  return accounts;
}

/** A calm service name for a provider domain the person would not recognize. */
const PROVIDER_NAMES: Record<string, string> = {
  "gmailmcp.googleapis.com": "Gmail",
  "drivemcp.googleapis.com": "Google Drive",
  "calendarmcp.googleapis.com": "Google Calendar",
  "mcp.atlassian.com": "Atlassian",
};

/** The service a connection's provider domain names, for notices ("Atlassian"). */
export function connectionProviderName(providerDomain: string): string {
  const host = providerDomain
    .trim()
    .toLowerCase()
    .replace(/^www\./u, "");
  const known = PROVIDER_NAMES[host];
  if (known) return known;
  // "api.example.com" and "mcp.example.com" are Example's; "api.dev" is its own name.
  const parts = host.split(".");
  const first =
    (parts.length > 2 && /^(?:api|mcp)$/u.test(parts[0]!) ? parts[1] : parts[0]) ?? host;
  return first ? first.charAt(0).toUpperCase() + first.slice(1) : providerDomain;
}

/**
 * What the chat's workspace calls the connector this connection signs in to,
 * as its Connections page shows it, or null when it has none of its own there
 * or several with different names. Tells two connections to one service apart.
 * Everyone in the workspace can see the name, unlike the account's.
 */
async function connectorNameInWorkspace(
  db: Database,
  workspaceId: string,
  connection: ConnectionMetadata,
): Promise<string | null> {
  const servers = await listEnabledMcpCapabilityServers(db, workspaceId).catch(() => []);
  const exact = servers.filter((server) => server.connectionRef?.connectionId === connection.id);
  const { mcpUrl } = connection.metadata;
  const domain = connection.providerDomain.toLowerCase();
  const matches = exact.length
    ? exact
    : servers.filter(
        ({ connectionRef, url }) =>
          connectionRef !== undefined &&
          !connectionRef.connectionId &&
          connectionRef.providerDomain.toLowerCase() === domain &&
          typeof mcpUrl === "string" &&
          sameEndpoint(url, mcpUrl),
      );
  const names = new Set(matches.map((server) => normalizeConnectionLabel(server.name)));
  return names.size === 1 ? [...names][0]! : null;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** One notice per connection: a later break of the same connection updates it. */
export function connectionNeedsReauthNoticeKey(connectionId: string): string {
  return `connection-reconnect-${connectionId}`;
}

export type ConnectionNeedsReauthNoticeDeps = {
  db: Database;
  bus: EventBus;
  observability?: Pick<Observability, "warn"> | undefined;
};

/**
 * Tell the owner, once, that a connection just stopped working. Called only
 * by the broker transition that moved it from active to needs_reauth, so a
 * later failed use of the same broken connection never notifies again. The
 * notice lives on the chat whose use found it, addressed to the person whose
 * message that turn ran for (the owner of a personal account, which only its
 * owner's turns use), so it reaches their inbox and phone. A break found
 * outside a chat turn has no chat to carry it; the connection's own status
 * still says it needs reconnecting.
 */
export async function postConnectionNeedsReauthNotice(
  deps: ConnectionNeedsReauthNoticeDeps,
  broken: Omit<ConnectionNeedsReauth, "httpStatus" | "use"> & {
    /**
     * The chat to carry it, and the turn whose person it is for. Without a
     * turn the inbox addresses it to the chat's owner.
     */
    use?: {
      workspaceId: string;
      sessionId: string;
      turnId?: string | undefined;
      attemptId?: string | undefined;
      executionGeneration?: number | undefined;
    };
    /**
     * Leave it alone when this chat already shows the notice to the same
     * person since the connection last changed (posted, not withdrawn).
     */
    skipWhenShown?: boolean;
  },
): Promise<void> {
  const use = broken.use;
  if (!use) return;
  try {
    const key = connectionNeedsReauthNoticeKey(broken.connectionId);
    const connection = await getConnectionMetadata(
      deps.db,
      broken.workspaceId,
      broken.connectionId,
      broken.subjectId,
    );
    if (
      broken.skipWhenShown &&
      (await noticeShown(deps.db, use, key, connection?.updatedAt ?? null))
    )
      return;
    const service = connectionProviderName(broken.providerDomain);
    const connector = connection
      ? await connectorNameInWorkspace(deps.db, use.workspaceId, connection)
      : null;
    const name = connector ?? service;
    // Others may see a chat's notices: name whose account it is only in a
    // private chat or in the account owner's own Personal workspace. Any other
    // or unknown visibility names only the connector.
    const showAccount =
      !!connection &&
      ((await getSessionVisibility(deps.db, use.workspaceId, use.sessionId)) === "user_private" ||
        (!!connection.subjectId &&
          (await isSubjectOwnPersonalWorkspace(deps.db, {
            accountId: connection.accountId,
            workspaceId: use.workspaceId,
            subjectId: connection.subjectId,
          }))));
    const account = connection && showAccount ? connectionAccountLabel(connection, "") : "";
    const isKey = connection?.kind === "api_key";
    const ending = isKey ? " needs a new key" : " needs reconnecting";
    const payload = SessionNotificationPostedPayload.parse({
      key,
      title: `${clip(name, NOTIFICATION_TITLE_MAX_CHARS - ending.length)}${ending}`,
      ...(account ? { subtitle: clip(account, NOTIFICATION_SUBTITLE_MAX_CHARS) } : {}),
      body: isKey
        ? `It stopped accepting the saved key${
            account ? ` for ${account}` : ""
          }, so agents can't use it. Add a new key under Connections in Capabilities. The connection keeps its settings.`
        : `${name} stopped accepting ${
            account ? `the sign-in for ${account}` : "its saved sign-in"
          }, so agents can't use it until it is reconnected. Reconnect it from Connections in settings, or from the card an agent shows when it needs it; reconnecting keeps the same connection and its settings.`,
      urgency: "normal",
      replaced: false,
      origin: platformNotificationOrigin("connection_reconnect", {
        service,
        connector: connector ?? undefined,
        providerDomain: broken.providerDomain.trim().toLowerCase(),
        connectionId: broken.connectionId,
        accountLabel: account || undefined,
      }),
    });
    await appendAndPublishEvents(deps.db, deps.bus, use.workspaceId, use.sessionId, [
      {
        type: "session.notification.posted",
        payload,
        ...(use.turnId !== undefined ? { turnId: use.turnId } : {}),
        ...(use.turnId !== undefined && use.executionGeneration !== undefined
          ? { turnGeneration: use.executionGeneration }
          : {}),
        ...(use.turnId !== undefined && use.attemptId !== undefined
          ? { turnAttemptId: use.attemptId }
          : {}),
      },
    ] as Parameters<typeof appendAndPublishEvents>[4]);
  } catch (error) {
    // The connection's status still shows it needs reconnecting.
    deps.observability?.warn("Connection reconnect notice was not posted", {
      connectionId: broken.connectionId,
      error: errorMessage(error),
    });
  }
}

/** Notification events read back to find a notice's latest state. */
const NOTICE_LOOKBACK = 200;

/**
 * Whether the chat already shows this notice to the person `use.turnId` is
 * for: its latest event for the key posted it (not withdrew it), on a turn of
 * that same person, after the connection last changed (so a later break of a
 * reconnected account is told again).
 */
async function noticeShown(
  db: Database,
  use: { workspaceId: string; sessionId: string; turnId?: string | undefined },
  key: string,
  changedAt: string | null,
): Promise<boolean> {
  const events = await listSessionEvents(db, use.workspaceId, use.sessionId, {
    includeTypes: ["session.notification.posted", "session.notification.withdrawn"],
    direction: "before",
    limit: NOTICE_LOOKBACK,
  });
  let latest: (typeof events)[number] | undefined;
  for (let index = events.length - 1; index >= 0 && !latest; index -= 1) {
    const payload = events[index]!.payload as { key?: unknown } | null;
    if (payload?.key === key) latest = events[index];
  }
  if (!latest || latest.type !== "session.notification.posted") return false;
  if (changedAt && Date.parse(latest.occurredAt) < Date.parse(changedAt)) return false;
  if (!use.turnId || !latest.turnId) return false;
  if (latest.turnId === use.turnId) return true;
  const [shownTo, sender] = [
    await getSessionTurnInitiatingHumanSubjectId(db, use.workspaceId, latest.turnId),
    await getSessionTurnInitiatingHumanSubjectId(db, use.workspaceId, use.turnId),
  ];
  return shownTo !== null && shownTo === sender;
}

/**
 * A new message was accepted without picked accounts that stopped working
 * (see `freezeConnectionAccounts`, "omit"). Log each, and for one whose
 * sign-in the provider refused, post its reconnect notice on the chat the
 * person sent from, on their turn so it reaches them rather than the chat's
 * owner. A chat already showing that connection's notice gets no new one, so a
 * dismissed notice stays dismissed while the account stays broken.
 */
export async function reportOmittedConnectionAccounts(
  deps: Omit<ConnectionNeedsReauthNoticeDeps, "observability"> & {
    observability?: Pick<Observability, "info" | "warn"> | undefined;
  },
  input: {
    workspaceId: string;
    sessionId: string;
    /** The accepted turn the omission belongs to. */
    turnId: string | null;
    turnGeneration?: number | undefined;
    omitted: readonly OmittedConnectionAccount[];
  },
): Promise<void> {
  // A new chat's first turn: its generation, so the notice is on that exact turn.
  let turnGeneration = input.turnGeneration;
  if (
    input.turnId &&
    turnGeneration === undefined &&
    input.omitted.some((omitted) => omitted.account.status === "needs_reauth")
  )
    turnGeneration =
      (await getSessionTurn(deps.db, input.workspaceId, input.turnId).catch(() => null))
        ?.executionGeneration ?? undefined;
  for (const omitted of input.omitted) {
    deps.observability?.info("Picked connector account left out of an accepted message", {
      sessionId: input.sessionId,
      serverId: omitted.serverId,
      connectionId: omitted.connectionId,
      reason: omitted.reason,
      status: omitted.account.status,
    });
    if (omitted.account.status !== "needs_reauth") continue;
    await postConnectionNeedsReauthNotice(deps, {
      workspaceId: omitted.account.workspaceId,
      connectionId: omitted.connectionId,
      subjectId: omitted.account.subjectId,
      providerDomain: omitted.account.providerDomain,
      use: {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        ...(input.turnId && turnGeneration !== undefined
          ? { executionGeneration: turnGeneration }
          : {}),
      },
      skipWhenShown: true,
    });
  }
}
