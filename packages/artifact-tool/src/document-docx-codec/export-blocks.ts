import {
  type DocumentBlock,
  DocumentPageBreak,
  type DocumentPageGeometry,
  type DocumentParagraph,
  type DocumentParagraphStyle,
  type DocumentSectionStories,
  type DocumentStory,
  type DocumentStoryBlock,
  DocumentTable,
  type DocumentTextRun,
} from "../document";
import {
  type DocxBlock,
  type DocxContext,
  type DocxModule,
  type DocxParagraphChild,
  alignment,
} from "./export-context";
import {
  validateNonCrossingComments,
  validateNonOverlappingChanges,
  validateReviewMarkupForDocx,
} from "./export-review";
import { commentReferenceRun, toDocxChangedTextRun, toDocxTextRun } from "./export-text-runs";
import { appendMap, ptToTwip } from "./values";
import { normalizeHex } from "../document/validation";

export function buildDocxStories(
  stories: DocumentSectionStories,
  page: DocumentPageGeometry,
  docx: DocxModule,
  context: DocxContext,
): {
  default?: import("docx").Header | import("docx").Footer;
  first?: import("docx").Header | import("docx").Footer;
  even?: import("docx").Header | import("docx").Footer;
} {
  const make = (
    story: DocumentStory,
    emitEmpty: boolean,
  ): import("docx").Header | import("docx").Footer | undefined => {
    if (story.items.length === 0 && !emitEmpty) return undefined;
    const children =
      story.items.length > 0
        ? story.items.map((block) => toDocxBlock(block, page, docx, context))
        : [new docx.Paragraph({ children: [] })];
    return story.kind === "header" ? new docx.Header({ children }) : new docx.Footer({ children });
  };
  const result: {
    default?: import("docx").Header | import("docx").Footer;
    first?: import("docx").Header | import("docx").Footer;
    even?: import("docx").Header | import("docx").Footer;
  } = {};
  // Emit explicit empty variants as well as authored ones. Omitting a part
  // means "inherit from the prior section" in Word, which is not equivalent
  // to this model's intentionally empty editable story.
  const defaultStory = make(stories.default, true);
  const firstStory = make(stories.first, true);
  const evenStory = make(stories.even, true);
  if (defaultStory) result.default = defaultStory;
  if (firstStory) result.first = firstStory;
  if (evenStory) result.even = evenStory;
  return result;
}

export function toDocxBlock(
  block: DocumentBlock | DocumentStoryBlock,
  page: DocumentPageGeometry,
  docx: DocxModule,
  context: DocxContext,
): DocxBlock {
  if (block instanceof DocumentPageBreak) {
    return new docx.Paragraph({ children: [new docx.PageBreak()] });
  }
  if (block instanceof DocumentTable) return toDocxTable(block, page, docx);
  const heading = headingLevel(block.style.headingLevel, docx);
  const paragraphAlignment = alignment(block.style.alignment, docx);
  const spacing = {
    ...(block.style.spaceBeforePt !== undefined
      ? { before: ptToTwip(block.style.spaceBeforePt) }
      : {}),
    ...(block.style.spaceAfterPt !== undefined
      ? { after: ptToTwip(block.style.spaceAfterPt) }
      : {}),
    ...(block.style.lineHeight !== undefined
      ? { line: Math.round(block.style.lineHeight * 240) }
      : {}),
  };
  const list = block.style.list;
  return new docx.Paragraph({
    ...(heading ? { heading } : {}),
    ...(paragraphAlignment ? { alignment: paragraphAlignment } : {}),
    ...(Object.keys(spacing).length > 0 ? { spacing } : {}),
    ...(block.style.keepNext !== undefined ? { keepNext: block.style.keepNext } : {}),
    ...(block.style.pageBreakBefore !== undefined
      ? { pageBreakBefore: block.style.pageBreakBefore }
      : {}),
    ...(list
      ? {
          numbering: {
            reference: list.kind === "bullet" ? "opengeni-bullet" : "opengeni-number",
            level: list.level ?? 0,
            ...(context.listInstances.has(block.id)
              ? { instance: context.listInstances.get(block.id)! }
              : {}),
          },
        }
      : {}),
    children: toDocxParagraphChildren(block, docx, context),
  });
}

