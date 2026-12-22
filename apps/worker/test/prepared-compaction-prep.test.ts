import { expect, spyOn, test } from "bun:test";
import * as db from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { findCompactionNeededError } from "@opengeni/runtime";
import {
  portableCompactionUsesPreparedPrefix,
  runPostAgentCompaction,
} from "../src/activities/agent-turn/compaction-prep";
import {
  rememberPreparedModelRequest,
  withPreparedCompactionRequest,
} from "../../../packages/runtime/src/prepared-compaction-request";

for (const [maintenance, requestTrigger] of [
  [false, null],
  [true, "operator"],
  // The idle checkpoint: the queued error still means "consume the request";
  // its event/metric label is re-read from the request when it runs.
  [true, "proactive"],
] as const) {
  test(`remote compaction waits for real request preparation (maintenance=${maintenance}, request=${requestTrigger})`, async () => {
    const requested = spyOn(db, "sessionCompactionRequestTrigger").mockResolvedValue(
      requestTrigger,
    );
    const settings = testSettings({ contextAutoCompactThresholdTokens: 100 });
    const agent = { instructions: "unprepared" };
    let compactionCalls = 0;
    const remotePrefix = { agent: null };
    try {
      const result = await runPostAgentCompaction({
        input: { workspaceId: "w", sessionId: "s" },
        db: {},
        agent,
        attempt: { triggerType: "user.message" },
        session: { codexCompactionMode: "remote_v2", lastInputTokens: 200 },
        eventing: { modelRunSettings: settings },
        remotePrefix,
        remoteCompactionRequester: async () => {
          compactionCalls++;
        },
        compactionSummarizerFor: () => async () => "summary",
        compactionOnlyTurn: maintenance,
      } as never);
      expect(result).toHaveProperty("ok");
      expect(compactionCalls).toBe(0);
      expect(remotePrefix.agent).toBe(agent);
      let stopped: unknown;
      try {
        withPreparedCompactionRequest(agent, () =>
          rememberPreparedModelRequest({
            systemInstructions: "actual SDK instructions",
            input: [],
            modelSettings: {},
            tools: [],
            handoffs: [],
            outputType: "text",
            tracing: false,
          }),
        );
      } catch (error) {
        stopped = error;
      }
      expect(findCompactionNeededError(stopped)?.trigger).toBe(
        maintenance ? "operator" : "threshold",
      );
    } finally {
      requested.mockRestore();
    }
  });
}

// Every provider caches tools → system → messages. Portable compaction on any
// wire API waits for the ordinary request preparation, so the checkpoint call
// reuses that warm prefix instead of a tool-less request. Chat Completions
// (Gemini through Antigravity included) summarizes through the route's model.
test("every wire API summarizes on the prepared prefix; only a turn without a route stays standalone", () => {
  expect(portableCompactionUsesPreparedPrefix("anthropic-messages")).toBe(true);
  expect(portableCompactionUsesPreparedPrefix("responses")).toBe(true);
  expect(portableCompactionUsesPreparedPrefix("chat")).toBe(true);
  expect(portableCompactionUsesPreparedPrefix(undefined)).toBe(false);
});

for (const api of ["anthropic-messages", "responses", "chat"] as const) {
  test(`portable ${api} compaction waits for the prepared request`, async () => {
    const requested = spyOn(db, "sessionCompactionRequestTrigger").mockResolvedValue(null);
    const settings = testSettings({ contextAutoCompactThresholdTokens: 100 });
    const agent = { instructions: "unprepared" };
    let summarized = 0;
    const remotePrefix = { agent: null };
    try {
      const result = await runPostAgentCompaction({
        input: { workspaceId: "w", sessionId: "s" },
        db: {},
        agent,
        attempt: { triggerType: "user.message" },
        session: { lastInputTokens: 200 },
        eventing: { modelRunSettings: settings },
        resolvedModel: { provider: { api } },
        remotePrefix,
        remoteCompactionRequester: undefined,
        compactionSummarizerFor: () => async () => {
          summarized++;
          return "summary";
        },
        compactionOnlyTurn: false,
      } as never);
      expect(result).toHaveProperty("ok");
      expect(summarized).toBe(0);
      expect(remotePrefix.agent).toBe(agent);
      let stopped: unknown;
      try {
        withPreparedCompactionRequest(agent, () =>
          rememberPreparedModelRequest({
            systemInstructions: "actual SDK instructions",
            input: [],
            modelSettings: {},
            tools: [],
            handoffs: [],
            outputType: "text",
            tracing: false,
          }),
        );
      } catch (error) {
        stopped = error;
      }
      expect(findCompactionNeededError(stopped)?.trigger).toBe("threshold");
    } finally {
      requested.mockRestore();
    }
  });
}
