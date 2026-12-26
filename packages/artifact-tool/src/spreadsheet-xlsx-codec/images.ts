import type ExcelJS from "exceljs";
import type { Worksheet } from "../spreadsheet";
import { normalizeSpreadsheetImageConfig } from "../spreadsheet-image";
import { EXCEL_MAX_COLUMNS, EXCEL_MAX_ROWS } from "../spreadsheet-address";
import type { SpreadsheetImageConfig } from "../spreadsheet-types";
import { copyArrayBuffer } from "./cell-values";
import { securityError } from "./package-parts";

type ExcelAnchor = {
  worksheet: unknown;
  readonly nativeRow: number;
  readonly nativeCol: number;
  readonly row: number;
  readonly col: number;
};

/** Reads sizes without creating rows or columns, as ExcelJS would up to the anchor. */
function boundAnchor(
  anchor: ExcelAnchor,
  sheet: ExcelJS.Worksheet,
  lastRow: number,
  lastCol: number,
): void {
  if (anchor.nativeRow > lastRow || anchor.nativeCol > lastCol) {
    throw securityError("Spreadsheet picture lies outside the worksheet", "invalid-package");
  }
  const columns = (sheet as unknown as { _columns?: Array<ExcelJS.Column | undefined> })._columns;
  anchor.worksheet = {
    getColumn: (number: number) => columns?.[number - 1],
    getRow: (number: number) => sheet.findRow(number),
  };
}

export function importImages(
  source: ExcelJS.Workbook,
  worksheet: Worksheet,
  sourceSheet: ExcelJS.Worksheet,
): void {
  for (const image of sourceSheet.getImages()) {
    const media = source.getImage(Number(image.imageId));
    // ExcelJS keeps the file's own extension, which can be the shorter JPEG one.
    const extension = media?.extension.toLowerCase().replace(/^jpg$/, "jpeg") ?? "";
    if (!media?.buffer || !["png", "jpeg", "gif"].includes(extension)) continue;
    const range = image.range as unknown as {
      tl: ExcelAnchor;
      br?: ExcelAnchor;
      ext?: { width: number; height: number };
    };
    boundAnchor(range.tl, sourceSheet, EXCEL_MAX_ROWS - 1, EXCEL_MAX_COLUMNS - 1);
    if (range.br) boundAnchor(range.br, sourceSheet, EXCEL_MAX_ROWS, EXCEL_MAX_COLUMNS);
    const fromRow = Math.max(0, Math.floor(range.tl.row));
    const fromCol = Math.max(0, Math.floor(range.tl.col));
    const rowOffsetPx = Math.max(0, (range.tl.row - fromRow) * worksheet.rowHeight(fromRow));
    const colOffsetPx = Math.max(0, (range.tl.col - fromCol) * worksheet.columnWidth(fromCol));
    const width = Math.max(
      1,
      range.ext?.width ??
        ((range.br?.col ?? range.tl.col + 1) - range.tl.col) * worksheet.columnWidth(fromCol),
    );
    const height = Math.max(
      1,
      range.ext?.height ??
        ((range.br?.row ?? range.tl.row + 1) - range.tl.row) * worksheet.rowHeight(fromRow),
    );
    worksheet.images.add({
      blob: copyArrayBuffer(media.buffer),
      contentType: `image/${extension}`,
      anchor: {
        from: {
          row: fromRow,
          col: fromCol,
          ...(rowOffsetPx > 0 ? { rowOffsetPx } : {}),
          ...(colOffsetPx > 0 ? { colOffsetPx } : {}),
        },
        extent: { widthPx: width, heightPx: height },
      },
    });
  }
}

export function exportImages(
  source: ExcelJS.Workbook,
  worksheet: Worksheet,
  target: ExcelJS.Worksheet,
): void {
  for (const image of worksheet.images.items) {
    const data = safeExportImage(image.config);
    const extension = imageExtension(data);
    const imageId = data.dataUrl
      ? source.addImage({ base64: data.dataUrl, extension })
      : data.blob
        ? source.addImage({
            buffer: data.blob as NonNullable<ExcelJS.Image["buffer"]>,
            extension,
          })
        : null;
    if (imageId === null) continue;
    const rowOffset =
      (data.anchor.from.rowOffsetPx ?? 0) / worksheet.rowHeight(data.anchor.from.row);
    const colOffset =
      (data.anchor.from.colOffsetPx ?? 0) / worksheet.columnWidth(data.anchor.from.col);
    target.addImage(imageId, {
      tl: {
        col: data.anchor.from.col + colOffset,
        row: data.anchor.from.row + rowOffset,
      },
      ext: {
        width: data.anchor.extent.widthPx,
        height: data.anchor.extent.heightPx,
      },
      editAs: "oneCell",
    });
  }
}

function imageExtension(image: SpreadsheetImageConfig): "png" | "jpeg" | "gif" {
  const contentType = image.contentType ?? image.dataUrl?.slice(5, image.dataUrl.indexOf(";"));
  if (contentType === "image/jpeg" || contentType === "image/jpg") return "jpeg";
  if (contentType === "image/gif") return "gif";
  return "png";
}

function safeExportImage(image: SpreadsheetImageConfig): SpreadsheetImageConfig {
  let normalized: SpreadsheetImageConfig;
  try {
    normalized = normalizeSpreadsheetImageConfig(image);
  } catch (error) {
    const failure = securityError("Spreadsheet image data is invalid", "active-content");
    Object.defineProperty(failure, "cause", {
      value: error,
      enumerable: false,
    });
    throw failure;
  }
  if (
    !normalized.dataUrl ||
    !["image/png", "image/jpeg", "image/gif"].includes(normalized.contentType ?? "")
  ) {
    throw securityError(
      "Spreadsheet images must be inline PNG, JPEG, or GIF data",
      "active-content",
    );
  }
  return normalized;
}
