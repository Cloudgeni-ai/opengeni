import { type RangeAddress, formatRangeAddress } from "../spreadsheet-address";
import type {
  SpreadsheetSparklineAxisOptions,
  SpreadsheetSparklineMarkersOptions,
  SpreadsheetSparklineType,
} from "../spreadsheet-types";
import type { SparklineConfig } from "./contract";
import { RELEASE_WORKBOOK_RESOURCE, RESERVE_WORKBOOK_RESOURCE } from "./internal";
import { Range } from "./range";
import { rangesOverlap } from "./references";
import { SPREADSHEET_SNAPSHOT_LIMITS, type SerializedSparklineGroup } from "./serialized";
import { snapshotInteger, snapshotLimit } from "./snapshot-values";
import {
  normalizeSparklineAxis,
  normalizeSparklineColor,
  normalizeSparklineConfig,
  normalizeSparklineLineWeight,
  normalizeSparklineMarkers,
  normalizeSparklineType,
  sparklineDimensions,
} from "./sparkline-config";
import type { Worksheet } from "./worksheet";

export class SparklineGroupCollection {
  readonly items: SparklineGroup[] = [];
  private targetCellCount = 0;
  private sourcePointCount = 0;

  constructor(private readonly worksheet: Worksheet) {}

  add(config: SparklineConfig): SparklineGroup {
    const normalized = normalizeSparklineConfig(this.worksheet, config);
    return this.insert(normalized, true);
  }

  deleteAll(): void {
    if (this.items.length === 0) return;
    const workbook = this.worksheet.workbook;
    workbook[RELEASE_WORKBOOK_RESOURCE]("sparklineGroups", this.items.length);
    workbook[RELEASE_WORKBOOK_RESOURCE]("sparklineCells", this.targetCellCount);
    workbook[RELEASE_WORKBOOK_RESOURCE]("sparklinePoints", this.sourcePointCount);
    this.items.length = 0;
    this.targetCellCount = 0;
    this.sourcePointCount = 0;
    workbook.markChanged(this.worksheet.id, "drawing");
  }

  removeInRange(range: RangeAddress): void {
    const matches = this.items.filter((group) => rangesOverlap(group.targetRange.address, range));
    if (matches.length === 0) return;
    this.worksheet.workbook.transact(() => {
      for (const group of matches) this.remove(group);
    });
  }

  remove(group: SparklineGroup): void {
    const index = this.items.indexOf(group);
    if (index < 0) return;
    const usage = group.resourceUsage;
    this.items.splice(index, 1);
    this.targetCellCount -= usage.targetCells;
    this.sourcePointCount -= usage.readPoints;
    const workbook = this.worksheet.workbook;
    workbook[RELEASE_WORKBOOK_RESOURCE]("sparklineGroups");
    workbook[RELEASE_WORKBOOK_RESOURCE]("sparklineCells", usage.targetCells);
    workbook[RELEASE_WORKBOOK_RESOURCE]("sparklinePoints", usage.readPoints);
    workbook.markChanged(this.worksheet.id, "drawing");
  }

  restore(serialized: SerializedSparklineGroup): void {
    const sourceSheet = this.worksheet.workbook.worksheets.getItem(serialized.sourceData.sheetId);
    const dateAxisSheet = serialized.dateAxisRange
      ? this.worksheet.workbook.worksheets.getItem(serialized.dateAxisRange.sheetId)
      : null;
    this.insert(
      {
        existingId: serialized.id,
        type: serialized.type,
        targetRange: new Range(this.worksheet, serialized.targetRange),
        sourceData: new Range(sourceSheet, serialized.sourceData.address),
        dateAxisRange: serialized.dateAxisRange
          ? new Range(dateAxisSheet!, serialized.dateAxisRange.address)
          : null,
        lineWeight: serialized.lineWeight,
        displayHidden: serialized.displayHidden,
        displayEmptyCellsAs: serialized.displayEmptyCellsAs,
        seriesColor: serialized.seriesColor,
        negativeColor: serialized.negativeColor,
        axisColor: serialized.axisColor,
        markersColor: serialized.markersColor,
        firstMarkerColor: serialized.firstMarkerColor,
        lastMarkerColor: serialized.lastMarkerColor,
        highMarkerColor: serialized.highMarkerColor,
        lowMarkerColor: serialized.lowMarkerColor,
        markers: Object.freeze({ ...serialized.markers }),
        axis: Object.freeze({ ...serialized.axis }),
      },
      false,
    );
  }

