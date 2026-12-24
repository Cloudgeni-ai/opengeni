import type { DocumentPageGeometry, DocumentParagraphStyle, DocumentTextStyle } from "../document";
import type {
  ImportedDocument,
  ImportedParagraphStyle,
  ImportedRunStyle,
  ImportedSection,
  ImportedStyle,
} from "../document-docx-import";
import { UnsupportedArtifactFeatureError } from "../errors";
import { type ParagraphProjection } from "./values";
import { normalizeHex } from "../document/validation";

export type ParagraphProjectionMap = Map<string, ParagraphProjection[]>;

type ResolvedImportedStyle = { paragraph: ImportedParagraphStyle; run: ImportedRunStyle };

const importedStyleCache = new WeakMap<object, Map<string, ResolvedImportedStyle>>();

export function resolveImportedStyle(
  styleId: string | undefined,
  styles: ReadonlyMap<string, ImportedStyle>,
  expectedKind: "paragraph" | "character",
  seen = new Set<string>(),
  applyDefault = true,
): ResolvedImportedStyle {
  const cacheKey = `${expectedKind}:${applyDefault ? "default" : "direct"}:${styleId ?? ""}`;
  const cache =
    importedStyleCache.get(styles as object) ?? new Map<string, ResolvedImportedStyle>();
  if (!importedStyleCache.has(styles as object)) importedStyleCache.set(styles as object, cache);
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
      ? resolveImportedStyle(defaultStyle.styleId, styles, expectedKind, seen, false)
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
  const canonical =
    expectedKind === "paragraph"
      ? styleId === "Normal" ||
        styleId === "ListParagraph" ||
        /^(?:Heading\s*)[1-6]$/iu.test(styleId)
      : styleId === "DefaultParagraphFont";
  if (!canonical) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      `custom named ${expectedKind} style ${styleId}`,
      "DOCX import",
    );
  }
  seen.add(styleId);
  const parent = resolveImportedStyle(style.basedOn, styles, expectedKind, seen, false);
  seen.delete(styleId);
  const resolved = {
    paragraph: { ...parent.paragraph, ...style.paragraph },
    run: { ...parent.run, ...style.run },
  };
  if (seen.size === 0) cache.set(cacheKey, resolved);
  return resolved;
}

export function mapImportedParagraphStyle(
  style: ImportedParagraphStyle,
  styleId: string | undefined,
  listKinds: ReadonlyMap<string, ReadonlyMap<number, "bullet" | "number">>,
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
  if (style.keepLines)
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
  const headingMatch = /(?:^|\s)heading\s*([1-6])$/iu.exec(styleId ?? "");
  const importedHeadingLevel = headingMatch
    ? (Number(headingMatch[1]) as 1 | 2 | 3 | 4 | 5 | 6)
    : undefined;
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
  const list = style.list;
  const listKind = list ? listKinds.get(list.numId)?.get(list.level) : undefined;
  if (list && !listKind)
    throw new Error(`Imported paragraph references missing numbering ${list.numId}/${list.level}`);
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

export function mapImportedRunStyle(style: ImportedRunStyle): DocumentTextStyle {
  if (style.highlight && style.highlight !== "none")
    throw new UnsupportedArtifactFeatureError("document", "text highlighting", "DOCX import");
  if (style.verticalAlign && style.verticalAlign !== "baseline")
    throw new UnsupportedArtifactFeatureError(
      "document",
      `text vertical alignment ${style.verticalAlign}`,
      "DOCX import",
    );
  if (
    style.fontSizeComplexScriptPt !== undefined &&
    style.fontSizeComplexScriptPt !== style.fontSizePt
  ) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "script-specific font sizing",
      "DOCX import",
    );
  }
  if ((style.boldComplexScript ?? false) !== (style.bold ?? false)) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "script-specific bold formatting",
      "DOCX import",
    );
  }
  if ((style.italicComplexScript ?? false) !== (style.italic ?? false)) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "script-specific italic formatting",
      "DOCX import",
    );
  }
  if (style.language) {
    throw new UnsupportedArtifactFeatureError("document", "run language metadata", "DOCX import");
  }
  return {
    ...(style.fontFamily ? { fontFamily: style.fontFamily } : {}),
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
