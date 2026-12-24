import { booleanValue, integerValue, numberAttribute, valueOf } from "./attribute-values";
import { type ImportBudget, type ParseContext, type Relationship, limitError } from "./context";
import {
  DocxImportError,
  type ImportedBlock,
  type ImportedInline,
  type ImportedPageBreak,
  type ImportedParagraph,
  type ImportedRun,
  type ImportedSection,
  type ImportedTable,
  type ImportedTableCell,
  type ImportedTableRow,
  type ImportedTrackedChange,
} from "./contract";
import { parseParagraphProperties, parseRunProperties } from "./properties";
import { defaultSection, parseSection } from "./sections";
import {
  parseBoxMeasures,
  parseMeasure,
  parseTableBorders,
  parseTableLayout,
  validateShading,
} from "./table-properties";
import {
  NON_CONTENT_MARKERS,
  assertAllowedAttributes,
  assertAllowedContentChildren,
  assertAllowedPropertyChildren,
  rejectUnsupportedContent,
  unsupportedElement,
} from "./unsupported";
import { hasRunFormatting, stripUndefined, twipsToPt } from "./values";
import {
  type XmlElement,
  assertUniqueChildNames,
  attribute,
  children,
  elementChildren,
  firstChild,
  onlyElement,
  requireLocalName,
  requireWordNamespace,
  requiredAttribute,
  singletonChild,
  textContent,
} from "./xml";

export function parseMainDocument(
  root: XmlElement,
  context: ParseContext,
  relationships: ReadonlyMap<string, Relationship>,
): { blocks: ImportedBlock[]; sections: ImportedSection[] } {
  requireLocalName(root, "document", "word/document.xml");
  rejectUnsupportedContent(root, "word/document.xml");
  requireWordNamespace(root, "word/document.xml");
  const body = onlyElement(root, "body", "word/document.xml");
  const blocks: ImportedBlock[] = [];
  const sections: ImportedSection[] = [];
  let sectionStart = 0;
  const addSection = (section: ImportedSection): void => {
    if (sections.length >= context.budget.limits.maxSections) {
      throw limitError("DOCX exceeds maxSections", "word/document.xml");
    }
    sections.push(section);
  };
  for (const child of elementChildren(body)) {
    if (child.localName === "p") {
      const sectionProperties = firstChild(firstChild(child, "pPr"), "sectPr");
      if (!sectionProperties || !isPureSectionBoundaryParagraph(child)) {
        blocks.push(parseParagraph(child, context));
      }
      if (sectionProperties) {
        addSection(parseSection(sectionProperties, sectionStart, blocks.length, relationships));
        sectionStart = blocks.length;
      }
    } else if (child.localName === "tbl") blocks.push(parseTable(child, context));
    else if (child.localName === "sectPr") {
      addSection(parseSection(child, sectionStart, blocks.length, relationships));
      sectionStart = blocks.length;
    } else if (!NON_CONTENT_MARKERS.has(child.localName)) {
      throw unsupportedElement(child, "word/document.xml");
    }
  }
  if (sections.length === 0 || sectionStart < blocks.length) {
    addSection(defaultSection(sectionStart, blocks.length));
  }
  return { blocks, sections };
}

export function parseBlockContainer(root: XmlElement, context: ParseContext): ImportedBlock[] {
  rejectUnsupportedContent(root, context.idPrefix);
  const blocks: ImportedBlock[] = [];
  for (const child of elementChildren(root)) {
    if (child.localName === "p") blocks.push(parseParagraph(child, context));
    else if (child.localName === "tbl") blocks.push(parseTable(child, context));
    else if (!NON_CONTENT_MARKERS.has(child.localName))
      throw unsupportedElement(child, context.idPrefix);
  }
  return blocks;
}

