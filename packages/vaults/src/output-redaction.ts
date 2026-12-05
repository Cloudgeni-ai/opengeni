/**
 * Hides saved secret values in what tools return (docs/secrets.md, "Secret
 * values in tool output").
 *
 * Every value a session's resolver delivers becomes redaction entries: the
 * value's length, a 16-bit keyed anchor of its first characters and a keyed
 * HMAC, never the value. A tool result is scanned once, when it is produced,
 * before it is stored or sent to the model: an 8-character keyed rolling hash
 * finds candidate positions, and the HMAC of the candidate text confirms an
 * exact match. A match becomes `[redacted secret: Item/field]`. Nothing else
 * is matched: no patterns, no guessing, and text already sent is never
 * rewritten, so the result is the same bytes every time it is replayed.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { ResolvedSecretValue } from "@opengeni/contracts";

/**
 * Shorter values are never redacted: matching them would hide ordinary text.
 * Each line of a multi-line value (a PEM body) is matched from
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
const MAX_LABEL_CHARS = 200;
const PEM_BOUNDARY = /^-----(?:BEGIN|END) [A-Z0-9 ]+-----$/u;
const BASE64_LINE_CHARS = 76;
const KEY_LABEL = "opengeni secret output redaction v1";

export type SecretRedactionEntry = {
  /** Characters (UTF-16 code units) of the matched text. */
  length: number;
  /** Keyed rolling hash of the first 8 characters, 16 bits. */
  anchor: number;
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
    let hash = 0;
    for (let index = 0; index < ANCHOR_CHARS; index += 1) {
      hash = (Math.imul(hash, this.base) + text.charCodeAt(index)) | 0;
    }
    return anchorBits(hash);
  }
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
  if (!url && whole.length > BASE64_LINE_CHARS) {
    // `base64` and PEM-style output wraps at 76 characters.
    for (let start = 0; start < whole.length; start += BASE64_LINE_CHARS) {
      const line = whole.slice(start, start + BASE64_LINE_CHARS).replace(/=+$/u, "");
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
 * encoded data, and wrapped at 76 characters).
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
  add(value, SECRET_OUTPUT_REDACTION_MIN_CHARS);
  add(value.trim(), SECRET_OUTPUT_REDACTION_MIN_CHARS);
  const lines = value.split(/\r?\n|\r/u);
  if (lines.length > 1) {
    for (const line of lines) {
      // `-----BEGIN … KEY-----` lines are the same in every key.
      if (!PEM_BOUNDARY.test(line.trim())) add(line.trim(), SECRET_OUTPUT_REDACTION_MIN_LINE_CHARS);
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
  for (const text of new Set([value, value.trim()])) {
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
      entries.push({ length: text.length, anchor: key.anchor(text), mac, label });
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
    /^[0-9a-f]{32}$/u.test(entry.mac) &&
    entry.label.length > 0
  );
}

type AnchorGroup = { length: number; labels: Map<string, string> };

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
        group = { length: entry.length, labels: new Map() };
        groups.push(group);
        groups.sort((left, right) => right.length - left.length);
      }
      if (group.labels.has(entry.mac)) continue;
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
        if (start + group.length > text.length) continue;
        const label = group.labels.get(this.key.mac(text.slice(start, start + group.length)));
        if (label === undefined) continue;
        found.push({ start, end: start + group.length, label });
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
      return value.startsWith("data:") ? value : this.redactText(value);
    }
    if (value === null || typeof value !== "object" || depth > 64) return value;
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
      if (value instanceof Error) this.redactError(value);
      return value;
    }
    const record = value as Record<string, unknown>;
    const binary = typeof record.type === "string" && BINARY_PART_TYPES.has(record.type);
    let copy: Record<string, unknown> | null = null;
    for (const [field, child] of Object.entries(record)) {
      // Binary data (image and file parts, MCP resource blobs) is left as is.
      if ((binary && BINARY_FIELDS.has(field)) || field === "blob") continue;
      const next = this.redactValue(child, depth + 1);
      if (next !== child) {
        copy ??= { ...record };
        copy[field] = next;
      }
    }
    return copy ?? value;
  }

  /** Redacts an error's message and stack in place (errors are rethrown as they are). */
  redactError(error: Error): Error {
    if (this.count === 0) return error;
    const message = this.redactText(error.message);
    if (message !== error.message) error.message = message;
    if (typeof error.stack === "string") {
      const stack = this.redactText(error.stack);
      if (stack !== error.stack) error.stack = stack;
    }
    return error;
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

/**
 * Whether `candidate` is `raw` with some of it replaced by markers (or a
 * start dropped, as a later part of a stored match): how a stored copy
 * written with fewer entries is recognised on retry.
 */
export function isSecretRedactionOf(candidate: string, raw: string): boolean {
  if (candidate === raw) return true;
  const pieces = candidate.split(MARKER_PATTERN);
  if (pieces.length === 1) return raw.endsWith(candidate) && candidate.length > 0;
  let cursor = raw.indexOf(pieces[0]!);
  if (cursor < 0) return false;
  cursor += pieces[0]!.length;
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
