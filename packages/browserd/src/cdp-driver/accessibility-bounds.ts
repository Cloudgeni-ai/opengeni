import type { CdpAccessibilityEntry, CdpAccessibilitySnapshot } from "../cdp-accessibility";

/**
 * An accessibility read is consistent only if no frame committed a new
 * document while it ran. A page that is still loading (as every tab is right
 * after the browser reopens) adds and navigates frames for a while, so a read
 * that saw the frames change waits before the next, a little longer each time
 * (50 + 100 + 200 + 400 ms at most), rather than spending its attempts within
 * the same few milliseconds of loading.
 */
export const ACCESSIBILITY_SETTLE_PAUSES_MS = [50, 100, 200, 400] as const;

export const ACCESSIBILITY_SNAPSHOT_ATTEMPTS = ACCESSIBILITY_SETTLE_PAUSES_MS.length + 1;

/** The page's frames kept changing through every accessibility read attempt. */
export class CdpFrameTreeUnsettledError extends Error {
  constructor() {
    super("browser frame tree did not settle for a bounded accessibility observation");
    this.name = "CdpFrameTreeUnsettledError";
  }
}

/**
 * A page whose whole accessibility tree is too large for one observation
 * (or for one CDP message) is read node by node within this budget instead,
 * starting from the root and from what is on screen (see
 * boundedAccessibilityFrame). It stays within the semantic-node bound.
 */
export const BOUNDED_ACCESSIBILITY_NODES = 8_000;

/** Children read per node in a bounded read: a long list keeps a window
 * around its on-screen part. */
export const BOUNDED_ACCESSIBILITY_CHILDREN = 100;

/** Child reads a bounded read keeps in flight at once. */
export const BOUNDED_ACCESSIBILITY_CONCURRENCY = 128;

/** Viewport points whose elements anchor a bounded read on what is visible. */
export const BOUNDED_ACCESSIBILITY_ANCHOR_GRID = { columns: 7, rows: 9 } as const;

/** Pages whose last accessibility read had at most this many nodes count as
 * cheap to rebuild (about 25 ms for a rebuilt read of 1,000 nodes). */
export const ACCESSIBILITY_CHEAP_REBUILD_NODES = 1_000;

/** How often a polling read on a cheap page rebuilds the tree. */
export const ACCESSIBILITY_REBUILD_INTERVAL_MS = 1_000;

/** Why the driver reads a tab's accessibility tree: for an outline the model
 * sees, for a locator or wait ("read", which may be a poll), right after a
 * locator or wait first missed in an action ("miss"), or for the last look
 * before reporting that a locator found nothing. */
export type AccessibilityRead = "outline" | "read" | "miss" | "final";

/**
 * Whether to rebuild Chromium's accessibility tree before a read (see
 * rebuildAccessibility for the staleness it repairs). A rebuild makes Chromium
 * build the whole tree again; on large pages (mail, consoles, long documents)
 * that costs hundreds of milliseconds and renderer CPU per action, which every
 * user would pay for a rare pattern. So only the look before a failure always
 * rebuilds: a locator never reports
 * "not found", and a wait never times out, from a stale tree. Routine reads
 * rebuild only on cheap pages: every outline, the first read of each call or
 * batch action, and polls about once a second. A tab not read yet rebuilds
 * once. Larger pages also rebuild once when an action's locator or wait first
 * misses, so a stale tree costs one rebuild there rather than the whole wait.
 * The cost is judged by the node count of the tab's last read rather
 * than by timing a rebuild: a count does not swing with host load, and every
 * read refreshes it, so a page that grows or shrinks is re-judged at once.
 */
export function accessibilityRebuildWanted(input: {
  read: AccessibilityRead;
  lastNodeCount: number | null;
  firstReadOfCall: boolean;
  msSinceRebuild: number;
}): boolean {
  if (input.read === "final" || input.lastNodeCount === null) return true;
  if (input.lastNodeCount > ACCESSIBILITY_CHEAP_REBUILD_NODES) return input.read === "miss";
  return (
    input.read === "outline" ||
    input.firstReadOfCall ||
    input.msSinceRebuild >= ACCESSIBILITY_REBUILD_INTERVAL_MS
  );
}

/** A page-scoped command deadline means this tab stopped answering, not that
 * the browser or its transport was lost. Waiting again cannot help until the
 * tab is reloaded or replaced, so the diagnosis is definite and not retryable. */
/** The budget of one bounded accessibility read, shared by its frames. */
export type AccessibilityBudget = {
  remaining: number;
  /** Nodes known to exist but left unread. */
  unread: number;
  /** Accessibility node ids on the path to what is on screen. */
  anchors: Set<string>;
  /** The frame whose node ids `anchors` holds. */
  anchorFrameId: string;
};

/** The children a bounded read keeps: all of them, or a window of `size`
 * (BOUNDED_ACCESSIBILITY_CHILDREN unless widened) around the first anchored
 * one (a quarter before it), or else the first ones. */
export function boundedChildWindow<Node extends { nodeId?: unknown }>(
  children: readonly Node[],
  anchors: ReadonlySet<string>,
  size = BOUNDED_ACCESSIBILITY_CHILDREN,
): Node[] {
  if (children.length <= size) return [...children];
  const anchored = children.findIndex((child) => anchors.has(String(child.nodeId)));
  const start =
    anchored < 0
      ? 0
      : Math.min(Math.max(0, anchored - Math.floor(size / 4)), children.length - size);
  return children.slice(start, start + size);
}

export function syntheticEntry(backendDOMNodeId: number): CdpAccessibilityEntry {
  return {
    ref: "",
    nodeId: "",
    parentNodeId: null,
    backendDOMNodeId,
    frameId: null,
    role: "generic",
    name: null,
    states: [],
    actions: [],
    nameSources: [],
  };
}

export function emptyAccessibilitySnapshot(): CdpAccessibilitySnapshot {
  return {
    roots: [],
    nodeCount: 0,
    focusedRef: null,
    entries: [],
    entriesByRef: new Map(),
    entriesByNodeId: new Map(),
  };
}
