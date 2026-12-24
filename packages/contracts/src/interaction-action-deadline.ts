import type {
  BrowserAction,
  BrowserActionBatch,
  BrowserLocator,
} from "./interaction/browser-actions";
import type { ComputerAction, ComputerActionBatch } from "./interaction/computer-actions";

/**
 * Declared bounds of the waits a controller runs inside one action. The
 * controllers use these exact values, and every layer that carries an action
 * request (the API's request to the controller, the connected-machine runner,
 * the runner's reply timer) derives its deadline from them, so a batch that
 * stays within its own declared waits is never cut off by a transport timer.
 */

/** A browser locator waits this long for its element to appear or enable. */
export const BROWSER_LOCATOR_WAIT_MS = 10_000;
/** An explicit browser wait without timeoutMs, the document-ready wait after a
 * navigation or history step, and an upload's file-chooser wait. */
export const BROWSER_DEFAULT_WAIT_MS = 30_000;
/** A navigation waits this long for its server to answer before it stops. */
export const BROWSER_NAVIGATION_COMMIT_TIMEOUT_MS = 20_000;
/** After page input, a navigation the input started is waited for this long
 * to show its new document. */
export const BROWSER_ACTION_NAVIGATION_SETTLE_MS = 10_000;
/** After page input, requests the input started are waited for this long. */
export const BROWSER_ACTION_REQUEST_SETTLE_MS = 1_500;
/** After page input, finite animations are waited for this long. */
export const BROWSER_ANIMATION_SETTLE_MS = 750;
/** A named (non-ref) computer locator waits this long to appear and enable. */
export const COMPUTER_LOCATOR_WAIT_MS = 10_000;

/** How long the API waits for a controller request that has no deadline of
 * its own, such as a page read (an observation, a tab's state, a DOM read).
 * The controller keeps such a read within this time itself. */
export const INTERACTION_REQUEST_TIMEOUT_MS = 60_000;
/** No action request gets less than the transport's default, so a single
 * action keeps exactly the budget it always had. */
export const INTERACTION_ACTION_DEADLINE_FLOOR_MS = INTERACTION_REQUEST_TIMEOUT_MS;
/** Fixed allowance per request for reading the target before the actions and
 * observing it for the receipt, which run once per request whatever its length. */
export const INTERACTION_ACTION_DEADLINE_MARGIN_MS = 30_000;
/** The longest any controller request may run. */
export const INTERACTION_ACTION_DEADLINE_MAX_MS = 20 * 60_000;

/** Fixed allowance per upload action for selecting its files in the page and
 * checking that the page can read them, whatever their size. */
export const BROWSER_UPLOAD_SELECT_MS = 30_000;
/** An upload may still be moving the file's bytes into the page when the
 * browser cannot read local files itself (attached Chrome without file URL
 * access streams them over its extension, measured at about 50 MiB/s). The
 * deadline allows this slower rate, so a slow person's machine still fits. */
export const BROWSER_UPLOAD_TRANSFER_BYTES_PER_SECOND = 8 * 1024 * 1024;

export type BrowserActionDeadlineOptions = {
  /** Total bytes of the workspace files this request's uploads select, when
   * the caller knows them. Without it, a request with uploads may use the
   * whole controller request maximum, since its files may be of any size. */
  uploadBytes?: number | undefined;
};

/** Input dispatch and round trips of one browser action beyond its waits. */
const BROWSER_ACTION_DISPATCH_MS = 2_000;
/** One settle pass after page input: a navigation the input started, the
 * requests it started (plus the response's apply and round trips), and
 * finite animations within their one-second evaluation budget. */
const BROWSER_SETTLE_PASS_MS =
  BROWSER_ACTION_NAVIGATION_SETTLE_MS +
  BROWSER_ACTION_REQUEST_SETTLE_MS +
  250 +
  BROWSER_ANIMATION_SETTLE_MS +
  1_000;
/** The settle after a request's last action (or after a failure): one pass,
 * then one frame for late-starting requests and a second pass for those. */
export const BROWSER_ACTION_SETTLE_MAX_MS = 2 * BROWSER_SETTLE_PASS_MS + 1_000;
/** Input dispatch of one computer action plus its bounded settle. */
const COMPUTER_ACTION_DISPATCH_MS = 8_000;
/** A launched application's first window may take this long to appear. */
const COMPUTER_LAUNCH_WAIT_MS = 30_000;

