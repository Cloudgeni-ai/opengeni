/**
 * Organization usage > "Where credits went": the 14 UTC days of credit spend a
 * notice points at, the hour it noticed, what a usual day was, and the view's
 * URL state.
 */
import type { BillingCreditDailySpend } from "@opengeni/sdk";

import { usageFilters, parseUsageSearch } from "./usage-search";
import type { UsageFilters, UsageGroupBy } from "./usage-contract";
import { formatMoney } from "./usage-format";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
export const CREDITS_DAYS = 14;
/** Older focus moments are not worth a window of their own. */
const FOCUS_MAX_AGE_DAYS = 365;
/** A viewer's clock may run a little behind the server that stamped the notice. */
const CLOCK_SKEW_MS = 5 * 60_000;

export type CreditsGroup = Extract<UsageGroupBy, "rootSession" | "person" | "model" | "agent">;
export const CREDITS_GROUPS: ReadonlyArray<{ value: CreditsGroup; label: string }> = [
  { value: "rootSession", label: "Chats" },
  { value: "person", label: "People" },
  { value: "model", label: "Models" },
  { value: "agent", label: "Agents" },
];

export type CreditsSearch = {
  /** The UTC instant a spending notice was sent; its hour is the spike. */
  at?: string;
  group: CreditsGroup;
  /** Drill-down filters (person, model, agent, chat). Never the payer: this view is credits. */
  filters: UsageFilters;
};

const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z$/;

export function parseCreditsSearch(raw: Record<string, unknown>): CreditsSearch {
  const at =
    typeof raw.at === "string" && AT.test(raw.at) && Number.isFinite(Date.parse(raw.at))
      ? raw.at
      : undefined;
  const group = CREDITS_GROUPS.find((option) => option.value === raw.group)?.value ?? "rootSession";
  const { payer: _payer, ...filters } = usageFilters(parseUsageSearch(raw));
  return { ...(at ? { at } : {}), group, filters };
}

const FILTER_KEYS: Partial<Record<keyof UsageFilters, string>> = {
  workspaceId: "ws",
  provider: "prov",
  model: "model",
  projectId: "proj",
  person: "who",
  rootSessionId: "root",
  scheduleId: "sched",
  agentId: "agent",
  source: "src",
};

