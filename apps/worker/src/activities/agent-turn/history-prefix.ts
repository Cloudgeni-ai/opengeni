import { boundModelToolOutputItem } from "@opengeni/codex";
import { normalizeProtocolJsonValue, repairHistoryProtocolItems } from "@opengeni/runtime";

/**
 * An item's durable identity: its canonical JSON tree (protocol-normalized,
 * keys sorted). The tree is built afresh for every item and shares only
 * immutable primitives with the input, so a retained identity cannot change
 * when the item it was taken from is later changed or replaced. Two
 * identities are equal exactly when their `JSON.stringify` forms are equal,
 * which compares by structure without serializing or hashing the whole history
 * on every model call.
 *
 * Retained trees hold new object and array shells but reuse the item's own
 * strings, so they cost roughly the history's structure, not its text (about
 * 24 KB for a 466 KB history, against 14 KB for per-item SHA-256 digests).
 * Strings the identity rewrites (a truncated tool output, a converted value)
 * are its own copies.
 */
export type HistoryPrefixKey = unknown;

/** The identity built for one item object, and what must still hold to reuse it. */
type BuiltIdentity = {
  readonly identity: HistoryPrefixKey;
  /** Canonical tree of the item before its tool output was bounded. */
  readonly source: unknown;
  readonly truncationTokens: number | undefined;
};

/** An item that is saved already is no longer the same at its place. */
export class SavedHistoryChangedError extends Error {
  readonly itemType: string;

  constructor(
    readonly position: number,
    item: Record<string, unknown> | undefined,
  ) {
    // No content in diagnostics: this may include private user/tool data.
    super(
      `Conversation history durable prefix changed at item ${position}; refusing to skip unsaved work`,
    );
    this.name = "SavedHistoryChangedError";
    this.itemType = typeof item?.type === "string" ? item.type : "missing";
  }
}

/**
 * A position is an append cursor only while the items before it stay identical.
 *
 * Each `verify` takes the identity of every item of the current history (as
 * its stored row would be written) and compares the durable prefix structurally
 * with the identities retained since the last `seed`.
 *
 * A long turn verifies its history several times per model call, and the run
 * keeps the same item objects. An identity is therefore built once
 * per item object and reused while the object still matches it in place, a
 * comparison that builds nothing. An object that changed in any way, or a new
 * object, gets its identity built again, so the decision is always the one a
 * full rebuild gives.
 *
 * The identities `identify` returns join the retained ones on `acknowledge`, so
 * they keep referencing the live history's strings.
 */
export class HistoryPrefixGuard {
  private persisted: HistoryPrefixKey[] = [];
  private readonly built = new WeakMap<Record<string, unknown>, BuiltIdentity>();

  seed(items: Array<Record<string, unknown>>, count: number, truncationTokens: number) {
    const keys = this.identify(repairHistoryProtocolItems(items), truncationTokens);
    if (keys.length < count)
      throw new Error("Conversation history seed is shorter than its durable prefix");
    this.persisted = keys.slice(0, count);
  }

  /** Throws when an item that is saved already is no longer the same at its place. */
  verify(items: ReadonlyArray<Record<string, unknown>>, truncationTokens: number): void {
    const repaired = repairHistoryProtocolItems(items);
    const keys = this.identify(repaired, truncationTokens);
    for (let i = 0; i < this.persisted.length; i++) {
      if (i >= keys.length || !sameCanonicalJson(keys[i], this.persisted[i])) {
        throw new SavedHistoryChangedError(i, repaired[i]);
      }
    }
  }

  /** The identities of items about to be saved, for `acknowledge` once they are. */
  identify(
    items: ReadonlyArray<Record<string, unknown>>,
    truncationTokens: number,
  ): HistoryPrefixKey[] {
    return items.map((item) => this.identity(item, truncationTokens));
  }

  acknowledge(saved: HistoryPrefixKey[]) {
    this.persisted.push(...saved);
  }

