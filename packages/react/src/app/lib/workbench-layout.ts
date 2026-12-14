// The workbench's arrangement as a tree, as in editor groups: each pane holds
// the page (the routed chat or app, always exactly one) or a chat or an app
// of its own, and splits lay their children side by side ("row") or one above
// the other ("column"), nested any way. Pure, so every change is testable.

/**
 * What a pane other than the page shows. Its workspace is its tree's. An
 * app may open at one of its own pages (`href`, app-relative such as
 * `/reports?tab=monthly`), as the sidebar entry it came from does.
 */
export type PaneItem =
  | { kind: "chat"; sessionId: string }
  | { kind: "app"; appId: string; href?: string };

/** The pane that shows the routed page. */
export const PAGE_PANE_ID = "main";

export type PaneLeaf = { type: "pane"; id: string; item: PaneItem | null };
export type PaneSplit = {
  type: "split";
  id: string;
  direction: "row" | "column";
  children: LayoutNode[];
  /** Each child's share of the split, summing to 1. */
  sizes: number[];
};
export type LayoutNode = PaneLeaf | PaneSplit;

export type Edge = "left" | "right" | "top" | "bottom";
export type DropZone = Edge | "center";

/** A pane keeps at least this much room; a split that would leave less isn't offered. */
export const PANE_MIN_WIDTH = 320;
export const PANE_MIN_HEIGHT = 220;
/** At most this many panes at once. */
export const MAX_PANES = 6;
const MAX_DEPTH = 6;

export const SINGLE_PAGE: PaneLeaf = { type: "pane", id: PAGE_PANE_ID, item: null };

const ENTITY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NODE_ID = /^[a-z0-9-]{1,40}$/i;

export function isEntityId(value: unknown): value is string {
  return typeof value === "string" && ENTITY_ID.test(value);
}

/**
 * An app-relative address an app pane may open at: a path from the app's
 * root (`/`, never `//`), at most 2 KB, no control characters. Anything else
 * is no address, and the app opens at its root.
 */
export function appHref(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return undefined;
  // oxlint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  return value === "/" ? undefined : value;
}

/** An app item, with its page when it has one other than the root. */
export function appItem(appId: string, href?: unknown): PaneItem {
  const page = appHref(href);
  return page
    ? { kind: "app", appId: appId.toLowerCase(), href: page }
    : { kind: "app", appId: appId.toLowerCase() };
}

