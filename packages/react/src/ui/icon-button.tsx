import { forwardRef, type ComponentPropsWithoutRef, type ComponentRef } from "react";

import { Button } from "./button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./tooltip";
import { cn } from "../lib/cn";

/**
 * An action whose icon says what it does (pencil to edit, plus to add,
 * download, trash to remove): no words beside it, its name in a tooltip and
 * its accessible label. `outline` is a page or section action, `ghost` a
 * row's. 44px on coarse pointers.
 */
export const IconButton = /* @__PURE__ */ forwardRef<
  ComponentRef<typeof Button>,
  Omit<ComponentPropsWithoutRef<typeof Button>, "size" | "variant" | "title"> & {
    /** Its name: the tooltip and the accessible label ("Edit agent"). */
    label: string;
    variant?: "outline" | "ghost" | undefined;
  }
>(function IconButton({ label, variant = "outline", className, children, ...props }, ref) {
  const button = (
    <Button
      ref={ref}
      type="button"
      variant={variant}
      size="icon-sm"
      aria-label={label}
      className={cn(
        "pointer-coarse:size-11",
        variant === "outline" ? "rounded-[10px]" : "text-fg-muted hover:text-fg",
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
