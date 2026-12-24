import {
  integerValue,
  numberAttribute,
  numberValue,
  optionalBoolean,
  valueOf,
} from "./attribute-values";
import { DocxImportError, type ImportedParagraphStyle, type ImportedRunStyle } from "./contract";
import { type DocxTheme, assertThemeColorIsResolved, parseScriptFonts } from "./theme";
import { assertAllowedAttributes, assertAllowedPropertyChildren } from "./unsupported";
import { stripUndefined, twipsToPt } from "./values";
import {
  type XmlElement,
  assertUniqueChildNames,
  attribute,
  firstChild,
  prefixedAttribute,
} from "./xml";

export function parseParagraphProperties(element: XmlElement | undefined): ImportedParagraphStyle {
  assertAllowedPropertyChildren(
    element,
    new Set([
      "pStyle",
      "jc",
      "spacing",
      "ind",
      "keepNext",
      "keepLines",
      "pageBreakBefore",
      "outlineLvl",
      "bidi",
      "numPr",
      "sectPr",
      "rPr",
    ]),
    "paragraph properties",
  );
  assertUniqueChildNames(element, "paragraph properties");
  assertInvisibleMarkProperties(firstChild(element, "rPr"));
  const spacing = firstChild(element, "spacing");
  const indent = firstChild(element, "ind");
  const numProperties = firstChild(element, "numPr");
  assertAllowedPropertyChildren(
    numProperties,
    new Set(["numId", "ilvl"]),
    "paragraph numbering properties",
  );
  assertUniqueChildNames(numProperties, "paragraph numbering properties");
  for (const name of [
    "pStyle",
    "jc",
    "keepNext",
    "keepLines",
    "pageBreakBefore",
    "outlineLvl",
    "bidi",
  ] as const) {
    assertAllowedAttributes(firstChild(element, name), new Set(["val"]), `paragraph ${name}`);
  }
  assertAllowedAttributes(
    spacing,
    new Set(["before", "after", "line", "lineRule"]),
    "paragraph spacing",
  );
  assertAllowedAttributes(
    indent,
    new Set(["left", "right", "firstLine", "hanging"]),
    "paragraph indentation",
  );
  assertAllowedAttributes(numProperties, new Set(), "paragraph numbering properties");
  assertAllowedAttributes(
    firstChild(numProperties, "numId"),
    new Set(["val"]),
    "paragraph numbering id",
  );
  assertAllowedAttributes(
    firstChild(numProperties, "ilvl"),
    new Set(["val"]),
    "paragraph numbering level",
  );
  if (attribute(indent, "firstLine") !== undefined && attribute(indent, "hanging") !== undefined) {
    throw new DocxImportError(
      "invalid_package",
      "Paragraph indentation cannot specify both firstLine and hanging",
      "paragraph indentation",
    );
  }
  const lineRule = attribute(spacing, "lineRule");
  if (
    lineRule !== undefined &&
    lineRule !== "auto" &&
    lineRule !== "exact" &&
    lineRule !== "atLeast"
  ) {
    throw new DocxImportError(
      "invalid_package",
      "Paragraph line rule is invalid",
      "paragraph spacing",
    );
  }
  const numId = valueOf(firstChild(numProperties, "numId"));
  return stripUndefined({
    alignment: valueOf(firstChild(element, "jc")),
    spaceBeforePt: numberAttribute(spacing, "before", twipsToPt),
    spaceAfterPt: numberAttribute(spacing, "after", twipsToPt),
    line: numberAttribute(spacing, "line"),
    lineRule,
    indentLeftPt: numberAttribute(indent, "left", twipsToPt),
    indentRightPt: numberAttribute(indent, "right", twipsToPt),
    firstLinePt: numberAttribute(indent, "firstLine", twipsToPt),
    hangingPt: numberAttribute(indent, "hanging", twipsToPt),
    keepNext: optionalBoolean(firstChild(element, "keepNext")),
    keepLines: optionalBoolean(firstChild(element, "keepLines")),
    pageBreakBefore: optionalBoolean(firstChild(element, "pageBreakBefore")),
    outlineLevel: numberValue(firstChild(element, "outlineLvl")),
    bidirectional: optionalBoolean(firstChild(element, "bidi")),
    list:
      numId === undefined
        ? undefined
        : { numId, level: integerValue(firstChild(numProperties, "ilvl"), 0) },
  });
}

/**
 * Formatting of the paragraph mark itself. The mark is not drawn, so these
 * settings change nothing; others would change the height of an empty line.
 */
