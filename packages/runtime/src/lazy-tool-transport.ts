import { rememberPreparedModelRequest } from "./prepared-compaction-request";
import { agentToolView } from "./agent-tool-view";
import {
  tool as agentTool,
  toolSearchTool,
  Usage,
  type Model,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type SerializedTool,
  type StreamEvent,
  type Tool,
} from "@openai/agents";
import {
  HARNESS_CONTROL_MCP_SERVER_ID,
  isHarnessControlMcpFunctionTool,
  interactionEntryCompanions,
  INTEGRATION_CARD_TOOL_NAME,
  INTEGRATION_CATALOG_TOOL_NAME,
  integrationSetupToolNames,
  isIntegrationSetupToolName,
  isInteractionEntryFunctionTool,
  isInteractionEntryToolName,
  isSearchableMcpFunctionTool,
  searchToolPool,
  rankToolPool,
  parseSearchArgs,
  toolsNamedInQuery,
  shortNameAlternatives,
  toolsWithExactName,
  unresolvedToolNames,
  MAX_SEARCH_LIMIT,
} from "./codex-tool-search";
import { hasSearchTerms, isOperationWord, ToolSearchIndex } from "./tool-discovery-ranking";
import {
  decisionCandidate,
  selectFromJudgments,
  TOOL_SELECTION_POLICY,
  type ToolSelector,
} from "./tool-discovery-decision";
import {
  fuseRankings,
  TOOL_MEANING_POLICY,
  type ToolMeaningRanker,
} from "./tool-discovery-meaning";
import { toolDescriptor, toolGroup, toolGroups } from "./tool-discovery-catalog";
import { toolDisclosureItem } from "./provider-history-adapter";
import { isProviderToolName, providerValidCallName } from "./provider-tool-names";
import { restoreDeferredToolArgumentTypes } from "./deferred-tool-arguments";
import { parseArgumentText, splitNameAndArgumentText } from "./tool-call-markup";
import {
  isArgumentSchemaFailure,
  showsMisroutedCall,
  withAppendedSentence,
} from "./argument-schema-failure";
import {
  firstPartyAliasModelToolName,
  isFormerMcpToolName,
  looseToolName,
  mcpToolReferenceAliases,
  mcpToolReferenceMatches,
  wireNamePart,
  type McpToolReference,
} from "./mcp-model-tool-name";
import {
  applyPromptEpoch,
  beforeModelRequest,
  modelResponseSettlement,
  notifyModelRequestCapture,
  streamPreemptibleModelRequest,
} from "./model-request-capture";
import { isRecord } from "@opengeni/contracts/values";
import {
  isRecordingMediaToolName,
  isRarelyUsedRuntimeToolName,
  TOOL_DISCOVERY_CARD_META_KEY,
  TOOL_RESULT_READ_TOOL_NAME,
} from "@opengeni/contracts";
import {
  integrationMentionsIn,
  integrationNameWords,
  integrationQueryWords,
  integrationVendorWord,
  isDistinctiveIntegrationMention,
  registrableHostDomain,
  sharedVendorDomains,
} from "@opengeni/capabilities";

/** Provider-contained progressive-disclosure strategy for one resolved turn. */
export type LazyToolTransport = "codex_native" | "openai_native" | "generic_dispatch";

/**
 * Deferred tools that are never ranked, listed or grouped: a query, a tool
 * list or a group never shows them. They are reached only by exact name,
 * through tool_invoke or a names search, by an agent a turn notice told
 * about them. The recording tools are these: nearly every chat never needs
 * them, so they cost no request bytes and no search results.
 */
export function isUnlistedDeferredToolName(name: string): boolean {
  return isRecordingMediaToolName(name);
}

export const TOOL_SEARCH_NAME = "tool_search";
const TOOL_LIST_NAME = "tool_list";
const TOOL_INVOKE_NAME = "tool_invoke";
/** How deep each keyword ranking reaches when it is fused with a meaning ranking. */
const FUSION_DEPTH = 300;
/**
 * The most tools a search loads for one request without a decision model. One
 * search then usually brings what a task needs next, instead of one model
 * round trip per tool.
 */
const STRONGEST_PER_REQUEST = 3;

/** A search's independent requests: semicolon- or line-separated clauses with search words. */
function searchClauses(query: string): string[] {
  const clauses = query.split(/[;\n]+/).filter((part) => hasSearchTerms(part));
  return clauses.length ? clauses : [query];
}

/**
 * What candidates are gathered for: each request's sentences, since an agent
 * often writes several asks as prose in one request. Loading still follows
 * the requests themselves.
 */
function searchUnits(query: string): { clause: number; text: string }[] {
  return searchClauses(query).flatMap((clause, index) => {
    const sentences = clause.split(/(?<=[.!?])\s+/).filter((part) => hasSearchTerms(part));
    return (sentences.length > 1 ? sentences : [clause]).map((text) => ({ clause: index, text }));
  });
}

/** Round-robin over the requests' rankings, so every request is represented near the top. */
function interleave(rankings: readonly (readonly string[])[]): string[] {
  const out = new Set<string>();
  const depth = Math.max(0, ...rankings.map((ranking) => ranking.length));
  for (let rank = 0; rank < depth; rank++)
    for (const ranking of rankings) if (ranking[rank] !== undefined) out.add(ranking[rank]!);
  return [...out];
}
/** A tool's name after its server prefix, lowercased: `projects_search` for `records__projects_search`. */
const shortToolName = (name: string) => {
  const separator = name.indexOf("__");
  return (separator >= 0 ? name.slice(separator + 2) : name).toLowerCase();
};
/**
 * The words of a tool name, for ranking tools near it: separators become
 * spaces and digests drop out (`mcp_<digest>__orders_swap_item` is
 * "orders swap item").
 */
function toolNameWords(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word && word !== "mcp" && !/^[0-9a-f]{6,}$/i.test(word))
    .join(" ");
}
/** The repository Skill reader; searchable in a chat whose epoch began without it. */
export const REPOSITORY_SKILL_READ_TOOL_NAME = "repository_skill_read";
/**
 * Base runtime tools that stay in the first request on every transport. These
 * have no MCP connection to prepare, so "eager" here means schema visibility
 * only, not a first-request preparation barrier. Literal rather than
 * HUMAN_INPUT_TOOL_NAME: run-events imports this module.
 * `list_models` and `privacy_facts` are not here: a session's frozen
 * first-request tools revision decides theirs (see RARELY_USED_RUNTIME_TOOL_NAMES).
 */
const ALWAYS_VISIBLE_BASE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "exec_command",
  "write_stdin",
  "view_image",
  // A plain function tool on Chat Completions; Responses uses type apply_patch.
  "apply_patch",
  // The server-backed reader needs neither sandbox setup nor tool search.
  "skill_read",
  // Repository descriptors route to the live sandbox reader.
  "repository_skill_read",
  "request_human_input",
  // Jev-backed code search. Present only when the deployment and workspace
  // enable it; hiding it behind search would spend a model round trip to find
  // the tool that exists to save round trips.
  "code_search",
  // Provider web search, offered where the model has no hosted search. Hosted
  // search is never deferred, so neither is its replacement.
  "web_search",
  "web_fetch",
]);
/** True for a base runtime tool that is in the first request on every transport. */
export function isAlwaysVisibleBaseToolName(name: string): boolean {
  return ALWAYS_VISIBLE_BASE_TOOL_NAMES.has(name);
}
/**
 * The attempt's own sandbox tools. They run in the attempt's sandbox and need
 * nothing the deferred preparation (remote MCP connects and tool lists, and
 * the attempt catalog) produces, so they dispatch without waiting for it. A
 * command that calls Codemode before the attempt catalog is stored waits for
 * it at the API (requireActiveCodemodeCatalog).
 */
export const PREPARATION_INDEPENDENT_SANDBOX_TOOL_NAMES: readonly string[] = [
  "exec_command",
  "write_stdin",
  "apply_patch",
  "view_image",
];
const DISPATCH_MARKER_KEY = "opengeni.lazy_dispatch.v1";
const SEARCH_MARKER_KEY = "opengeni.lazy_search.v1";
/** Frozen companion schemas an entry-tool call disclosed, kept on the call itself. */
const FAMILY_DISCLOSURE_MARKER_KEY = "opengeni.family_disclosure.v1";
const INTERNAL_REGISTRATION_TOOL_MARKER_KEY = "opengeni.internal_lazy_registration.v1";
/**
 * Marks the local response that loads a new session's opening tools (see
 * LazyToolRuntime.openingToolLoad). No provider produced it, so it carries no
 * usage, timing or billing.
 */
const OPENING_TOOL_LOAD_MARKER_KEY = "opengeni.opening_tool_load.v1";
/** The one opening load a session can have, so its call ID is constant. */
const OPENING_TOOL_LOAD_CALL_ID = "call_opening_tools";

/** Whether a model stream event or response is the local opening tool load, not a provider response. */
export function isOpeningToolLoadResponse(value: unknown): boolean {
  const response =
    isRecord(value) && value.type === "response_done" && isRecord(value.response)
      ? value.response
      : value;
  return (
    isRecord(response) &&
    isRecord(response.providerData) &&
    response.providerData[OPENING_TOOL_LOAD_MARKER_KEY] === true
  );
}
const INTERNAL_DISPATCH_REGISTRATION_CALL_PREFIX = "opengeni:lazy-dispatch:register:";

const SEARCH_DESCRIPTION =
  "Find currently authorized tools by capability. Describe the action and resource you need; separate independent tasks with semicolons and include useful context. Loads the strongest few matches and returns compact alternatives; ranking is not certainty, so check the match. If a decision model is configured, it can select tools for ambiguous searches. With schemasLoaded:true, only tools have loaded schemas; suggestions are unloaded alternatives. With schemasLoaded:false, load chosen exact names with query:'' before invoking. Known exact names bypass ranking and inference. Call loaded tools through tool_invoke, not by their own names. Search is not exhaustive: tool_list view:'groups' shows available groups. Discovery never grants access.";
const NATIVE_SEARCH_DESCRIPTION =
  "Find currently authorized tools by capability. Describe the action and resource you need; separate independent tasks with semicolons and include useful context. Loads complete schemas for the strongest matches; ranking is not certainty, so check the match. If a decision model is configured, it can select tools for ambiguous searches. Call loaded functions directly. For compact alternatives or an empty result, use tool_list view:'groups' and browse a group, then load chosen exact names with query:''. Known exact names bypass ranking and inference. Discovery never grants access.";
const INVOKE_DESCRIPTION =
  "Invoke a tool whose complete schema was loaded by tool_search or an entry-tool disclosure. Pass its exact name and put its arguments in the nested arguments object. Call such a tool only this way: a call by its own name may run a different tool.";

/**
 * Appended to a listed tool's argument-schema failure on a tool_invoke route:
 * a provider that accepts only declared names can turn a call to a loaded
 * tool into a listed one, which then fails its schema.
 */
export const LOADED_TOOL_CALL_HINT =
  "If you meant a tool loaded by tool_search, call it through tool_invoke.";

const SEARCH_PARAMETERS = {
  type: "object",
  properties: {
    query: {
      type: "string",
      description: "Plain-language description of the capability you need.",
    },
    limit: {
      type: "number",
      minimum: 1,
      maximum: 20,
      description: "Maximum matching tools to return (default 8).",
    },
    names: {
      type: "array",
      items: { type: "string", maxLength: 512 },
      maxItems: 20,
      description:
        "Exact tool names to load with complete schemas. Replaces ranking; use query: ''.",
    },
  },
  required: ["query"],
  additionalProperties: false,
} as const;

const INVOKE_PARAMETERS = {
  type: "object",
  properties: {
    name: {
      type: "string",
      description: "Exact tool name returned by tool_search.",
    },
    arguments: {
      type: "object",
      description: "Arguments matching that tool's returned input schema.",
      additionalProperties: true,
    },
  },
  required: ["name", "arguments"],
  additionalProperties: false,
} as const;

type CloneCapableAgent = {
  getAllTools: (runContext: unknown) => Promise<Tool[]>;
  clone?: (config: unknown) => CloneCapableAgent;
  model?: string | Model;
};

type GenericDispatchMarker = {
  version: 1;
  arguments: string;
};

type GenericSearchMarker = {
  version: 1 | 2;
  output: string;
  /** Version 2 distinguishes compact hits from actually loaded definitions. */
  tools?: Record<string, unknown>[];
  /**
   * Native routes only: what the search output cannot carry, said after the
   * search result (generic routes put it in output): close candidates it did
   * not load, integrations it named that the person can connect, and the
   * person's other connected accounts.
   */
  notice?: string;
  /**
   * Generic routes: the disclosure tells the model to call these tools through
   * tool_invoke only (see toolDisclosureItem). Absent on a search recorded
   * before this existed, which keeps the text it was first sent with.
   */
  invokeOnly?: true;
};

/** A search decided but not yet recorded in the turn's search state. */
type SearchDecision = {
  result: GenericSearchMarker;
  query: string;
  names: readonly string[] | undefined;
  /**
   * Integrations the search names that the person can connect. Their notice
   * is added once the call is accepted, after any Connect card is shown.
   */
  connectable?: ConnectableIntegrations;
};

/**
 * The integrations a search names that the person can connect, and the one it
 * clearly names when it names exactly one distinctively (see
 * isDistinctiveIntegrationMention): only that one gets its Connect card from
 * the search itself.
 */
