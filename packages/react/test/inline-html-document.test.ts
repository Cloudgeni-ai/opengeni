import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

import { GlobalRegistrator } from "@happy-dom/global-registrator";

import {
  inlineHtmlDocument,
  inlineHtmlUsesIcons,
} from "../src/components/artifacts/inline-html-document";
import { publishedHtmlArtifactDocument } from "../src/components/artifacts/published-html-artifact-frame";
import { VISUALIZATION_HELPERS } from "../src/components/artifacts/visualization-assets.gen";
import { VISUALIZATION_ICONS_SCRIPT } from "../src/components/artifacts/visualization-icons.gen";

const repository = resolve(import.meta.dir, "../../..");
const skillAssets = resolve(
  repository,
  "packages/runtime/src/bundled_default_skills/visualize/assets",
);
const requireFromReact = createRequire(resolve(import.meta.dir, "../package.json"));

/** The pinned package's own LICENSE file, as installed. */
function installedLicense(name: string): string {
  const manifest = requireFromReact.resolve(`${name}/package.json`);
  return readFileSync(resolve(dirname(manifest), "LICENSE"), "utf8").trim();
}

/** A standalone export joined exactly as the visualize Skill tells the agent to. */
function skillExport(fragment: string, icons: boolean): string {
  const asset = (name: string) => readFileSync(resolve(skillAssets, name), "utf8");
  return (
    `<style>${asset("base.css")}</style>\n${fragment}\n` +
    (icons ? asset("lucide.html") : "") +
    asset("helpers.html")
  );
}

/** The text of each complete HTML comment in a document. */
function htmlComments(html: string): string[] {
  return [...html.matchAll(/<!--([\s\S]*?)-->/gu)].map(([, text]) => text!);
}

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

test("a standalone export carries the license notice of every library it ships, and only those", () => {
  const floatingUi = installedLicense("@floating-ui/core");
  expect(installedLicense("@floating-ui/dom")).toBe(floatingUi);
  const lucide = installedLicense("lucide");
  expect(floatingUi).toContain("Copyright (c) 2021-present Floating UI contributors");
  expect(lucide).toContain("ISC License");
  expect(lucide).toContain("derived from the Feather project");
  expect(lucide).toContain("Copyright (c) 2013-present Cole Bemis");

  const withIcons = skillExport('<i data-lucide="search" aria-hidden="true"></i>', true);
  const comments = htmlComments(withIcons);
  const floatingUiNotice = comments.find((text) => text.includes(floatingUi));
  const lucideNotice = comments.find((text) => text.includes(lucide));
  expect(floatingUiNotice).toContain("@floating-ui/core 1.7.3, @floating-ui/dom 1.7.4");
  expect(lucideNotice).toContain("lucide 1.17.0");
  // Each notice sits right before the library it covers.
  const lucideNoticeAt = withIcons.indexOf(lucideNotice!);
  expect(lucideNoticeAt).toBeLessThan(withIcons.indexOf("@license lucide"));
  expect(withIcons.indexOf(floatingUiNotice!)).toBeGreaterThan(
    withIcons.indexOf("@license lucide"),
  );
  expect(withIcons.indexOf(floatingUiNotice!)).toBeLessThan(
    withIcons.indexOf("/*! @floating-ui/core 1.7.3"),
  );

  const withoutIcons = skillExport('<div id="chart">bars</div>', false);
  expect(htmlComments(withoutIcons).some((text) => text.includes(floatingUi))).toBe(true);
  expect(withoutIcons).not.toContain("Lucide Icons and Contributors");
  expect(withoutIcons).not.toContain("Cole Bemis");
  expect(withoutIcons).not.toContain("@license lucide");
});

