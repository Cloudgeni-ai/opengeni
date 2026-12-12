import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import AxeBuilder from "@axe-core/playwright";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright";

import { INTEGRATION_DEFINITION_PRESENTATIONS } from "@opengeni/capabilities";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";
import { openCapabilitiesTab } from "./fixtures/capabilities-tabs";
import {
  OPENGENI_API_CONTRACT_REVISION,
  type ConnectorToolPermissionsResponse,
} from "@opengeni/sdk";
import { errorMessage } from "@opengeni/contracts/values";

const repoRoot = new URL("../..", import.meta.url).pathname;
const evidenceDir = new URL("../../.agent/evidence/capabilities-custom-api/", import.meta.url)
  .pathname;
const workspaceId = "00000000-0000-4000-8000-000000000617";
const accountId = "00000000-0000-4000-8000-000000000618";
const subjectId = "user:capabilities-browser";
const financeConnectionId = "00000000-0000-4000-8000-000000000619";
const salesConnectionId = "00000000-0000-4000-8000-000000000620";
const outlookConnectionId = "00000000-0000-4000-8000-000000000621";
const apiContractRevision = OPENGENI_API_CONTRACT_REVISION;
let webBaseUrl = "";
const consentUrl = "https://provider.fixture.invalid/consent";

type UiState = {
  canManage: boolean;
  connectionsUnavailable: boolean;
  dense: boolean;
  loading: boolean;
  /** Renders the curated Outlook Mail account as needing reauth (offers Reconnect). */
  unhealthyAccount?: boolean;
  mailInboxBinding: ReturnType<typeof mailInboxBinding> | null;
  oauthFailuresRemaining: number;
  connectStarts?: Array<{
    providerId: string;
    ownership: string;
    returnUrl: string;
    installationTarget: {
      instanceKey: string;
      displayName: string;
      expectedInstanceVersion?: number;
    };
    reconnectAccountId?: string;
  }>;
  oauthStarts: Array<{
    definitionId: string;
    ownership: "personal" | "workspace";
    returnPath: string;
  }>;
};

describe("custom API control center diagnostics", () => {
  const sessionsUrl = `http://127.0.0.1:9/v1/workspaces/${workspaceId}/sessions`;

  test("allows only the route-owned paged session requests cancelled during replacement", () => {
    for (const query of [
      "view=page&limit=50&parentSessionId=null&sortBy=updatedAt&archiveStatus=active",
      "archiveStatus=active&sortBy=updatedAt&parentSessionId=null&limit=50&view=page",
      "view=page&limit=4&parentSessionId=null&projection=summary&sortBy=updatedAt&archiveStatus=active&includePinned=false",
      "view=page&limit=4&parentSessionId=null&projection=summary&sortBy=updatedAt&archiveStatus=active&includePinned=false&includeTotals=true",
      "view=page&limit=1&projection=summary&pinsOnly=true",
      "view=page&limit=4&parentSessionId=null&projection=summary&sortBy=updatedAt&archiveStatus=active&includeTotals=true&includePinned=false&siteConversations=group",
      "view=page&limit=4&parentSessionId=null&projection=summary&sortBy=updatedAt&archiveStatus=active&scheduledRuns=group&includePinned=false&includeTotals=true&siteConversations=group",
      "view=page&limit=4&parentSessionId=null&projection=summary&sortBy=updatedAt&archiveStatus=active&scheduledRuns=group&includePinned=false",
      "view=page&limit=1&projection=summary&pinsOnly=true&siteConversations=include",
    ]) {
      expect(
        isExpectedSessionPageCancellation("GET", `${sessionsUrl}?${query}`, "net::ERR_ABORTED"),
      ).toBe(true);
    }
    expect(
      isExpectedSessionPageCancellation(
        "GET",
        `${sessionsUrl}?view=page&limit=50&parentSessionId=null`,
        "net::ERR_ABORTED",
      ),
    ).toBe(true);
    expect(
      isExpectedSessionPageCancellation(
        "GET",
        `${sessionsUrl}?parentSessionId=null&archivedOnly=true&limit=50&view=page`,
        "net::ERR_ABORTED",
      ),
    ).toBe(true);
    expect(
      isExpectedSessionPageCancellation(
        "GET",
        `${sessionsUrl}?pinsOnly=true&limit=1&view=page`,
        "net::ERR_ABORTED",
      ),
    ).toBe(true);
  });

  test("retains other request failures as diagnostics", () => {
    const query = "view=page&limit=50&parentSessionId=null&sortBy=updatedAt&archiveStatus=active";
    const totalsQuery =
      "view=page&limit=4&parentSessionId=null&projection=summary&sortBy=updatedAt&archiveStatus=active&includePinned=false&includeTotals=true";
    for (const [method, url, error] of [
      ["GET", `${sessionsUrl}?${totalsQuery}&unexpected=true`, "net::ERR_ABORTED"],
      ["GET", `${sessionsUrl}?${totalsQuery}&includeTotals=true`, "net::ERR_ABORTED"],
      [
        "GET",
        `${sessionsUrl}?${totalsQuery.replace("includeTotals=true", "includeTotals=false")}`,
        "net::ERR_ABORTED",
      ],
      ["POST", `${sessionsUrl}?${query}`, "net::ERR_ABORTED"],
      ["GET", `${sessionsUrl}?${query}`, "net::ERR_CONNECTION_RESET"],
      ["GET", `${sessionsUrl}?${query}&unexpected=true`, "net::ERR_ABORTED"],
      ["GET", `${sessionsUrl}?${query}&sortBy=updatedAt`, "net::ERR_ABORTED"],
      ["GET", `${sessionsUrl}?${query}&archivedOnly=true`, "net::ERR_ABORTED"],
      ["GET", `${sessionsUrl}?${query.replace("updatedAt", "name")}`, "net::ERR_ABORTED"],
      ["GET", `${sessionsUrl}?${query.replace("active", "all")}`, "net::ERR_ABORTED"],
      ["GET", `${sessionsUrl}?${query.replace("50", "51")}`, "net::ERR_ABORTED"],
      ["GET", `${sessionsUrl}?${query.replace("null", "other-session")}`, "net::ERR_ABORTED"],
      ["GET", `${sessionsUrl}?${query.replace("&archiveStatus=active", "")}`, "net::ERR_ABORTED"],
      ["GET", `${sessionsUrl.replace(workspaceId, accountId)}?${query}`, "net::ERR_ABORTED"],
      ["GET", `${sessionsUrl.replace(":9/", ":10/")}?${query}`, "net::ERR_ABORTED"],
      ["GET", `${sessionsUrl}/other?${query}`, "net::ERR_ABORTED"],
      ["GET", "not a URL", "net::ERR_ABORTED"],
    ]) {
      expect(isExpectedSessionPageCancellation(method!, url!, error!)).toBe(false);
    }
    expect(
      isExpectedSessionPageCancellation(
        "GET",
        `${sessionsUrl}?view=array&limit=50&parentSessionId=null`,
        "net::ERR_ABORTED",
      ),
    ).toBe(false);
    expect(
      isExpectedSessionPageCancellation(
        "GET",
        `${sessionsUrl}?view=page&limit=50&parentSessionId=null`,
        "net::ERR_CONNECTION_RESET",
      ),
    ).toBe(false);
    expect(
      isExpectedSessionPageCancellation(
        "POST",
        `${sessionsUrl}?view=page&limit=50&parentSessionId=null`,
        "net::ERR_ABORTED",
      ),
    ).toBe(false);
    expect(
      isExpectedSessionPageCancellation(
        "GET",
        `${sessionsUrl}?view=page&limit=50&parentSessionId=null&unexpected=true`,
        "net::ERR_ABORTED",
      ),
    ).toBe(false);
  });

  test("allows only the exact Teams bot status read the card replaces when the catalog refreshes", () => {
    const teamsBotUrl = `http://127.0.0.1:9/v1/workspaces/${workspaceId}/integrations/teams/bot`;
    expect(isExpectedTeamsBotStatusCancellation("GET", teamsBotUrl, "net::ERR_ABORTED")).toBe(true);
    for (const [method, url, error] of [
      ["PUT", teamsBotUrl, "net::ERR_ABORTED"],
      ["DELETE", teamsBotUrl, "net::ERR_ABORTED"],
      ["GET", teamsBotUrl, "net::ERR_CONNECTION_RESET"],
      ["GET", `${teamsBotUrl}?unexpected=true`, "net::ERR_ABORTED"],
      ["GET", `${teamsBotUrl}/link`, "net::ERR_ABORTED"],
      ["GET", teamsBotUrl.replace(workspaceId, accountId), "net::ERR_ABORTED"],
      ["GET", teamsBotUrl.replace(":9/", ":10/"), "net::ERR_ABORTED"],
      ["GET", "not a URL", "net::ERR_ABORTED"],
    ]) {
      expect(isExpectedTeamsBotStatusCancellation(method!, url!, error!)).toBe(false);
    }
  });
});

