import AxeBuilder from "@axe-core/playwright";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { chromium, type Browser, type Locator, type Page, type Request } from "playwright";
import {
  BUILT_WEB_PREVIEW_TIMEOUT_MS,
  startBuiltReactDemo,
  type BuiltWebPreview,
} from "./built-web-preview";

const evidenceDirectory =
  process.env.OPENGENI_REACT_DEMO_MOBILE_EVIDENCE_DIR ?? "/tmp/opengeni-react-demo-mobile-evidence";

const VIEWPORTS = [
  { name: "320", width: 320, height: 700, compact: true },
  { name: "360", width: 360, height: 800, compact: true },
  { name: "375", width: 375, height: 812, compact: true },
  { name: "390", width: 390, height: 844, compact: true },
  { name: "430", width: 430, height: 932, compact: true },
  { name: "768", width: 768, height: 1024, compact: true },
  { name: "1024", width: 1024, height: 768, compact: false },
  { name: "1440", width: 1440, height: 1000, compact: false },
] as const;

describe("public React demo mobile product acceptance", () => {
  let browser: Browser;
  let demo: BuiltWebPreview | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    await mkdir(evidenceDirectory, { recursive: true });
    const configuredChromium = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    const sandboxChromium = "/usr/local/bin/chromium";
    const executablePath =
      configuredChromium ?? (existsSync(sandboxChromium) ? sandboxChromium : undefined);
    browser = await chromium.launch(executablePath ? { executablePath } : undefined);
    demo = await startBuiltReactDemo();
    baseUrl = demo.url;
  }, BUILT_WEB_PREVIEW_TIMEOUT_MS);

  afterAll(async () => {
    await Promise.allSettled([demo?.stop(), browser?.close()]);
  }, 30_000);

  test("session-first information architecture stays bounded and accessible at every supported width", async () => {
    for (const viewport of VIEWPORTS) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        hasTouch: viewport.compact,
        isMobile: viewport.width <= 430,
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      const failures = observePageFailures(page);
      await openHeldDemo(page, baseUrl);
      await page.getByRole("heading", { name: "Opengeni React demo" }).waitFor();
      await page.getByRole("heading", { name: "Staging operations" }).waitFor();

      expect(await page.title()).toBe("Opengeni React demo — durable agent sessions");
      expect(await page.locator('meta[name="viewport"]').getAttribute("content")).toContain(
        "viewport-fit=cover",
      );
      await expectNoHorizontalOverflow(page);
      expect(
        await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches),
      ).toBe(true);

      if (viewport.compact) {
        const navigation = page.getByRole("navigation", { name: "Demo views" });
        expect(await navigation.getByRole("button").count()).toBe(4);
        expect(await visibleWorkspaceDialog(page).count()).toBe(0);
        await expectCriticalTouchTargets(page);

        await navigation.getByRole("button", { name: "Fleet", exact: true }).click();
        await page.getByRole("heading", { name: "Fleet", exact: true }).waitFor();
        expect(new URL(page.url()).hash).toBe("#fleet");

        await navigation.getByRole("button", { name: "Automations", exact: true }).click();
        await page.getByRole("heading", { name: "Automations" }).waitFor();
        expect(new URL(page.url()).hash).toBe("#schedules");

        await navigation.getByRole("button", { name: "Workspace", exact: true }).click();
        await visibleWorkspaceDialog(page).waitFor();
        expect(
          await page.getByRole("tab", { name: "Files", exact: true }).getAttribute("aria-selected"),
        ).toBe("true");
        await page.getByRole("button", { name: "Hide workspace" }).click();
        await visibleWorkspaceDialog(page).waitFor({ state: "hidden" });
      } else {
        expect(await page.getByRole("navigation", { name: "Demo views" }).count()).toBe(0);
        expect(await page.getByRole("heading", { name: "Fleet", exact: true }).count()).toBe(1);
        expect(await page.getByRole("heading", { name: "Automations" }).count()).toBe(1);
        expect(await page.locator("[data-workspace-surface]").count()).toBeGreaterThan(0);
      }

      await expectAxeClean(page);
      await capture(page, `${viewport.name}-responsive.png`);
      expect(failures).toEqual([]);
      await context.close();
    }
  }, 150_000);

  test("phone interaction preserves session state, confirmations, focus, browser history, orientation, and offline-after-load use", async () => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const failures = observePageFailures(page);
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "Staging operations" }).waitFor();

    const root = page.locator(".og-root").first();
    await page.getByRole("button", { name: "Use light theme" }).click();
    expect(await root.getAttribute("data-og-theme")).toBe("light");

    const model = page.getByRole("button", { name: "Model", exact: true });
    expect(await model.getAttribute("aria-description")).not.toContain("GLM 5.2");
    await model.click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: /GLM 5\.2/ })
      .click();
    await page.waitForFunction(() =>
      document
        .querySelector('button[aria-label="Model"]')
        ?.getAttribute("aria-description")
        ?.includes("GLM 5.2"),
    );

    const textbox = page.getByRole("textbox", { name: "Message the agent" });
    const submittedPrompt = "Summarize the rollout risk in one sentence.";
    await textbox.fill(submittedPrompt);
    await page.getByRole("button", { name: "Send message" }).click();
    await page
      .locator('[id^="og-user-message-"]')
      .getByText(submittedPrompt, { exact: true })
      .waitFor({ timeout: 15_000 });
    // The demo answers only once its opening script has played to the end (about 20 seconds).
    await waitForBodyText(page, 'Got it — "Summarize the rollout risk', 45_000);
    expect(await textbox.inputValue()).toBe("");
    expect(await page.getByRole("button", { name: "Send message" }).isDisabled()).toBe(true);
    await capture(page, "390-after-send.png");

    const keyboardPrompt = "Confirm the keyboard send clears this draft.";
    await textbox.fill(keyboardPrompt);
    await textbox.press("Enter");
    await page
      .locator('[id^="og-user-message-"]')
      .getByText(keyboardPrompt, { exact: true })
      .waitFor({ timeout: 15_000 });
    expect(await textbox.inputValue()).toBe("");
    expect(await page.getByRole("button", { name: "Send message" }).isDisabled()).toBe(true);

    await openClearConfirmation(page, textbox);
    await page.getByRole("button", { name: "Cancel" }).click();
    expect(await page.getByRole("button", { name: "Run /clear" }).count()).toBe(0);
    await openClearConfirmation(page, textbox);
    await page.getByRole("button", { name: "Run /clear" }).click();
    await page.getByRole("status").filter({ hasText: "Context cleared." }).waitFor();

    const navigation = page.getByRole("navigation", { name: "Demo views" });
    const workspaceButton = navigation.getByRole("button", { name: "Workspace", exact: true });
    await workspaceButton.click();
    const workspace = visibleWorkspaceDialog(page);
    await workspace.waitFor();
    expect(await page.evaluate(() => document.activeElement?.getAttribute("role"))).toBe("tab");
    // The workspace panel tabs run across the top.
    await page.keyboard.press("ArrowRight");
    expect(
      await page.getByRole("tab", { name: "Terminal", exact: true }).getAttribute("aria-selected"),
    ).toBe("true");
    await expectAxeClean(page);
    await capture(page, "390-workspace-files.png");

    await page.keyboard.press("Escape");
    await workspace.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "Workspace");
    expect(await workspaceButton.getAttribute("aria-expanded")).toBe("false");
    await page.goForward();
    await workspace.waitFor();
    await page.goBack();
    await workspace.waitFor({ state: "hidden" });

    // The rest runs on a chat that stands still, so reloading, going offline and the
    // accessibility scan never meet a half-played opening.
    await openHeldDemo(page, baseUrl);
    await workspaceButton.click();
    await workspace.waitFor();
    await page.reload({ waitUntil: "networkidle" });
    await workspace.waitFor();
    await page.keyboard.press("Escape");
    await workspace.waitFor({ state: "hidden" });
    await heldChatDrawn(page);
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "Workspace");
    expect(await workspaceButton.getAttribute("aria-expanded")).toBe("false");

    await navigation.getByRole("button", { name: "Fleet", exact: true }).click();
    await page.reload({ waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "Fleet", exact: true }).waitFor();
    expect(new URL(page.url()).hash).toBe("#fleet");
    await page.goBack();
    await page.getByRole("heading", { name: "Staging operations" }).waitFor();
    await heldChatDrawn(page);

    await page.setViewportSize({ width: 844, height: 390 });
    await expectNoHorizontalOverflow(page);
    expect(await page.getByRole("navigation", { name: "Demo views" }).count()).toBe(1);
    expect(
      await root.evaluate((element) => Math.round(element.getBoundingClientRect().height)),
    ).toBe(390);
    await capture(page, "390-landscape.png");
    await page.setViewportSize({ width: 390, height: 844 });

    await context.setOffline(true);
    expect(await page.evaluate(() => navigator.onLine)).toBe(false);
    await navigation.getByRole("button", { name: "Fleet", exact: true }).click();
    await page.getByRole("heading", { name: "Fleet", exact: true }).waitFor();
    await navigation.getByRole("button", { name: "Automations", exact: true }).click();
    await page.getByRole("heading", { name: "Automations" }).waitFor();
    await navigation.getByRole("button", { name: "Session", exact: true }).click();
    await page.getByRole("heading", { name: "Staging operations" }).waitFor();
    await textbox.fill("Keep the loaded scripted demo usable offline.");
    expect(await textbox.inputValue()).toBe("Keep the loaded scripted demo usable offline.");
    await expectNoHorizontalOverflow(page);
    await context.setOffline(false);
    await page.getByText("You're offline").waitFor({ state: "hidden" });

    await expectAxeClean(page);
    expect(failures).toEqual([]);
    await context.close();
  }, 90_000);

  test("desktop composition commits text once with either final input event order", async () => {
    for (const inputBeforeEnd of [false, true]) {
      const page = await browser.newPage();
      try {
        await page.goto(`${baseUrl}/computer.html?mode=mock`);
        const keyboard = page.getByRole("textbox", { name: "Desktop keyboard input" });
        await page.waitForFunction(
          () =>
            document.querySelector<HTMLTextAreaElement>(
              "textarea[aria-label='Desktop keyboard input']",
            )?.disabled === false,
        );
        await keyboard.focus();
        await page.evaluate(() => {
          const state = window as typeof window & {
            desktopImeActions: unknown[];
            demoComputerClient: { actInComputer: (...args: unknown[]) => Promise<unknown> };
          };
          state.desktopImeActions = [];
          const client = state.demoComputerClient;
          const dispatch = client.actInComputer.bind(client);
          client.actInComputer = async (...args) => {
            state.desktopImeActions.push((args[2] as { action: unknown }).action);
            return await dispatch(...args);
          };
        });
        await keyboard.evaluate((node: HTMLTextAreaElement) => {
          node.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
          node.value = "ni";
          node.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
          node.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" }));
        });
        await page.waitForTimeout(40);
        const actions = () =>
          page.evaluate(
            () => (window as typeof window & { desktopImeActions: unknown[] }).desktopImeActions,
          );
        expect(await actions()).toEqual([]);
        await keyboard.evaluate((node: HTMLTextAreaElement, beforeEnd) => {
          node.value = "你";
          const finalInput = new InputEvent("input", { bubbles: true, data: "你" });
          if (beforeEnd) node.dispatchEvent(finalInput);
          node.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你" }));
          if (!beforeEnd) node.dispatchEvent(finalInput);
        }, inputBeforeEnd);
        await page.waitForFunction(
          () =>
            (window as typeof window & { desktopImeActions: unknown[] }).desktopImeActions.length >
            0,
        );
        expect(await actions()).toEqual([{ type: "keyboard", action: "type", value: "你" }]);
      } finally {
        await page.close();
      }
    }
  }, 30_000);

  test("withheld script delivery shows a stable, accessible boot state before hydration", async () => {
    const context = await browser.newContext({
      viewport: { width: 360, height: 800 },
      hasTouch: true,
      isMobile: true,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const html = await (await fetch(baseUrl)).text();
    const bootOnlyHtml = html.replace(/<script type="module"[^>]* src="[^"]+"><\/script>/, "");
    expect(bootOnlyHtml).not.toBe(html);
    await page.setContent(bootOnlyHtml, { waitUntil: "domcontentloaded" });
    await page.getByRole("main", { name: "Loading Opengeni React demo" }).waitFor();
    expect(await page.getByText("Loading the scripted manager session…").count()).toBe(1);
    expect(
      await page
        .getByRole("main", { name: "Loading Opengeni React demo" })
        .getAttribute("aria-busy"),
    ).toBe("true");
    await expectNoHorizontalOverflow(page);
    await expectAxeClean(page);
    await capture(page, "360-slow-boot.png");

    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "Staging operations" }).waitFor();
    expect(await page.getByRole("main", { name: "Loading Opengeni React demo" }).count()).toBe(0);
    await expectNoHorizontalOverflow(page);
    await context.close();
  }, 45_000);
});

