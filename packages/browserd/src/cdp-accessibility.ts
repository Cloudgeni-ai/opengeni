import { createHash } from "node:crypto";
import {
  INTERACTION_MAX_SEMANTIC_NODES,
  type InteractionSemanticNodeValue,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import type { ProtectedReason } from "./page-protection";

type CdpAxValue = {
  value?: unknown;
};

export type CdpAxNode = {
  /** Driver-discovered DOM protection, never supplied by the page. */
  protectedReason?: ProtectedReason;
  nodeId?: unknown;
  ignored?: unknown;
  ignoredReasons?: unknown;
  role?: CdpAxValue;
  name?: CdpAxValue & { sources?: unknown };
  description?: CdpAxValue;
  value?: CdpAxValue;
  properties?: unknown;
  parentId?: unknown;
  childIds?: unknown;
  backendDOMNodeId?: unknown;
  frameId?: unknown;
  /** Set by the driver, never by Chromium: content the page hides from
   * assistive technology with aria-hidden while a person can see and press
   * it (an open menu), with the role and name read from the page. */
  revealed?: boolean;
};

/** Why a page element's value and text are withheld: a password or one-time
 * code, payment details, or an explicitly private (or hidden) field. */
export type CdpProtectedReason = ProtectedReason;

export type CdpAccessibilityEntry = {
  ref: string;
  nodeId: string;
  parentNodeId: string | null;
  backendDOMNodeId: number | null;
  frameId: string | null;
  role: string;
  name: string | null;
  states: string[];
  actions: string[];
  nameSources: string[];
  /** Set when the node is or sits in a protected element: its value, and
   * any text of its own, are withheld. */
  protectedReason?: CdpProtectedReason | null;
  /** Set when protected text was taken out of the node's name. */
  nameWithheld?: boolean;
  /** See CdpAxNode.revealed. */
  revealed?: true;
};

export type CdpAccessibilitySnapshot = {
  roots: InteractionSemanticNodeValue[];
  nodeCount: number;
  focusedRef: string | null;
  entries: CdpAccessibilityEntry[];
  entriesByRef: Map<string, CdpAccessibilityEntry>;
  entriesByNodeId: Map<string, CdpAccessibilityEntry>;
  /** Raw parent links, including ignored nodes that have no entry. */
  rawParentByNodeId?: ReadonlyMap<string, string>;
  /** Set when the tree was read within a node budget (a page too large to
   * read whole): the listed nodes are real, and at least unreadCount more
   * were left unread. */
  incomplete?: { reason: "node_budget"; unreadCount: number };
};

/** A whole accessibility tree larger than one observation may hold. */
export class CdpAccessibilityTreeTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CdpAccessibilityTreeTooLargeError";
  }
}

/** AX ids and their relationships are scoped to one frame tree. Prefix them
 * before combining independently fetched frame trees into one observation. */
export function namespaceCdpAccessibilityFrame(
  frameId: string,
  nodes: readonly CdpAxNode[],
  frameDocumentGeneration = frameId,
): CdpAxNode[] {
  const prefix = (value: string): string => `${frameDocumentGeneration}\0${value}`;
  return nodes.map((node) => ({
    ...node,
    ...(typeof node.nodeId === "string" ? { nodeId: prefix(node.nodeId) } : {}),
    ...(typeof node.parentId === "string" ? { parentId: prefix(node.parentId) } : {}),
    ...(Array.isArray(node.childIds)
      ? {
          childIds: node.childIds.map((childId) =>
            typeof childId === "string" ? prefix(childId) : childId,
          ),
        }
      : {}),
    frameId: typeof node.frameId === "string" ? node.frameId : frameId,
  }));
}

/** One element or text node of content hidden with aria-hidden that a person
 * can see, with what the page gives it, in document order (a parent before
 * its children). `parent` is the index of its parent in that order, -1 for
 * the outermost hidden element, whose `ancestors` (nearest first) say where
 * it goes when Chromium left it out. */
export type PageRevealedNode = {
  backendNodeId: number;
  role: string;
  name: string;
  properties: unknown[];
  parent: number;
  ancestors: number[];
};

/** What the driver read from a frame's page about what a person sees: hidden
 * content to reveal (null where a node could not be identified). */