function toDocxTable(
  block: DocumentTable,
  page: DocumentPageGeometry,
  docx: DocxModule,
): import("docx").Table {
  const columnCount = block.rows[0]?.length ?? 0;
  const usableWidth = page.widthPt - page.marginLeftPt - page.marginRightPt;
  const totalWidth =
    block.style.widthPt ??
    block.style.columnWidthsPt?.reduce((total, width) => total + width, 0) ??
    usableWidth;
  const columnWidths =
    block.style.columnWidthsPt ??
    Array.from({ length: columnCount }, () => totalWidth / columnCount);
  // The page and its margins are serialized in whole twips, and the grid must
  // fit that serialized text width. Rounding each column can add up to half a
  // twip per column and push a full-width grid past it (three columns on A4:
  // 3 x 3009 > 9026), so the importer would reject our own file.
  const columnWidthsTwip = fitTwipsWithin(
    columnWidths,
    ptToTwip(page.widthPt) - ptToTwip(page.marginLeftPt) - ptToTwip(page.marginRightPt),
  );
  // Derive tblW from the exact serialized grid so our own DOCX passes the
  // strict fixed-grid consistency check on import.
  const tableWidthTwip = columnWidthsTwip.reduce((sum, width) => sum + width, 0);
  const padding = ptToTwip(block.style.cellPaddingPt ?? 6);
  const borderColor = normalizeHex(block.style.borderColor ?? "#D1D5DB").slice(1);
  const border = { style: docx.BorderStyle.SINGLE, size: 4, color: borderColor };
  return new docx.Table({
    width: { size: tableWidthTwip, type: docx.WidthType.DXA },
    columnWidths: columnWidthsTwip,
    indent: { size: padding, type: docx.WidthType.DXA },
    layout: docx.TableLayoutType.FIXED,
    margins: { top: padding, bottom: padding, left: padding, right: padding },
    borders: {
      top: border,
      bottom: border,
      left: border,
      right: border,
      insideHorizontal: border,
      insideVertical: border,
    },
    rows: block.rows.map(
      (row, rowIndex) =>
        new docx.TableRow({
          tableHeader: rowIndex < (block.style.headerRows ?? 0),
          cantSplit: !(block.style.allowRowSplit ?? false),
          children: row.map(
            (cell, columnIndex) =>
              new docx.TableCell({
                width: {
                  size: columnWidthsTwip[columnIndex] ?? ptToTwip(72),
                  type: docx.WidthType.DXA,
                },
                verticalAlign: docx.VerticalAlign.CENTER,
                margins: { top: padding, bottom: padding, left: padding, right: padding },
                ...(rowIndex < (block.style.headerRows ?? 0) && block.style.headerFill
                  ? { shading: { fill: normalizeHex(block.style.headerFill).slice(1) } }
                  : {}),
                children: [
                  new docx.Paragraph({ children: cell.map((run) => toDocxTextRun(run, docx)) }),
                ],
              }),
          ),
        }),
    ),
  });
}

