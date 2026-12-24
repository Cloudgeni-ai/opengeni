import { createHash } from "node:crypto";
import { perCatalogEntry } from "@opengeni/codemode";
import type { AttemptToolCatalog, ModelContextSnapshot } from "@opengeni/contracts";
import { type SQL, and, eq, sql } from "drizzle-orm";
import type { Answers, Database, Questions } from "./database";
import { anyOf } from "./sql-arrays";
import * as schema from "./schema";

/**
 * Session-scoped content-addressed storage for large, highly repetitive JSON.
 *
 * Long sessions record a tool catalog and a model-request snapshot for every
 * attempt. Consecutive attempts repeat nearly all of that content, so storing
 * each copy inline makes those two tables the largest in the database. Writers
 * now externalize the repetitive parts into `session_content_blobs`, keyed by
 * the SHA-256 of their canonical JSON, and keep only digests in the owning row.
 * Readers hydrate both the encoded and the legacy inline form, so the stored
 * representation is an implementation detail: hydrated values are exactly the
 * values that were written.
 *
 * Blob rows are owned by one session, so their lifecycle is the session's:
 * they cascade with it and move with it into a session archive. A blob that no
 * stored row names any more (a snapshot's chunks after the next request
 * replaced it) is deleted by the collector in `session-content-garbage.ts`;
 * writers and snapshot readers hold the session's content lock shared so that
 * never races them.
 *
 * A row's value may instead live once per workspace in
 * `workspace_content_blobs` (migration 1991): a NULL value is a reference to
 * the workspace's value with the same digest. Readers resolve both forms, and
 * a session archive carries the resolved value, so a restored session holds
 * its values itself again.
 */

export const SESSION_CONTENT_REFS_VERSION = 1 as const;

export type AttemptToolCatalogContentRefs = {
  v: typeof SESSION_CONTENT_REFS_VERSION;
  entries: string[];
};

export type ModelContextSnapshotContentRefs = {
  v: typeof SESSION_CONTENT_REFS_VERSION;
  instructions: string;
  layers: string;
  tools: string;
  skills: string;
  /** Content-defined chunks of `providerRequest.body`; null when inline or absent. */
  body: string[] | null;
  /**
   * Fields whose blob is a `ModelContextBodyField`: where the request body
   * already holds the value, instead of a second copy of it. Requires `body`.
   * Absent on rows that store every field as its value.
   */
  bodyFields?: SnapshotContentField[];
};

/** A path into the parsed provider request body: object keys and array indexes. */
export type ModelContextBodyPath = Array<string | number>;

/**
 * A snapshot field located in its own request body. A native Anthropic
 * Messages body carries the instructions as `system` text and the tools with
 * their descriptions and schemas, so the snapshot's copies of them are this
 * body's values.
 * - `concat`: the field is the body strings at these paths, joined.
 * - `splices`: the field is `value` with the body value at each `from` set at
 *   its `to` (the places `value` holds a null for it).
 */
export type ModelContextBodyField =
  | { concat: ModelContextBodyPath[] }
  | { value: unknown; splices: Array<[to: ModelContextBodyPath, from: ModelContextBodyPath]> };

export type SessionContentScope = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
};

export class SessionContentBlobMissingError extends Error {
  readonly code = "session_content_blob_missing";

  constructor(readonly digest: string) {
    super("A session content blob referenced by a stored row is missing");
    this.name = "SessionContentBlobMissingError";
  }
}

/** Sort object keys recursively; arrays keep their order. Matches jsonb equality. */
export function canonicalJsonForContentDigest(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new TypeError("Content value is not JSON");
    return encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonForContentDigest(item ?? null)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJsonForContentDigest(item)}`)
    .join(",")}}`;
}

export function digestContentValue(value: unknown): string {
  return createHash("sha256").update(canonicalJsonForContentDigest(value), "utf8").digest("hex");
}

// Content-defined chunking over UTF-16 code units (gear rolling hash). Chunk
// boundaries depend only on nearby content, so a string that grows or changes
// near its end keeps the same leading chunks. The table and parameters affect
// only deduplication efficiency, never correctness: hydration concatenates.
//
// A request body is a JSON object whose conversation array grows in the
// middle: `input` (or `messages`) is followed by `tools` and the request
// settings, so each request inserts its new items just before the closing
// bracket of that array. A plain rolling-hash pass would replace the chunk
// around that point on every request (usually tens of kilobytes of unchanged
// text) and leave the old one for the collector. So the chunker also cuts at
// the JSON structure of the body (see `chunkTextFrom`): the text after an
// array is chunked independently of the array, and the open end of an array
// is cut at its item separators, so appended items add chunks without
// replacing the ones that already hold the earlier items.
const CHUNK_MIN_UNITS = 2_048;
const CHUNK_MAX_UNITS = 65_536;
const CHUNK_BOUNDARY_MASK = 0x1fff; // ~8 Ki code units on average past the minimum.
const GEAR = (() => {
  const table = new Uint32Array(256);
  let state = 0x9e3779b9;
  for (let index = 0; index < table.length; index += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    table[index] = state >>> 0;
  }
  return table;
})();

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Where the items of the body's top-level arrays end: the offset of each `,`
 * between two items, and of the `]` that closes the array, for every array
 * that is the value of a member of the outermost JSON object, and where the
 * values of its `system` and `tools` members are. Positions only steer chunk
 * boundaries and say where to look, so a text that is not a JSON object (or
 * not valid JSON) simply yields fewer or no positions; it is never rejected.
 */
type BodyStructure = {
  /** Offsets of the `[` opening a top-level array, ascending. */
  readonly opens: readonly number[];
  /** Offsets of `,` between items of a top-level array, ascending. */
  readonly separators: readonly number[];
  /** Offsets of the `]` closing a top-level array, ascending. */
  readonly closes: readonly number[];
  /** Start and end of each member's value text (the last of a repeated key, as `JSON.parse` keeps). */
  readonly members: Readonly<Partial<Record<BodyFieldMember, readonly [number, number]>>>;
};

const NO_STRUCTURE: BodyStructure = { opens: [], separators: [], closes: [], members: {} };