  private insert(state: NormalizedSparklineGroup, markChanged: boolean): SparklineGroup {
    snapshotLimit(
      "worksheet sparkline group count",
      this.items.length + 1,
      SPREADSHEET_SNAPSHOT_LIMITS.sparklineGroupsPerSheet,
    );
    if (
      this.items.some((group) =>
        rangesOverlap(group.targetRange.address, state.targetRange.address),
      )
    ) {
      throw new Error("Sparkline target range overlaps an existing sparkline group");
    }
    const dimensions = sparklineDimensions(
      state.targetRange.address,
      state.sourceData.address,
      state.dateAxisRange?.address ?? null,
      "sparkline",
    );
    const readPoints =
      dimensions.sourcePoints + (state.dateAxisRange ? dimensions.pointsPerSparkline : 0);
    snapshotLimit(
      "worksheet sparkline cell count",
      this.targetCellCount + dimensions.targetCells,
      SPREADSHEET_SNAPSHOT_LIMITS.sparklineCellsPerSheet,
    );
    snapshotLimit(
      "worksheet sparkline source point count",
      this.sourcePointCount + readPoints,
      SPREADSHEET_SNAPSHOT_LIMITS.sparklinePointsPerSheet,
    );

    const workbook = this.worksheet.workbook;
    workbook[RESERVE_WORKBOOK_RESOURCE]("sparklineGroups");
    try {
      workbook[RESERVE_WORKBOOK_RESOURCE]("sparklineCells", dimensions.targetCells);
      try {
        workbook[RESERVE_WORKBOOK_RESOURCE]("sparklinePoints", readPoints);
      } catch (cause) {
        workbook[RELEASE_WORKBOOK_RESOURCE]("sparklineCells", dimensions.targetCells);
        throw cause;
      }
    } catch (cause) {
      workbook[RELEASE_WORKBOOK_RESOURCE]("sparklineGroups");
      throw cause;
    }

    let group: SparklineGroup;
    try {
      group = new SparklineGroup(this, this.worksheet, state, {
        targetCells: dimensions.targetCells,
        readPoints,
        pointsPerSparkline: dimensions.pointsPerSparkline,
      });
    } catch (cause) {
      workbook[RELEASE_WORKBOOK_RESOURCE]("sparklineGroups");
      workbook[RELEASE_WORKBOOK_RESOURCE]("sparklineCells", dimensions.targetCells);
      workbook[RELEASE_WORKBOOK_RESOURCE]("sparklinePoints", readPoints);
      throw cause;
    }
    this.items.push(group);
    this.targetCellCount += dimensions.targetCells;
    this.sourcePointCount += readPoints;
    if (markChanged) workbook.markChanged(this.worksheet.id, "drawing");
    return group;
  }
}

export type NormalizedSparklineGroup = {
  existingId?: string;
  type: SpreadsheetSparklineType;
  targetRange: Range;
  sourceData: Range;
  dateAxisRange: Range | null;
  lineWeight: number;
  displayHidden: boolean;
  displayEmptyCellsAs: 0 | 1 | 2;
  seriesColor: string | null;
  negativeColor: string | null;
  axisColor: string | null;
  markersColor: string | null;
  firstMarkerColor: string | null;
  lastMarkerColor: string | null;
  highMarkerColor: string | null;
  lowMarkerColor: string | null;
  markers: Readonly<Required<SpreadsheetSparklineMarkersOptions>>;
  axis: Readonly<{
    showAxis: boolean;
    manualMin: number | null;
    manualMax: number | null;
    rightToLeft: boolean;
  }>;
};

