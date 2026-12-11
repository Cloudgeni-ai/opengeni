import type { TextProps } from "react-native";

/**
 * How reply prose breaks into lines, set explicitly on both platforms: between
 * words, never by hyphenating a word that would fit on the next line. A word
 * is split only when on its own it is wider than the line (a long compound at
 * the largest text sizes), which neither platform can avoid.
 */
export const PROSE_LINE_BREAK = {
  lineBreakStrategyIOS: "standard",
  textBreakStrategy: "highQuality",
  android_hyphenationFrequency: "none",
} as const satisfies Pick<
  TextProps,
  "lineBreakStrategyIOS" | "textBreakStrategy" | "android_hyphenationFrequency"
>;
