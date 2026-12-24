import type ExcelJS from "exceljs";
import type { OfficeLeftOutContent } from "../office-left-out";

/** What preflight and the reader know that the ExcelJS workbook does not show. */
export type ExcelLeftOutSource = {
  comments: boolean;
  shapes: boolean;
  features: readonly string[];
  defaultFont: Partial<ExcelJS.Font> | undefined;
};

/** The content of a workbook that its stored editable copy does not hold. */
export function leftOutOfWorkbook(
  workbook: ExcelJS.Workbook,
  source: ExcelLeftOutSource,
): ReadonlySet<OfficeLeftOutContent> {
  const leftOut = new Set<OfficeLeftOutContent>();
  const note = (kind: OfficeLeftOutContent, present: boolean): void => {
    if (present) leftOut.add(kind);
  };
  const features = new Set(source.features);
  note("comments", source.comments);
  note("shapes", source.shapes);
  note("charts", features.has("editable-charts") || features.has("sparklines"));
  note("formatting", features.has("rich-text"));

  const defaultFont = fontKey(source.defaultFont);
  const plainFonts = new Set<object>(source.defaultFont ? [source.defaultFont] : []);
  const hasFont = (font: Partial<ExcelJS.Font> | undefined): boolean => {
    if (!font || plainFonts.has(font)) return false;
    if (fontKey(font) !== defaultFont) return true;
    plainFonts.add(font);
    return false;
  };

  for (const sheet of workbook.worksheets) {
    const { model } = sheet;
    const { rows, dataValidations, conditionalFormattings } = model as {
      rows?: readonly ExcelJS.RowModel[];
      dataValidations?: object;
      conditionalFormattings?: readonly unknown[];
    };
    const view = (sheet.views as ExcelJS.Worksheet["views"] | null)?.[0];
    note("tables", sheet.getTables().length > 0);
    note("pictures", sheet.getImages().length > 0);
    note("merged_cells", (model.merges ?? []).length > 0);
    note("frozen_panes", view?.state === "frozen" || view?.state === "split");
    note("input_rules", Object.keys(dataValidations ?? {}).length > 0);
    note("formatting", (conditionalFormattings ?? []).length > 0);
    note(
      "hidden_items",
      sheet.state !== "visible" ||
        (rows ?? []).some((row) => row.hidden) ||
        (sheet.columns ?? []).some((column) => column?.hidden),
    );
    sheet.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        if (cell.isMerged && cell.master !== cell) return;
        const { value } = cell;
        // A formula filled down from another cell is kept as its saved value.
        if (value && typeof value === "object" && "sharedFormula" in value && !value.formula) {
          leftOut.add("formulas");
        }
        if (!leftOut.has("formatting")) {
          note("formatting", hasCellStyle(cell) || hasFont(cell.font));
        }
      });
    });
  }
  return leftOut;
}

function hasCellStyle(cell: ExcelJS.Cell): boolean {
  const { alignment, border, fill, numFmt } = cell;
  return (
    (numFmt !== undefined && numFmt !== "General") ||
    (fill !== undefined && !(fill.type === "pattern" && fill.pattern === "none")) ||
    Object.values(border ?? {}).some((side) => side?.style) ||
    Object.entries(alignment ?? {}).some(
      ([name, value]) => value && !(name === "vertical" && value === "bottom"),
    )
  );
}

function fontKey(font: Partial<ExcelJS.Font> | undefined): string {
  if (!font) return "";
  const { name, size, bold, italic, underline, strike, vertAlign, color } = font;
  return JSON.stringify([
    name,
    size,
    Boolean(bold),
    Boolean(italic),
    underline && underline !== "none" ? underline : false,
    Boolean(strike),
    vertAlign,
    color,
  ]);
}
