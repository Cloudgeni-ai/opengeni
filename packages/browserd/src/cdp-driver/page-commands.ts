import { isRecord } from "@opengeni/contracts/values";
import {
  InteractionControllerError,
  InteractionDefiniteDriverError,
  InteractionOutcomeUnknownDriverError,
} from "@opengeni/interaction";
import {
  CdpCommandTimeoutError,
  type CdpEvent,
  CdpProtocolError,
  CdpSessionDetachedError,
  CdpTransportError,
} from "../cdp";
import {
  ActionBudgetSpentError,
  DIALOG_WORK_SETTLE_MS,
  DialogBlockedError,
  type DialogWorkScope,
  dialogWork,
} from "./action-budget";
import { BrowserConnection } from "./connection";
import {
  COMMITTED_LOADER_HISTORY,
  DocumentMovedBeforeInputError,
  MAX_FRAME_TREES,
  TARGET_CLOSE_SETTLE_TIMEOUT_MS,
  delay,
} from "./limits";
import { DialogOpenedSignal, tabNotRespondingError } from "./page-errors";
import { documentGeneration, frameGeneration } from "./tabs";
import type { ActionNavigationWatch, MainFrame, PageFrameTree, TargetState } from "./types";

/** Sending commands to one tab: evaluation in the page, calls on a node, and giving way when a dialog opens. @internal */
export class BrowserPageCommands extends BrowserConnection {
  /** Evaluates a read-only expression where page scripts cannot see or replace it. */
  protected async evaluateIsolated(
    state: TargetState,
    expression: string,
    timeoutMs: number,
  ): Promise<unknown> {
    const world = await this.sendTarget<{ executionContextId?: unknown }>(
      state,
      "Page.createIsolatedWorld",
      { frameId: state.frame.id, worldName: "opengeni-dom-read" },
      { timeoutMs },
    );
    if (!Number.isSafeInteger(world.executionContextId)) {
      throw new Error("CDP did not create an isolated read world");
    }
    const result = await this.sendTarget<{ result?: unknown; exceptionDetails?: unknown }>(
      state,
      "Runtime.evaluate",
      { expression, contextId: world.executionContextId, returnByValue: true },
      { timeoutMs },
    );
    if (result.exceptionDetails) throw new Error("browser evaluation failed");
    return isRecord(result.result) ? result.result.value : undefined;
  }

  protected async refreshFrame(state: TargetState, timeoutMs?: number): Promise<void> {
    const frame = await this.mainFrame(state.sessionId, timeoutMs);
    this.assertCurrentTargetState(state);
    this.adoptMainFrame(state, frame);
  }

  /**
   * Make `frame` the target's current main-frame document. Every generation a
   * receipt reports (its URL, outline refs, fences and screenshot labels)
   * derives from this one state, so a new document replaces all of them at
   * once and drops the old document's accessibility snapshot.
   */
  protected adoptMainFrame(state: TargetState, frame: MainFrame): void {
    if (frame.loaderId === state.frame.loaderId && frame.id === state.frame.id) {
      // A new URL in the same document is a same-document commit (pushState,
      // a fragment), seen here before its event when the frame is read first.
      if (frame.url !== state.frame.url) state.mainFrameCommits += 1;
      state.frame = frame;
      return;
    }
    state.frame = frame;
    state.mainFrameCommits += 1;
    state.documentCommits += 1;
    state.documentGeneration = documentGeneration(
      this.controllerGeneration,
      state.authorityGeneration,
      state.targetId,
      frame.loaderId,
    );
    state.frameGeneration = frameGeneration(
      this.controllerGeneration,
      state.authorityGeneration,
      state.targetId,
      frame.id,
    );
    state.accessibility = null;
    // A new document is read whole first (see refreshAccessibility).
    state.accessibilityBounded = false;
    if (!state.committedLoaders.includes(frame.loaderId)) {
      state.committedLoaders.push(frame.loaderId);
      if (state.committedLoaders.length > COMMITTED_LOADER_HISTORY) state.committedLoaders.shift();
    }
  }

  protected async mainFrame(sessionId: string, timeoutMs?: number): Promise<MainFrame> {
    return (await this.frameTree(sessionId, timeoutMs)).frame;
  }

