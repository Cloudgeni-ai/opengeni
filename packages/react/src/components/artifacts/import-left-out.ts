import type { OpenGeniMessageKey, OpenGeniText } from "../../messages/runtime";

/** Words for each kind of content an Office import can leave out. */
const LEFT_OUT_LABELS = new Map<string, OpenGeniMessageKey>([
  ["tables", "artifacts.importLeftOut.tables"],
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
  ["links", "artifacts.importLeftOut.links"],
  ["hidden_items", "artifacts.importLeftOut.hiddenItems"],
  ["formulas", "artifacts.importLeftOut.formulas"],
  ["typography", "artifacts.importLeftOut.typography"],
  ["language", "artifacts.importLeftOut.language"],
  ["east_asian_fonts", "artifacts.importLeftOut.eastAsianFonts"],
]);

/** "Left out on import: charts and comments"; null when there is nothing to name. */
export function importLeftOutLine(
  t: OpenGeniText,
  kinds: readonly string[] | undefined,
): string | null {
  // A newer server can name kinds this version has no words for.
  const labels = (kinds ?? []).flatMap((kind) => {
    const key = LEFT_OUT_LABELS.get(kind);
    return key ? [t(key as "artifacts.importLeftOut.tables")] : [];
  });
  if (labels.length === 0) return null;
  return t("artifacts.importLeftOut.line", { kinds: joinWords(t.locale, labels) });
}

function joinWords(locale: string | undefined, words: readonly string[]): string {
  try {
    return new Intl.ListFormat(locale, { type: "conjunction" }).format(words);
  } catch {
    return words.join(", ");
  }
}
