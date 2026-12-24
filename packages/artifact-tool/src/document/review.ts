import type { Document } from "../document";
import type { DocumentParagraph } from "./blocks";
import type { SerializedDocumentComment, SerializedTrackedChange } from "./contract";
import { appendRangeObject, assertNonCrossingCommentRanges } from "./document-validation";
import {
  DOCUMENT_INTERNAL_ACCESS,
  type DocumentInternalAccess,
  assertDocumentInternalAccess,
} from "./internal";
import {
  ensureCapacity,
  validateAnchor,
  validateAndReturnText,
  validateAuthor,
  validateIsoDate,
  validateText,
} from "./validation";
import { readonlyArrayView } from "./values";

export class DocumentComments {
  private readonly itemStorage: DocumentCommentThread[] = [];
  private readonly byBlock = new Map<string, DocumentCommentThread[]>();
  readonly items: readonly DocumentCommentThread[];
  private author = "User";
  constructor(
    private readonly document: Document,
    access: DocumentInternalAccess,
  ) {
    assertDocumentInternalAccess(access);
    this.items = readonlyArrayView(this.itemStorage, "document comments");
  }
  setSelf(value: { displayName: string }): void {
    const author = value.displayName.trim();
    validateAuthor(author);
    this.author = author;
  }
  addThread(
    anchor: { block: DocumentParagraph; start: number; end: number },
    text: string,
    options: { author?: string; createdAt?: string; resolved?: boolean } = {},
  ): DocumentCommentThread {
    ensureCapacity(this.items.length + 1, 100_000, "document comments");
    if (!this.document.ownsObject(anchor.block.id, anchor.block)) {
      throw new Error("Comment anchor paragraph belongs to another document");
    }
    validateAnchor(anchor.block, anchor.start, anchor.end, true);
    validateText(text, "document comment");
    assertNonCrossingCommentRanges([
      ...(this.byBlock.get(anchor.block.id) ?? []),
      { start: anchor.start, end: anchor.end },
    ]);
    this.document.assertCanChange();
    const author = options.author ?? this.author;
    validateAuthor(author);
    if (options.resolved !== undefined && typeof options.resolved !== "boolean") {
      throw new Error("Comment resolved state must be boolean");
    }
    const thread = new DocumentCommentThread(
      this.document,
      anchor.block.id,
      anchor.start,
      anchor.end,
      author,
      text,
      undefined,
      options.createdAt,
      DOCUMENT_INTERNAL_ACCESS,
    );
    if (options.resolved) {
      thread.setImportedResolved(true, DOCUMENT_INTERNAL_ACCESS);
    }
    this.itemStorage.push(thread);
    appendRangeObject(this.byBlock, thread.blockId, thread);
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
    return thread;
  }
  forBlock(blockId: string, access: DocumentInternalAccess): readonly DocumentCommentThread[] {
    assertDocumentInternalAccess(access);
    return this.byBlock.get(blockId) ?? [];
  }
  restore(value: SerializedDocumentComment, access: DocumentInternalAccess): void {
    assertDocumentInternalAccess(access);
    ensureCapacity(this.items.length + 1, 100_000, "document comments");
    const thread = DocumentCommentThread.restore(this.document, value, DOCUMENT_INTERNAL_ACCESS);
    this.itemStorage.push(thread);
    appendRangeObject(this.byBlock, thread.blockId, thread);
  }
}