/** Opens the demo with its opening chat held after the first reply, once all of it is drawn. */
async function openHeldDemo(page: Page, baseUrl: string): Promise<void> {
  await page.goto(`${baseUrl}/?opening=hold`, { waitUntil: "networkidle" });
  await heldChatDrawn(page);
}

async function heldChatDrawn(page: Page): Promise<void> {
  await waitForBodyText(page, "keep narrating its progress here.", 30_000);
  // The steps above that reply load their row component on demand.
  const loading = unfinishedRequests.get(page)!;
  const deadline = Date.now() + 30_000;
  while (loading.size > 0) {
    if (Date.now() > deadline) {
      throw new Error(`still loading: ${[...loading].map((request) => request.url()).join(", ")}`);
    }
    await page.waitForTimeout(25);
  }
}

async function openClearConfirmation(page: Page, textbox: Locator): Promise<void> {
  await textbox.fill("/");
  const listbox = page.getByRole("listbox", { name: "Slash commands" });
  await listbox.waitFor();
  await listbox.getByRole("option").filter({ hasText: "/clear" }).last().click();
  await page.getByRole("button", { name: "Run /clear" }).waitFor();
}

function visibleWorkspaceDialog(page: Page): Locator {
  return page.locator('[role="dialog"][aria-label="Workspace"]:not([hidden])');
}

