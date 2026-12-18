import * as React from "react";

import { cn } from "../lib/cn";

const Input = /* @__PURE__ */ React.forwardRef<
  HTMLInputElement,
  React.ComponentPropsWithoutRef<"input"> & {
    /** Resource labels are not a person's identity or a saved credential. */
    suppressAutofill?: boolean | undefined;
  }
>(function Input({ className, type, suppressAutofill = false, ...props }, ref) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "h-9 w-full min-w-0 rounded-og-md border border-og-border bg-transparent px-3 py-1 text-base shadow-og-tw-xs transition-[color,box-shadow] outline-hidden file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-og-fg placeholder:text-og-fg-muted disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 md:text-sm og-dark:bg-og-surface-2/30",
        "focus-visible:border-og-accent focus-visible:ring-[3px] focus-visible:ring-og-accent/50",
        "aria-invalid:border-og-danger aria-invalid:ring-og-danger/20 og-dark:aria-invalid:ring-og-danger/40",
        className,
      )}
      ref={ref}
      {...props}
      {...(suppressAutofill
        ? { autoComplete: "off", "data-1p-ignore": true, "data-lpignore": "true" }
        : {})}
    />
  );
});

export { Input };
