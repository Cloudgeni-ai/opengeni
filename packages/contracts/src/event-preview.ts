/**
 * Canonical bounded representation for explicit session-event previews.
 *
 * Canonical session-event payloads are stored in full. This helper derives a
 * bounded monitoring/public projection without writing that projection back
 * over canonical data. It deliberately has no server-only dependency so the
 * DB, realtime transports, SDK/React, and tests can share one wire contract.
 */

import {
  retainedOutputUnavailable,
  validateRetainedOutputEvidence,
  type RetainedOutputEvidence,
} from "./retained-output";

export const SESSION_EVENT_PAYLOAD_MAX_BYTES = 64 * 1024;

/**
 * Durable ceiling for one `agent.toolCall.output` event. The event is the
 * human/audit record of a tool result; model history keeps its own truncated
 * copy separately. A tool can return far more than anyone ever sees (a shell
 * command printing a 45 MB line, for example), and storing that inline made
 * every later history read load it whole. The budget comfortably exceeds the
 * model-facing tool-output truncation, so the timeline never shows less than
 * the model saw.
 */
export const TOOL_CALL_OUTPUT_EVENT_MAX_BYTES = 256 * 1024;
const TOOL_CALL_OUTPUT_EVENT_STRING_BYTES = 64 * 1024;

const TARGET_PAYLOAD_BYTES = 60 * 1024;
const DEFAULT_STRING_BYTES = 8 * 1024;
const RETRY_STRING_BYTES = 1024;
const DEFAULT_ARRAY_ENTRIES = 40;
const RETRY_ARRAY_ENTRIES = 12;
const DEFAULT_OBJECT_FIELDS = 80;
const RETRY_OBJECT_FIELDS = 32;
const MAX_PREVIEW_DEPTH = 12;
const MAX_PREVIEW_NODES = 512;
const MAX_MEASUREMENT_NODES = 2_048;
const MAX_MEASUREMENT_DEPTH = 64;
const MAX_DETAIL_RECORDS = 24;
const APPROX_BYTES_PER_TOKEN = 4;
const encoder = new TextEncoder();

const IDENTITY_FIELDS = new Set([
  "id",
  "callId",
  "call_id",
  "name",
  "toolName",
  "type",
  "status",
  "code",
  "isError",
  "stream",
  "commandId",
  "sequence",
]);

export type SessionEventBoundarySurface =
  | "durable_audit"
  | "database_guard"
  | "database_read_projection"
  | "http_projection"
  | "nats_legacy_guard"
  | "sse_legacy_guard"
  | "browser_legacy_guard";

export type SessionEventPayloadTruncation = {
  truncated: true;
  surface: SessionEventBoundarySurface;
  reason:
    | "payload_bytes_exceeded"
    | "payload_not_serializable"
    | "payload_measurement_bounded"
    | "inline_media_not_retained"
    | "database_guard";
  originalBytes: number | null;
  deliveredBytes: number;
  /**
   * `null` when the original size is unknown, or when stating the omitted size
   * would itself change `deliveredBytes` so that no exact pair exists.
   */
  omittedBytes: number | null;
  estimatedOriginalTokens: number | null;
  estimatedDeliveredTokens: number;
  fullEvidence: RetainedOutputEvidence;
  details: Array<{
    path: string;
    kind:
      | "string"
      | "array"
      | "object"
      | "depth"
      | "budget"
      | "media"
      | "binary"
      | "unserializable";
    originalBytes?: number;
    deliveredBytes?: number;
    omittedEntries?: number | null;
    mediaType?: string;
  }>;
};

export type BoundSessionEventPayloadOptions = {
  surface?: SessionEventBoundarySurface;
  maxBytes?: number;
  /**
   * Per-string head+tail budget once the payload must be bounded. Defaults to
   * the compact preview budget; larger budgets keep the byte target at maxBytes.
   */
  stringBytes?: number;
  /**
   * Separately trusted durable receipt. Producer payload fields never populate
   * this slot; invalid values fail closed to not_retained.
   */
  fullEvidence?: unknown;
  /**
   * For a receiver of payloads the sender already bounded: return a payload
   * whose truncation metadata states its exact size, and which fits maxBytes,
   * unchanged instead of cutting its preview a second time. Anything unmarked,
   * mis-stated, oversized or not exactly measurable is still bounded.
   */
  keepAlreadyBounded?: boolean;
};

