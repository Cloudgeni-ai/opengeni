/**
 * Hides saved secret values in what tools return (docs/secrets.md, "Secret
 * values in tool output").
 *
 * Every value a session's resolver delivers becomes redaction entries: the
 * value's length, a 16-bit keyed anchor of its first characters, a 32-bit
 * keyed hash of its last characters and a keyed HMAC, never the value. A
 * tool result is scanned once, when it is produced, before it is stored or
 * sent to the model: an 8-character keyed rolling hash finds candidate
 * positions, the tail hash discards almost every false candidate in a few
 * multiplications, and the HMAC of the candidate text confirms an exact
 * match. A match becomes `[redacted secret: Item/field]`. Nothing else
 * is matched: no patterns, no guessing, and text already sent is never
 * rewritten, so the result is the same bytes every time it is replayed.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { ResolvedSecretValue } from "@opengeni/contracts";

/**
 * Shorter values are never redacted: matching them would hide ordinary text.
 * Each base64 line of a multi-line value (a PEM body) is matched from
 * SECRET_OUTPUT_REDACTION_MIN_LINE_CHARS, and encoded forms from
 * SECRET_OUTPUT_REDACTION_MIN_ENCODED_CHARS.
 */
export const SECRET_OUTPUT_REDACTION_MIN_CHARS = 8;
export const SECRET_OUTPUT_REDACTION_MIN_LINE_CHARS = 16;
export const SECRET_OUTPUT_REDACTION_MIN_ENCODED_CHARS = 12;
/** Values longer than this are matched by their lines and encodings only. */
export const SECRET_OUTPUT_REDACTION_MAX_CHARS = 64 * 1024;
const ANCHOR_CHARS = 8;
const ANCHOR_BITS = 16;
const ANCHOR_SPACE = 1 << ANCHOR_BITS;
const MAX_LABEL_CHARS = 80;
/**
 * Texts shorter than this match only as a whole word (no letter or digit on
 * either side), so `postgres` is hidden in `user=postgres` but not in
 * `postgresql://`.
 */
const WORD_BOUNDED_BELOW_CHARS = 16;
/** A line of a PEM body or other base64 block: only these lines match alone. */
const BASE64_LINE = /^[A-Za-z0-9+/_-]+={0,2}$/u;
/** Line breaks, and the escaped ones of a key kept inside JSON. */
const VALUE_LINE_BREAK = /\r?\n|\r|\\r\\n|\\n|\\r/u;
/** Media data URLs carry image, audio or video bytes, never printed text. */
const MEDIA_DATA_URL = /^data:(?:image|audio|video)\/[\w.+-]+(?:;[\w.+-]+=[^;,]*)*;base64,/u;
const MAX_REDACT_DEPTH = 256;
/** `base64` wraps at 76 characters, PEM and `openssl base64` at 64. */
const BASE64_LINE_WIDTHS = [64, 76];
/** Anchor hits in one text after which tail hashes come from one rolling pass. */
const ROLLING_TAIL_AFTER_HITS = 256;
const KEY_LABEL = "opengeni secret output redaction v1";

export type SecretRedactionEntry = {
  /** Characters (UTF-16 code units) of the matched text. */
  length: number;
  /** Keyed rolling hash of the first 8 characters, 16 bits. */
  anchor: number;
  /** Keyed rolling hash of the last 8 characters, 32 bits (signed). */
  tail: number;
  /** Keyed HMAC-SHA256 of the text, 128 bits, hex. */
  mac: string;
  /** What the marker names: `Item/field`. Never a value. */
  label: string;
};

export type SecretRedactionSpan = { start: number; end: number; label: string };

/**
 * The key every entry is computed with: derived from a server secret, then
 * scoped to one workspace. An entry reveals no value, and without the server
 * secret it cannot confirm a guessed one.
 */
export class SecretRedactionKey {
  /** Odd multiplier of the rolling hash (mod 2^32). */
  readonly base: number;
  /** base^8 mod 2^32, to drop the character leaving the window. */
  readonly dropFactor: number;
  private readonly key: Buffer;

