import type {
  ConnectionAccountIntent,
  McpConnectionAccountSelection,
  Session,
  ToolRef,
} from "@opengeni/contracts";
import { ConnectionAccountSelectionError } from "../connection-account-selection-error";
import type { OmittedConnectionAccount } from "../personal-connection-delegations";
import type { LapsedCarriedConnector } from "../personal-workspace-connectors";
import { resolveSessionToolPolicy } from "../session-tool-policy";

/** A connector account a turn runs without, recorded in its metadata. */
export type ConnectionAccountGap = {
  serverId: string;
  connectionId: string | null;
  reason: string;
};

/** Picked accounts left out at admission, as turn gaps (never their account details). */
/**
 * Picks for a lapsed carried connector are left out of the turn's own
 * resolution but stay in its saved intent, so a continuation after the
 * account is reconnected binds only what the person picked, never every
 * eligible account.
 */
export function withLapsedConnectorPicks(
  intent: ConnectionAccountIntent | null,
  picks: readonly McpConnectionAccountSelection[] | undefined,
  lapsed: readonly LapsedCarriedConnector[],
): ConnectionAccountIntent | null {
  if (!intent || !picks?.length || lapsed.length === 0) return intent;
  assertOwnLapsedConnectorPicks(picks, lapsed);
  const kept = picks.filter(
    (pick) =>
      lapsed.some((omitted) => omitted.serverId === pick.serverId) &&
      !intent.selections.some((selection) => selection.serverId === pick.serverId),
  );
  return kept.length ? { ...intent, selections: [...intent.selections, ...kept] } : intent;
}

/**
 * A pick for a lapsed carried connector is kept only when it names one of the
 * person's own accounts for that connector; anything else is refused exactly
 * as a pick for a running connector would be.
 */
export function assertOwnLapsedConnectorPicks(
  picks: readonly McpConnectionAccountSelection[] | undefined,
  lapsed: readonly LapsedCarriedConnector[],
): void {
  const refused = (picks ?? []).flatMap((pick) => {
    const connector = lapsed.find((omitted) => omitted.serverId === pick.serverId);
    if (!connector || connector.ownAccountIds.includes(pick.connectionId)) return [];
    return [
      {
        serverId: pick.serverId,
        connectionId: pick.connectionId,
        reason: lapsed.some((other) => other.ownAccountIds.includes(pick.connectionId))
          ? ("account_mismatch" as const)
          : ("account_not_visible" as const),
      },
    ];
  });
  if (refused.length > 0)
    throw new ConnectionAccountSelectionError(
      "An attached connector account is unavailable. Review its connection settings.",
      { version: 1, reason: "selected_account_unavailable", accounts: refused },
    );
}

/** Left-out connectors as recorded on the turn, without the account list. */
export function lapsedAsOmitted(
  lapsed: readonly LapsedCarriedConnector[],
): OmittedConnectionAccount[] {
  return lapsed.map(({ ownAccountIds: _ownAccountIds, ...omitted }) => omitted);
}

export function connectionAccountGaps(
  omitted: readonly OmittedConnectionAccount[],
): ConnectionAccountGap[] {
  return omitted
    .slice(0, 32)
    .map(({ serverId, connectionId, reason }) => ({ serverId, connectionId, reason }));
}

/**
 * The executable MCP tool list a follow-up on an existing session freezes
 * connector accounts against.
 *
 * A `workspace_default` session stores only the tool snapshot taken when it
 * was created and expands the current workspace defaults at run time, so a
 * connector enabled after creation never enters the stored column. The
 * composer projects that same expansion and submits account selections for
 * it, so freezing against the stored column rejected every such selection as
 * unmatched and never froze its personal delegation. Resolve through the one
 * ID-only policy resolver the API projection and the worker use, with the
 * same omitted-tools default, so all three agree on the executable set.
 */
export function sessionToolsForConnectionAccounts(input: {
  session: Pick<Session, "tools" | "toolPolicy">;
  /** The resolved runtime registry, including session-local servers. */
  runtimeMcpServers: Iterable<{ id: string }>;
  /** The current omitted-tools default for this workspace. */
  defaultMcpServerIds: Iterable<string>;
}): ToolRef[] {
  return resolveSessionToolPolicy({
    toolPolicy: input.session.toolPolicy,
    sessionTools: input.session.tools,
    availableMcpServerIds: [...input.runtimeMcpServers].map((server) => server.id),
    defaultMcpServerIds: input.defaultMcpServerIds,
  }).toolRefs;
}
