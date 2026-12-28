import {
  Document,
  type DocumentPageGeometry,
  type DocumentParagraphStyle,
  type DocumentSection,
  type DocumentSectionStories,
  type DocumentStory,
  DocumentTextRun,
} from "../document";
import {
  type ImportedBlock,
  type ImportedDocument,
  type ImportedHeaderFooter,
  type ImportedParagraph,
  type ImportedSection,
  hasRunFormatting,
} from "../document-docx-import";
import { UnsupportedArtifactFeatureError } from "../errors";
import { recordLeftOut } from "../office-left-out";
import {
  importComments,
  importTrackedChanges,
  validateImportedReviewProjection,
} from "./import-comments";
import { mergeRunStyles } from "./import-fonts";
import {
  type ImportedListKinds,
  type ImportedStyleMap,
  type ParagraphProjectionMap,
  canonicalStyleId,
  importedPage,
  importedStyleMap,
  mapImportedParagraphStyle,
  mapImportedRunStyle,
  resolveImportedStyle,
  validateImportedSections,
} from "./import-styles";
import { importedTable } from "./import-tables";
import { appendMap } from "./values";

export function documentFromImportedDocx(
  imported: ImportedDocument,
  idNamespace: string,
): Document {
  if (imported.schemaVersion !== 1 || imported.format !== "docx") {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "unknown imported DOCX schema",
      "DOCX import",
    );
  }
  const importedSections = [...imported.sections].sort(
    (left, right) => left.startBlockIndex - right.startBlockIndex,
  );
  validateImportedSections(imported, importedSections);
  const firstSection = importedSections[0];
  if (!firstSection || firstSection.startBlockIndex !== 0)
    throw new Error("Imported DOCX has no section starting at body block 0");
  const document = Document.create({
    page: importedPage(firstSection),
    idNamespace,
    titlePage: firstSection.titlePage,
    evenAndOddHeaders: imported.evenAndOddHeaders,
    trackRevisions: imported.trackRevisions,
  });
  const paragraphMap: ParagraphProjectionMap = new Map();
  const styleMap = importedStyleMap(imported);
  const listKinds = importedListKinds(imported.lists);
  let sectionIndex = 1;
  imported.blocks.forEach((block, blockIndex) => {
    while (importedSections[sectionIndex]?.startBlockIndex === blockIndex) {
      document.sections.add({
        page: importedPage(importedSections[sectionIndex]!),
        titlePage: importedSections[sectionIndex]!.titlePage,
      });
      sectionIndex += 1;
    }
    appendImportedBodyBlock(document, block, styleMap, listKinds, paragraphMap);
  });
  while (sectionIndex < importedSections.length) {
    const section = importedSections[sectionIndex]!;
    if (section.startBlockIndex !== imported.blocks.length)
      throw new Error("Imported DOCX section boundary does not align with body blocks");
    if (document.sections.items.at(-1)?.startBlockIndex === imported.blocks.length) {
      throw new UnsupportedArtifactFeatureError(
        "document",
        "multiple empty sections at the same boundary",
        "DOCX import",
      );
    }
    document.sections.add({ page: importedPage(section), titlePage: section.titlePage });
    sectionIndex += 1;
  }
  const headers = new Map(imported.headers.map((story) => [story.partName, story]));
  const footers = new Map(imported.footers.map((story) => [story.partName, story]));
  importedSections.forEach((source, index) => {
    const target = document.sections.items[index];
    if (!target) throw new Error("Imported DOCX section count changed during conversion");
    importSectionStories(
      document,
      source,
      target,
      headers,
      footers,
      styleMap,
      listKinds,
      paragraphMap,
    );
  });
  importComments(document, imported.comments, paragraphMap, styleMap);
  importTrackedChanges(document, imported, paragraphMap);
  validateImportedReviewProjection(document);
  document.toJSON();
  recordLeftOut(document, styleMap.leftOut);
  return document;
}

