import type {
  PresentationFill,
  PresentationLine,
  PresentationPosition,
  PresentationTextStyle,
} from "../presentation";
import { type PptxXmlElement, pptxXmlChild, pptxXmlDescendants } from "../presentation-pptx-xml";
import { type ImportContext } from "./context";
import { parseListStyle } from "./text";

/** What a slide's placeholder takes from its layout, and a layout's from its master. */
export type PlaceholderDefaults = {
  position?: PresentationPosition;
  rotation?: number;
  fill?: PresentationFill;
  line?: PresentationLine;
  textStyle: PresentationTextStyle;
};

export type PlaceholderKey = { type: string; index?: number };

type PlaceholderEntry = { type: string; defaults: PlaceholderDefaults };

/** The placeholders of one master or layout. The first one wins, as in PowerPoint. */
export type PlaceholderTable = {
  kind: "master" | "layout";
  byIndex: Map<number, PlaceholderEntry>;
  byFamily: Map<string, PlaceholderEntry>;
  parent?: PlaceholderTable;
  textStyles: ReadonlyMap<string, PresentationTextStyle>;
};

export function masterPlaceholderTable(
  context: ImportContext,
  masterRoot: PptxXmlElement,
): PlaceholderTable {
  const styles = pptxXmlChild(masterRoot, "txStyles");
  return {
    kind: "master",
    byIndex: new Map(),
    byFamily: new Map(),
    textStyles: new Map([
      ["title", parseListStyle(context, pptxXmlChild(styles, "titleStyle"))],
      ["body", parseListStyle(context, pptxXmlChild(styles, "bodyStyle"))],
      ["other", parseListStyle(context, pptxXmlChild(styles, "otherStyle"))],
    ]),
  };
}

export function layoutPlaceholderTable(parent: PlaceholderTable): PlaceholderTable {
  return {
    kind: "layout",
    byIndex: new Map(),
    byFamily: new Map(),
    parent,
    textStyles: parent.textStyles,
  };
}

export function placeholderElement(
  element: PptxXmlElement,
  nonVisualProperties: string,
): PptxXmlElement | undefined {
  return pptxXmlDescendants(pptxXmlChild(element, nonVisualProperties), "ph")[0];
}

/** A placeholder inherits from the table of its layout or master, if any. */
export function inheritedPlaceholder(
  table: PlaceholderTable | undefined,
  key: PlaceholderKey,
): PlaceholderDefaults | undefined {
  if (!table) return undefined;
  const entry = matchingEntry(table, key);
  if (entry) return entry.defaults;
  return table.parent ? inheritedPlaceholder(table.parent, key) : masterTextDefaults(table, key);
}

/** The master's own placeholders start from its text styles. */
export function masterTextDefaults(
  table: PlaceholderTable,
  key: PlaceholderKey,
): PlaceholderDefaults {
  return { textStyle: table.textStyles.get(textFamily(key.type)) ?? {} };
}

export function recordPlaceholder(
  table: PlaceholderTable,
  key: PlaceholderKey,
  defaults: PlaceholderDefaults,
): void {
  const entry = { type: key.type, defaults };
  const family = placeholderFamily(key.type);
  const index = key.index ?? 0;
  if (!table.byIndex.has(index)) table.byIndex.set(index, entry);
  if (!table.byFamily.has(family)) table.byFamily.set(family, entry);
}

function matchingEntry(table: PlaceholderTable, key: PlaceholderKey): PlaceholderEntry | undefined {
  const family = placeholderFamily(key.type);
  // A master has one placeholder of each family. A layout can have several
  // body placeholders, which only the index tells apart.
  if (table.kind === "master" || family !== "body") return table.byFamily.get(family);
  const indexed = table.byIndex.get(key.index ?? 0);
  if (indexed && placeholderFamily(indexed.type) === "body") return indexed;
  return key.index === undefined ? table.byFamily.get(family) : undefined;
}

function placeholderFamily(type: string): string {
  if (type === "title" || type === "ctrTitle") return "title";
  if (type === "dt" || type === "ftr" || type === "sldNum" || type === "hdr") return type;
  return "body";
}

function textFamily(type: string): string {
  const family = placeholderFamily(type);
  return family === "title" || family === "body" ? family : "other";
}
