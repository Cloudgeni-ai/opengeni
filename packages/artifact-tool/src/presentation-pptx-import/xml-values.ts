import {
  type PptxXmlElement,
  pptxXmlAttribute,
  pptxXmlChildren,
  pptxXmlQualifiedAttribute,
  pptxXmlSecurity,
} from "../presentation-pptx-xml";
import { OFFICE_RELATIONSHIP_BASE, type Relationship } from "./context";

export const PRESENTATION_MAIN_TYPE =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml";

export const PRESENTATION_NAMESPACE = "http://schemas.openxmlformats.org/presentationml/2006/main";

export const DRAWING_NAMESPACE = "http://schemas.openxmlformats.org/drawingml/2006/main";

export const CHART_NAMESPACE = "http://schemas.openxmlformats.org/drawingml/2006/chart";

export const CONTENT_TYPES_NAMESPACE =
  "http://schemas.openxmlformats.org/package/2006/content-types";

export const RELATIONSHIPS_NAMESPACE =
  "http://schemas.openxmlformats.org/package/2006/relationships";

export const TABLE_GRAPHIC_URI = "http://schemas.openxmlformats.org/drawingml/2006/table";

export const CHART_GRAPHIC_URI = "http://schemas.openxmlformats.org/drawingml/2006/chart";

export const EMU_PER_PIXEL = 9_525;

export function requiredRelationshipId(
  element: PptxXmlElement | undefined,
  partName: string,
  localName: "id" | "embed" = "id",
): string {
  if (!element)
    throw pptxXmlSecurity("Relationship reference is missing", "invalid-package", partName);
  const direct = pptxXmlQualifiedAttribute(element, `r:${localName}`);
  if (direct) return direct;
  const candidates = [...element.attributes].filter(
    ([name]) =>
      name.includes(":") &&
      name.slice(name.indexOf(":") + 1) === localName &&
      element.attributeNamespaces?.get(name) === OFFICE_RELATIONSHIP_BASE.slice(0, -1),
  );
  if (candidates.length !== 1 || !candidates[0]?.[1]) {
    throw pptxXmlSecurity(
      "Relationship reference is missing or ambiguous",
      "invalid-package",
      partName,
    );
  }
  return candidates[0][1];
}

export function requiredChild(
  parent: PptxXmlElement | undefined,
  localName: string,
  partName: string,
): PptxXmlElement {
  const candidates = pptxXmlChildren(parent).filter((child) => child.localName === localName);
  if (candidates.length !== 1 || !candidates[0]) {
    throw pptxXmlSecurity(
      `Required ${localName} element is missing or duplicated`,
      "invalid-package",
      partName,
    );
  }
  return candidates[0];
}

export function requireRoot(
  element: PptxXmlElement,
  localName: string,
  namespaceUri: string,
  partName: string,
): void {
  if (element.localName !== localName || element.namespaceUri !== namespaceUri) {
    throw pptxXmlSecurity(
      `OOXML root must be ${localName} in ${namespaceUri}`,
      "invalid-package",
      partName,
    );
  }
}

export function requiredAttribute(
  element: PptxXmlElement | undefined,
  localName: string,
  partName: string,
): string {
  const value = pptxXmlAttribute(element, localName);
  if (value === undefined || value.length === 0) {
    throw pptxXmlSecurity(
      `Required ${localName} attribute is missing`,
      "invalid-package",
      partName,
    );
  }
  return value;
}

export function byRelationshipId(
  relationships: readonly Relationship[],
): ReadonlyMap<string, Relationship> {
  return new Map(relationships.map((relationship) => [relationship.id, relationship]));
}

export function emuNumber(value: string, partName: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || Math.abs(parsed) > 9_525_000_000) {
    throw pptxXmlSecurity(
      "Presentation geometry is outside supported bounds",
      "invalid-package",
      partName,
    );
  }
  return parsed / EMU_PER_PIXEL;
}

export function positiveEmu(value: string, partName: string): number {
  const parsed = emuNumber(value, partName);
  if (parsed <= 0) {
    throw pptxXmlSecurity("Presentation extent must be positive", "invalid-package", partName);
  }
  return parsed;
}

/**
 * Extent of a shape, frame or group. PowerPoint stores a horizontal or vertical
 * line with a zero height or width; the model needs a positive one, so zero
 * becomes the smallest extent OOXML can express.
 */
export function extentEmu(value: string, partName: string): number {
  const parsed = emuNumber(value, partName);
  if (parsed < 0) {
    throw pptxXmlSecurity("Presentation extent must not be negative", "invalid-package", partName);
  }
  return parsed === 0 ? 1 / EMU_PER_PIXEL : parsed;
}

export function optionalNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function optionalInteger(value: string | undefined, partName: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw pptxXmlSecurity("OOXML integer is invalid", "invalid-package", partName);
  }
  return parsed;
}

export function optionalPositiveInteger(
  value: string | undefined,
  partName: string,
): number | undefined {
  const parsed = optionalInteger(value, partName);
  if (parsed === undefined) return undefined;
  if (parsed <= 0 || parsed > 1_024) {
    throw pptxXmlSecurity("OOXML span is outside supported bounds", "invalid-package", partName);
  }
  return parsed;
}

export function booleanAttribute(element: PptxXmlElement | undefined, name: string): boolean {
  const value = pptxXmlAttribute(element, name);
  return value === "1" || value === "true" || value === "on";
}
