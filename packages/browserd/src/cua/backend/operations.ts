import type { InteractionSemanticNodeValue } from "@opengeni/contracts";
import {
  type ComputerBackendActionCommand,
  ComputerBackendError,
  type ComputerBackendObservation,
} from "../../computer-backend";
import { TOGGLE_ROLES, dateFieldFormat, dateFieldTyping, distinctElements } from "../projection";
import { CuaFailure, Windows, callDesktop, isWorkWindow } from "../wire";
import { KEY_MODIFIERS, inputFailures } from "./input-failures";
import {
  LAUNCH_WINDOW_FAST_POLL_MS,
  LAUNCH_WINDOW_SLOW_POLL_MS,
  type LaunchedApp,
  MACOS_LAUNCH_REOPEN_AFTER_MS,
  launchArguments,
} from "./launching";
import { NO_FOCUSED_TEXT_INPUT } from "./limits";
import { menuBarStep } from "./menu-bar";
import {
  ACTIONS_ON_UNSEEN,
  checkedState,
  mayStandIn,
  namedOperation,
  sameTree,
  selectsByPressing,
  toggleWanted,
} from "./named-steps";
import { CuaObservation } from "./observation";
import { sameReading, unsupported } from "./reading";
import type { ClickedAt, Operation, Target } from "./types";

/** How long a field check waits before reading a window again, when the
 * reading straight after the input does not show it yet. */
const INPUT_REREAD_MS = 150;

/** How long the reading after an action waits for work the action started,
 * such as a save or a load the page shows as "Saving..." or a busy element,
 * and how often it reads the window again meanwhile. Work shown only by text
 * gets less time: a text that just ends in "..." (a chat message, an
 * editor's placeholder) can be content that stays. */
const SETTLE_MAX_MS = 5_000;

const SETTLE_TEXT_MAX_MS = 2_500;

/** A reading of an ordinary window takes about 50 ms, so a save or load
 * that finishes is seen within about a tenth of a second. */
const SETTLE_POLL_MS = 100;

/** Chromium on macOS builds the accessibility of its pages only once an
 * assistive client first reads the app, and keeps rebuilding it for a few
 * seconds afterwards (a heading gains its level, an element is replaced).
 * A page element pressed meanwhile reports the press delivered, but the
 * page never acts on it. So the first reading of such an app's window is
 * read again until two readings agree, for up to this long, before it is
 * returned; a press on its elements then lands. Each app pays this once. */
const FIRST_READ_SETTLE_MAX_MS = 5_000;

const FIRST_READ_POLL_MS = 250;

/** Turning an action into native calls and checking its effect. @internal */
export class CuaOperations extends CuaObservation {
  observe(targetId: string): Promise<ComputerBackendObservation> {
    return this.run(async () => {
      const observation = await this.whileOnScreen(false, () =>
        this.readOnScreen(targetId, "elements", () => this.observeSettledApp(targetId)),
      );
      const personInputSecondsAgo = this.recentPersonInput();
      return personInputSecondsAgo === undefined
        ? observation
        : { ...observation, target: { ...observation.target, personInputSecondsAgo } };
    });
  }

  /**
   * Typing in a background Mac window is refused when no text input has the
   * keyboard focus as far as the window's accessibility tree shows. Where
   * the content is not in that tree (a Simulator device, a sign-in sheet in
   * one, a remote screen), the field the agent clicked just before has the
   * focus all the same. The typing then goes to that click's point: CUA
   * clicks the field again to focus it and makes this window its app's key
   * window before sending any key, so the keys reach this window only. The
   * refused attempt sent nothing. Only a click that was this window's latest
   * action, within the last two minutes, counts.
   */
  protected typeAtClick(
    command: ComputerBackendActionCommand,
    operation: Operation,
    error: unknown,
    clickedAt: ClickedAt | undefined,
  ): Operation | null {
    if (
      command.action.type !== "keyboard" ||
      command.action.action !== "type" ||
      !(error instanceof CuaFailure) ||
      error.dispatched ||
      error.cuaCode !== NO_FOCUSED_TEXT_INPUT
    )
      return null;
    return this.typedAtClick(command.targetId, operation, clickedAt);
  }

  /** `operation`, typing, sent to the point of the window's latest click
   * instead of its focused element (see typeAtClick). */
  protected typedAtClick(
    targetId: string,
    operation: Operation,
    clickedAt: ClickedAt | undefined,
  ): Operation | null {
    if (!clickedAt || operation.name !== "type_text") return null;
    const latest = this.latestFrame(targetId);
    if (!latest) return null;
    const { element_token: _focused, ...args } = operation.args;
    return {
      ...operation,
      args: {
        ...args,
        x: (clickedAt.x * latest.width) / clickedAt.width,
        y: (clickedAt.y * latest.height) / clickedAt.height,
      },
    };
  }