export class SparklineGroup {
  readonly id: string;
  readonly targetRange: Range;
  readonly sourceData: Range;
  readonly dateAxisRange: Range | null;
  readonly resourceUsage: Readonly<{
    targetCells: number;
    readPoints: number;
    pointsPerSparkline: number;
  }>;
  private typeValue: SpreadsheetSparklineType;
  private lineWeightValue: number;
  private displayHiddenValue: boolean;
  private displayEmptyCellsAsValue: 0 | 1 | 2;
  private seriesColorValue: string | null;
  private negativeColorValue: string | null;
  private axisColorValue: string | null;
  private markersColorValue: string | null;
  private firstMarkerColorValue: string | null;
  private lastMarkerColorValue: string | null;
  private highMarkerColorValue: string | null;
  private lowMarkerColorValue: string | null;
  private markersValue: Readonly<Required<SpreadsheetSparklineMarkersOptions>>;
  private axisValue: Readonly<{
    showAxis: boolean;
    manualMin: number | null;
    manualMax: number | null;
    rightToLeft: boolean;
  }>;

  constructor(
    private readonly collection: SparklineGroupCollection,
    private readonly worksheet: Worksheet,
    state: NormalizedSparklineGroup,
    usage: { targetCells: number; readPoints: number; pointsPerSparkline: number },
  ) {
    this.id = state.existingId ?? worksheet.workbook.allocateId("sp", this);
    if (state.existingId) worksheet.workbook.registerId(state.existingId, this);
    this.typeValue = state.type;
    this.targetRange = state.targetRange;
    this.sourceData = state.sourceData;
    this.dateAxisRange = state.dateAxisRange;
    this.lineWeightValue = state.lineWeight;
    this.displayHiddenValue = state.displayHidden;
    this.displayEmptyCellsAsValue = state.displayEmptyCellsAs;
    this.seriesColorValue = state.seriesColor;
    this.negativeColorValue = state.negativeColor;
    this.axisColorValue = state.axisColor;
    this.markersColorValue = state.markersColor;
    this.firstMarkerColorValue = state.firstMarkerColor;
    this.lastMarkerColorValue = state.lastMarkerColor;
    this.highMarkerColorValue = state.highMarkerColor;
    this.lowMarkerColorValue = state.lowMarkerColor;
    this.markersValue = state.markers;
    this.axisValue = state.axis;
    this.resourceUsage = Object.freeze({ ...usage });
  }

  get type(): SpreadsheetSparklineType {
    return this.typeValue;
  }
  set type(value: SpreadsheetSparklineType) {
    const normalized = normalizeSparklineType(value);
    if (normalized === this.typeValue) return;
    this.typeValue = normalized;
    this.changed();
  }
  get lineWeight(): number {
    return this.lineWeightValue;
  }
  set lineWeight(value: number) {
    const normalized = normalizeSparklineLineWeight(value);
    if (normalized === this.lineWeightValue) return;
    this.lineWeightValue = normalized;
    this.changed();
  }
  get displayHidden(): boolean {
    return this.displayHiddenValue;
  }
  set displayHidden(value: boolean) {
    if (typeof value !== "boolean") throw new TypeError("sparkline displayHidden must be boolean");
    if (value === this.displayHiddenValue) return;
    this.displayHiddenValue = value;
    this.changed();
  }
  get displayEmptyCellsAs(): 0 | 1 | 2 {
    return this.displayEmptyCellsAsValue;
  }
  set displayEmptyCellsAs(value: 0 | 1 | 2) {
    const normalized = snapshotInteger(value, "sparkline displayEmptyCellsAs", 0, 2) as 0 | 1 | 2;
    if (normalized === this.displayEmptyCellsAsValue) return;
    this.displayEmptyCellsAsValue = normalized;
    this.changed();
  }

