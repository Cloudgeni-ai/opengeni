import type { EditableArtifactResource } from "@opengeni/sdk";
import type { OpenGeniMessageKey, OpenGeniText } from "../../messages/runtime";

/** Words for each kind of content an Office import can leave out. */
const LEFT_OUT_LABELS = new Map<string, OpenGeniMessageKey>([
  ["table_features", "artifacts.importLeftOut.tableFeatures"],
  ["comments", "artifacts.importLeftOut.comments"],
  ["charts", "artifacts.importLeftOut.charts"],
  ["pictures", "artifacts.importLeftOut.pictures"],
  ["shapes", "artifacts.importLeftOut.shapes"],
  ["formatting", "artifacts.importLeftOut.formatting"],
  ["merged_cells", "artifacts.importLeftOut.mergedCells"],
  ["frozen_panes", "artifacts.importLeftOut.frozenPanes"],
  ["input_rules", "artifacts.importLeftOut.inputRules"],
  ["filters", "artifacts.importLeftOut.filters"],
  ["protection", "artifacts.importLeftOut.protection"],
  ["page_setup", "artifacts.importLeftOut.pageSetup"],
  ["named_ranges", "artifacts.importLeftOut.namedRanges"],
  ["groups", "artifacts.importLeftOut.groups"],
  ["clickable_links", "artifacts.importLeftOut.clickableLinks"],
  ["formulas", "artifacts.importLeftOut.formulas"],
  ["typography", "artifacts.importLeftOut.typography"],
  ["language", "artifacts.importLeftOut.language"],
  ["east_asian_fonts", "artifacts.importLeftOut.eastAsianFonts"],
]);

/**
 * "Left out on import: charts and comments. Hidden rows, columns and sheets are now visible.";
 * null when there is nothing to say.
 */
export function importLeftOutLine(
  t: OpenGeniText,
  kinds: readonly string[] | undefined,
  formulas?: EditableArtifactResource["importFormulaValues"],
): string | null {
  // A newer server can name kinds this version has no words for.
  const labels = (kinds ?? []).flatMap((kind) => {
    const key = LEFT_OUT_LABELS.get(kind);
    return key ? [t(key as "artifacts.importLeftOut.charts")] : [];
  });
  const sentences = [
    ...(labels.length > 0
      ? [t("artifacts.importLeftOut.line", { kinds: joinWords(t.locale, labels) })]
      : []),
    // Not lost but uncovered: the hidden content itself was imported.
    ...(kinds?.includes("hidden_state") ? [t("artifacts.importLeftOut.nowVisible")] : []),
    ...(formulas?.saved.cells.length
      ? [t("artifacts.importLeftOut.savedValues", { cells: cellList(t, formulas.saved) })]
      : []),
    ...(formulas?.empty.cells.length
      ? [t("artifacts.importLeftOut.noSavedValues", { cells: cellList(t, formulas.empty) })]
      : []),
    ...(formulas?.dates?.cells.length
      ? [t("artifacts.importLeftOut.unclearDates", { cells: cellList(t, formulas.dates) })]
      : []),
  ];
  return sentences.length > 0 ? sentences.join(" ") : null;
}

function cellList(
  t: OpenGeniText,
  { cells, more }: NonNullable<EditableArtifactResource["importFormulaValues"]>["saved"],
): string {
  return joinWords(t.locale, [
    ...cells,
    ...(more > 0 ? [t("artifacts.importLeftOut.moreCells", { count: more })] : []),
  ]);
}

function joinWords(locale: string | undefined, words: readonly string[]): string {
  try {
    return new Intl.ListFormat(locale, { type: "conjunction" }).format(words);
  } catch {
    return words.join(", ");
  }
}
