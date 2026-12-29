import type { Settings } from "@opengeni/config";
import type {
  McpAccountRouteLabel,
  McpConnectionAccountBinding,
  ToolRef,
} from "@opengeni/contracts";
import type { ApiIntegrationRuntime } from "@opengeni/db";
import { integrationDefinitionById } from "@opengeni/capabilities";
import { integrationDefinitionCategory } from "./capabilities/recommendations";

// Accepted turns keep the labels they were admitted with, including the older words.
const ACCOUNT_SCOPE_SUFFIX = / · (?:Yours|Shared|Only me|This workspace)$/u;

/**
 * The kind of need an account serves: its connector's catalog category. The
 * catalog's default category ("integrations") and the one every custom server
 * gets ("custom") say where a server came from, not what it is for, so they
 * are no kind.
 */
export function connectedAccountKind(category: string | null | undefined): string | undefined {
  return category && category !== "integrations" && category !== "custom" ? category : undefined;
}

/** "alice@example.com · Yours" → "alice@example.com". */
export function accountIdentity(binding: McpConnectionAccountBinding): string {
  return binding.accountLabel.replace(ACCOUNT_SCOPE_SUFFIX, "") || binding.accountLabel;
}

/** Who can use the account, in the words people see: "Yours" or "Shared". */
function accountScope(binding: McpConnectionAccountBinding): "Yours" | "Shared" {
  return binding.subjectScope === "subject" ? "Yours" : "Shared";
}

/**
 * One connector's accounts in the order the turn offers them: the person's
 * own before shared ones, otherwise as accepted. Tools of several accounts
 * tie in search, and the first listed wins the tie.
 */
function personalFirst<T extends { subjectScope: McpConnectionAccountBinding["subjectScope"] }>(
  bindings: readonly T[],
): T[] {
  return [
    ...bindings.filter((binding) => binding.subjectScope === "subject"),
    ...bindings.filter((binding) => binding.subjectScope !== "subject"),
  ];
}

/**
 * The labels of one connector's accounts in a turn. People only need the
 * account to tell several apart. Two accounts with the same identity (personal
 * and workspace) keep their scope to stay distinct. The model always sees the
 * scope, so a personal and a shared account never read the same.
 *
 * With several accounts, the person's own account is the connector's default
 * when it is the only one of theirs; every route names it. Several of the
 * person's own, or only shared ones, have no default.
 */
function accountRouteLabels(
  connector: string,
  bindings: readonly McpConnectionAccountBinding[],
  kind?: string,
): McpAccountRouteLabel[] {
  const identities = bindings.map(accountIdentity);
  const models = bindings.map(
    (binding, index) => `${connector} — ${identities[index]!} · ${accountScope(binding)}`,
  );
  const own = bindings.flatMap((binding, index) =>
    binding.subjectScope === "subject" ? [index] : [],
  );
  const defaultAccount = bindings.length > 1 && own.length === 1 ? models[own[0]!] : undefined;
  return bindings.map((binding, index) => {
    const identity = identities[index]!;
    const account =
      bindings.length < 2
        ? undefined
        : identities.indexOf(identity) === identities.lastIndexOf(identity)
          ? identity
          : `${identity} · ${accountScope(binding)}`;
    return {
      model: models[index]!,
      connector,
      providerDomain: binding.providerDomain,
      ...(account ? { account } : {}),
      ...(defaultAccount ? { defaultAccount } : {}),
      ...(kind ? { kind } : {}),
    };
  });
}

/** Expand only after canonical tool-policy admission. Aliases are execution
 * identities, never an alternate way to gain admission to a connector. */
/**
 * Why a selected connection-backed connector has no account route this turn:
 * no account was accepted for it (`no_account`), the accepted accounts no
 * longer fit its current setup (`account_setup_changed`), or it uses the
 * superseded host sign-in (`unsupported_sign_in`).
 */
export type McpAccountRouteGapReason =
  | "no_account"
  | "account_setup_changed"
  | "unsupported_sign_in";

/** A selected connector the expansion dropped, so the turn can say so. */
export type McpAccountRouteGap = {
  id: string;
  name: string;
  reason: McpAccountRouteGapReason;
};

