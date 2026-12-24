import { expect, test } from "bun:test";
import { Agent, tool } from "@openai/agents";
import { Runner } from "../../../packages/runtime/test/support/agent-loop";
import { ScriptedModel, assistantMessage, functionCall } from "@opengeni/testing/scripted-model";
import {
  createModelCallAdmission,
  createResponseItemBundle,
  repeatsTerminalResponse,
  responseSettlementOverlaps,
  settlesAlongsideResponseItems,
} from "../src/activities/agent-turn/model-call-admission";
import { pendingToolCallFromSdkEvent } from "../src/activities/agent-turn/history";

function harness() {
  const controller = new AbortController();
  const admission = createModelCallAdmission({
    signal: controller.signal,
    admit: async () => undefined,
  });
  const executed: string[] = [];
  const agent = new Agent({
    name: "tool-durability",
    model: new ScriptedModel([
      { output: [functionCall("local", {}, "call-a"), functionCall("local", {}, "call-b")] },
      { output: [assistantMessage("done")] },
    ]),
    tools: [
      tool({
        name: "local",
        description: "Offline fixture",
        parameters: {
          type: "object" as const,
          properties: {},
          required: [],
          additionalProperties: false as const,
        },
        strict: false,
        execute: async (_input: unknown, _context: unknown, details: unknown) => {
          executed.push((details as { toolCall: { callId: string } }).toolCall.callId);
          return "ok";
        },
      }),
    ],
  });
  const run = () =>
    new Runner().run(agent, "test", {
      stream: true,
      beforeToolExecution: ({ items }) =>
        admission.awaitToolCallsDurable(
          items.flatMap((item) => {
            const call = pendingToolCallFromSdkEvent({ type: "run_item_stream_event", item });
            return call ? [call.callId] : [];
          }),
        ),
    });
  return { admission, executed, run, controller };
}

test("no tool of a response runs before every call of that response is durable", async () => {
  const { admission, executed, run } = harness();
  const stream = await run();
  const iterator = stream.toStream()[Symbol.asyncIterator]();
  const seen: string[] = [];
  while (true) {
    const next = await iterator.next();
    if (next.done) break;
    const call = pendingToolCallFromSdkEvent(next.value);
    if (!call) continue;
    seen.push(call.callId);
    // Let the producer run as far as it can before this call is durable.
    await Bun.sleep(20);
    expect(executed).toEqual([]);
    admission.toolCallDurable(call.callId);
  }
  await stream.completed;
  expect(seen).toEqual(["call-a", "call-b"]);
  expect(executed.sort()).toEqual(["call-a", "call-b"]);
  admission.close();
});

test("a consumer failure before a call is durable fails the run without running any tool", async () => {
  const { admission, executed, run } = harness();
  const stream = await run();
  void stream.completed.catch(() => undefined);
  const iterator = stream.toStream()[Symbol.asyncIterator]();
  while (true) {
    const next = await iterator.next();
    if (next.done) break;
    if (pendingToolCallFromSdkEvent(next.value)) {
      admission.fail(new Error("event append fenced"));
      break;
    }
  }
  await expect(stream.completed).rejects.toThrow("event append fenced");
  expect(executed).toEqual([]);
});

test("durability may be reported before the producer asks, and a closed consumer releases a waiting producer", async () => {
  const controller = new AbortController();
  const admission = createModelCallAdmission({
    signal: controller.signal,
    admit: async () => undefined,
  });
  admission.toolCallDurable("early");
  await admission.awaitToolCallsDurable(["early"]);
  await admission.awaitToolCallsDurable([]);
  const waiting = admission.awaitToolCallsDurable(["never-recorded"]);
  admission.close();
  await expect(waiting).rejects.toThrow("Model stream closed before tool-call durability");
});

