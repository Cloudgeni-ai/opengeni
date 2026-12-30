import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import AxeBuilder from "@axe-core/playwright";
import { existsSync } from "node:fs";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type Request,
} from "playwright";

import { OPENGENI_API_CONTRACT_REVISION } from "@opengeni/sdk";
import {
  BUILT_WEB_PREVIEW_TIMEOUT_MS,
  startBuiltWebApp,
  type BuiltWebPreview,
} from "./built-web-preview";
import { installedRows } from "./fixtures/capabilities-tabs";

const workspaceId = "00000000-0000-4000-8000-000000000017";
const secondWorkspaceId = "00000000-0000-4000-8000-000000000117";
const accountId = "00000000-0000-4000-8000-000000000018";
const capabilityId = "mcp:browser-focus";
const capabilityName = "Example capability connector with a deterministically long provider name";
const mobbinCapabilityId = "mcp:integrations-sh:mobbin-com-browser-fixture";
const mobbinConnectionId = "00000000-0000-4000-8000-000000000120";
const consentUrl = "https://provider.fixture.invalid/consent";
const apiContractRevision = OPENGENI_API_CONTRACT_REVISION;

type MobbinUiState = { mode: "disconnected" | "connected" | "signed_out" };

type Json = (body: unknown, status?: number) => Promise<void>;

type ApiFixture = {
  /** The catalog of a workspace. Awaited, so a test can hold or reject it. */
  catalog: (workspaceId: string) => unknown[] | Promise<unknown[]>;
  connections?: () => unknown[];
  workspaces?: ReturnType<typeof workspace>[];
  /** Answers a request of its own; returns null for the shared answers below. */
  handle?: (request: Request, url: URL, json: Json) => Promise<void> | null;
};

type EnableState = { enabled: boolean; failNextEnable: boolean; enableCalls: number };

