import type ExcelJS from "exceljs";
import type { Worksheet } from "../spreadsheet";
import { type RangeAddress, formatCellAddress } from "../spreadsheet-address";
import { excelTableTheme } from "./cell-format";
import { exportCellValue, formulaResultForExcel } from "./cell-values";
import { assertSafeFormula } from "./package-parts";

type ExcelTableModel = {
  table: {
    name: string;
    tableRef: string;
    headerRow: boolean;
    totalsRow: boolean;
    style?: {
      theme?: string;
      showColumnStripes?: boolean;
    };
  };
};

export function importTables(worksheet: Worksheet, source: ExcelJS.Worksheet): void {
  const tables = source.getTables() as unknown as ExcelTableModel[];
  for (const sourceTable of tables) {
    const model = sourceTable.table;
    if (!model?.name || !model.tableRef) continue;
    const table = worksheet.tables.add(model.tableRef, model.headerRow !== false, model.name);
    table.showTotals = model.totalsRow === true;
    table.style = model.style?.theme ?? "TableStyleMedium2";
    table.showBandedColumns = model.style?.showColumnStripes ?? false;
  }
}

export function exportTables(worksheet: Worksheet, target: ExcelJS.Worksheet): void {
  for (const table of worksheet.tables.items) {
    const values = table.range.values;
    const firstRow = values[0] ?? [];
    const columns = firstRow.map((value, index) => ({
      // ExcelJS writes the column names over the header cells.
      name: exportCellValue(String(value ?? `Column${index + 1}`)) as string,
      filterButton: table.showFilterButton,
    }));
    if (columns.length === 0) continue;
    target.addTable({
      name: table.name,
      ref: formatCellAddress(table.range.address),
      headerRow: table.hasHeaders && table.showHeaders,
      totalsRow: table.showTotals,
      style: {
        theme: excelTableTheme(table.style),
        showColumnStripes: table.showBandedColumns,
        showRowStripes: !table.showBandedColumns,
      },
      columns,
      rows: exportTableRows(
        worksheet,
        table.range.address,
        table.hasHeaders ? 1 : 0,
        table.showTotals ? 1 : 0,
      ),
    });
  }
}

function exportTableRows(
  worksheet: Worksheet,
  address: RangeAddress,
  headerRows: number,
  totalRows: number,
): ExcelJS.CellValue[][] {
  const rows: ExcelJS.CellValue[][] = [];
  const end = address.row + address.rowCount - totalRows;
  for (let row = address.row + headerRows; row < end; row += 1) {
    const values: ExcelJS.CellValue[] = [];
    for (let col = address.col; col < address.col + address.colCount; col += 1) {
      const data = worksheet.cellData(row, col);
      if (data.formula) {
        assertSafeFormula(data.formula, `${worksheet.name}!${formatCellAddress({ row, col })}`);
        const result = formulaResultForExcel(worksheet.workbook.valueAt(worksheet, { row, col }));
        values.push({
          formula: data.formula.startsWith("=") ? data.formula.slice(1) : data.formula,
          ...(result === undefined ? {} : { result }),
        });
      } else {
        values.push(exportCellValue(data.value));
      }
    }
    rows.push(values);
  }
  return rows;
}
