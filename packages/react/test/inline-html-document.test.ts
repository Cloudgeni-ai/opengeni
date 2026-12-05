import { expect, test } from "bun:test";
import { resolve } from "node:path";

import { GlobalRegistrator } from "@happy-dom/global-registrator";

import {
  inlineHtmlDocument,
  inlineHtmlUsesIcons,
} from "../src/components/artifacts/inline-html-document";
import { publishedHtmlArtifactDocument } from "../src/components/artifacts/published-html-artifact-frame";
import { VISUALIZATION_HELPERS } from "../src/components/artifacts/visualization-assets.gen";
import { VISUALIZATION_ICONS_SCRIPT } from "../src/components/artifacts/visualization-icons.gen";

const repository = resolve(import.meta.dir, "../../..");

test("inline visuals supply documented styles, controls and the optional SDK through the shared frame", () => {
  const html = inlineHtmlDocument(
    '<script src="/__opengeni/site-tools/client.js"></script><button class="btn">Hello</button>',
  );
  expect(html).toContain("--viz-series-1");
  expect(html).toContain('role="tablist"');
  expect(html).toContain("FloatingUIDOM");
  expect(html).toContain("globalThis.lucide?.createIcons");
  expect(html).toContain("opengeni.preview.height");
  expect(publishedHtmlArtifactDocument(html, true)).toContain("createOpenGeniSiteClient");
});

test("the stock helpers make no third-party request: their libraries are inlined", () => {
  for (const fragment of ['<div id="chart">bars</div>', '<i data-lucide="search"></i>']) {
    const html = inlineHtmlDocument(fragment);
    expect(html).not.toMatch(/<script[^>]*\ssrc\s*=/iu);
    expect(html).not.toMatch(/<link\b/iu);
    expect(html).not.toMatch(/@import|url\(\s*["']?https?:/iu);
    expect(html).not.toContain("unpkg.com");
    expect(html).not.toContain("sourceMappingURL");
    expect(html).toContain("/*! @floating-ui/core 1.7.3 | MIT License");
    expect(html).toContain("/*! @floating-ui/dom 1.7.4 | MIT License");
  }
});

test("only documents that use Lucide icons carry the icon library", () => {
  expect(inlineHtmlUsesIcons('<i data-lucide="search" aria-hidden="true"></i>')).toBe(true);
  expect(inlineHtmlUsesIcons("<script>lucide.createIcons()</script>")).toBe(true);
  expect(inlineHtmlUsesIcons('<div id="chart">bars</div>')).toBe(false);
  expect(inlineHtmlDocument('<div id="chart">bars</div>')).not.toContain("@license lucide");
  const html = inlineHtmlDocument('<i data-lucide="search"></i>');
  expect(html).toContain("/*! lucide 1.17.0 | ISC License");
  expect(html.indexOf("@license lucide")).toBeLessThan(html.indexOf("globalThis.lucide?.create"));
});

test("inline visuals report their height before the helpers' scripts, so the helpers never hold the preview", () => {
  for (const fragment of ['<div id="chart">bars</div>', '<i data-lucide="search"></i>']) {
    const html = inlineHtmlDocument(fragment);
    const start = html.indexOf(fragment);
    const reporter = html.indexOf("opengeni.preview.height");
    const firstLibrary = html.indexOf("<script>/*! ");
    expect(start).toBeGreaterThan(-1);
    expect(firstLibrary).toBeGreaterThan(-1);
    expect(reporter).toBeGreaterThan(start);
    expect(reporter).toBeLessThan(firstLibrary);
    expect(html.endsWith("</body></html>")).toBe(true);
  }
});

test("the inlined libraries give tooltips their positioning and replace icon placeholders", async () => {
  GlobalRegistrator.register();
  try {
    document.body.innerHTML =
      '<button type="button" data-tooltip="Reset view"><i data-lucide="rotate-ccw" aria-hidden="true"></i>Reset</button>';
    // Run the helpers' scripts in document order, as the frame does after the fragment.
    for (const [, script] of (VISUALIZATION_ICONS_SCRIPT + VISUALIZATION_HELPERS).matchAll(
      /<script>([\s\S]*?)<\/script>/gu,
    )) {
      new Function(script!).call(globalThis);
    }
    const globals = globalThis as unknown as Record<string, Record<string, unknown> | undefined>;
    expect(typeof globals.FloatingUIDOM?.computePosition).toBe("function");
    expect(typeof globals.lucide?.createIcons).toBe("function");
    const icon = document.querySelector("button svg");
    expect(icon?.getAttribute("width")).toBe("16");
    expect(icon?.getAttribute("data-lucide")).toBe("rotate-ccw");
    expect(document.querySelector("i[data-lucide]")).toBeNull();
    // A tap opens the tooltip at once; Floating UI then positions and reveals it.
    const button = document.querySelector("button")!;
    button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tooltip?.textContent).toBe("Reset view");
    expect(button.getAttribute("aria-describedby")).toBe(tooltip?.id ?? null);
    await new Promise((settle) => setTimeout(settle, 50));
    expect(tooltip?.style.visibility).toBe("visible");
    expect(tooltip?.style.transform).toMatch(/^translate\(/u);
  } finally {
    void GlobalRegistrator.unregister();
  }
});

test("the generated renderer constants and Skill copies match their sources", () => {
  const result = Bun.spawnSync(
    [process.execPath, "scripts/generate-visualization-assets.ts", "--check"],
    { cwd: repository, stdout: "pipe", stderr: "pipe" },
  );
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
