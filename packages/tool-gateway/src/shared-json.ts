import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

/**
 * One object per process for equal JSON.
 *
 * Every running turn holds the definitions of all its tools: hundreds of
 * them, a few megabytes. Nearly all turns have the same tools, but each one
 * lists them itself and parses its own copy. `sharedJson` hands every caller
 * of the same JSON text the same deeply frozen object instead.
 *
 * It is found only by the exact text, so a caller never receives anything it
 * did not already have. The table keeps nothing alive: an object leaves when
 * the last turn or cached list that holds it is gone.
 */
const copies = new Map<string, WeakRef<object>>();
const keys = new WeakMap<object, string>();

/**
 * The JSON text of a frozen object, described without keeping it. Writing a
 * frozen object out as JSON takes Bun about four times as long as an ordinary
 * one, and every turn needs these numbers for every tool.
 */
export type KnownJsonText = {
  /** Length in UTF-16 code units. */
  readonly length: number;
  /** Those of them outside ASCII. */
  readonly nonAscii: number;
  /** UTF-8 size. */
  readonly bytes: number;
  /** `jsonTextDigest` of the text; absent when it was never in one piece. */
  readonly digest?: string;
};
/** Shared objects, and the objects directly inside them. */
const texts = new WeakMap<object, KnownJsonText>();
const collected = new FinalizationRegistry<string>((key) => {
  // The same JSON may have come back as a new object in the meantime.
  if (copies.get(key)?.deref() === undefined) copies.delete(key);
});

/**
 * The process's own object for this JSON, with its keys in the same order.
 * A value JSON would drop or change is returned as it came.
 */
export function sharedJson<Value>(value: Value): Value {
  if (typeof value !== "object" || value === null || keys.has(value)) return value;
  let text: string;
  try {
    if (!isJson(value)) return value;
    text = JSON.stringify(value);
  } catch {
    // Nested too deeply to walk; its reader decides what to do with it.
    return value;
  }
  const key = jsonTextDigest(text);
  // Parsed from the text, so nothing the caller still holds is shared.
  return shared(key, () => JSON.parse(text) as Value & object, text);
}

/**
 * What `make` derives from a shared object, made once for as long as someone
 * holds the result. `recipe` names everything the result depends on besides
 * the source. Derived anew, and the caller's own, when the source isn't shared.
 */
export function sharedJsonFrom<Result extends object>(
  source: object,
  recipe: string,
  make: () => Result,
): Result {
  const key = keys.get(source);
  return key === undefined ? make() : shared(`${key} ${recipe}`, make);
}

/** How many objects the table holds, let go but not yet cleared ones included. */
export function sharedJsonCount(): number {
  return copies.size;
}

/** Whether `sharedJson` or `sharedJsonFrom` gave this object out. */
export function isSharedJson(value: unknown): boolean {
  return typeof value === "object" && value !== null && keys.has(value);
}

/** `text` is the result's JSON, when `key` is its digest. */
function shared<Value extends object>(key: string, make: () => Value, text?: string): Value {
  const known = copies.get(key)?.deref();
  if (known !== undefined) return known as Value;
  const value = make();
  // A result that is itself shared keeps its own key.
  if (keys.has(value)) return value;
  // Described while its new parts are still quick to write out.
  const parts = new Map<object, KnownJsonText>();
  const described = isPlainObject(value) ? describeObject(value, parts) : undefined;
  // A part whose text is known was frozen before.
  for (const child of Object.values(value)) if (!knownJsonText(child)) deepFreeze(child);
  Object.freeze(value);
  for (const [part, partText] of parts) texts.set(part, partText);
  if (text !== undefined) texts.set(value, { ...describeText(text), digest: key });
  else if (described) texts.set(value, described);
  keys.set(value, key);
  copies.set(key, new WeakRef(value));
  collected.register(value, key);
  return value;
}

/** The text of a shared object, or of an object directly inside one; undefined for any other value. */
export function knownJsonText(value: unknown): KnownJsonText | undefined {
  return typeof value === "object" && value !== null ? texts.get(value) : undefined;
}

export function jsonTextDigest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("base64");
}

/**
 * UTF-8 size of `JSON.stringify(value)`, or of `null` where that gives none,
 * without writing shared objects out. Throws what `JSON.stringify` throws.
 */
export function jsonTextBytes(value: unknown): number {
  const known = knownJsonText(value);
  if (known) return known.bytes;
  if (Array.isArray(value) && value.every(isSharedJson)) {
    let bytes = 2 + Math.max(0, value.length - 1);
    for (const item of value) bytes += jsonTextBytes(item);
    return bytes;
  }
  return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
}

/** The text of this object from the texts of its fields, or undefined when it isn't plain JSON. */
function describeObject(
  value: Record<string, unknown>,
  parts: Map<object, KnownJsonText>,
): KnownJsonText | undefined {
  const fields = Object.entries(value);
  const punctuation = 2 + Math.max(0, fields.length - 1) + fields.length;
  let length = punctuation;
  let bytes = punctuation;
  let nonAscii = 0;
  for (const [name, child] of fields) {
    let part = knownJsonText(child);
    if (!part) {
      if (!isJson(child)) return undefined;
      const text = JSON.stringify(child);
      part = describeText(text);
      if (typeof child === "object" && child !== null)
        parts.set(child, (part = { ...part, digest: jsonTextDigest(text) }));
    }
    for (const text of [describeText(JSON.stringify(name)), part]) {
      length += text.length;
      bytes += text.bytes;
      nonAscii += text.nonAscii;
    }
  }
  return { length, bytes, nonAscii };
}

function describeText(text: string): KnownJsonText {
  const { length } = text;
  const bytes = Buffer.byteLength(text, "utf8");
  let nonAscii = 0;
  if (bytes !== length)
    for (let index = 0; index < length; index += 1)
      if (text.charCodeAt(index) > 0x7f) nonAscii += 1;
  return { length, bytes, nonAscii };
}

/** Whether JSON carries this value unchanged. */
export function isJson(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) {
    // By index: `every` would skip the holes of a sparse array.
    for (let index = 0; index < value.length; index += 1) if (!isJson(value[index])) return false;
    return true;
  }
  return isPlainObject(value) && Object.values(value).every(isJson);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function deepFreeze<Value>(value: Value): Value {
  if (value === null || typeof value !== "object") return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
