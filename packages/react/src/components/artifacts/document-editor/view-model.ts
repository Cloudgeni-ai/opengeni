import type { Document as ReferenceDocument } from "@opengeni/artifact-tool/reference";
import type {
  DocumentProjectionChange,
  DocumentProjectionComment,
  DocumentProjectionPageGeometry,
  DocumentProjectionParagraphStyle,
  DocumentProjectionSection,
  DocumentProjectionTable,
  DocumentProjectionTextStyle,
} from "./types";

export type DocumentViewTextRun = {
  readonly text: string;
  readonly style: DocumentProjectionTextStyle;
};

export type DocumentViewParagraph = {
  readonly kind: "paragraph";
  readonly id: string;
  readonly runs: readonly DocumentViewTextRun[];
  readonly style: DocumentProjectionParagraphStyle;
  text: string;
  format(format: { start: number; end: number; style: Partial<DocumentProjectionTextStyle> }): void;
};

export type DocumentViewTable = {
  readonly kind: "table";
  readonly id: string;
  readonly rows: readonly (readonly (readonly DocumentViewTextRun[])[])[];
  readonly style: NonNullable<DocumentProjectionTable["style"]>;
};

export type DocumentViewPageBreak = {
  readonly kind: "pageBreak";
  readonly id: string;
};

export type DocumentViewBlock = DocumentViewParagraph | DocumentViewTable | DocumentViewPageBreak;

export type DocumentViewComment = DocumentProjectionComment;

export type DocumentViewChange = DocumentProjectionChange;

export type DocumentViewModel = {
  readonly revision: number;
  readonly page: DocumentProjectionPageGeometry;
  readonly blocks: {
    readonly items: readonly DocumentViewBlock[];
    addParagraph(text?: string): DocumentViewParagraph;
  };
  readonly sections: {
    readonly items: readonly DocumentProjectionSection[];
  };
  readonly comments: {
    readonly items: readonly DocumentViewComment[];
  };
  readonly changes: {
    readonly items: readonly DocumentViewChange[];
  };
  resolve(id: string): unknown;
};

export function isDocumentParagraph(value: unknown): value is DocumentViewParagraph {
  return isDocumentBlockKind(value, "paragraph");
}

export function isDocumentTable(value: unknown): value is DocumentViewTable {
  return isDocumentBlockKind(value, "table");
}

export function isDocumentPageBreak(value: unknown): value is DocumentViewPageBreak {
  return isDocumentBlockKind(value, "pageBreak");
}

function isDocumentBlockKind<K extends DocumentViewBlock["kind"]>(
  value: unknown,
  kind: K,
): value is Extract<DocumentViewBlock, { kind: K }> {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === kind;
}

export function asDocumentView(document: ReferenceDocument): DocumentViewModel {
  return document as unknown as DocumentViewModel;
}
