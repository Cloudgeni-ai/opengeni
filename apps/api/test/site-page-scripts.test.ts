import { describe, expect, test } from "bun:test";

import {
  sitePageScriptWarnings,
  withSitePageScriptWarnings,
} from "../src/site-publishing/page-scripts";

const page = (...scripts: string[]) =>
  `<!doctype html><link rel="stylesheet" href="/__opengeni/ui.css"><script src="/__opengeni/charts.js"></script><body class="og-app"><main id="app"></main>${scripts.join("")}</body>`;

describe("App page script warnings", () => {
  test("a page whose scripts compile has none, and its publish result is unchanged", () => {
    const html = page(
      `<script>const rows = [1, 2]; let total = 0; class Row {} function draw() { return \`\${rows.length}\`; } draw();</script>`,
      `<script type="application/json" id="data">{"top": 1</script>`,
      `<script type="module">import { x } from "./x.js"; const top = x;</script>`,
      `<script>var top2 = rows.length; window.og && og.kpis("#app", []);</script>`,
    );
    expect(sitePageScriptWarnings(html)).toEqual([]);
    const result = { version: { sizeBytes: 100 } };
    expect(withSitePageScriptWarnings(result, html)).toBe(result);
    expect(withSitePageScriptWarnings(result, null)).toBe(result);
  });

  test("a top-level const named like a browser global is reported (the blank-page case)", () => {
    // An agent-built usage dashboard: `const top` throws "Identifier 'top' has
    // already been declared" in the browser, so the page drew nothing.
    const html = page(
      `<script>
        const growth = [{ name: "Automations", growth: 1.5 }, { name: "Export", growth: -0.15 }];
        const top = growth.slice().sort((a, b) => b.growth - a.growth)[0];
        document.getElementById("app").textContent = top.name;
      </script>`,
    );
    const [warning, ...rest] = sitePageScriptWarnings(html);
    expect(rest).toEqual([]);
    expect(warning?.code).toBe("script_error");
    expect(warning?.message).toContain("`top`");
    expect(warning?.message).toContain("Inline script 2");
    expect(warning?.suggestion).toContain("rename");
    for (const name of ["document", "location", "window"])
      expect(sitePageScriptWarnings(page(`<script>let ${name} = 1;</script>`))).toHaveLength(1);
    // Inside a block or function the name is local, and `var` is allowed.
    expect(
      sitePageScriptWarnings(
        page(`<script>{ const top = 1; } (() => { let name = 2; })(); var status = 3;</script>`),
      ),
    ).toEqual([]);
  });

  test("a syntax error and a name declared again by a later script are reported", () => {
    const broken = sitePageScriptWarnings(page(`<script>const total = ;</script>`));
    expect(broken.map((w) => w.message.includes("syntax error"))).toEqual([true]);
    const twice = sitePageScriptWarnings(
      page(`<script>const rows = [];</script>`, `<script>let rows = 1;</script>`),
    );
    expect(twice).toHaveLength(1);
    expect(twice[0]?.message).toContain("Inline script 3");
    expect(twice[0]?.message).toContain("earlier script");
  });

  test("commented-out scripts are ignored and nothing on the page runs", () => {
    (globalThis as { __pageScriptRan?: boolean }).__pageScriptRan = false;
    const html = page(
      `<!-- <script>const top = 1;</script> -->`,
      `<script>globalThis.__pageScriptRan = true;</script>`,
    );
    expect(sitePageScriptWarnings(html)).toEqual([]);
    expect((globalThis as { __pageScriptRan?: boolean }).__pageScriptRan).toBe(false);
  });

  test("the warnings join the page's size warnings", () => {
    const result = { version: { sizeBytes: 1 }, warnings: [{ code: "page_heavy" }] };
    const warned = withSitePageScriptWarnings(result, page(`<script>const top = 1;</script>`));
    expect(warned.warnings.map((w) => (w as { code: string }).code)).toEqual([
      "page_heavy",
      "script_error",
    ]);
  });
});
