import type { DocumentPageGeometry, DocumentParagraphStyle, DocumentTextStyle } from "../document";
import {
  DocxImportError,
  type ImportedDocument,
  type ImportedParagraphStyle,
  type ImportedRunStyle,
  type ImportedSection,
  type ImportedStyle,
  type ImportedStyleDefaults,
  hasDefaultFormatting,
} from "../document-docx-import";
import { UnsupportedArtifactFeatureError } from "../errors";
import type { OfficeLeftOutContent } from "../office-left-out";
import { importedFontFamily, mergeRunStyles, usesComplexScript } from "./import-fonts";
import { type ParagraphProjection, normalizeHex } from "./values";

export type ParagraphProjectionMap = Map<string, ParagraphProjection[]>;

/** What the model can hold of each list, by list id. */
export type ImportedListKinds = ReadonlyMap<
  string,
  {
    readonly levels: ReadonlyMap<number, "bullet" | "number">;
    /** Why the list cannot be imported, when the parser knows. */
    readonly unsupported?: string;
  }
>;

/** The styles of a document by id, with the formatting they all build on. */
export type ImportedStyleMap = ReadonlyMap<string, ImportedStyle> & {
  readonly docDefaults?: ImportedStyleDefaults;
  /** The document defaults change how text looks. */
  readonly hasDefaultFormatting: boolean;
  /** Collects what the imported content had that the model cannot hold. */
  readonly leftOut: Set<OfficeLeftOutContent>;
};

export function importedStyleMap(imported: ImportedDocument): ImportedStyleMap {
  const { docDefaults } = imported;
  return Object.assign(new Map(imported.styles.map((style) => [style.styleId, style])), {
    ...(docDefaults ? { docDefaults } : {}),
    hasDefaultFormatting: hasDefaultFormatting(docDefaults),
    leftOut: new Set<OfficeLeftOutContent>(),
  });
}

type ResolvedImportedStyle = ImportedStyleDefaults;

const importedStyleCache = new WeakMap<object, Map<string, ResolvedImportedStyle>>();

const CANONICAL_STYLE_ID = /^(?:Normal|ListParagraph|DefaultParagraphFont|Heading\s*[1-6])$/iu;
const CANONICAL_STYLE_NAMES = new Map([
  ["normal", "Normal"],
  ["list paragraph", "ListParagraph"],
  ["default paragraph font", "DefaultParagraphFont"],
  ...[1, 2, 3, 4, 5, 6].map((level): [string, string] => [`heading ${level}`, `Heading${level}`]),
]);

/**
 * Word translates the ids of its built-in styles but not their names, so a
 * Norwegian Heading 1 is `Overskrift1` named `heading 1`.
 */
export function canonicalStyleId(
  styleId: string | undefined,
  styles: ReadonlyMap<string, ImportedStyle>,
): string | undefined {
  if (styleId === undefined || CANONICAL_STYLE_ID.test(styleId)) return styleId;
  return CANONICAL_STYLE_NAMES.get(styles.get(styleId)?.name?.toLowerCase() ?? "") ?? styleId;
}

