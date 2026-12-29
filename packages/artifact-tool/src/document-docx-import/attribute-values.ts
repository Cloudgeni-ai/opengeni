import { DocxImportError } from "./contract";
import { parseBooleanLexical } from "./values";
import { type XmlElement, attribute } from "./xml";

export function valueOf(element: XmlElement | undefined): string | undefined {
  return attribute(element, "val");
}

export function numberValue(
  element: XmlElement | undefined,
  transform: (value: number) => number = (value) => value,
): number | undefined {
  const value = valueOf(element);
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isFinite(number))
    throw new DocxImportError("invalid_package", "OOXML numeric value is invalid");
  const transformed = transform(number);
  if (!Number.isFinite(transformed))
    throw new DocxImportError("invalid_package", "OOXML numeric value is out of range");
  return transformed;
}

export function integerValue(element: XmlElement | undefined, fallback: number): number {
  if (valueOf(element) === undefined) return fallback;
  const value = numberValue(element);
  if (value === undefined || !Number.isInteger(value)) {
    throw new DocxImportError("invalid_package", "OOXML integer value is invalid");
  }
  return value;
}

export function numberAttribute(
  element: XmlElement | undefined,
  name: string,
  transform: (value: number) => number = (value) => value,
): number | undefined {
  const raw = attribute(element, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value))
    throw new DocxImportError("invalid_package", "OOXML numeric attribute is invalid");
  const transformed = transform(value);
  if (!Number.isFinite(transformed))
    throw new DocxImportError("invalid_package", "OOXML numeric attribute is out of range");
  return transformed;
}

export function booleanAttribute(element: XmlElement, name: string, fallback: boolean): boolean {
  const value = attribute(element, name);
  return value === undefined ? fallback : parseBooleanLexical(value);
}

export function optionalBooleanAttribute(element: XmlElement, name: string): boolean | undefined {
  const value = attribute(element, name);
  return value === undefined ? undefined : parseBooleanLexical(value);
}

export function optionalBoolean(element: XmlElement | undefined): boolean | undefined {
  if (!element) return undefined;
  return booleanValue(element, true);
}

export function booleanValue(element: XmlElement | undefined, fallback: boolean): boolean {
  if (!element) return fallback;
  const value = valueOf(element);
  return value === undefined ? true : parseBooleanLexical(value);
}
