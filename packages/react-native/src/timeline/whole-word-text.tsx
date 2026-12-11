import { useState } from "react";
import { Text, useWindowDimensions, type TextLayoutEvent, type TextProps } from "react-native";
import { textScale } from "../text-scale";

/** How much each step takes off the text size while a word is still split. */
const STEP = 0.85;

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/**
 * Whether the text was broken inside a word: a line that ends in a letter or
 * digit followed by a line that starts with one. A break at a space keeps the
 * space on the line it ends, and a break after a hyphen or slash is a word's
 * own break, so neither counts.
 */
export function lineBreaksInsideWord(lines: readonly string[]): boolean {
  for (let index = 0; index < lines.length - 1; index += 1) {
    const end = lines[index]!.slice(-1);
    const start = lines[index + 1]!.slice(0, 1);
    if (WORD_CHARACTER.test(end) && WORD_CHARACTER.test(start)) return true;
  }
  return false;
}

/**
 * A heading or name that wraps between words at every text size. At large
 * text sizes one long word (a compound such as "Byggemøte" in a 24 pt title)
 * can be wider than the whole line on its own, and both platforms then split
 * it. When that happens this text grows a little less with the system text
 * size, step by step, until every word fits on a line; it never goes below
 * its ordinary size, so the default text size is unchanged.
 */
export function WholeWordText({ onTextLayout, maxFontSizeMultiplier, ...props }: TextProps) {
  const { fontScale, width } = useWindowDimensions();
  const scale = textScale(fontScale, maxFontSizeMultiplier ?? undefined);
  const content = typeof props.children === "string" ? props.children : "";
  // The cap belongs to one text at one size and width; anything else starts over.
  const identity = `${content}|${scale}|${width}`;
  const [fit, setFit] = useState<{ identity: string; cap: number } | null>(null);
  const cap = fit?.identity === identity ? fit.cap : undefined;
  const handleLayout = (event: TextLayoutEvent) => {
    onTextLayout?.(event);
    const current = cap ?? scale;
    if (current <= 1) return;
    if (!lineBreaksInsideWord(event.nativeEvent.lines.map((line) => line.text))) return;
    setFit({ identity, cap: Math.max(1, current * STEP) });
  };
  return (
    <Text
      {...props}
      maxFontSizeMultiplier={cap ?? maxFontSizeMultiplier}
      onTextLayout={handleLayout}
    />
  );
}
