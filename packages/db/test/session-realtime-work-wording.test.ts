import { describe, expect, test } from "bun:test";
import { CAPACITY_WAIT_REASONS } from "@opengeni/contracts/subscription-capacity-wait";

import {
  capacityWaitProviderName,
  subscriptionCapacityWaitReasonText,
} from "../src/capacity-wait-attention";
import {
  realtimeCapacityWaitWording,
  realtimeDelegationRefusalText,
  renderRealtimeWorkWaiting,
} from "../src/session-realtime-work-wording";
import { SUBSCRIPTION_CORE_WAIT_VOCABULARY } from "../src/subscriptions/capacity-wait-vocabulary";

const providers = [...Object.keys(SUBSCRIPTION_CORE_WAIT_VOCABULARY), "later-provider"];
const reasons = [...CAPACITY_WAIT_REASONS, "a_later_reason"];
const NAMES =
  /model|provider|subscription|account|credit|codex|claude|anthropic|openai|chatgpt|gpt|grok|xai|antigravity|\bplan|\bpin|api key/i;

describe("what a live voice is told about waiting work", () => {
  test("neutral wording names nothing internal, for every provider and reason", () => {
    for (const provider of providers) {
      for (const waitReason of reasons) {
        const wording = realtimeCapacityWaitWording(
          { provider, waitReason, resetsAt: new Date("2030-01-01T15:00:00Z") },
          false,
        );
        const text = renderRealtimeWorkWaiting({
          ...wording,
          model: null,
          resetsAt: new Date("2030-01-01T15:00:00Z"),
        });
        expect(`${wording.cause} ${text}`).not.toMatch(NAMES);
        expect(wording).toMatchObject({ named: false, modelSwitchHelps: false });
      }
    }
  });

  test("full wording keeps the wait's own reason text, for every provider and reason", () => {
    for (const provider of providers) {
      const name = capacityWaitProviderName(provider);
      for (const waitReason of reasons) {
        const wording = realtimeCapacityWaitWording({ provider, waitReason, resetsAt: null }, true);
        expect(wording.reason).toBe(
          subscriptionCapacityWaitReasonText(waitReason, name) ??
            `No ${name} capacity is available for this request right now.`,
        );
        expect(wording.cause).toBe(`capacity:${provider}:${waitReason}`);
      }
    }
  });

  test("a neutral refusal never carries the reason it was given", () => {
    const secret = 'model "example/one" is not allowed: provider "example" has no credits';
    const neutral = realtimeDelegationRefusalText(secret, false);
    expect(neutral).toBe(realtimeDelegationRefusalText("", false));
    expect(neutral).not.toMatch(NAMES);
    expect(realtimeDelegationRefusalText(secret, true)).toBe(
      `This request was not started: ${secret}. Nothing is running for it. Tell the user the reason. They can choose another model in the chat, or resolve the reason, and then ask again.`,
    );
  });
});
