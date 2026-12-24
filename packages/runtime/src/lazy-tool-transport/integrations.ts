import type { Tool } from "@openai/agents";
import {
  HARNESS_CONTROL_MCP_SERVER_ID,
  toolsNamedInQuery,
  toolsWithExactName,
} from "../codex-tool-search";
import { TOOL_SELECTION_POLICY } from "../tool-discovery-decision";
import { hasSearchTerms } from "../tool-discovery-ranking";
import type { ToolCatalog } from "./catalog";
import {
  BESIDE_STRONG_MATCHES_LOOKUP_TIMEOUT_MS,
  type ConnectableIntegration,
  type ConnectableIntegrations,
  GENERIC_CATALOG_CATEGORIES,
  type IntegrationOwner,
  connectableIntegrationNotice,
  connectableIntegrationsNamedIn,
  ownsIntegration,
  untilAborted,
} from "./connectable-integrations";
import {
  type ConnectedToolAccount,
  alreadyAvailableNotice,
  connectedAccountsNotice,
  missingAccessNotice,
  searchCandidatesNotice,
} from "./connected-accounts";
import {
  type ConnectCardOutcome,
  type DiscoveryCardEvent,
  type DiscoveryCardSink,
  connectCardField,
} from "./discovery-card";
import { type GenericSearchMarker, type SearchDecision, isFunctionTool } from "./markers";
import { shortToolName } from "./names";
import { LazyToolPreparation } from "./preparation";

/** The integration a connected account belongs to. */
const accountOwner = (account: ConnectedToolAccount): IntegrationOwner => ({
  name: account.connector,
  ...(account.providerDomain ? { providerDomain: account.providerDomain } : {}),
});

/** Integrations and accounts a search names, and the Connect card that offers one. @internal */
export abstract class LazyToolIntegrations extends LazyToolPreparation {
  /** Where skipped and failed discovery cards are recorded; absent records nothing. */
  setDiscoveryCardSink(sink: DiscoveryCardSink | undefined): void {
    this.discoveryCardSink = sink;
    this.recordedLookupFailures = new Set();
  }

  /** Stops recording into the given sink, unless a later run replaced it. */
  releaseDiscoveryCardSink(sink: DiscoveryCardSink | undefined): void {
    if (this.discoveryCardSink === sink) this.setDiscoveryCardSink(undefined);
  }

  /** Best effort: recording never delays or fails discovery. */
  private recordDiscoveryCard(event: DiscoveryCardEvent): void {
    const sink = this.discoveryCardSink;
    if (!sink) return;
    // A catalog that cannot be read fails every search alike: record it once
    // per run and source, not once per search.
    if (event.reason === "lookup_failed" || event.reason === "lookup_timed_out") {
      const key = `${event.source}:${event.reason}`;
      if (this.recordedLookupFailures.has(key)) return;
      this.recordedLookupFailures.add(key);
    }
    void Promise.resolve()
      .then(() => sink(event))
      .catch(() => undefined);
  }

  /**
   * Shows the Connect card of the integration a search or listing clearly
   * names, through the card tool, and records why none was newly shown.
   * Undefined when no card was requested.
   */
  protected async discoveryCard(
    connectable: ConnectableIntegrations,
    source: DiscoveryCardEvent["source"],
    query: string,
    signal?: AbortSignal,
  ): Promise<ConnectCardOutcome | undefined> {
    const record = (
      outcome: DiscoveryCardEvent["outcome"],
      integrations: readonly ConnectableIntegration[],
      reason?: DiscoveryCardEvent["reason"],
    ) =>
      this.recordDiscoveryCard({
        source,
        outcome,
        ...(reason ? { reason } : {}),
        query: Array.from(query).slice(0, 500).join(""),
        integrations: integrations.map(({ capabilityId, name }) => ({ capabilityId, name })),
      });
    const integration = connectable.clearlyNamed;
    if (!integration) {
      if (connectable.skipped)
        record("skipped", connectable.considered ?? connectable.named, connectable.skipped);
      return undefined;
    }
    if (!this.connectCardRequest) {
      record("skipped", [integration], "no_card_tool");
      return undefined;
    }
    let card: ConnectCardOutcome;
    try {
      card = await this.connectCardRequest(integration, signal);
    } catch (error) {
      // Cancellation belongs to the owning turn. Any other failure (no card
      // tool this attempt, a policy refusal, a timeout) leaves the result
      // naming the integration as before, without saying whether a card was
      // posted.
      signal?.throwIfAborted();
      record(
        "failed",
        [integration],
        error instanceof Error && error.name === "TimeoutError" ? "timeout" : "error",
      );
      return "unknown";
    }
    if (card === null) record("not_shown", [integration]);
    else if (card.alreadyShown) record("already_shown", [integration]);
    return card;
  }

