/* ----------------------------------------------------------------------------
   What each list last showed, for this tab: the store behind `useListSearch`
   (list-search.tsx). Kept apart from the hook, with no router imports, so
   any way back to a list (a back link, a crumb) can read it.
   -------------------------------------------------------------------------- */

type Remembered = { values: Record<string, string>; scroll: Map<string, number> };

// Presentation state only, per tab, newest last. Keys name the workspace, so
// one workspace's search never shows in another's list; another person
// signing in forgets them all (app-state).
const remembered = new Map<string, Remembered>();
// Lists an in-app back link is returning to, with when it asked. A return
// that never lands (the page didn't open) lapses, so a later fresh open of
// that list stays unfiltered.
const returning = new Map<string, number>();
// Each list's page (`/workspaces/<id>/apps`), so a way back that knows only
// the page (the window bar's section crumb) finds the list's last search.
const listAtPath = new Map<string, string>();
const RETURN_WINDOW_MS = 5_000;
const MAX_LISTS = 40;

/** A list's remembered entry, made newest; created when missing. */
export function listEntry(key: string): Remembered {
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

/** A list's remembered entry, if any, without touching its order. */
export function peekListEntry(key: string): Remembered | undefined {
  return remembered.get(key);
}

/** A list's key: what it lists, in which workspace or organization. */
export function listSearchKey(list: string, scope: string): string {
  return `${list}:${scope}`;
}

/** The search a list last showed in this tab, only its non-empty values. */
export function listReturnSearch(key: string): Record<string, string> {
  return { ...remembered.get(key)?.values };
}

/** `/a/list/` and `/a/list` are the same page. */
export function trimPath(path: string): string {
  return path.replace(/\/+$/u, "") || "/";
}

/** Records which list shows at `pathname`. */
export function rememberListPath(pathname: string, key: string): void {
  const path = trimPath(pathname);
  listAtPath.delete(path);
  listAtPath.set(path, key);
  if (listAtPath.size > MAX_LISTS) listAtPath.delete(listAtPath.keys().next().value!);
}

/**
 * The search the list at `pathname` last showed in this tab, for a way back
 * that knows only the page (a section crumb); `{}` for a page with no list.
 */
export function listReturnSearchAt(pathname: string): Record<string, string> {
  const key = listAtPath.get(trimPath(pathname));
  return key ? listReturnSearch(key) : {};
}

/** Call before an in-app back link navigates: the list shows its last search again. */
export function returnToList(key: string): void {
  if (Object.keys(listReturnSearch(key)).length > 0) returning.set(key, Date.now());
}

/** Takes a pending return to this list, if it was asked for just now. */
export function takeReturn(key: string, consume: boolean): boolean {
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
  listAtPath.clear();
}