export type SessionEventJsonMeasurement =
  | { bytes: number; reason: null }
  | {
      bytes: null;
      reason: "payload_not_serializable" | "payload_measurement_bounded";
    };

export type SessionEventMediaPreview = {
  type: "media_preview";
  mediaType: string;
  inlineBytes: number | null;
  fullOutputAvailable: false;
  preview: string;
};

type PreviewState = {
  changed: boolean;
  sawMedia: boolean;
  details: SessionEventPayloadTruncation["details"];
  stringBytes: number;
  arrayEntries: number;
  objectFields: number;
  remainingNodes: number;
};

/** UTF-8 bytes used by the JSON wire/storage representation. */
export function sessionEventJsonBytes(value: unknown): number {
  return encoder.encode(stringifyForBoundary(value)).byteLength;
}

/**
 * Inspect a prospective event value without invoking accessors, custom
 * serializers, or allocating its complete JSON representation. A null byte
 * count is explicit: the traversal stopped at the global work/depth boundary
 * or found serialization behavior that must first be normalized.
 */
export function measureSessionEventJson(value: unknown): SessionEventJsonMeasurement {
  return measureJsonBytes(value);
}

/** The same deliberately coarse bytes/4 token estimate used by Codex parity code. */
export function approximateSessionEventTokens(bytes: number): number {
  return Math.ceil(Math.max(0, bytes) / APPROX_BYTES_PER_TOKEN);
}

/** Truthful audit fact for inline media whose source bytes are not durably retained. */
export function sessionEventMediaPreview(
  mediaType: string,
  inlineBytes: number | null,
): SessionEventMediaPreview {
  return {
    type: "media_preview",
    mediaType: mediaType || "application/octet-stream",
    inlineBytes:
      inlineBytes === null
        ? null
        : Math.max(0, Math.floor(Number.isFinite(inlineBytes) ? inlineBytes : 0)),
    fullOutputAvailable: false,
    preview: "Inline media omitted from the audit timeline; source bytes were not retained.",
  };
}

/** Parse a base64 data URL into a compact audit fact without decoding/copying its bytes. */
export function sessionEventMediaPreviewFromDataUrl(
  value: string,
): SessionEventMediaPreview | null {
  const match = /^data:([^;,]+)(?:;[^,]*)?;base64,/i.exec(value);
  if (!match) return null;
  const encodedLength = Math.max(0, value.length - match[0].length);
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return sessionEventMediaPreview(
    match[1] ?? "application/octet-stream",
    Math.max(0, Math.floor((encodedLength * 3) / 4) - padding),
  );
}

/** Read explicit truncation metadata from a bounded object payload. */
export function sessionEventPayloadTruncation(
  payload: unknown,
): SessionEventPayloadTruncation | null {
  if (!isPlainRecord(payload)) return null;
  const value = payload.truncation;
  if (!isPlainRecord(value) || value.truncated !== true) return null;
  return value as SessionEventPayloadTruncation;
}

/**
 * Return a byte-bounded preview payload. Unchanged ordinary payloads retain their
 * reference. Oversized strings/containers get deterministic head+tail previews;
 * inline images/binary values become metadata because `session_events` does not
 * durably retain their source bytes as independently retrievable evidence.
 */
