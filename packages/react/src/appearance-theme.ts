// A person's appearance as design tokens. Every choice resolves to values for
// the same `--og-*` tokens the product already draws with, so every surface
// follows without component changes. The default settings produce no
// overrides at all: today's look is exactly the stock `styles/tokens.css`.
//
// Readability is enforced here, not left to the choice: palettes and accents
// are moved in OKLCH lightness (keeping their hue) until every text token
// keeps WCAG AA 4.5:1 on the surfaces it sits on, accent marks keep 3:1, and
// the primary button keeps 4.5:1 for its label.
//
// Light and dark each have their own theme: a preset, optionally with the
// person's own accent, background and foreground. A custom background moves
// every surface with it (keeping the preset's steps between them) within a
// lightness range that stays light or dark; a custom foreground moves every
// ink with it. Status, error and link colors keep their hue and only move in
// lightness when a custom background or foreground would make them hard to
// read.
import {
  APPEARANCE_LOCAL_FONT_PATTERN,
  DEFAULT_APPEARANCE_THEME,
  type AppearanceCodeFont,
  type AppearancePreset,
  type AppearanceSettings,
  type AppearanceTextSize,
  type AppearanceTheme,
  type AppearanceUiFont,
} from "@opengeni/contracts/appearance-settings";
import { STOCK_COLOR_TOKENS } from "./lib/stock-color-tokens";

export type ThemeMode = "light" | "dark";
type Tokens = Record<string, string>;

/* Colour math ---------------------------------------------------------------- */

type Rgb = readonly [number, number, number];
type Oklch = { l: number; c: number; h: number };

