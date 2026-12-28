import { isRecord } from "@opengeni/contracts/values";
import { InteractionDefiniteDriverError } from "@opengeni/interaction";
import { CdpCommandTimeoutError, CdpProtocolError, CdpTransportError } from "../cdp";
import { ActionBudgetSpentError } from "./action-budget";
import {
  ANIMATING_COVER_CLEARS_FUNCTION,
  ANIMATING_COVER_WAIT_MS,
  POINTER_TRANSPARENT_FUNCTION,
  SCROLL_INTO_VIEW_FUNCTION,
  STEADY_BOX_FUNCTION,
  STICKY_COVER_FUNCTION,
} from "./covers";
import {
  HOVER_MOVE_ATTEMPTS,
  PAGE_REACTION_READ_FUNCTION,
  PAGE_REACTION_STOP_FUNCTION,
  PAGE_REACTION_WATCH_EXPRESSION,
  PAGE_REACTION_WINDOW_MS,
  POINTER_EVENTS_NONE_REFUSAL,
  TAKES_NO_POINTER_FUNCTION,
} from "./decorations";
import { BrowserElementResolver } from "./element-resolver";
import {
  HIT_TEST_FUNCTION,
  HOVER_HIT_TEST_FUNCTION,
  SCROLL_POSITIONS_FUNCTION,
} from "./hit-testing";
import { delay, numberField } from "./limits";
import { elementGone, elementUnrendered, scrollRefusal } from "./page-errors";
import {
  SCROLL_QUIET_MS,
  SCROLL_SETTLE_LIMIT_MS,
  SCROLL_SETTLE_MAX_MS,
  SCROLL_SETTLE_SLACK_MS,
  SETTLE_FRAMES_FUNCTION,
} from "./scrolling";
import {
  COVER_DESCRIPTION_FUNCTION,
  UNREACHABLE_REASON_FUNCTION,
  VISIBLE_PART_FUNCTION,
  coverName,
  nestedControlName,
} from "./shown-parts";
import type { TargetState } from "./types";

