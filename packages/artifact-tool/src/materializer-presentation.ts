import { createHash } from "node:crypto";
import { posix } from "node:path";
import { deflateRawSync } from "node:zlib";

import {
  PRESENTATION_ARTIFACT_QUERY_MAX_NODES,
  PRESENTATION_ARTIFACT_QUERY_MAX_SLIDES,
  PRESENTATION_ARTIFACT_QUERY_MAX_TEXT_BYTES,
  PRESENTATION_ARTIFACT_QUERY_RESPONSE_MAX_BYTES,
  decodePresentationArtifactQueryResponse,
  encodePresentationArtifactQuery,
  type PresentationArtifactEditorSceneNode,
  type PresentationArtifactFill,
  type PresentationArtifactLine,
  type PresentationArtifactQuery,
  type PresentationArtifactQueryResponse,
  type PresentationArtifactRichText,
} from "@opengeni/contracts/editable-artifacts";

import { inflateBoundedZipEntry, parseBoundedZip, type BoundedZipFailure } from "./bounded-zip";
import { NativePresentationSession } from "./native";
import { SaxesParser } from "saxes";
import {
  canonicalizeGeneratedPptx,
  pptxAttributeValue,
  pptxBubbleSeriesName,
} from "./presentation-pptx";
import type { ArtifactKernelRuntime } from "./runtime";
import { keepPptxText } from "./zip-text";

/**
 * Native presentation -> PPTX export for durable materialization. Each slide
 * is read through the same resolved editor-slide projection the editor paints
 * (inherited master/layout content included), then written with the PPTX
 * writer the presentations Skill uses. Rich text keeps per-run styling.
 *
 * The semantic identity is, per slide in order, each written element in paint
 * order (its kind, its box in EMU and its text, table cells separately) plus
 * the notes. It is computed from the projection and again from the written
 * package's slide XML, so a lost, moved or reordered element or text fails
 * closed. Images are written as neutral frames: media bytes live outside the
 * canonical snapshot.
 */

export class PresentationMaterializationError extends Error {
  constructor(
    readonly code: "unsupported_semantics" | "snapshot_open" | "state_mismatch",
    message = code,
  ) {
    super(message);
    this.name = "PresentationMaterializationError";
  }
}

const EMU_PER_INCH = 914_400;
const EMU_PER_POINT = 12_700;
const ROTATION_UNITS_PER_DEGREE = 60_000;
/** Native text sizes are CSS pixels x 100; Office text sizes are points. */
const POINTS_PER_CSS_PIXEL = 0.75;
const MEDIA_PLACEHOLDER_FILL = "E4E7EB";
const MAX_GROUP_DEPTH = 64;
const PPTX_READ_LIMITS = Object.freeze({
  entries: 20_000,
  compressedEntryBytes: 256 * 1024 * 1024,
  expandedEntryBytes: 256 * 1024 * 1024,
  expandedBytes: 1024 * 1024 * 1024,
  compressionRatio: 1_000,
});

/** Rotation in 60000ths of a degree, then horizontal and vertical flips. */
type SemanticTransform = readonly [rotation: number, flipH: 0 | 1, flipV: 0 | 1];
/** A chart's numbers per series: X and Y (scatter), plus sizes (bubble), or values. */
type SemanticChartData = readonly (readonly (number | null)[])[];
/** [kind, x, y, width, height, text or table cells, transform], geometry in EMU. */
type SemanticElementHead = readonly [
  kind: "shape" | "table" | "chart",
  x: number,
  y: number,
  width: number,
  height: number,
  text: string | readonly string[],
  transform: SemanticTransform,
];
/** The head, then the chart's numbers (empty for other elements). */
type SemanticElement = readonly [...SemanticElementHead, chart: SemanticChartData];
type SemanticSlide = readonly [elements: readonly SemanticElement[], notes: string];

type Box = Readonly<{ x: number; y: number; width: number; height: number }>;
type Point = Readonly<{ x: number; y: number }>;

/** A node placed on the slide: its box, rotation (degrees) and flips in slide space. */
type Placement = Readonly<{ box: Box; rotation: number; flipH: boolean; flipV: boolean }>;

type PlacedNode = Readonly<{
  node: PresentationArtifactEditorSceneNode;
  placement: Placement;
  /** Connector endpoints in slide space. */
  endpoints: readonly [Point, Point] | null;
}>;

type ProjectedSlide = Readonly<{
  background: PresentationArtifactFill;
  nodes: readonly PlacedNode[];
  notes: PresentationArtifactRichText | null;
}>;

export type ProjectedPresentation = Readonly<{
  slideWidthEmu: number;
  slideHeightEmu: number;
  slides: readonly ProjectedSlide[];
  semanticHash: string;
}>;

