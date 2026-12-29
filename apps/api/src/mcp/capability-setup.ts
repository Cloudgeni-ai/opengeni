import {
  type AccessGrant,
  type CapabilityCatalogItem,
  FIRST_PARTY_MCP_TOOL_NAMES,
  ToolAuthNeededPayload,
} from "@opengeni/contracts";
import { MICROSOFT_DYNAMICS_CAPABILITY_ID } from "@opengeni/contracts/microsoft-dynamics";
import { deploymentCannotConnect } from "@opengeni/contracts/personal-integration-setup";
import {
  type ApiRouteDeps,
  CONNECTED_MACHINE_CAPABILITY_ID,
  type ConnectionNeedingReconnect,
  connectionReconnectDay,
  connectionsNeedingReconnectFor,
} from "@opengeni/core";
import {
  appendTurnCapabilityCardOnce,
  listEnrollments,
  withConnectionCardNotice,
} from "@opengeni/db";
import { appendAndPublishTurnEventsFenced, publishDurableSessionEvents } from "@opengeni/events";
import { githubAppMissingSettings } from "@opengeni/github";
import { githubBindingStatus, listWorkspaceGitHubInstallationBindings } from "../github-access";
import { ToolRefusal } from "./tool-refusal";
import {
  type CapabilitySetupProjection,
  MICROSOFT_DYNAMICS_SETUP_DETAIL,
  capabilityReconnectAccountLabel,
  capabilityRequiredVariables,
  exactAgentCommandContext,
} from "./tool-support";

/** One account of a catalog entry that stopped working, as the agent reads it. */
type CapabilityReconnectAccount = {
  connectionId: string;
  account: string;
  ownership: "personal" | "workspace";
  stoppedWorkingOn: string;
  /** A card in this chat can reconnect it (it was added in this workspace). */
  reconnectHere: boolean;
};

/**
 * The person's own and the workspace's accounts for this entry that stopped
 * working (the provider rejected the saved sign-in). Matched by provider and
 * MCP endpoint. Entries this deployment cannot connect have none to offer.
 */
export function capabilityReconnectCandidates(
  item: CapabilityCatalogItem,
  inventory: readonly ConnectionNeedingReconnect[],
): ConnectionNeedingReconnect[] {
  if (inventory.length === 0 || item.kind !== "mcp" || deploymentCannotConnect(item)) return [];
  return connectionsNeedingReconnectFor(inventory, {
    providerDomain: item.connectionRef?.providerDomain ?? capabilityProviderDomain(item),
    mcpUrl: item.mcpUrl ?? item.endpointUrl,
  });
}

/**
 * The accounts a reconnect card can be for, by connectionId, so the agent can
 * choose one without another catalog search (which it may not have).
 */
export function reconnectChoices(
  item: Pick<CapabilityCatalogItem, "name">,
  candidates: readonly ConnectionNeedingReconnect[],
): string {
  const here = candidates.filter((candidate) => candidate.addedHere);
  if (here.length === 0)
    return `No account of ${item.name} that stopped working can be reconnected from this workspace.`;
  const listed = here
    .map(
      (candidate) =>
        `${capabilityReconnectAccountLabel(item, candidate)} (connectionId ${candidate.connectionId})`,
    )
    .join("; ");
  return `Pass the connectionId of the one to reconnect: ${listed}.`;
}

/**
 * Name the accounts that stopped working in the entry's setup, so the agent
 * can tell the person what happened and offer the card that reconnects that
 * same account, instead of a first-time Connect that cannot fix it.
 */
