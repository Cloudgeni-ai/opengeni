import type { CSSProperties } from "react";
import { displayFontFamily } from "./display-style";
import type { DocumentProjectionTextStyle } from "./types";
import type { DocumentViewParagraph } from "./view-model";

export function toRunStyle(style: DocumentProjectionTextStyle): CSSProperties {
  return {
    fontFamily: displayFontFamily(style.fontFamily),
    fontSize: style.fontSizePt ? `${style.fontSizePt}pt` : undefined,
    color: style.color,
    fontWeight: style.bold ? 700 : undefined,
    fontStyle: style.italic ? "italic" : undefined,
    textDecoration:
      [style.underline ? "underline" : "", style.strike ? "line-through" : ""]
        .filter(Boolean)
        .join(" ") || undefined,
  };
}

export function annotateRuns(
  paragraph: DocumentViewParagraph,
  comments: ReadonlyArray<{ start: number; end: number }>,
  changes: ReadonlyArray<{
    start: number;
    end: number;
    kind: "insert" | "delete";
  }>,
) {
  const segments: Array<{
    text: string;
    start: number;
    style: CSSProperties;
    commented: boolean;
    changeKind?: "insert" | "delete" | undefined;
  }> = [];
  let runStart = 0;
  for (const run of paragraph.runs) {
    const runEnd = runStart + run.text.length;
    const boundaries = new Set([runStart, runEnd]);
    for (const annotation of [...comments, ...changes]) {
      if (annotation.start > runStart && annotation.start < runEnd)
        boundaries.add(annotation.start);
      if (annotation.end > runStart && annotation.end < runEnd) boundaries.add(annotation.end);
    }
    const ordered = [...boundaries].sort((left, right) => left - right);
    for (let index = 0; index < ordered.length - 1; index += 1) {
      const start = ordered[index]!;
      const end = ordered[index + 1]!;
      const commented = comments.some((comment) => comment.start < end && comment.end > start);
      const change = changes.find((item) => item.start < end && item.end > start);
      const baseStyle = toRunStyle(run.style);
      segments.push({
        text: run.text.slice(start - runStart, end - runStart),
        start,
        commented,
        changeKind: change?.kind,
        style: {
          ...baseStyle,
          backgroundColor: commented
            ? "color-mix(in oklch, var(--og-color-status-waiting) 18%, transparent)"
            : undefined,
          textDecoration:
            change?.kind === "delete"
              ? "line-through"
              : change?.kind === "insert"
                ? "underline"
                : baseStyle.textDecoration,
          textDecorationColor:
            change?.kind === "delete"
              ? "var(--og-color-status-failed)"
              : change?.kind === "insert"
                ? "var(--og-color-status-idle)"
                : undefined,
        },
      });
    }
    runStart = runEnd;
  }
  if (segments.length === 0) {
    segments.push({ text: "", start: 0, style: {}, commented: false });
  }
  return segments;
}