  constructor(material: Uint8Array | string | null | undefined) {
    const bytes =
      material === null || material === undefined || material.length === 0
        ? randomBytes(32)
        : Buffer.from(material);
    this.key = createHmac("sha256", bytes).update(KEY_LABEL).digest();
    this.base = (this.hmac("base").readUInt32BE(0) | 1) >>> 0;
    let factor = 1;
    for (let index = 0; index < ANCHOR_CHARS; index += 1) {
      factor = Math.imul(factor, this.base);
    }
    this.dropFactor = factor;
  }

  private hmac(text: string): Buffer {
    return createHmac("sha256", this.key).update(text, "utf8").digest();
  }

  /** The key for one scope, such as a workspace. */
  scoped(scope: string): SecretRedactionKey {
    return new SecretRedactionKey(this.hmac(`scope\0${scope}`));
  }

  mac(text: string): string {
    return createHmac("sha256", this.key)
      .update("value\0")
      .update(text, "utf8")
      .digest()
      .subarray(0, 16)
      .toString("hex");
  }

  /** The anchor of a text's first 8 characters. */
  anchor(text: string): number {
    return anchorBits(this.windowHash(text, 0));
  }

  /** The tail of a text: the hash of its last 8 characters. */
  tail(text: string): number {
    return this.windowHash(text, text.length - ANCHOR_CHARS);
  }

  /** The rolling hash of the 8 characters from `start` (signed 32 bits). */
  windowHash(text: string, start: number): number {
    let hash = 0;
    for (let index = start; index < start + ANCHOR_CHARS; index += 1) {
      hash = (Math.imul(hash, this.base) + text.charCodeAt(index)) | 0;
    }
    return hash;
  }
}

function isLowSurrogate(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
}

function isWordChar(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a)
  );
}

function anchorBits(hash: number): number {
  return (hash >>> (32 - ANCHOR_BITS)) & (ANCHOR_SPACE - 1);
}

let configuredMaterial: Buffer | null = null;
let configuredKey: SecretRedactionKey | null = null;
let processKey: SecretRedactionKey | null = null;
const workspaceKeys = new Map<string, SecretRedactionKey>();
const WORKSPACE_KEY_CACHE_LIMIT = 512;

/**
 * Set the server secret entries are computed with, once at process start
 * (the environments encryption key). Every process that resolves secrets or
 * stores command output must use the same one; without it entries are kept
 * in memory only, under a random per-process key.
 */
export function configureSecretRedactionKey(material: Uint8Array | string | null | undefined) {
  const bytes = material && material.length > 0 ? Buffer.from(material) : null;
  if (
    bytes === configuredMaterial ||
    (bytes && configuredMaterial && bytes.equals(configuredMaterial))
  ) {
    return;
  }
  configuredMaterial = bytes;
  configuredKey = bytes ? new SecretRedactionKey(bytes) : null;
  workspaceKeys.clear();
}

/** Whether entries can be shared through the database (a server secret is set). */
export function secretRedactionKeyConfigured(): boolean {
  return configuredKey !== null;
}

/** The workspace's key: the configured one, else this process's random one. */
export function secretRedactionKeyForWorkspace(workspaceId: string): SecretRedactionKey {
  let key = workspaceKeys.get(workspaceId);
  if (key) return key;
  const root = configuredKey ?? (processKey ??= new SecretRedactionKey(null));
  key = root.scoped(`workspace\0${workspaceId}`);
  workspaceKeys.set(workspaceId, key);
  while (workspaceKeys.size > WORKSPACE_KEY_CACHE_LIMIT) {
    workspaceKeys.delete(workspaceKeys.keys().next().value!);
  }
  return key;
}

