import type { Document } from "../document";
import type {
  DocumentPageGeometry,
  DocumentParagraphEdit,
  DocumentParagraphFormat,
  DocumentParagraphStyle,
  DocumentTableStyle,
  DocumentTextStyle,
  SerializedDocumentBlock,
  SerializedPageBreak,
  SerializedParagraph,
  SerializedStory,
  SerializedTable,
} from "./contract";
import {
  DEFAULT_PAGE,
  DOCUMENT_INTERNAL_ACCESS,
  type DocumentInternalAccess,
  MAX_DOCUMENT_BLOCKS,
  MAX_TABLE_CELLS,
  assertDocumentInternalAccess,
} from "./internal";
import {
  applyTextStylePatch,
  cloneParagraphStyle,
  cloneTableStyle,
  freezeParagraphStyle,
  freezeTableRows,
  freezeTableStyle,
} from "./styles";
import {
  buildReplacementRuns,
  collectReplacementEdits,
  mergeAdjacentTextRuns,
  minimalTextEdit,
  sliceTextRuns,
  textStyleAt,
} from "./text-edits";
import { DocumentTextRun } from "./text-run";
import {
  ensureCapacity,
  isUnicodeBoundary,
  validateParagraphStyle,
  validateTableStyle,
  validateText,
  validateTextStyle,
  validateTextStylePatch,
} from "./validation";
import { readonlyArrayView } from "./values";

export class DocumentBlockCollection {
  private readonly itemStorage: DocumentBlock[] = [];
  readonly items: readonly DocumentBlock[];
  constructor(
    private readonly document: Document,
    access: DocumentInternalAccess,
  ) {
    assertDocumentInternalAccess(access);
    this.items = readonlyArrayView(this.itemStorage, "document blocks");
  }

  addParagraph(
    text: string | readonly DocumentTextRun[] = "",
    style: DocumentParagraphStyle = {},
  ): DocumentParagraph {
    ensureCapacity(this.items.length + 1, MAX_DOCUMENT_BLOCKS, "document blocks");
    this.document.assertCanChange();
    const paragraph = new DocumentParagraph(
      this.document,
      text,
      style,
      undefined,
      DOCUMENT_INTERNAL_ACCESS,
    );
    this.itemStorage.push(paragraph);
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
    return paragraph;
  }

  addHeading(text: string, level: 1 | 2 | 3 | 4 | 5 | 6 = 1): DocumentParagraph {
    return this.addParagraph(text, { headingLevel: level, keepNext: true });
  }

  addTable(
    rows: ReadonlyArray<ReadonlyArray<string | readonly DocumentTextRun[]>>,
    style: DocumentTableStyle = {},
  ): DocumentTable {
    ensureCapacity(this.items.length + 1, MAX_DOCUMENT_BLOCKS, "document blocks");
    this.document.assertCanChange();
    const table = new DocumentTable(
      this.document,
      rows,
      style,
      undefined,
      undefined,
      DOCUMENT_INTERNAL_ACCESS,
    );
    this.itemStorage.push(table);
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
    return table;
  }

  addPageBreak(): DocumentPageBreak {
    ensureCapacity(this.items.length + 1, MAX_DOCUMENT_BLOCKS, "document blocks");
    this.document.assertCanChange();
    const pageBreak = new DocumentPageBreak(this.document, undefined, DOCUMENT_INTERNAL_ACCESS);
    this.itemStorage.push(pageBreak);
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
    return pageBreak;
  }

  restore(block: SerializedDocumentBlock, access: DocumentInternalAccess): void {
    assertDocumentInternalAccess(access);
    ensureCapacity(this.items.length + 1, MAX_DOCUMENT_BLOCKS, "document blocks");
    let restored: DocumentBlock;
    if (block.kind === "paragraph") {
      restored = DocumentParagraph.restore(this.document, block, DOCUMENT_INTERNAL_ACCESS);
    } else if (block.kind === "table") {
      restored = DocumentTable.restore(this.document, block, undefined, DOCUMENT_INTERNAL_ACCESS);
    } else {
      restored = new DocumentPageBreak(this.document, block.id, DOCUMENT_INTERNAL_ACCESS);
    }
    this.itemStorage.push(restored);
  }
}

export type DocumentBlock = DocumentParagraph | DocumentTable | DocumentPageBreak;

export type DocumentStoryBlock = DocumentParagraph | DocumentTable;

