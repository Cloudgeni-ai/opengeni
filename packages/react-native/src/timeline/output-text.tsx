import { useMemo } from "react";
import { ScrollView, Text, type StyleProp, type TextStyle } from "react-native";

const PIECE_LINES = 100;
const PIECE_CHARS = 4000;

/**
 * Cuts a text into pieces of at most {@link PIECE_LINES} lines and
 * {@link PIECE_CHARS} characters. Joined with line breaks they read as the
 * text; only a line longer than a piece is itself cut.
 */
export function outputPieces(text: string): string[] {
  const pieces: string[] = [];
  let lines: string[] = [];
  let chars = 0;
  const close = () => {
    if (lines.length > 0) pieces.push(lines.join("\n"));
    lines = [];
    chars = 0;
  };
  for (const line of text.split("\n")) {
    for (let at = 0; at === 0 || at < line.length; at += PIECE_CHARS) {
      const part = line.slice(at, at + PIECE_CHARS);
      if (lines.length === PIECE_LINES || chars + part.length > PIECE_CHARS) close();
      lines.push(part);
      chars += part.length + 1;
    }
  }
  close();
  return pieces;
}

/**
 * Output in a box that scrolls. iOS paints a text into one bitmap as large as
 * the whole text, and paints nothing when that would take more than 1 GiB:
 * about 98,700 points at 302 points wide and three pixels per point. So a long
 * output is drawn in pieces, and pieces out of view give their memory back.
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
  return (
    <ScrollView style={{ maxHeight }} nestedScrollEnabled removeClippedSubviews={pieces.length > 1}>
      {pieces.map((piece, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- the pieces of one text keep their order
        <Text key={index} selectable style={style}>
          {piece}
        </Text>
      ))}
    </ScrollView>
  );
}