test("only a response's own pre-tool items settle alongside its usage", () => {
  expect(
    settlesAlongsideResponseItems({
      type: "raw_model_stream_event",
      data: { type: "response_done" },
    }),
  ).toBe(true);
  expect(
    settlesAlongsideResponseItems({
      type: "raw_model_stream_event",
      data: { type: "output_text_delta" },
    }),
  ).toBe(false);
  const item = (name: string, rawItem: Record<string, unknown> = { type: "function_call" }) => ({
    type: "run_item_stream_event",
    name,
    item: { rawItem },
  });
  for (const name of [
    "message_output_created",
    "reasoning_item_created",
    "tool_called",
    "tool_search_called",
  ])
    expect(responseSettlementOverlaps(item(name))).toBe(true);
  for (const name of [
    "tool_output",
    "tool_search_output_created",
    "tool_approval_requested",
    "handoff_requested",
  ])
    expect(responseSettlementOverlaps(item(name))).toBe(false);
  // A call the provider settled in the response is one of its items; a hosted
  // call still awaiting a response (an MCP approval request) is not.
  for (const rawItem of [
    { type: "hosted_tool_call", name: "web_search_call", status: "completed" },
    { type: "hosted_tool_call", name: "image_generation_call", status: "completed" },
    { type: "hosted_tool_call", name: "code_interpreter_call", status: "failed" },
  ])
    expect(responseSettlementOverlaps(item("tool_called", rawItem))).toBe(true);
  expect(responseSettlementOverlaps(item("tool_called", { type: "hosted_tool_call" }))).toBe(false);
  expect(
    responseSettlementOverlaps(
      item("tool_called", {
        type: "hosted_tool_call",
        name: "mcp_approval_request",
        status: "in_progress",
      }),
    ),
  ).toBe(false);
  expect(responseSettlementOverlaps({ type: "raw_model_stream_event" })).toBe(false);
});

test("only the provider's own terminal event repeats a response that is settling", () => {
  const raw = (type: string) => ({
    type: "raw_model_stream_event",
    data: { type: "model", event: { type } },
  });
  expect(repeatsTerminalResponse(raw("response.completed"))).toBe(true);
  expect(repeatsTerminalResponse(raw("response.incomplete"))).toBe(true);
  for (const type of ["response.created", "response.failed", "message_stop"])
    expect(repeatsTerminalResponse(raw(type))).toBe(false);
  expect(
    repeatsTerminalResponse({ type: "raw_model_stream_event", data: { type: "response_done" } }),
  ).toBe(false);
  expect(repeatsTerminalResponse({ type: "raw_model_stream_event" })).toBe(false);
  expect(repeatsTerminalResponse({ type: "run_item_stream_event" })).toBe(false);
});

test("a response's items close for its usage commit once every streamed item is read", async () => {
  const call = { type: "tool_call_item", rawItem: { type: "function_call" } };
  const message = { type: "message_output_item", rawItem: { type: "message" } };
  const hosted = { type: "tool_call_item", rawItem: { type: "hosted_tool_call" } };
  const search = {
    type: "tool_call_item",
    rawItem: { type: "hosted_tool_call", name: "web_search_call", status: "completed" },
  };
  const output = { type: "tool_call_output_item", rawItem: { type: "function_call_result" } };
  const closed = (bundle: { closed: Promise<void> }) =>
    Promise.race([bundle.closed.then(() => true), Bun.sleep(5).then(() => false)]);

  // The SDK may report its streamed items before the consumer reads them.
  const early = createResponseItemBundle<string, string>();
  early.streamed([message, call, hosted, output]);
  early.read(message);
  expect(await closed(early)).toBe(false);
  early.read(call);
  // Unsettled hosted calls and outputs are not collected; they end collection
  // on their own.
  expect(await closed(early)).toBe(true);
  expect(early.isOpen()).toBe(false);

  // A call the provider settled is collected with the reply beside it.
  const hostedReply = createResponseItemBundle<string, string>();
  hostedReply.streamed([search, message]);
  hostedReply.read(search);
  expect(await closed(hostedReply)).toBe(false);
  hostedReply.read(message);
  expect(await closed(hostedReply)).toBe(true);
  expect(hostedReply.streamedItems()).toEqual([search, message]);

  // Or after the consumer has read them all.
  const late = createResponseItemBundle<string, string>();
  late.read(call);
  expect(await closed(late)).toBe(false);
  late.streamed([call]);
  expect(await closed(late)).toBe(true);

  // A response with no collected items closes as soon as it is reported.
  const empty = createResponseItemBundle<string, string>();
  empty.streamed([output]);
  expect(await closed(empty)).toBe(true);

  // Any other event, the stream end or a failure closes it early.
  const interrupted = createResponseItemBundle<string, string>();
  interrupted.streamed([call]);
  interrupted.close();
  expect(await closed(interrupted)).toBe(true);
  interrupted.streamed([call]);
  expect(interrupted.isOpen()).toBe(false);
});