export function withCapabilityReconnectSetup(
  item: CapabilityCatalogItem,
  setup: CapabilitySetupProjection,
  candidates: readonly ConnectionNeedingReconnect[],
): CapabilitySetupProjection & { reconnect?: CapabilityReconnectAccount[] } {
  if (candidates.length === 0) return setup;
  const here = candidates.filter((candidate) => candidate.addedHere);
  const lines = candidates.map((candidate) => {
    const label = capabilityReconnectAccountLabel(item, candidate);
    const stopped = `${label.charAt(0).toUpperCase()}${label.slice(1)} was connected but stopped working on ${connectionReconnectDay(candidate.since)}: its sign-in expired or was revoked, so it needs reconnecting.`;
    return candidate.addedHere
      ? stopped
      : `${stopped} It was added in another workspace, so a card here can't reconnect it; the person reconnects it from Connections in the workspace where it was added.`;
  });
  const guidance =
    here.length === 0
      ? "Tell the person plainly that it stopped working and where to reconnect it."
      : `Tell the person plainly that it was connected and stopped working. capability_authorization_request posts a card that reconnects that same account${
          here.length > 1 ? "; pass the connectionId of the one the task needs" : ""
        }. Once reconnected, it works from the person's next message.`;
  const reconnectText = `${lines.join(" ")} ${guidance}`;
  return {
    ...setup,
    // Once the account is known to be broken, that is the whole story unless
    // another account is ready; then both are true.
    detail: setup.status === "ready" ? `${setup.detail} ${reconnectText}` : reconnectText,
    reconnect: candidates.map((candidate) => ({
      connectionId: candidate.connectionId,
      account: candidate.account,
      ownership: candidate.ownership,
      stoppedWorkingOn: connectionReconnectDay(candidate.since),
      reconnectHere: candidate.addedHere,
    })),
  };
}

