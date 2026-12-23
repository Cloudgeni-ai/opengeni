import type { BrowserObservation, BrowserTarget } from "@opengeni/contracts";
import type { z } from "zod";
import {
  type AgentBrowserTarget,
  BROWSER_AGENT_FOCUS_GROUP_MAX_NODES,
  BROWSER_AGENT_MAX_FIELD_LENGTH,
  BROWSER_AGENT_MAX_NODES,
  BROWSER_AGENT_MAX_NODE_BYTES,
  BROWSER_AGENT_MAX_OMITTED_REGIONS,
  type BrowserAgentNode,
  type BrowserAgentObservation,
  type BrowserSemanticNodeValue,
  type CompactBrowserObservation,
  type FlatBrowserNode,
} from "./schemas/browser-pages";

export function flattenBrowserNodes(
  roots: readonly BrowserSemanticNodeValue[],
  scopeRef?: string,
): FlatBrowserNode[] {
  const flattened: FlatBrowserNode[] = [];
  const stack: Array<{
    node: BrowserSemanticNodeValue;
    depth: number;
    withinScope: boolean;
    parentName?: string;
  }> = [...roots].reverse().map((node) => ({ node, depth: 0, withinScope: !scopeRef }));
  while (stack.length > 0) {
    const next = stack.pop()!;
    const withinScope = next.withinScope || next.node.ref === scopeRef;
    flattened.push({
      node: next.node,
      depth: next.depth,
      index: flattened.length,
      withinScope,
      ...(next.parentName !== undefined ? { parentName: next.parentName } : {}),
    });
    for (const child of [...(next.node.children ?? [])].reverse()) {
      stack.push({
        node: child,
        depth: next.depth + 1,
        withinScope,
        ...(next.node.name !== undefined ? { parentName: next.node.name } : {}),
      });
    }
  }
  return flattened;
}

/** Container roles that help the model orient even without a name. */
const BROWSER_AGENT_STRUCTURAL_ROLES = new Set([
  "dialog",
  "alertdialog",
  "alert",
  "status",
  "navigation",
  "main",
  "form",
  "table",
  "grid",
  "list",
  "listbox",
  "menu",
  "menubar",
  "tablist",
  "radiogroup",
]);

/** Nodes that add nothing to the compact view: static text repeating its
 * parent's accessible name, and unnamed, stateless, non-actionable containers.
 * Their children keep their own depth, so the outline stays readable. */
function redundantAgentNode(flat: FlatBrowserNode): boolean {
  const { node } = flat;
  if (node.actions.length > 0 || node.states.length > 0) return false;
  const hasValue = node.value !== undefined && node.value !== null && node.value !== "";
  if (node.role === "text" || node.role === "StaticText") {
    return !hasValue && !node.description && (!node.name || node.name === flat.parentName);
  }
  if (BROWSER_AGENT_STRUCTURAL_ROLES.has(node.role)) return false;
  return !node.name && !node.description && !hasValue;
}

function boundedAgentField(value: string, onClip: () => void): string {
  if (value.length <= BROWSER_AGENT_MAX_FIELD_LENGTH) return value;
  onClip();
  return `${value.slice(0, BROWSER_AGENT_MAX_FIELD_LENGTH - 1)}…`;
}

function clippedLength<K extends "nameChars" | "descriptionChars" | "valueChars">(
  key: K,
  value: string | undefined,
): Partial<Record<K, number>> {
  return value !== undefined && value.length > BROWSER_AGENT_MAX_FIELD_LENGTH
    ? ({ [key]: value.length } as Partial<Record<K, number>>)
    : {};
}

function projectAgentNode(flat: FlatBrowserNode): {
  node: z.infer<typeof BrowserAgentNode>;
  clippedFieldCount: number;
} {
  let clippedFieldCount = 0;
  const clip = () => {
    clippedFieldCount += 1;
  };
  const source = flat.node;
  const nodes = {
    ref: source.ref,
    role: source.role,
    depth: flat.depth,
    ...(source.name !== undefined ? { name: boundedAgentField(source.name, clip) } : {}),
    ...(source.description !== undefined
      ? { description: boundedAgentField(source.description, clip) }
      : {}),
    ...(source.value !== undefined
      ? {
          value:
            typeof source.value === "string" ? boundedAgentField(source.value, clip) : source.value,
        }
      : {}),
    ...(source.states.length > 0
      ? { states: source.states.slice(0, 6).map((state) => boundedAgentField(state, clip)) }
      : {}),
    ...(source.actions.length > 0
      ? { actions: source.actions.slice(0, 6).map((action) => boundedAgentField(action, clip)) }
      : {}),
    ...clippedLength("nameChars", source.name),
    ...clippedLength("descriptionChars", source.description),
    ...clippedLength("valueChars", typeof source.value === "string" ? source.value : undefined),
  };
  if (source.states.length > 6) clippedFieldCount += source.states.length - 6;
  if (source.actions.length > 6) clippedFieldCount += source.actions.length - 6;
  return { node: nodes, clippedFieldCount };
}

