import { isMaintenanceError, type ClientModel, type EffectiveSessionControl } from "@opengeni/sdk";
import {
  ArrowUpIcon,
  ChevronDownIcon,
  FileIcon,
  LoaderCircleIcon,
  PaperclipIcon,
  PauseIcon,
  PlayIcon,
  SquareIcon,
  WifiOffIcon,
  XIcon,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ChangeEvent,
  type ClipboardEvent,
  type ComponentPropsWithoutRef,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { argHint, defaultCommands } from "../commands/registry";
import { useErrorMessage } from "../lib/error-message";
import type { Notice, SlashCommand } from "../commands/types";
import type { ComposerState, ComposerStopConfirmation } from "../hooks/use-composer";
import { shouldSteerOnKey, shouldSubmitOnKey } from "../hooks/use-composer";
import { useSettlingStop } from "../hooks/use-settling-stop";
import type { UseFileAttachmentsResult } from "../hooks/use-file-attachments";
import {
  shouldRecallQueuedOnKey,
  type ComposerQueuedRecall,
} from "../hooks/use-queued-prompt-recall";
import {
  useSlashCommands,
  type ConfirmState,
  type SlashCommandContext,
} from "../hooks/use-slash-commands";
import { cn } from "../lib/cn";
import {
  ComposerFooterSignalProvider,
  useComposerFooterSignalState,
} from "../lib/composer-footer-signals";
import {
  ComposerResponsiveContext,
  type ResponsiveBasis,
} from "../lib/composer-responsive-context";
import { composerSubmissionErrorMessage } from "../lib/format";
import {
  connectionActionNotice,
  connectionNotice as connectionNoticeText,
  connectionNoticeCause,
  isActionFailure,
  type ConnectionNoticeCause,
} from "../lib/transient-retry";
import {
  STREAM_RECONNECTING_NOTICE_DELAY_MS,
  useCalmServiceFailure,
  useDelayedFlag,
  useDeviceOnline,
} from "../lib/use-calm-service-failure";
import {
  defaultChatComposerMessages,
  defaultStopConfirmDescription,
  type ChatComposerMessages,
} from "../composer-messages";
import { singleSendText } from "../messages/single-send";
import type { PickerModelRow } from "../model-policy";
import { readStoredFilePreviewUrl, useStoredFiles } from "../stored-file-preview";
import { OPEN_WORKSTREAM_CONTROL_EVENT } from "../workstream-control-event";
import { CommandPalette as CommandPaletteView } from "./command-palette";
import { ModelPolicyPicker } from "./model-policy-picker";
import { TooltipProvider } from "./tooltip";
import { useOpenGeniText } from "../messages/runtime";
import { useComposerImageTags } from "../hooks/use-composer-image-tags";
import { restoredImageKey } from "../lib/image-markers";
import {
  AttachmentChips,
  ComposerTip,
  ImageTagLabel,
  storedFileAttachment,
} from "./attachment-chips";

export { OPEN_WORKSTREAM_CONTROL_EVENT };
export type { ResponsiveBasis } from "../lib/composer-responsive-context";

export type ComposerDelivery = Pick<
  ComposerState,
  | "value"
  | "setValue"
  | "send"
  | "sendToQueue"
  | "busySend"
  | "singleSend"
  | "alternateSend"
  | "sendAlternate"
  | "working"
  | "steer"
  | "sending"
  | "canSend"
  | "preparing"
  | "error"
  | "clearError"
  | "canBuyCredits"
  | "reconnecting"
  | "serviceMaintenance"
  | "annotations"
  | "requestAnnotationReview"
> &
  /** Present where Send can name the dictations taken into the chat (`useComposer`). */
  Partial<Pick<ComposerState, "addDictation">>;

export type ComposerDraftState = Pick<
  ComposerState,
  | "draftConflict"
  | "draftSaving"
  | "resolveDraftConflict"
  | "restoredResources"
  | "removeRestoredResource"
> &
  Partial<Pick<ComposerState, "fileSource" | "draftLoading">>;

export type ComposerControlState = Pick<
  ComposerState,
  | "pause"
  | "pausing"
  | "resume"
  | "resumeScope"
  | "resuming"
  | "stop"
  | "stopping"
  | "stopConfirmation"
  | "confirmStop"
  | "cancelStopConfirmation"
>;

export type ComposerControlLinks = {
  workspaceHref?: string | undefined;
  sessionHref?: ((sessionId: string) => string) | undefined;
};

export { defaultChatComposerMessages } from "../composer-messages";
export type { ChatComposerMessages } from "../composer-messages";

export type ComposerSubmitMode = "queue" | "steer";
/**
 * How long a Send pressed while the composer is still preparing waits for it.
 * Long enough for a slow first load and one retry of a timed-out draft read;
 * after that the hold ends and the person is told to try again.
 */
const HELD_SEND_LIMIT_MS = 30_000;

/** Pasted text longer than this becomes a "Pasted text" chip instead of filling the box. */
const PASTED_TEXT_CHIP_MAX_LINES = 20;
const PASTED_TEXT_CHIP_MAX_CHARS = 2_000;

/**
 * The line count when a plain-text paste is long enough to become a chip
 * (over 20 lines or 2,000 characters), or `null` when it goes into the box as
 * usual.
 */
export function pastedTextAttachmentLines(text: string): number | null {
  if (!text.trim()) return null;
  const lines = text.replace(/(\r?\n)+$/, "").split("\n").length;
  return lines > PASTED_TEXT_CHIP_MAX_LINES || text.length > PASTED_TEXT_CHIP_MAX_CHARS
    ? lines
    : null;
}

// Keys a screen keyboard doesn't send: pressing one shows a hardware keyboard.
const HARDWARE_KEYBOARD_KEY =
  /^(?:Arrow(?:Up|Down|Left|Right)|Escape|Home|End|PageUp|PageDown|F(?:[1-9]|1[0-2]))$/u;
// A screen keyboard takes far more of the page than this; a hardware
// keyboard's shortcut bar (iPad) or rounding takes less.
const SCREEN_KEYBOARD_MIN_HEIGHT = 120;
// The tallest the page has been at each width: where a screen keyboard
// resizes the whole page (an app's web view, `interactive-widget=
// resizes-content`), it still shows as height lost from that.
const tallestViewportByWidth = new Map<number, number>();

/** Whether this key press could only come from a hardware keyboard. */
export function isHardwareKeyboardKey(event: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}): boolean {
  return (
    Boolean(event.metaKey || event.ctrlKey || event.altKey) || HARDWARE_KEYBOARD_KEY.test(event.key)
  );
}

/**
 * Whether a screen keyboard shows now: "covers" when it lies over the page,
 * "shrinks" when the whole page got shorter than it was at this width (a
 * keyboard in an app's web view, or a split screen), false when neither, and
 * null where that can't be measured (no visual viewport, inside another page's
 * frame, or a width not seen before a keyboard could rise, as after rotating).
 */
function screenKeyboardShown(): "covers" | "shrinks" | false | null {
  const viewport = window.visualViewport;
  if (!viewport) return null;
  try {
    if (window.top !== window.self) return null;
  } catch {
    return null;
  }
  const visible = viewport.height * viewport.scale;
  if (window.innerHeight - visible > SCREEN_KEYBOARD_MIN_HEIGHT) return "covers";
  const tallest = tallestViewportByWidth.get(window.innerWidth);
  if (tallest === undefined) return null;
  return tallest - visible > SCREEN_KEYBOARD_MIN_HEIGHT ? "shrinks" : false;
}

/**
 * Note the page's height before a screen keyboard can shrink it: as focus
 * arrives (the keyboard has not risen yet), or while nothing takes typing.
 */
function noteViewportHeight(focusArrived?: Event): void {
  if (typeof window === "undefined") return;
  const active = document.activeElement;
  if (
    !focusArrived &&
    active instanceof HTMLElement &&
    (active.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/u.test(active.tagName))
  ) {
    return;
  }
  const width = window.innerWidth;
  const height = Math.max(window.innerHeight, window.visualViewport?.height ?? 0);
  if (height > (tallestViewportByWidth.get(width) ?? 0)) tallestViewportByWidth.set(width, height);
}

/**
 * True while the person types on a phone or tablet's screen keyboard: there
 * Return adds a new line and the send button sends, as in the iOS app. A
 * device with a mouse or trackpad keeps Enter to send, and so does a
 * touch-only tablet typing on a hardware keyboard: no screen keyboard shows,
 * or (where the page only got shorter, or nothing can be measured) it pressed
 * a key only hardware sends.
 */
export function returnAddsNewLine(hardwareKeyboardSeen = false): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  if (
    !window.matchMedia("(pointer: coarse)").matches ||
    window.matchMedia("(any-pointer: fine)").matches
  ) {
    return false;
  }
  const keyboard = screenKeyboardShown();
  if (keyboard === "covers") return true;
  if (keyboard === false) return false;
  return !hardwareKeyboardSeen;
}

/**
 * The send a key press asks for, or null when it edits the text. Enter sends
 * (Cmd/Ctrl+Enter the other way), except that plain Return adds a new line on
 * a screen keyboard.
 */
export function composerKeySubmitMode(
  event: Parameters<typeof shouldSubmitOnKey>[0],
  screenKeyboard: boolean,
): ComposerSubmitMode | null {
  if (!shouldSubmitOnKey(event)) return null;
  if (shouldSteerOnKey(event)) return "steer";
  return screenKeyboard ? null : "queue";
}

export type ComposerSubmitBlocker =
  | "disabled"
  | "attachment"
  | "sending"
  | "command"
  | "annotations"
  | "empty"
  | null;

/**
 * How the composer offers run control.
 * - `stop` (default): a Stop control while the conversation works. Stop ends
 *   what runs now; the chat is left idle, not paused, and nothing starts again
 *   until the next message. Escape never stops. Pauses applied elsewhere still
 *   show the paused strip.
 * - `pause`: the workstream Pause control instead of Stop.
 * - `none`: no run control.
 */
export type ComposerRunControl = "pause" | "stop" | "none";

export type UseChatComposerControllerOptions = {
  delivery: ComposerDelivery;
  draft?: ComposerDraftState | undefined;
  control?: ComposerControlState | undefined;
  effectiveControl?: EffectiveSessionControl | null | undefined;
  queuedAheadCount?: number | undefined;
  canControlWorkspace?: boolean | undefined;
  controlLinks?: ComposerControlLinks | undefined;
  disabled?: boolean | undefined;
  attachments?: UseFileAttachmentsResult | undefined;
  commands?: readonly SlashCommand[] | undefined;
  commandContext?: SlashCommandContext | undefined;
  onClearView?: (() => void) | undefined;
  onPaste?: ((event: ClipboardEvent<HTMLTextAreaElement>) => void) | undefined;
  messages?: Partial<ChatComposerMessages> | undefined;
  /** Run control presentation. Defaults to `stop`. */
  runControl?: ComposerRunControl | undefined;
  /**
   * A response is in progress, or work this conversation started is still
   * running or a wake (an agent's timed wait or a scheduled run) is pending:
   * keeps Stop (or Pause) available while the conversation itself is idle.
   */
  running?: boolean | undefined;
  /**
   * A voice call is live (or reconnecting) in this composer. The call's own
   * controls own the row then: Stop is not offered, and the person stops work
   * by saying so. Stop comes back once the call ends or fails.
   */
  callActive?: boolean | undefined;
  /** Up in an empty composer pulls the latest waiting prompt back for editing. */
  queuedRecall?: ComposerQueuedRecall | undefined;
  /**
   * Opt-in: each attached image gets a numbered tag, `[Image 1]`, in the text
   * where the person was writing, and its chip shows that number, so they can
   * say which comment goes with which image. The tags are plain text; image N
   * is the Nth image, the order the images reach the agent. Off by default.
   */
  imageTags?: boolean | undefined;
};

/**
 * Off-document mirror for shrink/steady measure. Measuring with
 * `height: auto` on the live `rows={1}` textarea collapses it for a layout
 * frame, expands the flex timeline sibling, and yanks tip-follow — the
 * multi-line typing flicker that stops only once the box is capped.
 */
let composerHeightMirror: HTMLTextAreaElement | null = null;

