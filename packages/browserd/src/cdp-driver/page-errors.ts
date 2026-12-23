import {
  type BrowserActionCommand as BrowserActionCommandValue,
  redactInteractionDriverMessage,
} from "@opengeni/contracts";
import {
  InteractionControllerError,
  InteractionDefiniteDriverError,
  InteractionOutcomeUnknownDriverError,
} from "@opengeni/interaction";
import { type CdpCommandTimeoutError, CdpSessionDetachedError, CdpTransportError } from "../cdp";
import { reportUnexpectedDispatchError } from "../controller-diagnostics";

export class DialogOpenedSignal extends Error {}

/** A frame skipped because another capture of its tab, still within that
 * capture's own deadline, had not been answered. Frames are latest-only, so
 * the stream waits for its next round instead of counting a failure. */
export class CaptureBusyError extends Error {
  constructor() {
    super("browser frame skipped behind another capture of the tab");
  }
}

/** Whether an error is about the browser's transport rather than the page:
 * the browser or the connection to it or to the tab is gone, or a command
 * deadline passed (which the unresponsive-tab path reports). */
export function browserTransportFailure(error: unknown): boolean {
  return error instanceof CdpTransportError || error instanceof CdpSessionDetachedError;
}

/**
 * The failure of one action of a dispatch. An error no step classified (a
 * protocol error the page caused, say) on a live browser becomes a definite
 * driver_failed, which the batch then reports as failed or, once input was
 * sent, as an unknown outcome. Typed errors, dialogs and transport failures
 * pass through unchanged.
 */
export function classifyActionFailure(error: unknown, command: BrowserActionCommandValue): unknown {
  if (
    error instanceof InteractionControllerError ||
    error instanceof InteractionDefiniteDriverError ||
    error instanceof InteractionOutcomeUnknownDriverError ||
    error instanceof DialogOpenedSignal ||
    browserTransportFailure(error)
  )
    return error;
  reportUnexpectedDispatchError("browser", error, command);
  return new InteractionDefiniteDriverError(
    "driver_failed",
    `the browser could not perform this action (${
      error instanceof Error ? redactInteractionDriverMessage(error.message) : "unknown error"
    })`,
  );
}

/** The definite refusal for an element Chromium would not scroll into view,
 * by its reply: one removed from the page is stale, and one the page does not
 * render (hidden, or drawn by the browser rather than the page) has no box to
 * scroll to or point at. Null for any other reply. */
export function scrollRefusal(message: string): InteractionDefiniteDriverError | null {
  if (/no node with given id|node is detached/iu.test(message)) return elementGone();
  if (/does not have a layout object/iu.test(message)) return elementUnrendered();
  return null;
}

export function elementGone(): InteractionDefiniteDriverError {
  return new InteractionDefiniteDriverError(
    "locator_not_found",
    "browser element is no longer present",
  );
}

export function elementUnrendered(): InteractionDefiniteDriverError {
  return new InteractionDefiniteDriverError(
    "invalid_action",
    "browser element has no box on the page to act on; it is hidden or not rendered",
  );
}

/** Retrying can't help a tab whose page process died; say what will. */
export function tabCrashedError(): InteractionDefiniteDriverError {
  return new InteractionDefiniteDriverError(
    "tab_crashed",
    "This browser tab crashed and no longer responds. Open a new tab (and close this one), then continue there.",
    false,
  );
}

/** What a tab in front whose page does not answer says, in a browser where a
 * dialog only the person sees may be what holds it. */
export const PAGE_NOT_ANSWERING_MESSAGE =
  'This tab\'s page is not answering: it is busy, or a dialog (alert, confirm or prompt) only the person can see is open. Ask them to answer it, or cancel it with browser_act action {type:"handle_dialog",response:"dismiss"}.';

/** The answer to cancelling such a dialog in a tab that is not in front,
 * where the browser closes such dialogs itself, and nothing was switched. */
export const PAGE_STILL_BUSY_MESSAGE =
  "No dialog was found: the page still does not answer, so it is busy. Nothing else changed. Try again later, or ask the person to reload the tab.";

/** The answer to cancelling such a dialog when the page did not answer right
 * after its tab was hidden for a moment, which closes any such dialog. */
export const PAGE_NOT_ANSWERING_HIDDEN_MESSAGE =
  "No dialog was confirmed cancelled: the page did not answer right after its tab was hidden for a moment, so it is most likely busy. Observe the tab before repeating a step.";

/** The answer to cancelling such a dialog where its tab cannot be hidden. */
export const DIALOG_NOT_CANCELLABLE_MESSAGE =
  "This tab's page is still not answering. If a dialog holds it, it cannot be cancelled from here: ask the person to answer it in their browser.";

const TAB_NOT_RESPONDING_MESSAGE =
  "This browser tab is not responding: its page did not answer in time. Close it and open the page in a new tab, or reload it from the browser window. The browser and other tabs remain usable.";

export function tabNotRespondingError(cause: CdpCommandTimeoutError): InteractionControllerError {
  const failure = new InteractionControllerError("tab_not_responding", TAB_NOT_RESPONDING_MESSAGE);
  failure.cause = cause;
  return failure;
}

export function frameStreamDiagnostic(
  event: string,
  fields: Readonly<Record<string, unknown>>,
): void {
  console.info(JSON.stringify({ event, ...fields, at: new Date().toISOString() }));
}
