import {
  type BrowserAction,
  type BrowserActionNote as BrowserActionNoteValue,
  type BrowserActionResolvedTarget as BrowserActionResolvedTargetValue,
  type BrowserDomReadRequest as BrowserDomReadRequestValue,
  BrowserDomReadResponse,
  type BrowserDomReadResponse as BrowserDomReadResponseValue,
  type BrowserLocator,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import { InteractionDefiniteDriverError } from "@opengeni/interaction";
import { CdpProtocolError } from "../cdp";
import {
  type CdpAccessibilityEntry,
  type CdpAccessibilitySnapshot,
  type CdpAxNode,
  accessibilityContainer,
  nameRelatedBackendNodeIds,
  namespaceCdpAccessibilityFrame,
  normalizeCdpAccessibilityTree,
} from "../cdp-accessibility";
import { NETWORK_BODY_STALL_MS, NETWORK_LONG_POLL_MS, requestLoad } from "../network-idle";
import { protectedNodeKey } from "../page-protection";
import { type AccessibilityRead, syntheticEntry } from "./accessibility-bounds";
import { DIALOG_GUIDANCE, dialogSummary, withinReadBudget } from "./action-budget";
import { VISIBLE_FUNCTION } from "./covers";
import { NODE_DISABLED_FUNCTION } from "./dropdowns";
import {
  LABEL_SUBTREE_NODES,
  LABEL_SUBTREE_READS,
  PROTECTED_CONTENT_FUNCTION,
} from "./hit-testing";
import { LOCATOR_WAIT_MS, MAX_FRAME_TREES, delay, flattenFrameTree } from "./limits";
import {
  DOM_QUERY_ATTEMPTS,
  WAIT_LOCATOR_CANDIDATE_LIMIT,
  accessibilityLocatorMatches,
  ambiguousLocatorMessage,
  boundedTargetRole,
  boundedTargetText,
  domLocatorSelector,
  redrawnReference,
  sameAccessibleName,
} from "./locators";
import { BrowserNavigation } from "./navigation";
import { DOM_READ_FUNCTION, assertSafeDomReadSelector } from "./page-text";
import { uniqueEntries } from "./tabs";
import type { TargetState } from "./types";
import { DEFAULT_ACTION_TIMEOUT_MS } from "./upload-scripts";

const NETWORK_IDLE_MS = 500;

/** Finding the element an action names, by reference or by locator. @internal */
export class BrowserElementResolver extends BrowserNavigation {
  async readDom(
    tabId: string,
    request: BrowserDomReadRequestValue,
  ): Promise<BrowserDomReadResponseValue> {
    return await withinReadBudget(() => this.readDomWithin(tabId, request));
  }

  private async readDomWithin(
    tabId: string,
    request: BrowserDomReadRequestValue,
  ): Promise<BrowserDomReadResponseValue> {
    return await this.withTarget(
      this.browserTargetIdOf(tabId),
      async (state) => {
        if (request.kind === "count") {
          assertSafeDomReadSelector(request.selector);
        } else if (request.locator.kind === "css") {
          assertSafeDomReadSelector(request.locator.selector);
        }
        if (state.dialog) {
          throw new InteractionDefiniteDriverError(
            "resource_unavailable",
            `${dialogSummary(state.dialog)} Page reads are unavailable until it is handled. ${DIALOG_GUIDANCE}`,
          );
        }
        return await this.untilDialog(
          state,
          async () => await this.readDomUnlocked(state, request),
        );
      },
      { read: true },
    );
  }

  private async readDomUnlocked(
    state: TargetState,
    request: BrowserDomReadRequestValue,
  ): Promise<BrowserDomReadResponseValue> {
    await this.refreshFrame(state);
    this.assertReadGenerations(request, state);
    let result: Record<string, unknown>;
    if (request.kind === "count") {
      const count = await this.domSelectorCount(state, request.selector);
      result = { kind: "count", count, truncated: false };
    } else {
      const entry = await this.resolveLocator(state, request.locator);
      const value = await this.callOnNode(
        state,
        entry.backendDOMNodeId,
        DOM_READ_FUNCTION,
        [
          { value: request.maxChars ?? 4_096 },
          { value: request.attributes ?? [] },
          { value: false },
          { value: request.offset ?? 0 },
        ],
        { isolatedFrameId: entry.frameId ?? state.frame.id },
      );
      if (!isRecord(value) || value.ok !== true) {
        throw new InteractionDefiniteDriverError(
          "locator_not_found",
          "browser DOM element is no longer available",
        );
      }
      result = {
        kind: "element",
        count: 1,
        text: value.text,
        value: value.value,
        attributes: value.attributes,
        redacted: value.redacted,
        truncated: value.truncated,
      };
    }
    await this.refreshFrame(state);
    this.assertReadGenerations(request, state);
    return BrowserDomReadResponse.parse({ ...this.targetStateFrom(state), ...result });
  }

  private async domSelectorCount(state: TargetState, selector: string): Promise<number> {
    return (await this.domMatchNodeIds(state, selector)).length;
  }

  /** Resolve a locator an action is about to act on and, when the command is
   * traced, record which element it resolved to before any input is sent. */
  /**
   * The element an action acts on, once it can take the action. A role, label,
   * text, placeholder, test id or CSS locator waits for its element to appear,
   * as after a click that loads the next page or a form that renders late; an
   * input action also waits while the element is disabled, as in a form whose
   * fields stay greyed out until it loads. So a batch of steps across page
   * changes runs without an observation between them. A ref names a node the
   * caller already saw, so it does not wait to appear. The wait ends at
   * LOCATOR_WAIT_MS; the action then fails as it would have without waiting.
   * Only a later action of a batch without fenceEachAction may follow the page
   * to a new document while it waits; any other action stops with
   * document_stale before input, as its document fence requires.
   */
  protected async resolveActionLocator(
    state: TargetState,
    locator: BrowserLocator,
    options: { input?: boolean } = {},
  ): Promise<CdpAccessibilityEntry> {
    const input = options.input ?? true;
    const deadline = state.locatorDeadline ?? Date.now() + LOCATOR_WAIT_MS;
    const fence = state.locatorFollowsNavigation
      ? null
      : { document: state.documentGeneration, frame: state.frameGeneration };
    let pause = 25;
    let entry: CdpAccessibilityEntry;
    let finalAttempt = false;
    let missed = false;
    let read: AccessibilityRead = "read";
    for (;;) {
      let found: CdpAccessibilityEntry | null = null;
      const purpose: AccessibilityRead = finalAttempt ? "final" : read;
      read = "read";
      // The document this attempt reads. A match counts only if that document
      // is still the current one once the element is found.
      const document = state.documentGeneration;
      try {
        found = await this.resolveLocator(state, locator, purpose);
      } catch (error) {
        const notFound =
          error instanceof InteractionDefiniteDriverError && error.code === "locator_not_found";
        if (locator.kind === "ref" || !notFound || finalAttempt) throw error;
        // Polls may reuse Chromium's tree; "not found" is only reported from
        // a freshly built one, and the first miss looks again at once.
        if (!missed) {
          missed = true;
          read = "miss";
          continue;
        }
        if (Date.now() >= deadline) {
          finalAttempt = true;
          continue;
        }
      }
      if (
        fence &&
        (state.documentGeneration !== fence.document || state.frameGeneration !== fence.frame)
      ) {
        throw new InteractionDefiniteDriverError(
          "document_stale",
          "browser document changed while the action waited for its element",
        );
      }
      if (found && state.documentGeneration !== document) {
        // A followed navigation committed while this attempt read the page
        // it left: look for the element again in the new document.
        found = null;
      }
      if (found) {
        if (!input || Date.now() >= deadline || !(await this.nodeDisabled(state, found))) {
          entry = found;
          if (state.inputFence !== null && state.inputFence !== document) {
            // An action with two elements (a drag) needs both in one document.
            throw new InteractionDefiniteDriverError(
              "document_stale",
              "browser document changed while the action waited for its element",
            );
          }
          state.inputFence = document;
          break;
        }
      }
      await delay(pause);
      pause = Math.min(pause * 2, 200);
    }
    const current = state.actionTrace;
    if (current) {
      current.trace.record(await this.describeResolvedTarget(state, entry, current.actionIndex));
    }
    return entry;
  }

  /** Whether a resolved element is disabled, natively or with aria-disabled. */
  private async nodeDisabled(state: TargetState, entry: CdpAccessibilityEntry): Promise<boolean> {
    if (entry.nodeId !== "" && entry.states.includes("disabled")) return true;
    try {
      return (
        (await this.callOnNode(state, entry.backendDOMNodeId, NODE_DISABLED_FUNCTION, [])) === true
      );
    } catch (error) {
      // A node that went away is re-resolved on the next try.
      if (error instanceof InteractionDefiniteDriverError && error.code === "locator_not_found") {
        return true;
      }
      throw error;
    }
  }

  private async describeResolvedTarget(
    state: TargetState,
    entry: CdpAccessibilityEntry,
    actionIndex: number,
  ): Promise<BrowserActionResolvedTargetValue> {
    if (entry.nodeId !== "") {
      // Accessibility-resolved locators already carry role, name and ancestry.
      const snapshot = state.accessibility;
      const container =
        snapshot && snapshot.entriesByNodeId.has(entry.nodeId)
          ? accessibilityContainer(snapshot, entry.nodeId)
          : null;
      return {
        actionIndex,
        ref: entry.ref || null,
        role: boundedTargetRole(entry.role),
        name: boundedTargetText(entry.name),
        container: container
          ? { role: boundedTargetRole(container.role), name: boundedTargetText(container.name) }
          : null,
      };
    }
    // CSS, test id and placeholder locators resolve through the DOM. Read that
    // node and its ancestors from Chromium's accessibility tree. The read is
    // optional: an engine or frame without it reports no role or container.
    const unknown: BrowserActionResolvedTargetValue = {
      actionIndex,
      ref: null,
      role: "generic",
      name: null,
      container: null,
    };
    if (entry.backendDOMNodeId === null) return unknown;
    let response: { nodes?: unknown };
    try {
      response = await this.sendTarget(state, "Accessibility.getPartialAXTree", {
        backendNodeId: entry.backendDOMNodeId,
        fetchRelatives: true,
      });
    } catch {
      return unknown;
    }
    if (!Array.isArray(response.nodes)) return unknown;
    // Marked with the frame's protected fields, as an observation's tree is,
    // so a protected field keeps its label and never its value.
    let marked: CdpAxNode[];
    try {
      const frameId = entry.frameId ?? state.frame.id;
      const protection = await this.readPageProtection(state);
      const reasonOf = (backendNodeId: number) =>
        protection.nodes.get(protectedNodeKey(frameId, backendNodeId));
      let nodes = response.nodes as CdpAxNode[];
      if (reasonOf(entry.backendDOMNodeId)) {
        nodes = await this.withLabelSubtrees(state, frameId, nodes, entry.backendDOMNodeId);
      }
      marked = this.protectAccessibility(
        nodes.map((node) => ({ ...node, frameId: node.frameId ?? frameId })),
        protection,
      );
    } catch {
      return unknown;
    }
    let snapshot: CdpAccessibilitySnapshot;
    try {
      snapshot = normalizeCdpAccessibilityTree({
        nodes: marked,
        controllerGeneration: this.controllerGeneration,
        targetId: state.targetId,
        documentGeneration: state.documentGeneration,
      });
    } catch {
      return unknown;
    }
    const resolved = snapshot.entries.find(
      (candidate) => candidate.backendDOMNodeId === entry.backendDOMNodeId,
    );
    if (!resolved) return unknown;
    // An element that holds a protected field without being one is named by
    // its role alone: this partial tree cannot show which of its text is
    // public. A protected field itself keeps the name an observation shows
    // (its label, never its value).
    let protectedReason: unknown;
    try {
      protectedReason = await this.callOnNode(
        state,
        entry.backendDOMNodeId,
        `function() { return (${PROTECTED_CONTENT_FUNCTION})(this, null); }`,
        [],
        { isolatedFrameId: entry.frameId ?? state.frame.id },
      );
    } catch {
      return unknown;
    }
    const container = accessibilityContainer(snapshot, resolved.nodeId);
    return {
      ...unknown,
      role: boundedTargetRole(resolved.role),
      name: protectedReason && !resolved.protectedReason ? null : boundedTargetText(resolved.name),
      container: container
        ? { role: boundedTargetRole(container.role), name: boundedTargetText(container.name) }
        : null,
    };
  }

  /** A partial tree with the subtrees its target's name was taken from (a
   * label, aria-labelledby) read in, so a protected field's label can be
   * shown to hold no protected text. The read is bounded; what it leaves out
   * keeps the label hidden. */
  private async withLabelSubtrees(
    state: TargetState,
    frameId: string,
    nodes: readonly CdpAxNode[],
    backendDOMNodeId: number,
  ): Promise<CdpAxNode[]> {
    const byId = new Map<string, CdpAxNode>();
    const byBackend = new Map<number, CdpAxNode>();
    const add = (node: unknown): void => {
      if (!isRecord(node) || typeof node.nodeId !== "string" || byId.has(node.nodeId)) return;
      const axNode = node as CdpAxNode;
      byId.set(node.nodeId, axNode);
      if (typeof axNode.backendDOMNodeId === "number") {
        byBackend.set(axNode.backendDOMNodeId, axNode);
      }
    };
    for (const node of nodes) add(node);
    const target = byBackend.get(backendDOMNodeId);
    if (!target) return [...byId.values()];
    let reads = 0;
    const read = async (method: string, params: Record<string, unknown>): Promise<void> => {
      if (reads >= LABEL_SUBTREE_READS || byId.size >= LABEL_SUBTREE_NODES) return;
      reads += 1;
      const response = await this.sendTarget<{ nodes?: unknown }>(state, method, params);
      if (Array.isArray(response.nodes)) for (const node of response.nodes) add(node);
    };
    const pending: CdpAxNode[] = [];
    for (const relatedId of nameRelatedBackendNodeIds(target)) {
      if (!byBackend.has(relatedId)) {
        await read("Accessibility.getPartialAXTree", {
          backendNodeId: relatedId,
          fetchRelatives: false,
        });
      }
      const related = byBackend.get(relatedId);
      if (related) pending.push(related);
    }
    const seen = new Set<string>();
    while (pending.length > 0) {
      const node = pending.pop()!;
      const nodeId = String(node.nodeId);
      if (node === target || seen.has(nodeId)) continue;
      seen.add(nodeId);
      if (node.role?.value === "StaticText") continue;
      const childIds = Array.isArray(node.childIds) ? node.childIds.map(String) : [];
      if (childIds.some((childId) => !byId.has(childId))) {
        await read("Accessibility.getChildAXNodes", { id: nodeId, frameId });
      }
      for (const childId of childIds) {
        const child = byId.get(childId);
        if (child) pending.push(child);
      }
    }
    return [...byId.values()];
  }

  protected async resolveLocator(
    state: TargetState,
    locator: BrowserLocator,
    read: AccessibilityRead = "read",
  ): Promise<CdpAccessibilityEntry> {
    // Each resolution decides where this node's DOM and runtime calls go:
    // the page session, or the session of the cross-origin frame holding it.
    state.nodeRoute = null;
    const entry = await this.resolveLocatorInPage(state, locator, read);
    state.nodeRoute = this.oopifForFrame(state, entry.frameId);
    return entry;
  }

  private async resolveLocatorInPage(
    state: TargetState,
    locator: BrowserLocator,
    read: AccessibilityRead = "read",
  ): Promise<CdpAccessibilityEntry> {
    await this.refreshFrame(state);
    if (locator.kind === "css" || locator.kind === "test_id" || locator.kind === "placeholder") {
      const backendDOMNodeId = await this.uniqueDomMatch(state, domLocatorSelector(locator));
      return syntheticEntry(backendDOMNodeId);
    }
    // A reference already identifies one concrete node. Revalidate that node
    // against Chromium instead of reading every unrelated node before input.
    // Frame/engine cases without this exact proof retain full-tree resolution.
    // The snapshot the ref came from, while no input was sent since it was
    // read: a page that redraws after the caller's own input is a page the
    // caller has not seen.
    const previous =
      locator.kind === "ref" && state.accessibilityReadAtEffect === state.actionEffectCount
        ? state.accessibility
        : null;
    const previousDocument = state.documentGeneration;
    if (locator.kind === "ref" && this.engine === "chromium") {
      const cached = state.accessibility?.entriesByRef.get(locator.ref);
      if (cached?.backendDOMNodeId != null && cached.frameId === state.frame.id) {
        const partial = await this.resolveMainFrameReference(state, cached);
        if (partial) return partial;
      }
    }
    const accessibility = await this.refreshAccessibility(state, read);
    if (locator.kind === "ref") {
      const entry =
        accessibility.entriesByRef.get(locator.ref) ??
        (previous && state.documentGeneration === previousDocument
          ? redrawnReference(previous, accessibility, locator.ref)
          : undefined);
      if (!entry || entry.backendDOMNodeId === null) {
        throw new InteractionDefiniteDriverError(
          "locator_not_found",
          "browser element reference is stale or unavailable",
        );
      }
      return entry;
    }
    const matches = accessibilityLocatorMatches(accessibility.entries, locator);
    const needle = locator.kind === "role" ? locator.name : locator.text;
    // "Save" also matches "Save as draft". When exactly one candidate's whole
    // name is the requested text, that is the element the caller named.
    const unique =
      uniqueEntries(matches) ??
      (needle !== undefined && !locator.exact
        ? uniqueEntries(matches.filter((entry) => sameAccessibleName(entry.name, needle)))
        : null);
    if (!unique) {
      throw new InteractionDefiniteDriverError(
        matches.length === 0 ? "locator_not_found" : "locator_ambiguous",
        matches.length === 0
          ? "browser locator found no element"
          : ambiguousLocatorMessage(matches),
      );
    }
    return unique;
  }

  private async resolveMainFrameReference(
    state: TargetState,
    previous: CdpAccessibilityEntry,
  ): Promise<CdpAccessibilityEntry | null> {
    const frame = state.frame;
    let response: { nodes?: unknown };
    try {
      response = await this.sendTarget(state, "Accessibility.getPartialAXTree", {
        backendNodeId: previous.backendDOMNodeId,
        fetchRelatives: false,
      });
    } catch (error) {
      // Older CDP implementations and disappeared nodes can reject this read.
      // Full-tree resolution remains authoritative; no input has been sent.
      if (error instanceof CdpProtocolError) return null;
      throw error;
    }
    if (!Array.isArray(response.nodes)) return null;
    await this.refreshFrame(state);
    if (frame.id !== state.frame.id || frame.loaderId !== state.frame.loaderId) {
      throw new InteractionDefiniteDriverError(
        "document_stale",
        "browser document changed while resolving the element reference",
      );
    }
    // Marked as an observation's tree is, and what the snapshot withheld
    // from this node stays withheld.
    const protectedReason = previous.protectedReason ?? null;
    const nodes = this.protectAccessibility(
      (response.nodes as CdpAxNode[]).map((node) => ({
        ...node,
        frameId: node.frameId ?? frame.id,
      })),
      await this.readPageProtection(state),
    ).map((node) =>
      protectedReason &&
      !node.protectedReason &&
      node.backendDOMNodeId === previous.backendDOMNodeId
        ? { ...node, protectedReason }
        : node,
    );
    const read = normalizeCdpAccessibilityTree({
      nodes: namespaceCdpAccessibilityFrame(frame.id, nodes, `${frame.id}\0${frame.loaderId}`),
      controllerGeneration: this.controllerGeneration,
      targetId: state.targetId,
      documentGeneration: state.documentGeneration,
    }).entriesByRef.get(previous.ref);
    const current =
      read && previous.nameWithheld ? { ...read, name: previous.name, nameWithheld: true } : read;
    // Chromium's incremental tree can report a visible node as not rendered.
    // Without this proof, the rebuilt full tree decides whether the ref holds.
    return current && current.backendDOMNodeId === previous.backendDOMNodeId ? current : null;
  }

  private async uniqueDomMatch(state: TargetState, selector: string): Promise<number> {
    const nodeIds = await this.domMatchNodeIds(state, selector);
    if (nodeIds.length === 0) {
      throw new InteractionDefiniteDriverError(
        "locator_not_found",
        "browser locator found no element",
      );
    }
    if (nodeIds.length !== 1) {
      throw new InteractionDefiniteDriverError(
        "locator_ambiguous",
        "browser locator matched multiple elements",
      );
    }
    const backendNodeId = await this.describeBackendNode(state, nodeIds[0]!);
    if (backendNodeId === null) {
      throw new InteractionDefiniteDriverError(
        "locator_not_found",
        "browser locator found no element",
      );
    }
    return backendNodeId;
  }

  /**
   * The node ids `selector` matches in the current main-frame document.
   * DOM.getDocument and DOM.querySelectorAll are two calls, and a document
   * that commits between them (a navigation while a locator waits) drops the
   * root's node id. Chromium refuses that query with the same error code as
   * an invalid selector, so only a refusal of a root it still holds reports
   * the selector as invalid; a vanished root is read again from the new
   * document, whose generation the caller's fence then sees.
   */
  private async domMatchNodeIds(state: TargetState, selector: string): Promise<number[]> {
    for (let attempt = 1; ; attempt += 1) {
      const document = await this.sendTarget<{ root?: unknown }>(state, "DOM.getDocument", {
        depth: 0,
        pierce: true,
      });
      if (!isRecord(document.root) || typeof document.root.nodeId !== "number") {
        throw new Error("CDP returned an invalid DOM root");
      }
      let result: { nodeIds?: unknown };
      try {
        result = await this.sendTarget(state, "DOM.querySelectorAll", {
          nodeId: document.root.nodeId,
          selector,
        });
      } catch (error) {
        if (cdpNodeGone(error)) {
          if (attempt >= DOM_QUERY_ATTEMPTS) throw error;
          await this.refreshFrame(state);
          continue;
        }
        if (error instanceof CdpProtocolError) {
          throw new InteractionDefiniteDriverError(
            "invalid_action",
            "browser CSS selector is invalid",
          );
        }
        throw error;
      }
      if (!Array.isArray(result.nodeIds)) {
        throw new Error("CDP returned an invalid DOM query result");
      }
      return result.nodeIds.filter((value): value is number => typeof value === "number");
    }
  }

  /** A matched node's backend id, or null when its document has since gone. */
  private async describeBackendNode(state: TargetState, nodeId: number): Promise<number | null> {
    let described: { node?: unknown };
    try {
      described = await this.sendTarget<{ node?: unknown }>(state, "DOM.describeNode", {
        nodeId,
      });
    } catch (error) {
      if (cdpNodeGone(error)) return null;
      throw error;
    }
    if (!isRecord(described.node) || typeof described.node.backendNodeId !== "number") {
      throw new Error("CDP did not resolve the DOM locator");
    }
    return described.node.backendNodeId;
  }

  /**
   * Every element a locator names. A wait asks whether such an element is on
   * screen, not which one to act on, so several matches are not an error:
   * "visible" holds when any match is visible and "hidden" when none is.
   */
  private async locatorCandidates(
    state: TargetState,
    locator: BrowserLocator,
    read: AccessibilityRead,
  ): Promise<CdpAccessibilityEntry[]> {
    if (locator.kind === "ref") return [await this.resolveLocatorInPage(state, locator, read)];
    await this.refreshFrame(state);
    if (locator.kind === "css" || locator.kind === "test_id" || locator.kind === "placeholder") {
      const nodeIds = await this.domMatchNodeIds(state, domLocatorSelector(locator));
      const entries: CdpAccessibilityEntry[] = [];
      for (const nodeId of nodeIds.slice(0, WAIT_LOCATOR_CANDIDATE_LIMIT)) {
        const backendNodeId = await this.describeBackendNode(state, nodeId);
        if (backendNodeId !== null) entries.push(syntheticEntry(backendNodeId));
      }
      return entries;
    }
    const accessibility = await this.refreshAccessibility(state, read);
    const byBackend = new Map<number, CdpAccessibilityEntry>();
    for (const entry of accessibilityLocatorMatches(accessibility.entries, locator)) {
      if (entry.backendDOMNodeId !== null && !byBackend.has(entry.backendDOMNodeId)) {
        byBackend.set(entry.backendDOMNodeId, entry);
      }
    }
    return [...byBackend.values()].slice(0, WAIT_LOCATOR_CANDIDATE_LIMIT);
  }

  /** Every frame in the tab, each with the session that renders it: the
   * page's own frames and each cross-origin frame's. */
  protected async tabFrames(
    state: TargetState,
  ): Promise<Array<{ sessionId: string; frameId: string }>> {
    const sessions = [...state.oopifs.values()].map((oopif) => oopif.sessionId);
    const trees = await Promise.all(
      [state.sessionId, ...sessions].map(async (sessionId) => ({
        sessionId,
        frames: flattenFrameTree(await this.frameTree(sessionId, 2_000)),
      })),
    );
    // A cross-origin frame is listed by the session that renders it.
    const rendered = new Set(
      trees.slice(1).flatMap((tree) => tree.frames.map((frame) => frame.id)),
    );
    return trees.flatMap((tree, index) =>
      tree.frames
        .filter((frame) => index > 0 || !rendered.has(frame.id))
        .map((frame) => ({ sessionId: tree.sessionId, frameId: frame.id })),
    );
  }

  /** The frame and every frame holding it up to the page, innermost first,
   * each with the session that renders it; null when that chain cannot be
   * read. */
  protected async framesHolding(
    state: TargetState,
    frameId: string,
  ): Promise<Array<{ sessionId: string; frameId: string }> | null> {
    const connection = await this.ensureConnection();
    const frames: Array<{ sessionId: string; frameId: string }> = [];
    let oopif = this.oopifForFrame(state, frameId);
    let current = frameId;
    for (let depth = 0; depth < 8; depth += 1) {
      const sessionId = oopif?.sessionId ?? state.sessionId;
      const response = await connection.send<{ frameTree?: unknown }>(
        "Page.getFrameTree",
        {},
        { sessionId, timeoutMs: 2_000 },
      );
      const path = framePath(response.frameTree, current);
      if (path === null) return null;
      for (const id of path.frames) frames.push({ sessionId, frameId: id });
      if (!oopif) return frames;
      // A cross-origin frame's root names the frame that holds it, which
      // the session that owns its <iframe> element renders.
      if (path.parentId === null) return null;
      const parentSessionId: string = oopif.parentSessionId;
      current = path.parentId;
      oopif =
        parentSessionId === state.sessionId
          ? null
          : ([...state.oopifs.values()].find((other) => other.sessionId === parentSessionId) ??
            null);
      if (parentSessionId !== state.sessionId && oopif === null) return null;
    }
    return null;
  }

  /** The element a function run on a node returns, as a node ID, or null when
   * it returns none. */
  protected async relatedNode(
    state: TargetState,
    backendDOMNodeId: number | null,
    functionDeclaration: string,
    args: Array<{ value: unknown }>,
  ): Promise<number | null> {
    if (backendDOMNodeId === null) return null;
    const resolved = await this.sendTarget<{ object?: unknown }>(state, "DOM.resolveNode", {
      backendNodeId: backendDOMNodeId,
    });
    if (!isRecord(resolved.object) || typeof resolved.object.objectId !== "string") {
      throw new InteractionDefiniteDriverError(
        "locator_not_found",
        "browser element is no longer present",
      );
    }
    const objectIds = [resolved.object.objectId];
    try {
      const result = await this.sendActionTarget<{ result?: unknown; exceptionDetails?: unknown }>(
        state,
        "Runtime.callFunctionOn",
        {
          objectId: resolved.object.objectId,
          functionDeclaration,
          arguments: args,
          returnByValue: false,
        },
        { potentialEffect: false },
      );
      if (result.exceptionDetails) throw new Error("browser element function failed");
      if (!isRecord(result.result) || typeof result.result.objectId !== "string") return null;
      objectIds.push(result.result.objectId);
      const described = await this.sendTarget<{ node?: unknown }>(state, "DOM.describeNode", {
        objectId: result.result.objectId,
      });
      return isRecord(described.node) && typeof described.node.backendNodeId === "number"
        ? described.node.backendNodeId
        : null;
    } finally {
      for (const objectId of objectIds) {
        await this.sendTarget(state, "Runtime.releaseObject", { objectId }).catch(() => undefined);
      }
    }
  }

  protected async waitForCondition(
    state: TargetState,
    action: Extract<BrowserAction, { type: "wait" }>,
  ): Promise<void> {
    const timeoutMs = action.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    let pollMs = 0;
    let lookedFinal = false;
    let locatorPolls = 0;
    let loaded = false;
    // When a poll last saw a request still loading: one that stops counting
    // (its body stalled, or it waited too long for a response) leaves the
    // same quiet window after it as one that finished.
    let loadingSeenAt = 0;
    while (Date.now() < deadline) {
      const pollStartedAt = Date.now();
      if (action.condition === "load") {
        // An explicit load wait means the load event: images and other
        // subresources finished, unlike navigation's own interactive wait.
        if ((await this.evaluate(state, "document.readyState")) === "complete") return;
      } else if (action.condition === "network_idle") {
        if (state.networkTrackingOverflow) {
          throw new InteractionDefiniteDriverError(
            "resource_unavailable",
            "browser network tracking exceeded its bounded envelope",
            true,
          );
        }
        loaded = await this.documentReady(state);
        const now = Date.now();
        let loading = false;
        let longPolls = 0;
        let stalled = 0;
        for (const requestId of state.inflightRequests) {
          const load = requestLoad(state.requests.get(requestId), now);
          if (load === "loading") {
            loading = true;
            break;
          }
          if (load === "long_poll") longPolls += 1;
          if (load === "stalled") stalled += 1;
        }
        if (loading) loadingSeenAt = now;
        if (
          loaded &&
          !loading &&
          now - Math.max(state.lastNetworkActivityAt, loadingSeenAt) >= NETWORK_IDLE_MS
        ) {
          if (longPolls > 0) {
            state.actionTrace?.trace.record({
              actionIndex: state.actionTrace.actionIndex,
              kind: "network_busy",
              message: `page loaded; its network went quiet except for ${longPolls === 1 ? "1 request" : `${longPolls} requests`} still waiting for a response after ${formatSeconds(NETWORK_LONG_POLL_MS)} (as long polls do), so the wait ended without ${longPolls === 1 ? "it" : "them"}`,
            } satisfies BrowserActionNoteValue);
          }
          if (stalled > 0) {
            state.actionTrace?.trace.record({
              actionIndex: state.actionTrace.actionIndex,
              kind: "network_busy",
              message: `page loaded; its network went quiet except for ${stalled === 1 ? "1 response" : `${stalled} responses`} whose body has had no data for ${formatSeconds(NETWORK_BODY_STALL_MS)} (as paused streams do; more may still arrive), so the wait ended without ${stalled === 1 ? "it" : "them"}`,
            } satisfies BrowserActionNoteValue);
          }
          return;
        }
      } else if (action.locator) {
        // Polls may reuse Chromium's tree; the one after the first miss and
        // the one expected to be last before the deadline look at a freshly
        // built one, once each.
        const last: boolean = !lookedFinal && pollStartedAt + pollMs + 50 >= deadline;
        const visible = await this.locatorVisible(
          state,
          action.locator,
          last ? "final" : locatorPolls === 1 ? "miss" : "read",
        );
        if (action.condition === "visible" ? visible : !visible) return;
        lookedFinal ||= last;
        locatorPolls += 1;
        pollMs = Date.now() - pollStartedAt;
      } else {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          `${action.condition} wait requires a locator`,
        );
      }
      await delay(50);
    }
    if (
      action.locator &&
      !lookedFinal &&
      (action.condition === "visible" || action.condition === "hidden")
    ) {
      // A poll ran longer than expected and the deadline passed first: the
      // timeout is still only reported from a freshly built tree.
      const visible = await this.locatorVisible(state, action.locator, "final");
      if (action.condition === "visible" ? visible : !visible) return;
    }
    // Some live pages never go quiet: a long poll or a request the page keeps
    // open is indistinguishable from a slow fetch until it ends. A loaded page
    // is ready to use, so the wait ends here and the batch carries on, and the
    // receipt says the network never went idle rather than claim it did.
    if (action.condition === "network_idle" && loaded) {
      state.actionTrace?.trace.record({
        actionIndex: state.actionTrace.actionIndex,
        kind: "network_busy",
        message: `page loaded; its network was still busy after ${formatSeconds(timeoutMs)} (it kept requests open or kept starting new ones, as pages that poll continuously do), so the wait ended there`,
      } satisfies BrowserActionNoteValue);
      return;
    }
    const failure = new InteractionDefiniteDriverError(
      "timeout",
      "browser wait condition timed out",
      true,
    );
    // The browser answered the final probe, but the requested state never
    // arrived. A timeout thrown by the probe itself must still page.
    if (action.locator && (action.condition === "visible" || action.condition === "hidden")) {
      failure.failureReason = "locator_condition_unmet";
    }
    throw failure;
  }

  private async locatorVisible(
    state: TargetState,
    locator: BrowserLocator,
    read: AccessibilityRead = "read",
  ): Promise<boolean> {
    let candidates: CdpAccessibilityEntry[];
    try {
      candidates = await this.locatorCandidates(state, locator, read);
    } catch (error) {
      if (error instanceof InteractionDefiniteDriverError && error.code === "locator_not_found") {
        return false;
      }
      throw error;
    }
    for (const entry of candidates) {
      state.nodeRoute = this.oopifForFrame(state, entry.frameId);
      try {
        if ((await this.callOnNode(state, entry.backendDOMNodeId, VISIBLE_FUNCTION, [])) === true) {
          return true;
        }
      } catch (error) {
        // A match removed between listing and reading is simply not visible.
        if (
          !(error instanceof InteractionDefiniteDriverError && error.code === "locator_not_found")
        ) {
          throw error;
        }
      }
    }
    return false;
  }
}

