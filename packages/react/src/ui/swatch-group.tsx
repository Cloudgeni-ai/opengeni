import { RadioGroup } from "radix-ui";
import type { ReactNode } from "react";
import { cn } from "../lib/cn";
import { joinIds, useSettingRowField } from "./setting-row";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./tooltip";

export interface SwatchOption<Value extends string = string> {
  value: Value;
  /** The accessible name, shown in a tooltip on hover and focus. */
  label: string;
  /** A small picture of the choice, filling an 80×56 thumbnail. */
  swatch: ReactNode;
}

export interface SwatchGroupProps<Value extends string = string> {
  options: readonly SwatchOption<Value>[];
  /** `null` selects none (the value is not one of the options). */
  value: Value | null;
  onValueChange: (value: Value) => void;
  "aria-label"?: string | undefined;
  className?: string | undefined;
}

const THUMBNAIL = { width: 80, height: 56 } as const;

/**
 * A choice between looks, shown as small pictures of them (light, dark,
 * system). One radio group: arrow keys move and choose, the chosen picture
 * has a ring, and its name shows in a tooltip.
 */
export function SwatchGroup<Value extends string>({
  options,
  value,
  onValueChange,
  className,
  "aria-label": ariaLabel,
}: SwatchGroupProps<Value>) {
  const field = useSettingRowField();
  return (
    <TooltipProvider delayDuration={200}>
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
        className={cn("flex flex-wrap items-center gap-3", className)}
      >
        {options.map((option) => (
          <Tooltip key={option.value}>
            <TooltipTrigger asChild>
              <RadioGroup.Item
                value={option.value}
                aria-label={option.label}
                className={cn(
                  "relative shrink-0 cursor-pointer rounded-og-xl border-2 border-transparent p-0.5 outline-hidden",
                  "hover:border-og-border aria-checked:border-og-primary-border",
                  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-og-accent/55",
                )}
              >
                <span
                  aria-hidden="true"
                  className="block overflow-hidden rounded-og-lg border border-og-border"
                  style={THUMBNAIL}
                >
                  {option.swatch}
                </span>
              </RadioGroup.Item>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={6}>
              {option.label}
            </TooltipContent>
          </Tooltip>
        ))}
      </RadioGroup.Root>
    </TooltipProvider>
  );
}