  /** The checks of `steps` a reading after their input fails, read once more
   * a moment later before any counts: an app's accessibility tree can show a
   * write a little after it took. */
  protected async confirmInput(
    after: ComputerBackendObservation,
    steps: readonly Operation[],
  ): Promise<{ after: ComputerBackendObservation; failures: string[] }> {
    const failures = inputFailures(after, steps);
    if (!failures.length) return { after, failures };
    await new Promise((resolve) => setTimeout(resolve, INPUT_REREAD_MS));
    const again = await this.observeTarget(after.target.id).catch(() => null);
    if (again?.target.id !== after.target.id) return { after, failures };
    return { after: again, failures: inputFailures(again, steps) };
  }

  /** Midway through a batch: what the writes of `checked` did not do, read
   * from the window now. Reading the window retires the element tokens of
   * the reading before it, so each later step (from `rest` on) that names
   * its element by token gets the same element's token in the new reading;
   * one the new reading lacks keeps its old token, and CUA stops the batch
   * there as stale. A window that cannot be read is not judged. */
  protected async checkWrites(
    targetId: string,
    checked: readonly Operation[],
    steps: Operation[],
    rest: number,
  ): Promise<string[]> {
    const before = new Map(this.tokens.get(targetId) ?? []);
    const reading = await this.observeTarget(targetId).catch(() => null);
    if (reading?.target.id !== targetId) return [];
    const { failures } = await this.confirmInput(reading, checked);
    const after = this.tokens.get(targetId);
    const refOf = new Map([...before].map(([ref, token]) => [token, ref]));
    for (let index = rest; index < steps.length; index++) {
      const step = steps[index]!;
      const token = step.args.element_token;
      if (typeof token !== "string") continue;
      const ref = refOf.get(token);
      const fresh = ref === undefined ? undefined : after?.get(ref);
      if (fresh) steps[index] = { ...step, args: { ...step.args, element_token: fresh } };
    }
    return failures;
  }

  /** The window an action left in front: the one CUA reports it opened, or
   * its own. A failed read cannot turn a delivered action into a pre-dispatch
   * rejection, so it observes nothing and the receipt still completes. */
  protected async observeAfter(
    targetId: string,
    acted: Target,
    known: Set<string>,
    report: string,
    before?: ComputerBackendObservation,
  ): Promise<ComputerBackendObservation | null> {
    try {
      // CUA names the windows it saw the action open. Nothing else proves
      // that a window appearing meanwhile is the action's.
      const opened = report
        ? await this.openedWindow(acted, known, report).catch(() => null)
        : null;
      if (opened) {
        const reading = await this.observeTarget(opened).catch(() => null);
        if (reading) return reading;
      }
      return await this.settled(await this.observeTarget(targetId), before);
    } catch {
      return null;
    }
  }

  /** The window once the work an action started there has finished: while
   * a reading shows a sign of work in progress that the reading before the
   * action did not (a busy or progress element, for up to SETTLE_MAX_MS; or
   * a text, label or disabled control reading "Saving..." or "Loading…"
   * that the window did not show before, for up to SETTLE_TEXT_MAX_MS), it
   * reads the window again. Otherwise the first reading stands, so an action
   * on a page that is not busy costs no extra read. Each reading taken while
   * waiting replaces the one before it among the window's recent readings,
   * so the readings the model planned from stay valid, and refs carry over
   * from the reading before the action. */
  private async settled(
    reading: ComputerBackendObservation,
    before: ComputerBackendObservation | undefined,
  ): Promise<ComputerBackendObservation> {
    if (!before || before.target.id !== reading.target.id) return reading;
    const earlier = this.progress.get(before);
    if (!earlier) return reading;
    const busyBefore = new Set(earlier.busy);
    /** How long to wait for what a reading shows, from the start: 0 when it
     * shows no new sign of work. */
    const patience = (observation: ComputerBackendObservation) => {
      const signs = this.progress.get(observation);
      if (!signs) return 0;
      if (signs.busy.some((sign) => !busyBefore.has(sign))) return SETTLE_MAX_MS;
      if (signs.texts.some((text) => !earlier.shown.has(text))) return SETTLE_TEXT_MAX_MS;
      return 0;
    };
    const start = Date.now();
    let current = reading;
    while (Date.now() + SETTLE_POLL_MS < start + patience(current)) {
      await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
      const again = await this.rereadInPlace(current);
      if (again?.target.id !== current.target.id) break;
      current = again;
    }
    return current;
  }