/** A wait length as people say it: "30 s", or "1.5 s" below ten seconds. */
function formatSeconds(ms: number): string {
  const seconds = ms / 1_000;
  return `${seconds < 10 ? Math.round(seconds * 10) / 10 : Math.round(seconds)} s`;
}

/** In a raw CDP frame tree, the frame ids from `frameId` up to the tree's
 * root, and the id of the frame the root names as its parent (a
 * cross-origin frame's, rendered by another session); null when the frame
 * is not in the tree. */
function framePath(
  tree: unknown,
  frameId: string,
): { frames: string[]; parentId: string | null } | null {
  if (!isRecord(tree) || !isRecord(tree.frame)) return null;
  const rootParent = typeof tree.frame.parentId === "string" ? tree.frame.parentId : null;
  const pending: Array<{ node: Record<string, unknown>; path: string[] }> = [
    { node: tree, path: [] },
  ];
  for (let visited = 0; pending.length > 0 && visited < MAX_FRAME_TREES; visited += 1) {
    const { node, path } = pending.pop()!;
    if (!isRecord(node.frame) || typeof node.frame.id !== "string") continue;
    const here = [node.frame.id, ...path];
    if (node.frame.id === frameId) return { frames: here, parentId: rootParent };
    if (Array.isArray(node.childFrames))
      for (const child of node.childFrames)
        if (isRecord(child)) pending.push({ node: child, path: here });
  }
  return null;
}

/**
 * Chromium's refusal of a DOM node id its current document no longer holds,
 * as after the page navigated. It shares its error code with an invalid
 * selector's refusal ("DOM Error while querying"), so only the message tells
 * them apart.
 */
function cdpNodeGone(error: unknown): boolean {
  return error instanceof CdpProtocolError && /could not find node/i.test(error.message);
}
