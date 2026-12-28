import {
  InteractionControllerError,
  InteractionDefiniteDriverError,
  InteractionOutcomeUnknownDriverError,
} from "@opengeni/interaction";
import { AttachedBrowserBridgeError } from "../attached-bridge";
import {
  CdpCommandTimeoutError,
  CdpProtocolError,
  CdpSessionDetachedError,
  CdpTransportError,
} from "../cdp";
import { profileReconnectedError } from "./events";

export function mapBridgeError(method: string, error: unknown, sessionId?: string): Error {
  if (error instanceof InteractionControllerError) return error;
  if (error instanceof InteractionDefiniteDriverError) return error;
  if (error instanceof InteractionOutcomeUnknownDriverError) return error;
  if (
    error instanceof CdpProtocolError ||
    error instanceof CdpTransportError ||
    error instanceof CdpSessionDetachedError
  )
    return error;
  if (error instanceof AttachedBrowserBridgeError) {
    if (error.code === "timeout" && sessionId) return new CdpCommandTimeoutError(method, sessionId);
    if (error.code === "fenced") return profileReconnectedError();
    if (error.code === "debugger_unavailable")
      return new InteractionControllerError(
        "resource_unavailable",
        "Browser tab debugging unavailable; observe the tab again",
        true,
      );
    if (error.code === "invalid_request")
      return new CdpProtocolError(method, -32_601, error.message);
    if (error.code !== "driver_rejected") return new CdpTransportError(error.message);
    const refusal = chromeProtocolRefusal(error);
    return refusal
      ? new CdpProtocolError(method, refusal.code, refusal.message)
      : new CdpProtocolError(method, -32_000, error.message);
  }
  return new CdpTransportError(error instanceof Error ? error.message : "attached Chrome failed");
}

/** Why closing a tab failed. Chrome names a tab that is already gone; a
 * connection that ended before the extension answered leaves the close
 * unknown, since the extension may have closed the tab first. */
export function closeTabFailure(error: unknown): unknown {
  if (!(error instanceof AttachedBrowserBridgeError)) return error;
  if (error.code === "driver_rejected" && /^No tab with id\b/u.test(error.message.trim()))
    return new InteractionDefiniteDriverError("target_not_found", "browser target does not exist");
  if (
    error.code === "resource_unavailable" ||
    error.code === "transport_failed" ||
    error.code === "bridge_failed" ||
    error.code === "timeout"
  )
    return new InteractionOutcomeUnknownDriverError(
      "outcome_unknown",
      "The browser profile's connection ended while closing this tab, so whether it closed is unknown; list the tabs again once the profile is connected",
      false,
    );
  return error;
}

// Chrome's refusal to debug a tab while it holds another extension's page,
// as older extensions relay it unchanged.
const OTHER_EXTENSION_FRAME_REFUSAL = "chrome-extension://";

const ATTACH_REFUSAL_REASON_MAX_BYTES = 300;

/** Why Chrome or the extension would not let this session debug a tab. A
 * refusal is the reply to this attach, so nothing is left in flight, and it
 * stays the same until the page or the browser changes: report it as a
 * definite failure that says what to do, never as a read to retry. */
export function attachRefusal(error: unknown): unknown {
  if (!(error instanceof AttachedBrowserBridgeError) || error.code !== "driver_rejected")
    return error;
  const reason = error.message.trim();
  // chrome.debugger reports a gone tab as "No tab with given id 7." and
  // chrome.tabs as "No tab with id: 7.".
  if (/^No (?:tab|target) with (?:given )?id\b/u.test(reason))
    return new InteractionDefiniteDriverError("target_not_found", "browser target does not exist");
  // Another debugger (DevTools, or a second attach racing this one) can let
  // go of the tab, so this one is worth retrying, unlike other refusals.
  if (/^Another debugger is already attached\b/u.test(reason))
    return new InteractionControllerError(
      "operation_conflict",
      "Another debugger is attached to this tab, so the Opengeni Browser extension cannot " +
        "control it right now. Try again in a moment; if it keeps happening, close DevTools " +
        "for this tab or use another tab",
      true,
    );
  // The extension's own explanation (for example, a password manager that
  // keeps adding its frame) already says what to do.
  if (error.extensionCode === "tab_unavailable" && reason.length > 0)
    return new InteractionControllerError(
      "resource_unavailable",
      boundedReason(reason, 1_024),
      false,
    );
  if (reason.includes(OTHER_EXTENSION_FRAME_REFUSAL)) return otherExtensionFrameError();
  return new InteractionControllerError(
    "resource_unavailable",
    `Chrome would not let the Opengeni Browser extension control this tab (${boundedReason(
      reason || "no reason given",
      ATTACH_REFUSAL_REASON_MAX_BYTES,
    )}); retrying will not help until that changes. Use another tab or a managed browser`,
    false,
  );
}

