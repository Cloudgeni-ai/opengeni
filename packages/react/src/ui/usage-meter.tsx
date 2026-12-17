import { CircleAlertIcon, RefreshCwIcon } from "lucide-react";
import type { ReactNode } from "react";

import { DisabledReason } from "./disabled-reason";
import {
  type DateInput,
  formatAbsoluteTime,
  formatShortTime,
  inSentence,
  toDate,
  useMinuteNow,
} from "./relative-time";
import { cn } from "../lib/cn";

/* ----------------------------------------------------------------------------
   UsageMeter (design brief 7.20) - remaining quota at a glance and in detail.

   Subscription windows use their short provider labels ("5h", "Week",
   "Fable week"; lib/subscription-accounts); other meters say what they
   measure ("Memory"). Never "Wk". Color is
   quiet until it matters: a status tone only below 10% left. Reset times are
   passed in already formatted ("Mon 28 Sep, 09:00"); the relative "Checked
   just now" line comes from the shared RelativeTime helper.

   Three looks, same data:
   - "bar"   A. 4px bar, "22% left" and the reset time. In a row the bar
             drops away and it reads as text: bar in the sheet, text in the row.
   - "text"  B. "Week 22% left", no bar. The quietest.
   - "ring"  C. A small ring per window. Compact, harder to compare.
   Each has two densities: "full" (account sheet) and "compact" (a row).
   -------------------------------------------------------------------------- */

export type UsageMeterVariant = "bar" | "text" | "ring";
export type UsageMeterDensity = "full" | "compact";
export type UsageLevel = "healthy" | "low" | "exhausted" | "unknown";

/** Below this share left, the meter takes the danger tone. */
export const USAGE_LOW_THRESHOLD = 10;

/**
 * The level for a reading. `percent` is what the meter measures: the share
 * left (default) or the share used (machines).
 */
export function usageLevel(
  percent: number | null | undefined,
  measure: "left" | "used" = "left",
  lowAt: number = USAGE_LOW_THRESHOLD,
): UsageLevel {
  if (percent === null || percent === undefined || Number.isNaN(percent)) return "unknown";
  const left = measure === "left" ? percent : 100 - percent;
  if (left <= 0) return "exhausted";
  if (left < lowAt) return "low";
  return "healthy";
}

/** Clamps to 0-100 and rounds, so "21.6" never shows as "21.6% left". */
export function clampPercent(percent: number): number {
  return Math.round(Math.min(100, Math.max(0, percent)));
}

/** The short value text: "22% left", "Limit reached", "Not reported yet". */
export function usageValueText(
  percent: number | null | undefined,
  measure: "left" | "used" = "left",
  lowAt: number = USAGE_LOW_THRESHOLD,
): string {
  const level = usageLevel(percent, measure, lowAt);
  if (level === "unknown") return "Not reported yet";
  if (level === "exhausted") return "Limit reached";
  if (percent! > 0 && percent! < 1) return `<1% ${measure}`;
  return `${clampPercent(percent as number)}% ${measure}`;
}

/**
 * The reset time as it reads after "Resets": "Mon 28 Sep, 09:00" stays, but
 * "Today, 17:10" becomes "today, 17:10" mid-sentence.
 */
export function resetPhrase(resetsLabel: string): string {
  return /^(Today|Tomorrow|Tonight)\b/.test(resetsLabel)
    ? resetsLabel.charAt(0).toLowerCase() + resetsLabel.slice(1)
    : resetsLabel;
}

/** The sentence a screen reader hears for one meter. */
export function usageAccessibleText({
  label,
  percent,
  measure = "left",
  valueLabel,
  resetsLabel,
  lowAt,
}: {
  label: string;
  percent: number | null | undefined;
  measure?: "left" | "used" | undefined;
  valueLabel?: string | undefined;
  resetsLabel?: string | undefined;
  lowAt?: number | undefined;
}): string {
  const value = valueLabel ?? usageValueText(percent, measure, lowAt);
  const reset = resetsLabel ? `, resets ${resetPhrase(resetsLabel)}` : "";
  return `${label}: ${value}${reset}`;
}

