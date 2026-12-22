import { type RefObject, useEffect, useId, useRef } from "react";
import type { SlashCommand } from "../../commands/types";
import { type ChatComposerMessages, defaultStopConfirmDescription } from "../../composer-messages";
import type { ComposerStopConfirmation } from "../../hooks/use-composer/types";
import { useOpenGeniText } from "../../messages/runtime";
import { STOP_CONFIRM_ARM_MS } from "./restored-resources";

/**
 * Asks before a Stop that would also end agents or background commands. It
 * takes the footer's place, like a dangerous slash command's confirmation;
 * Escape or Cancel keeps everything running.
 */
export function StopConfirmBar({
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

export function ConfirmBar({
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