export function boundSessionEventPayload<T>(
  payload: T,
  options: BoundSessionEventPayloadOptions = {},
): T {
  const maxBytes = Math.max(1024, Math.floor(options.maxBytes ?? SESSION_EVENT_PAYLOAD_MAX_BYTES));
  const surface = options.surface ?? "durable_audit";
  const customStringBytes =
    options.stringBytes === undefined
      ? null
      : Math.max(RETRY_STRING_BYTES, Math.floor(options.stringBytes));
  const stringBytes = customStringBytes ?? DEFAULT_STRING_BYTES;
  const retryStringBytes =
    customStringBytes === null
      ? RETRY_STRING_BYTES
      : Math.max(RETRY_STRING_BYTES, Math.floor(customStringBytes / 8));
  const targetBytes =
    customStringBytes === null ? Math.min(maxBytes, TARGET_PAYLOAD_BYTES) : maxBytes;
  const fullEvidence =
    validateRetainedOutputEvidence(options.fullEvidence) ?? retainedOutputUnavailable();
  const originalMeasurement = measureJsonBytes(payload);
  const originalBytes = originalMeasurement.bytes;
  if (
    options.keepAlreadyBounded === true &&
    originalBytes !== null &&
    originalBytes <= maxBytes &&
    sessionEventPayloadTruncation(payload)?.deliveredBytes === originalBytes
  ) {
    return payload;
  }

  let state = previewState(stringBytes, DEFAULT_ARRAY_ENTRIES, DEFAULT_OBJECT_FIELDS);
  let preview = previewValue(payload, state, "$", 0);
  if (!state.changed && originalBytes !== null && originalBytes <= maxBytes) {
    return payload;
  }

  let reason = payloadTruncationReason(originalMeasurement, state);
  let bounded = attachTruncation(
    preview,
    boundaryMetadata(surface, reason, originalBytes, state, fullEvidence),
  );

  let boundedBytes = sessionEventJsonBytes(bounded);
  if (boundedBytes > targetBytes) {
    state = previewState(retryStringBytes, RETRY_ARRAY_ENTRIES, RETRY_OBJECT_FIELDS);
    preview = previewValue(payload, state, "$", 0);
    reason = payloadTruncationReason(originalMeasurement, state);
    bounded = attachTruncation(
      preview,
      boundaryMetadata(surface, reason, originalBytes, state, fullEvidence),
    );
    boundedBytes = sessionEventJsonBytes(bounded);
  }

  if (boundedBytes > maxBytes) {
    const identity = identityPreview(payload);
    state.changed = true;
    recordDetail(state, {
      path: "$",
      kind: "object",
      ...(originalBytes === null ? {} : { originalBytes }),
    });
    bounded = attachTruncation(
      {
        ...identity,
        preview: "[event payload omitted: bounded audit preview exceeded the storage envelope]",
      },
      boundaryMetadata(surface, reason, originalBytes, state, fullEvidence),
    );
    boundedBytes = sessionEventJsonBytes(bounded);
  }

  settleDeliveredSizes(bounded, boundedBytes, maxBytes);
  return bounded as T;
}

/**
 * Write-time bound for durable session events. Only tool-call output has an
 * unbounded producer; it is kept intact up to TOOL_CALL_OUTPUT_EVENT_MAX_BYTES
 * and otherwise stored as an explicit head+tail preview whose `truncation`
 * records the original size. Every other event type is returned unchanged.
 */
export function boundSessionEventPayloadForWrite<T>(type: string, payload: T): T {
  if (type !== "agent.toolCall.output") return payload;
  let bytes: number | null;
  try {
    bytes = sessionEventJsonBytes(payload);
  } catch {
    bytes = null;
  }
  if (bytes !== null && bytes <= TOOL_CALL_OUTPUT_EVENT_MAX_BYTES) return payload;
  return boundSessionEventPayload(payload, {
    surface: "durable_audit",
    maxBytes: TOOL_CALL_OUTPUT_EVENT_MAX_BYTES,
    stringBytes: TOOL_CALL_OUTPUT_EVENT_STRING_BYTES,
  });
}

function previewState(
  stringBytes: number,
  arrayEntries: number,
  objectFields: number,
): PreviewState {
  return {
    changed: false,
    sawMedia: false,
    details: [],
    stringBytes,
    arrayEntries,
    objectFields,
    remainingNodes: MAX_PREVIEW_NODES,
  };
}

function payloadTruncationReason(
  measurement: JsonMeasurement,
  state: PreviewState,
): SessionEventPayloadTruncation["reason"] {
  if (state.sawMedia) return "inline_media_not_retained";
  return measurement.bytes === null ? measurement.reason : "payload_bytes_exceeded";
}

