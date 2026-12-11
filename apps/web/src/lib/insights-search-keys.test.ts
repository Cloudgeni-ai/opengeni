import { describe, expect, test } from "bun:test";

import { insightsTabSearch } from "./insights-search-keys";

describe("switching between Spend and Activity", () => {
  const onSpend = {
    range: "month",
    model: "gpt-5",
    root: "session-123",
    from: "/workspaces/w/organization?section=billing",
    fromLabel: "Billing",
  };

  test("keeps the period, filters, drill-down and back link, changing only the view", () => {
    expect(insightsTabSearch(onSpend, "activity")).toEqual({ ...onSpend, view: "activity" });
    expect(insightsTabSearch({ ...onSpend, view: "activity" }, null)).toEqual(onSpend);
  });

  test("from another settings page, only the view (callers pass {} off Insights)", () => {
    expect(insightsTabSearch({ section: "usage" }, "activity")).toEqual({ view: "activity" });
    expect(insightsTabSearch({ section: "usage" }, null)).toEqual({});
  });
});
