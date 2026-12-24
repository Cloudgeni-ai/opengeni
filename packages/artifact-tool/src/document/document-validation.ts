import type { Document } from "../document";
import { DocumentParagraph, DocumentTable } from "./blocks";
import { MAX_DOCUMENT_BLOCKS, MAX_TABLE_CELLS, MAX_TEXT_LENGTH, MAX_TEXT_RUNS } from "./internal";
import {
  ensureCapacity,
  validateAnchor,
  validateAuthor,
  validateIsoDate,
  validatePage,
  validateParagraphStyle,
  validateTableStyle,
  validateText,
  validateTextStyle,
} from "./validation";

export function validateDocument(document: Document): void {
  if (typeof document.evenAndOddHeaders !== "boolean")
    throw new Error("Document evenAndOddHeaders is invalid");
  if (typeof document.trackRevisions !== "boolean")
    throw new Error("Document trackRevisions is invalid");
  ensureCapacity(document.sections.items.length, 10_000, "document sections");
  if (document.sections.items.length === 0)
    throw new Error("Document must have at least one section");
  if (document.sections.items[0]?.startBlockIndex !== 0)
    throw new Error("The first document section must start at block 0");
  let previousStart = -1;
  for (const section of document.sections.items) {
    if (
      !Number.isSafeInteger(section.startBlockIndex) ||
      section.startBlockIndex <= previousStart ||
      section.startBlockIndex > document.blocks.items.length
    ) {
      throw new Error(`Invalid section boundary at body block ${section.startBlockIndex}`);
    }
    previousStart = section.startBlockIndex;
    if (typeof section.titlePage !== "boolean") throw new Error("Section titlePage is invalid");
    validatePage(section.page);
  }
  const allStoryBlocks = document.allStoryBlocks();
  ensureCapacity(document.blocks.items.length, MAX_DOCUMENT_BLOCKS, "document blocks");
  ensureCapacity(allStoryBlocks.length, MAX_DOCUMENT_BLOCKS, "all document story blocks");
  let cells = 0;
  let textLength = 0;
  let runCount = 0;
  let replyCount = 0;
  for (const block of allStoryBlocks) {
    if (block instanceof DocumentParagraph) {
      validateParagraphStyle(block.style);
      validateText(block.text, "document paragraph");
      for (const run of block.runs) {
        runCount += 1;
        ensureCapacity(runCount, MAX_TEXT_RUNS, "document text runs");
        validateTextStyle(run.style);
        textLength += run.text.length;
        ensureCapacity(textLength, MAX_TEXT_LENGTH, "document text");
      }
    } else if (block instanceof DocumentTable) {
      const width = block.rows[0]?.length ?? 0;
      if (width === 0 || block.rows.some((row) => row.length !== width))
        throw new Error(`Document table ${block.id} is not rectangular`);
      cells += block.rows.length * width;
      ensureCapacity(cells, MAX_TABLE_CELLS, "document table cells");
      for (const row of block.rows)
        for (const cell of row)
          for (const run of cell) {
            runCount += 1;
            ensureCapacity(runCount, MAX_TEXT_RUNS, "document text runs");
            validateText(run.text, "document table text");
            validateTextStyle(run.style);
            textLength += run.text.length;
            ensureCapacity(textLength, MAX_TEXT_LENGTH, "document text");
          }
    }
  }
  const blockCount = allStoryBlocks.length;
  if (blockCount !== document.trackedBlockCount) {
    throw new Error("Document blocks were mutated outside the authoritative edit API");
  }
  if (cells !== document.trackedCellCount) {
    throw new Error("Document table cells were mutated outside the authoritative edit API");
  }
  if (runCount !== document.trackedRunCount) {
    throw new Error("Document text runs were mutated outside the authoritative edit API");
  }
  for (let sectionIndex = 0; sectionIndex < document.sections.items.length; sectionIndex++) {
    const section = document.sections.items[sectionIndex]!;
    const end =
      document.sections.items[sectionIndex + 1]?.startBlockIndex ?? document.blocks.items.length;
    for (const block of document.blocks.items.slice(section.startBlockIndex, end)) {
      if (block instanceof DocumentTable)
        validateTableStyle(
          block.style,
          block.rows[0]?.length ?? 0,
          block.rows.length,
          section.page,
        );
    }
    for (const story of section.allStories()) {
      for (const block of story.items) {
        if (block instanceof DocumentTable)
          validateTableStyle(
            block.style,
            block.rows[0]?.length ?? 0,
            block.rows.length,
            section.page,
          );
      }
    }
  }
  const paragraphIds = new Map(
    allStoryBlocks
      .filter((block): block is DocumentParagraph => block instanceof DocumentParagraph)
      .map((block) => [block.id, block]),
  );
  ensureCapacity(document.comments.items.length, 100_000, "document comments");
  ensureCapacity(document.changes.items.length, 100_000, "document tracked changes");
  const commentRangesByBlock = new Map<string, Array<{ start: number; end: number }>>();
  const changeRangesByBlock = new Map<string, Array<{ start: number; end: number }>>();
  for (const comment of document.comments.items) {
    const block = paragraphIds.get(comment.blockId);
    if (!block) throw new Error(`Comment ${comment.id} references a missing paragraph`);
    validateAnchor(block, comment.start, comment.end, true);
    if (comment.replies.length === 0)
      throw new Error(`Comment ${comment.id} must contain a root reply`);
    appendRange(commentRangesByBlock, comment.blockId, comment);
    for (const reply of comment.replies) {
      validateAuthor(reply.author);
      validateText(reply.text, "document comment reply");
      validateIsoDate(reply.createdAt);
      textLength += reply.text.length;
      ensureCapacity(textLength, MAX_TEXT_LENGTH, "document text");
      replyCount += 1;
      ensureCapacity(replyCount, 100_000, "document comment replies");
    }
  }
  if (replyCount !== document.trackedReplyCount) {
    throw new Error("Document comment replies were mutated outside the authoritative edit API");
  }
  if (textLength !== document.trackedTextLength) {
    throw new Error("Document text was mutated outside the authoritative edit API");
  }
  for (const change of document.changes.items) {
    const block = paragraphIds.get(change.blockId);
    if (!block) throw new Error(`Tracked change ${change.id} references a missing paragraph`);
    validateAnchor(block, change.start, change.end, false);
    validateAuthor(change.author);
    validateIsoDate(change.createdAt);
    appendRange(changeRangesByBlock, change.blockId, change);
  }
  for (const ranges of commentRangesByBlock.values()) assertNonCrossingCommentRanges(ranges);
  for (const ranges of changeRangesByBlock.values())
    assertNonOverlappingTrackedChangeRanges(ranges);
}

