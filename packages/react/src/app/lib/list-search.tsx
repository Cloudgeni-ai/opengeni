/* ----------------------------------------------------------------------------
   A list's search, filters and tab live in its address, so opening something
   from the results and coming back finds the list as it was:

   - Typing replaces the address (no history entry per key), so the browser's
     Back from an opened item lands on the searched list.
   - Each list remembers, for this tab, the search it last showed. An in-app
     back link (Enable's "← Apps", a person's "← People") calls
     `returnToList(key)` before it navigates, and the list restores that
     search when it shows again; or it links straight to `listReturnSearch`.
   - The list's scroll position comes back with the same search.

   Opening the list fresh (the sidebar, a link) shows it unfiltered.
   -------------------------------------------------------------------------- */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { useLocation, useNavigate, type NavigationSearch } from "./navigation";

export type ListSearchValues<Name extends string> = Readonly<Record<Name, string>>;

type Remembered = { values: Record<string, string>; scroll: Map<string, number> };

// Presentation state only, per tab, newest last. Keys name the workspace, so
// one workspace's search never shows in another's list; another person
// signing in forgets them all (app-state).
const remembered = new Map<string, Remembered>();
// Lists an in-app back link is returning to, with when it asked. A return
// that never lands (the page didn't open) lapses, so a later fresh open of
// that list stays unfiltered.
const returning = new Map<string, number>();
const RETURN_WINDOW_MS = 5_000;
const MAX_LISTS = 40;
const MAX_SCROLL_POSITIONS = 10;
/** The longest value a list reads from its address. */
const MAX_VALUE_LENGTH = 500;

function entry(key: string): Remembered {
  let found = remembered.get(key);
  if (found) {
    remembered.delete(key);
  } else {
    found = { values: {}, scroll: new Map() };
  }
  remembered.set(key, found);
  if (remembered.size > MAX_LISTS) remembered.delete(remembered.keys().next().value!);
  return found;
}

/** A list's key: what it lists, in which workspace or organization. */
export function listSearchKey(list: string, scope: string): string {
  return `${list}:${scope}`;
}

/** The search a list last showed in this tab, only its non-empty values. */
export function listReturnSearch(key: string): Record<string, string> {
  return { ...remembered.get(key)?.values };
}

/** Call before an in-app back link navigates: the list shows its last search again. */
export function returnToList(key: string): void {
  if (Object.keys(listReturnSearch(key)).length > 0) returning.set(key, Date.now());
}

/** Takes a pending return to this list, if it was asked for just now. */
function takeReturn(key: string, consume: boolean): boolean {
  const at = returning.get(key);
  if (at === undefined) return false;
  if (Date.now() - at > RETURN_WINDOW_MS) {
    returning.delete(key);
    return false;
  }
  if (consume) returning.delete(key);
  return true;
}

/** Forget every remembered list (tests, sign-out). */
export function forgetListSearches(): void {
  remembered.clear();
  returning.clear();
}

/**
 * Forgets every remembered list when another person signs in to this tab.
 * Access rechecks and sign-outs for the same person keep them.
 */
export function useForgetListSearchesOnSubjectChange(subject: string | null): void {
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (subject === null) return;
    if (last.current !== null && last.current !== subject) forgetListSearches();
    last.current = subject;
  }, [subject]);
}

function readValues<Name extends string>(
  search: NavigationSearch,
  names: readonly Name[],
): Record<Name, string> {
  const values = {} as Record<Name, string>;
  for (const name of names) {
    const raw = search[name];
    values[name] = (
      typeof raw === "string"
        ? raw
        : typeof raw === "number" || typeof raw === "boolean"
          ? String(raw)
          : ""
    ).slice(0, MAX_VALUE_LENGTH);
  }
  return values;
}

function compact(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ""));
}

/** Records one hook's values for its list, keeping values other hooks of the same list set. */
function rememberValues(key: string, names: readonly string[], values: Record<string, string>) {
  const saved = entry(key);
  const kept = Object.fromEntries(
    Object.entries(saved.values).filter(([name]) => !names.includes(name)),
  );
  saved.values = { ...kept, ...compact(values) };
}

/** A list's remembered values for these names, the rest empty. */
function savedValues<Name extends string>(
  key: string,
  names: readonly Name[],
): Record<Name, string> | null {
  const saved = remembered.get(key)?.values;
  return saved ? readValues(saved, names) : null;
}

function signature(values: Record<string, string>): string {
  return JSON.stringify(Object.entries(compact(values)).sort(([a], [b]) => a.localeCompare(b)));
}

/** `/a/list/` and `/a/list` are the same page. */
function samePage(a: string, b: string): boolean {
  const trim = (path: string) => path.replace(/\/+$/u, "") || "/";
  return trim(a) === trim(b);
}

/**
 * The list's search values from the address (`?q=…&kind=…`), `""` when unset,
 * and a setter that replaces the address. The input shows what you type at
 * once; the address follows.
 *
 * `active: false` while the page shows something else in place of the list
 * (an entry opened in the same route): the values are kept as they were and
 * the address is left alone, so the list comes back with them.
 */