export function projectNativePresentation(
  runtime: ArtifactKernelRuntime,
  source: Uint8Array,
  expectedStateHash: string,
): ProjectedPresentation {
  let session: NativePresentationSession;
  try {
    session = NativePresentationSession.open(runtime, source);
  } catch {
    throw new PresentationMaterializationError("snapshot_open");
  }
  try {
    if (session.stateHash() !== expectedStateHash) {
      throw new PresentationMaterializationError("state_mismatch");
    }
    const query = (request: PresentationArtifactQuery): PresentationArtifactQueryResponse =>
      decodePresentationArtifactQueryResponse(
        session.query(encodePresentationArtifactQuery(request)),
      );
    const metadata = query({ kind: "metadata", maxBytes: 4_096 });
    if (metadata.kind !== "metadata") throw unsupported();
    const slideIds: string[] = [];
    let start: number | null = 0;
    while (start !== null) {
      const catalog = query({
        kind: "slide-catalog",
        startSlide: start,
        maxSlides: PRESENTATION_ARTIFACT_QUERY_MAX_SLIDES,
        maxTextBytes: PRESENTATION_ARTIFACT_QUERY_MAX_TEXT_BYTES,
        maxBytes: PRESENTATION_ARTIFACT_QUERY_RESPONSE_MAX_BYTES,
      });
      if (catalog.kind !== "slide-catalog") throw unsupported();
      if (catalog.slides.length === 0 && catalog.nextSlide !== null) throw unsupported();
      if (catalog.nextSlide !== null && catalog.nextSlide <= start) throw unsupported();
      slideIds.push(...catalog.slides.map((slide) => slide.id));
      start = catalog.nextSlide;
    }
    if (slideIds.length !== metadata.slides) throw unsupported();
    const slides = slideIds.map((slideId): ProjectedSlide => {
      const slide = query({
        kind: "editor-slide",
        slideId,
        maxNodes: PRESENTATION_ARTIFACT_QUERY_MAX_NODES,
        maxTextBytes: PRESENTATION_ARTIFACT_QUERY_MAX_TEXT_BYTES,
        maxBytes: PRESENTATION_ARTIFACT_QUERY_RESPONSE_MAX_BYTES,
      });
      if (slide.kind !== "editor-slide" || slide.truncated) throw unsupported();
      return Object.freeze({
        // The slide's own fill, else its layout's, as the editor paints it.
        background:
          slide.slide.background.kind === "solid"
            ? slide.slide.background
            : (slide.slide.layout?.background ?? slide.slide.background),
        nodes: placedNodes(slide.nodes),
        notes: slide.notes,
      });
    });
    const semantic = slides.map((slide): SemanticSlide => [
      slide.nodes
        .map(semanticElement)
        .filter((element): element is SemanticElement => element !== null),
      normalizeSemanticText(slide.notes ? richTextString(slide.notes) : ""),
    ]);
    return Object.freeze({
      slideWidthEmu: positiveSize(metadata.slideSize.width),
      slideHeightEmu: positiveSize(metadata.slideSize.height),
      slides,
      semanticHash: semanticHash(semantic),
    });
  } finally {
    session.dispose();
  }
}

export async function exportProjectedPresentationPptx(
  projected: ProjectedPresentation,
): Promise<Uint8Array> {
  const { default: PptxConstructor } = await import("pptxgenjs");
  const pptx = new PptxConstructor() as unknown as PptxRuntime;
  pptx.defineLayout({
    name: "OPENGENI_CUSTOM",
    width: projected.slideWidthEmu / EMU_PER_INCH,
    height: projected.slideHeightEmu / EMU_PER_INCH,
  });
  pptx.layout = "OPENGENI_CUSTOM";
  pptx.author = "Opengeni";
  for (const projectedSlide of projected.slides) {
    const slide = pptx.addSlide();
    if (projectedSlide.background.kind === "solid") {
      const color = projectedSlide.background.color;
      slide.background = { color: hexColor(color), transparency: transparency(color) };
    }
    for (const placed of projectedSlide.nodes) writeNode(slide, placed);
    if (projectedSlide.notes) {
      const notes = richTextString(projectedSlide.notes, "\n");
      if (notes.length > 0) slide.addNotes(notes);
    }
  }
  keepPptxText(pptx);
  const output = await pptx.write({ outputType: "uint8array" });
  if (!(output instanceof Uint8Array)) throw unsupported();
  return await canonicalizeGeneratedPptx(output, {
    repairParagraphProperties: true,
    deflateRaw: (data) => deflateRawSync(data, { level: 9 }),
  });
}

/**
 * Semantic hash of a PPTX package read back from its slide, chart and notes
 * XML: each element's kind, box, turn and flips, text, and chart numbers.
 * Every XML part, including those of embedded chart workbooks, must be
 * well-formed, so stray markup fails the check instead of shipping.
 */
