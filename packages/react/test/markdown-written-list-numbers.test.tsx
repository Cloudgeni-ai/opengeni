import { describe, expect, test } from "bun:test";
import { InlineMarkdown, Markdown } from "../src/components/markdown";
import { registerDom, renderComponent } from "./render-hook";
import { WRITTEN_LIST_CASES } from "./written-list-numbers.cases";

registerDom();

/** The blocks a reader sees, with the marker the browser draws for each item. */
function outline(root: Element, indent = ""): string[] {
  const lines: string[] = [];
  for (const child of Array.from(root.children)) {
    if (child.tagName === "UL" || child.tagName === "OL") {
      for (const item of Array.from(child.children)) {
        const marker = child.tagName === "UL" ? "•" : `${(item as HTMLLIElement).value}.`;
        const nested = item.querySelector("ul, ol, p") ? outline(item, `${indent}  `) : [];
        const own = Array.from(item.childNodes)
          .filter((node) => !["UL", "OL", "P"].includes((node as Element).tagName ?? ""))
          .map((node) => node.textContent)
          .join("")
          .trim();
        // The first paragraph of a loose item stands on the marker's line.
        const first = own || (item.children[0]?.tagName === "P" ? nested.shift()!.trim() : "");
        lines.push(`${indent}${marker} ${first}`.trimEnd(), ...nested);
      }
    } else if (child.tagName === "BLOCKQUOTE" || child.tagName === "DIV") {
      lines.push(...outline(child, indent));
    } else if (child.tagName === "P") {
      lines.push(`${indent}${child.textContent}`);
    }
  }
  return lines;
}

async function shown(source: string, streaming = false): Promise<string[]> {
  const r = await renderComponent(<Markdown streaming={streaming}>{source}</Markdown>);
  const body = r.container.querySelector(".og-markdown-body")!;
  const lines = outline(body);
  await r.unmount();
  return lines;
}

describe("Markdown shows the numbers a list was written with", () => {
  for (const { name, source, shown: expected } of WRITTEN_LIST_CASES) {
    test(name, async () => {
      expect(await shown(source)).toEqual([...expected]);
      expect(await shown(source, true)).toEqual([...expected]);
    });
  }

  test("every item of a real list carries its number for screen readers and copying", async () => {
    const r = await renderComponent(<Markdown>{"10. november\n3. november"}</Markdown>);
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

  test("inline Markdown shows the written numbers too", async () => {
    const r = await renderComponent(<InlineMarkdown>{"3. november\n10. november"}</InlineMarkdown>);
    expect(r.container.textContent).toBe("3. november10. november");
    await r.unmount();
  });
});
