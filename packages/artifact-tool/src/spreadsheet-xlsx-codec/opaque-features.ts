import {
  SUPPORTED_CONDITIONAL_FORMAT_RULE_TYPES,
  isTruthyXml,
  positiveXmlNumber,
  xmlAttributesEqual,
} from "./xml-inspection";

// This runs for every XML element, so nothing it compares with is built per call.
const EXPECTED_THEME_COLORS: Readonly<Record<string, string>> = {
  dk1: "000000",
  lt1: "FFFFFF",
  dk2: "1F497D",
  lt2: "EEECE1",
  accent1: "4F81BD",
  accent2: "C0504D",
  accent3: "9BBB59",
  accent4: "8064A2",
  accent5: "4BACC6",
  accent6: "F79646",
  hlink: "0000FF",
  folHlink: "800080",
};
const WORKSHEET_FEATURES: ReadonlySet<string> = new Set([
  "hyperlinks",
  "hyperlink",
  "sheetProtection",
  "protectedRanges",
  "autoFilter",
  "sortState",
  "printOptions",
  "headerFooter",
  "rowBreaks",
  "colBreaks",
  "selection",
]);
const SUPPORTED_VIEW_ATTRIBUTES: ReadonlySet<string> = new Set(["workbookViewId", "showGridLines"]);
const SUPPORTED_PANE_ATTRIBUTES: ReadonlySet<string> = new Set(["xSplit", "ySplit", "state"]);
const ADVANCED_STYLE_ELEMENTS: ReadonlySet<string> = new Set([
  "gradientFill",
  "protection",
  "vertical",
  "horizontal",
  "strike",
  "outline",
  "shadow",
  "condense",
  "extend",
  "vertAlign",
]);
const ADVANCED_STYLE_ATTRIBUTES: ReadonlySet<string> = new Set([
  "indexed",
  "auto",
  "textRotation",
  "indent",
  "shrinkToFit",
  "readingOrder",
  "justifyLastLine",
  "relativeIndent",
  "diagonalUp",
  "diagonalDown",
]);
const ADVANCED_TABLE_ELEMENTS: ReadonlySet<string> = new Set([
  "calculatedColumnFormula",
  "totalsRowFormula",
  "sortState",
  "filterColumn",
]);
const DRAWING_OBJECTS: ReadonlySet<string> = new Set([
  "sp",
  "grpSp",
  "cxnSp",
  "graphicFrame",
  "absoluteAnchor",
  "twoCellAnchor",
]);
const ROW_METADATA = ["hidden", "outlineLevel", "collapsed", "s", "customFormat"] as const;
const COLUMN_METADATA = ["hidden", "outlineLevel", "collapsed", "style", "bestFit"] as const;