const LEVEL_FILL: Record<UsageLevel, string> = {
  healthy: "bg-og-accent",
  low: "bg-og-danger",
  exhausted: "bg-og-danger",
  unknown: "bg-transparent",
};

const LEVEL_STROKE: Record<UsageLevel, string> = {
  healthy: "text-og-accent",
  low: "text-og-danger",
  exhausted: "text-og-danger",
  unknown: "text-transparent",
};

const LEVEL_VALUE_TEXT: Record<UsageLevel, string> = {
  healthy: "text-og-fg-muted",
  low: "text-og-danger",
  exhausted: "text-og-danger",
  unknown: "text-og-fg-subtle",
};

export interface UsageMeterProps {
  /** "5h", "Week", "Fable week", "Memory": the window's short label. */
  label: string;
  /** 0-100, or null when the provider hasn't reported a reading. */
  percent: number | null;
  /** What `percent` measures. Quotas count what's left; machines count what's used. */
  measure?: "left" | "used" | undefined;
  /** Overrides the value text, for example "5.1 of 16 GB". */
  valueLabel?: string | undefined;
  /** Explicit provider rejection, independent of a missing or approximate percentage. */
  limitReached?: boolean | undefined;
  /** Formatted reset time, "Mon 28 Sep, 09:00". */
  resetsLabel?: string | undefined;
  /** A (bar, default), B (text) or C (ring). */
  variant?: UsageMeterVariant | undefined;
  /** "full" in a sheet, "compact" in a row. */
  density?: UsageMeterDensity | undefined;
  /** Share left below which the meter turns red. Default 10. */
  lowAt?: number | undefined;
  loading?: boolean | undefined;
  className?: string | undefined;
}

/** One quota window. */
export function UsageMeter({
  label,
  percent,
  measure = "left",
  valueLabel,
  limitReached = false,
  resetsLabel,
  variant = "bar",
  density = "full",
  lowAt = USAGE_LOW_THRESHOLD,
  loading = false,
  className,
}: UsageMeterProps) {
  const level = limitReached ? "exhausted" : usageLevel(percent, measure, lowAt);
  const value =
    valueLabel ?? (limitReached ? "Limit reached" : usageValueText(percent, measure, lowAt));
  const hasPercent = percent !== null && Number.isFinite(percent);
  const shown = level === "unknown" ? 0 : clampPercent(percent as number);
  const fill = level === "exhausted" ? 0 : shown;
  const meterProps =
    loading || !hasPercent
      ? { role: "group" as const, "aria-label": `${label} usage` }
      : {
          role: "meter" as const,
          "aria-label": `${label} usage`,
          "aria-valuemin": 0,
          "aria-valuemax": 100,
          "aria-valuenow": Math.min(100, Math.max(0, percent!)),
          "aria-valuetext": usageAccessibleText({
            label,
            percent,
            measure,
            valueLabel: value,
            resetsLabel,
            lowAt,
          }),
        };
  const percentDisplay = hasPercent && percent! > 0 && percent! < 1 ? "<1" : String(shown);
  const parts = { label, value, level, fill, resetsLabel, loading, hasPercent, percentDisplay };
  const Root = density === "compact" ? "span" : "div";

  return (
    <Root
      data-slot="usage-meter"
      data-level={loading ? "loading" : level}
      data-variant={variant}
      aria-busy={loading || undefined}
      {...meterProps}
      className={cn("min-w-0", density === "compact" && "inline-flex max-w-full", className)}
    >
      {variant === "bar" ? (
        density === "full" ? (
          <BarFull {...parts} />
        ) : (
          <TextCompact {...parts} />
        )
      ) : variant === "text" ? (
        density === "full" ? (
          <TextFull {...parts} />
        ) : (
          <TextCompact {...parts} />
        )
      ) : density === "full" ? (
        <RingFull {...parts} />
      ) : (
        <RingCompact {...parts} />
      )}
    </Root>
  );
}

