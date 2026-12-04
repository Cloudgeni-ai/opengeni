import { createHash } from "node:crypto";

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
import { canonicalizeGeneratedPptx, pptxAttributeValue } from "./presentation-pptx";
import type { ArtifactKernelRuntime } from "./runtime";

/**
 * Native presentation -> PPTX export for durable materialization. Each slide
 * is read through the same resolved editor-slide projection the editor paints
 * (inherited master/layout content included), then written with the PPTX
 * writer the presentations Skill uses. Rich text keeps per-run styling.
 *
 * The semantic identity is the slide count plus each slide's text and notes in
 * paint order. It is computed from the projection and again from the written
 * package's slide XML, so a lost or reordered slide or text run fails closed.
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

type SemanticSlide = readonly [text: string, notes: string];

type ProjectedSlide = Readonly<{
  background: PresentationArtifactFill;
  nodes: readonly PresentationArtifactEditorSceneNode[];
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
        background: slide.slide.background,
        nodes: exportedNodes(slide.nodes),
        notes: slide.notes,
      });
    });
    const semantic = slides.map(
      (slide): SemanticSlide => [
        normalizeSemanticText(slide.nodes.map(nodeText).join("")),
        normalizeSemanticText(slide.notes ? richTextString(slide.notes) : ""),
      ],
    );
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
      slide.background = { color: hexColor(projectedSlide.background.color) };
    }
    const byId = new Map(projectedSlide.nodes.map((node) => [node.id, node]));
    for (const node of projectedSlide.nodes) writeNode(slide, node, slideBox(node, byId, 0));
    if (projectedSlide.notes) {
      const notes = richTextString(projectedSlide.notes, "\n");
      if (notes.length > 0) slide.addNotes(notes);
    }
  }
  const output = await pptx.write({ outputType: "uint8array" });
  if (!(output instanceof Uint8Array)) throw unsupported();
  return await canonicalizeGeneratedPptx(output, { repairParagraphProperties: true });
}

/**
 * Semantic hash of a PPTX package read back from its slide and notes XML.
 * Every XML part, including those of embedded chart workbooks, must be
 * well-formed, so stray markup fails the check instead of shipping.
 */
export async function pptxSemanticHash(bytes: Uint8Array): Promise<string> {
  const fail: BoundedZipFailure = (_kind, _message) => {
    throw new PresentationMaterializationError("unsupported_semantics");
  };
  const parts = await wellFormedXmlParts(bytes, fail, true);
  const read = async (name: string): Promise<string> => parts.get(name) ?? "";
  const entries = [...parts.keys()].map((name) => ({ name }));
  const slideNumbers = entries
    .map((entry) => /^ppt\/slides\/slide(\d+)\.xml$/u.exec(entry.name)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number)
    .sort((left, right) => left - right);
  const slides: SemanticSlide[] = [];
  for (const [index, number] of slideNumbers.entries()) {
    if (number !== index + 1) throw unsupported();
    const slideXml = await read(`ppt/slides/slide${number}.xml`);
    const relationships = await read(`ppt/slides/_rels/slide${number}.xml.rels`);
    const notesTarget = /Target="\.\.\/notesSlides\/(notesSlide\d+\.xml)"/u.exec(
      relationships,
    )?.[1];
    const notesXml = notesTarget ? await read(`ppt/notesSlides/${notesTarget}`) : "";
    slides.push([
      normalizeSemanticText(xmlText(slideXml)),
      normalizeSemanticText(notesText(notesXml)),
    ]);
  }
  return semanticHash(slides);
}

function exportedNodes(
  nodes: readonly PresentationArtifactEditorSceneNode[],
): readonly PresentationArtifactEditorSceneNode[] {
  // Layout and master placeholders are prompts for slide content, not content:
  // PowerPoint does not paint an inherited placeholder on a slide either.
  return [...nodes]
    .filter(
      (node) =>
        !(node.inherited && node.content.kind === "shape" && node.content.placeholder !== null),
    )
    .sort((left, right) => left.order - right.order);
}

type Box = Readonly<{ x: number; y: number; width: number; height: number }>;

/** A node's slide box in EMU, mapping group children through the group's child space. */
function slideBox(
  node: PresentationArtifactEditorSceneNode,
  byId: ReadonlyMap<string, PresentationArtifactEditorSceneNode>,
  depth: number,
): Box {
  const own = node.bounds;
  const parent = node.parentId ? byId.get(node.parentId) : undefined;
  if (!parent || parent.content.kind !== "group") return own;
  if (depth > MAX_GROUP_DEPTH) throw unsupported();
  const group = parent.content;
  const outer = slideBox(parent, byId, depth + 1);
  const scaleX = group.childExtentWidth > 0 ? outer.width / group.childExtentWidth : 1;
  const scaleY = group.childExtentHeight > 0 ? outer.height / group.childExtentHeight : 1;
  return {
    x: outer.x + (own.x - group.childOffsetX) * scaleX,
    y: outer.y + (own.y - group.childOffsetY) * scaleY,
    width: own.width * scaleX,
    height: own.height * scaleY,
  };
}

