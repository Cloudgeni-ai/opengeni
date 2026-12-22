import {
  type ComputerBackend,
  type ComputerBackendActionCommand,
  type ComputerBackendClipboard,
  ComputerBackendError,
  type ComputerBackendObservation,
  type ComputerBackendRoleStandIn,
  ComputerHelperStoppedError,
} from "../computer-backend";
import {
  checkedParts,
  readPermissions,
  uncommittedSet,
  uncommittedWrite,
  withReading,
} from "./backend/input-failures";
import {
  LAUNCH_WINDOW_WAIT_MS,
  MACOS_LAUNCH_WINDOW_WAIT_MS,
  WINDOWS_LAUNCH_WINDOW_WAIT_MS,
  openedWindowsReport,
} from "./backend/launching";
import { NO_FOCUSED_TEXT_INPUT } from "./backend/limits";
import { menuRefusal, runStepsStopsAtStaleTokens } from "./backend/menu-bar";
import { MAX_RUN_STEPS, ambiguityForRefs } from "./backend/named-steps";
import { CuaOperations } from "./backend/operations";
import { procParentPid } from "./backend/parked-windows";
import { cannotComplete, sameReading, unsupported } from "./backend/reading";
import type { ClickedAt } from "./backend/types";
import type { DesktopInputLease } from "./desktop-input-lease";
import {
  type AgentInput,
  type PersonInputReader,
  agentInput as processAgentInput,
} from "./macos-person-input";
import type { MacWindows } from "./macos-windows";
import { observedRole } from "./projection";
import type { WindowFronting } from "./windows-foreground";
import {
  type CuaDesktopRuntime,
  CuaFailure,
  type RunStepsOutcome,
  type ValueCommit,
  WINDOWS_SET_VALUE_REFUSED,
  callDesktop,
  deliveredUnconfirmed,
  runSteps,
  valueCommit,
  weakerCommit,
} from "./wire";

export { menuBarStep, menuRefusal } from "./backend/menu-bar";
export { ambiguityForRefs, namedOperation, toggleWanted } from "./backend/named-steps";
export * from "./backend/pixel-windows";

/** How long a click stays the point typing goes to (see typeAtClick). The
 * window can change meanwhile by means this process never sees (the
 * person, a device's own tools), and a click sent again at an old point
 * could press whatever is there now. */
const CLICKED_POINT_MS = 120_000;

/** CUA owns OS delivery. Opengeni owns authority, receipts and public media.
 * Every call is serialized, including preview captures and shutdown. */
export class CuaComputerBackend extends CuaOperations implements ComputerBackend {
  static async open(
    runtime: CuaDesktopRuntime,
    platform: "macos" | "windows" | "linux" = "macos",
    options: {
      cursorIdentity?: import("@opengeni/contracts").ComputerCursorIdentity;
      /** A process's parent, to tie a Linux launcher's app to its window.
       * CUA runs in this process, so it sees the same processes. */
      parentPid?: (pid: number) => number | null;
      /** How long a launch waits for the launched app's first window. */
      launchWindowWaitMs?: number;
      /** Native macOS window presence and restore; without it, a window that
       * is not on screen stays unreadable. */
      macWindows?: MacWindows | null;
      /** Windows: bring a window to the foreground before CUA sends it
       * pointer or keyboard input (see windows-foreground.ts). */
      frontWindow?: WindowFronting | null;
      /** macOS: how long ago a person used the keyboard, mouse or trackpad
       * (see macos-person-input.ts). Listings and observations say so when
       * it was within the last minute. */
      personInput?: PersonInputReader | null;
      /** The input agents send through this process that the person-input
       * reading would also see; shared by every session by default. */
      agentInput?: AgentInput;
      /** The lease of the desktop this backend's foreground input goes to,
       * shared with every other session on it (see desktop-input-lease.ts);
       * none for a desktop of its own. */
      desktopInput?: DesktopInputLease | null;
    } = {},
  ): Promise<CuaComputerBackend> {
    try {
      const permissions = await readPermissions(runtime, platform);
      const backend = new CuaComputerBackend(
        runtime,
        permissions,
        platform,
        options.parentPid ?? procParentPid,
        await runStepsStopsAtStaleTokens(runtime),
        options.launchWindowWaitMs ??
          (platform === "macos"
            ? MACOS_LAUNCH_WINDOW_WAIT_MS
            : platform === "windows"
              ? WINDOWS_LAUNCH_WINDOW_WAIT_MS
              : LAUNCH_WINDOW_WAIT_MS),
        platform === "macos" ? (options.macWindows ?? null) : null,
        platform === "windows" ? (options.frontWindow ?? null) : null,
        platform === "macos" ? (options.personInput ?? null) : null,
        options.agentInput ?? processAgentInput,
        options.desktopInput ?? null,
        options.cursorIdentity,
      );
      await backend.startSession(backend.session);
      return backend;
    } catch (error) {
      await runtime.shutdown();
      throw error;
    }
  }
  clipboard(): Promise<ComputerBackendClipboard> {
    return this.run(async () => {
      throw unsupported("CUA clipboard is not admitted by this adapter");
    });
  }
  validate(command: ComputerBackendActionCommand): Promise<void> {
    // Input sent to a locked screen goes nowhere, and may still be reported
    // delivered: every action is checked in full before it is sent.
    return this.run(() =>
      this.whileOnScreen(true, async () => {
        if (command.action.type === "launch") {
          await this.target(command.targetId);
          return;
        }
        if (command.action.type === "batch") {
          await this.batchSteps(command);
          return;
        }
        await this.operations(command);
      }),
    );
  }

