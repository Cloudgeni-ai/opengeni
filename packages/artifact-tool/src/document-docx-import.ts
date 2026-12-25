/**
 * A dependency-free, browser-safe DOCX reader.
 *
 * This module deliberately returns a neutral DTO. The editable document model
 * can consume that DTO without making the ZIP/XML reader depend on it (or on a
 * Node-only OOXML library). Unsupported fidelity-bearing content fails closed.
 */
import { inflateBoundedZipEntry } from "./bounded-zip";
import type { DocumentOpaqueContentType } from "./document-docx-api";
import { parseBlockContainer, parseMainDocument } from "./document-docx-import/body";
import {
  type ExtendedComment,
  parseComments,
  parseCommentsExtended,
  validateCommentReferences,
} from "./document-docx-import/comments";
import {
  type ImportBudget,
  type ParseContext,
  type Relationship,
  limitError,
} from "./document-docx-import/context";
import {
  DocxImportError,
  type DocxImportLimits,
  type ImportedDocument,
  type ImportedHeaderFooter,
  type ImportedTrackedChange,
} from "./document-docx-import/contract";
import { parseNumbering } from "./document-docx-import/numbering";
import {
  WORD_RELATIONSHIP_BASE,
  compareOpaqueContentTypes,
  compareOpaqueRelationships,
  docxZipFailure,
  isSafeOpaqueContentType,
  isSyntaxOnlyXmlPart,
  parseRelationships,
  parseZipDirectory,
  readInput,
  resolveLimits,
  validateContentTypes,
  validateEmptyNotePart,
  validatePackageParts,
  validatePartNames,
  validateRelationshipCoverage,
  validateRelationships,
} from "./document-docx-import/package";
import {
  resolveSectionStoryInheritance,
  validateProjectedStories,
} from "./document-docx-import/sections";
import { type ImportedSettings, validateSettings } from "./document-docx-import/settings";
import { parseStyles } from "./document-docx-import/styles";
import { type DocxTheme, parseTheme } from "./document-docx-import/theme";
import { compareStrings } from "./document-docx-import/values";
import {
  type XmlElement,
  parseXmlPart,
  requireLocalName,
  requireWordNamespace,
} from "./document-docx-import/xml";

export {
  type DocxImportLimits,
  type DocxImportErrorCode,
  DocxImportError,
  type ImportedDocument,
  type ImportedBlock,
  type ImportedParagraph,
  type ImportedInline,
  type ImportedRun,
  type ImportedPageBreak,
  type ImportedTable,
  type ImportedTableRow,
  type ImportedTableCell,
  type ImportedMeasure,
  type ImportedBoxMeasures,
  type ImportedBorder,
  type ImportedTableBorders,
  type ImportedParagraphStyle,
  type ImportedRunStyle,
  type ImportedStyle,
  type ImportedStyleDefaults,
  type ImportedFontSlot,
  type ImportedScriptFonts,
  type ImportedListLevel,
  type ImportedListDefinition,
  type ImportedSection,
  type ImportedSectionReference,
  type ImportedHeaderFooter,
  type ImportedCommentAnchor,
  type ImportedComment,
  type ImportedTrackedChange,
} from "./document-docx-import/contract";
export { hasDefaultFormatting, hasRunFormatting } from "./document-docx-import/values";

/**
 * Imports the fidelity-bearing, editable WordprocessingML subset into a neutral
 * DTO. The function has no Node imports and is suitable for a browser worker.
 */
