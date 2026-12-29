import type ExcelJS from "exceljs";
import type { BorderConfig, CellFormat } from "../spreadsheet-types";

export function importCellFormat(cell: ExcelJS.Cell): CellFormat {
  const fill = cell.fill?.type === "pattern" ? colorFromExcel(cell.fill.fgColor) : undefined;
  const fontColor = colorFromExcel(cell.font?.color);
  const border = importBorders(cell.border);
  const format: CellFormat = {};
  if (fill) format.fill = fill;
  const font: NonNullable<CellFormat["font"]> = {};
  if (cell.font?.name) font.name = cell.font.name;
  if (cell.font?.size !== undefined) font.size = cell.font.size;
  if (cell.font?.bold !== undefined) font.bold = cell.font.bold;
  if (cell.font?.italic !== undefined) font.italic = cell.font.italic;
  if (cell.font?.underline !== undefined)
    font.underline = Boolean(cell.font.underline && cell.font.underline !== "none");
  if (fontColor) font.color = fontColor;
  if (Object.keys(font).length > 0) format.font = font;
  if (cell.numFmt) format.numberFormat = cell.numFmt;
  if (border) format.borders = border;
  const horizontal = importHorizontalAlignment(cell.alignment?.horizontal);
  if (horizontal) format.horizontalAlignment = horizontal;
  const vertical = importVerticalAlignment(cell.alignment?.vertical);
  if (vertical) format.verticalAlignment = vertical;
  if (cell.alignment?.wrapText !== undefined) format.wrapText = cell.alignment.wrapText;
  return format;
}

export function applyCellFormat(cell: ExcelJS.Cell, format: CellFormat): void {
  if (format.fill) {
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: colorToArgb(format.fill) },
    };
  }
  if (format.font) {
    const font: Partial<ExcelJS.Font> = {};
    if (format.font.name !== undefined) font.name = format.font.name;
    if (format.font.size !== undefined) font.size = format.font.size;
    if (format.font.bold !== undefined) font.bold = format.font.bold;
    if (format.font.italic !== undefined) font.italic = format.font.italic;
    if (format.font.underline !== undefined) font.underline = format.font.underline;
    if (format.font.color) font.color = { argb: colorToArgb(format.font.color) };
    cell.font = font;
  }
  if (format.numberFormat) cell.numFmt = format.numberFormat;
  if (format.borders) cell.border = exportBorders(format.borders);
  const alignment: Partial<ExcelJS.Alignment> = {};
  if (format.horizontalAlignment) alignment.horizontal = format.horizontalAlignment;
  if (format.verticalAlignment)
    alignment.vertical =
      format.verticalAlignment === "center" ? "middle" : format.verticalAlignment;
  if (format.wrapText !== undefined) alignment.wrapText = format.wrapText;
  if (Object.keys(alignment).length > 0) cell.alignment = alignment;
}

function importBorders(borders: Partial<ExcelJS.Borders> | undefined): CellFormat["borders"] {
  if (!borders) return undefined;
  const imported: NonNullable<CellFormat["borders"]> = {};
  const top = importBorder(borders.top);
  const right = importBorder(borders.right);
  const bottom = importBorder(borders.bottom);
  const left = importBorder(borders.left);
  if (top) imported.top = top;
  if (right) imported.right = right;
  if (bottom) imported.bottom = bottom;
  if (left) imported.left = left;
  return Object.keys(imported).length > 0 ? imported : undefined;
}

function importBorder(border: Partial<ExcelJS.Border> | undefined): BorderConfig | undefined {
  if (!border?.style) return undefined;
  const imported: BorderConfig = { style: border.style };
  const color = colorFromExcel(border.color);
  if (color) imported.color = color;
  return imported;
}

function exportBorders(borders: NonNullable<CellFormat["borders"]>): Partial<ExcelJS.Borders> {
  const fallback: BorderConfig | undefined =
    borders.style || borders.color
      ? {
          style: borders.style ?? "thin",
          ...(borders.color ? { color: borders.color } : {}),
        }
      : undefined;
  const useFallback = borders.preset === "all" || borders.preset === "outside";
  const exported: Partial<ExcelJS.Borders> = {};
  const top = exportBorder(borders.top ?? (useFallback ? fallback : undefined));
  const right = exportBorder(borders.right ?? (useFallback ? fallback : undefined));
  const doubleBottom: BorderConfig = {
    style: "double",
    ...(borders.color ? { color: borders.color } : {}),
  };
  const bottom = exportBorder(
    borders.bottom ??
      (borders.preset === "doubleBottom" ? doubleBottom : useFallback ? fallback : undefined),
  );
  const left = exportBorder(borders.left ?? (useFallback ? fallback : undefined));
  if (top) exported.top = top;
  if (right) exported.right = right;
  if (bottom) exported.bottom = bottom;
  if (left) exported.left = left;
  return exported;
}

function exportBorder(border: BorderConfig | undefined): Partial<ExcelJS.Border> | undefined {
  if (!border) return undefined;
  const exported: Partial<ExcelJS.Border> = {
    style: excelBorderStyle(border.style),
  };
  if (border.color) exported.color = { argb: colorToArgb(border.color) };
  return exported;
}

function importHorizontalAlignment(
  value: ExcelJS.Alignment["horizontal"] | undefined,
): CellFormat["horizontalAlignment"] {
  if (value === "left" || value === "center" || value === "right" || value === "justify")
    return value;
  return undefined;
}

function importVerticalAlignment(
  value: ExcelJS.Alignment["vertical"] | undefined,
): CellFormat["verticalAlignment"] {
  if (value === "middle") return "center";
  if (value === "top" || value === "bottom") return value;
  return undefined;
}

export function colorFromExcel(color: Partial<ExcelJS.Color> | undefined): string | undefined {
  const argb = color?.argb;
  if (!argb) return undefined;
  const normalized = argb.replace(/^#/, "");
  if (/^[0-9a-f]{8}$/i.test(normalized)) return `#${normalized.slice(2)}`;
  if (/^[0-9a-f]{6}$/i.test(normalized)) return `#${normalized}`;
  return undefined;
}

export function colorToArgb(color: string): string {
  const normalized = color.trim().replace(/^#/, "");
  if (/^[0-9a-f]{8}$/i.test(normalized)) return normalized.toUpperCase();
  if (/^[0-9a-f]{6}$/i.test(normalized)) return `FF${normalized.toUpperCase()}`;
  if (/^[0-9a-f]{3}$/i.test(normalized)) {
    return `FF${normalized
      .split("")
      .map((character) => character.repeat(2))
      .join("")}`.toUpperCase();
  }
  return "FF000000";
}

function excelBorderStyle(value: string | undefined): ExcelJS.BorderStyle {
  const supported: readonly ExcelJS.BorderStyle[] = [
    "thin",
    "dotted",
    "hair",
    "medium",
    "double",
    "thick",
    "dashed",
    "dashDot",
    "dashDotDot",
    "slantDashDot",
    "mediumDashed",
    "mediumDashDotDot",
    "mediumDashDot",
  ];
  return supported.includes(value as ExcelJS.BorderStyle) ? (value as ExcelJS.BorderStyle) : "thin";
}

export function excelTableTheme(value: string): NonNullable<ExcelJS.TableStyleProperties["theme"]> {
  return /^TableStyle(?:Dark|Light|Medium)\d+$/.test(value)
    ? (value as NonNullable<ExcelJS.TableStyleProperties["theme"]>)
    : "TableStyleMedium2";
}