export function expandMcpAccountRoutes(input: {
  settings: Settings;
  tools: ToolRef[];
  bindings: readonly McpConnectionAccountBinding[] | null | undefined;
  /** Catalog categories by canonical server ID, naming the need each connector serves. */
  categories?: ReadonlyMap<string, string>;
}): {
  settings: Settings;
  tools: ToolRef[];
  accountLabels: ReadonlyMap<string, McpAccountRouteLabel>;
  /** Selected connectors left without any account route, sorted by id. */
  unavailable: McpAccountRouteGap[];
} {
  // Only historical work has no binding snapshot. A present empty snapshot is
  // an explicit lack of account authority, never a request for current defaults.
  if (input.bindings == null) {
    return {
      settings: input.settings,
      tools: input.tools,
      accountLabels: new Map(),
      unavailable: [],
    };
  }
  const configured = new Map(input.settings.mcpServers.map((server) => [server.id, server]));
  const byCanonical = new Map<string, McpConnectionAccountBinding[]>();
  const routes = new Set<string>();
  const accounts = new Set<string>();
  for (const binding of input.bindings) {
    const account = JSON.stringify([binding.canonicalServerId, binding.connectionId]);
    if (
      routes.has(binding.serverId) ||
      accounts.has(account) ||
      configured.has(binding.serverId) ||
      (binding.subjectScope === "subject") !== (binding.ownerSubjectId !== null) ||
      binding.connectionRef.authoritySource === "host" ||
      binding.connectionRef.connectionId !== binding.connectionId ||
      binding.connectionRef.subjectScope !== binding.subjectScope ||
      binding.connectionRef.providerDomain !== binding.providerDomain ||
      binding.connectionRef.kind !== binding.kind
    ) {
      throw new Error("Invalid accepted MCP account route");
    }
    routes.add(binding.serverId);
    accounts.add(account);
    const siblings = byCanonical.get(binding.canonicalServerId) ?? [];
    siblings.push(binding);
    byCanonical.set(binding.canonicalServerId, siblings);
  }
  const servers: Settings["mcpServers"] = [];
  const tools: ToolRef[] = [];
  const accountLabels = new Map<string, McpAccountRouteLabel>();
  const unavailable = new Map<string, McpAccountRouteGap>();
  const gap = (
    canonical: Settings["mcpServers"][number],
    reason: McpAccountRouteGapReason,
  ): void => {
    unavailable.set(canonical.id, {
      id: canonical.id,
      name: canonical.name ?? canonical.id,
      reason: canonical.connectionRef?.authoritySource === "host" ? "unsupported_sign_in" : reason,
    });
  };
  for (const tool of input.tools) {
    const bindings = byCanonical.get(tool.id);
    const canonical = configured.get(tool.id);
    // A connector reconfigured after acceptance (removed, made public, or moved
    // to another provider) drops its frozen account routes. The route is
    // never rebound to the new configuration, and the rest of the turn keeps
    // its other tools instead of failing on one stale connector. A selected
    // connector that was accepted with no account at all (the person was not
    // signed in, or their sign-in was not usable in this workspace then) is
    // dropped too. Both are reported, never silently missing.
    if (!bindings || !canonical?.connectionRef) {
      if (!canonical?.connectionRef) tools.push(tool);
      else gap(canonical, "no_account");
      continue;
    }
    const usable = personalFirst(
      bindings.filter(
        (binding) =>
          canonical.connectionRef!.authoritySource !== "host" &&
          canonical.connectionRef!.providerDomain === binding.providerDomain &&
          (!canonical.connectionRef!.kind || canonical.connectionRef!.kind === binding.kind),
      ),
    );
    if (usable.length === 0) gap(canonical, "account_setup_changed");
    const connector = canonical.name ?? canonical.id;
    const labels = accountRouteLabels(
      connector,
      usable,
      connectedAccountKind(input.categories?.get(canonical.id)),
    );
    for (const [index, binding] of usable.entries()) {
      // Static headers can belong to the formerly selected account. Credentials
      // for account-qualified routes come exclusively from the native resolver.
      const { headers: _headers, ...config } = canonical;
      const label = labels[index]!;
      servers.push({
        ...config,
        id: binding.serverId,
        name: label.model,
        connectionRef: structuredClone(binding.connectionRef),
      });
      tools.push({ ...tool, id: binding.serverId });
      accountLabels.set(binding.serverId, label);
    }
  }
  return {
    settings: {
      ...input.settings,
      mcpServers: [
        ...input.settings.mcpServers.filter((server) => !server.connectionRef),
        ...servers,
      ],
    },
    tools,
    accountLabels,
    unavailable: [...unavailable.values()].sort((left, right) =>
      left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
    ),
  };
}

