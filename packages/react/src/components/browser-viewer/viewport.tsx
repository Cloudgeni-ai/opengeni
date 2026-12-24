import type {
  BrowserAction,
  BrowserActionBatch,
  BrowserActionReceipt,
  BrowserObservation,
} from "@opengeni/sdk/interaction";
import { LoaderCircleIcon } from "lucide-react";
import {
  type ClipboardEvent,
  type CompositionEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type WheelEvent,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { BrowserFrameStreamFailure } from "../../hooks/use-browser-frame-stream";
import type { BrowserFrameInputFence, useBrowserSession } from "../../hooks/use-browser-session";
import { copyTextToClipboard } from "../../lib/clipboard";
import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import { browserKey } from "../browser-input";
import { BrowserSelectControl } from "../browser-select-control";
import { BrowserFramePlaceholder } from "./frame-placeholder";
import {
  browserPoint,
  loadImage,
  paintCanvas,
  sameBrowserDocument,
  sameBrowserTarget,
  sameFrameFence,
  sameOptionalBrowserFrame,
} from "./frames";
import { SemanticBrowserFallback } from "./semantic-fallback";
import type { BrowserViewportFrame, PointerStart } from "./types";

export function BrowserViewport(props: {
  focusHandoffRef: { current: string | null };
  focusScope: string;
  frame: BrowserViewportFrame | null;
  /** The tab's last picture, shown dimmed until its live picture arrives. */
  placeholderFrame?: BrowserViewportFrame | null;
  /** The tab has moved on to a page the picture does not show yet. */
  pageLoading?: boolean | undefined;
  pageHint?: string | undefined;
  connectionState: string;
  supportsLiveFrames: boolean;
  connectionError: Error | null;
  streamFailure?: BrowserFrameStreamFailure | null;
  streamError?: Error | null;
  controlUnavailable: boolean;
  observation: ReturnType<typeof useBrowserSession>["observation"];
  mutating: boolean;
  clipboardEnabled: boolean;
  inputBatchAttachment?: {
    browserSessionId: string;
    controllerGeneration: string;
    targetId: string;
    fencedInputBatches?: true | undefined;
    focusedInputObservations?: true | undefined;
    expiresAt: string;
  } | null;
  activityLabel?: string | undefined;
  onAction: (
    action: BrowserAction | BrowserActionBatch,
    frame: BrowserFrameInputFence | null,
  ) => Promise<BrowserActionReceipt>;
  onReadClipboard: () => Promise<{ text: string }>;
  onObserveForInput: () => Promise<BrowserObservation>;
  onSelectFromObservation: (
    action: BrowserAction,
    observation: BrowserObservation,
  ) => Promise<BrowserActionReceipt>;
  onReconnect: () => void;
  reconnectLabel?: string | undefined;
  reconnectMessage?: string | undefined;
  onError: (cause: unknown) => void;
}) {
  const t = useOpenGeniText();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const [selectPopup, setSelectPopup] = useState<{
    observation: BrowserObservation | null;
    anchor: { x: number; y: number } | null;
  } | null>(null);
  const inputSequenceRef = useRef(0);
  const dismissSelectPopup = useCallback(() => {
    inputSequenceRef.current += 1;
    setSelectPopup({ observation: null, anchor: null });
  }, []);
  const composingRef = useRef(false);
  const pointerStartRef = useRef<PointerStart | null>(null);
  const lastClickRef = useRef<{
    at: number;
    x: number;
    y: number;
    frame: BrowserViewportFrame;
  } | null>(null);
  const wheelRef = useRef<{
    x: number;
    y: number;
    deltaX: number;
    deltaY: number;
    frame: BrowserViewportFrame;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const pendingTextRef = useRef<{
    text: string;
    frame: BrowserViewportFrame | null;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const actionRef = useRef(props.onAction);
  const readClipboardRef = useRef(props.onReadClipboard);
  const observeInputRef = useRef(props.onObserveForInput);
  const errorRef = useRef(props.onError);
  const actionTailRef = useRef<Promise<void>>(Promise.resolve());
  const actionQueueEpochRef = useRef(0);
  const queuedTypingRef = useRef<{
    actions: BrowserAction[];
    frame: BrowserFrameInputFence;
    epoch: number;
  } | null>(null);
  const queuedFrameRef = useRef<BrowserViewportFrame | null>(null);
  const currentFrameRef = useRef<BrowserViewportFrame | null>(props.frame);
  const paintedFrameRef = useRef<BrowserViewportFrame | null>(null);
  // Re-rendered only when the painted page changes, not on every picture.
  const [paintedFrame, setPaintedFrame] = useState<BrowserViewportFrame | null>(null);
  const [hintDismissed, setHintDismissed] = useState(false);
  const pageLoadingRef = useRef(false);
  const decodingFrameRef = useRef(false);
  const mountedRef = useRef(true);
  actionRef.current = props.onAction;
  readClipboardRef.current = props.onReadClipboard;
  observeInputRef.current = props.onObserveForInput;
  errorRef.current = props.onError;

  const clearBufferedInput = useCallback(() => {
    dismissSelectPopup();
    if (wheelRef.current?.timer) clearTimeout(wheelRef.current.timer);
    if (pendingTextRef.current?.timer) clearTimeout(pendingTextRef.current.timer);
    wheelRef.current = null;
    pendingTextRef.current = null;
    queuedTypingRef.current = null;
    pointerStartRef.current = null;
    lastClickRef.current = null;
    composingRef.current = false;
    if (inputRef.current) inputRef.current.value = "";
  }, [dismissSelectPopup]);

  const notePainted = useCallback((frame: BrowserViewportFrame) => {
    const previous = paintedFrameRef.current;
    paintedFrameRef.current = frame;
    if (!previous || !sameBrowserTarget(previous, frame)) setPaintedFrame(frame);
  }, []);

  const paintQueuedFrames = useCallback(() => {
    if (decodingFrameRef.current) return;
    decodingFrameRef.current = true;
    void (async () => {
      try {
        while (mountedRef.current) {
          const frame = queuedFrameRef.current;
          queuedFrameRef.current = null;
          if (!frame) break;

          let objectUrl: string | null = null;
          try {
            const blob = new Blob([frame.data], {
              type: frame.mediaType,
            });
            if (typeof createImageBitmap === "function") {
              const bitmap = await createImageBitmap(blob);
              try {
                const canvas = canvasRef.current;
                if (
                  mountedRef.current &&
                  canvas &&
                  currentFrameRef.current &&
                  sameBrowserDocument(frame, currentFrameRef.current)
                ) {
                  paintCanvas(canvas, bitmap, frame.width, frame.height);
                  notePainted(frame);
                }
              } finally {
                bitmap.close();
              }
              continue;
            }
            objectUrl = URL.createObjectURL(blob);
            const image = await loadImage(objectUrl);
            const canvas = canvasRef.current;
            if (
              mountedRef.current &&
              canvas &&
              currentFrameRef.current &&
              sameBrowserDocument(frame, currentFrameRef.current)
            ) {
              paintCanvas(canvas, image, frame.width, frame.height);
              notePainted(frame);
            }
          } catch (cause) {
            if (
              mountedRef.current &&
              currentFrameRef.current &&
              sameBrowserDocument(frame, currentFrameRef.current)
            )
              errorRef.current(cause);
          } finally {
            if (objectUrl) URL.revokeObjectURL(objectUrl);
          }
        }
      } finally {
        decodingFrameRef.current = false;
        if (mountedRef.current && queuedFrameRef.current) paintQueuedFrames();
      }
    })();
  }, [notePainted]);

  useLayoutEffect(() => {
    const keyboardInput = inputRef.current;
    const focusHandoff = props.focusHandoffRef;
    mountedRef.current = true;
    if (focusHandoff.current === props.focusScope) {
      keyboardInput?.focus({ preventScroll: true });
    }
    focusHandoff.current = null;
    return () => {
      // Only a same-target replacement may inherit focus the keyboard sink owned.
      if (document.activeElement === keyboardInput) {
        focusHandoff.current = props.focusScope;
      }
      mountedRef.current = false;
      actionQueueEpochRef.current += 1;
      queuedFrameRef.current = null;
      clearBufferedInput();
    };
  }, [clearBufferedInput, props.focusHandoffRef, props.focusScope]);

  useLayoutEffect(() => {
    // Input buffered against a page that is gone (the picture went away, or the
    // tab loaded another document) must not reach the next one.
    if (
      currentFrameRef.current &&
      (!props.frame || !sameBrowserDocument(currentFrameRef.current, props.frame))
    ) {
      actionQueueEpochRef.current += 1;
      clearBufferedInput();
    }
    currentFrameRef.current = props.frame;
    if (!props.frame) {
      queuedFrameRef.current = null;
      paintedFrameRef.current = null;
      setPaintedFrame(null);
      return;
    }
    queuedFrameRef.current = props.frame;
    paintQueuedFrames();
  }, [clearBufferedInput, paintQueuedFrames, props.frame]);

  const enqueue = useCallback(
    (
      action: BrowserAction,
      frame: BrowserFrameInputFence | null,
      after?: (receipt: BrowserActionReceipt) => Promise<void>,
      selectAnchor?: { x: number; y: number },
    ) => {
      // The picture shows a page the tab has left: input for it is dropped here,
      // as the controller's document fence would refuse it.
      if (frame && pageLoadingRef.current) return;
      const inputSequence = ++inputSequenceRef.current;
      setSelectPopup({ observation: null, anchor: null });
      // Detach image bytes even when the caller supplied a complete painted frame.
      frame = frame
        ? {
            browserSessionId: frame.browserSessionId,
            controllerGeneration: frame.controllerGeneration,
            targetId: frame.targetId,
            targetGeneration: frame.targetGeneration,
            documentGeneration: frame.documentGeneration,
            frameId: frame.frameId,
          }
        : null;
      const epoch = actionQueueEpochRef.current;
      const attachment = props.inputBatchAttachment;
      const canBatchTyping =
        action.type === "type" &&
        !after &&
        frame &&
        attachment?.fencedInputBatches === true &&
        attachment.browserSessionId === frame.browserSessionId &&
        attachment.controllerGeneration === frame.controllerGeneration &&
        attachment.targetId === frame.targetId &&
        Date.parse(attachment.expiresAt) > Date.now();
      const previous = queuedTypingRef.current;
      if (
        canBatchTyping &&
        frame &&
        previous &&
        previous.epoch === epoch &&
        sameFrameFence(previous.frame, frame) &&
        previous.actions.length < 16
      ) {
        // Keep every existing text/input event boundary. Only share transport.
        previous.actions.push(action);
        return;
      }
      const typing = canBatchTyping && frame ? { actions: [action], frame, epoch } : null;
      // Every non-typing action is an ordering barrier, including keys and paste.
      queuedTypingRef.current = typing;
      actionTailRef.current = actionTailRef.current
        .catch(() => undefined)
        .then(async () => {
          if (!mountedRef.current || epoch !== actionQueueEpochRef.current) return;
          if (queuedTypingRef.current === typing) queuedTypingRef.current = null;
          const dispatchedAction =
            typing && typing.actions.length > 1
              ? { type: "batch" as const, actions: typing.actions, fenceEachAction: true as const }
              : action;
          // Read after the epoch guard: a queued render callback can retain every
          // frame from that render even when its input fence contains no bytes.
          const receipt = await actionRef.current(dispatchedAction, frame);
          if (!mountedRef.current || epoch !== actionQueueEpochRef.current) return;
          // Alt+Down explicitly opens a native dropdown from the keyboard.
          // Existing controllers return focused-input metadata for clicks only,
          // so use the ordinary authorized read for this explicit gesture.
          const keyboardSelect =
            dispatchedAction.type === "press" && dispatchedAction.key === "Alt+ArrowDown";
          if ((selectAnchor || keyboardSelect) && inputSequence === inputSequenceRef.current) {
            const observation = keyboardSelect
              ? await observeInputRef.current()
              : receipt.observation;
            if (
              mountedRef.current &&
              epoch === actionQueueEpochRef.current &&
              inputSequence === inputSequenceRef.current &&
              observation
            ) {
              setSelectPopup({ observation, anchor: selectAnchor ?? null });
            }
          }
          await after?.(receipt);
        })
        .catch((cause) => {
          if (!mountedRef.current || epoch !== actionQueueEpochRef.current) return;
          // Do not replay or continue input collected behind a failed request.
          actionQueueEpochRef.current += 1;
          clearBufferedInput();
          errorRef.current(cause);
        });
    },
    [clearBufferedInput, props.inputBatchAttachment],
  );

  const point = useCallback(
    (frame: BrowserViewportFrame, clientX: number, clientY: number) =>
      browserPoint(canvasRef.current, frame, clientX, clientY),
    [],
  );

  const flushPendingText = useCallback(() => {
    const pending = pendingTextRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingTextRef.current = null;
    enqueue({ type: "type", text: pending.text }, pending.frame);
  }, [enqueue]);

  const flushPendingClick = useCallback(() => {
    lastClickRef.current = null;
  }, []);

  const flushPendingWheel = useCallback(() => {
    const batch = wheelRef.current;
    if (!batch) return;
    if (batch.timer) clearTimeout(batch.timer);
    wheelRef.current = null;
    enqueue(
      {
        type: "pointer",
        action: "scroll",
        x: batch.x,
        y: batch.y,
        deltaX: batch.deltaX,
        deltaY: batch.deltaY,
      },
      batch.frame,
    );
  }, [enqueue]);

  const pointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    const frame = paintedFrameRef.current;
    if (!frame || event.button !== 0) return;
    // Keep the hidden keyboard sink focused after the browser performs the
    // pointerdown default action for the canvas. Without preventing that
    // default, Chrome immediately moves focus back to the document and all
    // subsequent typing/paste is silently lost.
    event.preventDefault();
    dismissSelectPopup();
    flushPendingWheel();
    flushPendingText();
    pointerStartRef.current = {
      x: event.clientX,
      y: event.clientY,
      pointerId: event.pointerId,
      frame,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    inputRef.current?.focus({ preventScroll: true });
  };

  const pointerUp = (event: PointerEvent<HTMLCanvasElement>) => {
    const start = pointerStartRef.current;
    pointerStartRef.current = null;
    if (!start || start.pointerId !== event.pointerId) return;
    const from = point(start.frame, start.x, start.y);
    const to = point(start.frame, event.clientX, event.clientY);
    if (!from || !to) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5) {
      flushPendingClick();
      enqueue(
        {
          type: "pointer",
          action: "drag",
          x: from.x,
          y: from.y,
          endX: to.x,
          endY: to.y,
        },
        start.frame,
      );
      return;
    }
    const now = Date.now();
    const previous = lastClickRef.current;
    if (
      previous &&
      now - previous.at < 280 &&
      Math.hypot(previous.x - to.x, previous.y - to.y) < 6 &&
      sameFrameFence(previous.frame, start.frame)
    ) {
      lastClickRef.current = null;
      // The first click was already dispatched immediately. Tell CDP this is
      // the continuation (clickCount=2), so the page receives a true dblclick
      // without making every ordinary click wait for the double-click window.
      enqueue({ type: "pointer", action: "click", clickCount: 2, x: to.x, y: to.y }, start.frame);
      return;
    }
    lastClickRef.current = { at: now, x: to.x, y: to.y, frame: start.frame };
    const viewportBounds = canvasRef.current?.parentElement?.getBoundingClientRect();
    enqueue(
      { type: "pointer", action: "click", x: to.x, y: to.y },
      start.frame,
      undefined,
      viewportBounds
        ? { x: event.clientX - viewportBounds.left, y: event.clientY - viewportBounds.top + 8 }
        : undefined,
    );
  };

  const contextMenu = (event: MouseEvent<HTMLCanvasElement>) => {
    event.preventDefault();
    const frame = paintedFrameRef.current;
    if (!frame) return;
    flushPendingWheel();
    flushPendingText();
    flushPendingClick();
    const at = point(frame, event.clientX, event.clientY);
    if (at) enqueue({ type: "pointer", action: "click", x: at.x, y: at.y, button: "right" }, frame);
  };

  const wheel = (event: WheelEvent<HTMLCanvasElement>) => {
    dismissSelectPopup();
    const frame = paintedFrameRef.current;
    if (!frame) return;
    const at = point(frame, event.clientX, event.clientY);
    if (!at) return;
    flushPendingText();
    flushPendingClick();
    event.preventDefault();
    let pending = wheelRef.current;
    if (
      pending &&
      (!sameBrowserDocument(pending.frame, frame) ||
        Math.hypot(pending.x - at.x, pending.y - at.y) > 6)
    ) {
      flushPendingWheel();
      pending = null;
    }
    wheelRef.current = {
      x: at.x,
      y: at.y,
      deltaX: (pending?.deltaX ?? 0) + event.deltaX,
      deltaY: (pending?.deltaY ?? 0) + event.deltaY,
      frame,
      // Retain the first event's deadline so a continuous gesture keeps moving.
      timer: pending?.timer ?? setTimeout(flushPendingWheel, 45),
    };
  };

  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Candidate selection/editing belongs to the local IME. Forward only the
    // committed text; Enter must not submit the remote page during composition.
    // Safari can end composition before keydown while retaining keyCode 229.
    if (
      composingRef.current ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229
    ) {
      return;
    }
    dismissSelectPopup();
    flushPendingWheel();
    const command = event.metaKey || event.ctrlKey;
    if (
      props.clipboardEnabled &&
      command &&
      !event.altKey &&
      ["c", "v"].includes(event.key.toLowerCase())
    ) {
      flushPendingText();
      return;
    }
    const key = browserKey(event);
    if (!key) return;
    event.preventDefault();
    flushPendingText();
    flushPendingClick();
    enqueue({ type: "press", key }, paintedFrameRef.current);
  };

  const finishCopy = useCallback(async () => {
    const clipboard = await readClipboardRef.current();
    if (!mountedRef.current) return;
    if (clipboard.text.length === 0) return;
    if (!(await copyTextToClipboard(clipboard.text))) {
      throw new Error(t("browserViewer.browserTextCouldNotBe"));
    }
  }, [t]);

  const copy = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!props.clipboardEnabled) return;
    event.preventDefault();
    flushPendingWheel();
    flushPendingText();
    flushPendingClick();
    enqueue({ type: "clipboard", operation: "copy" }, paintedFrameRef.current, finishCopy);
  };

  const paste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!props.clipboardEnabled) return;
    event.preventDefault();
    flushPendingWheel();
    flushPendingText();
    flushPendingClick();
    enqueue(
      {
        type: "clipboard",
        operation: "paste",
        text: event.clipboardData.getData("text/plain"),
      },
      paintedFrameRef.current,
    );
  };

  const input = (value: string, nativeComposing = false) => {
    dismissSelectPopup();
    if (composingRef.current || nativeComposing) return;
    if (!value) return;
    flushPendingWheel();
    flushPendingClick();
    const pending = pendingTextRef.current;
    if (pending && sameOptionalBrowserFrame(pending.frame, paintedFrameRef.current)) {
      clearTimeout(pending.timer);
      pending.text += value;
      pending.timer = setTimeout(flushPendingText, 16);
    } else {
      flushPendingText();
      pendingTextRef.current = {
        text: value,
        frame: paintedFrameRef.current,
        timer: setTimeout(flushPendingText, 16),
      };
    }
    if (inputRef.current) inputRef.current.value = "";
  };

  const compositionStart = () => {
    composingRef.current = true;
  };

  const compositionEnd = (event: CompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = false;
    input(event.currentTarget.value || event.data);
  };

  // A live view that stopped for good explains itself and offers recovery
  // instead of leaving a frozen picture on screen.
  const liveViewFailed = props.streamFailure != null && !props.streamFailure.retrying;
  const showCanvas =
    !props.controlUnavailable &&
    !liveViewFailed &&
    props.frame !== null &&
    paintedFrame !== null &&
    sameBrowserTarget(props.frame, paintedFrame);
  const placeholder =
    !showCanvas && !props.controlUnavailable && !liveViewFailed && !props.connectionError
      ? props.placeholderFrame
      : null;
  const pictureShown = showCanvas || Boolean(placeholder);
  const pageLoading = showCanvas && props.pageLoading === true;
  pageLoadingRef.current = pageLoading;
  // Over a picture, a short outage or a tab switch is a quiet pill; the page
  // keeps its place instead of being replaced by a card.
  const pictureState =
    !pictureShown || props.connectionError
      ? null
      : placeholder ||
          props.connectionState === "reconnecting" ||
          props.connectionState === "connecting" ||
          props.connectionState === "attaching"
        ? props.connectionState === "reconnecting" || props.streamFailure
          ? "reconnecting"
          : "connecting"
        : null;
  const showHint =
    Boolean(props.pageHint) && showCanvas && !hintDismissed && !pictureState && !pageLoading;
  return (
    <div
      className="group/page relative min-h-0 flex-1 overflow-hidden bg-og-surface-1"
      onPointerDownCapture={() => setHintDismissed(true)}
      onKeyDownCapture={() => setHintDismissed(true)}
    >
      <canvas
        ref={canvasRef}
        className={cn(
          "absolute inset-0 m-auto max-h-full max-w-full touch-none transition-opacity duration-150 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-og-accent",
          !showCanvas && "invisible",
          (pictureState || pageLoading) && "opacity-60",
          pageLoading && "pointer-events-none",
        )}
        aria-busy={pageLoading || undefined}
        onPointerDown={pointerDown}
        onPointerUp={pointerUp}
        onPointerCancel={() => {
          pointerStartRef.current = null;
        }}
        onContextMenu={contextMenu}
        onWheel={wheel}
        aria-label={t("browserViewer.interactiveBrowserPage")}
      />
      {placeholder ? <BrowserFramePlaceholder frame={placeholder} /> : null}
      <textarea
        ref={inputRef}
        disabled={props.controlUnavailable}
        defaultValue=""
        onInput={(event) =>
          input(event.currentTarget.value, (event.nativeEvent as InputEvent).isComposing)
        }
        onCompositionStart={compositionStart}
        onCompositionEnd={compositionEnd}
        onKeyDown={keyDown}
        onCopy={copy}
        onPaste={paste}
        className="pointer-events-none absolute left-1/2 top-1/2 size-px resize-none overflow-hidden opacity-0"
        aria-label={t("browserViewer.browserKeyboardInput")}
        aria-keyshortcuts="Alt+ArrowDown"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
      />
      {pictureState ? (
        <div
          role="status"
          className="pointer-events-none absolute left-1/2 top-3 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-og-border bg-og-bg/95 px-3 py-1 text-og-xs text-og-fg-muted shadow-og-sm"
        >
          <LoaderCircleIcon aria-hidden="true" className="size-3 animate-og-tw-spin" />
          {pictureState === "reconnecting"
            ? t("browserViewer.reconnecting")
            : t("browserViewer.connecting")}
        </div>
      ) : null}
      {showHint ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center px-3 opacity-0 transition-opacity duration-200 group-hover/page:opacity-100">
          <span className="truncate rounded-full bg-og-fg/80 px-3 py-1 text-og-xs text-og-bg shadow-og-sm">
            {props.pageHint}
          </span>
        </div>
      ) : null}
      {!pictureShown ? (
        <SemanticBrowserFallback
          observation={props.observation}
          connectionState={props.connectionState}
          supportsLiveFrames={props.supportsLiveFrames}
          error={props.connectionError}
          streamFailure={props.streamFailure ?? null}
          streamError={props.streamError ?? null}
          controlUnavailable={props.controlUnavailable}
          onAction={(action) => enqueue(action, null)}
          onReconnect={props.onReconnect}
          reconnectLabel={props.reconnectLabel}
          reconnectMessage={props.reconnectMessage}
        />
      ) : null}
      {showCanvas ? (
        <BrowserSelectControl
          manualFallback={props.inputBatchAttachment?.focusedInputObservations !== true}
          activation={selectPopup}
          onDismiss={() => inputRef.current?.focus({ preventScroll: true })}
          observe={async () => {
            flushPendingText();
            flushPendingWheel();
            await actionTailRef.current;
            if (!mountedRef.current) throw new Error(t("browserViewer.theBrowserPageChanged"));
            return await props.onObserveForInput();
          }}
          act={props.onSelectFromObservation}
        />
      ) : null}
      {props.mutating && showCanvas && !pictureState ? (
        <div className="pointer-events-none absolute right-3 top-3 flex items-center gap-1.5 rounded-full border border-og-border bg-og-bg/95 px-2.5 py-1 text-og-xs text-og-fg-muted shadow-og-sm">
          <LoaderCircleIcon aria-hidden="true" className="size-3 animate-og-tw-spin" />
          {props.activityLabel ?? t("browserViewer.acting")}
        </div>
      ) : null}
    </div>
  );
}
