import {
  DocumentBlockCollection,
  type DocumentPageBreak,
  type DocumentParagraph,
  type DocumentTable,
} from "./document/blocks";
import type {
  DocumentCreateOptions,
  DocumentPageGeometry,
  DocumentRenderOptions,
  SerializedDocument,
} from "./document/contract";
import { validateDocument } from "./document/document-validation";
import {
  DEFAULT_PAGE,
  DOCUMENT_INTERNAL_ACCESS,
  type DocumentInternalAccess,
  MAX_DOCUMENT_BLOCKS,
  MAX_STRUCTURAL_ID,
  MAX_TABLE_CELLS,
  MAX_TEXT_LENGTH,
  MAX_TEXT_RUNS,
  NAMESPACE_PATTERN,
  assertDocumentInternalAccess,
} from "./document/internal";
import { DocumentComments, TrackedChanges } from "./document/review";
import { DocumentSections } from "./document/sections";
import { validateSerializedDocumentEnvelope } from "./document/validation";
import { createNamespace, inspectCharacterLimit } from "./document/values";
import type { FileBlob } from "./file-blob";
import { boundInspectionRecords, defineHelpEntries, filterHelpEntries } from "./inspection";
import type { HelpOptions, InspectOptions, InspectResult } from "./spreadsheet-types";

export * from "./document/blocks";
export * from "./document/contract";
export * from "./document/review";
export * from "./document/sections";
export * from "./document/text-run";

const DOCUMENT_HELP_ENTRIES = defineHelpEntries([
  [
    "Document.create",
    "Create an editable document and initial section",
    "const document = Document.create()",
  ],
  [
    "document.blocks.addParagraph",
    "Add or edit styled paragraphs",
    'document.blocks.addParagraph("Body text")',
    'paragraph.edit({ start: 0, end: 4, text: "Updated" })',
    "paragraph.format({ start: 0, end: 7, style: { bold: true } })",
  ],
  [
    "document.blocks.addHeading",
    "Add heading levels 1-6",
    'document.blocks.addHeading("Overview", 1)',
  ],
  [
    "document.blocks.addTable",
    "Add an editable table with point geometry",
    'document.blocks.addTable([["Name", "Value"]], { widthPt: 360, columnWidthsPt: [240, 120], headerRows: 1 })',
  ],
  [
    "document.sections.add",
    "Add sections, headers, and footers",
    "const section = document.sections.add({ page: { widthPt: 792, heightPt: 612 } })",
    'section.headers.default.addParagraph("Header")',
  ],
  [
    "document.comments.addThread",
    "Add a threaded range comment",
    'const thread = document.comments.addThread({ block: paragraph, start: 0, end: 5 }, "Review")',
    'thread.addReply("Done")',
  ],
  [
    "document.changes.add",
    "Add a tracked insertion or deletion",
    'document.changes.add({ block: paragraph, start: 0, end: 5 }, "insert", "Author")',
  ],
  [
    "document.inspect",
    "Inspect bounded document records",
    'await document.inspect({ kind: "document,section,paragraph,table,comment,redline" })',
  ],
  [
    "document.render",
    "Render HTML, SVG, or PNG",
    'await document.render({ format: "png", scale: 1 })',
  ],
  [
    "DocumentFile.exportDocx",
    "Export an editable DOCX",
    "const blob = await DocumentFile.exportDocx(document)",
  ],
  [
    "DocumentFile.importDocx",
    "Import a bounded editable DOCX",
    "const document = await DocumentFile.importDocx(blob)",
  ],
]);

/**
 * Skill-compatible TypeScript reference document used by fixtures and codecs.
 * The package root projects this facade through the retained native document
 * session; production never selects this reference model as a fallback.
 */
export class Document {
  readonly blocks: DocumentBlockCollection;
  readonly comments: DocumentComments;
  readonly changes: TrackedChanges;
  readonly sections: DocumentSections;
  readonly idNamespace: string;
  private readonly objects = new Map<string, unknown>();
  private readonly nowProvider: () => Date;
  private nextIdValue = 1;
  private revisionValue = 0;
  private explicitEvenAndOddHeaders: boolean | undefined;
  private explicitTrackRevisions: boolean | undefined;
  private blockCountValue = 0;
  private cellCountValue = 0;
  private runCountValue = 0;
  private textLengthValue = 0;
  private replyCountValue = 0;