/** Each adapter closes over its own immutable credential ref and authority
 * generation. Sharing a provider transport never shares a credential resolver. */
export function expandApiIntegrationAccountRoutes(input: {
  integrations: readonly ApiIntegrationRuntime[];
  bindings: readonly McpConnectionAccountBinding[] | null | undefined;
  tools: readonly ToolRef[];
}): ApiIntegrationRuntime[] {
  const selected = new Set(input.tools.map((tool) => tool.id));
  // An organization's "each person signs in" integration is a per-person
  // selector with no account of its own: it runs only through an accepted
  // account route below, never as it is.
  if (input.bindings == null)
    return input.integrations.filter(
      (item) =>
        selected.has(item.serverId) && (!item.connectionRef || !!item.connectionRef.connectionId),
    );
  const acceptedBindings = input.bindings;
  return input.integrations.flatMap((integration) => {
    const bindings = personalFirst(
      acceptedBindings.filter((binding) => binding.canonicalServerId === integration.serverId),
    );
    if (bindings.length === 0)
      return !integration.connectionRef && selected.has(integration.serverId) ? [integration] : [];
    return bindings
      .filter((binding) => selected.has(binding.serverId))
      .map((binding) => {
        if (binding.connectionAuthorityGeneration === undefined) {
          throw new Error("Accepted API integration account route has no authority generation");
        }
        return {
          ...integration,
          serverId: binding.serverId,
          connectionRef: structuredClone(binding.connectionRef),
          connectionAuthorityGeneration: binding.connectionAuthorityGeneration,
        };
      });
  });
}

/**
 * Account labels for the API integration routes `expandApiIntegrationAccountRoutes`
 * selects, keyed by route server ID, labelled the same way as connector routes.
 * Separate installs of one integration definition (a second account added as
 * its own install) are accounts of one connector: they share its name, and
 * each names its account, so the model can tell them apart and a search
 * reaching one names the others.
 */
export function apiIntegrationAccountLabels(input: {
  integrations: readonly ApiIntegrationRuntime[];
  bindings: readonly McpConnectionAccountBinding[] | null | undefined;
  tools: readonly ToolRef[];
}): ReadonlyMap<string, McpAccountRouteLabel> {
  const labels = new Map<string, McpAccountRouteLabel>();
  if (input.bindings == null) return labels;
  const selected = new Set(input.tools.map((tool) => tool.id));
  const connectors = new Map<
    string,
    { integrations: ApiIntegrationRuntime[]; bindings: McpConnectionAccountBinding[] }
  >();
  for (const integration of input.integrations) {
    const usable = input.bindings.filter(
      (binding) =>
        binding.canonicalServerId === integration.serverId && selected.has(binding.serverId),
    );
    if (!usable.length) continue;
    const key = JSON.stringify([integration.definitionProvenance, integration.definitionId]);
    const connector = connectors.get(key) ?? { integrations: [], bindings: [] };
    connector.integrations.push(integration);
    connector.bindings.push(...usable);
    connectors.set(key, connector);
  }
  for (const { integrations, bindings } of connectors.values()) {
    const integration = integrations[0]!;
    const curated = integration.definitionProvenance === "curated";
    // One install keeps its own name. Several take the reviewed definition's
    // name, or else the shortest install name ("Billing" beside "Billing -
    // Account 2").
    const name =
      integrations.length === 1
        ? integration.name
        : ((curated ? integrationDefinitionById(integration.definitionId)?.name : undefined) ??
          integrations
            .map((item) => item.name)
            .sort((left, right) => left.length - right.length || left.localeCompare(right))[0]!);
    const routeLabels = accountRouteLabels(
      name,
      bindings,
      connectedAccountKind(
        curated ? integrationDefinitionCategory(integration.definitionId) : undefined,
      ),
    );
    for (const [index, binding] of bindings.entries())
      labels.set(binding.serverId, routeLabels[index]!);
  }
  return labels;
}
