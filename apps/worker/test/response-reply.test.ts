import { expect, test } from "bun:test";
import { canonicalizePersistedHistoryItem } from "@opengeni/codex";
import type { GeneratedImageReceipt } from "@opengeni/contracts";
import {
  historyRowsToAppend,
  pendingToolCallFromSdkEvent,
} from "../src/activities/agent-turn/history";
import { ResponseReply } from "../src/activities/agent-turn/stream-attempt/response-reply";
import {
  compactGeneratedImageHistory,
  compactGeneratedImageSdkEvent,
} from "../src/activities/generated-images";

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
  read.add(event("tool_call_item", call("a")), { callType: "function_call", callId: "a" });
  expect(read.around({ callType: "function_call", callId: "a" })).toEqual([]);
});

test("each item tells which earlier call's receipt it changes", () => {
  const read = new ResponseReply();
  const add = (item: unknown) =>
    read.add(item, pendingToolCallFromSdkEvent(item as never))?.callId ?? null;
  expect(add(event("message_output_item", message("Looking.")))).toBe(null);
  expect(add(event("tool_call_item", call("a")))).toBe(null);
  expect(add(event("tool_call_item", call("b")))).toBe(null);
  expect(add(event("reasoning_item", reasoning))).toBe("b");
  // The reasoning goes with a call that has no receipt.
  expect(add(event("tool_call_item", { type: "hosted_tool_call", name: "mcp" }))).toBe("b");
  expect(add(event("tool_call_output_item", { type: "function_call_result" }))).toBe(null);
  expect(add(event("message_output_item", message("And there.")))).toBe("b");
  // What stood behind b now stands before c.
  expect(add(event("tool_call_item", call("c")))).toBe("b");
  expect(read.around({ callType: "function_call", callId: "b" })).toEqual([]);
  // The empty final message of a run that is handed over isn't worth a write.
  expect(add(event("message_output_item", message("")))).toBe(null);
  expect(add(event("message_output_item", message("All of it.")))).toBe("c");
});

// Ending a turn skips the reply items a checkpoint has already stored, and
// recognises them by content. Both writers must therefore give an item one form.
const image = {
  generated: { artifact: { artifactId: "kept" } } as unknown as GeneratedImageReceipt,
  item: {
    type: "hosted_tool_call",
    id: "ig_1",
    name: "image_generation_call",
    status: "completed",
    output: "aW1hZ2U=",
    providerData: { type: "image_generation_call", result: "aW1hZ2U=", size: undefined },
  },
};
test.each([
  [
    "reasoning with a status",
    "reasoning_item",
    { ...reasoning, id: "rs_1", providerData: { encrypted_content: "x", status: "completed" } },
  ],
  ["text", "message_output_item", { ...message("Looking."), id: "msg_1", status: "completed" }],
  ["text that was cut off", "message_output_item", { ...message("Loo"), status: "incomplete" }],
  ["a text above every tool output limit", "message_output_item", message("word ".repeat(60_000))],
  [
    "a search with its results",
    "tool_call_item",
    {
      type: "hosted_tool_call",
      name: "file_search_call",
      status: "completed",
      output: "found ".repeat(60_000),
    },
  ],
  ["a generated image", "tool_call_item", image.item],
])("a call's receipt keeps %s as a checkpoint stores it", (_name, type, rawItem) => {
  const received =
    rawItem === image.item
      ? compactGeneratedImageSdkEvent(event(type, rawItem), image.generated)
      : event(type, rawItem);
  const [kept] = reply(received, event("tool_call_item", call("a")))("a");
  const checkpoint = historyRowsToAppend(
    compactGeneratedImageHistory([rawItem], new Map([["ig_1", image.generated]])),
    0,
    0,
    1_000,
  );
  const stored = checkpoint.rows.map((row) => canonicalizePersistedHistoryItem(row.item, 1_000));
  expect(stored).toStrictEqual([canonicalizePersistedHistoryItem(kept!)]);
  expect(JSON.stringify(stored)).not.toContain("aW1hZ2U=");
});
