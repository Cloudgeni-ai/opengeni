import { hasSearchTerms } from "../tool-discovery-ranking";

/**
 * The most tools a search loads for one request without a decision model. One
 * search then usually brings what a task needs next, instead of one model
 * round trip per tool.
 */
export const STRONGEST_PER_REQUEST = 3;

/** A search's independent requests: semicolon- or line-separated clauses with search words. */
export function searchClauses(query: string): string[] {
  const clauses = query.split(/[;\n]+/).filter((part) => hasSearchTerms(part));
  return clauses.length ? clauses : [query];
}

/**
 * What candidates are gathered for: each request's sentences, since an agent
 * often writes several asks as prose in one request. Loading still follows
 * the requests themselves.
 */
export function searchUnits(query: string): { clause: number; text: string }[] {
  return searchClauses(query).flatMap((clause, index) => {
    const sentences = clause.split(/(?<=[.!?])\s+/).filter((part) => hasSearchTerms(part));
    return (sentences.length > 1 ? sentences : [clause]).map((text) => ({ clause: index, text }));
  });
}

/** Round-robin over the requests' rankings, so every request is represented near the top. */
export function interleave(rankings: readonly (readonly string[])[]): string[] {
  const out = new Set<string>();
  const depth = Math.max(0, ...rankings.map((ranking) => ranking.length));
  for (let rank = 0; rank < depth; rank++)
    for (const ranking of rankings) if (ranking[rank] !== undefined) out.add(ranking[rank]!);
  return [...out];
}

/** A tool's name after its server prefix, lowercased: `projects_search` for `records__projects_search`. */
export const shortToolName = (name: string) => {
  const separator = name.indexOf("__");
  return (separator >= 0 ? name.slice(separator + 2) : name).toLowerCase();
};

/**
 * The words of a tool name, for ranking tools near it: separators become
 * spaces and digests drop out (`mcp_<digest>__orders_swap_item` is
 * "orders swap item").
 */
export function toolNameWords(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word && word !== "mcp" && !/^[0-9a-f]{6,}$/i.test(word))
    .join(" ");
}
