import {
  integrationMentionsIn,
  integrationNameWords,
  integrationQueryWords,
  integrationVendorWord,
  isDistinctiveIntegrationMention,
  registrableHostDomain,
  sharedVendorDomains,
} from "@opengeni/capabilities";
import { isRecord } from "@opengeni/contracts/values";
import { INTEGRATION_CATALOG_TOOL_NAME } from "../codex-tool-search";
import { type ToolSearchIndex, hasSearchTerms, isOperationWord } from "../tool-discovery-ranking";
import type { ConnectCardOutcome, DiscoveryCardSkipReason } from "./discovery-card";

/**
 * The integrations a search names that the person can connect, and the one it
 * clearly names when it names exactly one distinctively (see
 * isDistinctiveIntegrationMention): only that one gets its Connect card from
 * the search itself.
 */
export type ConnectableIntegrations = {
  named: ConnectableIntegration[];
  clearlyNamed?: ConnectableIntegration;
  /**
   * Why no card is shown for an integration the request may name: several
   * named, a name read as an ordinary word, or a catalog read that did not
   * finish. `considered` names the integrations it concerns.
   */
  skipped?: DiscoveryCardSkipReason;
  considered?: ConnectableIntegration[];
};

/**
 * A catalog integration the person can connect from a card in this chat, and
 * its vendor domain and catalog category (the kind of need it serves) when
 * the catalog names them.
 */
export type ConnectableIntegration = {
  capabilityId: string;
  name: string;
  providerDomain?: string;
  category?: string;
};

/**
 * Reads catalog integrations matching a search query that the person can
 * connect from a card (setup status authorization required). Best effort:
 * a failure only means the search result names none.
 */
export type ConnectableIntegrationLookup = (
  query: string,
  signal?: AbortSignal,
) => Promise<readonly ConnectableIntegration[]>;

/**
 * Whether the query names an integration (see integrationMentionsIn). A
 * one-word name the ranker reads as an operation ("Send", "Make") names
 * nothing: the query means the verb. With `distinctive`, only a mention that
 * cannot be an ordinary word counts (see isDistinctiveIntegrationMention).
 */
export function integrationNamedIn(
  query: string,
  integration: { name: string; providerDomain?: string | undefined },
  distinctive = false,
  sharedDomains?: ReadonlySet<string>,
): boolean {
  if (isOperationWord(integration.name)) return false;
  const vendorWord = integrationVendorWord(integration.providerDomain);
  const mentions = integrationMentionsIn(
    query,
    integration,
    sharedDomains ? { sharedDomains } : {},
  ).filter(
    (mention) =>
      !(
        (mention.kind === "domain" || mention.kind === "product_word") &&
        vendorWord &&
        isOperationWord(vendorWord)
      ),
  );
  return (
    mentions.length > 0 &&
    (!distinctive ||
      mentions.some((mention) => isDistinctiveIntegrationMention(mention, integration.name)) ||
      opensRequestAsLabel(query, integration.name))
  );
}

/**
 * Whether a request opens with the integration's one-word name, capitalised,
 * as the label of what follows: directly before an operation word, with or
 * without a colon ("Airtable list records", "Linear: create an issue"). A sentence-opening
 * capital alone is no evidence ("Linear regression"), but a name read as the
 * subject of an operation is.
 */
function opensRequestAsLabel(query: string, name: string): boolean {
  const nameWords = integrationNameWords(name);
  if (nameWords.length !== 1) return false;
  for (const request of query.normalize("NFKC").split(/[.!?;\n]+/)) {
    const opening = /^\s*(\p{Lu}[\p{L}\p{N}]*)\s*:?\s+(\p{L}+)/u.exec(request);
    if (!opening || integrationNameWords(opening[1]!).join("") !== nameWords[0]) continue;
    if (isOperationWord(opening[2]!)) return true;
  }
  return false;
}

/**
 * Whether a search that strongly matched installed tools could still name an
 * integration the person has not installed: a word capitalised mid-sentence
 * ("on Slack"), or a word of four or more letters no installed tool uses
 * ("whisperflow", "jira"). Searches made only of the installed tools' own
 * lower-case words skip the catalog read.
 */
