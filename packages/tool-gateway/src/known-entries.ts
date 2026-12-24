import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  ATTEMPT_TOOL_CATALOG_MAX_ENTRIES,
  ToolGatewayCatalogEntry,
  type ToolGatewayCatalogEntry as ToolGatewayCatalogEntryValue,
} from "@opengeni/contracts";
import { canonicalJsonText } from "./canonical-json";
import { deepFreeze, isJson, isPlainObject, jsonTextDigest, knownJsonText } from "./shared-json";
import { compareCodeUnits } from "@opengeni/contracts/values";

/**
 * Tool definitions, validated once per process.
 *
 * Every turn attempt builds a catalog of a few hundred tools, and nearly all
 * of them are the tools the previous attempts had. Validating, copying,
 * freezing, measuring and digesting them again was the largest part of a
 * turn's own CPU. A definition is therefore looked up by a digest of its
 * exact JSON (`entryKey`). The first time a text is seen it goes through the full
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

const entriesByKey = new Map<string, ToolGatewayCatalogEntryValue>();
let entriesByKeyBytes = 0;

const entryFields = new Set(Object.keys(ToolGatewayCatalogEntry.shape));
const schemaFields = new Set(["inputSchema", "outputSchema"]);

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
  const key = entryKey(input);
  if (key === undefined) return ToolGatewayCatalogEntry.parse(input);
  const known = entriesByKey.get(key);
  if (known) {
    entriesByKey.delete(key);
    entriesByKey.set(key, known);
    return known;
  }
  // Parsed from the text, so nothing the caller still holds is shared.
  const entry = ToolGatewayCatalogEntry.parse(JSON.parse(JSON.stringify(input)));
  // Measured before it is frozen, which makes writing it out much slower.
  const jsonBytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
  facts.set(entry, { canonicalJson: canonicalJsonText(entry), jsonBytes });
  deepFreeze(entry);
  if (jsonBytes <= KNOWN_CATALOG_ENTRY_MAX_BYTES) {
    entriesByKey.set(key, entry);
    entriesByKeyBytes += jsonBytes;
    for (const [oldestKey, oldest] of entriesByKey) {
      if (entriesByKeyBytes <= KNOWN_CATALOG_ENTRIES_MAX_BYTES) break;
      entriesByKey.delete(oldestKey);
      entriesByKeyBytes -= facts.get(oldest)!.jsonBytes;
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
  for (const key of Object.keys(record).sort(compareCodeUnits)) {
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

/**
 * The same for two inputs exactly when their JSON is, in the same order of
 * keys; undefined when the contract can't judge the input by its JSON alone.
 * The schemas, nearly all of a definition, enter by their own digest: a
 * shared one's is known, so it is neither walked nor written out again.
 */
function entryKey(input: unknown): string | undefined {
  if (!isPlainObject(input)) return undefined;
  const parts: [field: string, text: string][] = [];
  for (const [field, value] of Object.entries(input)) {
    if (!entryFields.has(field)) return undefined;
    // An absent optional field may be spelled `undefined`.
    if (value === undefined) continue;
    const isSchema = schemaFields.has(field);
    let text = isSchema ? knownJsonText(value)?.digest : undefined;
    if (text === undefined) {
      if (!isJson(value)) return undefined;
      text = JSON.stringify(value);
      if (isSchema) text = jsonTextDigest(text);
    }
    parts.push([field, text]);
  }
  return jsonTextDigest(JSON.stringify(parts));
}