function writeNode(slide: PptxSlideRuntime, node: PresentationArtifactEditorSceneNode, box: Box) {
  const content = node.content;
  const placement = {
    ...inches(box),
    objectName: node.name,
    ...transform(node),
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
        if (content.geometry === "text-box" && content.fill.kind === "none" && line.width === 0) {
          return;
        }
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
      const start = content.start;
      const end = content.end;
      slide.addShape("line", {
        x: Math.min(start.x, end.x) / EMU_PER_INCH,
        y: Math.min(start.y, end.y) / EMU_PER_INCH,
        w: Math.abs(end.x - start.x) / EMU_PER_INCH,
        h: Math.abs(end.y - start.y) / EMU_PER_INCH,
        flipH: end.x < start.x,
        flipV: end.y < start.y,
        line: pptxLine(content.line),
        objectName: node.name,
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
          type: border.dashType ?? "solid",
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
      // PptxGenJS escapes series names everywhere except a bubble chart's
      // workbook table, so there the XML-special characters become their
      // full-width forms rather than markup.
      const seriesName = (name: string): string =>
        content.chartType === "bubble"
          ? name.replace(/[&<>"]/gu, (character) =>
              String.fromCodePoint(character.codePointAt(0)! + 0xfee0),
            )
          : name;
      const data = scatter
        ? [
            { name: "X Values", values: [...(content.series[0]?.xValues ?? [])] },
            ...content.series.map((series) => ({
              name: seriesName(series.name),
              values: [...series.values],
              ...(series.bubbleSizes.length > 0 ? { sizes: [...series.bubbleSizes] } : {}),
            })),
          ]
        : content.series.map((series) => ({
            name: series.name,
            labels: [...series.categories],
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

function nodeText(node: PresentationArtifactEditorSceneNode): string {
  const content = node.content;
  if (content.kind === "shape") {
    return content.text && textRuns(content.text).length > 0 ? richTextString(content.text) : "";
  }
  if (content.kind === "table") {
    return content.rows
      .flatMap((row) =>
        row.filter((cell) => cell !== null).map((cell) => richTextString(cell.text)),
      )
      .join("");
  }
  return "";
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
    .update(JSON.stringify([1, slides]))
    .digest("hex")}`;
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

const SEMANTIC_PART =
  /^ppt\/(?:slides\/(?:_rels\/)?slide\d+\.xml(?:\.rels)?|notesSlides\/notesSlide\d+\.xml)$/u;

/**
 * Parses every `.xml` and `.rels` part with a strict XML parser and returns
 * the slide, slide-relationship and notes parts the semantic hash reads.
 * Embedded chart workbooks (`ppt/embeddings/*.xlsx`) are checked one level
 * deep the same way.
 */
async function wellFormedXmlParts(
  bytes: Uint8Array,
  fail: BoundedZipFailure,
  descend: boolean,
): Promise<Map<string, string>> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const kept = new Map<string, string>();
  for (const entry of parseBoundedZip(bytes, PPTX_READ_LIMITS, fail)) {
    const xml = /\.(?:xml|rels)$/u.test(entry.name);
    const workbook = descend && /^ppt\/embeddings\/[^/]+\.xlsx$/u.test(entry.name);
    if (!xml && !workbook) continue;
    const data = await inflateBoundedZipEntry(
      bytes,
      entry,
      PPTX_READ_LIMITS.expandedEntryBytes,
      fail,
    );
    if (workbook) {
      await wellFormedXmlParts(data, fail, false);
      continue;
    }
    let text: string;
    try {
      text = decoder.decode(data);
    } catch {
      throw unsupported();
    }
    assertWellFormedXml(text);
    if (descend && SEMANTIC_PART.test(entry.name)) kept.set(entry.name, text);
  }
  return kept;
}

function assertWellFormedXml(xml: string): void {
  const parser = new SaxesParser({ xmlns: true });
  parser.on("doctype", () => {
    throw unsupported();
  });
  parser.on("error", () => {
    throw unsupported();
  });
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

function transform(node: PresentationArtifactEditorSceneNode): Record<string, unknown> {
  const rotation = node.transform.rotation / ROTATION_UNITS_PER_DEGREE;
  return {
    ...(rotation !== 0 ? { rotate: rotation } : {}),
    ...(node.transform.flipHorizontal ? { flipH: true } : {}),
    ...(node.transform.flipVertical ? { flipV: true } : {}),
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
  background: { color: string };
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