export type PageAccessibilityFacts = {
  revealed: Array<PageRevealedNode | null>;
};

/**
 * A frame's accessibility nodes with page facts applied. A revealed node that
 * Chromium ignored for aria-hidden takes the page's role and name; one it left
 * out (it drops what an aria-hidden element holds) is added under its parent,
 * with the id Chromium gives a DOM-backed node, so its ref is the same as if
 * Chromium had listed it. A hidden root whose ancestors are all missing is
 * left out.
 */
export function withPageAccessibilityFacts(
  nodes: readonly CdpAxNode[],
  frameId: string,
  facts: PageAccessibilityFacts,
): CdpAxNode[] {
  if (facts.revealed.length === 0) return [...nodes];
  const result = [...nodes];
  const byBackend = new Map<number, number>();
  const byId = new Map<string, number>();
  let prefix: string | null = null;
  for (const [index, node] of result.entries()) {
    if (typeof node.nodeId === "string") byId.set(node.nodeId, index);
    if (node.frameId !== frameId || typeof node.backendDOMNodeId !== "number") continue;
    byBackend.set(node.backendDOMNodeId, index);
    // A DOM-backed node's id is its backend node id under the frame's prefix.
    const suffix = `\0${node.backendDOMNodeId}`;
    if (prefix === null && typeof node.nodeId === "string" && node.nodeId.endsWith(suffix))
      prefix = node.nodeId.slice(0, -String(node.backendDOMNodeId).length);
  }
  if (prefix === null) return result;
  const placed: Array<string | null> = [];
  for (const fact of facts.revealed) {
    if (fact === null) {
      placed.push(null);
      continue;
    }
    let parentId: string | null = null;
    if (fact.parent >= 0) parentId = placed[fact.parent] ?? null;
    else
      for (const ancestor of fact.ancestors) {
        const index = byBackend.get(ancestor);
        if (index !== undefined && typeof result[index]!.nodeId === "string") {
          parentId = result[index]!.nodeId as string;
          break;
        }
      }
    const known = byBackend.get(fact.backendNodeId);
    if (known !== undefined) {
      const node = result[known]!;
      if (hiddenByAriaNode(node))
        result[known] = {
          ...node,
          ignored: false,
          role: { value: fact.role },
          name: { value: fact.name },
          properties: fact.properties,
          revealed: true,
        };
      placed.push(typeof node.nodeId === "string" ? node.nodeId : null);
      continue;
    }
    if (parentId === null) {
      placed.push(null);
      continue;
    }
    const nodeId = `${prefix}${fact.backendNodeId}`;
    const parentIndex = byId.get(parentId);
    if (parentIndex === undefined || byId.has(nodeId)) {
      placed.push(null);
      continue;
    }
    const parent = result[parentIndex]!;
    result[parentIndex] = {
      ...parent,
      childIds: [...(Array.isArray(parent.childIds) ? parent.childIds : []), nodeId],
    };
    byBackend.set(fact.backendNodeId, result.length);
    byId.set(nodeId, result.length);
    result.push({
      nodeId,
      ignored: false,
      role: { value: fact.role },
      name: { value: fact.name },
      properties: fact.properties,
      parentId,
      childIds: [],
      backendDOMNodeId: fact.backendNodeId,
      frameId,
      revealed: true,
    });
    placed.push(nodeId);
  }
  return result;
}

/** An accessibility node Chromium ignores because of aria-hidden. */
export function hiddenByAriaNode(node: CdpAxNode): boolean {
  return (
    node.ignored === true &&
    Array.isArray(node.ignoredReasons) &&
    node.ignoredReasons.some(
      (reason: unknown) =>
        isRecord(reason) &&
        (reason.name === "ariaHiddenElement" || reason.name === "ariaHiddenSubtree"),
    )
  );
}