function appendRange(
  map: Map<string, Array<{ start: number; end: number }>>,
  blockId: string,
  range: { start: number; end: number },
): void {
  const ranges = map.get(blockId);
  if (ranges) ranges.push(range);
  else map.set(blockId, [range]);
}

export function appendRangeObject<T>(map: Map<string, T[]>, blockId: string, value: T): void {
  const values = map.get(blockId);
  if (values) values.push(value);
  else map.set(blockId, [value]);
}

export function assertNonOverlappingTrackedChangeRanges(
  ranges: readonly { start: number; end: number }[],
): void {
  const sorted = [...ranges].sort(
    (left, right) => left.start - right.start || left.end - right.end,
  );
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index]!.start < sorted[index - 1]!.end) {
      throw new Error("Tracked changes must not overlap");
    }
  }
}

export function assertNonCrossingCommentRanges(
  ranges: readonly { start: number; end: number }[],
): void {
  const sorted = [...ranges].sort(
    (left, right) => left.start - right.start || right.end - left.end,
  );
  const activeEnds: number[] = [];
  for (const range of sorted) {
    while (activeEnds.length > 0 && range.start >= activeEnds[activeEnds.length - 1]!) {
      activeEnds.pop();
    }
    const enclosingEnd = activeEnds[activeEnds.length - 1];
    if (enclosingEnd !== undefined && range.end > enclosingEnd) {
      throw new Error("Comment ranges must be nested or disjoint, not crossing");
    }
    if (range.end > range.start) activeEnds.push(range.end);
  }
}