export function useListSearch<Name extends string>(
  key: string,
  names: readonly Name[],
  options: { active?: boolean | undefined } = {},
): {
  values: ListSearchValues<Name>;
  set: (updates: Partial<Record<Name, string>>) => void;
} {
  const navigate = useNavigate();
  const location = useLocation();
  // The list's own page. While the router moves to another page, this one
  // still renders once with the new address: that isn't a change to the list.
  const listPath = useRef({ key, pathname: location.pathname });
  if (listPath.current.key !== key) listPath.current = { key, pathname: location.pathname };
  const here = samePage(location.pathname, listPath.current.pathname);
  const active = (options.active ?? true) && here;
  const fromUrl = readValues(here ? location.search : {}, names);
  const urlSignature = signature(fromUrl);
  const [values, setValues] = useState<Record<Name, string>>(() => {
    const saved = savedValues(key, names);
    return urlSignature === "[]" && saved && takeReturn(key, false) ? saved : fromUrl;
  });
  const valuesRef = useRef(values);
  valuesRef.current = values;
  // The address each of our own writes will produce, oldest first, so a
  // write landing late never undoes newer typing.
  const pending = useRef<string[]>([]);
  const seen = useRef<string | null>(null);
  const latestSearch = useRef(location.search);
  latestSearch.current = location.search;
  const namesRef = useRef(names);
  namesRef.current = names;
  const activeRef = useRef(active);
  activeRef.current = active;

  const write = useCallback(
    (next: Record<string, string>) => {
      if (!activeRef.current) return;
      const search: NavigationSearch = { ...latestSearch.current };
      for (const name of namesRef.current) {
        const value = next[name] ?? "";
        if (value) search[name] = value;
        else delete search[name];
      }
      latestSearch.current = search;
      pending.current.push(signature(readValues(search, namesRef.current)));
      void navigate({
        to: listPath.current.pathname,
        search,
        hash: true,
        state: true,
        replace: true,
        resetScroll: false,
      });
    },
    [navigate],
  );

  useEffect(() => {
    if (!active) {
      seen.current = null;
      return;
    }
    if (takeReturn(key, true)) {
      const saved = savedValues(key, namesRef.current);
      if (saved && urlSignature === "[]") {
        seen.current = urlSignature;
        valuesRef.current = saved;
        setValues(saved);
        write(saved);
        return;
      }
    }
    if (seen.current === urlSignature) return;
    seen.current = urlSignature;
    const landed = pending.current.indexOf(urlSignature);
    if (landed >= 0) {
      pending.current = pending.current.slice(landed + 1);
      return;
    }
    // Back, Forward or a link changed the address: it wins.
    pending.current = [];
    if (signature(valuesRef.current) !== urlSignature) {
      const next = readValues(latestSearch.current, namesRef.current);
      valuesRef.current = next;
      setValues(next);
    }
  }, [active, key, urlSignature, write]);

  const valuesSignature = signature(values);
  useEffect(() => {
    if (active) rememberValues(key, namesRef.current, valuesRef.current);
  }, [active, key, valuesSignature]);

  const set = useCallback(
    (updates: Partial<Record<Name, string>>) => {
      const current = valuesRef.current;
      const next = { ...current, ...updates } as Record<Name, string>;
      if (signature(next) === signature(current)) return;
      valuesRef.current = next;
      // At once, so a link built in the same moment returns to it; also while
      // the list is hidden, so it shows these when it comes back.
      rememberValues(key, namesRef.current, next);
      setValues(next);
      write(next);
    },
    [key, write],
  );
  return { values, set };
}

/**
 * Keeps the list's scroll position with its search: attach `ref` to an
 * element inside the list (its scroll container is the nearest scrolling
 * ancestor) and say when the results are `ready`. Coming back to the same
 * search scrolls to where you were once they are.
 */
export function useListScrollPosition(
  key: string,
  values: Readonly<Record<string, string>>,
  ready: boolean,
): (element: HTMLElement | null) => void {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const searchSignature = signature(values);
  const restored = useRef<string | null>(null);
  useLayoutEffect(() => {
    const scroller = element ? scrollParent(element) : null;
    if (!scroller || !ready) return;
    const position = `${searchSignature}`;
    if (restored.current !== position) {
      restored.current = position;
      const top = remembered.get(key)?.scroll.get(position);
      // An unfiltered list opens at its top; a search comes back where it was.
      if (top !== undefined && position !== "[]") scroller.scrollTop = top;
    }
    const remember = () => {
      const scroll = entry(key).scroll;
      scroll.delete(position);
      scroll.set(position, scroller.scrollTop);
      if (scroll.size > MAX_SCROLL_POSITIONS) scroll.delete(scroll.keys().next().value!);
    };
    scroller.addEventListener("scroll", remember, { passive: true });
    return () => scroller.removeEventListener("scroll", remember);
  }, [element, key, ready, searchSignature]);
  return setElement;
}

function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}
