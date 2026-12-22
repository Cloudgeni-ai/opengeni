import {
  InvalidPresentationInputError,
  type PresentationChartType,
  type PresentationLine,
  type PresentationPosition,
  type PresentationShapeConfig,
  type PresentationShapeGeometry,
  type PresentationTextStyle,
} from "./contract";
import { colorValue } from "./values";

export const MAX_GEOMETRY_VALUE = 1_000_000;

const MAX_TEXT_LENGTH = 1_000_000;

const MAX_FONT_SIZE = 4_096;

export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

export const MAX_IMAGE_URI_LENGTH = 4_096;

export const MAX_RENDER_DIMENSION = 32_768;

export const MAX_RENDER_PIXELS = 67_108_864;

export const MAX_TABLE_SPAN = 1_024;

export const MAX_GROUP_DEPTH = 32;

export const MAX_GROUP_CHILDREN = 100_000;

export const PRESENTATION_GEOMETRIES = new Set<PresentationShapeGeometry>([
  "textbox",
  "rect",
  "roundRect",
  "ellipse",
  "triangle",
  "rightArrow",
  "line",
]);

export const CHART_TYPES = new Set<PresentationChartType>([
  "bar",
  "line",
  "area",
  "pie",
  "doughnut",
  "scatter",
  "bubble",
  "radar",
]);

const LINE_STYLES: ReadonlySet<unknown> = new Set(["solid", "dash", "dot", "none"]);

const TEXT_ALIGNMENTS: ReadonlySet<unknown> = new Set(["left", "center", "right", "justify"]);

const VERTICAL_ALIGNMENTS: ReadonlySet<unknown> = new Set(["top", "middle", "bottom"]);

const BORDER_RADIUS_TOKENS: Readonly<Record<string, number>> = {
  rounded: 4,
  "rounded-lg": 8,
  "rounded-xl": 12,
  "rounded-2xl": 16,
  "rounded-3xl": 24,
};

export function normalizePlaceholder(
  value: PresentationShapeConfig["placeholder"],
): { type: string; index?: number } | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") {
    throw new InvalidPresentationInputError("shape placeholder", "must be an object");
  }
  assertSafeText(value.type, "shape placeholder type", 128);
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(value.type)) {
    throw new InvalidPresentationInputError("shape placeholder type", "is invalid");
  }
  if (value.index !== undefined && (!Number.isSafeInteger(value.index) || value.index < 0)) {
    throw new InvalidPresentationInputError(
      "shape placeholder index",
      "must be a non-negative safe integer",
    );
  }
  return value.index === undefined
    ? { type: value.type }
    : { type: value.type, index: value.index };
}

export function validatePosition(position: PresentationPosition, field: string): void {
  const values = [position.left, position.top, position.width, position.height];
  if (!values.every((value) => typeof value === "number" && Number.isFinite(value))) {
    throw new InvalidPresentationInputError(field, "values must be finite numbers");
  }
  if (position.width <= 0 || position.height <= 0) {
    throw new InvalidPresentationInputError(field, "width and height must be positive");
  }
  if (values.some((value) => Math.abs(value) > MAX_GEOMETRY_VALUE)) {
    throw new InvalidPresentationInputError(field, "values exceed the supported geometry bounds");
  }
}

export function validateRotation(value: number, field: string): void {
  if (!Number.isFinite(value) || Math.abs(value) > MAX_GEOMETRY_VALUE) {
    throw new InvalidPresentationInputError(field, "must be a bounded finite number");
  }
}

export function validateBorderRadius(value: number | string | undefined, field: string): void {
  if (value === undefined) return;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0 || value > MAX_GEOMETRY_VALUE) {
      throw new InvalidPresentationInputError(field, "must be a bounded non-negative number");
    }
    return;
  }
  if (value !== "rounded-full" && !Object.hasOwn(BORDER_RADIUS_TOKENS, value)) {
    throw new InvalidPresentationInputError(field, "uses an unsupported radius token");
  }
}

export function validateLine(line: PresentationLine, field: string): void {
  if (!line || typeof line !== "object") {
    throw new InvalidPresentationInputError(field, "must be an object");
  }
  if (line.style !== undefined && !LINE_STYLES.has(line.style)) {
    throw new InvalidPresentationInputError(field, "uses an unsupported line style");
  }
  if (line.fill !== undefined) colorValue(line.fill);
  if (
    line.width !== undefined &&
    (!Number.isFinite(line.width) || line.width < 0 || line.width > MAX_GEOMETRY_VALUE)
  ) {
    throw new InvalidPresentationInputError(field, "width must be a bounded non-negative number");
  }
}

export function validateTextStyle(style: PresentationTextStyle, field: string): void {
  if (!style || typeof style !== "object") {
    throw new InvalidPresentationInputError(field, "must be an object");
  }
  if (style.fontFamily !== undefined) assertSafeText(style.fontFamily, `${field}.fontFamily`, 512);
  if (
    style.fontSize !== undefined &&
    (!Number.isFinite(style.fontSize) || style.fontSize <= 0 || style.fontSize > MAX_FONT_SIZE)
  ) {
    throw new InvalidPresentationInputError(
      `${field}.fontSize`,
      `must be greater than 0 and at most ${MAX_FONT_SIZE}`,
    );
  }
  if (style.color !== undefined) colorValue(style.color);
  if (style.alignment !== undefined && !TEXT_ALIGNMENTS.has(style.alignment)) {
    throw new InvalidPresentationInputError(`${field}.alignment`, "is not supported");
  }
  if (style.verticalAlignment !== undefined && !VERTICAL_ALIGNMENTS.has(style.verticalAlignment)) {
    throw new InvalidPresentationInputError(`${field}.verticalAlignment`, "is not supported");
  }
  for (const key of ["bold", "italic", "underline"] as const) {
    if (style[key] !== undefined && typeof style[key] !== "boolean") {
      throw new InvalidPresentationInputError(`${field}.${key}`, "must be boolean");
    }
  }
}

export function validateOptionalFinite(value: number | undefined, field: string): void {
  if (value !== undefined && (!Number.isFinite(value) || Math.abs(value) > MAX_GEOMETRY_VALUE)) {
    throw new InvalidPresentationInputError(field, "must be a bounded finite number");
  }
}

export function validateFiniteArray(values: number[], field: string): void {
  if (!Array.isArray(values)) {
    throw new InvalidPresentationInputError(field, "must be an array");
  }
  for (const value of values) validateOptionalFinite(value, field);
}

export function assertSafeText(value: string, field: string, maxLength = MAX_TEXT_LENGTH): void {
  if (typeof value !== "string") {
    throw new InvalidPresentationInputError(field, "must be a string");
  }
  if (value.length > maxLength) {
    throw new InvalidPresentationInputError(field, `exceeds ${maxLength} UTF-16 code units`);
  }
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (
      (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d) ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
      codePoint === 0xfffe ||
      codePoint === 0xffff
    ) {
      throw new InvalidPresentationInputError(field, "contains characters forbidden by XML 1.0");
    }
  }
}

export function normalizePosition(
  input: Partial<PresentationPosition> | undefined,
  defaults: PresentationPosition = { left: 0, top: 0, width: 100, height: 100 },
): PresentationPosition {
  const result = {
    left: input?.left ?? defaults.left,
    top: input?.top ?? defaults.top,
    width: input?.width ?? defaults.width,
    height: input?.height ?? defaults.height,
  };
  validatePosition(result, "position");
  return result;
}
