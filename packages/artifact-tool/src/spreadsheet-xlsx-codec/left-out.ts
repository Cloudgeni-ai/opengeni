import type ExcelJS from "exceljs";
import type { OfficeLeftOutContent } from "../office-left-out";
import { presentEntries, type SparseExcelSheet } from "./workbook";

/** What preflight and the reader know that the ExcelJS workbook does not show. */
export type ExcelLeftOutSource = {
  comments: boolean;
  shapes: boolean;
  namedRanges: boolean;
  printNames: boolean;
  features: readonly string[];
  defaultFont: Partial<ExcelJS.Font> | undefined;
};

const LEFT_OUT_FEATURES: Readonly<Record<string, OfficeLeftOutContent>> = {
  "worksheet-autoFilter": "filters",
  "worksheet-sortState": "filters",
  "worksheet-sheetProtection": "protection",
  "worksheet-protectedRanges": "protection",
  "worksheet-headerFooter": "page_setup",
  "worksheet-rowBreaks": "page_setup",
  "worksheet-colBreaks": "page_setup",
  "worksheet-pageSetup": "page_setup",
  "worksheet-printOptions": "page_setup",
  "worksheet-hyperlink": "clickable_links",
};

/** The known kinds of content of a workbook that its stored editable copy does not hold. */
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
  note("named_ranges", source.namedRanges);
  note("page_setup", source.printNames);
  for (const [feature, kind] of Object.entries(LEFT_OUT_FEATURES))
    note(kind, features.has(feature));

  const defaultFont = fontKey(source.defaultFont);
  const plainFonts = new Set<object>(source.defaultFont ? [source.defaultFont] : []);
  const hasFont = (font: Partial<ExcelJS.Font> | undefined): boolean => {
    if (!font || plainFonts.has(font)) return false;
    if (fontKey(font) !== defaultFont) return true;
    plainFonts.add(font);
    return false;
  };

  const noteStyle = (style: Partial<ExcelJS.Style> | undefined): void => {
    if (!style || leftOut.has("formatting")) return;
    note("formatting", hasCellStyle(style) || hasFont(style.font));
  };

  for (const sheet of workbook.worksheets) {
    const { dataValidations, conditionalFormattings } = sheet as unknown as {
      dataValidations?: { model?: object };
      conditionalFormattings?: readonly unknown[];
    };
    const sparse = sheet as unknown as SparseExcelSheet;
    const view = (sheet.views as ExcelJS.Worksheet["views"] | null)?.[0];
    note("table_features", sheet.getTables().length > 0);
    note("pictures", sheet.getImages().length > 0);
    note("merged_cells", Object.keys(sparse._merges).length > 0);
    note("frozen_panes", view?.state === "frozen" || view?.state === "split");
    note("input_rules", Object.keys(dataValidations?.model ?? {}).length > 0);
    note("formatting", (conditionalFormattings ?? []).length > 0);
    note("formatting", view?.showGridLines === false || Boolean(sheet.properties?.tabColor));
    note("hidden_state", sheet.state !== "visible");
    for (const column of sheet.columns ?? []) {
      note("hidden_state", Boolean(column.hidden));
      note("groups", Boolean(column.outlineLevel));
      noteStyle(column.style);
    }
    for (const row of presentEntries(sparse._rows)) {
      note("hidden_state", row.hidden);
      note("groups", Boolean(row.outlineLevel));
      noteStyle(row.style);
      for (const cell of presentEntries(row._cells)) {
        if (cell.isMerged && cell.master !== cell) continue;
        noteStyle(cell.style);
        if (leftOut.has("formulas")) continue;
        const { value } = cell;
        // A formula filled down from another cell is kept as its saved value.
        if (value && typeof value === "object" && "sharedFormula" in value && !value.formula) {
          leftOut.add("formulas");
        }
      }
    }
  }
  return leftOut;
}

function hasCellStyle({ alignment, border, fill, numFmt }: Partial<ExcelJS.Style>): boolean {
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
