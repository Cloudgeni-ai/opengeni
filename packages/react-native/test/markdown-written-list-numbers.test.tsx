import { describe, expect, mock, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { registerDom, renderComponent } from "../../react/test/render-hook";
import { WRITTEN_LIST_CASES } from "../../react/test/written-list-numbers.cases";

type HostProps = { children?: ReactNode; accessible?: boolean };
const host =
  (tag: string) =>
  ({ children }: HostProps) =>
    createElement(tag, null, children);
// The disc before a bullet is the only view hidden from accessibility.
const View = ({ children, accessible }: HostProps) =>
  createElement("div", accessible === false ? { "data-disc": "" } : null, children);

mock.module("react-native", () => ({
  View,
  Text: host("span"),
  ScrollView: host("div"),
  Image: host("img"),
  Pressable: host("button"),
  TouchableWithoutFeedback: host("div"),
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  StyleSheet: {
    create: (styles: unknown) => styles,
    flatten: (style: unknown): unknown =>
      Array.isArray(style) ? Object.assign({}, ...style) : (style ?? {}),
    hairlineWidth: 1,
  },
}));
mock.module("react-native-svg", () => ({
  default: host("svg"),
  Defs: host("defs"),
  LinearGradient: host("linearGradient"),
  Rect: host("rect"),
  Stop: host("stop"),
  Path: host("path"),
  Circle: host("circle"),
  Line: host("line"),
  Polyline: host("polyline"),
}));
mock.module("../src/timeline/markdown-math", () => ({
  DisplayMath: () => null,
  InlineMath: () => null,
}));
mock.module("../src/timeline/interactive-answer", () => ({ NativeInteractiveAnswer: () => null }));
mock.module("../src/timeline/primitives", () => ({
  withAlpha: (color: string) => color,
  useReleaseFollow: () => () => {},
}));

registerDom();
const { createWebMarkdownRenderer } = await import("../src/timeline/markdown");
const { NativeTimelineThemeProvider } = await import("../src/timeline/theme");

/** An item is a row of its marker and a view with its content. */
function isItem(element: Element): boolean {
  const [marker, content, ...rest] = Array.from(element.children);
  return (
    rest.length === 0 &&
    content?.tagName === "DIV" &&
    marker !== undefined &&
    (marker.hasAttribute("data-disc") ||
      (marker.tagName === "SPAN" && /^\d+[.)]$/.test(marker.textContent ?? "")))
  );
}

function outline(element: Element, indent = ""): string[] {
  if (element.tagName === "SPAN")
    return element.textContent!.split("\n").map((line) => `${indent}${line}`);
  if (isItem(element)) {
    const [marker, content] = Array.from(element.children);
    const label = marker!.hasAttribute("data-disc") ? "•" : marker!.textContent!;
    const lines = Array.from(content!.children).flatMap((child) => outline(child, `${indent}  `));
    const startsWithList = lines[0] === undefined || /^\s*(?:•|\d+\.)(?: |$)/.test(lines[0]);
    // A number put back as text looks like a list marker; only a row is one.
    const first = content!.querySelector("div, span");
    const nested = startsWithList && first?.tagName === "DIV" && isNested(content!);
    if (nested) return [`${indent}${label}`, ...lines];
    return [`${indent}${label} ${(lines[0] ?? "").trim()}`.trimEnd(), ...lines.slice(1)];
  }
  return Array.from(element.children).flatMap((child) => outline(child, indent));
}

/** The content opens with another item instead of text. */
function isNested(content: Element): boolean {
  let first = content.children[0];
  while (first && first.tagName === "DIV") {
    if (isItem(first)) return true;
    first = first.children[0];
  }
  return false;
}

async function shown(source: string, text = false): Promise<string[]> {
  const renderer = createWebMarkdownRenderer();
  const r = await renderComponent(
    <NativeTimelineThemeProvider scheme="light">
      {renderer(source, { tone: "body" } as Parameters<typeof renderer>[1])}
    </NativeTimelineThemeProvider>,
  );
  const lines = Array.from(r.container.children).flatMap((child) => outline(child));
  if (text) {
    const rows = [...r.container.querySelectorAll("div")].filter(isItem);
    expect(rows.filter((row) => !row.children[0]!.hasAttribute("data-disc"))).toEqual([]);
  }
  await r.unmount();
  return lines;
}

describe("native Markdown shows the numbers a list was written with", () => {
  for (const { name, source, shown: expected, text } of WRITTEN_LIST_CASES) {
    test(name, async () => {
      expect(await shown(source, text)).toEqual([...expected]);
    });
  }

  test("a message with math shows the written numbers too", async () => {
    expect(await shown("10. november\n3. november\n\nThen $$x^2$$.")).toEqual(
      expect.arrayContaining(["10. november", "3. november"]),
    );
    expect(await shown("- 3. november\n\nThen $$x^2$$.")).toContain("• 3. november");
  });

  test("a number before a code block stays above it", async () => {
    const renderer = createWebMarkdownRenderer();
    const r = await renderComponent(
      <NativeTimelineThemeProvider scheme="light">
        {renderer("- 3.\n     ```\n     npm\n     ```", { tone: "body" } as Parameters<
          typeof renderer
        >[1])}
      </NativeTimelineThemeProvider>,
    );
    expect(r.container.textContent).toMatch(/^3\..*npm/s);
    await r.unmount();
  });

  test("a date after a bullet never becomes a list while it streams in", async () => {
    const source = "- 3. november: 2,5 timer\n- 10. november: 3,5 timer";
    for (let end = 3; end <= source.length; end += 1) {
      const lines = await shown(source.slice(0, end));
      expect(lines.filter((line) => /^\s*\d/.test(line))).toEqual([]);
    }
  });
});