export function normalizeCdpAccessibilityTree(options: {
  nodes: readonly CdpAxNode[];
  controllerGeneration: string;
  targetId: string;
  documentGeneration: string;
  /** Nodes known to exist but left unread by a bounded read. */
  unreadCount?: number;
}): CdpAccessibilitySnapshot {
  if (options.nodes.length > INTERACTION_MAX_SEMANTIC_NODES * 4) {
    throw new CdpAccessibilityTreeTooLargeError(
      "CDP accessibility tree exceeds its bounded input envelope",
    );
  }
  const rawById = new Map<string, CdpAxNode>();
  for (const node of options.nodes) {
    if (typeof node.nodeId === "string") rawById.set(node.nodeId, node);
  }
  // A DOM-backed node's id is its DOM node id, stable for the document's
  // life. A node with no DOM node (CSS generated text) gets a fresh negative
  // id whenever Chromium rebuilds its accessibility tree, which the driver
  // does on every read. Its ref therefore comes from its place in the tree:
  // the nearest DOM-backed ancestor and its position among that parent's
  // other DOM-less children, so it stays the same across rebuilds.
  const refKeys = new Map<string, string>();
  const positions = new Map<string, number>();
  const positionedParents = new Set<string>();
  const refKey = (nodeId: string, depth = 0): string => {
    const known = refKeys.get(nodeId);
    if (known !== undefined) return known;
    const node = rawById.get(nodeId);
    let key = nodeId;
    if (node && finitePositiveInteger(node.backendDOMNodeId) === null && depth < 64) {
      const parentId = typeof node.parentId === "string" ? node.parentId : null;
      const parent = parentId === null ? undefined : rawById.get(parentId);
      if (parentId !== null && parent) {
        if (!positionedParents.has(parentId)) {
          positionedParents.add(parentId);
          let position = 0;
          for (const childId of childIds(parent)) {
            const child = rawById.get(childId);
            if (child && finitePositiveInteger(child.backendDOMNodeId) === null)
              positions.set(childId, position++);
          }
        }
        key = `${refKey(parentId, depth + 1)}\0${roleValue(node)}\0${positions.get(nodeId) ?? -1}`;
      }
    }
    refKeys.set(nodeId, key);
    return key;
  };
  const protection = protectedContent(rawById);
  const entriesByNodeId = new Map<string, CdpAccessibilityEntry>();
  const usedRefs = new Set<string>();
  for (const [nodeId, node] of rawById) {
    if (node.ignored === true || roleValue(node) === "InlineTextBox") continue;
    const role = normalizedRole(roleValue(node));
    const fullName = accessibleStringValue(node.name) || null;
    const protectedReason = protection?.reasons.get(nodeId) ?? null;
    const name =
      protection && fullName !== null ? protection.shownName(nodeId, node, role) : fullName;
    const states = propertyStates(node.properties, node.value?.value).filter(
      (state) => protectedReason === null || !PROTECTED_STATE.test(state),
    );
    const backendDOMNodeId = finitePositiveInteger(node.backendDOMNodeId);
    const ref = semanticRef(
      {
        controllerGeneration: options.controllerGeneration,
        targetId: options.targetId,
        documentGeneration: options.documentGeneration,
        frameId: typeof node.frameId === "string" ? node.frameId : null,
        nodeId: refKey(nodeId),
        backendDOMNodeId,
      },
      usedRefs,
    );
    usedRefs.add(ref);
    entriesByNodeId.set(nodeId, {
      ref,
      nodeId,
      parentNodeId: typeof node.parentId === "string" ? node.parentId : null,
      backendDOMNodeId,
      frameId: typeof node.frameId === "string" ? node.frameId : null,
      role,
      name,
      states,
      actions: actionsForRole(role, states, backendDOMNodeId !== null),
      nameSources: nameSourceTokens(node.name?.sources),
      ...(protectedReason ? { protectedReason } : {}),
      ...(name !== fullName ? { nameWithheld: true } : {}),
      ...(node.revealed === true ? { revealed: true as const } : {}),
    });
  }
  // The spin buttons of a native date/time input edit one part each and do
  // not take text. Fill belongs to the input, which accepts a whole value.
  for (const entry of entriesByNodeId.values()) {
    if (entry.role !== "spinbutton" || !entry.actions.includes("fill")) continue;
    let parentId = entry.parentNodeId;
    for (let depth = 0; depth < 4 && parentId; depth++) {
      const parent = rawById.get(parentId);
      if (!parent) break;
      if (NATIVE_DATE_TIME_ROLES.has(roleValue(parent))) {
        entry.actions = entry.actions.filter((action) => action !== "fill");
        break;
      }
      parentId = typeof parent.parentId === "string" ? parent.parentId : null;
    }
  }

  const roots: InteractionSemanticNodeValue[] = [];
  let focusedRef: string | null = null;
  let nodeCount = 0;
  const visiting = new Set<string>();
  const emitted = new Set<string>();
  const suppressed = new Set<string>();
  const suppressSubtree = (nodeId: string): void => {
    if (suppressed.has(nodeId)) return;
    suppressed.add(nodeId);
    const raw = rawById.get(nodeId);
    if (raw) for (const childId of childIds(raw)) suppressSubtree(childId);
  };
  for (const [nodeId, entry] of entriesByNodeId) {
    const raw = rawById.get(nodeId);
    if (!raw) continue;
    // A protected field shows as present and fillable, nothing of what it
    // holds: a select's options and a date input's parts stay out.
    if (entry.protectedReason && PROTECTED_FIELD_ROLES.has(roleValue(raw))) {
      for (const childId of childIds(raw)) suppressSubtree(childId);
      continue;
    }
    if (!isEditableControlRole(entry.role)) continue;
    // A native select's options are what an agent chooses from, so a short
    // option list stays visible under its non-editable combobox. Long lists
    // (countries, time zones) stay collapsed; select takes the label anyway.
    if (entry.role === "combobox" && !entry.states.some((state) => state.startsWith("editable"))) {
      const optionCount = countOptions(rawById, nodeId, VISIBLE_SELECT_OPTIONS_MAX + 1);
      if (optionCount > 0 && optionCount <= VISIBLE_SELECT_OPTIONS_MAX) continue;
    }
    for (const childId of childIds(raw)) suppressSubtree(childId);
  }

  const visit = (nodeId: string): InteractionSemanticNodeValue[] => {
    if (suppressed.has(nodeId) || visiting.has(nodeId) || emitted.has(nodeId)) return [];
    const raw = rawById.get(nodeId);
    if (!raw) return [];
    visiting.add(nodeId);
    const entry = entriesByNodeId.get(nodeId);
    const children = childIds(raw).flatMap(visit);
    visiting.delete(nodeId);
    if (!entry) return children;
    emitted.add(nodeId);
    nodeCount += 1;
    if (nodeCount > INTERACTION_MAX_SEMANTIC_NODES) {
      throw new CdpAccessibilityTreeTooLargeError(
        "CDP accessibility tree exceeds its semantic-node bound",
      );
    }
    // Children are visited first. Chromium marks the document AND its focused
    // control focused; a later ancestor must not replace that exact control.
    if (entry.states.includes("focused") && focusedRef === null) focusedRef = entry.ref;
    const description = protection
      ? protection.shownDescription(nodeId, raw)
      : accessibleStringValue(raw.description);
    // Pages can compute accessible names from arbitrarily long text (a whole
    // table cell or <pre> block). Clip to the semantic-node contract so one
    // long node cannot make the entire observation invalid.
    const semantic: InteractionSemanticNodeValue = {
      ref: entry.ref,
      role: entry.role,
      ...(entry.name !== null ? { name: entry.name.slice(0, SEMANTIC_TEXT_MAX_CHARS) } : {}),
      ...(description ? { description: description.slice(0, SEMANTIC_TEXT_MAX_CHARS) } : {}),
      ...(entry.protectedReason
        ? withheldValue(raw, entry.protectedReason)
        : safeValue(raw, entry.role)),
      states: entry.states,
      actions: entry.actions,
      ...(children.length > 0 ? { children } : {}),
    };
    return [semantic];
  };

  for (const [nodeId, node] of rawById) {
    if (typeof node.parentId !== "string" || !rawById.has(node.parentId)) {
      roots.push(...visit(nodeId));
    }
  }
  for (const nodeId of rawById.keys()) roots.push(...visit(nodeId));

  const entries = [...entriesByNodeId.values()].filter((entry) => !suppressed.has(entry.nodeId));
  const unreadCount = Math.min(options.unreadCount ?? 0, 1_000_000);
  return {
    roots,
    nodeCount,
    focusedRef,
    entries,
    entriesByRef: new Map(entries.map((entry) => [entry.ref, entry])),
    entriesByNodeId: new Map(entries.map((entry) => [entry.nodeId, entry])),
    rawParentByNodeId: new Map(
      [...rawById].flatMap(([nodeId, node]) =>
        typeof node.parentId === "string" ? [[nodeId, node.parentId] as const] : [],
      ),
    ),
    ...(unreadCount > 0 ? { incomplete: { reason: "node_budget" as const, unreadCount } } : {}),
  };
}