export function mayNameUninstalledIntegration(query: string, index: ToolSearchIndex): boolean {
  return integrationQueryWords(query).some(
    ({ word, capitalised }) => capitalised || (word.length >= 4 && !index.knowsWord(word)),
  );
}

/** The integration an installed tool belongs to, as far as the tool says. */
export type IntegrationOwner = { serverId?: string; name: string; providerDomain?: string };

/**
 * Whether a catalog integration is the one an installed tool belongs to: the
 * same capability as its server, the same name (spacing and case aside), or
 * the same vendor domain with names that agree ("Atlassian (v1)" and
 * "Atlassian"; not Microsoft Teams and Microsoft Excel).
 */
export function ownsIntegration(
  owner: IntegrationOwner,
  integration: ConnectableIntegration,
): boolean {
  if (owner.serverId === integration.capabilityId) return true;
  const ownerName = integrationNameWords(owner.name).join("");
  const name = integrationNameWords(integration.name).join("");
  if (!ownerName || !name) return false;
  if (ownerName === name) return true;
  const domain = (text: string | undefined) => (text ? registrableHostDomain(text) : null);
  const ownerDomain = domain(owner.providerDomain);
  return (
    ownerDomain !== null &&
    ownerDomain === domain(integration.providerDomain) &&
    (ownerName.startsWith(name) || name.startsWith(ownerName))
  );
}

/**
 * The catalog matches the query names (see integrationNamedIn), at most
 * three, in catalog order. With `distinctive`, only distinctive mentions
 * count: the search already matched installed tools strongly, so an ordinary
 * word that happens to be a name ("close the ticket") must not add a card. A
 * vendor word that several differently named matches share ("microsoft" for
 * Teams, Excel and OneDrive) names none of them.
 */
export function connectableIntegrationsNamedIn(
  query: string,
  matches: readonly ConnectableIntegration[],
  distinctive = false,
): ConnectableIntegration[] {
  const sharedDomains = sharedVendorDomains(matches);
  const named: ConnectableIntegration[] = [];
  for (const match of matches) {
    if (
      integrationNamedIn(query, match, distinctive, sharedDomains) &&
      !named.some((n) => n.capabilityId === match.capabilityId)
    )
      named.push(match);
    if (named.length === 3) break;
  }
  return named;
}

/**
 * The plain sentence a search result carries for connectable integrations,
 * saying whether the search itself already put a Connect card in the chat.
 */
export function connectableIntegrationNotice(
  integrations: readonly ConnectableIntegration[],
  card?: ConnectCardOutcome,
): string {
  const listed = integrations
    .map(
      (integration) =>
        `${integration.name} (capabilityId ${JSON.stringify(integration.capabilityId)})`,
    )
    .join(", ");
  if (card && card !== "unknown") {
    // The card tool's own message says what the card does, and for a card
    // already in the chat that it was not posted again.
    const said = card.alreadyShown
      ? (card.message ?? "Its Connect card is already in this chat.")
      : `Its Connect card is now shown in this chat.${card.message ? ` ${card.message}` : ""}`;
    return `Not connected yet: ${listed}. ${said}`;
  }
  // Whether a card was posted is unknown after a failed call, so the notice
  // then says nothing about it.
  const none = card === "unknown" ? "" : " No card is shown until you do.";
  return integrations.length === 1
    ? `Not connected yet: ${listed}. If the task needs it, call capability_authorization_request with that capabilityId and a short rationale to show the person its Connect card.${none}`
    : `Not connected yet: ${listed}. If the task needs one, call capability_authorization_request with its capabilityId and a short rationale to show the person its Connect card.${none}`;
}

/**
 * The capability_catalog_search matches whose next step is a Connect card the
 * person completes themselves (connect or add credentials), not one a
 * workspace admin must enable. Spelling-approximate matches are kept: whether
 * the query names one is decided by connectableIntegrationsNamedIn. Accepts
 * the MCP content array or a full result.
 */
