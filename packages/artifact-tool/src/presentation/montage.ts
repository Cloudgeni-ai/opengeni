import type { Presentation } from "../presentation";
import { InvalidPresentationInputError } from "./contract";
import { MAX_RENDER_DIMENSION, MAX_RENDER_PIXELS } from "./validation";

type MontageDimensions = {
  columns: number;
  rows: number;
  gap: number;
  width: number;
  height: number;
};

export function montageDimensions(
  presentation: Presentation,
  requestedColumns?: number,
  requestedGap?: number,
): MontageDimensions {
  const count = presentation.slides.items.length;
  if (count === 0) {
    throw new InvalidPresentationInputError("montage", "cannot export an empty presentation");
  }
  const columns = requestedColumns ?? Math.ceil(Math.sqrt(count));
  if (!Number.isInteger(columns) || columns <= 0) {
    throw new InvalidPresentationInputError("montage columns", "must be a positive integer");
  }
  const gap = requestedGap ?? 24;
  if (!Number.isFinite(gap) || gap < 0) {
    throw new InvalidPresentationInputError("montage gap", "must be a non-negative number");
  }
  const rows = Math.ceil(count / columns);
  const width = columns * presentation.slideSize.width + (columns + 1) * gap;
  const height = rows * presentation.slideSize.height + (rows + 1) * gap;
  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    throw new InvalidPresentationInputError("montage geometry", "exceeds finite numeric bounds");
  }
  return { columns, rows, gap, width, height };
}

export function validateRenderScale(scale: number): void {
  if (!Number.isFinite(scale) || scale <= 0 || scale > 8) {
    throw new InvalidPresentationInputError("export scale", "must be greater than 0 and at most 8");
  }
}

export function assertRenderPixelBudget(width: number, height: number, scale: number): void {
  const scaledWidth = Math.ceil(width * scale);
  const scaledHeight = Math.ceil(height * scale);
  if (
    !Number.isSafeInteger(scaledWidth) ||
    !Number.isSafeInteger(scaledHeight) ||
    scaledWidth <= 0 ||
    scaledHeight <= 0
  ) {
    throw new InvalidPresentationInputError(
      "render geometry",
      "scaled dimensions must be positive safe integers",
    );
  }
  if (scaledWidth > MAX_RENDER_DIMENSION || scaledHeight > MAX_RENDER_DIMENSION) {
    throw new InvalidPresentationInputError(
      "render dimension limit",
      `${scaledWidth}x${scaledHeight} exceeds maximum dimension ${MAX_RENDER_DIMENSION}`,
    );
  }
  if (scaledWidth > Math.floor(MAX_RENDER_PIXELS / scaledHeight)) {
    throw new InvalidPresentationInputError(
      "render pixel limit",
      `${scaledWidth}x${scaledHeight} exceeds maximum ${MAX_RENDER_PIXELS} pixels`,
    );
  }
}