/** The URL search for the view; every other usage key is cleared. */
export function creditsSearchParams(search: CreditsSearch): Record<string, string | undefined> {
  const params: Record<string, string | undefined> = {
    view: "credits",
    at: search.at,
    group: search.group === "rootSession" ? undefined : search.group,
  };
  for (const [field, key] of Object.entries(FILTER_KEYS) as Array<[keyof UsageFilters, string]>) {
    const values = search.filters[field];
    params[key] = values && values.length > 0 ? values.join(",") : undefined;
  }
  return params;
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const minute = (ms: number) => `${new Date(ms).toISOString().slice(0, 16)}Z`;

export type CreditsWindow = {
  /** UTC days, oldest first; `from` and `to` are the first and last. */
  days: string[];
  from: string;
  to: string;
  /**
   * The hour a spending notice measured: the hour up to and including the
   * moment it was sent (`start` inclusive, `end` exclusive, exact instants),
   * and the whole minutes that cover it for the usage dashboard's link.
   * Null without one.
   */
  hour: {
    start: string;
    end: string;
    at: string;
    minutes: { start: string; end: string };
  } | null;
  /** The day the spike hour mostly falls on, inside `days`. */
  focus: string | null;
};

/** Fourteen UTC days that end today, or a week after the spike's day when that is earlier. */
export function creditsWindow(at: string | undefined, now: Date): CreditsWindow {
  const today = Date.parse(`${utcDay(now.getTime())}T00:00:00Z`);
  const atMs = at ? Date.parse(at) : Number.NaN;
  const valid =
    Number.isFinite(atMs) &&
    atMs <= now.getTime() + CLOCK_SKEW_MS &&
    now.getTime() - atMs <= FOCUS_MAX_AGE_DAYS * DAY_MS;
  // The spike is the hour before the notice; its middle names the day, so a
  // notice at 00:20 points at the day before, where most of that hour was.
  const focusMs = valid ? Date.parse(`${utcDay(atMs - HOUR_MS / 2)}T00:00:00Z`) : null;
  const end = focusMs === null ? today : Math.min(today, focusMs + 6 * DAY_MS);
  const days = Array.from({ length: CREDITS_DAYS }, (_, index) =>
    utcDay(end - (CREDITS_DAYS - 1 - index) * DAY_MS),
  );
  // The detector's own hour, its end inclusive; the dashboard link reads whole minutes.
  const startMs = atMs - HOUR_MS;
  const endMs = atMs + 1;
  return {
    days,
    from: days[0]!,
    to: days[days.length - 1]!,
    hour: valid
      ? {
          start: new Date(startMs).toISOString(),
          end: new Date(endMs).toISOString(),
          at: new Date(atMs).toISOString(),
          minutes: {
            start: minute(Math.floor(startMs / 60_000) * 60_000),
            end: minute(Math.ceil(endMs / 60_000) * 60_000),
          },
        }
      : null,
    focus: focusMs === null ? null : utcDay(focusMs),
  };
}

/** Credits charged per day of the window; days without spend are zero. */
export function dailyCredits(
  spend: Pick<BillingCreditDailySpend, "days">,
  days: readonly string[],
) {
  const byDay = new Map(spend.days.map((day) => [day.day, day.spendMicros]));
  return days.map((day) => byDay.get(day) ?? 0);
}

/**
 * A usual day: the median of the whole days before the focus day (or before
 * today), from the first day with any spend. Unfinished, later and
 * not-yet-active days don't count, so a spike can't drag its own baseline.
 */
export function usualDay(values: readonly number[], window: CreditsWindow, now: Date): number {
  const stop = window.days.indexOf(window.focus ?? utcDay(now.getTime()));
  const before = values.slice(0, stop === -1 ? values.length : stop);
  const first = before.findIndex((value) => value > 0);
  if (first === -1) return 0;
  const sorted = before.slice(first).sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export type CreditsSummary = {
  total: number;
  usual: number;
  sentence: string;
};

/** "in the hour to 1:07 PM", with its day when that isn't today. */
export function creditsHourWords(hour: NonNullable<CreditsWindow["hour"]>, now: Date): string {
  // The viewer's own clock, like the notice's relative time.
  const at = new Date(hour.at);
  const date = (value: Date) =>
    value.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const time = at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return date(at) === date(now)
    ? `in the hour to ${time}`
    : `in the hour to ${time} on ${date(at)}`;
}

/**
 * One plain sentence in the notice's own terms: a spike's hour against a
 * usual day, or the period's total.
 */
export function creditsSummary(
  spend: Pick<BillingCreditDailySpend, "days" | "hour">,
  window: CreditsWindow,
  now: Date,
): CreditsSummary {
  const values = dailyCredits(spend, window.days);
  const total = values.reduce((sum, value) => sum + value, 0);
  const usual = usualDay(values, window, now);
  if (window.hour && spend.hour) {
    const spent = spend.hour.spendMicros;
    const when = creditsHourWords(window.hour, now);
    if (spent === 0) return { total, usual, sentence: `No credits were used ${when}.` };
    // An hour beyond a whole usual day says so; a smaller one stands alone.
    const comparison =
      usual > 0 && spent >= usual ? `, more than a usual day (${formatMoney(usual)})` : "";
    return { total, usual, sentence: `${formatMoney(spent)} ${when}${comparison}.` };
  }
  return {
    total,
    usual,
    sentence:
      total > 0
        ? `${formatMoney(total)} in the last ${CREDITS_DAYS} days, about ${formatMoney(usual || total / CREDITS_DAYS)} on a usual day.`
        : `No credits were used in the last ${CREDITS_DAYS} days.`,
  };
}