export class DocumentStory {
  readonly id: string;
  private readonly itemStorage: DocumentStoryBlock[] = [];
  readonly items: readonly DocumentStoryBlock[];

  constructor(
    private readonly document: Document,
    readonly kind: "header" | "footer",
    existingId?: string,
    private readonly pageForTables?: DocumentPageGeometry,
    access?: DocumentInternalAccess,
  ) {
    assertDocumentInternalAccess(access as DocumentInternalAccess);
    this.id = document.allocateId(
      kind === "header" ? "hdr" : "ftr",
      this,
      existingId,
      DOCUMENT_INTERNAL_ACCESS,
    );
    this.items = readonlyArrayView(this.itemStorage, `${kind} story blocks`);
  }

  addParagraph(
    text: string | readonly DocumentTextRun[] = "",
    style: DocumentParagraphStyle = {},
  ): DocumentParagraph {
    this.document.assertCanChange();
    const paragraph = new DocumentParagraph(
      this.document,
      text,
      style,
      undefined,
      DOCUMENT_INTERNAL_ACCESS,
    );
    this.itemStorage.push(paragraph);
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
    return paragraph;
  }

  addTable(
    rows: ReadonlyArray<ReadonlyArray<string | readonly DocumentTextRun[]>>,
    style: DocumentTableStyle = {},
  ): DocumentTable {
    this.document.assertCanChange();
    const table = new DocumentTable(
      this.document,
      rows,
      style,
      undefined,
      this.pageForTables,
      DOCUMENT_INTERNAL_ACCESS,
    );
    this.itemStorage.push(table);
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
    return table;
  }

  serialize(): SerializedStory {
    return { id: this.id, blocks: this.items.map((block) => block.serialize()) };
  }

  restore(block: SerializedParagraph | SerializedTable, access: DocumentInternalAccess): void {
    assertDocumentInternalAccess(access);
    this.itemStorage.push(
      block.kind === "paragraph"
        ? DocumentParagraph.restore(this.document, block, DOCUMENT_INTERNAL_ACCESS)
        : DocumentTable.restore(this.document, block, this.pageForTables, DOCUMENT_INTERNAL_ACCESS),
    );
  }
}

export class DocumentSectionStories {
  readonly default: DocumentStory;
  readonly first: DocumentStory;
  readonly even: DocumentStory;

  constructor(
    document: Document,
    kind: "header" | "footer",
    restored?: { default: SerializedStory; first: SerializedStory; even: SerializedStory },
    pageForTables?: DocumentPageGeometry,
    access?: DocumentInternalAccess,
  ) {
    assertDocumentInternalAccess(access as DocumentInternalAccess);
    this.default = restoreStory(
      document,
      kind,
      restored?.default,
      pageForTables,
      DOCUMENT_INTERNAL_ACCESS,
    );
    this.first = restoreStory(
      document,
      kind,
      restored?.first,
      pageForTables,
      DOCUMENT_INTERNAL_ACCESS,
    );
    this.even = restoreStory(
      document,
      kind,
      restored?.even,
      pageForTables,
      DOCUMENT_INTERNAL_ACCESS,
    );
  }

  all(): readonly DocumentStory[] {
    return [this.default, this.first, this.even];
  }

  serialize(): { default: SerializedStory; first: SerializedStory; even: SerializedStory } {
    return {
      default: this.default.serialize(),
      first: this.first.serialize(),
      even: this.even.serialize(),
    };
  }
}

export class DocumentParagraph {
  readonly kind = "paragraph" as const;
  readonly id: string;
  private readonly runStorage: DocumentTextRun[];
  /** The text of all runs, kept until they change. */
  private textValue: string | undefined;
  readonly runs: readonly DocumentTextRun[];
  private styleValue: DocumentParagraphStyle;

  constructor(
    private readonly document: Document,
    text: string | readonly DocumentTextRun[],
    style: DocumentParagraphStyle = {},
    existingId?: string,
    access?: DocumentInternalAccess,
  ) {
    assertDocumentInternalAccess(access as DocumentInternalAccess);
    this.runStorage =
      typeof text === "string"
        ? [new DocumentTextRun(text)]
        : text.length > 0
          ? text.map((run) => new DocumentTextRun(run.text, { ...run.style }))
          : [new DocumentTextRun("")];
    const runCount = this.runStorage.length;
    document.assertRunDelta(runCount);
    this.runs = readonlyArrayView(this.runStorage, "document paragraph runs");
    this.styleValue = freezeParagraphStyle(style);
    validateParagraphStyle(this.styleValue);
    const textLength = this.text.length;
    document.assertBlockDelta(1);
    document.assertTextLengthDelta(textLength);
    this.id = document.allocateId("p", this, existingId, DOCUMENT_INTERNAL_ACCESS);
    document.commitBlockDelta(1, DOCUMENT_INTERNAL_ACCESS);
    document.commitRunDelta(runCount, DOCUMENT_INTERNAL_ACCESS);
    document.commitTextLengthDelta(textLength, DOCUMENT_INTERNAL_ACCESS);
  }

