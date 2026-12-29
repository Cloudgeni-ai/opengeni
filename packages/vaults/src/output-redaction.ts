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
 * match. Repetitive text can make nearly every position a candidate, so once
 * a text has cost more hashing than its own length, a keyed hash of the whole
 * candidate, read in constant time, decides which ones still need an HMAC. A
 * match becomes `[redacted secret: Item/field]`. Nothing else
 * is matched: no patterns, no guessing, and text already sent is never
 * rewritten, so the result is the same bytes every time it is replayed.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { ResolvedSecretValue } from "@opengeni/contracts";
import { cutText } from "./item-names";

/**
 * Shorter values are never redacted: matching them would hide ordinary text.
 * Each base64 line of a multi-line value (a PEM body) is matched from
 * SECRET_OUTPUT_REDACTION_MIN_LINE_CHARS, and encoded forms from
 * SECRET_OUTPUT_REDACTION_MIN_ENCODED_CHARS.
 */
export const SECRET_OUTPUT_REDACTION_MIN_CHARS = 8;
export const SECRET_OUTPUT_REDACTION_MIN_LINE_CHARS = 16;
export const SECRET_OUTPUT_REDACTION_MIN_ENCODED_CHARS = 12;
/** Base64 forms (alone or inside longer encoded data) match from this length. */
export const SECRET_OUTPUT_REDACTION_MIN_BASE64_CHARS = 8;
/** Values longer than this are matched by their lines and encodings only. */
export const SECRET_OUTPUT_REDACTION_MAX_CHARS = 64 * 1024;
const ANCHOR_CHARS = 8;
const ANCHOR_BITS = 16;
const ANCHOR_SPACE = 1 << ANCHOR_BITS;
const MAX_LABEL_CHARS = 80;
/**
 * Texts shorter than this (other than base64 forms) match only as a whole
 * word: no letter, digit or `_` on either side, nor a `-` or `.` that one
 * follows. So `postgres` is hidden in `user=postgres` and at the end of a
 * sentence, but not in `postgresql://`, `/srv/postgres-data` or
 * `postgres_backup`.
 */
const WORD_BOUNDED_BELOW_CHARS = 16;
/** A line of a PEM body or other base64 block: only these lines match alone. */
const BASE64_LINE = /^[A-Za-z0-9+/_-]+={0,2}$/u;
/** Line breaks, and the escaped ones of a key kept inside JSON. */
const VALUE_LINE_BREAK = /\r?\n|\r|\\r\\n|\\n|\\r/u;
/** A whole media data URL: image, audio or video bytes, never printed text. */
const MEDIA_DATA_URL =
  /^data:(?:image|audio|video)\/[\w.+-]+(?:;[\w.+-]+=[^;,]*)*;base64,[A-Za-z0-9+/=\s]*$/u;
/** Base64 bytes of a binary part's data field. */
const BASE64_DATA = /^[A-Za-z0-9+/=_\s-]*$/u;
const MAX_REDACT_DEPTH = 256;
/** `base64` wraps at 76 characters, PEM and `openssl base64` at 64. */
const BASE64_LINE_WIDTHS = [64, 76];
/** Anchor hits in one text after which tail hashes come from one rolling pass. */
const ROLLING_TAIL_AFTER_HITS = 256;
/** Largest prime below 2^26: products of two residues stay exact in a double. */
const WHOLE_PRIME = 67_108_859;
const WHOLE_SHIFT = 2 ** 26;
/** What confirming one candidate costs of `maxWork`, beside its length. */
const CONFIRM_WORK = 64;
/** Characters hashed for one unit of `maxWork`. */
const HASHED_CHARS_PER_WORK = 8;
const UNCHECKED_LABEL = "text left unchecked";
/** Confirmed (or refused) candidate texts remembered while scanning one text. */
const MAX_CONFIRMED_TEXTS = 1024;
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
  /**
   * Matched only as a whole word (a short value as written). Base64 forms
   * are not: inside longer encoded data a base64 character is always next
   * to them, and the HMAC already confirms the exact text.
   */
  wordBounded: boolean;
  /**
   * A base64 form inside longer encoded data: how many of the value's bits
   * sit in the base64 character before (`edges >> 2`, in pairs) and after
   * (`edges & 3`, in pairs) the matched text. The MAC covers those bits, so
   * the match confirms every bit of the value, and the span covers those
   * characters. Absent or 0 for every other form.
   */
  edges?: number;
  /**
   * Keyed hash of the whole text (52 bits), only on entries made in this
   * process: it is never sealed or stored, so stored entries lack it.
   */
  whole?: number;
};

/** What redaction needs of a value: its text and what the marker names. */
export type RedactableSecretValue = Pick<
  ResolvedSecretValue,
  "itemName" | "fieldName" | "fieldKind" | "material"
>;

export type SecretRedactionSpan = { start: number; end: number; label: string };

/**
 * An entry as stored: the MAC and label, and the length, anchor and tail
 * sealed with AES-256-GCM under a key derived from the same server secret.
 * Unsealed, those three are linear hashes of a few characters and give away
 * short values to anyone who can read them, so they never leave a process
 * in the clear. `keyId` names the key, so rows of a rotated key are skipped
 * knowingly.
 */
