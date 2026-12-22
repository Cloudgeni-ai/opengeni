import { InteractionControllerError } from "@opengeni/interaction";
import { CdpTransportError } from "../cdp";
import type { AttachedTab, BridgeDebuggerEvent, EventListener } from "./bridge";
import { MAX_TAB_URL_LENGTH } from "./restricted-pages";
import { requireRecord } from "./values";

/** The profile's extension reconnected under a new connection generation, so
 * this session's tab attachments and event stream belong to a connection that
 * no longer exists. Retrying cannot help; a new session binds the new one. */
export function profileReconnectedError(): InteractionControllerError {
  return new InteractionControllerError(
    "resource_unavailable",
    "The browser profile reconnected to Opengeni, so this browser session can no longer control it; open a new browser session",
    false,
  );
}

export function parseDebuggerEvent(value: unknown): BridgeDebuggerEvent {
  const record = requireRecord(value, "debugger event");
  return {
    sequence: boundedInteger(record.sequence, 1, Number.MAX_SAFE_INTEGER, "event sequence"),
    tabId: requireTargetId(record.tabId),
    sessionId:
      record.sessionId === null
        ? null
        : boundedString(record.sessionId, 1, 512, "debugger session id"),
    method: boundedString(record.method, 3, 256, "debugger event method"),
    params: requireRecord(record.params, "debugger event parameters"),
  };
}

export function requireTabs(value: unknown): AttachedTab[] {
  if (!Array.isArray(value) || value.length > 100_000) {
    throw new CdpTransportError("attached Chrome returned an invalid tab list");
  }
  return value.map(requireTab);
}

export function requireTab(value: unknown): AttachedTab {
  const tab = requireRecord(value, "attached Chrome tab");
  return {
    id: requireTargetId(tab.id),
    title: boundedString(tab.title, 0, 8_192, "tab title"),
    url: tabUrl(tab.url),
    active: requireBoolean(tab.active, "tab active state"),
    controllable: requireBoolean(tab.controllable, "tab controllability"),
    windowId: Number.isSafeInteger(tab.windowId) ? (tab.windowId as number) : null,
    discarded: tab.discarded === true,
  };
}

/** A tab's address as Chrome reports it, or null when it reports none yet.
 * One tab's unusual address never fails a listing or a session's start:
 * Chrome reports a tab it has just created, or one still loading, with an
 * empty address, and a page's own address (a large data: URL) can be far
 * longer than anything we need to read of it. */
function tabUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return value.length > MAX_TAB_URL_LENGTH ? value.slice(0, MAX_TAB_URL_LENGTH) : value;
}

export function nestedSessionId(sessionId: string): string | undefined {
  return sessionId.startsWith("attached:") ? undefined : sessionId;
}

// Only audited read/setup commands may survive without an uncertain-effect
// fence. Unknown methods are conservative: a late queued command must never
// run underneath a replacement attachment to the same tab.
const READ_ONLY_TAB_METHODS = new Set([
  "Accessibility.disable",
  "Accessibility.enable",
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "DOM.enable",
  "DOM.describeNode",
  "DOM.getBoxModel",
  "DOM.getDocument",
  "DOM.querySelectorAll",
  "DOM.resolveNode",
  "Emulation.clearDeviceMetricsOverride",
  "DOMSnapshot.captureSnapshot",
  "Emulation.setFocusEmulationEnabled",
  "Inspector.enable",
  "Log.enable",
  "Network.enable",
  "Page.captureScreenshot",
  "Page.createIsolatedWorld",
  "Page.enable",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.getNavigationHistory",
  "Runtime.enable",
  "Runtime.getProperties",
  "Runtime.releaseObject",
  "Runtime.releaseObjectGroup",
]);

export function mayChangePageContent(method: string): boolean {
  return !READ_ONLY_TAB_METHODS.has(method);
}

export type FoundDownload = { id: number; filePath: string; sizeBytes: number };

export function parseFoundDownloads(value: unknown): FoundDownload[] {
  if (!Array.isArray(value))
    throw new CdpTransportError("attached Chrome listed downloads invalidly");
  return value.map((entry) => {
    const record = requireRecord(entry, "found download");
    const { id, filePath, sizeBytes } = record;
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      typeof filePath !== "string" ||
      filePath.length === 0 ||
      filePath.length > 32_768 ||
      typeof sizeBytes !== "number" ||
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < 0
    ) {
      throw new CdpTransportError("attached Chrome listed a download invalidly");
    }
    return { id, filePath, sizeBytes };
  });
}

export function eventKey(method: string, sessionId: string | null): string {
  return `${sessionId ?? ""}\0${method}`;
}

export function listenerCount(listeners: Map<string, Set<EventListener>>): number {
  let count = 0;
  for (const values of listeners.values()) count += values.size;
  return count;
}

export function requireTargetId(value: unknown): string {
  const id = boundedString(value, 1, 32, "browser target id");
  if (!/^[1-9][0-9]*$/u.test(id)) throw new CdpTransportError("browser target id is invalid");
  return id;
}

export function boundedUrl(value: unknown): string {
  const url = boundedString(value, 1, 16_384, "browser URL");
  try {
    return new URL(url).href;
  } catch {
    throw new CdpTransportError("browser URL must be absolute");
  }
}

export function boundedString(
  value: unknown,
  minimum: number,
  maximum: number,
  label: string,
): string {
  if (typeof value !== "string" || value.length < minimum || value.length > maximum) {
    throw new CdpTransportError(`${label} is invalid`);
  }
  return value;
}

export function boundedInteger(
  value: unknown,
  minimum: number,
  maximum: number,
  label: string,
): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new CdpTransportError(`${label} is invalid`);
  }
  return value as number;
}

export function boundedTimeout(value: number): number {
  return boundedInteger(value, 1, 10 * 60_000, "CDP timeout");
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new CdpTransportError(`${label} is invalid`);
  return value;
}
