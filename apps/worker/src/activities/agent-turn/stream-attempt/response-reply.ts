import { type ReplyItemsAroundCall, replyItemsAroundCall } from "@opengeni/db";
import { normalizeProtocolJsonValue } from "@opengeni/runtime";
import { isReplyItem } from "../history-sink";

type ReplyItem = Record<string, unknown>;
type Call = { callType: string; callId: string };

/** What the SDK reports as the final message when the host hands a run over: nothing the model wrote. */
function isEmptyMessage({ type, content }: ReplyItem): boolean {
  return (
    type === "message" &&
    Array.isArray(content) &&
    content.every((part: { text?: unknown }) => part.text === "")
  );
}

/**
 * One model response in the order it was written, until its tools have settled:
 * its calls, and the items around them for their receipts (see
 * `ReplyItemsAroundCall`).
 */
export class ResponseReply {
  private calls: Call[] = [];
  /** The items before each call, then those behind the last one. */
  private segments: ReplyItem[][] = [[]];

  clear(): void {
    this.calls = [];
    this.segments = [[]];
  }

  /**
   * Takes the next item of the response; anything else the SDK reports is
   * skipped. Returns the earlier call whose stored receipt no longer holds what
   * `around` tells, if any. An empty message alone isn't worth a write.
   */
  add(event: unknown, call: Call | null): Call | null {
    const last = this.calls.at(-1) ?? null;
    const segment = this.segments.at(-1)!;
    if (call) {
      this.calls.push(call);
      this.segments.push([]);
      return segment.length > 0 ? last : null;
    }
    const { type, item } = event as { type?: unknown; item?: unknown };
    if (type !== "run_item_stream_event") return null;
    if (isReplyItem(item)) {
      const { rawItem } = item as { rawItem: ReplyItem };
      segment.push(normalizeProtocolJsonValue(rawItem, '$["item"]["rawItem"]'));
      return isEmptyMessage(rawItem) ? null : last;
    }
    if ((item as { type?: unknown } | undefined)?.type !== "tool_call_item") return null;
    // A call without a receipt never reaches history, and a provider refuses
    // the reasoning that led to it alone.
    const { length } = segment;
    while (segment.at(-1)?.type === "reasoning") segment.pop();
    return segment.length === length ? null : last;
  }

  /** What the call's receipt stores, from the items added so far. */
  around(call: Call): ReplyItemsAroundCall {
    const at = this.calls.findIndex(({ callId }) => callId === call.callId);
    if (at < 0) return [];
    const isLast = at === this.calls.length - 1;
    return replyItemsAroundCall(call, this.segments[at]!, isLast ? this.segments[at + 1]! : []);
  }
}
