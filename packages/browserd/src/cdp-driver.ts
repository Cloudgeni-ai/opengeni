import { AsyncLocalStorage } from "node:async_hooks";
import {
  navigateBrowserMetadataDocument,
  navigateToInterceptedMetadataDocument,
} from "./browser-metadata";
import { createHash, randomUUID } from "node:crypto";
import { open as openFile, stat } from "node:fs/promises";
import { basename, extname, resolve as resolvePath } from "node:path";
import {
  BROWSER_ACTION_NAVIGATION_SETTLE_MS,
  BROWSER_ACTION_REQUEST_SETTLE_MS,
  BROWSER_ANIMATION_SETTLE_MS,
  BROWSER_DEFAULT_WAIT_MS,
  BROWSER_LOCATOR_WAIT_MS,
  BROWSER_NAVIGATION_COMMIT_TIMEOUT_MS,
  browserActionDeadlineMs,
  BrowserActionCommand,
  BrowserClipboard,
  BrowserDiagnosticBatch,
  BrowserDiagnosticEntry,
  BrowserDialog,
  InteractionSecretValueError,
  materializeBrowserActionSecrets,
  BrowserDomReadResponse,
  BrowserTargetState,
  BrowserExternalAuthCommand,
  BrowserExternalAuthResult,
  BrowserObservation,
  BrowserTarget,
  INTERACTION_MAX_DIAGNOSTIC_ENTRIES,
  INTERACTION_MAX_CLIPBOARD_BYTES,
  INTERACTION_PROTOCOL_VERSION,
  type BrowserAction,
  type BrowserActionCommand as BrowserActionCommandValue,
  type BrowserClipboard as BrowserClipboardValue,
  type BrowserDiagnosticBatch as BrowserDiagnosticBatchValue,
  type BrowserDiagnosticKind,
  type BrowserExternalAuthCommand as BrowserExternalAuthCommandValue,
  type BrowserExternalAuthResult as BrowserExternalAuthResultValue,
  type BrowserLocator,
  type BrowserDomReadRequest as BrowserDomReadRequestValue,
  type BrowserDomReadResponse as BrowserDomReadResponseValue,
  type BrowserTargetState as BrowserTargetStateValue,
  type BrowserObservation as BrowserObservationValue,
  type BrowserTarget as BrowserTargetValue,
  type BrowserActionNote as BrowserActionNoteValue,
  type BrowserActionResolvedTarget as BrowserActionResolvedTargetValue,
  type InteractionSemanticNodeValue,
  type InteractionDestinationFailureReason,
  INTERACTION_MAX_RESOLVED_TARGET_TEXT,
  INTERACTION_REQUEST_TIMEOUT_MS,
  redactInteractionDriverMessage,
} from "@opengeni/contracts";
import {
  InteractionControllerError,
  InteractionDefiniteDriverError,
  InteractionOutcomeUnknownDriverError,
  type BrowserInteractionDriver,
  type InteractionDispatchTrace,
} from "@opengeni/interaction";
import {
  NETWORK_BODY_STALL_MS,
  NETWORK_LONG_POLL_MS,
  requestIgnoredForIdle,
  requestLoad,
  type TrackedRequest,
} from "./network-idle";
import {
  accessibilityContainer,
  CdpAccessibilityTreeTooLargeError,
  nameRelatedBackendNodeIds,
  namespaceCdpAccessibilityFrame,
  normalizeCdpAccessibilityTree,
  withPageAccessibilityFacts,
  type CdpAccessibilityEntry,
  type CdpAccessibilitySnapshot,
  type CdpAxNode,
  type PageAccessibilityFacts,
} from "./cdp-accessibility";
import {
  CdpCommandTimeoutError,
  CdpConnection,
  CdpProtocolError,
  CdpResponseRefusedError,
  CdpSessionDetachedError,
  CdpTransportError,
  DEFAULT_COMMAND_TIMEOUT_MS,
  type CdpDroppedMessage,
  type CdpEvent,
} from "./cdp";
import {
  BROWSER_MEDIA_MAX_BYTES,
  LatestBrowserFrameSubscription,
  assertImageDimensions,
  decodeBoundedBase64Image,
  fitImageWithin,
  imageDimensions,
  normalizeFrameStreamOptions,
  normalizeScreenshotOptions,
  type BrowserFrameStreamOptions,
  type BrowserFrameSubscription,
  type BrowserImageFrame,
  type BrowserScreenshotOptions,
  type NormalizedBrowserFrameStreamOptions,
} from "./media";
import type {
  BrowserDownloadBeginEvent,
  BrowserDownloadProgressEvent,
  BrowserDownloadProgressResult,
} from "./downloads";
import type { AgentBrowserJsonCommand, OwnedManagedBrowserProcess } from "./runner";
import type { BrowserPasskeyManager } from "./passkeys";
import {
  pageProtection,
  protectedNodeKey,
  SENSITIVE_FIELD_REASON_SOURCE,
  type PageProtection,
} from "./page-protection";
import { reportUnexpectedDispatchError } from "./controller-diagnostics";
import {
  completeClientHints,
  hasEmptiedHighEntropyHints,
  hostClientHints,
  type ClientHintsMetadata,
} from "./client-hints";
import {
  captureHeadlessSessionCookies,
  restoreHeadlessSessionCookies,
  validateHeadlessSessionCookies,
  type HeadlessSessionCookies,
} from "./headless-session-cookies";
import { BrowserWindowParking, type BrowserWindowParkingStatus } from "./window-parking";
import { MAX_CLOSED_BLANK_TABS, type OwnedTabsState } from "./attached-tab-ledger";
import type { BrowserRelaunchedTabs, BrowserRelaunchReason } from "./stopped-browser-tabs";
import { errorMessage, isRecord } from "@opengeni/contracts/values";
import { nameContainsWords } from "./locator-name";

/** The request deadline that carries an action is derived from this bound and
 * the other declared waits (see browserActionDeadlineMs). */
const DEFAULT_ACTION_TIMEOUT_MS = BROWSER_DEFAULT_WAIT_MS;
// Attached Chrome without file access receives upload bytes over its
// extension's native messaging channel, which Chrome limits to 1 MB per
// message: 384 KiB per chunk is 512 KiB of base64 plus the command around it.
// There is no total limit; the page keeps decoded bytes in Blobs, which Chrome
// moves out of the renderer (and to disk when large).
const ATTACHED_TRANSFER_CHUNK_BYTES = 384 * 1024;
// Chunks in flight at once, so the transfer is not paced by round trips.
const ATTACHED_TRANSFER_CHUNKS_IN_FLIGHT = 8;
const TRANSFER_UPLOAD_BUFFER_FUNCTION = `function () {
  return { files: [] };
}`;
// Decodes each chunk as it arrives into one reused scratch buffer and copies
// the buffer into a Blob whenever it fills, so page memory holds neither the
// base64 text nor a growing set of byte arrays, however large the file is.
// Chunks normally arrive in order; one that arrives early waits as text.
const TRANSFER_UPLOAD_CHUNK_FUNCTION = `function (index, seq, data) {
  const SCRATCH_BYTES = 8 * 1024 * 1024;
  const file = this.files[index] || (this.files[index] = {
    next: 0, waiting: new Map(), blobs: [], scratch: null, filled: 0, size: 0
  });
  const flush = () => {
    if (file.filled === 0) return;
    file.blobs.push(new Blob([file.scratch.subarray(0, file.filled)]));
    file.filled = 0;
  };
  const append = (text) => {
    // 512 KiB of base64 never decodes to more than 384 KiB.
    const most = Math.ceil(text.length / 4) * 3;
    if (!file.scratch) file.scratch = new Uint8Array(SCRATCH_BYTES);
    if (file.filled + most > SCRATCH_BYTES) flush();
    let written;
    if (typeof file.scratch.setFromBase64 === 'function') {
      written = file.scratch.subarray(file.filled).setFromBase64(text).written;
    } else {
      const binary = atob(text);
      for (let i = 0; i < binary.length; i += 1) file.scratch[file.filled + i] = binary.charCodeAt(i);
      written = binary.length;
    }
    file.filled += written;
    file.size += written;
  };
  file.waiting.set(seq, data);
  while (file.waiting.has(file.next)) {
    const text = file.waiting.get(file.next);
    file.waiting.delete(file.next);
    file.next += 1;
    append(text);
  }
}`;
// Chrome keeps a page's Blob bytes in its blob storage, which on 64-bit
// desktop holds at most 2 GiB in memory plus a tenth of the profile's disk
// (half on ChromeOS); beyond that the Blob is still created but cannot be
// read. So read a slice at the start, middle and end of every file before
// handing the files to the page, and select nothing when one cannot be read.
const TRANSFER_UPLOAD_FILES_FUNCTION = `async function (buffer, files) {
  if (!(this instanceof HTMLInputElement) || this.type !== 'file' || this.disabled) {
    return 'not_file_input';
  }
  const transfer = new DataTransfer();
  const built = [];
  for (const [index, file] of files.entries()) {
    const received = buffer.files[index] ||
      { waiting: new Map(), blobs: [], scratch: null, filled: 0, size: 0 };
    if (received.waiting.size > 0 || received.size !== file.size) return 'incomplete';
    if (received.filled > 0) {
      received.blobs.push(new Blob([received.scratch.subarray(0, received.filled)]));
      received.filled = 0;
    }
    received.scratch = null;
    built.push(new File(received.blobs, file.name, {
      type: file.type, lastModified: file.lastModified
    }));
  }
  buffer.files = [];
  const SAMPLE_BYTES = 4096;
  for (const file of built) {
    if (file.size === 0) continue;
    const middle = Math.floor(file.size / 2);
    for (const start of [0, middle, Math.max(0, file.size - SAMPLE_BYTES)]) {
      const end = Math.min(file.size, start + SAMPLE_BYTES);
      try {
        const read = await file.slice(start, end).arrayBuffer();
        if (read.byteLength !== end - start) return 'unreadable';
      } catch {
        return 'unreadable';
      }
    }
  }
  if (!this.isConnected || this.disabled) return 'not_file_input';
  for (const file of built) transfer.items.add(file);
  this.files = transfer.files;
  // What the page then does with them shows on the page, as with files a
  // person picks: a change handler may read them and clear the input (so the
  // same file can be picked again), or turn a file away.
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return 'selected';
}`;
// Chrome derives an uploaded file's type from its extension; mirror the
// common ones so pages that check File.type accept the transferred file.
const UPLOAD_MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".csv": "text/csv",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".gif": "image/gif",
  ".htm": "text/html",
  ".html": "text/html",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".md": "text/markdown",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xml": "application/xml",
  ".zip": "application/zip",
};

function uploadMediaType(path: string): string {
  return UPLOAD_MEDIA_TYPES[extname(path).toLowerCase()] ?? "";
}

const BROWSER_START_TIMEOUT_MS = 30_000;
const TARGET_CREATION_SETTLE_TIMEOUT_MS = 5_000;
const TARGET_CLOSE_SETTLE_TIMEOUT_MS = 2_000;
/** Least time between two key events of type mode "keys". A remote-desktop
 * viewer forwards each key event at once, and the remote side may take them
 * slower than a page can send them: QEMU's VNC server holds each key event
 * for 10 ms and silently drops events once 1024 are queued, so a long typed
 * line arrived late and missing characters. A person types slower than one
 * event per 15 ms, so remote sides keep up with it. */
const KEYS_MODE_EVENT_INTERVAL_MS = 15;
// A screenshot stream is the compatibility floor for every Chromium build.
// Keep it interactive even when Page.startScreencast is unavailable or a
// background target never produces screencast events.
const FRAME_FALLBACK_INTERVAL_MS = 100;
/** Recordings: at most about ten frames a second, at the live view's size. */
const RECORDING_FRAME_ACK_DELAY_MS = 100;
const RECORDING_FRAME_QUALITY = 70;
const RECORDING_FRAME_MAX_WIDTH = 1_280;
const RECORDING_FRAME_MAX_HEIGHT = 800;
const FRAME_CAPTURE_TIMEOUT_MS = 2_000;
/** How long a viewport change waits for the page to finish its resize work
 * before it reports the page busy instead of checking the size. */
const VIEWPORT_LAYOUT_TIMEOUT_MS = 10_000;
// Still captures share the target/input queue. Bound the whole read phase so
// a renderer that stops producing pixels cannot hold it for successive CDP deadlines.
const SCREENSHOT_CAPTURE_TIMEOUT_MS = 10_000;
/** A person's own Chrome cannot take the managed launch switch that copies a
 * fresh surface, so a capture of a tab another tab covers in its window waits
 * for a redraw Chrome may never show, while Chrome answers the next capture
 * request at once. Captures of a tab the connection reports as not in front
 * ask again every CONNECTED_CHROME_CAPTURE_ASK_AGAIN_MS while it has not
 * answered (see captureAskingAgain), and give up after this long with a plain reason instead of
 * the whole capture deadline; a capture of a tab shown, or not known to be
 * hidden, has the whole capture deadline. */
const CONNECTED_CHROME_CAPTURE_STALL_MS = 5_000;
const CONNECTED_CHROME_CAPTURE_ASK_AGAIN_MS = 1_000;
/** Small requests still sent, one a CONNECTED_CHROME_CAPTURE_ASK_AGAIN_MS,
 * after the caller gave up on a full-page capture of a tab behind another,
 * so Chrome answers it and puts the tab back (see captureFullPageBehind). */
const HELD_FULL_PAGE_ASKS = 3;
/** Longest a capture waits to learn whether its tab is shown; past it the tab
 * counts as shown. */
const TAB_SHOWN_TIMEOUT_MS = 1_000;
const CONNECTED_CHROME_CAPTURE_STALLED =
  "browser screenshot stalled: Chrome did not draw this tab, which can happen while another tab is in front of it in its window; try again, or read it with browser_observe.";
/** Chromium refuses a capture of a tab that has no drawn surface yet (a tab a
 * relaunched browser just restored, or one whose renderer is still starting)
 * instead of waiting for it. It draws within moments, so a capture retries
 * until the capture deadline and then gives up with a plain reason. */
const UNDRAWN_SURFACE_REFUSAL = "Unable to capture screenshot";
const UNDRAWN_SURFACE_TIMED_OUT =
  "browser screenshot timed out: Chrome had not drawn this tab yet; retry shortly, or read it with browser_observe.";

/** A request that only has Chrome draw a tab again, for a capture still
 * waiting for a redraw (see captureAskingAgain and captureFullPageBehind):
 * unclipped and never beyond the viewport, so Chromium changes no setting
 * for it, and at the smallest JPEG quality, since its own image is not used. */
function askAgainParams(): Record<string, unknown> {
  return { format: "jpeg", quality: 1, fromSurface: true, captureBeyondViewport: false };
}

/** Longest a viewport capture waits for the compositor to present a just
 * changed emulated viewport before publishing what it has. */
const STALE_SURFACE_SETTLE_MS = 1_500;
const FRAME_CAPTURE_FAILURE_LIMIT = 3;
const MAX_FRAME_PROFILES_PER_TARGET = 4;
const MAX_FRAME_SUBSCRIPTIONS_PER_TARGET = 32;
const GRACEFUL_BROWSER_CLOSE_TIMEOUT_MS = 30_000;
/** How long the controller's own close request may take to be acknowledged. */
const BROWSER_CLOSE_REQUEST_TIMEOUT_MS = 5_000;
const NETWORK_IDLE_MS = 500;
/** How long an action's locator waits for its element to appear or enable. */
const LOCATOR_WAIT_MS = BROWSER_LOCATOR_WAIT_MS;
/** Response types that stay open for the life of the page by design. */
const STREAMING_MIME_TYPES = new Set(["text/event-stream", "multipart/x-mixed-replace"]);
/** How long a navigation may wait for its server to answer before the tab
 * stops loading. Chromium itself waits for the operating system's connect
 * timeout, which outlives every caller's deadline. */
const NAVIGATION_COMMIT_TIMEOUT_MS = BROWSER_NAVIGATION_COMMIT_TIMEOUT_MS;
/** The least time a navigation's commit may take after Chromium answered it,
 * even when the server used up most of NAVIGATION_COMMIT_TIMEOUT_MS. */
const NAVIGATION_COMMIT_GRACE_MS = 2_000;
const NAVIGATION_COMMIT_POLL_MS = 25;
/** Back passes over at most this many history entries whose page navigates
 * on by itself as soon as it opens (a redirect step of a sign-in flow, say). */
const HISTORY_REDIRECT_SKIPS = 3;
/** How many pages, one sending the tab on to the next by itself, a Back step
 * follows to see where it ends. */
const HISTORY_REDIRECT_HOPS = 4;
/** The most a Back step waits for its page's own start-up code to run. It
 * normally ends in a few milliseconds; this only bounds a page whose
 * scripts keep its event loop busy. */
const HISTORY_STARTUP_LIMIT_MS = 1_000;
/** Chromium's load error for an HTTP error status whose response had no body. */
const HTTP_ERROR_STATUS_LOAD_ERROR = "net::ERR_HTTP_RESPONSE_CODE_FAILURE";
/** Chromium's load error for a load it cancelled because the machine's
 * network changed while it was connecting. */
const NETWORK_CHANGED_LOAD_ERROR = "net::ERR_NETWORK_CHANGED";
/** Recent main-frame loaders remembered per tab, to recognize a navigation's
 * commit even after a later document (a client redirect) replaced it. */
const COMMITTED_LOADER_HISTORY = 16;
/** Finished requests remembered per tab for a caller that asks for them.
 * Kept apart from errors and downloads so a busy page cannot push those out. */
const REQUEST_DIAGNOSTIC_HISTORY = 500;
/** Request types listed as a tab's requests: its documents and the calls its
 * scripts make. Images, fonts, styles and scripts would bury them, and one
 * that fails is still reported as a failed request. */
const LISTED_REQUEST_TYPES = new Set(["Document", "XHR", "Fetch", "Other"]);
/** The longest message a diagnostic entry may carry (BrowserDiagnosticEntry). */
const MAX_DIAGNOSTIC_MESSAGE = 8_192;
/** Captures of a tab that keeps committing new documents before giving up. */
const SCREENSHOT_DOCUMENT_ATTEMPTS = 3;
/** Bound for each step that keeps scrollbar gutters during a full-page capture. */
const SCROLLBAR_STYLE_TIMEOUT_MS = 2_000;
/** What a full-page capture changed to keep its scrollbar gutters, and how to undo it. */
type ScrollbarLayout = {
  viewportWidth: number | null;
  /** The viewport hides content past its right edge, so the page cannot be
   * scrolled sideways to it. */
  clipsSideways: boolean;
  /** The most content, in CSS px, that one of the page's own scrolling areas
   * holds below what it shows; a full-page capture does not include it. */
  hiddenScrolledHeight: number;
  inexact: boolean;
  restore: () => Promise<void>;
};
/** Most scrollers whose gutter a full-page capture keeps by selector. */
const MAX_PINNED_SCROLLERS = 256;
/**
 * Finds the classic (space-taking) scrollbars a full-page capture would hide.
 * Vertical ones in the document tree are `pinned`: a selector keeps their
 * gutter. Those whose gutter the page keeps stable itself need no rule; `own`
 * holds the rule that re-evaluates their scrollbars afterwards. The rest (horizontal ones, those inside shadow trees, any past the
 * limit) cannot be kept, which makes the capture inexact; `refresh` names the
 * elements, or shadow hosts, whose style must change afterwards to bring
 * them back. Overlay scrollbars take no space and are never found.
 */
const SCROLLBAR_LAYOUT_EXPRESSION = `(() => {
  const root = document.documentElement;
  if (!root) return null;
  const limit = ${MAX_PINNED_SCROLLERS};
  const pinned = [];
  // A gutter the page keeps stable itself already holds its space, so it
  // gets no rule. Its scrollbar, if it shows one, is brought back afterwards
  // by flipping overflow-y between scroll and auto, which lays out an
  // overflowing scroller the same way and keeps any custom scrollbar style.
  const own = [];
  const pin = (selector, element, style) => {
    if (!String(style.scrollbarGutter).startsWith("stable")) return pinned.push(selector);
    const scroll = style.overflowY === "scroll";
    if (!scroll && element.scrollHeight <= element.clientHeight) return;
    own.push(selector + "{overflow-y:" + (scroll ? "auto" : "scroll") + "!important}");
  };
  const refresh = new Set();
  let overflow = false;
  // Content scrolled inside an element is not part of the document's size,
  // so a capture beyond the viewport leaves it out.
  let hidden = 0;
  const scrolls = (value) => value === "auto" || value === "scroll" || value === "overlay";
  // The viewport takes the root's overflow, or the body's when the root's is
  // visible; hidden or clip there means the page never scrolls sideways.
  const rootStyle = getComputedStyle(root);
  const body = document.body;
  // The body's own overflow then belongs to the viewport, so it scrolls the
  // document itself (the capture includes it) and the body never scrolls.
  const propagated = rootStyle.overflowX === "visible" && rootStyle.overflowY === "visible" && body;
  const sideways = propagated ? getComputedStyle(body).overflowX : rootStyle.overflowX;
  const clipsSideways = sideways === "hidden" || sideways === "clip";
  // On the captured page: not an off-canvas drawer or a box moved out of it.
  const captured = (element) => {
    const box = element.getBoundingClientRect();
    return box.right > -scrollX && box.left < innerWidth - scrollX &&
      box.bottom > -scrollY && box.top < root.scrollHeight - scrollY;
  };
  if (innerWidth - root.clientWidth >= 1) pin(":root", root, getComputedStyle(root));
  if (innerHeight - root.clientHeight >= 1) refresh.add(":root");
  // Changing a rule restyles every element its last compound could match, so
  // that compound names the element's tag, id and first class as well.
  const path = (element) => {
    const parts = [];
    for (let node = element; node && node !== root; node = node.parentElement) {
      let index = 1;
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) index += 1;
      let part = ":nth-child(" + index + ")";
      if (node === element) {
        const name = CSS.escape(element.localName);
        const id = element.id ? "#" + CSS.escape(element.id) : "";
        const first = element.classList[0];
        part = name + id + (first ? "." + CSS.escape(first) : "") + part;
      }
      parts.unshift(part);
    }
    return ":root>" + parts.join(">");
  };
  const visit = (scope, host) => {
    for (const element of scope.querySelectorAll("*")) {
      if (element.shadowRoot) visit(element.shadowRoot, host ?? element);
      if (element === root || !(element instanceof HTMLElement)) continue;
      const width = element.clientWidth;
      const height = element.clientHeight;
      // Inline boxes report no client size; a scroller always has one.
      if (width === 0 && height === 0) continue;
      const wide = element.offsetWidth - width;
      const tall = element.offsetHeight - height;
      // Equal borders and no overflow: skip the costly style read. (A
      // "stable both-edges" scroller's gutters look like equal borders.)
      if (
        Math.abs(wide - 2 * element.clientLeft) < 1 &&
        Math.abs(tall - 2 * element.clientTop) < 1 &&
        element.scrollHeight <= height &&
        element.scrollWidth <= width
      ) continue;
      const style = getComputedStyle(element);
      if (
        scrolls(style.overflowY) &&
        !(propagated && element === body) &&
        element.scrollHeight - height > hidden &&
        style.visibility === "visible" &&
        captured(element)
      ) hidden = element.scrollHeight - height;
      const vertical = wide - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth) >= 1;
      const horizontal = tall - parseFloat(style.borderTopWidth) - parseFloat(style.borderBottomWidth) >= 1;
      if (!vertical && !horizontal) continue;
      const kept = vertical && !host && pinned.length + own.length < limit;
      if (kept) pin(path(element), element, style);
      if (horizontal || !kept) {
        if (refresh.size < limit) refresh.add(path(host ?? element));
        else overflow = true;
      }
    }
  };
  visit(document, null);
  return {
    viewportWidth: innerWidth,
    clipsSideways,
    // Less than a row of text is no content left out.
    hiddenScrolledHeight: hidden >= 16 ? Math.floor(hidden) : 0,
    pinned,
    own,
    refresh: overflow ? [":root"] : [...refresh],
  };
})()`;
/** Lays the page out, which re-evaluates the scrollbars of restyled scrollers. */
const LAYOUT_READ_EXPRESSION =
  "document.documentElement ? document.documentElement.getBoundingClientRect().width : null";
const MAX_FRAME_TREES = 512;
const ACCESSIBILITY_FRAME_CONCURRENCY = 16;
/**
 * An accessibility read is consistent only if no frame committed a new
 * document while it ran. A page that is still loading (as every tab is right
 * after the browser reopens) adds and navigates frames for a while, so a read
 * that saw the frames change waits before the next, a little longer each time
 * (50 + 100 + 200 + 400 ms at most), rather than spending its attempts within
 * the same few milliseconds of loading.
 */
const ACCESSIBILITY_SETTLE_PAUSES_MS = [50, 100, 200, 400] as const;
const ACCESSIBILITY_SNAPSHOT_ATTEMPTS = ACCESSIBILITY_SETTLE_PAUSES_MS.length + 1;

/** The page's frames kept changing through every accessibility read attempt. */
export class CdpFrameTreeUnsettledError extends Error {
  constructor() {
    super("browser frame tree did not settle for a bounded accessibility observation");
    this.name = "CdpFrameTreeUnsettledError";
  }
}
/**
 * A page whose whole accessibility tree is too large for one observation
 * (or for one CDP message) is read node by node within this budget instead,
 * starting from the root and from what is on screen (see
 * boundedAccessibilityFrame). It stays within the semantic-node bound.
 */
export const BOUNDED_ACCESSIBILITY_NODES = 8_000;
/** Children read per node in a bounded read: a long list keeps a window
 * around its on-screen part. */
export const BOUNDED_ACCESSIBILITY_CHILDREN = 100;
/** Child reads a bounded read keeps in flight at once. */
const BOUNDED_ACCESSIBILITY_CONCURRENCY = 128;
/** Viewport points whose elements anchor a bounded read on what is visible. */
const BOUNDED_ACCESSIBILITY_ANCHOR_GRID = { columns: 7, rows: 9 } as const;
/** Pages whose last accessibility read had at most this many nodes count as
 * cheap to rebuild (about 25 ms for a rebuilt read of 1,000 nodes). */
export const ACCESSIBILITY_CHEAP_REBUILD_NODES = 1_000;
/** How often a polling read on a cheap page rebuilds the tree. */
export const ACCESSIBILITY_REBUILD_INTERVAL_MS = 1_000;

/** Why the driver reads a tab's accessibility tree: for an outline the model
 * sees, for a locator or wait ("read", which may be a poll), right after a
 * locator or wait first missed in an action ("miss"), or for the last look
 * before reporting that a locator found nothing. */
export type AccessibilityRead = "outline" | "read" | "miss" | "final";

/**
 * Whether to rebuild Chromium's accessibility tree before a read (see
 * rebuildAccessibility for the staleness it repairs). A rebuild makes Chromium
 * build the whole tree again; on large pages (mail, consoles, long documents)
 * that costs hundreds of milliseconds and renderer CPU per action, which every
 * user would pay for a rare pattern. So only the look before a failure always
 * rebuilds: a locator never reports
 * "not found", and a wait never times out, from a stale tree. Routine reads
 * rebuild only on cheap pages: every outline, the first read of each call or
 * batch action, and polls about once a second. A tab not read yet rebuilds
 * once. Larger pages also rebuild once when an action's locator or wait first
 * misses, so a stale tree costs one rebuild there rather than the whole wait.
 * The cost is judged by the node count of the tab's last read rather
 * than by timing a rebuild: a count does not swing with host load, and every
 * read refreshes it, so a page that grows or shrinks is re-judged at once.
 */
export function accessibilityRebuildWanted(input: {
  read: AccessibilityRead;
  lastNodeCount: number | null;
  firstReadOfCall: boolean;
  msSinceRebuild: number;
}): boolean {
  if (input.read === "final" || input.lastNodeCount === null) return true;
  if (input.lastNodeCount > ACCESSIBILITY_CHEAP_REBUILD_NODES) return input.read === "miss";
  return (
    input.read === "outline" ||
    input.firstReadOfCall ||
    input.msSinceRebuild >= ACCESSIBILITY_REBUILD_INTERVAL_MS
  );
}
type BrowserPermissionAction = Extract<BrowserAction, { type: "permission" }>;
/** Where a browser lets a session set permissions only in tabs it opened. */
export const PERMISSION_OPENED_TABS_ONLY =
  "A permission can be set only in a tab this session opened and no other session is using; open the site in a new tab and set it there.";
/** Each permission as `Browser.setPermission` takes it: a web Permissions API
 * descriptor, not Chrome's internal permission type (`audioCapture` and the
 * like, which only `Browser.grantPermissions` accepts). The motion sensors
 * share one Chrome permission, which any of their descriptors sets. */
export const CDP_PERMISSION_DESCRIPTORS: Readonly<
  Record<BrowserPermissionAction["permission"], Readonly<{ name: string; sysex?: true }>>
> = {
  geolocation: { name: "geolocation" },
  notifications: { name: "notifications" },
  camera: { name: "camera" },
  microphone: { name: "microphone" },
  midi: { name: "midi" },
  midi_sysex: { name: "midi", sysex: true },
  sensors: { name: "accelerometer" },
  idle_detection: { name: "idle-detection" },
  local_fonts: { name: "local-fonts" },
  window_management: { name: "window-management" },
};
const USER_AGENT_METADATA_EXPRESSION = `(async () => {
  const data = navigator.userAgentData;
  if (!data || typeof data.getHighEntropyValues !== "function") return null;
  const high = await data.getHighEntropyValues([
    "architecture", "bitness", "formFactors", "fullVersionList", "model",
    "platformVersion", "wow64"
  ]);
  return {
    brands: data.brands,
    mobile: data.mobile,
    platform: data.platform,
    ...high,
  };
})()`;

class DialogOpenedSignal extends Error {}

/** A frame skipped because another capture of its tab, still within that
 * capture's own deadline, had not been answered. Frames are latest-only, so
 * the stream waits for its next round instead of counting a failure. */
class CaptureBusyError extends Error {
  constructor() {
    super("browser frame skipped behind another capture of the tab");
  }
}

/** Whether an error is about the browser's transport rather than the page:
 * the browser or the connection to it or to the tab is gone, or a command
 * deadline passed (which the unresponsive-tab path reports). */
function browserTransportFailure(error: unknown): boolean {
  return error instanceof CdpTransportError || error instanceof CdpSessionDetachedError;
}

/**
 * The failure of one action of a dispatch. An error no step classified (a
 * protocol error the page caused, say) on a live browser becomes a definite
 * driver_failed, which the batch then reports as failed or, once input was
 * sent, as an unknown outcome. Typed errors, dialogs and transport failures
 * pass through unchanged.
 */
function classifyActionFailure(error: unknown, command: BrowserActionCommandValue): unknown {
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

function elementGone(): InteractionDefiniteDriverError {
  return new InteractionDefiniteDriverError(
    "locator_not_found",
    "browser element is no longer present",
  );
}

function elementUnrendered(): InteractionDefiniteDriverError {
  return new InteractionDefiniteDriverError(
    "invalid_action",
    "browser element has no box on the page to act on; it is hidden or not rendered",
  );
}

/** Page reads cannot complete while a JavaScript dialog is open: the page's
 * renderer is blocked until the dialog is answered. */
class DialogBlockedError extends InteractionControllerError {
  constructor(readonly dialog: BrowserDialog | null) {
    super("invalid_action", `${dialogSummary(dialog)} ${DIALOG_GUIDANCE}`, false);
    this.name = "DialogBlockedError";
  }
}

/** Page work a dialog cut short. Once abandoned, nothing it still runs may
 * reach the browser: the caller was already told it did not happen. */
type DialogWorkScope = { abandoned: boolean };
const dialogWork = new AsyncLocalStorage<DialogWorkScope>();

function dialogScopedConnection(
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
const ACTION_REPLY_MARGIN_MS = 10_000;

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

type ActionBudget = {
  readonly deadlineAt: number;
  readonly seconds: number;
  /** False once the action returned: work it started that outlives it (a
   * timer, a listener) is no longer bound by its deadline. */
  active: boolean;
  /** A page read's budget (READ_BUDGET_MS): it ends as a page command
   * timeout, which a read reports as a tab that did not answer. */
  readonly read?: true;
};
const actionBudget = new AsyncLocalStorage<ActionBudget>();

/** An action's page reads used up its time; see ACTION_REPLY_MARGIN_MS.
 * `sent` is false when the command was refused before it reached the page. */
class ActionBudgetSpentError extends InteractionControllerError {
  constructor(
    readonly seconds: number,
    readonly sent = true,
  ) {
    super("tab_not_responding", `the page did not answer within the action's ${seconds} seconds`);
    this.name = "ActionBudgetSpentError";
  }
}

function actionBudgetSpent(): boolean {
  const budget = actionBudget.getStore();
  return budget !== undefined && budget.active && Date.now() >= budget.deadlineAt;
}

/** Run a page read within READ_BUDGET_MS, unless it is part of an action,
 * which keeps the action's own budget. */
async function withinReadBudget<T>(read: () => Promise<T>): Promise<T> {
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
function budgetedConnection(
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
const DIALOG_WORK_SETTLE_MS = 250;

const DIALOG_GUIDANCE =
  'Accept or dismiss it with browser_act action {type:"handle_dialog"} before anything else in this tab.';

/** Dialog text is page content, shown as the page wrote it, shortened. */
function dialogSummary(dialog: BrowserDialog | null): string {
  if (!dialog) return "A JavaScript dialog is open in this tab.";
  const message = dialog.message.replace(/\s+/gu, " ").trim();
  const shown = message.length > 300 ? `${message.slice(0, 300)}…` : message;
  return `A JavaScript ${dialog.type} dialog is open in this tab${shown ? `: "${shown}"` : ""}.`;
}

export type BrowserCommandRunner = {
  run: AgentBrowserJsonCommand;
  terminate?: () => Promise<void>;
  ownedProcessIdentity?: (
    cdpEndpoint: string,
    cdpBrowserPid?: number,
  ) => Promise<OwnedManagedBrowserProcess | null>;
  readonly reattachedOwnedProcess?: OwnedManagedBrowserProcess | null;
  /** A plain line for the agent about how this browser was launched. */
  readonly networkNotice?: string | null;
  /** How a headed managed browser shows on its machine: in a native window or
   * offscreen with none. Absent for headless, remote and attached browsers. */
  readonly display?: "window" | "offscreen" | null;
  /** Credentials for the launch's proxy. They never reach the browser's
   * argv or environment; the driver answers the proxy's challenges. */
  readonly proxyCredentials?: { username: string; password: string } | null;
  externalAuth?: (
    command: BrowserExternalAuthCommand,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<BrowserExternalAuthDispatchResult>;
};

export type BrowserExternalAuthDispatchResult = {
  result: BrowserExternalAuthResultValue;
  /** The provider changed the physical browser behind its stable session. */
  browserReconfigured: boolean;
};

export type BrowserCdpConnection = {
  onDisconnect?: (listener: () => void) => () => void;
  onDroppedMessage?: (listener: (message: CdpDroppedMessage) => void) => () => void;
  /** Throws a definite error for a page this transport can never control. */
  assertNavigable?: (url: string) => void;
  send<T = Record<string, unknown>>(
    method: string,
    params?: Readonly<Record<string, unknown>>,
    options?: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T>;
  on(method: string, listener: (event: CdpEvent) => void, sessionId?: string): () => void;
  /**
   * Whether a tab is the one shown in its window, for transports that can
   * tell; null when unknown. Waits no longer than `timeoutMs`.
   */
  tabShown?: (targetId: string, options?: { timeoutMs?: number }) => Promise<boolean | null>;
  /**
   * Resolves once events the browser sent before this call have reached
   * listeners. Omitted by transports that deliver events in order with
   * command replies, where a reply already proves it.
   */
  flushEvents?: () => Promise<void>;
  waitForEvent(
    method: string,
    options?: {
      sessionId?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      predicate?: (params: Record<string, unknown>) => boolean;
    },
  ): Promise<CdpEvent>;
  close(): void;
};

type TargetInfo = {
  browserContextId: string | null;
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached: boolean;
  openerId: string | null;
};

type MainFrame = {
  id: string;
  loaderId: string;
  url: string;
};

type PageFrameTree = {
  frame: MainFrame;
  childFrames: PageFrameTree[];
};

type Diagnostics = {
  consoleErrorCount: number;
  failedRequestCount: number;
  downloadCount: number;
  pageErrorCount: number;
};

type TargetScreencast = {
  key: string;
  options: NormalizedBrowserFrameStreamOptions;
  sequence: number;
  lastFrameAt: number;
  captureScale: { width: number; height: number; scale: number } | null;
  fallbackAbort: AbortController;
  capturePromise: Promise<void> | null;
  subscriptions: Map<string, LatestBrowserFrameSubscription>;
  unsubscribe: () => void;
  health: FrameStreamHealthState;
};

/** How one frame stream is doing, kept so a stream that stops producing
 * frames can say why. Only states, counts, times and error kinds: never page
 * content, URLs or error text. */
type FrameStreamHealthState = {
  createdAt: number;
  seeded: boolean;
  pollerRunning: boolean;
  /** Why the sampling loop ended, if it did while the stream existed. */
  pollerEnded: "aborted" | "replaced" | "failed" | null;
  unresponsiveSince: number | null;
  unresponsiveMethod: string | null;
  consecutiveFailures: number;
  lastFailure: string | null;
  lastFailureAt: number | null;
  /** Captures that finished without producing a frame. */
  emptyCaptures: number;
};

export type BrowserFrameStreamHealth = {
  windowParking: BrowserWindowParkingStatus | null;
  streams: Array<{
    targetId: string;
    subscribers: number;
    sequence: number;
    ageMs: number;
    sinceLastFrameMs: number | null;
    seeded: boolean;
    pollerRunning: boolean;
    pollerEnded: FrameStreamHealthState["pollerEnded"];
    capturing: boolean;
    capturesRunning: number;
    framesPaused: boolean;
    frontTab: boolean;
    unresponsiveForMs: number | null;
    unresponsiveMethod: string | null;
    consecutiveFailures: number;
    lastFailure: string | null;
    sinceLastFailureMs: number | null;
    emptyCaptures: number;
  }>;
};

/** What a target had seen before an action, so settling waits only for the
 * requests and navigation the action itself started. */
type ActionSettleBaseline = {
  open: ReadonlySet<string>;
  activity: number;
  navigation: number;
};

/** A main-frame navigation the running action started, until it commits or
 * stops (see watchActionNavigation). */
type ActionNavigationWatch = {
  sequence: number;
  commits: number;
  url: string;
  timer: ReturnType<typeof setTimeout> | undefined;
  ended: Promise<void>;
  end: () => void;
};

type TargetState = {
  targetId: string;
  sessionId: string;
  authorityGeneration: string;
  actionEffectCount: number;
  /** This attachment started the page of a reopened tab Chrome had not
   * loaded; tab details read before it describe the tab before its page. */
  startedRestoredPage?: true;
  createdAt: string;
  frame: MainFrame;
  documentGeneration: string;
  frameGeneration: string;
  /** Main-frame documents (loader ids) this attachment saw commit, oldest
   * first and bounded. A navigation is complete only once its own loader
   * appears here: Chromium answers Page.navigate before the renderer commits. */
  committedLoaders: string[];
  /** Main-frame document requests the browser cancelled (bounded): a
   * navigation whose loader is here will not commit. */
  abandonedLoaders: string[];
  /** Counts main-frame commits, cross- and same-document alike, so a history
   * traversal can wait for the entry it asked for to commit. */
  mainFrameCommits: number;
  /** Counts the main-frame documents the tab switched to, so a Back step can
   * tell the page it opened from one that page went on to by itself. */
  documentCommits: number;
  /** The document an input action resolved its element in. The action's first
   * input event goes out only while that document is still the current one. */
  inputFence: string | null;
  /** The page-frame field a fill is writing and the value it writes, from its
   * first input on. When the tab's debugging ends under the fill, the next
   * attachment reads the field back (see fillHeldOnNewAttachment). */
  pendingFill?: { backendDOMNodeId: number; value: string };
  /** A single left click whose press went out on this attachment and whose
   * release has not been acknowledged, with what its hit-target guard
   * reported as the press reached the page. When the tab's debugging ends
   * under the press (a password manager adds its inline menu frame as the
   * press focuses a login field), the next attachment finishes the click
   * (see finishClickOnNewAttachment). */
  pendingClick?: {
    x: number;
    y: number;
    button: "left" | "right" | "middle";
    verdicts: ReadonlyArray<HitTargetVerdict | null>;
  };
  /** The document already known to draw, so input sent to it while its tab
   * is hidden reaches the page (see drawHiddenTabForInput). */
  inputDrawnDocument?: string;
  /** When set, the current action's locator waits end here instead of
   * LOCATOR_WAIT_MS after they start: a re-find keeps the action's deadline. */
  locatorDeadline?: number | null;
  accessibility: CdpAccessibilitySnapshot | null;
  /** actionEffectCount when `accessibility` was read; unset for a snapshot
   * carried over from an earlier attachment. */
  accessibilityReadAtEffect?: number;
  /** When Chromium's accessibility tree for this tab was last rebuilt, how
   * many nodes its last read had, and whether the next read is the first of a
   * call or batch action (see accessibilityRebuildWanted). */
  accessibilityRebuiltAt: number;
  accessibilityNodeCount: number | null;
  accessibilityRebuildDue: boolean;
  /** The tab's whole tree was too large to read at once, so reads are
   * bounded until a bounded read finds the whole tree within its budget. */
  accessibilityBounded: boolean;
  dialog: BrowserDialog | null;
  /** Hit-target guards a JavaScript dialog kept from being read back. Page
   * scripts are paused under the dialog, so they are removed once it closes. */
  unsettledHitTargetGuards: HitTargetGuard[];
  diagnostics: Diagnostics;
  diagnosticEntries: BrowserDiagnosticEntry[];
  diagnosticSequence: number;
  /** The highest sequence dropped from diagnosticEntries to keep it bounded. */
  droppedDiagnosticSequence: number;
  /** The tab's finished requests (kind "request"), listed only on request. */
  requestEntries: BrowserDiagnosticEntry[];
  /** The highest sequence dropped from requestEntries to keep it bounded. */
  droppedRequestSequence: number;
  /** Chrome's buffered console messages and exceptions already reported for
   * this tab, so each on-demand replay appends only what is new. */
  runtimeDiagnosticKeys: Set<string>;
  inflightRequests: Set<string>;
  networkTrackingOverflow: boolean;
  failedRequests: Set<string>;
  requests: Map<string, TrackedRequest>;
  /** When a request that counts as page loading (see requestLoading) last
   * started or ended. Requests that never count do not move it. */
  lastNetworkActivityAt: number;
  networkActivitySequence: number;
  /** Counts cross-document navigations the page started in its main frame. */
  navigationSequence: number;
  /** A main-frame cross-document navigation has started but not yet committed
   * or stopped. */
  navigationPending: boolean;
  /** An action is running on this tab, so navigations it starts are watched. */
  watchingActionNavigation?: boolean;
  actionNavigation?: ActionNavigationWatch | null;
  /** The address of a navigation the running action started that was
   * stopped because its website never answered. */
  unansweredActionNavigation?: string | null;
  screencasts: Map<string, TargetScreencast>;
  tail: Promise<void>;
  unsubscribe: Array<() => void>;
  /** Set only while dispatching one action of a traced command. */
  actionTrace?: { actionIndex: number; trace: InteractionDispatchTrace } | undefined;
  /** Set only while dispatching a later action of a batch without
   * fenceEachAction: its locator wait may follow the page to a new document.
   * Every other action acts only on the document it was checked against. */
  locatorFollowsNavigation?: boolean;
  /** Cross-origin iframes (out-of-process frames) by frame id. Each has its own
   * flattened CDP session, auto-attached from this page session. */
  oopifs: Map<string, OopifSession>;
  /** Dedicated workers of the page, its cross-origin iframes and other
   * workers, by session id, each with the session it was attached from and
   * the listeners that feed its requests into the ledger. */
  workers: Map<string, { parentSessionId: string; unsubscribe: Array<() => void> }>;
  /** Node-level CDP calls go to this OOPIF session while one operation acts on
   * a node inside it. Input always goes to the page session. */
  nodeRoute: OopifSession | null;
  /** Device size this controller emulates on the page, in CSS pixels. A
   * viewport screenshot of it is exactly this size times its scale factor. */
  emulatedViewport?: { width: number; height: number; deviceScaleFactor: number } | undefined;
  /** How the tab measured before this controller first emulated a size on
   * it, so a reset can check that it really returned there. */
  ownViewport?: MeasuredViewport | undefined;
  /** Whether this controller turned on touch emulation for the tab (a mobile
   * viewport). Turning it off makes Chrome report the machine's own pointer,
   * and a headless browser has none (no hover, no pointer), so it is turned
   * off only when it was on: a desktop size keeps the desktop mouse the
   * browser launched with (see managedChromeArguments). */
  touchEmulated?: boolean | undefined;
  /** Set while a viewport change is applied. Frame captures wait for it: a
   * clipped Page.captureScreenshot changes the page's emulation for the
   * capture and puts back what it saw when it began, which would undo a
   * change that landed in between. */
  framesPaused?: Promise<void> | undefined;
  /** Captures of this tab not answered yet, each with the time its caller
   * stops waiting for it. At most one is sent at a time (see sendCapture). */
  capturesRunning: Map<Promise<void>, number>;
  /** A frame's layout read not answered yet (see frameLayoutMetrics). */
  frameLayoutRunning?: Promise<LayoutMetrics> | undefined;
};

/** The page's visual viewport and content size in CSS pixels, and its pixel
 * ratio under emulation (Page.getLayoutMetrics). */
type LayoutMetrics = {
  viewport: { x: number; y: number; width: number; height: number };
  content: { width: number; height: number };
  pixelRatio: number | null;
};

/** The page's size, screen and scale as it reports them, in CSS pixels, and
 * the browser window's bounds when the browser reports them. */
type MeasuredViewport = {
  width: number;
  height: number;
  screenWidth: number;
  screenHeight: number;
  deviceScaleFactor: number;
  window: { width: number; height: number } | null;
};

/** A page size set explicitly or fitted to a viewer. */
type ViewportEmulation = {
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
  mode: "explicit" | "fit";
};

type OopifSession = {
  frameId: string;
  sessionId: string;
  /** Session that owns the frame's `<iframe>` element: the page, or an outer OOPIF. */
  parentSessionId: string;
  /** Frame ids rendered by this session (the OOPIF and its same-process children). */
  frameIds: Set<string>;
  /** Stops this session's network and load listeners when it detaches. */
  unsubscribe: Array<() => void>;
};

/**
 * Dialogs (alert, confirm, prompt) only the person sees: a page that opened
 * one before the debugger attached waits on it, and no debugger can read or
 * answer it. The browser closes such a dialog, as Cancel, when its tab is
 * hidden while nothing debugs it.
 */
export type PersonDialogs = {
  /** Whether the tab is the one shown in its window: only there can such a
   * dialog stay open. */
  inFront(browserTargetId: string): Promise<boolean>;
  /** Hide the tab for a moment, with its debugger released, so the browser
   * closes such a dialog. "not_front" when the tab is not shown (it has no
   * such dialog), "unavailable" when it cannot be hidden from here. */
  hideForAMoment(browserTargetId: string): Promise<"hidden" | "not_front" | "unavailable">;
};

export type AgentBrowserDriverOptions = {
  browserSessionId: string;
  controllerGeneration: string;
  runner: BrowserCommandRunner;
  now?: () => Date;
  createId?: () => string;
  resolveWorkspaceFiles?: (
    operationId: string,
    workspaceFileIds: readonly string[],
  ) => Promise<readonly string[]>;
  downloadDirectory?: string;
  downloadEvents?: {
    begin(event: BrowserDownloadBeginEvent): Promise<unknown>;
    progress(event: BrowserDownloadProgressEvent): Promise<BrowserDownloadProgressResult>;
    reject(
      guid: string,
      failureCode: string,
      cancellation: "confirmed" | "uncertain",
    ): Promise<void>;
  };
  /** Downloads are saved by the person's own browser (attached Chrome) in
   * their own downloads folder: completed events carry that file's path, the
   * store copies it, and the person's download is never cancelled. */
  downloadsSavedByPerson?: boolean;
  connect?: (endpoint: string) => Promise<BrowserCdpConnection>;
  engine?: "chromium" | "chrome" | "lightpanda";
  /** Whether the lifecycle runner or this controller-owned CDP connection
   * creates page targets. Remote and non-Chromium CDP engines commonly scope
   * targets to the connection that created them, so they require `cdp`. */
  targetLifecycle?: "runner" | "cdp";
  /** The browser belongs to the person (attached Chrome). The driver tracks
   * the tabs this session opens there, and closing the driver (however the
   * session's runtime goes away) closes the ones still blank. A runtime that
   * continues a session continues in the tab the earlier one was using. */
  ownedTabs?: {
    /** What an earlier runtime of this session left in the browser. */
    previous?: OwnedTabsState | null;
    /** Called whenever the tracked tabs change, before anything else can. */
    onChange?: (tabs: OwnedTabsState) => void;
    /** Called once the driver closed; `tabsSettled` is false when a blank
     * tab it opened could not be closed (or is still in use elsewhere). */
    onClosed?: (tabsSettled: boolean) => void | Promise<void>;
    /** A blank tab this session opened that another session is using now
     * stays open; whoever cleans up later closes it once it is free. */
    inUseElsewhere?: (targetId: string) => boolean;
    /** How long a continuing runtime waits for the earlier tab to answer
     * before it opens a new one instead. */
    rebindTimeoutMs?: number;
  };
  tabControl?: boolean;
  /** Keep owned Chromium pages active without changing the foreground tab. */
  focusEmulation?: boolean;
  frameStreaming?: boolean;
  emulation?: BrowserSessionEmulation;
  /** Whether permission actions work. `"opened_tabs"`: only in a tab this
   * session opened and no other session is using, and the command is sent on
   * that tab's session so the browser knows the exact tab (a browser that is
   * the person's own, where every other tab is theirs). */
  permissionControl?: boolean | "opened_tabs";
  /** Experimental ephemeral context lease. Never a durable browser profile. */
  browserContextId?: string;
  /** How long attaching to a tab waits for its page to answer before the tab
   * counts as not responding. Unbounded beyond each command's own deadline
   * when unset. */
  attachTimeoutMs?: number;
  /** A browser where a page can open a dialog (alert, confirm, prompt) that
   * only the person sees: one it opened before the debugger attached, which
   * no debugger can read or answer, and which holds every page command. */
  personDialogs?: PersonDialogs;
  /** Headless shell has no chrome://version page. Read its real Client Hints
   * from a controller-intercepted secure-origin document instead. */
  userAgentMetadataSource?: "chrome_internal" | "intercepted_local";
  /** The browser runs on this machine. When its User-Agent switch has emptied
   * the high-entropy Client Hints, present this machine's real values on
   * every page, frame and worker, as an ordinary Chrome would. */
  completeClientHints?: boolean;
  /** Set only by the verified, dedicated managed headless-shell launcher. */
  preserveHeadlessSessionCookies?: boolean;
  headlessSessionCookies?: HeadlessSessionCookies;
  /** Attach every page target (popups included) at the browser level as it is
   * created, paused until set up. Defaults to on for managed Chromium. */
  targetAutoAttach?: boolean;
  /** Install a virtual WebAuthn authenticator into every page target. Acting
   * on a tab then brings it to the front first: WebAuthn needs page focus. */
  passkeys?: BrowserPasskeyManager;
  /** Test seam for the navigation commit deadline. */
  navigationCommitTimeoutMs?: number;
  /** Windowed browser on a display without occlusion tracking: minimize its
   * windows after this long without any use, so idle pages stop rendering,
   * and present them again before the next use. */
  parkIdleWindowsAfterMs?: number;
};

export type BrowserSessionEmulation = {
  locale: string | null;
  timezone: string | null;
  geolocation: {
    latitude: number;
    longitude: number;
    accuracyMeters: number;
  } | null;
};

type BrowserUserAgentMetadata = ClientHintsMetadata;

/** The User-Agent this controller presents on every scope it can reach. */
type PresentedUserAgent = { userAgent: string; userAgentMetadata: BrowserUserAgentMetadata };

/** How a tab's navigation treats a page that fails to load. */
export type BrowserTabNavigationOptions = {
  /** Reopening a saved tab: when its page can't load (the host is unreachable
   * or no longer resolves), keep the tab open on the browser's error page with
   * its URL, as the browser's own session restore does, instead of failing.
   * Navigation policy refusals and invalid URLs still fail. */
  keepTabOnLoadError?: boolean;
  /** With keepTabOnLoadError, a saved tab whose server does not answer in
   * time is kept too, on the browser's own timed-out error page with its URL
   * (net::ERR_TIMED_OUT), as the browser shows once it gives up. A tab left
   * loading instead would hold every read of it until the server answered. */
  keepTabOnTimeout?: boolean;
};

export type BrowserRuntimeSnapshot = {
  engine: "chromium" | "chrome" | "lightpanda";
  engineVersion: string | null;
  tabs: Array<{ url: string; selected: boolean }>;
};

/** How many vanished tabs the driver remembers, to say why each is gone. */
const MAX_GONE_TARGETS = 64;

/** What the driver knows about a tab that no longer exists. A relaunched tab
 * is one of an earlier browser that no tab of its relaunched successor took
 * over (reopened tabs keep their IDs). */
export type GoneBrowserTarget =
  | { kind: "closed"; at: string; byCloseCall: boolean }
  | {
      kind: "relaunched";
      reason: BrowserRelaunchReason;
      idleReleaseMinutes?: number;
    };

const LIST_CURRENT_TABS = "list the current tabs and use one of their IDs";

/** Why a relaunched browser stopped, as a clause: "this browser was stopped
 * after going unused for 10 minutes and relaunched on its next call". */
function relaunchText(relaunch: { reason: BrowserRelaunchReason; idleReleaseMinutes?: number }) {
  const minutes = relaunch.idleReleaseMinutes;
  return relaunch.reason === "idle_release"
    ? `this browser was stopped after going unused${minutes ? ` for ${minutes} minute${minutes === 1 ? "" : "s"}` : ""} and relaunched on its next call`
    : relaunch.reason === "controller_restart"
      ? "this browser stopped when its controller restarted (or while unused afterwards) and was relaunched on its next call"
      : relaunch.reason === "browser_lost"
        ? "this browser's process ended unexpectedly (a crash, or the system or a person ended it) and was relaunched"
        : relaunch.reason === "browser_hung"
          ? "this browser stopped responding and was restarted"
          : "this browser restarted to save its profile state";
}

/** A tab a relaunched browser reopened under its earlier ID: its page loaded
 * again, so whatever the page held only in memory is gone. */
export type ReloadedBrowserTab = { reason: BrowserRelaunchReason; idleReleaseMinutes?: number };

const RELOADED_PAGE =
  "so this tab's page reloaded: anything typed, selected or opened on it before then that the page did not save is gone";

/** The observation notice for a tab a relaunch reloaded. */
export function reloadedTabNotice(reloaded: ReloadedBrowserTab): string {
  const why = relaunchText(reloaded);
  return `${why.charAt(0).toUpperCase()}${why.slice(1)}, ${RELOADED_PAGE}.`;
}

/** The answer for a tab ID that names no open tab: why it is gone when the
 * driver knows, and how to carry on. Always starts "browser target does not
 * exist", which callers match. */
export function goneBrowserTargetMessage(gone: GoneBrowserTarget | null): string {
  if (!gone) {
    return `browser target does not exist: this ID is not one of this browser's tabs; ${LIST_CURRENT_TABS}`;
  }
  if (gone.kind === "closed") {
    const by = gone.byCloseCall
      ? "by a close-tab call"
      : "by its page, or by a person or agent using this browser";
    return `browser target does not exist: this tab was closed at ${gone.at} ${by}; ${LIST_CURRENT_TABS}`;
  }
  return `browser target does not exist: ${relaunchText(gone)}, and this tab was replaced: no reopened tab could be matched to it, so its page may be open under a new ID and unsaved page input may be lost; ${LIST_CURRENT_TABS}`;
}

function hasBrowserEmulation(
  value: BrowserSessionEmulation | undefined,
): value is BrowserSessionEmulation {
  return Boolean(
    value && (value.locale !== null || value.timezone !== null || value.geolocation !== null),
  );
}

/** What one driver knows about its browser: options, the connection, open tabs and the ids callers use for them. @internal */
class BrowserDriverState {
  readonly fencedInputBatches = true;
  get focusedInputObservations(): boolean {
    return this.engine !== "lightpanda";
  }
  get networkNotice(): string | null {
    return this.runner.networkNotice ?? null;
  }
  get display(): "window" | "offscreen" | null {
    return this.runner.display ?? null;
  }
  /** The load error of the page start() opened and kept on the browser's
   * error page (keepTabOnLoadError), such as net::ERR_CONNECTION_REFUSED. */
  startLoadError: string | null = null;
  protected readonly browserSessionId: string;
  protected readonly controllerGeneration: string;
  protected readonly runner: BrowserCommandRunner;
  protected connectionEndpoint: string | null = null;
  private readonly now: () => Date;
  protected readonly createId: () => string;
  /** Private physical-process fence. Provider target/loader ids are not
   * required to be globally unique and may repeat after crash recovery. */
  protected physicalGeneration: string;
  protected readonly engine: "chromium" | "chrome" | "lightpanda";
  protected readonly targetLifecycle: "runner" | "cdp";
  protected readonly ownedTabs: AgentBrowserDriverOptions["ownedTabs"] | null;
  protected readonly navigationCommitTimeoutMs: number;
  /** Tabs this session created, in a browser it does not own. */
  protected readonly createdTargetIds = new Set<string>();
  /** Blank tabs this session closed itself, most recent last. */
  protected readonly closedBlankTargetIds = new Set<string>();
  /** Tabs that vanished while this driver knew them, or that a relaunch
   * replaced, most recent last: a later call naming one learns why. */
  protected readonly goneTargets = new Map<string, GoneBrowserTarget>();
  /** Tabs a relaunch reopened under their earlier IDs whose reload the agent
   * has not been told of yet, by tab ID. The next observation the agent's
   * tools receive for one says so. */
  private readonly reloadedTabs = new Map<string, ReloadedBrowserTab>();
  /** Tabs a close-tab call of this driver is closing. */
  protected readonly closingTargetIds = new Set<string>();
  /** The tab an earlier runtime of this session was using; start continues
   * in it rather than opening another. */
  protected rebindTargetId: string | null = null;
  /** The tabs an earlier runtime of this session opened, most recent first:
   * start carries on in one of them when the selected one is gone. */
  protected rebindCandidates: string[] = [];
  private reportedOwnedTabs = "";
  protected readonly tabControl: boolean;
  /** Cleared once the browser refuses focus emulation, so later targets keep
   * working without it instead of each paying the refusal. */
  protected focusEmulation: boolean;
  protected readonly frameStreaming: boolean;
  protected readonly emulation: BrowserSessionEmulation | null;
  protected readonly permissionControl: boolean | "opened_tabs";
  protected readonly browserContextId: string | undefined;
  protected readonly attachTimeoutMs: number | undefined;
  protected readonly personDialogs: PersonDialogs | undefined;
  /** Tabs in front whose page did not answer, by the browser's own ID: a
   * dialog only the person sees may hold them. Cleared once one answers. */
  protected readonly unansweredTabs = new Set<string>();
  /** Shorter attach deadlines while checking whether such a tab's page
   * answers, by the browser's own ID. */
  protected readonly probeDeadlines = new Map<string, number>();
  protected readonly ownedDownloads = new Set<string>();
  protected readonly userAgentMetadataSource: "chrome_internal" | "intercepted_local";
  protected userAgentMetadataPromise: Promise<BrowserUserAgentMetadata> | null = null;
  protected readonly completeClientHints: boolean;
  /** Completed Client Hints for this browser connection; null when Chrome's
   * own hints are already complete. */
  protected presentedUserAgent: PresentedUserAgent | null = null;
  /** Auto-attached page and frame sessions that hold the presented User-Agent,
   * with the listeners that extend it to their child frames. */
  protected readonly presentationSessions = new Map<
    string,
    { parent: string | null; stop: Array<() => void> }
  >();
  protected readonly resolveWorkspaceFiles:
    | ((operationId: string, workspaceFileIds: readonly string[]) => Promise<readonly string[]>)
    | undefined;
  protected readonly downloadDirectory: string | null;
  protected readonly downloadEvents: AgentBrowserDriverOptions["downloadEvents"];
  protected readonly downloadsSavedByPerson: boolean;
  protected readonly connect: (endpoint: string) => Promise<BrowserCdpConnection>;
  protected readonly states = new Map<string, TargetState>();
  /** Only fitted sizes carry to tabs that were opened after the panel fit. */
  protected fittedViewport: { viewport: ViewportEmulation; preexisting: Set<string> } | null = null;
  /** Each tab's own emulated size, re-applied when the tab is attached again
   * (Chromium drops the override with the attachment). */
  protected readonly targetViewports = new Map<string, ViewportEmulation>();
  protected readonly firstSeenAt = new Map<string, string>();
  protected readonly attaching = new Map<string, Promise<TargetState>>();
  protected readonly attachingSessions = new Map<string, string>();
  /** Tabs whose renderer process died. Cleared when the tab attaches healthily again. */
  protected readonly crashedTargets = new Set<string>();
  /** Tabs a relaunch reopened that have not attached since, by the browser's
   * own ID. Chrome restores only the first few tabs' pages and leaves the
   * rest without a renderer until they are used, which a first attachment
   * would otherwise take for a crash. The value is when a load this driver
   * started stops being waited for; null before one started. */
  protected readonly restoredTargets = new Map<string, number | null>();
  protected readonly targetPhysicalGenerations = new Map<string, string>();
  /**
   * What a tab's ended debugger attachment knew of its document, kept until
   * the tab is attached again. Another extension adding a frame (a password
   * manager's inline menu) ends the attachment without changing the page;
   * when the new attachment finds the same document, it keeps the old
   * authority, so an observation made just before still holds.
   */
  protected readonly endedAttachments = new Map<
    string,
    {
      authorityGeneration: string;
      /** The authority minted when the attachment ended; a later end replaces it. */
      replacedBy: string;
      loaderId: string;
      frameId: string;
      accessibility: CdpAccessibilitySnapshot | null;
      accessibilityBounded: boolean;
      /** The ended attachment's drawn document; the same document has still drawn. */
      inputDrawnDocument?: string;
    }
  >();
  protected connection: BrowserCdpConnection | null = null;
  protected connectionPromise: Promise<BrowserCdpConnection> | null = null;
  protected selectedTargetId: string | null = null;
  protected userAgent = "";
  protected browserProduct = "";
  protected browserUnsubscribe: Array<() => void> = [];
  protected clipboardRevision = 0;
  protected clipboardText = "";
  protected clipboardSource: BrowserClipboardValue["source"] = "empty";
  protected clipboardSourceTargetId: string | null = null;
  protected clipboardUpdatedAt: string | null = null;
  protected readonly externalAuthResults = new Map<
    string,
    { digest: string; result: BrowserExternalAuthResultValue }
  >();
  protected started = false;
  protected readonly preserveHeadlessSessionCookies: boolean;
  protected headlessSessionCookies: HeadlessSessionCookies | null;
  protected readonly targetAutoAttach: boolean;
  protected readonly passkeys: BrowserPasskeyManager | null;
  /** Browser-level auto-attached session per page target (never the state session). */
  protected readonly autoSessions = new Map<string, string>();
  /** Listeners of each auto-attached shared worker session, by session id. */
  protected readonly sharedWorkerSessions = new Map<string, Array<() => void>>();
  /** Page target last brought to the front by this controller, when known. */
  protected frontTargetId: string | null = null;
  /**
   * Tab IDs callers see, keyed by the browser's own target ID, and back. A
   * tab's ID is the browser's ID for it, except for a tab that a relaunched
   * browser reopened: that tab keeps the ID it had before the relaunch
   * (adoptTabIds). Everything inside this driver uses the browser's IDs. Every
   * public method takes tab IDs and returns tab IDs.
   */
  private readonly tabIdsByBrowserId = new Map<string, string>();
  private readonly browserIdsByTabId = new Map<string, string>();
  protected readonly windowParking: BrowserWindowParking | null;

  constructor(options: AgentBrowserDriverOptions) {
    if (
      options.browserContextId !== undefined &&
      (!options.browserContextId ||
        options.targetLifecycle !== "cdp" ||
        options.runner.externalAuth ||
        (options.engine !== undefined && options.engine !== "chromium"))
    ) {
      throw new Error("ephemeral contexts require Chromium CDP lifecycle without external auth");
    }
    this.browserContextId = options.browserContextId;
    this.browserSessionId = options.browserSessionId;
    this.controllerGeneration = options.controllerGeneration;
    this.runner = options.runner;
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomUUID;
    this.physicalGeneration = randomUUID();
    this.engine = options.engine ?? "chromium";
    this.preserveHeadlessSessionCookies = options.preserveHeadlessSessionCookies ?? false;
    if (
      (this.preserveHeadlessSessionCookies || options.headlessSessionCookies) &&
      (this.engine !== "chromium" || (options.targetLifecycle ?? "runner") !== "runner")
    ) {
      throw new Error("Headless cookie state requires its dedicated managed launcher");
    }
    if (options.headlessSessionCookies && !this.preserveHeadlessSessionCookies)
      throw new Error("Headless cookie state requires its verified shell launcher");
    this.headlessSessionCookies = options.headlessSessionCookies
      ? validateHeadlessSessionCookies(options.headlessSessionCookies)
      : null;
    this.targetLifecycle = options.targetLifecycle ?? "runner";
    this.ownedTabs = options.ownedTabs ?? null;
    if (this.ownedTabs?.previous) {
      for (const targetId of this.ownedTabs.previous.created) this.createdTargetIds.add(targetId);
      for (const targetId of this.ownedTabs.previous.closedBlank)
        this.closedBlankTargetIds.add(targetId);
      this.rebindTargetId = this.ownedTabs.previous.selected;
      this.rebindCandidates = [...this.ownedTabs.previous.created].reverse();
    }
    this.navigationCommitTimeoutMs =
      options.navigationCommitTimeoutMs ?? NAVIGATION_COMMIT_TIMEOUT_MS;
    this.tabControl = options.tabControl ?? true;
    this.focusEmulation = options.focusEmulation ?? false;
    this.frameStreaming = options.frameStreaming ?? true;
    this.emulation = hasBrowserEmulation(options.emulation) ? options.emulation : null;
    this.permissionControl = options.permissionControl ?? true;
    this.attachTimeoutMs = options.attachTimeoutMs;
    this.personDialogs = options.personDialogs;
    this.targetAutoAttach = options.targetAutoAttach ?? this.engine === "chromium";
    this.passkeys = options.passkeys ?? null;
    this.userAgentMetadataSource = options.userAgentMetadataSource ?? "chrome_internal";
    this.completeClientHints = options.completeClientHints ?? false;
    this.resolveWorkspaceFiles = options.resolveWorkspaceFiles;
    this.downloadDirectory = options.downloadDirectory
      ? resolvePath(options.downloadDirectory)
      : null;
    this.downloadEvents = options.downloadEvents;
    this.downloadsSavedByPerson = options.downloadsSavedByPerson ?? false;
    this.connect = options.connect ?? (async (endpoint) => await CdpConnection.connect(endpoint));
    this.windowParking =
      options.parkIdleWindowsAfterMs === undefined
        ? null
        : new BrowserWindowParking({
            idleMs: options.parkIdleWindowsAfterMs,
            connection: () => this.connection,
            pageTargetIds: async () => {
              const connection = this.connection;
              if (!connection) return [];
              return visiblePageTargets(await this.targetInfos(connection)).map(
                (target) => target.targetId,
              );
            },
            // Focus emulation keeps every tab rendering as if it were being
            // captured; it is only needed while the browser is in use.
            suspendRendering: async () => await this.setTabFocusEmulation(false),
            resumeRendering: async () => await this.setTabFocusEmulation(true),
            onError: (phase, error) =>
              console.info(
                JSON.stringify({
                  event: "browser.window_parking.failed",
                  browserSessionId: this.browserSessionId,
                  phase,
                  error: errorMessage(error),
                  at: new Date().toISOString(),
                }),
              ),
          });
  }

  /** Keeps this browser's windows presented (not parked) until the returned
   * release is called. A no-op for browsers that never park their windows. */
  async acquirePresence(): Promise<() => void> {
    return this.windowParking ? await this.windowParking.acquire() : () => undefined;
  }

  private async setTabFocusEmulation(enabled: boolean): Promise<void> {
    const connection = this.connection;
    if (!connection || !this.focusEmulation) return;
    const results = await Promise.allSettled(
      [...this.states.values()].map(
        async (state) =>
          await connection.send(
            "Emulation.setFocusEmulationEnabled",
            { enabled },
            { sessionId: state.sessionId, timeoutMs: 2_000 },
          ),
      ),
    );
    // A tab that closed meanwhile refuses the command; nothing is left to do.
    const failure = results.find(
      (result): result is PromiseRejectedResult =>
        result.status === "rejected" && !(result.reason instanceof CdpProtocolError),
    );
    if (failure) throw failure.reason;
  }

  /** Bounded browser liveness probe for the supervisor's recovery path.
   * Renderer stalls and command deadlines do not prove browser loss: replacing
   * a live browser would discard document state that URL restoration cannot recover. */
  async isAvailable(): Promise<boolean> {
    if (!this.started || !this.connection) return false;
    try {
      await this.connection.send("Browser.getVersion", {}, { timeoutMs: 2_000 });
      return true;
    } catch (error) {
      return error instanceof CdpCommandTimeoutError || !(error instanceof CdpTransportError);
    }
  }

  /** Whether the browser answered a bounded probe ("connected"), its
   * connection is gone ("lost"), or it did not answer in time
   * ("unresponsive"), which proves neither. */
  async connectionState(): Promise<"connected" | "lost" | "unresponsive"> {
    if (!this.started || !this.connection) return "lost";
    try {
      await this.connection.send("Browser.getVersion", {}, { timeoutMs: 2_000 });
      return "connected";
    } catch (error) {
      if (error instanceof CdpCommandTimeoutError) return "unresponsive";
      return error instanceof CdpTransportError ? "lost" : "connected";
    }
  }

  protected recordCreatedTarget(targetId: string): void {
    if (!this.ownedTabs) return;
    this.createdTargetIds.add(targetId);
    this.ownedTabsChanged();
  }

  /** Report the tracked tabs to the owner's ledger when they changed. */
  protected ownedTabsChanged(): void {
    const onChange = this.ownedTabs?.onChange;
    if (!onChange) return;
    const tabs: OwnedTabsState = {
      created: [...this.createdTargetIds],
      selected: this.selectedTargetId,
      closedBlank: [...this.closedBlankTargetIds],
    };
    const serialized = JSON.stringify(tabs);
    if (serialized === this.reportedOwnedTabs) return;
    this.reportedOwnedTabs = serialized;
    try {
      onChange(tabs);
    } catch {
      // Recording is the owner's concern; it never fails browser work.
    }
  }

  get requiresExplicitProfileRestore(): boolean {
    return this.preserveHeadlessSessionCookies;
  }

  /** When the most recent JavaScript dialog still waiting for an answer
   * opened (epoch milliseconds), or null when none is. Chrome offers a dialog
   * only to the debugger that was attached when it opened: one attached later
   * can neither see nor answer it, and the page stays blocked. Letting go of
   * the browser now would strand it. */
  openDialogSince(): number | null {
    let newest: number | null = null;
    for (const state of this.states.values()) {
      if (!state.dialog) continue;
      const openedAt = Date.parse(state.dialog.openedAt);
      if (Number.isFinite(openedAt) && (newest === null || openedAt > newest)) newest = openedAt;
    }
    return newest;
  }

  protected failScreencast(state: TargetState, screencast: TargetScreencast, error: Error): void {
    if (state.screencasts.get(screencast.key) !== screencast) return;
    state.screencasts.delete(screencast.key);
    screencast.unsubscribe();
    screencast.fallbackAbort.abort();
    for (const subscription of screencast.subscriptions.values()) subscription.fail(error);
    screencast.subscriptions.clear();
  }

  private failAllScreencasts(state: TargetState, error: Error): void {
    for (const screencast of [...state.screencasts.values()]) {
      this.failScreencast(state, screencast, error);
    }
  }

  protected assertExpectedGenerations(
    command: BrowserActionCommandValue,
    state: TargetState,
  ): void {
    if (command.browserSessionId !== this.browserSessionId) {
      throw new InteractionDefiniteDriverError(
        "resource_not_found",
        "browser command targets another browser session",
      );
    }
    if (command.controllerGeneration !== this.controllerGeneration) {
      throw new InteractionDefiniteDriverError(
        "controller_stale",
        "browser command targets an earlier controller",
      );
    }
    if (command.expectedTargetGeneration !== this.targetGeneration(state.targetId)) {
      throw new InteractionDefiniteDriverError(
        "target_stale",
        "browser command targets an earlier target generation",
      );
    }
    if (command.expectedDocumentGeneration !== state.documentGeneration) {
      throw new InteractionDefiniteDriverError(
        "document_stale",
        "browser command targets an earlier document",
      );
    }
    if (command.expectedFrameId !== state.frameGeneration) {
      throw new InteractionDefiniteDriverError(
        "frame_stale",
        "browser command targets an earlier frame generation",
      );
    }
  }

  protected targetFromInfo(info: TargetInfo, state: TargetState | null): BrowserTargetValue {
    return BrowserTarget.parse({
      id: this.tabIdOf(info.targetId),
      browserSessionId: this.browserSessionId,
      controllerGeneration: this.controllerGeneration,
      targetGeneration: this.targetGeneration(info.targetId),
      documentGeneration: state?.documentGeneration ?? null,
      kind: targetKind(info),
      title: info.title,
      // Chromium can briefly report ":" or an empty main-frame URL during
      // target creation. Use the first absolute URL so an accepted tab create
      // cannot turn into a schema-validation 500.
      url: absoluteTargetUrl(state?.frame.url) ?? absoluteTargetUrl(info.url) ?? "about:blank",
      selected: this.selectedTargetId === info.targetId,
      attached: state !== null,
      createdAt: state?.createdAt ?? this.firstSeen(info.targetId),
    });
  }

  protected targetGeneration(targetId: string): string {
    return generation(
      "target",
      this.browserSessionId,
      this.controllerGeneration,
      this.targetPhysicalGeneration(targetId),
      targetId,
    );
  }

  protected targetPhysicalGeneration(targetId: string): string {
    return this.targetPhysicalGenerations.get(targetId) ?? this.physicalGeneration;
  }

  protected assertCurrentTargetState(state: TargetState): void {
    if (
      this.states.get(state.targetId) !== state ||
      this.targetPhysicalGeneration(state.targetId) !== state.authorityGeneration
    ) {
      throw new AttachmentChangedError();
    }
  }

  protected contextScope(): { browserContextId?: string } {
    return this.browserContextId ? { browserContextId: this.browserContextId } : {};
  }

  protected async targetInfos(connection: BrowserCdpConnection): Promise<TargetInfo[]> {
    const response = await connection.send<{ targetInfos?: unknown }>("Target.getTargets");
    if (!Array.isArray(response.targetInfos))
      throw new Error("CDP returned an invalid target list");
    return response.targetInfos
      .map(normalizeTargetInfo)
      .filter(
        (target) =>
          this.browserContextId === undefined || target.browserContextId === this.browserContextId,
      );
  }

  protected async requireTargetInfo(
    connection: BrowserCdpConnection,
    targetId: string,
  ): Promise<TargetInfo> {
    const info = (await this.targetInfos(connection)).find(
      (candidate) => candidate.targetId === targetId,
    );
    if (!info || !isVisibleTarget(info)) {
      if (!info && this.closedBlankTargetIds.has(targetId))
        throw this.closedBlankTargetError(targetId);
      throw this.missingTargetError(info ? null : targetId);
    }
    return info;
  }

  /** The ID callers know a tab by, from the browser's ID for it. */
  protected tabIdOf(browserTargetId: string): string {
    return this.tabIdsByBrowserId.get(browserTargetId) ?? browserTargetId;
  }

  /** The browser's ID for the tab a caller names. */
  protected browserTargetIdOf(tabId: string): string {
    return this.browserIdsByTabId.get(tabId) ?? tabId;
  }

  /** No open tab has this browser target ID: say why when this driver knows,
   * and how to carry on. */
  protected missingTargetError(browserTargetId: string | null): InteractionDefiniteDriverError {
    return new InteractionDefiniteDriverError(
      "target_not_found",
      goneBrowserTargetMessage(
        browserTargetId ? (this.goneTargets.get(this.tabIdOf(browserTargetId)) ?? null) : null,
      ),
    );
  }

  /** A tab this driver knew closed. A close this driver asked for says so;
   * any other close came from the page or from someone using the browser. */
  protected rememberClosedTarget(targetId: string, byCloseCall = false): void {
    const closing = byCloseCall || this.closingTargetIds.has(targetId);
    const tabId = this.tabIdOf(targetId);
    const existing = this.goneTargets.get(tabId);
    if (existing?.kind === "relaunched") return;
    if (existing && !closing) return;
    if (!closing && !this.firstSeenAt.has(targetId) && !this.states.has(targetId)) return;
    this.rememberGoneTarget(tabId, {
      kind: "closed",
      at: this.timestamp().replace(/\.\d{3}Z$/u, "Z"),
      byCloseCall: closing,
    });
  }

  private rememberGoneTarget(tabId: string, gone: GoneBrowserTarget): void {
    this.reloadedTabs.delete(tabId);
    this.goneTargets.delete(tabId);
    this.goneTargets.set(tabId, gone);
    while (this.goneTargets.size > MAX_GONE_TARGETS) {
      this.goneTargets.delete(this.goneTargets.keys().next().value!);
    }
  }

  /** The notice for an observation of this tab the agent receives, when a
   * relaunch reloaded its page and the agent was not told yet; said once. */
  takeReloadedTabNotice(tabId: string): string | null {
    const reloaded = this.reloadedTabs.get(tabId) ?? null;
    this.reloadedTabs.delete(tabId);
    return reloaded ? reloadedTabNotice(reloaded) : null;
  }

  /**
   * Give tabs the IDs they had before: each pair names a tab ID callers
   * already hold and the browser's ID for the open tab it now names. A pair
   * is skipped when either side already belongs to another tab, so one tab
   * never has two IDs and one ID never names two tabs.
   */
  adoptTabIds(tabs: ReadonlyArray<{ tabId: string; browserTargetId: string }>): void {
    for (const { tabId, browserTargetId } of tabs) {
      if (tabId === browserTargetId) continue;
      if (this.tabIdsByBrowserId.has(browserTargetId) || this.browserIdsByTabId.has(tabId))
        continue;
      // The ID names an open tab of its own (never true of IDs this driver
      // has not seen, as browser target IDs are unique).
      if (this.firstSeenAt.has(tabId) || this.states.has(tabId)) continue;
      this.tabIdsByBrowserId.set(browserTargetId, tabId);
      this.browserIdsByTabId.set(tabId, browserTargetId);
      this.goneTargets.delete(tabId);
    }
  }

  /** The tab IDs this driver gave tabs other than the browser's own IDs for
   * them (adoptTabIds), for a later controller on the same browser. Tabs
   * known to be closed are left out. */
  adoptedTabIds(): Array<{ tabId: string; browserTargetId: string }> {
    return [...this.tabIdsByBrowserId]
      .filter(([, tabId]) => !this.goneTargets.has(tabId))
      .map(([browserTargetId, tabId]) => ({ tabId, browserTargetId }));
  }

  /** These tabs are ones the browser reopened from its last session. One the
   * browser has not loaded yet has no page process until it is shown, so its
   * first use loads its page, as showing it would, instead of reporting it
   * as crashed. Tabs already in use are left alone. */
  noteRestoredTargets(targetIds: readonly string[]): void {
    for (const targetId of targetIds) {
      if (!this.states.has(targetId)) this.restoredTargets.set(targetId, null);
    }
  }

  /** The browser this driver runs replaced an earlier one and reopened its
   * tabs. Each reopened tab keeps its earlier ID; a call naming an earlier tab
   * that no reopened tab shows learns why it is gone, and the first result
   * about a reopened tab says that its page reloaded. */
  noteRelaunchedTabs(relaunched: BrowserRelaunchedTabs): void {
    this.restoredTargets.clear();
    this.noteRestoredTargets(
      relaunched.restoredTargetIds ??
        relaunched.tabs.flatMap((tab) => (tab.replacementId ? [tab.replacementId] : [])),
    );
    this.adoptTabIds(
      relaunched.tabs.flatMap((tab) =>
        tab.replacementId ? [{ tabId: tab.targetId, browserTargetId: tab.replacementId }] : [],
      ),
    );
    const reloaded: ReloadedBrowserTab = {
      reason: relaunched.reason,
      ...(relaunched.idleReleaseMinutes !== undefined
        ? { idleReleaseMinutes: relaunched.idleReleaseMinutes }
        : {}),
    };
    for (const tab of relaunched.tabs) {
      if (this.browserIdsByTabId.has(tab.targetId)) {
        // Reopened under its earlier ID: the same page, loaded again.
        if (this.browserIdsByTabId.get(tab.targetId) === tab.replacementId) {
          this.reloadedTabs.set(tab.targetId, reloaded);
        }
        continue;
      }
      this.rememberGoneTarget(tab.targetId, {
        kind: "relaunched",
        reason: relaunched.reason,
        ...(relaunched.idleReleaseMinutes !== undefined
          ? { idleReleaseMinutes: relaunched.idleReleaseMinutes }
          : {}),
      });
    }
  }

  /** The session closed its own empty tab when it last let go of the
   * person's browser: say so, and where to continue. */
  protected closedBlankTargetError(targetId: string): InteractionDefiniteDriverError {
    const current = this.selectedTargetId ? this.tabIdOf(this.selectedTargetId) : null;
    return new InteractionDefiniteDriverError(
      "target_not_found",
      `browser target does not exist: this session closed this empty tab after it stopped using it${current && current !== targetId ? `; its current tab is ${current}` : ""}`,
    );
  }

  protected removeState(targetId: string, preserveFirstSeen = false): void {
    // A closed or destroyed tab is gone; a crashed one that we only detached from stays marked.
    if (!preserveFirstSeen) this.crashedTargets.delete(targetId);
    const state = this.states.get(targetId);
    if (!state) return;
    this.failAllScreencasts(state, new CdpTransportError("browser target closed"));
    for (const unsubscribe of state.unsubscribe) unsubscribe();
    for (const oopif of state.oopifs.values()) {
      for (const stop of oopif.unsubscribe.splice(0)) stop();
    }
    for (const worker of state.workers.values()) {
      for (const stop of worker.unsubscribe.splice(0)) stop();
    }
    state.workers.clear();
    this.states.delete(targetId);
    if (!preserveFirstSeen) {
      this.firstSeenAt.delete(targetId);
      this.targetViewports.delete(targetId);
      this.endedAttachments.delete(targetId);
      this.restoredTargets.delete(targetId);
    }
  }

  protected firstSeen(targetId: string): string {
    const existing = this.firstSeenAt.get(targetId);
    if (existing) return existing;
    const createdAt = this.timestamp();
    this.firstSeenAt.set(targetId, createdAt);
    return createdAt;
  }

  protected timestamp(): string {
    return this.now().toISOString();
  }
}

/** Console messages, failed requests and exceptions a page reported. @internal */
class BrowserPageDiagnostics extends BrowserDriverState {
  /**
   * Keeps the tab's request ledger from one session's Network domain: the
   * page's, or a cross-origin iframe's. Such a frame's document request starts
   * on its parent's session and ends on the frame's own, so every session of
   * a tab shares one ledger keyed by request id. Failed requests are reported
   * from the page session only, as before frames were tracked.
   */
  protected trackNetwork(
    connection: BrowserCdpConnection,
    state: TargetState,
    sessionId: string,
    page: boolean,
  ): Array<() => void> {
    const counted = (request: TrackedRequest | undefined) =>
      request === undefined || (!request.ignored && !request.stream);
    return [
      connection.on(
        "Network.requestWillBeSent",
        (event) => {
          const requestId = stringField(event.params, "requestId");
          const now = Date.now();
          let tracked: TrackedRequest | undefined;
          if (requestId) {
            if (state.inflightRequests.size >= 10_000 && !state.inflightRequests.has(requestId)) {
              state.networkTrackingOverflow = true;
            } else {
              state.inflightRequests.add(requestId);
            }
            const request = isRecord(event.params.request) ? event.params.request : {};
            const initiator = isRecord(event.params.initiator) ? event.params.initiator : {};
            const type = stringField(event.params, "type");
            const url = boundedUrlField(request.url) ?? "about:blank";
            // Chrome fetches the page's icon (/favicon.ico or a declared
            // <link rel=icon>) by itself, reported as type Other with an
            // "other" initiator. A missing icon is not a page failure and,
            // being on almost every site, would otherwise show as a failed
            // request in every observation.
            const browserInitiated = type === "Other" && initiator.type === "other";
            tracked = {
              method: boundedMethod(request.method),
              url,
              loaderId: stringField(event.params, "loaderId"),
              browserInitiated,
              stream: type === "EventSource",
              ignored: requestIgnoredForIdle(type, url, browserInitiated),
              type,
              frameId: stringField(event.params, "frameId"),
              sessionId,
              // A redirect is the same request continuing under the same id.
              startedAt: state.requests.get(requestId)?.startedAt ?? now,
              respondedAt: null,
              dataAt: null,
            };
            state.requests.set(requestId, tracked);
            boundMap(state.requests, 10_000);
          }
          state.networkActivitySequence += 1;
          if (counted(tracked)) state.lastNetworkActivityAt = now;
        },
        sessionId,
      ),
      connection.on(
        "Network.loadingFinished",
        (event) => {
          const requestId = stringField(event.params, "requestId");
          const request = requestId ? state.requests.get(requestId) : undefined;
          if (requestId) {
            state.inflightRequests.delete(requestId);
            state.failedRequests.delete(requestId);
            state.requests.delete(requestId);
          }
          state.networkActivitySequence += 1;
          if (counted(request)) state.lastNetworkActivityAt = Date.now();
          // Listed after its bookkeeping, which must happen whatever this does.
          if (request) this.recordFinishedRequest(state, request, null);
        },
        sessionId,
      ),
      connection.on(
        "Network.loadingFailed",
        (event) => {
          const requestId = stringField(event.params, "requestId");
          const request = requestId ? state.requests.get(requestId) : undefined;
          if (requestId) {
            state.inflightRequests.delete(requestId);
            // A document request's id is its navigation's loader id. One the
            // browser cancelled (a newer navigation took over) never commits.
            if (
              page &&
              event.params.type === "Document" &&
              (event.params.canceled === true || event.params.errorText === "net::ERR_ABORTED")
            ) {
              state.abandonedLoaders.push(requestId);
              if (state.abandonedLoaders.length > COMMITTED_LOADER_HISTORY)
                state.abandonedLoaders.shift();
            }
            if (
              page &&
              // A request the tab never saw start is not one the page made:
              // Chrome's inspector re-reads a document or stylesheet from its
              // cache only (after CSS.enable, during a full-page capture), and
              // a no-store one fails with ERR_CACHE_MISS. It has no URL to
              // report either.
              request !== undefined &&
              event.params.canceled !== true &&
              event.params.errorText !== "net::ERR_ABORTED"
            ) {
              this.recordFailedRequest(state, requestId, {
                message:
                  boundedTextField(event.params.errorText, 8_192) ?? "Network request failed",
              });
            }
            state.failedRequests.delete(requestId);
            state.requests.delete(requestId);
          }
          state.networkActivitySequence += 1;
          if (counted(request)) state.lastNetworkActivityAt = Date.now();
          // Listed after its bookkeeping, which must happen whatever this does.
          if (request) {
            this.recordFinishedRequest(state, request, {
              text: boundedTextField(event.params.errorText, 8_192) ?? "Network request failed",
              cancelled:
                event.params.canceled === true || event.params.errorText === "net::ERR_ABORTED",
            });
          }
        },
        sessionId,
      ),
      connection.on(
        "Network.responseReceived",
        (event) => {
          const requestId = stringField(event.params, "requestId");
          const response = isRecord(event.params.response) ? event.params.response : null;
          const request = requestId ? state.requests.get(requestId) : undefined;
          if (request) request.respondedAt = Date.now();
          if (request && typeof response?.status === "number") {
            request.status = Math.trunc(response.status);
          }
          if (
            request &&
            typeof response?.mimeType === "string" &&
            STREAMING_MIME_TYPES.has(response.mimeType.split(";")[0]!.trim().toLowerCase())
          ) {
            request.stream = true;
          }
          if (page && requestId && typeof response?.status === "number" && response.status >= 400) {
            this.recordFailedRequest(state, requestId, {
              message: `HTTP ${Math.trunc(response.status)}`,
              status: Math.trunc(response.status),
              url: boundedUrlField(response.url),
            });
          }
        },
        sessionId,
      ),
      connection.on(
        "Network.dataReceived",
        (event) => {
          const requestId = stringField(event.params, "requestId");
          const request = requestId ? state.requests.get(requestId) : undefined;
          if (request) request.dataAt = Date.now();
        },
        sessionId,
      ),
    ];
  }

  /**
   * A shared worker belongs to no single tab, yet a page's request for its
   * script starts on the page's session and finishes on the worker's. Settle
   * such requests in whichever tab's ledger holds them; the worker's own
   * requests are not any tab's loading.
   */
  protected finishPageRequests(
    connection: BrowserCdpConnection,
    sessionId: string,
  ): Array<() => void> {
    const holders = (event: { params: Record<string, unknown> }) => {
      const requestId = stringField(event.params, "requestId");
      if (!requestId) return [];
      return [...this.states.values()].flatMap((state) => {
        const request = state.requests.get(requestId);
        return request ? [{ state, requestId, request }] : [];
      });
    };
    const finish = (event: { params: Record<string, unknown> }) => {
      for (const { state, requestId, request } of holders(event)) {
        state.inflightRequests.delete(requestId);
        state.failedRequests.delete(requestId);
        state.requests.delete(requestId);
        state.networkActivitySequence += 1;
        if (!request.ignored && !request.stream) state.lastNetworkActivityAt = Date.now();
      }
    };
    return [
      connection.on(
        "Network.responseReceived",
        (event) => {
          for (const { request } of holders(event)) request.respondedAt = Date.now();
        },
        sessionId,
      ),
      connection.on(
        "Network.dataReceived",
        (event) => {
          for (const { request } of holders(event)) request.dataAt = Date.now();
        },
        sessionId,
      ),
      connection.on("Network.loadingFinished", finish, sessionId),
      connection.on("Network.loadingFailed", finish, sessionId),
    ];
  }

  /** A cross-origin iframe's document request started on its parent's session.
   * Once the frame has stopped loading, or is gone, it can no longer be loading
   * however the frame's own session reported it. */
  protected finishFrameDocuments(state: TargetState, frameIds: ReadonlySet<string>): void {
    for (const requestId of [...state.inflightRequests]) {
      const request = state.requests.get(requestId);
      if (request?.type !== "Document" || !request.frameId || !frameIds.has(request.frameId))
        continue;
      state.inflightRequests.delete(requestId);
      state.requests.delete(requestId);
      state.lastNetworkActivityAt = Date.now();
    }
  }

  private recordFailedRequest(
    state: TargetState,
    requestId: string,
    details: { message: string; status?: number; url?: string | null },
  ): void {
    if (state.failedRequests.has(requestId)) return;
    const request = state.requests.get(requestId);
    if (request?.browserInitiated) return;
    state.failedRequests.add(requestId);
    state.diagnostics.failedRequestCount += 1;
    this.appendDiagnostic(state, {
      kind: "failed_request",
      level: "error",
      message: details.message,
      url: details.url ?? request?.url ?? null,
      method: request?.method ?? null,
      status: details.status ?? null,
      filename: null,
    });
  }

  /** Remember one of the tab's requests as it ends, for a caller that lists
   * the tab's requests: with its status and any network error that ended it.
   * A page that stops reading a response, or never reads it, cancels it after
   * its status arrived; that request still got its answer. Runs inside a
   * network event handler, so a request it cannot describe is left out
   * rather than thrown. */
  private recordFinishedRequest(
    state: TargetState,
    request: TrackedRequest,
    networkError: { text: string; cancelled: boolean } | null,
  ): void {
    if (request.browserInitiated || !LISTED_REQUEST_TYPES.has(request.type ?? "Other")) return;
    const status =
      request.status !== undefined && request.status >= 100 && request.status <= 999
        ? request.status
        : null;
    const failed =
      (status !== null && status >= 400) ||
      (networkError !== null && (status === null || !networkError.cancelled));
    const outcome =
      status === null
        ? (networkError?.text ?? "Finished")
        : networkError === null
          ? `HTTP ${status}`
          : `HTTP ${status}, then ${networkError.text}`;
    const suffix = request.type ? ` (${request.type})` : "";
    // The error text alone may fill the message's whole length.
    const message = `${outcome.slice(0, MAX_DIAGNOSTIC_MESSAGE - suffix.length)}${suffix}`;
    const parsed = BrowserDiagnosticEntry.safeParse({
      kind: "request",
      level: failed ? "error" : "info",
      message,
      url: request.url,
      method: request.method,
      status,
      filename: null,
      sequence: state.diagnosticSequence + 1,
      occurredAt: this.timestamp(),
    });
    if (!parsed.success) return;
    state.diagnosticSequence = parsed.data.sequence;
    state.requestEntries.push(parsed.data);
    if (state.requestEntries.length > REQUEST_DIAGNOSTIC_HISTORY) {
      const dropped = state.requestEntries.splice(
        0,
        state.requestEntries.length - REQUEST_DIAGNOSTIC_HISTORY,
      );
      state.droppedRequestSequence = dropped.at(-1)!.sequence;
    }
  }

  /** Record one Runtime console message or uncaught exception for the tab.
   * A replayed message carries when it was logged; a live one happened now. */
  protected appendRuntimeDiagnostic(
    state: TargetState,
    kind: "console" | "page_error",
    params: Record<string, unknown>,
    occurredAt?: string,
  ): void {
    if (kind === "console") {
      const level = consoleLevel(params.type);
      if (level === "error") state.diagnostics.consoleErrorCount += 1;
      this.appendDiagnostic(
        state,
        {
          kind: "console",
          level,
          message: consoleMessage(params.args),
          url: null,
          method: null,
          status: null,
          filename: null,
        },
        occurredAt,
      );
    } else {
      state.diagnostics.pageErrorCount += 1;
      const details = isRecord(params.exceptionDetails) ? params.exceptionDetails : {};
      this.appendDiagnostic(
        state,
        {
          kind: "page_error",
          level: "error",
          message: exceptionMessage(details),
          url: boundedUrlField(details.url),
          method: null,
          status: null,
          filename: null,
        },
        occurredAt,
      );
    }
  }

  protected appendDiagnostic(
    state: TargetState,
    entry: Omit<BrowserDiagnosticEntry, "sequence" | "occurredAt">,
    occurredAt: string = this.timestamp(),
  ): void {
    const parsed = BrowserDiagnosticEntry.parse({
      ...entry,
      sequence: ++state.diagnosticSequence,
      occurredAt,
    });
    state.diagnosticEntries.push(parsed);
    if (state.diagnosticEntries.length > INTERACTION_MAX_DIAGNOSTIC_ENTRIES) {
      const dropped = state.diagnosticEntries.splice(
        0,
        state.diagnosticEntries.length - INTERACTION_MAX_DIAGNOSTIC_ENTRIES,
      );
      state.droppedDiagnosticSequence = dropped.at(-1)!.sequence;
    }
  }
}

/** The browser connection and the User-Agent, Client Hints and emulation settings every page and worker sees. @internal */
class BrowserConnection extends BrowserPageDiagnostics {
  protected async ensureConnection(): Promise<BrowserCdpConnection> {
    const connection = await this.openConnection();
    const budget = actionBudget.getStore();
    const budgeted = budget?.active ? budgetedConnection(connection, budget) : connection;
    const scope = dialogWork.getStore();
    return scope ? dialogScopedConnection(budgeted, scope) : budgeted;
  }

  private async openConnection(): Promise<BrowserCdpConnection> {
    if (this.connection) return this.connection;
    if (this.connectionPromise) return await this.connectionPromise;
    this.connectionPromise = (async () => {
      const result = await this.runner.run<{ cdpUrl?: unknown }>(["get", "cdp-url"]);
      if (typeof result.cdpUrl !== "string") {
        throw new Error("managed browser did not expose its private CDP endpoint");
      }
      const connection = await this.connect(result.cdpUrl);
      this.connectionEndpoint = result.cdpUrl;
      connection.onDroppedMessage?.((message) => {
        // Counted and named, never its content: an event the connection could
        // not take is lost, but the connection and its tabs carry on.
        console.error(
          JSON.stringify({
            service: "opengeni-browserd",
            event: "cdp_message_dropped",
            ...(message.method ? { method: message.method } : {}),
            reason: message.reason,
            bytes: message.bytes,
          }),
        );
      });
      if (this.runner.reattachedOwnedProcess) {
        try {
          await assertOwnedCdpProcess(connection, this.runner.reattachedOwnedProcess);
        } catch (error) {
          connection.close();
          throw error;
        }
      }
      const version = await connection.send<{
        product?: unknown;
        userAgent?: unknown;
      }>("Browser.getVersion");
      this.browserProduct = typeof version.product === "string" ? version.product : "";
      this.userAgent = typeof version.userAgent === "string" ? version.userAgent : "";
      if (this.runner.proxyCredentials) {
        this.browserUnsubscribe.push(
          ...(await answerProxyChallenges(connection, this.runner.proxyCredentials)),
        );
      }
      this.presentedUserAgent = this.completeClientHints
        ? await this.loadPresentedUserAgent(connection)
        : null;
      if (this.downloadDirectory) {
        await connection.send("Browser.setDownloadBehavior", {
          ...this.contextScope(),
          // Chromium names each file as in any downloads folder, so its
          // Downloads page shows the real name and opens it by type.
          behavior: "allow",
          downloadPath: this.downloadDirectory,
          eventsEnabled: true,
        });
      }
      if (this.emulation?.geolocation) {
        await connection.send("Browser.grantPermissions", {
          ...this.contextScope(),
          permissions: ["geolocation"],
        });
      }
      await connection.send("Target.setDiscoverTargets", { discover: true });
      this.browserUnsubscribe.push(
        connection.on("Target.targetDestroyed", (event) => {
          if (typeof event.params.targetId !== "string") return;
          this.rememberClosedTarget(event.params.targetId);
          this.removeState(event.params.targetId);
        }),
        connection.on("Target.detachedFromTarget", (event) => {
          const sessionId = event.params.sessionId;
          if (typeof sessionId !== "string") return;
          const targetId =
            typeof event.params.targetId === "string"
              ? event.params.targetId
              : ([...this.states.values()].find((state) => state.sessionId === sessionId)
                  ?.targetId ??
                [...this.attachingSessions].find(([, attached]) => attached === sessionId)?.[0]);
          if (
            !targetId ||
            (this.states.get(targetId)?.sessionId !== sessionId &&
              this.attachingSessions.get(targetId) !== sessionId)
          )
            return;
          // Commands and controls of the ended attachment never reach a new
          // one, even when the tab, loader and frame ids are unchanged. Other
          // tabs keep their authority. A new attachment that finds the same
          // document takes the ended one's authority back (attachTarget).
          const replaced = this.targetPhysicalGeneration(targetId);
          const replacedBy = randomUUID();
          const ended = this.states.get(targetId);
          const earlier = this.endedAttachments.get(targetId);
          if (ended?.sessionId === sessionId) {
            this.endedAttachments.set(targetId, {
              authorityGeneration: ended.authorityGeneration,
              replacedBy,
              loaderId: ended.frame.loaderId,
              frameId: ended.frame.id,
              accessibility: ended.accessibility,
              accessibilityBounded: ended.accessibilityBounded,
              ...(ended.inputDrawnDocument !== undefined
                ? { inputDrawnDocument: ended.inputDrawnDocument }
                : {}),
            });
          } else if (earlier?.replacedBy === replaced) {
            // An attachment that ended before it was ready knew nothing new.
            this.endedAttachments.set(targetId, { ...earlier, replacedBy });
          } else {
            this.endedAttachments.delete(targetId);
          }
          this.targetPhysicalGenerations.set(targetId, replacedBy);
          this.attachingSessions.delete(targetId);
          this.removeState(targetId, true);
        }),
        connection.on("Browser.downloadWillBegin", (event) => {
          const frameId = typeof event.params.frameId === "string" ? event.params.frameId : null;
          const state = [...this.states.values()].find(
            (candidate) => candidate.frame.id === frameId,
          );
          // Browser download events are process-wide. Unknown frames must not
          // become downloads belonging to another context, nor, in the
          // person's own browser, to this session.
          if ((this.browserContextId || this.downloadsSavedByPerson) && !state) return;
          if (this.downloadEvents) {
            const guid = typeof event.params.guid === "string" ? event.params.guid : "";
            if (this.browserContextId || this.downloadsSavedByPerson) this.ownedDownloads.add(guid);
            const suggestedFilename =
              typeof event.params.suggestedFilename === "string"
                ? event.params.suggestedFilename
                : "download";
            void this.downloadEvents
              .begin({
                guid,
                targetId: state ? this.tabIdOf(state.targetId) : null,
                suggestedFilename,
              })
              .catch(() => undefined);
          }
          if (state) {
            state.diagnostics.downloadCount += 1;
            this.appendDiagnostic(state, {
              kind: "download",
              level: "info",
              message: "Browser download started",
              url: boundedUrlField(event.params.url),
              method: null,
              status: null,
              filename: boundedTextField(event.params.suggestedFilename, 4_096),
            });
          }
        }),
        connection.on("Browser.downloadProgress", (event) => {
          if (!this.downloadEvents) return;
          const guid = typeof event.params.guid === "string" ? event.params.guid : "";
          if (
            (this.browserContextId || this.downloadsSavedByPerson) &&
            !this.ownedDownloads.has(guid)
          )
            return;
          const state = event.params.state;
          if (state !== "inProgress" && state !== "completed" && state !== "canceled") return;
          const receivedBytes = event.params.receivedBytes;
          const totalBytes = event.params.totalBytes;
          const filePath =
            state === "completed" && typeof event.params.filePath === "string"
              ? event.params.filePath
              : null;
          if (typeof receivedBytes !== "number" || !Number.isSafeInteger(receivedBytes)) return;
          if (
            totalBytes !== undefined &&
            (typeof totalBytes !== "number" || !Number.isSafeInteger(totalBytes))
          ) {
            return;
          }
          void this.downloadEvents
            .progress({
              guid,
              state,
              receivedBytes,
              totalBytes: typeof totalBytes === "number" ? totalBytes : null,
              ...(this.downloadsSavedByPerson
                ? state === "completed"
                  ? { personFilePath: filePath }
                  : {}
                : { filePath }),
              // Browser events and replies share this connection in order, so
              // a reply proves every earlier download event was delivered.
              ...(state === "completed" && !this.downloadsSavedByPerson
                ? {
                    eventBarrier: () => connection.send("Browser.getVersion").then(() => undefined),
                  }
                : {}),
            })
            .then(async ({ cancelReason }) => {
              if (state !== "inProgress") this.ownedDownloads.delete(guid);
              if (!cancelReason) return;
              // The person's download is theirs to keep; only this session's
              // copy is refused, and the store kept none.
              if (this.downloadsSavedByPerson) {
                await this.downloadEvents?.reject(guid, cancelReason, "confirmed");
                return;
              }
              const cancelled = await connection
                .send("Browser.cancelDownload", { guid, ...this.contextScope() })
                .then(
                  () => true,
                  () => false,
                );
              await this.downloadEvents?.reject(
                guid,
                cancelReason,
                cancelled ? "confirmed" : "uncertain",
              );
            })
            .catch(() => undefined);
        }),
      );
      if (this.targetAutoAttach) await this.enableTargetAutoAttach(connection);
      this.connection = connection;
      return connection;
    })();
    try {
      return await this.connectionPromise;
    } catch (error) {
      this.connectionPromise = null;
      throw error;
    }
  }

  /**
   * Attach every page target in this controller's context as Chromium creates
   * it, including window.open popups, while it is paused before its first
   * script. Each gets its passkey authenticator and presented User-Agent, then
   * resumes. These sessions only host per-target setup; actions keep their own
   * lazily attached session. Shared workers always attach the same way, so a
   * page's request for a shared worker's script, which finishes only on the
   * worker's own session, counts as finished. Service workers attach only
   * when the presented User-Agent must reach them.
   */
  private async enableTargetAutoAttach(connection: BrowserCdpConnection): Promise<void> {
    const unsubscribe = [
      connection.on("Target.attachedToTarget", (event) => {
        // Child sessions (cross-origin iframes) belong to their page session.
        if (event.sessionId !== null) return;
        void this.onTargetAutoAttached(connection, event.params);
      }),
      connection.on("Target.detachedFromTarget", (event) => {
        const sessionId = event.params.sessionId;
        if (event.sessionId !== null || typeof sessionId !== "string") return;
        for (const [targetId, autoSession] of this.autoSessions) {
          if (autoSession === sessionId) this.autoSessions.delete(targetId);
        }
        for (const stop of this.sharedWorkerSessions.get(sessionId) ?? []) stop();
        this.sharedWorkerSessions.delete(sessionId);
        this.forgetPresentationSession(sessionId);
        this.passkeys?.detachSession(sessionId);
      }),
      connection.on("Target.targetDestroyed", (event) => {
        if (event.params.targetId === this.frontTargetId) this.frontTargetId = null;
      }),
    ];
    this.browserUnsubscribe.push(...unsubscribe);
    try {
      await connection.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        // Shared and service workers take no User-Agent from any page; they
        // present it only through their own attachment. Shared workers attach
        // in any case: a page's request for one's script finishes only on the
        // worker's own session.
        filter: this.presentedUserAgent
          ? [{ type: "page" }, { type: "shared_worker" }, { type: "service_worker" }]
          : [{ type: "page" }, { type: "shared_worker" }],
      });
    } catch (error) {
      if (error instanceof CdpTransportError) throw error;
      // Engines without browser-level auto-attach keep lazy per-target attachment.
      for (const stop of unsubscribe) stop();
    }
  }

  private async onTargetAutoAttached(
    connection: BrowserCdpConnection,
    params: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = params.sessionId;
    if (typeof sessionId !== "string") return;
    let info: TargetInfo;
    try {
      info = normalizeTargetInfo(params.targetInfo);
    } catch {
      return;
    }
    const waiting = params.waitingForDebugger === true;
    const resume = async () => {
      if (!waiting) return;
      await connection
        .send("Runtime.runIfWaitingForDebugger", {}, { sessionId, timeoutMs: 5_000 })
        .catch(() => undefined);
    };
    const worker = info.type === "shared_worker" || info.type === "service_worker";
    // The filter means every other attachment is our own explicit
    // Target.attachToTarget (for example the hidden metadata target, which
    // Chromium reports as "other"). That session belongs to its caller.
    if (info.type !== "page" && !worker) return;
    if (this.browserContextId !== undefined && info.browserContextId !== this.browserContextId) {
      // Another controller's context: never hold it.
      await resume();
      await connection
        .send("Target.detachFromTarget", { sessionId }, { timeoutMs: 5_000 })
        .catch(() => undefined);
      return;
    }
    if (worker) {
      // The worker keeps this session, and with it the override, for its
      // lifetime. Send both at once: a worker waiting for its debugger
      // answers the override only after it resumes.
      const presented = this.presentedUserAgentOverride();
      if (info.type === "shared_worker" && !this.sharedWorkerSessions.has(sessionId))
        this.sharedWorkerSessions.set(sessionId, this.finishPageRequests(connection, sessionId));
      await Promise.all([
        presented
          ? connection
              .send("Network.setUserAgentOverride", presented, { sessionId, timeoutMs: 5_000 })
              .catch(() => undefined)
          : undefined,
        info.type === "shared_worker"
          ? connection
              .send("Network.enable", {}, { sessionId, timeoutMs: 5_000 })
              .catch(() => undefined)
          : undefined,
        resume(),
      ]);
      return;
    }
    // Our own explicit Target.attachToTarget also reports an attachment. The
    // auto-attached session always arrives first; keep exactly one per target
    // (Chromium allows one internal virtual authenticator per target).
    if (this.autoSessions.has(info.targetId)) {
      await resume();
      return;
    }
    this.autoSessions.set(info.targetId, sessionId);
    // A new tab or popup may have taken the front.
    if (waiting) this.frontTargetId = null;
    try {
      await Promise.all([
        this.presentUserAgent(connection, sessionId, null),
        this.passkeys?.attachTarget(connection, { targetId: info.targetId, sessionId }),
      ]);
    } finally {
      await resume();
    }
  }

  /** The User-Agent override every scope gets: the completed Client Hints,
   * with the emulated locale's Accept-Language. */
  private presentedUserAgentOverride(): Record<string, unknown> | null {
    if (!this.presentedUserAgent) return null;
    const locale = this.emulation?.locale;
    return { ...this.presentedUserAgent, ...(locale ? { acceptLanguage: locale } : {}) };
  }

  /**
   * Present the completed User-Agent on an auto-attached page or frame
   * session, and on each cross-origin frame it hosts, nested ones included,
   * before that frame runs its first script. Same-origin frames and dedicated
   * workers inherit it from their document. A cross-origin frame shares its
   * page's virtual authenticator, so with passkeys it also gets the page's
   * passkey autofill withdrawal. Never fails the attachment: a target that
   * closed meanwhile simply needs nothing.
   */
  private async presentUserAgent(
    connection: BrowserCdpConnection,
    sessionId: string,
    parent: string | null,
    frame = false,
  ): Promise<void> {
    const presented = this.presentedUserAgentOverride();
    if ((!presented && !this.passkeys) || this.presentationSessions.has(sessionId)) return;
    this.presentationSessions.set(sessionId, {
      parent,
      stop: [
        connection.on(
          "Target.attachedToTarget",
          (event) => void this.onPresentationFrameAttached(connection, sessionId, event.params),
          sessionId,
        ),
        connection.on(
          "Target.detachedFromTarget",
          (event) => {
            if (typeof event.params.sessionId === "string")
              this.forgetPresentationSession(event.params.sessionId);
          },
          sessionId,
        ),
      ],
    });
    // A frame waiting for its debugger answers the withdrawal only once it
    // runs (see withdrawAutofill), so it is sent now and not awaited.
    if (frame) void this.passkeys?.withdrawAutofill(connection, sessionId);
    await Promise.all([
      presented
        ? connection
            .send("Emulation.setUserAgentOverride", presented, { sessionId, timeoutMs: 5_000 })
            .catch(() => undefined)
        : undefined,
      connection
        .send(
          "Target.setAutoAttach",
          {
            autoAttach: true,
            waitForDebuggerOnStart: true,
            flatten: true,
            // Chromium holds this page's dedicated workers before their
            // first script too, filtered or not; attach them only to resume.
            filter: [{ type: "iframe" }, { type: "worker" }],
          },
          { sessionId, timeoutMs: 5_000 },
        )
        .catch(() => undefined),
    ]);
  }

  private async onPresentationFrameAttached(
    connection: BrowserCdpConnection,
    parentSessionId: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = params.sessionId;
    if (typeof sessionId !== "string") return;
    const frame = (params.targetInfo as { type?: unknown } | undefined)?.type === "iframe";
    try {
      await this.presentUserAgent(connection, sessionId, parentSessionId, frame);
    } finally {
      if (params.waitingForDebugger === true)
        await connection
          .send("Runtime.runIfWaitingForDebugger", {}, { sessionId, timeoutMs: 5_000 })
          .catch(() => undefined);
    }
  }

  private forgetPresentationSession(sessionId: string): void {
    const entry = this.presentationSessions.get(sessionId);
    if (!entry) return;
    this.presentationSessions.delete(sessionId);
    for (const stop of entry.stop) stop();
    // Nested frames went with their parent session.
    for (const [child, nested] of [...this.presentationSessions]) {
      if (nested.parent === sessionId) this.forgetPresentationSession(child);
    }
  }

  protected forgetAutoAttachments(): void {
    this.autoSessions.clear();
    for (const stop of [...this.sharedWorkerSessions.values()].flat()) stop();
    this.sharedWorkerSessions.clear();
    for (const sessionId of [...this.presentationSessions.keys()])
      this.forgetPresentationSession(sessionId);
    this.frontTargetId = null;
    if (this.connection) this.passkeys?.detachConnection(this.connection);
  }

  protected async applyEmulation(
    connection: BrowserCdpConnection,
    sessionId: string,
  ): Promise<void> {
    if (this.focusEmulation) {
      // Hidden pages otherwise pause animation callbacks when no viewer is
      // capturing them. This target-local DevTools override keeps them active
      // without activating a tab or taking the desktop's foreground seat.
      // Chrome also holds each mouse event sent to a hidden page for about
      // five seconds before acknowledging it.
      // Chromium clears the override when this attachment disconnects.
      try {
        await connection.send(
          "Emulation.setFocusEmulationEnabled",
          { enabled: true },
          { sessionId },
        );
      } catch (error) {
        // A connected Chrome extension released before it admitted this
        // method rejects it; the page still works, only slower.
        if (!(error instanceof CdpProtocolError)) throw error;
        this.focusEmulation = false;
      }
    }
    if (this.presentedUserAgent && !this.emulation?.locale) {
      // The auto-attached session already presents it; this attachment holds
      // it too, so a page attached without one still presents it.
      await connection.send("Emulation.setUserAgentOverride", this.presentedUserAgent, {
        sessionId,
      });
    }
    if (!this.emulation) return;
    if (this.emulation.locale) {
      if (!this.userAgent) {
        throw new Error("browser did not expose a user agent for locale emulation");
      }
      const userAgentMetadata = await this.normalUserAgentMetadata(connection, sessionId);
      await this.applyInheritedStringOverride({
        connection,
        sessionId,
        method: "Emulation.setLocaleOverride",
        params: { locale: this.emulation.locale },
        expression: "Intl.DateTimeFormat().resolvedOptions().locale",
        expected: this.emulation.locale,
        normalize: normalizeLocale,
      });
      await connection.send(
        "Emulation.setUserAgentOverride",
        {
          userAgent: this.userAgent,
          acceptLanguage: this.emulation.locale,
          userAgentMetadata,
        },
        { sessionId },
      );
    }
    if (this.emulation.timezone) {
      await this.applyInheritedStringOverride({
        connection,
        sessionId,
        method: "Emulation.setTimezoneOverride",
        params: { timezoneId: this.emulation.timezone },
        expression: "Intl.DateTimeFormat().resolvedOptions().timeZone",
        expected: this.emulation.timezone,
        normalize: (value) => value,
      });
    }
    if (this.emulation.geolocation) {
      await connection.send(
        "Emulation.setGeolocationOverride",
        {
          latitude: this.emulation.geolocation.latitude,
          longitude: this.emulation.geolocation.longitude,
          accuracy: this.emulation.geolocation.accuracyMeters,
        },
        { sessionId },
      );
    }
  }

  private async applyInheritedStringOverride(options: {
    connection: BrowserCdpConnection;
    sessionId: string;
    method: "Emulation.setLocaleOverride" | "Emulation.setTimezoneOverride";
    params: Readonly<Record<string, unknown>>;
    expression: string;
    expected: string;
    normalize: (value: string) => string;
  }): Promise<void> {
    try {
      await options.connection.send(options.method, options.params, {
        sessionId: options.sessionId,
      });
      return;
    } catch (error) {
      if (!(error instanceof CdpProtocolError) || error.method !== options.method) throw error;
      const current = await options.connection.send<{
        result?: unknown;
        exceptionDetails?: unknown;
      }>(
        "Runtime.evaluate",
        { expression: options.expression, returnByValue: true },
        { sessionId: options.sessionId },
      );
      const value = isRecord(current.result) ? current.result.value : null;
      if (
        current.exceptionDetails ||
        typeof value !== "string" ||
        options.normalize(value) !== options.normalize(options.expected)
      ) {
        throw error;
      }
    }
  }

  private async normalUserAgentMetadata(
    connection: BrowserCdpConnection,
    sessionId: string,
  ): Promise<BrowserUserAgentMetadata> {
    if (this.presentedUserAgent) return this.presentedUserAgent.userAgentMetadata;
    if (!this.userAgentMetadataPromise) {
      this.userAgentMetadataPromise = this.loadNormalUserAgentMetadata(connection, sessionId);
    }
    try {
      return await this.userAgentMetadataPromise;
    } catch (error) {
      this.userAgentMetadataPromise = null;
      throw error;
    }
  }

  private async loadNormalUserAgentMetadata(
    connection: BrowserCdpConnection,
    sessionId: string,
  ): Promise<BrowserUserAgentMetadata> {
    let evaluated: { result?: unknown; exceptionDetails?: unknown } | null = null;
    try {
      evaluated = await connection.send<{
        result?: unknown;
        exceptionDetails?: unknown;
      }>(
        "Runtime.evaluate",
        {
          expression: USER_AGENT_METADATA_EXPRESSION,
          awaitPromise: true,
          returnByValue: true,
        },
        { sessionId },
      );
    } catch (error) {
      // A page still loading after a relaunch restored it may have no
      // JavaScript context yet; the hidden target below has its own.
      if (!missingExecutionContext(error)) throw error;
    }
    if (
      evaluated &&
      !evaluated.exceptionDetails &&
      isRecord(evaluated.result) &&
      evaluated.result.value !== null &&
      evaluated.result.value !== undefined
    ) {
      return parseUserAgentMetadata(evaluated.result.value);
    }
    return await this.loadUserAgentMetadataFromHiddenTarget(connection);
  }

  /**
   * The User-Agent to present when Chrome's switch emptied its high-entropy
   * Client Hints: Chrome's own brands and full version with this machine's
   * platform version and architecture. Null when the hints are already
   * complete, or cannot be read or derived; Chrome's own then stay.
   */
  private async loadPresentedUserAgent(
    connection: BrowserCdpConnection,
  ): Promise<PresentedUserAgent | null> {
    const separator = this.browserProduct.indexOf("/");
    const browserVersion = separator >= 0 ? this.browserProduct.slice(separator + 1) : "";
    if (!this.userAgent || !/^\d+(\.\d+){3}$/u.test(browserVersion)) return null;
    let metadata: BrowserUserAgentMetadata;
    try {
      metadata = await this.loadUserAgentMetadataFromHiddenTarget(connection);
    } catch (error) {
      if (error instanceof CdpTransportError) throw error;
      return null;
    }
    if (!hasEmptiedHighEntropyHints(metadata)) return null;
    const host = await hostClientHints().catch(() => null);
    if (!host) return null;
    return {
      userAgent: this.userAgent,
      userAgentMetadata: completeClientHints(metadata, browserVersion, host),
    };
  }

  private async loadUserAgentMetadataFromHiddenTarget(
    connection: BrowserCdpConnection,
  ): Promise<BrowserUserAgentMetadata> {
    const created = await connection.send<{ targetId?: unknown }>("Target.createTarget", {
      ...this.contextScope(),
      url: "about:blank",
      hidden: true,
    });
    if (typeof created.targetId !== "string") {
      throw new Error("browser could not create a hidden metadata target");
    }
    let metadata: BrowserUserAgentMetadata | null = null;
    let metadataError: unknown = null;
    try {
      const attached = await connection.send<{ sessionId?: unknown }>("Target.attachToTarget", {
        targetId: created.targetId,
        flatten: true,
      });
      if (typeof attached.sessionId !== "string") {
        throw new Error("browser could not attach its hidden metadata target");
      }
      await connection.send("Page.enable", {}, { sessionId: attached.sessionId });
      if (this.userAgentMetadataSource === "intercepted_local") {
        await navigateToInterceptedMetadataDocument(connection, attached.sessionId);
      } else {
        await navigateBrowserMetadataDocument(connection, attached.sessionId, "chrome://version/");
      }
      const evaluated = await connection.send<{
        result?: unknown;
        exceptionDetails?: unknown;
      }>(
        "Runtime.evaluate",
        {
          expression: USER_AGENT_METADATA_EXPRESSION,
          awaitPromise: true,
          returnByValue: true,
        },
        { sessionId: attached.sessionId },
      );
      if (evaluated.exceptionDetails || !isRecord(evaluated.result)) {
        throw new Error("browser could not preserve User-Agent metadata for locale emulation");
      }
      metadata = parseUserAgentMetadata(evaluated.result.value);
    } catch (error) {
      metadataError = error;
    }
    let closeError: unknown = null;
    try {
      const closed = await connection.send<{ success?: unknown }>("Target.closeTarget", {
        targetId: created.targetId,
      });
      if (closed.success !== true) {
        throw new Error("browser could not close its hidden metadata target");
      }
    } catch (error) {
      closeError = error;
    }
    if (metadataError && closeError) {
      throw new AggregateError(
        [metadataError, closeError],
        "browser metadata discovery and cleanup both failed",
      );
    }
    if (metadataError) throw metadataError;
    if (closeError) throw closeError;
    if (!metadata) throw new Error("browser returned no User-Agent metadata");
    return metadata;
  }
}

/** Sending commands to one tab: evaluation in the page, calls on a node, and giving way when a dialog opens. @internal */
class BrowserPageCommands extends BrowserConnection {
  /** Evaluates a read-only expression where page scripts cannot see or replace it. */
  protected async evaluateIsolated(
    state: TargetState,
    expression: string,
    timeoutMs: number,
  ): Promise<unknown> {
    const world = await this.sendTarget<{ executionContextId?: unknown }>(
      state,
      "Page.createIsolatedWorld",
      { frameId: state.frame.id, worldName: "opengeni-dom-read" },
      { timeoutMs },
    );
    if (!Number.isSafeInteger(world.executionContextId)) {
      throw new Error("CDP did not create an isolated read world");
    }
    const result = await this.sendTarget<{ result?: unknown; exceptionDetails?: unknown }>(
      state,
      "Runtime.evaluate",
      { expression, contextId: world.executionContextId, returnByValue: true },
      { timeoutMs },
    );
    if (result.exceptionDetails) throw new Error("browser evaluation failed");
    return isRecord(result.result) ? result.result.value : undefined;
  }

  protected async refreshFrame(state: TargetState, timeoutMs?: number): Promise<void> {
    const frame = await this.mainFrame(state.sessionId, timeoutMs);
    this.assertCurrentTargetState(state);
    this.adoptMainFrame(state, frame);
  }

  /**
   * Make `frame` the target's current main-frame document. Every generation a
   * receipt reports (its URL, outline refs, fences and screenshot labels)
   * derives from this one state, so a new document replaces all of them at
   * once and drops the old document's accessibility snapshot.
   */
  protected adoptMainFrame(state: TargetState, frame: MainFrame): void {
    if (frame.loaderId === state.frame.loaderId && frame.id === state.frame.id) {
      // A new URL in the same document is a same-document commit (pushState,
      // a fragment), seen here before its event when the frame is read first.
      if (frame.url !== state.frame.url) state.mainFrameCommits += 1;
      state.frame = frame;
      return;
    }
    state.frame = frame;
    state.mainFrameCommits += 1;
    state.documentCommits += 1;
    state.documentGeneration = documentGeneration(
      this.controllerGeneration,
      state.authorityGeneration,
      state.targetId,
      frame.loaderId,
    );
    state.frameGeneration = frameGeneration(
      this.controllerGeneration,
      state.authorityGeneration,
      state.targetId,
      frame.id,
    );
    state.accessibility = null;
    // A new document is read whole first (see refreshAccessibility).
    state.accessibilityBounded = false;
    if (!state.committedLoaders.includes(frame.loaderId)) {
      state.committedLoaders.push(frame.loaderId);
      if (state.committedLoaders.length > COMMITTED_LOADER_HISTORY) state.committedLoaders.shift();
    }
  }

  protected async mainFrame(sessionId: string, timeoutMs?: number): Promise<MainFrame> {
    return (await this.frameTree(sessionId, timeoutMs)).frame;
  }

  protected async frameTree(sessionId: string, timeoutMs?: number): Promise<PageFrameTree> {
    const connection = await this.ensureConnection();
    let response: { frameTree?: unknown };
    try {
      response = await connection.send<{ frameTree?: unknown }>(
        "Page.getFrameTree",
        {},
        { sessionId, ...(timeoutMs ? { timeoutMs } : {}) },
      );
    } catch (error) {
      // Target validation runs before dispatch. Preserve its bounded diagnosis
      // in the receipt without exposing arbitrary provider error text or
      // weakening document/frame fences on an unresponsive renderer.
      if (
        !(error instanceof CdpTransportError) &&
        !(error instanceof CdpSessionDetachedError) &&
        !(error instanceof CdpProtocolError && error.code === -32_000)
      )
        throw error;
      if (error instanceof CdpCommandTimeoutError) throw tabNotRespondingError(error);
      const failure = new InteractionControllerError(
        "resource_unavailable",
        "browser frame inspection unavailable during Page.getFrameTree",
        true,
      );
      failure.cause = error;
      throw failure;
    }
    if (!isRecord(response.frameTree) || !isRecord(response.frameTree.frame)) {
      throw new Error("CDP returned an invalid frame tree");
    }
    return parseFrameTree(response.frameTree);
  }

  /** Removes guards an interrupted click left armed, so they cannot hold back
   * later input. Best effort: a guard that cannot be reached is gone with its
   * document or disarms itself shortly. */
  protected async settleUnsettledHitTargetGuards(state: TargetState): Promise<void> {
    if (state.dialog) return;
    const guards = state.unsettledHitTargetGuards.splice(0);
    for (const guard of guards) {
      await this.sendTarget(state, "Runtime.callFunctionOn", {
        objectId: guard.objectId,
        functionDeclaration: "function () { this.settle(); }",
      }).catch(() => undefined);
      await this.sendTarget(state, "Runtime.releaseObject", { objectId: guard.objectId }).catch(
        () => undefined,
      );
    }
  }

  /** Whether `state` is still this tab's attachment. A tab that closed (a
   * popup its page closed, say) or lost its attachment has nothing left to
   * settle. */
  protected attached(state: TargetState): boolean {
    return this.states.get(state.targetId) === state;
  }

  /**
   * While a main-frame navigation waits for its website's first answer,
   * Chromium holds every command for the page (reading it, running script)
   * until the new document commits; only browser-side commands such as
   * `Page.stopLoading` still answer. A link to a website that never answers
   * would leave the action, and every later read of the tab, waiting until
   * they time out with an unresponsive tab. So a navigation an action started
   * gets the same bound as an explicit navigation: when nothing committed by
   * then, loading stops, the tab keeps its page and the action says why.
   */
  protected watchActionNavigation(state: TargetState, event: CdpEvent): void {
    if (!state.watchingActionNavigation) return;
    this.endActionNavigationWatch(state);
    let end = () => {};
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    const watch: ActionNavigationWatch = {
      sequence: state.navigationSequence,
      commits: state.mainFrameCommits,
      url: typeof event.params.url === "string" ? event.params.url : "",
      timer: undefined,
      ended,
      end,
    };
    watch.timer = setTimeout(() => {
      void this.stopUnansweredActionNavigation(state, watch);
    }, this.navigationCommitTimeoutMs);
    watch.timer.unref?.();
    state.actionNavigation = watch;
  }

  private async stopUnansweredActionNavigation(
    state: TargetState,
    watch: ActionNavigationWatch,
  ): Promise<void> {
    if (state.actionNavigation !== watch) return;
    if (
      this.attached(state) &&
      !state.dialog &&
      state.navigationPending &&
      state.navigationSequence === watch.sequence &&
      state.mainFrameCommits === watch.commits
    ) {
      state.unansweredActionNavigation = watch.url;
      await this.sendTarget(
        state,
        "Page.stopLoading",
        {},
        { timeoutMs: TARGET_CLOSE_SETTLE_TIMEOUT_MS },
      ).catch(() => undefined);
    }
    this.endActionNavigationWatch(state);
  }

  protected endActionNavigationWatch(state: TargetState): void {
    const watch = state.actionNavigation;
    if (!watch) return;
    state.actionNavigation = null;
    clearTimeout(watch.timer);
    watch.end();
  }

  /** Evaluates a settle wait where page scripts cannot see or stall it. */
  protected async evaluateForSettle(
    state: TargetState,
    expression: string,
    timeoutMs: number,
  ): Promise<void> {
    try {
      const world = await this.sendTarget<{ executionContextId?: unknown }>(
        state,
        "Page.createIsolatedWorld",
        { frameId: state.frame.id, worldName: "opengeni-dom-read" },
      );
      if (!Number.isSafeInteger(world.executionContextId)) return;
      await this.sendTarget(
        state,
        "Runtime.evaluate",
        {
          expression,
          contextId: world.executionContextId,
          returnByValue: true,
          awaitPromise: true,
        },
        { timeoutMs },
      );
    } catch {
      // Settling only improves the snapshot; it never decides the outcome.
    }
  }

  protected async evaluate(state: TargetState, expression: string): Promise<unknown> {
    const result = await this.sendTarget<{
      result?: unknown;
      exceptionDetails?: unknown;
    }>(state, "Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error("browser evaluation failed");
    return isRecord(result.result) ? result.result.value : undefined;
  }

  protected async evaluateAction(state: TargetState, expression: string): Promise<unknown> {
    const result = await this.sendActionTarget<{
      result?: unknown;
      exceptionDetails?: unknown;
    }>(state, "Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error("browser evaluation failed");
    return isRecord(result.result) ? result.result.value : undefined;
  }

  protected async callOnNode(
    state: TargetState,
    backendDOMNodeId: number | null,
    functionDeclaration: string,
    args: Array<{ objectId?: string; value?: unknown }>,
    options: { isolatedFrameId?: string; potentialEffect?: boolean } = {},
  ): Promise<unknown> {
    if (backendDOMNodeId === null) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "browser node has no DOM action target",
      );
    }
    // DOM reads enforce redaction in JavaScript. Resolve the node into a
    // separate world so page scripts cannot replace getAttribute, matches,
    // querySelectorAll, or value accessors used by that policy.
    let executionContextId: number | undefined;
    if (options.isolatedFrameId) {
      const world = await this.sendTarget<{ executionContextId?: unknown }>(
        state,
        "Page.createIsolatedWorld",
        { frameId: options.isolatedFrameId, worldName: "opengeni-dom-read" },
      );
      if (!Number.isSafeInteger(world.executionContextId)) {
        throw new Error("CDP did not create an isolated DOM read world");
      }
      executionContextId = world.executionContextId as number;
    }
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
    const objectId = resolved.object.objectId;
    try {
      const result = await this.sendActionTarget<{
        result?: unknown;
        exceptionDetails?: unknown;
      }>(
        state,
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration,
          arguments: args.map((argument) =>
            argument.objectId ? { objectId: argument.objectId } : { value: argument.value },
          ),
          returnByValue: true,
          awaitPromise: true,
        },
        { potentialEffect: options.potentialEffect ?? false },
      );
      if (result.exceptionDetails) throw new Error("browser element function failed");
      return isRecord(result.result) ? result.result.value : undefined;
    } finally {
      await this.sendTarget(state, "Runtime.releaseObject", { objectId }).catch(() => undefined);
    }
  }

  protected async sendTarget<T = Record<string, unknown>>(
    state: TargetState,
    method: string,
    params: Readonly<Record<string, unknown>> = {},
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    const connection = await this.ensureConnection();
    this.assertCurrentTargetState(state);
    return await connection.send<T>(method, params, {
      sessionId: this.commandSession(state, method),
      ...options,
    });
  }

  /** Node-level calls for a node inside a cross-origin frame go to that frame's
   * session. Input and page-level calls use the page session, with pointer
   * coordinates translated into page space; node clicks pass their frame's
   * session explicitly (see clickInput). */
  protected commandSession(state: TargetState, method: string): string {
    const route = state.nodeRoute;
    if (!route) return state.sessionId;
    return method.startsWith("DOM.") ||
      method.startsWith("Runtime.") ||
      method.startsWith("Accessibility.") ||
      method === "Page.createIsolatedWorld"
      ? route.sessionId
      : state.sessionId;
  }

  protected async sendActionTarget<T = Record<string, unknown>>(
    state: TargetState,
    method: string,
    params: Readonly<Record<string, unknown>> = {},
    options: {
      potentialEffect?: boolean;
      sessionId?: string;
      timeoutMs?: number;
      /** Called once the command has gone out to the browser. */
      onSent?: () => void;
    } = {},
  ): Promise<T> {
    const connection = await this.ensureConnection();
    this.assertCurrentTargetState(state);
    if (state.inputFence !== null && method.startsWith("Input.")) {
      const fence = state.inputFence;
      // Checked once, before the action's first input event: input that the
      // page answers by navigating (a mousedown handler, say) must still be
      // allowed to finish, as must the release of a pressed button.
      state.inputFence = null;
      // Input lands on whatever document the tab shows, so read the frame tree
      // itself: a commit whose event is still in flight counts too.
      await this.refreshFrame(state);
      if (fence !== state.documentGeneration) {
        throw new DocumentMovedBeforeInputError(
          "browser document changed after the action found its element; no input was sent",
        );
      }
    }
    let unsubscribe: () => void = () => undefined;
    const dialog = new Promise<{ kind: "dialog" }>((resolve) => {
      unsubscribe = connection.on(
        "Page.javascriptDialogOpening",
        () => resolve({ kind: "dialog" }),
        state.sessionId,
      );
    });
    const effect = options.potentialEffect !== false && method !== "Page.getNavigationHistory";
    if (effect) state.actionEffectCount += 1;
    const command = connection.send<T>(method, params, {
      sessionId: options.sessionId ?? this.commandSession(state, method),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
    options.onSent?.();
    try {
      const result = await Promise.race([
        command.then((value) => ({ kind: "result" as const, value })),
        dialog,
      ]);
      if (result.kind === "dialog") {
        void command.catch(() => undefined);
        throw new DialogOpenedSignal("browser action opened a JavaScript dialog");
      }
      return result.value;
    } catch (error) {
      // Refused at the action's deadline before it was sent: no effect.
      if (effect && error instanceof ActionBudgetSpentError && !error.sent)
        state.actionEffectCount -= 1;
      throw error;
    } finally {
      unsubscribe();
    }
  }

  /**
   * Runs page work that a JavaScript dialog would block, ending it as soon as
   * a dialog is open instead of waiting out command deadlines: until the
   * dialog is answered the page cannot reply. Work that notices the dialog
   * itself (input that opened it) settles right away, and its own account of
   * what happened stands; otherwise it is abandoned and settles later.
   */
  protected async untilDialog<T>(state: TargetState, work: () => Promise<T>): Promise<T> {
    if (state.dialog) throw new DialogBlockedError(state.dialog);
    const connection = await this.ensureConnection();
    let unsubscribe: () => void = () => undefined;
    const opened = new Promise<{ kind: "dialog" }>((resolve) => {
      unsubscribe = connection.on(
        "Page.javascriptDialogOpening",
        () => resolve({ kind: "dialog" }),
        state.sessionId,
      );
    });
    const scope: DialogWorkScope = { abandoned: false };
    const settled = dialogWork.run(scope, work).then(
      (value) => ({ kind: "result" as const, value }),
      (error: unknown) => ({ kind: "error" as const, error }),
    );
    try {
      let outcome = await Promise.race([settled, opened]);
      if (outcome.kind === "dialog") {
        const dialog = outcome;
        outcome = await Promise.race([settled, delay(DIALOG_WORK_SETTLE_MS).then(() => dialog)]);
      }
      if (outcome.kind === "dialog") {
        // The work is still blocked on the page. It must never act after
        // its caller was told where it stopped.
        scope.abandoned = true;
        throw new DialogBlockedError(state.dialog);
      }
      if (outcome.kind === "result") return outcome.value;
      const error = outcome.error;
      // A typed driver outcome already says what happened. Anything else that
      // failed while a dialog is open failed because of it.
      if (
        state.dialog &&
        !(
          error instanceof DialogBlockedError ||
          error instanceof InteractionDefiniteDriverError ||
          error instanceof InteractionOutcomeUnknownDriverError
        )
      )
        throw new DialogBlockedError(state.dialog);
      throw error;
    } finally {
      unsubscribe();
    }
  }
}

/** Child frames with their own process: their sessions, offsets and accessibility. @internal */
class BrowserFrames extends BrowserPageCommands {
  /** Auto-attaches the cross-origin frames and dedicated workers a page,
   * frame or worker session starts. Its listeners join `owner`, the list that
   * session's own teardown runs. */
  protected async attachFrameSessions(
    connection: BrowserCdpConnection,
    state: TargetState,
    parentSessionId: string,
    owner: Array<() => void>,
  ): Promise<void> {
    owner.push(
      connection.on(
        "Target.attachedToTarget",
        (event) => void this.onFrameAttached(connection, state, parentSessionId, event.params),
        parentSessionId,
      ),
      connection.on(
        "Target.detachedFromTarget",
        (event) => {
          if (typeof event.params.sessionId === "string")
            this.forgetFrameSession(state, event.params.sessionId);
        },
        parentSessionId,
      ),
    );
    await connection.send(
      "Target.setAutoAttach",
      {
        autoAttach: true,
        // A new frame or dedicated worker waits until its session listens, so
        // the requests its first scripts start are seen. Chromium holds a
        // page's dedicated workers whatever the filter says, so they are
        // attached too; onFrameAttached always resumes what it attached.
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: "iframe" }, { type: "worker" }],
      },
      { sessionId: parentSessionId },
    );
  }

  private async onFrameAttached(
    connection: BrowserCdpConnection,
    state: TargetState,
    parentSessionId: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = params.sessionId;
    if (typeof sessionId !== "string") return;
    const waiting = params.waitingForDebugger === true;
    let info: TargetInfo;
    try {
      info = normalizeTargetInfo(params.targetInfo);
    } catch {
      if (waiting)
        await connection
          .send("Runtime.runIfWaitingForDebugger", {}, { sessionId })
          .catch(() => undefined);
      return;
    }
    try {
      if (info.type === "worker" && this.states.get(state.targetId) === state) {
        await this.onWorkerAttached(connection, state, parentSessionId, sessionId);
        return;
      }
      if (info.type !== "iframe" || this.states.get(state.targetId) !== state) {
        if (waiting) await connection.send("Runtime.runIfWaitingForDebugger", {}, { sessionId });
        await connection.send(
          "Target.detachFromTarget",
          { sessionId },
          { sessionId: parentSessionId },
        );
        return;
      }
      // A frame that moved to another process can attach its new session
      // before the old one detaches: retire the old one now.
      const replaced = state.oopifs.get(info.targetId);
      if (replaced && replaced.sessionId !== sessionId)
        this.forgetFrameSession(state, replaced.sessionId);
      // A cross-origin iframe's target id is its frame id.
      const oopif: OopifSession = {
        frameId: info.targetId,
        sessionId,
        parentSessionId,
        frameIds: new Set([info.targetId]),
        unsubscribe: [],
      };
      state.oopifs.set(info.targetId, oopif);
      // The frame's requests count toward the tab's network activity, and its
      // document request, begun on the parent's session, finishes here.
      oopif.unsubscribe.push(
        ...this.trackNetwork(connection, state, sessionId, false),
        connection.on(
          "Page.frameStoppedLoading",
          (event) => {
            const frameId = stringField(event.params, "frameId");
            if (frameId) this.finishFrameDocuments(state, new Set([frameId]));
          },
          sessionId,
        ),
      );
      state.accessibility = null;
      await Promise.all([
        connection.send("DOM.enable", {}, { sessionId }),
        connection.send("Page.enable", {}, { sessionId }),
        connection.send("Accessibility.enable", {}, { sessionId }),
        connection.send("Network.enable", {}, { sessionId }),
      ]);
      // A frame that was already running when its session attached (one the
      // page had before this controller) may have finished loading unheard.
      if (!waiting) {
        const loaded = await connection
          .send<{ result?: { value?: unknown } }>(
            "Runtime.evaluate",
            {
              expression: "location.href !== 'about:blank' && document.readyState === 'complete'",
              returnByValue: true,
            },
            { sessionId, timeoutMs: 5_000 },
          )
          .catch(() => null);
        if (loaded?.result?.value === true)
          this.finishFrameDocuments(state, new Set([info.targetId]));
      }
      await this.attachFrameSessions(connection, state, sessionId, oopif.unsubscribe);
    } catch {
      // A frame that navigated away or closed during setup is simply absent.
    } finally {
      if (waiting)
        await connection
          .send("Runtime.runIfWaitingForDebugger", {}, { sessionId })
          .catch(() => undefined);
    }
  }

  /** A dedicated worker's requests count toward its page's network activity,
   * and its own script request, begun on its parent's session, finishes on the
   * worker's. Workers it starts attach through its session in turn. The
   * caller resumes the worker. */
  private async onWorkerAttached(
    connection: BrowserCdpConnection,
    state: TargetState,
    parentSessionId: string,
    sessionId: string,
  ): Promise<void> {
    const worker = {
      parentSessionId,
      unsubscribe: this.trackNetwork(connection, state, sessionId, false),
    };
    state.workers.set(sessionId, worker);
    await connection.send("Network.enable", {}, { sessionId, timeoutMs: 5_000 });
    await this.attachFrameSessions(connection, state, sessionId, worker.unsubscribe);
  }

  private forgetFrameSession(state: TargetState, sessionId: string): void {
    const worker = state.workers.get(sessionId);
    if (worker) {
      state.workers.delete(sessionId);
      for (const stop of worker.unsubscribe.splice(0)) stop();
      this.forgetSessionRequests(state, sessionId);
      this.forgetChildSessions(state, sessionId);
      return;
    }
    for (const oopif of [...state.oopifs.values()]) {
      if (oopif.sessionId !== sessionId) continue;
      state.oopifs.delete(oopif.frameId);
      if (state.nodeRoute === oopif) state.nodeRoute = null;
      state.accessibility = null;
      for (const stop of oopif.unsubscribe.splice(0)) stop();
      this.forgetSessionRequests(state, sessionId);
      this.finishFrameDocuments(state, oopif.frameIds);
      this.forgetChildSessions(state, sessionId);
    }
  }

  /** Nested frames and workers go with the session that attached them; their
   * own detach is not always reported. */
  private forgetChildSessions(state: TargetState, parentSessionId: string): void {
    for (const nested of [...state.oopifs.values()]) {
      if (nested.parentSessionId === parentSessionId)
        this.forgetFrameSession(state, nested.sessionId);
    }
    for (const [workerSessionId, worker] of [...state.workers]) {
      if (worker.parentSessionId === parentSessionId)
        this.forgetFrameSession(state, workerSessionId);
    }
  }

  /** Nothing reports the requests of a frame or worker that is gone. */
  private forgetSessionRequests(state: TargetState, sessionId: string): void {
    for (const requestId of [...state.inflightRequests]) {
      if (state.requests.get(requestId)?.sessionId !== sessionId) continue;
      state.inflightRequests.delete(requestId);
      state.requests.delete(requestId);
    }
  }

  protected oopifForFrame(state: TargetState, frameId: string | null): OopifSession | null {
    if (!frameId) return null;
    for (const oopif of state.oopifs.values()) {
      if (oopif.frameIds.has(frameId)) return oopif;
    }
    return null;
  }

  /** Top-left of a cross-origin frame's viewport in page coordinates. */
  protected async frameOffset(
    state: TargetState,
    oopif: OopifSession,
  ): Promise<{ x: number; y: number }> {
    const connection = await this.ensureConnection();
    let x = 0;
    let y = 0;
    for (const current of this.frameChain(state, oopif)) {
      const owner = await connection.send<{ backendNodeId?: unknown }>(
        "DOM.getFrameOwner",
        { frameId: current.frameId },
        { sessionId: current.parentSessionId },
      );
      const box = await connection.send<{ model?: unknown }>(
        "DOM.getBoxModel",
        { backendNodeId: owner.backendNodeId },
        { sessionId: current.parentSessionId },
      );
      const content =
        isRecord(box.model) && Array.isArray(box.model.content)
          ? box.model.content.filter(
              (value): value is number => typeof value === "number" && Number.isFinite(value),
            )
          : [];
      if (content.length < 8) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "browser frame has no visible action point",
          true,
        );
      }
      x += Math.min(content[0]!, content[2]!, content[4]!, content[6]!);
      y += Math.min(content[1]!, content[3]!, content[5]!, content[7]!);
    }
    return { x, y };
  }

  /** The cross-origin frames from the page down to this one, outermost first. */
  private frameChain(state: TargetState, oopif: OopifSession): OopifSession[] {
    const chain: OopifSession[] = [];
    let current: OopifSession | undefined = oopif;
    while (current && chain.length < 8) {
      chain.unshift(current);
      const parentSessionId: string = current.parentSessionId;
      current = [...state.oopifs.values()].find(
        (candidate) => candidate.sessionId === parentSessionId,
      );
    }
    return chain;
  }

  /** Scroll each `<iframe>` holding the routed node into its parent's view. */
  protected async scrollFrameOwnersIntoView(
    state: TargetState,
    oopif: OopifSession,
  ): Promise<void> {
    const connection = await this.ensureConnection();
    for (const frame of this.frameChain(state, oopif)) {
      const owner = await connection.send<{ backendNodeId?: unknown }>(
        "DOM.getFrameOwner",
        { frameId: frame.frameId },
        { sessionId: frame.parentSessionId },
      );
      await connection.send(
        "DOM.scrollIntoViewIfNeeded",
        { backendNodeId: owner.backendNodeId },
        { sessionId: frame.parentSessionId },
      );
    }
  }

  /** Focus each `<iframe>` element on the way to a node in a cross-origin frame,
   * so page-level key input reaches that frame. */
  protected async focusFrameOwners(state: TargetState, oopif: OopifSession): Promise<void> {
    const connection = await this.ensureConnection();
    for (const frame of this.frameChain(state, oopif)) {
      const owner = await connection.send<{ backendNodeId?: unknown }>(
        "DOM.getFrameOwner",
        { frameId: frame.frameId },
        { sessionId: frame.parentSessionId },
      );
      await connection.send(
        "DOM.focus",
        { backendNodeId: owner.backendNodeId },
        { sessionId: frame.parentSessionId },
      );
    }
  }
}

/** The size a tab is shown at and the measurements taken from it. @internal */
class BrowserViewport extends BrowserFrames {
  /** Keep a tab's own size on reattach, or inherit the last fitted size if new. */
  protected viewportFor(targetId: string): ViewportEmulation | null {
    const own = this.targetViewports.get(targetId);
    if (own) return own;
    const fitted = this.fittedViewport;
    if (!fitted || fitted.preexisting.has(targetId)) return null;
    this.targetViewports.set(targetId, fitted.viewport);
    return fitted.viewport;
  }

  protected async applyViewport(
    connection: BrowserCdpConnection,
    sessionId: string,
    viewport: ViewportEmulation,
  ): Promise<void> {
    await connection.send(
      "Emulation.setDeviceMetricsOverride",
      {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: viewport.deviceScaleFactor,
        mobile: viewport.mobile,
        screenWidth: viewport.width,
        screenHeight: viewport.height,
      },
      { sessionId },
    );
    // A tab is attached without touch emulation; a desktop size keeps it so
    // (see TargetState.touchEmulated).
    if (viewport.mobile) {
      await connection.send(
        "Emulation.setTouchEmulationEnabled",
        { enabled: true, maxTouchPoints: 1 },
        { sessionId },
      );
    }
  }

  /** Viewport emulation needs a browser this driver controls: Lightpanda has
   * none, and the person's own Chrome keeps its tabs at the window's size
   * (the extension does not admit Emulation commands). */
  protected assertViewportEmulation(): void {
    if (this.engine === "chromium") return;
    throw new InteractionDefiniteDriverError(
      "unsupported",
      "this browser engine does not support viewport emulation",
    );
  }

  /** The page's size, screen and scale now, read where page scripts cannot
   * change what it reports, or null when it cannot be read (between
   * documents, or a window not laid out yet). */
  protected async measureViewport(state: TargetState): Promise<MeasuredViewport | null> {
    const response = await (async () => {
      const world = await this.sendTarget<{ executionContextId?: unknown }>(
        state,
        "Page.createIsolatedWorld",
        { frameId: state.frame.id, worldName: "opengeni-dom-read" },
        { timeoutMs: 1_000 },
      );
      if (!Number.isSafeInteger(world.executionContextId)) return null;
      return await this.sendTarget<{ result?: unknown; exceptionDetails?: unknown }>(
        state,
        "Runtime.evaluate",
        {
          contextId: world.executionContextId,
          expression: MEASURE_VIEWPORT_EXPRESSION,
          returnByValue: true,
        },
        { timeoutMs: 1_000 },
      );
    })().catch(() => null);
    const value = response && isRecord(response.result) ? response.result.value : null;
    if (!response || response.exceptionDetails || !isRecord(value)) return null;
    const page: Partial<Record<Exclude<keyof MeasuredViewport, "window">, number>> = {};
    for (const key of [
      "width",
      "height",
      "screenWidth",
      "screenHeight",
      "deviceScaleFactor",
    ] as const) {
      const entry = value[key];
      if (typeof entry !== "number" || !Number.isFinite(entry) || entry <= 0) return null;
      page[key] = entry;
    }
    // A background tab reports no outer size of its own; the window it is in
    // still has one.
    const bounds = await (
      await this.ensureConnection()
    )
      .send<{ bounds?: unknown }>("Browser.getWindowForTarget", { targetId: state.targetId })
      .then((result) => (isRecord(result.bounds) ? result.bounds : null))
      .catch(() => null);
    const window =
      bounds &&
      typeof bounds.width === "number" &&
      typeof bounds.height === "number" &&
      bounds.width > 0 &&
      bounds.height > 0
        ? { width: bounds.width, height: bounds.height }
        : null;
    return { ...(page as Omit<MeasuredViewport, "window">), window };
  }

  /** Repeat a layout read while the tab reports no page size yet (a tab a
   * relaunched browser has just restored lays out a moment after it is
   * listed), until it lays out or the capture deadline passes. */
  protected async untilLaidOut<T>(deadline: number, read: () => Promise<T>): Promise<T> {
    let pause = 16;
    for (;;) {
      try {
        return await read();
      } catch (error) {
        if (!(error instanceof PageNotLaidOutError)) throw error;
        if (Date.now() + pause >= deadline) {
          const failure = new InteractionControllerError(
            "timeout",
            UNDRAWN_SURFACE_TIMED_OUT,
            true,
          );
          failure.cause = error;
          throw failure;
        }
        await delay(pause);
        pause = Math.min(pause * 2, 200);
      }
    }
  }

  protected async layoutMetrics(state: TargetState, timeoutMs?: number): Promise<LayoutMetrics> {
    const response = await this.sendTarget<{
      cssVisualViewport?: unknown;
      cssContentSize?: unknown;
    }>(state, "Page.getLayoutMetrics", {}, timeoutMs ? { timeoutMs } : undefined);
    const viewport = dimensionsRecord(response.cssVisualViewport, true);
    const content = dimensionsRecord(response.cssContentSize, false);
    const zoom = isRecord(response.cssVisualViewport)
      ? numberField(response.cssVisualViewport, "zoom")
      : null;
    const pixelRatio =
      state.emulatedViewport && zoom !== null && zoom > 0
        ? state.emulatedViewport.deviceScaleFactor * zoom
        : null;
    return { viewport, content, pixelRatio };
  }

  /** A frame's layout read, with at most one unanswered per tab: a read the
   * page does not answer within the frame deadline stays in flight (up to the
   * command deadline), and later frames wait on it again rather than queue
   * one more behind it in a renderer that is busy. */
  protected async frameLayoutMetrics(state: TargetState): Promise<LayoutMetrics> {
    let running = state.frameLayoutRunning;
    if (!running) {
      const read = this.layoutMetrics(state);
      running = read;
      state.frameLayoutRunning = read;
      const settled = () => {
        if (state.frameLayoutRunning === read) state.frameLayoutRunning = undefined;
      };
      read.then(settled, settled);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        running,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new CdpCommandTimeoutError("Page.getLayoutMetrics", state.sessionId)),
            FRAME_CAPTURE_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  protected async viewport(state: TargetState): Promise<BrowserObservationValue["viewport"]> {
    if (this.engine === "lightpanda") return null;
    let result: { result?: unknown; exceptionDetails?: unknown };
    try {
      result = await this.sendTarget<{
        result?: unknown;
        exceptionDetails?: unknown;
      }>(state, "Runtime.evaluate", {
        expression:
          "({width:innerWidth,height:innerHeight,visualWidth:visualViewport?.width??innerWidth,visualHeight:visualViewport?.height??innerHeight,deviceScaleFactor:devicePixelRatio,maxTouchPoints:navigator.maxTouchPoints??0})",
        returnByValue: true,
      });
    } catch (error) {
      // A page between documents (a restored tab still loading) has no
      // JavaScript context to read. The viewport is optional; the
      // observation stays usable without it, as when the page throws.
      if (missingExecutionContext(error)) return null;
      throw error;
    }
    const value = isRecord(result.result) ? result.result.value : null;
    if (result.exceptionDetails || !isRecord(value)) {
      return null;
    }
    // A newly mapped headed window may report zero dimensions before layout.
    // Keep the semantic observation usable without inventing viewport geometry.
    const viewport = BrowserObservation.shape.viewport.safeParse(value);
    return viewport.success ? (viewport.data ?? null) : null;
  }
}

/** Live frames for people watching a tab, and the captures that stand in when the browser stops sending them. @internal */
class BrowserFrameStream extends BrowserViewport {
  /** Lets the page lay out and present one frame at its new size, so the next
   * read or capture sees it. A throttled page that draws no frames resolves
   * this after 300 ms; only a page whose main thread stays busy (with its own
   * resize work, say) for `timeoutMs` does not, and then this is false. */
  private async presentFrame(state: TargetState, timeoutMs: number): Promise<boolean> {
    try {
      await this.sendActionTarget(
        state,
        "Runtime.evaluate",
        {
          expression: NEXT_PRESENTED_FRAME_EXPRESSION,
          awaitPromise: true,
          returnByValue: true,
        },
        { potentialEffect: false, timeoutMs },
      );
      return true;
    } catch (error) {
      if (error instanceof CdpCommandTimeoutError) return false;
      // A dialog the resize opened is reported as for any action.
      if (error instanceof DialogOpenedSignal) throw error;
      // Other failures (a document replaced meanwhile) leave the size to the
      // check that follows.
      return true;
    }
  }

  /** Applies a viewport change with this tab's frame sampling held off: it
   * waits for a capture already running, and later captures wait for the
   * change, so none can put the earlier emulation back over it. */
  protected async withFramesPaused<T>(state: TargetState, change: () => Promise<T>): Promise<T> {
    let resume = () => {};
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    state.framesPaused = paused;
    try {
      await Promise.all(
        [...state.screencasts.values()].map(
          async (stream) => await stream.capturePromise?.catch(() => undefined),
        ),
      );
      await this.capturesSettled(state);
      for (const stream of state.screencasts.values()) stream.captureScale = null;
      return await change();
    } finally {
      if (state.framesPaused === paused) state.framesPaused = undefined;
      resume();
    }
  }

  /** Makes the tab draw itself at its current size. A background tab does not
   * lay out again when its emulation is cleared until it is shown; a capture
   * of it has it draw without showing it or taking focus. Reports whether
   * the capture was made. */
  protected async redrawTab(
    state: TargetState,
    timeoutMs = FRAME_CAPTURE_TIMEOUT_MS,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const metrics = await this.layoutMetrics(
      state,
      Math.min(timeoutMs, FRAME_CAPTURE_TIMEOUT_MS),
    ).catch(() => null);
    // A capture sent with no time left would only hold up the next one.
    const remaining = deadline - Date.now();
    if (!metrics || remaining <= 0) return false;
    return await this.sendCapture(
      state,
      {
        format: "jpeg",
        quality: 1,
        fromSurface: true,
        captureBeyondViewport: false,
        clip: { x: metrics.viewport.x, y: metrics.viewport.y, width: 1, height: 1, scale: 1 },
      },
      remaining,
    ).then(
      () => true,
      () => false,
    );
  }

  /** Whether the tab is hidden behind another tab and nothing keeps it
   * drawing (focus emulation), so Chrome holds the pointer's moves sent to
   * it. A tab that cannot be read counts as shown. */
  protected async hiddenWithoutFocusEmulation(state: TargetState): Promise<boolean> {
    if (this.engine === "lightpanda" || this.focusEmulation || state.dialog) return false;
    return (
      (await this.evaluateIsolated(
        state,
        "document.visibilityState",
        FRAME_CAPTURE_TIMEOUT_MS,
      ).catch(() => null)) === "hidden"
    );
  }

  /** Has a hidden tab draw its document before input is sent to it. Chromium
   * drops presses, releases and keys sent to a page that has never drawn, as
   * a tab opened in the background has not, and still acknowledges them, so
   * the action would look done while the page got nothing. A document that
   * was ever shown has drawn and gets its input; one that never was is
   * captured, which has it draw without showing it or taking focus. Runs
   * before the action finds its element: a capture briefly changes the
   * page's emulation. Focus emulation keeps hidden tabs drawing, so it needs
   * none. */
  protected async drawHiddenTabForInput(state: TargetState): Promise<void> {
    if (this.engine === "lightpanda" || this.focusEmulation || state.dialog) return;
    const document = state.documentGeneration;
    if (state.inputDrawnDocument === document) return;
    const shown = await this.evaluateIsolated(
      state,
      DOCUMENT_SHOWN_EXPRESSION,
      FRAME_CAPTURE_TIMEOUT_MS,
    ).catch(() => null);
    // A tab that cannot be read is left to the action itself to report.
    if (shown !== false) {
      if (shown === true) state.inputDrawnDocument = document;
      return;
    }
    // The attempts share one deadline. A loaded host can take a few seconds
    // to answer a capture of a tab that has never drawn; a capture given up
    // on still runs, and the next one waits for it (see sendCapture), so
    // separate short deadlines would each end before any answer. Retrying
    // is for a capture Chrome refuses at once.
    const deadline = Date.now() + HIDDEN_TAB_DRAW_TIMEOUT_MS;
    for (let attempt = 0; attempt < HIDDEN_TAB_DRAW_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await delay(HIDDEN_TAB_DRAW_RETRY_MS);
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      if (await this.redrawTab(state, remaining)) {
        state.inputDrawnDocument = document;
        return;
      }
    }
    throw new InteractionDefiniteDriverError(
      "resource_unavailable",
      HIDDEN_TAB_NOT_DRAWN_MESSAGE,
      true,
    );
  }

  /** Sends a Page.captureScreenshot. Chromium serves a clipped capture, or
   * any capture of an emulated device, by changing the page's emulation and
   * drawing the tab at the capture's size, and puts back the size and
   * emulation it saw when the capture began. A capture that began while
   * another ran would take that temporary size for the tab's own and put it
   * back last, leaving the tab drawn small for good. So a capture counts as
   * running until the connection settles it (Chromium answers, or the
   * connection gives up on it), even after the caller stops waiting or its
   * frame stream closes, and the next capture of the tab is sent only after
   * that, within its own deadline. A frame (`frame: true`) still behind a
   * capture that is within its own deadline throws CaptureBusyError, so a
   * slow screenshot is not counted against the live view. */
  protected async sendCapture<T>(
    state: TargetState,
    params: Readonly<Record<string, unknown>>,
    timeoutMs: number,
    options: { frame?: boolean } = {},
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    await this.captureTurn(state, deadline, options);
    // Registered in the same step as the check above, so two waiting
    // captures cannot both be sent.
    const answered = this.sendTarget<T>(state, "Page.captureScreenshot", params, {
      timeoutMs: Math.max(SCREENSHOT_CAPTURE_TIMEOUT_MS, timeoutMs),
    });
    const running = answered.then(
      () => undefined,
      () => undefined,
    );
    state.capturesRunning.set(running, deadline);
    void running.then(() => state.capturesRunning.delete(running));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        answered,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new CdpCommandTimeoutError("Page.captureScreenshot", state.sessionId)),
            Math.max(0, deadline - Date.now()),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Waits until no capture of this tab is running, within `deadline`. */
  private async captureTurn(
    state: TargetState,
    deadline: number,
    options: { frame?: boolean } = {},
  ): Promise<void> {
    while (state.capturesRunning.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        if (options.frame && [...state.capturesRunning.values()].some((due) => due > Date.now()))
          throw new CaptureBusyError();
        throw new CdpCommandTimeoutError("Page.captureScreenshot", state.sessionId);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(state.capturesRunning.keys()),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
        }),
      ]).finally(() => clearTimeout(timer));
    }
  }

  /** Resolves once no capture of this tab is running in the browser. */
  private async capturesSettled(state: TargetState): Promise<void> {
    while (state.capturesRunning.size > 0) await Promise.all(state.capturesRunning.keys());
  }

  /** Sends a viewport change and checks that the page took it, sending it
   * once more when it did not. The change is already sent when this fails,
   * so the tab's size is then unknown rather than unchanged. */
  protected async applyViewportChange(
    state: TargetState,
    send: () => Promise<void>,
    took: (measured: MeasuredViewport) => boolean,
    failure: string,
  ): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await send();
      // A page still laying itself out at the new size can be read only once
      // that is done. Sending the change again meanwhile would wait on it too.
      if (!(await this.presentFrame(state, VIEWPORT_LAYOUT_TIMEOUT_MS)))
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          VIEWPORT_PAGE_BUSY_MESSAGE,
        );
      // An unreadable page does not confirm the change either.
      const measured = await this.measureViewport(state);
      if (measured && took(measured)) return;
      // A capture still running would put its emulation back over a resend.
      await this.capturesSettled(state);
    }
    throw new InteractionOutcomeUnknownDriverError("outcome_unknown", failure);
  }

  /** Whether the connection reports this tab as not the one shown in its
   * window. Page signals cannot tell: focus emulation keeps every agent tab
   * "visible" and drawing. It is asked within the capture deadline; an
   * unknown, slow or failed answer counts as shown. */
  protected async tabBehind(state: TargetState, deadline: number): Promise<boolean> {
    const timeoutMs = Math.min(TAB_SHOWN_TIMEOUT_MS, deadline - Date.now());
    if (timeoutMs <= 0) return false;
    try {
      return (
        (await (await this.ensureConnection()).tabShown?.(state.targetId, { timeoutMs })) === false
      );
    } catch {
      return false;
    }
  }

  /** One viewport capture of a tab behind another in its window. Chrome can
   * leave such a request waiting for a redraw it never shows while it draws
   * for the next one, and then answers every request still waiting with that
   * same drawing. So while the capture has not answered, Chrome is asked
   * again every CONNECTED_CHROME_CAPTURE_ASK_AGAIN_MS with a small request
   * (see askAgainParams) whose own image is not used; the capture's answer,
   * image or error, is the result. Should a small request answer and the
   * capture still not, the capture is asked again in full. Every request
   * ends by `until`, and none is sent after the result.
   *
   * It waits for any other capture of the tab first and counts as one
   * running capture until its result (see sendCapture). Only its own requests
   * overlap: they are unclipped and the tab has no emulated device, so
   * Chromium changes no emulation for them, and one left unanswered cannot
   * put an emulation back over a later capture or viewport change. */
  protected async captureAskingAgain(
    state: TargetState,
    capture: Readonly<Record<string, unknown>>,
    until: number,
  ): Promise<{ data?: unknown }> {
    await this.captureTurn(state, until);
    const small = askAgainParams();
    let done: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      done = resolve;
    });
    state.capturesRunning.set(running, until);
    void running.then(() => state.capturesRunning.delete(running));
    const response = await new Promise<{ data?: unknown }>((resolve, reject) => {
      let settled = false;
      let again: ReturnType<typeof setTimeout> | undefined;
      let inFull = false;
      const settle = (finish: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(again);
        done();
        finish();
      };
      const ask = (params: Readonly<Record<string, unknown>>, full: boolean) => {
        this.sendTarget<{ data?: unknown }>(state, "Page.captureScreenshot", params, {
          timeoutMs: Math.max(1, until - Date.now()),
        }).then(
          (answer) => {
            if (full) settle(() => resolve(answer));
            else inFull = true;
          },
          (error: unknown) => {
            if (full) settle(() => reject(error));
          },
        );
        if (Date.now() + CONNECTED_CHROME_CAPTURE_ASK_AGAIN_MS < until) {
          again = setTimeout(() => {
            if (settled) return;
            const fullAgain = inFull;
            inFull = false;
            ask(fullAgain ? capture : small, fullAgain);
          }, CONNECTED_CHROME_CAPTURE_ASK_AGAIN_MS);
        }
      };
      ask(capture, true);
    });
    return response;
  }

  /** A full-page capture of a tab behind another in its window. Chromium
   * serves it by changing the tab's emulation to the page's size, and Chrome
   * can leave it waiting for a redraw it never shows. While it has not
   * answered, a small request (see askAgainParams) every
   * CONNECTED_CHROME_CAPTURE_ASK_AGAIN_MS has Chrome draw the tab at that size,
   * which answers the capture with the whole page; its own image is not used.
   * The capture's answer, image or error, is the result, and the caller's
   * bound is `until`.
   *
   * Chromium puts back the emulation each request saw when it began, in the
   * order they began, so a small request begun during the capture puts the
   * capture's emulation back after the capture restored the tab's own. In a
   * person's own Chrome this driver never emulates a device (the extension
   * admits no Emulation command that sets one), so once every request has
   * answered the emulation is cleared, before any other capture of the tab is
   * sent: the capture counts as running until then. Should the caller give
   * up first, up to HELD_FULL_PAGE_ASKS more small requests have Chrome
   * answer the capture, so it does not hold the tab at the page's size. */
  protected async captureFullPageBehind(
    state: TargetState,
    capture: Readonly<Record<string, unknown>>,
    until: number,
  ): Promise<{ data?: unknown }> {
    await this.captureTurn(state, until);
    let done: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      done = resolve;
    });
    state.capturesRunning.set(running, until);
    void running.then(() => state.capturesRunning.delete(running));
    const answered = this.sendTarget<{ data?: unknown }>(state, "Page.captureScreenshot", capture, {
      timeoutMs: Math.max(SCREENSHOT_CAPTURE_TIMEOUT_MS, until - Date.now()),
    });
    const inChrome = answered.then(
      () => true,
      () => true,
    );
    void (async () => {
      const asked: Promise<unknown>[] = [];
      const lastAsk = until + HELD_FULL_PAGE_ASKS * CONNECTED_CHROME_CAPTURE_ASK_AGAIN_MS;
      while (
        !(await Promise.race([
          inChrome,
          delay(CONNECTED_CHROME_CAPTURE_ASK_AGAIN_MS).then(() => false),
        ])) &&
        Date.now() < lastAsk
      ) {
        asked.push(
          this.sendTarget(state, "Page.captureScreenshot", askAgainParams(), {
            timeoutMs: FRAME_CAPTURE_TIMEOUT_MS,
          }).catch(() => undefined),
        );
      }
      await inChrome;
      await Promise.all(asked);
      if (asked.length > 0 && !state.emulatedViewport) {
        await this.sendTarget(
          state,
          "Emulation.clearDeviceMetricsOverride",
          {},
          { timeoutMs: FRAME_CAPTURE_TIMEOUT_MS },
        ).catch(() => undefined);
      }
    })().finally(done);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        answered,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new CdpCommandTimeoutError("Page.captureScreenshot", state.sessionId)),
            Math.max(0, until - Date.now()),
          );
        }),
      ]);
      return response;
    } finally {
      clearTimeout(timer);
    }
  }

  protected async screenshotRead<T>(
    stage: string,
    deadline: number,
    read: (timeoutMs: number) => Promise<T>,
  ): Promise<T> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new InteractionControllerError(
        "timeout",
        `browser screenshot timed out during ${stage}`,
        true,
      );
    }
    try {
      return await read(remaining);
    } catch (error) {
      const transport = error instanceof InteractionControllerError ? error.cause : error;
      // The tab's debugging ending mid-capture is no page error either.
      if (!(transport instanceof CdpTransportError || transport instanceof CdpSessionDetachedError))
        throw error;
      const timeout = transport instanceof CdpCommandTimeoutError;
      const failure = new InteractionControllerError(
        timeout ? "timeout" : "resource_unavailable",
        `browser screenshot ${timeout ? "timed out" : "unavailable"} during ${stage}`,
        true,
      );
      failure.cause = error;
      throw failure;
    }
  }

  /** Repeat a capture Chromium refused because the tab has not drawn a
   * surface yet, until it draws or the capture deadline passes. */
  protected async untilSurfaceDrawn<T>(deadline: number, capture: () => Promise<T>): Promise<T> {
    let pause = 16;
    for (;;) {
      try {
        return await capture();
      } catch (error) {
        if (
          !(error instanceof CdpProtocolError) ||
          error.method !== "Page.captureScreenshot" ||
          error.message !== UNDRAWN_SURFACE_REFUSAL
        ) {
          throw error;
        }
        if (Date.now() + pause >= deadline) {
          const failure = new InteractionControllerError(
            "timeout",
            UNDRAWN_SURFACE_TIMED_OUT,
            true,
          );
          failure.cause = error;
          throw failure;
        }
        await delay(pause);
        pause = Math.min(pause * 2, 200);
      }
    }
  }

  protected imageFrame(options: {
    state: TargetState;
    sequence: number;
    format: "jpeg" | "png";
    data: Uint8Array;
    width: number;
    height: number;
    deviceScaleFactor: number;
    scrollX: number;
    scrollY: number;
  }): BrowserImageFrame {
    return {
      // This is the causal main-frame generation used by action fences, not a
      // capture id. `sequence` identifies individual images within the stream.
      frameId: options.state.frameGeneration,
      browserSessionId: this.browserSessionId,
      controllerGeneration: this.controllerGeneration,
      targetId: this.tabIdOf(options.state.targetId),
      targetGeneration: this.targetGeneration(options.state.targetId),
      documentGeneration: options.state.documentGeneration,
      sequence: options.sequence,
      mediaType: options.format === "jpeg" ? "image/jpeg" : "image/png",
      width: options.width,
      height: options.height,
      deviceScaleFactor: options.deviceScaleFactor,
      scrollX: options.scrollX,
      scrollY: options.scrollY,
      data: options.data,
      capturedAt: this.timestamp(),
    };
  }

  protected async captureFallbackFrame(
    targetId: string,
    expected: TargetScreencast,
  ): Promise<void> {
    // Waiting here, outside the shared capture, lets a viewport change wait
    // for the capture already running without that capture waiting for it.
    for (
      let paused = this.states.get(targetId)?.framesPaused;
      paused;
      paused = this.states.get(targetId)?.framesPaused
    ) {
      await paused;
    }
    if (expected.capturePromise) return await expected.capturePromise;
    const capture = (async () => {
      // Frame sampling is deliberately outside TargetState.tail. Media is
      // latest-only and must never queue ahead of clicks, typing, navigation,
      // observations, or tab control.
      const state = this.states.get(targetId);
      if (!state) throw new Error("browser target does not exist");
      if (state.screencasts.get(expected.key) !== expected) return;
      const metrics = await this.frameLayoutMetrics(state);
      const viewport = metrics.viewport;
      const captured =
        this.engine === "chrome"
          ? await this.captureOwnChromeFrame(state, expected, viewport)
          : await this.captureClippedFrame(state, expected, viewport);
      if (!captured) return;
      if (state.screencasts.get(expected.key) !== expected) return;
      const frame = this.imageFrame({
        state,
        sequence: ++expected.sequence,
        format: expected.options.format,
        data: captured.data,
        width: captured.width,
        height: captured.height,
        deviceScaleFactor: captured.deviceScaleFactor,
        scrollX: viewport.x,
        scrollY: viewport.y,
      });
      expected.lastFrameAt = Date.now();
      for (const subscription of expected.subscriptions.values()) subscription.push(frame);
    })();
    expected.capturePromise = capture;
    try {
      await capture;
    } finally {
      if (expected.capturePromise === capture) expected.capturePromise = null;
    }
  }

  /**
   * A frame of a tab in a person's own Chrome. Chromium serves a clipped
   * capture by drawing the tab itself at the clip's scaled size until the
   * capture is answered, which the person sees: their tab shrinks into a
   * corner on every frame, and stays shrunk when a capture of a tab they
   * are not looking at outlives the next one. A capture without a clip
   * changes nothing on the tab (the driver never emulates a device there),
   * so the frame is captured whole and scaled down here.
   */
  private async captureOwnChromeFrame(
    state: TargetState,
    expected: TargetScreencast,
    viewport: { width: number; height: number },
  ): Promise<{
    data: Uint8Array;
    width: number;
    height: number;
    deviceScaleFactor: number;
  } | null> {
    const response = await this.sendCapture<{ data?: unknown }>(
      state,
      {
        format: expected.options.format,
        ...(expected.options.format === "jpeg" ? { quality: expected.options.quality } : {}),
        fromSurface: true,
        captureBeyondViewport: false,
      },
      FRAME_CAPTURE_TIMEOUT_MS,
      { frame: true },
    );
    if (state.screencasts.get(expected.key) !== expected) return null;
    const data = decodeBoundedBase64Image(response.data);
    const dimensions = imageDimensions(data, expected.options.format);
    const fitted = await fitImageWithin(data, dimensions, expected.options);
    // A classic scrollbar is in the image but not in the CSS viewport, so the
    // axis with less scrollbar gives the closer scale, as for screenshots.
    const captureScale = Math.min(
      dimensions.width / viewport.width,
      dimensions.height / viewport.height,
    );
    return {
      ...fitted,
      deviceScaleFactor: finiteScale(captureScale * (fitted.width / dimensions.width)),
    };
  }

  /** A frame captured with a clip that scales it to the stream's bound. */
  private async captureClippedFrame(
    state: TargetState,
    expected: TargetScreencast,
    viewport: { x: number; y: number; width: number; height: number },
  ): Promise<{
    data: Uint8Array;
    width: number;
    height: number;
    deviceScaleFactor: number;
  } | null> {
    // Reuse the accepted clip scale for this viewport. Inferring a new device
    // scale from rounded image pixels feeds quantization back into every frame
    // and makes an unchanged mobile viewport oscillate in size.
    const previous = expected.captureScale;
    let scale =
      previous?.width === viewport.width && previous.height === viewport.height
        ? previous.scale
        : Math.min(
            1,
            expected.options.maxWidth / viewport.width,
            expected.options.maxHeight / viewport.height,
          );
    let data: Uint8Array<ArrayBufferLike> = new Uint8Array();
    let dimensions = { width: 0, height: 0 };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // A stream closed meanwhile no longer holds off viewport changes.
      if (state.screencasts.get(expected.key) !== expected) return null;
      const response = await this.sendCapture<{ data?: unknown }>(
        state,
        {
          format: expected.options.format,
          ...(expected.options.format === "jpeg" ? { quality: expected.options.quality } : {}),
          fromSurface: true,
          captureBeyondViewport: false,
          clip: {
            x: viewport.x,
            y: viewport.y,
            width: viewport.width,
            height: viewport.height,
            scale,
          },
        },
        FRAME_CAPTURE_TIMEOUT_MS,
        { frame: true },
      );
      data = decodeBoundedBase64Image(response.data);
      dimensions = imageDimensions(data, expected.options.format);
      if (
        dimensions.width <= expected.options.maxWidth &&
        dimensions.height <= expected.options.maxHeight
      ) {
        break;
      }
      scale *= Math.min(
        expected.options.maxWidth / dimensions.width,
        expected.options.maxHeight / dimensions.height,
      );
    }
    if (
      dimensions.width > expected.options.maxWidth ||
      dimensions.height > expected.options.maxHeight
    ) {
      throw new Error("browser screenshot could not honor the frame dimension bound");
    }
    if (state.screencasts.get(expected.key) !== expected) return null;
    expected.captureScale = { width: viewport.width, height: viewport.height, scale };
    return {
      data,
      width: dimensions.width,
      height: dimensions.height,
      deviceScaleFactor: finiteScale(dimensions.width / viewport.width),
    };
  }

  protected pollFallbackFrames(targetId: string, expected: TargetScreencast): void {
    const health = expected.health;
    health.pollerRunning = true;
    health.pollerEnded = null;
    const ended = (reason: NonNullable<FrameStreamHealthState["pollerEnded"]>) => {
      health.pollerRunning = false;
      health.pollerEnded = reason;
    };
    void (async () => {
      let consecutiveFailures = 0;
      // Since when the page has not answered a frame's commands in time.
      let unresponsiveSince: number | null = null;
      // The period runs from when the last round started, so a capture's own
      // time is part of it: about ten frames a second, not one capture plus
      // a full wait. A round that fails waits a whole period again.
      let roundStartedAt = Date.now();
      // The stream's sequence after this poller's own last capture: a newer
      // frame came from elsewhere, such as the refresh after an action.
      let ownSequence: number | null = null;
      while (!expected.fallbackAbort.signal.aborted) {
        const period = FRAME_FALLBACK_INTERVAL_MS * expected.options.everyNthFrame;
        await delay(Math.max(0, period - (Date.now() - roundStartedAt)));
        roundStartedAt = Date.now();
        if (expected.fallbackAbort.signal.aborted) return ended("aborted");
        const state = this.states.get(targetId);
        if (!state || state.screencasts.get(expected.key) !== expected) return ended("replaced");
        if (
          expected.sequence !== ownSequence &&
          Date.now() - expected.lastFrameAt < FRAME_FALLBACK_INTERVAL_MS
        ) {
          continue;
        }
        const sequence = expected.sequence;
        try {
          await this.captureFallbackFrame(targetId, expected);
          ownSequence = expected.sequence;
          if (expected.sequence === sequence) health.emptyCaptures += 1;
          consecutiveFailures = 0;
          health.consecutiveFailures = 0;
          health.unresponsiveSince = null;
          health.unresponsiveMethod = null;
          if (unresponsiveSince !== null) {
            frameStreamDiagnostic("browser.frame.page_responsive", {
              browserSessionId: this.browserSessionId,
              targetId,
              unresponsiveMs: Date.now() - unresponsiveSince,
            });
            unresponsiveSince = null;
          }
        } catch (error) {
          if (error instanceof CaptureBusyError) continue;
          // A page whose main thread is busy, or a tab its browser is not
          // drawing, answers none of a frame's commands in time. The stream
          // keeps sampling and shows the page again once it answers; the tab
          // closing or its browser going away still ends it (removeState).
          if (error instanceof CdpCommandTimeoutError) {
            roundStartedAt = Date.now();
            health.unresponsiveSince ??= Date.now();
            health.unresponsiveMethod = error.method;
            if (unresponsiveSince === null) {
              unresponsiveSince = Date.now();
              frameStreamDiagnostic("browser.frame.page_unresponsive", {
                browserSessionId: this.browserSessionId,
                targetId,
                method: error.method,
              });
            }
            continue;
          }
          consecutiveFailures += 1;
          roundStartedAt = Date.now();
          health.consecutiveFailures = consecutiveFailures;
          health.lastFailure = frameFailureKind(error);
          health.lastFailureAt = Date.now();
          if (consecutiveFailures < FRAME_CAPTURE_FAILURE_LIMIT) continue;
          const current = this.states.get(targetId);
          if (current?.screencasts.get(expected.key) === expected) {
            this.failScreencast(current, expected, transportError(error));
          }
          return ended("failed");
        }
      }
      ended("aborted");
    })().catch(() => ended("failed"));
  }

  /** The state of every live frame stream of this browser, for diagnosing a
   * stream that stopped producing frames. Holds no page content. */
  frameStreamHealth(now = Date.now()): BrowserFrameStreamHealth {
    const streams: BrowserFrameStreamHealth["streams"] = [];
    for (const state of this.states.values()) {
      for (const screencast of state.screencasts.values()) {
        const health = screencast.health;
        streams.push({
          targetId: state.targetId,
          subscribers: screencast.subscriptions.size,
          sequence: screencast.sequence,
          ageMs: now - health.createdAt,
          sinceLastFrameMs: screencast.lastFrameAt > 0 ? now - screencast.lastFrameAt : null,
          seeded: health.seeded,
          pollerRunning: health.pollerRunning,
          pollerEnded: health.pollerEnded,
          capturing: screencast.capturePromise !== null,
          capturesRunning: state.capturesRunning.size,
          framesPaused: state.framesPaused !== undefined,
          frontTab: this.frontTargetId === state.targetId,
          unresponsiveForMs:
            health.unresponsiveSince === null ? null : now - health.unresponsiveSince,
          unresponsiveMethod: health.unresponsiveMethod,
          consecutiveFailures: health.consecutiveFailures,
          lastFailure: health.lastFailure,
          sinceLastFailureMs: health.lastFailureAt === null ? null : now - health.lastFailureAt,
          emptyCaptures: health.emptyCaptures,
        });
      }
    }
    return { windowParking: this.windowParking?.status() ?? null, streams };
  }

  protected refreshSubscribedFrame(targetId: string): void {
    const state = this.states.get(targetId);
    if (!state) return;
    for (const screencast of state.screencasts.values()) {
      void this.captureFallbackFrame(targetId, screencast).catch(() => {
        // The regular fallback loop owns recovery. This eager capture exists only
        // to make an accepted input visible without waiting for its idle cadence.
      });
    }
  }

  protected async releaseFrameSubscription(
    targetId: string,
    profileKey: string,
    subscriptionId: string,
  ): Promise<void> {
    const state = this.states.get(targetId);
    if (!state) return;
    const release = state.tail.then(async () => {
      const screencast = state.screencasts.get(profileKey);
      if (!screencast) return;
      screencast.subscriptions.delete(subscriptionId);
      if (screencast.subscriptions.size > 0) return;
      screencast.unsubscribe();
      screencast.fallbackAbort.abort();
      state.screencasts.delete(profileKey);
    });
    state.tail = release.then(
      () => undefined,
      () => undefined,
    );
    await release;
  }

  /**
   * WebAuthn refuses `navigator.credentials.create()` in a page without focus,
   * and focus emulation does not satisfy it. With passkeys enabled, the tab an
   * action targets comes to the front first (once, until another tab does).
   */
  protected async bringToFrontForAction(state: TargetState): Promise<void> {
    if (!this.passkeys || state.dialog || this.frontTargetId === state.targetId) return;
    try {
      await this.sendTarget(state, "Page.bringToFront");
      this.frontTargetId = state.targetId;
    } catch (error) {
      if (!(error instanceof CdpProtocolError)) throw error;
    }
  }
}

/** The browser connection and attaching to each tab. @internal */
class BrowserAttachments extends BrowserFrameStream {
  /** Forget a blank tab this session opened and has just closed, keeping its
   * ID so a later call that names it learns why it is gone. */
  protected recordClosedBlankTarget(targetId: string): void {
    this.removeState(targetId);
    this.createdTargetIds.delete(targetId);
    this.closedBlankTargetIds.delete(targetId);
    this.closedBlankTargetIds.add(targetId);
    while (this.closedBlankTargetIds.size > MAX_CLOSED_BLANK_TABS) {
      this.closedBlankTargetIds.delete(this.closedBlankTargetIds.values().next().value!);
    }
  }

  /** The http(s) URL an error page failed to load, read from its current
   * history entry. Null when it can't be read; the caller keeps the error URL. */
  async errorPageUrl(tabId: string): Promise<string | null> {
    return await this.errorPageDestination(this.browserTargetIdOf(tabId));
  }

  /** errorPageUrl by the browser's own target ID. */
  protected async errorPageDestination(targetId: string): Promise<string | null> {
    try {
      const connection = await this.ensureConnection();
      const info = (await this.targetInfos(connection)).find(
        (candidate) => candidate.targetId === targetId,
      );
      if (!info) return null;
      const history = await this.sendActionTarget<{ currentIndex?: unknown; entries?: unknown }>(
        await this.ensureTargetState(info),
        "Page.getNavigationHistory",
        {},
      );
      const entries = Array.isArray(history.entries) ? history.entries : [];
      const entry =
        typeof history.currentIndex === "number" ? entries[history.currentIndex] : undefined;
      if (!isRecord(entry) || typeof entry.url !== "string") return null;
      return /^https?:\/\//iu.test(entry.url) ? entry.url : null;
    } catch {
      return null;
    }
  }

  async target(tabId: string): Promise<BrowserTargetValue | null> {
    const targetId = this.browserTargetIdOf(tabId);
    const connection = await this.ensureConnection();
    const info = (await this.targetInfos(connection)).find(
      (candidate) => candidate.targetId === targetId,
    );
    if (!info && this.closedBlankTargetIds.has(targetId))
      throw this.closedBlankTargetError(targetId);
    if (!info && this.goneTargets.has(tabId)) throw this.missingTargetError(targetId);
    if (!info || !isVisibleTarget(info)) return null;
    let state = await this.ensureTargetState(info);
    // A JavaScript dialog blocks ordinary page-domain inspection. Keep the
    // event-derived target/document/frame generations authoritative until the
    // dialog is handled; otherwise the controller's generic pre-dispatch
    // target validation can fail before `handle_dialog` reaches Chromium.
    // A dialog can open just before its event arrives (the person's own
    // Chrome reports events by polling): a read that meets one reports it.
    const readFrame = async (current: TargetState) => {
      if (current.dialog) return;
      try {
        await this.untilDialog(current, async () => await this.refreshFrame(current));
      } catch (error) {
        if (!(error instanceof DialogBlockedError)) throw error;
      }
    };
    try {
      await readFrame(state);
    } catch (error) {
      // Like any read, one whose tab debugging ended since the last
      // observation (another extension's frame ends it) reads again on a new
      // attachment, once.
      if (!(await this.attachmentEndedUnder(state, error))) throw error;
      state = await this.ensureTargetState(await this.requireTargetInfo(connection, targetId));
      await readFrame(state);
    }
    return this.targetFromInfo(info, state);
  }

  protected async reconnectAfterProviderReconfiguration(): Promise<void> {
    for (const unsubscribe of this.browserUnsubscribe.splice(0)) unsubscribe();
    for (const targetId of [...this.states.keys()]) this.removeState(targetId);
    this.firstSeenAt.clear();
    this.attaching.clear();
    this.attachingSessions.clear();
    this.targetPhysicalGenerations.clear();
    this.endedAttachments.clear();
    this.forgetAutoAttachments();
    this.selectedTargetId = null;
    this.userAgentMetadataPromise = null;
    this.userAgent = "";
    this.presentedUserAgent = null;
    this.browserProduct = "";
    this.physicalGeneration = randomUUID();
    const previous = this.connection;
    this.connection = null;
    this.connectionPromise = null;
    previous?.close();

    const connection = await this.ensureConnection();
    let targets = visiblePageTargets(await this.targetInfos(connection));
    if (targets.length === 0) {
      const created = await connection.send<{ targetId?: unknown }>("Target.createTarget", {
        ...this.contextScope(),
        url: "about:blank",
        background: true,
      });
      if (typeof created.targetId !== "string") {
        throw new Error("reconfigured browser did not return a target id");
      }
      targets = visiblePageTargets(await this.targetInfos(connection));
    }
    const selected = targets[0];
    if (!selected) throw new Error("reconfigured browser has no page target");
    this.selectedTargetId = selected.targetId;
  }

  protected async withTarget<T>(
    targetId: string,
    operation: (state: TargetState, info: TargetInfo) => Promise<T>,
    options: { read?: boolean; retryBeforeInput?: () => boolean } = {},
  ): Promise<T> {
    const connection = await this.ensureConnection();
    let info = await this.requireTargetInfo(connection, targetId);
    const attached = this.states.get(targetId);
    const state = await this.ensureTargetState(info);
    if (state !== attached && state.startedRestoredPage) {
      info = await this.requireTargetInfo(connection, targetId);
    }
    const result = state.tail.then(async () => {
      this.assertCurrentTargetState(state);
      state.nodeRoute = null;
      state.accessibilityRebuildDue = true;
      try {
        return await operation(state, info);
      } finally {
        state.nodeRoute = null;
      }
    });
    state.tail = result.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await result;
    } catch (error) {
      // A renderer that died mid-command ends that command through the detach
      // below; report the crash itself rather than the transport symptom.
      if (this.crashedTargets.has(targetId)) throw tabCrashedError();
      if (error instanceof CdpCommandTimeoutError && error.sessionId)
        throw await this.notAnsweringError(targetId, error);
      // A read changes nothing, so one whose tab debugging ended under it
      // (Chrome detaches when another extension adds a frame to the page, as
      // password managers do for their inline menu) reads again on a new
      // attachment, as does an action that has not sent input yet. A tab
      // that closed meanwhile then says so.
      if (
        (options.read || options.retryBeforeInput?.() === true) &&
        (await this.attachmentEndedUnder(state, error))
      )
        return await this.withTarget(targetId, operation);
      throw error;
    }
  }

  /** Whether an operation failed only because the debugging session of its
   * tab ended while it ran. The session's end is applied once its detach
   * event has arrived, which attached Chrome reports by polling. */
  protected async attachmentEndedUnder(state: TargetState, error: unknown): Promise<boolean> {
    if (
      !(
        error instanceof CdpSessionDetachedError ||
        error instanceof CdpProtocolError ||
        error instanceof AttachmentChangedError ||
        (error instanceof InteractionControllerError &&
          error.code === "resource_unavailable" &&
          error.retryable)
      )
    )
      return false;
    try {
      await (await this.ensureConnection()).flushEvents?.();
    } catch {
      return false;
    }
    return this.states.get(state.targetId) !== state && !this.crashedTargets.has(state.targetId);
  }

  protected async ensureTargetState(info: TargetInfo): Promise<TargetState> {
    const existing = this.states.get(info.targetId);
    if (existing) return existing;
    const inFlight = this.attaching.get(info.targetId);
    if (inFlight) return await inFlight;
    const promise = this.attachTarget(info);
    this.attaching.set(info.targetId, promise);
    try {
      return await promise;
    } finally {
      this.attaching.delete(info.targetId);
    }
  }

  /**
   * The error for a tab whose page did not answer in time. Where a dialog
   * only the person sees may hold a tab in front, it says so and how to
   * cancel it, and the tab is remembered until its page answers again.
   */
  private async notAnsweringError(
    targetId: string,
    cause: CdpCommandTimeoutError,
  ): Promise<InteractionControllerError> {
    if (!this.personDialogs || !(await this.personDialogs.inFront(targetId).catch(() => false)))
      return tabNotRespondingError(cause);
    this.unansweredTabs.add(targetId);
    const failure = new InteractionControllerError(
      "tab_not_responding",
      PAGE_NOT_ANSWERING_MESSAGE,
    );
    failure.cause = cause;
    return failure;
  }

  /**
   * Cancel a dialog only the person sees in a tab whose page did not answer:
   * hide the tab for a moment, which makes the browser close it as Cancel.
   * True once the page answers again right after; false when it answered
   * already, so there was no such dialog and the action runs as usual.
   * Otherwise it fails without a claim of a cancelled dialog.
   */
  protected async cancelPersonDialog(
    command: BrowserActionCommandValue,
    targetId: string,
  ): Promise<boolean> {
    const personDialogs = this.personDialogs!;
    if (command.browserSessionId !== this.browserSessionId)
      throw new InteractionDefiniteDriverError(
        "resource_not_found",
        "browser command targets another browser session",
      );
    if (command.controllerGeneration !== this.controllerGeneration)
      throw new InteractionDefiniteDriverError(
        "controller_stale",
        "browser command targets an earlier controller",
      );
    // The page cannot be read, so only the tab itself is checked.
    if (command.expectedTargetGeneration !== this.targetGeneration(targetId))
      throw new InteractionDefiniteDriverError(
        "target_stale",
        "browser command targets an earlier target generation",
      );
    const connection = await this.ensureConnection();
    const info = await this.requireTargetInfo(connection, targetId);
    const answersWithin = async (timeoutMs: number) => {
      try {
        await this.probing(targetId, timeoutMs, () => this.ensureTargetState(info));
        return true;
      } catch (error) {
        if (error instanceof InteractionControllerError && error.code === "tab_not_responding")
          return false;
        throw error;
      }
    };
    // The person may have answered it meanwhile.
    if (await answersWithin(UNANSWERED_PROBE_TIMEOUT_MS)) return false;
    const hidden = await personDialogs.hideForAMoment(targetId);
    if (hidden === "unavailable")
      throw new InteractionDefiniteDriverError(
        "tab_not_responding",
        DIALOG_NOT_CANCELLABLE_MESSAGE,
      );
    // A tab not in front holds no such dialog: the browser closes them itself
    // there. Nothing was switched.
    if (hidden === "not_front")
      throw new InteractionDefiniteDriverError("tab_not_responding", PAGE_STILL_BUSY_MESSAGE);
    // A page such a dialog held answers right away once it closed; one that
    // does not is most likely busy (one whose work happens to end just then
    // cannot be told apart, nor a dialog whose page answers only later).
    if (!(await answersWithin(HIDDEN_TAB_ANSWER_TIMEOUT_MS)))
      throw new InteractionDefiniteDriverError(
        "tab_not_responding",
        PAGE_NOT_ANSWERING_HIDDEN_MESSAGE,
      );
    return true;
  }

  /** Run `work` with attaching to the tab bounded by `timeoutMs`. */
  protected async probing<T>(
    targetId: string,
    timeoutMs: number,
    work: () => Promise<T>,
  ): Promise<T> {
    this.probeDeadlines.set(targetId, timeoutMs);
    try {
      return await work();
    } finally {
      this.probeDeadlines.delete(targetId);
    }
  }

  private async attachTarget(info: TargetInfo): Promise<TargetState> {
    const connection = await this.ensureConnection();
    const authorityGeneration = this.targetPhysicalGeneration(info.targetId);
    const attached = await connection.send<{ sessionId?: unknown }>("Target.attachToTarget", {
      targetId: info.targetId,
      flatten: true,
    });
    if (typeof attached.sessionId !== "string") throw new Error("CDP did not attach the target");
    const sessionId = attached.sessionId;
    this.attachingSessions.set(info.targetId, sessionId);
    // A tab whose renderer already died answers no page command; Chrome says so
    // on Inspector.enable. Watch for it so attachment fails fast instead of
    // hanging every later command until its timeout.
    let signalCrash: () => void = () => undefined;
    const crashed = new Promise<null>((resolve) => {
      signalCrash = () => resolve(null);
    });
    const stopCrashWatch = connection.on("Inspector.targetCrashed", () => signalCrash(), sessionId);
    // Only the crash signal matters here; a slow or unsupported enable must not
    // replace the real initialization outcome.
    void connection.send("Inspector.enable", {}, { sessionId }).catch(() => undefined);
    let frame: MainFrame;
    let loadingRestored = false;
    const viewport = this.viewportFor(info.targetId);
    let attachTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const initialized = (async () => {
        await Promise.all([
          // Runtime stays disabled: a page can detect an enabled Runtime
          // domain (it serializes every console argument), the common
          // automation tell. Console messages and exceptions are read on
          // demand instead (harvestRuntimeDiagnostics).
          connection.send("Page.enable", {}, { sessionId }),
          // Lightpanda 0.3.5 does not replay earlier console messages when
          // Runtime is enabled, so an on-demand read would find nothing. It
          // keeps Runtime enabled and reports them as they happen.
          ...(this.engine === "lightpanda"
            ? [connection.send("Runtime.enable", {}, { sessionId })]
            : []),
          connection.send("DOM.enable", {}, { sessionId }),
          connection.send("Accessibility.enable", {}, { sessionId }),
          connection.send("Network.enable", {}, { sessionId }),
          connection.send("Log.enable", {}, { sessionId }),
        ]);
        await this.applyEmulation(connection, sessionId);
        if (viewport) await this.applyViewport(connection, sessionId, viewport);
        return await this.mainFrame(sessionId);
      })();
      // Checking whether a tab that did not answer before answers now waits
      // briefly; using it waits the full time, as a slow page may need.
      const probeDeadline = this.probeDeadlines.get(info.targetId);
      const attachTimeoutMs =
        this.attachTimeoutMs !== undefined && probeDeadline !== undefined
          ? Math.min(this.attachTimeoutMs, probeDeadline)
          : this.attachTimeoutMs;
      const outcome = await Promise.race([
        initialized,
        crashed,
        ...(attachTimeoutMs === undefined
          ? []
          : [
              new Promise<never>((_resolve, reject) => {
                attachTimer = setTimeout(() => {
                  void initialized.catch(() => undefined);
                  reject(new CdpCommandTimeoutError("Page.enable", sessionId));
                }, attachTimeoutMs);
                attachTimer.unref?.();
              }),
            ]),
      ]);
      if (!outcome) {
        // Detaching below ends the enables still waiting on the dead renderer.
        void initialized.catch(() => undefined);
        const loadUntil = this.restoredTargets.get(info.targetId);
        if (loadUntil === null || (loadUntil !== undefined && Date.now() < loadUntil)) {
          // A reopened tab Chrome has not loaded yet: load its page now, as
          // switching to it would but without activating it, and attach
          // again once it has a renderer.
          if (loadUntil === null) {
            this.restoredTargets.set(info.targetId, Date.now() + RESTORED_TAB_LOAD_TIMEOUT_MS);
            await connection
              .send("Page.reload", {}, { sessionId, timeoutMs: RESTORED_TAB_RELOAD_TIMEOUT_MS })
              .catch(() => undefined);
          }
          loadingRestored = true;
          throw new InteractionControllerError(
            "resource_unavailable",
            "Browser tab is loading its page",
            true,
          );
        }
        this.restoredTargets.delete(info.targetId);
        this.crashedTargets.add(info.targetId);
        throw tabCrashedError();
      }
      frame = outcome;
      if (
        this.attachingSessions.get(info.targetId) !== sessionId ||
        this.targetPhysicalGeneration(info.targetId) !== authorityGeneration
      ) {
        throw new InteractionControllerError(
          "resource_unavailable",
          "Browser tab detached during attachment",
          true,
        );
      }
    } catch (error) {
      // Failed initialization never enters states, so normal target cleanup cannot
      // find it. Release only this CDP attachment; preserve the page and profile.
      await connection
        .send("Target.detachFromTarget", { sessionId }, { timeoutMs: 500 })
        .catch(() => undefined);
      if (loadingRestored) {
        await delay(RESTORED_TAB_ATTACH_INTERVAL_MS);
        return await this.attachTarget(info);
      }
      if (error instanceof CdpCommandTimeoutError && error.sessionId)
        throw await this.notAnsweringError(info.targetId, error);
      throw error;
    } finally {
      if (attachTimer !== undefined) clearTimeout(attachTimer);
      stopCrashWatch();
      if (this.attachingSessions.get(info.targetId) === sessionId)
        this.attachingSessions.delete(info.targetId);
    }
    this.crashedTargets.delete(info.targetId);
    this.unansweredTabs.delete(info.targetId);
    // The same document as when the tab's last attachment ended keeps that
    // attachment's authority: its target, document and frame generations and
    // element references.
    const ended = this.endedAttachments.get(info.targetId);
    this.endedAttachments.delete(info.targetId);
    const resumed =
      ended?.replacedBy === authorityGeneration &&
      ended.loaderId === frame.loaderId &&
      ended.frameId === frame.id
        ? ended
        : null;
    const stateAuthority = resumed?.authorityGeneration ?? authorityGeneration;
    // A reopened tab whose page this attachment started shows it once it
    // has loaded, as a tab Chrome restored itself does.
    const startedRestoredLoad = typeof this.restoredTargets.get(info.targetId) === "number";
    this.restoredTargets.delete(info.targetId);
    const state: TargetState = {
      targetId: info.targetId,
      sessionId,
      authorityGeneration: stateAuthority,
      actionEffectCount: 0,
      ...(startedRestoredLoad ? { startedRestoredPage: true as const } : {}),
      unsettledHitTargetGuards: [],
      createdAt: this.firstSeen(info.targetId),
      frame,
      documentGeneration: documentGeneration(
        this.controllerGeneration,
        stateAuthority,
        info.targetId,
        frame.loaderId,
      ),
      frameGeneration: frameGeneration(
        this.controllerGeneration,
        stateAuthority,
        info.targetId,
        frame.id,
      ),
      committedLoaders: [frame.loaderId],
      abandonedLoaders: [],
      mainFrameCommits: 0,
      documentCommits: 0,
      inputFence: null,
      // Element references of a resumed document resolve as before; the next
      // full read still rebuilds the snapshot.
      accessibility: resumed?.accessibility ?? null,
      accessibilityRebuiltAt: 0,
      accessibilityNodeCount: null,
      accessibilityRebuildDue: true,
      accessibilityBounded: resumed?.accessibilityBounded ?? false,
      // A resumed document keeps its generation, and a document that drew
      // once still draws: input to it needs no new capture, which another
      // extension's frame in the page could refuse.
      ...(resumed?.inputDrawnDocument !== undefined
        ? { inputDrawnDocument: resumed.inputDrawnDocument }
        : {}),
      dialog: null,
      diagnostics: {
        consoleErrorCount: 0,
        failedRequestCount: 0,
        downloadCount: 0,
        pageErrorCount: 0,
      },
      diagnosticEntries: [],
      diagnosticSequence: 0,
      droppedDiagnosticSequence: 0,
      requestEntries: [],
      droppedRequestSequence: 0,
      runtimeDiagnosticKeys: new Set(),
      inflightRequests: new Set(),
      networkTrackingOverflow: false,
      failedRequests: new Set(),
      requests: new Map(),
      lastNetworkActivityAt: Date.now(),
      networkActivitySequence: 0,
      navigationSequence: 0,
      navigationPending: false,
      screencasts: new Map(),
      capturesRunning: new Map(),
      tail: Promise.resolve(),
      unsubscribe: [],
      oopifs: new Map(),
      workers: new Map(),
      nodeRoute: null,
      ...(viewport
        ? {
            emulatedViewport: {
              width: viewport.width,
              height: viewport.height,
              deviceScaleFactor: viewport.deviceScaleFactor,
            },
            touchEmulated: viewport.mobile,
          }
        : {}),
    };
    state.unsubscribe.push(
      connection.on("Inspector.targetCrashed", () => this.onTargetCrashed(state), sessionId),
      connection.on(
        "Page.frameNavigated",
        (event) => this.onFrameNavigated(state, event),
        sessionId,
      ),
      // A click that submits a form or follows a link starts a navigation the
      // renderer reports before it answers the click, while the request and the
      // new document come later. These events let an action wait for it.
      connection.on(
        "Page.frameRequestedNavigation",
        (event) => {
          if (event.params.disposition === "currentTab") this.onNavigationStarted(state, event);
        },
        sessionId,
      ),
      connection.on(
        "Page.frameStartedNavigating",
        (event) => {
          const type = event.params.navigationType;
          if (type !== "sameDocument" && type !== "historySameDocument")
            this.onNavigationStarted(state, event);
        },
        sessionId,
      ),
      connection.on(
        "Page.frameStoppedLoading",
        (event) => {
          if (event.params.frameId !== state.frame.id) return;
          state.navigationPending = false;
          this.endActionNavigationWatch(state);
        },
        sessionId,
      ),
      // A same-document navigation (a history entry made by pushState, a
      // fragment) commits without a new loader or frameNavigated event.
      connection.on(
        "Page.navigatedWithinDocument",
        (event) => {
          if (event.params.frameId === state.frame.id) state.mainFrameCommits += 1;
        },
        sessionId,
      ),
      ...(this.engine === "lightpanda"
        ? [
            connection.on(
              "Runtime.consoleAPICalled",
              (event) => this.appendRuntimeDiagnostic(state, "console", event.params),
              sessionId,
            ),
            connection.on(
              "Runtime.exceptionThrown",
              (event) => this.appendRuntimeDiagnostic(state, "page_error", event.params),
              sessionId,
            ),
          ]
        : []),
      ...this.trackNetwork(connection, state, sessionId, true),
      connection.on(
        "Page.javascriptDialogOpening",
        (event) => {
          state.dialog = browserDialog(event.params, this.timestamp());
        },
        sessionId,
      ),
      connection.on(
        "Page.javascriptDialogClosed",
        () => {
          state.dialog = null;
          // A click the dialog interrupted left its guard armed; with the
          // dialog gone, nothing is left for it to judge.
          void this.settleUnsettledHitTargetGuards(state).catch(() => undefined);
        },
        sessionId,
      ),
    );
    if (resumed) this.targetPhysicalGenerations.set(info.targetId, stateAuthority);
    this.states.set(info.targetId, state);
    if (this.engine === "chromium") {
      try {
        await this.attachFrameSessions(connection, state, sessionId, state.unsubscribe);
      } catch (error) {
        // Without OOPIF sessions cross-origin frames stay opaque, as before.
        if (error instanceof CdpTransportError) throw error;
      }
    }
    if (startedRestoredLoad) {
      // Best effort: a page still loading after this is observed as it is.
      await this.waitForRestoredPage(state, info.url).catch(() => undefined);
    }
    return state;
  }

  /** Wait until a reopened tab whose page this driver started shows that
   * page (not the empty document a new renderer starts with) and has parsed
   * it, as long as RESTORED_TAB_LOAD_TIMEOUT_MS. */
  private async waitForRestoredPage(state: TargetState, url: string): Promise<void> {
    const blank = isBlankTabUrl(url);
    const deadline = Date.now() + RESTORED_TAB_LOAD_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        const value = await this.evaluate(
          state,
          `document.readyState !== "loading" && (${blank} || location.href !== "about:blank")`,
        );
        if (value === true) return;
      } catch (error) {
        if (!missingExecutionContext(error)) throw error;
      }
      await delay(25);
    }
  }

  private onNavigationStarted(state: TargetState, event: CdpEvent): void {
    if (event.params.frameId !== state.frame.id) return;
    state.navigationPending = true;
    state.navigationSequence += 1;
    this.watchActionNavigation(state, event);
  }

  /** Headed Chromium can acknowledge a background target before its first URL
   * reaches Target.getTargets/Page.getFrameTree. Do not expose that transient
   * empty document (or fail after the tab was already created); wait for the
   * exact returned target to become observable while keeping it unfocused. */
  protected async waitForCreatedTargetInfo(
    connection: BrowserCdpConnection,
    targetId: string,
  ): Promise<TargetInfo> {
    const deadline = Date.now() + TARGET_CREATION_SETTLE_TIMEOUT_MS;
    let last: TargetInfo | null = null;
    do {
      last =
        (await this.targetInfos(connection)).find((candidate) => candidate.targetId === targetId) ??
        null;
      if (last && isVisibleTarget(last) && absoluteTargetUrl(last.url)) return last;
      await delay(25);
    } while (Date.now() < deadline);
    if (!last || !isVisibleTarget(last)) {
      throw new InteractionDefiniteDriverError("target_not_found", "browser target does not exist");
    }
    throw new InteractionDefiniteDriverError(
      "timeout",
      "browser target did not become observable",
      true,
    );
  }

  protected async waitForCreatedTargetFrame(state: TargetState): Promise<void> {
    const deadline = Date.now() + TARGET_CREATION_SETTLE_TIMEOUT_MS;
    do {
      await this.refreshFrame(state);
      if (absoluteTargetUrl(state.frame.url)) return;
      await delay(25);
    } while (Date.now() < deadline);
    throw new InteractionDefiniteDriverError(
      "timeout",
      "browser target document did not become observable",
      true,
    );
  }

  private onFrameNavigated(state: TargetState, event: CdpEvent): void {
    if (!isRecord(event.params.frame) || typeof event.params.frame.parentId === "string") return;
    const frame = event.params.frame;
    if (
      typeof frame.id !== "string" ||
      typeof frame.loaderId !== "string" ||
      typeof frame.url !== "string"
    ) {
      return;
    }
    // Some CDP-compatible engines omit `parentId` on child-frame navigation
    // events. A page target has one established main-frame id, so never let a
    // malformed child event invalidate the top-level document generation.
    // `refreshFrame` still detects the exceptional case where the real main
    // frame id itself changes.
    if (frame.id !== state.frame.id) return;
    state.navigationPending = false;
    state.mainFrameCommits += 1;
    this.endActionNavigationWatch(state);
    if (frame.loaderId !== state.frame.loaderId) {
      // The previous document and its frames are gone. Chromium does not
      // always report their unfinished requests (a WebUI start page's
      // resources, for one), so they must not keep the new page loading.
      for (const requestId of [...state.inflightRequests]) {
        const loaderId = state.requests.get(requestId)?.loaderId;
        if (loaderId == null || loaderId === frame.loaderId) continue;
        state.inflightRequests.delete(requestId);
        state.requests.delete(requestId);
      }
    }
    const replaced = frame.loaderId !== state.frame.loaderId;
    this.adoptMainFrame(state, { id: frame.id, loaderId: frame.loaderId, url: frame.url });
    // Any main-frame commit can change the page's content, so its snapshot
    // is read again even when the loader id stayed the same.
    if (!replaced) state.accessibility = null;
  }

  /**
   * The tab's renderer died. Nothing will answer its pending or later page
   * commands, so detach: that ends every command waiting on it at once, and
   * the next use re-attaches and reports the crash immediately.
   */
  private onTargetCrashed(state: TargetState): void {
    if (this.states.get(state.targetId) !== state) return;
    this.crashedTargets.add(state.targetId);
    const forget = () => {
      if (this.states.get(state.targetId) !== state) return;
      this.targetPhysicalGenerations.set(state.targetId, randomUUID());
      // A crashed page is never the same document again.
      this.endedAttachments.delete(state.targetId);
      this.removeState(state.targetId, true);
    };
    void this.ensureConnection()
      .then((connection) =>
        connection.send(
          "Target.detachFromTarget",
          { sessionId: state.sessionId },
          { timeoutMs: 1_000 },
        ),
      )
      .catch(() => undefined)
      .finally(forget);
  }
}

/** The accessibility tree a page is read through, bounded for very large pages. @internal */
class BrowserAccessibilityReader extends BrowserAttachments {
  /**
   * Accessibility nodes of every cross-origin iframe, each document root
   * placed under its `<iframe>` owner and described with the frame's origin.
   * A frame that detaches or navigates mid-read is omitted from this snapshot.
   */
  private async oopifAccessibility(
    state: TargetState,
    pageFrames: readonly MainFrame[],
    pageNodes: readonly CdpAxNode[],
    rebuild: boolean,
    budget: AccessibilityBudget | null = null,
  ): Promise<CdpAxNode[]> {
    const connection = await this.ensureConnection();
    const known = [...pageNodes];
    const merged: CdpAxNode[] = [];
    const framesBySession = new Map<string, Set<string>>([
      [state.sessionId, new Set(pageFrames.map((frame) => frame.id))],
    ]);
    // Outer frames first, so a nested frame's owner is already merged.
    const pending = [...state.oopifs.values()];
    for (let round = 0; pending.length > 0 && round < 8; round += 1) {
      for (const oopif of pending.splice(0)) {
        const parentFrames = framesBySession.get(oopif.parentSessionId);
        if (!parentFrames) {
          pending.push(oopif);
          continue;
        }
        try {
          const frames = flattenFrameTree(await this.frameTree(oopif.sessionId));
          oopif.frameIds = new Set(frames.map((frame) => frame.id));
          framesBySession.set(oopif.sessionId, oopif.frameIds);
          const owner = await connection.send<{ backendNodeId?: unknown }>(
            "DOM.getFrameOwner",
            { frameId: oopif.frameId },
            { sessionId: oopif.parentSessionId },
          );
          const ownerNode = known.find(
            (node) =>
              typeof node.frameId === "string" &&
              parentFrames.has(node.frameId) &&
              node.backendDOMNodeId === owner.backendNodeId,
          );
          if (!ownerNode || typeof ownerNode.nodeId !== "string") continue;
          if (rebuild) await this.rebuildAccessibility(oopif.sessionId);
          const nodes = await this.collectAccessibilityFrames(oopif.sessionId, frames, budget);
          const ids = new Set(nodes.map((node) => node.nodeId));
          const origin = frameOrigin(frames[0]?.url);
          for (const node of nodes) {
            if (node.frameId !== oopif.frameId || typeof node.nodeId !== "string") continue;
            if (typeof node.parentId === "string" && ids.has(node.parentId)) continue;
            node.parentId = ownerNode.nodeId;
            ownerNode.childIds = [
              ...(Array.isArray(ownerNode.childIds) ? ownerNode.childIds : []),
              node.nodeId,
            ];
            if (origin) node.description = { value: `Cross-origin frame ${origin}` };
          }
          known.push(...nodes);
          merged.push(...nodes);
        } catch (error) {
          if (error instanceof CdpTransportError) throw error;
          // A frame too large to read whole makes the whole read bounded.
          if (error instanceof CdpResponseRefusedError && !budget) throw error;
        }
      }
    }
    return merged;
  }

  /**
   * The tab's accessibility nodes with what a person sees put right (see
   * PAGE_FACTS_EXPRESSION), in every frame they come from, the page's own and
   * each cross-origin frame's through its session: content a frame hides
   * with aria-hidden while a person can see and press it, such as an open
   * menu whose markup was never updated, joins the tree with the role and
   * name the page gives it, so the outline lists it and locators find it.
   * Every read looks at each frame: Chromium can leave a hidden subtree out
   * of its tree altogether (an aria-hidden container whose content arrived
   * later), so the tree cannot tell when there is nothing to reveal. Best
   * effort: a frame that cannot be read this way keeps the tree Chromium
   * gave.
   */
  private async withPageFacts(
    state: TargetState,
    nodes: CdpAxNode[],
    pageFrames: readonly MainFrame[],
  ): Promise<CdpAxNode[]> {
    if (this.engine === "lightpanda") return nodes;
    const read = new Set<string>();
    for (const node of nodes) if (typeof node.frameId === "string") read.add(node.frameId);
    const frames = [
      ...pageFrames.map((frame) => ({ sessionId: state.sessionId, frameId: frame.id })),
      ...[...state.oopifs.values()].flatMap((oopif) =>
        [...oopif.frameIds].map((frameId) => ({ sessionId: oopif.sessionId, frameId })),
      ),
    ].filter((frame) => read.has(frame.frameId));
    let result = nodes;
    for (let offset = 0; offset < frames.length; offset += ACCESSIBILITY_FRAME_CONCURRENCY) {
      const batch = frames.slice(offset, offset + ACCESSIBILITY_FRAME_CONCURRENCY);
      const facts = await Promise.all(
        batch.map((frame) => this.pageFacts(frame.sessionId, frame.frameId)),
      );
      for (const [index, found] of facts.entries())
        if (found) result = withPageAccessibilityFacts(result, batch[index]!.frameId, found);
    }
    return result;
  }

  /** One frame's page facts, read in its session; null when it has none or
   * cannot be read. */
  private async pageFacts(
    sessionId: string,
    frameId: string,
  ): Promise<PageAccessibilityFacts | null> {
    const connection = await this.ensureConnection();
    const objectGroup = `opengeni-page-facts-${this.createId()}`;
    try {
      const world = await connection.send<{ executionContextId?: unknown }>(
        "Page.createIsolatedWorld",
        { frameId, worldName: "opengeni-dom-read" },
        { sessionId, timeoutMs: 2_000 },
      );
      if (!Number.isSafeInteger(world.executionContextId)) return null;
      const evaluated = await connection.send<{ result?: unknown; exceptionDetails?: unknown }>(
        "Runtime.evaluate",
        {
          contextId: world.executionContextId,
          expression: PAGE_FACTS_EXPRESSION,
          objectGroup,
          returnByValue: false,
        },
        { sessionId, timeoutMs: 2_000 },
      );
      if (
        evaluated.exceptionDetails ||
        !isRecord(evaluated.result) ||
        typeof evaluated.result.objectId !== "string"
      )
        return null;
      const properties = await connection.send<{ result?: unknown }>(
        "Runtime.getProperties",
        { objectId: evaluated.result.objectId, ownProperties: true },
        { sessionId, timeoutMs: 2_000 },
      );
      if (!Array.isArray(properties.result)) return null;
      const byIndex = new Map<number, Record<string, unknown>>();
      for (const property of properties.result) {
        if (!isRecord(property) || !isRecord(property.value)) continue;
        const index = Number(property.name);
        if (Number.isSafeInteger(index) && index >= 0) byIndex.set(index, property.value);
      }
      const encoded = byIndex.get(0)?.value;
      if (typeof encoded !== "string") return null;
      const parsed: unknown = JSON.parse(encoded);
      if (!isRecord(parsed) || !Array.isArray(parsed.revealed)) return null;
      const backendIds = new Map<number, number>();
      await Promise.all(
        [...byIndex.keys()]
          .filter((index) => index > 0)
          .map(async (index) => {
            const objectId = byIndex.get(index)?.objectId;
            if (typeof objectId !== "string") return;
            const described = await connection
              .send<{ node?: unknown }>(
                "DOM.describeNode",
                { objectId },
                { sessionId, timeoutMs: 2_000 },
              )
              .catch(() => null);
            const backendNodeId = isRecord(described?.node) ? described.node.backendNodeId : null;
            if (typeof backendNodeId === "number") backendIds.set(index - 1, backendNodeId);
          }),
      );
      const backendOf = (index: unknown): number | null =>
        typeof index === "number" ? (backendIds.get(index) ?? null) : null;
      const roots = new Map<number, number[]>();
      for (const root of Array.isArray(parsed.roots) ? parsed.roots : []) {
        if (!Array.isArray(root) || typeof root[0] !== "number" || !Array.isArray(root[1]))
          continue;
        roots.set(
          root[0],
          root[1].flatMap((index: unknown) => {
            const backendNodeId = backendOf(index);
            return backendNodeId === null ? [] : [backendNodeId];
          }),
        );
      }
      const revealed = parsed.revealed.map((fact: unknown, factIndex: number) => {
        if (!Array.isArray(fact) || fact.length !== 5) return null;
        const [index, role, name, states, parent] = fact;
        const backendNodeId = backendOf(index);
        if (
          backendNodeId === null ||
          typeof role !== "string" ||
          typeof name !== "string" ||
          typeof parent !== "number"
        )
          return null;
        return {
          backendNodeId,
          role: role.slice(0, 64),
          name,
          properties: (Array.isArray(states) ? states : []).flatMap((entry: unknown) =>
            Array.isArray(entry) && typeof entry[0] === "string"
              ? [{ name: entry[0], value: { value: entry[1] } }]
              : [],
          ),
          parent,
          ancestors: roots.get(factIndex) ?? [],
        };
      });
      return { revealed };
    } catch (error) {
      // The page navigated or went away while it was read; the tree stays.
      if (error instanceof CdpTransportError && !(error instanceof CdpCommandTimeoutError))
        throw error;
      return null;
    } finally {
      void connection
        .send("Runtime.releaseObjectGroup", { objectGroup }, { sessionId })
        .catch(() => undefined);
    }
  }

  /**
   * Read the tab's accessibility tree, first rebuilding Chromium's tree when
   * accessibilityRebuildWanted says this read should.
   */
  protected async refreshAccessibility(
    state: TargetState,
    read: AccessibilityRead = "read",
  ): Promise<CdpAccessibilitySnapshot> {
    const rebuilding =
      this.engine !== "lightpanda" &&
      accessibilityRebuildWanted({
        read,
        lastNodeCount: state.accessibilityNodeCount,
        firstReadOfCall: state.accessibilityRebuildDue,
        msSinceRebuild: Date.now() - state.accessibilityRebuiltAt,
      });
    let rebuildPending = rebuilding;
    let switchedToBounded = false;
    let framesChanged = false;
    for (let attempt = 0; attempt < ACCESSIBILITY_SNAPSHOT_ATTEMPTS; attempt += 1) {
      if (framesChanged) {
        framesChanged = false;
        await delay(ACCESSIBILITY_SETTLE_PAUSES_MS[attempt - 1] ?? 0);
      }
      const before = flattenFrameTree(await this.frameTree(state.sessionId));
      // The snapshot carries the current document's generation, so it must be
      // read from that document: a commit since the frame was last read makes
      // the new page current first, and the read starts over.
      const main = before[0];
      if (main && (main.loaderId !== state.frame.loaderId || main.id !== state.frame.id)) {
        this.assertCurrentTargetState(state);
        this.adoptMainFrame(state, main);
        framesChanged = true;
        continue;
      }
      if (rebuildPending) await this.rebuildAccessibility(state.sessionId);
      rebuildPending = false;
      state.accessibilityRebuildDue = false;
      // A tree too large to read whole (one CDP message, or one observation)
      // is read again within a node budget; the tab stays bounded until a
      // bounded read finds the whole tree within it.
      const budget =
        state.accessibilityBounded && this.engine !== "lightpanda"
          ? await this.boundedAccessibilityBudget(state)
          : null;
      const toBounded = (error: unknown): boolean => {
        if (
          budget !== null ||
          switchedToBounded ||
          this.engine === "lightpanda" ||
          !(
            error instanceof CdpResponseRefusedError ||
            error instanceof CdpAccessibilityTreeTooLargeError
          )
        )
          return false;
        state.accessibilityBounded = true;
        switchedToBounded = true;
        return true;
      };
      let nodes: CdpAxNode[];
      const protectionBefore = await this.readPageProtection(state);
      try {
        nodes = await this.collectAccessibilityFrames(state.sessionId, before, budget);
        if (state.oopifs.size > 0)
          nodes.push(...(await this.oopifAccessibility(state, before, nodes, rebuilding, budget)));
      } catch (error) {
        if (toBounded(error)) {
          // The switch is not a retry for a moving page: keep its attempts.
          attempt -= 1;
          continue;
        }
        throw error;
      }
      const after = flattenFrameTree(await this.frameTree(state.sessionId));
      if (frameTreeFingerprint(before) !== frameTreeFingerprint(after)) {
        framesChanged = true;
        continue;
      }
      nodes = await this.withPageFacts(state, nodes, before);
      const protectionAfter = await this.readPageProtection(state);
      nodes = this.protectAccessibility(nodes, protectionBefore, protectionAfter);
      let accessibility: CdpAccessibilitySnapshot;
      try {
        accessibility = normalizeCdpAccessibilityTree({
          nodes,
          controllerGeneration: this.controllerGeneration,
          targetId: state.targetId,
          documentGeneration: state.documentGeneration,
          ...(budget ? { unreadCount: budget.unread } : {}),
        });
      } catch (error) {
        if (toBounded(error)) {
          // The switch is not a retry for a moving page: keep its attempts.
          attempt -= 1;
          continue;
        }
        throw error;
      }
      this.assertCurrentTargetState(state);
      if (budget) state.accessibilityBounded = budget.unread > 0;
      state.accessibility = accessibility;
      state.accessibilityReadAtEffect = state.actionEffectCount;
      state.accessibilityNodeCount = nodes.length;
      if (rebuilding) state.accessibilityRebuiltAt = Date.now();
      return accessibility;
    }
    throw new CdpFrameTreeUnsettledError();
  }

  /** Read-only renderer snapshot of the page's password, card and private
   * fields (see sensitiveFieldReason), including closed shadow roots, so
   * their values stay out of observations. A frame whose snapshot fails (an
   * older attached-Chrome extension, a frame gone mid-read) is read without
   * it: this never withholds a read. */
  protected async readPageProtection(state: TargetState): Promise<PageProtection> {
    this.assertCurrentTargetState(state);
    const connection = await this.ensureConnection();
    const combined: PageProtection = { nodes: new Map() };
    const sessions = [
      state.sessionId,
      ...[...state.oopifs.values()].map((frame) => frame.sessionId),
    ];
    for (const sessionId of new Set(sessions)) {
      let protection: PageProtection;
      try {
        protection = pageProtection(
          await connection.send(
            "DOMSnapshot.captureSnapshot",
            { computedStyles: [] },
            { sessionId },
          ),
        );
      } catch {
        continue;
      }
      for (const [key, reason] of protection.nodes) combined.nodes.set(key, reason);
    }
    this.assertCurrentTargetState(state);
    return combined;
  }

  protected protectAccessibility(
    nodes: CdpAxNode[],
    ...protections: PageProtection[]
  ): CdpAxNode[] {
    return nodes.map((node) => {
      const key =
        typeof node.frameId === "string" && typeof node.backendDOMNodeId === "number"
          ? protectedNodeKey(node.frameId, node.backendDOMNodeId)
          : null;
      const reason =
        key === null
          ? undefined
          : protections.map((protection) => protection.nodes.get(key)).find(Boolean);
      return reason ? { ...node, protectedReason: reason } : node;
    });
  }

  /**
   * Chromium updates its accessibility tree incrementally and can miss a
   * change: content assigned to a shadow-root slot after that slot was laid
   * out stays out of the tree (or is reported as not rendered) while it is
   * on screen, so a custom context menu can be visible yet absent. Restarting
   * the domain makes the next read build the tree from the current DOM and
   * layout, at some cost on large pages, so refreshAccessibility rebuilds it
   * only for the reads that matter. DOM-backed node ids are DOM node ids, so
   * refs survive the rebuild (see normalizeCdpAccessibilityTree for the
   * others).
   */
  private async rebuildAccessibility(sessionId: string): Promise<void> {
    if (this.engine === "lightpanda") return;
    const connection = await this.ensureConnection();
    await connection.send("Accessibility.disable", {}, { sessionId });
    await connection.send("Accessibility.enable", {}, { sessionId });
  }

  private async collectAccessibilityFrames(
    sessionId: string,
    frames: readonly MainFrame[],
    budget: AccessibilityBudget | null = null,
  ): Promise<CdpAxNode[]> {
    if (budget) {
      // One shared budget, so frames are read in order: the outer page first.
      const nodes: CdpAxNode[] = [];
      for (const [index, frame] of frames.entries()) {
        if (budget.remaining <= 0) break;
        try {
          nodes.push(...(await this.boundedAccessibilityFrame(sessionId, frame, budget)));
        } catch (error) {
          // A child frame that went away is left out; the frame-tree check
          // after the read starts over if the page itself changed.
          if (index === 0 || !(error instanceof CdpProtocolError)) throw error;
        }
      }
      return nodes;
    }
    const nodes: CdpAxNode[] = [];
    for (let offset = 0; offset < frames.length; offset += ACCESSIBILITY_FRAME_CONCURRENCY) {
      const batch = frames.slice(offset, offset + ACCESSIBILITY_FRAME_CONCURRENCY);
      const results = await Promise.allSettled(
        batch.map(async (frame) => ({
          frame,
          nodes: await this.accessibilityFrame(sessionId, frame),
        })),
      );
      const hasFailure = results.some((result) => result.status === "rejected");
      const current = hasFailure
        ? new Map(
            flattenFrameTree(await this.frameTree(sessionId)).map((frame) => [frame.id, frame]),
          )
        : null;
      for (const [index, result] of results.entries()) {
        if (result.status === "fulfilled") {
          nodes.push(...result.value.nodes);
          continue;
        }
        const currentFrame = current?.get(batch[index]!.id);
        if (currentFrame) nodes.push(...(await this.accessibilityFrame(sessionId, currentFrame)));
      }
    }
    return nodes;
  }

  private async accessibilityFrame(sessionId: string, frame: MainFrame): Promise<CdpAxNode[]> {
    const connection = await this.ensureConnection();
    const response = await connection.send<{ nodes?: unknown }>(
      "Accessibility.getFullAXTree",
      { frameId: frame.id },
      { sessionId },
    );
    if (!Array.isArray(response.nodes)) {
      throw new Error("CDP returned an invalid accessibility tree");
    }
    return namespaceCdpAccessibilityFrame(
      frame.id,
      response.nodes as CdpAxNode[],
      `${frame.id}\0${frame.loaderId}`,
    );
  }

  /**
   * A tab's budget for one bounded read, anchored on what is on screen: the
   * accessibility nodes of the elements under a grid of viewport points, and
   * their ancestors. A long list then keeps the part the viewport shows, so
   * scrolling brings other parts into the outline.
   */
  private async boundedAccessibilityBudget(state: TargetState): Promise<AccessibilityBudget> {
    const budget: AccessibilityBudget = {
      remaining: BOUNDED_ACCESSIBILITY_NODES,
      unread: 0,
      anchors: new Set(),
      anchorFrameId: state.frame.id,
    };
    const connection = await this.ensureConnection();
    const sessionId = state.sessionId;
    const objectGroup = `opengeni-ax-anchors-${this.createId()}`;
    try {
      const world = await connection.send<{ executionContextId?: unknown }>(
        "Page.createIsolatedWorld",
        { frameId: state.frame.id, worldName: "opengeni-dom-read" },
        { sessionId, timeoutMs: 2_000 },
      );
      if (typeof world.executionContextId !== "number") return budget;
      const { columns, rows } = BOUNDED_ACCESSIBILITY_ANCHOR_GRID;
      const evaluated = await connection.send<{ result?: { objectId?: unknown } }>(
        "Runtime.evaluate",
        {
          contextId: world.executionContextId,
          objectGroup,
          expression: `(() => {
            const found = new Set();
            for (let y = 1; y <= ${rows}; y++)
              for (let x = 1; x <= ${columns}; x++) {
                const element = document.elementFromPoint(
                  (innerWidth * (x - 0.5)) / ${columns}, (innerHeight * (y - 0.5)) / ${rows});
                if (element) found.add(element);
              }
            return [...found];
          })()`,
        },
        { sessionId, timeoutMs: 2_000 },
      );
      const objectId = evaluated.result?.objectId;
      if (typeof objectId !== "string") return budget;
      const properties = await connection.send<{ result?: unknown }>(
        "Runtime.getProperties",
        { objectId, ownProperties: true },
        { sessionId, timeoutMs: 2_000 },
      );
      const elements = (Array.isArray(properties.result) ? properties.result : []).flatMap(
        (property: unknown) =>
          isRecord(property) &&
          typeof property.name === "string" &&
          /^\d+$/u.test(property.name) &&
          isRecord(property.value) &&
          typeof property.value.objectId === "string"
            ? [property.value.objectId]
            : [],
      );
      const chains = await Promise.allSettled(
        elements.map(async (elementId) => {
          const described = await connection.send<{ node?: unknown }>(
            "DOM.describeNode",
            { objectId: elementId },
            { sessionId, timeoutMs: 2_000 },
          );
          const backendNodeId = isRecord(described.node) ? described.node.backendNodeId : null;
          if (typeof backendNodeId !== "number") return [];
          const chain = await connection.send<{ nodes?: unknown }>(
            "Accessibility.getAXNodeAndAncestors",
            { backendNodeId },
            { sessionId, timeoutMs: 2_000 },
          );
          return Array.isArray(chain.nodes) ? chain.nodes : [];
        }),
      );
      for (const chain of chains) {
        if (chain.status !== "fulfilled") continue;
        for (const node of chain.value) {
          if (isRecord(node) && typeof node.nodeId === "string") budget.anchors.add(node.nodeId);
        }
      }
    } catch (error) {
      // Without anchors the read still covers the page from its root.
      if (error instanceof CdpTransportError && !(error instanceof CdpCommandTimeoutError))
        throw error;
    } finally {
      void connection
        .send("Runtime.releaseObjectGroup", { objectGroup }, { sessionId })
        .catch(() => undefined);
    }
    return budget;
  }

  /**
   * One frame's accessibility tree read within a node budget, for a page
   * whose whole tree is too large to read at once. Nodes are read level by
   * level from the root, anchored nodes first, and a node with more children
   * than its window keeps a window of them around its first anchored child
   * (or its first ones). Every child left out, and every child of the last
   * level read, counts as unread. The window starts at
   * BOUNDED_ACCESSIBILITY_CHILDREN; when windows cut children while the
   * budget has room left, the read runs again with windows widened to fill
   * it (children already read are not read again), so a long table shows as
   * many rows as the budget holds.
   */
  private async boundedAccessibilityFrame(
    sessionId: string,
    frame: MainFrame,
    budget: AccessibilityBudget,
  ): Promise<CdpAxNode[]> {
    const connection = await this.ensureConnection();
    const anchors = frame.id === budget.anchorFrameId ? budget.anchors : new Set<string>();
    const rootResponse = await connection.send<{ node?: unknown }>(
      "Accessibility.getRootAXNode",
      { frameId: frame.id },
      { sessionId },
    );
    const root = rootResponse.node;
    if (!isRecord(root) || typeof root.nodeId !== "string") {
      throw new Error("CDP returned an invalid accessibility root");
    }
    const childCount = (node: CdpAxNode) =>
      Array.isArray(node.childIds) ? node.childIds.length : 0;
    const childrenRead = new Map<string, Promise<CdpAxNode[]>>();
    const childrenOf = (node: CdpAxNode, window: number) => {
      const key = String(node.nodeId);
      let children = childrenRead.get(key);
      if (!children) {
        children = this.boundedAccessibilityChildren(sessionId, frame, node, anchors, window);
        childrenRead.set(key, children);
      }
      return children;
    };
    const startRemaining = budget.remaining;
    const startUnread = budget.unread;
    let window = BOUNDED_ACCESSIBILITY_CHILDREN;
    for (let pass = 1; ; pass += 1) {
      budget.remaining = startRemaining;
      budget.unread = startUnread;
      const { read, windowCut } = await this.boundedAccessibilityPass(
        root as CdpAxNode,
        budget,
        anchors,
        window,
        childCount,
        childrenOf,
      );
      const used = startRemaining - budget.remaining;
      // Widened in proportion to the room left, a little under it, so the
      // last pass ends near the budget rather than past it.
      const wider = Math.floor((window * startRemaining * 0.9) / Math.max(used, 1));
      if (windowCut === 0 || budget.remaining <= 0 || pass >= 3 || wider <= window) {
        return namespaceCdpAccessibilityFrame(
          frame.id,
          [...read.values()],
          `${frame.id}\0${frame.loaderId}`,
        );
      }
      window = wider;
    }
  }

  /** One level-by-level pass of boundedAccessibilityFrame with one window. */
  private async boundedAccessibilityPass(
    root: CdpAxNode,
    budget: AccessibilityBudget,
    anchors: ReadonlySet<string>,
    window: number,
    childCount: (node: CdpAxNode) => number,
    childrenOf: (node: CdpAxNode, window: number) => Promise<CdpAxNode[]>,
  ): Promise<{ read: Map<string, CdpAxNode>; windowCut: number }> {
    const read = new Map<string, CdpAxNode>([[String(root.nodeId), root]]);
    budget.remaining -= 1;
    let windowCut = 0;
    let level: CdpAxNode[] = [root];
    while (level.length > 0) {
      const expand = level
        .filter((node) => childCount(node) > 0)
        .sort(
          (a, b) => Number(anchors.has(String(b.nodeId))) - Number(anchors.has(String(a.nodeId))),
        );
      const next: CdpAxNode[] = [];
      for (let offset = 0; offset < expand.length; offset += BOUNDED_ACCESSIBILITY_CONCURRENCY) {
        const batch = expand.slice(offset, offset + BOUNDED_ACCESSIBILITY_CONCURRENCY);
        if (budget.remaining <= 0) {
          for (const node of batch) budget.unread += childCount(node);
          continue;
        }
        const results = await Promise.allSettled(batch.map((node) => childrenOf(node, window)));
        for (const [index, result] of results.entries()) {
          const parent = batch[index]!;
          if (result.status === "rejected") {
            if (result.reason instanceof CdpTransportError) throw result.reason;
            // Children gone with a changing page: left unread.
            budget.unread += childCount(parent);
            continue;
          }
          const children = result.value;
          const kept = boundedChildWindow(children, anchors, window);
          windowCut += children.length - kept.length;
          budget.unread += Math.max(childCount(parent), children.length) - kept.length;
          for (const child of kept) {
            if (read.has(String(child.nodeId))) continue;
            if (budget.remaining <= 0) {
              budget.unread += 1 + childCount(child);
              continue;
            }
            budget.remaining -= 1;
            read.set(String(child.nodeId), child);
            next.push(child);
          }
        }
      }
      level = next;
    }
    return { read, windowCut };
  }

  /** A node's direct children for a bounded read. */
  private async boundedAccessibilityChildren(
    sessionId: string,
    frame: MainFrame,
    parent: CdpAxNode,
    anchors: ReadonlySet<string>,
    window = BOUNDED_ACCESSIBILITY_CHILDREN,
  ): Promise<CdpAxNode[]> {
    const connection = await this.ensureConnection();
    const direct = Array.isArray(parent.childIds) ? parent.childIds.map(String) : [];
    let response: { nodes?: unknown };
    try {
      response = await connection.send<{ nodes?: unknown }>(
        "Accessibility.getChildAXNodes",
        { id: parent.nodeId, frameId: frame.id },
        { sessionId },
      );
    } catch (error) {
      if (!(error instanceof CdpResponseRefusedError)) throw error;
      // Children too large for one message (very long names, or an ignored
      // child with every node under it): read the window's children one by
      // one. DOM-backed accessibility node ids are DOM node ids.
      const kept = boundedChildWindow(
        direct.map((nodeId) => ({ nodeId })),
        anchors,
        window,
      );
      const read = await Promise.allSettled(
        kept.map(async ({ nodeId }) => {
          const backendNodeId = Number(nodeId);
          if (!Number.isSafeInteger(backendNodeId) || backendNodeId <= 0) return [];
          const partial = await connection.send<{ nodes?: unknown }>(
            "Accessibility.getPartialAXTree",
            { backendNodeId, fetchRelatives: false },
            { sessionId },
          );
          return (Array.isArray(partial.nodes) ? partial.nodes : []).filter(
            (node): node is CdpAxNode => isRecord(node) && node.nodeId === nodeId,
          );
        }),
      );
      return read.flatMap((result) => {
        if (result.status === "fulfilled") return result.value;
        if (result.reason instanceof CdpTransportError) throw result.reason;
        return [];
      });
    }
    // Chromium also returns the descendants under an ignored child (a table's
    // ignored row group with every row); only direct children are windowed,
    // the rest are read when their own parent is.
    const directIds = new Set(direct);
    return (Array.isArray(response.nodes) ? response.nodes : []).filter(
      (node): node is CdpAxNode =>
        isRecord(node) &&
        typeof node.nodeId === "string" &&
        (directIds.size > 0 ? directIds.has(node.nodeId) : node.parentId === parent.nodeId),
    );
  }
}

/** What the agent reads from a page: observations, DOM reads, screenshots, recordings and diagnostics. @internal */
class BrowserPageReader extends BrowserAccessibilityReader {
  async observe(tabId: string): Promise<BrowserObservationValue> {
    return await withinReadBudget(() => this.observeTarget(this.browserTargetIdOf(tabId)));
  }

  private async observeTarget(targetId: string): Promise<BrowserObservationValue> {
    return await this.withTarget(
      targetId,
      async (state, info) => {
        if (state.dialog) return await this.observeUnlocked(state, info);
        try {
          return await this.untilDialog(state, async () => await this.observeUnlocked(state, info));
        } catch (error) {
          // A dialog opened while the page was being read: report it.
          if (!(error instanceof DialogBlockedError)) throw error;
          return await this.observeUnlocked(state, info);
        }
      },
      { read: true },
    );
  }

  /** Refresh only the main-frame generation. No accessibility tree is read. */
  async targetState(tabId: string): Promise<BrowserTargetStateValue> {
    return await withinReadBudget(() => this.targetStateWithin(tabId));
  }

  private async targetStateWithin(tabId: string): Promise<BrowserTargetStateValue> {
    const targetId = this.browserTargetIdOf(tabId);
    try {
      // A tab that did not answer before is only checked briefly: a page that
      // answers at all does so well within that.
      return this.unansweredTabs.has(targetId)
        ? await this.probing(targetId, UNANSWERED_PROBE_TIMEOUT_MS, () =>
            this.targetStateOf(targetId),
          )
        : await this.targetStateOf(targetId);
    } catch (error) {
      // A tab a dialog only the person sees may hold still has a state with no
      // readable document, so that dialog can be cancelled by handle_dialog.
      if (
        !(error instanceof InteractionControllerError) ||
        error.message !== PAGE_NOT_ANSWERING_MESSAGE ||
        !this.unansweredTabs.has(targetId)
      )
        throw error;
      return BrowserTargetState.parse({
        browserSessionId: this.browserSessionId,
        controllerGeneration: this.controllerGeneration,
        targetId: this.tabIdOf(targetId),
        targetGeneration: this.targetGeneration(targetId),
        documentGeneration: null,
        frameId: null,
      });
    }
  }

  private async targetStateOf(targetId: string): Promise<BrowserTargetStateValue> {
    return await this.withTarget(
      targetId,
      async (state) => {
        if (!state.dialog) {
          try {
            await this.untilDialog(state, async () => await this.refreshFrame(state));
          } catch (error) {
            if (!(error instanceof DialogBlockedError)) throw error;
          }
        }
        return this.targetStateFrom(state);
      },
      { read: true },
    );
  }

  protected targetStateFrom(state: TargetState): BrowserTargetStateValue {
    return BrowserTargetState.parse({
      browserSessionId: this.browserSessionId,
      controllerGeneration: this.controllerGeneration,
      targetId: this.tabIdOf(state.targetId),
      targetGeneration: this.targetGeneration(state.targetId),
      documentGeneration: state.documentGeneration,
      frameId: state.frameGeneration,
    });
  }

  protected assertReadGenerations(request: BrowserDomReadRequestValue, state: TargetState): void {
    if (request.expectedTargetGeneration !== this.targetGeneration(state.targetId)) {
      throw new InteractionDefiniteDriverError(
        "target_stale",
        "browser target changed before DOM read",
      );
    }
    if (request.expectedDocumentGeneration !== state.documentGeneration) {
      throw new InteractionDefiniteDriverError(
        "document_stale",
        "browser document changed before DOM read",
      );
    }
    if (request.expectedFrameId !== state.frameGeneration) {
      throw new InteractionDefiniteDriverError(
        "frame_stale",
        "browser frame changed before DOM read",
      );
    }
  }

  async debug(
    tabId: string,
    options: {
      kinds?: readonly BrowserDiagnosticKind[];
      afterSequence?: number;
      limit?: number;
    } = {},
  ): Promise<BrowserDiagnosticBatchValue> {
    const targetId = this.browserTargetIdOf(tabId);
    const kinds = options.kinds ? new Set(options.kinds) : null;
    const afterSequence = boundedNonnegativeInteger(
      options.afterSequence ?? 0,
      "diagnostic cursor",
    );
    const limit = boundedPositiveInteger(
      options.limit ?? 100,
      INTERACTION_MAX_DIAGNOSTIC_ENTRIES,
      "diagnostic limit",
    );
    return await this.withTarget(targetId, async (state) => {
      if (!kinds || kinds.has("console") || kinds.has("page_error")) {
        await this.harvestRuntimeDiagnostics(state);
      }
      // Finished requests are listed only when asked for by name.
      const listsRequests = kinds?.has("request") ?? false;
      const listsOthers = !kinds || [...kinds].some((kind) => kind !== "request");
      const pool = listsRequests
        ? [...(listsOthers ? state.diagnosticEntries : []), ...state.requestEntries].sort(
            (left, right) => left.sequence - right.sequence,
          )
        : state.diagnosticEntries;
      const available = pool.filter(
        (entry) => entry.sequence > afterSequence && (!kinds || kinds.has(entry.kind)),
      );
      const entries = available.slice(0, limit);
      const droppedBeforeCursor =
        (listsOthers && state.droppedDiagnosticSequence > afterSequence) ||
        (listsRequests && state.droppedRequestSequence > afterSequence);
      const limited = available.length > entries.length;
      const batch = BrowserDiagnosticBatch.parse({
        browserSessionId: this.browserSessionId,
        controllerGeneration: this.controllerGeneration,
        targetId: this.tabIdOf(targetId),
        targetGeneration: this.targetGeneration(targetId),
        entries,
        cursor: limited
          ? entries.at(-1)!.sequence
          : Math.max(afterSequence, state.diagnosticSequence),
        truncated: droppedBeforeCursor || limited,
      });
      return batch;
    });
  }

  async captureScreenshot(
    tabId: string,
    options: BrowserScreenshotOptions = {},
  ): Promise<BrowserImageFrame> {
    const targetId = this.browserTargetIdOf(tabId);
    // Lightpanda 0.3.5 implements this CDP method with an embedded static PNG,
    // not pixels from the current page. Never publish it as visual evidence.
    if (this.engine === "lightpanda") {
      throw new InteractionControllerError(
        "unsupported",
        "Lightpanda does not render page screenshots; use semantic observation",
      );
    }
    const normalized = normalizeScreenshotOptions(options);
    // A JavaScript dialog blocks capture until it is answered: fail at once,
    // naming it, instead of waiting out the capture deadline.
    return await this.withTarget(
      targetId,
      async (state) =>
        await this.untilDialog(state, async () => {
          const deadline = Date.now() + SCREENSHOT_CAPTURE_TIMEOUT_MS;
          for (let attempt = 0; attempt < SCREENSHOT_DOCUMENT_ATTEMPTS; attempt += 1) {
            await this.screenshotRead(
              "Page.getFrameTree",
              deadline,
              async (timeoutMs) => await this.refreshFrame(state, timeoutMs),
            );
            let layout: ScrollbarLayout | null = null;
            try {
              const metrics = await this.untilLaidOut(
                deadline,
                async () =>
                  await this.screenshotRead(
                    "Page.getLayoutMetrics",
                    deadline,
                    async (timeoutMs) => await this.layoutMetrics(state, timeoutMs),
                  ),
              );
              const capture: Record<string, unknown> = {
                format: normalized.format,
                fromSurface: true,
                captureBeyondViewport: normalized.fullPage,
                ...(normalized.format === "jpeg" ? { quality: normalized.quality } : {}),
              };
              let cssWidth = metrics.viewport.width;
              let cssHeight = metrics.viewport.height;
              let scrollX = metrics.viewport.x;
              let scrollY = metrics.viewport.y;
              let pixelRatio = metrics.pixelRatio;
              if (normalized.fullPage) {
                // A page too large to capture fails before any style changes.
                // Keeping the gutters changes no layout, so these metrics hold.
                assertImageDimensions(
                  Math.ceil(Math.max(metrics.content.width, metrics.viewport.width)),
                  Math.ceil(metrics.content.height),
                );
                layout = await this.keepScrollbarLayout(state, deadline);
                // The capture keeps the page's own layout width, scrollbar
                // gutter included, so the image is as wide as the tab's viewport.
                // Content past the right edge widens it only when the page can
                // be scrolled sideways to it.
                cssWidth =
                  layout.clipsSideways && layout.viewportWidth !== null
                    ? layout.viewportWidth
                    : Math.max(metrics.content.width, layout.viewportWidth ?? 0);
                cssHeight = metrics.content.height;
                scrollX = 0;
                scrollY = 0;
                pixelRatio = null;
                assertImageDimensions(Math.ceil(cssWidth), Math.ceil(cssHeight));
                capture.clip = {
                  x: 0,
                  y: 0,
                  width: cssWidth,
                  height: cssHeight,
                  scale: 1,
                };
              }
              // Only a tab Chrome does not show can wait for a redraw it never
              // shows; a capture of the tab in front has the whole deadline.
              const stallable = this.engine === "chrome" && (await this.tabBehind(state, deadline));
              const captureOnce = async () => {
                // Every attempt of a viewport capture of a tab behind another
                // one, retries of a refused capture included, ends by one
                // stall bound; any other capture has the deadline.
                const behind = stallable && normalized.fullPage;
                const bounded =
                  stallable &&
                  !normalized.fullPage &&
                  deadline - Date.now() > CONNECTED_CHROME_CAPTURE_STALL_MS;
                const until = bounded ? Date.now() + CONNECTED_CHROME_CAPTURE_STALL_MS : deadline;
                const response = await this.untilSurfaceDrawn(
                  until,
                  async () =>
                    await this.screenshotRead("Page.captureScreenshot", until, async () => {
                      try {
                        // Never overlaps a frame capture of the tab: a full-page
                        // capture is clipped (see sendCapture). Asking again
                        // overlaps only the capture's own requests (see
                        // captureAskingAgain and captureFullPageBehind).
                        if (behind) return await this.captureFullPageBehind(state, capture, until);
                        return stallable && !state.emulatedViewport
                          ? await this.captureAskingAgain(state, capture, until)
                          : await this.sendCapture<{ data?: unknown }>(
                              state,
                              capture,
                              Math.max(1, until - Date.now()),
                            );
                      } catch (error) {
                        if ((bounded || behind) && error instanceof CdpCommandTimeoutError) {
                          throw new InteractionControllerError(
                            "timeout",
                            CONNECTED_CHROME_CAPTURE_STALLED,
                            true,
                          );
                        }
                        throw error;
                      }
                    }),
                );
                // An image above the media bound fails like a reply too large
                // for the connection: the agent can ask for a smaller capture.
                const encodedBound = Math.ceil((BROWSER_MEDIA_MAX_BYTES * 4) / 3) + 4;
                if (typeof response.data === "string" && response.data.length > encodedBound)
                  throw new CdpResponseRefusedError(
                    "Page.captureScreenshot",
                    "too_large",
                    response.data.length,
                    encodedBound,
                  );
                const data = decodeBoundedBase64Image(response.data);
                return { data, dimensions: imageDimensions(data, normalized.format) };
              };
              let { data, dimensions } = await captureOnce();
              // Chromium applies a new device-metrics override asynchronously, so a
              // capture right after a viewport change can still return the previous
              // surface. A viewport capture of an emulated device has an exact size;
              // wait briefly for the compositor instead of publishing the stale frame.
              const expected = normalized.fullPage ? undefined : state.emulatedViewport;
              if (expected) {
                const expectedWidth = Math.round(expected.width * expected.deviceScaleFactor);
                const expectedHeight = Math.round(expected.height * expected.deviceScaleFactor);
                const settleDeadline = Math.min(deadline, Date.now() + STALE_SURFACE_SETTLE_MS);
                let pause = 16;
                while (
                  (Math.abs(dimensions.width - expectedWidth) > 1 ||
                    Math.abs(dimensions.height - expectedHeight) > 1) &&
                  Date.now() + pause < settleDeadline
                ) {
                  await delay(pause);
                  pause = Math.min(pause * 2, 200);
                  const refreshed = await this.screenshotRead(
                    "Page.getLayoutMetrics",
                    deadline,
                    async (timeoutMs) => await this.layoutMetrics(state, timeoutMs),
                  );
                  cssWidth = refreshed.viewport.width;
                  cssHeight = refreshed.viewport.height;
                  scrollX = refreshed.viewport.x;
                  scrollY = refreshed.viewport.y;
                  pixelRatio = refreshed.pixelRatio;
                  ({ data, dimensions } = await captureOnce());
                }
              }
              await layout?.restore();
              // The image is labeled with the document it shows. A commit while it
              // was captured leaves the label unproven, so capture the new page.
              const shown = state.documentGeneration;
              await this.screenshotRead(
                "Page.getFrameTree",
                deadline,
                async (timeoutMs) => await this.refreshFrame(state, timeoutMs),
              );
              if (state.documentGeneration !== shown) {
                if (attempt + 1 < SCREENSHOT_DOCUMENT_ATTEMPTS) continue;
                throw new InteractionControllerError(
                  "resource_unavailable",
                  "browser page kept changing to new documents while its screenshot was captured",
                  true,
                );
              }
              const frame = this.imageFrame({
                state,
                sequence: 0,
                format: normalized.format,
                data,
                width: dimensions.width,
                height: dimensions.height,
                // A classic scrollbar is in the image but not in the CSS
                // viewport size, so without a known emulated scale the axis
                // with less scrollbar gives the closer ratio.
                deviceScaleFactor: finiteScale(
                  pixelRatio ??
                    Math.min(dimensions.width / cssWidth, dimensions.height / cssHeight),
                ),
                scrollX,
                scrollY,
              });
              return {
                ...frame,
                ...(layout?.inexact ? { inexactScrollbars: true as const } : {}),
                ...(layout && layout.hiddenScrolledHeight > 0
                  ? { hiddenScrolledHeight: layout.hiddenScrolledHeight }
                  : {}),
              };
            } finally {
              await layout?.restore();
            }
          }
          throw new Error("unreachable screenshot attempt");
        }),
      { read: true },
    );
  }

  /**
   * Chromium hides every scrollbar for a capture beyond the viewport
   * (Page.captureScreenshot captureBeyondViewport), so the page lays out
   * without them while it is captured: content widens by the scrollbar width
   * and right-aligned elements move. Restoring the setting afterwards does
   * not lay the page out again, so the change also outlasted the capture.
   * A temporary inspector stylesheet, which page scripts cannot see, keeps
   * the gutter of each vertical scrollbar reserved during the capture.
   * Changing that sheet afterwards re-evaluates the scrollbars.
   */
  private async keepScrollbarLayout(
    state: TargetState,
    deadline: number,
  ): Promise<ScrollbarLayout> {
    const unchanged = {
      viewportWidth: null,
      clipsSideways: false,
      hiddenScrolledHeight: 0,
      inexact: false,
      restore: async () => {},
    };
    let found: unknown;
    try {
      found = await this.screenshotRead(
        "Runtime.evaluate",
        deadline,
        async (timeoutMs) =>
          await this.evaluateIsolated(state, SCROLLBAR_LAYOUT_EXPRESSION, timeoutMs),
      );
    } catch (error) {
      if (error instanceof InteractionControllerError) throw error;
      return unchanged;
    }
    if (
      !isRecord(found) ||
      typeof found.viewportWidth !== "number" ||
      !Number.isFinite(found.viewportWidth) ||
      found.viewportWidth <= 0 ||
      !isSelectorList(found.pinned) ||
      !isSelectorList(found.own) ||
      !isSelectorList(found.refresh)
    ) {
      return unchanged;
    }
    const viewportWidth = found.viewportWidth;
    const clipsSideways = found.clipsSideways === true;
    const hiddenScrolledHeight =
      typeof found.hiddenScrolledHeight === "number" &&
      Number.isSafeInteger(found.hiddenScrolledHeight) &&
      found.hiddenScrolledHeight > 0
        ? found.hiddenScrolledHeight
        : 0;
    const pinned = found.pinned;
    const own = found.own;
    const refresh = found.refresh;
    const inexact = refresh.length > 0;
    if (pinned.length + own.length === 0 && !inexact) {
      return {
        viewportWidth,
        clipsSideways,
        hiddenScrolledHeight,
        inexact,
        restore: async () => {},
      };
    }
    // Every step stays within the capture's own deadline.
    const stepTimeout = () =>
      Math.max(1, Math.min(SCROLLBAR_STYLE_TIMEOUT_MS, deadline - Date.now()));
    let styleSheetId: string | null = null;
    try {
      await this.sendTarget(state, "CSS.enable", {}, { timeoutMs: stepTimeout() });
      const created = await this.sendTarget<{ styleSheetId?: unknown }>(
        state,
        "CSS.createStyleSheet",
        { frameId: state.frame.id },
        { timeoutMs: stepTimeout() },
      );
      if (typeof created.styleSheetId !== "string") throw new Error("no inspector stylesheet");
      styleSheetId = created.styleSheetId;
      if (pinned.length > 0) {
        await this.sendTarget(
          state,
          "CSS.setStyleSheetText",
          { styleSheetId, text: `${pinned.join(",")}{scrollbar-gutter:stable!important}` },
          { timeoutMs: stepTimeout() },
        );
      }
    } catch {
      // Keeping the layout only improves the capture; it never blocks it.
      // Without a sheet, the restore below still re-evaluates scrollbars when
      // it can.
    }
    let restored = false;
    const restore = async () => {
      if (restored) return;
      restored = true;
      // A JavaScript dialog can cut the capture short; the work it abandons
      // may no longer reach the page. The restore only takes back this
      // capture's own temporary style, so it runs outside that scope: its
      // commands wait for the dialog to be answered and then apply.
      await dialogWork.exit(async () => {
        const sheet = styleSheetId;
        try {
          if (sheet === null) return;
          const setText = async (text: string) =>
            await this.sendTarget(
              state,
              "CSS.setStyleSheetText",
              { styleSheetId: sheet, text },
              { timeoutMs: stepTimeout() },
            );
          try {
            // A style change on a scroller re-evaluates its scrollbars. The
            // removed gutter rule does that for every pinned element. Gutters
            // the page keeps stable itself get the overflow-y flip found above.
            // Scrollbars the sheet could not pin (horizontal ones, those inside
            // shadow trees) get scrollbar-color, which is inherited into shadow
            // trees and changes no layout of a standard scrollbar. Either change
            // needs a layout pass before the sheet is cleared, or the two would
            // cancel out, so a layout read forces one.
            if ((inexact || own.length > 0) && deadline > Date.now()) {
              await setText(
                (inexact ? `${refresh.join(",")}{scrollbar-color:GrayText Canvas!important}` : "") +
                  own.join(""),
              );
              await this.evaluateIsolated(state, LAYOUT_READ_EXPRESSION, stepTimeout());
            }
          } finally {
            // Always clear the sheet, whatever the step above did: nothing of
            // the capture may stay on the page. A busy page that misses this
            // bound still runs the queued clear once it answers. The clear needs
            // no style pass: the page's next frame or layout read applies it,
            // before anything can see layout.
            await setText("");
          }
        } catch {
          // The page may have moved to another document; its sheet went with it.
        } finally {
          await this.sendTarget(state, "CSS.disable", {}, { timeoutMs: stepTimeout() }).catch(
            () => undefined,
          );
        }
      });
    };
    return { viewportWidth, clipsSideways, hiddenScrolledHeight, inexact, restore };
  }

  /**
   * Change-driven JPEG frames of one tab for a recording. Chromium sends a
   * screencast frame only when the page repaints; acknowledging each frame
   * after RECORDING_FRAME_ACK_DELAY_MS caps the rate without losing the
   * page's latest state. Focus emulation keeps background tabs painting.
   */
  async recordFrames(
    tabId: string,
    onFrame: (jpeg: Uint8Array, capturedAtMs: number) => void,
    onEnd: (error: Error | null) => void,
  ): Promise<() => Promise<void>> {
    const targetId = this.browserTargetIdOf(tabId);
    if (this.engine === "lightpanda") {
      throw new InteractionDefiniteDriverError(
        "unsupported",
        "this browser engine cannot record video",
      );
    }
    const connection = await this.ensureConnection();
    const sessionId = await this.withTarget(targetId, async (state) => state.sessionId);
    let ended = false;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const end = (error: Error | null) => {
      if (ended) return;
      ended = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      stopFrames();
      stopDetach();
      stopDropped?.();
      onEnd(error);
    };
    const stopFrames = connection.on(
      "Page.screencastFrame",
      (event) => {
        const params = event.params as {
          data?: unknown;
          sessionId?: unknown;
          metadata?: { timestamp?: unknown };
        };
        if (typeof params.data !== "string" || typeof params.sessionId !== "number") return;
        const frameSession = params.sessionId;
        const at =
          typeof params.metadata?.timestamp === "number"
            ? params.metadata.timestamp * 1_000
            : Date.now();
        try {
          if (!ended) onFrame(Buffer.from(params.data, "base64"), at);
        } finally {
          const timer = setTimeout(() => {
            timers.delete(timer);
            if (ended) return;
            void connection
              .send("Page.screencastFrameAck", { sessionId: frameSession }, { sessionId })
              .catch(() => undefined);
          }, RECORDING_FRAME_ACK_DELAY_MS);
          timers.add(timer);
        }
      },
      sessionId,
    );
    const stopDetach = connection.on("Target.detachedFromTarget", (event) => {
      if ((event.params as { sessionId?: unknown }).sessionId === sessionId) {
        end(new Error("the recorded tab closed"));
      }
    });
    const start = async () =>
      await connection.send(
        "Page.startScreencast",
        {
          format: "jpeg",
          quality: RECORDING_FRAME_QUALITY,
          maxWidth: RECORDING_FRAME_MAX_WIDTH,
          maxHeight: RECORDING_FRAME_MAX_HEIGHT,
        },
        { sessionId, timeoutMs: 5_000 },
      );
    // Chromium sends the next frame only after the last one is acknowledged,
    // so a frame the connection dropped as too large would stall the stream:
    // restart it instead (a restart needs no frame number).
    let restarting = false;
    const stopDropped = connection.onDroppedMessage?.((message) => {
      if (message.method !== "Page.screencastFrame" || ended || restarting) return;
      if (message.sessionId !== undefined && message.sessionId !== sessionId) return;
      restarting = true;
      void (async () => {
        await connection
          .send("Page.stopScreencast", {}, { sessionId, timeoutMs: 2_000 })
          .catch(() => undefined);
        if (!ended) await start().catch(() => undefined);
      })().finally(() => {
        restarting = false;
      });
    });
    try {
      await start();
    } catch (error) {
      end(null);
      throw error;
    }
    return async () => {
      if (ended) return;
      end(null);
      await connection
        .send("Page.stopScreencast", {}, { sessionId, timeoutMs: 2_000 })
        .catch(() => undefined);
    };
  }

  async subscribeFrames(
    tabId: string,
    options: BrowserFrameStreamOptions = {},
  ): Promise<BrowserFrameSubscription> {
    const targetId = this.browserTargetIdOf(tabId);
    frameStreamDiagnostic("browser.frame.subscribe.begin", {
      browserSessionId: this.browserSessionId,
      targetId,
    });
    if (this.engine === "lightpanda" || !this.frameStreaming) {
      throw new InteractionDefiniteDriverError(
        "unsupported",
        "this browser engine does not support live frame streaming",
      );
    }
    const normalized = normalizeFrameStreamOptions(options);
    const configured = await this.withTarget(targetId, async (state) => {
      const key = frameStreamProfileKey(normalized);
      let screencast = state.screencasts.get(key);
      let created = false;
      if (!screencast) {
        if (state.screencasts.size >= MAX_FRAME_PROFILES_PER_TARGET) {
          throw new Error("browser target frame-profile bound was reached");
        }
        screencast = {
          key,
          options: normalized,
          sequence: 0,
          lastFrameAt: 0,
          captureScale: null,
          fallbackAbort: new AbortController(),
          capturePromise: null,
          subscriptions: new Map(),
          unsubscribe: () => undefined,
          health: {
            createdAt: Date.now(),
            seeded: false,
            pollerRunning: false,
            pollerEnded: null,
            unresponsiveSince: null,
            unresponsiveMethod: null,
            consecutiveFailures: 0,
            lastFailure: null,
            lastFailureAt: null,
            emptyCaptures: 0,
          },
        };
        state.screencasts.set(key, screencast);
        created = true;
      }
      const subscriptionCount = [...state.screencasts.values()].reduce(
        (sum, candidate) => sum + candidate.subscriptions.size,
        0,
      );
      if (subscriptionCount >= MAX_FRAME_SUBSCRIPTIONS_PER_TARGET) {
        throw new Error("browser target frame-subscriber bound was reached");
      }
      const subscriptionId = this.createId();
      const subscription = new LatestBrowserFrameSubscription(
        async () => await this.releaseFrameSubscription(targetId, key, subscriptionId),
      );
      screencast.subscriptions.set(subscriptionId, subscription);
      return { state, screencast, subscription, created };
    });
    frameStreamDiagnostic("browser.frame.subscribe.configured", {
      browserSessionId: this.browserSessionId,
      targetId,
      created: configured.created,
    });
    try {
      // Chromium does not emit Page.screencastFrame for a background tab in a
      // headed browser. Seed every subscriber from the same target-scoped CDP
      // surface so attachment readiness never depends on focusing Chrome.
      // A screenshot of the tab still within its deadline holds the first
      // frame back for up to a screenshot's deadline, not a frame's.
      const seedBusyUntil = Date.now() + SCREENSHOT_CAPTURE_TIMEOUT_MS;
      let seedFailure: unknown;
      let seeded = false;
      for (let attempt = 0; attempt < FRAME_CAPTURE_FAILURE_LIMIT; attempt += 1) {
        try {
          await this.captureFallbackFrame(targetId, configured.screencast);
          seedFailure = undefined;
          seeded = true;
          break;
        } catch (error) {
          seedFailure = error;
          if (error instanceof CaptureBusyError && Date.now() < seedBusyUntil) {
            attempt -= 1;
            continue;
          }
          // A page that does not answer in time (its main thread is busy, or
          // its browser is not drawing it yet) is not a failed stream. The
          // subscriber gets its first frame from the stream once it answers,
          // as a running stream does.
          if (error instanceof CdpCommandTimeoutError) {
            seedFailure = undefined;
            configured.screencast.health.unresponsiveSince ??= Date.now();
            configured.screencast.health.unresponsiveMethod = error.method;
            frameStreamDiagnostic("browser.frame.subscribe.unseeded", {
              browserSessionId: this.browserSessionId,
              targetId,
              method: error.method,
            });
            break;
          }
          if (attempt + 1 < FRAME_CAPTURE_FAILURE_LIMIT) await delay(25 * (attempt + 1));
        }
      }
      if (seedFailure !== undefined) throw seedFailure;
      if (seeded) {
        configured.screencast.health.seeded = true;
        frameStreamDiagnostic("browser.frame.subscribe.seeded", {
          browserSessionId: this.browserSessionId,
          targetId,
          sequence: configured.screencast.sequence,
        });
      }
    } catch (error) {
      await configured.subscription.close().catch(() => undefined);
      throw error;
    }
    if (configured.created) {
      // Page.startScreencast can wedge every later target command when a headed
      // Chromium tab is not foregrounded. A continuously sampled, target-scoped
      // Page.captureScreenshot stream works for background tabs and keeps Browser
      // independent from the shared desktop's focus.
      this.pollFallbackFrames(targetId, configured.screencast);
    }
    return configured.subscription;
  }

  protected async observeUnlocked(
    state: TargetState,
    info: TargetInfo,
  ): Promise<BrowserObservationValue> {
    if (!state.dialog) await this.refreshFrame(state);
    const viewport = state.dialog ? null : await this.viewport(state);
    let accessibility =
      state.dialog && state.accessibility
        ? state.accessibility
        : state.dialog
          ? emptyAccessibilitySnapshot()
          : await this.refreshAccessibility(state, "outline");
    if (!state.dialog) {
      const panels = await this.scrollPanels(state);
      if (panels.size > 0) accessibility = withScrollPanels(accessibility, state.frame.id, panels);
    }
    const focused = accessibility.focusedRef
      ? accessibility.entriesByRef.get(accessibility.focusedRef)
      : null;
    if (!state.dialog && focused?.actions.includes("select") && focused.frameId) {
      // Native popup windows are absent from page screenshots. Expose only the
      // focused control, through the same isolated-world redaction and budget
      // as focused DOM reads; never alter the page to draw a fake popup.
      let read: unknown = null;
      try {
        state.nodeRoute = this.oopifForFrame(state, focused.frameId);
        read = await this.callOnNode(
          state,
          focused.backendDOMNodeId,
          DOM_READ_FUNCTION,
          [{ value: 16_384 }, { value: [] }, { value: true }],
          { isolatedFrameId: focused.frameId },
        );
      } catch (error) {
        // This optional projection may lose its node after the AX snapshot.
        // Omit choices in that case; transport/context failures still propagate.
        const disappeared =
          (error instanceof CdpProtocolError &&
            error.method === "DOM.resolveNode" &&
            error.code === -32000 &&
            error.message === "No node with given id found") ||
          (error instanceof InteractionDefiniteDriverError && error.code === "locator_not_found");
        if (!disappeared) throw error;
      } finally {
        state.nodeRoute = null;
      }
      if (
        isRecord(read) &&
        read.redacted === null &&
        read.truncated === false &&
        isRecord(read.select)
      ) {
        const visit = (nodes: typeof accessibility.roots): void => {
          for (const node of nodes) {
            if (node.ref === focused.ref)
              node.native = {
                platform: "dom",
                data: read.select as NonNullable<InteractionSemanticNodeValue["native"]>["data"],
              };
            if (node.children) visit(node.children);
          }
        };
        visit(accessibility.roots);
      }
    }
    this.assertCurrentTargetState(state);
    return BrowserObservation.parse({
      protocolVersion: INTERACTION_PROTOCOL_VERSION,
      observationId: `observation-${this.createId()}`,
      browserSessionId: this.browserSessionId,
      target: this.targetFromInfo(info, state),
      frameId: state.frameGeneration,
      semantic: {
        kind: "snapshot",
        roots: accessibility.roots,
        nodeCount: accessibility.nodeCount,
        ...(accessibility.incomplete ? { incomplete: accessibility.incomplete } : {}),
      },
      screenshot: null,
      viewport,
      focusedRef: accessibility.focusedRef,
      changedRegions: [],
      diagnostics: state.diagnostics,
      dialog: state.dialog,
      observedAt: this.timestamp(),
    });
  }

  protected async mayHaveFocusedNativeSelect(state: TargetState): Promise<boolean> {
    const world = await this.sendTarget<{ executionContextId?: number }>(
      state,
      "Page.createIsolatedWorld",
      { frameId: state.frame.id, worldName: "opengeni-dom-read" },
      { timeoutMs: 500 },
    );
    if (!Number.isSafeInteger(world.executionContextId)) return false;
    const result = await this.sendTarget<{ result?: { value?: unknown } }>(
      state,
      "Runtime.evaluate",
      {
        contextId: world.executionContextId,
        expression: `(() => {
          let element = document.activeElement;
          for (let depth = 0; depth < 32 && element?.shadowRoot?.activeElement; depth++)
            element = element.shadowRoot.activeElement;
          return ["SELECT", "IFRAME", "FRAME"].includes(element?.tagName);
        })()`,
        returnByValue: true,
      },
      { timeoutMs: 500 },
    );
    return result.result?.value === true;
  }

  /** The main frame's visible scrolling panels, by backend node, with the
   * directions each can still scroll ("down", "up,down"). The outline marks
   * them so an agent can scroll the panel that holds the content, not the
   * fixed layout around it. Optional: a page that cannot be read this way
   * gets no marks. */
  private async scrollPanels(state: TargetState): Promise<Map<number, string>> {
    const panels = new Map<number, string>();
    if (this.engine === "lightpanda") return panels;
    const objectGroup = "opengeni-scroll-panels";
    try {
      const world = await this.sendTarget<{ executionContextId?: unknown }>(
        state,
        "Page.createIsolatedWorld",
        { frameId: state.frame.id, worldName: "opengeni-dom-read" },
      );
      if (!Number.isSafeInteger(world.executionContextId)) return panels;
      const evaluated = await this.sendTarget<{ result?: unknown; exceptionDetails?: unknown }>(
        state,
        "Runtime.evaluate",
        {
          contextId: world.executionContextId,
          expression: SCROLL_PANELS_EXPRESSION,
          objectGroup,
          returnByValue: false,
        },
      );
      if (
        evaluated.exceptionDetails ||
        !isRecord(evaluated.result) ||
        typeof evaluated.result.objectId !== "string"
      )
        return panels;
      const properties = await this.sendTarget<{ result?: unknown }>(
        state,
        "Runtime.getProperties",
        { objectId: evaluated.result.objectId, ownProperties: true },
      );
      if (!Array.isArray(properties.result)) return panels;
      const byIndex = new Map<number, Record<string, unknown>>();
      for (const property of properties.result) {
        if (!isRecord(property) || !isRecord(property.value)) continue;
        const index = Number(property.name);
        if (Number.isSafeInteger(index) && index >= 0) byIndex.set(index, property.value);
      }
      const directions = byIndex.get(0)?.value;
      if (typeof directions !== "string" || directions === "") return panels;
      const described = await Promise.all(
        directions.split("|").map(async (direction, index) => {
          const objectId = byIndex.get(index + 1)?.objectId;
          if (typeof objectId !== "string") return null;
          const node = await this.sendTarget<{ node?: unknown }>(state, "DOM.describeNode", {
            objectId,
          });
          return isRecord(node.node) && typeof node.node.backendNodeId === "number"
            ? ([node.node.backendNodeId, direction] as const)
            : null;
        }),
      );
      for (const entry of described) if (entry) panels.set(entry[0], entry[1]);
      return panels;
    } catch (error) {
      // The page navigated or the node went away while it was read.
      if (error instanceof CdpProtocolError) return new Map();
      throw error;
    } finally {
      await this.sendTarget(state, "Runtime.releaseObjectGroup", { objectGroup }).catch(
        () => undefined,
      );
    }
  }

  /**
   * Append the tab's console messages and uncaught exceptions that were not
   * reported yet. The page session never keeps Runtime enabled, because a page
   * can detect that. Chrome buffers these messages per document and replays
   * them all, before answering, when Runtime is enabled; a brief enable, then
   * disable, reads them only when the caller asks for diagnostics.
   */
  private async harvestRuntimeDiagnostics(state: TargetState): Promise<void> {
    // Lightpanda reports these live (see attachTarget); enabling and disabling
    // Runtime here would only stop that stream.
    if (this.engine === "lightpanda") return;
    const connection = await this.ensureConnection();
    const sessionId = state.sessionId;
    const replayed: Array<
      | { kind: "console"; key: string; params: Record<string, unknown> }
      | { kind: "page_error"; key: string; params: Record<string, unknown> }
    > = [];
    const stops = [
      connection.on(
        "Runtime.consoleAPICalled",
        (event) => {
          const params = event.params;
          replayed.push({
            kind: "console",
            key: `console:${String(params.executionContextId)}:${String(params.timestamp)}:${String(params.type)}`,
            params,
          });
        },
        sessionId,
      ),
      connection.on(
        "Runtime.exceptionThrown",
        (event) => {
          const params = event.params;
          const details = isRecord(params.exceptionDetails) ? params.exceptionDetails : {};
          replayed.push({
            kind: "page_error",
            key: `exception:${String(details.exceptionId)}:${String(params.timestamp)}`,
            params,
          });
        },
        sessionId,
      ),
    ];
    try {
      // The replay arrives before the enable response on the same session.
      await connection.send("Runtime.enable", {}, { sessionId });
    } finally {
      for (const stop of stops) stop();
      void connection.send("Runtime.disable", {}, { sessionId }).catch(() => undefined);
    }
    if (this.states.get(state.targetId) !== state) return;
    const current = new Set<string>();
    for (const message of replayed) {
      current.add(message.key);
      if (state.runtimeDiagnosticKeys.has(message.key)) continue;
      this.appendRuntimeDiagnostic(
        state,
        message.kind,
        message.params,
        runtimeTimestamp(message.params.timestamp),
      );
    }
    // Chrome drops a document's messages with the document, so anything it no
    // longer replays cannot come back; keep only the keys it still holds.
    state.runtimeDiagnosticKeys = current;
  }
}

/** Navigating, history, waiting for a page to be ready and settling after an action. @internal */
class BrowserNavigation extends BrowserPageReader {
  protected async navigate(
    state: TargetState,
    url: string,
    options: BrowserTabNavigationOptions = {},
  ): Promise<string | null> {
    let errorText = await this.loadDestination(state, url, options);
    // The browser cancels a load that is still connecting whenever an
    // address appears or disappears on any of the machine's interfaces (on
    // Linux even a container's bridge or veth), and its own error page then
    // reloads it. The website never answered, so load it once more, as the
    // browser would. A load kept on the browser's timed-out page never
    // connected (its request failed before it left), so it is not retried.
    if (errorText === NETWORK_CHANGED_LOAD_ERROR)
      errorText = await this.loadDestination(state, url, options);
    // A failed load is reported whichever page the tab shows.
    if (errorText !== null && options.keepTabOnLoadError !== true) {
      const failure = new InteractionDefiniteDriverError(
        "resource_unavailable",
        `browser could not navigate to the requested URL (${errorText})`,
        true,
      );
      failure.failureReason = destinationLoadFailureReason(errorText);
      throw failure;
    }
    await this.waitForDocumentReady(state, DEFAULT_ACTION_TIMEOUT_MS);
    await this.refreshFrame(state);
    // The caller asked to keep the tab on the browser's error page.
    return errorText;
  }

  /** Load `url` in the tab once, until its document (or the browser's error
   * page) committed. Returns Chromium's load error, if any. */
  private async loadDestination(
    state: TargetState,
    url: string,
    options: BrowserTabNavigationOptions,
  ): Promise<string | null> {
    this.connection?.assertNavigable?.(url);
    const startedAt = Date.now();
    const loaderBefore = state.frame.loaderId;
    let result: { errorText?: unknown; loaderId?: unknown; isDownload?: unknown };
    try {
      result = await this.sendActionTarget<{
        errorText?: unknown;
        loaderId?: unknown;
        isDownload?: unknown;
      }>(state, "Page.navigate", { url }, { timeoutMs: this.navigationCommitTimeoutMs });
    } catch (error) {
      if (!(error instanceof CdpCommandTimeoutError)) throw error;
      // The server never answered. Stop the pending navigation so the tab
      // keeps its current document instead of committing at some later time.
      await this.sendActionTarget(
        state,
        "Page.stopLoading",
        {},
        { potentialEffect: false, timeoutMs: TARGET_CLOSE_SETTLE_TIMEOUT_MS },
      ).catch(() => undefined);
      if (options.keepTabOnTimeout !== true || options.keepTabOnLoadError !== true) {
        const failure = new NavigationNotAnsweredError(this.navigationCommitTimeoutMs);
        failure.cause = error;
        throw failure;
      }
      // A saved tab being reopened is kept, so one site that stopped
      // answering never fails the restore of every other tab.
      result = await this.navigateTimedOut(state, url);
    }
    let errorText =
      typeof result.errorText === "string" && result.errorText ? result.errorText : null;
    // A javascript: URL runs in the current document instead of loading one,
    // so Chromium answers it as an aborted load. It ran: the tab keeps its
    // page (or shows the document the script returned), and that is success.
    if (errorText === "net::ERR_ABORTED" && /^\s*javascript:/iu.test(url)) errorText = null;
    // A response the browser saves as a file ends the navigation there: the
    // tab keeps its page and the file appears among the session's downloads,
    // as after a click on a download link. Chromium reports the save as an
    // aborted load, but nothing failed.
    if (result.isDownload === true) errorText = null;
    if (errorText !== null && !isPageLoadError(errorText)) {
      throw new InteractionDefiniteDriverError(
        "resource_unavailable",
        "browser could not navigate to the requested URL",
        true,
      );
    }
    // Chromium answers once the response is ready to commit, while the tab
    // still shows the previous document. Until the new document commits, a
    // readiness check or a locator would read the page being left. A failed
    // load commits the browser's error page under the same loader, except an
    // aborted one (a download, an empty response), which commits nothing. A
    // response the browser turned into a download never commits either: the
    // tab keeps its page, and the navigation is over once Chromium says so.
    const loaderId =
      typeof result.loaderId === "string" && result.loaderId ? result.loaderId : null;
    if (
      loaderId !== null &&
      this.engine !== "lightpanda" &&
      errorText !== "net::ERR_ABORTED" &&
      result.isDownload !== true
    ) {
      const committed = () => state.committedLoaders.includes(loaderId);
      const outcome = await this.waitForCommit(
        state,
        committed,
        () => state.abandonedLoaders.includes(loaderId),
        errorText === null
          ? Math.max(
              startedAt + this.navigationCommitTimeoutMs,
              Date.now() + NAVIGATION_COMMIT_GRACE_MS,
            )
          : Date.now() + NAVIGATION_COMMIT_GRACE_MS,
      );
      if (outcome === "committed") {
        // The server answered with an HTTP error status and an empty body, so
        // the browser shows its own page naming that status. That is the
        // site's answer, as a status page with a body would be, not a failure.
        if (errorText === HTTP_ERROR_STATUS_LOAD_ERROR) errorText = null;
      } else if (errorText === null) {
        await this.failUncommittedNavigation(state, loaderBefore, outcome, committed);
      }
    }
    return errorText;
  }

  /**
   * Load `url` again with its page request failed as timed out before it
   * leaves the browser, so the tab shows the browser's own error page for a
   * server that did not answer, with the URL, as the browser shows once it
   * gives up. The server is not asked again. Answers as Page.navigate does.
   */
  private async navigateTimedOut(
    state: TargetState,
    url: string,
  ): Promise<{ errorText?: unknown; loaderId?: unknown; isDownload?: unknown }> {
    const connection = await this.ensureConnection();
    const sessionId = state.sessionId;
    const options = { sessionId, timeoutMs: TIMED_OUT_PAGE_TIMEOUT_MS };
    const stop = connection.on(
      "Fetch.requestPaused",
      (event) => {
        const requestId = event.params.requestId;
        if (typeof requestId !== "string") return;
        // Only this tab's page; anything else carries on unchanged.
        const page =
          event.params.resourceType === "Document" && event.params.frameId === state.frame.id;
        void connection
          .send(
            page ? "Fetch.failRequest" : "Fetch.continueRequest",
            page ? { requestId, errorReason: "TimedOut" } : { requestId },
            options,
          )
          .catch(() => undefined);
      },
      sessionId,
    );
    try {
      await connection.send(
        "Fetch.enable",
        { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }] },
        options,
      );
      return await this.sendActionTarget<{
        errorText?: unknown;
        loaderId?: unknown;
        isDownload?: unknown;
      }>(state, "Page.navigate", { url }, { timeoutMs: TIMED_OUT_PAGE_TIMEOUT_MS });
    } finally {
      stop();
      await connection.send("Fetch.disable", {}, options).catch(() => undefined);
    }
  }

  /**
   * Wait until `committed` holds for the main frame, reading the frame tree as
   * the authority so a commit event still in flight cannot be missed. Ends
   * early when `abandoned` reports that the browser gave the navigation up.
   */
  private async waitForCommit(
    state: TargetState,
    committed: () => boolean,
    abandoned: () => boolean,
    deadline: number,
  ): Promise<"committed" | "abandoned" | "timeout"> {
    for (;;) {
      if (committed()) return "committed";
      await this.refreshFrame(state);
      if (committed()) return "committed";
      if (state.dialog) {
        // A beforeunload prompt holds the navigation until it is answered.
        throw new DialogOpenedSignal("browser navigation opened a JavaScript dialog");
      }
      if (abandoned()) return "abandoned";
      if (Date.now() >= deadline) return "timeout";
      await delay(NAVIGATION_COMMIT_POLL_MS);
    }
  }

  /**
   * Fail a navigation whose page did not commit. One still pending is stopped
   * first, so it cannot replace the page later; the failure observation then
   * shows the page the tab kept.
   */
  private async failUncommittedNavigation(
    state: TargetState,
    loaderBefore: string,
    outcome: "abandoned" | "timeout",
    committed: () => boolean,
  ): Promise<void> {
    if (outcome === "timeout") {
      await this.sendActionTarget(
        state,
        "Page.stopLoading",
        {},
        { potentialEffect: false, timeoutMs: TARGET_CLOSE_SETTLE_TIMEOUT_MS },
      ).catch(() => undefined);
    }
    await this.refreshFrame(state);
    if (committed()) return;
    const kept =
      state.frame.loaderId === loaderBefore ? "; the tab still shows its previous page" : "";
    throw outcome === "timeout"
      ? new InteractionDefiniteDriverError(
          "timeout",
          `browser navigation did not commit a new page in time and was stopped${kept}`,
          true,
        )
      : new InteractionDefiniteDriverError(
          "resource_unavailable",
          `browser navigation was cancelled before its page committed${kept}`,
          true,
        );
  }

  protected async navigateHistory(
    state: TargetState,
    direction: "back" | "forward",
  ): Promise<void> {
    if (this.engine === "lightpanda") {
      // Pinned Lightpanda mixes subframe loads into its session-wide history
      // and traverses every entry in the main frame. The CDP entries omit
      // frame identity, so filtering URLs cannot recover safe target history.
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "Lightpanda does not support safe Back/Forward history; navigate to an explicit URL",
      );
    }
    const startedAt = Date.now();
    const deadline = startedAt + DEFAULT_ACTION_TIMEOUT_MS;
    const effectsBefore = state.actionEffectCount;
    const history = await this.navigationHistory(state);
    const start = history.entries[history.index];
    let index = history.index + (direction === "back" ? -1 : 1);
    // A page can add entries for the URL it already shows without the
    // person's input, as some sign-in pages do as they open. Going back to
    // one changes nothing visible, so Back passes over them, as Chromium's
    // own Back button does. Entries made after input (a dialog that closes
    // on Back) stay single steps.
    if (
      direction === "back" &&
      start &&
      history.entries[index]?.url === start.url &&
      !(await this.documentActivated(state))
    ) {
      while (history.entries[index]?.url === start.url) index -= 1;
    }
    if (!Number.isFinite(history.entries[index]?.id)) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        `browser target has no ${direction} history entry`,
      );
    }
    for (let skipped = 0; ; skipped += 1) {
      const entry = history.entries[index]!;
      const documentsBefore = state.documentCommits;
      await this.stepToHistoryEntry(state, entry.id, skipped === 0 ? startedAt : Date.now());
      if (direction === "forward") return;
      if (!(await this.returnedToStart(state, documentsBefore, index, entry, start))) return;
      // The page sent the tab back to where Back started by itself as soon
      // as it opened: it is a redirect step, so going back to it changes
      // nothing. Go to the entry before it instead. A redirect only adds or
      // replaces entries from this one on, so the earlier ones are unchanged.
      // A page that sends the tab anywhere else is where Back goes, as in a
      // person's browser.
      const earlier = history.entries[index - 1];
      if (!earlier || skipped + 1 >= HISTORY_REDIRECT_SKIPS || Date.now() >= deadline) {
        // The outcome is known: the tab went on to a page by itself, and the
        // failure's observation shows which. Nothing is left to replay.
        state.actionEffectCount = effectsBefore;
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          `going back opened ${entry.url}, which went on to ${state.frame.url} by itself; ${
            earlier
              ? `navigate to the page before it, ${earlier.url}, instead`
              : "there is no earlier page in this tab's history, so navigate to a URL instead"
          }`,
        );
      }
      index -= 1;
    }
  }

  /** The tab's history entries and the index of the one it shows. */
  private async navigationHistory(
    state: TargetState,
  ): Promise<{ index: number; entries: { id: number; url: string }[] }> {
    const history = await this.sendActionTarget<{
      currentIndex?: unknown;
      entries?: unknown;
    }>(state, "Page.getNavigationHistory", {});
    const entries = (Array.isArray(history.entries) ? history.entries : []).map((entry) =>
      isRecord(entry) && typeof entry.id === "number"
        ? { id: entry.id, url: typeof entry.url === "string" ? entry.url : "" }
        : { id: Number.NaN, url: "" },
    );
    const index = typeof history.currentIndex === "number" ? history.currentIndex : -1;
    return { index, entries };
  }

  /** Whether the page has had the person's (or the agent's) input since it
   * loaded. Unknown counts as yes, so Back then takes a single step. */
  private async documentActivated(state: TargetState): Promise<boolean> {
    try {
      return (
        (await this.evaluate(state, "navigator.userActivation?.hasBeenActive ?? true")) !== false
      );
    } catch {
      return true;
    }
  }

  private async stepToHistoryEntry(
    state: TargetState,
    entryId: number,
    startedAt: number,
  ): Promise<void> {
    const commitsBefore = state.mainFrameCommits;
    const loaderBefore = state.frame.loaderId;
    await this.sendActionTarget(state, "Page.navigateToHistoryEntry", { entryId });
    // The entry commits after Chromium answered: a new document, a page the
    // back/forward cache restores, or a same-document entry (pushState).
    const committed = () => state.mainFrameCommits !== commitsBefore;
    const outcome = await this.waitForCommit(
      state,
      committed,
      () => false,
      Math.max(startedAt + this.navigationCommitTimeoutMs, Date.now() + NAVIGATION_COMMIT_GRACE_MS),
    );
    if (outcome !== "committed")
      await this.failUncommittedNavigation(state, loaderBefore, outcome, committed);
    await this.waitForDocumentReady(state, DEFAULT_ACTION_TIMEOUT_MS);
    await this.refreshFrame(state);
  }

  /**
   * Whether the page a Back step opened sent the tab on by itself, right away,
   * to the page Back started from: the same origin and path (a sign-in page
   * often gains new query parameters), in a document committed after the
   * step's own, for a different entry or URL. A page that reloads itself as it
   * is shown again stays where it is.
   *
   * A same-document step (pushState) loads nothing, so nothing is watched.
   * Otherwise the page's start-up code is let run: what its scripts do as
   * they load, on DOMContentLoaded and, when the page has already loaded, on
   * load and pageshow (a page restored from the back/forward cache runs those
   * again), each followed by their zero-delay timers. A page still loading
   * images or other subresources is not waited for.
   */
  private async returnedToStart(
    state: TargetState,
    documentsBefore: number,
    index: number,
    entry: { id: number; url: string },
    start: { url: string } | undefined,
  ): Promise<boolean> {
    if (!start || state.documentCommits === documentsBefore) return false;
    for (let hop = 0; hop < HISTORY_REDIRECT_HOPS && !state.dialog; hop += 1) {
      const documents = state.documentCommits;
      if (!state.navigationPending) {
        try {
          await this.sendTarget(
            state,
            "Runtime.evaluate",
            { expression: PAGE_STARTUP_SETTLED_EXPRESSION, awaitPromise: true },
            { timeoutMs: HISTORY_STARTUP_LIMIT_MS },
          );
        } catch {
          // A page that sends the tab on takes its context with it, and a
          // busy one runs out the limit; the checks below see where it is.
        }
      }
      if (state.dialog) return false;
      if (state.navigationPending) await this.settleActionNavigation(state);
      await this.refreshFrame(state);
      if (state.documentCommits === documents) break;
    }
    if (state.dialog || state.documentCommits - documentsBefore < 2) return false;
    if (!sameOriginAndPath(state.frame.url, start.url)) return false;
    const now = await this.navigationHistory(state);
    return now.index !== index || now.entries[now.index]?.url !== entry.url;
  }

  private async waitForDocumentReady(state: TargetState, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (await this.documentReady(state)) return;
      } catch (error) {
        // A document that has just committed may not have its JavaScript
        // context yet; read it again shortly.
        if (!missingExecutionContext(error)) throw error;
      }
      await delay(25);
    }
    throw new InteractionDefiniteDriverError("timeout", "browser navigation timed out", true);
  }

  protected async documentReady(state: TargetState): Promise<boolean> {
    const value = await this.evaluate(state, "document.readyState");
    return value === "interactive" || value === "complete";
  }

  /**
   * A click often starts a request whose response then updates the page, as
   * when a form posts and shows "Submitted". Observing immediately shows the
   * page before that update, so the agent waits for, or guesses at, a result
   * that is already on its way. Briefly wait for the requests the action
   * itself started (not ones already open, such as long polls) to finish,
   * then give the page a moment to apply the response. Actions that caused
   * no network activity pay nothing, and the wait is bounded.
   */
  protected async settleActionRequests(
    state: TargetState,
    before: ActionSettleBaseline,
  ): Promise<void> {
    if (state.dialog) return;
    try {
      // The renderer reports a request or navigation it starts before it
      // answers a later command on the same session, so one cheap round trip
      // makes sure the ones this action started have been sent, and a flush
      // that they have been seen where events arrive separately from replies.
      await this.sendTarget(state, "Runtime.getIsolateId", {});
      await (await this.ensureConnection()).flushEvents?.();
    } catch {
      // Settling only improves the snapshot; it never decides the outcome.
    }
    if (state.navigationSequence !== before.navigation) await this.settleActionNavigation(state);
    if (state.dialog || state.networkActivitySequence === before.activity) return;
    const deadline = Date.now() + ACTION_REQUEST_SETTLE_LIMIT_MS;
    const pending = () =>
      state.networkTrackingOverflow ||
      [...state.inflightRequests].some(
        (requestId) =>
          !before.open.has(requestId) &&
          requestLoad(state.requests.get(requestId), Date.now()) === "loading",
      );
    while (pending() && Date.now() < deadline && !state.dialog && this.keepsSettling(state)) {
      await delay(ACTION_REQUEST_POLL_MS);
    }
    if (!state.dialog && this.keepsSettling(state)) await delay(ACTION_RESPONSE_APPLY_MS);
  }

  /** Whether settling may go on: `state` is still this tab's attachment and
   * the action has time left. A tab that closed (a popup its page closed, say)
   * or lost its attachment has nothing left to settle, and an action out of
   * time must answer now, so the settle waits end at once instead of at their
   * bound. */
  private keepsSettling(state: TargetState): boolean {
    return this.attached(state) && !actionBudgetSpent();
  }

  /**
   * An action started a main-frame navigation (a submitted form, a followed
   * link). Wait, within a bound, for the new document to commit and parse, so
   * the result shows the page the action led to instead of the one it left.
   * A navigation that ends without a new document (a 204 answer, a download)
   * stops the wait as soon as the frame stops loading.
   */
  private async settleActionNavigation(state: TargetState): Promise<void> {
    const deadline = Date.now() + ACTION_NAVIGATION_SETTLE_LIMIT_MS;
    const loaderId = state.frame.loaderId;
    while (
      state.navigationPending &&
      Date.now() < deadline &&
      !state.dialog &&
      this.keepsSettling(state)
    ) {
      if (state.frame.loaderId !== loaderId) break;
      await delay(ACTION_REQUEST_POLL_MS);
    }
    if (state.dialog || state.frame.loaderId === loaderId) return;
    while (Date.now() < deadline && !state.dialog && this.keepsSettling(state)) {
      try {
        if (await this.documentReady(state)) return;
      } catch {
        // The new document's context may not exist yet; try again shortly.
      }
      await delay(ACTION_REQUEST_POLL_MS);
    }
  }

  /** After an action's input: when it started a navigation that has not
   * committed yet, wait for it to commit or to be stopped as unanswered, and
   * end the action with a definite reason in the second case. */
  protected async awaitActionNavigation(state: TargetState): Promise<void> {
    const watch = state.actionNavigation;
    // A same-document step commits without ending the load, and a dialog
    // stops the wait: neither leaves an unanswered navigation behind.
    if (watch) {
      while (
        state.actionNavigation === watch &&
        state.navigationPending &&
        state.navigationSequence === watch.sequence &&
        state.mainFrameCommits === watch.commits &&
        !state.dialog &&
        this.attached(state)
      ) {
        await Promise.race([watch.ended, delay(ACTION_REQUEST_POLL_MS)]);
      }
    }
    const url = state.unansweredActionNavigation;
    if (url === null || url === undefined) return;
    state.unansweredActionNavigation = null;
    throw new ActionNavigationNotAnsweredError(url, this.navigationCommitTimeoutMs);
  }

  /**
   * Menus, listboxes and dialogs usually animate out before they leave the
   * DOM. A snapshot taken mid-animation reports UI the action already
   * dismissed, so briefly wait for finite running animations to finish.
   * Infinite ones (spinners) are ignored and the wait is bounded. This is a
   * read in an isolated world: page scripts cannot stall or observe it, and
   * any failure simply observes the page as it is.
   */
  protected async settleFiniteAnimations(state: TargetState): Promise<void> {
    if (this.engine !== "chromium" || state.dialog) return;
    await this.evaluateForSettle(
      state,
      SETTLE_FINITE_ANIMATIONS_EXPRESSION,
      ANIMATION_SETTLE_LIMIT_MS + 1_000,
    );
  }

  /**
   * Many handlers await something before their request: reading the chosen
   * file, hashing a password, a validation promise. When the action's first
   * settle ran, that request had not started, so the result would show the
   * page before the response the agent is waiting for. Give such a handler
   * one frame to start its request, and settle every request started since
   * `later` (taken before animations settled) like the others. A page that
   * starts nothing pays only that frame.
   */
  protected async settleLateActionRequests(
    state: TargetState,
    later: ActionSettleBaseline,
  ): Promise<void> {
    if (this.engine !== "chromium" || state.dialog) return;
    await this.evaluateForSettle(state, LATE_REQUEST_FRAME_EXPRESSION, 1_000);
    await this.settleActionRequests(state, later);
    if (
      state.networkActivitySequence !== later.activity ||
      state.navigationSequence !== later.navigation
    ) {
      await this.settleFiniteAnimations(state);
    }
  }
}

/** Finding the element an action names, by reference or by locator. @internal */
class BrowserElementResolver extends BrowserNavigation {
  async readDom(
    tabId: string,
    request: BrowserDomReadRequestValue,
  ): Promise<BrowserDomReadResponseValue> {
    return await withinReadBudget(() => this.readDomWithin(tabId, request));
  }

  private async readDomWithin(
    tabId: string,
    request: BrowserDomReadRequestValue,
  ): Promise<BrowserDomReadResponseValue> {
    return await this.withTarget(
      this.browserTargetIdOf(tabId),
      async (state) => {
        if (request.kind === "count") {
          assertSafeDomReadSelector(request.selector);
        } else if (request.locator.kind === "css") {
          assertSafeDomReadSelector(request.locator.selector);
        }
        if (state.dialog) {
          throw new InteractionDefiniteDriverError(
            "resource_unavailable",
            `${dialogSummary(state.dialog)} Page reads are unavailable until it is handled. ${DIALOG_GUIDANCE}`,
          );
        }
        return await this.untilDialog(
          state,
          async () => await this.readDomUnlocked(state, request),
        );
      },
      { read: true },
    );
  }

  private async readDomUnlocked(
    state: TargetState,
    request: BrowserDomReadRequestValue,
  ): Promise<BrowserDomReadResponseValue> {
    await this.refreshFrame(state);
    this.assertReadGenerations(request, state);
    let result: Record<string, unknown>;
    if (request.kind === "count") {
      const count = await this.domSelectorCount(state, request.selector);
      result = { kind: "count", count, truncated: false };
    } else {
      const entry = await this.resolveLocator(state, request.locator);
      const value = await this.callOnNode(
        state,
        entry.backendDOMNodeId,
        DOM_READ_FUNCTION,
        [
          { value: request.maxChars ?? 4_096 },
          { value: request.attributes ?? [] },
          { value: false },
          { value: request.offset ?? 0 },
        ],
        { isolatedFrameId: entry.frameId ?? state.frame.id },
      );
      if (!isRecord(value) || value.ok !== true) {
        throw new InteractionDefiniteDriverError(
          "locator_not_found",
          "browser DOM element is no longer available",
        );
      }
      result = {
        kind: "element",
        count: 1,
        text: value.text,
        value: value.value,
        attributes: value.attributes,
        redacted: value.redacted,
        truncated: value.truncated,
      };
    }
    await this.refreshFrame(state);
    this.assertReadGenerations(request, state);
    return BrowserDomReadResponse.parse({ ...this.targetStateFrom(state), ...result });
  }

  private async domSelectorCount(state: TargetState, selector: string): Promise<number> {
    return (await this.domMatchNodeIds(state, selector)).length;
  }

  /** Resolve a locator an action is about to act on and, when the command is
   * traced, record which element it resolved to before any input is sent. */
  /**
   * The element an action acts on, once it can take the action. A role, label,
   * text, placeholder, test id or CSS locator waits for its element to appear,
   * as after a click that loads the next page or a form that renders late; an
   * input action also waits while the element is disabled, as in a form whose
   * fields stay greyed out until it loads. So a batch of steps across page
   * changes runs without an observation between them. A ref names a node the
   * caller already saw, so it does not wait to appear. The wait ends at
   * LOCATOR_WAIT_MS; the action then fails as it would have without waiting.
   * Only a later action of a batch without fenceEachAction may follow the page
   * to a new document while it waits; any other action stops with
   * document_stale before input, as its document fence requires.
   */
  protected async resolveActionLocator(
    state: TargetState,
    locator: BrowserLocator,
    options: { input?: boolean } = {},
  ): Promise<CdpAccessibilityEntry> {
    const input = options.input ?? true;
    const deadline = state.locatorDeadline ?? Date.now() + LOCATOR_WAIT_MS;
    const fence = state.locatorFollowsNavigation
      ? null
      : { document: state.documentGeneration, frame: state.frameGeneration };
    let pause = 25;
    let entry: CdpAccessibilityEntry;
    let finalAttempt = false;
    let missed = false;
    let read: AccessibilityRead = "read";
    for (;;) {
      let found: CdpAccessibilityEntry | null = null;
      const purpose: AccessibilityRead = finalAttempt ? "final" : read;
      read = "read";
      // The document this attempt reads. A match counts only if that document
      // is still the current one once the element is found.
      const document = state.documentGeneration;
      try {
        found = await this.resolveLocator(state, locator, purpose);
      } catch (error) {
        const notFound =
          error instanceof InteractionDefiniteDriverError && error.code === "locator_not_found";
        if (locator.kind === "ref" || !notFound || finalAttempt) throw error;
        // Polls may reuse Chromium's tree; "not found" is only reported from
        // a freshly built one, and the first miss looks again at once.
        if (!missed) {
          missed = true;
          read = "miss";
          continue;
        }
        if (Date.now() >= deadline) {
          finalAttempt = true;
          continue;
        }
      }
      if (
        fence &&
        (state.documentGeneration !== fence.document || state.frameGeneration !== fence.frame)
      ) {
        throw new InteractionDefiniteDriverError(
          "document_stale",
          "browser document changed while the action waited for its element",
        );
      }
      if (found && state.documentGeneration !== document) {
        // A followed navigation committed while this attempt read the page
        // it left: look for the element again in the new document.
        found = null;
      }
      if (found) {
        if (!input || Date.now() >= deadline || !(await this.nodeDisabled(state, found))) {
          entry = found;
          if (state.inputFence !== null && state.inputFence !== document) {
            // An action with two elements (a drag) needs both in one document.
            throw new InteractionDefiniteDriverError(
              "document_stale",
              "browser document changed while the action waited for its element",
            );
          }
          state.inputFence = document;
          break;
        }
      }
      await delay(pause);
      pause = Math.min(pause * 2, 200);
    }
    const current = state.actionTrace;
    if (current) {
      current.trace.record(await this.describeResolvedTarget(state, entry, current.actionIndex));
    }
    return entry;
  }

  /** Whether a resolved element is disabled, natively or with aria-disabled. */
  private async nodeDisabled(state: TargetState, entry: CdpAccessibilityEntry): Promise<boolean> {
    if (entry.nodeId !== "" && entry.states.includes("disabled")) return true;
    try {
      return (
        (await this.callOnNode(state, entry.backendDOMNodeId, NODE_DISABLED_FUNCTION, [])) === true
      );
    } catch (error) {
      // A node that went away is re-resolved on the next try.
      if (error instanceof InteractionDefiniteDriverError && error.code === "locator_not_found") {
        return true;
      }
      throw error;
    }
  }

  private async describeResolvedTarget(
    state: TargetState,
    entry: CdpAccessibilityEntry,
    actionIndex: number,
  ): Promise<BrowserActionResolvedTargetValue> {
    if (entry.nodeId !== "") {
      // Accessibility-resolved locators already carry role, name and ancestry.
      const snapshot = state.accessibility;
      const container =
        snapshot && snapshot.entriesByNodeId.has(entry.nodeId)
          ? accessibilityContainer(snapshot, entry.nodeId)
          : null;
      return {
        actionIndex,
        ref: entry.ref || null,
        role: boundedTargetRole(entry.role),
        name: boundedTargetText(entry.name),
        container: container
          ? { role: boundedTargetRole(container.role), name: boundedTargetText(container.name) }
          : null,
      };
    }
    // CSS, test id and placeholder locators resolve through the DOM. Read that
    // node and its ancestors from Chromium's accessibility tree. The read is
    // optional: an engine or frame without it reports no role or container.
    const unknown: BrowserActionResolvedTargetValue = {
      actionIndex,
      ref: null,
      role: "generic",
      name: null,
      container: null,
    };
    if (entry.backendDOMNodeId === null) return unknown;
    let response: { nodes?: unknown };
    try {
      response = await this.sendTarget(state, "Accessibility.getPartialAXTree", {
        backendNodeId: entry.backendDOMNodeId,
        fetchRelatives: true,
      });
    } catch {
      return unknown;
    }
    if (!Array.isArray(response.nodes)) return unknown;
    // Marked with the frame's protected fields, as an observation's tree is,
    // so a protected field keeps its label and never its value.
    let marked: CdpAxNode[];
    try {
      const frameId = entry.frameId ?? state.frame.id;
      const protection = await this.readPageProtection(state);
      const reasonOf = (backendNodeId: number) =>
        protection.nodes.get(protectedNodeKey(frameId, backendNodeId));
      let nodes = response.nodes as CdpAxNode[];
      if (reasonOf(entry.backendDOMNodeId)) {
        nodes = await this.withLabelSubtrees(state, frameId, nodes, entry.backendDOMNodeId);
      }
      marked = this.protectAccessibility(
        nodes.map((node) => ({ ...node, frameId: node.frameId ?? frameId })),
        protection,
      );
    } catch {
      return unknown;
    }
    let snapshot: CdpAccessibilitySnapshot;
    try {
      snapshot = normalizeCdpAccessibilityTree({
        nodes: marked,
        controllerGeneration: this.controllerGeneration,
        targetId: state.targetId,
        documentGeneration: state.documentGeneration,
      });
    } catch {
      return unknown;
    }
    const resolved = snapshot.entries.find(
      (candidate) => candidate.backendDOMNodeId === entry.backendDOMNodeId,
    );
    if (!resolved) return unknown;
    // An element that holds a protected field without being one is named by
    // its role alone: this partial tree cannot show which of its text is
    // public. A protected field itself keeps the name an observation shows
    // (its label, never its value).
    let protectedReason: unknown;
    try {
      protectedReason = await this.callOnNode(
        state,
        entry.backendDOMNodeId,
        `function() { return (${PROTECTED_CONTENT_FUNCTION})(this, null); }`,
        [],
        { isolatedFrameId: entry.frameId ?? state.frame.id },
      );
    } catch {
      return unknown;
    }
    const container = accessibilityContainer(snapshot, resolved.nodeId);
    return {
      ...unknown,
      role: boundedTargetRole(resolved.role),
      name: protectedReason && !resolved.protectedReason ? null : boundedTargetText(resolved.name),
      container: container
        ? { role: boundedTargetRole(container.role), name: boundedTargetText(container.name) }
        : null,
    };
  }

  /** A partial tree with the subtrees its target's name was taken from (a
   * label, aria-labelledby) read in, so a protected field's label can be
   * shown to hold no protected text. The read is bounded; what it leaves out
   * keeps the label hidden. */
  private async withLabelSubtrees(
    state: TargetState,
    frameId: string,
    nodes: readonly CdpAxNode[],
    backendDOMNodeId: number,
  ): Promise<CdpAxNode[]> {
    const byId = new Map<string, CdpAxNode>();
    const byBackend = new Map<number, CdpAxNode>();
    const add = (node: unknown): void => {
      if (!isRecord(node) || typeof node.nodeId !== "string" || byId.has(node.nodeId)) return;
      const axNode = node as CdpAxNode;
      byId.set(node.nodeId, axNode);
      if (typeof axNode.backendDOMNodeId === "number") {
        byBackend.set(axNode.backendDOMNodeId, axNode);
      }
    };
    for (const node of nodes) add(node);
    const target = byBackend.get(backendDOMNodeId);
    if (!target) return [...byId.values()];
    let reads = 0;
    const read = async (method: string, params: Record<string, unknown>): Promise<void> => {
      if (reads >= LABEL_SUBTREE_READS || byId.size >= LABEL_SUBTREE_NODES) return;
      reads += 1;
      const response = await this.sendTarget<{ nodes?: unknown }>(state, method, params);
      if (Array.isArray(response.nodes)) for (const node of response.nodes) add(node);
    };
    const pending: CdpAxNode[] = [];
    for (const relatedId of nameRelatedBackendNodeIds(target)) {
      if (!byBackend.has(relatedId)) {
        await read("Accessibility.getPartialAXTree", {
          backendNodeId: relatedId,
          fetchRelatives: false,
        });
      }
      const related = byBackend.get(relatedId);
      if (related) pending.push(related);
    }
    const seen = new Set<string>();
    while (pending.length > 0) {
      const node = pending.pop()!;
      const nodeId = String(node.nodeId);
      if (node === target || seen.has(nodeId)) continue;
      seen.add(nodeId);
      if (node.role?.value === "StaticText") continue;
      const childIds = Array.isArray(node.childIds) ? node.childIds.map(String) : [];
      if (childIds.some((childId) => !byId.has(childId))) {
        await read("Accessibility.getChildAXNodes", { id: nodeId, frameId });
      }
      for (const childId of childIds) {
        const child = byId.get(childId);
        if (child) pending.push(child);
      }
    }
    return [...byId.values()];
  }

  protected async resolveLocator(
    state: TargetState,
    locator: BrowserLocator,
    read: AccessibilityRead = "read",
  ): Promise<CdpAccessibilityEntry> {
    // Each resolution decides where this node's DOM and runtime calls go:
    // the page session, or the session of the cross-origin frame holding it.
    state.nodeRoute = null;
    const entry = await this.resolveLocatorInPage(state, locator, read);
    state.nodeRoute = this.oopifForFrame(state, entry.frameId);
    return entry;
  }

  private async resolveLocatorInPage(
    state: TargetState,
    locator: BrowserLocator,
    read: AccessibilityRead = "read",
  ): Promise<CdpAccessibilityEntry> {
    await this.refreshFrame(state);
    if (locator.kind === "css" || locator.kind === "test_id" || locator.kind === "placeholder") {
      const backendDOMNodeId = await this.uniqueDomMatch(state, domLocatorSelector(locator));
      return syntheticEntry(backendDOMNodeId);
    }
    // A reference already identifies one concrete node. Revalidate that node
    // against Chromium instead of reading every unrelated node before input.
    // Frame/engine cases without this exact proof retain full-tree resolution.
    // The snapshot the ref came from, while no input was sent since it was
    // read: a page that redraws after the caller's own input is a page the
    // caller has not seen.
    const previous =
      locator.kind === "ref" && state.accessibilityReadAtEffect === state.actionEffectCount
        ? state.accessibility
        : null;
    const previousDocument = state.documentGeneration;
    if (locator.kind === "ref" && this.engine === "chromium") {
      const cached = state.accessibility?.entriesByRef.get(locator.ref);
      if (cached?.backendDOMNodeId != null && cached.frameId === state.frame.id) {
        const partial = await this.resolveMainFrameReference(state, cached);
        if (partial) return partial;
      }
    }
    const accessibility = await this.refreshAccessibility(state, read);
    if (locator.kind === "ref") {
      const entry =
        accessibility.entriesByRef.get(locator.ref) ??
        (previous && state.documentGeneration === previousDocument
          ? redrawnReference(previous, accessibility, locator.ref)
          : undefined);
      if (!entry || entry.backendDOMNodeId === null) {
        throw new InteractionDefiniteDriverError(
          "locator_not_found",
          "browser element reference is stale or unavailable",
        );
      }
      return entry;
    }
    const matches = accessibilityLocatorMatches(accessibility.entries, locator);
    const needle = locator.kind === "role" ? locator.name : locator.text;
    // "Save" also matches "Save as draft". When exactly one candidate's whole
    // name is the requested text, that is the element the caller named.
    const unique =
      uniqueEntries(matches) ??
      (needle !== undefined && !locator.exact
        ? uniqueEntries(matches.filter((entry) => sameAccessibleName(entry.name, needle)))
        : null);
    if (!unique) {
      throw new InteractionDefiniteDriverError(
        matches.length === 0 ? "locator_not_found" : "locator_ambiguous",
        matches.length === 0
          ? "browser locator found no element"
          : ambiguousLocatorMessage(matches),
      );
    }
    return unique;
  }

  private async resolveMainFrameReference(
    state: TargetState,
    previous: CdpAccessibilityEntry,
  ): Promise<CdpAccessibilityEntry | null> {
    const frame = state.frame;
    let response: { nodes?: unknown };
    try {
      response = await this.sendTarget(state, "Accessibility.getPartialAXTree", {
        backendNodeId: previous.backendDOMNodeId,
        fetchRelatives: false,
      });
    } catch (error) {
      // Older CDP implementations and disappeared nodes can reject this read.
      // Full-tree resolution remains authoritative; no input has been sent.
      if (error instanceof CdpProtocolError) return null;
      throw error;
    }
    if (!Array.isArray(response.nodes)) return null;
    await this.refreshFrame(state);
    if (frame.id !== state.frame.id || frame.loaderId !== state.frame.loaderId) {
      throw new InteractionDefiniteDriverError(
        "document_stale",
        "browser document changed while resolving the element reference",
      );
    }
    // Marked as an observation's tree is, and what the snapshot withheld
    // from this node stays withheld.
    const protectedReason = previous.protectedReason ?? null;
    const nodes = this.protectAccessibility(
      (response.nodes as CdpAxNode[]).map((node) => ({
        ...node,
        frameId: node.frameId ?? frame.id,
      })),
      await this.readPageProtection(state),
    ).map((node) =>
      protectedReason &&
      !node.protectedReason &&
      node.backendDOMNodeId === previous.backendDOMNodeId
        ? { ...node, protectedReason }
        : node,
    );
    const read = normalizeCdpAccessibilityTree({
      nodes: namespaceCdpAccessibilityFrame(frame.id, nodes, `${frame.id}\0${frame.loaderId}`),
      controllerGeneration: this.controllerGeneration,
      targetId: state.targetId,
      documentGeneration: state.documentGeneration,
    }).entriesByRef.get(previous.ref);
    const current =
      read && previous.nameWithheld ? { ...read, name: previous.name, nameWithheld: true } : read;
    // Chromium's incremental tree can report a visible node as not rendered.
    // Without this proof, the rebuilt full tree decides whether the ref holds.
    return current && current.backendDOMNodeId === previous.backendDOMNodeId ? current : null;
  }

  private async uniqueDomMatch(state: TargetState, selector: string): Promise<number> {
    const nodeIds = await this.domMatchNodeIds(state, selector);
    if (nodeIds.length === 0) {
      throw new InteractionDefiniteDriverError(
        "locator_not_found",
        "browser locator found no element",
      );
    }
    if (nodeIds.length !== 1) {
      throw new InteractionDefiniteDriverError(
        "locator_ambiguous",
        "browser locator matched multiple elements",
      );
    }
    const backendNodeId = await this.describeBackendNode(state, nodeIds[0]!);
    if (backendNodeId === null) {
      throw new InteractionDefiniteDriverError(
        "locator_not_found",
        "browser locator found no element",
      );
    }
    return backendNodeId;
  }

  /**
   * The node ids `selector` matches in the current main-frame document.
   * DOM.getDocument and DOM.querySelectorAll are two calls, and a document
   * that commits between them (a navigation while a locator waits) drops the
   * root's node id. Chromium refuses that query with the same error code as
   * an invalid selector, so only a refusal of a root it still holds reports
   * the selector as invalid; a vanished root is read again from the new
   * document, whose generation the caller's fence then sees.
   */
  private async domMatchNodeIds(state: TargetState, selector: string): Promise<number[]> {
    for (let attempt = 1; ; attempt += 1) {
      const document = await this.sendTarget<{ root?: unknown }>(state, "DOM.getDocument", {
        depth: 0,
        pierce: true,
      });
      if (!isRecord(document.root) || typeof document.root.nodeId !== "number") {
        throw new Error("CDP returned an invalid DOM root");
      }
      let result: { nodeIds?: unknown };
      try {
        result = await this.sendTarget(state, "DOM.querySelectorAll", {
          nodeId: document.root.nodeId,
          selector,
        });
      } catch (error) {
        if (cdpNodeGone(error)) {
          if (attempt >= DOM_QUERY_ATTEMPTS) throw error;
          await this.refreshFrame(state);
          continue;
        }
        if (error instanceof CdpProtocolError) {
          throw new InteractionDefiniteDriverError(
            "invalid_action",
            "browser CSS selector is invalid",
          );
        }
        throw error;
      }
      if (!Array.isArray(result.nodeIds)) {
        throw new Error("CDP returned an invalid DOM query result");
      }
      return result.nodeIds.filter((value): value is number => typeof value === "number");
    }
  }

  /** A matched node's backend id, or null when its document has since gone. */
  private async describeBackendNode(state: TargetState, nodeId: number): Promise<number | null> {
    let described: { node?: unknown };
    try {
      described = await this.sendTarget<{ node?: unknown }>(state, "DOM.describeNode", {
        nodeId,
      });
    } catch (error) {
      if (cdpNodeGone(error)) return null;
      throw error;
    }
    if (!isRecord(described.node) || typeof described.node.backendNodeId !== "number") {
      throw new Error("CDP did not resolve the DOM locator");
    }
    return described.node.backendNodeId;
  }

  /**
   * Every element a locator names. A wait asks whether such an element is on
   * screen, not which one to act on, so several matches are not an error:
   * "visible" holds when any match is visible and "hidden" when none is.
   */
  private async locatorCandidates(
    state: TargetState,
    locator: BrowserLocator,
    read: AccessibilityRead,
  ): Promise<CdpAccessibilityEntry[]> {
    if (locator.kind === "ref") return [await this.resolveLocatorInPage(state, locator, read)];
    await this.refreshFrame(state);
    if (locator.kind === "css" || locator.kind === "test_id" || locator.kind === "placeholder") {
      const nodeIds = await this.domMatchNodeIds(state, domLocatorSelector(locator));
      const entries: CdpAccessibilityEntry[] = [];
      for (const nodeId of nodeIds.slice(0, WAIT_LOCATOR_CANDIDATE_LIMIT)) {
        const backendNodeId = await this.describeBackendNode(state, nodeId);
        if (backendNodeId !== null) entries.push(syntheticEntry(backendNodeId));
      }
      return entries;
    }
    const accessibility = await this.refreshAccessibility(state, read);
    const byBackend = new Map<number, CdpAccessibilityEntry>();
    for (const entry of accessibilityLocatorMatches(accessibility.entries, locator)) {
      if (entry.backendDOMNodeId !== null && !byBackend.has(entry.backendDOMNodeId)) {
        byBackend.set(entry.backendDOMNodeId, entry);
      }
    }
    return [...byBackend.values()].slice(0, WAIT_LOCATOR_CANDIDATE_LIMIT);
  }

  /** Every frame in the tab, each with the session that renders it: the
   * page's own frames and each cross-origin frame's. */
  protected async tabFrames(
    state: TargetState,
  ): Promise<Array<{ sessionId: string; frameId: string }>> {
    const sessions = [...state.oopifs.values()].map((oopif) => oopif.sessionId);
    const trees = await Promise.all(
      [state.sessionId, ...sessions].map(async (sessionId) => ({
        sessionId,
        frames: flattenFrameTree(await this.frameTree(sessionId, 2_000)),
      })),
    );
    // A cross-origin frame is listed by the session that renders it.
    const rendered = new Set(
      trees.slice(1).flatMap((tree) => tree.frames.map((frame) => frame.id)),
    );
    return trees.flatMap((tree, index) =>
      tree.frames
        .filter((frame) => index > 0 || !rendered.has(frame.id))
        .map((frame) => ({ sessionId: tree.sessionId, frameId: frame.id })),
    );
  }

  /** The frame and every frame holding it up to the page, innermost first,
   * each with the session that renders it; null when that chain cannot be
   * read. */
  protected async framesHolding(
    state: TargetState,
    frameId: string,
  ): Promise<Array<{ sessionId: string; frameId: string }> | null> {
    const connection = await this.ensureConnection();
    const frames: Array<{ sessionId: string; frameId: string }> = [];
    let oopif = this.oopifForFrame(state, frameId);
    let current = frameId;
    for (let depth = 0; depth < 8; depth += 1) {
      const sessionId = oopif?.sessionId ?? state.sessionId;
      const response = await connection.send<{ frameTree?: unknown }>(
        "Page.getFrameTree",
        {},
        { sessionId, timeoutMs: 2_000 },
      );
      const path = framePath(response.frameTree, current);
      if (path === null) return null;
      for (const id of path.frames) frames.push({ sessionId, frameId: id });
      if (!oopif) return frames;
      // A cross-origin frame's root names the frame that holds it, which
      // the session that owns its <iframe> element renders.
      if (path.parentId === null) return null;
      const parentSessionId: string = oopif.parentSessionId;
      current = path.parentId;
      oopif =
        parentSessionId === state.sessionId
          ? null
          : ([...state.oopifs.values()].find((other) => other.sessionId === parentSessionId) ??
            null);
      if (parentSessionId !== state.sessionId && oopif === null) return null;
    }
    return null;
  }

  /** The element a function run on a node returns, as a node ID, or null when
   * it returns none. */
  protected async relatedNode(
    state: TargetState,
    backendDOMNodeId: number | null,
    functionDeclaration: string,
    args: Array<{ value: unknown }>,
  ): Promise<number | null> {
    if (backendDOMNodeId === null) return null;
    const resolved = await this.sendTarget<{ object?: unknown }>(state, "DOM.resolveNode", {
      backendNodeId: backendDOMNodeId,
    });
    if (!isRecord(resolved.object) || typeof resolved.object.objectId !== "string") {
      throw new InteractionDefiniteDriverError(
        "locator_not_found",
        "browser element is no longer present",
      );
    }
    const objectIds = [resolved.object.objectId];
    try {
      const result = await this.sendActionTarget<{ result?: unknown; exceptionDetails?: unknown }>(
        state,
        "Runtime.callFunctionOn",
        {
          objectId: resolved.object.objectId,
          functionDeclaration,
          arguments: args,
          returnByValue: false,
        },
        { potentialEffect: false },
      );
      if (result.exceptionDetails) throw new Error("browser element function failed");
      if (!isRecord(result.result) || typeof result.result.objectId !== "string") return null;
      objectIds.push(result.result.objectId);
      const described = await this.sendTarget<{ node?: unknown }>(state, "DOM.describeNode", {
        objectId: result.result.objectId,
      });
      return isRecord(described.node) && typeof described.node.backendNodeId === "number"
        ? described.node.backendNodeId
        : null;
    } finally {
      for (const objectId of objectIds) {
        await this.sendTarget(state, "Runtime.releaseObject", { objectId }).catch(() => undefined);
      }
    }
  }

  protected async waitForCondition(
    state: TargetState,
    action: Extract<BrowserAction, { type: "wait" }>,
  ): Promise<void> {
    const timeoutMs = action.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    let pollMs = 0;
    let lookedFinal = false;
    let locatorPolls = 0;
    let loaded = false;
    // When a poll last saw a request still loading: one that stops counting
    // (its body stalled, or it waited too long for a response) leaves the
    // same quiet window after it as one that finished.
    let loadingSeenAt = 0;
    while (Date.now() < deadline) {
      const pollStartedAt = Date.now();
      if (action.condition === "load") {
        // An explicit load wait means the load event: images and other
        // subresources finished, unlike navigation's own interactive wait.
        if ((await this.evaluate(state, "document.readyState")) === "complete") return;
      } else if (action.condition === "network_idle") {
        if (state.networkTrackingOverflow) {
          throw new InteractionDefiniteDriverError(
            "resource_unavailable",
            "browser network tracking exceeded its bounded envelope",
            true,
          );
        }
        loaded = await this.documentReady(state);
        const now = Date.now();
        let loading = false;
        let longPolls = 0;
        let stalled = 0;
        for (const requestId of state.inflightRequests) {
          const load = requestLoad(state.requests.get(requestId), now);
          if (load === "loading") {
            loading = true;
            break;
          }
          if (load === "long_poll") longPolls += 1;
          if (load === "stalled") stalled += 1;
        }
        if (loading) loadingSeenAt = now;
        if (
          loaded &&
          !loading &&
          now - Math.max(state.lastNetworkActivityAt, loadingSeenAt) >= NETWORK_IDLE_MS
        ) {
          if (longPolls > 0) {
            state.actionTrace?.trace.record({
              actionIndex: state.actionTrace.actionIndex,
              kind: "network_busy",
              message: `page loaded; its network went quiet except for ${longPolls === 1 ? "1 request" : `${longPolls} requests`} still waiting for a response after ${formatSeconds(NETWORK_LONG_POLL_MS)} (as long polls do), so the wait ended without ${longPolls === 1 ? "it" : "them"}`,
            } satisfies BrowserActionNoteValue);
          }
          if (stalled > 0) {
            state.actionTrace?.trace.record({
              actionIndex: state.actionTrace.actionIndex,
              kind: "network_busy",
              message: `page loaded; its network went quiet except for ${stalled === 1 ? "1 response" : `${stalled} responses`} whose body has had no data for ${formatSeconds(NETWORK_BODY_STALL_MS)} (as paused streams do; more may still arrive), so the wait ended without ${stalled === 1 ? "it" : "them"}`,
            } satisfies BrowserActionNoteValue);
          }
          return;
        }
      } else if (action.locator) {
        // Polls may reuse Chromium's tree; the one after the first miss and
        // the one expected to be last before the deadline look at a freshly
        // built one, once each.
        const last: boolean = !lookedFinal && pollStartedAt + pollMs + 50 >= deadline;
        const visible = await this.locatorVisible(
          state,
          action.locator,
          last ? "final" : locatorPolls === 1 ? "miss" : "read",
        );
        if (action.condition === "visible" ? visible : !visible) return;
        lookedFinal ||= last;
        locatorPolls += 1;
        pollMs = Date.now() - pollStartedAt;
      } else {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          `${action.condition} wait requires a locator`,
        );
      }
      await delay(50);
    }
    if (
      action.locator &&
      !lookedFinal &&
      (action.condition === "visible" || action.condition === "hidden")
    ) {
      // A poll ran longer than expected and the deadline passed first: the
      // timeout is still only reported from a freshly built tree.
      const visible = await this.locatorVisible(state, action.locator, "final");
      if (action.condition === "visible" ? visible : !visible) return;
    }
    // Some live pages never go quiet: a long poll or a request the page keeps
    // open is indistinguishable from a slow fetch until it ends. A loaded page
    // is ready to use, so the wait ends here and the batch carries on, and the
    // receipt says the network never went idle rather than claim it did.
    if (action.condition === "network_idle" && loaded) {
      state.actionTrace?.trace.record({
        actionIndex: state.actionTrace.actionIndex,
        kind: "network_busy",
        message: `page loaded; its network was still busy after ${formatSeconds(timeoutMs)} (it kept requests open or kept starting new ones, as pages that poll continuously do), so the wait ended there`,
      } satisfies BrowserActionNoteValue);
      return;
    }
    const failure = new InteractionDefiniteDriverError(
      "timeout",
      "browser wait condition timed out",
      true,
    );
    // The browser answered the final probe, but the requested state never
    // arrived. A timeout thrown by the probe itself must still page.
    if (action.locator && (action.condition === "visible" || action.condition === "hidden")) {
      failure.failureReason = "locator_condition_unmet";
    }
    throw failure;
  }

  private async locatorVisible(
    state: TargetState,
    locator: BrowserLocator,
    read: AccessibilityRead = "read",
  ): Promise<boolean> {
    let candidates: CdpAccessibilityEntry[];
    try {
      candidates = await this.locatorCandidates(state, locator, read);
    } catch (error) {
      if (error instanceof InteractionDefiniteDriverError && error.code === "locator_not_found") {
        return false;
      }
      throw error;
    }
    for (const entry of candidates) {
      state.nodeRoute = this.oopifForFrame(state, entry.frameId);
      try {
        if ((await this.callOnNode(state, entry.backendDOMNodeId, VISIBLE_FUNCTION, [])) === true) {
          return true;
        }
      } catch (error) {
        // A match removed between listing and reading is simply not visible.
        if (
          !(error instanceof InteractionDefiniteDriverError && error.code === "locator_not_found")
        ) {
          throw error;
        }
      }
    }
    return false;
  }
}

/** Where to press on an element: what is visible, what covers it and how to bring it into view. @internal */
class BrowserActionPoints extends BrowserElementResolver {
  /** Scroll offsets of the window, visual viewport and every composed
   * ancestor of a node, and for a node in a child frame the same around the
   * `<iframe>` element in each document holding that frame up to the page
   * (bringing the node into view can scroll any of them), read in isolated
   * worlds so page scripts cannot fake them. Null means unknown: treat any
   * scroll as an effect. */
  private async scrollPositions(
    state: TargetState,
    backendDOMNodeId: number,
    frameId: string | undefined,
  ): Promise<string | null> {
    if (frameId === undefined) return null;
    try {
      const positions = await this.callOnNode(
        state,
        backendDOMNodeId,
        SCROLL_POSITIONS_FUNCTION,
        [],
        { isolatedFrameId: frameId },
      );
      if (typeof positions !== "string") return null;
      if (!state.nodeRoute && frameId === state.frame.id) return positions;
      const holding = await this.framesHolding(state, frameId);
      if (holding === null) return null;
      const connection = await this.ensureConnection();
      const all = [positions];
      for (let index = 1; index < holding.length; index += 1) {
        const frame = holding[index - 1]!;
        const parent = holding[index]!;
        const send = <T>(method: string, params: Record<string, unknown>) =>
          connection.send<T>(method, params, { sessionId: parent.sessionId, timeoutMs: 2_000 });
        const owner = await send<{ backendNodeId?: unknown }>("DOM.getFrameOwner", {
          frameId: frame.frameId,
        });
        const world = await send<{ executionContextId?: unknown }>("Page.createIsolatedWorld", {
          frameId: parent.frameId,
          worldName: "opengeni-dom-read",
        });
        if (
          typeof owner.backendNodeId !== "number" ||
          !Number.isSafeInteger(world.executionContextId)
        )
          return null;
        const resolved = await send<{ object?: unknown }>("DOM.resolveNode", {
          backendNodeId: owner.backendNodeId,
          executionContextId: world.executionContextId,
        });
        if (!isRecord(resolved.object) || typeof resolved.object.objectId !== "string") return null;
        const objectId = resolved.object.objectId;
        try {
          const read = await send<{ result?: unknown }>("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration: SCROLL_POSITIONS_FUNCTION,
            returnByValue: true,
          });
          if (!isRecord(read.result) || typeof read.result.value !== "string") return null;
          all.push(read.result.value);
        } finally {
          void send("Runtime.releaseObject", { objectId }).catch(() => undefined);
        }
      }
      return all.join("|");
    } catch {
      return null;
    }
  }

  protected async actionPoint(
    state: TargetState,
    backendDOMNodeId: number | null,
    requireHit: boolean,
    frameId?: string,
    /** The node's frame, for a caller that passes no frameId (a drag): only
     * the wait after a scroll runs in that frame's isolated world. */
    settleFrameId?: string,
  ): Promise<{ x: number; y: number }> {
    if (backendDOMNodeId === null) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "browser node cannot receive pointer input",
      );
    }
    // Bringing the target into view is not input: a refusal before any input
    // (covered, no box) is definite whether or not the page scrolled, and the
    // observation that comes with it shows where the page now is.
    const scrollBefore = await this.scrollPositions(state, backendDOMNodeId, frameId);
    // Where scroll offsets cannot be read (a frame chain that cannot be
    // walked), whether the target moved tells whether anything scrolled.
    const boxBefore =
      scrollBefore === null
        ? await this.centerPoint(state, backendDOMNodeId).catch(() => null)
        : null;
    const effectsBeforeScroll = state.actionEffectCount;
    if (state.nodeRoute) await this.scrollFrameOwnersIntoView(state, state.nodeRoute);
    try {
      await this.sendActionTarget(state, "DOM.scrollIntoViewIfNeeded", {
        backendNodeId: backendDOMNodeId,
      });
    } catch (error) {
      // -32001: the tab's session is gone, which is not about this element.
      if (!(error instanceof CdpProtocolError) || error.code === -32_001) throw error;
      state.actionEffectCount = effectsBeforeScroll;
      throw scrollRefusal(error.message) ?? error;
    }
    let unscrolled: boolean;
    try {
      const boxAfter =
        boxBefore === null
          ? null
          : await this.centerPoint(state, backendDOMNodeId).catch(() => null);
      unscrolled =
        scrollBefore !== null
          ? (await this.scrollPositions(state, backendDOMNodeId, frameId)) === scrollBefore
          : boxBefore !== null &&
            boxAfter !== null &&
            Math.max(Math.abs(boxAfter.x - boxBefore.x), Math.abs(boxAfter.y - boxBefore.y)) <= 2;
    } finally {
      // The scroll is not input, also when measuring it fails (a page that
      // stops answering, an action out of time): no input was sent yet.
      state.actionEffectCount = effectsBeforeScroll;
    }
    // The page reacts to a scroll on its next frames (a sticky header that
    // shrinks once the page scrolls, and the content it moves), so after one
    // the target is measured only once it has stopped moving.
    if (!unscrolled)
      await this.settleAfterScroll(state, backendDOMNodeId, frameId ?? settleFrameId);
    // The page can still be moving when the target is scrolled to: after an
    // earlier click in the same batch opened a section, the page animates its
    // own scroll to that section (or the section grows) and carries the
    // target back out of the window. Once it stops moving, it is scrolled
    // into view again, as a person follows it.
    if (
      requireHit &&
      !(await this.hitsAtCenter(state, backendDOMNodeId)) &&
      (await this.callOnNode(state, backendDOMNodeId, UNREACHABLE_REASON_FUNCTION, []).catch(
        () => null,
      )) === "outside"
    ) {
      await this.settleAfterScroll(state, backendDOMNodeId, frameId ?? settleFrameId);
      // As above: a scroll that moved nothing is no effect, so a refusal of a
      // target no scroll can reach stays definite.
      const retryBefore = await this.scrollPositions(state, backendDOMNodeId, frameId);
      const effectsBeforeRetry = state.actionEffectCount;
      await this.sendActionTarget(state, "DOM.scrollIntoViewIfNeeded", {
        backendNodeId: backendDOMNodeId,
      }).catch((error: unknown) => {
        if (error instanceof CdpProtocolError && error.code === -32_001) throw error;
      });
      if (
        retryBefore !== null &&
        (await this.scrollPositions(state, backendDOMNodeId, frameId)) === retryBefore
      )
        state.actionEffectCount = effectsBeforeRetry;
      else await this.settleAfterScroll(state, backendDOMNodeId, frameId ?? settleFrameId);
    }
    let point = await this.centerPoint(state, backendDOMNodeId).catch(async (error: unknown) => {
      throw (
        (await this.unmeasuredRefusal(state, backendDOMNodeId, frameId ?? settleFrameId, error)) ??
        error
      );
    });
    // A cover still animating away (a dialog fading out after its close
    // button was pressed in the same batch) is waited out, as a person waits.
    if (
      requireHit &&
      !(await this.hitsAtCenter(state, backendDOMNodeId)) &&
      (await this.callOnNode(
        state,
        backendDOMNodeId,
        ANIMATING_COVER_CLEARS_FUNCTION,
        [{ value: ANIMATING_COVER_WAIT_MS }],
        frameId === undefined || this.engine === "lightpanda" ? {} : { isolatedFrameId: frameId },
      ).catch(() => false)) === true
    )
      point = await this.centerPoint(state, backendDOMNodeId);
    if (requireHit && !(await this.hitsAtCenter(state, backendDOMNodeId))) {
      const visible =
        (await this.revealFromStickyCover(state, backendDOMNodeId, frameId)) ??
        (await this.visiblePartPoint(state, backendDOMNodeId));
      if (
        visible === null &&
        (await this.centerClippedTarget(state, backendDOMNodeId, frameId, settleFrameId))
      ) {
        return await this.centerPoint(state, backendDOMNodeId);
      }
      if (visible && "nested" in visible) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          `browser element is out of view apart from ${visible.nested}, a separate control inside it, so a click would reach only that control; scroll the page or panel back to the element, or use another control`,
          true,
        );
      }
      const revealed =
        visible ?? (await this.revealByHover(state, backendDOMNodeId, frameId, point));
      if (!revealed || "unreactedSince" in revealed) {
        // A target that shows but, even after the hover, turns the pointer
        // off for itself and all it holds (often a control disabled by a
        // class) gets that refusal, not one naming what its click falls
        // through to. It stays definite when the page did not react to the
        // hover's move: then nothing reached anything that acts on input.
        if (
          (await this.callOnNode(
            state,
            backendDOMNodeId,
            TAKES_NO_POINTER_FUNCTION,
            [],
            frameId === undefined || this.engine === "lightpanda"
              ? {}
              : { isolatedFrameId: frameId },
          ).catch(() => false)) === true
        ) {
          if (revealed) state.actionEffectCount = revealed.unreactedSince;
          throw new InteractionDefiniteDriverError(
            "invalid_action",
            POINTER_EVENTS_NONE_REFUSAL,
            true,
          );
        }
        const cover = await this.coveringElement(state, backendDOMNodeId);
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          cover
            ? cover.shown
              ? `browser element is covered by ${cover.description} where it shows`
              : `browser element is covered by ${cover.description} at its center`
            : ((await this.unreachableReason(state, backendDOMNodeId)) ??
                "browser element is covered or not pointer-actionable"),
          true,
        );
      }
      point = revealed;
    }
    return point;
  }

  /**
   * The definite refusal for a target Chromium could not measure: the page
   * removed or replaced it (a list that renders its rows anew as it scrolls,
   * possibly while the driver waited for the scroll to settle), or it is no
   * longer rendered. Null for any other failure, which stays as it is.
   */
  private async unmeasuredRefusal(
    state: TargetState,
    backendDOMNodeId: number,
    frameId: string | undefined,
    error: unknown,
  ): Promise<InteractionDefiniteDriverError | null> {
    // -32001: the tab's session is gone, which is not about this element.
    if (!(error instanceof CdpProtocolError) || error.code === -32_001) return null;
    const known = scrollRefusal(error.message);
    if (known || !/could not compute box model/iu.test(error.message)) return known;
    // Read in an isolated world where there is one, out of reach of page
    // scripts that redefine isConnected.
    const connected = await this.callOnNode(
      state,
      backendDOMNodeId,
      "function () { return this.isConnected; }",
      [],
      frameId === undefined || this.engine === "lightpanda" ? {} : { isolatedFrameId: frameId },
    ).catch(() => false);
    return connected === true ? elementUnrendered() : elementGone();
  }

  /**
   * Waits, briefly and best effort, for the target to stop moving after the
   * driver scrolled it into view: until its box has not changed for
   * SCROLL_QUIET_MS of drawn frames, SCROLL_SETTLE_LIMIT_MS while it keeps
   * moving, or SCROLL_SETTLE_MAX_MS by the driver's own clock. It runs in an
   * isolated world, out of reach of page scripts that replace their timers
   * or frame callbacks; without a frame to hold that world, and in a hidden
   * tab or an engine without frames, there is no wait.
   */
  private async settleAfterScroll(
    state: TargetState,
    backendDOMNodeId: number,
    frameId: string | undefined,
  ): Promise<void> {
    if (this.engine === "lightpanda" || frameId === undefined) return;
    await Promise.race([
      this.callOnNode(
        state,
        backendDOMNodeId,
        STEADY_BOX_FUNCTION,
        [
          { value: SCROLL_QUIET_MS },
          { value: SCROLL_SETTLE_LIMIT_MS },
          { value: SCROLL_SETTLE_MAX_MS },
        ],
        { isolatedFrameId: frameId },
      ).catch(() => undefined),
      delay(SCROLL_SETTLE_MAX_MS + SCROLL_SETTLE_SLACK_MS),
    ]);
  }

  private async centerPoint(
    state: TargetState,
    backendDOMNodeId: number,
  ): Promise<{ x: number; y: number }> {
    // The middle of the border box, where the hit tests look: the content
    // box's middle lies elsewhere in an element padded more on one side.
    const result = await this.sendTarget<{ model?: unknown }>(state, "DOM.getBoxModel", {
      backendNodeId: backendDOMNodeId,
    });
    if (!isRecord(result.model) || !Array.isArray(result.model.border)) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "browser element has no visible action point",
        true,
      );
    }
    const numbers = result.model.border.filter(
      (value): value is number => typeof value === "number" && Number.isFinite(value),
    );
    if (numbers.length < 8) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "browser element has no visible action point",
        true,
      );
    }
    const xs = [numbers[0]!, numbers[2]!, numbers[4]!, numbers[6]!];
    const ys = [numbers[1]!, numbers[3]!, numbers[5]!, numbers[7]!];
    // A box inside a cross-origin frame is in that frame's viewport space.
    const offset = state.nodeRoute
      ? await this.frameOffset(state, state.nodeRoute)
      : { x: 0, y: 0 };
    return {
      x: offset.x + xs.reduce((sum, value) => sum + value, 0) / xs.length,
      y: offset.y + ys.reduce((sum, value) => sum + value, 0) / ys.length,
    };
  }

  private async hitsAtCenter(state: TargetState, backendDOMNodeId: number): Promise<boolean> {
    return (await this.callOnNode(state, backendDOMNodeId, HIT_TEST_FUNCTION, [])) === true;
  }

  /**
   * A target whose center lies outside the window or outside a container's
   * clip (a header the page slides up as its content scrolls, a row cut off
   * at a panel's edge) can still show part of itself, which is where a person
   * clicks. Only used when nothing else is at the center, or when the center
   * is clipped away (the browser's hit stack there leaves the target out, so
   * what is on top, such as the panel beside a tree's side panel, is not over
   * it). A target covered by another element, at its center or at the middle
   * of the part that shows, keeps that refusal. Returns a point on the
   * visible part, nearest its middle, that reaches the target itself, not a
   * separate control nested inside it; `nested` names that control when it
   * is all that shows; null otherwise.
   */
  private async visiblePartPoint(
    state: TargetState,
    backendDOMNodeId: number,
  ): Promise<{ x: number; y: number } | { nested: string } | null> {
    const box = await this.sendTarget<{ model?: unknown }>(state, "DOM.getBoxModel", {
      backendNodeId: backendDOMNodeId,
    }).catch(() => null);
    if (!box || !isRecord(box.model) || !Array.isArray(box.model.border)) return null;
    const quad = box.model.border.filter(
      (value): value is number => typeof value === "number" && Number.isFinite(value),
    );
    if (quad.length < 8) return null;
    // Corners: top-left, top-right, bottom-right, bottom-left. The page
    // samples its axis-aligned bounding box, which is the border box only
    // when the element is not rotated or skewed; otherwise skip this path.
    const [x1, y1, x2, y2, x4, y4] = [quad[0]!, quad[1]!, quad[2]!, quad[3]!, quad[6]!, quad[7]!];
    // It must also keep its orientation: mirrored (scaleX(-1)) or turned
    // (180°) boxes map the page's offsets onto the wrong side. An empty box
    // (a link whose box does not hold its content) has none to lose.
    if (Math.abs(y2 - y1) > 0.5 || Math.abs(x4 - x1) > 0.5 || x2 < x1 || y4 < y1) return null;
    const { bounds, offset } = await this.pageWindowInFrame(state);
    const found = await this.callOnNode(state, backendDOMNodeId, VISIBLE_PART_FUNCTION, [
      { value: bounds },
    ]).catch(() => null);
    if (isRecord(found) && isRecord(found.nested)) {
      return { nested: nestedControlName(found.nested) };
    }
    if (!isRecord(found)) return null;
    const { x: dx, y: dy, width, height } = found;
    if (
      typeof dx !== "number" ||
      typeof dy !== "number" ||
      typeof width !== "number" ||
      typeof height !== "number" ||
      ![dx, dy, width, height].every(Number.isFinite)
    )
      return null;
    // The page measures in its own CSS pixels; the box model in the tab's,
    // which differ by any scale applied to the target. An empty box shows no
    // scale, so none is assumed.
    const scaleX = width > 0 && x2 > x1 ? (x2 - x1) / width : 1;
    const scaleY = height > 0 && y4 > y1 ? (y4 - y1) / height : 1;
    return { x: offset.x + x1 + dx * scaleX, y: offset.y + y1 + dy * scaleY };
  }

  /** A cross-origin frame cannot see how much of its window the page shows:
   * the page's window in the target frame's own coordinates (null bounds in
   * the page's own frames), and that frame's offset in the page. */
  private async pageWindowInFrame(state: TargetState): Promise<{
    bounds: { left: number; top: number; right: number; bottom: number } | null;
    offset: { x: number; y: number };
  }> {
    if (!state.nodeRoute) return { bounds: null, offset: { x: 0, y: 0 } };
    const offset = await this.frameOffset(state, state.nodeRoute);
    const { viewport } = await this.layoutMetrics(state);
    return {
      bounds: {
        left: -offset.x,
        top: -offset.y,
        right: viewport.width - offset.x,
        bottom: viewport.height - offset.y,
      },
      offset,
    };
  }

  /** Why a target nothing else covers still cannot take the pointer, as a
   * refusal that says what to do instead; null when no reason is known. */
  private async unreachableReason(
    state: TargetState,
    backendDOMNodeId: number,
  ): Promise<string | null> {
    const reason = await this.callOnNode(
      state,
      backendDOMNodeId,
      UNREACHABLE_REASON_FUNCTION,
      [],
    ).catch(() => null);
    switch (reason) {
      case "pointer-events":
        return POINTER_EVENTS_NONE_REFUSAL;
      case "outside":
        return "browser element is out of view: nothing is at its center, which lies outside the window; scroll the page or panel back to it, or use another control";
      case "clipped":
        return "browser element is out of view: only its own container is at its center, where it is clipped or hidden; scroll the page or panel back to it, or use another control";
      case "cut-off":
        return "browser element is out of view: it lies past the clipped edge of a panel or container that holds it; scroll that panel to it, or use another control";
      default:
        return null;
    }
  }

  /** A short role-and-label description of what receives pointer input
   * instead of the target, or null when nothing else does. That is checked at
   * the target's center, or (`shown`) at the middle of the part of it that
   * shows when it does not show at its center (cut off at a panel's edge):
   * an element beside that panel is not over the target there. */
  private async coveringElement(
    state: TargetState,
    backendDOMNodeId: number,
  ): Promise<{ description: string; shown: boolean } | null> {
    try {
      const { bounds } = await this.pageWindowInFrame(state);
      const value = await this.callOnNode(state, backendDOMNodeId, COVER_DESCRIPTION_FUNCTION, [
        { value: bounds },
      ]);
      if (typeof value === "string" && value) {
        return { description: coverName(value), shown: false };
      }
      if (isRecord(value) && typeof value.shown === "string" && value.shown) {
        return { description: coverName(value.shown), shown: true };
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Row actions and toolbar buttons are often hidden and pointer-transparent
   * until the pointer is over their row or card (CSS :hover). The hit test
   * then lands on the target's own ancestor. A person moves the pointer onto
   * the spot first, so do the same and test again. The frame applies the
   * hover only once the move reaches it, which for a frame rendered in its
   * own process comes after the move's command has returned, and a row that
   * waits for the pointer to rest applies it later still; so the hit is
   * tested again on the frame's next drawn frames until it lands, for as
   * long as the page is watched for a reaction. The move is real input, so a
   * refusal after it is an unknown outcome. Chromium routes a move into a
   * frame rendered in its own process only once it knows where that frame
   * draws, so a move can land on the page holding the frame instead and
   * leave nothing in the frame under the pointer; a person's pointer keeps
   * moving and reaches it, so the move is sent again (at most
   * HOVER_MOVE_ATTEMPTS in all) while the frame shows no pointer. Returns the
   * action point; null when the target is not hover-revealed; or, when it
   * stays unreachable, null, or `unreactedSince`, the effect count from
   * before the first move, when the page provably did not react to any move
   * (see watchPageReaction).
   */
  private async revealByHover(
    state: TargetState,
    backendDOMNodeId: number,
    frameId: string | undefined,
    point: { x: number; y: number },
  ): Promise<{ x: number; y: number } | { unreactedSince: number } | null> {
    if (frameId === undefined) return null;
    const transparent = await this.callOnNode(
      state,
      backendDOMNodeId,
      POINTER_TRANSPARENT_FUNCTION,
      [],
      { isolatedFrameId: frameId },
    ).catch(() => false);
    if (transparent !== true) return null;
    const watch = await this.watchPageReaction(state);
    const effectsBeforeMove = state.actionEffectCount;
    try {
      const firstMovedAt = performance.now();
      let movedAt = firstMovedAt;
      for (let moves = 1; ; moves += 1) {
        await this.sendActionTarget(state, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: point.x,
          y: point.y,
        });
        const remainingMs = Math.max(0, PAGE_REACTION_WINDOW_MS - (performance.now() - movedAt));
        const hover = await this.callOnNode(
          state,
          backendDOMNodeId,
          HOVER_HIT_TEST_FUNCTION,
          [{ value: remainingMs }],
          { isolatedFrameId: frameId },
        );
        if (hover === "hit") return await this.centerPoint(state, backendDOMNodeId);
        if (hover !== "unpointed" || moves >= HOVER_MOVE_ATTEMPTS) break;
        movedAt = performance.now();
      }
      // A move sent again is watched for a whole window after it, too.
      return watch && (await watch.unchanged(movedAt - firstMovedAt))
        ? { unreactedSince: effectsBeforeMove }
        : null;
    } finally {
      watch?.release();
    }
  }

  /**
   * Watches, from just before a pointer move, the document of every frame in
   * the tab, each in the session that renders it: besides the target's frame,
   * the move reaches the frames holding it, as the pointer passes into them,
   * and whichever frame the pointer leaves. After it, `unchanged` watches
   * each until PAGE_REACTION_WINDOW_MS after the move, or after the last of
   * the moves when `sinceFirstMoveMs` says how long after the first it came
   * (and two drawn frames), and tells whether nothing changed in any (no
   * element, attribute or text, no focus or address change), so the page did
   * not act on the moves; it answers as soon as one changes. Hover styling
   * alone changes none of these. Null where it cannot watch them all.
   */
  private async watchPageReaction(state: TargetState): Promise<{
    unchanged: (sinceFirstMoveMs?: number) => Promise<boolean>;
    release: () => void;
  } | null> {
    if (this.engine === "lightpanda") return null;
    const connection = await this.ensureConnection();
    const watches: Array<{ sessionId: string; objectId: string }> = [];
    const call = (
      watch: (typeof watches)[number],
      functionDeclaration: string,
      args: Array<{ value: unknown }> = [],
    ) =>
      connection.send<{ result?: unknown }>(
        "Runtime.callFunctionOn",
        {
          objectId: watch.objectId,
          functionDeclaration,
          arguments: args,
          returnByValue: true,
          awaitPromise: true,
        },
        { sessionId: watch.sessionId, timeoutMs: 2_000 },
      );
    const release = () => {
      for (const watch of watches.splice(0))
        void call(watch, PAGE_REACTION_STOP_FUNCTION)
          .catch(() => undefined)
          .finally(() =>
            connection
              .send(
                "Runtime.releaseObject",
                { objectId: watch.objectId },
                {
                  sessionId: watch.sessionId,
                },
              )
              .catch(() => undefined),
          );
    };
    try {
      const frames = await this.tabFrames(state);
      const started = await Promise.allSettled(
        frames.map(async (frame) => {
          const world = await connection.send<{ executionContextId?: unknown }>(
            "Page.createIsolatedWorld",
            { frameId: frame.frameId, worldName: "opengeni-dom-read" },
            { sessionId: frame.sessionId, timeoutMs: 2_000 },
          );
          if (!Number.isSafeInteger(world.executionContextId)) return false;
          const evaluated = await connection.send<{ result?: unknown; exceptionDetails?: unknown }>(
            "Runtime.evaluate",
            {
              contextId: world.executionContextId,
              expression: PAGE_REACTION_WATCH_EXPRESSION,
              returnByValue: false,
            },
            { sessionId: frame.sessionId, timeoutMs: 2_000 },
          );
          if (
            evaluated.exceptionDetails ||
            !isRecord(evaluated.result) ||
            typeof evaluated.result.objectId !== "string"
          )
            return false;
          watches.push({ sessionId: frame.sessionId, objectId: evaluated.result.objectId });
          return true;
        }),
      );
      const failure = started.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
      if (started.some((result) => result.status === "fulfilled" && !result.value)) {
        release();
        return null;
      }
      return {
        // Unchanged only when every document stayed unchanged; the first one
        // that changed answers at once.
        unchanged: (sinceFirstMoveMs = 0) =>
          new Promise<boolean>((resolve) => {
            let pending = watches.length;
            if (pending === 0) resolve(false);
            for (const watch of watches)
              void call(watch, PAGE_REACTION_READ_FUNCTION, [
                { value: PAGE_REACTION_WINDOW_MS + Math.max(0, sinceFirstMoveMs) },
              ])
                .catch(() => null)
                .then((read) => {
                  if (!isRecord(read?.result) || read.result.value !== true) resolve(false);
                  else if (--pending === 0) resolve(true);
                });
          }),
        release,
      };
    } catch (error) {
      release();
      if (error instanceof CdpTransportError && !(error instanceof CdpCommandTimeoutError))
        throw error;
      return null;
    }
  }

  /**
   * Sticky table columns and headers, and fixed toolbars, can cover a target
   * that Chromium already considers in view, so scrolling "if needed" does
   * nothing. A person scrolls the container until the target clears the bar;
   * try the same with other scroll alignments. A layer over the whole viewport
   * (a modal or its backdrop) is not scrolled past, so that refusal stays
   * definite. Returns the new action point, or null when still covered.
   */
  private async revealFromStickyCover(
    state: TargetState,
    backendDOMNodeId: number,
    frameId: string | undefined,
  ): Promise<{ x: number; y: number } | null> {
    if (frameId === undefined) return null;
    const sticky = await this.callOnNode(state, backendDOMNodeId, STICKY_COVER_FUNCTION, [], {
      isolatedFrameId: frameId,
    }).catch(() => false);
    if (sticky !== true) return null;
    for (const alignment of ["end", "center", "start"] as const) {
      // Like the scroll into view, not input: a refusal after it is definite.
      await this.callOnNode(state, backendDOMNodeId, SCROLL_INTO_VIEW_FUNCTION, [
        { value: alignment },
      ]);
      // Layout that reacts to the scroll, such as a popover that follows its
      // anchor, catches up on the next frames. Test the hit after it has.
      await this.callOnNode(state, backendDOMNodeId, SETTLE_FRAMES_FUNCTION, [], {
        isolatedFrameId: frameId,
      });
      if (await this.hitsAtCenter(state, backendDOMNodeId)) {
        return await this.centerPoint(state, backendDOMNodeId);
      }
    }
    return null;
  }

  /**
   * Brings a target that shows nowhere into view by centering it in the
   * containers that scroll it. A scroller that an ancestor clips (a carousel
   * wider than the page column that clips its overflow) can hold the target
   * inside its own box but past the ancestor's edge: Chromium's scroll into
   * view then counts the target as in view and leaves it there. Like that
   * scroll, this is not input, and a scroll that moved nothing is no effect,
   * so a refusal after it stays definite. A target something covers is left
   * where it is, refused naming the cover. True when the target then takes
   * the pointer at its center.
   */
  private async centerClippedTarget(
    state: TargetState,
    backendDOMNodeId: number,
    frameId: string | undefined,
    settleFrameId: string | undefined,
  ): Promise<boolean> {
    const reason = await this.callOnNode(
      state,
      backendDOMNodeId,
      UNREACHABLE_REASON_FUNCTION,
      [],
    ).catch(() => null);
    if (reason !== "outside" && reason !== "clipped" && reason !== "cut-off") return false;
    if (await this.coveringElement(state, backendDOMNodeId)) return false;
    const before = await this.scrollPositions(state, backendDOMNodeId, frameId);
    const effectsBefore = state.actionEffectCount;
    const scrolled = await this.callOnNode(state, backendDOMNodeId, SCROLL_INTO_VIEW_FUNCTION, [
      { value: "center" },
    ]).catch(() => false);
    if (
      scrolled !== true ||
      (before !== null && (await this.scrollPositions(state, backendDOMNodeId, frameId)) === before)
    ) {
      state.actionEffectCount = effectsBefore;
      return false;
    }
    await this.settleAfterScroll(state, backendDOMNodeId, frameId ?? settleFrameId);
    return await this.hitsAtCenter(state, backendDOMNodeId);
  }

  protected async viewportPoint(
    state: TargetState,
    x: number,
    y: number,
  ): Promise<{ x: number; y: number }> {
    const viewport = await this.evaluate(
      state,
      "({ width: window.innerWidth, height: window.innerHeight })",
    );
    if (!isRecord(viewport)) throw new Error("browser returned invalid viewport dimensions");
    const width = numberField(viewport, "width");
    const height = numberField(viewport, "height");
    if (width === null || height === null || width <= 0 || height <= 0) {
      throw new Error("browser returned invalid viewport dimensions");
    }
    if (x < 0 || y < 0 || x > width || y > height) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "browser pointer coordinate is outside the current viewport",
        true,
      );
    }
    return { x, y };
  }
}

/** Clicks, drags and other pointer input, guarded so that a press lands on the intended element. @internal */
class BrowserPointer extends BrowserActionPoints {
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

/** Keyboard input and form controls: text, dates, sliders, checkboxes and dropdowns. @internal */
class BrowserForms extends BrowserPointer {
  /**
   * The options of a native dropdown (a single-choice select shown as a
   * button) have no box on the page: the browser draws its list itself, so a
   * pointer cannot reach them. A person who clicks one chooses it, so choose
   * it the same way the select action does. Returns false for any other
   * element, which is clicked as usual.
   */
  protected async chooseDropdownOption(
    state: TargetState,
    node: CdpAccessibilityEntry,
  ): Promise<boolean> {
    // Only an option, or an element a DOM locator found (its role is not
    // known), costs the extra read; every other click goes straight on.
    const synthetic = node.nodeId === "";
    if (
      node.backendDOMNodeId === null ||
      this.engine === "lightpanda" ||
      (!synthetic && !/option/iu.test(node.role))
    )
      return false;
    const option = await this.callOnNode(
      state,
      node.backendDOMNodeId,
      DROPDOWN_OPTION_FUNCTION,
      [],
    );
    if (!isRecord(option) || option.kind === "other") return false;
    if (option.kind === "unavailable") {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "this option of a native dropdown is disabled or hidden and cannot be chosen",
      );
    }
    // As for a person: the option is chosen (the page sees input and change
    // only when that changes the value), and then the open list closes.
    if (option.kind === "choosable") {
      const chosen = await this.changeSelection(
        state,
        node.backendDOMNodeId,
        CHOOSE_DROPDOWN_OPTION_FUNCTION,
        [],
      );
      if (chosen !== true) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "this option of a native dropdown is disabled or hidden and cannot be chosen",
        );
      }
    }
    if (option.open === true) await this.closeDropdownList(state);
    return true;
  }

  /**
   * Runs a page function that changes a select's value and then dispatches
   * input and change, returning true, or returns false before any change.
   * The page's handlers run inside the call, and one of them may open a
   * JavaScript dialog that holds the call open, so the call counts as an
   * effect from the moment it is sent; only a false reply undoes that.
   */
  protected async changeSelection(
    state: TargetState,
    backendDOMNodeId: number | null,
    functionDeclaration: string,
    args: Array<{ value?: unknown }>,
  ): Promise<unknown> {
    const effectsBefore = state.actionEffectCount;
    const result = await this.callOnNode(state, backendDOMNodeId, functionDeclaration, args, {
      potentialEffect: true,
    });
    if (result !== true) state.actionEffectCount = effectsBefore;
    return result;
  }

  /**
   * Closes the list a native dropdown shows while it is open. The browser
   * draws that list itself and gives it the keyboard, so an Escape key press
   * closes it and the list consumes it. Only the press is sent: the release
   * would arrive after the list closed and reach the page, and a person's
   * choice makes no key events at all. Nor is there a blur or focus on the
   * select, which keeps its focus. Best effort: a list that stays open
   * changes nothing about the choice already made.
   */
  private async closeDropdownList(state: TargetState): Promise<void> {
    await this.sendActionTarget(state, "Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
  }

  protected async focusNode(state: TargetState, backendDOMNodeId: number | null): Promise<void> {
    if (backendDOMNodeId === null) {
      throw new InteractionDefiniteDriverError("invalid_action", "browser node cannot be focused");
    }
    if (this.engine === "lightpanda") {
      const focused = await this.callOnNode(
        state,
        backendDOMNodeId,
        "function () { this.focus(); return document.activeElement === this; }",
        [],
      );
      if (focused !== true) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "browser node cannot be focused",
        );
      }
      return;
    }
    const effectsBeforeFocus = state.actionEffectCount;
    try {
      if (state.nodeRoute) {
        state.actionEffectCount += 1;
        await this.focusFrameOwners(state, state.nodeRoute);
      }
      await this.sendActionTarget(state, "DOM.focus", {
        backendNodeId: backendDOMNodeId,
      });
    } catch (error) {
      // Chromium validates the node (an Element that can take focus) before
      // moving focus, so a protocol refusal changed nothing. Report it as a
      // definite refusal instead of letting it surface as an unknown outcome.
      if (error instanceof CdpProtocolError && error.method === "DOM.focus") {
        state.actionEffectCount = effectsBeforeFocus;
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "browser node cannot be focused",
        );
      }
      throw error;
    }
  }

  /**
   * Native date, time, month, week and datetime-local inputs render their
   * editable parts as spin buttons inside a user-agent shadow root, and they
   * ignore text insertion. Select-all plus Backspace would only clear the
   * focused part. Fill such a control, or any of its parts, by setting the
   * host input's value in the input's own format, the way a date picker
   * commits a choice. Returns false for every other element so the ordinary
   * text path still applies.
   */
  protected async fillNativeDateTimeInput(
    state: TargetState,
    backendDOMNodeId: number | null,
    value: string,
  ): Promise<boolean> {
    const inspected = await this.callOnNode(
      state,
      backendDOMNodeId,
      INSPECT_NATIVE_DATE_TIME_FILL_FUNCTION,
      [{ value }],
    );
    if (!isRecord(inspected) || inspected.kind === "other") return false;
    const type = typeof inspected.type === "string" ? inspected.type : "date";
    if (inspected.kind === "not_editable") {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        `browser ${type} input is disabled or read-only`,
      );
    }
    if (inspected.kind === "invalid_value") {
      const part = inspected.part === true ? "this field is one part of a native " : "a native ";
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        `${part}${type} input; fill the whole input with a value in its format (${NATIVE_DATE_TIME_FORMATS[type] ?? "its value format"}), or an empty string to clear it`,
      );
    }
    const retained = await this.callOnNode(
      state,
      backendDOMNodeId,
      SET_NATIVE_DATE_TIME_VALUE_FUNCTION,
      [{ value }],
      { potentialEffect: true },
    );
    if (retained !== true) {
      throw new InteractionOutcomeUnknownDriverError(
        "outcome_unknown",
        `browser set the ${type} input's value but the page did not keep it; check the current page before continuing`,
      );
    }
    return true;
  }

  /**
   * Sets a slider to a number. A native range input takes the value
   * directly, the way dragging its handle commits one. A custom slider
   * (role slider) only moves the way its page lets a person move it, so press
   * the arrow keys toward the value, reading its aria-valuenow after each
   * press. Returns false for every other element.
   */
  protected async fillSlider(
    state: TargetState,
    backendDOMNodeId: number | null,
    value: string,
  ): Promise<boolean> {
    if (backendDOMNodeId === null) return false;
    const target = value.trim() === "" ? Number.NaN : Number(value.trim());
    const read = async (): Promise<SliderState | null> =>
      sliderState(
        await this.callOnNode(state, backendDOMNodeId, SLIDER_STATE_FUNCTION, [
          { value: Number.isFinite(target) ? target : null },
        ]),
      );
    const initial = await read();
    if (initial === null) return false;
    if (initial.disabled) {
      throw new InteractionDefiniteDriverError("invalid_action", "this slider is disabled");
    }
    const range = `${initial.min ?? "its minimum"} to ${initial.max ?? "its maximum"}`;
    if (
      !Number.isFinite(target) ||
      (initial.min !== null && target < initial.min) ||
      (initial.max !== null && target > initial.max)
    ) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        `this slider takes a number from ${range}; it is at ${initial.value ?? "an unknown value"}`,
      );
    }
    if (initial.kind === "range") {
      if (initial.nearest !== null && initial.nearest !== target) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          `this slider moves in steps; the nearest value it takes is ${initial.nearest}`,
        );
      }
      const result = await this.callOnNode(
        state,
        backendDOMNodeId,
        SET_RANGE_VALUE_FUNCTION,
        [{ value: target }],
        { potentialEffect: true },
      );
      if (!isRecord(result) || result.kind !== "set") {
        if (isRecord(result) && result.kind === "disabled") {
          throw new InteractionDefiniteDriverError("invalid_action", "this slider is disabled");
        }
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          "browser set the slider's value but the page did not keep it; check the current page before continuing",
        );
      }
      return true;
    }
    if (initial.value === null) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "this slider does not report its value; drag its handle or press its keys and check the page",
      );
    }
    if (sameSliderValue(initial.value, target)) return true;
    await this.focusNode(state, backendDOMNodeId);
    let current = initial.value;
    let presses = 0;
    const press = async (key: string): Promise<number | null> => {
      presses += 1;
      await this.pressKey(state, this.parseActionKey(key));
      let next = (await read())?.value ?? null;
      if (next !== null && sameSliderValue(next, current)) {
        await this.evaluateAction(state, AFTER_KEY_EFFECTS_EXPRESSION);
        next = (await read())?.value ?? null;
      }
      return next !== null && sameSliderValue(next, current) ? null : next;
    };
    // Which arrow raises the value depends on the slider: a vertical one may
    // listen only for up and down, and a right-to-left one lowers with the
    // right arrow. Learn it from the first press that moves the slider.
    const [primary, secondary] = initial.vertical
      ? [SLIDER_VERTICAL_KEYS, SLIDER_HORIZONTAL_KEYS]
      : [SLIDER_HORIZONTAL_KEYS, SLIDER_VERTICAL_KEYS];
    let keys: { raise: string; lower: string } | null = null;
    while (!sameSliderValue(current, target)) {
      if (presses >= SLIDER_MAX_KEY_PRESSES) {
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          `the slider moved from ${initial.value} to ${current} in ${presses} arrow key presses without reaching ${target}; drag its handle the rest of the way`,
        );
      }
      const up = current < target;
      let next: number | null = null;
      if (keys === null) {
        const candidates = up
          ? [primary.raise, secondary.raise, primary.lower]
          : [primary.lower, secondary.lower, primary.raise];
        for (const key of candidates) {
          next = await press(key);
          if (next === null) continue;
          const opposite = SLIDER_OPPOSITE_KEY[key] ?? key;
          keys = next > current ? { raise: key, lower: opposite } : { raise: opposite, lower: key };
          break;
        }
        if (next === null) {
          throw new InteractionOutcomeUnknownDriverError(
            "outcome_unknown",
            `this slider did not move when its arrow keys were pressed (it is at ${current}); drag its handle or click its track instead`,
          );
        }
        // A first press the wrong way only taught which key is which.
        if (up ? next < current : next > current) {
          current = next;
          continue;
        }
      } else {
        next = await press(up ? keys.raise : keys.lower);
        if (next === null) {
          throw new InteractionOutcomeUnknownDriverError(
            "outcome_unknown",
            `this slider did not move when its arrow key was pressed (it is at ${current}); drag its handle or click its track instead`,
          );
        }
        if (up ? next < current : next > current) {
          throw new InteractionOutcomeUnknownDriverError(
            "outcome_unknown",
            `this slider moved away from ${target} when its arrow keys were pressed; it is now at ${next}`,
          );
        }
      }
      if (!sameSliderValue(next, target) && (up ? next > target : next < target)) {
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          `this slider moves in steps of ${Number(Math.abs(next - current).toPrecision(12))} and cannot be set to ${target}; it is now at ${next}`,
        );
      }
      current = next;
    }
    return true;
  }

  /**
   * Fill replaces the text of an editable field. Refuse any other element
   * before focusing or typing, with the action that does work on it: typing
   * into a select or a custom combobox would at best do nothing and at worst
   * pick an option through type-ahead, leaving an unknown outcome.
   */
  protected async assertFillableTarget(
    state: TargetState,
    backendDOMNodeId: number | null,
  ): Promise<void> {
    if (backendDOMNodeId === null) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "browser fill needs a text input, textarea or editable element",
      );
    }
    const inspected = await this.callOnNode(state, backendDOMNodeId, FILL_TARGET_FUNCTION, []);
    if (!isRecord(inspected) || inspected.kind === "editable") return;
    const role = typeof inspected.role === "string" && inspected.role ? inspected.role : "element";
    const type = typeof inspected.type === "string" ? inspected.type : "";
    const message =
      inspected.kind === "read_only"
        ? "browser fill target is disabled or read-only"
        : inspected.kind === "select"
          ? "this is a native select, not a text field; use the select action with the option's value or label"
          : inspected.kind === "input"
            ? `this is a ${type} input, not a text field; use ${
                type === "checkbox" || type === "radio"
                  ? "check"
                  : type === "file"
                    ? "upload"
                    : "click"
              } instead`
            : inspected.kind === "popup"
              ? `this ${role} is not a text field; use the select action with the option's label`
              : `browser fill needs a text input, textarea or editable element, and this ${role} is not one`;
    throw new InteractionDefiniteDriverError("invalid_action", message);
  }

  /**
   * Chooses options of a custom combobox, listbox or listbox button by their
   * visible label, as a person would: open the popup when the option is not
   * showing, then click the option. A popup already in the document that has
   * no such option is refused before any input.
   */
  protected async selectPopupOptions(
    state: TargetState,
    node: CdpAccessibilityEntry,
    inspected: Readonly<Record<string, unknown>>,
    values: readonly string[],
  ): Promise<void> {
    const role = typeof inspected.role === "string" ? inspected.role : "combobox";
    if (inspected.disabled === true) {
      throw new InteractionDefiniteDriverError("invalid_action", `this ${role} is disabled`);
    }
    if (values.length > 1 && inspected.multiple !== true) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        `this ${role} takes one option; pass a single value`,
      );
    }
    const listed = stringList(inspected.options);
    if (listed.length > 0) {
      const missing = values.find(
        (value) => !listed.some((label) => sameOptionLabel(label, value)),
      );
      if (missing !== undefined) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          `this ${role} has no option labeled ${JSON.stringify(missing)}; its options are ${optionList(listed)}`,
        );
      }
    }
    const frameId = node.frameId ?? state.frame.id;
    for (const value of values) {
      let option = await this.popupOptionNode(state, node.backendDOMNodeId, value);
      if (
        option === null &&
        role !== "listbox" &&
        (await this.callOnNode(state, node.backendDOMNodeId, POPUP_EXPANDED_FUNCTION, [])) !== true
      ) {
        await this.clickNode(state, node.backendDOMNodeId, "left", 1, frameId);
        const deadline = Date.now() + POPUP_OPTION_WAIT_MS;
        while (option === null && Date.now() < deadline) {
          await delay(50);
          option = await this.popupOptionNode(state, node.backendDOMNodeId, value);
        }
      }
      if (option === null) {
        const showing = stringList(
          await this.callOnNode(state, node.backendDOMNodeId, POPUP_OPTION_FUNCTION, [
            { value: null },
          ]),
        );
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          showing.length > 0
            ? `no option labeled ${JSON.stringify(value)} is showing; the showing options are ${optionList(showing)}`
            : `no option labeled ${JSON.stringify(value)} appeared after opening this ${role}; if it filters as you type, type part of the label first, then select`,
        );
      }
      await this.clickNode(state, option, "left", 1, frameId);
    }
  }

  /** The showing option of a popup control whose label matches, or null. */
  private async popupOptionNode(
    state: TargetState,
    backendDOMNodeId: number | null,
    label: string,
  ): Promise<number | null> {
    return await this.relatedNode(state, backendDOMNodeId, POPUP_OPTION_FUNCTION, [
      { value: label },
    ]);
  }

  /** A control's checked state as the accessibility tree gives it, for one
   * whose role and state the page sets where its markup does not show them
   * (a custom element's own role and state); null when the tree has no
   * checkbox, switch or radio button for the node. A checkbox or switch can
   * be "mixed". `connected` is false for a node the page removed. */
  protected async accessibleCheckedState(
    state: TargetState,
    backendDOMNodeId: number | null,
  ): Promise<{
    checked?: boolean | "mixed";
    radio?: boolean;
    kind?: string;
    disabled?: boolean;
    connected: boolean;
  } | null> {
    if (backendDOMNodeId === null) return null;
    const connected = await this.callOnNode(
      state,
      backendDOMNodeId,
      "function() { return this.isConnected; }",
      [],
    ).catch(() => null);
    if (connected === false) return { connected: false };
    if (connected !== true) return null;
    const response = await this.sendTarget<{ nodes?: unknown }>(
      state,
      "Accessibility.getPartialAXTree",
      { backendNodeId: backendDOMNodeId, fetchRelatives: false },
    ).catch(() => null);
    const node = Array.isArray(response?.nodes)
      ? response.nodes.find(
          (candidate: unknown) =>
            isRecord(candidate) &&
            candidate.backendDOMNodeId === backendDOMNodeId &&
            candidate.ignored !== true,
        )
      : undefined;
    if (!isRecord(node) || !isRecord(node.role)) return null;
    const role = String(node.role.value);
    if (!["checkbox", "switch", "radio", "menuitemcheckbox", "menuitemradio"].includes(role)) {
      return null;
    }
    const property = (name: string): unknown => {
      const found = Array.isArray(node.properties)
        ? node.properties.find(
            (candidate: unknown) => isRecord(candidate) && candidate.name === name,
          )
        : undefined;
      return isRecord(found) && isRecord(found.value) ? found.value.value : undefined;
    };
    const value = property("checked");
    const radio = role === "radio" || role === "menuitemradio";
    return {
      checked:
        value === true || value === "true" ? true : value === "mixed" && !radio ? "mixed" : false,
      radio,
      kind: radio ? "radio button" : role === "switch" ? "switch" : "checkbox",
      disabled: property("disabled") === true,
      connected: true,
    };
  }

  /** Select a focused field's text for a fill. A value replaces the selection
   * in one edit, as typing over selected text does; deleting it first would
   * leave the field empty for a moment, and a field that refills itself when
   * empty (a quantity that falls back to 1) would keep that text in front of
   * the value. Only an empty fill deletes the selection. */
  protected async selectFieldText(
    state: TargetState,
    backendDOMNodeId: number | null,
    deleteSelection: boolean,
  ): Promise<void> {
    if (this.engine === "lightpanda") {
      // Pinned Lightpanda ignores rawKeyDown and has no select-all/backspace
      // editing defaults. Clear through the native setter, then let insertText
      // emit the native input event (also for an empty replacement). Bypassing
      // framework-owned setters preserves controlled-input change tracking.
      const cleared = await this.callOnNode(
        state,
        backendDOMNodeId,
        LIGHTPANDA_CLEAR_EDITABLE_FUNCTION,
        [],
      );
      if (cleared !== true) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "Lightpanda fill requires an editable text input or textarea",
        );
      }
      return;
    }
    const meta = /Macintosh|Mac OS/u.test(this.userAgent);
    const modifiers = meta ? 4 : 2;
    await this.sendActionTarget(state, "Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "a",
      code: "KeyA",
      modifiers,
      windowsVirtualKeyCode: 65,
      // macOS Chromium does not derive native editing commands from CDP's
      // synthetic Command+A event. Without this, Backspace deletes one character.
      ...(meta ? { commands: ["selectAll"] } : {}),
    });
    await this.sendActionTarget(state, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "a",
      code: "KeyA",
      modifiers,
      windowsVirtualKeyCode: 65,
    });
    if (!deleteSelection) return;
    await this.sendActionTarget(state, "Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
    });
    await this.sendActionTarget(state, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
    });
  }

  protected parseActionKey(input: string): ParsedKey {
    return parseKey(input, /Macintosh|Mac OS/u.test(this.userAgent));
  }

  protected async pressKey(
    state: TargetState,
    key: ParsedKey,
    pace: KeyEventPacer = (send) => send(),
  ): Promise<void> {
    // Each modifier goes down as its own key first and comes up last, as a
    // person presses it: pages that track physical keys (remote-desktop
    // viewers sending scancodes) only see a modifier that was pressed. pace
    // spaces each event from the previous one; a release after a failure is
    // not delayed.
    const modifiers = MODIFIER_KEYS.filter((modifier) => (key.modifiers & modifier.bit) !== 0);
    const pressed: (typeof MODIFIER_KEYS)[number][] = [];
    let held = 0;
    const keyUp = { type: "keyUp", key: key.key, code: key.code, modifiers: key.modifiers };
    const releaseModifier = (modifier: (typeof MODIFIER_KEYS)[number]) => {
      held &= ~modifier.bit;
      return this.sendActionTarget(state, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: modifier.key,
        code: modifier.code,
        modifiers: held,
        windowsVirtualKeyCode: modifier.keyCode,
        location: 1,
      });
    };
    let keyDown = false;
    try {
      for (const modifier of modifiers) {
        // Counted as down before it is sent: a send that fails may still
        // have reached the page.
        pressed.push(modifier);
        held |= modifier.bit;
        await pace(() =>
          this.sendActionTarget(state, "Input.dispatchKeyEvent", {
            type: "keyDown",
            key: modifier.key,
            code: modifier.code,
            modifiers: held,
            windowsVirtualKeyCode: modifier.keyCode,
            location: 1,
          }),
        );
      }
      keyDown = true;
      await pace(() =>
        this.sendActionTarget(state, "Input.dispatchKeyEvent", {
          type: "keyDown",
          key: key.key,
          code: key.code,
          modifiers: key.modifiers,
          windowsVirtualKeyCode: key.keyCode,
          ...(key.text ? { text: key.text, unmodifiedText: key.text } : {}),
          ...(/Macintosh|Mac OS/u.test(this.userAgent) && key.modifiers === 4 && key.code === "KeyA"
            ? { commands: ["selectAll"] }
            : {}),
        }),
      );
      await pace(() =>
        this.sendActionTarget(state, "Input.dispatchKeyEvent", {
          ...keyUp,
          windowsVirtualKeyCode: key.keyCode,
        }),
      );
      keyDown = false;
      while (pressed.length) {
        const modifier = pressed.pop()!;
        await pace(() => releaseModifier(modifier));
      }
    } catch (error) {
      // Release whatever may be down, so no key stays held on the page (a
      // remote desktop would keep Ctrl or Shift pressed), then report the
      // original failure.
      if (keyDown) {
        await this.sendActionTarget(state, "Input.dispatchKeyEvent", {
          ...keyUp,
          windowsVirtualKeyCode: key.keyCode,
        }).catch(() => undefined);
      }
      while (pressed.length) await releaseModifier(pressed.pop()!).catch(() => undefined);
      throw error;
    }
  }
}

/** File uploads, the clipboard, permissions and external sign-in. @internal */
class BrowserTransfers extends BrowserForms {
  readClipboard(): BrowserClipboardValue {
    return this.clipboardValue();
  }

  private clipboardValue(): BrowserClipboardValue {
    return BrowserClipboard.parse({
      browserSessionId: this.browserSessionId,
      controllerGeneration: this.controllerGeneration,
      revision: this.clipboardRevision,
      text: this.clipboardText,
      source: this.clipboardSource,
      sourceTargetId: this.clipboardSourceTargetId
        ? this.tabIdOf(this.clipboardSourceTargetId)
        : null,
      updatedAt: this.clipboardUpdatedAt,
    });
  }

  /** Controller-private provider authentication. Provider credentials and
   * hosted-login URLs never enter an ordinary browser action. */
  async externalAuth(
    commandInput: BrowserExternalAuthCommandValue,
  ): Promise<BrowserExternalAuthResultValue> {
    const command = BrowserExternalAuthCommand.parse(commandInput);
    if (
      command.browserSessionId !== this.browserSessionId ||
      command.controllerGeneration !== this.controllerGeneration
    ) {
      throw new InteractionDefiniteDriverError(
        "controller_stale",
        "external authentication targets another browser controller",
      );
    }
    if (!this.runner.externalAuth) {
      throw new InteractionDefiniteDriverError(
        "unsupported",
        "this browser placement does not support provider-managed authentication",
      );
    }
    const digest = createHash("sha256")
      .update(
        JSON.stringify({
          browserSessionId: command.browserSessionId,
          controllerGeneration: command.controllerGeneration,
          authRunId: command.authRunId,
          adapterId: command.adapterId,
          connectionId: command.connectionId,
          action: command.action,
        }),
      )
      .digest("hex");
    const replay = this.externalAuthResults.get(command.operationId);
    if (replay) {
      if (replay.digest !== digest) {
        throw new InteractionDefiniteDriverError(
          "operation_conflict",
          "external-auth operation id was reused with another request",
        );
      }
      return replay.result;
    }
    const dispatched = await this.runner.externalAuth(command);
    const result = BrowserExternalAuthResult.parse(dispatched.result);
    if (dispatched.browserReconfigured) {
      await this.reconnectAfterProviderReconfiguration();
    }
    this.externalAuthResults.set(command.operationId, { digest, result });
    while (this.externalAuthResults.size > 512) {
      this.externalAuthResults.delete(this.externalAuthResults.keys().next().value as string);
    }
    return result;
  }

  /** The total size of the files this request's uploads select, read from
   * their staged copies, so the action's own deadline follows its bytes the
   * same way the API's does. Unknown (no uploads resolved, a missing staging)
   * leaves the deadline for files of any size; the upload itself then reports
   * what is missing. */
  protected async stagedUploadBytes(
    operationId: string,
    actions: readonly BrowserAction[],
  ): Promise<number | undefined> {
    const fileIds = [
      ...new Set(
        actions.flatMap((action) => (action.type === "upload" ? action.workspaceFileIds : [])),
      ),
    ];
    if (fileIds.length === 0 || !this.resolveWorkspaceFiles) return undefined;
    try {
      const paths = await this.resolveWorkspaceFiles(operationId, fileIds);
      if (paths.length !== fileIds.length) return undefined;
      const sizes = await Promise.all(paths.map(async (path) => (await stat(path)).size));
      return sizes.reduce((sum, size) => sum + size, 0);
    } catch {
      return undefined;
    }
  }

  protected async uploadFiles(
    state: TargetState,
    locator: BrowserLocator,
    paths: readonly string[],
  ): Promise<void> {
    const node = await this.resolveActionLocator(state, locator);
    const frameId = node.frameId ?? state.frame.id;
    if (this.engine === "lightpanda") {
      // Lightpanda supports direct file inputs, not Chromium's native chooser.
      await this.setUploadFiles(state, node.backendDOMNodeId, frameId, paths);
      return;
    }
    const isFileInput = await this.callOnNode(
      state,
      node.backendDOMNodeId,
      "function () { return this instanceof HTMLInputElement && this.type === 'file'; }",
      [],
      { isolatedFrameId: frameId },
    );
    if (isFileInput === true) {
      await this.setUploadFiles(state, node.backendDOMNodeId, frameId, paths);
      return;
    }

    // A cross-origin frame renders in its own process: its frame tree, file
    // chooser interception and chooser events belong to that frame's session.
    const frameSessionId = this.oopifForFrame(state, frameId)?.sessionId ?? state.sessionId;
    const sourceFrame = flattenFrameTree(await this.frameTree(frameSessionId)).find(
      (frame) => frame.id === frameId,
    );
    if (!sourceFrame) {
      throw new InteractionDefiniteDriverError(
        "document_stale",
        "upload control frame is unavailable",
      );
    }
    const connection = await this.ensureConnection();
    // Intercept only for this upload. The normal browser/native picker remains
    // untouched outside the target's serialized action.
    try {
      await connection.send(
        "Page.setInterceptFileChooserDialog",
        { enabled: true },
        {
          sessionId: frameSessionId,
        },
      );
    } catch (error) {
      if (error instanceof CdpProtocolError) {
        throw new InteractionDefiniteDriverError(
          "unsupported",
          "this browser cannot intercept file choosers; target a file input directly",
        );
      }
      throw error;
    }
    const abort = new AbortController();
    const chooser = connection
      .waitForEvent("Page.fileChooserOpened", {
        sessionId: frameSessionId,
        timeoutMs: DEFAULT_ACTION_TIMEOUT_MS,
        signal: abort.signal,
        predicate: (params) => params.frameId === frameId,
      })
      .then(
        (event) => event,
        () => null,
      );
    // The click's input can be acknowledged before a dialog it opened is
    // reported; a dialog instead of a chooser still means nothing was chosen.
    let dialogOpened = false;
    const dialog = new Promise<"dialog">((resolve) => {
      const stops = [...new Set([state.sessionId, frameSessionId])].map((sessionId) =>
        connection.on(
          "Page.javascriptDialogOpening",
          () => {
            dialogOpened = true;
            resolve("dialog");
          },
          sessionId,
        ),
      );
      abort.signal.addEventListener("abort", () => {
        for (const stop of stops) stop();
      });
    });
    let clicked = false;
    try {
      await this.clickNode(state, node.backendDOMNodeId, "left", 1, frameId);
      clicked = true;
      const event = await Promise.race([chooser, dialog]);
      if (event === "dialog") throw new DialogOpenedSignal("upload control opened a dialog");
      if (!event) {
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          "upload control was clicked but no file chooser was confirmed; inspect the page before continuing",
        );
      }
      const currentFrame = flattenFrameTree(await this.frameTree(frameSessionId)).find(
        (frame) => frame.id === frameId,
      );
      if (currentFrame?.loaderId !== sourceFrame.loaderId) {
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          "upload control changed documents; no files were selected",
        );
      }
      const backendNodeId = event.params.backendNodeId;
      if (typeof backendNodeId !== "number" || !Number.isSafeInteger(backendNodeId)) {
        throw new InteractionDefiniteDriverError(
          "unsupported",
          "this file chooser is not backed by a file input",
        );
      }
      await this.setUploadFiles(state, backendNodeId, frameId, paths);
    } catch (error) {
      if (error instanceof DialogOpenedSignal) {
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          "upload control opened a JavaScript dialog; no file selection was confirmed",
        );
      }
      if (clicked && error instanceof InteractionDefiniteDriverError) {
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          `upload control was clicked, but file selection failed (${error.code}): ${error.message}`,
        );
      }
      throw error;
    } finally {
      abort.abort();
      const restored = connection.send(
        "Page.setInterceptFileChooserDialog",
        { enabled: false },
        {
          sessionId: frameSessionId,
        },
      );
      // An open dialog holds the page's commands until it is answered; the
      // restore stays queued behind it instead of hiding the dialog outcome.
      if (dialogOpened || state.dialog) void restored.catch(() => undefined);
      else await restored;
    }
  }

  private async setUploadFiles(
    state: TargetState,
    backendNodeId: number | null,
    frameId: string,
    paths: readonly string[],
  ): Promise<void> {
    if (this.engine !== "lightpanda") {
      const input = await this.callOnNode(
        state,
        backendNodeId,
        `function () {
        return {
          file: this instanceof HTMLInputElement && this.type === 'file',
          disabled: this.matches(':disabled'), multiple: this.multiple,
          directory: this.webkitdirectory
        };
      }`,
        [],
        { isolatedFrameId: frameId },
      );
      if (!isRecord(input) || input.file !== true || input.disabled === true) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "upload requires an enabled file input",
        );
      }
      if (input.directory === true || (paths.length > 1 && input.multiple !== true)) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          input.directory === true
            ? "directory selection is not supported; choose a file upload control"
            : "this file input accepts only one file",
        );
      }
    }
    const effectsBeforeSelection = state.actionEffectCount;
    try {
      await this.sendActionTarget(state, "DOM.setFileInputFiles", {
        files: [...paths],
        backendNodeId,
      });
    } catch (error) {
      if (
        this.engine === "chrome" &&
        error instanceof CdpProtocolError &&
        error.message === "Not allowed"
      ) {
        // Chrome lets an extension's debugger pick local files only when the
        // person allowed it file URL access. Without that, put the same files
        // on the input from the page, as a drag-and-drop would. The refusal
        // selected nothing, so it is not a page effect.
        state.actionEffectCount = effectsBeforeSelection;
        await this.transferUploadFiles(state, backendNodeId, frameId, paths);
        return;
      }
      if (
        error instanceof CdpProtocolError &&
        error.message === "Node is not a file input element"
      ) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "upload target is no longer a file input",
        );
      }
      throw error;
    }
  }

  /** Set a file input's files from inside the page, in bounded chunks that fit
   * the attached browser's one-megabyte command limit. The input receives the
   * same input and change events as when Chrome selects the files itself. */
  private async transferUploadFiles(
    state: TargetState,
    backendNodeId: number | null,
    frameId: string,
    paths: readonly string[],
  ): Promise<void> {
    if (backendNodeId === null) {
      throw new InteractionDefiniteDriverError("invalid_action", "upload requires a file input");
    }
    const files = await Promise.all(paths.map(async (path) => ({ path, info: await stat(path) })));
    const world = await this.sendTarget<{ executionContextId?: unknown }>(
      state,
      "Page.createIsolatedWorld",
      { frameId, worldName: "opengeni-upload" },
    );
    if (!Number.isSafeInteger(world.executionContextId)) {
      throw new Error("CDP did not create an isolated upload world");
    }
    const resolved = await this.sendTarget<{ object?: unknown }>(state, "DOM.resolveNode", {
      backendNodeId,
      executionContextId: world.executionContextId,
    });
    if (!isRecord(resolved.object) || typeof resolved.object.objectId !== "string") {
      throw new InteractionDefiniteDriverError(
        "locator_not_found",
        "upload file input is no longer present",
      );
    }
    const inputId = resolved.object.objectId;
    let partsId: string | null = null;
    try {
      const buffer = await this.sendTarget<{ result?: unknown }>(state, "Runtime.callFunctionOn", {
        objectId: inputId,
        functionDeclaration: TRANSFER_UPLOAD_BUFFER_FUNCTION,
        returnByValue: false,
      });
      if (!isRecord(buffer.result) || typeof buffer.result.objectId !== "string") {
        throw new Error("CDP did not create an upload buffer");
      }
      partsId = buffer.result.objectId;
      for (const [index, file] of files.entries()) {
        await this.streamUploadFile(state, partsId, index, file.path, file.info);
      }
      const effectsBeforeSelection = state.actionEffectCount;
      const result = await this.sendActionTarget<{ result?: unknown; exceptionDetails?: unknown }>(
        state,
        "Runtime.callFunctionOn",
        {
          objectId: inputId,
          functionDeclaration: TRANSFER_UPLOAD_FILES_FUNCTION,
          arguments: [
            { objectId: partsId },
            {
              value: files.map((file) => ({
                name: basename(file.path),
                type: uploadMediaType(file.path),
                size: file.info.size,
                lastModified: Math.trunc(file.info.mtimeMs),
              })),
            },
          ],
          returnByValue: true,
          awaitPromise: true,
        },
        { potentialEffect: true },
      );
      if (result.exceptionDetails) {
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          "the page failed while receiving the upload; inspect the file input before continuing",
        );
      }
      const selected = isRecord(result.result) ? result.result.value : undefined;
      if (selected === "incomplete" || selected === "unreadable" || selected === "not_file_input") {
        // The page returned before it touched the input: nothing was selected
        // and no event fired, so this is not a page effect.
        state.actionEffectCount = effectsBeforeSelection;
      }
      if (selected === "incomplete") {
        throw new InteractionDefiniteDriverError(
          "resource_unavailable",
          "the browser did not receive every byte of the upload; nothing was selected, so try the upload again",
        );
      }
      if (selected === "unreadable") {
        throw new InteractionDefiniteDriverError(
          "resource_unavailable",
          "Chrome could not keep the upload for the page, so nothing was selected. Without file access the extension passes the file's bytes to the page, and Chrome holds such page data in at most 2 GiB of memory plus a tenth of the browser profile's disk (half on ChromeOS). Ask the person to turn on \"Allow access to file URLs\" for the Opengeni Browser extension in chrome://extensions, which lets Chrome upload files directly at any size, or upload smaller files",
        );
      }
      if (selected === "not_file_input") {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "upload target is no longer an enabled file input",
        );
      }
    } finally {
      for (const objectId of [partsId, inputId]) {
        if (objectId) {
          await this.sendTarget(state, "Runtime.releaseObject", { objectId }).catch(
            () => undefined,
          );
        }
      }
    }
  }

  /** Send one file to the page's upload buffer in chunks that fit Chrome's
   * native messaging limit, several in flight at once, reading the file as it
   * goes so neither side holds the whole file in memory. */
  private async streamUploadFile(
    state: TargetState,
    bufferId: string,
    index: number,
    path: string,
    info: { size: number; mtimeMs: number },
  ): Promise<void> {
    const changed = () =>
      new InteractionDefiniteDriverError(
        "resource_unavailable",
        "an upload file changed while it was being read",
      );
    const size = info.size;
    const handle = await openFile(path, "r");
    const inFlight: Promise<void>[] = [];
    let failure: unknown = null;
    try {
      for (let offset = 0, seq = 0; offset < size; offset += ATTACHED_TRANSFER_CHUNK_BYTES) {
        const length = Math.min(ATTACHED_TRANSFER_CHUNK_BYTES, size - offset);
        const chunk = Buffer.allocUnsafe(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await handle.read(chunk, filled, length - filled, offset + filled);
          if (bytesRead === 0) throw changed();
          filled += bytesRead;
        }
        const sent = this.sendTarget<{ exceptionDetails?: unknown }>(
          state,
          "Runtime.callFunctionOn",
          {
            objectId: bufferId,
            functionDeclaration: TRANSFER_UPLOAD_CHUNK_FUNCTION,
            arguments: [{ value: index }, { value: seq }, { value: chunk.toString("base64") }],
            returnByValue: true,
          },
        ).then((appended) => {
          if (appended.exceptionDetails) throw new Error("browser upload buffer failed");
        });
        sent.catch((error: unknown) => {
          failure ??= error;
        });
        inFlight.push(sent);
        seq += 1;
        if (inFlight.length >= ATTACHED_TRANSFER_CHUNKS_IN_FLIGHT) await inFlight.shift();
        if (failure !== null) break;
      }
      await Promise.allSettled(inFlight);
      if (failure !== null) throw failure;
      const after = await handle.stat();
      if (after.size !== size || after.mtimeMs !== info.mtimeMs) throw changed();
    } finally {
      await Promise.allSettled(inFlight);
      await handle.close();
    }
  }

  protected async dispatchClipboardAction(
    state: TargetState,
    action: Extract<BrowserAction, { type: "clipboard" }>,
  ): Promise<void> {
    if (action.operation === "clear") {
      this.setClipboard("", "clear", state.targetId);
      return;
    }
    if (action.operation === "write") {
      if (action.text === undefined) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "browser clipboard write requires text",
        );
      }
      this.setClipboard(action.text, "write", state.targetId);
      return;
    }
    if (action.operation === "copy") {
      // Copying an element without saying what copies what it shows, or its
      // selected part; without an element, the page's selection.
      const text = await this.copyBrowserText(
        state,
        action.locator,
        action.content ?? (action.locator ? "whole" : "selection"),
      );
      this.setClipboard(text, "copy", state.targetId);
      return;
    }
    const text = action.text ?? this.clipboardText;
    // This clipboard holds only what clipboard actions put there. A page's
    // own Copy button writes to the browser's clipboard instead, which this
    // one never reads, so pasting it here would type nothing and look done.
    if (action.text === undefined && text === "") {
      throw new InteractionDefiniteDriverError("invalid_action", EMPTY_CLIPBOARD_PASTE);
    }
    if (action.text !== undefined) this.setClipboard(text, "paste", state.targetId);
    if (action.locator) {
      const node = await this.resolveActionLocator(state, action.locator);
      await this.focusNode(state, node.backendDOMNodeId);
    }
    if (text) {
      await this.sendActionTarget(state, "Input.insertText", { text });
    }
  }

  protected async dispatchPermissionAction(
    state: TargetState,
    action: BrowserPermissionAction,
  ): Promise<void> {
    if (!this.permissionControl) {
      throw new InteractionDefiniteDriverError(
        "unsupported",
        "this browser placement cannot set web permissions programmatically",
      );
    }
    const origin = webOrigin(state.frame.url);
    const inOpenedTab = this.permissionControl === "opened_tabs";
    if (
      inOpenedTab &&
      (!this.createdTargetIds.has(state.targetId) ||
        this.ownedTabs?.inUseElsewhere?.(state.targetId) === true)
    ) {
      throw new InteractionDefiniteDriverError("permission_denied", PERMISSION_OPENED_TABS_ONLY);
    }
    let sent = false;
    try {
      const connection = await this.ensureConnection();
      // Setting the permission is the action's effect: once sent, a later
      // failure (a lost connection, an unresponsive tab) leaves its outcome
      // unknown rather than definitely not run. Only a definite refusal (the
      // browser's own, or one its connection reports) proves it did not
      // apply.
      state.actionEffectCount += 1;
      sent = true;
      await connection.send(
        "Browser.setPermission",
        {
          ...this.contextScope(),
          permission: { ...CDP_PERMISSION_DESCRIPTORS[action.permission] },
          setting: action.setting,
          origin,
        },
        inOpenedTab ? { sessionId: state.sessionId } : undefined,
      );
    } catch (error) {
      if (
        sent &&
        (error instanceof CdpProtocolError || error instanceof InteractionDefiniteDriverError)
      )
        state.actionEffectCount -= 1;
      if (error instanceof CdpProtocolError) {
        throw new InteractionDefiniteDriverError(
          error.code === -32_601 ? "unsupported" : "invalid_action",
          error.code === -32_601
            ? "this browser engine does not support programmatic permission control"
            : "the browser rejected this permission setting",
        );
      }
      throw error;
    }
  }

  private async copyBrowserText(
    state: TargetState,
    locator: BrowserLocator | undefined,
    content: "selection" | "value" | "text" | "whole",
  ): Promise<string> {
    let value: unknown;
    if (locator) {
      const node = await this.resolveActionLocator(state, locator, { input: false });
      value = await this.callOnNode(state, node.backendDOMNodeId, COPY_BROWSER_TEXT_FUNCTION, [
        { value: content },
      ]);
    } else {
      value = await this.evaluateAction(
        state,
        `(${COPY_ACTIVE_BROWSER_TEXT_FUNCTION})(${json(content)})`,
      );
      if (!isRecord(value) || value.ok !== true) {
        const accessibility = await this.refreshAccessibility(state);
        const focused = accessibility.focusedRef
          ? accessibility.entriesByRef.get(accessibility.focusedRef)
          : null;
        if (focused?.backendDOMNodeId) {
          state.nodeRoute = this.oopifForFrame(state, focused.frameId);
          value = await this.callOnNode(
            state,
            focused.backendDOMNodeId,
            COPY_BROWSER_TEXT_FUNCTION,
            [{ value: content }],
          );
        }
      }
    }
    if (!isRecord(value) || value.ok !== true || typeof value.text !== "string") {
      const reason =
        isRecord(value) && typeof value.error === "string" ? value.error : "unavailable";
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        clipboardCopyFailure(reason, locator !== undefined),
      );
    }
    this.assertClipboardText(value.text);
    return value.text;
  }

  private setClipboard(
    text: string,
    source: Exclude<BrowserClipboardValue["source"], "empty">,
    targetId: string,
  ): void {
    this.assertClipboardText(text);
    if (this.clipboardRevision >= Number.MAX_SAFE_INTEGER) {
      throw new InteractionDefiniteDriverError(
        "resource_unavailable",
        "browser clipboard revision capacity is exhausted",
      );
    }
    this.clipboardRevision += 1;
    this.clipboardText = text;
    this.clipboardSource = source;
    this.clipboardSourceTargetId = targetId;
    this.clipboardUpdatedAt = this.timestamp();
  }

  private assertClipboardText(text: string): void {
    if (Buffer.byteLength(text, "utf8") > INTERACTION_MAX_CLIPBOARD_BYTES) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "browser clipboard text exceeds its UTF-8 byte envelope",
      );
    }
  }
}

/** Performing one action from its request to the observation returned after it. @internal */
class BrowserActions extends BrowserTransfers {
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
            state.ownViewport = (await this.measureViewport(state)) ?? undefined;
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
              await this.sendActionTarget(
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
                {
                  // A lost reply is not proof the explicit change did not take.
                  onSent: () => {
                    if (mode === "explicit") this.targetViewports.set(state.targetId, viewport);
                  },
                },
              );
              if (mode === "fit") this.targetViewports.set(state.targetId, viewport);
              state.emulatedViewport = {
                width: viewport.width,
                height: viewport.height,
                deviceScaleFactor: viewport.deviceScaleFactor,
              };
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
              await this.sendActionTarget(state, "Emulation.clearDeviceMetricsOverride", {});
              await this.redrawTab(state);
              state.emulatedViewport = undefined;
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

/**
 * Target-scoped browser authority. The runner owns the browser process and
 * its private profile; Opengeni talks to that browser through one local CDP
 * connection and keeps an independent causal queue for every target.
 */
export class AgentBrowserDriver extends BrowserActions implements BrowserInteractionDriver {
  /**
   * Start a session that continues in the person's browser, where an earlier
   * runtime of it left its tabs (after an idle release or a controller
   * restart): carry on in the tab it was using, or else in another tab it
   * opened that is still open. With none of its tabs left it starts with
   * none, as it ended, and returns null: opening a tab nobody asked for would
   * put a stray blank tab in the person's window. A session with no earlier
   * runtime starts as start does.
   */
  async resume(): Promise<BrowserObservationValue | null> {
    if (this.targetLifecycle !== "cdp" || !this.ownedTabs?.previous) return await this.start();
    this.started = true;
    const connection = await this.ensureConnection();
    await this.windowParking?.presentNow();
    const rebound = await this.rebindPreviousTarget(connection);
    if (rebound) return rebound;
    this.windowParking?.arm();
    return null;
  }

  async start(
    url?: string,
    options: BrowserTabNavigationOptions = {},
  ): Promise<BrowserObservationValue> {
    const deferNavigation = url !== undefined && url !== "about:blank";
    // Resolving the browser's private CDP endpoint is itself the cold-start
    // primitive (it launches the browser when needed). Connect once, reuse the
    // launch-created page, and perform the one intended navigation through our
    // target-scoped CDP authority.
    this.started = true;
    let connection: BrowserCdpConnection;
    let target: TargetInfo;
    if (this.targetLifecycle === "cdp") {
      connection = await this.ensureConnection();
      await this.windowParking?.presentNow();
      if (deferNavigation) connection.assertNavigable?.(url);
      // A session continuing in the person's browser (after an idle release
      // or a controller restart) carries on in the tab it was using.
      const rebound = deferNavigation ? null : await this.rebindPreviousTarget(connection);
      if (rebound) return rebound;
      const created = await connection.send<{ targetId?: unknown }>(
        "Target.createTarget",
        { url: "about:blank", background: true, ...this.contextScope() },
        { timeoutMs: BROWSER_START_TIMEOUT_MS },
      );
      if (typeof created.targetId !== "string" || !created.targetId) {
        throw new Error("browser did not return its initial page target");
      }
      this.recordCreatedTarget(created.targetId);
      // Attached Chrome's tab inventory may lag the creation receipt. Never
      // substitute another tab (even another blank tab) for the exact target
      // we created: the initial navigation would overwrite the user's page.
      try {
        target = await this.waitForCreatedTargetInfo(connection, created.targetId);
        this.selectedTargetId = target.targetId;
        this.ownedTabsChanged();
        if (deferNavigation)
          this.startLoadError = await this.navigate(
            await this.ensureTargetState(target),
            url,
            options,
          );
        this.windowParking?.arm();
        return await this.observe(target.targetId);
      } catch (error) {
        // The session never started, so nothing can use or close this tab.
        await this.discardCreatedTarget(connection, created.targetId);
        throw error;
      }
    } else {
      connection = await this.ensureConnection();
      // A browser reattached after a controller restart may still have the
      // windows its previous controller parked.
      await this.windowParking?.presentNow();
      if (this.headlessSessionCookies) {
        await restoreHeadlessSessionCookies(connection, this.headlessSessionCookies);
        this.headlessSessionCookies = null;
      }
      // A restored profile can reopen a tab whose renderer is already dead.
      // That tab stays in the inventory for the user to close; startup selects
      // the first live tab instead, and only creates one when none is live.
      let page: TargetInfo | undefined;
      const initialTargets = await this.targetInfos(connection);
      for (const candidate of visiblePageTargets(initialTargets)) {
        try {
          await this.ensureTargetState(candidate);
        } catch (error) {
          if (this.crashedTargets.has(candidate.targetId)) continue;
          throw error;
        }
        page = candidate;
        break;
      }
      if (!page) {
        const created = await connection.send<{ targetId?: unknown }>(
          "Target.createTarget",
          { url: "about:blank", background: true, ...this.contextScope() },
          { timeoutMs: BROWSER_START_TIMEOUT_MS },
        );
        if (typeof created.targetId !== "string") {
          throw new Error("managed browser did not return its initial page target");
        }
        page = await this.waitForCreatedTargetInfo(connection, created.targetId);
      }
      target = page;
      this.closeStartupNewTabPages(connection, initialTargets, page.targetId);
    }
    this.selectedTargetId = target.targetId;
    // A managed browser starts on its own startup page (the new-tab page),
    // which is not the blank page the caller asked for.
    if (deferNavigation || (url === "about:blank" && target.url !== url)) {
      this.startLoadError = await this.navigate(await this.ensureTargetState(target), url, options);
    }
    this.windowParking?.arm();
    return await this.observe(target.targetId);
  }

  /** Private launch attestation; never returned in observations or snapshots. */
  async ownedProcessIdentity(): Promise<OwnedManagedBrowserProcess | null> {
    if (!this.connection || !this.connectionEndpoint || !this.runner.ownedProcessIdentity)
      return null;
    const pid = await ownedCdpProcessId(this.connection);
    const process = await this.runner.ownedProcessIdentity(this.connectionEndpoint, pid);
    if (!process) return null;
    await assertOwnedCdpProcess(this.connection, process);
    return process;
  }

  /** Tab inventory. Saved snapshots take their tabs from here. */
  async listTargets(): Promise<BrowserTargetValue[]> {
    const connection = await this.ensureConnection();
    const infos = visibleTargets(await this.targetInfos(connection));
    return infos.map((info) => this.targetFromInfo(info, this.states.get(info.targetId) ?? null));
  }

  async openTarget(
    url = "about:blank",
    options: BrowserTabNavigationOptions = {},
  ): Promise<BrowserObservationValue> {
    const state = await this.createTarget(url, options);
    return await this.observe(state.targetId);
  }

  /** Open a tab when the caller needs inventory rather than page content. */
  async openTargetWithInventory(url = "about:blank"): Promise<BrowserTargetValue[]> {
    const state = await this.createTarget(url);
    if (!state.dialog) await this.refreshFrame(state);
    const targets = await this.listTargets();
    this.assertCurrentTargetState(state);
    return targets;
  }

  private async createTarget(
    url: string,
    options: BrowserTabNavigationOptions = {},
  ): Promise<TargetState> {
    if (!this.tabControl) {
      throw new InteractionDefiniteDriverError(
        "unsupported",
        "this browser engine does not support multiple tabs",
      );
    }
    const connection = await this.ensureConnection();
    // Establish the blank document and target policies before remote navigation.
    // A slow response must use the navigation budget, not the target-creation deadline.
    const deferNavigation = url !== "about:blank";
    if (deferNavigation) connection.assertNavigable?.(url);
    const result = await connection.send<{ targetId?: unknown }>("Target.createTarget", {
      ...this.contextScope(),
      url: deferNavigation ? "about:blank" : url,
      background: true,
    });
    if (typeof result.targetId !== "string") throw new Error("CDP did not return a target id");
    this.recordCreatedTarget(result.targetId);
    const previousSelection = this.selectedTargetId;
    const createdTarget = await this.waitForCreatedTargetInfo(connection, result.targetId);
    const createdState = await this.ensureTargetState(createdTarget);
    await this.waitForCreatedTargetFrame(createdState);
    this.selectedTargetId = result.targetId;
    this.ownedTabsChanged();
    if (deferNavigation) {
      try {
        await this.navigate(createdState, url, options);
      } catch (error) {
        // A slow page may still finish loading in a tab the caller can list
        // and select. Any other failure leaves a tab nobody asked for: the
        // blank bootstrap document, or a page the browser will not let us
        // control. The caller was told the open failed, so close it.
        if (!isNavigationTimeout(error)) {
          await this.discardCreatedTarget(connection, result.targetId);
          if (this.selectedTargetId === result.targetId) this.selectedTargetId = previousSelection;
          this.ownedTabsChanged();
        }
        throw error;
      }
    }
    await this.closeLeftBlankTarget(connection, previousSelection);
    return createdState;
  }

  private async discardCreatedTarget(
    connection: BrowserCdpConnection,
    targetId: string,
  ): Promise<void> {
    this.removeState(targetId);
    if (this.selectedTargetId === targetId) this.selectedTargetId = null;
    try {
      await this.closeTargetAndSettle(connection, targetId);
      this.createdTargetIds.delete(targetId);
    } catch {
      // Best effort: the tab may already be gone, and the original failure
      // is what the caller needs to see. A tab still open stays recorded, so
      // the session's cleanup closes it while it is blank.
    }
    this.ownedTabsChanged();
  }

  /** A managed Chrome opens its own new-tab page at launch beside the page
   * the driver uses. Tab lists hide it, yet it keeps a renderer for the page
   * and another for its embedded Google bar alive for the browser's lifetime.
   * Close it in the background; startup does not wait for the close. */
  private closeStartupNewTabPages(
    connection: BrowserCdpConnection,
    targets: readonly TargetInfo[],
    selectedTargetId: string,
  ): void {
    for (const info of targets) {
      if (info.type !== "page" || info.targetId === selectedTargetId) continue;
      if (info.url !== "chrome://newtab/" && info.url !== "chrome://new-tab-page/") continue;
      this.removeState(info.targetId);
      void connection.send("Target.closeTarget", { targetId: info.targetId }).catch(() => {});
    }
  }

  /** Target.closeTarget is acknowledged before the browser drops the tab from
   * Target.getTargets, and a cold or loaded browser can keep listing it for a
   * moment. Wait until it is gone, so a tab list returned after a close never
   * shows the closed tab. */
  private async closeTargetAndSettle(
    connection: BrowserCdpConnection,
    targetId: string,
  ): Promise<void> {
    await connection.send("Target.closeTarget", { targetId });
    await this.settleClosedTarget(connection, targetId);
  }

  private async settleClosedTarget(
    connection: BrowserCdpConnection,
    targetId: string,
  ): Promise<void> {
    const deadline = Date.now() + TARGET_CLOSE_SETTLE_TIMEOUT_MS;
    while ((await this.targetInfos(connection)).some((info) => info.targetId === targetId)) {
      if (Date.now() >= deadline) return;
      await delay(25);
    }
  }

  async selectTarget(tabId: string): Promise<BrowserObservationValue> {
    const targetId = this.browserTargetIdOf(tabId);
    const connection = await this.ensureConnection();
    await this.requireTargetInfo(connection, targetId);
    const previousSelection = this.selectedTargetId;
    this.selectedTargetId = targetId;
    this.ownedTabsChanged();
    await this.closeLeftBlankTarget(connection, previousSelection);
    return await this.observe(tabId);
  }

  /** Close the tab this session just moved away from when the session opened
   * it and it is still blank, such as the empty tab a new session starts in.
   * The agent has moved on to another tab, and an empty tab would otherwise
   * stay in the person's browser until the session is released or ends.
   * Never touches a tab the session did not open, a tab showing a page, a tab
   * on its way to one (Chrome still lists a blank address until a navigation
   * commits), or a tab another session is using. A tab whose navigation this
   * session cannot see, because it no longer follows that tab, is left too.
   * Best effort: a tab that could not be closed stays recorded, so the
   * session's cleanup closes it later. */
  private async closeLeftBlankTarget(
    connection: BrowserCdpConnection,
    targetId: string | null,
  ): Promise<void> {
    if (!this.ownedTabs || targetId === null || targetId === this.selectedTargetId) return;
    if (!this.createdTargetIds.has(targetId) || this.ownedTabs.inUseElsewhere?.(targetId)) return;
    if (!this.leftWithoutNavigation(targetId)) return;
    try {
      const info = (await this.targetInfos(connection)).find(
        (candidate) => candidate.targetId === targetId,
      );
      // Read again after listing: a navigation may have started meanwhile.
      if (!info || !isBlankTabUrl(info.url) || !this.leftWithoutNavigation(targetId)) return;
      await this.closeTargetAndSettle(connection, targetId);
    } catch {
      return;
    }
    this.recordClosedBlankTarget(targetId);
    this.ownedTabsChanged();
  }

  /** Whether this session follows the tab and no navigation of its page has
   * started without committing. */
  private leftWithoutNavigation(targetId: string): boolean {
    const state = this.states.get(targetId);
    return state !== undefined && !state.navigationPending;
  }

  async closeTarget(tabId: string): Promise<BrowserTargetValue[]> {
    const targetId = this.browserTargetIdOf(tabId);
    if (!this.tabControl) {
      throw new InteractionDefiniteDriverError(
        "unsupported",
        "this browser engine does not support closing individual tabs",
      );
    }
    const connection = await this.ensureConnection();
    await this.requireTargetInfo(connection, targetId);
    this.closingTargetIds.add(targetId);
    try {
      await connection.send("Target.closeTarget", { targetId });
    } catch (error) {
      this.closingTargetIds.delete(targetId);
      throw error;
    }
    // The browser closed the tab. Losing the connection before the tab list
    // is read must not report the close as a failure (attached Chrome can
    // end the connection right after the tab closes).
    let settleFailure: unknown;
    try {
      await this.settleClosedTarget(connection, targetId);
    } catch (error) {
      settleFailure = error;
    }
    this.rememberClosedTarget(targetId, true);
    this.closingTargetIds.delete(targetId);
    this.removeState(targetId);
    this.createdTargetIds.delete(targetId);
    if (this.selectedTargetId === targetId) this.selectedTargetId = null;
    this.ownedTabsChanged();
    try {
      if (settleFailure !== undefined) throw settleFailure;
      return await this.listTargets();
    } catch (error) {
      throw closedTargetListFailure(error);
    }
  }

  /** Close the tabs this session opened in the person's browser that are
   * still blank, so a session never leaves empty tabs behind, however its
   * runtime goes away. Tabs that show a page stay: the person may still want
   * what the agent left there. Never touches a tab the session did not open.
   * Returns whether every such tab is closed. */
  async closeUnusedOwnedTabs(): Promise<boolean> {
    if (!this.ownedTabs || this.createdTargetIds.size === 0) return true;
    const connection = this.connection;
    if (!connection) return false;
    let infos: TargetInfo[];
    try {
      infos = await this.targetInfos(connection);
    } catch {
      return false;
    }
    let settled = true;
    for (const targetId of [...this.createdTargetIds]) {
      const info = infos.find((candidate) => candidate.targetId === targetId);
      if (!info) {
        // Already closed, by the person or by the browser.
        this.createdTargetIds.delete(targetId);
        continue;
      }
      if (!isBlankTabUrl(info.url)) continue;
      if (this.ownedTabs.inUseElsewhere?.(targetId)) {
        settled = false;
        continue;
      }
      try {
        await this.closeTargetAndSettle(connection, targetId);
        this.recordClosedBlankTarget(targetId);
      } catch {
        // Kept, so a later cleanup closes it.
        settled = false;
      }
    }
    this.ownedTabsChanged();
    return settled;
  }

  /** Continue in the tab an earlier runtime of this session was using when
   * it is still open and answers promptly; null when a new tab is needed
   * instead. A tab whose page does not answer (a dialog the page opened while
   * no agent held the browser blocks it, and only the person can answer that
   * one) is left as it is, rather than holding the session's return. */
  private async rebindPreviousTarget(
    connection: BrowserCdpConnection,
  ): Promise<BrowserObservationValue | null> {
    const selected = this.rebindTargetId;
    const candidates = [
      ...new Set([...(selected ? [selected] : []), ...this.rebindCandidates]),
    ].filter((targetId) => !this.closedBlankTargetIds.has(targetId));
    this.rebindTargetId = null;
    this.rebindCandidates = [];
    if (candidates.length === 0) return null;
    // Only tabs still open are worth trying; the selected one first.
    const open = new Set(
      (await this.targetInfos(connection).catch(() => []))
        .filter(isVisibleTarget)
        .map((info) => info.targetId),
    );
    for (const targetId of candidates) {
      if (!open.has(targetId)) continue;
      const rebound = await this.rebindTarget(connection, targetId);
      if (rebound) return rebound;
    }
    return null;
  }

  private async rebindTarget(
    connection: BrowserCdpConnection,
    targetId: string,
  ): Promise<BrowserObservationValue | null> {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<null>((resolve) => {
      deadline = setTimeout(
        () => resolve(null),
        this.ownedTabs?.rebindTimeoutMs ?? REBIND_TIMEOUT_MS,
      );
      deadline.unref?.();
    });
    let abandoned = false;
    const rebind = (async () => {
      const info = (await this.targetInfos(connection)).find(
        (candidate) => candidate.targetId === targetId,
      );
      if (abandoned || !info || !isVisibleTarget(info)) return null;
      this.selectedTargetId = targetId;
      return await this.observe(targetId);
    })().catch(() => null);
    try {
      const observation = await Promise.race([rebind, expired]);
      if (observation) {
        this.windowParking?.arm();
        this.ownedTabsChanged();
        return observation;
      }
    } finally {
      clearTimeout(deadline);
    }
    // A tab that cannot be read now (it closed meanwhile, Chrome will no
    // longer let the extension control it, or its page is not answering) is
    // not worth failing the session for: move on to the session's next tab,
    // or none. A read still waiting on the tab ends by itself.
    abandoned = true;
    if (this.selectedTargetId === targetId) this.selectedTargetId = null;
    if (!this.attaching.has(targetId)) {
      // The tab stays open but unread: detach its session too, so no frame
      // or worker it starts waits for a listener that is gone.
      const sessionId = this.states.get(targetId)?.sessionId;
      this.removeState(targetId);
      if (sessionId)
        void connection
          .send("Target.detachFromTarget", { sessionId }, { timeoutMs: 1_000 })
          .catch(() => undefined);
    }
    return null;
  }

  async close(options?: { hung?: boolean }): Promise<void> {
    if (options?.hung) {
      // A hung browser answers nothing: asking it to close its tabs or shut
      // down would only wait out each deadline, so stop its process.
      try {
        await this.closeDriver({ hung: true });
      } finally {
        await this.ownedTabs?.onClosed?.(false);
      }
      return;
    }
    // In the person's own browser, the empty tabs this session opened go
    // with it, whatever ends the runtime. Best effort: closing never fails
    // because a tab could not be closed.
    const tabsSettled =
      this.ownedTabs && this.started ? await this.closeUnusedOwnedTabs().catch(() => false) : true;
    try {
      await this.closeDriver();
    } finally {
      await this.ownedTabs?.onClosed?.(tabsSettled);
    }
  }

  private async closeDriver(options?: { hung?: boolean }): Promise<void> {
    this.windowParking?.close();
    for (const unsubscribe of this.browserUnsubscribe.splice(0)) unsubscribe();
    for (const targetId of [...this.states.keys()]) this.removeState(targetId);
    this.firstSeenAt.clear();
    this.attachingSessions.clear();
    this.targetPhysicalGenerations.clear();
    this.endedAttachments.clear();
    this.forgetAutoAttachments();
    this.ownedDownloads.clear();
    const connection = this.connection;
    this.connection = null;
    this.connectionPromise = null;
    let closeError: unknown = null;
    let terminationError: unknown = null;
    if (this.started && this.targetLifecycle === "runner" && !options?.hung) {
      // Ask the browser to shut down cleanly over CDP, so it writes its
      // profile state, then wait for the process to exit.
      if (connection) {
        try {
          await connection.send(
            "Browser.close",
            {},
            { timeoutMs: BROWSER_CLOSE_REQUEST_TIMEOUT_MS },
          );
        } catch {
          // Termination below still stops the browser.
        }
      }
      try {
        await this.runner.run(["close"], {
          timeoutMs: GRACEFUL_BROWSER_CLOSE_TIMEOUT_MS,
        });
      } catch (error) {
        closeError = error;
      }
    }
    this.started = false;
    try {
      await this.runner.terminate?.();
    } catch (error) {
      terminationError ??= error;
    } finally {
      connection?.close();
    }
    if (terminationError) {
      if (closeError) {
        throw new AggregateError([closeError, terminationError], "managed browser cleanup failed");
      }
      throw terminationError;
    }
    if (closeError && !this.runner.terminate) throw closeError;
  }

  async detach(): Promise<void> {
    this.windowParking?.close();
    for (const unsubscribe of this.browserUnsubscribe.splice(0)) unsubscribe();
    for (const targetId of [...this.states.keys()]) this.removeState(targetId);
    this.firstSeenAt.clear();
    this.attachingSessions.clear();
    this.targetPhysicalGenerations.clear();
    this.endedAttachments.clear();
    this.forgetAutoAttachments();
    this.ownedDownloads.clear();
    this.connection?.close();
    this.connection = null;
    this.connectionPromise = null;
    this.connectionEndpoint = null;
    this.started = false;
  }

  async runtimeSnapshot(): Promise<BrowserRuntimeSnapshot> {
    if (this.browserContextId) {
      throw new InteractionDefiniteDriverError(
        "unsupported",
        "ephemeral browser contexts cannot capture or restore durable profiles",
      );
    }
    const targets = await this.listTargets();
    const tabs: BrowserRuntimeSnapshot["tabs"] = [];
    for (const target of targets) {
      if (target.kind !== "page" && target.kind !== "popup") continue;
      // A tab showing the browser's error page still belongs to the page it
      // failed to load; save that page so a later restore can retry it.
      const url = target.url.toLowerCase().startsWith("chrome-error:")
        ? ((await this.errorPageDestination(this.browserTargetIdOf(target.id))) ?? target.url)
        : target.url;
      tabs.push({ url, selected: target.selected });
    }
    const separator = this.browserProduct.indexOf("/");
    const rawVersion = separator >= 0 ? this.browserProduct.slice(separator + 1) : "";
    const engineVersion =
      rawVersion.length > 0 && Buffer.byteLength(rawVersion) <= 256 ? rawVersion : null;
    return { engine: this.engine, engineVersion, tabs };
  }

  /** Supervisor-only read after both action controllers have quiesced. Never
   * exposed through the public browser observation/tool surface. */
  async captureSessionCookies(): Promise<HeadlessSessionCookies | null> {
    if (!this.preserveHeadlessSessionCookies) return null;
    if (!this.started || !this.connection)
      throw new Error("Headless cookie capture requires its active physical browser");
    return await captureHeadlessSessionCookies(this.connection, {
      browserSessionId: this.browserSessionId,
      controllerGeneration: this.controllerGeneration,
    });
  }
}

/** Retrying can't help a tab whose page process died; say what will. */
function tabCrashedError(): InteractionDefiniteDriverError {
  return new InteractionDefiniteDriverError(
    "tab_crashed",
    "This browser tab crashed and no longer responds. Open a new tab (and close this one), then continue there.",
    false,
  );
}

/** How long a reopened tab Chrome had not loaded yet gets to start a
 * renderer once its load was asked for, and how often attachment retries
 * meanwhile. A tab still without one after that is reported as crashed. */
const RESTORED_TAB_LOAD_TIMEOUT_MS = 10_000;
const RESTORED_TAB_RELOAD_TIMEOUT_MS = 2_000;
const RESTORED_TAB_ATTACH_INTERVAL_MS = 100;
const TIMED_OUT_PAGE_TIMEOUT_MS = 5_000;

/** How long a runtime continuing a session in the person's own browser waits
 * for the tab the session was using before it opens a new one instead. A
 * live page answers in well under a second. */
const REBIND_TIMEOUT_MS = 5_000;

/** How long checking whether a tab whose page did not answer before answers
 * now waits, while a dialog only the person sees may hold it: a page that
 * answers at all does so in well under this. */
const UNANSWERED_PROBE_TIMEOUT_MS = 1_000;

/** How soon a page must answer once its tab was hidden for a moment to count
 * as one a dialog only the person sees held: such a page answers within tens
 * of milliseconds of the dialog closing, while a busy one rarely finishes its
 * work in exactly that moment. */
const HIDDEN_TAB_ANSWER_TIMEOUT_MS = 500;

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

/** A page-scoped command deadline means this tab stopped answering, not that
 * the browser or its transport was lost. Waiting again cannot help until the
 * tab is reloaded or replaced, so the diagnosis is definite and not retryable. */
/** The budget of one bounded accessibility read, shared by its frames. */
type AccessibilityBudget = {
  remaining: number;
  /** Nodes known to exist but left unread. */
  unread: number;
  /** Accessibility node ids on the path to what is on screen. */
  anchors: Set<string>;
  /** The frame whose node ids `anchors` holds. */
  anchorFrameId: string;
};

/** The children a bounded read keeps: all of them, or a window of `size`
 * (BOUNDED_ACCESSIBILITY_CHILDREN unless widened) around the first anchored
 * one (a quarter before it), or else the first ones. */
export function boundedChildWindow<Node extends { nodeId?: unknown }>(
  children: readonly Node[],
  anchors: ReadonlySet<string>,
  size = BOUNDED_ACCESSIBILITY_CHILDREN,
): Node[] {
  if (children.length <= size) return [...children];
  const anchored = children.findIndex((child) => anchors.has(String(child.nodeId)));
  const start =
    anchored < 0
      ? 0
      : Math.min(Math.max(0, anchored - Math.floor(size / 4)), children.length - size);
  return children.slice(start, start + size);
}

function tabNotRespondingError(cause: CdpCommandTimeoutError): InteractionControllerError {
  const failure = new InteractionControllerError("tab_not_responding", TAB_NOT_RESPONDING_MESSAGE);
  failure.cause = cause;
  return failure;
}

function frameStreamDiagnostic(event: string, fields: Readonly<Record<string, unknown>>): void {
  console.info(JSON.stringify({ event, ...fields, at: new Date().toISOString() }));
}

/** An error's kind and CDP method, never its text (which can name pages). */
function frameFailureKind(error: unknown): string {
  if (error instanceof CdpProtocolError) return `CdpProtocolError:${error.method}:${error.code}`;
  if (error instanceof CdpCommandTimeoutError) return `CdpCommandTimeoutError:${error.method}`;
  if (error instanceof Error) return error.name || "Error";
  return typeof error;
}

function normalizeTargetInfo(value: unknown): TargetInfo {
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
function closedTargetListFailure(error: unknown): unknown {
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

function absoluteTargetUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 16_384) return null;
  try {
    return new URL(value).href.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/** Whether two URLs name the same page, ignoring query and fragment. */
function sameOriginAndPath(left: string, right: string): boolean {
  try {
    const a = new URL(left);
    const b = new URL(right);
    return a.origin === b.origin && a.pathname === b.pathname;
  } catch {
    return left === right;
  }
}

function visibleTargets(infos: readonly TargetInfo[]): TargetInfo[] {
  const targets = infos.filter(isVisibleTarget);
  const hasOrdinaryPage = targets.some(
    (target) => target.type === "page" && target.url !== "chrome://newtab/",
  );
  return hasOrdinaryPage ? targets.filter((target) => target.url !== "chrome://newtab/") : targets;
}

function visiblePageTargets(infos: readonly TargetInfo[]): TargetInfo[] {
  return visibleTargets(infos).filter((target) => target.type === "page");
}

function isVisibleTarget(info: TargetInfo): boolean {
  return info.type === "page";
}

function targetKind(info: TargetInfo): BrowserTargetValue["kind"] {
  if (info.openerId) return "popup";
  if (info.type === "background_page") return "background_page";
  if (info.type.includes("worker")) return "worker";
  return "page";
}

function documentGeneration(
  controllerGeneration: string,
  physicalGeneration: string,
  targetId: string,
  loaderId: string,
): string {
  return generation("document", controllerGeneration, physicalGeneration, targetId, loaderId);
}

function frameGeneration(
  controllerGeneration: string,
  physicalGeneration: string,
  targetId: string,
  frameId: string,
): string {
  return generation("frame", controllerGeneration, physicalGeneration, targetId, frameId);
}

function generation(prefix: string, ...parts: string[]): string {
  const digest = createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
  return `${prefix}-${digest}`;
}

function uniqueEntries(entries: CdpAccessibilityEntry[]): CdpAccessibilityEntry | null {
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

function sameAccessibleName(name: string | null, requested: string): boolean {
  const normalize = (value: string) => value.replace(/\s+/gu, " ").trim().toLocaleLowerCase();
  return name !== null && normalize(name) === normalize(requested);
}

/**
 * The element a ref named, when the page redrew it in the same document (a
 * list or inbox that re-renders its rows): the one element whose role, name
 * and frame are the ref's, when exactly one had them in the snapshot the ref
 * came from and exactly one has them now. Anything less certain leaves the
 * ref stale.
 */
function redrawnReference(
  previous: CdpAccessibilitySnapshot,
  current: CdpAccessibilitySnapshot,
  ref: string,
): CdpAccessibilityEntry | undefined {
  const named = previous.entriesByRef.get(ref);
  if (
    !named ||
    named.backendDOMNodeId === null ||
    !named.name?.trim() ||
    named.nameWithheld === true ||
    named.role === "generic" ||
    named.role === "text" ||
    previous.incomplete ||
    current.incomplete
  )
    return undefined;
  const same = (entry: CdpAccessibilityEntry) =>
    entry.backendDOMNodeId !== null &&
    entry.role === named.role &&
    entry.frameId === named.frameId &&
    entry.name === named.name;
  if (previous.entries.filter(same).length !== 1) return undefined;
  const now = current.entries.filter(same);
  return now.length === 1 ? now[0] : undefined;
}

const AMBIGUOUS_LOCATOR_LISTED_MATCHES = 5;
/** Bounds the per-poll work of a wait whose locator matches many elements. */
const WAIT_LOCATOR_CANDIDATE_LIMIT = 50;
/** Queries of a CSS locator when each finds its document root gone. */
const DOM_QUERY_ATTEMPTS = 3;

function domLocatorSelector(
  locator: Extract<BrowserLocator, { kind: "css" | "test_id" | "placeholder" }>,
): string {
  return locator.kind === "css"
    ? locator.selector
    : locator.kind === "test_id"
      ? `[data-testid="${cssString(locator.value)}"]`
      : `[placeholder="${cssString(locator.text)}"]`;
}

function accessibilityLocatorMatches(
  entries: readonly CdpAccessibilityEntry[],
  locator: Extract<BrowserLocator, { kind: "role" | "label" | "text" }>,
): CdpAccessibilityEntry[] {
  if (locator.kind === "role") {
    return entries.filter(
      (entry) =>
        entry.backendDOMNodeId !== null &&
        entry.role.toLowerCase() === locator.role.toLowerCase() &&
        (locator.name === undefined ||
          (locator.exact
            ? sameAccessibleName(entry.name, locator.name)
            : nameContainsWords(entry.name, locator.name))),
    );
  }
  if (locator.kind === "label") {
    return entries.filter(
      (entry) =>
        entry.backendDOMNodeId !== null &&
        sameAccessibleName(entry.name, locator.text) &&
        isFormControlRole(entry.role),
    );
  }
  return entries.filter(
    (entry) =>
      entry.backendDOMNodeId !== null &&
      entry.role === "text" &&
      (locator.exact
        ? sameAccessibleName(entry.name, locator.text)
        : nameContainsWords(entry.name, locator.text)),
  );
}

/** Name the candidates so the caller can act on one ref instead of guessing. */
function ambiguousLocatorMessage(matches: readonly CdpAccessibilityEntry[]): string {
  const byBackend = new Map<number, CdpAccessibilityEntry>();
  for (const entry of matches) {
    if (entry.backendDOMNodeId !== null && !byBackend.has(entry.backendDOMNodeId))
      byBackend.set(entry.backendDOMNodeId, entry);
  }
  const distinct = [...byBackend.values()];
  const listed = distinct
    .slice(0, AMBIGUOUS_LOCATOR_LISTED_MATCHES)
    .map((entry) => {
      const name = boundedTargetText(entry.name);
      return `${entry.role}${name ? ` ${JSON.stringify(name)}` : ""} [${entry.ref}]`;
    })
    .join(", ");
  const more =
    distinct.length > AMBIGUOUS_LOCATOR_LISTED_MATCHES
      ? ` and ${distinct.length - AMBIGUOUS_LOCATOR_LISTED_MATCHES} more`
      : "";
  return `browser locator matched ${distinct.length} elements: ${listed}${more}; act on one ref or make the locator exact`;
}

function boundedTargetText(value: string | null): string | null {
  const text = value?.replace(/\s+/gu, " ").trim() ?? "";
  if (!text) return null;
  const codePoints = Array.from(text);
  return codePoints.length <= INTERACTION_MAX_RESOLVED_TARGET_TEXT
    ? text
    : `${codePoints.slice(0, INTERACTION_MAX_RESOLVED_TARGET_TEXT - 1).join("")}\u2026`;
}

function boundedTargetRole(value: string): string {
  const role = value.trim().slice(0, 64);
  return role || "generic";
}

function syntheticEntry(backendDOMNodeId: number): CdpAccessibilityEntry {
  return {
    ref: "",
    nodeId: "",
    parentNodeId: null,
    backendDOMNodeId,
    frameId: null,
    role: "generic",
    name: null,
    states: [],
    actions: [],
    nameSources: [],
  };
}

function emptyAccessibilitySnapshot(): CdpAccessibilitySnapshot {
  return {
    roots: [],
    nodeCount: 0,
    focusedRef: null,
    entries: [],
    entriesByRef: new Map(),
    entriesByNodeId: new Map(),
  };
}

/** The outline's copy of a snapshot with scrolling panels marked: a
 * "scrollable=<directions>" state and the scroll action, which also lists the
 * panel's ref. The snapshot that resolves locators is left as it was. */
function withScrollPanels(
  snapshot: CdpAccessibilitySnapshot,
  frameId: string,
  panels: ReadonlyMap<number, string>,
): CdpAccessibilitySnapshot {
  const marked = new Map<string, string>();
  for (const entry of snapshot.entries) {
    if (entry.frameId !== frameId || entry.backendDOMNodeId === null) continue;
    const directions = panels.get(entry.backendDOMNodeId);
    if (directions) marked.set(entry.ref, directions);
  }
  if (marked.size === 0) return snapshot;
  const mark = (nodes: InteractionSemanticNodeValue[]): InteractionSemanticNodeValue[] => {
    const next = nodes.map((node) => {
      const directions = marked.get(node.ref);
      const children = node.children ? mark(node.children) : undefined;
      if (!directions && children === node.children) return node;
      return {
        ...node,
        ...(directions
          ? {
              states: [...node.states, `scrollable=${directions}`],
              actions: node.actions.includes("scroll") ? node.actions : [...node.actions, "scroll"],
            }
          : {}),
        ...(children ? { children } : {}),
      };
    });
    return next.every((node, index) => node === nodes[index]) ? nodes : next;
  };
  return { ...snapshot, roots: mark(snapshot.roots) };
}

function isFormControlRole(role: string): boolean {
  return [
    "button",
    "checkbox",
    "combobox",
    "listbox",
    "radio",
    "searchbox",
    "slider",
    "spinbutton",
    "switch",
    "textbox",
  ].includes(role);
}

type ParsedKey = {
  key: string;
  code: string;
  keyCode: number;
  modifiers: number;
  text: string;
};

// The keys of a US keyboard that give printable ASCII characters other than
// letters and digits, as [unshifted, shifted, code, Windows virtual key code].
const US_SYMBOL_KEYS: readonly (readonly [string, string, string, number])[] = [
  ["1", "!", "Digit1", 49],
  ["2", "@", "Digit2", 50],
  ["3", "#", "Digit3", 51],
  ["4", "$", "Digit4", 52],
  ["5", "%", "Digit5", 53],
  ["6", "^", "Digit6", 54],
  ["7", "&", "Digit7", 55],
  ["8", "*", "Digit8", 56],
  ["9", "(", "Digit9", 57],
  ["0", ")", "Digit0", 48],
  ["`", "~", "Backquote", 192],
  ["-", "_", "Minus", 189],
  ["=", "+", "Equal", 187],
  ["[", "{", "BracketLeft", 219],
  ["]", "}", "BracketRight", 221],
  ["\\", "|", "Backslash", 220],
  [";", ":", "Semicolon", 186],
  ["'", '"', "Quote", 222],
  [",", "<", "Comma", 188],
  [".", ">", "Period", 190],
  ["/", "?", "Slash", 191],
];

const US_SYMBOL_KEY_BY_CHARACTER = new Map<
  string,
  { code: string; keyCode: number; shift: boolean }
>(
  US_SYMBOL_KEYS.flatMap(([plain, shifted, code, keyCode]) => [
    [plain, { code, keyCode, shift: false }],
    [shifted, { code, keyCode, shift: true }],
  ]),
);

const SHIFT_MODIFIER = 8;

/** A literal character as one key press (typed with `type.mode: "keys"`): the
 * key a person presses for it on a US keyboard, with Shift held when that key
 * needs it, so that pages reading physical keys and Shift (remote-desktop
 * viewers) get the same character as pages reading the key's text. Other
 * characters are sent as text with no physical key. */
function characterKey(character: string): ParsedKey {
  if (character === "\n" || character === "\r") {
    return { key: "Enter", code: "Enter", keyCode: 13, modifiers: 0, text: "\r" };
  }
  if (character === " ") return { key: " ", code: "Space", keyCode: 32, modifiers: 0, text: " " };
  if (/^[0-9]$/u.test(character)) {
    return {
      key: character,
      code: `Digit${character}`,
      keyCode: character.charCodeAt(0),
      modifiers: 0,
      text: character,
    };
  }
  if (/^[a-z]$/iu.test(character)) {
    const upper = character.toUpperCase();
    return {
      key: character,
      code: `Key${upper}`,
      keyCode: upper.charCodeAt(0),
      modifiers: character === upper ? SHIFT_MODIFIER : 0,
      text: character,
    };
  }
  const symbol = US_SYMBOL_KEY_BY_CHARACTER.get(character);
  if (symbol) {
    return {
      key: character,
      code: symbol.code,
      keyCode: symbol.keyCode,
      modifiers: symbol.shift ? SHIFT_MODIFIER : 0,
      text: character,
    };
  }
  return { key: character, code: "", keyCode: 0, modifiers: 0, text: character };
}

// The modifier keys behind the CDP modifier bits, in the order they go down.
const MODIFIER_KEYS: readonly { bit: number; key: string; code: string; keyCode: number }[] = [
  { bit: 2, key: "Control", code: "ControlLeft", keyCode: 17 },
  { bit: 1, key: "Alt", code: "AltLeft", keyCode: 18 },
  { bit: 4, key: "Meta", code: "MetaLeft", keyCode: 91 },
  { bit: SHIFT_MODIFIER, key: "Shift", code: "ShiftLeft", keyCode: 16 },
];

/** Replace `{{secret:…}}` references with the controller-private values right
 * before dispatch. The returned command no longer carries the side map, so
 * nothing downstream can echo it. */
function materializeCommandSecrets(command: BrowserActionCommandValue): BrowserActionCommandValue {
  if (command.secretValues === undefined) return command;
  try {
    const action = materializeBrowserActionSecrets(command);
    const { secretValues: _consumed, ...rest } = command;
    return { ...rest, action };
  } catch (error) {
    if (error instanceof InteractionSecretValueError) {
      throw new InteractionDefiniteDriverError("invalid_action", error.message);
    }
    throw error;
  }
}

function parseKey(input: string, mac: boolean): ParsedKey {
  const parts = input.split("+");
  const rawKey = parts.pop()?.trim();
  if (!rawKey) throw new InteractionDefiniteDriverError("invalid_action", "browser key is invalid");
  let modifiers = 0;
  for (const part of parts) {
    const modifier = part.trim().toLowerCase();
    if (modifier === "alt" || modifier === "option") modifiers |= 1;
    else if (modifier === "control" || modifier === "ctrl") modifiers |= 2;
    else if (modifier === "mod") modifiers |= mac ? 4 : 2;
    else if (modifier === "meta" || modifier === "command" || modifier === "cmd") modifiers |= 4;
    else if (modifier === "shift") modifiers |= 8;
    else
      throw new InteractionDefiniteDriverError("invalid_action", "browser key modifier is invalid");
  }
  if (rawKey.toLowerCase() === "mod") {
    throw new InteractionDefiniteDriverError(
      "invalid_action",
      "browser key requires a non-modifier key",
    );
  }
  const special = KEY_DEFINITIONS[rawKey.toLowerCase()];
  if (special) return { ...special, modifiers, text: special.text ?? "" };
  if ([...rawKey].length !== 1) {
    throw new InteractionDefiniteDriverError("invalid_action", "browser key is unsupported");
  }
  const upper = rawKey.toUpperCase();
  // A digit or symbol is the key that gives it on a US keyboard, with Shift
  // held when that key needs it, as typed text is.
  const symbol = /[a-z]/iu.test(rawKey) ? undefined : US_SYMBOL_KEY_BY_CHARACTER.get(rawKey);
  // A letter in a key combination is the key a browser reports for it:
  // lowercase unless Shift is held, whichever case was written.
  const letterKey =
    /^[a-z]$/iu.test(rawKey) && modifiers !== 0
      ? (modifiers & SHIFT_MODIFIER) !== 0
        ? upper
        : rawKey.toLowerCase()
      : rawKey;
  return {
    key: letterKey,
    code: symbol ? symbol.code : /[a-z]/iu.test(rawKey) ? `Key${upper}` : rawKey,
    keyCode: symbol ? symbol.keyCode : (upper.codePointAt(0) ?? 0),
    modifiers: symbol?.shift ? modifiers | SHIFT_MODIFIER : modifiers,
    text: modifiers === 0 ? rawKey : "",
  };
}

type KeyDefinition = { key: string; code: string; keyCode: number; text?: string };

const NAMED_KEY_DEFINITIONS: Record<string, KeyDefinition> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  insert: { key: "Insert", code: "Insert", keyCode: 45 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  contextmenu: { key: "ContextMenu", code: "ContextMenu", keyCode: 93 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
};

// Standard key names (KeyboardEvent.key, case-insensitive), the function keys
// F1-F24, and the common short spellings of the same keys.
const KEY_DEFINITIONS: Record<string, KeyDefinition> = {
  ...NAMED_KEY_DEFINITIONS,
  ...Object.fromEntries(
    Array.from({ length: 24 }, (_, index) => {
      const name = `F${index + 1}`;
      return [name.toLowerCase(), { key: name, code: name, keyCode: 112 + index }];
    }),
  ),
  esc: NAMED_KEY_DEFINITIONS.escape!,
  return: NAMED_KEY_DEFINITIONS.enter!,
  del: NAMED_KEY_DEFINITIONS.delete!,
  ins: NAMED_KEY_DEFINITIONS.insert!,
  pgup: NAMED_KEY_DEFINITIONS.pageup!,
  pgdn: NAMED_KEY_DEFINITIONS.pagedown!,
  up: NAMED_KEY_DEFINITIONS.arrowup!,
  down: NAMED_KEY_DEFINITIONS.arrowdown!,
  left: NAMED_KEY_DEFINITIONS.arrowleft!,
  right: NAMED_KEY_DEFINITIONS.arrowright!,
};

// Typical exit animations take 100-300 ms. Longer finite animations are
// waited for only this long, so a slow transition cannot stall every action.
// Action request deadlines count these settle limits (BROWSER_ACTION_SETTLE_MAX_MS).
const ANIMATION_SETTLE_LIMIT_MS = BROWSER_ANIMATION_SETTLE_MS;
// Requests an action starts usually answer in well under a second; a request
// that stays open (a stream, a stalled server) must not hold the result back.
const ACTION_REQUEST_SETTLE_LIMIT_MS = BROWSER_ACTION_REQUEST_SETTLE_MS;
// A navigation an action starts (a form post, a followed link) is waited for
// this long to show its new document; a server slower than this leaves the
// result on the page as it is, still loading.
const ACTION_NAVIGATION_SETTLE_LIMIT_MS = BROWSER_ACTION_NAVIGATION_SETTLE_MS;
const ACTION_REQUEST_POLL_MS = 20;
// Input after which a page handler commonly starts a request: a click or
// key that submits, a choice, a chosen file, a click at a point, typed keys
// (a code box that submits after its last digit).
const LATE_REQUEST_ACTIONS: ReadonlySet<string> = new Set([
  "click",
  "double_click",
  "press",
  "type",
  "select",
  "check",
  "upload",
  "pointer",
]);

/** What an action's settle had seen, to tell later requests apart. */
function settleBaseline(state: TargetState): ActionSettleBaseline {
  return {
    open: new Set(state.inflightRequests),
    activity: state.networkActivitySequence,
    navigation: state.navigationSequence,
  };
}

/** Resolves after the next frame and the task after it, or within 50 ms when
 * the page does not animate. A hidden tab neither draws frames nor runs short
 * timers promptly, so there two message-channel tasks stand in for them. */
const LATE_REQUEST_FRAME_EXPRESSION = `new Promise((resolve) => {
  const done = () => resolve(true);
  if (document.visibilityState === "hidden") {
    const channel = new MessageChannel();
    let turns = 0;
    channel.port1.onmessage = () => (++turns >= 2 ? done() : channel.port2.postMessage(0));
    channel.port2.postMessage(0);
    return;
  }
  setTimeout(done, 50);
  requestAnimationFrame(() => setTimeout(done, 0));
})`;
// The response handler runs after the network layer reports the load finished.
const ACTION_RESPONSE_APPLY_MS = 50;

/** Resolves once a page's start-up code has run: its scripts and
 * DOMContentLoaded handlers, and, when the page has finished loading, its load
 * and pageshow handlers, each followed by the zero-delay timers they set. A
 * page still loading subresources resolves without waiting for its load. */
const PAGE_STARTUP_SETTLED_EXPRESSION = `new Promise((resolve) => {
  const after = (next) => setTimeout(next, 0);
  const settle = () =>
    after(() => (document.readyState === "complete" ? after(resolve) : resolve()));
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", settle, { once: true });
  else settle();
})`;

// Waits until no finite animation is running, then lets animationend
// handlers commit their DOM removal (which can chain another animation).
const SETTLE_FINITE_ANIMATIONS_EXPRESSION = `(async () => {
  const deadline = performance.now() + ${ANIMATION_SETTLE_LIMIT_MS};
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  const remaining = () => deadline - performance.now();
  const running = () =>
    document.getAnimations().filter((animation) => {
      if (animation.playState !== "running") return false;
      const end = animation.effect?.getComputedTiming().endTime;
      return typeof end === "number" && Number.isFinite(end);
    });
  // Hidden documents do not advance animations, so there is nothing to wait for.
  if (document.visibilityState === "hidden") return true;
  let pending = running();
  if (pending.length === 0) return true;
  while (pending.length > 0) {
    if (remaining() <= 0) return false;
    await Promise.race([
      Promise.allSettled(pending.map((animation) => animation.finished)),
      pause(remaining()),
    ]);
    await Promise.race([
      new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))),
      pause(Math.min(50, remaining())),
    ]);
    pending = running();
  }
  return true;
})()`;

/** What a page reports for its size, screen and scale, read to check that a
 * viewport change took. */
const MEASURE_VIEWPORT_EXPRESSION =
  "({width:innerWidth,height:innerHeight,screenWidth:screen.width,screenHeight:screen.height,deviceScaleFactor:devicePixelRatio})";

const VIEWPORT_NOT_TAKEN_MESSAGE =
  "The viewport change was sent, but the tab did not take that size. Observe the tab to see its size now.";
const VIEWPORT_RESET_NOT_TAKEN_MESSAGE =
  "The viewport reset was sent, but the tab did not return to its own size and scale. Observe the tab to see its size now.";
const VIEWPORT_PAGE_BUSY_MESSAGE =
  "The browser applied the new size, but the page was still busy laying itself out at it after 10 s, so the size could not be checked. Observe the tab again shortly to see its size; reload it only if its page is still not answering then.";

/** Captures tried, and the pause between them, to have a hidden tab draw
 * before input is sent to it, and the time all of them may take together
 * (see drawHiddenTabForInput). A never-drawn background tab on a busy host
 * answers its first capture in about 3 s and now and then in over 6 s, so
 * the attempts get as long together as one screenshot capture
 * (SCREENSHOT_CAPTURE_TIMEOUT_MS). */
const HIDDEN_TAB_DRAW_ATTEMPTS = 3;
const HIDDEN_TAB_DRAW_RETRY_MS = 100;
const HIDDEN_TAB_DRAW_TIMEOUT_MS = SCREENSHOT_CAPTURE_TIMEOUT_MS;
/** Whether the document is shown now or ever was (Chromium records each
 * visibility change of a document in its performance timeline). */
const DOCUMENT_SHOWN_EXPRESSION =
  'document.visibilityState === "visible" || performance.getEntriesByType("visibility-state").some((entry) => entry.name === "visible")';
/** Actions that send mouse, touch or key input to the page. */
const PAGE_INPUT_ACTIONS: ReadonlySet<BrowserAction["type"]> = new Set([
  "click",
  "double_click",
  "hover",
  "fill",
  "type",
  "press",
  "select",
  "check",
  "scroll",
  "drag",
  "pointer",
  "clipboard",
]);
const HIDDEN_TAB_NOT_DRAWN_MESSAGE =
  "This tab is hidden behind another tab and has not drawn its page, so the page would not receive the input. No input was sent. Activate the tab, then try again.";

function sameScale(
  measured: { deviceScaleFactor: number },
  expected: { deviceScaleFactor: number },
): boolean {
  return Math.abs(measured.deviceScaleFactor - expected.deviceScaleFactor) < 0.01;
}

/** Resolves after the page has produced the next frame (two animation frames:
 * the first may already be in flight at the old size), or after 300 ms when
 * the page does not animate (hidden or throttled). */
const NEXT_PRESENTED_FRAME_EXPRESSION = `new Promise((resolve) => {
  const done = () => resolve(true);
  setTimeout(done, 300);
  requestAnimationFrame(() => requestAnimationFrame(done));
})`;

/** Resolves once work a page scheduled in response to the last key (a task
 * queued in the next animation frame, such as a React effect moving focus)
 * has run. A hidden tab produces no frames, so it is waited on for 50 ms only.
 * A visible tab's next frame can come well after 50 ms on a busy machine, and
 * giving up early sends the next key to the old field, so it gets a longer
 * safety cap. */
export const AFTER_KEY_EFFECTS_EXPRESSION = `new Promise((resolve) => {
  const done = () => resolve(true);
  setTimeout(done, document.visibilityState === "hidden" ? 50 : 1000);
  requestAnimationFrame(() => setTimeout(done, 0));
})`;

/** Sends one key event, spaced from the one before. */
export type KeyEventPacer = <T>(send: () => Promise<T>) => Promise<T>;

/**
 * Returns a pacer that starts each send at least intervalMs after the
 * previous send finished. Input.dispatchKeyEvent finishes once the page has
 * handled the event, so the page, too, sees the events at least intervalMs
 * apart. Spacing the sends' starts instead does not: an event the page
 * handles late lands close to the next one.
 */
export function keyEventPacer(intervalMs: number): KeyEventPacer {
  let last = Number.NEGATIVE_INFINITY;
  return async (send) => {
    const wait = last + intervalMs - performance.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, Math.ceil(wait)));
    try {
      return await send();
    } finally {
      last = performance.now();
    }
  };
}

// The node's parent in the flat tree (its slot when slotted, else its parent,
// a shadow root's host in place of the root), read through the DOM's own
// getters. Component libraries that emulate slots without a shadow root
// (Stencil's scoped components, for one) define a `parentNode` property on
// each relocated child that answers with the component's host, skipping the
// elements the child is really rendered in, such as the button a tab's
// label sits in; a walk through that property would find the label outside
// its own button. A page script cannot reach these getters through the node.
// Node types rather than instanceof keep it working for a node of another
// frame's realm; a fragment that is not a shadow root has no parent here.
const FLAT_PARENT_SOURCE = `(() => {
  const getter = (prototype, key) => Object.getOwnPropertyDescriptor(prototype, key).get;
  const parentNode = getter(Node.prototype, "parentNode");
  const elementSlot = getter(Element.prototype, "assignedSlot");
  const textSlot = getter(Text.prototype, "assignedSlot");
  const shadowHost = getter(ShadowRoot.prototype, "host");
  return (node) => {
    const slot =
      node.nodeType === 1 ? elementSlot.call(node) : node.nodeType === 3 ? textSlot.call(node) : null;
    const next = slot ?? parentNode.call(node) ?? null;
    if (next === null || next.nodeType !== 11) return next;
    try {
      return shadowHost.call(next);
    } catch {
      return null;
    }
  };
})()`;

// The positions around one document's node. A child frame's scroll can also
// move the documents holding it, which scrollPositions reads around each
// frame's <iframe> element in turn.
const SCROLL_POSITIONS_FUNCTION = `function() {
  const start = this instanceof Element ? this : this.parentElement;
  if (!(start instanceof Element)) return null;
  const flatParent = ${FLAT_PARENT_SOURCE};
  const viewport = window.visualViewport;
  const positions = [window.scrollX, window.scrollY, viewport ? viewport.offsetLeft : 0, viewport ? viewport.offsetTop : 0];
  for (let node = start; node; ) {
    if (node instanceof Element) positions.push(node.scrollLeft, node.scrollTop);
    const parent = flatParent(node);
    node = parent !== null && parent.nodeType === 1 ? parent : null;
  }
  const root = document.scrollingElement;
  if (root) positions.push(root.scrollLeft, root.scrollTop);
  return positions.join(",");
}`;

// Page-side helpers shared by the hit tests below. topHit is the element on
// top at a point in the target's own tree scope. It uses elementsFromPoint:
// for a shadow-DOM control whose label is text slotted in from the light DOM
// (a web-component button), the single-element query answers with the host,
// while elementsFromPoint answers with the control itself. owns follows the
// flat tree (slot assignment, then parents, then shadow hosts), the tree that
// pointer events travel, so slotted content counts as inside its slot's
// element and shadow content as inside its host. drawnOver is whether the hit
// is a container of the target that is on top there only through a layer it
// draws itself (its ::before or ::after, such as a shop swatch's selection
// ring over its image), with the target showing under that layer: a press
// there reaches that container, which holds the target, as a person's does.
// A layer fixed over the window (a loading mask) is not the container's own,
// and a target clipped or hidden at the point is missing from the stack.
const HIT_HELPERS = `
  const flatParent = ${FLAT_PARENT_SOURCE};
  const topHit = (target, x, y) => {
    const root = target.getRootNode();
    const scope = root && typeof root.elementsFromPoint === "function" ? root : document;
    return scope.elementsFromPoint(x, y)[0] ?? null;
  };
  const owns = (ancestor, node) => {
    for (let current = node; current; current = flatParent(current)) {
      if (current === ancestor) return true;
    }
    return false;
  };
  const drawnOver = (target, hit, x, y) => {
    if (!(hit instanceof Element) || hit === target || !owns(hit, target)) return false;
    const view = hit.ownerDocument.defaultView;
    if (!view) return false;
    const layers = ["::before", "::after"]
      .map((pseudo) => view.getComputedStyle(hit, pseudo))
      .filter((style) => style.content !== "none" && style.content !== "normal");
    if (layers.length === 0 || layers.some((style) => style.position === "fixed")) return false;
    const root = target.getRootNode();
    const scope = root && typeof root.elementsFromPoint === "function" ? root : document;
    const stack = scope.elementsFromPoint(x, y);
    return stack[0] === hit && stack.slice(1).some((node) => owns(target, node));
  };`;

const HIT_TEST_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return false;
  const rect = element.getBoundingClientRect();
  ${HIT_HELPERS}
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const hit = topHit(element, x, y);
  return Boolean(hit && (owns(element, hit) || drawnOver(element, hit, x, y)));
}`;

const PRIVATE_SELECTOR = "[data-private], [data-sensitive], [data-opengeni-private]";
/** Bounds on reading a protected field's label for an action's target. */
const LABEL_SUBTREE_READS = 16;
const LABEL_SUBTREE_NODES = 256;
/** Every element SENSITIVE_REASON_FUNCTION can find a reason for: one with an
 * attribute sensitiveFieldReason reads, a form field, or a private element. */
const SENSITIVE_CANDIDATE_SELECTOR = `[autocomplete], input, ${PRIVATE_SELECTOR}`;

/** Why one element is a password, one-time code, payment, hidden or
 * explicitly private field, or null: the shared rule (sensitiveFieldReason in
 * page-protection.ts) that observations, captures and fill verification use,
 * applied to one element in the page. */
const SENSITIVE_REASON_FUNCTION = `function(node) {
  return (${SENSITIVE_FIELD_REASON_SOURCE})(String(node.tagName || "").toLowerCase(), Object.fromEntries(Array.from(node.attributes || [], (attr) => [attr.name, attr.value])), node.isContentEditable === true);
}`;

/** Why an element's text or value must not leave the page: it is, sits in, or
 * (as a container) holds a password, one-time code, payment, hidden or
 * explicitly private field. With a range, only the descendants that range
 * touches count, for a copy of selected text. Shared by DOM reads and
 * clipboard copies, so neither can return what the other withholds. */
const PROTECTED_CONTENT_FUNCTION = `function(element, range) {
  const sensitiveReason = ${SENSITIVE_REASON_FUNCTION};
  let reason = sensitiveReason(element);
  // Shadow hosts count as ancestors: a field inside a protected component's
  // shadow root is protected too.
  const parentOf = (node) => node.parentElement || node.getRootNode()?.host || null;
  for (let ancestor = parentOf(element); !reason && ancestor; ancestor = parentOf(ancestor)) {
    reason = sensitiveReason(ancestor);
  }
  if (reason) return reason;
  // A container's text includes its sensitive descendants. Refuse the whole
  // container rather than returning their protected text through an ancestor.
  for (const node of element.querySelectorAll(${JSON.stringify(SENSITIVE_CANDIDATE_SELECTOR)})) {
    if (range && !range.intersectsNode(node)) continue;
    const found = sensitiveReason(node);
    if (found) return found;
  }
  return null;
}`;

/** The hit test after a hover's move (see revealByHover): "hit" as soon as
 * the target's centre reaches it; "unpointed" once the frame has drawn two
 * frames with nothing in it under the pointer, so the move has not reached
 * the frame (a move the frame received has applied its hover by then, even
 * where it waits for the next frame); "missed" once `windowMs` has passed
 * as well without a hit. A frame that does not draw (a hidden tab, or an
 * engine without animation frames) is tested every 50 ms. Runs in an
 * isolated world, so the page's own timers cannot hold it. */
const HOVER_HIT_TEST_FUNCTION = `async function(windowMs) {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element)) return "missed";
  ${HIT_HELPERS}
  const hits = () => {
    if (!element.isConnected) return false;
    const rect = element.getBoundingClientRect();
    const hit = topHit(element, rect.left + rect.width / 2, rect.top + rect.height / 2);
    return Boolean(hit && owns(element, hit));
  };
  const deadline = performance.now() + windowMs;
  const draws = typeof requestAnimationFrame === "function" && document.visibilityState !== "hidden";
  for (let frames = 0; ; frames += 1) {
    if (hits()) return "hit";
    if (!element.isConnected) return "missed";
    if (frames >= 2 && document.querySelector(":hover") === null) return "unpointed";
    if ((frames >= 2 || !draws) && performance.now() >= deadline) return "missed";
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
      if (draws) requestAnimationFrame(() => setTimeout(resolve, 0));
    });
  }
}`;

// Describes an element by its nearest labelled ancestor: role (or tag) and
// accessible label. Text content is read only from non-editable elements and
// bounded by code points, so a cut never splits a character; input values
// never are read, and an element that is, sits in or holds a protected
// field is described by its role or tag alone. The driver bounds the whole by bytes (coverName).
const DESCRIBE_HELPER = `
  const describe = (hit) => {
    const clean = (value) => String(value || "").replace(/\\s+/g, " ").trim();
    const head = (value, count) => {
      let kept = "";
      let taken = 0;
      for (const character of value) {
        if (taken === count) break;
        kept += character;
        taken += 1;
      }
      return kept;
    };
    let node = hit instanceof Element ? hit : hit && hit.parentElement;
    if (!(node instanceof Element)) return "another element";
    const start = node;
    const withheld = (${PROTECTED_CONTENT_FUNCTION})(start, null) !== null;
    for (let depth = 0; node instanceof Element && depth < 6; depth += 1) {
      const role = node.getAttribute("role");
      const label = withheld ? "" : clean(node.getAttribute("aria-label") || node.getAttribute("title"));
      if (role || label) {
        const kind = role || node.tagName.toLowerCase();
        return label ? kind + " " + JSON.stringify(head(label, 80)) : kind;
      }
      node = node.parentElement;
    }
    const editable = start.closest("input, textarea, select, [contenteditable]");
    const text = editable || withheld ? "" : head(clean(start.textContent), 60);
    return start.tagName.toLowerCase() + (text ? " " + JSON.stringify(text) : "");
  };`;

// Page-side helpers, after HIT_HELPERS, that let the browser say where the
// target shows. holds: the target (or something in it) is in the stack of
// elements at a point. elementsFromPoint leaves an element out where it is
// clipped away (a panel's overflow edge, clip-path, containment) or hidden,
// and keeps it, under its cover, where something covers it; the top layer,
// transforms and zoom are the browser's own. So a target missing from the
// stack at its centre is cut off there, and whatever is on top there (the
// panel beside the target's own panel) is not over it. visibleArea: the part
// of the target's box inside its window, narrowed to what every same-origin
// parent frame shows and to bounds (the page's window in this frame's
// coordinates) when the driver passes them, one pixel in from every edge so
// rounding cannot put a press beside it; null when empty. shownPoints: the
// points of a grid over that area where the target shows, nearest the middle
// of the part that shows first (that middle itself when it shows); null when
// no part shows. shutOut: the page keeps the target from taking pointer input
// from outside the target itself, so it is missing from every stack without
// being cut off: it is inert or inside an inert element, an open modal (a
// showModal() dialog, or a fullscreen element) does not hold it (including
// the modal on top at its centre, stacked over its own or inside an open
// shadow root), or its
// pointer-events: none comes from a container (a modal library setting it on
// the body). What is on top over it then covers it, as #6170 reported. A
// target that sets pointer-events: none on itself is not shut out.
const SHOWN_PART_HELPER = `
  const holds = (target, x, y) => {
    const root = target.getRootNode();
    const scope = root && typeof root.elementsFromPoint === "function" ? root : document;
    return scope.elementsFromPoint(x, y).some((node) => owns(target, node));
  };
  const shutOut = (target) => {
    for (let node = target; node instanceof Element; node = flatParent(node)) {
      if (node.hasAttribute("inert")) return true;
    }
    try {
      const modals = Array.from(target.ownerDocument.querySelectorAll(":modal"));
      if (modals.length && !modals.some((modal) => owns(modal, target))) return true;
      // The modal on top, when it does not hold the target: one stacked over
      // the target's own modal (a confirm opened from a dialog), or one in an
      // open shadow root, which the document's query does not reach. The
      // stack names only the outermost host, so first follow the hit down
      // through open shadow roots (an app component wrapping a dialog
      // component) to the element really on top.
      const box = target.getBoundingClientRect();
      const ox = box.left + box.width / 2;
      const oy = box.top + box.height / 2;
      let over = topHit(target, ox, oy);
      for (let depth = 0; depth < 32 && over instanceof Element && over.shadowRoot; depth += 1) {
        const inner = over.shadowRoot.elementsFromPoint(ox, oy)[0];
        if (!inner || inner === over) break;
        over = inner;
      }
      for (let node = over; node instanceof Element; node = flatParent(node)) {
        const modal = node.matches(":modal") ? node : node.shadowRoot?.querySelector(":modal");
        if (modal && !owns(modal, target)) return true;
      }
    } catch {}
    const view = target.ownerDocument.defaultView || window;
    if (view.getComputedStyle(target).pointerEvents !== "none") return false;
    const parent = flatParent(target);
    return parent instanceof Element && view.getComputedStyle(parent).pointerEvents === "none";
  };
  const visibleArea = (target, rect, bounds) => {
    const viewport = target.ownerDocument.documentElement;
    let left = 0;
    let top = 0;
    let right = viewport.clientWidth || innerWidth;
    let bottom = viewport.clientHeight || innerHeight;
    if (bounds) {
      left = Math.max(left, bounds.left);
      top = Math.max(top, bounds.top);
      right = Math.min(right, bounds.right);
      bottom = Math.min(bottom, bounds.bottom);
    }
    try {
      let dx = 0;
      let dy = 0;
      for (let view = target.ownerDocument.defaultView; view && view.frameElement; ) {
        const frame = view.frameElement;
        const box = frame.getBoundingClientRect();
        dx += box.left + frame.clientLeft;
        dy += box.top + frame.clientTop;
        const parent = frame.ownerDocument;
        const shownRight = parent.documentElement.clientWidth || parent.defaultView.innerWidth;
        const shownBottom = parent.documentElement.clientHeight || parent.defaultView.innerHeight;
        left = Math.max(left, -dx);
        top = Math.max(top, -dy);
        right = Math.min(right, shownRight - dx);
        bottom = Math.min(bottom, shownBottom - dy);
        view = parent.defaultView;
      }
    } catch {}
    left = Math.max(rect.left, left) + 1;
    right = Math.min(rect.right, right) - 1;
    top = Math.max(rect.top, top) + 1;
    bottom = Math.min(rect.bottom, bottom) - 1;
    return right > left && bottom > top ? { left, top, right, bottom } : null;
  };
  const shownPoints = (target, area) => {
    const steps = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1];
    const points = [];
    let box = null;
    for (const sy of steps) {
      for (const sx of steps) {
        const x = area.left + (area.right - area.left) * sx;
        const y = area.top + (area.bottom - area.top) * sy;
        if (!holds(target, x, y)) continue;
        points.push({ x, y });
        box = box
          ? {
              left: Math.min(box.left, x),
              top: Math.min(box.top, y),
              right: Math.max(box.right, x),
              bottom: Math.max(box.bottom, y),
            }
          : { left: x, top: y, right: x, bottom: y };
      }
    }
    if (!box) return null;
    // The grid only brackets each edge of the part that shows (a long row
    // cut off at a narrow panel can show in one column of it): bisect each
    // edge along the middle line to within a fraction of a pixel.
    const edge = (inside, outside, at) => {
      for (let step = 0; step < 8; step += 1) {
        const half = (inside + outside) / 2;
        if (at(half)) inside = half;
        else outside = half;
      }
      return inside;
    };
    const stepX = (area.right - area.left) / (steps.length - 1);
    const stepY = (area.bottom - area.top) / (steps.length - 1);
    const lineY = (box.top + box.bottom) / 2;
    if (holds(target, box.left, lineY) && holds(target, box.right, lineY)) {
      const across = (x) => holds(target, x, lineY);
      if (box.left > area.left) box.left = edge(box.left, Math.max(area.left, box.left - stepX), across);
      if (box.right < area.right) box.right = edge(box.right, Math.min(area.right, box.right + stepX), across);
    }
    const lineX = (box.left + box.right) / 2;
    if (holds(target, lineX, box.top) && holds(target, lineX, box.bottom)) {
      const down = (y) => holds(target, lineX, y);
      if (box.top > area.top) box.top = edge(box.top, Math.max(area.top, box.top - stepY), down);
      if (box.bottom < area.bottom) box.bottom = edge(box.bottom, Math.min(area.bottom, box.bottom + stepY), down);
    }
    const mx = (box.left + box.right) / 2;
    const my = (box.top + box.bottom) / 2;
    points.sort((a, b) => (a.x - mx) ** 2 + (a.y - my) ** 2 - ((b.x - mx) ** 2 + (b.y - my) ** 2));
    if (holds(target, mx, my)) points.unshift({ x: mx, y: my });
    return points;
  };`;

// Describes the element on top at the target's centre, over the target, or
// null when nothing else is there. When the target does not show at its
// centre (cut off at a panel's edge, or outside the window), describes what
// is on top at the middle of the part that shows instead, as { shown }. bounds
// as for VISIBLE_PART_FUNCTION.
const COVER_DESCRIPTION_FUNCTION = `function(bounds) {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return null;
  const rect = element.getBoundingClientRect();
  ${HIT_HELPERS}
  ${DESCRIBE_HELPER}
  ${SHOWN_PART_HELPER}
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const hit = topHit(element, cx, cy);
  if (hit && owns(element, hit)) return null;
  if (hit && !owns(hit, element) && (holds(element, cx, cy) || shutOut(element))) {
    return describe(hit);
  }
  if (rect.width <= 0 || rect.height <= 0) return null;
  const area = visibleArea(element, rect, bounds);
  const points = area && shownPoints(element, area);
  if (!points) return null;
  const over = topHit(element, points[0].x, points[0].y);
  if (!over || owns(element, over) || owns(over, element)) return null;
  return { shown: describe(over) };
}`;

const NESTED_CONTROL_NAME_BYTES = 160;

/** A cover's description as the page reported it (`kind "label"`), at most
 * COVER_NAME_BYTES of UTF-8: cut on a code-point boundary and ending in an
 * ellipsis when cut, inside the closing quote when the cut falls in the
 * label. */
const COVER_NAME_BYTES = 160;
function coverName(value: string): string {
  const bytes = (text: string) => Buffer.byteLength(text, "utf8");
  if (bytes(value) <= COVER_NAME_BYTES) return value;
  const quote = value.indexOf(' "');
  const tail = (kept: string) => (quote >= 0 && kept.length > quote + 1 ? '…"' : "…");
  let kept = "";
  for (const character of value) {
    const next = kept + character;
    if (bytes(next + tail(next)) > COVER_NAME_BYTES) break;
    kept = next;
  }
  // A cut between a backslash and the character it escapes drops the
  // backslash, so the quote still closes.
  const escapes = /\\+$/.exec(kept)?.[0].length ?? 0;
  if (quote >= 0 && escapes % 2 === 1) kept = kept.slice(0, -1);
  return kept + tail(kept);
}

/** `kind "label"` for a nested control the page reported, at most
 * NESTED_CONTROL_NAME_BYTES of UTF-8: the label is cut on a code-point
 * boundary and ends in an ellipsis when cut; the quote always closes. */
function nestedControlName(reported: Record<string, unknown>): string {
  const bytes = (value: string) => Buffer.byteLength(value, "utf8");
  const kind =
    typeof reported.kind === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(reported.kind)
      ? reported.kind
      : "control";
  const label = typeof reported.label === "string" ? reported.label : "";
  if (!label) return kind;
  const quoted = (text: string) => `${kind} ${JSON.stringify(text)}`;
  const whole = quoted(label);
  if (reported.cut !== true && bytes(whole) <= NESTED_CONTROL_NAME_BYTES) return whole;
  let kept = "";
  for (const character of label) {
    if (bytes(quoted(`${kept}${character}…`)) > NESTED_CONTROL_NAME_BYTES) break;
    kept += character;
  }
  return quoted(`${kept}…`);
}

// A point on the part of the target that shows, as its offset from the
// target's border box (with that box's size, which can be empty), that
// reaches the target itself, nearest the middle of that part. A
// point whose hit lies in a separate control nested in the target (a card's
// own Delete button) does not count: when only such controls show, returns
// { nested } naming the first. Null when no point qualifies, or when the
// target is covered: something else is on top over it at its centre, or,
// when it does not show at its centre, at the middle of the part that shows.
// The window is narrowed as visibleArea says.
const VISIBLE_PART_FUNCTION = `function(bounds) {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return null;
  const rect = element.getBoundingClientRect();
  ${HIT_HELPERS}
  ${SHOWN_PART_HELPER}
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const centre = topHit(element, cx, cy);
  // Something else on top at the centre, where the target shows under it or
  // the page shuts it out (behind a modal), covers it. Where the target does
  // not show at its centre (a row running past its side panel's edge, with
  // the next panel on top there), what is on top there is not over it.
  if (centre && !owns(centre, element) && (holds(element, cx, cy) || shutOut(element))) {
    return null;
  }
  const shown = (box) => {
    if (box.width <= 0 || box.height <= 0) return null;
    const area = visibleArea(element, box, bounds);
    return area && shownPoints(element, area);
  };
  let points = shown(rect);
  // Where its own box shows nothing, the target's content can still show
  // outside that box, which is where a person clicks it: a link whose text
  // is positioned elsewhere, or whose box does not grow to hold its floated
  // children (no box at all). Only boxes that reach past its own are new.
  // Bounded, so a large element (a whole list or table) is not measured
  // descendant by descendant. A subtree that is not rendered (a closed
  // submenu) is skipped whole and does not count toward the bound.
  if (!points) {
    const outside = (box) =>
      box.left < rect.left || box.top < rect.top || box.right > rect.right || box.bottom > rect.bottom;
    // The element after node in document order, within the target; past
    // node's own descendants when they are skipped.
    const following = (node, descend) => {
      if (descend && node.firstElementChild) return node.firstElementChild;
      for (let at = node; at && at !== element; at = at.parentElement) {
        if (at.nextElementSibling) return at.nextElementSibling;
      }
      return null;
    };
    let descendant = element.firstElementChild;
    let tried = 0;
    for (let visited = 0; descendant && visited < 500 && tried < 50 && !points; visited += 1) {
      const unrendered =
        descendant.getClientRects().length === 0 && getComputedStyle(descendant).display === "none";
      const box = descendant.getBoundingClientRect();
      if (!unrendered && box.width > 0 && box.height > 0 && outside(box)) {
        tried += 1;
        points = shown(box);
      }
      descendant = following(descendant, !unrendered);
    }
  }
  if (!points) return null;
  // What is on top at the middle of the part that shows covers the target
  // there, as at its centre.
  const middle = topHit(element, points[0].x, points[0].y);
  if (middle && !owns(element, middle) && !owns(middle, element)) return null;
  const controlRoles = new Set([
    "button", "checkbox", "combobox", "link", "listbox", "menuitem", "menuitemcheckbox",
    "menuitemradio", "option", "radio", "searchbox", "slider", "spinbutton", "switch", "tab",
    "textbox", "treeitem",
  ]);
  const isControl = (node) => {
    if (!(node instanceof Element)) return false;
    const roles = String(node.getAttribute("role") || "").trim().split(/\\s+/);
    if (roles.some((role) => controlRoles.has(role))) return true;
    const tag = node.localName;
    if (["button", "select", "textarea", "summary", "label"].includes(tag)) return true;
    if (tag === "input") return node.type !== "hidden";
    if ((tag === "a" || tag === "area") && node.hasAttribute("href")) return true;
    if (node.hasAttribute("tabindex") && node.tabIndex >= 0) return true;
    const editable = node.getAttribute("contenteditable");
    return editable !== null && editable !== "false";
  };
  // The nearest control between the hit and the target, or null.
  const nestedControl = (hit) => {
    for (let node = hit; node && node !== element; node = flatParent(node)) {
      if (isControl(node)) return node;
    }
    return null;
  };
  // The control's matched role (or tag) and its label; the driver bounds
  // and quotes them.
  const name = (control) => {
    const clean = (value) => String(value || "").replace(/\\s+/g, " ").trim();
    const roles = String(control.getAttribute("role") || "").trim().split(/\\s+/);
    const kind = roles.find((role) => controlRoles.has(role)) || control.localName;
    const editable = control.matches("input, textarea, select, [contenteditable]");
    // A protected field keeps its label; other protected text is withheld.
    const withheld = (${PROTECTED_CONTENT_FUNCTION})(control, null) !== null;
    const label = Array.from(
      clean(
        withheld && !editable
          ? ""
          : control.getAttribute("aria-label") ||
              control.getAttribute("title") ||
              (editable ? "" : control.textContent),
      ),
    );
    return { kind, label: label.slice(0, 200).join(""), cut: label.length > 200 };
  };
  // Nearest the middle of the part that shows first: away from its edges,
  // whose exact position hit testing and the box model can round apart.
  let nested = null;
  for (const point of points) {
    const hit = topHit(element, point.x, point.y);
    if (!hit || !owns(element, hit)) continue;
    const control = nestedControl(hit);
    if (control) {
      nested = nested ?? control;
      continue;
    }
    return { x: point.x - rect.left, y: point.y - rect.top, width: rect.width, height: rect.height };
  }
  return nested ? { nested: name(nested) } : null;
}`;

// Why a target that nothing else covers takes no pointer input:
// "pointer-events" (pointer-events: none on it or inherited from a container),
// "outside" (nothing is at its centre, which is outside the window),
// "clipped" (its own container is on top at its centre: clipped by an
// overflow edge or hidden there), "cut-off" (it does not show at its centre,
// clipped away there by a panel or container that holds it, and something
// beside that container is on top), or null.
const UNREACHABLE_REASON_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return null;
  ${HIT_HELPERS}
  ${SHOWN_PART_HELPER}
  if (getComputedStyle(element).pointerEvents === "none") return "pointer-events";
  const rect = element.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const hit = topHit(element, cx, cy);
  if (!hit) return "outside";
  if (!owns(element, hit) && owns(hit, element)) return "clipped";
  if (owns(element, hit) || holds(element, cx, cy)) return null;
  // Hidden (visibility: hidden) or shut out (behind a modal) is missing from
  // the stack too, but not cut off.
  if (shutOut(element)) return null;
  if (typeof element.checkVisibility === "function" && !element.checkVisibility({ visibilityProperty: true })) return null;
  return "cut-off";
}`;

// Guards one pointer click on the target. Hit-testing happens before input is
// sent, and the page can still move something over the target in between: a
// popover following its anchor after a scroll, or a card the pointer's arrival
// opens. Capture listeners on the target's window see each press first; one
// that would reach anything other than the target (or its descendants) is
// cancelled and stopped there, as are the release and clicks that follow it,
// and the guard records what was in the way. Releases and clicks are not
// judged by their own target: pointer capture can retarget a release, and a
// label forwards its click to its control.
// Returns the guard object; its settle() removes the listeners and
// reports what was held back. A guard that is never settled (a JavaScript
// dialog interrupted the click) disarms itself a few seconds after the page
// has handled the pointer's move, or after the press. However long the page
// takes to handle that move (a page busy on the pointer's arrival) the guard
// stays armed through it, and a press without a move waits up to a limit; one
// that runs out before its press settles as "lapsed", and one that saw no
// press at all (the browser dropped it, or it went to another document) as
// "unpressed", so neither click is counted as delivered. A press the page
// stopped before the guard saw it (a window listener added before the guard)
// still counts as seen, and as reaching the target, once the click it makes
// lands on the target.
const HIT_TARGET_GUARD_WORLD = "opengeni-hit-target-guard";
/** How long a click's guard waits for its press: longer than the input
 * commands of one click can take (each is bounded at 30 s). */
const HIT_TARGET_GUARD_UNPRESSED_LIMIT_MS = 60_000;
/** How long a click's guard stays armed once the page has handled the
 * pointer's move, or the press. */
const HIT_TARGET_GUARD_ARMED_MS = 5_000;
const HIT_TARGET_VERDICT_BINDING = "__opengeniHitTargetVerdict";

/** One click's guard: its object in the page, and the verdicts it reported
 * for each press as it happened (null: the press reached the target; else
 * what it landed on instead, and whether it fell outside the target's own
 * box). `reported` is false when the guard runs where it cannot report (no
 * isolated world), so only its readback counts. */
interface HitTargetGuard {
  objectId: string;
  reported: boolean;
  verdicts: Array<HitTargetVerdict | null>;
  stopReports: () => void;
}

/** A press the guard held back: what took it, and whether the target had
 * moved away from the press point (rather than being covered there). */
interface HitTargetVerdict {
  name: string;
  moved: boolean;
}

function hitTargetVerdict(value: unknown): HitTargetVerdict | null {
  if (!isRecord(value) || typeof value.name !== "string") return null;
  return { name: value.name, moved: value.moved === true };
}

const HIT_TARGET_GUARD_FUNCTION = `function(token) {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return null;
  const view = element.ownerDocument && element.ownerDocument.defaultView;
  if (!view) return null;
  ${HIT_HELPERS}
  ${DESCRIBE_HELPER}
  const report = globalThis.${HIT_TARGET_VERDICT_BINDING};
  // The target's own markup and its parent's text, as found: a copy must
  // match both, so a re-render that shifted other data into the target's
  // place (the next item's button, a row now showing another invoice) does
  // not pass for it.
  const markup = (node) => String(node.outerHTML || "");
  const text = (node) => String(node.textContent || "");
  const original = markup(element);
  const parent = element.parentElement;
  const parentText = parent ? text(parent) : "";
  const position = parent ? Array.prototype.indexOf.call(parent.children, element) : -1;
  const reaches = (hit, event) => {
    if (hit instanceof Node && owns(element, hit)) return true;
    // A container of the target drawing its own layer over it there.
    if (element.isConnected && drawnOver(element, hit, event.clientX, event.clientY)) return true;
    // Seen from outside a closed shadow root, a press on the target is
    // retargeted to that root's host.
    if (
      hit instanceof Element &&
      hit.shadowRoot === null &&
      owns(hit, element) &&
      element.getRootNode() !== hit.getRootNode()
    )
      return true;
    // The page re-rendered the target since it was found, replacing it with
    // a copy in the same place of the same parent: the press reaches the
    // copy, as it would a person's. A lookalike elsewhere (the next row's
    // identical button once this row is removed) is not the target.
    if (!element.isConnected && parent && parent.isConnected && text(parent) === parentText) {
      const copy = parent.children[position];
      if (copy && markup(copy) === original && hit instanceof Node && owns(copy, hit)) return true;
    }
    return false;
  };
  const presses = ["pointerdown", "mousedown"];
  const followers = ["pointerup", "mouseup", "click", "dblclick", "auxclick", "contextmenu"];
  // Whether a press at the event's point fell outside every box of the
  // target as laid out now. A target that is gone (re-rendered, removed or
  // hidden) has no box to judge by, so it does not count as moved.
  const movedAway = (event) => {
    if (!element.isConnected) return false;
    const rects = element.getClientRects();
    if (rects.length === 0) return false;
    const x = event.clientX;
    const y = event.clientY;
    for (const rect of rects) {
      if (x >= rect.left - 1 && x <= rect.right + 1 && y >= rect.top - 1 && y <= rect.bottom + 1) return false;
    }
    return true;
  };
  const types = [...presses, ...followers];
  const guard = { blocked: null, lapsed: false };
  let pressed = false;
  let expiresAt = Date.now() + ${HIT_TARGET_GUARD_UNPRESSED_LIMIT_MS};
  let pointerDowns = 0;
  let landedClicks = 0;
  // Once the page has handled the pointer's move (its listeners for the
  // move, and the tasks they queued right away), the press is due: from
  // then on the guard waits only the usual few seconds, so a click a
  // JavaScript dialog interrupted before its press does not hold back the
  // person's own presses for long.
  const moves = ["pointermove", "mousemove"];
  let moveSeen = false;
  const moveListener = (event) => {
    if (!event.isTrusted || moveSeen || pressed) return;
    moveSeen = true;
    setTimeout(() => setTimeout(() => {
      if (!pressed) expiresAt = Math.min(expiresAt, Date.now() + ${HIT_TARGET_GUARD_ARMED_MS});
    }, 0), 0);
  };
  const press = () => {
    if (pressed) return;
    pressed = true;
    expiresAt = Date.now() + ${HIT_TARGET_GUARD_ARMED_MS};
  };
  const listener = (event) => {
    if (Date.now() > expiresAt) {
      if (!pressed) guard.lapsed = true;
      guard.settle();
      return;
    }
    if (!event.isTrusted) return;
    if (presses.includes(event.type)) {
      press();
      if (event.type === "pointerdown") pointerDowns += 1;
      const hit = event.composedPath()[0];
      // Only a click's first press is judged: a double-click's second press
      // lands where the first one's effect left the page (a row the first
      // click turned into an editor), as a person's does.
      const onTarget = pointerDowns > 1 || reaches(hit, event);
      // A press outside the target's own box means the target moved away
      // from the point it was aimed at; inside it, something covers it.
      const verdict = onTarget ? null : { name: describe(hit), moved: movedAway(event) };
      // One report per physical press, before any page listener after this
      // one can replace the document.
      if (event.type === "pointerdown" && typeof report === "function") {
        report(JSON.stringify({ token, blocked: verdict }));
      }
      if (onTarget && guard.blocked === null) return;
      if (guard.blocked === null) guard.blocked = verdict;
    } else if (guard.blocked === null) {
      // A click on the target shows that its press landed there, even when
      // the page stopped that press before this guard could see it.
      if (
        (event.type === "click" || event.type === "auxclick") &&
        reaches(event.composedPath()[0], event)
      ) {
        landedClicks += 1;
        if (pointerDowns < landedClicks) {
          press();
          pointerDowns = landedClicks;
          if (typeof report === "function") report(JSON.stringify({ token, blocked: null }));
        }
      }
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  for (const type of types) view.addEventListener(type, listener, true);
  for (const type of moves) view.addEventListener(type, moveListener, true);
  guard.settle = () => {
    for (const type of types) view.removeEventListener(type, listener, true);
    for (const type of moves) view.removeEventListener(type, moveListener, true);
    if (guard.blocked !== null) return guard.blocked;
    if (guard.lapsed) return "lapsed";
    return pressed ? null : "unpressed";
  };
  return guard;
}`;

// Chromium's replies when a remote object's execution context is gone: the
// document that held the click guard was replaced or detached.
/** A fill's read-back found its field's document gone: the input navigated
 * the page or replaced the document. */
const FILLED_DOCUMENT_GONE =
  /Cannot find context with specified id|Could not find object with given id|Execution context was destroyed|Inspected target navigated or closed|Node with given id does not belong to the document|No node with given id found/i;
const GUARD_DOCUMENT_GONE =
  /Cannot find context with specified id|Could not find object with given id|Execution context was destroyed|Inspected target navigated or closed/i;

// Resolves after the page has rendered two more frames, so layout that reacts
// to a scroll (scroll listeners, anchored popovers) has caught up. Bounded,
// because a hidden tab may not render frames at all.
const SETTLE_FRAMES_FUNCTION = `function() {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 100);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve(true);
    }));
  });
}`;

/** After the driver's own scroll, a pointer action's target counts as
 * settled once its box has not changed for this long: the page's scroll
 * listeners, the frame callbacks and short timers they schedule (a header
 * that shrinks once the page scrolls, often debounced), have run. */
const SCROLL_QUIET_MS = 150;
/** The longest that wait lasts while the page draws frames and the target
 * keeps moving (an endless animation). */
const SCROLL_SETTLE_LIMIT_MS = 600;
/** The longest it lasts in all: a busy browser can take this long to draw
 * the two frames after the scroll in which the page reacts to it. Both are
 * within the action's dispatch allowance. */
const SCROLL_SETTLE_MAX_MS = 1_500;
/** How much longer the driver waits for the page's own answer at that limit
 * before it goes on regardless. */
const SCROLL_SETTLE_SLACK_MS = 100;

// Resolves true once the target's box has stayed the same for quietMs over
// at least two drawn frames, and false while it still moves at limitMs. The
// quiet time counts from the first frame, which is when the page's scroll
// listeners run, and the wait sees at least two frames (the listeners' own,
// and the next, for what they deferred to it) unless maxMs passes first, so
// a busy browser's slow frames do not count as quiet. A hidden page, which
// draws no frames, resolves true at once.
const STEADY_BOX_FUNCTION = `function(quietMs, limitMs, maxMs) {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return true;
  if (document.visibilityState === "hidden") return true;
  const box = () => {
    const rect = element.getBoundingClientRect();
    return [rect.left, rect.top, rect.width, rect.height].map((value) => Math.round(value * 4)).join();
  };
  return new Promise((resolve) => {
    const start = performance.now();
    let last = box();
    let changedAt = null;
    let frames = 0;
    setTimeout(() => frames >= 2 && resolve(false), limitMs);
    setTimeout(() => resolve(false), maxMs);
    const next = () =>
      requestAnimationFrame(() => {
        const now = performance.now();
        const current = box();
        if (changedAt === null || current !== last) changedAt = now;
        last = current;
        frames += 1;
        if (frames >= 2 && now - changedAt >= quietMs) resolve(true);
        else if ((frames >= 2 && now - start >= limitMs) || now - start >= maxMs) resolve(false);
        else next();
      });
    next();
  });
}`;

// Whether pointer input at the target's centre falls through it to one of its
// own ancestors: the target (or a wrapper) is pointer-transparent there, as a
// hover-revealed control is before the pointer arrives, rather than covered.
const POINTER_TRANSPARENT_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  ${HIT_HELPERS}
  const hit = topHit(element, rect.left + rect.width / 2, rect.top + rect.height / 2);
  return Boolean(hit && !owns(element, hit) && owns(hit, element));
}`;

// Whether the element at the target's centre belongs to a sticky element, or
// to a fixed one smaller than the viewport, i.e. a bar that scrolling can
// move the target out from under.
const STICKY_COVER_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return false;
  const rect = element.getBoundingClientRect();
  ${HIT_HELPERS}
  let node = topHit(element, rect.left + rect.width / 2, rect.top + rect.height / 2);
  if (!node || owns(element, node)) return false;
  while (node instanceof Element) {
    const position = getComputedStyle(node).position;
    if (position === "sticky") return true;
    if (position === "fixed") {
      const box = node.getBoundingClientRect();
      // The layout viewport excludes visible scrollbars, which a fixed layer
      // over the whole page does not cover.
      const viewport = document.scrollingElement || document.documentElement;
      const width = viewport.clientWidth || innerWidth;
      const height = viewport.clientHeight || innerHeight;
      return !(box.left <= 0 && box.top <= 0 && box.right >= width && box.bottom >= height);
    }
    const parentRoot = node.getRootNode();
    node = node.parentElement ?? (parentRoot instanceof ShadowRoot ? parentRoot.host : null);
  }
  return false;
}`;

// Resolves true once nothing covers the target's centre, waiting only while
// what covers it (or a box around that) is still animating: a dialog fading
// out after its close button was pressed, a toast or menu sliding away. A
// cover with no running animation is not waited for. Polled on timers, not
// frames, since a hidden tab may not render frames.
const ANIMATING_COVER_CLEARS_FUNCTION = `function(limitMs) {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return false;
  ${HIT_HELPERS}
  const animating = (node) => {
    if (typeof document.getAnimations !== "function") return false;
    const targets = new Set();
    for (const animation of document.getAnimations()) {
      if (animation.playState !== "running" && !animation.pending) continue;
      const target = animation.effect && animation.effect.target;
      if (target) targets.add(target);
    }
    for (let current = node; current instanceof Element; ) {
      if (targets.has(current)) return true;
      const parentRoot = current.getRootNode();
      current = current.parentElement ?? (parentRoot instanceof ShadowRoot ? parentRoot.host : null);
    }
    return false;
  };
  const start = performance.now();
  return new Promise((resolve) => {
    const check = () => {
      if (!element.isConnected) return resolve(false);
      const rect = element.getBoundingClientRect();
      const hit = topHit(element, rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (hit && owns(element, hit)) return resolve(true);
      if (!hit || !animating(hit) || performance.now() - start >= limitMs) return resolve(false);
      setTimeout(check, 50);
    };
    check();
  });
}`;

/** How long a click waits for a cover that is animating away. */
const ANIMATING_COVER_WAIT_MS = 1_500;

const SCROLL_INTO_VIEW_FUNCTION = `function(alignment) {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element)) return false;
  element.scrollIntoView({ block: alignment, inline: alignment, behavior: "instant" });
  return true;
}`;

const VISIBLE_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return false;
  const style = getComputedStyle(element);
  const rect = element.getBoundingClientRect();
  return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
}`;

/** Why check refuses a target that is no checkbox, switch or radio button,
 * and what does work on it. */
const NOT_CHECKABLE_MESSAGE =
  "browser locator is not a checkbox, switch or radio button; to toggle something else, click it and then look at it";

/** Finds the checkable control a node stands for, as `checkable(this)`, and
 * reads a control's own state, as `stateOf(element)`. A control is a native
 * checkbox or radio (or an element with a boolean checked property), or an
 * element with an ARIA checkable role in its role list, any case. Its state
 * is true, false, or "mixed" for an indeterminate checkbox or aria-checked
 * "mixed" (any case); any other aria-checked counts as false. `kind` names
 * it for a person, and `disabled` is a native or aria-disabled refusal on it
 * or a box around it. A node stands for the control it is or is inside (the
 * box's text or icon), up to the nearest label: a label, or a node in one,
 * stands for the control its for= names, else for the one control it holds
 * (a component library's label that wraps a box drawn with an ARIA role, or
 * a hidden input), and only when a click on the label goes to that control.
 * A label holding more than one control, or none, stands for none. */
const CHECKABLE_HELPERS = `
  const checkableRoles = ["checkbox", "switch", "radio", "menuitemcheckbox", "menuitemradio"];
  const stateOf = (element) => {
    if (!(element instanceof Element)) return null;
    const disabled = element.matches(":disabled") || element.closest('[aria-disabled="true" i]') !== null;
    const roles = (element.getAttribute("role") || "").trim().toLowerCase().split(/\\s+/);
    const role = roles.find((candidate) => checkableRoles.includes(candidate));
    if (element instanceof HTMLInputElement) {
      if (element.type !== "checkbox" && element.type !== "radio") return null;
      const radio = element.type === "radio";
      return {
        checked: !radio && element.indeterminate ? "mixed" : element.checked,
        radio,
        kind: radio ? "radio button" : role === "switch" ? "switch" : "checkbox",
        disabled,
      };
    }
    if (typeof element.checked === "boolean") {
      const radio = element.getAttribute("type") === "radio";
      return {
        checked: element.indeterminate === true ? "mixed" : element.checked,
        radio,
        kind: radio ? "radio button" : role === "switch" ? "switch" : "checkbox",
        disabled,
      };
    }
    if (!role) return null;
    const value = (element.getAttribute("aria-checked") || "").trim().toLowerCase();
    const radio = role === "radio" || role === "menuitemradio";
    return {
      checked: value === "true" ? true : value === "mixed" && !radio ? "mixed" : false,
      radio,
      kind: radio ? "radio button" : role === "switch" ? "switch" : "checkbox",
      disabled,
    };
  };
  const labelControl = (label) => {
    if (label.hasAttribute("for")) return label.control && stateOf(label.control) ? label.control : null;
    const held = Array.from(label.querySelectorAll("*")).filter(
      (element) => stateOf(element) && !element.closest('[aria-hidden="true"]'),
    );
    if (held.length !== 1) return null;
    // A click on the label goes to its first form control; one that is not
    // the box would take it.
    return !label.control || label.control === held[0] ? held[0] : null;
  };
  const checkable = (node) => {
    const start = node instanceof Element ? node : node && node.parentElement;
    if (!(start instanceof Element)) return null;
    for (let element = start; element; element = element.parentElement) {
      if (stateOf(element)) return element;
      if (element instanceof HTMLInputElement) return null;
      if (element instanceof HTMLLabelElement) return labelControl(element);
    }
    return null;
  };`;

/** The state of the checkable control a node stands for (see
 * CHECKABLE_HELPERS), or null for anything else. `radio` marks a control
 * that is turned off only by choosing another option, and `connected`
 * whether the page still shows it rather than one it put in its place. */
const CHECKED_FUNCTION = `function() {${CHECKABLE_HELPERS}
  const element = checkable(this);
  const state = element && stateOf(element);
  return state ? { ...state, connected: element.isConnected } : null;
}`;

/** The checkable control a node stands for (see CHECKABLE_HELPERS), or null. */
const CHECKABLE_FUNCTION = `function() {${CHECKABLE_HELPERS}
  return checkable(this);
}`;

/** Where check clicks for the control a node stands for (see
 * CHECKABLE_HELPERS), or null: the control itself, unless it is a native
 * input a person cannot see or reach (not rendered, hidden, clipped to
 * nothing, or placed off the page where no scroll reaches it, as a box a
 * label draws instead), which is clicked through its label as a person does:
 * at the located part of the label, else at a label on the page. */
const CHECK_CLICK_FUNCTION = `function() {${CHECKABLE_HELPERS}
  const control = checkable(this);
  if (!control) return null;
  if (!(control instanceof HTMLInputElement) || !control.labels) return control;
  const style = getComputedStyle(control);
  const box = control.getBoundingClientRect();
  const offPage = box.right + window.scrollX <= 0 || box.bottom + window.scrollY <= 0;
  const reachable = control.getClientRects().length > 0 && style.visibility === "visible" &&
    box.width > 1 && box.height > 1 && (style.clip === "auto" || style.clip === "") &&
    style.clipPath === "none" && !offPage;
  if (reachable) return control;
  const start = this instanceof Element ? this : this.parentElement;
  const labels = Array.from(control.labels);
  const own = labels.find((label) => label.contains(start));
  if (own) return start === control ? own : start;
  return labels.find((label) => label.getClientRects().length > 0 &&
    getComputedStyle(label).visibility === "visible") || control;
}`;

/** For a native input in view, what of its own label is on top of it at its
 * center (a box the label draws over it), or null when the input itself, or
 * anything not in one of its labels, is there. */
const CHECK_COVERING_LABEL_FUNCTION = `function() {
  if (!(this instanceof HTMLInputElement) || !this.labels || this.labels.length === 0) return null;
  const box = this.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return null;
  const root = this.getRootNode();
  const hit = (typeof root.elementFromPoint === "function" ? root : document).elementFromPoint(
    box.left + box.width / 2, box.top + box.height / 2);
  if (!hit || hit === this || this.contains(hit)) return null;
  return Array.from(this.labels).some((label) => label.contains(hit)) ? hit : null;
}`;

/** Whether a form control takes no pointer input itself (pointer-events:
 * none) but has a label that does. A disabled control keeps its refusal. */
const POINTER_LABELLED_FUNCTION = `function() {
  return this instanceof HTMLElement && !!this.labels && this.labels.length > 0 &&
    !this.matches(":disabled") && getComputedStyle(this).pointerEvents === "none" &&
    Array.from(this.labels).some((label) => label.getClientRects().length > 0 && getComputedStyle(label).pointerEvents !== "none");
}`;

/** What inside a label takes a click on it instead of the label's control. */
const LABEL_INTERACTIVE_SELECTOR =
  'a[href], area[href], button, input, select, textarea, summary, iframe, object, embed, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"]), [role=link], [role=button], [role=checkbox], [role=switch], [role=radio], [role=menuitem], [role=tab], [role=option], [role=combobox], [role=textbox], [role=slider]';

/** For a control that takes no pointer input, the part of its label a person
 * clicks instead, or null: the box the label draws over the control, else the
 * label itself, and only when a click at its center lands on the label's own
 * plain content. A link, button, field or other control inside the label
 * would take that click instead, so then there is none. Run with the control
 * in view. */
const POINTER_LABEL_FUNCTION = `function() {
  if (!(this instanceof HTMLElement) || !this.labels) return null;
  const interactive = ${JSON.stringify(LABEL_INTERACTIVE_SELECTOR)};
  const center = (element) => {
    const box = element.getBoundingClientRect();
    return [box.left + box.width / 2, box.top + box.height / 2];
  };
  // What a click at the point reaches, when it is the label or plain content of it.
  const plainAt = (label, [x, y]) => {
    const root = label.getRootNode();
    const hit = (typeof root.elementFromPoint === "function" ? root : document).elementFromPoint(x, y);
    if (!hit || !label.contains(hit)) return null;
    for (let node = hit; node && node !== label; node = node.parentElement) {
      if (node.matches(interactive)) return null;
    }
    return hit;
  };
  for (const label of this.labels) {
    if (label.getClientRects().length === 0 || getComputedStyle(label).pointerEvents === "none") continue;
    const drawn = plainAt(label, center(this));
    for (const candidate of [drawn, label]) {
      const hit = candidate && plainAt(label, center(candidate));
      if (hit && candidate.contains(hit)) return candidate;
    }
  }
  return null;
}`;

/** Whether a click at the center of a part of a label (or the label) lands
 * on the label's own content rather than a link or other control in it.
 * Run with the part in view. */
const CHECK_LABEL_SPOT_FUNCTION = `function() {
  const interactive = ${JSON.stringify(LABEL_INTERACTIVE_SELECTOR)};
  const part = this instanceof Element ? this : this.parentElement;
  const label = part && part.closest("label");
  if (!label) return false;
  const box = part.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return false;
  const root = part.getRootNode();
  const hit = (typeof root.elementFromPoint === "function" ? root : document).elementFromPoint(
    box.left + box.width / 2, box.top + box.height / 2);
  if (!hit || !label.contains(hit)) return false;
  for (let node = hit; node && node !== label; node = node.parentElement) {
    if (node.matches(interactive)) return false;
  }
  return true;
}`;

/** Disabled natively (including inside a disabled fieldset) or with aria-disabled. */
const NODE_DISABLED_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element)) return false;
  return element.matches(":disabled") || element.closest('[aria-disabled="true"]') !== null;
}`;

const SELECT_OPTIONS_FUNCTION = `function(values) {
  if (!(this instanceof HTMLSelectElement) || this.matches(":disabled")) return false;
  const selected = new Set(values.map(String));
  const choices = Array.from(this.options).filter(option => selected.has(option.value) || selected.has(option.label));
  if (values.some(value => !choices.some(option => option.value === String(value) || option.label === String(value)))) return false;
  if ((!this.multiple && choices.length > 1) || choices.some(option => !option.selected && (option.disabled || option.closest("optgroup[disabled]")))) return false;
  for (const option of this.options) option.selected = selected.has(option.value) || selected.has(option.label);
  this.dispatchEvent(new Event("input", { bubbles: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}`;

// Whether the option (this) is hidden from a dropdown's list, which never
// shows it: hidden itself or by its group, by attribute or by style.
const HIDDEN_OPTION_SOURCE = `[this, this.parentElement instanceof HTMLOptGroupElement ? this.parentElement : null].some((element) => element !== null && (element.hidden || getComputedStyle(element).display === "none"))`;

// What a click on an option of a native dropdown (whose options are never
// laid out on the page) does, read without changing anything: kind
// "choosable", "selected" when it is already chosen, "unavailable" when it is
// disabled or hidden, or "other" for anything else (including an option a
// pointer can reach); open says whether the dropdown's list is showing.
const DROPDOWN_OPTION_FUNCTION = `function() {
  if (!(this instanceof HTMLOptionElement) || this.getClientRects().length > 0) return { kind: "other" };
  const select = this.closest("select");
  if (!(select instanceof HTMLSelectElement) || select.multiple || select.getClientRects().length === 0) return { kind: "other" };
  let open = false;
  try { open = select.matches(":open"); } catch {}
  if (select.matches(":disabled") || this.matches(":disabled") || ${HIDDEN_OPTION_SOURCE}) return { kind: "unavailable", open };
  return { kind: this.selected ? "selected" : "choosable", open };
}`;

// Chooses that option, as the browser does when a person picks it from the
// list; false, before any change, when it cannot be chosen.
const CHOOSE_DROPDOWN_OPTION_FUNCTION = `function() {
  const select = this instanceof HTMLOptionElement ? this.closest("select") : null;
  if (!(select instanceof HTMLSelectElement) || select.matches(":disabled") || this.matches(":disabled") || ${HIDDEN_OPTION_SOURCE}) return false;
  if (this.selected) return true;
  this.selected = true;
  select.dispatchEvent(new Event("input", { bubbles: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}`;

/** How long select waits for a custom popup's option to show after opening it. */
const POPUP_OPTION_WAIT_MS = 2_000;

// A custom popup control's options: the elements its aria-controls or
// aria-owns name (or the listbox itself), else every option in the document.
// Labels are the accessible label or collapsed text.
const POPUP_SOURCE = `
  const popupLabel = (element) => {
    const label = element.getAttribute("aria-label");
    return String(label && label.trim() ? label : element.textContent || "").replace(/\\s+/g, " ").trim();
  };
  const popupRoots = (control) => {
    if (String(control.getAttribute("role") || "").toLowerCase() === "listbox") return { roots: [control], explicit: true };
    const root = control.getRootNode();
    const lookup = (id) => (typeof root.getElementById === "function" && root.getElementById(id)) || control.ownerDocument.getElementById(id);
    const ids = [control.getAttribute("aria-controls"), control.getAttribute("aria-owns")].join(" ").split(/\\s+/).filter(Boolean);
    const roots = ids.map(lookup).filter(Boolean);
    return roots.length > 0 ? { roots, explicit: true } : { roots: [control.ownerDocument], explicit: false };
  };
  const popupOptions = (control) => {
    const { roots, explicit } = popupRoots(control);
    const options = [];
    for (const root of roots) {
      if (root !== control.ownerDocument && root.getAttribute("role") === "option") options.push(root);
      for (const option of root.querySelectorAll('[role="option"]')) if (!options.includes(option)) options.push(option);
    }
    return { roots, options, explicit };
  };
  const optionShowing = (option) => {
    if (!option.isConnected || option.getAttribute("aria-disabled") === "true") return false;
    if (typeof option.checkVisibility === "function" && !option.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const rect = option.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
`;

// What select acts on: a native select, a custom popup control (with the
// options its popup already holds, when it names one), or neither.
const SELECT_TARGET_FUNCTION = `function() {
  ${POPUP_SOURCE}
  if (!(this instanceof Element) || !this.isConnected) return { kind: "other" };
  if (String(this.tagName || "").toLowerCase() === "select") return { kind: "native" };
  const role = String(this.getAttribute("role") || "").toLowerCase();
  const popup = String(this.getAttribute("aria-haspopup") || "").toLowerCase();
  if (role !== "combobox" && role !== "listbox" && popup !== "listbox") return { kind: "other" };
  const { roots, options, explicit } = popupOptions(this);
  const multiple = roots.some((root) => root !== this.ownerDocument && root.getAttribute("aria-multiselectable") === "true");
  return {
    kind: "popup",
    role: role || "button",
    disabled: this.matches(":disabled") || this.getAttribute("aria-disabled") === "true",
    multiple,
    options: explicit ? options.filter((option) => option.getAttribute("aria-disabled") !== "true").map(popupLabel).slice(0, 500) : [],
  };
}`;

// With a label: the first showing option with that label (exact, then
// case-insensitive), or null. With null: the showing options' labels.
const POPUP_OPTION_FUNCTION = `function(label) {
  ${POPUP_SOURCE}
  const showing = popupOptions(this).options.filter(optionShowing);
  if (label === null) return showing.map(popupLabel).slice(0, 500);
  const wanted = String(label);
  return showing.find((option) => popupLabel(option) === wanted) ||
    showing.find((option) => popupLabel(option).toLowerCase() === wanted.trim().toLowerCase()) ||
    null;
}`;

const POPUP_EXPANDED_FUNCTION = `function() {
  return this instanceof Element && this.getAttribute("aria-expanded") === "true";
}`;

function sameOptionLabel(label: string, value: string): boolean {
  return label === value || label.toLowerCase() === value.trim().toLowerCase();
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function optionList(labels: readonly string[]): string {
  const shown = labels
    .slice(0, 25)
    .map((label) => JSON.stringify(label))
    .join(", ");
  return labels.length > 25 ? `${shown} and ${labels.length - 25} more` : shown;
}

/** Scroll from a starting element the way a wheel over it would, crossing
 * shadow roots and slots. Only boxes a user can scroll count: overflow auto,
 * scroll or overlay, or the viewport unless it hides overflow. Each axis tries,
 * in order: the element itself (or the viewport for a page scroll), the
 * scrolling panels inside it under its centre when it cannot scroll at all on
 * that axis (the wheel's order), its own ancestors, and then, only when none
 * of those can scroll at all on that axis, the largest visible scrolling panel
 * inside it. A box at its end is not a fallback case: the scroll is refused, so
 * a scroll-until-it-stops loop stops. Panels inside count because fixed
 * layouts (side sheets, drawers, dialogs, split views) put the content that
 * moves in an inner box the agent may not have targeted. Form fields are not
 * panels: their content is their value. Returns whether anything moved. */
const SCROLL_FROM_FUNCTION = `function(start, page, deltaX, deltaY) {
  const doc = start.ownerDocument;
  const view = doc.defaultView;
  const root = doc.scrollingElement || doc.documentElement;
  const flatParent = ${FLAT_PARENT_SOURCE};
  const parentOf = (element) => {
    const parent = flatParent(element);
    return parent !== null && parent.nodeType === 1 ? parent : null;
  };
  const overflow = (element, axis) =>
    view.getComputedStyle(element)[axis === "x" ? "overflowX" : "overflowY"];
  const scrollable = (element, axis) => {
    if (element !== root) return ["auto", "scroll", "overlay"].includes(overflow(element, axis));
    const html = overflow(doc.documentElement, axis);
    const viewport = html === "visible" && doc.body ? overflow(doc.body, axis) : html;
    return viewport !== "hidden" && viewport !== "clip";
  };
  const range = (element, axis) =>
    axis === "x"
      ? element.scrollWidth - element.clientWidth
      : element.scrollHeight - element.clientHeight;
  // Whether a box can scroll on an axis at all, wherever it is now.
  const canScroll = (element, axis) => scrollable(element, axis) && range(element, axis) > 1;
  const fields = new Set(["INPUT", "TEXTAREA", "SELECT"]);
  const panel = (element, axis) =>
    element !== root &&
    !fields.has(element.tagName) &&
    canScroll(element, axis);
  const visibleArea = (element) => {
    const box = element.getBoundingClientRect();
    const width = Math.min(box.right, view.innerWidth) - Math.max(box.left, 0);
    const height = Math.min(box.bottom, view.innerHeight) - Math.max(box.top, 0);
    return width > 0 && height > 0 ? width * height : 0;
  };
  // Panels under the centre of the start's visible box, innermost first.
  const underCentre = () => {
    const box = page
      ? { left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight }
      : start.getBoundingClientRect();
    const left = Math.max(box.left, 0);
    const right = Math.min(box.right, view.innerWidth);
    const top = Math.max(box.top, 0);
    const bottom = Math.min(box.bottom, view.innerHeight);
    if (right <= left || bottom <= top) return [];
    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    let hit = doc.elementFromPoint(x, y);
    for (let depth = 0; depth < 32 && hit && hit.shadowRoot; depth++) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    const chain = [];
    let element = hit;
    for (; element && element !== start; element = parentOf(element)) chain.push(element);
    return element === start ? chain : [];
  };
  let inside = null;
  const insidePanels = () => {
    if (inside) return inside;
    inside = [];
    let visited = 0;
    const walk = (scope) => {
      const walker = doc.createTreeWalker(scope, 1);
      for (let element = walker.nextNode(); element && visited < 20000; element = walker.nextNode()) {
        visited++;
        if (element.shadowRoot) walk(element.shadowRoot);
        inside.push(element);
      }
    };
    walk(start);
    return inside;
  };
  const scrollAxis = (axis, delta) => {
    if (!delta) return false;
    const read = (element) => (axis === "x" ? element.scrollLeft : element.scrollTop);
    const tried = new Set();
    const tryScroll = (element) => {
      if (tried.has(element)) return false;
      tried.add(element);
      const before = read(element);
      element.scrollBy(
        axis === "x" ? { left: delta, behavior: "instant" } : { top: delta, behavior: "instant" },
      );
      return read(element) !== before;
    };
    const first = page ? root : start;
    if (scrollable(first, axis) && tryScroll(first)) return true;
    let chainCanScroll = canScroll(first, axis);
    // Panels are a fallback for boxes that cannot scroll at all on this axis,
    // never for one that is at its end: that refusal is how an agent knows
    // it reached the end. A panel under the centre that is at its end counts
    // the same way, so it is not skipped for another panel elsewhere.
    if (!chainCanScroll)
      for (const element of underCentre()) {
        if (!panel(element, axis)) continue;
        chainCanScroll = true;
        if (tryScroll(element)) return true;
      }
    if (!page) {
      for (let element = parentOf(start); element; element = element === root ? null : parentOf(element)) {
        if (!scrollable(element, axis)) continue;
        chainCanScroll ||= canScroll(element, axis);
        if (tryScroll(element)) return true;
      }
      chainCanScroll ||= canScroll(root, axis);
      if (scrollable(root, axis) && tryScroll(root)) return true;
    }
    if (chainCanScroll) return false;
    const panels = insidePanels()
      .filter((element) => panel(element, axis))
      .map((element) => [visibleArea(element), element])
      .filter((entry) => entry[0] > 0)
      .sort((a, b) => b[0] - a[0]);
    for (const [, element] of panels) if (tryScroll(element)) return true;
    return false;
  };
  const movedX = scrollAxis("x", deltaX);
  const movedY = scrollAxis("y", deltaY);
  return movedX || movedY;
}`;

const SCROLL_FUNCTION = `function(deltaX, deltaY) {
  const start = this && this.nodeType === 1 ? this : this?.parentElement;
  if (!start || !start.isConnected) return false;
  return (${SCROLL_FROM_FUNCTION})(start, false, deltaX, deltaY);
}`;

const PAGE_SCROLL_FUNCTION = `function(deltaX, deltaY) {
  return (${SCROLL_FROM_FUNCTION})(document.documentElement, true, deltaX, deltaY);
}`;

/** Elements one outline reads looking for scrolling panels, and panels it marks. */
const SCROLL_PANELS_MAX_ELEMENTS = 50_000;
const SCROLL_PANELS_MAX = 16;

/** The visible scrolling panels of a document and the directions each can
 * still scroll, for the outline. Returns ["dirs|dirs|…", element, …], largest
 * first. Only boxes that overflow and that a user can scroll are read, so a
 * page without inner scrolling adds nothing; form fields and the viewport are
 * left out. Open shadow roots are included. */
const SCROLL_PANELS_EXPRESSION = `(() => {
  const view = window;
  const root = document.scrollingElement || document.documentElement;
  const fields = new Set(["INPUT", "TEXTAREA", "SELECT"]);
  const scrolls = (value) => value === "auto" || value === "scroll" || value === "overlay";
  const found = [];
  let visited = 0;
  const walk = (scope) => {
    const walker = document.createTreeWalker(scope, 1);
    for (let element = walker.nextNode(); element && visited < ${SCROLL_PANELS_MAX_ELEMENTS}; element = walker.nextNode()) {
      visited++;
      if (element.shadowRoot) walk(element.shadowRoot);
      if (element === root || fields.has(element.tagName)) continue;
      // Style first: it is cached, while each layout read costs more and
      // few elements on any page can scroll.
      const style = view.getComputedStyle(element);
      const styleY = scrolls(style.overflowY);
      const styleX = scrolls(style.overflowX);
      if (!styleY && !styleX) continue;
      const canY = styleY && element.scrollHeight - element.clientHeight > 1;
      const canX = styleX && element.scrollWidth - element.clientWidth > 1;
      if (!canY && !canX) continue;
      const box = element.getBoundingClientRect();
      const width = Math.min(box.right, view.innerWidth) - Math.max(box.left, 0);
      const height = Math.min(box.bottom, view.innerHeight) - Math.max(box.top, 0);
      if (width <= 0 || height <= 0) continue;
      const directions = [];
      if (canY) {
        const top = element.scrollTop;
        const max = element.scrollHeight - element.clientHeight;
        if (top > 1) directions.push("up");
        if (top < max - 1) directions.push("down");
      }
      if (canX) {
        // Right-to-left boxes count scrollLeft from 0 down to -max.
        const max = element.scrollWidth - element.clientWidth;
        const offset = Math.abs(element.scrollLeft);
        const rtl = style.direction === "rtl";
        if (rtl ? offset < max - 1 : offset > 1) directions.push("left");
        if (rtl ? offset > 1 : offset < max - 1) directions.push("right");
      }
      if (directions.length) found.push([width * height, element, directions.join(",")]);
    }
  };
  walk(document);
  found.sort((a, b) => b[0] - a[0]);
  const kept = found.slice(0, ${SCROLL_PANELS_MAX});
  return [kept.map((entry) => entry[2]).join("|"), ...kept.map((entry) => entry[1])];
})()`;

const POINTER_EVENTS_NONE_REFUSAL =
  "browser element does not take pointer input (pointer-events: none), which often means it is disabled; use another control";

/** Elements a person presses as one control. Used to tell what a click on a
 * decoration reaches, and whether content hidden with aria-hidden holds
 * anything to press. */
const PRESSABLE_CONTROL_SELECTOR =
  'a[href], area[href], button, input:not([type="hidden"]), select, textarea, summary, [contenteditable]:not([contenteditable="false"]), [role=button], [role=link], [role=checkbox], [role=switch], [role=radio], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=tab], [role=option], [role=combobox], [role=textbox], [role=searchbox], [role=slider], [role=spinbutton], [role=treeitem]';

// takesNoPointer: an element that shows but sets pointer-events: none on
// itself and on all it holds, so a person's click there falls through to
// whatever is beneath. Set on itself, not inherited from a container (a
// modal library turning the pointer off behind its menu), which is shut out
// instead. A decoration is such an element that is not itself a control (a
// chevron icon drawn over a field): a control that takes no pointer input
// is usually disabled by a class, and stays a control.
// pointerOffRoot: the outermost of an element and its ancestors whose
// pointer is off, unbroken (the chevron an icon is drawn in), which is
// what takesNoPointer and pressedInstead judge. A control anywhere from
// the element up to it stays a control, never a decoration.
// pressedInstead: for a decoration, what a click at its middle reaches, when
// that is an enabled control that holds the decoration or sits beside it in
// the same small wrapper (its parent or grandparent); else null. Run with
// the element in view.
const DECORATION_HELPER = `
  const pressableSelector = ${JSON.stringify(PRESSABLE_CONTROL_SELECTOR)};
  const flatParentOf = ${FLAT_PARENT_SOURCE};
  const holdsNode = (ancestor, node) => {
    for (let current = node; current; current = flatParentOf(current)) {
      if (current === ancestor) return true;
    }
    return false;
  };
  const disabledControl = (element) =>
    element.matches(":disabled") || element.closest('[aria-disabled="true"]') !== null;
  const shows = (element) =>
    typeof element.checkVisibility !== "function" ||
    element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const takesNoPointer = (element) => {
    const view = element.ownerDocument.defaultView || window;
    if (view.getComputedStyle(element).pointerEvents !== "none") return false;
    const parent = flatParentOf(element);
    if (parent instanceof Element && view.getComputedStyle(parent).pointerEvents === "none") return false;
    if (!shows(element)) return false;
    const inside = element.querySelectorAll("*");
    if (inside.length > 200) return false;
    for (const node of inside) if (view.getComputedStyle(node).pointerEvents !== "none") return false;
    return true;
  };
  const pointerOffRoot = (element) => {
    const view = element.ownerDocument.defaultView || window;
    let root = element;
    for (let depth = 0; depth < 16; depth += 1) {
      const parent = flatParentOf(root);
      if (!(parent instanceof Element) || view.getComputedStyle(parent).pointerEvents !== "none") break;
      root = parent;
    }
    return root;
  };
  const hitAt = (doc, x, y) => {
    let hit = doc.elementFromPoint(x, y);
    for (let depth = 0; depth < 32 && hit && hit.shadowRoot; depth += 1) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  // The middle of the part of an element inside the window, or null.
  const middleInView = (element) => {
    const view = element.ownerDocument.defaultView || window;
    const box = element.getBoundingClientRect();
    const left = Math.max(box.left, 0);
    const top = Math.max(box.top, 0);
    const right = Math.min(box.right, view.innerWidth);
    const bottom = Math.min(box.bottom, view.innerHeight);
    return right - left >= 1 && bottom - top >= 1 ? [(left + right) / 2, (top + bottom) / 2] : null;
  };
  const pressedInstead = (target) => {
    const element = pointerOffRoot(target);
    for (let node = target; node instanceof Element; node = flatParentOf(node)) {
      if (node.matches(pressableSelector)) return null;
      if (node === element) break;
    }
    // Where it is, first: a box is cheaper to read than styles.
    const middle = middleInView(element);
    if (!middle || !takesNoPointer(element)) return null;
    const hit = hitAt(element.ownerDocument, middle[0], middle[1]);
    if (!hit || holdsNode(element, hit)) return null;
    let control = null;
    for (let node = hit; node instanceof Element; node = flatParentOf(node)) {
      if (node.matches(pressableSelector)) {
        control = node;
        break;
      }
    }
    if (!control || holdsNode(element, control) || disabledControl(control)) return null;
    let related = holdsNode(control, element);
    for (let node = flatParentOf(element), depth = 0; !related && node instanceof Element && depth < 2; node = flatParentOf(node), depth += 1) {
      related = holdsNode(node, control);
    }
    return related ? control : null;
  };`;

/** Whether the target, with the pointer-off run it is drawn in, shows but
 * takes no pointer input, nor does anything inside it (see
 * DECORATION_HELPER). */
const TAKES_NO_POINTER_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return false;
  ${DECORATION_HELPER}
  return takesNoPointer(pointerOffRoot(element));
}`;

/** The control a click on this decoration reaches, or null. */
const DECORATION_PRESS_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return null;
  ${DECORATION_HELPER}
  return pressedInstead(element);
}`;

/** How long after the hover's move the page is watched for a reaction
 * before a refusal counts as definite: long enough for a menu or row that
 * waits for the pointer to rest (commonly 100 to 300 ms). */
const PAGE_REACTION_WINDOW_MS = 500;

/** Most moves a hover sends while the target's frame shows nothing under
 * the pointer (see revealByHover). */
const HOVER_MOVE_ATTEMPTS = 3;

/** Starts watching a frame's document for any change (see
 * watchPageReaction). Runs in an isolated world and returns the watch, which
 * stays there, out of the page's reach. */
const PAGE_REACTION_WATCH_EXPRESSION = `(() => {
  const watch = { changed: false, started: performance.now(), wake: null };
  const observer = new MutationObserver(() => { watch.changed = true; watch.wake?.(); });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const focus = document.activeElement;
  const address = document.location.href;
  watch.observer = observer;
  watch.unchanged = () => !watch.changed && observer.takeRecords().length === 0 && document.activeElement === focus && document.location.href === address;
  return watch;
})()`;

/** Whether nothing changed since the watch started: read once the page has
 * drawn two frames (at most 100 ms) and the watch has lasted `windowMs`, so
 * a page that acts on the hover a moment later (a menu that waits for the
 * pointer to rest) is seen acting; false as soon as anything changes. */
const PAGE_REACTION_READ_FUNCTION = `async function(windowMs) {
  await new Promise((resolve) => {
    setTimeout(resolve, 100);
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  });
  const remaining = this.started + windowMs - performance.now();
  if (remaining > 0 && this.unchanged())
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, remaining);
      this.wake = () => { clearTimeout(timer); resolve(); };
    });
  return this.unchanged();
}`;

const PAGE_REACTION_STOP_FUNCTION = `function() {
  this.observer.disconnect();
}`;

/** Most nodes of aria-hidden content one read adds to the tree. */
const REVEALED_HIDDEN_MAX_NODES = 400;

/**
 * What a frame's accessibility tree leaves out or misstates about what a
 * person sees, in its document and that document's open shadow roots. Content
 * hidden with aria-hidden that shows and holds a control a person can press
 * at its middle (an open menu whose markup still says hidden): its visible
 * elements and text come back with a role, name and states read from the
 * page, the way Chromium computes them without aria-hidden for common
 * elements. Returns [JSON facts, ...nodes]: facts.revealed lists [node
 * index, role, name, states, parent's index in revealed or -1], and
 * facts.roots [index in revealed of a hidden root, node indexes of its
 * nearest ancestors]; null when there is nothing to reveal, so most frames
 * cost no further reads.
 */
const PAGE_FACTS_EXPRESSION = `(() => {
  ${DECORATION_HELPER}
  const nodes = [];
  const facts = { revealed: [] };
  const scopes = [document];
  let visited = 0;
  for (let index = 0; index < scopes.length; index += 1) {
    const walker = document.createTreeWalker(scopes[index], 1);
    for (let element = walker.nextNode(); element && visited < ${SCROLL_PANELS_MAX_ELEMENTS}; element = walker.nextNode()) {
      visited += 1;
      if (element.shadowRoot) scopes.push(element.shadowRoot);
    }
  }
  const all = (selector) => scopes.flatMap((scope) => Array.from(scope.querySelectorAll(selector)));
  const clean = (value) => String(value ?? "").replace(/\\s+/g, " ").trim().slice(0, 1000);
  const hiddenByAria = (element) => String(element.getAttribute("aria-hidden") || "").trim().toLowerCase() === "true";
  const insideHidden = (element) => {
    for (let node = flatParentOf(element); node instanceof Element; node = flatParentOf(node)) {
      if (hiddenByAria(node)) return true;
    }
    return false;
  };
  const pressableAtMiddle = (element) => {
    if (!shows(element)) return false;
    const middle = middleInView(element);
    if (!middle) return false;
    const hit = hitAt(element.ownerDocument, middle[0], middle[1]);
    return Boolean(hit && holdsNode(element, hit));
  };
  // A box wholly outside the window, which a person cannot see. A box with
  // no area (a container whose content is positioned on its own) does not
  // count.
  const outsideView = (element) => {
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && !middleInView(element);
  };
  // Where the pointer cursor starts: a control the page draws without a
  // control role or element. Not inside a real control, whose own icons
  // and labels these would otherwise be.
  const pointerStart = (element) => {
    const parent = flatParentOf(element);
    if (getComputedStyle(element).cursor !== "pointer") return false;
    if (parent instanceof Element && getComputedStyle(parent).cursor === "pointer") return false;
    for (let node = parent; node instanceof Element; node = flatParentOf(node)) {
      if (node.matches(pressableSelector)) return false;
    }
    return true;
  };
  const shown = (root) => {
    const controls = [...(root.matches(pressableSelector) ? [root] : []), ...root.querySelectorAll(pressableSelector)];
    if (controls.slice(0, 50).some(pressableAtMiddle)) return true;
    const elements = [root, ...root.querySelectorAll("*")].slice(0, 200);
    return elements.some((element) => pointerStart(element) && pressableAtMiddle(element));
  };
  const inputRoles = { checkbox: "checkbox", radio: "radio", range: "slider", number: "spinbutton", search: "searchbox", button: "button", submit: "button", reset: "button", image: "button" };
  const roleOf = (element) => {
    const explicit = String(element.getAttribute("role") || "").trim().split(/\\s+/)[0].toLowerCase();
    if (explicit) return explicit === "presentation" ? "none" : explicit;
    const tag = element.localName;
    if ((tag === "a" || tag === "area") && element.hasAttribute("href")) return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "input") return inputRoles[String(element.type || "text").toLowerCase()] ?? "textbox";
    if (tag === "select") return element.multiple || element.size > 1 ? "listbox" : "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "li") return "listitem";
    if (tag === "ul" || tag === "ol" || tag === "menu") return "list";
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "nav") return "navigation";
    if (tag === "img") return element.getAttribute("alt") === "" ? "none" : "image";
    if (tag === "p") return "paragraph";
    if (tag === "hr") return "separator";
    return "generic";
  };
  const fromContent = new Set(["button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab", "treeitem", "heading", "checkbox", "radio", "switch", "cell", "gridcell", "columnheader", "rowheader", "tooltip"]);
  const nameOf = (element, role) => {
    const label = clean(element.getAttribute("aria-label"));
    if (label) return label;
    const ids = String(element.getAttribute("aria-labelledby") || "").trim();
    if (ids) {
      const root = element.getRootNode();
      const text = clean(ids.split(/\\s+/).map((id) => (typeof root.getElementById === "function" ? root.getElementById(id) : null)?.textContent ?? "").join(" "));
      if (text) return text;
    }
    const tag = element.localName;
    if (tag === "img" || (tag === "input" && element.type === "image")) {
      const alt = clean(element.getAttribute("alt"));
      if (alt) return alt;
    }
    if (tag === "input" && ["button", "submit", "reset"].includes(element.type)) return clean(element.value);
    if (fromContent.has(role)) {
      const text = clean(element.innerText ?? element.textContent);
      if (text) return text;
    }
    return clean(element.getAttribute("title")) || (["textbox", "searchbox", "combobox"].includes(role) ? clean(element.getAttribute("placeholder")) : "");
  };
  const statesOf = (element, role) => {
    const states = [];
    if (element.matches(pressableSelector) || element.tabIndex >= 0) states.push(["focusable", true]);
    if (disabledControl(element)) states.push(["disabled", true]);
    const expanded = element.getAttribute("aria-expanded");
    if (expanded === "true" || expanded === "false") states.push(["expanded", expanded === "true"]);
    const checked = element.getAttribute("aria-checked");
    if (checked === "true" || checked === "false" || checked === "mixed") states.push(["checked", checked]);
    else if (element.localName === "input" && (element.type === "checkbox" || element.type === "radio")) states.push(["checked", element.checked ? "true" : "false"]);
    const level = role === "heading" ? Number(element.getAttribute("aria-level") || element.localName.slice(1)) : NaN;
    if (Number.isSafeInteger(level) && level > 0) states.push(["level", level]);
    return states;
  };
  const add = (node, role, name, states, parent) => {
    facts.revealed.push([nodes.push(node) - 1, role, name, states, parent]);
    return facts.revealed.length - 1;
  };
  const collect = (node, parent) => {
    if (facts.revealed.length >= ${REVEALED_HIDDEN_MAX_NODES}) return;
    if (node.nodeType === 3) {
      const text = clean(node.data);
      if (text && node.parentElement && shows(node.parentElement)) add(node, "StaticText", text, [], parent);
      return;
    }
    if (!(node instanceof Element) || !shows(node)) return;
    const role = roleOf(node);
    const index = add(node, role, nameOf(node, role), statesOf(node, role), parent);
    const children = node.shadowRoot
      ? node.shadowRoot.childNodes
      : node.localName === "slot"
        ? node.assignedNodes({ flatten: true })
        : node.childNodes;
    for (const child of children) collect(child, index);
  };
  // Each hidden root with its nearest ancestors, which tell where in the
  // tree it goes when Chromium left out the root itself.
  facts.roots = [];
  for (const root of all('[aria-hidden]')) {
    if (facts.revealed.length >= ${REVEALED_HIDDEN_MAX_NODES}) break;
    if (!hiddenByAria(root) || outsideView(root) || insideHidden(root) || !shown(root)) continue;
    const ancestors = [];
    for (let node = flatParentOf(root); node instanceof Element && ancestors.length < 16; node = flatParentOf(node)) {
      ancestors.push(nodes.push(node) - 1);
    }
    facts.roots.push([facts.revealed.length, ancestors]);
    collect(root, -1);
  }
  return facts.revealed.length === 0 ? null : [JSON.stringify(facts), ...nodes];
})()`;

/**
 * The text a container shows without its protected descendants, for a DOM
 * read of a container that holds some (a page's body nearly always holds a
 * hidden field). Subtrees that hold none are read whole as innerText; only
 * the elements on the way to a protected one are walked, and a protected
 * element contributes nothing. Form fields (`input`, `textarea`) are skipped
 * as innerText skips their values. Returns the text and the reason of the
 * first element withheld (null when none showed text), or null when the
 * container is not rendered, so innerText would be its raw source text and
 * the read refuses it whole instead. Call it only for an element that is
 * neither protected itself nor inside a protected element.
 */
const PUBLIC_TEXT_FUNCTION = `function(element) {
  const sensitiveReason = ${SENSITIVE_REASON_FUNCTION};
  const view = element.ownerDocument.defaultView;
  if (!view || element.getClientRects().length === 0) return null;
  const withheld = [];
  let reason = null;
  for (const node of element.querySelectorAll(${JSON.stringify(SENSITIVE_CANDIDATE_SELECTOR)})) {
    const found = sensitiveReason(node);
    if (!found || withheld.some((root) => root.contains(node))) continue;
    const tag = String(node.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea") continue;
    withheld.push(node);
    reason ??= found;
  }
  if (withheld.length === 0) return { text: String(element.innerText ?? ""), reason: null };
  const holds = (node) => withheld.some((root) => node.contains(root));
  const blockLike = (display) =>
    display !== "none" && display !== "contents" && !display.startsWith("inline");
  const parts = [];
  const range = element.ownerDocument.createRange();
  const walk = (parent) => {
    const parentStyle = view.getComputedStyle(parent);
    for (const child of parent.childNodes) {
      if (child.nodeType === 3) {
        if (parentStyle.visibility !== "visible") continue;
        // Text the page does not lay out (loose text in a closed details)
        // shows nothing; spaces only separate what does.
        range.selectNodeContents(child);
        if (/\\S/.test(child.data) && range.getClientRects().length === 0) continue;
        const space = parentStyle.whiteSpace;
        if (space.startsWith("pre") || space === "break-spaces") {
          parts.push(child.data);
          continue;
        }
        // Collapsed as rendered: a space after a space or line start shows none.
        let collapsed = child.data.replace(/\\s+/g, " ");
        if (collapsed.startsWith(" ") && (parts.length === 0 || /\\s$/.test(parts[parts.length - 1])))
          collapsed = collapsed.slice(1);
        parts.push(collapsed);
        continue;
      }
      if (child.nodeType !== 1) continue;
      const style = view.getComputedStyle(child);
      if (style.display === "none") continue;
      const block = blockLike(style.display);
      if (block) parts.push("\\n");
      if (withheld.includes(child)) {
        // Withheld: nothing of it is read.
      } else if (String(child.tagName).toLowerCase() === "br") {
        parts.push("\\n");
      } else if (style.display === "contents") {
        // Without a box of its own, innerText would be its source text,
        // hidden parts included; its children are walked.
        walk(child);
      } else if (child.getClientRects().length === 0) {
        // Not laid out (inside a closed details, or content-visibility:
        // hidden): the page shows none of it.
      } else if (holds(child)) {
        walk(child);
      } else {
        parts.push(String(child.innerText ?? ""));
      }
      if (block) parts.push("\\n");
    }
  };
  walk(element);
  const text = parts
    .join("")
    .replace(/[ \\t]*\\n[ \\t]*/g, "\\n")
    .replace(/\\n{3,}/g, "\\n\\n")
    .trim();
  return { text, reason };
}`;

/** Fixed browser-side projection. Every field shares one character budget, so
 * a huge page cannot turn a focused query into an unbounded CDP payload. */
const DOM_READ_FUNCTION = `function(maxChars, requestedAttributes, includeSelect, offset) {
  const element = this && this.nodeType === 1 ? this : this?.parentElement;
  if (!element || element.nodeType !== 1 || !element.isConnected) return { ok: false };
  const tag = String(element.tagName || "").toLowerCase();
  const field = tag === "input" || tag === "textarea" || tag === "select";
  const protectedReason = (${PROTECTED_CONTENT_FUNCTION})(element, null);
  // A container that only holds protected elements is read around them; a
  // field, or anything that is or sits in a protected element, is refused.
  let shownText = null;
  let redacted = null;
  if (protectedReason) {
    const sensitiveReason = ${SENSITIVE_REASON_FUNCTION};
    let inside = false;
    for (let node = element; !inside && node; node = node.parentElement) inside = Boolean(sensitiveReason(node));
    const partial = field || inside ? null : (${PUBLIC_TEXT_FUNCTION})(element);
    if (!partial) {
      return { ok: true, text: null, value: null, attributes: {}, redacted: protectedReason, truncated: false };
    }
    shownText = partial.text;
    redacted = partial.reason;
  }
  const allowed = new Set(["href", "src", "alt", "title", "role", "aria-label", "aria-expanded",
    "aria-checked", "aria-selected", "placeholder", "type", "name", "data-testid"]);
  let remaining = maxChars;
  let truncated = false;
  const bounded = (raw, skip = 0) => {
    if (raw === null || raw === undefined) return null;
    const value = String(raw).slice(skip);
    let kept = value.slice(0, remaining);
    // Never end a page between the two halves of a character outside the
    // basic plane; the next page starts with the whole character instead.
    if (kept.length > 1 && kept.length < value.length) {
      const last = kept.charCodeAt(kept.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1);
    }
    remaining -= kept.length;
    if (kept.length < value.length) {
      truncated = true;
      remaining = 0;
    }
    return kept;
  };
  const skip = Number(offset) || 0;
  const text = bounded(shownText ?? element.innerText ?? element.textContent ?? "", skip);
  const value = tag === "input" || tag === "textarea" || tag === "select"
    ? bounded(element.value ?? "", skip) : null;
  const attributes = {};
  for (const attribute of requestedAttributes) {
    if (allowed.has(attribute)) attributes[attribute] = bounded(element.getAttribute(attribute));
  }
  let select = null;
  if (includeSelect && element instanceof HTMLSelectElement && element.options.length <= 200) {
    select = { kind: "native-select", multiple: element.multiple, disabled: element.matches(":disabled"),
      options: Array.from(element.options, (option) => ({
        value: bounded(option.value), label: bounded(option.label), selected: option.selected,
        disabled: option.disabled || Boolean(option.closest("optgroup[disabled]"))
      })) };
  }
  return { ok: true, text, value, attributes, redacted, truncated, select };
}`;

/** Attribute and pseudo selectors would turn count/not-found into a secret-value oracle. */
function assertSafeDomReadSelector(selector: string): void {
  if (!/^[A-Za-z0-9_#.,\s>*-]+$/u.test(selector)) {
    throw new InteractionDefiniteDriverError(
      "invalid_action",
      "browser DOM read supports only tag, class, id, descendant, and child selectors",
    );
  }
}

// What a clipboard copy takes from an element. "value" is a form field's
// value, or the text of an element whose accessible value is its text
// (editable content, custom text boxes, combo boxes and spin buttons);
// "text" is what the element shows, which for a text field is its value;
// "selection" is the selected text inside it; "whole" (content omitted) is
// the selection when there is one, otherwise all of what it shows.
const COPY_BROWSER_TEXT_FUNCTION = `function(content) {
  const element = this && this.nodeType === 1 ? this : this?.parentElement;
  if (!element || element.nodeType !== 1 || !element.isConnected) return { ok: false, error: "detached" };
  const tag = String(element.tagName || "").toLowerCase();
  const textField = tag === "input" || tag === "textarea";
  const shown = () => textField
    ? String(element.value ?? "")
    : String(element.innerText ?? element.textContent ?? "");
  // Size is checked here, before the text crosses to the controller. Each
  // UTF-16 unit is at most three UTF-8 bytes, so most text needs no encoding.
  const copied = (text) => {
    if (text.length > ${INTERACTION_MAX_CLIPBOARD_BYTES} || (text.length * 3 > ${INTERACTION_MAX_CLIPBOARD_BYTES}
      && new TextEncoder().encode(text).length > ${INTERACTION_MAX_CLIPBOARD_BYTES})) {
      return { ok: false, error: "too_large" };
    }
    return { ok: true, text };
  };
  // An explicit copy is never refused: the agent asked for this text.
  const whole = () => copied(shown());
  if (content === "value") {
    if (textField || tag === "select") return copied(String(element.value ?? ""));
    const role = String(element.getAttribute("role") || "").toLowerCase();
    if (element.isContentEditable === true || ["textbox", "searchbox", "combobox", "spinbutton"].includes(role)) {
      return whole();
    }
    return { ok: false, error: "no_value" };
  }
  if (content === "text") return whole();
  if (textField) {
    const start = element.selectionStart;
    const end = element.selectionEnd;
    if (typeof start === "number" && typeof end === "number" && end > start) {
      return copied(String(element.value).slice(start, end));
    }
  } else {
    const selection = element.ownerDocument.defaultView?.getSelection();
    if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
      const range = selection.getRangeAt(0);
      if (element === range.commonAncestorContainer || element.contains(range.commonAncestorContainer)) {
        const selected = selection.toString();
        if (selected !== "") return copied(selected);
      }
    }
  }
  if (content === "whole") return whole();
  return { ok: false, error: "no_selection" };
}`;

const COPY_ACTIVE_BROWSER_TEXT_FUNCTION = `function(content) {
  let element = document.activeElement || document.body;
  for (let depth = 0; depth < 16 && ["iframe", "frame"].includes(String(element?.tagName || "").toLowerCase()); depth += 1) {
    try {
      const nested = element.contentDocument?.activeElement;
      if (!nested) return { ok: false, error: "unavailable" };
      element = nested;
    } catch {
      return { ok: false, error: "unavailable" };
    }
  }
  return (${COPY_BROWSER_TEXT_FUNCTION}).call(element, content);
}`;

const TYPE_INSERT_NO_TEXT_FIELD_MESSAGE =
  "the target is not a text field, so inserted text would not arrive and nothing was typed; type into a text field, or use mode:'keys' for a canvas or remote desktop that reads key presses";

const TYPE_KEYS_TEXT_ONLY_MESSAGE =
  "keys were sent, but these characters have no US keyboard key, so a canvas or remote desktop reading key presses may not have received them: ";

/** Whether inserted text can reach an element: true for a text field,
 * editable content or an EditContext element (code editors), false for an
 * element that takes no text (the page itself, a canvas, a button), null
 * for a frame, a plugin or a shadow host whose focused part this document
 * cannot see. With `focused`, `this` is a document's active element and the
 * check follows focus into open shadow roots and same-origin frames. Without
 * it, `this` is about to be focused, and an element holding a text field is
 * null: focusing it may move focus into that field. */
const TEXT_INSERT_TARGET_FUNCTION = `function (focused) { try {
  let element = this;
  while (focused && element) {
    if (element.shadowRoot && element.shadowRoot.activeElement) element = element.shadowRoot.activeElement;
    else if ((element.localName === "iframe" || element.localName === "frame") && element.contentDocument && element.contentDocument.activeElement) element = element.contentDocument.activeElement;
    else break;
  }
  if (!element || element.nodeType !== 1) return false;
  const owner = element.ownerDocument;
  const textField = (node) => node.isContentEditable || !!node.editContext || node.localName === "textarea" || (node.localName === "input" && !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(node.type));
  const holdsTextField = (root) => [...root.querySelectorAll("*")].some((node) => textField(node) || (node.shadowRoot && holdsTextField(node.shadowRoot)));
  if (owner.designMode === "on" || textField(element)) return true;
  if (element === owner.body || element === owner.documentElement) return false;
  const tag = element.localName;
  if (tag === "input") return false;
  if (["iframe", "frame", "object", "embed"].includes(tag) || tag.includes("-") || element.shadowRoot) return null;
  if (!focused && holdsTextField(element)) return null;
  // An element focused in its own right takes no text. A shadow host focused
  // for a field inside its closed shadow root is not focusable itself.
  return element.tabIndex >= 0 || element.hasAttribute("tabindex") ? false : null;
} catch { return null; } }`;

const TEXT_INSERT_TARGET_EXPRESSION = `(${TEXT_INSERT_TARGET_FUNCTION}).call(document.activeElement, true)`;

const LIGHTPANDA_TYPING_TARGET_EXPRESSION = `(() => {
  const element = document.activeElement;
  if (!(element instanceof Element) || !element.isConnected || element.disabled || element.readOnly) return false;
  const tag = String(element.tagName || "").toLowerCase();
  return tag === "textarea" || (tag === "input" && ["text", "search", "url", "tel", "password", "email", "number"].includes(element.type));
})()`;

const LIGHTPANDA_CLEAR_EDITABLE_FUNCTION = `function() {
  if (!(this instanceof Element) || !this.isConnected || document.activeElement !== this) return false;
  const tag = String(this.tagName || "").toLowerCase();
  if (tag !== "input" && tag !== "textarea") return false;
  if (this.disabled || this.readOnly) return false;
  if (tag === "input" && !["text", "search", "url", "tel", "password", "email", "number"].includes(this.type)) return false;
  const prototype = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (typeof setter !== "function") return false;
  setter.call(this, "");
  return true;
}`;

// Classifies a fill target. Text-like inputs, textareas and editable content
// are fillable; anything else reports what it is, so the refusal can name the
// action that works on it.
const FILL_TARGET_FUNCTION = `function() {
  if (!(this instanceof Element) || !this.isConnected) return { kind: "other", role: "element" };
  const tag = String(this.tagName || "").toLowerCase();
  const role = String(this.getAttribute("role") || "").toLowerCase();
  if (tag === "textarea" || (tag === "input" && ["text", "search", "url", "tel", "password", "email", "number"].includes(String(this.type).toLowerCase()))) {
    return this.disabled || this.readOnly ? { kind: "read_only" } : { kind: "editable" };
  }
  if (this.isContentEditable === true) return { kind: "editable" };
  if (tag === "select") return { kind: "select" };
  if (tag === "input") return { kind: "input", type: String(this.type).toLowerCase() };
  const popup = String(this.getAttribute("aria-haspopup") || "").toLowerCase();
  if (role === "combobox" || role === "listbox" || (popup !== "" && popup !== "false")) {
    return { kind: "popup", role: role || "button" };
  }
  return { kind: "other", role: role || tag || "element" };
}`;

// Enough arrow presses for a 0 to 100 slider end to end, twice over.
const SLIDER_MAX_KEY_PRESSES = 250;

const SLIDER_HORIZONTAL_KEYS = { raise: "ArrowRight", lower: "ArrowLeft" };
const SLIDER_VERTICAL_KEYS = { raise: "ArrowUp", lower: "ArrowDown" };
const SLIDER_OPPOSITE_KEY: Record<string, string> = {
  ArrowRight: "ArrowLeft",
  ArrowLeft: "ArrowRight",
  ArrowUp: "ArrowDown",
  ArrowDown: "ArrowUp",
};

// Page sliders often step in tenths, which add up to values like
// 0.30000000000000004; those count as the value asked for.
function sameSliderValue(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

type SliderState = {
  kind: "range" | "aria";
  value: number | null;
  min: number | null;
  max: number | null;
  /** For a range input, the value it would take for the requested one. */
  nearest: number | null;
  disabled: boolean;
  /** The slider says it runs up and down. */
  vertical: boolean;
};

function sliderState(value: unknown): SliderState | null {
  if (!isRecord(value) || (value.kind !== "range" && value.kind !== "aria")) return null;
  const number = (field: unknown): number | null =>
    typeof field === "number" && Number.isFinite(field) ? field : null;
  return {
    kind: value.kind,
    value: number(value.value),
    min: number(value.min),
    max: number(value.max),
    nearest: number(value.nearest),
    disabled: value.disabled === true,
    vertical: value.vertical === true,
  };
}

// A native range input, or an element with role slider and its ARIA value. A
// control is disabled the way a person meets it: disabled itself or by a
// disabled fieldset, or marked aria-disabled on itself or an ancestor.
const SLIDER_STATE_FUNCTION = `function(expected) {
  if (!(this instanceof Element) || !this.isConnected) return { kind: "other" };
  const number = (text) => {
    if (text === null || text === undefined || String(text).trim() === "") return null;
    const parsed = Number(text);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const disabled = this.matches(":disabled") || this.closest('[aria-disabled="true"]') !== null;
  if (String(this.tagName || "").toLowerCase() === "input" && String(this.type).toLowerCase() === "range") {
    let nearest = null;
    if (typeof expected === "number") {
      const probe = this.ownerDocument.createElement("input");
      probe.type = "range";
      for (const name of ["min", "max", "step"]) if (this.hasAttribute(name)) probe.setAttribute(name, this.getAttribute(name));
      probe.value = String(expected);
      nearest = Number(probe.value);
    }
    return {
      kind: "range",
      value: number(this.value),
      min: number(this.min) ?? 0,
      max: number(this.max) ?? 100,
      nearest,
      disabled,
      vertical: false,
    };
  }
  if (String(this.getAttribute("role") || "").toLowerCase() !== "slider") return { kind: "other" };
  return {
    kind: "aria",
    value: number(this.getAttribute("aria-valuenow")),
    min: number(this.getAttribute("aria-valuemin")),
    max: number(this.getAttribute("aria-valuemax")),
    disabled,
    vertical: String(this.getAttribute("aria-orientation") || "").toLowerCase() === "vertical",
  };
}`;

// Sets a native range input through the prototype setter, which bypasses the
// per-instance value trackers frameworks install, then notifies listeners as
// a drag does.
const SET_RANGE_VALUE_FUNCTION = `async function(expected) {
  if (!(this instanceof HTMLInputElement) || !this.isConnected) return { kind: "gone" };
  if (this.matches(":disabled") || this.closest('[aria-disabled="true"]') !== null) return { kind: "disabled" };
  const view = this.ownerDocument.defaultView;
  const setter = Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "value").set;
  this.focus();
  setter.call(this, String(expected));
  this.dispatchEvent(new view.Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new view.Event("change", { bubbles: true }));
  await Promise.resolve();
  return this.isConnected && Number(this.value) === Number(expected) ? { kind: "set" } : { kind: "lost" };
}`;

const TAB_DISCONNECTED_UNDER_INPUT =
  "The tab disconnected while browser input was being sent. Check the current tabs before continuing; do not repeat the action automatically.";

const CONFIRM_EDITABLE_VALUE_FUNCTION = `async function(expected) {
  await Promise.resolve();
  if (!(this instanceof Element)) return false;
  // The page removed the field in reaction to the input (a one-time-code
  // form that submits itself and re-renders): the input arrived.
  if (!this.isConnected) return "removed";
  const tag = String(this.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea") {
    const actual = String(this.value);
    const wanted = String(expected);
    if (actual === wanted) return true;
    // A field that groups digits as they are typed (card, phone and account
    // numbers) holds the same digits. No stripping of digits, letters,
    // decimal points, slashes or other meaningful changes.
    if (/^[0-9\\s-]+$/.test(actual) && /^[0-9\\s-]+$/.test(wanted) &&
      actual.replace(/[\\s-]/g, "") === wanted.replace(/[\\s-]/g, "")) return true;
    // A phone field formats the number as it is typed: brackets around the
    // area code, or the country code put in front ("+47 412 34 567" for
    // "41234567", "+44 7700 900123" for "07700 900123"). Only phone-length
    // numbers, and a "+" the requested value had is never dropped.
    const phone = /^\\+?[0-9\\s()-]+$/;
    if (!phone.test(actual.trim()) || !phone.test(wanted.trim())) return false;
    const actualDigits = actual.replace(/[^0-9]/g, "");
    const wantedDigits = wanted.replace(/[^0-9]/g, "");
    if (wantedDigits.length < 6) return false;
    const actualInternational = actual.trim().startsWith("+");
    const wantedInternational = wanted.trim().startsWith("+");
    if (actualInternational === wantedInternational) return actualDigits === wantedDigits;
    if (!actualInternational) return false;
    return [wantedDigits, wantedDigits.replace(/^0/, "")].some((national) =>
      actualDigits.length - national.length >= 1 && actualDigits.length - national.length <= 3 &&
      actualDigits.endsWith(national));
  }
  if (this.isContentEditable === true) return String(this.textContent || "") === String(expected);
  return false;
}`;

const NATIVE_DATE_TIME_FORMATS: Readonly<Record<string, string>> = {
  date: "YYYY-MM-DD",
  time: "HH:MM in 24-hour time, optionally HH:MM:SS",
  "datetime-local": "YYYY-MM-DDTHH:MM",
  month: "YYYY-MM",
  week: "YYYY-Www",
};

// Resolves a native date/time input from the input itself or from one of the
// parts in its user-agent shadow root. Inputs cannot host author shadow roots,
// so a shadow root whose host is an input is always the browser's own.
const NATIVE_DATE_TIME_HOST_SOURCE = `
  const nativeDateTimeHost = (node) => {
    let element = node;
    for (let depth = 0; depth < 4 && element; depth++) {
      if (String(element.tagName || "").toLowerCase() === "input") break;
      const root = typeof element.getRootNode === "function" ? element.getRootNode() : null;
      element = root && root.host ? root.host : null;
    }
    if (!element || String(element.tagName || "").toLowerCase() !== "input") return null;
    const type = String(element.type || "").toLowerCase();
    return ${JSON.stringify(Object.keys(NATIVE_DATE_TIME_FORMATS))}.includes(type) ? element : null;
  };`;

const INSPECT_NATIVE_DATE_TIME_FILL_FUNCTION = `function(expected) {${NATIVE_DATE_TIME_HOST_SOURCE}
  const input = nativeDateTimeHost(this);
  if (!input) return { kind: "other" };
  const type = String(input.type).toLowerCase();
  const part = input !== this;
  if (input.disabled || input.readOnly) return { kind: "not_editable", type, part };
  const probe = input.ownerDocument.createElement("input");
  probe.type = type;
  probe.value = String(expected);
  if (probe.value !== String(expected)) return { kind: "invalid_value", type, part };
  return { kind: "native", type, part };
}`;

// The prototype setter bypasses per-instance value trackers that frameworks
// install, so their input listeners see the change as user input.
const SET_NATIVE_DATE_TIME_VALUE_FUNCTION = `async function(expected) {${NATIVE_DATE_TIME_HOST_SOURCE}
  const input = nativeDateTimeHost(this);
  if (!input || !input.isConnected) return false;
  const view = input.ownerDocument.defaultView;
  const setter = Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "value").set;
  input.focus();
  setter.call(input, String(expected));
  input.dispatchEvent(new view.Event("input", { bubbles: true, composed: true }));
  input.dispatchEvent(new view.Event("change", { bubbles: true }));
  await Promise.resolve();
  return input.isConnected && input.value === String(expected);
}`;

function cssString(value: string): string {
  return value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"').replace(/\r?\n/gu, "\\a ");
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

function stringField(value: Record<string, unknown>, key: string): string | null {
  return typeof value[key] === "string" ? value[key] : null;
}

function browserDialog(params: Record<string, unknown>, openedAt: string): BrowserDialog {
  const type = ["alert", "confirm", "prompt", "beforeunload"].includes(String(params.type))
    ? String(params.type)
    : "alert";
  return BrowserDialog.parse({
    type,
    message: boundedTextField(params.message, 8_192) ?? "",
    defaultPrompt: boundedTextField(params.defaultPrompt, 32_768) ?? "",
    openedAt,
  });
}

/** A CDP Runtime timestamp (milliseconds since the epoch) as an ISO time. */
function runtimeTimestamp(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function consoleLevel(value: unknown): BrowserDiagnosticEntry["level"] {
  if (value === "debug") return "debug";
  if (value === "error" || value === "assert") return "error";
  if (value === "warning") return "warning";
  return "info";
}

/** Console text with each argument redacted before it is clipped and joined:
 * a secret clipped mid-argument and followed by more text would otherwise
 * survive as an unrecognizable prefix. */
function consoleMessage(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return "Console event";
  const text = value
    .slice(0, 100)
    .map((entry) => remoteObjectText(entry))
    .filter(Boolean)
    .join(" ")
    .slice(0, 8_192);
  return text || "Console event";
}

function remoteObjectText(value: unknown): string {
  if (!isRecord(value)) return "";
  if (value.value !== undefined) {
    if (typeof value.value === "string") return value.value.slice(0, 4_096);
    try {
      return (JSON.stringify(value.value) ?? "").slice(0, 4_096);
    } catch {
      return "[unserializable value]";
    }
  }
  if (typeof value.description === "string") return value.description.slice(0, 4_096);
  return typeof value.type === "string" ? `[${value.type.slice(0, 128)}]` : "";
}

function exceptionMessage(details: Record<string, unknown>): string {
  const exception = isRecord(details.exception) ? details.exception : {};
  const text =
    typeof exception.description === "string"
      ? exception.description
      : typeof details.text === "string"
        ? details.text
        : null;
  return text === null ? "Unhandled page exception" : text.slice(0, 8_192);
}

function boundedTextField(value: unknown, maxLength: number): string | null {
  return typeof value === "string" ? value.slice(0, maxLength) : null;
}

function boundedUrlField(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return value.slice(0, 16_384);
}

function boundedMethod(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) return "GET";
  return value.slice(0, 32);
}

function boundMap<K, V>(map: Map<K, V>, maximum: number): void {
  while (map.size > maximum) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

function boundedNonnegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`browser ${label} must be a nonnegative integer`);
  }
  return value;
}

function boundedPositiveInteger(value: number, maximum: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`browser ${label} must be a positive bounded integer`);
  }
  return value;
}

/** Chrome's answer to a Runtime call on a page that has no JavaScript context
 * at that moment: one between documents, or one whose document was replaced
 * while the call ran. */
function missingExecutionContext(error: unknown): boolean {
  return (
    error instanceof CdpProtocolError &&
    /(cannot find (default )?(execution )?context|execution context was destroyed)/iu.test(
      error.message,
    )
  );
}

/** A wait length as people say it: "30 s", or "1.5 s" below ten seconds. */
function formatSeconds(ms: number): string {
  const seconds = ms / 1_000;
  return `${seconds < 10 ? Math.round(seconds * 10) / 10 : Math.round(seconds)} s`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function dimensionsRecord(
  value: unknown,
  includeOffset: boolean,
): { x: number; y: number; width: number; height: number } {
  if (!isRecord(value)) throw new PageNotLaidOutError();
  const width = numberField(value, includeOffset ? "clientWidth" : "width");
  const height = numberField(value, includeOffset ? "clientHeight" : "height");
  const x = includeOffset ? (numberField(value, "pageX") ?? 0) : 0;
  const y = includeOffset ? (numberField(value, "pageY") ?? 0) : 0;
  if (width === null || height === null || width <= 0 || height <= 0) {
    throw new PageNotLaidOutError();
  }
  return { x, y, width, height };
}

/** Chromium reported no usable page size: a tab a relaunched browser has just
 * restored, or one still loading, has not laid out its page yet. */
class PageNotLaidOutError extends Error {
  constructor() {
    super("CDP returned invalid page dimensions");
    this.name = "PageNotLaidOutError";
  }
}

function numberField(value: Record<string, unknown>, key: string): number | null {
  const candidate = value[key];
  return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : null;
}

function finiteScale(value: number): number {
  if (!Number.isFinite(value) || value <= 0 || value > 100) {
    throw new Error("browser frame has an invalid scale");
  }
  return value;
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

function frameStreamProfileKey(options: NormalizedBrowserFrameStreamOptions): string {
  return [
    options.format,
    options.quality,
    options.maxWidth,
    options.maxHeight,
    options.everyNthFrame,
  ].join(":");
}

function transportError(value: unknown): Error {
  return value instanceof Error ? value : new CdpTransportError("browser media stream failed");
}

function parseUserAgentMetadata(value: unknown): BrowserUserAgentMetadata {
  if (!isRecord(value) || typeof value.mobile !== "boolean") {
    throw new Error("browser returned invalid User-Agent metadata");
  }
  const metadata: BrowserUserAgentMetadata = {
    platform: userAgentMetadataString(value.platform),
    platformVersion: userAgentMetadataString(value.platformVersion),
    architecture: userAgentMetadataString(value.architecture),
    model: userAgentMetadataString(value.model),
    mobile: value.mobile,
  };
  const brands = userAgentBrandList(value.brands);
  const fullVersionList = userAgentBrandList(value.fullVersionList);
  const bitness = optionalUserAgentMetadataString(value.bitness);
  const formFactors = userAgentStringList(value.formFactors);
  if (brands) metadata.brands = brands;
  if (fullVersionList) metadata.fullVersionList = fullVersionList;
  if (bitness !== undefined) metadata.bitness = bitness;
  if (typeof value.wow64 === "boolean") metadata.wow64 = value.wow64;
  if (formFactors) metadata.formFactors = formFactors;
  return metadata;
}

function userAgentBrandList(value: unknown): Array<{ brand: string; version: string }> | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length > 32) {
    throw new Error("browser returned invalid User-Agent brands");
  }
  return value.map((entry) => {
    if (!isRecord(entry)) throw new Error("browser returned invalid User-Agent brand");
    return {
      brand: userAgentMetadataString(entry.brand),
      version: userAgentMetadataString(entry.version),
    };
  });
}

function userAgentStringList(value: unknown): string[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length > 32) {
    throw new Error("browser returned invalid User-Agent form factors");
  }
  return value.map(userAgentMetadataString);
}

function optionalUserAgentMetadataString(value: unknown): string | undefined {
  return value === undefined ? undefined : userAgentMetadataString(value);
}

function userAgentMetadataString(value: unknown): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > 512 || /[\r\n\0]/u.test(value)) {
    throw new Error("browser returned invalid User-Agent metadata");
  }
  return value;
}

function normalizeLocale(value: string): string {
  return value.replaceAll("_", "-").toLocaleLowerCase();
}

function webOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new InteractionDefiniteDriverError(
      "invalid_action",
      "browser permission control requires an HTTP(S) top-level document",
    );
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin === "null") {
    throw new InteractionDefiniteDriverError(
      "invalid_action",
      "browser permission control requires an HTTP(S) top-level document",
    );
  }
  return url.origin;
}

/** A frame document's origin for its accessibility description, if it has one. */
function frameOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const origin = new URL(value).origin;
    return origin === "null" ? null : origin.slice(0, 2_048);
  } catch {
    return null;
  }
}

function parseFrameTree(
  value: Record<string, unknown>,
  state: { count: number } = { count: 0 },
): PageFrameTree {
  state.count += 1;
  if (state.count > MAX_FRAME_TREES) {
    throw new Error("CDP frame tree exceeds its bounded envelope");
  }
  if (!isRecord(value.frame)) throw new Error("CDP returned an invalid frame tree");
  const frame = value.frame;
  if (
    typeof frame.id !== "string" ||
    typeof frame.loaderId !== "string" ||
    typeof frame.url !== "string"
  ) {
    throw new Error("CDP returned an invalid frame");
  }
  const rawChildren = value.childFrames;
  if (rawChildren !== undefined && !Array.isArray(rawChildren)) {
    throw new Error("CDP returned invalid child frames");
  }
  return {
    frame: { id: frame.id, loaderId: frame.loaderId, url: frame.url },
    childFrames: (rawChildren ?? []).map((child) => {
      if (!isRecord(child)) throw new Error("CDP returned an invalid child frame");
      return parseFrameTree(child, state);
    }),
  };
}

function flattenFrameTree(root: PageFrameTree): MainFrame[] {
  const frames: MainFrame[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.shift()!;
    frames.push(current.frame);
    pending.unshift(...current.childFrames);
  }
  return frames;
}

function frameTreeFingerprint(frames: readonly MainFrame[]): string {
  return frames.map((frame) => `${frame.id}\0${frame.loaderId}`).join("\n");
}

/** In a raw CDP frame tree, the frame ids from `frameId` up to the tree's
 * root, and the id of the frame the root names as its parent (a
 * cross-origin frame's, rendered by another session); null when the frame
 * is not in the tree. */
function framePath(
  tree: unknown,
  frameId: string,
): { frames: string[]; parentId: string | null } | null {
  if (!isRecord(tree) || !isRecord(tree.frame)) return null;
  const rootParent = typeof tree.frame.parentId === "string" ? tree.frame.parentId : null;
  const pending: Array<{ node: Record<string, unknown>; path: string[] }> = [
    { node: tree, path: [] },
  ];
  for (let visited = 0; pending.length > 0 && visited < MAX_FRAME_TREES; visited += 1) {
    const { node, path } = pending.pop()!;
    if (!isRecord(node.frame) || typeof node.frame.id !== "string") continue;
    const here = [node.frame.id, ...path];
    if (node.frame.id === frameId) return { frames: here, parentId: rootParent };
    if (Array.isArray(node.childFrames))
      for (const child of node.childFrames)
        if (isRecord(child)) pending.push({ node: child, path: here });
  }
  return null;
}

function isSelectorList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((selector) => typeof selector === "string");
}

/**
 * Chromium's refusal of a DOM node id its current document no longer holds,
 * as after the page navigated. It shares its error code with an invalid
 * selector's refusal ("DOM Error while querying"), so only the message tells
 * them apart.
 */
function cdpNodeGone(error: unknown): boolean {
  return error instanceof CdpProtocolError && /could not find node/i.test(error.message);
}

/** Answer an authenticating proxy for every page, worker and new tab of the
 * browser. Browser-wide request interception is the only CDP surface that
 * reaches proxy challenges, so each request pauses briefly and is continued
 * unchanged; only a challenge from the proxy itself receives the
 * credentials, and every other challenge keeps the browser's default. */
async function answerProxyChallenges(
  connection: BrowserCdpConnection,
  credentials: { username: string; password: string },
): Promise<Array<() => void>> {
  const unsubscribe = [
    connection.on("Fetch.requestPaused", (event) => {
      const requestId = event.params.requestId;
      if (typeof requestId !== "string") return;
      void connection.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
    }),
    connection.on("Fetch.authRequired", (event) => {
      const requestId = event.params.requestId;
      if (typeof requestId !== "string") return;
      const challenge = event.params.authChallenge;
      const fromProxy = isRecord(challenge) && challenge.source === "Proxy";
      void connection
        .send("Fetch.continueWithAuth", {
          requestId,
          authChallengeResponse: fromProxy
            ? {
                response: "ProvideCredentials",
                username: credentials.username,
                password: credentials.password,
              }
            : { response: "Default" },
        })
        .catch(() => undefined);
    }),
  ];
  try {
    await connection.send("Fetch.enable", {
      handleAuthRequests: true,
      patterns: [{ urlPattern: "*" }],
    });
  } catch (error) {
    for (const stop of unsubscribe) stop();
    throw error;
  }
  return unsubscribe;
}

async function assertOwnedCdpProcess(
  connection: BrowserCdpConnection,
  process: OwnedManagedBrowserProcess,
) {
  if ((await ownedCdpProcessId(connection)) !== process.pid)
    throw new Error("CDP endpoint does not identify the exact owned browser process");
}

async function ownedCdpProcessId(connection: BrowserCdpConnection): Promise<number> {
  const result = await connection.send<{ processInfo?: unknown }>(
    "SystemInfo.getProcessInfo",
    {},
    { timeoutMs: 2_000 },
  );
  if (!Array.isArray(result.processInfo))
    throw new Error("owned browser CDP process identity is unavailable");
  const browsers = result.processInfo.filter(
    (value: unknown): value is { type: string; id: number } =>
      typeof value === "object" &&
      value !== null &&
      (value as { type?: unknown }).type === "browser",
  );
  const pid = browsers[0]?.id;
  if (
    browsers.length !== 1 ||
    !Number.isSafeInteger(pid) ||
    pid === undefined ||
    pid < 2 ||
    pid > 2_147_483_647
  ) {
    throw new Error("CDP endpoint does not identify the exact owned browser process");
  }
  return pid;
}

function isNavigationTimeout(error: unknown): boolean {
  return (
    !(error instanceof NavigationNotAnsweredError) &&
    (error instanceof CdpCommandTimeoutError ||
      (error instanceof InteractionDefiniteDriverError && error.code === "timeout"))
  );
}

/** The tab's attachment ended, or another replaced it, while an operation on
 * it was queued or under way: Chrome ends it when another extension adds a
 * frame to the page, and its detach can arrive between two commands of one
 * read. */
class AttachmentChangedError extends InteractionDefiniteDriverError {
  constructor() {
    super("target_stale", "Browser tab attachment changed");
    this.name = "AttachmentChangedError";
  }
}

/** The page committed a new document after an action found its element and
 * before its first input event: nothing was sent to either document. */
class DocumentMovedBeforeInputError extends InteractionDefiniteDriverError {
  constructor(message: string) {
    super("document_stale", message);
    this.name = "DocumentMovedBeforeInputError";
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

/** The server never answered and the tab stopped loading: unlike a slow
 * page, nothing will appear in it later. */
class NavigationNotAnsweredError extends InteractionDefiniteDriverError {
  constructor(timeoutMs: number) {
    super(
      "timeout",
      `browser could not load the requested URL: its server did not respond within ${Math.round(
        timeoutMs / 1_000,
      )} seconds`,
      true,
    );
    this.name = "NavigationNotAnsweredError";
    this.failureReason = "destination_not_answered";
  }
}

/** A page an action opened in its tab never answered, and the browser stopped
 * loading it: the tab keeps the page the action ran on. */
class ActionNavigationNotAnsweredError extends InteractionDefiniteDriverError {
  constructor(url: string, timeoutMs: number) {
    let origin = "";
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:")
        origin = ` (${parsed.origin})`;
    } catch {
      // No address to name.
    }
    super(
      "timeout",
      `the page it opened${origin} did not load: its website did not answer within ${Math.round(
        timeoutMs / 1_000,
      )} seconds, so the browser stopped loading it and the tab still shows the previous page`,
      false,
    );
    this.name = "ActionNavigationNotAnsweredError";
    this.failureReason = "destination_not_answered";
  }
}

/** Chromium reports a page that could not load (DNS, connection, TLS, ...)
 * as a `net::ERR_*` navigation error after committing its error page. Other
 * navigation errors, such as an invalid URL, leave no page for the URL. */
function isPageLoadError(errorText: string): boolean {
  return /^net::ERR_[A-Z0-9_]+$/u.test(errorText);
}

const DESTINATION_CONNECTION_LOAD_ERRORS = new Set([
  "net::ERR_CONNECTION_REFUSED",
  "net::ERR_CONNECTION_RESET",
  "net::ERR_CONNECTION_CLOSED",
  "net::ERR_CONNECTION_ABORTED",
  "net::ERR_CONNECTION_FAILED",
  "net::ERR_CONNECTION_TIMED_OUT",
  "net::ERR_ADDRESS_UNREACHABLE",
  "net::ERR_TIMED_OUT",
]);

const DESTINATION_RESPONSE_LOAD_ERRORS = new Set([
  "net::ERR_EMPTY_RESPONSE",
  "net::ERR_INVALID_RESPONSE",
  "net::ERR_INVALID_HTTP_RESPONSE",
  "net::ERR_TOO_MANY_REDIRECTS",
  "net::ERR_INVALID_REDIRECT",
  "net::ERR_RESPONSE_HEADERS_TOO_BIG",
  "net::ERR_RESPONSE_HEADERS_TRUNCATED",
  "net::ERR_RESPONSE_HEADERS_MULTIPLE_CONTENT_LENGTH",
  "net::ERR_RESPONSE_HEADERS_MULTIPLE_CONTENT_DISPOSITION",
  "net::ERR_RESPONSE_HEADERS_MULTIPLE_LOCATION",
  "net::ERR_CONTENT_DECODING_FAILED",
  "net::ERR_CONTENT_LENGTH_MISMATCH",
  "net::ERR_INCOMPLETE_CHUNKED_ENCODING",
  "net::ERR_INVALID_CHUNKED_ENCODING",
  "net::ERR_HTTP2_PROTOCOL_ERROR",
]);

/**
 * The operator-only reason for a page load error that is the website's own:
 * its name does not exist, it refused or dropped the connection, its TLS
 * failed, or it sent a response the browser cannot use. Errors that can be the
 * browser's or its network's (a proxy or tunnel, no network, a network
 * change, a blocked or aborted load, a failing resolver) have none, so they
 * keep counting as the browser's failures.
 */
export function destinationLoadFailureReason(
  errorText: string,
): InteractionDestinationFailureReason | undefined {
  if (errorText === "net::ERR_NAME_NOT_RESOLVED") return "destination_name_not_resolved";
  if (DESTINATION_CONNECTION_LOAD_ERRORS.has(errorText)) return "destination_connection_failed";
  if (/^net::ERR_(?:CERT_|CERTIFICATE_|SSL_|BAD_SSL_)[A-Z0-9_]+$/u.test(errorText))
    return "destination_tls_failed";
  if (DESTINATION_RESPONSE_LOAD_ERRORS.has(errorText)) return "destination_response_invalid";
  return undefined;
}