function measureComposerContentHeight(textarea: HTMLTextAreaElement): number {
  if (typeof document === "undefined") {
    return textarea.scrollHeight;
  }
  const width = textarea.clientWidth;
  if (width <= 0) {
    return textarea.offsetHeight;
  }

  let mirror = composerHeightMirror;
  if (!mirror) {
    mirror = document.createElement("textarea");
    mirror.setAttribute("aria-hidden", "true");
    mirror.tabIndex = -1;
    mirror.rows = 1;
    mirror.style.cssText =
      "position:fixed;top:0;left:-100000px;visibility:hidden;pointer-events:none;height:auto;min-height:0;max-height:none;overflow:hidden;z-index:-1;";
    composerHeightMirror = mirror;
  }

  const style = getComputedStyle(textarea);
  mirror.style.width = `${width}px`;
  mirror.style.boxSizing = style.boxSizing;
  mirror.style.font = style.font;
  mirror.style.fontSize = style.fontSize;
  mirror.style.fontFamily = style.fontFamily;
  mirror.style.fontWeight = style.fontWeight;
  mirror.style.fontStyle = style.fontStyle;
  mirror.style.letterSpacing = style.letterSpacing;
  mirror.style.lineHeight = style.lineHeight;
  mirror.style.textTransform = style.textTransform;
  mirror.style.paddingTop = style.paddingTop;
  mirror.style.paddingRight = style.paddingRight;
  mirror.style.paddingBottom = style.paddingBottom;
  mirror.style.paddingLeft = style.paddingLeft;
  mirror.style.borderTopWidth = style.borderTopWidth;
  mirror.style.borderRightWidth = style.borderRightWidth;
  mirror.style.borderBottomWidth = style.borderBottomWidth;
  mirror.style.borderLeftWidth = style.borderLeftWidth;
  mirror.style.borderStyle = style.borderStyle;
  mirror.style.whiteSpace = style.whiteSpace;
  mirror.style.wordBreak = style.wordBreak;
  mirror.style.overflowWrap = style.overflowWrap;
  mirror.value = textarea.value;

  if (!mirror.isConnected) {
    document.documentElement.appendChild(mirror);
  }
  return mirror.scrollHeight;
}

/**
 * How many lines the message box grows to before it scrolls, unless the
 * `--og-composer-max-lines` token says otherwise: 9 on wider screens, 5 on a
 * phone, where the keyboard leaves little room.
 */
export const COMPOSER_MAX_LINES = 9;
export const COMPOSER_PHONE_MAX_LINES = 5;

function defaultComposerMaxLines(): number {
  return typeof window !== "undefined" && window.matchMedia?.("(max-width: 639px)").matches
    ? COMPOSER_PHONE_MAX_LINES
    : COMPOSER_MAX_LINES;
}

