import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  ATTEMPT_TOOL_CATALOG_MAX_ENTRIES,
  ToolGatewayCatalogEntry,
  type ToolGatewayCatalogEntry as ToolGatewayCatalogEntryValue,
} from "@opengeni/contracts";
import { canonicalJsonText, compareCanonicalStrings } from "./canonical-json";

/**
 * Tool definitions, validated once per process.
 *
 * Every turn attempt builds a catalog of a few hundred tools, and nearly all
 * of them are the tools the previous attempts had. Validating, copying,
 * freezing, measuring and digesting them again was the largest part of a
 * turn's own CPU. A definition is therefore looked up by the digest of its
 * exact JSON text. The first time a text is seen it goes through the full
 * contract; after that the same deeply frozen entry is handed out again, with
 * its canonical text and its size beside it.
 *
 * An entry is only a description of a tool. It holds no executor, account or
 * grant: those stay with the definition of each attempt.
 */
type EntryFacts = {
  /** The text `digestCanonicalJson` hashes for this entry. */
  canonicalJson: string;
  /** UTF-8 size of the entry's JSON. */
  jsonBytes: number;
};

/** Facts live exactly as long as the entry, also after the lookup forgot it. */
const facts = new WeakMap<object, EntryFacts>();

/**
 * Counted as JSON: room for nearly two thousand tools of ordinary size, about
 * 27 MB of heap when full. The least recently used ones leave first.
 */
export const KNOWN_CATALOG_ENTRIES_MAX_BYTES = 8 * 1024 * 1024;
/** A single entry larger than this is validated every time instead. */
const KNOWN_CATALOG_ENTRY_MAX_BYTES = KNOWN_CATALOG_ENTRIES_MAX_BYTES / 16;

const entriesByText = new Map<string, ToolGatewayCatalogEntryValue>();
let entriesByTextBytes = 0;

const entryFields = new Set(Object.keys(ToolGatewayCatalogEntry.shape));

/**
 * The catalog entry this input describes. Known from here on: deeply frozen,
 * and shared by every caller that passes the same JSON. The contract accepts
 * a little that isn't JSON (a date in an annotation, say); such an entry is
 * the caller's own, validated every time and never known. Throws the
 * contract's own error for anything it rejects.
 */
export function admitCatalogEntry(input: unknown): ToolGatewayCatalogEntryValue {
  if (typeof input === "object" && input !== null && facts.has(input))
    return input as ToolGatewayCatalogEntryValue;
  // JSON would silently drop or change some values the contract refuses
  // (undefined or NaN inside a schema), so those are judged as they are.
  if (!isEntryJson(input)) return ToolGatewayCatalogEntry.parse(input);
  const text = JSON.stringify(input);
  const key = createHash("sha256").update(text, "utf8").digest("base64");
  const known = entriesByText.get(key);
  if (known) {
    entriesByText.delete(key);
    entriesByText.set(key, known);
    return known;
  }
  // Parsed from the text, so nothing the caller still holds is shared.
  const entry = deepFreeze(ToolGatewayCatalogEntry.parse(JSON.parse(text)));
  const jsonBytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
  facts.set(entry, { canonicalJson: canonicalJsonText(entry), jsonBytes });
  if (jsonBytes <= KNOWN_CATALOG_ENTRY_MAX_BYTES) {
    entriesByText.set(key, entry);
    entriesByTextBytes += jsonBytes;
    for (const [oldestKey, oldest] of entriesByText) {
      if (entriesByTextBytes <= KNOWN_CATALOG_ENTRIES_MAX_BYTES) break;
      entriesByText.delete(oldestKey);
      entriesByTextBytes -= facts.get(oldest)!.jsonBytes;
    }
  }
  return entry;
}

/**
 * The same catalog with known entries, for a reader that keeps many catalogs
 * and changes none. Returned as it came when an entry can't be known, so that
 * the full contract judges it.
 */
