import {
  ArtifactBinaryReader,
  ArtifactBinaryWriter,
  fnv1a64,
  strictUtf8,
} from "../editable-artifact-binary";
import {
  CHECKSUM_BYTES,
  PRESENTATION_ARTIFACT_MAX_NAME_BYTES,
  PRESENTATION_ARTIFACT_QUERY_MAX_NODES,
  PRESENTATION_ARTIFACT_QUERY_MAX_SLIDES,
  PRESENTATION_ARTIFACT_QUERY_MAX_TEXT_BYTES,
  PRESENTATION_ARTIFACT_QUERY_RESPONSE_MAX_BYTES,
  RESPONSE_HEADER_BYTES,
  RESPONSE_MAGIC,
} from "./constants";
import { nodeKindTag, readNodeKind, readNodeKindTag, writeNodeKind } from "./nodes";
import { readRichText, writeRichText } from "./rich-text";
import type {
  PresentationArtifactFill,
  PresentationArtifactNodeKind,
  PresentationArtifactOwner,
  PresentationArtifactRect,
  PresentationArtifactRichText,
  PresentationArtifactStableId,
  PresentationArtifactTransform,
} from "./types";
import {
  assertAllocatedId,
  bad,
  coordinate,
  isAllocatedId,
  readCoordinate,
  readFill,
  readId,
  readOptionalId,
  readOwner,
  readRect,
  readString,
  readTransform,
  writeFill,
  writeId,
  writeOptionalId,
  writeOwner,
  writeRect,
  writeString,
  writeTransform,
} from "./values";
import { equalBytes } from "../values";

export type PresentationArtifactProjectedNode = Readonly<{
  id: string;
  owner: PresentationArtifactOwner;
  parentId: string | null;
  nodeKind: PresentationArtifactNodeKind["kind"];
  bounds: PresentationArtifactRect;
  paintOrder: number;
}>;

export type PresentationArtifactResolvedNode = Readonly<{
  id: string;
  source: PresentationArtifactOwner;
  inherited: boolean;
}>;

export type PresentationArtifactSlideLayoutFacts = Readonly<{
  id: PresentationArtifactStableId;
  name: string;
  masterId: PresentationArtifactStableId | null;
  background: PresentationArtifactFill;
}>;

export type PresentationArtifactSlideCatalogItem = Readonly<{
  index: number;
  id: PresentationArtifactStableId;
  title: string;
  background: PresentationArtifactFill;
  layout: PresentationArtifactSlideLayoutFacts | null;
}>;

export type PresentationArtifactEditorSceneNode = Readonly<{
  id: PresentationArtifactStableId;
  source: PresentationArtifactOwner;
  inherited: boolean;
  parentId: PresentationArtifactStableId | null;
  order: number;
  name: string;
  bounds: PresentationArtifactRect;
  transform: PresentationArtifactTransform;
  content: PresentationArtifactNodeKind;
}>;

export type PresentationArtifactQueryResponse =
  | Readonly<{
      kind: "viewport";
      revision: bigint;
      owner: PresentationArtifactOwner;
      viewport: PresentationArtifactRect;
      nodes: readonly PresentationArtifactProjectedNode[];
      truncated: boolean;
    }>
  | Readonly<{
      kind: "hit-test";
      revision: bigint;
      owner: PresentationArtifactOwner;
      viewport: PresentationArtifactRect;
      nodes: readonly PresentationArtifactProjectedNode[];
      truncated: boolean;
    }>
  | Readonly<{
      kind: "resolved-slide";
      revision: bigint;
      slideId: string;
      nodes: readonly PresentationArtifactResolvedNode[];
      truncated: boolean;
    }>
  | Readonly<{
      kind: "metadata";
      revision: bigint;
      presentationId: string;
      slideSize: Readonly<{ width: number; height: number }>;
      masters: number;
      layouts: number;
      slides: number;
    }>
  | Readonly<{
      kind: "slide-catalog";
      revision: bigint;
      startSlide: number;
      nextSlide: number | null;
      projectedTextBytes: number;
      slides: readonly PresentationArtifactSlideCatalogItem[];
      truncated: boolean;
    }>
  | Readonly<{
      kind: "editor-slide";
      revision: bigint;
      slide: PresentationArtifactSlideCatalogItem;
      notes: PresentationArtifactRichText | null;
      projectedTextBytes: number;
      nodes: readonly PresentationArtifactEditorSceneNode[];
      truncated: boolean;
    }>;