export class DocumentCommentThread {
  readonly id: string;
  private resolvedValue = false;
  private startValue: number;
  private endValue: number;
  private readonly replyStorage: Array<{ author: string; text: string; createdAt: string }> = [];
  readonly replies: ReadonlyArray<{
    readonly author: string;
    readonly text: string;
    readonly createdAt: string;
  }>;
  constructor(
    private readonly document: Document,
    readonly blockId: string,
    start: number,
    end: number,
    author: string,
    text: string,
    existingId?: string,
    createdAt?: string,
    access?: DocumentInternalAccess,
  ) {
    assertDocumentInternalAccess(access as DocumentInternalAccess);
    this.startValue = start;
    this.endValue = end;
    this.replies = readonlyArrayView(this.replyStorage, "document comment replies");
    validateAuthor(author);
    validateText(text, "document comment");
    document.assertTextLengthDelta(text.length);
    document.assertReplyDelta(1);
    const validatedCreatedAt = validateIsoDate(createdAt ?? document.now());
    this.id = document.allocateId("dc", this, existingId, DOCUMENT_INTERNAL_ACCESS);
    this.replyStorage.push(Object.freeze({ author, text, createdAt: validatedCreatedAt }));
    document.commitTextLengthDelta(text.length, DOCUMENT_INTERNAL_ACCESS);
    document.commitReplyDelta(1, DOCUMENT_INTERNAL_ACCESS);
  }
  get start(): number {
    return this.startValue;
  }
  get end(): number {
    return this.endValue;
  }
  get resolved(): boolean {
    return this.resolvedValue;
  }
  rebaseTo(start: number, end: number, access: DocumentInternalAccess): void {
    assertDocumentInternalAccess(access);
    this.startValue = start;
    this.endValue = end;
  }
  setImportedResolved(resolved: boolean, access: DocumentInternalAccess): void {
    assertDocumentInternalAccess(access);
    this.resolvedValue = resolved;
  }
  addReply(text: string, author = "User", createdAt?: string): void {
    validateText(text, "document comment reply");
    validateAuthor(author);
    this.document.assertTextLengthDelta(text.length);
    this.document.assertReplyDelta(1);
    this.document.assertCanChange();
    this.replyStorage.push(
      Object.freeze({
        author,
        text,
        createdAt: validateIsoDate(createdAt ?? this.document.now()),
      }),
    );
    this.document.commitTextLengthDelta(text.length, DOCUMENT_INTERNAL_ACCESS);
    this.document.commitReplyDelta(1, DOCUMENT_INTERNAL_ACCESS);
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
  }
  appendImportedReply(
    reply: { author: string; text: string; createdAt: string },
    access: DocumentInternalAccess,
  ): void {
    assertDocumentInternalAccess(access);
    validateAuthor(reply.author);
    validateText(reply.text, "document comment reply");
    validateIsoDate(reply.createdAt);
    this.document.assertTextLengthDelta(reply.text.length);
    this.document.assertReplyDelta(1);
    this.replyStorage.push(Object.freeze({ ...reply }));
    this.document.commitTextLengthDelta(reply.text.length, DOCUMENT_INTERNAL_ACCESS);
    this.document.commitReplyDelta(1, DOCUMENT_INTERNAL_ACCESS);
  }
  resolve(): void {
    if (this.resolvedValue) return;
    this.document.assertCanChange();
    this.resolvedValue = true;
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
  }
  reopen(): void {
    if (!this.resolvedValue) return;
    this.document.assertCanChange();
    this.resolvedValue = false;
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
  }
  inspectRecord(): Record<string, unknown> {
    return {
      kind: "comment",
      id: this.id,
      blockId: this.blockId,
      start: this.start,
      end: this.end,
      resolved: this.resolved,
      replies: this.replies,
    };
  }
  serialize(): SerializedDocumentComment {
    return {
      id: this.id,
      blockId: this.blockId,
      start: this.start,
      end: this.end,
      resolved: this.resolved,
      replies: this.replies.map((reply) => ({ ...reply })),
    };
  }
  static restore(
    document: Document,
    value: SerializedDocumentComment,
    access: DocumentInternalAccess,
  ): DocumentCommentThread {
    assertDocumentInternalAccess(access);
    const first = value.replies[0] ?? {
      author: "User",
      text: "",
      createdAt: new Date(0).toISOString(),
    };
    const thread = new DocumentCommentThread(
      document,
      value.blockId,
      value.start,
      value.end,
      first.author,
      first.text,
      value.id,
      first.createdAt,
      DOCUMENT_INTERNAL_ACCESS,
    );
    thread.replyStorage.length = 0;
    thread.replyStorage.push(
      Object.freeze({
        author: validateAuthor(first.author),
        text: validateAndReturnText(first.text, "document comment reply"),
        createdAt: validateIsoDate(first.createdAt),
      }),
    );
    for (const reply of value.replies.slice(1)) {
      thread.appendImportedReply(
        {
          author: validateAuthor(reply.author),
          text: validateAndReturnText(reply.text, "document comment reply"),
          createdAt: validateIsoDate(reply.createdAt),
        },
        DOCUMENT_INTERNAL_ACCESS,
      );
    }
    thread.resolvedValue = value.resolved;
    return thread;
  }
}

