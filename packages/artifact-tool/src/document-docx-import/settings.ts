import { booleanValue, numberValue, valueOf } from "./attribute-values";
import { DocxImportError } from "./contract";
import { assertAllowedAttributes, assertAllowedContentChildren } from "./unsupported";
import { COMMENTS_EXTENDED_NAMESPACE } from "./values";
import {
  type XmlElement,
  attribute,
  children,
  elementChildren,
  firstChild,
  isXmlWhitespace,
  requireLocalName,
  requireWordNamespace,
  singletonChild,
} from "./xml";

const SETTINGS_PART = "word/settings.xml";

/** The tab interval every editable document uses, in twips. */
const DEFAULT_TAB_STOP = 720;

/** Word's metric templates round the same interval to 708. */
const DEFAULT_TAB_STOP_TOLERANCE = 12;

const VAL: ReadonlySet<string> = new Set(["val"]);

/**
 * Settings that record how Word was used, or how it draws its own window. They
 * change nothing on the page. Every one must be an empty element that holds only
 * the attributes listed here.
 */
const INERT_SETTINGS = new Map<string, ReadonlySet<string>>([
  ["w:view", VAL],
  ["w:zoom", new Set(["val", "percent"])],
  ["w:proofState", new Set(["spelling", "grammar"])],
  [
    "w:activeWritingStyle",
    new Set(["lang", "vendorID", "dllVersion", "nlCheck", "checkStyle", "appName"]),
  ],
  ["w:hideSpellingErrors", VAL],
  ["w:hideGrammaticalErrors", VAL],
  ["w:savePreviewPicture", VAL],
  ["w:doNotAutoCompressPictures", VAL],
  ["w:embedSystemFonts", VAL],
  ["w:saveSubsetFonts", VAL],
  ["w:doNotShadeFormData", VAL],
  ["w:bordersDoNotSurroundHeader", VAL],
  ["w:bordersDoNotSurroundFooter", VAL],
  [
    "w:stylePaneFormatFilter",
    new Set([
      "val",
      "allStyles",
      "customStyles",
      "latentStyles",
      "stylesInUse",
      "headingStyles",
      "numberingStyles",
      "tableStyles",
      "directFormattingOnRuns",
      "directFormattingOnParagraphs",
      "directFormattingOnNumbering",
      "directFormattingOnTables",
      "clearFormatting",
      "top3HeadingStyles",
      "visibleStyles",
      "alternateStyleNames",
    ]),
  ],
  ["w:stylePaneSortMethod", VAL],
  ["w:hyphenationZone", VAL],
  ["w:drawingGridHorizontalSpacing", VAL],
  ["w:drawingGridVerticalSpacing", VAL],
  ["w:displayHorizontalDrawingGridEvery", VAL],
  ["w:displayVerticalDrawingGridEvery", VAL],
  ["w:themeFontLang", new Set(["val", "eastAsia", "bidi"])],
  ["w:decimalSymbol", VAL],
  ["w:listSeparator", VAL],
  ["w14:docId", new Set(["w14:val"])],
  ["w14:defaultImageDpi", new Set(["w14:val"])],
  ["w14:discardImageEditingData", new Set(["w14:val"])],
  ["w15:docId", new Set(["w15:val"])],
  ["w15:chartTrackingRefBased", new Set(["w15:val"])],
]);

/** The only colour mapping under which a theme colour name means itself. */
const STANDARD_COLOR_MAPPING = new Map<string, string>([
  ["w:bg1", "light1"],
  ["w:t1", "dark1"],
  ["w:bg2", "light2"],
  ["w:t2", "dark2"],
  ["w:accent1", "accent1"],
  ["w:accent2", "accent2"],
  ["w:accent3", "accent3"],
  ["w:accent4", "accent4"],
  ["w:accent5", "accent5"],
  ["w:accent6", "accent6"],
  ["w:hyperlink", "hyperlink"],
  ["w:followedHyperlink", "followedHyperlink"],
]);

/** Accepted compatibility switches; none changes content the model can hold. */
const COMPAT_SETTINGS = new Map<string, ReadonlySet<string>>([
  ["compatibilityMode", new Set(["12", "14", "15"])],
  ["overrideTableStyleFontSizeAndJustification", new Set(["0", "1"])],
  ["enableOpenTypeFeatures", new Set(["0", "1"])],
  ["doNotFlipMirrorIndents", new Set(["0", "1"])],
  ["differentiateMultirowTableHeaders", new Set(["0", "1"])],
  ["useWord2013TrackBottomHyphenation", new Set(["0", "1"])],
]);

const FOREIGN_NAMESPACES = new Map<string, string>([
  ["m", "http://schemas.openxmlformats.org/officeDocument/2006/math"],
  ["v", "urn:schemas-microsoft-com:vml"],
  ["o", "urn:schemas-microsoft-com:office:office"],
  ["w14", "http://schemas.microsoft.com/office/word/2010/wordml"],
  ["w15", COMMENTS_EXTENDED_NAMESPACE],
]);