export type PresentationArtifactSlideCatalogResponse = Extract<
  PresentationArtifactQueryResponse,
  { kind: "slide-catalog" }
>;

export type PresentationArtifactEditorSlideResponse = Extract<
  PresentationArtifactQueryResponse,
  { kind: "editor-slide" }
>;

export function encodePresentationArtifactQueryResponse(
  response: PresentationArtifactQueryResponse,
  maximumBytes = PRESENTATION_ARTIFACT_QUERY_RESPONSE_MAX_BYTES,
): Uint8Array {
  validateResponseBytes(maximumBytes, 0);
  const payload = new ArtifactBinaryWriter(maximumBytes - RESPONSE_HEADER_BYTES - CHECKSUM_BYTES);
  let tag: number;
  let itemCount: number;
  let truncated = false;
  if (response.kind === "viewport" || response.kind === "hit-test") {
    tag = response.kind === "viewport" ? 0 : 1;
    itemCount = response.nodes.length;
    truncated = response.truncated;
    validateProjectedResponse(response);
    writeOwner(payload, response.owner);
    writeRect(payload, response.viewport);
    for (const node of response.nodes) {
      writeId(payload, node.id);
      writeOwner(payload, node.owner);
      writeOptionalId(payload, node.parentId);
      payload.u8(nodeKindTag(node.nodeKind));
      writeRect(payload, node.bounds);
      payload.u32(node.paintOrder);
    }
  } else if (response.kind === "resolved-slide") {
    tag = 2;
    itemCount = response.nodes.length;
    truncated = response.truncated;
    validateResolvedResponse(response);
    writeId(payload, response.slideId);
    for (const node of response.nodes) {
      writeId(payload, node.id);
      writeOwner(payload, node.source);
      payload.bool(node.inherited);
    }
  } else if (response.kind === "metadata") {
    tag = 3;
    itemCount = 1;
    assertAllocatedId(response.presentationId, "presentation metadata id");
    if (response.slideSize.width <= 0 || response.slideSize.height <= 0)
      throw new TypeError("invalid presentation slide size");
    writeId(payload, response.presentationId);
    payload.i64(coordinate(response.slideSize.width, "presentation slide width"));
    payload.i64(coordinate(response.slideSize.height, "presentation slide height"));
    payload.u32(response.masters);
    payload.u32(response.layouts);
    payload.u32(response.slides);
  } else if (response.kind === "slide-catalog") {
    tag = 4;
    itemCount = response.slides.length;
    truncated = response.truncated;
    validateSlideCatalogResponse(response);
    payload.u32(response.startSlide);
    payload.bool(response.nextSlide !== null);
    if (response.nextSlide !== null) payload.u32(response.nextSlide);
    payload.u32(response.projectedTextBytes);
    for (const slide of response.slides) writeSlideCatalogItem(payload, slide);
  } else if (response.kind === "editor-slide") {
    tag = 5;
    itemCount = response.nodes.length;
    truncated = response.truncated;
    validateEditorSlideResponse(response);
    writeSlideCatalogItem(payload, response.slide);
    payload.bool(response.notes !== null);
    if (response.notes !== null) writeRichText(payload, response.notes);
    payload.u32(response.projectedTextBytes);
    for (const node of response.nodes) writeEditorSceneNode(payload, node);
  } else return bad("presentation response kind");
  const writer = new ArtifactBinaryWriter(maximumBytes);
  writer.bytes(RESPONSE_MAGIC);
  writer.u16(1);
  writer.u16(truncated ? 1 : 0);
  writer.u8(tag);
  writer.bytes(new Uint8Array(3));
  writer.u64(response.revision);
  writer.u32(itemCount);
  writer.u32(payload.length);
  writer.bytes(payload.finish());
  writer.u64(fnv1a64(writer.view()));
  return writer.finish();
}

