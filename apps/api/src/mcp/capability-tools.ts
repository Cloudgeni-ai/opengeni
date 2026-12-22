import * as z4 from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type AccessGrant,
  type CapabilityCatalogItem,
  TOOL_DISCOVERY_CARD_META_KEY,
  ToolAuthNeededPayload,
  capabilityCatalogItemIsTrustedForExposure,
} from "@opengeni/contracts";
import {
  capabilityConnectEndpoint,
  capabilityConnectInputs,
} from "@opengeni/contracts/capability-connect-inputs";
import { connectionAccountLabel } from "@opengeni/contracts/connection-account-label";
import {
  MICROSOFT_DYNAMICS_CAPABILITY_ID,
  MICROSOFT_DYNAMICS_CONNECTION_NAME,
  type MicrosoftDynamicsProduct,
  canonicalMcpEndpointUrl,
  microsoftDynamicsAddressProblem,
  microsoftDynamicsEnvironmentAddress,
  microsoftDynamicsMcpEndpoint,
  microsoftDynamicsProductForMcpUrl,
} from "@opengeni/contracts/microsoft-dynamics";
import { PERSONAL_GITHUB_CAPABILITY_ID } from "@opengeni/contracts/personal-github";
import { inChatCapabilitySetup } from "@opengeni/contracts/personal-integration-setup";
import {
  type ApiRouteDeps,
  CONNECTED_MACHINE_CAPABILITY_ID,
  type ConnectionNeedingReconnect,
  EXCEL_ADDIN_CAPABILITY_ID,
  browserExtension,
  buildCapabilityCatalog,
  builtInIntegrationDuplicated,
  builtInIntegrationPolicyApplies,
  builtInIntegrationTurnedOffDetail,
  connectedFirstCatalogMatchOrder,
  connectionReconnectDay,
  listConnectionsNeedingReconnect,
  listOwnConnectionMetadata,
  nangoBackendsFor,
  nativeConnectionCapabilityRecommendations,
  requireLiveAgentAttemptAuthorization,
  searchCapabilityCatalogItems,
  suggestCapabilityCatalogItems,
  withoutBuiltInIntegrationDuplicates,
} from "@opengeni/core";
import {
  getAttemptToolCatalog,
  getSession,
  getSessionTurnMcpAccountBindings,
  withConnectionCardNotice,
} from "@opengeni/db";
import {
  readOrganizationIntegrationPolicyForServing,
  withOrganizationIntegrationPolicyFence,
} from "@opengeni/db/organization-integration-policy";
import { appendAndPublishTurnEventsFenced } from "@opengeni/events";
import {
  marketplacePluginCapabilityItem,
  marketplacePluginCapabilityItems,
  mcpConnectionEndpointKey,
  pluginCapabilitySetup,
  pluginMcpEndpointKeys,
} from "../integrations/marketplace-plugin-catalog";
import { exactAgentAttemptClaims } from "../sandbox/agent-fleet-context";
import { capabilityAccountReadiness } from "./capability-account-readiness";
import {
  appendCapabilityCardEvent,
  capabilityReconnectCandidates,
  capabilitySetupProjection,
  reconnectChoices,
  withCapabilityReconnectSetup,
} from "./capability-setup";
import {
  type CapabilitySource,
  capabilityForSourceId,
  sourceConnector,
} from "./capability-source-ids";
import {
  browserExtensionForAgents,
  connectedMachineCardReadyMessage,
  personConnectedMachines,
} from "./connected-machine-card";
import { excelAddinSetup } from "./excel-tools";
import { personalGitHubSetup } from "./github-tools";
import {
  chatToolSelectionIncludes,
  connectableIntegrationDefinitions,
  integrationDefinitionCardPostedMessage,
  integrationDefinitionSetup,
  integrationDefinitionSetupContext,
} from "./integration-definition-capabilities";
import { ToolArgumentError, ToolRefusal } from "./tool-refusal";
import {
  type CapabilitySetupProjection,
  type JsonResult,
  MICROSOFT_DYNAMICS_SETUP_DETAIL,
  authorizeFirstPartySession,
  capabilityReconnectAccountLabel,
  capabilityRequiredVariables,
  connectingPersonGrant,
  exactAgentCommandContext,
} from "./tool-support";

/** A catalog match's connect-time inputs, which its card asks the person for. */
function connectInputsOf(
  item: CapabilityCatalogItem,
  setup: CapabilitySetupProjection,
): { connectInputs?: { id: string; label: string }[] } {
  const inputs =
    setup.status === "authorization_required" && capabilityConnectInputs(item.surfaceType);
  return inputs ? { connectInputs: inputs.map(({ id, label }) => ({ id, label })) } : {};
}

/** The workspace's own Dynamics environments: catalog entries for an exact environment endpoint. */
function microsoftDynamicsEnvironments(
  items: readonly CapabilityCatalogItem[],
): CapabilityCatalogItem[] {
  return items.filter((item) => {
    const url = item.mcpUrl ?? item.endpointUrl;
    return (
      item.kind === "mcp" &&
      !!url &&
      microsoftDynamicsProductForMcpUrl(url) !== null &&
      capabilityCatalogItemIsTrustedForExposure(item)
    );
  });
}

/**
 * The generic Microsoft Dynamics entry's setup once the workspace already has
 * environments: one this caller can use is ready, and one they can still
 * connect is offered by its own card, which needs no address. Null when there
 * are none, so the entry asks for the environment's address as before.
 */