const FOREIGN_SETTINGS: ReadonlySet<string> = new Set([
  "m:mathPr",
  "w:shapeDefaults",
  "w:hdrShapeDefaults",
]);

export type ImportedSettings = {
  evenAndOddHeaders: boolean;
  trackRevisions: boolean;
  /** Set when tab characters would land somewhere else in the editable document. */
  unrepresentedTabStop: boolean;
};

export function validateSettings(root: XmlElement): ImportedSettings {
  requireLocalName(root, "settings", SETTINGS_PART);
  const foreign = elementChildren(root).filter(isForeignSetting);
  // The rest of the part must be plain WordprocessingML; the few settings Word
  // writes in other namespaces are checked against their own, stricter rules.
  requireWordNamespace(
    {
      ...root,
      children: root.children.filter((child) => child.type === "text" || !isForeignSetting(child)),
    },
    SETTINGS_PART,
  );
  for (const setting of foreign) validateForeignNamespaces(root, setting);
  for (const setting of elementChildren(root)) validateSetting(setting);

  const background = singletonChild(root, "displayBackgroundShape", "document settings");
  const evenAndOdd = singletonChild(root, "evenAndOddHeaders", "document settings");
  const trackRevisions = singletonChild(root, "trackRevisions", "document settings");
  assertLeaf(background, VAL, "display-background-shape setting");
  assertLeaf(evenAndOdd, VAL, "even-and-odd-headers setting");
  assertLeaf(trackRevisions, VAL, "track-revisions setting");
  const tracksRevisions = booleanValue(trackRevisions, false);
  validateCompatibility(singletonChild(root, "compat", "document settings"));
  const tabStop = numberValue(singletonChild(root, "defaultTabStop", "document settings"));
  return {
    evenAndOddHeaders: booleanValue(evenAndOdd, false),
    trackRevisions: tracksRevisions,
    unrepresentedTabStop:
      tabStop !== undefined && Math.abs(tabStop - DEFAULT_TAB_STOP) > DEFAULT_TAB_STOP_TOLERANCE,
  };
}

function validateSetting(setting: XmlElement): void {
  const inert = INERT_SETTINGS.get(setting.name);
  if (inert) {
    assertLeaf(setting, inert, `${setting.localName} setting`);
    return;
  }
  switch (setting.name) {
    case "w:displayBackgroundShape":
    case "w:evenAndOddHeaders":
    case "w:trackRevisions":
    case "w:compat":
      return;
    case "w:documentProtection":
    case "w:writeProtection":
      throw unsupported(`DOCX ${setting.localName} is not preserved by import`);
    case "w:defaultTabStop":
      assertLeaf(setting, VAL, "default tab stop");
      return;
    case "w:characterSpacingControl":
      assertLeaf(setting, VAL, "character spacing control");
      if (valueOf(setting) !== "doNotCompress")
        throw unsupported("Compressed East Asian punctuation is not represented");
      return;
    case "w:autoHyphenation":
      assertLeaf(setting, VAL, "automatic hyphenation");
      if (booleanValue(setting, false))
        throw unsupported("Automatic hyphenation is not represented");
      return;
    case "w:clrSchemeMapping":
      assertLeaf(setting, new Set(STANDARD_COLOR_MAPPING.keys()), "color scheme mapping");
      for (const [name, value] of setting.attributes) {
        if (STANDARD_COLOR_MAPPING.has(name) && STANDARD_COLOR_MAPPING.get(name) !== value)
          throw unsupported("A remapped document color scheme is not represented");
      }
      return;
    case "w:rsids":
      // Editing-session numbers. They identify who typed when, never content.
      assertGroup(
        setting,
        new Map([
          ["w:rsidRoot", VAL],
          ["w:rsid", VAL],
        ]),
      );
      return;
    case "w:footnotePr":
    case "w:endnotePr":
      // Numbering of notes. Documents that contain a real note are refused.
      assertGroup(
        setting,
        new Map<string, ReadonlySet<string>>([
          [setting.name === "w:footnotePr" ? "w:footnote" : "w:endnote", new Set(["id"])],
          ["w:pos", VAL],
          ["w:numFmt", VAL],
          ["w:numStart", VAL],
          ["w:numRestart", VAL],
        ]),
      );
      return;
    case "m:mathPr":
      // Defaults for equations. Documents that contain an equation are refused.
      assertGroup(setting, new Map(MATH_DEFAULTS.map((name) => [name, new Set(["m:val"])])));
      return;
    case "w:shapeDefaults":
    case "w:hdrShapeDefaults":
      validateShapeDefaults(setting);
      return;
    default:
      throw unsupported(`Unsupported document settings content: ${setting.name}`);
  }
}

