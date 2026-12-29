import type { CellData } from "../spreadsheet-types";
import type { WorkbookChange } from "./contract";

export const DEFAULT_CELL: Readonly<CellData> = Object.freeze({
  value: null,
  formula: null,
  format: Object.freeze({}),
});

export const normalizedCellFormats = new WeakSet<object>();

normalizedCellFormats.add(DEFAULT_CELL.format);

export const STORED_CELL_ENTRIES = Symbol("storedCellEntries");

export const CONNECT_CHART_POINT_COUNTER = Symbol("connectChartPointCounter");

export const RESERVE_WORKBOOK_RESOURCE = Symbol("reserveWorkbookResource");

export const RELEASE_WORKBOOK_RESOURCE = Symbol("releaseWorkbookResource");

export const ADD_IMPORTED_MERGES = Symbol("addImportedMerges");

export const DEFAULT_COLUMN_WIDTH = 96;

export const DEFAULT_ROW_HEIGHT = 24;

export const REASON_PRIORITY: Record<WorkbookChange["reason"], number> = {
  content: 0,
  format: 1,
  comment: 2,
  drawing: 3,
  dimension: 4,
  structure: 5,
};