/** The message box's height at its line cap, from its own line height and padding. */
export function composerTextareaMaxHeight(textarea: HTMLTextAreaElement): number {
  const style = getComputedStyle(textarea);
  const lineHeight = Number.parseFloat(style.lineHeight);
  const line = Number.isFinite(lineHeight) ? lineHeight : 24;
  const padding =
    (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
  const lines = Number.parseFloat(style.getPropertyValue("--og-composer-max-lines"));
  return Math.round(line * (lines > 0 ? lines : defaultComposerMaxLines()) + padding);
}

/**
 * Autosize a composer textarea up to `maxPx` (the line cap by default). Never writes intermediate
 * `height: auto` / `0` on the live element — only the final pixel height.
 *
 * `measure` is injectable for unit tests; production always uses the off-DOM
 * mirror so shrink/steady never collapses the laid-out box.
 */
export function applyComposerTextareaHeight(
  textarea: HTMLTextAreaElement,
  maxPx: number = composerTextareaMaxHeight(textarea),
  measure: (el: HTMLTextAreaElement) => number = measureComposerContentHeight,
): void {
  const before = textarea.offsetHeight;
  // Overflow: content taller than the box — scrollHeight is the needed size.
  // Fit/shrink: content fits (or box is oversized) — measure off-DOM.
  const nextPx = Math.min(
    textarea.scrollHeight > textarea.clientHeight + 1 ? textarea.scrollHeight : measure(textarea),
    maxPx,
  );
  if (Math.abs(nextPx - before) < 1) {
    return;
  }
  textarea.style.height = `${nextPx}px`;
}

/**
 * How long Pause stays after the work stops when a message was queued just
 * before. Between a turn and that message, the session and its queue settle
 * through separate updates; this keeps Pause from blinking across that gap.
 * With nothing queued lately, Pause leaves with the work, so it never sits
 * beside "Done".
 */
const WORKING_CONTROLS_LINGER_MS = 1_000;
const NO_ATTACHMENTS: UseFileAttachmentsResult["attachments"] = [];
const NO_RESOURCES: ComposerState["restoredResources"] = [];

/**
 * `value`, but a `true` that just ended stays `true` for `lingerMs` when
 * `linger` holds at that moment. The falling edge is derived during render,
 * so no frame paints the cleared state before the linger starts; the rising
 * edge is immediate.
 */
function useLingeringTrue(value: boolean, lingerMs: number, linger = true): boolean {
  const [state, setState] = useState({ value, lingering: false });
  let current = state;
  if (state.value !== value) {
    current = { value, lingering: state.value && !value && linger };
    setState(current);
  }
  const { lingering } = current;
  const currentValue = current.value;
  useEffect(() => {
    if (!lingering || currentValue) return;
    const timer = setTimeout(
      () => setState((latest) => (latest.value ? latest : { value: false, lingering: false })),
      lingerMs,
    );
    return () => clearTimeout(timer);
  }, [currentValue, lingering, lingerMs]);
  return current.value || current.lingering;
}

/**
 * Headless interaction layer for a chat composer. It is the single owner of
 * delivery guards, keyboard routing, command interception, drag/drop, focus,
 * confirmation, and feedback state used by both the preset and primitives.
 */
export function useChatComposerController({
  delivery,
  draft,
  control,
  effectiveControl,
  queuedAheadCount = 0,
  canControlWorkspace = false,
  controlLinks,
  disabled = false,
  attachments,
  commands: commandsProp,
  commandContext,
  onClearView,
  onPaste,
  messages: messageOverrides,
  runControl = "stop",
  running = false,
  callActive = false,
  queuedRecall,
  imageTags = false,
}: UseChatComposerControllerOptions) {
  const t = useOpenGeniText();
  const commands = useMemo(() => commandsProp ?? defaultCommands(t), [commandsProp, t]);
  const formatError = useErrorMessage();
  const singleSend = delivery.singleSend === true;
  // Queue, Steer and Pause only mean something while the agent works; when
  // nothing runs or waits the composer just sends. A delivery that does not
  // report `working` keeps the working controls, as before.
  const deliveryWorking = delivery.working ?? true;
  // Send's wording follows what Send does right now, like the Steer/Queue
  // choice beside it. Only Stop lingers: stopping just after work ends is
  // harmless, while a lingering "Queue message" would describe a Send that no
  // longer queues.
  const working = deliveryWorking;
  // The queue empties as its message is admitted, often in the same update
  // that ends `working`, so "a message follows" is the queue seen lately.
  const queuedLately = useLingeringTrue(queuedAheadCount > 0, WORKING_CONTROLS_LINGER_MS);
  const workstreamWorking = useLingeringTrue(
    deliveryWorking || running,
    WORKING_CONTROLS_LINGER_MS,
    queuedLately,
  );
  const messages = useMemo(
    () => ({
      ...defaultChatComposerMessages(singleSend ? singleSendText(t) : t),
      ...messageOverrides,
    }),
    [messageOverrides, singleSend, t],
  );
  const id = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pauseButtonRef = useRef<HTMLButtonElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const listboxId = useId();
  // Paused only by a pause applied elsewhere (a person or agent pausing the
  // workstream or workspace); Stop never pauses.
  const paused = effectiveControl?.state === "paused";
  const [controlDetailsOpen, setControlDetailsOpen] = useState(false);
  const [paletteMounted, setPaletteMounted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // Which control's submission is in flight, so only that control shows it.
  const [submittingMode, setSubmittingMode] = useState<ComposerSubmitMode | null>(null);
  const submittingRef = useRef(false);
  const controlOperationRef = useRef(false);
  const deliveryValue = delivery.value;
  const setDeliveryValue = delivery.setValue;
  const mountedRef = useRef(true);
  const deliveredValueRef = useRef(deliveryValue);
  const liveValueRef = useRef(deliveryValue);
  const [renderedValue, setRenderedValue] = useState(deliveryValue);
  const deliveryChanged = deliveryValue !== deliveredValueRef.current;
  if (deliveryChanged) {
    deliveredValueRef.current = deliveryValue;
    liveValueRef.current = deliveryValue;
  }
  const setComposerValue = useCallback(
    (next: string) => {
      liveValueRef.current = next;
      setRenderedValue(next);
      setDeliveryValue(next);
    },
    [setDeliveryValue],
  );
  const visibleValue = deliveryChanged ? deliveryValue : renderedValue;

  const imageNumbers = useComposerImageTags({
    enabled: imageTags,
    attachments: attachments?.attachments ?? NO_ATTACHMENTS,
    restoredResources: draft?.restoredResources ?? NO_RESOURCES,
    loadFileContentType: attachments?.loadFileContentType,
    readValue: () => liveValueRef.current,
    setValue: setComposerValue,
    textareaRef,
  });

  useLayoutEffect(() => {
    if (renderedValue !== liveValueRef.current) {
      setRenderedValue(liveValueRef.current);
    }
  }, [deliveryValue, renderedValue]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const openControl = (event: Event) => {
      const requestedId =
        event instanceof CustomEvent &&
        isRecord(event.detail) &&
        typeof event.detail.composerId === "string"
          ? event.detail.composerId
          : null;
      if (requestedId && requestedId !== id) return;
      if (!requestedId) {
        const roots = document.querySelectorAll("[data-og-composer-id]");
        if (roots.length > 1 && !rootRef.current?.contains(document.activeElement)) return;
      }
      textareaRef.current?.scrollIntoView({ block: "end", behavior: "smooth" });
      if (paused) {
        setControlDetailsOpen(true);
        return;
      }
      window.requestAnimationFrame(() => pauseButtonRef.current?.focus());
    };
    document.addEventListener(OPEN_WORKSTREAM_CONTROL_EVENT, openControl);
    return () => document.removeEventListener(OPEN_WORKSTREAM_CONTROL_EVENT, openControl);
  }, [id, paused]);

  const blockedByAttachment = attachments?.hasUnresolved === true;

  const [dragging, setDragging] = useState(false);
  const dragCarriesFiles = (event: { dataTransfer: DataTransfer | null }): boolean =>
    event.dataTransfer !== null && [...event.dataTransfer.types].includes("Files");
  const handleDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!attachments || !dragCarriesFiles(event)) return;
      event.preventDefault();
      if (!disabled) setDragging(true);
    },
    [attachments, disabled],
  );
  const handleDragLeave = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!attachments) return;
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      setDragging(false);
    },
    [attachments],
  );
  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!attachments || !dragCarriesFiles(event)) return;
      event.preventDefault();
      setDragging(false);
      if (!disabled && event.dataTransfer.files.length > 0)
        attachments.addFiles(event.dataTransfer.files);
    },
    [attachments, disabled],
  );

  useEffect(() => {
    if (disabled) setDragging(false);
  }, [disabled]);

  const [notice, setNotice] = useState<Notice | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [confirmState, setConfirmState] = useState<ConfirmState>(null);
  const pendingConfirm = useRef<((confirmed: boolean) => void) | null>(null);

  const settleConfirmation = useCallback((confirmed: boolean) => {
    const resolve = pendingConfirm.current;
    pendingConfirm.current = null;
    setConfirmState(null);
    resolve?.(confirmed);
  }, []);

  useEffect(
    () => () => {
      pendingConfirm.current?.(false);
      pendingConfirm.current = null;
    },
    [],
  );

  // Autosize without collapsing the composer to 0 on every keystroke. The old
  // height→0→content pattern briefly expanded the timeline scroller and yanked
  // tip-follow while streams were live (pin/unpin flicker when typing fast).
  const resizeInputRafRef = useRef<number | null>(null);
  const resizeInput = useCallback(() => {
    if (resizeInputRafRef.current !== null) {
      return;
    }
    resizeInputRafRef.current = requestAnimationFrame(() => {
      resizeInputRafRef.current = null;
      const textarea = textareaRef.current;
      if (!textarea) {
        return;
      }
      applyComposerTextareaHeight(textarea);
    });
  }, []);
  useEffect(() => resizeInput(), [resizeInput, visibleValue]);
  useEffect(
    () => () => {
      if (resizeInputRafRef.current !== null) {
        cancelAnimationFrame(resizeInputRafRef.current);
        resizeInputRafRef.current = null;
      }
    },
    [],
  );

  const handlers = useMemo(
    () => ({
      notice: (next: Notice) => {
        setNotice(next);
        delivery.clearError();
      },
      openHelp: () => setHelpOpen(true),
      clearView: () => {
        if (!onClearView) return false;
        onClearView();
        return true;
      },
      confirm: (command: SlashCommand) =>
        new Promise<boolean>((resolve) => {
          pendingConfirm.current?.(false);
          pendingConfirm.current = resolve;
          setConfirmState({ command, resolve: settleConfirmation });
        }),
    }),
    [delivery, onClearView, settleConfirmation],
  );

  const palette = useSlashCommands({
    commands,
    context: commandContext,
    handlers,
    value: visibleValue,
    setValue: setComposerValue,
  });
  const paletteEnabled = commandContext !== undefined;
  const commandDraftBlocked = paletteEnabled && palette.isCommandDraft;
  const annotationsIncomplete = (delivery.annotations ?? []).some(
    (annotation) => annotation.note.trim().length === 0,
  );
  // Send can be pressed before everything it needs has loaded (right after the
  // page opens). A draft sent then waits, shown as sending, and goes out once
  // Send is allowed, instead of being silently ignored. It is cancelled when
  // the box is cleared, and otherwise ends only when the delivery has stopped
  // preparing and still can't send: a real blocker, which shows its message.
  const preparing = delivery.preparing === true;
  const hasDraftText = visibleValue.trim().length > 0 || (attachments?.attachments.length ?? 0) > 0;
  const waitsForPreparation = preparing && hasDraftText;
  const heldSendRef = useRef<((ready: boolean) => void) | null>(null);
  // The notice a held Send that gave up showed, so the next Send or edit can
  // clear exactly it; it must not outlive the moment or hide a later error.
  const heldSendNoticeRef = useRef<Notice | null>(null);
  const clearHeldSendNotice = useCallback(() => {
    const shown = heldSendNoticeRef.current;
    if (!shown) return;
    heldSendNoticeRef.current = null;
    setNotice((current) => (current === shown ? null : current));
  }, []);
  // A held Send uses the composer as it is when it is released.
  const latestSendRef = useRef({ delivery, singleSend });
  useLayoutEffect(() => {
    latestSendRef.current = { delivery, singleSend };
  });
  const deliveryCanSend = delivery.canSend;
  useEffect(() => {
    const release = heldSendRef.current;
    if (!release) return;
    const ready = deliveryCanSend && !disabled;
    if (!ready && waitsForPreparation) return;
    heldSendRef.current = null;
    release(ready);
  }, [deliveryCanSend, disabled, waitsForPreparation]);
  useEffect(
    () => () => {
      heldSendRef.current?.(false);
      heldSendRef.current = null;
    },
    [],
  );

  const submitBlocker: ComposerSubmitBlocker = disabled
    ? "disabled"
    : blockedByAttachment
      ? "attachment"
      : delivery.sending || submitting
        ? "sending"
        : commandDraftBlocked
          ? "command"
          : annotationsIncomplete
            ? "annotations"
            : delivery.canSend || waitsForPreparation
              ? null
              : "empty";
  const canSubmit = submitBlocker === null;

  const submit = useCallback(
    async (mode: ComposerSubmitMode): Promise<boolean> => {
      clearHeldSendNotice();
      if (commandDraftBlocked) {
        setNotice({ tone: "error", message: messages.slashCommandBlocked });
        delivery.clearError();
        return false;
      }
      if (disabled || blockedByAttachment || delivery.sending || submittingRef.current)
        return false;
      if (annotationsIncomplete) {
        setNotice({ tone: "error", message: messages.annotationNotesRequired });
        delivery.clearError();
        delivery.requestAnnotationReview?.();
        return false;
      }
      if (!delivery.canSend && !waitsForPreparation) return false;
      submittingRef.current = true;
      setSubmitting(true);
      setSubmittingMode(mode);
      try {
        if (!delivery.canSend) {
          let gaveUp = false;
          const ready = await new Promise<boolean>((resolve) => {
            // Never wait forever: a load that hangs ends the hold with a message.
            const limit = window.setTimeout(() => {
              if (heldSendRef.current !== settle) return;
              heldSendRef.current = null;
              gaveUp = true;
              resolve(false);
            }, HELD_SEND_LIMIT_MS);
            const settle = (value: boolean) => {
              window.clearTimeout(limit);
              resolve(value);
            };
            heldSendRef.current = settle;
          });
          if (!ready) {
            if (gaveUp && mountedRef.current) {
              const gaveUpNotice: Notice = {
                tone: "error",
                message: messages.heldSendGaveUp ?? t("composerMessages.heldSendGaveUp"),
              };
              heldSendNoticeRef.current = gaveUpNotice;
              setNotice(gaveUpNotice);
            }
            return false;
          }
        }
        const current = latestSendRef.current;
        // With one Send, Cmd/Ctrl+Enter is just Send.
        if (mode !== "steer" || current.singleSend) return await current.delivery.send();
        // Cmd/Ctrl+Enter and the button beside Send send the other way:
        // Steer when Send queues, queue when Send steers.
        return current.delivery.sendAlternate
          ? await current.delivery.sendAlternate()
          : await current.delivery.steer();
      } finally {
        submittingRef.current = false;
        if (mountedRef.current) {
          setSubmitting(false);
          setSubmittingMode(null);
        }
      }
    },
    [
      annotationsIncomplete,
      blockedByAttachment,
      clearHeldSendNotice,
      commandDraftBlocked,
      delivery,
      disabled,
      messages.annotationNotesRequired,
      messages.heldSendGaveUp,
      messages.slashCommandBlocked,
      t,
      waitsForPreparation,
    ],
  );

  const recallingRef = useRef(false);
  const caretToEndRef = useRef(false);
  const placeCaretAtEnd = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.focus();
    const end = textarea.value.length;
    textarea.setSelectionRange(end, end);
  }, []);
  useLayoutEffect(() => {
    if (!caretToEndRef.current) return;
    caretToEndRef.current = false;
    placeCaretAtEnd();
  }, [placeCaretAtEnd, visibleValue]);
  const recallQueued = useCallback(async () => {
    if (!queuedRecall || recallingRef.current) return;
    recallingRef.current = true;
    try {
      const outcome = await queuedRecall.recall();
      if (!mountedRef.current) return;
      if (outcome === "recalled") {
        caretToEndRef.current = true;
        // The value may already be rendered (or be empty for a files-only
        // prompt); settle the caret next frame either way.
        window.requestAnimationFrame(() => {
          if (!caretToEndRef.current) return;
          caretToEndRef.current = false;
          placeCaretAtEnd();
        });
      } else if (outcome === "already_sent") {
        setNotice({
          tone: "ok",
          message:
            messages.queuedPromptAlreadySent ?? t("composerMessages.queuedPromptAlreadySent"),
        });
      }
    } catch {
      // Recall is a convenience; the queue surface reports real failures.
    } finally {
      recallingRef.current = false;
    }
  }, [messages.queuedPromptAlreadySent, placeCaretAtEnd, queuedRecall, t]);

  // The visible page height when a key only a hardware keyboard sends was
  // last pressed. It counts only while the page keeps that height: a screen
  // keyboard rising later (the hardware one put away) changes it.
  const hardwareKeyHeight = useRef<number | null>(null);
  // The page's height before a screen keyboard opens: on mount, and as focus
  // arrives, before the keyboard has risen.
  useEffect(() => {
    noteViewportHeight();
    window.addEventListener("focusin", noteViewportHeight);
    return () => window.removeEventListener("focusin", noteViewportHeight);
  }, []);
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (paletteEnabled && paletteMounted && palette.onKeyDown(event)) return;
      if (
        queuedRecall?.available &&
        !disabled &&
        shouldRecallQueuedOnKey(event, {
          value: event.currentTarget.value,
          selectionStart: event.currentTarget.selectionStart,
          selectionEnd: event.currentTarget.selectionEnd,
          hasOtherContent:
            (delivery.annotations?.length ?? 0) > 0 ||
            (draft?.restoredResources.length ?? 0) > 0 ||
            (attachments?.attachments.length ?? 0) > 0,
          popupOpen: paletteEnabled && paletteMounted && palette.open,
        })
      ) {
        event.preventDefault();
        void recallQueued();
        return;
      }
      const visibleHeight = window.visualViewport
        ? window.visualViewport.height * window.visualViewport.scale
        : -1;
      if (isHardwareKeyboardKey(event)) hardwareKeyHeight.current = visibleHeight;
      const hardwareKeyboard =
        hardwareKeyHeight.current !== null &&
        Math.abs(hardwareKeyHeight.current - visibleHeight) < 1;
      const mode = composerKeySubmitMode(event, returnAddsNewLine(hardwareKeyboard));
      if (!mode) return;
      event.preventDefault();
      void submit(mode);
    },
    [
      attachments,
      delivery.annotations,
      disabled,
      draft?.restoredResources,
      palette,
      paletteEnabled,
      paletteMounted,
      queuedRecall,
      recallQueued,
      submit,
    ],
  );
  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      if (disabled) return;
      onPaste?.(event);
      // A wall of pasted text (logs, an email, a document) becomes one chip, so
      // the person's own words stay readable and the box keeps its size. The
      // agent still reads it in full, inside the message. Only where the chip
      // can be put back as text (`pastedTextFile`) and the host knows who will
      // see the chat (`pasteAsFile`, opt-in); otherwise the native paste.
      const clipboard = event.clipboardData;
      if (
        attachments?.pastedTextFile &&
        attachments.pasteAsFile === true &&
        clipboard &&
        !event.defaultPrevented &&
        !clipboard.files?.length
      ) {
        const text = clipboard.getData("text/plain");
        const lines = pastedTextAttachmentLines(text);
        if (lines !== null) {
          event.preventDefault();
          attachments.addFiles([new File([text], "Pasted text.txt", { type: "text/plain" })], {
            pastedText: { lines },
          });
          return;
        }
      }
      attachments?.addFromPaste(event);
    },
    [attachments, disabled, onPaste],
  );
  // A pasted-text chip goes back into the box as text: on request (to edit
  // it), or on its own when its upload fails, so a paste is never stuck.
  const attachmentListRef = useRef(attachments?.attachments);
  attachmentListRef.current = attachments?.attachments;
  // One restore per chip, whether asked for or on a failed upload.
  const restoringPastes = useRef(new Set<string>());
  // The caret to settle once the restored text has rendered.
  const restoredCaretRef = useRef<{
    start: number;
    end: number;
    focus: boolean;
    value: string;
  } | null>(null);
  const settleRestoredCaret = useCallback(() => {
    const caret = restoredCaretRef.current;
    const textarea = textareaRef.current;
    // Only once the restored text is in the box; React may not have drawn it yet.
    if (!caret || !textarea || textarea.value !== caret.value) return;
    restoredCaretRef.current = null;
    if (caret.focus) textarea.focus();
    textarea.setSelectionRange(caret.start, caret.end);
  }, []);
  useLayoutEffect(() => settleRestoredCaret(), [settleRestoredCaret, visibleValue]);
  const editPastedText = useCallback(
    async (attachmentId: string, { focus = true }: { focus?: boolean } = {}) => {
      const file = attachments?.pastedTextFile?.(attachmentId);
      if (!file || restoringPastes.current.has(attachmentId)) return;
      restoringPastes.current.add(attachmentId);
      let text: string;
      try {
        // A textarea reads Windows line endings as "\n"; match it, so the
        // caret settles once the restored text is in the box.
        text = (await file.text()).replace(/\r\n?/gu, "\n");
      } catch {
        restoringPastes.current.delete(attachmentId);
        return;
      }
      // The chip may be gone, or this composer (another chat now shows).
      if (
        !mountedRef.current ||
        !attachmentListRef.current?.some((attachment) => attachment.id === attachmentId)
      ) {
        restoringPastes.current.delete(attachmentId);
        return;
      }
      attachments?.remove(attachmentId);
      // Where the paste was: the box keeps its caret while a chip has focus.
      const textarea = textareaRef.current;
      const current = liveValueRef.current;
      // A failed upload restores on its own, after the person may have
      // selected other words: it goes at the end, never over a selection.
      const caret = focus && textarea !== null && textarea.value === current;
      const start = caret ? textarea.selectionStart : current.length;
      const end = caret ? textarea.selectionEnd : current.length;
      // Appended on its own: the person's caret or selection stays put.
      const kept = textarea && !focus ? [textarea.selectionStart, textarea.selectionEnd] : null;
      const next = current.slice(0, start) + text + current.slice(end);
      // A failed upload restores on its own; it must not open a phone's
      // keyboard the person didn't ask for.
      if (textarea && (focus || textarea.ownerDocument.activeElement === textarea)) {
        restoredCaretRef.current = kept
          ? { start: kept[0]!, end: kept[1]!, focus, value: next }
          : { start: start + text.length, end: start + text.length, focus, value: next };
        // Settled when the text renders, or next frame if it already had.
        requestAnimationFrame(settleRestoredCaret);
      }
      setComposerValue(next);
    },
    [attachments, setComposerValue, settleRestoredCaret],
  );
  const restoredFailedPastes = useRef(new Set<string>());
  const canReadPastes = Boolean(attachments?.pastedTextFile);
  // A saved draft still loading would replace the box's text when it lands:
  // a failed paste goes back after it, appended to the saved text.
  const draftLoading = draft?.draftLoading === true;
  useEffect(() => {
    // Until the pasted text can be read (a host may withhold it briefly), wait
    // rather than mark the chip as handled.
    if (!canReadPastes || draftLoading) return;
    for (const attachment of attachments?.attachments ?? []) {
      if (
        attachment.pastedText &&
        attachment.status === "failed" &&
        !restoredFailedPastes.current.has(attachment.id)
      ) {
        restoredFailedPastes.current.add(attachment.id);
        void editPastedText(attachment.id, { focus: false });
      }
    }
  }, [attachments?.attachments, canReadPastes, draftLoading, editPastedText]);
  const handleFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      if (!disabled && event.target.files) attachments?.addFiles(event.target.files);
      event.target.value = "";
    },
    [attachments, disabled],
  );

  const helpCommands = useMemo(
    () =>
      commands.filter((command) => {
        if (command.permission && commandContext) {
          const permissions = commandContext.permissions;
          return (
            permissions.includes(command.permission) || permissions.includes("workspace:admin")
          );
        }
        return true;
      }),
    [commandContext, commands],
  );
  // While Opengeni can't be reached the composer shows one calm line under
  // it, naming only the cause it knows (offline, updating, else reconnecting),
  // and keeps retrying; the error itself only surfaces if it outlasts a normal
  // update. An explicit action (Stop, Resume, Steer) is not retried for the
  // person, so it says calmly that it did not go through.
  const online = useDeviceOnline();
  // Switching networks reports offline for a moment; like a dropped stream,
  // going offline shows only once it lasts. A line already showing for
  // another reason names the offline cause at once.
  const lastingOffline = useDelayedFlag(!online, STREAM_RECONNECTING_NOTICE_DELAY_MS);
  const calmServiceFailure = useCalmServiceFailure(delivery.error);
  const calmActionFailure = calmServiceFailure && isActionFailure(delivery.error);
  const connectionCause = connectionNoticeCause({
    online,
    maintenance:
      delivery.serviceMaintenance === true ||
      (calmServiceFailure && isMaintenanceError(delivery.error)),
  });
  const connectionNotice: { cause: ConnectionNoticeCause; message: string } | null =
    lastingOffline || (calmServiceFailure && !calmActionFailure) || delivery.reconnecting === true
      ? { cause: connectionCause, message: connectionNoticeText(t, connectionCause) }
      : null;
  const activeNotice =
    notice ??
    (calmActionFailure
      ? { tone: "ok" as const, message: connectionActionNotice(t, connectionCause) }
      : delivery.error && !calmServiceFailure
        ? {
            tone: "error" as const,
            message: /control changed|paused while/i.test(delivery.error.message)
              ? messages.controlChangedError
              : formatError(
                  delivery.error,
                  composerSubmissionErrorMessage(
                    t,
                    delivery.error,
                    delivery.canBuyCredits ?? true,
                  ) || messages.sendFailedError,
                ),
          }
        : null);
  useEffect(() => {
    if (notice?.tone !== "ok") return;
    const timer = window.setTimeout(
      () => setNotice((current) => (current === notice ? null : current)),
      2400,
    );
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (annotationsIncomplete) return;
    setNotice((current) =>
      current?.message === messages.annotationNotesRequired ? null : current,
    );
  }, [annotationsIncomplete, messages.annotationNotesRequired]);
  // Editing the draft ends a held Send's notice (so does the next Send). A
  // background error, such as a draft read being retried, does not: the
  // person still needs to know their message wasn't sent.
  const attachmentCount = attachments?.attachments.length ?? 0;
  useEffect(() => {
    clearHeldSendNotice();
  }, [attachmentCount, clearHeldSendNotice, visibleValue]);

  const runControlOperation = useCallback(async (operation: () => Promise<void>) => {
    if (controlOperationRef.current) return false;
    controlOperationRef.current = true;
    try {
      await operation();
      return true;
    } finally {
      controlOperationRef.current = false;
    }
  }, []);

  const controlBusy = Boolean(control?.pausing || control?.resuming || control?.stopping);
  const pause = useCallback(
    async (reason?: string): Promise<boolean> => {
      if (!control || controlBusy) return false;
      return await runControlOperation(() => control.pause(reason));
    },
    [control, controlBusy, runControlOperation],
  );
  const resume = useCallback(
    async (reason?: string): Promise<boolean> => {
      if (!control || controlBusy) return false;
      return await runControlOperation(() => control.resume(reason));
    },
    [control, controlBusy, runControlOperation],
  );
  const resumeScope = useCallback(
    async (option: EffectiveSessionControl["resumeOptions"][number]): Promise<boolean> => {
      if (!control || controlBusy) return false;
      return await runControlOperation(() => control.resumeScope(option));
    },
    [control, controlBusy, runControlOperation],
  );

  // A host without Stop (an older custom composer state) keeps Pause.
  // An accepted Stop stays "stopping" until Stop would go away anyway (the
  // same lingering signal), so the button never comes back in between.
  const settling = useSettlingStop(control?.stop, Boolean(control?.stopping), workstreamWorking);
  const stop = useCallback(async (): Promise<boolean> => {
    if (!control || controlBusy) return false;
    const stopRun = settling.stop;
    if (!stopRun) return await pause();
    let accepted = false;
    const ran = await runControlOperation(async () => {
      accepted = await stopRun();
    });
    return ran && accepted;
  }, [control, controlBusy, pause, runControlOperation, settling.stop]);
  const stopping = settling.stopping;
  // Stop that would also end agents or background commands waits for the
  // person to confirm it inline; a lone reply stops at once.
  const stopConfirmation = control?.stopConfirmation ?? null;
  const cancelStopConfirmation = control?.cancelStopConfirmation;
  const confirmStop = useCallback(async (): Promise<boolean> => {
    const confirm = control?.confirmStop;
    if (!confirm || controlBusy) return false;
    let accepted = false;
    const ran = await runControlOperation(async () => {
      accepted = await settling.settle(confirm);
    });
    return ran && accepted;
  }, [control?.confirmStop, controlBusy, runControlOperation, settling]);
  // Once nothing works any more there is nothing left to confirm.
  useEffect(() => {
    if (stopConfirmation && !workstreamWorking) cancelStopConfirmation?.();
  }, [cancelStopConfirmation, stopConfirmation, workstreamWorking]);
  // A call that goes live takes the row back from a waiting Stop question.
  useEffect(() => {
    if (stopConfirmation && callActive) cancelStopConfirmation?.();
  }, [callActive, cancelStopConfirmation, stopConfirmation]);

  return {
    id,
    rootRef,
    textareaRef,
    imageNumbers,
    pauseButtonRef,
    fileInputRef,
    listboxId,
    effectiveControl,
    queuedAheadCount,
    canControlWorkspace,
    controlLinks,
    disabled,
    attachments,
    messages,
    sending: delivery.sending || submitting,
    error: delivery.error,
    clearError: delivery.clearError,
    addDictation: delivery.addDictation,
    hasDraftState: draft !== undefined,
    draftConflict: draft?.draftConflict ?? null,
    draftSaving: draft?.draftSaving ?? false,
    draftLoading: draft?.draftLoading ?? false,
    restoredResources: draft?.restoredResources ?? [],
    removeRestoredResource: draft?.removeRestoredResource,
    fileSource: draft?.fileSource,
    resolveDraftConflict: draft?.resolveDraftConflict,
    hasControl: control !== undefined,
    runControl,
    running,
    callActive,
    pausing: control?.pausing ?? false,
    resuming: control?.resuming ?? false,
    stopping,
    pause,
    stop,
    /** What a pressed Stop would also end, waiting for the person to confirm. */
    stopConfirmation,
    confirmStop,
    cancelStopConfirmation: () => cancelStopConfirmation?.(),
    resume,
    resumeScope,
    paused,
    controlDetailsOpen,
    setControlDetailsOpen,
    paletteMounted,
    setPaletteMounted,
    dragging,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    palette,
    paletteEnabled,
    commandDraftBlocked,
    confirmState,
    settleConfirmation,
    helpOpen,
    setHelpOpen,
    helpCommands,
    activeNotice,
    /**
     * Opengeni can't be reached: the one calm line under the composer, naming
     * the cause (`offline`, `updating` or `reconnecting`), never an error.
     */
    connectionNotice,
    /** @deprecated Use `connectionNotice`. True while it shows. */
    serviceUpdating: connectionNotice !== null,
    /** @deprecated Use `connectionNotice`. Its message. */
    serviceUpdatingMessage: connectionNotice?.message ?? connectionNoticeText(t, "reconnecting"),
    canSubmit,
    submitBlocker,
    submit,
    busySend: delivery.busySend ?? "queue",
    singleSend,
    /** The agent works here (a turn runs or messages wait); Send uses its working wording and the Steer/Queue choice shows. */
    working,
    /** This conversation, work it started or a pending wake keeps it working; Pause is offered (lingers briefly). */
    workstreamWorking,
    alternateSend: delivery.sendAlternate && working ? (delivery.alternateSend ?? null) : null,
    submittingMode,
    handleKeyDown,
    handlePaste,
    handleFileChange,
    focusInput: () => textareaRef.current?.focus(),
    setValue: setComposerValue,
    value: visibleValue,
    editPastedText,
  };
}