function base64Texts(bytes: Buffer, url: boolean): string[] {
  const encode = (data: Buffer) => {
    const text = data.toString("base64");
    return url ? text.replace(/\+/gu, "-").replace(/\//gu, "_") : text;
  };
  const texts: string[] = [];
  const whole = encode(bytes);
  texts.push(whole, whole.replace(/=+$/u, ""));
  // The value inside longer encoded data: at each byte offset, the groups
  // made only of the value's bytes are the same whatever surrounds them.
  for (let offset = 0; offset < 3; offset += 1) {
    const padded = Buffer.concat([Buffer.alloc(offset), bytes]);
    const full = Math.floor(padded.length / 3) * 3;
    const core = encode(padded.subarray(0, full));
    texts.push(offset > 0 ? core.slice(4) : core);
  }
  for (const width of url ? [] : BASE64_LINE_WIDTHS) {
    if (whole.length <= width) continue;
    for (let start = 0; start < whole.length; start += width) {
      const line = whole.slice(start, start + width).replace(/=+$/u, "");
      if (line.length >= SECRET_OUTPUT_REDACTION_MIN_LINE_CHARS) texts.push(line);
    }
  }
  return texts.filter((text) => text.length >= SECRET_OUTPUT_REDACTION_MIN_ENCODED_CHARS);
}

function percentEncode(value: string): string | null {
  try {
    return encodeURIComponent(value);
  } catch {
    // Lone surrogates have no UTF-8 form.
    return null;
  }
}

/**
 * The texts matched for one value: the value and its trimmed form, each long
 * line of a multi-line value, and the value JSON-escaped, percent-encoded
 * and base64-encoded (standard and URL alphabets, alone or inside longer
 * encoded data, and wrapped at 64 or 76 characters).
 */
export function secretRedactionTexts(value: string): string[] {
  const texts = new Set<string>();
  const plain: string[] = [];
  const add = (text: string, min: number) => {
    if (text.length >= min && text.length <= SECRET_OUTPUT_REDACTION_MAX_CHARS) {
      texts.add(text);
      plain.push(text);
    }
  };
  // Trimmed only: the edge whitespace of a value adds nothing to hide, and
  // matching it would make runs of spaces in output look like candidates.
  add(value.trim(), SECRET_OUTPUT_REDACTION_MIN_CHARS);
  const lines = value.split(VALUE_LINE_BREAK);
  if (lines.length > 1) {
    for (const line of lines) {
      // Only base64 lines (a PEM body, also inside JSON): other lines of a
      // saved file, such as `"type": "service_account",`, are ordinary text.
      const trimmed = line.trim();
      if (BASE64_LINE.test(trimmed)) add(trimmed, SECRET_OUTPUT_REDACTION_MIN_LINE_CHARS);
    }
  }
  if (value.trim().length < SECRET_OUTPUT_REDACTION_MIN_CHARS) return [...texts];
  const encoded = (text: string | null) => {
    if (
      text !== null &&
      text.length >= SECRET_OUTPUT_REDACTION_MIN_ENCODED_CHARS &&
      text.length <= SECRET_OUTPUT_REDACTION_MAX_CHARS * 4
    ) {
      texts.add(text);
    }
  };
  for (const text of [value.trim()]) {
    encoded(JSON.stringify(text).slice(1, -1));
    const percent = percentEncode(text);
    encoded(percent);
    encoded(percent?.replace(/%[0-9A-F]{2}/gu, (escape) => escape.toLowerCase()) ?? null);
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length > SECRET_OUTPUT_REDACTION_MAX_CHARS) continue;
    for (const form of [...base64Texts(bytes, false), ...base64Texts(bytes, true)]) {
      encoded(form);
    }
  }
  return [...texts];
}

/** The label a marker shows for a value: `Item/field`, never braces. */
export function secretRedactionLabel(value: Pick<ResolvedSecretValue, "itemName" | "fieldName">) {
  const name = value.fieldName ? `${value.itemName}/${value.fieldName}` : value.itemName;
  const clean = name.replace(/[{}[\]\r\n]/gu, "").trim();
  return (clean.length > 0 ? clean : "secret").slice(0, MAX_LABEL_CHARS);
}

/** Whether a resolved value is redacted: text of a concealed field (or of unknown kind). */
export function isRedactedSecretValue(value: ResolvedSecretValue): boolean {
  if (value.material.type !== "text") return false;
  if (value.fieldKind && value.fieldKind !== "concealed") return false;
  return value.material.value.trim().length >= SECRET_OUTPUT_REDACTION_MIN_CHARS;
}