function bodyStructure(text: string): BodyStructure {
  let index = 0;
  while (index < text.length && isJsonWhitespace(text.charCodeAt(index))) index += 1;
  if (text.charCodeAt(index) !== 0x7b) return NO_STRUCTURE;
  const opens: number[] = [];
  const separators: number[] = [];
  const closes: number[] = [];
  const members: Partial<Record<BodyFieldMember, readonly [number, number]>> = {};
  let depth = 0;
  // Whether the container at depth 2 is an array (a top-level member's value).
  let memberArray = false;
  // The outermost object's current member: its key once read, and where its value starts.
  let expectKey = false;
  let key: unknown;
  let valueStart = -1;
  const endMember = (end: number) => {
    if ((key === "system" || key === "tools") && valueStart >= 0) members[key] = [valueStart, end];
    key = undefined;
    valueStart = -1;
  };
  for (; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x22) {
      // Skip the string: most of a body is string content, and `indexOf`
      // scans it far faster than a per-character loop.
      const end = stringEnd(text, index + 1);
      if (end < 0) break;
      if (depth === 1 && expectKey) {
        try {
          key = JSON.parse(text.slice(index, end + 1));
        } catch {
          key = undefined;
        }
        expectKey = false;
      }
      index = end;
    } else if (code === 0x7b || code === 0x5b) {
      depth += 1;
      if (depth === 1) expectKey = true;
      else if (depth === 2) {
        memberArray = code === 0x5b;
        if (memberArray) opens.push(index);
      }
    } else if (code === 0x7d || code === 0x5d) {
      if (depth === 2 && memberArray && code === 0x5d) closes.push(index);
      if (depth === 1) endMember(index);
      depth -= 1;
      if (depth <= 0) break;
    } else if (code === 0x2c) {
      if (depth === 2 && memberArray) separators.push(index);
      else if (depth === 1) {
        endMember(index);
        expectKey = true;
      }
    } else if (code === 0x3a && depth === 1 && valueStart < 0) {
      valueStart = index + 1;
    }
  }
  return { opens, separators, closes, members };
}

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;
}

/** Offset of the `"` closing a string whose content starts at `from`, or -1. */
function stringEnd(text: string, from: number): number {
  let quote = text.indexOf('"', from);
  while (quote >= 0) {
    let backslashes = 0;
    while (text.charCodeAt(quote - 1 - backslashes) === 0x5c) backslashes += 1;
    if (backslashes % 2 === 0) return quote;
    quote = text.indexOf('"', quote + 1);
  }
  return -1;
}

/** First index in an ascending list whose value is at least `value`. */
function firstAtLeast(values: readonly number[], value: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle]! < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Split text into content-defined chunks; never splits a surrogate pair. */
export function chunkTextByContent(text: string): string[] {
  if (text.length <= CHUNK_MIN_UNITS) return [text];
  const chunks: string[] = [];
  chunkTextFrom(text, 0, bodyStructure(text), chunks, []);
  return chunks;
}

/**
 * Chunk `text` from `from`, which must be 0 or the end of a sealed chunk, and
 * append the chunks and whether each is sealed.
 *
 * A chunk is sealed when the rolling hash (or the maximum length) ends it.
 * The hash restarts after it, so every chunk after a sealed one depends only
 * on the text from there: resuming at a sealed end appends exactly what a
 * whole-text pass does, and a longer text with the same prefix keeps every
 * sealed chunk of that prefix.
 *
 * The structure adds boundaries that are not sealed:
 * - The `]` closing a top-level array starts a new chunk and restarts the
 *   hash, so what follows the array (tools, request settings) is chunked the
 *   same however long the array is.
 * - The text from the last sealed boundary to that `]` is the array's open
 *   end, which the next request extends. It is cut at the item separators
 *   into pieces of at least the minimum length (the last one may be
 *   shorter). An item appended after them leaves every piece but the
 *   shortest last one unchanged, until the hash seals a chunk in the new
 *   text; that chunk then replaces the pieces it covers, once.
 * Every cut is at an ASCII `,` or `]`, never inside a surrogate pair.
 */
function chunkTextFrom(
  text: string,
  from: number,
  structure: BodyStructure,
  chunks: string[],
  sealed: boolean[],
): void {
  const { separators, closes } = structure;
  let start = from;
  let hash = 0;
  let nextClose = firstAtLeast(closes, from);
  const push = (end: number, isSealed: boolean) => {
    chunks.push(text.slice(start, end));
    sealed.push(isSealed);
    start = end;
  };
  for (let index = from; index < text.length; index += 1) {
    if (nextClose < closes.length && closes[nextClose] === index) {
      nextClose += 1;
      if (index > start) {
        for (
          let separator = firstAtLeast(separators, start + CHUNK_MIN_UNITS);
          separator < separators.length && separators[separator]! < index;
          separator = firstAtLeast(separators, start + CHUNK_MIN_UNITS)
        ) {
          push(separators[separator]!, false);
        }
        push(index, false);
        hash = 0;
      }
    }
    const code = text.charCodeAt(index);
    hash = ((hash << 1) + GEAR[(code ^ (code >>> 8)) & 0xff]!) >>> 0;
    const length = index + 1 - start;
    if (
      ((length >= CHUNK_MIN_UNITS && (hash & CHUNK_BOUNDARY_MASK) === 0) ||
        length >= CHUNK_MAX_UNITS) &&
      !isHighSurrogate(code)
    ) {
      push(index + 1, true);
      hash = 0;
    }
  }
  if (start < text.length) push(text.length, false);
}

type EncodedValue<Stored, Refs> = {
  stored: Stored;
  refs: Refs;
  blobs: Map<string, unknown>;
};

function addBlob(blobs: Map<string, unknown>, value: unknown): string {
  const digest = digestContentValue(value);
  if (!blobs.has(digest)) blobs.set(digest, value);
  return digest;
}

/** Most entries of a catalog are those of earlier catalogs: digest each of them once. */
const catalogEntryDigest = perCatalogEntry(digestContentValue);

/** Externalize every catalog entry; the stored catalog keeps all identity fields. */
export function encodeAttemptToolCatalogContent(
  catalog: AttemptToolCatalog,
): EncodedValue<AttemptToolCatalog, AttemptToolCatalogContentRefs> {
  const blobs = new Map<string, unknown>();
  const entries = catalog.entries.map((entry) => {
    const digest = catalogEntryDigest(entry);
    if (!blobs.has(digest)) blobs.set(digest, entry);
    return digest;
  });
  return {
    stored: { ...catalog, entries: [] },
    refs: { v: SESSION_CONTENT_REFS_VERSION, entries },
    blobs,
  };
}

