import type { EditableArtifactImportFormulaValues } from "@opengeni/contracts/editable-artifacts";

/**
 * Known kinds of content an Office file can hold that its editable copy does not.
 * `hidden_state` means that hidden rows, columns or sheets were kept but are now visible.
 */
export const OFFICE_LEFT_OUT_CONTENT = [
  "table_features",
  "comments",
  "charts",
  "pictures",
  "shapes",
  "formatting",
  "merged_cells",
  "frozen_panes",
  "input_rules",
  "filters",
  "protection",
  "page_setup",
  "named_ranges",
  "groups",
  "clickable_links",
  "hidden_state",
  "formulas",
  "typography",
  "language",
  "east_asian_fonts",
] as const;

export type OfficeLeftOutContent = (typeof OFFICE_LEFT_OUT_CONTENT)[number];

const LEFT_OUT = new WeakMap<object, readonly OfficeLeftOutContent[]>();

export function recordLeftOut(artifact: object, content: ReadonlySet<OfficeLeftOutContent>): void {
  if (content.size > 0)
    LEFT_OUT.set(
      artifact,
      OFFICE_LEFT_OUT_CONTENT.filter((kind) => content.has(kind)),
    );
}

/** The known kinds of content the import of this artifact left out, in a fixed order. */
export function leftOutOnImport(artifact: object): readonly OfficeLeftOutContent[] {
  return LEFT_OUT.get(artifact) ?? [];
}

const FORMULA_VALUES = new WeakMap<object, EditableArtifactImportFormulaValues>();

export function recordFormulaValues(
  artifact: object,
  values: EditableArtifactImportFormulaValues,
): void {
  FORMULA_VALUES.set(artifact, values);
}

/** What the import of this workbook changed about its formulas and saved dates, by cell. */
export function formulaValuesOnImport(
  artifact: object,
): EditableArtifactImportFormulaValues | undefined {
  return FORMULA_VALUES.get(artifact);
}