/**
 * Redaction entries for resolved values. Usernames, emails, URLs, TOTP codes
 * and file bytes are not redacted: only concealed text fields.
 */
export function secretRedactionEntriesFor(
  key: SecretRedactionKey,
  values: Iterable<ResolvedSecretValue>,
): SecretRedactionEntry[] {
  const entries: SecretRedactionEntry[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (!isRedactedSecretValue(value) || value.material.type !== "text") continue;
    const label = secretRedactionLabel(value);
    for (const text of secretRedactionTexts(value.material.value)) {
      const mac = key.mac(text);
      if (seen.has(mac)) continue;
      seen.add(mac);
      entries.push({
        length: text.length,
        anchor: key.anchor(text),
        tail: key.tail(text),
        mac,
        label,
      });
    }
  }
  return entries;
}

export function secretRedactionMarker(label: string): string {
  return `[redacted secret: ${label}]`;
}

export function isValidSecretRedactionEntry(entry: SecretRedactionEntry): boolean {
  return (
    Number.isSafeInteger(entry.length) &&
    entry.length >= SECRET_OUTPUT_REDACTION_MIN_CHARS &&
    Number.isSafeInteger(entry.anchor) &&
    entry.anchor >= 0 &&
    entry.anchor < ANCHOR_SPACE &&
    Number.isSafeInteger(entry.tail) &&
    entry.tail === (entry.tail | 0) &&
    /^[0-9a-f]{32}$/u.test(entry.mac) &&
    entry.label.length > 0
  );
}

type AnchorGroup = { length: number; tails: Set<number>; labels: Map<string, string> };

const BINARY_PART_TYPES = new Set([
  "image",
  "input_image",
  "output_image",
  "image_url",
  "file",
  "input_file",
  "audio",
  "input_audio",
]);
const BINARY_FIELDS = new Set(["data", "image", "image_url", "imageUrl", "file_data", "fileData"]);

/**
 * Finds and replaces entries' texts in tool results. Holds lengths, anchors,
 * MACs and labels only, never a value, and never logs.
 */
export class SecretOutputRedactor {
  private readonly anchors = new Uint8Array(ANCHOR_SPACE);
  /** Per anchor: groups by length, longest first. */
  private readonly groups = new Map<number, AnchorGroup[]>();
  private count = 0;

  constructor(
    readonly key: SecretRedactionKey,
    entries: Iterable<SecretRedactionEntry> = [],
  ) {
    this.add(entries);
  }

  /** Number of distinct texts matched. */
  get size(): number {
    return this.count;
  }

  /** Adds entries; returns how many were new. */
  add(entries: Iterable<SecretRedactionEntry>): number {
    let added = 0;
    for (const entry of entries) {
      if (!isValidSecretRedactionEntry(entry)) continue;
      let groups = this.groups.get(entry.anchor);
      if (!groups) {
        groups = [];
        this.groups.set(entry.anchor, groups);
      }
      let group = groups.find((candidate) => candidate.length === entry.length);
      if (!group) {
        group = { length: entry.length, tails: new Set(), labels: new Map() };
        groups.push(group);
        groups.sort((left, right) => right.length - left.length);
      }
      if (group.labels.has(entry.mac)) continue;
      group.tails.add(entry.tail);
      group.labels.set(entry.mac, entry.label.slice(0, MAX_LABEL_CHARS));
      this.anchors[entry.anchor] = 1;
      this.count += 1;
      added += 1;
    }
    return added;
  }