export async function pptxSemanticHash(bytes: Uint8Array): Promise<string> {
  const fail: BoundedZipFailure = (_kind, _message) => {
    throw new PresentationMaterializationError("unsupported_semantics");
  };
  const parts = new Map<string, string>();
  const slideParts = new Map<string, readonly ParsedSlideElement[]>();
  const chartParts = new Map<string, SemanticChartData>();
  await wellFormedXmlParts(bytes, fail, { parts, slideParts, chartParts });
  const read = (name: string): string => parts.get(name) ?? "";
  const slideNumbers = [...slideParts.keys()]
    .map((name) => /^ppt\/slides\/slide(\d+)\.xml$/u.exec(name)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number)
    .sort((left, right) => left - right);
  const slides: SemanticSlide[] = [];
  for (const [index, number] of slideNumbers.entries()) {
    if (number !== index + 1) throw unsupported();
    const relationships = read(`ppt/slides/_rels/slide${number}.xml.rels`);
    const targets = relationshipTargets(relationships);
    const elements = slideParts
      .get(`ppt/slides/slide${number}.xml`)!
      .map(({ element, chartRelationship }): SemanticElement => {
        if (chartRelationship === null) return [...element, []];
        const target = targets.get(chartRelationship);
        const data = target === undefined ? undefined : chartParts.get(slidePartTarget(target));
        if (!data) throw unsupported();
        return [...element, data];
      });
    const notesTarget = /Target="\.\.\/notesSlides\/(notesSlide\d+\.xml)"/u.exec(
      relationships,
    )?.[1];
    const notesXml = notesTarget ? read(`ppt/notesSlides/${notesTarget}`) : "";
    slides.push([elements, normalizeSemanticText(notesText(notesXml))]);
  }
  return semanticHash(slides);
}

/** Relationship id → target of a part's relationships. */
function relationshipTargets(xml: string): ReadonlyMap<string, string> {
  const targets = new Map<string, string>();
  for (const [relationship] of xml.matchAll(/<Relationship\b[^>]*>/gu)) {
    const id = /\sId="([^"]*)"/u.exec(relationship)?.[1];
    const target = /\sTarget="([^"]*)"/u.exec(relationship)?.[1];
    if (id !== undefined && target !== undefined) targets.set(id, decodeXmlText(target));
  }
  return targets;
}

/** The package part a slide relationship target names (absolute, or relative to `ppt/slides/`). */
function slidePartTarget(target: string): string {
  return target.startsWith("/")
    ? target.slice(1)
    : posix.normalize(posix.join("ppt/slides", target));
}

/**
 * The slide's nodes in paint order, placed in slide space. The order is the
 * editor preview's: master, then layout, then slide; each tree in sibling
 * order, a group's children right after it. Layout and master placeholders
 * are prompts for slide content, not content: PowerPoint does not paint an
 * inherited placeholder on a slide either.
 */
function placedNodes(nodes: readonly PresentationArtifactEditorSceneNode[]): readonly PlacedNode[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map<string | null, PresentationArtifactEditorSceneNode[]>();
  for (const node of nodes) {
    const parent = node.parentId && byId.has(node.parentId) ? node.parentId : null;
    const siblings = children.get(parent);
    if (siblings) siblings.push(node);
    else children.set(parent, [node]);
  }
  const rank = { master: 0, layout: 1, slide: 2 } as const;
  const ordered = (parent: string | null) =>
    [...(children.get(parent) ?? [])].sort(
      (left, right) => rank[left.source.kind] - rank[right.source.kind] || left.order - right.order,
    );
  const placements = new Map<string, Placement>();
  const placed: PlacedNode[] = [];
  const visit = (node: PresentationArtifactEditorSceneNode, depth: number) => {
    if (depth > MAX_GROUP_DEPTH || placements.has(node.id)) throw unsupported();
    const parent = node.parentId ? byId.get(node.parentId) : undefined;
    const outer =
      parent?.content.kind === "group" ? groupSpace(parent, placements.get(parent.id)!) : null;
    const placement = place(node, outer);
    placements.set(node.id, placement);
    const placeholder =
      node.inherited && node.content.kind === "shape" && node.content.placeholder !== null;
    if (!placeholder) {
      placed.push({
        node,
        placement,
        endpoints:
          node.content.kind === "connector"
            ? [mapPoint(outer, node.content.start), mapPoint(outer, node.content.end)]
            : null,
      });
    }
    for (const child of ordered(node.id)) visit(child, depth + 1);
  };
  for (const node of ordered(null)) visit(node, 0);
  if (placements.size !== nodes.length) throw unsupported();
  return Object.freeze(placed);
}

/** A group's child coordinate space mapped onto its placement in slide space. */
type GroupSpace = Readonly<{
  placement: Placement;
  offsetX: number;
  offsetY: number;
  scaleX: number;
  scaleY: number;
}>;

function groupSpace(group: PresentationArtifactEditorSceneNode, placement: Placement): GroupSpace {
  if (group.content.kind !== "group") throw unsupported();
  const content = group.content;
  return {
    placement,
    offsetX: content.childOffsetX,
    offsetY: content.childOffsetY,
    scaleX: content.childExtentWidth > 0 ? placement.box.width / content.childExtentWidth : 1,
    scaleY: content.childExtentHeight > 0 ? placement.box.height / content.childExtentHeight : 1,
  };
}