describe("custom API control center browser acceptance", () => {
  let browser: Browser;
  let web: StartedProcess;

  beforeAll(async () => {
    const webPort = await freePort();
    webBaseUrl = `http://127.0.0.1:${webPort}`;
    await mkdir(evidenceDir, { recursive: true });
    web = await startProcess(
      [
        "bun",
        "run",
        "vite",
        "dev",
        "--port",
        String(webPort),
        "--strictPort",
        "--host",
        "127.0.0.1",
      ],
      {
        cwd: `${repoRoot}/apps/web`,
        env: { VITE_API_BASE_URL: "http://127.0.0.1:9" },
        ready: async () =>
          (
            await fetch(webBaseUrl, {
              signal: AbortSignal.timeout(2_000),
            }).catch(() => null)
          )?.ok === true,
        timeoutMs: 45_000,
      },
    );
    const executablePath = existsSync("/usr/local/bin/chromium")
      ? "/usr/local/bin/chromium"
      : undefined;
    browser = await chromium.launch(executablePath ? { executablePath } : undefined);
  }, 90_000);

  afterAll(async () => {
    await Promise.allSettled([browser?.close(), web?.stop()]);
  }, 30_000);

  test("pass 1: desktop light shows two independently identified Linear instances", async () => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
    });
    const page = await context.newPage();
    const diagnostics = collectRuntimeDiagnostics(page);
    try {
      await installApi(page, readyState());
      await openCapabilities(page);
      await setTheme(page, "light");

      await expectCustomInstances(page);
      await expectText(page.locator('[data-custom-api-instance="finance"]'), "Finance credential");
      await expectText(page.locator('[data-custom-api-instance="sales"]'), "Sales credential");
      await assertAccessibleAndBounded(page, '[aria-labelledby="custom-apis-heading"]');
      await page.screenshot({
        path: `${evidenceDir}pass-1-desktop-light.png`,
        fullPage: true,
      });
      expect(diagnostics).toEqual([]);
    } catch (error) {
      throw new Error(
        `${errorMessage(error)}\nRuntime diagnostics:\n${diagnostics.join("\n") || "(none)"}`,
        { cause: error },
      );
    } finally {
      await context.close();
    }
  }, 60_000);

  test("pass 2: mobile light keeps cards and actions within the viewport", async () => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    try {
      await installApi(page, readyState());
      await openCapabilities(page);
      await setTheme(page, "light");

      await expectCustomInstances(page);
      const connect = page.getByRole("button", { name: "Connect custom API" });
      const box = await connect.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(36);
      await assertAccessibleAndBounded(page, '[aria-labelledby="custom-apis-heading"]');
      await page.screenshot({
        path: `${evidenceDir}pass-2-mobile-light.png`,
        fullPage: true,
      });
    } finally {
      await context.close();
    }
  }, 60_000);

  test("pass 3: failed unauthenticated GraphQL preview preserves context and opens auth", async () => {
    const context = await browser.newContext({
      viewport: { width: 1180, height: 900 },
    });
    const page = await context.newPage();
    try {
      await installApi(page, readyState());
      await openCapabilities(page);
      await page.getByRole("button", { name: "Connect custom API" }).click();
      const dialog = page.getByRole("dialog");
      await expectVisible(dialog);
      await dialog.getByLabel("API URL or domain").fill("linear.example.test/graphql");
      await dialog.getByRole("button", { name: "Find tools", exact: true }).click();

      await expectText(dialog, "GraphQL introspection requires authentication");
      await expectText(dialog, "Create a new Connection");
      await expectText(dialog, "Personal");
      await assertAccessibleAndBounded(page, '[role="dialog"]');
      await page.screenshot({
        path: `${evidenceDir}pass-3-auth-error.png`,
        fullPage: true,
      });

      await dialog.getByRole("button", { name: "Back" }).click();
      expect(await dialog.getByLabel("API URL or domain").inputValue()).toBe(
        "linear.example.test/graphql",
      );
    } finally {
      await context.close();
    }
  }, 60_000);

  test("pass 4: desktop dark update review keeps new tools opt-in", async () => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
    });
    const page = await context.newPage();
    try {
      await installApi(page, readyState());
      await openCapabilities(page);
      await setTheme(page, "dark");
      const finance = page.locator('[data-custom-api-instance="finance"]');
      await finance.getByRole("button", { name: "Check for updates" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "Find tools", exact: true }).click();

      await expectText(dialog, "Immutable preview ready");
      await expectText(dialog, "1 added, 0 removed, 2 unchanged tools");
      await expectText(dialog, "Tools installed for this exact instance (2/3)");
      expect(await dialog.getByLabel("Create issue").isChecked()).toBe(false);
      await assertAccessibleAndBounded(page, '[role="dialog"]');
      await page.screenshot({
        path: `${evidenceDir}pass-4-update-dark.png`,
        fullPage: true,
      });
    } finally {
      await context.close();
    }
  }, 60_000);

  test("pass 5: unavailable, permission, loading, and dense states stay truthful", async () => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
    });
    try {
      const unavailable = await context.newPage();
      await installApi(unavailable, {
        ...readyState(),
        connectionsUnavailable: true,
        dense: true,
      });
      await openCapabilities(unavailable);
      await expectText(
        unavailable.locator('[data-custom-api-instance="finance"]'),
        "Connection status unavailable",
      );
      await expectText(
        unavailable.locator('[data-custom-api-instance="finance"]'),
        "Connection data unavailable",
      );
      await expectText(
        unavailable.getByRole("heading", { name: "Linear — Operations 8" }),
        "Linear — Operations 8",
      );
      await assertAccessibleAndBounded(unavailable, '[aria-labelledby="custom-apis-heading"]');
      await unavailable.screenshot({
        path: `${evidenceDir}pass-5a-unavailable-dense.png`,
        fullPage: true,
      });

      const permission = await context.newPage();
      await installApi(permission, { ...readyState(), canManage: false });
      await openCapabilities(permission);
      expect(
        await permission.getByRole("button", { name: "Connect custom API" }).isDisabled(),
      ).toBe(true);
      expect(
        await permission
          .locator('[data-custom-api-instance="finance"]')
          .getByRole("button", { name: "Remove" })
          .isDisabled(),
      ).toBe(true);
      await permission.screenshot({
        path: `${evidenceDir}pass-5b-permission.png`,
        fullPage: true,
      });

      const loading = await context.newPage();
      await installApi(loading, { ...readyState(), loading: true });
      await loading.goto(`${webBaseUrl}/workspaces/${workspaceId}/capabilities`, {
        waitUntil: "domcontentloaded",
      });
      await expectVisible(loading.getByRole("status").filter({ hasText: "Loading connections" }));
      expect(await loading.getByRole("button", { name: "Refresh", exact: true }).count()).toBe(0);
      await loading.screenshot({
        path: `${evidenceDir}pass-5c-loading.png`,
        fullPage: true,
      });
    } finally {
      await context.close();
    }
  }, 90_000);

  test("pass 6: per-account facets configure and pause without exposing provider state", async () => {
    const context = await browser.newContext({
      viewport: { width: 1180, height: 960 },
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") pageErrors.push(message.text());
    });
    try {
      const state = readyState();
      await installApi(page, state);
      await openCapabilities(page);
      // Facets are reachable per exact account inside that provider's one row.
      const sheet = await openOutlookMailSheet(page);
      const account = sheet.locator('[data-integration-access-item="account-finance"]');
      await expectText(account, "Outlook Mail — Finance");
      await account
        .getByRole("button", {
          name: "Manage facets for Outlook Mail — Finance",
        })
        .click();
      const facets = account.locator('[data-integration-facets="account-finance"]');
      await expectText(facets, "Mail inbox");
      await expectText(facets, "Mail delivery");
      await expectText(facets, "Account identity");

      const inbox = account.locator('[data-integration-facet="mail-inbox"]');
      await inbox.getByRole("button", { name: "Configure" }).click();
      const dialog = page.locator('[data-slot="dialog-content"]').filter({ hasText: "Mail inbox" });
      await dialog.getByLabel("Folder").fill("INBOX");
      await dialog.getByLabel("Unread Only").check();
      await dialog.getByRole("button", { name: "Enable facet" }).click();
      await expectText(inbox, "Active");
      expect(JSON.stringify(state.mailInboxBinding)).not.toContain("history_id");

      await inbox.getByRole("button", { name: "Pause" }).click();
      await expectText(inbox, "Paused");
      await assertAccessibleAndBounded(page, "[data-capability-page]");
      await page.screenshot({
        path: `${evidenceDir}pass-6-account-facets.png`,
        fullPage: true,
      });
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);

  test("pass 7: shared Connect opens provider consent and retries one exact account", async () => {
    const context = await browser.newContext({
      viewport: { width: 1180, height: 960 },
    });
    const page = await context.newPage();
    const state = readyState();
    try {
      await installApi(page, state);
      await openCapabilities(page);
      await setTheme(page, "light");

      // Shared Connect keeps the exact account target and opens consent only
      // from the explicit user gesture, without a local account-naming form.
      let sheet = await openOutlookMailSheet(page);
      const addAccount = sheet.getByRole("button", {
        name: "Add account",
        exact: true,
      });
      await expectVisible(addAccount);
      await addAccount.click();
      await page.getByRole("radio", { name: "This workspace", exact: false }).check();
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      const [consent] = await Promise.all([
        context.waitForEvent("page"),
        page.getByRole("button", { name: "Authorize connection" }).click(),
      ]);
      await consent.waitForURL(consentUrl);
      await consent.close();
      expect(state.connectStarts).toHaveLength(1);
      const added = state.connectStarts![0]!.installationTarget;
      expect(added.instanceKey).toMatch(/^account-/);
      expect(added.instanceKey).not.toBe("account-finance");
      expect(added.displayName).toBe("Outlook Mail - Account 2");
      expect(added.expectedInstanceVersion).toBeUndefined();
      expect(state.connectStarts![0]).toMatchObject({
        providerId: "microsoft-outlook-mail",
        ownership: "workspace",
      });

      // Reconnect targets the exact existing account, keeping its instance key
      // and its optimistic version, and a failed start never creates one.
      const repair = await context.newPage();
      const repairState = {
        ...readyState(),
        unhealthyAccount: true,
        oauthFailuresRemaining: 1,
      };
      await installApi(repair, repairState);
      await openCapabilities(repair);
      sheet = await openOutlookMailSheet(repair);
      const account = sheet.locator('[data-integration-access-item="account-finance"]');
      await expectText(account, "Needs attention");
      await assertAccessibleAndBounded(repair, "[data-capability-page]");
      const reconnect = account.getByRole("button", { name: "Reconnect" });
      await reconnect.click();
      await expectVisible(repair.getByText("Could not start setup.", { exact: false }));
      expect(repairState.connectStarts).toHaveLength(1);
      // A failed start stays on the provider's own page, which its URL addresses.
      expect(repair.url()).toBe(
        `${webBaseUrl}/workspaces/${workspaceId}/plugins?open=integration%3Aoutlook-mail`,
      );
      await assertAccessibleAndBounded(repair, '[data-slot="dialog-content"]');
      await repair.screenshot({
        path: `${evidenceDir}pass-7-add-and-reconnect.png`,
        fullPage: true,
      });

      await repair.getByRole("button", { name: "Retry setup" }).click();
      const [retryConsent] = await Promise.all([
        context.waitForEvent("page"),
        repair.getByRole("button", { name: "Authorize connection" }).click(),
      ]);
      await retryConsent.waitForURL(consentUrl);
      await retryConsent.close();
      expect(repairState.connectStarts).toHaveLength(2);
      expect(repairState.connectStarts![0]!.installationTarget.instanceKey).toBe("account-finance");
      expect(repairState.connectStarts![1]!.installationTarget).toEqual({
        instanceKey: "account-finance",
        displayName: "Outlook Mail — Finance",
        expectedInstanceVersion: 2,
      });
      expect(repairState.connectStarts![1]).toMatchObject({
        providerId: "microsoft-outlook-mail",
        ownership: "workspace",
        reconnectAccountId: outlookConnectionId,
      });
    } finally {
      await context.close();
    }
  }, 60_000);

  test("pass 8: mobile permission-disabled journey remains usable and bounded", async () => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      colorScheme: "dark",
      forcedColors: "active",
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") pageErrors.push(message.text());
    });
    try {
      await installApi(page, { ...readyState(), canManage: false });
      await openCapabilities(page);
      await setTheme(page, "dark");

      const row = page
        .getByRole("region", { name: "Your connections", exact: true })
        .locator("button.og-capability-catalog-row")
        .filter({ has: page.locator("strong", { hasText: /^Outlook Mail$/ }) });
      await expectVisible(row);
      // The status line conveys connection state; healthy rows have no notice.
      expect(await row.count()).toBe(1);
      expect(await row.locator(".og-capability-catalog-notice").count()).toBe(0);
      // Keyboard journey: opening from the focused row must return focus to it.
      await row.focus();
      await row.press("Enter");
      const sheet = page.locator("[data-capability-page]");
      await expectVisible(sheet.getByRole("heading", { name: "Outlook Mail", exact: true }));
      // Read-only: the account is listed, but nothing here can mutate it.
      await expectText(
        sheet.locator('[data-integration-access-item="account-finance"]'),
        "Outlook Mail — Finance",
      );
      await expectText(sheet, "A workspace administrator manages these accounts.");
      expect(await sheet.getByRole("button", { name: "Add account", exact: true }).count()).toBe(0);
      expect(await sheet.getByRole("button", { name: "Remove" }).count()).toBe(0);
      // The provider opens as a page, so only its width is bounded by the viewport.
      const box = await sheet.boundingBox();
      expect(box?.width ?? 0).toBeLessThanOrEqual(390);
      await assertAccessibleAndBounded(page, "[data-capability-page]");
      await page.screenshot({
        path: `${evidenceDir}pass-8-mobile-permission-forced-colors.png`,
        fullPage: true,
      });

      // The page's back link returns to the catalog row.
      await page.getByRole("button", { name: "Capabilities", exact: true }).click();
      await sheet.waitFor({ state: "hidden" });
      await expectVisible(row);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
});

