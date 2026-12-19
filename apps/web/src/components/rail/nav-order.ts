// The order of the rail's built-in entries (docs/sidebar-layout.md,
// `navOrder` and `navSetup`): a person drags them, or moves them with
// Alt+Arrow, and their own order is kept in their personal layout. The
// sidebar's own top-level items (apps, links, groups) share that order as
// `item:<id>` keys, so an app can sit above Inbox.
import { sidebarNavItemId } from "@opengeni/contracts/sidebar-layout";

/** The folded group ("More", or "Advanced" in the simplified interface) as an entry of the top. */
export const NAV_GROUP_KEY = "setup";

/**
 * Entries that always stay at the top, never inside the group: a closed
 * group would hide New session, and the inbox's unread mark with it.
 */
export const NAV_TOP_ONLY: ReadonlySet<string> = new Set(["new_session", "inbox"]);

/** Whether `key` stays at the top: "New session", Inbox and the sidebar's own items. */
function topOnly(key: string): boolean {
  return NAV_TOP_ONLY.has(key) || sidebarNavItemId(key) !== null;
}

/** The entries at the top, in order (the group among them), and the entries inside the group. */
export type NavArrangement = { top: string[]; group: string[] };

/**
 * The rail's entries in a person's order. Entries their order doesn't name
 * (one the rail added later, or one it doesn't show) keep their own place,
 * just after the entry before them in the rail's own order; names the rail
 * doesn't have are skipped. An entry inside the group (as saved, or by
 * default when nothing is saved) stays inside even when the order names it
 * too: the full console, which shows no group, saves every entry it shows
 * in the order.
 */
export function arrangeNav(
  defaults: NavArrangement,
  order: readonly string[] | null | undefined,
  group: readonly string[] | null | undefined,
): NavArrangement {
  if (!order && !group) return { top: [...defaults.top], group: [...defaults.group] };
  // Meetings pinned into an order that leaves Apps out (the Apps page's
  // switch) shows where it was pinned, just after Apps, wherever the order
  // has it: placing it among the order's entries would move the ones the
  // rail fills in around it.
  if (order && !order.includes("apps") && order.includes("meetings"))
    order = order.filter((key) => key !== "meetings");
  const known = new Set([...defaults.top, ...defaults.group]);
  const grouped = new Set(
    (group ?? defaults.group).filter((key) => key !== NAV_GROUP_KEY && !topOnly(key)),
  );
  const placed = new Set<string>();
  const top: string[] = [];
  const inside: string[] = [];
  for (const key of order ?? [])
    if (known.has(key) && !placed.has(key) && !grouped.has(key)) {
      top.push(key);
      placed.add(key);
    }
  for (const key of group ?? [])
    if (known.has(key) && !placed.has(key) && key !== NAV_GROUP_KEY && !topOnly(key)) {
      inside.push(key);
      placed.add(key);
    }
  const fill = (list: string[], own: readonly string[]) =>
    own.forEach((key, index) => {
      if (placed.has(key)) return;
      let at = 0;
      for (let before = index - 1; before >= 0; before--) {
        const found = list.indexOf(own[before]!);
        if (found >= 0) {
          at = found + 1;
          break;
        }
      }
      list.splice(at, 0, key);
      placed.add(key);
    });
  fill(top, defaults.top);
  fill(inside, defaults.group);
  return { top, group: inside };
}

/**
 * The arrangement after `key` is dropped before or after `target`, or into
 * the group (`target` the group, `at` "into"). Null when nothing changes.
 * The group itself stays at the top.
 */
export function moveNavEntry(
  arrangement: NavArrangement,
  key: string,
  target: string,
  at: "before" | "after" | "into",
): NavArrangement | null {
  if (key === target) return null;
  const top = arrangement.top.filter((entry) => entry !== key);
  const group = arrangement.group.filter((entry) => entry !== key);
  if (top.length + group.length === arrangement.top.length + arrangement.group.length) return null;
  if (at === "into") {
    if (target !== NAV_GROUP_KEY || key === NAV_GROUP_KEY || topOnly(key)) return null;
    group.push(key);
  } else {
    // The group can't go inside itself: next to one of its entries is next to it.
    const inGroup = group.includes(target) && key !== NAV_GROUP_KEY && !topOnly(key);
    const list = inGroup ? group : top;
    const anchor = list.indexOf(inGroup || top.includes(target) ? target : NAV_GROUP_KEY);
    if (anchor < 0) return null;
    list.splice(at === "before" ? anchor : anchor + 1, 0, key);
  }
  const next = { top, group };
  return sameArrangement(next, arrangement) ? null : next;
}