/** Accessibility roles that frame where an element sits on the page. */
const CONTAINER_ROLES = new Set([
  "alertdialog",
  "banner",
  "complementary",
  "contentinfo",
  "dialog",
  "form",
  "main",
  "menu",
  "menubar",
  "navigation",
  "region",
  "search",
  "toolbar",
]);

/** Nearest dialog, landmark, menu or toolbar ancestor of an entry. */
export function accessibilityContainer(
  snapshot: Pick<CdpAccessibilitySnapshot, "entriesByNodeId" | "rawParentByNodeId">,
  nodeId: string,
): CdpAccessibilityEntry | null {
  const visited = new Set<string>([nodeId]);
  let parentId =
    snapshot.entriesByNodeId.get(nodeId)?.parentNodeId ??
    snapshot.rawParentByNodeId?.get(nodeId) ??
    null;
  while (parentId !== null && !visited.has(parentId)) {
    visited.add(parentId);
    const ancestor = snapshot.entriesByNodeId.get(parentId);
    if (ancestor && CONTAINER_ROLES.has(ancestor.role)) return ancestor;
    parentId = ancestor?.parentNodeId ?? snapshot.rawParentByNodeId?.get(parentId) ?? null;
  }
  return null;
}

const EDITABLE_VALUE_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);