function parseParagraph(element: XmlElement, context: ParseContext): ImportedParagraph {
  consumeBlock(context.budget);
  const id = `${context.idPrefix}:p${context.budget.nextBlockId++}`;
  const properties = singletonChild(element, "pPr", "paragraph");
  const styleId = valueOf(firstChild(properties, "pStyle"));
  const paragraph: ImportedParagraph = {
    kind: "paragraph",
    id,
    ...(styleId !== undefined ? { styleId } : {}),
    style: parseParagraphProperties(properties),
    inlines: [],
    commentAnchors: [],
  };
  const firstTrackedChange = context.trackedChanges.length;
  let textOffset = 0;
  const addRun = (run: ImportedRun | ImportedPageBreak): void => {
    paragraph.inlines.push(run);
    if (run.kind === "run") {
      textOffset += run.text.length;
      consumeText(context.budget, run.text.length);
      if (run.text.includes("\t")) context.budget.hasTabCharacter = true;
    }
  };
  const parseChildren = (parent: XmlElement, change?: ChangeMetadata): void => {
    for (const child of elementChildren(parent)) {
      if (child.localName === "pPr") continue;
      if (child.localName === "r") {
        const paragraphOffset = textOffset;
        const parsed = parseRun(child, context, change, (commentId, runOffset) => {
          paragraph.commentAnchors.push({
            commentId,
            kind: "reference",
            textOffset: paragraphOffset + runOffset,
          });
        });
        for (const inline of parsed) addRun(inline);
      } else if (child.localName === "ins" || child.localName === "del") {
        if (change)
          throw new DocxImportError(
            "invalid_package",
            "Tracked changes cannot be nested",
            context.idPrefix,
          );
        const changeStart = paragraph.inlines.length;
        const changeTextStart = textOffset;
        const author = attribute(child, "author");
        const createdAt = attribute(child, "date");
        const metadata: ChangeMetadata = {
          id: requiredAttribute(child, "id", context.idPrefix),
          kind: child.localName === "ins" ? "insert" : "delete",
          ...(author !== undefined ? { author } : {}),
          ...(createdAt !== undefined ? { createdAt } : {}),
        };
        parseChildren(child, metadata);
        context.trackedChanges.push({
          id: metadata.id,
          kind: metadata.kind,
          ...(metadata.author !== undefined ? { author: metadata.author } : {}),
          ...(metadata.createdAt !== undefined ? { createdAt: metadata.createdAt } : {}),
          blockId: id,
          startInlineIndex: changeStart,
          endInlineIndex: paragraph.inlines.length,
          startTextOffset: changeTextStart,
          endTextOffset: textOffset,
        });
      } else if (child.localName === "commentRangeStart" || child.localName === "commentRangeEnd") {
        paragraph.commentAnchors.push({
          commentId: requiredAttribute(child, "id", context.idPrefix),
          kind: child.localName === "commentRangeStart" ? "start" : "end",
          textOffset,
        });
      } else if (child.localName === "commentReference") {
        paragraph.commentAnchors.push({
          commentId: requiredAttribute(child, "id", context.idPrefix),
          kind: "reference",
          textOffset,
        });
      } else if (!NON_CONTENT_MARKERS.has(child.localName))
        throw unsupportedElement(child, context.idPrefix);
    }
  };
  parseChildren(element);
  validateScalarBoundaries(paragraph, context.trackedChanges, firstTrackedChange, context.idPrefix);
  return stripUndefined(paragraph);
}

function isPureSectionBoundaryParagraph(element: XmlElement): boolean {
  const paragraphChildren = elementChildren(element);
  if (paragraphChildren.length !== 1 || paragraphChildren[0]?.localName !== "pPr") return false;
  const propertyChildren = elementChildren(paragraphChildren[0]);
  return propertyChildren.length === 1 && propertyChildren[0]?.localName === "sectPr";
}

function validateScalarBoundaries(
  paragraph: ImportedParagraph,
  trackedChanges: readonly ImportedTrackedChange[],
  firstTrackedChange: number,
  partName: string,
): void {
  const chunks: string[] = [];
  for (const inline of paragraph.inlines) if (inline.kind === "run") chunks.push(inline.text);
  const text = chunks.join("");
  const validate = (offset: number, label: string): void => {
    if (!Number.isInteger(offset) || offset < 0 || offset > text.length) {
      throw new DocxImportError("invalid_package", `${label} is outside its paragraph`, partName);
    }
    const before = offset > 0 ? text.charCodeAt(offset - 1) : 0;
    const after = offset < text.length ? text.charCodeAt(offset) : 0;
    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
      throw new DocxImportError(
        "invalid_package",
        `${label} splits a Unicode scalar value`,
        partName,
      );
    }
  };
  for (const anchor of paragraph.commentAnchors) validate(anchor.textOffset, "Comment anchor");
  for (let index = firstTrackedChange; index < trackedChanges.length; index += 1) {
    const change = trackedChanges[index];
    if (!change || change.blockId !== paragraph.id) continue;
    validate(change.startTextOffset, "Tracked-change start");
    validate(change.endTextOffset, "Tracked-change end");
  }
}

type ChangeMetadata = {
  id: string;
  kind: "insert" | "delete";
  author?: string;
  createdAt?: string;
};

