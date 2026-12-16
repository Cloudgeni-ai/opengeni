import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import tailwindcss from "@tailwindcss/postcss";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import postcss from "postcss";

/*
 * A Tailwind v4 host renders its own markup inside a root, with the same
 * utility vocabulary as the package (`inline-flex`, `hidden`, `content-[…]`).
 * With the precompiled compiled.css, two Tailwind builds share those class
 * names and the package's unlayered copy beats the host's layered one. With
 * the bridge, one build orders the host's utilities and the package's
 * together, so the host's own utilities keep winning on its own nodes, and
 * the package's nodes look the same as in the package's own bridge build.
 */

const packageRoot = join(import.meta.dir, "..");

/** The host entry the README documents, plus the host's own utilities. */
async function buildBridgeHostCss(hostClasses: readonly string[]): Promise<string> {
  const hostSource =
    hostClasses.length > 0 ? `@source inline(${JSON.stringify(hostClasses.join(" "))});` : "";
  const entry = `@import "tailwindcss";
@import "./index.css";
@import "./responsive.css";
@import "./app.css";
@source "../src";
${hostSource}
`;
  const result = await postcss([tailwindcss({ optimize: false })]).process(entry, {
    from: join(packageRoot, "styles/bridge-host.input.css"),
  });
  return result.css;
}

const hostClasses = [
  "before:content-['·']",
  "inline-flex",
  "data-[off]:hidden",
  "hidden",
  "group",
  "group-data-[collapsed]:hidden",
];

/** Package markup with the package's own classes, display utilities included. */
const packageMarkup = `
  <button class="inline-flex items-center gap-1.5 rounded-og-md px-2 text-og-menu" id="package-button">
    <span class="hidden sm:inline-flex" id="package-label">Label</span>
  </button>
  <div class="flex flex-col gap-2 border border-og-border bg-og-surface-1 shadow-lg" id="package-panel"></div>
  <div class="truncate text-og-fg-muted" id="package-muted">Muted</div>
  <div class="-translate-x-1/2 ring-2 ring-og-accent backdrop-blur" id="package-effects"></div>
  <input class="min-w-0 flex-1 bg-transparent" id="package-input" />
`;
const packageIds = [
  "package-button",
  "package-label",
  "package-panel",
  "package-muted",
  "package-effects",
  "package-input",
];
const properties = [
  "display",
  "gap",
  "padding-left",
  "border-top-width",
  "border-top-style",
  "border-top-color",
  "border-top-left-radius",
  "background-color",
  "box-shadow",
  "color",
  "font-family",
  "font-size",
  "line-height",
  "translate",
  "backdrop-filter",
  "overflow",
  "text-overflow",
  "min-width",
  "flex-grow",
];

describe("@opengeni/react Tailwind bridge in a Tailwind v4 host, in Chromium", () => {
  let browser: Browser;
  let packageBridge: string;
  let hostBridge: string;

  // Two full Tailwind builds of the package source, plus a browser launch.
  beforeAll(async () => {
    [packageBridge, hostBridge] = await Promise.all([
      buildBridgeHostCss([]),
      buildBridgeHostCss(hostClasses),
    ]);
    browser = await chromium.launch({ headless: true });
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
  });

  async function packageStyles(css: string): Promise<Record<string, Record<string, string>>> {
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
    try {
      await page.setContent(`<style>${css}</style><div class="og-root">${packageMarkup}</div>`);
      return await page.evaluate(
        ({ ids, props }) =>
          Object.fromEntries(
            ids.map((id) => {
              const computed = getComputedStyle(document.getElementById(id)!);
              return [
                id,
                Object.fromEntries(props.map((prop) => [prop, computed.getPropertyValue(prop)])),
              ];
            }),
          ),
        { ids: packageIds, props: properties },
      );
    } finally {
      await page.close();
    }
  }

  test("host utilities on host nodes inside a root win", async () => {
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
    try {
      await page.setContent(`
        <style>${hostBridge}</style>
        <div class="og-root">
          ${packageMarkup}
          <span class="before:content-['·']" id="host-dot"></span>
          <span class="inline-flex data-[off]:hidden" data-off id="host-variant-hidden"></span>
          <span class="inline-flex data-[off]:hidden" id="host-variant-shown"></span>
          <div class="hidden" id="host-hidden"></div>
          <div class="group" data-collapsed>
            <span class="inline-flex group-data-[collapsed]:hidden" id="host-group-hidden"></span>
          </div>
        </div>
      `);
      const styles = await page.evaluate(() => {
        const element = (id: string) => document.getElementById(id)!;
        return {
          dot: getComputedStyle(element("host-dot"), "::before").content,
          variantHidden: getComputedStyle(element("host-variant-hidden")).display,
          variantShown: getComputedStyle(element("host-variant-shown")).display,
          hidden: getComputedStyle(element("host-hidden")).display,
          groupHidden: getComputedStyle(element("host-group-hidden")).display,
        };
      });
      expect(styles).toEqual({
        dot: '"·"',
        variantHidden: "none",
        variantShown: "inline-flex",
        hidden: "none",
        groupHidden: "none",
      });
    } finally {
      await page.close();
    }
  });

  test("package nodes look the same as in the package's own bridge build", async () => {
    const [own, host] = await Promise.all([
      packageStyles(packageBridge),
      packageStyles(hostBridge),
    ]);
    expect(host).toEqual(own);
    expect(own["package-button"]!.display).toBe("inline-flex");
    // `sm:inline-flex` beat `hidden`; a flex item computes as `flex`.
    expect(own["package-label"]!.display).toBe("flex");
    expect(own["package-panel"]!["box-shadow"]).not.toBe("none");
    expect(own["package-effects"]!.translate).not.toBe("none");
  });
});
