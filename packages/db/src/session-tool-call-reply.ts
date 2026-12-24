import { canonicalizePersistedHistoryItem } from "@opengeni/codex";

type Item = Record<string, unknown>;

/**
 * What a model reply holds beside its calls (reasoning, text and calls the
 * provider settled itself), as each call's receipt stores it: the items that
 * stand before the call and after the previous one. The reply's last call also
 * stores the items behind it, after an entry that marks its own place.
 *
 * The reply reaches history only with its tools' results. A turn that ends
 * before that writes it from its receipts, so the next request has all of it.
 */
export type ReplyItemsAroundCall = Item[];

type Call = { callType: string; callId: string };

export function replyItemsAroundCall(
  call: Call,
  before: readonly Item[],
  after: readonly Item[],
): ReplyItemsAroundCall {
  return after.length === 0
    ? [...before]
    : [...before, { type: call.callType, callId: call.callId }, ...after];
}

/** The stored items on each side of the call, in the form history keeps. */
function splitAroundCall(stored: ReplyItemsAroundCall, call: Call): [Item[], Item[]] {
  const at = stored.findIndex((item) => item.type === call.callType && item.callId === call.callId);
  const canonical = (items: Item[]) => items.map((item) => canonicalizePersistedHistoryItem(item));
  return at < 0
    ? [canonical(stored), []]
    : [canonical(stored.slice(0, at)), canonical(stored.slice(at + 1))];
}

/**
 * The history items that close one call of a reply: what the reply holds
 * around it, and the call itself when it can be written. A provider refuses
 * reasoning without the call it led to, so that goes with a call left out.
 * `alreadyInHistory` tells whether an item was stored before the turn ended.
 */
export function closedReplyItems(
  stored: ReplyItemsAroundCall,
  call: Call & { item: Item | null },
  alreadyInHistory: (item: Item) => boolean,
): Item[] {
  const [before, after] = splitAroundCall(stored, call);
  if (!call.item) while (before.at(-1)?.type === "reasoning") before.pop();
  return [
    ...before.filter((item) => !alreadyInHistory(item)),
    ...(call.item ? [call.item] : []),
    ...after.filter((item) => !alreadyInHistory(item)),
  ];
}

/** Structural equality of two JSON values, whatever the order of their keys. */
export function jsonValuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object")
    return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => jsonValuesEqual(value, right[index]))
    );
  }
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.hasOwn(right, key) && jsonValuesEqual((left as Item)[key], (right as Item)[key]),
    )
  );
}