export function connectableIntegrationsFromCatalogResult(
  result: unknown,
): ConnectableIntegration[] {
  const content = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.content)
      ? result.content
      : [];
  if (isRecord(result) && result.isError === true) return [];
  const found: ConnectableIntegration[] = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(block.text);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.matches)) continue;
    for (const match of parsed.matches) {
      if (!isRecord(match)) continue;
      const setup = isRecord(match.setup) ? match.setup : null;
      const next = setup && isRecord(setup.nextAction) ? setup.nextAction : null;
      if (next?.toolName !== "capability_authorization_request") continue;
      // A setup the catalog reports unavailable (this deployment cannot
      // connect it) has no card the person could finish.
      if (setup!.action === "enable" || setup!.status === "unavailable") continue;
      if (typeof match.capabilityId !== "string" || typeof match.name !== "string") continue;
      found.push({
        capabilityId: match.capabilityId,
        name: match.name,
        ...(typeof match.providerDomain === "string" && match.providerDomain
          ? { providerDomain: match.providerDomain }
          : {}),
        ...(typeof match.category === "string" && match.category
          ? { category: match.category }
          : {}),
      });
    }
  }
  return found;
}

/** Bounded so a slow catalog read never holds a search result back for long. */
const CONNECTABLE_LOOKUP_TIMEOUT_MS = 2_000;

/**
 * Catalog categories that name no particular need (see connectedAccountKind
 * in core): a connected account of one is no alternative to anything.
 */
export const GENERIC_CATALOG_CATEGORIES: ReadonlySet<string> = new Set(["integrations", "custom"]);

/**
 * How long a search that strongly matched installed tools waits for the
 * catalog: above a typical read (about half a second on staging, rarely over
 * a second), below the general bound. Such a search reads the catalog only
 * when the query has a word that could name something the person has not
 * installed (see mayNameUninstalledIntegration).
 */
export const BESIDE_STRONG_MATCHES_LOOKUP_TIMEOUT_MS = 1_500;

/**
 * The words a tool_list filter writes, for finding an integration it names:
 * the name prefix and group with digests, `mcp_` and `connection/` keys and
 * separators removed ("clickup" from namePrefix "clickup_"). Empty for a
 * filter of digests or punctuation alone.
 */
export function listingFilterText(namePrefix: string, group: string): string {
  const text = [namePrefix, group]
    .join(" ")
    .replace(/\bmcp_[0-9a-f]*_*/gi, " ")
    .replace(/\bconnection\/[0-9a-f]*/gi, " ")
    .replace(/\b[0-9a-f]{12,}\b/gi, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return hasSearchTerms(text) && text.split(" ").length <= 6 ? text : "";
}

/** The promise's result, or a rejection once the signal aborts, whichever comes first. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  promise.catch(() => undefined);
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Only the catalog's best matches may be named. The catalog ranks entries a
 * query names above entries that only share its words, so the few it names
 * come first; a little room past three keeps ordinary-word names ("Box") from
 * displacing one the query names distinctively.
 */
const CONNECTABLE_LOOKUP_LIMIT = 5;

/**
 * Looks a search query up with the harness control server's catalog search,
 * through the same authorized call path as a model call of that tool.
 */
export function catalogConnectableIntegrationLookup(server: {
  callTool(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  callToolResult?(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}): ConnectableIntegrationLookup {
  return async (query, signal) => {
    const timeout = AbortSignal.timeout(CONNECTABLE_LOOKUP_TIMEOUT_MS);
    const options = { signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
    const args = {
      query: Array.from(query).slice(0, 500).join(""),
      limit: CONNECTABLE_LOOKUP_LIMIT,
    };
    const result = server.callToolResult
      ? await server.callToolResult(INTEGRATION_CATALOG_TOOL_NAME, args, null, options)
      : await server.callTool(INTEGRATION_CATALOG_TOOL_NAME, args, null, options);
    return connectableIntegrationsFromCatalogResult(result);
  };
}