  dispatch(
    command: ComputerBackendActionCommand,
    standIn?: (standIn: ComputerBackendRoleStandIn) => void,
    unconfirmed?: () => void,
    uncommitted?: (commit: ValueCommit) => void,
  ): Promise<ComputerBackendObservation | null> {
    if (command.action.type === "launch")
      return this.dispatchLaunch(command, command.action.applicationId);
    return this.run(async () => {
      // Only a recent click that is the window's latest action says where
      // typing goes.
      const clicked = this.clickedPoints.get(command.targetId);
      this.clickedPoints.delete(command.targetId);
      const clickedAt =
        clicked && Date.now() - clicked.at <= CLICKED_POINT_MS ? clicked : undefined;
      if (command.action.type === "batch")
        return await this.dispatchBatch(
          command,
          false,
          standIn,
          unconfirmed,
          clickedAt,
          uncommitted,
        );
      if (command.action.type === "focus") return await this.dispatchFocus(command);
      // Passive previews never change the native action frame. Human pointer
      // input obtains its own fresh frame under the same serialized queue.
      // Native pixel/zoom input to that window is then refused until the
      // native tools read it again (see callNative).
      if (command.action.type === "pointer") {
        await this.operations(command);
        const source = this.frames.get(command.action.frameId)!;
        const fresh = await this.captureTarget(command.targetId, undefined, true);
        const pointed = await this.target(command.targetId);
        this.pointerSinceNativeRead.add(`${pointed.pid}:${pointed.windowId}`);
        const current = this.frames.get(fresh.frameId)!;
        if (
          Math.abs(source.windowWidth - current.windowWidth) >= 0.5 ||
          Math.abs(source.windowHeight - current.windowHeight) >= 0.5
        )
          throw new ComputerBackendError(
            "frame_stale",
            "Window resized; read a fresh frame before input",
            false,
            false,
          );
      }
      const operations = await this.operations(command);
      const clickFrame =
        command.action.type === "pointer" &&
        command.action.action === "click" &&
        (command.action.button ?? "left") === "left"
          ? this.latestFrame(command.targetId)
          : undefined;
      // Filling a date field takes several steps, and a checkbox found by
      // name reads its state as its step runs: run them as one batch.
      if (
        (operations.length > 1 || operations.some((operation) => operation.stepOptions)) &&
        command.action.type === "semantic" &&
        this.initialCapabilities.actionBatches
      )
        return await this.dispatchBatch(
          { ...command, action: { type: "batch", actions: [command.action] } },
          true,
          standIn,
          unconfirmed,
          undefined,
          uncommitted,
        );
      const observed = this.observations.get(command.targetId);
      this.observations.delete(command.targetId);
      const acted = await this.target(command.targetId);
      const known = new Set(this.targetsById.keys());
      const fronted = await this.front(acted.windowId, operations);
      let report = "";
      // A click, key press or press of an element CUA could only send, with
      // nothing confirming the app acted on it. An app in the background can
      // take a press through accessibility and do nothing (a toolbar button
      // that opens its flyout only while its app is active).
      const rawInput =
        command.action.type === "keyboard" ||
        (command.action.type === "pointer" &&
          (command.action.action === "click" || command.action.action === "double_click"));
      let unconfirmedInput = false;
      // Text typed that its app is not known to have taken.
      let commit: ValueCommit | null = null;
      // A value set that its app is not known to have taken.
      let setCommit: ValueCommit | null = null;
      try {
        for (let index = 0; index < operations.length; index++) {
          const operation = operations[index]!;
          try {
            const call = await callDesktop(this.runtime, operation.name, operation.args, true);
            report += openedWindowsReport(call.result.text);
            const press =
              command.action.type === "semantic" &&
              command.action.action === "invoke" &&
              operation.name === "click";
            if ((rawInput || press) && deliveredUnconfirmed(call)) unconfirmedInput = true;
            // set_value and type_text say whether the app took what they wrote.
            if (operation.name === "set_value")
              setCommit = weakerCommit(setCommit, valueCommit(call.data.committed));
            else commit = weakerCommit(commit, valueCommit(call.data.committed));
          } catch (error) {
            if (index > 0)
              throw new ComputerBackendError(
                "outcome_unknown",
                "CUA delivered only part of the input",
                false,
                true,
              );
            const atClick = this.typeAtClick(command, operation, error, clickedAt);
            if (atClick) {
              const call = await callDesktop(this.runtime, atClick.name, atClick.args, true);
              report += openedWindowsReport(call.result.text);
              if (deliveredUnconfirmed(call)) unconfirmedInput = true;
              operations[index] = atClick;
              continue;
            }
            if (error instanceof CuaFailure && error.cuaCode === WINDOWS_SET_VALUE_REFUSED) {
              // CUA resolved the token and refused before writing. It does
              // not expose that element's native control identity. Matching
              // a descendant by its rectangle is not a safe fallback: an
              // omitted child or sibling can occupy the same rectangle.
              throw new ComputerBackendError(
                "unsupported",
                "Windows would not set this element's value, so nothing was changed: if it is a text field, click into it and type the text instead",
                false,
                false,
              );
            }
            // CUA's own wording names its raw tools; say what the caller does.
            if (
              error instanceof ComputerBackendError &&
              error.code === "observation_stale" &&
              !error.dispatched
            )
              throw new ComputerBackendError(
                "observation_stale",
                "CUA refused the element reference because the window was read again since; observe it again and act on a ref from that observation",
                false,
                false,
              );
            if (error instanceof CuaFailure && !error.dispatched)
              throw (
                (operation.name === "invoke_menu" ? menuRefusal(error) : null) ??
                (command.action.type === "keyboard"
                  ? this.keyboardRefusal(command.targetId, error.cuaCode, error.code, observed)
                  : null) ??
                (await this.elementWindowRefusal(
                  command.targetId,
                  error.cuaCode,
                  error.code,
                  error.message,
                )) ??
                error
              );
            // macOS can answer an accessibility action with an error even
            // when it pressed the button or opened the item, often because
            // the window changed or closed meanwhile (see cannotComplete).
            // The windows read afterwards say whether it did.
            if (
              operation.name === "click" &&
              operation.args.element_token !== undefined &&
              cannotComplete(error)
            )
              return await this.afterUnconfirmed(command.targetId, acted, known, observed);
            throw error;
          }
        }
      } finally {
        await fronted.giveBack();
      }
      if (unconfirmedInput) unconfirmed?.();
      if (commit) uncommitted?.(commit);
      const after = await this.observeAfter(command.targetId, acted, known, report, observed);
      // CUA's report misses a window that a shortcut it ran as a menu command
      // opens late (cmd+n): the press comes back unconfirmed and its window
      // reads as before. Its app's one new window is then where it went.
      if (
        unconfirmedInput &&
        command.action.type === "keyboard" &&
        after?.target.id === command.targetId &&
        sameReading(after, observed)
      ) {
        const opened = await this.windowOpenedAfterKey(acted, known).catch(() => null);
        const reading = opened ? await this.observeTarget(opened).catch(() => null) : null;
        if (reading) return reading;
      }
      const click = operations[0];
      if (
        clickFrame &&
        operations.length === 1 &&
        click?.name === "click" &&
        after?.target.id === command.targetId
      )
        this.clickedPoints.set(command.targetId, {
          x: Number(click.args.x),
          y: Number(click.args.y),
          width: clickFrame.width,
          height: clickFrame.height,
          at: Date.now(),
        });
      if (after?.target.id !== command.targetId) {
        if (setCommit) throw uncommittedSet(command, setCommit, after);
        return after;
      }
      const confirmed = await this.confirmInput(after, operations);
      if (confirmed.failures.length)
        throw new ComputerBackendError(
          "driver_failed",
          `The value was written, but ${confirmed.failures.join("; ")}`,
          false,
          true,
        );
      // A field reading the value back is no proof its app took it. The
      // action's outcome is unknown, and its receipt keeps that for good:
      // a retried or replayed batch never reads it as done and runs on to
      // submit the value.
      if (setCommit) throw uncommittedSet(command, setCommit, confirmed.after);
      return confirmed.after;
    });
  }

