import type ExcelJS from "exceljs";
import type { Worksheet } from "../spreadsheet";
import { formatCellAddress } from "../spreadsheet-address";
import { forEachCell } from "./cell-values";
import { ImportedTextLimits, type TextSize } from "./text-limits";

/** Days between the first days of Excel's two date systems. */
const DAYS_BEFORE_1904 = 1_462;

/** Imports each shared rule once and counts the copy every covered cell gets. */
export function dataValidationReader(
  date1904: boolean,
): (worksheet: Worksheet, row: number, col: number, validation: ExcelJS.DataValidation) => void {
  const limits = new ImportedTextLimits("data validation rules");
  const rules = new Map<object, { rule: Record<string, unknown>; size: TextSize }>();
  return (worksheet, row, col, validation) => {
    if (!validation?.type) return;
    let imported = rules.get(validation);
    const repeated = imported !== undefined;
    if (!imported) {
      const rule = importDataValidationRule(validation, date1904);
      imported = { rule, size: ruleSize(rule, limits) };
      rules.set(validation, imported);
    }
    limits.add(repeated ? imported.size.characters : 0, imported.size.bytes);
    worksheet.dataValidations.add({
      range: formatCellAddress({ row, col }),
      rule: imported.rule,
    });
  };
}

/** What each setting or list entry of a rule costs beyond its characters. */
const RULE_ENTRY_CHARACTERS = 16;

function ruleSize(rule: Record<string, unknown>, limits: ImportedTextLimits): TextSize {
  const size = { characters: 0, bytes: 0 };
  for (const value of Object.values(rule)) {
    const entries = Array.isArray(value) ? value : [value];
    for (const entry of entries) {
      size.characters += RULE_ENTRY_CHARACTERS;
      if (typeof entry !== "string") continue;
      size.characters += entry.length;
      size.bytes += limits.bytesOf(entry);
    }
  }
  return size;
}

export function exportDataValidations(worksheet: Worksheet, target: ExcelJS.Worksheet): void {
  for (const entry of worksheet.dataValidations.all()) {
    const validation = exportDataValidationRule(entry.config.rule);
    forEachCell(entry.range, (row, col) => {
      target.getCell(row + 1, col + 1).dataValidation = structuredClone(validation);
    });
  }
}

function importDataValidationRule(
  validation: ExcelJS.DataValidation,
  date1904: boolean,
): Record<string, unknown> {
  const source = structuredClone(validation as unknown as Record<string, unknown>);
  const formulae = source.formulae;
  if (source.type === "list" && Array.isArray(formulae) && formulae.length === 1) {
    const values = inlineValidationValues(formulae[0]);
    if (values) {
      delete source.formulae;
      source.values = values;
    }
  }
  if (source.type === "date" && Array.isArray(formulae)) {
    // ExcelJS reads every rule as if it were in the 1900 system, which is also what it writes.
    const shift = date1904 ? DAYS_BEFORE_1904 * 86_400_000 : 0;
    source.formulae = formulae.map((value) =>
      value instanceof Date ? new Date(value.getTime() + shift).toISOString() : value,
    );
  }
  return source;
}

function exportDataValidationRule(rule: Record<string, unknown>): ExcelJS.DataValidation {
  const output = structuredClone(rule);
  if (Array.isArray(output.values)) {
    if (output.type !== "list" || output.values.some((value) => typeof value !== "string")) {
      throw new TypeError("Data validation values require a list of strings");
    }
    const literal = `"${output.values
      .map((value) => (value as string).replaceAll('"', '""'))
      .join(",")}"`;
    if (literal.length > 255) {
      throw new TypeError("Inline data validation values exceed Excel's 255-character limit");
    }
    output.formulae = [literal];
    delete output.values;
  } else if (!Array.isArray(output.formulae)) {
    const formulae = [];
    if (output.formula1 !== undefined) formulae.push(output.formula1);
    if (output.formula2 !== undefined) formulae.push(output.formula2);
    if (formulae.length > 0) output.formulae = formulae;
    delete output.formula1;
    delete output.formula2;
  }
  return output as unknown as ExcelJS.DataValidation;
}

function inlineValidationValues(value: unknown): string[] | null {
  if (
    typeof value !== "string" ||
    value.length < 2 ||
    !value.startsWith('"') ||
    !value.endsWith('"')
  ) {
    return null;
  }
  const input = value.slice(1, -1);
  const values: string[] = [];
  let current = "";
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index]!;
    if (character === '"' && input[index + 1] === '"') {
      current += '"';
      index += 1;
    } else if (character === ",") {
      values.push(current);
      current = "";
    } else current += character;
  }
  values.push(current);
  return values;
}