function otherExtensionFrameError(): InteractionControllerError {
  return new InteractionControllerError(
    "resource_unavailable",
    "Another browser extension has added its own frame to this page (password managers do " +
      "this for their inline menu), and Chrome does not let the Opengeni Browser extension " +
      "control a tab while it has one. Update the Opengeni Browser extension, turn off that " +
      "extension's inline menu for this site, or use a managed browser",
    false,
  );
}

/** Chrome can keep a tab attached while it holds another extension's page as
 * a frame (it attached while the frame was still loading), but then refuses
 * every command with the same words as a refused attach, without running it.
 * The extension removes such frames and sends the command again; when it
 * could not (or is older), the tab stays refused until the page changes.
 * Null for any other failure. */
export function commandFrameRefusal(error: unknown): InteractionControllerError | null {
  if (!(error instanceof AttachedBrowserBridgeError) || error.code !== "driver_rejected")
    return null;
  const reason = error.message.trim();
  if (error.extensionCode === "tab_unavailable" && reason.length > 0)
    return new InteractionControllerError(
      "resource_unavailable",
      boundedReason(reason, 1_024),
      false,
    );
  return chromeFrameRefusal(error) ? otherExtensionFrameError() : null;
}

/** Chrome's own refusal of a command because of another extension's frame,
 * as relayed by an extension that did not (or could not) remove it. */
export function chromeFrameRefusal(error: unknown): boolean {
  return (
    error instanceof AttachedBrowserBridgeError &&
    error.code === "driver_rejected" &&
    error.extensionCode !== "tab_unavailable" &&
    error.message.trim().startsWith(`Cannot access a ${OTHER_EXTENSION_FRAME_REFUSAL}`)
  );
}

/** At most `maxBytes` UTF-8 bytes of `text`, cut on a code point, with an
 * ellipsis when cut. */
function boundedReason(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let kept = "";
  let bytes = 0;
  const limit = maxBytes - Buffer.byteLength("…");
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > limit) break;
    kept += character;
    bytes += size;
  }
  return `${kept}…`;
}

/** chrome.debugger rejects the commands it was still handling when Chrome
 * ended the tab's attachment with exactly this message. */
export function chromeDetachedDuringCommand(error: unknown): boolean {
  return (
    error instanceof AttachedBrowserBridgeError &&
    error.code === "driver_rejected" &&
    error.message.trim() === "Detached while handling command."
  );
}

/** chrome.debugger refuses a command for a tab it is not attached to with
 * "Debugger is not attached to the tab with id: 7.", without sending it. */
export function chromeNotAttached(error: unknown): boolean {
  return (
    error instanceof AttachedBrowserBridgeError &&
    error.code === "driver_rejected" &&
    /^Debugger is not attached to the \w+ with id\b/u.test(error.message.trim())
  );
}

/** A command Chrome refused because the attachment it was sent on had already
 * ended; carried from the bridge call to where the session is ended. */
export class EndedAttachmentRefusal extends Error {}

/** chrome.debugger rejects a command the browser refused with the protocol's
 * own error object serialized as the message, for example
 * {"code":-32000,"message":"Not allowed"}. Unwrap it so attached Chrome
 * reports the same protocol errors as a direct CDP connection. */
export function chromeProtocolRefusal(error: unknown): { code: number; message: string } | null {
  if (!(error instanceof AttachedBrowserBridgeError) || error.code !== "driver_rejected")
    return null;
  const text = error.message.trim();
  if (!text.startsWith("{")) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Number.isSafeInteger(record.code) || typeof record.message !== "string") return null;
  return { code: record.code as number, message: record.message };
}