  get seriesColor(): string | undefined {
    return this.seriesColorValue ?? undefined;
  }
  set seriesColor(value: string | undefined) {
    this.setColor("seriesColorValue", value, "series color");
  }
  get negativeColor(): string | undefined {
    return this.negativeColorValue ?? undefined;
  }
  set negativeColor(value: string | undefined) {
    this.setColor("negativeColorValue", value, "negative color");
  }
  get axisColor(): string | undefined {
    return this.axisColorValue ?? undefined;
  }
  set axisColor(value: string | undefined) {
    this.setColor("axisColorValue", value, "axis color");
  }
  get markersColor(): string | undefined {
    return this.markersColorValue ?? undefined;
  }
  set markersColor(value: string | undefined) {
    this.setColor("markersColorValue", value, "markers color");
  }
  get firstMarkerColor(): string | undefined {
    return this.firstMarkerColorValue ?? undefined;
  }
  set firstMarkerColor(value: string | undefined) {
    this.setColor("firstMarkerColorValue", value, "first marker color");
  }
  get lastMarkerColor(): string | undefined {
    return this.lastMarkerColorValue ?? undefined;
  }
  set lastMarkerColor(value: string | undefined) {
    this.setColor("lastMarkerColorValue", value, "last marker color");
  }
  get highMarkerColor(): string | undefined {
    return this.highMarkerColorValue ?? undefined;
  }
  set highMarkerColor(value: string | undefined) {
    this.setColor("highMarkerColorValue", value, "high marker color");
  }
  get lowMarkerColor(): string | undefined {
    return this.lowMarkerColorValue ?? undefined;
  }
  set lowMarkerColor(value: string | undefined) {
    this.setColor("lowMarkerColorValue", value, "low marker color");
  }
  get markers(): Readonly<Required<SpreadsheetSparklineMarkersOptions>> {
    return this.markersValue;
  }
  set markers(value: SpreadsheetSparklineMarkersOptions) {
    this.markersValue = normalizeSparklineMarkers(value);
    this.changed();
  }
  get axis(): Readonly<SpreadsheetSparklineAxisOptions> {
    return Object.freeze({
      showAxis: this.axisValue.showAxis,
      ...(this.axisValue.manualMin === null ? {} : { manualMin: this.axisValue.manualMin }),
      ...(this.axisValue.manualMax === null ? {} : { manualMax: this.axisValue.manualMax }),
      rightToLeft: this.axisValue.rightToLeft,
    });
  }
  set axis(value: SpreadsheetSparklineAxisOptions) {
    this.axisValue = normalizeSparklineAxis(value);
    this.changed();
  }

  delete(): void {
    this.collection.remove(this);
  }

  valuesForTargetCell(row: number, col: number): readonly (number | null)[] {
    const target = this.targetRange.address;
    if (
      row < target.row ||
      col < target.col ||
      row >= target.row + target.rowCount ||
      col >= target.col + target.colCount
    ) {
      return [];
    }
    const source = this.sourceData.address;
    const targetIndex =
      target.rowCount > 1 ? row - target.row : target.colCount > 1 ? col - target.col : 0;
    const values: Array<number | null> = [];
    if (this.resourceUsage.targetCells === 1) {
      if (source.rowCount === 1) {
        for (let offset = 0; offset < source.colCount; offset += 1) {
          values.push(this.numericValueAt(source.row, source.col + offset));
        }
      } else {
        for (let offset = 0; offset < source.rowCount; offset += 1) {
          values.push(this.numericValueAt(source.row + offset, source.col));
        }
      }
    } else if (target.rowCount > 1) {
      for (let offset = 0; offset < source.colCount; offset += 1) {
        values.push(this.numericValueAt(source.row + targetIndex, source.col + offset));
      }
    } else {
      for (let offset = 0; offset < source.rowCount; offset += 1) {
        values.push(this.numericValueAt(source.row + offset, source.col + targetIndex));
      }
    }
    if (this.displayEmptyCellsAsValue === 1) {
      return values.map((value) => value ?? 0);
    }
    return values;
  }

