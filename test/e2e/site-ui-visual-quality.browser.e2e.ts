import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { resolveSiteUiStylesheet } from "@opengeni/sdk/site-ui";
import { siteDashboardFindings, siteVisualDefects } from "@opengeni/sdk/site-ui-qa";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

// Agent-style apps drawn with the Opengeni look (packages/sdk/test/site-ui-gallery),
// rendered with the stylesheet and charts inlined as Opengeni serves them, at a
// desktop and a phone width, light and dark. Each must be free of the defects a
// reader sees: sideways scrolling, cut-off, overlapping or tiny text, low
// contrast, small touch targets and ragged card rows.
// OPENGENI_SITE_UI_GALLERY_DIR=<dir> also saves a screenshot of each.

const galleryDir = new URL("../../packages/sdk/test/site-ui-gallery/", import.meta.url).pathname;
const fixtures = readdirSync(galleryDir)
  .filter((name) => name.endsWith(".html"))
  .sort();
const screenshotDir = process.env.OPENGENI_SITE_UI_GALLERY_DIR;
if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
// Dashboards built the way the sites Skill teaches; the other fixtures are
// layout stress tests (long titles, eight KPIs, a tracker).
const exemplars = ["answer-first.html", "sales.html"];

const views = [
  { name: "desktop", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false },
  { name: "phone", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
] as const;
const themes = ["light", "dark"] as const;

async function render(page: Page, html: string) {
  await page.setContent(resolveSiteUiStylesheet(html), { waitUntil: "load" });
  await page.evaluate(async () => {
    await document.fonts.ready;
    // Charts draw on the next frames once their width is known.
    for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r));
    await new Promise((r) => setTimeout(r, 50));
  });
}

