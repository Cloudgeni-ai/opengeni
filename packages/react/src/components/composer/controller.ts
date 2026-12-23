import { type EffectiveSessionControl, isMaintenanceError } from "@opengeni/sdk";
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { defaultCommands } from "../../commands/registry";
import type { Notice, SlashCommand } from "../../commands/types";
import { defaultChatComposerMessages } from "../../composer-messages";
import type { ComposerState } from "../../hooks/use-composer/types";
import { useComposerImageTags } from "../../hooks/use-composer-image-tags";
import type { UseFileAttachmentsResult } from "../../hooks/use-file-attachments";
import { shouldRecallQueuedOnKey } from "../../hooks/use-queued-prompt-recall";
import { useSettlingStop } from "../../hooks/use-settling-stop";
import { type ConfirmState, useSlashCommands } from "../../hooks/use-slash-commands";
import { useErrorMessage } from "../../lib/error-message";
import { composerSubmissionErrorMessage } from "../../lib/format";
import {
  type ConnectionNoticeCause,
  connectionActionNotice,
  connectionNotice as connectionNoticeText,
  connectionNoticeCause,
  isActionFailure,
} from "../../lib/transient-retry";
import {
  STREAM_RECONNECTING_NOTICE_DELAY_MS,
  useCalmServiceFailure,
  useDelayedFlag,
  useDeviceOnline,
} from "../../lib/use-calm-service-failure";
import { useOpenGeniText } from "../../messages/runtime";
import { singleSendText } from "../../messages/single-send";
import { OPEN_WORKSTREAM_CONTROL_EVENT } from "../../workstream-control-event";
import {
  composerKeySubmitMode,
  isHardwareKeyboardKey,
  noteViewportHeight,
  returnAddsNewLine,
} from "./keyboard";
import { pastedTextAttachmentLines } from "./pasted-text";
import { applyComposerTextareaHeight } from "./textarea-height";
import type {
  ComposerSubmitBlocker,
  ComposerSubmitMode,
  UseChatComposerControllerOptions,
} from "./types";
import { isObject } from "@opengeni/contracts/values";

/**
 * How long a Send pressed while the composer is still preparing waits for it.
 * Long enough for a slow first load and one retry of a timed-out draft read;
 * after that the hold ends and the person is told to try again.
 */
const HELD_SEND_LIMIT_MS = 30_000;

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
        isObject(event.detail) &&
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
