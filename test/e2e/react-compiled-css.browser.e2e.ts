import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright";

const compiledCss = await readFile(
  new URL("../../packages/react/styles/compiled.css", import.meta.url),
  "utf8",
);
// The bridge's own token and session-app sheets, as a host's Tailwind build
// emits them around its utilities.
const bridgeTokenCss = (
  await Promise.all(
    ["tokens.css", "effective-tokens.css", "session-app.css"].map((file) =>
      readFile(new URL(`../../packages/react/styles/${file}`, import.meta.url), "utf8"),
    ),
  )
).join("\n");

describe("@opengeni/react compiled CSS in Chromium", () => {
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
    await page.setContent(`
      <style>${compiledCss}</style>
      <div class="og-root" id="standalone">
        <div class="-translate-x-1/2" id="transform"></div>
        <div class="-translate-x-1/2" id="transform-parent">
          <div id="transform-child"></div>
        </div>
        <div class="shadow-og-tw-lg" id="shadow"></div>
        <div class="ring-2 ring-og-accent" id="ring"></div>
        <div class="backdrop-blur" id="blur"></div>
        <div class="border border-og-border" id="border"></div>
        <div class="bg-og-bg text-og-menu" id="defaults"></div>
      </div>
      <div style="--og-color-bg: rgb(1, 2, 3); --og-font-size-menu: 22px">
        <div class="og-root bg-og-bg text-og-menu" id="host-themed"></div>
      </div>
      <div data-og-theme="light" style="--og-color-bg: rgb(4, 5, 6); --og-color-accent-soft: rgb(11, 12, 13)">
        <div class="og-root bg-og-bg" id="ancestor-theme-override"></div>
        <div class="og-root bg-og-accent-soft" id="ancestor-derived-override"></div>
      </div>
      <div data-og-density="compact" style="--og-font-size-menu: 23px">
        <div class="og-root text-og-menu" id="ancestor-density-override"></div>
      </div>
      <div class="og-root bg-og-bg" data-og-theme="light" id="root-theme-override" style="--og-color-bg: rgb(7, 8, 9)"></div>
      <div class="og-root text-og-menu" data-og-density="compact" id="root-density-override" style="--og-font-size-menu: 24px"></div>
      <div
        class="og-root"
        id="derived-root"
        style="--og-color-accent: rgb(10, 20, 30); --og-radius-lg: 17px; --og-motion-inspect-scale: 1; --og-color-surface-2: rgb(40, 50, 60)"
      >
        <div class="bg-og-accent-soft" id="derived-accent"></div>
        <div class="animate-og-enter" id="derived-motion"></div>
        <div
          id="derived-chrome"
          style="border-radius: var(--_og-session-chrome-radius); background: var(--_og-session-chrome-surface)"
        ></div>
      </div>
      <div
        class="og-root og-composer"
        data-og-responsive-basis="container"
        id="compact-composer"
        style="width: 395px"
      >
        <button class="og-root og-model-policy-trigger" id="compact-model-trigger">
          <span class="og-model-policy-label-full">Full model label</span>
          <span class="og-model-policy-label-short">Short label</span>
          <span class="og-model-policy-effort">High</span>
        </button>
        <div class="og-realtime-control" data-model-menu="split-desktop">
          <button class="og-realtime-primary rounded-og-md" id="compact-realtime-primary"></button>
          <button class="og-realtime-model-trigger" id="compact-realtime-trigger"></button>
        </div>
      </div>
      <div
        class="og-root og-composer"
        data-og-responsive-basis="container"
        id="wide-composer"
        style="width: 800px"
      >
        <button class="og-root og-model-policy-trigger" id="wide-model-trigger">
          <span class="og-model-policy-label-full">Full model label</span>
          <span class="og-model-policy-label-short">Short label</span>
          <span class="og-model-policy-effort">High</span>
        </button>
        <div class="og-realtime-control" data-model-menu="split-desktop">
          <button class="og-realtime-primary rounded-og-md" id="wide-realtime-primary"></button>
          <button class="og-realtime-model-trigger" id="wide-realtime-trigger"></button>
        </div>
        <div class="og-realtime-control" data-model-menu="context">
          <button class="og-realtime-primary" data-ends-call id="wide-end-call">End call</button>
        </div>
      </div>
      <div class="og-root">
        <div class="og-composer" data-og-responsive-basis="container" style="width: 395px">
          <div class="og-composer-footer flex" data-footer-realtime-attention id="call-footer">
            <div class="og-composer-actions ml-auto flex">
              <div
                class="og-realtime-control inline-flex"
                data-model-menu="split-desktop"
                data-call-open
                id="call-capsule"
              >
                <span data-realtime-attention id="call-words">Reconnecting…</span>
                <button class="og-realtime-primary rounded-full" data-ends-call id="compact-end-call">
                  End call
                </button>
              </div>
              <button id="call-send" style="width: 44px">Send</button>
            </div>
          </div>
        </div>
      </div>
      <div class="og-root">
        <div
          class="og-composer"
          data-og-responsive-basis="container"
          id="notice-composer"
          style="width: 395px"
        >
          <div class="og-composer-footer flex" data-footer-realtime-attention>
            <div class="og-composer-actions ml-auto flex">
              <div
                class="og-realtime-control inline-flex"
                data-model-menu="split"
                data-call-open
                data-live-notice="sound"
                id="notice-control"
              >
                <div class="og-realtime-mutes inline-flex">
                  <div class="inline-flex">
                    <button id="notice-mute-microphone">Mute</button>
                    <button id="notice-mute-output">Silence</button>
                  </div>
                </div>
                <span data-realtime-attention>No sound from your microphone</span>
                <button class="og-realtime-primary rounded-full" data-ends-call id="notice-end-call">
                  <span class="og-realtime-end-label" id="notice-end-label">End call</span>
                </button>
                <button class="og-realtime-model-trigger" id="notice-arrow"></button>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div class="border backdrop-blur shadow-og-tw-lg" id="outside"></div>
    `);
  });

  afterAll(async () => {
    await browser?.close();
  });

  test.each([
    { hasTouch: true, expectedGap: "10px" },
    { hasTouch: false, expectedGap: "6px" },
  ])(
    "attachment gap uses the published CSS for touch=$hasTouch",
    async ({ hasTouch, expectedGap }) => {
      const context = await browser.newContext({ hasTouch });
      const gapPage = await context.newPage();
      try {
        await gapPage.setContent(`
        <style>${compiledCss}</style>
        <div class="og-root">
          <div id="attachments" class="flex flex-wrap gap-1.5 pointer-coarse:gap-2.5"></div>
        </div>
        <div id="outside" class="flex flex-wrap gap-1.5 pointer-coarse:gap-2.5"></div>
      `);
        const styles = await gapPage.evaluate(() => ({
          coarse: matchMedia("(pointer: coarse)").matches,
          inside: getComputedStyle(document.getElementById("attachments")!).gap,
          outside: getComputedStyle(document.getElementById("outside")!).gap,
        }));
        expect(styles.coarse).toBe(hasTouch);
        expect(styles.inside).toBe(expectedGap);
        expect(styles.outside).toBe("normal");
      } finally {
        await context.close();
      }
    },
  );

  // A Tailwind v4 host declares `properties` as its lowest layer and puts its
  // utilities in `utilities`; host content rendered inside a root keeps them.
  const layeredHostCss = `
    @layer properties;
    @layer theme, base, components, utilities;
    @layer utilities {
      .host-dot::before {
        --tw-content: "·";
        content: var(--tw-content);
      }
      .host-shadow {
        --tw-shadow: 0 0 0 3px rgb(1, 2, 3);
        box-shadow: var(--tw-shadow);
      }
    }
  `;
  test.each([
    { order: "host stylesheet first", sheets: [layeredHostCss, compiledCss] },
    { order: "package stylesheet first", sheets: [compiledCss, layeredHostCss] },
  ])("host utilities on host content inside a root win with the $order", async ({ sheets }) => {
    const hostPage = await browser.newPage();
    try {
      await hostPage.setContent(`
        ${sheets.map((sheet) => `<style>${sheet}</style>`).join("\n")}
        <div class="og-root">
          <span class="host-dot" id="host-dot"></span>
          <div class="host-shadow" id="host-shadow"></div>
          <div class="shadow-og-tw-lg" id="package-shadow"></div>
          <span id="plain"></span>
        </div>
      `);
      const styles = await hostPage.evaluate(() => {
        const element = (id: string) => document.getElementById(id)!;
        return {
          dot: getComputedStyle(element("host-dot"), "::before").content,
          hostShadow: getComputedStyle(element("host-shadow")).boxShadow,
          packageShadow: getComputedStyle(element("package-shadow")).boxShadow,
          plainContent: getComputedStyle(element("plain"), "::before")
            .getPropertyValue("--tw-content")
            .trim(),
        };
      });
      expect(styles.dot).toBe('"·"');
      expect(styles.hostShadow).toBe("rgb(1, 2, 3) 0px 0px 0px 3px");
      expect(styles.packageShadow).not.toBe("none");
      expect(styles.plainContent).toBe('""');
    } finally {
      await hostPage.close();
    }
  });

  test("transform, shadow, ring, blur, and border utilities keep valid computed styles", async () => {
    const styles = await page.evaluate(() => {
      const computed = (id: string) => getComputedStyle(document.getElementById(id)!);
      return {
        transform: computed("transform").translate,
        childTranslateVariable: computed("transform-child").getPropertyValue("--tw-translate-x"),
        shadow: computed("shadow").boxShadow,
        ring: computed("ring").boxShadow,
        blur: computed("blur").backdropFilter,
        borderStyle: computed("border").borderTopStyle,
        borderWidth: computed("border").borderTopWidth,
      };
    });

    expect(styles.transform).not.toBe("none");
    expect(styles.childTranslateVariable.trim()).toBe("0");
    expect(styles.shadow).not.toBe("none");
    expect(styles.ring).not.toBe("none");
    expect(styles.blur).toContain("blur(8px)");
    expect(styles.borderStyle).toBe("solid");
    expect(styles.borderWidth).toBe("1px");
  });

  test("package defaults apply while inherited host tokens remain authoritative", async () => {
    const styles = await page.evaluate(() => {
      const defaults = getComputedStyle(document.getElementById("defaults")!);
      const themed = getComputedStyle(document.getElementById("host-themed")!);
      const outside = getComputedStyle(document.getElementById("outside")!);
      return {
        defaultBackground: defaults.backgroundColor,
        defaultFontSize: defaults.fontSize,
        defaultToken: defaults.getPropertyValue("--og-color-bg"),
        themedBackground: themed.backgroundColor,
        themedFontSize: themed.fontSize,
        ancestorTheme: getComputedStyle(document.getElementById("ancestor-theme-override")!)
          .backgroundColor,
        ancestorThemeColorScheme: getComputedStyle(
          document.getElementById("ancestor-theme-override")!,
        ).colorScheme,
        ancestorDerived: getComputedStyle(document.getElementById("ancestor-derived-override")!)
          .backgroundColor,
        ancestorDensity: getComputedStyle(document.getElementById("ancestor-density-override")!)
          .fontSize,
        rootTheme: getComputedStyle(document.getElementById("root-theme-override")!)
          .backgroundColor,
        rootDensity: getComputedStyle(document.getElementById("root-density-override")!).fontSize,
        outsideBorder: outside.borderTopWidth,
        outsideFilter: outside.backdropFilter,
        outsideShadow: outside.boxShadow,
      };
    });

    expect(styles.defaultToken.trim()).toBe("#141414");
    expect(styles.defaultBackground).not.toBe("rgba(0, 0, 0, 0)");
    expect(styles.defaultFontSize).toBe("14px");
    expect(styles.themedBackground).toBe("rgb(1, 2, 3)");
    expect(styles.themedFontSize).toBe("22px");
    expect(styles.ancestorTheme).toBe("rgb(4, 5, 6)");
    expect(styles.ancestorThemeColorScheme).toBe("light");
    expect(styles.ancestorDerived).toBe("rgb(11, 12, 13)");
    expect(styles.ancestorDensity).toBe("23px");
    expect(styles.rootTheme).toBe("rgb(7, 8, 9)");
    expect(styles.rootDensity).toBe("24px");
    expect(styles.outsideBorder).toBe("0px");
    expect(styles.outsideFilter).toBe("none");
    expect(styles.outsideShadow).toBe("none");
  });

  test("accent, radius, motion, and surface derivations stay live", async () => {
    const readDerived = () =>
      page.evaluate(() => {
        const accent = getComputedStyle(document.getElementById("derived-accent")!);
        const motion = getComputedStyle(document.getElementById("derived-motion")!);
        const chrome = getComputedStyle(document.getElementById("derived-chrome")!);
        return {
          accent: accent.backgroundColor,
          radius: chrome.borderRadius,
          motion: motion.animationDuration,
          surface: chrome.backgroundColor,
        };
      });

    const before = await readDerived();
    await page.evaluate(() => {
      const root = document.getElementById("derived-root")!;
      root.style.setProperty("--og-color-accent", "rgb(100, 110, 120)");
      root.style.setProperty("--og-radius-lg", "31px");
      root.style.setProperty("--og-motion-inspect-scale", "2");
      root.style.setProperty("--og-color-surface-2", "rgb(130, 140, 150)");
    });
    const after = await readDerived();

    expect(after.accent).not.toBe(before.accent);
    expect(after.radius).toBe("31px");
    expect(after.motion).toBe("0.36s");
    expect(after.surface).not.toBe(before.surface);
  });

  test("container-responsive model labels survive nested standalone roots", async () => {
    const styles = await page.evaluate(() => {
      const display = (rootId: string, selector: string) =>
        getComputedStyle(document.querySelector(`#${rootId} ${selector}`)!).display;
      return {
        compactFull: display("compact-composer", ".og-model-policy-label-full"),
        compactShort: display("compact-composer", ".og-model-policy-label-short"),
        compactEffort: display("compact-composer", ".og-model-policy-effort"),
        wideFull: display("wide-composer", ".og-model-policy-label-full"),
        wideShort: display("wide-composer", ".og-model-policy-label-short"),
        wideEffort: display("wide-composer", ".og-model-policy-effort"),
      };
    });

    expect(styles.compactFull).toBe("none");
    expect(styles.compactShort).not.toBe("none");
    expect(styles.compactEffort).toBe("none");
    expect(styles.wideFull).not.toBe("none");
    expect(styles.wideShort).toBe("none");
    expect(styles.wideEffort).not.toBe("none");
  });

  test("desktop-only realtime menus collapse with their composer container", async () => {
    const styles = await page.evaluate(() => {
      const computed = (id: string) => getComputedStyle(document.getElementById(id)!);
      return {
        compactTrigger: computed("compact-realtime-trigger").display,
        compactPrimaryRightRadius: computed("compact-realtime-primary").borderTopRightRadius,
        wideTrigger: computed("wide-realtime-trigger").display,
        widePrimaryRightRadius: computed("wide-realtime-primary").borderTopRightRadius,
      };
    });

    expect(styles.compactTrigger).toBe("none");
    expect(styles.compactPrimaryRightRadius).not.toBe("0px");
    expect(styles.wideTrigger).toBe("inline-flex");
    expect(styles.widePrimaryRightRadius).toBe("0px");
  });

  test("the labelled End call keeps its own width in a container composer", async () => {
    const widths = await page.evaluate(() => ({
      voice: document.getElementById("wide-realtime-primary")!.getBoundingClientRect().width,
      endCall: getComputedStyle(document.getElementById("wide-end-call")!).width,
    }));
    expect(widths.voice).toBe(32);
    expect(widths.endCall).not.toBe("32px");
  });

  test("in a wide composer the voice button is square only where an arrow follows it", async () => {
    const radius = await page.evaluate(() => {
      const primary = document.getElementById("wide-realtime-primary")!;
      const arrow = document.getElementById("wide-realtime-trigger")!;
      const read = () => Number.parseFloat(getComputedStyle(primary).borderTopRightRadius);
      const besideArrow = read();
      arrow.remove();
      const alone = read();
      primary.after(arrow);
      return { alone, besideArrow };
    });
    expect(radius.alone).toBeGreaterThan(0);
    expect(radius.besideArrow).toBe(0);
  });

  test("in a narrow composer a call that says what is wrong gives the words room", async () => {
    const shown = await page.evaluate(() => {
      const composer = document.getElementById("notice-composer")!;
      const control = document.getElementById("notice-control")!;
      const footer = composer.querySelector(".og-composer-footer")!;
      const read = (width: number, notice: string | null, longEndLabel = false) => {
        composer.style.width = `${width}px`;
        footer.toggleAttribute("data-footer-realtime-attention", notice !== null);
        control.toggleAttribute("data-live-notice", notice !== null);
        if (notice !== null) control.setAttribute("data-live-notice", notice);
        control.toggleAttribute("data-long-end-label", longEndLabel);
        return ["mute-microphone", "mute-output", "end-call", "end-label", "arrow"].filter(
          (id) => document.getElementById(`notice-${id}`)!.getClientRects().length > 0,
        );
      };
      return {
        phone: read(395, "sound"),
        longEndLabel: read(395, "sound", true),
        camera: read(395, "camera"),
        narrow: read(300, "sound"),
        narrowMenuOpen: (() => {
          control.setAttribute("data-voice-menu-open", "");
          const visible = read(300, "sound");
          control.removeAttribute("data-voice-menu-open");
          return visible;
        })(),
        narrowCamera: read(300, "camera"),
        besideModelName: read(700, "sound", true),
        belowWide: read(880, "camera", true),
        wide: read(900, "camera", true),
        ordinary: read(395, null),
        ordinaryLongEndLabel: read(395, null, true),
        ordinaryWideLongEndLabel: read(700, null, true),
      };
    });
    expect(shown).toEqual({
      phone: ["mute-microphone", "end-call"],
      longEndLabel: ["mute-microphone", "end-call"],
      camera: ["mute-microphone", "end-call"],
      narrow: ["mute-microphone", "end-call"],
      // The menu hangs from its arrow.
      narrowMenuOpen: ["mute-microphone", "end-call", "arrow"],
      narrowCamera: ["mute-microphone", "end-call"],
      // The model's name takes the room there.
      besideModelName: ["mute-microphone", "end-call", "arrow"],
      belowWide: ["mute-microphone", "end-call", "arrow"],
      wide: ["mute-microphone", "mute-output", "end-call", "end-label", "arrow"],
      // A long "End call" keeps its icon in a call with nothing to say too.
      ordinary: ["mute-microphone", "mute-output", "end-call", "end-label", "arrow"],
      ordinaryLongEndLabel: ["mute-microphone", "mute-output", "end-call", "arrow"],
      ordinaryWideLongEndLabel: [
        "mute-microphone",
        "mute-output",
        "end-call",
        "end-label",
        "arrow",
      ],
    });
  });

  test("in a narrow composer a call's round capsule is as wide as what it holds", async () => {
    const call = await page.evaluate(() => {
      const box = (id: string) => document.getElementById(id)!.getBoundingClientRect();
      const end = document.getElementById("compact-end-call")!;
      return {
        footer: box("call-footer").width,
        capsule: box("call-capsule").width,
        held: box("call-words").width + box("compact-end-call").width,
        beforeSend: box("call-send").left - box("call-capsule").right,
        halfHeight: end.offsetHeight / 2,
        radius: Number.parseFloat(getComputedStyle(end).borderTopRightRadius),
      };
    });
    expect(call.capsule).toBeCloseTo(call.held, 0);
    expect(call.capsule).toBeLessThan(call.footer - 100);
    // Beside Send, with the empty room before it.
    expect(call.beforeSend).toBeLessThan(10);
    expect(call.radius).toBeGreaterThanOrEqual(call.halfHeight);
  });
});

