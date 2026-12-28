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
  /** What the account lacks for one of its tools, when known. */
  missingAccess?: (toolName: string) => "can_allow" | "fixed" | undefined;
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
 * The plain sentences a search result carries about tools whose account may
 * not use them yet, so the model doesn't promise what would not happen.
 */
export function missingAccessNotice(
  missing: readonly {
    label: string;
    canAllow: readonly string[];
    fixed: readonly string[];
  }[],
): string {
  return missing
    .flatMap(({ label, canAllow, fixed }) => [
      ...(canAllow.length
        ? [
            `${label} has not been given access for ${canAllow.join(", ")} yet. Calling ${canAllow.length === 1 ? "it" : "one"} asks the person to allow that access first. Until they do, say that the action waits for their permission, never that it is done or under way.`,
          ]
        : []),
      ...(fixed.length
        ? [`${label} can't be used for ${fixed.join(", ")}: its access can't be extended.`]
        : []),
    ])
    .join("\n");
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
