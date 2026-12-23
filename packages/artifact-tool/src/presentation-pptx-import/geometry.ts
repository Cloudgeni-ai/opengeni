import type { PresentationPosition, PresentationShapeGeometry } from "../presentation";
import {
  type PptxXmlElement,
  pptxXmlAttribute,
  pptxXmlDescendants,
  pptxXmlSecurity,
} from "../presentation-pptx-xml";
import { type ImportContext, type Transform, addUnsupported } from "./context";
import { emuNumber, positiveEmu, requiredAttribute, requiredChild } from "./xml-values";

export function parseFramePosition(
  frame: PptxXmlElement,
  partName: string,
  transform: Transform,
): PresentationPosition {
  const xfrm = requiredChild(frame, "xfrm", partName);
  return applyTransform(rawPositionFromXfrm(xfrm, partName), transform);
}

export function rawPositionFromXfrm(xfrm: PptxXmlElement, partName: string): PresentationPosition {
  const offset = requiredChild(xfrm, "off", partName);
  const extent = requiredChild(xfrm, "ext", partName);
  return {
    left: emuNumber(requiredAttribute(offset, "x", partName), partName),
    top: emuNumber(requiredAttribute(offset, "y", partName), partName),
    width: positiveEmu(requiredAttribute(extent, "cx", partName), partName),
    height: positiveEmu(requiredAttribute(extent, "cy", partName), partName),
  };
}

export function applyTransform(
  position: PresentationPosition,
  transform: Transform,
): PresentationPosition {
  return {
    left: transform.offsetX + position.left * transform.scaleX,
    top: transform.offsetY + position.top * transform.scaleY,
    width: position.width * transform.scaleX,
    height: position.height * transform.scaleY,
  };
}

export function rotationFromXfrm(xfrm: PptxXmlElement, partName: string): number {
  const raw = pptxXmlAttribute(xfrm, "rot");
  if (raw === undefined) return 0;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || Math.abs(value) > 21_600_000) {
    throw pptxXmlSecurity("Shape rotation is invalid", "invalid-package", partName);
  }
  return value / 60_000;
}

export function mapGeometry(
  context: ImportContext,
  preset: string,
  partName: string,
): PresentationShapeGeometry {
  const mapped = GEOMETRY_MAP.get(preset);
  if (mapped) return mapped;
  addUnsupported(context, "custom-geometry", partName);
  return "rect";
}

export function mapImageGeometry(value: string): "rect" | "roundRect" | "ellipse" {
  return value === "ellipse" ? "ellipse" : value === "roundRect" ? "roundRect" : "rect";
}

export function nonVisualName(element: PptxXmlElement): string | undefined {
  return pptxXmlAttribute(pptxXmlDescendants(element, "cNvPr")[0], "name");
}

export function nonVisualDescription(element: PptxXmlElement): string | undefined {
  return pptxXmlAttribute(pptxXmlDescendants(element, "cNvPr")[0], "descr");
}

export const IDENTITY_TRANSFORM: Transform = { offsetX: 0, offsetY: 0, scaleX: 1, scaleY: 1 };

const GEOMETRY_MAP = new Map<string, PresentationShapeGeometry>([
  ["rect", "rect"],
  ["roundRect", "roundRect"],
  ["ellipse", "ellipse"],
  ["triangle", "triangle"],
  ["rtTriangle", "triangle"],
  ["rightArrow", "rightArrow"],
  ["line", "line"],
]);
