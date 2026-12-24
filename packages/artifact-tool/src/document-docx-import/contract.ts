import type { DocumentOpaqueContent } from "../document-docx-api";

export type DocxImportLimits = {
  maxCompressedBytes: number;
  maxEntries: number;
  maxEntryCompressedBytes: number;
  maxEntryUncompressedBytes: number;
  maxTotalUncompressedBytes: number;
  maxCompressionRatio: number;
  maxXmlBytes: number;
  maxTotalXmlBytes: number;
  maxRetainedXmlCharacters: number;
  maxXmlNodes: number;
  maxXmlDepth: number;
  maxXmlAttributesPerElement: number;
  maxRelationshipsPerPart: number;
  maxTotalRelationships: number;
  maxBlocks: number;
  maxTextCharacters: number;
  maxSections: number;
  maxProjectedStoryBlocks: number;
  maxProjectedStoryCharacters: number;
  maxStyles: number;
  maxStyleInheritanceDepth: number;
  maxNumberingDefinitions: number;
  /** Characters of the levels copied into all lists together. */
  maxProjectedNumberingCharacters: number;
  maxComments: number;
  maxProjectedCommentWork: number;
};

export type DocxImportErrorCode =
  | "invalid_input"
  | "invalid_zip"
  | "limit_exceeded"
  | "invalid_xml"
  | "invalid_package"
  | "unsupported_feature"
  | "unsupported_platform";

export class DocxImportError extends Error {
  readonly name = "DocxImportError";
  constructor(
    readonly code: DocxImportErrorCode,
    message: string,
    readonly partName?: string,
  ) {
    super(partName ? `${message} (${partName})` : message);
  }
}

export type ImportedDocument = {
  format: "docx";
  schemaVersion: 1;
  evenAndOddHeaders: boolean;
  trackRevisions: boolean;
  blocks: ImportedBlock[];
  sections: ImportedSection[];
  styles: ImportedStyle[];
  /** Present only when the document sets formatting its styles build on. */
  docDefaults?: ImportedStyleDefaults;
  lists: ImportedListDefinition[];
  headers: ImportedHeaderFooter[];
  footers: ImportedHeaderFooter[];
  comments: ImportedComment[];
  trackedChanges: ImportedTrackedChange[];
  opaqueContent: DocumentOpaqueContent;
};

export type ImportedBlock = ImportedParagraph | ImportedTable | ImportedPageBreak;

export type ImportedParagraph = {
  kind: "paragraph";
  id: string;
  styleId?: string;
  style: ImportedParagraphStyle;
  inlines: ImportedInline[];
  commentAnchors: ImportedCommentAnchor[];
};

export type ImportedInline = ImportedRun | ImportedPageBreak;

export type ImportedRun = {
  kind: "run";
  text: string;
  styleId?: string;
  style: ImportedRunStyle;
  changeId?: string;
};

export type ImportedPageBreak = { kind: "pageBreak" };

export type ImportedTable = {
  kind: "table";
  id: string;
  styleId?: string;
  width?: ImportedMeasure;
  indent?: ImportedMeasure;
  alignment?: string;
  layout?: "fixed" | "autofit";
  cellMargins?: ImportedBoxMeasures;
  borders?: ImportedTableBorders;
  gridColumnWidthsPt: number[];
  rows: ImportedTableRow[];
};

export type ImportedTableRow = {
  header: boolean;
  cannotSplit: boolean;
  heightPt?: number;
  heightRule?: "auto" | "atLeast" | "exact";
  cells: ImportedTableCell[];
};

export type ImportedTableCell = {
  width?: ImportedMeasure;
  margins?: ImportedBoxMeasures;
  columnSpan: number;
  verticalMerge?: "restart" | "continue";
  verticalAlignment?: string;
  fill?: string;
  blocks: ImportedBlock[];
};

export type ImportedMeasure = { value: number; unit: "pt" | "percent" | "auto" };

export type ImportedBoxMeasures = {
  top?: ImportedMeasure;
  right?: ImportedMeasure;
  bottom?: ImportedMeasure;
  left?: ImportedMeasure;
  start?: ImportedMeasure;
  end?: ImportedMeasure;
};

export type ImportedBorder = {
  style: string;
  color?: string;
  sizePt?: number;
  spacePt?: number;
  shadow?: boolean;
  frame?: boolean;
};

export type ImportedTableBorders = {
  top?: ImportedBorder;
  right?: ImportedBorder;
  bottom?: ImportedBorder;
  left?: ImportedBorder;
  insideHorizontal?: ImportedBorder;
  insideVertical?: ImportedBorder;
};

export type ImportedParagraphStyle = {
  alignment?: string;
  spaceBeforePt?: number;
  spaceAfterPt?: number;
  line?: number;
  lineRule?: string;
  indentLeftPt?: number;
  indentRightPt?: number;
  firstLinePt?: number;
  hangingPt?: number;
  keepNext?: boolean;
  keepLines?: boolean;
  pageBreakBefore?: boolean;
  outlineLevel?: number;
  bidirectional?: boolean;
  list?: { numId: string; level: number };
};