type ConnectableIntegrations = {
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

/** Why tool discovery showed no Connect card for an integration a request may name. */
export type DiscoveryCardSkipReason =
  | "several_named"
  | "not_distinctive"
  | "connected_alternative"
  | "lookup_timed_out"
  | "lookup_failed"
  | "no_card_tool";

/**
 * What became of a Connect card tool discovery could have shown, when none
 * was newly shown: skipped (and why), already in the chat, not shown by the
 * card tool (setup not permitted or unavailable), or a failed card call.
 * Recorded as a `tool.discovery_card` session event.
 */
export type DiscoveryCardEvent = {
  source: "tool_search" | "tool_list";
  outcome: "skipped" | "already_shown" | "not_shown" | "failed";
  reason?: DiscoveryCardSkipReason | "timeout" | "error";
  query: string;
  integrations: { capabilityId: string; name: string }[];
};

export type DiscoveryCardSink = (event: DiscoveryCardEvent) => void | Promise<void>;

/**
 * A Connect card in the chat after a search showed it: shown now, or already
 * shown since the person's latest message.
 */
export type ConnectCardReceipt = {
  eventId: string;
  alreadyShown: boolean;
  /** What the card tool said about it, for the model. */
  message?: string;
};

/**
 * Whether a search's Connect card is in the chat: a receipt, null when the
 * card tool answered without one, or "unknown" when the call failed or timed
 * out and the card may or may not have been posted.
 */
export type ConnectCardOutcome = ConnectCardReceipt | null | "unknown";

/**
 * Shows an integration's Connect card in this chat, as a call of the card tool
 * would, not again until the person writes. Null when the tool answered that
 * no card is in the chat.
 */
export type ConnectCardRequest = (
  integration: ConnectableIntegration,
  signal?: AbortSignal,
) => Promise<ConnectCardReceipt | null>;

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
function integrationNamedIn(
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
function mayNameUninstalledIntegration(query: string, index: ToolSearchIndex): boolean {
  return integrationQueryWords(query).some(
    ({ word, capitalised }) => capitalised || (word.length >= 4 && !index.knowsWord(word)),
  );
}

/** The integration an installed tool belongs to, as far as the tool says. */
type IntegrationOwner = { serverId?: string; name: string; providerDomain?: string };

/**
 * Whether a catalog integration is the one an installed tool belongs to: the
 * same capability as its server, the same name (spacing and case aside), or
 * the same vendor domain with names that agree ("Atlassian (v1)" and
 * "Atlassian"; not Microsoft Teams and Microsoft Excel).
 */
function ownsIntegration(owner: IntegrationOwner, integration: ConnectableIntegration): boolean {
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
 * The structured counterpart of connectableIntegrationNotice: whether a
 * Connect card is in the chat, and which event shows it. A reply can rely on
 * it instead of assuming a card was shown. Undefined when that is unknown.
 */
export function connectCardField(
  integration: ConnectableIntegration | undefined,
  card: ConnectCardOutcome | undefined,
): Record<string, unknown> | undefined {
  if (card === "unknown") return undefined;
  return card && integration
    ? {
        shown: true,
        capabilityId: integration.capabilityId,
        eventId: card.eventId,
        ...(card.alreadyShown ? { alreadyShown: true } : {}),
      }
    : { shown: false };
}

/**
 * The connected account a tool reaches: its source (one per account route),
 * how the account is named ("Gmail" or "Gmail (alice@example.com)"), its
 * connector, and the kind of need it serves (the connector's catalog
 * category, such as "communication") when one is known.
 */
export type ConnectedToolAccount = {
  source: string;
  label: string;
  connector: string;
  kind?: string;
  /** The connector's vendor domain, when known. */
  providerDomain?: string;
  /**
   * Whether this is its connector's default account for writes, when the
   * connector has one among several accounts; absent when it has none.
   */
  isDefault?: boolean;
};

/** At most this many other accounts are named; the rest are counted. */
const CONNECTED_ACCOUNTS_NAMED = 10;

/**
 * The plain text after a native search result about what it did not load:
 * requested names no authorized tool has, and close candidates (compact
 * name and description preview, as tool_list shows them).
 */
export function searchCandidatesNotice(
  loaded: boolean,
  unavailable: readonly string[],
  candidates: readonly { name: string; description: string }[],
): string | undefined {
  if (!unavailable.length && !candidates.length) return undefined;
  const lines: string[] = [];
  if (unavailable.length)
    lines.push(
      `No authorized tool is named ${unavailable.map((name) => JSON.stringify(name)).join(", ")}.`,
    );
  if (candidates.length) {
    lines.push(
      loaded ? "Close candidates this search did not load:" : "No tool loaded. Close candidates:",
    );
    for (const candidate of candidates)
      lines.push(
        candidate.description
          ? `- ${candidate.name}: ${candidate.description}`
          : `- ${candidate.name}`,
      );
    lines.push('Load one that fits with tool_search names:["<exact name>"] and query:"".');
  }
  return lines.join("\n");
}

/** The plain sentence a search result carries about the person's other connected accounts. */
export function connectedAccountsNotice(
  reached: readonly string[],
  others: readonly string[],
): string {
  const named = others.slice(0, CONNECTED_ACCOUNTS_NAMED).join(", ");
  const more = others.length - CONNECTED_ACCOUNTS_NAMED;
  return `These tools reach ${reached.join(", ")}. Also connected: ${named}${more > 0 ? `, and ${more} more` : ""}. If the request could mean those accounts too (the person's email, calendar or files), check each that fits, or say which account you checked and offer the others.`;
}

/**
 * Tools a search matched that every request already carries. Search only
 * loads deferred tools, so without this a search for one of them reads as
 * "this tool does not exist".
 */
export function alreadyAvailableNotice(names: readonly string[]): string {
  return names.length === 1
    ? `${names[0]} is already in your tool list; call it directly.`
    : `${names.join(", ")} are already in your tool list; call them directly.`;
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
const GENERIC_CATALOG_CATEGORIES: ReadonlySet<string> = new Set(["integrations", "custom"]);
/**
 * How long a search that strongly matched installed tools waits for the
 * catalog: above a typical read (about half a second on staging, rarely over
 * a second), below the general bound. Such a search reads the catalog only
 * when the query has a word that could name something the person has not
 * installed (see mayNameUninstalledIntegration).
 */
const BESIDE_STRONG_MATCHES_LOOKUP_TIMEOUT_MS = 1_500;

/**
 * The words a tool_list filter writes, for finding an integration it names:
 * the name prefix and group with digests, `mcp_` and `connection/` keys and
 * separators removed ("clickup" from namePrefix "clickup_"). Empty for a
 * filter of digests or punctuation alone.
 */
function listingFilterText(namePrefix: string, group: string): string {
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
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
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

/**
 * How long an accepted search waits for its Connect card: posting it reads the
 * catalog and writes the card, so it gets longer than the catalog read alone.
 */
const CONNECT_CARD_TIMEOUT_MS = 10_000;

/** The person-facing reason on a Connect card a search shows. */
function discoveryCardRationale(integration: ConnectableIntegration): string {
  return `Connect ${integration.name} so the agent can use it for this task.`;
}

/**
 * Shows a Connect card with the harness control server's card tool, through
 * the same authorized call path, policy and card as a model call of that tool.
 * The call says it comes from tool discovery, so the card is shown at most
 * once per chat. A result without a card (ready, unavailable, input needed)
 * or a failed call shows nothing.
 */
export function catalogConnectCardRequest(server: {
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
}): ConnectCardRequest {
  return async (integration, signal) => {
    const timeout = AbortSignal.timeout(CONNECT_CARD_TIMEOUT_MS);
    const options = { signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
    const args = {
      capabilityId: integration.capabilityId,
      rationale: discoveryCardRationale(integration),
    };
    const meta = { [TOOL_DISCOVERY_CARD_META_KEY]: true };
    const result = server.callToolResult
      ? await server.callToolResult(INTEGRATION_CARD_TOOL_NAME, args, meta, options)
      : await server.callTool(INTEGRATION_CARD_TOOL_NAME, args, meta, options);
    return connectCardReceiptFromResult(result);
  };
}

/**
 * The card a capability_authorization_request result says is in the chat:
 * only an explicit `cardShown: true` with the event that shows it counts.
 * Accepts the MCP content array or a full result.
 */
export function connectCardReceiptFromResult(result: unknown): ConnectCardReceipt | null {
  if (isRecord(result) && result.isError === true) return null;
  const content = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.content)
      ? result.content
      : [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(block.text);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed.cardShown !== true) continue;
    if (typeof parsed.eventId !== "string" || !parsed.eventId) continue;
    return {
      eventId: parsed.eventId,
      alreadyShown: parsed.alreadyShown === true,
      ...(typeof parsed.message === "string" && parsed.message ? { message: parsed.message } : {}),
    };
  }
  return null;
}

/**
 * Written once when the model calls an interaction entry tool (browser_open,
 * computer_open). The schemas are frozen at that moment so the disclosure the
 * provider sees after the step's results never changes on later requests,
 * even after a deploy changes the live catalog.
 */
type FamilyDisclosureMarker = {
  version: 1;
  tools: Record<string, unknown>[];
  /**
   * Native routes retain native loading; generic routes use tool_invoke.
   * Preserve the originating route on replay, never rewrite an old receipt.
   */
  viaToolInvoke: boolean;
  /** As GenericSearchMarker.invokeOnly. */
  invokeOnly?: true;
};

type FunctionCallItem = {
  type: "function_call";
  callId: string;
  name: string;
  arguments: string;
  providerData?: Record<string, unknown>;
  [key: string]: unknown;
};

function isFunctionTool(tool: Tool): tool is Tool & {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict: boolean;
} {
  return tool.type === "function" && typeof (tool as { name?: unknown }).name === "string";
}

function parseJsonObject(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function modelVisibleToolDefinition(tool: Tool): Record<string, unknown> | null {
  if (!isFunctionTool(tool)) return null;
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    strict: tool.strict,
  };
}

function unavailableToolResult(
  input: unknown,
  currentName?: (name: string) => string | undefined,
  dispatchable?: (name: string) => boolean,
): string {
  const requested = isRecord(input) && typeof input.name === "string" ? input.name : null;
  // A name that carries its arguments is answered for the tool it names.
  const name = requested ? (splitNameAndArgumentText(requested)?.base ?? requested) || null : null;
  if (name && dispatchable?.(name)) {
    return JSON.stringify({
      ok: false,
      error: {
        code: "invalid_tool_invoke",
        message: "tool_invoke requires an exact tool name and a nested arguments object.",
      },
    });
  }
  const renamed = name ? currentName?.(name) : undefined;
  return JSON.stringify({
    ok: false,
    error: {
      code: renamed ? "tool_renamed" : name ? "tool_unavailable" : "invalid_tool_invoke",
      message: renamed
        ? `Nothing ran: ${JSON.stringify(name)} is this tool's former name. Call it as ${JSON.stringify(renamed)}.`
        : name
          ? `Tool ${JSON.stringify(name)} is not currently authorized or available. Search again before retrying.`
          : "tool_invoke requires an exact tool name and a nested arguments object.",
    },
  });
}

/**
 * One authorized tool set as {@link LazyToolRuntime.refresh} classified it.
 * Never changed after it is built: a refresh replaces it whole, so a search
 * that started on it keeps one consistent pool and index across its awaits
 * (the meaning ranking, the decision model, the catalog lookup) while MCP
 * servers finishing preparation replace the tool set underneath it.
 */
class ToolCatalog {
  private searchIndex: ToolSearchIndex | undefined;
  /** Ranks the tools every request already carries, for alreadyAvailableNotice. */
  private visibleIndex: ToolSearchIndex | undefined;

  constructor(
    readonly tools: readonly Tool[],
    readonly functionTools: ReadonlyMap<string, Tool>,
    readonly searchableToolNames: ReadonlySet<string>,
  ) {}

  /** This catalog's searchable pool's index, built on first use. */
  searchIndexFor(pool: readonly Tool[]): ToolSearchIndex {
    return (this.searchIndex ??= new ToolSearchIndex(pool));
  }

  visibleIndexFor(visible: readonly Tool[]): ToolSearchIndex {
    return (this.visibleIndex ??= new ToolSearchIndex(visible));
  }
}

/** What one attempt knows about its tools: the current catalog, whether preparation has finished, and what earlier searches already loaded. @internal */
abstract class LazyToolState {
  readonly wrappedAgents = new WeakSet<object>();
  readonly wrappedModels = new WeakMap<Model, Model>();
  /** The current authorized tool set; replaced whole by {@link refresh}. */
  protected catalog = new ToolCatalog([], new Map(), new Set());
  /**
   * The disclosure hook of a tool whose model call makes other tools
   * available (AttemptToolDefinition.discloses, such as a Skill read loading
   * the tools the Skill declares). Set by the agent builder.
   */
  callDisclosure?: (
    toolName: string,
  ) => ((args: Record<string, unknown>) => Promise<readonly string[]>) | undefined;
  /** Function tools the current response's native tool search returned, by name. */
  protected readonly issuedTools = new Map<string, Tool>();
  protected readonly originalToolLoaders = new WeakMap<
    object,
    (runContext: unknown) => Promise<Tool[]>
  >();
  protected preparationSettled = false;
  /** The deferred preparation's rejection, once it rejected. */
  protected preparationFailure: { error: unknown } | null = null;
  /** A response's function calls were dispatched while preparation was still pending. */
  protected dispatchedBeforePreparation = false;
  protected preparedToolsLoaded = false;
  protected activeAgent: object | null = null;
  protected activeRunContext: unknown;
  readonly controlTools: Tool[];
  protected routerWasExposed: boolean;
  /** `list_models` and `privacy_facts` are searchable rather than in every request. */
  protected readonly rarelyUsedToolsSearchable: boolean;
  protected readonly repositorySkillReaderSearchable: boolean;
  /** Whether a search this turn already named the person's connected accounts. */
  protected connectedAccountsNamed = false;
  /**
   * This turn's search memory: tools earlier searches loaded, and tools they
   * showed as alternatives. A repeated search tells the selector what it
   * already loaded and shows alternatives the agent has not seen yet.
   */
  protected readonly loadedThisTurn = new Set<string>();
  protected readonly shownThisTurn = new Set<string>();
  /** Tools a new session's opening context is for (see openingToolLoad). */
  protected openingToolNames: readonly string[] = [];
  protected openingToolLoadConsidered = false;

  constructor(
    readonly transport: LazyToolTransport,
    protected readonly mcpServerIds: ReadonlySet<string>,
    protected readonly toolPreparationReady?: Promise<void>,
    protected readonly deferredMcpServerIds: ReadonlySet<string> = mcpServerIds,
    protected readonly preparationIndependentToolNames: ReadonlySet<string> = new Set(),
    protected readonly modelMcpServerIds: () => ReadonlyMap<string, string> = () => new Map(),
    protected readonly conditionalRouter = false,
    routerInHistory = false,
    protected readonly startToolPreparation?: () => void,
    protected readonly pendingMcpServerIds: ReadonlySet<string> = deferredMcpServerIds,
    /**
     * Exact model names a prepared deferred server keeps on the first request
     * (its harness control tools and the session's ToolRef.eager list).
     */
    protected readonly firstRequestMcpToolNames: () => ReadonlySet<string> = () => new Set(),
    protected readonly decisionModel?: ToolSelector,
    /** Best-effort MCP servers whose tools are missing this attempt, and why. */
    private readonly unavailableMcpServers: () => ReadonlyMap<string, string> = () => new Map(),
    /** Catalog integrations a search names that the person could connect. */
    protected readonly connectableLookup?: ConnectableIntegrationLookup,
    /** The connected account each tool reaches, by model tool name. */
    protected readonly connectedAccounts?: () => ReadonlyMap<string, ConnectedToolAccount>,
    /** Ranks tools by meaning alongside keywords; absent means keywords alone. */
    protected readonly meaningRanker?: ToolMeaningRanker,
    /**
     * Each MCP tool's server, namespace and name as its server publishes it,
     * by model tool name: what a reference name (`server.tool`) resolves by.
     */
    protected readonly mcpToolReferences: () => ReadonlyMap<string, McpToolReference> = () =>
      new Map(),
    /**
     * False when the host proved nothing this attempt attaches is deferred: a
     * pending preparation then exposes no router on its own. Tools that turn
     * out searchable once prepared still expose it.
     */
    protected readonly pendingPreparationDefers = true,
    /**
     * Shows the Connect card of an integration a search clearly names;
     * absent means searches only name it.
     */
    protected readonly connectCardRequest?: ConnectCardRequest,
    /**
     * The session's frozen first-request tools revision lets `list_models`
     * and `privacy_facts` be found through search. They are, only while the
     * host expects the router for other tools (pendingPreparationDefers), so
     * they never bring the router on their own. False keeps them in every
     * request, as before.
     */
    searchableRarelyUsedTools = false,
    /**
     * The session's frozen first-request tools revision puts
     * `tool_result_read` in every request (revision 2 and later), so the note
     * on a cut result names a call the model can make at once. False keeps it
     * searchable, as earlier sessions' tool lists never carried it.
     */
    protected readonly toolResultReaderListed = false,
    /**
     * `repository_skill_read` is found through search instead of being in
     * every request: the chat's prompt epoch began without it (its first
     * repository came mid-chat), so listing it would change the tool list.
     * Only while the host expects the router for other tools, like the
     * rarely used tools, so it never brings the router on its own.
     */
    repositorySkillReaderSearchable = false,
  ) {
    this.routerWasExposed = routerInHistory;
    this.rarelyUsedToolsSearchable = searchableRarelyUsedTools && pendingPreparationDefers;
    this.repositorySkillReaderSearchable =
      repositorySkillReaderSearchable && pendingPreparationDefers;
    this.controlTools =
      transport !== "generic_dispatch"
        ? [this.buildNativeSearchTool(), this.buildListTool()]
        : [
            this.buildGenericSearchTool(),
            this.buildGenericInvokeTool(),
            this.buildListTool(),
            this.buildNativeSearchTool(true),
          ];
    if (toolPreparationReady) {
      void toolPreparationReady.then(
        () => {
          this.preparationSettled = true;
        },
        (error: unknown) => {
          // The exact failure is rethrown at the model-response/tool boundary,
          // and at the next model request after calls dispatched without it.
          this.preparationFailure = { error };
        },
      );
    } else {
      this.preparationSettled = true;
    }
  }

  hasPendingPreparation(): boolean {
    return !this.preparationSettled;
  }

  protected discoveryCardSink: DiscoveryCardSink | undefined;

  /** Catalog lookup failures already recorded for the current sink. */
  protected recordedLookupFailures = new Set<string>();

  /**
   * The tools search ranks, with the copies a connector's other accounts have
   * after the rest. Identical tools of several accounts tie in ranking and the
   * first listed wins, so a tie goes to the connector's default account
   * whatever order its accounts' servers were listed in.
   */
  protected searchableTools(
    tools: readonly Tool[],
    catalog: ToolCatalog = this.catalog,
    unlisted: "exclude" | "include" = "exclude",
  ): Tool[] {
    const searchable = tools.filter(
      (tool) =>
        isFunctionTool(tool) &&
        catalog.searchableToolNames.has(tool.name) &&
        (unlisted === "include" || !isUnlistedDeferredToolName(tool.name)),
    );
    const accounts = this.connectedAccounts?.();
    if (!accounts?.size) return searchable;
    const notDefault = (tool: Tool) =>
      isFunctionTool(tool) && accounts.get(tool.name)?.isDefault === false;
    return [...searchable.filter((tool) => !notDefault(tool)), ...searchable.filter(notDefault)];
  }

  /**
   * Integrations selected for this turn whose tools could not be loaded, so a
   * search that finds nothing is not read as "this integration has no such
   * tool". Absent when every server loaded; read live, never recomputed for
   * an earlier result.
   */
  protected unavailableSources(): { unavailableSources?: { server: string; reason: string }[] } {
    const unavailable = [...this.unavailableMcpServers()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, 20)
      .map(([server, reason]) => ({ server, reason }));
    return unavailable.length ? { unavailableSources: unavailable } : {};
  }

  /** Function tools every request carries: search never loads them. */
  protected visibleTools(catalog: ToolCatalog): Tool[] {
    return catalog.tools.filter(
      (tool) =>
        isFunctionTool(tool) &&
        !catalog.searchableToolNames.has(tool.name) &&
        !this.controlTools.includes(tool),
    );
  }

  protected readonly hintedTools = new WeakMap<object, Tool>();
  protected abstract buildGenericSearchTool(): Tool;
  protected abstract buildNativeSearchTool(executionOnly?: boolean): Tool;
  protected abstract buildGenericInvokeTool(): Tool;
  protected abstract buildListTool(): Tool;
}

/** Prepares the current catalog and finds a tool in it by name. @internal */
abstract class LazyToolPreparation extends LazyToolState {
  startPreparation(): void {
    this.startToolPreparation?.();
  }

  async ensurePrepared(): Promise<void> {
    this.startPreparation();
    await this.toolPreparationReady;
    this.preparationSettled = true;
    if (!this.preparedToolsLoaded && this.activeAgent) {
      const loader = this.originalToolLoaders.get(this.activeAgent);
      if (!loader) {
        throw new Error("Lazy tool search lost the agent's exact tool loader");
      }
      const loaded = await loader(this.activeRunContext);
      this.refresh(loaded);
      this.preparedToolsLoaded = true;
    }
  }

  registerOriginalToolLoader(
    agent: object,
    loader: (runContext: unknown) => Promise<Tool[]>,
  ): void {
    this.originalToolLoaders.set(agent, loader);
  }

  async preparedToolsForAgent(
    agent: object,
    runContext: unknown,
    availableTools: readonly Tool[],
  ): Promise<Tool[]> {
    await this.ensurePrepared();
    const loader = this.originalToolLoaders.get(agent);
    if (!loader) {
      throw new Error("Lazy tool search lost the agent's exact tool loader");
    }
    const preparedTools = await loader(runContext);
    this.refresh(preparedTools);
    this.preparedToolsLoaded = true;
    const availableFunctionsByName = new Map(
      availableTools.filter(isFunctionTool).map((tool) => [tool.name, tool] as const),
    );
    // Preserve the exact configured object already held by Runner, adding only
    // tools that did not exist when the first request began. Returning a newly
    // materialized duplicate for an existing routing key is correctly rejected
    // by the SDK as an authority/identity collision.
    // A new tool is the agent's own view of it (agentToolView): the object
    // getAllTools would list and the missing-tool resolver binds, so it runs
    // with the agent's tool wrappers and a call to it in the same response
    // resolves to this same object.
    return preparedTools.map((tool) => {
      if (!isFunctionTool(tool)) return tool;
      const issued = availableFunctionsByName.get(tool.name) ?? agentToolView(agent, tool);
      this.issuedTools.set(tool.name, issued);
      return issued;
    });
  }

  refresh(tools: Tool[]): void {
    for (const tool of tools) {
      if (
        isFunctionTool(tool) &&
        (tool.name === TOOL_SEARCH_NAME ||
          tool.name === TOOL_LIST_NAME ||
          (this.transport === "generic_dispatch" && tool.name === TOOL_INVOKE_NAME))
      ) {
        throw new Error(
          `Tool name ${JSON.stringify(tool.name)} is reserved by progressive tool disclosure`,
        );
      }
    }
    const functionTools = new Map<string, Tool>();
    const searchableToolNames = new Set<string>();
    const modelServerIds = this.modelMcpServerIds();
    const firstRequestMcpToolNames = this.firstRequestMcpToolNames();
    const repositorySkillReaderSearchable = this.repositorySkillReaderSearchable;
    for (const tool of tools) {
      if (!isFunctionTool(tool)) continue;
      functionTools.set(tool.name, tool);
      if (
        ALWAYS_VISIBLE_BASE_TOOL_NAMES.has(tool.name) &&
        !(repositorySkillReaderSearchable && tool.name === REPOSITORY_SKILL_READ_TOOL_NAME)
      )
        continue;
      if (!this.rarelyUsedToolsSearchable && isRarelyUsedRuntimeToolName(tool.name)) continue;
      if (this.toolResultReaderListed && tool.name === TOOL_RESULT_READ_TOOL_NAME) continue;
      if (this.preparationIndependentToolNames.has(tool.name)) continue;
      // Exact first-party harness control tools (goal lifecycle, command
      // polling, wait_for_input) stay visible on every transport when the
      // authorized opengeni server listed them; its other tools stay deferred.
      if (isHarnessControlMcpFunctionTool(tool, this.mcpServerIds, modelServerIds)) continue;
      // The session's exact eager tool list (ToolRef.eager as names): those
      // tools of an authorized prepared server stay in the first request; the
      // server's other tools stay searchable.
      if (
        firstRequestMcpToolNames.has(tool.name) &&
        isSearchableMcpFunctionTool(tool, this.mcpServerIds, modelServerIds)
      )
        continue;
      // Each interaction family's entry tool (browser_open, computer_open)
      // stays visible so a browser or computer task starts without a search
      // round trip; calling it discloses the rest of the family.
      if (isInteractionEntryFunctionTool(tool, this.mcpServerIds, modelServerIds)) continue;
      // Origin, not transport: deferred MCP plus every non-MCP function tool
      // outside the base set. ToolRef.eager still decides the MCP arm.
      const lazy =
        isSearchableMcpFunctionTool(tool, this.deferredMcpServerIds, modelServerIds) ||
        !isSearchableMcpFunctionTool(tool, this.mcpServerIds, modelServerIds);
      if (lazy) {
        // After the preparation fence, deferred tools stay off the Agent
        // list. Search teaches names; a remembered raw name binds later
        // through resolveMissingFunctionTool. Do not use the SDK's
        // deferLoading gate — installLazyToolRuntime clears it. Browser and
        // Computer tools other than their entry tools, and image/video
        // schemas, hide behind search on every transport; the base set stays
        // in the first request.
        tool.deferLoading = false;
        searchableToolNames.add(tool.name);
      }
    }
    // A new catalog object, never the old one changed in place: a search
    // already running keeps answering from the catalog it started with.
    this.catalog = new ToolCatalog(tools, functionTools, searchableToolNames);
  }

  resolveFunctionTool(name: string): Tool | undefined {
    return this.catalog.functionTools.get(name);
  }

  /** Model names of every authorized function tool, deferred ones included. */
  knownFunctionToolNames(): string[] {
    return [...this.catalog.functionTools.keys()];
  }

  /**
   * Resolves a reference name (mcpToolReferenceMatches) to the model names of
   * the searchable MCP tools it refers to: `server.tool`, `server__tool` or
   * the published tool name, whatever the tool's model name is. A server
   * shared by several accounts refers to each account's tool; a plain tool
   * name several servers publish is left to toolsWithExactName, which loads
   * one and names the others. Undefined for a model name itself and for a
   * name no tool answers to.
   */
  protected referenceResolver(
    catalog: ToolCatalog = this.catalog,
  ): (name: string) => string[] | undefined {
    const pool = new Set(
      this.searchableTools(catalog.tools, catalog)
        .filter(isFunctionTool)
        .map((tool) => tool.name),
    );
    const references = [...this.mcpToolReferences()]
      .filter(([model]) => pool.has(model))
      .map(([, reference]) => reference);
    return (name) => {
      if (!name || pool.has(name)) return undefined;
      const matches = references.filter((reference) => mcpToolReferenceMatches(reference, name));
      if (matches.length === 0) return undefined;
      const plain = matches.every(
        (reference) => looseToolName(name) === looseToolName(reference.toolName),
      );
      return plain && matches.length > 1 ? undefined : matches.map((match) => match.wireName);
    };
  }

  /**
   * The model name of the authorized MCP tool whose former name
   * (isFormerMcpToolName) is `name`, when exactly one had it.
   */
  currentNameOfFormerTool(name: string): string | undefined {
    if (this.catalog.functionTools.has(name)) return undefined;
    const matches = [...this.mcpToolReferences().values()].filter(
      (reference) =>
        reference.wireName !== name &&
        this.catalog.functionTools.has(reference.wireName) &&
        isFormerMcpToolName(reference.registryId, reference.toolName, name),
    );
    return matches.length === 1 ? matches[0]!.wireName : undefined;
  }
}

/** Integrations and accounts a search names, and the Connect card that offers one. @internal */
abstract class LazyToolIntegrations extends LazyToolPreparation {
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
    // The tools the result gives the model: those it loaded, or, when it
    // loaded none, the candidates it lists (in the generic output, or in the
    // notice that follows a native result). Accounts reached only through a
    // lower suggestion are still named as others worth checking.
    const listed =
      (this.transport === "generic_dispatch" || !result.tools?.length
        ? (JSON.parse(result.output) as { tools?: { name?: unknown }[] }).tools
        : result.tools) ?? [];
    const shown = new Map<string, ConnectedToolAccount>();
    for (const tool of listed) {
      const account = typeof tool.name === "string" ? accounts.get(tool.name) : undefined;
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
      const notOwned = (integration: ConnectableIntegration) =>
        !owners.some((owner) => ownsIntegration(owner, integration));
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
      const owner: IntegrationOwner = {
        name: account.connector,
        ...(account.providerDomain ? { providerDomain: account.providerDomain } : {}),
      };
      if (!ownsIntegration(owner, integration)) return true;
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

/** Looks tools up by exact name or by their words, without a model. @internal */
abstract class LazyToolLookup extends LazyToolIntegrations {
  search(rawArguments: unknown): Tool[] {
    // Only an exact names search loads an unlisted tool.
    const unlisted = parseSearchArgs(rawArguments).names === undefined ? "exclude" : "include";
    return searchToolPool(
      this.searchableTools(this.catalog.tools, this.catalog, unlisted),
      rawArguments,
    );
  }

  /** Compact discovery has no schema byte exclusions and discloses no companions. */
  matches(rawArguments: unknown): Tool[] {
    const catalog = this.catalog;
    const tools = this.searchableTools(catalog.tools, catalog);
    return rankToolPool(tools, rawArguments, catalog.searchIndexFor(tools));
  }

  searchDisclosure(rawArguments: unknown): Record<string, unknown>[] {
    if (parseSearchArgs(rawArguments).names === undefined) return [];
    return this.search(rawArguments)
      .map(modelVisibleToolDefinition)
      .filter((definition): definition is Record<string, unknown> => definition !== null);
  }

  genericSearchOutput(rawArguments: unknown): string {
    const { names, limit } = parseSearchArgs(rawArguments);
    const tools = (
      names === undefined ? this.matches(rawArguments) : this.search(rawArguments)
    ).filter(isFunctionTool);
    // A name every request already carries is not unavailable: the notice
    // tells the model to call it directly.
    const visible = names ? new Set(this.alreadyAvailable("", names)) : new Set<string>();
    const unavailable = names
      ? unresolvedToolNames(tools, names).filter((name) => !visible.has(name))
      : [];
    // A short name several servers share loads one of them; the others stay
    // reachable as unloaded alternatives under their full names.
    const pool = names ? this.searchableTools(this.catalog.tools).filter(isFunctionTool) : [];
    const suggestions = [
      ...new Set([
        ...(names ?? [])
          .flatMap((name) => shortNameAlternatives(pool, name))
          .filter((tool) => !tools.includes(tool)),
        // The closest tools to each missing name, by its words: a guessed
        // or outdated name still finds the tool it meant.
        ...unavailable.flatMap((name) =>
          this.matches({ query: toolNameWords(name), limit }).filter(isFunctionTool),
        ),
      ]),
    ];
    return JSON.stringify({
      tools: tools.map(toolDescriptor),
      schemasLoaded: names !== undefined && tools.length > 0,
      ...(names === undefined ? {} : { unavailable }),
      ...this.unavailableSources(),
      ...(suggestions.length ? { suggestions: suggestions.map(toolDescriptor) } : {}),
    });
  }
}

/** Ranks the searchable tools for a query, by name, words, meaning and the decision model. @internal */
abstract class LazyToolRanking extends LazyToolLookup {
  /** One decision and one detached receipt per call; never recompute historical output. */
  async prepareSearch(
    rawArguments: unknown,
    signal?: AbortSignal,
    decided?: Promise<SearchDecision>,
  ): Promise<GenericSearchMarker> {
    const decision = await (decided ?? this.decideSearch(rawArguments, signal));
    return this.commitSearch(await this.withConnectableNotice(decision, signal));
  }

  /**
   * The slow part of a search: ranking, the decision model and the catalog
   * lookup. It reads this turn's search state but never writes it, so a
   * stream may start it as soon as the call is complete and drop it if the
   * response never finishes; only {@link commitSearch} records the search.
   */
  async decideSearch(rawArguments: unknown, signal?: AbortSignal): Promise<SearchDecision> {
    signal?.throwIfAborted();
    // The decision is replayed verbatim when the call executes, so it must
    // read the prepared catalog. Preparation can settle while the model is
    // still answering the first request; the tools that request carried then
    // lack every deferred server, and a search decided from them would report
    // tools that exist as unavailable.
    await this.ensurePrepared();
    const parsed = parseSearchArgs(rawArguments);
    const { query, limit } = parsed;
    if (parsed.names !== undefined) {
      const resolve = this.referenceResolver();
      const exact = {
        ...parsed,
        names: [...new Set(parsed.names.flatMap((name) => resolve(name) ?? [name]))],
      };
      const result = this.withCandidatesNotice({
        version: 2,
        output: this.genericSearchOutput(exact),
        tools: structuredClone(this.searchDisclosure(exact)),
      });
      return { result, query, names: parsed.names };
    }
    // One catalog for the whole decision: a refresh during the awaits below
    // (MCP servers finishing preparation on a first turn) replaces the
    // runtime's catalog, not this one.
    const catalog = this.catalog;
    const pool = this.searchableTools(catalog.tools, catalog);
    const index = catalog.searchIndexFor(pool);
    const { named, near, onlyNames } = this.namesInQuery(
      catalog,
      pool.filter(isFunctionTool),
      query,
    );
    const strong = index
      .strongMatches(query)
      .filter(isFunctionTool)
      .map((t) => t.name);
    const strongest = index
      .strongestMatches(query, STRONGEST_PER_REQUEST)
      .filter(isFunctionTool)
      .map((t) => t.name);
    // Either integration setup tool brings the other. A search that names an
    // integration the person can connect also loads the Connect card tool and
    // names that integration plainly, so the card is the next call. Tools that
    // strongly match without belonging to the named integration (a Slack bot
    // tool for "posts on Slack", meetings_search for "Linear issues") do not
    // stop the lookup; a strong match that is the named integration's own
    // tool does. Beside strong matches only a distinctive mention names an
    // integration, and the search waits for the catalog only briefly. The
    // catalog read runs alongside ranking and any decision model; only the
    // companions wait for it.
    const setup = integrationSetupToolNames(pool);
    const owners = this.integrationOwners(strong);
    const lookup: Promise<ConnectableIntegrations> =
      named.length ||
      setup.length < 2 ||
      owners.some((owner) => integrationNamedIn(query, owner)) ||
      (strong.length > 0 && !mayNameUninstalledIntegration(query, index))
        ? Promise.resolve({ named: [] })
        : this.connectableIntegrations(
            query,
            owners,
            { besideStrongMatches: strong.length > 0 },
            signal,
          );
    // Rejects only on cancellation, which the search itself observes.
    lookup.catch(() => undefined);
    const setupFor = async (chosen: readonly string[]) =>
      (chosen.some(isIntegrationSetupToolName)
        ? setup
        : (await lookup).named.length
          ? [INTEGRATION_CARD_TOOL_NAME]
          : []
      ).filter((name) => !chosen.includes(name));
    // A search that only names tools needs no ranking.
    const meaning = onlyNames
      ? undefined
      : await this.meaningRankings(pool.filter(isFunctionTool), query, signal);
    const ranked = await this.rankedSearch(
      rawArguments,
      { catalog, index, query, limit, named, near, onlyNames, strongest, meaning },
      setupFor,
      signal,
    );
    // A search that only names tools, or (without a selector or meaning
    // ranking) clearly matches one by keywords, needs no alternatives.
    // Otherwise the alternatives a result lists must reach the model on every
    // route.
    const result =
      onlyNames || (!this.decisionModel && !meaning && strong.length)
        ? ranked
        : this.withCandidatesNotice(ranked);
    const connectable = await lookup;
    return {
      result,
      query,
      names: undefined,
      ...(connectable.named.length || connectable.skipped ? { connectable } : {}),
    };
  }

  /**
   * Finish a decided search when its call is accepted: name the person's
   * other connected accounts (once per turn), note tools every request
   * already carries, and record what it loaded and showed for later searches.
   * Loading one account's tools by exact name (after browsing a group, say)
   * names the other accounts too, as a ranked search reaching that account does.
   */
  private commitSearch({ result, query, names }: SearchDecision): GenericSearchMarker {
    const accounts = this.connectedAccountsNotice(result);
    return this.remembered(
      this.withAlreadyAvailable(
        accounts ? this.withNotice(result, "connectedAccounts", accounts) : result,
        query,
        names,
      ),
    );
  }

  /** Records what a decided search loaded and showed, for later searches this turn. */
  private remembered(result: GenericSearchMarker): GenericSearchMarker {
    for (const tool of result.tools ?? []) this.loadedThisTurn.add(String(tool.name));
    const output = JSON.parse(result.output) as {
      schemasLoaded?: boolean;
      tools?: { name?: unknown }[];
      suggestions?: { name?: unknown }[];
    };
    for (const tool of [
      ...(output.schemasLoaded ? [] : (output.tools ?? [])),
      ...(output.suggestions ?? []),
    ])
      if (typeof tool.name === "string") this.shownThisTurn.add(tool.name);
    return result;
  }

  /**
   * Each of the search's units ({@link searchUnits}) ranked by meaning over
   * the authorized pool, or undefined (keywords alone) when there is no
   * meaning ranker or it does not answer in time. The turn's own cancellation
   * still wins.
   */
  private async meaningRankings(
    pool: readonly Tool[],
    query: string,
    signal?: AbortSignal,
  ): Promise<string[][] | undefined> {
    if (!this.meaningRanker || !pool.length) return undefined;
    const units = searchUnits(query);
    const deadline = AbortSignal.timeout(TOOL_MEANING_POLICY.deadlineMs);
    const rankings = await this.meaningRanker({
      queries: units.map((unit) => unit.text),
      tools: pool,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    }).catch(() => undefined);
    signal?.throwIfAborted();
    if (!Array.isArray(rankings) || rankings.length !== units.length) return undefined;
    // Only this pool's tools can be ranked, whatever the ranker returned.
    const names = new Set(pool.map((tool) => (tool as { name: string }).name));
    return rankings.map((ranking) =>
      Array.isArray(ranking) ? ranking.filter((name) => names.has(name)) : [],
    );
  }

  private async rankedSearch(
    rawArguments: unknown,
    search: {
      /** The catalog the search started on; every ranking reads this one. */
      catalog: ToolCatalog;
      index: ToolSearchIndex;
      query: string;
      limit: number;
      named: readonly string[];
      /** Tools a family in the query begins, judged before keyword candidates. */
      near: readonly string[];
      onlyNames: boolean;
      strongest: readonly string[];
      /** Each unit's meaning ranking, when one answered in time. */
      meaning: readonly (readonly string[])[] | undefined;
    },
    setupFor: (chosen: readonly string[]) => Promise<string[]>,
    signal?: AbortSignal,
  ): Promise<GenericSearchMarker> {
    const { catalog, index, query, limit, named, near, onlyNames, strongest, meaning } = search;
    const clauses = searchClauses(query);
    const units = searchUnits(query);
    const keywordRanking = (clause: string, depth: number) =>
      index
        .rank(clause, depth)
        .filter(isFunctionTool)
        .map((t) => t.name);
    // Each request's keyword ranking fused with its sentences' meaning
    // rankings, when meaning answered: what is loaded without a selector.
    const fused = meaning
      ? clauses.map((clause, i) =>
          fuseRankings([
            keywordRanking(clause, FUSION_DEPTH),
            ...units.flatMap((unit, u) => (unit.clause === i ? [meaning[u]!] : [])),
          ]),
        )
      : undefined;
    // Each sentence's own ranking: where candidates and alternatives come from.
    const recall = (depth: number) =>
      interleave(
        units.map((unit, u) =>
          meaning
            ? fuseRankings([keywordRanking(unit.text, FUSION_DEPTH), meaning[u]!])
            : keywordRanking(unit.text, depth),
        ),
      );
    // Without a selector, each request loads the top of its fused ranking,
    // else its best keyword match and the close ones from the same
    // integration (a fused ranking has no scores to tell close from far).
    // When nothing ranks, the top-ranked candidate still loads, since an
    // empty result hides candidates that fit.
    const lexical = () =>
      named.length
        ? named
        : fused
          ? [...new Set(fused.flatMap((ranking) => ranking.slice(0, 1)))]
          : strongest.length
            ? strongest
            : keywordRanking(query, 1);
    // What a result without a selection shows beside its loaded tools: the
    // fused rankings' next candidates, else the keyword matches.
    const unselected = (chosen: readonly string[]): true | string[] =>
      fused
        ? recall(FUSION_DEPTH)
            .filter((name) => !chosen.includes(name))
            .slice(0, limit)
        : true;
    // Every tool the query names loads: `limit` bounds ranked results and
    // suggestions, not the tools a search asked for by name.
    const namedLimit = named.length ? MAX_SEARCH_LIMIT : undefined;
    if (onlyNames || !this.decisionModel) {
      const chosen = lexical();
      const companions = await setupFor(chosen);
      return chosen.length || companions.length
        ? this.selectedSearch(
            chosen,
            rawArguments,
            onlyNames || unselected(chosen),
            companions,
            namedLimit,
          )
        : {
            version: 2,
            output: this.genericSearchOutput(rawArguments),
            tools: [],
          };
    }
    // Wider recall than the model-facing result page, not an execution quota:
    // tools the query names, the top candidates for each of its requests, and
    // tools those candidates' own descriptions point to.
    const pool = this.searchableTools(catalog.tools, catalog).filter(isFunctionTool);
    const byName = new Map(pool.map((tool) => [tool.name, tool]));
    const depth = Math.max(TOOL_SELECTION_POLICY.candidates, limit);
    const ranked = recall(depth)
      .slice(0, depth)
      .flatMap((name) => byName.get(name) ?? []);
    const candidates: Tool[] = [
      ...new Set([...[...named, ...near].flatMap((name) => byName.get(name) ?? []), ...ranked]),
    ];
    candidates.push(
      ...this.toolsNamedByCandidates(
        catalog,
        pool,
        candidates,
        TOOL_SELECTION_POLICY.pointedCandidates,
      ),
    );
    if (!candidates.length) {
      const companions = await setupFor([]);
      return companions.length
        ? this.selectedSearch([], rawArguments, false, companions)
        : {
            version: 2,
            output: JSON.stringify({
              tools: [],
              schemasLoaded: false,
              ...this.unavailableSources(),
            }),
            tools: [],
          };
    }
    signal?.throwIfAborted();
    let chosen: string[];
    let alternatives: string[];
    try {
      // A selection that has not answered by the deadline falls back to keywords
      // like any other selector failure; the turn's own cancellation still wins.
      const deadline = AbortSignal.timeout(TOOL_SELECTION_POLICY.deadlineMs);
      const references = this.mcpToolReferences();
      // The decision model reads a tool's published name where its model
      // name spells it differently (`server__tool`, punctuation, shortened).
      const published = (name: string) => {
        const toolName = references.get(name)?.toolName;
        return toolName !== undefined && toolName !== name ? toolName : undefined;
      };
      const judgments = await this.decisionModel({
        query,
        ...(units.length > 1 ? { requests: units.map((unit) => unit.text.trim()) } : {}),
        candidates: candidates.map((tool) => decisionCandidate(tool, published(String(tool.name)))),
        ...(this.loadedThisTurn.size ? { loadedEarlier: [...this.loadedThisTurn] } : {}),
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      const available = new Set(candidates.filter(isFunctionTool).map((t) => t.name));
      if (
        !Array.isArray(judgments) ||
        judgments.length !== available.size ||
        judgments.some(
          (judgment) =>
            typeof judgment?.name !== "string" ||
            !available.has(judgment.name) ||
            typeof judgment.probability !== "number" ||
            !(judgment.probability >= 0 && judgment.probability <= 1),
        ) ||
        new Set(judgments.map((judgment) => judgment.name)).size !== judgments.length
      )
        throw new Error("Invalid decision model selection");
      const selection = selectFromJudgments(judgments, this.decisionModel.loadThreshold);
      // Named tools are loaded whatever the judgments say; the selector
      // covers the query's other needs.
      chosen = [...new Set([...named, ...selection.load])];
      alternatives = selection.clear
        ? []
        : selection.rest
            .filter((name) => !chosen.includes(name) && !this.shownThisTurn.has(name))
            .slice(0, TOOL_SELECTION_POLICY.maxAlternatives);
    } catch {
      // Cancellation belongs to the owning turn, not the recovery path.
      signal?.throwIfAborted();
      const fallbackChosen = lexical();
      const companions = await setupFor(fallbackChosen);
      const fallback =
        fallbackChosen.length || companions.length
          ? this.selectedSearch(
              fallbackChosen,
              rawArguments,
              unselected(fallbackChosen),
              companions,
              namedLimit,
            )
          : {
              version: 2 as const,
              output: this.genericSearchOutput(rawArguments),
              tools: [],
            };
      return {
        ...fallback,
        output: JSON.stringify({
          ...JSON.parse(fallback.output),
          fallback: "decision_model_unavailable",
        }),
      };
    }
    signal?.throwIfAborted();
    // Everything the selector judged needed loads: `limit` bounds keyword
    // results and suggestions, not the tools a search asked for.
    return this.selectedSearch(
      chosen,
      rawArguments,
      alternatives,
      await setupFor(chosen),
      MAX_SEARCH_LIMIT,
    );
  }

  private selectedSearch(
    chosen: readonly string[],
    rawArguments: unknown,
    /** true: the keyword matches; a list: exactly these; false: none. */
    alternatives: boolean | readonly string[],
    companions: readonly string[] = [],
    /** The most chosen tools that load; the search's own limit unless a selector chose them. */
    loadLimit?: number,
  ): GenericSearchMarker {
    const { limit } = parseSearchArgs(rawArguments);
    // Resolve again after inference: revoked identities cannot be disclosed.
    // The existing disclosure byte budgets still apply, but automatic family
    // helpers are not a decision-model selection and do not enter its result.
    // Integration setup companions are explicit: they follow the selection and
    // do not count against its limit.
    const resolved = this.search({ query: "", names: [...chosen, ...companions], limit }).filter(
      isFunctionTool,
    );
    const selected = [
      ...resolved.filter((t) => chosen.includes(t.name)).slice(0, loadLimit ?? limit),
      ...resolved.filter((t) => companions.includes(t.name) && !chosen.includes(t.name)),
    ];
    const isSelected = (tool: Tool) =>
      selected.some((s) => s.name === (tool as { name: string }).name);
    const suggestions =
      alternatives === true
        ? // Loaded tools do not use up the alternatives: up to `limit` others are shown.
          this.matches({
            query: parseSearchArgs(rawArguments).query,
            limit: limit + selected.length,
          })
            .filter(isFunctionTool)
            .filter((t) => !isSelected(t))
            .slice(0, limit)
        : alternatives === false
          ? []
          : this.search({
              query: "",
              names: [...alternatives],
              limit: alternatives.length,
            })
              .filter(isFunctionTool)
              .filter((t) => alternatives.includes(t.name) && !isSelected(t))
              .sort((a, b) => alternatives.indexOf(a.name) - alternatives.indexOf(b.name));
    return {
      version: 2,
      output: JSON.stringify({
        tools: selected.map(toolDescriptor),
        schemasLoaded: selected.length > 0,
        unavailable: chosen.filter((name) => !selected.some((t) => t.name === name)),
        ...this.unavailableSources(),
        ...(alternatives !== false && (alternatives === true || suggestions.length)
          ? { suggestions: suggestions.map(toolDescriptor) }
          : {}),
      }),
      tools: structuredClone(
        selected
          .map(modelVisibleToolDefinition)
          .filter((t): t is Record<string, unknown> => t !== null),
      ),
    };
  }
}

/** The tools an agent searches, lists and invokes others with. @internal */
class LazyToolListing extends LazyToolRanking {
  /**
   * Model-visible schemas a call discloses: an entry tool's companions, or
   * the tools a call's own disclosure hook names (see callDisclosure),
   * loaded as a names search loads them. [] for any other call.
   */
  async familyDisclosure(
    toolName: string,
    rawArguments?: unknown,
  ): Promise<Record<string, unknown>[]> {
    if (isInteractionEntryToolName(toolName)) {
      return interactionEntryCompanions(toolName, this.searchableTools(this.catalog.tools))
        .map((tool) => modelVisibleToolDefinition(tool))
        .filter((definition): definition is Record<string, unknown> => definition !== null);
    }
    const discloses = this.callDisclosure?.(toolName);
    if (!discloses) return [];
    const args =
      typeof rawArguments === "string"
        ? parseJsonObject(rawArguments)
        : isRecord(rawArguments)
          ? rawArguments
          : null;
    if (!args) return [];
    // A disclosure only adds tools: if it cannot be read, the call runs
    // without one.
    const names = await discloses(args).catch(() => [] as readonly string[]);
    if (names.length === 0) return [];
    await this.ensurePrepared();
    const resolve = this.referenceResolver();
    return this.searchDisclosure({
      query: "",
      names: [...new Set(names.flatMap((name) => resolve(name) ?? [name]))],
    });
  }

  protected buildListTool(): Tool {
    return agentTool({
      name: TOOL_LIST_NAME,
      description:
        "Browse currently authorized deferred tools without ranking. Use view:'groups' for a compact directory with counts and examples, then group with an exact returned key to browse its tools. Default view:'tools' returns names and description previews, not schemas. Follow nextCursor until null with the same view and filters. namePrefix is an optional literal tool-name filter. Use tool_search with chosen exact names to load schemas. An empty page grants no new access and is not proof of capability absence.",
      // The SDK's non-strict schema type requires additionalProperties: true,
      // although a closed object with optional fields is valid non-strict JSON Schema.
      // Keep the wire contract closed, as with search/invoke below.
      parameters: {
        type: "object",
        properties: {
          view: {
            type: "string",
            enum: ["tools", "groups"],
            description:
              "Default tools; groups lists the available tool groups without loading schemas.",
          },
          group: {
            type: "string",
            description:
              "Exact group key returned by view:'groups'; filters only this authorized catalog.",
          },
          cursor: {
            type: "string",
            maxLength: 512,
            description:
              "Exact nextCursor from the previous page with the same view, group and namePrefix.",
          },
          namePrefix: {
            type: "string",
            maxLength: 512,
            description:
              "Optional literal tool-name prefix, not an authorization or connection identifier.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 40,
            description: "Maximum descriptors (default 20).",
          },
        },
        required: [],
        additionalProperties: false,
      } as never,
      strict: false,
      execute: async (input: unknown, _context: unknown, details) =>
        await this.withListingConnectCard(
          await this.listToolsOutput(input),
          input,
          details?.signal,
        ),
    }) as unknown as Tool;
  }

  /**
   * A first listing page that a name filter left empty, when the filter names
   * an integration the person has not installed but can connect: the listing
   * names it, as a search would, and shows its Connect card when it names
   * that one integration. A listing without such a filter is unchanged.
   */
  private async withListingConnectCard(
    output: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<string> {
    const args = isRecord(input) ? input : {};
    if (args.cursor !== undefined) return output;
    const filter = listingFilterText(
      typeof args.namePrefix === "string" ? args.namePrefix : "",
      typeof args.group === "string" ? args.group : "",
    );
    if (!filter) return output;
    const listed = JSON.parse(output) as Record<string, unknown>;
    if (listed.total !== 0) return output;
    const pool = this.searchableTools(this.catalog.tools).filter(isFunctionTool);
    const connectable = await this.connectableIntegrations(
      filter,
      this.integrationOwners(pool.map((tool) => tool.name)),
      { literal: true },
      signal,
    );
    const card = await this.discoveryCard(connectable, "tool_list", filter, signal);
    if (!connectable.named.length) return output;
    const field = connectCardField(connectable.clearlyNamed, card ?? null);
    return JSON.stringify({
      ...listed,
      notConnected: connectableIntegrationNotice(connectable.named, card ?? null),
      ...(field ? { connectCard: field } : {}),
    });
  }

  /** One tool_list page as its JSON output. */
  private async listToolsOutput(input: unknown): Promise<string> {
    await this.ensurePrepared();
    const args = isRecord(input) ? input : {};
    const prefix = typeof args.namePrefix === "string" ? args.namePrefix : "";
    const group = typeof args.group === "string" ? args.group : undefined;
    const references = this.mcpToolReferences();
    // Groups are keyed by each MCP tool's readable server namespace.
    const serverIds = new Map(
      [...this.modelMcpServerIds()].map(([name, serverId]) => [
        name,
        references.get(name)?.namespace ?? serverId,
      ]),
    );
    const cursor = typeof args.cursor === "string" ? args.cursor : undefined;
    const limit =
      typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(40, Math.floor(args.limit)))
        : 20;
    const authorizedTools = [...new Set(this.searchableTools(this.catalog.tools))]
      .filter(isFunctionTool)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    // A prefix also matches the name after the server separator and the
    // name a server publishes (`projects.` or `projects_`), and a server
    // with its separator (`slack.` or `slack__`) matches that server's tools.
    const shortPrefix = prefix.includes("__") ? null : prefix.replace(/[^A-Za-z0-9_-]/g, "_");
    const serverPrefix = /^(.+?)(?:\.|__)$/.exec(prefix)?.[1];
    const hasPrefix = (name: string) => {
      if (name.startsWith(prefix)) return true;
      const reference = references.get(name);
      if (
        serverPrefix !== undefined &&
        reference &&
        [reference.namespace, reference.namespaceBase, reference.registryId].includes(serverPrefix)
      ) {
        return true;
      }
      if (shortPrefix === null) return false;
      const own = name.includes("__") ? name.slice(name.lastIndexOf("__") + 2) : name;
      if (
        own.startsWith(shortPrefix) ||
        (reference !== undefined && wireNamePart(reference.toolName).startsWith(shortPrefix))
      ) {
        return true;
      }
      // A tool's hidden alias (its former name) finds the current tool.
      return (
        reference !== undefined &&
        mcpToolReferenceAliases(reference).some((alias) => alias.startsWith(shortPrefix))
      );
    };
    const inGroup = (tool: Tool & { name: string }) =>
      group === undefined || toolGroup(tool.name, serverIds) === group;
    const tools = authorizedTools.filter((tool) => hasPrefix(tool.name) && inGroup(tool));
    if (args.view === "groups") {
      const groups = toolGroups(tools, serverIds);
      const cursorIndex =
        cursor === undefined ? -1 : groups.findIndex((entry) => entry.group === cursor);
      if (cursor !== undefined && cursorIndex === -1)
        return JSON.stringify({
          error: "invalid_cursor",
          message: "Restart listing without a cursor in the current authorized catalog.",
        });
      const page: typeof groups = [];
      let index = cursorIndex + 1;
      for (; index < groups.length && page.length < limit; index++) {
        const entry = groups[index]!;
        if (
          Buffer.byteLength(
            JSON.stringify({
              groups: [...page, entry],
              total: groups.length,
              nextCursor: entry.group,
            }),
          ) >
          16 * 1024
        ) {
          if (!page.length)
            return JSON.stringify({
              error: "descriptor_too_large",
              message: "A tool group exceeds the listing budget.",
            });
          break;
        }
        page.push(entry);
      }
      return JSON.stringify({
        groups: page,
        total: groups.length,
        nextCursor: index < groups.length ? page.at(-1)!.group : null,
        ...(cursor === undefined ? this.unavailableSources() : {}),
      });
    }
    const cursorIndex = cursor === undefined ? -1 : tools.findIndex((tool) => tool.name === cursor);
    if (cursor !== undefined && cursorIndex === -1) {
      return JSON.stringify({
        error: "invalid_cursor",
        message: "Restart listing without a cursor in the current authorized catalog.",
      });
    }
    const descriptors: { name: string; description: string }[] = [];
    let index = cursorIndex + 1;
    for (; index < tools.length && descriptors.length < limit; index++) {
      const tool = tools[index]!;
      const descriptor = toolDescriptor(tool);
      const candidate = {
        tools: [...descriptors, descriptor],
        total: tools.length,
        nextCursor: tool.name,
      };
      if (Buffer.byteLength(JSON.stringify(candidate)) > 16 * 1024) {
        if (descriptors.length === 0) {
          return JSON.stringify({
            error: "descriptor_too_large",
            message: "A tool name exceeds the listing budget.",
          });
        }
        break;
      }
      descriptors.push(descriptor);
    }
    const result = {
      tools: descriptors,
      total: tools.length,
      nextCursor: index < tools.length ? descriptors.at(-1)!.name : null,
      ...(cursor === undefined ? this.unavailableSources() : {}),
    };
    if (!prefix || tools.length > 0 || group !== undefined) return JSON.stringify(result);

    // Preserve literal-prefix pagination. Recovery hints are descriptors
    // from the same authorized deferred pool, never schemas or new grants.
    const recovery = {
      ...result,
      message:
        "No tool names match this literal prefix. This does not establish capability absence. Load any suggested exact names with tool_search, or retry tool_list without namePrefix to browse the authorized catalog.",
      suggestions: [] as { name: string; description: string }[],
    };
    for (const candidate of authorizedTools) {
      if (!candidate.name.includes(prefix)) continue;
      const suggestion = {
        name: candidate.name,
        description: Array.from(candidate.description).slice(0, 160).join(""),
      };
      const next = { ...recovery, suggestions: [...recovery.suggestions, suggestion] };
      if (Buffer.byteLength(JSON.stringify(next)) > 16 * 1024) continue;
      recovery.suggestions.push(suggestion);
      if (recovery.suggestions.length >= Math.min(limit, 8)) break;
    }
    return JSON.stringify(recovery);
  }

  protected buildGenericSearchTool(): Tool {
    return agentTool({
      name: TOOL_SEARCH_NAME,
      description: SEARCH_DESCRIPTION,
      parameters: SEARCH_PARAMETERS as never,
      strict: false,
      execute: async (input: unknown, _context: unknown, details) => {
        await this.ensurePrepared();
        const marker = details?.toolCall?.providerData?.[SEARCH_MARKER_KEY] as
          | GenericSearchMarker
          | undefined;
        return marker?.output ?? (await this.prepareSearch(input, details?.signal)).output;
      },
    }) as unknown as Tool;
  }

  /** Preserve hosted client search and native function loading on native routes. */
  protected buildNativeSearchTool(executionOnly = false): Tool {
    const search = toolSearchTool({
      execution: "client",
      description: NATIVE_SEARCH_DESCRIPTION,
      parameters: SEARCH_PARAMETERS as never,
      execute: (async (args: {
        agent?: object;
        availableTools?: Tool[];
        runContext?: unknown;
        toolCall?: { arguments?: unknown; providerData?: Record<string, unknown> };
      }) => {
        const tools = args.agent
          ? await this.preparedToolsForAgent(args.agent, args.runContext, args.availableTools ?? [])
          : (args.availableTools ?? []);
        const pool = this.searchableTools(
          tools,
          this.catalog,
          parseSearchArgs(args.toolCall?.arguments).names === undefined ? "exclude" : "include",
        );
        const marker = args.toolCall?.providerData?.[SEARCH_MARKER_KEY] as
          | GenericSearchMarker
          | undefined;
        if (marker?.version === 2 && marker.tools) {
          // Selection ran once at the model-response boundary with the owning
          // request's cancellation signal. Revalidate identities here and let
          // the SDK serialize the native output from original executable tools.
          const selected = new Set(marker.tools.map((entry) => entry.name));
          return marker.tools.flatMap((entry) => {
            const found = pool.find((tool) => isFunctionTool(tool) && tool.name === entry.name);
            return found && selected.delete(entry.name) ? [found] : [];
          });
        }
        // An interrupted pre-upgrade native call has no frozen selection. Finish
        // it through the original executor contract, never rerun completed history.
        return searchToolPool(pool, args.toolCall?.arguments);
      }) as never,
    }) as Tool;
    if (executionOnly && search.type === "hosted_tool")
      search.providerData = {
        ...search.providerData,
        [INTERNAL_REGISTRATION_TOOL_MARKER_KEY]: true,
      };
    return search;
  }

  protected buildGenericInvokeTool(): Tool {
    return agentTool({
      name: TOOL_INVOKE_NAME,
      description: INVOKE_DESCRIPTION,
      parameters: INVOKE_PARAMETERS as never,
      strict: false,
      // A valid call is rewritten to the real tool name before Runner sees it.
      // Reaching this executor therefore means the requested tool is absent or
      // the dispatcher arguments were malformed; never bypass approval/guardrails
      // by invoking a real tool from inside this control tool.
      execute: (input: unknown) =>
        unavailableToolResult(
          input,
          (name) => this.currentNameOfFormerTool(name),
          (name) => this.dispatchTarget(name) !== undefined,
        ),
    }) as unknown as Tool;
  }

  /**
   * The function tool a tool_invoke call naming `name` runs: an authorized
   * tool by its name or a first-party tool by its former name. Never a
   * control tool.
   */
  dispatchTarget(name: string): { name: string; tool: Tool } | undefined {
    if (name === TOOL_INVOKE_NAME || name === TOOL_SEARCH_NAME || name === TOOL_LIST_NAME)
      return undefined;
    const direct = this.resolveFunctionTool(name);
    if (direct) return { name, tool: direct };
    const alias = firstPartyAliasModelToolName(name);
    const aliased = alias ? this.resolveFunctionTool(alias) : undefined;
    return alias && aliased ? { name: alias, tool: aliased } : undefined;
  }
}

/** Shared live registry populated from the exact tool snapshot prepared by Runner. */
export class LazyToolRuntime extends LazyToolListing {
  /** Record a response whose function calls dispatch without the preparation fence. */
  noteResponseDispatch(response: { output: ModelResponse["output"] }): void {
    if (
      !this.preparationSettled &&
      response.output.some((item) => isRecord(item) && item.type === "function_call")
    ) {
      this.dispatchedBeforePreparation = true;
    }
  }

  /**
   * A call that needs no prepared tool (a sandbox command, say) dispatches
   * while the remote tool lists are still loading. If that preparation then
   * failed, the turn fails with its exact error at the next model request,
   * as it did when every call joined the preparation.
   */
  throwIfPreparationFailedAfterEarlyDispatch(): void {
    if (this.dispatchedBeforePreparation && this.preparationFailure) {
      throw this.preparationFailure.error;
    }
  }

  async prepareConditionalRouter(): Promise<void> {
    // Router visibility already accounts for authorized pending server IDs.
    // Joining their catalog here would put background MCP setup back on the
    // first-request path for configured agents. Tool demand still joins the
    // exact preparation fence; settled empty catalogs keep the router hidden.
    if (this.conditionalRouter && !this.hasPendingPreparation()) await this.ensurePrepared();
  }

  visibleControlTools(): Tool[] {
    // Pending servers are genuinely deferred, even before tools/list completes.
    this.routerWasExposed ||=
      !this.conditionalRouter ||
      this.catalog.searchableToolNames.size > 0 ||
      (this.pendingPreparationDefers &&
        this.hasPendingPreparation() &&
        this.pendingMcpServerIds.size > 0);
    return this.routerWasExposed ? this.controlTools : [];
  }

  async resolveAuthorizedFunctionTool(name: string): Promise<Tool | null> {
    await this.ensurePrepared();
    const direct = this.resolveFunctionTool(name);
    if (direct && isFunctionTool(direct)) return direct;
    const separator = name.lastIndexOf(".");
    if (separator > 0) {
      const suffix = name.slice(separator + 1);
      const bySuffix = this.resolveFunctionTool(suffix);
      if (bySuffix && isFunctionTool(bySuffix)) return bySuffix;
    }
    return null;
  }

  noteToolResolution(agent: object, runContext: unknown): void {
    this.activeAgent = agent;
    this.activeRunContext = runContext;
  }

  /** A new model response starts: earlier search results no longer bind calls. */
  beginModelResponse(): void {
    this.issuedTools.clear();
  }

  /**
   * The object this response's tool search already handed the runner for the
   * tool's name, when it differs from the one a call resolved to. The runner
   * stops the turn when one name maps to two objects in a step; both come from
   * the same authorized catalog, so the search result is kept and the name
   * is logged.
   */
  issuedToolFor<T extends Tool>(tool: T): T {
    if (!isFunctionTool(tool)) return tool;
    const issued = this.issuedTools.get(tool.name);
    if (!issued || issued === tool) return tool;
    console.warn("[tool-search] a call and a tool search resolved one tool to two objects", {
      event: "tool_search_identity_conflict",
      toolName: tool.name.slice(0, 256),
    });
    return issued as T;
  }

  shouldHideSerializedTool(tool: SerializedTool): boolean {
    if (tool.type === "function") return this.catalog.searchableToolNames.has(tool.name);
    return (
      tool.type === "hosted_tool" &&
      tool.providerData?.type === "tool_search" &&
      tool.providerData[INTERNAL_REGISTRATION_TOOL_MARKER_KEY] === true
    );
  }

  configuredExecutionTools(tools: Tool[]): Tool[] {
    if (!this.toolPreparationReady) return tools;
    // Required/eager tools stay on the Agent list. Deferred tools stay off
    // getAllTools so the first-request schema stays cache-prefix stable; a
    // remembered raw name binds through resolveMissingFunctionTool instead.
    return tools.filter((tool) => {
      if (!isFunctionTool(tool)) return true;
      return !this.catalog.searchableToolNames.has(tool.name);
    });
  }

  /** True for a tool disclosed through search rather than sent on every request. */
  isDeferredFunctionTool(name: string): boolean {
    return this.catalog.searchableToolNames.has(name);
  }

  inspectSearchableTools(): ReadonlyArray<{
    name: string;
    description: string;
    parameters: unknown;
    strict?: boolean;
  }> {
    const tools: Array<{
      name: string;
      description: string;
      parameters: unknown;
      strict?: boolean;
    }> = [];
    for (const name of [...this.catalog.searchableToolNames].sort()) {
      const tool = this.catalog.functionTools.get(name);
      if (!tool || !isFunctionTool(tool)) continue;
      tools.push({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        ...(typeof tool.strict === "boolean" ? { strict: tool.strict } : {}),
      });
    }
    return tools;
  }

  requiresPreparationForFunctionCall(name: string): boolean {
    // Deferred preparation is one attempt-wide authority boundary, not only a
    // schema-discovery dependency. Keep the stable always-visible base tool
    // schemas on the first request, but make every ordinary function call join
    // the exact shared promise before Runner can dispatch it. The only
    // exceptions are exact attempt-local names supplied by the host, such as
    // the sandbox tools (PREPARATION_INDEPENDENT_SANDBOX_TOOL_NAMES). A
    // Codemode client such a command starts waits at the API for the attempt
    // catalog, and a preparation that failed meanwhile fails the turn at its
    // next model request (throwIfPreparationFailedAfterEarlyDispatch).
    return (
      !this.preparationIndependentToolNames.has(name) &&
      this.toolPreparationReady !== undefined &&
      !this.preparationSettled
    );
  }

  /**
   * Tools the turn's opening context is for, such as the tool that reaches the
   * open document a new chat is bound to. They load as if the model's first
   * step had searched for them by name (see openingToolLoad).
   */
  loadAtOpening(names: readonly string[]): void {
    this.openingToolNames = [...new Set(names)];
  }

  /**
   * The first model step of a turn that names opening tools is a tool_search
   * by those names, answered here without a provider call. The ordinary search
   * path then loads them, so the first provider request carries the search and
   * its result after the person's message, and the model can call the tools
   * directly. Instructions and the tool block stay byte-identical to every
   * other chat. Considered once, only when the request starts the turn (no
   * generated items after the last user message) and offers tool_search.
   * Names that are unknown, unauthorized or already in the request are
   * ignored; with none left this is null and the step goes to the provider.
   */
  hasOpeningToolLoad(): boolean {
    return !this.openingToolLoadConsidered && this.openingToolNames.length > 0;
  }

  async openingToolLoad(request: ModelRequest): Promise<ModelResponse | null> {
    if (!this.hasOpeningToolLoad()) return null;
    this.openingToolLoadConsidered = true;
    // A later attempt of the same turn (say, resumed with a newly delivered
    // update after the person's message) replays the stored load; loading
    // again would rewrite history that was already sent.
    if (!startsTurn(request.input) || holdsOpeningToolLoad(request.input)) return null;
    const offersSearch = request.tools.some((tool) =>
      this.transport === "generic_dispatch"
        ? tool.type === "function" && tool.name === TOOL_SEARCH_NAME
        : tool.type === "hosted_tool" && tool.providerData?.type === "tool_search",
    );
    if (!offersSearch) return null;
    request.signal?.throwIfAborted();
    await this.ensurePrepared();
    const pool = this.searchableTools(this.catalog.tools).filter(
      (tool): tool is Tool & { name: string } => isFunctionTool(tool),
    );
    const offered = new Set(
      request.tools.flatMap((tool) => (tool.type === "function" ? [tool.name] : [])),
    );
    const resolve = this.referenceResolver();
    const names = [
      ...new Set(
        this.openingToolNames.flatMap(
          (name) => resolve(name) ?? toolsWithExactName(pool, name).map((tool) => tool.name),
        ),
      ),
    ].filter((name) => !offered.has(name));
    if (names.length === 0) return null;
    const args = { query: "", names };
    const call =
      this.transport === "generic_dispatch"
        ? {
            type: "function_call",
            callId: OPENING_TOOL_LOAD_CALL_ID,
            name: TOOL_SEARCH_NAME,
            arguments: JSON.stringify(args),
            status: "completed",
          }
        : {
            type: "tool_search_call",
            call_id: OPENING_TOOL_LOAD_CALL_ID,
            execution: "client",
            status: "completed",
            arguments: args,
          };
    return {
      usage: new Usage(),
      output: [call] as ModelResponse["output"],
      providerData: { [OPENING_TOOL_LOAD_MARKER_KEY]: true },
    };
  }

  wrapModel(model: Model): Model {
    const existing = this.wrappedModels.get(model);
    if (existing) return existing;
    const wrapped = new LazyToolModel(model, this);
    this.wrappedModels.set(model, wrapped);
    this.wrappedModels.set(wrapped, wrapped);
    return wrapped;
  }

  /**
   * A listed function tool whose argument-schema failure, on a tool_invoke
   * route with searchable tools, ends with LOADED_TOOL_CALL_HINT when the
   * arguments show the call was meant for another tool (showsMisroutedCall).
   * The tool runs and validates as before; only that failure's text changes.
   * Its name, description and schema are its own, so the request's tool block
   * stays byte-identical. A call that tool_invoke dispatched keeps its result
   * unchanged. An input guardrail's schema rejection (`request_human_input`,
   * which the SDK returns without invoking the tool) gets the same hint.
   * Stable per tool.
   */
  withLoadedToolCallHint(tool: Tool): Tool {
    if (
      this.transport !== "generic_dispatch" ||
      tool.type !== "function" ||
      this.isDeferredFunctionTool(tool.name)
    )
      return tool;
    const existing = this.hintedTools.get(tool);
    if (existing) return existing;
    const invoke = tool.invoke.bind(tool);
    const misrouted = (input: unknown, providerData: unknown) =>
      this.catalog.searchableToolNames.size > 0 &&
      !this.isDeferredFunctionTool(tool.name) &&
      !(isRecord(providerData) && DISPATCH_MARKER_KEY in providerData) &&
      showsMisroutedCall(input, tool.parameters, this.searchableToolParameters());
    const inputGuardrails = (
      tool as { inputGuardrails?: Array<{ run: (args: any) => Promise<unknown> }> }
    ).inputGuardrails;
    const next = {
      ...tool,
      ...(inputGuardrails?.length
        ? {
            inputGuardrails: inputGuardrails.map((guardrail) => ({
              ...guardrail,
              run: async (args: any) => {
                const output = await guardrail.run(args);
                const behavior = isRecord(output) ? output.behavior : undefined;
                if (
                  !isRecord(behavior) ||
                  behavior.type !== "rejectContent" ||
                  typeof behavior.message !== "string" ||
                  !isArgumentSchemaFailure(behavior.message) ||
                  !misrouted(args?.toolCall?.arguments, args?.toolCall?.providerData)
                )
                  return output;
                return {
                  ...(output as object),
                  behavior: {
                    ...behavior,
                    message: withAppendedSentence(behavior.message, LOADED_TOOL_CALL_HINT),
                  },
                };
              },
            })),
          }
        : {}),
      invoke: async (...args: Parameters<typeof invoke>) => {
        const output = await invoke(...args);
        if (
          !isArgumentSchemaFailure(output) ||
          !misrouted(args[1], args[2]?.toolCall?.providerData)
        )
          return output;
        return withAppendedSentence(output, LOADED_TOOL_CALL_HINT) as typeof output;
      },
    } as Tool;
    this.hintedTools.set(tool, next);
    this.hintedTools.set(next, next);
    return next;
  }

  private *searchableToolParameters(): Iterable<unknown> {
    for (const name of this.catalog.searchableToolNames) {
      const tool = this.catalog.functionTools.get(name);
      if (tool && isFunctionTool(tool)) yield tool.parameters;
    }
  }
}

/** Bind a remembered raw name from the current authorized catalog, or null. */
export function createResolveMissingFunctionTool(runtime: LazyToolRuntime) {
  return async ({ name, toolCall }: { name: string; toolCall?: unknown }) => {
    const names = [name];
    if (isRecord(toolCall) && typeof toolCall.name === "string" && toolCall.name !== name) {
      names.push(toolCall.name);
    }
    for (const candidate of names) {
      const tool = await runtime.resolveAuthorizedFunctionTool(candidate);
      if (tool && isFunctionTool(tool)) return tool;
    }
    return null;
  };
}

const lazyToolRuntimeByAgent = new WeakMap<object, LazyToolRuntime>();

export function lazyToolRuntimeForAgent(agent: object): LazyToolRuntime | undefined {
  return lazyToolRuntimeByAgent.get(agent);
}

/**
 * Install provider-contained progressive disclosure on an agent.
 * Deferred schemas stay off the first-request tool block. A remembered raw
 * name binds through resolveMissingFunctionTool after the catalog is ready.
 * Classification is origin, not transport: the always-visible base set, eager
 * MCP tools, and the first-party harness control tools (goal lifecycle,
 * command polling, wait_for_input) stay in the first request when listed;
 * everything else is searchable.
 * Native routes retain hosted client search; other routes use stable ordinary
 * search/list/invoke controls. Neither path grows the top-level tool block.
 */
export function installLazyToolRuntime(
  agent: CloneCapableAgent,
  transport: LazyToolTransport,
  mcpServerIds: ReadonlySet<string>,
  toolPreparationReady?: Promise<void>,
  deferredMcpServerIds: ReadonlySet<string> = mcpServerIds,
  preparationIndependentToolNames: ReadonlySet<string> = new Set(),
  modelMcpServerIds?: () => ReadonlyMap<string, string>,
  conditionalRouter = false,
  routerInHistory = false,
  startToolPreparation?: () => void,
  pendingMcpServerIds: ReadonlySet<string> = deferredMcpServerIds,
  firstRequestMcpToolNames?: () => ReadonlySet<string>,
  decisionModel?: ToolSelector,
  unavailableMcpServers?: () => ReadonlyMap<string, string>,
  connectableLookup?: ConnectableIntegrationLookup,
  connectedAccounts?: () => ReadonlyMap<string, ConnectedToolAccount>,
  meaningRanker?: ToolMeaningRanker,
  mcpToolReferences?: () => ReadonlyMap<string, McpToolReference>,
  pendingPreparationDefers = true,
  connectCardRequest?: ConnectCardRequest,
  searchableRarelyUsedTools = false,
  toolResultReaderListed = false,
  repositorySkillReaderSearchable = false,
): LazyToolRuntime {
  const runtime = new LazyToolRuntime(
    transport,
    mcpServerIds,
    toolPreparationReady,
    deferredMcpServerIds,
    preparationIndependentToolNames,
    modelMcpServerIds,
    conditionalRouter,
    routerInHistory,
    startToolPreparation,
    pendingMcpServerIds,
    firstRequestMcpToolNames,
    decisionModel,
    unavailableMcpServers,
    connectableLookup,
    connectedAccounts,
    meaningRanker,
    mcpToolReferences,
    pendingPreparationDefers,
    connectCardRequest,
    searchableRarelyUsedTools,
    toolResultReaderListed,
    repositorySkillReaderSearchable,
  );
  installLazyToolRuntimeOnAgent(agent, runtime);
  return runtime;
}

function installLazyToolRuntimeOnAgent(agent: CloneCapableAgent, runtime: LazyToolRuntime): void {
  if (runtime.wrappedAgents.has(agent)) return;
  runtime.wrappedAgents.add(agent);
  lazyToolRuntimeByAgent.set(agent, runtime);

  if (
    agent.model &&
    typeof agent.model === "object" &&
    typeof agent.model.getResponse === "function" &&
    typeof agent.model.getStreamedResponse === "function"
  ) {
    agent.model = runtime.wrapModel(agent.model);
  }

  const originalGetAllTools = agent.getAllTools.bind(agent);
  runtime.registerOriginalToolLoader(agent, originalGetAllTools);
  agent.getAllTools = (async (runContext: unknown) => {
    runtime.noteToolResolution(agent, runContext);
    await runtime.prepareConditionalRouter();
    if (runtime.hasPendingPreparation()) {
      // Deferred MCP projections return an empty list until their shared
      // preparation fence settles, while required/eager MCP and ordinary agent
      // tools resolve normally through the policy-wrapped SDK path.
      const tools = await originalGetAllTools(runContext);
      runtime.refresh(tools);
      return [
        ...tools.map((tool) => runtime.withLoadedToolCallHint(tool)),
        ...runtime.visibleControlTools(),
      ];
    }
    const tools = await originalGetAllTools(runContext);
    runtime.refresh(tools);
    return [
      ...runtime
        .configuredExecutionTools(tools)
        .map((tool) => runtime.withLoadedToolCallHint(tool)),
      ...runtime.visibleControlTools(),
    ];
  }) as typeof agent.getAllTools;

  const originalClone = agent.clone?.bind(agent);
  if (originalClone) {
    agent.clone = ((config: unknown) => {
      const cloned = originalClone(config);
      installLazyToolRuntimeOnAgent(cloned, runtime);
      return cloned;
    }) as NonNullable<CloneCapableAgent["clone"]>;
  }
}

function restoredProviderData(providerData: unknown): Record<string, unknown> | undefined {
  if (!isRecord(providerData)) return undefined;
  const restored = { ...providerData };
  delete restored[DISPATCH_MARKER_KEY];
  delete restored[SEARCH_MARKER_KEY];
  delete restored[FAMILY_DISCLOSURE_MARKER_KEY];
  return Object.keys(restored).length > 0 ? restored : undefined;
}

/** Restore internal real-tool calls to the provider's original dispatcher transcript. */
export function restoreGenericDispatchHistory(input: ModelRequest["input"]): ModelRequest["input"] {
  if (!Array.isArray(input)) return input;
  let changed = false;
  const restoredInput: typeof input = [];
  for (const candidate of input) {
    if (isInternalGenericDispatchRegistrationItem(candidate)) {
      changed = true;
      continue;
    }
    const restored = restoreGenericDispatchHistoryItem(candidate);
    changed ||= restored !== candidate;
    restoredInput.push(restored);
  }
  return changed ? restoredInput : input;
}

/** Per-item form used by the run-local memoized wire projector. */
export function restoreGenericDispatchHistoryItem<T>(candidate: T): T {
  if (
    !isRecord(candidate) ||
    (candidate.type !== "function_call" && candidate.type !== "tool_search_call")
  )
    return candidate;
  const providerData = isRecord(candidate.providerData) ? candidate.providerData : undefined;
  const marker = providerData?.[DISPATCH_MARKER_KEY];
  const hasDispatchMarker =
    isRecord(marker) && marker.version === 1 && typeof marker.arguments === "string";
  const searchMarker = providerData?.[SEARCH_MARKER_KEY];
  const hasSearchMarker =
    isRecord(searchMarker) &&
    (searchMarker.version === 1 || searchMarker.version === 2) &&
    typeof searchMarker.output === "string";
  const hasFamilyMarker =
    providerData !== undefined && FAMILY_DISCLOSURE_MARKER_KEY in providerData;
  if (!hasDispatchMarker && !hasSearchMarker && !hasFamilyMarker) {
    return candidate;
  }
  const restored = { ...candidate } as Record<string, unknown>;
  if (hasDispatchMarker) {
    restored.name = TOOL_INVOKE_NAME;
    restored.arguments = marker.arguments;
  }
  const cleanProviderData = restoredProviderData(providerData);
  if (cleanProviderData) restored.providerData = cleanProviderData;
  else delete restored.providerData;
  return restored as T;
}

function callId(candidate: Record<string, unknown>): string | null {
  if (typeof candidate.callId === "string") return candidate.callId;
  if (typeof candidate.call_id === "string") return candidate.call_id;
  const providerData = isRecord(candidate.providerData) ? candidate.providerData : null;
  return providerData && typeof providerData.call_id === "string" ? providerData.call_id : null;
}

export function isInternalGenericDispatchRegistrationItem(candidate: unknown): boolean {
  if (!isRecord(candidate)) return false;
  if (candidate.type !== "tool_search_call" && candidate.type !== "tool_search_output")
    return false;
  return callId(candidate)?.startsWith(INTERNAL_DISPATCH_REGISTRATION_CALL_PREFIX) ?? false;
}

function restoreGenericSearchResults(input: ModelRequest["input"]): ModelRequest["input"] {
  if (!Array.isArray(input)) return input;
  const disclosures = new Map<string, string>();
  for (const candidate of input) {
    if (!isRecord(candidate) || candidate.type !== "function_call") continue;
    const id = callId(candidate);
    const marker = isRecord(candidate.providerData)
      ? candidate.providerData[SEARCH_MARKER_KEY]
      : undefined;
    if (
      id &&
      isRecord(marker) &&
      (marker.version === 1 || marker.version === 2) &&
      typeof marker.output === "string"
    ) {
      disclosures.set(id, marker.output);
    }
  }
  if (disclosures.size === 0) return input;
  let changed = false;
  const restored = input.map((candidate) => {
    if (!isRecord(candidate) || candidate.type !== "function_call_result") {
      return candidate;
    }
    const id = callId(candidate);
    const output = id ? disclosures.get(id) : undefined;
    if (output === undefined || candidate.output === output) return candidate;
    changed = true;
    return { ...candidate, output };
  });
  return changed ? restored : input;
}

/** Restore every historical generic-dispatch call to its provider-visible transcript. */
export function restoreGenericDispatchHistoryItems(
  input: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return restoreGenericDispatchHistory(input as ModelRequest["input"]) as Array<
    Record<string, unknown>
  >;
}

function transformGenericDispatchCall(
  candidate: unknown,
  runtime: LazyToolRuntime,
  preparedSearch?: GenericSearchMarker,
): unknown[] {
  if (!isRecord(candidate) || candidate.type !== "function_call") return [candidate];
  if (candidate.name === TOOL_SEARCH_NAME && typeof candidate.arguments === "string") {
    const providerData = isRecord(candidate.providerData) ? candidate.providerData : {};
    if (SEARCH_MARKER_KEY in providerData) {
      throw new Error("Provider function call collided with lazy-search metadata");
    }
    return [
      {
        ...candidate,
        providerData: {
          ...providerData,
          [SEARCH_MARKER_KEY]: {
            ...(preparedSearch ??
              ({
                version: 2,
                output: runtime.genericSearchOutput(candidate.arguments),
                tools: structuredClone(runtime.searchDisclosure(candidate.arguments)),
              } satisfies GenericSearchMarker)),
            ...(runtime.transport === "generic_dispatch" ? { invokeOnly: true as const } : {}),
          } satisfies GenericSearchMarker,
        },
      },
    ];
  }
  if (candidate.name !== TOOL_INVOKE_NAME || typeof candidate.arguments !== "string") {
    return [restoreDirectDeferredCallArgumentTypes(candidate, runtime)];
  }
  const dispatch = parseJsonObject(candidate.arguments);
  const requestedName = dispatch && typeof dispatch.name === "string" ? dispatch.name : null;
  // A first-party tool's hidden alias (its former name) dispatches the current tool.
  const aliasName =
    requestedName !== null && !runtime.resolveFunctionTool(requestedName)
      ? firstPartyAliasModelToolName(requestedName)
      : undefined;
  const name = aliasName ?? requestedName;
  const args = dispatch?.arguments;
  const originalCallId = callId(candidate);
  const target =
    name && isRecord(args) && runtime.resolveFunctionTool(name)
      ? { name, arguments: JSON.stringify(args) }
      : recoveredDispatch(candidate.arguments, runtime);
  if (!target || !originalCallId) return [candidate];
  const providerData = isRecord(candidate.providerData) ? candidate.providerData : {};
  if (DISPATCH_MARKER_KEY in providerData) {
    throw new Error("Provider function call collided with lazy-dispatch metadata");
  }
  return [
    {
      ...candidate,
      name: target.name,
      arguments: target.arguments,
      providerData: {
        ...providerData,
        [DISPATCH_MARKER_KEY]: {
          version: 1,
          arguments: candidate.arguments,
        } satisfies GenericDispatchMarker,
      },
    } as unknown as FunctionCallItem,
  ];
}

/**
 * The call a malformed tool_invoke unambiguously means, or null. A provider
 * parser can leave the model's own argument markup (GLM or Qwen pairs) or a
 * JSON object in `name` after the tool name, send `arguments` as text, or
 * send the whole call as markup. Recovered only when that text parses
 * completely, nothing else contradicts it, and the name is one a well-formed
 * tool_invoke could call; the stored marker still replays the model's exact
 * call. Anything else reaches the tool_invoke executor's error.
 */
function recoveredDispatch(
  argumentsText: string,
  runtime: LazyToolRuntime,
): { name: string; arguments: string } | null {
  const dispatch = parseArgumentText(argumentsText);
  if (!dispatch || typeof dispatch.name !== "string") return null;
  if (Object.keys(dispatch).some((key) => key !== "name" && key !== "arguments")) return null;
  // Every value the outer parse returned has a known end (a JSON string, or
  // markup that closed it or ended with the call's closing tag), so a nested
  // value may leave its own last closing tag out.
  const nested = { bounded: true };
  let args: unknown =
    typeof dispatch.arguments === "string"
      ? parseArgumentText(dispatch.arguments, nested)
      : (dispatch.arguments ?? {});
  if (!isRecord(args)) return null;
  const split = splitNameAndArgumentText(dispatch.name);
  const target = runtime.dispatchTarget(split ? split.base : dispatch.name.trim());
  if (!target || !isFunctionTool(target.tool)) return null;
  if (split) {
    const carried = parseArgumentText(split.rest, nested);
    if (!carried || Object.keys(args).length > 0) return null;
    if (Object.hasOwn(carried, "arguments")) {
      // The rest of a tool_invoke call, unless the tool has its own `arguments`.
      const properties = isRecord(target.tool.parameters)
        ? target.tool.parameters.properties
        : undefined;
      if (Object.keys(carried).length !== 1) return null;
      if (isRecord(properties) && Object.hasOwn(properties, "arguments")) return null;
      args =
        typeof carried.arguments === "string"
          ? parseArgumentText(carried.arguments, nested)
          : carried.arguments;
      if (!isRecord(args)) return null;
    } else {
      args = carried;
    }
  }
  const text = JSON.stringify(args);
  return {
    name: target.name,
    arguments: restoreDeferredToolArgumentTypes(text, target.tool.parameters) ?? text,
  };
}

/**
 * A direct call by exact name to a search-disclosed tool reaches the provider
 * without that tool's schema, so its scalar, array and object values can
 * arrive as strings. Restore the declared types before Runner dispatches it.
 */
export function restoreDirectDeferredCallArgumentTypes(
  candidate: Record<string, unknown>,
  runtime: LazyToolRuntime,
): Record<string, unknown> {
  if (typeof candidate.name !== "string" || typeof candidate.arguments !== "string") {
    return candidate;
  }
  if (!runtime.isDeferredFunctionTool(candidate.name)) return candidate;
  const tool = runtime.resolveFunctionTool(candidate.name);
  if (!tool || !isFunctionTool(tool)) return candidate;
  const restored = restoreDeferredToolArgumentTypes(candidate.arguments, tool.parameters);
  return restored === null ? candidate : { ...candidate, arguments: restored };
}

export function transformGenericDispatchResponse(
  response: ModelResponse,
  runtime: LazyToolRuntime,
): ModelResponse {
  return {
    ...response,
    output: response.output.flatMap((item) =>
      transformGenericDispatchCall(item, runtime),
    ) as ModelResponse["output"],
  };
}

/** Apply the transport's response rewrites to one model output item. */
async function transformResponseItem(
  received: unknown,
  runtime: LazyToolRuntime,
  signal?: AbortSignal,
  decided?: EarlySearchDecisions,
): Promise<unknown[]> {
  const item = await withProviderValidCallName(received, runtime);
  if (isRecord(item) && item.type === "tool_search_call") {
    const providerData = isRecord(item.providerData) ? item.providerData : {};
    if ((item.execution ?? providerData.execution) === "client") {
      if (SEARCH_MARKER_KEY in providerData)
        throw new Error("Provider tool-search call collided with lazy-search metadata");
      await runtime.ensurePrepared();
      return [
        {
          ...item,
          providerData: {
            ...providerData,
            [SEARCH_MARKER_KEY]: await runtime.prepareSearch(
              item.arguments,
              signal,
              decided?.take(item),
            ),
          },
        },
      ];
    }
  }
  if (runtime.transport !== "generic_dispatch") {
    return [
      await withFamilyDisclosure(
        isRecord(item) && item.type === "function_call"
          ? restoreDirectDeferredCallArgumentTypes(item, runtime)
          : item,
        runtime,
      ),
    ];
  }
  const search =
    isRecord(item) &&
    item.type === "function_call" &&
    item.name === TOOL_SEARCH_NAME &&
    typeof item.arguments === "string";
  const items = transformGenericDispatchCall(
    item,
    runtime,
    search ? await runtime.prepareSearch(item.arguments, signal, decided?.take(item)) : undefined,
  );
  return Promise.all(items.map((candidate) => withFamilyDisclosure(candidate, runtime)));
}

/**
 * A model-written call whose name a provider would reject (a published
 * `server.tool` form) named, once and before it is stored, as the authorized
 * tool it denotes or by its stable alias, so the history replays valid on
 * every later request (see provider-tool-names.ts). Deferred tools are only
 * in the catalog once preparation ran; after a preparation failure the
 * catalog is partial, so the call keeps an alias rather than a guess.
 */
async function withProviderValidCallName(
  item: unknown,
  runtime: LazyToolRuntime,
): Promise<unknown> {
  if (!isRecord(item) || item.type !== "function_call" || typeof item.name !== "string")
    return item;
  if (isProviderToolName(item.name)) return item;
  let known: string[] = [];
  try {
    await runtime.ensurePrepared();
    known = runtime.knownFunctionToolNames();
  } catch {
    known = [];
  }
  const name = providerValidCallName(item.name, known);
  return name === item.name ? item : { ...item, name };
}

async function transformResponseOutput(
  output: ModelResponse["output"],
  runtime: LazyToolRuntime,
  signal?: AbortSignal,
  decided?: EarlySearchDecisions,
): Promise<ModelResponse["output"]> {
  const transformed = (
    await Promise.all(output.map((item) => transformResponseItem(item, runtime, signal, decided)))
  ).flat();
  const unchanged =
    transformed.length === output.length &&
    transformed.every((item, index) => item === output[index]);
  return unchanged ? output : (transformed as ModelResponse["output"]);
}

/**
 * Searches one streamed response started deciding while the provider was
 * still finishing it. A client search call is complete at its
 * `response.output_item.done`; the response's terminal event can follow
 * hundreds of milliseconds later, and ranking or the decision model would
 * otherwise only begin then, delaying the response's settlement and the next
 * request by the whole search. Each decision is recorded in the turn's
 * search state only when its call is transformed, and one the response never
 * completes is dropped unrecorded.
 */
class EarlySearchDecisions {
  private readonly pending = new Map<string, Promise<SearchDecision>>();

  constructor(
    private readonly runtime: LazyToolRuntime,
    private readonly signal: AbortSignal | undefined,
  ) {}

  /** Start deciding the search a raw Responses stream event completes, if any. */
  observe(event: StreamEvent): void {
    if (event.type !== "model") return;
    const raw = (event as { event?: unknown }).event;
    if (!isRecord(raw) || raw.type !== "response.output_item.done") return;
    const item = raw.item;
    if (!isRecord(item)) return;
    const isClientSearch = item.type === "tool_search_call" && item.execution === "client";
    const isGenericSearch =
      this.runtime.transport === "generic_dispatch" &&
      item.type === "function_call" &&
      item.name === TOOL_SEARCH_NAME &&
      typeof item.arguments === "string";
    if (!isClientSearch && !isGenericSearch) return;
    const key = earlySearchKey(item);
    if (key === null || this.pending.has(key)) return;
    const decision = this.runtime.decideSearch(item.arguments, this.signal);
    // Observed when the call is transformed; a dropped response leaves it unobserved.
    decision.catch(() => undefined);
    this.pending.set(key, decision);
  }

  /** The decision started for this call, once; undefined decides it now. */
  take(item: Record<string, unknown>): Promise<SearchDecision> | undefined {
    const key = earlySearchKey(item);
    if (key === null) return undefined;
    const decision = this.pending.get(key);
    this.pending.delete(key);
    return decision;
  }
}

/** The same call in the raw stream and in the SDK's converted output. */
function earlySearchKey(item: Record<string, unknown>): string | null {
  const id = callId(item);
  if (!id) return null;
  return `${String(item.type)}\u0000${id}\u0000${JSON.stringify(item.arguments ?? null)}`;
}

/**
 * Freeze the family an entry-tool call discloses onto the call. The provider
 * sees the disclosure after that step's results (see
 * expandInteractionFamilyDisclosures), so the model's next step can observe
 * and act without first searching for the tools.
 */
async function withFamilyDisclosure(
  candidate: unknown,
  runtime: LazyToolRuntime,
): Promise<unknown> {
  if (!isRecord(candidate) || candidate.type !== "function_call") return candidate;
  if (
    typeof candidate.name !== "string" ||
    !(isInteractionEntryToolName(candidate.name) || runtime.callDisclosure?.(candidate.name))
  ) {
    return candidate;
  }
  const providerData = isRecord(candidate.providerData) ? candidate.providerData : {};
  if (FAMILY_DISCLOSURE_MARKER_KEY in providerData) return candidate;
  const tools = await runtime.familyDisclosure(candidate.name, candidate.arguments);
  if (tools.length === 0) return candidate;
  return {
    ...candidate,
    providerData: {
      ...providerData,
      [FAMILY_DISCLOSURE_MARKER_KEY]: {
        version: 1,
        tools,
        viaToolInvoke: runtime.transport === "generic_dispatch",
        ...(runtime.transport === "generic_dispatch" ? { invokeOnly: true as const } : {}),
      } satisfies FamilyDisclosureMarker,
    },
  };
}

type PendingDisclosure = {
  tools: Record<string, unknown>[];
  viaToolInvoke: boolean;
  invokeOnly: boolean;
};

function familyDisclosure(candidate: Record<string, unknown>): PendingDisclosure | null {
  const providerData = isRecord(candidate.providerData) ? candidate.providerData : null;
  const marker = providerData?.[FAMILY_DISCLOSURE_MARKER_KEY];
  if (!isRecord(marker) || marker.version !== 1 || !Array.isArray(marker.tools)) return null;
  const tools = marker.tools.filter(
    (tool): tool is Record<string, unknown> => isRecord(tool) && typeof tool.name === "string",
  );
  return tools.length > 0
    ? {
        tools,
        viaToolInvoke: marker.viaToolInvoke === true,
        invokeOnly: marker.viaToolInvoke === true && marker.invokeOnly === true,
      }
    : null;
}

function disclosedToolNames(tools: unknown): string[] {
  if (!Array.isArray(tools)) return [];
  return tools.flatMap((tool) =>
    isRecord(tool) && typeof tool.name === "string" ? [tool.name] : [],
  );
}

function genericSearchOutputNames(output: string): string[] {
  const parsed = parseJsonObject(output);
  // Legacy search results carried definitions. Compact candidate descriptors
  // are not disclosures and must never suppress a later actual schema load.
  return parsed && parsed.schemasLoaded === undefined ? disclosedToolNames(parsed.tools) : [];
}

/** Items that answer a call of the model's previous step. */
const STEP_RESULT_ITEM_TYPES = new Set([
  "function_call_result",
  "computer_call_result",
  "shell_call_output",
  "apply_patch_call_output",
  "tool_search_output",
]);

/**
 * Declare the tools an entry call (browser_open, computer_open) made available
 * as one tool-disclosure item placed after that step's results, where a
 * developer message would go. Each provider projection renders it in its own
 * standard form (see projectHistoryForProvider). Tools the history already
 * disclosed are not repeated, except once when a tool_invoke-only load follows
 * a declaration under the earlier text. The item depends only on earlier
 * items, so every later request reproduces the identical prefix.
 */
export function expandInteractionFamilyDisclosures<T>(input: T[]): T[] {
  const pending = new Map<string, PendingDisclosure>();
  const disclosed = new Set<string>();
  const disclosedInvokeOnly = new Set<string>();
  // Native search results cannot carry text, so a native search's notice (see
  // GenericSearchMarker.notice) follows that step's results as a developer message.
  const pendingNotices = new Map<string, string>();
  let ready: Record<string, unknown>[] = [];
  let readyNotices: string[] = [];
  let readyViaToolInvoke = false;
  let readyInvokeOnly = false;
  let readyAfter: object | null = null;
  let noticeAfter: object | null = null;
  let expanded = null as T[] | null;
  const flush = (index: number) => {
    if (readyAfter && ready.length > 0) {
      expanded ??= input.slice(0, index);
      expanded.push(
        cachedToolDisclosureItem(readyAfter, ready, readyViaToolInvoke, readyInvokeOnly) as T,
      );
    }
    if (noticeAfter && readyNotices.length > 0) {
      expanded ??= input.slice(0, index);
      expanded.push(cachedNoticeItem(noticeAfter, readyNotices.join("\n")) as T);
    }
    ready = [];
    readyNotices = [];
    readyViaToolInvoke = false;
    readyInvokeOnly = false;
    readyAfter = null;
    noticeAfter = null;
  };
  for (let index = 0; index < input.length; index += 1) {
    const original = input[index]!;
    const candidate: unknown = original;
    const result = isRecord(candidate) && STEP_RESULT_ITEM_TYPES.has(String(candidate.type));
    if (!result) flush(index);
    expanded?.push(original);
    if (!isRecord(candidate)) continue;
    if (candidate.type === "tool_search_call") {
      const providerData = isRecord(candidate.providerData) ? candidate.providerData : null;
      const searchMarker = providerData?.[SEARCH_MARKER_KEY];
      const id = callId(candidate);
      if (id && isRecord(searchMarker) && typeof searchMarker.notice === "string")
        pendingNotices.set(id, searchMarker.notice);
      continue;
    }
    if (candidate.type === "tool_search_output") {
      for (const name of disclosedToolNames(candidate.tools)) disclosed.add(name);
      const id = callId(candidate);
      const notice = id ? pendingNotices.get(id) : undefined;
      if (id && notice !== undefined) {
        pendingNotices.delete(id);
        readyNotices.push(notice);
        noticeAfter = candidate;
      }
      continue;
    }
    if (candidate.type === "function_call") {
      const providerData = isRecord(candidate.providerData) ? candidate.providerData : null;
      const searchMarker = providerData?.[SEARCH_MARKER_KEY];
      if (isRecord(searchMarker) && typeof searchMarker.output === "string") {
        if (searchMarker.version === 1) {
          for (const name of genericSearchOutputNames(searchMarker.output)) disclosed.add(name);
        } else if (searchMarker.version === 2 && Array.isArray(searchMarker.tools)) {
          const id = callId(candidate);
          if (id)
            pending.set(id, {
              tools: searchMarker.tools.filter(isRecord),
              viaToolInvoke: true,
              invokeOnly: searchMarker.invokeOnly === true,
            });
        }
      }
      const id = callId(candidate);
      const disclosure = familyDisclosure(candidate);
      if (id && disclosure) pending.set(id, disclosure);
      continue;
    }
    if (candidate.type !== "function_call_result") continue;
    if (candidate.name === TOOL_SEARCH_NAME && typeof candidate.output === "string") {
      for (const name of genericSearchOutputNames(candidate.output)) disclosed.add(name);
    }
    const id = callId(candidate);
    const disclosure = id ? pending.get(id) : undefined;
    if (!id || !disclosure) continue;
    pending.delete(id);
    for (const tool of disclosure.tools) {
      const name = String(tool.name);
      // A tool first declared under the earlier text, which allowed a call by
      // its own name, is declared once more by the first tool_invoke-only
      // load. A chat whose prompt and tool descriptions predate that text
      // then reads it when it loads the tool again. The earlier message stays
      // as it was sent.
      if (disclosure.invokeOnly ? disclosedInvokeOnly.has(name) : disclosed.has(name)) continue;
      disclosed.add(name);
      if (disclosure.invokeOnly) disclosedInvokeOnly.add(name);
      ready.push(tool);
      readyViaToolInvoke ||= disclosure.viaToolInvoke;
      readyInvokeOnly ||= disclosure.invokeOnly;
    }
    readyAfter = candidate;
  }
  flush(input.length);
  return expanded ?? input;
}

/**
 * The SDK reuses item identities between requests. Returning the same item for
 * the same step keeps later identity-memoized projections and their
 * append-only prefix reuse effective.
 */
const toolDisclosureItemCache = new WeakMap<
  object,
  { key: string; item: Record<string, unknown> }
>();

function cachedToolDisclosureItem(
  after: object,
  tools: Record<string, unknown>[],
  viaToolInvoke: boolean,
  invokeOnly: boolean,
): Record<string, unknown> {
  const key = `${viaToolInvoke}\u0000${invokeOnly}\u0000${tools.map((tool) => String(tool.name)).join("\u0000")}`;
  const cached = toolDisclosureItemCache.get(after);
  if (cached?.key === key) return cached.item;
  const item = toolDisclosureItem(tools, { viaToolInvoke, invokeOnly });
  toolDisclosureItemCache.set(after, { key, item });
  return item;
}

const noticeItemCache = new WeakMap<object, { key: string; item: Record<string, unknown> }>();

/** A plain developer message after a native search result, identical on every replay. */
function cachedNoticeItem(after: object, content: string): Record<string, unknown> {
  const cached = noticeItemCache.get(after);
  if (cached?.key === content) return cached.item;
  const item = { type: "message", role: "developer", content };
  noticeItemCache.set(after, { key: content, item });
  return item;
}

function prepareLazyToolRequest(request: ModelRequest, runtime: LazyToolRuntime): ModelRequest {
  const input = restoreGenericSearchResults(request.input);
  return {
    ...request,
    // Restore the exact recorded dispatcher transcript on every provider route.
    input: restoreGenericDispatchHistory(input),
    tools: request.tools.filter((tool) => !runtime.shouldHideSerializedTool(tool)),
  };
}

/** Whether a request starts its turn: nothing but instructions after the last user message. */
function startsTurn(input: ModelRequest["input"]): boolean {
  if (typeof input === "string") return true;
  const items: unknown[] = input;
  let lastUser = -1;
  items.forEach((item, index) => {
    if (isRecord(item) && item.role === "user") lastUser = index;
  });
  return (
    lastUser >= 0 &&
    items
      .slice(lastUser + 1)
      .every((item) => isRecord(item) && (item.role === "developer" || item.role === "system"))
  );
}

/** Whether the history already holds this session's opening tool load. */
function holdsOpeningToolLoad(input: ModelRequest["input"]): boolean {
  if (typeof input === "string") return false;
  const items: unknown[] = input;
  return items.some((item) => isRecord(item) && callId(item) === OPENING_TOOL_LOAD_CALL_ID);
}

class LazyToolModel implements Model {
  constructor(
    private readonly inner: Model,
    private readonly runtime: LazyToolRuntime,
  ) {}

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    this.runtime.beginModelResponse();
    this.runtime.throwIfPreparationFailedAfterEarlyDispatch();
    const opening = await this.openingToolLoad(request);
    if (opening) return opening;
    await beforeModelRequest("model_entry");
    const prepared = await applyPromptEpoch(
      prepareLazyToolRequest(request, this.runtime),
      this.inner,
    );
    rememberPreparedModelRequest(prepared);
    const settleCapture = notifyModelRequestCapture(prepared);
    let response: ModelResponse;
    try {
      response = await this.inner.getResponse(prepared);
    } finally {
      void settleCapture();
    }
    this.runtime.startPreparation();
    if (responseRequiresToolPreparation(response, this.runtime)) {
      await this.runtime.ensurePrepared();
    }
    this.runtime.noteResponseDispatch(response);
    return {
      ...response,
      output: await transformResponseOutput(response.output, this.runtime, request.signal),
    };
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    this.runtime.beginModelResponse();
    this.runtime.throwIfPreparationFailedAfterEarlyDispatch();
    const opening = await this.openingToolLoad(request);
    if (opening) {
      yield {
        type: "response_done",
        response: {
          id: "opening_tools",
          usage: { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          output: opening.output,
          providerData: opening.providerData,
        },
      } as StreamEvent;
      return;
    }
    await beforeModelRequest("model_entry");
    const prepared = await applyPromptEpoch(
      prepareLazyToolRequest(request, this.runtime),
      this.inner,
    );
    rememberPreparedModelRequest(prepared);
    const settleCapture = notifyModelRequestCapture(prepared);
    let responseStartedPreparation = false;
    const decided = new EarlySearchDecisions(this.runtime, request.signal);
    try {
      for await (const event of streamPreemptibleModelRequest(prepared, (preemptible) =>
        this.inner.getStreamedResponse(preemptible),
      )) {
        // Some transports synthesize response_started before network I/O. A
        // substantive response is the provider-neutral fallback, not that marker.
        if (!responseStartedPreparation && event.type !== "response_started") {
          responseStartedPreparation = true;
          void settleCapture();
          this.runtime.startPreparation();
        }
        decided.observe(event);
        if (event.type === "response_done") {
          if (responseRequiresToolPreparation(event.response, this.runtime)) {
            await this.runtime.ensurePrepared();
          }
          this.runtime.noteResponseDispatch(event.response);
        }
        const delivered =
          event.type === "response_done"
            ? ({
                ...event,
                response: {
                  ...event.response,
                  output: (await transformResponseOutput(
                    event.response.output as ModelResponse["output"],
                    this.runtime,
                    request.signal,
                    decided,
                  )) as typeof event.response.output,
                },
              } as StreamEvent)
            : event;
        const settlement = modelResponseSettlement(delivered);
        void settlement?.catch(() => undefined);
        yield delivered;
      }
    } finally {
      void settleCapture();
    }
  }

  getRetryAdvice(args: Parameters<NonNullable<Model["getRetryAdvice"]>>[0]) {
    return this.inner.getRetryAdvice?.({
      ...args,
      request: prepareLazyToolRequest(args.request, this.runtime),
    });
  }

  /** The local opening tool load, already through the ordinary search transform. */
  private async openingToolLoad(request: ModelRequest): Promise<ModelResponse | null> {
    if (!this.runtime.hasOpeningToolLoad()) return null;
    const opening = await this.runtime.openingToolLoad(
      prepareLazyToolRequest(request, this.runtime),
    );
    if (!opening) return null;
    return {
      ...opening,
      output: await transformResponseOutput(opening.output, this.runtime, request.signal),
    };
  }
}

function responseRequiresToolPreparation(
  response: { output: ModelResponse["output"] },
  runtime: LazyToolRuntime,
): boolean {
  return response.output.some(
    (item) =>
      isRecord(item) &&
      item.type === "function_call" &&
      typeof item.name === "string" &&
      runtime.requiresPreparationForFunctionCall(item.name),
  );
}

/** Wrap per-run model resolution without changing any provider client or SDK tool object. */
export class LazyToolModelProvider implements ModelProvider {
  constructor(
    private readonly inner: ModelProvider,
    private readonly runtime: LazyToolRuntime,
  ) {}

  async getModel(modelName?: string): Promise<Model> {
    const model = await this.inner.getModel(modelName);
    return this.runtime.wrapModel(model);
  }
}