describe("capabilities browser e2e", () => {
  let browser: Browser;
  let web: BuiltWebPreview;
  let webBaseUrl: string;

  beforeAll(async () => {
    web = await startBuiltWebApp({ apiBaseUrl: "http://127.0.0.1:9" });
    webBaseUrl = web.url;
    const executablePath = existsSync("/usr/local/bin/chromium")
      ? "/usr/local/bin/chromium"
      : undefined;
    browser = await chromium.launch(executablePath ? { executablePath } : undefined);
  }, BUILT_WEB_PREVIEW_TIMEOUT_MS);

  afterAll(async () => {
    await Promise.allSettled([browser?.close(), web?.stop()]);
  }, 30_000);

  const openCatalog = async (page: Page, id = workspaceId) => {
    await page.goto(`${webBaseUrl}/workspaces/${id}/capabilities`);
    await expectVisible(page.getByRole("heading", { name: "Capabilities", exact: true }));
  };

  test("a capability connects by keyboard and moves to Your connections", async () => {
    const state: EnableState = { enabled: false, failNextEnable: false, enableCalls: 0 };
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    try {
      await installApi(page, enableFixture(state));
      await openCatalog(page);

      const opener = catalogRow(page, capabilityName);
      await opener.focus();
      await page.keyboard.press("Enter");
      const detail = capabilityPage(page);
      await expectVisible(detail.getByRole("heading", { name: capabilityName, exact: true }));
      expect(new URL(page.url()).searchParams.get("open")).toBe(`item:${capabilityId}`);

      const connect = detail.getByRole("button", { name: `Connect ${capabilityName}` });
      await connect.focus();
      await page.keyboard.press("Enter");
      // The page stays open on the capability, now connected.
      const more = detail.getByRole("button", { name: `More actions for ${capabilityName}` });
      await expectVisible(more);
      await expectHidden(connect);
      expect(state.enableCalls).toBe(1);

      await more.focus();
      await page.keyboard.press("Enter");
      await expectVisible(page.getByRole("menuitem", { name: "Turn off for this workspace" }));
      await page.keyboard.press("Escape");
      await expectFocused(more);

      const back = detail.getByRole("button", { name: "Capabilities", exact: true });
      await back.focus();
      await page.keyboard.press("Enter");
      await expectHidden(detail);
      const connected = installedRows(page, "Your connections").filter({ hasText: capabilityName });
      await expectVisible(connected);
      expect(await connected.count()).toBe(1);
      expect(await catalogRow(page, capabilityName).count()).toBe(1);
      // The row that opened the page moved lists, so focus lands on the catalog, not on nothing.
      await expectFocused(page.getByRole("region", { name: "Capabilities", exact: true }));
    } finally {
      await context.close();
    }
  }, 60_000);

  test("leaving a newly connected capability by the sidebar keeps focus on the sidebar", async () => {
    const state: EnableState = { enabled: false, failNextEnable: false, enableCalls: 0 };
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    try {
      await installApi(page, enableFixture(state));
      await openCatalog(page);
      await catalogRow(page, capabilityName).click();
      const detail = capabilityPage(page);
      await detail.getByRole("button", { name: `Connect ${capabilityName}` }).click();
      await expectVisible(
        detail.getByRole("button", { name: `More actions for ${capabilityName}` }),
      );

      const sidebarLink = page.getByRole("link", { name: "Capabilities", exact: true });
      await sidebarLink.focus();
      await page.keyboard.press("Enter");
      await expectHidden(detail);
      await expectVisible(catalogRow(page, capabilityName));
      await expectFocused(sidebarLink);
    } finally {
      await context.close();
    }
  }, 60_000);

  test("a failed connect says so, stays open, and Back returns focus to its row", async () => {
    const state: EnableState = { enabled: false, failNextEnable: true, enableCalls: 0 };
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    try {
      await installApi(page, enableFixture(state));
      await openCatalog(page);

      const opener = catalogRow(page, capabilityName);
      await assertTouchTarget(opener);
      await opener.focus();
      await page.keyboard.press("Enter");
      const detail = capabilityPage(page);
      const connect = detail.getByRole("button", { name: `Connect ${capabilityName}` });
      await assertTouchTarget(connect);
      await assertTouchTarget(detail.getByRole("button", { name: "Capabilities", exact: true }));
      await connect.click();

      await expectVisible(detail.getByText("That didn't work", { exact: true }));
      await expectVisible(connect);
      expect(state).toMatchObject({ enabled: false, enableCalls: 1 });
      await assertAccessibleAndBounded(page, "[data-capability-page]");

      await detail.getByRole("button", { name: "Capabilities", exact: true }).click();
      await expectHidden(detail);
      await expectFocused(opener);
      expect(await installedRows(page, "Your connections").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  test("Back returns focus to the row that opened Slack, or to the catalog when no row did", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    try {
      await installApi(page, slackFixture());
      await openCatalog(page);
      const detail = capabilityPage(page);
      const row = catalogRow(page, "Slack");
      await row.focus();
      await page.keyboard.press("Enter");
      // From Slack's own page on to one of its two ways to connect, then Back twice.
      const mode = detail.getByRole("button", { name: "Add Opengeni to Slack" });
      await mode.focus();
      await page.keyboard.press("Enter");
      await expectHidden(mode);
      await page.goBack();
      await expectVisible(mode);
      await page.goBack();
      await expectHidden(detail);
      await expectFocused(row);

      // Leaving by the sidebar keeps focus there, also with the row still in the catalog.
      const sidebarLink = page.getByRole("link", { name: "Capabilities", exact: true });
      for (const viaMode of [false, true]) {
        await row.focus();
        await page.keyboard.press("Enter");
        await expectVisible(mode);
        if (viaMode) {
          await mode.click();
          await expectHidden(mode);
        }
        await sidebarLink.focus();
        await page.keyboard.press("Enter");
        await expectHidden(detail);
        await expectFocused(sidebarLink);
      }
      await row.focus();

      // A reload forgets the row, and a direct link never had one.
      await page.keyboard.press("Enter");
      await expectVisible(mode);
      await page.reload();
      await expectVisible(mode);
      await page.goBack();
      await expectHidden(detail);
      await expectFocused(page.getByRole("region", { name: "Capabilities", exact: true }));

      await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/capabilities?integration=slack`);
      await expectVisible(detail.getByRole("heading", { name: "Slack", exact: true }));
      await detail.getByRole("button", { name: "Slack", exact: true }).click();
      await detail.getByRole("button", { name: "Capabilities", exact: true }).click();
      await expectHidden(detail);
      await expectFocused(page.getByRole("region", { name: "Capabilities", exact: true }));
    } finally {
      await context.close();
    }
  }, 60_000);

  test("the API key form's button is a full touch target on a phone only", async () => {
    for (const touch of [true, false]) {
      const context = await browser.newContext({
        viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 900 },
        hasTouch: touch,
        isMobile: touch,
      });
      const page = await context.newPage();
      try {
        await installApi(page, {
          catalog: () => [{ ...capability(false), authKind: "api_key" }],
        });
        await openCatalog(page);
        await catalogRow(page, capabilityName).click();
        const connect = capabilityPage(page).getByRole("button", {
          name: `Connect ${capabilityName}`,
        });
        await expectVisible(connect);
        if (touch) await assertTouchTarget(connect);
        else expect((await connect.boundingBox())?.height).toBe(36);
      } finally {
        await context.close();
      }
    }
  }, 60_000);

  test("a connected account's buttons are full touch targets on a phone only", async () => {
    for (const touch of [true, false]) {
      const context = await browser.newContext({
        viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 900 },
        hasTouch: touch,
        isMobile: touch,
      });
      const page = await context.newPage();
      try {
        await installApi(page, {
          catalog: () => [mobbinCapability("connected")],
          connections: () =>
            mobbinConnections("connected").map((each) => ({
              ...each,
              subjectId: null,
            })),
        });
        await openCatalog(page);
        await catalogRow(page, "Mobbin").click();
        for (const name of [/^Add account/, /^Rename /, /^Remove /]) {
          const button = capabilityPage(page).getByRole("button", { name });
          await expectVisible(button);
          if (touch) await assertTouchTarget(button);
          else expect((await button.boundingBox())?.height).toBe(36);
        }
        await assertBounded(page);
      } finally {
        await context.close();
      }
    }
  }, 60_000);

  test("the notices on Slack's page have full touch targets on a phone only", async () => {
    for (const touch of [true, false]) {
      const context = await browser.newContext({
        viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 900 },
        hasTouch: touch,
        isMobile: touch,
      });
      const page = await context.newPage();
      const slack = slackFixture();
      try {
        await installApi(page, {
          ...slack,
          handle: (request, url, json) =>
            url.pathname.endsWith("/connections/slack-bot/available")
              ? json({ message: "Unavailable" }, 503)
              : (slack.handle?.(request, url, json) ?? null),
        });
        await page.goto(
          `${webBaseUrl}/workspaces/${workspaceId}/capabilities?integration=slack&slack=error`,
        );
        for (const name of ["Retry", "Dismiss"]) {
          const button = capabilityPage(page).getByRole("button", { name, exact: true });
          await expectVisible(button);
          if (touch) await assertTouchTarget(button);
          else expect((await button.boundingBox())?.height).toBe(32);
        }
        await assertBounded(page);
      } finally {
        await context.close();
      }
    }
  }, 60_000);

  test("Try again in the chat list, a new chat and a schedule shows that it is trying", async () => {
    const sessions = `/workspaces/${workspaceId}/sessions`;
    const accounts = /\/connections(\/accounts)?$/;
    const places = [
      { path: sessions, fails: /\/sessions$/, message: "Session history is unavailable." },
      { path: sessions, fails: accounts, message: "Couldn't load your connected accounts." },
      { path: `/workspaces/${workspaceId}/schedules/new`, fails: accounts, tab: "Settings" },
    ];
    for (const { path, fails, message, tab } of places) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await context.newPage();
      const held: (() => void)[] = [];
      let hold = false;
      try {
        await installApi(page, {
          catalog: () => [capability(true), mobbinCapability("connected")],
          connections: () => mobbinConnections("connected"),
          handle: (_request, url, json) => {
            const answer = chatFixture(url, json);
            if (!fails.test(url.pathname)) return answer;
            const refuse = () => json({ message: "Synthetic refusal" }, 422);
            if (!hold) return refuse();
            return new Promise<void>((resolve) => held.push(() => resolve(refuse())));
          },
        });
        await page.goto(`${webBaseUrl}${path}`);
        if (tab) await page.getByText(tab, { exact: true }).last().click();
        if (message) await expectVisible(page.getByText(message).first());
        const retry = page.getByRole("button", { name: "Try again", exact: true });
        await expectVisible(retry);
        hold = true;
        await retry.click();
        await expectVisible(page.getByRole("button", { name: "Trying again…", exact: true }));
        hold = false;
        for (const release of held) release();
        await expectVisible(retry);
      } finally {
        await context.close();
      }
    }
  }, 60_000);

  test("the catalog and a capability page stay accessible and bounded at every width", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    try {
      await installApi(page, {
        catalog: () => [
          capability(true),
          { ...capability(false), id: "mcp:not-connected", name: `Second ${capabilityName}` },
          {
            ...capability(false),
            id: "mcp:needs-key",
            name: `Keyed ${capabilityName}`,
            authKind: "api_key",
          },
        ],
      });
      await openCatalog(page);
      const detail = capabilityPage(page);
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme);
        await expectVisible(catalogRow(page, capabilityName).first());
        await assertAccessibleAndBounded(page, '[role="region"][aria-label="Capabilities"]');
        await catalogRow(page, `Second ${capabilityName}`).click();
        await expectVisible(detail);
        await assertAccessibleAndBounded(page, "[data-capability-page]");
        await detail.getByRole("button", { name: "Capabilities", exact: true }).click();
        await expectHidden(detail);
      }
      for (const width of [320, 375, 768, 1280, 1440]) {
        await page.setViewportSize({ width, height: 844 });
        await expectVisible(catalogRow(page, `Second ${capabilityName}`));
        await assertBounded(page);
      }
      await page.setViewportSize({ width: 320, height: 844 });
      await catalogRow(page, `Second ${capabilityName}`).click();
      await expectVisible(detail);
      await assertBounded(page);
      // A page that asks for a key also has a form, whose submit button names the capability.
      await detail.getByRole("button", { name: "Capabilities", exact: true }).click();
      await catalogRow(page, `Keyed ${capabilityName}`).click();
      await expectVisible(detail.getByRole("button", { name: `Connect Keyed ${capabilityName}` }));
      await assertBounded(page);
    } finally {
      await context.close();
    }
  }, 60_000);

  test("forced colors and reduced motion keep every control visible and usable", async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      forcedColors: "active",
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    try {
      await installApi(page, { catalog: () => [capability(false)] });
      await openCatalog(page);
      const opener = catalogRow(page, capabilityName);
      await opener.focus();
      // A keyboard user still sees where they are without the theme's colors.
      const focusMark = await opener.evaluate((element) => {
        const style = getComputedStyle(element);
        return { outline: style.outlineStyle, width: Number.parseFloat(style.outlineWidth) };
      });
      expect(focusMark.outline).not.toBe("none");
      expect(focusMark.width).toBeGreaterThan(0);
      // The page has motion to turn off, and all of it is off for this person.
      await page.emulateMedia({ forcedColors: "active", reducedMotion: "no-preference" });
      expect(await movingElements(page)).toBeGreaterThan(0);
      await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
      expect(await movingElements(page)).toBe(0);
      await page.keyboard.press("Enter");
      await expectVisible(
        capabilityPage(page).getByRole("button", { name: `Connect ${capabilityName}` }),
      );
      expect(await movingElements(page)).toBe(0);
      await assertBounded(page);
    } finally {
      await context.close();
    }
  }, 60_000);

  test("search filters the catalog, and naming a new connection invites no autofill", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    try {
      await installApi(page, {
        catalog: () => [
          capability(false),
          { ...capability(false), id: "mcp:other", name: "Other service" },
        ],
      });
      await openCatalog(page);
      const search = page.getByPlaceholder("Search connections");
      await search.fill("deterministically long");
      await expectHidden(catalogRow(page, "Other service"));
      expect(await catalogRow(page, capabilityName).count()).toBe(1);

      await search.fill("nothing has this name");
      await expectVisible(page.getByText('No connections match "nothing has this name".'));
      await page
        .getByRole("status")
        .getByRole("button", { name: "Clear search", exact: true })
        .click();
      await expectVisible(catalogRow(page, "Other service"));
      expect(await search.inputValue()).toBe("");

      await page.getByRole("button", { name: "Add connection", exact: true }).click();
      const name = page.getByRole("dialog").getByLabel("Name", { exact: true });
      await expectVisible(name);
      expect(await name.getAttribute("autocomplete")).toBe("off");
      expect(await name.getAttribute("data-1p-ignore")).not.toBeNull();
    } finally {
      await context.close();
    }
  }, 60_000);

  test("a slow five-thousand-item catalog says it is loading, stays short, and finds one item", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const release = deferred<void>();
    try {
      await installApi(page, {
        catalog: async () => {
          await release.promise;
          return [capability(false), ...communityCatalog("Community", 5_000)];
        },
      });
      await openCatalog(page);
      await expectVisible(page.getByRole("status").filter({ hasText: "Loading connections" }));
      expect(await page.locator("button.og-capability-catalog-row").count()).toBe(0);

      release.resolve();
      await expectVisible(catalogRow(page, capabilityName));
      // The registry is announced, not rendered: only a search lists its items.
      await expectVisible(page.getByText(/Search to find 5,?000 more community connections/));
      expect(await page.locator("button.og-capability-catalog-row").count()).toBe(1);

      await page.getByPlaceholder("Search connections").fill("Community 4999");
      await expectVisible(catalogRow(page, "Community 4999"));
      await expectHidden(catalogRow(page, capabilityName));
      expect(await page.locator("button.og-capability-catalog-row").count()).toBe(1);
      await assertAccessibleAndBounded(page, '[role="region"][aria-label="Capabilities"]');
    } finally {
      release.resolve();
      await context.close();
    }
  }, 60_000);

  // Late answers and cached rows are covered by use-capabilities-catalog.test.tsx: the app
  // remounts this page for each workspace, so no browser path keeps its state.
  for (const outcome of ["loads", "fails"] as const) {
    test(`switching workspace says the next catalog is loading, then shows how it ${outcome}`, async () => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await context.newPage();
      const requested = deferred<void>();
      const release = deferred<void>();
      try {
        await installApi(page, {
          workspaces: [workspace(), { ...workspace(), id: secondWorkspaceId, name: "Second" }],
          catalog: async (id) => {
            if (id === workspaceId) return [{ ...capability(false), name: "Workspace A item" }];
            requested.resolve();
            await release.promise;
            if (outcome === "fails") throw new CatalogRejected("Workspace B catalog rejected");
            return [{ ...capability(false), name: "Workspace B item" }];
          },
        });
        await openCatalog(page);
        const first = catalogRow(page, "Workspace A item");
        await expectVisible(first);
        await first.focus();

        // In-app navigation, without reloading the document.
        await page.evaluate((next) => {
          window.history.pushState(null, "", `/workspaces/${next}/capabilities`);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }, secondWorkspaceId);
        await requested.promise;
        await expectVisible(page.getByRole("status").filter({ hasText: "Loading connections" }));
        expect(await first.count()).toBe(0);
        expect(await page.locator("button.og-capability-catalog-row").count()).toBe(0);

        release.resolve();
        if (outcome === "loads") {
          await expectVisible(catalogRow(page, "Workspace B item"));
        } else {
          await expectVisible(page.getByText("Couldn't load connections"));
          await expectVisible(page.getByRole("button", { name: "Retry", exact: true }));
          expect(await page.locator("button.og-capability-catalog-row").count()).toBe(0);
        }
        expect(await first.count()).toBe(0);
      } finally {
        release.resolve();
        await context.close();
      }
    }, 60_000);
  }

  test("a retired native Atlassian connection stays hidden while the hosted tools remain", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    let nativeRequests = 0;
    try {
      await installApi(page, {
        catalog: () => [
          {
            ...mobbinCapability("disconnected"),
            id: "mcp:atlassian-browser",
            name: "Atlassian",
            providerDomain: "atlassian.com",
            mcpUrl: "https://mcp.atlassian.com/v1/mcp",
            endpointUrl: "https://mcp.atlassian.com/v1/mcp",
            description: "Hosted Jira and Confluence agent tools.",
            metadata: { curation: { featured: true, official: true } },
          },
        ],
        connections: () => [historicalAtlassianConnection()],
        handle: (_request, url, json) => {
          if (!url.pathname.includes("/connections/atlassian")) return null;
          nativeRequests += 1;
          return json({ error: "Native provider is retired" }, 410);
        },
      });
      await openCatalog(page);
      const row = catalogRow(page, "Jira & Confluence");
      await expectVisible(row);
      expect(await installedRows(page, "Your connections").count()).toBe(0);
      await row.click();
      const detail = capabilityPage(page);
      await expectVisible(detail.getByRole("heading", { name: "Jira & Confluence", exact: true }));
      await expectVisible(detail.getByRole("button", { name: "Connect Jira & Confluence" }));
      expect(await page.getByText("Historical Owner").count()).toBe(0);
      expect(await page.getByText(/knowledge sync/i).count()).toBe(0);
      await assertAccessibleAndBounded(page, "main");
      expect(nativeRequests).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  test("an OAuth capability signs in, shows as connected, and offers Reconnect once signed out", async () => {
    const state: MobbinUiState = { mode: "disconnected" };
    const starts: Record<string, unknown>[] = [];
    const reconnects: Record<string, unknown>[] = [];
    let attempt: Record<string, unknown> | null = null;
    const fixture: ApiFixture = {
      catalog: () => [mobbinCapability(state.mode)],
      connections: () => mobbinConnections(state.mode),
      handle: (request, url, json) => {
        const attempts = `/v1/workspaces/${workspaceId}/connect/attempts`;
        if (url.pathname === attempts && request.method() === "GET") return json([]);
        if (url.pathname === attempts && request.method() === "POST") {
          const input = request.postDataJSON() as Record<string, unknown>;
          starts.push(input);
          attempt = {
            id: "mobbin-attempt",
            workspaceId,
            providerId: input.providerId,
            ownership: input.ownership,
            installationTarget: input.installationTarget,
            revision: 1,
            state: "requires_user_action",
            credentialsCommitted: false,
            integrationInstalled: false,
            completionRequirement: "integration",
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            nextAction: { type: "authorize", url: consentUrl },
          };
          return json(attempt);
        }
        if (url.pathname === `${attempts}/mobbin-attempt`) return json(attempt);
        if (url.pathname === `/v1/workspaces/${workspaceId}/connections/oauth/start`) {
          reconnects.push(request.postDataJSON() as Record<string, unknown>);
          return json({ authorizationUrl: consentUrl });
        }
        return null;
      },
    };
    const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const serveConsent = (context: BrowserContext) =>
      context.route(consentUrl, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<!doctype html><title>Consent</title><h1>Provider consent</h1>",
        }),
      );
    await serveConsent(desktop);
    const page = await desktop.newPage();
    try {
      await installApi(page, fixture);
      await openCatalog(page);
      await page.getByPlaceholder("Search connections").fill("Mobbin");
      await catalogRow(page, "Mobbin").click();
      const detail = capabilityPage(page);
      await expectText(detail, "Requires a paid Mobbin plan");
      await detail.getByRole("button", { name: "Technical details" }).click();
      expect(
        await detail
          .getByRole("link", { name: "docs.mobbin.com", exact: true })
          .getAttribute("href"),
      ).toBe("https://docs.mobbin.com/mcp/clients/overview");

      await detail.getByRole("button", { name: "Connect Mobbin", exact: true }).click();
      const dialog = page.getByRole("dialog");
      const everyone = dialog.getByRole("radio", { name: "Everyone in this workspace" });
      await expectVisible(everyone);
      await everyone.check();
      await assertAccessibleAndBounded(page, '[role="dialog"]');
      // Nothing is sent to the provider before the person confirms.
      expect(starts).toHaveLength(0);
      const [unused] = await Promise.all([
        desktop.waitForEvent("page"),
        dialog.getByRole("button", { name: "Connect Mobbin", exact: true }).click(),
      ]);
      // This sign-in is on another site than the server, so the card names it
      // first and closes the window it had ready.
      await expectText(dialog, "You'll sign in at provider.fixture.invalid.");
      if (!unused.isClosed()) await unused.waitForEvent("close");
      expect(desktop.pages()).toHaveLength(1);
      await assertAccessibleAndBounded(page, '[role="dialog"]');
      const [consent] = await Promise.all([
        desktop.waitForEvent("page"),
        dialog.getByRole("button", { name: "Connect Mobbin", exact: true }).click(),
      ]);
      await consent.waitForURL(consentUrl);
      expect(starts).toHaveLength(1);
      expect(starts[0]).toMatchObject({ ownership: "workspace" });
      expect(new URL(String(starts[0]?.returnUrl)).searchParams.get("open")).toBe(
        `item:${mobbinCapabilityId}`,
      );
      await consent.close();

      state.mode = "connected";
      await openCatalog(page);
      const connected = installedRows(page, "Your connections").filter({ hasText: "Mobbin" });
      await expectVisible(connected);
      await connected.click();
      await expectVisible(detail.getByRole("button", { name: "More actions for Mobbin" }));
      expect(await detail.getByRole("button", { name: "Connect Mobbin" }).count()).toBe(0);
      expect(await detail.getByRole("button", { name: /^Reconnect/ }).count()).toBe(0);
      await assertAccessibleAndBounded(page, "[data-capability-page]");
    } finally {
      await desktop.close();
    }

    state.mode = "signed_out";
    const mobile = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      colorScheme: "dark",
    });
    await serveConsent(mobile);
    const mobilePage = await mobile.newPage();
    try {
      await installApi(mobilePage, fixture);
      await openCatalog(mobilePage);
      await setTheme(mobilePage, "dark");
      const row = installedRows(mobilePage, "Your connections").filter({ hasText: "Mobbin" });
      await expectVisible(row);
      await row.click();
      const detail = capabilityPage(mobilePage);
      await expectVisible(detail.getByRole("button", { name: /^Reconnect/ }).first());
      await assertAccessibleAndBounded(mobilePage, "[data-capability-page]");

      // The same account signs in where it did before, so one press goes straight there.
      await detail
        .getByRole("button", { name: /^Reconnect/ })
        .first()
        .click();
      await mobilePage.waitForURL(consentUrl);
      expect(reconnects).toHaveLength(1);
      expect(reconnects[0]).toMatchObject({ connectionId: mobbinConnectionId });
    } finally {
      await mobile.close();
    }
  }, 90_000);
});

/** A catalog row by its exact name, wherever the page lists it. */
function catalogRow(page: Page, name: string): Locator {
  return page
    .locator("button.og-capability-catalog-row")
    .filter({ has: page.locator("strong").getByText(name, { exact: true }) });
}

function capabilityPage(page: Page): Locator {
  return page.locator("[data-capability-page]");
}

/** How many elements would visibly animate or transition with the current motion setting. */
async function movingElements(page: Page): Promise<number> {
  return await page.evaluate(() => {
    const longest = (value: string) =>
      Math.max(
        ...value
          .split(",")
          .map((part) => Number.parseFloat(part) * (part.trim().endsWith("ms") ? 0.001 : 1)),
      );
    return [...document.querySelectorAll("body *")].filter((element) => {
      const style = getComputedStyle(element);
      return (
        (style.transitionProperty !== "none" && longest(style.transitionDuration) > 0.01) ||
        (style.animationName !== "none" && longest(style.animationDuration) > 0.01)
      );
    }).length;
  });
}

async function assertTouchTarget(locator: Locator): Promise<void> {
  await expectVisible(locator);
  const box = await locator.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
}

async function assertAccessibleAndBounded(page: Page, selector: string): Promise<void> {
  const axe = await new AxeBuilder({ page }).include(selector).analyze();
  expect(axe.violations).toEqual([]);
  await assertBounded(page);
}

async function assertBounded(page: Page): Promise<void> {
  // After a resize the sidebar changes form a moment later, so let the layout settle first.
  await page
    .waitForFunction(
      () => {
        const region = document.querySelector('[role="region"][aria-label="Capabilities"]');
        return (
          document.documentElement.scrollWidth <= window.innerWidth &&
          document.body.scrollWidth <= window.innerWidth &&
          region !== null &&
          region.scrollWidth <= region.clientWidth
        );
      },
      undefined,
      { timeout: 5_000 },
    )
    .catch(() => undefined);
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <= window.innerWidth &&
        document.body.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  // The catalog scrolls inside its own region, so its overflow never reaches the document.
  const region = await page
    .getByRole("region", { name: "Capabilities", exact: true, includeHidden: true })
    .evaluate((element) => ({ content: element.scrollWidth, visible: element.clientWidth }));
  expect(region.content).toBeLessThanOrEqual(region.visible);
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.evaluate(async (nextTheme) => {
    document.documentElement.setAttribute("data-og-theme", nextTheme);
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    await Promise.allSettled(document.getAnimations().map((animation) => animation.finished));
  }, theme);
}

async function expectVisible(locator: Locator): Promise<void> {
  await locator.waitFor({ state: "visible", timeout: 15_000 });
}

async function expectHidden(locator: Locator): Promise<void> {
  await locator.waitFor({ state: "hidden", timeout: 15_000 });
}

async function expectFocused(locator: Locator): Promise<void> {
  const deadline = Date.now() + 5_000;
  const focused = () => locator.evaluate((element) => element === document.activeElement);
  while (!(await focused()) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(await focused()).toBe(true);
}

async function expectText(locator: Locator, expected: string): Promise<void> {
  await expectVisible(locator.filter({ hasText: expected }));
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** A definitive refusal: unlike a 500, the app shows it at once instead of retrying. */
class CatalogRejected extends Error {}

/** One capability that connects directly, optionally failing the first time. */
function enableFixture(state: EnableState): ApiFixture {
  const enablePath = `/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}/enable`;
  return {
    catalog: () => [capability(state.enabled)],
    handle: (request, url, json) => {
      if (request.method() !== "POST" || url.pathname !== enablePath) return null;
      state.enableCalls += 1;
      if (state.failNextEnable) {
        state.failNextEnable = false;
        return json({ message: "simulated enable failure" }, 500);
      }
      state.enabled = true;
      return json({
        id: "00000000-0000-4000-8000-000000000019",
        accountId,
        workspaceId,
        capabilityId,
        kind: "mcp",
        status: "active",
        config: {},
        metadata: {},
        enabledAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      });
    },
  };
}

/** Slack with both ways to connect: the workspace's bot and a person's own account. */
function slackFixture(): ApiFixture {
  const provider = (id: string) => ({
    id,
    label: id,
    family: "slack",
    readiness: "available",
    ownership: ["workspace", "personal"],
    setup: ["oauth"],
  });
  const slackTools = {
    ...capability(false),
    id: "mcp:slack-tools",
    name: "Slack",
    providerDomain: "slack.com",
    mcpUrl: "https://mcp.slack.com/mcp",
    endpointUrl: "https://mcp.slack.com/mcp",
  };
  return {
    catalog: () => [capability(false), slackTools],
    handle: (_request, url, json) => {
      if (url.pathname.endsWith("/connect/catalog")) {
        return json([provider("slack-bot"), provider("slack-personal")]);
      }
      if (url.pathname.endsWith("/connections/slack-bot/bindings")) return json({ bindings: [] });
      if (url.pathname.endsWith("/connections/slack-bot/available")) {
        return json({ connections: [], organizationSharedConnectionIds: [] });
      }
      return null;
    },
  };
}

/** What a new chat and the schedule form read besides the capabilities answers. */
function chatFixture(url: URL, json: Json): Promise<void> | null {
  const permissions = [
    "workspace:admin",
    "workspace:read",
    "capabilities:manage",
    "connections:read",
    "connections:write",
    "sessions:create",
    "sessions:control",
    "sessions:read",
    "vaults:read",
    "secrets:read",
    "scheduled_tasks:manage",
  ];
  const subjectId = "browser-focus-subject";
  if (url.pathname === "/v1/access/me") {
    return json({
      mode: "configured",
      subjectId,
      subjectLabel: "Browser focus test",
      accountGrants: [
        { accountId, subjectId, role: "owner", permissions: ["account:admin", ...permissions] },
      ],
      workspaceGrants: [{ workspaceId, accountId, subjectId, permissions }],
      defaultAccountId: accountId,
      defaultWorkspaceId: workspaceId,
    });
  }
  if (url.pathname.endsWith("/new-session-draft")) {
    return json({
      revision: 0,
      text: "",
      resources: [],
      tools: [],
      toolsProvided: false,
      model: "gpt-5.6-sol",
      reasoningEffort: "low",
      latencyMode: "standard",
      options: {},
      selectionHistory: { projects: [] },
      updatedAt: null,
    });
  }
  if (url.pathname.endsWith("/session-tenancy/capabilities")) {
    return json({
      activated: true,
      canCreatePrivate: false,
      reason: "not_activated",
      defaultVisibility: "workspace",
    });
  }
  if (url.pathname.endsWith("/machines")) return json({ machines: [] });
  if (url.pathname.endsWith("/vaults")) return json([]);
  if (url.pathname.endsWith("/usage/me")) {
    return json({ error: { code: "not_found", message: "none" } }, 404);
  }
  if (url.pathname.endsWith("/agent-learning/read")) {
    return json({ settings: {}, version: 1, ownerKey: `workspace:${workspaceId}` });
  }
  return null;
}

async function installApi(page: Page, fixture: ApiFixture): Promise<void> {
  const workspaces = fixture.workspaces ?? [workspace()];
  const subjectId = "browser-focus-subject";
  const permissions = [
    "workspace:admin",
    "capabilities:manage",
    "connections:read",
    "connections:write",
  ];
  await page.route("http://127.0.0.1:9/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const json: Json = (body, status = 200) =>
      route.fulfill({
        status,
        headers: { "x-opengeni-api-contract": apiContractRevision },
        contentType: "application/json",
        body: JSON.stringify(body),
      });

    const handled = fixture.handle?.(request, url, json);
    if (handled) return await handled;

    if (url.pathname === "/v1/config/client") {
      return json({
        deploymentRevision: "capabilities-browser-test",
        apiContractRevision,
        defaultModel: "gpt-5.6-sol",
        allowedModels: ["gpt-5.6-sol"],
        models: [],
        defaultReasoningEffort: "low",
        allowedReasoningEfforts: ["low"],
        mcpServers: [],
        fileUploads: { enabled: false, maxSizeBytes: 1_048_576 },
        productAccessMode: "configured",
        auth: { mode: "none" },
        structuredServices: { fileSystem: false, git: false, terminalEvents: false },
      });
    }
    if (url.pathname === "/v1/access/me") {
      return json({
        mode: "configured",
        subjectId,
        subjectLabel: "Browser focus test",
        accountGrants: [
          {
            accountId,
            subjectId,
            role: "owner",
            permissions: ["account:admin", ...permissions],
          },
        ],
        workspaceGrants: workspaces.map(({ id }) => ({
          workspaceId: id,
          accountId,
          subjectId,
          permissions,
        })),
        defaultAccountId: accountId,
        defaultWorkspaceId: workspaceId,
      });
    }
    if (url.pathname === "/v1/inbox") return json({ items: [], needsYouCount: 0, unreadCount: 0 });
    if (url.pathname === "/v1/workspaces") return json(workspaces);

    const match = /^\/v1\/workspaces\/([^/]+)(?:\/(.+))?$/.exec(url.pathname);
    const current = workspaces.find(({ id }) => id === match?.[1]);
    if (!current) return json({});
    if (/^capabilities\/[^/]+\/tool-permissions$/.test(match?.[2] ?? "")) {
      return json({
        connectionId: "",
        serverId: "browser-focus",
        defaultPermission: null,
        tools: [],
        discoveryError: null,
        canManage: true,
      });
    }
    switch (match?.[2]) {
      case undefined:
        return json(current);
      case "capabilities":
        try {
          return await json({ items: await fixture.catalog(current.id), installations: [] });
        } catch (error) {
          return json({ message: String(error) }, error instanceof CatalogRejected ? 422 : 500);
        }
      case "connections":
      case "connections/accounts":
        return json({ connections: fixture.connections?.() ?? [] });
      case "connections/slack-bot/bindings":
        return json({ bindings: [] });
      case "integrations/definitions":
        return json({ definitions: [] });
      case "integrations":
        return json({ integrations: [] });
      case "capabilities/discovery/plugins":
        return json({ items: [], total: 0, nextOffset: null });
      case "skills/search":
        return json({
          provider: "skills_sh",
          query: url.searchParams.get("q") ?? "",
          items: [],
          nextCursor: null,
        });
      case "skills":
      case "skills/library":
        return json({ skills: [] });
      case "skills/content":
        return json({ skills: [], nextCursor: null });
      case "plugins":
        return json({ plugins: [] });
      case "agents":
        return json({ agents: [] });
      case "agent-templates":
      case "app-templates":
        return json({ templates: [] });
      case "app-packages/status":
        return json({ apps: [] });
      case "model-catalog":
        return json({ models: [] });
      case "knowledge/entries/search":
        return json({ entries: [], nextCursor: null, truncated: false });
      case "channels":
      case "connect/catalog":
      case "rigs":
      case "scheduled-tasks/attention":
      case "social/connections":
      case "variable-sets":
        return json([]);
      case "github/app":
        return json({
          configured: false,
          status: "disabled",
          missing: [],
          installUrl: null,
          installations: [],
        });
      case "sessions":
        return json({
          sessions: [],
          pinned: [],
          pinnedTruncated: false,
          nextCursor: null,
          filtersApplied: true,
          sortBy: url.searchParams.get("sortBy") ?? "updatedAt",
          archiveStatus: url.searchParams.get("archiveStatus") ?? "active",
          ...(url.searchParams.get("needsYouOnly") === "true" ? { needsYouOnly: true } : {}),
          ...(url.searchParams.get("includeTotals") === "true"
            ? { totals: { needsYouCount: 0, groups: [] } }
            : {}),
        });
      default:
        return json({});
    }
  });
}

/** Unreviewed public-registry items, which the page lists only in search results. */
function communityCatalog(prefix: string, size: number) {
  return Array.from({ length: size }, (_, index) => ({
    ...capability(false),
    id: `mcp:community-${index}`,
    source: "public_registry",
    name: `${prefix} ${index}`,
    metadata: {},
  }));
}

function workspace() {
  return {
    id: workspaceId,
    accountId,
    kind: "shared",
    name: "Focus Test Workspace",
    slug: "focus-test",
    externalSource: null,
    externalId: null,
    agentInstructions: null,
    settings: {},
    inferenceControl: {
      state: "active",
      revision: 0,
      reason: null,
      changedBy: null,
      changedAt: null,
    },
    defaultRigId: null,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

function capability(enabled: boolean) {
  return {
    id: capabilityId,
    accountId,
    workspaceId,
    kind: "mcp",
    source: "manual",
    name: capabilityName,
    description: "A browser-only capability used to verify focus restoration.",
    category: "integrations",
    tags: ["browser", "focus"],
    homepageUrl: "https://example.com/capability",
    endpointUrl: "https://example.com/mcp",
    installUrl: null,
    authModel: null,
    providerDomain: "example.com",
    surfaceType: "mcp",
    transport: "streamable-http",
    mcpUrl: "https://example.com/mcp",
    authKind: "none",
    credentialFacts: [],
    tier: "verified",
    provenance: "Browser focus regression fixture",
    logoAssetPath: null,
    importBatchId: null,
    stale: false,
    staleAt: null,
    tools: [],
    runtime: {
      available: true,
      mcpServerId: "browser-focus",
      transport: "streamable-http",
      notes: null,
    },
    lifecycle: {
      status: enabled ? "ready" : "available",
      readiness: enabled ? "ready" : "setup_required",
      detail: enabled ? "enabled" : "available",
      managedBy: "workspace",
    },
    actions: enabled ? ["configure", "disconnect", "inspect"] : ["install", "inspect"],
    enabled,
    enabledReason: enabled ? "explicit" : null,
    connectionRef: null,
    metadata: { curation: { featured: true, official: true } },
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

function mobbinCapability(mode: MobbinUiState["mode"]) {
  const enabled = mode !== "disconnected";
  return {
    id: mobbinCapabilityId,
    kind: "mcp",
    source: "registry",
    name: "Mobbin",
    description:
      "Search Mobbin’s library for real-world product screens, flows, and UI/UX references. Requires a paid Mobbin plan (Pro, Team, or Enterprise). Provider-managed usage credits apply.",
    category: "integrations",
    tags: ["mcp", "integration", "verified", "oauth2"],
    homepageUrl: "https://mobbin.com/mcp",
    endpointUrl: "https://api.mobbin.com/mcp",
    installUrl: "https://docs.mobbin.com/mcp/clients/overview",
    authModel: "credential_ref",
    providerDomain: "mobbin.com",
    surfaceType: "mcp",
    transport: "streamable-http",
    mcpUrl: "https://api.mobbin.com/mcp",
    authKind: "oauth2",
    credentialFacts: [],
    tier: "verified",
    provenance: "official:mcp-registry:com.mobbin/mobbin@1.0.1",
    logoAssetPath: null,
    importBatchId: "00000000-0000-4000-8000-000000000121",
    stale: false,
    staleAt: null,
    tools: [],
    runtime: {
      available: true,
      mcpServerId: "cap-integrations-sh-mobbin-com-browser-fixture",
      transport: "streamable-http",
      notes: "Requires a connected OAuth credential.",
      catalogTrust: { state: "trusted", reason: "verified_probe" },
    },
    lifecycle: {
      status:
        mode === "disconnected"
          ? "available"
          : mode === "connected"
            ? "connected"
            : "needs_attention",
      readiness:
        mode === "disconnected" ? "setup_required" : mode === "connected" ? "ready" : "attention",
      detail:
        mode === "disconnected"
          ? "OAuth connection required"
          : mode === "connected"
            ? "connected"
            : "signed out",
      managedBy: "workspace",
    },
    actions:
      mode === "disconnected"
        ? ["connect", "inspect"]
        : ["configure", "repair", "disconnect", "inspect"],
    enabled,
    enabledReason: enabled ? "explicit" : null,
    connectionRef: enabled
      ? { providerDomain: "mobbin.com", kind: "oauth2", subjectScope: "subject" }
      : null,
    metadata: {
      registry: "integrations.sh",
      providerDomain: "mobbin.com",
      scopesHint: ["openid"],
      logoSource: "generic_monogram",
      documentationUrl: "https://docs.mobbin.com/mcp/introduction",
      officialMcpRegistry: {
        name: "com.mobbin/mobbin",
        version: "1.0.1",
        status: "active",
        isLatest: true,
      },
      mcpProbe: { status: "real", reason: "auth_challenge", httpStatus: 401 },
    },
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

function mobbinConnections(mode: MobbinUiState["mode"]) {
  if (mode === "disconnected") return [];
  return [
    {
      id: mobbinConnectionId,
      accountId,
      workspaceId,
      subjectId: "browser-focus-subject",
      providerDomain: "mobbin.com",
      kind: "oauth2",
      status: mode === "connected" ? "active" : "needs_reauth",
      grantedScopes: ["openid"],
      expiresAt: null,
      lastRefreshAt: null,
      lastUsedAt: null,
      lastError: mode === "signed_out" ? "The sign-in expired." : null,
      version: 1,
      metadata: {},
      createdBySubjectId: "browser-focus-subject",
      updatedBySubjectId: "browser-focus-subject",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    },
  ];
}

function historicalAtlassianConnection() {
  const now = new Date(0).toISOString();
  return {
    id: "00000000-0000-4000-8000-000000000140",
    accountId,
    workspaceId,
    subjectId: "browser-focus-subject",
    providerDomain: "api.atlassian.com",
    kind: "oauth2",
    status: "active",
    grantedScopes: [],
    expiresAt: null,
    lastRefreshAt: null,
    lastUsedAt: null,
    lastError: null,
    version: 1,
    metadata: {
      credentialRole: "atlassian_knowledge",
      credentialLabel: "Atlassian read-only knowledge sync",
      atlassianAccountId: "historical-owner",
      displayName: "Historical Owner",
      email: "owner@example.test",
      sites: [
        {
          cloudId: "cloud-1",
          name: "Previous site",
          url: "https://fixture.atlassian.net",
          products: ["jira", "confluence"],
        },
      ],
      verifiedAt: now,
      accessMode: "readonly",
      lifecycle: { state: "active", recoverable: true, observedAt: now },
      selectedSources: [],
    },
    createdBySubjectId: "browser-focus-subject",
    updatedBySubjectId: "browser-focus-subject",
    createdAt: now,
    updatedAt: now,
  };
}
