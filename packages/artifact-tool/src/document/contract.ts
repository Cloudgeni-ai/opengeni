export type DocumentPageGeometry = {
  readonly widthPt: number;
  readonly heightPt: number;
  readonly marginTopPt: number;
  readonly marginRightPt: number;
  readonly marginBottomPt: number;
  readonly marginLeftPt: number;
  /** Distance from the page edge to the header baseline area. Defaults to 36pt. */
  readonly headerPt?: number;
  /** Distance from the page edge to the footer baseline area. Defaults to 36pt. */
  readonly footerPt?: number;
  /** Extra binding gutter added by the word processor. Defaults to 0pt. */
  readonly gutterPt?: number;
};

export type DocumentTextStyle = {
  readonly fontFamily?: string;
  readonly fontSizePt?: number;
  readonly color?: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly strike?: boolean;
};

export type DocumentParagraphStyle = {
  readonly headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  readonly alignment?: "left" | "center" | "right" | "justify";
  readonly spaceBeforePt?: number;
  readonly spaceAfterPt?: number;
  readonly lineHeight?: number;
  readonly keepNext?: boolean;
  readonly pageBreakBefore?: boolean;
  readonly list?: {
    readonly kind: "bullet" | "number";
    readonly level?: number;
    readonly instanceId?: string;
  };
};

export type DocumentTableStyle = {
  readonly widthPt?: number;
  readonly columnWidthsPt?: readonly number[];
  readonly headerRows?: number;
  readonly cellPaddingPt?: number;
  readonly borderColor?: string;
  readonly headerFill?: string;
  /** Defaults to false so a row is never split between pages unexpectedly. */
  readonly allowRowSplit?: boolean;
};

export type DocumentRenderOptions = {
  format?: "html" | "svg" | "png";
  scale?: number;
  background?: string;
};

export type DocumentParagraphEdit = {
  start: number;
  end: number;
  text: string;
  style?: DocumentTextStyle;
};

export type DocumentTextStylePatch = {
  fontFamily?: string | null;
  fontSizePt?: number | null;
  color?: string | null;
  bold?: boolean | null;
  italic?: boolean | null;
  underline?: boolean | null;
  strike?: boolean | null;
};

export type DocumentParagraphFormat = {
  start: number;
  end: number;
  style: DocumentTextStylePatch;
};

export type DocumentCreateOptions = {
  page?: Partial<DocumentPageGeometry>;
  /** Preserve/enable distinct first-page header and footer stories, even when empty. */
  titlePage?: boolean;
  /** Preserve/enable distinct even-page header and footer stories, even when empty. */
  evenAndOddHeaders?: boolean;
  /** Keep Word's track-revisions mode enabled even when no pending changes exist. */
  trackRevisions?: boolean;
  /** Primarily useful for deterministic fixtures. Must be 64 bits of lowercase hex. */
  idNamespace?: string;
  /** Injectable clock for deterministic comments and tracked changes. */
  now?: () => Date;
};

export type SerializedDocument = {
  version: 1;
  idNamespace: string;
  nextId: number;
  revision: number;
  evenAndOddHeaders?: boolean;
  trackRevisions?: boolean;
  page: DocumentPageGeometry;
  blocks: SerializedDocumentBlock[];
  sections: SerializedDocumentSection[];
  comments: SerializedDocumentComment[];
  changes: SerializedTrackedChange[];
};

export type SerializedTextRun = { text: string; style: DocumentTextStyle };

export type SerializedParagraph = {
  kind: "paragraph";
  id: string;
  runs: SerializedTextRun[];
  style: DocumentParagraphStyle;
};

export type SerializedTable = {
  kind: "table";
  id: string;
  rows: SerializedTextRun[][][];
  style: DocumentTableStyle;
};

export type SerializedPageBreak = { kind: "pageBreak"; id: string };

export type SerializedDocumentBlock = SerializedParagraph | SerializedTable | SerializedPageBreak;

export type SerializedStory = {
  id: string;
  blocks: Array<SerializedParagraph | SerializedTable>;
};

export type SerializedDocumentSection = {
  id: string;
  startBlockIndex: number;
  titlePage?: boolean;
  page: DocumentPageGeometry;
  headers: { default: SerializedStory; first: SerializedStory; even: SerializedStory };
  footers: { default: SerializedStory; first: SerializedStory; even: SerializedStory };
};

export type SerializedDocumentComment = {
  id: string;
  blockId: string;
  start: number;
  end: number;
  resolved: boolean;
  replies: Array<{ author: string; text: string; createdAt: string }>;
};

export type SerializedTrackedChange = {
  id: string;
  blockId: string;
  kind: "insert" | "delete";
  start: number;
  end: number;
  author: string;
  createdAt: string;
};
