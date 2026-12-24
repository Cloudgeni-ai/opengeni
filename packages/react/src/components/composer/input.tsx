import { type ComponentPropsWithoutRef, type Ref, forwardRef, useEffect, useRef } from "react";
import { cn } from "../../lib/cn";
import { ConfirmBar, StopConfirmBar } from "./confirmations";
import { useComposerController } from "./context";
import type { OwnedInputProps } from "./restored-resources";
import { applyComposerTextareaHeight } from "./textarea-height";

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

export function mergeRefs<T>(...refs: Array<Ref<T> | undefined>): (node: T | null) => void {
  return (node) => {
    for (const ref of refs) {
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    }
  };
}
