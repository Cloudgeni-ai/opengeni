import {
  integrationMentionMatcher,
  integrationNamesAgree,
  isDistinctiveIntegrationMention,
  registrableHostDomain,
  sharedVendorDomains,
} from "@opengeni/capabilities";
import {
  type CapabilityCatalogItem,
  capabilityCatalogItemIsTrustedForExposure,
} from "@opengeni/contracts";

export type CapabilityCatalogSearchMatch = {
  item: CapabilityCatalogItem;
  score: number;
  matchedOn: Array<"name" | "provider" | "tag" | "category" | "description" | "id">;
  /**
   * True when the item matched only through the typo-tolerant tier (an edit
   * distance hit), never through an exact, prefix, or substring hit.
   */
  approximate: boolean;
  /**
   * The query names this entry (or one whose name agrees with it), not just
   * words it shares with the entry.
   */
  named: boolean;
};

export type CapabilityCatalogSuggestion = {
  item: CapabilityCatalogItem;
  /** Name similarity to the query in [0, 1]; 1 means identical once normalized. */
  similarity: number;
};

// Typo tolerance stays deterministic and bounded: tokens shorter than four
// characters never fuzz, compared strings are capped, and only identity fields
// (name, provider domain, tags) participate in the fuzzy tier.
const FUZZY_MIN_TOKEN_LENGTH = 4;

const FUZZY_PREFIX_MIN_TOKEN_LENGTH = 5;

const FUZZY_MAX_COMPARED_LENGTH = 48;

const FUZZY_MAX_TOKENS = 8;

/** Above any sum of ordinary word hits a search sentence can collect. */
const NAMED_ENTRY_BONUS = 10_000;

const FUZZY_FIELDS = new Set<CapabilityCatalogSearchMatch["matchedOn"][number]>([
  "name",
  "provider",
  "tag",
]);

/**
 * Deterministically rank the already-merged workspace catalog for an agent.
 * The caller still owns live authorization checks (GitHub binding, OAuth row,
 * and so on); this function searches metadata only and never probes a provider
 * or exposes credential/setup prose to the model.
 *
 * Exact word, prefix, and substring hits rank first. A typo-tolerant tier
 * (bounded Damerau-Levenshtein on name, provider-domain, and tag words, plus
 * the space-stripped name against the space-stripped query) contributes a
 * smaller score so a one-letter spelling difference still finds the entry.
 */