/** Roles of a form field: a protected one keeps its label, so it can be found
 * and filled, while what it holds is withheld. */
const PROTECTED_FIELD_ROLES: ReadonlySet<string> = new Set([
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "spinbutton",
  "slider",
  "checkbox",
  "radio",
  "switch",
  "Date",
  "DateTime",
  "InputTime",
]);

/** States that tell what a protected node holds (a link's address too). */
const PROTECTED_STATE = /^(?:checked|pressed|selected|valuetext|url)(?:=|$)/u;

/** A protected node shows that it holds something, never what: a field with
 * a value, or a piece of text. */
function withheldValue(
  node: CdpAxNode,
  reason: CdpProtectedReason,
): { value?: { redacted: true; reason: CdpProtectedReason } } {
  const raw = node.value?.value;
  const holds =
    (typeof raw === "number" && Number.isFinite(raw)) ||
    stringValue(node.value) !== "" ||
    (roleValue(node) === "StaticText" && accessibleStringValue(node.name) !== "");
  return holds ? { value: { redacted: true, reason } } : {};
}

/**
 * Which nodes of a tree are, or sit in, an element the driver marked
 * protected, and the name each node may show. A protected node other than a
 * form field shows no name. Any other name that Chromium computed from text
 * that includes protected text (a button's contents, the label an
 * aria-labelledby or a wrapping label names) is computed again from the
 * public text alone. Null when the tree holds nothing protected.
 */