/** Externalize the repeated instruction/tool/skill prefix and the raw request body. */
export function encodeModelContextSnapshotContent(
  snapshot: ModelContextSnapshot,
  cache?: ModelContextSnapshotContentCache,
): EncodedValue<ModelContextSnapshot, ModelContextSnapshotContentRefs> {
  const blobs = new Map<string, unknown>();
  const body = snapshot.providerRequest?.body;
  const locate = typeof body === "string" ? bodyFieldLocator(snapshot, body, cache) : null;
  const bodyFields: BodyFieldName[] = [];
  const field = (name: SnapshotContentField) => {
    const value = snapshot[name];
    const digest = cache?.fieldDigest(name, value);
    const located = name === "instructions" || name === "tools" ? locate?.(name) : null;
    if (located) {
      bodyFields.push(name as BodyFieldName);
      if (!blobs.has(located.digest)) blobs.set(located.digest, located.field);
      return located.digest;
    }
    if (digest === undefined) return addBlob(blobs, value);
    if (!blobs.has(digest)) blobs.set(digest, value);
    return digest;
  };
  const bodyChunks = (text: string) => {
    if (!cache) return chunkTextByContent(text).map((chunk) => addBlob(blobs, chunk));
    const { chunks, digests } = cache.bodyChunks(text);
    return digests.map((digest, index) => {
      if (!blobs.has(digest)) blobs.set(digest, chunks[index]);
      return digest;
    });
  };
  const refs: ModelContextSnapshotContentRefs = {
    v: SESSION_CONTENT_REFS_VERSION,
    instructions: field("instructions"),
    layers: field("layers"),
    tools: field("tools"),
    skills: field("skills"),
    body: typeof body === "string" ? bodyChunks(body) : null,
    ...(bodyFields.length > 0 ? { bodyFields } : {}),
  };
  const stored: ModelContextSnapshot = {
    ...snapshot,
    instructions: "",
    layers: [],
    tools: [],
    skills: [],
    ...(snapshot.providerRequest && refs.body !== null
      ? { providerRequest: { ...snapshot.providerRequest, body: null } }
      : {}),
  };
  cache?.releaseBody();
  return { stored, refs, blobs };
}

/**
 * Where the request body already holds the snapshot's instructions and tools.
 *
 * A native Anthropic Messages body carries the instructions as `system` text
 * blocks (possibly split into a cached prefix and a tail) and each tool's
 * description and `input_schema`, so storing the snapshot's copies of them
 * again would hold that text twice. Each field found here is stored as a
 * `ModelContextBodyField` naming those places instead. A field is located
 * only when resolving it against this very body gives back exactly the
 * snapshot's value (canonical JSON, as digests compare); anything else, and
 * every other provider's body, keeps storing the value.
 *
 * Readers parse the whole body (`JSON.parse`), so a field is located only in
 * a body that parses as a JSON object; the writer then parses just its
 * `system` and `tools` members, which hold the same values there. With a
 * cache, the body is checked from the previous one (see
 * `ModelContextSnapshotContentCache.jsonObjectStructure`), and a field whose
 * value and member text repeat the previous request's is located as before
 * without parsing or comparing anything again.
 */
function bodyFieldLocator(
  snapshot: ModelContextSnapshot,
  body: string,
  cache?: ModelContextSnapshotContentCache,
): ((name: BodyFieldName) => LocatedBodyField | null) | null {
  // Responses and Chat Completions captures keep both empty: the body owns them.
  if (snapshot.instructions === "" && snapshot.tools.length === 0) return null;
  const structure = cache
    ? cache.jsonObjectStructure(body)
    : isJsonObjectText(body)
      ? bodyStructure(body)
      : null;
  if (!structure) return null;
  return (name) => {
    const member = name === "instructions" ? "system" : "tools";
    const range = structure.members[member];
    const text = range && body.slice(range[0], range[1]);
    const locate = (): LocatedBodyField | null => {
      // A field's paths start at its own member, parsed from its own text.
      let members: Record<string, unknown> = {};
      try {
        if (text !== undefined) members = { [member]: JSON.parse(text) };
      } catch {
        return null;
      }
      const field =
        name === "instructions"
          ? locateInstructions(snapshot.instructions, members)
          : locateTools(snapshot.tools, members);
      return field && resolvesTo(field, members, snapshot[name])
        ? { field, digest: digestContentValue(field) }
        : null;
    };
    return cache ? cache.bodyField(name, snapshot[name], text, locate) : locate();
  };
}