function previewValue(value: unknown, state: PreviewState, path: string, depth: number): unknown {
  if (state.remainingNodes <= 0) {
    state.changed = true;
    recordDetail(state, { path, kind: "budget" });
    return "[nested value omitted at audit preview traversal boundary]";
  }
  state.remainingNodes -= 1;
  if (typeof value === "string") {
    const media = inlineMediaFact(value);
    if (media) {
      state.changed = true;
      state.sawMedia = true;
      recordDetail(state, {
        path,
        kind: "media",
        originalBytes: utf8Bytes(value),
        deliveredBytes: sessionEventJsonBytes(media),
        mediaType: media.mediaType,
      });
      return media;
    }
    const originalBytes = utf8Bytes(value);
    if (originalBytes <= state.stringBytes) return value;
    state.changed = true;
    const delivered = truncateUtf8Middle(value, state.stringBytes, originalBytes);
    recordDetail(state, {
      path,
      kind: "string",
      originalBytes,
      deliveredBytes: utf8Bytes(delivered),
    });
    return delivered;
  }
  if (typeof value === "bigint" || typeof value === "function" || typeof value === "symbol") {
    state.changed = true;
    recordDetail(state, { path, kind: "unserializable" });
    return `[${typeof value} value omitted at audit serialization boundary]`;
  }
  if (value === null || typeof value !== "object") return value;

  const binary = binaryFact(value);
  if (binary) {
    state.changed = true;
    recordDetail(state, {
      path,
      kind: "binary",
      originalBytes: binary.originalBytes,
      deliveredBytes: sessionEventJsonBytes(binary.preview),
    });
    return binary.preview;
  }

  if (depth >= MAX_PREVIEW_DEPTH) {
    state.changed = true;
    recordDetail(state, { path, kind: "depth" });
    return "[nested value omitted at audit preview depth boundary]";
  }

  if (Array.isArray(value)) {
    const keep = Math.max(2, state.arrayEntries);
    if (value.length <= keep) {
      return Array.from({ length: value.length }, (_, index) =>
        previewArrayEntry(value, index, state, path, depth),
      );
    }
    state.changed = true;
    const head = Math.ceil(keep / 2);
    const tail = Math.floor(keep / 2);
    const omitted = value.length - head - tail;
    recordDetail(state, { path, kind: "array", omittedEntries: omitted });
    return [
      ...Array.from({ length: head }, (_, index) =>
        previewArrayEntry(value, index, state, path, depth),
      ),
      { omittedEntries: omitted, preview: "[middle array entries omitted]" },
      ...Array.from({ length: tail }, (_, index) =>
        previewArrayEntry(value, value.length - tail + index, state, path, depth),
      ),
    ];
  }

  if (value instanceof Date) {
    if (!hasCanonicalDateSerialization(value)) {
      state.changed = true;
      recordDetail(state, { path, kind: "unserializable" });
      return "[Date value with custom serialization omitted at audit boundary]";
    }
    try {
      const epoch = Date.prototype.getTime.call(value);
      return Number.isFinite(epoch) ? Date.prototype.toISOString.call(value) : null;
    } catch {
      state.changed = true;
      recordDetail(state, { path, kind: "unserializable" });
      return "[Date value omitted at audit serialization boundary]";
    }
  }

  const record = value as Record<string, unknown>;
  const { entries, omitted, accessorKeys } = selectObjectEntries(record, state.objectFields);
  for (const key of accessorKeys) {
    state.changed = true;
    recordDetail(state, {
      path: `${path}.${key}`,
      kind: "unserializable",
    });
  }
  if (omitted) {
    state.changed = true;
    recordDetail(state, {
      path,
      kind: "object",
      // Counting every remaining field would defeat the traversal bound. `null`
      // is deliberate: at least one field was omitted, but its exact count is
      // unknown because the source was not fully enumerated.
      omittedEntries: null,
    });
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of entries) {
    out[key] = previewValue(entry, state, `${path}.${key}`, depth + 1);
  }
  if (omitted) {
    out.omittedFields = "additional fields omitted; exact count not measured";
  }
  return out;
}

function previewArrayEntry(
  value: unknown[],
  index: number,
  state: PreviewState,
  path: string,
  depth: number,
): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(value, String(index));
  } catch {
    state.changed = true;
    recordDetail(state, { path: `${path}[${index}]`, kind: "unserializable" });
    return "[array element omitted at audit serialization boundary]";
  }
  if (descriptor && !("value" in descriptor)) {
    state.changed = true;
    recordDetail(state, { path: `${path}[${index}]`, kind: "unserializable" });
    return "[array accessor value omitted at audit serialization boundary]";
  }
  return previewValue(
    descriptor && "value" in descriptor ? descriptor.value : undefined,
    state,
    `${path}[${index}]`,
    depth + 1,
  );
}

