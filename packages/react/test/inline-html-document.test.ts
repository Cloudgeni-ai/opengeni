import { expect, test } from "bun:test";
import { inlineHtmlDocument } from "../src/components/artifacts/inline-html-document";
import { publishedHtmlArtifactDocument } from "../src/components/artifacts/published-html-artifact-frame";

test("inline visuals supply documented styles, controls and the optional SDK through the shared frame", () => {
  const html = inlineHtmlDocument(
    '<script src="/__opengeni/site-tools/client.js"></script><button class="btn">Hello</button>',
  );
  expect(html).toContain("--viz-series-1");
  expect(html).toContain('role="tablist"');
  expect(html).toContain("FloatingUIDOM");
  expect(html).toContain("lucide");
  expect(html).toContain("opengeni.preview.height");
  expect(publishedHtmlArtifactDocument(html, true)).toContain("createOpenGeniSiteClient");
});

test("inline visuals report their height before the helpers' CDN scripts, so slow helpers never hold the preview", () => {
  const html = inlineHtmlDocument('<div id="chart">bars</div>');
  const fragment = html.indexOf('<div id="chart">');
  const reporter = html.indexOf("opengeni.preview.height");
  const firstCdnScript = html.indexOf('<script src="https://unpkg.com/');
  expect(fragment).toBeGreaterThan(-1);
  expect(firstCdnScript).toBeGreaterThan(-1);
  expect(reporter).toBeGreaterThan(fragment);
  expect(reporter).toBeLessThan(firstCdnScript);
  expect(html.endsWith("</body></html>")).toBe(true);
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