  get text(): string {
    this.textValue ??= this.runStorage.map((run) => run.text).join("");
    return this.textValue;
  }
  private replaceRuns(runs: readonly DocumentTextRun[]): void {
    this.runStorage.length = 0;
    this.runStorage.push(...runs);
    this.textValue = undefined;
  }
  get style(): DocumentParagraphStyle {
    return this.styleValue;
  }
  setStyle(style: DocumentParagraphStyle): void {
    const next = freezeParagraphStyle(style);
    validateParagraphStyle(next);
    this.document.assertCanChange();
    this.styleValue = next;
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
  }
  set text(value: string) {
    validateText(value, "document paragraph");
    const edit = minimalTextEdit(this.text, value);
    this.edit({ start: edit.start, end: edit.end, text: edit.replacement });
  }
  append(text: string, style: DocumentTextStyle = {}): DocumentTextRun {
    const run = this.edit({ start: this.text.length, end: this.text.length, text, style });
    if (!run) throw new Error("Appending empty text does not create a text run");
    return run;
  }
  replace(search: string | RegExp, replacement: string): void {
    validateText(replacement, "document replacement");
    const current = this.text;
    const edits = collectReplacementEdits(current, search, replacement).filter(
      (edit) => current.slice(edit.start, edit.end) !== edit.text,
    );
    if (edits.length === 0) return;
    let textDelta = 0;
    for (const edit of edits) {
      if (!isUnicodeBoundary(current, edit.start) || !isUnicodeBoundary(current, edit.end)) {
        throw new Error("Paragraph replacements must not split a Unicode surrogate pair");
      }
      textDelta += edit.text.length - (edit.end - edit.start);
    }
    const nextRuns = buildReplacementRuns(this.runs, current.length, edits);
    const runDelta = nextRuns.length - this.runs.length;
    this.document.assertTextLengthDelta(textDelta);
    this.document.assertRunDelta(runDelta);
    this.document.assertCanChange();
    this.replaceRuns(nextRuns);
    this.document.commitTextLengthDelta(textDelta, DOCUMENT_INTERNAL_ACCESS);
    this.document.commitRunDelta(runDelta, DOCUMENT_INTERNAL_ACCESS);
    for (let index = edits.length - 1; index >= 0; index -= 1) {
      const edit = edits[index]!;
      this.document.rebaseParagraphAnchors(
        this.id,
        edit.start,
        edit.end,
        edit.text.length,
        DOCUMENT_INTERNAL_ACCESS,
      );
    }
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
  }
  edit(edit: DocumentParagraphEdit): DocumentTextRun | undefined;
  edit(
    start: number,
    end: number,
    replacement: string,
    style?: DocumentTextStyle,
  ): DocumentTextRun | undefined;
  edit(
    editOrStart: DocumentParagraphEdit | number,
    legacyEnd?: number,
    legacyReplacement?: string,
    legacyStyle?: DocumentTextStyle,
  ): DocumentTextRun | undefined {
    const {
      start,
      end,
      text: replacement,
      style,
    } = typeof editOrStart === "number"
      ? { start: editOrStart, end: legacyEnd, text: legacyReplacement, style: legacyStyle }
      : editOrStart;
    if (end === undefined || replacement === undefined)
      throw new Error("Paragraph edit requires start, end, and text");
    return this.applyEdit(
      { start, end, text: replacement, ...(style !== undefined ? { style } : {}) },
      true,
    );
  }
  private applyEdit(
    edit: DocumentParagraphEdit,
    markChanged: boolean,
  ): DocumentTextRun | undefined {
    const { start, end, text: replacement, style } = edit;
    validateText(replacement, "document replacement");
    const current = this.text;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end > current.length
    )
      throw new Error("Invalid paragraph edit range");
    if (!isUnicodeBoundary(current, start) || !isUnicodeBoundary(current, end))
      throw new Error("Paragraph edits must not split a Unicode surrogate pair");
    if (style !== undefined) validateTextStyle(style);
    if (start === end && replacement.length === 0) return undefined;
    const before = sliceTextRuns(this.runs, 0, start);
    const after = sliceTextRuns(this.runs, end, current.length);
    const inheritedStyle = style ?? textStyleAt(this.runs, start, current.length);
    const inserted =
      replacement.length > 0 ? new DocumentTextRun(replacement, { ...inheritedStyle }) : undefined;
    const nextRuns = mergeAdjacentTextRuns([...before, ...(inserted ? [inserted] : []), ...after]);
    if (nextRuns.length === 0) nextRuns.push(new DocumentTextRun(""));
    const textDelta = replacement.length - (end - start);
    const runDelta = nextRuns.length - this.runs.length;
    this.document.assertTextLengthDelta(textDelta);
    this.document.assertRunDelta(runDelta);
    if (markChanged) this.document.assertCanChange();
    this.replaceRuns(nextRuns);
    this.document.commitTextLengthDelta(textDelta, DOCUMENT_INTERNAL_ACCESS);
    this.document.commitRunDelta(runDelta, DOCUMENT_INTERNAL_ACCESS);
    this.document.rebaseParagraphAnchors(
      this.id,
      start,
      end,
      replacement.length,
      DOCUMENT_INTERNAL_ACCESS,
    );
    if (markChanged) this.document.changed(DOCUMENT_INTERNAL_ACCESS);
    return inserted;
  }
  format(format: DocumentParagraphFormat): void {
    const { start, end, style } = format;
    const current = this.text;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end > current.length
    )
      throw new Error("Invalid paragraph format range");
    if (!isUnicodeBoundary(current, start) || !isUnicodeBoundary(current, end))
      throw new Error("Paragraph formatting must not split a Unicode surrogate pair");
    validateTextStylePatch(style);
    if (start === end || Object.keys(style).length === 0) return;
    const before = sliceTextRuns(this.runs, 0, start);
    const selected = sliceTextRuns(this.runs, start, end).map(
      (run) => new DocumentTextRun(run.text, applyTextStylePatch(run.style, style)),
    );
    const after = sliceTextRuns(this.runs, end, current.length);
    const nextRuns = mergeAdjacentTextRuns([...before, ...selected, ...after]);
    if (nextRuns.length === 0) nextRuns.push(new DocumentTextRun(""));
    const runDelta = nextRuns.length - this.runs.length;
    this.document.assertRunDelta(runDelta);
    this.document.assertCanChange();
    this.replaceRuns(nextRuns);
    this.document.commitRunDelta(runDelta, DOCUMENT_INTERNAL_ACCESS);
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
  }
  inspectRecord(): Record<string, unknown> {
    return {
      kind: this.kind,
      id: this.id,
      text: this.text,
      runs: this.runs.map((run) => run.serialize()),
      style: this.style,
    };
  }
  serialize(): SerializedParagraph {
    return {
      kind: this.kind,
      id: this.id,
      runs: this.runs.map((run) => run.serialize()),
      style: cloneParagraphStyle(this.style),
    };
  }
  static restore(
    document: Document,
    value: SerializedParagraph,
    access: DocumentInternalAccess,
  ): DocumentParagraph {
    assertDocumentInternalAccess(access);
    return new DocumentParagraph(
      document,
      value.runs.map(DocumentTextRun.restore),
      value.style,
      value.id,
      DOCUMENT_INTERNAL_ACCESS,
    );
  }
}

