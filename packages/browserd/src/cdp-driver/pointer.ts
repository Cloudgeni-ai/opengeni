import type { BrowserAction } from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import {
  InteractionDefiniteDriverError,
  InteractionOutcomeUnknownDriverError,
} from "@opengeni/interaction";
import { randomUUID } from "node:crypto";
import { CdpProtocolError } from "../cdp";
import { BrowserActionPoints } from "./action-points";
import { POINTER_LABELLED_FUNCTION, POINTER_LABEL_FUNCTION } from "./checkable-controls";
import { DECORATION_PRESS_FUNCTION, TAKES_NO_POINTER_FUNCTION } from "./decorations";
import {
  GUARD_DOCUMENT_GONE,
  HIT_TARGET_GUARD_FUNCTION,
  HIT_TARGET_GUARD_WORLD,
  HIT_TARGET_VERDICT_BINDING,
  type HitTargetGuard,
  type HitTargetVerdict,
  hitTargetVerdict,
} from "./hit-target-guard";
import { coverName } from "./shown-parts";
import type { TargetState } from "./types";

/** Clicks, drags and other pointer input, guarded so that a press lands on the intended element. @internal */
export class BrowserPointer extends BrowserActionPoints {
  protected async clickNode(
    state: TargetState,
    backendDOMNodeId: number | null,
    button: "left" | "right" | "middle",
    count: 1 | 2,
    frameId?: string,
  ): Promise<void> {
    // A control the page draws through its label (a checkbox that takes no
    // pointer input under a styled box) is clicked where a person clicks it:
    // on the label's box or plain text, which activates the control. Never
    // on a link or other control inside the label; without such a spot the
    // control keeps its refusal.
    if (
      backendDOMNodeId !== null &&
      (await this.callOnNode(state, backendDOMNodeId, POINTER_LABELLED_FUNCTION, []).catch(
        () => false,
      )) === true
    ) {
      // Where the label lands is read with the control in view.
      await this.actionPoint(state, backendDOMNodeId, false, frameId);
      backendDOMNodeId =
        (await this.relatedNode(state, backendDOMNodeId, POINTER_LABEL_FUNCTION, [])) ??
        backendDOMNodeId;
    }
    // A decoration that takes no pointer input over a control that does (a
    // chevron icon drawn on its combobox) is pressed where it shows, as a
    // person presses it: the click reaches that control, which the hit guard
    // then expects. A control is never a decoration: one that takes no
    // pointer input keeps its refusal. Only a decoration already in view is
    // pressed this way, so nothing scrolls before it is known to have such a
    // control.
    let point: { x: number; y: number } | null = null;
    if (
      backendDOMNodeId !== null &&
      (await this.callOnNode(state, backendDOMNodeId, TAKES_NO_POINTER_FUNCTION, []).catch(
        () => false,
      )) === true
    ) {
      const pressed = await this.relatedNode(
        state,
        backendDOMNodeId,
        DECORATION_PRESS_FUNCTION,
        [],
      );
      if (pressed !== null) {
        point = await this.actionPoint(state, backendDOMNodeId, false, frameId);
        backendDOMNodeId = pressed;
      }
    }
    point ??= await this.actionPoint(state, backendDOMNodeId, true, frameId);
    const { x, y, sessionId } = await this.clickInput(state, point);
    const input = sessionId === undefined ? {} : { sessionId };
    const hidden = await this.hiddenWithoutFocusEmulation(state);
    const guard = await this.installHitTargetGuard(state, backendDOMNodeId, frameId);
    try {
      let markSent: () => void = () => undefined;
      const sent = new Promise<void>((resolve) => {
        markSent = resolve;
      });
      const moved = this.sendActionTarget(
        state,
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x, y },
        { ...input, onSent: markSent },
      );
      // A hidden page holds the pointer's move until it draws a frame, which
      // it does not, and Chrome acknowledges it only after about five
      // seconds. The press is not held back that long: sent after the move,
      // it has the page take the move first and run its handlers for it
      // before the press. The guard stays armed until it has judged the
      // press, however long those handlers take.
      if (hidden) {
        moved.catch(() => undefined);
        await Promise.race([sent, moved]);
      } else {
        await moved;
      }
      for (let clickCount = 1; clickCount <= count; clickCount += 1) {
        // Only a single click in the page's own frame can be finished on a
        // new attachment: input to a frame of its own needs that frame's
        // session, which a new attachment does not keep.
        if (count === 1 && sessionId === undefined && guard?.reported)
          state.pendingClick = { x, y, button, verdicts: guard.verdicts };
        await this.sendActionTarget(
          state,
          "Input.dispatchMouseEvent",
          { type: "mousePressed", x, y, button, clickCount },
          input,
        );
        await this.sendActionTarget(
          state,
          "Input.dispatchMouseEvent",
          { type: "mouseReleased", x, y, button, clickCount },
          input,
        );
        delete state.pendingClick;
      }
      if (hidden) await moved;
    } catch (error) {
      // The input already fails or pauses this action (a JavaScript dialog,
      // an unresponsive tab), and reading the guard back now could wait on
      // the same page. The next action removes it, and it disarms itself
      // after a few seconds regardless.
      if (guard !== null) {
        // A press whose tab's debugging ended under it may still be finished
        // on a new attachment (see finishClickOnNewAttachment), which needs
        // the guard's report that it reached the element. Over the
        // extension bridge that report can still be on its way; take it in
        // first. Bounded, and never waits on the page.
        if (state.pendingClick) {
          await this.ensureConnection()
            .then((connection) => connection.flushEvents?.())
            .catch(() => undefined);
        }
        guard.stopReports();
        state.unsettledHitTargetGuards.push(guard);
      }
      throw error;
    }
    if (guard === null) return;
    const blocked = await this.settleHitTargetGuard(state, guard, count);
    if (blocked !== null) {
      // The pointer did move there, so whatever its arrival did stands, and
      // the refusal is reported as an unknown outcome. A press that fell
      // outside the target's own box found it moved away (the page was still
      // reacting to a scroll, or to the pointer's arrival), not covered.
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        blocked.moved
          ? `browser element moved as the click was sent, so the press fell on ${coverName(blocked.name)}; the click was not delivered; click it again`
          : `browser element is covered by ${coverName(blocked.name)} at its center; the click was not delivered`,
        true,
      );
    }
  }

  /**
   * Installs the hit-target guard for one click, before any pointer input, and
   * returns a handle to it. Only an engine without the guard (Lightpanda, which
   * has no compositor hit testing to race) clicks unguarded; on Chromium a
   * guard that cannot be installed refuses the click instead of sending it
   * unverified. When the target's frame is known the listeners live in an
   * isolated world, out of page scripts' reach, and also report each press's
   * verdict as it happens, so the verdict survives the document going away
   * before it is read back.
   */
  private async installHitTargetGuard(
    state: TargetState,
    backendDOMNodeId: number | null,
    frameId: string | undefined,
  ): Promise<HitTargetGuard | null> {
    if (this.engine === "lightpanda") return null;
    if (backendDOMNodeId === null) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "browser node cannot receive pointer input",
      );
    }
    const connection = await this.ensureConnection();
    const reportSession = this.commandSession(state, "Runtime.addBinding");
    const token = randomUUID();
    const verdicts: Array<HitTargetVerdict | null> = [];
    let stopReports: () => void = () => undefined;
    let executionContextId: number | undefined;
    if (frameId !== undefined) {
      const world = await this.sendTarget<{ executionContextId?: unknown }>(
        state,
        "Page.createIsolatedWorld",
        { frameId, worldName: HIT_TARGET_GUARD_WORLD },
      );
      if (!Number.isSafeInteger(world.executionContextId)) {
        throw new Error("CDP did not create an isolated world for the click guard");
      }
      executionContextId = world.executionContextId as number;
      // Exposed only to the guard's isolated world; the page cannot see or
      // call it. Chrome reports calls without the Runtime domain enabled.
      await this.sendTarget(state, "Runtime.addBinding", {
        name: HIT_TARGET_VERDICT_BINDING,
        executionContextName: HIT_TARGET_GUARD_WORLD,
      });
      stopReports = connection.on(
        "Runtime.bindingCalled",
        (event) => {
          if (event.params.name !== HIT_TARGET_VERDICT_BINDING) return;
          if (typeof event.params.payload !== "string") return;
          let report: unknown;
          try {
            report = JSON.parse(event.params.payload);
          } catch {
            return;
          }
          if (!isRecord(report) || report.token !== token) return;
          verdicts.push(hitTargetVerdict(report.blocked));
        },
        reportSession,
      );
    }
    try {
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
      const nodeObjectId = resolved.object.objectId;
      try {
        const installed = await this.sendTarget<{ result?: unknown; exceptionDetails?: unknown }>(
          state,
          "Runtime.callFunctionOn",
          {
            objectId: nodeObjectId,
            functionDeclaration: HIT_TARGET_GUARD_FUNCTION,
            arguments: [{ value: token }],
          },
        );
        if (installed.exceptionDetails || !isRecord(installed.result)) {
          throw new Error("browser click guard could not be installed");
        }
        if (typeof installed.result.objectId !== "string") {
          // The guard function returns null only for a detached element.
          throw new InteractionDefiniteDriverError(
            "locator_not_found",
            "browser element is no longer present",
          );
        }
        return {
          objectId: installed.result.objectId,
          reported: executionContextId !== undefined,
          verdicts,
          stopReports,
        };
      } finally {
        // Not awaited: CDP runs a session's commands in order, and nothing
        // waits on the release.
        void this.sendTarget(state, "Runtime.releaseObject", { objectId: nodeObjectId }).catch(
          () => undefined,
        );
      }
    } catch (error) {
      stopReports();
      throw error;
    }
  }

  /**
   * Removes the guard's listeners and returns what it held back, or null when
   * every press reached the target. When the guarded document is gone before
   * the readback (the click, a hover effect, a timer or a navigation replaced
   * or detached it), the verdicts the guard reported as each press happened
   * decide; without a verdict for every press, and on any other failure, it
   * is unknown whether the click reached the target, and the error says so.
   */
  private async settleHitTargetGuard(
    state: TargetState,
    guard: HitTargetGuard,
    presses: number,
  ): Promise<HitTargetVerdict | null> {
    const unknown = () =>
      new InteractionOutcomeUnknownDriverError(
        "outcome_unknown",
        "browser click was sent, but whether it reached the element could not be confirmed; check the page before continuing",
      );
    let settled: { result?: unknown; exceptionDetails?: unknown };
    try {
      settled = await this.sendTarget<{ result?: unknown; exceptionDetails?: unknown }>(
        state,
        "Runtime.callFunctionOn",
        {
          objectId: guard.objectId,
          functionDeclaration: "function () { return this.settle(); }",
          returnByValue: true,
        },
      );
    } catch (error) {
      if (error instanceof CdpProtocolError && GUARD_DOCUMENT_GONE.test(error.message)) {
        // Over the extension bridge, the reports the guard sent before its
        // document went away can still be on their way; take them in first.
        try {
          await (await this.ensureConnection()).flushEvents?.();
        } catch {
          // The verdicts already in decide, as without a bridge.
        }
        guard.stopReports();
        const blocked = guard.verdicts.find((verdict) => verdict !== null);
        if (blocked !== undefined) return blocked;
        if (guard.reported && guard.verdicts.length >= presses) return null;
        throw unknown();
      }
      guard.stopReports();
      if (!(error instanceof CdpProtocolError)) throw error;
      throw unknown();
    }
    guard.stopReports();
    void this.sendTarget(state, "Runtime.releaseObject", { objectId: guard.objectId }).catch(
      () => undefined,
    );
    const value = isRecord(settled.result) ? settled.result.value : undefined;
    if (value === "unpressed") {
      // Chrome sent the press but the page never received it: something
      // outside the page took it. A browser prompt that holds the tab's input
      // (a passkey request the browser shows its own dialog for, a permission
      // prompt) does this to every click until it closes, so repeating the
      // click does not help; a frame over the element can also take it.
      throw new InteractionOutcomeUnknownDriverError(
        "outcome_unknown",
        "browser click was sent, but the page never received the press: something outside the page took it, such as a browser prompt holding the tab's input (a passkey or permission request) or a frame over the element. Clicking again will not help while a prompt stays open; check the page and the screen before continuing",
      );
    }
    const verdict = hitTargetVerdict(value);
    if (settled.exceptionDetails || (value !== null && verdict === null)) {
      throw unknown();
    }
    return verdict === null || verdict.name === "" ? null : verdict;
  }

  /**
   * Where a click on a node goes. A node in a cross-origin frame is clicked
   * through that frame's own session, in its local coordinates. Sent to the
   * page at page coordinates, Chrome routes the event into the frame by the
   * compositor's hit-test data, which can lag a freshly loaded frame: the
   * click then lands on nothing although Blink's hit test passed (seen headed
   * with a CAPTCHA widget, about one click in five).
   */
  private async clickInput(
    state: TargetState,
    point: { x: number; y: number },
  ): Promise<{ x: number; y: number; sessionId?: string }> {
    const route = state.nodeRoute;
    if (!route) return point;
    const offset = await this.frameOffset(state, route);
    return { x: point.x - offset.x, y: point.y - offset.y, sessionId: route.sessionId };
  }

  protected async dragNodes(
    state: TargetState,
    fromBackendNodeId: number | null,
    toBackendNodeId: number | null,
    fromFrameId: string,
    toFrameId: string,
  ): Promise<void> {
    const from = await this.actionPoint(state, fromBackendNodeId, true, undefined, fromFrameId);
    await this.dragPoints(
      state,
      from,
      () => this.actionPoint(state, toBackendNodeId, false, undefined, toFrameId),
      "left",
    );
  }

  protected async dispatchPointerAction(
    state: TargetState,
    action: Extract<BrowserAction, { type: "pointer" }>,
  ): Promise<void> {
    const start = await this.viewportPoint(state, action.x, action.y);
    const button = action.button ?? "left";
    switch (action.action) {
      case "move":
        await this.sendActionTarget(state, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: start.x,
          y: start.y,
        });
        return;
      case "click":
      case "double_click": {
        if (action.action === "click" && action.clickCount === 2) {
          await this.clickPoint(state, start, button, 2, 2);
        } else {
          await this.clickPoint(state, start, button, action.action === "click" ? 1 : 2);
        }
        return;
      }
      case "scroll":
        await this.sendActionTarget(state, "Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: start.x,
          y: start.y,
          deltaX: action.deltaX ?? 0,
          deltaY: action.deltaY ?? 0,
        });
        return;
      case "drag": {
        if (action.endX === undefined || action.endY === undefined) {
          throw new InteractionDefiniteDriverError(
            "invalid_action",
            "browser pointer drag requires an end coordinate",
          );
        }
        const end = await this.viewportPoint(state, action.endX, action.endY);
        await this.dragPoints(state, start, end, button);
        return;
      }
    }
  }

  private async clickPoint(
    state: TargetState,
    point: { x: number; y: number },
    button: "left" | "right" | "middle",
    count: 1 | 2,
    firstCount: 1 | 2 = 1,
  ): Promise<void> {
    await this.sendActionTarget(state, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: point.x,
      y: point.y,
    });
    for (let clickCount = firstCount; clickCount <= count; clickCount += 1) {
      await this.sendActionTarget(state, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: point.x,
        y: point.y,
        button,
        clickCount,
      });
      await this.sendActionTarget(state, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: point.x,
        y: point.y,
        button,
        clickCount,
      });
    }
  }

  private async dragPoints(
    state: TargetState,
    from: { x: number; y: number },
    destination: { x: number; y: number } | (() => Promise<{ x: number; y: number }>),
    button: "left" | "right" | "middle",
  ): Promise<void> {
    await this.sendActionTarget(state, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: from.x,
      y: from.y,
    });
    await this.sendActionTarget(state, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: from.x,
      y: from.y,
      button,
      buttons: mouseButtonMask(button),
      clickCount: 1,
    });
    let point = from;
    try {
      if (typeof destination === "function") {
        // Start the drag before revealing the destination: scrolling it into
        // view can move the source away from its measured coordinates.
        point = { x: from.x + (from.x >= 8 ? -8 : 8), y: from.y };
        await this.sendActionTarget(state, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          ...point,
          button,
          buttons: mouseButtonMask(button),
        });
      }
      const to = typeof destination === "function" ? await destination() : destination;
      const start = point;
      for (let step = 1; step <= 10; step += 1) {
        point = {
          x: start.x + ((to.x - start.x) * step) / 10,
          y: start.y + ((to.y - start.y) * step) / 10,
        };
        await this.sendActionTarget(state, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          ...point,
          button,
          buttons: mouseButtonMask(button),
        });
      }
      // The final step may only enter a small target. A second move delivers
      // dragover, allowing the page to accept the drop before mouse release.
      await this.sendActionTarget(state, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        ...point,
        button,
        buttons: mouseButtonMask(button),
      });
    } finally {
      await this.sendActionTarget(state, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        ...point,
        button,
        buttons: 0,
        clickCount: 1,
      });
    }
  }
}

function mouseButtonMask(button: "left" | "right" | "middle"): number {
  switch (button) {
    case "left":
      return 1;
    case "right":
      return 2;
    case "middle":
      return 4;
  }
}