export type ChatComposerController = ReturnType<typeof useChatComposerController>;

const ComposerContext = createContext<ChatComposerController | null>(null);

/**
 * Whether a {@link SendButton} is mounted in this composer. While one is, Send
 * is the Stop control and {@link StopButton} renders nothing; a custom
 * composer with its own send control keeps the standalone Stop.
 */
const ComposerSendPresenceContext = createContext<{
  sendMounted: boolean;
  registerSend: () => () => void;
} | null>(null);

function useComposerController(): ChatComposerController {
  const controller = useContext(ComposerContext);
  if (!controller) throw new Error("useChatComposer must be used inside <Composer.Root>");
  return controller;
}

export type ChatComposerContextValue = Pick<
  ChatComposerController,
  | "id"
  | "value"
  | "setValue"
  | "addDictation"
  | "focusInput"
  | "submit"
  | "canSubmit"
  | "submitBlocker"
  | "disabled"
  | "sending"
  | "error"
  | "clearError"
  | "attachments"
  | "messages"
  | "effectiveControl"
  | "paused"
  | "hasControl"
  | "pausing"
  | "resuming"
  | "pause"
  | "resume"
  | "resumeScope"
>;

/** Read the nearest compound composer's safe accessory-facing state and actions. */
export function useChatComposer(): ChatComposerContextValue {
  return useComposerController();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export type ComposerRootProps = Omit<ComponentPropsWithoutRef<"div">, "children"> & {
  controller: ChatComposerController;
  children: ReactNode;
  /**
   * Measurement surface for responsive composer chrome. `viewport` preserves
   * the existing breakpoint behavior; `container` responds to this root's
   * inline size and also bounds composer-owned portalled menus to it.
   */
  responsiveBasis?: ResponsiveBasis | undefined;
};

export const Root = forwardRef<HTMLDivElement, ComposerRootProps>(function ComposerRoot(
  { controller, children, className, style, responsiveBasis = "viewport", ...props },
  forwardedRef,
) {
  const responsiveRootRef = useRef<HTMLDivElement | null>(null);
  const responsiveContext = useMemo(
    () => ({ responsiveBasis, rootRef: responsiveRootRef }),
    [responsiveBasis],
  );
  const [sendCount, setSendCount] = useState(0);
  const registerSend = useCallback(() => {
    setSendCount((count) => count + 1);
    return () => setSendCount((count) => count - 1);
  }, []);
  const sendPresence = useMemo(
    () => ({ sendMounted: sendCount > 0, registerSend }),
    [sendCount, registerSend],
  );
  // Provider stays on Root so optional Radix tip surfaces (voice input) work.
  // Ordinary composer actions use native `title` via ComposerTip to avoid
  // pulling Popper into every tip hotspot.
  return (
    <ComposerContext.Provider value={controller}>
      <ComposerSendPresenceContext.Provider value={sendPresence}>
        <ComposerResponsiveContext.Provider value={responsiveContext}>
          <TooltipProvider delayDuration={300}>
            <div
              {...props}
              ref={mergeRefs(controller.rootRef, responsiveRootRef, forwardedRef)}
              data-og-composer-id={controller.id}
              data-og-responsive-basis={responsiveBasis}
              className={cn("og-root og-composer", className)}
              style={{ paddingBottom: "env(safe-area-inset-bottom)", ...style }}
            >
              {children}
              <ComposerAnnouncements />
            </div>
          </TooltipProvider>
        </ComposerResponsiveContext.Provider>
      </ComposerSendPresenceContext.Provider>
    </ComposerContext.Provider>
  );
});

export type ComposerFrameProps = ComponentPropsWithoutRef<"div">;

export const Frame = forwardRef<HTMLDivElement, ComposerFrameProps>(function ComposerFrame(
  { className, ...props },
  ref,
) {
  return <div {...props} ref={ref} className={cn("relative", className)} />;
});

export type ComposerCommandPaletteProps = { className?: string | undefined };

export function CommandPalette({ className }: ComposerCommandPaletteProps) {
  const controller = useComposerController();
  const setPaletteMounted = controller.setPaletteMounted;
  useEffect(() => {
    setPaletteMounted(true);
    return () => setPaletteMounted(false);
  }, [setPaletteMounted]);
  if (!controller.paletteEnabled) return null;
  return (
    <div className={className}>
      <CommandPaletteView
        open={controller.palette.open && controller.confirmState === null}
        items={controller.palette.items}
        highlight={controller.palette.highlight}
        onHighlight={controller.palette.setHighlight}
        onRun={(index) => {
          controller.palette.setHighlight(index);
          void controller.palette.runAt(index);
        }}
        argHintText={controller.palette.activeArgHint}
        listboxId={controller.listboxId}
        label={controller.messages.slashCommandsLabel}
        dangerLabel={controller.messages.danger}
      />
    </div>
  );
}

type OwnedSurfaceProps = "onDragOver" | "onDragLeave" | "onDrop";
export type ComposerSurfaceProps = Omit<ComponentPropsWithoutRef<"div">, OwnedSurfaceProps>;

export const Surface = forwardRef<HTMLDivElement, ComposerSurfaceProps>(function ComposerSurface(
  { className, children, ...props },
  ref,
) {
  const controller = useComposerController();
  return (
    <div
      data-og-composer-surface=""
      // Nothing to send and nothing running: a voice control styled
      // `primary="when-empty"` becomes the one filled button.
      data-og-composer-empty={
        controller.submitBlocker === "empty" && !controller.working && !controller.running
          ? ""
          : undefined
      }
      {...props}
      ref={ref}
      onDragOver={controller.attachments ? controller.handleDragOver : undefined}
      onDragLeave={controller.attachments ? controller.handleDragLeave : undefined}
      onDrop={controller.attachments ? controller.handleDrop : undefined}
      className={cn(
        // Round like a pill, yet roomy enough for nine lines of text.
        "group/og-composer relative rounded-og-composer border border-og-border/90 bg-og-surface-1 shadow-og-sm",
        "transition-[border-color,box-shadow] duration-200 ease-og-out",
        "focus-within:border-og-accent/50 focus-within:shadow-og-glow",
        controller.dragging && "border-dashed border-og-accent",
        className,
      )}
    >
      {controller.dragging ? (
        <div
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-0 z-10 flex items-center justify-center",
            "rounded-og-composer bg-og-surface-1/85 text-og-menu font-medium text-og-accent backdrop-blur-[1px]",
          )}
        >
          <span className="inline-flex items-center gap-2">
            <PaperclipIcon className="size-4" />
            {controller.messages.dropFiles}
          </span>
        </div>
      ) : null}
      {children}
    </div>
  );
});

