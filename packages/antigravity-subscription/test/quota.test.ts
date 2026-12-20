import { expect, test } from "bun:test";
import {
  antigravityGeminiQuota,
  antigravityQuotaRefusalReset,
  antigravityRefusalEvidence,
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
  const quotaCause = (text: string) => antigravityRefusalEvidence(text, Date.now()).quota;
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
  expect(quotaCause(body("MODEL_CAPACITY_EXHAUSTED"))).toBe(false);
  expect(quotaCause(body("RATE_LIMIT_EXCEEDED"))).toBe(false);
  expect(quotaCause(`[${body("MODEL_CAPACITY_EXHAUSTED")}]`)).toBe(false);
  expect(quotaCause(body(null, "No capacity available for model x on the server"))).toBe(false);
  // A spent limit, or no reason at all: the summary stays the evidence.
  expect(quotaCause(body("QUOTA_EXHAUSTED"))).toBe(true);
  expect(quotaCause(body(null))).toBe(true);
  expect(quotaCause("")).toBe(true);
  expect(quotaCause("not json")).toBe(true);
  expect(quotaCause(body("QUOTA_EXHAUSTED").slice(0, 40))).toBe(true);
  expect(quotaCause("null")).toBe(true);
});

test("a spent-limit refusal body names its own reset", () => {
  const now = Date.parse("2026-11-21T12:00:00Z");
  const body = (reason: string, metadata: Record<string, string> = {}, retryDelay?: string) =>
    JSON.stringify({
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason,
            domain: "cloudcode-pa.googleapis.com",
            metadata: { model: "gemini-3-pro", ...metadata },
          },
          ...(retryDelay
            ? [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay }]
            : []),
        ],
      },
    });
  const resetAt = (text: string) => antigravityRefusalEvidence(text, now).resetAt;
  // The timestamp wins, then the Go-style delay, then RetryInfo.
  expect(
    resetAt(
      body(
        "QUOTA_EXHAUSTED",
        { quotaResetTimeStamp: "2026-11-21T16:26:59Z", quotaResetDelay: "1h" },
        "60s",
      ),
    ),
  ).toBe(Date.parse("2026-11-21T16:26:59Z"));
  expect(resetAt(body("QUOTA_EXHAUSTED", { quotaResetDelay: "92h30m50.703871665s" }, "60s"))).toBe(
    Math.ceil(now + ((92 * 60 + 30) * 60 + 50.703871665) * 1000),
  );
  expect(resetAt(body("QUOTA_EXHAUSTED", { quotaResetDelay: "45m" }))).toBe(now + 45 * 60_000);
  expect(resetAt(body("QUOTA_EXHAUSTED", {}, "333050.70s"))).toBe(now + 333_050_700);
  // A reset already passed, beyond the longest window, or unreadable is ignored.
  expect(resetAt(body("QUOTA_EXHAUSTED", { quotaResetTimeStamp: "2026-11-21T11:00:00Z" }))).toBe(
    null,
  );
  expect(resetAt(body("QUOTA_EXHAUSTED", { quotaResetTimeStamp: "2027-01-01T00:00:00Z" }))).toBe(
    null,
  );
  expect(
    resetAt(body("QUOTA_EXHAUSTED", { quotaResetTimeStamp: "soon", quotaResetDelay: "5ms" })),
  ).toBeNull();
  expect(
    resetAt(body("QUOTA_EXHAUSTED", { quotaResetTimeStamp: "2027-01-01T00:00:00Z" }, "90s")),
  ).toBe(now + 90_000);
  // Pacing names a short retry that is not a spent limit's reset; no reason, no reset.
  expect(resetAt(body("RATE_LIMIT_EXCEEDED", { quotaResetDelay: "30s" }, "30s"))).toBeNull();
  expect(
    resetAt(
      JSON.stringify({
        error: {
          details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "30s" }],
        },
      }),
    ),
  ).toBeNull();
});