/** Whether `JSON.parse(text)` gives a plain object, as every body-field reader needs. */
function isJsonObjectText(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return !!value && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

/**
 * Whether `body`, the one after `basis`, is a JSON object, known without
 * parsing all of it: `basis` was one, and `body` keeps its start into one of
 * its top-level arrays (up to that `[` or an item separator) and its end from
 * that array's `]`. The items in between then decide it: they must parse as a
 * non-empty array. False when the bodies are not shaped that way.
 */
function extendsJsonObject(body: BodyChunks, basis: BodyBasis | undefined): boolean {
  if (!basis || !body.structure) return false;
  const { opens, separators, closes } = body.structure;
  // Below `same` both texts are equal, and so are their positions. The array
  // still open there, and the start of its last item that starts before it:
  const same = basis.shared;
  const array = firstAtLeast(closes, same);
  const open = opens[array];
  const basisEnd = basis.closes[array];
  if (open === undefined || open >= same || basisEnd === undefined) return false;
  const separator = separators[firstAtLeast(separators, same) - 1] ?? -1;
  const start = (separator > open ? separator : open) + 1;
  const end = closes[array]!;
  // A chunk starts at every `]`, so equal ends have equal chunks from there.
  const ending = chunksFrom(body, end);
  if (ending === null || ending !== chunksFrom(basis, basisEnd)) return false;
  try {
    const items: unknown = JSON.parse(`[${body.text.slice(start, end)}]`);
    return Array.isArray(items) && items.length > 0;
  } catch {
    return false;
  }
}

/** The digests of the chunks from `offset` on, or null when no chunk starts there. */
function chunksFrom(body: BodyDigests, offset: number): string | null {
  let start = 0;
  let index = 0;
  while (index < body.lengths.length && start < offset) start += body.lengths[index++]!;
  return start === offset ? body.digests.slice(index).join() : null;
}

/** Identifies a text: equal for equal texts only, lone surrogates included. */
function textDigest(text: string): string {
  // ES2024, which the configured library types predate.
  const wellFormed = (text as string & { isWellFormed(): boolean }).isWellFormed();
  return wellFormed
    ? createHash("sha256").update(text, "utf8").digest("base64")
    : `utf16:${createHash("sha256").update(text, "utf16le").digest("base64")}`;
}

/** The leading `system` text blocks whose texts, joined, are the instructions. */
function locateInstructions(
  instructions: string,
  payload: Record<string, unknown>,
): ModelContextBodyField | null {
  if (instructions === "") return null;
  if (typeof payload.system === "string") {
    return payload.system === instructions ? { concat: [["system"]] } : null;
  }
  if (!Array.isArray(payload.system)) return null;
  const paths: ModelContextBodyPath[] = [];
  let text = "";
  for (const [index, block] of payload.system.entries()) {
    if (
      !block ||
      typeof block !== "object" ||
      (block as { type?: unknown }).type !== "text" ||
      typeof (block as { text?: unknown }).text !== "string"
    ) {
      continue;
    }
    text += (block as { text: string }).text;
    paths.push(["system", index, "text"]);
    if (text === instructions) return { concat: paths };
    if (!instructions.startsWith(text)) return null;
  }
  return null;
}

/**
 * The snapshot's tools with each description and schema the body's tool of
 * the same position and name holds replaced by a splice from it. The body's
 * named tools are the snapshot's tools in order (see the runtime's capture).
 */
function locateTools(
  tools: ModelContextSnapshot["tools"],
  payload: Record<string, unknown>,
): ModelContextBodyField | null {
  if (tools.length === 0 || !Array.isArray(payload.tools)) return null;
  const named = payload.tools.flatMap((tool, index) =>
    tool &&
    typeof tool === "object" &&
    typeof (tool as { name?: unknown }).name === "string" &&
    (tool as { name: string }).name !== ""
      ? [{ wire: tool as Record<string, unknown>, index }]
      : [],
  );
  if (named.length !== tools.length) return null;
  const splices: BodyFieldSplice[] = [];
  for (const [position, tool] of tools.entries()) {
    const { wire, index } = named[position]!;
    if (wire.name !== tool.name) return null;
    if (typeof tool.description === "string" && wire.description === tool.description) {
      splices.push([
        [position, "description"],
        ["tools", index, "description"],
      ]);
    }
    if (
      tool.schema !== undefined &&
      wire.input_schema !== undefined &&
      sameCanonicalJson(wire.input_schema, tool.schema)
    ) {
      splices.push([
        [position, "schema"],
        ["tools", index, "input_schema"],
      ]);
    }
  }
  return splices.length > 0 ? bodyFieldFromPlan({ splices }, tools) : null;
}

/**
 * What locating decided about a field, without any of its value: the paths
 * to join, or the tool members to splice. A cache keeps only this.
 */
type BodyFieldPlan = { concat: ModelContextBodyPath[] } | { splices: BodyFieldSplice[] };
type BodyFieldSplice = [to: [position: number, member: string], from: ModelContextBodyPath];

/**
 * The field `plan` makes of `value` (a field's value, as `locateTools` sees
 * it): every tool copied with a null where a splice fills it in. All objects
 * are new; only the members of `value` the plan leaves alone are shared, as a
 * field stored as its value shares all of it.
 */
function bodyFieldFromPlan(plan: BodyFieldPlan, value: unknown): ModelContextBodyField {
  if ("concat" in plan) return { concat: plan.concat.map((path) => [...path]) };
  const template = (value as Array<Record<string, unknown>>).map((tool) => ({ ...tool }));
  const splices = plan.splices.map(([to, from]): BodyFieldSplice => {
    template[to[0]]![to[1]] = null;
    return [[to[0], to[1]], [...from]];
  });
  return { value: template, splices };
}

/** The plan of a field `bodyFieldFromPlan` or `locateInstructions` made, copied. */
function bodyFieldPlan(field: ModelContextBodyField): BodyFieldPlan {
  return "concat" in field
    ? { concat: field.concat.map((path) => [...path]) }
    : {
        splices: (field.splices as BodyFieldSplice[]).map(([to, from]) => [
          [to[0], to[1]],
          [...from],
        ]),
      };
}

function resolvesTo(field: ModelContextBodyField, body: unknown, expected: unknown): boolean {
  try {
    return sameCanonicalJson(resolveModelContextBodyField(field, body), expected);
  } catch {
    return false;
  }
}

/** Equal canonical JSON; equal plain data (usually the case) needs no encoding. */
function sameCanonicalJson(left: unknown, right: unknown): boolean {
  return (
    samePlainValue(left, right) ||
    canonicalJsonForContentDigest(left) === canonicalJsonForContentDigest(right)
  );
}

type BlobReader = Pick<Database, "select">;

type SnapshotContentField = "instructions" | "layers" | "tools" | "skills";
/** The fields a request body can hold, and the body members they come from. */
type BodyFieldName = "instructions" | "tools";
const BODY_FIELD_MEMBERS = ["system", "tools"] as const;
type BodyFieldMember = (typeof BODY_FIELD_MEMBERS)[number];
type LocatedBodyField = { field: ModelContextBodyField; digest: string };
/** What is kept of a body between requests: enough to recognize its chunks, none of its text. */
type BodyDigests = {
  /** Code units of each chunk. */
  readonly lengths: readonly number[];
  /** Whether each chunk is sealed (see `chunkTextFrom`). */
  readonly sealed: readonly boolean[];
  /** `textDigest(chunk)` per chunk. */
  readonly texts: readonly string[];
  /** The digest each chunk is stored under. */
  readonly digests: readonly string[];
  /** `Buffer.byteLength(JSON.stringify(chunk))` per chunk. */
  readonly jsonBytes: readonly number[];
  /** The text's structure, once chunking or a body field needed it. */
  structure?: BodyStructure;
  /** Whether the text is a JSON object, once a body field asked. */
  jsonObject?: boolean;
};
type BodyChunks = BodyDigests & {
  readonly text: string;
  readonly chunks: readonly string[];
  /** The previous body, a JSON object, until `jsonObject` is known. */
  basis?: BodyBasis | undefined;
};
/** A body that is a JSON object, and how much of it the next body starts with. */
type BodyBasis = BodyDigests & { closes: readonly number[]; shared: number };
type FieldMemo = {
  /** Private copy: never handed out, so nothing can change it after the fact. */
  copy: unknown;
  digest: string;
  /** Measured from the copy on first reuse; equal plain data prints alike. */
  jsonBytes?: number;
};
/**
 * Recent values per field. A wire-body capture supersedes its request's
 * SDK-prefix capture, but a run still alternates values (a compaction
 * request between ordinary requests, or a client without wire capture).
 */
const FIELD_MEMO_DEPTH = 2;

/**
 * Per-attempt memo for consecutive model-context snapshots of one run. Each
 * request repeats the previous request's instructions, layers, tools and
 * skills, and its body starts with the previous body. The memo recognizes a
 * repeated value by comparing it with a private copy (structure and every
 * primitive) and the shared prefix of a body by a digest of each chunk, so only
 * new content is serialized. A body is as large as the chat and the next one may
 * be minutes away, so its text goes as soon as it is encoded (`releaseBody`).
 * Every digest, chunk and byte count is exactly what the uncached functions
 * compute.
 */
export class ModelContextSnapshotContentCache {
  private readonly fields = new Map<SnapshotContentField, FieldMemo[]>();
  /** The body being encoded. */
  private body: BodyChunks | null = null;
  /** The body encoded before it. */
  private previous: BodyDigests | null = null;
  private readonly bodyFields = new Map<
    BodyFieldName,
    {
      field: FieldMemo;
      /** `textDigest` of the member's text. */
      text: string | undefined;
      located: { plan: BodyFieldPlan; digest: string } | null;
    }
  >();
  /** The memo of the value last passed to `fieldDigest` per field, if any. */
  private readonly current = new Map<SnapshotContentField, FieldMemo | undefined>();

  /** `Buffer.byteLength(JSON.stringify(value))` of a repeated field, when known. */
  fieldJsonBytes(name: SnapshotContentField, value: unknown): number | undefined {
    const memo = this.match(name, value);
    if (!memo) return undefined;
    memo.jsonBytes ??= Buffer.byteLength(JSON.stringify(memo.copy), "utf8");
    return memo.jsonBytes;
  }

  fieldDigest(name: SnapshotContentField, value: unknown): string {
    const known = this.match(name, value);
    this.current.set(name, known);
    if (known) return known.digest;
    const digest = digestContentValue(value);
    let copy: unknown;
    try {
      copy = structuredClone(value);
    } catch {
      return digest;
    }
    const memos = this.fields.get(name) ?? [];
    const memo = { copy, digest };
    memos.unshift(memo);
    memos.length = Math.min(memos.length, FIELD_MEMO_DEPTH);
    this.fields.set(name, memos);
    this.current.set(name, memo);
    return digest;
  }

  /**
   * Where the body holds `value`, the value just passed to `fieldDigest(name)`,
   * from `locate`, or the previous answer when that value is the same memoized
   * value (same plain data, key order included) and the body member text it
   * is located in is the same: locating depends on nothing else. The memo
   * keeps only the plan and digest; each answer is built anew from `value`, so
   * it shares nothing with an earlier caller's value or result.
   */
  bodyField(
    name: BodyFieldName,
    value: unknown,
    text: string | undefined,
    locate: () => LocatedBodyField | null,
  ): LocatedBodyField | null {
    const field = this.current.get(name);
    if (!field) return locate();
    const memo = this.bodyFields.get(name);
    const member = text === undefined ? undefined : textDigest(text);
    if (memo?.field === field && memo.text === member) {
      return (
        memo.located && {
          field: bodyFieldFromPlan(memo.located.plan, value),
          digest: memo.located.digest,
        }
      );
    }
    const located = locate();
    this.bodyFields.set(name, {
      field,
      text: member,
      located: located && { plan: bodyFieldPlan(located.field), digest: located.digest },
    });
    return located;
  }

  /** `chunkTextByContent(text)` and each chunk's digest, reusing the shared prefix. */
  bodyChunks(text: string): BodyChunks {
    if (this.body?.text === text) return this.body;
    this.releaseBody();
    const { previous } = this;
    const chunks: string[] = [];
    const lengths: number[] = [];
    const sealed: boolean[] = [];
    const texts: string[] = [];
    const digests: string[] = [];
    const jsonBytes: number[] = [];
    let offset = 0;
    // How much of the previous body this one starts with, by whole chunks.
    let shared = 0;
    if (previous && text.length > CHUNK_MIN_UNITS) {
      for (let index = 0; index < previous.lengths.length; index += 1) {
        const chunk = text.slice(shared, shared + previous.lengths[index]!);
        if (textDigest(chunk) !== previous.texts[index]) break;
        shared += chunk.length;
        // Only a sealed chunk is a chunk of every text that starts with it.
        if (!previous.sealed[index] || offset + chunk.length !== shared) continue;
        chunks.push(chunk);
        lengths.push(chunk.length);
        sealed.push(true);
        texts.push(previous.texts[index]!);
        digests.push(previous.digests[index]!);
        jsonBytes.push(previous.jsonBytes[index]!);
        offset = shared;
      }
    }
    const reused = chunks.length;
    let structure: BodyStructure | undefined;
    if (text.length <= CHUNK_MIN_UNITS) {
      chunks.push(text);
      sealed.push(false);
    } else {
      structure = bodyStructure(text);
      chunkTextFrom(text, offset, structure, chunks, sealed);
    }
    for (let index = reused; index < chunks.length; index += 1) {
      const chunk = chunks[index]!;
      const encoded = canonicalJsonForContentDigest(chunk);
      lengths.push(chunk.length);
      texts.push(textDigest(chunk));
      digests.push(createHash("sha256").update(encoded, "utf8").digest("hex"));
      jsonBytes.push(Buffer.byteLength(encoded, "utf8"));
    }
    const body: BodyChunks = { text, chunks, lengths, sealed, texts, digests, jsonBytes };
    if (structure) body.structure = structure;
    if (previous?.jsonObject && previous.structure) {
      body.basis = { ...previous, closes: previous.structure.closes, shared };
    }
    this.body = body;
    return body;
  }

  /** Let go of the current body's text. The next body still reuses its chunks. */
  releaseBody(): void {
    if (!this.body) return;
    const { text: _text, chunks: _chunks, basis: _basis, ...digests } = this.body;
    this.previous = digests;
    this.body = null;
  }

  /**
   * `text`'s structure when it is a JSON object (`JSON.parse` gives a plain
   * object), else null. A body that extends the previous one (see
   * `extendsJsonObject`) parses only its changed items; any other parses whole.
   */
  jsonObjectStructure(text: string): BodyStructure | null {
    const memo = this.bodyChunks(text);
    if (memo.jsonObject === undefined) {
      memo.structure ??= bodyStructure(text);
      memo.jsonObject = extendsJsonObject(memo, memo.basis) || isJsonObjectText(text);
      memo.basis = undefined;
    }
    return memo.jsonObject ? memo.structure! : null;
  }

  /** `Buffer.byteLength(JSON.stringify(text))`; chunks never split a surrogate pair. */
  bodyJsonBytes(text: string): number {
    const { jsonBytes } = this.bodyChunks(text);
    return jsonBytes.reduce((total, bytes) => total + bytes - 2, 2);
  }

  private match(name: SnapshotContentField, value: unknown): FieldMemo | undefined {
    const memos = this.fields.get(name);
    if (!memos) return undefined;
    for (const memo of memos) if (samePlainValue(value, memo.copy)) return memo;
    return undefined;
  }
}

/**
 * Same plain data: ordinary objects with the same own enumerable keys in the
 * same order, dense arrays, and identical primitives. Anything else (a class
 * instance, a function, NaN) is reported different, which only costs a
 * recomputation. Equal values serialize identically under any JSON encoding.
 */
function samePlainValue(value: unknown, copy: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return value === copy && typeof value !== "function" && typeof value !== "symbol";
  }
  if (typeof copy !== "object" || copy === null) return false;
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return false;
    if (!Array.isArray(copy) || value.length !== copy.length) return false;
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value) || !(index in copy)) return false;
      if (!samePlainValue(value[index], copy[index])) return false;
    }
    return Object.keys(value).length === value.length;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype || Array.isArray(copy)) return false;
  const keys = Object.keys(value);
  const copyKeys = Object.keys(copy);
  if (keys.length !== copyKeys.length) return false;
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!;
    if (key !== copyKeys[index]) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) return false;
    if (!samePlainValue(descriptor.value, (copy as Record<string, unknown>)[key])) return false;
  }
  return true;
}