/**
 * The arrangement after `key` moves one place up (-1) or down (1) in the rail
 * as shown: past the group's name it goes into the group while it's open, and
 * out of it from its first or last entry. Entries the rail doesn't show
 * (`visible` false) are stepped over, so every move is one you can see. Null
 * at the ends.
 */
export function stepNavEntry(
  arrangement: NavArrangement,
  key: string,
  direction: -1 | 1,
  groupOpen: boolean,
  visible: (key: string) => boolean = () => true,
): NavArrangement | null {
  const top = [...arrangement.top];
  const group = [...arrangement.group];
  const nextShown = (list: readonly string[], from: number) => {
    for (let at = from + direction; at >= 0 && at < list.length; at += direction)
      if (visible(list[at]!)) return list[at]!;
    return undefined;
  };
  // `key` goes just past `neighbour` in `list` (before it going up, after it going down).
  const pass = (list: string[], neighbour: string) => {
    list.splice(list.indexOf(key), 1);
    const at = list.indexOf(neighbour);
    list.splice(direction < 0 ? at : at + 1, 0, key);
  };
  const inGroup = group.indexOf(key);
  if (inGroup >= 0) {
    const neighbour = nextShown(group, inGroup);
    if (neighbour !== undefined) pass(group, neighbour);
    else {
      group.splice(inGroup, 1);
      const at = top.indexOf(NAV_GROUP_KEY);
      top.splice(direction < 0 ? at : at + 1, 0, key);
    }
    return { top, group };
  }
  const index = top.indexOf(key);
  if (index < 0) return null;
  const neighbour = nextShown(top, index);
  if (neighbour === undefined) return null;
  if (neighbour === NAV_GROUP_KEY && key !== NAV_GROUP_KEY && groupOpen && !topOnly(key)) {
    top.splice(index, 1);
    if (direction < 0) group.push(key);
    else group.unshift(key);
    return { top, group };
  }
  pass(top, neighbour);
  return { top, group };
}

function sameArrangement(a: NavArrangement, b: NavArrangement): boolean {
  return (
    a.top.length === b.top.length &&
    a.group.length === b.group.length &&
    a.top.every((entry, index) => entry === b.top[index]) &&
    a.group.every((entry, index) => entry === b.group[index])
  );
}

/**
 * `next` with the saved entries it lacks put back, each after the entry
 * before it in the saved order: entries one interface (the simplified one,
 * say) doesn't show keep their place for the other. An entry moved into the
 * group keeps its place in the top's order too, for the full console, which
 * shows no group.
 */
export function keepSavedElsewhere(
  next: NavArrangement,
  savedTop: readonly string[] | null | undefined,
  savedGroup: readonly string[] | null | undefined,
): NavArrangement {
  const restore = (
    list: readonly string[],
    saved: readonly string[] | null | undefined,
    present: Set<string>,
  ) => {
    const out = [...list];
    (saved ?? []).forEach((key, index) => {
      if (present.has(key)) return;
      let at = 0;
      for (let before = index - 1; before >= 0; before--) {
        const found = out.indexOf(saved![before]!);
        if (found >= 0) {
          at = found + 1;
          break;
        }
      }
      out.splice(at, 0, key);
      present.add(key);
    });
    return out;
  };
  return {
    top: restore(next.top, savedTop, new Set(next.top)),
    group: restore(next.group, savedGroup, new Set([...next.top, ...next.group])),
  };
}

/**
 * What a move saves: `moved` with the saved entries it lacks kept
 * (`keepSavedElsewhere`). Where the rail shows no group (`withGroup` false,
 * the full console) only the order changes, and the group stays as saved
 * (null when nothing is saved, so the other interface keeps its default).
 */
export function navArrangementToSave(
  moved: NavArrangement,
  savedTop: readonly string[] | null | undefined,
  savedGroup: readonly string[] | null | undefined,
  withGroup: boolean,
): { top: string[]; group: string[] | null } {
  if (withGroup) return keepSavedElsewhere(moved, savedTop, savedGroup);
  const { top } = keepSavedElsewhere({ top: moved.top, group: [] }, savedTop, null);
  return { top, group: savedGroup ? [...savedGroup] : null };
}

/**
 * A move replayed on what is saved now (`latest`), when its turn to save
 * comes: the arrangement the rail shows for it (`before`: `defaultsFor` its
 * order, since a pinned Meetings joins the entries, with the sidebar's
 * `items` placed, in the layout's order saved by then), the move made on
 * that (`after`), and what it saves. Changes saved since the move was made
 * (Meetings pinned on the Apps page, a move before it) stay. `after` and
 * `saved` are null when the move no longer changes anything.
 */
