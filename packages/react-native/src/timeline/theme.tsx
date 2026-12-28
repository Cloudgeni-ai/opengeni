import { createContext, useContext, useMemo, type ReactNode } from "react";
import { Platform, useWindowDimensions, type TextStyle } from "react-native";
import { webColorsDark, webColorsLight, webLengths } from "../ui/web-tokens.gen";
import { textFieldSelectionColors } from "./composer-state";

/* ----------------------------------------------------------------------------
   Native timeline theme

   The web design tokens (generated from the web stylesheet) drive every color,
   size and radius, so the native timeline matches the web app at phone width.
   Hosts override tokens (brand colors, fonts) without forking components.
   -------------------------------------------------------------------------- */

export type WebColorToken = keyof typeof webColorsLight;
export type NativeTimelineColors = Record<WebColorToken, string>;

export interface NativeTimelineFonts {
  /** Font family per weight for the sans face; undefined → platform system font. */
  sans?: Partial<Record<"400" | "500" | "600" | "700", string>> | undefined;
  /** Font family per weight for the mono face; undefined → platform monospace. */
  mono?: Partial<Record<"400" | "500", string>> | undefined;
  /** Regular-weight italic family (custom fonts cannot be synthesized italic on iOS). */
  sansItalic?: string | undefined;
  /** Extra sans letter spacing (pt) to match the web face's metrics. */
  sansTracking?: number | undefined;
}

export interface NativeTimelineTheme {
  scheme: "light" | "dark";
  colors: NativeTimelineColors;
  size: {
    xs: number;
    sm: number;
    base: number;
    md: number;
    composer: number;
  };
  radius: { xs: number; sm: number; md: number; lg: number; xl: number; full: number };
  fonts: NativeTimelineFonts;
}

export interface NativeTimelineThemeOverrides {
  light?: Partial<NativeTimelineColors> | undefined;
  dark?: Partial<NativeTimelineColors> | undefined;
  fonts?: NativeTimelineFonts | undefined;
}

export function createNativeTimelineTheme(
  scheme: "light" | "dark",
  overrides: NativeTimelineThemeOverrides = {},
): NativeTimelineTheme {
  const base = scheme === "dark" ? webColorsDark : webColorsLight;
  return {
    scheme,
    colors: { ...base, ...(scheme === "dark" ? overrides.dark : overrides.light) },
    size: {
      xs: webLengths["font-size-xs"],
      sm: webLengths["font-size-sm"],
      base: webLengths["font-size-base"],
      md: webLengths["font-size-md"],
      composer: webLengths["font-size-composer"],
    },
    radius: {
      xs: webLengths["radius-xs"],
      sm: webLengths["radius-sm"],
      md: webLengths["radius-md"],
      lg: webLengths["radius-lg"],
      xl: webLengths["radius-xl"],
      full: webLengths["radius-full"],
    },
    fonts: overrides.fonts ?? {},
  };
}

/**
 * Fill for an inset block on the page (code blocks). Web uses `surface-1`, which reads
 * as a block on the component `bg`; when the host page itself is `surface-1` (the
 * white or near-black app canvas), the block falls back to the web component `bg` so
 * it never disappears into the page.
 */
export function insetSurface(theme: NativeTimelineTheme): string {
  const { colors } = theme;
  if (colors["surface-1"] !== colors.bg) return colors["surface-1"];
  return (theme.scheme === "dark" ? webColorsDark : webColorsLight).bg;
}

const ThemeContext = createContext<NativeTimelineTheme>(createNativeTimelineTheme("light"));

export function NativeTimelineThemeProvider({
  scheme,
  overrides,
  children,
}: {
  scheme: "light" | "dark";
  overrides?: NativeTimelineThemeOverrides | undefined;
  children: ReactNode;
}) {
  const theme = useMemo(() => createNativeTimelineTheme(scheme, overrides), [scheme, overrides]);
  return <ThemeContext.Provider value={theme}>{children}</ThemeContext.Provider>;
}

/** Other text sizes and corners for what is inside; the colors and fonts stay. */
export function NativeTimelineSizes(props: {
  size: Partial<NativeTimelineTheme["size"]>;
  radius: Partial<NativeTimelineTheme["radius"]>;
  children: ReactNode;
}) {
  const { children, radius, size } = props;
  const around = useContext(ThemeContext);
  const theme = useMemo(
    () => ({
      ...around,
      size: { ...around.size, ...size },
      radius: { ...around.radius, ...radius },
    }),
    [around, radius, size],
  );
  return <ThemeContext.Provider value={theme}>{children}</ThemeContext.Provider>;
}