/**
 * `Buffer.byteLength(JSON.stringify(snapshot), "utf8")` for a parsed (plain)
 * snapshot, reusing the memo for repeated fields and the request body.
 */
export function modelContextSnapshotJsonUtf8Bytes(
  snapshot: ModelContextSnapshot,
  cache?: ModelContextSnapshotContentCache,
): number {
  if (!cache || Object.getPrototypeOf(snapshot) !== Object.prototype || "toJSON" in snapshot)
    return Buffer.byteLength(JSON.stringify(snapshot), "utf8");
  let total = 2;
  let members = 0;
  for (const key of Object.keys(snapshot)) {
    const value = (snapshot as Record<string, unknown>)[key];
    let bytes: number | undefined;
    if (key === "instructions" || key === "layers" || key === "tools" || key === "skills") {
      bytes = cache.fieldJsonBytes(key, value);
    } else if (key === "providerRequest" && isBodyCarrier(value)) {
      bytes =
        Buffer.byteLength(JSON.stringify({ ...value, body: null }), "utf8") -
        4 +
        cache.bodyJsonBytes(value.body);
    }
    if (bytes === undefined) {
      const encoded = JSON.stringify(value);
      if (encoded === undefined) continue;
      bytes = Buffer.byteLength(encoded, "utf8");
    }
    total += Buffer.byteLength(JSON.stringify(key), "utf8") + 1 + bytes;
    members += 1;
  }
  return total + Math.max(0, members - 1);
}