describe("@opengeni/react root mount cost in Chromium", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser.close();
  });

  /** Elements Chromium restyles (UpdateLayoutTree) while running `action`. */
  async function restyledElements(page: Page, action: () => Promise<void>): Promise<number> {
    const client = await page.context().newCDPSession(page);
    const events: { name: string; args?: { elementCount?: number } }[] = [];
    client.on("Tracing.dataCollected", (payload: { value: typeof events }) => {
      events.push(...payload.value);
    });
    const complete = new Promise<void>((resolve) => {
      client.once("Tracing.tracingComplete", () => resolve());
    });
    await page.evaluate(() => document.body.offsetHeight);
    await client.send("Tracing.start", {
      categories: "devtools.timeline,disabled-by-default-devtools.timeline",
      transferMode: "ReportEvents",
    });
    await action();
    await client.send("Tracing.end");
    await complete;
    await client.detach();
    return events
      .filter((event) => event.name === "UpdateLayoutTree")
      .reduce((sum, event) => sum + (event.args?.elementCount ?? 0), 0);
  }

  // A theme context on <html> used to be matched as `:has(.og-root)`, so the
  // first root mounting (and the last unmounting) restyled every element of
  // the host page. Mounting a root must restyle only that root.
  for (const [sheet, css] of [
    ["compiled.css", compiledCss],
    ["the bridge", bridgeTokenCss],
  ] as const) {
    for (const context of [
      'data-og-theme="light"',
      'data-og-theme="dark"',
      'class="og-light"',
      'data-og-density="compact"',
    ]) {
      test(`${sheet}: mounting a root under <html ${context}> restyles only the root`, async () => {
        const page = await browser.newPage();
        try {
          const hostItems = Array.from(
            { length: 400 },
            (_, index) => `<li><a href="#">Item ${index}</a> <span>meta</span></li>`,
          ).join("");
          await page.setContent(
            `<!doctype html><html ${context}><head><style>${css}</style></head>` +
              `<body><ul>${hostItems}</ul><div id="mount"></div></body></html>`,
          );
          const hostElements = await page.evaluate(() => document.querySelectorAll("*").length);
          const rootElements = 31;
          const mount = await restyledElements(page, async () => {
            await page.evaluate(() => {
              const root = document.createElement("div");
              root.className = "og-root bg-og-bg text-og-fg";
              root.innerHTML = Array.from(
                { length: 15 },
                () => '<p class="flex gap-2"><span class="text-og-chart-1">x</span></p>',
              ).join("");
              document.getElementById("mount")!.append(root);
              void document.body.offsetHeight;
            });
          });
          const styles = await page.evaluate(() => {
            const root = document.querySelector<HTMLElement>("#mount > .og-root")!;
            return {
              rootElements: root.querySelectorAll("*").length + 1,
              pageScheme: getComputedStyle(document.documentElement).colorScheme,
              rootScheme: getComputedStyle(root).colorScheme,
              rootBackground: getComputedStyle(root).getPropertyValue("--og-color-bg").trim(),
            };
          });
          const unmount = await restyledElements(page, async () => {
            await page.evaluate(() => {
              document.getElementById("mount")!.replaceChildren();
              void document.body.offsetHeight;
            });
          });

          expect(hostElements).toBeGreaterThan(1_000);
          expect(styles.rootElements).toBe(rootElements);
          // Chromium may visit the new subtree in more than one pass.
          expect(mount).toBeGreaterThanOrEqual(rootElements);
          expect(mount).toBeLessThanOrEqual(2 * rootElements);
          expect(unmount).toBeLessThanOrEqual(rootElements);
          // The context themes the root; compiled.css never sets the host
          // page's own scheme.
          if (sheet === "compiled.css") expect(styles.pageScheme).toBe("normal");
          expect(styles.rootScheme).toBe(context.includes("light") ? "light" : "dark");
          expect(styles.rootBackground).toBe(context.includes("light") ? "#f7f7f7" : "#141414");
        } finally {
          await page.close();
        }
      });
    }
  }
});
