import { describe, expect, test } from "bun:test";
import {
  AnthropicStreamInterruptedError,
  CompactionProviderResponseError,
  IncompleteModelResponseError,
  compactionProviderFailureDiagnostics,
} from "@opengeni/runtime";
import { compactionTrimFallbackReason } from "../src/activities/agent-turn/compaction-trim-fallback";
import { agentRunFailurePayload } from "../src/activities/agent-turn/errors/failure-payload";
import { providerRecoveryCode } from "../src/activities/agent-turn/errors/provider-errors";

const dropped = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
const ended = {
  "Responses and Chat": new IncompleteModelResponseError(),
  Claude: new AnthropicStreamInterruptedError("Claude stream ended without message_stop"),
};

describe("a stream that ends without its final event recovers like a dropped connection", () => {
  for (const [format, error] of Object.entries(ended)) {
    test(`${format}: the turn`, () => {
      const expected = agentRunFailurePayload(dropped);
      expect(expected).toMatchObject({ code: "provider_unavailable", retryable: true });
      const failure = agentRunFailurePayload(error);
      expect(failure).toEqual({
        ...expected,
        error: error.message,
        // People are told that the answers had no end, not that the provider is down.
        providerCondition: "incomplete",
      });
      // The same budget, also while the worker itself is offline.
      for (const workerOffline of [false, true]) {
        expect(providerRecoveryCode(error, failure, { workerOffline })).toBe(
          providerRecoveryCode(dropped, expected, { workerOffline }),
        );
      }
    });

    test(`${format}: a checkpoint`, () => {
      const wrapped = (cause: Error) =>
        new CompactionProviderResponseError(compactionProviderFailureDiagnostics(cause), cause);
      const expected = agentRunFailurePayload(wrapped(dropped));
      expect(expected).toMatchObject({ code: "provider_unavailable", retryable: true });
      const failure = agentRunFailurePayload(wrapped(error));
      expect({ code: failure.code, retryable: failure.retryable }).toEqual({
        code: expected.code!,
        retryable: expected.retryable!,
      });
      // The history stays; nothing is trimmed for a request that may pass.
      expect(compactionTrimFallbackReason(wrapped(error))).toBeNull();
    });
  }
});
