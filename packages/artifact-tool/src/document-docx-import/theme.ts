import { DocxImportError, type ImportedFontSlot, type ImportedScriptFonts } from "./contract";
import { type XmlElement, attribute, elementChildren, exactAttribute } from "./xml";

const DRAWING_NAMESPACE = "http://schemas.openxmlformats.org/drawingml/2006/main";

type ThemeFonts = { latin?: string; eastAsia?: string; complexScript?: string };

/** The fonts and colors of a document theme. Everything else in the part is ignored. */
export type DocxTheme = {
  major: ThemeFonts;
  minor: ThemeFonts;
  /** RRGGBB by the name `w:themeColor` uses. */
  colors: ReadonlyMap<string, string>;
};

/**
 * Reads only what styles can refer to. A theme that is malformed is treated as
 * missing, so a document that never refers to its theme is unaffected by it.
 */
export function parseTheme(root: XmlElement): DocxTheme | undefined {
  const separator = root.name.indexOf(":");
  const prefix = separator < 0 ? "" : root.name.slice(0, separator + 1);
  if (
    root.localName !== "theme" ||
    root.attributes.get(prefix ? `xmlns:${prefix.slice(0, -1)}` : "xmlns") !== DRAWING_NAMESPACE
  )
    return undefined;
  const only = (parent: XmlElement | undefined, name: string): XmlElement | undefined => {
    const matches = elementChildren(parent).filter((child) => child.name === `${prefix}${name}`);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const elements = only(root, "themeElements");
  const fontScheme = only(elements, "fontScheme");
  const fonts = (name: string): ThemeFonts => {
    const group = only(fontScheme, name);
    const typeface = (script: string): string | undefined =>
      exactAttribute(only(group, script), "typeface");
    const latin = typeface("latin");
    const eastAsia = typeface("ea");
    const complexScript = typeface("cs");
    return {
      ...(latin !== undefined ? { latin } : {}),
      ...(eastAsia !== undefined ? { eastAsia } : {}),
      ...(complexScript !== undefined ? { complexScript } : {}),
    };
  };
  const colorScheme = only(elements, "clrScheme");
  const colors = new Map<string, string>();
  for (const [part, names] of THEME_COLOR_NAMES) {
    const slot = only(colorScheme, part);
    const value =
      exactAttribute(only(slot, "srgbClr"), "val") ??
      exactAttribute(only(slot, "sysClr"), "lastClr");
    if (value && HEX_COLOR.test(value)) for (const name of names) colors.set(name, value);
  }
  return { major: fonts("majorFont"), minor: fonts("minorFont"), colors };
}

const HEX_COLOR = /^[0-9a-f]{6}$/iu;

const THEME_COLOR_NAMES = new Map<string, readonly string[]>([
  ["dk1", ["dark1", "text1"]],
  ["lt1", ["light1", "background1"]],
  ["dk2", ["dark2", "text2"]],
  ["lt2", ["light2", "background2"]],
  ...[1, 2, 3, 4, 5, 6].map((index): [string, string[]] => [`accent${index}`, [`accent${index}`]]),
  ["hlink", ["hyperlink"]],
  ["folHlink", ["followedHyperlink"]],
]);

const FONT_SLOTS: ReadonlyArray<readonly [ImportedFontSlot, string]> = [
  ["ascii", "asciiTheme"],
  ["hAnsi", "hAnsiTheme"],
  ["eastAsia", "eastAsiaTheme"],
  ["cs", "cstheme"],
];

/** The font each script uses. A theme reference wins over a literal font, as in Word. */
export function parseScriptFonts(
  fonts: XmlElement | undefined,
  theme: DocxTheme | undefined,
): { fonts: ImportedScriptFonts; themed: boolean; eastAsiaTheme: boolean } {
  const result: ImportedScriptFonts = {};
  let themed = false;
  for (const [slot, themeAttribute] of FONT_SLOTS) {
    const reference = attribute(fonts, themeAttribute);
    if (reference !== undefined) {
      themed = true;
      result[slot] = themeFont(reference, theme);
      continue;
    }
    const literal = attribute(fonts, slot);
    if (literal !== undefined) result[slot] = literal;
  }
  return {
    fonts: result,
    themed,
    eastAsiaTheme: attribute(fonts, "eastAsiaTheme") !== undefined,
  };
}

/** `null` when the theme leaves the choice for that script to the application. */
function themeFont(reference: string, theme: DocxTheme | undefined): string | null {
  const match = /^(major|minor)(Ascii|HAnsi|EastAsia|Bidi)$/u.exec(reference);
  const fonts = match?.[1] === "major" ? theme?.major : theme?.minor;
  const latin = match?.[2] === "Ascii" || match?.[2] === "HAnsi";
  const font = latin
    ? fonts?.latin
    : match?.[2] === "EastAsia"
      ? fonts?.eastAsia
      : fonts?.complexScript;
  if (!match || !theme || (latin && !font) || font?.startsWith("+")) {
    throw new DocxImportError(
      "unsupported_feature",
      "Theme font references are not represented by the document model",
      "run properties",
    );
  }
  return font || null;
}

/**
 * Word stores the resolved color next to the theme reference. That value is
 * used only when the theme really resolves to it.
 */
export function assertThemeColorIsResolved(
  color: XmlElement | undefined,
  theme: DocxTheme | undefined,
): void {
  const name = attribute(color, "themeColor");
  const tint = attribute(color, "themeTint");
  const shade = attribute(color, "themeShade");
  if (name === undefined && tint === undefined && shade === undefined) return;
  const stored = attribute(color, "val");
  const base = name === undefined ? undefined : theme?.colors.get(name);
  const expected = base === undefined ? undefined : adjustedColor(base, tint, shade);
  if (
    expected === undefined ||
    stored === undefined ||
    !HEX_COLOR.test(stored) ||
    channels(stored).some((channel, index) => Math.abs(channel - expected[index]!) > 4)
  ) {
    throw new DocxImportError(
      "unsupported_feature",
      "Theme colors are not represented by the document model",
      "run properties",
    );
  }
}

function channels(hex: string): [number, number, number] {
  return [0, 2, 4].map((start) => Number.parseInt(hex.slice(start, start + 2), 16)) as [
    number,
    number,
    number,
  ];
}

/** Tint and shade scale the lightness of the color in HSL space. */
function adjustedColor(
  hex: string,
  tint: string | undefined,
  shade: string | undefined,
): readonly number[] | undefined {
  const fraction = (value: string | undefined): number | undefined =>
    value === undefined
      ? 1
      : /^[0-9a-f]{2}$/iu.test(value)
        ? Number.parseInt(value, 16) / 255
        : undefined;
  const tinted = fraction(tint);
  const shaded = fraction(shade);
  if (tinted === undefined || shaded === undefined) return undefined;
  const base = channels(hex);
  if (tint === undefined && shade === undefined) return base;
  const [red, green, blue] = base.map((channel) => channel / 255) as [number, number, number];
  const high = Math.max(red, green, blue);
  const low = Math.min(red, green, blue);
  const spread = high - low;
  const lightness = (high + low) / 2;
  const saturation = spread === 0 ? 0 : spread / (1 - Math.abs(2 * lightness - 1));
  const hue =
    spread === 0
      ? 0
      : high === red
        ? (((green - blue) / spread) % 6) * 60
        : high === green
          ? ((blue - red) / spread + 2) * 60
          : ((red - green) / spread + 4) * 60;
  const target = lightness * shaded * tinted + (1 - tinted);
  const reach = saturation * Math.min(target, 1 - target);
  return [0, 8, 4].map((offset) => {
    const position = (((offset + hue / 30) % 12) + 12) % 12;
    return (target - reach * Math.max(-1, Math.min(position - 3, 9 - position, 1))) * 255;
  });
}
