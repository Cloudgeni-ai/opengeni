import { isRecord, delay } from "@opengeni/contracts/values";
import {
  CdpCommandTimeoutError,
  CdpProtocolError,
  CdpResponseRefusedError,
  CdpTransportError,
} from "../cdp";
import {
  type CdpAccessibilitySnapshot,
  CdpAccessibilityTreeTooLargeError,
  type CdpAxNode,
  type PageAccessibilityFacts,
  namespaceCdpAccessibilityFrame,
  normalizeCdpAccessibilityTree,
  withPageAccessibilityFacts,
} from "../cdp-accessibility";
import { type PageProtection, pageProtection, protectedNodeKey } from "../page-protection";
import {
  ACCESSIBILITY_SETTLE_PAUSES_MS,
  ACCESSIBILITY_SNAPSHOT_ATTEMPTS,
  type AccessibilityBudget,
  type AccessibilityRead,
  BOUNDED_ACCESSIBILITY_ANCHOR_GRID,
  BOUNDED_ACCESSIBILITY_CHILDREN,
  BOUNDED_ACCESSIBILITY_CONCURRENCY,
  BOUNDED_ACCESSIBILITY_NODES,
  CdpFrameTreeUnsettledError,
  accessibilityRebuildWanted,
  boundedChildWindow,
} from "./accessibility-bounds";
import { BrowserAttachments } from "./attachments";
import { flattenFrameTree } from "./limits";
import { PAGE_FACTS_EXPRESSION } from "./page-facts";
import type { MainFrame, TargetState } from "./types";

const ACCESSIBILITY_FRAME_CONCURRENCY = 16;

/** The accessibility tree a page is read through, bounded for very large pages. @internal */
export class BrowserAccessibilityReader extends BrowserAttachments {
  /**
   * Accessibility nodes of every cross-origin iframe, each document root
   * placed under its `<iframe>` owner and described with the frame's origin.
   * A frame that detaches or navigates mid-read is omitted from this snapshot.
   */
  private async oopifAccessibility(
    state: TargetState,
    pageFrames: readonly MainFrame[],
    pageNodes: readonly CdpAxNode[],
    rebuild: boolean,
    budget: AccessibilityBudget | null = null,
  ): Promise<CdpAxNode[]> {
    const connection = await this.ensureConnection();
    const known = [...pageNodes];
    const merged: CdpAxNode[] = [];
    const framesBySession = new Map<string, Set<string>>([
      [state.sessionId, new Set(pageFrames.map((frame) => frame.id))],
    ]);
    // Outer frames first, so a nested frame's owner is already merged.
    const pending = [...state.oopifs.values()];
    for (let round = 0; pending.length > 0 && round < 8; round += 1) {
      for (const oopif of pending.splice(0)) {
        const parentFrames = framesBySession.get(oopif.parentSessionId);
        if (!parentFrames) {
          pending.push(oopif);
          continue;
        }
        try {
          const frames = flattenFrameTree(await this.frameTree(oopif.sessionId));
          oopif.frameIds = new Set(frames.map((frame) => frame.id));
          framesBySession.set(oopif.sessionId, oopif.frameIds);
          const owner = await connection.send<{ backendNodeId?: unknown }>(
            "DOM.getFrameOwner",
            { frameId: oopif.frameId },
            { sessionId: oopif.parentSessionId },
          );
          const ownerNode = known.find(
            (node) =>
              typeof node.frameId === "string" &&
              parentFrames.has(node.frameId) &&
              node.backendDOMNodeId === owner.backendNodeId,
          );
          if (!ownerNode || typeof ownerNode.nodeId !== "string") continue;
          if (rebuild) await this.rebuildAccessibility(oopif.sessionId);
          const nodes = await this.collectAccessibilityFrames(oopif.sessionId, frames, budget);
          const ids = new Set(nodes.map((node) => node.nodeId));
          const origin = frameOrigin(frames[0]?.url);
          for (const node of nodes) {
            if (node.frameId !== oopif.frameId || typeof node.nodeId !== "string") continue;
            if (typeof node.parentId === "string" && ids.has(node.parentId)) continue;
            node.parentId = ownerNode.nodeId;
            ownerNode.childIds = [
              ...(Array.isArray(ownerNode.childIds) ? ownerNode.childIds : []),
              node.nodeId,
            ];
            if (origin) node.description = { value: `Cross-origin frame ${origin}` };
          }
          known.push(...nodes);
          merged.push(...nodes);
        } catch (error) {
          if (error instanceof CdpTransportError) throw error;
          // A frame too large to read whole makes the whole read bounded.
          if (error instanceof CdpResponseRefusedError && !budget) throw error;
        }
      }
    }
    return merged;
  }

