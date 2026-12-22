import type { Workbook } from "../spreadsheet";
import {
  type RangeAddress,
  formatCellAddress,
  formatRangeAddress,
  parseRangeAddress,
} from "../spreadsheet-address";
import type {
  SpreadsheetChartConfig,
  SpreadsheetChartSeriesConfig,
  SpreadsheetChartType,
} from "../spreadsheet-types";
import { normalizeLiveFormula, normalizeLiveString } from "./cell-values";
import {
  CONNECT_CHART_POINT_COUNTER,
  RELEASE_WORKBOOK_RESOURCE,
  RESERVE_WORKBOOK_RESOURCE,
} from "./internal";
import { Range } from "./range";
import { quoteSheetName } from "./references";
import { SPREADSHEET_SNAPSHOT_LIMITS, type SerializedChart } from "./serialized";
import { validateSnapshotRange } from "./snapshot-cells";
import {
  snapshotArray,
  snapshotFiniteNumber,
  snapshotLimit,
  snapshotRecord,
} from "./snapshot-values";
import type { Worksheet } from "./worksheet";

export class ChartCollection {
  readonly items: SpreadsheetChart[] = [];
  constructor(private readonly worksheet: Worksheet) {}
  add(
    type: SpreadsheetChartType,
    sourceOrConfig?: Range | SpreadsheetChartConfig,
  ): SpreadsheetChart {
    snapshotLimit(
      "worksheet chart count",
      this.items.length + 1,
      SPREADSHEET_SNAPSHOT_LIMITS.chartsPerSheet,
    );
    this.worksheet.workbook[RESERVE_WORKBOOK_RESOURCE]("charts");
    let chart: SpreadsheetChart;
    try {
      chart = new SpreadsheetChart(this.worksheet, type, sourceOrConfig);
      chart.series.attach();
    } catch (cause) {
      this.worksheet.workbook[RELEASE_WORKBOOK_RESOURCE]("charts");
      throw cause;
    }
    this.items.push(chart);
    this.worksheet.workbook.markChanged(this.worksheet.id, "drawing");
    return chart;
  }
  getItemOrNullObject(name: string): SpreadsheetChart | null {
    return this.items.find((chart) => chart.name === name) ?? null;
  }
  deleteAll(): void {
    if (this.items.length > 0) {
      for (const chart of this.items) chart.series.detach();
      this.worksheet.workbook[RELEASE_WORKBOOK_RESOURCE]("charts", this.items.length);
      this.items.length = 0;
      this.worksheet.workbook.markChanged(this.worksheet.id, "drawing");
    }
  }
  restore(serialized: SerializedChart): void {
    this.worksheet.workbook[RESERVE_WORKBOOK_RESOURCE]("charts");
    const chart = new SpreadsheetChart(this.worksheet, serialized.type, serialized);
    chart.series.attach();
    this.items.push(chart);
  }
}

export class SpreadsheetChart {
  readonly id: string;
  readonly name: string;
  type: SpreadsheetChartType;
  private titleValue = "";
  hasLegend = true;
  xAxis: Record<string, unknown> = {};
  yAxis: Record<string, unknown> = {};
  readonly titleTextStyle: Record<string, unknown> = {};
  readonly series: ChartSeriesCollection;
  sourceRange: Range | null = null;
  private positionValue: {
    from: RangeAddress;
    to: RangeAddress;
  } | null = null;