/** An app's own address (`/reports?tab=2`) as its page path and the rest. */
export function splitAppSiteHref(href: string): { splat: string; at: string | undefined } {
  const cut = href.search(/[?#]/u);
  const pathname = cut < 0 ? href : href.slice(0, cut);
  const rest = cut < 0 ? "" : href.slice(cut);
  return { splat: pathname.replace(/^\/+/u, ""), at: rest || undefined };
}

/**
 * Where the page goes to show an app at its own address: a ready-made path,
 * which the router keeps as it is (`%20` and `%2F` included), with only what
 * it would read as a parameter (`$`, `{`, `}`) escaped; and the rest as `at`.
 * The path is tidied first, so `..` (encoded too) never leaves the app, and
 * a stray `%` or an escape that doesn't decode is escaped as text, so the
 * router still matches the app page. A path the router would change (a
 * trailing or doubled slash) travels whole in `at`; see `appPageHref`.
 */
export function appPageLocation(
  workspaceId: string,
  appId: string,
  href: string,
): { to: string; search: { at?: string } } {
  const { splat, at } = splitAppSiteHref(href);
  const clean = new URL(`/${splat}`, "https://app.invalid").pathname
    .replace(/^\/+/u, "")
    .split("/")
    .map(escapeUndecodable)
    .join("/");
  const path = clean.replace(/[${}]/gu, (char) => encodeURIComponent(char));
  const exact = `/${clean}`;
  const kept = routerPath(exact) === exact;
  const rest = kept ? at : `${exact}${at ?? ""}`;
  return {
    to: `/workspaces/${encodeURIComponent(workspaceId)}/apps/${encodeURIComponent(appId)}${path ? `/${path}` : ""}`,
    search: rest ? { at: rest } : {},
  };
}

/**
 * The app's own address on an app page: its path from the page URL (`splat`)
 * and `at`, either the rest (`?tab=2`) or, where the router would have
 * changed the path, the whole address, used only when it is that same path.
 */
export function appPageHref(splat: string, at: unknown): string {
  const path = `/${splat}`;
  if (typeof at !== "string") return path;
  if (/^[?#]/u.test(at)) return `${path}${at}`;
  const whole = appHref(at);
  if (!whole) return path;
  const wholePath = splitAppSiteHref(whole).splat;
  return comparablePath(`/${wholePath}`) === comparablePath(path) ? whole : path;
}

/**
 * The app page's search, as its route keeps it: `at` when it's an address
 * `appPageHref` can use (a `?`/`#` rest, or a checked whole address).
 */
export function appPageSearch(search: Record<string, unknown>): { at?: string } {
  const at = search.at;
  return typeof at === "string" && (/^[?#]/u.test(at) || appHref(at) !== undefined) ? { at } : {};
}

/** A path as the router keeps it: no doubled slashes, no trailing slash. */
function routerPath(path: string): string {
  const collapsed = path.replace(/\/{2,}/gu, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/$/u, "") : collapsed;
}

function comparablePath(path: string): string {
  try {
    return new URL(routerPath(path), "https://app.invalid").pathname;
  } catch {
    return routerPath(path);
  }
}

/**
 * A path segment with every escape that doesn't decode (a stray `%`, a
 * broken UTF-8 sequence) escaped as text, and the rest as it was.
 */
function escapeUndecodable(segment: string): string {
  // In each run of escapes, keep every character (one to four escapes)
  // that decodes, and escape the bytes that start none.
  const runs = segment.replace(/(?:%[0-9A-Fa-f]{2})+/gu, (run) => {
    const bytes = run.match(/%[0-9A-Fa-f]{2}/gu) ?? [];
    let out = "";
    for (let at = 0; at < bytes.length;) {
      let length = Math.min(4, bytes.length - at);
      for (; length > 0; length--) {
        const piece = bytes.slice(at, at + length).join("");
        try {
          decodeURIComponent(piece);
          out += piece;
          break;
        } catch {
          // Try a shorter character.
        }
      }
      if (length === 0) {
        out += `%25${bytes[at]!.slice(1)}`;
        length = 1;
      }
      at += length;
    }
    return out;
  });
  // Then a `%` that starts no escape at all.
  return runs.replace(/%(?![0-9A-Fa-f]{2})/gu, "%25");
}

/** `root` with pane `id`'s app opened at `item`'s page, when it shows that app. */
export function withAppPage(root: LayoutNode, id: string, item: PaneItem): LayoutNode {
  if (item.kind !== "app") return root;
  const leaf = findLeaf(root, id);
  if (!leaf?.item || leaf.item.kind !== "app" || leaf.item.appId !== item.appId) return root;
  if ((leaf.item.href ?? undefined) === (item.href ?? undefined)) return root;
  return (
    mapNode(root, (node) => (node.type === "pane" && node.id === id ? { ...node, item } : node)) ??
    root
  );
}

/** The same item at the same page (an app's own page counts; a chat is itself). */
export function samePage(a: PaneItem | null, b: PaneItem | null): boolean {
  if (!sameItem(a, b)) return false;
  return a?.kind !== "app" || b?.kind !== "app" || (a.href ?? undefined) === (b.href ?? undefined);
}

let counter = 0;
/** A fresh pane or split id. */
export function newNodeId(prefix: "p" | "s" = "p"): string {
  counter = (counter + 1) % 1_000_000;
  return `${prefix}${Date.now().toString(36)}${counter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function sameItem(a: PaneItem | null, b: PaneItem | null): boolean {
  if (!a || !b) return false;
  if (a.kind === "chat" && b.kind === "chat") return a.sessionId === b.sessionId;
  if (a.kind === "app" && b.kind === "app") return a.appId === b.appId;
  return false;
}

export function leaves(node: LayoutNode): PaneLeaf[] {
  return node.type === "pane" ? [node] : node.children.flatMap(leaves);
}

export function findLeaf(node: LayoutNode, id: string): PaneLeaf | null {
  return leaves(node).find((leaf) => leaf.id === id) ?? null;
}

/** The pane that shows `item`, if one does. */
export function leafWithItem(node: LayoutNode, item: PaneItem): PaneLeaf | null {
  return leaves(node).find((leaf) => sameItem(leaf.item, item)) ?? null;
}

export function isSingle(node: LayoutNode): boolean {
  return node.type === "pane";
}

function normalize(sizes: number[]): number[] {
  const clean = sizes.map((size) => (Number.isFinite(size) && size > 0 ? size : 0));
  const total = clean.reduce((sum, size) => sum + size, 0);
  if (total <= 0) return clean.map(() => 1 / clean.length);
  return clean.map((size) => size / total);
}

/** A split with one child is that child; a child split in the same direction joins its parent. */
function tidy(node: LayoutNode): LayoutNode {
  if (node.type === "pane") return node;
  const children: LayoutNode[] = [];
  const sizes: number[] = [];
  node.children.forEach((child, index) => {
    const tidied = tidy(child);
    const share = node.sizes[index] ?? 0;
    if (tidied.type === "split" && tidied.direction === node.direction) {
      tidied.children.forEach((grandchild, inner) => {
        children.push(grandchild);
        sizes.push(share * (tidied.sizes[inner] ?? 0));
      });
    } else {
      children.push(tidied);
      sizes.push(share);
    }
  });
  if (children.length === 1) return children[0]!;
  return { ...node, children, sizes: normalize(sizes) };
}

function mapNode(
  node: LayoutNode,
  visit: (node: LayoutNode) => LayoutNode | null,
): LayoutNode | null {
  const replaced = visit(node);
  if (replaced !== node) return replaced;
  if (node.type === "pane") return node;
  const mapped = node.children.map((child) => mapNode(child, visit));
  const sizes = [...node.sizes];
  // A removed child's room goes to its neighbour: the one before it, or else after.
  mapped.forEach((child, index) => {
    if (child) return;
    const share = sizes[index] ?? 0;
    sizes[index] = 0;
    let before = index - 1;
    while (before >= 0 && !mapped[before]) before -= 1;
    let after = index + 1;
    while (after < mapped.length && !mapped[after]) after += 1;
    const to = before >= 0 ? before : after < mapped.length ? after : -1;
    if (to >= 0) sizes[to] = (sizes[to] ?? 0) + share;
  });
  const children = mapped.filter((child): child is LayoutNode => child !== null);
  if (children.length === 0) return null;
  return {
    ...node,
    children,
    sizes: normalize(sizes.filter((_, index) => mapped[index] !== null)),
  };
}

/** Splits pane `targetId` at `edge`, putting `leaf` on that side; null when there's no such pane. */
export function splitPane(
  root: LayoutNode,
  targetId: string,
  edge: Edge,
  leaf: PaneLeaf,
): LayoutNode | null {
  if (!findLeaf(root, targetId)) return null;
  const direction: PaneSplit["direction"] = edge === "left" || edge === "right" ? "row" : "column";
  const before = edge === "left" || edge === "top";
  const next = mapNode(root, (node) => {
    if (node.type !== "pane" || node.id !== targetId) return node;
    return {
      type: "split",
      id: newNodeId("s"),
      direction,
      children: before ? [leaf, node] : [node, leaf],
      sizes: [0.5, 0.5],
    };
  });
  return next ? tidy(next) : null;
}

/** Removes pane `id`; its room goes to its neighbour. The page's pane can't be removed this way. */
export function removePane(root: LayoutNode, id: string): LayoutNode {
  if (id === PAGE_PANE_ID) return root;
  const next = mapNode(root, (node) => (node.type === "pane" && node.id === id ? null : node));
  return next ? tidy(next) : SINGLE_PAGE;
}

/** The pane that takes over when `id` closes: the nearest pane in its neighbour's room. */
export function neighbourOf(root: LayoutNode, id: string): PaneLeaf | null {
  const walk = (node: LayoutNode): PaneLeaf | null | undefined => {
    if (node.type === "pane") return undefined;
    const index = node.children.findIndex((child) => child.type === "pane" && child.id === id);
    if (index >= 0) {
      const sibling = node.children[index > 0 ? index - 1 : index + 1];
      if (!sibling) return null;
      const near = leaves(sibling);
      return (index > 0 ? near.at(-1) : near[0]) ?? null;
    }
    for (const child of node.children) {
      const found = walk(child);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return walk(root) ?? null;
}

/**
 * Closes the page's pane: its neighbour becomes the page (the caller then
 * opens the neighbour's item on the page). Null when the page is alone.
 */
export function closePagePane(
  root: LayoutNode,
  /** Where the neighbour is chosen: the panes on screen, when fewer than `root`'s. */
  shown: LayoutNode = root,
): { root: LayoutNode; promoted: PaneItem } | null {
  const near = neighbourOf(shown, PAGE_PANE_ID);
  const neighbour = near ? findLeaf(root, near.id) : null;
  if (!neighbour?.item) return null;
  const promoted = neighbour.item;
  const removed = mapNode(root, (node) =>
    node.type === "pane" && node.id === PAGE_PANE_ID ? null : node,
  );
  if (!removed) return null;
  const next = mapNode(removed, (node) =>
    node.type === "pane" && node.id === neighbour.id ? { ...SINGLE_PAGE } : node,
  );
  return next ? { root: tidy(next), promoted } : null;
}

/** Moves pane `id` to `zone` of pane `targetId`: beside it, or swapped with it at its centre. */
export function movePane(
  root: LayoutNode,
  id: string,
  targetId: string,
  zone: DropZone,
): LayoutNode {
  if (id === targetId) return root;
  const moving = findLeaf(root, id);
  const target = findLeaf(root, targetId);
  if (!moving || !target) return root;
  if (zone === "center") return swapPanes(root, id, targetId);
  const without = mapNode(root, (node) => (node.type === "pane" && node.id === id ? null : node));
  if (!without) return root;
  return splitPane(tidy(without), targetId, zone, moving) ?? root;
}

/** Swaps two panes' places. */
export function swapPanes(root: LayoutNode, a: string, b: string): LayoutNode {
  const first = findLeaf(root, a);
  const second = findLeaf(root, b);
  if (!first || !second || a === b) return root;
  return (
    mapNode(root, (node) => {
      if (node.type !== "pane") return node;
      if (node.id === a) return second;
      if (node.id === b) return first;
      return node;
    }) ?? root
  );
}

/** `root` without the pane that shows `item` (never the page's), if one does. */
export function withoutItem(root: LayoutNode, item: PaneItem): LayoutNode {
  const shown = leafWithItem(root, item);
  return shown && shown.id !== PAGE_PANE_ID ? removePane(root, shown.id) : root;
}

/** Puts `item` in pane `id` in place of what it showed. */
export function replaceItem(root: LayoutNode, id: string, item: PaneItem): LayoutNode {
  if (id === PAGE_PANE_ID) return root;
  return (
    mapNode(root, (node) => (node.type === "pane" && node.id === id ? { ...node, item } : node)) ??
    root
  );
}

/**
 * The page now shows `routeItem`. Where another pane already showed it, the
 * page takes that pane's place (so the item stays where it was on screen)
 * and the item the page showed before goes where the page was, or that
 * place closes when there was none.
 */
export function followRoute(
  root: LayoutNode,
  routeItem: PaneItem | null,
  previousItem: PaneItem | null,
): LayoutNode {
  if (!routeItem) return root;
  const shown = leafWithItem(root, routeItem);
  if (!shown) return root;
  const swapped = swapPanes(root, PAGE_PANE_ID, shown.id);
  if (previousItem && !sameItem(previousItem, routeItem) && !leafWithItem(swapped, previousItem))
    return replaceItem(swapped, shown.id, previousItem);
  return removePane(swapped, shown.id);
}

/** Sets a split's shares. */
export function resizeSplit(root: LayoutNode, splitId: string, sizes: number[]): LayoutNode {
  return (
    mapNode(root, (node) =>
      node.type === "split" && node.id === splitId && sizes.length === node.children.length
        ? { ...node, sizes: normalize(sizes) }
        : node,
    ) ?? root
  );
}

/** The room a node needs at least. */
export function minimumSize(node: LayoutNode): { width: number; height: number } {
  if (node.type === "pane") return { width: PANE_MIN_WIDTH, height: PANE_MIN_HEIGHT };
  const each = node.children.map(minimumSize);
  return node.direction === "row"
    ? {
        width: each.reduce((sum, size) => sum + size.width, 0),
        height: Math.max(...each.map((size) => size.height)),
      }
    : {
        width: Math.max(...each.map((size) => size.width)),
        height: each.reduce((sum, size) => sum + size.height, 0),
      };
}

/** Whether `node` fits in `width` × `height`. */
export function fits(node: LayoutNode, width: number, height: number): boolean {
  const need = minimumSize(node);
  return need.width <= width && need.height <= height;
}

/**
 * The arrangement as it can show in `width` × `height`: the panes last in
 * order (the newest placements, furthest from the page) close until the
 * rest fits, down to the page alone. A layout arranged on a big monitor
 * then opens on a laptop with what fits, and splitting works from there.
 */
export function fitToRoom(root: LayoutNode, width: number, height: number): LayoutNode {
  let current = root;
  while (!isSingle(current) && !fits(current, width, height)) {
    const last = leaves(current)
      .filter((leaf) => leaf.id !== PAGE_PANE_ID)
      .at(-1);
    if (!last) return SINGLE_PAGE;
    // Tidied once at the end, so each closed pane's share stays in its own
    // split (what `carrySizes` takes back out).
    current =
      mapNode(current, (node) => (node.type === "pane" && node.id === last.id ? null : node)) ??
      SINGLE_PAGE;
  }
  return current === root ? root : tidy(current);
}

/**
 * Applies a placement (adding, moving or replacing a pane) to the whole
 * saved arrangement when the window then shows exactly what placing it on
 * screen would, the same panes in the same places; otherwise to what's on
 * screen, the panes the window hides giving way. Either way what was placed
 * shows where it was put. A replacement in place (`replaces`, the pane that
 * gets the item) also keeps the whole arrangement when it shows every pane
 * on screen and more: removing a hidden copy of the item can free room for
 * another hidden pane, which then comes back instead of being lost.
 * Null from `edit` changes nothing.
 */
export function placeInWhole(
  whole: LayoutNode,
  room: { width: number; height: number } | null,
  edit: (tree: LayoutNode) => LayoutNode | null,
  options?: { replaces?: string },
): LayoutNode {
  if (!room) return edit(whole) ?? whole;
  const shown = fitToRoom(whole, room.width, room.height);
  const onScreen = edit(shown);
  if (!onScreen) return whole;
  if (shown === whole) return onScreen;
  const edited = edit(whole);
  if (!edited || leaves(edited).length > MAX_PANES) return onScreen;
  // Shares as placed: a moved pane's old share went to a neighbour the
  // window may hide, which fitting would otherwise hand on differently.
  const kept = carrySizes(edited, onScreen);
  const want = layoutRects(onScreen, room.width, room.height).panes;
  const fitted = fitToRoom(kept, room.width, room.height);
  const got = layoutRects(fitted, room.width, room.height).panes;
  const same =
    want.length === got.length &&
    want.every((pane) => {
      const other = got.find((each) => each.id === pane.id);
      return (
        other !== undefined &&
        Math.abs(other.x - pane.x) <= 1 &&
        Math.abs(other.y - pane.y) <= 1 &&
        Math.abs(other.width - pane.width) <= 1 &&
        Math.abs(other.height - pane.height) <= 1
      );
    });
  if (same) return kept;
  const replaces = options?.replaces;
  if (replaces !== undefined && findLeaf(fitted, replaces)) {
    const shownIds = new Set(got.map((pane) => pane.id));
    if (want.every((pane) => shownIds.has(pane.id))) return kept;
  }
  return onScreen;
}

/**
 * The pane beside `id` on `side`, sharing the longest stretch of that edge,
 * if one does: where moving the pane that way from the keyboard puts it.
 * Measured as the panes show in `room` (minimum sizes included), so the
 * neighbour is the one the person sees there.
 */
export function paneBeside(
  root: LayoutNode,
  id: string,
  side: Edge,
  room: { width: number; height: number },
): string | null {
  const spans = new Map<string, Span>(
    layoutRects(root, room.width, room.height).panes.map((pane) => [pane.id, pane]),
  );
  const at = spans.get(id);
  if (!at) return null;
  // Neighbours meet across a divider a pixel or two wide.
  const near = (a: number, b: number) => Math.abs(a - b) <= 4;
  let best: { id: string; overlap: number } | null = null;
  for (const [other, span] of spans) {
    if (other === id) continue;
    const touches =
      side === "left"
        ? near(span.x + span.width, at.x)
        : side === "right"
          ? near(at.x + at.width, span.x)
          : side === "top"
            ? near(span.y + span.height, at.y)
            : near(at.y + at.height, span.y);
    if (!touches) continue;
    const overlap =
      side === "left" || side === "right"
        ? Math.min(at.y + at.height, span.y + span.height) - Math.max(at.y, span.y)
        : Math.min(at.x + at.width, span.x + span.width) - Math.max(at.x, span.x);
    if (overlap > 4 && (!best || overlap > best.overlap)) best = { id: other, overlap };
  }
  return best?.id ?? null;
}

const EDGES: readonly Edge[] = ["left", "right", "top", "bottom"];

/**
 * The sides pane `id` can move toward from the keyboard: a pane is beside it
 * there, and the move changes the arrangement and still fits `room` (the
 * same check the drop preview makes), so every move offered does something.
 */
export function paneMoveSides(
  root: LayoutNode,
  id: string,
  room: { width: number; height: number } | null,
): Edge[] {
  if (!room) return [];
  return EDGES.filter((side) => {
    const target = paneBeside(root, id, side, room);
    if (!target) return false;
    const moved = movePane(root, id, target, side);
    return moved !== root && fits(moved, room.width, room.height);
  });
}

/** Whether another pane can be added: below the cap and still fitting. */
export function canAddPane(
  next: LayoutNode | null,
  room: { width: number; height: number } | null,
): next is LayoutNode {
  return (
    next !== null &&
    room !== null &&
    leaves(next).length <= MAX_PANES &&
    fits(next, room.width, room.height)
  );
}

/**
 * The panes in the order the page holds them: by id, whatever the
 * arrangement, so moving a pane changes only where it shows and never moves
 * its element (which would reload an app's frame).
 */
export function panesInPageOrder(root: LayoutNode): PaneLeaf[] {
  return leaves(root).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

type Span = { x: number; y: number; width: number; height: number };

/** Where each pane sits in a unit square, from the shares alone. */
function unitSpans(node: LayoutNode, at: Span, out: Map<string, Span>): void {
  if (node.type === "pane") {
    out.set(node.id, at);
    return;
  }
  let offset = 0;
  node.children.forEach((child, index) => {
    const share = node.sizes[index] ?? 0;
    unitSpans(
      child,
      node.direction === "row"
        ? { x: at.x + offset * at.width, y: at.y, width: share * at.width, height: at.height }
        : { x: at.x, y: at.y + offset * at.height, width: at.width, height: share * at.height },
      out,
    );
    offset += share;
  });
}

/**
 * The saved arrangement with the shares set on `shown` (the same arrangement
 * fitted to a smaller window, then resized): each split keeps its hidden
 * children's shares, and its children on screen take the room they have on
 * screen. Fitting gives a hidden child's share to its nearest child on
 * screen (the one before, or else after), so that is taken back out: the
 * saved arrangement fits back to exactly what is shown, and a resize in a
 * small window loses no pane and never jumps.
 */
export function carrySizes(saved: LayoutNode, shown: LayoutNode): LayoutNode {
  const spans = new Map<string, Span>();
  unitSpans(shown, { x: 0, y: 0, width: 1, height: 1 }, spans);
  /** The room `node`'s panes on screen take along `direction`, or null when none shows. */
  const extent = (node: LayoutNode, direction: PaneSplit["direction"]): [number, number] | null => {
    let start = Infinity;
    let end = -Infinity;
    for (const leaf of leaves(node)) {
      const span = spans.get(leaf.id);
      if (!span) continue;
      const [from, size] = direction === "row" ? [span.x, span.width] : [span.y, span.height];
      start = Math.min(start, from);
      end = Math.max(end, from + size);
    }
    return end > start ? [start, end] : null;
  };
  const carry = (node: LayoutNode): LayoutNode => {
    if (node.type === "pane") return node;
    const children = node.children.map(carry);
    const each = node.children.map((child) => extent(child, node.direction));
    const onScreen = each.filter((span): span is [number, number] => span !== null);
    if (onScreen.length === 0) return { ...node, children };
    const from = Math.min(...onScreen.map(([start]) => start));
    const room = Math.max(...onScreen.map(([, end]) => end)) - from;
    // What each child on screen took from its hidden siblings when fitted.
    const absorbed = node.sizes.map(() => 0);
    const absorber = node.sizes.map(() => -1);
    node.children.forEach((_, index) => {
      if (each[index]) return;
      let to = index - 1;
      while (to >= 0 && !each[to]) to -= 1;
      if (to < 0) {
        to = index + 1;
        while (to < each.length && !each[to]) to += 1;
      }
      if (to < each.length) {
        absorbed[to]! += node.sizes[index] ?? 0;
        absorber[index] = to;
      }
    });
    if (room <= 0) return { ...node, children };
    // A child shrunk below what it took keeps a sliver, and the hidden
    // siblings it took from shrink with it: fitted again, it shows as set.
    const own = node.sizes.map(() => 0);
    const scale = node.sizes.map(() => 1);
    each.forEach((span, index) => {
      if (!span) return;
      const target = (span[1] - span[0]) / room;
      const took = absorbed[index]!;
      if (target - took >= MIN_CARRIED_SHARE || took <= 0) {
        own[index] = Math.max(target - took, MIN_CARRIED_SHARE / 2);
        return;
      }
      own[index] = Math.min(MIN_CARRIED_SHARE, target / 2);
      scale[index] = (target - own[index]!) / took;
    });
    const sizes = node.sizes.map((size, index) =>
      each[index] ? own[index]! : size * (absorber[index]! >= 0 ? scale[absorber[index]!]! : 1),
    );
    return { ...node, children, sizes: normalize(sizes) };
  };
  return carry(saved);
}

/** The least share a pane on screen keeps when its hidden neighbour took more. */
const MIN_CARRIED_SHARE = 0.02;

export type PaneRect = { id: string; x: number; y: number; width: number; height: number };
export type DividerRect = {
  splitId: string;
  /** The divider sits after this child. */
  index: number;
  direction: PaneSplit["direction"];
  x: number;
  y: number;
  /** Its length along the split's other axis. */
  length: number;
  /** The split's own box, for resizing. */
  box: { x: number; y: number; width: number; height: number };
};

/**
 * Where each pane and divider goes in a `width` × `height` box. Shares are
 * kept where they leave every child its minimum; otherwise the short child
 * takes room from its siblings.
 */
export function layoutRects(
  root: LayoutNode,
  width: number,
  height: number,
): { panes: PaneRect[]; dividers: DividerRect[] } {
  const panes: PaneRect[] = [];
  const dividers: DividerRect[] = [];
  const place = (node: LayoutNode, x: number, y: number, w: number, h: number) => {
    if (node.type === "pane") {
      panes.push({ id: node.id, x, y, width: w, height: h });
      return;
    }
    const row = node.direction === "row";
    const total = row ? w : h;
    const mins = node.children.map((child) => {
      const need = minimumSize(child);
      return row ? need.width : need.height;
    });
    const lengths = fitShares(node.sizes, mins, total);
    let offset = 0;
    node.children.forEach((child, index) => {
      const length = lengths[index]!;
      if (row) place(child, x + offset, y, length, h);
      else place(child, x, y + offset, w, length);
      offset += length;
      if (index < node.children.length - 1)
        dividers.push({
          splitId: node.id,
          index,
          direction: node.direction,
          x: row ? x + offset : x,
          y: row ? y : y + offset,
          length: row ? h : w,
          box: { x, y, width: w, height: h },
        });
    });
  };
  place(root, 0, 0, width, height);
  return { panes, dividers };
}

/** Lengths for `shares` of `total`, each at least its minimum when there is room for all. */
export function fitShares(shares: number[], mins: number[], total: number): number[] {
  const lengths = shares.map((share) => share * total);
  const minTotal = mins.reduce((sum, min) => sum + min, 0);
  if (minTotal >= total) {
    // Too little room for everyone: share it by need.
    return mins.map((min) => (minTotal > 0 ? (min / minTotal) * total : total / mins.length));
  }
  // Raise the short ones to their minimum, taking it from the others in proportion.
  for (let pass = 0; pass < lengths.length; pass += 1) {
    let deficit = 0;
    let spare = 0;
    lengths.forEach((length, index) => {
      if (length < mins[index]!) deficit += mins[index]! - length;
      else spare += length - mins[index]!;
    });
    if (deficit <= 0.5) break;
    lengths.forEach((length, index) => {
      if (length < mins[index]!) lengths[index] = mins[index]!;
      else lengths[index] = length - ((length - mins[index]!) / spare) * deficit;
    });
  }
  return lengths;
}

/**
 * The shares after dragging the divider after child `index` of a split to
 * `position` (px from the split's start), keeping both neighbours' minimums.
 */
export function dragDivider(
  split: PaneSplit,
  index: number,
  position: number,
  total: number,
): number[] {
  const row = split.direction === "row";
  const mins = split.children.map((child) => {
    const need = minimumSize(child);
    return row ? need.width : need.height;
  });
  const lengths = fitShares(split.sizes, mins, total);
  const start = lengths.slice(0, index).reduce((sum, length) => sum + length, 0);
  const pair = lengths[index]! + lengths[index + 1]!;
  const low = start + mins[index]!;
  const high = start + pair - mins[index + 1]!;
  if (high < low) return split.sizes;
  const at = Math.min(Math.max(position, low), high);
  const next = [...lengths];
  next[index] = at - start;
  next[index + 1] = pair - next[index]!;
  return normalize(next);
}

/** The zone of a pane `rect` a point is over: an edge within 30% of it, else the centre. */
export function zoneAt(rect: { width: number; height: number }, x: number, y: number): DropZone {
  const fx = rect.width > 0 ? x / rect.width : 0.5;
  const fy = rect.height > 0 ? y / rect.height : 0.5;
  const distances: [Edge, number][] = [
    ["left", fx],
    ["right", 1 - fx],
    ["top", fy],
    ["bottom", 1 - fy],
  ];
  const [edge, distance] = distances.reduce((best, each) => (each[1] < best[1] ? each : best));
  return distance < 0.3 ? edge : "center";
}

/** The part of a pane `rect` a drop on `zone` takes. */
export function zoneRect<T extends { x: number; y: number; width: number; height: number }>(
  rect: T,
  zone: DropZone,
): { x: number; y: number; width: number; height: number } {
  const { x, y, width, height } = rect;
  switch (zone) {
    case "left":
      return { x, y, width: width / 2, height };
    case "right":
      return { x: x + width / 2, y, width: width / 2, height };
    case "top":
      return { x, y, width, height: height / 2 };
    case "bottom":
      return { x, y: y + height / 2, width, height: height / 2 };
    default:
      return { x, y, width, height };
  }
}

function parseItem(value: unknown): PaneItem | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.kind === "chat" && isEntityId(record.sessionId))
    return { kind: "chat", sessionId: record.sessionId.toLowerCase() };
  if (record.kind === "app" && isEntityId(record.appId)) return appItem(record.appId, record.href);
  return null;
}

/**
 * A stored tree, checked: ids well formed, the page exactly once, no item
 * twice, at most {@link MAX_PANES} panes. Anything unreadable is the page alone.
 */
export function parseLayout(value: unknown): LayoutNode {
  const seen = new Set<string>();
  const items: PaneItem[] = [];
  let page = 0;
  const read = (node: unknown, depth: number): LayoutNode | null => {
    if (!node || typeof node !== "object" || depth > MAX_DEPTH) return null;
    const record = node as Record<string, unknown>;
    if (typeof record.id !== "string" || !NODE_ID.test(record.id) || seen.has(record.id))
      return null;
    seen.add(record.id);
    if (record.type === "pane") {
      if (record.id === PAGE_PANE_ID) {
        page += 1;
        return page === 1 ? { type: "pane", id: PAGE_PANE_ID, item: null } : null;
      }
      const item = parseItem(record.item);
      if (!item || items.some((other) => sameItem(other, item)) || items.length >= MAX_PANES - 1)
        return null;
      items.push(item);
      return { type: "pane", id: record.id, item };
    }
    if (record.type !== "split" || (record.direction !== "row" && record.direction !== "column"))
      return null;
    if (!Array.isArray(record.children) || !Array.isArray(record.sizes)) return null;
    const children: LayoutNode[] = [];
    const sizes: number[] = [];
    record.children.forEach((child, index) => {
      const parsed = read(child, depth + 1);
      if (!parsed) return;
      children.push(parsed);
      const size = (record.sizes as unknown[])[index];
      sizes.push(typeof size === "number" && Number.isFinite(size) && size > 0 ? size : 0);
    });
    if (children.length === 0) return null;
    return {
      type: "split",
      id: record.id,
      direction: record.direction,
      children,
      sizes: normalize(sizes),
    };
  };
  const root = read(value, 0);
  if (!root || page !== 1) return SINGLE_PAGE;
  return tidy(root);
}

/** The arrangement kept for one person: a tree per workspace. */
export type StoredWorkbench = { v: 2; byWorkspace: Record<string, LayoutNode> };

/**
 * Reads what was stored, including the first version's one chat beside
 * the page (`{ side, swapped }`).
 */
export function parseStoredWorkbench(value: unknown): StoredWorkbench {
  const empty: StoredWorkbench = { v: 2, byWorkspace: {} };
  if (!value || typeof value !== "object") return empty;
  const record = value as Record<string, unknown>;
  if (record.v === 2 && record.byWorkspace && typeof record.byWorkspace === "object") {
    const byWorkspace: Record<string, LayoutNode> = {};
    for (const [workspaceId, tree] of Object.entries(record.byWorkspace as object)) {
      if (!isEntityId(workspaceId)) continue;
      const parsed = parseLayout(tree);
      if (!isSingle(parsed)) byWorkspace[workspaceId.toLowerCase()] = parsed;
    }
    return { v: 2, byWorkspace };
  }
  const side = record.side as Record<string, unknown> | null | undefined;
  if (side && isEntityId(side.workspaceId) && isEntityId(side.sessionId)) {
    const chat: PaneLeaf = {
      type: "pane",
      id: newNodeId(),
      item: { kind: "chat", sessionId: side.sessionId.toLowerCase() },
    };
    const swapped = record.swapped === true;
    return {
      v: 2,
      byWorkspace: {
        [side.workspaceId.toLowerCase()]: {
          type: "split",
          id: newNodeId("s"),
          direction: "row",
          children: swapped ? [chat, SINGLE_PAGE] : [SINGLE_PAGE, chat],
          sizes: [0.5, 0.5],
        },
      },
    };
  }
  return empty;
}