function parseRun(
  element: XmlElement,
  context: ParseContext,
  change?: ChangeMetadata,
  onCommentReference?: (commentId: string, textOffset: number) => void,
): ImportedInline[] {
  const properties = singletonChild(element, "rPr", "run");
  const styleId = valueOf(firstChild(properties, "rStyle"));
  const style = parseRunProperties(properties, context.theme);
  const styled = styleId !== undefined || hasRunFormatting(style);
  const inlines: ImportedInline[] = [];
  let text = "";
  let emittedTextLength = 0;
  let hasCommentReference = false;
  const flush = (): void => {
    if (text.length === 0) return;
    inlines.push(
      stripUndefined({
        kind: "run" as const,
        text,
        styleId,
        style,
        changeId: change?.id,
      }),
    );
    emittedTextLength += text.length;
    text = "";
  };
  for (const child of elementChildren(element)) {
    if (child.localName === "rPr") continue;
    if (child.localName === "t" || child.localName === "delText") text += textContent(child);
    else if (child.localName === "tab") text += "\t";
    else if (child.localName === "cr") text += "\n";
    else if (child.localName === "noBreakHyphen") text += "\u2011";
    else if (child.localName === "softHyphen") text += "\u00ad";
    else if (child.localName === "br") {
      assertAllowedAttributes(child, new Set(["type"]), "run break");
      assertAllowedContentChildren(child, new Set(), "run break");
      const type = attribute(child, "type") ?? "textWrapping";
      if (type === "page") {
        flush();
        inlines.push({ kind: "pageBreak" });
      } else if (type === "textWrapping") text += "\n";
      else throw new DocxImportError("unsupported_feature", `Unsupported break type: ${type}`);
    } else if (child.localName === "commentReference") {
      hasCommentReference = true;
      const commentId = requiredAttribute(child, "id", "word/document.xml");
      onCommentReference?.(commentId, emittedTextLength + text.length);
    } else if (
      child.localName !== "lastRenderedPageBreak" &&
      !NON_CONTENT_MARKERS.has(child.localName)
    ) {
      throw unsupportedElement(child, "word/document.xml");
    }
  }
  flush();
  if (emittedTextLength === 0 && styled && (hasCommentReference || inlines.length > 0)) {
    throw new DocxImportError(
      "unsupported_feature",
      "Formatting on a non-text run cannot be represented without changing marker behavior",
      "word/document.xml",
    );
  }
  // Empty text runs are meaningful insertion-point style carriers in Word and
  // are represented exactly by DocumentTextRun. Keep one inline rather than
  // flattening the style or silently changing where subsequent typing lands.
  if (emittedTextLength === 0 && inlines.length === 0 && !hasCommentReference) {
    inlines.push(
      stripUndefined({
        kind: "run" as const,
        text: "",
        styleId,
        style,
        changeId: change?.id,
      }),
    );
  }
  return inlines;
}

