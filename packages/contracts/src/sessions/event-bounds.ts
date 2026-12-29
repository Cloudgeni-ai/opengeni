import {
  type SessionEventBoundarySurface,
  boundSessionEventPayload,
  measureSessionEventJson,
  sessionEventJsonBytes,
} from "../event-preview";
import type { SessionEvent } from "./events";
import { SESSION_OPERATION_KEY_MAX_CHARS } from "./tenancy";

export const SESSION_EVENT_TYPE_MAX_BYTES = 256;

export const SESSION_EVENT_CLIENT_EVENT_ID_MAX_BYTES = SESSION_OPERATION_KEY_MAX_CHARS * 4;

export const SESSION_EVENT_DUPLICATE_REASON_MAX_BYTES = 4 * 1024;

export const SESSION_EVENT_ENVELOPE_MAX_BYTES = 80 * 1024;

export type BoundSessionEventOptions = {
  surface?: SessionEventBoundarySurface;
  maxBytes?: number;
  /** See `BoundSessionEventPayloadOptions.keepAlreadyBounded`. */
  keepAlreadyBounded?: boolean;
};

/**
 * Canonical lossy projection for a complete session event. Payload bounds alone
 * are insufficient: a malformed retained row can also carry an oversized type,
 * client id, or duplicate diagnostic. Keep cursor/UUID identity intact, bound
 * every free-form envelope string, and assert the exact final JSON envelope.
 */