/** Where to press on an element: what is visible, what covers it and how to bring it into view. @internal */
export class BrowserActionPoints extends BrowserElementResolver {
  /** Scroll offsets of the window, visual viewport and every composed
   * ancestor of a node, and for a node in a child frame the same around the
   * `<iframe>` element in each document holding that frame up to the page
   * (bringing the node into view can scroll any of them), read in isolated
   * worlds so page scripts cannot fake them. Null means unknown: treat any
   * scroll as an effect. */
  private async scrollPositions(
    state: TargetState,
    backendDOMNodeId: number,
    frameId: string | undefined,
  ): Promise<string | null> {
    if (frameId === undefined) return null;
    try {
      const positions = await this.callOnNode(
        state,
        backendDOMNodeId,
        SCROLL_POSITIONS_FUNCTION,
        [],
        { isolatedFrameId: frameId },
      );
      if (typeof positions !== "string") return null;
      if (!state.nodeRoute && frameId === state.frame.id) return positions;
      const holding = await this.framesHolding(state, frameId);
      if (holding === null) return null;
      const connection = await this.ensureConnection();
      const all = [positions];
      for (let index = 1; index < holding.length; index += 1) {
        const frame = holding[index - 1]!;
        const parent = holding[index]!;
        const send = <T>(method: string, params: Record<string, unknown>) =>
          connection.send<T>(method, params, { sessionId: parent.sessionId, timeoutMs: 2_000 });
        const owner = await send<{ backendNodeId?: unknown }>("DOM.getFrameOwner", {
          frameId: frame.frameId,
        });
        const world = await send<{ executionContextId?: unknown }>("Page.createIsolatedWorld", {
          frameId: parent.frameId,
          worldName: "opengeni-dom-read",
        });
        if (
          typeof owner.backendNodeId !== "number" ||
          !Number.isSafeInteger(world.executionContextId)
        )
          return null;
        const resolved = await send<{ object?: unknown }>("DOM.resolveNode", {
          backendNodeId: owner.backendNodeId,
          executionContextId: world.executionContextId,
        });
        if (!isRecord(resolved.object) || typeof resolved.object.objectId !== "string") return null;
        const objectId = resolved.object.objectId;
        try {
          const read = await send<{ result?: unknown }>("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration: SCROLL_POSITIONS_FUNCTION,
            returnByValue: true,
          });
          if (!isRecord(read.result) || typeof read.result.value !== "string") return null;
          all.push(read.result.value);
        } finally {
          void send("Runtime.releaseObject", { objectId }).catch(() => undefined);
        }
      }
      return all.join("|");
    } catch {
      return null;
    }
  }

  protected async actionPoint(
    state: TargetState,
    backendDOMNodeId: number | null,
    requireHit: boolean,
    frameId?: string,
    /** The node's frame, for a caller that passes no frameId (a drag): only
     * the wait after a scroll runs in that frame's isolated world. */
    settleFrameId?: string,
  ): Promise<{ x: number; y: number }> {
    if (backendDOMNodeId === null) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "browser node cannot receive pointer input",
      );
    }
    // Bringing the target into view is not input: a refusal before any input
    // (covered, no box) is definite whether or not the page scrolled, and the
    // observation that comes with it shows where the page now is.
    const scrollBefore = await this.scrollPositions(state, backendDOMNodeId, frameId);
    // Where scroll offsets cannot be read (a frame chain that cannot be
    // walked), whether the target moved tells whether anything scrolled.
    const boxBefore =
      scrollBefore === null
        ? await this.centerPoint(state, backendDOMNodeId).catch(() => null)
        : null;
    const effectsBeforeScroll = state.actionEffectCount;
    if (state.nodeRoute) await this.scrollFrameOwnersIntoView(state, state.nodeRoute);
    try {
      await this.sendActionTarget(state, "DOM.scrollIntoViewIfNeeded", {
        backendNodeId: backendDOMNodeId,
      });
    } catch (error) {
      // -32001: the tab's session is gone, which is not about this element.
      if (!(error instanceof CdpProtocolError) || error.code === -32_001) {
        // A scroll the page was too slow to answer is still not input.
        if (error instanceof CdpCommandTimeoutError || error instanceof ActionBudgetSpentError)
          state.actionEffectCount = effectsBeforeScroll;
        throw error;
      }
      state.actionEffectCount = effectsBeforeScroll;
      throw scrollRefusal(error.message) ?? error;
    }
    let unscrolled: boolean;
    try {
      const boxAfter =
        boxBefore === null
          ? null
          : await this.centerPoint(state, backendDOMNodeId).catch(() => null);
      unscrolled =
        scrollBefore !== null
          ? (await this.scrollPositions(state, backendDOMNodeId, frameId)) === scrollBefore
          : boxBefore !== null &&
            boxAfter !== null &&
            Math.max(Math.abs(boxAfter.x - boxBefore.x), Math.abs(boxAfter.y - boxBefore.y)) <= 2;
    } finally {
      // The scroll is not input, also when measuring it fails (a page that
      // stops answering, an action out of time): no input was sent yet.
      state.actionEffectCount = effectsBeforeScroll;
    }
    // The page reacts to a scroll on its next frames (a sticky header that
    // shrinks once the page scrolls, and the content it moves), so after one
    // the target is measured only once it has stopped moving.
    if (!unscrolled)
      await this.settleAfterScroll(state, backendDOMNodeId, frameId ?? settleFrameId);
    // The page can still be moving when the target is scrolled to: after an
    // earlier click in the same batch opened a section, the page animates its
    // own scroll to that section (or the section grows) and carries the
    // target back out of the window. Once it stops moving, it is scrolled
    // into view again, as a person follows it.
    if (
      requireHit &&
      !(await this.hitsAtCenter(state, backendDOMNodeId)) &&
      (await this.callOnNode(state, backendDOMNodeId, UNREACHABLE_REASON_FUNCTION, []).catch(
        () => null,
      )) === "outside"
    ) {
      await this.settleAfterScroll(state, backendDOMNodeId, frameId ?? settleFrameId);
      const retryBefore = await this.scrollPositions(state, backendDOMNodeId, frameId);
      const effectsBeforeRetry = state.actionEffectCount;
      await this.sendActionTarget(state, "DOM.scrollIntoViewIfNeeded", {
        backendNodeId: backendDOMNodeId,
      }).catch((error: unknown) => {
        if (error instanceof CdpProtocolError && error.code === -32_001) throw error;
      });
      // As above: the scroll is not input, whether or not it moved the page
      // or was answered in time.
      state.actionEffectCount = effectsBeforeRetry;
      if (
        retryBefore === null ||
        (await this.scrollPositions(state, backendDOMNodeId, frameId)) !== retryBefore
      )
        await this.settleAfterScroll(state, backendDOMNodeId, frameId ?? settleFrameId);
    }
    let point = await this.centerPoint(state, backendDOMNodeId).catch(async (error: unknown) => {
      throw (
        (await this.unmeasuredRefusal(state, backendDOMNodeId, frameId ?? settleFrameId, error)) ??
        error
      );
    });
    // A cover still animating away (a dialog fading out after its close
    // button was pressed in the same batch) is waited out, as a person waits.
    if (
      requireHit &&
      !(await this.hitsAtCenter(state, backendDOMNodeId)) &&
      (await this.callOnNode(
        state,
        backendDOMNodeId,
        ANIMATING_COVER_CLEARS_FUNCTION,
        [{ value: ANIMATING_COVER_WAIT_MS }],
        frameId === undefined || this.engine === "lightpanda" ? {} : { isolatedFrameId: frameId },
      ).catch(() => false)) === true
    )
      point = await this.centerPoint(state, backendDOMNodeId);
    if (requireHit && !(await this.hitsAtCenter(state, backendDOMNodeId))) {
      const visible =
        (await this.revealFromStickyCover(state, backendDOMNodeId, frameId)) ??
        (await this.visiblePartPoint(state, backendDOMNodeId));
      if (
        visible === null &&
        (await this.centerClippedTarget(state, backendDOMNodeId, frameId, settleFrameId))
      ) {
        return await this.centerPoint(state, backendDOMNodeId);
      }
      if (visible && "nested" in visible) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          `browser element is out of view apart from ${visible.nested}, a separate control inside it, so a click would reach only that control; scroll the page or panel back to the element, or use another control`,
          true,
        );
      }
      const revealed =
        visible ?? (await this.revealByHover(state, backendDOMNodeId, frameId, point));
      if (!revealed || "unreactedSince" in revealed) {
        // A target that shows but, even after the hover, turns the pointer
        // off for itself and all it holds (often a control disabled by a
        // class) gets that refusal, not one naming what its click falls
        // through to. It stays definite when the page did not react to the
        // hover's move: then nothing reached anything that acts on input.
        if (
          (await this.callOnNode(
            state,
            backendDOMNodeId,
            TAKES_NO_POINTER_FUNCTION,
            [],
            frameId === undefined || this.engine === "lightpanda"
              ? {}
              : { isolatedFrameId: frameId },
          ).catch(() => false)) === true
        ) {
          if (revealed) state.actionEffectCount = revealed.unreactedSince;
          throw new InteractionDefiniteDriverError(
            "invalid_action",
            POINTER_EVENTS_NONE_REFUSAL,
            true,
          );
        }
        const cover = await this.coveringElement(state, backendDOMNodeId);
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          cover
            ? cover.shown
              ? `browser element is covered by ${cover.description} where it shows`
              : `browser element is covered by ${cover.description} at its center`
            : ((await this.unreachableReason(state, backendDOMNodeId)) ??
                "browser element is covered or not pointer-actionable"),
          true,
        );
      }
      point = revealed;
    }
    return point;
  }

  /**
   * The definite refusal for a target Chromium could not measure: the page
   * removed or replaced it (a list that renders its rows anew as it scrolls,
   * possibly while the driver waited for the scroll to settle), or it is no
   * longer rendered. Null for any other failure, which stays as it is.
   */
  private async unmeasuredRefusal(
    state: TargetState,
    backendDOMNodeId: number,
    frameId: string | undefined,
    error: unknown,
  ): Promise<InteractionDefiniteDriverError | null> {
    // -32001: the tab's session is gone, which is not about this element.
    if (!(error instanceof CdpProtocolError) || error.code === -32_001) return null;
    const known = scrollRefusal(error.message);
    if (known || !/could not compute box model/iu.test(error.message)) return known;
    // Read in an isolated world where there is one, out of reach of page
    // scripts that redefine isConnected.
    const connected = await this.callOnNode(
      state,
      backendDOMNodeId,
      "function () { return this.isConnected; }",
      [],
      frameId === undefined || this.engine === "lightpanda" ? {} : { isolatedFrameId: frameId },
    ).catch(() => false);
    return connected === true ? elementUnrendered() : elementGone();
  }

  /**
   * Waits, briefly and best effort, for the target to stop moving after the
   * driver scrolled it into view: until its box has not changed for
   * SCROLL_QUIET_MS of drawn frames, SCROLL_SETTLE_LIMIT_MS while it keeps
   * moving, or SCROLL_SETTLE_MAX_MS by the driver's own clock. It runs in an
   * isolated world, out of reach of page scripts that replace their timers
   * or frame callbacks; without a frame to hold that world, and in a hidden
   * tab or an engine without frames, there is no wait.
   */
  private async settleAfterScroll(
    state: TargetState,
    backendDOMNodeId: number,
    frameId: string | undefined,
  ): Promise<void> {
    if (this.engine === "lightpanda" || frameId === undefined) return;
    await Promise.race([
      this.callOnNode(
        state,
        backendDOMNodeId,
        STEADY_BOX_FUNCTION,
        [
          { value: SCROLL_QUIET_MS },
          { value: SCROLL_SETTLE_LIMIT_MS },
          { value: SCROLL_SETTLE_MAX_MS },
        ],
        { isolatedFrameId: frameId },
      ).catch(() => undefined),
      delay(SCROLL_SETTLE_MAX_MS + SCROLL_SETTLE_SLACK_MS),
    ]);
  }

  private async centerPoint(
    state: TargetState,
    backendDOMNodeId: number,
  ): Promise<{ x: number; y: number }> {
    // The middle of the border box, where the hit tests look: the content
    // box's middle lies elsewhere in an element padded more on one side.
    const result = await this.sendTarget<{ model?: unknown }>(state, "DOM.getBoxModel", {
      backendNodeId: backendDOMNodeId,
    });
    if (!isRecord(result.model) || !Array.isArray(result.model.border)) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "browser element has no visible action point",
        true,
      );
    }
    const numbers = result.model.border.filter(
      (value): value is number => typeof value === "number" && Number.isFinite(value),
    );
    if (numbers.length < 8) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "browser element has no visible action point",
        true,
      );
    }
    const xs = [numbers[0]!, numbers[2]!, numbers[4]!, numbers[6]!];
    const ys = [numbers[1]!, numbers[3]!, numbers[5]!, numbers[7]!];
    // A box inside a cross-origin frame is in that frame's viewport space.
    const offset = state.nodeRoute
      ? await this.frameOffset(state, state.nodeRoute)
      : { x: 0, y: 0 };
    return {
      x: offset.x + xs.reduce((sum, value) => sum + value, 0) / xs.length,
      y: offset.y + ys.reduce((sum, value) => sum + value, 0) / ys.length,
    };
  }

  private async hitsAtCenter(state: TargetState, backendDOMNodeId: number): Promise<boolean> {
    return (await this.callOnNode(state, backendDOMNodeId, HIT_TEST_FUNCTION, [])) === true;
  }

  /**
   * A target whose center lies outside the window or outside a container's
   * clip (a header the page slides up as its content scrolls, a row cut off
   * at a panel's edge) can still show part of itself, which is where a person
   * clicks. Only used when nothing else is at the center, or when the center
   * is clipped away (the browser's hit stack there leaves the target out, so
   * what is on top, such as the panel beside a tree's side panel, is not over
   * it). A target covered by another element, at its center or at the middle
   * of the part that shows, keeps that refusal. Returns a point on the
   * visible part, nearest its middle, that reaches the target itself, not a
   * separate control nested inside it; `nested` names that control when it
   * is all that shows; null otherwise.
   */
  private async visiblePartPoint(
    state: TargetState,
    backendDOMNodeId: number,
  ): Promise<{ x: number; y: number } | { nested: string } | null> {
    const box = await this.sendTarget<{ model?: unknown }>(state, "DOM.getBoxModel", {
      backendNodeId: backendDOMNodeId,
    }).catch(() => null);
    if (!box || !isRecord(box.model) || !Array.isArray(box.model.border)) return null;
    const quad = box.model.border.filter(
      (value): value is number => typeof value === "number" && Number.isFinite(value),
    );
    if (quad.length < 8) return null;
    // Corners: top-left, top-right, bottom-right, bottom-left. The page
    // samples its axis-aligned bounding box, which is the border box only
    // when the element is not rotated or skewed; otherwise skip this path.
    const [x1, y1, x2, y2, x4, y4] = [quad[0]!, quad[1]!, quad[2]!, quad[3]!, quad[6]!, quad[7]!];
    // It must also keep its orientation: mirrored (scaleX(-1)) or turned
    // (180°) boxes map the page's offsets onto the wrong side. An empty box
    // (a link whose box does not hold its content) has none to lose.
    if (Math.abs(y2 - y1) > 0.5 || Math.abs(x4 - x1) > 0.5 || x2 < x1 || y4 < y1) return null;
    const { bounds, offset } = await this.pageWindowInFrame(state);
    const found = await this.callOnNode(state, backendDOMNodeId, VISIBLE_PART_FUNCTION, [
      { value: bounds },
    ]).catch(() => null);
    if (isRecord(found) && isRecord(found.nested)) {
      return { nested: nestedControlName(found.nested) };
    }
    if (!isRecord(found)) return null;
    const { x: dx, y: dy, width, height } = found;
    if (
      typeof dx !== "number" ||
      typeof dy !== "number" ||
      typeof width !== "number" ||
      typeof height !== "number" ||
      ![dx, dy, width, height].every(Number.isFinite)
    )
      return null;
    // The page measures in its own CSS pixels; the box model in the tab's,
    // which differ by any scale applied to the target. An empty box shows no
    // scale, so none is assumed.
    const scaleX = width > 0 && x2 > x1 ? (x2 - x1) / width : 1;
    const scaleY = height > 0 && y4 > y1 ? (y4 - y1) / height : 1;
    return { x: offset.x + x1 + dx * scaleX, y: offset.y + y1 + dy * scaleY };
  }

  /** A cross-origin frame cannot see how much of its window the page shows:
   * the page's window in the target frame's own coordinates (null bounds in
   * the page's own frames), and that frame's offset in the page. */
  private async pageWindowInFrame(state: TargetState): Promise<{
    bounds: { left: number; top: number; right: number; bottom: number } | null;
    offset: { x: number; y: number };
  }> {
    if (!state.nodeRoute) return { bounds: null, offset: { x: 0, y: 0 } };
    const offset = await this.frameOffset(state, state.nodeRoute);
    const { viewport } = await this.layoutMetrics(state);
    return {
      bounds: {
        left: -offset.x,
        top: -offset.y,
        right: viewport.width - offset.x,
        bottom: viewport.height - offset.y,
      },
      offset,
    };
  }

  /** Why a target nothing else covers still cannot take the pointer, as a
   * refusal that says what to do instead; null when no reason is known. */
  private async unreachableReason(
    state: TargetState,
    backendDOMNodeId: number,
  ): Promise<string | null> {
    const reason = await this.callOnNode(
      state,
      backendDOMNodeId,
      UNREACHABLE_REASON_FUNCTION,
      [],
    ).catch(() => null);
    switch (reason) {
      case "pointer-events":
        return POINTER_EVENTS_NONE_REFUSAL;
      case "outside":
        return "browser element is out of view: nothing is at its center, which lies outside the window; scroll the page or panel back to it, or use another control";
      case "clipped":
        return "browser element is out of view: only its own container is at its center, where it is clipped or hidden; scroll the page or panel back to it, or use another control";
      case "cut-off":
        return "browser element is out of view: it lies past the clipped edge of a panel or container that holds it; scroll that panel to it, or use another control";
      default:
        return null;
    }
  }

  /** A short role-and-label description of what receives pointer input
   * instead of the target, or null when nothing else does. That is checked at
   * the target's center, or (`shown`) at the middle of the part of it that
   * shows when it does not show at its center (cut off at a panel's edge):
   * an element beside that panel is not over the target there. */
  private async coveringElement(
    state: TargetState,
    backendDOMNodeId: number,
  ): Promise<{ description: string; shown: boolean } | null> {
    try {
      const { bounds } = await this.pageWindowInFrame(state);
      const value = await this.callOnNode(state, backendDOMNodeId, COVER_DESCRIPTION_FUNCTION, [
        { value: bounds },
      ]);
      if (typeof value === "string" && value) {
        return { description: coverName(value), shown: false };
      }
      if (isRecord(value) && typeof value.shown === "string" && value.shown) {
        return { description: coverName(value.shown), shown: true };
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Row actions and toolbar buttons are often hidden and pointer-transparent
   * until the pointer is over their row or card (CSS :hover). The hit test
   * then lands on the target's own ancestor. A person moves the pointer onto
   * the spot first, so do the same and test again. The frame applies the
   * hover only once the move reaches it, which for a frame rendered in its
   * own process comes after the move's command has returned, and a row that
   * waits for the pointer to rest applies it later still; so the hit is
   * tested again on the frame's next drawn frames until it lands, for as
   * long as the page is watched for a reaction. The move is real input, so a
   * refusal after it is an unknown outcome. Chromium routes a move into a
   * frame rendered in its own process only once it knows where that frame
   * draws, so a move can land on the page holding the frame instead and
   * leave nothing in the frame under the pointer; a person's pointer keeps
   * moving and reaches it, so the move is sent again (at most
   * HOVER_MOVE_ATTEMPTS in all) while the frame shows no pointer. Returns the
   * action point; null when the target is not hover-revealed; or, when it
   * stays unreachable, null, or `unreactedSince`, the effect count from
   * before the first move, when the page provably did not react to any move
   * (see watchPageReaction).
   */
  private async revealByHover(
    state: TargetState,
    backendDOMNodeId: number,
    frameId: string | undefined,
    point: { x: number; y: number },
  ): Promise<{ x: number; y: number } | { unreactedSince: number } | null> {
    if (frameId === undefined) return null;
    const transparent = await this.callOnNode(
      state,
      backendDOMNodeId,
      POINTER_TRANSPARENT_FUNCTION,
      [],
      { isolatedFrameId: frameId },
    ).catch(() => false);
    if (transparent !== true) return null;
    const watch = await this.watchPageReaction(state);
    const effectsBeforeMove = state.actionEffectCount;
    try {
      const firstMovedAt = performance.now();
      let movedAt = firstMovedAt;
      for (let moves = 1; ; moves += 1) {
        await this.sendActionTarget(state, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: point.x,
          y: point.y,
        });
        const remainingMs = Math.max(0, PAGE_REACTION_WINDOW_MS - (performance.now() - movedAt));
        const hover = await this.callOnNode(
          state,
          backendDOMNodeId,
          HOVER_HIT_TEST_FUNCTION,
          [{ value: remainingMs }],
          { isolatedFrameId: frameId },
        );
        if (hover === "hit") return await this.centerPoint(state, backendDOMNodeId);
        if (hover !== "unpointed" || moves >= HOVER_MOVE_ATTEMPTS) break;
        movedAt = performance.now();
      }
      // A move sent again is watched for a whole window after it, too.
      return watch && (await watch.unchanged(movedAt - firstMovedAt))
        ? { unreactedSince: effectsBeforeMove }
        : null;
    } finally {
      watch?.release();
    }
  }

  /**
   * Watches, from just before a pointer move, the document of every frame in
   * the tab, each in the session that renders it: besides the target's frame,
   * the move reaches the frames holding it, as the pointer passes into them,
   * and whichever frame the pointer leaves. After it, `unchanged` watches
   * each until PAGE_REACTION_WINDOW_MS after the move, or after the last of
   * the moves when `sinceFirstMoveMs` says how long after the first it came
   * (and two drawn frames), and tells whether nothing changed in any (no
   * element, attribute or text, no focus or address change), so the page did
   * not act on the moves; it answers as soon as one changes. Hover styling
   * alone changes none of these. Null where it cannot watch them all.
   */
  private async watchPageReaction(state: TargetState): Promise<{
    unchanged: (sinceFirstMoveMs?: number) => Promise<boolean>;
    release: () => void;
  } | null> {
    if (this.engine === "lightpanda") return null;
    const connection = await this.ensureConnection();
    const watches: Array<{ sessionId: string; objectId: string }> = [];
    const call = (
      watch: (typeof watches)[number],
      functionDeclaration: string,
      args: Array<{ value: unknown }> = [],
    ) =>
      connection.send<{ result?: unknown }>(
        "Runtime.callFunctionOn",
        {
          objectId: watch.objectId,
          functionDeclaration,
          arguments: args,
          returnByValue: true,
          awaitPromise: true,
        },
        { sessionId: watch.sessionId, timeoutMs: 2_000 },
      );
    const release = () => {
      for (const watch of watches.splice(0))
        void call(watch, PAGE_REACTION_STOP_FUNCTION)
          .catch(() => undefined)
          .finally(() =>
            connection
              .send(
                "Runtime.releaseObject",
                { objectId: watch.objectId },
                {
                  sessionId: watch.sessionId,
                },
              )
              .catch(() => undefined),
          );
    };
    try {
      const frames = await this.tabFrames(state);
      const started = await Promise.allSettled(
        frames.map(async (frame) => {
          const world = await connection.send<{ executionContextId?: unknown }>(
            "Page.createIsolatedWorld",
            { frameId: frame.frameId, worldName: "opengeni-dom-read" },
            { sessionId: frame.sessionId, timeoutMs: 2_000 },
          );
          if (!Number.isSafeInteger(world.executionContextId)) return false;
          const evaluated = await connection.send<{ result?: unknown; exceptionDetails?: unknown }>(
            "Runtime.evaluate",
            {
              contextId: world.executionContextId,
              expression: PAGE_REACTION_WATCH_EXPRESSION,
              returnByValue: false,
            },
            { sessionId: frame.sessionId, timeoutMs: 2_000 },
          );
          if (
            evaluated.exceptionDetails ||
            !isRecord(evaluated.result) ||
            typeof evaluated.result.objectId !== "string"
          )
            return false;
          watches.push({ sessionId: frame.sessionId, objectId: evaluated.result.objectId });
          return true;
        }),
      );
      const failure = started.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
      if (started.some((result) => result.status === "fulfilled" && !result.value)) {
        release();
        return null;
      }
      return {
        // Unchanged only when every document stayed unchanged; the first one
        // that changed answers at once.
        unchanged: (sinceFirstMoveMs = 0) =>
          new Promise<boolean>((resolve) => {
            let pending = watches.length;
            if (pending === 0) resolve(false);
            for (const watch of watches)
              void call(watch, PAGE_REACTION_READ_FUNCTION, [
                { value: PAGE_REACTION_WINDOW_MS + Math.max(0, sinceFirstMoveMs) },
              ])
                .catch(() => null)
                .then((read) => {
                  if (!isRecord(read?.result) || read.result.value !== true) resolve(false);
                  else if (--pending === 0) resolve(true);
                });
          }),
        release,
      };
    } catch (error) {
      release();
      if (error instanceof CdpTransportError && !(error instanceof CdpCommandTimeoutError))
        throw error;
      return null;
    }
  }

  /**
   * Sticky table columns and headers, and fixed toolbars, can cover a target
   * that Chromium already considers in view, so scrolling "if needed" does
   * nothing. A person scrolls the container until the target clears the bar;
   * try the same with other scroll alignments. A layer over the whole viewport
   * (a modal or its backdrop) is not scrolled past, so that refusal stays
   * definite. Returns the new action point, or null when still covered.
   */
  private async revealFromStickyCover(
    state: TargetState,
    backendDOMNodeId: number,
    frameId: string | undefined,
  ): Promise<{ x: number; y: number } | null> {
    if (frameId === undefined) return null;
    const sticky = await this.callOnNode(state, backendDOMNodeId, STICKY_COVER_FUNCTION, [], {
      isolatedFrameId: frameId,
    }).catch(() => false);
    if (sticky !== true) return null;
    for (const alignment of ["end", "center", "start"] as const) {
      // Like the scroll into view, not input: a refusal after it is definite.
      await this.callOnNode(state, backendDOMNodeId, SCROLL_INTO_VIEW_FUNCTION, [
        { value: alignment },
      ]);
      // Layout that reacts to the scroll, such as a popover that follows its
      // anchor, catches up on the next frames. Test the hit after it has.
      await this.callOnNode(state, backendDOMNodeId, SETTLE_FRAMES_FUNCTION, [], {
        isolatedFrameId: frameId,
      });
      if (await this.hitsAtCenter(state, backendDOMNodeId)) {
        return await this.centerPoint(state, backendDOMNodeId);
      }
    }
    return null;
  }

  /**
   * Brings a target that shows nowhere into view by centering it in the
   * containers that scroll it. A scroller that an ancestor clips (a carousel
   * wider than the page column that clips its overflow) can hold the target
   * inside its own box but past the ancestor's edge: Chromium's scroll into
   * view then counts the target as in view and leaves it there. Like that
   * scroll, this is not input, and a scroll that moved nothing is no effect,
   * so a refusal after it stays definite. A target something covers is left
   * where it is, refused naming the cover. True when the target then takes
   * the pointer at its center.
   */
  private async centerClippedTarget(
    state: TargetState,
    backendDOMNodeId: number,
    frameId: string | undefined,
    settleFrameId: string | undefined,
  ): Promise<boolean> {
    const reason = await this.callOnNode(
      state,
      backendDOMNodeId,
      UNREACHABLE_REASON_FUNCTION,
      [],
    ).catch(() => null);
    if (reason !== "outside" && reason !== "clipped" && reason !== "cut-off") return false;
    if (await this.coveringElement(state, backendDOMNodeId)) return false;
    const before = await this.scrollPositions(state, backendDOMNodeId, frameId);
    const effectsBefore = state.actionEffectCount;
    const scrolled = await this.callOnNode(state, backendDOMNodeId, SCROLL_INTO_VIEW_FUNCTION, [
      { value: "center" },
    ]).catch(() => false);
    if (
      scrolled !== true ||
      (before !== null && (await this.scrollPositions(state, backendDOMNodeId, frameId)) === before)
    ) {
      state.actionEffectCount = effectsBefore;
      return false;
    }
    await this.settleAfterScroll(state, backendDOMNodeId, frameId ?? settleFrameId);
    return await this.hitsAtCenter(state, backendDOMNodeId);
  }

  protected async viewportPoint(
    state: TargetState,
    x: number,
    y: number,
  ): Promise<{ x: number; y: number }> {
    const viewport = await this.evaluate(
      state,
      "({ width: window.innerWidth, height: window.innerHeight })",
    );
    if (!isRecord(viewport)) throw new Error("browser returned invalid viewport dimensions");
    const width = numberField(viewport, "width");
    const height = numberField(viewport, "height");
    if (width === null || height === null || width <= 0 || height <= 0) {
      throw new Error("browser returned invalid viewport dimensions");
    }
    if (x < 0 || y < 0 || x > width || y > height) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "browser pointer coordinate is outside the current viewport",
        true,
      );
    }
    return { x, y };
  }
}