function selectObjectEntries(
  record: Record<string, unknown>,
  maxFields: number,
): {
  entries: Array<[string, unknown]>;
  omitted: boolean;
  accessorKeys: string[];
} {
  const entries: Array<[string, unknown]> = [];
  const selected = new Set<string>();
  const accessorKeys: string[] = [];
  const select = (key: string): boolean => {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor?.enumerable) return false;
    selected.add(key);
    if ("value" in descriptor) {
      entries.push([key, descriptor.value]);
    } else {
      entries.push([key, "[accessor value omitted at audit serialization boundary]"]);
      accessorKeys.push(key);
    }
    return true;
  };
  try {
    for (const key of IDENTITY_FIELDS) {
      if (entries.length >= maxFields) break;
      select(key);
    }
    for (const key in record) {
      if (!Object.prototype.hasOwnProperty.call(record, key) || selected.has(key)) continue;
      if (entries.length >= maxFields) {
        return { entries, omitted: true, accessorKeys };
      }
      select(key);
    }
  } catch {
    return { entries, omitted: true, accessorKeys };
  }
  return { entries, omitted: false, accessorKeys };
}

function attachTruncation(
  preview: unknown,
  truncation: SessionEventPayloadTruncation,
): Record<string, unknown> {
  if (isPlainRecord(preview)) {
    // `truncation` is reserved boundary metadata. A producer-supplied value is
    // intentionally replaced when the boundary actually omits content.
    return { ...preview, truncation };
  }
  return { value: preview, truncation };
}

function boundaryMetadata(
  surface: SessionEventBoundarySurface,
  reason: SessionEventPayloadTruncation["reason"],
  originalBytes: number | null,
  state: PreviewState,
  fullEvidence: RetainedOutputEvidence,
): SessionEventPayloadTruncation {
  return {
    truncated: true,
    surface,
    reason,
    originalBytes,
    deliveredBytes: 0,
    omittedBytes: originalBytes,
    estimatedOriginalTokens:
      originalBytes === null ? null : approximateSessionEventTokens(originalBytes),
    estimatedDeliveredTokens: 0,
    fullEvidence,
    details: state.details,
  };
}

function settleDeliveredSizes(
  payload: Record<string, unknown>,
  payloadBytes: number,
  maxBytes: number,
): void {
  const truncation = payload.truncation as SessionEventPayloadTruncation;
  convergeDeliveredSizes(truncation, payloadBytes);
  // This should only be reachable when a caller supplies an unusually tiny
  // custom maxBytes. Preserve explicit metadata over an accidental overshoot.
  if (truncation.deliveredBytes > maxBytes) {
    payload.preview = "[event payload omitted at audit byte boundary]";
    for (const key of Object.keys(payload)) {
      if (key !== "preview" && key !== "truncation" && IDENTITY_FIELDS.has(key) === false) {
        delete payload[key];
      }
    }
    truncation.details = truncation.details.slice(0, 4);
    convergeDeliveredSizes(truncation, sessionEventJsonBytes(payload));
  }
}

type DeliveredSizes = Pick<
  SessionEventPayloadTruncation,
  "deliveredBytes" | "omittedBytes" | "estimatedDeliveredTokens"
>;

/**
 * Write the payload's own final size into its metadata. The sizes are part of
 * the JSON they describe, so their digits change the total: this looks for a
 * `deliveredBytes` that still holds once it is written. `payloadBytes` is the
 * JSON size with the sizes the metadata holds now; everything else in the
 * payload is constant, so no further serialization is needed. Always settles.
 */
