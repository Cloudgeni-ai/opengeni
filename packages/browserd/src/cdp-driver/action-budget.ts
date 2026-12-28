import { type BrowserDialog, INTERACTION_REQUEST_TIMEOUT_MS } from "@opengeni/contracts";
import { InteractionControllerError } from "@opengeni/interaction";
import { AsyncLocalStorage } from "node:async_hooks";
import { CdpCommandTimeoutError, DEFAULT_COMMAND_TIMEOUT_MS } from "../cdp";
import type { BrowserCdpConnection } from "./types";

/** Page reads cannot complete while a JavaScript dialog is open: the page's
 * renderer is blocked until the dialog is answered. */
export class DialogBlockedError extends InteractionControllerError {
  constructor(readonly dialog: BrowserDialog | null) {
    super("invalid_action", `${dialogSummary(dialog)} ${DIALOG_GUIDANCE}`, false);
    this.name = "DialogBlockedError";
  }
}

/** Page work a dialog cut short. Once abandoned, nothing it still runs may
 * reach the browser: the caller was already told it did not happen. */
export type DialogWorkScope = { abandoned: boolean };

export const dialogWork = new AsyncLocalStorage<DialogWorkScope>();

export function dialogScopedConnection(
  connection: BrowserCdpConnection,
  scope: DialogWorkScope,
): BrowserCdpConnection {
  return new Proxy(connection, {
    get(target, property) {
      if (property === "send") {
        return async (...args: Parameters<BrowserCdpConnection["send"]>) => {
          if (scope.abandoned) throw new DialogBlockedError(null);
          return await target.send(...args);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * The caller of an action stops waiting at the deadline derived from the
 * action's declared waits (browserActionDeadlineMs). Each of those waits is
 * bounded, but nearly every page read an action makes (finding its element,
 * scrolling it into view, checking what is under the pointer) waits for the
 * page's main thread. On a page that keeps it busy (a large single-page app
 * rendering, a page under heavy script load) a single click's few dozen reads
 * each wait seconds and together run far past that deadline, so the caller
 * gives up without knowing whether the click happened. The action therefore
 * keeps to the same deadline itself, leaving this much for its reply to reach
 * the caller, and says exactly what happened when the page was too slow.
 */
export const ACTION_REPLY_MARGIN_MS = 10_000;

/**
 * A page read the API asks for (an observation, a tab's state, a DOM read)
 * has no declared waits, and the API stops waiting for it after
 * INTERACTION_REQUEST_TIMEOUT_MS. Like an action, such a read makes many page
 * commands that each wait for the page's main thread. On a page that keeps it
 * busy for seconds at a time (heavy rendering, software-rendered WebGL), each
 * command answers just within its own timeout, and together they run past the
 * API's, which then reports a lost transport instead of the slow tab. So a
 * read keeps to that time too, with the action's reply margin, and runs out
 * as its page command timing out: the tab did not answer in time.
 */
const READ_BUDGET_MS = INTERACTION_REQUEST_TIMEOUT_MS - ACTION_REPLY_MARGIN_MS;

export type ActionBudget = {
  readonly deadlineAt: number;
  readonly seconds: number;
  /** False once the action returned: work it started that outlives it (a
   * timer, a listener) is no longer bound by its deadline. */
  active: boolean;
  /** A page read's budget (READ_BUDGET_MS): it ends as a page command
   * timeout, which a read reports as a tab that did not answer. */
  readonly read?: true;
};

export const actionBudget = new AsyncLocalStorage<ActionBudget>();

/** An action's page reads used up its time; see ACTION_REPLY_MARGIN_MS.
 * `sent` is false when the command was refused before it reached the page. */
export class ActionBudgetSpentError extends InteractionControllerError {
  constructor(
    readonly seconds: number,
    readonly sent = true,
  ) {
    super("tab_not_responding", `the page did not answer within the action's ${seconds} seconds`);
    this.name = "ActionBudgetSpentError";
  }
}

export function actionBudgetSpent(): boolean {
  const budget = actionBudget.getStore();
  return budget !== undefined && budget.active && Date.now() >= budget.deadlineAt;
}

/** Run a page read within READ_BUDGET_MS, unless it is part of an action,
 * which keeps the action's own budget. */
export async function withinReadBudget<T>(read: () => Promise<T>): Promise<T> {
  if (actionBudget.getStore()?.active) return await read();
  const budget: ActionBudget = {
    deadlineAt: Date.now() + READ_BUDGET_MS,
    seconds: Math.round(READ_BUDGET_MS / 1_000),
    active: true,
    read: true,
  };
  try {
    return await actionBudget.run(budget, read);
  } finally {
    budget.active = false;
  }
}

/** A connection whose page commands end at the action's deadline. Commands to
 * the browser itself do not wait on a page, and input keeps its own bound: a
 * pressed button must always get its release. */
export function budgetedConnection(
  connection: BrowserCdpConnection,
  budget: ActionBudget,
): BrowserCdpConnection {
  return new Proxy(connection, {
    get(target, property) {
      if (property === "send") {
        return async <T = Record<string, unknown>>(
          ...[method, params, options]: Parameters<BrowserCdpConnection["send"]>
        ): Promise<T> => {
          if (!budget.active || options?.sessionId === undefined || method.startsWith("Input."))
            return await target.send<T>(method, params, options);
          const remaining = budget.deadlineAt - Date.now();
          if (remaining <= 0)
            throw budget.read
              ? new CdpCommandTimeoutError(method, options.sessionId)
              : new ActionBudgetSpentError(budget.seconds, false);
          try {
            return await target.send<T>(method, params, {
              ...options,
              timeoutMs: Math.min(options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS, remaining),
            });
          } catch (error) {
            if (
              !budget.read &&
              error instanceof CdpCommandTimeoutError &&
              Date.now() >= budget.deadlineAt
            )
              throw new ActionBudgetSpentError(budget.seconds);
            throw error;
          }
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** How long work that noticed a dialog itself gets to report it. */
export const DIALOG_WORK_SETTLE_MS = 250;

export const DIALOG_GUIDANCE =
  'Accept or dismiss it with browser_act action {type:"handle_dialog"} before anything else in this tab.';

/** Dialog text is page content, shown as the page wrote it, shortened. */
export function dialogSummary(dialog: BrowserDialog | null): string {
  if (!dialog) return "A JavaScript dialog is open in this tab.";
  const message = dialog.message.replace(/\s+/gu, " ").trim();
  const shown = message.length > 300 ? `${message.slice(0, 300)}…` : message;
  return `A JavaScript ${dialog.type} dialog is open in this tab${shown ? `: "${shown}"` : ""}.`;
}
