import { ArtifactBinaryReader, ArtifactBinaryWriter, fnv1a64 } from "../editable-artifact-binary";
import {
  CHECKSUM_BYTES,
  PRESENTATION_ARTIFACT_QUERY_MAX_BYTES,
  PRESENTATION_ARTIFACT_QUERY_MAX_NODES,
  PRESENTATION_ARTIFACT_QUERY_MAX_SLIDES,
  QUERY_HEADER_BYTES,
  QUERY_MAGIC,
} from "./constants";
import { validateQueryTextBytes, validateResponseBytes } from "./query-response";
import type {
  PresentationArtifactOwner,
  PresentationArtifactRect,
  PresentationArtifactStableId,
} from "./types";
import {
  bad,
  coordinate,
  readCoordinate,
  readId,
  readOwner,
  readRect,
  writeId,
  writeOwner,
  writeRect,
} from "./values";
import { equalBytes } from "../values";

export type PresentationArtifactQuery =
  | Readonly<{
      kind: "viewport";
      owner: PresentationArtifactOwner;
      viewport: PresentationArtifactRect;
      maxNodes: number;
      maxBytes: number;
    }>
  | Readonly<{
      kind: "hit-test";
      owner: PresentationArtifactOwner;
      x: number;
      y: number;
      maxNodes: number;
      maxBytes: number;
    }>
  | Readonly<{
      kind: "resolved-slide";
      slideId: PresentationArtifactStableId;
      maxNodes: number;
      maxBytes: number;
    }>
  | Readonly<{ kind: "metadata"; maxBytes: number }>
  | Readonly<{
      kind: "slide-catalog";
      startSlide: number;
      maxSlides: number;
      maxTextBytes: number;
      maxBytes: number;
    }>
  | Readonly<{
      kind: "editor-slide";
      slideId: PresentationArtifactStableId;
      maxNodes: number;
      maxTextBytes: number;
      maxBytes: number;
    }>;

export function encodePresentationArtifactQuery(query: PresentationArtifactQuery): Uint8Array {
  const payload = new ArtifactBinaryWriter(PRESENTATION_ARTIFACT_QUERY_MAX_BYTES);
  let tag: number;
  let maxItems = 0;
  if (query.kind === "viewport") {
    tag = 0;
    maxItems = query.maxNodes;
    validateQueryLimits(maxItems, query.maxBytes, 49);
    writeOwner(payload, query.owner);
    writeRect(payload, query.viewport);
  } else if (query.kind === "hit-test") {
    tag = 1;
    maxItems = query.maxNodes;
    validateQueryLimits(maxItems, query.maxBytes, 49);
    writeOwner(payload, query.owner);
    payload.i64(coordinate(query.x, "presentation hit-test x"));
    payload.i64(coordinate(query.y, "presentation hit-test y"));
  } else if (query.kind === "resolved-slide") {
    tag = 2;
    maxItems = query.maxNodes;
    validateQueryLimits(maxItems, query.maxBytes, 16);
    writeId(payload, query.slideId);
  } else if (query.kind === "metadata") {
    tag = 3;
    validateResponseBytes(query.maxBytes, 44);
  } else if (query.kind === "slide-catalog") {
    tag = 4;
    maxItems = query.maxSlides;
    validateCatalogQueryLimits(maxItems, query.maxTextBytes, query.maxBytes);
    validateResponseBytes(query.maxBytes, 13);
    payload.u32(query.startSlide);
    payload.u32(query.maxTextBytes);
  } else if (query.kind === "editor-slide") {
    tag = 5;
    maxItems = query.maxNodes;
    validateQueryLimits(maxItems, query.maxBytes, 35);
    validateQueryTextBytes(query.maxTextBytes);
    writeId(payload, query.slideId);
    payload.u32(query.maxTextBytes);
  } else return bad("presentation query kind");
  const maxBytes = query.maxBytes;
  const writer = new ArtifactBinaryWriter(PRESENTATION_ARTIFACT_QUERY_MAX_BYTES);
  writer.bytes(QUERY_MAGIC);
  writer.u16(1);
  writer.u16(0);
  writer.u8(tag);
  writer.bytes(new Uint8Array(3));
  writer.u32(maxItems);
  writer.u32(maxBytes);
  writer.u32(payload.length);
  writer.bytes(payload.finish());
  writer.u64(fnv1a64(writer.view()));
  return writer.finish();
}