function convergeDeliveredSizes(
  truncation: SessionEventPayloadTruncation,
  payloadBytes: number,
): void {
  const { originalBytes } = truncation;
  const constantBytes = payloadBytes - deliveredSizeDigits(truncation);
  const sizesFor = (deliveredBytes: number): DeliveredSizes => ({
    deliveredBytes,
    omittedBytes: originalBytes === null ? null : Math.max(0, originalBytes - deliveredBytes),
    estimatedDeliveredTokens: approximateSessionEventTokens(deliveredBytes),
  });
  const isExact = (sizes: DeliveredSizes): boolean =>
    constantBytes + deliveredSizeDigits(sizes) === sizes.deliveredBytes;

  // More than one size can be exact. Re-measuring from the current sizes picks
  // the one it always has, which keeps projections of stored events (some are
  // model input) byte-identical.
  let sizes: DeliveredSizes = truncation;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const next = sizesFor(constantBytes + deliveredSizeDigits(sizes));
    if (isExact(next)) {
      Object.assign(truncation, next);
      return;
    }
    sizes = next;
  }

  // Re-measuring can alternate forever between two sizes when `omittedBytes`
  // gains a digit as `deliveredBytes` loses one. Try every possible size.
  const first = constantBytes + MIN_DELIVERED_SIZE_DIGITS;
  const last = constantBytes + MAX_DELIVERED_SIZE_DIGITS;
  for (let deliveredBytes = first; deliveredBytes <= last; deliveredBytes += 1) {
    const candidate = sizesFor(deliveredBytes);
    if (isExact(candidate)) {
      Object.assign(truncation, candidate);
      return;
    }
  }
  // No exact size exists with `omittedBytes` stated, so leave it unstated. The
  // remaining digits grow by at most one per extra byte, so one always fits.
  for (let deliveredBytes = first; deliveredBytes <= last; deliveredBytes += 1) {
    const candidate = { ...sizesFor(deliveredBytes), omittedBytes: null };
    if (isExact(candidate)) {
      Object.assign(truncation, candidate);
      return;
    }
  }
}

/** One digit each, and three safe integers. */
const MIN_DELIVERED_SIZE_DIGITS = 3;
const MAX_DELIVERED_SIZE_DIGITS = 48;

function deliveredSizeDigits(sizes: DeliveredSizes): number {
  return (
    String(sizes.deliveredBytes).length +
    String(sizes.omittedBytes).length +
    String(sizes.estimatedDeliveredTokens).length
  );
}

function recordDetail(
  state: PreviewState,
  detail: SessionEventPayloadTruncation["details"][number],
): void {
  if (state.details.length < MAX_DETAIL_RECORDS) state.details.push(detail);
}

function identityPreview(value: unknown): Record<string, unknown> {
  if (!isPlainRecord(value)) return {};
  const out: Record<string, unknown> = {};
  for (const key of IDENTITY_FIELDS) {
    let field: unknown;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !("value" in descriptor)) continue;
      field = descriptor.value;
    } catch {
      continue;
    }
    if (typeof field === "string") {
      out[key] = truncateUtf8Middle(field, 256, utf8Bytes(field));
    } else if (typeof field === "number" || typeof field === "boolean" || field === null) {
      out[key] = field;
    }
  }
  return out;
}

function inlineMediaFact(value: string): SessionEventMediaPreview | null {
  return sessionEventMediaPreviewFromDataUrl(value);
}

function binaryFact(value: object): {
  originalBytes: number;
  preview: {
    type: "binary_preview";
    byteLength: number;
    fullOutputAvailable: false;
    preview: string;
  };
} | null {
  if (ArrayBuffer.isView(value)) {
    return {
      originalBytes: value.byteLength,
      preview: {
        type: "binary_preview",
        byteLength: value.byteLength,
        fullOutputAvailable: false,
        preview: "Inline binary value omitted from the audit timeline; bytes were not retained.",
      },
    };
  }
  if (value instanceof ArrayBuffer) {
    return {
      originalBytes: value.byteLength,
      preview: {
        type: "binary_preview",
        byteLength: value.byteLength,
        fullOutputAvailable: false,
        preview: "Inline binary value omitted from the audit timeline; bytes were not retained.",
      },
    };
  }
  return null;
}

function truncateUtf8Middle(
  value: string,
  maxBytes: number,
  knownBytes = utf8Bytes(value),
): string {
  if (knownBytes <= maxBytes) return value;
  let omittedBytes = Math.max(0, knownBytes - maxBytes);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const marker = `…[${omittedBytes} bytes omitted]…`;
    const contentBudget = Math.max(0, maxBytes - utf8Bytes(marker));
    if (contentBudget === 0) return marker;
    const left = utf8Prefix(value, Math.floor(contentBudget / 2));
    const right = utf8Suffix(value, contentBudget - left.bytes);
    const exactOmittedBytes = Math.max(0, knownBytes - left.bytes - right.bytes);
    if (exactOmittedBytes === omittedBytes) {
      return `${value.slice(0, left.end)}${marker}${value.slice(right.start)}`;
    }
    omittedBytes = exactOmittedBytes;
  }

  const marker = `…[${omittedBytes} bytes omitted]…`;
  const contentBudget = Math.max(0, maxBytes - utf8Bytes(marker));
  const left = utf8Prefix(value, Math.floor(contentBudget / 2));
  const right = utf8Suffix(value, contentBudget - left.bytes);
  return `${value.slice(0, left.end)}${marker}${value.slice(right.start)}`;
}