  /** A fresh reading of `current`'s window that takes its place among the
   * window's recent readings instead of pushing out an older one. If the
   * read fails, `current` stays the latest. */
  private async rereadInPlace(
    current: ComputerBackendObservation,
  ): Promise<ComputerBackendObservation | null> {
    const targetId = current.target.id;
    const recent = this.recentObservations.get(targetId) ?? [];
    const latest = recent.at(-1) === current;
    if (latest) this.recentObservations.set(targetId, recent.slice(0, -1));
    const again = await this.observeTarget(targetId).catch(() => null);
    if (!again && latest) this.recentObservations.set(targetId, recent);
    return again;
  }

  /** A reading of the window, read again until two readings agree when it
   * is the first of a Chromium-based app (see FIRST_READ_SETTLE_MAX_MS).
   * Each reading taken meanwhile replaces the one before it, so the refs
   * the caller gets come from the settled tree. */
  private async observeSettledApp(targetId: string): Promise<ComputerBackendObservation> {
    let reading = await this.observeTarget(targetId);
    const pid = reading.target.processId;
    if (!this.webContentReadings.has(reading) || pid === null || this.settledWebApps.has(pid))
      return reading;
    this.settledWebApps.add(pid);
    while (this.settledWebApps.size > 64)
      this.settledWebApps.delete(this.settledWebApps.values().next().value!);
    const start = Date.now();
    while (Date.now() + FIRST_READ_POLL_MS < start + FIRST_READ_SETTLE_MAX_MS) {
      await new Promise((resolve) => setTimeout(resolve, FIRST_READ_POLL_MS));
      const again = await this.rereadInPlace(reading);
      if (again?.target.id !== reading.target.id) break;
      const settled = sameTree(reading, again);
      reading = again;
      if (settled) break;
    }
    return reading;
  }

  /** After an element action macOS did not confirm: the window's reading if
   * it changed, or the one window the app opened if the action closed it.
   * Otherwise the outcome stays unknown, and the failure says what is known. */
  protected async afterUnconfirmed(
    targetId: string,
    acted: Target,
    known: ReadonlySet<string>,
    observed: ComputerBackendObservation | undefined,
  ): Promise<ComputerBackendObservation> {
    const unknown = (message: string) =>
      new ComputerBackendError("outcome_unknown", message, false, true);
    const after = await this.observeTarget(targetId).catch(() => null);
    if (after) {
      if (!sameReading(after, observed)) return after;
      throw unknown(
        "macOS did not confirm the action, and the window reads the same as before; observe it before trying again",
      );
    }
    await this.discover().catch(() => undefined);
    if (this.targetsById.has(targetId))
      throw unknown(
        "macOS did not confirm the action, and the window could not be read after it; observe it before trying again",
      );
    const opened = [...this.targetsById.entries()]
      .filter(([id, target]) => !known.has(id) && target.pid === acted.pid)
      .map(([id]) => id);
    if (opened.length === 1) {
      const reading = await this.observeTarget(opened[0]!).catch(() => null);
      if (reading) return reading;
    }
    throw unknown(
      `macOS did not confirm the action, but ${targetId} has closed since${
        opened.length ? ` and ${opened.slice(0, 5).join(", ")} opened` : ""
      }, so it likely took effect; list the app's windows and observe the one to act on`,
    );
  }

  /** Each action of a batch as its CUA steps, and the action each step
   * belongs to. Every one is checked against the observation the batch names,
   * the only state its refs come from, before any of them runs. */
  protected async batchSteps(
    command: ComputerBackendActionCommand,
  ): Promise<{ steps: Operation[]; actionOf: number[] }> {
    if (command.action.type !== "batch") throw new Error("not a batch");
    const { actions } = command.action;
    const steps: Operation[] = [];
    const actionOf: number[] = [];
    for (const [index, action] of actions.entries()) {
      try {
        const operations = await this.operations(
          { ...command, action },
          index > 0,
          steps.some((step) => step.stepOptions !== undefined),
          true,
        );
        // CUA's batch runs input steps only; a menu item is chosen alone.
        if (operations.some((operation) => operation.name === "invoke_menu"))
          throw unsupported(
            "A menu-bar item is chosen in a call of its own, not inside a batch: send this set_value as its own action",
          );
        for (const operation of operations) {
          steps.push(operation);
          actionOf.push(index);
        }
      } catch (error) {
        if (!(error instanceof ComputerBackendError) || actions.length === 1) throw error;
        const refused = new ComputerBackendError(
          error.code,
          `Action ${index + 1} of the batch: ${error.message}. No action of the batch ran.`,
          error.retryable,
          false,
        );
        throw refused;
      }
    }
    return { steps, actionOf };
  }

