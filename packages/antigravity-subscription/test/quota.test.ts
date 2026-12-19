import { expect, test } from "bun:test";
import { antigravityGeminiQuota, antigravityQuotaRefusalReset } from "../src/quota";

// The shape of the CLI's quota summary, with synthetic values.
const summary = {
  groups: [
    {
      displayName: "Gemini Models",
      description: "Synthetic description",
      buckets: [
        {
          bucketId: "gemini-weekly",
          displayName: "Weekly Limit Remaining",
          window: "weekly",
          resetTime: "2030-01-08T00:00:00Z",
          description: "Synthetic",
          remainingFraction: 0.75,
        },
        {
          bucketId: "gemini-5h",
          displayName: "5h Limit Remaining",
          window: "5h",
          resetTime: "2030-01-01T05:00:00Z",
          description: "Synthetic",
          remainingFraction: 0,
        },
      ],
    },
    {
      displayName: "Claude and GPT models",
      buckets: [
        { bucketId: "3p-weekly", window: "weekly", remainingFraction: 1 },
        { bucketId: "3p-5h", window: "5h", remainingFraction: 1 },
      ],
    },
  ],
  description: "Synthetic",
};

test("the Gemini buckets become the shared five-hour and weekly windows", () => {
  expect(antigravityGeminiQuota(summary)).toEqual([
    { id: "five_hour", usedPercent: 100, resetsAt: Date.parse("2030-01-01T05:00:00Z") },
    { id: "seven_day", usedPercent: 25, resetsAt: Date.parse("2030-01-08T00:00:00Z") },
  ]);
});

test("other groups, missing shares and malformed summaries carry no windows", () => {
  expect(antigravityGeminiQuota({ groups: [summary.groups[1]] })).toBeNull();
  expect(antigravityGeminiQuota({})).toBeNull();
  expect(antigravityGeminiQuota(null)).toBeNull();
  expect(
    antigravityGeminiQuota({ groups: [{ buckets: [{ bucketId: "gemini-5h", resetTime: "x" }] }] }),
  ).toEqual([{ id: "five_hour", usedPercent: null, resetsAt: null }]);
});

test("a refusal without a retry time ends at the reset of the bucket it most likely hit", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const fiveHour = Date.parse("2030-01-01T03:00:00Z");
  const weekly = Date.parse("2030-01-05T00:00:00Z");
  const windows = (five: number | null, seven: number | null) => [
    { id: "five_hour" as const, usedPercent: five, resetsAt: fiveHour },
    { id: "seven_day" as const, usedPercent: seven, resetsAt: weekly },
  ];
  // A spent five-hour bucket: its reset, not the weekly one.
  expect(antigravityQuotaRefusalReset(windows(100, 74), now)).toBe(fiveHour);
  // Read before the turn's last requests used the rest: the bucket near its limit.
  expect(antigravityQuotaRefusalReset(windows(93.5, 60), now)).toBe(fiveHour);
  expect(antigravityQuotaRefusalReset(windows(92, 97), now)).toBe(weekly);
  // Both spent: serves again only once both reset.
  expect(antigravityQuotaRefusalReset(windows(100, 100), now)).toBe(weekly);
  // No bucket near its limit (a short capacity refusal, say): the shared fallback.
  expect(antigravityQuotaRefusalReset(windows(40, 20), now)).toBeNull();
  expect(antigravityQuotaRefusalReset(windows(null, null), now)).toBeNull();
  expect(antigravityQuotaRefusalReset(null, now)).toBeNull();
  // A reset already passed, or unknown, explains nothing.
  expect(antigravityQuotaRefusalReset(windows(100, 50), fiveHour)).toBeNull();
  expect(
    antigravityQuotaRefusalReset([{ id: "five_hour", usedPercent: 100, resetsAt: null }], now),
  ).toBeNull();
});
