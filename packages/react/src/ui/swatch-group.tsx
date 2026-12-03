import { RadioGroup } from "radix-ui";
import type { ReactNode } from "react";
import { cn } from "../lib/cn";
import { joinIds, useSettingRowField } from "./setting-row";

export interface SwatchOption<Value extends string = string> {
  value: Value;
  /** The accessible name, and the caption under a tile. */
  label: string;
  /** What the swatch shows: a colour fill for a circle, a small preview for a tile. */
  swatch: ReactNode;
  /**
   * Runs when the person clicks the swatch or presses Enter or Space on it,
   * but not when arrow keys pass over it: a custom choice opens its picker.
   */
  onPick?: (() => void) | undefined;
}

export interface SwatchGroupProps<Value extends string = string> {
  options: readonly SwatchOption<Value>[];
  /** `null` selects none (the value is not one of the options). */
  value: Value | null;
  onValueChange: (value: Value) => void;
  /**
   * `circle`: 24px colour dots in a row (accents). `tile`: small previews
   * with their name underneath (palettes).
   */
  shape?: "circle" | "tile" | undefined;
  "aria-label"?: string | undefined;
  className?: string | undefined;
  /** After the options, inside the group: a custom choice such as a colour picker. */
  children?: ReactNode | undefined;
}

/**
 * A choice between colours or looks, shown as the colours themselves. One
 * radio group: arrow keys move and choose, the chosen swatch has a ring.
 */
export function SwatchGroup<Value extends string>({
  options,
  value,
  onValueChange,
  shape = "circle",
  className,
  children,
  "aria-label": ariaLabel,
}: SwatchGroupProps<Value>) {
  const field = useSettingRowField();
  return (
    <RadioGroup.Root
      data-slot="swatch-group"
      value={value ?? ""}
      onValueChange={(next) => {
        const option = options.find((candidate) => candidate.value === next);
        if (option) onValueChange(option.value);
      }}
      loop
      orientation="horizontal"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabel ? undefined : field?.labelId}
      aria-describedby={joinIds(field?.describedBy)}
      className={cn(
        "flex flex-wrap items-center",
        shape === "circle" ? "gap-2" : "gap-3",
        className,
      )}
    >
      {options.map((option) => (
        <RadioGroup.Item
          key={option.value}
          value={option.value}
          aria-label={option.label}
          title={shape === "circle" ? option.label : undefined}
          onClick={
            option.onPick
              ? (event) => {
                  // Arrow keys move focus with a synthetic click (detail 0).
                  if (event.detail > 0) option.onPick?.();
                }
              : undefined
          }
          onKeyDown={
            option.onPick
              ? (event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    option.onPick?.();
                  }
                }
              : undefined
          }
          className={cn(
            "group/swatch relative shrink-0 cursor-pointer outline-none",
            "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand/55",
            shape === "circle" &&
              "size-6 rounded-full pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5",
            shape === "tile" &&
              "flex w-[4.5rem] flex-col items-center gap-1.5 rounded-md text-xs text-fg-muted aria-checked:text-fg",
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              "block overflow-hidden ring-offset-2 ring-offset-surface transition-shadow duration-[120ms]",
              shape === "circle" && "size-6 rounded-full border border-border",
              shape === "tile" && "h-12 w-[4.5rem] rounded-md border border-border",
              "group-hover/swatch:ring-2 group-hover/swatch:ring-border-strong",
              "group-aria-checked/swatch:ring-2 group-aria-checked/swatch:ring-fg",
            )}
          >
            {option.swatch}
          </span>
          {shape === "tile" ? <span className="truncate">{option.label}</span> : null}
        </RadioGroup.Item>
      ))}
      {children}
    </RadioGroup.Root>
  );
}
