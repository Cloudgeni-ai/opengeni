import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";
import { presentFailure } from "../src/lib/format";
import { createOpenGeniText } from "../src/messages/runtime";
import { buildTimeline } from "../src/timeline/projection";

const englishText = createOpenGeniText();

// Payloads as the worker records them on `turn.failed` (English `error`).
const cases: Array<[string, Record<string, unknown>, string]> = [
  [
    "no available subscription's plan includes the model",
    {
      error:
        "None of the Codex subscriptions available to this turn can run GPT-6.1 Sol. Choose another model or connect a subscription whose plan includes it.",
      code: "subscription_account_refused",
      retryable: false,
      refusal: "entitlement",
      model: "codex/gpt-6.1-sol",
    },
    "None of the subscriptions available to this turn can run GPT-6.1 Sol. Choose another model or connect a subscription whose plan includes it.",
  ],
  [
    "the serving account's plan excludes the model",
    { error: "x", code: "subscription_account_refused", refusal: "entitlement" },
    "The account serving this session can’t use this model on its current plan. Choose another model or account, then send a new message.",
  ],
  [
    "the serving account needs a new sign-in",
    { error: "x", code: "subscription_account_refused", refusal: "sign_in" },
    "The account serving this session needs a new sign-in. Reconnect it or choose another account, then send a new message.",
  ],
  [
    "the serving account refused the request",
    { error: "x", code: "subscription_account_refused", refusal: "forbidden" },
    "The account serving this session refused this request. Check the account’s access or choose another account, then send a new message.",
  ],
  [
    "the session lost its account",
    { error: "x", code: "subscription_account_refused", refusal: "access_lost" },
    "This session lost access to the account it was running on. Send a new message to continue on an account it can use.",
  ],
  [
    "no subscription has capacity",
    { error: "x", code: "subscription_capacity_unavailable", waitReason: "no_eligible_capacity" },
    "No subscription has capacity for this turn right now. Send a new message once an account is available again.",
  ],
  [
    "the pinned account has no capacity",
    {
      error: "x",
      code: "subscription_capacity_unavailable",
      waitReason: "pinned_account_unavailable",
    },
    "This chat is pinned to an account that has no capacity right now. Switch the chat back to automatic account choice to continue on another account, or send a new message once that account has room again.",
  ],
  [
    "a provider wait reason",
    { error: "x", code: "subscription_capacity_unavailable", waitReason: "codex_plan_no_capacity" },
    "The ChatGPT plans available to this chat don’t provide Codex capacity for this model. Connect an account with access or switch to another model.",
  ],
  [
    "the lease-busy chain stopped the turn",
    { error: "x", code: "subscription_lease_busy", retryable: false },
    "A previous attempt of this turn kept holding its account, so the turn stopped. Send a new message to try again.",
  ],
  [
    "accounts refused too many times",
    { error: "x", code: "subscription_failover_exhausted", refusals: 3, maxRefusals: 3 },
    "Accounts refused this turn too many times in a row. Send a new message after checking the accounts’ health or capacity.",
  ],
  [
    "model accounts reached the failover limit",
    { error: "x", code: "subscription_failover_exhausted", failoverSteps: 6, maxFailoverSteps: 6 },
    "Model accounts reached this turn’s failover limit. Send a new message after checking the accounts’ health or capacity.",
  ],
  [
    "the subscription core does not support the consumer yet",
    { error: "x", code: "subscription_core_unsupported" },
    "This isn’t available for subscriptions on this server yet.",
  ],
  [
    "the usage limit was reached without a known reset",
    { error: "x", code: "codex_usage_limit_reached", retryable: false },
    "The ChatGPT/Codex subscription usage limit has been reached. You can switch this session to a different model in the meantime, or wait for the limit to reset.",
  ],
  [
    "included usage is used up",
    { error: "x", code: "codex_included_usage_exhausted", retryable: false },
    "This account’s included Codex usage is used up. Extra credits are protected.",
  ],
];

