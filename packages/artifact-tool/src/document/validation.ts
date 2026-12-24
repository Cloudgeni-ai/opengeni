import { isRecord } from "@opengeni/contracts/values";
import type { DocumentParagraph } from "./blocks";
import type {
  DocumentPageGeometry,
  DocumentParagraphStyle,
  DocumentTableStyle,
  DocumentTextStyle,
  DocumentTextStylePatch,
  SerializedDocument,
} from "./contract";
import {
  MAX_DOCUMENT_BLOCKS,
  MAX_STRUCTURAL_ID,
  MAX_TABLE_CELLS,
  MAX_TEXT_LENGTH,
  MAX_TEXT_RUNS,
  NAMESPACE_PATTERN,
} from "./internal";

export function validateSerializedDocumentEnvelope(
  value: unknown,
): asserts value is SerializedDocument {
  if (!isRecord(value)) throw new Error("Serialized document must be an object");
  assertOnlyKeys(
    value,
    [
      "version",
      "idNamespace",
      "nextId",
      "revision",
      "evenAndOddHeaders",
      "trackRevisions",
      "page",
      "blocks",
      "sections",
      "comments",
      "changes",
    ],
    "serialized document",
  );
  if (value.version !== 1)
    throw new Error(`Unsupported document model version: ${String(value.version)}`);
  if (typeof value.idNamespace !== "string" || !NAMESPACE_PATTERN.test(value.idNamespace)) {
    throw new Error("Serialized document idNamespace is invalid");
  }
  if (
    !Number.isSafeInteger(value.nextId) ||
    (value.nextId as number) < 1 ||
    (value.nextId as number) > MAX_STRUCTURAL_ID + 1
  ) {
    throw new Error("Serialized document nextId is invalid");
  }
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 0)
    throw new Error("Serialized document revision is invalid");
  if (value.evenAndOddHeaders !== undefined && typeof value.evenAndOddHeaders !== "boolean") {
    throw new Error("Serialized document evenAndOddHeaders is invalid");
  }
  if (value.trackRevisions !== undefined && typeof value.trackRevisions !== "boolean") {
    throw new Error("Serialized document trackRevisions is invalid");
  }
  if (!isRecord(value.page)) throw new Error("Serialized document page is invalid");
  validatePage(value.page as DocumentPageGeometry);
  const body = boundedArray(value.blocks, MAX_DOCUMENT_BLOCKS, "serialized document blocks");
  const sections = boundedArray(value.sections, 10_000, "serialized document sections");
  const comments = boundedArray(value.comments, 100_000, "serialized document comments");
  const changes = boundedArray(value.changes, 100_000, "serialized document changes");
  let totalBlocks = body.length;
  let totalCells = 0;
  let totalText = 0;
  let totalRuns = 0;
  const inspectBlock = (candidate: unknown, allowPageBreak: boolean): void => {
    if (
      !isRecord(candidate) ||
      typeof candidate.kind !== "string" ||
      typeof candidate.id !== "string"
    )
      throw new Error("Serialized document block is invalid");
    if (candidate.kind === "pageBreak") {
      if (!allowPageBreak) throw new Error("Headers and footers cannot contain page breaks");
      assertOnlyKeys(candidate, ["kind", "id"], "serialized page break");
      return;
    }
    if (candidate.kind === "paragraph") {
      assertOnlyKeys(candidate, ["kind", "id", "runs", "style"], "serialized paragraph");
      const runs = boundedArray(candidate.runs, 1_000_000, "serialized paragraph runs");
      totalRuns += runs.length;
      ensureCapacity(totalRuns, MAX_TEXT_RUNS, "serialized document text runs");
      if (!isRecord(candidate.style)) throw new Error("Serialized paragraph style is invalid");
      validateParagraphStyle(candidate.style as DocumentParagraphStyle);
      for (const run of runs) {
        if (!isRecord(run) || typeof run.text !== "string" || !isRecord(run.style))
          throw new Error("Serialized text run is invalid");
        assertOnlyKeys(run, ["text", "style"], "serialized text run");
        validateText(run.text, "serialized document text");
        validateTextStyle(run.style as DocumentTextStyle);
        totalText += run.text.length;
        ensureCapacity(totalText, MAX_TEXT_LENGTH, "serialized document text");
      }
      return;
    }
    if (candidate.kind !== "table")
      throw new Error(`Unknown serialized document block kind: ${candidate.kind}`);
    assertOnlyKeys(candidate, ["kind", "id", "rows", "style"], "serialized table");
    const rows = boundedArray(candidate.rows, MAX_TABLE_CELLS, "serialized table rows");
    if (rows.length === 0 || !isRecord(candidate.style))
      throw new Error("Serialized table is invalid");
    let columnCount: number | undefined;
    for (const row of rows) {
      const cells = boundedArray(row, MAX_TABLE_CELLS, "serialized table cells");
      if (columnCount === undefined) columnCount = cells.length;
      if (cells.length === 0 || cells.length !== columnCount)
        throw new Error("Serialized table must be a non-empty rectangle");
      totalCells += cells.length;
      ensureCapacity(totalCells, MAX_TABLE_CELLS, "serialized table cells");
      for (const cell of cells) {
        const runs = boundedArray(cell, 1_000_000, "serialized table cell runs");
        totalRuns += runs.length;
        ensureCapacity(totalRuns, MAX_TEXT_RUNS, "serialized document text runs");
        for (const run of runs) {
          if (!isRecord(run) || typeof run.text !== "string" || !isRecord(run.style))
            throw new Error("Serialized table text run is invalid");
          assertOnlyKeys(run, ["text", "style"], "serialized table text run");
          validateText(run.text, "serialized table text");
          validateTextStyle(run.style as DocumentTextStyle);
          totalText += run.text.length;
          ensureCapacity(totalText, MAX_TEXT_LENGTH, "serialized document text");
        }
      }
    }
  };
  for (const block of body) inspectBlock(block, true);
  for (const section of sections) {
    if (
      !isRecord(section) ||
      typeof section.id !== "string" ||
      !Number.isSafeInteger(section.startBlockIndex) ||
      !isRecord(section.page)
    ) {
      throw new Error("Serialized document section is invalid");
    }
    assertOnlyKeys(
      section,
      ["id", "startBlockIndex", "titlePage", "page", "headers", "footers"],
      "serialized section",
    );
    if (section.titlePage !== undefined && typeof section.titlePage !== "boolean") {
      throw new Error("Serialized section titlePage is invalid");
    }
    validatePage(section.page as DocumentPageGeometry);
    for (const groupName of ["headers", "footers"] as const) {
      const group = section[groupName];
      if (!isRecord(group)) throw new Error(`Serialized section ${groupName} are invalid`);
      assertOnlyKeys(group, ["default", "first", "even"], `serialized section ${groupName}`);
      for (const variant of ["default", "first", "even"] as const) {
        const story = group[variant];
        if (!isRecord(story) || typeof story.id !== "string")
          throw new Error(`Serialized section ${groupName}.${variant} is invalid`);
        assertOnlyKeys(story, ["id", "blocks"], `serialized section ${groupName}.${variant}`);
        const storyBlocks = boundedArray(
          story.blocks,
          MAX_DOCUMENT_BLOCKS,
          "serialized header/footer blocks",
        );
        totalBlocks += storyBlocks.length;
        ensureCapacity(totalBlocks, MAX_DOCUMENT_BLOCKS, "all serialized document story blocks");
        for (const block of storyBlocks) inspectBlock(block, false);
      }
    }
  }
  let replyCount = 0;
  for (const comment of comments) {
    if (
      !isRecord(comment) ||
      typeof comment.id !== "string" ||
      typeof comment.blockId !== "string" ||
      !Number.isSafeInteger(comment.start) ||
      !Number.isSafeInteger(comment.end) ||
      typeof comment.resolved !== "boolean"
    ) {
      throw new Error("Serialized document comment is invalid");
    }
    assertOnlyKeys(
      comment,
      ["id", "blockId", "start", "end", "resolved", "replies"],
      "serialized comment",
    );
    const replies = boundedArray(comment.replies, 100_000, "serialized comment replies");
    if (replies.length === 0) throw new Error("Serialized comment must contain a root reply");
    replyCount += replies.length;
    ensureCapacity(replyCount, 100_000, "serialized comment replies");
    for (const reply of replies) {
      if (
        !isRecord(reply) ||
        typeof reply.author !== "string" ||
        typeof reply.text !== "string" ||
        typeof reply.createdAt !== "string"
      )
        throw new Error("Serialized document comment reply is invalid");
      assertOnlyKeys(reply, ["author", "text", "createdAt"], "serialized comment reply");
      validateAuthor(reply.author);
      validateText(reply.text, "serialized comment reply");
      validateIsoDate(reply.createdAt);
      totalText += reply.text.length;
      ensureCapacity(totalText, MAX_TEXT_LENGTH, "serialized document text");
    }
  }
  for (const change of changes) {
    if (
      !isRecord(change) ||
      typeof change.id !== "string" ||
      typeof change.blockId !== "string" ||
      (change.kind !== "insert" && change.kind !== "delete") ||
      !Number.isSafeInteger(change.start) ||
      !Number.isSafeInteger(change.end) ||
      typeof change.author !== "string" ||
      typeof change.createdAt !== "string"
    ) {
      throw new Error("Serialized tracked change is invalid");
    }
    assertOnlyKeys(
      change,
      ["id", "blockId", "kind", "start", "end", "author", "createdAt"],
      "serialized tracked change",
    );
  }
  const firstPage = (sections[0] as { page?: unknown } | undefined)?.page;
  if (
    !isRecord(firstPage) ||
    !samePageGeometry(firstPage as DocumentPageGeometry, value.page as DocumentPageGeometry)
  ) {
    throw new Error("Serialized document page must equal its first section page");
  }
}