function utf8Prefix(value: string, maxBytes: number): { end: number; bytes: number } {
  let end = 0;
  let bytes = 0;
  while (end < value.length) {
    const unit = utf8UnitAt(value, end);
    if (bytes + unit.bytes > maxBytes) break;
    bytes += unit.bytes;
    end += unit.codeUnits;
  }
  return { end, bytes };
}

function utf8Suffix(value: string, maxBytes: number): { start: number; bytes: number } {
  let start = value.length;
  let bytes = 0;
  while (start > 0) {
    const unit = utf8UnitBefore(value, start);
    if (bytes + unit.bytes > maxBytes) break;
    bytes += unit.bytes;
    start -= unit.codeUnits;
  }
  return { start, bytes };
}

function utf8UnitAt(value: string, index: number): { codeUnits: number; bytes: number } {
  const code = value.charCodeAt(index);
  if (code <= 0x7f) return { codeUnits: 1, bytes: 1 };
  if (code <= 0x7ff) return { codeUnits: 1, bytes: 2 };
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
    if (next >= 0xdc00 && next <= 0xdfff) {
      return { codeUnits: 2, bytes: 4 };
    }
  }
  return { codeUnits: 1, bytes: 3 };
}

function utf8UnitBefore(value: string, end: number): { codeUnits: number; bytes: number } {
  const code = value.charCodeAt(end - 1);
  if (code >= 0xdc00 && code <= 0xdfff && end >= 2) {
    const previous = value.charCodeAt(end - 2);
    if (previous >= 0xd800 && previous <= 0xdbff) {
      return { codeUnits: 2, bytes: 4 };
    }
  }
  if (code <= 0x7f) return { codeUnits: 1, bytes: 1 };
  if (code <= 0x7ff) return { codeUnits: 1, bytes: 2 };
  return { codeUnits: 1, bytes: 3 };
}

function utf8Bytes(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length;) {
    const unit = utf8UnitAt(value, index);
    bytes += unit.bytes;
    index += unit.codeUnits;
  }
  return bytes;
}

/**
 * Count the JSON wire bytes without first allocating the complete JSON string.
 * A global node budget prevents an adversarial broad graph from moving the
 * durable 64 KiB bound into an unbounded measurement pass. `null` means exact
 * source size is unknown; callers expose that truth instead of measuring a
 * placeholder or claiming a lower bound is exact.
 */
type JsonMeasurement = SessionEventJsonMeasurement;

function measureJsonBytes(value: unknown): JsonMeasurement {
  const state: JsonMeasurementState = {
    remainingNodes: MAX_MEASUREMENT_NODES,
    seen: new WeakSet<object>(),
    failureReason: null,
  };
  try {
    const bytes = measureJsonValue(value, state, "top", 0);
    return bytes === null
      ? {
          bytes: null,
          reason: state.failureReason ?? "payload_measurement_bounded",
        }
      : { bytes, reason: null };
  } catch {
    return { bytes: null, reason: "payload_measurement_bounded" };
  }
}

type JsonMeasurementState = {
  remainingNodes: number;
  seen: WeakSet<object>;
  failureReason: "payload_not_serializable" | "payload_measurement_bounded" | null;
};

