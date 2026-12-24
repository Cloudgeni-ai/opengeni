import { integerValue, numberValue, optionalBoolean, valueOf } from "./attribute-values";
import { limitError } from "./context";
import {
  DocxImportError,
  type DocxImportLimits,
  type ImportedListDefinition,
  type ImportedListLevel,
} from "./contract";
import { parseParagraphProperties, parseRunProperties } from "./properties";
import {
  assertAllowedAttributes,
  assertAllowedContentChildren,
  assertAllowedPropertyChildren,
  rejectUnsupportedContent,
} from "./unsupported";
import { parseBooleanLexical, stripUndefined } from "./values";
import {
  type XmlElement,
  assertUniqueChildNames,
  children,
  firstChild,
  prefixedAttribute,
  requireLocalName,
  requireWordNamespace,
  requiredAttribute,
  singletonChild,
} from "./xml";

export function parseNumbering(
  root: XmlElement,
  limits: DocxImportLimits,
): ImportedListDefinition[] {
  requireLocalName(root, "numbering", "word/numbering.xml");
  requireWordNamespace(root, "word/numbering.xml");
  rejectUnsupportedContent(root, "word/numbering.xml");
  assertAllowedContentChildren(
    root,
    new Set(["numPicBullet", "abstractNum", "num"]),
    "numbering root",
  );
  if (children(root, "numPicBullet").length > 0) {
    throw new DocxImportError(
      "unsupported_feature",
      "Picture bullets are not yet supported",
      "word/numbering.xml",
    );
  }
  const abstract = new Map<string, { levels: ImportedListLevel[]; characters: number }>();
  for (const definition of children(root, "abstractNum")) {
    if (abstract.size >= limits.maxNumberingDefinitions) {
      throw limitError("DOCX exceeds maxNumberingDefinitions", "word/numbering.xml");
    }
    const id = requiredAttribute(definition, "abstractNumId", "word/numbering.xml");
    assertAllowedAttributes(
      definition,
      new Set(["abstractNumId", "w15:restartNumberingAfterBreak"]),
      "abstract numbering definition",
    );
    const restartAfterBreak = prefixedAttribute(definition, "w15", "restartNumberingAfterBreak");
    if (restartAfterBreak !== undefined && parseBooleanLexical(restartAfterBreak)) {
      throw new DocxImportError(
        "unsupported_feature",
        "Restarting numbering after section breaks is not represented",
        "word/numbering.xml",
      );
    }
    assertAllowedPropertyChildren(
      definition,
      new Set(["nsid", "multiLevelType", "tmpl", "name", "lvl"]),
      "abstract numbering definition",
    );
    if (abstract.has(id))
      throw new DocxImportError(
        "invalid_package",
        "Duplicate abstract numbering id",
        "word/numbering.xml",
      );
    const levels = children(definition, "lvl").map(parseListLevel);
    validateListLevels(levels, "abstract numbering definition");
    abstract.set(id, { levels, characters: JSON.stringify(levels).length });
  }
  const numIds = new Set<string>();
  const nums = children(root, "num");
  if (nums.length > limits.maxNumberingDefinitions) {
    throw limitError("DOCX exceeds maxNumberingDefinitions", "word/numbering.xml");
  }
  let projectedCharacters = 0;
  return nums.map((numbering): ImportedListDefinition => {
    assertAllowedAttributes(numbering, new Set(["numId"]), "numbering definition");
    assertAllowedPropertyChildren(
      numbering,
      new Set(["abstractNumId", "lvlOverride"]),
      "numbering definition",
    );
    const numId = requiredAttribute(numbering, "numId", "word/numbering.xml");
    if (numIds.has(numId))
      throw new DocxImportError("invalid_package", "Duplicate numbering id", "word/numbering.xml");
    numIds.add(numId);
    const abstractNumId = valueOf(firstChild(numbering, "abstractNumId"));
    const definition = abstractNumId ? abstract.get(abstractNumId) : undefined;
    if (!abstractNumId || !definition)
      throw new DocxImportError(
        "invalid_package",
        "Numbering references a missing abstract definition",
        "word/numbering.xml",
      );
    // Every list repeats the levels of the definition it shares.
    projectedCharacters += definition.characters;
    if (projectedCharacters > limits.maxProjectedNumberingCharacters) {
      throw limitError("DOCX exceeds maxProjectedNumberingCharacters", "word/numbering.xml");
    }
    const overrides = children(numbering, "lvlOverride").map((override) => {
      assertAllowedAttributes(override, new Set(["ilvl"]), "numbering override");
      assertAllowedPropertyChildren(
        override,
        new Set(["startOverride", "lvl"]),
        "numbering override",
      );
      return stripUndefined<{
        level: number;
        start?: number;
        definition?: ImportedListLevel;
      }>({
        level: parseLevelIndex(override),
        start: numberValue(firstChild(override, "startOverride")),
        definition: firstChild(override, "lvl")
          ? parseListLevel(firstChild(override, "lvl") as XmlElement)
          : undefined,
      });
    });
    validateOverrideLevels(overrides);
    return {
      numId,
      abstractNumId,
      levels: definition.levels.map((level) => ({ ...level })),
      overrides,
    };
  });
}

