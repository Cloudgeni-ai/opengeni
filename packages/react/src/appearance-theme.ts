// A person's appearance as design tokens. Every choice resolves to values for
// the same `--og-*` tokens the product already draws with, so every surface
// follows without component changes. The default settings produce no
// overrides at all: today's look is exactly the stock `styles/tokens.css`.
//
// Readability is enforced here, not left to the choice: palettes and accents
// are moved in OKLCH lightness (keeping their hue) until every text token
// keeps WCAG AA 4.5:1 on the surfaces it sits on, accent marks keep 3:1, and
// the primary button keeps 4.5:1 for its label.
import {
  DEFAULT_APPEARANCE_SETTINGS,
  type AppearanceCodeFont,
  type AppearancePalette,
  type AppearanceSettings,
  type AppearanceTextSize,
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

function stockTokens(mode: ThemeMode): Tokens {
  const tokens: Tokens = {};
  for (const [name, values] of Object.entries(STOCK_COLOR_TOKENS)) {
    if (/^#[0-9a-f]{6}$/u.test(values[MODE_INDEX[mode]])) {
      tokens[name.replace("--og-color-", "")] = values[MODE_INDEX[mode]];
    }
  }
  return tokens;
}

/** Grounds that text sits on (DESIGN.md: canvas, the rail, Surface 1 and 2). */
const TEXT_GROUNDS = ["canvas", "bg", "surface-1", "surface-2"] as const;
const TEXT_TOKENS = ["fg", "fg-label", "fg-muted", "fg-subtle"] as const;

/* Palettes ------------------------------------------------------------------- */

type PaletteSpec =
  | { kind: "stock" }
  | { kind: "tint"; hue: number; chroma: Record<ThemeMode, number> }
  | { kind: "explicit"; tokens: Record<ThemeMode, Tokens> };

export const APPEARANCE_PALETTE_SPECS: Record<AppearancePalette, PaletteSpec> = {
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

function paletteTokens(palette: AppearancePalette, mode: ThemeMode): Tokens {
  const tokens = stockTokens(mode);
  const spec = APPEARANCE_PALETTE_SPECS[palette];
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

/** Keeps every text token AA-readable on every ground it sits on. */
function enforceTextContrast(tokens: Tokens, mode: ThemeMode): void {
  const away = mode === "dark" ? "lighter" : "darker";
  for (const name of TEXT_TOKENS) {
    const grounds = TEXT_GROUNDS.map((ground) => tokens[ground]!);
    // The selected row carries titles, labels and descriptions too.
    if (name !== "fg-subtle") grounds.push(tokens.selection!);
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
  // Find highlights fill with accent-deep under accent-fg ink.
  const accentFg =
    contrastRatio(WHITE, tokens["accent-strong"]) >= contrastRatio(INK, tokens["accent-strong"])
      ? WHITE
      : INK;
  tokens["accent-fg"] = accentFg;
  tokens["accent-deep"] = ensureContrast(
    tokens["accent-strong"],
    [accentFg],
    4.5,
    accentFg === WHITE ? "darker" : "lighter",
  );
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

const STOCK_SANS_TAIL = `"Noto Sans JP Variable", "Noto Sans Arabic Variable", ui-sans-serif, system-ui, sans-serif`;
const STOCK_MONO_TAIL = `ui-monospace, SFMono-Regular, "Noto Sans JP Variable", "Noto Sans Arabic Variable", Menlo, monospace`;

export const APPEARANCE_UI_FONT_FAMILIES: Record<Exclude<AppearanceUiFont, "default">, string> = {
  geist: `"Geist Variable", ${STOCK_SANS_TAIL}`,
  atkinson: `"Atkinson Hyperlegible Next Variable", ${STOCK_SANS_TAIL}`,
  system: `system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans JP Variable", "Noto Sans Arabic Variable", sans-serif`,
};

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

/**
 * The colour tokens this person's settings change in one theme, as
 * `--og-color-*` declarations. Empty for the default palette and accent.
 */
export function appearanceColorTokens(settings: AppearanceSettings, mode: ThemeMode): Tokens {
  if (settings.palette === "default" && settings.accent === "default") return {};
  const stock = stockTokens(mode);
  const tokens = paletteTokens(settings.palette, mode);
  enforceTextContrast(tokens, mode);
  if (settings.accent !== "default") applyAccent(tokens, settings.accent, mode);
  const changed: Tokens = {};
  for (const [name, value] of Object.entries(tokens)) {
    if (stock[name] !== value) changed[`--og-color-${name}`] = value;
  }
  return changed;
}

/** Font and size declarations for the document root. Empty for the defaults. */
export function appearanceTypeTokens(settings: AppearanceSettings): Tokens {
  const tokens: Tokens = {};
  if (settings.uiFont !== "default") {
    const family = APPEARANCE_UI_FONT_FAMILIES[settings.uiFont];
    tokens["--og-font-sans"] = family;
    tokens["--font-sans"] = family;
    // Inter's alternate glyphs (cv11, ss01, ss03) mean other things elsewhere.
    tokens["--og-font-features"] = "normal";
  }
  if (settings.codeFont !== "default") {
    const family = APPEARANCE_CODE_FONT_FAMILIES[settings.codeFont];
    tokens["--og-font-mono"] = family;
    tokens["--font-mono"] = family;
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
  const dark = appearanceColorTokens(settings, "dark");
  const light = appearanceColorTokens(settings, "light");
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
  const type = appearanceTypeTokens(settings);
  if (Object.keys(type).length) rules.push(`html:root { ${declarations(type)} }`);
  if (settings.uiFont !== "default") {
    rules.push(`html:root, html:root body { font-feature-settings: normal; }`);
  }
  if (settings.textSize !== "default") {
    rules.push(`html:root { font-size: ${16 * TEXT_SCALE[settings.textSize]}px; }`);
  }
  return rules.join("\n");
}

/** Whether these settings differ from the default look (Reset is offered). */
export function isDefaultAppearance(settings: AppearanceSettings): boolean {
  return (Object.keys(DEFAULT_APPEARANCE_SETTINGS) as (keyof AppearanceSettings)[]).every(
    (key) => settings[key] === DEFAULT_APPEARANCE_SETTINGS[key],
  );
}

/** The colour a palette swatch shows: its canvas and rail in one theme. */
export function paletteSwatch(palette: AppearancePalette, mode: ThemeMode) {
  const tokens = paletteTokens(palette, mode);
  return { canvas: tokens.canvas!, bg: tokens.bg!, fg: tokens.fg!, border: tokens.border! };
}

/** The accent as shown in a theme, after readability adjustment. */
export function resolvedAccent(settings: AppearanceSettings, mode: ThemeMode): string {
  const tokens = paletteTokens(settings.palette, mode);
  enforceTextContrast(tokens, mode);
  if (settings.accent !== "default") applyAccent(tokens, settings.accent, mode);
  return tokens.accent!;
}
