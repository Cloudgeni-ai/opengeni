/**
 * A person's own appearance: light, dark or the system's, one theme for each
 * (a preset plus optional accent, background and foreground colors), the
 * interface and code fonts and the text size. Every default is today's look,
 * so a person who never changes anything sees exactly the product default.
 * Stored per person and applied wherever they sign in.
 *
 * Free of schema libraries so the app's first paint can read it; the request
 * and response schemas are in `./appearance`.
 */
export const APPEARANCE_MODES = ["system", "light", "dark"] as const;
export const APPEARANCE_PRESETS = ["default", "slate", "sand", "sage", "contrast"] as const;
export const APPEARANCE_UI_FONTS = ["default", "system", "geist", "atkinson"] as const;
export const APPEARANCE_CODE_FONTS = ["default", "system", "geist-mono", "fira-code"] as const;
export const APPEARANCE_TEXT_SIZES = ["default", "small", "large"] as const;
export const APPEARANCE_COLOR_PATTERN = /^#[0-9a-f]{6}$/u;
/**
 * A font installed on the person's device, by family name. Only letters,
 * digits, spaces, dots, hyphens and underscores, so the name is always safe
 * inside a quoted CSS string; families with other characters aren't offered.
 */
export const APPEARANCE_LOCAL_FONT_PATTERN = /^local:[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u;

export type AppearanceMode = (typeof APPEARANCE_MODES)[number];
export type AppearancePreset = (typeof APPEARANCE_PRESETS)[number];
export type AppearanceUiFont = (typeof APPEARANCE_UI_FONTS)[number] | `local:${string}`;
export type AppearanceCodeFont = (typeof APPEARANCE_CODE_FONTS)[number];
export type AppearanceTextSize = (typeof APPEARANCE_TEXT_SIZES)[number];
/** `default` keeps the preset's own color; otherwise a 6-digit lowercase hex color. */
export type AppearanceColor = "default" | `#${string}`;

/** One theme, used while the app is light or while it is dark. */
export type AppearanceTheme = {
  preset: AppearancePreset;
  accent: AppearanceColor;
  background: AppearanceColor;
  foreground: AppearanceColor;
};

export type AppearanceSettings = {
  mode: AppearanceMode;
  light: AppearanceTheme;
  dark: AppearanceTheme;
  uiFont: AppearanceUiFont;
  codeFont: AppearanceCodeFont;
  textSize: AppearanceTextSize;
};

export const DEFAULT_APPEARANCE_THEME: AppearanceTheme = Object.freeze({
  preset: "default",
  accent: "default",
  background: "default",
  foreground: "default",
});

export const DEFAULT_APPEARANCE_SETTINGS: AppearanceSettings = Object.freeze({
  mode: "system",
  light: DEFAULT_APPEARANCE_THEME,
  dark: DEFAULT_APPEARANCE_THEME,
  uiFont: "default",
  codeFont: "default",
  textSize: "default",
});

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

function parseColor(value: unknown): AppearanceColor {
  const color = typeof value === "string" ? value.toLowerCase() : "";
  return APPEARANCE_COLOR_PATTERN.test(color) ? (color as AppearanceColor) : "default";
}

/** Reads one theme leniently, as `parseAppearanceSettings` does. */
export function parseAppearanceTheme(value: unknown): AppearanceTheme {
  const input = asRecord(value);
  return {
    preset: APPEARANCE_PRESETS.includes(input.preset as AppearancePreset)
      ? (input.preset as AppearancePreset)
      : "default",
    accent: parseColor(input.accent),
    background: parseColor(input.background),
    foreground: parseColor(input.foreground),
  };
}

export function isAppearanceUiFont(value: unknown): value is AppearanceUiFont {
  return (
    typeof value === "string" &&
    ((APPEARANCE_UI_FONTS as readonly string[]).includes(value) ||
      APPEARANCE_LOCAL_FONT_PATTERN.test(value))
  );
}

/**
 * Reads stored or received settings leniently: a field this version does not
 * know (written by a newer client, or damaged) falls back to its default
 * instead of discarding the person's other choices.
 */
export function parseAppearanceSettings(value: unknown): AppearanceSettings {
  const input = asRecord(value);
  const pick = <T extends string>(options: readonly T[], field: string, fallback: T): T =>
    options.includes(input[field] as T) ? (input[field] as T) : fallback;
  return {
    mode: pick(APPEARANCE_MODES, "mode", DEFAULT_APPEARANCE_SETTINGS.mode),
    light: parseAppearanceTheme(input.light),
    dark: parseAppearanceTheme(input.dark),
    uiFont: isAppearanceUiFont(input.uiFont) ? input.uiFont : DEFAULT_APPEARANCE_SETTINGS.uiFont,
    codeFont: pick(APPEARANCE_CODE_FONTS, "codeFont", DEFAULT_APPEARANCE_SETTINGS.codeFont),
    textSize: pick(APPEARANCE_TEXT_SIZES, "textSize", DEFAULT_APPEARANCE_SETTINGS.textSize),
  };
}

/** The prefix of a shared theme string: `opengeni-theme-v1:` then the theme as JSON. */
export const APPEARANCE_THEME_SHARE_PREFIX = "opengeni-theme-v1:";

/** A theme as a string someone can paste into Import. */
export function encodeAppearanceTheme(theme: AppearanceTheme): string {
  return `${APPEARANCE_THEME_SHARE_PREFIX}${JSON.stringify(parseAppearanceTheme(theme))}`;
}

/**
 * Reads a pasted theme: the shared string, or the bare JSON. Null when it
 * isn't a theme at all; unknown values inside fall back to the defaults.
 */
export function decodeAppearanceTheme(text: string): AppearanceTheme | null {
  const trimmed = text.trim();
  const json = trimmed.startsWith(APPEARANCE_THEME_SHARE_PREFIX)
    ? trimmed.slice(APPEARANCE_THEME_SHARE_PREFIX.length)
    : trimmed;
  if (json.length > 2048) return null;
  try {
    const value = JSON.parse(json) as unknown;
    const input = asRecord(value);
    if (!["preset", "accent", "background", "foreground"].some((key) => key in input)) return null;
    return parseAppearanceTheme(value);
  } catch {
    return null;
  }
}