export async function importDocx(
  input: Blob | ArrayBuffer,
  options: Partial<DocxImportLimits> = {},
): Promise<ImportedDocument> {
  const limits = resolveLimits(options);
  const bytes = await readInput(input, limits.maxCompressedBytes);
  const entries = parseZipDirectory(bytes, limits);
  const opaqueParts = validatePartNames(entries);
  const entriesByName = new Map(
    entries.filter((entry) => !entry.directory).map((entry) => [entry.name, entry]),
  );
  const partNames = new Set(entriesByName.keys());
  validatePackageParts(partNames);

  const budget: ImportBudget = {
    limits,
    xmlBytes: 0,
    xmlRetainedCharacters: 0,
    xmlNodes: 0,
    blocks: 0,
    textCharacters: 0,
    nextBlockId: 1,
    hasTabCharacter: false,
  };
  const parsedParts = new Set<string>();
  const readXml = async (partName: string): Promise<XmlElement> => {
    const entry = entriesByName.get(partName);
    if (!entry)
      throw new DocxImportError("invalid_package", "Required DOCX part is missing", partName);
    if (parsedParts.has(partName)) {
      throw new DocxImportError(
        "invalid_package",
        "DOCX part was consumed more than once",
        partName,
      );
    }
    parsedParts.add(partName);
    // Inflate and parse one part at a time. The expanded byte buffer and XML
    // source string become collectible as soon as this consumer returns; no
    // archive-wide expanded-parts or parsed-tree cache is retained.
    const value = await inflateBoundedZipEntry(
      bytes,
      entry,
      limits.maxEntryUncompressedBytes,
      docxZipFailure,
    );
    return parseXmlPart(value, partName, budget);
  };

  // Validate ignored metadata/config one part at a time, without retaining
  // either its expanded bytes or parsed tree. Ignored semantics cannot become a
  // budget or entity-expansion bypass. Only a theme's fonts and colors are kept.
  const themes = new Map<string, DocxTheme>();
  for (const partName of partNames) {
    if (!isSyntaxOnlyXmlPart(partName) && !(opaqueParts.has(partName) && partName.endsWith(".xml")))
      continue;
    const root = await readXml(partName);
    const parsedTheme = partName.startsWith("word/theme/") ? parseTheme(root) : undefined;
    if (parsedTheme) themes.set(partName, parsedTheme);
  }

  const contentTypes = await readXml("[Content_Types].xml");
  const contentTypeByPart = validateContentTypes(contentTypes, partNames);
  const opaqueContentTypes: DocumentOpaqueContentType[] = [];
  for (const partName of opaqueParts) {
    const contentType = contentTypeByPart.get(partName);
    if (!contentType || !isSafeOpaqueContentType(partName, contentType)) {
      throw new DocxImportError(
        "unsupported_feature",
        `Opaque DOCX part has an unsupported content type: ${contentType ?? "missing"}`,
        partName,
      );
    }
    opaqueContentTypes.push({ partName, contentType });
  }
  if (partNames.has("word/footnotes.xml"))
    validateEmptyNotePart(await readXml("word/footnotes.xml"), "footnote", "word/footnotes.xml");
  if (partNames.has("word/endnotes.xml"))
    validateEmptyNotePart(await readXml("word/endnotes.xml"), "endnote", "word/endnotes.xml");
  const settings: ImportedSettings = partNames.has("word/settings.xml")
    ? validateSettings(await readXml("word/settings.xml"))
    : { evenAndOddHeaders: false, trackRevisions: false, unrepresentedTabStop: false };
  let totalRelationships = 0;
  const readRelationships = async (partName: string): Promise<Relationship[]> => {
    const parsed = parseRelationships(
      await readXml(partName),
      partName,
      limits.maxRelationshipsPerPart,
    );
    if (totalRelationships + parsed.length > limits.maxTotalRelationships) {
      throw limitError("DOCX exceeds maxTotalRelationships", partName);
    }
    totalRelationships += parsed.length;
    return parsed;
  };
  const rootRelationships = await readRelationships("_rels/.rels");
  const officeDocuments = rootRelationships.filter(
    (relationship) => relationship.type === `${WORD_RELATIONSHIP_BASE}officeDocument`,
  );
  const officeDocument = officeDocuments[0];
  if (
    officeDocuments.length !== 1 ||
    !officeDocument ||
    officeDocument.partName !== "word/document.xml"
  ) {
    throw new DocxImportError(
      "invalid_package",
      "DOCX officeDocument must target word/document.xml",
      "_rels/.rels",
    );
  }

  const documentRelationships = partNames.has("word/_rels/document.xml.rels")
    ? await readRelationships("word/_rels/document.xml.rels")
    : [];
  const auxiliaryRelationships: Relationship[] = [];
  for (const partName of partNames) {
    if (
      !partName.endsWith(".rels") ||
      partName === "_rels/.rels" ||
      partName === "word/_rels/document.xml.rels"
    )
      continue;
    for (const relationship of await readRelationships(partName))
      auxiliaryRelationships.push(relationship);
  }
  const allRelationships = [
    ...rootRelationships,
    ...documentRelationships,
    ...auxiliaryRelationships,
  ];
  const opaqueRelationships = validateRelationships(allRelationships, opaqueParts);
  for (const relationship of allRelationships) {
    if (!partNames.has(relationship.partName)) {
      throw new DocxImportError(
        "invalid_package",
        "Relationship targets a missing package part",
        relationship.partName,
      );
    }
  }
  validateRelationshipCoverage(partNames, allRelationships);
  const relationshipById = new Map(
    documentRelationships.map((relationship) => [relationship.id, relationship]),
  );

  const themeRelationships = documentRelationships.filter(
    (relationship) => relationship.type === `${WORD_RELATIONSHIP_BASE}theme`,
  );
  const theme =
    themeRelationships.length === 1 && themeRelationships[0]
      ? themes.get(themeRelationships[0].partName)
      : undefined;
  const { styles, defaults: docDefaults } = partNames.has("word/styles.xml")
    ? parseStyles(await readXml("word/styles.xml"), limits, theme)
    : { styles: [] };
  const lists = partNames.has("word/numbering.xml")
    ? parseNumbering(await readXml("word/numbering.xml"), limits, theme)
    : [];
  const trackedChanges: ImportedTrackedChange[] = [];
  const mainContext: ParseContext = { budget, trackedChanges, idPrefix: "body", theme };
  const main = parseMainDocument(await readXml("word/document.xml"), mainContext, relationshipById);
  resolveSectionStoryInheritance(main.sections);

  const headers: ImportedHeaderFooter[] = [];
  const footers: ImportedHeaderFooter[] = [];
  const parsedStoryParts = new Set<string>();
  for (const relationship of documentRelationships) {
    const kind =
      relationship.type === `${WORD_RELATIONSHIP_BASE}header`
        ? "header"
        : relationship.type === `${WORD_RELATIONSHIP_BASE}footer`
          ? "footer"
          : undefined;
    if (!kind) continue;
    if (parsedStoryParts.has(relationship.partName)) continue;
    parsedStoryParts.add(relationship.partName);
    const root = await readXml(relationship.partName);
    requireLocalName(root, kind === "header" ? "hdr" : "ftr", relationship.partName);
    requireWordNamespace(root, relationship.partName);
    const context: ParseContext = {
      budget,
      trackedChanges,
      idPrefix: `${kind}:${relationship.partName}`,
      theme,
    };
    const blocks = parseBlockContainer(root, context);
    (kind === "header" ? headers : footers).push({ kind, partName: relationship.partName, blocks });
  }
  validateProjectedStories(
    main.sections,
    headers,
    footers,
    limits.maxProjectedStoryBlocks,
    limits.maxProjectedStoryCharacters,
  );

  const commentsExtended = partNames.has("word/commentsExtended.xml")
    ? parseCommentsExtended(await readXml("word/commentsExtended.xml"), limits.maxComments)
    : new Map<string, ExtendedComment>();
  const comments = partNames.has("word/comments.xml")
    ? parseComments(
        await readXml("word/comments.xml"),
        { budget, trackedChanges, idPrefix: "comment", theme },
        commentsExtended,
        limits.maxComments,
      )
    : [];
  if (commentsExtended.size > 0 && comments.length === 0) {
    throw new DocxImportError(
      "invalid_package",
      "commentsExtended.xml exists without comments.xml",
      "word/commentsExtended.xml",
    );
  }
  if (settings.unrepresentedTabStop && budget.hasTabCharacter) {
    throw new DocxImportError(
      "unsupported_feature",
      "Text with tabs and a custom default tab stop is not represented",
      "word/settings.xml",
    );
  }
  validateCommentReferences(main.blocks, headers, footers, comments);
  const rootCommentCount = comments.reduce(
    (count, comment) => count + Number(comment.parentId === undefined),
    0,
  );
  if (
    rootCommentCount > 0 &&
    rootCommentCount * (budget.blocks + comments.length) > limits.maxProjectedCommentWork
  ) {
    throw limitError("DOCX exceeds maxProjectedCommentWork", "word/comments.xml");
  }

  return {
    format: "docx",
    schemaVersion: 1,
    evenAndOddHeaders: settings.evenAndOddHeaders,
    trackRevisions: settings.trackRevisions,
    blocks: main.blocks,
    sections: main.sections,
    styles,
    ...(docDefaults ? { docDefaults } : {}),
    lists,
    headers,
    footers,
    comments,
    trackedChanges,
    opaqueContent: {
      parts: [...opaqueParts].sort(compareStrings),
      relationships: opaqueRelationships
        .map(({ sourcePart, type, partName }) => ({ sourcePart, type, targetPart: partName }))
        .sort(compareOpaqueRelationships),
      contentTypes: opaqueContentTypes.sort(compareOpaqueContentTypes),
    },
  };
}