/** The longest one browser action's own waits can take. */
export function browserActionMaxWaitMs(action: BrowserAction): number {
  const locators = (...values: (BrowserLocator | undefined)[]) =>
    values.filter((value) => value !== undefined).length * BROWSER_LOCATOR_WAIT_MS;
  const waits = (() => {
    switch (action.type) {
      case "navigate":
        return BROWSER_NAVIGATION_COMMIT_TIMEOUT_MS + BROWSER_DEFAULT_WAIT_MS;
      case "history":
        return BROWSER_DEFAULT_WAIT_MS;
      case "wait":
        return (action.timeoutMs ?? BROWSER_DEFAULT_WAIT_MS) + locators(action.locator);
      case "upload":
        return locators(action.locator) + BROWSER_DEFAULT_WAIT_MS + BROWSER_UPLOAD_SELECT_MS;
      case "drag":
        return locators(action.from, action.to);
      case "click":
      case "double_click":
      case "hover":
      case "fill":
      case "select":
      case "check":
      case "type":
      case "press":
      case "scroll":
      case "clipboard":
        return locators(action.locator);
      case "activate":
      case "viewport":
      case "viewport_reset":
      case "pointer":
      case "handle_dialog":
      case "permission":
        return 0;
    }
  })();
  return waits + BROWSER_ACTION_DISPATCH_MS;
}

/** The longest one computer action's own waits can take. */
export function computerActionMaxWaitMs(action: ComputerAction): number {
  switch (action.type) {
    case "semantic":
      return (
        (action.locator.kind === "ref" ? 0 : COMPUTER_LOCATOR_WAIT_MS) + COMPUTER_ACTION_DISPATCH_MS
      );
    case "launch":
      return COMPUTER_LAUNCH_WAIT_MS + COMPUTER_ACTION_DISPATCH_MS;
    case "keyboard":
    case "pointer":
    case "clipboard":
    case "focus":
      return COMPUTER_ACTION_DISPATCH_MS;
  }
}

function boundedDeadline(waitsMs: number): number {
  return Math.min(
    INTERACTION_ACTION_DEADLINE_MAX_MS,
    Math.max(INTERACTION_ACTION_DEADLINE_FLOOR_MS, waitsMs + INTERACTION_ACTION_DEADLINE_MARGIN_MS),
  );
}

/** The time a request's uploads may spend moving their bytes into the page:
 * none without uploads, the bytes at the slow transfer rate when the caller
 * knows them, and otherwise the whole controller request maximum. */
export function browserUploadTransferMs(
  actions: readonly BrowserAction[],
  uploadBytes: number | undefined,
): number {
  if (!actions.some((action) => action.type === "upload")) return 0;
  if (uploadBytes === undefined || !Number.isFinite(uploadBytes) || uploadBytes < 0)
    return INTERACTION_ACTION_DEADLINE_MAX_MS;
  return Math.ceil((uploadBytes / BROWSER_UPLOAD_TRANSFER_BYTES_PER_SECOND) * 1_000);
}

/**
 * The request deadline for one browser action or batch: the sum of each
 * action's declared maximum wait, the time its uploads may spend moving bytes
 * (browserUploadTransferMs), the settle after the last action, and a fixed
 * margin, never below the historical single-request default and never above
 * the controller maximum.
 */
export function browserActionDeadlineMs(
  action: BrowserAction | BrowserActionBatch,
  options: BrowserActionDeadlineOptions = {},
): number {
  const actions = action.type === "batch" ? action.actions : [action];
  return boundedDeadline(
    actions.reduce((sum, item) => sum + browserActionMaxWaitMs(item), 0) +
      browserUploadTransferMs(actions, options.uploadBytes) +
      BROWSER_ACTION_SETTLE_MAX_MS,
  );
}

/** The request deadline for one computer action or batch; see browserActionDeadlineMs. */
export function computerActionDeadlineMs(action: ComputerAction | ComputerActionBatch): number {
  const actions: readonly ComputerAction[] = action.type === "batch" ? action.actions : [action];
  return boundedDeadline(actions.reduce((sum, item) => sum + computerActionMaxWaitMs(item), 0));
}
