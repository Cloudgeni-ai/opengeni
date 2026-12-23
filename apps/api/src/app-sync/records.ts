import {
  APP_SYNC_MAX_RECORDS,
  type AppSyncAction,
  type ToolGatewayResult,
} from "@opengeni/contracts";
import { invalid } from "./context";
import { isRecord } from "@opengeni/contracts/values";

// --- reading records out of a tool result -------------------------------------

function pathSegments(path: string): string[] {
  return path
    .split(".")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

const UNSAFE = new Set(["__proto__", "prototype", "constructor"]);

export function readPath(value: unknown, path: string): unknown {
  let current = value;
  for (const segment of pathSegments(path)) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      current = Number.isInteger(index) ? current[index] : undefined;
      continue;
    }
    if (typeof current !== "object" || UNSAFE.has(segment)) return undefined;
    current = Object.prototype.hasOwnProperty.call(current, segment)
      ? (current as Record<string, unknown>)[segment]
      : undefined;
  }
  return current;
}

export function writePath(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = pathSegments(path).filter((segment) => !UNSAFE.has(segment));
  if (segments.length === 0) return;
  let current = target;
  for (const segment of segments.slice(0, -1)) {
    const next = current[segment];
    if (next === null || typeof next !== "object" || Array.isArray(next)) current[segment] = {};
    current = current[segment] as Record<string, unknown>;
  }
  current[segments.at(-1)!] = value;
}

const LIST_KEYS = [
  "items",
  "results",
  "records",
  "data",
  "rows",
  "entries",
  "values",
  "value",
  "nodes",
  "list",
];

/** The text parts of an MCP tool result, in order. */
export function toolResultTexts(result: unknown): string[] {
  const content = isRecord(result) ? result.content : undefined;
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) =>
    isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
  );
}

/**
 * How app syncs and app server code read a tool result as JSON: its
 * structured content, or else the first text part that parses. `found` is
 * false when neither gives a value.
 */
export function readToolResultJson(
  result: unknown,
): { found: true; value: unknown } | { found: false } {
  const structured = isRecord(result) ? result.structuredContent : undefined;
  if (structured !== undefined && structured !== null) return { found: true, value: structured };
  for (const text of toolResultTexts(result)) {
    try {
      return { found: true, value: JSON.parse(text) };
    } catch {
      continue;
    }
  }
  return { found: false };
}

/** The tool result as JSON: structured content, or else the first text part that parses. */
export function toolResultValue(result: ToolGatewayResult): unknown {
  const read = readToolResultJson(result);
  if (read.found) return read.value;
  throw invalid("The tool didn't return JSON data the sync can read.");
}

function autoList(value: unknown, depth = 0): unknown[] {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return [];
  for (const key of LIST_KEYS) if (Array.isArray(value[key])) return value[key] as unknown[];
  const lists = Object.values(value).filter(Array.isArray);
  if (lists.length === 1) return lists[0] as unknown[];
  if (depth < 2)
    for (const key of LIST_KEYS)
      if (isRecord(value[key])) {
        const nested = autoList(value[key], depth + 1);
        if (nested.length > 0) return nested;
      }
  return [value];
}

export type AppSyncRecords = {
  records: Array<{ key: string; data: Record<string, unknown> }>;
  received: number;
  skipped: number;
  truncated: boolean;
};

/** The records a sync writes from one tool result. */
export function appSyncRecords(
  value: unknown,
  settings: Pick<AppSyncAction, "recordsPath" | "key" | "fields">,
  /** At most this many records (default and ceiling APP_SYNC_MAX_RECORDS). */
  options: { maxRecords?: number } = {},
): AppSyncRecords {
  let list: unknown[];
  if (settings.recordsPath) {
    const found = readPath(value, settings.recordsPath);
    if (found === undefined)
      throw invalid(`The tool result has nothing at "${settings.recordsPath}".`);
    list = Array.isArray(found) ? found : [found];
  } else list = autoList(value);
  const cap = Math.max(
    0,
    Math.min(APP_SYNC_MAX_RECORDS, Math.trunc(options.maxRecords ?? APP_SYNC_MAX_RECORDS)),
  );
  const truncated = list.length > cap;
  const items = list.slice(0, cap);
  const records = new Map<string, Record<string, unknown>>();
  let skipped = 0;
  for (const item of items) {
    const rawKey = isRecord(item) ? readPath(item, settings.key) : undefined;
    const key =
      typeof rawKey === "string"
        ? rawKey.trim()
        : typeof rawKey === "number" && Number.isFinite(rawKey)
          ? String(rawKey)
          : "";
    if (!isRecord(item) || key.length === 0 || key.length > 256) {
      skipped += 1;
      continue;
    }
    let data: Record<string, unknown>;
    if (settings.fields && settings.fields.length > 0) {
      data = {};
      for (const field of settings.fields) {
        const fieldValue = readPath(item, field);
        if (fieldValue !== undefined) writePath(data, field, fieldValue);
      }
    } else data = item;
    // The last record with a key wins, as a put of each in order would.
    records.set(key, data);
  }
  return {
    records: [...records].map(([key, data]) => ({ key, data })),
    received: items.length,
    skipped,
    truncated,
  };
}
