import { booleanAttribute, valueOf } from "./attribute-values";
import { limitError } from "./context";
import {
  DocxImportError,
  type DocxImportLimits,
  type ImportedRunStyle,
  type ImportedStyle,
  type ImportedStyleDefaults,
} from "./contract";
import { parseParagraphProperties, parseRunProperties } from "./properties";
import type { DocxTheme } from "./theme";
import {
  assertAllowedAttributes,
  assertAllowedContentChildren,
  assertAllowedPropertyChildren,
  parseOrReason,
  rejectUnsupportedContent,
} from "./unsupported";
import { stripUndefined } from "./values";
import {
  type XmlElement,
  attribute,
  children,
  firstChild,
  requireLocalName,
  requireWordNamespace,
  requiredAttribute,
  singletonChild,
} from "./xml";

export function parseStyles(
  root: XmlElement,
  limits: DocxImportLimits,
  theme: DocxTheme | undefined,
): { styles: ImportedStyle[]; defaults?: ImportedStyleDefaults } {
  requireLocalName(root, "styles", "word/styles.xml");
  requireWordNamespace(root, "word/styles.xml");
  rejectUnsupportedContent(root, "word/styles.xml");
  assertAllowedContentChildren(
    root,
    new Set(["docDefaults", "latentStyles", "style"]),
    "styles root",
  );
  const defaults = children(root, "docDefaults");
  if (defaults.length > 1)
    throw new DocxImportError("invalid_package", "Styles repeats docDefaults", "word/styles.xml");
  const documentDefaults = defaults[0] ? parseStyleDefaults(defaults[0], theme) : undefined;
  const styles: ImportedStyle[] = [];
  const styleIds = new Set<string>();
  for (const element of children(root, "style")) {
    if (styles.length >= limits.maxStyles)
      throw limitError("DOCX exceeds maxStyles", "word/styles.xml");
    const styleId = requiredAttribute(element, "styleId", "word/styles.xml");
    if (styleIds.has(styleId))
      throw new DocxImportError("invalid_package", "Duplicate style id", "word/styles.xml");
    styleIds.add(styleId);
    const kind = attribute(element, "type") ?? "paragraph";
    if (!STYLE_KINDS.has(kind)) {
      throw new DocxImportError(
        "unsupported_feature",
        `Style type ${kind} is not represented`,
        "word/styles.xml",
      );
    }
    const isDefault = booleanAttribute(element, "default", false);
    // Files carry a gallery of styles that their text never uses, so a style
    // the model cannot hold is refused only when something uses it.
    const properties = parseOrReason(() => parseStyleProperties(element, kind, isDefault, theme));
    styles.push(
      stripUndefined({
        styleId,
        kind,
        name: valueOf(firstChild(element, "name")),
        basedOn: valueOf(firstChild(element, "basedOn")),
        next: valueOf(firstChild(element, "next")),
        isDefault,
        paragraph: properties.value?.paragraph ?? {},
        run: properties.value?.run ?? {},
        unsupported: properties.reason,
      }),
    );
  }
  const styleById = new Map(styles.map((style) => [style.styleId, style]));
  for (const style of styles) {
    const seen = new Set<string>();
    let current: ImportedStyle | undefined = style;
    let depth = 0;
    while (current?.basedOn !== undefined) {
      if (!seen.add(current.styleId)) {
        throw new DocxImportError(
          "invalid_package",
          "Style inheritance contains a cycle",
          "word/styles.xml",
        );
      }
      depth += 1;
      if (depth > limits.maxStyleInheritanceDepth) {
        throw limitError("DOCX exceeds maxStyleInheritanceDepth", "word/styles.xml");
      }
      current = styleById.get(current.basedOn);
    }
  }
  return { styles, ...(documentDefaults ? { defaults: documentDefaults } : {}) };
}

const STYLE_KINDS = new Set(["paragraph", "character", "table", "numbering"]);

const STYLE_METADATA = [
  "name",
  "aliases",
  "basedOn",
  "next",
  "link",
  "uiPriority",
  "semiHidden",
  "unhideWhenUsed",
  "qFormat",
  "locked",
  "personal",
  "personalCompose",
  "personalReply",
  "rsid",
] as const;

function parseStyleProperties(
  element: XmlElement,
  kind: string,
  isDefault: boolean,
  theme: DocxTheme | undefined,
): ImportedStyleDefaults {
  if (kind === "table" || kind === "numbering") {
    // Text cannot use these kinds, and a table or list that names one is
    // refused. Only the default table style applies without being named: it may
    // hold the indent and cell margins, which every imported table sets itself.
    if (kind === "table" && isDefault) {
      assertAllowedPropertyChildren(
        element,
        new Set([...STYLE_METADATA, "tblPr"]),
        "default table style",
      );
      assertAllowedPropertyChildren(
        singletonChild(element, "tblPr", "default table style"),
        new Set(["tblInd", "tblCellMar"]),
        "default table style",
      );
    }
    return { paragraph: {}, run: {} };
  }
  assertAllowedAttributes(element, new Set(["styleId", "type", "default", "customStyle"]), "style");
  assertAllowedPropertyChildren(
    element,
    new Set([...STYLE_METADATA, "pPr", "rPr"]),
    "style definition",
  );
  return {
    paragraph: parseParagraphProperties(singletonChild(element, "pPr", "style definition")),
    run: parseRunProperties(singletonChild(element, "rPr", "style definition"), theme),
  };
}

function parseStyleDefaults(
  defaults: XmlElement,
  theme: DocxTheme | undefined,
): ImportedStyleDefaults | undefined {
  assertAllowedPropertyChildren(defaults, new Set(["pPrDefault", "rPrDefault"]), "style defaults");
  const properties = (wrapperName: string, propertyName: string): XmlElement | undefined => {
    const wrappers = children(defaults, wrapperName);
    if (wrappers.length > 1)
      throw new DocxImportError(
        "invalid_package",
        `Styles repeats ${wrapperName}`,
        "word/styles.xml",
      );
    const wrapper = wrappers[0];
    assertAllowedPropertyChildren(wrapper, new Set([propertyName]), "style defaults");
    return singletonChild(wrapper, propertyName, "style defaults");
  };
  const paragraph = parseParagraphProperties(properties("pPrDefault", "pPr"));
  const run = parseDefaultRunProperties(properties("rPrDefault", "rPr"), theme);
  if (Object.keys(paragraph).length === 0 && Object.keys(run).length === 0) return undefined;
  return { paragraph, run };
}

function parseDefaultRunProperties(
  element: XmlElement | undefined,
  theme: DocxTheme | undefined,
): ImportedRunStyle {
  // The language a document is proofread in changes nothing on the page.
  assertAllowedAttributes(
    singletonChild(element, "lang", "style defaults"),
    new Set(["val", "eastAsia", "bidi"]),
    "default language",
  );
  const run = parseRunProperties(
    element && {
      ...element,
      children: element.children.filter(
        (child) => child.type !== "element" || child.localName !== "lang",
      ),
    },
    theme,
  );
  if (run.bold || run.italic || run.strike || run.boldComplexScript || run.italicComplexScript) {
    // Word combines these with the styles above them instead of replacing them.
    throw new DocxImportError(
      "unsupported_feature",
      "Bold, italic or strikethrough document defaults are not represented",
      "word/styles.xml",
    );
  }
  return Object.keys(run).length > 0 ? { ...run, strictFonts: true } : run;
}
