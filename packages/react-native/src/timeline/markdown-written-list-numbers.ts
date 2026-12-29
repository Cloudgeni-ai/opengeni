/* markdown-it rule for the numbers written in a numbered list, the native
   counterpart of the web's remark-written-list-numbers. Each item of a real
   list carries its number in `meta`; a number that is really text goes back in
   front of its text. The rule itself is shared with the web. */
import type { MarkdownIt } from "react-native-markdown-display";
import {
  readWrittenListMarker,
  writtenListNumbers,
  type WrittenListMarker,
} from "@opengeni/react/written-list-numbers";

type Parser = ReturnType<typeof MarkdownIt>;
type Token = {
  type: string;
  tag: string;
  nesting: number;
  level: number;
  content: string;
  hidden: boolean;
  block: boolean;
  children: Token[] | null;
  map: [number, number] | null;
  meta: unknown;
};
type StateCore = {
  src: string;
  tokens: Token[];
  Token: new (type: string, tag: string, nesting: number) => Token;
};

/** The number a list item was written with, when the parser rule set one. */
export function writtenItemNumber(node: object): number | undefined {
  const meta = (node as { sourceMeta?: unknown }).sourceMeta;
  const number = (meta as { writtenNumber?: unknown } | null | undefined)?.writtenNumber;
  return typeof number === "number" ? number : undefined;
}

/** One list marker of any kind, with the indentation and quote marks before it. */
const ANY_MARKER = /^[\s>]*(?:[-*+]|\d{1,9}[.)])(?=\s|$)/;
const LINE_PREFIX = /^[\s>]*/;

type OrderedList = {
  open: number;
  close: number;
  afterMarker: boolean;
  items: { open: number; close: number; marker: WrittenListMarker | null }[];
};

export function markdownItWrittenListNumbers(md: Parser): void {
  md.core.ruler.after("block", "written_list_numbers", ((state: StateCore) => {
    const lists = orderedLists(state);
    if (lists.length === 0) return;
    const removed = new Set<number>();
    const inserted = new Map<number, Token[]>();
    // Inner lists first, so an item finds its text after a list inside it is gone.
    for (const list of [...lists].reverse()) {
      const markers = list.items.map((item) => item.marker);
      if (!markers.every((marker) => marker !== null)) continue;
      const numbers = writtenListNumbers(markers, { afterMarker: list.afterMarker });
      if (numbers) {
        list.items.forEach((item, index) => {
          const token = state.tokens[item.open]!;
          token.meta = { ...(token.meta as object | null), writtenNumber: numbers[index] };
        });
        continue;
      }
      removed.add(list.open).add(list.close);
      // The text a next line can go on from: items written on lines right after
      // each other are one paragraph with line breaks, as other lines of text are.
      let before: { inline: Token; endLine: number } | null = null;
      list.items.forEach((item, index) => {
        removed.add(item.open).add(item.close);
        const { marker } = markers[index]!;
        let first = item.open + 1;
        // Only inside this item: what follows an empty one is not its text.
        while (first < item.close && removed.has(first) && !inserted.has(first)) first += 1;
        // The number of a list inside this one, already put back on its own.
        const number = inserted.get(first)?.[1];
        const previous = before;
        before = null;
        if (number) {
          number.content = `${marker} ${number.content}`;
          return;
        }
        const inline = state.tokens[first + 1];
        if (state.tokens[first]?.type === "paragraph_open" && inline?.type === "inline") {
          inline.content = `${marker} ${inline.content}`;
          const lines = inline.map;
          if (!lines) return;
          // Nothing else in this item, so the next line can follow its text.
          const alone = first + 3 === item.close;
          if (previous && previous.endLine === lines[0]) {
            previous.inline.content += `\n${inline.content}`;
            removed
              .add(first)
              .add(first + 1)
              .add(first + 2);
            if (alone) before = { inline: previous.inline, endLine: lines[1] };
          } else if (alone) {
            before = { inline, endLine: lines[1] };
          }
          return;
        }
        inserted.set(item.open, markerParagraph(state, state.tokens[item.open]!, marker));
      });
    }
    if (removed.size === 0) return;
    state.tokens = state.tokens.flatMap((token, index) => [
      ...(inserted.get(index) ?? []),
      ...(removed.has(index) ? [] : [token]),
    ]);
  }) as never);
}

function markerParagraph(state: StateCore, item: Token, marker: string): Token[] {
  const open = new state.Token("paragraph_open", "p", 1);
  const inline = new state.Token("inline", "", 0);
  const close = new state.Token("paragraph_close", "p", -1);
  inline.content = marker;
  inline.children = [];
  for (const token of [open, inline, close]) {
    token.block = true;
    token.map = item.map;
    token.level = item.level + (token === inline ? 1 : 0);
  }
  open.hidden = true;
  close.hidden = true;
  return [open, inline, close];
}

/** Every ordered list, with the marker each item has in the source. */
function orderedLists(state: StateCore): OrderedList[] {
  const { tokens } = state;
  if (!tokens.some((token) => token.type === "ordered_list_open")) return [];
  const lines = state.src.split("\n");
  // How far into each line its list markers have been read: `- 3. x` holds two.
  const read = new Map<number, number>();
  const found: OrderedList[] = [];
  const open: { list: OrderedList | null; items: OrderedList["items"] }[] = [];
  tokens.forEach((token, index) => {
    if (token.type === "ordered_list_open" || token.type === "bullet_list_open") {
      const holder = tokens[index - 1];
      const list: OrderedList | null =
        token.type === "ordered_list_open"
          ? {
              open: index,
              close: index,
              afterMarker: holder?.type === "list_item_open" && holder.map?.[0] === token.map?.[0],
              items: [],
            }
          : null;
      if (list) found.push(list);
      open.push({ list, items: list?.items ?? [] });
    } else if (token.type === "ordered_list_close" || token.type === "bullet_list_close") {
      const { list } = open.pop()!;
      if (list) list.close = index;
    } else if (token.type === "list_item_open") {
      const line = token.map?.[0] ?? -1;
      const from = read.get(line) ?? 0;
      const rest = lines[line]?.slice(from) ?? "";
      read.set(line, from + (ANY_MARKER.exec(rest)?.[0].length ?? 0));
      open.at(-1)?.items.push({
        open: index,
        close: index,
        marker: readWrittenListMarker(rest.replace(LINE_PREFIX, "")),
      });
    } else if (token.type === "list_item_close") {
      const item = open.at(-1)?.items.at(-1);
      if (item) item.close = index;
    }
  });
  return found;
}