  /** macOS: brings a window to the front, activating its app, and leaves it
   * there, for what works only in the front app (a toolbar button that opens
   * its menu only while its app is active). CUA reports it done only once
   * the window is the front app's focused window. */
  private async dispatchFocus(
    command: ComputerBackendActionCommand,
  ): Promise<ComputerBackendObservation | null> {
    if (command.action.type !== "focus") throw new Error("not a focus action");
    const [operation] = await this.operations(command);
    const targetId = command.action.targetId;
    const acted = await this.target(targetId);
    const known = new Set(this.targetsById.keys());
    const observed = this.observations.get(targetId);
    this.observations.delete(targetId);
    // Bringing a window to the front changes the desktop every other session
    // sends foreground input to.
    const release = this.desktopInput ? await this.desktopInput.acquire() : null;
    try {
      await callDesktop(this.runtime, operation!.name, operation!.args, "caller-settles");
    } catch (error) {
      if (
        (error instanceof ComputerBackendError && !error.dispatched) ||
        error instanceof ComputerHelperStoppedError
      )
        throw error;
      throw new ComputerBackendError(
        "outcome_unknown",
        "macOS was asked to bring this window to the front, but it was not confirmed as the front app's focused window: observe it before acting on it",
        false,
        true,
      );
    } finally {
      release?.();
    }
    return await this.observeAfter(targetId, acted, known, "", observed);
  }