  /**
   * The tab's accessibility nodes with what a person sees put right (see
   * PAGE_FACTS_EXPRESSION), in every frame they come from, the page's own and
   * each cross-origin frame's through its session: content a frame hides
   * with aria-hidden while a person can see and press it, such as an open
   * menu whose markup was never updated, joins the tree with the role and
   * name the page gives it, so the outline lists it and locators find it.
   * Every read looks at each frame: Chromium can leave a hidden subtree out
   * of its tree altogether (an aria-hidden container whose content arrived
   * later), so the tree cannot tell when there is nothing to reveal. Best
   * effort: a frame that cannot be read this way keeps the tree Chromium
   * gave.
   */
  private async withPageFacts(
    state: TargetState,
    nodes: CdpAxNode[],
    pageFrames: readonly MainFrame[],
  ): Promise<CdpAxNode[]> {
    if (this.engine === "lightpanda") return nodes;
    const read = new Set<string>();
    for (const node of nodes) if (typeof node.frameId === "string") read.add(node.frameId);
    const frames = [
      ...pageFrames.map((frame) => ({ sessionId: state.sessionId, frameId: frame.id })),
      ...[...state.oopifs.values()].flatMap((oopif) =>
        [...oopif.frameIds].map((frameId) => ({ sessionId: oopif.sessionId, frameId })),
      ),
    ].filter((frame) => read.has(frame.frameId));
    let result = nodes;
    for (let offset = 0; offset < frames.length; offset += ACCESSIBILITY_FRAME_CONCURRENCY) {
      const batch = frames.slice(offset, offset + ACCESSIBILITY_FRAME_CONCURRENCY);
      const facts = await Promise.all(
        batch.map((frame) => this.pageFacts(frame.sessionId, frame.frameId)),
      );
      for (const [index, found] of facts.entries())
        if (found) result = withPageAccessibilityFacts(result, batch[index]!.frameId, found);
    }
    return result;
  }