function isBodyCarrier(value: unknown): value is Record<string, unknown> & { body: string } {
  return (
    !!value &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype &&
    typeof (value as { body?: unknown }).body === "string" &&
    !("toJSON" in value)
  );
}

type BlobWriter = Pick<Database, "select" | "insert" | "execute">;
const BLOB_STATEMENT_BATCH = 500;

/**
 * Hold the session's content lock shared until the transaction ends. The
 * unreferenced-blob collector takes it exclusively (and only when free), so a
 * transaction holding it can rely on a blob it found staying until it commits
 * the row that refers to it, and on reading the blobs of a snapshot row it
 * read. Call it inside a transaction, before the first read it protects.
 */
export async function lockSessionContentShared(
  tx: Pick<Database, "execute">,
  sessionId: string,
): Promise<void> {
  await tx.execute(sessionContentLock(sessionId));
}

function sessionContentLock(sessionId: string): SQL {
  return sql`select pg_advisory_xact_lock_shared(hashtextextended(${`session-content-blobs:${sessionId}`}, 0))`;
}

/**
 * Insert the values this session does not already hold. Idempotent and
 * race-safe; must run in the transaction that writes the row referring to them.
 *
 * With `shared`, a value the session does not hold yet is stored once per
 * workspace in `workspace_content_blobs` (inserted only when the workspace
 * does not hold it either) and the session's row is a reference to it (a NULL
 * value, migration 1991). Tool catalog entries are written this way: every
 * session of a workspace carries nearly the same catalog, so a new session
 * stores only its references, not every entry again. The workspace's content
 * lock is held shared from finding or storing a shared value until the
 * reference commits, so the workspace content collector never removes it in
 * between.
 */
export async function writeSessionContentBlobs(
  tx: BlobWriter,
  scope: SessionContentScope,
  blobs: ReadonlyMap<string, unknown>,
  options: { shared?: boolean } = {},
): Promise<number> {
  const digests = [...blobs.keys()];
  if (digests.length === 0) return 0;
  await lockSessionContentShared(tx, scope.sessionId);
  if (options.shared) await lockWorkspaceContentShared(tx, scope.workspaceId);
  let inserted = 0;
  for (let offset = 0; offset < digests.length; offset += BLOB_STATEMENT_BATCH) {
    const batch = digests.slice(offset, offset + BLOB_STATEMENT_BATCH);
    const present = await tx
      .select({ digest: schema.sessionContentBlobs.digest })
      .from(schema.sessionContentBlobs)
      .where(
        and(
          eq(schema.sessionContentBlobs.workspaceId, scope.workspaceId),
          eq(schema.sessionContentBlobs.sessionId, scope.sessionId),
          anyOf(schema.sessionContentBlobs.digest, batch),
        ),
      );
    const known = new Set(present.map((row) => row.digest));
    const missing = batch.filter((digest) => !known.has(digest));
    if (missing.length === 0) continue;
    if (options.shared) {
      // Read first, so a value the workspace holds is neither sent again nor
      // rewritten; a concurrent writer storing the same value is the conflict.
      const held = new Set(
        (
          await tx
            .select({ digest: schema.workspaceContentBlobs.digest })
            .from(schema.workspaceContentBlobs)
            .where(
              and(
                eq(schema.workspaceContentBlobs.workspaceId, scope.workspaceId),
                anyOf(schema.workspaceContentBlobs.digest, missing),
              ),
            )
        ).map((row) => row.digest),
      );
      const absent = missing.filter((digest) => !held.has(digest));
      if (absent.length > 0) {
        await tx
          .insert(schema.workspaceContentBlobs)
          .values(
            absent.map((digest) => ({
              accountId: scope.accountId,
              workspaceId: scope.workspaceId,
              digest,
              value: blobs.get(digest),
            })),
          )
          .onConflictDoNothing();
      }
    }
    await tx
      .insert(schema.sessionContentBlobs)
      .values(
        missing.map((digest) => ({
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          sessionId: scope.sessionId,
          digest,
          value: options.shared ? null : blobs.get(digest),
        })),
      )
      .onConflictDoNothing();
    inserted += missing.length;
  }
  return inserted;
}