  /** A batch runs as one CUA run_steps call (or a few, when its actions take
   * more steps than one call runs): CUA paces the steps for a batch and the
   * window is observed once, after the last one, and midway only before a
   * press or key that follows a field's fill (see checkedParts), so a field
   * that did not take its value stops the batch before anything submits it.
   * A value CUA could not confirm its app took stops the batch at the action
   * that set it.
   * A batch CUA stopped part way
   * says how many actions completed, so the caller can report each. One
   * action that takes several steps (filling a date field) runs the same way,
   * and reports as that action alone. */
  private async dispatchBatch(
    command: ComputerBackendActionCommand,
    single = false,
    standIn?: (standIn: ComputerBackendRoleStandIn) => void,
    unconfirmed?: () => void,
    /** The window's latest action, when it was a recent click. */
    clickedAt?: ClickedAt,
    uncommitted?: (commit: ValueCommit) => void,
  ): Promise<ComputerBackendObservation | null> {
    const { steps, actionOf } = await this.batchSteps(command);
    const standIns: ComputerBackendRoleStandIn[] = [];
    const actions = command.action.type === "batch" ? command.action.actions : [];
    const observed = this.observations.get(command.targetId);
    this.observations.delete(command.targetId);
    const acted = await this.target(command.targetId);
    const known = new Set(this.targetsById.keys());
    const fronted = await this.front(acted.windowId, steps);
    let report = "";
    let stopped: { step: number; outcome: Extract<RunStepsOutcome, { kind: "stopped" }> } | null =
      null;
    // Raw input (a key press, or a press CUA could only send) with nothing
    // confirming the app took it, as for one action (see dispatch).
    let unconfirmedInput = false;
    // A value written that its app is not known to have taken (see dispatch).
    let commit: ValueCommit | null = null;
    // A write the window was read for before a later step of the batch could
    // submit or clear it: the actions that ran, and what the reading showed
    // the writes did not do.
    let unchecked: { actionsRan: number; failures: string[] } | null = null;
    // set_value writes of the current part that CUA could not confirm its app
    // took, though the field may read the value back.
    let uncommittedWrites: string[] = [];
    const parts = checkedParts(steps, actionOf);
    // The first step whose write is checked once the batch has run.
    let lastPart = 0;
    try {
      for (const [part, { end: partEnd, read: readPart }] of parts.entries()) {
        const partStart = part === 0 ? 0 : parts[part - 1]!.end;
        for (let start = partStart; start < partEnd && !stopped; start += MAX_RUN_STEPS) {
          const chunk = steps.slice(start, Math.min(start + MAX_RUN_STEPS, partEnd));
          let outcome: RunStepsOutcome;
          try {
            outcome = await runSteps(this.runtime, {
              ...this.args(acted),
              // Each step was checked against the batch's observation. A token CUA
              // finds stale names an element of a window that changed since: the
              // batch stops there instead of acting on a lookalike CUA finds again.
              refind_stale: false,
              steps: chunk.map((step) => ({
                tool: step.name,
                args: step.args,
                ...step.stepOptions,
              })),
            });
          } catch (error) {
            // A later call refused before it ran: the earlier calls still did.
            if (start === 0 || !(error instanceof ComputerBackendError) || error.dispatched)
              throw error;
            outcome = {
              kind: "stopped",
              completed: 0,
              definite: false,
              code: null,
              cuaCode: null,
              message: error.message,
              standIns: [],
            };
          }
          // A batch that types first, right after a click in this window, as
          // one typing action does (see typeAtClick): CUA refused its first
          // step before sending anything, so it runs again with that typing
          // at the click's point. Once only.
          const retyped =
            start === 0 &&
            outcome.kind === "stopped" &&
            outcome.completed === 0 &&
            outcome.definite &&
            outcome.cuaCode === NO_FOCUSED_TEXT_INPUT &&
            actions[actionOf[0]!]?.type === "keyboard"
              ? this.typedAtClick(command.targetId, steps[0]!, clickedAt)
              : null;
          if (retyped) {
            steps[0] = retyped;
            clickedAt = undefined;
            start -= MAX_RUN_STEPS;
            continue;
          }
          // CUA used the one element of a role pressed alike for a step that
          // named its element by role and name (see namedOperation).
          for (const used of outcome.standIns) {
            const actionIndex = actionOf[start + used.step]!;
            const action = actions[actionIndex];
            if (action?.type !== "semantic" || action.locator.kind !== "role") continue;
            standIns.push({
              actionIndex,
              requestedRole: action.locator.role,
              role: observedRole(used.role),
              name: used.name,
            });
          }
          if (outcome.kind === "completed") {
            report += openedWindowsReport(outcome.windowChanges);
            for (const [index, stepCommit] of outcome.commits.entries()) {
              commit = weakerCommit(commit, stepCommit);
              const step = chunk[index];
              if (stepCommit && step?.name === "set_value") {
                const actionIndex = actionOf[start + index]!;
                const action = actions[actionIndex];
                const ref =
                  step.expectText?.ref ??
                  step.expectDate?.ref ??
                  (action?.type === "semantic" && action.locator.kind === "ref"
                    ? action.locator.ref
                    : undefined);
                uncommittedWrites.push(
                  uncommittedWrite(
                    ref ? `the value set on ${ref}` : `the value action ${actionIndex + 1} set`,
                    stepCommit,
                  ),
                );
              }
            }
            for (const index of outcome.unconfirmed) {
              const action = actions[actionOf[start + index]!];
              if (
                action?.type === "keyboard" ||
                (action?.type === "semantic" &&
                  action.action === "invoke" &&
                  steps[start + index]?.name === "click")
              )
                unconfirmedInput = true;
            }
          } else stopped = { step: start + outcome.completed, outcome };
        }
        // A value set in the last part that its app is not known to have
        // taken is judged once the window is read after the batch.
        if (stopped || partEnd === steps.length) break;
        // A press or key comes next, which can submit the form these steps
        // filled or clear its fields: a field that did not take its value
        // stops the batch before that happens. Checked writes are read first.
        const read = readPart
          ? await this.checkWrites(command.targetId, steps.slice(lastPart, partEnd), steps, partEnd)
          : [];
        // A field reading its new value is no proof its app took it when CUA
        // says the app did not, or that nothing else shows it did.
        const failures = read.length ? read : uncommittedWrites;
        uncommittedWrites = [];
        if (readPart) lastPart = partEnd;
        if (failures.length) {
          unchecked = { actionsRan: actionOf[partEnd - 1]! + 1, failures };
          break;
        }
      }
    } finally {
      await fronted.giveBack();
    }
    // The actions that ran in full acted on their stand-ins.
    const ran = stopped
      ? actionOf[stopped.step]!
      : unchecked
        ? unchecked.actionsRan
        : actions.length;
    const reported = new Set<number>();
    if (standIn)
      for (const used of standIns.sort((a, b) => a.actionIndex - b.actionIndex))
        if (used.actionIndex < ran && !reported.has(used.actionIndex)) {
          reported.add(used.actionIndex);
          standIn(used);
        }
    if (unchecked) {
      if (unconfirmedInput) unconfirmed?.();
      if (commit) uncommitted?.(commit);
      const count = command.action.type === "batch" ? command.action.actions.length : 1;
      const failure = new ComputerBackendError(
        "driver_failed",
        `${
          unchecked.actionsRan === 1
            ? "Action 1 of the batch"
            : `Actions 1 to ${unchecked.actionsRan} of the batch`
        } ran, but ${unchecked.failures.join("; ")}. The batch stopped there`,
        false,
        true,
      );
      // The last action checked is the one whose outcome is unknown; the
      // actions after it did not run.
      if (!single && count > 1)
        failure.details = {
          batchActionsCompleted: unchecked.actionsRan - 1,
          batchStoppedActionState: "outcome_unknown",
        };
      throw failure;
    }
    if (!stopped) {
      if (unconfirmedInput) unconfirmed?.();
      if (commit) uncommitted?.(commit);
      const after = await this.observeAfter(command.targetId, acted, known, report, observed);
      const count = command.action.type === "batch" ? command.action.actions.length : 1;
      // A value set last that its app is not known to have taken, with no
      // reading showing it failed: every action ran and the last one's outcome
      // is unknown, as a value set before a press is (a retry never reads the
      // batch as done), with the reading after it.
      const uncommittedEnd = (reading: ComputerBackendObservation | null) => {
        const failure = new ComputerBackendError(
          "driver_failed",
          `${single || count === 1 ? "The value was written" : `All ${count} actions of the batch ran`}, but ${uncommittedWrites.join("; ")}`,
          false,
          true,
        );
        if (!single && count > 1)
          failure.details = {
            batchActionsCompleted: count - 1,
            batchStoppedActionState: "outcome_unknown",
          };
        return withReading(failure, reading);
      };
      if (after?.target.id !== command.targetId) {
        if (uncommittedWrites.length) throw uncommittedEnd(after);
        return after;
      }
      const { after: confirmed, failures } = await this.confirmInput(after, steps.slice(lastPart));
      if (failures.length) {
        const failure = new ComputerBackendError(
          "driver_failed",
          `${single ? "The keys were typed" : `All ${count} actions of the batch ran`}, but ${failures.join("; ")}`,
          false,
          true,
        );
        // Every action ran: the batch reports its last one as the one
        // whose outcome is unknown, never later actions as not run.
        if (!single && count > 1)
          failure.details = {
            batchActionsCompleted: count - 1,
            batchStoppedActionState: "outcome_unknown",
          };
        throw failure;
      }
      if (uncommittedWrites.length) throw uncommittedEnd(confirmed);
      return confirmed;
    }
    const { step, outcome } = stopped;
    const action = actionOf[step]!;
    // An action that stopped after its first step ran in part.
    const definite = outcome.definite && actionOf.indexOf(action) === step;
    const stoppedAction =
      command.action.type === "batch" ? command.action.actions[action] : undefined;
    const refusal = definite
      ? ((stoppedAction?.type === "keyboard"
          ? this.keyboardRefusal(
              command.targetId,
              outcome.cuaCode,
              outcome.code ?? "invalid_action",
              observed,
            )
          : null) ??
        (await this.elementWindowRefusal(
          command.targetId,
          outcome.cuaCode,
          outcome.code ?? "invalid_action",
          outcome.message,
        )))
      : null;
    const reason =
      refusal?.message ??
      (outcome.cuaCode === "ambiguous" ? ambiguityForRefs(outcome.message) : outcome.message);
    const message = single
      ? `CUA stopped part way through the input: ${reason}`
      : `CUA stopped the batch at action ${action + 1}: ${reason}`;
    if (step === 0 && definite)
      throw new ComputerBackendError(outcome.code ?? "driver_failed", message, false, false);
    const failure = new ComputerBackendError(
      definite ? (outcome.code ?? "driver_failed") : "outcome_unknown",
      message,
      false,
      true,
    );
    if (!single)
      failure.details = {
        batchActionsCompleted: action,
        batchStoppedActionState: definite ? "failed" : "outcome_unknown",
      };
    throw failure;
  }
}