  /** One frame's page facts, read in its session; null when it has none or
   * cannot be read. */
  private async pageFacts(
    sessionId: string,
    frameId: string,
  ): Promise<PageAccessibilityFacts | null> {
    const connection = await this.ensureConnection();
    const objectGroup = `opengeni-page-facts-${this.createId()}`;
    try {
      const world = await connection.send<{ executionContextId?: unknown }>(
        "Page.createIsolatedWorld",
        { frameId, worldName: "opengeni-dom-read" },
        { sessionId, timeoutMs: 2_000 },
      );
      if (!Number.isSafeInteger(world.executionContextId)) return null;
      const evaluated = await connection.send<{ result?: unknown; exceptionDetails?: unknown }>(
        "Runtime.evaluate",
        {
          contextId: world.executionContextId,
          expression: PAGE_FACTS_EXPRESSION,
          objectGroup,
          returnByValue: false,
        },
        { sessionId, timeoutMs: 2_000 },
      );
      if (
        evaluated.exceptionDetails ||
        !isRecord(evaluated.result) ||
        typeof evaluated.result.objectId !== "string"
      )
        return null;
      const properties = await connection.send<{ result?: unknown }>(
        "Runtime.getProperties",
        { objectId: evaluated.result.objectId, ownProperties: true },
        { sessionId, timeoutMs: 2_000 },
      );
      if (!Array.isArray(properties.result)) return null;
      const byIndex = new Map<number, Record<string, unknown>>();
      for (const property of properties.result) {
        if (!isRecord(property) || !isRecord(property.value)) continue;
        const index = Number(property.name);
        if (Number.isSafeInteger(index) && index >= 0) byIndex.set(index, property.value);
      }
      const encoded = byIndex.get(0)?.value;
      if (typeof encoded !== "string") return null;
      const parsed: unknown = JSON.parse(encoded);
      if (!isRecord(parsed) || !Array.isArray(parsed.revealed)) return null;
      const backendIds = new Map<number, number>();
      await Promise.all(
        [...byIndex.keys()]
          .filter((index) => index > 0)
          .map(async (index) => {
            const objectId = byIndex.get(index)?.objectId;
            if (typeof objectId !== "string") return;
            const described = await connection
              .send<{ node?: unknown }>(
                "DOM.describeNode",
                { objectId },
                { sessionId, timeoutMs: 2_000 },
              )
              .catch(() => null);
            const backendNodeId = isRecord(described?.node) ? described.node.backendNodeId : null;
            if (typeof backendNodeId === "number") backendIds.set(index - 1, backendNodeId);
          }),
      );
      const backendOf = (index: unknown): number | null =>
        typeof index === "number" ? (backendIds.get(index) ?? null) : null;
      const roots = new Map<number, number[]>();
      for (const root of Array.isArray(parsed.roots) ? parsed.roots : []) {
        if (!Array.isArray(root) || typeof root[0] !== "number" || !Array.isArray(root[1]))
          continue;
        roots.set(
          root[0],
          root[1].flatMap((index: unknown) => {
            const backendNodeId = backendOf(index);
            return backendNodeId === null ? [] : [backendNodeId];
          }),
        );
      }
      const revealed = parsed.revealed.map((fact: unknown, factIndex: number) => {
        if (!Array.isArray(fact) || fact.length !== 5) return null;
        const [index, role, name, states, parent] = fact;
        const backendNodeId = backendOf(index);
        if (
          backendNodeId === null ||
          typeof role !== "string" ||
          typeof name !== "string" ||
          typeof parent !== "number"
        )
          return null;
        return {
          backendNodeId,
          role: role.slice(0, 64),
          name,
          properties: (Array.isArray(states) ? states : []).flatMap((entry: unknown) =>
            Array.isArray(entry) && typeof entry[0] === "string"
              ? [{ name: entry[0], value: { value: entry[1] } }]
              : [],
          ),
          parent,
          ancestors: roots.get(factIndex) ?? [],
        };
      });
      return { revealed };
    } catch (error) {
      // The page navigated or went away while it was read; the tree stays.
      if (error instanceof CdpTransportError && !(error instanceof CdpCommandTimeoutError))
        throw error;
      return null;
    } finally {
      void connection
        .send("Runtime.releaseObjectGroup", { objectGroup }, { sessionId })
        .catch(() => undefined);
    }
  }

