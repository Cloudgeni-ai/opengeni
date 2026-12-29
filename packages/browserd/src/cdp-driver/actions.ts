import {
  type BrowserAction,
  BrowserActionCommand,
  type BrowserActionCommand as BrowserActionCommandValue,
  type BrowserActionNote as BrowserActionNoteValue,
  type BrowserLocator,
  type BrowserObservation as BrowserObservationValue,
  browserActionDeadlineMs,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import {
  InteractionControllerError,
  InteractionDefiniteDriverError,
  type InteractionDispatchTrace,
  InteractionOutcomeUnknownDriverError,
} from "@opengeni/interaction";
import { CdpProtocolError, CdpSessionDetachedError } from "../cdp";
import { reportUnexpectedDispatchError } from "../controller-diagnostics";
import {
  ACTION_REPLY_MARGIN_MS,
  type ActionBudget,
  ActionBudgetSpentError,
  DIALOG_GUIDANCE,
  DialogBlockedError,
  actionBudget,
  dialogSummary,
} from "./action-budget";
import {
  CHECKABLE_FUNCTION,
  CHECKED_FUNCTION,
  CHECK_CLICK_FUNCTION,
  CHECK_COVERING_LABEL_FUNCTION,
  CHECK_LABEL_SPOT_FUNCTION,
  NOT_CHECKABLE_MESSAGE,
} from "./checkable-controls";
import { SELECT_OPTIONS_FUNCTION, SELECT_TARGET_FUNCTION } from "./dropdowns";
import { LIST_CURRENT_TABS } from "./gone-tabs";
import { FILLED_DOCUMENT_GONE } from "./hit-target-guard";
import {
  AFTER_KEY_EFFECTS_EXPRESSION,
  characterKey,
  keyEventPacer,
  materializeCommandSecrets,
} from "./keys";
import {
  DocumentMovedBeforeInputError,
  FRAME_CAPTURE_TIMEOUT_MS,
  LOCATOR_WAIT_MS,
  delay,
} from "./limits";
import { DialogOpenedSignal, browserTransportFailure, classifyActionFailure } from "./page-errors";
import { PAGE_INPUT_ACTIONS, sameScale } from "./presented-frames";
import { PAGE_SCROLL_FUNCTION, SCROLL_FUNCTION } from "./scrolling";
import { LATE_REQUEST_ACTIONS, settleBaseline } from "./settling";
import {
  CONFIRM_EDITABLE_VALUE_FUNCTION,
  LIGHTPANDA_TYPING_TARGET_EXPRESSION,
  TAB_DISCONNECTED_UNDER_INPUT,
  TEXT_INSERT_TARGET_EXPRESSION,
  TEXT_INSERT_TARGET_FUNCTION,
  TYPE_INSERT_NO_TEXT_FIELD_MESSAGE,
  TYPE_KEYS_TEXT_ONLY_MESSAGE,
} from "./text-input";
import { BrowserTransfers } from "./transfers";
import type { ActionSettleBaseline, TargetInfo, TargetState, ViewportEmulation } from "./types";
import { json } from "./values";
import { VIEWPORT_NOT_TAKEN_MESSAGE, VIEWPORT_RESET_NOT_TAKEN_MESSAGE } from "./viewport";

/** Least time between two key events of type mode "keys". A remote-desktop
 * viewer forwards each key event at once, and the remote side may take them
 * slower than a page can send them: QEMU's VNC server holds each key event
 * for 10 ms and silently drops events once 1024 are queued, so a long typed
 * line arrived late and missing characters. A person types slower than one
 * event per 15 ms, so remote sides keep up with it. */
const KEYS_MODE_EVENT_INTERVAL_MS = 15;

/** Performing one action from its request to the observation returned after it. @internal */
export class BrowserActions extends BrowserTransfers {
  async dispatch(
    commandInput: BrowserActionCommandValue & { observationMode: "none" },
    trace?: InteractionDispatchTrace,
  ): Promise<null>;
  async dispatch(
    commandInput: BrowserActionCommandValue & { observationMode: "input" },
    trace?: InteractionDispatchTrace,
  ): Promise<BrowserObservationValue | null>;
  async dispatch(
    commandInput: BrowserActionCommandValue & { observationMode?: "full" },
    trace?: InteractionDispatchTrace,
  ): Promise<BrowserObservationValue>;
  async dispatch(
    commandInput: BrowserActionCommandValue,
    trace?: InteractionDispatchTrace,
  ): Promise<BrowserObservationValue>;
  async dispatch(
    commandInput: BrowserActionCommandValue,
    trace?: InteractionDispatchTrace,
  ): Promise<BrowserObservationValue | null> {
    const parsed = BrowserActionCommand.parse(commandInput);
    const command = materializeCommandSecrets(parsed);
    // Input counts as sent once an effectful command left browserd, so a later
    // unresponsive-tab deadline must keep the action's outcome uncertain.
    let effects: { state: TargetState; before: number } | undefined;
    // Where a run of the actions is: the action it is on, the tab's input
    // count before that action, and whether every action has run. When the
    // tab's debugging ends at a known point, the rest run on a new
    // attachment (see resumeAfterDetach) from `resumeFrom`.
    const progress = { actionIndex: 0, effectsBefore: 0, allRan: false };
    let resumeFrom = 0;
    const targetId = this.browserTargetIdOf(command.targetId);
    // A tab in front whose page did not answer may wait on a dialog only the
    // person sees, which no debugger can read: cancelling it hides the tab
    // for a moment instead.
    if (
      command.action.type === "handle_dialog" &&
      command.action.response === "dismiss" &&
      this.personDialogs &&
      this.unansweredTabs.has(targetId) &&
      !this.states.has(targetId) &&
      (await this.cancelPersonDialog(command, targetId))
    ) {
      if (command.observationMode === "none" || command.observationMode === "input") return null;
      return await this.observe(this.tabIdOf(targetId));
    }
    // While an action runs, a navigation it starts is watched, so a website
    // that never answers ends the action instead of the tab (see
    // watchActionNavigation).
    const act = async (state: TargetState, info: TargetInfo) => {
      state.watchingActionNavigation = true;
      try {
        return await actOn(state, info);
      } finally {
        state.watchingActionNavigation = false;
        state.unansweredActionNavigation = null;
        this.endActionNavigationWatch(state);
      }
    };
    const actOn = async (state: TargetState, info: TargetInfo) => {
      effects = { state, before: state.actionEffectCount };
      const actions = command.action.type === "batch" ? command.action.actions : [command.action];
      progress.allRan = false;
      progress.actionIndex = resumeFrom;
      progress.effectsBefore = state.actionEffectCount;
      try {
        if (!state.dialog) await this.refreshFrame(state);
        // The remaining actions of a batch without fenceEachAction follow
        // the page wherever the earlier ones took it.
        if (resumeFrom === 0 || (command.action.type === "batch" && command.action.fenceEachAction))
          this.assertExpectedGenerations(command, state);
        if (state.dialog && actions[resumeFrom]?.type !== "handle_dialog") {
          throw new InteractionDefiniteDriverError(
            "invalid_action",
            "browser JavaScript dialog must be handled before another action",
          );
        }
      } catch (error) {
        if (resumeFrom === 0 || !(error instanceof InteractionDefiniteDriverError)) throw error;
        const unknown = new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          `browser action #${resumeFrom} (${actions[resumeFrom]!.type}) failed after it sent input or completed ${resumeFrom} action(s) (${error.code}: ${error.message}); check the current page before continuing and do not replay the completed actions automatically`,
        );
        unknown.failureReason = error.failureReason ?? error.code;
        throw unknown;
      }
      if (!(command.action.type === "viewport" && command.action.mode === "fit")) {
        await this.bringToFrontForAction(state);
      }
      let completedActions = resumeFrom;
      // Navigations complete only once their page committed, so a batch that
      // has so far only navigated and waited knows exactly where the tab is.
      const ran = actions.slice(0, resumeFrom);
      let onlyCommittedNavigation = ran.every(
        (action) =>
          action.type === "navigate" || action.type === "history" || action.type === "wait",
      );
      let committedNavigations = ran.filter(
        (action) => action.type === "navigate" || action.type === "history",
      ).length;
      const initialEffectCount = state.actionEffectCount;
      const requestsBeforeActions = {
        open: new Set(state.inflightRequests),
        activity: state.networkActivitySequence,
        navigation: state.navigationSequence,
      };
      for (const [actionIndex, action] of actions.entries()) {
        if (actionIndex < resumeFrom) continue;
        state.actionTrace = trace ? { actionIndex, trace } : undefined;
        state.locatorFollowsNavigation =
          command.action.type === "batch" && !command.action.fenceEachAction && actionIndex > 0;
        state.accessibilityRebuildDue = true;
        const effectsBeforeAction = state.actionEffectCount;
        progress.actionIndex = actionIndex;
        progress.effectsBefore = effectsBeforeAction;
        delete state.pendingClick;
        try {
          if (action.type === "handle_dialog") {
            await this.dispatchAction(state, action, command.operationId);
          } else {
            // A dialog the previous action opened, or one that opens while
            // this action reads the page, ends the batch here: the page
            // cannot answer until the dialog is handled.
            await this.untilDialog(state, async () => {
              await this.settleUnsettledHitTargetGuards(state);
              if (
                completedActions > 0 &&
                command.action.type === "batch" &&
                command.action.fenceEachAction
              ) {
                await this.refreshFrame(state);
                this.assertExpectedGenerations(command, state);
              }
              await this.dispatchAction(state, action, command.operationId, {
                // Only an action whose locators already follow the page to a
                // new document (a later action of a batch without
                // fenceEachAction) may look again there. A single or first
                // action is fenced to the document the caller checked, so a
                // change before its input stays a refusal.
                refindAfterDocumentChange: state.locatorFollowsNavigation === true,
              });
              await this.awaitActionNavigation(state);
            });
          }
          state.nodeRoute = null;
          state.inputFence = null;
          state.actionTrace = undefined;
          state.locatorFollowsNavigation = false;
          completedActions += 1;
          if (action.type === "navigate" || action.type === "history") committedNavigations += 1;
          else if (action.type !== "wait") onlyCommittedNavigation = false;
          if (state.dialog) {
            if (completedActions < actions.length)
              throw await this.dialogPause(state, info.targetId, actions.length, completedActions);
            break;
          }
        } catch (thrown) {
          state.nodeRoute = null;
          state.inputFence = null;
          state.actionTrace = undefined;
          state.locatorFollowsNavigation = false;
          const error = classifyActionFailure(thrown, command);
          if (error instanceof DialogBlockedError || error instanceof DialogOpenedSignal) {
            // This action counts as run once it sent input: that input is
            // what opened the dialog, or it may have had effects before it.
            if (state.actionEffectCount !== effectsBeforeAction) completedActions += 1;
            if (completedActions < actions.length || state.actionEffectCount === initialEffectCount)
              throw await this.dialogPause(state, info.targetId, actions.length, completedActions);
            break;
          }
          if (
            error instanceof InteractionDefiniteDriverError &&
            completedActions === 0 &&
            state.actionEffectCount === initialEffectCount
          )
            throw await this.withFailureObservation(state, info.targetId, command, error, null);
          if (
            error instanceof InteractionDefiniteDriverError &&
            action.type === "wait" &&
            onlyCommittedNavigation &&
            committedNavigations > 0
          ) {
            const waitFailure = new InteractionDefiniteDriverError(
              error.code,
              `browser action #${actionIndex} (wait) failed after the preceding navigation committed (${error.code}: ${error.message}); the tab shows the committed page`,
              error.retryable,
            );
            waitFailure.failureReason = error.failureReason;
            throw await this.withFailureObservation(
              state,
              info.targetId,
              command,
              waitFailure,
              null,
            );
          }
          let thrownAfterEffects = error;
          if (error instanceof InteractionDefiniteDriverError) {
            const unknown = new InteractionOutcomeUnknownDriverError(
              "outcome_unknown",
              `browser action ${actions.length > 1 ? `#${actionIndex} (${action.type}) ` : ""}failed after it sent input or completed ${completedActions} action(s) (${error.code}: ${error.message}); check the current page before continuing and do not replay the completed actions automatically`,
            );
            // Operators still see what actually failed (a website that did
            // not answer, a timeout) behind the generic outcome_unknown.
            unknown.failureReason = error.failureReason ?? error.code;
            thrownAfterEffects = unknown;
          }
          throw await this.withFailureObservation(
            state,
            info.targetId,
            command,
            thrownAfterEffects,
            requestsBeforeActions,
          );
        }
      }
      progress.allRan = true;
      // An open dialog is the page's state, whatever view was asked for: the
      // caller must handle it before anything else works in this tab. Its
      // observation reads nothing from the blocked page.
      if (state.dialog)
        return await this.observeUnlocked(
          state,
          await this.requireTargetInfo(await this.ensureConnection(), info.targetId),
        );
      if (command.observationMode === "none") return null;
      // A navigation may have moved the tab to a new attachment (a PDF ends
      // the old one): the page it opened is read there.
      if (actions.at(-1)?.type === "navigate" && !this.attached(state))
        return await this.observe(command.targetId);
      if (command.observationMode === "input") {
        // A live viewer already has pixels. Only native dropdowns need the
        // semantic options that Chromium's page stream cannot paint. Keep
        // ordinary clicks off the full accessibility/snapshot path.
        if (
          command.action.type !== "pointer" ||
          command.action.action !== "click" ||
          (command.action.button !== undefined && command.action.button !== "left") ||
          state.dialog ||
          !this.focusedInputObservations
        )
          return null;
        try {
          if (!(await this.mayHaveFocusedNativeSelect(state))) return null;
          const currentInfo = await this.requireTargetInfo(
            await this.ensureConnection(),
            info.targetId,
          );
          const observed = await this.observeUnlocked(state, currentInfo);
          // A focused iframe is a hint only. The authoritative AX focus and
          // redacted DOM metadata must actually identify a native select.
          const pending = [
            ...(observed.semantic?.kind === "snapshot" ? observed.semantic.roots : []),
          ];
          while (pending.length) {
            const node = pending.pop()!;
            if (node.children) pending.push(...node.children);
            if (
              node.ref === observed.focusedRef &&
              node.native?.platform === "dom" &&
              isRecord(node.native.data) &&
              node.native.data.kind === "native-select"
            )
              return observed;
          }
        } catch {
          // The click already completed. An optional focus read must never
          // turn it into a failed mutation or invite a duplicate click.
        }
        return null;
      }
      try {
        // Navigation already waits for the new document to load, and an
        // explicit wait has its own condition; only page input settles here.
        const last = actions.at(-1)?.type;
        // The page may open another dialog while it settles (for example the
        // next one in a sequence after handle_dialog): report that one.
        try {
          return await this.untilDialog(state, async () => {
            if (last !== "navigate" && last !== "history" && last !== "wait")
              await this.settleActionRequests(state, requestsBeforeActions);
            // Taken before animations settle: a handler may start its request
            // while a click ripple or transition is still running.
            const late =
              last !== undefined && LATE_REQUEST_ACTIONS.has(last) ? settleBaseline(state) : null;
            await this.settleFiniteAnimations(state);
            if (late) await this.settleLateActionRequests(state, late);
            const currentInfo = await this.requireTargetInfo(
              await this.ensureConnection(),
              info.targetId,
            );
            return await this.observeUnlocked(state, currentInfo);
          });
        } catch (error) {
          if (!(error instanceof DialogBlockedError)) throw error;
          return await this.observeUnlocked(
            state,
            await this.requireTargetInfo(await this.ensureConnection(), info.targetId),
          );
        }
      } catch (error) {
        // Input has already been dispatched. A closing popup or failed
        // follow-up read cannot prove that the mutation itself failed.
        const retiredSession =
          (error instanceof CdpProtocolError &&
            error.code === -32_001 &&
            this.states.get(state.targetId) !== state) ||
          (error instanceof InteractionControllerError &&
            error.cause instanceof CdpSessionDetachedError);
        // The tab closed after the input, not by a close-tab call: its page
        // closed it, as a finished sign-in or payment window does. The input
        // reached the page, so the actions completed; only the outline of a
        // tab that no longer exists is missing.
        const gone = this.goneTargets.get(this.tabIdOf(state.targetId));
        if (
          gone?.kind === "closed" &&
          !gone.byCloseCall &&
          this.states.get(state.targetId) !== state &&
          (retiredSession ||
            (error instanceof InteractionDefiniteDriverError && error.code === "target_not_found"))
        ) {
          trace?.record({
            actionIndex: actions.length - 1,
            kind: "observation_unavailable",
            message: `${
              actions.length > 1
                ? `all ${actions.length} actions completed`
                : "the action completed"
            }, and then this tab closed (its page closed it, as a finished sign-in or payment window does, or someone closed it), so this receipt has no outline; ${LIST_CURRENT_TABS}`,
          } satisfies BrowserActionNoteValue);
          return null;
        }
        // A native invalid-session reply after this exact attachment retired
        // is target loss, not loss of the browser transport or healthy peers.
        if (!(error instanceof InteractionDefiniteDriverError) && !retiredSession) {
          if (error instanceof InteractionControllerError || browserTransportFailure(error))
            throw error;
          // Every action ran. Only reading the page after them failed (a page
          // whose frames keep changing, say), and the browser is still there:
          // the actions completed, and the receipt says why it has no outline.
          reportUnexpectedDispatchError("browser", error, command);
          trace?.record({
            actionIndex: actions.length - 1,
            kind: "observation_unavailable",
            message:
              actions.length > 1
                ? `all ${actions.length} actions completed, but the page could not be read after them, so this receipt has no outline; observe the tab to see the page now`
                : "the action completed, but the page could not be read after it, so this receipt has no outline; observe the tab to see the page now",
          } satisfies BrowserActionNoteValue);
          return null;
        }
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          "Browser input was sent, but the resulting page could not be observed. Check the current tabs before continuing; do not repeat the action automatically.",
        );
      }
    };
    // The tab's debugging can end between the caller's observation and this
    // action (Chrome ends it when another extension adds a frame, as a
    // password manager does for a focused field), and the extension may
    // refuse the action's first read before that detach reaches us. Until
    // input was sent, nothing ran: start again on a new attachment.
    const retryBeforeInput = () =>
      effects === undefined || effects.state.actionEffectCount === effects.before;
    const actions = command.action.type === "batch" ? command.action.actions : [command.action];
    const uploadBytes = await this.stagedUploadBytes(command.operationId, actions);
    const budgetMs = Math.max(
      0,
      browserActionDeadlineMs(command.action, { uploadBytes }) - ACTION_REPLY_MARGIN_MS,
    );
    const budget: ActionBudget = {
      deadlineAt: Date.now() + budgetMs,
      seconds: Math.round(budgetMs / 1_000),
      active: true,
    };
    const run = async (): Promise<BrowserObservationValue | null> => {
      // Each resume follows an attachment Chrome ended under an action; a page
      // that keeps ending them stops after one per action.
      for (let resumes = 0; ; resumes += 1) {
        try {
          return await this.withTarget(targetId, act, { retryBeforeInput });
        } catch (error) {
          const next =
            effects && resumes < actions.length
              ? await this.resumeAfterDetach(effects.state, progress, actions)
              : null;
          if (next !== null && next < actions.length) {
            resumeFrom = next;
            continue;
          }
          if (next !== null) {
            // Every action ran; only the page as they left it is read on the
            // new attachment. A page that cannot be read there leaves the
            // outcome unknown, as before.
            try {
              return command.observationMode === undefined || command.observationMode === "full"
                ? await this.observe(command.targetId)
                : null;
            } catch {
              // Reported below from the original failure.
            }
          }
          const failure = await this.actionFailure(error, effects);
          if (effects) await this.observeOnNewAttachment(failure, effects.state, command);
          throw failure;
        }
      }
    };
    let observation: BrowserObservationValue | null;
    try {
      observation = await actionBudget.run(budget, run);
    } finally {
      budget.active = false;
    }
    this.refreshSubscribedFrame(targetId);
    return observation;
  }

  /**
   * Where a run of actions can go on after Chrome ended the tab's debugging
   * under it (it does when another extension adds a frame of its own, as a
   * password manager does when a login field gets focus), or null when it
   * cannot. The next action to run on a new attachment, or the number of
   * actions when every one ran:
   * - every action ran, and only reading the page after them failed;
   * - the action under way sent no input: it runs again;
   * - its fill's field holds the value on the new attachment: the fill is
   *   complete;
   * - its click's press reached the element (its hit-target guard reported
   *   so) and the new attachment sends the release: the click is complete.
   * Anything else stays unknown.
   */
  private async resumeAfterDetach(
    state: TargetState,
    progress: { actionIndex: number; effectsBefore: number; allRan: boolean },
    actions: ReadonlyArray<{ readonly type: string }>,
  ): Promise<number | null> {
    try {
      await (await this.ensureConnection()).flushEvents?.();
    } catch {
      return null;
    }
    if (
      this.states.get(state.targetId) === state ||
      this.crashedTargets.has(state.targetId) ||
      this.goneTargets.has(this.tabIdOf(state.targetId)) ||
      state.dialog
    )
      return null;
    if (progress.allRan) return actions.length;
    const index = progress.actionIndex;
    if (state.actionEffectCount === progress.effectsBefore) return index;
    if (actions[index]?.type === "fill" && (await this.fillHeldOnNewAttachment(state)))
      return index + 1;
    if (await this.finishClickOnNewAttachment(state)) return index + 1;
    return null;
  }

  /**
   * Finishes a single click whose press went out and reached its element
   * before the tab's debugging ended: the new attachment sends the release
   * at the same point, so the page gets the click a person's press and
   * release give it. The guard's report proves the press arrived; without it
   * nothing is sent. Chrome dispatches a click only for a release that
   * follows a press, so a release the old attachment did deliver adds only a
   * mouseup.
   */
  private async finishClickOnNewAttachment(state: TargetState): Promise<boolean> {
    const click = state.pendingClick;
    if (!click || click.verdicts.length === 0 || click.verdicts[0] !== null) return false;
    try {
      await this.withTarget(state.targetId, async (current) => {
        await this.sendActionTarget(current, "Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: click.x,
          y: click.y,
          button: click.button,
          clickCount: 1,
        });
      });
      return true;
    } catch {
      return false;
    }
  }

  /** What a failed action reports, given whether it already sent input. */
  private async actionFailure(
    error: unknown,
    effects: { state: TargetState; before: number } | undefined,
  ): Promise<unknown> {
    const inputSent = effects !== undefined && effects.state.actionEffectCount !== effects.before;
    if (error instanceof ActionBudgetSpentError) {
      return inputSent
        ? new InteractionOutcomeUnknownDriverError(
            "tab_not_responding",
            `The input was sent, but this page then answered too slowly for the action to finish within ${error.seconds} seconds: it keeps its main thread busy. Check the page before continuing; do not repeat the action automatically.`,
          )
        : new InteractionDefiniteDriverError(
            "tab_not_responding",
            `This page answered too slowly to act on: it keeps its main thread busy, so the action could not be prepared within ${error.seconds} seconds and nothing was sent. Wait a few seconds and try again; reload the tab if it stays this slow.`,
          );
    }
    if (error instanceof InteractionControllerError && error.code === "tab_not_responding") {
      return inputSent
        ? new InteractionOutcomeUnknownDriverError(
            "tab_not_responding",
            `${error.message} Input was already sent: check its effects after recovery and do not repeat the action automatically.`,
          )
        : new InteractionDefiniteDriverError("tab_not_responding", error.message);
    }
    // A tab the browser will not let us control (an attached tab Chrome
    // refuses to debug) fails before any input when nothing was sent yet,
    // so the action definitely did not run.
    if (
      error instanceof InteractionControllerError &&
      (error.code === "resource_unavailable" || error.code === "operation_conflict") &&
      !inputSent
    ) {
      return new InteractionDefiniteDriverError(error.code, error.message, error.retryable);
    }
    // The tab's debugging ended after input was sent, while a command was
    // under way or before the next one could be: whether the rest ran is
    // unknown.
    if (
      error instanceof CdpSessionDetachedError ||
      (inputSent && effects && (await this.attachmentEndedUnder(effects.state, error)))
    ) {
      return new InteractionOutcomeUnknownDriverError(
        "outcome_unknown",
        TAB_DISCONNECTED_UNDER_INPUT,
      );
    }
    return error;
  }

  /**
   * After the tab's debugging ended under an action (Chrome ends it when
   * another extension adds a frame to the page, as password managers do when
   * a login field gets focus), attaches the tab again and reads it, so the
   * receipt shows the page as the action left it and the caller can continue
   * without another call. Best effort, like any failure observation.
   */
  private async observeOnNewAttachment(
    failure: unknown,
    state: TargetState,
    command: BrowserActionCommandValue,
  ): Promise<void> {
    if (
      !(
        failure instanceof InteractionDefiniteDriverError ||
        failure instanceof InteractionOutcomeUnknownDriverError
      ) ||
      failure.observation !== null ||
      (command.observationMode !== undefined && command.observationMode !== "full")
    )
      return;
    try {
      await (await this.ensureConnection()).flushEvents?.();
      if (this.states.get(state.targetId) === state || this.crashedTargets.has(state.targetId))
        return;
      failure.observation = await this.observe(command.targetId);
    } catch {
      // Optional context only.
    }
  }

  /**
   * Whether a single fill whose tab's debugging ended under it (Chrome ends it
   * when another extension adds a frame as the field gets focus, as password
   * managers' card and login menus do) left its field holding the requested
   * value, read on the tab's new attachment. Only then is the fill known to be
   * complete; anything else stays unknown.
   */
  private async fillHeldOnNewAttachment(state: TargetState): Promise<boolean> {
    const fill = state.pendingFill;
    if (!fill) return false;
    try {
      return await this.withTarget(
        state.targetId,
        async (current) =>
          (await this.callOnNode(current, fill.backendDOMNodeId, CONFIRM_EDITABLE_VALUE_FUNCTION, [
            { value: fill.value },
          ])) === true,
        { read: true },
      );
    } catch {
      return false;
    }
  }

  /**
   * Attaches the page as it is after a failed action, so the receipt already
   * shows current elements (for example fresh refs after a stale one) and the
   * caller needs no separate observation. Best effort: the failure itself
   * always stands, and a page that cannot be read leaves it without one.
   * `settleAfter` is set when input may have been sent.
   */
  private async withFailureObservation(
    state: TargetState,
    targetId: string,
    command: BrowserActionCommandValue,
    error: unknown,
    settleAfter: ActionSettleBaseline | null,
  ): Promise<unknown> {
    if (
      !(
        error instanceof InteractionDefiniteDriverError ||
        error instanceof InteractionOutcomeUnknownDriverError
      )
    )
      return error;
    // An open dialog is shown whatever view was asked for: the caller has to
    // answer it next. Its observation reads nothing from the blocked page.
    if (state.dialog) {
      try {
        const info = await this.requireTargetInfo(await this.ensureConnection(), targetId);
        error.observation = await this.observeUnlocked(state, info);
      } catch {
        // Optional context only.
      }
      return error;
    }
    if (command.observationMode !== undefined && command.observationMode !== "full") return error;
    try {
      if (settleAfter) {
        await this.settleActionRequests(state, settleAfter);
        await this.settleFiniteAnimations(state);
      }
      const info = await this.requireTargetInfo(await this.ensureConnection(), targetId);
      error.observation = await this.observeUnlocked(state, info);
    } catch {
      // Optional context only; never replace the action's own failure.
    }
    return error;
  }

  /** The failure for a batch a JavaScript dialog stopped before its end, or
   * for an action a dialog blocked before it sent any input. It carries the
   * page's observation, with the dialog, so the caller can answer it next. */
  private async dialogPause(
    state: TargetState,
    targetId: string,
    total: number,
    completed: number,
  ): Promise<Error> {
    const summary = dialogSummary(state.dialog);
    const error =
      completed === 0
        ? new InteractionDefiniteDriverError(
            "invalid_action",
            `${summary} ${total > 1 ? "No action in this batch ran." : "The action did not run."} ${DIALOG_GUIDANCE}`,
          )
        : new InteractionOutcomeUnknownDriverError(
            "outcome_unknown",
            `${summary} ${completed} of ${total} actions ran; the last of them opened the dialog or was interrupted by it, and the remaining actions did not run. ${DIALOG_GUIDANCE} Then check the page before continuing; do not replay the actions that ran.`,
          );
    try {
      const info = await this.requireTargetInfo(await this.ensureConnection(), targetId);
      error.observation = await this.observeUnlocked(state, info);
    } catch {
      // Optional context only; the failure itself names the dialog.
    }
    return error;
  }

  private async dispatchAction(
    state: TargetState,
    action: BrowserAction,
    operationId: string,
    options: { refindAfterDocumentChange?: boolean } = {},
  ): Promise<void> {
    const startedAt = Date.now();
    try {
      await this.dispatchActionOnce(state, action, operationId);
      return;
    } catch (error) {
      // The page moved to a new document after the action found its element,
      // just before its first input event (which would have landed on the new
      // page at the old element's position). Only an action whose locators
      // follow the page by design (a later action of a batch without
      // fenceEachAction) looks for an element named by role, text or another
      // locator once more there, within its own locator deadline. A single or
      // first action is fenced to the document its caller checked, and a ref
      // names an element of the page the caller saw: both stay refusals.
      const locators = actionLocators(action);
      if (
        options.refindAfterDocumentChange !== true ||
        !(error instanceof DocumentMovedBeforeInputError) ||
        locators.length === 0 ||
        locators.some((locator) => locator.kind === "ref")
      )
        throw error;
      state.locatorDeadline = startedAt + LOCATOR_WAIT_MS;
    }
    try {
      await this.refreshFrame(state);
      await this.dispatchActionOnce(state, action, operationId);
    } catch (error) {
      if (error instanceof InteractionDefiniteDriverError && error.code === "locator_not_found") {
        throw new InteractionDefiniteDriverError(
          "document_stale",
          `browser document changed before the action sent input, and its element was not found on the new page (${error.message}); no input was sent`,
        );
      }
      throw error;
    } finally {
      state.locatorDeadline = null;
    }
  }

  private async dispatchActionOnce(
    state: TargetState,
    action: BrowserAction,
    operationId: string,
  ): Promise<void> {
    state.nodeRoute = null;
    state.inputFence = null;
    if (PAGE_INPUT_ACTIONS.has(action.type)) await this.drawHiddenTabForInput(state);
    switch (action.type) {
      case "navigate":
        await this.navigate(state, action.url);
        return;
      case "history":
        await this.navigateHistory(state, action.direction);
        return;
      case "activate":
        // Bringing the tab to the front is the action's effect: once sent, a
        // later failure (a refused reattach, an unresponsive tab) leaves its
        // outcome unknown rather than definitely not run.
        state.actionEffectCount += 1;
        await (
          await this.ensureConnection()
        ).send("Target.activateTarget", {
          targetId: state.targetId,
        });
        this.frontTargetId = state.targetId;
        return;
      case "viewport": {
        this.assertViewportEmulation();
        const mode = action.mode ?? "explicit";
        // Runs in the target action queue, so a fit queued behind an explicit
        // change cannot overwrite it even if both used the same frame fence.
        if (mode === "fit" && this.targetViewports.get(state.targetId)?.mode === "explicit") return;
        const viewport: ViewportEmulation = {
          width: action.width,
          height: action.height,
          deviceScaleFactor: action.deviceScaleFactor ?? 1,
          mobile: action.mobile,
          mode,
        };
        await this.withFramesPaused(state, async () => {
          if (!state.emulatedViewport) {
            const own = await this.measureViewport(state);
            state.ownViewport = own && own !== "busy" ? own : undefined;
          }
          await this.applyViewportChange(
            state,
            async () => {
              // Touch first: the page answers it only between its own tasks,
              // and a new size starts the page's resize work, which can keep
              // it busy for a long time. The size itself the browser applies
              // without waiting for the page.
              if (viewport.mobile || state.touchEmulated) {
                await this.sendActionTarget(state, "Emulation.setTouchEmulationEnabled", {
                  enabled: viewport.mobile,
                  ...(viewport.mobile ? { maxTouchPoints: 1 } : {}),
                });
                state.touchEmulated = viewport.mobile;
              }
              const deadline = await this.sendSize(
                state,
                "Emulation.setDeviceMetricsOverride",
                {
                  width: viewport.width,
                  height: viewport.height,
                  deviceScaleFactor: viewport.deviceScaleFactor,
                  mobile: viewport.mobile,
                  screenWidth: viewport.width,
                  screenHeight: viewport.height,
                },
                // A lost reply is not proof the explicit change did not take.
                () => {
                  if (mode === "explicit") this.targetViewports.set(state.targetId, viewport);
                },
              );
              if (mode === "fit") this.targetViewports.set(state.targetId, viewport);
              state.emulatedViewport = {
                width: viewport.width,
                height: viewport.height,
                deviceScaleFactor: viewport.deviceScaleFactor,
              };
              return deadline;
            },
            // The screen is exactly the size set. The layout size can be a
            // pixel more under a fractional display scale, and the reported
            // scale includes the browser's zoom, so neither is compared.
            (measured) =>
              measured.screenWidth === viewport.width && measured.screenHeight === viewport.height,
            VIEWPORT_NOT_TAKEN_MESSAGE,
          );
          if (mode === "fit") {
            this.fittedViewport = {
              viewport,
              preexisting: new Set([...this.firstSeenAt.keys(), ...this.states.keys()]),
            };
          }
        });
        return;
      }
      case "viewport_reset": {
        this.assertViewportEmulation();
        const emulated = state.emulatedViewport;
        await this.withFramesPaused(state, async () => {
          const own = state.ownViewport;
          await this.applyViewportChange(
            state,
            async () => {
              if (state.touchEmulated) {
                await this.sendActionTarget(state, "Emulation.setTouchEmulationEnabled", {
                  enabled: false,
                });
                state.touchEmulated = false;
              }
              // After touch, as for a viewport change.
              const deadline = await this.sendSize(state, "Emulation.clearDeviceMetricsOverride");
              const remaining = deadline - Date.now();
              if (remaining > 0)
                await this.redrawTab(state, Math.min(remaining, FRAME_CAPTURE_TIMEOUT_MS));
              state.emulatedViewport = undefined;
              return deadline;
            },
            (measured) =>
              own
                ? sameScale(measured, own) &&
                  measured.screenWidth === own.screenWidth &&
                  measured.screenHeight === own.screenHeight &&
                  // A window resized since then has a new size of its own.
                  ((measured.window !== null &&
                    own.window !== null &&
                    (measured.window.width !== own.window.width ||
                      measured.window.height !== own.window.height)) ||
                    (measured.width === own.width && measured.height === own.height))
                : !emulated ||
                  !(
                    sameScale(measured, emulated) &&
                    measured.screenWidth === emulated.width &&
                    measured.screenHeight === emulated.height
                  ),
            VIEWPORT_RESET_NOT_TAKEN_MESSAGE,
          );
          // Release explicit ownership only once the reset is confirmed.
          this.targetViewports.delete(state.targetId);
          this.fittedViewport = null;
        });
        return;
      }
      case "click": {
        const node = await this.resolveActionLocator(state, action.locator);
        if ((action.button ?? "left") === "left" && (await this.chooseDropdownOption(state, node)))
          return;
        await this.clickNode(
          state,
          node.backendDOMNodeId,
          action.button ?? "left",
          1,
          node.frameId ?? state.frame.id,
        );
        return;
      }
      case "double_click": {
        const node = await this.resolveActionLocator(state, action.locator);
        await this.clickNode(
          state,
          node.backendDOMNodeId,
          "left",
          2,
          node.frameId ?? state.frame.id,
        );
        return;
      }
      case "hover": {
        const node = await this.resolveActionLocator(state, action.locator, { input: false });
        const point = await this.actionPoint(
          state,
          node.backendDOMNodeId,
          true,
          node.frameId ?? state.frame.id,
        );
        await this.sendActionTarget(state, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: point.x,
          y: point.y,
        });
        return;
      }
      case "fill": {
        delete state.pendingFill;
        const node = await this.resolveActionLocator(state, action.locator);
        if (await this.fillNativeDateTimeInput(state, node.backendDOMNodeId, action.value)) return;
        if (await this.fillSlider(state, node.backendDOMNodeId, action.value)) return;
        await this.assertFillableTarget(state, node.backendDOMNodeId);
        // Only a field in the page's own frame: a node of a cross-origin
        // frame is addressed through that frame's attachment.
        if (node.backendDOMNodeId !== null && !state.nodeRoute)
          state.pendingFill = { backendDOMNodeId: node.backendDOMNodeId, value: action.value };
        await this.focusNode(state, node.backendDOMNodeId);
        await this.selectFieldText(state, node.backendDOMNodeId, action.value === "");
        if (action.value || this.engine === "lightpanda")
          await this.sendActionTarget(state, "Input.insertText", {
            text: action.value,
          });
        let confirmed: unknown;
        try {
          confirmed = await this.callOnNode(
            state,
            node.backendDOMNodeId,
            CONFIRM_EDITABLE_VALUE_FUNCTION,
            [{ value: action.value }],
          );
        } catch (error) {
          // The input navigated the page or replaced its document (a
          // one-time-code form that submits itself once complete) before the
          // field could be read back. Chrome took the text, so the fill is
          // done; the observation that follows shows the page it led to.
          if (error instanceof CdpProtocolError && FILLED_DOCUMENT_GONE.test(error.message)) return;
          throw error;
        }
        if (confirmed === "removed") return;
        if (confirmed !== true) {
          throw new InteractionOutcomeUnknownDriverError(
            "outcome_unknown",
            "browser fill was dispatched but the field did not keep the requested value; check the current page before continuing",
          );
        }
        return;
      }
      case "type":
        if (action.locator) {
          const node = await this.resolveActionLocator(state, action.locator);
          // Check the target before focusing it: focus is an input effect,
          // so a refusal after it would surface as an unknown outcome.
          if (
            action.text &&
            action.mode !== "keys" &&
            this.engine !== "lightpanda" &&
            (await this.callOnNode(state, node.backendDOMNodeId, TEXT_INSERT_TARGET_FUNCTION, [
              { value: false },
            ])) === false
          ) {
            throw new InteractionDefiniteDriverError(
              "invalid_action",
              TYPE_INSERT_NO_TEXT_FIELD_MESSAGE,
            );
          }
          await this.focusNode(state, node.backendDOMNodeId);
        }
        if (
          action.text &&
          this.engine === "lightpanda" &&
          (await this.evaluate(state, LIGHTPANDA_TYPING_TARGET_EXPRESSION)) !== true
        ) {
          // Lightpanda 0.3.5 acknowledges insertText on contenteditable without
          // inserting anything. Refuse before dispatch rather than certify it.
          throw new InteractionDefiniteDriverError(
            "invalid_action",
            "Lightpanda typing requires an editable text input or textarea; use Chromium for rich-text editors",
          );
        }
        if (
          action.text &&
          action.mode !== "keys" &&
          this.engine !== "lightpanda" &&
          (await this.evaluate(state, TEXT_INSERT_TARGET_EXPRESSION)) === false
        ) {
          // Chromium drops inserted text without any event when the focused
          // element is not a text field (a canvas, a button, the page
          // itself), so the action would report text that never arrived.
          throw new InteractionDefiniteDriverError(
            "invalid_action",
            TYPE_INSERT_NO_TEXT_FIELD_MESSAGE,
          );
        }
        if (action.text && action.mode === "keys") {
          // One key press per character for split one-time-code boxes and
          // pages that listen for keydown and move focus themselves.
          // Such pages usually move focus a frame after the key (React
          // effects), so the next key waits for that frame; sent at once,
          // keys land in the old box and overwrite or drop characters.
          // A character with no US key goes as text only. A text field takes
          // it; a page that reads physical keys (a remote desktop) gets
          // nothing, so say which characters may not have arrived. Focus is
          // checked as each one is sent: earlier keys may have opened an
          // editor (a grid cell).
          const mayBeLost = new Set<string>();
          const pace = keyEventPacer(KEYS_MODE_EVENT_INTERVAL_MS);
          let first = true;
          for (const character of action.text) {
            if (!first) await this.evaluateAction(state, AFTER_KEY_EFFECTS_EXPRESSION);
            first = false;
            const key = characterKey(character);
            if (
              key.code === "" &&
              this.engine !== "lightpanda" &&
              !mayBeLost.has(key.text) &&
              (await this.evaluate(state, TEXT_INSERT_TARGET_EXPRESSION)) === false
            )
              mayBeLost.add(key.text);
            await this.pressKey(state, key, pace);
          }
          if (mayBeLost.size > 0) {
            const characters = [...mayBeLost];
            throw new InteractionOutcomeUnknownDriverError(
              "outcome_unknown",
              `${TYPE_KEYS_TEXT_ONLY_MESSAGE}${characters
                .slice(0, 20)
                .map((character) => JSON.stringify(character))
                .join(", ")}${characters.length > 20 ? ", …" : ""}`,
            );
          }
          return;
        }
        if (action.text)
          await this.sendActionTarget(state, "Input.insertText", {
            text: action.text,
          });
        return;
      case "press": {
        // Validate the key before focusing: focus is an input effect, so a
        // key rejected after it would surface as outcome_unknown instead of
        // a definite, side-effect-free invalid_action.
        const key = this.parseActionKey(action.key);
        if (action.locator) {
          const node = await this.resolveActionLocator(state, action.locator);
          await this.focusNode(state, node.backendDOMNodeId);
        }
        await this.pressKey(state, key);
        return;
      }
      case "select": {
        const node = await this.resolveActionLocator(state, action.locator);
        const inspected = await this.callOnNode(
          state,
          node.backendDOMNodeId,
          SELECT_TARGET_FUNCTION,
          [],
        );
        if (isRecord(inspected) && inspected.kind === "popup") {
          await this.selectPopupOptions(state, node, inspected, action.values);
          return;
        }
        const result = await this.changeSelection(
          state,
          node.backendDOMNodeId,
          SELECT_OPTIONS_FUNCTION,
          [{ value: action.values }],
        );
        if (result !== true) {
          throw new InteractionDefiniteDriverError(
            "invalid_action",
            isRecord(inspected) && inspected.kind === "native"
              ? "this select has no enabled option with that value or label, or takes only one option"
              : "browser locator is not a selectable control",
          );
        }
        return;
      }
      case "check": {
        const startedAt = Date.now();
        // A disabled control is refused at once below, so the locator does
        // not wait for it to be enabled, as other input does.
        const node = await this.resolveActionLocator(state, action.locator, { input: false });
        // The control the located element stands for (itself, the box it is
        // in, or its label's control); else the element itself, whose state
        // the accessibility tree may still give (a custom element's own role).
        const control = async (backendId: number | null) =>
          (await this.relatedNode(state, backendId, CHECKABLE_FUNCTION, []).catch(() => null)) ??
          backendId;
        let target = await control(node.backendDOMNodeId);
        const current =
          (await this.callOnNode(state, target, CHECKED_FUNCTION, [])) ??
          (await this.accessibleCheckedState(state, target));
        if (
          !isRecord(current) ||
          (typeof current.checked !== "boolean" && current.checked !== "mixed")
        ) {
          throw new InteractionDefiniteDriverError("invalid_action", NOT_CHECKABLE_MESSAGE);
        }
        if (current.checked === action.checked) return;
        if (current.radio === true && current.checked === true && !action.checked) {
          throw new InteractionDefiniteDriverError(
            "invalid_action",
            "a radio button turns off only when another option in its group is chosen; check that option instead",
          );
        }
        if (current.disabled === true) {
          throw new InteractionDefiniteDriverError(
            "invalid_action",
            `this ${typeof current.kind === "string" ? current.kind : "checkbox"} is disabled`,
          );
        }
        // A native input a person cannot see or reach is clicked through its
        // label, as a person does, where the click lands on the label's own
        // content rather than a link or other control in it; anything else is
        // clicked itself.
        const frameId = node.frameId ?? state.frame.id;
        const click = async (located: number | null) => {
          let part =
            (await this.relatedNode(state, located, CHECK_CLICK_FUNCTION, []).catch(() => null)) ??
            target;
          if (part === target) {
            // A native input under a box its own label draws on top of it (a
            // style library's checkbox) is clicked on that box, where a
            // person clicks; it is measured once scrolled into view.
            await this.actionPoint(state, target, false, frameId);
            part =
              (await this.relatedNode(state, target, CHECK_COVERING_LABEL_FUNCTION, []).catch(
                () => null,
              )) ?? target;
          }
          if (part !== target) {
            await this.actionPoint(state, part, false, frameId);
            if ((await this.callOnNode(state, part, CHECK_LABEL_SPOT_FUNCTION, [])) !== true) {
              throw new InteractionDefiniteDriverError(
                "invalid_action",
                `this ${typeof current.kind === "string" ? current.kind : "checkbox"} does not show, and a click on its label would land on a link or other control in it; find the box the page draws for it and click that`,
              );
            }
          }
          await this.clickNode(state, part, "left", 1, frameId);
        };
        let located = node.backendDOMNodeId;
        await click(located);
        // A box in the mixed state may turn on first and off with a second
        // click (a tri-state box); it gets that second click once, and only
        // when it then shows the opposite of what was asked.
        let clickedAgain = current.checked !== "mixed";
        // A page may show the new state a while after the click (a framework's
        // next render, a switch that saves first), within the time the action
        // has to find its element. A control the page replaced is found again
        // by its locator; one that cannot be read is not counted as done.
        const deadline = state.locatorDeadline ?? startedAt + LOCATOR_WAIT_MS;
        const read = async (backendId: number | null) =>
          (await this.callOnNode(state, backendId, CHECKED_FUNCTION, []).catch(() => null)) ??
          (await this.accessibleCheckedState(state, backendId));
        let shown: unknown = null;
        for (;;) {
          shown = await read(target);
          if (isRecord(shown) && shown.connected === false && action.locator.kind !== "ref") {
            const replacement = await this.resolveLocator(state, action.locator).catch(() => null);
            if (replacement && replacement.backendDOMNodeId !== null) {
              located = replacement.backendDOMNodeId;
              target = await control(replacement.backendDOMNodeId);
              shown = await read(target);
            }
          }
          const readable = isRecord(shown) && shown.connected === true;
          if (isRecord(shown) && readable && shown.checked === action.checked) return;
          if (isRecord(shown) && readable && !clickedAgain && shown.checked === !action.checked) {
            clickedAgain = true;
            await click(located);
            continue;
          }
          if (Date.now() >= deadline) break;
          await delay(readable ? 50 : 100);
        }
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          isRecord(shown) && shown.connected === true
            ? `the control was clicked but does not show ${action.checked ? "checked" : "unchecked"}; look at it before clicking it again`
            : "the control was clicked but its state could not be read afterwards; look at it before clicking it again",
        );
      }
      case "scroll": {
        // A located scroll moves the nearest box that can scroll that way, as a
        // wheel over the element would; a page scroll moves the viewport. When
        // nothing moves, no scroll event fired, so the refusal is definite.
        const effectsBeforeScroll = state.actionEffectCount;
        let moved: unknown;
        if (action.locator) {
          const node = await this.resolveActionLocator(state, action.locator, { input: false });
          moved = await this.callOnNode(
            state,
            node.backendDOMNodeId,
            SCROLL_FUNCTION,
            [{ value: action.deltaX }, { value: action.deltaY }],
            { isolatedFrameId: node.frameId ?? state.frame.id, potentialEffect: true },
          );
        } else {
          moved = await this.evaluateAction(
            state,
            `(${PAGE_SCROLL_FUNCTION})(${json(action.deltaX)}, ${json(action.deltaY)})`,
          );
        }
        if (moved !== true && (action.deltaX !== 0 || action.deltaY !== 0)) {
          state.actionEffectCount = effectsBeforeScroll;
          throw new InteractionDefiniteDriverError(
            "invalid_action",
            action.locator
              ? "nothing at this element can scroll further in that direction"
              : "the page cannot scroll further in that direction; to scroll an inner panel, pass its locator",
          );
        }
        return;
      }
      case "drag": {
        const from = await this.resolveActionLocator(state, action.from, { input: false });
        const fromRoute = state.nodeRoute;
        const to = await this.resolveActionLocator(state, action.to, { input: false });
        if (fromRoute !== state.nodeRoute) {
          throw new InteractionDefiniteDriverError(
            "invalid_action",
            "browser drag between different cross-origin frames is unsupported; use pointer drag coordinates",
          );
        }
        await this.dragNodes(
          state,
          from.backendDOMNodeId,
          to.backendDOMNodeId,
          from.frameId ?? state.frame.id,
          to.frameId ?? state.frame.id,
        );
        return;
      }
      case "pointer":
        await this.dispatchPointerAction(state, action);
        return;
      case "handle_dialog":
        if (!state.dialog) {
          throw new InteractionDefiniteDriverError(
            "invalid_action",
            "browser target has no open JavaScript dialog",
          );
        }
        if (action.promptText !== undefined && state.dialog.type !== "prompt") {
          throw new InteractionDefiniteDriverError(
            "invalid_action",
            "prompt text is valid only for a browser prompt dialog",
          );
        }
        await this.sendActionTarget(state, "Page.handleJavaScriptDialog", {
          accept: action.response === "accept",
          ...(action.promptText !== undefined ? { promptText: action.promptText } : {}),
        });
        state.dialog = null;
        await this.settleUnsettledHitTargetGuards(state);
        return;
      case "upload": {
        if (!this.resolveWorkspaceFiles) {
          throw new InteractionDefiniteDriverError(
            "unsupported",
            "this browser placement cannot resolve workspace files for upload",
          );
        }
        const paths = await this.resolveWorkspaceFiles(operationId, action.workspaceFileIds);
        if (paths.length !== action.workspaceFileIds.length) {
          throw new InteractionDefiniteDriverError(
            "resource_not_found",
            "one or more workspace files are unavailable on the browser placement",
          );
        }
        await this.uploadFiles(state, action.locator, paths);
        return;
      }
      case "clipboard":
        await this.dispatchClipboardAction(state, action);
        return;
      case "permission":
        await this.dispatchPermissionAction(state, action);
        return;
      case "wait":
        await this.waitForCondition(state, action);
        return;
    }
  }
}

/** The locators an action resolves before it sends input. */
function actionLocators(action: BrowserAction): BrowserLocator[] {
  const locators: Array<BrowserLocator | undefined> = [];
  if (action.type === "wait") return [];
  if ("locator" in action) locators.push(action.locator);
  if ("from" in action) locators.push(action.from);
  if ("to" in action) locators.push(action.to);
  return locators.filter((locator): locator is BrowserLocator => locator !== undefined);
}