export async function capabilitySetupProjection(
  deps: ApiRouteDeps,
  workspaceId: string,
  item: CapabilityCatalogItem,
  availableServerIds: ReadonlySet<string>,
  acceptedServerIds: ReadonlySet<string>,
  accountSelectionKnown: boolean,
  availableFirstPartyTools: ReadonlySet<string>,
  selectedFirstPartyTools: ReadonlySet<string>,
  chatIncludes: (serverId: string) => boolean = () => true,
): Promise<CapabilitySetupProjection> {
  // The rule the Capabilities page uses to hide such entries: no card could
  // finish a connection this deployment cannot start.
  if (deploymentCannotConnect(item)) {
    return {
      status: "unavailable",
      action: null,
      detail:
        item.runtime.notes ??
        "New connections to this integration are not available on this deployment.",
    };
  }
  if (item.id === MICROSOFT_DYNAMICS_CAPABILITY_ID) {
    return {
      status: "authorization_required",
      action: "connect",
      detail: MICROSOFT_DYNAMICS_SETUP_DETAIL,
    };
  }
  if (item.surfaceType === "first_party_onepassword") {
    // 1Password is connected and its vaults linked in Settings > Secrets; the
    // agent reaches linked vaults through secret references, not tools.
    return item.enabled
      ? {
          status: "ready",
          action: null,
          detail:
            "1Password is connected. Its linked vaults are available through secret references and the secrets tools.",
        }
      : {
          status: "authorization_required",
          action: "connect",
          detail:
            "Connect a 1Password service account and choose its vaults through the protected setup form.",
        };
  }
  if (item.surfaceType === "first_party_fiken") {
    if (!item.enabled || item.metadata.connectionStatus !== "active") {
      return {
        status: "authorization_required",
        action: "connect",
        detail:
          item.metadata.connectionStatus === "needs_reauth"
            ? "The workspace Fiken connection needs reconnection."
            : "Connect Fiken through the protected setup form.",
      };
    }
    const selected = FIRST_PARTY_MCP_TOOL_NAMES.filter(
      (name) => name.startsWith("fiken_") && selectedFirstPartyTools.has(name),
    );
    if (selected.length === 0) {
      return {
        status: "authorization_required",
        action: "enable",
        detail:
          "Fiken is connected, but its tools are not selected for this conversation. Ask the user to add its tools through the setup card, then send a new message.",
      };
    }
    if (selected.some((name) => availableFirstPartyTools.has(name))) {
      return {
        status: "ready",
        action: null,
        detail: "Fiken is connected and has tools available in this turn.",
      };
    }
    return {
      status: "unavailable",
      action: null,
      detail:
        "Fiken is connected, but its selected tools are unavailable in this execution. Check tool permissions and setup before retrying; reconnection is not required by this status.",
    };
  }
  if (item.id === CONNECTED_MACHINE_CAPABILITY_ID) {
    if (!deps.settings.sandboxSelfhostedEnabled) {
      return {
        status: "unavailable",
        action: null,
        detail: "Connected Machines are not enabled on this deployment.",
      };
    }
    const enrolled = await listEnrollments(deps.db, workspaceId, { status: "active" });
    if (enrolled.length > 0) {
      return {
        status: "ready",
        action: null,
        // sandboxes_list is a workspace admin tool; the card lists them too.
        detail: selectedFirstPartyTools.has("sandboxes_list")
          ? "Machines are connected to this workspace; sandboxes_list shows which are online."
          : "Machines are connected to this workspace.",
      };
    }
    return {
      status: "authorization_required",
      action: "connect",
      detail:
        "No machine is connected yet. The person copies a one-line connect command from the chat card and runs it on their machine.",
    };
  }
  if (item.id === "api:github-app" || item.surfaceType === "first_party_github") {
    const missing = githubAppMissingSettings(deps.settings);
    if (missing.length > 0) {
      return {
        status: "unavailable",
        action: null,
        detail:
          deps.settings.productAccessMode === "managed"
            ? "GitHub is not available on this deployment."
            : `The operator must configure the GitHub App first (${missing.join(", ")}).`,
      };
    }
    const installations = await listWorkspaceGitHubInstallationBindings(deps, workspaceId);
    if (githubBindingStatus(true, installations) === "bound") {
      return {
        status: "ready",
        action: null,
        detail: "GitHub is connected and ready.",
      };
    }
    return {
      status: "authorization_required",
      action: "connect",
      detail: "A GitHub owner must approve an installation and repository allowlist.",
    };
  }
  if (item.surfaceType === "codex_apps") {
    return item.enabled
      ? {
          status: "ready",
          action: null,
          detail: "Codex Apps is connected and ready.",
        }
      : {
          status: "authorization_required",
          action: "connect",
          detail: "A workspace admin must designate an authorized Codex Apps subscription.",
        };
  }
  if (item.enabled && item.connectionRef) {
    if (item.runtime.mcpServerId && availableServerIds.has(item.runtime.mcpServerId)) {
      return {
        status: "ready",
        action: null,
        detail: "This capability has tools available in this turn.",
      };
    }
    if (item.runtime.mcpServerId && !chatIncludes(item.runtime.mcpServerId)) {
      return {
        status: "unavailable",
        action: null,
        detail:
          "This integration is enabled, but this chat's tool selection leaves it out. Include it in the chat's tools, then send a new message. This does not mean the account is disconnected; do not request reconnection based on missing tools alone.",
      };
    }
    if (
      !accountSelectionKnown ||
      (item.runtime.mcpServerId && acceptedServerIds.has(item.runtime.mcpServerId))
    ) {
      return {
        status: "unavailable",
        action: null,
        detail:
          "This integration's tools are unavailable in this execution. Check its connection or setup failure before requesting reconnection; missing tools alone do not establish an authorization failure.",
      };
    }
    return {
      status: "authorization_required",
      action: "connect",
      detail:
        "This integration is enabled in the workspace, but no account was selected for this execution. Connect or select an account available to the sender, then send a new message.",
    };
  }
  if (item.enabled) {
    return {
      status: "ready",
      action: null,
      detail: "This capability is already enabled.",
    };
  }
  if (!item.runtime.available) {
    return {
      status: "unavailable",
      action: null,
      detail: item.runtime.notes ?? "This catalog entry has no executable runtime adapter.",
    };
  }
  if (item.authKind === "oauth2" || item.surfaceType === "first_party_social") {
    return {
      status: "authorization_required",
      action: "connect",
      detail: "The user must confirm the provider domain and complete sign-in.",
    };
  }
  if (item.authKind === "api_key" || item.authModel?.toLowerCase().includes("key")) {
    return {
      status: "authorization_required",
      action: "add_credentials",
      detail: "The user must provide the required credential through the protected setup form.",
    };
  }
  return {
    status: "authorization_required",
    action: "enable",
    detail: "A workspace admin must review and enable this capability.",
  };
}