function readyState(): UiState {
  return {
    canManage: true,
    connectionsUnavailable: false,
    dense: false,
    loading: false,
    mailInboxBinding: null,
    oauthFailuresRemaining: 0,
    oauthStarts: [],
  };
}

function collectRuntimeDiagnostics(page: Page): string[] {
  const diagnostics: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") diagnostics.push(`console:${message.text()}`);
  });
  page.on("pageerror", (error) => diagnostics.push(`page:${error.message}`));
  page.on("requestfailed", (request) => {
    const errorText = request.failure()?.errorText ?? "failed";
    if (isExpectedSessionPageCancellation(request.method(), request.url(), errorText)) return;
    if (isExpectedTeamsBotStatusCancellation(request.method(), request.url(), errorText)) return;
    diagnostics.push(`request:${request.method()} ${request.url()} ${errorText}`);
  });
  return diagnostics;
}

// The Teams card re-reads its bot status when the capability catalog
// refreshes and cancels the read it replaces.
function isExpectedTeamsBotStatusCancellation(
  method: string,
  requestUrl: string,
  errorText: string,
): boolean {
  if (method !== "GET" || errorText !== "net::ERR_ABORTED") return false;
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return false;
  }
  return (
    url.origin === "http://127.0.0.1:9" &&
    url.pathname === `/v1/workspaces/${workspaceId}/integrations/teams/bot` &&
    url.search === ""
  );
}