  /** The CUA calls for one action. `laterInBatch` marks an action that runs
   * after earlier actions of its batch changed the window: the observation
   * still names its element, but not the element's state or the focus. */
  protected async operations(
    command: ComputerBackendActionCommand,
    laterInBatch = false,
    /** An earlier action of the batch names its element (see namedOperation). */
    afterNamed = false,
    inBatch = false,
  ): Promise<Operation[]> {
    if (command.action.type === "batch") throw unsupported("A batch cannot contain a batch");
    if (command.action.type === "pointer" && command.action.clickCount === 2) {
      throw unsupported(
        'This computer cannot turn an earlier click into a double-click, so nothing was sent: send one pointer action with action "double_click" at that point instead',
      );
    }
    const target = await this.target(command.targetId);
    if (target.native.targetGeneration !== command.expectedTargetGeneration)
      throw new ComputerBackendError("target_stale", "CUA target generation changed", false, false);
    const args = this.args(target),
      action = command.action;
    if (action.type === "pointer") {
      const frame = this.frames.get(action.frameId);
      if (
        !frame ||
        frame.targetId !== command.targetId ||
        command.expectedFrameId !== action.frameId
      )
        throw new ComputerBackendError(
          "frame_stale",
          "CUA action requires a known coordinate mapping for this window",
          false,
          false,
        );
      if (
        !Number.isFinite(action.x) ||
        !Number.isFinite(action.y) ||
        action.x < 0 ||
        action.y < 0 ||
        action.x >= frame.width ||
        action.y >= frame.height
      )
        throw new ComputerBackendError(
          "invalid_action",
          "CUA coordinates are outside the captured image",
          false,
          false,
        );
      // Frames describe coordinates, not a requirement that the UI stay frozen.
      // CUA's window route uses its latest screenshot scale. Translate a click
      // from any retained viewer profile into that scale, without taking another
      // screenshot or rejecting ordinary repeated scroll/drag gestures.
      const latest = [...this.frames.values()]
        .reverse()
        .find((entry) => entry.targetId === command.targetId)!;
      const x = (action.x * latest.width) / frame.width,
        y = (action.y * latest.height) / frame.height;
      const delivery = { ...args, delivery_mode: this.inputDelivery() };
      if (action.action === "click" || action.action === "double_click")
        return [
          {
            name: "click",
            args: {
              ...delivery,
              x,
              y,
              button: action.button ?? "left",
              count: action.action === "double_click" ? 2 : 1,
            },
          },
        ];
      if (action.action === "drag") {
        if (
          action.endX === undefined ||
          action.endY === undefined ||
          !Number.isFinite(action.endX) ||
          !Number.isFinite(action.endY) ||
          action.endX < 0 ||
          action.endY < 0 ||
          action.endX >= frame.width ||
          action.endY >= frame.height
        )
          throw new ComputerBackendError(
            "invalid_action",
            "CUA drag endpoint is outside the captured window",
            false,
            false,
          );
        return [
          {
            name: "drag",
            args: {
              ...delivery,
              from_x: x,
              from_y: y,
              to_x: (action.endX * latest.width) / frame.width,
              to_y: (action.endY * latest.height) / frame.height,
              button: action.button ?? "left",
            },
          },
        ];
      }
      if (action.action === "scroll") {
        // Browser wheel deltas are CSS pixels; this CUA API takes wheel notches.
        // Keep both axes; one conventional 100-pixel wheel step maps to a notch.
        const steps: Operation[] = [];
        for (const [delta, negative, positive] of [
          [action.deltaX ?? 0, "left", "right"],
          [action.deltaY ?? 0, "up", "down"],
        ] as const) {
          if (!Number.isFinite(delta))
            throw new ComputerBackendError(
              "invalid_action",
              "CUA scroll delta must be finite",
              false,
              false,
            );
          if (delta !== 0)
            steps.push({
              name: "scroll",
              args: {
                ...delivery,
                x,
                y,
                direction: delta < 0 ? negative : positive,
                by: "line",
                amount: Math.min(50, Math.max(1, Math.round(Math.abs(delta) / 100))),
              },
            });
        }
        if (!steps.length)
          throw new ComputerBackendError(
            "invalid_action",
            "CUA scroll requires a nonzero delta",
            false,
            false,
          );
        return steps;
      }
      throw unsupported("CUA's move_cursor controls its overlay, not native hover input");
    }
    if (action.type === "focus") {
      if (this.identity.platform !== "macos")
        throw unsupported(
          "CUA acts on windows in the background without bringing them to the front, so it has no focus action: act on the window itself",
        );
      // macOS brings the window to the front and leaves it there: a focus
      // action asks for exactly that (see dispatchFocus).
      const focused = await this.target(action.targetId);
      // Not while someone else is using the computer: the front app is the
      // one they are working in.
      const personInputSecondsAgo = this.recentPersonInput();
      if (personInputSecondsAgo !== undefined)
        throw new ComputerBackendError(
          "invalid_action",
          `Someone other than Opengeni used this computer's keyboard, mouse or trackpad ${personInputSecondsAgo} s ago, so this window was not brought to the front: ask them first, or keep working in the background`,
          false,
          false,
        );
      return [{ name: "bring_to_front", args: { pid: focused.pid, window_id: focused.windowId } }];
    }
    if (action.type !== "semantic" && action.type !== "keyboard")
      throw unsupported("This CUA operation is not admitted by the desktop adapter");
    const observed = this.observations.get(command.targetId);
    // A ref is its own fence: it resolves only to the same element, unchanged,
    // in the latest reading of the window (see locateObserved). So a ref
    // action may name any recent observation of this window.
    const refFenced =
      action.type === "semantic" &&
      action.locator.kind === "ref" &&
      (this.recentObservations.get(command.targetId) ?? []).some(
        (recent) => recent.observationId === command.expectedObservationId,
      );
    // Keys go to the window's focused element in its latest reading. Another
    // read of the window since the caller's (the person's viewer, a parallel
    // read) changes nothing they land on while that reading shows the same
    // document with the same element focused, which keeps its ref across
    // readings of one document. With nothing focused the keys carry no
    // element and land wherever the focus is by then, so only the latest
    // reading fences them. A reading the app did not answer showed the
    // caller no focused element, so it fences no keys either, even once a
    // later reading has one.
    const fencedOn =
      action.type === "keyboard" && observed
        ? (this.recentObservations.get(command.targetId) ?? []).find(
            (recent) => recent.observationId === command.expectedObservationId,
          )
        : undefined;
    const sameDocument =
      fencedOn !== undefined &&
      this.documents.get(fencedOn) !== undefined &&
      this.documents.get(fencedOn) === this.documents.get(observed!);
    const keyFenced =
      sameDocument &&
      !this.unansweredReadings.has(fencedOn!) &&
      observed!.focusedRef !== null &&
      fencedOn!.focusedRef === observed!.focusedRef;
    if (
      !observed ||
      !command.expectedObservationId ||
      (observed.observationId !== command.expectedObservationId && !refFenced && !keyFenced)
    ) {
      if (this.unreadableSheets.has(command.targetId) && this.sheetHosts(target).length)
        throw await this.sheetError(target);
      if (sameDocument && fencedOn!.focusedRef !== observed?.focusedRef)
        throw new ComputerBackendError(
          "observation_stale",
          "The focused element of this window changed since that observation, so no keys were sent; observe the window again",
          false,
          false,
        );
      throw new ComputerBackendError(
        "observation_stale",
        "CUA action requires the current semantic observation",
        false,
        false,
      );
    }
    if (action.type === "semantic") {
      let node: InteractionSemanticNodeValue;
      try {
        node = this.locateObserved(command.targetId, observed, action.locator);
      } catch (error) {
        // Not in the batch's observation: an earlier action may bring it up,
        // or the element shown under the other role pressed alike may be the
        // one meant, which CUA's step decides once the window has settled.
        // Several shown by that name: an earlier action may narrow them (a
        // search filtering a list), and CUA's step waits for the window to
        // settle before it reports them.
        const unseen = error instanceof ComputerBackendError && error.code === "locator_not_found";
        const several =
          laterInBatch &&
          error instanceof ComputerBackendError &&
          error.code === "locator_ambiguous" &&
          action.locator.kind !== "ref" &&
          action.locator.kind !== "identifier";
        const named =
          (unseen ? laterInBatch || (inBatch && mayStandIn(observed.roots, action)) : several) &&
          (ACTIONS_ON_UNSEEN.has(action.action) ||
            // select or deselect means a state only on a checkbox or switch.
            ((action.action === "select" || action.action === "deselect") &&
              action.locator.kind === "role" &&
              TOGGLE_ROLES.has(action.locator.role)))
            ? namedOperation(this.identity.platform, args, action, null)
            : null;
        if (!named) throw error;
        return [named];
      }
      // A macOS menu-bar menu opened through accessibility in an app the
      // person is not using stays open out of sight, and the app then takes
      // no click or key until it closes. Its item is chosen straight from the
      // menu bar instead, without opening any menu.
      const menuStep = menuBarStep(this.identity.platform, args, node, action);
      if (menuStep) return [menuStep];
      // A date field's picker button opens a menu that would bring the
      // browser in front; the field itself takes the whole value.
      const picker = this.dateFieldOf(command.targetId, node.ref);
      if (picker?.picker)
        throw unsupported(
          `This button opens the date picker of the date or time field ${picker.ref}${
            picker.name ? ` ("${picker.name}")` : ""
          }, which would bring the browser in front of the person's window, so nothing was sent: set_value on ${picker.ref} with its value in the form ${dateFieldFormat(picker.segments)}`,
        );
      // set_value true or false (or select, deselect) on a checkbox or switch
      // presses it only when it is not in that state already.
      const wanted = toggleWanted(node.role, action);
      if (wanted !== null && !afterNamed) {
        // The observation shows its state before the action only: once an
        // earlier action of the batch ran, CUA reads it as the step runs.
        const state = laterInBatch ? undefined : checkedState(node);
        if (state === wanted) return [];
        if (!laterInBatch && node.states.includes("disabled"))
          throw new ComputerBackendError("invalid_action", "CUA element is disabled", false, false);
        if (state !== undefined) {
          const presses = await this.operations(
            {
              ...command,
              action: { type: "semantic", locator: action.locator, action: "invoke" },
            },
            laterInBatch,
            afterNamed,
            inBatch,
          );
          return presses.map((step, index) =>
            index === presses.length - 1
              ? { ...step, expectToggle: { ref: node.ref, wanted } }
              : step,
          );
        }
        // CUA reads its state when the step runs, which needs the element's
        // own label to find it by.
        const token = this.elementToken(command.targetId, node.ref);
        const findable =
          node.name !== undefined &&
          node.name === this.ownLabels.get(command.targetId)?.get(token) &&
          distinctElements(
            observed.roots.filter((other) => other.role === node.role && other.name === node.name),
          ).length === 1;
        const named = findable ? namedOperation(this.identity.platform, args, action, node) : null;
        if (!named || !this.initialCapabilities.actionBatches)
          throw unsupported(
            laterInBatch
              ? "This checkbox or switch cannot be told apart by its label once earlier actions of the batch ran, so it cannot be set to checked or not there: act on it in its own call"
              : "This window does not show whether this element is checked, so it cannot be set to checked or not: invoke it to toggle it",
          );
        return [named];
      }
      if (
        wanted === null &&
        !node.actions.includes(action.action) &&
        !selectsByPressing(node, action.action)
      ) {
        const field = this.dateFieldOf(command.targetId, node.ref);
        if (field)
          throw unsupported(
            `This is one part of the date or time field ${field.ref}${
              field.name ? ` ("${field.name}")` : ""
            }, which is filled as a whole: set_value on ${field.ref} with its value in the form ${dateFieldFormat(field.segments)}`,
          );
        throw unsupported(
          action.action === "focus"
            ? this.identity.platform === "macos"
              ? "This element cannot take the keyboard focus: invoke it, or set its value"
              : "Elements cannot be focused on their own here: invoke the element, or set its value"
            : node.actions.length > 0
              ? `This element does not offer ${action.action}; use one it offers: ${node.actions.join(", ")}`
              : "This element offers no actions; act on a nearby control or its window instead",
        );
      }
      // An earlier action of the batch can enable it; CUA refuses it if not.
      if (!laterInBatch && node.states.includes("disabled"))
        throw new ComputerBackendError("invalid_action", "CUA element is disabled", false, false);
      if (afterNamed) {
        // An earlier step found its element by name, which re-read the window
        // and so retired every token of the batch's observation: this element
        // is found by name too.
        const token = this.elementToken(command.targetId, node.ref);
        const special =
          (action.action === "set_value" &&
            this.dateFieldTokens.get(command.targetId)?.fields.has(token)) ||
          (action.action === "invoke" && this.openingTokens.get(command.targetId)?.has(token));
        // CUA finds an element by its own label only, and by that label it
        // must find this one element.
        const findable =
          node.name !== undefined && node.name === this.ownLabels.get(command.targetId)?.get(token);
        if (
          findable &&
          !special &&
          distinctElements(
            observed.roots.filter((other) => other.role === node.role && other.name === node.name),
          ).length > 1
        )
          throw unsupported(
            "Several elements here have this element's role and name, and it comes after an action that names an element not yet shown, so it cannot be told apart in the same batch: act on it in its own call",
          );
        const named =
          special || !findable ? null : namedOperation(this.identity.platform, args, action, node);
        if (!named)
          throw unsupported(
            special
              ? "This field or file comes after an action that names an element not yet shown, so it cannot be filled or opened in the same batch: act on it in its own call"
              : "This element has no label of its own, and it comes after an action that names an element not yet shown, so it cannot be found again in the same batch: act on it in its own call",
          );
        return [named];
      }
      if (action.action === "focus")
        return [
          {
            name: "click",
            args: {
              ...args,
              element_token: this.elementToken(command.targetId, node.ref),
              action: "focus",
              delivery_mode: "background",
            },
          },
        ];
      if (action.action === "set_value") {
        if (action.value === undefined)
          throw new ComputerBackendError(
            "invalid_action",
            "set_value requires a value",
            false,
            false,
          );
        const token = this.elementToken(command.targetId, node.ref);
        const known = this.dateFieldTokens.get(command.targetId);
        const segments = known?.fields.get(token);
        if (segments) {
          const typing = dateFieldTyping(segments, String(action.value));
          if ("error" in typing)
            throw new ComputerBackendError("invalid_action", typing.error, false, false);
          const input = this.dateFieldInput(args, token, known!.parts.get(token), typing.texts);
          input[0]!.expectDate = { ref: node.ref, value: String(action.value), segments };
          return input;
        }
        return [
          {
            name: "set_value",
            args: {
              ...args,
              element_token: token,
              value: String(action.value),
              ...(this.identity.platform === "windows" ? { delivery_mode: "background" } : {}),
            },
            // A slider is only checked when the window reads its value as a
            // number: many native sliders expose a range but no readable
            // value, and some read it as text such as "50 %".
            ...(((node.role === "textbox" || node.role === "spinbutton") &&
              (node.value === undefined || typeof node.value === "string")) ||
            (node.role === "slider" &&
              typeof node.value === "string" &&
              node.value.trim() !== "" &&
              Number.isFinite(Number(node.value)))
              ? {
                  expectText: {
                    ref: node.ref,
                    value: String(action.value),
                    before: node.value ?? "",
                    ...(node.role === "spinbutton"
                      ? { numeric: "number field" as const }
                      : node.role === "slider"
                        ? { numeric: "slider" as const }
                        : {}),
                  },
                }
              : {}),
          },
        ];
      }
      const token = this.elementToken(command.targetId, node.ref);
      return [
        {
          name: "click",
          args: {
            ...args,
            element_token: token,
            // Both the pinned SDK and the current typed click contract use
            // right for a semantic context menu; invoke uses the default left.
            button: action.action === "show_menu" ? "right" : "left",
            // A folder or file of a file dialog opens instead of pressing:
            // into the folder, or choosing the file.
            ...(action.action === "invoke" && this.openingTokens.get(command.targetId)?.has(token)
              ? { action: "open" }
              : {}),
            delivery_mode: "background",
          },
        },
      ];
    }
    // A reading the app did not answer showed no focused element: keys sent
    // on it would go to one the caller never saw.
    if (!laterInBatch && this.unansweredReadings.has(observed))
      throw new ComputerBackendError(
        "invalid_action",
        "The app did not answer the latest reading of this window, so it shows no focused element and no keys were sent: observe the window again, then send them",
        false,
        false,
      );
    // Window-scoped delivery never falls back to the foreground desktop. An
    // observed focused element is carried when CUA supplies that information.
    // After earlier actions of a batch the focus may have moved (clicking a
    // field focuses it), so the keys go to whatever has the focus then.
    const focused =
      !laterInBatch && observed.focusedRef && !observed.focusedRef.startsWith("read-only:")
        ? { element_token: this.elementToken(command.targetId, observed.focusedRef) }
        : {};
    if (action.action === "type")
      return [
        {
          name: "type_text",
          args: {
            ...args,
            ...focused,
            text: action.value,
            delivery_mode: this.inputDelivery(),
          },
        },
      ];
    const keys = action.value.split("+").map((key) => key.toLowerCase());
    const key = keys.pop()!;
    const { aliases: modifierAliases, allowed: allowedModifiers } =
      KEY_MODIFIERS[this.identity.platform];
    const modifiers = keys.map((modifier) => modifierAliases[modifier] ?? modifier);
    if (modifiers.some((modifier) => !allowedModifiers.includes(modifier)))
      throw unsupported("CUA keyboard modifier is unsupported");
    const named = key === "enter" ? "return" : key;
    // Keys posted to a background Mac app never reach its menus, so a
    // shortcut such as cmd+s would report success and do nothing. CUA's
    // hotkey runs the menu item behind the shortcut through accessibility
    // instead, and refuses when macOS keeps that item disabled.
    if (this.identity.platform === "macos" && modifiers.length > 0)
      return [
        {
          name: "hotkey",
          args: {
            ...args,
            ...focused,
            keys: [...modifiers, named],
            delivery_mode: this.inputDelivery(),
          },
        },
      ];
    return [
      {
        name: "press_key",
        args: {
          ...args,
          ...focused,
          key: named,
          modifiers,
          delivery_mode: this.inputDelivery(),
        },
      },
    ];
  }