/** Maps a point in a group's child space to slide space: scale, then flip, then rotate. */
function mapPoint(space: GroupSpace | null, point: Point): Point {
  if (!space) return { x: point.x, y: point.y };
  const { box, rotation, flipH, flipV } = space.placement;
  const centerX = box.x + box.width / 2;
  const centerY = box.y + box.height / 2;
  let x = box.x + (point.x - space.offsetX) * space.scaleX;
  let y = box.y + (point.y - space.offsetY) * space.scaleY;
  if (flipH) x = 2 * centerX - x;
  if (flipV) y = 2 * centerY - y;
  if (rotation === 0) return { x, y };
  const radians = (rotation * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const dx = x - centerX;
  const dy = y - centerY;
  return { x: centerX + dx * cos - dy * sin, y: centerY + dx * sin + dy * cos };
}

function place(node: PresentationArtifactEditorSceneNode, outer: GroupSpace | null): Placement {
  let rotation = node.transform.rotation / ROTATION_UNITS_PER_DEGREE;
  let flipH = node.transform.flipHorizontal;
  let flipV = node.transform.flipVertical;
  if (!outer) {
    return { box: node.bounds, rotation: normalizeDegrees(rotation), flipH, flipV };
  }
  const own = node.bounds;
  const center = mapPoint(outer, { x: own.x + own.width / 2, y: own.y + own.height / 2 });
  const width = own.width * outer.scaleX;
  const height = own.height * outer.scaleY;
  // A mirrored parent mirrors the child and reverses its turn.
  if (outer.placement.flipH) {
    rotation = -rotation;
    flipH = !flipH;
  }
  if (outer.placement.flipV) {
    rotation = -rotation;
    flipV = !flipV;
  }
  return {
    box: { x: center.x - width / 2, y: center.y - height / 2, width, height },
    rotation: normalizeDegrees(rotation + outer.placement.rotation),
    flipH,
    flipV,
  };
}

function normalizeDegrees(value: number): number {
  const turned = value % 360;
  return turned < 0 ? turned + 360 : turned;
}

/**
 * What a placed node is written as, where and how it is turned; null when it
 * writes nothing. Content the writer cannot carry fails here, before writing:
 * PptxGenJS writes no rotation or flips on tables and charts, needs at least
 * one series, writes only the first series of a pie or doughnut, and writes
 * one shared X vector for a scatter or bubble chart, with Y only where X is.
 */
function written(
  placed: PlacedNode,
): { kind: SemanticElement[0]; box: Box; transform: SemanticTransform } | null {
  const { node, placement, endpoints } = placed;
  const content = node.content;
  const transform: SemanticTransform = [
    placement.rotation !== 0 ? Math.round(placement.rotation * 60_000) : 0,
    placement.flipH ? 1 : 0,
    placement.flipV ? 1 : 0,
  ];
  const untransformed = (): SemanticTransform => {
    if (placement.rotation !== 0 || placement.flipH || placement.flipV) throw unsupported();
    return [0, 0, 0];
  };
  switch (content.kind) {
    case "group":
      return null;
    case "shape": {
      const text = content.text ? textRuns(content.text).length > 0 : false;
      const invisible =
        content.geometry === "text-box" &&
        content.fill.kind === "none" &&
        pptxLine(content.line).width === 0;
      return !text && invisible ? null : { kind: "shape", box: placement.box, transform };
    }
    case "connector": {
      const [start, end] = endpoints!;
      return {
        kind: "shape",
        box: {
          x: Math.min(start.x, end.x),
          y: Math.min(start.y, end.y),
          width: Math.abs(end.x - start.x),
          height: Math.abs(end.y - start.y),
        },
        transform: [0, end.x < start.x ? 1 : 0, end.y < start.y ? 1 : 0],
      };
    }
    case "table":
      return { kind: "table", box: placement.box, transform: untransformed() };
    case "chart": {
      if (content.series.length === 0) throw unsupported();
      if (
        (content.chartType === "pie" || content.chartType === "doughnut") &&
        content.series.length > 1
      ) {
        throw unsupported();
      }
      if (content.chartType === "scatter" || content.chartType === "bubble") {
        const shared = content.series[0]!.xValues;
        const fitsX = content.series.every(
          (series) =>
            series.xValues.length === shared.length &&
            series.xValues.every((value, index) => Object.is(value, shared[index])) &&
            series.values.length <= shared.length,
        );
        if (!fitsX) throw unsupported();
      }
      // Office draws no bubble without a positive size; the editor still does.
      if (
        content.chartType === "bubble" &&
        content.series.some(
          (series) =>
            series.bubbleSizes.length < series.values.length ||
            series.bubbleSizes.some((size) => !(size > 0)),
        )
      ) {
        throw unsupported();
      }
      return { kind: "chart", box: placement.box, transform: untransformed() };
    }
    case "media":
      return { kind: "shape", box: placement.box, transform };
  }
}

/** The numbers a chart's series write, as `collectChartData` reads them back. */
function chartData(
  content: Extract<PresentationArtifactEditorSceneNode["content"], { kind: "chart" }>,
): SemanticChartData {
  const shared = (content.series[0]?.xValues ?? []).map(chartPoint);
  switch (content.chartType) {
    case "scatter":
      return content.series.flatMap((series) => [
        trimPoints(shared),
        trimPoints(series.values.map(chartPoint)),
      ]);
    case "bubble":
      return content.series.flatMap((series) => [
        trimPoints(shared),
        trimPoints(series.values.map(chartPoint)),
        trimPoints(series.bubbleSizes.map(chartPoint)),
      ]);
    default:
      return content.series.map((series) => trimPoints(series.values.map(chartPoint)));
  }
}

function chartPoint(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

/** Blank points at the end are padding, not data. */
function trimPoints(points: readonly (number | null)[]): readonly (number | null)[] {
  let end = points.length;
  while (end > 0 && points[end - 1] === null) end -= 1;
  return points.slice(0, end);
}

function semanticElement(placed: PlacedNode): SemanticElement | null {
  const target = written(placed);
  if (!target) return null;
  const content = placed.node.content;
  const text =
    content.kind === "table"
      ? content.rows.flatMap((row) =>
          row
            .filter((cell) => cell !== null)
            .map((cell) => normalizeSemanticText(richTextString(cell.text))),
        )
      : content.kind === "shape" && content.text
        ? normalizeSemanticText(richTextString(content.text))
        : "";
  const { x, y, w, h } = inches(target.box);
  return [
    target.kind,
    writtenEmu(x),
    writtenEmu(y),
    writtenEmu(w),
    writtenEmu(h),
    text,
    target.transform,
    content.kind === "chart" ? chartData(content) : [],
  ];
}

/** The EMU PptxGenJS writes for a size given in inches (it reads 100 or more as EMU). */
function writtenEmu(inchesValue: number): number {
  return inchesValue >= 100 ? inchesValue : Math.round(EMU_PER_INCH * inchesValue);
}

function writeNode(slide: PptxSlideRuntime, placed: PlacedNode) {
  const target = written(placed);
  if (!target) return;
  const node = placed.node;
  const content = node.content;
  const { rotation, flipH, flipV } = placed.placement;
  const placement = {
    ...inches(target.box),
    objectName: xmlSafe(node.name),
    ...(rotation !== 0 ? { rotate: rotation } : {}),
    ...(flipH ? { flipH: true } : {}),
    ...(flipV ? { flipV: true } : {}),
  };
  switch (content.kind) {
    case "group":
      return;
    case "shape": {
      const shape = SHAPE_NAMES[content.geometry];
      const fill = pptxFill(content.fill);
      const line = pptxLine(content.line);
      const runs = content.text ? textRuns(content.text) : [];
      if (runs.length === 0) {
        slide.addShape(shape, { ...placement, fill, line });
        return;
      }
      slide.addText(runs, {
        ...placement,
        margin: 0,
        valign: verticalAlignment(content.text!),
        ...(content.geometry === "text-box" ? {} : { shape }),
        fill,
        line,
      });
      return;
    }
    case "connector": {
      const [start, end] = placed.endpoints!;
      slide.addShape("line", {
        ...inches(target.box),
        flipH: end.x < start.x,
        flipV: end.y < start.y,
        line: pptxLine(content.line),
        objectName: xmlSafe(node.name),
      });
      return;
    }
    case "table": {
      const rows = content.rows.map((row) =>
        row
          .filter((cell) => cell !== null)
          .map((cell) => ({
            text: textRuns(cell.text),
            options: {
              fill: pptxFill(cell.fill),
              valign: verticalAlignment(cell.text),
              ...(cell.rowSpan > 1 ? { rowspan: cell.rowSpan } : {}),
              ...(cell.columnSpan > 1 ? { colspan: cell.columnSpan } : {}),
            },
          })),
      );
      const border = pptxLine(content.line);
      slide.addTable(rows, {
        ...placement,
        margin: 2,
        border: {
          color: border.color,
          transparency: border.transparency,
          pt: border.width,
          // Table borders take none, solid or dash.
          type:
            border.width === 0
              ? "none"
              : border.dashType === undefined || border.dashType === "solid"
                ? "solid"
                : "dash",
        },
        ...(content.columnWidths.length > 0
          ? { colW: content.columnWidths.map((width) => width / EMU_PER_INCH) }
          : {}),
        ...(content.rowHeights.length > 0
          ? { rowH: content.rowHeights.map((height) => height / EMU_PER_INCH) }
          : {}),
      });
      return;
    }
    case "chart": {
      const scatter = content.chartType === "scatter" || content.chartType === "bubble";
      const seriesName = (name: string): string =>
        content.chartType === "bubble" ? pptxBubbleSeriesName(xmlSafe(name)) : xmlSafe(name);
      const data = scatter
        ? [
            { name: "X Values", values: [...(content.series[0]?.xValues ?? [])] },
            ...content.series.map((series) => ({
              name: seriesName(series.name),
              values: [...series.values],
              ...(content.chartType === "bubble" ? { sizes: [...series.bubbleSizes] } : {}),
            })),
          ]
        : content.series.map((series) => ({
            name: seriesName(series.name),
            labels: series.categories.map(xmlSafe),
            values: [...series.values],
          }));
      const title = richTextString(content.title, " ");
      slide.addChart(content.chartType, data, {
        ...placement,
        showTitle: title.length > 0,
        ...(title.length > 0 ? { title } : {}),
        showLegend: content.hasLegend,
      });
      return;
    }
    case "media":
      // Media bytes live outside the canonical snapshot; the editor and
      // previews paint the same neutral frame in its place.
      slide.addShape("rect", {
        ...placement,
        fill: { color: MEDIA_PLACEHOLDER_FILL, transparency: 0 },
        line: { color: "FFFFFF", transparency: 100, width: 0 },
      });
      return;
  }
}

const SHAPE_NAMES = Object.freeze({
  "text-box": "rect",
  rectangle: "rect",
  "rounded-rectangle": "roundRect",
  ellipse: "ellipse",
  triangle: "triangle",
  "right-arrow": "rightArrow",
  line: "line",
} as const);

type PptxTextRun = Readonly<{ text: string; options: Record<string, unknown> }>;

function textRuns(text: PresentationArtifactRichText): PptxTextRun[] {
  const runs: PptxTextRun[] = [];
  const paragraphs = text.paragraphs;
  if (!paragraphs.some((paragraph) => paragraph.runs.some((run) => run.text.length > 0))) {
    return runs;
  }
  paragraphs.forEach((paragraph, paragraphIndex) => {
    const last = paragraphIndex === paragraphs.length - 1;
    const paragraphRuns = paragraph.runs.length > 0 ? paragraph.runs : [{ text: "", style: null }];
    paragraphRuns.forEach((run, runIndex) => {
      const style = run.style;
      runs.push({
        text: xmlSafe(run.text),
        options: {
          align: paragraph.alignment,
          ...(style
            ? {
                fontFace: pptxAttributeValue(style.fontFamily),
                fontSize: roundTo((style.fontSizeCentipoints / 100) * POINTS_PER_CSS_PIXEL, 2),
                color: hexColor(style.color),
                bold: style.bold,
                italic: style.italic,
                ...(style.underline ? { underline: { style: "sng" } } : {}),
                ...(style.language ? { lang: pptxAttributeValue(style.language) } : {}),
              }
            : {}),
          ...(runIndex === paragraphRuns.length - 1 && !last ? { breakLine: true } : {}),
        },
      });
    });
  });
  return runs;
}

function verticalAlignment(text: PresentationArtifactRichText): "top" | "middle" | "bottom" {
  return text.verticalAlignment;
}

function richTextString(text: PresentationArtifactRichText, separator = ""): string {
  return text.paragraphs
    .map((paragraph) => paragraph.runs.map((run) => xmlSafe(run.text)).join(""))
    .join(separator);
}

/** Whitespace is layout in Office text (breaks, tabs), not identity. */
function normalizeSemanticText(value: string): string {
  return value.replace(/\s+/gu, "");
}

function semanticHash(slides: readonly SemanticSlide[]): string {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify([3, slides]))
    .digest("hex")}`;
}

const SLIDE_ELEMENT_TAGS = new Set(["p:sp", "p:cxnSp", "p:graphicFrame", "p:pic", "p:grpSp"]);

type StrictXmlParser = SaxesParser<{ xmlns: true }>;

/**
 * Collects the top-level elements of a slide's shape tree, read the way
 * `semanticElement` writes them, during the part's strict parse.
 */
/** A slide element as read from the slide part; its chart data is resolved afterwards. */
type ParsedSlideElement = Readonly<{
  element: SemanticElementHead;
  chartRelationship: string | null;
}>;

function collectSlideElements(parser: StrictXmlParser): readonly ParsedSlideElement[] {
  type Pending = {
    depth: number;
    tag: string;
    kind: SemanticElement[0] | null;
    offset: [number, number] | null;
    extent: [number, number] | null;
    transform: SemanticTransform | null;
    chartRelationship: string | null;
    text: string;
    cells: string[] | null;
    mergedCell: boolean;
  };
  const elements: ParsedSlideElement[] = [];
  const stack: string[] = [];
  let current: Pending | null = null;
  let inText = false;
  const integer = (value: string | undefined): number => {
    if (value === undefined || !/^-?\d+$/u.test(value)) throw unsupported();
    return Number(value);
  };
  parser.on("opentag", (tag) => {
    const parent = stack.at(-1);
    stack.push(tag.name);
    if (!current) {
      if (parent === "p:spTree" && SLIDE_ELEMENT_TAGS.has(tag.name)) {
        current = {
          depth: stack.length,
          tag: tag.name,
          kind: tag.name === "p:sp" || tag.name === "p:cxnSp" ? "shape" : null,
          offset: null,
          extent: null,
          transform: null,
          chartRelationship: null,
          text: "",
          cells: null,
          mergedCell: false,
        };
      }
      return;
    }
    const attribute = (name: string): string | undefined => tag.attributes[name]?.value;
    switch (tag.name) {
      case "a:xfrm":
      case "p:xfrm":
        current.transform ??= [
          integer(attribute("rot") ?? "0"),
          attribute("flipH") === "1" ? 1 : 0,
          attribute("flipV") === "1" ? 1 : 0,
        ];
        return;
      case "a:off":
        current.offset ??= [integer(attribute("x")), integer(attribute("y"))];
        return;
      case "a:ext":
        if (attribute("cx") !== undefined) {
          current.extent ??= [integer(attribute("cx")), integer(attribute("cy"))];
        }
        return;
      case "a:tbl":
        if (current.tag === "p:graphicFrame") current.kind = "table";
        current.cells = [];
        return;
      case "c:chart":
        if (current.tag === "p:graphicFrame") current.kind = "chart";
        current.chartRelationship ??= attribute("r:id") ?? null;
        return;
      case "a:tc":
        current.mergedCell = attribute("hMerge") === "1" || attribute("vMerge") === "1";
        if (!current.mergedCell) current.cells?.push("");
        return;
      case "a:t":
        inText = true;
        return;
    }
  });
  parser.on("text", (value) => {
    if (!inText || !current) return;
    if (current.cells) {
      if (!current.mergedCell && current.cells.length > 0) {
        current.cells[current.cells.length - 1] += value;
      }
    } else {
      current.text += value;
    }
  });
  parser.on("closetag", (tag) => {
    stack.pop();
    if (tag.name === "a:t") inText = false;
    if (current && stack.length === current.depth - 1) {
      const { kind, offset, extent, transform, chartRelationship } = current;
      if (!kind || !offset || !extent || !transform) throw unsupported();
      if ((kind === "chart") !== (chartRelationship !== null)) throw unsupported();
      elements.push({
        element: [
          kind,
          offset[0],
          offset[1],
          extent[0],
          extent[1],
          current.cells
            ? current.cells.map(normalizeSemanticText)
            : normalizeSemanticText(current.text),
          transform,
        ],
        chartRelationship,
      });
      current = null;
    }
  });
  return elements;
}

const CHART_VALUE_TAGS = new Set(["c:val", "c:xVal", "c:yVal", "c:bubbleSize"]);

/** Collects each series' cached numbers from a chart part, in document order. */
function collectChartData(parser: StrictXmlParser): SemanticChartData {
  const data: (readonly (number | null)[])[] = [];
  let points: (number | null)[] | null = null;
  let inPoint = false;
  let inValue = false;
  let value = "";
  parser.on("opentag", (tag) => {
    if (CHART_VALUE_TAGS.has(tag.name)) {
      if (points) throw unsupported();
      points = [];
    } else if (points && tag.name === "c:pt") {
      // Points are written in order from zero; anything else is not ours.
      if (tag.attributes.idx?.value !== String(points.length)) throw unsupported();
      inPoint = true;
    } else if (inPoint && tag.name === "c:v") {
      inValue = true;
      value = "";
    }
  });
  parser.on("text", (text) => {
    if (inValue) value += text;
  });
  parser.on("closetag", (tag) => {
    if (inValue && tag.name === "c:v") {
      inValue = false;
      const number = value.trim() === "" ? null : Number(value);
      if (number !== null && !Number.isFinite(number)) throw unsupported();
      points!.push(number);
    } else if (inPoint && tag.name === "c:pt") {
      inPoint = false;
    } else if (points && CHART_VALUE_TAGS.has(tag.name)) {
      data.push(trimPoints(points));
      points = null;
    }
  });
  return data;
}

function xmlText(xml: string): string {
  let text = "";
  for (const match of xml.matchAll(/<a:t>([^<]*)<\/a:t>|<a:t\/>/gu)) {
    text += decodeXmlText(match[1] ?? "");
  }
  return text;
}

/** Notes text lives in the notes body placeholder; other placeholders hold slide numbers. */
function notesText(xml: string): string {
  let text = "";
  for (const shape of xml.matchAll(/<p:sp>[\s\S]*?<\/p:sp>/gu)) {
    if (/<p:ph\b[^>]*\btype="body"/u.test(shape[0])) text += xmlText(shape[0]);
  }
  return text;
}

function decodeXmlText(value: string): string {
  return value.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/gu,
    (_match, entity: string) => {
      if (entity === "amp") return "&";
      if (entity === "lt") return "<";
      if (entity === "gt") return ">";
      if (entity === "quot") return '"';
      if (entity === "apos") return "'";
      const code = entity.startsWith("#x")
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      return String.fromCodePoint(code);
    },
  );
}

const SLIDE_PART = /^ppt\/slides\/slide\d+\.xml$/u;
const CHART_PART = /^ppt\/charts\/chart\d+\.xml$/u;
const SEMANTIC_TEXT_PART =
  /^ppt\/(?:slides\/_rels\/slide\d+\.xml\.rels|notesSlides\/notesSlide\d+\.xml)$/u;

/**
 * Parses every `.xml` and `.rels` part once with a strict XML parser. With
 * `semantic`, it also collects each slide's elements and each chart's numbers
 * during that parse, and keeps the slide-relationship and notes parts the
 * semantic hash reads.
 * Embedded chart workbooks (`ppt/embeddings/*.xlsx`) are checked one level
 * deep the same way.
 */
async function wellFormedXmlParts(
  bytes: Uint8Array,
  fail: BoundedZipFailure,
  semantic?: Readonly<{
    parts: Map<string, string>;
    slideParts: Map<string, readonly ParsedSlideElement[]>;
    chartParts: Map<string, SemanticChartData>;
  }>,
): Promise<void> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const entry of parseBoundedZip(bytes, PPTX_READ_LIMITS, fail)) {
    const xml = /\.(?:xml|rels)$/u.test(entry.name);
    const workbook = semantic !== undefined && /^ppt\/embeddings\/[^/]+\.xlsx$/u.test(entry.name);
    if (!xml && !workbook) continue;
    const data = await inflateBoundedZipEntry(
      bytes,
      entry,
      PPTX_READ_LIMITS.expandedEntryBytes,
      fail,
    );
    if (workbook) {
      await wellFormedXmlParts(data, fail);
      continue;
    }
    let text: string;
    try {
      text = decoder.decode(data);
    } catch {
      throw unsupported();
    }
    if (semantic && SLIDE_PART.test(entry.name)) {
      let elements: readonly ParsedSlideElement[] = [];
      parseStrictXml(text, (parser) => {
        elements = collectSlideElements(parser);
      });
      semantic.slideParts.set(entry.name, elements);
      continue;
    }
    if (semantic && CHART_PART.test(entry.name)) {
      let chart: SemanticChartData = [];
      parseStrictXml(text, (parser) => {
        chart = collectChartData(parser);
      });
      semantic.chartParts.set(entry.name, chart);
      continue;
    }
    parseStrictXml(text);
    if (semantic && SEMANTIC_TEXT_PART.test(entry.name)) semantic.parts.set(entry.name, text);
  }
}

