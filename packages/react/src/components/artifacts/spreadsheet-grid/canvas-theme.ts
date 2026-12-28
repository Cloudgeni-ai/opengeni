import type { SpreadsheetCanvasAxis, SpreadsheetCanvasTheme } from "../spreadsheet-canvas";
import { type AxisGeometry, axisOffsetAt, axisSizeAt, indexAtOffset } from "./axis";

export function canvasAxis(axis: AxisGeometry): SpreadsheetCanvasAxis {
  return {
    count: axis.count,
    total: axis.total,
    offsetAt: (index) => axisOffsetAt(axis, index),
    sizeAt: (index) => axisSizeAt(axis, index),
    indexAtOffset: (offset) => indexAtOffset(axis, offset),
  };
}

function computedToken(style: CSSStyleDeclaration, name: string, fallback: string): string {
  return style.getPropertyValue(name).trim() || fallback;
}

function computedPixels(style: CSSStyleDeclaration, name: string, fallback: number): number {
  const value = Number.parseFloat(style.getPropertyValue(name));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function spreadsheetCanvasTheme(element: HTMLElement): SpreadsheetCanvasTheme {
  const style = getComputedStyle(element);
  const background =
    style.backgroundColor || computedToken(style, "--og-color-surface-1", "#ffffff");
  const headerBackground = computedToken(style, "--og-color-surface-2", "#f3f4f6");
  const border = computedToken(style, "--og-color-border", "#d1d5db");
  const foreground = style.color || computedToken(style, "--og-color-fg", "#111827");
  const mutedForeground = computedToken(style, "--og-color-fg-muted", "#6b7280");
  const accent = computedToken(style, "--og-color-accent", "#545454");
  const error = computedToken(style, "--og-color-status-failed", "#dc2626");
  const fontFamily =
    style.fontFamily ||
    computedToken(
      style,
      "--og-font-sans",
      'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    );
  const fontSize =
    Number.parseFloat(style.fontSize) || computedPixels(style, "--og-font-size-sm", 12);
  const headerFontSize = computedPixels(style, "--og-font-size-xs", 11);
  return {
    background,
    headerBackground,
    border,
    foreground,
    mutedForeground,
    accent,
    error,
    fontFamily,
    fontSize,
    headerFontSize,
    signature: [
      background,
      headerBackground,
      border,
      foreground,
      mutedForeground,
      accent,
      error,
      fontFamily,
      fontSize,
      headerFontSize,
    ].join("\u001f"),
  };
}
