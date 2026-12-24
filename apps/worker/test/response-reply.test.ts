import { expect, test } from "bun:test";
import { pendingToolCallFromSdkEvent } from "../src/activities/agent-turn/history";
import { ResponseReply } from "../src/activities/agent-turn/stream-attempt/response-reply";

const event = (type: string, rawItem: Record<string, unknown>) => ({
  type: "run_item_stream_event",
  item: { type, rawItem },
});
const reasoning = { type: "reasoning", content: [], providerData: { signature: "sealed" } };
const message = (text: string) => ({
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text }],
});
const call = (callId: string) => ({
  type: "function_call",
  callId,
  name: "effect",
  arguments: "{}",
});

function reply(...events: unknown[]) {
  const read = new ResponseReply();
  for (const item of events) read.add(item, pendingToolCallFromSdkEvent(item as never));
  return (callId: string) => read.around({ callType: "function_call", callId });
}

test("each call carries the items before it, and the last one those behind it", () => {
  const around = reply(
    event("reasoning_item", reasoning),
    event("message_output_item", message("Looking.")),
    event("tool_call_item", call("a")),
    event("tool_call_item", call("b")),
    event("message_output_item", message("And there.")),
    event("tool_call_item", call("c")),
    event("message_output_item", message("That is all.")),
  );
  expect(around("a")).toEqual([reasoning, message("Looking.")]);
  expect(around("b")).toEqual([]);
  expect(around("c")).toEqual([
    message("And there."),
    { type: "function_call", callId: "c" },
    message("That is all."),
  ]);
  expect(around("another response's")).toEqual([]);
});

test("a search the provider ran is part of the reply; raw events and results are not", () => {
  const search = { type: "hosted_tool_call", name: "web_search_call", status: "completed" };
  const around = reply(
    { type: "raw_model_stream_event", data: { type: "output_text_delta", delta: "Look" } },
    event("tool_call_item", search),
    event("tool_call_output_item", { type: "function_call_result", callId: "earlier" }),
    event("tool_call_item", call("a")),
  );
  expect(around("a")).toEqual([search]);
});

test("reasoning that led to a call without a receipt is left out with it", () => {
  const around = reply(
    event("message_output_item", message("Asking the server.")),
    event("reasoning_item", reasoning),
    event("tool_call_item", { type: "hosted_tool_call", name: "mcp_approval_request" }),
    event("tool_call_item", call("a")),
  );
  expect(around("a")).toEqual([message("Asking the server.")]);
});

test("a new response starts empty", () => {
  const read = new ResponseReply();
  read.add(event("message_output_item", message("Looking.")), null);
  read.clear();
  read.add(event("tool_call_item", call("a")), { callId: "a" });
  expect(read.around({ callType: "function_call", callId: "a" })).toEqual([]);
});