export function decodePresentationArtifactQueryResponse(
  bytes: Uint8Array,
): PresentationArtifactQueryResponse {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.length > PRESENTATION_ARTIFACT_QUERY_RESPONSE_MAX_BYTES ||
    bytes.length < RESPONSE_HEADER_BYTES + CHECKSUM_BYTES
  )
    throw new TypeError("invalid presentation response envelope");
  const header = new ArtifactBinaryReader(bytes);
  if (!equalBytes(header.bytes(8), RESPONSE_MAGIC))
    throw new TypeError("invalid presentation response magic");
  if (header.u16() !== 1) throw new TypeError("unsupported presentation response version");
  const flags = header.u16();
  if ((flags & ~1) !== 0) throw new TypeError("reserved presentation response flags are set");
  const tag = header.u8();
  if (tag > 5) throw new TypeError("invalid presentation response tag");
  if (!header.bytes(3).every((value) => value === 0))
    throw new TypeError("reserved presentation response bytes are set");
  const revision = header.u64BigInt();
  const itemCount = header.u32();
  const payloadLength = header.u32();
  const expected = RESPONSE_HEADER_BYTES + payloadLength + CHECKSUM_BYTES;
  if (bytes.length !== expected)
    throw new TypeError(
      bytes.length < expected
        ? "truncated presentation response"
        : "presentation response contains trailing bytes",
    );
  const reader = new ArtifactBinaryReader(header.bytes(payloadLength));
  const checksum = header.u64BigInt();
  if (checksum !== fnv1a64(bytes.subarray(0, -8)))
    throw new TypeError("presentation response checksum does not match");
  const truncated = (flags & 1) !== 0;
  let response: PresentationArtifactQueryResponse;
  if (tag === 0 || tag === 1) {
    if (itemCount > PRESENTATION_ARTIFACT_QUERY_MAX_NODES)
      throw new RangeError("presentation response has too many nodes");
    const owner = readOwner(reader);
    assertAllocatedId(owner.id, "presentation response owner");
    const viewport = readRect(reader);
    const nodes: PresentationArtifactProjectedNode[] = [];
    const ids = new Set<string>();
    let previous: number | null = null;
    for (let index = 0; index < itemCount; index += 1) {
      const id = readId(reader);
      const nodeOwner = readOwner(reader);
      const parentId = readOptionalId(reader);
      const kindTag = reader.u8();
      const nodeKind = readNodeKindTag(kindTag);
      const bounds = readRect(reader);
      const paintOrder = reader.u32();
      assertAllocatedId(id, "presentation response node");
      if (
        nodeOwner.kind !== owner.kind ||
        nodeOwner.id !== owner.id ||
        ids.has(id) ||
        parentId === id ||
        (parentId !== null && !isAllocatedId(parentId)) ||
        (previous !== null && (tag === 0 ? paintOrder <= previous : paintOrder >= previous))
      )
        throw new TypeError("invalid presentation projection node");
      ids.add(id);
      previous = paintOrder;
      nodes.push(Object.freeze({ id, owner: nodeOwner, parentId, nodeKind, bounds, paintOrder }));
    }
    response = Object.freeze({
      kind: tag === 0 ? "viewport" : "hit-test",
      revision,
      owner,
      viewport,
      nodes: Object.freeze(nodes),
      truncated,
    });
  } else if (tag === 2) {
    if (itemCount > PRESENTATION_ARTIFACT_QUERY_MAX_NODES)
      throw new RangeError("presentation response has too many nodes");
    const slideId = readId(reader);
    assertAllocatedId(slideId, "resolved presentation slide");
    const ids = new Set<string>();
    const nodes: PresentationArtifactResolvedNode[] = [];
    for (let index = 0; index < itemCount; index += 1) {
      const id = readId(reader);
      const source = readOwner(reader);
      const inherited = reader.bool("presentation inherited flag");
      assertAllocatedId(id, "resolved presentation node");
      assertAllocatedId(source.id, "resolved presentation owner");
      if (
        ids.has(id) ||
        (source.kind === "slide" && source.id !== slideId) ||
        inherited !== !(source.kind === "slide" && source.id === slideId)
      )
        throw new TypeError("invalid resolved presentation node");
      ids.add(id);
      nodes.push(Object.freeze({ id, source, inherited }));
    }
    response = Object.freeze({
      kind: "resolved-slide",
      revision,
      slideId,
      nodes: Object.freeze(nodes),
      truncated,
    });
  } else if (tag === 3) {
    if (itemCount !== 1 || truncated) throw new TypeError("invalid presentation metadata response");
    const presentationId = readId(reader);
    assertAllocatedId(presentationId, "presentation metadata id");
    const width = readCoordinate(reader, "presentation slide width");
    const height = readCoordinate(reader, "presentation slide height");
    if (width <= 0 || height <= 0) throw new TypeError("invalid presentation slide size");
    response = Object.freeze({
      kind: "metadata",
      revision,
      presentationId,
      slideSize: Object.freeze({ width, height }),
      masters: reader.u32(),
      layouts: reader.u32(),
      slides: reader.u32(),
    });
  } else if (tag === 4) {
    if (itemCount > PRESENTATION_ARTIFACT_QUERY_MAX_SLIDES)
      throw new RangeError("presentation slide catalog has too many slides");
    const startSlide = reader.u32();
    const nextSlide = reader.bool("optional next presentation slide") ? reader.u32() : null;
    const projectedTextBytes = reader.u32();
    validateProjectedTextBytes(projectedTextBytes);
    const slides: PresentationArtifactSlideCatalogItem[] = [];
    const ids = new Set<string>();
    for (let offset = 0; offset < itemCount; offset += 1) {
      const slide = readSlideCatalogItem(reader);
      if (slide.index !== startSlide + offset || ids.has(slide.id))
        throw new TypeError("invalid presentation slide catalog order");
      ids.add(slide.id);
      slides.push(slide);
    }
    const expectedNext = startSlide + itemCount;
    if (
      expectedNext > 0xffff_ffff ||
      truncated !== (nextSlide !== null) ||
      (nextSlide !== null && nextSlide !== expectedNext)
    )
      throw new TypeError("invalid presentation slide catalog boundary");
    response = Object.freeze({
      kind: "slide-catalog",
      revision,
      startSlide,
      nextSlide,
      projectedTextBytes,
      slides: Object.freeze(slides),
      truncated,
    });
    validateSlideCatalogResponse(response);
  } else {
    if (itemCount > PRESENTATION_ARTIFACT_QUERY_MAX_NODES)
      throw new RangeError("presentation editor scene has too many nodes");
    const slide = readSlideCatalogItem(reader);
    const notes = reader.bool("optional presentation notes") ? readRichText(reader) : null;
    if (notes === null && !truncated)
      throw new TypeError("omitted presentation notes require truncation");
    const projectedTextBytes = reader.u32();
    validateProjectedTextBytes(projectedTextBytes);
    const nodes: PresentationArtifactEditorSceneNode[] = [];
    for (let index = 0; index < itemCount; index += 1) nodes.push(readEditorSceneNode(reader));
    response = Object.freeze({
      kind: "editor-slide",
      revision,
      slide,
      notes,
      projectedTextBytes,
      nodes: Object.freeze(nodes),
      truncated,
    });
    validateEditorSlideResponse(response);
  }
  reader.done("presentation response contains trailing bytes");
  return response;
}

