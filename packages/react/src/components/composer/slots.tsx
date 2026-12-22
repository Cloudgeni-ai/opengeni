import { type ComponentPropsWithoutRef, forwardRef } from "react";
import { cn } from "../../lib/cn";
import {
  ComposerFooterSignalProvider,
  useComposerFooterSignalState,
} from "../../lib/composer-footer-signals";
import { useComposerController } from "./context";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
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