function toDocxParagraphChildren(
  block: DocumentParagraph,
  docx: DocxModule,
  context: DocxContext,
): DocxParagraphChild[] {
  const comments = context.commentsByBlock.get(block.id) ?? [];
  const changes = context.changesByBlock.get(block.id) ?? [];
  const paragraphText = block.text;
  validateNonCrossingComments(comments.map(({ thread }) => thread));
  validateNonOverlappingChanges(changes.map(({ change }) => change));
  validateReviewMarkupForDocx(
    block,
    comments.map(({ thread }) => thread),
    changes.map(({ change }) => change),
  );
  const boundaries = new Set<number>([0, paragraphText.length]);
  const runSpans: Array<{ start: number; end: number; run: DocumentTextRun }> = [];
  const pointComments = new Map<number, typeof comments>();
  const openingComments = new Map<number, typeof comments>();
  const closingComments = new Map<number, typeof comments>();
  let offset = 0;
  for (const run of block.runs) {
    const start = offset;
    offset += run.text.length;
    runSpans.push({ start, end: offset, run });
    boundaries.add(start);
    boundaries.add(offset);
  }
  for (const { thread } of comments) {
    boundaries.add(thread.start);
    boundaries.add(thread.end);
  }
  for (const comment of comments) {
    if (comment.thread.start === comment.thread.end) {
      appendMap(pointComments, comment.thread.start, comment);
    } else {
      appendMap(openingComments, comment.thread.start, comment);
      appendMap(closingComments, comment.thread.end, comment);
    }
  }
  for (const values of openingComments.values()) {
    values.sort((left, right) => right.thread.end - left.thread.end);
  }
  for (const values of closingComments.values()) {
    values.sort((left, right) => right.thread.start - left.thread.start);
  }
  for (const { change } of changes) {
    boundaries.add(change.start);
    boundaries.add(change.end);
  }
  const points = [...boundaries].sort((a, b) => a - b);
  const sortedChanges = [...changes].sort(
    (left, right) => left.change.start - right.change.start || left.change.end - right.change.end,
  );
  const children: DocxParagraphChild[] = [];
  if (paragraphText.length === 0) {
    for (const { numericId } of pointComments.get(0) ?? []) {
      children.push(
        new docx.CommentRangeStart(numericId),
        new docx.CommentRangeEnd(numericId),
        commentReferenceRun(numericId, docx),
      );
    }
    children.push(...block.runs.map((run) => toDocxTextRun(run, docx)));
    return children;
  }
  let runIndex = 0;
  let changeIndex = 0;
  for (let index = 0; index < points.length; index++) {
    const point = points[index]!;
    for (const { numericId } of pointComments.get(point) ?? []) {
      children.push(
        new docx.CommentRangeStart(numericId),
        new docx.CommentRangeEnd(numericId),
        commentReferenceRun(numericId, docx),
      );
    }
    for (const { numericId } of openingComments.get(point) ?? []) {
      children.push(new docx.CommentRangeStart(numericId));
    }
    const next = points[index + 1];
    if (next !== undefined && next > point) {
      while (runSpans[runIndex] && runSpans[runIndex]!.end <= point) runIndex += 1;
      const span = runSpans[runIndex];
      if (!span) throw new Error(`Document paragraph ${block.id} has a discontinuous run map`);
      if (span.start > point || span.end < next)
        throw new Error(`Document paragraph ${block.id} has a discontinuous run map`);
      const text = span.run.text.slice(point - span.start, next - span.start);
      while (
        sortedChanges[changeIndex]?.change.end !== undefined &&
        sortedChanges[changeIndex]!.change.end <= point
      ) {
        changeIndex += 1;
      }
      const candidate = sortedChanges[changeIndex];
      const active =
        candidate && candidate.change.start <= point && candidate.change.end >= next
          ? candidate
          : undefined;
      if (!active || point === active.change.start) {
        children.push(
          active
            ? toDocxChangedTextRun(
                paragraphText.slice(active.change.start, active.change.end),
                span.run.style,
                active,
                docx,
              )
            : toDocxChangedTextRun(text, span.run.style, undefined, docx),
        );
      }
    }
    if (next !== undefined) {
      for (const { numericId } of closingComments.get(next) ?? []) {
        children.push(new docx.CommentRangeEnd(numericId));
        children.push(commentReferenceRun(numericId, docx));
      }
    }
  }
  return children;
}

function headingLevel(
  level: DocumentParagraphStyle["headingLevel"],
  docx: DocxModule,
): (typeof import("docx").HeadingLevel)[keyof typeof import("docx").HeadingLevel] | undefined {
  if (!level) return undefined;
  return [
    docx.HeadingLevel.HEADING_1,
    docx.HeadingLevel.HEADING_2,
    docx.HeadingLevel.HEADING_3,
    docx.HeadingLevel.HEADING_4,
    docx.HeadingLevel.HEADING_5,
    docx.HeadingLevel.HEADING_6,
  ][level - 1];
}

/**
 * Rounds each width to whole twips, then, only if the rounded total exceeds
 * `limitTwip`, takes the excess back one twip at a time from the widths that
 * rounding enlarged the most. Model widths are at least 1pt (20 twips) and fit
 * the text width within 0.01pt, so the excess is only a few twips.
 */
function fitTwipsWithin(widthsPt: readonly number[], limitTwip: number): number[] {
  const widthsTwip = widthsPt.map(ptToTwip);
  const excess = widthsTwip.reduce((sum, width) => sum + width, 0) - limitTwip;
  if (excess <= 0) return widthsTwip;
  const byRoundingGain = widthsTwip
    .map((width, index) => ({ index, gain: width - widthsPt[index]! * 20 }))
    .sort((left, right) => right.gain - left.gain || left.index - right.index);
  for (let step = 0; step < excess; step += 1) {
    const { index } = byRoundingGain[step % byRoundingGain.length]!;
    widthsTwip[index] = widthsTwip[index]! - 1;
  }
  return widthsTwip;
}