  /**
   * Read the tab's accessibility tree, first rebuilding Chromium's tree when
   * accessibilityRebuildWanted says this read should.
   */
  protected async refreshAccessibility(
    state: TargetState,
    read: AccessibilityRead = "read",
  ): Promise<CdpAccessibilitySnapshot> {
    const rebuilding =
      this.engine !== "lightpanda" &&
      accessibilityRebuildWanted({
        read,
        lastNodeCount: state.accessibilityNodeCount,
        firstReadOfCall: state.accessibilityRebuildDue,
        msSinceRebuild: Date.now() - state.accessibilityRebuiltAt,
      });
    let rebuildPending = rebuilding;
    let switchedToBounded = false;
    let framesChanged = false;
    for (let attempt = 0; attempt < ACCESSIBILITY_SNAPSHOT_ATTEMPTS; attempt += 1) {
      if (framesChanged) {
        framesChanged = false;
        await delay(ACCESSIBILITY_SETTLE_PAUSES_MS[attempt - 1] ?? 0);
      }
      const before = flattenFrameTree(await this.frameTree(state.sessionId));
      // The snapshot carries the current document's generation, so it must be
      // read from that document: a commit since the frame was last read makes
      // the new page current first, and the read starts over.
      const main = before[0];
      if (main && (main.loaderId !== state.frame.loaderId || main.id !== state.frame.id)) {
        this.assertCurrentTargetState(state);
        this.adoptMainFrame(state, main);
        framesChanged = true;
        continue;
      }
      if (rebuildPending) await this.rebuildAccessibility(state.sessionId);
      rebuildPending = false;
      state.accessibilityRebuildDue = false;
      // A tree too large to read whole (one CDP message, or one observation)
      // is read again within a node budget; the tab stays bounded until a
      // bounded read finds the whole tree within it.
      const budget =
        state.accessibilityBounded && this.engine !== "lightpanda"
          ? await this.boundedAccessibilityBudget(state)
          : null;
      const toBounded = (error: unknown): boolean => {
        if (
          budget !== null ||
          switchedToBounded ||
          this.engine === "lightpanda" ||
          !(
            error instanceof CdpResponseRefusedError ||
            error instanceof CdpAccessibilityTreeTooLargeError
          )
        )
          return false;
        state.accessibilityBounded = true;
        switchedToBounded = true;
        return true;
      };
      let nodes: CdpAxNode[];
      const protectionBefore = await this.readPageProtection(state);
      try {
        nodes = await this.collectAccessibilityFrames(state.sessionId, before, budget);
        if (state.oopifs.size > 0)
          nodes.push(...(await this.oopifAccessibility(state, before, nodes, rebuilding, budget)));
      } catch (error) {
        if (toBounded(error)) {
          // The switch is not a retry for a moving page: keep its attempts.
          attempt -= 1;
          continue;
        }
        throw error;
      }
      const after = flattenFrameTree(await this.frameTree(state.sessionId));
      if (frameTreeFingerprint(before) !== frameTreeFingerprint(after)) {
        framesChanged = true;
        continue;
      }
      nodes = await this.withPageFacts(state, nodes, before);
      const protectionAfter = await this.readPageProtection(state);
      nodes = this.protectAccessibility(nodes, protectionBefore, protectionAfter);
      let accessibility: CdpAccessibilitySnapshot;
      try {
        accessibility = normalizeCdpAccessibilityTree({
          nodes,
          controllerGeneration: this.controllerGeneration,
          targetId: state.targetId,
          documentGeneration: state.documentGeneration,
          ...(budget ? { unreadCount: budget.unread } : {}),
        });
      } catch (error) {
        if (toBounded(error)) {
          // The switch is not a retry for a moving page: keep its attempts.
          attempt -= 1;
          continue;
        }
        throw error;
      }
      this.assertCurrentTargetState(state);
      if (budget) state.accessibilityBounded = budget.unread > 0;
      state.accessibility = accessibility;
      state.accessibilityReadAtEffect = state.actionEffectCount;
      state.accessibilityNodeCount = nodes.length;
      if (rebuilding) state.accessibilityRebuiltAt = Date.now();
      return accessibility;
    }
    throw new CdpFrameTreeUnsettledError();
  }

