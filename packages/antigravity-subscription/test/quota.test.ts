import { expect, test } from "bun:test";
import {
  antigravityGeminiQuota,
  antigravityQuotaRefusalReset,
  antigravityRefusalMayBeQuota,
} from "../src/quota";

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

test("a refusal without a retry time ends at the reset of the bucket it hit", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const fiveHour = Date.parse("2030-01-01T03:00:00Z");
  const weekly = Date.parse("2030-01-05T00:00:00Z");
  const windows = (five: number | null, seven: number | null) => [
    { id: "five_hour" as const, usedPercent: five, resetsAt: fiveHour },
    { id: "seven_day" as const, usedPercent: seven, resetsAt: weekly },
  ];
  // A spent five-hour bucket: its reset, not the weekly one.
  expect(antigravityQuotaRefusalReset(windows(100, 74), now)).toBe(fiveHour);
  expect(antigravityQuotaRefusalReset(windows(100, 97), now)).toBe(fiveHour);
  // A spent weekly bucket: its reset, even beside a five-hour one near its limit.
  expect(antigravityQuotaRefusalReset(windows(95, 100), now)).toBe(weekly);
  // Read before the turn's last requests used the rest: the bucket near its limit.
  expect(antigravityQuotaRefusalReset(windows(93.5, 60), now)).toBe(fiveHour);
  expect(antigravityQuotaRefusalReset(windows(40, 95), now)).toBe(weekly);
  // Several near their limit and none spent when read: the reading cannot tell
  // which ran out, so the earliest reset, never days of weekly hold on a guess.
  expect(antigravityQuotaRefusalReset(windows(92, 97), now)).toBe(fiveHour);
  expect(antigravityQuotaRefusalReset(windows(97, 92), now)).toBe(fiveHour);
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

test("a refusal body naming another cause than a spent limit leaves the summary out", () => {
  const body = (reason: string | null, message = "Resource has been exhausted.") =>
    JSON.stringify({
      error: {
        code: 429,
        message,
        status: "RESOURCE_EXHAUSTED",
        details: reason
          ? [
              {
                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                reason,
                domain: "cloudcode-pa.googleapis.com",
              },
              { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1.5s" },
            ]
          : [],
      },
    });
  // A busy model or per-minute pacing is not explained by a full bucket.
  expect(antigravityRefusalMayBeQuota(body("MODEL_CAPACITY_EXHAUSTED"))).toBe(false);
  expect(antigravityRefusalMayBeQuota(body("RATE_LIMIT_EXCEEDED"))).toBe(false);
  expect(antigravityRefusalMayBeQuota(`[${body("MODEL_CAPACITY_EXHAUSTED")}]`)).toBe(false);
  expect(
    antigravityRefusalMayBeQuota(body(null, "No capacity available for model x on the server")),
  ).toBe(false);
  // A spent limit, or no reason at all: the summary stays the evidence.
  expect(antigravityRefusalMayBeQuota(body("QUOTA_EXHAUSTED"))).toBe(true);
  expect(antigravityRefusalMayBeQuota(body(null))).toBe(true);
  expect(antigravityRefusalMayBeQuota("")).toBe(true);
  expect(antigravityRefusalMayBeQuota("not json")).toBe(true);
  expect(antigravityRefusalMayBeQuota(body("QUOTA_EXHAUSTED").slice(0, 40))).toBe(true);
  expect(antigravityRefusalMayBeQuota("null")).toBe(true);
});