  /** Matched spans in `text`, sorted, overlapping ones merged. */
  spans(text: string): SecretRedactionSpan[] {
    if (this.count === 0 || text.length < SECRET_OUTPUT_REDACTION_MIN_CHARS) return [];
    const { base, dropFactor } = this.key;
    const anchors = this.anchors;
    const found: SecretRedactionSpan[] = [];
    // Tail hashes are computed per candidate until a text has many anchor
    // hits (a common run sharing an anchor), then read from one rolling pass.
    let hits = 0;
    let rolling: Int32Array | null = null;
    let hash = 0;
    for (let index = 0; index < text.length; index += 1) {
      hash = (Math.imul(hash, base) + text.charCodeAt(index)) | 0;
      if (index >= ANCHOR_CHARS) {
        hash = (hash - Math.imul(text.charCodeAt(index - ANCHOR_CHARS), dropFactor)) | 0;
      }
      if (index < ANCHOR_CHARS - 1) continue;
      const anchor = anchorBits(hash);
      if (anchors[anchor] === 0) continue;
      const start = index + 1 - ANCHOR_CHARS;
      for (const group of this.groups.get(anchor) ?? []) {
        const end = start + group.length;
        if (end > text.length) continue;
        // A common run (spaces, zeros) can share an anchor: the tail hash
        // rules it out before any HMAC.
        hits += 1;
        if (rolling === null && hits > ROLLING_TAIL_AFTER_HITS) rolling = this.rollingHashes(text);
        const tail = rolling ? rolling[end - 1]! : this.key.windowHash(text, end - ANCHOR_CHARS);
        if (!group.tails.has(tail)) continue;
        // Never split a surrogate pair; short texts match whole words only.
        if (isLowSurrogate(text, start) || isLowSurrogate(text, end)) continue;
        if (
          group.length < WORD_BOUNDED_BELOW_CHARS &&
          (isWordChar(text, start - 1) || isWordChar(text, end))
        ) {
          continue;
        }
        const label = group.labels.get(this.key.mac(text.slice(start, start + group.length)));
        if (label === undefined) continue;
        found.push({ start, end, label });
        break;
      }
    }
    if (found.length <= 1) return found;
    const merged: SecretRedactionSpan[] = [];
    for (const span of found) {
      const last = merged.at(-1);
      if (last && span.start < last.end) {
        if (span.end > last.end) last.end = span.end;
      } else {
        merged.push({ ...span });
      }
    }
    return merged;
  }

  /** The rolling hash of the 8 characters ending at each index of `text`. */
  private rollingHashes(text: string): Int32Array {
    const { base, dropFactor } = this.key;
    const out = new Int32Array(text.length);
    let hash = 0;
    for (let index = 0; index < text.length; index += 1) {
      hash = (Math.imul(hash, base) + text.charCodeAt(index)) | 0;
      if (index >= ANCHOR_CHARS) {
        hash = (hash - Math.imul(text.charCodeAt(index - ANCHOR_CHARS), dropFactor)) | 0;
      }
      out[index] = hash;
    }
    return out;
  }

  /** `text` with every match replaced by its marker (the same string when none). */
  redactText(text: string): string {
    return replaceSecretRedactionSpans(text, this.spans(text));
  }

  /**
   * Redacts every string in a JSON-like value. Unchanged values keep their
   * identity; binary parts (images, files, data URLs) are left alone.
   */
  redact<T>(value: T): T {
    if (this.count === 0) return value;
    return this.redactValue(value, 0) as T;
  }

  private redactValue(value: unknown, depth: number): unknown {
    if (typeof value === "string") {
      return MEDIA_DATA_URL.test(value) ? value : this.redactText(value);
    }
    if (value === null || typeof value !== "object" || depth > MAX_REDACT_DEPTH) return value;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
    if (Array.isArray(value)) {
      let copy: unknown[] | null = null;
      for (let index = 0; index < value.length; index += 1) {
        const next = this.redactValue(value[index], depth + 1);
        if (next !== value[index]) {
          copy ??= value.slice();
          copy[index] = next;
        }
      }
      return copy ?? value;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      if (value instanceof Error) this.redactErrorFields(value, new Set(), depth);
      return value;
    }
    const record = value as Record<string, unknown>;
    const binary = typeof record.type === "string" && BINARY_PART_TYPES.has(record.type);
    let copy: Record<string, unknown> | null = null;
    for (const [field, child] of Object.entries(record)) {
      // Binary data of image, audio and file parts is left as is.
      if (binary && BINARY_FIELDS.has(field)) continue;
      const next = this.redactValue(child, depth + 1);
      if (next !== child) {
        copy ??= { ...record };
        copy[field] = next;
      }
    }
    return copy ?? value;
  }

