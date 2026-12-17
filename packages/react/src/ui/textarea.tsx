import * as React from "react";

import { cn } from "../lib/cn";

const Textarea = /* @__PURE__ */ React.forwardRef<
  HTMLTextAreaElement,
  React.ComponentPropsWithoutRef<"textarea">
>(function Textarea({ className, ...props }, ref) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full rounded-og-md border border-og-border bg-transparent px-3 py-2 text-base shadow-og-tw-xs transition-[color,box-shadow] outline-hidden placeholder:text-og-fg-muted focus-visible:border-og-accent focus-visible:ring-[3px] focus-visible:ring-og-accent/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-og-danger aria-invalid:ring-og-danger/20 md:text-sm og-dark:bg-og-surface-2/30 og-dark:aria-invalid:ring-og-danger/40",
        className,
      )}
      ref={ref}
      {...props}
    />
  );
});

export { Textarea };