  protected async frameTree(sessionId: string, timeoutMs?: number): Promise<PageFrameTree> {
    const connection = await this.ensureConnection();
    let response: { frameTree?: unknown };
    try {
      response = await connection.send<{ frameTree?: unknown }>(
        "Page.getFrameTree",
        {},
        { sessionId, ...(timeoutMs ? { timeoutMs } : {}) },
      );
    } catch (error) {
      // Target validation runs before dispatch. Preserve its bounded diagnosis
      // in the receipt without exposing arbitrary provider error text or
      // weakening document/frame fences on an unresponsive renderer.
      if (
        !(error instanceof CdpTransportError) &&
        !(error instanceof CdpSessionDetachedError) &&
        !(error instanceof CdpProtocolError && error.code === -32_000)
      )
        throw error;
      if (error instanceof CdpCommandTimeoutError) throw tabNotRespondingError(error);
      const failure = new InteractionControllerError(
        "resource_unavailable",
        "browser frame inspection unavailable during Page.getFrameTree",
        true,
      );
      failure.cause = error;
      throw failure;
    }
    if (!isRecord(response.frameTree) || !isRecord(response.frameTree.frame)) {
      throw new Error("CDP returned an invalid frame tree");
    }
    return parseFrameTree(response.frameTree);
  }

  /** Removes guards an interrupted click left armed, so they cannot hold back
   * later input. Best effort: a guard that cannot be reached is gone with its
   * document or disarms itself shortly. */
  protected async settleUnsettledHitTargetGuards(state: TargetState): Promise<void> {
    if (state.dialog) return;
    const guards = state.unsettledHitTargetGuards.splice(0);
    for (const guard of guards) {
      await this.sendTarget(state, "Runtime.callFunctionOn", {
        objectId: guard.objectId,
        functionDeclaration: "function () { this.settle(); }",
      }).catch(() => undefined);
      await this.sendTarget(state, "Runtime.releaseObject", { objectId: guard.objectId }).catch(
        () => undefined,
      );
    }
  }

  /** Whether `state` is still this tab's attachment. A tab that closed (a
   * popup its page closed, say) or lost its attachment has nothing left to
   * settle. */
  protected attached(state: TargetState): boolean {
    return this.states.get(state.targetId) === state;
  }

  /**
   * While a main-frame navigation waits for its website's first answer,
   * Chromium holds every command for the page (reading it, running script)
   * until the new document commits; only browser-side commands such as
   * `Page.stopLoading` still answer. A link to a website that never answers
   * would leave the action, and every later read of the tab, waiting until
   * they time out with an unresponsive tab. So a navigation an action started
   * gets the same bound as an explicit navigation: when nothing committed by
   * then, loading stops, the tab keeps its page and the action says why.
   */
  protected watchActionNavigation(state: TargetState, event: CdpEvent): void {
    if (!state.watchingActionNavigation) return;
    this.endActionNavigationWatch(state);
    let end = () => {};
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    const watch: ActionNavigationWatch = {
      sequence: state.navigationSequence,
      commits: state.mainFrameCommits,
      url: typeof event.params.url === "string" ? event.params.url : "",
      timer: undefined,
      ended,
      end,
    };
    watch.timer = setTimeout(() => {
      void this.stopUnansweredActionNavigation(state, watch);
    }, this.navigationCommitTimeoutMs);
    watch.timer.unref?.();
    state.actionNavigation = watch;
  }

  private async stopUnansweredActionNavigation(
    state: TargetState,
    watch: ActionNavigationWatch,
  ): Promise<void> {
    if (state.actionNavigation !== watch) return;
    if (
      this.attached(state) &&
      !state.dialog &&
      state.navigationPending &&
      state.navigationSequence === watch.sequence &&
      state.mainFrameCommits === watch.commits
    ) {
      state.unansweredActionNavigation = watch.url;
      await this.sendTarget(
        state,
        "Page.stopLoading",
        {},
        { timeoutMs: TARGET_CLOSE_SETTLE_TIMEOUT_MS },
      ).catch(() => undefined);
    }
    this.endActionNavigationWatch(state);
  }

  protected endActionNavigationWatch(state: TargetState): void {
    const watch = state.actionNavigation;
    if (!watch) return;
    state.actionNavigation = null;
    clearTimeout(watch.timer);
    watch.end();
  }

  /** Evaluates a settle wait where page scripts cannot see or stall it. */
  protected async evaluateForSettle(
    state: TargetState,
    expression: string,
    timeoutMs: number,
  ): Promise<void> {
    try {
      const world = await this.sendTarget<{ executionContextId?: unknown }>(
        state,
        "Page.createIsolatedWorld",
        { frameId: state.frame.id, worldName: "opengeni-dom-read" },
      );
      if (!Number.isSafeInteger(world.executionContextId)) return;
      await this.sendTarget(
        state,
        "Runtime.evaluate",
        {
          expression,
          contextId: world.executionContextId,
          returnByValue: true,
          awaitPromise: true,
        },
        { timeoutMs },
      );
    } catch {
      // Settling only improves the snapshot; it never decides the outcome.
    }
  }