export type ImportedFontSlot = "ascii" | "hAnsi" | "eastAsia" | "cs";

/** Font per script; `null` means the document leaves the choice to the application. */
export type ImportedScriptFonts = Partial<Record<ImportedFontSlot, string | null>>;

export type ImportedRunStyle = {
  fontFamily?: string;
  /** Set when the fonts do not cover every script with the one `fontFamily`. */
  scriptFonts?: ImportedScriptFonts;
  /** The font must be chosen from `scriptFonts` for the characters of the text. */
  strictFonts?: true;
  fontSizePt?: number;
  fontSizeComplexScriptPt?: number;
  color?: string;
  bold?: boolean;
  boldComplexScript?: boolean;
  italic?: boolean;
  italicComplexScript?: boolean;
  underline?: string;
  strike?: boolean;
  highlight?: string;
  verticalAlign?: string;
  language?: string;
  /** Settings the document model cannot hold and that are left out on import. */
  dropped?: ImportedDroppedRunSettings;
};

export type ImportedDroppedRunSettings = {
  /** Font size in half-points from which letter pairs are kerned; 0 turns it off. */
  kerning?: number;
  ligatures?: string;
  /** The proofing language of the document defaults. */
  language?: string;
  /** The font for East Asian text comes from the theme. */
  eastAsiaTheme?: boolean;
};

export type ImportedStyle = {
  styleId: string;
  kind: string;
  name?: string;
  basedOn?: string;
  next?: string;
  isDefault: boolean;
  paragraph: ImportedParagraphStyle;
  run: ImportedRunStyle;
  /** Why content using this style cannot be imported. */
  unsupported?: string;
};

/** Formatting every paragraph starts from, before its style applies. */
export type ImportedStyleDefaults = {
  paragraph: ImportedParagraphStyle;
  run: ImportedRunStyle;
};

export type ImportedListLevel = {
  level: number;
  start: number;
  restart?: number;
  legal?: boolean;
  alignment?: string;
  format?: string;
  text?: string;
  suffix?: string;
  paragraphStyleId?: string;
  paragraph: ImportedParagraphStyle;
  run: ImportedRunStyle;
};

export type ImportedListDefinition = {
  numId: string;
  abstractNumId: string;
  levels: ImportedListLevel[];
  overrides: Array<{ level: number; start?: number; definition?: ImportedListLevel }>;
  /** Why content using this list cannot be imported. */
  unsupported?: string;
};

export type ImportedSection = {
  startBlockIndex: number;
  endBlockIndex: number;
  type?: string;
  titlePage: boolean;
  page: {
    widthPt: number;
    heightPt: number;
    orientation?: string;
    marginTopPt: number;
    marginRightPt: number;
    marginBottomPt: number;
    marginLeftPt: number;
    headerPt: number;
    footerPt: number;
    gutterPt: number;
  };
  headers: ImportedSectionReference[];
  footers: ImportedSectionReference[];
};

export type ImportedSectionReference = {
  kind: string;
  relationshipId: string;
  partName: string;
};

export type ImportedHeaderFooter = {
  kind: "header" | "footer";
  partName: string;
  blocks: ImportedBlock[];
};

export type ImportedCommentAnchor = {
  commentId: string;
  kind: "start" | "end" | "reference";
  textOffset: number;
};

export type ImportedComment = {
  id: string;
  parentId?: string;
  resolved?: boolean;
  author?: string;
  initials?: string;
  createdAt?: string;
  blocks: ImportedBlock[];
};

export type ImportedTrackedChange = {
  id: string;
  kind: "insert" | "delete";
  author?: string;
  createdAt?: string;
  blockId: string;
  startInlineIndex: number;
  endInlineIndex: number;
  startTextOffset: number;
  endTextOffset: number;
};

export const DEFAULT_LIMITS: DocxImportLimits = {
  maxCompressedBytes: 32 * 1024 * 1024,
  maxEntries: 1_024,
  maxEntryCompressedBytes: 16 * 1024 * 1024,
  maxEntryUncompressedBytes: 24 * 1024 * 1024,
  maxTotalUncompressedBytes: 64 * 1024 * 1024,
  maxCompressionRatio: 100,
  maxXmlBytes: 16 * 1024 * 1024,
  maxTotalXmlBytes: 32 * 1024 * 1024,
  maxRetainedXmlCharacters: 16_000_000,
  maxXmlNodes: 100_000,
  maxXmlDepth: 128,
  maxXmlAttributesPerElement: 256,
  maxRelationshipsPerPart: 10_000,
  maxTotalRelationships: 100_000,
  maxBlocks: 100_000,
  maxTextCharacters: 10_000_000,
  maxSections: 4_096,
  maxProjectedStoryBlocks: 200_000,
  maxProjectedStoryCharacters: 20_000_000,
  maxStyles: 10_000,
  maxStyleInheritanceDepth: 64,
  maxNumberingDefinitions: 20_000,
  maxProjectedNumberingCharacters: 64_000_000,
  maxComments: 10_000,
  maxProjectedCommentWork: 1_000_000,
};
