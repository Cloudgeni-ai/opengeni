import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { ChevronsUpDownIcon } from "lucide-react";
import { Avatar, AvatarFallback } from "./avatar";
import { cn } from "../lib/cn";

export const SETTINGS_SWITCHER_CLASS =
  "w-full border-og-accent/25 bg-og-accent-deep/10 py-2 hover:border-og-accent/40 hover:bg-og-accent-deep/15";

export const ScopeSwitcherTrigger = forwardRef<
  HTMLButtonElement,
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> & {
    label: string;
    /** A second, quieter line under the label: the organization a workspace belongs to. */
    meta?: string | undefined;
    icon: ReactNode;
    badge?: ReactNode | undefined;
    compact?: boolean | undefined;
  }
>(function ScopeSwitcherTrigger(
  { label, meta, icon, badge, compact = false, className, ...props },
  ref,
) {
  return (
    <button
      {...props}
      ref={ref}
      type="button"
      className={cn(
        "group flex min-w-0 max-w-full items-center gap-2 overflow-hidden rounded-og-md border border-og-border bg-og-surface-2/50 px-2 py-1.5 text-left transition-colors hover:border-og-border-strong hover:bg-og-surface-2 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent",
        compact && (meta ? "min-h-8 gap-1.5 py-1" : "h-8 gap-1.5 py-0 pointer-coarse:h-11"),
        className,
      )}
    >
      {compact ? null : (
        <Avatar size="sm" className="rounded-og-md">
          <AvatarFallback className="rounded-og-md bg-og-accent-deep/25 text-og-2xs font-semibold text-og-fg-label">
            {icon}
          </AvatarFallback>
        </Avatar>
      )}
      {meta ? (
        <span className="grid min-w-0 flex-1">
          <span className="truncate text-sm leading-5 font-medium" title={label}>
            {label}
          </span>
          <span className="truncate text-xs leading-4 text-og-fg-muted" title={meta}>
            {meta}
          </span>
        </span>
      ) : (
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={label}>
          {label}
        </span>
      )}
      {badge}
      <ChevronsUpDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-og-fg-subtle" />
    </button>
  );
});