  constructor(
    private readonly worksheet: Worksheet,
    type: SpreadsheetChartType,
    sourceOrConfig?: Range | SpreadsheetChartConfig | SerializedChart,
  ) {
    this.type = type;
    const restored = isSerializedChart(sourceOrConfig) ? sourceOrConfig : null;
    this.id = restored?.id ?? worksheet.workbook.allocateId("ch", this);
    if (restored) worksheet.workbook.registerId(restored.id, this);
    this.name = restored?.name ?? `Chart ${worksheet.charts.items.length + 1}`;
    this.series = new ChartSeriesCollection(worksheet.workbook);
    if (sourceOrConfig instanceof Range) this.setData(sourceOrConfig);
    else if (restored) {
      this.titleValue = normalizeLiveString(restored.title, "chart title");
      this.hasLegend = restored.hasLegend;
      this.sourceRange = restored.sourceRange ? new Range(worksheet, restored.sourceRange) : null;
      this.positionValue = normalizeChartPosition(restored.position);
      for (const series of restored.series) this.series.add(series.name, series);
    } else if (sourceOrConfig) {
      this.titleValue = normalizeLiveString(sourceOrConfig.title ?? "", "chart title");
      this.hasLegend = sourceOrConfig.hasLegend ?? true;
      for (const series of sourceOrConfig.series ?? []) this.series.add(series.name, series);
    }
  }

  get title(): string {
    return this.titleValue;
  }
  set title(value: string) {
    const normalized = normalizeLiveString(value, "chart title");
    if (normalized === this.titleValue) return;
    this.titleValue = normalized;
    this.worksheet.workbook.markChanged(this.worksheet.id, "drawing");
  }
  get position(): { from: RangeAddress; to: RangeAddress } | null {
    return this.positionValue
      ? {
          from: { ...this.positionValue.from },
          to: { ...this.positionValue.to },
        }
      : null;
  }
  set position(value: { from: RangeAddress; to: RangeAddress } | null) {
    this.positionValue = normalizeChartPosition(value);
    this.worksheet.workbook.markChanged(this.worksheet.id, "drawing");
  }

  setPosition(from: string, to: string): void {
    this.positionValue = {
      from: parseRangeAddress(from),
      to: parseRangeAddress(to),
    };
    this.worksheet.workbook.markChanged(this.worksheet.id, "drawing");
  }
  setData(range: Range): void {
    this.sourceRange = range;
    this.series.clear();
    this.inferSeries(range);
    this.worksheet.workbook.markChanged(this.worksheet.id, "drawing");
  }
  inspectRecord(): Record<string, unknown> {
    return {
      kind: "drawing",
      objectKind: "chart",
      id: this.id,
      sheetId: this.worksheet.id,
      name: this.name,
      chartType: this.type,
      title: this.titleValue,
      sourceRange: this.sourceRange ? formatRangeAddress(this.sourceRange.address) : null,
    };
  }
  serialize(): SerializedChart {
    return {
      id: this.id,
      name: this.name,
      type: this.type,
      title: this.titleValue,
      hasLegend: this.hasLegend,
      sourceRange: this.sourceRange?.address ?? null,
      series: this.series.items.map((series) => series.toJSON()),
      position: this.position,
    };
  }

  private inferSeries(range: Range): void {
    const values = range.values;
    if (values.length < 2 || (values[0]?.length ?? 0) < 2) return;
    const firstRow = values[0]!;
    for (let col = 1; col < firstRow.length; col += 1) {
      const name = String(firstRow[col] ?? `Series ${col}`);
      const series = this.series.add(name);
      series.categoryFormula = `${quoteSheetName(range.worksheet.name)}!$${formatCellAddress({ row: range.address.row + 1, col: range.address.col }).replace(/([A-Z]+)(\d+)/, "$1$$$2")}:$${formatCellAddress({ row: range.address.row + range.address.rowCount - 1, col: range.address.col }).replace(/([A-Z]+)(\d+)/, "$1$$$2")}`;
      series.formula = `${quoteSheetName(range.worksheet.name)}!$${formatCellAddress({ row: range.address.row + 1, col: range.address.col + col }).replace(/([A-Z]+)(\d+)/, "$1$$$2")}:$${formatCellAddress({ row: range.address.row + range.address.rowCount - 1, col: range.address.col + col }).replace(/([A-Z]+)(\d+)/, "$1$$$2")}`;
      series.categories = values.slice(1).map((row) => String(row[0] ?? ""));
      series.values = values.slice(1).map((row) => {
        const value = Number(row[col] ?? 0);
        return Number.isFinite(value) ? value : 0;
      });
    }
  }
}

