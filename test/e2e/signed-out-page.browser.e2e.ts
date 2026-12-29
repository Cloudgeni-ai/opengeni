import AxeBuilder from "@axe-core/playwright";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { OPENGENI_API_CONTRACT_REVISION } from "@opengeni/sdk";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

import { expectWindowTop, simulateWindowsTitleBar, WINDOW_BAR_HEIGHT } from "./desktop-window-bar";

describe("signed-out homepage on the real app route", () => {
  let browser: Browser;
  let web: StartedProcess;
  let baseUrl: string;

  beforeAll(async () => {
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    web = await startProcess(
      [
        "bun",
        "run",
        "vite",
        process.env.OPENGENI_SIGNED_OUT_TEST_BUILT === "1" ? "preview" : "dev",
        ".",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--strictPort",
      ],
      {
        cwd: `${new URL("../..", import.meta.url).pathname}/apps/web`,
        env: { VITE_API_BASE_URL: "" },
        ready: async () =>
          (await fetch(baseUrl, { signal: AbortSignal.timeout(2_000) }).catch(() => null))?.ok ===
          true,
        timeoutMs: 45_000,
      },
    );
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([browser?.close(), web?.stop()]);
  }, 30_000);

  async function installApi(
    context: BrowserContext,
    mode: "legacy" | "broker",
    { legal = false }: { legal?: boolean } = {},
  ) {
    const posts: string[] = [];
    await context.route("**/v1/**", async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (request.method() === "POST") posts.push(pathname);
      const json = (body: unknown, status = 200) =>
        route.fulfill({
          status,
          contentType: "application/json",
          headers: { "x-opengeni-api-contract": OPENGENI_API_CONTRACT_REVISION },
          body: JSON.stringify(body),
        });
      if (pathname === "/v1/config/client")
        return json({
          apiContractRevision: OPENGENI_API_CONTRACT_REVISION,
          defaultModel: "gpt-5.6-sol",
          allowedModels: ["gpt-5.6-sol"],
          models: [],
          defaultReasoningEffort: "low",
          allowedReasoningEfforts: ["low"],
          mcpServers: [],
          fileUploads: { enabled: false, maxSizeBytes: 1_048_576 },
          productAccessMode: "managed",
          managedAuthSessionSetMode: mode,
          auth: {
            mode: "managedSession",
            socialProviders: ["google", "github"],
            emailVerificationRequired: true,
          },
          structuredServices: { fileSystem: false, git: false, terminalEvents: false },
          ...(legal
            ? {
                legal: {
                  privacyPolicyUrl: "https://example.test/privacy",
                  termsOfServiceUrl: "https://example.test/terms",
                },
                supportEmail: "support@example.test",
              }
            : {}),
        });
      if (pathname === "/v1/auth/get-session") return json(null);
      if (pathname === "/v1/auth/session-set")
        return json({
          mode: "broker",
          generation: "1",
          actorEpoch: "1",
          csrfToken: "c".repeat(43),
          selectedSlotId: null,
          state: "ready",
          slots: [],
        });
      if (pathname === "/v1/auth/session-set/transactions" && request.method() === "POST")
        return json({
          id: "00000000-0000-4000-8000-000000000001",
          kind: "add",
          returnIntentId: null,
          expiresAt: "2099-01-01T00:00:00.000Z",
        });
      if (
        pathname === "/v1/auth/sign-in/social" ||
        pathname === "/v1/auth/session-set/transactions/social"
      ) {
        return json({ message: "Test provider unavailable" }, 503);
      }
      if (pathname === "/v1/auth/request-password-reset") return json({ status: true });
      return json({ message: `Unexpected test request: ${pathname}` }, 404);
    });
    return posts;
  }

  // The component unit test owns approved landing copy. Browser acceptance identifies
  // the actual labelled landing heading, not a marketing sentence that can change.
  function signedOutHeading(page: Page) {
    return page.getByRole("heading", { level: 1 }).and(page.locator("#signed-out-heading"));
  }

  // The page has no Appearance menu: it shows the system's light or dark.
  async function systemTheme(page: Page, theme: "light" | "dark") {
    await page.emulateMedia({ colorScheme: theme });
    await page.waitForFunction(
      (value) => document.documentElement.dataset.ogTheme === value,
      theme,
    );
  }

  async function expectCenteredColumns(page: Page) {
    await page.evaluate(() => document.fonts.ready);
    const content = page.locator("div[data-signed-out-column]").first();
    const bounds = (await content.boundingBox())!;
    const columns = content.locator(":scope > div > *");
    expect(await columns.count()).toBe(2);
    for (const column of await columns.all()) {
      const box = (await column.boundingBox())!;
      expect(box.y + box.height / 2).toBeCloseTo(bounds.y + bounds.height / 2, 0);
    }
  }

  // Where the pitch sits; it must not move when the form changes.
  async function pitchBox(page: Page) {
    const heading = (await signedOutHeading(page).boundingBox())!;
    return {
      text: (await signedOutHeading(page).innerText()).trim(),
      x: heading.x,
      y: heading.y,
      // A narrower column re-wraps the headline even where x and y hold.
      width: heading.width,
      height: heading.height,
      jobs: await page.locator("main ul li").count(),
    };
  }

  test("approved layout, appearance, social actions and recovery survive desktop/mobile", async () => {
    const context = await browser.newContext();
    try {
      // A saved Dark from an earlier visit; signed out, the page still follows the system.
      await context.addInitScript(() => {
        if (!localStorage.getItem("opengeni.appearance"))
          localStorage.setItem("opengeni.appearance", "dark");
        // The theme of each frame that shows the page's heading.
        const frames: string[] = [];
        (window as unknown as { headingFrames: string[] }).headingFrames = frames;
        const tick = () => {
          if (document.querySelector("#signed-out-heading"))
            frames.push(document.documentElement.dataset.ogTheme ?? "");
          if (frames.length < 5) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      const posts = await installApi(context, "legacy");
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(baseUrl);
      await signedOutHeading(page).waitFor();
      // Even the first frame with the page is in the system's light, not the saved Dark.
      await page.waitForFunction(
        () => (window as unknown as { headingFrames: string[] }).headingFrames.length >= 2,
      );
      expect(
        new Set(
          await page.evaluate(
            () => (window as unknown as { headingFrames: string[] }).headingFrames,
          ),
        ),
      ).toEqual(new Set(["light"]));
      // With a mouse, Sign in arrives with Email focused while it is on screen.
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("managed-auth-email");
      expect((await signedOutHeading(page).innerText()).trim()).not.toBe("");
      expect(await page.locator("h1").count()).toBe(1);
      // Sign in shows the same pitch as Sign up: the headline and the three jobs.
      expect(await page.locator("main ul li").count()).toBe(3);
      expect(await page.getByRole("button", { name: "Appearance" }).count()).toBe(0);
      // A light system wins over the saved Dark while signed out.
      expect(await page.evaluate(() => document.documentElement.dataset.ogTheme)).toBe("light");
      // With no legal links configured there is no footer row at all.
      expect(await page.locator("footer").count()).toBe(0);
      expect(await page.getByText("One workspace").count()).toBe(0);
      // Switching tabs, by mouse or keyboard, changes only the form.
      await page.setViewportSize({ width: 1440, height: 900 });
      await expectCenteredColumns(page);
      const signInPitch = await pitchBox(page);
      const tabs = page.locator("main div.grid.grid-cols-2 > button");
      await tabs.filter({ hasText: /^Sign up$/ }).click();
      await page.getByLabel("Name", { exact: true }).waitFor();
      expect(await pitchBox(page)).toEqual(signInPitch);
      await tabs.filter({ hasText: /^Sign in$/ }).focus();
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: "Forgot password?" }).waitFor();
      expect(await pitchBox(page)).toEqual(signInPitch);
      expect(await page.getByRole("button", { name: "Continue with Google" }).isVisible()).toBe(
        true,
      );
      expect(await page.getByRole("button", { name: "Continue with GitHub" }).isVisible()).toBe(
        true,
      );
      // Start free's Sign up opens with the same pitch in the same place. A
      // desktop lists the three jobs; a phone keeps only the headline above
      // the form and its sign-in choices.
      await page.goto(`${baseUrl}/?mode=signup`);
      await signedOutHeading(page).waitFor();
      await page.getByLabel("Name", { exact: true }).waitFor();
      expect(await pitchBox(page)).toEqual(signInPitch);
      for (const [width, listed] of [
        [1440, true],
        [390, false],
      ] as const) {
        await page.setViewportSize({ width, height: 900 });
        expect(await page.locator("main ul li").count()).toBe(3);
        expect(await page.locator("main ul").isVisible()).toBe(listed);
        expect(await signedOutHeading(page).isVisible()).toBe(true);
        expect(await page.getByRole("button", { name: "Continue with Google" }).isVisible()).toBe(
          true,
        );
      }
      await page.goto(baseUrl);
      await signedOutHeading(page).waitFor();
      for (const width of [1440, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        for (const theme of ["light", "dark"] as const) {
          await systemTheme(page, theme);
          const submit = page.locator('button[type="submit"]');
          await submit.scrollIntoViewIfNeeded();
          const box = (await submit.boundingBox())!;
          expect(box.y).toBeGreaterThanOrEqual(0);
          expect(box.y + box.height).toBeLessThanOrEqual(900);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          ).toBe(true);
          const accessibility = await new AxeBuilder({ page })
            .withTags(["wcag2a", "wcag2aa"])
            .analyze();
          expect(accessibility.violations).toEqual([]);
          await page.screenshot({ path: `/tmp/opengeni-signed-out-${width}-${theme}.png` });
        }
      }
      // The page followed the system without touching the saved choice.
      await systemTheme(page, "light");
      expect(await page.evaluate(() => localStorage.getItem("opengeni.appearance"))).toBe("dark");
      await systemTheme(page, "dark");
      for (const provider of ["Google", "GitHub"]) {
        await page.getByRole("button", { name: `Continue with ${provider}` }).click();
        await page
          .getByText(`Couldn't continue with ${provider}. Try again.`, { exact: true })
          .waitFor();
      }
      expect(posts.filter((path) => path === "/v1/auth/sign-in/social")).toHaveLength(2);
      await page.getByRole("button", { name: "Forgot password?" }).click();
      expect(await page.getByRole("button", { name: "Continue with Google" }).count()).toBe(0);
      await page.getByLabel("Email", { exact: true }).fill("member@example.test");
      await page.getByRole("button", { name: "Send reset link" }).click();
      await page.getByText("Check your email", { exact: true }).waitFor();
      expect(posts).toContain("/v1/auth/request-password-reset");
      await page.goto(`${baseUrl}/reset-password`);
      await page.getByRole("heading", { name: "Reset password", exact: true }).waitFor();
      expect(await signedOutHeading(page).count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 90_000);

  test("with legal links configured, the pitch stays put on both tabs", async () => {
    // Classic scrollbars, as on Windows or with a mouse on macOS: a Sign up form
    // tall enough to scroll must not move the pitch sideways either.
    const classic = await chromium.launch({
      headless: true,
      ignoreDefaultArgs: ["--hide-scrollbars"],
    });
    const context = await classic.newContext();
    try {
      await installApi(context, "legacy", { legal: true });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      for (const [width, height] of [
        [900, 800],
        [960, 720],
        [1280, 768],
        [1366, 768],
        [1280, 800],
        [1440, 820],
        [1440, 900],
      ] as const) {
        await page.setViewportSize({ width, height });
        await page.goto(baseUrl);
        await signedOutHeading(page).waitFor();
        await page.evaluate(() => document.fonts.ready);
        const footer = page.locator("footer");
        expect(await footer.getByRole("link", { name: "Privacy" }).count()).toBe(1);
        expect(await footer.innerText()).not.toContain("Opengeni");
        // The scrollbar gutters at the sides are the page's canvas, not the body behind it.
        const scrollerBackground = await page.evaluate(
          () =>
            getComputedStyle(
              document.querySelector("#signed-out-heading")!.closest(".overflow-y-auto")!,
            ).backgroundColor,
        );
        expect(scrollerBackground).not.toBe("rgba(0, 0, 0, 0)");
        const signInPitch = await pitchBox(page);
        await page
          .locator("main div.grid.grid-cols-2 > button")
          .filter({ hasText: /^Sign up$/ })
          .click();
        await page.getByLabel("Name", { exact: true }).waitFor();
        expect(await pitchBox(page)).toEqual(signInPitch);
        await page.goto(`${baseUrl}/?mode=signup`);
        await page.getByLabel("Name", { exact: true }).waitFor();
        await page.evaluate(() => document.fonts.ready);
        expect(await pitchBox(page)).toEqual(signInPitch);
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
      await classic.close();
    }
  }, 90_000);

  test("in a short window with a mouse, no field off screen takes focus", async () => {
    const context = await browser.newContext({ viewport: { width: 320, height: 568 } });
    try {
      await installApi(context, "legacy");
      const page = await context.newPage();
      const focusedOffScreen = () =>
        page.evaluate(() => {
          const active = document.activeElement;
          if (!(active instanceof HTMLInputElement)) return false;
          const { top, bottom } = active.getBoundingClientRect();
          return top < 0 || bottom > innerHeight;
        });
      for (const path of ["", "?mode=signup"]) {
        await page.goto(`${baseUrl}/${path}`);
        await signedOutHeading(page).waitFor();
        await page.waitForTimeout(300);
        expect(await focusedOffScreen()).toBe(false);
        // The keyboard still reaches the form from the top, and what it focuses is shown.
        await page.keyboard.press("Tab");
        const box = (await page.locator(":focus").boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(568);
      }
    } finally {
      await context.close();
    }
  }, 45_000);

  test("in the desktop app the page starts below the window bar", async () => {
    const brand = new Map<string, { x: number; y: number }>();
    for (const platform of ["browser", "macos", "windows"] as const) {
      const context = await browser.newContext();
      try {
        await installApi(context, "legacy");
        if (platform !== "browser") {
          // A current shell reports its window bar; without it a macOS page
          // keeps the taller bar of the 0.1.33 and older apps.
          await context.addInitScript(
            ({ desktopPlatform, windowBarHeight }) => {
              Object.assign(window, {
                opengeniDesktop: {
                  version: 1,
                  platform: desktopPlatform,
                  windowBarHeight,
                  capabilities: [],
                  setAppearance: () => {},
                  openExternal: () => {},
                },
              });
            },
            { desktopPlatform: platform, windowBarHeight: WINDOW_BAR_HEIGHT },
          );
        }
        if (platform === "windows") await simulateWindowsTitleBar(context);
        const top = platform === "browser" ? 0 : WINDOW_BAR_HEIGHT;
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.goto(baseUrl);
        await signedOutHeading(page).waitFor();
        // Below the window bar too, switching to Sign up leaves the pitch where it was.
        await page.setViewportSize({ width: 1280, height: 768 });
        await page.evaluate(() => document.fonts.ready);
        const signInPitch = await pitchBox(page);
        const tabs = page.locator("main div.grid.grid-cols-2 > button");
        await tabs.filter({ hasText: /^Sign up$/ }).click();
        await page.getByLabel("Name", { exact: true }).waitFor();
        expect(await pitchBox(page)).toEqual(signInPitch);
        await tabs.filter({ hasText: /^Sign in$/ }).click();
        const header = page.locator("header[data-signed-out-column]");
        const brandRow = header.locator("> div").first();
        for (const width of [720, 900, 1100, 1128, 1280]) {
          await page.setViewportSize({ width, height: 800 });
          const box = (await brandRow.boundingBox())!;
          brand.set(`${platform}-${width}`, { x: box.x, y: box.y - top });
          // The header and page keep one edge.
          expect((await signedOutHeading(page).boundingBox())!.x).toBe(box.x);
          await expectWindowTop(page, platform);
        }
        // Scrolled to the end in the smallest window, nothing on the page
        // reaches the window controls.
        await page.setViewportSize({ width: 720, height: 520 });
        await header.evaluate((element) => {
          const scroller = element.closest(".overflow-y-auto")!;
          scroller.scrollTop = scroller.scrollHeight;
        });
        expect(
          await header.evaluate((element) => element.closest(".overflow-y-auto")!.scrollTop),
        ).toBeGreaterThan(0);
        await expectWindowTop(page, platform);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
    // Below the bar the page is the web page: 16px in a 720px window, then
    // the 1040px column's 40px inset.
    for (const width of [720, 900, 1100, 1128, 1280]) {
      expect(brand.get(`macos-${width}`)).toEqual(brand.get(`browser-${width}`)!);
      expect(brand.get(`windows-${width}`)).toEqual(brand.get(`browser-${width}`)!);
    }
    expect([720, 900, 1100, 1128, 1280].map((width) => brand.get(`browser-${width}`)!.x)).toEqual([
      16, 40, 70, 84, 160,
    ]);
  }, 90_000);

  test("broker registration stays embedded and social providers remain in the isolated popup", async () => {
    const context = await browser.newContext();
    try {
      await installApi(context, "broker");
      const page = await context.newPage();
      await page.goto(baseUrl);
      await page.getByRole("button", { name: "Continue with email", exact: true }).waitFor();
      expect(await page.locator("h1").count()).toBe(1);
      expect(await page.locator("main ul li").count()).toBe(3);
      await expectCenteredColumns(page);
      const signInPitch = await pitchBox(page);
      await page.getByRole("button", { name: "Create an account", exact: true }).click();
      await page.getByLabel("Name", { exact: true }).waitFor();
      expect(await signedOutHeading(page).count()).toBe(1);
      expect(await signedOutHeading(page).isVisible()).toBe(true);
      expect((await signedOutHeading(page).innerText()).trim()).not.toBe("");
      // The pitch beside the form stays as it is; only the form changes.
      expect(await pitchBox(page)).toEqual(signInPitch);
      await page.getByRole("button", { name: "Back to sign in", exact: true }).click();
      await page.getByRole("button", { name: "Continue with email", exact: true }).waitFor();
      expect(await pitchBox(page)).toEqual(signInPitch);
      const popupPromise = page.waitForEvent("popup");
      await page.getByRole("button", { name: "Continue with email", exact: true }).click();
      const popup = await popupPromise;
      await popup.getByRole("button", { name: "Continue with Google" }).waitFor();
      expect(await popup.getByRole("button", { name: "Continue with GitHub" }).isVisible()).toBe(
        true,
      );
      expect(await signedOutHeading(popup).count()).toBe(0);
      expect(await signedOutHeading(page).count()).toBe(1);
    } finally {
      await context.close();
    }
  }, 45_000);
});
