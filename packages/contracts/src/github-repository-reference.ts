/**
 * A GitHub repository someone names: `owner/name`, or a github.com link to the
 * repository or to something in it (a pull request, an issue, a branch, a
 * file). One parser for every place that turns such a name into a repository,
 * so a message, the attach tool and its approval card agree on what it names.
 */
export type GitHubRepositoryReference = {
  owner: string;
  name: string;
  /** `owner/name` in lower case: GitHub names ignore case. */
  key: string;
  /**
   * What follows `/tree/` in a branch link (`https://github.com/o/r/tree/x`),
   * decoded; null otherwise. A branch name may hold `/`, so with one this may
   * also carry a folder path after the branch.
   */
  tree: string | null;
};

// GitHub logins: letters, digits and single hyphens, at most 39 characters.
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/u;
const NAME = /^[A-Za-z0-9_.-]{1,100}$/u;
// First path segments of github.com pages that are not an owner.
const RESERVED_OWNERS = new Set([
  "about",
  "apps",
  "collections",
  "enterprise",
  "enterprises",
  "explore",
  "features",
  "issues",
  "login",
  "marketplace",
  "new",
  "notifications",
  "orgs",
  "organizations",
  "pricing",
  "pulls",
  "search",
  "settings",
  "site",
  "sponsors",
  "topics",
  "users",
]);

function reference(owner: string, rawName: string, tree: string | null) {
  const name = rawName.replace(/\.git$/iu, "");
  if (!OWNER.test(owner) || !NAME.test(name) || name === "." || name === "..") return null;
  if (RESERVED_OWNERS.has(owner.toLowerCase())) return null;
  return { owner, name, key: `${owner}/${name}`.toLowerCase(), tree };
}

function decoded(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * The repository `value` names, or null: `owner/name` (optionally `.git`), or
 * an http(s) github.com link whose path starts with the repository. Anything
 * after the repository (`/pull/3`, `/tree/main`, `?tab=readme`) still names
 * it.
 */
export function parseGitHubRepositoryReference(value: string): GitHubRepositoryReference | null {
  const trimmed = value.trim();
  const link = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^?#\s]*)/iu.exec(trimmed);
  if (link) {
    if (link.index !== 0) return null;
    const rest = trimmed.slice(link[0].length);
    if (rest !== "" && !/^[?#]/u.test(rest)) return null;
    const segments = link[1]!.split("/");
    const [owner, name, kind, ...after] = segments;
    if (!owner || !name) return null;
    const treePath = kind === "tree" ? after.filter(Boolean) : [];
    const tree = treePath.length ? decoded(treePath.join("/")) : null;
    return reference(owner, name, tree);
  }
  const bare = /^([^/\s]+)\/([^/\s]+?)\/?$/u.exec(trimmed);
  return bare ? reference(bare[1]!, bare[2]!, null) : null;
}

const LINK_IN_TEXT = /(?:https?:\/\/)?(?:www\.)?github\.com\/[^\s<>()[\]{}"'`|]+/giu;
const BARE_IN_TEXT =
  /(?<![\w.@/:-])([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100})(?![\w/-]|\.[\w])/gu;

/**
 * The repositories a person names in `text`, in the order they first appear,
 * at most `limit`: github.com links, and bare `owner/name` words (not part of
 * a path, an address or a link). Names are only candidates: the caller
 * attaches one only where an installation or the person's own selection
 * covers it, so `and/or` or `src/app` attach nothing.
 */
export function githubRepositoryReferencesInText(
  text: string,
  limit = 5,
): GitHubRepositoryReference[] {
  const found = new Map<string, { at: number; reference: GitHubRepositoryReference }>();
  const add = (at: number, candidate: GitHubRepositoryReference | null) => {
    if (!candidate) return;
    const existing = found.get(candidate.key);
    // A branch link wins over a plain mention of the same repository.
    if (!existing) found.set(candidate.key, { at, reference: candidate });
    else if (!existing.reference.tree && candidate.tree) existing.reference = candidate;
  };
  const links: Array<[number, number]> = [];
  for (const match of text.matchAll(LINK_IN_TEXT)) {
    const at = match.index ?? 0;
    links.push([at, at + match[0].length]);
    // Trailing sentence punctuation is not part of the link.
    add(at, parseGitHubRepositoryReference(match[0].replace(/[.,;:!?]+$/u, "")));
  }
  for (const match of text.matchAll(BARE_IN_TEXT)) {
    const at = match.index ?? 0;
    if (links.some(([start, end]) => at >= start && at < end)) continue;
    add(at, parseGitHubRepositoryReference(match[1]!.replace(/[.,;:!?]+$/u, "")));
  }
  return [...found.values()]
    .sort((left, right) => left.at - right.at)
    .slice(0, limit)
    .map((entry) => entry.reference);
}
