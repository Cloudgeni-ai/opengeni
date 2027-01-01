import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";

import { cn } from "../lib/cn";
import { stableLabels, stableSlotLabels } from "../lib/stable-label";

const buttonVariants = cva(
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-og-md text-sm font-medium whitespace-nowrap transition-all outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40 focus-visible:ring-offset-2 focus-visible:ring-offset-og-bg disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-og-danger aria-invalid:ring-og-danger/20 og-dark:aria-invalid:ring-og-danger/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        // The one filled action per region: the "teal wash" - a quiet tinted
        // fill, ink text and a 1px tinted edge, no shadow.
        default:
          "border border-og-primary-border bg-og-primary text-og-primary-fg hover:bg-og-primary-hover",
        destructive:
          "bg-og-danger-fill text-og-danger-fg hover:bg-og-danger-fill/90 focus-visible:ring-og-danger/40",
        outline: "border border-og-border bg-og-surface-1 text-og-fg hover:bg-og-surface-2",
        secondary: "bg-og-selection text-og-fg-muted hover:bg-og-surface-3 hover:text-og-fg",
        ghost: "hover:bg-og-hover hover:text-og-fg",
        link: "og-link",
      },
      size: {
        default: "h-9 px-4 py-2 has-[>svg]:px-3",
        xs: "h-6 gap-1 rounded-og-md px-2 text-xs has-[>svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-8 gap-1.5 rounded-og-md px-3 has-[>svg]:px-2.5",
        lg: "h-10 rounded-og-md px-6 has-[>svg]:px-4",
        icon: "size-9",
        "icon-xs": "size-6 rounded-og-md [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-8",
        "icon-lg": "size-10",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

const Button = /* @__PURE__ */ React.forwardRef<
  HTMLButtonElement,
  React.ComponentPropsWithoutRef<"button"> &
    VariantProps<typeof buttonVariants> & {
      asChild?: boolean | undefined;
    }
>(function Button(
  { className, variant = "default", size = "default", asChild = false, children, ...props },
  ref,
) {
  const Comp = asChild ? Slot.Root : "button";

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      ref={ref}
      {...props}
    >
      {asChild ? stableSlotLabels(children) : stableLabels(children)}
    </Comp>
  );
});

export { Button, buttonVariants };