  private constructor(options: DocumentCreateOptions = {}, initializeDefaultSection = true) {
    this.idNamespace = options.idNamespace ?? createNamespace();
    if (!NAMESPACE_PATTERN.test(this.idNamespace)) {
      throw new Error("Document idNamespace must be 16 lowercase hexadecimal characters");
    }
    this.nowProvider = options.now ?? (() => new Date());
    if (options.evenAndOddHeaders !== undefined && typeof options.evenAndOddHeaders !== "boolean") {
      throw new Error("evenAndOddHeaders must be boolean");
    }
    if (options.titlePage !== undefined && typeof options.titlePage !== "boolean") {
      throw new Error("titlePage must be boolean");
    }
    this.explicitEvenAndOddHeaders = options.evenAndOddHeaders;
    if (options.trackRevisions !== undefined && typeof options.trackRevisions !== "boolean") {
      throw new Error("trackRevisions must be boolean");
    }
    this.explicitTrackRevisions = options.trackRevisions;
    this.blocks = new DocumentBlockCollection(this, DOCUMENT_INTERNAL_ACCESS);
    this.comments = new DocumentComments(this, DOCUMENT_INTERNAL_ACCESS);
    this.changes = new TrackedChanges(this, DOCUMENT_INTERNAL_ACCESS);
    this.sections = new DocumentSections(this, DOCUMENT_INTERNAL_ACCESS);
    if (initializeDefaultSection)
      this.sections.addRestored(
        0,
        { ...DEFAULT_PAGE, ...options.page },
        options.titlePage,
        DOCUMENT_INTERNAL_ACCESS,
      );
  }

  static create(options: DocumentCreateOptions = {}): Document {
    return new Document(options);
  }

  get page(): DocumentPageGeometry {
    const section = this.sections.items[0];
    if (!section) throw new Error("Document has no sections");
    return section.page;
  }

  get revision(): number {
    return this.revisionValue;
  }

  get evenAndOddHeaders(): boolean {
    return (
      this.explicitEvenAndOddHeaders ??
      this.sections.items.some(
        (section) => section.headers.even.items.length > 0 || section.footers.even.items.length > 0,
      )
    );
  }

  setEvenAndOddHeaders(enabled: boolean): void {
    if (typeof enabled !== "boolean") throw new Error("evenAndOddHeaders must be boolean");
    if (this.explicitEvenAndOddHeaders === enabled) return;
    this.assertCanChange();
    this.explicitEvenAndOddHeaders = enabled;
    this.changed(DOCUMENT_INTERNAL_ACCESS);
  }

  get trackRevisions(): boolean {
    return this.explicitTrackRevisions ?? this.changes.items.length > 0;
  }

  setTrackRevisions(enabled: boolean): void {
    if (typeof enabled !== "boolean") throw new Error("trackRevisions must be boolean");
    if (this.explicitTrackRevisions === enabled) return;
    this.assertCanChange();
    this.explicitTrackRevisions = enabled;
    this.changed(DOCUMENT_INTERNAL_ACCESS);
  }

  resolve(id: string): unknown {
    const object = this.objects.get(id);
    if (!object) throw new Error(`Unknown document object id: ${id}`);
    return object;
  }

  ownsObject(id: string, object: unknown): boolean {
    return this.objects.get(id) === object;
  }

  async inspect(options: InspectOptions): Promise<InspectResult> {
    validateDocument(this);
    const kinds = new Set(options.kind.split(",").map((kind) => kind.trim()));
    const search = options.search?.toLowerCase();
    const records: Record<string, unknown>[] = [];
    if (kinds.has("document")) {
      records.push({
        kind: "document",
        idNamespace: this.idNamespace,
        revision: this.revision,
        blockCount: this.blocks.items.length,
        sectionCount: this.sections.items.length,
        commentCount: this.comments.items.length,
        trackedChangeCount: this.changes.items.length,
        page: this.page,
      });
    }
    if (kinds.has("section")) {
      for (const section of this.sections.items) records.push(section.inspectRecord());
    }
    for (const block of this.allStoryBlocks()) {
      const record = block.inspectRecord();
      if (search && !JSON.stringify(record).toLowerCase().includes(search)) continue;
      if (kinds.has(block.kind) || kinds.has("block") || kinds.has("text")) records.push(record);
    }
    if (kinds.has("thread") || kinds.has("comment")) {
      for (const thread of this.comments.items) records.push(thread.inspectRecord());
    }
    if (kinds.has("change") || kinds.has("redline")) {
      for (const change of this.changes.items) records.push(change.inspectRecord());
    }
    return boundInspectionRecords(records, inspectCharacterLimit(options.maxChars, 20_000));
  }

  help(query: string, options: HelpOptions = {}): InspectResult {
    const entries = filterHelpEntries(DOCUMENT_HELP_ENTRIES, query, options.search);
    return boundInspectionRecords(entries, inspectCharacterLimit(options.maxChars, 6_000));
  }