function isExpectedSessionPageCancellation(
  method: string,
  requestUrl: string,
  errorText: string,
): boolean {
  if (method !== "GET" || errorText !== "net::ERR_ABORTED") return false;

  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return false;
  }
  if (
    url.origin !== "http://127.0.0.1:9" ||
    url.pathname !== `/v1/workspaces/${workspaceId}/sessions`
  ) {
    return false;
  }

  const actual = [...url.searchParams.entries()]
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join("&");
  return new Set([
    // Default root page on this fixture's capabilities route; keep exact keys and values.
    "archiveStatus=active&limit=50&parentSessionId=null&sortBy=updatedAt&view=page",
    "archiveStatus=active&includePinned=false&limit=4&parentSessionId=null&projection=summary&sortBy=updatedAt&view=page",
    "archiveStatus=active&includePinned=false&includeTotals=true&limit=4&parentSessionId=null&projection=summary&sortBy=updatedAt&view=page",
    // The rail groups Site conversations under their Site and includes them in pins.
    "archiveStatus=active&includePinned=false&limit=4&parentSessionId=null&projection=summary&siteConversations=group&sortBy=updatedAt&view=page",
    "archiveStatus=active&includePinned=false&includeTotals=true&limit=4&parentSessionId=null&projection=summary&siteConversations=group&sortBy=updatedAt&view=page",
    // The rail folds repeat automation runs into one row per automation.
    "archiveStatus=active&includePinned=false&limit=4&parentSessionId=null&projection=summary&scheduledRuns=group&sortBy=updatedAt&view=page",
    "archiveStatus=active&includePinned=false&includeTotals=true&limit=4&parentSessionId=null&projection=summary&scheduledRuns=group&sortBy=updatedAt&view=page",
    "archiveStatus=active&includePinned=false&limit=4&parentSessionId=null&projection=summary&scheduledRuns=group&siteConversations=group&sortBy=updatedAt&view=page",
    "archiveStatus=active&includePinned=false&includeTotals=true&limit=4&parentSessionId=null&projection=summary&scheduledRuns=group&siteConversations=group&sortBy=updatedAt&view=page",
    "limit=50&parentSessionId=null&view=page",
    "archivedOnly=true&limit=50&parentSessionId=null&view=page",
    "limit=1&pinsOnly=true&view=page",
    "limit=1&pinsOnly=true&projection=summary&view=page",
    "limit=1&pinsOnly=true&projection=summary&siteConversations=include&view=page",
  ]).has(actual);
}

