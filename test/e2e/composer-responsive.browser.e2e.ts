import AxeBuilder from "@axe-core/playwright";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";

const repoRoot = new URL("../..", import.meta.url).pathname;

describe("container-responsive public composer demo", () => {
  let browser: Browser;
  let demo: StartedProcess;
  let baseUrl: string;

  beforeAll(async () => {
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const configuredChromium = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    const sandboxChromium = "/usr/local/bin/chromium";
    const executablePath =
      configuredChromium ?? (existsSync(sandboxChromium) ? sandboxChromium : undefined);
    browser = await chromium.launch(executablePath ? { executablePath } : undefined);
    demo = await startProcess(
      [
        "bun",
        "run",
        "vite",
        "dev",
        "demo",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--strictPort",
        "--force",
      ],
      {
        cwd: `${repoRoot}/packages/react`,
        ready: async () =>
          (
            await fetch(`${baseUrl}/composer-responsive.html`, {
              signal: AbortSignal.timeout(2_000),
            }).catch(() => null)
          )?.ok === true,
        timeoutMs: 45_000,
      },
    );
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([demo?.stop(), browser?.close()]);
  }, 30_000);

  test.each([
    { width: 390, status: "ready" },
    { width: 390, status: "uploading" },
    { width: 768, status: "ready" },
    { width: 768, status: "uploading" },
  ])(
    "adjacent attachment touch areas stay disjoint at $width px ($status)",
    async ({ width, status }) => {
      const context = await browser.newContext({
        viewport: { width: 1000, height: 1000 },
        hasTouch: true,
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      try {
        // Each tap starts with both real React-managed attachments present. Test
        // outside the visible 26px button, including the corners beside its neighbor.
        for (const [dx, dy] of [
          [-20, -20],
          [0, -20],
          [20, -20],
          [-20, 0],
          [20, 0],
          [-20, 20],
          [0, 20],
          [20, 20],
        ]) {
          await page.goto(
            `${baseUrl}/composer-responsive.html?width=${width}&attachments=${status}`,
            {
              waitUntil: "networkidle",
            },
          );
          const remove = page.getByRole("button", {
            name: "Remove e2e screenshot.png",
            exact: true,
          });
          const neighbor = page.getByRole("button", { name: "Remove neighbor.png", exact: true });
          await remove.waitFor();
          const target = await remove.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
            const hits = [-20, 0, 20].flatMap((y) =>
              [-20, 0, 20].map((x) => {
                const hit = document.elementFromPoint(center.x + x, center.y + y);
                return hit === element || (hit !== null && element.contains(hit));
              }),
            );
            const chip = element.parentElement!;
            return {
              center,
              hits,
              coarse: matchMedia("(pointer: coarse)").matches,
              chipTop: chip.getBoundingClientRect().top,
              neighborTop: chip.nextElementSibling!.getBoundingClientRect().top,
            };
          });
          expect(target.coarse).toBe(true);
          expect(target.hits).toEqual(Array(9).fill(true));
          expect(target.neighborTop > target.chipTop).toBe(width === 390);
          await page.touchscreen.tap(target.center.x + dx!, target.center.y + dy!);
          await remove.waitFor({ state: "detached" });
          expect(await neighbor.count()).toBe(1);
          expect(await page.getByRole("dialog").count()).toBe(0);
          expect(await page.getByRole("textbox").inputValue()).toBe(
            "A long prompt remains editable while the panel resizes.",
          );
          // The surviving neighbor still works with a keyboard.
          await neighbor.focus();
          await page.keyboard.press("Enter");
          await neighbor.waitFor({ state: "detached" });
        }
      } finally {
        await context.close();
      }
    },
    120_000,
  );

  test("attachment spacing remains compact for a fine pointer", async () => {
    const context = await browser.newContext({ viewport: { width: 1000, height: 1000 } });
    const page = await context.newPage();
    try {
      await page.goto(`${baseUrl}/composer-responsive.html?width=768&attachments=ready`, {
        waitUntil: "networkidle",
      });
      const remove = page.getByRole("button", { name: "Remove e2e screenshot.png", exact: true });
      await remove.waitFor();
      const geometry = await remove.evaluate((element) => ({
        coarse: matchMedia("(pointer: coarse)").matches,
        gap: getComputedStyle(element.parentElement!.parentElement!).gap,
      }));
      expect(geometry).toEqual({ coarse: false, gap: "6px" });
      await remove.click();
      expect(
        await page.getByRole("button", { name: "Remove neighbor.png", exact: true }).count(),
      ).toBe(1);
    } finally {
      await context.close();
    }
  });

  test.each([390, 1440])(
    "stock and opted-in model branding preserve credit/free truth at %spx",
    async (width) => {
      const context = await browser.newContext({
        viewport: { width, height: 1000 },
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      try {
        for (const theme of ["light", "dark"]) {
          for (const selected of ["credits", "free"]) {
            for (const branding of ["stock", "opengeni"]) {
              const query = new URLSearchParams({
                models: "deployment",
                selected,
                theme,
                width: String(width === 390 ? 390 : 768),
              });
              if (branding !== "stock") query.set("branding", branding);
              await page.goto(`${baseUrl}/composer-responsive.html?${query}`, {
                waitUntil: "networkidle",
              });
              const trigger = page.getByRole("button", { name: "Model and effort", exact: true });
              await trigger.waitFor();
              expect(
                await trigger
                  .getByRole("img", {
                    name: branding === "stock" ? "Models" : "Opengeni",
                    exact: true,
                  })
                  .count(),
              ).toBe(1);
              expect(
                await trigger
                  .locator(
                    branding === "stock"
                      ? ".lucide-sparkles"
                      : '[data-testid="opted-in-opengeni-mark"]',
                  )
                  .count(),
              ).toBe(1);
              await trigger.click();
              const menu = page.getByTestId("model-picker-menu");
              await menu.waitFor();
              expect(
                await menu
                  .locator(`section[aria-label="${branding === "stock" ? "Models" : "Opengeni"}"]`)
                  .count(),
              ).toBe(1);
              expect(
                await menu
                  .getByTestId("billing-class-icon-codex_subscription")
                  .locator('svg[viewBox="0 0 24 24"]')
                  .count(),
              ).toBe(1);
              expect(await menu.getByText("ChatGPT / Codex plan", { exact: true }).count()).toBe(1);
              expect(
                await menu
                  .getByTestId("model-picker-choice-deployment/free")
                  .getByText("Free", { exact: true })
                  .count(),
              ).toBe(1);
              expect(
                await menu
                  .getByTestId("model-picker-choice-deployment/credits")
                  .getByText("Free", { exact: true })
                  .count(),
              ).toBe(0);
              expect(
                await menu
                  .getByTestId(`model-picker-choice-deployment/${selected}`)
                  .getByLabel("Selected", { exact: true })
                  .count(),
              ).toBe(1);
              if (branding === "stock") expect(await menu.innerText()).not.toContain("Opengeni");
              expect(await page.locator('svg[viewBox="0 0 140 133"]').count()).toBe(0);
              expect(
                await page.evaluate(() => document.documentElement.scrollWidth),
              ).toBeLessThanOrEqual(width);
              const bounds = await page.locator(".og-model-policy-menu").boundingBox();
              expect(bounds!.x).toBeGreaterThanOrEqual(-1);
              expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width + 1);
              await page.keyboard.press("Escape");
              await page.locator(".og-model-policy-menu").waitFor({ state: "detached" });
              await page.waitForFunction(
                () => document.activeElement?.getAttribute("aria-label") === "Model and effort",
              );
              expect(await trigger.evaluate((element) => element === document.activeElement)).toBe(
                true,
              );
            }
          }
        }
      } finally {
        await context.close();
      }
    },
    60_000,
  );

  // Cold demo navigations and real accessibility scans need the same
  // explicit browser-test budget as the adjacent resize journey, not Bun's
  // default five seconds (baseline CI already measures this case near four).
  test("conversation paints a matched surface on light hosts in both themes", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      const colors: string[] = [];
      for (const theme of ["light", "dark", "auto"]) {
        const query = theme === "auto" ? "" : `?theme=${theme}`;
        await page.goto(`${baseUrl}/conversation-layout.html${query}`);
        const reply = page.getByText("Readable assistant reply in the selected theme.", {
          exact: true,
        });
        await reply.waitFor();
        const styles = await reply.evaluate((element) => {
          const conversation = element.closest("[data-og-conversation]")!;
          return {
            theme: conversation.closest("[data-og-theme]")?.getAttribute("data-og-theme"),
            foreground: getComputedStyle(element).color,
            background: getComputedStyle(conversation).backgroundColor,
          };
        });
        expect(styles.theme).toBe(theme === "auto" ? "light" : theme);
        expect(styles.background).not.toBe("rgba(0, 0, 0, 0)");
        expect(styles.foreground).not.toBe(styles.background);
        colors.push(styles.foreground);
        const accessibility = await new AxeBuilder({ page })
          .include(".og-markdown-body")
          .withRules(["color-contrast"])
          .analyze();
        expect(accessibility.violations).toEqual([]);
      }
      expect(colors[0]).not.toBe(colors[1]);
      expect(colors[2]).toBe(colors[0]);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("desktop measurement does not widen the document after a mobile resize", async () => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      reducedMotion: "reduce",
    });
    try {
      const page = await context.newPage();
      await page.goto(`${baseUrl}/composer-responsive.html?width=768`, {
        waitUntil: "networkidle",
      });
      const textarea = page.getByRole("textbox", { name: "Message the agent" });
      await textarea.fill("A multiline draft that creates a desktop measurement. ".repeat(30));
      await textarea.fill("Short draft");
      await page.setViewportSize({ width: 375, height: 812 });
      await page.waitForFunction(
        () =>
          (document.querySelector("[data-composer-panel]")?.getBoundingClientRect().width ??
            Infinity) <= innerWidth,
      );
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        375,
      );
      const shortHeight = await textarea.evaluate((node) => node.getBoundingClientRect().height);
      await textarea.fill("A multiline draft remains editable after resizing. ".repeat(30));
      await page.waitForFunction(
        (height) =>
          (document.querySelector("textarea")?.getBoundingClientRect().height ?? 0) > height,
        shortHeight,
      );
      expect(
        await textarea.evaluate((node) => node.getBoundingClientRect().height),
      ).toBeGreaterThan(shortHeight);
      await textarea.fill("Short again");
      await page.waitForFunction(
        (height) =>
          (document.querySelector("textarea")?.getBoundingClientRect().height ?? Infinity) <=
          height + 1,
        shortHeight,
      );
      expect(
        await textarea.evaluate((node) => node.getBoundingClientRect().height),
      ).toBeLessThanOrEqual(shortHeight + 1);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("a wide viewport follows the child panel across the full width matrix", async () => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/composer-responsive.html?width=320`, {
      waitUntil: "networkidle",
    });

    await page.evaluate(() => {
      (window as typeof window & { __composerRoot?: Element | null }).__composerRoot =
        document.querySelector(".og-composer");
    });

    for (const width of [280, 320, 360, 420, 640, 768]) {
      await page.getByRole("button", { name: `${width}px`, exact: true }).click();
      await page.waitForFunction(
        (expected) =>
          document.querySelector<HTMLElement>("[data-composer-panel]")?.dataset.panelWidth ===
            String(expected) &&
          Math.abs(
            (document.querySelector<HTMLElement>("[data-composer-panel]")?.getBoundingClientRect()
              .width ?? 0) - expected,
          ) <= 1,
        width,
      );
      const bounds = await page.locator("[data-composer-panel]").evaluate((panel) => ({
        panelWidth: panel.getBoundingClientRect().width,
        overflow: panel.scrollWidth - panel.clientWidth,
        rootOverflow:
          (panel.querySelector<HTMLElement>(".og-composer")?.scrollWidth ?? 0) -
          (panel.querySelector<HTMLElement>(".og-composer")?.clientWidth ?? 0),
      }));
      expect(Math.abs(bounds.panelWidth - width)).toBeLessThanOrEqual(1);
      expect(bounds.overflow).toBeLessThanOrEqual(1);
      expect(bounds.rootOverflow).toBeLessThanOrEqual(1);
    }

    expect(
      await page.evaluate(
        () =>
          (window as typeof window & { __composerRoot?: Element | null }).__composerRoot ===
          document.querySelector(".og-composer"),
      ),
    ).toBe(true);

    await selectWidth(page, 320);
    const narrow = await responsiveVisibility(page);
    expect(narrow.fullLabel).toBe("none");
    expect(narrow.shortLabel).not.toBe("none");
    expect(narrow.effort).toBe("none");
    expect(narrow.inputFontSize).toBe("16px");
    expect(narrow.modelHeight).toBe(32);
    expect(narrow.realtimePrimarySize).toBe(32);

    await openModelMenu(page);
    await assertPortalBoundToComposer(page, ".og-model-policy-menu");
    // Flat selection: search and thinking are reachable without a Back step.
    expect(await page.getByTestId("model-picker-back").count()).toBe(0);
    const search = page.getByRole("textbox", { name: "Search models or providers" });
    await search.fill("no-such-model");
    await page.getByText("No matching models. Try a model or provider name.").waitFor();
    await search.fill("codex");
    await page.getByRole("radio", { name: "High", exact: true }).click();
    expect(
      await page.getByRole("radio", { name: "High", exact: true }).getAttribute("aria-checked"),
    ).toBe("true");
    await search.focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect(await page.locator(".og-model-policy-menu").isVisible()).toBe(true);
    expect(await search.inputValue()).toBe("codex");
    expect(
      await page.getByRole("radio", { name: "High", exact: true }).getAttribute("aria-checked"),
    ).toBe("true");
    await page.keyboard.press("Escape");
    await page.locator(".og-model-policy-menu").waitFor({ state: "detached" });
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("aria-label") === "Model and effort",
    );
    expect(
      await page
        .getByRole("button", { name: "Model and effort" })
        .evaluate((button) => button === document.activeElement),
    ).toBe(true);
    await openModelMenu(page);
    expect(
      await page.getByRole("textbox", { name: "Search models or providers" }).inputValue(),
    ).toBe("");
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Choose voice model and options" }).click();
    await page.locator(".og-realtime-menu").waitFor();
    await assertPortalBoundToComposer(page, ".og-realtime-menu");
    await page.keyboard.press("Escape");

    const textarea = page.getByRole("textbox", { name: "Message the agent" });
    await textarea.fill("/");
    await page.getByRole("listbox", { name: "Slash commands" }).waitFor();
    expect(
      await page
        .locator(".og-command-description")
        .first()
        .evaluate((node) => getComputedStyle(node).display),
    ).toBe("none");
    await textarea.fill("A long prompt remains editable while the panel resizes.");
    await page.getByRole("listbox", { name: "Slash commands" }).waitFor({ state: "detached" });

    await page.getByRole("button", { name: /^Paused:/ }).click();
    const pausedLabels = await page
      .locator('[aria-label="Resume this workstream"]')
      .evaluate((button) => ({
        long: getComputedStyle(button.querySelector<HTMLElement>(".og-composer-resume-label-long")!)
          .display,
        short: getComputedStyle(
          button.querySelector<HTMLElement>(".og-composer-resume-label-short")!,
        ).display,
      }));
    expect(pausedLabels.long).toBe("none");
    expect(pausedLabels.short).not.toBe("none");

    await selectWidth(page, 768);
    const wide = await responsiveVisibility(page);
    expect(wide.fullLabel).not.toBe("none");
    expect(wide.shortLabel).toBe("none");
    expect(wide.effort).not.toBe("none");
    // The composer root is the measured container; host panel padding leaves
    // this 768px fixture just below the 48rem input-density threshold.
    expect(wide.inputFontSize).toBe("16px");

    expect(await page.getByRole("listbox", { name: "Slash commands" }).count()).toBe(0);
    const axe = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axe.violations).toEqual([]);
    await context.close();
  }, 90_000);

  test.each([1440, 390])(
    "model and effort changes keep the picker open at %spx until dismissed",
    async (width) => {
      const context = await browser.newContext({
        viewport: { width, height: 1000 },
        reducedMotion: "reduce",
      });
      try {
        const page = await context.newPage();
        await page.goto(
          `${baseUrl}/composer-responsive.html?width=${width === 1440 ? 768 : 320}&branding=host`,
        );
        await openModelMenu(page);
        const menu = page.getByTestId("model-picker-content");
        const choice = page.getByTestId("model-picker-choice-host/example");
        await choice.click();
        expect(await menu.isVisible()).toBe(true);
        expect(await choice.getByLabel("Selected").count()).toBe(1);
        const high = page.getByRole("radio", { name: "High", exact: true });
        await high.click();
        expect(await menu.isVisible()).toBe(true);
        expect(await high.getAttribute("aria-checked")).toBe("true");
        await choice.focus();
        await page.keyboard.press("Enter");
        expect(await menu.isVisible()).toBe(true);
        expect(await high.getAttribute("aria-checked")).toBe("true");

        // Outside interactions, Escape, and the trigger still dismiss normally.
        await page.getByRole("textbox", { name: "Message the agent" }).click();
        await menu.waitFor({ state: "detached" });
        await openModelMenu(page);
        expect(await high.getAttribute("aria-checked")).toBe("true");
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "detached" });
        await openModelMenu(page);
        await page.getByRole("button", { name: "Model and effort" }).click();
        await menu.waitFor({ state: "detached" });
      } finally {
        await context.close();
      }
    },
    30_000,
  );

  test("density/theme stay orthogonal and coarse pointers retain 44px targets", async () => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      hasTouch: true,
      isMobile: true,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    await page.goto(
      `${baseUrl}/composer-responsive.html?width=320&density=compact&theme=light&voice=active`,
      { waitUntil: "networkidle" },
    );

    const audit = await page.locator("[data-composer-panel]").evaluate((panel) => {
      const primary = panel.querySelector<HTMLElement>('[data-testid="realtime-primary-action"]')!;
      const picker = panel.querySelector<HTMLElement>('[aria-label="Model and effort"]')!;
      return {
        density: panel.getAttribute("data-og-density"),
        colorScheme: getComputedStyle(panel).colorScheme,
        overflow: panel.scrollWidth - panel.clientWidth,
        primary: Math.min(
          primary.getBoundingClientRect().width,
          primary.getBoundingClientRect().height,
        ),
        picker: picker.getBoundingClientRect().height,
        endCallName: primary.getAttribute("aria-label"),
        endCallWord: getComputedStyle(primary.querySelector(".og-realtime-end-label")!).display,
      };
    });
    expect(audit.density).toBe("compact");
    expect(audit.colorScheme).toBe("light");
    expect(audit.overflow).toBeLessThanOrEqual(1);
    expect(audit.primary).toBeGreaterThanOrEqual(44);
    expect(audit.picker).toBeGreaterThanOrEqual(44);
    // At 320px a live call keeps its red hang-up and name but not the word.
    expect(audit.endCallName).toBe("End call");
    expect(audit.endCallWord).toBe("none");

    // On a phone the mutes and the voice menu's arrow leave the word no room.
    await selectWidth(page, 390);
    expect(
      await page
        .locator(".og-realtime-end-label")
        .evaluate((label) => getComputedStyle(label).display),
    ).toBe("none");

    // A wider composer has room for the labelled End call.
    await selectWidth(page, 640);
    const roomy = await page.locator("[data-composer-panel]").evaluate((panel) => ({
      overflow: panel.scrollWidth - panel.clientWidth,
      endCallWord: getComputedStyle(panel.querySelector(".og-realtime-end-label")!).display,
    }));
    expect(roomy.overflow).toBeLessThanOrEqual(1);
    expect(roomy.endCallWord).not.toBe("none");
    await context.close();
  }, 60_000);

  test("a call's buttons never cover each other or leave the row, however long End call is", async () => {
    for (const [endCall, touch] of [
      ["End call", true],
      ["Terminer la conversation", true],
      ["Terminer la conversation", false],
    ] as const) {
      const context = await browser.newContext({
        viewport: { width: 1000, height: 700 },
        hasTouch: touch,
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      await page.goto(
        `${baseUrl}/composer-responsive.html?width=360&voice=active&branding=host&attachments=none&menu=context&endCall=${encodeURIComponent(endCall)}`,
        { waitUntil: "networkidle" },
      );
      for (const width of [360, 390, 430]) {
        await selectWidth(page, width);
        const row = await page.locator(".og-composer-footer").evaluate((footer) => {
          const box = footer.getBoundingClientRect();
          const buttons = [...footer.querySelectorAll("button")]
            .map((button) => button.getBoundingClientRect())
            .filter((button) => button.width > 0)
            .sort((a, b) => a.left - b.left);
          return {
            outside: Math.max(...buttons.map((button) => button.right - box.right)),
            overlap: Math.max(
              ...buttons.slice(1).map((button, index) => buttons[index]!.right - button.left),
            ),
            name: footer
              .querySelector('[data-testid="realtime-primary-action"]')!
              .getAttribute("aria-label"),
          };
        });
        const at = `${endCall}, ${touch ? "touch" : "mouse"}, ${width}px`;
        expect({ at, outside: row.outside > 1, overlap: row.overlap > 1 }).toEqual({
          at,
          outside: false,
          overlap: false,
        });
        expect(row.name).toBe(endCall);
      }
      await context.close();
    }
  }, 90_000);
});

async function selectWidth(page: Page, width: number): Promise<void> {
  await page.getByRole("button", { name: `${width}px`, exact: true }).click();
  await page.waitForFunction(
    (expected) =>
      document.querySelector<HTMLElement>("[data-composer-panel]")?.dataset.panelWidth ===
        String(expected) &&
      Math.abs(
        (document.querySelector<HTMLElement>("[data-composer-panel]")?.getBoundingClientRect()
          .width ?? 0) - expected,
      ) <= 1,
    width,
  );
}

async function responsiveVisibility(page: Page) {
  return page.locator(".og-composer").evaluate((root) => {
    const display = (selector: string) =>
      getComputedStyle(root.querySelector<HTMLElement>(selector)!).display;
    const rect = (selector: string) =>
      root.querySelector<HTMLElement>(selector)!.getBoundingClientRect();
    return {
      fullLabel: display(".og-model-policy-label-full"),
      shortLabel: display(".og-model-policy-label-short"),
      effort: display(".og-model-policy-effort"),
      inputFontSize: getComputedStyle(root.querySelector(".og-composer-input")!).fontSize,
      modelHeight: rect(".og-model-policy-trigger").height,
      realtimePrimarySize: Math.min(
        rect('[data-testid="realtime-primary-action"]').width,
        rect('[data-testid="realtime-primary-action"]').height,
      ),
    };
  });
}

async function openModelMenu(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Model and effort" }).click();
  await page.locator(".og-model-policy-menu").waitFor();
}

async function assertPortalBoundToComposer(page: Page, selector: string): Promise<void> {
  const audit = await page.locator(selector).evaluate((menu) => {
    const root = document.querySelector<HTMLElement>(".og-composer")!;
    const sourceWidth = Number.parseFloat(
      menu.style.getPropertyValue("--og-portal-source-inline-size"),
    );
    return {
      menuWidth: menu.getBoundingClientRect().width,
      rootWidth: root.getBoundingClientRect().width,
      sourceWidth,
    };
  });
  expect(Math.abs(audit.sourceWidth - audit.rootWidth)).toBeLessThanOrEqual(1);
  expect(audit.menuWidth).toBeLessThanOrEqual(audit.rootWidth - 15);
}
