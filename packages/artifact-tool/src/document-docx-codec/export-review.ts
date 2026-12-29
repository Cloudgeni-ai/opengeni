import type {
  DocumentCommentThread,
  DocumentParagraph,
  DocumentTextRun,
  DocumentTextStyle,
  TrackedChange,
} from "../document";
import { UnsupportedArtifactFeatureError } from "../errors";

export function validateNonOverlappingChanges(changes: readonly TrackedChange[]): void {
  const sorted = [...changes].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let index = 1; index < sorted.length; index++) {
    if (sorted[index]!.start < sorted[index - 1]!.end) {
      throw new UnsupportedArtifactFeatureError(
        "document",
        "overlapping tracked changes",
        "DOCX export",
      );
    }
  }
}

export function validateNonCrossingComments(comments: readonly DocumentCommentThread[]): void {
  const sorted = [...comments].sort(
    (left, right) => left.start - right.start || right.end - left.end,
  );
  const activeEnds: number[] = [];
  for (const comment of sorted) {
    while (activeEnds.length > 0 && comment.start >= activeEnds[activeEnds.length - 1]!) {
      activeEnds.pop();
    }
    const enclosingEnd = activeEnds[activeEnds.length - 1];
    if (enclosingEnd !== undefined && comment.end > enclosingEnd) {
      throw new UnsupportedArtifactFeatureError(
        "document",
        "crossing comment ranges",
        "DOCX export",
      );
    }
    if (comment.end > comment.start) activeEnds.push(comment.end);
  }
}

export function validateReviewMarkupForDocx(
  paragraph: DocumentParagraph,
  comments: readonly DocumentCommentThread[],
  changes: readonly TrackedChange[],
): void {
  const runSlices = paragraphRunSlices(paragraph);
  const sortedChanges = [...changes].sort(
    (left, right) => left.start - right.start || left.end - right.end,
  );
  let runIndex = 0;
  for (const change of sortedChanges) {
    while (runSlices[runIndex] && runSlices[runIndex]!.end <= change.start) runIndex += 1;
    let scanIndex = runIndex;
    let firstStyle: DocumentTextStyle | undefined;
    while (runSlices[scanIndex] && runSlices[scanIndex]!.start < change.end) {
      const style = runSlices[scanIndex]!.run.style;
      firstStyle ??= style;
      if (!sameTextStyle(style, firstStyle)) {
        throw new UnsupportedArtifactFeatureError(
          "document",
          "one tracked change spanning multiple text styles",
          "DOCX export",
        );
      }
      scanIndex += 1;
    }
  }
  const sortedComments = [...comments].sort(
    (left, right) => left.start - right.start || left.end - right.end,
  );
  let changeIndex = 0;
  for (const comment of sortedComments) {
    while (sortedChanges[changeIndex] && sortedChanges[changeIndex]!.end <= comment.start) {
      changeIndex += 1;
    }
    const change = sortedChanges[changeIndex];
    if (!change) continue;
    const pointInside =
      comment.start === comment.end && comment.start > change.start && comment.start < change.end;
    const rangesOverlap = comment.start < change.end && comment.end > change.start;
    const aligned = comment.start === change.start && comment.end === change.end;
    if (pointInside || (rangesOverlap && !aligned)) {
      throw new UnsupportedArtifactFeatureError(
        "document",
        "interleaved comments and tracked changes",
        "DOCX export",
      );
    }
  }
}

function paragraphRunSlices(
  paragraph: DocumentParagraph,
): Array<{ start: number; end: number; run: DocumentTextRun }> {
  const result: Array<{ start: number; end: number; run: DocumentTextRun }> = [];
  let offset = 0;
  for (const run of paragraph.runs) {
    const start = offset;
    offset += run.text.length;
    result.push({ start, end: offset, run });
  }
  return result;
}

function sameTextStyle(left: DocumentTextStyle, right: DocumentTextStyle): boolean {
  return (
    left.fontFamily === right.fontFamily &&
    left.fontSizePt === right.fontSizePt &&
    left.color === right.color &&
    left.bold === right.bold &&
    left.italic === right.italic &&
    left.underline === right.underline &&
    left.strike === right.strike
  );
}
