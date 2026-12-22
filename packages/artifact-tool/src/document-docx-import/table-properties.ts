import { numberAttribute, optionalBooleanAttribute, valueOf } from "./attribute-values";
import {
  DocxImportError,
  type ImportedBorder,
  type ImportedBoxMeasures,
  type ImportedMeasure,
  type ImportedTableBorders,
} from "./contract";
import { assertAllowedAttributes, assertAllowedPropertyChildren } from "./unsupported";
import { stripUndefined, twipsToPt } from "./values";
import { type XmlElement, assertUniqueChildNames, attribute, firstChild } from "./xml";

export function parseBoxMeasures(
  element: XmlElement | undefined,
  label: string,
): ImportedBoxMeasures | undefined {
  if (!element) return undefined;
  assertAllowedAttributes(element, new Set(), label);
  const allowed = new Set(["top", "right", "bottom", "left", "start", "end"]);
  assertAllowedPropertyChildren(element, allowed, label);
  assertUniqueChildNames(element, label);
  if (
    (firstChild(element, "left") && firstChild(element, "start")) ||
    (firstChild(element, "right") && firstChild(element, "end"))
  ) {
    throw new DocxImportError(
      "unsupported_feature",
      `${label} mixes physical and logical side aliases`,
      label,
    );
  }
  const result = stripUndefined<ImportedBoxMeasures>({
    top: parseMeasure(firstChild(element, "top")),
    right: parseMeasure(firstChild(element, "right")),
    bottom: parseMeasure(firstChild(element, "bottom")),
    left: parseMeasure(firstChild(element, "left")),
    start: parseMeasure(firstChild(element, "start")),
    end: parseMeasure(firstChild(element, "end")),
  });
  return Object.keys(result).length > 0 ? result : undefined;
}

export function parseTableBorders(
  element: XmlElement | undefined,
  partName: string,
): ImportedTableBorders | undefined {
  if (!element) return undefined;
  assertAllowedAttributes(element, new Set(), "table borders");
  assertAllowedPropertyChildren(
    element,
    new Set(["top", "right", "bottom", "left", "insideH", "insideV"]),
    "table borders",
  );
  assertUniqueChildNames(element, "table borders");
  const parse = (name: string): ImportedBorder | undefined => {
    const border = firstChild(element, name);
    if (!border) return undefined;
    assertAllowedAttributes(
      border,
      new Set(["val", "color", "sz", "space", "shadow", "frame"]),
      "table border",
    );
    const style = valueOf(border);
    if (!style)
      throw new DocxImportError("invalid_package", "Table border lacks a style", partName);
    return stripUndefined({
      style,
      color: attribute(border, "color"),
      sizePt: numberAttribute(border, "sz", (value) => value / 8),
      spacePt: numberAttribute(border, "space"),
      shadow: optionalBooleanAttribute(border, "shadow"),
      frame: optionalBooleanAttribute(border, "frame"),
    });
  };
  const result = stripUndefined<ImportedTableBorders>({
    top: parse("top"),
    right: parse("right"),
    bottom: parse("bottom"),
    left: parse("left"),
    insideHorizontal: parse("insideH"),
    insideVertical: parse("insideV"),
  });
  return Object.keys(result).length > 0 ? result : undefined;
}

export function validateShading(element: XmlElement | undefined, partName: string): void {
  if (!element) return;
  assertAllowedAttributes(element, new Set(["val", "color", "fill"]), "table cell shading");
  const pattern = valueOf(element);
  const foreground = attribute(element, "color");
  if (pattern !== undefined && pattern !== "clear" && pattern !== "solid") {
    throw new DocxImportError(
      "unsupported_feature",
      `Table shading pattern ${pattern} is not represented`,
      partName,
    );
  }
  if (foreground !== undefined && foreground.toLowerCase() !== "auto") {
    throw new DocxImportError(
      "unsupported_feature",
      "Patterned table foreground colors are not represented",
      partName,
    );
  }
}

export function parseTableLayout(element: XmlElement | undefined): "fixed" | "autofit" | undefined {
  if (!element) return undefined;
  assertAllowedAttributes(element, new Set(["type"]), "table layout");
  const value = attribute(element, "type");
  if (value === "fixed") return "fixed";
  if (value === "autofit") return "autofit";
  throw new DocxImportError(
    "invalid_package",
    `Invalid table layout type: ${String(value)}`,
    "table layout",
  );
}

export function parseMeasure(element: XmlElement | undefined): ImportedMeasure | undefined {
  if (!element) return undefined;
  assertAllowedAttributes(element, new Set(["w", "type"]), "OOXML measure");
  const width = attribute(element, "w");
  if (width === undefined)
    throw new DocxImportError("invalid_package", "OOXML measure lacks a width");
  const raw = Number(width);
  if (!Number.isFinite(raw))
    throw new DocxImportError("invalid_package", "OOXML measure width is invalid");
  const type = attribute(element, "type") ?? "dxa";
  if (type === "dxa") return { value: twipsToPt(raw), unit: "pt" };
  if (type === "pct") return { value: raw / 50, unit: "percent" };
  if (type === "auto" || type === "nil") return { value: raw, unit: "auto" };
  throw new DocxImportError("unsupported_feature", `Unsupported OOXML measure type: ${type}`);
}
