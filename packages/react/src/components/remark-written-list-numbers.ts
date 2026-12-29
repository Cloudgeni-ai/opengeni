/**
 * remark: show the number each list item was written with (see
 * `written-list-numbers.ts` for the rule). A real list stays an `<ol>` with a
 * `value` on every item, so screen readers and copied text get the number the
 * eye sees. A number that is really text is put back in front of its text.
 *
 * Structural local types keep the module dependency-free, like
 * `remark-soft-line-breaks.ts`; the renderer casts once at the plugin seam.
 */
import {
  readWrittenListMarker,
  writtenListNumbers,
  type WrittenListMarker,
} from "../written-list-numbers";

type MdPoint = { line: number; column: number; offset?: number | undefined };
type MdNode = {
  type: string;
  value?: string | undefined;
  ordered?: boolean | null | undefined;
  spread?: boolean | null | undefined;
  position?: { start: MdPoint; end: MdPoint } | undefined;
  data?: { hProperties?: Record<string, unknown> } | undefined;
  children?: MdNode[] | undefined;
};

export function remarkWrittenListNumbers() {
  return (tree: MdNode, file?: { value?: unknown } | undefined) => {
    if (typeof file?.value === "string") walk(tree, file.value);
  };
}

function walk(node: MdNode, source: string): void {
  if (!node.children) return;
  let textAgain = false;
  // Backwards: putting a list back as text changes how many children follow it.
  for (let index = node.children.length - 1; index >= 0; index -= 1) {
    const child = node.children[index]!;
    walk(child, source);
    if (child.type !== "list" || !child.ordered) continue;
    const items = child.children ?? [];
    const markers = items.map((item) => markerOf(item, source));
    if (!markers.every((marker) => marker !== null)) continue;
    const afterMarker =
      node.type === "listItem" &&
      index === 0 &&
      node.position?.start.line === child.position?.start.line;
    const numbers = writtenListNumbers(markers, { afterMarker });
    if (numbers === null) {
      textAgain = true;
      // A blank line in the list, between its items or their blocks, now lies
      // in the item that holds it; without it they would run together on one
      // line.
      if (child.spread || items.some((item) => item.spread)) node.spread = true;
      node.children.splice(
        index,
        1,
        ...joinLines(items.map((item, at) => asText(item, markers[at]!, source))),
      );
      continue;
    }
    items.forEach((item, at) => {
      item.data = {
        ...item.data,
        hProperties: { ...item.data?.hProperties, value: numbers[at] },
      };
    });
  }
  // A list item without blank lines draws its paragraphs without a break
  // between them, so the text of a list in it joins the line above.
  if (textAgain && node.type === "listItem") {
    node.children = joinLines(node.children.map((child) => [child]));
  }
}

/**
 * Blocks of text written on lines right after each other are one paragraph with
 * line breaks, as other lines of text are.
 */
function joinLines(groups: MdNode[][]): MdNode[] {
  const blocks: MdNode[] = [];
  for (const [first, ...rest] of groups) {
    const before = blocks.at(-1);
    if (
      before?.type === "paragraph" &&
      first?.type === "paragraph" &&
      before.position &&
      first.position?.start.line === before.position.end.line + 1
    ) {
      blocks[blocks.length - 1] = {
        ...before,
        children: [
          ...(before.children ?? []),
          { type: "break", position: { start: before.position.end, end: first.position.start } },
          ...(first.children ?? []),
        ],
        position: { start: before.position.start, end: first.position.end },
      };
    } else if (first) {
      blocks.push(first);
    }
    blocks.push(...rest);
  }
  return blocks;
}

function markerOf(item: MdNode, source: string): WrittenListMarker | null {
  const offset = item.position?.start.offset;
  if (offset === undefined) return null;
  const lineEnd = source.indexOf("\n", offset);
  return readWrittenListMarker(source.slice(offset, lineEnd === -1 ? undefined : lineEnd));
}

/** The item's own blocks, with its marker back in front of the first line. */
function asText(item: MdNode, marker: WrittenListMarker, source: string): MdNode[] {
  const [first, ...rest] = item.children ?? [];
  const paragraph = first?.type === "paragraph" ? first : undefined;
  const start = item.position!.start;
  const sameLine = paragraph?.position?.start.line === start.line;
  // The space between the marker and its text belongs to the text again. The
  // source position lets streamed text fade in like the text around it.
  const end = sameLine
    ? paragraph!.position!.start
    : {
        line: start.line,
        column: start.column + marker.marker.length,
        offset: start.offset! + marker.marker.length,
      };
  // Text that starts on a later line still needs a space after the marker.
  const space = paragraph && !sameLine ? " " : "";
  const lead: MdNode = {
    type: "text",
    value: source.slice(start.offset, end.offset) + space,
    position: { start, end },
  };
  if (!paragraph) {
    return [
      { type: "paragraph", children: [lead], position: { start, end } },
      ...(first ? [first] : []),
      ...rest,
    ];
  }
  return [
    {
      ...paragraph,
      children: [lead, ...(paragraph.children ?? [])],
      position: { start, end: paragraph.position?.end ?? end },
    },
    ...rest,
  ];
}
