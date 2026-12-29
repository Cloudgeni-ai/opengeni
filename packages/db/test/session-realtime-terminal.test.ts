import { describe, expect, test } from "bun:test";

import {
  buildSessionRealtimeDelegationTerminalProjection,
  REALTIME_DELEGATION_NO_ANSWER_TEXT,
} from "../src/session-realtime-terminal";
import { REALTIME_NEUTRAL_FAILURE_TEXT } from "../src/session-realtime-work-wording";

const accountId = "00000000-0000-4000-8000-000000000001";
const workspaceId = "00000000-0000-4000-8000-000000000002";
const sessionId = "00000000-0000-4000-8000-000000000003";
const turnId = "00000000-0000-4000-8000-000000000004";
const eventId = "00000000-0000-4000-8000-000000000005";

function input(output: string, retainedOutputEvidence?: unknown) {
  return {
    accountId,
    workspaceId,
    sessionId,
    turnId,
    turnStatus: "completed" as const,
    terminalEvent: {
      id: eventId,
      type: "turn.completed" as const,
      payload: { output },
    },
    retainedOutputEvidence,
  };
}

describe("realtime terminal projection", () => {
  function withPayload(payload: Record<string, unknown>) {
    return { ...input(""), terminalEvent: { ...input("").terminalEvent, payload } };
  }

  test("relays the reply of a turn that ended waiting for input", () => {
    // wait_for_input settles with an empty output and the answer as `reply`.
    const reply = "I've switched to paying by card instead. Please approve it in the bank app.";
    const projected = buildSessionRealtimeDelegationTerminalProjection(
      withPayload({ reply, output: "" }),
    );

    expect(projected.kind).toBe("delegation_result");
    expect(projected.text).toBe(reply);
    expect(projected.payload).toMatchObject({ terminal: { reply, output: "" } });
  });

  test("prefers the turn output over a reply", () => {
    const projected = buildSessionRealtimeDelegationTerminalProjection(
      withPayload({ output: "final answer", reply: "earlier note" }),
    );

    expect(projected.text).toBe("final answer");
  });

  test("never relays an empty result", () => {
    for (const payload of [
      { output: "" },
      { output: " \n", reply: "" },
      { output: "NO_REPLY" },
      {},
    ]) {
      const projected = buildSessionRealtimeDelegationTerminalProjection(withPayload(payload));
      expect(projected.text).toBe(REALTIME_DELEGATION_NO_ANSWER_TEXT);
    }
  });

  test("an error is neutral only where the voice may not name the model", () => {
    const error = "Codex account a@example.test has no capacity for gpt-6-sol";
    for (const turnStatus of ["failed", "cancelled"] as const) {
      const failed = {
        ...input(""),
        turnStatus,
        terminalEvent: {
          id: eventId,
          type: `turn.${turnStatus}` as const,
          payload: { code: "codex_rate_limited", error },
        },
      };
      expect(buildSessionRealtimeDelegationTerminalProjection(failed).text).toBe(error);
      const neutral = buildSessionRealtimeDelegationTerminalProjection(failed, false);
      expect(neutral.kind).toBe("error");
      expect(neutral.text).toBe(
        turnStatus === "failed" ? REALTIME_NEUTRAL_FAILURE_TEXT : "Delegated turn cancelled.",
      );
      expect(neutral.payload).toEqual({
        code: `delegation_turn_${turnStatus}`,
        status: turnStatus,
        turnId,
        terminalEventId: eventId,
        terminalEventType: `turn.${turnStatus}`,
      });
    }
    // An answer is the agent's own words, which already follow the capability.
    expect(buildSessionRealtimeDelegationTerminalProjection(input("Done."), false)).toEqual(
      buildSessionRealtimeDelegationTerminalProjection(input("Done.")),
    );
  });

  test("preserves ordinary terminal output exactly", () => {
    const output = "ordinary source\u0000\ud800|\udc00";
    const projected = buildSessionRealtimeDelegationTerminalProjection(input(output));

    expect(projected.text).toBe(output);
    expect(projected.payload).toEqual({
      status: "completed",
      turnId,
      terminalEventId: eventId,
      terminalEventType: "turn.completed",
      terminal: { output },
    });
  });

  test("references oversized canonical output with validated retained evidence", () => {
    const output = `large\u0000\ud800${"x".repeat(150_000)}`;
    const artifactId = "00000000-0000-4000-8000-000000000006";
    const evidence = {
      available: true as const,
      artifactId,
      kind: "assistant_completion" as const,
      contentType: "text/plain",
      originalBytes: 150_008,
      sha256: "a".repeat(64),
      retainedAt: "2026-08-05T00:00:00.000Z",
      retention: { policy: "workspace_file" as const, expiresAt: null },
      retrieval: {
        method: "GET" as const,
        path: `/v1/workspaces/${workspaceId}/artifacts/${artifactId}/content`,
        acceptRanges: "bytes" as const,
        maxRangeBytes: 1024 * 1024,
      },
    };
    const projected = buildSessionRealtimeDelegationTerminalProjection(input(output, evidence));

    expect(Buffer.byteLength(projected.text, "utf8")).toBeLessThanOrEqual(131_072);
    expect(Buffer.byteLength(JSON.stringify(projected.payload), "utf8")).toBeLessThanOrEqual(
      131_072,
    );
    expect(JSON.stringify(projected)).not.toContain(output);
    expect(projected.payload).toMatchObject({
      status: "completed",
      turnId,
      terminalEventId: eventId,
      terminal: {
        canonicalEvent: { id: eventId, type: "turn.completed" },
        truncation: {
          truncated: true,
          reason: "realtime_ledger_limit",
          fullEvidence: evidence,
        },
      },
    });
  });

  test("fails closed for malformed retained-output evidence without changing canonical truth", () => {
    const output = "x".repeat(150_000);
    const projected = buildSessionRealtimeDelegationTerminalProjection(
      input(output, {
        available: true,
        artifactId: "not-an-artifact",
        kind: "assistant_completion",
      }),
    );

    expect(projected.payload).toMatchObject({
      terminal: {
        canonicalEvent: { id: eventId, type: "turn.completed" },
        truncation: {
          truncated: true,
          fullEvidence: { available: false, reason: "not_retained" },
        },
      },
    });
  });
});