function parseListLevel(level: XmlElement): ImportedListLevel {
  assertAllowedAttributes(level, new Set(["ilvl", "tplc", "w15:tentative"]), "numbering level");
  assertAllowedPropertyChildren(
    level,
    new Set([
      "start",
      "numFmt",
      "lvlRestart",
      "pStyle",
      "isLgl",
      "suff",
      "lvlText",
      "lvlJc",
      "pPr",
      "rPr",
    ]),
    "numbering level",
  );
  assertUniqueChildNames(level, "numbering level");
  for (const name of [
    "start",
    "numFmt",
    "lvlRestart",
    "pStyle",
    "isLgl",
    "suff",
    "lvlText",
    "lvlJc",
  ] as const) {
    assertAllowedAttributes(firstChild(level, name), new Set(["val"]), `numbering level ${name}`);
  }
  const restartElement = firstChild(level, "lvlRestart");
  const restart = restartElement ? integerValue(restartElement, 0) : undefined;
  if (restart !== undefined && (restart < 0 || restart > 9)) {
    throw new DocxImportError(
      "invalid_package",
      "Numbering restart level must be from 0 through 9",
      "word/numbering.xml",
    );
  }
  return stripUndefined({
    level: parseLevelIndex(level),
    start: integerValue(firstChild(level, "start"), 1),
    restart,
    legal: optionalBoolean(firstChild(level, "isLgl")),
    alignment: valueOf(firstChild(level, "lvlJc")),
    format: valueOf(firstChild(level, "numFmt")),
    text: valueOf(firstChild(level, "lvlText")),
    suffix: valueOf(firstChild(level, "suff")),
    paragraphStyleId: valueOf(firstChild(level, "pStyle")),
    paragraph: parseParagraphProperties(singletonChild(level, "pPr", "numbering level")),
    run: parseRunProperties(singletonChild(level, "rPr", "numbering level")),
  });
}

function parseLevelIndex(element: XmlElement): number {
  const raw = requiredAttribute(element, "ilvl", "word/numbering.xml");
  const level = Number(raw);
  if (!Number.isInteger(level) || level < 0 || level > 8) {
    throw new DocxImportError(
      "invalid_package",
      "Numbering level must be an integer from 0 through 8",
      "word/numbering.xml",
    );
  }
  return level;
}

function validateListLevels(levels: readonly ImportedListLevel[], label: string): void {
  if (levels.length > 9)
    throw new DocxImportError(
      "invalid_package",
      `${label} has more than nine levels`,
      "word/numbering.xml",
    );
  const seen = new Set<number>();
  for (const level of levels) {
    if (seen.has(level.level))
      throw new DocxImportError(
        "invalid_package",
        `${label} repeats a level`,
        "word/numbering.xml",
      );
    seen.add(level.level);
  }
}

function validateOverrideLevels(
  overrides: ReadonlyArray<{ level: number; start?: number; definition?: ImportedListLevel }>,
): void {
  if (overrides.length > 9)
    throw new DocxImportError(
      "invalid_package",
      "Numbering definition has more than nine overrides",
      "word/numbering.xml",
    );
  const seen = new Set<number>();
  for (const override of overrides) {
    if (seen.has(override.level))
      throw new DocxImportError(
        "invalid_package",
        "Numbering definition repeats an override",
        "word/numbering.xml",
      );
    seen.add(override.level);
    if (override.definition && override.definition.level !== override.level) {
      throw new DocxImportError(
        "invalid_package",
        "Numbering override level disagrees with its definition",
        "word/numbering.xml",
      );
    }
  }
}