  /** Read-only renderer snapshot of the page's password, card and private
   * fields (see sensitiveFieldReason), including closed shadow roots, so
   * their values stay out of observations. A frame whose snapshot fails (an
   * older attached-Chrome extension, a frame gone mid-read) is read without
   * it: this never withholds a read. */
  protected async readPageProtection(state: TargetState): Promise<PageProtection> {
    this.assertCurrentTargetState(state);
    const connection = await this.ensureConnection();
    const combined: PageProtection = { nodes: new Map() };
    const sessions = [
      state.sessionId,
      ...[...state.oopifs.values()].map((frame) => frame.sessionId),
    ];
    for (const sessionId of new Set(sessions)) {
      let protection: PageProtection;
      try {
        protection = pageProtection(
          await connection.send(
            "DOMSnapshot.captureSnapshot",
            { computedStyles: [] },
            { sessionId },
          ),
        );
      } catch {
        continue;
      }
      for (const [key, reason] of protection.nodes) combined.nodes.set(key, reason);
    }
    this.assertCurrentTargetState(state);
    return combined;
  }

  protected protectAccessibility(
    nodes: CdpAxNode[],
    ...protections: PageProtection[]
  ): CdpAxNode[] {
    return nodes.map((node) => {
      const key =
        typeof node.frameId === "string" && typeof node.backendDOMNodeId === "number"
          ? protectedNodeKey(node.frameId, node.backendDOMNodeId)
          : null;
      const reason =
        key === null
          ? undefined
          : protections.map((protection) => protection.nodes.get(key)).find(Boolean);
      return reason ? { ...node, protectedReason: reason } : node;
    });
  }

  /**
   * Chromium updates its accessibility tree incrementally and can miss a
   * change: content assigned to a shadow-root slot after that slot was laid
   * out stays out of the tree (or is reported as not rendered) while it is
   * on screen, so a custom context menu can be visible yet absent. Restarting
   * the domain makes the next read build the tree from the current DOM and
   * layout, at some cost on large pages, so refreshAccessibility rebuilds it
   * only for the reads that matter. DOM-backed node ids are DOM node ids, so
   * refs survive the rebuild (see normalizeCdpAccessibilityTree for the
   * others).
   */
  private async rebuildAccessibility(sessionId: string): Promise<void> {
    if (this.engine === "lightpanda") return;
    const connection = await this.ensureConnection();
    await connection.send("Accessibility.disable", {}, { sessionId });
    await connection.send("Accessibility.enable", {}, { sessionId });
  }

  private async collectAccessibilityFrames(
    sessionId: string,
    frames: readonly MainFrame[],
    budget: AccessibilityBudget | null = null,
  ): Promise<CdpAxNode[]> {
    if (budget) {
      // One shared budget, so frames are read in order: the outer page first.
      const nodes: CdpAxNode[] = [];
      for (const [index, frame] of frames.entries()) {
        if (budget.remaining <= 0) break;
        try {
          nodes.push(...(await this.boundedAccessibilityFrame(sessionId, frame, budget)));
        } catch (error) {
          // A child frame that went away is left out; the frame-tree check
          // after the read starts over if the page itself changed.
          if (index === 0 || !(error instanceof CdpProtocolError)) throw error;
        }
      }
      return nodes;
    }
    const nodes: CdpAxNode[] = [];
    for (let offset = 0; offset < frames.length; offset += ACCESSIBILITY_FRAME_CONCURRENCY) {
      const batch = frames.slice(offset, offset + ACCESSIBILITY_FRAME_CONCURRENCY);
      const results = await Promise.allSettled(
        batch.map(async (frame) => ({
          frame,
          nodes: await this.accessibilityFrame(sessionId, frame),
        })),
      );
      const hasFailure = results.some((result) => result.status === "rejected");
      const current = hasFailure
        ? new Map(
            flattenFrameTree(await this.frameTree(sessionId)).map((frame) => [frame.id, frame]),
          )
        : null;
      for (const [index, result] of results.entries()) {
        if (result.status === "fulfilled") {
          nodes.push(...result.value.nodes);
          continue;
        }
        const currentFrame = current?.get(batch[index]!.id);
        if (currentFrame) nodes.push(...(await this.accessibilityFrame(sessionId, currentFrame)));
      }
    }
    return nodes;
  }