export function withKnownCatalogEntries(catalog: unknown): unknown {
  const entries = (catalog as { entries?: unknown } | null | undefined)?.entries;
  if (!Array.isArray(entries) || entries.length > ATTEMPT_TOOL_CATALOG_MAX_ENTRIES) return catalog;
  try {
    const known = Array.from(entries, admitCatalogEntry);
    return known.every(isKnownCatalogEntry) ? { ...(catalog as object), entries: known } : catalog;
  } catch {
    return catalog;
  }
}

/** Whether every entry of this catalog is known, so only its other fields are left to validate. */
export function hasKnownCatalogEntries(catalog: unknown): boolean {
  const entries = (catalog as { entries?: unknown } | null | undefined)?.entries;
  return Array.isArray(entries) && entries.every(isKnownCatalogEntry);
}

/** Validated here and unchanged since: an entry `admitCatalogEntry` returned, never a copy of one. */
export function isKnownCatalogEntry(value: unknown): boolean {
  return typeof value === "object" && value !== null && facts.has(value);
}

/** The canonical JSON text of an entry, or of any other value that isn't a known one. */
export function catalogEntryCanonicalJson(entry: unknown): string {
  return facts.get(entry as object)?.canonicalJson ?? canonicalJsonText(entry);
}

/** UTF-8 size of the entry's JSON. */
export function catalogEntryJsonBytes(entry: ToolGatewayCatalogEntryValue): number {
  return facts.get(entry)?.jsonBytes ?? Buffer.byteLength(JSON.stringify(entry), "utf8");
}

/** UTF-8 size of a catalog's JSON, without writing its entries out again. */
export function catalogJsonBytes<
  Catalog extends { entries: readonly ToolGatewayCatalogEntryValue[] },
>(catalog: Catalog): number {
  const { entries } = catalog;
  let bytes = Buffer.byteLength(JSON.stringify({ ...catalog, entries: [] }), "utf8");
  for (const entry of entries) bytes += catalogEntryJsonBytes(entry);
  return bytes + Math.max(0, entries.length - 1);
}

/** `digestCanonicalJson` of a record that holds catalog entries, joining their known texts. */
export function digestCatalogRecord(record: Record<string, unknown>): string {
  const hash = createHash("sha256").update("{");
  let separator = "";
  for (const key of Object.keys(record).sort(compareCanonicalStrings)) {
    const value = record[key];
    if (value === undefined) continue;
    hash.update(`${separator}${JSON.stringify(key)}:`, "utf8");
    separator = ",";
    const text =
      Array.isArray(value) && value.every(isKnownCatalogEntry)
        ? `[${value.map(catalogEntryCanonicalJson).join(",")}]`
        : catalogEntryCanonicalJson(value);
    hash.update(text, "utf8");
  }
  return hash.update("}").digest("hex");
}

/** Remember what `compute` derives from an entry alone for as long as the entry lives. */
export function perCatalogEntry<Result>(
  compute: (entry: ToolGatewayCatalogEntryValue) => Result,
): (entry: ToolGatewayCatalogEntryValue) => Result {
  const results = new WeakMap<object, { result: Result }>();
  return (entry) => {
    // Any other object can still change after this call.
    if (!facts.has(entry)) return compute(entry);
    let known = results.get(entry);
    if (!known) results.set(entry, (known = { result: compute(entry) }));
    return known.result;
  };
}

/** Whether the contract can judge this input by its JSON text alone. */
function isEntryJson(input: unknown): boolean {
  if (!isPlainObject(input)) return false;
  for (const [field, value] of Object.entries(input)) {
    if (!entryFields.has(field)) return false;
    // An absent optional field may be spelled `undefined`.
    if (value !== undefined && !isJson(value)) return false;
  }
  return true;
}

function isJson(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) {
    // By index: `every` would skip the holes of a sparse array.
    for (let index = 0; index < value.length; index += 1) if (!isJson(value[index])) return false;
    return true;
  }
  return isPlainObject(value) && Object.values(value).every(isJson);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function deepFreeze<Value>(value: Value): Value {
  if (value === null || typeof value !== "object") return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