export function searchCapabilityCatalogItems(
  items: readonly CapabilityCatalogItem[],
  query: string,
  limit = 8,
): CapabilityCatalogSearchMatch[] {
  const phrase = normalizeCapabilitySearchText(query);
  const tokens = [...new Set(phrase.split(" ").filter(Boolean))].slice(0, 24);
  if (tokens.length === 0) return [];
  const compactPhrase = phrase.replaceAll(" ", "");
  const fuzzyTokens = tokens.slice(0, FUZZY_MAX_TOKENS);
  const trusted = items.filter((item) => capabilityCatalogItemIsTrustedForExposure(item));
  const providerDomains = new Map(
    trusted.map((item) => [item, capabilityCatalogSearchProviderDomain(item)] as const),
  );
  // A vendor word names an entry only when its domain is one product's.
  const mentionsOf = integrationMentionMatcher(query, {
    sharedDomains: sharedVendorDomains(
      trusted.map((item) => ({ name: item.name, providerDomain: providerDomains.get(item) })),
    ),
  });
  // Entries the query names distinctively ("dictate this note with
  // whisperflow"); "send a message" does not name Send.
  const namedNames = trusted.flatMap((item) =>
    mentionsOf({ name: item.name, providerDomain: providerDomains.get(item) }).some((mention) =>
      isDistinctiveIntegrationMention(mention, item.name),
    )
      ? [item.name]
      : [],
  );
  const boundedLimit = Math.min(20, Math.max(1, Math.trunc(limit)));
  const weightedFields = (item: CapabilityCatalogItem) =>
    [
      ["name", item.name, 100],
      ["provider", capabilityCatalogSearchProviderDomain(item) ?? "", 80],
      ["tag", item.tags.join(" "), 50],
      ["category", item.category, 30],
      ["id", item.id, 25],
      ["description", item.description ?? "", 15],
    ] as const;

  return trusted
    .flatMap((item): CapabilityCatalogSearchMatch[] => {
      let score = 0;
      let approximate = true;
      const matchedOn = new Set<CapabilityCatalogSearchMatch["matchedOn"][number]>();
      const hit = (
        field: CapabilityCatalogSearchMatch["matchedOn"][number],
        points: number,
        fuzzy = false,
      ) => {
        score += points;
        matchedOn.add(field);
        if (!fuzzy) approximate = false;
      };
      for (const [field, raw, weight] of weightedFields(item)) {
        const value = normalizeCapabilitySearchText(raw);
        if (!value) continue;
        const words = value.split(" ");
        const fuzzyField = FUZZY_FIELDS.has(field);
        if (value.includes(phrase)) {
          hit(field, Math.round(weight * 1.5));
        } else if (fuzzyField && compactPhrase.length >= FUZZY_MIN_TOKEN_LENGTH) {
          // Compare with separators removed so "wispr flow" meets "WisprFlow"
          // and "wisprflow" meets "Wispr Flow"; a near miss is typo-tolerant.
          const compactValue = value.replaceAll(" ", "");
          const budget = fuzzyEditBudget(compactPhrase.length);
          if (compactValue.includes(compactPhrase)) {
            hit(field, weight);
          } else {
            const distance = boundedEditDistance(compactPhrase, compactValue, budget);
            if (distance.whole <= budget) {
              hit(field, Math.round(weight * 0.5), true);
            } else if (
              compactPhrase.length >= FUZZY_PREFIX_MIN_TOKEN_LENGTH &&
              distance.prefix <= budget
            ) {
              hit(field, Math.round(weight * 0.3), true);
            }
          }
        }
        for (const token of tokens) {
          if (words.includes(token)) {
            hit(field, weight);
          } else if (words.some((word) => word.startsWith(token) || token.startsWith(word))) {
            hit(field, Math.round(weight * 0.7));
          } else if (value.includes(token)) {
            hit(field, Math.round(weight * 0.4));
          } else if (fuzzyField && fuzzyTokens.includes(token)) {
            const fuzzy = fuzzyWordMatch(token, words);
            if (fuzzy === "word") hit(field, Math.round(weight * 0.3), true);
            else if (fuzzy === "prefix") hit(field, Math.round(weight * 0.2), true);
          }
        }
      }
      // An entry the query names (its name, a near spelling of it or its
      // vendor's domain word) ranks above entries that only share ordinary
      // words with a sentence. So do entries whose names agree with a named
      // one ("GitHub App" when "GitHub" is named), keeping their usual order.
      const named = namedNames.some((name) => integrationNamesAgree(name, item.name));
      if (named) {
        if (score === 0) matchedOn.add("name");
        score += NAMED_ENTRY_BONUS;
      }
      if (score === 0) return [];
      if (item.enabled) score += 12;
      if (item.tier === "verified") score += 8;
      if (item.source === "built_in") score += 6;
      return [{ item, score, matchedOn: [...matchedOn], approximate, named }];
    })
    .sort(
      (left, right) =>
        right.score - left.score ||
        Number(right.item.enabled) - Number(left.item.enabled) ||
        left.item.name.localeCompare(right.item.name) ||
        left.item.id.localeCompare(right.item.id),
    )
    .slice(0, boundedLimit);
}

/**
 * The order to present catalog matches in once their setup in this chat is
 * known, as indexes into `matches`. Matches the query names come first, in
 * ranked order: asking for a service by name still finds it first. After
 * them, a match the person can already use (ready) comes before a match of
 * the same specific kind they would still have to connect, so a request for a
 * kind of service ("read my email") reaches the connected service before a
 * Connect card for an unconnected alternative. Generic categories
 * ("integrations", "custom") name no kind and are never grouped. Everything
 * else keeps the ranked order.
 */
export function connectedFirstCatalogMatchOrder(
  matches: readonly Pick<CapabilityCatalogSearchMatch, "item" | "named">[],
  ready: readonly boolean[],
): number[] {
  const kindOf = (index: number) => {
    const category = matches[index]!.item.category;
    return category && !GENERIC_MATCH_CATEGORIES.has(category) ? category : undefined;
  };
  const order: number[] = [];
  const placed = new Set<number>();
  const place = (index: number) => {
    if (placed.has(index)) return;
    placed.add(index);
    order.push(index);
  };
  for (const [index, match] of matches.entries()) if (match.named) place(index);
  for (const index of matches.keys()) {
    const kind = kindOf(index);
    if (!ready[index] && kind && !placed.has(index)) {
      for (const other of matches.keys()) {
        if (other > index && ready[other] && kindOf(other) === kind) place(other);
      }
    }
    place(index);
  }
  return order;
}

/** Catalog categories that name no particular need (see connectedAccountKind). */
const GENERIC_MATCH_CATEGORIES: ReadonlySet<string> = new Set(["integrations", "custom"]);

/**
 * Closest catalog names for a query that matched nothing. A miss must never
 * read as "this integration does not exist" while the workspace has entries,
 * so callers surface these as explicitly labelled suggestions. An empty
 * (all-punctuation) query returns the first entries by name for browsing.
 */