/**
 * The usage readout at the end of an account row: "78% left this week" and a
 * 64px bar, right-aligned so it sits against the row's chevron, and under it
 * when the limits reset: "Resets Thu 09:00 · 5h 14:20". Without a reading
 * it says why in words ("No usage yet"). Where the row folds its facts into
 * the meta line (narrow lists), only the words stay.
 */
export function UsageReadout({
  percent,
  window: windowLabel,
  resets = NO_RESETS,
  loading = false,
  fallback = "No usage yet",
  limitReached = false,
  now: fixedNow,
  className,
}: {
  /** Share left, 0-100, or null when there is no reading. */
  percent: number | null;
  /** How the window reads after "left": "this week", "this period". */
  window: string;
  /**
   * When the account's limits reset, the shown window's first (no label),
   * then any other window by name. Times already past are left out.
   */
  resets?: readonly UsageReset[] | undefined;
  loading?: boolean | undefined;
  /** Words for a missing reading: "No usage yet", "Usage unavailable". */
  fallback?: string | undefined;
  limitReached?: boolean | undefined;
  /** The clock reset times are read against. Defaults to the shared minute clock. */
  now?: number | undefined;
  className?: string | undefined;
}) {
  const level = limitReached ? "exhausted" : usageLevel(percent);
  const minuteNow = useMinuteNow();
  const now = fixedNow ?? minuteNow;
  if (loading) {
    return (
      <span
        data-slot="usage-readout"
        aria-busy="true"
        className={cn("inline-flex items-center justify-end gap-3", className)}
      >
        <ValueSkeleton className="w-24" />
        <span
          aria-hidden="true"
          className="block h-1 w-16 rounded-full bg-og-surface-3 animate-og-skeleton @max-[639px]/list:hidden"
        />
      </span>
    );
  }
  if (level === "unknown") {
    return (
      <span data-slot="usage-readout" className={cn("text-xs text-og-fg-subtle", className)}>
        {fallback}
      </span>
    );
  }
  const shown = percent === null ? 0 : clampPercent(percent);
  const text =
    level === "exhausted" ? "Limit reached" : `${usageValueText(percent)} ${windowLabel}`;
  const upcoming = resets.filter((reset) => toDate(reset.at).getTime() > now);
  const resetLong = upcoming.length
    ? upcoming
        .map((reset, index) => {
          const at = inSentence(formatAbsoluteTime(reset.at, { now }));
          if (!reset.label) return `${index === 0 ? "Resets" : "resets"} ${at}`;
          return `${reset.label} resets ${at}`;
        })
        .join("; ")
    : null;
  const resetShort = upcoming.length
    ? upcoming
        .map((reset, index) => {
          const at = formatShortTime(reset.at, { now });
          if (!reset.label) return `Resets ${at}`;
          return index === 0 ? `${reset.label} resets ${at}` : `${reset.label} ${at}`;
        })
        .join(" · ")
    : null;
  const meterProps =
    percent === null
      ? { role: "group" as const }
      : {
          role: "meter" as const,
          "aria-valuemin": 0,
          "aria-valuemax": 100,
          "aria-valuenow": shown,
          "aria-valuetext": `${text}${resetLong ? `. ${resetLong}` : ""}`,
        };
  return (
    <span
      data-slot="usage-readout"
      aria-label={`Usage ${windowLabel}`}
      {...meterProps}
      title={resetLong ?? undefined}
      className={cn("inline-flex max-w-full min-w-0 flex-col items-end", className)}
    >
      <span className="inline-flex max-w-full min-w-0 items-center justify-end gap-3">
        <span
          className={cn(
            "min-w-0 truncate text-xs whitespace-nowrap tabular-nums",
            LEVEL_VALUE_TEXT[level],
            level !== "healthy" && "font-medium",
          )}
        >
          {text}
        </span>
        <UsageTrack
          level={level}
          fill={level === "exhausted" ? 0 : shown}
          className="w-16 shrink-0 @max-[639px]/list:hidden"
        />
      </span>
      {resetShort ? (
        <span
          data-slot="usage-readout-resets"
          aria-hidden="true"
          className={cn(
            "max-w-full truncate text-og-2xs leading-4 whitespace-nowrap tabular-nums @max-[639px]/list:hidden",
            level === "exhausted" ? "text-og-fg-muted" : "text-og-fg-subtle",
          )}
        >
          {resetShort}
        </span>
      ) : null}
    </span>
  );
}