const MATH_DEFAULTS = [
  "mathFont",
  "brkBin",
  "brkBinSub",
  "smallFrac",
  "dispDef",
  "lMargin",
  "rMargin",
  "defJc",
  "wrapIndent",
  "wrapRight",
  "intLim",
  "naryLim",
  "preSp",
  "postSp",
  "interSp",
  "intraSp",
].map((name) => `m:${name}`);

/** Id counters for shapes. Documents that contain a shape are refused. */
function validateShapeDefaults(setting: XmlElement): void {
  assertAllowedAttributes(setting, new Set(), "shape defaults");
  assertNoText(setting, "shape defaults");
  for (const child of elementChildren(setting)) {
    if (child.name === "o:shapedefaults") {
      assertLeaf(child, new Set(["v:ext", "spidmax"]), "shape defaults");
    } else if (child.name === "o:shapelayout") {
      assertAllowedAttributes(child, new Set(["v:ext"]), "shape layout");
      assertNoText(child, "shape layout");
      for (const map of elementChildren(child)) {
        if (map.name !== "o:idmap")
          throw unsupported(`Unsupported shape defaults content: ${map.name}`);
        assertLeaf(map, new Set(["v:ext", "data"]), "shape id map");
      }
    } else throw unsupported(`Unsupported shape defaults content: ${child.name}`);
  }
}

function validateCompatibility(compat: XmlElement | undefined): void {
  assertAllowedAttributes(compat, new Set(), "compatibility settings");
  assertAllowedContentChildren(
    compat,
    new Set(["compatSetting", "useFELayout"]),
    "compatibility settings",
  );
  assertLeaf(firstChild(compat, "useFELayout"), VAL, "compatibility setting");
  const seen = new Set<string>();
  for (const setting of children(compat, "compatSetting")) {
    assertLeaf(setting, new Set(["name", "uri", "val"]), "compatibility setting");
    const name = attribute(setting, "name") ?? "";
    const uri = attribute(setting, "uri") ?? "";
    const key = `${uri}\u0000${name}`;
    if (seen.has(key))
      throw new DocxImportError(
        "invalid_package",
        "Duplicate compatibility setting",
        SETTINGS_PART,
      );
    seen.add(key);
    if (
      uri !== "http://schemas.microsoft.com/office/word" ||
      !COMPAT_SETTINGS.get(name)?.has(attribute(setting, "val") ?? "")
    ) {
      throw unsupported("Document compatibility setting is not represented");
    }
  }
}

function isForeignSetting(setting: XmlElement): boolean {
  return FOREIGN_SETTINGS.has(setting.name) || /^w1[45]:/.test(setting.name);
}

/** Every prefix must mean what it says: bound at the top, and nowhere rebound. */
function validateForeignNamespaces(root: XmlElement, setting: XmlElement): void {
  const requireBinding = (name: string): void => {
    const separator = name.indexOf(":");
    if (separator < 0) return;
    const prefix = name.slice(0, separator);
    if (prefix === "w") return;
    const binding =
      setting.attributes.get(`xmlns:${prefix}`) ?? root.attributes.get(`xmlns:${prefix}`);
    if (binding === undefined || binding !== FOREIGN_NAMESPACES.get(prefix))
      throw unsupported(`Unsupported ${prefix} XML namespace`);
  };
  const stack = [setting];
  while (stack.length > 0) {
    const element = stack.pop()!;
    requireBinding(element.name);
    for (const [name, value] of element.attributes) {
      if (name === "xmlns" || name.startsWith("xmlns:")) {
        const expected = name === "xmlns" ? undefined : FOREIGN_NAMESPACES.get(name.slice(6));
        if (element !== setting || value !== expected)
          throw unsupported("Rebound XML namespace in document settings");
      } else requireBinding(name);
    }
    for (const child of elementChildren(element)) stack.push(child);
  }
}

function assertGroup(group: XmlElement, leaves: ReadonlyMap<string, ReadonlySet<string>>): void {
  const label = `${group.localName} setting`;
  assertAllowedAttributes(group, new Set(), label);
  assertNoText(group, label);
  for (const child of elementChildren(group)) {
    const attributes = leaves.get(child.name);
    if (!attributes) throw unsupported(`Unsupported ${label} content: ${child.name}`);
    assertLeaf(child, attributes, label);
  }
}

function assertLeaf(
  element: XmlElement | undefined,
  attributes: ReadonlySet<string>,
  label: string,
): void {
  if (!element) return;
  assertAllowedAttributes(element, attributes, label);
  assertNoText(element, label);
  const child = elementChildren(element)[0];
  if (child) throw unsupported(`Unsupported ${label} content: ${child.name}`);
}

function assertNoText(element: XmlElement, label: string): void {
  if (element.children.some((child) => child.type === "text" && !isXmlWhitespace(child.value)))
    throw unsupported(`Unsupported text in ${label}`);
}

function unsupported(message: string): DocxImportError {
  return new DocxImportError("unsupported_feature", message, SETTINGS_PART);
}
