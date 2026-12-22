import {
  DOCX_MEDIA_TYPE,
  type DocumentFidelityIssue,
  type DocumentLossPreservationEnvelope,
  type DocumentOpaqueContent,
} from "../document-docx-api";
import { MAX_DOCX_SOURCE_BYTES, assertPlainDataRecord } from "./options";

export function hasOpaqueContent(content: DocumentOpaqueContent): boolean {
  return (
    content.parts.length > 0 || content.relationships.length > 0 || content.contentTypes.length > 0
  );
}

export function opaqueContentIssue(
  content: DocumentOpaqueContent,
  severity: DocumentFidelityIssue["severity"],
): DocumentFidelityIssue {
  return {
    code: severity === "warning" ? "content-preserved-in-source" : "content-will-be-discarded",
    severity,
    feature: "opaque-ooxml",
    message:
      severity === "warning"
        ? "The DOCX contains bounded inert OOXML outside the editable model; unchanged export preserves the package byte-for-byte"
        : "The DOCX contains bounded inert OOXML outside the editable model and cannot be imported under the requested strict fidelity policy",
    ...cloneOpaqueContent(content),
  };
}

export function cloneOpaqueContent(content: DocumentOpaqueContent): DocumentOpaqueContent {
  return {
    parts: [...content.parts],
    relationships: content.relationships.map((relationship) => ({ ...relationship })),
    contentTypes: content.contentTypes.map((contentType) => ({ ...contentType })),
  };
}

export function sameOpaqueContent(
  left: DocumentOpaqueContent,
  right: DocumentOpaqueContent,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function normalizeLossPreservationEnvelope(
  value: unknown,
): DocumentLossPreservationEnvelope {
  assertPlainDataRecord(
    value,
    new Set([
      "version",
      "mediaType",
      "sourceBytes",
      "sourceDigest",
      "opaqueContent",
      "modelDigest",
    ]),
    "DOCX loss-preservation envelope",
  );
  if (value.version !== 1 || value.mediaType !== DOCX_MEDIA_TYPE) {
    throw new TypeError("DOCX loss-preservation envelope version or media type is invalid");
  }
  if (
    !(value.sourceBytes instanceof Uint8Array) ||
    Object.getPrototypeOf(value.sourceBytes) !== Uint8Array.prototype ||
    value.sourceBytes.byteLength > MAX_DOCX_SOURCE_BYTES
  )
    throw new TypeError("DOCX loss-preservation sourceBytes must be a bounded Uint8Array");
  if (typeof value.sourceDigest !== "string" || !/^[0-9a-f]{64}$/.test(value.sourceDigest)) {
    throw new TypeError("DOCX loss-preservation sourceDigest must be canonical SHA-256");
  }
  if (typeof value.modelDigest !== "string" || !/^[0-9a-f]{64}$/.test(value.modelDigest)) {
    throw new TypeError("DOCX loss-preservation modelDigest must be canonical SHA-256");
  }
  const opaqueContent = normalizeOpaqueContent(value.opaqueContent);
  if (!hasOpaqueContent(opaqueContent)) {
    throw new TypeError("DOCX loss-preservation envelope contains no opaque content");
  }
  return {
    version: 1,
    mediaType: DOCX_MEDIA_TYPE,
    sourceBytes: value.sourceBytes.slice(),
    sourceDigest: value.sourceDigest,
    opaqueContent,
    modelDigest: value.modelDigest,
  };
}

function normalizeOpaqueContent(value: unknown): DocumentOpaqueContent {
  assertPlainDataRecord(
    value,
    new Set(["parts", "relationships", "contentTypes"]),
    "DOCX opaque-content metadata",
  );
  const parts = denseDataArray(value.parts, 1_024, "DOCX opaque part list").map((part) => {
    if (typeof part !== "string" || part.length === 0 || part.length > 1_025) {
      throw new TypeError("DOCX opaque part name is invalid");
    }
    return part;
  });
  const relationships = denseDataArray(
    value.relationships,
    100_000,
    "DOCX opaque relationship list",
  ).map((relationship) => {
    assertPlainDataRecord(
      relationship,
      new Set(["sourcePart", "type", "targetPart"]),
      "DOCX opaque relationship",
    );
    const { sourcePart, type, targetPart } = relationship;
    if (
      typeof sourcePart !== "string" ||
      sourcePart.length > 1_025 ||
      typeof type !== "string" ||
      type.length === 0 ||
      type.length > 2_048 ||
      typeof targetPart !== "string" ||
      targetPart.length === 0 ||
      targetPart.length > 1_025
    )
      throw new TypeError("DOCX opaque relationship metadata is invalid");
    return { sourcePart, type, targetPart };
  });
  const contentTypes = denseDataArray(
    value.contentTypes,
    1_024,
    "DOCX opaque content-type list",
  ).map((contentType) => {
    assertPlainDataRecord(
      contentType,
      new Set(["partName", "contentType"]),
      "DOCX opaque content type",
    );
    if (
      typeof contentType.partName !== "string" ||
      contentType.partName.length === 0 ||
      contentType.partName.length > 1_025 ||
      typeof contentType.contentType !== "string" ||
      contentType.contentType.length === 0 ||
      contentType.contentType.length > 2_048
    )
      throw new TypeError("DOCX opaque content-type metadata is invalid");
    return { partName: contentType.partName, contentType: contentType.contentType };
  });
  return { parts, relationships, contentTypes };
}

function denseDataArray(value: unknown, maximum: number, label: string): unknown[] {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length > maximum
  ) {
    throw new TypeError(`${label} must be a bounded ordinary array`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = descriptors[String(index)];
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      throw new TypeError(`${label} must contain only dense data elements`);
    }
  }
  for (const key of Object.keys(descriptors)) {
    if (key !== "length" && !/^(?:0|[1-9][0-9]*)$/.test(key)) {
      throw new TypeError(`${label} contains an unknown property`);
    }
  }
  return value.slice();
}
