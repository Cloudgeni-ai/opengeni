/**
 * Organization usage > "Where credits went": the 14 UTC days of credit spend a
 * notice points at, what a usual day was, and the view's URL state.
 */
import { usageFilters, parseUsageSearch } from "./usage-search";
import type { UsageFilters, UsageGroupBy, UsageResponse } from "./usage-contract";
import { formatBucket, formatMoney } from "./usage-format";

const DAY_MS = 86_400_000;
export const SPEND_DAYS = 14;
/** Older focus moments are not worth a window of their own. */
const FOCUS_MAX_AGE_DAYS = 365;

export type SpendGroup = Extract<UsageGroupBy, "rootSession" | "person" | "model" | "agent">;
export const SPEND_GROUPS: ReadonlyArray<{ value: SpendGroup; label: string }> = [
  { value: "rootSession", label: "Chats" },
  { value: "person", label: "People" },
  { value: "model", label: "Models" },
  { value: "agent", label: "Agents" },
];

export type SpendSearch = {
  /** The UTC minute a notice points at. */
  at?: string;
  group: SpendGroup;
  /** Drill-down filters (person, model, agent, chat). Never the payer: this view is credits. */
  filters: UsageFilters;
};

const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/;

export function parseSpendSearch(raw: Record<string, unknown>): SpendSearch {
  const at =
    typeof raw.at === "string" && AT.test(raw.at) && Number.isFinite(Date.parse(raw.at))
      ? raw.at
      : undefined;
  const group = SPEND_GROUPS.find((option) => option.value === raw.group)?.value ?? "rootSession";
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
export function spendSearchParams(search: SpendSearch): Record<string, string | undefined> {
  const params: Record<string, string | undefined> = {
    view: "spend",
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

export type SpendWindow = {
  /** UTC days, oldest first; `from` and `to` are the first and last. */
  days: string[];
  from: string;
  to: string;
  /** The day the notice points at, inside `days`; null without a notice. */
  focus: string | null;
};

/** Fourteen UTC days that end today, or a week after the focus day when that is earlier. */
export function spendWindow(at: string | undefined, now: Date): SpendWindow {
  const today = Date.parse(`${utcDay(now.getTime())}T00:00:00Z`);
  const atMs = at ? Date.parse(at) : Number.NaN;
  const focusMs =
    Number.isFinite(atMs) &&
    atMs <= now.getTime() &&
    now.getTime() - atMs <= FOCUS_MAX_AGE_DAYS * DAY_MS
      ? Date.parse(`${utcDay(atMs)}T00:00:00Z`)
      : null;
  const end = focusMs === null ? today : Math.min(today, focusMs + 6 * DAY_MS);
  const days = Array.from({ length: SPEND_DAYS }, (_, index) =>
    utcDay(end - (SPEND_DAYS - 1 - index) * DAY_MS),
  );
  return {
    days,
    from: days[0]!,
    to: days[days.length - 1]!,
    focus: focusMs === null ? null : utcDay(focusMs),
  };
}

/** Credits charged per day of the window; days without usage are zero. */
export function dailyCredits(usage: Pick<UsageResponse, "series">, days: readonly string[]) {
  const byDay = new Map<string, number>();
  for (const point of usage.series) {
    const day = point.start.slice(0, 10);
    byDay.set(day, (byDay.get(day) ?? 0) + point.measures.chargedMicros);
  }
  return days.map((day) => byDay.get(day) ?? 0);
}

export type SpendSummary = {
  total: number;
  /** The focus day's credits; null without a focus. */
  focus: number | null;
  /** The average of the other days. */
  usual: number;
  sentence: string;
};

function dayWords(day: string, today: string): string {
  return day === today ? "today" : `on ${formatBucket(`${day}T00:00:00Z`, "day")}`;
}

/** One plain sentence: what the focus day cost against a usual day, or the period's total. */
export function spendSummary(
  values: readonly number[],
  window: SpendWindow,
  now: Date,
): SpendSummary {
  const total = values.reduce((sum, value) => sum + value, 0);
  const index = window.focus ? window.days.indexOf(window.focus) : -1;
  const others = values.filter((_, position) => position !== index);
  const usual = others.length > 0 ? others.reduce((sum, v) => sum + v, 0) / others.length : 0;
  if (index === -1) {
    return {
      total,
      focus: null,
      usual,
      sentence:
        total > 0
          ? `${formatMoney(total)} in the last ${SPEND_DAYS} days, about ${formatMoney(total / SPEND_DAYS)} a day.`
          : `No credits were used in the last ${SPEND_DAYS} days.`,
    };
  }
  const focus = values[index] ?? 0;
  const when = dayWords(window.focus!, utcDay(now.getTime()));
  const ratio = usual > 0 ? focus / usual : null;
  const comparison =
    focus === 0
      ? ""
      : ratio === null
        ? ", with almost none on other days"
        : ratio >= 1.5
          ? `, ${ratio >= 10 ? Math.round(ratio) : Math.round(ratio * 10) / 10}× a usual day`
          : ", close to a usual day";
  return {
    total,
    focus,
    usual,
    sentence:
      focus === 0 ? `No credits were used ${when}.` : `${formatMoney(focus)} ${when}${comparison}.`,
  };
}
