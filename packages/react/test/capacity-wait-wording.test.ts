import { describe, expect, test } from "bun:test";
import {
  CAPACITY_WAIT_REASONS,
  SUBSCRIPTION_ACCOUNT_REFUSALS,
  SUBSCRIPTION_CORE_WAIT_EXHAUSTED_CODES,
} from "@opengeni/contracts/subscription-capacity-wait";
import type { SessionEvent } from "@opengeni/sdk";
import { presentFailure } from "../src/lib/format";
import { capacityWaitText, subscriptionFailureText } from "../src/lib/subscription-failure-text";
import { englishMessages } from "../src/messages/en";
import { createOpenGeniText, type OpenGeniMessages } from "../src/messages/runtime";
import { buildTimeline } from "../src/timeline/projection";

/*
 * Every wait reason, refusal and wait code a server records is worded through
 * a message key, for every provider. The recorded English text is never the
 * sentence a person reads, so a host's overrides cover all of it.
 */

// Each key reads as its own name, so a test can see which key worded a text.
const keyed = createOpenGeniText({
  messages: Object.fromEntries(
    Object.keys(englishMessages).map((key) => [key, `«${key}»`]),
  ) as OpenGeniMessages,
});
const keyOf = (text: string | null): string | null =>
  text && /^«[^«»]+»$/u.test(text) ? text.slice(1, -1) : null;

const GENERIC_WAIT_KEYS = [
  "timeline.projection.waitingForAnAccount",
  "lib.subscriptionFailure.waitNeedsAttention",
];
const GENERIC_FAILURE_KEYS = [
  "lib.subscriptionFailure.capacityUnavailable",
  "lib.subscriptionFailure.accountUnavailable",
];

const PROVIDERS = Object.keys(SUBSCRIPTION_CORE_WAIT_EXHAUSTED_CODES);
/** Codes of waits recorded before every wait named its reason, for each provider. */
const ACTION_WAIT_CODES = PROVIDERS.flatMap((provider) =>
  ["allocator_disabled", "relogin_required", "account_forbidden"].map(
    (suffix) => `${provider}_${suffix}`,
  ),
);

const RECORDED_ERROR = "RECORDED-ERROR-TEXT";
const RECORDED_DETAIL = "RECORDED-DETAIL-TEXT";

function waitEvent(type: string, payload: Record<string, unknown>): SessionEvent {
  return {
    id: "event-1",
    sessionId: "session-1",
    sequence: 1,
    type,
    turnId: "turn-1",
    occurredAt: "2030-01-01T00:00:00.000Z",
    payload: { error: RECORDED_ERROR, detail: RECORDED_DETAIL, ...payload },
  } as unknown as SessionEvent;
}

function rowText(payload: Record<string, unknown>, type: string): string {
  const items = buildTimeline(keyed, [waitEvent(type, payload)]);
  expect(items).toHaveLength(1);
  const [item] = items;
  if (item?.kind !== "notice" || !item.capacityWait) throw new Error("expected a capacity wait");
  return JSON.stringify(item);
}

describe("capacity waits and failures are worded by message keys", () => {
  test.each(CAPACITY_WAIT_REASONS.map((reason) => [reason]))(
    "wait reason %s has its own wait key",
    (reason) => {
      for (const actionRequired of [true, false]) {
        const key = keyOf(capacityWaitText(keyed, { waitReason: reason, actionRequired }));
        expect(key).not.toBeNull();
        expect(GENERIC_WAIT_KEYS).not.toContain(key);
      }
    },
  );

  test.each(CAPACITY_WAIT_REASONS.map((reason) => [reason]))(
    "a turn that stopped on wait reason %s has its own failure key",
    (reason) => {
      const key = keyOf(
        subscriptionFailureText(keyed, {
          code: "subscription_capacity_unavailable",
          waitReason: reason,
        }),
      );
      expect(key).not.toBeNull();
      expect(GENERIC_FAILURE_KEYS).not.toContain(key);
    },
  );

  test.each(SUBSCRIPTION_ACCOUNT_REFUSALS.map((refusal) => [refusal]))(
    "account refusal %s has its own failure key",
    (refusal) => {
      const key = keyOf(
        subscriptionFailureText(keyed, { code: "subscription_account_refused", refusal }),
      );
      expect(key).not.toBeNull();
      expect(GENERIC_FAILURE_KEYS).not.toContain(key);
    },
  );

  test.each(ACTION_WAIT_CODES.map((code) => [code]))(
    "older wait code %s has its own wait key",
    (code) => {
      const key = keyOf(capacityWaitText(keyed, { code }));
      expect(key).not.toBeNull();
      expect(GENERIC_WAIT_KEYS).not.toContain(key);
    },
  );

  test.each(Object.values(SUBSCRIPTION_CORE_WAIT_EXHAUSTED_CODES).map((code) => [code]))(
    "a turn stopped by %s reads its key",
    (code) => {
      expect(keyOf(presentFailure(keyed, { error: RECORDED_ERROR, code }).reason)).toBe(
        "lib.format.capacityRecoveryExhausted",
      );
    },
  );

  test("no wait row shows the recorded text, for any reason, code or event type", () => {
    const payloads: Record<string, unknown>[] = [
      ...CAPACITY_WAIT_REASONS.flatMap((waitReason) => [
        { code: "subscription_capacity_unavailable", waitReason },
        { code: "subscription_capacity_unavailable", waitReason, actionRequired: true },
      ]),
      { code: "provider_quota_exhausted", waitReason: "api_key_credits_exhausted" },
      ...ACTION_WAIT_CODES.map((code) => ({ code })),
      ...PROVIDERS.map((provider) => ({ code: `${provider}_account_rate_limited` })),
      ...PROVIDERS.map((provider) => ({ code: `${provider}_capacity_unavailable` })),
      { waitReason: "a_future_reason" },
      { waitReason: "a_future_reason", actionRequired: true },
      { code: "a_future_code", actionRequired: true },
      {},
    ];
    for (const type of ["codex.capacity.waiting", "turn.capacity_waiting"]) {
      for (const payload of payloads) {
        const row = rowText(payload, type);
        expect(row).not.toContain(RECORDED_ERROR);
        expect(row).not.toContain(RECORDED_DETAIL);
        expect(row).toContain("«");
      }
    }
  });

  test("no subscription or capacity failure shows the recorded text", () => {
    const payloads: Record<string, unknown>[] = [
      ...CAPACITY_WAIT_REASONS.map((waitReason) => ({
        code: "subscription_capacity_unavailable",
        waitReason,
      })),
      { code: "subscription_capacity_unavailable", waitReason: "a_future_reason" },
      { code: "subscription_capacity_unavailable" },
      ...SUBSCRIPTION_ACCOUNT_REFUSALS.map((refusal) => ({
        code: "subscription_account_refused",
        refusal,
      })),
      { code: "subscription_account_refused", refusal: "a_future_refusal" },
      { code: "subscription_lease_busy", retryable: true },
      { code: "subscription_lease_busy", retryable: false },
      { code: "subscription_failover_exhausted" },
      { code: "subscription_core_unsupported" },
      { code: "codex_usage_limit_reached" },
      { code: "codex_included_usage_exhausted" },
      ...Object.values(SUBSCRIPTION_CORE_WAIT_EXHAUSTED_CODES).map((code) => ({ code })),
    ];
    for (const payload of payloads) {
      const { reason } = presentFailure(keyed, {
        error: RECORDED_ERROR,
        detail: RECORDED_DETAIL,
        ...payload,
      });
      expect(keyOf(reason)).not.toBeNull();
    }
  });
});