  private async accessibilityFrame(sessionId: string, frame: MainFrame): Promise<CdpAxNode[]> {
    const connection = await this.ensureConnection();
    const response = await connection.send<{ nodes?: unknown }>(
      "Accessibility.getFullAXTree",
      { frameId: frame.id },
      { sessionId },
    );
    if (!Array.isArray(response.nodes)) {
      throw new Error("CDP returned an invalid accessibility tree");
    }
    return namespaceCdpAccessibilityFrame(
      frame.id,
      response.nodes as CdpAxNode[],
      `${frame.id}\0${frame.loaderId}`,
    );
  }

  /**
   * A tab's budget for one bounded read, anchored on what is on screen: the
   * accessibility nodes of the elements under a grid of viewport points, and
   * their ancestors. A long list then keeps the part the viewport shows, so
   * scrolling brings other parts into the outline.
   */
  private async boundedAccessibilityBudget(state: TargetState): Promise<AccessibilityBudget> {
    const budget: AccessibilityBudget = {
      remaining: BOUNDED_ACCESSIBILITY_NODES,
      unread: 0,
      anchors: new Set(),
      anchorFrameId: state.frame.id,
    };
    const connection = await this.ensureConnection();
    const sessionId = state.sessionId;
    const objectGroup = `opengeni-ax-anchors-${this.createId()}`;
    try {
      const world = await connection.send<{ executionContextId?: unknown }>(
        "Page.createIsolatedWorld",
        { frameId: state.frame.id, worldName: "opengeni-dom-read" },
        { sessionId, timeoutMs: 2_000 },
      );
      if (typeof world.executionContextId !== "number") return budget;
      const { columns, rows } = BOUNDED_ACCESSIBILITY_ANCHOR_GRID;
      const evaluated = await connection.send<{ result?: { objectId?: unknown } }>(
        "Runtime.evaluate",
        {
          contextId: world.executionContextId,
          objectGroup,
          expression: `(() => {
            const found = new Set();
            for (let y = 1; y <= ${rows}; y++)
              for (let x = 1; x <= ${columns}; x++) {
                const element = document.elementFromPoint(
                  (innerWidth * (x - 0.5)) / ${columns}, (innerHeight * (y - 0.5)) / ${rows});
                if (element) found.add(element);
              }
            return [...found];
          })()`,
        },
        { sessionId, timeoutMs: 2_000 },
      );
      const objectId = evaluated.result?.objectId;
      if (typeof objectId !== "string") return budget;
      const properties = await connection.send<{ result?: unknown }>(
        "Runtime.getProperties",
        { objectId, ownProperties: true },
        { sessionId, timeoutMs: 2_000 },
      );
      const elements = (Array.isArray(properties.result) ? properties.result : []).flatMap(
        (property: unknown) =>
          isRecord(property) &&
          typeof property.name === "string" &&
          /^\d+$/u.test(property.name) &&
          isRecord(property.value) &&
          typeof property.value.objectId === "string"
            ? [property.value.objectId]
            : [],
      );
      const chains = await Promise.allSettled(
        elements.map(async (elementId) => {
          const described = await connection.send<{ node?: unknown }>(
            "DOM.describeNode",
            { objectId: elementId },
            { sessionId, timeoutMs: 2_000 },
          );
          const backendNodeId = isRecord(described.node) ? described.node.backendNodeId : null;
          if (typeof backendNodeId !== "number") return [];
          const chain = await connection.send<{ nodes?: unknown }>(
            "Accessibility.getAXNodeAndAncestors",
            { backendNodeId },
            { sessionId, timeoutMs: 2_000 },
          );
          return Array.isArray(chain.nodes) ? chain.nodes : [];
        }),
      );
      for (const chain of chains) {
        if (chain.status !== "fulfilled") continue;
        for (const node of chain.value) {
          if (isRecord(node) && typeof node.nodeId === "string") budget.anchors.add(node.nodeId);
        }
      }
    } catch (error) {
      // Without anchors the read still covers the page from its root.
      if (error instanceof CdpTransportError && !(error instanceof CdpCommandTimeoutError))
        throw error;
    } finally {
      void connection
        .send("Runtime.releaseObjectGroup", { objectGroup }, { sessionId })
        .catch(() => undefined);
    }
    return budget;
  }

