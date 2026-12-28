import {
  BrowserObservation,
  type BrowserObservation as BrowserObservationValue,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import { InteractionControllerError, InteractionDefiniteDriverError } from "@opengeni/interaction";
import { CdpCommandTimeoutError } from "../cdp";
import { BrowserFrames } from "./frames";
import {
  FRAME_CAPTURE_TIMEOUT_MS,
  UNDRAWN_SURFACE_TIMED_OUT,
  delay,
  missingExecutionContext,
  numberField,
} from "./limits";
import type {
  BrowserCdpConnection,
  LayoutMetrics,
  MeasuredViewport,
  TargetState,
  ViewportEmulation,
} from "./types";

/** The size a tab is shown at and the measurements taken from it. @internal */
export class BrowserViewport extends BrowserFrames {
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
   * change what it reports; null when it cannot be read (between documents,
   * or a window not laid out yet), and "busy" when the page did not answer. */
  protected async measureViewport(state: TargetState): Promise<MeasuredViewport | "busy" | null> {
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
    })().catch((error: unknown) => (error instanceof CdpCommandTimeoutError ? "busy" : null));
    if (response === "busy") return response;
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

/** What a page reports for its size, screen and scale, read to check that a
 * viewport change took. */
const MEASURE_VIEWPORT_EXPRESSION =
  "({width:innerWidth,height:innerHeight,screenWidth:screen.width,screenHeight:screen.height,deviceScaleFactor:devicePixelRatio})";

export const VIEWPORT_NOT_TAKEN_MESSAGE =
  "The viewport change was sent, but the tab did not take that size. Observe the tab to see its size now.";

export const VIEWPORT_RESET_NOT_TAKEN_MESSAGE =
  "The viewport reset was sent, but the tab did not return to its own size and scale. Observe the tab to see its size now.";

export const VIEWPORT_PAGE_BUSY_MESSAGE =
  "The browser applied the new size, but the page was still busy laying itself out at it after 10 s, so the size could not be checked. Observe the tab again shortly to see its size; reload it only if its page is still not answering then.";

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
