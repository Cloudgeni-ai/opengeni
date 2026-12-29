import { booleanValue, numberAttribute, valueOf } from "./attribute-values";
import { type Relationship, limitError } from "./context";
import {
  DocxImportError,
  type ImportedBlock,
  type ImportedHeaderFooter,
  type ImportedSection,
  type ImportedSectionReference,
} from "./contract";
import { WORD_RELATIONSHIP_BASE } from "./package";
import {
  assertAllowedAttributes,
  assertAllowedContentChildren,
  assertAllowedPropertyChildren,
} from "./unsupported";
import { stripUndefined, twipsToPt } from "./values";
import { type XmlElement, attribute, children, firstChild, requiredPrefixedAttribute } from "./xml";

export function parseSection(
  element: XmlElement,
  startBlockIndex: number,
  endBlockIndex: number,
  relationships: ReadonlyMap<string, Relationship>,
): ImportedSection {
  assertAllowedAttributes(element, new Set(["rsidR", "rsidRPr", "rsidSect"]), "section properties");
  assertAllowedPropertyChildren(
    element,
    new Set([
      "headerReference",
      "footerReference",
      "type",
      "pgSz",
      "pgMar",
      "pgNumType",
      "cols",
      "titlePg",
      "docGrid",
    ]),
    "section properties",
  );
  for (const singleton of [
    "type",
    "pgSz",
    "pgMar",
    "pgNumType",
    "cols",
    "titlePg",
    "docGrid",
  ] as const) {
    if (children(element, singleton).length > 1) {
      throw new DocxImportError(
        "invalid_package",
        `Section repeats ${singleton}`,
        "word/document.xml",
      );
    }
  }
  const pageSize = firstChild(element, "pgSz");
  const margins = firstChild(element, "pgMar");
  assertAllowedAttributes(pageSize, new Set(["w", "h", "orient", "code"]), "section page size");
  assertAllowedAttributes(
    margins,
    new Set(["top", "right", "bottom", "left", "header", "footer", "gutter"]),
    "section page margins",
  );
  assertAllowedContentChildren(pageSize, new Set(), "section page size");
  assertAllowedContentChildren(margins, new Set(), "section page margins");
  if (
    pageSize &&
    (attribute(pageSize, "w") === undefined || attribute(pageSize, "h") === undefined)
  ) {
    throw new DocxImportError(
      "invalid_package",
      "Section page size is incomplete",
      "word/document.xml",
    );
  }
  if (
    margins &&
    ["top", "right", "bottom", "left", "header", "footer", "gutter"].some(
      (name) => attribute(margins, name) === undefined,
    )
  ) {
    throw new DocxImportError(
      "invalid_package",
      "Section page margins are incomplete",
      "word/document.xml",
    );
  }
  const pageNumbering = firstChild(element, "pgNumType");
  assertAllowedAttributes(pageNumbering, new Set(), "section page numbering");
  assertAllowedContentChildren(pageNumbering, new Set(), "section page numbering");
  // Word states the gap between columns even for ordinary one-column text,
  // where the gap has no effect. Real columns are not represented.
  const columns = firstChild(element, "cols");
  assertAllowedAttributes(columns, new Set(["space", "num", "equalWidth"]), "section columns");
  assertAllowedContentChildren(columns, new Set(), "section columns");
  if ((numberAttribute(columns, "num") ?? 1) !== 1) {
    throw new DocxImportError(
      "unsupported_feature",
      "Multi-column sections are not represented",
      "word/document.xml",
    );
  }
  numberAttribute(columns, "space");
  const documentGrid = firstChild(element, "docGrid");
  assertAllowedAttributes(
    documentGrid,
    new Set(["type", "linePitch", "charSpace"]),
    "section document grid",
  );
  assertAllowedContentChildren(documentGrid, new Set(), "section document grid");
  const gridType = attribute(documentGrid, "type");
  if (gridType !== undefined && gridType !== "default") {
    throw new DocxImportError(
      "unsupported_feature",
      `Document grid type ${gridType} is not represented`,
      "word/document.xml",
    );
  }
  numberAttribute(documentGrid, "linePitch");
  numberAttribute(documentGrid, "charSpace");
  const sectionTypeElement = firstChild(element, "type");
  const titlePageElement = firstChild(element, "titlePg");
  assertAllowedAttributes(sectionTypeElement, new Set(["val"]), "section break type");
  assertAllowedAttributes(titlePageElement, new Set(["val"]), "section title-page setting");
  assertAllowedContentChildren(sectionTypeElement, new Set(), "section break type");
  assertAllowedContentChildren(titlePageElement, new Set(), "section title-page setting");
  const orientation = attribute(pageSize, "orient");
  if (orientation !== undefined && orientation !== "portrait" && orientation !== "landscape") {
    throw new DocxImportError(
      "invalid_package",
      "Section page orientation is invalid",
      "word/document.xml",
    );
  }
  const sectionType = valueOf(sectionTypeElement);
  if (
    sectionType !== undefined &&
    !new Set(["nextPage", "nextColumn", "continuous", "evenPage", "oddPage"]).has(sectionType)
  ) {
    throw new DocxImportError(
      "invalid_package",
      "Section break type is invalid",
      "word/document.xml",
    );
  }
  const references = (kind: "header" | "footer"): ImportedSectionReference[] =>
    children(element, `${kind}Reference`).map((reference) => {
      assertAllowedAttributes(reference, new Set(["r:id", "type"]), `${kind} reference`);
      assertAllowedContentChildren(reference, new Set(), `${kind} reference`);
      const relationshipId = requiredPrefixedAttribute(reference, "r", "id", "word/document.xml");
      const relationship = relationships.get(relationshipId);
      if (!relationship || relationship.type !== `${WORD_RELATIONSHIP_BASE}${kind}`) {
        throw new DocxImportError(
          "invalid_package",
          `Section references a missing ${kind}`,
          "word/document.xml",
        );
      }
      const referenceKind = attribute(reference, "type") ?? "default";
      if (referenceKind !== "default" && referenceKind !== "first" && referenceKind !== "even") {
        throw new DocxImportError(
          "invalid_package",
          `Invalid ${kind} reference kind`,
          "word/document.xml",
        );
      }
      return {
        kind: referenceKind,
        relationshipId,
        partName: relationship.partName,
      };
    });
  const headers = references("header");
  const footers = references("footer");
  for (const storyReferences of [headers, footers]) {
    const kinds = new Set<string>();
    for (const reference of storyReferences) {
      if (kinds.has(reference.kind))
        throw new DocxImportError(
          "invalid_package",
          "Section repeats a header/footer reference kind",
          "word/document.xml",
        );
      kinds.add(reference.kind);
    }
  }
  return stripUndefined({
    startBlockIndex,
    endBlockIndex,
    type: sectionType,
    titlePage: booleanValue(titlePageElement, false),
    page: {
      widthPt: numberAttribute(pageSize, "w", twipsToPt) ?? 612,
      heightPt: numberAttribute(pageSize, "h", twipsToPt) ?? 792,
      ...(orientation !== undefined ? { orientation } : {}),
      marginTopPt: numberAttribute(margins, "top", twipsToPt) ?? 72,
      marginRightPt: numberAttribute(margins, "right", twipsToPt) ?? 72,
      marginBottomPt: numberAttribute(margins, "bottom", twipsToPt) ?? 72,
      marginLeftPt: numberAttribute(margins, "left", twipsToPt) ?? 72,
      headerPt: numberAttribute(margins, "header", twipsToPt) ?? 36,
      footerPt: numberAttribute(margins, "footer", twipsToPt) ?? 36,
      gutterPt: numberAttribute(margins, "gutter", twipsToPt) ?? 0,
    },
    headers,
    footers,
  });
}

