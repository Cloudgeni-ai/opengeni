import { type ReplyItemsAroundCall, replyItemsAroundCall } from "@opengeni/db";
import { normalizeProtocolJsonValue } from "@opengeni/runtime";
import { isReplyItem } from "../history-sink";

type ReplyItem = Record<string, unknown>;

/**
 * One model response in the order it was written, until its tools have settled:
 * its calls, and the items around them for their receipts (see
 * `ReplyItemsAroundCall`).
 */
export class ResponseReply {
  private callIds: string[] = [];
  /** The items before each call, then those behind the last one. */
  private segments: ReplyItem[][] = [[]];

  clear(): void {
    this.callIds = [];
    this.segments = [[]];
  }

  /** Takes the next item of the response; anything else the SDK reports is skipped. */
  add(event: unknown, call: { callId: string } | null): void {
    if (call) {
      this.callIds.push(call.callId);
      this.segments.push([]);
      return;
    }
    const { type, item } = event as { type?: unknown; item?: unknown };
    if (type !== "run_item_stream_event") return;
    const segment = this.segments.at(-1)!;
    if (isReplyItem(item)) {
      const { rawItem } = item as { rawItem: ReplyItem };
      segment.push(normalizeProtocolJsonValue(rawItem, '$["item"]["rawItem"]'));
    } else if ((item as { type?: unknown } | undefined)?.type === "tool_call_item") {
      // A call without a receipt never reaches history, and a provider refuses
      // the reasoning that led to it alone.
      while (segment.at(-1)?.type === "reasoning") segment.pop();
    }
  }

  /** What the call's receipt stores, from the items added so far. */
  around(call: { callType: string; callId: string }): ReplyItemsAroundCall {
    const at = this.callIds.indexOf(call.callId);
    if (at < 0) return [];
    const isLast = at === this.callIds.length - 1;
    return replyItemsAroundCall(call, this.segments[at]!, isLast ? this.segments[at + 1]! : []);
  }
}