function samePageGeometry(left: DocumentPageGeometry, right: DocumentPageGeometry): boolean {
  return (
    left.widthPt === right.widthPt &&
    left.heightPt === right.heightPt &&
    left.marginTopPt === right.marginTopPt &&
    left.marginRightPt === right.marginRightPt &&
    left.marginBottomPt === right.marginBottomPt &&
    left.marginLeftPt === right.marginLeftPt &&
    (left.headerPt ?? 36) === (right.headerPt ?? 36) &&
    (left.footerPt ?? 36) === (right.footerPt ?? 36) &&
    (left.gutterPt ?? 0) === (right.gutterPt ?? 0)
  );
}

export function validatePage(page: DocumentPageGeometry): void {
  if (!isRecord(page)) throw new Error("Document page geometry must be an object");
  assertOnlyKeys(
    page,
    [
      "widthPt",
      "heightPt",
      "marginTopPt",
      "marginRightPt",
      "marginBottomPt",
      "marginLeftPt",
      "headerPt",
      "footerPt",
      "gutterPt",
    ],
    "document page geometry",
  );
  finiteInRange(page.widthPt, 72, 14_400, "page width");
  finiteInRange(page.heightPt, 72, 14_400, "page height");
  for (const [name, value] of Object.entries({
    top: page.marginTopPt,
    right: page.marginRightPt,
    bottom: page.marginBottomPt,
    left: page.marginLeftPt,
  })) {
    finiteInRange(value, 0, 2_880, `${name} page margin`);
  }
  finiteInRange(page.headerPt ?? 36, 0, 2_880, "header page margin");
  finiteInRange(page.footerPt ?? 36, 0, 2_880, "footer page margin");
  finiteInRange(page.gutterPt ?? 0, 0, 2_880, "page gutter");
  if (page.marginLeftPt + page.marginRightPt >= page.widthPt)
    throw new Error("Horizontal page margins consume the full page width");
  if (page.marginTopPt + page.marginBottomPt >= page.heightPt)
    throw new Error("Vertical page margins consume the full page height");
}