async function expectCriticalTouchTargets(page: Page): Promise<void> {
  const navigation = page.getByRole("navigation", { name: "Demo views" });
  const targets: Locator[] = [
    page.getByRole("button", { name: /Use (light|dark) theme/ }),
    ...Array.from({ length: 4 }, (_, index) => navigation.getByRole("button").nth(index)),
    page.getByRole("button", { name: "Copy message" }).first(),
    page.getByRole("button", { name: /^(Thinking|Thought)/ }).first(),
    page.getByRole("textbox", { name: "Message the agent" }),
    page.getByRole("button", { name: "Model", exact: true }),
    page.getByRole("button", { name: "Send message" }),
  ];

  for (const target of targets) {
    await target.waitFor();
    const box = await target.boundingBox();
    expect(box).not.toBeNull();
    expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(43.5);
  }
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
}

async function waitForBodyText(page: Page, expected: string, timeout = 8_000): Promise<void> {
  await page.waitForFunction((text) => document.body.innerText.includes(text), expected, {
    timeout,
  });
}

async function expectAxeClean(page: Page): Promise<void> {
  const axe = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(axe.violations).toEqual([]);
}

async function capture(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: `${evidenceDirectory}/${name}`,
    fullPage: true,
    animations: "disabled",
  });
}

const unfinishedRequests = new WeakMap<Page, Set<Request>>();

function observePageFailures(page: Page): string[] {
  const failures: string[] = [];
  const unfinished = new Set<Request>();
  unfinishedRequests.set(page, unfinished);
  page.on("request", (request) => unfinished.add(request));
  page.on("requestfinished", (request) => unfinished.delete(request));
  page.on("requestfailed", (request) => unfinished.delete(request));
  page.on("pageerror", (error) => failures.push(`pageerror:${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") failures.push(`console:${message.text()}`);
  });
  page.on("requestfailed", (request) => {
    if (!request.url().startsWith("ws:")) failures.push(`request:${request.url()}`);
  });
  return failures;
}
