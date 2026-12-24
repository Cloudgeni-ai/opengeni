import { expect, test } from "bun:test";
import { CodexResponseTimeoutError } from "@opengeni/codex";
import { AnthropicStreamInterruptedError } from "@opengeni/runtime";
import {
  XaiSubscriptionHostedToolContinuationError,
  XaiSubscriptionStreamIdleTimeoutError,
  XaiSubscriptionStreamInterruptedError,
} from "@opengeni/xai-subscription";
import { ownInterruptedCoreRequestRecovery } from "../src/activities/agent-turn/failure-settlement/interrupted-response";

// This attempt's own interrupted request is the only thing in the way of a retry.
const core = {
  requests: {
    hasUnknownOutcome: () => true,
    admissionRefused: () => false,
    unknownIsOwnAndSettled: () => true,
  },
} as unknown as Parameters<typeof ownInterruptedCoreRequestRecovery>[1];

const withCode = (code: string) => Object.assign(new Error("cut off"), { code });

/** Every way a subscription's response stream breaks, and what the person reads about it. */
const cases: [name: string, error: Error, condition: "incomplete" | "unresponsive"][] = [
  ["Codex ended", withCode("invalid_sse_terminal"), "incomplete"],
  // Known by the failure's code only: the error itself carries another one.
  [
    "Codex went silent",
    new CodexResponseTimeoutError("idle_stream", "request", true),
    "unresponsive",
  ],
  ["SuperGrok ended", new XaiSubscriptionStreamInterruptedError("request"), "incomplete"],
  [
    "SuperGrok went silent",
    new XaiSubscriptionStreamIdleTimeoutError("request", true, 3, null, 300_000),
    "unresponsive",
  ],
  [
    "SuperGrok went silent after a search",
    new XaiSubscriptionHostedToolContinuationError(),
    "unresponsive",
  ],
  ["Antigravity ended", withCode("antigravity_stream_interrupted"), "incomplete"],
  ["Claude ended", new AnthropicStreamInterruptedError("cut off"), "incomplete"],
  [
    "Claude went silent",
    new AnthropicStreamInterruptedError("silent", { idleTimeoutMs: 300_000 }),
    "unresponsive",
  ],
];

for (const [name, error, providerCondition] of cases) {
  test(`${name}: the retry says ${providerCondition}`, () => {
    const options = { displayName: "Model", isCodexTurn: name.startsWith("Codex") };
    for (const thrown of [error, new Error("SDK wrapper", { cause: error })]) {
      expect(ownInterruptedCoreRequestRecovery(thrown, core, options)).toEqual({
        error: "The Model response was interrupted before it finished",
        code: "provider_unavailable",
        retryable: true,
        providerCondition,
      });
    }
  });
}