  dateAxisValues(): readonly (number | null)[] | null {
    if (!this.dateAxisRange) return null;
    const address = this.dateAxisRange.address;
    const values: Array<number | null> = [];
    const append = (row: number, col: number): void => {
      const value = this.dateAxisRange!.worksheet.workbook.valueAt(this.dateAxisRange!.worksheet, {
        row,
        col,
      });
      values.push(
        typeof value === "number" && Number.isFinite(value)
          ? value
          : value instanceof Date
            ? Date.prototype.getTime.call(value)
            : null,
      );
    };
    if (address.rowCount === 1) {
      for (let offset = 0; offset < address.colCount; offset += 1)
        append(address.row, address.col + offset);
    } else {
      for (let offset = 0; offset < address.rowCount; offset += 1)
        append(address.row + offset, address.col);
    }
    return values;
  }

  inspectRecord(): Record<string, unknown> {
    return {
      kind: "drawing",
      objectKind: "sparklineGroup",
      id: this.id,
      sheetId: this.worksheet.id,
      type: this.typeValue,
      targetRange: formatRangeAddress(this.targetRange.address),
      sourceData: {
        sheetId: this.sourceData.worksheet.id,
        sheetName: this.sourceData.worksheet.name,
        range: formatRangeAddress(this.sourceData.address),
      },
      dateAxisRange: this.dateAxisRange
        ? {
            sheetId: this.dateAxisRange.worksheet.id,
            sheetName: this.dateAxisRange.worksheet.name,
            range: formatRangeAddress(this.dateAxisRange.address),
          }
        : null,
      targetCells: this.resourceUsage.targetCells,
      pointsPerSparkline: this.resourceUsage.pointsPerSparkline,
      lineWeight: this.lineWeightValue,
      displayHidden: this.displayHiddenValue,
      displayEmptyCellsAs: this.displayEmptyCellsAsValue,
      colors: {
        series: this.seriesColorValue,
        negative: this.negativeColorValue,
        axis: this.axisColorValue,
        markers: this.markersColorValue,
        first: this.firstMarkerColorValue,
        last: this.lastMarkerColorValue,
        high: this.highMarkerColorValue,
        low: this.lowMarkerColorValue,
      },
      markers: this.markersValue,
      axis: this.axis,
    };
  }

  serialize(): SerializedSparklineGroup {
    return {
      id: this.id,
      type: this.typeValue,
      targetRange: { ...this.targetRange.address },
      sourceData: {
        sheetId: this.sourceData.worksheet.id,
        address: { ...this.sourceData.address },
      },
      dateAxisRange: this.dateAxisRange
        ? {
            sheetId: this.dateAxisRange.worksheet.id,
            address: { ...this.dateAxisRange.address },
          }
        : null,
      lineWeight: this.lineWeightValue,
      displayHidden: this.displayHiddenValue,
      displayEmptyCellsAs: this.displayEmptyCellsAsValue,
      seriesColor: this.seriesColorValue,
      negativeColor: this.negativeColorValue,
      axisColor: this.axisColorValue,
      markersColor: this.markersColorValue,
      firstMarkerColor: this.firstMarkerColorValue,
      lastMarkerColor: this.lastMarkerColorValue,
      highMarkerColor: this.highMarkerColorValue,
      lowMarkerColor: this.lowMarkerColorValue,
      markers: { ...this.markersValue },
      axis: { ...this.axisValue },
    };
  }

  private numericValueAt(row: number, col: number): number | null {
    const value = this.sourceData.worksheet.workbook.valueAt(this.sourceData.worksheet, {
      row,
      col,
    });
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  private setColor(
    key:
      | "seriesColorValue"
      | "negativeColorValue"
      | "axisColorValue"
      | "markersColorValue"
      | "firstMarkerColorValue"
      | "lastMarkerColorValue"
      | "highMarkerColorValue"
      | "lowMarkerColorValue",
    value: string | undefined,
    label: string,
  ): void {
    const normalized = value === undefined ? null : normalizeSparklineColor(value, label);
    if (this[key] === normalized) return;
    this[key] = normalized;
    this.changed();
  }

  private changed(): void {
    this.worksheet.workbook.markChanged(this.worksheet.id, "drawing");
  }
}
