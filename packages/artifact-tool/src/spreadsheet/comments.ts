import type { Workbook } from "../spreadsheet";
import { type CellAddress, formatCellAddress } from "../spreadsheet-address";
import { normalizeLiveString } from "./cell-values";
import { RELEASE_WORKBOOK_RESOURCE, RESERVE_WORKBOOK_RESOURCE } from "./internal";
import type { Range } from "./range";
import { SPREADSHEET_SNAPSHOT_LIMITS, type SerializedCommentThread } from "./serialized";
import { snapshotLimit } from "./snapshot-values";
import type { Worksheet } from "./worksheet";

export class WorkbookComments {
  readonly items: CommentThread[] = [];
  private displayName = "User";
  constructor(private readonly workbook: Workbook) {}
  setSelf(input: { displayName: string }): void {
    const name = normalizeLiveString(input.displayName, "comment display name").trim();
    if (!name) throw new Error("Comment display name is required");
    this.displayName = name;
  }
  addThread(target: { cell: Range }, text: string): CommentThread {
    const normalizedText = normalizeLiveString(text, "comment text");
    snapshotLimit(
      "workbook comment thread count",
      this.items.length + 1,
      SPREADSHEET_SNAPSHOT_LIMITS.commentThreads,
    );
    if (target.cell.worksheet.workbook !== this.workbook) {
      throw new Error("Comment target belongs to another workbook");
    }
    if (target.cell.address.rowCount !== 1 || target.cell.address.colCount !== 1)
      throw new Error("Comments must target one cell");
    this.workbook[RESERVE_WORKBOOK_RESOURCE]("commentThreads");
    try {
      this.workbook[RESERVE_WORKBOOK_RESOURCE]("comments");
    } catch (cause) {
      this.workbook[RELEASE_WORKBOOK_RESOURCE]("commentThreads");
      throw cause;
    }
    const thread = new CommentThread(
      this.workbook,
      target.cell.worksheet,
      { row: target.cell.address.row, col: target.cell.address.col },
      this.displayName,
      normalizedText,
    );
    this.items.push(thread);
    this.workbook.markChanged(target.cell.worksheet.id, "comment");
    return thread;
  }
  restore(serialized: SerializedCommentThread): void {
    const worksheet = this.workbook.worksheets.getItem(serialized.sheetId);
    this.workbook[RESERVE_WORKBOOK_RESOURCE]("commentThreads");
    this.workbook[RESERVE_WORKBOOK_RESOURCE]("comments", serialized.comments.length);
    this.items.push(CommentThread.restore(this.workbook, worksheet, serialized));
  }
}

export class CommentThread {
  readonly id: string;
  private resolvedValue = false;
  readonly comments: Array<{
    author: string;
    text: string;
    createdAt: string;
  }> = [];
  private readonly cell: CellAddress;
  constructor(
    private readonly workbook: Workbook,
    private readonly worksheet: Worksheet,
    cell: CellAddress,
    author: string,
    text: string,
    existingId?: string,
  ) {
    this.cell = { row: cell.row, col: cell.col };
    this.id = existingId ?? workbook.allocateId("th", this);
    if (existingId) workbook.registerId(existingId, this);
    this.comments.push({
      author: normalizeLiveString(author, "comment author"),
      text: normalizeLiveString(text, "comment text"),
      createdAt: new Date().toISOString(),
    });
  }
  addReply(text: string): void {
    snapshotLimit(
      "comment thread reply count",
      this.comments.length + 1,
      SPREADSHEET_SNAPSHOT_LIMITS.commentsPerThread,
    );
    this.workbook[RESERVE_WORKBOOK_RESOURCE]("comments");
    this.comments.push({
      author: "User",
      text: normalizeLiveString(text, "comment reply"),
      createdAt: new Date().toISOString(),
    });
    this.workbook.markChanged(this.worksheet.id, "comment");
  }
  resolve(): void {
    this.resolvedValue = true;
    this.workbook.markChanged(this.worksheet.id, "comment");
  }
  reopen(): void {
    this.resolvedValue = false;
    this.workbook.markChanged(this.worksheet.id, "comment");
  }
  inspectRecord(): Record<string, unknown> {
    return {
      kind: "thread",
      id: this.id,
      sheetId: this.worksheet.id,
      cell: formatCellAddress(this.cell),
      resolved: this.resolvedValue,
      comments: this.comments,
    };
  }
  serialize(): SerializedCommentThread {
    return {
      id: this.id,
      sheetId: this.worksheet.id,
      cell: this.cell,
      resolved: this.resolvedValue,
      comments: this.comments.map((comment) => ({ ...comment })),
    };
  }
  static restore(
    workbook: Workbook,
    worksheet: Worksheet,
    serialized: SerializedCommentThread,
  ): CommentThread {
    const first = serialized.comments[0] ?? {
      author: "User",
      text: "",
      createdAt: new Date(0).toISOString(),
    };
    const thread = new CommentThread(
      workbook,
      worksheet,
      serialized.cell,
      first.author,
      first.text,
      serialized.id,
    );
    thread.comments.length = 0;
    thread.comments.push(...serialized.comments.map((comment) => ({ ...comment })));
    thread.resolvedValue = serialized.resolved;
    return thread;
  }
}