export function validateTextStyle(style: DocumentTextStyle): void {
  if (!isRecord(style)) throw new Error("Document text style must be an object");
  assertOnlyKeys(
    style,
    ["fontFamily", "fontSizePt", "color", "bold", "italic", "underline", "strike"],
    "document text style",
  );
  if (style.fontFamily !== undefined && !/^[\p{L}\p{N} .,_'-]{1,128}$/u.test(style.fontFamily)) {
    throw new Error(`Unsafe or invalid document font family: ${style.fontFamily}`);
  }
  if (style.fontSizePt !== undefined) finiteInRange(style.fontSizePt, 1, 1_000, "font size");
  if (style.color !== undefined) normalizeHex(style.color);
  for (const key of ["bold", "italic", "underline", "strike"] as const) {
    if (style[key] !== undefined && typeof style[key] !== "boolean")
      throw new Error(`Document text style ${key} must be boolean`);
  }
}

export function validateTextStylePatch(style: DocumentTextStylePatch): void {
  if (!isRecord(style)) throw new Error("Document text style patch must be an object");
  const allowed = new Set([
    "fontFamily",
    "fontSizePt",
    "color",
    "bold",
    "italic",
    "underline",
    "strike",
  ]);
  for (const key of Object.keys(style))
    if (!allowed.has(key)) throw new Error(`Unknown document text style property: ${key}`);
  const materialized: {
    -readonly [Key in keyof DocumentTextStyle]: DocumentTextStyle[Key];
  } = {};
  if (style.fontFamily !== undefined && style.fontFamily !== null)
    materialized.fontFamily = style.fontFamily;
  if (style.fontSizePt !== undefined && style.fontSizePt !== null)
    materialized.fontSizePt = style.fontSizePt;
  if (style.color !== undefined && style.color !== null) materialized.color = style.color;
  for (const key of ["bold", "italic", "underline", "strike"] as const) {
    const value = style[key];
    if (value !== undefined && value !== null) materialized[key] = value;
  }
  validateTextStyle(materialized);
}

export function validateParagraphStyle(style: DocumentParagraphStyle): void {
  if (!isRecord(style)) throw new Error("Document paragraph style must be an object");
  assertOnlyKeys(
    style,
    [
      "headingLevel",
      "alignment",
      "spaceBeforePt",
      "spaceAfterPt",
      "lineHeight",
      "keepNext",
      "pageBreakBefore",
      "list",
    ],
    "document paragraph style",
  );
  if (
    style.headingLevel !== undefined &&
    (!Number.isInteger(style.headingLevel) || style.headingLevel < 1 || style.headingLevel > 6)
  )
    throw new Error("Heading level must be 1-6");
  if (
    style.alignment !== undefined &&
    !["left", "center", "right", "justify"].includes(style.alignment)
  )
    throw new Error(`Invalid paragraph alignment: ${String(style.alignment)}`);
  if (style.spaceBeforePt !== undefined)
    finiteInRange(style.spaceBeforePt, 0, 2_880, "paragraph space before");
  if (style.spaceAfterPt !== undefined)
    finiteInRange(style.spaceAfterPt, 0, 2_880, "paragraph space after");
  if (style.lineHeight !== undefined)
    finiteInRange(style.lineHeight, 0.5, 10, "paragraph line height");
  for (const key of ["keepNext", "pageBreakBefore"] as const) {
    if (style[key] !== undefined && typeof style[key] !== "boolean")
      throw new Error(`Document paragraph style ${key} must be boolean`);
  }
  if (style.list !== undefined) {
    if (!isRecord(style.list) || (style.list.kind !== "bullet" && style.list.kind !== "number"))
      throw new Error("Document list kind must be bullet or number");
    assertOnlyKeys(style.list, ["kind", "level", "instanceId"], "document list style");
    if (
      style.list.level !== undefined &&
      (!Number.isInteger(style.list.level) || style.list.level < 0 || style.list.level > 8)
    )
      throw new Error("List level must be 0-8");
    if (
      style.list.instanceId !== undefined &&
      !/^[A-Za-z0-9:_-]{1,128}$/u.test(style.list.instanceId)
    ) {
      throw new Error("List instanceId must contain 1-128 safe identifier characters");
    }
  }
}

export function validateTableStyle(
  style: DocumentTableStyle,
  columnCount: number,
  rowCount: number,
  page: DocumentPageGeometry,
): void {
  if (!isRecord(style)) throw new Error("Document table style must be an object");
  assertOnlyKeys(
    style,
    [
      "widthPt",
      "columnWidthsPt",
      "headerRows",
      "cellPaddingPt",
      "borderColor",
      "headerFill",
      "allowRowSplit",
    ],
    "document table style",
  );
  const usableWidth = page.widthPt - page.marginLeftPt - page.marginRightPt;
  if (style.widthPt !== undefined) fitsUsableWidth(style.widthPt, usableWidth, "table width");
  if (style.columnWidthsPt !== undefined) {
    if (style.columnWidthsPt.length !== columnCount)
      throw new Error("Table columnWidthsPt must match the table column count");
    for (const width of style.columnWidthsPt)
      fitsUsableWidth(width, usableWidth, "table column width");
    const sum = style.columnWidthsPt.reduce((total, width) => total + width, 0);
    if (sum > usableWidth + TABLE_WIDTH_TOLERANCE_PT)
      throw new Error("Table column widths exceed the usable page width");
    if (style.widthPt !== undefined && Math.abs(sum - style.widthPt) > 0.01) {
      throw new Error("Table widthPt must exactly equal the sum of columnWidthsPt");
    }
  }
  if (
    style.headerRows !== undefined &&
    (!Number.isInteger(style.headerRows) || style.headerRows < 0 || style.headerRows > rowCount)
  )
    throw new Error("Table headerRows must fit within the table row count");
  if (style.cellPaddingPt !== undefined)
    finiteInRange(style.cellPaddingPt, 0, 144, "table cell padding");
  if (style.borderColor !== undefined) normalizeHex(style.borderColor);
  if (style.headerFill !== undefined) normalizeHex(style.headerFill);
  if (style.allowRowSplit !== undefined && typeof style.allowRowSplit !== "boolean") {
    throw new Error("Table allowRowSplit must be boolean");
  }
}

export function validateAnchor(
  block: DocumentParagraph,
  start: number,
  end: number,
  allowPoint: boolean,
): void {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end > block.text.length ||
    (!allowPoint && start === end)
  ) {
    throw new Error("Invalid document text anchor");
  }
  if (!isUnicodeBoundary(block.text, start) || !isUnicodeBoundary(block.text, end)) {
    throw new Error("Document text anchors must not split a Unicode surrogate pair");
  }
}