/**
 * `writeSessionContentBlobs` for a transaction that asks everything at once and
 * writes everything at once (see askThenWrite): what it asks, and the writes
 * that follow from the answers. Each value is stored with the session itself.
 */
export function sessionContentBlobWrites(
  db: Pick<Database, "insert">,
  scope: SessionContentScope,
  blobs: ReadonlyMap<string, unknown>,
): { ask: Questions<string>; write: (answers: Answers<string>) => SQL[] } {
  const digests = [...blobs.keys()];
  if (digests.length === 0) return { ask: {}, write: () => [] };
  const ask: Record<string, SQL> = { contentLock: sessionContentLock(scope.sessionId) };
  const batches = new Map<string, string[]>();
  const blobRows = schema.sessionContentBlobs;
  for (let offset = 0; offset < digests.length; offset += BLOB_STATEMENT_BATCH) {
    const batch = digests.slice(offset, offset + BLOB_STATEMENT_BATCH);
    const name = `content${offset}`;
    batches.set(name, batch);
    ask[name] = sql`select ${blobRows.digest} as digest from ${blobRows} where ${and(
      eq(blobRows.workspaceId, scope.workspaceId),
      eq(blobRows.sessionId, scope.sessionId),
      anyOf(blobRows.digest, batch),
    )}`;
  }
  return {
    ask,
    write: (answers) =>
      [...batches].flatMap(([name, batch]) => {
        const known = new Set(answers[name]!<{ digest: string }>().map((row) => row.digest));
        const missing = batch.filter((digest) => !known.has(digest));
        if (missing.length === 0) return [];
        return db
          .insert(blobRows)
          .values(missing.map((digest) => ({ ...scope, digest, value: blobs.get(digest) })))
          .onConflictDoNothing()
          .getSQL();
      }),
  };
}

/**
 * Hold the workspace's content lock shared until the transaction ends. The
 * workspace content collector takes it exclusively (and only when free)
 * before deleting shared values, so a transaction holding it can rely on a
 * shared value it found or stored staying until the reference it writes
 * commits.
 */
