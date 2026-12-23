import type {
  ComputerAction,
  ComputerActionReceipt,
  ComputerClipboard,
  ComputerFrame,
  ComputerObservation,
  ComputerTarget,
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
import { isStaleComputerActionResult } from "../../hooks/use-computer-session";
import { copyTextToClipboard } from "../../lib/clipboard";
import { cn } from "../../lib/cn";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import { computerKey, computerPoint, fitComputerCanvas, loadImage, paintCanvas } from "./canvas";
import { sameComputerTarget, sameFrameFence } from "./labels";
import { ComputerViewportFallback } from "./semantic-fallback";
import type { PointerStart } from "./types";

type ComputerQueuedAction = {
  operationId: string;
  started: Promise<boolean>;
  completion: Promise<void>;
};

export function ComputerViewport(props: {
  frame: ComputerFrame | null;
  observation: ComputerObservation | null;
  target: ComputerTarget | null;
  machineLocked: boolean;
  controlUnavailable: boolean;
  inputAllowed: boolean;
  connectionState: string;
  connectionError: Error | null;
  mutating: boolean;
  backgroundActions: boolean;
  backgroundInput: boolean;
  allowForegroundInputWithinOwnedSeat: boolean;
  clipboardEnabled: boolean;
  pointerInput: boolean;
  pointerClickContinuation: boolean;
  keyboardInput: boolean;
  onAction: (
    action: ComputerAction,
    frame: ComputerFrame | null,
    operationId?: string,
  ) => Promise<ComputerActionReceipt>;
  onReadClipboard: () => Promise<ComputerClipboard>;
  onReconnect: () => void;
  onError: (cause: unknown) => void;
}) {
  const t = useOpenGeniText();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);
  const pointerStartRef = useRef<PointerStart | null>(null);
  const clickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastClickRef = useRef<{
    at: number;
    x: number;
    y: number;
    frame: ComputerFrame;
    clientX: number;
    clientY: number;
    canvasRect: Pick<DOMRect, "left" | "top" | "width" | "height">;
    pending: boolean;
    delivery: ComputerQueuedAction | null;
  } | null>(null);
  const wheelRef = useRef<{
    x: number;
    y: number;
    deltaX: number;
    deltaY: number;
    frame: ComputerFrame;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const pendingTextRef = useRef<{
    text: string;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const actionRef = useRef(props.onAction);
  const targetRef = useRef(props.target);
  const readClipboardRef = useRef(props.onReadClipboard);
  const errorRef = useRef(props.onError);
  const actionTailRef = useRef<Promise<void>>(Promise.resolve());
  const actionQueueEpochRef = useRef(0);
  const queuedTextRef = useRef<{
    action: Extract<ComputerAction, { type: "keyboard" }>;
    epoch: number;
    delivery: ComputerQueuedAction;
  } | null>(null);
  const queuedFrameRef = useRef<ComputerFrame | null>(null);
  const currentFrameRef = useRef<ComputerFrame | null>(props.frame);
  const paintedFrameRef = useRef<ComputerFrame | null>(null);
  const [paintedFrame, setPaintedFrame] = useState<ComputerFrame | null>(null);
  const decodingFrameRef = useRef(false);
  const mountedRef = useRef(true);
  actionRef.current = props.onAction;
  targetRef.current = props.target;
  readClipboardRef.current = props.onReadClipboard;
  errorRef.current = props.onError;
  const streamFailed = props.connectionState === "error";
  const rawInputEnabled =
    props.target?.kind !== "app" &&
    !streamFailed &&
    !props.controlUnavailable &&
    !props.machineLocked &&
    (props.backgroundInput ||
      // CUA may activate within its allocated Linux desktop. This does not
      // grant foreground input to an attached physical desktop.
      props.allowForegroundInputWithinOwnedSeat ||
      !props.backgroundActions ||
      props.target?.kind === "screen" ||
      props.target?.focused === true);

  const clearBufferedInput = useCallback(() => {
    if (clickTimerRef.current) clearTimeout(clickTimerRef.current);
    if (wheelRef.current?.timer) clearTimeout(wheelRef.current.timer);
    if (pendingTextRef.current?.timer) clearTimeout(pendingTextRef.current.timer);
    clickTimerRef.current = null;
    wheelRef.current = null;
    pendingTextRef.current = null;
    queuedTextRef.current = null;
    pointerStartRef.current = null;
    lastClickRef.current = null;
    composingRef.current = false;
    if (inputRef.current) inputRef.current.value = "";
  }, []);

  const pointerInputEnabled = rawInputEnabled && props.pointerInput;
  const keyboardInputEnabled = rawInputEnabled && props.keyboardInput;

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const viewport = canvas?.parentElement;
    if (!canvas || !viewport) return;
    const fit = () => fitComputerCanvas(canvas);
    fit();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", fit);
      return () => window.removeEventListener("resize", fit);
    }
    // The canvas is absolute, so fitting it cannot resize the observed dock.
    const observer = new ResizeObserver(fit);
    observer.observe(viewport);
    return () => observer.disconnect();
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
            const blob = new Blob([frame.data.slice().buffer], { type: frame.mediaType });
            if (typeof createImageBitmap === "function") {
              const bitmap = await createImageBitmap(blob);
              try {
                const canvas = canvasRef.current;
                if (
                  mountedRef.current &&
                  canvas &&
                  currentFrameRef.current &&
                  sameComputerTarget(frame, currentFrameRef.current)
                ) {
                  paintCanvas(canvas, bitmap, frame.width, frame.height);
                  paintedFrameRef.current = frame;
                  setPaintedFrame(frame);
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
              sameComputerTarget(frame, currentFrameRef.current)
            ) {
              paintCanvas(canvas, image, frame.width, frame.height);
              paintedFrameRef.current = frame;
              setPaintedFrame(frame);
            }
          } catch (cause) {
            if (
              mountedRef.current &&
              currentFrameRef.current &&
              sameComputerTarget(frame, currentFrameRef.current)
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
  }, []);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionQueueEpochRef.current += 1;
      queuedFrameRef.current = null;
      clearBufferedInput();
    };
  }, [clearBufferedInput]);

  useLayoutEffect(() => {
    if (currentFrameRef.current && !props.frame) {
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

  useLayoutEffect(() => {
    if (!rawInputEnabled || !props.pointerInput || !props.keyboardInput) {
      actionQueueEpochRef.current += 1;
      clearBufferedInput();
    }
  }, [clearBufferedInput, props.keyboardInput, props.pointerInput, rawInputEnabled]);

  const enqueue = useCallback(
    (
      action: ComputerAction,
      frame: ComputerFrame | null,
      after?: (isCurrent: () => boolean) => Promise<void>,
      continuation?: ComputerQueuedAction,
    ) => {
      const epoch = actionQueueEpochRef.current;
      const plainText = action.type === "keyboard" && action.action === "type";
      const queuedText = queuedTextRef.current;
      if (
        plainText &&
        !frame &&
        !after &&
        !continuation &&
        queuedText?.epoch === epoch &&
        queuedText.delivery.completion === actionTailRef.current &&
        queuedText.action.value.length + action.value.length <= 1_000_000
      ) {
        // Only combine adjacent text that has not crossed the dispatch boundary.
        queuedText.action.value += action.value;
        return queuedText.delivery;
      }
      queuedTextRef.current = null;
      const dispatch = actionRef.current;
      const admittedTarget = targetRef.current;
      const isCurrent = () => mountedRef.current && epoch === actionQueueEpochRef.current;
      const operationId = crypto.randomUUID();
      let markStarted!: (value: boolean) => void;
      const started = new Promise<boolean>((resolve) => {
        markStarted = resolve;
      });
      const previous = actionTailRef.current;
      // Only the real second click may start before its first HTTP receipt.
      // The controller queue and native causal proof still serialize delivery.
      const ready =
        continuation && previous === continuation.completion
          ? continuation.started
          : previous.then(() => true);
      const delivery = ready
        .then(async (firstStarted) => {
          if (queuedTextRef.current?.action === action) queuedTextRef.current = null;
          if (!firstStarted || !isCurrent()) {
            markStarted(false);
            return;
          }
          const pending = dispatch(action, frame, operationId);
          markStarted(true);
          const receipt = await pending;
          const isCurrentResult = () => isCurrent() && !isStaleComputerActionResult(receipt);
          if (!isCurrentResult()) return;
          const observedTarget = receipt.observation?.target;
          if (
            !admittedTarget ||
            receipt.computerSessionId !== admittedTarget.computerSessionId ||
            receipt.controllerGeneration !== admittedTarget.controllerGeneration ||
            receipt.targetId !== admittedTarget.id ||
            (observedTarget &&
              (observedTarget.computerSessionId !== admittedTarget.computerSessionId ||
                observedTarget.controllerGeneration !== admittedTarget.controllerGeneration ||
                observedTarget.id !== admittedTarget.id ||
                observedTarget.targetGeneration !== admittedTarget.targetGeneration))
          ) {
            // Receipt projection can replace the target before React remounts us.
            actionQueueEpochRef.current += 1;
            clearBufferedInput();
            return;
          }
          await after?.(isCurrentResult);
        })
        .catch((cause) => {
          markStarted(false);
          if (!isCurrent() || isStaleComputerActionResult(cause)) return;
          actionQueueEpochRef.current += 1;
          clearBufferedInput();
          errorRef.current(cause);
        });
      const completion = continuation
        ? Promise.all([previous, delivery]).then(() => undefined)
        : delivery;
      actionTailRef.current = completion;
      const queued = { operationId, started, completion };
      if (plainText && !frame && !after && !continuation) {
        queuedTextRef.current = { action, epoch, delivery: queued };
      }
      return queued;
    },
    [clearBufferedInput],
  );

  const point = useCallback(
    (frame: ComputerFrame, clientX: number, clientY: number) =>
      computerPoint(canvasRef.current, frame, clientX, clientY),
    [],
  );

  const flushPendingText = useCallback(() => {
    const pending = pendingTextRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingTextRef.current = null;
    enqueue({ type: "keyboard", action: "type", value: pending.text }, null);
  }, [enqueue]);

  const flushPendingClick = useCallback(() => {
    const pending = lastClickRef.current;
    if (!pending) return;
    if (clickTimerRef.current) clearTimeout(clickTimerRef.current);
    clickTimerRef.current = null;
    lastClickRef.current = null;
    if (!pending.pending) return;
    enqueue(
      {
        type: "pointer",
        frameId: pending.frame.frameId,
        action: "click",
        x: pending.x,
        y: pending.y,
      },
      pending.frame,
    );
  }, [enqueue]);

  const flushPendingWheel = useCallback(() => {
    const batch = wheelRef.current;
    if (!batch) return;
    if (batch.timer) clearTimeout(batch.timer);
    wheelRef.current = null;
    enqueue(
      {
        type: "pointer",
        frameId: batch.frame.frameId,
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
    if (
      !frame ||
      (!props.pointerClickContinuation && props.mutating) ||
      !rawInputEnabled ||
      event.button !== 0
    )
      return;
    // Preserve the keyboard sink's focus through the canvas pointer default action.
    event.preventDefault();
    if (keyboardInputEnabled) inputRef.current?.focus({ preventScroll: true });
    if (!pointerInputEnabled) return;
    flushPendingWheel();
    flushPendingText();
    pointerStartRef.current = {
      x: event.clientX,
      y: event.clientY,
      pointerId: event.pointerId,
      frame,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const pointerUp = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!pointerInputEnabled) return;
    const start = pointerStartRef.current;
    pointerStartRef.current = null;
    if (!start || start.pointerId !== event.pointerId) return;
    const canvasRect = event.currentTarget.getBoundingClientRect();
    const from = point(start.frame, start.x, start.y);
    const to = point(start.frame, event.clientX, event.clientY);
    if (!from || !to) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5) {
      flushPendingClick();
      enqueue(
        {
          type: "pointer",
          frameId: start.frame.frameId,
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
      previous.pending === !props.pointerClickContinuation &&
      (props.pointerClickContinuation
        ? Math.hypot(previous.clientX - event.clientX, previous.clientY - event.clientY) < 6 &&
          previous.canvasRect.left === canvasRect.left &&
          previous.canvasRect.top === canvasRect.top &&
          previous.canvasRect.width === canvasRect.width &&
          previous.canvasRect.height === canvasRect.height &&
          sameComputerTarget(previous.frame, start.frame) &&
          previous.frame.width === start.frame.width &&
          previous.frame.height === start.frame.height
        : Math.hypot(previous.x - to.x, previous.y - to.y) < 6 &&
          sameFrameFence(previous.frame, start.frame))
    ) {
      if (clickTimerRef.current) clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
      lastClickRef.current = null;
      enqueue(
        {
          type: "pointer",
          frameId: start.frame.frameId,
          action: props.pointerClickContinuation ? "click" : "double_click",
          ...(props.pointerClickContinuation ? { clickCount: 2 as const } : {}),
          ...(previous.delivery
            ? { continuationOfOperationId: previous.delivery.operationId }
            : {}),
          x: to.x,
          y: to.y,
        },
        start.frame,
        undefined,
        previous.delivery ?? undefined,
      );
      return;
    }
    flushPendingClick();
    lastClickRef.current = {
      at: now,
      x: to.x,
      y: to.y,
      frame: start.frame,
      clientX: event.clientX,
      clientY: event.clientY,
      canvasRect,
      pending: !props.pointerClickContinuation,
      delivery: null,
    };
    if (props.pointerClickContinuation) {
      const delivery = enqueue(
        {
          type: "pointer",
          frameId: start.frame.frameId,
          action: "click",
          clickCount: 1,
          x: to.x,
          y: to.y,
        },
        start.frame,
      );
      if (lastClickRef.current) lastClickRef.current.delivery = delivery;
      return;
    }
    clickTimerRef.current = setTimeout(() => {
      clickTimerRef.current = null;
      lastClickRef.current = null;
      enqueue(
        {
          type: "pointer",
          frameId: start.frame.frameId,
          action: "click",
          x: to.x,
          y: to.y,
        },
        start.frame,
      );
    }, 280);
  };

  const contextMenu = (event: MouseEvent<HTMLCanvasElement>) => {
    event.preventDefault();
    if (!pointerInputEnabled) return;
    const frame = paintedFrameRef.current;
    if (!frame) return;
    flushPendingWheel();
    flushPendingText();
    flushPendingClick();
    const at = point(frame, event.clientX, event.clientY);
    if (at) {
      enqueue(
        {
          type: "pointer",
          frameId: frame.frameId,
          action: "click",
          x: at.x,
          y: at.y,
          button: "right",
        },
        frame,
      );
    }
  };

  const wheel = (event: WheelEvent<HTMLCanvasElement>) => {
    if (!pointerInputEnabled) return;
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
      (!sameComputerTarget(pending.frame, frame) ||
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
      timer: pending?.timer ?? setTimeout(flushPendingWheel, 45),
    };
  };

  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!keyboardInputEnabled) return;
    if (
      composingRef.current ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229
    ) {
      return;
    }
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
    const key = computerKey(event);
    if (!key) return;
    event.preventDefault();
    flushPendingText();
    flushPendingClick();
    enqueue({ type: "keyboard", action: "press", value: key }, null);
  };

  const copy = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!props.clipboardEnabled || !keyboardInputEnabled) return;
    event.preventDefault();
    flushPendingWheel();
    flushPendingText();
    flushPendingClick();
    const readClipboard = readClipboardRef.current;
    enqueue({ type: "clipboard", operation: "copy" }, null, async (isCurrent) => {
      const clipboard = await readClipboard();
      if (!isCurrent()) return;
      if (!clipboard.text) return;
      if (!(await copyTextToClipboard(clipboard.text))) {
        throw new Error(t("computerViewer.desktopTextCouldNotBe"));
      }
    });
  };

  const paste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!props.clipboardEnabled || !keyboardInputEnabled) return;
    event.preventDefault();
    flushPendingWheel();
    flushPendingText();
    flushPendingClick();
    const text = event.clipboardData.getData("text/plain");
    const readClipboard = readClipboardRef.current;
    const dispatch = actionRef.current;
    enqueue({ type: "clipboard", operation: "write", text }, null, async (isCurrent) => {
      const clipboard = await readClipboard();
      if (!isCurrent()) return;
      assertExactComputerClipboard(t, clipboard, text);
      await dispatch({ type: "clipboard", operation: "paste" }, null);
    });
  };

  const input = (value: string, nativeComposing = false) => {
    if (composingRef.current || nativeComposing) return;
    if (!value || !keyboardInputEnabled) return;
    flushPendingWheel();
    flushPendingClick();
    const pending = pendingTextRef.current;
    if (pending) {
      clearTimeout(pending.timer);
      pending.text += value;
      pending.timer = setTimeout(flushPendingText, 16);
    } else {
      pendingTextRef.current = {
        text: value,
        timer: setTimeout(flushPendingText, 16),
      };
    }
    if (inputRef.current) inputRef.current.value = "";
  };

  const compositionEnd = (event: CompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = false;
    input(event.currentTarget.value || event.data);
  };

  const showCanvas =
    props.frame !== null &&
    paintedFrame !== null &&
    sameComputerTarget(props.frame, paintedFrame) &&
    !props.machineLocked &&
    !streamFailed;
  return (
    <div className="relative min-h-0 flex-1 overflow-hidden bg-black">
      <canvas
        ref={canvasRef}
        className={cn(
          "absolute inset-0 m-auto max-h-full max-w-full touch-none focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-og-accent",
          !showCanvas && "invisible",
          !pointerInputEnabled && "cursor-default",
        )}
        onPointerDown={pointerDown}
        onPointerUp={pointerUp}
        onPointerCancel={() => {
          pointerStartRef.current = null;
        }}
        onContextMenu={contextMenu}
        onWheel={wheel}
        aria-label={t(
          props.target?.kind === "app"
            ? "computerViewer.interactiveAppView"
            : props.target?.kind === "window"
              ? "computerViewer.interactiveWindowView"
              : props.target?.kind === "screen"
                ? "computerViewer.interactiveScreenView"
                : "computerViewer.interactiveDesktopView",
        )}
      />
      <textarea
        ref={inputRef}
        defaultValue=""
        onInput={(event) =>
          input(event.currentTarget.value, (event.nativeEvent as InputEvent).isComposing)
        }
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={compositionEnd}
        onKeyDown={keyDown}
        onCopy={copy}
        onPaste={paste}
        className="pointer-events-none absolute left-1/2 top-1/2 size-px resize-none overflow-hidden opacity-0"
        aria-label={t("computerViewer.desktopKeyboardInput")}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        disabled={!keyboardInputEnabled}
      />
      {!showCanvas ? (
        <ComputerViewportFallback
          observation={props.observation}
          machineLocked={props.machineLocked}
          controlUnavailable={props.controlUnavailable}
          inputAllowed={props.inputAllowed}
          connectionState={props.connectionState}
          error={props.connectionError}
          onAction={(action) => enqueue(action, null)}
          onReconnect={props.onReconnect}
        />
      ) : null}
      {props.mutating ? (
        <div className="pointer-events-none absolute right-3 top-3 flex items-center gap-1.5 rounded-full border border-white/10 bg-black/65 px-2.5 py-1 text-[11px] text-white/80 backdrop-blur">
          <LoaderCircleIcon className="size-3 animate-og-tw-spin" /> {t("computerViewer.acting")}
        </div>
      ) : null}
      {showCanvas && (!rawInputEnabled || !props.pointerInput || !props.keyboardInput) ? (
        <div className="absolute bottom-3 left-1/2 flex w-max max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-2 rounded-full border border-white/10 bg-black/70 py-1 pl-3 pr-1 text-[11px] text-white/80 backdrop-blur">
          <span>
            {!rawInputEnabled && (props.pointerInput || props.keyboardInput)
              ? t("computerViewer.backgroundViewUseAppControls")
              : !props.pointerInput && !props.keyboardInput
                ? t("computerViewer.viewOnlyMouseAndKeyboard")
                : props.keyboardInput
                  ? t("computerViewer.keyboardOnlyMouseUnavailable")
                  : t("computerViewer.mouseOnlyKeyboardUnavailable")}
          </span>
          {!rawInputEnabled && props.target && (props.pointerInput || props.keyboardInput) ? (
            <button
              type="button"
              disabled={props.mutating}
              onClick={() => enqueue({ type: "focus", targetId: props.target!.id }, null)}
              className="shrink-0 whitespace-nowrap rounded-full bg-white/10 px-2 py-0.5 font-medium text-white transition hover:bg-white/20 disabled:opacity-50"
            >
              {t("computerViewer.bringToFront")}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function assertExactComputerClipboard(
  t: OpenGeniText,
  clipboard: ComputerClipboard,
  expected: string,
): void {
  if (clipboard.truncated || clipboard.text !== expected) {
    throw new Error(t("computerViewer.desktopClipboardDidNotAccept"));
  }
}