function assertInvisibleMarkProperties(element: XmlElement | undefined): void {
  assertAllowedPropertyChildren(
    element,
    new Set(["lang", "kern", "ligatures"]),
    "paragraph mark properties",
  );
  parseRunProperties(element, undefined);
}

export function parseRunProperties(
  element: XmlElement | undefined,
  theme: DocxTheme | undefined,
): ImportedRunStyle {
  assertAllowedPropertyChildren(
    element,
    new Set([
      "rStyle",
      "rFonts",
      "sz",
      "szCs",
      "color",
      "b",
      "bCs",
      "i",
      "iCs",
      "u",
      "strike",
      "highlight",
      "vertAlign",
      "lang",
      "kern",
      "ligatures",
    ]),
    "run properties",
  );
  assertUniqueChildNames(element, "run properties");
  const fonts = firstChild(element, "rFonts");
  const color = firstChild(element, "color");
  const { fonts: scriptFonts, themed, eastAsiaTheme } = parseScriptFonts(fonts, theme);
  assertThemeColorIsResolved(color, theme);
  assertAllowedAttributes(
    fonts,
    new Set([
      "ascii",
      "hAnsi",
      "eastAsia",
      "cs",
      "asciiTheme",
      "hAnsiTheme",
      "eastAsiaTheme",
      "cstheme",
    ]),
    "run fonts",
  );
  assertAllowedAttributes(
    color,
    new Set(["val", "themeColor", "themeTint", "themeShade"]),
    "run color",
  );
  const underlineElement = firstChild(element, "u");
  assertAllowedAttributes(underlineElement, new Set(["val"]), "run underline");
  for (const name of [
    "rStyle",
    "sz",
    "szCs",
    "b",
    "bCs",
    "i",
    "iCs",
    "strike",
    "highlight",
    "vertAlign",
    "kern",
  ] as const) {
    assertAllowedAttributes(firstChild(element, name), new Set(["val"]), `run ${name}`);
  }
  const language = firstChild(element, "lang");
  assertAllowedAttributes(language, new Set(["val", "eastAsia", "bidi"]), "run lang");
  const ligatures = firstChild(element, "ligatures");
  if (ligatures && ligatures.name !== "w14:ligatures") {
    throw new DocxImportError(
      "unsupported_feature",
      `Unsupported run properties: ${ligatures.name}`,
      "run properties",
    );
  }
  assertAllowedAttributes(ligatures, new Set(["w14:val"]), "run ligatures");
  const dropped = stripUndefined({
    kerning: numberValue(firstChild(element, "kern")),
    ligatures: prefixedAttribute(ligatures, "w14", "val"),
    eastAsiaTheme: eastAsiaTheme || undefined,
  });
  const underline = valueOf(underlineElement);
  if (underline !== undefined && underline !== "single" && underline !== "none") {
    throw new DocxImportError(
      "unsupported_feature",
      `Underline style ${underline} is not represented by the document model`,
      "run properties",
    );
  }
  const slots = Object.values(scriptFonts);
  const strictFonts = themed || new Set(slots).size > 1;
  const colorValue = valueOf(color);
  if (colorValue?.toLowerCase() === "auto") {
    throw new DocxImportError(
      "unsupported_feature",
      "Automatic run colors are not represented by the document model",
      "run properties",
    );
  }
  return stripUndefined({
    fontFamily: strictFonts ? undefined : (slots[0] ?? undefined),
    scriptFonts: strictFonts || (slots.length > 0 && slots.length < 4) ? scriptFonts : undefined,
    strictFonts: strictFonts ? (true as const) : undefined,
    fontSizePt: numberValue(firstChild(element, "sz"), (value) => value / 2),
    fontSizeComplexScriptPt: numberValue(firstChild(element, "szCs"), (value) => value / 2),
    color: colorValue,
    bold: optionalBoolean(firstChild(element, "b")),
    boldComplexScript: optionalBoolean(firstChild(element, "bCs")),
    italic: optionalBoolean(firstChild(element, "i")),
    italicComplexScript: optionalBoolean(firstChild(element, "iCs")),
    underline,
    strike: optionalBoolean(firstChild(element, "strike")),
    highlight: valueOf(firstChild(element, "highlight")),
    verticalAlign: valueOf(firstChild(element, "vertAlign")),
    language:
      attribute(language, "val") ?? attribute(language, "eastAsia") ?? attribute(language, "bidi"),
    dropped: Object.keys(dropped).length > 0 ? dropped : undefined,
  });
}
