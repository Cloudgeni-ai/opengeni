import {
  BrowserDiagnosticBatch,
  type BrowserDiagnosticBatch as BrowserDiagnosticBatchValue,
  type BrowserDiagnosticKind,
  type BrowserDomReadRequest as BrowserDomReadRequestValue,
  BrowserObservation,
  type BrowserObservation as BrowserObservationValue,
  BrowserTargetState,
  type BrowserTargetState as BrowserTargetStateValue,
  INTERACTION_MAX_DIAGNOSTIC_ENTRIES,
  INTERACTION_PROTOCOL_VERSION,
  type InteractionSemanticNodeValue,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import { InteractionControllerError, InteractionDefiniteDriverError } from "@opengeni/interaction";
import { CdpCommandTimeoutError, CdpProtocolError, CdpResponseRefusedError } from "../cdp";
import {
  BROWSER_MEDIA_MAX_BYTES,
  type BrowserFrameStreamOptions,
  type BrowserFrameSubscription,
  type BrowserImageFrame,
  type BrowserScreenshotOptions,
  LatestBrowserFrameSubscription,
  type NormalizedBrowserFrameStreamOptions,
  assertImageDimensions,
  decodeBoundedBase64Image,
  imageDimensions,
  normalizeFrameStreamOptions,
  normalizeScreenshotOptions,
} from "../media";
import { emptyAccessibilitySnapshot } from "./accessibility-bounds";
import { BrowserAccessibilityReader } from "./accessibility-reader";
import { DialogBlockedError, dialogWork, withinReadBudget } from "./action-budget";
import {
  FRAME_CAPTURE_FAILURE_LIMIT,
  SCREENSHOT_CAPTURE_TIMEOUT_MS,
  UNANSWERED_PROBE_TIMEOUT_MS,
  delay,
  finiteScale,
} from "./limits";
import { withScrollPanels } from "./locators";
import { runtimeTimestamp } from "./page-diagnostics";
import { CaptureBusyError, PAGE_NOT_ANSWERING_MESSAGE, frameStreamDiagnostic } from "./page-errors";
import { DOM_READ_FUNCTION } from "./page-text";
import {
  LAYOUT_READ_EXPRESSION,
  SCROLLBAR_LAYOUT_EXPRESSION,
  type ScrollbarLayout,
} from "./scrollbar-layout";
import { SCROLL_PANELS_EXPRESSION } from "./scrolling";
import type { TargetInfo, TargetState } from "./types";

/** Recordings: at most about ten frames a second, at the live view's size. */
const RECORDING_FRAME_ACK_DELAY_MS = 100;

const RECORDING_FRAME_QUALITY = 70;

const RECORDING_FRAME_MAX_WIDTH = 1_280;

const RECORDING_FRAME_MAX_HEIGHT = 800;

/** A person's own Chrome cannot take the managed launch switch that copies a
 * fresh surface, so a capture of a tab another tab covers in its window waits
 * for a redraw Chrome may never show, while Chrome answers the next capture
 * request at once. Captures of a tab the connection reports as not in front
 * ask again every CONNECTED_CHROME_CAPTURE_ASK_AGAIN_MS while it has not
 * answered (see captureAskingAgain), and give up after this long with a plain reason instead of
 * the whole capture deadline; a capture of a tab shown, or not known to be
 * hidden, has the whole capture deadline. */
const CONNECTED_CHROME_CAPTURE_STALL_MS = 5_000;

const CONNECTED_CHROME_CAPTURE_STALLED =
  "browser screenshot stalled: Chrome did not draw this tab, which can happen while another tab is in front of it in its window; try again, or read it with browser_observe.";

/** Longest a viewport capture waits for the compositor to present a just
 * changed emulated viewport before publishing what it has. */
const STALE_SURFACE_SETTLE_MS = 1_500;

const MAX_FRAME_PROFILES_PER_TARGET = 4;

const MAX_FRAME_SUBSCRIPTIONS_PER_TARGET = 32;

/** Captures of a tab that keeps committing new documents before giving up. */
const SCREENSHOT_DOCUMENT_ATTEMPTS = 3;

/** Bound for each step that keeps scrollbar gutters during a full-page capture. */
const SCROLLBAR_STYLE_TIMEOUT_MS = 2_000;

/** What the agent reads from a page: observations, DOM reads, screenshots, recordings and diagnostics. @internal */
export class BrowserPageReader extends BrowserAccessibilityReader {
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

function frameStreamProfileKey(options: NormalizedBrowserFrameStreamOptions): string {
  return [
    options.format,
    options.quality,
    options.maxWidth,
    options.maxHeight,
    options.everyNthFrame,
  ].join(":");
}

function isSelectorList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((selector) => typeof selector === "string");
}