function appendImportedBodyBlock(
  document: Document,
  block: ImportedBlock,
  styles: ImportedStyleMap,
  listKinds: ImportedListKinds,
  paragraphs: ParagraphProjectionMap,
): void {
  if (block.kind === "pageBreak") {
    document.blocks.addPageBreak();
    return;
  }
  if (block.kind === "paragraph") {
    if (isOnlyPageBreak(block, styles)) {
      document.blocks.addPageBreak();
      return;
    }
    const projected = importedParagraph(block, styles, listKinds);
    const paragraph = document.blocks.addParagraph(projected.runs, projected.style);
    appendMap(paragraphs, block.id, { source: block, target: paragraph });
    return;
  }
  const projected = importedTable(
    block,
    styles,
    listKinds,
    document.sections.items.at(-1)?.page ?? document.page,
  );
  document.blocks.addTable(projected.rows, projected.style);
}

function appendImportedStoryBlock(
  story: DocumentStory,
  block: ImportedBlock,
  document: Document,
  styles: ImportedStyleMap,
  listKinds: ImportedListKinds,
  paragraphs: ParagraphProjectionMap,
  page: DocumentPageGeometry,
): void {
  if (
    block.kind === "pageBreak" ||
    (block.kind === "paragraph" && block.inlines.some((inline) => inline.kind === "pageBreak"))
  ) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "page breaks in headers or footers",
      "DOCX import",
    );
  }
  if (block.kind === "paragraph") {
    const projected = importedParagraph(block, styles, listKinds);
    const paragraph = story.addParagraph(projected.runs, projected.style);
    appendMap(paragraphs, block.id, { source: block, target: paragraph });
  } else {
    const projected = importedTable(block, styles, listKinds, page);
    story.addTable(projected.rows, projected.style);
  }
}

function importedParagraph(
  source: ImportedParagraph,
  styles: ImportedStyleMap,
  listKinds: ImportedListKinds,
): { runs: readonly DocumentTextRun[] | string; style: DocumentParagraphStyle } {
  if (source.inlines.some((inline) => inline.kind === "pageBreak")) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "inline page breaks mixed with paragraph text",
      "DOCX import",
    );
  }
  const inherited = resolveImportedStyle(source.styleId, styles, "paragraph");
  const paragraphStyle = mapImportedParagraphStyle(
    { ...inherited.paragraph, ...source.style },
    canonicalStyleId(source.styleId, styles),
    listKinds,
  );
  const runs = source.inlines.map((inline) => {
    if (inline.kind !== "run") throw new Error("Unexpected non-run in imported paragraph");
    const inheritedRun = resolveImportedStyle(inline.styleId, styles, "character").run;
    return new DocumentTextRun(
      inline.text,
      mapImportedRunStyle(
        mergeRunStyles(inherited.run, inheritedRun, inline.style),
        inline.text,
        styles.leftOut,
      ),
    );
  });
  // An empty paragraph is as tall as the text it would hold.
  if (runs.length === 0 && styles.hasDefaultFormatting)
    runs.push(new DocumentTextRun("", mapImportedRunStyle(inherited.run, "", styles.leftOut)));
  return { runs: runs.length > 0 ? runs : "", style: paragraphStyle };
}

function importSectionStories(
  document: Document,
  source: ImportedSection,
  target: DocumentSection,
  headers: ReadonlyMap<string, ImportedHeaderFooter>,
  footers: ReadonlyMap<string, ImportedHeaderFooter>,
  styles: ImportedStyleMap,
  listKinds: ImportedListKinds,
  paragraphs: ParagraphProjectionMap,
): void {
  const apply = (
    references: ImportedSection["headers"],
    available: ReadonlyMap<string, ImportedHeaderFooter>,
    stories: DocumentSectionStories,
  ): void => {
    for (const reference of references) {
      const key =
        reference.kind === "default"
          ? "default"
          : reference.kind === "first"
            ? "first"
            : reference.kind === "even"
              ? "even"
              : undefined;
      if (!key)
        throw new UnsupportedArtifactFeatureError(
          "document",
          `header/footer variant ${reference.kind}`,
          "DOCX import",
        );
      const importedStory = available.get(reference.partName);
      if (!importedStory)
        throw new Error(`Imported DOCX references missing story ${reference.partName}`);
      const story = stories[key];
      if (story.items.length > 0)
        throw new Error(`Imported DOCX repeats ${key} header/footer for one section`);
      if (isEmptyStoryPlaceholder(importedStory)) continue;
      for (const block of importedStory.blocks)
        appendImportedStoryBlock(
          story,
          block,
          document,
          styles,
          listKinds,
          paragraphs,
          target.page,
        );
    }
  };
  apply(source.headers, headers, target.headers);
  apply(source.footers, footers, target.footers);
}

