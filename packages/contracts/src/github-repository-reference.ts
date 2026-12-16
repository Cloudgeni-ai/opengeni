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

// GitHub logins: letters, digits and single hyphens, at most 39 characters,
// plus `_` for enterprise managed users (`name_shortcode`).
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9_]|-(?=[A-Za-z0-9_])){0,38}$/u;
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
    // A branch link whose branch can't be read names nothing, not the repository.
    if (treePath.length && tree === null) return null;
    return reference(owner, name, tree);
  }
  const bare = /^([^/\s]+)\/([^/\s]+?)\/?$/u.exec(trimmed);
  return bare ? reference(bare[1]!, bare[2]!, null) : null;
}

// A github.com link without a scheme, not part of another host
// (`notgithub.com`, `gist.github.com`), path or word.
const LINK_IN_TEXT = /(?<![\w.@/-])(?:https?:\/\/)?(?:www\.)?github\.com\/[^\s<>()[\]{}"'`|]+/giu;
// Where a link with a scheme starts. In prose it runs to the next whitespace
// (URL_IN_PROSE). A link to github.com (with any port or user) names its
// repository; one to another host names nothing, even where its path or
// query holds `github.com/owner/name`.
const URL_IN_TEXT = /(?<![\w.+-])[A-Za-z][A-Za-z0-9+.-]*:\/\//gu;
// A link in prose, from its start: two links joined by a comma or semicolon
// are two links.
const URL_IN_PROSE = /(?:(?![,;][A-Za-z][A-Za-z0-9+.-]*:\/\/)\S)+/uy;
// Where a link in prose ends: brackets, quotes and the like.
const LINK_END = /[<>()[\]{}"'`|]/u;
// A link opened by one of these ends where it closes: a Markdown destination
// `[text](link)`, `<link>`, or a quoted link.
const LINK_CLOSERS: Readonly<Record<string, string>> = {
  "(": ")",
  "<": ">",
  "[": "]",
  '"': '"',
  "'": "'",
  "`": "`",
};
// A fully qualified host may end in a dot (`github.com.`).
const GITHUB_HOST = /^(?:www\.)?github\.com\.?$/iu;

/**
 * `value` without trailing sentence punctuation, which is not part of a link
 * or name in prose. A closed link (`closed`) loses only `.` and `:`, which no
 * branch ends with, and keeps the rest (a branch may end in `!`).
 */
function withoutTrailingPunctuation(value: string, closed = false): string {
  const trailing = closed ? ".:" : ".,;:!?";
  let end = value.length;
  while (end > 0 && trailing.includes(value[end - 1]!)) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * `text` cut to at most MAX_SCANNED_TEXT characters, at whitespace, so no link
 * or name is read half.
 */
function scannedText(text: string): string {
  if (text.length <= MAX_SCANNED_TEXT) return text;
  let end = MAX_SCANNED_TEXT;
  while (end > 0 && !/\s/u.test(text[end]!)) end -= 1;
  return text.slice(0, end);
}

/** The github.com link `link` is, as `github.com/<path>`, or null for any other host. */
function githubLinkPath(link: string): string | null {
  try {
    const url = new URL(link);
    return GITHUB_HOST.test(url.hostname) ? `github.com${url.pathname}${url.search}` : null;
  } catch {
    return null;
  }
}
// A Git SSH remote, as `git remote -v` prints it: git@github.com:owner/name.git.
const SSH_IN_TEXT =
  /(?<![\w.-])(?:ssh:\/\/)?git@github\.com[:/]([A-Za-z0-9][A-Za-z0-9_-]{0,38}\/[A-Za-z0-9_.-]{1,100})/giu;
// Bare owners take the strict login pattern (no `_`): in free text a name
// like `my_dir/file` is far likelier a path than an enterprise login.
const BARE_IN_TEXT =
  /(?<![\w.@/:-])([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100})\/?(?![\w/-]|\.[\w])/gu;
// Code and quotes: fenced blocks (closed or running to the end), inline code
// and `>` quoted lines. A bare name there is something pasted or quoted, not
// a request; a full link there still counts.
const CODE_OR_QUOTE = /```[\s\S]*?(?:```|(?![\s\S]))|`[^`\n]+`|^[ \t]*>[^\n]*/gmu;
// Only the start of a long text is read: a person names repositories early,
// and at most a few are used.
const MAX_SCANNED_TEXT = 65_536;
// A link opened by a bracket or quote that doesn't close within this many
// characters, in a longer whitespace-free run, names nothing. A link without
// a scheme is looked for its closer this far at most.
const MAX_CLOSED_LINK = 2_048;

/** Whether the UTF-16 unit `code` is whitespace as `\s` reads it. */
function isWhitespace(code: number): boolean {
  if (code > 32 && code < 160) return false;
  return (
    code === 32 ||
    (code >= 9 && code <= 13) ||
    code === 160 ||
    code === 5760 ||
    (code >= 8192 && code <= 8202) ||
    code === 8232 ||
    code === 8233 ||
    code === 8239 ||
    code === 8287 ||
    code === 12288 ||
    code === 65279
  );
}

/**
 * Where the link at `from` ends when its opener closes with `closer`, looking
 * before `to` and before whitespace. When it doesn't close there, `-1 - end`,
 * where `end` is where the search stopped. Nested pairs of `(` count.
 */
function closingIndex(text: string, from: number, to: number, closer: string): number {
  let depth = 0;
  for (let index = from; index < to; index += 1) {
    if (isWhitespace(text.charCodeAt(index))) return -1 - index;
    const char = text[index];
    if (closer !== ")") {
      if (char === closer) return index;
    } else if (char === "(") depth += 1;
    else if (char === ")") {
      if (depth === 0) return index;
      depth -= 1;
    }
  }
  return -1 - to;
}

/**
 * The repositories a person names in `text`, in the order they first appear,
 * at most `limit`: github.com links, Git SSH remotes, and bare `owner/name`
 * words (not part of a path, an address or a link, nor in code or a quote).
 * Names are only candidates: the caller
 * attaches one only where an installation or the person's own selection
 * covers it, so `and/or` or `src/app` attach nothing.
 */
export function githubRepositoryReferencesInText(
  fullText: string,
  limit = 5,
): GitHubRepositoryReference[] {
  const text = scannedText(fullText);
  const found = new Map<string, { at: number; reference: GitHubRepositoryReference }>();
  const add = (at: number, candidate: GitHubRepositoryReference | null) => {
    if (!candidate) return;
    const existing = found.get(candidate.key);
    // A branch link wins over a plain mention of the same repository.
    if (!existing) found.set(candidate.key, { at, reference: candidate });
    else if (!existing.reference.tree && candidate.tree) existing.reference = candidate;
  };
  // Positions inside a link already read (github.com or, where nothing names a
  // repository, another host's), and inside code or a quote.
  const taken = new Uint8Array(text.length);
  const quoted = new Uint8Array(text.length);
  const mark = (spans: Uint8Array, start: number, end: number) =>
    spans.fill(1, start, Math.min(end, text.length));
  const urls = new RegExp(URL_IN_TEXT.source, URL_IN_TEXT.flags);
  const prose = new RegExp(URL_IN_PROSE.source, URL_IN_PROSE.flags);
  const runEnd = /\S*/uy;
  let runStart = -1;
  let runStop = -1;
  for (let match = urls.exec(text); match; match = urls.exec(text)) {
    const at = match.index;
    const closer = LINK_CLOSERS[text[at - 1] ?? ""];
    let closed = -1;
    if (closer !== undefined) {
      // A link its opener closes (a Markdown destination, `<link>`, a quoted
      // link) is everything up to that closer, commas and brackets included.
      // Each whitespace-free run is measured once.
      if (at < runStart || at >= runStop) {
        runEnd.lastIndex = at;
        runEnd.exec(text);
        runStart = at;
        runStop = runEnd.lastIndex;
      }
      // Scanning resumes after the closer (or the run), so the search stays linear.
      const index = closingIndex(text, at, runStop, closer);
      if (index < 0 && runStop - at > MAX_CLOSED_LINK) {
        // A long run its opener never closes: nothing in it names a repository.
        mark(taken, at, runStop);
        urls.lastIndex = runStop;
        continue;
      }
      closed = index < 0 ? -1 : index - at;
    }
    // The whole link: up to where its opener closes, or as read in prose.
    let whole: string;
    if (closed >= 0) whole = text.slice(at, at + closed);
    else {
      prose.lastIndex = at;
      whole = prose.exec(text)?.[0] ?? match[0];
    }
    // In prose, a bracket or quote ends the link; a closed link keeps them.
    const end = closed < 0 ? whole.search(LINK_END) : -1;
    const link =
      closed >= 0
        ? withoutTrailingPunctuation(whole, true)
        : withoutTrailingPunctuation(end < 0 ? whole : whole.slice(0, end));
    // Scanning goes on after the link: right at the closer, so a link just
    // after it is found.
    urls.lastIndex = at + Math.max(whole.length, 1);
    const path = githubLinkPath(link);
    if (path === null) {
      mark(taken, at, at + whole.length);
      continue;
    }
    mark(taken, at, at + link.length);
    add(at, parseGitHubRepositoryReference(path));
  }
  const schemeLess = new RegExp(LINK_IN_TEXT.source, LINK_IN_TEXT.flags);
  // Per opener, where its last failed closer search stopped: a later link
  // before there reads as unclosed, so no span is searched twice.
  const unclosedUntil = new Map<string, number>();
  for (let match = schemeLess.exec(text); match; match = schemeLess.exec(text)) {
    const at = match.index;
    if (taken[at]) continue;
    // A link its opener closes (`"github.com/o/r/tree/feature(x)!"`) is read
    // whole up to the closer, as a link with a scheme is.
    const closer = LINK_CLOSERS[text[at - 1] ?? ""];
    let index = -1;
    if (closer !== undefined && at >= (unclosedUntil.get(closer) ?? -1)) {
      index = closingIndex(text, at, Math.min(text.length, at + MAX_CLOSED_LINK), closer);
      if (index < 0) {
        unclosedUntil.set(closer, -1 - index);
        index = -1;
      }
    }
    const link = index < 0 ? match[0] : text.slice(at, index);
    mark(taken, at, at + link.length);
    // Scanning goes on after the closer.
    if (index >= 0) schemeLess.lastIndex = index;
    add(at, parseGitHubRepositoryReference(withoutTrailingPunctuation(link, index >= 0)));
  }
  for (const match of text.matchAll(SSH_IN_TEXT)) {
    const at = match.index ?? 0;
    if (taken[at]) continue;
    mark(taken, at, at + match[0].length);
    add(at, parseGitHubRepositoryReference(withoutTrailingPunctuation(match[1]!)));
  }
  for (const match of text.matchAll(CODE_OR_QUOTE)) {
    const at = match.index ?? 0;
    mark(quoted, at, at + match[0].length);
  }
  for (const match of text.matchAll(BARE_IN_TEXT)) {
    const at = match.index ?? 0;
    if (taken[at] || quoted[at]) continue;
    add(at, parseGitHubRepositoryReference(withoutTrailingPunctuation(match[1]!)));
  }
  return [...found.values()]
    .sort((left, right) => left.at - right.at)
    .slice(0, limit)
    .map((entry) => entry.reference);
}
