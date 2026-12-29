import {
  pptxXmlAttribute,
  pptxXmlChild,
  pptxXmlChildren,
  pptxXmlDescendants,
} from "../presentation-pptx-xml";
import type { ImportContext } from "./context";
import { readSharedXml } from "./package";
import { parseTextBody } from "./text";
import { PRESENTATION_NAMESPACE, requireRoot, requiredChild } from "./xml-values";

export function parseNotes(context: ImportContext, partName: string): string {
  const root = readSharedXml(context, partName);
  requireRoot(root, "notes", PRESENTATION_NAMESPACE, partName);
  const common = requiredChild(root, "cSld", partName);
  const tree = requiredChild(common, "spTree", partName);
  const paragraphs: string[] = [];
  for (const shape of pptxXmlChildren(tree).filter((child) => child.localName === "sp")) {
    const placeholder = pptxXmlDescendants(shape, "ph")[0];
    const type = pptxXmlAttribute(placeholder, "type");
    if (type !== "body") continue;
    const text = parseTextBody(context, pptxXmlChild(shape, "txBody"), partName).value;
    if (text.length > 0) paragraphs.push(text);
  }
  return paragraphs.join("\n");
}