export function selectAgentNodes(
  flattened: readonly FlatBrowserNode[],
  maxNodes: number,
  maxBytes: number,
  rank: ((flat: FlatBrowserNode) => readonly number[]) | null = browserNodeRank,
): { nodes: z.infer<typeof BrowserAgentNode>[]; clippedFieldCount: number } {
  const candidates = rank
    ? flattened
        .map((flat) => ({ flat, key: [...rank(flat), flat.index] }))
        .sort((a, b) => compareRank(a.key, b.key))
        .map((entry) => entry.flat)
    : flattened;
  const selected: Array<{ index: number; node: z.infer<typeof BrowserAgentNode> }> = [];
  let usedBytes = 0;
  let clippedFieldCount = 0;
  for (const flat of candidates) {
    if (selected.length >= maxNodes) break;
    const projected = projectAgentNode(flat);
    const bytes = Buffer.byteLength(JSON.stringify(projected.node), "utf8");
    if (usedBytes + bytes > maxBytes) continue;
    selected.push({ index: flat.index, node: projected.node });
    usedBytes += bytes;
    clippedFieldCount += projected.clippedFieldCount;
  }
  return {
    nodes: selected.sort((a, b) => a.index - b.index).map((entry) => entry.node),
    clippedFieldCount,
  };
}

