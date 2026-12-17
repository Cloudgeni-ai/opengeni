import * as React from "react";

import { cn } from "../lib/cn";

const Skeleton = /* @__PURE__ */ React.forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<"div">
>(function Skeleton({ className, ...props }, ref) {
  return (
    <div
      data-slot="skeleton"
      // Hidden for the first 250ms (CSS only), so a fast load never blinks it.
      className={cn("animate-og-skeleton rounded-og-md bg-og-surface-2", className)}
      ref={ref}
      {...props}
    />
  );
});

export { Skeleton };
