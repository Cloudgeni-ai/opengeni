import { booleanAttribute, valueOf } from "./attribute-values";
import { limitError } from "./context";
import { DocxImportError, type DocxImportLimits, type ImportedStyle } from "./contract";
import { parseParagraphProperties, parseRunProperties } from "./properties";
import {
  assertAllowedAttributes,
  assertAllowedContentChildren,
  assertAllowedPropertyChildren,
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

export function parseStyles(root: XmlElement, limits: DocxImportLimits): ImportedStyle[] {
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
  if (defaults[0]) validateEmptyStyleDefaults(defaults[0]);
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
    if (kind !== "paragraph" && kind !== "character") {
      throw new DocxImportError(
        "unsupported_feature",
        `Style type ${kind} is not represented`,
        "word/styles.xml",
      );
    }
    assertAllowedAttributes(
      element,
      new Set(["styleId", "type", "default", "customStyle"]),
      "style",
    );
    assertAllowedPropertyChildren(
      element,
      new Set([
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
        "pPr",
        "rPr",
      ]),
      "style definition",
    );
    styles.push(
      stripUndefined({
        styleId,
        kind,
        name: valueOf(firstChild(element, "name")),
        basedOn: valueOf(firstChild(element, "basedOn")),
        next: valueOf(firstChild(element, "next")),
        isDefault: booleanAttribute(element, "default", false),
        paragraph: parseParagraphProperties(singletonChild(element, "pPr", "style definition")),
        run: parseRunProperties(singletonChild(element, "rPr", "style definition")),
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
  return styles;
}

function validateEmptyStyleDefaults(defaults: XmlElement): void {
  assertAllowedPropertyChildren(defaults, new Set(["pPrDefault", "rPrDefault"]), "style defaults");
  for (const [wrapperName, propertyName, parse] of [
    ["pPrDefault", "pPr", parseParagraphProperties],
    ["rPrDefault", "rPr", parseRunProperties],
  ] as const) {
    const wrappers = children(defaults, wrapperName);
    if (wrappers.length > 1)
      throw new DocxImportError(
        "invalid_package",
        `Styles repeats ${wrapperName}`,
        "word/styles.xml",
      );
    const wrapper = wrappers[0];
    assertAllowedPropertyChildren(wrapper, new Set([propertyName]), "style defaults");
    const properties = singletonChild(wrapper, propertyName, "style defaults");
    if (properties && Object.keys(parse(properties)).length > 0) {
      throw new DocxImportError(
        "unsupported_feature",
        "Non-empty document style defaults are not yet represented",
        "word/styles.xml",
      );
    }
  }
}