export function useNativeTimelineTheme(): NativeTimelineTheme {
  return useContext(ThemeContext);
}

/**
 * The caret and selection colors every text field spreads in, so a field's
 * caret, handles and highlight follow the theme on each platform.
 */
export function useTextFieldSelectionColors(): ReturnType<typeof textFieldSelectionColors> {
  const { colors } = useNativeTimelineTheme();
  return useMemo(() => textFieldSelectionColors(colors, Platform.OS), [colors]);
}

/**
 * The largest text-size multiplier for text in fixed-height bars (navigation
 * titles, badges). A bar cannot grow, so iOS keeps bar titles near their
 * default size at accessibility sizes instead of letting them spill over the
 * buttons and the page below.
 */
export const BAR_MAX_FONT_SCALE = 1.2;

/**
 * The largest text-size multiplier for display headings. iOS grows its title
 * styles about twice at the largest accessibility size (body text about three
 * times), so a heading never pushes the content under it off the screen.
 */
export const HEADING_MAX_FONT_SCALE = 2;

/**
 * The largest text-size multiplier for a decision card's own buttons and chips.
 * They always show, so past this they would take the room of what is asked.
 */
export const CARD_CONTROL_MAX_FONT_SCALE = 1.5;

/**
 * The text-size multiplier where accessibility sizes begin: iOS's largest
 * ordinary size is about 1.35 and its first accessibility size about 1.8;
 * Android's largest is 2.
 */
export const ACCESSIBILITY_FONT_SCALE = 1.5;

/**
 * The line limit for a meaningful one-line label (a title, a name, a model,
 * a chip): `lines` at ordinary text sizes, and none at accessibility sizes,
 * where the label wraps instead of being cut off mid-word. Excerpts (a
 * message preview, a command, a path) keep their limit.
 */
export function useLabelLines(lines = 1): number | undefined {
  const { fontScale } = useWindowDimensions();
  return fontScale >= ACCESSIBILITY_FONT_SCALE ? undefined : lines;
}

/** Which layout the text size calls for: ordinary, or accessibility (wrapping labels). */
export type TextLayoutMode = "regular" | "accessibility";

export function textLayoutMode(fontScale: number): TextLayoutMode {
  return fontScale >= ACCESSIBILITY_FONT_SCALE ? "accessibility" : "regular";
}

/**
 * A React key for a subtree whose layout changes shape at accessibility text
 * sizes (a label that starts wrapping, a row that wraps, a control that moves
 * to its own line). It stays the same while the text size moves within one
 * mode and changes when it crosses into the other, so a live text-size change
 * remounts that subtree with fresh native views instead of re-laying out the
 * old ones in place, which can keep their previous size until a reload.
 */
export function useTextLayoutKey(): TextLayoutMode {
  const { fontScale } = useWindowDimensions();
  return textLayoutMode(fontScale);
}

/** Text style for a web weight, resolving host font families when supplied. */
export function fontStyle(
  theme: NativeTimelineTheme,
  weight: 400 | 500 | 600 | 700 = 400,
  face: "sans" | "mono" = "sans",
): TextStyle {
  if (face === "mono") {
    const family = theme.fonts.mono?.[weight >= 500 ? "500" : "400"] ?? theme.fonts.mono?.["400"];
    return family ? { fontFamily: family } : { fontFamily: MONO_FALLBACK, fontWeight: `${weight}` };
  }
  const key = `${weight}` as "400" | "500" | "600" | "700";
  const family = theme.fonts.sans?.[key];
  // Android measures single-line text without letter spacing, so tracked text loses
  // its last glyphs (a truncated "…" shows as ".."); the tweak only matters on iOS.
  const tracking =
    theme.fonts.sansTracking && Platform.OS !== "android"
      ? { letterSpacing: theme.fonts.sansTracking }
      : {};
  return family ? { fontFamily: family, ...tracking } : { fontWeight: key, ...tracking };
}

const MONO_FALLBACK = "Menlo";

export { MONO_FALLBACK };