/** When one quota window resets. Without a label it is the window the readout shows. */
export interface UsageReset {
  label?: string | undefined;
  at: DateInput;
}

const NO_RESETS: readonly UsageReset[] = [];

/**
 * A readout's resets from an account's windows: the shown window first, then
 * the others that report a reset, in their given order. A window resetting
 * in the same minute as an earlier one adds nothing and is left out.
 */
export function usageResets(readings: readonly UsageWindowReading[], shown: string): UsageReset[] {
  const first = readings.find((reading) => reading.label === shown);
  const all: UsageReset[] = [
    ...(first?.resetsAt !== undefined ? [{ at: first.resetsAt }] : []),
    ...readings
      .filter((reading) => reading !== first && reading.resetsAt !== undefined)
      .map((reading) => ({ label: reading.label, at: reading.resetsAt! })),
  ];
  const minutes = new Set<number>();
  return all.filter((reset) => {
    const minute = Math.floor(toDate(reset.at).getTime() / 60_000);
    if (minutes.has(minute)) return false;
    minutes.add(minute);
    return true;
  });
}

interface Parts {
  hasPercent: boolean;
  percentDisplay: string;
  label: string;
  value: string;
  level: UsageLevel;
  fill: number;
  resetsLabel?: string | undefined;
  loading: boolean;
}

function ValueSkeleton({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block h-2.5 w-14 rounded-full bg-og-surface-3 animate-og-skeleton",
        className,
      )}
    />
  );
}

function ResetLine({ level, resetsLabel }: { level: UsageLevel; resetsLabel?: string }) {
  if (!resetsLabel) return null;
  return (
    <span className={cn(level === "exhausted" ? "text-og-fg" : "text-og-fg-subtle")}>
      Resets {resetPhrase(resetsLabel)}
    </span>
  );
}

/** The 4px bar every usage meter draws, filled to the share it shows. */
export function UsageTrack({
  level,
  fill,
  className,
}: {
  level: UsageLevel;
  fill: number;
  className?: string | undefined;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative block h-1 overflow-hidden rounded-full",
        level === "exhausted" ? "bg-og-danger/15" : "bg-og-surface-3",
        className,
      )}
    >
      <span
        className={cn("absolute inset-y-0 left-0 rounded-full", LEVEL_FILL[level])}
        style={{ width: `${fill}%` }}
      />
    </span>
  );
}

/* A: bar -------------------------------------------------------------------- */

function BarFull({ label, value, level, fill, resetsLabel, loading }: Parts) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 items-baseline justify-between gap-3">
        <span className="min-w-0 truncate text-sm font-medium text-og-fg">{label}</span>
        {loading ? (
          <ValueSkeleton />
        ) : (
          <span
            className={cn(
              "shrink-0 text-sm whitespace-nowrap tabular-nums",
              LEVEL_VALUE_TEXT[level],
              level !== "healthy" && level !== "unknown" && "font-medium",
            )}
          >
            {value}
          </span>
        )}
      </div>
      {loading ? (
        <span
          aria-hidden="true"
          className="block h-1 rounded-full bg-og-surface-3 animate-og-skeleton"
        />
      ) : (
        <UsageTrack level={level} fill={fill} />
      )}
      {loading ? (
        <span
          aria-hidden="true"
          className="block h-4.5 w-32 rounded-og-md bg-og-surface-2 animate-og-skeleton"
        />
      ) : resetsLabel ? (
        <p className="text-xs leading-4.5">
          <ResetLine level={level} resetsLabel={resetsLabel} />
        </p>
      ) : null}
    </div>
  );
}

/* B: text ------------------------------------------------------------------- */

