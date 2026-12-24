import { type RangeAddress, parseRangeAddress } from "../spreadsheet-address";
import type { ConditionalFormatConfig, DataValidationConfig } from "../spreadsheet-types";
import { RELEASE_WORKBOOK_RESOURCE, RESERVE_WORKBOOK_RESOURCE } from "./internal";
import { sameRange } from "./references";
import { normalizeConditionalFormatRuleType } from "./rule-types";
import {
  SPREADSHEET_SNAPSHOT_LIMITS,
  type SerializedConditionalFormatting,
  type SerializedDataValidation,
} from "./serialized";
import { normalizeConfigRecord } from "./snapshot-config";
import { snapshotLimit } from "./snapshot-values";
import type { Worksheet } from "./worksheet";

function rangeKey(range: RangeAddress): string {
  return `${range.row}:${range.col}:${range.rowCount}:${range.colCount}`;
}

export class DataValidationCollection {
  private readonly entries: Array<{
    range: RangeAddress;
    config: DataValidationConfig;
  }> = [];
  /** Ranges in `entries`, so adding a new one doesn't search them all. */
  private readonly ranges = new Set<string>();
  constructor(private readonly worksheet: Worksheet) {}
  add(input: { range: string; rule: Record<string, unknown> }): void {
    const range = parseRangeAddress(input.range);
    const config = Object.freeze({
      rule: normalizeConfigRecord(input.rule, "data validation rule"),
    });
    const key = rangeKey(range);
    const index = this.ranges.has(key)
      ? this.entries.findIndex((entry) => sameRange(entry.range, range))
      : -1;
    if (index < 0) {
      snapshotLimit(
        "worksheet data validation count",
        this.entries.length + 1,
        SPREADSHEET_SNAPSHOT_LIMITS.dataValidationsPerSheet,
      );
      this.worksheet.workbook[RESERVE_WORKBOOK_RESOURCE]("dataValidations");
      this.entries.push({ range: Object.freeze({ ...range }), config });
      this.ranges.add(key);
    } else {
      this.entries[index] = { range: Object.freeze({ ...range }), config };
    }
    this.worksheet.workbook.markChanged(this.worksheet.id, "structure");
  }
  get(range: RangeAddress): DataValidationConfig | null {
    const config = this.entries.find((entry) => sameRange(entry.range, range))?.config;
    return config ? structuredClone(config) : null;
  }
  remove(range: RangeAddress): void {
    const index = this.entries.findIndex((entry) => sameRange(entry.range, range));
    if (index >= 0) {
      this.entries.splice(index, 1);
      // A restored snapshot may hold the same range twice.
      if (!this.entries.some((entry) => sameRange(entry.range, range))) {
        this.ranges.delete(rangeKey(range));
      }
      this.worksheet.workbook[RELEASE_WORKBOOK_RESOURCE]("dataValidations");
      this.worksheet.workbook.markChanged(this.worksheet.id, "structure");
    }
  }
  all(): readonly { range: RangeAddress; config: DataValidationConfig }[] {
    return this.entries.map((entry) => ({
      range: { ...entry.range },
      config: structuredClone(entry.config),
    }));
  }
  serialize(): SerializedDataValidation[] {
    return this.entries.map((entry) => ({
      range: { ...entry.range },
      config: structuredClone(entry.config),
    }));
  }
  restore(entries: readonly SerializedDataValidation[]): void {
    this.worksheet.workbook[RESERVE_WORKBOOK_RESOURCE]("dataValidations", entries.length);
    for (const entry of entries) {
      this.ranges.add(rangeKey(entry.range));
      this.entries.push({
        range: Object.freeze({ ...entry.range }),
        config: Object.freeze({
          rule: normalizeConfigRecord(entry.config.rule, "restored data validation rule"),
        }),
      });
    }
  }
}

export class ConditionalFormattingCollection {
  private readonly entries: Array<{
    range: RangeAddress;
    ruleType: string;
    config: ConditionalFormatConfig;
  }> = [];
  constructor(private readonly worksheet: Worksheet) {}
  add(range: RangeAddress, ruleType: string, config: ConditionalFormatConfig): void {
    snapshotLimit(
      "worksheet conditional format count",
      this.entries.length + 1,
      SPREADSHEET_SNAPSHOT_LIMITS.conditionalFormatsPerSheet,
    );
    const normalizedRuleType = normalizeConditionalFormatRuleType(ruleType);
    const normalizedConfig = normalizeConfigRecord(config, "conditional format config");
    this.worksheet.workbook[RESERVE_WORKBOOK_RESOURCE]("conditionalFormats");
    this.entries.push({
      range: Object.freeze({ ...range }),
      ruleType: normalizedRuleType,
      config: normalizedConfig,
    });
    this.worksheet.workbook.markChanged(this.worksheet.id, "format");
  }
  clear(range?: RangeAddress): void {
    let removed = 0;
    if (!range) {
      removed = this.entries.length;
      this.entries.length = 0;
    } else {
      let write = 0;
      for (const entry of this.entries)
        if (!sameRange(entry.range, range)) this.entries[write++] = entry;
        else removed += 1;
      this.entries.length = write;
    }
    if (removed === 0) return;
    this.worksheet.workbook[RELEASE_WORKBOOK_RESOURCE]("conditionalFormats", removed);
    this.worksheet.workbook.markChanged(this.worksheet.id, "format");
  }
  all(): readonly {
    range: RangeAddress;
    ruleType: string;
    config: ConditionalFormatConfig;
  }[] {
    return this.entries.map((entry) => ({
      range: { ...entry.range },
      ruleType: entry.ruleType,
      config: structuredClone(entry.config),
    }));
  }
  serialize(): SerializedConditionalFormatting[] {
    return this.entries.map((entry) => ({
      range: { ...entry.range },
      ruleType: entry.ruleType,
      config: structuredClone(entry.config),
    }));
  }
  restore(entries: readonly SerializedConditionalFormatting[]): void {
    this.worksheet.workbook[RESERVE_WORKBOOK_RESOURCE]("conditionalFormats", entries.length);
    for (const entry of entries) {
      this.entries.push({
        range: Object.freeze({ ...entry.range }),
        ruleType: normalizeConditionalFormatRuleType(entry.ruleType),
        config: normalizeConfigRecord(entry.config, "restored conditional format config"),
      });
    }
  }
}