describe("Site UI visual quality", () => {
  let browser: Browser;
  const contexts = new Map<string, BrowserContext>();
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    for (const view of views)
      for (const theme of themes)
        contexts.set(
          `${view.name}-${theme}`,
          await browser.newContext({
            viewport: view.viewport,
            deviceScaleFactor: 1,
            isMobile: view.isMobile,
            hasTouch: view.hasTouch,
            colorScheme: theme,
            reducedMotion: "reduce",
          }),
        );
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  test("the gallery has fixtures", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(5);
    for (const name of exemplars) expect(fixtures).toContain(name);
  });

  for (const fixture of exemplars)
    test(`${fixture} reads at a glance`, async () => {
      const page = await contexts.get("desktop-light")!.newPage();
      try {
        await render(page, readFileSync(join(galleryDir, fixture), "utf8"));
        expect(await page.evaluate(siteDashboardFindings)).toEqual([]);
      } finally {
        await page.close();
      }
    }, 30_000);

  test("the dashboard checks find text-heavy and crowded dashboards", async () => {
    const page = await contexts.get("desktop-light")!.newPage();
    try {
      await render(
        page,
        `<!doctype html><link rel="stylesheet" href="/__opengeni/ui.css">
        <script src="/__opengeni/charts.js"></script>
        <body class="og-app"><main class="og-page og-stack">
          <h1 class="og-title">Signups</h1>
          <p>Signups grew steadily this quarter, and more of the new users activated in their first week than before, while paid conversion stayed flat at about three percent across every cohort we looked at.</p>
          <div id="kpis"></div>
          <h2 class="og-heading">Organic search drives steady growth; paid search spiked</h2>
          <div id="line"></div><div id="table"></div>
        </main>
        <script>
          og.kpis("#kpis", Array.from({ length: 7 }, (_, i) => ({ label: "K" + i, value: i })));
          og.line("#line", { data: [{ x: 1 }, { x: 2 }].map((r) => ({ ...r, a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 })), x: "x", series: ["a", "b", "c", "d", "e", "f"].map((key) => ({ key })) });
          og.table("#table", { rows: Array.from({ length: 30 }, (_, i) => ({ n: i })), columns: [{ key: "n" }], limit: false });
        </script></body>`,
      );
      const rules = new Set((await page.evaluate(siteDashboardFindings)).map((d) => d.rule));
      expect([...rules].sort()).toEqual([
        "crowded-line",
        "long-table",
        "prose-heavy",
        "sentence-heading",
        "too-many-kpis",
      ]);
    } finally {
      await page.close();
    }
  }, 30_000);

  for (const fixture of fixtures)
    for (const view of views)
      for (const theme of themes)
        test(`${fixture} at ${view.name} width, ${theme}`, async () => {
          const page = await contexts.get(`${view.name}-${theme}`)!.newPage();
          try {
            await render(page, readFileSync(join(galleryDir, fixture), "utf8"));
            expect(await page.evaluate(siteVisualDefects, {})).toEqual([]);
            if (screenshotDir) {
              // A full-page capture drops touch emulation on a phone, so grow
              // the viewport to the page instead.
              const height = await page.evaluate(() => document.documentElement.scrollHeight);
              await page.setViewportSize({ width: view.viewport.width, height });
              await page.screenshot({
                path: join(
                  screenshotDir,
                  `${fixture.replace(/\.html$/, "")}-${view.name}-${theme}.png`,
                ),
              });
            }
          } finally {
            await page.close();
          }
        }, 30_000);

  test("the checks find each defect they guard against", async () => {
    const page = await contexts.get("phone-light")!.newPage();
    try {
      await render(
        page,
        `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
        <link rel="stylesheet" href="/__opengeni/ui.css">
        <body class="og-app"><main class="og-page">
          <p style="font-size:10px">Tiny print</p>
          <p style="color:#bbb">Faint text</p>
          <div style="width:30px;overflow:hidden;white-space:nowrap">Cut off text here</div>
          <div style="position:relative;height:20px"><span>First label</span><span style="position:absolute;left:4px;top:2px">Second label</span></div>
          <div style="width:900px">Too wide for a phone</div>
          <div style="white-space:nowrap">A line of text that runs on past the right edge of a phone screen</div>
          <span role="button" tabindex="0" style="display:inline-block;padding:2px 4px">Go</span>
          <div style="display:grid;grid-template-columns:1fr 1fr;align-items:start;gap:8px">
            <div style="border:1px solid #ccc">Short</div><div style="border:1px solid #ccc">Tall<br>card<br>here</div>
          </div>
          <div style="display:grid;gap:8px"><p style="margin:16px 0">Spaced by a margin</p><p style="margin:0">Next</p></div>
          <div class="og-kpi" style="width:380px"><div class="og-kpi-label">Wide</div></div>
        </main></body>`,
      );
      const rules = new Set((await page.evaluate(siteVisualDefects, {})).map((d) => d.rule));
      expect([...rules].sort()).toEqual([
        "low-contrast",
        "page-overflow",
        "small-touch-target",
        "stretched-kpi",
        "text-clipped",
        "text-offscreen",
        "text-overlap",
        "text-too-small",
        "uneven-cards",
        "uneven-spacing",
      ]);
    } finally {
      await page.close();
    }
  }, 30_000);

  test("the checks leave accepted patterns alone", async () => {
    const page = await contexts.get("phone-dark")!.newPage();
    try {
      // A page without the kit under a dark color-scheme, screen-reader-only
      // text, and a table scrolled sideways inside a card that hides overflow.
      await render(
        page,
        `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
        <meta name="color-scheme" content="light dark">
        <body style="margin:16px;font:16px/1.5 sans-serif">
          <h1 style="font-size:24px;margin:0 0 16px">Plain page</h1>
          <span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap">Read aloud only</span>
          <div style="overflow:hidden;border:1px solid GrayText;border-radius:8px">
            <div style="overflow-x:auto"><div style="width:900px;display:flex;justify-content:space-between"><span>First column</span><span>Last column</span></div></div>
          </div>
        </body>`,
      );
      expect(await page.evaluate(siteVisualDefects, {})).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30_000);
});