export async function lockWorkspaceContentShared(
  tx: Pick<Database, "execute">,
  workspaceId: string,
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended(${`workspace-content-blobs:${workspaceId}`}, 0))`,
  );
}

/**
 * Load exact referenced values, from the session's own rows or, for a row that
 * is a reference, the workspace's shared value. A missing blob is corruption,
 * never an empty value.
 */
export async function readSessionContentBlobs(
  tx: BlobReader,
  scope: Pick<SessionContentScope, "workspaceId" | "sessionId">,
  digests: readonly string[],
): Promise<Map<string, unknown>> {
  const unique = [...new Set(digests)];
  const values = new Map<string, unknown>();
  for (let offset = 0; offset < unique.length; offset += BLOB_STATEMENT_BATCH) {
    const batch = unique.slice(offset, offset + BLOB_STATEMENT_BATCH);
    const rows = await tx
      .select({
        digest: schema.sessionContentBlobs.digest,
        // As text, decoded once here. postgres.js already parses jsonb and
        // drizzle's jsonb column parses a string result again, so a stored
        // string that is itself JSON (a small request body, one chunk) would
        // come back as the object it spells.
        value: sql<
          string | null
        >`coalesce(${schema.sessionContentBlobs.value}, ${schema.workspaceContentBlobs.value})::text`,
      })
      .from(schema.sessionContentBlobs)
      .leftJoin(
        schema.workspaceContentBlobs,
        and(
          sql`${schema.sessionContentBlobs.value} is null`,
          eq(schema.workspaceContentBlobs.workspaceId, schema.sessionContentBlobs.workspaceId),
          eq(schema.workspaceContentBlobs.digest, schema.sessionContentBlobs.digest),
        ),
      )
      .where(
        and(
          eq(schema.sessionContentBlobs.workspaceId, scope.workspaceId),
          eq(schema.sessionContentBlobs.sessionId, scope.sessionId),
          anyOf(schema.sessionContentBlobs.digest, batch),
        ),
      );
    for (const row of rows) {
      if (row.value !== null) values.set(row.digest, JSON.parse(row.value) as unknown);
    }
  }
  for (const digest of unique) {
    if (!values.has(digest)) throw new SessionContentBlobMissingError(digest);
  }
  return values;
}

function isCatalogRefs(value: unknown): value is AttemptToolCatalogContentRefs {
  return (
    !!value &&
    typeof value === "object" &&
    (value as { v?: unknown }).v === SESSION_CONTENT_REFS_VERSION &&
    Array.isArray((value as { entries?: unknown }).entries)
  );
}

function isSnapshotRefs(value: unknown): value is ModelContextSnapshotContentRefs {
  const refs = value as Partial<ModelContextSnapshotContentRefs> | null;
  return (
    !!refs &&
    typeof refs === "object" &&
    refs.v === SESSION_CONTENT_REFS_VERSION &&
    typeof refs.instructions === "string" &&
    typeof refs.layers === "string" &&
    typeof refs.tools === "string" &&
    typeof refs.skills === "string" &&
    (refs.body === null || Array.isArray(refs.body)) &&
    (refs.bodyFields === undefined ||
      (Array.isArray(refs.bodyFields) &&
        refs.body !== null &&
        new Set(refs.bodyFields).size === refs.bodyFields.length &&
        refs.bodyFields.every((field) => SNAPSHOT_CONTENT_FIELDS.has(field))))
  );
}

const SNAPSHOT_CONTENT_FIELDS: ReadonlySet<unknown> = new Set<SnapshotContentField>([
  "instructions",
  "layers",
  "tools",
  "skills",
]);

function invalidBodyField(): never {
  throw new TypeError("Invalid model context body field");
}

function isBodyPath(value: unknown): value is ModelContextBodyPath {
  return (
    Array.isArray(value) &&
    value.every(
      (step) =>
        typeof step === "string" || (typeof step === "number" && Number.isSafeInteger(step)),
    )
  );
}

/** The value at `path`, which must exist. */
function valueAtBodyPath(root: unknown, path: ModelContextBodyPath): unknown {
  let current = root;
  for (const step of path) {
    if (typeof step === "number") {
      if (!Array.isArray(current) || step < 0 || step >= current.length) invalidBodyField();
      current = current[step];
    } else {
      if (
        !current ||
        typeof current !== "object" ||
        Array.isArray(current) ||
        !Object.hasOwn(current, step)
      ) {
        invalidBodyField();
      }
      current = (current as Record<string, unknown>)[step];
    }
  }
  return current;
}

/** Rebuild a field stored as a `ModelContextBodyField` from its parsed body. */
export function resolveModelContextBodyField(field: unknown, body: unknown): unknown {
  if (!field || typeof field !== "object") invalidBodyField();
  if ("concat" in field) {
    const { concat } = field as { concat: unknown };
    if (!Array.isArray(concat)) invalidBodyField();
    return concat
      .map((path: unknown) => {
        if (!isBodyPath(path)) invalidBodyField();
        const text = valueAtBodyPath(body, path);
        if (typeof text !== "string") invalidBodyField();
        return text;
      })
      .join("");
  }
  const { value, splices } = field as { value?: unknown; splices?: unknown };
  if (!("value" in field) || !Array.isArray(splices)) invalidBodyField();
  // The blob value is shared by every reader of this hydration; splice into a copy.
  const result: unknown = structuredClone(value);
  for (const splice of splices) {
    if (!Array.isArray(splice) || splice.length !== 2) invalidBodyField();
    const [to, from] = splice as [unknown, unknown];
    if (!isBodyPath(to) || to.length === 0 || !isBodyPath(from)) invalidBodyField();
    const parent = valueAtBodyPath(result, to.slice(0, -1));
    const key = to[to.length - 1]!;
    if (typeof key === "number") {
      if (!Array.isArray(parent) || key < 0 || key >= parent.length) invalidBodyField();
    } else if (
      !parent ||
      typeof parent !== "object" ||
      Array.isArray(parent) ||
      !Object.hasOwn(parent, key)
    ) {
      invalidBodyField();
    }
    (parent as Record<string | number, unknown>)[key] = valueAtBodyPath(body, from);
  }
  return result;
}

/** Return the exact catalog that was written, from either stored form. Unverified. */
export async function hydrateStoredAttemptToolCatalog(
  tx: BlobReader,
  row: { catalog: unknown; contentRefs: unknown },
): Promise<unknown> {
  if (row.contentRefs === null || row.contentRefs === undefined) return row.catalog;
  if (!isCatalogRefs(row.contentRefs)) throw new TypeError("Invalid tool catalog content refs");
  const catalog = row.catalog as { workspaceId?: unknown; sessionId?: unknown };
  if (typeof catalog.workspaceId !== "string" || typeof catalog.sessionId !== "string") {
    throw new TypeError("Stored tool catalog is missing its session identity");
  }
  const values = await readSessionContentBlobs(
    tx,
    { workspaceId: catalog.workspaceId, sessionId: catalog.sessionId },
    row.contentRefs.entries,
  );
  return {
    ...(row.catalog as Record<string, unknown>),
    entries: row.contentRefs.entries.map((digest) => values.get(digest)),
  };
}

/** Return the exact snapshot that was written, from either stored form. Unverified. */
export async function hydrateStoredModelContextSnapshot(
  tx: BlobReader,
  scope: Pick<SessionContentScope, "workspaceId" | "sessionId">,
  row: { snapshot: unknown; contentRefs: unknown },
): Promise<unknown> {
  if (row.contentRefs === null || row.contentRefs === undefined) return row.snapshot;
  if (!isSnapshotRefs(row.contentRefs)) throw new TypeError("Invalid snapshot content refs");
  const refs = row.contentRefs;
  const values = await readSessionContentBlobs(tx, scope, [
    refs.instructions,
    refs.layers,
    refs.tools,
    refs.skills,
    ...(refs.body ?? []),
  ]);
  return hydrateModelContextSnapshotFromValues(row.snapshot, refs, values);
}

/** The digests a stored snapshot's content refs name, or null when it has none. */
export function modelContextSnapshotRefDigests(contentRefs: unknown): string[] | null {
  if (contentRefs === null || contentRefs === undefined) return null;
  if (!isSnapshotRefs(contentRefs)) throw new TypeError("Invalid snapshot content refs");
  return [
    contentRefs.instructions,
    contentRefs.layers,
    contentRefs.tools,
    contentRefs.skills,
    ...(contentRefs.body ?? []),
  ];
}

/**
 * Rebuild a stored snapshot from blob values already read (the archive bundle
 * keeps blobs as their own rows). Unverified, like the database form.
 */
export function hydrateModelContextSnapshotFromValues(
  snapshot: unknown,
  contentRefs: unknown,
  values: ReadonlyMap<string, unknown>,
): unknown {
  if (contentRefs === null || contentRefs === undefined) return snapshot;
  if (!isSnapshotRefs(contentRefs)) throw new TypeError("Invalid snapshot content refs");
  const refs = contentRefs;
  const stored = snapshot as ModelContextSnapshot;
  const body = refs.body?.map((digest) => values.get(digest) as string).join("") ?? null;
  const bodyFields = new Set(refs.bodyFields ?? []);
  let parsedBody: unknown;
  if (bodyFields.size > 0) {
    try {
      parsedBody = JSON.parse(body!);
    } catch {
      invalidBodyField();
    }
  }
  const field = (name: SnapshotContentField) =>
    bodyFields.has(name)
      ? resolveModelContextBodyField(values.get(refs[name]), parsedBody)
      : values.get(refs[name]);
  return {
    ...stored,
    instructions: field("instructions"),
    layers: field("layers"),
    tools: field("tools"),
    skills: field("skills"),
    ...(stored.providerRequest && body !== null
      ? { providerRequest: { ...stored.providerRequest, body } }
      : {}),
  };
}