function TextFull({ label, value, level, resetsLabel, loading }: Parts) {
  return (
    <div className="flex min-w-0 items-start justify-between gap-4">
      <div className="min-w-0">
        <p className="truncate text-sm font-medium text-og-fg">{label}</p>
        {resetsLabel && !loading ? (
          <p className="mt-0.5 text-xs leading-4.5">
            <ResetLine level={level} resetsLabel={resetsLabel} />
          </p>
        ) : null}
      </div>
      {loading ? (
        <ValueSkeleton className="mt-1.5" />
      ) : (
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 text-sm whitespace-nowrap tabular-nums",
            level === "healthy" ? "text-og-fg" : LEVEL_VALUE_TEXT[level],
            level !== "unknown" && "font-medium",
          )}
        >
          {level === "low" || level === "exhausted" ? (
            <span aria-hidden="true" className="size-1.5 rounded-full bg-og-danger" />
          ) : null}
          {value}
        </span>
      )}
    </div>
  );
}

function TextCompact({ label, value, level, loading }: Parts) {
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1 text-xs leading-4 whitespace-nowrap">
      <span className="text-og-fg-subtle">{label}</span>
      {loading ? (
        <ValueSkeleton className="w-10" />
      ) : (
        <span
          className={cn(
            "tabular-nums",
            LEVEL_VALUE_TEXT[level],
            level !== "healthy" && "font-medium",
          )}
        >
          {value}
        </span>
      )}
    </span>
  );
}

/* C: ring ------------------------------------------------------------------- */

function Ring({
  level,
  fill,
  size,
  loading,
  children,
}: {
  level: UsageLevel;
  fill: number;
  size: number;
  loading: boolean;
  children?: ReactNode | undefined;
}) {
  const stroke = size >= 32 ? 3 : 2.5;
  const radius = (size - stroke) / 2;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-grid shrink-0 place-items-center",
        loading && "motion-safe:animate-og-tw-pulse",
      )}
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={stroke}
          className={level === "exhausted" ? "stroke-og-danger/20" : "stroke-og-surface-3"}
        />
        {!loading && fill > 0 ? (
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            strokeWidth={stroke}
            strokeLinecap="round"
            pathLength={100}
            strokeDasharray={`${fill} 100`}
            className={cn("stroke-current", LEVEL_STROKE[level])}
          />
        ) : null}
      </svg>
      {children ? (
        <span className="absolute inset-0 grid place-items-center">{children}</span>
      ) : null}
    </span>
  );
}