  private identity(
    item: Record<string, unknown>,
    truncationTokens: number | undefined,
  ): HistoryPrefixKey {
    const built = this.built.get(item);
    if (built && built.truncationTokens === truncationTokens && isUnchangedItem(item, built.source))
      return built.identity;
    const bounded = boundModelToolOutputItem(item, truncationTokens);
    const identity = canonical(bounded);
    this.built.set(item, {
      identity,
      source: bounded === item ? identity : canonical(item),
      truncationTokens,
    });
    return identity;
  }
}

function canonical(item: Record<string, unknown>): unknown {
  return sorted(normalizeProtocolJsonValue(item, "$", REQUEST_MARKS_OMITTED));
}

/**
 * True only when `item` is plain JSON data whose canonical tree is `source`.
 * False means "not certain": the caller then builds the identity and compares.
 * Values are what counts, so a property that became an accessor returning the
 * same value, or keys that changed order in place, leave an item unchanged.
 */
function isUnchangedItem(item: Record<string, unknown>, source: unknown): boolean {
  try {
    return isUnchanged(item, source);
  } catch {
    // A hook threw while the item was read; normalization knows what to do.
    return false;
  }
}

function isUnchanged(live: unknown, kept: unknown): boolean {
  if (live === kept) return true;
  if (typeof live !== "object" || live === null || typeof kept !== "object" || kept === null)
    return false;
  if (Array.isArray(kept)) {
    if (!Array.isArray(live) || live.length !== kept.length) return false;
    for (let i = 0; i < kept.length; i++) if (!isUnchanged(live[i], kept[i])) return false;
    return true;
  }
  const prototype = Object.getPrototypeOf(live);
  // Arrays, class instances and objects with their own JSON form are converted.
  if (prototype !== Object.prototype && prototype !== null) return false;
  if (Object.hasOwn(live, "toJSON")) return false;
  let fields = 0;
  for (const key of Object.keys(live)) {
    const value = (live as Record<string, unknown>)[key];
    // Absent from JSON, like the symbol keys Object.keys leaves out.
    if (value === undefined) continue;
    if (!Object.hasOwn(kept, key)) return false;
    if (!isUnchanged(value, (kept as Record<string, unknown>)[key])) return false;
    fields += 1;
  }
  return fields === Object.keys(kept).length;
}

/**
 * An item's identity is its stored JSON form. Provider projection marks some
 * turn-input items with request-local symbol keys (for example how a Claude
 * web search is projected for another transport); they are never stored or
 * sent, so they are not part of the item's durable identity. Any other value
 * JSON cannot carry is converted exactly as history persistence converts and
 * logs it, so the identity matches the stored row without a second log line.
 */
const REQUEST_MARKS_OMITTED = { onAdjustment: () => undefined } as const;

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, sorted(entry)]),
    );
  }
  return value;
}

/**
 * `JSON.stringify(left) === JSON.stringify(right)` for canonical trees, without
 * serializing. Canonical trees are protocol-normalized JSON (plain objects and
 * arrays, strings, booleans, null, finite numbers), where serialization is
 * injective: equal output means the same key sequence at every object and the
 * same value at every position. `0 === -0` matches their shared "0" form.
 */
export function sameCanonicalJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  const leftObject = typeof left === "object" && left !== null;
  const rightObject = typeof right === "object" && right !== null;
  // Normalized trees hold only finite numbers, so distinct primitives always
  // differ; printing them keeps the rule exact for any primitive JSON would
  // print alike (a non-finite number and null).
  if (!leftObject || !rightObject)
    return !leftObject && !rightObject && JSON.stringify(left) === JSON.stringify(right);
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) if (!sameCanonicalJson(left[i], right[i])) return false;
    return true;
  }
  if (Array.isArray(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (let i = 0; i < leftKeys.length; i++) {
    const key = leftKeys[i]!;
    if (key !== rightKeys[i]) return false;
    if (
      !sameCanonicalJson(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key],
      )
    )
      return false;
  }
  return true;
}