export function replayNavMove(
  latest: { navOrder?: readonly string[] | null; navSetup?: readonly string[] | null } | null,
  defaultsFor: (order: readonly string[] | null) => NavArrangement,
  items: readonly string[],
  withGroup: boolean,
  move: (arrangement: NavArrangement) => NavArrangement | null,
): {
  before: NavArrangement;
  after: NavArrangement | null;
  saved: { top: string[]; group: string[] | null } | null;
} {
  const order = latest?.navOrder ?? null;
  const savedGroup = latest?.navSetup ?? null;
  const entries = arrangeNav(defaultsFor(order), order, withGroup ? savedGroup : []);
  const before = { top: placeSidebarItems(entries.top, order, items), group: entries.group };
  const after = move(before);
  return {
    before,
    after,
    saved: after ? navArrangementToSave(after, order, savedGroup, withGroup) : null,
  };
}

/**
 * The top with the sidebar's own items (`item:<id>` keys, in the layout's
 * order) placed among the entries. An item `order` names goes just after
 * the entry before its key (or first); items it doesn't name follow the
 * entries in the layout's order, where the sidebar always had them, so a
 * layout saved before items could move shows as it did. Keys of items that
 * are gone are skipped. (A layout move made elsewhere re-anchors the moved
 * item's key on the server, so it shows here too.)
 */
export function placeSidebarItems(
  top: readonly string[],
  order: readonly string[] | null | undefined,
  items: readonly string[],
): string[] {
  const present = new Set(items);
  const entries = new Set(top);
  const places = new Map<string | null, string[]>();
  const named = new Set<string>();
  let after: string | null = null;
  for (const key of order ?? []) {
    if (entries.has(key)) after = key;
    else if (present.has(key) && !named.has(key)) {
      named.add(key);
      places.set(after, [...(places.get(after) ?? []), key]);
    }
  }
  const placed = [...(places.get(null) ?? [])];
  for (const key of top) placed.push(key, ...(places.get(key) ?? []));
  return [...placed, ...items.filter((key) => !named.has(key))];
}

/**
 * What `navOrder` keeps of a top: everything up to the last entry. Items
 * after it are where unnamed items go anyway, so a person who never moved
 * an item above an entry keeps an order of entries only.
 */
export function storedNavOrder(top: readonly string[]): string[] {
  let end = top.length;
  while (end > 0 && sidebarNavItemId(top[end - 1]!) !== null) end--;
  return top.slice(0, end);
}

/**
 * `current` with `key` put back just after what came before it in `before`
 * (the order when it left), or null when `before` lacks it or `current`
 * already has it: Undo returns an item to its place among the entries.
 */
export function restoreNavKey(
  current: readonly string[],
  before: readonly string[],
  key: string,
): string[] | null {
  const index = before.indexOf(key);
  if (index < 0 || current.includes(key)) return null;
  const out = [...current];
  let at = 0;
  for (let back = index - 1; back >= 0; back--) {
    const found = out.indexOf(before[back]!);
    if (found >= 0) {
      at = found + 1;
      break;
    }
  }
  out.splice(at, 0, key);
  return out;
}

/** The item ids in `top`, in order. */
export function itemIdsIn(top: readonly string[]): string[] {
  return top.flatMap((key) => sidebarNavItemId(key) ?? []);
}

/**
 * `items` in the order `top` holds them, the ones it lacks after, so a move
 * still saving shows at once.
 */
export function itemsInOrderOf(items: readonly string[], top: readonly string[]): string[] {
  const ordered = top.filter((key) => items.includes(key));
  return [...ordered, ...items.filter((key) => !ordered.includes(key))];
}

/**
 * Where item `id` goes in the layout's own order once `top` is saved: before
 * the next item, else after the previous one. Null when its neighbours are
 * as they were (`before`, the items' order now), so nothing else changes.
 */
export function layoutPlacement(
  top: readonly string[],
  before: readonly string[],
  id: string,
): { beforeId: string } | { afterId: string } | {} | null {
  const after = itemIdsIn(top);
  const index = after.indexOf(id);
  if (index < 0) return null;
  const previous = after[index - 1];
  const next = after[index + 1];
  const was = before.indexOf(id);
  if (was >= 0 && before[was - 1] === previous && before[was + 1] === next) return null;
  if (next !== undefined) return { beforeId: next };
  if (previous !== undefined) return { afterId: previous };
  return {};
}