/** Parses `xml` strictly: a DOCTYPE or any well-formedness error fails closed. */
function parseStrictXml(xml: string, collect?: (parser: StrictXmlParser) => void): void {
  const parser = new SaxesParser({ xmlns: true });
  parser.on("doctype", () => {
    throw unsupported();
  });
  parser.on("error", () => {
    throw unsupported();
  });
  collect?.(parser);
  try {
    parser.write(xml).close();
  } catch {
    throw unsupported();
  }
}

/** Removes code points XML 1.0 cannot carry, so the package stays openable. */
function xmlSafe(value: string): string {
  return value.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "");
}

function inches(box: Box): Record<"x" | "y" | "w" | "h", number> {
  return {
    x: box.x / EMU_PER_INCH,
    y: box.y / EMU_PER_INCH,
    w: box.width / EMU_PER_INCH,
    h: box.height / EMU_PER_INCH,
  };
}

function hexColor(value: number): string {
  return (value >>> 8).toString(16).padStart(6, "0").toUpperCase();
}

function transparency(value: number): number {
  return Math.round(((255 - (value & 0xff)) / 255) * 100);
}

function pptxFill(fill: PresentationArtifactFill): Record<string, unknown> {
  return fill.kind === "none"
    ? { color: "FFFFFF", transparency: 100 }
    : { color: hexColor(fill.color), transparency: transparency(fill.color) };
}