export type SealedSecretRedactionEntry = {
  mac: string;
  keyId: string;
  sealed: string;
  label: string;
};

const SEAL_NONCE_BYTES = 12;
const SEAL_TAG_BYTES = 16;
const SEAL_PLAIN_BYTES = 12;

/**
 * The key every entry is computed with: derived from a server secret, then
 * scoped to one workspace. A sealed entry reveals no value, and without the
 * server secret it cannot confirm a guessed one.
 */
export class SecretRedactionKey {
  /** Odd multiplier of the rolling hash (mod 2^32). */
  readonly base: number;
  /** base^8 mod 2^32, to drop the character leaving the window. */
  readonly dropFactor: number;
  /** Names this key in stored rows (64 bits of a keyed hash, hex). */
  readonly keyId: string;
  /** Bases of the two residues that make up a text's whole hash. */
  private readonly wholeBases: readonly [number, number];
  private readonly key: Buffer;
  private readonly sealKey: Buffer;

  constructor(material: Uint8Array | string | null | undefined) {
    const bytes =
      material === null || material === undefined || material.length === 0
        ? randomBytes(32)
        : Buffer.from(material);
    this.key = createHmac("sha256", bytes).update(KEY_LABEL).digest();
    this.base = (this.hmac("base").readUInt32BE(0) | 1) >>> 0;
    this.keyId = this.hmac("key id").subarray(0, 8).toString("hex");
    this.sealKey = this.hmac("seal");
    const wholeBase = (label: string) =>
      WHOLE_PRIME / 2 + 0.5 + (this.hmac(label).readUInt32BE(0) % (WHOLE_PRIME >> 1));
    this.wholeBases = [wholeBase("whole 1"), wholeBase("whole 2")];
    let factor = 1;
    for (let index = 0; index < ANCHOR_CHARS; index += 1) {
      factor = Math.imul(factor, this.base);
    }
    this.dropFactor = factor;
  }

  private hmac(text: string): Buffer {
    return createHmac("sha256", this.key).update(text, "utf8").digest();
  }

  /** The entry as stored: length, anchor and tail sealed, bound to its MAC and label. */
  seal(entry: SecretRedactionEntry): SealedSecretRedactionEntry {
    const plain = Buffer.alloc(SEAL_PLAIN_BYTES);
    plain.writeUInt32BE(entry.length >>> 0, 0);
    plain.writeUInt16BE(entry.anchor & 0xffff, 4);
    plain.writeInt32BE(entry.tail | 0, 6);
    plain.writeUInt8(entry.wordBounded ? 1 : 0, 10);
    plain.writeUInt8((entry.edges ?? 0) & 0xff, 11);
    const nonce = randomBytes(SEAL_NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.sealKey, nonce);
    cipher.setAAD(sealAad(entry.mac, entry.label));
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return {
      mac: entry.mac,
      keyId: this.keyId,
      sealed: Buffer.concat([nonce, body, cipher.getAuthTag()]).toString("base64url"),
      label: entry.label,
    };
  }