  /** Start an app (or bring up its existing instance) in the background. */
  private async launch(applicationId: string): Promise<LaunchedApp> {
    const id = applicationId.trim();
    const { data } = await callDesktop(
      this.runtime,
      "launch_app",
      launchArguments(this.identity.platform, id),
      "caller-settles",
    );
    // Launching may have happened even without a reported process. On Linux
    // the app starts through a launcher process, which CUA reports instead.
    if (typeof data.pid !== "number" && typeof data.launcher_pid !== "number")
      throw new ComputerBackendError(
        "outcome_unknown",
        `CUA did not report a running process for ${id}; observe the desktop before launching it again`,
        false,
        true,
      );
    const reported = Windows.safeParse({ windows: data.windows });
    return {
      pid: typeof data.pid === "number" ? data.pid : null,
      launcherPid: typeof data.launcher_pid === "number" ? data.launcher_pid : null,
      windows: reported.success ? reported.data.windows.filter(isWorkWindow) : [],
    };
  }

  /** Launch an app, then observe its window, so the caller can act on it
   * directly; no observation when no window of the app is found.
   * When the action's own target is one of the app's windows (the window the
   * caller already works in), that window is observed: an app that is already
   * running may show windows other callers work in, and the window launch_app
   * reports first can be any of them.
   * Once the app runs, the launch succeeded whatever happens next. A cold app
   * can take seconds to show its first window, so its windows are searched
   * until one appears or the wait runs out. Each search is its own step in the
   * serialized queue, so previews, human input and close are not held up
   * between searches. A macOS document app launched in the background may
   * stay running without any window; one that still shows none after a while
   * is launched once more, which CUA delivers as a reopen, the way a Dock
   * click asks a running app for its window (or Open panel), still without
   * taking focus. */
  protected async dispatchLaunch(
    command: ComputerBackendActionCommand,
    applicationId: string,
  ): Promise<ComputerBackendObservation | null> {
    let launched = await this.run(async () => {
      await this.target(command.targetId);
      return await this.launch(applicationId);
    });
    try {
      const started = performance.now();
      const deadline = started + this.launchWindowWaitMs;
      let reopenAt =
        this.identity.platform === "macos" && launched.pid !== null
          ? started + MACOS_LAUNCH_REOPEN_AFTER_MS
          : Number.POSITIVE_INFINITY;
      // On Windows, a launch can find its app's windows before the one it
      // shows: a packaged app's old frame parked off screen while minimized,
      // or a frame of one that closed, kept a moment with nothing in it. Its
      // own window follows shortly, so the launch waits for a window that is
      // on screen and has something to read, and falls back to a parked one
      // that does only when none comes.
      const windows = this.identity.platform === "windows";
      let parkedReading: ComputerBackendObservation | null = null;
      for (let attempt = 0; ; attempt++) {
        const current = launched;
        const found = await this.run(async () => {
          const candidates = await this.launchedWindows(current, command.targetId);
          let parked: ComputerBackendObservation | null = null;
          for (const windowTarget of candidates) {
            const reading = await this.observeTarget(windowTarget).catch(() => null);
            if (!reading) continue;
            if (!windows) return { windows: candidates.length, reading, parked };
            if (reading.roots.length === 0) continue;
            if (!this.targetsById.get(windowTarget)?.parked)
              return { windows: candidates.length, reading, parked };
            parked ??= reading;
          }
          return { windows: candidates.length, reading: null, parked };
        });
        if (found.reading) return found.reading;
        parkedReading = found.parked ?? parkedReading;
        // Elsewhere, a window that exists but cannot be read will not become
        // readable by waiting for it.
        if (found.windows > 0 && !windows) break;
        const now = performance.now();
        const remaining = deadline - now;
        if (remaining <= 0 || this.closing) break;
        if (now >= reopenAt) {
          reopenAt = Number.POSITIVE_INFINITY;
          const reopened = await this.run(() => this.launch(applicationId)).catch(() => null);
          if (reopened)
            launched = { ...launched, windows: [...launched.windows, ...reopened.windows] };
          continue;
        }
        // Poll quickly at first, when most windows appear, then less often.
        const pause = attempt < 4 ? LAUNCH_WINDOW_FAST_POLL_MS : LAUNCH_WINDOW_SLOW_POLL_MS;
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(pause, remaining, Math.max(0, reopenAt - now))),
        );
      }
      // No window of the app: the action's own target is not the app's (it
      // would have been found), so observing it would pass another app's
      // window off as the launched one.
      return parkedReading;
    } catch {
      return null;
    }
  }
}