  /**
   * Already-visible tools a search asked for: those named exactly, or for a
   * query, those it names or clearly matches among the visible tools.
   */
  protected alreadyAvailable(query: string, names: readonly string[] | undefined): string[] {
    const catalog = this.catalog;
    const visible = this.visibleTools(catalog).filter(isFunctionTool);
    if (!visible.length) return [];
    if (names !== undefined)
      return visible.filter((tool) => names.includes(tool.name)).map((tool) => tool.name);
    if (!query.trim()) return [];
    return [
      ...new Set([
        ...toolsNamedInQuery(visible, query).map((tool) => tool.name),
        ...catalog
          .visibleIndexFor(visible)
          .strongMatches(query)
          .filter(isFunctionTool)
          .map((tool) => tool.name),
      ]),
    ];
  }

  protected withAlreadyAvailable(
    result: GenericSearchMarker,
    query: string,
    names: readonly string[] | undefined,
  ): GenericSearchMarker {
    const available = this.alreadyAvailable(query, names);
    return available.length
      ? this.withNotice(result, "alreadyAvailable", alreadyAvailableNotice(available))
      : result;
  }

  /**
   * Names the integrations an accepted search found that the person can
   * connect. One the search clearly names gets its Connect card now, through
   * the card tool (once per chat), so the card never depends on a second
   * call; the result then says the card is shown. Showing it waits for the
   * accepted call because an early decision may be dropped. Without a card in
   * the chat, the result says none is shown.
   */
  protected async withConnectableNotice(
    decision: SearchDecision,
    signal?: AbortSignal,
  ): Promise<SearchDecision> {
    const connectable = decision.connectable;
    if (!connectable) return decision;
    const integration = connectable.clearlyNamed;
    const card =
      (await this.discoveryCard(connectable, "tool_search", decision.query, signal)) ?? null;
    if (!connectable.named.length) return decision;
    const notice = this.withNotice(
      decision.result,
      "notConnected",
      connectableIntegrationNotice(connectable.named, card),
    );
    const field = connectCardField(integration, card);
    return {
      ...decision,
      result: field
        ? {
            ...notice,
            output: JSON.stringify({ ...JSON.parse(notice.output), connectCard: field }),
          }
        : notice,
    };
  }

