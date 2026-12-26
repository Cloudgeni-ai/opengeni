import {
  InteractionControllerError,
  InteractionDefiniteDriverError,
  InteractionOutcomeUnknownDriverError,
} from "@opengeni/interaction";
import {
  CdpCommandTimeoutError,
  CdpProtocolError,
  CdpSessionDetachedError,
  CdpTransportError,
} from "../cdp";
import {
  type BrowserImageFrame,
  decodeBoundedBase64Image,
  fitImageWithin,
  imageDimensions,
} from "../media";
import {
  FRAME_CAPTURE_FAILURE_LIMIT,
  FRAME_CAPTURE_TIMEOUT_MS,
  SCREENSHOT_CAPTURE_TIMEOUT_MS,
  UNDRAWN_SURFACE_TIMED_OUT,
  delay,
  finiteScale,
} from "./limits";
import { CaptureBusyError, DialogOpenedSignal, frameStreamDiagnostic } from "./page-errors";
import {
  DOCUMENT_SHOWN_EXPRESSION,
  HIDDEN_TAB_DRAW_ATTEMPTS,
  HIDDEN_TAB_DRAW_RETRY_MS,
  HIDDEN_TAB_DRAW_TIMEOUT_MS,
  HIDDEN_TAB_NOT_DRAWN_MESSAGE,
  NEXT_PRESENTED_FRAME_EXPRESSION,
} from "./presented-frames";
import type {
  BrowserFrameStreamHealth,
  FrameStreamHealthState,
  MeasuredViewport,
  TargetScreencast,
  TargetState,
} from "./types";
import { BrowserViewport, VIEWPORT_PAGE_BUSY_MESSAGE } from "./viewport";

// A screenshot stream is the compatibility floor for every Chromium build.
// Keep it interactive even when Page.startScreencast is unavailable or a
// background target never produces screencast events.
const FRAME_FALLBACK_INTERVAL_MS = 100;

/** How long a viewport change waits, from sending the size, for the page to
 * finish its resize work before it reports the page busy instead of checking
 * the size. */
const VIEWPORT_LAYOUT_TIMEOUT_MS = 10_000;

const CONNECTED_CHROME_CAPTURE_ASK_AGAIN_MS = 1_000;

/** Small requests still sent, one a CONNECTED_CHROME_CAPTURE_ASK_AGAIN_MS,
 * after the caller gave up on a full-page capture of a tab behind another,
 * so Chrome answers it and puts the tab back (see captureFullPageBehind). */
const HELD_FULL_PAGE_ASKS = 3;

/** Longest a capture waits to learn whether its tab is shown; past it the tab
 * counts as shown. */
const TAB_SHOWN_TIMEOUT_MS = 1_000;

/** Chromium refuses a capture of a tab that has no drawn surface yet (a tab a
 * relaunched browser just restored, or one whose renderer is still starting)
 * instead of waiting for it. It draws within moments, so a capture retries
 * until the capture deadline and then gives up with a plain reason. */
const UNDRAWN_SURFACE_REFUSAL = "Unable to capture screenshot";

/** A request that only has Chrome draw a tab again, for a capture still
 * waiting for a redraw (see captureAskingAgain and captureFullPageBehind):
 * unclipped and never beyond the viewport, so Chromium changes no setting
 * for it, and at the smallest JPEG quality, since its own image is not used. */
function askAgainParams(): Record<string, unknown> {
  return { format: "jpeg", quality: 1, fromSurface: true, captureBeyondViewport: false };
}

/** Live frames for people watching a tab, and the captures that stand in when the browser stops sending them. @internal */
export class BrowserFrameStream extends BrowserViewport {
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

  /** Sends the command that sets or clears the tab's emulated size and returns
   * when the page must be done with it. The browser applies the size itself,
   * but its answer can wait for the page's resize work, so no answer by then
   * is a busy page, for applyViewportChange to report. */
  protected async sendSize(
    state: TargetState,
    method: "Emulation.setDeviceMetricsOverride" | "Emulation.clearDeviceMetricsOverride",
    params: Readonly<Record<string, unknown>> = {},
    onSent?: () => void,
  ): Promise<number> {
    const deadline = Date.now() + VIEWPORT_LAYOUT_TIMEOUT_MS;
    try {
      await this.sendActionTarget(state, method, params, {
        timeoutMs: VIEWPORT_LAYOUT_TIMEOUT_MS,
        ...(onSent ? { onSent } : {}),
      });
    } catch (error) {
      if (!(error instanceof CdpCommandTimeoutError)) throw error;
      return Date.now();
    }
    return deadline;
  }

  /** Sends a viewport change and checks that the page took it, sending it
   * once more when it did not. `send` returns the deadline of sendSize. The
   * change is already sent when this fails, so the tab's size is then unknown
   * rather than unchanged. */
  protected async applyViewportChange(
    state: TargetState,
    send: () => Promise<number>,
    took: (measured: MeasuredViewport) => boolean,
    failure: string,
  ): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // A page still laying itself out at the new size can be read only once
      // that is done, and one that starts its resize work a moment later can
      // draw a frame first and then not answer the read. Sending the change
      // again meanwhile would wait on it too.
      const deadline = await send();
      let measured: MeasuredViewport | "busy" | null;
      do {
        const remaining = deadline - Date.now();
        if (remaining <= 0 || !(await this.presentFrame(state, remaining)))
          throw new InteractionOutcomeUnknownDriverError(
            "outcome_unknown",
            VIEWPORT_PAGE_BUSY_MESSAGE,
          );
        measured = await this.measureViewport(state);
      } while (measured === "busy");
      // An unreadable page does not confirm the change either.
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

/** An error's kind and CDP method, never its text (which can name pages). */
function frameFailureKind(error: unknown): string {
  if (error instanceof CdpProtocolError) return `CdpProtocolError:${error.method}:${error.code}`;
  if (error instanceof CdpCommandTimeoutError) return `CdpCommandTimeoutError:${error.method}`;
  if (error instanceof Error) return error.name || "Error";
  return typeof error;
}

function transportError(value: unknown): Error {
  return value instanceof Error ? value : new CdpTransportError("browser media stream failed");
}
