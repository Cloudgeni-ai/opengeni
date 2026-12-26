import { DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS } from "@opengeni/codex";
import { describe, expect, test } from "bun:test";
import { Agent, tool } from "@openai/agents";
import { z } from "zod";
import {
  matchingOpenSuffixCallId,
  openSuffixHistoryItems,
  openSuffixPairPresentInHistory,
  remainingPendingApprovalsFromSuffix,
  remainingRunStatePendingApprovalsFromSuffix,
  resolveOpenSuffixResumeTarget,
  resolveOpenSuffixTriggerTarget,
  resultItemForOpenSuffixMember,
} from "../src/activities/open-suffix-resume";
import { interruptedToolCallResult, type OpenSuffixPendingToolCall } from "@opengeni/db";
import { buildOpenGeniAgent } from "@opengeni/runtime";
import { ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";

describe("open suffix resume helpers", () => {
  test("promotes reasoning, call, and result as one paired history suffix", () => {
    const row = {
      callId: "call_human",
      callType: "function_call",
      callItem: {
        type: "function_call",
        callId: "call_human",
        name: "request_human_input",
        arguments: "{}",
      },
      interruptionKind: "human_input",
      tiedReasoningItems: [
        { type: "reasoning", id: "rs_1", content: [{ type: "input_text", text: "ask" }] },
      ],
      resultItem: null,
      modelToolOutputTruncationTokens: null,
    } satisfies OpenSuffixPendingToolCall;
    const resultItem = {
      type: "function_call_result",
      name: "request_human_input",
      callId: "call_human",
      status: "completed",
      output: { type: "text", text: '{"requestId":"req"}' },
    };
    expect(
      openSuffixHistoryItems(row, resultItem, DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS),
    ).toEqual([row.tiedReasoningItems[0], row.callItem, resultItem]);
  });

  test("executes one member and withholds remaining parallel approvals from the model", () => {
    const remaining = [
      {
        callId: "call_a",
        callType: "function_call",
        callItem: { type: "function_call", callId: "call_a", name: "wiki_read", arguments: "{}" },
        interruptionKind: "approval" as const,
        tiedReasoningItems: [],
        resultItem: { type: "function_call_result", callId: "call_a" },
        modelToolOutputTruncationTokens: null,
      },
      {
        callId: "call_b",
        callType: "function_call",
        callItem: { type: "function_call", callId: "call_b", name: "wiki_list", arguments: "{}" },
        interruptionKind: "approval" as const,
        tiedReasoningItems: [],
        resultItem: null,
        modelToolOutputTruncationTokens: null,
      },
    ] satisfies OpenSuffixPendingToolCall[];
    expect(remainingPendingApprovalsFromSuffix(remaining)).toEqual([
      {
        id: "call_b",
        name: "wiki_list",
        arguments: "{}",
        raw: remaining[1]!.callItem,
      },
    ]);
  });

  test("matches human-input and approval resume events to the open-suffix call id", () => {
    expect(
      matchingOpenSuffixCallId({
        trigger: { type: "user.humanInputResponse", payload: { requestId: "req" } },
        humanInputToolCallId: "human-call-1",
      }),
    ).toBe("human-call-1");
    expect(
      matchingOpenSuffixCallId({
        trigger: {
          type: "user.approvalDecision",
          payload: { approvalId: "call_tool", decision: "approve" },
        },
      }),
    ).toBe("call_tool");
  });

  test("treats an already-recorded member as the resume target instead of missing", () => {
    const rows = [
      {
        callId: "call_a",
        callType: "function_call",
        callItem: { type: "function_call", callId: "call_a", name: "wiki_read", arguments: "{}" },
        interruptionKind: "approval" as const,
        tiedReasoningItems: [],
        resultItem: { type: "function_call_result", callId: "call_a" },
        modelToolOutputTruncationTokens: null,
      },
      {
        callId: "call_b",
        callType: "function_call",
        callItem: { type: "function_call", callId: "call_b", name: "wiki_list", arguments: "{}" },
        interruptionKind: "approval" as const,
        tiedReasoningItems: [],
        resultItem: null,
        modelToolOutputTruncationTokens: null,
      },
    ] satisfies OpenSuffixPendingToolCall[];
    expect(resolveOpenSuffixResumeTarget(rows, "call_a")?.callId).toBe("call_a");
    expect(resolveOpenSuffixResumeTarget(rows, "call_b")?.resultItem).toBeNull();
    expect(resolveOpenSuffixResumeTarget(rows, "call_missing")).toBeNull();
  });

  test("a trigger targets only an open call of the kind it answers", () => {
    const row = (callId: string, interruptionKind: OpenSuffixPendingToolCall["interruptionKind"]) =>
      ({
        callId,
        callType: "function_call",
        callItem: { type: "function_call", callId, name: "tool", arguments: "{}" },
        interruptionKind,
        tiedReasoningItems: [],
        resultItem: null,
        modelToolOutputTruncationTokens: null,
      }) satisfies OpenSuffixPendingToolCall;
    const rows = [
      row("call_approval", "approval"),
      row("call_handoff", "interaction_intervention"),
      row("call_question", "human_input"),
    ];
    const decision = { type: "user.approvalDecision" } as const;
    const answer = { type: "user.humanInputResponse" } as const;
    expect(resolveOpenSuffixTriggerTarget(rows, decision, "call_approval")?.callId).toBe(
      "call_approval",
    );
    expect(resolveOpenSuffixTriggerTarget(rows, decision, "call_handoff")?.callId).toBe(
      "call_handoff",
    );
    // A decision never settles a question, and an answer never settles an approval.
    expect(resolveOpenSuffixTriggerTarget(rows, decision, "call_question")).toBeNull();
    expect(resolveOpenSuffixTriggerTarget(rows, answer, "call_approval")).toBeNull();
    expect(resolveOpenSuffixTriggerTarget(rows, answer, "call_question")?.callId).toBe(
      "call_question",
    );
    // A stale answer (another pause's call) targets nothing.
    expect(resolveOpenSuffixTriggerTarget(rows, decision, "call_other_turn")).toBeNull();
    expect(resolveOpenSuffixTriggerTarget(rows, decision, null)).toBeNull();
  });

  test("a question call stays open until its own answer arrives", async () => {
    const row = {
      callId: "call_question",
      callType: "function_call",
      callItem: { type: "function_call", callId: "call_question", name: "ask", arguments: "{}" },
      interruptionKind: "human_input",
      tiedReasoningItems: [],
      resultItem: null,
      modelToolOutputTruncationTokens: null,
    } satisfies OpenSuffixPendingToolCall;
    const outcome = await resultItemForOpenSuffixMember({
      agent: new Agent({ name: "unused" }),
      row,
      trigger: { type: "user.approvalDecision", payload: { approvalId: "call_question" } },
      humanInputResume: null,
      recordStart: async () => ({ accepted: true, started: true }),
    });
    expect(outcome).toEqual({ open: true });
  });

  test("an approved call that tool_invoke dispatched gets the agent's result follow-up", async () => {
    // A same-turn repository attach approved mid-chat on a generic route: the
    // stored call names the loaded tool and keeps the model's tool_invoke
    // call in its dispatch marker.
    const attach = tool({
      name: "opengeni__github_repository_attach",
      description: "Attach.",
      parameters: z.object({ repository: z.string() }),
      execute: async () => "from the next turn",
    });
    const seen: string[] = [];
    const agent = buildOpenGeniAgent(
      testSettings({ sandboxBackend: "modal", webSearchEnabled: false }),
      [],
      {
        model: new ScriptedModel([]),
        sandboxEnvironment: { HOME: "/workspace" },
        toolResultFollowUp: async ({ toolName, output }) => {
          seen.push(toolName);
          return output === "from the next turn" ? "cloned; Git can use it in this turn" : output;
        },
      },
    );
    agent.tools.push(attach as never);
    const callArguments = JSON.stringify({ repository: "acme/api" });
    const row = {
      callId: "call_attach",
      callType: "function_call",
      callItem: {
        type: "function_call",
        callId: "call_attach",
        name: "opengeni__github_repository_attach",
        arguments: callArguments,
        providerData: {
          "opengeni.lazy_dispatch.v1": {
            version: 1,
            arguments: JSON.stringify({
              name: "opengeni__github_repository_attach",
              arguments: { repository: "acme/api" },
            }),
          },
        },
      },
      interruptionKind: "approval",
      tiedReasoningItems: [],
      resultItem: null,
      modelToolOutputTruncationTokens: null,
    } satisfies OpenSuffixPendingToolCall;
    const outcome = await resultItemForOpenSuffixMember({
      agent,
      row,
      trigger: {
        type: "user.approvalDecision",
        payload: { approvalId: "call_attach", decision: "approve" },
      },
      humanInputResume: null,
      recordStart: async () => ({ accepted: true, started: true }),
    });
    expect(seen).toEqual(["opengeni__github_repository_attach"]);
    expect(outcome).toMatchObject({
      eventOutput: "cloned; Git can use it in this turn",
      resultItem: { output: { type: "text", text: "cloned; Git can use it in this turn" } },
    });
  });

  test("detects a durable call/result pair and ignores a result-only history", () => {
    const call = { type: "function_call", callId: "call_human", name: "request_human_input" };
    const result = {
      type: "function_call_result",
      callId: "call_human",
      output: { type: "text", text: "yes" },
    };
    expect(openSuffixPairPresentInHistory([call, result], "call_human")).toBe(true);
    expect(openSuffixPairPresentInHistory([result], "call_human")).toBe(false);
    expect(openSuffixPairPresentInHistory([call], "call_human")).toBe(false);
  });

  test("keeps interaction interventions out of the requiresAction event payload", () => {
    const remaining = [
      {
        callId: "call_mcp",
        callType: "function_call",
        callItem: { type: "function_call", callId: "call_mcp", name: "wiki_read", arguments: "{}" },
        interruptionKind: "approval" as const,
        tiedReasoningItems: [],
        resultItem: null,
        modelToolOutputTruncationTokens: null,
      },
      {
        callId: "call_interact",
        callType: "function_call",
        callItem: {
          type: "function_call",
          callId: "call_interact",
          name: "interaction__interaction_request_human",
          arguments: "{}",
        },
        interruptionKind: "interaction_intervention" as const,
        tiedReasoningItems: [],
        resultItem: null,
        modelToolOutputTruncationTokens: null,
      },
    ] satisfies OpenSuffixPendingToolCall[];
    expect(remainingPendingApprovalsFromSuffix(remaining)).toEqual([
      {
        id: "call_mcp",
        name: "wiki_read",
        arguments: "{}",
        raw: remaining[0]!.callItem,
      },
    ]);
    expect(
      remainingRunStatePendingApprovalsFromSuffix(remaining).map(
        (item) => (item as { id: string }).id,
      ),
    ).toEqual(["call_mcp", "call_interact"]);
  });
});

describe("open suffix approval results", () => {
  const rejectedDefault = "Tool approval was rejected. This proposed tool call was not executed.";
  const originalDefault = "Tool approval was rejected.";

  function fixture(
    input: {
      kind?: OpenSuffixPendingToolCall["interruptionKind"];
      output?: string;
      error?: Error;
      toolName?: string;
      question?: OpenSuffixPendingToolCall["mcpInputRequest"];
      recordStart?: () => Promise<{ accepted: boolean; started: boolean }>;
      startRecorded?: boolean;
    } = {},
  ) {
    const log: string[] = [];
    const calls: Array<{ title: string }> = [];
    const agent = new Agent({
      name: "approval-result-test",
      tools: [
        tool({
          name: "change_article_title",
          description: "Synthetic local invocation counter; no host or model is called.",
          parameters: z.object({ title: z.string() }),
          errorFunction: null,
          execute: async (args) => {
            log.push("ran");
            calls.push(args);
            if (input.error) {
              throw input.error;
            }
            return input.output ?? "Title changed successfully.";
          },
        }),
      ],
    });
    const row = {
      callId: "call_proposed_title",
      callType: "function_call",
      callItem: {
        type: "function_call",
        callId: "call_proposed_title",
        name: input.toolName ?? "change_article_title",
        arguments: '{"title":"Proposed title"}',
      },
      interruptionKind: input.kind ?? "approval",
      tiedReasoningItems: [],
      resultItem: null,
      modelToolOutputTruncationTokens: null,
      ...(input.question ? { mcpInputRequest: input.question } : {}),
      ...(input.startRecorded ? { startRecorded: true } : {}),
    } satisfies OpenSuffixPendingToolCall;
    return {
      calls,
      log,
      resume: (
        decision: string | undefined,
        message?: unknown,
        refusal?: unknown,
        messageBy?: string,
      ) =>
        resultItemForOpenSuffixMember({
          agent,
          row,
          trigger: {
            type: "user.approvalDecision",
            payload: {
              approvalId: row.callId,
              decision,
              message,
              ...(refusal !== undefined ? { refusal } : {}),
              ...(messageBy ? { messageBy } : {}),
            },
          },
          humanInputResume: null,
          recordStart: async () => {
            log.push("start recorded");
            return (await input.recordStart?.()) ?? { accepted: true, started: true };
          },
        }),
    };
  }

  function finished(result: Awaited<ReturnType<typeof resultItemForOpenSuffixMember>>) {
    if (!("resultItem" in result)) throw new Error("expected a finished call");
    return result;
  }

  function expectPairedResult(
    outcome: Awaited<ReturnType<typeof resultItemForOpenSuffixMember>>,
    output: string,
    eventOutput: unknown = output,
  ) {
    const result = finished(outcome);
    expect(result.eventOutput).toEqual(eventOutput);
    expect(result.resultItem).toMatchObject({
      type: "function_call_result",
      callId: "call_proposed_title",
      name: "change_article_title",
      output: { type: "text", text: output },
    });
  }

  function expectInterruptedResult(
    outcome: Awaited<ReturnType<typeof resultItemForOpenSuffixMember>>,
    reason: string,
  ) {
    const result = finished(outcome);
    expect(result.eventOutput).toBe(reason);
    expect(result.resultItem).toEqual(
      interruptedToolCallResult({
        callType: "function_call",
        callId: "call_proposed_title",
        callItem: { name: "change_article_title" },
        reason,
      }),
    );
    expect(result.resultItem.status).toBe("incomplete");
  }

  const question = {
    server: "Files",
    round: 1,
    requests: [{ id: "ok", message: "Go?", requestedSchema: { type: "object", properties: {} } }],
    requestState: "one",
  };

  test("a start is recorded right before the tool runs, and only when it runs", async () => {
    const approved = fixture();
    await approved.resume("approve");
    expect(approved.log).toEqual(["start recorded", "ran"]);
    const declined = fixture({ question });
    await declined.resume("reject");
    expect(declined.log).toEqual(["start recorded", "ran"]);
    const refused = fixture();
    await refused.resume("reject");
    expect(refused.log).toEqual([]);
    // Its tool only returns what the person did, so it may be read again.
    const handedOver = fixture({ kind: "interaction_intervention" });
    await handedOver.resume("approve");
    expect(handedOver.log).toEqual(["ran"]);
    // Nothing starts when the tool is gone, so nothing says that it did.
    const missing = fixture({ toolName: "removed_tool" });
    expect(finished(await missing.resume("approve")).eventOutput).toMatchObject({ isError: true });
    expect(missing.log).toEqual([]);
  });

  test("a start that is not granted runs nothing", async () => {
    const replaced = fixture({ recordStart: async () => ({ accepted: false, started: false }) });
    expect(await replaced.resume("approve")).toEqual({ cancelled: true });
    const startedBefore = fixture({
      recordStart: async () => ({ accepted: true, started: false }),
    });
    expect(finished(await startedBefore.resume("approve")).recovery).toMatchObject({
      outcome: "unknown",
    });
    // An error says nothing about the call, so it is not the call's result.
    const lost = fixture({
      recordStart: async () => {
        throw new Error("connection lost");
      },
    });
    await expect(lost.resume("approve")).rejects.toThrow("connection lost");
    expect([...replaced.calls, ...startedBefore.calls, ...lost.calls]).toEqual([]);
  });

  test("a call whose tool is gone says it was not run only when no attempt started it", async () => {
    const eventText = async (each: ReturnType<typeof fixture>, decision: string) => {
      const result = finished(await each.resume(decision));
      return { text: JSON.stringify(result), recovery: result.recovery };
    };
    const never = await eventText(fixture({ toolName: "removed_tool" }), "approve");
    expect(never.text).toContain("This call was not run, so nothing was sent or changed.");
    const startedBefore = await eventText(
      fixture({
        toolName: "removed_tool",
        startRecorded: true,
        recordStart: async () => ({ accepted: true, started: false }),
      }),
      "approve",
    );
    expect(startedBefore.text).not.toContain("This call was not run");
    expect(startedBefore.recovery).toMatchObject({ outcome: "unknown" });
    // The record proves the provider was never reached, so nothing happened.
    const neverBegan = await eventText(
      fixture({ toolName: "removed_tool", startRecorded: true }),
      "approve",
    );
    expect(neverBegan.text).toContain("This call was not run");
    // Its server ran up to a question: only its end is certain.
    for (const decision of ["approve", "reject"]) {
      const asked = await eventText(fixture({ toolName: "removed_tool", question }), decision);
      expect(asked.text).toContain("This call could not continue.");
      expect(asked.text).not.toContain("This call was not run");
    }
    const replaced = fixture({
      toolName: "removed_tool",
      startRecorded: true,
      recordStart: async () => ({ accepted: false, started: false }),
    });
    expect(await replaced.resume("approve")).toEqual({ cancelled: true });
  });

  test("explicit ordinary rejection states only that this proposed call was not executed", async () => {
    const { resume, calls } = fixture();
    expectPairedResult(await resume("reject"), rejectedDefault);
    expect(calls).toEqual([]);
  });

  test("preserves a nonempty custom rejection reason byte-for-byte", async () => {
    const { resume, calls } = fixture();
    const reason = "  Keep the original title.\nAnother call may already have run.  ";
    expectInterruptedResult(await resume("reject", reason), reason);
    expect(calls).toEqual([]);
  });

  test("a person's own words read as theirs, and the call as not executed", async () => {
    const { resume, calls } = fixture();
    expectPairedResult(
      await resume("reject", " Say Thursday instead. ", undefined, "person"),
      "This tool call was not executed. The person declined it and said: Say Thursday instead.",
    );
    expect(calls).toEqual([]);
  });

  for (const message of ["", " \n\t ", null, 42]) {
    test(`ordinary rejection retains the default fallback for ${JSON.stringify(message)}`, async () => {
      const { resume, calls } = fixture();
      expectPairedResult(await resume("reject", message), rejectedDefault);
      expect(calls).toEqual([]);
    });
  }

  test("intervention rejection remains conservative about prior execution", async () => {
    const { resume, calls } = fixture({ kind: "interaction_intervention" });
    expectInterruptedResult(await resume("reject"), originalDefault);
    expect(calls).toEqual([]);
  });

  test("intervention custom reason remains unchanged", async () => {
    const { resume, calls } = fixture({ kind: "interaction_intervention" });
    const reason = "Stop the interaction; prior actions are not rolled back.";
    expectInterruptedResult(await resume("reject", reason), reason);
    expect(calls).toEqual([]);
  });

  test("an intervention refused at its pause reads as that refusal, not an interruption", async () => {
    const { resume, calls } = fixture({ kind: "interaction_intervention" });
    const refusal =
      "Nothing was requested: browser tab T1 was not found. Observe the tab or window again, then call interaction_request_human again if a person still needs to act there.";
    expectPairedResult(await resume("reject", undefined, refusal), refusal);
    expect(calls).toEqual([]);
  });

  test("only an interaction intervention reads a pause refusal", async () => {
    const { resume, calls } = fixture();
    expectPairedResult(
      await resume("reject", undefined, "Nothing was requested."),
      rejectedDefault,
    );
    expect(calls).toEqual([]);
  });

  for (const decision of [undefined, "unknown"]) {
    test(`non-approve ambiguity ${String(decision)} retains the conservative default`, async () => {
      const { resume, calls } = fixture();
      expectInterruptedResult(await resume(decision), originalDefault);
      expect(calls).toEqual([]);
    });
  }

  test("approved success invokes once and preserves the actual result", async () => {
    const output = "Title changed successfully. Revision 1.";
    const { resume, calls } = fixture({ output });
    expectPairedResult(await resume("approve"), output);
    expect(calls).toEqual([{ title: "Proposed title" }]);
  });

  test("approved unknown outcome is not rewritten as rejection or nonexecution", async () => {
    const error = new Error("Tool execution outcome is unknown; do not replay this call.");
    const { resume, calls } = fixture({ error });
    expectPairedResult(await resume("approve"), error.message, {
      isError: true,
      content: [{ type: "text", text: error.message }],
    });
    expect(calls).toEqual([{ title: "Proposed title" }]);
  });
});
