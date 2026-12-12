/**
 * Source links without the tracking a hosted web search adds to them.
 *
 * OpenAI's hosted web search tags the pages it returns with
 * `utm_source=openai` (or a ChatGPT value), and sometimes with `_t_q`, the
 * search query that found the page. Models then cite those URLs in their
 * answers, so a reader sees a stray search query and a provider name in every
 * source link. These helpers remove exactly those parameters for display and
 * delivery. They act only on a URL that carries the provider's `utm_source`
 * value by default, and keep every other parameter (including other `utm_*`
 * ones), the fragment and the original encoding byte for byte.
 *
 * Use them where an answer is shown or delivered, never on stored history or
 * on text sent to a model: an earlier model request must keep its bytes.
 * Session events lose the tracking where they are written
 * (`provider-answer-text`), with {@link ProviderTrackingStream} for text that
 * streams in fragments.
 */

import { splitMarkdownCode } from "./markdown-code";

/** `utm_source` values a hosted search provider writes onto source links. */
const PROVIDER_SOURCES = new Set(["openai", "chatgpt.com", "chatgpt"]);
/** The hosted search's own parameter carrying the query that found the page. */
const SEARCH_QUERY_KEYS = new Set(["_t_q"]);

/**
 * The URL without hosted-search tracking. A URL without the provider's
 * `utm_source` comes back unchanged, as does anything that is not a URL.
 */
export function withoutProviderTracking(url: string): string {
  return cleanTrackingUrl(url, false);
}

function cleanTrackingUrl(url: string, stripAllUtm: boolean): string {
  const queryAt = url.indexOf("?");
  if (queryAt < 0) return url;
  const hashAt = url.indexOf("#");
  if (hashAt >= 0 && hashAt < queryAt) return url;
  const end = hashAt < 0 ? url.length : hashAt;
  // Keep each parameter with its original separator. Markdown may spell one
  // as `&amp;`; do not re-encode the other keys/values when removing a parameter.
  const parts = url.slice(queryAt + 1, end).split(/(?=&)/u);
  const separator = stripAllUtm ? /^&(?:amp;)?/u : /^&/u;
  const parameter = (part: string) => part.replace(separator, "");
  const hasProviderSource = parts.some((part) => isProviderSource(parameter(part)));
  if (!hasProviderSource && !stripAllUtm) return url;
  const kept = parts.filter((part) => {
    const param = parameter(part);
    const key = keyOf(param);
    if (stripAllUtm && key.toLowerCase().startsWith("utm_")) return false;
    return !hasProviderSource || (!isProviderSource(param) && !SEARCH_QUERY_KEYS.has(key));
  });
  if (kept.length === parts.length) return url;
  const [first, ...rest] = kept.filter((part) => parameter(part).length > 0);
  const query = first === undefined ? "" : parameter(first) + rest.join("");
  return `${url.slice(0, queryAt)}${query ? `?${query}` : ""}${url.slice(end)}`;
}

/**
 * The text with hosted-search tracking removed from every http(s) URL in it,
 * in Markdown links, autolinks and bare URLs alike. Fenced and inline code keep
 * their contents exactly. Text with nothing to remove comes back unchanged.
 * Timelines can also opt into removing every `utm_*` key from displayed links.
 */
export function withoutProviderTrackingInText(
  text: string,
  mode: "provider" | "all-utm" = "provider",
): string {
  const stripAllUtm = mode === "all-utm";
  const needle = stripAllUtm ? "?" : "utm_source=";
  if (!text.includes(needle)) return text;
  return splitMarkdownCode(text)
    .map((segment) =>
      segment.code || !segment.text.includes(needle)
        ? segment.text
        : cleanProse(segment.text, stripAllUtm),
    )
    .join("");
}

