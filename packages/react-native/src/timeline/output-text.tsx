import { createContext, useContext, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View, type StyleProp, type TextStyle } from "react-native";
import { useOpenGeniText } from "@opengeni/react/messages";
import { fontStyle, useNativeTimelineTheme } from "./theme";
import { TEXT_CONTROL_SLOP } from "./touch-target";

/** Up to this size a text stays one, also at the largest text size. */
const WHOLE_LINES = 500;
const WHOLE_CHARS = 10_000;
const PIECE_LINES = 100;
const PIECE_CHARS = 4_000;

/**
 * Cuts a text above {@link WHOLE_LINES} lines or {@link WHOLE_CHARS} characters
 * into pieces of at most {@link PIECE_LINES} lines and {@link PIECE_CHARS}
 * characters. Joined with line breaks they read as the text; only a line longer
 * than a piece is itself cut, never inside a character such as an emoji.
 */
export function outputPieces(text: string): string[] {
  const all = text.split("\n");
  if (all.length <= WHOLE_LINES && text.length <= WHOLE_CHARS) return [text];
  const pieces: string[] = [];
  let lines: string[] = [];
  let chars = 0;
  const close = () => {
    if (lines.length > 0) pieces.push(lines.join("\n"));
    lines = [];
    chars = 0;
  };
  for (const line of all) {
    let at = 0;
    do {
      let end = at + PIECE_CHARS;
      if (end < line.length && (line.codePointAt(end - 1) ?? 0) > 0xffff) end -= 1;
      const part = line.slice(at, end);
      if (lines.length === PIECE_LINES || chars + part.length > PIECE_CHARS) close();
      lines.push(part);
      chars += part.length + 1;
      at = end;
    } while (at < line.length);
  }
  close();
  return pieces;
}

/** How the host copies text; without it an output offers no Copy. */
const OutputCopyContext = createContext<((text: string) => void) | undefined>(undefined);
export const OutputCopyProvider = OutputCopyContext.Provider;

/** Copies the whole output, since a long press reaches only one of its pieces. */
function CopyOutput({ text, onCopy }: { text: string; onCopy: (text: string) => void }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const [copied, setCopied] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      hitSlop={TEXT_CONTROL_SLOP}
      onPress={() => {
        onCopy(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      }}
      style={{ alignSelf: "flex-start" }}
    >
      <Text
        style={{
          ...fontStyle(theme),
          marginTop: 4,
          fontSize: theme.size.xs,
          color: theme.colors["fg-subtle"],
        }}
      >
        {t(copied ? "copyButton.copied" : "copyButton.copy")}
      </Text>
    </Pressable>
  );
}

/**
 * Output in a box that scrolls. iOS paints a text into one bitmap as large as
 * the whole text, and paints nothing when that would take more than 1 GiB:
 * about 98,700 points at 302 points wide and three pixels per point. So a long
 * output is drawn in pieces, and pieces out of view give their memory back.
 * iOS copies one whole text at a time, so an output in pieces has its own Copy.
 */
export function OutputText({
  text,
  style,
  maxHeight,
}: {
  text: string;
  style: StyleProp<TextStyle>;
  maxHeight: number;
}) {
  const pieces = useMemo(() => outputPieces(text), [text]);
  const onCopy = useContext(OutputCopyContext);
  const cut = pieces.length > 1;
  return (
    <View>
      <ScrollView style={{ maxHeight }} nestedScrollEnabled removeClippedSubviews={cut}>
        {pieces.map((piece, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- the pieces of one text keep their order
          <Text key={index} selectable style={style}>
            {piece}
          </Text>
        ))}
      </ScrollView>
      {cut && onCopy ? <CopyOutput text={text} onCopy={onCopy} /> : null}
    </View>
  );
}