export function suggestCapabilityCatalogItems(
  items: readonly CapabilityCatalogItem[],
  query: string,
  limit = 5,
): CapabilityCatalogSuggestion[] {
  const boundedLimit = Math.min(20, Math.max(1, Math.trunc(limit)));
  const compactPhrase = normalizeCapabilitySearchText(query)
    .replaceAll(" ", "")
    .slice(0, FUZZY_MAX_COMPARED_LENGTH);
  return items
    .filter((item) => capabilityCatalogItemIsTrustedForExposure(item))
    .map((item): CapabilityCatalogSuggestion => {
      if (!compactPhrase) return { item, similarity: 0 };
      let best = 0;
      for (const raw of [item.name, capabilityCatalogSearchProviderDomain(item) ?? ""]) {
        const candidate = normalizeCapabilitySearchText(raw)
          .replaceAll(" ", "")
          .slice(0, FUZZY_MAX_COMPARED_LENGTH);
        if (!candidate) continue;
        const distance = boundedEditDistance(compactPhrase, candidate, FUZZY_MAX_COMPARED_LENGTH);
        best = Math.max(
          best,
          1 - distance.whole / Math.max(compactPhrase.length, candidate.length),
          // A query that resembles the start of a longer name ("wspr" for
          // "Whisprflow") is as informative as a whole-name resemblance.
          1 - distance.prefix / compactPhrase.length,
        );
      }
      return { item, similarity: Math.round(Math.max(0, best) * 100) / 100 };
    })
    .sort(
      (left, right) =>
        right.similarity - left.similarity ||
        Number(right.item.enabled) - Number(left.item.enabled) ||
        left.item.name.localeCompare(right.item.name) ||
        left.item.id.localeCompare(right.item.id),
    )
    .slice(0, boundedLimit);
}

/**
 * The vendor domain search may match. A stored providerDomain wins. Workspace
 * and operator entries (manual, configured, built-in) without one fall back to
 * the registrable domain of their endpoint (api.wisprflow.ai -> wisprflow.ai).
 * Registry rows do not: their endpoints may sit on a third-party host. This is
 * a search-only projection and never changes the stored item or any
 * connection/authority matching.
 */
export function capabilityCatalogSearchProviderDomain(item: CapabilityCatalogItem): string | null {
  const stored = item.providerDomain?.trim();
  if (stored) return stored;
  if (item.source === "registry" || item.source === "public_registry") return null;
  for (const candidate of [item.endpointUrl, item.mcpUrl, item.homepageUrl]) {
    if (!candidate) continue;
    const domain = registrableDomain(candidate);
    if (domain) return domain;
  }
  return null;
}

function registrableDomain(url: string): string | null {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return null;
  }
  return registrableHostDomain(hostname);
}

function fuzzyEditBudget(length: number): number {
  if (length < FUZZY_MIN_TOKEN_LENGTH) return 0;
  return length >= 8 ? 2 : 1;
}

function fuzzyWordMatch(token: string, words: readonly string[]): "word" | "prefix" | null {
  const budget = fuzzyEditBudget(token.length);
  if (budget === 0 || token.length > FUZZY_MAX_COMPARED_LENGTH) return null;
  let prefixHit = false;
  for (const word of words) {
    const lengthGap = Math.abs(word.length - token.length);
    const prefixCandidate =
      token.length >= FUZZY_PREFIX_MIN_TOKEN_LENGTH && word.length > token.length;
    if (lengthGap > budget && !prefixCandidate) continue;
    const distance = boundedEditDistance(token, word, budget);
    if (lengthGap <= budget && distance.whole <= budget) return "word";
    if (prefixCandidate && distance.prefix <= budget) prefixHit = true;
  }
  return prefixHit ? "prefix" : null;
}

/**
 * Optimal-string-alignment (restricted Damerau-Levenshtein) distance from
 * `source` to all of `target` (`whole`) and to its closest prefix (`prefix`).
 * Both inputs are capped at FUZZY_MAX_COMPARED_LENGTH, and the computation
 * stops early once every cell of a row exceeds `budget`, returning budget + 1.
 */
function boundedEditDistance(
  source: string,
  target: string,
  budget: number,
): { whole: number; prefix: number } {
  const a = source.slice(0, FUZZY_MAX_COMPARED_LENGTH);
  const b = target.slice(0, FUZZY_MAX_COMPARED_LENGTH);
  const over = budget + 1;
  const width = b.length + 1;
  let previousPrevious = new Array<number>(width).fill(0);
  let previous = Array.from({ length: width }, (_, index) => index);
  let current = new Array<number>(width).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    let rowMinimum = current[0];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, previousPrevious[j - 2]! + 1);
      }
      current[j] = value;
      if (value < rowMinimum) rowMinimum = value;
    }
    if (rowMinimum > budget) return { whole: over, prefix: over };
    [previousPrevious, previous, current] = [previous, current, previousPrevious];
  }
  let prefix = previous[0]!;
  for (let j = 1; j <= b.length; j += 1) prefix = Math.min(prefix, previous[j]!);
  return { whole: Math.min(previous[b.length]!, over), prefix: Math.min(prefix, over) };
}

function normalizeCapabilitySearchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}
