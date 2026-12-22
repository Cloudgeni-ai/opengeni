import type { BrowserTarget as BrowserTargetValue } from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import { InteractionOutcomeUnknownDriverError } from "@opengeni/interaction";
import { createHash } from "node:crypto";
import { CdpCommandTimeoutError, CdpTransportError } from "../cdp";
import type { CdpAccessibilityEntry } from "../cdp-accessibility";
import type { TargetInfo } from "./types";

export function normalizeTargetInfo(value: unknown): TargetInfo {
  if (!isRecord(value) || typeof value.targetId !== "string" || typeof value.type !== "string") {
    throw new Error("CDP returned an invalid target");
  }
  return {
    browserContextId: typeof value.browserContextId === "string" ? value.browserContextId : null,
    targetId: value.targetId,
    type: value.type,
    title: typeof value.title === "string" ? value.title : "",
    url: typeof value.url === "string" ? value.url : "about:blank",
    attached: value.attached === true,
    openerId: typeof value.openerId === "string" ? value.openerId : null,
  };
}

/** A tab with no page: the blank document a new tab starts on (attached
 * Chrome creates it as an empty data URL) or the browser's new-tab page. */
export function isBlankTabUrl(url: string): boolean {
  return (
    url === "" ||
    url === "about:blank" ||
    url === "data:text/html," ||
    url === "chrome://newtab/" ||
    url === "chrome://new-tab-page/"
  );
}

/** Why the tab list after a completed close could not be read. A lost
 * connection leaves the result unknown, not failed: the tab closed, but which
 * tabs remain is unread. Other failures keep their own classification. */
export function closedTargetListFailure(error: unknown): unknown {
  if (!(error instanceof CdpTransportError || error instanceof CdpCommandTimeoutError)) {
    return error;
  }
  return new InteractionOutcomeUnknownDriverError(
    "outcome_unknown",
    "The tab closed, but the browser's connection ended before its remaining tabs could be listed; list the tabs again once the browser is connected",
    false,
  );
}

/** A paste with nothing on this BrowserSession's clipboard, and what pastes
 * instead. */
export const EMPTY_CLIPBOARD_PASTE =
  "browser clipboard is empty, so nothing was pasted. It holds only text from clipboard write and copy actions, not what a page's own Copy button copied: copy that text with a clipboard copy action and a locator on it, or paste with text";

/** Why a clipboard copy found nothing to copy, and what copies instead. */
export function clipboardCopyFailure(reason: string, fromElement: boolean): string {
  switch (reason) {
    case "no_value":
      return 'browser clipboard copy found no value on this element; copy its text with content "text", or read it with browser_read mode=dom';
    case "no_selection":
      return fromElement
        ? "browser clipboard copy found nothing selected in this element; omit content to copy all of its text or value"
        : "browser clipboard copy found nothing selected on the page; select text first, or pass a locator to copy an element's text or value";
    case "detached":
      return "browser clipboard copy lost its element, which is no longer on the page; observe the page and copy again";
    case "too_large":
      return "browser clipboard copy is larger than the 1 MiB clipboard limit; read the text in parts with browser_read mode=dom and offset";
    default:
      return "browser clipboard copy found no focused element to copy from; pass a locator to copy an element's text or value";
  }
}

export function absoluteTargetUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 16_384) return null;
  try {
    return new URL(value).href.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/** Whether two URLs name the same page, ignoring query and fragment. */
export function sameOriginAndPath(left: string, right: string): boolean {
  try {
    const a = new URL(left);
    const b = new URL(right);
    return a.origin === b.origin && a.pathname === b.pathname;
  } catch {
    return left === right;
  }
}

export function visibleTargets(infos: readonly TargetInfo[]): TargetInfo[] {
  const targets = infos.filter(isVisibleTarget);
  const hasOrdinaryPage = targets.some(
    (target) => target.type === "page" && target.url !== "chrome://newtab/",
  );
  return hasOrdinaryPage ? targets.filter((target) => target.url !== "chrome://newtab/") : targets;
}

export function visiblePageTargets(infos: readonly TargetInfo[]): TargetInfo[] {
  return visibleTargets(infos).filter((target) => target.type === "page");
}

export function isVisibleTarget(info: TargetInfo): boolean {
  return info.type === "page";
}

export function targetKind(info: TargetInfo): BrowserTargetValue["kind"] {
  if (info.openerId) return "popup";
  if (info.type === "background_page") return "background_page";
  if (info.type.includes("worker")) return "worker";
  return "page";
}

export function documentGeneration(
  controllerGeneration: string,
  physicalGeneration: string,
  targetId: string,
  loaderId: string,
): string {
  return generation("document", controllerGeneration, physicalGeneration, targetId, loaderId);
}

export function frameGeneration(
  controllerGeneration: string,
  physicalGeneration: string,
  targetId: string,
  frameId: string,
): string {
  return generation("frame", controllerGeneration, physicalGeneration, targetId, frameId);
}

export function generation(prefix: string, ...parts: string[]): string {
  const digest = createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
  return `${prefix}-${digest}`;
}

export function uniqueEntries(entries: CdpAccessibilityEntry[]): CdpAccessibilityEntry | null {
  const byBackend = new Map<number, CdpAccessibilityEntry>();
  for (const entry of entries) {
    if (entry.backendDOMNodeId !== null) byBackend.set(entry.backendDOMNodeId, entry);
  }
  if (byBackend.size === 1) return [...byBackend.values()][0]!;
  // Content revealed from behind aria-hidden can repeat what the page also
  // exposes (a carousel's copied slides): the exposed element is the one meant.
  const exposed = [...byBackend.values()].filter((entry) => entry.revealed !== true);
  return exposed.length === 1 && exposed.length < byBackend.size ? exposed[0]! : null;
}