  /**
   * Tools a free-text query names, in any supported form, and whether the
   * query is nothing but names: every name-like token resolved and no other
   * search words remain.
   */
  protected namesInQuery(
    catalog: ToolCatalog,
    pool: (Tool & { name: string })[],
    query: string,
  ): { named: string[]; near: string[]; onlyNames: boolean } {
    const resolve = this.referenceResolver(catalog);
    const lookup = (token: string) => {
      const exact = resolve(token);
      if (exact) return exact;
      const matches = toolsNamedInQuery(pool, token).map((tool) => tool.name);
      // Shortened tool names (`…__request_drafts_convert_to` for convert_to_ticket
      // and convert_to_order alike) can each begin the longer name a query
      // writes. When several do and none is the name itself, the name is
      // ambiguous: they become candidates for the selector, not loaded tools.
      const plain = token.toLowerCase().replace(/[^a-z0-9_]/g, "_");
      if (matches.length > 1 && !matches.some((name) => shortToolName(name) === plain)) {
        for (const name of matches) if (!near.includes(name)) near.push(name);
        return [];
      }
      return matches;
    };
    const named: string[] = [];
    const near: string[] = [];
    let unresolved = false;
    const remainder: string[] = [];
    const tokens = query
      .split(/[^A-Za-z0-9_.\-/:]+/)
      .map((raw) => raw.replace(/^[_.\-/:]+|[_.\-/:]+$/g, ""));
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      if (!/[_.\-/:]/.test(token)) {
        remainder.push(token);
        continue;
      }
      let tools = lookup(token);
      if (!tools.length) {
        // A tool family followed by operations names one tool per operation:
        // "support_tickets create get" is support_tickets_create and _get.
        while (index + 1 < tokens.length && /^[a-z0-9]+$/i.test(tokens[index + 1]!)) {
          const operation = lookup(`${token}_${tokens[index + 1]!.toLowerCase()}`);
          if (!operation.length) break;
          tools = [...tools, ...operation];
          index++;
        }
      }
      if (!tools.length) {
        // A family that only begins several tool names leaves the choice to
        // the selector: those tools become candidates, not loaded tools.
        const prefix = `${token.toLowerCase().replaceAll(".", "_")}_`;
        const family = pool.filter((tool) => shortToolName(tool.name).startsWith(prefix));
        if (family.length <= TOOL_SELECTION_POLICY.maxAlternatives)
          for (const tool of family) if (!near.includes(tool.name)) near.push(tool.name);
      }
      if (!tools.length) unresolved = true;
      for (const name of tools) if (!named.includes(name)) named.push(name);
    }
    return {
      named,
      near: near.filter((name) => !named.includes(name)),
      onlyNames: named.length > 0 && !unresolved && !hasSearchTerms(remainder.join(" ")),
    };
  }

  /**
   * Tools the candidates' own descriptions point to ("use reports.get_sections
   * for…", "call get_configuration first"), in candidate order, that are not
   * candidates yet. Curated integrations route between their tools this way.
   */
  protected toolsNamedByCandidates(
    catalog: ToolCatalog,
    pool: (Tool & { name: string })[],
    candidates: readonly Tool[],
    max: number,
  ): Tool[] {
    const resolve = this.referenceResolver(catalog);
    const present = new Set(candidates.map((tool) => (tool as { name: string }).name));
    const byName = new Map(pool.map((tool) => [tool.name, tool]));
    const added: Tool[] = [];
    for (const candidate of candidates) {
      if (added.length >= max) break;
      const description = candidate.type === "function" ? (candidate.description ?? "") : "";
      for (const raw of description.split(/[^A-Za-z0-9_.\-/:]+/)) {
        const token = raw.replace(/^[_.\-/:]+|[_.\-/:]+$/g, "");
        if (!/[_.]/.test(token) || !/[a-z]/i.test(token)) continue;
        const names = resolve(token) ?? toolsWithExactName(pool, token).map((tool) => tool.name);
        for (const name of names) {
          const tool = byName.get(name);
          if (!tool || present.has(name) || added.length >= max) continue;
          present.add(name);
          added.push(tool);
        }
      }
    }
    return added;
  }

  /**
   * The first search this turn whose result shows the model a tool reaching a
   * connected account (loaded, or as a compact candidate where the output
   * carries those) names the person's other accounts that serve the same
   * need: other accounts of that connector, and accounts whose connector has
   * the same kind. A request for "my email" can mean Gmail and Outlook Mail,
   * which ranking cannot tell are alike. An account whose tools failed to
   * load is reported as an unavailable source instead.
   */
  protected connectedAccountsNotice(result: GenericSearchMarker): string | undefined {
    if (this.connectedAccountsNamed || !this.connectedAccounts) return undefined;
    const accounts = this.connectedAccounts();
    if (!accounts.size) return undefined;
    // Accounts reached only through a lower suggestion are still named as
    // others worth checking.
    const shown = new Map<string, ConnectedToolAccount>();
    for (const name of this.toolsGiven(result)) {
      const account = accounts.get(name);
      if (account) shown.set(account.source, account);
    }
    if (!shown.size) return undefined;
    const connectors = new Set([...shown.values()].map((account) => account.connector));
    const kinds = new Set([...shown.values()].flatMap((account) => account.kind ?? []));
    const reached: string[] = [];
    const others: string[] = [];
    const seen = new Set<string>();
    for (const account of accounts.values()) {
      if (seen.has(account.source)) continue;
      seen.add(account.source);
      if (shown.has(account.source)) reached.push(account.label);
      else if (
        connectors.has(account.connector) ||
        (account.kind !== undefined && kinds.has(account.kind))
      )
        others.push(account.label);
    }
    if (!others.length) return undefined;
    this.connectedAccountsNamed = true;
    return connectedAccountsNotice(reached, others);
  }

  /**
   * The names of the tools a result gives the model: those it loaded, or, when
   * it loaded none, the candidates it lists (in the generic output, or in the
   * notice that follows a native result).
   */
  private toolsGiven(result: GenericSearchMarker): string[] {
    const listed =
      (this.transport === "generic_dispatch" || !result.tools?.length
        ? (JSON.parse(result.output) as { tools?: { name?: unknown }[] }).tools
        : result.tools) ?? [];
    return listed.flatMap((tool) => (typeof tool.name === "string" ? [tool.name] : []));
  }

  /**
   * Tools the result gives the model that their account may not use yet (a
   * mailbox connected only for reading, and its send tool), each said once per
   * turn: the model otherwise learns it from the failed or waiting call, after
   * telling the person that it is sending.
   */
  protected missingAccessNotice(result: GenericSearchMarker): string | undefined {
    const accounts = this.connectedAccounts?.();
    if (!accounts?.size) return undefined;
    const missing = new Map<string, { label: string; canAllow: string[]; fixed: string[] }>();
    for (const name of this.toolsGiven(result)) {
      const account = accounts.get(name);
      const lacks = account?.missingAccess?.(name);
      if (!account || !lacks || this.missingAccessNamed.has(name)) continue;
      this.missingAccessNamed.add(name);
      const entry = missing.get(account.source) ?? {
        label: account.label,
        canAllow: [],
        fixed: [],
      };
      entry[lacks === "fixed" ? "fixed" : "canAllow"].push(name);
      missing.set(account.source, entry);
    }
    return missing.size ? missingAccessNotice([...missing.values()]) : undefined;
  }

  protected async connectableIntegrations(
    query: string,
    owners: readonly IntegrationOwner[],
    {
      besideStrongMatches = false,
      literal = false,
    }: {
      besideStrongMatches?: boolean;
      /**
       * The query is a listing filter (a tool-name prefix or group), not
       * prose: an integration it names is named on purpose.
       */
      literal?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<ConnectableIntegrations> {
    if (!this.connectableLookup) return { named: [] };
    // A search that strongly matched installed tools, or a listing, is
    // otherwise ready at once, so it waits for the catalog only briefly,
    // whether or not the lookup observes its signal.
    const bounded =
      besideStrongMatches || literal
        ? signal
          ? AbortSignal.any([signal, AbortSignal.timeout(BESIDE_STRONG_MATCHES_LOOKUP_TIMEOUT_MS)])
          : AbortSignal.timeout(BESIDE_STRONG_MATCHES_LOOKUP_TIMEOUT_MS)
        : signal;
    try {
      const lookup = this.connectableLookup(query, bounded);
      const matches =
        bounded && bounded !== signal ? await untilAborted(lookup, bounded) : await lookup;
      // Named among every match, so an installed sibling still shows that
      // its vendor domain is shared, then without the strong matches' own.
      // An integration with a connected account in this turn is connected,
      // also when nothing matched strongly: the same tools of two accounts
      // tie, so neither ever does.
      const connected = [...(this.connectedAccounts?.().values() ?? [])].map(accountOwner);
      const notOwned = (integration: ConnectableIntegration) =>
        ![...owners, ...connected].some((owner) => ownsIntegration(owner, integration));
      const anyNamed = connectableIntegrationsNamedIn(query, matches, besideStrongMatches).filter(
        notOwned,
      );
      const distinctive = besideStrongMatches
        ? anyNamed
        : connectableIntegrationsNamedIn(query, matches, true).filter(notOwned);
      // A name written distinctively outweighs names that are only ordinary
      // words of the same request ("Dynamics 365 ... close date" names
      // Microsoft Dynamics, not Close). A listing filter names on purpose.
      const named = !literal && distinctive.length ? distinctive : anyNamed;
      // Clearly named: the only one named, and named distinctively (which
      // beside strong matches every named integration already is) or in a
      // listing filter.
      const clearlyNamed =
        named.length === 1 &&
        (besideStrongMatches ||
          literal ||
          distinctive.some((integration) => integration.capabilityId === named[0]!.capabilityId))
          ? named[0]
          : undefined;
      // A search names an integration in the model's words, not necessarily
      // the person's. When the person already has a connected account of the
      // same kind in this turn, its tools may do the task, so the search does
      // not show the card by itself; the result still names the integration
      // and the model can request its card. A listing filter names it on
      // purpose and keeps its card.
      if (clearlyNamed && !literal && this.connectedAlternativeTo(clearlyNamed))
        return { named, skipped: "connected_alternative" };
      if (clearlyNamed) return { named, clearlyNamed };
      if (named.length) {
        const skipped = named.length > 1 ? "several_named" : "not_distinctive";
        return { named, skipped };
      }
      // Beside strong matches only distinctive mentions are named; a plain
      // one is still worth recording as skipped.
      const plain = besideStrongMatches
        ? connectableIntegrationsNamedIn(query, matches).filter(notOwned)
        : [];
      return plain.length ? { named, skipped: "not_distinctive", considered: plain } : { named };
    } catch (error) {
      // Cancellation belongs to the owning turn; any other failure only means
      // this result names no connectable integration.
      signal?.throwIfAborted();
      const timedOut =
        (bounded !== undefined && bounded !== signal && bounded.aborted) ||
        (error instanceof Error && error.name === "TimeoutError");
      return { named: [], skipped: timedOut ? "lookup_timed_out" : "lookup_failed" };
    }
  }

  /**
   * Whether this turn has a connected account of another integration that
   * serves the same kind of need as the given one (the same specific catalog
   * category, such as "communication"): Outlook Mail beside an unconnected
   * Gmail. Generic categories say nothing about the need and never count.
   */
  private connectedAlternativeTo(integration: ConnectableIntegration): boolean {
    const kind = integration.category;
    if (!kind || GENERIC_CATALOG_CATEGORIES.has(kind)) return false;
    for (const account of this.connectedAccounts?.().values() ?? []) {
      if (account.kind !== kind) continue;
      if (!ownsIntegration(accountOwner(account), integration)) return true;
    }
    return false;
  }

  /**
   * The integrations the given tools belong to: each MCP tool's server, and
   * for a connected account route its connector's name and vendor domain.
   * First-party tools (a Slack bot, meeting search) belong to none.
   */
  protected integrationOwners(toolNames: readonly string[]): IntegrationOwner[] {
    if (!toolNames.length) return [];
    const servers = this.modelMcpServerIds();
    const accounts = this.connectedAccounts?.() ?? new Map<string, ConnectedToolAccount>();
    const owners: IntegrationOwner[] = [];
    for (const name of toolNames) {
      const account = accounts.get(name);
      const serverId = servers.get(name);
      if (!account && (!serverId || serverId === HARNESS_CONTROL_MCP_SERVER_ID)) continue;
      owners.push({
        ...(serverId ? { serverId } : {}),
        // Without a connected account route, the server's own id ("github")
        // is the only name it carries.
        name: account?.connector ?? serverId!,
        ...(account?.providerDomain ? { providerDomain: account.providerDomain } : {}),
      });
    }
    return owners;
  }

  /**
   * Plain text about a search result: a field of the JSON output, and on
   * native routes (whose search output cannot carry text) the marker notice.
   */
  protected withNotice(
    result: GenericSearchMarker,
    field: string,
    notice: string,
  ): GenericSearchMarker {
    return {
      ...result,
      output: JSON.stringify({ ...JSON.parse(result.output), [field]: notice }),
      ...(this.transport === "generic_dispatch"
        ? {}
        : { notice: result.notice === undefined ? notice : `${result.notice}\n${notice}` }),
    };
  }

  /**
   * Native search outputs carry only loaded definitions. The close candidates
   * a search found but did not load, and the names it could not resolve,
   * follow the result as its notice there; generic outputs already list them.
   */
  protected withCandidatesNotice(result: GenericSearchMarker): GenericSearchMarker {
    if (this.transport === "generic_dispatch") return result;
    const output = JSON.parse(result.output) as {
      tools?: { name: string; description: string }[];
      schemasLoaded?: boolean;
      unavailable?: string[];
      suggestions?: { name: string; description: string }[];
    };
    const loaded = new Set((result.tools ?? []).map((tool) => String(tool.name)));
    const candidates: { name: string; description: string }[] = [];
    for (const candidate of [
      ...(output.schemasLoaded ? [] : (output.tools ?? [])),
      ...(output.suggestions ?? []),
    ]) {
      if (!loaded.has(candidate.name) && !candidates.some((c) => c.name === candidate.name))
        candidates.push(candidate);
    }
    const notice = searchCandidatesNotice(loaded.size > 0, output.unavailable ?? [], candidates);
    if (notice === undefined) return result;
    return {
      ...result,
      notice: result.notice === undefined ? notice : `${notice}\n${result.notice}`,
    };
  }
}