function protectedContent(rawById: ReadonlyMap<string, CdpAxNode>): {
  reasons: ReadonlyMap<string, CdpProtectedReason>;
  shownName(nodeId: string, node: CdpAxNode, role: string): string | null;
  shownDescription(nodeId: string, node: CdpAxNode): string;
} | null {
  const reasons = new Map<string, CdpProtectedReason>();
  const pending: Array<[string, CdpProtectedReason]> = [];
  for (const [nodeId, node] of rawById) {
    if (node.protectedReason) pending.push([nodeId, node.protectedReason]);
  }
  if (pending.length === 0) return null;
  while (pending.length > 0) {
    const [nodeId, reason] = pending.pop()!;
    if (reasons.has(nodeId)) continue;
    reasons.set(nodeId, reason);
    for (const childId of childIds(rawById.get(nodeId) ?? {})) {
      if (!reasons.has(childId))
        pending.push([childId, rawById.get(childId)?.protectedReason ?? reason]);
    }
  }
  const byBackendNode = new Map<string, string>();
  for (const [nodeId, node] of rawById) {
    const backendNodeId = finitePositiveInteger(node.backendDOMNodeId);
    if (backendNodeId !== null)
      byBackendNode.set(`${String(node.frameId)}\0${backendNodeId}`, nodeId);
  }
  // Whether a subtree holds protected text, leaving out the node a name is
  // for (a wrapping label holds its own field).
  const holdsProtected = (rootId: string, excludedId: string | null): boolean => {
    const stack = [rootId];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (id === excludedId || seen.has(id)) continue;
      seen.add(id);
      if (reasons.has(id)) return true;
      stack.push(...childIds(rawById.get(id) ?? {}));
    }
    return false;
  };
  // Whether a subtree was read whole: a partial or budgeted read can leave
  // out nodes, and a name taken from them cannot be shown to hold no
  // protected text. The field itself is left out (a name never includes what
  // it holds), and so are a text node's own parts.
  const readWhole = (rootId: string, excludedId: string): boolean => {
    const stack = [rootId];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (id === excludedId || seen.has(id)) continue;
      seen.add(id);
      const node = rawById.get(id);
      if (!node) return false;
      if (roleValue(node) !== "StaticText") stack.push(...childIds(node));
    }
    return true;
  };
  // A subtree's public text, in order.
  const publicText = (rootId: string, excludedId: string | null, parts: string[]): void => {
    if (rootId === excludedId || reasons.has(rootId)) return;
    const node = rawById.get(rootId);
    if (!node) return;
    if (roleValue(node) === "StaticText") {
      const text = accessibleStringValue(node.name);
      if (text) parts.push(text);
      return;
    }
    for (const childId of childIds(node)) publicText(childId, excludedId, parts);
  };
  return {
    reasons,
    shownName(nodeId, node, role) {
      const name = accessibleStringValue(node.name) || null;
      if (name === null) return null;
      if (reasons.has(nodeId) && !PROTECTED_FIELD_ROLES.has(role)) return null;
      const source = nameSource(node.name?.sources);
      if (!source) return name;
      const relatedBackendIds = relatedBackendNodeIds(source);
      const related = relatedBackendIds.flatMap((backendNodeId) => {
        const relatedId = byBackendNode.get(`${String(node.frameId)}\0${backendNodeId}`);
        return relatedId === undefined ? [] : [relatedId];
      });
      const fromContents = source.type === "contents";
      // A protected field keeps its label only when the label was read whole.
      if (
        reasons.has(nodeId) &&
        (related.length !== relatedBackendIds.length ||
          !(fromContents
            ? readWhole(nodeId, "")
            : related.every((relatedId) => readWhole(relatedId, nodeId))))
      ) {
        return null;
      }
      const tainted = fromContents
        ? holdsProtected(nodeId, null)
        : related.some((relatedId) => holdsProtected(relatedId, nodeId));
      if (!tainted) return name;
      const parts: string[] = [];
      if (fromContents) publicText(nodeId, null, parts);
      else for (const relatedId of related) publicText(relatedId, nodeId, parts);
      return parts.join(" ").replace(/\s+/gu, " ").trim() || null;
    },
    shownDescription(nodeId, node) {
      const description = accessibleStringValue(node.description);
      if (!description) return "";
      // A protected node's description is withheld with its text.
      if (reasons.has(nodeId)) return "";
      // One taken from protected text (aria-describedby) is computed again
      // from the public text it names.
      const related = describedByBackendNodeIds(node.properties).flatMap((backendNodeId) => {
        const relatedId = byBackendNode.get(`${String(node.frameId)}\0${backendNodeId}`);
        return relatedId === undefined ? [] : [relatedId];
      });
      if (!related.some((relatedId) => holdsProtected(relatedId, nodeId))) return description;
      const parts: string[] = [];
      for (const relatedId of related) publicText(relatedId, nodeId, parts);
      return parts.join(" ").replace(/\s+/gu, " ").trim();
    },
  };
}

/** The elements aria-describedby names, which a description is taken from. */
function describedByBackendNodeIds(properties: unknown): number[] {
  if (!Array.isArray(properties)) return [];
  const property = properties.find(
    (candidate) => isRecord(candidate) && candidate.name === "describedby",
  );
  return isRecord(property) ? relatedBackendNodeIds({ value: property.value }) : [];
}

/** The source Chromium took a node's name from: the first one listed with a
 * value that a higher-priority source did not supersede. */
