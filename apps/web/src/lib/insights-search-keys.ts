// The Insights page's URL keys. Mirrors the UsageSearch keys in
// components/insights/usage-search.ts; kept apart so the route table and the
// settings rail don't import the lazy Insights chunk.
export const INSIGHTS_SEARCH_KEYS = [
  "view",
  "range",
  "group",
  "metric",
  "split",
  "tab",
  "ws",
  "prov",
  "model",
  "payer",
  "proj",
  "who",
  "root",
  "sched",
  "agent",
  "src",
  "start",
  "end",
  /** Organization usage: when a spending notice was sent (a UTC instant); its hour is the spike. */
  "at",
] as const;

export type InsightsRawSearch = Partial<Record<(typeof INSIGHTS_SEARCH_KEYS)[number], string>>;

/** Keys that survive a switch between Spend and Activity: the selection and the way back. */
const KEPT = new Set<string>([...INSIGHTS_SEARCH_KEYS, "from", "fromLabel"]);

/**
 * The search for the Spend or Activity tab, from the page on screen: the same
 * period, filters, drill-down and back link, with only the view changed. From
 * any other page, just the view.
 */
export function insightsTabSearch(
  current: Record<string, unknown>,
  view: "activity" | null,
): Record<string, string> {
  const kept = Object.fromEntries(
    Object.entries(current).filter(
      ([key, value]) => KEPT.has(key) && key !== "view" && typeof value === "string",
    ),
  ) as Record<string, string>;
  return view ? { ...kept, view } : kept;
}
