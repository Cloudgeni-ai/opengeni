import { isRecord } from "@opengeni/contracts/values";
import { InteractionDefiniteDriverError } from "@opengeni/interaction";
import { BrowserPageCommands } from "./page-commands";
import { normalizeTargetInfo } from "./tabs";
import type { BrowserCdpConnection, OopifSession, TargetInfo, TargetState } from "./types";
import { stringField } from "./values";

/** Child frames with their own process: their sessions, offsets and accessibility. @internal */
export class BrowserFrames extends BrowserPageCommands {
  /** Auto-attaches the cross-origin frames and dedicated workers a page,
   * frame or worker session starts. Its listeners join `owner`, the list that
   * session's own teardown runs. */
  protected async attachFrameSessions(
    connection: BrowserCdpConnection,
    state: TargetState,
    parentSessionId: string,
    owner: Array<() => void>,
  ): Promise<void> {
    owner.push(
      connection.on(
        "Target.attachedToTarget",
        (event) => void this.onFrameAttached(connection, state, parentSessionId, event.params),
        parentSessionId,
      ),
      connection.on(
        "Target.detachedFromTarget",
        (event) => {
          if (typeof event.params.sessionId === "string")
            this.forgetFrameSession(state, event.params.sessionId);
        },
        parentSessionId,
      ),
    );
    await connection.send(
      "Target.setAutoAttach",
      {
        autoAttach: true,
        // A new frame or dedicated worker waits until its session listens, so
        // the requests its first scripts start are seen. Chromium holds a
        // page's dedicated workers whatever the filter says, so they are
        // attached too; onFrameAttached always resumes what it attached.
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: "iframe" }, { type: "worker" }],
      },
      { sessionId: parentSessionId },
    );
  }

  private async onFrameAttached(
    connection: BrowserCdpConnection,
    state: TargetState,
    parentSessionId: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = params.sessionId;
    if (typeof sessionId !== "string") return;
    const waiting = params.waitingForDebugger === true;
    let info: TargetInfo;
    try {
      info = normalizeTargetInfo(params.targetInfo);
    } catch {
      if (waiting)
        await connection
          .send("Runtime.runIfWaitingForDebugger", {}, { sessionId })
          .catch(() => undefined);
      return;
    }
    try {
      if (info.type === "worker" && this.states.get(state.targetId) === state) {
        await this.onWorkerAttached(connection, state, parentSessionId, sessionId);
        return;
      }
      if (info.type !== "iframe" || this.states.get(state.targetId) !== state) {
        if (waiting) await connection.send("Runtime.runIfWaitingForDebugger", {}, { sessionId });
        await connection.send(
          "Target.detachFromTarget",
          { sessionId },
          { sessionId: parentSessionId },
        );
        return;
      }
      // A frame that moved to another process can attach its new session
      // before the old one detaches: retire the old one now.
      const replaced = state.oopifs.get(info.targetId);
      if (replaced && replaced.sessionId !== sessionId)
        this.forgetFrameSession(state, replaced.sessionId);
      // A cross-origin iframe's target id is its frame id.
      const oopif: OopifSession = {
        frameId: info.targetId,
        sessionId,
        parentSessionId,
        frameIds: new Set([info.targetId]),
        unsubscribe: [],
      };
      state.oopifs.set(info.targetId, oopif);
      // The frame's requests count toward the tab's network activity, and its
      // document request, begun on the parent's session, finishes here.
      oopif.unsubscribe.push(
        ...this.trackNetwork(connection, state, sessionId, false),
        connection.on(
          "Page.frameStoppedLoading",
          (event) => {
            const frameId = stringField(event.params, "frameId");
            if (frameId) this.finishFrameDocuments(state, new Set([frameId]));
          },
          sessionId,
        ),
      );
      state.accessibility = null;
      await Promise.all([
        connection.send("DOM.enable", {}, { sessionId }),
        connection.send("Page.enable", {}, { sessionId }),
        connection.send("Accessibility.enable", {}, { sessionId }),
        connection.send("Network.enable", {}, { sessionId }),
      ]);
      // A frame that was already running when its session attached (one the
      // page had before this controller) may have finished loading unheard.
      if (!waiting) {
        const loaded = await connection
          .send<{ result?: { value?: unknown } }>(
            "Runtime.evaluate",
            {
              expression: "location.href !== 'about:blank' && document.readyState === 'complete'",
              returnByValue: true,
            },
            { sessionId, timeoutMs: 5_000 },
          )
          .catch(() => null);
        if (loaded?.result?.value === true)
          this.finishFrameDocuments(state, new Set([info.targetId]));
      }
      await this.attachFrameSessions(connection, state, sessionId, oopif.unsubscribe);
    } catch {
      // A frame that navigated away or closed during setup is simply absent.
    } finally {
      if (waiting)
        await connection
          .send("Runtime.runIfWaitingForDebugger", {}, { sessionId })
          .catch(() => undefined);
    }
  }

  /** A dedicated worker's requests count toward its page's network activity,
   * and its own script request, begun on its parent's session, finishes on the
   * worker's. Workers it starts attach through its session in turn. The
   * caller resumes the worker. */
  private async onWorkerAttached(
    connection: BrowserCdpConnection,
    state: TargetState,
    parentSessionId: string,
    sessionId: string,
  ): Promise<void> {
    const worker = {
      parentSessionId,
      unsubscribe: this.trackNetwork(connection, state, sessionId, false),
    };
    state.workers.set(sessionId, worker);
    await connection.send("Network.enable", {}, { sessionId, timeoutMs: 5_000 });
    await this.attachFrameSessions(connection, state, sessionId, worker.unsubscribe);
  }

  private forgetFrameSession(state: TargetState, sessionId: string): void {
    const worker = state.workers.get(sessionId);
    if (worker) {
      state.workers.delete(sessionId);
      for (const stop of worker.unsubscribe.splice(0)) stop();
      this.forgetSessionRequests(state, sessionId);
      this.forgetChildSessions(state, sessionId);
      return;
    }
    for (const oopif of [...state.oopifs.values()]) {
      if (oopif.sessionId !== sessionId) continue;
      state.oopifs.delete(oopif.frameId);
      if (state.nodeRoute === oopif) state.nodeRoute = null;
      state.accessibility = null;
      for (const stop of oopif.unsubscribe.splice(0)) stop();
      this.forgetSessionRequests(state, sessionId);
      this.finishFrameDocuments(state, oopif.frameIds);
      this.forgetChildSessions(state, sessionId);
    }
  }

  /** Nested frames and workers go with the session that attached them; their
   * own detach is not always reported. */
  private forgetChildSessions(state: TargetState, parentSessionId: string): void {
    for (const nested of [...state.oopifs.values()]) {
      if (nested.parentSessionId === parentSessionId)
        this.forgetFrameSession(state, nested.sessionId);
    }
    for (const [workerSessionId, worker] of [...state.workers]) {
      if (worker.parentSessionId === parentSessionId)
        this.forgetFrameSession(state, workerSessionId);
    }
  }

  /** Nothing reports the requests of a frame or worker that is gone. */
  private forgetSessionRequests(state: TargetState, sessionId: string): void {
    for (const requestId of [...state.inflightRequests]) {
      if (state.requests.get(requestId)?.sessionId !== sessionId) continue;
      state.inflightRequests.delete(requestId);
      state.requests.delete(requestId);
    }
  }

  protected oopifForFrame(state: TargetState, frameId: string | null): OopifSession | null {
    if (!frameId) return null;
    for (const oopif of state.oopifs.values()) {
      if (oopif.frameIds.has(frameId)) return oopif;
    }
    return null;
  }

  /** Top-left of a cross-origin frame's viewport in page coordinates. */
  protected async frameOffset(
    state: TargetState,
    oopif: OopifSession,
  ): Promise<{ x: number; y: number }> {
    const connection = await this.ensureConnection();
    let x = 0;
    let y = 0;
    for (const current of this.frameChain(state, oopif)) {
      const owner = await connection.send<{ backendNodeId?: unknown }>(
        "DOM.getFrameOwner",
        { frameId: current.frameId },
        { sessionId: current.parentSessionId },
      );
      const box = await connection.send<{ model?: unknown }>(
        "DOM.getBoxModel",
        { backendNodeId: owner.backendNodeId },
        { sessionId: current.parentSessionId },
      );
      const content =
        isRecord(box.model) && Array.isArray(box.model.content)
          ? box.model.content.filter(
              (value): value is number => typeof value === "number" && Number.isFinite(value),
            )
          : [];
      if (content.length < 8) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "browser frame has no visible action point",
          true,
        );
      }
      x += Math.min(content[0]!, content[2]!, content[4]!, content[6]!);
      y += Math.min(content[1]!, content[3]!, content[5]!, content[7]!);
    }
    return { x, y };
  }

  /** The cross-origin frames from the page down to this one, outermost first. */
  private frameChain(state: TargetState, oopif: OopifSession): OopifSession[] {
    const chain: OopifSession[] = [];
    let current: OopifSession | undefined = oopif;
    while (current && chain.length < 8) {
      chain.unshift(current);
      const parentSessionId: string = current.parentSessionId;
      current = [...state.oopifs.values()].find(
        (candidate) => candidate.sessionId === parentSessionId,
      );
    }
    return chain;
  }

  /** Scroll each `<iframe>` holding the routed node into its parent's view. */
  protected async scrollFrameOwnersIntoView(
    state: TargetState,
    oopif: OopifSession,
  ): Promise<void> {
    const connection = await this.ensureConnection();
    for (const frame of this.frameChain(state, oopif)) {
      const owner = await connection.send<{ backendNodeId?: unknown }>(
        "DOM.getFrameOwner",
        { frameId: frame.frameId },
        { sessionId: frame.parentSessionId },
      );
      await connection.send(
        "DOM.scrollIntoViewIfNeeded",
        { backendNodeId: owner.backendNodeId },
        { sessionId: frame.parentSessionId },
      );
    }
  }

  /** Focus each `<iframe>` element on the way to a node in a cross-origin frame,
   * so page-level key input reaches that frame. */
  protected async focusFrameOwners(state: TargetState, oopif: OopifSession): Promise<void> {
    const connection = await this.ensureConnection();
    for (const frame of this.frameChain(state, oopif)) {
      const owner = await connection.send<{ backendNodeId?: unknown }>(
        "DOM.getFrameOwner",
        { frameId: frame.frameId },
        { sessionId: frame.parentSessionId },
      );
      await connection.send(
        "DOM.focus",
        { backendNodeId: owner.backendNodeId },
        { sessionId: frame.parentSessionId },
      );
    }
  }
}
