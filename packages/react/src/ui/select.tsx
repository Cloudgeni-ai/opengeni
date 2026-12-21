import { ChevronDownIcon } from "lucide-react";
import * as React from "react";

import { cn } from "../lib/cn";

const Select = /* @__PURE__ */ React.forwardRef<
  HTMLSelectElement,
  React.ComponentPropsWithoutRef<"select"> & { displayValue?: string | undefined }
>(({ className, children, displayValue, ...props }, ref) => (
  <span className="relative inline-block max-w-full">
    <select
      ref={ref}
      className={cn(
        "peer h-9 w-full appearance-none rounded-og-md border border-og-border bg-og-bg px-2.5 pr-8 text-sm text-og-fg transition-colors hover:border-og-border-strong focus-visible:border-og-accent focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50",
        className,
        displayValue !== undefined &&
          "text-transparent [&_option]:text-og-fg [&_optgroup]:text-og-fg",
      )}
      {...props}
    >
      {children}
    </select>
    {displayValue !== undefined ? (
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-y-0 left-2.5 right-8 flex min-w-0 items-center text-sm text-og-fg peer-disabled:opacity-50",
          props.disabled && "opacity-50",
        )}
      >
        <span className="truncate">{displayValue}</span>
      </span>
    ) : null}
    <ChevronDownIcon
      aria-hidden="true"
      className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-og-fg-subtle"
    />
  </span>
));
Select.displayName = "Select";

export { Select };