function isEmptyStoryPlaceholder(story: ImportedHeaderFooter): boolean {
  const block = story.blocks[0];
  return (
    story.blocks.length === 1 &&
    block?.kind === "paragraph" &&
    block.styleId === undefined &&
    Object.keys(block.style).length === 0 &&
    block.commentAnchors.length === 0 &&
    block.inlines.every(
      (inline) =>
        inline.kind === "run" &&
        inline.text.length === 0 &&
        inline.styleId === undefined &&
        !hasRunFormatting(inline.style),
    )
  );
}

function importedListKinds(lists: readonly ImportedDocument["lists"][number][]): ImportedListKinds {
  const result = new Map<string, NonNullable<ReturnType<ImportedListKinds["get"]>>>();
  for (const list of lists) {
    let instanceSupported = true;
    for (const override of list.overrides) {
      if (override.definition || (override.start !== undefined && override.start !== 1)) {
        instanceSupported = false;
      }
    }
    const levels = new Map<number, "bullet" | "number">();
    let definitionSupported = true;
    for (const level of list.levels) {
      if (
        level.start !== 1 ||
        level.restart !== undefined ||
        level.legal !== undefined ||
        (level.format !== "bullet" && level.format !== "decimal")
      ) {
        definitionSupported = false;
        continue;
      }
      const runtimeLevel = level as typeof level & { alignment?: string };
      const expectedText = level.format === "decimal" ? `%${level.level + 1}.` : undefined;
      const supportedBullet =
        level.format === "bullet" && level.text === ["•", "◦", "▪"][level.level % 3];
      const paragraphEntries = Object.entries(level.paragraph);
      const hasExpectedIndent =
        level.paragraph.indentLeftPt !== undefined &&
        Math.abs(level.paragraph.indentLeftPt - 36 * (level.level + 1)) <= 0.01 &&
        level.paragraph.hangingPt !== undefined &&
        Math.abs(level.paragraph.hangingPt - 18) <= 0.01;
      const onlyExpectedIndent = paragraphEntries.every(
        ([key]) => key === "indentLeftPt" || key === "hangingPt",
      );
      if (
        (level.format === "decimal" && level.text !== expectedText) ||
        (level.format === "bullet" && !supportedBullet) ||
        (level.suffix !== undefined && level.suffix !== "tab") ||
        level.paragraphStyleId !== undefined ||
        (runtimeLevel.alignment !== undefined && runtimeLevel.alignment !== "left") ||
        !hasExpectedIndent ||
        !onlyExpectedIndent ||
        Object.keys(level.run).length > 0
      ) {
        definitionSupported = false;
        continue;
      }
      levels.set(level.level, level.format === "bullet" ? "bullet" : "number");
    }
    result.set(list.numId, {
      levels: instanceSupported && definitionSupported ? levels : new Map(),
      ...(list.unsupported !== undefined ? { unsupported: list.unsupported } : {}),
    });
  }
  return result;
}

function isOnlyPageBreak(paragraph: ImportedParagraph, styles: ImportedStyleMap): boolean {
  const inherited = resolveImportedStyle(paragraph.styleId, styles, "paragraph");
  // A page break of the model carries no formatting. The formatting of ordinary
  // text shows nothing on a paragraph that holds only the break.
  const plain =
    styles.hasDefaultFormatting &&
    (paragraph.styleId === undefined || canonicalStyleId(paragraph.styleId, styles) === "Normal") &&
    inherited.paragraph.pageBreakBefore !== true &&
    inherited.paragraph.list === undefined &&
    inherited.paragraph.outlineLevel === undefined;
  return (
    paragraph.inlines.length === 1 &&
    paragraph.inlines[0]?.kind === "pageBreak" &&
    paragraph.commentAnchors.length === 0 &&
    Object.keys(paragraph.style).length === 0 &&
    (plain || (Object.keys(inherited.paragraph).length === 0 && !hasRunFormatting(inherited.run)))
  );
}