function microsoftDynamicsSetupFromEnvironments(
  environments: readonly { item: CapabilityCatalogItem; setup: CapabilitySetupProjection }[],
): CapabilitySetupProjection | null {
  const describe = (list: typeof environments) =>
    list
      .map(({ item }) => {
        const address = microsoftDynamicsEnvironmentAddress(item.mcpUrl ?? item.endpointUrl ?? "");
        return `${item.name}${address ? ` (${address})` : ""}, capabilityId ${item.id}`;
      })
      .join("; ");
  const ready = environments.filter(({ setup }) => setup.status === "ready");
  if (ready.length > 0)
    return {
      status: "ready",
      action: null,
      detail: `Already connected and usable in this chat: ${describe(ready)}. Use its tools. Only for a different environment: ${MICROSOFT_DYNAMICS_SETUP_DETAIL}`,
    };
  const connectable = environments.filter(({ setup }) => setup.status === "authorization_required");
  if (connectable.length > 0)
    return {
      status: "authorization_required",
      action: "connect",
      detail: `This workspace already has ${describe(connectable)}. Call capability_authorization_request with ${connectable.length === 1 ? "this capabilityId" : "the capabilityId of the one the person means"}; its card signs them in without asking for the address. Only for a different environment: ${MICROSOFT_DYNAMICS_SETUP_DETAIL}`,
    };
  if (environments.length > 0)
    return {
      status: "authorization_required",
      action: "connect",
      detail: `This workspace already has ${describe(environments)}, but it is not usable in this chat: ${environments[0]!.setup.detail} Only for a different environment: ${MICROSOFT_DYNAMICS_SETUP_DETAIL}`,
    };
  return null;
}

/**
 * What a posted setup card means for the turn: the chat continues the request
 * once the person finishes it, so the agent doesn't ask them to report back.
 */
const SETUP_CARD_CONTINUES =
  "When the person who asked finishes it, you get an update and continue then, so don't ask them to tell you when they're done.";

/**
 * Why a Microsoft Dynamics address can't be connected here, in words the
 * agent can pass on, or null when it can. `product` is null when the address
 * is not a recognized Dynamics environment.
 */
function microsoftDynamicsSetupProblem(
  settings: ApiRouteDeps["settings"],
  product: MicrosoftDynamicsProduct | null,
  addressProblem: string | null = null,
): string | null {
  if (
    !settings.microsoftDynamicsClientId?.trim() ||
    !settings.microsoftDynamicsClientSecret?.trim()
  )
    return "Microsoft Dynamics isn't available on this Opengeni deployment yet. Nothing was posted; tell the person.";
  if (!product && addressProblem)
    return `${addressProblem} Nothing was posted; ask the person for that address, then call custom_mcp_setup_request again.`;
  if (!product)
    return "That isn't a Dynamics environment address. Ask the person to open Dynamics and copy the address bar (it looks like https://contoso.crm4.dynamics.com), or find Environment URL in the Power Platform admin center, then call custom_mcp_setup_request again.";
  return null;
}

/**
 * A Microsoft-hosted Dynamics or Power Platform page that is not itself an
 * environment address (for example apps.powerapps.com or home.dynamics.com).
 * Third-party Dynamics MCP servers live elsewhere and stay ordinary servers.
 */
function looksLikeMicrosoftDynamicsPage(address: string): boolean {
  try {
    const host = new URL(address).hostname.toLowerCase();
    return /(^|\.)(dynamics\.com|powerapps\.com|microsoftdynamics\.us|microsoftdynamics\.de|dynamics\.cn|appsplatform\.us)$/.test(
      host,
    );
  } catch {
    return false;
  }
}

export function registerCapabilityDiscoveryTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  json: JsonResult,
): void {
  const signedTools = grant.metadata?.["firstPartyMcpTools"];
  const secretsSelected = Array.isArray(signedTools) && signedTools.includes("secret_search");
  // The card tool comes with workspace connectors as well as with workspace
  // administration, so an agent may have it without the admin-only catalog
  // search: its description then names only where else capability IDs come from.
  const catalogSelected =
    !Array.isArray(signedTools) || signedTools.includes("capability_catalog_search");
  const connectCardLead = catalogSelected
    ? "Show a Connect card in this chat for a suitable capability returned by capability_catalog_search with setup.nextAction. "
    : "Show a Connect card in this chat for something the person must connect for the task, by the capability ID a tool result or notice names, or one named below. ";
  const catalog = () =>
    buildCapabilityCatalog({
      db: deps.db,
      workspaceId: grant.workspaceId,
      settings: deps.settings,
      subjectId: grant.subjectId,
    });
  const authorize = async () => {
    await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
  };
  // A turn's notice, tool discovery's unavailableSources and tool receipts
  // name a source by the id it runs under (a connector's server, an account
  // route, an installed integration's instance), not by its capability id.
  // The card tool takes either: the source's id finds the entry that sets it
  // up. Read only when the id is no catalog entry.
  const capabilitySource = async (
    sourceId: string,
    listed: readonly CapabilityCatalogItem[],
  ): Promise<CapabilitySource | undefined> => {
    const connector = await sourceConnector(sourceId, () =>
      getSessionTurnMcpAccountBindings(
        deps.db,
        grant.workspaceId,
        sessionId,
        exactAgentCommandContext(grant, sessionId).callerTurnId,
      ),
    );
    if (!connector) return undefined;
    const source =
      capabilityForSourceId(connector.serverId, listed, []) ??
      capabilityForSourceId(
        connector.serverId,
        listed,
        (await integrationDefinitionSetupContext(deps, grant, sessionId)).instances,
      );
    return source && connector.connectionId
      ? { ...source, connectionId: connector.connectionId }
      : source;
  };
  // Agent-only setup entries next to the workspace catalog: GitHub, Connected
  // Machine and the reviewed integration definitions this workspace can connect.
  const recommendations = () =>
    nativeConnectionCapabilityRecommendations({
      connectedMachines: deps.settings.sandboxSelfhostedEnabled,
      personalGitHub: deps.settings.githubPersonalOauthEnabled,
      personalGitHubAllRepositories: deps.settings.githubPersonalAllRepositoriesEnabled,
      browserExtension: browserExtension(deps.settings),
      integrationDefinitions: connectableIntegrationDefinitions(deps.settings, grant.workspaceId),
      ...(deps.settings.microsoftDynamicsClientId?.trim() &&
      deps.settings.microsoftDynamicsClientSecret?.trim()
        ? { microsoftDynamics: true }
        : {}),
    });
  // Indexed marketplace plugins: a person installs one from its card.
  // Without public Skill sources, a plugin that imports Skills is offered only
  // once installed: its install would be refused.
  const plugins = () => marketplacePluginCapabilityItems(deps.db, grant.workspaceId, deps.settings);
  // Connections that exist but stopped working: the workspace's shared ones
  // and those of the person this agent acts for. Read only for MCP entries and
  // never used to select credentials; a failed read just names none.
  const reconnectInventory = async (
    items: readonly CapabilityCatalogItem[],
  ): Promise<ConnectionNeedingReconnect[]> => {
    if (!items.some((item) => item.kind === "mcp")) return [];
    try {
      const subjectId = await actingHumanSubjectId();
      return await listConnectionsNeedingReconnect(deps.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId: subjectId ?? null,
        integrationBackends: await nangoBackendsFor(deps.db, deps.settings),
      });
    } catch {
      return [];
    }
  };
  // The human this agent acts for, as their own connections see them.
  const actingHumanSubjectId = async (): Promise<string | null | undefined> =>
    exactAgentAttemptClaims(grant)
      ? (await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId))
          .initiatingHumanSubjectId
      : grant.principalKind === "service" || grant.principalKind === "api_key"
        ? null
        : grant.subjectId;
  // For each OAuth connector not turned on here, the person's one own login
  // for its endpoint (the card's rule), by capability ID: the card offers to
  // use it here without a new sign-in. Read only for such entries and never
  // used to select credentials; a failed read names none.
  const ownLoginsToUseHere = async (
    items: readonly CapabilityCatalogItem[],
  ): Promise<Map<string, string>> => {
    const found = new Map<string, string>();
    const connectors = items.filter(
      (item) =>
        item.kind === "mcp" &&
        !item.enabled &&
        item.authKind === "oauth2" &&
        Boolean(item.mcpUrl ?? item.endpointUrl),
    );
    if (connectors.length === 0) return found;
    try {
      const subjectId = await actingHumanSubjectId();
      if (!subjectId) return found;
      const logins = (
        await listOwnConnectionMetadata(deps.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId,
          reach: "anywhere",
        })
      ).filter((login) => login.kind === "oauth2" && login.status === "active");
      for (const item of connectors) {
        const endpoint = item.mcpUrl ?? item.endpointUrl;
        const matching = logins.filter((login) => login.metadata.mcpUrl === endpoint);
        if (matching.length === 1)
          found.set(item.id, connectionAccountLabel(matching[0]!, item.name));
      }
    } catch {
      return found;
    }
    return found;
  };

  // Installation is workspace metadata; an enabled personal MCP is usable only
  // when its tools actually made it into this caller's immutable attempt catalog.
  // This is a readiness projection, never credential resolution or a new grant.
  // A built-in integration the organization's policy leaves out has no card:
  // its connection would be refused, so the agent says it is turned off.
  // `namedInstance`: the runtime id of the one integration instance the agent
  // named; a reviewed definition's setup then answers for that account alone.
  const projectSetups = async (
    items: CapabilityCatalogItem[],
    namedInstance?: string,
  ): Promise<CapabilitySetupProjection[]> => {
    const [setups, policy, ownLogins] = await Promise.all([
      projectSetupsAllowed(items, namedInstance),
      items.some(builtInIntegrationPolicyApplies)
        ? readOrganizationIntegrationPolicyForServing(deps.db, {
            accountId: grant.accountId,
          }).catch(() => null)
        : null,
      ownLoginsToUseHere(items),
    ]);
    return setups.map((setup, index) => {
      const item = items[index]!;
      const turnedOff = policy ? builtInIntegrationTurnedOffDetail(item, policy) : null;
      if (turnedOff && setup.status !== "ready")
        return { status: "unavailable", action: null, detail: turnedOff };
      const account = ownLogins.get(item.id);
      if (account && setup.status === "authorization_required" && setup.action === "connect")
        return {
          status: "authorization_required",
          action: "connect",
          reason: "not_enabled",
          detail: `${item.name} isn't turned on in this workspace yet, but the person already has their own ${item.name} login (${account}). Its card offers to use that login here, with no new sign-in, and turns ${item.name} on here for each person's own account. If the person may not turn it on here, the card says so and a workspace admin has to turn it on.`,
        };
      return setup;
    });
  };
  const projectSetupsAllowed = async (
    items: CapabilityCatalogItem[],
    namedInstance?: string,
  ): Promise<CapabilitySetupProjection[]> => {
    const availableServerIds = new Set<string>();
    const availableFirstPartyTools = new Set<string>();
    const acceptedServerIds = new Set<string>();
    let accountSelectionKnown = false;
    let chatIncludes = (_serverId: string) => true;
    if (
      items.some(
        (item) =>
          (item.enabled && (item.connectionRef || item.surfaceType === "first_party_fiken")) ||
          item.surfaceType === "integration_definition",
      )
    ) {
      const claims = exactAgentCommandContext(grant, sessionId);
      chatIncludes = chatToolSelectionIncludes(
        await getSession(deps.db, grant.workspaceId, sessionId),
      );
      const attemptCatalog = await getAttemptToolCatalog(deps.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        attemptId: claims.callerAttemptId,
      });
      if (
        attemptCatalog?.sessionId === sessionId &&
        attemptCatalog.turnId === claims.callerTurnId &&
        attemptCatalog.executionGeneration === claims.callerExecutionGeneration
      ) {
        for (const entry of attemptCatalog.entries) {
          availableServerIds.add(entry.identity.serverId);
          if (entry.identity.serverId === "opengeni")
            availableFirstPartyTools.add(entry.identity.toolName);
        }
        const bindings = await getSessionTurnMcpAccountBindings(
          deps.db,
          grant.workspaceId,
          sessionId,
          claims.callerTurnId,
        );
        accountSelectionKnown = bindings !== null;
        const readiness = capabilityAccountReadiness(availableServerIds, bindings);
        for (const id of readiness.available) availableServerIds.add(id);
        for (const id of readiness.accepted) acceptedServerIds.add(id);
      }
    }
    // One read of the person's integration accounts and this chat's tool
    // selection for every definition item.
    const allInstances = items.some((item) => item.surfaceType === "integration_definition")
      ? await integrationDefinitionSetupContext(deps, grant, sessionId)
      : null;
    const integrationContext =
      allInstances && namedInstance
        ? {
            ...allInstances,
            instances: allInstances.instances.filter(
              (instance) => instance.serverId === namedInstance,
            ),
          }
        : allInstances;
    return await Promise.all(
      items.map((item) =>
        item.id === EXCEL_ADDIN_CAPABILITY_ID
          ? excelAddinSetup(deps, grant, sessionId)
          : item.id === PERSONAL_GITHUB_CAPABILITY_ID
            ? personalGitHubSetup(deps, grant, sessionId)
            : item.kind === "plugin"
              ? pluginCapabilitySetup(item)
              : item.surfaceType === "integration_definition"
                ? integrationDefinitionSetup(item, integrationContext!, availableServerIds)
                : capabilitySetupProjection(
                    deps,
                    grant.workspaceId,
                    item,
                    availableServerIds,
                    acceptedServerIds,
                    accountSelectionKnown,
                    availableFirstPartyTools,
                    new Set((grant.metadata?.firstPartyMcpTools as string[] | undefined) ?? []),
                    chatIncludes,
                  ),
      ),
    );
  };
  // The workspace's Dynamics environments with this caller's setup for each.
  const dynamicsEnvironmentSetups = async (items?: readonly CapabilityCatalogItem[]) => {
    const environments = microsoftDynamicsEnvironments(items ?? (await catalog()).items);
    if (environments.length === 0) return [];
    const setups = await projectSetups(environments);
    return environments.map((item, index) => ({ item, setup: setups[index]! }));
  };
  // The generic Dynamics entry reflects environments already here, so an agent
  // is not told to ask for an address of an environment that is connected.
  // `catalogItems`: the workspace catalog when the caller already read it.
  const setupProjections = async (
    items: CapabilityCatalogItem[],
    catalogItems?: readonly CapabilityCatalogItem[],
    namedInstance?: string,
  ) => {
    const setups = await projectSetups(items, namedInstance);
    const index = items.findIndex((item) => item.id === MICROSOFT_DYNAMICS_CAPABILITY_ID);
    if (index === -1 || setups[index]!.status === "unavailable") return setups;
    const fromEnvironments = microsoftDynamicsSetupFromEnvironments(
      await dynamicsEnvironmentSetups(catalogItems),
    );
    if (fromEnvironments) setups[index] = fromEnvironments;
    return setups;
  };

  server.registerTool(
    "capability_catalog_search",
    {
      description:
        "Find integrations in the reviewed workspace catalog when the user asks to add one or needed access is missing. Search by integration name or task outcome; names are matched with typo tolerance, and a match with approximate: true matched only by a near spelling. Matches with kind plugin are plugins: bundles of Skills and MCP servers that the person installs for the workspace from the card. Results describe setup status and provide setup.nextAction when human setup can be requested. Use available tools directly for ready candidates. When matches is empty, suggestions lists the closest catalog names: check whether one is what the user meant (or ask) before saying an integration does not exist. This reads metadata only and does not connect or authorize anything.",
      inputSchema: {
        query: z4.string().min(1).max(500),
        limit: z4.number().int().min(1).max(20).optional(),
      },
    },
    async ({ query, limit }) => {
      await authorize();
      const [current, pluginItems] = await Promise.all([catalog(), plugins()]);
      // One service is offered once: a registry entry that duplicates a
      // built-in integration this deployment offers is left out.
      const candidates = withoutBuiltInIntegrationDuplicates([
        ...current.items,
        ...recommendations(),
        ...pluginItems,
      ]);
      const ranked = searchCapabilityCatalogItems(candidates, query, limit ?? 8);
      // A plugin installs for the whole workspace. When the catalogue also
      // offers one of its MCP servers as a connection, its setup names that
      // connection for requests about the person's own account. Matches and
      // their order are unchanged.
      const pluginEndpoints = new Set(
        ranked.flatMap(({ item }) =>
          item.kind === "plugin" && !item.enabled ? pluginMcpEndpointKeys(item) : [],
        ),
      );
      const connections =
        pluginEndpoints.size === 0
          ? []
          : [
              ...new Map(
                candidates
                  .filter((item) => {
                    if (item.kind !== "mcp" || !capabilityCatalogItemIsTrustedForExposure(item))
                      return false;
                    const key = mcpConnectionEndpointKey(item.mcpUrl ?? item.endpointUrl);
                    return key !== null && pluginEndpoints.has(key);
                  })
                  .map((item) => [item.id, item] as const),
              ).values(),
            ];
      const [projected, inventory] = await Promise.all([
        setupProjections([...ranked.map(({ item }) => item), ...connections], current.items),
        reconnectInventory(ranked.map(({ item }) => item)),
      ]);
      const setups = projected.slice(0, ranked.length);
      const usableConnections = connections.filter(
        (_, index) => projected[ranked.length + index]!.status !== "unavailable",
      );
      for (const [index, { item }] of ranked.entries()) {
        // A plugin that is only a built-in the organization turned off keeps
        // that answer: it has no card.
        if (item.kind !== "plugin" || item.enabled || setups[index]!.status === "unavailable")
          continue;
        const endpoints = new Set(pluginMcpEndpointKeys(item));
        setups[index] = pluginCapabilitySetup(
          item,
          usableConnections
            .filter((connection) =>
              endpoints.has(mcpConnectionEndpointKey(connection.mcpUrl ?? connection.endpointUrl)!),
            )
            .map((connection) => ({ capabilityId: connection.id, name: connection.name })),
        );
      }
      // A service the person can already use comes before a same-category
      // one they would still have to connect, unless the query names it.
      const order = connectedFirstCatalogMatchOrder(
        ranked,
        setups.map((setup) => setup.status === "ready"),
      );
      const matches = order.map((index) => {
        const { item, matchedOn, approximate } = ranked[index]!;
        const setup = withCapabilityReconnectSetup(
          item,
          setups[index]!,
          capabilityReconnectCandidates(item, inventory),
        );
        return {
          capabilityId: item.id,
          name: item.name,
          description: item.description,
          kind: item.kind,
          source: item.source,
          category: item.category,
          tags: item.tags.slice(0, 16),
          providerDomain: item.providerDomain,
          authKind: item.authKind,
          tier: item.tier,
          matchedOn,
          approximate,
          setup: {
            ...setup,
            requiredVariables: capabilityRequiredVariables(item),
            ...connectInputsOf(item, setup),
            nextAction:
              setup.status === "authorization_required" ||
              setup.reconnect?.some((account) => account.reconnectHere)
                ? { toolName: "capability_authorization_request", capabilityId: item.id }
                : null,
          },
        };
      });
      // A miss must not read as "this integration does not exist" while the
      // workspace catalog has entries: return the closest names, clearly
      // labelled as suggestions rather than matches.
      const suggestions =
        matches.length === 0
          ? suggestCapabilityCatalogItems(candidates, query, 5).map(({ item, similarity }) => ({
              capabilityId: item.id,
              name: item.name,
              kind: item.kind,
              source: item.source,
              providerDomain: item.providerDomain,
              similarity,
            }))
          : [];
      return json({
        query,
        matches,
        suggestions,
        ...(suggestions.length > 0
          ? {
              note: "No catalog entry matched this query. suggestions are the closest names in this workspace catalog, not matches; check whether one is what the user meant before concluding the integration does not exist.",
            }
          : {}),
      });
    },
  );

  server.registerTool(
    "capability_authorization_request",
    {
      description:
        (deps.settings.githubPersonalOauthEnabled
          ? connectCardLead +
            "Supply its capability ID and a brief rationale explaining how it helps the task; no separate confirmation is needed before showing the card. Requesting setup needs no integration-management permission and grants no access. The authenticated human completes setup through the card; never ask them to paste credentials into chat. Do not request another card for the same pending setup, or for a candidate reported ready or unavailable. GitHub App (api:github-app), Your GitHub (api:github-personal) and Connected Machine (api:connected-machine) are exceptions: when already connected their card is still shown, listing repositories or machines the person can use in this chat. For 'connect my GitHub' or 'do it as me' use api:github-personal; for 'install the GitHub app' use api:github-app. Use api:connected-machine when the person should connect their own computer: the card gives them a one-line connect command and the " +
            browserExtension(deps.settings).name +
            " Chrome extension link; never paste an enroll token into the chat yourself."
          : connectCardLead +
            "Supply its capability ID and a brief rationale explaining how it helps the task; no separate confirmation is needed before showing the card. Requesting setup needs no integration-management permission and grants no access. The authenticated human completes setup through the card; never ask them to paste credentials into chat. Do not request another card for the same pending setup, or for a candidate reported ready or unavailable. GitHub App (api:github-app) and Connected Machine (api:connected-machine) are exceptions: when already connected their card is still shown, listing repositories or machines the person can use in this chat. Use api:connected-machine when the person should connect their own computer: the card gives them a one-line connect command and the " +
            browserExtension(deps.settings).name +
            " Chrome extension link; never paste an enroll token into the chat yourself.") +
        (secretsSelected
          ? ' For a single password, API key or code for a service with no connector here, ask with a kind: "secret" question in request_human_input instead; you get a saved reference back.'
          : ""),
      inputSchema: {
        capabilityId: z4.string().min(1).max(512),
        rationale: z4.string().min(1).max(2000),
        connectionId: z4
          .string()
          .uuid()
          .optional()
          .describe(
            "When setup.reconnect lists accounts that stopped working: the connectionId of the one to reconnect. The card then reconnects that same account.",
          ),
        inputs: z4
          .record(z4.string().min(1).max(64), z4.string().max(2048))
          .optional()
          .describe(
            "When setup.connectInputs lists values the card asks for: those the person already gave, by id. The card shows them filled in.",
          ),
      },
    },
    async ({ capabilityId, rationale, connectionId, inputs }, extra) => {
      // No values is the same as no inputs.
      const suppliedInputs = inputs && Object.keys(inputs).length > 0 ? inputs : undefined;
      await authorize();
      // Tool discovery shows a card for a search that clearly names one
      // integration; it shows that card at most once per chat.
      const fromDiscovery = extra?._meta?.[TOOL_DISCOVERY_CARD_META_KEY] === true;
      const current = await catalog();
      // What the card's message adds about connections already here.
      let alsoHere = "";
      // The agent's inputs chose an existing connection instead of a card field.
      let inputsConsumed = false;
      // The agent's inputs name a connection not here yet: the card asks for
      // it even when another connection of the entry is ready.
      let anotherConnection = false;
      const listed = [...current.items, ...recommendations()];
      // A source named by the id it runs under: its entry, and the account
      // it names, which setup answers for instead of a sibling account.
      let namedSource: CapabilitySource | undefined;
      let item =
        listed.find((candidate) => candidate.id === capabilityId) ??
        (await marketplacePluginCapabilityItem(
          deps.db,
          grant.workspaceId,
          capabilityId,
          deps.settings,
        ));
      if (!item) {
        namedSource = await capabilitySource(capabilityId, listed);
        item = namedSource?.item;
      }
      if (!item || !capabilityCatalogItemIsTrustedForExposure(item)) {
        throw new ToolArgumentError("Unknown or untrusted capability; search the catalog again.");
      }
      // A registry entry for a service this deployment connects through its
      // built-in integration gets the built-in's card.
      item = builtInIntegrationDuplicated(item, listed) ?? item;
      // Each Dynamics connection is one customer environment. An environment
      // already here answers for the generic entry: ready when this caller can
      // use it, else its own card (which needs no address) when it is the only
      // one. Otherwise the card needs the environment's address, which only
      // the person knows.
      if (item.id === MICROSOFT_DYNAMICS_CAPABILITY_ID) {
        const [own] = await projectSetups([item]);
        if (own?.status === "unavailable")
          return json({
            capabilityId: item.id,
            status: "unavailable",
            cardShown: false,
            message: own.detail,
          });
        const environments = await dynamicsEnvironmentSetups(current.items);
        const fromEnvironments = microsoftDynamicsSetupFromEnvironments(environments);
        // Inputs that name an environment already here answer with that
        // environment. Inputs that name another one, or can't be used, get
        // the card that asks for it.
        const named = suppliedInputs
          ? capabilityConnectEndpoint(item.surfaceType, suppliedInputs)
          : null;
        const namedHere =
          named && "endpointUrl" in named
            ? environments.find(
                ({ item: environment }) =>
                  (environment.mcpUrl ?? environment.endpointUrl) === named.endpointUrl,
              )
            : undefined;
        if (namedHere) {
          item = namedHere.item;
          inputsConsumed = true;
        } else if (suppliedInputs) {
          anotherConnection = true;
        } else {
          if (fromEnvironments?.status === "ready")
            return json({
              capabilityId: item.id,
              status: "ready",
              cardShown: false,
              message: fromEnvironments.detail,
            });
          // The only environment this person can still connect needs no
          // address.
          const connectable = environments.filter(
            ({ setup }) => setup.status === "authorization_required",
          );
          if (connectable.length === 1) item = connectable[0]!.item;
          else if (fromEnvironments) alsoHere = ` ${fromEnvironments.detail}`;
        }
      }
      const [[projected], inventory] = await Promise.all([
        setupProjections([item], undefined, namedSource?.instanceServerId),
        reconnectInventory([item]),
      ]);
      if (!projected) throw new Error("Capability setup projection is unavailable.");
      const setup: CapabilitySetupProjection =
        anotherConnection && projected.status === "ready"
          ? { status: "authorization_required", action: "connect", detail: projected.detail }
          : projected;
      // An account of this entry that stopped working is reconnected in place:
      // a first-time Connect cannot replace it. The agent names the one the
      // task needs; without a name, the only one here is used while no
      // account is ready for this turn.
      const candidates = capabilityReconnectCandidates(item, inventory);
      let reconnect: ConnectionNeedingReconnect | undefined;
      // The account a named source runs as is the one to reconnect.
      const namedReconnect = namedSource?.connectionId
        ? candidates.find((candidate) => candidate.connectionId === namedSource!.connectionId)
        : undefined;
      if (connectionId !== undefined) {
        reconnect = candidates.find((candidate) => candidate.connectionId === connectionId);
        if (!reconnect)
          throw new ToolArgumentError(
            `That connectionId is not an account of ${item.name} that stopped working. ${reconnectChoices(item, candidates)}`,
          );
      } else if (namedReconnect) {
        reconnect = namedReconnect;
      } else if (setup.status !== "ready") {
        const here = candidates.filter((candidate) => candidate.addedHere);
        if (here.length > 1)
          throw new ToolArgumentError(
            `Several ${item.name} accounts stopped working. ${reconnectChoices(item, here)}`,
          );
        reconnect = here[0];
      }
      if (reconnect && !reconnect.addedHere)
        throw new ToolRefusal(
          `${reconnect.account} was added in another workspace, so a card here can't reconnect it. Tell the person to reconnect it from Connections in the workspace where it was added.`,
        );
      // GitHub is the one capability whose card stays useful once connected:
      // it lists the shared repositories with a "Use" action that attaches one
      // to this chat, so a ready GitHub still gets its card.
      const githubCardWhenReady =
        setup.status === "ready" &&
        (item.id === "api:github-app" || item.id === PERSONAL_GITHUB_CAPABILITY_ID);
      // The machine card likewise lists connected machines with "Use in this
      // chat" and can connect another, so it is shown when machines exist too.
      const machineCardWhenReady =
        setup.status === "ready" && item.id === CONNECTED_MACHINE_CAPABILITY_ID;
      if (setup.status === "ready" && !githubCardWhenReady && !machineCardWhenReady && !reconnect) {
        return json({
          capabilityId: item.id,
          status: "ready",
          cardShown: false,
          message: setup.detail,
        });
      }
      if (setup.status === "unavailable" && !reconnect) {
        return json({
          capabilityId: item.id,
          status: "unavailable",
          cardShown: false,
          message: setup.detail,
        });
      }
      // The card offers only what the person's own grant can finish, by the
      // same rule. When it says they can't connect here, the agent must not
      // send them to it. The person is the human this agent acts for, with
      // the access their chat has: what their sign-in could do when they sent
      // this turn's message, or their latest one here for a turn the platform
      // started (an embed's token narrows it, and their own workspace counts
      // without a membership), else their membership. Without either there is
      // nothing to say beyond the card.
      const person = await connectingPersonGrant(deps.db, grant, sessionId);
      const memberIntegrationSetup =
        person === null
          ? undefined
          : await withOrganizationIntegrationPolicyFence(
              deps.db,
              { accountId: grant.accountId, workspaceId: grant.workspaceId },
              async (_tx, policy) => policy.personalIntegrationSetup,
            ).catch(() => undefined);
      const personCannotConnect =
        person !== null &&
        inChatCapabilitySetup(person, item.id, item, memberIntegrationSetup).kind === "unavailable";
      // A card for a new connection asks for the entry's connect-time inputs,
      // filled in with what the agent passed when that is usable.
      const declaredInputs = reconnect ? null : capabilityConnectInputs(item.surfaceType);
      const supplied = declaredInputs && suppliedInputs ? suppliedInputs : null;
      const suppliedEndpoint = supplied
        ? capabilityConnectEndpoint(item.surfaceType, supplied)
        : null;
      const cardInputs = declaredInputs?.map((input) => {
        const value = supplied?.[input.id]?.trim();
        return {
          ...input,
          ...(value && suppliedEndpoint && "endpointUrl" in suppliedEndpoint ? { value } : {}),
        };
      });
      const { eventId, alreadyShown } = await appendCapabilityCardEvent(deps, grant, sessionId, {
        item,
        action: reconnect ? "connect" : (setup.action ?? "connect"),
        rationale,
        ...(reconnect ? { reconnect } : {}),
        ...(cardInputs ? { inputs: cardInputs } : {}),
        // Tool discovery's card is not posted again until the person writes.
        // A model call always posts: a card whose state changed (a machine
        // just connected) is worth showing again.
        ...(fromDiscovery ? { once: "since_latest_message" as const } : {}),
      });
      // Every result says whether a card is in the chat, so a caller can
      // never report one that was not shown. A card already there keeps the
      // status and guidance it would have had, and says it was not reposted.
      const shown = { cardShown: eventId !== null, ...(alreadyShown ? { alreadyShown } : {}) };
      const inputsUnused =
        suppliedInputs && !declaredInputs && !inputsConsumed
          ? " The inputs you passed were not used: this card asks for none."
          : "";
      const posted = (body: { message: string } & Record<string, unknown>) =>
        json({
          ...body,
          message: `${
            alreadyShown
              ? `${body.message.replace(" was posted", " is already in this chat")} It was not posted again.`
              : body.message
          }${inputsUnused}`,
        });
      if (reconnect) {
        return posted({
          capabilityId: item.id,
          status: "authorization_requested",
          action: "connect",
          connectionId: reconnect.connectionId,
          eventId,
          ...shown,
          message: personCannotConnect
            ? `The card was posted, but this person can't reconnect ${item.name} from here: their access doesn't allow it, and the card tells them so. Tell them ${reconnect.account} stopped working on ${connectionReconnectDay(reconnect.since)} and that whoever manages this app has to reconnect it. Nothing is reconnected.`
            : `The card to reconnect ${capabilityReconnectAccountLabel(item, reconnect)} was posted. It signs in again to that same account, which stopped working on ${connectionReconnectDay(reconnect.since)}; nothing is reconnected yet. Tell the person plainly that it stopped working and that the card reconnects it. It works from their next message after reconnecting.`,
        });
      }
      if (machineCardWhenReady) {
        return posted({
          capabilityId: item.id,
          status: "ready",
          eventId,
          ...shown,
          message: connectedMachineCardReadyMessage(
            await personConnectedMachines(deps, grant, sessionId),
            browserExtensionForAgents(deps.settings),
          ),
        });
      }
      if (githubCardWhenReady) {
        return posted({
          capabilityId: item.id,
          status: "ready",
          eventId,
          ...shown,
          message:
            item.id === PERSONAL_GITHUB_CAPABILITY_ID
              ? `${setup.detail} The Your GitHub card is in this chat: the person can choose which repositories the agent may use as them.`
              : `${setup.detail} The GitHub card is in this chat: the person picks a repository with its "Use" button, which attaches it to this chat.`,
        });
      }
      // The connector isn't on here, and its card uses the person's own login.
      const notEnabled =
        setup.status === "authorization_required" && setup.reason === "not_enabled";
      return posted({
        capabilityId: item.id,
        status: "authorization_requested",
        action: setup.action,
        ...(notEnabled ? { reason: "not_enabled" } : {}),
        eventId,
        ...shown,
        message: personCannotConnect
          ? item.kind === "plugin"
            ? `The card was posted, but this person can't install the ${item.name} plugin: installing plugins needs permission to manage this workspace's plugins, and the card tells them so. Don't ask them to use the card. Tell them a workspace admin has to install it. Nothing is installed.`
            : `The card was posted, but this person can't connect ${item.name} from here: their access doesn't allow it, and the card tells them so. Don't ask them to use the card or sign in. Tell them that whoever manages this app has to allow it first. Nothing is connected.`
          : notEnabled
            ? `The card was posted. ${item.name} isn't turned on in this workspace yet; the card offers to use the person's existing ${item.name} login here, with no new sign-in, and turns ${item.name} on here for each person's own account. Nothing is turned on yet. Don't ask them to sign in again. If the card says only an admin can turn it on, tell them a workspace admin has to turn ${item.name} on. ${SETUP_CARD_CONTINUES}`
            : item.id === CONNECTED_MACHINE_CAPABILITY_ID
              ? "The Connected Machine card was posted. It shows the person what to do, so do not describe its buttons or steps; nothing is connected yet. Do not paste an enroll token into the chat."
              : item.id === EXCEL_ADDIN_CAPABILITY_ID
                ? "The Excel add-in card was posted with its install link and steps, so do not repeat them; no workbook is connected yet. excel_run works once the person opens the add-in in their workbook."
                : declaredInputs
                  ? `The card was posted. It asks the person for the ${declaredInputs.map((input) => input.label.toLowerCase()).join(" and ")}, then signs them in; nothing is connected yet.${suppliedEndpoint && "problem" in suppliedEndpoint ? ` What you passed was not filled in: ${suppliedEndpoint.problem}` : ""} ${SETUP_CARD_CONTINUES}${alsoHere}`
                  : item.surfaceType === "integration_definition"
                    ? integrationDefinitionCardPostedMessage(item)
                    : item.kind === "plugin"
                      ? `The ${item.name} plugin card was posted. The person reviews what it adds and installs it for the workspace; nothing is installed yet. Once they do, its Skills are yours from your next turn, and its MCP servers may still need connecting: search the catalog for them then.`
                      : `The recommendation was posted for human confirmation. No access has been granted yet. ${SETUP_CARD_CONTINUES}`,
      });
    },
  );

  server.registerTool(
    "custom_mcp_setup_request",
    {
      description:
        "Prepare a remote HTTPS MCP connection when the person has the missing key. Search the catalog first and reuse available connections. Use only an endpoint supplied by the user or reliable documentation. For API-key or bearer auth, include explicit personal/workspace ownership and the complete non-secret mcpSetup (matching name and endpointUrl, fixed non-secret headers, secret references with any prefix/suffix, and labeled secret fields). The inline card asks only for those secret values; never put credentials in these tool arguments or chat. If you already have the key and delegated connections:read, connections:write and capabilities:manage, use environmentCodemodeClient().sessionRequest with the native /v1/workspaces/site-host/connect/attempts begin/advance lifecycle and the same mcpSetup; supply values only in that protected credential request, not a tool call. No human card is needed for that authorized path. Omit ownership/mcpSetup for a legacy server-review or OAuth setup. Posting this card does not contact or connect the server.",
      inputSchema: {
        name: z4.string().trim().min(1).max(256),
        endpointUrl: z4
          .string()
          .url()
          .max(2048)
          .refine((url) => {
            // An unreadable Dynamics address is answered with what to paste instead.
            if (microsoftDynamicsMcpEndpoint(url) || microsoftDynamicsAddressProblem(url))
              return true;
            const parsed = new URL(url);
            return (
              parsed.protocol === "https:" &&
              !parsed.username &&
              !parsed.password &&
              !parsed.hash &&
              !parsed.search
            );
          }),
        rationale: z4.string().trim().min(1).max(2000),
        ownership: z4.enum(["personal", "workspace"]).optional(),
        mcpSetup: z4
          .object({
            name: z4.string().trim().min(1).max(256),
            endpointUrl: z4.string().url().max(2048),
            headers: z4
              .array(
                z4.union([
                  z4
                    .object({
                      name: z4.string().min(1).max(256),
                      value: z4.string().min(1).max(16_384),
                    })
                    .strict(),
                  z4
                    .object({
                      name: z4.string().min(1).max(256),
                      secret: z4.string().min(1).max(64),
                      prefix: z4.string().max(16_384).optional(),
                      suffix: z4.string().max(16_384).optional(),
                    })
                    .strict(),
                ]),
              )
              .min(1)
              .max(32),
            secretFields: z4
              .array(
                z4
                  .object({
                    id: z4.string().min(1).max(64),
                    label: z4.string().min(1).max(256),
                  })
                  .strict(),
              )
              .max(32),
          })
          .strict()
          .optional(),
      },
    },
    async ({ name, endpointUrl: suppliedEndpointUrl, rationale, ownership, mcpSetup }) => {
      await authorize();
      // A Dynamics environment address becomes its connection endpoint and
      // signs in through Microsoft; say plainly when this deployment can't.
      const dynamics = microsoftDynamicsMcpEndpoint(suppliedEndpointUrl);
      const addressProblem = dynamics ? null : microsoftDynamicsAddressProblem(suppliedEndpointUrl);
      if (
        dynamics ||
        addressProblem ||
        (name.trim().toLowerCase() === MICROSOFT_DYNAMICS_CONNECTION_NAME.toLowerCase() &&
          looksLikeMicrosoftDynamicsPage(suppliedEndpointUrl))
      ) {
        const unavailable = microsoftDynamicsSetupProblem(
          deps.settings,
          dynamics?.product ?? null,
          addressProblem,
        );
        if (unavailable) return json({ status: "unavailable", message: unavailable });
      }
      const endpointUrl = dynamics
        ? dynamics.mcpUrl
        : mcpSetup
          ? suppliedEndpointUrl
          : canonicalMcpEndpointUrl(suppliedEndpointUrl);
      if (dynamics) mcpSetup = undefined;
      const payload = ToolAuthNeededPayload.parse({
        serverId: "opengeni",
        toolName: "custom_mcp_setup_request",
        providerDomain: new URL(endpointUrl).hostname,
        reason: "missing_connection",
        setupRequest: {
          kind: "mcp",
          name,
          endpointUrl,
          rationale,
          ...(ownership ? { ownership } : {}),
          ...(mcpSetup ? { mcpSetup } : {}),
        },
      });
      const current = await catalog();
      const candidates = current.items.filter(
        (item) => item.kind === "mcp" && item.endpointUrl === endpointUrl && !item.stale,
      );
      // Workspace is the default scope in public connection projections. Match
      // scope before choosing a catalog entry; one endpoint can have both.
      const existing = mcpSetup
        ? candidates.find(
            (item) =>
              item.connectionRef &&
              (item.connectionRef.subjectScope ?? "workspace") ===
                (ownership === "personal" ? "subject" : "workspace"),
          )
        : candidates[0];
      const setup =
        existing?.enabled && mcpSetup ? (await setupProjections([existing]))[0] : undefined;
      // A missing tool does not establish that the saved key is missing. Keep
      // unknown discovery failures distinct from an actual connect request.
      const reusablePrepared = setup && setup.status !== "authorization_required";
      if (existing && (!mcpSetup || reusablePrepared)) {
        return json({
          status: "already_in_catalog",
          capabilityId: existing.id,
          ...(setup ? { setup } : {}),
          message: "Use the catalog authorization flow for this server instead.",
        });
      }
      const claims = exactAgentCommandContext(grant, sessionId);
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
        throw new ToolRefusal("The calling turn was replaced before the setup request committed.");
      }
      return json({
        status: "setup_requested",
        eventId: appended.events[0]?.id ?? null,
        message: mcpSetup
          ? `The prepared connection card was posted. The person enters only the missing key in its protected fields. No server was added or contacted. ${SETUP_CARD_CONTINUES}`
          : `The human review card was posted. No server was added or contacted. ${SETUP_CARD_CONTINUES}`,
      });
    },
  );
}
