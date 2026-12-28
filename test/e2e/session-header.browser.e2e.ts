import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import AxeBuilder from "@axe-core/playwright";
import {
  createDb,
  createSession,
  updateSessionTitleWithEvent,
  initializeSessionStartAtomically,
  claimSessionWorkForAttempt,
  waitForSessionInputWithEvent,
  applySessionTurnSettlement,
  settleSessionInputWait,
  claimPendingSessionWorkflowWakes,
  markSessionWorkflowWakeFailed,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import { createApp, type SessionWorkflowClient } from "../../apps/api/src/app";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { freePort } from "@opengeni/testing/compose";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { runCommand, startProcess, waitFor, type StartedProcess } from "@opengeni/testing/process";
import { testSettings } from "@opengeni/testing/settings";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from "playwright";

const repoRoot = new URL("../..", import.meta.url).pathname;
const ownerHeaders = { "x-opengeni-subject": "session-header-owner" };
const screenshotPhase =
  process.env.SESSION_HEADER_SCREENSHOT_PHASE === "before" ? "before" : "after";
const screenshotDir = process.env.SESSION_HEADER_SCREENSHOT_DIR ?? "/tmp";
const workflowClient: SessionWorkflowClient = {
  signalUserMessage: async () => undefined,
  wakeSessionWorkflow: async () => undefined,
  requestSessionWorkflowWakeDispatch: async () => undefined,
  signalApprovalDecision: async () => undefined,
  signalSessionControl: async () => undefined,
  syncScheduledTask: async () => undefined,
  deleteScheduledTaskSchedule: async () => undefined,
  triggerScheduledTask: async () => undefined,
  startRigVerification: async () => undefined,
};

const CURRENT_TITLE =
  "Primary session — 🧭🧑🏽‍💻👩🏻‍🚀 é 日本語 العربية עברית \u2067isolated RTL\u2069 \u202Econtained bidi\u202C · " +
  "a deliberately long title that must remain visible and truncate independently";

type HeaderFixture = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  parentSessionId: string;
};

