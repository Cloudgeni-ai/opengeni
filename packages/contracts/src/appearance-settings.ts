/**
 * A person's own appearance: light or dark, the colour palette, the accent,
 * the interface and code fonts and the text size. Every field's first value
 * is today's look, so a person who never changes anything sees exactly the
 * product default. Stored per person and applied wherever they sign in.
 *
 * Free of schema libraries so the app's first paint can read it; the request
 * and response schemas are in `./appearance`.
 */
export const APPEARANCE_MODES = ["system", "light", "dark"] as const;
export const APPEARANCE_PALETTES = ["default", "contrast", "slate", "sand", "sage"] as const;
export const APPEARANCE_UI_FONTS = ["default", "geist", "atkinson", "system"] as const;
export const APPEARANCE_CODE_FONTS = ["default", "geist-mono", "fira-code", "system"] as const;
export const APPEARANCE_TEXT_SIZES = ["default", "small", "large"] as const;
export const APPEARANCE_ACCENT_PATTERN = /^#[0-9a-f]{6}$/u;

export type AppearanceMode = (typeof APPEARANCE_MODES)[number];
export type AppearancePalette = (typeof APPEARANCE_PALETTES)[number];
export type AppearanceUiFont = (typeof APPEARANCE_UI_FONTS)[number];
export type AppearanceCodeFont = (typeof APPEARANCE_CODE_FONTS)[number];
export type AppearanceTextSize = (typeof APPEARANCE_TEXT_SIZES)[number];
/** `default` keeps the product's neutral accent; otherwise a 6-digit lowercase hex colour. */
export type AppearanceAccent = "default" | `#${string}`;

export type AppearanceSettings = {
  mode: AppearanceMode;
  palette: AppearancePalette;
  accent: AppearanceAccent;
  uiFont: AppearanceUiFont;
  codeFont: AppearanceCodeFont;
  textSize: AppearanceTextSize;
};

export const DEFAULT_APPEARANCE_SETTINGS: AppearanceSettings = Object.freeze({
  mode: "system",
  palette: "default",
  accent: "default",
  uiFont: "default",
  codeFont: "default",
  textSize: "default",
});

/**
 * Reads stored or received settings leniently: a field this version does not
 * know (written by a newer client, or damaged) falls back to its default
 * instead of discarding the person's other choices.
 */
export function parseAppearanceSettings(value: unknown): AppearanceSettings {
  const input = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const pick = <T extends string>(options: readonly T[], field: string, fallback: T): T =>
    options.includes(input[field] as T) ? (input[field] as T) : fallback;
  const accent = typeof input.accent === "string" ? input.accent.toLowerCase() : "";
  return {
    mode: pick(APPEARANCE_MODES, "mode", DEFAULT_APPEARANCE_SETTINGS.mode),
    palette: pick(APPEARANCE_PALETTES, "palette", DEFAULT_APPEARANCE_SETTINGS.palette),
    accent: APPEARANCE_ACCENT_PATTERN.test(accent)
      ? (accent as AppearanceAccent)
      : DEFAULT_APPEARANCE_SETTINGS.accent,
    uiFont: pick(APPEARANCE_UI_FONTS, "uiFont", DEFAULT_APPEARANCE_SETTINGS.uiFont),
    codeFont: pick(APPEARANCE_CODE_FONTS, "codeFont", DEFAULT_APPEARANCE_SETTINGS.codeFont),
    textSize: pick(APPEARANCE_TEXT_SIZES, "textSize", DEFAULT_APPEARANCE_SETTINGS.textSize),
  };
}