export function sameTextStyle(left: DocumentTextStyle, right: DocumentTextStyle): boolean {
  return (
    left.fontFamily === right.fontFamily &&
    left.fontSizePt === right.fontSizePt &&
    left.color === right.color &&
    left.bold === right.bold &&
    left.italic === right.italic &&
    left.underline === right.underline &&
    left.strike === right.strike
  );
}

export function validateAuthor(value: string): string {
  validateText(value, "document author");
  if (value.trim().length === 0 || value.length > 255)
    throw new Error("Document author must contain 1-255 characters");
  return value;
}

export function validateText(value: string, label: string): void {
  if (value.length > MAX_TEXT_LENGTH)
    throw new Error(`${label} exceeds ${MAX_TEXT_LENGTH} UTF-16 code units`);
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/u.test(value))
    throw new Error(`${label} contains XML-forbidden control characters`);
  if (value.includes("\r")) throw new Error(`${label} must use LF rather than CR line breaks`);
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff))
        throw new Error(`${label} contains an unpaired surrogate`);
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new Error(`${label} contains an unpaired surrogate`);
    }
  }
}

export function validateAndReturnText(value: string, label: string): string {
  validateText(value, label);
  return value;
}

function assertOnlyKeys(
  value: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  label: string,
): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) throw new Error(`Unknown ${label} property: ${key}`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) {
      throw new Error(`${label} must contain plain data properties`);
    }
  }
}