  async render(options: DocumentRenderOptions = {}): Promise<FileBlob> {
    validateDocument(this);
    const renderer = await import("@opengeni/artifact-tool/document/render");
    return renderer.renderDocument(this, options);
  }

  toJSON(): SerializedDocument {
    validateDocument(this);
    return {
      version: 1,
      idNamespace: this.idNamespace,
      nextId: this.nextIdValue,
      revision: this.revision,
      ...(this.explicitEvenAndOddHeaders !== undefined
        ? { evenAndOddHeaders: this.explicitEvenAndOddHeaders }
        : {}),
      ...(this.explicitTrackRevisions !== undefined
        ? { trackRevisions: this.explicitTrackRevisions }
        : {}),
      page: { ...this.page },
      blocks: this.blocks.items.map((block) => block.serialize()),
      sections: this.sections.items.map((section) => section.serialize()),
      comments: this.comments.items.map((comment) => comment.serialize()),
      changes: this.changes.items.map((change) => change.serialize()),
    };
  }

  static fromJSON(value: unknown): Document {
    validateSerializedDocumentEnvelope(value);
    const snapshot = structuredClone(value) as SerializedDocument;
    const document = new Document(
      {
        idNamespace: snapshot.idNamespace,
        ...(snapshot.evenAndOddHeaders !== undefined
          ? { evenAndOddHeaders: snapshot.evenAndOddHeaders }
          : {}),
        ...(snapshot.trackRevisions !== undefined
          ? { trackRevisions: snapshot.trackRevisions }
          : {}),
      },
      false,
    );
    if (Array.isArray(snapshot.sections) && snapshot.sections.length > 0) {
      for (const section of snapshot.sections) {
        document.sections.restore(section, DOCUMENT_INTERNAL_ACCESS);
      }
    } else {
      document.sections.addRestored(
        0,
        snapshot.page ?? DEFAULT_PAGE,
        undefined,
        DOCUMENT_INTERNAL_ACCESS,
      );
    }
    for (const block of snapshot.blocks) {
      document.blocks.restore(block, DOCUMENT_INTERNAL_ACCESS);
    }
    for (const comment of snapshot.comments ?? []) {
      document.comments.restore(comment, DOCUMENT_INTERNAL_ACCESS);
    }
    for (const change of snapshot.changes ?? []) {
      document.changes.restore(change, DOCUMENT_INTERNAL_ACCESS);
    }
    if (snapshot.nextId < document.nextIdValue) {
      throw new Error("Serialized document nextId precedes an allocated structural id");
    }
    document.nextIdValue = snapshot.nextId;
    document.revisionValue = snapshot.revision;
    validateDocument(document);
    return document;
  }

  allocateId(
    prefix: string,
    object: unknown,
    existingId: string | undefined,
    access: DocumentInternalAccess,
  ): string {
    assertDocumentInternalAccess(access);
    if (!/^[a-z]{1,8}$/.test(prefix)) throw new Error(`Invalid document id prefix: ${prefix}`);
    if (this.nextIdValue > MAX_STRUCTURAL_ID)
      throw new Error("Document structural id space exhausted");
    const id =
      existingId ??
      `${prefix}/${this.idNamespace}${this.nextIdValue.toString(16).padStart(16, "0")}`;
    const expectedPattern = new RegExp(`^${prefix}/${this.idNamespace}[0-9a-f]{16}$`, "u");
    if (!expectedPattern.test(id)) {
      throw new Error(`Invalid document object id: ${id}`);
    }
    const counter = Number.parseInt(id.slice(-16), 16);
    if (!Number.isSafeInteger(counter) || counter < 1 || counter > MAX_STRUCTURAL_ID) {
      throw new Error(`Document object id counter is invalid: ${id}`);
    }
    if (this.objects.has(id)) throw new Error(`Duplicate document object id: ${id}`);
    this.objects.set(id, object);
    this.nextIdValue = Math.max(this.nextIdValue, counter + 1);
    return id;
  }

  assertTextLengthDelta(delta: number): void {
    const next = this.textLengthValue + delta;
    if (!Number.isSafeInteger(next) || next < 0 || next > MAX_TEXT_LENGTH) {
      throw new Error(`document text exceeds ${MAX_TEXT_LENGTH} UTF-16 code units`);
    }
  }

  commitTextLengthDelta(delta: number, access: DocumentInternalAccess): void {
    assertDocumentInternalAccess(access);
    this.textLengthValue += delta;
  }

  get trackedTextLength(): number {
    return this.textLengthValue;
  }

  assertBlockDelta(delta: number): void {
    const next = this.blockCountValue + delta;
    if (!Number.isSafeInteger(next) || next < 0 || next > MAX_DOCUMENT_BLOCKS) {
      throw new Error(`all document story blocks exceeds limit ${MAX_DOCUMENT_BLOCKS}`);
    }
  }

