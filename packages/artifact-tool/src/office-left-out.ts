/** Kinds of content an Office file can hold that its editable copy does not. */
export const OFFICE_LEFT_OUT_CONTENT = [
  "tables",
  "comments",
  "charts",
  "pictures",
  "shapes",
  "formatting",
  "merged_cells",
  "frozen_panes",
  "input_rules",
  "hidden_items",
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

/** What the import of this artifact left out, in a fixed order; empty when nothing was. */
export function leftOutOnImport(artifact: object): readonly OfficeLeftOutContent[] {
  return LEFT_OUT.get(artifact) ?? [];
}