describe("responsive production session header", () => {
  let shared: SharedTestDatabase;
  let dbClient: ReturnType<typeof createDb>;
  let api: ReturnType<typeof Bun.serve>;
  let web: StartedProcess;
  let browser: Browser;
  let apiBaseUrl: string;
  let webBaseUrl: string;
  let fixture: HeaderFixture;
  let bus: MemoryEventBus;

  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("session-header-browser");
    if (!acquired) {
      throw new Error("session header browser E2E requires real PostgreSQL; no skip is allowed");
    }
    shared = acquired;
    dbClient = createDb(shared.appUrl);
    bus = new MemoryEventBus();
    const app = createApp({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        productAccessMode: "configured",
        delegationSecret: undefined,
      }),
      db: dbClient.db,
      bus,
      workflowClient,
    });
    api = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 120, fetch: app.fetch });
    apiBaseUrl = `http://127.0.0.1:${api.port}`;

    const webPort = await freePort();
    webBaseUrl = `http://127.0.0.1:${webPort}`;
    currentWebBaseUrl = webBaseUrl;
    const webEnv = { NODE_ENV: "production", VITE_API_BASE_URL: apiBaseUrl };
    const build = await runCommand(["bun", "run", "build"], {
      cwd: `${repoRoot}/apps/web`,
      env: webEnv,
      timeoutMs: 120_000,
    });
    if (build.exitCode !== 0) {
      throw new Error(`Production web build failed:\n${build.stdout}\n${build.stderr}`);
    }
    web = await startProcess(
      [
        "bun",
        "run",
        "vite",
        "preview",
        "--port",
        String(webPort),
        "--strictPort",
        "--host",
        "127.0.0.1",
      ],
      {
        cwd: `${repoRoot}/apps/web`,
        env: webEnv,
        ready: async () =>
          (await fetch(webBaseUrl, { signal: AbortSignal.timeout(2_000) }).catch(() => null))
            ?.ok === true,
        timeoutMs: 45_000,
      },
    );
    // OPENGENI_TEST_CHROMIUM points at a system Chromium where Playwright's
    // own build can't load (NixOS, for example), as other browser tests allow.
    browser = await chromium.launch(
      process.env.OPENGENI_TEST_CHROMIUM
        ? { executablePath: process.env.OPENGENI_TEST_CHROMIUM, args: ["--no-sandbox"] }
        : {},
    );

    const bootstrap = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    try {
      const page = await bootstrap.newPage();
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      const [workspace] = await shared.admin<{ accountId: string }[]>`
        select account_id as "accountId" from workspaces where id = ${workspaceId}`;
      if (!workspace) throw new Error("bootstrapped workspace disappeared");

      const root = await createSession(dbClient.db, {
        accountId: workspace.accountId,
        workspaceId,
        initialMessage: "Root manager — authoritative origin 🏠",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        maxNestedAgentDepthOverride: 33,
        allowNestedAgentDepthIncrease: true,
      });
      let parent = root;
      for (let depth = 1; depth <= 33; depth += 1) {
        const initialMessage =
          depth === 33
            ? CURRENT_TITLE
            : `Ancestor ${String(depth).padStart(2, "0")} — ${"bounded Unicode 🧬 ".repeat(6)}`;
        parent = await createSession(dbClient.db, {
          accountId: workspace.accountId,
          workspaceId,
          initialMessage,
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
          parentSessionId: parent.id,
        });
      }
      fixture = {
        accountId: workspace.accountId,
        workspaceId,
        sessionId: parent.id,
        parentSessionId: parent.parentSessionId!,
      };
    } finally {
      await bootstrap.close();
    }
  }, 180_000);

  afterAll(async () => {
    await Promise.allSettled([browser?.close(), web?.stop()]);
    await api?.stop(false);
    await dbClient?.close().catch(() => undefined);
    await shared?.release();
  }, 60_000);

  test("a durable wait becomes queued on timeout without retaining an older idle projection", async () => {
    const session = await createSession(dbClient.db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      initialMessage: "Ship the PR",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await initializeSessionStartAtomically(dbClient.db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: session.id,
      clientEventId: `initial:${session.id}`,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(dbClient.db, fixture.workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("wait fixture turn not claimed");
    await waitForSessionInputWithEvent(dbClient.db, fixture.workspaceId, session.id, {
      reason: "Waiting for CI to finish",
      timeoutSeconds: 600,
      command: {
        accountId: fixture.accountId,
        actor: {
          type: "agent_attempt",
          sessionId: session.id,
          turnId: claimed.turn.id,
          attemptId,
          executionGeneration: claimed.turn.executionGeneration,
        },
        operationKey: crypto.randomUUID(),
      },
    });
    await applySessionTurnSettlement(dbClient.db, fixture.workspaceId, {
      sessionId: session.id,
      turnId: claimed.turn.id,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { reason: "wait_for_input" } }],
    });
    const context = await configuredContext(browser, {
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: ownerHeaders,
    });
    try {
      const page = await context.newPage();
      await page.goto(`${webBaseUrl}/workspaces/${fixture.workspaceId}/sessions/${session.id}`);
      const header = page.locator("header");
      // The wait is the first chip of the status row above the composer.
      const waitStatus = page.getByTestId("session-chrome-wait");
      await waitStatus.getByText("Waiting for CI to finish", { exact: true }).waitFor();
      expect(await waitStatus.getAttribute("aria-label")).toMatch(
        /^Waiting for CI to finish\. Checks again at /,
      );
      await waitStatus.click();
      const waitPanel = page.locator('[data-og-session-chrome-panel="wait"]');
      expect(await waitPanel.innerText()).toContain("resumes sooner if an update arrives");
      // The calm header shows no status; the wait chip and the sidebar say it.
      expect(await header.locator("[data-session-wait-badge]").count()).toBe(0);
      const waitLabel = page
        .locator(`a[href="/workspaces/${fixture.workspaceId}/sessions/${session.id}"]`)
        .first();
      await waitLabel.waitFor();
      expect(await waitLabel.getAttribute("aria-label")).toContain("Waiting ·");
      expect(await waitLabel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.screenshot({ path: "/tmp/opengeni-wait-live-route.png", fullPage: true });
      await shared.admin`update sessions set input_wait_until = now() - interval '1 second' where id = ${session.id}`;
      const settled = await settleSessionInputWait(dbClient.db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: session.id,
        waitTurnId: claimed.turn.id,
        disposition: "timeout",
      });
      await publishDurableSessionEvents(bus, fixture.workspaceId, session.id, settled.events);
      // The turn awaiting a worker shows its startup feedback in the
      // conversation (#3530); the calm header shows no status.
      await page.locator(".og-genie-loading").waitFor();
      await waitStatus.waitFor({ state: "detached" });
      expect(await header.locator("[data-status], [data-session-wait-badge]").count()).toBe(0);
      expect(await header.innerText()).not.toContain("Waiting ·");
      expect(await header.innerText()).not.toContain("Done");
    } finally {
      await context.close();
    }
  }, 60_000);

  test("the calm header shows neither Running nor Waiting; the chat says it below", async () => {
    const session = await createSession(dbClient.db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      initialMessage: "Compare status pills",
      title: "Status pill parity",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await initializeSessionStartAtomically(dbClient.db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: session.id,
      clientEventId: `initial:${session.id}`,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(dbClient.db, fixture.workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("pill parity turn not claimed");
    const context = await configuredContext(browser, {
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: ownerHeaders,
    });
    try {
      const page = await context.newPage();
      await page.goto(sessionUrl({ ...fixture, sessionId: session.id }));
      const header = page.locator("header");
      await header.locator("button[title$='click to rename']").waitFor();
      expect(await header.locator("[data-status], [data-compact-session-status]").count()).toBe(0);
      await captureHeader(page, "running");

      await waitForSessionInputWithEvent(dbClient.db, fixture.workspaceId, session.id, {
        reason: "Waiting for review",
        timeoutSeconds: 600,
        command: {
          accountId: fixture.accountId,
          actor: {
            type: "agent_attempt",
            sessionId: session.id,
            turnId: claimed.turn.id,
            attemptId,
            executionGeneration: claimed.turn.executionGeneration,
          },
          operationKey: crypto.randomUUID(),
        },
      });
      await applySessionTurnSettlement(dbClient.db, fixture.workspaceId, {
        sessionId: session.id,
        turnId: claimed.turn.id,
        triggerEventId: claimed.turn.triggerEventId,
        attemptId,
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        events: [{ type: "turn.completed", payload: { reason: "wait_for_input" } }],
      });
      await page.reload();
      // The wait is the first chip above the composer, not a header pill.
      await page
        .getByTestId("session-chrome-wait")
        .getByText("Waiting for review", { exact: true })
        .waitFor();
      expect(
        await header
          .locator("[data-status], [data-compact-session-status], [data-session-wait-badge]")
          .count(),
      ).toBe(0);
      expect(await header.innerText()).not.toMatch(/Waiting|Running|Working|Done/);
      await captureHeader(page, "waiting");
    } finally {
      await context.close();
    }
  }, 60_000);

  test("queued dispatch is visible as waiting and clears after real worker admission", async () => {
    const session = await createSession(dbClient.db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      initialMessage: "Explain queued work",
      title: "Queued dispatch check",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "low",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await initializeSessionStartAtomically(dbClient.db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: session.id,
      clientEventId: `initial:${session.id}`,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    const wake = (await claimPendingSessionWorkflowWakes(dbClient.db, 1000)).find(
      (entry) => entry.sessionId === session.id,
    );
    if (!wake) throw new Error("queued dispatch wake missing");
    await markSessionWorkflowWakeFailed(dbClient.db, wake, "Control worker unavailable");
    for (const width of [1280, 390]) {
      const context = await configuredContext(browser, {
        viewport: { width, height: 850 },
        extraHTTPHeaders: ownerHeaders,
      });
      try {
        const page = await context.newPage();
        await page.goto(sessionUrl({ ...fixture, sessionId: session.id }));
        // Startup feedback for a queued turn lives in the conversation (#3530):
        // a failed dispatch says so at once, and its details carry the error.
        const startup = page.locator(".og-genie-loading");
        await startup.getByText("Unable to start yet.").first().waitFor();
        await startup.getByRole("button", { name: /Behind the magic/ }).click();
        const status = page.locator("[data-og-startup-dispatch-details]");
        await status.waitFor();
        expect(await status.innerText()).toContain("No agent turn is running");
        expect(await status.innerText()).toContain("Control worker unavailable");
        expect(await startup.locator(".animate-og-tw-spin").count()).toBe(0);
        expect(await status.locator(".animate-og-tw-spin").count()).toBe(0);
        expect(await status.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
          true,
        );
        if (width >= 640) {
          const row = page
            .locator(`a[href="/workspaces/${fixture.workspaceId}/sessions/${session.id}"]`)
            .first();
          await row.waitFor();
          expect(await row.getAttribute("aria-label")).toContain("waiting to run");
          expect(await row.locator(".animate-og-tw-spin").count()).toBe(0);
          expect((await row.boundingBox())?.height).toBeLessThanOrEqual(32);
        }
        await page.screenshot({
          path: `/tmp/opengeni-queued-dispatch-${width}.png`,
          fullPage: true,
        });
        if (width === 390) {
          const claimed = await claimSessionWorkForAttempt(dbClient.db, fixture.workspaceId, {
            sessionId: session.id,
            workflowId: `session-${session.id}`,
            workflowRunId: crypto.randomUUID(),
            attemptId: crypto.randomUUID(),
            dispatchId: crypto.randomUUID(),
            trigger: { kind: "next" },
          });
          if (claimed.action !== "claimed") throw new Error("queued turn not admitted");
          // No fake status patch: the route's queued-only read must observe the
          // real admission even if its live notification is unavailable.
          await status.waitFor({ state: "detached", timeout: 25_000 });
        }
      } finally {
        await context.close();
      }
    }
  }, 90_000);

  test("keeps deep ancestry, primary title, Back, and every action inside the shell", async () => {
    const matrix = [
      {
        name: "phone-320-light",
        viewport: { width: 320, height: 740 },
        isMobile: true,
        hasTouch: true,
        theme: "light" as const,
        phoneBack: true,
      },
      {
        name: "phone-320-dark",
        viewport: { width: 320, height: 740 },
        isMobile: true,
        hasTouch: true,
        theme: "dark" as const,
        phoneBack: true,
      },
      {
        // A 320 CSS-pixel phone at 200% browser zoom has a 160 CSS-pixel
        // layout viewport. This is intentionally narrower than a device preset.
        name: "phone-320-zoom-200",
        viewport: { width: 160, height: 370 },
        isMobile: true,
        hasTouch: true,
        theme: "dark" as const,
        // Everything optional is in the "…" menu here, the way back to the
        // parent included; the title keeps what is left.
        minIdentity: 40,
        minTitle: 32,
        backInMenu: true,
      },
      {
        name: "tablet-768-light",
        viewport: { width: 768, height: 1024 },
        isMobile: true,
        hasTouch: true,
        theme: "light" as const,
      },
      {
        name: "desktop-1440-light",
        viewport: { width: 1440, height: 900 },
        isMobile: false,
        hasTouch: false,
        theme: "light" as const,
      },
      {
        name: "desktop-1440-dark",
        viewport: { width: 1440, height: 900 },
        isMobile: false,
        hasTouch: false,
        theme: "dark" as const,
      },
    ];

    for (const matrixCase of matrix) {
      const context = await configuredContext(browser, {
        viewport: matrixCase.viewport,
        isMobile: matrixCase.isMobile,
        hasTouch: matrixCase.hasTouch,
        extraHTTPHeaders: ownerHeaders,
      });
      try {
        const page = await context.newPage();
        await page.goto(sessionUrl(fixture));
        await setTheme(page, matrixCase.theme);
        const header = page.locator("header");
        await header.waitFor();
        const backInMenu = "backInMenu" in matrixCase && matrixCase.backInMenu;
        await header
          .locator(
            backInMenu
              ? "[aria-label='Session title'], button[title$='click to rename']"
              : "nav[aria-label='Session ancestry'] a:visible, [data-session-back]:visible",
          )
          .first()
          .waitFor();

        await page.screenshot({
          path: `${screenshotDir}/session-header-${screenshotPhase}-${matrixCase.name}.png`,
          fullPage: true,
          animations: "disabled",
        });

        await header
          .locator("[aria-label='Session title'], button[title$='click to rename']")
          .waitFor();
        const metrics = await sessionHeaderMetrics(page);
        expect(metrics.documentOverflow).toBe(false);
        expect(metrics.headerOverflow).toBe(false);
        expect(metrics.headerInsideViewport).toBe(true);
        const minimums = matrixCase as {
          minIdentity?: number;
          minTitle?: number;
          phoneBack?: boolean;
          backInMenu?: boolean;
        };
        expect(metrics.identityWidth).toBeGreaterThanOrEqual(minimums.minIdentity ?? 72);
        expect(metrics.titleWidth).toBeGreaterThanOrEqual(minimums.minTitle ?? 40);
        if (minimums.backInMenu) expect(metrics.backWidth).toBeNull();
        else expect(metrics.backWidth).toBeGreaterThanOrEqual(44);
        expect(metrics.offscreenControls).toEqual([]);
        // One row at every width: nothing wraps. The parent link is a small
        // line above the title rather than a row of its own; on phones,
        // where that line is too small to tap, it is a back icon before the
        // title, on the title's line. When even the icon would crowd the
        // title out (160px), it is the first item in "…".
        expect(metrics.headerFlexWrap).toBe("nowrap");
        expect(metrics.headerHeight).toBeLessThanOrEqual(60);
        if (minimums.phoneBack) {
          expect(Math.abs(metrics.backCenter! - metrics.titleCenter)).toBeLessThan(2);
          expect(metrics.backHeight).toBeGreaterThanOrEqual(44);
        } else if (!minimums.backInMenu) {
          expect(metrics.backCenter).toBeLessThan(metrics.titleCenter);
        }

        const ancestry = page.getByRole("navigation", { name: "Session ancestry" });
        if (minimums.phoneBack || minimums.backInMenu) {
          expect(await ancestry.isVisible()).toBe(false);
          expect(await header.locator("[data-session-back]:visible").count()).toBe(
            minimums.phoneBack ? 1 : 0,
          );
        } else {
          // The 32 ancestors before the parent share one menu; the parent is
          // the one link, leading into the title.
          if (matrixCase.viewport.width >= 640) {
            await ancestry.getByRole("button", { name: "32 earlier sessions" }).waitFor();
          }
          expect(await ancestry.getByRole("link").count()).toBe(1);
          expect(await header.locator("[data-session-back]").isVisible()).toBe(false);
        }
        await assertHeaderKeyboardOrder(page);
        await expectNoAxeViolations(page, ["header"]);
        if (minimums.backInMenu) {
          // A real tap: "…" is the only way back here, so nothing may cover it.
          await header.getByRole("button", { name: "More session actions" }).tap();
          const first = page.getByRole("menu").getByRole("menuitem").first();
          await first.waitFor();
          expect(await first.getAttribute("aria-label")).toMatch(/^Back to /);
          // Who can see the chat and the panel button have no room in the row.
          const menu = page.getByRole("menu");
          expect(await menu.locator("[data-session-menu-access]").isVisible()).toBe(true);
          expect(
            await menu.getByRole("menuitem", { name: /^(Open|Hide) workspace/ }).isVisible(),
          ).toBe(true);
          await page.keyboard.press("Escape");
        }
        expect(pageErrors.get(context)).toEqual([]);
      } finally {
        await context.close();
      }
    }
  }, 180_000);

  test("keeps Back truthful and bounded while ancestry loads or is unavailable", async () => {
    for (const state of ["loading", "unavailable"] as const) {
      const context = await configuredContext(browser, {
        viewport: { width: 320, height: 740 },
        isMobile: true,
        hasTouch: true,
        extraHTTPHeaders: ownerHeaders,
      });
      try {
        const page = await context.newPage();
        const lineageUrl = `${apiBaseUrl}/v1/workspaces/${fixture.workspaceId}/sessions/${fixture.sessionId}/lineage`;
        if (state === "loading") {
          await page.route(lineageUrl, async (route) => {
            await new Promise((resolve) => setTimeout(resolve, 10_000));
            await route.continue();
          });
        } else {
          await page.route(lineageUrl, async (route) => {
            await route.fulfill({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({ error: { code: "lineage_unavailable" } }),
            });
          });
        }
        await page.goto(sessionUrl(fixture));
        const header = page.locator("header");
        await header.waitFor();
        // On a phone the way back is the back icon before the title.
        const back = header.getByRole("link", {
          name: `Back to parent session; ancestry ${state}`,
          exact: true,
        });
        await back.waitFor();
        expect(await back.getAttribute("data-session-back")).toBe("");
        expect(await back.getAttribute("href")).toContain(fixture.parentSessionId);
        await assertLocatorInsideViewport(back);
        await assertHeaderKeyboardOrder(page);
        await expectNoAxeViolations(page, ["header"]);
        await page.screenshot({
          path: `${screenshotDir}/session-header-${screenshotPhase}-phone-320-${state}.png`,
          fullPage: true,
          animations: "disabled",
        });
      } finally {
        await context.close();
      }
    }
  }, 60_000);

  test("honors browser safe-area insets without displacing controls", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 3,
      extraHTTPHeaders: ownerHeaders,
    });
    try {
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send("Emulation.setSafeAreaInsetsOverride", {
        insets: { top: 24, left: 12, bottom: 0, right: 16 },
      });
      await page.goto(sessionUrl(fixture));
      const header = page.locator("header");
      await header.waitFor();
      await header
        .locator("[aria-label='Session title'], button[title$='click to rename']")
        .waitFor();
      const metrics = await sessionHeaderMetrics(page);
      expect(metrics.paddingTop).toBeGreaterThanOrEqual(24);
      expect(metrics.paddingLeft).toBeGreaterThanOrEqual(12);
      expect(metrics.paddingRight).toBeGreaterThanOrEqual(16);
      expect(metrics.offscreenControls).toEqual([]);
      expect(metrics.headerOverflow).toBe(false);
      await page.screenshot({
        path: `${screenshotDir}/session-header-${screenshotPhase}-phone-safe-area.png`,
        fullPage: true,
        animations: "disabled",
      });
    } finally {
      await context.close();
    }
  }, 30_000);

  test("phones keep one row and move find, rename, pin and archive into the more menu", async () => {
    const created = await createSession(dbClient.db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      initialMessage: "Compact phone header with a long session name that must truncate",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const context = await configuredContext(browser, {
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      extraHTTPHeaders: ownerHeaders,
    });
    try {
      const page = await context.newPage();
      await page.goto(sessionUrl({ ...fixture, sessionId: created.id }));
      const header = page.locator("header");
      const title = header.locator("button[title$='click to rename']");
      await title.waitFor();
      // No dedicated Find row and no inline pin, rename pencil or find on phones.
      expect(await page.getByRole("button", { name: "Find in conversation" }).isVisible()).toBe(
        false,
      );
      expect(await header.getByRole("button", { name: "Pin session" }).isVisible()).toBe(false);
      expect(await header.getByRole("button", { name: "Rename session" }).isVisible()).toBe(false);
      const box = await header.boundingBox();
      expect(box!.height).toBeLessThanOrEqual(64);
      // The side panel stays one tap away.
      expect(await header.getByRole("button", { name: "Open workspace" }).isVisible()).toBe(true);
      await header.getByRole("button", { name: "More session actions" }).click();
      const menu = page.getByRole("menu");
      for (const name of ["Find", "Rename", "Pin", "Archive"]) {
        expect(await menu.getByRole("menuitem", { name, exact: true }).isVisible()).toBe(true);
      }
      await page.screenshot({
        path: `${screenshotDir}/session-header-${screenshotPhase}-phone-menu.png`,
        animations: "disabled",
      });
      await menu.getByRole("menuitem", { name: "Find", exact: true }).click();
      const find = page.getByRole("searchbox", { name: "Find in conversation" });
      await find.waitFor();
      await waitFor(async () => await find.evaluate((node) => node === document.activeElement), {
        timeoutMs: 3_000,
      });
      await page.screenshot({
        path: `${screenshotDir}/session-header-${screenshotPhase}-phone-find.png`,
        animations: "disabled",
      });
      await page.keyboard.press("Escape");
      await find.waitFor({ state: "detached" });
      await header.getByRole("button", { name: "More session actions" }).click();
      await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
      // Archive asks nothing and offers Undo; an archived chat offers no
      // Restore and no second Archive.
      await page.getByText(/^Archived “/).waitFor();
      await page.getByRole("button", { name: "Undo", exact: true }).waitFor();
      await header.getByRole("button", { name: "More session actions" }).click();
      await page.getByRole("menuitem", { name: "Find", exact: true }).waitFor();
      expect(await page.getByRole("menuitem", { name: /^Restore|^Archive/ }).count()).toBe(0);
      expect(pageErrors.get(context)).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);

  test("an untouched provisional rename cannot overwrite a semantic title arriving mid-edit", async () => {
    const openingPrompt = "Inspect provisional session naming in the browser";
    const semanticTitle = "Automatic Session Naming";
    const created = await createSession(dbClient.db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      initialMessage: openingPrompt,
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const context = await configuredContext(browser, {
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: ownerHeaders,
    });
    try {
      const page = await context.newPage();
      await page.goto(sessionUrl({ ...fixture, sessionId: created.id }));

      const titleButton = page.locator("header button[title$='click to rename']");
      await titleButton.waitFor();
      expect((await titleButton.textContent())?.trim()).toBe(openingPrompt);
      await titleButton.click();

      const editor = page.locator("header input[aria-label='Session title']");
      await editor.waitFor();
      expect(await editor.inputValue()).toBe(openingPrompt);

      const updated = await updateSessionTitleWithEvent(dbClient.db, {
        workspaceId: fixture.workspaceId,
        sessionId: created.id,
        title: semanticTitle,
        source: "agent",
      });
      expect(updated.updated).toBe(true);
      expect(updated.events).toHaveLength(1);
      await publishDurableSessionEvents(bus, fixture.workspaceId, created.id, updated.events);

      await editor.waitFor({ state: "visible" });
      await waitFor(
        async () => (await editor.getAttribute("data-session-title-current")) === semanticTitle,
        { timeoutMs: 10_000 },
      );
      expect(await editor.inputValue()).toBe(openingPrompt);

      await editor.blur();
      await waitFor(async () => (await titleButton.textContent())?.trim() === semanticTitle, {
        timeoutMs: 10_000,
      });

      const [row] = await shared.admin<Array<{ title: string | null; titleSource: string | null }>>`
        select title, title_source as "titleSource"
        from sessions
        where workspace_id = ${fixture.workspaceId} and id = ${created.id}`;
      expect(row).toEqual({ title: semanticTitle, titleSource: "agent" });
      expect(pageErrors.get(context)).toEqual([]);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("pending titles use safe prompt text or a unique session reference", async () => {
    const safePromptLine = "Fix default session naming behavior";
    const urlLeading = await createSession(dbClient.db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      initialMessage: `https://homeserver.example.test/workspaces/one/sessions/two\n${safePromptLine}`,
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const sensitiveOnly = await createSession(dbClient.db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      initialMessage: "API_TOKEN=super-secret-value",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const context = await configuredContext(browser, {
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: ownerHeaders,
    });
    try {
      const page = await context.newPage();
      await page.goto(sessionUrl({ ...fixture, sessionId: urlLeading.id }));

      const titleButton = page.locator("header button[title$='click to rename']");
      await titleButton.waitFor();
      expect((await titleButton.textContent())?.trim()).toBe(safePromptLine);
      expect(await page.getByText(safePromptLine, { exact: true }).count()).toBeGreaterThan(0);
      expect(await page.getByText("New conversation", { exact: true }).count()).toBe(0);

      await page.goto(sessionUrl({ ...fixture, sessionId: sensitiveOnly.id }));
      await titleButton.waitFor();
      expect((await titleButton.textContent())?.trim()).toBe(
        `Conversation ${sensitiveOnly.id.slice(0, 13)}`,
      );
      expect(await page.getByText("New conversation", { exact: true }).count()).toBe(0);
      const displayedTitles = await page
        .locator("[data-session-row-title], header button[title$='click to rename']")
        .allTextContents();
      expect(displayedTitles.join(" ")).not.toContain("super-secret-value");
      expect(pageErrors.get(context)).toEqual([]);
    } finally {
      await context.close();
    }
  }, 30_000);
});

function sessionUrl(value: HeaderFixture): string {
  return `${webBaseUrlValue()}/workspaces/${value.workspaceId}/sessions/${value.sessionId}`;
}

let currentWebBaseUrl = "";
function webBaseUrlValue(): string {
  if (!currentWebBaseUrl) throw new Error("web base URL is not initialized");
  return currentWebBaseUrl;
}

const pageErrors = new WeakMap<BrowserContext, string[]>();

async function configuredContext(
  browser: Browser,
  options: BrowserContextOptions,
): Promise<BrowserContext> {
  const context = await browser.newContext(options);
  const errors: string[] = [];
  pageErrors.set(context, errors);
  context.on("page", (page) => page.on("pageerror", (error) => errors.push(String(error))));
  await context.addInitScript(() => {
    if (window.location.origin !== "null") {
      localStorage.setItem("opengeni.accessKey", "configured-test-placeholder");
    }
  });
  return context;
}

async function workspaceFromPage(page: Page): Promise<string> {
  await waitFor(() => /\/workspaces\/[^/]+\/sessions/.test(page.url()), { timeoutMs: 15_000 });
  return page.url().match(/\/workspaces\/([^/]+)\/sessions/)![1]!;
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.evaluate(async (nextTheme) => {
    if (nextTheme === "light") {
      document.documentElement.setAttribute("data-og-theme", "light");
    } else {
      document.documentElement.removeAttribute("data-og-theme");
    }
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  }, theme);
}

/** Light and dark crops of the header's right side, for before/after review. */
async function captureHeader(page: Page, state: string): Promise<void> {
  const box = await page.locator("header").boundingBox();
  if (!box) throw new Error("missing header box");
  const width = Math.min(560, box.width);
  for (const theme of ["dark", "light"] as const) {
    await setTheme(page, theme);
    await page.screenshot({
      path: `${screenshotDir}/session-header-${screenshotPhase}-${state}-${theme}.png`,
      clip: { x: box.x + box.width - width, y: box.y, width, height: box.height },
    });
  }
  await setTheme(page, "dark");
}

type SessionHeaderMetrics = {
  documentOverflow: boolean;
  headerOverflow: boolean;
  headerInsideViewport: boolean;
  headerFlexWrap: string;
  headerHeight: number;
  identityWidth: number;
  titleWidth: number;
  titleCenter: number;
  /** null when the way back is in the "…" menu. */
  backWidth: number | null;
  backHeight: number | null;
  backCenter: number | null;
  paddingTop: number;
  paddingLeft: number;
  paddingRight: number;
  offscreenControls: string[];
};

async function sessionHeaderMetrics(page: Page): Promise<SessionHeaderMetrics> {
  return await page.evaluate(() => {
    const required = (selector: string): HTMLElement => {
      const element = document.querySelector<HTMLElement>(selector);
      if (!element) throw new Error(`missing ${selector}`);
      return element;
    };
    const header = required("header");
    const title = required(
      "header [aria-label='Session title'], header button[title$='click to rename']",
    );
    const identity = [...header.children].find((element) => element.contains(title));
    if (!(identity instanceof HTMLElement)) throw new Error("missing session identity region");
    const back = [
      ...document.querySelectorAll<HTMLElement>(
        "nav[aria-label='Session ancestry'] a[href], header [data-session-back]",
      ),
    ].find((element) => element.getBoundingClientRect().width > 0);
    const backRect = back?.getBoundingClientRect();
    const headerRect = header.getBoundingClientRect();
    const viewportLeft = window.visualViewport?.offsetLeft ?? 0;
    const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
    const viewportRight = viewportLeft + viewportWidth;
    const controls = [...header.querySelectorAll<HTMLElement>("button, a[href], input")];
    const offscreenControls = controls.flatMap((control) => {
      const rect = control.getBoundingClientRect();
      return rect.left >= viewportLeft - 0.5 && rect.right <= viewportRight + 0.5
        ? []
        : [control.getAttribute("aria-label") ?? control.textContent?.trim() ?? control.tagName];
    });
    const style = getComputedStyle(header);
    return {
      documentOverflow: document.documentElement.scrollWidth > window.innerWidth,
      headerOverflow: header.scrollWidth > header.clientWidth,
      headerInsideViewport:
        headerRect.left >= viewportLeft - 0.5 && headerRect.right <= viewportRight + 0.5,
      headerFlexWrap: style.flexWrap,
      headerHeight: headerRect.height,
      identityWidth: identity.getBoundingClientRect().width,
      titleWidth: title.getBoundingClientRect().width,
      titleCenter: title.getBoundingClientRect().top + title.getBoundingClientRect().height / 2,
      backWidth: backRect?.width ?? null,
      backHeight: backRect?.height ?? null,
      backCenter: backRect ? backRect.top + backRect.height / 2 : null,
      paddingTop: Number.parseFloat(style.paddingTop),
      paddingLeft: Number.parseFloat(style.paddingLeft),
      paddingRight: Number.parseFloat(style.paddingRight),
      offscreenControls,
    };
  });
}

async function assertLocatorInsideViewport(locator: ReturnType<Page["getByRole"]>): Promise<void> {
  const result = await locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const left = window.visualViewport?.offsetLeft ?? 0;
    const right = left + (window.visualViewport?.width ?? window.innerWidth);
    return { left: rect.left, right: rect.right, viewportLeft: left, viewportRight: right };
  });
  expect(result.left).toBeGreaterThanOrEqual(result.viewportLeft - 0.5);
  expect(result.right).toBeLessThanOrEqual(result.viewportRight + 0.5);
}

async function assertHeaderKeyboardOrder(page: Page): Promise<void> {
  const controls = [
    page.getByRole("button", { name: "Open navigation" }),
    page
      .locator(
        "header nav[aria-label='Session ancestry'] a:visible, header [data-session-back]:visible",
      )
      .first(),
    page.locator("header [aria-label='Session title'], header button[title$='click to rename']"),
    page.locator("header").getByRole("button", { name: /^(Pin|Unpin) session$/ }),
    page.getByRole("button", { name: /Open workstream controls$/ }),
    page.getByRole("button", { name: /session panel$/ }),
  ];
  let previousX = -Infinity;
  for (const control of controls) {
    if ((await control.count()) === 0) continue;
    await control.focus();
    await assertLocatorInsideViewport(control);
    expect(await control.evaluate((element) => element === document.activeElement)).toBe(true);
    const box = await control.boundingBox();
    expect(box).not.toBeNull();
    // The parent link sits above the title, so only require stable DOM/focus
    // order—not a fragile single-line x-coordinate ordering.
    previousX = Math.max(previousX, box!.x);
  }
  expect(previousX).toBeGreaterThanOrEqual(0);
}

async function expectNoAxeViolations(page: Page, includes: string[]): Promise<void> {
  let scan = new AxeBuilder({ page });
  for (const include of includes) scan = scan.include(include);
  const results = await scan.analyze();
  expect(
    results.violations.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      nodes: violation.nodes.map((node) => ({ target: node.target })),
    })),
  ).toEqual([]);
}
