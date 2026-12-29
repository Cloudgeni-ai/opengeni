import type { DocumentParagraphEdit, DocumentTextStyle } from "./contract";
import { MAX_TEXT_LENGTH } from "./internal";
import { DocumentTextRun } from "./text-run";
import { ensureCapacity, isUnicodeBoundary, sameTextStyle } from "./validation";

export function mergeAdjacentTextRuns(runs: readonly DocumentTextRun[]): DocumentTextRun[] {
  const result: DocumentTextRun[] = [];
  for (const run of runs) {
    const previous = result.at(-1);
    if (previous && sameTextStyle(previous.style, run.style)) {
      result[result.length - 1] = new DocumentTextRun(previous.text + run.text, previous.style);
    } else result.push(run);
  }
  return result;
}

export function minimalTextEdit(
  previous: string,
  next: string,
): { start: number; end: number; replacement: string } {
  let start = 0;
  const maximumPrefix = Math.min(previous.length, next.length);
  while (start < maximumPrefix && previous.charCodeAt(start) === next.charCodeAt(start)) start += 1;
  while (start > 0 && (!isUnicodeBoundary(previous, start) || !isUnicodeBoundary(next, start)))
    start -= 1;
  let previousEnd = previous.length;
  let nextEnd = next.length;
  while (
    previousEnd > start &&
    nextEnd > start &&
    previous.charCodeAt(previousEnd - 1) === next.charCodeAt(nextEnd - 1)
  ) {
    previousEnd -= 1;
    nextEnd -= 1;
  }
  while (
    previousEnd < previous.length &&
    (!isUnicodeBoundary(previous, previousEnd) || !isUnicodeBoundary(next, nextEnd))
  ) {
    previousEnd += 1;
    nextEnd += 1;
  }
  return { start, end: previousEnd, replacement: next.slice(start, nextEnd) };
}

export function collectReplacementEdits(
  value: string,
  search: string | RegExp,
  replacement: string,
): DocumentParagraphEdit[] {
  const edits: DocumentParagraphEdit[] = [];
  if (typeof search === "string") {
    const start = value.indexOf(search);
    if (start < 0) return edits;
    edits.push({
      start,
      end: start + search.length,
      text: expandReplacement(replacement, search, [], start, value),
    });
    return edits;
  }
  const expression = new RegExp(search.source, search.flags);
  let projectedLength = value.length;
  while (true) {
    const result = expression.exec(value);
    if (!result) break;
    const match = result[0];
    const offset = result.index;
    const captures = result
      .slice(1)
      .map((capture) => (capture === undefined ? undefined : String(capture)));
    const expanded = expandReplacement(replacement, match, captures, offset, value, result.groups);
    projectedLength += expanded.length - match.length;
    ensureCapacity(projectedLength, MAX_TEXT_LENGTH, "document replacement result");
    edits.push({
      start: offset,
      end: offset + match.length,
      text: expanded,
    });
    if (!expression.global) break;
    if (match.length === 0) {
      const unicodeSets = (expression as RegExp & { readonly unicodeSets?: boolean }).unicodeSets;
      expression.lastIndex = advanceStringIndex(
        value,
        expression.lastIndex,
        expression.unicode || unicodeSets === true,
      );
    }
  }
  return edits;
}

function advanceStringIndex(value: string, index: number, unicode: boolean): number {
  if (!unicode || index >= value.length) return index + 1;
  const first = value.charCodeAt(index);
  if (first < 0xd800 || first > 0xdbff || index + 1 >= value.length) return index + 1;
  const second = value.charCodeAt(index + 1);
  return second >= 0xdc00 && second <= 0xdfff ? index + 2 : index + 1;
}