export function PausedState() {
  const controller = useComposerController();
  if (!controller.paused || !controller.effectiveControl || !controller.hasControl) return null;
  return (
    <WorkstreamPausedStrip
      control={controller.effectiveControl}
      queuedAheadCount={controller.queuedAheadCount}
      open={controller.controlDetailsOpen}
      busy={controller.resuming}
      sending={controller.sending}
      canControlWorkspace={controller.canControlWorkspace}
      controlLinks={controller.controlLinks}
      messages={controller.messages}
      onOpenChange={controller.setControlDetailsOpen}
      onResume={() => void controller.resume()}
      onResumeOption={(option) => void controller.resumeScope(option)}
    />
  );
}

export function RestoredResources() {
  const controller = useComposerController();
  const resources = controller.restoredResources;
  const onRemove = controller.removeRestoredResource;
  const fileSource = controller.fileSource;
  // A file still tracked as this composer's own upload already shows there.
  const uploadedFileIds = new Set(
    controller.attachments?.attachments.flatMap((attachment) =>
      attachment.file ? [attachment.file.id] : [],
    ) ?? [],
  );
  const restoredFiles = resources.flatMap((resource, index) =>
    resource.kind === "file" && !uploadedFileIds.has(resource.fileId)
      ? [{ fileId: resource.fileId, index }]
      : [],
  );
  const stored = useStoredFiles(
    fileSource,
    restoredFiles.map((file) => file.fileId),
  );
  const fileIdByIdRef = useRef(new Map<string, string>());
  const previewClient = fileSource?.client;
  const previewWorkspaceId = fileSource?.workspaceId;
  const previewSessionId = fileSource?.sessionId;
  // Stable across renders: the chips abort an open preview when it changes.
  const loadPreview = useMemo(
    () =>
      previewClient &&
      previewWorkspaceId !== undefined &&
      typeof previewClient.createFileDownloadUrl === "function"
        ? async (id: string) => {
            const fileId = fileIdByIdRef.current.get(id);
            return fileId
              ? await readStoredFilePreviewUrl(
                  {
                    client: previewClient,
                    workspaceId: previewWorkspaceId,
                    sessionId: previewSessionId,
                  },
                  fileId,
                )
              : undefined;
          }
        : undefined,
    [previewClient, previewSessionId, previewWorkspaceId],
  );
  if (resources.length === 0 || !onRemove) return null;
  // Restored files show exactly like files attached here: a stored image
  // loads its picture from the server on every device and after a reload.
  const fileEntries = stored.ready
    ? restoredFiles.flatMap(({ fileId, index }) => {
        const file = stored.files.get(fileId);
        return file
          ? [
              {
                index,
                attachment: storedFileAttachment(`restored-resource:${index}:${file.id}`, file),
              },
            ]
          : [];
      })
    : [];
  const shownFileIds = new Set(fileEntries.map((entry) => entry.attachment.file.id));
  const otherEntries = resources.flatMap((resource, index) =>
    resource.kind !== "file" ||
    (stored.ready && !uploadedFileIds.has(resource.fileId) && !shownFileIds.has(resource.fileId))
      ? [{ resource, index }]
      : [],
  );
  const indexById = new Map(fileEntries.map((entry) => [entry.attachment.id, entry.index]));
  fileIdByIdRef.current = new Map(
    fileEntries.map((entry) => [entry.attachment.id, entry.attachment.file.id]),
  );
  // Image tags number restored images by file; these chips are keyed by attachment.
  const imageNumbers = controller.imageNumbers;
  const restoredImageNumbers = imageNumbers
    ? new Map(
        fileEntries.flatMap((entry) => {
          const number = imageNumbers.get(restoredImageKey(entry.attachment.file.id));
          return number === undefined ? [] : [[entry.attachment.id, number] as const];
        }),
      )
    : undefined;
  return (
    <>
      {fileEntries.length > 0 ? (
        <AttachmentChips
          className={ATTACHMENT_CHIPS_PADDING}
          attachments={fileEntries.map((entry) => entry.attachment)}
          messages={controller.messages}
          disabled={controller.disabled}
          onRemove={(id) => {
            const index = indexById.get(id);
            if (index !== undefined) onRemove(index);
          }}
          onLoadPreview={loadPreview}
          imageNumbers={restoredImageNumbers}
        />
      ) : null}
      {otherEntries.length > 0 ? (
        <RestoredResourceChips
          entries={otherEntries}
          messages={controller.messages}
          onRemove={onRemove}
          imageNumbers={controller.imageNumbers}
        />
      ) : null}
    </>
  );
}

const ATTACHMENT_CHIPS_PADDING = "px-3 pt-2 pb-0.5";

export function Attachments() {
  const controller = useComposerController();
  if (!controller.attachments || controller.attachments.attachments.length === 0) return null;
  return (
    <AttachmentChips
      className={ATTACHMENT_CHIPS_PADDING}
      attachments={controller.attachments.attachments}
      messages={controller.messages}
      disabled={controller.disabled}
      onRemove={controller.attachments.remove}
      onRetry={controller.attachments.retry}
      editPastedText={(id) =>
        controller.attachments?.pastedTextFile?.(id)
          ? () => void controller.editPastedText(id)
          : undefined
      }
      onRetainPreview={controller.attachments.retainPreview}
      onLoadPreview={controller.attachments.loadPreview}
      imageNumbers={controller.imageNumbers}
    />
  );
}

type OwnedInputProps =
  | "value"
  | "defaultValue"
  | "onChange"
  | "onKeyDown"
  | "onPaste"
  | "disabled"
  | "aria-autocomplete"
  | "aria-controls"
  | "aria-activedescendant"
  | "aria-keyshortcuts";
export type ComposerInputProps = Omit<ComponentPropsWithoutRef<"textarea">, OwnedInputProps>;

const EDITING_FOCUS_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [role="textbox"]';
const POPUP_FOCUS_SELECTOR =
  '[role="menu"], [role="menubar"], [role="listbox"], [role="dialog"], [role="alertdialog"]';

/**
 * Initial focus is a convenience, not authority to move focus the person has
 * placed elsewhere. It yields to a field they started editing and to an open
 * menu, listbox, or dialog that does not contain the composer: moving focus
 * behind a non-modal popup dismisses it, and a modal surface owns focus until
 * it closes.
 */
function focusBelongsElsewhere(textarea: HTMLTextAreaElement): boolean {
  const active = textarea.ownerDocument.activeElement;
  if (!active || active === textarea) return false;
  if (active.closest(EDITING_FOCUS_SELECTOR)) return true;
  const popup = active.closest(POPUP_FOCUS_SELECTOR);
  if (popup) return !popup.contains(textarea);
  // A dismissed popup can restore a button or link while draft hydration is
  // still pending. Its focus remains intentional after the popup disappears.
  return (
    active !== textarea.ownerDocument.body && active !== textarea.ownerDocument.documentElement
  );
}