/**
 * Post a capability Connect card in the calling turn. The card carries identity
 * and rationale only; the authenticated person completes setup through it.
 */
export async function appendCapabilityCardEvent(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  input: {
    item: CapabilityCatalogItem;
    action: "connect" | "add_credentials" | "enable";
    rationale: string;
    toolName?: string;
    /** The account that stopped working which this card reconnects. */
    reconnect?: ConnectionNeedingReconnect;
    /** The connect-time inputs the card asks for, with the agent's values. */
    inputs?: NonNullable<ToolAuthNeededPayload["capability"]>["inputs"];
    /**
     * Post the card only when no current card of the same kind for the
     * capability is already shown in this turn, or (`since_latest_message`)
     * since the person's latest message; `alreadyShown` then names that card.
     */
    once?: "turn" | "since_latest_message";
  },
): Promise<{ eventId: string | null; alreadyShown: boolean }> {
  const { item } = input;
  const claims = exactAgentCommandContext(grant, sessionId);
  const payload = capabilityCardPayload(item, input);
  if (input.once) {
    const once = await appendTurnCapabilityCardOnce(
      deps.db,
      grant.workspaceId,
      sessionId,
      claims.callerTurnId,
      claims.callerExecutionGeneration,
      claims.callerAttemptId,
      item.id,
      { type: "tool.auth_needed", payload },
      null,
      { sinceLatestMessage: input.once === "since_latest_message" },
    );
    await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, once.events);
    if (!once.accepted) {
      throw new ToolRefusal(
        "The calling turn was replaced before the authorization request committed.",
      );
    }
    return {
      eventId: once.existingEventId ?? once.events[0]?.id ?? null,
      alreadyShown: once.existingEventId !== null,
    };
  }
  const appended = await appendAndPublishTurnEventsFenced(
    deps.db,
    deps.bus,
    grant.workspaceId,
    sessionId,
    claims.callerTurnId,
    claims.callerExecutionGeneration,
    claims.callerAttemptId,
    withConnectionCardNotice([{ type: "tool.auth_needed" as const, payload }]),
  );
  if (!appended.accepted) {
    throw new ToolRefusal(
      "The calling turn was replaced before the authorization request committed.",
    );
  }
  return { eventId: appended.events[0]?.id ?? null, alreadyShown: false };
}

/** The `tool.auth_needed` payload that renders a capability card in the chat. */
function capabilityCardPayload(
  item: CapabilityCatalogItem,
  input: {
    action: "connect" | "add_credentials" | "enable";
    rationale: string;
    toolName?: string;
    reconnect?: Pick<ConnectionNeedingReconnect, "connectionId" | "ownership">;
    inputs?: NonNullable<ToolAuthNeededPayload["capability"]>["inputs"];
  },
): ToolAuthNeededPayload {
  return ToolAuthNeededPayload.parse({
    serverId: item.runtime.mcpServerId ?? "opengeni",
    toolName: input.toolName ?? "capability_authorization_request",
    providerDomain: capabilityProviderDomain(item),
    // A card for an account that stopped working reconnects that exact
    // connection; every other card is a first connection.
    ...(input.reconnect
      ? {
          reason: "refresh_failed",
          connectionId: input.reconnect.connectionId,
          connectionSubjectScope:
            input.reconnect.ownership === "personal" ? "subject" : "workspace",
        }
      : { reason: "missing_connection" }),
    capability: {
      id: item.id,
      name: item.name,
      kind: item.kind,
      source: item.source,
      action: input.action,
      rationale: input.rationale,
      requiredVariables: capabilityRequiredVariables(item),
      ...(input.inputs?.length ? { inputs: input.inputs } : {}),
    },
  });
}

function capabilityProviderDomain(item: CapabilityCatalogItem): string {
  if (item.providerDomain?.trim()) return item.providerDomain.trim();
  for (const candidate of [item.homepageUrl, item.endpointUrl, item.mcpUrl]) {
    if (!candidate) continue;
    try {
      return new URL(candidate).hostname;
    } catch {
      // Continue to the local, non-provider fallback below.
    }
  }
  return "opengeni.local";
}
