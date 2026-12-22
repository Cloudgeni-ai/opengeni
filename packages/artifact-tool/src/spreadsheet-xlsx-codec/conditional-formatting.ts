import type ExcelJS from "exceljs";
import type { Worksheet } from "../spreadsheet";
import { formatRangeAddress, parseRangeAddress } from "../spreadsheet-address";
import { colorFromExcel, colorToArgb } from "./cell-format";
import { SUPPORTED_CONDITIONAL_FORMAT_RULE_TYPES } from "./xml-inspection";

type ExcelConditionalFormatting = {
  ref: string;
  rules: Array<Record<string, unknown>>;
};

export function importConditionalFormattings(
  worksheet: Worksheet,
  source: ExcelJS.Worksheet,
): void {
  const entries =
    (
      source as unknown as {
        conditionalFormattings?: ExcelConditionalFormatting[];
      }
    ).conditionalFormattings ?? [];
  for (const entry of entries) {
    const range = parseRangeAddress(entry.ref);
    for (const sourceRule of entry.rules ?? []) {
      const rule = stripUndefinedProperties(structuredClone(sourceRule));
      const type = rule.type;
      if (typeof type !== "string") throw new TypeError("XLSX conditional format type is missing");
      // Strict preflight records safe, unsupported rule kinds as source-only fidelity. Do not
      // coerce them into a different editable rule.
      if (!SUPPORTED_CONDITIONAL_FORMAT_RULE_TYPES.has(type.toLowerCase())) continue;
      delete rule.type;
      delete rule.priority;
      const formulae = rule.formulae;
      if (Array.isArray(formulae)) {
        const normalizedFormulae = formulae.map(importConditionalFormula);
        rule.formula = normalizedFormulae.length === 1 ? normalizedFormulae[0] : normalizedFormulae;
        delete rule.formulae;
      }
      if (rule.style && typeof rule.style === "object") {
        rule.format = importConditionalStyle(rule.style as Record<string, unknown>);
        delete rule.style;
      }
      worksheet.conditionalFormattings.add(range, type, rule);
    }
  }
}

function stripUndefinedProperties<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedProperties(item)) as T;
  }
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) output[key] = stripUndefinedProperties(item);
    }
    return output as T;
  }
  return value;
}

export function exportConditionalFormattings(
  worksheet: Worksheet,
  target: ExcelJS.Worksheet,
): void {
  const add = (
    target as unknown as {
      addConditionalFormatting: (input: ExcelConditionalFormatting) => void;
    }
  ).addConditionalFormatting.bind(target);
  for (const entry of worksheet.conditionalFormattings.all()) {
    const config = structuredClone(entry.config);
    const formula = config.formula;
    if (formula !== undefined) {
      config.formulae = Array.isArray(formula) ? formula : [formula];
      delete config.formula;
    }
    if (config.format && typeof config.format === "object") {
      config.style = exportConditionalStyle(config.format as Record<string, unknown>);
      delete config.format;
    }
    add({
      ref: formatRangeAddress(entry.range),
      rules: [{ type: entry.ruleType, ...config }],
    });
  }
}

function importConditionalStyle(style: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  const fill = style.fill as
    | { fgColor?: Partial<ExcelJS.Color>; bgColor?: Partial<ExcelJS.Color> }
    | undefined;
  const fillColor = colorFromExcel(fill?.fgColor ?? fill?.bgColor);
  if (fillColor) output.fill = fillColor;
  const font = style.font as
    | (Partial<ExcelJS.Font> & { color?: Partial<ExcelJS.Color> })
    | undefined;
  const fontColor = colorFromExcel(font?.color);
  if (font) {
    const normalizedFont: Record<string, unknown> = {};
    for (const key of ["name", "size", "bold", "italic", "underline"] as const) {
      if (font[key] !== null && font[key] !== undefined) normalizedFont[key] = font[key];
    }
    if (fontColor) normalizedFont.color = fontColor;
    if (Object.keys(normalizedFont).length > 0) output.font = normalizedFont;
  }
  if (style.border && typeof style.border === "object") output.border = style.border;
  if (typeof style.numFmt === "string") output.numberFormat = style.numFmt;
  return output;
}

function importConditionalFormula(value: unknown): unknown {
  if (typeof value === "string" && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?$/.test(value)) {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return value;
}

function exportConditionalStyle(format: Record<string, unknown>): Record<string, unknown> {
  const output = structuredClone(format);
  if (typeof output.fill === "string") {
    output.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: colorToArgb(output.fill) },
    };
  }
  const font = output.font as { color?: unknown } | undefined;
  if (font && typeof font.color === "string") {
    output.font = { ...font, color: { argb: colorToArgb(font.color) } };
  }
  if (output.numberFormat !== undefined && output.numFmt === undefined) {
    output.numFmt = output.numberFormat;
    delete output.numberFormat;
  }
  return output;
}