  commitBlockDelta(delta: number, access: DocumentInternalAccess): void {
    assertDocumentInternalAccess(access);
    this.blockCountValue += delta;
  }

  get trackedBlockCount(): number {
    return this.blockCountValue;
  }

  assertCellDelta(delta: number): void {
    const next = this.cellCountValue + delta;
    if (!Number.isSafeInteger(next) || next < 0 || next > MAX_TABLE_CELLS) {
      throw new Error(`document table cells exceeds limit ${MAX_TABLE_CELLS}`);
    }
  }

  commitCellDelta(delta: number, access: DocumentInternalAccess): void {
    assertDocumentInternalAccess(access);
    this.cellCountValue += delta;
  }

  get trackedCellCount(): number {
    return this.cellCountValue;
  }

  assertRunDelta(delta: number): void {
    const next = this.runCountValue + delta;
    if (!Number.isSafeInteger(next) || next < 0 || next > MAX_TEXT_RUNS) {
      throw new Error(`document text runs exceeds limit ${MAX_TEXT_RUNS}`);
    }
  }

  commitRunDelta(delta: number, access: DocumentInternalAccess): void {
    assertDocumentInternalAccess(access);
    this.runCountValue += delta;
  }

  get trackedRunCount(): number {
    return this.runCountValue;
  }

  assertReplyDelta(delta: number): void {
    const next = this.replyCountValue + delta;
    if (!Number.isSafeInteger(next) || next < 0 || next > 100_000) {
      throw new Error("document comment replies exceed 100000");
    }
  }

  commitReplyDelta(delta: number, access: DocumentInternalAccess): void {
    assertDocumentInternalAccess(access);
    this.replyCountValue += delta;
  }

  get trackedReplyCount(): number {
    return this.replyCountValue;
  }

  now(): string {
    const value = this.nowProvider();
    if (!Number.isFinite(value.getTime()))
      throw new Error("Document clock returned an invalid date");
    return value.toISOString();
  }

  changed(access: DocumentInternalAccess): void {
    assertDocumentInternalAccess(access);
    this.assertCanChange();
    this.revisionValue += 1;
  }

  assertCanChange(): void {
    if (this.revisionValue >= Number.MAX_SAFE_INTEGER) {
      throw new Error("Document revision space exhausted");
    }
  }

  rebaseParagraphAnchors(
    blockId: string,
    editStart: number,
    editEnd: number,
    insertedLength: number,
    access: DocumentInternalAccess,
  ): void {
    assertDocumentInternalAccess(access);
    const delta = insertedLength - (editEnd - editStart);
    const mapStart = (offset: number): number => {
      if (offset <= editStart) return offset;
      if (offset >= editEnd) return offset + delta;
      return editStart;
    };
    const mapEnd = (offset: number): number => {
      if (offset <= editStart) return offset;
      if (offset >= editEnd) return offset + delta;
      return editStart + insertedLength;
    };
    for (const comment of this.comments.forBlock(blockId, DOCUMENT_INTERNAL_ACCESS)) {
      const wasPoint = comment.start === comment.end;
      const start = mapStart(comment.start);
      comment.rebaseTo(
        start,
        wasPoint ? start : Math.max(start, mapEnd(comment.end)),
        DOCUMENT_INTERNAL_ACCESS,
      );
    }
    for (const change of [...this.changes.forBlock(blockId, DOCUMENT_INTERNAL_ACCESS)]) {
      const start = mapStart(change.start);
      const end = Math.max(start, mapEnd(change.end));
      change.rebaseTo(start, end, DOCUMENT_INTERNAL_ACCESS);
      if (start === end) this.changes.remove(change, DOCUMENT_INTERNAL_ACCESS);
    }
  }

  allStoryBlocks(): Array<DocumentParagraph | DocumentTable | DocumentPageBreak> {
    const result: Array<DocumentParagraph | DocumentTable | DocumentPageBreak> = [
      ...this.blocks.items,
    ];
    for (const section of this.sections.items) {
      for (const story of section.allStories()) result.push(...story.items);
    }
    return result;
  }
}

// oxlint-disable-next-line typescript/no-extraneous-class -- skill compatibility exposes this namespace-style class.
export class DocumentFile {
  static async exportDocx(document: Document): Promise<FileBlob> {
    const codec = await import("@opengeni/artifact-tool/document/docx");
    return codec.exportDocx(document);
  }

  static async importDocx(input: FileBlob | Blob | ArrayBuffer): Promise<Document> {
    const codec = await import("@opengeni/artifact-tool/document/docx");
    return codec.importDocx(input);
  }
}