function boundedArray(value: unknown, maximum: number, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  ensureCapacity(value.length, maximum, label);
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !("value" in descriptor)) {
      throw new Error(`${label} must be a dense plain-data array`);
    }
  }
  return value;
}

export function isUnicodeBoundary(value: string, offset: number): boolean {
  if (offset <= 0 || offset >= value.length) return true;
  const previous = value.charCodeAt(offset - 1);
  const next = value.charCodeAt(offset);
  return !(previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff);
}

export function validateIsoDate(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== value)
    throw new Error(`Invalid ISO timestamp: ${value}`);
  return value;
}

export function normalizeHex(value: string): string {
  if (!/^#?[0-9A-Fa-f]{6}$/.test(value)) throw new Error(`Invalid or unsafe color: ${value}`);
  return `#${value.replace(/^#/, "").toUpperCase()}`;
}

function finiteInRange(value: number, min: number, max: number, label: string): void {
  if (!Number.isFinite(value) || value < min || value > max)
    throw new Error(`${label} must be between ${min} and ${max}`);
}

/**
 * Usable width is a floating-point difference (A4 is 595.3 - 72 - 72 =
 * 451.29999999999995), so a table exactly as wide as the text area must
 * compare within the same tolerance as the column-width sum.
 */
const TABLE_WIDTH_TOLERANCE_PT = 0.01;

function fitsUsableWidth(value: number, usableWidth: number, label: string): void {
  if (!Number.isFinite(value) || value < 1 || value > usableWidth + TABLE_WIDTH_TOLERANCE_PT)
    throw new Error(`${label} must be between 1 and ${usableWidth}`);
}

export function ensureCapacity(value: number, max: number, label: string): void {
  if (!Number.isSafeInteger(value) || value > max) throw new Error(`${label} exceeds limit ${max}`);
}