export class ChartSeriesCollection {
  readonly items: SpreadsheetChartSeries[] = [];
  private attached = false;
  constructor(private readonly workbook: Workbook) {}
  add(name: string, config: Partial<SpreadsheetChartSeriesConfig> = {}): SpreadsheetChartSeries {
    const series = new SpreadsheetChartSeries(name, config);
    if (this.attached) {
      this.workbook[RESERVE_WORKBOOK_RESOURCE]("chartSeries");
      try {
        this.workbook[RESERVE_WORKBOOK_RESOURCE]("chartPoints", series.pointCount);
      } catch (cause) {
        this.workbook[RELEASE_WORKBOOK_RESOURCE]("chartSeries");
        throw cause;
      }
    }
    series[CONNECT_CHART_POINT_COUNTER]((delta) => this.adjustPoints(delta));
    this.items.push(series);
    return series;
  }
  clear(): void {
    if (this.attached && this.items.length > 0) {
      this.workbook[RELEASE_WORKBOOK_RESOURCE]("chartSeries", this.items.length);
      this.workbook[RELEASE_WORKBOOK_RESOURCE](
        "chartPoints",
        this.items.reduce((count, series) => count + series.pointCount, 0),
      );
    }
    this.items.length = 0;
  }
  attach(): void {
    if (this.attached) return;
    const points = this.items.reduce((count, series) => count + series.pointCount, 0);
    this.workbook[RESERVE_WORKBOOK_RESOURCE]("chartSeries", this.items.length);
    try {
      this.workbook[RESERVE_WORKBOOK_RESOURCE]("chartPoints", points);
    } catch (cause) {
      this.workbook[RELEASE_WORKBOOK_RESOURCE]("chartSeries", this.items.length);
      throw cause;
    }
    this.attached = true;
  }
  detach(): void {
    if (!this.attached) return;
    this.workbook[RELEASE_WORKBOOK_RESOURCE]("chartSeries", this.items.length);
    this.workbook[RELEASE_WORKBOOK_RESOURCE](
      "chartPoints",
      this.items.reduce((count, series) => count + series.pointCount, 0),
    );
    this.attached = false;
  }
  private adjustPoints(delta: number): void {
    if (!this.attached || delta === 0) return;
    if (delta > 0) {
      this.workbook[RESERVE_WORKBOOK_RESOURCE]("chartPoints", delta);
    } else {
      this.workbook[RELEASE_WORKBOOK_RESOURCE]("chartPoints", -delta);
    }
  }
}

export class SpreadsheetChartSeries {
  private nameValue = "";
  private formulaValue: string | undefined;
  private categoryFormulaValue: string | undefined;
  private valuesValue: number[] | undefined;
  private categoriesValue: Array<string | number> | undefined;
  private fillValue: string | undefined;
  private onPointCountChange: (delta: number) => void = () => {};

  constructor(name: string, config: Partial<SpreadsheetChartSeriesConfig> = {}) {
    const record = snapshotRecord(
      config,
      "chart series",
      [],
      ["name", "formula", "categoryFormula", "values", "categories", "fill"],
    );
    this.name = name;
    if (record.formula !== undefined) this.formula = record.formula as string;
    if (record.categoryFormula !== undefined) {
      this.categoryFormula = record.categoryFormula as string;
    }
    if (record.values !== undefined) this.values = record.values as number[];
    if (record.categories !== undefined) {
      this.categories = record.categories as Array<string | number>;
    }
    if (record.fill !== undefined) this.fill = record.fill as string;
  }