export function assertCanonicalPresentationArtifactQueryResponseBytes(bytes: Uint8Array): void {
  const response = decodePresentationArtifactQueryResponse(bytes);
  if (!equalBytes(bytes, encodePresentationArtifactQueryResponse(response, bytes.length)))
    throw new TypeError("presentation response is not canonically encoded");
}

export function validateResponseBytes(maxBytes: number, mandatory: number): void {
  const minimum = RESPONSE_HEADER_BYTES + CHECKSUM_BYTES + mandatory;
  if (
    !Number.isInteger(maxBytes) ||
    maxBytes < minimum ||
    maxBytes > PRESENTATION_ARTIFACT_QUERY_RESPONSE_MAX_BYTES
  )
    throw new RangeError("presentation response byte limit is invalid");
}

export function validateQueryTextBytes(maxTextBytes: number): void {
  if (
    !Number.isInteger(maxTextBytes) ||
    maxTextBytes < 1 ||
    maxTextBytes > PRESENTATION_ARTIFACT_QUERY_MAX_TEXT_BYTES
  )
    throw new RangeError("presentation query text limit is invalid");
}

function validateProjectedTextBytes(projectedTextBytes: number): void {
  if (
    !Number.isInteger(projectedTextBytes) ||
    projectedTextBytes < 0 ||
    projectedTextBytes > PRESENTATION_ARTIFACT_QUERY_MAX_TEXT_BYTES
  )
    throw new RangeError("presentation projected text limit is invalid");
}