function compareRank(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Without page context: controls first, then orientation, then content. */
function browserNodeRank(flat: FlatBrowserNode): readonly number[] {
  const { node } = flat;
  if (node.actions.length > 0) return [0];
  if (["heading", "dialog", "alert", "status", "navigation", "main"].includes(node.role))
    return [1];
  if (["text", "paragraph", "listitem"].includes(node.role) && node.name) return [2];
  if (node.name || node.value || node.description) return [3];
  return [4];
}

/** Open popups and modal surfaces: where a person's attention is after they
 * open a menu, dialog, listbox or tooltip. */
const BROWSER_ATTENTION_SURFACE_ROLES = new Set([
  "dialog",
  "alertdialog",
  "menu",
  "listbox",
  "tooltip",
]);

/** Live regions announce results such as toasts, errors and status text. */
const BROWSER_LIVE_REGION_ROLES = new Set(["alert", "status", "log", "marquee", "timer"]);

/** Site-wide chrome that rarely holds what a task is about. */
const BROWSER_PAGE_CHROME_ROLES = new Set(["navigation", "banner", "contentinfo"]);

/** A focus group never grows past a landmark or the document. */
const BROWSER_FOCUS_GROUP_STOP_ROLES = new Set([
  "main",
  "navigation",
  "banner",
  "contentinfo",
  "complementary",
  "region",
  "document",
  "RootWebArea",
  "WebArea",
]);

/** Regions named in the omitted-element summary. */
const BROWSER_SUMMARY_REGION_ROLES = new Set([
  "main",
  "navigation",
  "banner",
  "complementary",
  "contentinfo",
  "region",
  "search",
  "form",
  "dialog",
  "alertdialog",
  "menu",
]);

type RankedBrowserView = {
  /** Non-redundant nodes in document order. */
  visible: FlatBrowserNode[];
  rank: (flat: FlatBrowserNode) => readonly number[];
  regionOf: (flat: FlatBrowserNode) => { role: string; name?: string } | null;
};

/**
 * A dense application page has far more elements than one compact view can
 * hold. Document order puts site navigation and the top of a long grid first,
 * while the menu, dialog or popover a click just opened is usually rendered at
 * the end of the document, and result text (a total, a toast, an error) is not
 * a control at all. Rank by where attention is instead: open surfaces and live
 * messages, then the focused or acted-on element with its small enclosing
 * group, then the page's own content, and site chrome last.
 */
function rankBrowserView(
  flattened: readonly FlatBrowserNode[],
  anchorRefs: readonly string[],
): RankedBrowserView {
  const count = flattened.length;
  const parent = new Int32Array(count).fill(-1);
  const end = new Int32Array(count);
  const ancestors: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const depth = flattened[index]!.depth;
    while (ancestors.length > 0 && flattened[ancestors.at(-1)!]!.depth >= depth) {
      end[ancestors.pop()!] = index;
    }
    parent[index] = ancestors.at(-1) ?? -1;
    ancestors.push(index);
  }
  for (const index of ancestors) end[index] = count;

  const redundant = flattened.map(redundantAgentNode);
  const keptBefore = new Int32Array(count + 1);
  for (let index = 0; index < count; index += 1)
    keptBefore[index + 1] = keptBefore[index]! + (redundant[index] ? 0 : 1);
  const keptDescendants = (index: number): number =>
    keptBefore[end[index]!]! - keptBefore[index + 1]!;
  // An empty live region is page plumbing, not a message.
  for (let index = 0; index < count; index += 1) {
    const { node } = flattened[index]!;
    if (
      BROWSER_LIVE_REGION_ROLES.has(node.role) &&
      !node.name &&
      (node.value === undefined || node.value === null || node.value === "") &&
      keptDescendants(index) === 0
    )
      redundant[index] = true;
  }
  const subtreeSize = (index: number): number =>
    (redundant[index] ? 0 : 1) + keptDescendants(index);

  const attention = new Uint8Array(count);
  const markSubtree = (index: number) => attention.fill(1, index, end[index]!);
  for (let index = 0; index < count; index += 1) {
    const { node } = flattened[index]!;
    if (
      BROWSER_ATTENTION_SURFACE_ROLES.has(node.role) ||
      node.states.includes("modal") ||
      (BROWSER_LIVE_REGION_ROLES.has(node.role) && !redundant[index])
    )
      markSubtree(index);
  }
  const indexByRef = new Map<string, number>();
  for (let index = 0; index < count; index += 1) {
    const ref = flattened[index]!.node.ref;
    if (ref && !indexByRef.has(ref)) indexByRef.set(ref, index);
  }
  for (const ref of anchorRefs) {
    const anchor = indexByRef.get(ref);
    if (anchor === undefined) continue;
    if (subtreeSize(anchor) > BROWSER_AGENT_FOCUS_GROUP_MAX_NODES) {
      attention[anchor] = 1;
      continue;
    }
    let group = anchor;
    for (
      let next = parent[group]!;
      next >= 0 &&
      !BROWSER_FOCUS_GROUP_STOP_ROLES.has(flattened[next]!.node.role) &&
      subtreeSize(next) <= BROWSER_AGENT_FOCUS_GROUP_MAX_NODES;
      next = parent[next]!
    )
      group = next;
    markSubtree(group);
  }

  const chrome = new Uint8Array(count);
  const region = new Int32Array(count).fill(-1);
  for (let index = 0; index < count; index += 1) {
    const { node } = flattened[index]!;
    const up = parent[index]!;
    chrome[index] =
      BROWSER_PAGE_CHROME_ROLES.has(node.role) || (up >= 0 && chrome[up] === 1) ? 1 : 0;
    region[index] =
      BROWSER_SUMMARY_REGION_ROLES.has(node.role) && (node.role !== "region" || node.name)
        ? index
        : up >= 0
          ? region[up]!
          : -1;
  }

  return {
    visible: flattened.filter((_, index) => !redundant[index]),
    rank: (flat) => {
      if (attention[flat.index] === 1) return [0];
      return [chrome[flat.index] === 1 ? 2 : 1, ...browserNodeRank(flat)];
    },
    regionOf: (flat) => {
      const owner = region[flat.index]!;
      if (owner < 0) return null;
      const { node } = flattened[owner]!;
      return {
        role: node.role,
        ...(node.name ? { name: boundedAgentField(node.name, () => {}) } : {}),
      };
    },
  };
}

function omittedBrowserRegions(
  ranked: RankedBrowserView,
  shownRefs: ReadonlySet<string>,
): Array<{ role: string; name?: string; count: number }> {
  const regions = new Map<string, { role: string; name?: string; count: number }>();
  for (const flat of ranked.visible) {
    if (shownRefs.has(flat.node.ref)) continue;
    const owner = ranked.regionOf(flat) ?? { role: "page" };
    const key = `${owner.role}\0${owner.name ?? ""}`;
    const entry = regions.get(key) ?? { ...owner, count: 0 };
    entry.count += 1;
    regions.set(key, entry);
  }
  return [...regions.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, BROWSER_AGENT_MAX_OMITTED_REGIONS);
}