export function boundSessionEvent(
  event: SessionEvent,
  options: BoundSessionEventOptions = {},
): SessionEvent {
  const surface = options.surface ?? "durable_audit";
  const maxBytes = Math.max(8 * 1024, options.maxBytes ?? SESSION_EVENT_ENVELOPE_MAX_BYTES);
  // Never stringify the untrusted complete event. Measurement has one global
  // work budget and never invokes accessors/custom toJSON; serialization is
  // permitted only after the compact projection below has been constructed.
  const originalBytes = measureSessionEventJson(event).bytes;
  const source = sessionEventOwnDataFields(event);
  const id = canonicalSessionEventUuid(source.id, SESSION_EVENT_ZERO_UUID);
  const workspaceId = canonicalSessionEventUuid(source.workspaceId, SESSION_EVENT_ZERO_UUID);
  const sessionId = canonicalSessionEventUuid(source.sessionId, SESSION_EVENT_ZERO_UUID);
  const sequence =
    source.sequence.readable &&
    typeof source.sequence.value === "number" &&
    Number.isSafeInteger(source.sequence.value) &&
    source.sequence.value > 0
      ? source.sequence.value
      : 1;
  const occurredAt =
    source.occurredAt.readable &&
    typeof source.occurredAt.value === "string" &&
    sessionEventUtf8Bytes(source.occurredAt.value) <= 256
      ? source.occurredAt.value
      : "1970-01-01T00:00:00.000Z";
  const rawType = source.type.readable ? source.type.value : undefined;
  const typeIsSafe =
    typeof rawType === "string" &&
    sessionEventUtf8Bytes(rawType) <= SESSION_EVENT_TYPE_MAX_BYTES &&
    !rawType.includes("\n") &&
    !rawType.includes("\r");
  const rawClientEventId = source.clientEventId.readable ? source.clientEventId.value : undefined;
  const clientEventId = boundOptionalSessionEventText(
    typeof rawClientEventId === "string" || rawClientEventId === null
      ? rawClientEventId
      : undefined,
    SESSION_EVENT_CLIENT_EVENT_ID_MAX_BYTES,
  );
  const rawTurnAssociation = source.turnAssociation.readable
    ? source.turnAssociation.value
    : undefined;
  const turnAssociation =
    rawTurnAssociation === null ||
    rawTurnAssociation === undefined ||
    rawTurnAssociation === "current" ||
    rawTurnAssociation === "late_rejected" ||
    rawTurnAssociation === "duplicate"
      ? rawTurnAssociation
      : null;
  const rawDuplicateReason = source.duplicateReason.readable
    ? source.duplicateReason.value
    : undefined;
  const duplicateReason = boundOptionalSessionEventText(
    typeof rawDuplicateReason === "string" || rawDuplicateReason === null
      ? rawDuplicateReason
      : undefined,
    SESSION_EVENT_DUPLICATE_REASON_MAX_BYTES,
  );
  const turnId = canonicalOptionalSessionEventUuid(source.turnId);
  const turnGeneration = canonicalSessionEventGeneration(source.turnGeneration);
  const turnAttemptId = canonicalOptionalSessionEventUuid(source.turnAttemptId);
  const duplicateOfEventId = canonicalOptionalSessionEventUuid(source.duplicateOfEventId);
  const rawCoveredThrough = source.coveredThrough.readable
    ? source.coveredThrough.value
    : undefined;
  const coveredThrough =
    typeof rawCoveredThrough === "number" &&
    Number.isSafeInteger(rawCoveredThrough) &&
    rawCoveredThrough >= sequence
      ? rawCoveredThrough
      : undefined;
  const envelopeFields = [
    sessionEventCustomSerializerProjection(event),
    sessionEventAdditionalTopLevelFieldProjection(event),
    !typeIsSafe
      ? sessionEventEnvelopeFieldProjection(
          "type",
          rawType,
          "session.event.envelope_omitted",
          source.type.readable,
        )
      : null,
    !source.clientEventId.readable || rawClientEventId !== clientEventId
      ? sessionEventEnvelopeFieldProjection(
          "clientEventId",
          rawClientEventId,
          clientEventId,
          source.clientEventId.readable,
        )
      : null,
    !source.turnAssociation.readable || rawTurnAssociation !== turnAssociation
      ? sessionEventEnvelopeFieldProjection(
          "turnAssociation",
          rawTurnAssociation,
          turnAssociation,
          source.turnAssociation.readable,
        )
      : null,
    !source.duplicateReason.readable || rawDuplicateReason !== duplicateReason
      ? sessionEventEnvelopeFieldProjection(
          "duplicateReason",
          rawDuplicateReason,
          duplicateReason,
          source.duplicateReason.readable,
        )
      : null,
    !source.coveredThrough.readable || rawCoveredThrough !== coveredThrough
      ? sessionEventEnvelopeFieldProjection(
          "coveredThrough",
          rawCoveredThrough,
          coveredThrough,
          source.coveredThrough.readable,
        )
      : null,
    ...sessionEventCanonicalFieldProjections(source, {
      id,
      workspaceId,
      sessionId,
      sequence,
      occurredAt,
    }),
    ...sessionEventOptionalFieldProjections(source, {
      turnId,
      turnGeneration,
      turnAttemptId,
      duplicateOfEventId,
    }),
    !source.payload.readable
      ? sessionEventEnvelopeFieldProjection("payload", undefined, null, false)
      : null,
  ].filter((field) => field !== null);
  const rawPayload = source.payload.readable
    ? source.payload.value
    : "[event payload accessor omitted at bounded projection boundary]";
  const payload =
    envelopeFields.length === 0
      ? boundSessionEventPayload(rawPayload, {
          surface,
          keepAlreadyBounded: options.keepAlreadyBounded === true,
        })
      : boundSessionEventPayload(
          {
            preview: "[legacy event envelope normalized at bounded projection boundary]",
            originalEventBytes: originalBytes,
            originalType: typeof rawType === "string" ? boundSessionEventText(rawType, 256) : null,
            envelopeProjection: {
              truncated: true,
              surface,
              fields: envelopeFields,
            },
            fullEvidence: { available: false, reason: "not_retained" },
          },
          { surface, maxBytes: 8 * 1024 },
        );
  const bounded: SessionEvent = {
    id,
    workspaceId,
    sessionId,
    sequence,
    ...(coveredThrough === undefined ? {} : { coveredThrough }),
    type: typeIsSafe ? (rawType as SessionEvent["type"]) : "session.event.envelope_omitted",
    payload,
    occurredAt,
    ...(sessionEventShouldEmitOptionalField(source.clientEventId) ? { clientEventId } : {}),
    ...(sessionEventShouldEmitOptionalField(source.turnId) ? { turnId } : {}),
    ...(sessionEventShouldEmitOptionalField(source.turnGeneration) ? { turnGeneration } : {}),
    ...(sessionEventShouldEmitOptionalField(source.turnAttemptId) ? { turnAttemptId } : {}),
    ...(sessionEventShouldEmitOptionalField(source.turnAssociation) ? { turnAssociation } : {}),
    ...(sessionEventShouldEmitOptionalField(source.duplicateOfEventId)
      ? { duplicateOfEventId }
      : {}),
    ...(sessionEventShouldEmitOptionalField(source.duplicateReason) ? { duplicateReason } : {}),
  };
  if (sessionEventJsonBytes(bounded) <= maxBytes) return bounded;

  const fallback: SessionEvent = {
    id,
    workspaceId,
    sessionId,
    sequence,
    ...(coveredThrough === undefined ? {} : { coveredThrough }),
    type: "session.event.envelope_omitted",
    payload: boundSessionEventPayload(
      {
        preview: "[legacy event envelope omitted at bounded projection boundary]",
        originalEventBytes: originalBytes,
        originalType: typeof rawType === "string" ? boundSessionEventText(rawType, 256) : null,
        fullEvidence: { available: false, reason: "not_retained" },
      },
      { surface, maxBytes: 4 * 1024 },
    ),
    occurredAt,
    ...(sessionEventShouldEmitOptionalField(source.clientEventId) ? { clientEventId } : {}),
    ...(sessionEventShouldEmitOptionalField(source.turnId) ? { turnId } : {}),
    ...(sessionEventShouldEmitOptionalField(source.turnGeneration) ? { turnGeneration } : {}),
    ...(sessionEventShouldEmitOptionalField(source.turnAttemptId) ? { turnAttemptId } : {}),
    ...(sessionEventShouldEmitOptionalField(source.turnAssociation) ? { turnAssociation } : {}),
    ...(sessionEventShouldEmitOptionalField(source.duplicateOfEventId)
      ? { duplicateOfEventId }
      : {}),
    ...(sessionEventShouldEmitOptionalField(source.duplicateReason) ? { duplicateReason } : {}),
  };
  const deliveredBytes = sessionEventJsonBytes(fallback);
  if (deliveredBytes > maxBytes) {
    throw new RangeError(
      `Bounded session event exceeds its final envelope (${deliveredBytes} > ${maxBytes} bytes)`,
    );
  }
  return fallback;
}