function writeSlideCatalogItem(
  writer: ArtifactBinaryWriter,
  item: PresentationArtifactSlideCatalogItem,
): void {
  validateSlideCatalogItem(item);
  writer.u32(item.index);
  writeId(writer, item.id);
  writeString(writer, item.title, PRESENTATION_ARTIFACT_MAX_NAME_BYTES);
  writeFill(writer, item.background);
  writer.bool(item.layout !== null);
  if (item.layout !== null) {
    writeId(writer, item.layout.id);
    writeString(writer, item.layout.name, PRESENTATION_ARTIFACT_MAX_NAME_BYTES);
    writeOptionalId(writer, item.layout.masterId);
    writeFill(writer, item.layout.background);
  }
}

function readSlideCatalogItem(reader: ArtifactBinaryReader): PresentationArtifactSlideCatalogItem {
  const index = reader.u32();
  const id = readId(reader);
  const title = readString(reader, PRESENTATION_ARTIFACT_MAX_NAME_BYTES);
  const background = readFill(reader);
  const layout = reader.bool("optional presentation layout")
    ? Object.freeze({
        id: readId(reader),
        name: readString(reader, PRESENTATION_ARTIFACT_MAX_NAME_BYTES),
        masterId: readOptionalId(reader),
        background: readFill(reader),
      })
    : null;
  const item = Object.freeze({ index, id, title, background, layout });
  validateSlideCatalogItem(item);
  return item;
}

function validateSlideCatalogItem(item: PresentationArtifactSlideCatalogItem): void {
  assertAllocatedId(item.id, "presentation slide catalog id");
  if (item.layout !== null) {
    assertAllocatedId(item.layout.id, "presentation slide layout id");
    if (item.layout.masterId !== null)
      assertAllocatedId(item.layout.masterId, "presentation slide master id");
  }
}

function writeEditorSceneNode(
  writer: ArtifactBinaryWriter,
  node: PresentationArtifactEditorSceneNode,
): void {
  writeId(writer, node.id);
  writeOwner(writer, node.source);
  writer.bool(node.inherited);
  writeOptionalId(writer, node.parentId);
  writer.u32(node.order);
  writeString(writer, node.name, PRESENTATION_ARTIFACT_MAX_NAME_BYTES);
  writeRect(writer, node.bounds);
  writeTransform(writer, node.transform);
  writeNodeKind(writer, node.content);
}

function readEditorSceneNode(reader: ArtifactBinaryReader): PresentationArtifactEditorSceneNode {
  return Object.freeze({
    id: readId(reader),
    source: readOwner(reader),
    inherited: reader.bool("presentation inherited flag"),
    parentId: readOptionalId(reader),
    order: reader.u32(),
    name: readString(reader, PRESENTATION_ARTIFACT_MAX_NAME_BYTES),
    bounds: readRect(reader),
    transform: readTransform(reader),
    content: readNodeKind(reader),
  });
}