export function projectBrowserObservation(
  observation: z.infer<typeof BrowserObservation>,
  view: "compact",
  anchorRefs?: readonly string[],
): z.infer<typeof CompactBrowserObservation>;

export function projectBrowserObservation(
  observation: z.infer<typeof BrowserObservation>,
  view: "compact" | "full",
  anchorRefs?: readonly string[],
): z.infer<typeof BrowserAgentObservation>;

export function projectBrowserObservation(
  observation: z.infer<typeof BrowserObservation>,
  view: "compact" | "full",
  anchorRefs: readonly string[] = [],
): z.infer<typeof BrowserAgentObservation> {
  if (view === "full") return observation;
  const semantic = observation.semantic;
  const roots =
    semantic?.kind === "snapshot"
      ? semantic.roots
      : semantic?.kind === "diff"
        ? semantic.changed
        : [];
  const ranked = rankBrowserView(flattenBrowserNodes(roots), [
    ...(observation.focusedRef ? [observation.focusedRef] : []),
    ...anchorRefs,
  ]);
  const projected = selectAgentNodes(
    ranked.visible,
    BROWSER_AGENT_MAX_NODES,
    BROWSER_AGENT_MAX_NODE_BYTES,
    ranked.rank,
  );
  const omittedNodeCount = ranked.visible.length - projected.nodes.length;
  const omittedRegions =
    omittedNodeCount > 0
      ? omittedBrowserRegions(ranked, new Set(projected.nodes.map((node) => node.ref)))
      : [];
  const removedRefCount = semantic?.kind === "diff" ? semantic.removedRefs.length : 0;
  const unreadNodeCount =
    semantic?.kind === "snapshot" && semantic.incomplete ? semantic.incomplete.unreadCount : 0;
  const viewport = observation.viewport;
  const diagnostics = observation.diagnostics;
  const hasDiagnostics =
    diagnostics.consoleErrorCount > 0 ||
    diagnostics.failedRequestCount > 0 ||
    diagnostics.downloadCount > 0 ||
    diagnostics.pageErrorCount > 0;
  return {
    target: agentBrowserTarget(observation.target),
    ...(observation.frameId ? { frameId: observation.frameId } : {}),
    ...(viewport
      ? {
          viewport: {
            width: viewport.width,
            height: viewport.height,
            ...(viewport.deviceScaleFactor !== 1
              ? { deviceScaleFactor: viewport.deviceScaleFactor }
              : {}),
            ...(viewport.maxTouchPoints > 0 ? { maxTouchPoints: viewport.maxTouchPoints } : {}),
          },
        }
      : {}),
    ...(observation.focusedRef ? { focusedRef: observation.focusedRef } : {}),
    ...(observation.changedRegions.length > 0
      ? { changedRegions: observation.changedRegions }
      : {}),
    ...(hasDiagnostics ? { diagnostics } : {}),
    ...(observation.dialog ? { dialog: observation.dialog } : {}),
    ...(observation.screenshot ? { screenshot: observation.screenshot } : {}),
    ...(observation.notice ? { notice: observation.notice } : {}),
    agentView: {
      sourceKind: semantic?.kind ?? "none",
      nodes: projected.nodes,
      ...(omittedNodeCount > 0 ? { omittedNodeCount } : {}),
      ...(omittedRegions.length > 0 ? { omittedRegions } : {}),
      ...(removedRefCount > 0 ? { removedRefCount } : {}),
      ...(projected.clippedFieldCount > 0
        ? { clippedFieldCount: projected.clippedFieldCount }
        : {}),
      ...(unreadNodeCount > 0 ? { unreadNodeCount } : {}),
    },
  };
}

export function agentBrowserTarget(
  target: z.infer<typeof BrowserTarget>,
): z.infer<typeof AgentBrowserTarget> {
  return {
    id: target.id,
    kind: target.kind,
    title: target.title,
    url: target.url,
    selected: target.selected,
    controllerGeneration: target.controllerGeneration,
    targetGeneration: target.targetGeneration,
    documentGeneration: target.documentGeneration,
  };
}