function measureJsonValue(
  value: unknown,
  state: JsonMeasurementState,
  position: "top" | "array" | "object",
  depth: number,
): number | null {
  if (state.remainingNodes <= 0 || depth > MAX_MEASUREMENT_DEPTH) {
    return failJsonMeasurement(state, "payload_measurement_bounded");
  }
  state.remainingNodes -= 1;
  if (value === null) return 4;
  if (typeof value === "string") return jsonStringBytes(value);
  if (typeof value === "boolean") return value ? 4 : 5;
  if (typeof value === "number") {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? null : serialized.length;
  }
  if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") {
    return position === "array" ? 4 : failJsonMeasurement(state, "payload_not_serializable");
  }
  if (typeof value === "bigint") {
    return failJsonMeasurement(state, "payload_not_serializable");
  }
  if (typeof value !== "object") {
    return failJsonMeasurement(state, "payload_not_serializable");
  }
  if (value instanceof Date) {
    if (!hasCanonicalDateSerialization(value)) {
      return failJsonMeasurement(state, "payload_measurement_bounded");
    }
    try {
      const epoch = Date.prototype.getTime.call(value);
      return Number.isFinite(epoch) ? jsonStringBytes(Date.prototype.toISOString.call(value)) : 4;
    } catch {
      return failJsonMeasurement(state, "payload_not_serializable");
    }
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return failJsonMeasurement(state, "payload_measurement_bounded");
  }
  if (state.seen.has(value)) {
    return failJsonMeasurement(state, "payload_not_serializable");
  }
  state.seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) {
        return failJsonMeasurement(state, "payload_measurement_bounded");
      }
      const toJson = Object.getOwnPropertyDescriptor(value, "toJSON");
      if (toJson && ("get" in toJson || typeof toJson.value === "function")) {
        return failJsonMeasurement(state, "payload_measurement_bounded");
      }
      if (value.length > state.remainingNodes) {
        return failJsonMeasurement(state, "payload_measurement_bounded");
      }
      let bytes = 2;
      for (let index = 0; index < value.length; index += 1) {
        if (index > 0) bytes += 1;
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (descriptor && !("value" in descriptor)) {
          return failJsonMeasurement(state, "payload_measurement_bounded");
        }
        const entry = descriptor && "value" in descriptor ? descriptor.value : undefined;
        const measured = measureJsonValue(entry, state, "array", depth + 1);
        if (measured === null) return null;
        bytes += measured;
      }
      return bytes;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return failJsonMeasurement(state, "payload_measurement_bounded");
    }
    const toJson = Object.getOwnPropertyDescriptor(value, "toJSON");
    if (toJson && ("get" in toJson || typeof toJson.value === "function")) {
      return failJsonMeasurement(state, "payload_measurement_bounded");
    }
    let bytes = 2;
    let fields = 0;
    try {
      for (const key in value as Record<string, unknown>) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        if (state.remainingNodes <= 0) {
          return failJsonMeasurement(state, "payload_measurement_bounded");
        }
        // A property consumes traversal work even when JSON.stringify would
        // omit its value. Without this decrement a broad object containing
        // only undefined/functions/symbols bypasses the global node budget.
        state.remainingNodes -= 1;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !("value" in descriptor)) {
          return failJsonMeasurement(state, "payload_measurement_bounded");
        }
        const entry = descriptor.value;
        if (
          typeof entry === "undefined" ||
          typeof entry === "function" ||
          typeof entry === "symbol"
        ) {
          continue;
        }
        const measured = measureJsonValue(entry, state, "object", depth + 1);
        if (measured === null) return null;
        if (fields > 0) bytes += 1;
        bytes += jsonStringBytes(key) + 1 + measured;
        fields += 1;
      }
    } catch {
      return null;
    }
    return bytes;
  } finally {
    state.seen.delete(value);
  }
}

function hasCanonicalDateSerialization(value: Date): boolean {
  try {
    if (Object.getPrototypeOf(value) !== Date.prototype) return false;
    // JSON.stringify performs an ordinary property lookup for toJSON. Any own
    // shadow (data or accessor) changes that behavior and must not be invoked.
    return Object.getOwnPropertyDescriptor(value, "toJSON") === undefined;
  } catch {
    return false;
  }
}

function failJsonMeasurement(
  state: JsonMeasurementState,
  reason: Exclude<JsonMeasurement, { bytes: number }>["reason"],
): null {
  state.failureReason ??= reason;
  return null;
}

function jsonStringBytes(value: string): number {
  let bytes = 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      bytes += 2;
    } else if (code <= 0x1f) {
      bytes += 6;
    } else if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        // JSON.stringify escapes lone surrogates as six ASCII bytes.
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function serializeForBoundary(value: unknown): {
  value: string;
  serializable: boolean;
} {
  try {
    const serialized = JSON.stringify(value);
    return {
      value: serialized === undefined ? "null" : serialized,
      serializable: serialized !== undefined,
    };
  } catch {
    return {
      value: JSON.stringify("[unserializable event payload omitted]"),
      serializable: false,
    };
  }
}

function stringifyForBoundary(value: unknown): string {
  return serializeForBoundary(value).value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