function validateSlideCatalogResponse(
  response: Extract<PresentationArtifactQueryResponse, { kind: "slide-catalog" }>,
): void {
  if (response.slides.length > PRESENTATION_ARTIFACT_QUERY_MAX_SLIDES)
    throw new RangeError("presentation slide catalog has too many slides");
  validateProjectedTextBytes(response.projectedTextBytes);
  const ids = new Set<string>();
  let measured = 0;
  for (let offset = 0; offset < response.slides.length; offset += 1) {
    const slide = response.slides[offset]!;
    validateSlideCatalogItem(slide);
    if (slide.index !== response.startSlide + offset || ids.has(slide.id))
      throw new TypeError("invalid presentation slide catalog order");
    ids.add(slide.id);
    measured = addProjectedText(measured, slideCatalogItemTextBytes(slide));
  }
  const expectedNext = response.startSlide + response.slides.length;
  if (
    !Number.isInteger(response.startSlide) ||
    response.startSlide < 0 ||
    expectedNext > 0xffff_ffff ||
    response.truncated !== (response.nextSlide !== null) ||
    (response.nextSlide !== null && response.nextSlide !== expectedNext) ||
    (response.nextSlide !== null && response.slides.length === 0) ||
    measured !== response.projectedTextBytes
  )
    throw new TypeError("invalid presentation slide catalog boundary");
}

function validateEditorSlideResponse(
  response: Extract<PresentationArtifactQueryResponse, { kind: "editor-slide" }>,
): void {
  if (response.nodes.length > PRESENTATION_ARTIFACT_QUERY_MAX_NODES)
    throw new RangeError("presentation editor scene has too many nodes");
  if (response.notes === null && !response.truncated)
    throw new TypeError("omitted presentation notes require truncation");
  validateSlideCatalogItem(response.slide);
  validateProjectedTextBytes(response.projectedTextBytes);
  let measured = slideCatalogItemTextBytes(response.slide);
  if (response.notes !== null)
    measured = addProjectedText(measured, richTextProjectionBytes(response.notes));
  const ids = new Set<string>();
  const sources = new Map<string, string>();
  const positions = new Set<string>();
  for (const node of response.nodes) {
    assertAllocatedId(node.id, "presentation editor node id");
    assertAllocatedId(node.source.id, "presentation editor node owner");
    const sourceKey = `${node.source.kind}:${node.source.id}`;
    const expectedInherited = !(
      node.source.kind === "slide" && node.source.id === response.slide.id
    );
    const position = `${sourceKey}:${node.parentId ?? "root"}:${node.order}`;
    if (
      ids.has(node.id) ||
      (node.source.kind === "slide" && node.source.id !== response.slide.id) ||
      node.inherited !== expectedInherited ||
      node.parentId === node.id ||
      (node.parentId !== null &&
        (!isAllocatedId(node.parentId) || sources.get(node.parentId) !== sourceKey)) ||
      positions.has(position)
    )
      throw new TypeError("invalid presentation editor scene node");
    validateEditorNodeReferences(node);
    ids.add(node.id);
    sources.set(node.id, sourceKey);
    positions.add(position);
    measured = addProjectedText(measured, editorSceneNodeTextBytes(node));
  }
  if (measured !== response.projectedTextBytes)
    throw new TypeError("presentation editor projected text mismatch");
}

function validateEditorNodeReferences(node: PresentationArtifactEditorSceneNode): void {
  if (node.content.kind === "group") {
    const children = new Set<string>();
    for (const id of node.content.children) {
      if (!isAllocatedId(id) || id === node.id || children.has(id))
        throw new TypeError("invalid presentation editor group children");
      children.add(id);
    }
  } else if (node.content.kind === "connector") {
    for (const endpoint of [node.content.start, node.content.end])
      if (
        endpoint.nodeId !== null &&
        (!isAllocatedId(endpoint.nodeId) || endpoint.nodeId === node.id)
      )
        throw new TypeError("invalid presentation editor connector endpoint");
  }
}

