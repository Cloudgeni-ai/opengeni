import type { SpreadsheetRecalculationLimits } from "./contract";
import { SPREADSHEET_RECALCULATION_LIMITS } from "./serialized";

export function resolveRecalculationLimits(
  overrides: Partial<SpreadsheetRecalculationLimits> = {},
): Readonly<SpreadsheetRecalculationLimits> {
  for (const name of Object.keys(overrides)) {
    if (!Object.hasOwn(SPREADSHEET_RECALCULATION_LIMITS, name)) {
      throw new TypeError(`Unknown recalculation limit: ${name}`);
    }
  }
  const limits = { ...SPREADSHEET_RECALCULATION_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    const hardMaximum =
      SPREADSHEET_RECALCULATION_LIMITS[name as keyof SpreadsheetRecalculationLimits];
    if (!Number.isSafeInteger(value) || value <= 0 || value > hardMaximum) {
      throw new TypeError(`${name} must be a positive safe integer no greater than ${hardMaximum}`);
    }
  }
  return Object.freeze(limits);
}
