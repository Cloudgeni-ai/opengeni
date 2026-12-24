import type { PresentationFill, PresentationLine } from "../presentation";
import {
  type PptxXmlElement,
  pptxXmlAttribute,
  pptxXmlChild,
  pptxXmlChildren,
  pptxXmlDescendants,
} from "../presentation-pptx-xml";
import { type ImportContext, addUnsupported } from "./context";
import { DRAWING_NAMESPACE, EMU_PER_PIXEL, optionalNumber, requireRoot } from "./xml-values";

export function parseBackground(context: ImportContext, common: PptxXmlElement): PresentationFill {
  const background = pptxXmlChild(common, "bg");
  if (!background) return "white";
  const properties = pptxXmlChild(background, "bgPr");
  if (properties) return parseFill(context, properties, "white") ?? "white";
  const reference = pptxXmlChild(background, "bgRef");
  const scheme = pptxXmlAttribute(pptxXmlChild(reference, "schemeClr"), "val");
  return scheme ? (context.themeColors.get(scheme) ?? "white") : "white";
}

export function parseFill(
  context: ImportContext,
  parent: PptxXmlElement | undefined,
  fallback: PresentationFill | undefined,
): PresentationFill | undefined {
  if (!parent) return fallback;
  if (pptxXmlChild(parent, "noFill")) return "none";
  const solid = pptxXmlChild(parent, "solidFill");
  if (!solid) return fallback;
  const srgb = pptxXmlChild(solid, "srgbClr");
  const scheme = pptxXmlChild(solid, "schemeClr");
  const system = pptxXmlChild(solid, "sysClr");
  const alpha = optionalNumber(
    pptxXmlAttribute(pptxXmlChild(srgb ?? scheme ?? system, "alpha"), "val"),
  );
  if (alpha === 0) return "none";
  const srgbValue = pptxXmlAttribute(srgb, "val");
  if (srgbValue && /^[0-9A-Fa-f]{6}$/.test(srgbValue)) return `#${srgbValue.toLowerCase()}`;
  const schemeValue = pptxXmlAttribute(scheme, "val");
  if (schemeValue) return context.themeColors.get(schemeValue) ?? fallback ?? "#000000";
  const systemValue = pptxXmlAttribute(system, "lastClr");
  if (systemValue && /^[0-9A-Fa-f]{6}$/.test(systemValue)) return `#${systemValue.toLowerCase()}`;
  return fallback;
}

export function parseLine(
  context: ImportContext,
  line: PptxXmlElement | undefined,
  partName: string,
): PresentationLine {
  if (!line) return { style: "none", fill: "none", width: 0 };
  const width = optionalNumber(pptxXmlAttribute(line, "w"));
  const dash = pptxXmlAttribute(pptxXmlChild(line, "prstDash"), "val");
  const style =
    dash === "dot" || dash === "sysDot" ? "dot" : dash && dash !== "solid" ? "dash" : "solid";
  if (dash && !["solid", "dot", "sysDot", "dash", "sysDash", "lgDash"].includes(dash)) {
    addUnsupported(context, "theme", partName, "style-approximated");
  }
  const fill = parseFill(context, line, "#000000") ?? "#000000";
  return fill === "none"
    ? { style: "none", fill: "none", width: 0 }
    : { style, fill, width: width === undefined ? 1 : width / EMU_PER_PIXEL };
}

export function parseThemeColors(
  root: PptxXmlElement,
  partName: string,
): ReadonlyMap<string, string> {
  requireRoot(root, "theme", DRAWING_NAMESPACE, partName);
  const colors = new Map(DEFAULT_THEME_COLORS);
  const scheme = pptxXmlDescendants(root, "clrScheme")[0];
  for (const entry of pptxXmlChildren(scheme)) {
    const color = pptxXmlChildren(entry)[0];
    const value = pptxXmlAttribute(color, color?.localName === "sysClr" ? "lastClr" : "val");
    if (value && /^[0-9A-Fa-f]{6}$/.test(value))
      colors.set(entry.localName, `#${value.toLowerCase()}`);
  }
  return colors;
}

export const DEFAULT_THEME_COLORS = new Map<string, string>([
  ["dk1", "#000000"],
  ["lt1", "#ffffff"],
  ["dk2", "#1f497d"],
  ["lt2", "#eeeceed"],
  ["accent1", "#4472c4"],
  ["accent2", "#ed7d31"],
  ["accent3", "#a5a5a5"],
  ["accent4", "#ffc000"],
  ["accent5", "#5b9bd5"],
  ["accent6", "#70ad47"],
  ["hlink", "#0563c1"],
  ["folHlink", "#954f72"],
  ["tx1", "#000000"],
  ["bg1", "#ffffff"],
  ["tx2", "#1f497d"],
  ["bg2", "#eeeceed"],
]);