function sessionEventEnvelopeFieldProjection(
  field: string,
  original: unknown,
  delivered: unknown,
  originalReadable = true,
): { field: string; originalBytes: number | null; deliveredBytes: number } {
  return {
    field,
    originalBytes: originalReadable
      ? typeof original === "string"
        ? sessionEventUtf8Bytes(original)
        : typeof original === "number" || typeof original === "boolean"
          ? sessionEventJsonBytes(original)
          : original === null || original === undefined
            ? 0
            : null
      : null,
    deliveredBytes:
      typeof delivered === "string"
        ? sessionEventUtf8Bytes(delivered)
        : typeof delivered === "number" || typeof delivered === "boolean"
          ? sessionEventJsonBytes(delivered)
          : 0,
  };
}

function sessionEventCustomSerializerProjection(
  event: SessionEvent,
): { field: string; originalBytes: null; deliveredBytes: 0 } | null {
  const projection = {
    field: "toJSON",
    originalBytes: null,
    deliveredBytes: 0,
  } as const;
  let candidate: object | null = event;
  try {
    for (let depth = 0; depth <= SESSION_EVENT_PROTOTYPE_MAX_DEPTH; depth += 1) {
      if (candidate === null) return null;
      const descriptor = Object.getOwnPropertyDescriptor(candidate, "toJSON");
      if (descriptor) {
        // JSON.stringify performs an ordinary lookup, so an accessor is both
        // executable behavior and an unknown possible serializer. A data
        // property shadows the rest of the chain and is relevant only when it
        // is callable.
        return !("value" in descriptor) || typeof descriptor.value === "function"
          ? projection
          : null;
      }
      candidate = Object.getPrototypeOf(candidate);
    }
    // A hostile or malformed prototype chain that exceeds the fixed lookup
    // budget cannot prove the absence of inherited serialization behavior.
    return projection;
  } catch {
    return projection;
  }
}

const SESSION_EVENT_PROTOTYPE_MAX_DEPTH = 32;

const SESSION_EVENT_ZERO_UUID = "00000000-0000-4000-8000-000000000000";

const SESSION_EVENT_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const SESSION_EVENT_OWN_DATA_FIELDS = [
  "id",
  "workspaceId",
  "sessionId",
  "sequence",
  "coveredThrough",
  "type",
  "payload",
  "occurredAt",
  "clientEventId",
  "turnId",
  "turnGeneration",
  "turnAttemptId",
  "turnAssociation",
  "duplicateOfEventId",
  "duplicateReason",
] as const satisfies readonly (keyof SessionEvent)[];

const SESSION_EVENT_KNOWN_ENUMERABLE_FIELDS = new Set<string>([
  ...SESSION_EVENT_OWN_DATA_FIELDS,
  "toJSON",
]);

/**
 * Detect future/legacy own enumerable envelope fields without reading their
 * values. There can be at most the fixed known-key cardinality before an
 * additional key must be observed, so the source-level iterator is bounded.
 * A proxy/enumeration failure is conservatively surfaced as unknown loss.
 */