export class TrackedChanges {
  private readonly itemStorage: TrackedChange[] = [];
  private readonly byBlock = new Map<string, TrackedChange[]>();
  readonly items: readonly TrackedChange[];
  constructor(
    private readonly document: Document,
    access: DocumentInternalAccess,
  ) {
    assertDocumentInternalAccess(access);
    this.items = readonlyArrayView(this.itemStorage, "document tracked changes");
  }
  add(
    anchor: { block: DocumentParagraph; start: number; end: number },
    kind: "insert" | "delete",
    author = "User",
    createdAt?: string,
  ): TrackedChange {
    ensureCapacity(this.items.length + 1, 100_000, "document tracked changes");
    if (!this.document.ownsObject(anchor.block.id, anchor.block)) {
      throw new Error("Tracked-change anchor paragraph belongs to another document");
    }
    validateAnchor(anchor.block, anchor.start, anchor.end, false);
    validateAuthor(author);
    for (const change of this.byBlock.get(anchor.block.id) ?? []) {
      if (change.start < anchor.end && anchor.start < change.end) {
        throw new Error("Tracked changes must not overlap");
      }
    }
    this.document.assertCanChange();
    const change = new TrackedChange(
      this.document,
      anchor.block.id,
      kind,
      anchor.start,
      anchor.end,
      author,
      undefined,
      createdAt,
      DOCUMENT_INTERNAL_ACCESS,
    );
    this.itemStorage.push(change);
    appendRangeObject(this.byBlock, change.blockId, change);
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
    return change;
  }
  forBlock(blockId: string, access: DocumentInternalAccess): readonly TrackedChange[] {
    assertDocumentInternalAccess(access);
    return this.byBlock.get(blockId) ?? [];
  }
  restore(value: SerializedTrackedChange, access: DocumentInternalAccess): void {
    assertDocumentInternalAccess(access);
    ensureCapacity(this.items.length + 1, 100_000, "document tracked changes");
    const change = TrackedChange.restore(this.document, value, DOCUMENT_INTERNAL_ACCESS);
    this.itemStorage.push(change);
    appendRangeObject(this.byBlock, change.blockId, change);
  }

  remove(change: TrackedChange, access: DocumentInternalAccess): void {
    assertDocumentInternalAccess(access);
    const index = this.itemStorage.indexOf(change);
    if (index < 0) throw new Error(`Unknown tracked change: ${change.id}`);
    this.itemStorage.splice(index, 1);
    const blockChanges = this.byBlock.get(change.blockId);
    const blockIndex = blockChanges?.indexOf(change) ?? -1;
    if (!blockChanges || blockIndex < 0) throw new Error("Tracked-change index is inconsistent");
    blockChanges.splice(blockIndex, 1);
    if (blockChanges.length === 0) this.byBlock.delete(change.blockId);
  }
}

export class TrackedChange {
  readonly id: string;
  readonly createdAt: string;
  private startValue: number;
  private endValue: number;
  constructor(
    private readonly document: Document,
    readonly blockId: string,
    readonly kind: "insert" | "delete",
    start: number,
    end: number,
    readonly author: string,
    existingId?: string,
    createdAt?: string,
    access?: DocumentInternalAccess,
  ) {
    assertDocumentInternalAccess(access as DocumentInternalAccess);
    this.startValue = start;
    this.endValue = end;
    validateAuthor(author);
    const validatedCreatedAt = validateIsoDate(createdAt ?? document.now());
    this.id = document.allocateId("chg", this, existingId, DOCUMENT_INTERNAL_ACCESS);
    this.createdAt = validatedCreatedAt;
  }
  get start(): number {
    return this.startValue;
  }
  get end(): number {
    return this.endValue;
  }
  rebaseTo(start: number, end: number, access: DocumentInternalAccess): void {
    assertDocumentInternalAccess(access);
    this.startValue = start;
    this.endValue = end;
  }
  inspectRecord(): Record<string, unknown> {
    return {
      kind: "change",
      id: this.id,
      blockId: this.blockId,
      changeKind: this.kind,
      start: this.start,
      end: this.end,
      author: this.author,
      createdAt: this.createdAt,
    };
  }
  serialize(): SerializedTrackedChange {
    return {
      id: this.id,
      blockId: this.blockId,
      kind: this.kind,
      start: this.start,
      end: this.end,
      author: this.author,
      createdAt: this.createdAt,
    };
  }
  static restore(
    document: Document,
    value: SerializedTrackedChange,
    access: DocumentInternalAccess,
  ): TrackedChange {
    assertDocumentInternalAccess(access);
    return new TrackedChange(
      document,
      value.blockId,
      value.kind,
      value.start,
      value.end,
      value.author,
      value.id,
      value.createdAt,
      DOCUMENT_INTERNAL_ACCESS,
    );
  }
}