export class DocumentTable {
  readonly kind = "table" as const;
  readonly id: string;
  readonly rows: readonly (readonly (readonly DocumentTextRun[])[])[];
  private styleValue: DocumentTableStyle;
  private readonly validationPage: DocumentPageGeometry;

  constructor(
    private readonly document: Document,
    rows: ReadonlyArray<ReadonlyArray<string | readonly DocumentTextRun[]>>,
    style: DocumentTableStyle = {},
    existingId?: string,
    pageForValidation?: DocumentPageGeometry,
    access?: DocumentInternalAccess,
  ) {
    assertDocumentInternalAccess(access as DocumentInternalAccess);
    const width = rows[0]?.length ?? 0;
    if (width === 0 || rows.some((row) => row.length !== width)) {
      throw new Error("Document table must be a non-empty rectangle");
    }
    const cellCount = rows.length * width;
    ensureCapacity(cellCount, MAX_TABLE_CELLS, "document table cells");
    const runCount = rows.reduce(
      (tableTotal, row) =>
        tableTotal +
        row.reduce((rowTotal, cell) => rowTotal + (typeof cell === "string" ? 1 : cell.length), 0),
      0,
    );
    document.assertRunDelta(runCount);
    const materializedRows = rows.map((row) =>
      row.map((cell) =>
        typeof cell === "string"
          ? [new DocumentTextRun(cell)]
          : cell.map((run) => new DocumentTextRun(run.text, { ...run.style })),
      ),
    );
    this.rows = freezeTableRows(materializedRows);
    this.validationPage = Object.freeze({
      ...(pageForValidation ?? document.sections.items.at(-1)?.page ?? DEFAULT_PAGE),
    });
    this.styleValue = freezeTableStyle(style);
    validateTableStyle(this.styleValue, width, rows.length, this.validationPage);
    const textLength = this.rows.reduce(
      (tableTotal, row) =>
        tableTotal +
        row.reduce(
          (rowTotal, cell) =>
            rowTotal + cell.reduce((cellTotal, run) => cellTotal + run.text.length, 0),
          0,
        ),
      0,
    );
    document.assertBlockDelta(1);
    document.assertCellDelta(cellCount);
    document.assertTextLengthDelta(textLength);
    this.id = document.allocateId("dt", this, existingId, DOCUMENT_INTERNAL_ACCESS);
    document.commitBlockDelta(1, DOCUMENT_INTERNAL_ACCESS);
    document.commitCellDelta(cellCount, DOCUMENT_INTERNAL_ACCESS);
    document.commitRunDelta(runCount, DOCUMENT_INTERNAL_ACCESS);
    document.commitTextLengthDelta(textLength, DOCUMENT_INTERNAL_ACCESS);
  }