export const Input = forwardRef<HTMLTextAreaElement, ComposerInputProps>(function ComposerInput(
  { rows = 1, placeholder, className, "aria-label": ariaLabel, autoFocus = false, ...props },
  forwardedRef,
) {
  const controller = useComposerController();
  const autoFocusedRef = useRef(false);
  const paletteOpen =
    controller.paletteEnabled && controller.paletteMounted && controller.palette.open;

  // Focus once the controller is interactive. The textarea can mount disabled
  // (create-session draft hydrate), and the route can finish loading after the
  // person has already moved on, so this deliberately does not use the native
  // autoFocus attribute: that would take focus at mount without the guard.
  useEffect(() => {
    if (!autoFocus || controller.disabled || autoFocusedRef.current) return;
    const frame = window.requestAnimationFrame(() => {
      const textarea = controller.textareaRef.current;
      if (!textarea || textarea.disabled) return;
      autoFocusedRef.current = true;
      if (focusBelongsElsewhere(textarea)) return;
      textarea.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [autoFocus, controller.disabled, controller.textareaRef]);

  // Text rewraps when the box gets narrower or wider (panel resize, viewport
  // change), so refit the height on width changes, not only on edits.
  useEffect(() => {
    const textarea = controller.textareaRef.current;
    if (!textarea || typeof ResizeObserver === "undefined") return;
    let width = textarea.clientWidth;
    let frame: number | null = null;
    const observer = new ResizeObserver(() => {
      if (textarea.clientWidth === width) return;
      width = textarea.clientWidth;
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        applyComposerTextareaHeight(textarea);
      });
    });
    observer.observe(textarea);
    return () => {
      observer.disconnect();
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [controller.textareaRef]);

  return (
    <textarea
      {...props}
      ref={mergeRefs(controller.textareaRef, forwardedRef)}
      rows={rows}
      value={controller.value}
      onChange={(event) => controller.setValue(event.target.value)}
      onKeyDown={controller.handleKeyDown}
      onPaste={controller.handlePaste}
      placeholder={
        controller.paused && !controller.disabled
          ? controller.messages.pausedPlaceholder
          : (placeholder ?? controller.messages.messagePlaceholder)
      }
      disabled={controller.disabled}
      aria-label={ariaLabel ?? controller.messages.inputLabel}
      aria-keyshortcuts="Enter Meta+Enter Control+Enter Shift+Enter"
      aria-autocomplete={
        controller.paletteEnabled && controller.paletteMounted ? "list" : undefined
      }
      aria-controls={paletteOpen ? controller.listboxId : undefined}
      aria-activedescendant={
        paletteOpen ? `${controller.listboxId}-option-${controller.palette.highlight}` : undefined
      }
      className={cn(
        "og-composer-input block w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-og-composer md:px-5 md:text-og-composer-wide pointer-coarse:min-h-11",
        // Scrolled text fades out in the top padding instead of running into
        // the rounded edge; unscrolled text starts below it, so it never fades.
        "[mask-image:linear-gradient(to_bottom,transparent,#000_0.875rem)]",
        "text-og-fg placeholder:text-og-fg-subtle focus:outline-hidden focus-visible:outline-hidden",
        "disabled:cursor-not-allowed disabled:opacity-60",
        className,
      )}
    />
  );
});

export function Confirmation() {
  const controller = useComposerController();
  const command = controller.confirmState?.command;
  if (!command || !controller.confirmState) {
    if (!controller.stopConfirmation) return null;
    return (
      <StopConfirmBar
        confirmation={controller.stopConfirmation}
        messages={controller.messages}
        stopping={controller.stopping}
        onCancel={controller.cancelStopConfirmation}
        onConfirm={() => void controller.confirmStop()}
        returnFocusRef={controller.textareaRef}
      />
    );
  }
  return (
    <ConfirmBar
      command={command}
      messages={controller.messages}
      onCancel={() => controller.settleConfirmation(false)}
      onConfirm={() => controller.settleConfirmation(true)}
      returnFocusRef={controller.textareaRef}
    />
  );
}

export type ComposerFooterProps = ComponentPropsWithoutRef<"div">;

export const Footer = forwardRef<HTMLDivElement, ComposerFooterProps>(function ComposerFooter(
  { className, children, ...props },
  ref,
) {
  const signals = useComposerFooterSignalState();
  return (
    <div
      {...props}
      {...signals.attributes}
      ref={ref}
      className={cn(
        "og-composer-footer flex items-end gap-1.5 px-2 pb-2 pt-0.5 sm:px-2.5 sm:pb-2.5",
        // Mobile: one control row — never wrap into a second toolbar line.
        "max-sm:flex-nowrap max-sm:items-center max-sm:gap-1",
        className,
      )}
    >
      <ComposerFooterSignalProvider value={signals.report}>{children}</ComposerFooterSignalProvider>
    </div>
  );
});

export type ComposerControlsProps = ComponentPropsWithoutRef<"span">;

export const Controls = forwardRef<HTMLSpanElement, ComposerControlsProps>(
  function ComposerControls({ className, ...props }, ref) {
    return (
      <span
        {...props}
        ref={ref}
        className={cn(
          "og-composer-controls flex min-w-0 flex-1 flex-wrap items-center gap-1.5",
          // Phone: 44px touch targets already space themselves; tight gaps leave
          // the model pill room for its name.
          "max-sm:flex-nowrap max-sm:gap-0.5",
          className,
        )}
      />
    );
  },
);

export type ComposerHintProps = ComponentPropsWithoutRef<"span">;

export const Hint = forwardRef<HTMLSpanElement, ComposerHintProps>(function ComposerHint(
  { className, children, ...props },
  ref,
) {
  const controller = useComposerController();
  return (
    <span
      {...props}
      ref={ref}
      className={cn(
        "og-composer-hint min-w-0 flex-1 px-1.5 text-og-xs text-og-fg-subtle max-sm:hidden",
        className,
      )}
    >
      {children ?? controller.messages.keyboardHint}
    </span>
  );
});

export type ComposerActionsProps = ComponentPropsWithoutRef<"span">;

export const Actions = forwardRef<HTMLSpanElement, ComposerActionsProps>(function ComposerActions(
  { className, ...props },
  ref,
) {
  return (
    <span
      {...props}
      ref={ref}
      className={cn(
        "og-composer-actions ml-auto flex shrink-0 items-center gap-1.5",
        "max-sm:flex-nowrap max-sm:gap-0.5",
        className,
      )}
    />
  );
});

type OwnedButtonProps = "type" | "onClick" | "disabled";
export type ComposerAttachButtonProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  OwnedButtonProps
> & {
  accept?: string | undefined;
  multiple?: boolean | undefined;
};

export const AttachButton = forwardRef<HTMLButtonElement, ComposerAttachButtonProps>(
  function ComposerAttachButton(
    { accept, multiple = true, className, "aria-label": ariaLabel, title, children, ...props },
    ref,
  ) {
    const controller = useComposerController();
    if (!controller.attachments) return null;
    const tip = title ?? controller.messages.attachFiles;
    return (
      <>
        <input
          ref={controller.fileInputRef}
          type="file"
          accept={accept}
          multiple={multiple}
          data-og-composer-attach
          className="hidden"
          onChange={controller.handleFileChange}
        />
        <ComposerTip tip={tip}>
          <button
            {...props}
            ref={ref}
            type="button"
            disabled={controller.disabled}
            onClick={() => controller.fileInputRef.current?.click()}
            aria-label={ariaLabel ?? tip}
            className={cn(
              "inline-flex size-8 items-center justify-center rounded-full",
              "text-og-fg-muted transition-colors duration-150 hover:bg-og-surface-2 hover:text-og-fg",
              "disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:size-11",
              className,
            )}
          >
            {children ?? <PaperclipIcon className="size-4" />}
          </button>
        </ComposerTip>
      </>
    );
  },
);

export type ComposerModelPickerProps = {
  models?: ClientModel[] | undefined;
  /** Catalog-backed rows preferred over legacy provider-grouped models. */
  rows?: PickerModelRow[] | undefined;
  value?: string | undefined;
  onChange?: ((modelId: string) => void) | undefined;
  label?: string | undefined;
  className?: string | undefined;
  /** Offer only Codex models; other providers' models are shown disabled. */
  codexOnly?: boolean | undefined;
};

const keepModelOption = () => undefined;

/**
 * The composer's model choice: the same picker as the app's composer, in its
 * model-only form (this API chooses a model, not effort or speed).
 */
export function ModelPicker({
  models,
  rows,
  value,
  onChange,
  label,
  className,
  codexOnly,
}: ComposerModelPickerProps) {
  const controller = useComposerController();
  // Empty catalog rows (still loading) fall back to `models`, as the select did.
  const catalogRows = rows?.length ? rows : undefined;
  // Nothing to choose yet: no control, as the select did.
  if (!catalogRows && !models?.length) return null;
  return (
    <ModelPolicyPicker
      models={models}
      rows={catalogRows}
      // Without a value, show the first model, as the select it replaces did.
      model={value ?? catalogRows?.find((row) => row.selectable)?.id ?? models?.[0]?.id ?? ""}
      effort="medium"
      latencyMode="standard"
      allowLatencyMode={false}
      allowModelOptions={false}
      menuSide="top"
      onModelChange={(modelId) => onChange?.(modelId)}
      onEffortChange={keepModelOption}
      onLatencyModeChange={keepModelOption}
      disabled={controller.disabled}
      messages={{ label: label ?? controller.messages.modelLabel }}
      className={className}
      codexOnly={codexOnly}
    />
  );
}

export type ComposerPauseButtonProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  OwnedButtonProps
>;

/**
 * Whether the run control (Stop, or Pause under `runControl="pause"`) is
 * offered: `shown` while this conversation (or work it started, or a pending
 * wake) keeps it working; `reserved` when it would be offered but nothing is
 * working, so its room stays in the row (see {@link PauseButtonSlot}); `none`
 * otherwise. A host that tracks no workstream control shows Stop only while
 * `running`.
 */
function runControlPresence(controller: ChatComposerController): "shown" | "reserved" | "none" {
  if (controller.runControl === "none" || controller.paused || !controller.hasControl)
    return "none";
  if (!controller.effectiveControl) {
    if (controller.runControl !== "stop") return "none";
    return controller.running ? "shown" : "none";
  }
  return controller.workstreamWorking ? "shown" : "reserved";
}

function pausePresence(controller: ChatComposerController): "shown" | "reserved" | "none" {
  return controller.runControl === "pause" ? runControlPresence(controller) : "none";
}

function stopPresence(controller: ChatComposerController): "shown" | "reserved" | "none" {
  // A live call has its own controls; Stop waits until it ends.
  if (controller.callActive) return "none";
  return controller.runControl === "stop" ? runControlPresence(controller) : "none";
}

/** Pause's box, shared by the button and the room it keeps when hidden. */
const PAUSE_BOX_CLASS = "inline-flex size-8 items-center justify-center pointer-coarse:size-11";
/** On a narrow composer Pause steps aside while there is a draft. */
const PAUSE_YIELDS_CLASS = "og-composer-pause-yields max-sm:hidden";

/**
 * Keeps Pause's room in the controls row while Pause is hidden because
 * nothing is working. Placed at the end of the controls (whose free space is
 * empty anyway), it leaves the controls exactly as wide as when Pause shows
 * in the actions, so width-dependent controls such as the model picker's
 * label keep one layout through every turn instead of jumping as Pause comes
 * and goes. Invisible and hidden from assistive technology.
 */
export function PauseButtonSlot() {
  const controller = useComposerController();
  // Stop lives in Send, so only a separate Pause needs its room kept.
  if (pausePresence(controller) !== "reserved") return null;
  return (
    <span
      aria-hidden
      data-og-composer-pause-slot=""
      className={cn(
        PAUSE_BOX_CLASS,
        "invisible shrink-0",
        controller.submitBlocker !== "empty" && PAUSE_YIELDS_CLASS,
      )}
    />
  );
}

export const PauseButton = forwardRef<HTMLButtonElement, ComposerPauseButtonProps>(
  function ComposerPauseButton(
    { className, "aria-label": ariaLabel, title, children, ...props },
    ref,
  ) {
    const controller = useComposerController();
    if (pausePresence(controller) !== "shown") return null;
    const busy = controller.pausing || controller.resuming;
    const tip = title ?? controller.messages.pauseTitle;
    // On a narrow composer, Send and its Queue/Steer choice need the room
    // while there is a draft, so Pause steps aside until it is sent or
    // cleared, as the phone app's single trailing control does.
    const yieldsToDraft = controller.submitBlocker !== "empty";
    return (
      <ComposerTip tip={tip}>
        <button
          data-analytics-action="pause"
          {...props}
          ref={mergeRefs(controller.pauseButtonRef, ref)}
          type="button"
          onClick={() => void controller.pause()}
          disabled={busy}
          aria-label={ariaLabel ?? controller.messages.pauseAriaLabel}
          className={cn(
            PAUSE_BOX_CLASS,
            "rounded-full border border-og-border",
            "bg-og-surface-2 text-og-fg-muted transition-colors duration-150",
            "hover:border-og-status-waiting/50 hover:text-og-status-waiting",
            "disabled:opacity-50",
            yieldsToDraft && PAUSE_YIELDS_CLASS,
            className,
          )}
        >
          {children ??
            (busy ? (
              <LoaderCircleIcon className="size-3.5 animate-og-spin" />
            ) : (
              <PauseIcon className="size-3.5 fill-current" />
            ))}
        </button>
      </ComposerTip>
    );
  },
);

export type ComposerStopButtonProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  OwnedButtonProps
>;

/**
 * The standalone Stop, for custom composers with their own send control: shown
 * under `runControl="stop"` while the conversation works. Beside a
 * {@link SendButton} it renders nothing, since Send turns into Stop while the
 * conversation works and there is no draft, so a layout never shows two Stops.
 */
export const StopButton = forwardRef<HTMLButtonElement, ComposerStopButtonProps>(
  function ComposerStopButton(
    { className, "aria-label": ariaLabel, title, children, ...props },
    ref,
  ) {
    const t = useOpenGeniText();
    const controller = useComposerController();
    const sendPresence = useContext(ComposerSendPresenceContext);
    if (sendPresence?.sendMounted || stopPresence(controller) !== "shown") return null;
    const busy = controller.stopping || controller.pausing || controller.resuming;
    const label = ariaLabel ?? controller.messages.stopAriaLabel ?? t("composer.stop");
    const tip = title ?? controller.messages.stopTitle ?? label;
    return (
      <ComposerTip tip={tip}>
        <button
          data-analytics-action="stop"
          data-og-composer-stop=""
          {...props}
          ref={ref}
          type="button"
          onClick={() => void controller.stop()}
          disabled={busy}
          aria-label={label}
          className={cn(
            "inline-flex size-8 items-center justify-center rounded-full border border-og-border pointer-coarse:size-11",
            "bg-og-surface-1 text-og-fg transition-colors duration-150",
            "hover:bg-og-surface-2 disabled:opacity-50",
            className,
          )}
        >
          {children ??
            (busy ? (
              <LoaderCircleIcon className="size-3.5 animate-og-spin" />
            ) : (
              <SquareIcon className="size-3 fill-current" />
            ))}
        </button>
      </ComposerTip>
    );
  },
);

export type ComposerSendButtonProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  OwnedButtonProps
> & {
  /**
   * Shown in Send's place while there is nothing to send and nothing runs (for
   * example voice). `null`: for a host whose voice control already sits beside
   * Send. Either way Send steps aside only while a voice control is on screen
   * in this composer, so the row never loses its main button.
   */
  idleAction?: ReactNode | undefined;
};

export type ComposerAlternateSendButtonProps = Omit<ComposerSendButtonProps, "idleAction">;

/**
 * The other way to send while the agent works, beside Send: Steer when Send
 * queues, Queue when Send steers. It appears once there is something to send,
 * so touch users (who have no Cmd/Ctrl+Enter) always have both choices.
 * It is shown exactly when Send takes its busy path (`alternateSend`), and
 * keeps its word on every width; on narrow composers Pause steps aside while
 * there is a draft to make room, as on phones.
 */
export const AlternateSendButton = forwardRef<HTMLButtonElement, ComposerAlternateSendButtonProps>(
  function ComposerAlternateSendButton(
    { className, "aria-label": ariaLabel, title, children, ...props },
    ref,
  ) {
    const t = useOpenGeniText();
    const controller = useComposerController();
    if (
      controller.alternateSend === null ||
      controller.paused ||
      controller.submitBlocker === "empty" ||
      controller.submitBlocker === "disabled"
    )
      return null;
    const queues = controller.alternateSend === "queue";
    const label = queues
      ? (controller.messages.queueLabel ?? t("composerMessages.queue"))
      : (controller.messages.steerLabel ?? t("composerMessages.steer"));
    const tip =
      title ??
      (controller.submitBlocker === "annotations"
        ? controller.messages.annotationNotesRequired
        : queues
          ? (controller.messages.queueTitle ?? t("composerMessages.queueRunsAfterCurrentWork"))
          : (controller.messages.steerTitle ?? t("composerMessages.steerReadsItSoon")));
    const inFlight = controller.sending && controller.submittingMode === "steer";
    return (
      <ComposerTip tip={tip}>
        <button
          data-analytics-action={queues ? "queue" : "steer"}
          data-og-composer-alternate-send=""
          {...props}
          ref={ref}
          type="button"
          onClick={(event) => {
            // This button goes away once the draft is sent. Return keyboard
            // and screen-reader focus to the message box instead of the page.
            const hadFocus = event.currentTarget === document.activeElement;
            void controller.submit("steer").then((sent) => {
              if (sent && hadFocus) controller.focusInput();
            });
          }}
          disabled={!controller.canSubmit}
          aria-label={ariaLabel ?? label}
          aria-keyshortcuts="Meta+Enter Control+Enter"
          className={cn(
            "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full px-3 pointer-coarse:h-11 pointer-coarse:px-4",
            "border border-og-border bg-og-surface-1 text-og-control font-medium text-og-fg",
            "transition-[background-color,transform,opacity] duration-150 ease-og-spring",
            "hover:bg-og-surface-2 active:scale-95",
            "disabled:cursor-not-allowed disabled:opacity-50",
            className,
          )}
        >
          {children ??
            (inFlight ? (
              <>
                <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-og-spin" />
                <span>{label}</span>
              </>
            ) : (
              label
            ))}
        </button>
      </ComposerTip>
    );
  },
);

export const SendButton = forwardRef<HTMLButtonElement, ComposerSendButtonProps>(
  function ComposerSendButton(
    { className, "aria-label": ariaLabel, title, children, idleAction, ...props },
    ref,
  ) {
    const t = useOpenGeniText();
    const controller = useComposerController();
    // While Send is on screen it is the Stop control, so a StopButton in the
    // same composer steps aside. A layout effect registers it before paint.
    const registerSend = useContext(ComposerSendPresenceContext)?.registerSend;
    useLayoutEffect(() => registerSend?.(), [registerSend]);
    // While the conversation works and there is nothing to send, Send is
    // Stop, in the same place and size. Typing turns it back into Send, which
    // queues as usual.
    const stopMode =
      stopPresence(controller) === "shown" &&
      (controller.submitBlocker === "empty" || controller.stopping);
    if (stopMode) {
      const busy = controller.stopping || controller.pausing || controller.resuming;
      const label = controller.messages.stopAriaLabel ?? t("composer.stop");
      const tip = controller.messages.stopTitle ?? label;
      return (
        <ComposerTip tip={tip}>
          <button
            data-analytics-action="stop"
            data-og-composer-stop=""
            {...props}
            ref={mergeRefs(controller.pauseButtonRef, ref)}
            type="button"
            onClick={(event) => {
              // A keyboard press (detail 0) would leave focus on a button that
              // disables and then turns back into Send; keep it in the box.
              const fromKeyboard = event.detail === 0;
              void controller.stop();
              if (fromKeyboard) controller.focusInput();
            }}
            disabled={busy}
            data-og-tip={tip}
            aria-label={label}
            className={cn(
              "inline-flex size-8 items-center justify-center rounded-full pointer-coarse:size-11",
              "border border-og-primary-border bg-og-primary text-og-primary-fg",
              "transition-[background-color,transform,opacity] duration-150 ease-og-spring",
              "hover:bg-og-primary-hover active:scale-95",
              "disabled:cursor-not-allowed disabled:opacity-50",
              className,
            )}
          >
            {busy ? (
              <LoaderCircleIcon className="size-4 animate-og-spin" />
            ) : (
              <SquareIcon className="size-3 fill-current" />
            )}
          </button>
        </ComposerTip>
      );
    }
    // With nothing to send and nothing running, the host's idle action (voice)
    // takes Send's place: one round primary button, as in a pill composer.
    // Until voice actually shows (its models load, or none exists here) a
    // disabled Send keeps the place, so the row never loses its main button.
    const idleSlot =
      idleAction !== undefined &&
      controller.submitBlocker === "empty" &&
      !controller.working &&
      !controller.running;
    // The same single-button mode while it runs: Stop is the one
    // primary button until there is something to send.
    if (!idleSlot && idleAction !== undefined && controller.submitBlocker === "empty") return null;
    const tip =
      title ??
      (controller.submitBlocker === "annotations"
        ? controller.messages.annotationNotesRequired
        : controller.paused
          ? controller.messages.sendAndResumeTitle
          : !controller.working
            ? (controller.messages.idleSendTitle ?? controller.messages.sendTitle)
            : controller.busySend === "steer"
              ? (controller.messages.steerSendTitle ?? controller.messages.sendTitle)
              : controller.messages.sendTitle);
    return (
      <>
        {idleSlot ? idleAction : null}
        <ComposerTip tip={tip}>
          <button
            data-analytics-action="send"
            {...props}
            ref={ref}
            type="button"
            onClick={(event) => {
              // Send is disabled once the draft is sent; keep keyboard and
              // screen-reader focus in the message box.
              const hadFocus = event.currentTarget === document.activeElement;
              void controller.submit("queue").then((sent) => {
                if (sent && hadFocus) controller.focusInput();
              });
            }}
            disabled={!controller.canSubmit}
            data-og-tip={tip}
            aria-label={
              ariaLabel ??
              (controller.paused
                ? controller.messages.sendAndResumeAriaLabel
                : controller.messages.sendMessageAriaLabel)
            }
            className={cn(
              "inline-flex size-8 items-center justify-center rounded-full pointer-coarse:size-11",
              "border border-og-primary-border bg-og-primary text-og-primary-fg",
              "transition-[background-color,transform,opacity] duration-150 ease-og-spring",
              "hover:bg-og-primary-hover active:scale-95",
              "disabled:cursor-not-allowed disabled:opacity-50",
              // Voice on screen right before it is the one main button then.
              idleSlot && "[&:is(.og-realtime-control~*)]:hidden",
              className,
            )}
          >
            {children ??
              (controller.sending && controller.submittingMode !== "steer" ? (
                <LoaderCircleIcon className="size-4 animate-og-spin" />
              ) : (
                <ArrowUpIcon className="size-4" />
              ))}
          </button>
        </ComposerTip>
      </>
    );
  },
);

export function Help() {
  const controller = useComposerController();
  return (
    <AnimatePresence>
      {controller.helpOpen ? (
        <HelpPanel
          commands={controller.helpCommands}
          messages={controller.messages}
          onClose={() => controller.setHelpOpen(false)}
        />
      ) : null}
    </AnimatePresence>
  );
}

export function Status() {
  const controller = useComposerController();
  return (
    <>
      <AnimatePresence>
        {controller.activeNotice ? (
          // Visible only: the composer root's ComposerAnnouncements region
          // already announces this notice, so a second live region here would
          // make screen readers read it twice.
          <motion.p
            key="notice"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className={cn(
              "overflow-hidden px-1 pt-1.5 text-og-control",
              controller.activeNotice.tone === "ok" ? "text-og-fg-muted" : "text-og-status-failed",
            )}
          >
            {controller.activeNotice.message}
          </motion.p>
        ) : controller.connectionNotice ? (
          <motion.p
            key="connection"
            data-og-composer-status={controller.connectionNotice.cause}
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="flex items-center gap-1.5 overflow-hidden px-1 pt-1.5 text-og-control text-og-fg-muted"
          >
            {/* Offline waits on the device, so nothing spins. */}
            {controller.connectionNotice.cause === "offline" ? (
              <WifiOffIcon aria-hidden="true" className="size-3.5 shrink-0" />
            ) : (
              <LoaderCircleIcon
                aria-hidden="true"
                className="size-3.5 shrink-0 animate-og-spin motion-reduce:animate-none"
              />
            )}
            <span>{controller.connectionNotice.message}</span>
          </motion.p>
        ) : null}
      </AnimatePresence>
      {controller.draftConflict ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-2 px-1 text-og-xs text-og-status-failed">
          <span className="min-w-0 flex-1">{controller.messages.draftConflict}</span>
          <button
            type="button"
            className="underline underline-offset-2"
            onClick={() => void controller.resolveDraftConflict?.("use_remote")}
          >
            {controller.messages.useOtherDraft}
          </button>
          <button
            type="button"
            className="font-medium underline underline-offset-2"
            onClick={() => void controller.resolveDraftConflict?.("keep_mine")}
          >
            {controller.messages.keepMine}
          </button>
        </div>
      ) : null}
    </>
  );
}

function ComposerAnnouncements() {
  const controller = useComposerController();
  return (
    <div className="sr-only">
      {controller.activeNotice ? (
        <p role={controller.activeNotice.tone === "error" ? "alert" : "status"}>
          {controller.activeNotice.message}
        </p>
      ) : controller.connectionNotice ? (
        <p role="status">{controller.connectionNotice.message}</p>
      ) : null}
      {controller.draftConflict ? <p role="alert">{controller.messages.draftConflict}</p> : null}
    </div>
  );
}

function mergeRefs<T>(...refs: Array<Ref<T> | undefined>): (node: T | null) => void {
  return (node) => {
    for (const ref of refs) {
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    }
  };
}

function WorkstreamPausedStrip({
  control,
  queuedAheadCount,
  open,
  busy,
  sending,
  canControlWorkspace,
  controlLinks,
  messages,
  onOpenChange,
  onResume,
  onResumeOption,
}: {
  control: EffectiveSessionControl;
  queuedAheadCount: number;
  open: boolean;
  busy: boolean;
  sending: boolean;
  canControlWorkspace: boolean;
  controlLinks: ComposerControlLinks | undefined;
  messages: ChatComposerMessages;
  onOpenChange: (open: boolean) => void;
  onResume: () => void;
  onResumeOption: (option: EffectiveSessionControl["resumeOptions"][number]) => void;
}) {
  const blocker = control.primaryBlocker;
  const cause =
    blocker?.kind === "workspace"
      ? messages.workspacePaused
      : control.directState === "paused"
        ? messages.pausedHere
        : messages.pausedBy(blocker?.displayName ?? messages.parentBlocker);
  const primary = control.resumeOptions.find((option) => option.scope === "selected");
  const broaderOptions = control.resumeOptions.filter(
    (option) =>
      option !== primary &&
      option.scope !== "selected" &&
      (option.scope !== "workspace" || canControlWorkspace),
  );
  return (
    <div className="border-b border-og-status-waiting/25 bg-og-status-waiting/[0.07]">
      <div className="flex min-w-0 items-center gap-2 px-3 py-2">
        <PauseIcon className="size-3.5 shrink-0 text-og-status-waiting" />
        <button
          type="button"
          className="min-w-0 flex-1 text-left"
          onClick={() => onOpenChange(!open)}
          aria-expanded={open}
        >
          <span className="block truncate text-og-xs font-medium text-og-fg">{cause}</span>
          <span className="block truncate text-[11px] text-og-fg-muted">
            {queuedAheadCount > 0
              ? messages.queuedAhead(queuedAheadCount)
              : sending
                ? messages.resumingAndSending
                : messages.nextMessageResumes}
          </span>
        </button>
        <button
          type="button"
          aria-label={messages.resumeThisWorkstream}
          className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-og-md border border-og-primary-border bg-og-primary px-2.5 text-og-xs font-medium text-og-primary-fg hover:bg-og-primary-hover disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11"
          disabled={busy}
          onClick={onResume}
        >
          {busy ? (
            <LoaderCircleIcon className="size-3.5 animate-og-spin" />
          ) : (
            <PlayIcon className="size-3.5 fill-current" />
          )}
          <span className="og-composer-resume-label-long hidden min-[400px]:inline">
            {messages.resumeThisWorkstream}
          </span>
          <span className="og-composer-resume-label-short min-[400px]:hidden">
            {messages.resumeShort}
          </span>
        </button>
        <button
          type="button"
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-og-md text-og-fg-muted hover:bg-og-surface-2 pointer-coarse:size-11"
          onClick={() => onOpenChange(!open)}
          aria-label={open ? messages.hidePauseDetails : messages.showPauseDetails}
        >
          <ChevronDownIcon className={cn("size-3.5 transition-transform", open && "rotate-180")} />
        </button>
      </div>
      {open ? (
        <div className="border-t border-og-status-waiting/20 px-3 pb-3 pt-2">
          <ul className="grid gap-2" aria-label={messages.pauseReasonsLabel}>
            {control.blockers.map((entry, index) => (
              <li
                key={`${entry.kind}-${entry.sessionId ?? "workspace"}-${entry.revision}`}
                className="text-og-xs"
              >
                <span className="font-medium text-og-fg">
                  {index === 0 ? messages.pausedByLabel : messages.alsoPausedByLabel}
                </span>
                {blockerHref(entry, controlLinks) ? (
                  <a
                    href={blockerHref(entry, controlLinks)}
                    className="font-medium text-og-fg underline decoration-og-border-strong underline-offset-2 hover:text-og-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
                  >
                    {entry.displayName}
                  </a>
                ) : (
                  <span className="font-medium text-og-fg">{entry.displayName}</span>
                )}
                {entry.reason ? <span className="text-og-fg-muted"> · {entry.reason}</span> : null}
                {entry.actor ? <span className="text-og-fg-subtle"> · {entry.actor}</span> : null}
                {entry.changedAt ? (
                  <span className="text-og-fg-subtle">
                    {" "}
                    · {messages.formatRelativeTime(entry.changedAt)}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
          {broaderOptions.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {broaderOptions.map((option) => (
                <ComposerTip
                  key={`${option.scope}-${option.targetId ?? "selected"}`}
                  tip={option.impactCopy}
                >
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onResumeOption(option)}
                    className="rounded-og-md border border-og-border bg-og-surface-1 px-2 py-1 text-og-xs text-og-fg-muted hover:bg-og-surface-2 hover:text-og-fg pointer-coarse:min-h-10"
                  >
                    <span className="block font-medium">
                      {option.scope === "workspace"
                        ? messages.resumeWorkspace
                        : messages.resumeFromSession}
                    </span>
                    <span className="block text-[10px] text-og-fg-subtle">
                      {option.selectedStateAfter === "active"
                        ? messages.sessionCanRun
                        : messages.stillPausedBy(
                            option.remainingPrimaryBlocker?.displayName ?? messages.narrowerPause,
                          )}
                    </span>
                  </button>
                </ComposerTip>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function blockerHref(
  blocker: EffectiveSessionControl["blockers"][number],
  links: ComposerControlLinks | undefined,
): string | undefined {
  if (blocker.kind === "workspace") return links?.workspaceHref;
  return blocker.sessionId ? links?.sessionHref?.(blocker.sessionId) : undefined;
}

function RestoredResourceChips({
  entries,
  messages,
  onRemove,
  imageNumbers,
}: {
  entries: Array<{ resource: ComposerState["restoredResources"][number]; index: number }>;
  messages: ChatComposerMessages;
  onRemove: (index: number) => void;
  /** With image tags on, the number each restored image's tag carries. */
  imageNumbers?: ReadonlyMap<string, number> | undefined;
}) {
  const t = useOpenGeniText();
  return (
    <div
      className="flex flex-wrap gap-1.5 border-b border-og-border px-3 py-2"
      aria-label={messages.restoredResourcesLabel}
    >
      {entries.map(({ resource, index }) => (
        <span
          key={`${resource.kind}-${resource.kind === "file" ? resource.fileId : resource.uri}`}
          className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-og-md border border-og-border bg-og-surface-2 px-2 py-1 text-og-xs text-og-fg-muted"
        >
          <FileIcon className="size-3 shrink-0" />
          {resource.kind === "file" && imageNumbers?.has(restoredImageKey(resource.fileId)) ? (
            <ImageTagLabel>
              {t("composer.imageTag", {
                number: imageNumbers.get(restoredImageKey(resource.fileId))!,
              })}
            </ImageTagLabel>
          ) : null}
          <span className="truncate">
            {resource.kind === "file" ? messages.restoredFile(resource.fileId) : resource.uri}
          </span>
          <button
            type="button"
            className="shrink-0 hover:text-og-fg"
            onClick={() => onRemove(index)}
            aria-label={messages.removeRestoredResource(index)}
          >
            <XIcon className="size-3" />
          </button>
        </span>
      ))}
    </div>
  );
}

/** How long after it shows the confirmation ignores its Stop, so a double-pressed Stop can't confirm itself. */
const STOP_CONFIRM_ARM_MS = 350;

/**
 * Asks before a Stop that would also end agents or background commands. It
 * takes the footer's place, like a dangerous slash command's confirmation;
 * Escape or Cancel keeps everything running.
 */
function StopConfirmBar({
  confirmation,
  messages,
  stopping,
  onCancel,
  onConfirm,
  returnFocusRef,
}: {
  confirmation: ComposerStopConfirmation;
  messages: ChatComposerMessages;
  stopping: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  returnFocusRef?: RefObject<HTMLTextAreaElement | null> | undefined;
}) {
  const t = useOpenGeniText();
  const barRef = useRef<HTMLDivElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const shownAtRef = useRef(0);
  const descriptionId = useId();
  useEffect(() => {
    shownAtRef.current = Date.now();
    confirmRef.current?.focus({ preventScroll: true });
    const bar = barRef.current;
    const returnTo = returnFocusRef?.current ?? null;
    return () => {
      // Focus left inside the closing bar goes back to the box, except on a
      // touch screen, where focusing the box would open the keyboard.
      if (!bar?.contains(document.activeElement)) return;
      if (window.matchMedia?.("(pointer: coarse)").matches) {
        (document.activeElement as HTMLElement | null)?.blur();
        return;
      }
      returnTo?.focus({ preventScroll: true });
    };
  }, [returnFocusRef]);
  const description =
    messages.stopConfirmDescription?.(confirmation) ??
    defaultStopConfirmDescription(t, confirmation);
  return (
    <div
      ref={barRef}
      role="alertdialog"
      aria-label={messages.stopConfirmLabel ?? t("composerMessages.confirmStop")}
      aria-describedby={descriptionId}
      data-testid="stop-confirm"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
      className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-2.5 pb-2.5 pt-1"
    >
      <span id={descriptionId} className="min-w-0 flex-1 basis-48 px-1.5 text-og-sm text-og-fg">
        {description}
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-og-md border border-og-border bg-og-surface-2 px-2.5 py-1 text-og-sm text-og-fg-muted hover:bg-og-surface-3 pointer-coarse:min-h-11"
        >
          {messages.cancel}
        </button>
        <button
          ref={confirmRef}
          type="button"
          data-analytics-action="stop-confirm"
          disabled={stopping}
          onClick={() => {
            if (Date.now() - shownAtRef.current < STOP_CONFIRM_ARM_MS) return;
            onConfirm();
          }}
          className="rounded-og-md border border-og-status-failed/50 bg-og-status-failed/15 px-2.5 py-1 text-og-sm text-og-status-failed hover:bg-og-status-failed/25 disabled:opacity-50 pointer-coarse:min-h-11"
        >
          {messages.stopConfirmAction ?? messages.stopAriaLabel ?? t("composer.stop")}
        </button>
      </span>
    </div>
  );
}

function ConfirmBar({
  command,
  messages,
  onCancel,
  onConfirm,
  returnFocusRef,
}: {
  command: SlashCommand;
  messages: ChatComposerMessages;
  onCancel: () => void;
  onConfirm: () => void;
  returnFocusRef?: RefObject<HTMLTextAreaElement | null> | undefined;
}) {
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const descriptionId = useId();
  useEffect(() => {
    const returnTo = returnFocusRef?.current ?? null;
    confirmRef.current?.focus();
    return () => returnTo?.focus();
  }, [returnFocusRef]);
  return (
    <div
      role="alertdialog"
      aria-label={messages.confirmCommand(command.name)}
      aria-describedby={descriptionId}
      data-testid="danger-confirm"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
      className="flex items-end justify-between gap-2 px-2.5 pb-2.5 pt-1"
    >
      <span id={descriptionId} className="min-w-0 flex-1 px-1.5 text-og-sm text-og-status-failed">
        {messages.confirmDescription(command)}
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-og-md border border-og-border bg-og-surface-2 px-2.5 py-1 text-og-sm text-og-fg-muted hover:bg-og-surface-3 pointer-coarse:min-h-11"
        >
          {messages.cancel}
        </button>
        <button
          ref={confirmRef}
          type="button"
          onClick={onConfirm}
          className="rounded-og-md border border-og-status-failed/50 bg-og-status-failed/15 px-2.5 py-1 text-og-sm text-og-status-failed hover:bg-og-status-failed/25 pointer-coarse:min-h-11"
        >
          {messages.runCommand(command.name)}
        </button>
      </span>
    </div>
  );
}

function HelpPanel({
  commands,
  messages,
  onClose,
}: {
  commands: readonly SlashCommand[];
  messages: ChatComposerMessages;
  onClose: () => void;
}) {
  return (
    <motion.div
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: "auto" }}
      exit={{ opacity: 0, height: 0 }}
      className="mt-2 overflow-hidden rounded-og-lg border border-og-border bg-og-surface-2"
    >
      <div className="flex items-center justify-between border-b border-og-border px-3 py-1.5">
        <span className="text-og-sm font-medium text-og-fg">{messages.commands}</span>
        <button
          type="button"
          onClick={onClose}
          className="text-og-xs text-og-fg-subtle hover:text-og-fg"
        >
          {messages.close}
        </button>
      </div>
      <ul className="py-1">
        {commands.map((command) => {
          const hint = argHint(command.args);
          return (
            <li key={command.name} className="flex items-baseline gap-2 px-3 py-1">
              <span className="font-og-mono text-og-sm text-og-accent">
                /{command.name}
                {hint ? <span className="ml-1 text-og-fg-subtle">{hint}</span> : null}
              </span>
              <span className="text-og-sm text-og-fg-muted">{command.description}</span>
              {command.danger ? (
                <span className="ml-auto rounded-og-xs bg-og-status-failed/15 px-1 text-og-xs uppercase tracking-wide text-og-status-failed">
                  {messages.danger}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </motion.div>
  );
}
