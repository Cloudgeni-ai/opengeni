import { CheckIcon, CopyIcon } from "lucide-react";
import { memo, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { cn } from "../lib/cn";
import { copyTextToClipboard } from "../lib/clipboard";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";
import { useOpenGeniText } from "../messages/runtime";

const COPIED_MS = 1600;

export type CopyButtonProps = {
  /** Plain text to copy, or a lazy getter (tables / late DOM). */
  text: string | (() => string);
  /** Accessible name + tooltip while idle. */
  label?: string | undefined;
  className?: string | undefined;
  /**
   * `always` — visible control.
   * `group-hover` — parent must use `group/copy`; fades in on hover/focus-visible.
   */
  reveal?: "always" | "group-hover" | undefined;
};

/**
 * Ghost icon copy control — no chrome box, no "Copy code" label.
 * Copy → check flash. Hover-reveal via `group/copy` on a parent.
 * Keep unchanged controls out of parent message rerenders: mounting history
 * already has to commit each new tooltip, without redoing the retained suffix.
 */
export const CopyButton = memo(function CopyButton({
  text,
  label: labelProp,
  className,
  reveal = "group-hover",
}: CopyButtonProps) {
  const t = useOpenGeniText();
  const label = labelProp === undefined ? t("copyButton.copy") : labelProp;
  const [copied, setCopied] = useState(false);
  const [tipOpen, setTipOpen] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const onClick = async (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    // Capture before any await: React nulls `currentTarget` after the
    // synchronous handler turn. Blurring via the stale target throws and used
    // to skip the copied-reset timer, leaving the tip stuck on "Copied".
    const button = event.currentTarget;
    const pointerActivated = event.detail > 0;
    const value = typeof text === "function" ? text() : text;
    const ok = await copyTextToClipboard(value);
    if (!ok) {
      return;
    }
    setCopied(true);
    setTipOpen(true);
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
    }
    // Always arm the reset before blur — a throw here must not leave the
    // forced "Copied" tip open forever.
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setCopied(false);
      setTipOpen(false);
    }, COPIED_MS);
    // Pointer activation focuses the button and leaves `group-focus-within`
    // stuck after the cursor leaves — chrome never "unhovers". Keyboard
    // activation (`detail === 0`) keeps focus for a11y.
    if (pointerActivated) {
      button.blur();
    }
  };

  const tip = copied ? t("copyButton.copied") : label;

  return (
    <Tooltip
      open={copied ? true : tipOpen}
      onOpenChange={(next) => {
        if (!copied) {
          setTipOpen(next);
        }
      }}
    >
      <TooltipTrigger asChild>
        <button
          type="button"
          data-og-copy=""
          data-state={copied ? "copied" : "idle"}
          aria-label={tip}
          onClick={onClick}
          className={cn(
            "inline-flex size-7 shrink-0 items-center justify-center rounded-og-sm pointer-coarse:size-11",
            "text-og-fg-subtle transition-[opacity,color,background-color] duration-150",
            "hover:bg-og-surface-2/80 hover:text-og-fg",
            "focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40",
            reveal === "group-hover" &&
              "opacity-0 group-hover/copy:opacity-100 group-focus-within/copy:opacity-100 pointer-coarse:opacity-70",
            copied && "opacity-100 text-og-accent",
            className,
          )}
        >
          {copied ? (
            <CheckIcon className="size-3.5" aria-hidden />
          ) : (
            <CopyIcon className="size-3.5" aria-hidden />
          )}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">{tip}</TooltipContent>
    </Tooltip>
  );
});

/** Hover-reveal chrome around a message / turn so {@link CopyButton} can fade in. */
export function CopyHoverFrame({
  children,
  className,
  copyText,
  label,
  align = "end",
  trailing,
  touchActions = "always",
}: {
  children: ReactNode;
  className?: string | undefined;
  copyText: string;
  label: string;
  align?: "start" | "end" | undefined;
  /** Optional footer meta (e.g. sent/finished clock) — immediately after the copy control. */
  trailing?: ReactNode | undefined;
  /**
   * Touch has no hover, so the footer would sit under every message.
   * `tap` folds it away on coarse pointers until the person taps the message;
   * `always` keeps it shown (the latest reply).
   */
  touchActions?: "always" | "tap" | undefined;
}) {
  const [revealed, setRevealed] = useState(false);
  if (copyText.trim().length === 0) {
    return <div className={className}>{children}</div>;
  }
  const onTap =
    touchActions === "tap"
      ? (event: MouseEvent<HTMLDivElement>) => {
          if (
            typeof window === "undefined" ||
            !window.matchMedia("(pointer: coarse)").matches ||
            // React passes taps in a popup (a dialog opened from this row)
            // up to here, though the popup sits elsewhere on the page.
            !(event.target instanceof Node) ||
            !event.currentTarget.contains(event.target) ||
            (event.target as Element).closest(
              "a,button,input,textarea,select,summary,[role=button],[data-og-message-footer]",
            ) ||
            (window.getSelection()?.toString().length ?? 0) > 0
          ) {
            return;
          }
          setRevealed((open) => !open);
        }
      : undefined;
  return (
    <div
      className={cn(
        "group/copy",
        // An end-aligned message keeps its right edge on the row's edge even
        // when the footer under it (copy, actions, time) is wider than it.
        align === "end" && "flex flex-col items-end",
        className,
      )}
      onClick={onTap}
    >
      {children}
      {/* Sit under the body — top-right overlay collided with the first line. */}
      <div
        data-og-annotation-chrome=""
        data-og-message-footer=""
        className={cn(
          "flex h-6 items-center gap-1.5 pointer-coarse:h-11",
          align === "end" ? "justify-end" : "justify-start",
          // Folded out of sight only: a keyboard or screen reader still
          // reaches its actions, and the row shows while one has focus.
          touchActions === "tap" &&
            !revealed &&
            "pointer-coarse:sr-only pointer-coarse:focus-within:not-sr-only",
        )}
      >
        <CopyButton
          text={copyText}
          label={label}
          reveal="group-hover"
          className="size-6 pointer-coarse:size-11"
        />
        {trailing}
      </div>
    </div>
  );
}