function expandReplacement(
  replacement: string,
  match: string,
  captures: readonly (string | undefined)[],
  offset: number,
  source: string,
  groups?: Readonly<Record<string, string | undefined>>,
): string {
  let result = "";
  for (let index = 0; index < replacement.length; index += 1) {
    const character = replacement[index]!;
    if (character !== "$" || index + 1 >= replacement.length) {
      result += character;
      continue;
    }
    const next = replacement[index + 1]!;
    if (next === "$") {
      result += "$";
      index += 1;
    } else if (next === "&") {
      result += match;
      index += 1;
    } else if (next === "`") {
      result += source.slice(0, offset);
      index += 1;
    } else if (next === "'") {
      result += source.slice(offset + match.length);
      index += 1;
    } else if (next === "<" && groups) {
      const close = replacement.indexOf(">", index + 2);
      if (close < 0) {
        result += "$";
      } else {
        result += groups[replacement.slice(index + 2, close)] ?? "";
        index = close;
      }
    } else if (next >= "1" && next <= "9") {
      const first = Number(next);
      const secondCharacter = replacement[index + 2];
      const twoDigit =
        secondCharacter !== undefined && secondCharacter >= "0" && secondCharacter <= "9"
          ? first * 10 + Number(secondCharacter)
          : 0;
      const captureNumber =
        twoDigit > 0 && twoDigit <= captures.length
          ? twoDigit
          : first <= captures.length
            ? first
            : 0;
      if (captureNumber === 0) {
        result += "$";
      } else {
        result += captures[captureNumber - 1] ?? "";
        index += captureNumber === twoDigit ? 2 : 1;
      }
    } else {
      result += "$";
    }
  }
  return result;
}

export function sliceTextRuns(
  runs: readonly DocumentTextRun[],
  start: number,
  end: number,
): DocumentTextRun[] {
  const result: DocumentTextRun[] = [];
  let offset = 0;
  for (const run of runs) {
    const runStart = offset;
    const runEnd = offset + run.text.length;
    offset = runEnd;
    const sliceStart = Math.max(start, runStart);
    const sliceEnd = Math.min(end, runEnd);
    if (sliceEnd <= sliceStart) continue;
    result.push(
      new DocumentTextRun(run.text.slice(sliceStart - runStart, sliceEnd - runStart), {
        ...run.style,
      }),
    );
  }
  return result;
}

export function buildReplacementRuns(
  runs: readonly DocumentTextRun[],
  textLength: number,
  edits: readonly DocumentParagraphEdit[],
): DocumentTextRun[] {
  const result: DocumentTextRun[] = [];
  let runIndex = 0;
  let runStart = 0;
  let sourceOffset = 0;
  let lastStyle: DocumentTextStyle | undefined;
  const append = (text: string, style: DocumentTextStyle): void => {
    if (text.length === 0) return;
    const previous = result.at(-1);
    if (previous && sameTextStyle(previous.style, style)) {
      result[result.length - 1] = new DocumentTextRun(previous.text + text, previous.style);
    } else result.push(new DocumentTextRun(text, { ...style }));
  };
  const consumeUntil = (target: number, emit: boolean): void => {
    while (sourceOffset < target) {
      const run = runs[runIndex];
      if (!run) throw new Error("Paragraph replacement encountered a discontinuous run map");
      const runEnd = runStart + run.text.length;
      if (runEnd <= sourceOffset) {
        runStart = runEnd;
        runIndex += 1;
        continue;
      }
      const end = Math.min(target, runEnd);
      if (emit) append(run.text.slice(sourceOffset - runStart, end - runStart), run.style);
      if (end > sourceOffset) lastStyle = run.style;
      sourceOffset = end;
      if (sourceOffset === runEnd) {
        runStart = runEnd;
        runIndex += 1;
      }
    }
  };
  for (const edit of edits) {
    consumeUntil(edit.start, true);
    const insertionStyle = lastStyle ?? runs[runIndex]?.style ?? runs.at(-1)?.style ?? {};
    consumeUntil(edit.end, false);
    append(edit.text, insertionStyle);
  }
  consumeUntil(textLength, true);
  if (result.length === 0) result.push(new DocumentTextRun(""));
  return result;
}

export function textStyleAt(
  runs: readonly DocumentTextRun[],
  offset: number,
  textLength: number,
): DocumentTextStyle {
  let cursor = 0;
  for (const run of runs) {
    const end = cursor + run.text.length;
    if (offset < end || (offset === end && offset < textLength)) return { ...run.style };
    cursor = end;
  }
  return { ...(runs.at(-1)?.style ?? {}) };
}