export function decodePresentationArtifactQuery(bytes: Uint8Array): PresentationArtifactQuery {
  const envelope = decodePresentationQueryEnvelope(bytes);
  const reader = new ArtifactBinaryReader(envelope.payload);
  let query: PresentationArtifactQuery;
  if (envelope.tag === 0) {
    validateQueryLimits(envelope.maxItems, envelope.maxBytes, 49);
    query = Object.freeze({
      kind: "viewport",
      owner: readOwner(reader),
      viewport: readRect(reader),
      maxNodes: envelope.maxItems,
      maxBytes: envelope.maxBytes,
    });
  } else if (envelope.tag === 1) {
    validateQueryLimits(envelope.maxItems, envelope.maxBytes, 49);
    query = Object.freeze({
      kind: "hit-test",
      owner: readOwner(reader),
      x: readCoordinate(reader, "presentation hit-test x"),
      y: readCoordinate(reader, "presentation hit-test y"),
      maxNodes: envelope.maxItems,
      maxBytes: envelope.maxBytes,
    });
  } else if (envelope.tag === 2) {
    validateQueryLimits(envelope.maxItems, envelope.maxBytes, 16);
    query = Object.freeze({
      kind: "resolved-slide",
      slideId: readId(reader),
      maxNodes: envelope.maxItems,
      maxBytes: envelope.maxBytes,
    });
  } else if (envelope.tag === 3) {
    if (envelope.maxItems !== 0)
      throw new TypeError("presentation metadata max items must be zero");
    validateResponseBytes(envelope.maxBytes, 44);
    query = Object.freeze({ kind: "metadata", maxBytes: envelope.maxBytes });
  } else if (envelope.tag === 4) {
    const startSlide = reader.u32();
    const maxTextBytes = reader.u32();
    validateCatalogQueryLimits(envelope.maxItems, maxTextBytes, envelope.maxBytes);
    validateResponseBytes(envelope.maxBytes, 13);
    query = Object.freeze({
      kind: "slide-catalog",
      startSlide,
      maxSlides: envelope.maxItems,
      maxTextBytes,
      maxBytes: envelope.maxBytes,
    });
  } else {
    validateQueryLimits(envelope.maxItems, envelope.maxBytes, 35);
    const slideId = readId(reader);
    const maxTextBytes = reader.u32();
    validateQueryTextBytes(maxTextBytes);
    query = Object.freeze({
      kind: "editor-slide",
      slideId,
      maxNodes: envelope.maxItems,
      maxTextBytes,
      maxBytes: envelope.maxBytes,
    });
  }
  reader.done("presentation query contains trailing bytes");
  return query;
}

export function assertCanonicalPresentationArtifactQueryBytes(bytes: Uint8Array): void {
  if (!equalBytes(bytes, encodePresentationArtifactQuery(decodePresentationArtifactQuery(bytes))))
    throw new TypeError("presentation query is not canonically encoded");
}

function decodePresentationQueryEnvelope(bytes: Uint8Array): {
  tag: number;
  maxItems: number;
  maxBytes: number;
  payload: Uint8Array;
} {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.length > PRESENTATION_ARTIFACT_QUERY_MAX_BYTES ||
    bytes.length < QUERY_HEADER_BYTES + CHECKSUM_BYTES
  )
    throw new TypeError("invalid presentation query envelope");
  const reader = new ArtifactBinaryReader(bytes);
  if (!equalBytes(reader.bytes(8), QUERY_MAGIC))
    throw new TypeError("invalid presentation query magic");
  if (reader.u16() !== 1) throw new TypeError("unsupported presentation query version");
  if (reader.u16() !== 0) throw new TypeError("reserved presentation query flags must be zero");
  const tag = reader.u8();
  if (tag > 5) throw new TypeError("invalid presentation query tag");
  if (!reader.bytes(3).every((value) => value === 0))
    throw new TypeError("reserved presentation query bytes must be zero");
  const maxItems = reader.u32();
  const maxBytes = reader.u32();
  const payloadLength = reader.u32();
  const expected = QUERY_HEADER_BYTES + payloadLength + CHECKSUM_BYTES;
  if (bytes.length !== expected)
    throw new TypeError(
      bytes.length < expected
        ? "truncated presentation query"
        : "presentation query contains trailing bytes",
    );
  const payload = reader.bytes(payloadLength);
  const checksum = reader.u64BigInt();
  if (checksum !== fnv1a64(bytes.subarray(0, -8)))
    throw new TypeError("presentation query checksum does not match");
  return { tag, maxItems, maxBytes, payload };
}

function validateQueryLimits(maxNodes: number, maxBytes: number, mandatory: number): void {
  if (
    !Number.isInteger(maxNodes) ||
    maxNodes < 1 ||
    maxNodes > PRESENTATION_ARTIFACT_QUERY_MAX_NODES
  )
    throw new RangeError("presentation query node limit is invalid");
  validateResponseBytes(maxBytes, mandatory);
}

function validateCatalogQueryLimits(
  maxSlides: number,
  maxTextBytes: number,
  maxBytes: number,
): void {
  if (
    !Number.isInteger(maxSlides) ||
    maxSlides < 1 ||
    maxSlides > PRESENTATION_ARTIFACT_QUERY_MAX_SLIDES
  )
    throw new RangeError("presentation slide catalog limit is invalid");
  validateQueryTextBytes(maxTextBytes);
  validateResponseBytes(maxBytes, 13);
}