  /**
   * Redacts an error in place (errors are rethrown as they are): its message
   * and stack, its own string fields (such as `stderr`), its `cause` chain and
   * an `AggregateError`'s errors. A read-only field is left as it is.
   */
  redactError(error: Error): Error {
    if (this.count === 0) return error;
    this.redactErrorFields(error, new Set(), 0);
    return error;
  }

  private redactErrorFields(error: Error, seen: Set<object>, depth: number): void {
    if (seen.has(error) || depth > 16) return;
    seen.add(error);
    const fields = new Set<PropertyKey>(["message", "stack", "errors", ...Object.keys(error)]);
    for (const field of fields) {
      const value = (error as unknown as Record<PropertyKey, unknown>)[field];
      if (value instanceof Error) {
        this.redactErrorFields(value, seen, depth + 1);
        continue;
      }
      if (field === "errors" && Array.isArray(value)) {
        for (const each of value) {
          if (each instanceof Error) this.redactErrorFields(each, seen, depth + 1);
        }
      }
      const next = this.redactValue(value, depth + 1);
      if (next === value) continue;
      try {
        (error as unknown as Record<PropertyKey, unknown>)[field] = next;
      } catch {
        // A getter-only or frozen field keeps its text.
      }
    }
    if (error.cause instanceof Error) this.redactErrorFields(error.cause, seen, depth + 1);
  }
}

export function replaceSecretRedactionSpans(
  text: string,
  spans: readonly SecretRedactionSpan[],
): string {
  return replaceSecretRedactionSpansInRange(text, spans, 0, text.length);
}

/**
 * `text.slice(start, end)` with matches replaced, for text stored in parts:
 * a match's marker goes in the part where it starts, and a match that began
 * in an earlier part is dropped from this one.
 */
export function replaceSecretRedactionSpansInRange(
  text: string,
  spans: readonly SecretRedactionSpan[],
  start: number,
  end: number,
): string {
  let out = "";
  let cursor = start;
  for (const span of spans) {
    if (span.end <= start || span.start >= end) continue;
    if (span.start >= cursor) {
      out += text.slice(cursor, span.start) + secretRedactionMarker(span.label);
    }
    cursor = Math.max(cursor, Math.min(span.end, end));
  }
  if (cursor === start && out === "") return text.slice(start, end);
  return out + text.slice(cursor, end);
}

const MARKER_PATTERN = /\[redacted secret: [^\]\r\n]{1,200}\]/gu;
/** A stored part that ends with a marker (a match that may continue in the next part). */
export const SECRET_REDACTION_MARKER_AT_END = /\[redacted secret: [^\]\r\n]{1,200}\]$/u;

/**
 * Whether `candidate` is `raw` with some of it replaced by markers: how a
 * stored copy written with other entries is recognised on retry. With
 * `afterMarker` (the previous part ended with a marker), the start of `raw`
 * may also be missing, as the rest of a match that began there.
 */
export function isSecretRedactionOf(
  candidate: string,
  raw: string,
  options: { afterMarker?: boolean } = {},
): boolean {
  if (candidate === raw) return true;
  const pieces = candidate.split(MARKER_PATTERN);
  if (pieces.length === 1) {
    return options.afterMarker === true && candidate.length < raw.length && raw.endsWith(candidate);
  }
  let cursor = options.afterMarker ? raw.indexOf(pieces[0]!) : raw.startsWith(pieces[0]!) ? 0 : -1;
  if (cursor < 0) return false;
  cursor += pieces[0]!.length;
  // Each marker stands for at least one character of `raw`.
  for (let index = 1; index < pieces.length - 1; index += 1) {
    const found = raw.indexOf(pieces[index]!, cursor + 1);
    if (found < 0) return false;
    cursor = found + pieces[index]!.length;
  }
  const last = pieces.at(-1)!;
  return last === ""
    ? cursor < raw.length
    : raw.length - last.length > cursor && raw.endsWith(last);
}
