import { DocxImportError } from "./contract";
import { type XmlElement, elementChildren } from "./xml";

/** A reason can quote a name from the file, and is kept for every unused definition. */
const MAX_REASON_CHARACTERS = 300;

/**
 * Runs a parse of a definition that the document may never use. Unsupported
 * formatting is returned as a reason; every other failure still throws.
 */
export function parseOrReason<Value>(
  parse: () => Value,
): { value: Value; reason?: undefined } | { value?: undefined; reason: string } {
  try {
    return { value: parse() };
  } catch (error) {
    if (error instanceof DocxImportError && error.code === "unsupported_feature")
      return { reason: error.message.slice(0, MAX_REASON_CHARACTERS) };
    throw error;
  }
}

export function assertAllowedPropertyChildren(
  element: XmlElement | undefined,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const child of elementChildren(element)) {
    if (!allowed.has(child.localName)) {
      throw new DocxImportError(
        "unsupported_feature",
        `Unsupported ${label}: ${child.name}`,
        label,
      );
    }
  }
}

export function assertAllowedContentChildren(
  element: XmlElement | undefined,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const child of elementChildren(element)) {
    if (!allowed.has(child.localName) && !NON_CONTENT_MARKERS.has(child.localName)) {
      throw new DocxImportError(
        "unsupported_feature",
        `Unsupported ${label} content: ${child.name}`,
        label,
      );
    }
  }
}

export function assertAllowedAttributes(
  element: XmlElement | undefined,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  if (!element) return;
  for (const name of element.attributes.keys()) {
    if (name === "xmlns" || name.startsWith("xmlns:")) continue;
    const permitted = allowed.has(name) || (name.startsWith("w:") && allowed.has(name.slice(2)));
    if (!permitted) {
      throw new DocxImportError(
        "unsupported_feature",
        `Unsupported ${label} attribute: ${name}`,
        label,
      );
    }
  }
}

const UNSUPPORTED_CONTENT = new Map<string, string>([
  ["drawing", "drawings and images"],
  ["pict", "VML drawings and images"],
  ["object", "embedded objects"],
  ["oleObject", "OLE objects"],
  ["altChunk", "altChunk content"],
  ["hyperlink", "hyperlinks"],
  ["fldSimple", "fields"],
  ["fldChar", "fields"],
  ["instrText", "fields"],
  ["footnoteReference", "footnotes"],
  ["endnoteReference", "endnotes"],
  ["sdt", "content controls"],
  ["customXml", "custom XML content"],
  ["smartTag", "smart tags"],
  ["oMath", "equations"],
  ["oMathPara", "equations"],
  ["sym", "symbol-font characters"],
  ["ruby", "ruby annotations"],
  ["subDoc", "subdocuments"],
  ["txbxContent", "text boxes"],
  ["AlternateContent", "alternate content"],
  ["moveFrom", "tracked moves"],
  ["moveTo", "tracked moves"],
  ["pPrChange", "paragraph-property revisions"],
  ["rPrChange", "run-property revisions"],
  ["tblPrChange", "table-property revisions"],
  ["tblGridChange", "table-grid revisions"],
  ["trPrChange", "table-row-property revisions"],
  ["tcPrChange", "table-cell-property revisions"],
  ["sectPrChange", "section-property revisions"],
  ["numberingChange", "numbering-property revisions"],
  ["cellIns", "table-cell insertion revisions"],
  ["cellDel", "table-cell deletion revisions"],
  ["cellMerge", "table-cell merge revisions"],
  ["background", "document backgrounds"],
]);

export function rejectUnsupportedContent(root: XmlElement, partName: string): void {
  const stack = [root];
  while (stack.length > 0) {
    const element = stack.pop();
    if (!element) break;
    const feature = UNSUPPORTED_CONTENT.get(element.localName);
    if (feature)
      throw new DocxImportError(
        "unsupported_feature",
        `DOCX ${feature} are not yet supported`,
        partName,
      );
    for (const child of elementChildren(element)) stack.push(child);
  }
}

export const NON_CONTENT_MARKERS = new Set([
  "bookmarkStart",
  "bookmarkEnd",
  "proofErr",
  "permStart",
  "permEnd",
  "commentReference",
  "lastRenderedPageBreak",
]);

export function unsupportedElement(element: XmlElement, partName: string): DocxImportError {
  return new DocxImportError(
    "unsupported_feature",
    `Unsupported content element: ${element.name}`,
    partName,
  );
}