function nameSource(sources: unknown): Record<string, unknown> | null {
  if (!Array.isArray(sources)) return null;
  for (const source of sources) {
    if (!isRecord(source) || source.superseded === true) continue;
    if (isRecord(source.value) && source.value.value !== undefined && source.value.value !== "")
      return source;
  }
  return null;
}

/** The DOM nodes a node's name was taken from (aria-labelledby, a label). */
export function nameRelatedBackendNodeIds(node: CdpAxNode): number[] {
  const source = nameSource(node.name?.sources);
  return source ? relatedBackendNodeIds(source) : [];
}

/** The elements a name source took its text from (aria-labelledby, a label). */
function relatedBackendNodeIds(source: Record<string, unknown>): number[] {
  const ids: number[] = [];
  for (const key of ["value", "attributeValue", "nativeSourceValue"]) {
    const value = source[key];
    if (!isRecord(value) || !Array.isArray(value.relatedNodes)) continue;
    for (const related of value.relatedNodes) {
      const backendNodeId = isRecord(related)
        ? finitePositiveInteger(related.backendDOMNodeId)
        : null;
      if (backendNodeId !== null) ids.push(backendNodeId);
    }
  }
  return ids;
}

function safeValue(
  node: CdpAxNode,
  role: string,
): { value?: string | { redacted: true; reason: ProtectedReason } } {
  // Sliders, progress bars and meters report a number.
  const raw = node.value?.value;
  const value =
    typeof raw === "number" && Number.isFinite(raw) ? numericText(raw) : stringValue(node.value);
  if (!value) return {};
  // Chromium exposes a password field's value as one mask character per
  // character typed. Report it as redacted rather than as dots. Other form
  // field values are shown, as on screen: the agent needs them to read drafts
  // and prefilled forms and to check what it typed, including values it typed
  // from a secret reference. Only fields that standard markup marks private
  // (see page-protection.ts) are withheld.
  if (EDITABLE_VALUE_ROLES.has(role) && /^[\u2022\u25CF*]+$/u.test(value)) {
    return { value: { redacted: true, reason: "password" } };
  }
  return { value: value.slice(0, SEMANTIC_VALUE_MAX_CHARS) };
}

/** Contract bounds for semantic node name/description and value. */
const SEMANTIC_TEXT_MAX_CHARS = 8_192;
const SEMANTIC_VALUE_MAX_CHARS = 32_768;

function isEditableControlRole(role: string): boolean {
  return ["textbox", "searchbox", "combobox", "spinbutton"].includes(role);
}

/** Most options a collapsed select may show in an observation. */
const VISIBLE_SELECT_OPTIONS_MAX = 25;

/** Counts option descendants of a node, stopping once `limit` is reached. */
function countOptions(
  rawById: ReadonlyMap<string, CdpAxNode>,
  nodeId: string,
  limit: number,
): number {
  let count = 0;
  const pending = [...childIds(rawById.get(nodeId) ?? {})];
  const seen = new Set<string>();
  while (pending.length > 0 && count < limit) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const node = rawById.get(id);
    if (!node) continue;
    if (roleValue(node) === "option" || roleValue(node) === "MenuListOption") count += 1;
    pending.push(...childIds(node));
  }
  return count;
}

/** Chromium's roles for native date, time, month, week and datetime-local inputs. */
const NATIVE_DATE_TIME_ROLES: ReadonlySet<string> = new Set(["Date", "DateTime", "InputTime"]);

/**
 * A node's ref: `e` (DOM-backed element) or `a` (accessibility-only node)
 * plus 8 hex digits of a digest scoped to the exact controller, tab, document
 * and frame, so a ref from another document is never reused. Refs are what
 * the model reads on every observed line, so they stay short. Should two
 * nodes of one snapshot share the short form, the later one keeps the full
 * 16-digit digest instead.
 */
export function semanticRef(
  options: {
    controllerGeneration: string;
    targetId: string;
    documentGeneration: string;
    frameId: string | null;
    nodeId: string;
    backendDOMNodeId: number | null;
  },
  usedRefs: ReadonlySet<string>,
): string {
  const kind = options.backendDOMNodeId === null ? "a" : "e";
  const digest = createHash("sha256")
    .update(
      [
        options.controllerGeneration,
        options.targetId,
        options.documentGeneration,
        options.frameId ?? "",
        options.nodeId,
        options.backendDOMNodeId === null ? "" : String(options.backendDOMNodeId),
      ].join("\0"),
    )
    .digest("hex")
    .slice(0, 16);
  const short = `${kind}${digest.slice(0, 8)}`;
  return usedRefs.has(short) ? `${kind}${digest}` : short;
}