function hexToRgb(hex: string): Rgb {
  return [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
}

function rgbToHex(rgb: Rgb): string {
  return `#${rgb
    .map((channel) =>
      Math.round(Math.min(1, Math.max(0, channel)) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const fromLinear = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function toOklch(hex: string): Oklch {
  const [r, g, b] = hexToRgb(hex).map(toLinear) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const hue = (Math.atan2(B, A) * 180) / Math.PI;
  return { l: L, c: Math.hypot(A, B), h: hue < 0 ? hue + 360 : hue };
}

/** Linear sRGB of an OKLCH colour; may fall outside the gamut. */
function oklchToLinear({ l: L, c, h }: Oklch): Rgb {
  const A = c * Math.cos((h * Math.PI) / 180);
  const B = c * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

const inGamut = (rgb: Rgb) => rgb.every((channel) => channel >= -1e-4 && channel <= 1 + 1e-4);

/** The sRGB hex of an OKLCH colour, reducing chroma (never hue or lightness) to fit. */
function oklchToHex(color: Oklch): string {
  const l = Math.min(1, Math.max(0, color.l));
  let c = Math.max(0, color.c);
  if (!inGamut(oklchToLinear({ l, c, h: color.h }))) {
    let low = 0;
    let high = c;
    for (let step = 0; step < 24; step += 1) {
      const middle = (low + high) / 2;
      if (inGamut(oklchToLinear({ l, c: middle, h: color.h }))) low = middle;
      else high = middle;
    }
    c = low;
  }
  return rgbToHex(oklchToLinear({ l, c, h: color.h }).map(fromLinear) as unknown as Rgb);
}

function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map(toLinear) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2 contrast ratio of two opaque sRGB hex colours. */
export function contrastRatio(first: string, second: string): number {
  const [high, low] = [luminance(first), luminance(second)].sort((x, y) => y - x) as [
    number,
    number,
  ];
  return (high + 0.05) / (low + 0.05);
}

const minimumContrast = (color: string, grounds: readonly string[]) =>
  Math.min(...grounds.map((ground) => contrastRatio(color, ground)));

/**
 * Moves `color` in OKLCH lightness, keeping its hue, until it reaches
 * `target` contrast with every ground. Tries the preferred direction first
 * and returns the best colour found if neither direction reaches it.
 */
function ensureContrast(
  color: string,
  grounds: readonly string[],
  target: number,
  prefer: "lighter" | "darker",
): string {
  if (minimumContrast(color, grounds) >= target) return color;
  const start = toOklch(color);
  let best = color;
  for (const direction of prefer === "lighter" ? [1, -1] : [-1, 1]) {
    for (let step = 1; step <= 100; step += 1) {
      const l = start.l + direction * step * 0.01;
      if (l < 0 || l > 1) break;
      const candidate = oklchToHex({ ...start, l });
      if (minimumContrast(candidate, grounds) >= target) return candidate;
      if (minimumContrast(candidate, grounds) > minimumContrast(best, grounds)) best = candidate;
    }
  }
  return best;
}

/* Stock tokens ---------------------------------------------------------------- */

const MODE_INDEX: Record<ThemeMode, 0 | 1> = { dark: 0, light: 1 };

/** A stock value as hex: `#rrggbb` as is, `oklch(L C H)` converted; null for anything else. */
function stockHex(value: string): string | null {
  if (/^#[0-9a-f]{6}$/u.test(value)) return value;
  const match = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/u.exec(value);
  return match
    ? oklchToHex({ l: Number(match[1]), c: Number(match[2]), h: Number(match[3]) })
    : null;
}

function stockTokens(mode: ThemeMode): Tokens {
  const tokens: Tokens = {};
  for (const [name, values] of Object.entries(STOCK_COLOR_TOKENS)) {
    const hex = stockHex(values[MODE_INDEX[mode]]);
    if (hex) tokens[name.replace("--og-color-", "")] = hex;
  }
  return tokens;
}

/** Grounds that text sits on (DESIGN.md: canvas, the rail, Surface 1 and 2). */
const TEXT_GROUNDS = ["canvas", "bg", "surface-1", "surface-2"] as const;
const TEXT_TOKENS = ["fg", "fg-label", "fg-muted", "fg-subtle"] as const;
/** Colored text that keeps its meaning (state, errors, links) whatever the theme. */
const STATUS_TOKENS = [
  "link",
  "danger",
  "status-queued",
  "status-running",
  "status-idle",
  "status-waiting",
  "status-failed",
  "status-cancelled",
] as const;

/* Presets -------------------------------------------------------------------- */

type PresetSpec =
  | { kind: "stock" }
  | { kind: "tint"; hue: number; chroma: Record<ThemeMode, number> }
  | { kind: "explicit"; tokens: Record<ThemeMode, Tokens> };

export const APPEARANCE_PRESET_SPECS: Record<AppearancePreset, PresetSpec> = {
  default: { kind: "stock" },
  // Pure black and white with brighter body text and stronger hairlines.
  contrast: {
    kind: "explicit",
    tokens: {
      dark: {
        bg: "#0a0a0a",
        canvas: "#000000",
        "surface-1": "#121212",
        "surface-2": "#1c1c1c",
        "surface-3": "#262626",
        selection: "#2e2e2e",
        border: "#6b6b6b",
        "border-strong": "#8f8f8f",
        fg: "#ffffff",
        "fg-label": "#f5f5f5",
        "fg-muted": "#cfcfcf",
        "fg-subtle": "#b5b5b5",
        accent: "#e0e0e0",
        "accent-strong": "#f0f0f0",
        "accent-deep": "#f0f0f0",
        primary: "#ffffff",
        "primary-border": "#ffffff",
        "switch-track": "#5c5c5c",
        "switch-thumb": "#d4d4d4",
      },
      light: {
        bg: "#f5f5f5",
        canvas: "#ffffff",
        "surface-1": "#ffffff",
        "surface-2": "#f0f0f0",
        "surface-3": "#e3e3e3",
        selection: "#e6e6e6",
        border: "#949494",
        "border-strong": "#6e6e6e",
        fg: "#000000",
        "fg-label": "#0d0d0d",
        "fg-muted": "#333333",
        "fg-subtle": "#474747",
        accent: "#333333",
        "accent-strong": "#1a1a1a",
        "accent-deep": "#1a1a1a",
        primary: "#000000",
        "primary-border": "#000000",
        "switch-track": "#8a8a8a",
        "switch-thumb": "#ffffff",
      },
    },
  },
  // Cool blue-grey.
  slate: { kind: "tint", hue: 255, chroma: { light: 0.008, dark: 0.022 } },
  // Warm paper.
  sand: { kind: "tint", hue: 80, chroma: { light: 0.009, dark: 0.013 } },
  // Soft green-grey.
  sage: { kind: "tint", hue: 150, chroma: { light: 0.009, dark: 0.016 } },
};

/** How strongly each neutral takes a palette's tint (surfaces carry it; text a hint). */
const TINT_WEIGHT: Record<string, number> = {
  bg: 1,
  canvas: 0.8,
  "surface-1": 0.9,
  "surface-2": 1,
  "surface-3": 1,
  selection: 1,
  border: 1.1,
  "border-strong": 1.1,
  fg: 0.35,
  "fg-label": 0.4,
  "fg-muted": 0.7,
  "fg-subtle": 0.8,
  accent: 0.8,
  "accent-strong": 0.6,
  "accent-deep": 0.6,
  primary: 0.4,
  "primary-border": 0.4,
  "switch-track": 1,
  "switch-thumb": 0.6,
};

function presetTokens(preset: AppearancePreset, mode: ThemeMode): Tokens {
  const tokens = stockTokens(mode);
  const spec = APPEARANCE_PRESET_SPECS[preset];
  if (spec.kind === "explicit") Object.assign(tokens, spec.tokens[mode]);
  if (spec.kind === "tint") {
    for (const [name, weight] of Object.entries(TINT_WEIGHT)) {
      const stock = toOklch(tokens[name]!);
      // White surfaces cannot hold a tint; step them just off white in light.
      const l = mode === "light" && weight >= 0.8 ? Math.min(stock.l, 0.988) : stock.l;
      tokens[name] = oklchToHex({ l, c: spec.chroma[mode] * weight, h: spec.hue });
    }
  }
  return tokens;
}

/* Custom background and foreground ------------------------------------------- */

/**
 * The lightness a custom background may have in each theme, so a dark theme
 * stays dark and a light one light, and the status colors (which keep their
 * hue) still have room to reach 4.5:1 on it.
 */
const BACKGROUND_LIGHTNESS: Record<ThemeMode, readonly [number, number]> = {
  dark: [0, 0.36],
  light: [0.86, 1],
};
/** Surfaces and lines may step a little beyond the background's range, no further. */
const SURFACE_LIGHTNESS: Record<ThemeMode, readonly [number, number]> = {
  dark: [0, 0.44],
  light: [0.8, 1],
};

/** The background as shown: the chosen color moved into its theme's lightness range. */
export function readableBackground(color: string, mode: ThemeMode): string {
  const [min, max] = BACKGROUND_LIGHTNESS[mode];
  const oklch = toOklch(color);
  if (oklch.l >= min && oklch.l <= max) return color;
  return oklchToHex({ ...oklch, l: Math.min(max, Math.max(min, oklch.l)) });
}

/** Surfaces and lines that move with the background. */
const SURFACE_TOKENS = [
  "bg",
  "surface-1",
  "surface-2",
  "surface-3",
  "selection",
  "border",
  "border-strong",
  "switch-track",
] as const;
/** Inks that move with the foreground, at their share of the way from the canvas to it. */
const INK_TOKENS = [
  "fg-label",
  "fg-muted",
  "fg-subtle",
  "accent",
  "accent-strong",
  "accent-deep",
  "primary",
  "primary-border",
  "switch-thumb",
] as const;
const ACCENT_INKS: ReadonlySet<string> = new Set([
  "accent",
  "accent-strong",
  "accent-deep",
  "primary",
  "primary-border",
  "switch-thumb",
]);

const clampUnit = (value: number) => Math.min(1, Math.max(0, value));

function applyBackgroundAndForeground(
  tokens: Tokens,
  theme: AppearanceTheme,
  mode: ThemeMode,
): void {
  const before = toOklch(tokens.canvas!);
  const oldFg = toOklch(tokens.fg!);
  const span = oldFg.l - before.l;
  const shares = Object.fromEntries(
    INK_TOKENS.map((name) => [name, span ? (toOklch(tokens[name]!).l - before.l) / span : 1]),
  );

  if (theme.background !== "default") {
    const canvas = readableBackground(theme.background, mode);
    const target = toOklch(canvas);
    const [min, max] = SURFACE_LIGHTNESS[mode];
    for (const name of SURFACE_TOKENS) {
      const stock = toOklch(tokens[name]!);
      // Lines keep their full step from the canvas; surfaces stay in range.
      const line = name.startsWith("border") || name === "switch-track";
      const l = clampUnit(stock.l + target.l - before.l);
      tokens[name] = oklchToHex({
        l: line ? l : Math.min(max, Math.max(min, l)),
        c: target.c * (TINT_WEIGHT[name] ?? 1),
        h: target.h,
      });
    }
    tokens.canvas = canvas;
  }

  const grounds = [...TEXT_GROUNDS.map((ground) => tokens[ground]!), tokens.selection!];
  const away = mode === "dark" ? "lighter" : "darker";
  // Body text keeps 7:1 so the quieter inks between it and the canvas have room.
  const fg = ensureContrast(
    theme.foreground === "default" ? tokens.fg! : theme.foreground,
    grounds,
    7,
    away,
  );
  const ink = toOklch(fg);
  const canvasL = toOklch(tokens.canvas!).l;
  tokens.fg = fg;
  for (const name of INK_TOKENS) {
    // With the default foreground, the accent family keeps its own values
    // (the contrast passes below still move it when they must), so a
    // background alone doesn't override another palette's accent.
    if (theme.foreground === "default" && ACCENT_INKS.has(name)) continue;
    const share = shares[name]!;
    const stock = toOklch(tokens[name]!);
    tokens[name] = oklchToHex({
      l: clampUnit(canvasL + share * (ink.l - canvasL)),
      // A custom foreground tints the inks; otherwise they keep their own color.
      c: theme.foreground === "default" ? stock.c : ink.c * Math.min(1, Math.max(0, share)),
      h: theme.foreground === "default" ? stock.h : ink.h,
    });
  }
}

/** Labels on solid fills (the primary button, find highlights) keep 4.5:1. */
function fixFillLabels(tokens: Tokens, mode: ThemeMode): void {
  const primaryFg = contrastRatio(WHITE, tokens.primary!) >= 3 ? WHITE : INK;
  tokens["primary-fg"] = primaryFg;
  tokens.primary = ensureContrast(
    tokens.primary!,
    [primaryFg],
    4.5,
    primaryFg === WHITE ? "darker" : "lighter",
  );
  tokens["primary-border"] = tokens.primary;
  fixAccentFills(tokens, tokens["accent-deep"]!, mode);
}

/**
 * Accent and accent-deep fills both carry accent-fg labels at 4.5:1. The
 * label is whichever reads better on the accent; when neither reaches 4.5:1,
 * the label contrasting the mode's grounds is used and the accent moves away
 * from the grounds, so its 3:1 marks still hold.
 */
function fixAccentFills(tokens: Tokens, deep: string, mode: ThemeMode): void {
  const accent = tokens.accent!;
  const best = contrastRatio(WHITE, accent) >= contrastRatio(INK, accent) ? WHITE : INK;
  const accentFg = contrastRatio(best, accent) >= 4.5 ? best : mode === "dark" ? INK : WHITE;
  const direction = accentFg === WHITE ? "darker" : "lighter";
  tokens.accent = ensureContrast(accent, [accentFg], 4.5, direction);
  tokens["accent-fg"] = accentFg;
  tokens["accent-deep"] = ensureContrast(deep, [accentFg], 4.5, direction);
}

/** Status, error and link text keep their hue and 4.5:1 on every ground. */
function enforceStatusContrast(tokens: Tokens, mode: ThemeMode): void {
  const away = mode === "dark" ? "lighter" : "darker";
  const grounds = [...TEXT_GROUNDS.map((ground) => tokens[ground]!), tokens.selection!];
  for (const name of STATUS_TOKENS) {
    if (tokens[name]) tokens[name] = ensureContrast(tokens[name], grounds, 4.5, away);
  }
  // The preset's own accent, as marks (3:1) and as text on every surface (4.5:1).
  tokens.accent = ensureContrast(tokens.accent!, grounds, 3, away);
  tokens["accent-strong"] = ensureContrast(
    tokens["accent-strong"]!,
    [...grounds, tokens["surface-3"]!],
    4.5,
    away,
  );
}

/** A ground under the hover wash: `--og-color-hover`, fg at 6% (light) or 8% (dark). */
export function hoverWash(fg: string, ground: string, mode: ThemeMode): string {
  const share = mode === "dark" ? 0.08 : 0.06;
  const [ink, base] = [hexToRgb(fg), hexToRgb(ground)];
  return rgbToHex(
    base.map((channel, i) => ink[i]! * share + channel * (1 - share)) as [number, number, number],
  );
}

/** Keeps every text token AA-readable on every ground it sits on. */
function enforceTextContrast(tokens: Tokens, mode: ThemeMode): void {
  const away = mode === "dark" ? "lighter" : "darker";
  for (const name of TEXT_TOKENS) {
    const grounds = TEXT_GROUNDS.map((ground) => tokens[ground]!);
    // Raised fills carry titles, labels and descriptions too; subtle text is
    // muted there (the raised surface rule in styles/index.css).
    if (name !== "fg-subtle") {
      const hovered = grounds.map((ground) => hoverWash(tokens.fg!, ground, mode));
      grounds.push(tokens["surface-3"]!, tokens.selection!, ...hovered);
    }
    tokens[name] = ensureContrast(tokens[name]!, grounds, 4.5, away);
  }
}

/* Accent ---------------------------------------------------------------------- */

/** The curated accents; any other `#rrggbb` is a custom accent. */
export const APPEARANCE_ACCENT_PRESETS = [
  { id: "blue", label: "Blue", color: "#3b82f6" },
  { id: "violet", label: "Violet", color: "#8b5cf6" },
  { id: "green", label: "Green", color: "#16a34a" },
  { id: "orange", label: "Orange", color: "#ea580c" },
  { id: "pink", label: "Pink", color: "#db2777" },
] as const;

const INK = "#171717";
const WHITE = "#ffffff";

function applyAccent(tokens: Tokens, accent: string, mode: ThemeMode): void {
  const away = mode === "dark" ? "lighter" : "darker";
  const grounds = [...TEXT_GROUNDS.map((ground) => tokens[ground]!), tokens.selection!];
  // Icons, focus rings, the active tab bar and selected rings: 3:1 marks.
  tokens.accent = ensureContrast(accent, grounds, 3, away);
  // Accent ink used as text: 4.5:1 on every surface, the raised ones included.
  tokens["accent-strong"] = ensureContrast(accent, [...grounds, tokens["surface-3"]!], 4.5, away);
  fixAccentFills(tokens, tokens["accent-strong"], mode);
  // The solid primary button (and a switch that is on) takes the accent with
  // whichever label reads on it, the fill adjusted until the label has 4.5:1.
  const primaryFg = contrastRatio(WHITE, accent) >= 3 ? WHITE : INK;
  const primary = ensureContrast(
    accent,
    [primaryFg],
    4.5,
    primaryFg === WHITE ? "darker" : "lighter",
  );
  tokens["primary-fg"] = primaryFg;
  tokens.primary = primary;
  // A pale fill (yellow on white) keeps a visible edge: the 3:1 accent mark.
  tokens["primary-border"] = contrastRatio(primary, tokens.canvas!) >= 3 ? primary : tokens.accent;
}

/* Type ------------------------------------------------------------------------ */

const STOCK_SANS_TAIL = `"Inter Variable", "Noto Sans JP Variable", "Noto Sans Arabic Variable", ui-sans-serif, system-ui, sans-serif`;
const STOCK_MONO_TAIL = `ui-monospace, SFMono-Regular, "Noto Sans JP Variable", "Noto Sans Arabic Variable", Menlo, monospace`;

export const APPEARANCE_UI_FONT_FAMILIES: Record<
  Exclude<AppearanceUiFont, "default" | `local:${string}`>,
  string
> = {
  geist: `"Geist Variable", ${STOCK_SANS_TAIL}`,
  atkinson: `"Atkinson Hyperlegible Next Variable", ${STOCK_SANS_TAIL}`,
  system: `system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans JP Variable", "Noto Sans Arabic Variable", sans-serif`,
};

/**
 * The CSS font stack for an interface font, or null for the default. A font
 * installed on the device comes first, by name, before the default stack;
 * the name is checked again here so a stored value can never break out of
 * its quotes.
 */
export function uiFontFamily(font: AppearanceUiFont): string | null {
  if (font === "default") return null;
  if (font.startsWith("local:")) {
    return APPEARANCE_LOCAL_FONT_PATTERN.test(font)
      ? `"${font.slice("local:".length)}", ${STOCK_SANS_TAIL}`
      : null;
  }
  return APPEARANCE_UI_FONT_FAMILIES[font as keyof typeof APPEARANCE_UI_FONT_FAMILIES] ?? null;
}

export const APPEARANCE_CODE_FONT_FAMILIES: Record<
  Exclude<AppearanceCodeFont, "default">,
  string
> = {
  "geist-mono": `"Geist Mono Variable", ${STOCK_MONO_TAIL}`,
  "fira-code": `"Fira Code Variable", ${STOCK_MONO_TAIL}`,
  system: `ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace`,
};

const TEXT_SCALE: Record<AppearanceTextSize, number> = { small: 0.9375, default: 1, large: 1.125 };

/** The px type tokens in `styles/tokens.css`, scaled with the text size. */
const PX_TYPE_TOKENS: Record<string, number> = {
  "--og-font-size-xs": 11,
  "--og-font-size-sm": 12,
  "--og-font-size-base": 13,
  "--og-font-size-md": 15,
  "--og-font-size-control": 12,
  "--og-line-height-control": 16,
  "--og-font-size-menu": 14,
  "--og-line-height-menu": 20,
  "--og-font-size-composer": 16,
  "--og-line-height-composer": 24,
  "--og-font-size-composer-wide": 15,
  "--og-line-height-composer-wide": 24,
  "--og-code-font-size": 12,
  "--og-code-line-height": 18,
};

/* Output ---------------------------------------------------------------------- */

export function isDefaultTheme(theme: AppearanceTheme): boolean {
  return (Object.keys(DEFAULT_APPEARANCE_THEME) as (keyof AppearanceTheme)[]).every(
    (key) => theme[key] === DEFAULT_APPEARANCE_THEME[key],
  );
}

/** Whether the theme carries the person's own colors on top of its preset. */
export function isCustomTheme(theme: AppearanceTheme): boolean {
  return (
    theme.accent !== "default" || theme.background !== "default" || theme.foreground !== "default"
  );
}

/** Every color token of a theme in one mode, after readability adjustment. */
export function themeTokens(
  theme: AppearanceTheme,
  mode: ThemeMode,
  /** Values the default preset starts from instead of stock (another base palette). */
  base?: Tokens,
): Tokens {
  const tokens = presetTokens(theme.preset, mode);
  if (base && theme.preset === "default") Object.assign(tokens, base);
  const ownColors = theme.background !== "default" || theme.foreground !== "default";
  if (ownColors) applyBackgroundAndForeground(tokens, theme, mode);
  enforceTextContrast(tokens, mode);
  if (ownColors) {
    enforceStatusContrast(tokens, mode);
    if (theme.accent === "default") fixFillLabels(tokens, mode);
  }
  if (theme.accent !== "default") applyAccent(tokens, theme.accent, mode);
  return tokens;
}

/**
 * The color tokens a theme changes in one mode, as `--og-color-*`
 * declarations. Empty for the default theme.
 */
export function appearanceColorTokens(theme: AppearanceTheme, mode: ThemeMode): Tokens {
  if (isDefaultTheme(theme)) return {};
  const stock = stockTokens(mode);
  const tokens = themeTokens(theme, mode);
  const changed: Tokens = {};
  for (const [name, value] of Object.entries(tokens)) {
    if (stock[name] !== value) changed[`--og-color-${name}`] = value;
  }
  return changed;
}

/**
 * The simplified interface's own palette (`apps/web/src/styles.css`, kept in
 * sync by a test), so a theme on top of it starts from, and checks contrast
 * against, what that interface really shows.
 */
export const SIMPLIFIED_INTERFACE_TOKENS: Readonly<Record<ThemeMode, Readonly<Tokens>>> = {
  light: {
    bg: "#fafaf8",
    "surface-2": "#f1f2ef",
    "surface-3": "#e8e9e5",
    selection: "#e6e7e3",
    border: "#e6e6e2",
    "border-strong": "#d2d3ce",
    accent: "#237058",
    "accent-strong": "#126b50",
    "accent-deep": "#126b50",
    "accent-fg": "#ffffff",
    primary: "#242424",
    "primary-fg": "#ffffff",
    "primary-border": "#242424",
  },
  dark: {
    accent: "#83cbb0",
    "accent-strong": "#a6dcc8",
    "accent-deep": "#a6dcc8",
    "accent-fg": "#202020",
    primary: "#e6e6e6",
    "primary-fg": "#202020",
    "primary-border": "#e6e6e6",
  },
};

/**
 * The same theme under the simplified interface: every color the plain rule
 * sets or that interface's palette sets, computed from that palette, so its
 * colors are contrast-checked too and a chosen preset replaces it whole.
 */
function simplifiedColorTokens(theme: AppearanceTheme, mode: ThemeMode, plain: Tokens): Tokens {
  if (isDefaultTheme(theme)) return {};
  const palette = SIMPLIFIED_INTERFACE_TOKENS[mode];
  const tokens = themeTokens(theme, mode, palette);
  const shown: Tokens = { ...stockTokens(mode), ...palette };
  const names = new Set([
    ...Object.keys(plain),
    ...Object.keys(palette).map((name) => `--og-color-${name}`),
    ...Object.keys(tokens)
      .filter((name) => tokens[name] !== shown[name])
      .map((name) => `--og-color-${name}`),
  ]);
  const result: Tokens = {};
  for (const name of names) {
    const value = tokens[name.slice("--og-color-".length)];
    if (value) result[name] = value;
  }
  return result;
}

/** Font and size declarations for the document root. Empty for the defaults. */
export function appearanceTypeTokens(settings: AppearanceSettings): Tokens {
  const tokens: Tokens = {};
  const family = uiFontFamily(settings.uiFont);
  if (family) {
    tokens["--og-font-sans"] = family;
    tokens["--font-sans"] = family;
    // Inter's alternate glyphs (cv11, ss01, ss03) mean other things elsewhere.
    tokens["--og-font-features"] = "normal";
  }
  if (settings.codeFont !== "default") {
    const mono = APPEARANCE_CODE_FONT_FAMILIES[settings.codeFont];
    tokens["--og-font-mono"] = mono;
    tokens["--font-mono"] = mono;
  }
  const scale = TEXT_SCALE[settings.textSize];
  if (scale !== 1) {
    for (const [name, px] of Object.entries(PX_TYPE_TOKENS)) {
      tokens[name] = `${Math.round(px * scale)}px`;
    }
  }
  return tokens;
}

const declarations = (tokens: Tokens) =>
  Object.entries(tokens)
    .map(([name, value]) => `${name}: ${value};`)
    .join(" ");

/**
 * A subtree marked `data-og-appearance="none"` keeps the stock tokens: a
 * sample of another product's look, or a preview of the default itself.
 */
export const KEEP_STOCK_APPEARANCE_ATTRIBUTE = "data-og-appearance";
const KEEP_STOCK = ':not([data-og-appearance="none"], [data-og-appearance="none"] *)';

/**
 * The stylesheet for this person's settings, or "" when they keep the
 * default look. Theme blocks also reach nested themed subtrees (a light
 * preview inside a dark page), and outrank the stock theme selectors and the
 * simplified interface's palette, whatever order the sheets load in.
 */
export function appearanceStylesheet(settings: AppearanceSettings): string {
  const rules: string[] = [];
  const dark = appearanceColorTokens(settings.dark, "dark");
  const light = appearanceColorTokens(settings.light, "light");
  if (Object.keys(dark).length) {
    rules.push(
      `html:root[data-og-theme="dark"], html:root [data-og-theme="dark"]${KEEP_STOCK} { ${declarations(dark)} }`,
    );
  }
  if (Object.keys(light).length) {
    rules.push(
      `html:root[data-og-theme="light"], html:root [data-og-theme="light"]${KEEP_STOCK}, html:root .og-light${KEEP_STOCK} { ${declarations(light)} }`,
    );
  }
  for (const mode of ["light", "dark"] as const) {
    const simplified = simplifiedColorTokens(settings[mode], mode, mode === "dark" ? dark : light);
    if (Object.keys(simplified).length) {
      rules.push(
        `html:root[data-og-simplified-interface][data-og-theme="${mode}"], html:root[data-og-simplified-interface] [data-og-theme="${mode}"]${KEEP_STOCK} { ${declarations(simplified)} }`,
      );
    }
  }
  // A subtree kept stock gets the stock value of every changed color, so it
  // doesn't inherit the person's colors from the page around it.
  const changed = new Set([...Object.keys(dark), ...Object.keys(light)]);
  if (changed.size) {
    for (const mode of ["light", "dark"] as const) {
      const stock: Tokens = {};
      for (const name of changed) {
        const value =
          STOCK_COLOR_TOKENS[name as keyof typeof STOCK_COLOR_TOKENS]?.[MODE_INDEX[mode]];
        if (value) stock[name] = value;
      }
      rules.push(
        `html:root [data-og-appearance="none"][data-og-theme="${mode}"] { ${declarations(stock)} }`,
      );
    }
  }
  const type = appearanceTypeTokens(settings);
  const fonts: Tokens = {};
  const sizes: Tokens = {};
  for (const [name, value] of Object.entries(type)) {
    (name in PX_TYPE_TOKENS ? sizes : fonts)[name] = value;
  }
  if (Object.keys(fonts).length) rules.push(`html:root { ${declarations(fonts)} }`);
  if (uiFontFamily(settings.uiFont)) {
    rules.push(`html:root, html:root body { font-feature-settings: normal; }`);
  }
  if (settings.textSize !== "default") {
    const size = `html:root { ${declarations(sizes)} font-size: ${100 * TEXT_SCALE[settings.textSize]}%; }`;
    // Touch screens keep 16px inputs, so phones don't zoom in on every tap.
    rules.push(settings.textSize === "small" ? `@media (pointer: fine) { ${size} }` : size);
  }
  return rules.join("\n");
}

/** Whether these settings are the default look, mode included (Reset keeps the mode). */
export function isDefaultAppearance(settings: AppearanceSettings): boolean {
  return (
    settings.mode === "system" &&
    isDefaultTheme(settings.light) &&
    isDefaultTheme(settings.dark) &&
    settings.uiFont === "default" &&
    settings.codeFont === "default" &&
    settings.textSize === "default"
  );
}

/** The colors a theme shows in one mode: for previews, swatches and the color chips. */
export function themeColors(theme: AppearanceTheme, mode: ThemeMode) {
  const tokens = themeTokens(theme, mode);
  return {
    canvas: tokens.canvas!,
    bg: tokens.bg!,
    surface: tokens["surface-2"]!,
    border: tokens.border!,
    fg: tokens.fg!,
    muted: tokens["fg-muted"]!,
    accent: tokens.accent!,
    accentText: tokens["accent-strong"]!,
    primary: tokens.primary!,
  };
}