  /**
   * One frame's accessibility tree read within a node budget, for a page
   * whose whole tree is too large to read at once. Nodes are read level by
   * level from the root, anchored nodes first, and a node with more children
   * than its window keeps a window of them around its first anchored child
   * (or its first ones). Every child left out, and every child of the last
   * level read, counts as unread. The window starts at
   * BOUNDED_ACCESSIBILITY_CHILDREN; when windows cut children while the
   * budget has room left, the read runs again with windows widened to fill
   * it (children already read are not read again), so a long table shows as
   * many rows as the budget holds.
   */
  private async boundedAccessibilityFrame(
    sessionId: string,
    frame: MainFrame,
    budget: AccessibilityBudget,
  ): Promise<CdpAxNode[]> {
    const connection = await this.ensureConnection();
    const anchors = frame.id === budget.anchorFrameId ? budget.anchors : new Set<string>();
    const rootResponse = await connection.send<{ node?: unknown }>(
      "Accessibility.getRootAXNode",
      { frameId: frame.id },
      { sessionId },
    );
    const root = rootResponse.node;
    if (!isRecord(root) || typeof root.nodeId !== "string") {
      throw new Error("CDP returned an invalid accessibility root");
    }
    const childCount = (node: CdpAxNode) =>
      Array.isArray(node.childIds) ? node.childIds.length : 0;
    const childrenRead = new Map<string, Promise<CdpAxNode[]>>();
    const childrenOf = (node: CdpAxNode, window: number) => {
      const key = String(node.nodeId);
      let children = childrenRead.get(key);
      if (!children) {
        children = this.boundedAccessibilityChildren(sessionId, frame, node, anchors, window);
        childrenRead.set(key, children);
      }
      return children;
    };
    const startRemaining = budget.remaining;
    const startUnread = budget.unread;
    let window = BOUNDED_ACCESSIBILITY_CHILDREN;
    for (let pass = 1; ; pass += 1) {
      budget.remaining = startRemaining;
      budget.unread = startUnread;
      const { read, windowCut } = await this.boundedAccessibilityPass(
        root as CdpAxNode,
        budget,
        anchors,
        window,
        childCount,
        childrenOf,
      );
      const used = startRemaining - budget.remaining;
      // Widened in proportion to the room left, a little under it, so the
      // last pass ends near the budget rather than past it.
      const wider = Math.floor((window * startRemaining * 0.9) / Math.max(used, 1));
      if (windowCut === 0 || budget.remaining <= 0 || pass >= 3 || wider <= window) {
        return namespaceCdpAccessibilityFrame(
          frame.id,
          [...read.values()],
          `${frame.id}\0${frame.loaderId}`,
        );
      }
      window = wider;
    }
  }