describe("subscription and capacity failures read in the host's words", () => {
  test.each(cases)("%s", (_name, payload, worded) => {
    const before = JSON.stringify(payload);
    expect(presentFailure(englishText, payload)).toEqual({
      reason: worded,
      safetyRefusal: false,
      diagnostic: false,
    });
    // The recorded (and model-facing) payload is untouched.
    expect(JSON.stringify(payload)).toBe(before);
  });

  test("a host's translation replaces the English default, with its parameters", () => {
    const norwegian = createOpenGeniText({
      locale: "nb",
      messages: {
        "lib.subscriptionFailure.noSubscriptionPlanIncludesModel":
          "Ingen av abonnementene kan kjøre {model}. Velg en annen modell.",
      },
    });
    expect(
      presentFailure(norwegian, {
        error: "None of the Codex subscriptions available to this turn can run GPT-6.1 Sol.",
        code: "subscription_account_refused",
        refusal: "entitlement",
        model: "codex/gpt-6.1-sol",
      }).reason,
    ).toBe("Ingen av abonnementene kan kjøre GPT-6.1 Sol. Velg en annen modell.");
  });

  test("the usage limit names its reset time in the host's locale", () => {
    const resetsAt = "2030-03-04T15:30:00.000Z";
    const reason = presentFailure(englishText, {
      error: "x",
      code: "codex_usage_limit_reached",
      resetsAt,
    }).reason;
    const time = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(resetsAt));
    expect(reason).toBe(
      `The ChatGPT/Codex subscription usage limit has been reached. Access resets at ${time}. You can switch this session to a different model in the meantime, or wait for the limit to reset.`,
    );
  });

  test.each([
    [
      { code: "subscription_capacity_unavailable", waitReason: "some_future_reason" },
      "No account can serve this turn right now. Send a new message once one is available, or switch to another model.",
    ],
    [
      { code: "subscription_capacity_unavailable" },
      "No account can serve this turn right now. Send a new message once one is available, or switch to another model.",
    ],
    [
      { code: "subscription_account_refused", refusal: "some_future_refusal" },
      "The account serving this session can’t continue this turn. Check the account or choose another one, then send a new message.",
    ],
    [
      { code: "subscription_lease_busy", retryable: true },
      "This turn couldn’t start on its account yet. It tries again by itself.",
    ],
    [
      { code: "antigravity_capacity_recovery_exhausted" },
      "The connected subscription kept running out of capacity, so automatic retries stopped. Retry, or send a message to continue, once it has capacity again.",
    ],
  ])(
    "an unknown sub-reason reads generically, never as the recorded text: %j",
    (fields, worded) => {
      const error = "The server's own explanation.";
      expect(presentFailure(englishText, { error, ...fields }).reason).toBe(worded);
    },
  );

  test("a code outside the subscription family keeps its recorded text", () => {
    const error = "The server's own explanation.";
    expect(presentFailure(englishText, { error, code: "some_future_code" }).reason).toBe(error);
  });

  test("the timeline's failed turn reads the host's wording", () => {
    const norwegian = createOpenGeniText({
      locale: "nb",
      messages: {
        "lib.subscriptionFailure.noEligibleCapacity": "Ingen abonnementer har kapasitet nå.",
      },
    });
    const event = (sequence: number, type: string, payload: Record<string, unknown>) =>
      ({
        id: `event-${sequence}`,
        sessionId: "session-1",
        sequence,
        type,
        turnId: "turn-1",
        occurredAt: `2030-01-01T00:00:0${sequence}.000Z`,
        payload,
      }) as unknown as SessionEvent;
    const items = buildTimeline(norwegian, [
      event(1, "turn.started", {}),
      event(2, "turn.failed", {
        error: "No Codex subscription has capacity for this turn right now.",
        code: "subscription_capacity_unavailable",
        retryable: false,
        waitReason: "no_eligible_capacity",
        recovery: "user_message",
      }),
    ]);
    expect(JSON.stringify(items)).toContain("Ingen abonnementer har kapasitet nå.");
    expect(JSON.stringify(items)).not.toContain("No Codex subscription");
  });
});