function slideCatalogItemTextBytes(item: PresentationArtifactSlideCatalogItem): number {
  let total = textProjectionBytes(item.title);
  if (item.layout !== null) total = addProjectedText(total, textProjectionBytes(item.layout.name));
  return total;
}

function editorSceneNodeTextBytes(node: PresentationArtifactEditorSceneNode): number {
  return addProjectedText(textProjectionBytes(node.name), nodeKindProjectionBytes(node.content));
}

function nodeKindProjectionBytes(content: PresentationArtifactNodeKind): number {
  if (content.kind === "shape") {
    let total = content.text === null ? 0 : richTextProjectionBytes(content.text);
    if (content.placeholder !== null)
      total = addProjectedText(total, textProjectionBytes(content.placeholder.kind));
    return total;
  }
  if (content.kind === "group" || content.kind === "connector") return 0;
  if (content.kind === "chart") {
    let total = richTextProjectionBytes(content.title);
    for (const series of content.series) {
      total = addProjectedText(total, textProjectionBytes(series.name));
      for (const category of series.categories)
        total = addProjectedText(total, textProjectionBytes(category));
    }
    return total;
  }
  if (content.kind === "table") {
    let total = 0;
    for (const row of content.rows)
      for (const cell of row)
        if (cell !== null) total = addProjectedText(total, richTextProjectionBytes(cell.text));
    return total;
  }
  return addProjectedText(
    textProjectionBytes(content.contentType),
    textProjectionBytes(content.altText),
  );
}

function richTextProjectionBytes(text: PresentationArtifactRichText): number {
  let total = 0;
  for (const paragraph of text.paragraphs)
    for (const run of paragraph.runs) {
      total = addProjectedText(total, textProjectionBytes(run.text));
      total = addProjectedText(total, textProjectionBytes(run.style.fontFamily));
      if (run.style.language !== null)
        total = addProjectedText(total, textProjectionBytes(run.style.language));
    }
  return total;
}

function textProjectionBytes(value: string): number {
  return strictUtf8(value, "presentation projected text").byteLength;
}

function addProjectedText(left: number, right: number): number {
  const total = left + right;
  if (!Number.isSafeInteger(total)) throw new RangeError("presentation projected text is invalid");
  return total;
}

function validateProjectedResponse(
  response: Extract<PresentationArtifactQueryResponse, { kind: "viewport" | "hit-test" }>,
): void {
  if (response.nodes.length > PRESENTATION_ARTIFACT_QUERY_MAX_NODES)
    throw new RangeError("presentation response has too many nodes");
  assertAllocatedId(response.owner.id, "presentation response owner");
  const ids = new Set<string>();
  let previous: number | null = null;
  for (const node of response.nodes) {
    assertAllocatedId(node.id, "presentation response node");
    if (
      node.owner.kind !== response.owner.kind ||
      node.owner.id !== response.owner.id ||
      ids.has(node.id) ||
      node.parentId === node.id ||
      (node.parentId !== null && !isAllocatedId(node.parentId)) ||
      (previous !== null &&
        (response.kind === "viewport" ? node.paintOrder <= previous : node.paintOrder >= previous))
    ) {
      throw new TypeError("invalid presentation projection node");
    }
    ids.add(node.id);
    previous = node.paintOrder;
  }
}

function validateResolvedResponse(
  response: Extract<PresentationArtifactQueryResponse, { kind: "resolved-slide" }>,
): void {
  if (response.nodes.length > PRESENTATION_ARTIFACT_QUERY_MAX_NODES)
    throw new RangeError("presentation response has too many nodes");
  assertAllocatedId(response.slideId, "resolved presentation slide");
  const ids = new Set<string>();
  for (const node of response.nodes) {
    assertAllocatedId(node.id, "resolved presentation node");
    assertAllocatedId(node.source.id, "resolved presentation owner");
    if (
      ids.has(node.id) ||
      (node.source.kind === "slide" && node.source.id !== response.slideId) ||
      node.inherited !== !(node.source.kind === "slide" && node.source.id === response.slideId)
    )
      throw new TypeError("invalid resolved presentation node");
    ids.add(node.id);
  }
}
