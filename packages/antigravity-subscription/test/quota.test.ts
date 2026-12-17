import { expect, test } from "bun:test";
import { antigravityGeminiQuota } from "../src/quota";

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