  protected async evaluate(state: TargetState, expression: string): Promise<unknown> {
    const result = await this.sendTarget<{
      result?: unknown;
      exceptionDetails?: unknown;
    }>(state, "Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error("browser evaluation failed");
    return isRecord(result.result) ? result.result.value : undefined;
  }

  protected async evaluateAction(state: TargetState, expression: string): Promise<unknown> {
    const result = await this.sendActionTarget<{
      result?: unknown;
      exceptionDetails?: unknown;
    }>(state, "Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error("browser evaluation failed");
    return isRecord(result.result) ? result.result.value : undefined;
  }

  protected async callOnNode(
    state: TargetState,
    backendDOMNodeId: number | null,
    functionDeclaration: string,
    args: Array<{ objectId?: string; value?: unknown }>,
    options: { isolatedFrameId?: string; potentialEffect?: boolean } = {},
  ): Promise<unknown> {
    if (backendDOMNodeId === null) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "browser node has no DOM action target",
      );
    }
    // DOM reads enforce redaction in JavaScript. Resolve the node into a
    // separate world so page scripts cannot replace getAttribute, matches,
    // querySelectorAll, or value accessors used by that policy.
    let executionContextId: number | undefined;
    if (options.isolatedFrameId) {
      const world = await this.sendTarget<{ executionContextId?: unknown }>(
        state,
        "Page.createIsolatedWorld",
        { frameId: options.isolatedFrameId, worldName: "opengeni-dom-read" },
      );
      if (!Number.isSafeInteger(world.executionContextId)) {
        throw new Error("CDP did not create an isolated DOM read world");
      }
      executionContextId = world.executionContextId as number;
    }
    const resolved = await this.sendTarget<{ object?: unknown }>(state, "DOM.resolveNode", {
      backendNodeId: backendDOMNodeId,
      ...(executionContextId === undefined ? {} : { executionContextId }),
    });
    if (!isRecord(resolved.object) || typeof resolved.object.objectId !== "string") {
      throw new InteractionDefiniteDriverError(
        "locator_not_found",
        "browser element is no longer present",
      );
    }
    const objectId = resolved.object.objectId;
    try {
      const result = await this.sendActionTarget<{
        result?: unknown;
        exceptionDetails?: unknown;
      }>(
        state,
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration,
          arguments: args.map((argument) =>
            argument.objectId ? { objectId: argument.objectId } : { value: argument.value },
          ),
          returnByValue: true,
          awaitPromise: true,
        },
        { potentialEffect: options.potentialEffect ?? false },
      );
      if (result.exceptionDetails) throw new Error("browser element function failed");
      return isRecord(result.result) ? result.result.value : undefined;
    } finally {
      await this.sendTarget(state, "Runtime.releaseObject", { objectId }).catch(() => undefined);
    }
  }

  protected async sendTarget<T = Record<string, unknown>>(
    state: TargetState,
    method: string,
    params: Readonly<Record<string, unknown>> = {},
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    const connection = await this.ensureConnection();
    this.assertCurrentTargetState(state);
    return await connection.send<T>(method, params, {
      sessionId: this.commandSession(state, method),
      ...options,
    });
  }

  /** Node-level calls for a node inside a cross-origin frame go to that frame's
   * session. Input and page-level calls use the page session, with pointer
   * coordinates translated into page space; node clicks pass their frame's
   * session explicitly (see clickInput). */
  protected commandSession(state: TargetState, method: string): string {
    const route = state.nodeRoute;
    if (!route) return state.sessionId;
    return method.startsWith("DOM.") ||
      method.startsWith("Runtime.") ||
      method.startsWith("Accessibility.") ||
      method === "Page.createIsolatedWorld"
      ? route.sessionId
      : state.sessionId;
  }

  protected async sendActionTarget<T = Record<string, unknown>>(
    state: TargetState,
    method: string,
    params: Readonly<Record<string, unknown>> = {},
    options: {
      potentialEffect?: boolean;
      sessionId?: string;
      timeoutMs?: number;
      /** Called once the command has gone out to the browser. */
      onSent?: () => void;
    } = {},
  ): Promise<T> {
    const connection = await this.ensureConnection();
    this.assertCurrentTargetState(state);
    if (state.inputFence !== null && method.startsWith("Input.")) {
      const fence = state.inputFence;
      // Checked once, before the action's first input event: input that the
      // page answers by navigating (a mousedown handler, say) must still be
      // allowed to finish, as must the release of a pressed button.
      state.inputFence = null;
      // Input lands on whatever document the tab shows, so read the frame tree
      // itself: a commit whose event is still in flight counts too.
      await this.refreshFrame(state);
      if (fence !== state.documentGeneration) {
        throw new DocumentMovedBeforeInputError(
          "browser document changed after the action found its element; no input was sent",
        );
      }
    }
    let unsubscribe: () => void = () => undefined;
    const dialog = new Promise<{ kind: "dialog" }>((resolve) => {
      unsubscribe = connection.on(
        "Page.javascriptDialogOpening",
        () => resolve({ kind: "dialog" }),
        state.sessionId,
      );
    });
    const effect = options.potentialEffect !== false && method !== "Page.getNavigationHistory";
    if (effect) state.actionEffectCount += 1;
    const command = connection.send<T>(method, params, {
      sessionId: options.sessionId ?? this.commandSession(state, method),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
    options.onSent?.();
    try {
      const result = await Promise.race([
        command.then((value) => ({ kind: "result" as const, value })),
        dialog,
      ]);
      if (result.kind === "dialog") {
        void command.catch(() => undefined);
        throw new DialogOpenedSignal("browser action opened a JavaScript dialog");
      }
      return result.value;
    } catch (error) {
      // Refused at the action's deadline before it was sent: no effect.
      if (effect && error instanceof ActionBudgetSpentError && !error.sent)
        state.actionEffectCount -= 1;
      throw error;
    } finally {
      unsubscribe();
    }
  }

  /**
   * Runs page work that a JavaScript dialog would block, ending it as soon as
   * a dialog is open instead of waiting out command deadlines: until the
   * dialog is answered the page cannot reply. Work that notices the dialog
   * itself (input that opened it) settles right away, and its own account of
   * what happened stands; otherwise it is abandoned and settles later.
   */
  protected async untilDialog<T>(state: TargetState, work: () => Promise<T>): Promise<T> {
    if (state.dialog) throw new DialogBlockedError(state.dialog);
    const connection = await this.ensureConnection();
    let unsubscribe: () => void = () => undefined;
    const opened = new Promise<{ kind: "dialog" }>((resolve) => {
      unsubscribe = connection.on(
        "Page.javascriptDialogOpening",
        () => resolve({ kind: "dialog" }),
        state.sessionId,
      );
    });
    const scope: DialogWorkScope = { abandoned: false };
    const settled = dialogWork.run(scope, work).then(
      (value) => ({ kind: "result" as const, value }),
      (error: unknown) => ({ kind: "error" as const, error }),
    );
    try {
      let outcome = await Promise.race([settled, opened]);
      if (outcome.kind === "dialog") {
        const dialog = outcome;
        outcome = await Promise.race([settled, delay(DIALOG_WORK_SETTLE_MS).then(() => dialog)]);
      }
      if (outcome.kind === "dialog") {
        // The work is still blocked on the page. It must never act after
        // its caller was told where it stopped.
        scope.abandoned = true;
        throw new DialogBlockedError(state.dialog);
      }
      if (outcome.kind === "result") return outcome.value;
      const error = outcome.error;
      // A typed driver outcome already says what happened. Anything else that
      // failed while a dialog is open failed because of it.
      if (
        state.dialog &&
        !(
          error instanceof DialogBlockedError ||
          error instanceof InteractionDefiniteDriverError ||
          error instanceof InteractionOutcomeUnknownDriverError
        )
      )
        throw new DialogBlockedError(state.dialog);
      throw error;
    } finally {
      unsubscribe();
    }
  }
}

function parseFrameTree(
  value: Record<string, unknown>,
  state: { count: number } = { count: 0 },
): PageFrameTree {
  state.count += 1;
  if (state.count > MAX_FRAME_TREES) {
    throw new Error("CDP frame tree exceeds its bounded envelope");
  }
  if (!isRecord(value.frame)) throw new Error("CDP returned an invalid frame tree");
  const frame = value.frame;
  if (
    typeof frame.id !== "string" ||
    typeof frame.loaderId !== "string" ||
    typeof frame.url !== "string"
  ) {
    throw new Error("CDP returned an invalid frame");
  }
  const rawChildren = value.childFrames;
  if (rawChildren !== undefined && !Array.isArray(rawChildren)) {
    throw new Error("CDP returned invalid child frames");
  }
  return {
    frame: { id: frame.id, loaderId: frame.loaderId, url: frame.url },
    childFrames: (rawChildren ?? []).map((child) => {
      if (!isRecord(child)) throw new Error("CDP returned an invalid child frame");
      return parseFrameTree(child, state);
    }),
  };
}
