import { normalizeLiveString } from "./cell-values";

const CONDITIONAL_FORMAT_RULE_TYPES = new Map<string, string>([
  ["cellis", "cellIs"],
  ["cellvalue", "cellIs"],
  ["custom", "expression"],
  ["expression", "expression"],
  ["colorscale", "colorScale"],
  ["databar", "dataBar"],
  ["iconset", "iconSet"],
  ["containstext", "containsText"],
  ["notcontainstext", "notContainsText"],
  ["beginswith", "beginsWith"],
  ["endswith", "endsWith"],
  ["containsblanks", "containsBlanks"],
  ["notcontainsblanks", "notContainsBlanks"],
  ["containserrors", "containsErrors"],
  ["notcontainserrors", "notContainsErrors"],
  ["duplicatevalues", "duplicateValues"],
  ["uniquevalues", "uniqueValues"],
  ["timeperiod", "timePeriod"],
  ["top10", "top10"],
  ["aboveaverage", "aboveAverage"],
]);

export function normalizeConditionalFormatRuleType(value: unknown): string {
  const raw = normalizeLiveString(value, "conditional format rule type");
  const normalized = CONDITIONAL_FORMAT_RULE_TYPES.get(raw.toLowerCase());
  if (!normalized) throw new TypeError(`Unsupported conditional format rule type: ${raw}`);
  return normalized;
}
