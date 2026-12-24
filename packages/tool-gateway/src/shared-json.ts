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
  const key = createHash("sha256").update(text, "utf8").digest("base64");
  // Parsed from the text, so nothing the caller still holds is shared.
  return shared(key, () => JSON.parse(text) as Value & object);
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

/** Whether `sharedJson` or `sharedJsonFrom` gave this object out. */
export function isSharedJson(value: unknown): boolean {
  return typeof value === "object" && value !== null && keys.has(value);
}

function shared<Value extends object>(key: string, make: () => Value): Value {
  const known = copies.get(key)?.deref();
  if (known !== undefined) return known as Value;
  const value = make();
  // A result that is itself shared keeps its own key.
  if (keys.has(value)) return value;
  deepFreeze(value);
  keys.set(value, key);
  copies.set(key, new WeakRef(value));
  collected.register(value, key);
  return value;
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
