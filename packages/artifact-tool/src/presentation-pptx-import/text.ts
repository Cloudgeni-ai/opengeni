import type { PresentationTextStyle } from "../presentation";
import {
  type PptxXmlElement,
  pptxXmlAttribute,
  pptxXmlChild,
  pptxXmlChildren,
  pptxXmlDirectText,
} from "../presentation-pptx-xml";
import { type ImportContext, addUnsupported, consumeText } from "./context";
import { parseFill } from "./theme";
import { booleanAttribute, optionalNumber } from "./xml-values";

export function parseTextBody(
  context: ImportContext,
  body: PptxXmlElement | undefined,
  partName: string,
): { value: string; style: PresentationTextStyle } {
  if (!body) return { value: "", style: {} };
  const paragraphs: string[] = [];
  const styles: PresentationTextStyle[] = [];
  let paragraphAlignment: PresentationTextStyle["alignment"];
  for (const paragraph of pptxXmlChildren(body).filter((child) => child.localName === "p")) {
    const parts: string[] = [];
    // Each line counts as a character, so that repeated empty ones are bounded too.
    consumeText(context, 1, partName);
    const paragraphProperties = pptxXmlChild(paragraph, "pPr");
    const alignment = mapTextAlignment(pptxXmlAttribute(paragraphProperties, "algn"));
    if (alignment && !paragraphAlignment) paragraphAlignment = alignment;
    for (const child of pptxXmlChildren(paragraph)) {
      if (child.localName === "r" || child.localName === "fld") {
        const text = pptxXmlDirectText(pptxXmlChild(child, "t"));
        consumeText(context, text.length, partName);
        parts.push(text);
        const properties = pptxXmlChild(child, "rPr");
        if (properties) styles.push(parseTextStyle(context, properties, body));
      } else if (child.localName === "br") {
        consumeText(context, 1, partName);
        parts.push("\n");
      }
    }
    paragraphs.push(parts.join(""));
  }
  const value = paragraphs.join("\n");
  const firstStyle = styles[0] ?? {};
  if (styles.some((style) => JSON.stringify(style) !== JSON.stringify(firstStyle))) {
    addUnsupported(context, "theme", partName, "style-approximated");
  }
  const verticalAlignment = mapVerticalAlignment(
    pptxXmlAttribute(pptxXmlChild(body, "bodyPr"), "anchor"),
  );
  return {
    value,
    style: {
      ...firstStyle,
      ...(paragraphAlignment ? { alignment: paragraphAlignment } : {}),
      ...(verticalAlignment ? { verticalAlignment } : {}),
    },
  };
}

function parseTextStyle(
  context: ImportContext,
  properties: PptxXmlElement,
  body: PptxXmlElement,
): PresentationTextStyle {
  const size = optionalNumber(pptxXmlAttribute(properties, "sz"));
  const font = pptxXmlAttribute(pptxXmlChild(properties, "latin"), "typeface");
  const fill = parseFill(context, properties, undefined);
  const underline = pptxXmlAttribute(properties, "u");
  const verticalAlignment = mapVerticalAlignment(
    pptxXmlAttribute(pptxXmlChild(body, "bodyPr"), "anchor"),
  );
  return {
    ...(font && !font.startsWith("+") ? { fontFamily: font } : {}),
    ...(size !== undefined ? { fontSize: size / 75 } : {}),
    bold: booleanAttribute(properties, "b"),
    italic: booleanAttribute(properties, "i"),
    underline: underline !== undefined && underline !== "none",
    ...(fill && fill !== "none" ? { color: typeof fill === "string" ? fill : fill.color } : {}),
    ...(verticalAlignment ? { verticalAlignment } : {}),
  };
}

function mapTextAlignment(value: string | undefined): PresentationTextStyle["alignment"] {
  if (value === "ctr") return "center";
  if (value === "r") return "right";
  if (value === "just" || value === "justLow" || value === "dist") return "justify";
  return value === "l" ? "left" : undefined;
}

function mapVerticalAlignment(
  value: string | undefined,
): PresentationTextStyle["verticalAlignment"] {
  if (value === "ctr") return "middle";
  if (value === "b") return "bottom";
  return value === "t" ? "top" : undefined;
}
