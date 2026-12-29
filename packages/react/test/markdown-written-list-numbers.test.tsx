import { describe, expect, test } from "bun:test";
import { InlineMarkdown, Markdown } from "../src/components/markdown";
import { remarkWrittenListNumbers } from "../src/components/remark-written-list-numbers";
import { readWrittenListMarker, writtenListNumbers } from "../src/written-list-numbers";
import { registerDom, renderComponent } from "./render-hook";
import { WRITTEN_LIST_CASES } from "./written-list-numbers.cases";

registerDom();

/** Text as the browser draws it: white space collapsed, one line for each line break. */
function drawnLines(nodes: readonly Node[]): string[] {
  const text = nodes
    .map((node) => ((node as Element).tagName === "BR" ? "\0" : node.textContent!))
    .join("");
  return text
    .replace(/\s+/g, " ")
    .split("\0")
    .map((line) => line.trim());
}

/** The blocks a reader sees, with the marker the browser draws for each item. */
function outline(root: Element, indent = ""): string[] {
  const lines: string[] = [];
  for (const child of Array.from(root.children)) {
    if (child.tagName === "UL" || child.tagName === "OL") {
      for (const item of Array.from(child.children)) {
        const marker = child.tagName === "UL" ? "•" : `${(item as HTMLLIElement).value}.`;
        const nested = item.querySelector("ul, ol, p") ? outline(item, `${indent}  `) : [];
        const [own, ...more] = drawnLines(
          Array.from(item.childNodes).filter(
            (node) => !["UL", "OL", "P"].includes((node as Element).tagName ?? ""),
          ),
        );
        // The first paragraph of a loose item stands on the marker's line.
        const first = own || (item.children[0]?.tagName === "P" ? nested.shift()!.trim() : "");
        lines.push(
          `${indent}${marker} ${first}`.trimEnd(),
          ...more.map((line) => `${indent}  ${line}`),
          ...nested,
        );
      }
    } else if (child.tagName === "BLOCKQUOTE" || child.tagName === "DIV") {
      lines.push(...outline(child, indent));
    } else if (child.tagName === "P") {
      lines.push(...drawnLines(Array.from(child.childNodes)).map((line) => `${indent}${line}`));
    }
  }
  return lines;
}

async function shown(source: string, streaming = false, text = false): Promise<string[]> {
  const r = await renderComponent(
    <Markdown streaming={streaming} softLineBreaks>
      {source}
    </Markdown>,
  );
  if (text) expect(r.container.querySelector("ol")).toBeNull();
  const body = r.container.querySelector(".og-markdown-body")!;
  const lines = outline(body);
  await r.unmount();
  return lines;
}

describe("Markdown shows the numbers a list was written with", () => {
  for (const { name, source, shown: expected, text } of WRITTEN_LIST_CASES) {
    test(name, async () => {
      expect(await shown(source, false, text)).toEqual([...expected]);
      expect(await shown(source, true, text)).toEqual([...expected]);
    });
  }

  test("every item of a real list carries its number for screen readers and copying", async () => {
    const r = await renderComponent(<Markdown>{"10. November\n3. November"}</Markdown>);
    const items = Array.from(r.container.querySelectorAll("ol > li"));
    expect(items.map((item) => item.getAttribute("value"))).toEqual(["10", "3"]);
    await r.unmount();
  });

  test("a date after a bullet never becomes a list while it streams in", async () => {
    const source = "- 3. november: 2,5 timer\n- 10. november: 3,5 timer";
    for (let end = 1; end <= source.length; end += 1) {
      const r = await renderComponent(<Markdown streaming>{source.slice(0, end)}</Markdown>);
      expect(r.container.querySelector("ol")).toBeNull();
      await r.unmount();
    }
  });

  test("steps on the bullet's line turn into a list once, when the second arrives", async () => {
    const source = "- 1. Measure\n  2. Cut\n  3. Sand";
    let changes = 0;
    let list = false;
    for (let end = 1; end <= source.length; end += 1) {
      const r = await renderComponent(<Markdown streaming>{source.slice(0, end)}</Markdown>);
      const now = r.container.querySelector("ol") !== null;
      if (now !== list) changes += 1;
      list = now;
      await r.unmount();
    }
    expect(list).toBe(true);
    expect(changes).toBe(1);
  });

  test("dates on lines after each other are one paragraph with line breaks", async () => {
    const r = await renderComponent(<Markdown>{"3. november\n10. november"}</Markdown>);
    expect(r.container.querySelectorAll("p")).toHaveLength(1);
    expect(r.container.querySelectorAll("p > br")).toHaveLength(1);
    await r.unmount();
  });

  test("a checklist keeps its checkboxes", async () => {
    const r = await renderComponent(<Markdown>{"1. [ ] measure\n1. [x] cut"}</Markdown>);
    expect(r.container.querySelectorAll("ol > li")).toHaveLength(2);
    expect(r.container.textContent).not.toContain("[x]");
    await r.unmount();
  });

  test("a number before a code block stays above it", async () => {
    const r = await renderComponent(<Markdown>{"- 3.\n     ```\n     npm\n     ```"}</Markdown>);
    expect(r.container.querySelector("ol")).toBeNull();
    expect(r.container.querySelector("li")!.textContent).toMatch(/^3\..*npm/s);
    expect(r.container.querySelector("li code")!.textContent!.trim()).toBe("npm");
    await r.unmount();
  });

  test("a task box is not the first word", () => {
    const numbers = (...lines: string[]) =>
      writtenListNumbers(
        lines.map((line) => readWrittenListMarker(line)!),
        { afterMarker: false },
      );
    expect(numbers("1. [ ] januar", "1. [x] mai")).toEqual([1, 1]);
    expect(numbers("2. [x] cut")).toEqual([2]);
    expect(numbers("1. [ ] Measure", "1. [x] Cut")).toEqual([1, 2]);
  });

  test("a number put back as text keeps its place in the source", () => {
    const at = (column: number) => ({ line: 1, column, offset: column - 1 });
    const text = { type: "text", value: "november", position: { start: at(6), end: at(14) } };
    const paragraph = { type: "paragraph", children: [text], position: text.position };
    const position = { start: at(3), end: at(14) };
    const list = {
      type: "list",
      ordered: true,
      position,
      children: [{ type: "listItem", position, children: [paragraph] }],
    };
    const bullet = {
      type: "listItem",
      position: { start: at(1), end: at(14) },
      children: [list] as unknown[],
    };
    remarkWrittenListNumbers()(
      { type: "root", children: [bullet as never] },
      {
        value: "- 3. november",
      },
    );
    expect(bullet.children).toEqual([
      {
        type: "paragraph",
        position,
        children: [{ type: "text", value: "3. ", position: { start: at(3), end: at(6) } }, text],
      },
    ]);
  });

  test("inline Markdown shows the written numbers too", async () => {
    const r = await renderComponent(<InlineMarkdown>{"3. november\n10. november"}</InlineMarkdown>);
    expect(r.container.textContent).toBe("3. november\n10. november");
    await r.unmount();
  });
});