test("the chat document carries the same notices as the libraries it inlines", () => {
  const lucide = installedLicense("lucide");
  const floatingUi = installedLicense("@floating-ui/core");
  const plain = inlineHtmlDocument('<div id="chart">bars</div>');
  expect(htmlComments(plain).some((text) => text.includes(floatingUi))).toBe(true);
  expect(plain).not.toContain("Cole Bemis");
  const icons = inlineHtmlDocument('<i data-lucide="search"></i>');
  expect(htmlComments(icons).some((text) => text.includes(lucide))).toBe(true);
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

test("inline visuals listen for their own failures before the fragment runs", () => {
  const html = inlineHtmlDocument('<div id="chart"></div><script>d3.select("#chart")</script>');
  const reporter = html.indexOf("opengeni.preview.failed");
  expect(reporter).toBeGreaterThan(-1);
  expect(reporter).toBeLessThan(html.indexOf("</head>"));
  expect(reporter).toBeLessThan(html.indexOf('<div id="chart">'));
});

/** Runs the failure reporter against a stand-in page and records its reports. */
function runFailureReporter() {
  const html = inlineHtmlDocument("");
  const source = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((match) => match[1]!)
    .find((script) => script.includes("opengeni.preview.failed"))!;
  const listeners = new Map<string, (event: { type: string; target?: unknown }) => void>();
  const timers: Array<() => void> = [];
  let mutated = () => {};
  let observed: Record<string, boolean> = {};
  const page = { text: "", drawn: false };
  const window = {};
  // A stand-in for the page's script elements (`instanceof` checks it).
  const HTMLScriptElement = function HTMLScriptElement() {} as unknown as new () => object;
  const body = {
    get innerText() {
      return page.text;
    },
    querySelector: () => (page.drawn ? {} : null),
    querySelectorAll: () => [],
  };
  const document = { readyState: "loading", body, images: [] };
  const reports: boolean[] = [];
  new Function(
    "addEventListener",
    "document",
    "parent",
    "getComputedStyle",
    "MutationObserver",
    "setTimeout",
    "clearTimeout",
    "window",
    "HTMLScriptElement",
    source,
  )(
    (type: string, listener: (event: { type: string }) => void) => listeners.set(type, listener),
    document,
    { postMessage: (data: { failed: boolean }) => reports.push(data.failed) },
    () => ({}),
    class {
      constructor(callback: () => void) {
        mutated = callback;
      }
      observe(_target: unknown, options: Record<string, boolean>) {
        observed = options;
      }
    },
    (callback: () => void, delay: number) => (delay >= 12_000 ? 0 : timers.push(callback)),
    () => {},
    window,
    HTMLScriptElement,
  );
  return {
    reports,
    page,
    observed: () => observed,
    error: (target: unknown = window) => listeners.get("error")!({ type: "error", target }),
    scriptFailed: () => listeners.get("error")!({ type: "error", target: new HTMLScriptElement() }),
    load() {
      document.readyState = "complete";
      listeners.get("load")!({ type: "load" });
    },
    mutate() {
      mutated();
      for (const timer of timers.splice(0)) timer();
    },
  };
}

test("the failure reporter flags a blank failed visual, clears it once it draws, and ignores image errors", () => {
  const fine = runFailureReporter();
  fine.load();
  // Each document says where it stands once, so a re-created frame clears an
  // earlier failure.
  expect(fine.reports).toEqual([false]);
  // A broken image is not a failed visual.
  fine.error({ tagName: "IMG" });
  fine.mutate();
  expect(fine.reports).toEqual([false]);

  // The library script did not load, and the code using it threw.
  const broken = runFailureReporter();
  broken.scriptFailed();
  broken.error();
  broken.load();
  expect(broken.reports).toEqual([true]);
  // It drew something after all (a slow library arrived).
  broken.page.text = "Revenue";
  broken.mutate();
  expect(broken.reports).toEqual([true, false]);
  // A chart can also appear by restyling an element that was already there.
  expect(broken.observed()).toMatchObject({ subtree: true, childList: true, attributes: true });

  // A visual that errors but still shows something stays as it is.
  const partial = runFailureReporter();
  partial.page.drawn = true;
  partial.error();
  partial.load();
  expect(partial.reports).toEqual([false]);
});