  /** One level-by-level pass of boundedAccessibilityFrame with one window. */
  private async boundedAccessibilityPass(
    root: CdpAxNode,
    budget: AccessibilityBudget,
    anchors: ReadonlySet<string>,
    window: number,
    childCount: (node: CdpAxNode) => number,
    childrenOf: (node: CdpAxNode, window: number) => Promise<CdpAxNode[]>,
  ): Promise<{ read: Map<string, CdpAxNode>; windowCut: number }> {
    const read = new Map<string, CdpAxNode>([[String(root.nodeId), root]]);
    budget.remaining -= 1;
    let windowCut = 0;
    let level: CdpAxNode[] = [root];
    while (level.length > 0) {
      const expand = level
        .filter((node) => childCount(node) > 0)
        .sort(
          (a, b) => Number(anchors.has(String(b.nodeId))) - Number(anchors.has(String(a.nodeId))),
        );
      const next: CdpAxNode[] = [];
      for (let offset = 0; offset < expand.length; offset += BOUNDED_ACCESSIBILITY_CONCURRENCY) {
        const batch = expand.slice(offset, offset + BOUNDED_ACCESSIBILITY_CONCURRENCY);
        if (budget.remaining <= 0) {
          for (const node of batch) budget.unread += childCount(node);
          continue;
        }
        const results = await Promise.allSettled(batch.map((node) => childrenOf(node, window)));
        for (const [index, result] of results.entries()) {
          const parent = batch[index]!;
          if (result.status === "rejected") {
            if (result.reason instanceof CdpTransportError) throw result.reason;
            // Children gone with a changing page: left unread.
            budget.unread += childCount(parent);
            continue;
          }
          const children = result.value;
          const kept = boundedChildWindow(children, anchors, window);
          windowCut += children.length - kept.length;
          budget.unread += Math.max(childCount(parent), children.length) - kept.length;
          for (const child of kept) {
            if (read.has(String(child.nodeId))) continue;
            if (budget.remaining <= 0) {
              budget.unread += 1 + childCount(child);
              continue;
            }
            budget.remaining -= 1;
            read.set(String(child.nodeId), child);
            next.push(child);
          }
        }
      }
      level = next;
    }
    return { read, windowCut };
  }

  /** A node's direct children for a bounded read. */
  private async boundedAccessibilityChildren(
    sessionId: string,
    frame: MainFrame,
    parent: CdpAxNode,
    anchors: ReadonlySet<string>,
    window = BOUNDED_ACCESSIBILITY_CHILDREN,
  ): Promise<CdpAxNode[]> {
    const connection = await this.ensureConnection();
    const direct = Array.isArray(parent.childIds) ? parent.childIds.map(String) : [];
    let response: { nodes?: unknown };
    try {
      response = await connection.send<{ nodes?: unknown }>(
        "Accessibility.getChildAXNodes",
        { id: parent.nodeId, frameId: frame.id },
        { sessionId },
      );
    } catch (error) {
      if (!(error instanceof CdpResponseRefusedError)) throw error;
      // Children too large for one message (very long names, or an ignored
      // child with every node under it): read the window's children one by
      // one. DOM-backed accessibility node ids are DOM node ids.
      const kept = boundedChildWindow(
        direct.map((nodeId) => ({ nodeId })),
        anchors,
        window,
      );
      const read = await Promise.allSettled(
        kept.map(async ({ nodeId }) => {
          const backendNodeId = Number(nodeId);
          if (!Number.isSafeInteger(backendNodeId) || backendNodeId <= 0) return [];
          const partial = await connection.send<{ nodes?: unknown }>(
            "Accessibility.getPartialAXTree",
            { backendNodeId, fetchRelatives: false },
            { sessionId },
          );
          return (Array.isArray(partial.nodes) ? partial.nodes : []).filter(
            (node): node is CdpAxNode => isRecord(node) && node.nodeId === nodeId,
          );
        }),
      );
      return read.flatMap((result) => {
        if (result.status === "fulfilled") return result.value;
        if (result.reason instanceof CdpTransportError) throw result.reason;
        return [];
      });
    }
    // Chromium also returns the descendants under an ignored child (a table's
    // ignored row group with every row); only direct children are windowed,
    // the rest are read when their own parent is.
    const directIds = new Set(direct);
    return (Array.isArray(response.nodes) ? response.nodes : []).filter(
      (node): node is CdpAxNode =>
        isRecord(node) &&
        typeof node.nodeId === "string" &&
        (directIds.size > 0 ? directIds.has(node.nodeId) : node.parentId === parent.nodeId),
    );
  }
}

/** A frame document's origin for its accessibility description, if it has one. */
function frameOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const origin = new URL(value).origin;
    return origin === "null" ? null : origin.slice(0, 2_048);
  } catch {
    return null;
  }
}

function frameTreeFingerprint(frames: readonly MainFrame[]): string {
  return frames.map((frame) => `${frame.id}\0${frame.loaderId}`).join("\n");
}