function parseTable(element: XmlElement, context: ParseContext): ImportedTable {
  consumeBlock(context.budget);
  assertAllowedContentChildren(element, new Set(["tblPr", "tblGrid", "tr"]), "table");
  const id = `${context.idPrefix}:tbl${context.budget.nextBlockId++}`;
  const properties = singletonChild(element, "tblPr", "table");
  assertAllowedPropertyChildren(
    properties,
    new Set(["tblStyle", "tblW", "tblInd", "jc", "tblLayout", "tblCellMar", "tblBorders"]),
    "table properties",
  );
  assertUniqueChildNames(properties, "table properties");
  assertAllowedAttributes(firstChild(properties, "tblStyle"), new Set(["val"]), "table style");
  assertAllowedAttributes(firstChild(properties, "jc"), new Set(["val"]), "table alignment");
  const grid = singletonChild(element, "tblGrid", "table");
  assertAllowedContentChildren(grid, new Set(["gridCol"]), "table grid");
  assertAllowedAttributes(grid, new Set(), "table grid");
  for (const column of children(grid, "gridCol")) {
    assertAllowedAttributes(column, new Set(["w"]), "table grid column");
    assertAllowedContentChildren(column, new Set(), "table grid column");
  }
  const rows: ImportedTableRow[] = [];
  for (const rowElement of children(element, "tr")) {
    assertAllowedContentChildren(rowElement, new Set(["trPr", "tc"]), "table row");
    const rowProperties = singletonChild(rowElement, "trPr", "table row");
    assertAllowedPropertyChildren(
      rowProperties,
      new Set(["tblHeader", "cantSplit", "trHeight"]),
      "table row properties",
    );
    assertUniqueChildNames(rowProperties, "table row properties");
    assertAllowedAttributes(rowProperties, new Set(), "table row properties");
    assertAllowedAttributes(
      firstChild(rowProperties, "tblHeader"),
      new Set(["val"]),
      "table header-row setting",
    );
    assertAllowedAttributes(
      firstChild(rowProperties, "cantSplit"),
      new Set(["val"]),
      "table row-splitting setting",
    );
    assertAllowedAttributes(
      firstChild(rowProperties, "trHeight"),
      new Set(["val", "hRule"]),
      "table row height",
    );
    const cells: ImportedTableCell[] = [];
    for (const cellElement of children(rowElement, "tc")) {
      assertAllowedContentChildren(cellElement, new Set(["tcPr", "p", "tbl"]), "table cell");
      const cellProperties = singletonChild(cellElement, "tcPr", "table cell");
      assertAllowedPropertyChildren(
        cellProperties,
        new Set(["tcW", "tcMar", "gridSpan", "vMerge", "vAlign", "shd"]),
        "table cell properties",
      );
      assertUniqueChildNames(cellProperties, "table cell properties");
      assertAllowedAttributes(cellProperties, new Set(), "table cell properties");
      for (const name of ["gridSpan", "vMerge", "vAlign"] as const) {
        assertAllowedAttributes(
          firstChild(cellProperties, name),
          new Set(["val"]),
          `table cell ${name}`,
        );
      }
      const verticalMergeElement = firstChild(cellProperties, "vMerge");
      const verticalMergeValue = verticalMergeElement
        ? (valueOf(verticalMergeElement) ?? "continue")
        : undefined;
      if (
        verticalMergeValue !== undefined &&
        verticalMergeValue !== "restart" &&
        verticalMergeValue !== "continue"
      ) {
        throw new DocxImportError(
          "invalid_package",
          `Invalid vertical merge value: ${verticalMergeValue}`,
          context.idPrefix,
        );
      }
      const columnSpan = integerValue(firstChild(cellProperties, "gridSpan"), 1);
      if (columnSpan < 1)
        throw new DocxImportError(
          "invalid_package",
          "Table gridSpan must be positive",
          context.idPrefix,
        );
      const blocks: ImportedBlock[] = [];
      for (const block of elementChildren(cellElement)) {
        if (block.localName === "tcPr") continue;
        if (block.localName === "p") blocks.push(parseParagraph(block, context));
        else if (block.localName === "tbl") blocks.push(parseTable(block, context));
        else if (!NON_CONTENT_MARKERS.has(block.localName))
          throw unsupportedElement(block, context.idPrefix);
      }
      const shading = firstChild(cellProperties, "shd");
      validateShading(shading, context.idPrefix);
      cells.push(
        stripUndefined({
          width: parseMeasure(firstChild(cellProperties, "tcW")),
          margins: parseBoxMeasures(firstChild(cellProperties, "tcMar"), "table cell margins"),
          columnSpan,
          verticalMerge:
            verticalMergeValue === undefined
              ? undefined
              : verticalMergeValue === "restart"
                ? ("restart" as const)
                : ("continue" as const),
          verticalAlignment: valueOf(firstChild(cellProperties, "vAlign")),
          fill: attribute(shading, "fill"),
          blocks,
        }),
      );
    }
    const height = firstChild(rowProperties, "trHeight");
    const heightRule = attribute(height, "hRule");
    if (
      heightRule !== undefined &&
      heightRule !== "auto" &&
      heightRule !== "atLeast" &&
      heightRule !== "exact"
    ) {
      throw new DocxImportError(
        "invalid_package",
        `Invalid table row height rule: ${heightRule}`,
        context.idPrefix,
      );
    }
    rows.push(
      stripUndefined({
        header: booleanValue(firstChild(rowProperties, "tblHeader"), false),
        cannotSplit: booleanValue(firstChild(rowProperties, "cantSplit"), false),
        heightPt: numberAttribute(height, "val", twipsToPt),
        heightRule,
        cells,
      }),
    );
  }
  return stripUndefined({
    kind: "table" as const,
    id,
    styleId: valueOf(firstChild(properties, "tblStyle")),
    width: parseMeasure(firstChild(properties, "tblW")),
    indent: parseMeasure(firstChild(properties, "tblInd")),
    alignment: valueOf(firstChild(properties, "jc")),
    layout: parseTableLayout(firstChild(properties, "tblLayout")),
    cellMargins: parseBoxMeasures(firstChild(properties, "tblCellMar"), "table cell margins"),
    borders: parseTableBorders(firstChild(properties, "tblBorders"), context.idPrefix),
    gridColumnWidthsPt: children(grid, "gridCol").map(
      (column) => numberAttribute(column, "w", twipsToPt) ?? 0,
    ),
    rows,
  });
}

function consumeBlock(budget: ImportBudget): void {
  budget.blocks += 1;
  if (budget.blocks > budget.limits.maxBlocks) throw limitError("DOCX exceeds maxBlocks");
}

function consumeText(budget: ImportBudget, characters: number): void {
  budget.textCharacters += characters;
  if (budget.textCharacters > budget.limits.maxTextCharacters)
    throw limitError("DOCX exceeds maxTextCharacters");
}
