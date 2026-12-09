import { forwardRef, type ComponentPropsWithoutRef, type ComponentRef } from "react";

import { Button } from "./button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./tooltip";
import { cn } from "../lib/cn";

/**
 * An action whose icon says what it does (pencil to edit, plus to add,
 * download, trash to remove): no words beside it, its name in a tooltip and
 * its accessible label. Quiet by default: a small ghost icon with no box,
 * muted until hovered; `outline` only where it must stand out. A 44px target
 * on coarse pointers.
 */
export const IconButton = /* @__PURE__ */ forwardRef<
  ComponentRef<typeof Button>,
  Omit<ComponentPropsWithoutRef<typeof Button>, "size" | "variant" | "title"> & {
    /** Its name: the tooltip and the accessible label ("Edit agent"). */
    label: string;
    variant?: "outline" | "ghost" | undefined;
  }
>(function IconButton({ label, variant = "ghost", className, children, ...props }, ref) {
  const button = (
    <Button
      ref={ref}
      type="button"
      variant={variant}
      size="icon-sm"
      aria-label={label}
      className={cn(
        "pointer-coarse:size-11",
        variant === "outline"
          ? "rounded-[10px]"
          : // The glyph, not its invisible box, lines up with the row's right
            // edge, as text and switches do.
            "-mr-2 text-fg-muted hover:text-fg pointer-coarse:-mr-3.5",
        className,
      )}
      {...props}
    >
      {children}
    </Button>
  );
  return (
    // Its own provider so it works outside the app shell (embedding).
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          {/* A disabled button gets no pointer events, so a focusable wrapper
              keeps its name in the tooltip. */}
          {props.disabled ? (
            <span
              tabIndex={0}
              className="inline-flex rounded-[10px] outline-hidden focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-offset-2 focus-visible:ring-offset-bg"
              data-slot="icon-button-disabled"
            >
              {button}
            </span>
          ) : (
            button
          )}
        </TooltipTrigger>
        <TooltipContent side="top">{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
});