function sessionEventAdditionalTopLevelFieldProjection(
  event: SessionEvent,
): { field: string; originalBytes: null; deliveredBytes: 0 } | null {
  const projection = {
    field: "additionalTopLevelFields",
    originalBytes: null,
    deliveredBytes: 0,
  } as const;
  let inspected = 0;
  try {
    for (const key in event as SessionEvent & Record<string, unknown>) {
      inspected += 1;
      if (inspected > SESSION_EVENT_KNOWN_ENUMERABLE_FIELDS.size + 1) return projection;
      const descriptor = Object.getOwnPropertyDescriptor(event, key);
      if (descriptor?.enumerable && !SESSION_EVENT_KNOWN_ENUMERABLE_FIELDS.has(key)) {
        return projection;
      }
    }
    return null;
  } catch {
    return projection;
  }
}

type SessionEventOwnField = { readable: true; value: unknown } | { readable: false };

type SessionEventOwnDataFields = Record<keyof SessionEvent, SessionEventOwnField>;

function sessionEventOwnDataFields(event: SessionEvent): SessionEventOwnDataFields {
  return Object.fromEntries(
    SESSION_EVENT_OWN_DATA_FIELDS.map((key) => {
      try {
        const descriptor = Object.getOwnPropertyDescriptor(event, key);
        if (!descriptor) return [key, { readable: true, value: undefined }];
        return [
          key,
          "value" in descriptor ? { readable: true, value: descriptor.value } : { readable: false },
        ];
      } catch {
        return [key, { readable: false }];
      }
    }),
  ) as SessionEventOwnDataFields;
}

function canonicalSessionEventUuid(field: SessionEventOwnField, fallback: string): string {
  return field.readable &&
    typeof field.value === "string" &&
    SESSION_EVENT_UUID_PATTERN.test(field.value)
    ? field.value
    : fallback;
}

function canonicalOptionalSessionEventUuid(field: SessionEventOwnField): string | null {
  return field.readable &&
    typeof field.value === "string" &&
    SESSION_EVENT_UUID_PATTERN.test(field.value)
    ? field.value
    : null;
}

function canonicalSessionEventGeneration(field: SessionEventOwnField): number | null {
  return field.readable &&
    typeof field.value === "number" &&
    Number.isSafeInteger(field.value) &&
    field.value >= 0
    ? field.value
    : null;
}

function sessionEventShouldEmitOptionalField(field: SessionEventOwnField): boolean {
  return !field.readable || field.value !== undefined;
}

function sessionEventCanonicalFieldProjections(
  source: SessionEventOwnDataFields,
  delivered: {
    id: string;
    workspaceId: string;
    sessionId: string;
    sequence: number;
    occurredAt: string;
  },
): Array<{
  field: string;
  originalBytes: number | null;
  deliveredBytes: number;
}> {
  return (["id", "workspaceId", "sessionId", "sequence", "occurredAt"] as const).flatMap(
    (field) => {
      const original = source[field].readable ? source[field].value : undefined;
      return source[field].readable && original === delivered[field]
        ? []
        : [
            sessionEventEnvelopeFieldProjection(
              field,
              original,
              delivered[field],
              source[field].readable,
            ),
          ];
    },
  );
}

function sessionEventOptionalFieldProjections(
  source: SessionEventOwnDataFields,
  delivered: {
    turnId: string | null;
    turnGeneration: number | null;
    turnAttemptId: string | null;
    duplicateOfEventId: string | null;
  },
): Array<{
  field: string;
  originalBytes: number | null;
  deliveredBytes: number;
}> {
  return (["turnId", "turnGeneration", "turnAttemptId", "duplicateOfEventId"] as const).flatMap(
    (field) => {
      const original = source[field].readable ? source[field].value : undefined;
      const canonicalOriginal = original ?? null;
      return source[field].readable && canonicalOriginal === delivered[field]
        ? []
        : [
            sessionEventEnvelopeFieldProjection(
              field,
              original,
              delivered[field],
              source[field].readable,
            ),
          ];
    },
  );
}

function boundOptionalSessionEventText<T extends string | null | undefined>(
  value: T,
  maxBytes: number,
): T {
  return (typeof value === "string" ? boundSessionEventText(value, maxBytes) : value) as T;
}

function boundSessionEventText(value: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const bytes = encoder.encode(value);
  if (bytes.byteLength <= maxBytes) return value;
  const marker = "…[truncated]";
  const markerBytes = encoder.encode(marker).byteLength;
  const prefixBudget = Math.max(0, maxBytes - markerBytes);
  let prefixEnd = Math.min(prefixBudget, bytes.byteLength);
  while (prefixEnd > 0 && prefixEnd < bytes.byteLength && (bytes[prefixEnd]! & 0xc0) === 0x80) {
    prefixEnd -= 1;
  }
  return `${decoder.decode(bytes.subarray(0, prefixEnd))}${marker}`;
}

function sessionEventUtf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