async function openCapabilities(page: Page): Promise<void> {
  await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/capabilities`, {
    waitUntil: "networkidle",
  });
  await openCapabilitiesTab(page, "Connections");
  await expectVisible(page.getByRole("heading", { name: "Custom APIs" }));
}

/** Opens the one Outlook Mail provider row's page (its accounts live there). */
async function openOutlookMailSheet(page: Page) {
  // These fixtures have a connected account; an unhealthy one adds a notice
  // to the same row.
  const row = page
    .getByRole("region", { name: "Your connections", exact: true })
    .locator("button.og-capability-catalog-row")
    .filter({ has: page.locator("strong", { hasText: /^Outlook Mail$/ }) });
  await expectVisible(row);
  await row.click();
  const sheet = page.locator("[data-capability-page]");
  await expectVisible(sheet.getByRole("heading", { name: "Outlook Mail", exact: true }));
  return sheet;
}

async function expectCustomInstances(page: Page): Promise<void> {
  await expectVisible(page.getByRole("heading", { name: "Linear — Finance" }));
  await expectVisible(page.getByRole("heading", { name: "Linear — Sales" }));
  expect(await page.locator("[data-custom-api-instance]").count()).toBe(2);
}

async function installApi(page: Page, state: UiState): Promise<void> {
  let connectAttempt: unknown;
  await page.context().route(consentUrl, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><title>Provider consent</title><h1>Provider consent</h1>",
    }),
  );
  await page.route(`${webBaseUrl}/provider-consent`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><title>Provider consent</title><h1>Provider consent</h1>",
    }),
  );
  await page.route("http://127.0.0.1:9/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = { "x-opengeni-api-contract": apiContractRevision };
    const json = (body: unknown, status = 200) =>
      route.fulfill({
        status,
        headers,
        contentType: "application/json",
        body: JSON.stringify(body),
      });

    if (url.pathname === "/v1/inbox" && request.method() === "GET") {
      return json({ items: [], needsYouCount: 0, unreadCount: 0 });
    }
    if (url.pathname === "/v1/config/client") {
      return json({
        deploymentRevision: "capabilities-browser",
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
        structuredServices: {
          fileSystem: false,
          git: false,
          terminalEvents: false,
        },
      });
    }
    if (url.pathname === "/v1/access/me") return json(access(state.canManage));
    if (
      url.pathname ===
      `/v1/workspaces/${workspaceId}/capabilities/api%3Amicrosoft-outlook-mail/tool-permissions`
    ) {
      expect(request.method()).toBe("GET");
      const selectedConnection = url.searchParams.get("connectionId");
      if (selectedConnection !== null) expect(selectedConnection).toBe(outlookConnectionId);
      const selectedInstance = url.searchParams.get("instanceKey");
      if (selectedInstance !== null) expect(selectedInstance).toBe("account-finance");
      return json({
        connectionId: outlookConnectionId,
        serverId: "api:microsoft-outlook-mail",
        instanceKey: "account-finance",
        accountLabel: "Outlook Mail — Finance",
        defaultPermission: null,
        tools: [],
        discoveryError: null,
        canManage: state.canManage,
        appliesTo: "next_attempt",
        revision: "fixture-permissions-1",
        accounts: [
          {
            connectionId: outlookConnectionId,
            instanceKey: "account-finance",
            label: "Outlook Mail — Finance",
            scope: "workspace",
          },
        ],
      } satisfies ConnectorToolPermissionsResponse);
    }
    if (url.pathname === `/v1/workspaces/${workspaceId}/connect/attempts`) {
      if (request.method() === "GET") return json([]);
      const input = request.postDataJSON();
      (state.connectStarts ??= []).push(input);
      if (state.oauthFailuresRemaining > 0) {
        state.oauthFailuresRemaining -= 1;
        return json({ message: "Synthetic setup start failed" }, 503);
      }
      connectAttempt = {
        id: "fixture-connect",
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
      return json(connectAttempt);
    }
    if (url.pathname === `/v1/workspaces/${workspaceId}/connect/attempts/fixture-connect`)
      return json(connectAttempt);
    if (url.pathname === `/v1/workspaces/${workspaceId}/connect/catalog`)
      return json([
        {
          id: "microsoft-outlook-mail",
          label: "Outlook Mail",
          family: "microsoft",
          readiness: "available",
          ownership: ["workspace", "personal"],
          setup: ["oauth"],
        },
      ]);
    if (url.pathname === "/v1/workspaces") return json([workspace()]);
    if (url.pathname === `/v1/workspaces/${workspaceId}/channels`) return json([]);
    if (url.pathname === `/v1/workspaces/${workspaceId}/capabilities`) {
      return json({ items: [], installations: [] });
    }
    if (url.pathname === `/v1/workspaces/${workspaceId}/connections/slack-bot/bindings`) {
      return json({ bindings: [] });
    }
    if (url.pathname === `/v1/workspaces/${workspaceId}/connections`) {
      if (state.connectionsUnavailable)
        return json({ message: "Connection data unavailable" }, 503);
      return json({ connections: connections(state.dense) });
    }

    if (url.pathname === `/v1/workspaces/${workspaceId}/skills/search`)
      return json({ items: [], nextCursor: null });
    if (url.pathname === `/v1/workspaces/${workspaceId}/skills`) return json({ skills: [] });
    if (url.pathname === `/v1/workspaces/${workspaceId}/app-packages/status`)
      return json({ apps: [] });
    if (url.pathname === `/v1/workspaces/${workspaceId}/skills/content`)
      return json({ skills: [], nextCursor: null });
    if (url.pathname === `/v1/workspaces/${workspaceId}/plugins`) return json({ plugins: [] });
    if (url.pathname === `/v1/workspaces/${workspaceId}/capabilities/discovery/plugins`)
      return json({ items: [], total: 0, nextOffset: null });
    if (url.pathname === `/v1/workspaces/${workspaceId}/variable-sets`) return json([]);
    if (url.pathname === `/v1/workspaces/${workspaceId}/rigs`) return json([]);
    if (url.pathname === `/v1/workspaces/${workspaceId}/github/app`) {
      return json({
        configured: false,
        status: "disabled",
        missing: [],
        installUrl: null,
        installations: [],
      });
    }
    if (url.pathname === `/v1/workspaces/${workspaceId}/sessions`) {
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
    }
    if (url.pathname === `/v1/workspaces/${workspaceId}/integrations/definitions`) {
      if (state.loading) await new Promise((resolve) => setTimeout(resolve, 8_000));
      return json({ definitions: integrationDefinitions() });
    }
    if (url.pathname === `/v1/workspaces/${workspaceId}/integrations`) {
      if (state.loading) await new Promise((resolve) => setTimeout(resolve, 8_000));
      return json({
        integrations: instances(state.dense, state.unhealthyAccount === true),
      });
    }
    if (
      request.method() === "POST" &&
      url.pathname === `/v1/workspaces/${workspaceId}/integrations/oauth/start`
    ) {
      state.oauthStarts.push(
        request.postDataJSON() as {
          definitionId: string;
          ownership: "personal" | "workspace";
          returnPath: string;
        },
      );
      if (state.oauthFailuresRemaining > 0) {
        state.oauthFailuresRemaining -= 1;
        return json({ message: "provider-oauth-debug-body" }, 503);
      }
      return json({ authorizationUrl: `${webBaseUrl}/provider-consent` });
    }
    if (
      request.method() === "GET" &&
      url.pathname.endsWith(
        "/integrations/api%3Amicrosoft-outlook-mail/instances/account-finance/facets",
      )
    ) {
      return json(mailFacets(state));
    }
    if (url.pathname.endsWith("/facets/mail-inbox")) {
      if (request.method() === "PUT") {
        const body = request.postDataJSON() as {
          displayName: string;
          config: Record<string, unknown>;
        };
        state.mailInboxBinding = mailInboxBinding(
          state.mailInboxBinding?.version ? state.mailInboxBinding.version + 1 : 1,
          "active",
          body.config,
        );
        return json({
          capabilityId: "api:microsoft-outlook-mail",
          instanceKey: "account-finance",
          facetKey: "mail-inbox",
          status: "configured",
          binding: state.mailInboxBinding,
        });
      }
      if (request.method() === "DELETE") {
        state.mailInboxBinding = state.mailInboxBinding
          ? {
              ...state.mailInboxBinding,
              status: "disabled",
              version: state.mailInboxBinding.version + 1,
            }
          : null;
        return json({
          capabilityId: "api:microsoft-outlook-mail",
          instanceKey: "account-finance",
          facetKey: "mail-inbox",
          status: "removed",
          binding: state.mailInboxBinding,
          remainingOwners: [],
        });
      }
    }
    if (request.method() === "POST" && url.pathname.endsWith("/facets/mail-inbox/pause")) {
      state.mailInboxBinding = {
        ...state.mailInboxBinding!,
        status: "paused",
        version: state.mailInboxBinding!.version + 1,
      };
      return json({
        capabilityId: "api:microsoft-outlook-mail",
        instanceKey: "account-finance",
        facetKey: "mail-inbox",
        status: "paused",
        binding: state.mailInboxBinding,
      });
    }
    if (request.method() === "POST" && url.pathname.endsWith("/facets/mail-inbox/resume")) {
      state.mailInboxBinding = {
        ...state.mailInboxBinding!,
        status: "active",
        version: state.mailInboxBinding!.version + 1,
      };
      return json({
        capabilityId: "api:microsoft-outlook-mail",
        instanceKey: "account-finance",
        facetKey: "mail-inbox",
        status: "active",
        binding: state.mailInboxBinding,
      });
    }
    if (
      request.method() === "POST" &&
      url.pathname === `/v1/workspaces/${workspaceId}/integrations/preview`
    ) {
      const body = request.postDataJSON() as {
        connectionId?: string;
        source: unknown;
      };
      if (!body.connectionId) {
        return json({ message: "GraphQL introspection requires authentication" }, 422);
      }
      return json(preview());
    }
    return json({});
  });
}

function access(canManage: boolean) {
  const workspacePermissions = canManage
    ? [
        "workspace:admin",
        "capabilities:read",
        "capabilities:write",
        "connections:read",
        "connections:write",
      ]
    : ["capabilities:read", "connections:read"];
  return {
    mode: "configured",
    subjectId,
    subjectLabel: "Capabilities browser",
    accountGrants: [
      {
        accountId,
        subjectId,
        role: canManage ? "owner" : "member",
        permissions: workspacePermissions,
      },
    ],
    workspaceGrants: [{ workspaceId, accountId, subjectId, permissions: workspacePermissions }],
    defaultAccountId: accountId,
    defaultWorkspaceId: workspaceId,
  };
}

function workspace() {
  return {
    id: workspaceId,
    accountId,
    kind: "shared",
    name: "API Acceptance Workspace",
    slug: "api-acceptance",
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
    createdAt: "2026-08-10T00:00:00.000Z",
    updatedAt: "2026-08-10T00:00:00.000Z",
  };
}

function integrationDefinitions() {
  const scopes: Record<string, string[]> = {
    "google-drive": ["openid", "email", "profile", "https://www.googleapis.com/auth/drive"],
    "microsoft-outlook-mail": [
      "offline_access",
      "User.Read",
      "Mail.ReadWrite",
      "Mail.Send",
      "MailboxSettings.ReadWrite",
    ],
    "microsoft-outlook-calendar": ["offline_access", "User.Read", "Calendars.ReadWrite"],
    "microsoft-outlook-contacts": [
      "offline_access",
      "User.Read",
      "Contacts.ReadWrite",
      "People.Read.All",
    ],
    "microsoft-onedrive": [
      "offline_access",
      "User.Read",
      "Files.ReadWrite.All",
      "Sites.ReadWrite.All",
    ],
  };
  return [
    ["google-drive", "Google Drive", "google", "www.googleapis.com"],
    ["microsoft-outlook-mail", "Outlook Mail", "microsoft", "graph.microsoft.com"],
    ["microsoft-outlook-calendar", "Outlook Calendar", "microsoft", "graph.microsoft.com"],
    ["microsoft-outlook-contacts", "Outlook Contacts", "microsoft", "graph.microsoft.com"],
    ["microsoft-onedrive", "OneDrive", "microsoft", "graph.microsoft.com"],
  ].map(([id, name, providerId, providerDomain]) => ({
    id,
    name,
    summary: `${name} Integration Definition`,
    protocol: "openapi",
    provider: { id: providerId, domain: providerDomain },
    authentication: { kind: "oauth2", scopes: scopes[id!] ?? [] },
    ...(INTEGRATION_DEFINITION_PRESENTATIONS[id!]
      ? { presentation: INTEGRATION_DEFINITION_PRESENTATIONS[id!] }
      : {}),
    facets: id === "microsoft-outlook-mail" ? mailFacetDefinitions() : [],
  }));
}

function connections(dense: boolean) {
  const values = [
    connection(financeConnectionId, "Finance credential", null),
    connection(salesConnectionId, "Sales credential", subjectId),
    {
      ...connection(outlookConnectionId, "Outlook Finance credential", subjectId),
      providerDomain: "graph.microsoft.com",
      grantedScopes: ["Mail.ReadWrite", "Mail.Send"],
    },
  ];
  if (dense) {
    for (let index = 3; index <= 8; index += 1) {
      values.push(
        connection(
          `00000000-0000-4000-8000-${String(620 + index).padStart(12, "0")}`,
          `Operations ${index} credential`,
          null,
        ),
      );
    }
  }
  return values;
}

function connection(id: string, credentialLabel: string, subject: string | null) {
  return {
    id,
    accountId,
    workspaceId,
    subjectId: subject,
    providerDomain: "linear.example.test",
    kind: "oauth2",
    status: "active",
    grantedScopes: ["issues:read", "issues:write"],
    expiresAt: null,
    lastRefreshAt: null,
    lastUsedAt: null,
    lastError: null,
    version: 1,
    metadata: { credentialLabel },
    createdBySubjectId: subjectId,
    updatedBySubjectId: subjectId,
    createdAt: "2026-08-10T00:00:00.000Z",
    updatedAt: "2026-08-10T00:00:00.000Z",
  };
}

function instances(dense: boolean, unhealthyAccount = false) {
  const values = [
    instance("finance", "Linear — Finance", financeConnectionId, "workspace"),
    instance("sales", "Linear — Sales", salesConnectionId, "personal"),
    {
      ...instance("account-finance", "Outlook Mail — Finance", outlookConnectionId, "workspace"),
      capabilityId: "api:microsoft-outlook-mail",
      pluginKey: "integration/microsoft-outlook-mail",
      serverId: "api_microsoft_outlook_mail_account_finance",
      name: "Outlook Mail — Finance",
      description: "Messages, folders, attachments, settings, and sending mail.",
      protocol: "openapi",
      definitionId: "microsoft-outlook-mail",
      definitionProvenance: "curated",
      providerDomain: "graph.microsoft.com",
      baseUrl: "https://graph.microsoft.com/v1.0/",
      sourceUrl: "https://graph.microsoft.com/v1.0/$metadata",
      connected: !unhealthyAccount,
      allowedTools: ["outlook_mail_messages_list", "outlook_mail_messages_send"],
      revisionId: "openapi:outlook-mail-v1",
      contentSha256: "c".repeat(64),
    },
  ];
  if (dense) {
    for (let index = 3; index <= 8; index += 1) {
      values.push(
        instance(
          `operations-${index}`,
          `Linear — Operations ${index}`,
          `00000000-0000-4000-8000-${String(620 + index).padStart(12, "0")}`,
          "workspace",
        ),
      );
    }
  }
  return values;
}

function mailFacetDefinitions() {
  return [
    {
      facetKey: "mail-inbox",
      kind: "inbound_trigger",
      configSchema: {
        type: "object",
        properties: {
          folder: { type: "string", minLength: 1, maxLength: 256 },
          unreadOnly: { type: "boolean" },
        },
        additionalProperties: false,
      },
      capabilities: {
        provider: "microsoft-outlook-mail",
        connectionRequired: true,
        cursor: "history_id",
      },
    },
    {
      facetKey: "mail-delivery",
      kind: "delivery_destination",
      configSchema: {
        type: "object",
        properties: {
          fromAlias: { type: "string", minLength: 1, maxLength: 512 },
        },
        additionalProperties: false,
      },
      capabilities: {
        provider: "microsoft-outlook-mail",
        connectionRequired: true,
        delivery: "email",
      },
    },
    {
      facetKey: "account-identity",
      kind: "identity_link",
      configSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      capabilities: { provider: "microsoft", connectionRequired: true },
    },
  ];
}

function mailFacets(state: UiState) {
  return {
    capabilityId: "api:microsoft-outlook-mail",
    instanceKey: "account-finance",
    providerDomain: "graph.microsoft.com",
    connectionId: outlookConnectionId,
    facets: mailFacetDefinitions().map((definition) => ({
      definition,
      binding: definition.facetKey === "mail-inbox" ? state.mailInboxBinding : null,
    })),
  };
}

function mailInboxBinding(
  version: number,
  status: "active" | "paused" | "disabled",
  config: Record<string, unknown>,
) {
  return {
    id: "00000000-0000-4000-8000-000000000622",
    facetKey: "mail-inbox",
    kind: "inbound_trigger" as const,
    bindingKey: "account-finance",
    displayName: "Outlook Mail — Finance — Mail inbox",
    connectionId: outlookConnectionId,
    status,
    config,
    version,
    hasCursor: false,
    lastSuccessAt: null,
    lastErrorCode: null,
    createdAt: "2026-08-11T00:00:00.000Z",
    updatedAt: "2026-08-11T00:00:00.000Z",
    directlyOwned: true,
    owners: [
      {
        kind: "direct" as const,
        id: "facet:d358a95c79124370ff2e8e3c9d366cd95ff8ddf1f30dfde2c79dffc61d3627af",
        removable: true,
      },
    ],
  };
}

function instance(
  instanceKey: string,
  displayName: string,
  connectionId: string,
  ownership: "workspace" | "personal",
) {
  return {
    capabilityId: "api:linear-like",
    pluginKey: "integration/linear-like",
    installationVersion: 4,
    instanceId: `00000000-0000-4000-8000-${String(instanceKey.length + displayName.length).padStart(12, "0")}`,
    instanceKey,
    displayName,
    instanceVersion: 2,
    serverId: `api_linear_like_${instanceKey.replaceAll("-", "_")}`,
    name: displayName,
    description: "Linear-like deterministic GraphQL API",
    protocol: "graphql",
    definitionId: "linear-like",
    definitionProvenance: "workspace",
    providerDomain: "linear.example.test",
    baseUrl: "https://linear.example.test/graphql",
    sourceUrl: "https://linear.example.test/graphql",
    connected: true,
    requiresConnection: true,
    connectionId,
    ownership,
    allowedTools: ["issues_list", "issues_update"],
    toolCount: 2,
    approvalRequiredToolCount: 1,
    revisionId: "graphql:linear-v1",
    contentSha256: "a".repeat(64),
  };
}

function preview() {
  return {
    source: {
      kind: "graphql",
      endpoint: "https://linear.example.test/graphql",
      name: "Linear — Finance",
    },
    definitionId: "linear-like",
    definitionProvenance: "workspace",
    protocol: "graphql",
    capabilityId: "api:linear-like",
    pluginKey: "integration/linear-like",
    serverId: "api_linear_like",
    name: "Linear-like API",
    description: "Linear-like deterministic GraphQL API",
    provider: null,
    providerDomain: "linear.example.test",
    baseUrl: "https://linear.example.test/graphql",
    sourceUrl: "https://linear.example.test/graphql",
    revisionId: "graphql:linear-v2",
    contentSha256: "b".repeat(64),
    auth: {
      kind: "oauth2",
      providerDomain: "linear.example.test",
      scopes: ["issues:read", "issues:write"],
    },
    connectionId: financeConnectionId,
    connectionOwnership: "workspace",
    tools: [
      tool("issues_list", "List issues", "read", "never"),
      tool("issues_update", "Update issue", "write", "ask"),
      tool("issues_create", "Create issue", "write", "ask"),
    ],
    warnings: ["One new write tool requires explicit opt-in."],
  };
}

function tool(id: string, name: string, safety: "read" | "write", approvalMode: "never" | "ask") {
  return {
    id,
    operationKey: id.replaceAll("_", "."),
    name,
    description: `${name} through the Linear-like emulator.`,
    safety,
    approvalMode,
    deprecated: false,
  };
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.evaluate(async (nextTheme) => {
    document.documentElement.setAttribute("data-og-theme", nextTheme);
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  }, theme);
}

async function assertAccessibleAndBounded(page: Page, selector: string): Promise<void> {
  const axe = await new AxeBuilder({ page }).include(selector).analyze();
  expect(axe.violations).toEqual([]);
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <= window.innerWidth &&
        document.body.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
}

async function expectVisible(locator: import("playwright").Locator): Promise<void> {
  await locator.waitFor({ state: "visible", timeout: 15_000 });
}

async function expectText(locator: import("playwright").Locator, expected: string): Promise<void> {
  await locator.filter({ hasText: expected }).waitFor({ state: "visible", timeout: 15_000 });
  expect((await locator.textContent()) ?? "").toContain(expected);
}