  get style(): DocumentTableStyle {
    return this.styleValue;
  }
  setStyle(style: DocumentTableStyle): void {
    const next = freezeTableStyle(style);
    validateTableStyle(next, this.rows[0]?.length ?? 0, this.rows.length, this.validationPage);
    this.document.assertCanChange();
    this.styleValue = next;
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
  }

  inspectRecord(): Record<string, unknown> {
    return {
      kind: this.kind,
      id: this.id,
      rowCount: this.rows.length,
      colCount: this.rows[0]?.length ?? 0,
      values: this.rows.map((row) => row.map((cell) => cell.map((run) => run.text).join(""))),
      style: this.style,
    };
  }
  serialize(): SerializedTable {
    return {
      kind: this.kind,
      id: this.id,
      rows: this.rows.map((row) => row.map((cell) => cell.map((run) => run.serialize()))),
      style: cloneTableStyle(this.style),
    };
  }
  static restore(
    document: Document,
    value: SerializedTable,
    pageForValidation?: DocumentPageGeometry,
    access?: DocumentInternalAccess,
  ): DocumentTable {
    assertDocumentInternalAccess(access as DocumentInternalAccess);
    return new DocumentTable(
      document,
      value.rows.map((row) => row.map((cell) => cell.map(DocumentTextRun.restore))),
      value.style,
      value.id,
      pageForValidation,
      DOCUMENT_INTERNAL_ACCESS,
    );
  }
}

export class DocumentPageBreak {
  readonly kind = "pageBreak" as const;
  readonly id: string;
  constructor(document: Document, existingId?: string, access?: DocumentInternalAccess) {
    assertDocumentInternalAccess(access as DocumentInternalAccess);
    document.assertBlockDelta(1);
    this.id = document.allocateId("pb", this, existingId, DOCUMENT_INTERNAL_ACCESS);
    document.commitBlockDelta(1, DOCUMENT_INTERNAL_ACCESS);
  }
  inspectRecord(): Record<string, unknown> {
    return { kind: this.kind, id: this.id };
  }
  serialize(): SerializedPageBreak {
    return { kind: this.kind, id: this.id };
  }
}

function restoreStory(
  document: Document,
  kind: "header" | "footer",
  value?: SerializedStory,
  pageForTables?: DocumentPageGeometry,
  access?: DocumentInternalAccess,
): DocumentStory {
  assertDocumentInternalAccess(access as DocumentInternalAccess);
  const story = new DocumentStory(
    document,
    kind,
    value?.id,
    pageForTables,
    DOCUMENT_INTERNAL_ACCESS,
  );
  for (const block of value?.blocks ?? []) {
    story.restore(block, DOCUMENT_INTERNAL_ACCESS);
  }
  return story;
}
