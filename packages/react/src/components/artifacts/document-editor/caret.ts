import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type { DocumentProjectionTextStyle } from "./types";
import type { DocumentViewParagraph } from "./view-model";

export const MAX_PLAIN_TEXT_TRANSFER = 1_000_000;

export function selectionOffsets(
  root: HTMLElement | undefined,
): { start: number; end: number } | null {
  if (!root) return null;
  const selection = globalThis.getSelection?.();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const beforeStart = range.cloneRange();
  beforeStart.selectNodeContents(root);
  beforeStart.setEnd(range.startContainer, range.startOffset);
  const beforeEnd = range.cloneRange();
  beforeEnd.selectNodeContents(root);
  beforeEnd.setEnd(range.endContainer, range.endOffset);
  return {
    start: beforeStart.toString().length,
    end: beforeEnd.toString().length,
  };
}

const TRAILING_BREAK_ATTR = "data-og-trailing-break";

export function isDocumentImeComposing(
  event: ReactKeyboardEvent<HTMLElement>,
  composing: boolean,
): boolean {
  const native = event.nativeEvent;
  return composing || native.isComposing === true || native.keyCode === 229;
}

export function syncTrailingBreak(root: HTMLElement): void {
  const existing = root.querySelector(`br[${TRAILING_BREAK_ATTR}]`);
  const needsBreak = (root.textContent ?? "").endsWith("\n");
  if (needsBreak && !existing) {
    const br = globalThis.document.createElement("br");
    br.setAttribute(TRAILING_BREAK_ATTR, "");
    br.setAttribute("aria-hidden", "true");
    root.appendChild(br);
  } else if (!needsBreak && existing) {
    existing.remove();
  }
}

export function stabilizeCaretAfterTrailingNewline(root: HTMLElement): void {
  const text = root.textContent ?? "";
  if (!text.endsWith("\n")) return;
  const selection = globalThis.getSelection?.();
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return;
  const offsets = selectionOffsets(root);
  if (!offsets || offsets.start !== text.length) return;
  const br = root.querySelector(`br[${TRAILING_BREAK_ATTR}]`);
  if (!br) return;
  const range = globalThis.document.createRange();
  range.setStartBefore(br);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

export function insertPlainText(root: HTMLElement, text: string): void {
  const selection = globalThis.getSelection?.();
  if (!selection || selection.rangeCount === 0) return;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return;
  range.deleteContents();
  const node = globalThis.document.createTextNode(text);
  range.insertNode(node);
  syncTrailingBreak(root);
  range.setStartAfter(node);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  stabilizeCaretAfterTrailingNewline(root);
}

export function restoreSelection(
  root: HTMLElement | undefined,
  requestedStart: number,
  requestedEnd: number,
): void {
  if (!root || !globalThis.getSelection) return;
  const textLength = root.textContent?.length ?? 0;
  const start = Math.max(0, Math.min(requestedStart, textLength));
  const end = Math.max(start, Math.min(requestedEnd, textLength));
  const startPoint = textPointAt(root, start);
  const endPoint = textPointAt(root, end);
  if (!startPoint || !endPoint) return;
  const range = document.createRange();
  range.setStart(startPoint.node, startPoint.offset);
  range.setEnd(endPoint.node, endPoint.offset);
  const domSelection = globalThis.getSelection();
  domSelection?.removeAllRanges();
  domSelection?.addRange(range);
}

function textPointAt(root: HTMLElement, target: number): { node: Node; offset: number } | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let remaining = target;
  let node = walker.nextNode();
  while (node) {
    const length = node.textContent?.length ?? 0;
    if (remaining <= length) return { node, offset: remaining };
    remaining -= length;
    node = walker.nextNode();
  }
  return { node: root, offset: root.childNodes.length };
}

export function toggledTextStyle(
  paragraph: DocumentViewParagraph,
  start: number,
  end: number,
  property: "bold" | "italic" | "underline",
): Partial<DocumentProjectionTextStyle> {
  let allEnabled = end > start;
  let offset = 0;
  for (const run of paragraph.runs) {
    const runEnd = offset + run.text.length;
    if (runEnd > start && offset < end && run.style[property] !== true) {
      allEnabled = false;
      break;
    }
    offset = runEnd;
  }
  return { [property]: !allEnabled };
}