  get name(): string {
    return this.nameValue;
  }
  set name(value: string) {
    this.nameValue = normalizeLiveString(value, "chart series name");
  }
  get formula(): string | undefined {
    return this.formulaValue;
  }
  set formula(value: string | undefined) {
    this.formulaValue = normalizeLiveFormula(value, "chart series formula");
  }
  get categoryFormula(): string | undefined {
    return this.categoryFormulaValue;
  }
  set categoryFormula(value: string | undefined) {
    this.categoryFormulaValue = normalizeLiveFormula(value, "chart series category formula");
  }
  get values(): number[] | undefined {
    return this.valuesValue?.slice();
  }
  set values(value: number[] | undefined) {
    if (value === undefined) {
      this.onPointCountChange(-(this.valuesValue?.length ?? 0));
      this.valuesValue = undefined;
      return;
    }
    const entries = snapshotArray(
      value,
      "chart series values",
      SPREADSHEET_SNAPSHOT_LIMITS.chartPointsTotal,
    );
    const normalized = entries.map((entry, index) =>
      snapshotFiniteNumber(entry, `chart series values[${index}]`),
    );
    if (this.categoriesValue && normalized.length !== this.categoriesValue.length) {
      throw new Error("Chart series values and categories must have equal length");
    }
    this.onPointCountChange(normalized.length - (this.valuesValue?.length ?? 0));
    this.valuesValue = normalized;
  }
  get categories(): Array<string | number> | undefined {
    return this.categoriesValue?.slice();
  }
  set categories(value: Array<string | number> | undefined) {
    if (value === undefined) {
      this.onPointCountChange(-(this.categoriesValue?.length ?? 0));
      this.categoriesValue = undefined;
      return;
    }
    const entries = snapshotArray(
      value,
      "chart series categories",
      SPREADSHEET_SNAPSHOT_LIMITS.chartPointsTotal,
    );
    const normalized = entries.map((entry, index) => {
      if (typeof entry === "string") {
        return normalizeLiveString(entry, `chart series categories[${index}]`);
      }
      return snapshotFiniteNumber(entry, `chart series categories[${index}]`);
    });
    if (this.valuesValue && normalized.length !== this.valuesValue.length) {
      throw new Error("Chart series values and categories must have equal length");
    }
    this.onPointCountChange(normalized.length - (this.categoriesValue?.length ?? 0));
    this.categoriesValue = normalized;
  }
  get fill(): string | undefined {
    return this.fillValue;
  }
  set fill(value: string | undefined) {
    this.fillValue =
      value === undefined ? undefined : normalizeLiveString(value, "chart series fill");
  }

  get pointCount(): number {
    return (this.valuesValue?.length ?? 0) + (this.categoriesValue?.length ?? 0);
  }

  [CONNECT_CHART_POINT_COUNTER](counter: (delta: number) => void): void {
    this.onPointCountChange = counter;
  }

  toJSON(): SpreadsheetChartSeriesConfig {
    return {
      name: this.nameValue,
      ...(this.formulaValue ? { formula: this.formulaValue } : {}),
      ...(this.categoryFormulaValue ? { categoryFormula: this.categoryFormulaValue } : {}),
      ...(this.valuesValue ? { values: [...this.valuesValue] } : {}),
      ...(this.categoriesValue ? { categories: [...this.categoriesValue] } : {}),
      ...(this.fillValue ? { fill: this.fillValue } : {}),
    };
  }
}

function normalizeChartPosition(value: unknown): { from: RangeAddress; to: RangeAddress } | null {
  if (value === null) return null;
  const position = snapshotRecord(value, "chart position", ["from", "to"]);
  const from = Object.freeze(validateSnapshotRange(position.from, "chart position.from"));
  const to = Object.freeze(validateSnapshotRange(position.to, "chart position.to"));
  return Object.freeze({ from, to });
}

function isSerializedChart(value: unknown): value is SerializedChart {
  return Boolean(value && typeof value === "object" && "id" in value && "sourceRange" in value);
}
