import type { TextProps } from "react-native";
import { WholeWordText } from "./whole-word-text";
import { useLabelLines, useTextLayoutKey } from "./theme";

/**
 * Text for a meaningful label (a title, a name, a model, a button): cut off
 * after `lines` at ordinary text sizes, and wrapped whole at accessibility
 * sizes instead of being cut mid-word; a word too wide for a line on its own
 * makes the label grow less with the text size rather than split
 * ({@link WholeWordText}). Use plain `Text` with `numberOfLines`
 * for an excerpt (a message preview, a command, a path).
 * Crossing into or out of accessibility sizes remounts it (`useTextLayoutKey`).
 */
export function LabelText({
  lines = 1,
  ...props
}: Omit<TextProps, "numberOfLines"> & { lines?: number }) {
  const numberOfLines = useLabelLines(lines);
  return <WholeWordText key={useTextLayoutKey()} {...props} numberOfLines={numberOfLines} />;
}
