import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";

import { cn } from "../lib/cn";

const badgeVariants = cva(
  "inline-flex w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-full border border-transparent px-2 py-0.5 text-xs font-medium whitespace-nowrap transition-[color,box-shadow] focus-visible:border-og-accent focus-visible:ring-[3px] focus-visible:ring-og-accent/50 aria-invalid:border-og-danger aria-invalid:ring-og-danger/20 og-dark:aria-invalid:ring-og-danger/40 [&>svg]:pointer-events-none [&>svg]:size-3",
  {
    variants: {
      variant: {
        default:
          "border-og-primary-border bg-og-primary text-og-primary-fg [&:is(a)]:hover:bg-og-primary-hover",
        secondary: "bg-og-selection text-og-fg-muted [&:is(a)]:hover:bg-og-selection/90",
        destructive:
          "bg-og-danger-fill text-og-danger-fg focus-visible:ring-og-danger/40 [&:is(a)]:hover:bg-og-danger-fill/90",
        outline:
          "border-og-border text-og-fg [&:is(a)]:hover:bg-og-surface-2 [&:is(a)]:hover:text-og-fg",
        ghost: "[&:is(a)]:hover:bg-og-surface-2 [&:is(a)]:hover:text-og-fg",
        link: "text-og-accent underline-offset-4 [&:is(a)]:hover:underline",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

const Badge = /* @__PURE__ */ React.forwardRef<
  HTMLSpanElement,
  React.ComponentPropsWithoutRef<"span"> &
    VariantProps<typeof badgeVariants> & { asChild?: boolean }
>(function Badge({ className, variant = "default", asChild = false, ...props }, ref) {
  const Comp = asChild ? Slot.Root : "span";

  return (
    <Comp
      data-slot="badge"
      data-variant={variant}
      className={cn(badgeVariants({ variant }), className)}
      ref={ref}
      {...props}
    />
  );
});

export { Badge, badgeVariants };
