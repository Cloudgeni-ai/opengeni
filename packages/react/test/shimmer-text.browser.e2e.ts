import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, webkit, type Browser, type Page } from "playwright";
import { createElement } from "react";
import { jsx } from "react/jsx-runtime";
import { renderToString } from "react-dom/server";
import { TurnSummary } from "../src";
import { ShimmerText } from "../src/timeline/shimmer-text";

/*
 * A running status label ("Working · 7s") shimmers inside the line it belongs
 * to. WebKit puts the baseline of an inline-block that clips its overflow at
 * the box's bottom edge, which lifted the label about 5px above the rest of the
 * line in Safari and WebKit web views while Chromium looked right. The label's
 * glyphs are measured against the text that follows them in both engines, with
 * the published compiled.css, in a narrow panel and a wide one.
 */

const compiledCss = await readFile(join(import.meta.dir, "../styles/compiled.css"), "utf8");
const since = new Date(Date.now() - 7_000).toISOString();

const cases = {
  "the live status row": renderToString(
    jsx(TurnSummary, { items: [], status: { kind: "working", since }, children: null }),
  ),
  "a label inside running text": renderToString(
    createElement(
      "span",
      { "data-og-exchange-status": "working" },
      createElement(ShimmerText, null, "Working"),
      createElement("span", { className: "tabular-nums" }, " · 7s · Edited the sheet"),
    ),
  ),
};

const engines = {
  chromium: () => {
    const executablePath = [
      process.env.CHROMIUM_EXECUTABLE_PATH,
      process.env.CHROME_BIN,
      "/opt/google/chrome/chrome",
      "/usr/bin/google-chrome",
      "/usr/local/bin/chromium",
    ].find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));
    return chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
  },
  webkit: () => webkit.launch(),
};

const browsers = new Map<string, Browser>();
const pages = new Map<string, Page>();

beforeAll(async () => {
  // Start each engine's first page with the browser, not inside the first
  // five-second layout assertion. Each case still replaces the whole document.
  for (const [name, launch] of Object.entries(engines)) {
    const browser = await launch();
    browsers.set(name, browser);
    pages.set(name, await browser.newPage());
  }
}, 120_000);

afterAll(async () => {
  for (const browser of browsers.values()) await browser.close();
});

async function measure(engine: string, markup: string, width: number) {
  const page = pages.get(engine)!;
  await page.setViewportSize({ width, height: 200 });
  await page.setContent(`
      <html data-og-theme="light"><meta charset="utf-8">
      <style>${compiledCss}</style>
      <div class="og-root" style="padding: 16px">${markup}</div>
    `);
  return await page.evaluate(() => {
    const status = document.querySelector('[data-og-exchange-status="working"]')!;
    const shimmer = status.querySelector<HTMLElement>(".og-shimmer")!;
    const label = [...shimmer.childNodes].find((node) => node.nodeType === Node.TEXT_NODE)!;
    const rest = status.querySelector(".tabular-nums")!.firstChild!;
    // Same font and size on both sides, so equal glyph boxes share a baseline.
    const glyphs = (node: Node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getBoundingClientRect();
    };
    const box = shimmer.getBoundingClientRect();
    return {
      shimmering: shimmer.dataset.ogShimmer === "on",
      offset: glyphs(label).top - glyphs(rest).top,
      sizes: [glyphs(label).height, glyphs(rest).height],
      // The sweep's bright copy is clipped to the label, not to a wider box.
      clip: getComputedStyle(shimmer).clipPath,
      overflow: getComputedStyle(shimmer).overflow,
      width: box.width,
    };
  });
}

describe.each(Object.keys(engines))("shimmering status label in %s", (engine) => {
  for (const [name, markup] of Object.entries(cases)) {
    test.each([390, 1280])(`${name} sits on its line's baseline at %i px`, async (width) => {
      const measured = await measure(engine, markup, width);
      expect(measured.shimmering).toBe(true);
      expect(measured.sizes[0]).toBe(measured.sizes[1]!);
      expect(Math.abs(measured.offset)).toBeLessThanOrEqual(0.5);
      expect(measured.overflow).toBe("visible");
      expect(measured.clip).toBe("inset(0px)");
      expect(measured.width).toBeGreaterThan(0);
    });
  }
});