  /** The entry, or null when it was sealed with another key or was altered. */
  unseal(stored: SealedSecretRedactionEntry): SecretRedactionEntry | null {
    if (stored.keyId !== this.keyId) return null;
    try {
      const bytes = Buffer.from(stored.sealed, "base64url");
      if (bytes.length !== SEAL_NONCE_BYTES + SEAL_PLAIN_BYTES + SEAL_TAG_BYTES) return null;
      const decipher = createDecipheriv(
        "aes-256-gcm",
        this.sealKey,
        bytes.subarray(0, SEAL_NONCE_BYTES),
      );
      decipher.setAAD(sealAad(stored.mac, stored.label));
      decipher.setAuthTag(bytes.subarray(bytes.length - SEAL_TAG_BYTES));
      const plain = Buffer.concat([
        decipher.update(bytes.subarray(SEAL_NONCE_BYTES, bytes.length - SEAL_TAG_BYTES)),
        decipher.final(),
      ]);
      const edges = plain.readUInt8(11);
      return {
        length: plain.readUInt32BE(0),
        anchor: plain.readUInt16BE(4),
        tail: plain.readInt32BE(6),
        mac: stored.mac,
        label: stored.label,
        wordBounded: plain.readUInt8(10) === 1,
        ...(edges === 0 ? {} : { edges }),
      };
    } catch {
      return null;
    }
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

  /** The MAC of a base64 form with the value's bits in the characters at its edges. */
  edgeMac(text: string, edges: number, leadValue: number, tailValue: number): string {
    return createHmac("sha256", this.key)
      .update(`base64 edges\0${edges}\0${leadValue}\0${tailValue}\0`)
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

  /** The keyed hash of a whole text, as `WholeHashes` reads it for a range. */
  whole(text: string): number {
    return this.wholeHashes(text).range(0, text.length, this.wholePowers(text.length));
  }

  /** What `WholeHashes` needs to read ranges of `length` characters. */
  wholePowers(length: number): readonly [number, number] {
    return [wholePower(this.wholeBases[0], length), wholePower(this.wholeBases[1], length)];
  }

  /** Hashes of any range of `text`, each in constant time. */
  wholeHashes(text: string): WholeHashes {
    return new WholeHashes(text, this.wholeBases);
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

/** `value % WHOLE_PRIME` for a non-negative integer below 2^53, without a slow float remainder. */
function wholeResidue(value: number): number {
  const rest = value - Math.floor(value / WHOLE_PRIME) * WHOLE_PRIME;
  return rest < 0 ? rest + WHOLE_PRIME : rest >= WHOLE_PRIME ? rest - WHOLE_PRIME : rest;
}

/** Prefix hashes of one text: two residues that together hash any range of it. */
class WholeHashes {
  private readonly first: Int32Array;
  private readonly second: Int32Array;

  constructor(text: string, bases: readonly [number, number]) {
    const [one, two] = bases;
    const first = new Int32Array(text.length + 1);
    const second = new Int32Array(text.length + 1);
    let a = 0;
    let b = 0;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index) + 1;
      a = wholeResidue(a * one + code);
      b = wholeResidue(b * two + code);
      first[index + 1] = a;
      second[index + 1] = b;
    }
    this.first = first;
    this.second = second;
  }

  /** `powers`: both bases to the power of the range's length (`wholePowers`). */
  range(start: number, end: number, powers: readonly [number, number]): number {
    return this.firstOf(start, end, powers) * WHOLE_SHIFT + this.secondOf(start, end, powers);
  }

  /** The first residue alone, which rules out almost every other text. */
  firstOf(start: number, end: number, powers: readonly [number, number]): number {
    const rest = this.first[end]! - wholeResidue(this.first[start]! * powers[0]);
    return rest < 0 ? rest + WHOLE_PRIME : rest;
  }

  private secondOf(start: number, end: number, powers: readonly [number, number]): number {
    const rest = this.second[end]! - wholeResidue(this.second[start]! * powers[1]);
    return rest < 0 ? rest + WHOLE_PRIME : rest;
  }
}

function wholePower(base: number, exponent: number): number {
  let result = 1;
  let square = base;
  for (let rest = exponent; rest > 0; rest = Math.floor(rest / 2)) {
    if (rest % 2 === 1) result = wholeResidue(result * square);
    square = wholeResidue(square * square);
  }
  return result;
}

function isLowSurrogate(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
}

function sealAad(mac: string, label: string): Buffer {
  return Buffer.from(`${mac}\0${label}`, "utf8");
}

function isAlnumOrUnderscore(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f
  );
}

/**
 * Whether the character at `index` continues a word, a path segment or an
 * identifier next to a match: a letter, digit or `_`, or a `-` or `.` with
 * one of those beyond it (`step` is -1 before a match, 1 after it). So a
 * sentence's closing period never protects a value, and `-db` does.
 */
function continuesWord(text: string, index: number, step: 1 | -1): boolean {
  const code = text.charCodeAt(index);
  if (isAlnumOrUnderscore(code)) return true;
  return (code === 0x2d || code === 0x2e) && isAlnumOrUnderscore(text.charCodeAt(index + step));
}

function anchorBits(hash: number): number {
  return (hash >>> (32 - ANCHOR_BITS)) & (ANCHOR_SPACE - 1);
}

/** The 6 bits a base64 character (standard or URL alphabet) encodes, or -1. */
function base64Digit(code: number): number {
  if (code >= 0x41 && code <= 0x5a) return code - 0x41;
  if (code >= 0x61 && code <= 0x7a) return code - 0x61 + 26;
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 52;
  if (code === 0x2b || code === 0x2d) return 62;
  if (code === 0x2f || code === 0x5f) return 63;
  return -1;
}

function isValidEdges(edges: number): boolean {
  return Number.isInteger(edges) && edges >= 0 && edges < 16 && edges >> 2 < 3 && (edges & 3) < 3;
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

type Base64Form = { text: string; edges: number; leadValue: number; tailValue: number };

function base64Forms(bytes: Buffer, url: boolean): Base64Form[] {
  const encode = (data: Buffer) => {
    const text = data.toString("base64");
    return url ? text.replace(/\+/gu, "-").replace(/\//gu, "_") : text;
  };
  const forms: Base64Form[] = [];
  const plain = (text: string) => forms.push({ text, edges: 0, leadValue: 0, tailValue: 0 });
  const whole = encode(bytes);
  plain(whole);
  plain(whole.replace(/=+$/u, ""));
  // The value inside longer encoded data, at each byte offset: the
  // characters made only of the value's bits are the same whatever surrounds
  // them, and the value's remaining bits (2 or 4 at each end) sit in the
  // characters either side, which the MAC covers too. So every bit of the
  // value is confirmed, never just a prefix (`postgr` of `postgres`).
  for (let offset = 0; offset < 3; offset += 1) {
    const encoded = encode(Buffer.concat([Buffer.alloc(offset), bytes, Buffer.alloc(3)]));
    const first = Math.ceil((8 * offset) / 6);
    const end = Math.floor((8 * (offset + bytes.length)) / 6);
    const leadBits = 6 * first - 8 * offset;
    const tailBits = 8 * (offset + bytes.length) - 6 * end;
    forms.push({
      text: encoded.slice(first, end),
      edges: ((leadBits / 2) << 2) | (tailBits / 2),
      leadValue: leadBits ? base64Digit(encoded.charCodeAt(first - 1)) & ((1 << leadBits) - 1) : 0,
      tailValue: tailBits ? base64Digit(encoded.charCodeAt(end)) >> (6 - tailBits) : 0,
    });
  }
  for (const width of url ? [] : BASE64_LINE_WIDTHS) {
    if (whole.length <= width) continue;
    for (let start = 0; start < whole.length; start += width) {
      const line = whole.slice(start, start + width).replace(/=+$/u, "");
      if (line.length >= SECRET_OUTPUT_REDACTION_MIN_LINE_CHARS) plain(line);
    }
  }
  return forms.filter((form) => form.text.length >= SECRET_OUTPUT_REDACTION_MIN_BASE64_CHARS);
}

function percentEncode(value: string): string | null {
  try {
    return encodeURIComponent(value);
  } catch {
    // Lone surrogates have no UTF-8 form.
    return null;
  }
}

type SecretRedactionForm = {
  text: string;
  base64: boolean;
  edges: number;
  leadValue: number;
  tailValue: number;
};

function secretRedactionForms(value: string): SecretRedactionForm[] {
  const texts = new Map<string, boolean>();
  /** Base64 forms with value bits in their edge characters, by shape and text. */
  const edged = new Map<string, SecretRedactionForm>();
  const plain: string[] = [];
  const add = (text: string, min: number) => {
    if (text.length >= min && text.length <= SECRET_OUTPUT_REDACTION_MAX_CHARS) {
      if (!texts.has(text)) texts.set(text, false);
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
  const forms = (): SecretRedactionForm[] => [
    ...[...texts].map(([text, base64]) => ({ text, base64, edges: 0, leadValue: 0, tailValue: 0 })),
    ...edged.values(),
  ];
  if (value.trim().length < SECRET_OUTPUT_REDACTION_MIN_CHARS) return forms();
  const encoded = (text: string | null, base64 = false) => {
    if (
      text !== null &&
      text.length >=
        (base64
          ? SECRET_OUTPUT_REDACTION_MIN_BASE64_CHARS
          : SECRET_OUTPUT_REDACTION_MIN_ENCODED_CHARS) &&
      text.length <= SECRET_OUTPUT_REDACTION_MAX_CHARS * 4 &&
      !texts.has(text)
    ) {
      texts.set(text, base64);
    }
  };
  for (const text of [value.trim()]) {
    const json = JSON.stringify(text).slice(1, -1);
    encoded(json);
    // Other languages' JSON: PHP escapes `/`, Go escapes `&`, `<` and `>`.
    encoded(json.replace(/\//gu, "\\/"));
    encoded(json.replace(/[&<>]/gu, (char) => `\\u00${char.charCodeAt(0).toString(16)}`));
    const percent = percentEncode(text);
    encoded(percent);
    encoded(percent?.replace(/%[0-9A-F]{2}/gu, (escape) => escape.toLowerCase()) ?? null);
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length > SECRET_OUTPUT_REDACTION_MAX_CHARS) continue;
    for (const form of [...base64Forms(bytes, false), ...base64Forms(bytes, true)]) {
      if (form.edges === 0) {
        encoded(form.text, true);
        if (form.text.includes("/")) encoded(form.text.replace(/\//gu, "\\/"), true);
      } else if (form.text.length <= SECRET_OUTPUT_REDACTION_MAX_CHARS * 4) {
        const id = `${form.edges}\0${form.leadValue}\0${form.tailValue}\0${form.text}`;
        if (!edged.has(id)) edged.set(id, { ...form, base64: true });
      }
    }
  }
  return forms();
}

/** The label a marker shows for a value: `Item/field`, never braces. */
export function secretRedactionLabel(value: Pick<ResolvedSecretValue, "itemName" | "fieldName">) {
  const name = value.fieldName ? `${value.itemName}/${value.fieldName}` : value.itemName;
  const clean = name.replace(/[{}[\]\r\n]/gu, "").trim();
  return cutText(clean.length > 0 ? clean : "secret", MAX_LABEL_CHARS);
}

/** Whether a resolved value is redacted: text of a concealed field (or of unknown kind). */
export function isRedactedSecretValue(value: RedactableSecretValue): boolean {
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
  values: Iterable<RedactableSecretValue>,
): SecretRedactionEntry[] {
  const entries: SecretRedactionEntry[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (!isRedactedSecretValue(value) || value.material.type !== "text") continue;
    const label = secretRedactionLabel(value);
    for (const form of secretRedactionForms(value.material.value)) {
      const { text, base64, edges } = form;
      const mac =
        edges === 0 ? key.mac(text) : key.edgeMac(text, edges, form.leadValue, form.tailValue);
      if (seen.has(mac)) continue;
      seen.add(mac);
      entries.push({
        length: text.length,
        anchor: key.anchor(text),
        tail: key.tail(text),
        mac,
        label,
        wordBounded: !base64 && text.length < WORD_BOUNDED_BELOW_CHARS,
        ...(edges === 0 ? {} : { edges }),
        whole: key.whole(text),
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
    entry.label.length > 0 &&
    typeof entry.wordBounded === "boolean" &&
    (entry.edges === undefined ||
      (isValidEdges(entry.edges) && (entry.edges === 0 || !entry.wordBounded)))
  );
}

type AnchorGroup = {
  length: number;
  tails: Set<number>;
  /** Per MAC: the label, and whether the text matches only as a whole word. */
  labels: Map<string, { label: string; wordBounded: boolean; whole?: number }>;
  /** Every text of the group matches only as a whole word. */
  allWordBounded: boolean;
  /** The edge shapes of the group's texts (0: none), each tried in turn. */
  shapes: number[];
  /** Whole hashes of the group's texts, or null while one of them has none. */
  wholes: Set<number> | null;
  /** The first residues of `wholes`. */
  firsts: Set<number>;
  powers: readonly [number, number];
};

function wholesOf(group: AnchorGroup): Set<number> | null {
  const wholes = new Set<number>();
  for (const { whole } of group.labels.values()) {
    if (whole === undefined) return null;
    wholes.add(whole);
  }
  return wholes;
}

/** Parts whose data is media; file parts are scanned (a text file's base64 holds its text). */
const BINARY_PART_TYPES = new Set([
  "image",
  "input_image",
  "output_image",
  "image_url",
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
  /** Markers this redactor writes. */
  private readonly markers = new Set<string>();
  private count = 0;
  /** What is left of `maxWork` for the value being redacted. */
  private work = Number.POSITIVE_INFINITY;

  /**
   * `maxWork`: how many candidate checks one `redact`, `redactError` or
   * `redactText` call may cost, over all its texts. Ordinary text has almost
   * no candidates. A text made to have millions is replaced by a marker from
   * the first one that is left unchecked.
   */
  constructor(
    readonly key: SecretRedactionKey,
    entries: Iterable<SecretRedactionEntry> = [],
    private readonly maxWork = Number.POSITIVE_INFINITY,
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
        group = {
          length: entry.length,
          tails: new Set(),
          labels: new Map(),
          allWordBounded: true,
          shapes: [],
          wholes: new Set(),
          firsts: new Set(),
          powers: this.key.wholePowers(entry.length),
        };
        groups.push(group);
        groups.sort((left, right) => right.length - left.length);
      }
      const known = group.labels.get(entry.mac);
      if (known) {
        // The same text, first loaded from storage and now resolved here.
        if (known.whole === undefined && entry.whole !== undefined) {
          known.whole = entry.whole;
          group.firsts.add(Math.floor(entry.whole / WHOLE_SHIFT));
          group.wholes = wholesOf(group);
        }
        continue;
      }
      const edges = entry.edges ?? 0;
      if (!group.shapes.includes(edges)) group.shapes.push(edges);
      group.tails.add(entry.tail);
      group.labels.set(entry.mac, {
        label: cutText(entry.label, MAX_LABEL_CHARS),
        wordBounded: entry.wordBounded,
        ...(entry.whole === undefined ? {} : { whole: entry.whole }),
      });
      if (entry.whole === undefined) group.wholes = null;
      else {
        group.wholes?.add(entry.whole);
        group.firsts.add(Math.floor(entry.whole / WHOLE_SHIFT));
      }
      if (!entry.wordBounded) group.allWordBounded = false;
      this.markers.add(secretRedactionMarker(cutText(entry.label, MAX_LABEL_CHARS)));
      this.anchors[entry.anchor] = 1;
      this.count += 1;
      added += 1;
    }
    return added;
  }

  /** Whether `text` holds a marker this redactor writes. */
  hasKnownMarker(text: string): boolean {
    if (!text.includes("[redacted secret: ")) return false;
    for (const match of text.matchAll(MARKER_PATTERN)) {
      if (this.markers.has(match[0])) return true;
    }
    return false;
  }

  /** Markers in `text` this redactor would not write (another key's entries). */
  foreignMarkers(text: string): string[] {
    if (!text.includes("[redacted secret: ")) return [];
    const foreign: string[] = [];
    for (const match of text.matchAll(MARKER_PATTERN)) {
      if (!this.markers.has(match[0])) foreign.push(match[0]);
    }
    return foreign;
  }

  /** Matched spans in `text`, sorted, overlapping ones merged. */
  spans(text: string): SecretRedactionSpan[] {
    return this.bounded(() => mergeSecretRedactionSpans(this.scan(text, true)));
  }

  /**
   * Every match in `text`, sorted by start and not merged: overlapping or
   * nested values each appear once (what `isSecretRedactionInRange` needs to
   * recognise a copy stored by a writer that knew only some of them).
   */
  matches(text: string): SecretRedactionSpan[] {
    return this.bounded(() => this.scan(text, false));
  }

  /** Runs `read` (never async) with a whole budget, or inside the one it is part of. */
  private bounded<T>(read: () => T): T {
    if (this.work !== Number.POSITIVE_INFINITY) return read();
    this.work = this.maxWork;
    try {
      return read();
    } finally {
      this.work = Number.POSITIVE_INFINITY;
    }
  }

  /** With `merged`, matches that could not change the merged spans are left out. */
  private scan(text: string, merged: boolean): SecretRedactionSpan[] {
    if (this.count === 0 || text.length < SECRET_OUTPUT_REDACTION_MIN_CHARS) return [];
    const { base, dropFactor } = this.key;
    const anchors = this.anchors;
    const found: SecretRedactionSpan[] = [];
    // Tail hashes are computed per candidate until a text has many anchor
    // hits (a common run sharing an anchor), then read from one rolling pass.
    let hits = 0;
    let rolling: Int32Array | null = null;
    let edged = false;
    // Characters hashed so far: past the text's own length, whole hashes
    // decide, and a text already confirmed is not hashed again.
    let hashed = 0;
    let wholes: WholeHashes | null = null;
    let confirmed: Map<number, Map<number, string>> | null = null;
    let confirmedCount = 0;
    // The run of overlapping matches found last.
    let runStart = 0;
    let runEnd = 0;
    let hash = 0;
    scanning: for (let index = 0; index < text.length; index += 1) {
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
        if (this.work <= 0) {
          // The character before may hold a base64 value's first bits.
          found.push({ start: Math.max(start - 1, 0), end: text.length, label: UNCHECKED_LABEL });
          edged = true;
          break scanning;
        }
        this.work -= 1;
        if (end > text.length) continue;
        // Wholly inside a run, edge characters included: adds nothing to it.
        if (merged && start - 1 > runStart && end + 1 <= runEnd) continue;
        // A common run (spaces, zeros) can share an anchor: the tail hash
        // rules it out before any HMAC.
        hits += 1;
        if (rolling === null && hits > ROLLING_TAIL_AFTER_HITS) rolling = this.rollingHashes(text);
        const tail = rolling ? rolling[end - 1]! : this.key.windowHash(text, end - ANCHOR_CHARS);
        if (!group.tails.has(tail)) continue;
        // Never split a surrogate pair; short texts match whole words only.
        if (isLowSurrogate(text, start) || isLowSurrogate(text, end)) continue;
        const inWord = continuesWord(text, start - 1, -1) || continuesWord(text, end, 1);
        if (inWord && group.allWordBounded) continue;
        if (hashed > text.length) wholes ??= this.key.wholeHashes(text);
        if (wholes && group.wholes && !group.firsts.has(wholes.firstOf(start, end, group.powers)))
          continue;
        const whole = wholes?.range(start, end, group.powers);
        if (whole !== undefined && group.wholes && !group.wholes.has(whole)) continue;
        for (const edges of group.shapes) {
          let from = start;
          let to = end;
          let leadValue = 0;
          let tailValue = 0;
          if (edges !== 0) {
            // The value's bits in the base64 characters either side: the
            // match covers those characters too.
            const leadBits = (edges >> 2) * 2;
            const tailBits = (edges & 3) * 2;
            if (leadBits > 0) {
              const digit = base64Digit(text.charCodeAt(start - 1));
              if (digit < 0) continue;
              leadValue = digit & ((1 << leadBits) - 1);
              from = start - 1;
            }
            if (tailBits > 0) {
              const digit = base64Digit(text.charCodeAt(end));
              if (digit < 0) continue;
              tailValue = digit >> (6 - tailBits);
              to = end + 1;
            }
          }
          const shape = ((edges << 4) | leadValue) * 16 + tailValue;
          let mac = whole === undefined ? undefined : confirmed?.get(shape)?.get(whole);
          if (mac === undefined) {
            const slice = text.slice(start, end);
            hashed += slice.length;
            this.work -= CONFIRM_WORK + slice.length / HASHED_CHARS_PER_WORK;
            mac =
              edges === 0
                ? this.key.mac(slice)
                : this.key.edgeMac(slice, edges, leadValue, tailValue);
            if (whole !== undefined && confirmedCount < MAX_CONFIRMED_TEXTS) {
              confirmed ??= new Map();
              let texts = confirmed.get(shape);
              if (!texts) confirmed.set(shape, (texts = new Map()));
              texts.set(whole, mac);
              confirmedCount += 1;
            }
          }
          const match = group.labels.get(mac);
          if (match === undefined || (inWord && match.wordBounded)) continue;
          // Every match is kept, also a shorter one at the same start (a known
          // value that a later-learned one begins with) and a wider one of
          // the same text with edge characters (a saved field that equals
          // the inside of another's base64): merged spans cover all of them,
          // and the retry check needs each.
          found.push({ start: from, end: to, label: match.label });
          if (edges !== 0) edged = true;
          if (from >= runEnd) {
            runStart = from;
            runEnd = to;
          } else if (to > runEnd) runEnd = to;
        }
      }
    }
    // A match widened to its edge characters can start before one found
    // earlier, or end after one at the same start: longest first per start.
    if (edged) found.sort((left, right) => left.start - right.start || right.end - left.end);
    return found;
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
    return this.bounded(() => this.redactValue(value, 0) as T);
  }

  private redactValue(value: unknown, depth: number): unknown {
    if (typeof value === "string") {
      return MEDIA_DATA_URL.test(value) ? value : this.redactText(value);
    }
    if (value === null || typeof value !== "object") return value;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
    if (depth > MAX_REDACT_DEPTH) return this.redactAsJson(value);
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
      return this.redactInstance(value, prototype, depth);
    }
    const record = value as Record<string, unknown>;
    const binary = typeof record.type === "string" && BINARY_PART_TYPES.has(record.type);
    let copy: Record<string, unknown> | null = null;
    for (const [field, child] of Object.entries(record)) {
      // The bytes of image, audio and file parts are left as they are; text
      // or objects under the same names are scanned.
      if (binary && BINARY_FIELDS.has(field) && isBinaryData(child)) continue;
      const next = this.redactValue(child, depth + 1);
      if (next !== child) {
        copy ??= { ...record };
        copy[field] = next;
      }
    }
    return copy ?? value;
  }

  /**
   * An object that is not plain data: an error is redacted in place; one
   * with `toJSON` (a URL) is replaced by its redacted JSON form when that
   * holds a match; a Map, Set or class instance gets a copy with its
   * entries or own fields redacted.
   */
  private redactInstance(value: object, prototype: object, depth: number): unknown {
    if (value instanceof Error) {
      this.redactErrorFields(value, new Set(), depth);
      return value;
    }
    if (value instanceof Date || value instanceof RegExp || value instanceof Promise) return value;
    if (value instanceof Map) {
      let changed = false;
      const entries = [...value].map(([key, child]) => {
        const next = this.redactValue(child, depth + 1);
        if (next !== child) changed = true;
        return [key, next] as const;
      });
      return changed ? new Map(entries) : value;
    }
    if (value instanceof Set) {
      let changed = false;
      const items = [...value].map((child) => {
        const next = this.redactValue(child, depth + 1);
        if (next !== child) changed = true;
        return next;
      });
      return changed ? new Set(items) : value;
    }
    const toJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJson === "function") {
      try {
        const json: unknown = toJson.call(value);
        const next = this.redactValue(json, depth + 1);
        return next === json ? value : next;
      } catch {
        return value;
      }
    }
    const record = value as Record<string, unknown>;
    let copy: Record<string, unknown> | null = null;
    for (const [field, child] of Object.entries(record)) {
      const next = this.redactValue(child, depth + 1);
      if (next !== child) {
        copy ??= Object.assign(Object.create(prototype) as Record<string, unknown>, record);
        copy[field] = next;
      }
    }
    return copy ?? value;
  }

  /** A value nested too deep to walk: its JSON text, redacted, when that holds a match. */
  private redactAsJson(value: object): unknown {
    try {
      const json = JSON.stringify(value);
      if (typeof json !== "string") return value;
      const redacted = this.redactText(json);
      return redacted === json ? value : redacted;
    } catch {
      return value;
    }
  }

  /**
   * What to throw instead of a thrown value. An Error is redacted in place
   * (errors are rethrown as they are): its message and stack, its own string
   * fields (such as `stderr`), its `cause` chain and an `AggregateError`'s
   * errors; a read-only field is left as it is. A thrown string or object is
   * returned redacted like a result.
   */
  redactError<T>(error: T): T {
    if (this.count === 0) return error;
    if (!(error instanceof Error)) return this.redact(error);
    let before: string;
    let stackBefore: string | undefined;
    try {
      before = String(error.message);
      stackBefore = error.stack;
    } catch {
      return error;
    }
    this.bounded(() => this.redactErrorFields(error, new Set(), 0));
    // A frozen error, or one whose message is a getter, keeps its text: throw
    // a plain copy with the redacted text instead.
    let message: string;
    let stack: string | undefined;
    try {
      message = String(error.message);
      stack = error.stack;
    } catch {
      return error;
    }
    // Text that changed was redacted in place.
    const [redactedMessage, redactedStack] = this.bounded(() => [
      message === before ? this.redactText(message) : message,
      stack === undefined || stack !== stackBefore ? stack : this.redactText(String(stack)),
    ]);
    if (redactedMessage === message && redactedStack === stack) return error;
    const replacement = new Error(redactedMessage);
    replacement.name = error.name;
    if (redactedStack !== undefined) replacement.stack = redactedStack;
    return replacement as T;
  }

  private redactErrorFields(error: Error, seen: Set<object>, depth: number): void {
    if (seen.has(error) || depth > 16) return;
    seen.add(error);
    // `cause` and `errors` aren't enumerable, so they are named here.
    const fields = new Set<PropertyKey>([
      "message",
      "stack",
      "cause",
      "errors",
      ...Object.keys(error),
    ]);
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
  }
}

/** `matches` (sorted by start) with overlapping ones merged into one span. */
export function mergeSecretRedactionSpans(
  matches: readonly SecretRedactionSpan[],
): SecretRedactionSpan[] {
  if (matches.length <= 1) return matches.map((span) => ({ ...span }));
  const merged: SecretRedactionSpan[] = [];
  for (const span of matches) {
    const last = merged.at(-1);
    if (last && span.start < last.end) {
      if (span.end > last.end) last.end = span.end;
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

function isBinaryData(value: unknown): boolean {
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return true;
  return typeof value === "string" && (BASE64_DATA.test(value) || MEDIA_DATA_URL.test(value));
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

const MARKER_AT = /\[redacted secret: [^\]\r\n]{1,200}\]/uy;
/** Above this many overlapping matches in one run, a marker ends at its match or covers the whole chain from it. */
const MAX_CHAINED_MATCHES = 16;

/**
 * Whether `candidate` is `text.slice(start, end)` as stored by a writer that
 * knew some of `matches` (every match this process found, unmerged): each
 * run of overlapping matches the writer knew is one marker, the rest is
 * left as it is, and a run that began before `start` is missing (its
 * marker is in the previous part). Nothing else may differ, so a stored
 * marker never stands for text that is not a match.
 */
export function isSecretRedactionInRange(
  candidate: string,
  text: string,
  matches: readonly SecretRedactionSpan[],
  start: number,
  end: number,
): boolean {
  const inRange = matches.filter((span) => span.end > start && span.start < end);
  const count = inRange.length;
  // How many matches each run of overlapping ones has.
  const runSize = new Array<number>(count);
  for (let first = 0; first < count;) {
    let last = first;
    let reach = inRange[first]!.end;
    while (last + 1 < count && inRange[last + 1]!.start < reach) {
      last += 1;
      reach = Math.max(reach, inRange[last]!.end);
    }
    runSize.fill(last - first + 1, first, last + 1);
    first = last + 1;
  }
  // Where a marker starting at match `k` may end: one match, or a chain of
  // overlapping later ones (each starting before the chain's end). In a long
  // run only the match itself or the whole chain from it.
  const endsCache = new Map<number, number[]>();
  const endsFrom = (k: number): number[] => {
    const cached = endsCache.get(k);
    if (cached) return cached;
    const ends = new Set([inRange[k]!.end]);
    if (runSize[k]! <= MAX_CHAINED_MATCHES) {
      const queue = [inRange[k]!.end];
      while (queue.length) {
        const reach = queue.pop()!;
        for (let next = k + 1; next < count && inRange[next]!.start < reach; next += 1) {
          const extended = Math.max(reach, inRange[next]!.end);
          if (!ends.has(extended)) {
            ends.add(extended);
            queue.push(extended);
          }
        }
      }
    } else {
      let reach = inRange[k]!.end;
      for (let next = k + 1; next < count && inRange[next]!.start < reach; next += 1) {
        reach = Math.max(reach, inRange[next]!.end);
      }
      ends.add(reach);
    }
    const out = [...ends];
    endsCache.set(k, out);
    return out;
  };
  const firstFrom = (cursor: number, from: number): number => {
    let k = from;
    while (k < count && inRange[k]!.start < cursor) k += 1;
    return k;
  };
  const failed = new Set<number>();
  // From match `k` (the first starting at or after `cursor`) with the
  // candidate at `at`. Skipping a match (the writer didn't know it) is a
  // loop, so recursion is only as deep as the candidate has markers.
  const walk = (k: number, cursor: number, at: number): boolean => {
    const visited: number[] = [];
    let result = false;
    for (;;) {
      const span = inRange[k];
      if (!span || span.start >= end) {
        result =
          candidate.length - at === end - cursor &&
          candidate.startsWith(text.slice(cursor, end), at);
        break;
      }
      // Raw text up to this match is the same whether or not a marker starts here.
      if (!candidate.startsWith(text.slice(cursor, span.start), at)) break;
      at += span.start - cursor;
      cursor = span.start;
      const state = k * (candidate.length + 1) + at;
      if (failed.has(state)) break;
      visited.push(state);
      MARKER_AT.lastIndex = at;
      const marker = MARKER_AT.exec(candidate);
      if (marker) {
        const after = at + marker[0].length;
        if (
          endsFrom(k).some((reach) => walk(firstFrom(reach, k + 1), Math.min(reach, end), after))
        ) {
          result = true;
          break;
        }
      }
      k += 1;
    }
    if (!result) for (const state of visited) failed.add(state);
    return result;
  };
  const first = firstFrom(start, 0);
  if (walk(first, start, 0)) return true;
  // A run that began in the previous part covers the start of this one.
  for (let k = 0; k < first; k += 1) {
    for (const reach of endsFrom(k)) {
      if (reach > start && walk(firstFrom(reach, k + 1), Math.min(reach, end), 0)) return true;
    }
  }
  return false;
}