function RingFull({
  label,
  value,
  level,
  fill,
  resetsLabel,
  loading,
  hasPercent,
  percentDisplay,
}: Parts) {
  const center =
    !hasPercent || loading ? null : (
      <span
        className={cn(
          "text-og-2xs font-semibold tabular-nums",
          level === "healthy" ? "text-og-fg" : "text-og-danger",
        )}
      >
        {percentDisplay}%
      </span>
    );
  return (
    <div className="flex min-w-0 items-center gap-3">
      <Ring level={level} fill={fill} size={44} loading={loading}>
        {center}
      </Ring>
      <div className="min-w-0 text-xs leading-4.5">
        <p className="truncate text-sm leading-5 font-medium text-og-fg">{label}</p>
        {loading ? (
          <ValueSkeleton className="mt-1" />
        ) : (
          <>
            <p className={cn(LEVEL_VALUE_TEXT[level], level !== "healthy" && "font-medium")}>
              {value}
            </p>
            {resetsLabel ? (
              <p>
                <ResetLine level={level} resetsLabel={resetsLabel} />
              </p>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

function RingCompact({ label, value, level, fill, loading }: Parts) {
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 text-xs leading-4 whitespace-nowrap">
      <Ring level={level} fill={fill} size={14} loading={loading} />
      <span className="text-og-fg-subtle">{label}</span>
      {loading ? (
        <ValueSkeleton className="w-10" />
      ) : (
        <span
          className={cn(
            "tabular-nums",
            LEVEL_VALUE_TEXT[level],
            level !== "healthy" && "font-medium",
          )}
        >
          {value}
        </span>
      )}
    </span>
  );
}

/* Group --------------------------------------------------------------------- */

export interface UsageWindowReading {
  label: string;
  percent: number | null;
  resetsLabel?: string | undefined;
  /** The reset time `resetsLabel` formats, for places that format it themselves. */
  resetsAt?: number | undefined;
  limitReached?: boolean | undefined;
  valueLabel?: string | undefined;
}

export interface UsageMeterGroupProps {
  windows: UsageWindowReading[];
  variant?: UsageMeterVariant | undefined;
  density?: UsageMeterDensity | undefined;
  /** "Checked just now". Pass a RelativeTime for the exact time on hover. */
  checked?: ReactNode | undefined;
  /** Shows a refresh button next to `checked`. */
  onRefresh?: (() => void) | undefined;
  refreshing?: boolean | undefined;
  /** Disables the refresh button and explains why, for example a reconnect. */
  refreshDisabledReason?: ReactNode | undefined;
  /** Replaces the footer line when the last check failed. */
  error?: ReactNode | undefined;
  loading?: boolean | undefined;
  className?: string | undefined;
}

/**
 * Every window of one account: stacked in a sheet, inline in a row. The
 * footer carries when it was checked and a refresh button.
 */
export function UsageMeterGroup({
  windows,
  variant = "bar",
  density = "full",
  checked,
  onRefresh,
  refreshing = false,
  refreshDisabledReason,
  error,
  loading = false,
  className,
}: UsageMeterGroupProps) {
  if (density === "compact") {
    return (
      <span
        data-slot="usage-meter-group"
        className={cn(
          "inline-flex max-w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-1",
          className,
        )}
      >
        {windows.map((reading) => (
          <UsageMeter
            key={reading.label}
            label={reading.label}
            percent={reading.percent}
            limitReached={reading.limitReached}
            valueLabel={reading.valueLabel}
            resetsLabel={reading.resetsLabel}
            variant={variant}
            density="compact"
            loading={loading}
          />
        ))}
      </span>
    );
  }

  return (
    <div
      data-slot="usage-meter-group"
      className={cn("@container flex min-w-0 flex-col gap-4", className)}
    >
      <div
        className={cn(
          "grid min-w-0",
          variant === "ring" ? "gap-4 @sm:grid-cols-2" : variant === "text" ? "gap-3" : "gap-4",
        )}
      >
        {windows.map((reading) => (
          <UsageMeter
            key={reading.label}
            label={reading.label}
            percent={reading.percent}
            limitReached={reading.limitReached}
            valueLabel={reading.valueLabel}
            resetsLabel={reading.resetsLabel}
            variant={variant}
            density="full"
            loading={loading}
          />
        ))}
      </div>
      {error || checked || onRefresh ? (
        <div className="flex min-h-8 min-w-0 items-center justify-between gap-3">
          <p
            aria-live="polite"
            className={cn(
              "flex min-w-0 items-start gap-1.5 text-xs leading-4.5",
              error && !refreshing ? "text-og-fg-muted" : "text-og-fg-subtle",
            )}
          >
            {error && !refreshing ? (
              <CircleAlertIcon
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0 text-og-danger"
              />
            ) : null}
            <span className="min-w-0">{refreshing ? "Checking usage…" : (error ?? checked)}</span>
          </p>
          {onRefresh ? (
            <DisabledReason
              reason={refreshDisabledReason}
              disabled={Boolean(refreshDisabledReason)}
            >
              {/* aria-disabled, not disabled, while checking: a disabled button drops keyboard focus. */}
              <button
                type="button"
                onClick={refreshing ? undefined : onRefresh}
                aria-disabled={refreshing || undefined}
                aria-label="Check usage now"
                className="-mr-2 inline-grid size-8 shrink-0 place-items-center rounded-og-md text-og-fg-subtle transition-colors duration-[120ms] hover:bg-og-surface-2 hover:text-og-fg aria-disabled:cursor-default aria-disabled:hover:bg-transparent aria-disabled:hover:text-og-fg-subtle pointer-coarse:-mr-3.5 pointer-coarse:size-11"
              >
                <RefreshCwIcon
                  aria-hidden="true"
                  className={cn("size-4", refreshing && "motion-safe:animate-og-tw-spin")}
                />
              </button>
            </DisabledReason>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
