import type { ConnectedToolAccount } from "./connected-accounts";

const ADDRESS = /[^\s@<>()"',;:]+@[^\s@<>()"',;:]+/gu;
const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.filter((word) => word.length > 1) ?? [];

/** An account's label in parts: whole addresses, and the words that can tell it from the others. */
function identity(account: ConnectedToolAccount): { addresses: string[]; words: string[] } {
  const label = account.label.toLowerCase();
  const addresses = (label.match(ADDRESS) ?? []).map((address) => address.replace(/\.+$/, ""));
  // An address's last label (".com", ".no") says nothing about whose it is.
  const text = label.replace(ADDRESS, (address) => address.replace(/\.[^.@]*\.*$/, " "));
  // "gmail" asks for Gmail, not for the account whose address ends in gmail.com.
  const connector = new Set(wordsOf(account.connector));
  return { addresses, words: wordsOf(text).filter((word) => !connector.has(word)) };
}

/**
 * Among several accounts of one connector, those a search names: the accounts
 * whose address it writes, else those most of its words belong to ("jane" or
 * "acme" for jane@acme.example). A word every account shares tells none apart,
 * and another address in the search (a recipient) names no account. Empty when
 * the search does not tell the accounts apart.
 */
function namedAccounts(query: string, accounts: readonly ConnectedToolAccount[]): Set<string> {
  const text = query.toLowerCase();
  const written = new Set((text.match(ADDRESS) ?? []).map((a) => a.replace(/\.+$/, "")));
  const known = accounts.map((account) => ({ source: account.source, ...identity(account) }));
  const byAddress = known.filter(({ addresses }) => addresses.some((a) => written.has(a)));
  if (byAddress.length) return new Set(byAddress.map(({ source }) => source));
  const asked = new Set(wordsOf(text.replace(ADDRESS, " ")));
  const scores = known.map(({ source, words }) => ({
    source,
    score: new Set(
      words.filter(
        (word) => asked.has(word) && !known.every((other) => other.words.includes(word)),
      ),
    ).size,
  }));
  const best = Math.max(0, ...scores.map(({ score }) => score));
  return new Set(best ? scores.flatMap((s) => (s.score === best ? [s.source] : [])) : []);
}

/** A ranking with each tool behind the same tool of the accounts the search names. */
export function namedFirst(
  ranking: readonly string[],
  ofNamedAccounts: (toolName: string) => readonly string[],
): string[] {
  return [...new Set(ranking.flatMap((name) => [...ofNamedAccounts(name), name]))];
}

/**
 * Ranking reads a tool's own words, so the same tool of two accounts of one
 * connector always ties, whichever account the search names. Returns, for a
 * tool, the same tool of the accounts the search names, or nothing when the
 * search names none (or already names this tool's account alone).
 */
export function namedAccountCopies(
  query: string,
  accounts: ReadonlyMap<string, ConnectedToolAccount>,
  toolNames: readonly string[],
  publishedName: (toolName: string) => string,
): (toolName: string) => readonly string[] {
  const connectors = new Map<string, Map<string, ConnectedToolAccount>>();
  for (const account of accounts.values()) {
    const sources = connectors.get(account.connector) ?? new Map<string, ConnectedToolAccount>();
    sources.set(account.source, account);
    connectors.set(account.connector, sources);
  }
  const named = new Set<string>();
  for (const sources of connectors.values())
    if (sources.size > 1)
      for (const source of namedAccounts(query, [...sources.values()])) named.add(source);
  if (!named.size) return () => [];
  const key = (connector: string, toolName: string) =>
    JSON.stringify([connector, publishedName(toolName)]);
  const copies = new Map<string, string[]>();
  for (const toolName of toolNames) {
    const account = accounts.get(toolName);
    if (!account || !named.has(account.source)) continue;
    const id = key(account.connector, toolName);
    copies.set(id, [...(copies.get(id) ?? []), toolName]);
  }
  return (toolName) => {
    const account = accounts.get(toolName);
    return (account && copies.get(key(account.connector, toolName))) ?? [];
  };
}