/**
 * Chromium keeps these values as 32-bit floats, so a slider at 0.3 arrives
 * as 0.30000001192092896. Print the shortest number that is the same float.
 */
function numericText(value: number): string {
  if (Number.isInteger(value) || Math.fround(value) !== value) return String(value);
  for (let digits = 1; digits <= 9; digits++) {
    const shortest = Number(value.toPrecision(digits));
    if (Math.fround(shortest) === value) return String(shortest);
  }
  return String(value);
}

function propertyStates(properties: unknown, numericValue: unknown = undefined): string[] {
  if (!Array.isArray(properties)) return [];
  const states: string[] = [];
  for (const property of properties) {
    if (!isRecord(property) || typeof property.name !== "string" || !isRecord(property.value)) {
      continue;
    }
    const value = property.value.value;
    // An empty property (the value text of a slider without one) says nothing.
    if (value === "") continue;
    // A slider's value text that repeats its value adds nothing to the value.
    if (
      property.name === "valuetext" &&
      typeof numericValue === "number" &&
      Number.isFinite(numericValue) &&
      String(value) === numericText(numericValue)
    )
      continue;
    if (value === true || value === "true") states.push(boundedState(property.name));
    else if (value !== false && value !== undefined && value !== null && value !== "false") {
      states.push(boundedState(`${property.name}=${String(value)}`));
    }
    if (states.length === 64) break;
  }
  return states;
}

/** The longest state entry InteractionSemanticNode accepts. */
const STATE_MAX_CHARS = 128;

/** A state within STATE_MAX_CHARS. One cut to fit ends in "…", so a long
 * value (a link's or page's url) never reads as the complete value. */
function boundedState(state: string): string {
  return state.length <= STATE_MAX_CHARS ? state : `${state.slice(0, STATE_MAX_CHARS - 1)}…`;
}

function nameSourceTokens(sources: unknown): string[] {
  if (!Array.isArray(sources)) return [];
  const tokens = new Set<string>();
  for (const source of sources) {
    if (!isRecord(source) || source.superseded === true) continue;
    if (typeof source.attribute === "string") tokens.add(`attribute:${source.attribute}`);
    if (typeof source.nativeSource === "string") tokens.add(`native:${source.nativeSource}`);
    if (typeof source.type === "string") tokens.add(`type:${source.type}`);
  }
  return [...tokens].slice(0, 32);
}

function actionsForRole(
  role: string,
  states: readonly string[],
  hasBackendNode: boolean,
): string[] {
  if (!hasBackendNode || states.includes("disabled")) return [];
  if (["button", "link", "menuitem", "tab"].includes(role)) return ["click"];
  if (["textbox", "searchbox", "spinbutton"].includes(role)) {
    return ["focus", "fill", "type", "press"];
  }
  if (NATIVE_DATE_TIME_ROLES.has(role)) return ["focus", "fill"];
  if (role === "slider") return ["focus", "fill", "press"];
  if (["checkbox", "radio", "switch"].includes(role)) return ["click", "check"];
  if (["combobox", "listbox"].includes(role)) return ["click", "select"];
  return [];
}

function normalizedRole(role: string): string {
  if (role === "RootWebArea" || role === "WebArea") return "document";
  if (role === "StaticText") return "text";
  return role || "generic";
}

function roleValue(node: CdpAxNode): string {
  return accessibleStringValue(node.role);
}

function accessibleStringValue(value: CdpAxValue | undefined): string {
  return stringValue(value).replace(/\s+/gu, " ").trim();
}

function stringValue(value: CdpAxValue | undefined): string {
  return typeof value?.value === "string" ? value.value : "";
}

function childIds(node: CdpAxNode): string[] {
  return Array.isArray(node.childIds)
    ? node.childIds.filter((value): value is string => typeof value === "string")
    : [];
}

function finitePositiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}
