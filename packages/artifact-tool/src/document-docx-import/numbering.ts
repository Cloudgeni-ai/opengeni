import { integerValue, numberValue, optionalBoolean, valueOf } from "./attribute-values";
import { limitError } from "./context";
import {
  DocxImportError,
  type DocxImportLimits,
  type ImportedListDefinition,
  type ImportedListLevel,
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
  requireLeafElement,
  singletonChild,
} from "./xml";

export function parseNumbering(
  root: XmlElement,
  limits: DocxImportLimits,
  theme: DocxTheme | undefined,
): ImportedListDefinition[] {
  requireLocalName(root, "numbering", "word/numbering.xml");
  requireWordNamespace(root, "word/numbering.xml");
  rejectUnsupportedContent(root, "word/numbering.xml");
  assertAllowedContentChildren(
    root,
    new Set(["numPicBullet", "abstractNum", "num", "numIdMacAtCleanup"]),
    "numbering root",
  );
  // Bookkeeping Word keeps about ids it has removed.
  const cleanup = singletonChild(root, "numIdMacAtCleanup", "numbering root");
  assertAllowedAttributes(cleanup, new Set(["val"]), "numbering cleanup mark");
  if (cleanup) requireLeafElement(cleanup, "word/numbering.xml");
  if (children(root, "numPicBullet").length > 0) {
    throw new DocxImportError(
      "unsupported_feature",
      "Picture bullets are not yet supported",
      "word/numbering.xml",
    );
  }
  const abstract = new Map<string, ParsedLevels>();
  for (const definition of children(root, "abstractNum")) {
    if (abstract.size >= limits.maxNumberingDefinitions) {
      throw limitError("DOCX exceeds maxNumberingDefinitions", "word/numbering.xml");
    }
    const id = requiredAttribute(definition, "abstractNumId", "word/numbering.xml");
    if (abstract.has(id))
      throw new DocxImportError(
        "invalid_package",
        "Duplicate abstract numbering id",
        "word/numbering.xml",
      );
    // Files carry list definitions that no paragraph uses, so a definition the
    // model cannot hold is refused only when something uses it.
    const { reason } = parseOrReason(() => validateAbstractDefinition(definition));
    const parsed = children(definition, "lvl").map((level) => parseListLevel(level, theme));
    const levels = parsed.map(({ level }) => level);
    validateListLevels(levels, "abstract numbering definition");
    abstract.set(id, {
      levels,
      characters: JSON.stringify(levels).length,
      unsupported: reason ?? parsed.find((level) => level.unsupported)?.unsupported,
    });
  }
  const numIds = new Set<string>();
  const nums = children(root, "num");
  if (nums.length > limits.maxNumberingDefinitions) {
    throw limitError("DOCX exceeds maxNumberingDefinitions", "word/numbering.xml");
  }
  let projectedCharacters = 0;
  return nums.map((numbering): ImportedListDefinition => {
    let { reason: unsupported } = parseOrReason(() => {
      assertAllowedAttributes(
        numbering,
        new Set(["numId", "w16cid:durableId"]),
        "numbering definition",
      );
      assertAllowedPropertyChildren(
        numbering,
        new Set(["abstractNumId", "lvlOverride"]),
        "numbering definition",
      );
    });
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
      const { reason } = parseOrReason(() => {
        assertAllowedAttributes(override, new Set(["ilvl"]), "numbering override");
        assertAllowedPropertyChildren(
          override,
          new Set(["startOverride", "lvl"]),
          "numbering override",
        );
      });
      const levelElement = firstChild(override, "lvl");
      const level = levelElement ? parseListLevel(levelElement, theme) : undefined;
      unsupported ??= reason ?? level?.unsupported;
      return stripUndefined<{
        level: number;
        start?: number;
        definition?: ImportedListLevel;
      }>({
        level: parseLevelIndex(override),
        start: numberValue(firstChild(override, "startOverride")),
        definition: level?.level,
      });
    });
    validateOverrideLevels(overrides);
    return stripUndefined({
      numId,
      abstractNumId,
      levels: definition.levels.map((level) => ({ ...level })),
      overrides,
      unsupported: unsupported ?? definition.unsupported,
    });
  });
}

type ParsedLevels = {
  levels: ImportedListLevel[];
  characters: number;
  unsupported: string | undefined;
};

function validateAbstractDefinition(definition: XmlElement): void {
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
}

function parseListLevel(
  element: XmlElement,
  theme: DocxTheme | undefined,
): { level: ImportedListLevel; unsupported?: string } {
  const index = parseLevelIndex(element);
  const { value, reason } = parseOrReason(() => parseLevelDefinition(element, index, theme));
  if (value) return { level: value };
  return {
    level: { level: index, start: 1, paragraph: {}, run: {} },
    ...(reason !== undefined ? { unsupported: reason } : {}),
  };
}

function parseLevelDefinition(
  level: XmlElement,
  index: number,
  theme: DocxTheme | undefined,
): ImportedListLevel {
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
    level: index,
    start: integerValue(firstChild(level, "start"), 1),
    restart,
    legal: optionalBoolean(firstChild(level, "isLgl")),
    alignment: valueOf(firstChild(level, "lvlJc")),
    format: valueOf(firstChild(level, "numFmt")),
    text: valueOf(firstChild(level, "lvlText")),
    suffix: valueOf(firstChild(level, "suff")),
    paragraphStyleId: valueOf(firstChild(level, "pStyle")),
    paragraph: parseParagraphProperties(singletonChild(level, "pPr", "numbering level")),
    run: parseRunProperties(singletonChild(level, "rPr", "numbering level"), theme),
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