type PptxLine = Readonly<{
  color: string;
  transparency: number;
  width: number;
  dashType?: "solid" | "dash" | "sysDot";
}>;

function pptxLine(line: PresentationArtifactLine): PptxLine {
  if (line.fill.kind === "none" || line.width <= 0) {
    return { color: "FFFFFF", transparency: 100, width: 0 };
  }
  return {
    color: hexColor(line.fill.color),
    transparency: transparency(line.fill.color),
    width: roundTo(line.width / EMU_PER_POINT, 2),
    dashType: line.dash === "dot" ? "sysDot" : line.dash,
  };
}

function positiveSize(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw unsupported();
  return value;
}

function roundTo(value: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function unsupported(): PresentationMaterializationError {
  return new PresentationMaterializationError("unsupported_semantics");
}

type PptxRuntime = {
  layout: string;
  author: string;
  defineLayout(options: { name: string; width: number; height: number }): void;
  addSlide(): PptxSlideRuntime;
  write(options: { outputType: "uint8array" }): Promise<unknown>;
};

type PptxSlideRuntime = {
  background: { color: string; transparency?: number };
  addShape(type: string, options: Record<string, unknown>): void;
  addText(text: readonly PptxTextRun[], options: Record<string, unknown>): void;
  addChart(
    type: string,
    data: Array<Record<string, unknown>>,
    options: Record<string, unknown>,
  ): void;
  addTable(rows: unknown[][], options: Record<string, unknown>): void;
  addNotes(notes: string): void;
};
