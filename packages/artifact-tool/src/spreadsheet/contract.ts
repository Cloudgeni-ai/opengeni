import type { FormulaEvaluationLimits } from "../spreadsheet-formula";
import type {
  CellValue,
  SpreadsheetSparklineOptions,
  SpreadsheetSparklineType,
} from "../spreadsheet-types";
import type { Range } from "./range";
import type { SerializedCommentThread, SerializedWorksheet } from "./serialized";

export type Matrix<T> = T[][];

export type WorkbookChangeListener = (change: WorkbookChange) => void;

export type WorkbookOptions = {
  formulaLimits?: Partial<FormulaEvaluationLimits>;
  recalculationLimits?: Partial<SpreadsheetRecalculationLimits>;
};

export type SpreadsheetRecalculationLimits = {
  maxCellReads: number;
  maxOperations: number;
};

export type RangeWritePayload =
  | { values: Matrix<CellValue>; formulas?: never; formulasR1C1?: never }
  | { values?: never; formulas: Matrix<string | null>; formulasR1C1?: never }
  | { values?: never; formulas?: never; formulasR1C1: Matrix<string | null> };

export type SparklineConfig = SpreadsheetSparklineOptions & {
  type: SpreadsheetSparklineType;
  targetRange: Range | string;
  sourceData: Range | string;
  dateAxisRange?: Range | string;
};

export type RangeSparklineConfig = SpreadsheetSparklineOptions & {
  dateAxisRange?: Range | string;
};

export type WorkbookChange = {
  revision: number;
  sheetIds: readonly string[];
  reason: "content" | "format" | "structure" | "drawing" | "comment" | "dimension";
};

export type SerializedWorkbook = {
  version: 1;
  worksheets: SerializedWorksheet[];
  comments: SerializedCommentThread[];
};