export function detectOpaqueXmlFeature(
  entryName: string,
  localName: string,
  attributes: ReadonlyMap<string, string>,
  stack: readonly string[],
  features: Set<string>,
): void {
  if (/^xl\/charts\//i.test(entryName)) features.add("editable-charts");
  if (/^customXml\//i.test(entryName)) features.add("custom-xml");
  if (/^xl\/comments(?:\/[^/]+|[^/]*)\.xml$/i.test(entryName)) features.add("comment-metadata");
  if (/\.vml$/i.test(entryName)) features.add("comment-layout");

  if (/^xl\/workbook\.xml$/i.test(entryName)) {
    if (localName === "sheet" && (attributes.get("state") ?? "visible") !== "visible") {
      features.add("sheet-visibility");
    }
    if (localName === "definedName" || localName === "definedNames") {
      features.add("defined-names");
    }
    if (localName === "workbookPr" && isTruthyXml(attributes.get("date1904"))) {
      features.add("1904-date-system");
    }
    if (
      localName === "workbookView" &&
      (positiveXmlNumber(attributes.get("activeTab")) ||
        positiveXmlNumber(attributes.get("firstSheet")))
    ) {
      features.add("workbook-view-state");
    }
  }

  if (/^xl\/theme\/[^/]+\.xml$/i.test(entryName)) {
    if (
      (localName === "theme" && attributes.get("name") !== "Office Theme") ||
      (localName === "clrScheme" && attributes.get("name") !== "Office")
    ) {
      features.add("workbook-theme");
    }
    const colorRole = stack.at(-2);
    if ((localName === "sysClr" || localName === "srgbClr") && colorRole) {
      const expected = EXPECTED_THEME_COLORS[colorRole];
      const actual = (attributes.get("lastClr") ?? attributes.get("val"))?.toUpperCase();
      if (expected !== undefined && actual !== expected) features.add("workbook-theme");
    }
    if (localName === "latin") {
      const fontRole = stack.at(-2);
      const expected =
        fontRole === "majorFont" ? "Cambria" : fontRole === "minorFont" ? "Calibri" : undefined;
      if (expected !== undefined && attributes.get("typeface") !== expected) {
        features.add("workbook-theme");
      }
    }
  }

  if (/^xl\/worksheets\/[^/]+\.xml$/i.test(entryName)) {
    if (WORKSHEET_FEATURES.has(localName)) {
      features.add(`worksheet-${localName}`);
    }
    if (
      localName === "pageMargins" &&
      !xmlAttributesEqual(attributes, {
        left: "0.7",
        right: "0.7",
        top: "0.75",
        bottom: "0.75",
        header: "0.3",
        footer: "0.3",
      })
    ) {
      features.add("worksheet-pageMargins");
    }
    if (
      localName === "pageSetup" &&
      !xmlAttributesEqual(attributes, {
        orientation: "portrait",
        horizontalDpi: "4294967295",
        verticalDpi: "4294967295",
        scale: "100",
        fitToWidth: "1",
        fitToHeight: "1",
      })
    ) {
      features.add("worksheet-pageSetup");
    }
    if (localName === "row" && ROW_METADATA.some((name) => attributes.has(name))) {
      features.add("row-metadata");
    }
    if (localName === "col" && COLUMN_METADATA.some((name) => attributes.has(name))) {
      features.add("column-metadata");
    }
    if (localName === "sheetView") {
      if ([...attributes.keys()].some((name) => !SUPPORTED_VIEW_ATTRIBUTES.has(name))) {
        features.add("worksheet-view-state");
      }
    }
    if (localName === "pane") {
      if (
        (attributes.get("state") ?? "frozen") !== "frozen" ||
        [...attributes.keys()].some((name) => !SUPPORTED_PANE_ATTRIBUTES.has(name))
      ) {
        features.add("worksheet-pane-state");
      }
    }
    if (localName === "f" && attributes.size > 0) features.add("special-formulas");
    if (localName === "extLst") features.add("worksheet-extensions");
    if (localName === "sparklineGroups" || localName === "sparklineGroup") {
      features.add("sparklines");
    }
    if (localName === "r" && stack.includes("is")) features.add("rich-text");
    if (localName === "cfRule") {
      const type = attributes.get("type");
      if (type && !SUPPORTED_CONDITIONAL_FORMAT_RULE_TYPES.has(type.toLowerCase())) {
        features.add("conditional-format-rules");
      }
    }
  }
  if (/^xl\/sharedStrings\.xml$/i.test(entryName) && localName === "r") {
    features.add("rich-text");
  }
  if (/^xl\/styles\.xml$/i.test(entryName)) {
    if (ADVANCED_STYLE_ELEMENTS.has(localName)) {
      features.add("advanced-cell-styles");
    }
    if (
      [...attributes].some(
        ([name, value]) =>
          ADVANCED_STYLE_ATTRIBUTES.has(name) || (name === "theme" && value !== "1"),
      )
    ) {
      features.add("advanced-cell-styles");
    }
    if (
      localName === "patternFill" &&
      ![undefined, "none", "gray125", "solid"].includes(attributes.get("patternType"))
    ) {
      features.add("advanced-cell-styles");
    }
  }
  if (/^xl\/tables\/[^/]+\.xml$/i.test(entryName)) {
    if (ADVANCED_TABLE_ELEMENTS.has(localName)) {
      features.add("advanced-table-semantics");
    }
    if (
      localName === "tableStyleInfo" &&
      (isTruthyXml(attributes.get("showFirstColumn")) ||
        isTruthyXml(attributes.get("showLastColumn")) ||
        isTruthyXml(attributes.get("showRowStripes")) ===
          isTruthyXml(attributes.get("showColumnStripes")))
    ) {
      features.add("advanced-table-style");
    }
  }
  if (/^xl\/drawings\/[^/]+\.xml$/i.test(entryName)) {
    if (DRAWING_OBJECTS.has(localName)) {
      features.add("drawing-objects");
    }
    if (localName === "cNvPr" && (attributes.has("descr") || attributes.has("title"))) {
      features.add("image-metadata");
    }
  }
}