export function resolveImportedStyle(
  styleId: string | undefined,
  styles: ImportedStyleMap,
  expectedKind: "paragraph" | "character",
): ResolvedImportedStyle {
  const defaults = expectedKind === "paragraph" ? styles.docDefaults : undefined;
  if (!defaults) return resolveStyleChain(styleId, styles, expectedKind);
  const cache = styleCache(styles);
  const cacheKey = `${expectedKind}:document:${styleId ?? ""}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;
  const own = resolveStyleChain(styleId, styles, expectedKind);
  const resolved = {
    paragraph: { ...defaults.paragraph, ...own.paragraph },
    run: mergeRunStyles(defaults.run, own.run),
  };
  cache.set(cacheKey, resolved);
  return resolved;
}

function styleCache(styles: ImportedStyleMap): Map<string, ResolvedImportedStyle> {
  const cache = importedStyleCache.get(styles) ?? new Map<string, ResolvedImportedStyle>();
  importedStyleCache.set(styles, cache);
  return cache;
}

function resolveStyleChain(
  styleId: string | undefined,
  styles: ImportedStyleMap,
  expectedKind: "paragraph" | "character",
  seen = new Set<string>(),
  applyDefault = true,
): ResolvedImportedStyle {
  const cacheKey = `${expectedKind}:${applyDefault ? "default" : "direct"}:${styleId ?? ""}`;
  const cache = styleCache(styles);
  if (seen.size === 0) {
    const cached = cache.get(cacheKey);
    if (cached) return cached;
  }
  if (!styleId) {
    if (!applyDefault) {
      const empty = { paragraph: {}, run: {} };
      if (seen.size === 0) cache.set(cacheKey, empty);
      return empty;
    }
    const defaults = [...styles.values()].filter(
      (style) => style.isDefault && style.kind === expectedKind,
    );
    if (defaults.length > 1) {
      throw new Error(`Imported DOCX defines multiple default ${expectedKind} styles`);
    }
    const defaultStyle = defaults[0];
    const resolved = defaultStyle
      ? resolveStyleChain(defaultStyle.styleId, styles, expectedKind, seen, false)
      : { paragraph: {}, run: {} };
    if (seen.size === 0) cache.set(cacheKey, resolved);
    return resolved;
  }
  if (seen.has(styleId)) throw new Error(`Imported DOCX style cycle at ${styleId}`);
  const style = styles.get(styleId);
  if (!style) {
    if (["Normal", "DefaultParagraphFont", "ListParagraph"].includes(styleId)) {
      return { paragraph: {}, run: {} };
    }
    throw new Error(`Imported DOCX references missing style ${styleId}`);
  }
  if (style.kind !== expectedKind) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      `${expectedKind} content using ${style.kind} style ${styleId}`,
      "DOCX import",
    );
  }
  const canonicalId = canonicalStyleId(styleId, styles) ?? styleId;
  const canonical =
    expectedKind === "paragraph"
      ? canonicalId === "Normal" ||
        canonicalId === "ListParagraph" ||
        /^(?:Heading\s*)[1-6]$/iu.test(canonicalId)
      : canonicalId === "DefaultParagraphFont";
  if (!canonical) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      `custom named ${expectedKind} style ${styleId}`,
      "DOCX import",
    );
  }
  if (style.unsupported !== undefined)
    throw new DocxImportError("unsupported_feature", style.unsupported, "word/styles.xml");
  seen.add(styleId);
  const parent = resolveStyleChain(style.basedOn, styles, expectedKind, seen, false);
  seen.delete(styleId);
  const resolved = {
    paragraph: { ...parent.paragraph, ...style.paragraph },
    run: mergeRunStyles(parent.run, style.run),
  };
  if (seen.size === 0) cache.set(cacheKey, resolved);
  return resolved;
}

export function mapImportedParagraphStyle(
  style: ImportedParagraphStyle,
  styleId: string | undefined,
  listKinds: ImportedListKinds,
): DocumentParagraphStyle {
  if (style.bidirectional)
    throw new UnsupportedArtifactFeatureError(
      "document",
      "bidirectional paragraphs",
      "DOCX import",
    );
  if (
    (style.indentLeftPt ?? 0) !== 0 ||
    (style.indentRightPt ?? 0) !== 0 ||
    (style.firstLinePt ?? 0) !== 0 ||
    (style.hangingPt ?? 0) !== 0
  ) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "direct paragraph indentation",
      "DOCX import",
    );
  }
  const headingMatch = /(?:^|\s)heading\s*([1-6])$/iu.exec(styleId ?? "");
  const importedHeadingLevel = headingMatch
    ? (Number(headingMatch[1]) as 1 | 2 | 3 | 4 | 5 | 6)
    : undefined;
  // Every built-in heading keeps its lines together. A heading of up to three
  // lines cannot be split across pages anyway, because of widow control.
  if (style.keepLines && importedHeadingLevel === undefined)
    throw new UnsupportedArtifactFeatureError(
      "document",
      "keep-lines paragraph pagination",
      "DOCX import",
    );
  if (style.lineRule && style.lineRule !== "auto")
    throw new UnsupportedArtifactFeatureError(
      "document",
      `paragraph line rule ${style.lineRule}`,
      "DOCX import",
    );
  if (
    style.outlineLevel !== undefined &&
    (style.outlineLevel < 0 ||
      style.outlineLevel > 5 ||
      importedHeadingLevel === undefined ||
      style.outlineLevel + 1 !== importedHeadingLevel)
  ) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      `outline level ${style.outlineLevel} without the matching supported heading style`,
      "DOCX import",
    );
  }
  const alignmentValue =
    style.alignment === "both"
      ? "justify"
      : style.alignment === "center"
        ? "center"
        : style.alignment === "right" || style.alignment === "end"
          ? "right"
          : style.alignment === "left" || style.alignment === "start"
            ? "left"
            : undefined;
  if (style.alignment && !alignmentValue)
    throw new UnsupportedArtifactFeatureError(
      "document",
      `paragraph alignment ${style.alignment}`,
      "DOCX import",
    );
  // Word writes list 0 for a paragraph that leaves the list of its style.
  const list = style.list?.numId === "0" && !listKinds.has("0") ? undefined : style.list;
  const listed = list ? listKinds.get(list.numId) : undefined;
  if (listed?.unsupported !== undefined)
    throw new DocxImportError("unsupported_feature", listed.unsupported);
  const listKind = list ? listed?.levels.get(list.level) : undefined;
  if (list && !listKind) {
    if (listed)
      throw new UnsupportedArtifactFeatureError(
        "document",
        `list format ${list.numId}/${list.level}`,
        "DOCX import",
      );
    throw new Error(`Imported paragraph references missing numbering ${list.numId}/${list.level}`);
  }
  return {
    ...(importedHeadingLevel ? { headingLevel: importedHeadingLevel } : {}),
    ...(alignmentValue ? { alignment: alignmentValue } : {}),
    ...(style.spaceBeforePt !== undefined ? { spaceBeforePt: style.spaceBeforePt } : {}),
    ...(style.spaceAfterPt !== undefined ? { spaceAfterPt: style.spaceAfterPt } : {}),
    ...(style.line !== undefined ? { lineHeight: style.line / 240 } : {}),
    ...(style.keepNext !== undefined ? { keepNext: style.keepNext } : {}),
    ...(style.pageBreakBefore !== undefined ? { pageBreakBefore: style.pageBreakBefore } : {}),
    ...(list && listKind
      ? { list: { kind: listKind, level: list.level, instanceId: list.numId } }
      : {}),
  };
}

/** Notes the settings that the model cannot hold and that this text really uses. */
export function noteLeftOutRunSettings(
  style: ImportedRunStyle,
  text: string,
  leftOut: Set<OfficeLeftOutContent>,
): void {
  if (text === "") return;
  const { kerning = 0, ligatures = "none", language } = style.dropped ?? {};
  const kerned = kerning > 0 && (style.fontSizePt === undefined || style.fontSizePt * 2 >= kerning);
  if (kerned || ligatures !== "none") leftOut.add("typography");
  if (style.language ?? language) leftOut.add("language");
}

export function mapImportedRunStyle(
  style: ImportedRunStyle,
  text: string,
  leftOut: Set<OfficeLeftOutContent>,
): DocumentTextStyle {
  if (style.highlight && style.highlight !== "none")
    throw new UnsupportedArtifactFeatureError("document", "text highlighting", "DOCX import");
  if (style.verticalAlign && style.verticalAlign !== "baseline")
    throw new UnsupportedArtifactFeatureError(
      "document",
      `text vertical alignment ${style.verticalAlign}`,
      "DOCX import",
    );
  // Word applies the complex-script size, bold and italic to those scripts only.
  const complex = usesComplexScript(text);
  if (
    complex &&
    style.fontSizeComplexScriptPt !== undefined &&
    style.fontSizeComplexScriptPt !== style.fontSizePt
  ) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "script-specific font sizing",
      "DOCX import",
    );
  }
  if (complex && (style.boldComplexScript ?? false) !== (style.bold ?? false)) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "script-specific bold formatting",
      "DOCX import",
    );
  }
  if (complex && (style.italicComplexScript ?? false) !== (style.italic ?? false)) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "script-specific italic formatting",
      "DOCX import",
    );
  }
  noteLeftOutRunSettings(style, text, leftOut);
  const fontFamily = importedFontFamily(style, text, leftOut);
  return {
    ...(fontFamily ? { fontFamily } : {}),
    ...(style.fontSizePt !== undefined ? { fontSizePt: style.fontSizePt } : {}),
    ...(style.color && style.color !== "auto" ? { color: normalizeHex(style.color) } : {}),
    ...(style.bold !== undefined ? { bold: style.bold } : {}),
    ...(style.italic !== undefined ? { italic: style.italic } : {}),
    ...(style.underline !== undefined ? { underline: style.underline !== "none" } : {}),
    ...(style.strike !== undefined ? { strike: style.strike } : {}),
  };
}

export function importedPage(section: ImportedSection): DocumentPageGeometry {
  return {
    widthPt: section.page.widthPt,
    heightPt: section.page.heightPt,
    marginTopPt: section.page.marginTopPt,
    marginRightPt: section.page.marginRightPt,
    marginBottomPt: section.page.marginBottomPt,
    marginLeftPt: section.page.marginLeftPt,
    headerPt: section.page.headerPt,
    footerPt: section.page.footerPt,
    gutterPt: section.page.gutterPt,
  };
}

export function validateImportedSections(
  imported: ImportedDocument,
  sections: readonly ImportedSection[],
): void {
  if (sections.length === 0) throw new Error("Imported DOCX has no sections");
  const storyReferences = new Set<string>();
  let expectedStart = 0;
  for (const section of sections) {
    for (const reference of [...section.headers, ...section.footers]) {
      if (storyReferences.has(reference.partName)) {
        throw new UnsupportedArtifactFeatureError(
          "document",
          "linked or inherited header/footer stories",
          "DOCX import",
        );
      }
      storyReferences.add(reference.partName);
    }
    if (
      section.startBlockIndex !== expectedStart ||
      !Number.isSafeInteger(section.endBlockIndex) ||
      section.endBlockIndex < section.startBlockIndex ||
      section.endBlockIndex > imported.blocks.length
    ) {
      throw new Error("Imported DOCX sections do not form a contiguous body partition");
    }
    expectedStart = section.endBlockIndex;
    if (section.type !== undefined && section.type !== "nextPage") {
      throw new UnsupportedArtifactFeatureError(
        "document",
        `section break type ${section.type}`,
        "DOCX import",
      );
    }
    const orientation = section.page.orientation;
    if (orientation !== undefined && orientation !== "portrait" && orientation !== "landscape") {
      throw new UnsupportedArtifactFeatureError(
        "document",
        `page orientation ${orientation}`,
        "DOCX import",
      );
    }
    if (
      (orientation === "landscape" && section.page.widthPt < section.page.heightPt) ||
      (orientation === "portrait" && section.page.widthPt > section.page.heightPt)
    ) {
      throw new UnsupportedArtifactFeatureError(
        "document",
        "page dimensions inconsistent with page orientation",
        "DOCX import",
      );
    }
    const hasFirstStory = [...section.headers, ...section.footers].some(
      (reference) => reference.kind === "first",
    );
    if (section.titlePage && !hasFirstStory) {
      throw new UnsupportedArtifactFeatureError(
        "document",
        "first-page header/footer mode without a representable first-page story",
        "DOCX import",
      );
    }
  }
  if (expectedStart !== imported.blocks.length) {
    throw new Error("Imported DOCX sections do not cover the full body");
  }
  const hasEvenStory = sections.some((section) =>
    [...section.headers, ...section.footers].some((reference) => reference.kind === "even"),
  );
  if (imported.evenAndOddHeaders && !hasEvenStory) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "even-page header/footer mode without a representable even-page story",
      "DOCX import",
    );
  }
}
