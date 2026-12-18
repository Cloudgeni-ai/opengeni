import { describe, expect, test } from "bun:test";

import { budgetSaveRequest } from "./use-workspace-budget";

const draft = {
  includedCredits: 5_000_000,
  anchorDay: 1,
  memberDefault: "equal_share" as const,
  countsUnbilled: false,
};

describe("budget saves", () => {
  test("keep counting usage not paid with credits when the form leaves it on", () => {
    expect(
      budgetSaveRequest(
        { ...draft, countsUnbilled: true },
        { includedCredits: 1, period: "monthly", unbilledUsage: "list_price" },
      ),
    ).toMatchObject({ unbilledUsage: "list_price" });
  });

  test("turning it off is sent; a budget that never set it stays without it", () => {
    expect(
      budgetSaveRequest(draft, {
        includedCredits: 1,
        period: "monthly",
        unbilledUsage: "list_price",
      }),
    ).toMatchObject({ unbilledUsage: "ignore" });
    expect(budgetSaveRequest(draft, { includedCredits: 1, period: "monthly" })).not.toHaveProperty(
      "unbilledUsage",
    );
    expect(budgetSaveRequest(draft, null)).not.toHaveProperty("unbilledUsage");
  });

  test("thresholds set elsewhere are carried over", () => {
    expect(
      budgetSaveRequest(draft, {
        includedCredits: 1,
        period: "monthly",
        thresholds: { workspace: [0.5] },
      }),
    ).toMatchObject({ thresholds: { workspace: [0.5] } });
  });
});