/** A run that may be a URL; its trailing punctuation is trimmed below. */
const HTTP_URL_CANDIDATE = /https?:\/\/[^\s<>"'`[\]{}|\\^]+/giu;
const CHAT_URL_CANDIDATE = /(?:https?:\/\/|(?<![\w@.])www\.)[^\s<>"'`[\]{}|\\^]+/giu;

function cleanProse(prose: string, stripAllUtm: boolean): string {
  return prose.replace(stripAllUtm ? CHAT_URL_CANDIDATE : HTTP_URL_CANDIDATE, (candidate) => {
    const url = withoutTrailingPunctuation(candidate);
    return cleanTrackingUrl(url, stripAllUtm) + candidate.slice(url.length);
  });
}

/**
 * The URL without punctuation that ends the sentence or a Markdown link
 * around it: trailing `.,;:!?*_~` and closing parentheses that have no
 * opening one inside the URL, as GitHub's autolinks do.
 */
function withoutTrailingPunctuation(candidate: string): string {
  let url = candidate;
  for (;;) {
    const last = url.at(-1);
    if (last && ".,;:!?*_~".includes(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ")" && count(url, ")") > count(url, "(")) {
      url = url.slice(0, -1);
      continue;
    }
    return url;
  }
}

function count(text: string, character: string): number {
  let n = 0;
  for (const c of text) if (c === character) n += 1;
  return n;
}

/** A URL's start, as {@link HTTP_URL_CANDIDATE} finds it. */
const HTTP_URL_START = /https?:\/\//giu;
/** What ends a URL candidate. */
const URL_CANDIDATE_END = /[\s<>"'`[\]{}|\\^]/u;
/** A query this long that has not ended is not held back any longer. */
const MAX_HELD_QUERY_CHARS = 2048;
/** How far back released text is searched for the start of the URL a fragment continues. */
const URL_START_LOOKBACK_CHARS = 4096;

/**
 * Hosted-search tracking removed from one message's text as it streams in
 * fragments. A link can be split across fragments, so the query of a URL that
 * has not ended yet is held back until a character that ends the URL arrives;
 * everything else is released at once. Joined, the released fragments are
 * {@link withoutProviderTrackingInText} of the whole text, code kept as
 * written. Whatever is still held when the message completes is dropped,
 * because the completed text replaces it.
 */
export class ProviderTrackingStream {
  /** Everything released so far, as received. */
  #released = "";
  #held = "";

  /** The part of the text so far that can be shown now, cleaned. */
  push(fragment: string): string {
    const text = this.#held + fragment;
    const split = queryHeldFrom(this.#released, text);
    this.#held = text.slice(split);
    const region = text.slice(0, split);
    const before = this.#released;
    this.#released += region;
    // A query is released whole, so tracking to remove lies inside the region.
    if (!region.includes("utm_source=")) return region;
    // Whether a link is code depends on the text before it, so the region is
    // cleaned in place: what the whole text so far adds to what came before.
    const cleanedBefore = withoutProviderTrackingInText(before);
    const cleaned = withoutProviderTrackingInText(this.#released);
    return cleaned.startsWith(cleanedBefore) ? cleaned.slice(cleanedBefore.length) : region;
  }
}

/**
 * Where the part of the text that must wait for the next fragment starts: the
 * query of a URL that has not ended, whose start may lie in released text.
 */
function queryHeldFrom(released: string, text: string): number {
  const lookback = released.slice(-URL_START_LOOKBACK_CHARS);
  const window = lookback + text;
  let start = -1;
  for (const match of window.matchAll(HTTP_URL_START)) start = match.index;
  if (start < 0 || URL_CANDIDATE_END.test(window.slice(start))) return text.length;
  const query = window.indexOf("?", start) - lookback.length;
  if (query < 0 || text.length - query > MAX_HELD_QUERY_CHARS) return text.length;
  return query;
}

function isProviderSource(part: string): boolean {
  if (keyOf(part) !== "utm_source") return false;
  const at = part.indexOf("=");
  return (
    at >= 0 &&
    PROVIDER_SOURCES.has(
      decode(part.slice(at + 1))
        .trim()
        .toLowerCase(),
    )
  );
}

function keyOf(part: string): string {
  const at = part.indexOf("=");
  return decode(at < 0 ? part : part.slice(0, at));
}

function decode(component: string): string {
  try {
    return decodeURIComponent(component.replace(/\+/gu, " "));
  } catch {
    return component;
  }
}