export function defaultSection(startBlockIndex: number, endBlockIndex: number): ImportedSection {
  return {
    startBlockIndex,
    endBlockIndex,
    titlePage: false,
    page: {
      widthPt: 612,
      heightPt: 792,
      marginTopPt: 72,
      marginRightPt: 72,
      marginBottomPt: 72,
      marginLeftPt: 72,
      headerPt: 36,
      footerPt: 36,
      gutterPt: 0,
    },
    headers: [],
    footers: [],
  };
}

export function resolveSectionStoryInheritance(sections: ImportedSection[]): void {
  for (let index = 1; index < sections.length; index += 1) {
    const previous = sections[index - 1];
    const current = sections[index];
    if (!previous || !current) continue;
    for (const key of ["headers", "footers"] as const) {
      const present = new Set(current[key].map((reference) => reference.kind));
      for (const inherited of previous[key]) {
        if (!present.has(inherited.kind)) current[key].push({ ...inherited });
      }
    }
  }
}

export function validateProjectedStories(
  sections: readonly ImportedSection[],
  headers: readonly ImportedHeaderFooter[],
  footers: readonly ImportedHeaderFooter[],
  maximumBlocks: number,
  maximumCharacters: number,
): void {
  const costByPart = new Map<string, { blocks: number; characters: number }>();
  for (const story of [...headers, ...footers]) {
    costByPart.set(story.partName, measureBlockTree(story.blocks));
  }
  let projectedBlocks = 0;
  let projectedCharacters = 0;
  for (const section of sections) {
    for (const reference of [...section.headers, ...section.footers]) {
      const storyCost = costByPart.get(reference.partName);
      if (storyCost === undefined) {
        throw new DocxImportError(
          "invalid_package",
          "Section references an unparsed header or footer",
          reference.partName,
        );
      }
      projectedBlocks += storyCost.blocks;
      projectedCharacters += storyCost.characters;
      if (projectedBlocks > maximumBlocks)
        throw limitError("DOCX exceeds maxProjectedStoryBlocks", reference.partName);
      if (projectedCharacters > maximumCharacters) {
        throw limitError("DOCX exceeds maxProjectedStoryCharacters", reference.partName);
      }
    }
  }
}

function measureBlockTree(blocks: readonly ImportedBlock[]): {
  blocks: number;
  characters: number;
} {
  let count = 0;
  let characters = 0;
  const stack = [...blocks];
  while (stack.length > 0) {
    const block = stack.pop();
    if (!block) continue;
    count += 1;
    if (block.kind === "paragraph") {
      for (const inline of block.inlines)
        if (inline.kind === "run") characters += inline.text.length;
    } else if (block.kind === "table") {
      for (const row of block.rows)
        for (const cell of row.cells) {
          for (const child of cell.blocks) stack.push(child);
        }
    }
  }
  return { blocks: count, characters };
}
