import { CheckIcon } from "lucide-react";
import { cn } from "../lib/cn";

/** A choice row of the ask card: a bordered label around a visually hidden input. */
export function choiceRowClass(checked: boolean, clickable: boolean): string {
  return cn(
    "flex min-w-0 items-start gap-3 rounded-og-md border px-3.5 py-2.5 text-og-fg transition-[border-color,background-color,box-shadow] duration-150",
    "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-og-accent/40",
    clickable && "cursor-pointer",
    checked
      ? "border-og-fg/70 bg-og-fg/[0.035] shadow-[inset_0_0_0_1px_var(--color-og-fg)]"
      : "border-og-border hover:border-og-border-strong hover:bg-og-hover",
  );
}

/** The drawn radio dot or checkbox tick of a choice row. */
export function ChoiceIndicator({ multiple, checked }: { multiple: boolean; checked: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "mt-px grid size-[18px] shrink-0 place-items-center border transition-colors duration-150",
        multiple ? "rounded-[5px]" : "rounded-full",
        checked ? "border-og-fg bg-og-fg text-og-bg" : "border-og-border-strong bg-og-surface-1",
      )}
    >
      {checked ? (
        multiple ? (
          <CheckIcon className="size-3" strokeWidth={3} />
        ) : (
          <span className="size-1.5 rounded-full bg-og-bg" />
        )
      ) : null}
    </span>
  );
}
