import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import AxeBuilder from "@axe-core/playwright";
import {
  appendSessionEventsAndUpdateSession,
  addSessionSystemUpdate,
  createDb,
  appendSessionEvents,
  createSession,
  failSessionWorkBeforeAttemptClaim,
  grantWorkspaceAccess,
  removeWorkspaceMember,
  updateSessionTitle,
  setSessionPin,
  requestSessionArchive,
  withWorkspaceRls,
} from "@opengeni/db";
import { sql } from "drizzle-orm";
import { signDelegatedAccessToken, type Permission, type SessionEvent } from "@opengeni/contracts";
import { createApp, type SessionWorkflowClient } from "../../apps/api/src/app";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { freePort } from "@opengeni/testing/compose";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { runCommand, startProcess, waitFor, type StartedProcess } from "@opengeni/testing/process";
import { testSettings } from "@opengeni/testing/settings";
import { findUndersizedTouchTargets } from "../../scripts/workbench-live-acceptance/accessibility";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
  type Response as PlaywrightResponse,
  type Request as PlaywrightRequest,
  type Frame as PlaywrightFrame,
  type Route,
} from "playwright";
import postgres from "postgres";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = new URL("../..", import.meta.url).pathname;
const ownerHeaders = { "x-opengeni-subject": "sessionpin-owner" };

/**
 * Pause a chat as its owner. The composer has no Pause button (Stop is the
 * send button and cancels); Pause stays an API and header action, and a paused
 * chat's composer still offers Resume.
 */
async function pauseWorkstream(apiBaseUrl: string, workspaceId: string, sessionId: string) {
  const response = await fetch(
    `${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions/${sessionId}/control`,
    {
      method: "POST",
      headers: { ...ownerHeaders, "content-type": "application/json" },
      body: JSON.stringify({ action: "pause", clientEventId: crypto.randomUUID() }),
    },
  );
  if (!response.ok) throw new Error(`Pause failed: ${response.status} ${await response.text()}`);
}
/**
 * Choose what the composer's Send does while the agent works. Steer is the
 * default, so tests about the queue surface switch the workspace to Queue.
 */
async function setWorkspaceBusySend(
  apiBaseUrl: string,
  workspaceId: string,
  busySend: "queue" | "steer",
) {
  const response = await fetch(`${apiBaseUrl}/v1/workspaces/${workspaceId}/settings`, {
    method: "PATCH",
    headers: { ...ownerHeaders, "content-type": "application/json" },
    body: JSON.stringify({ busySend }),
  });
  if (!response.ok) {
    throw new Error(`busySend update failed: ${response.status} ${await response.text()}`);
  }
}
const otherMemberHeaders = { "x-opengeni-subject": "sessionpin-other-member" };
const ACKNOWLEDGEMENT_TIMEOUT_MS = 30_000;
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

describe("session pins browser e2e (real API + non-superuser PostgreSQL)", () => {
  let shared: SharedTestDatabase;
  let dbClient: ReturnType<typeof createDb>;
  let api: ReturnType<typeof Bun.serve>;
  let web: StartedProcess;
  let browser: Browser;
  let apiBaseUrl: string;
  let webBaseUrl: string;
  let bus: MemoryEventBus;
  let http2BaseUrl: string;
  let http2Proxy: StartedProcess | undefined;
  let tlsDirectory: string | undefined;

  async function publishAnswer(workspaceId: string, sessionId: string, text: string) {
    // The workflow is stubbed: settle the fixture explicitly, otherwise its
    // queued status correctly takes precedence over the rail's unread label.
    const events = await appendSessionEventsAndUpdateSession(
      dbClient.db,
      workspaceId,
      sessionId,
      [{ type: "agent.message.completed", payload: { text } }],
      { status: "idle" },
    );
    await bus.publish(workspaceId, sessionId, events);
    return events.at(-1)!.sequence;
  }

  beforeAll(async () => {
    // Build before acquiring/migrating the real database and starting the API.
    // The production bundle is the memory-heavy part of this acceptance gate;
    // keeping the database fixture and server out of that peak prevents the
    // CI knowledge lane from killing the nested build before browser launch.
    const apiPort = await freePort();
    apiBaseUrl = `http://127.0.0.1:${apiPort}`;
    const webPort = await freePort();
    webBaseUrl = `http://127.0.0.1:${webPort}`;
    const webEnv = {
      NODE_ENV: "production",
      VITE_API_BASE_URL: apiBaseUrl,
    };
    const build = await runCommand(["bun", "run", "build"], {
      cwd: `${repoRoot}/apps/web`,
      env: webEnv,
      timeoutMs: 120_000,
    });
    if (build.exitCode !== 0) {
      throw new Error(
        `Production web build failed (exit ${build.exitCode}, timedOut=${String(build.timedOut)}):\n${build.stderr}\n${build.stdout}`,
      );
    }

    const acquired = await acquireSharedTestDatabase("session-pins-browser");
    if (!acquired) {
      throw new Error("session pin browser E2E requires real PostgreSQL; no skip is allowed");
    }
    shared = acquired;
    dbClient = createDb(shared.appUrl, {
      ...(process.env.OPENGENI_TEST_LIST_NOTIFICATIONS === "0"
        ? {}
        : { notificationDatabaseUrl: shared.appUrl }),
    });
    bus = new MemoryEventBus();
    const app = createApp({
      // Exercise the normal configured-principal access path so independent
      // contexts can represent either the same member on another device or a
      // different member in the same bootstrapped workspace. This is not a DB
      // or localStorage identity shortcut; every request still traverses the
      // public access, membership, subject-GUC, and FORCE-RLS boundaries.
      settings: testSettings({
        databaseUrl: shared.appUrl,
        productAccessMode: "configured",
        delegationSecret: undefined,
      }),
      db: dbClient.db,
      bus,
      workflowClient,
    });
    api = Bun.serve({
      hostname: "127.0.0.1",
      port: apiPort,
      idleTimeout: 120,
      fetch: app.fetch,
    });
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
          (
            await fetch(`http://127.0.0.1:${webPort}`, {
              signal: AbortSignal.timeout(2_000),
            }).catch(() => null)
          )?.ok === true,
        timeoutMs: 45_000,
      },
    );
    // The same build over HTTP/2, as in production, for the idle sidebar.
    const http2Port = await freePort();
    http2BaseUrl = `https://127.0.0.1:${http2Port}`;
    tlsDirectory = await mkdtemp(join(tmpdir(), "opengeni-sidebar-tls-"));
    const key = join(tlsDirectory, "key.pem");
    const cert = join(tlsDirectory, "cert.pem");
    const generated = await runCommand(
      [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        key,
        "-out",
        cert,
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ],
      { cwd: repoRoot, timeoutMs: 10_000 },
    );
    if (generated.exitCode !== 0) throw new Error("Fixture TLS certificate generation failed");
    http2Proxy = await startProcess(
      [
        "node",
        "test/e2e/fixtures/http2-proxy.mjs",
        String(http2Port),
        String(apiPort),
        String(webPort),
        key,
        cert,
      ],
      {
        cwd: repoRoot,
        ready: async () =>
          (await fetch(http2BaseUrl, { tls: { rejectUnauthorized: false } }).catch(() => null))
            ?.ok === true,
        timeoutMs: 10_000,
      },
    );
    // OPENGENI_TEST_CHROMIUM points at a system Chromium where Playwright's
    // own build can't load (NixOS, for example), as other browser tests allow.
    browser = await chromium.launch(
      process.env.OPENGENI_TEST_CHROMIUM
        ? { executablePath: process.env.OPENGENI_TEST_CHROMIUM, args: ["--no-sandbox"] }
        : {},
    );
  }, 180_000);

  afterAll(async () => {
    await Promise.allSettled([browser?.close(), web?.stop()]);
    await http2Proxy?.stop();
    // Closing the browser stops new polling first; then drain requests that
    // already entered the API before closing its database pool. Force-stopping
    // the listener and immediately ending the pool races those handlers and
    // turns clean teardown into CONNECTION_ENDED noise (or an unhandled error).
    await api?.stop(false);
    await dbClient?.close().catch(() => undefined);
    await shared?.release();
    if (tlsDirectory) await rm(tlsDirectory, { recursive: true });
  }, 60_000);

  // Over HTTP/2 the server tells the sidebar what changed, so an idle one reads
  // nothing. HTTP/1.1 allows too few connections for that, so there it polls.
  for (const { platform, protocol, idle } of [
    { platform: "browser", protocol: "http/1.1", idle: "polling" },
    { platform: "macos", protocol: "h2", idle: "quiet" },
  ] as const)
    test(`an idle ${platform} sidebar over ${protocol} keeps ${idle} and refreshes remote edits`, async () => {
      const baseUrl = protocol === "h2" ? http2BaseUrl : webBaseUrl;
      const fixtureSessionIds: string[] = [];
      const context = await configuredContext(browser, {
        viewport: { width: 1280, height: 800 },
        extraHTTPHeaders: ownerHeaders,
        ignoreHTTPSErrors: protocol === "h2",
      });
      if (platform === "macos")
        await context.addInitScript(() => {
          Object.assign(window, {
            opengeniDesktop: {
              version: 1,
              platform: "macos",
              capabilities: [],
              productName: "Opengeni",
              setAppearance() {},
              commands: { onCommand: () => () => {} },
            },
          });
        });
      const page = await context.newPage();
      try {
        await page.goto(baseUrl);
        const workspaceId = await workspaceFromPage(page);
        const accessResponse = await page.request.get(`${apiBaseUrl}/v1/access/me`);
        expect(accessResponse.ok()).toBe(true);
        const { subjectId } = (await accessResponse.json()) as { subjectId: string };
        const session = await createSessionThroughApi(
          page,
          apiBaseUrl,
          workspaceId,
          `Quiet ${platform} conversation`,
        );
        fixtureSessionIds.push(session.id);
        const child = await createTitledSession(dbClient.db, {
          accountId: session.accountId,
          workspaceId,
          parentSessionId: session.id,
          initialMessage: `Child ${platform} command`,
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
          createdBy: { kind: "subject", subjectId },
        });
        fixtureSessionIds.push(child.id);
        const commandId = crypto.randomUUID();
        // A retained command receipt, not a real process: this fixture exercises
        // the list projection and commit notification without running a worker.
        await shared.admin`insert into session_background_commands
          (id, account_id, workspace_id, session_id, provider, state,
           control_workspace_id, enrollment_id, connection_instance_id, op_id)
          values (${commandId}, ${session.accountId}, ${workspaceId}, ${child.id},
           'connected_machine', 'running', ${workspaceId}, ${crypto.randomUUID()}, 'fixture', ${commandId})`;
        const archived = await createSessionThroughApi(
          page,
          apiBaseUrl,
          workspaceId,
          `Archive ${platform} remotely`,
        );
        fixtureSessionIds.push(archived.id);
        const deleted = await createSessionThroughApi(
          page,
          apiBaseUrl,
          workspaceId,
          `Delete ${platform} remotely`,
        );
        fixtureSessionIds.push(deleted.id);
        await navigateWithProjectPages(page, workspaceId, () => page.reload());
        const row = page.locator(`a[data-session-row="${session.id}"]`);
        await row.waitFor();
        await row
          .locator("xpath=../..")
          .getByRole("button", { name: "Expand spawned sessions" })
          .click();
        const childRow = page.locator(`a[data-session-row="${child.id}"]`);
        await childRow.waitFor();
        expect(await childRow.getAttribute("aria-label")).toContain("Background command running");
        const archiveRow = page.locator(`a[data-session-row="${archived.id}"]`);
        const deleteRow = page.locator(`a[data-session-row="${deleted.id}"]`);
        await archiveRow.waitFor();
        await deleteRow.waitFor();
        let listReads = 0;
        let lastReadAt = performance.now();
        const countRead = (request: PlaywrightRequest) => {
          if (
            request.method() === "GET" &&
            new URL(request.url()).pathname === `/v1/workspaces/${workspaceId}/sessions`
          ) {
            listReads++;
            lastReadAt = performance.now();
          }
        };
        page.on("request", countRead);
        const quietExpected =
          process.env.OPENGENI_TEST_LIST_NOTIFICATIONS !== "0" && protocol === "h2";
        expect(
          await page.evaluate(
            () =>
              (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming)
                .nextHopProtocol,
          ),
        ).toBe(protocol);
        if (quietExpected) {
          // Startup and the fixture writes above may still announce themselves
          // once, up to a flush interval late. After that comes a stretch of two
          // full poll intervals without a read, which a polling sidebar never has.
          await waitFor(() => performance.now() - lastReadAt >= 31_000, {
            timeoutMs: 75_000,
            describe: () => `the idle sidebar kept reading: ${listReads} list reads`,
          });
          listReads = 0;
        } else {
          // Let startup settle; proving that polling goes on then takes only
          // until the first poll.
          await page.waitForTimeout(17_000);
          listReads = 0;
          await waitFor(() => listReads > 0, { timeoutMs: 31_000 });
        }
        const idleReads = listReads;
        // Direct committed server edit: no local mutation callback or BroadcastChannel.
        const changedAt = performance.now();
        await updateSessionTitle(dbClient.db, {
          workspaceId,
          sessionId: session.id,
          title: `Remote ${platform} edit`,
          source: "user",
        });
        await setSessionPin(dbClient.db, {
          workspaceId,
          sessionId: session.id,
          subjectId,
          pinned: true,
        });
        await requestSessionArchive(dbClient.db, {
          accountId: session.accountId,
          workspaceId,
          sessionId: archived.id,
          subjectId,
        });
        await shared.admin`delete from sessions where id=${deleted.id}`;
        await row
          .getByText(`Remote ${platform} edit`, { exact: true })
          .waitFor({ timeout: 18_000 });
        await page
          .getByRole("group", { name: "Pinned", exact: true })
          .locator(`a[data-session-row="${session.id}"]`)
          .waitFor({ timeout: 18_000 });
        await archiveRow.waitFor({ state: "detached", timeout: 18_000 });
        await deleteRow.waitFor({ state: "detached", timeout: 18_000 });
        const visibleMs = performance.now() - changedAt;
        console.log(
          JSON.stringify({
            platform,
            notifications: process.env.OPENGENI_TEST_LIST_NOTIFICATIONS !== "0",
            visibleMs,
            listReadsAfterEdit: listReads - idleReads,
          }),
        );
        expect(visibleMs).toBeLessThan(18_000);
        // No session edit accompanies this change. A child command observation
        // must invalidate the already-expanded branch without a parent event.
        const commandChangedAt = performance.now();
        await shared.admin`update session_background_commands set state='exited', exit_code=0,
          settled_at=statement_timestamp(), settlement_reason='fixture completed' where id=${commandId}`;
        await waitFor(
          async () => {
            const label = await childRow.getAttribute("aria-label");
            return label !== null && !label.includes("Background command running");
          },
          { timeoutMs: 18_000 },
        );
        console.log(
          JSON.stringify({ platform, commandVisibleMs: performance.now() - commandChangedAt }),
        );
        await expectNoPageOverflow(page);
        if (process.env.OPENGENI_SESSION_SIDEBAR_ARTIFACT_DIR) {
          await page.screenshot({
            path: `${process.env.OPENGENI_SESSION_SIDEBAR_ARTIFACT_DIR}/idle-${platform}.png`,
          });
          await page.setViewportSize({ width: 390, height: 844 });
          await expectNoPageOverflow(page);
          await page.screenshot({
            path: `${process.env.OPENGENI_SESSION_SIDEBAR_ARTIFACT_DIR}/idle-${platform}-narrow.png`,
          });
        }
      } finally {
        await context.close();
        // These cases share the configured owner's workspace with the rest of
        // this file. Leave no pinned/archived roots or children behind.
        if (fixtureSessionIds.length)
          await shared.admin`delete from sessions where id = any(${fixtureSessionIds}::uuid[])`;
      }
    }, 150_000);

  test("moves sessions using the context menu and folder drag targets", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      const project = await createChannelThroughApi(page, apiBaseUrl, workspaceId, "Move target");
      const session = await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        "Movable session",
      );
      await navigateWithProjectPages(page, workspaceId, () => page.reload());
      const row = page.locator(`a[data-session-row="${session.id}"]`);
      // macOS Control-click reaches the same native contextmenu event. Do not
      // turn ordinary modified link clicks into synthetic menu gestures.
      await row.dispatchEvent("contextmenu", { button: 0, ctrlKey: true });
      const menu = page.locator(`[data-session-menu="${session.id}"]`);
      await menu.getByText("Move to project", { exact: true }).waitFor();
      // The current project is marked (checked, aria-current), not disabled.
      expect(
        await menu
          .getByRole("menuitem", { name: "Default", exact: true })
          .getAttribute("aria-current"),
      ).toBe("true");
      const persistedMove = (channelId: string | null) =>
        page.waitForResponse(
          (response) =>
            response.request().method() === "PUT" &&
            response.url().endsWith(`/sessions/${session.id}/channel`) &&
            response.request().postDataJSON()?.channelId === channelId &&
            response.ok(),
        );
      const menuMove = persistedMove(project.id);
      await menu.getByRole("menuitem", { name: project.name, exact: true }).click();
      await menuMove;
      // A PUT response precedes the rail's post-write verification and list
      // refresh. Reload to prove persistence and avoid racing its in-flight
      // duplicate-move guard with the next gesture.
      await navigateWithProjectPages(page, workspaceId, () => page.reload());
      const projectGroup = page.getByRole("group", { name: project.name, exact: true });
      await projectGroup.locator(`a[data-session-row="${session.id}"]`).waitFor();
      // Even after the last unfiled session leaves, Default remains a target.
      const defaultGroup = page.getByRole("group", { name: "Default", exact: true });
      const dragToGroup = async (group: typeof defaultGroup) => {
        await row.hover();
        await page.mouse.down();
        try {
          const header = group.locator(":scope > div[draggable]").first();
          // Deliver dragover after entering the target before releasing the
          // mouse, including on browsers that need a second pointer move.
          await header.hover();
          await header.hover();
        } finally {
          await page.mouse.up();
        }
      };
      await Promise.all([persistedMove(null), dragToGroup(defaultGroup)]);
      await navigateWithProjectPages(page, workspaceId, () => page.reload());
      await defaultGroup.locator(`a[data-session-row="${session.id}"]`).waitFor();
      await Promise.all([persistedMove(project.id), dragToGroup(projectGroup)]);
      await navigateWithProjectPages(page, workspaceId, () => page.reload());
      await projectGroup.locator(`a[data-session-row="${session.id}"]`).waitFor();
    } finally {
      await context.close();
    }
  }, 60_000);

  test("renders goal landmarks through the production session chunk graph", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (
        message.type() === "error" &&
        /React error|Element type is invalid/.test(message.text())
      ) {
        errors.push(message.text());
      }
    });
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      const session = await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        "Goal landmark production proof",
      );
      await appendSessionEvents(dbClient.db, workspaceId, session.id, [
        { type: "goal.set", payload: { text: "Review the candidate" } },
        { type: "goal.held", payload: { reason: "Waiting for review" } },
        { type: "goal.continuation", payload: { text: "Review the candidate" } },
      ]);
      // A fresh page follows the same lazy route import order as the stock app.
      // Isolated MessageTimeline builds do not reproduce this chunk cycle.
      await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${session.id}`);
      await page
        .getByText("Continuing toward the goal: Review the candidate", { exact: true })
        .waitFor();
      expect(await page.getByText("Timeline item unavailable", { exact: true }).count()).toBe(0);
      expect(errors).toEqual([]);
      const landmark = page.getByText("Continuing toward the goal: Review the candidate", {
        exact: true,
      });
      expect(await landmark.locator("..").locator("svg").count()).toBe(1);
    } finally {
      await context.close();
    }
  }, 60_000);

  test("attachment history sends session authority for metadata and signed image URLs", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      const session = await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        "Attachment history proof",
      );
      const fileId = crypto.randomUUID();
      const seen: string[] = [];
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="teal"/></svg>';
      await page.route("**/files/**", async (route) => {
        const url = new URL(route.request().url());
        seen.push(url.pathname + url.search);
        if (url.searchParams.get("sessionId") !== session.id || !url.pathname.includes(fileId)) {
          await route.fulfill({ status: 404, json: { message: "session authority missing" } });
          return;
        }
        await route.fulfill({
          json: url.pathname.endsWith("/download-url")
            ? {
                url: "data:image/svg+xml," + encodeURIComponent(svg),
                expiresAt: new Date(Date.now() + 60000).toISOString(),
              }
            : {
                id: fileId,
                workspaceId,
                scope: "personal",
                status: "ready",
                filename: "session-only.svg",
                safeFilename: "session-only.svg",
                contentType: "image/svg+xml",
                sizeBytes: svg.length,
                sha256: null,
                bucket: "private",
                objectKey: fileId,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
        });
      });
      await appendSessionEvents(dbClient.db, workspaceId, session.id, [
        {
          type: "user.message",
          payload: { text: "Shared attachment", resources: [{ kind: "file", fileId }] },
        },
      ]);
      await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${session.id}`);
      // The sent message shows the file as the composer did: a chip named
      // after it whose thumbnail is read through this session's authority.
      await page.getByRole("button", { name: "Preview session-only.svg" }).waitFor();
      const thumbnail = page.locator("[data-og-message-attachments] img");
      await thumbnail.waitFor();
      expect(
        await thumbnail.evaluate(
          (image) =>
            (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0,
        ),
      ).toBe(true);
      expect(seen).toContain(
        `/v1/workspaces/${workspaceId}/files/${fileId}?sessionId=${session.id}`,
      );
      expect(seen).toContain(
        `/v1/workspaces/${workspaceId}/files/${fileId}/download-url?sessionId=${session.id}`,
      );
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60000);

  test("keeps the selected session grouping after a page refresh", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      await createSessionThroughApi(page, apiBaseUrl, workspaceId, "Grouping preference proof");
      await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions`);
      await page.getByRole("link", { name: /^Open Grouping preference proof/ }).waitFor();

      await page.getByRole("button", { name: /^Session view/ }).click();
      await page.getByRole("menuitem", { name: /^Group by/ }).hover();
      await page.getByRole("menuitemradio", { name: "Creator" }).click();
      await page.getByRole("button", { name: "Session view, customized" }).waitFor();

      await page.reload();
      await page.getByRole("link", { name: /^Open Grouping preference proof/ }).waitFor();
      await page.getByRole("button", { name: "Session view, customized" }).click();
      await page.getByRole("menuitem", { name: /^Group by/ }).hover();
      expect(
        await page.getByRole("menuitemradio", { name: "Creator" }).getAttribute("aria-checked"),
      ).toBe("true");
    } finally {
      await context.close();
    }
  }, 60_000);

  test("loads the settings interface only when opening a management page", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 900 },
      extraHTTPHeaders: ownerHeaders,
    });
    // Idle page warming, which would fetch Agents and Capabilities and their
    // settings rows ahead of time, is off in `configuredContext`, so this
    // checks only what a page load itself fetches.
    const page = await context.newPage();
    const errors: string[] = [];
    const managementRequests: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      if (request.url().includes("/assets/workspace-management-surfaces-"))
        managementRequests.push(request.url());
    });
    try {
      await page.goto(webBaseUrl);
      await workspaceFromPage(page);
      const settings = page.getByRole("link", { name: "Settings", exact: true });
      await settings.waitFor();
      expect(managementRequests).toHaveLength(0);
      await settings.click();
      await page.getByRole("heading", { name: "General", exact: true }).waitFor();
      expect(managementRequests.length).toBeGreaterThan(0);
      // Settings swap the rail; its "Back to sessions" link restores the main rail.
      await page.getByRole("link", { name: "Back to sessions", exact: true }).click();
      await page.getByRole("link", { name: "Settings", exact: true }).waitFor();
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 120_000);

  test("keeps rail shortcuts usable at every viewport height", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 900 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    try {
      await page.goto(webBaseUrl);
      await workspaceFromPage(page);
      await page.getByRole("link", { name: "Agents", exact: true }).waitFor();
      expect(await page.getByRole("button", { name: "Less", exact: true }).count()).toBe(0);
      expect(await page.getByRole("button", { name: "Setup", exact: true }).count()).toBe(0);
      // No folded group: Capabilities sits in the rail itself.
      const rail = page.locator("[data-rail-scroll-viewport]");
      await rail.getByRole("link", { name: "Capabilities", exact: true }).waitFor();
      expect(await rail.getByRole("button", { name: "More", exact: true }).count()).toBe(0);
      for (const height of [400, 300]) {
        await page.setViewportSize({ width: 1280, height });
        const viewport = page.locator("[data-rail-scroll-viewport]");
        await viewport.evaluate((element) => {
          element.scrollTop = element.scrollHeight;
        });
        const layout = await viewport.evaluate((element) => {
          const footer = element.parentElement!.querySelector<HTMLElement>("[data-rail-footer]")!;
          const scrollRect = element.getBoundingClientRect();
          const footerRect = footer.getBoundingClientRect();
          const scrollStyle = getComputedStyle(element);
          const footerStyle = getComputedStyle(footer);
          const settings = footer.querySelector("a[aria-current], nav a")!;
          const settingsRect = settings.getBoundingClientRect();
          const hit = document.elementFromPoint(
            settingsRect.x + settingsRect.width / 2,
            settingsRect.y + settingsRect.height / 2,
          );
          return {
            siblings: element.nextElementSibling === footer,
            overflow: scrollStyle.overflowY,
            separated: scrollRect.bottom <= footerRect.top + 1,
            contained: footerRect.bottom <= window.innerHeight + 1,
            above: Number(footerStyle.zIndex) > Number(scrollStyle.zIndex),
            shrink: footerStyle.flexShrink,
            settingsClickable: settings.contains(hit),
          };
        });
        expect(layout.siblings).toBe(true);
        expect(layout.overflow).toBe("auto");
        expect(layout.separated).toBe(true);
        expect(layout.contained).toBe(true);
        expect(layout.above).toBe(true);
        // The footer is transparent so the rail glow runs to the bottom edge;
        // as a sibling of the clipped viewport (separated above), rows never
        // scroll under it.
        expect(layout.shrink).toBe("0");
        expect(layout.settingsClickable).toBe(true);
      }
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.getByRole("link", { name: "Agents", exact: true }).waitFor();
      // No overflow More/Less toggle at any height.
      expect(await rail.getByRole("button", { name: "More", exact: true }).count()).toBe(0);
      expect(await page.getByRole("button", { name: "Less", exact: true }).count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 120_000);

  test("defers hidden sidebar invalidations and reconciles pins when visible", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    let cleanupPin: (() => Promise<unknown>) | null = null;
    try {
      const sender = await context.newPage();
      await sender.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(sender);
      const target = await createSessionThroughApi(
        sender,
        apiBaseUrl,
        workspaceId,
        "Background reconciliation example",
      );
      const background = await context.newPage();
      await background.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions`);
      await background.locator(`a[data-session-row="${target.id}"]`).waitFor();
      // Native headless tabs can all report visible. Drive the same browser
      // visibility events consumed by polling and cross-document listeners.
      await background.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await background.waitForTimeout(3_000);
      let readsWhileHidden = 0;
      const listPath = `/v1/workspaces/${workspaceId}/sessions`;
      background.on("request", (request) => {
        if (
          request.method() === "GET" &&
          new URL(request.url()).pathname === listPath &&
          request.url().includes("view=page") &&
          backgroundReadsEnabled
        )
          readsWhileHidden++;
      });
      let backgroundReadsEnabled = true;
      const pinnedTarget = await setSessionPinThroughApi(
        sender,
        apiBaseUrl,
        workspaceId,
        target,
        true,
      );
      cleanupPin = () =>
        setSessionPinThroughApi(sender, apiBaseUrl, workspaceId, pinnedTarget, false);
      await sender.evaluate(
        async ({ workspaceId: broadcastWorkspaceId, sessionId }) => {
          const channel = new BroadcastChannel(`opengeni.session-pins:${broadcastWorkspaceId}`);
          try {
            for (let index = 0; index < 8; index++) {
              channel.postMessage({
                type: "session-pin.changed",
                sessionId,
                messageId: crypto.randomUUID(),
              });
              await new Promise((resolve) => setTimeout(resolve, 150));
            }
          } finally {
            channel.close();
          }
        },
        { workspaceId, sessionId: target.id },
      );
      await background.waitForTimeout(300);
      expect(readsWhileHidden).toBe(0);
      backgroundReadsEnabled = false;
      const reconciledPins = background.waitForResponse(
        (response) =>
          successfulSessionPageResponse(response, workspaceId) &&
          new URL(response.url()).searchParams.get("pinsOnly") === "true",
      );
      await background.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "visible",
        });
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
      });
      const response = (await (await reconciledPins).json()) as BrowserSessionPage;
      expect(response.pinned.some((session) => session.id === target.id)).toBe(true);
      await background
        .getByRole("group", { name: "Pinned" })
        .locator(`a[data-session-row="${target.id}"]`)
        .waitFor();
      expect(browserPageErrors.get(context)).toEqual([]);
    } finally {
      try {
        await cleanupPin?.();
      } finally {
        await context.close();
      }
    }
  }, 90_000);

  test("loads project pages independently without pagination on empty projects", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      const suffix = Date.now();
      const projectA = await createChannelThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        `Pagination project A ${suffix}`,
      );
      const projectB = await createChannelThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        `Pagination project B ${suffix}`,
      );
      const emptyProject = await createChannelThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        `Empty pagination project ${suffix}`,
      );
      for (let index = 0; index < 56; index += 1) {
        await createSession(dbClient.db, {
          accountId: projectA.accountId,
          workspaceId,
          initialMessage: `Project A older row ${index + 1}`,
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
          channelId: projectA.id,
        });
        await createSession(dbClient.db, {
          accountId: projectB.accountId,
          workspaceId,
          initialMessage: `Project B older row ${index + 1}`,
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
          channelId: projectB.id,
        });
      }

      const paginationRequests: URL[] = [];
      const sessionPageRead = (request: PlaywrightRequest): URL | null => {
        const url = new URL(request.url());
        return request.method() === "GET" &&
          url.pathname === `/v1/workspaces/${workspaceId}/sessions` &&
          url.searchParams.get("view") === "page"
          ? url
          : null;
      };
      // The home page's Recent sessions panel also reads top-level roots
      // (parentSessionId=null), but with the full projection because it shows
      // model labels. It carries no archive filter, pin or project scope.
      const isRecentSessionsRead = (url: URL) =>
        url.searchParams.get("parentSessionId") === "null" &&
        !url.searchParams.has("archiveStatus") &&
        !url.searchParams.has("channelId") &&
        !url.searchParams.has("pinsOnly");
      // Identify sidebar reads by their query shape, independently of projection:
      // the rail's root page always sends its archive filter, project windows a
      // channelId, and the global pin section pinsOnly.
      const isSidebarRead = (url: URL) =>
        (url.searchParams.get("parentSessionId") === "null" &&
          url.searchParams.has("archiveStatus")) ||
        url.searchParams.has("channelId") ||
        url.searchParams.get("pinsOnly") === "true";
      page.on("request", (request) => {
        const url = sessionPageRead(request);
        if (url && isSidebarRead(url)) {
          paginationRequests.push(url);
        }
      });
      const projectPage = (channelId: string, cursor: string | null) =>
        page.waitForResponse(
          (response) =>
            successfulSessionPageResponse(response, workspaceId, { cursor }) &&
            new URL(response.url()).searchParams.get("channelId") === channelId,
        );
      const recentSessionsRequest = page.waitForRequest((request) => {
        const url = sessionPageRead(request);
        return url !== null && isRecentSessionsRead(url);
      });
      const [projectAResponse, projectBResponse, emptyProjectResponse] = await Promise.all([
        projectPage(projectA.id, null),
        projectPage(projectB.id, null),
        projectPage(emptyProject.id, null),
        page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions`),
      ]);
      // Prove the classification instead of depending on request order: the
      // Recent panel's read is observed on every load and is never counted as
      // a sidebar read, wherever it lands relative to the project windows.
      const recentSessionsUrl = sessionPageRead(await recentSessionsRequest)!;
      expect(isSidebarRead(recentSessionsUrl)).toBe(false);
      const projectAPage = (await projectAResponse.json()) as BrowserSessionPage;
      const projectBPage = (await projectBResponse.json()) as BrowserSessionPage;
      const emptyProjectPage = (await emptyProjectResponse.json()) as BrowserSessionPage;
      expect(
        paginationRequests.every((request) => request.searchParams.get("projection") === "summary"),
      ).toBe(true);
      expect(
        paginationRequests.some((request) => request.searchParams.get("pinsOnly") === "true"),
      ).toBe(true);
      expect(
        paginationRequests.some(
          (request) =>
            request.searchParams.get("parentSessionId") === "null" &&
            !request.searchParams.has("channelId"),
        ),
      ).toBe(true);
      for (const project of [projectA, projectB, emptyProject]) {
        expect(
          paginationRequests.some(
            (request) => request.searchParams.get("channelId") === project.id,
          ),
        ).toBe(true);
      }
      expect(projectAPage.sessions).toHaveLength(4);
      expect(projectAPage.sessions[0]).not.toHaveProperty("initialMessage");
      expect(projectAPage.sessions[0]).not.toHaveProperty("metadata");
      expect(projectBPage.sessions).toHaveLength(4);
      expect(projectAPage.pinned).toEqual([]);
      expect(projectBPage.pinned).toEqual([]);
      expect(projectAPage.nextCursor).toEqual(expect.any(String));
      expect(projectBPage.nextCursor).toEqual(expect.any(String));
      expect(projectAPage.nextCursor).not.toBe(projectBPage.nextCursor);
      expect(emptyProjectPage.sessions).toHaveLength(0);
      expect(emptyProjectPage.nextCursor).toBeNull();
      for (const project of [projectA, projectB, emptyProject]) {
        expect(
          paginationRequests.some(
            (request) =>
              request.searchParams.get("channelId") === project.id &&
              request.searchParams.get("limit") === "4" &&
              request.searchParams.get("includePinned") === "false" &&
              !request.searchParams.has("cursor"),
          ),
        ).toBe(true);
      }
      const projectAGroup = page.getByRole("group", { name: projectA.name });
      const projectBGroup = page.getByRole("group", { name: projectB.name });
      const projectARows = projectAGroup.locator("a[data-session-row]");
      const projectBRows = projectBGroup.locator("a[data-session-row]");
      await waitFor(async () => (await projectARows.count()) === 4, { timeoutMs: 30_000 });
      await waitFor(async () => (await projectBRows.count()) === 4, { timeoutMs: 30_000 });
      await page.screenshot({ path: "/tmp/opengeni-project-page-window.png", fullPage: true });
      const loadProjectA = projectAGroup.getByRole("button", {
        name: `Show 4 more sessions in ${projectA.name}`,
      });
      const loadProjectB = projectBGroup.getByRole("button", {
        name: `Show 4 more sessions in ${projectB.name}`,
      });
      await loadProjectA.waitFor();
      await loadProjectB.waitFor();
      expect(
        await page
          .getByRole("group", { name: emptyProject.name })
          .getByRole("button", { name: /Show \d+\smore|Load older|Retry/ })
          .count(),
      ).toBe(0);
      expect(
        await page.getByRole("button", { name: "Load older sessions in this workspace" }).count(),
      ).toBe(0);
      const footerBefore = await page
        .getByRole("link", { name: "Settings", exact: true })
        .boundingBox();
      const continuationRequests = () =>
        paginationRequests.filter((request) => request.searchParams.has("cursor"));
      // Each disclosure fetches only its small window; the other project stays
      // at four rows and scrolling never triggers hidden-page prefetch.
      let projectACursor = projectAPage.nextCursor;
      for (let visible = 8; visible <= 48; visible += 4) {
        const [response] = await Promise.all([
          projectPage(projectA.id, projectACursor),
          loadProjectA.click(),
        ]);
        const olderPage = (await response.json()) as BrowserSessionPage;
        expect(olderPage.sessions).toHaveLength(4);
        projectACursor = olderPage.nextCursor;
        await waitFor(async () => (await projectARows.count()) === visible, {
          timeoutMs: 30_000,
        });
        expect(await projectBRows.count()).toBe(4);
        expect(continuationRequests()).toHaveLength(visible / 4 - 1);
      }
      await loadProjectA.scrollIntoViewIfNeeded();
      // Scrolling through folders must not grow the rail and hide Archived.
      await page.waitForTimeout(500);
      expect(continuationRequests()).toHaveLength(11);
      expect(await projectARows.count()).toBe(48);
      expect(await projectBRows.count()).toBe(4);
      const scroll = await page.locator("[data-rail-scroll-viewport]").evaluate((element) => ({
        top: element.scrollTop,
        height: element.clientHeight,
        total: element.scrollHeight,
        listOverflow: getComputedStyle(element.querySelector("[data-sessionpin-session-list]")!)
          .overflowY,
      }));
      expect(scroll.top).toBeGreaterThan(0);
      expect(scroll.total).toBeGreaterThan(scroll.height);
      expect(scroll.listOverflow).toBe("visible");
      const [projectAOlderResponse] = await Promise.all([
        projectPage(projectA.id, projectACursor),
        loadProjectA.click(),
      ]);
      const projectAOlderPage = (await projectAOlderResponse.json()) as BrowserSessionPage;
      expect(projectAOlderPage.sessions).toHaveLength(4);
      expect(projectAOlderPage.nextCursor).toEqual(expect.any(String));
      await waitFor(async () => (await projectARows.count()) === 52, { timeoutMs: 30_000 });
      expect(await projectBRows.count()).toBe(4);
      expect(continuationRequests()).toHaveLength(12);
      expect(continuationRequests()[0]!.searchParams.get("channelId")).toBe(projectA.id);
      expect(continuationRequests()[0]!.searchParams.get("cursor")).toBe(projectAPage.nextCursor);
      expect(continuationRequests()[0]!.searchParams.get("limit")).toBe("4");
      const [projectALastResponse] = await Promise.all([
        projectPage(projectA.id, projectAOlderPage.nextCursor),
        loadProjectA.click(),
      ]);
      expect(((await projectALastResponse.json()) as BrowserSessionPage).nextCursor).toBeNull();
      await waitFor(async () => (await projectARows.count()) === 56, { timeoutMs: 30_000 });
      expect(continuationRequests()).toHaveLength(13);

      const footerAfter = await page
        .getByRole("link", { name: "Settings", exact: true })
        .boundingBox();
      expect(footerAfter?.y).toBe(footerBefore?.y);
      let projectBCursor = projectBPage.nextCursor;
      for (let visible = 8; visible <= 48; visible += 4) {
        const [response] = await Promise.all([
          projectPage(projectB.id, projectBCursor),
          loadProjectB.click(),
        ]);
        const olderPage = (await response.json()) as BrowserSessionPage;
        expect(olderPage.sessions).toHaveLength(4);
        projectBCursor = olderPage.nextCursor;
        await waitFor(async () => (await projectBRows.count()) === visible, {
          timeoutMs: 30_000,
        });
        expect(await projectARows.count()).toBe(56);
        expect(continuationRequests()).toHaveLength(13 + visible / 4 - 1);
      }
      const [projectBOlderResponse] = await Promise.all([
        projectPage(projectB.id, projectBCursor),
        loadProjectB.click(),
      ]);
      const projectBOlderPage = (await projectBOlderResponse.json()) as BrowserSessionPage;
      expect(projectBOlderPage.sessions).toHaveLength(4);
      expect(projectBOlderPage.nextCursor).toEqual(expect.any(String));
      await waitFor(async () => (await projectBRows.count()) === 52, { timeoutMs: 30_000 });
      expect(await projectARows.count()).toBe(56);
      expect(continuationRequests()).toHaveLength(25);
      expect(continuationRequests()[13]!.searchParams.get("channelId")).toBe(projectB.id);
      expect(continuationRequests()[13]!.searchParams.get("cursor")).toBe(projectBPage.nextCursor);
      expect(continuationRequests()[13]!.searchParams.get("limit")).toBe("4");
      const [projectBLastResponse] = await Promise.all([
        projectPage(projectB.id, projectBOlderPage.nextCursor),
        loadProjectB.click(),
      ]);
      expect(((await projectBLastResponse.json()) as BrowserSessionPage).nextCursor).toBeNull();
      await waitFor(async () => (await projectBRows.count()) === 56, { timeoutMs: 30_000 });
      expect(continuationRequests()).toHaveLength(26);
      expect(await loadProjectA.count()).toBe(0);
      expect(await loadProjectB.count()).toBe(0);
      // Revalidation reads the retained window in one bounded request, rather
      // than issuing one request for every earlier disclosure click.
      const [refreshedA, refreshedB] = await Promise.all([
        projectPage(projectA.id, null),
        projectPage(projectB.id, null),
        page.evaluate(() => window.dispatchEvent(new Event("focus"))),
      ]);
      expect(new URL(refreshedA.url()).searchParams.get("limit")).toBe("56");
      expect(new URL(refreshedB.url()).searchParams.get("limit")).toBe("56");
      expect(((await refreshedA.json()) as BrowserSessionPage).sessions).toHaveLength(56);
      expect(((await refreshedB.json()) as BrowserSessionPage).sessions).toHaveLength(56);
      await waitFor(
        async () => (await projectARows.count()) === 56 && (await projectBRows.count()) === 56,
      );
    } finally {
      await context.close();
    }
  }, 120_000);

  test("normalizes search-only creators and counts hierarchical browse roots", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        "Created grouping unrelated root",
      );
      const manager = await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        "Created grouping manager",
      );
      const child = await createTitledSession(dbClient.db, {
        accountId: manager.accountId,
        workspaceId,
        initialMessage: "Created grouping child",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        parentSessionId: manager.id,
        createdBy: {
          kind: "subject",
          subjectId: "sessionpin-child-only-creator",
          label: "Child-only creator",
        },
      });

      await navigateWithProjectPages(page, workspaceId, () =>
        page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions`),
      );
      const rail = page.locator("[data-sessionpin-session-list]");
      const managerRow = rail.locator(`a[data-session-row="${manager.id}"]`);
      await managerRow.waitFor();

      const browseIds = await rail
        .locator("a[data-session-row]")
        .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-session-row")));
      const dialog = await openWorkspaceSearch(page, "Created grouping child");
      const matchingSessions = dialog.locator('[aria-label="Matching sessions"]');
      await matchingSessions.getByRole("button", { name: /Created grouping child/ }).waitFor();
      expect(await matchingSessions.locator("[data-search-result]").count()).toBe(1);
      // Workspace search includes the child as a flat result but never changes
      // the independent browse hierarchy or installs a child-only creator filter.
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await managerRow.waitFor();
      expect(
        await rail
          .locator("a[data-session-row]")
          .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-session-row"))),
      ).toEqual(browseIds);
      await page.getByRole("button", { name: /^Session view/ }).click();
      expect(await page.getByText("Selected", { exact: true }).count()).toBe(0);
      await page.getByRole("menuitem", { name: /^Group by/ }).hover();
      const groupedPage = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          successfulSessionPageResponse(response, workspaceId, { cursor: null }) &&
          url.searchParams.get("limit") === "50" &&
          url.searchParams.get("parentSessionId") === "null" &&
          url.searchParams.get("projection") === "summary" &&
          url.searchParams.get("sortBy") === "updatedAt" &&
          url.searchParams.get("archiveStatus") === "active" &&
          !url.searchParams.has("createdBySubjectId") &&
          !url.searchParams.has("channelId")
        );
      });
      await page.getByRole("menuitemradio", { name: "Created date" }).click();
      const groupedRoots = ((await (await groupedPage).json()) as BrowserSessionPage).sessions;
      await page.getByRole("button", { name: "Session view, customized" }).waitFor();
      const liveRegion = rail.locator('[aria-live="polite"]');
      await page.waitForFunction((count) => {
        return (
          document.querySelector('[data-sessionpin-session-list] [aria-live="polite"]')
            ?.textContent === `${count} matching session${count === 1 ? "" : "s"}.`
        );
      }, groupedRoots.length);
      const rootCountAnnouncement = await liveRegion.textContent();
      expect(rootCountAnnouncement).toMatch(/^\d+\smatching sessions?\.$/);

      // Browse grouping keeps root-only pagination and lazy child loading. The
      // child must not appear beside its manager as another top-level result.
      expect(await rail.locator(`a[data-session-row="${child.id}"]`).count()).toBe(0);
      const managerItem = managerRow.locator("xpath=../..");
      await managerItem.getByRole("button", { name: "Expand spawned sessions" }).click();
      const childRow = rail.locator(`a[data-session-row="${child.id}"]`);
      await childRow.waitFor();
      await page.waitForTimeout(250);
      expect(await liveRegion.textContent()).toBe(rootCountAnnouncement);
      expect(
        await childRow.evaluate((element) =>
          element.closest('[role="list"]')?.getAttribute("aria-label"),
        ),
      ).toBe("Spawned sessions from Created grouping manager");
      expect(await rail.locator(`a[data-session-row="${child.id}"]`).count()).toBe(1);
      await expectNoAxeViolations(page, ["[data-sessionpin-session-list]"]);
      await page.screenshot({
        path: "/tmp/opengeni-session-created-group-hierarchy.png",
        fullPage: true,
      });
    } finally {
      await context.close();
    }
  }, 60_000);

  test("acknowledges later output without leaving and reopening the active chat", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    let releaseFirstAcknowledgement = () => {};
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      const target = await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        "Unread active chat",
      );
      await publishAnswer(workspaceId, target.id, "Initial answer awaiting attention");
      const attentionPath = `/v1/workspaces/${workspaceId}/sessions/${target.id}/attention`;
      let acknowledgementAttempts = 0;
      const firstAcknowledgementRelease = new Promise<void>((resolve) => {
        releaseFirstAcknowledgement = resolve;
      });
      let markFirstAcknowledgementStarted = () => {};
      const firstAcknowledgementStarted = new Promise<void>((resolve) => {
        markFirstAcknowledgementStarted = resolve;
      });
      await page.route(`**${attentionPath}`, async (route) => {
        acknowledgementAttempts += 1;
        if (acknowledgementAttempts === 1) {
          markFirstAcknowledgementStarted();
          await firstAcknowledgementRelease;
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ message: "transient acknowledgement failure" }),
          });
          return;
        }
        await route.continue();
      });
      const firstAcknowledgement = page.waitForResponse(
        (response) =>
          response.request().method() === "PUT" &&
          new URL(response.url()).pathname === attentionPath &&
          response.status() === 200,
        { timeout: ACKNOWLEDGEMENT_TIMEOUT_MS },
      );
      await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${target.id}`);
      await firstAcknowledgementStarted;
      const targetRow = page.locator(`a[data-session-row="${target.id}"]`);
      await targetRow.waitFor({ state: "visible", timeout: 10_000 });
      expect(await targetRow.getAttribute("aria-label")).not.toContain("unread");
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForTimeout(100);
      releaseFirstAcknowledgement();
      const firstAcknowledgementResponse = await firstAcknowledgement;
      const firstReadThrough = Number(
        firstAcknowledgementResponse.request().postDataJSON().acknowledgedThroughSequence,
      );
      expect(acknowledgementAttempts).toBeGreaterThanOrEqual(2);
      expect(Number.isSafeInteger(firstReadThrough)).toBe(true);
      // Let every initial tail/load projection settle so the next mutation can
      // only be caused by the event appended below, not by a second initial
      // render of the same chat.
      await page.waitForTimeout(1_500);
      const attemptsBeforeStreaming = acknowledgementAttempts;
      for (let batch = 0; batch < 16; batch += 1) {
        const deltas = await appendSessionEvents(
          dbClient.db,
          workspaceId,
          target.id,
          Array.from({ length: 32 }, () => ({
            type: "agent.message.delta" as const,
            payload: { text: "token ", messageId: "live-progress", phase: "commentary" },
          })),
        );
        await bus.publish(workspaceId, target.id, deltas);
        await Bun.sleep(20);
      }
      const progress = await appendSessionEvents(dbClient.db, workspaceId, target.id, [
        {
          type: "agent.message.completed",
          payload: { text: "Still working", phase: "commentary", messageId: "live-progress" },
        },
      ]);
      await bus.publish(workspaceId, target.id, progress);
      await page.getByText("Still working", { exact: true }).waitFor();
      await page.waitForTimeout(500);
      expect(acknowledgementAttempts).toBe(attemptsBeforeStreaming);
      await page.evaluate((sessionId) => {
        const observedWindow = window as Window & { __activeSessionUnreadFlash?: boolean };
        observedWindow.__activeSessionUnreadFlash = false;
        const row = document.querySelector(`a[data-session-row="${sessionId}"]`);
        if (!row) throw new Error("active session row is missing");
        const observeLabel = () => {
          if (row.getAttribute("aria-label")?.includes("unread")) {
            observedWindow.__activeSessionUnreadFlash = true;
          }
        };
        observeLabel();
        new MutationObserver(observeLabel).observe(row, {
          attributes: true,
          attributeFilter: ["aria-label"],
        });
      }, target.id);

      const laterAcknowledgement = page.waitForResponse(
        (response) =>
          response.request().method() === "PUT" &&
          new URL(response.url()).pathname === attentionPath,
        { timeout: ACKNOWLEDGEMENT_TIMEOUT_MS },
      );
      await publishAnswer(
        workspaceId,
        target.id,
        "Later output arrived while the chat stayed open",
      );
      const laterAcknowledgementResponse = await laterAcknowledgement;
      expect(laterAcknowledgementResponse.status()).toBe(200);
      expect(
        Number(laterAcknowledgementResponse.request().postDataJSON().acknowledgedThroughSequence),
      ).toBeGreaterThan(firstReadThrough);
      await page
        .locator(`a[data-session-row="${target.id}"]`)
        .waitFor({ state: "visible", timeout: 10_000 });
      expect(await targetRow.getAttribute("aria-label")).not.toContain("unread");
      expect(
        await page.evaluate(
          () =>
            (window as Window & { __activeSessionUnreadFlash?: boolean })
              .__activeSessionUnreadFlash,
        ),
      ).toBe(false);

      // Once consumed, a closed chat must stay read through durable cleanup.
      // Reload from the API so optimistic active-chat suppression cannot hide
      // a server-side regression in the meaningful frontier.
      await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions`);
      const cleanup = await appendSessionEvents(dbClient.db, workspaceId, target.id, [
        { type: "sandbox.box.terminated", payload: { reason: "fixture cleanup" } },
        { type: "workspace.revision.captured", payload: {} },
        { type: "turn.event.rejected_late", payload: {} },
      ]);
      await bus.publish(workspaceId, target.id, cleanup);
      await page.reload();
      await targetRow.waitFor();
      expect(await targetRow.getAttribute("aria-label")).not.toContain("unread");
      const afterCleanup = await listPageFromBrowser(page, apiBaseUrl, workspaceId, { limit: 50 });
      expect(afterCleanup.sessions.find((session) => session.id === target.id)?.unread).toBe(false);

      expect(new URL(page.url()).pathname).toBe(`/workspaces/${workspaceId}/sessions`);
      expect(await targetRow.getAttribute("aria-current")).toBeNull();
      await publishAnswer(workspaceId, target.id, "New unseen substantive answer");
      const unseen = await listPageFromBrowser(page, apiBaseUrl, workspaceId, { limit: 50 });
      expect(unseen.sessions.find((session) => session.id === target.id)?.unread).toBe(true);
      await page.reload();
      await targetRow.waitFor();
      expect(new URL(page.url()).pathname).toBe(`/workspaces/${workspaceId}/sessions`);
      await waitFor(
        async () => (await targetRow.getAttribute("aria-label"))?.includes("unread") === true,
      );
      const afterAnswer = await listPageFromBrowser(page, apiBaseUrl, workspaceId, { limit: 50 });
      expect(afterAnswer.sessions.find((session) => session.id === target.id)?.unread).toBe(true);
    } finally {
      releaseFirstAcknowledgement();
      await context.close();
    }
  }, 60_000);

  for (const transition of ["frontier", "workspace"] as const) {
    test(`does not retry an obsolete attention frontier after a ${transition} change`, async () => {
      const context = await configuredContext(browser, {
        viewport: { width: 1280, height: 800 },
        extraHTTPHeaders: ownerHeaders,
      });
      const page = await context.newPage();
      let release = () => {};
      try {
        await page.goto(webBaseUrl);
        const workspaceId = await workspaceFromPage(page);
        const target = await createSessionThroughApi(
          page,
          apiBaseUrl,
          workspaceId,
          `Attention ${transition} fence`,
        );
        await publishAnswer(workspaceId, target.id, "Initial answer awaiting attention");
        let nextWorkspaceId = workspaceId;
        if (transition === "workspace") {
          const response = await fetch(`${apiBaseUrl}/v1/workspaces`, {
            method: "POST",
            headers: { ...ownerHeaders, "content-type": "application/json" },
            body: JSON.stringify({ name: "Attention alternate workspace" }),
          });
          expect(response.status).toBe(201);
          nextWorkspaceId = (await response.json()).id;
        }
        const attentionPath = `/v1/workspaces/${workspaceId}/sessions/${target.id}/attention`;
        let markStarted = () => {};
        const started = new Promise<void>((resolve) => {
          markStarted = resolve;
        });
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        const attempts: number[] = [];
        await page.route(`**${attentionPath}`, async (route) => {
          attempts.push(Number(route.request().postDataJSON().acknowledgedThroughSequence));
          if (attempts.length === 1) {
            markStarted();
            await released;
            await route.fulfill({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({ message: "held acknowledgement failure" }),
            });
          } else await route.continue();
        });
        await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${target.id}`);
        await started;
        const firstSequence = attempts[0]!;
        const firstFailure = page.waitForResponse(
          (response) =>
            response.request().method() === "PUT" &&
            new URL(response.url()).pathname === attentionPath &&
            response.status() === 503,
        );
        if (transition === "frontier") {
          const newer = page.waitForResponse(
            (response) =>
              response.request().method() === "PUT" &&
              new URL(response.url()).pathname === attentionPath &&
              response.ok() &&
              Number(response.request().postDataJSON().acknowledgedThroughSequence) > firstSequence,
          );
          await publishAnswer(workspaceId, target.id, "A newer visible frontier");
          await newer;
        } else {
          const documentMarker = await page.evaluate(() => {
            const marker = crypto.randomUUID();
            (window as Window & { __attentionFenceDocument?: string }).__attentionFenceDocument =
              marker;
            return marker;
          });
          await page.getByRole("button", { name: /Switch workspace/ }).click();
          await page
            .getByRole("menuitem", { name: "Attention alternate workspace", exact: true })
            .click();
          await page.waitForURL(`**/workspaces/${nextWorkspaceId}/sessions`);
          expect(
            await page.evaluate(
              () =>
                (window as Window & { __attentionFenceDocument?: string }).__attentionFenceDocument,
            ),
          ).toBe(documentMarker);
        }
        release();
        expect((await firstFailure).status()).toBe(503);
        await page.waitForTimeout(300);
        expect(attempts.filter((sequence) => sequence === firstSequence)).toHaveLength(1);
      } finally {
        release();
        await context.close();
      }
    }, 60_000);
  }

  test("keeps a rapidly viewed chat read after switching to another chat", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      const first = await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        "Rapid read first chat",
      );
      const second = await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        "Rapid read second chat",
      );
      const firstAnswerSequence = await publishAnswer(workspaceId, first.id, "First chat answer");
      const secondAnswerSequence = await publishAnswer(
        workspaceId,
        second.id,
        "Second chat answer",
      );
      await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions`);
      await page.bringToFront();
      for (const target of [first, second]) {
        const row = page.locator(`a[data-session-row="${target.id}"]`);
        await row.waitFor();
        await waitFor(
          async () => (await row.getAttribute("aria-label"))?.includes("unread") === true,
        );
      }
      expect(await page.evaluate(() => document.hasFocus())).toBe(true);
      const beforeSwitch = await listPageFromBrowser(page, apiBaseUrl, workspaceId, { limit: 50 });
      for (const target of [first, second]) {
        expect(beforeSwitch.sessions.find((session) => session.id === target.id)?.unread).toBe(
          true,
        );
      }

      // Arm both receipts before either click. Completion of the second write
      // does not prove the independent first write committed; a reload must not
      // race that still-in-flight request.
      const acknowledgements = [first, second].map((target) =>
        page.waitForResponse(
          (response) =>
            response.ok() &&
            response.request().method() === "PUT" &&
            new URL(response.url()).pathname ===
              `/v1/workspaces/${workspaceId}/sessions/${target.id}/attention`,
          { timeout: 10_000 },
        ),
      );

      // Exercise the real rail links inside the old 750 ms acknowledgement
      // window. Merely visiting the first chat must commit its read receipt;
      // changing routes cannot cancel or roll back that receipt.
      await page.evaluate(
        ({ firstId, secondId }) => {
          document.querySelector<HTMLElement>(`a[data-session-row="${firstId}"]`)?.click();
          window.setTimeout(() => {
            document.querySelector<HTMLElement>(`a[data-session-row="${secondId}"]`)?.click();
          }, 50);
        },
        { firstId: first.id, secondId: second.id },
      );
      await page.waitForURL(`**/sessions/${second.id}`);
      const receipts = await Promise.all(acknowledgements);
      for (const [index, receipt] of receipts.entries()) {
        expect(receipt.request().postDataJSON().acknowledgedThroughSequence).toBeGreaterThanOrEqual(
          [firstAnswerSequence, secondAnswerSequence][index]!,
        );
        expect((await receipt.json()).unread).toBe(false);
      }
      // The configured header is an external identity label, not the durable
      // subject ID (configured auth namespaces it). Resolve the same browser
      // principal that authored both receipts instead of guessing its DB key.
      const accessResponse = await page.request.get(`${apiBaseUrl}/v1/access/me`);
      expect(accessResponse.ok()).toBe(true);
      const access = await accessResponse.json();
      expect(access.subjectId).toBe("configured:sessionpin-owner");
      const persisted = await shared.admin<{ acknowledgedSequence: number }[]>`
        select acknowledged_sequence as "acknowledgedSequence"
        from session_pins
        where workspace_id = ${workspaceId} and session_id = ${first.id}
          and subject_id = ${access.subjectId}
      `;
      expect(persisted).toHaveLength(1);
      expect(typeof persisted[0]!.acknowledgedSequence).toBe("number");
      expect(persisted[0]!.acknowledgedSequence).toBeGreaterThanOrEqual(firstAnswerSequence);

      await page.reload();
      const firstRow = page.locator(`a[data-session-row="${first.id}"]`);
      await firstRow.waitFor();
      const pageAfterSwitch = await listPageFromBrowser(page, apiBaseUrl, workspaceId, {
        limit: 50,
      });
      expect(pageAfterSwitch.sessions.find((session) => session.id === first.id)?.unread).toBe(
        false,
      );
    } finally {
      await context.close();
    }
  }, 60_000);

  test("pins through UI, reconciles another device, and stays above newer paged/search rows", async () => {
    const deviceA = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const pageA = await deviceA.newPage();
    await pageA.goto(webBaseUrl);
    const workspaceId = await workspaceFromPage(pageA);
    const longTitle = `Master pin target ${"with a deliberately long title ".repeat(6)}`.slice(
      0,
      200,
    );
    const target = await createSessionThroughApi(pageA, apiBaseUrl, workspaceId, longTitle);
    await Bun.sleep(10);
    await createSessionThroughApi(
      pageA,
      apiBaseUrl,
      workspaceId,
      "Ordinary session before the pin",
    );

    const targetUrl = `${webBaseUrl}/workspaces/${workspaceId}/sessions/${target.id}`;
    const initialCommits = await reactCommitCount(pageA);
    expect(initialCommits).toBeGreaterThan(0);
    const successfulTargetPinMutation = (response: PlaywrightResponse): boolean => {
      const url = new URL(response.url());
      return (
        response.ok() &&
        response.request().method() === "PUT" &&
        url.pathname === `/v1/workspaces/${workspaceId}/sessions/${target.id}/pin`
      );
    };
    await pageA.goto(targetUrl);
    // Pin from the ordinary list-row action, not just the header. The header
    // must reconcile from the same server-authoritative member relation.
    const pinMenuItem = pageA
      .locator(`a[data-session-row="${target.id}"]`)
      .locator("xpath=..")
      .getByRole("button", { name: "Pin session", exact: true });
    await pinMenuItem.waitFor();
    const initialPinMutation = pageA.waitForResponse(
      (response) => {
        const url = new URL(response.url());
        return (
          response.request().method() === "PUT" &&
          url.pathname === `/v1/workspaces/${workspaceId}/sessions/${target.id}/pin`
        );
      },
      {
        timeout: 10_000,
      },
    );
    // Press through the locator so the keyboard action remains bound to the
    // menu item even if Radix completes its initial-focus microtask after the
    // item first becomes visible.
    await pinMenuItem.press("Enter");
    const initialPinResponse = await initialPinMutation;
    expect({
      status: initialPinResponse.status(),
      body: await initialPinResponse.text(),
    }).toEqual({ status: 200, body: expect.any(String) });
    // Session navigation now starts the real capture-backed workbench while the
    // session record is still loading. Keep a bounded render budget that includes
    // that intentional parallel surface instead of measuring the rail alone.
    expect((await reactCommitCount(pageA)) - initialCommits).toBeLessThanOrEqual(72);
    const pinnedA = pageA.getByRole("group", { name: "Pinned" });
    await pinnedA.getByRole("link", { name: /^Open Master pin target/ }).waitFor();
    await pageA.waitForFunction(
      () => document.activeElement?.getAttribute("aria-label") === "Unpin session",
    );
    expect(await pageA.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe(
      "Unpin session",
    );
    // The header's "…" menu reconciles from the same relation.
    await expectHeaderPin(pageA, "Unpin");

    // A sibling tab in the same browser context must reconcile through the
    // document-scoped invalidation channel without a reload or the 15s poll.
    // Wait for its actual rail row so the subscription is mounted before the
    // mutation, then require an observable list GET inside a strict 10s bound.
    const sameDeviceTab = await deviceA.newPage();
    await sameDeviceTab.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions`);
    const sameTabPinned = sameDeviceTab.getByRole("group", { name: "Pinned" });
    const sameTabPinnedTarget = sameTabPinned.getByRole("link", {
      name: /^Open Master pin target/,
    });
    await sameTabPinnedTarget.waitFor();
    const sameTabUnpinRefresh = sameDeviceTab.waitForResponse(
      (response) => successfulSessionPageResponse(response, workspaceId),
      { timeout: 10_000 },
    );
    const unpinMutation = pageA.waitForResponse(successfulTargetPinMutation, {
      timeout: 10_000,
    });
    await clickHeaderPin(pageA, "Unpin");
    await expectHeaderPin(pageA, "Pin");
    await Promise.all([unpinMutation, sameTabUnpinRefresh]);
    await sameTabPinnedTarget.waitFor({ state: "detached" });

    const sameTabRepinRefresh = sameDeviceTab.waitForResponse(
      (response) => successfulSessionPageResponse(response, workspaceId),
      { timeout: 10_000 },
    );
    const repinMutation = pageA.waitForResponse(successfulTargetPinMutation, {
      timeout: 10_000,
    });
    await clickHeaderPin(pageA, "Pin");
    await expectHeaderPin(pageA, "Unpin");
    await Promise.all([repinMutation, sameTabRepinRefresh]);
    await sameTabPinnedTarget.waitFor();
    // Includes five opens of the header's "…" menu, where Pin lives.
    expect((await reactCommitCount(pageA)) - initialCommits).toBeLessThanOrEqual(192);

    // A genuinely separate browser context represents another device: it owns
    // independent document, cache, BroadcastChannel, and focus state, while the
    // local-mode authenticated principal is intentionally the same human.
    const deviceB = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const pageB = await deviceB.newPage();
    await pageB.goto(targetUrl);
    await expectHeaderPin(pageB, "Unpin");
    await createSessionThroughApi(pageB, apiBaseUrl, workspaceId, "Newer unrelated activity");
    await pageB.reload();
    await expectHeaderPin(pageB, "Unpin");
    const pinnedB = pageB.getByRole("group", { name: "Pinned" });
    await pinnedB.getByRole("link", { name: /^Open Master pin target/ }).waitFor();
    expect(
      await pinnedB
        .getByRole("link", { name: /^Open / })
        .first()
        .getAttribute("aria-label"),
    ).toStartWith("Open Master pin target");

    // A different member in the same workspace must keep their own ordinary
    // ordering and header state. This context uses the same public configured
    // access path but a distinct authenticated subject; owner pins never leak.
    const otherMember = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: otherMemberHeaders,
    });
    const otherPage = await otherMember.newPage();
    await otherPage.goto(targetUrl);
    await expectHeaderPin(otherPage, "Pin");
    expect(await otherPage.getByRole("group", { name: "Pinned" }).count()).toBe(0);

    // Server-backed workspace search is a separate dialog, not a rail filter.
    // Its matching pin appears once; closing it leaves unrelated browse rows
    // and the member's pinned section intact.
    const browseIds = await pageB
      .locator("[data-sessionpin-session-list] a[data-session-row]")
      .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-session-row")));
    const dialog = await openWorkspaceSearch(pageB, "Master pin target");
    const matchingSessions = dialog.locator('[aria-label="Matching sessions"]');
    await matchingSessions.getByRole("button", { name: /Master pin target/ }).waitFor();
    expect(await matchingSessions.locator("[data-search-result]").count()).toBe(1);
    expect(await matchingSessions.getByText("Newer unrelated activity").count()).toBe(0);
    await pageB.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await pinnedB.getByRole("link", { name: /^Open Master pin target/ }).waitFor();
    await pageB
      .getByRole("link", { name: /^Open Newer unrelated activity/ })
      .waitFor({ timeout: 10_000 });
    expect(
      await pageB
        .locator("[data-sessionpin-session-list] a[data-session-row]")
        .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-session-row"))),
    ).toEqual(browseIds);

    // Pagination is also exercised through the normal authenticated browser API
    // path. Pins are complete on every page and never consume/duplicate an
    // ordinary cursor slot.
    const firstPage = await listPageFromBrowser(pageB, apiBaseUrl, workspaceId, { limit: 1 });
    expect(firstPage.pinned.map((session) => session.id)).toEqual([target.id]);
    expect(firstPage.sessions.map((session) => session.id)).not.toContain(target.id);
    expect(firstPage.nextCursor).toBeTruthy();
    const secondPage = await listPageFromBrowser(pageB, apiBaseUrl, workspaceId, {
      limit: 1,
      cursor: firstPage.nextCursor!,
    });
    expect(secondPage.pinned.map((session) => session.id)).toEqual([target.id]);
    expect(secondPage.sessions.map((session) => session.id)).not.toContain(target.id);
    const filtered = await listPageFromBrowser(pageB, apiBaseUrl, workspaceId, {
      limit: 1,
      search: "Master pin target",
    });
    expect(filtered.pinned.map((session) => session.id)).toEqual([target.id]);
    expect(filtered.sessions).toEqual([]);

    // The rail uses real roving focus. Arrow navigation changes document focus,
    // Home returns to the pin, and Enter activates the currently focused row.
    const targetRow = pinnedB.getByRole("link", {
      name: /^Open Master pin target/,
    });

    // A boundary key is a navigation no-op. If it records the already-current
    // row as an intent, moving to that row's actions and then refreshing the
    // list incorrectly steals focus back to the row.
    const boundaryRow = pageB.locator("[data-sessionpin-session-list] a[data-session-row]").first();
    const boundarySessionId = await boundaryRow.getAttribute("data-session-row");
    if (!boundarySessionId) throw new Error("expected a visible boundary session row");
    await boundaryRow.focus();
    await pageB.keyboard.press("Home");
    const boundaryActions = pageB.locator(
      `button[data-session-actions="${boundarySessionId}"][data-session-actions-mode="quick"]:not([data-session-action="archive"])`,
    );
    await boundaryActions.focus();
    const boundaryRefresh = pageB.waitForResponse(
      (response) => successfulSessionPageResponse(response, workspaceId),
      { timeout: 10_000 },
    );
    await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
    await boundaryRefresh;
    expect(
      await pageB.evaluate(() => document.activeElement?.getAttribute("data-session-actions")),
    ).toBe(boundarySessionId);

    await targetRow.focus();
    await pageB.keyboard.press("ArrowDown");
    expect(
      await pageB.evaluate(() => document.activeElement?.getAttribute("data-session-focus")),
    ).not.toBeNull();
    expect(
      await pageB.evaluate(() => document.activeElement?.getAttribute("aria-label")),
    ).not.toStartWith("Open Master pin target");
    await pageB.keyboard.press("Home");
    expect(
      await pageB.evaluate(() => document.activeElement?.getAttribute("aria-label")),
    ).toStartWith("Open Master pin target");

    // A data refresh must preserve the keyboard user's still-visible roving
    // target rather than jumping focus back to the route-active pinned row.
    await pageB.keyboard.press("ArrowDown");
    const focusedBeforeRefresh = await pageB.evaluate(() =>
      document.activeElement?.getAttribute("aria-label"),
    );
    expect(focusedBeforeRefresh).not.toBeNull();
    expect(focusedBeforeRefresh).not.toStartWith("Open Master pin target");
    await createSessionThroughApi(pageB, apiBaseUrl, workspaceId, "Refresh-only activity");
    await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
    await pageB
      .getByRole("link", { name: /^Open Refresh-only activity/ })
      .waitFor({ timeout: 10_000 });
    expect(await pageB.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe(
      focusedBeforeRefresh,
    );

    // Validate semantic/contrast regressions in both desktop themes while the
    // real pinned rail and session header are visible, and retain inspectable
    // visual evidence outside the source tree.
    for (const theme of ["light", "dark"] as const) {
      await setTheme(pageB, theme);
      await expectNoPageOverflow(pageB);
      await expectNoAxeViolations(pageB, ["header", "[data-sessionpin-session-list]"]);
      await pageB.screenshot({
        path: `/tmp/sessionpin-session-pin-desktop-${theme}.png`,
        fullPage: true,
      });
    }

    // Offline failure rolls the exact optimistic projection back. Retrying
    // online through the same header action succeeds without a second logical
    // pin state or an OCC dead end.
    await deviceB.setOffline(true);
    await clickHeaderPin(pageB, "Unpin");
    await pageB.getByText("Couldn't unpin session", { exact: true }).waitFor();
    await expectHeaderPin(pageB, "Unpin");
    await deviceB.setOffline(false);
    await clickHeaderPin(pageB, "Unpin");
    await expectHeaderPin(pageB, "Pin");

    // A different device has no shared browser channel. Returning focus must
    // trigger a real server reconciliation without reloading the document.
    const crossDeviceRefresh = pageA.waitForResponse(
      (response) => {
        const url = new URL(response.url());
        return (
          successfulSessionPageResponse(response, workspaceId) &&
          url.searchParams.get("pinsOnly") === "true"
        );
      },
      { timeout: 10_000 },
    );
    await pageA.evaluate(() => window.dispatchEvent(new Event("focus")));
    await crossDeviceRefresh;
    await expectHeaderPin(pageA, "Pin");
    await pageA.getByRole("group", { name: "Pinned" }).waitFor({ state: "detached" });
    expect(await pageA.getByRole("group", { name: "Pinned" }).count()).toBe(0);

    // Pin from the header as a fresh OCC revision, then prove both the second
    // owner device and the other member reconcile to their respective truths.
    await clickHeaderPin(pageA, "Pin");
    await expectHeaderPin(pageA, "Unpin");
    await pageB.reload();
    await expectHeaderPin(pageB, "Unpin");
    await otherPage.reload();
    await expectHeaderPin(otherPage, "Pin");
    expect(await otherPage.getByRole("group", { name: "Pinned" }).count()).toBe(0);

    expect(browserPageErrors.get(deviceA)).toEqual([]);
    expect(browserPageErrors.get(deviceB)).toEqual([]);
    expect(browserPageErrors.get(otherMember)).toEqual([]);

    await otherMember.close();
    await deviceB.close();
    await deviceA.close();
  }, 150_000);

  test("shows pin and archive on hover, opens the full menu on right-click, and restores quick-action focus", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      const target = await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        "Failed row-menu rollback target",
      );
      await setSessionPinThroughApi(page, apiBaseUrl, workspaceId, target, true);
      await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${target.id}`);
      const targetLink = page.locator(`a[data-session-row="${target.id}"]`);
      const targetRow = targetLink.locator("xpath=..");
      const quickActions = targetRow.locator(`[data-session-quick-actions="${target.id}"]`);
      const overflow = targetRow.locator(
        `button[data-session-actions="${target.id}"][data-session-actions-mode="overflow"]`,
      );
      const unpin = targetRow.getByRole("button", { name: "Unpin session", exact: true });

      await targetLink.waitFor();
      await page.mouse.move(1000, 700);
      await page.waitForFunction((sessionId) => {
        const actions = document.querySelector(`[data-session-quick-actions="${sessionId}"]`);
        return actions instanceof HTMLElement && getComputedStyle(actions).opacity === "0";
      }, target.id);
      expect(await quickActions.evaluate((element) => getComputedStyle(element).opacity)).toBe("0");
      expect(await overflow.evaluate((element) => getComputedStyle(element).display)).toBe("none");
      await targetLink.hover();
      await page.waitForFunction((sessionId) => {
        const actions = document.querySelector(`[data-session-quick-actions="${sessionId}"]`);
        return actions instanceof HTMLElement && getComputedStyle(actions).opacity === "1";
      }, target.id);
      await unpin.waitFor();
      await targetRow.getByRole("button", { name: "Archive session", exact: true }).waitFor();
      await page.screenshot({
        path: "/tmp/opengeni-session-row-quick-actions.png",
        fullPage: true,
      });

      await targetLink.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Rename", exact: true }).waitFor();
      await page.getByRole("menuitem", { name: "Unpin", exact: true }).waitFor();
      await page.getByRole("menuitem", { name: "Archive", exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await unpin.focus();

      let putAttempts = 0;
      let authoritativeGets = 0;
      const pinUrl = `${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions/${target.id}/pin`;
      await page.route(pinUrl, async (route) => {
        if (route.request().method() === "PUT") {
          putAttempts += 1;
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: "synthetic row-menu failure" }),
          });
          return;
        }
        await route.continue();
      });
      const sessionUrl = `${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions/${target.id}`;
      await page.route(sessionUrl, async (route) => {
        if (route.request().method() === "GET") authoritativeGets += 1;
        await route.continue();
      });

      // Route registration yields to background refreshes. Address the direct
      // action so a refresh cannot move focus before keyboard activation.
      await unpin.press("Enter");
      await page.getByText("Couldn't unpin session", { exact: true }).waitFor();
      await targetRow.getByRole("button", { name: "Unpin session", exact: true }).waitFor();
      await page.waitForFunction(
        (sessionId) =>
          document.activeElement?.getAttribute("data-session-actions") === sessionId &&
          document.activeElement?.getAttribute("data-session-actions-mode") === "quick",
        target.id,
      );
      expect(putAttempts).toBe(1);
      expect(authoritativeGets).toBeGreaterThan(0);
      expect(
        await page.evaluate(() => document.activeElement?.getAttribute("data-session-actions")),
      ).toBe(target.id);
      expect(
        await page.evaluate(() =>
          document.activeElement?.getAttribute("data-session-actions-mode"),
        ),
      ).toBe("quick");

      const archiveUrl = `${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions/${target.id}/archive`;
      await page.route(archiveUrl, async (route) => {
        if (route.request().method() !== "PUT") return route.continue();
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "synthetic archive failure" }),
        });
      });
      await targetRow.getByRole("button", { name: "Archive session", exact: true }).press("Enter");
      await page.getByText("Couldn't archive the chat.", { exact: true }).waitFor();
      await targetRow.getByRole("button", { name: "Archive session", exact: true }).waitFor();
      await page.waitForFunction(
        (sessionId) =>
          document.activeElement?.getAttribute("data-session-actions") === sessionId &&
          document.activeElement?.getAttribute("aria-label") === "Archive session",
        target.id,
        { timeout: 5000 },
      );
    } finally {
      await context.close();
    }
  }, 90_000);

  test("offers a bottom-right Undo notification after archiving a session", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      const target = await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        "Archive undo target",
      );
      await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${target.id}`);
      const row = page.locator(`a[data-session-row="${target.id}"]`).locator("xpath=..");
      const archivePath = `/v1/workspaces/${workspaceId}/sessions/${target.id}/archive`;
      const archivedResponse = page.waitForResponse(
        (response) => new URL(response.url()).pathname === archivePath && response.ok(),
      );
      // The list reads after the archive stay open until Undo is clicked, as on
      // a slow connection: Undo must still work.
      let releaseReads = () => {};
      const readsReleased = new Promise<void>((resolve) => {
        releaseReads = resolve;
      });
      let heldReads = 0;
      const listReads = (url: URL) => url.pathname === `/v1/workspaces/${workspaceId}/sessions`;
      await page.route(
        (url) => url.pathname === archivePath,
        async (route) => {
          const response = await route.fetch();
          await page.route(listReads, async (read) => {
            if (read.request().method() !== "GET") return await read.fallback();
            heldReads += 1;
            await readsReleased;
            await read.fallback().catch(() => undefined);
          });
          await route.fulfill({ response });
        },
        { times: 1 },
      );
      // No question first: the chat leaves the list at once, with Undo.
      await row.getByRole("button", { name: "Archive session", exact: true }).press("Enter");
      const notification = page
        .locator("[data-sonner-toast]")
        .filter({ hasText: "Archived “Archive undo target”" });
      await notification.waitFor();
      await notification.getByText(/restore it from there/).waitFor();
      const undoRequest = page.waitForRequest(
        (request) => new URL(request.url()).pathname === archivePath,
      );
      await waitFor(() => heldReads > 0);
      await notification.getByRole("button", { name: "Undo", exact: true }).click();
      await notification.waitFor({ state: "detached" });
      releaseReads();
      const archived = await (await archivedResponse).json();
      expect(archived.archived).toBe(true);
      expect((await undoRequest).postDataJSON()).toEqual({ archived: false });
      const toaster = page.locator("[data-sonner-toaster]");
      expect(await toaster.getAttribute("data-x-position")).toBe("right");
      expect(await toaster.getAttribute("data-y-position")).toBe("bottom");
      await page.getByText("Archive undone.", { exact: true }).waitFor();
      await row.getByRole("button", { name: "Archive session", exact: true }).waitFor();
      const restored = await page.request.get(
        `${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions/${target.id}`,
      );
      expect((await restored.json()).archived).toBe(false);
    } finally {
      await context.close();
    }
  }, 90_000);

  for (const settlement of ["success", "failure"] as const) {
    test(`ignores a delayed archive ${settlement} after switching workspaces`, async () => {
      const context = await configuredContext(browser, {
        viewport: { width: 1280, height: 800 },
        extraHTTPHeaders: ownerHeaders,
      });
      const page = await context.newPage();
      let release = () => {};
      try {
        await page.goto(webBaseUrl);
        const workspaceId = await workspaceFromPage(page);
        const target = await createSessionThroughApi(
          page,
          apiBaseUrl,
          workspaceId,
          "Archive fence",
        );
        const alternateName = `Archive alternate ${settlement}`;
        const alternate = await page.request.post(`${apiBaseUrl}/v1/workspaces`, {
          data: { name: alternateName },
        });
        expect(alternate.status()).toBe(201);
        const nextWorkspaceId = (await alternate.json()).id;
        const archivePath = `/v1/workspaces/${workspaceId}/sessions/${target.id}/archive`;
        let markStarted = () => {};
        const started = new Promise<void>((resolve) => {
          markStarted = resolve;
        });
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        await page.route(`**${archivePath}`, async (route) => {
          // Success is a real committed write whose response arrives late.
          const response = settlement === "success" ? await route.fetch() : undefined;
          markStarted();
          await released;
          if (response) await route.fulfill({ response });
          else
            await route.fulfill({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({ message: "held archive failure" }),
            });
        });
        await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${target.id}`);
        await page
          .locator(`a[data-session-row="${target.id}"]`)
          .locator("xpath=..")
          .getByRole("button", { name: "Archive session", exact: true })
          .press("Enter");
        await started;
        // Use the SPA switch so the old async callback and global toaster survive.
        await page.getByRole("button", { name: /Switch workspace/ }).click();
        await page.getByRole("menuitem", { name: alternateName, exact: true }).click();
        await page.waitForURL(`**/workspaces/${nextWorkspaceId}/sessions`);
        const settled = page.waitForResponse(
          (response) => new URL(response.url()).pathname === archivePath,
        );
        release();
        await settled;
        await page.waitForTimeout(500);
        expect(
          await page
            .locator("[data-sonner-toast]")
            .filter({
              hasText: /Archived “|Couldn't archive the chat/,
            })
            .count(),
        ).toBe(0);
        expect(await page.locator(`a[data-session-row="${target.id}"]`).count()).toBe(0);
      } finally {
        release();
        await context.close();
      }
    }, 90_000);
  }

  test("Undo after the undo window still brings the chat back", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      const target = await createSessionThroughApi(page, apiBaseUrl, workspaceId, "Archive final");
      await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${target.id}`);
      await page
        .locator(`a[data-session-row="${target.id}"]`)
        .locator("xpath=..")
        .getByRole("button", { name: "Archive session", exact: true })
        .press("Enter");
      const notification = page.locator("[data-sonner-toast]").filter({ hasText: "Archived “" });
      await notification.waitFor();
      // Keep the notification open while the window passes.
      await notification.hover();
      await shared.admin`update sessions set archived_at = archived_at - interval '1 minute'
        where id = ${target.id}`;
      const sessionUrl = `${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions/${target.id}`;
      const unarchived = page.waitForResponse(
        (response) => response.url() === `${sessionUrl}/archive` && response.ok(),
      );
      await notification.getByRole("button", { name: "Undo", exact: true }).click();
      // Past the window the archive is no longer a one-way door: the chat
      // returns at once, or from long-term storage if it already moved there.
      const body = await (await unarchived).json();
      expect(body.archived === false || body.retention?.archive?.restoring === true).toBe(true);
      await page
        .locator("[data-sonner-toast]")
        .filter({ hasText: /Archive undone\.|Restoring “Archive final”/ })
        .first()
        .waitFor();
      expect(await page.getByText("Couldn't undo the archive.", { exact: true }).count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 90_000);

  test("retains group rows and leaves unrelated pagination failures retryable", async () => {
    const context = await configuredContext(browser, {
      // This proof counts the rail's four-row Show more steps across page
      // boundaries. A short rail has no spare height, so it adds no automatic
      // fill rows and keeps that exact step contract.
      viewport: { width: 1280, height: 400 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    try {
      // Keep this search/cursor fixture in one Today bucket. Date is fixed,
      // but real timers and polling still run; midnight is a different query.
      await page.clock.setFixedTime(new Date());
      await page.goto(webBaseUrl);
      await workspaceFromPage(page, "Last activity");
      // Isolate browse pagination without relying on the retired inline filter.
      const workspaceResponse = await page.request.post(`${apiBaseUrl}/v1/workspaces`, {
        data: { name: `Pagination browse ${Date.now()}` },
      });
      expect(workspaceResponse.status()).toBe(201);
      const workspaceId: string = (await workspaceResponse.json()).id;
      await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions`);
      await workspaceFromPage(page, "Last activity");
      const batch = `Expired cursor batch ${Date.now()}`;
      let sentinel: BrowserSession | null = null;
      // Bootstrap authority through the public API, then seed the remaining
      // fixture rows through the normal DB lifecycle. Listing, pagination and
      // mutations remain real API operations.
      sentinel = await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        "Pagination sentinel prompt",
      );
      // Give the oldest root a unique title for dialog search and later prove
      // a real archive write removes it from the loaded active browse window.
      const namedSentinel = await page.request.patch(
        `${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions/${sentinel.id}`,
        { data: { title: `${batch} oldest sentinel` } },
      );
      expect(namedSentinel.ok()).toBe(true);
      await appendSessionEventsAndUpdateSession(
        dbClient.db,
        workspaceId,
        sentinel.id,
        [{ type: "agent.updated", payload: { source: "pagination fixture settled" } }],
        { status: "idle" },
      );
      for (let index = 1; index < 106; index += 1) {
        const seeded = await createTitledSession(dbClient.db, {
          accountId: sentinel.accountId,
          workspaceId,
          initialMessage: `${batch} row ${index + 1}`,
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
          createdBy: { kind: "subject", subjectId: "sessionpin-owner" },
        });
        await appendSessionEventsAndUpdateSession(
          dbClient.db,
          workspaceId,
          seeded.id,
          [{ type: "agent.updated", payload: { source: "pagination fixture settled" } }],
          { status: "idle" },
        );
      }

      // Reload the dedicated workspace to obtain its normal unfiltered page.
      const firstPageResponse = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return (
            successfulSessionPageResponse(response, workspaceId, { cursor: null }) &&
            url.searchParams.get("limit") === "50" &&
            !url.searchParams.has("pinsOnly") &&
            !url.searchParams.has("updatedFrom")
          );
        },
        { timeout: 30_000 },
      );
      await page.reload();
      const firstPage = (await (await firstPageResponse).json()) as BrowserSessionPage;
      expect(firstPage.sessions).toHaveLength(50);
      expect(firstPage.nextCursor).toBeTruthy();

      const todayGroup = page.getByRole("group", { name: "Today" });
      const loadOlder = todayGroup.getByRole("button", {
        name: "Show 4 more sessions in Today",
      });
      await loadOlder.waitFor({ timeout: 15_000 });
      const visibleRows = page.locator("[data-sessionpin-session-list] a[data-session-row]");
      await waitFor(async () => (await visibleRows.count()) === 4, { timeoutMs: 30_000 });
      const filteredRequests: URL[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (
          request.method() === "GET" &&
          url.pathname === `/v1/workspaces/${workspaceId}/sessions` &&
          url.searchParams.has("updatedFrom") &&
          !url.searchParams.has("updatedBefore") &&
          !url.searchParams.has("search")
        ) {
          filteredRequests.push(url);
        }
      });
      for (let visible = 8; visible <= 48; visible += 4) {
        await loadOlder.click();
        await waitFor(async () => (await visibleRows.count()) === visible, {
          timeoutMs: 30_000,
        });
        expect(filteredRequests).toHaveLength(0);
      }
      const filteredFirstPageResponse = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return (
            successfulSessionPageResponse(response, workspaceId, {
              cursor: null,
            }) &&
            url.searchParams.has("updatedFrom") &&
            !url.searchParams.has("updatedBefore")
          );
        },
        { timeout: 10_000 },
      );
      const filteredSecondPageResponse = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return (
            successfulSessionPageResponse(response, workspaceId) &&
            url.searchParams.has("cursor") &&
            url.searchParams.has("updatedFrom") &&
            !url.searchParams.has("updatedBefore")
          );
        },
        { timeout: 10_000 },
      );
      await loadOlder.scrollIntoViewIfNeeded();
      await loadOlder.click();
      const filteredFirstPage = (await (
        await filteredFirstPageResponse
      ).json()) as BrowserSessionPage;
      expect(filteredFirstPage.sessions).toHaveLength(50);
      expect(filteredFirstPage.nextCursor).toBeTruthy();
      const secondPageResponse = await filteredSecondPageResponse;
      expect(new URL(secondPageResponse.url()).searchParams.get("cursor")).toBe(
        filteredFirstPage.nextCursor,
      );
      const filteredSecondPage = (await secondPageResponse.json()) as BrowserSessionPage;
      expect(filteredSecondPage.sessions).toHaveLength(50);
      expect(filteredSecondPage.nextCursor).toBeTruthy();
      expect(filteredRequests).toHaveLength(2);
      expect(filteredRequests.every((request) => request.searchParams.get("limit") === "50")).toBe(
        true,
      );
      const retainedId = filteredFirstPage.sessions[0]!.id;
      await page.locator(`a[data-session-row="${retainedId}"]`).waitFor();
      await waitFor(async () => (await visibleRows.count()) === 52, { timeoutMs: 30_000 });
      for (let visible = 56; visible <= 100; visible += 4) {
        await loadOlder.click();
        await waitFor(async () => (await visibleRows.count()) === visible, {
          timeoutMs: 30_000,
        });
        expect(filteredRequests).toHaveLength(2);
      }
      expect(await visibleRows.count()).toBe(100);

      // Searching an older title uses the global dialog and must not replace
      // the already-loaded group window or discard its continuation cursor.
      const beforeSearchIds = await visibleRows.evaluateAll((rows) =>
        rows.map((row) => row.getAttribute("data-session-row")),
      );
      const dialog = await openWorkspaceSearch(page, `${batch} oldest sentinel`);
      await dialog
        .locator('[aria-label="Matching sessions"]')
        .getByRole("button", { name: new RegExp(`${batch} oldest sentinel`) })
        .waitFor();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      expect(
        await visibleRows.evaluateAll((rows) =>
          rows.map((row) => row.getAttribute("data-session-row")),
        ),
      ).toEqual(beforeSearchIds);

      // A generic 500 is not treated as cursor expiry: loaded rows stay put and
      // the exact current cursor remains explicitly retryable.
      let injectedFailure = false;
      await page.route(`${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions?**`, async (route) => {
        const url = new URL(route.request().url());
        if (
          !injectedFailure &&
          url.searchParams.get("cursor") === filteredSecondPage.nextCursor &&
          !url.searchParams.get("search")
        ) {
          injectedFailure = true;
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: "synthetic unrelated failure" }),
          });
          return;
        }
        await route.continue();
      });
      await loadOlder.scrollIntoViewIfNeeded();
      await loadOlder.click();
      const retryOlder = todayGroup.getByRole("button", {
        name: "Retry sessions in Today",
      });
      await retryOlder.waitFor({ timeout: 10_000 });
      expect(injectedFailure).toBe(true);
      await page.waitForFunction(
        () =>
          document.querySelectorAll("[data-sessionpin-session-list] a[data-session-row]").length ===
          100,
      );
      expect(await visibleRows.count()).toBe(100);
      await page.locator(`a[data-session-row="${retainedId}"]`).waitFor();

      // The stateless keyset remains retryable after an unrelated failure; no
      // server snapshot expires or forces a page-one rebase. The exact cursor
      // resumes at the final six rows and keeps all previously painted rows.
      const finalPageResponse = page.waitForResponse(
        (response) =>
          successfulSessionPageResponse(response, workspaceId, {
            cursor: filteredSecondPage.nextCursor,
          }),
        { timeout: 10_000 },
      );
      await retryOlder.focus();
      await retryOlder.press("Enter");
      const finalPage = (await (await finalPageResponse).json()) as BrowserSessionPage;
      expect(finalPage.sessions).toHaveLength(6);
      expect(finalPage.nextCursor).toBeNull();
      // Retrying a failed page does not silently disclose it. The final six
      // cached roots still require a four-row step and the remaining two.
      await loadOlder.and(page.locator(":focus")).waitFor();
      expect(await visibleRows.count()).toBe(100);
      await loadOlder.press("Enter");
      await waitFor(async () => (await visibleRows.count()) === 104, { timeoutMs: 30_000 });
      const showLastTwo = todayGroup.getByRole("button", {
        name: "Show 2 more sessions in Today",
        exact: true,
      });
      await showLastTwo.press("Enter");
      await page.locator(`a[data-session-row="${sentinel!.id}"]`).waitFor();
      await page.waitForFunction(
        () => document.activeElement?.id === "session-group-today",
        undefined,
        { timeout: 10_000 },
      );
      const visibleIds = await visibleRows.evaluateAll((rows) =>
        rows.map((row) => row.getAttribute("data-session-row")),
      );
      expect(visibleIds).toHaveLength(106);
      expect(new Set(visibleIds).size).toBe(106);
      // A write from another device can change membership outside page one.
      // The exhausted group must revalidate its loaded window on the ordinary
      // poll, without requiring navigation or discarding the other 105 rows.
      const sentinelUrl = `${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions/${sentinel!.id}`;
      const sentinelState = await (await page.request.get(sentinelUrl)).json();
      const archived = await page.request.put(`${sentinelUrl}/archive`, {
        data: { archived: true, expectedVersion: sentinelState.archiveVersion },
      });
      expect(archived.ok()).toBe(true);
      await page.locator(`a[data-session-row="${sentinel!.id}"]`).waitFor({
        state: "detached",
        timeout: 30_000,
      });
      expect(await visibleRows.count()).toBe(105);
    } finally {
      await context.close();
    }
  }, 180_000);

  test("keeps lazy hierarchy, nested pins, keyboard order, and nested-list semantics truthful", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      const manager = await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        "Pinned hierarchy manager",
      );
      const ordinaryChild = await createTitledSession(dbClient.db, {
        accountId: manager.accountId,
        workspaceId,
        initialMessage: "Ordinary manager child",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        parentSessionId: manager.id,
      });
      const intermediary = await createTitledSession(dbClient.db, {
        accountId: manager.accountId,
        workspaceId,
        initialMessage: "Lazy hierarchy intermediary",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        parentSessionId: manager.id,
      });
      const intermediarySibling = await createTitledSession(dbClient.db, {
        accountId: manager.accountId,
        workspaceId,
        initialMessage: "Ordinary intermediary child",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        parentSessionId: intermediary.id,
      });
      const descendant = await createTitledSession(dbClient.db, {
        accountId: manager.accountId,
        workspaceId,
        initialMessage: "Pinned hierarchy descendant",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        parentSessionId: intermediary.id,
      });
      const leaf = await createTitledSession(dbClient.db, {
        accountId: manager.accountId,
        workspaceId,
        initialMessage: "Descendant-owned leaf",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        parentSessionId: descendant.id,
      });

      await setSessionPinThroughApi(page, apiBaseUrl, workspaceId, manager, true);
      await Bun.sleep(10);
      const pinnedDescendant = await setSessionPinThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        descendant,
        true,
      );

      // A direct child route hydrates its parent branch in the background.
      // Hold that request open so any transient tree feedback remains visible
      // long enough to catch: route reconciliation must not append a loading
      // row beneath the workstream.
      const childPagePattern = `${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions?**`;
      let releaseChildPage!: () => void;
      let markChildPageStarted!: () => void;
      let markChildPageFinished!: () => void;
      let childPageRequestStarted = false;
      const childPageGate = new Promise<void>((resolve) => {
        releaseChildPage = resolve;
      });
      const childPageStarted = new Promise<void>((resolve) => {
        markChildPageStarted = resolve;
      });
      const childPageFinished = new Promise<void>((resolve) => {
        markChildPageFinished = resolve;
      });
      const holdChildPage = async (route: Route): Promise<void> => {
        const url = new URL(route.request().url());
        if (
          url.searchParams.get("parentSessionId") !== manager.id ||
          url.searchParams.has("cursor")
        ) {
          await route.continue();
          return;
        }
        childPageRequestStarted = true;
        markChildPageStarted();
        await childPageGate;
        await route.continue();
        markChildPageFinished();
      };
      await page.route(childPagePattern, holdChildPage);
      try {
        await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${ordinaryChild.id}`);
        await page
          .getByTestId("session-timeline")
          .getByText("Ordinary manager child", { exact: true })
          .waitFor();
        await childPageStarted;
        expect(
          await page
            .locator("[data-sessionpin-session-list]")
            .getByText("Loading sessions…", { exact: true })
            .count(),
        ).toBe(0);
      } finally {
        releaseChildPage();
        if (childPageRequestStarted) await childPageFinished;
        await page.unroute(childPagePattern, holdChildPage);
      }

      await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${manager.id}`);

      const pinnedList = page.getByRole("list", { name: "Pinned sessions" });
      await pinnedList.waitFor();
      const topLevelPin = (sessionId: string) =>
        pinnedList.locator(`:scope > [role="listitem"] > div > a[data-session-row="${sessionId}"]`);
      const topLevelPinItem = (sessionId: string) => topLevelPin(sessionId).locator("xpath=../..");
      await topLevelPin(descendant.id).waitFor();
      await topLevelPin(manager.id).waitFor();
      const hierarchyPinOrder = await pinnedList
        .locator(':scope > [role="listitem"] > div > a[data-session-row]')
        .evaluateAll(
          (rows, hierarchyIds) =>
            rows
              .map((row) => row.getAttribute("data-session-row"))
              .filter((id): id is string => id !== null && hierarchyIds.includes(id)),
          [descendant.id, manager.id],
        );
      // Other scenarios deliberately retain their own pins in this real
      // workspace. Assert the deterministic order of this hierarchy's two
      // explicit pin roots without assuming the authenticated member has no
      // unrelated personal pins.
      expect(hierarchyPinOrder).toEqual([descendant.id, manager.id]);

      // The manager arrives with only a server hierarchy summary. Expanding it
      // loads the two direct children, but the explicit nested pin remains an
      // independent top-level shortcut and is pruned from the manager branch.
      const managerItem = topLevelPinItem(manager.id);
      await managerItem.getByRole("button", { name: "Expand spawned sessions" }).click();
      const managerChildren = managerItem.getByRole("list", {
        name: "Spawned sessions from Pinned hierarchy manager",
      });
      await managerChildren.getByRole("link", { name: /^Open Ordinary manager child/ }).waitFor();
      await managerChildren
        .getByRole("link", { name: /^Open Lazy hierarchy intermediary/ })
        .waitFor();
      expect(await topLevelPin(descendant.id).count()).toBe(1);
      expect(await managerChildren.locator(`a[data-session-row="${descendant.id}"]`).count()).toBe(
        0,
      );

      // The intermediary retains an expand affordance for its ordinary child
      // even while pin ownership prunes the direct pinned child. Its lazy page
      // returns both projections, which puts the descendant's positive pin in
      // the child-page cache without rendering it twice. A later remote unpin
      // must reconcile that cached revision rather than leave a permanent stale
      // top-level shortcut.
      const intermediaryChildPage = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          successfulSessionPageResponse(response, workspaceId) &&
          url.searchParams.get("parentSessionId") === intermediary.id
        );
      });
      await managerChildren.getByRole("button", { name: "Expand spawned sessions" }).click();
      await intermediaryChildPage;
      const intermediaryChildren = managerChildren.getByRole("list", {
        name: "Spawned sessions from Lazy hierarchy intermediary",
      });
      await intermediaryChildren
        .locator(`a[data-session-row="${intermediarySibling.id}"]`)
        .waitFor();
      expect(
        await intermediaryChildren.locator(`a[data-session-row="${descendant.id}"]`).count(),
      ).toBe(0);

      // The descendant shortcut owns its unpinned leaf. Its nested list is
      // explicit to assistive technology, and keyboard order includes every
      // expanded descendant once before advancing to the next pin root.
      const descendantItem = topLevelPinItem(descendant.id);
      await descendantItem.getByRole("button", { name: "Expand spawned sessions" }).click();
      const descendantChildren = descendantItem.getByRole("list", {
        name: "Spawned sessions from Pinned hierarchy descendant",
      });
      await descendantChildren.locator(`a[data-session-row="${leaf.id}"]`).waitFor();
      const descendantRow = topLevelPin(descendant.id);
      await descendantRow.focus();
      await page.keyboard.press("ArrowDown");
      expect(
        await page.evaluate(() => document.activeElement?.getAttribute("data-session-row")),
      ).toBe(leaf.id);
      await page.keyboard.press("ArrowDown");
      expect(
        await page.evaluate(() => document.activeElement?.getAttribute("data-session-row")),
      ).toBe(manager.id);
      const visiblePinIds = await pinnedList
        .locator("a[data-session-row]")
        .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-session-row")));
      expect(new Set(visiblePinIds).size).toBe(visiblePinIds.length);
      await expectNoAxeViolations(page, ["[data-sessionpin-session-list]"]);

      // Unpin from a different device/API context while the manager—not the
      // descendant—is the active route. Focus reconciliation refreshes the
      // complete pins-only page, then point-reads the absent cached pin revision.
      const pinsOnlyRefresh = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          successfulSessionPageResponse(response, workspaceId) &&
          url.searchParams.get("pinsOnly") === "true"
        );
      });
      const descendantPointRead = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          response.ok() &&
          response.request().method() === "GET" &&
          url.pathname === `/v1/workspaces/${workspaceId}/sessions/${descendant.id}`
        );
      });
      // The intermediary's child page also carries the new pin revision. If it
      // reloads before the pins-only page answers, the rail rightly skips the
      // point read this step is about, so hold it until the point read is seen.
      const childPageReload = (url: URL) =>
        url.pathname === `/v1/workspaces/${workspaceId}/sessions` &&
        url.searchParams.get("parentSessionId") === intermediary.id;
      let releaseChildReload!: () => void;
      const childReloadReleased = new Promise<void>((resolve) => {
        releaseChildReload = resolve;
      });
      const heldChildReloads: Promise<void>[] = [];
      const holdChildReload = (route: Route) => {
        const continued = childReloadReleased.then(() => route.continue());
        heldChildReloads.push(continued);
        return continued;
      };
      await page.route(childPageReload, holdChildReload);
      try {
        // Install both observers before the remote mutation. The ordinary 15s
        // pin poll may otherwise reconcile between the mutation response and the
        // explicit focus refresh, making a truthful point read invisible to the
        // acceptance harness.
        await setSessionPinThroughApi(page, apiBaseUrl, workspaceId, pinnedDescendant, false);
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await Promise.all([pinsOnlyRefresh, descendantPointRead]);
      } finally {
        releaseChildReload();
        // Removing the route settles requests it still holds, so let them go first.
        await Promise.all(heldChildReloads);
        await page.unroute(childPageReload, holdChildReload);
      }
      const topLevelPinnedDescendant = page.locator(
        `[role="list"][aria-label="Pinned sessions"] > [role="listitem"] > div > a[data-session-row="${descendant.id}"]`,
      );
      await waitFor(async () => (await topLevelPinnedDescendant.count()) === 0, {
        timeoutMs: 10_000,
      });
      await intermediaryChildren.locator(`a[data-session-row="${descendant.id}"]`).waitFor();
      expect(ordinaryChild.id).toBeTruthy();
    } finally {
      await context.close();
    }
  }, 120_000);

  for (const responseLoss of ["before dispatch", "after commit"] as const) {
    test(`retries with the selected model and no new user message when the response is lost ${responseLoss}`, async () => {
      const context = await configuredContext(browser, {
        viewport: { width: 1280, height: 800 },
        extraHTTPHeaders: ownerHeaders,
      });
      const page = await context.newPage();
      try {
        await page.goto(webBaseUrl);
        const workspaceId = await workspaceFromPage(page);
        const failed = await createSessionThroughApi(
          page,
          apiBaseUrl,
          workspaceId,
          "Failed session actions",
        );
        const [identity] = await shared.admin<Array<{ workflowId: string }>>`
        select temporal_workflow_id as "workflowId" from sessions
        where workspace_id = ${workspaceId} and id = ${failed.id}`;
        if (!identity?.workflowId) throw new Error("Fixture workflow identity missing");
        const failure = await failSessionWorkBeforeAttemptClaim(dbClient.db, workspaceId, {
          accountId: failed.accountId,
          sessionId: failed.id,
          workflowId: identity.workflowId,
          trigger: { kind: "next" },
          error: "Fixture model unavailable before execution",
        });
        expect(failure.action).toBe("failed");
        expect(failure.turnId).toBeTruthy();
        // Ordinary Retry supports this configured principal. Checkpoint consent
        // does not: its managed-human restriction must not gate a no-compute route.
        const recoveryUrl = `${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions/${failed.id}/sandbox-recovery`;
        expect((await context.request.get(recoveryUrl)).status()).toBe(403);
        let recoveryReads = 0;
        page.on("request", (request) => {
          if (request.url() === recoveryUrl) recoveryReads++;
        });
        await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${failed.id}`);
        const banner = page.getByTestId("failed-session-banner");
        const chooseModel = page.getByRole("button", {
          name: "Model and effort",
          exact: true,
        });
        await chooseModel.waitFor();
        await waitFor(async () => !(await chooseModel.isDisabled()));
        await chooseModel.click();
        await page.getByRole("dialog", { name: "Model and effort", exact: true }).waitFor();
        await page.getByRole("textbox", { name: "Search models or providers" }).waitFor();
        const selectedModel = "gpt-5.6-terra";
        await page.getByTestId(`model-picker-choice-${selectedModel}`).click();
        expect(
          await page.getByRole("dialog", { name: "Model and effort", exact: true }).isVisible(),
        ).toBe(true);
        await page.keyboard.press("Escape");
        await page
          .getByRole("dialog", { name: "Model and effort", exact: true })
          .waitFor({ state: "detached" });
        const retryButton = banner.getByRole("button", { name: "Retry", exact: true });
        await waitFor(async () => !(await retryButton.isDisabled()));
        expect(recoveryReads).toBe(0);
        let submissions = 0;
        const submittedBodies: Record<string, unknown>[] = [];
        type RetryReceipt = {
          outcome: "accepted" | "replayed";
          turnId: string;
          failureEventId: string;
        };
        let committedReceipt: RetryReceipt | null = null;
        let committedTurnIds: string[] | null = null;
        await page.route(
          `${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions/${failed.id}/retry`,
          async (route) => {
            submissions++;
            submittedBodies.push(route.request().postDataJSON());
            if (submissions === 1) {
              if (responseLoss === "after commit") {
                // The real API commits first. Only its response is lost; current
                // reads and SSE remain real so the UI must reconcile the result.
                const committed = await route.fetch();
                expect(committed.ok()).toBe(true);
                committedReceipt = (await committed.json()) as RetryReceipt;
                committedTurnIds = (
                  await shared.admin<Array<{ id: string }>>`
                select id from session_turns
                where workspace_id = ${workspaceId} and session_id = ${failed.id}
                order by id`
                ).map((row) => row.id);
              }
              await route.fulfill({
                status: 503,
                contentType: "application/json",
                body: JSON.stringify({ error: "Fixture temporarily unavailable" }),
              });
            } else await route.continue();
          },
        );
        const submission = page.waitForResponse(
          (response) =>
            response.request().method() === "POST" &&
            response.url().endsWith(`/sessions/${failed.id}/retry`),
        );
        await retryButton.click();
        const receipt = await submission;
        expect(receipt.status()).toBe(503);
        let acceptedReceipt: RetryReceipt;
        if (responseLoss === "before dispatch") {
          await banner.getByRole("alert").waitFor();
          expect(await banner.getByRole("alert").textContent()).toContain("Retry not confirmed");
          const checkRetry = banner.getByRole("button", { name: "Check retry", exact: true });
          await waitFor(async () => !(await checkRetry.isDisabled()));
          expect(await chooseModel.isDisabled()).toBe(true);
          expect(
            await page.getByRole("button", { name: "Model and effort", exact: true }).isDisabled(),
          ).toBe(true);
          const retryReceipt = page.waitForResponse(
            (response) =>
              response.request().method() === "POST" &&
              response.url().endsWith(`/sessions/${failed.id}/retry`),
          );
          await checkRetry.click();
          const confirmed = await retryReceipt;
          expect(confirmed.ok()).toBe(true);
          acceptedReceipt = (await confirmed.json()) as RetryReceipt;
          expect(acceptedReceipt.outcome).toBe("accepted");
        } else {
          // Successful read reconciliation removes the failed-session controls;
          // it must not manufacture another retry just because the POST was lost.
          await banner.waitFor({ state: "detached" });
          expect(submissions).toBe(1);
          expect(committedReceipt!.outcome).toBe("accepted");
          // Replay the browser's exact operation through the real public API to
          // prove the lost receipt is recoverable, not another accepted turn.
          acceptedReceipt = (await page.evaluate(
            async ({ url, input }) => {
              const response = await fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(input),
              });
              if (!response.ok) throw new Error(`retry replay failed: ${response.status}`);
              return await response.json();
            },
            {
              url: `${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions/${failed.id}/retry`,
              input: submittedBodies[0]!,
            },
          )) as RetryReceipt;
          expect(acceptedReceipt.outcome).toBe("replayed");
          expect(acceptedReceipt.turnId).toBe(committedReceipt!.turnId);
          expect(acceptedReceipt.failureEventId).toBe(committedReceipt!.failureEventId);
          const currentTurnIds = (
            await shared.admin<Array<{ id: string }>>`
          select id from session_turns
          where workspace_id = ${workspaceId} and session_id = ${failed.id}
          order by id`
          ).map((row) => row.id);
          expect(currentTurnIds).toEqual(committedTurnIds!);
        }
        expect(submissions).toBe(2);
        expect(submittedBodies[1]).toEqual(submittedBodies[0]);
        expect(submittedBodies[0]).not.toHaveProperty("text");
        expect(submittedBodies[0]?.model).toBe(selectedModel);
        const [acceptedTurn] = await shared.admin<Array<{ model: string }>>`
        select model from session_turns
        where workspace_id = ${workspaceId} and session_id = ${failed.id}
          and id = ${acceptedReceipt.turnId}`;
        expect(acceptedTurn?.model).toBe(selectedModel);
        const evidence = await page.evaluate(
          async ({ apiBaseUrl: fixtureApiUrl, workspaceId: fixtureWorkspaceId, id }) => {
            const response = await fetch(
              `${fixtureApiUrl}/v1/workspaces/${fixtureWorkspaceId}/sessions/${id}/events`,
            );
            if (!response.ok) throw new Error(`events failed: ${response.status}`);
            return await response.json();
          },
          { apiBaseUrl, workspaceId, id: failed.id },
        );
        const userMessages = evidence.filter(
          (event: { type: string }) => event.type === "user.message",
        );
        expect(userMessages).toHaveLength(1);
        expect(userMessages[0]?.payload.text).toBe("Failed session actions");
        expect(
          await page.getByText("Continue from the last failure", { exact: false }).count(),
        ).toBe(0);
      } finally {
        await context.close();
      }
    }, 60_000);
  }

  test("opens the exact child from pending and delivered results without claiming the failed parent completed", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      const parent = await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        "Failed result parent",
      );
      const child = await createTitledSession(dbClient.db, {
        accountId: parent.accountId,
        workspaceId,
        initialMessage: "Child with verified PR result",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        parentSessionId: parent.id,
        createdBy: { kind: "subject", subjectId: "sessionpin-owner" },
      });
      // Historical delivered receipts and current pending receipts are distinct.
      // Both travel through the actual API and event projection in the browser.
      await appendSessionEvents(dbClient.db, workspaceId, parent.id, [
        {
          type: "system.update.delivered",
          payload: {
            historyItemId: crypto.randomUUID(),
            count: 2,
            members: [0, 1].map((index) => ({
              id: crypto.randomUUID(),
              kind: "child_terminal_result",
              classification: index === 0 ? "success" : "failure",
              sourceId: child.id,
              summary:
                index === 0
                  ? "Earlier turn went idle waiting for CI."
                  : "Earlier review turn failed.",
            })),
          },
        },
      ]);
      for (let index = 0; index < 9; index += 1) {
        await addSessionSystemUpdate(dbClient.db, {
          accountId: parent.accountId,
          workspaceId,
          sessionId: parent.id,
          kind: "child_terminal_result",
          classification: "success",
          sourceId: child.id,
          dedupeKey: `child-result-browser:${parent.id}:${index}`,
          summary:
            index === 8
              ? "The child reports that its PR merged after review and green CI."
              : "The child went idle while waiting for CI; its goal is not complete.",
          payload: { type: "child_terminal_result", childSessionId: child.id, status: "idle" },
        });
      }
      await appendSessionEventsAndUpdateSession(
        dbClient.db,
        workspaceId,
        parent.id,
        [
          {
            type: "session.status.changed",
            payload: { status: "failed", code: "pre_claim_failure" },
          },
        ],
        { status: "failed" },
      );
      const parentUrl = `${webBaseUrl}/workspaces/${workspaceId}/sessions/${parent.id}`;
      await page.goto(parentUrl);
      await page.getByTestId("failed-session-banner").waitFor();
      const delivered = page.locator("details[data-og-machine-input-batch]");
      // The pill names the child from session lineage once it is known; a
      // result only means the child went idle, so it never says "finished".
      const deliveredLabel = (await delivered.locator("summary").first().textContent()) ?? "";
      expect(
        ["2\u00a0agent results received", "2\u00a0updates from "].some((label) =>
          deliveredLabel.startsWith(label),
        ),
      ).toBe(true);
      expect(deliveredLabel).not.toContain("finished");
      await delivered.locator("summary").first().click();
      const openChild = delivered.getByRole("button", { name: /^Open / });
      expect(await openChild.count()).toBe(2);
      await openChild.first().click();
      await page.waitForURL(`**/sessions/${child.id}`);
      expect(new URL(page.url()).pathname.endsWith(child.id)).toBe(true);
      await page.goBack();
      await page.getByTestId("failed-session-banner").waitFor();
      await page.getByRole("button", { name: "Session activity", exact: true }).click();
      const incoming = page.getByRole("list", { name: "Incoming updates", exact: true });
      await incoming.waitFor();
      await page.getByText("Waiting to be included in an agent turn.", { exact: true }).waitFor();
      expect(await incoming.getByRole("listitem").count()).toBe(9);
      expect(
        await incoming.getByRole("button", { name: "View session", exact: true }).count(),
      ).toBe(9);
      expect(await page.getByTestId("failed-session-banner").isVisible()).toBe(true);
      const mobileContext = await configuredContext(browser, {
        viewport: { width: 375, height: 812 },
        extraHTTPHeaders: ownerHeaders,
      });
      try {
        const mobilePage = await mobileContext.newPage();
        mobilePage.on("pageerror", (error) => errors.push(error.message));
        await mobilePage.goto(parentUrl);
        await mobilePage.getByTestId("failed-session-banner").waitFor();
        await mobilePage.getByRole("button", { name: "Session activity", exact: true }).click();
        const mobileIncoming = mobilePage.getByRole("list", {
          name: "Incoming updates",
          exact: true,
        });
        await mobileIncoming.waitFor();
        await mobilePage
          .getByText("Waiting to be included in an agent turn.", { exact: true })
          .scrollIntoViewIfNeeded();
        expect(
          await mobilePage.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
          ),
        ).toBe(true);
        await mobilePage.screenshot({
          path: `${process.env.TMPDIR ?? "/tmp"}/opengeni-child-results-mobile.png`,
        });
        await mobileIncoming
          .getByRole("button", { name: "View session", exact: true })
          .last()
          .click();
        await mobilePage.waitForURL(`**/sessions/${child.id}`);
        expect(new URL(mobilePage.url()).pathname.endsWith(child.id)).toBe(true);
      } finally {
        await mobileContext.close();
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 90_000);

  test("opens waiting descendants at every depth from a failed parent in Needs you", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      // These scenarios share a configured workspace, so earlier fixtures can
      // legitimately contribute attention outside the painted project window.
      const attentionBefore = await needsYouCountFromBrowser(page, apiBaseUrl, workspaceId);
      const parent = await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        "Attention failed parent",
      );
      const makeChild = (parentSessionId: string, title: string) =>
        createTitledSession(dbClient.db, {
          accountId: parent.accountId,
          workspaceId,
          initialMessage: title,
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
          parentSessionId,
          createdBy: { kind: "subject", subjectId: "sessionpin-owner" },
        });
      const child = await makeChild(parent.id, "Attention direct child");
      const grandchild = await makeChild(child.id, "Attention nested child");
      // Fixture lifecycle events use the ordinary scoped event/status adapter.
      for (const [id, status] of [
        [parent.id, "failed"],
        [child.id, "requires_action"],
        [grandchild.id, "requires_action"],
      ] as const) {
        await appendSessionEventsAndUpdateSession(
          dbClient.db,
          workspaceId,
          id,
          [{ type: "session.status.changed", payload: { status } }],
          { status },
        );
      }
      const evidence = await page.evaluate(
        async ({
          apiBaseUrl: fixtureApiUrl,
          workspaceId: fixtureWorkspaceId,
          rootId,
          grandchildId,
        }) => {
          const root = `${fixtureApiUrl}/v1/workspaces/${fixtureWorkspaceId}`;
          const pause = await fetch(`${root}/sessions/${grandchildId}/control`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "pause", clientEventId: crypto.randomUUID() }),
          });
          if (!pause.ok)
            throw new Error(`Pause fixture failed: ${pause.status} ${await pause.text()}`);
          const query = new URLSearchParams({
            rootSessionId: rootId,
            statuses: "requires_action",
            limit: "1",
          });
          const first = await fetch(`${root}/agent-topology?${query}`).then((r) => r.json());
          if (!first.nextCursor) throw new Error("Expected a cursor for two waiting depths");
          query.set("cursor", first.nextCursor);
          const second = await fetch(`${root}/agent-topology?${query}`).then((r) => r.json());
          const direct = await fetch(
            `${root}/agent-topology?${new URLSearchParams({ rootSessionId: rootId, parentSessionId: rootId, statuses: "requires_action" })}`,
          ).then((r) => r.json());
          return {
            all: [...first.sessions, ...second.sessions].map((s) => ({
              id: s.id,
              depth: s.nestedAgentDepth,
              pause: s.pause.state,
            })),
            direct: direct.sessions.map((s) => s.id),
          };
        },
        {
          apiBaseUrl,
          workspaceId,
          rootId: parent.id,
          grandchildId: grandchild.id,
        },
      );
      expect(evidence.all.map((s) => s.id).sort()).toEqual([child.id, grandchild.id].sort());
      expect(evidence.all.find((s) => s.id === grandchild.id)).toMatchObject({
        depth: 2,
        pause: "paused",
      });
      expect(evidence.direct).toEqual([child.id]);
      // New idle roots push the attention tree outside the four-row project window.
      for (let index = 0; index < 6; index++)
        await createSessionThroughApi(page, apiBaseUrl, workspaceId, `New idle fixture ${index}`);
      await navigateWithProjectPages(page, workspaceId, () => page.reload());
      expect(await page.locator(`a[data-session-row="${parent.id}"]`).count()).toBe(0);
      // The rail's "Needs you" view keeps the failed workstream with its
      // spawned agents, so every waiting depth stays one click away.
      const needsYouCount = attentionBefore + 1;
      expect(await needsYouCountFromBrowser(page, apiBaseUrl, workspaceId)).toBe(needsYouCount);
      await page
        .getByRole("button", {
          name: `Session view, ${needsYouCount} ${needsYouCount === 1 ? "session needs" : "sessions need"} you`,
          exact: true,
        })
        .click();
      await page.getByRole("menuitem", { name: /^Status/ }).focus();
      await page.keyboard.press("ArrowRight");
      await page.getByRole("menuitemradio", { name: /^Needs you/ }).click();
      await page
        .getByRole("button", { name: "Session view, showing sessions that need you", exact: true })
        .waitFor();
      const rowFor = (id: string) => page.locator(`a[data-session-row][href$="/sessions/${id}"]`);
      for (const id of [parent.id, child.id]) {
        await rowFor(id).waitFor();
        await rowFor(id)
          .locator("xpath=../..")
          .getByRole("button", { name: "Expand spawned sessions" })
          .click();
      }
      const nested = rowFor(grandchild.id);
      await nested.waitFor();
      expect(await nested.innerText()).toContain("Attention nested child");
      await page.screenshot({ path: "/tmp/ux-needs-you-child-routing.png", fullPage: true });
      await nested.click();
      await waitFor(() => page.url().endsWith(`/sessions/${grandchild.id}`));
    } finally {
      await context.close();
    }
  }, 60_000);

  test("keeps pinned workstreams with attention beyond the painted-tree depth", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      const attentionBefore = await needsYouCountFromBrowser(page, apiBaseUrl, workspaceId);
      const root = await createSessionThroughApi(page, apiBaseUrl, workspaceId, "Deep pinned root");
      await withWorkspaceRls(dbClient.db, workspaceId, async (scoped) => {
        await scoped.execute(sql`update workspaces
          set settings = settings || '{"maxNestedAgentDepth":64}'::jsonb
          where id = ${workspaceId}`);
      });
      await appendSessionEventsAndUpdateSession(
        dbClient.db,
        workspaceId,
        root.id,
        [{ type: "session.status.changed", payload: { status: "idle" } }],
        { status: "idle" },
      );
      let parentId = root.id;
      for (let depth = 1; depth <= 33; depth++) {
        const child = await createTitledSession(dbClient.db, {
          accountId: root.accountId,
          workspaceId,
          initialMessage: `Deep child ${depth}`,
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
          parentSessionId: parentId,
          createdBy: { kind: "subject", subjectId: "sessionpin-owner" },
        });
        parentId = child.id;
      }
      await appendSessionEventsAndUpdateSession(
        dbClient.db,
        workspaceId,
        parentId,
        [{ type: "session.status.changed", payload: { status: "requires_action" } }],
        { status: "requires_action" },
      );
      await setSessionPinThroughApi(page, apiBaseUrl, workspaceId, root, true);
      await navigateWithProjectPages(page, workspaceId, () => page.reload());
      // The depth-33 descendant contributes exactly one more root workstream,
      // independent of earlier fixtures and the treeStats painted-depth cap.
      const needsYouCount = attentionBefore + 1;
      expect(await needsYouCountFromBrowser(page, apiBaseUrl, workspaceId)).toBe(needsYouCount);
      await page
        .getByRole("button", {
          name: `Session view, ${needsYouCount} ${needsYouCount === 1 ? "session needs" : "sessions need"} you`,
          exact: true,
        })
        .click();
      await page.getByRole("menuitem", { name: /^Status/ }).focus();
      await page.keyboard.press("ArrowRight");
      const filteredPage = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname.endsWith("/sessions") &&
          url.searchParams.get("needsYouOnly") === "true" &&
          url.searchParams.get("includeTotals") === "true"
        );
      });
      await page.getByRole("menuitemradio", { name: /^Needs you/ }).click();
      const receipt = await (await filteredPage).json();
      expect(receipt.pinned.map((session: { id: string }) => session.id)).toEqual([root.id]);
      expect(receipt.pinned[0].treeStats.attentionDescendants).toBe(0);
      await page
        .getByRole("button", { name: "Session view, showing sessions that need you", exact: true })
        .waitFor();
      await page.locator(`a[data-session-row="${root.id}"]`).waitFor();
      await page.screenshot({ path: "/tmp/ux-needs-you-deep-pinned.png", fullPage: true });
    } finally {
      await context.close();
    }
  }, 60_000);

  test("renders one truthful queue, goal, and agents stack above the composer", async () => {
    const desktop = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    let mobile: BrowserContext | null = null;
    let queueWorkspaceId: string | null = null;
    try {
      const desktopPage = await desktop.newPage();
      await desktopPage.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(desktopPage);
      // This test covers the queue surface, so Send queues here.
      await setWorkspaceBusySend(apiBaseUrl, workspaceId, "queue");
      queueWorkspaceId = workspaceId;
      const manager = await createSessionThroughApi(
        desktopPage,
        apiBaseUrl,
        workspaceId,
        "Inspect the full session-control surface",
        {
          goal: {
            text: "Make queueing, goals, and agent activity completely understandable",
            successCriteria: "The UI has one compact and truthful surface for each concept.",
          },
        },
      );

      // Child lineage is intentionally not caller-forgeable through the public
      // create-session API: only a worker-signed parent grant may create it. This
      // browser fixture seeds that trusted relationship directly, then exercises
      // the ordinary authenticated lineage read and production UI rendering.
      const childSessionIds: string[] = [];
      for (const index of [1, 2]) {
        const child = await createTitledSession(dbClient.db, {
          accountId: manager.accountId,
          workspaceId,
          initialMessage: `Trusted child agent ${index}`,
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
          parentSessionId: manager.id,
        });
        childSessionIds.push(child.id);
      }
      const grandchild = await createTitledSession(dbClient.db, {
        accountId: manager.accountId,
        workspaceId,
        initialMessage: `Intermediate agent ${"with a long descriptive title ".repeat(4)}`.slice(
          0,
          200,
        ),
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        parentSessionId: childSessionIds[0]!,
      });
      const deepChild = await createTitledSession(dbClient.db, {
        accountId: manager.accountId,
        workspaceId,
        initialMessage: `Deep nested agent ${"with a long descriptive title ".repeat(5)}`.slice(
          0,
          200,
        ),
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        parentSessionId: grandchild.id,
      });

      const managerUrl = `${webBaseUrl}/workspaces/${workspaceId}/sessions/${manager.id}`;
      await desktopPage.goto(managerUrl);
      const chrome = desktopPage.getByTestId("session-chrome");
      const queueChip = desktopPage.getByTestId("session-chrome-queue");
      const goalChip = desktopPage.getByTestId("session-chrome-goal");
      const activityButton = desktopPage.getByRole("button", {
        name: "Session activity",
        exact: true,
      });
      const composer = desktopPage.getByLabel("Message the agent");
      const timeline = desktopPage.getByTestId("session-timeline");
      await timeline
        .getByText("Inspect the full session-control surface", { exact: true })
        .waitFor();
      expect(await queueChip.count()).toBe(0);
      await goalChip.waitFor();
      await activityButton.waitFor();
      await activityButton.click();
      await chrome.getByRole("button", { name: /^\d+\sagents?$/ }).waitFor();
      await activityButton.click();
      await composer.waitFor();
      expect(await desktopPage.getByTestId("session-chrome").count()).toBe(1);
      expect(
        await desktopPage.getByRole("button", { name: "Session activity", exact: true }).count(),
      ).toBe(1);
      const [chromeBounds, composerBounds] = await Promise.all([
        chrome.boundingBox(),
        composer.locator("xpath=ancestor::*[@data-og-composer-id][1]").boundingBox(),
      ]);
      expect(chromeBounds).not.toBeNull();
      expect(composerBounds).not.toBeNull();
      expect(Math.abs((chromeBounds?.x ?? 0) - (composerBounds?.x ?? 0))).toBeLessThanOrEqual(1);
      expect(
        Math.abs((chromeBounds?.width ?? 0) - (composerBounds?.width ?? 0)),
      ).toBeLessThanOrEqual(1);

      // The initial prompt is already in chat, never presented as queued. Later
      // sends wait in the one visible queue because the inert workflow client
      // deliberately leaves the accepted initial turn pending.
      await composer.fill("A first prompt queued from the composer");
      await submitQueuedComposerPrompt(
        desktopPage,
        apiBaseUrl,
        workspaceId,
        manager.id,
        "A first prompt queued from the composer",
      );
      await queueChip.getByText("1 queued", { exact: true }).waitFor({ timeout: 20_000 });
      await composer.fill("A second prompt queued from the composer");
      await submitQueuedComposerPrompt(
        desktopPage,
        apiBaseUrl,
        workspaceId,
        manager.id,
        "A second prompt queued from the composer",
      );
      await queueChip.getByText("2 queued", { exact: true }).waitFor({ timeout: 20_000 });
      // Queue receipts pulse the compact control; open it to inspect the prompts.
      if ((await queueChip.getAttribute("aria-expanded")) !== "true") {
        await queueChip.click();
      }
      await chrome.getByRole("list", { name: "Queued prompts" }).waitFor();
      const queuePanel = chrome.locator('[data-og-session-chrome-panel-frame="queue"]');
      await waitFor(
        async () =>
          (await queuePanel.evaluate((element) => Number(getComputedStyle(element).opacity))) >= 1,
        { timeoutMs: 2_000 },
      );
      const queuedRows = chrome.getByRole("list", { name: "Queued prompts" }).getByRole("listitem");
      expect(await queuedRows.count()).toBe(2);
      expect(await queuedRows.nth(0).innerText()).toContain(
        "A first prompt queued from the composer",
      );
      expect(await queuedRows.nth(1).innerText()).toContain(
        "A second prompt queued from the composer",
      );

      // Retain the fully expanded queue—not only its compact summary—as
      // inspectable release evidence in both themes. This is the exact surface
      // where users reorder, edit, steer, or delete a waiting prompt.
      for (const theme of ["light", "dark"] as const) {
        await setTheme(desktopPage, theme);
        // Keep the hover-revealed actions visible while Axe inspects their text.
        const steerAction = chrome.getByRole("button", {
          name: "Steer queued prompt 2",
          exact: true,
        });
        await steerAction.focus();
        await steerAction.evaluate(async (node) => {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          await Promise.all(
            node
              .parentElement!.getAnimations()
              .map((animation) => animation.finished.catch(() => undefined)),
          );
        });
        await expectNoPageOverflow(desktopPage);
        await expectNoAxeViolations(desktopPage, ["[data-testid=session-chrome]"]);
        await desktopPage.screenshot({
          path: `/tmp/opengeni-session-control-queue-expanded-${theme}.png`,
          fullPage: true,
        });
      }

      // Move controls mutate the one durable queue. The server remains the
      // order authority after every operation.
      await chrome.getByRole("button", { name: "Move queued prompt 2 up" }).click();
      await expectRowPrompt(queuedRows, 0, "A second prompt queued from the composer");
      await chrome.getByRole("button", { name: "Move queued prompt 1 down" }).click();
      await expectRowPrompt(queuedRows, 0, "A first prompt queued from the composer");

      // Edit is a checkout: it removes the exact queue row and restores the
      // complete durable prompt into the composer, where Enter submits it again.
      // A pre-existing draft is never silently destroyed: the queue row stays
      // put until the user explicitly confirms replacement.
      await composer.fill("Unsent local draft that must not be overwritten");
      await chrome.getByRole("button", { name: "Edit queued prompt 2" }).click();
      await chrome.getByText("Replace it with this queued prompt?").waitFor();
      expect(await queuedRows.count()).toBe(2);
      expect(await composer.inputValue()).toBe("Unsent local draft that must not be overwritten");
      await chrome.getByRole("button", { name: "Keep current draft" }).click();
      expect(await queuedRows.count()).toBe(2);
      // The confirmation above is intentionally exercised while the local
      // draft may still be unsaved. Settle that accepted draft before clearing
      // it so cleanup cannot race two opposite autosaves under a loaded runner.
      await waitForComposerDraftText(
        desktopPage,
        apiBaseUrl,
        workspaceId,
        manager.id,
        "Unsent local draft that must not be overwritten",
      );
      await composer.fill("");
      await waitForComposerDraftText(desktopPage, apiBaseUrl, workspaceId, manager.id, "");
      await chrome.getByRole("button", { name: "Edit queued prompt 2" }).click();
      await waitFor(
        async () => (await composer.inputValue()) === "A second prompt queued from the composer",
        { timeoutMs: 10_000 },
      );
      await queueChip.getByText("1 queued", { exact: true }).waitFor();
      await composer.fill("A second prompt queued from the composer (edited)");
      await submitQueuedComposerPrompt(
        desktopPage,
        apiBaseUrl,
        workspaceId,
        manager.id,
        "A second prompt queued from the composer (edited)",
      );
      await queueChip.getByText("2 queued", { exact: true }).waitFor();

      // Hold an old queue read deliberately while the chat is paused, so the
      // page still carries the pre-pause control fence: Steer must reject that
      // stale fence, not silently resume Pause.
      const queueUrl = `${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions/${manager.id}/queue`;
      const staleQueue = await (await desktopPage.request.get(queueUrl)).json();
      expect(staleQueue.effectiveControl.state).toBe("active");
      await desktopPage.route(queueUrl, (route) => route.fulfill({ json: staleQueue }));
      await pauseWorkstream(apiBaseUrl, workspaceId, manager.id);
      const staleSteerResponsePromise = desktopPage.waitForResponse(
        (response) => response.request().method() === "POST" && response.url().endsWith("/steer"),
      );
      await chrome.getByRole("button", { name: "Steer queued prompt 2" }).click();
      const staleSteerResponse = await staleSteerResponsePromise;
      expect(staleSteerResponse.request().postDataJSON().controlEtag).toBe(
        staleQueue.effectiveControl.controlEtag,
      );
      expect(staleSteerResponse.status()).toBe(409);
      expect(await staleSteerResponse.json()).toMatchObject({ code: "CONTROL_CHANGED" });
      await chrome
        .getByText("Not confirmed. Check the queue before retrying.", { exact: true })
        .waitFor();
      const pausedQueue = await (await desktopPage.request.get(queueUrl)).json();
      expect(pausedQueue.effectiveControl.state).toBe("paused");
      expect(pausedQueue.effectiveControl.controlEtag).not.toBe(
        staleQueue.effectiveControl.controlEtag,
      );
      expect(pausedQueue.version).toBe(staleQueue.version);
      expect(pausedQueue.items).toEqual(staleQueue.items);

      // Explicitly refresh after the refusal. This also proves Pause and the
      // exact queue survive a reload; no mutation is automatically retried.
      // The fresh row Steer still atomically resumes and advances that same
      // prompt into chat, rather than leaving it in the waiting queue.
      await desktopPage.unroute(queueUrl);
      await desktopPage.reload();
      await desktopPage.getByRole("button", { name: "Resume this workstream" }).waitFor();
      await queueChip.getByText("2 queued", { exact: true }).waitFor();
      if ((await queueChip.getAttribute("aria-expanded")) !== "true") await queueChip.click();
      await expectRowPrompt(queuedRows, 1, "A second prompt queued from the composer (edited)");
      const steerResponsePromise = desktopPage.waitForResponse(
        (response) => response.request().method() === "POST" && response.url().endsWith("/steer"),
      );
      await chrome.getByRole("button", { name: "Steer queued prompt 2" }).click();
      const steerResponse = await steerResponsePromise;
      const steerReceipt = await steerResponse.json();
      expect(steerResponse.url()).toBe(staleSteerResponse.url());
      expect(steerResponse.request().postDataJSON().clientEventId).not.toBe(
        staleSteerResponse.request().postDataJSON().clientEventId,
      );
      expect(steerResponse.request().postDataJSON()).toMatchObject({
        controlEtag: pausedQueue.effectiveControl.controlEtag,
        expectedTurnVersion: pausedQueue.items[1].version,
      });
      expect(steerResponse.request().postDataJSON()).not.toHaveProperty("interrupt");
      expect({ status: steerResponse.status(), receipt: steerReceipt }).toMatchObject({
        status: 200,
        receipt: { snapshot: { effectiveControl: { state: "active" } } },
      });
      await desktopPage.getByRole("button", { name: "Resume this workstream" }).waitFor({
        state: "detached",
      });
      try {
        await timeline
          .getByText("A second prompt queued from the composer (edited)", { exact: true })
          .waitFor({ timeout: 10_000 });
      } catch (cause) {
        const eventResponse = await fetch(
          `${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions/${manager.id}/events?limit=100&payloadMode=full`,
          { headers: ownerHeaders },
        );
        const eventDiagnostics = (await eventResponse.json()) as SessionEvent[];
        throw new Error(
          `Steered queue prompt did not enter chat. Timeline=${JSON.stringify(await timeline.innerText())}; relevantEvents=${JSON.stringify(eventDiagnostics.filter((event) => event.type === "user.message" || event.type === "turn.queued" || event.type === "session.control.steer_requested"))}`,
          { cause },
        );
      }
      expect(await chrome.getByText("Changing direction…", { exact: true }).count()).toBe(0);
      await queueChip.getByText("1 queued", { exact: true }).waitFor();
      await expectRowPrompt(queuedRows, 0, "A first prompt queued from the composer");

      // Remove deletes only the selected waiting prompt. Add one final prompt so
      // the queue surface can still be exercised in the mobile pass.
      await chrome.getByRole("button", { name: "Remove queued prompt 1" }).click();
      await queueChip.waitFor({ state: "detached" });
      await composer.fill("A replacement prompt after delete");
      await submitQueuedComposerPrompt(
        desktopPage,
        apiBaseUrl,
        workspaceId,
        manager.id,
        "A replacement prompt after delete",
      );
      await queueChip.getByText("1 queued", { exact: true }).waitFor();
      expect(
        await timeline
          .getByText("Inspect the full session-control surface", { exact: true })
          .count(),
      ).toBe(1);
      const withdrawnPromptCount = await timeline
        .getByText("A second prompt queued from the composer", { exact: true })
        .count();
      if (withdrawnPromptCount !== 0) {
        const eventResponse = await fetch(
          `${apiBaseUrl}/v1/workspaces/${workspaceId}/sessions/${manager.id}/events?limit=100&payloadMode=full`,
          { headers: ownerHeaders },
        );
        const eventDiagnostics = (await eventResponse.json()) as SessionEvent[];
        throw new Error(
          `Withdrawn queue prompt remained in chat. Timeline=${JSON.stringify(await timeline.innerText())}; relevantEvents=${JSON.stringify(eventDiagnostics.filter((event) => event.type === "user.message" || event.type === "turn.queued" || event.type === "session.queue.changed" || event.type === "session.control.steer_requested"))}`,
        );
      }

      // A recursive Pause is visible and actionable from a deeply nested
      // session. Sending there remains inert in that selected branch's queue;
      // it does not silently resume the child, manager, or workspace. The
      // header breadcrumb remains bounded and exposes every ancestor: the
      // earlier ones share one explicit menu, and the parent stays a visible
      // link even with the paused control and a long title on the same row.
      await pauseWorkstream(apiBaseUrl, workspaceId, manager.id);
      const deepChildUrl = `${webBaseUrl}/workspaces/${workspaceId}/sessions/${deepChild.id}`;
      await desktopPage.goto(deepChildUrl);
      const ancestry = desktopPage.getByRole("navigation", {
        name: "Session ancestry",
      });
      await ancestry.waitFor();
      await ancestry.getByRole("button", { name: "2 earlier sessions" }).waitFor();
      const parentLink = ancestry.getByRole("link");
      expect(await parentLink.count()).toBe(1);
      const parentBox = await parentLink.boundingBox();
      expect(parentBox?.width ?? 0).toBeGreaterThanOrEqual(40);
      // The calm header shows no state: the composer says who paused it.
      await desktopPage
        .getByRole("button", { name: /^Paused by \S/ })
        .first()
        .waitFor();
      await desktopPage.getByRole("button", { name: "Resume this workstream" }).waitFor();
      await expectContainedInViewport(ancestry, 1280);
      const deepComposer = desktopPage.getByLabel("Message the agent");
      await deepComposer.fill("Run this selected nested session through the parent Pause");
      await submitQueuedComposerPrompt(
        desktopPage,
        apiBaseUrl,
        workspaceId,
        deepChild.id,
        "Run this selected nested session through the parent Pause",
      );
      await desktopPage.getByRole("button", { name: "Resume this workstream" }).waitFor();
      await desktopPage
        .getByTestId("session-chrome-queue")
        .getByText("1 queued", { exact: true })
        .waitFor();

      // The manager remains paused: queueing in a descendant is never a hidden
      // workspace/ancestor Resume.
      await desktopPage.goto(managerUrl);
      await desktopPage.getByRole("button", { name: "Resume this workstream" }).waitFor();
      await desktopPage.getByRole("button", { name: "Resume this workstream" }).click();
      await desktopPage.getByRole("button", { name: "Resume this workstream" }).waitFor({
        state: "detached",
      });
      // The session record and lineage tree are independent reads. Navigation
      // must not require one to block the other, so await both independently
      // owned chips before asserting the settled control stack.
      await goalChip.waitFor();
      await activityButton.waitFor();

      const boxes = await Promise.all([chrome.boundingBox(), composer.boundingBox()]);
      for (const box of boxes) expect(box).not.toBeNull();
      expect(boxes[0]!.y).toBeLessThan(boxes[1]!.y);
      expect(await goalChip.count()).toBe(1);
      expect(await activityButton.count()).toBe(1);

      for (const theme of ["light", "dark"] as const) {
        await setTheme(desktopPage, theme);
        await expectNoPageOverflow(desktopPage);
        await expectNoAxeViolations(desktopPage, [
          "[data-testid=session-chrome]",
          "textarea[aria-label='Message the agent']",
        ]);
        await desktopPage.screenshot({
          path: `/tmp/opengeni-session-control-stack-desktop-${theme}.png`,
          fullPage: true,
        });
      }

      mobile = await configuredContext(browser, {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        extraHTTPHeaders: ownerHeaders,
      });
      const mobilePage = await mobile.newPage();
      await mobilePage.goto(deepChildUrl);
      // A phone's way back is one 44px back icon in the title row.
      const mobileBack = mobilePage.locator("header [data-session-back]");
      await mobileBack.waitFor();
      expect(await mobileBack.getAttribute("aria-label")).toMatch(/^Back to /);
      expect(
        await mobilePage.getByRole("navigation", { name: "Session ancestry" }).isVisible(),
      ).toBe(false);
      await expectContainedInViewport(mobileBack, 390);
      await expectNoPageOverflow(mobilePage);
      await mobilePage.goto(managerUrl);
      await mobilePage.getByTestId("session-chrome").waitFor();
      await mobilePage.getByTestId("session-chrome-goal").waitFor();
      await mobilePage.getByRole("button", { name: "Session activity", exact: true }).waitFor();
      await expectNoPageOverflow(mobilePage);
      await expectTouchTarget(mobilePage.getByTestId("session-chrome-queue"));
      await expectTouchTarget(
        mobilePage.getByRole("button", { name: "Session activity", exact: true }),
      );
      await mobilePage.screenshot({
        path: "/tmp/opengeni-session-control-stack-mobile.png",
        fullPage: true,
      });
    } finally {
      if (queueWorkspaceId) {
        await setWorkspaceBusySend(apiBaseUrl, queueWorkspaceId, "steer").catch(() => undefined);
      }
      await mobile?.close().catch(() => undefined);
      await desktop.close().catch(() => undefined);
    }
  }, 150_000);

  test("keeps the pin/header/rail usable at 320px and 375px in light and dark themes", async () => {
    const mobileViewports = [
      { width: 320, height: 740, artifactSuffix: "" },
      { width: 375, height: 812, artifactSuffix: "-375" },
    ] as const;
    const context = await configuredContext(browser, {
      viewport: mobileViewports[0],
      hasTouch: true,
      isMobile: true,
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    await page.goto(webBaseUrl);
    // This pin/header scenario starts with the mobile navigation drawer closed
    // and does not require project grouping.
    const workspaceId = await workspaceFromPage(page, null);
    const target = await createSessionThroughApi(
      page,
      apiBaseUrl,
      workspaceId,
      `Mobile pin ${"long title ".repeat(20)}`.slice(0, 200),
    );
    await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${target.id}`);
    // Wait for the session shell before sampling React commits — a cold goto can
    // read the probe at 0 before the first paint registers.
    // Phones pin from the header's "…" menu.
    const more = page.locator("header").getByRole("button", { name: "More session actions" });
    await more.waitFor();
    const initialCommits = await reactCommitCount(page);
    expect(initialCommits).toBeGreaterThan(0);
    await more.click();
    await page.getByRole("menuitem", { name: "Pin", exact: true }).click();
    await page.getByText("Session pinned.").waitFor({ state: "attached" });
    expect((await reactCommitCount(page)) - initialCommits).toBeLessThanOrEqual(64);

    // Stress the compact pinned section with many long rows through the normal
    // browser-authenticated API. No direct DB mutation is used.
    for (let index = 0; index < 7; index += 1) {
      const extra = await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        `Pinned mobile stress ${index + 1} ${"long title ".repeat(14)}`.slice(0, 200),
      );
      await setSessionPinThroughApi(page, apiBaseUrl, workspaceId, extra, true);
    }
    // The stress rows above are test fixtures inserted through raw fetches,
    // intentionally bypassing the application's mutation invalidation. Start
    // the responsive assertion from a fresh server projection instead of
    // racing the rail's 15-second background reconciliation interval.
    await page.reload();
    await more.click();
    await page.getByRole("menuitem", { name: "Unpin", exact: true }).waitFor();
    await page.keyboard.press("Escape");

    for (const viewport of mobileViewports) {
      await page.setViewportSize(viewport);
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme);
        await expectNoPageOverflow(page);
        const inspector = page.getByRole("button", { name: /^(Open|Hide) workspace$/ });
        const hamburger = page.getByRole("button", { name: "Open navigation" });
        for (const control of [more, inspector, hamburger]) {
          const box = await control.boundingBox();
          expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
          expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
        }

        // Capture the actual opened drawer and pinned section in each theme, not
        // merely the header behind a closed drawer.
        await page.getByRole("button", { name: "Open navigation" }).click();
        const navigation = page.getByRole("navigation", { name: "Primary" });
        expect(await navigation.count()).toBe(1);
        await navigation.waitFor();
        expect(await page.getByRole("dialog").getAttribute("aria-label")).toBe(
          "Session navigation",
        );
        const targetRow = navigation.getByRole("link", { name: /^Open Mobile pin/ });
        await targetRow.waitFor();
        // The active route row can render from its point read before the global
        // pin page arrives. Wait for a seeded shortcut so the count below
        // measures the fully loaded pinned section rather than that transient.
        await navigation.getByRole("link", { name: /^Open Pinned mobile stress 7/ }).waitFor();
        expect(await navigation.getByRole("group", { name: "Pinned" }).count()).toBe(1);
        expect(
          await navigation.getByRole("link", { name: /^Open Pinned mobile stress/ }).count(),
        ).toBe(7);
        await expectTouchTarget(targetRow);
        await expectTouchTarget(
          navigation.getByRole("button", { name: /^Actions for Mobile pin/ }),
        );
        await expectTouchTarget(
          navigation.getByRole("button", { name: "Search sessions", exact: true }),
        );
        await expectContainedInViewport(navigation, viewport.width);
        await expectNoPageOverflow(page);
        await expectNoAxeViolations(page, ["header", "[data-sessionpin-session-list]"]);
        await page.screenshot({
          path: `/tmp/sessionpin-session-pin-mobile${viewport.artifactSuffix}-${theme}.png`,
          fullPage: true,
        });

        await page.keyboard.press("Escape");
        await page.getByRole("navigation", { name: "Primary" }).waitFor({ state: "hidden" });
        // Radix restores focus after the drawer's close animation settles. Wait
        // for that observable contract rather than racing the animation frame.
        await page.waitForFunction(
          () => document.activeElement?.getAttribute("aria-label") === "Open navigation",
        );
        expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe(
          "Open navigation",
        );
      }
    }
    expect(browserPageErrors.get(context)).toEqual([]);
    await context.close();
  }, 90_000);

  test("a phone chat header passes the workbench touch-target probe with the panel open or closed", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    await page.goto(webBaseUrl);
    const workspaceId = await workspaceFromPage(page, null);
    const agent = await page.evaluate(
      async ({ apiUrl, ws }) => {
        const response = await fetch(`${apiUrl}/v1/workspaces/${ws}/agents`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "Probe agent" }),
        });
        if (!response.ok) throw new Error(`agent create failed: ${response.status}`);
        return (await response.json()) as { id?: string; agent?: { id: string } };
      },
      { apiUrl: apiBaseUrl, ws: workspaceId },
    );
    const target = await createSessionThroughApi(
      page,
      apiBaseUrl,
      workspaceId,
      "Phone header probe",
      { agentId: agent.id ?? agent.agent!.id },
    );
    // An automation posting into the chat puts its chip beside the title too.
    await page.evaluate(
      async ({ apiUrl, ws, sessionId }) => {
        const response = await fetch(`${apiUrl}/v1/workspaces/${ws}/scheduled-tasks`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "Probe automation",
            schedule: { type: "interval", everySeconds: 3600 },
            runMode: "existing_session",
            targetSessionId: sessionId,
            agentConfig: { prompt: "Check in" },
          }),
        });
        if (!response.ok) {
          throw new Error(`schedule create failed: ${response.status} ${await response.text()}`);
        }
      },
      { apiUrl: apiBaseUrl, ws: workspaceId, sessionId: target.id },
    );
    await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${target.id}`);
    // Found by its structure: covered, its controls leave the accessibility tree.
    const header = page.locator("header[data-titlebar]:has([data-session-title-row])");
    const covered = () => header.evaluate((element) => element.closest("[inert]") !== null);
    // The production workbench acceptance's own probe (its phone is 390 wide).
    const expectWholeTouchTargets = async () =>
      await waitFor(
        async () => {
          const undersized = await page.evaluate(findUndersizedTouchTargets);
          if (undersized.length > 0) {
            throw new Error(`undersized touch targets: ${JSON.stringify(undersized)}`);
          }
          return true;
        },
        { timeoutMs: 5_000 },
      );
    // A phone keeps who can see it and the agent beside the title; a touch
    // tablet has room for the automation too. Both get the panel as an
    // overlay over the whole chat.
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 768, height: 1024 },
    ]) {
      await page.setViewportSize(viewport);
      await header.locator("[data-session-visibility]").waitFor();
      await header.getByRole("link", { name: "Open Probe agent" }).waitFor();
      if (viewport.width >= 768) await header.locator("[data-automation-wait]").waitFor();
      await expectWholeTouchTargets();
      expect(await covered()).toBe(false);

      // Nothing under the open panel takes a tap or focus, header included.
      await header.getByRole("button", { name: "Open workspace" }).click();
      const surface = page.locator("[data-workspace-surface]");
      await surface.waitFor();
      await expectWholeTouchTargets();
      expect(await covered()).toBe(true);

      // Closing it gives the header back, focus on the button that opened it.
      await surface.locator("[data-dock-close]").click();
      await surface.waitFor({ state: "hidden" });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("aria-label") === "Open workspace",
      );
      expect(await covered()).toBe(false);
      await expectWholeTouchTargets();
    }
    expect(browserPageErrors.get(context)).toEqual([]);
    await context.close();
  }, 90_000);

  test("a subscription agent chat keeps every header control tappable from 320 to 390px", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 320, height: 740 },
      hasTouch: true,
      isMobile: true,
      extraHTTPHeaders: ownerHeaders,
    });
    // An account list that can't be read still offers the account picker,
    // so the top right holds a real 44px control, as it does for a person
    // with subscription accounts.
    await context.route(/\/codex-accounts(\?.*)?$/, (route) =>
      route.fulfill({ status: 503, json: { message: "unavailable" } }),
    );
    const page = await context.newPage();
    await page.goto(webBaseUrl);
    const workspaceId = await workspaceFromPage(page, null);
    const agent = await page.evaluate(
      async ({ apiUrl, ws }) => {
        const response = await fetch(`${apiUrl}/v1/workspaces/${ws}/agents`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "Release manager" }),
        });
        if (!response.ok) throw new Error(`agent create failed: ${response.status}`);
        return (await response.json()) as { id?: string; agent?: { id: string } };
      },
      { apiUrl: apiBaseUrl, ws: workspaceId },
    );
    const agentId = agent.id ?? agent.agent!.id;
    const target = await createSessionThroughApi(
      page,
      apiBaseUrl,
      workspaceId,
      `Subscription agent chat ${"long title ".repeat(8)}`.slice(0, 120),
      { agentId },
    );
    // The harness catalog lists no subscription models: move the chat to a
    // ChatGPT subscription model in place.
    await shared.admin`update sessions set model = 'codex/gpt-5.6-sol' where id = ${target.id}`;
    await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${target.id}`);
    const header = page.locator("header", {
      has: page.getByRole("button", { name: "More session actions" }),
    });
    const account = header.locator("[data-session-header-account] button");
    await account.waitFor();
    const expectWholeTargets = async (agentControl: ReturnType<Page["getByRole"]>) => {
      // 390 is the production workbench acceptance's phone.
      for (const width of [320, 375, 390]) {
        await page.setViewportSize({ width, height: 740 });
        await expectNoPageOverflow(page);
        for (const control of [
          header.locator("[data-session-visibility]"),
          agentControl,
          account,
          header.getByRole("button", { name: /^(Open|Hide) workspace$/ }),
          header.getByRole("button", { name: "More session actions" }),
        ]) {
          await expectWholeTapBox(control);
        }
        // The production workbench acceptance's own probe finds nothing small.
        // At 320 the title gives way first and is the one thing narrower
        // than 44px (every control beside it is checked above); nothing else
        // on the page may be.
        const undersized = await page.evaluate(findUndersizedTouchTargets);
        expect(
          width >= 375
            ? undersized
            : undersized.filter((entry) => !entry.label?.startsWith("Subscription agent chat")),
        ).toEqual([]);
      }
    };
    await expectWholeTargets(header.getByRole("link", { name: "Open Release manager" }));
    // An agent that can't be read keeps its place, and its target, too.
    await context.route(new RegExp(`/agents/${agentId}(\\?.*)?$`), (route) =>
      route.fulfill({ status: 404, json: { message: "not found" } }),
    );
    await page.setViewportSize({ width: 320, height: 740 });
    await page.reload();
    await account.waitFor();
    const unavailable = header.locator("[data-session-agent-unavailable]");
    await unavailable.waitFor();
    await expectWholeTargets(unavailable as unknown as ReturnType<Page["getByRole"]>);
    expect(browserPageErrors.get(context)).toEqual([]);
    await context.close();
  }, 90_000);

  test("on a touch tablet a child chat from a Site keeps its header controls tappable under the breadcrumb", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 768, height: 1024 },
      hasTouch: true,
      isMobile: true,
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    await page.goto(webBaseUrl);
    const workspaceId = await workspaceFromPage(page, null);
    const header = page.locator("header", {
      has: page.getByRole("button", { name: "More session actions" }),
    });
    const crumb = header.getByRole("navigation", { name: "Session ancestry" });
    // Above phone width the breadcrumb line sits above the title row, and on
    // touch the row's 44px controls reach up into it. A tap on the
    // breadcrumb's words (its links and its menu button) is theirs;
    // everything else in a control's box is the control's: under the line's
    // empty space (a short parent name) and beside its words (a long parent
    // name that runs over the controls). The breadcrumb keeps its length.
    // The boxes also end 2.5px below the header (it keeps the height of a
    // chat without a breadcrumb), and the conversation takes those 2.5px.
    for (const shape of [
      { parent: "Site parent", title: "Site child" },
      { parent: `Site parent ${"with a long name ".repeat(4)}`.trim(), title: "Site child" },
    ]) {
      const parent = await createSessionThroughApi(page, apiBaseUrl, workspaceId, shape.parent);
      const child = await createTitledSession(dbClient.db, {
        accountId: parent.accountId,
        workspaceId,
        parentSessionId: parent.id,
        initialMessage: shape.title,
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        createdBy: { kind: "subject", subjectId: "sessionpin-owner" },
      });
      // Only the header's Site link matters here, not a real Site's runtime.
      const origin = {
        _opengeniSiteOrigin: { siteId: crypto.randomUUID(), title: "Launch tracker" },
      };
      await shared.admin`
        update sessions set metadata = metadata || ${shared.admin.json(origin)} where id = ${child.id}`;
      await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${child.id}`);
      // The resolved parent link, not the placeholder shown while ancestry
      // loads: "‹ Parent" in a narrow header, the parent's name in a wide one.
      const back = crumb
        .getByRole("link", { name: `Back to ${shape.parent}`, exact: true })
        .or(crumb.getByRole("link", { name: shape.parent, exact: true }));
      await back.waitFor();
      const site = header.getByRole("link", { name: /^Created through Launch tracker/ });
      await site.waitFor();
      const visibility = header.locator("[data-session-visibility]");
      // A control the header replaces between the lookup and the measurement
      // is detached and measures 0, so measure again until both are on screen.
      const measureReach = async () =>
        page.evaluate(
          ([backLink, first]) =>
            backLink!.isConnected && first!.isConnected
              ? {
                  back: backLink!.getBoundingClientRect().right,
                  controlsLeft: first!.getBoundingClientRect().left,
                }
              : null,
          [await back.elementHandle(), await visibility.elementHandle()],
        );
      let measured = await measureReach();
      await waitFor(async () => (measured ??= await measureReach()) !== null, {
        timeoutMs: 5_000,
      });
      const reach = measured!;
      // Each shape puts the breadcrumb where it says.
      if (shape.parent === "Site parent") {
        expect(reach.back).toBeLessThan(reach.controlsLeft);
      } else {
        expect(reach.back).toBeGreaterThan(reach.controlsLeft);
      }
      const crumbLine = await crumb.elementHandle();
      for (const control of [site, visibility]) {
        await expectWholeTapBox(control, { below: 18, crumb: crumbLine });
      }
      const backMisses = await back.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return [0.1, 0.5, 0.9].flatMap((across) =>
          [-3, 0, 3].flatMap((down) => {
            const x = box.left + box.width * across;
            const y = box.top + box.height / 2 + down;
            const hit = document.elementFromPoint(x, y);
            return hit !== null && element.contains(hit) ? [] : [[across, down]];
          }),
        );
      });
      expect(backMisses).toEqual([]);
      // Nothing else on the page is small: on a tablet the breadcrumb's own
      // link is the one small item.
      await waitFor(
        async () => {
          const undersized = await page.evaluate(findUndersizedTouchTargets);
          // The probe cuts labels to 60 characters.
          const crumbLink = (entry: (typeof undersized)[number]) =>
            Boolean(entry.label) &&
            (`Back to ${shape.parent}`.startsWith(entry.label!) ||
              shape.parent.startsWith(entry.label!));
          expect(undersized.filter((entry) => !crumbLink(entry))).toEqual([]);
          expect(undersized.filter(crumbLink)).toHaveLength(1);
          return true;
        },
        { timeoutMs: 5_000 },
      );
    }
    expect(browserPageErrors.get(context)).toEqual([]);
    await context.close();
  }, 90_000);

  test("on phones a child chat's way back is a 44px back icon and the workbench probe passes", async () => {
    // The breadcrumb's 16px line can't hold a 44px touch target without
    // covering the title row, so phones show a back icon at the row's start
    // instead. Every other part that may leave the row goes to "…" first;
    // when pinned controls (an agent, a subscription's account) leave the
    // title too little room, "Back to <parent>" is the first item in "…".
    // Either way the line stays hidden and the production workbench probe
    // finds nothing small, with no exemption.
    const context = await configuredContext(browser, {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      extraHTTPHeaders: ownerHeaders,
    });
    // An account list that can't be read still offers the account picker,
    // so a subscription chat's top right holds a real 44px control.
    await context.route(/\/codex-accounts(\?.*)?$/, (route) =>
      route.fulfill({ status: 503, json: { message: "unavailable" } }),
    );
    const page = await context.newPage();
    await page.goto(webBaseUrl);
    const workspaceId = await workspaceFromPage(page, null);
    const agent = await page.evaluate(
      async ({ apiUrl, ws }) => {
        const response = await fetch(`${apiUrl}/v1/workspaces/${ws}/agents`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "Release manager" }),
        });
        if (!response.ok) throw new Error(`agent create failed: ${response.status}`);
        return (await response.json()) as { id?: string; agent?: { id: string } };
      },
      { apiUrl: apiBaseUrl, ws: workspaceId },
    );
    const agentId = agent.id ?? agent.agent!.id;
    const header = page.locator("header", {
      has: page.getByRole("button", { name: "More session actions" }),
    });
    const longParent = `Site parent ${"with a long name ".repeat(4)}`.trim();
    type Shape = {
      width: number;
      parent: string;
      title: string;
      site?: boolean;
      agent?: "plain" | "subscription";
      /** Where the way back is: the row's icon, or the first item in "…". */
      back: "icon" | "menu";
    };
    const shapes: Shape[] = [
      ...[320, 375, 390].flatMap((width) =>
        ["Site parent", longParent].map((parent): Shape => ({
          width,
          parent,
          title: "Site child",
          site: true,
          back: "icon",
        })),
      ),
      // A title shorter than the icon's floor: the Site link goes to "…".
      // (A title this short is itself a tap target narrower than 44px, in
      // any chat; the probe below allows that one item for these shapes.)
      { width: 330, parent: "Site parent", title: "Hi", site: true, back: "icon" },
      { width: 340, parent: "Site parent", title: "Fix", site: true, back: "icon" },
      // An agent chat's agent stays in the row; at 320 that leaves no room.
      { width: 320, parent: "Agent parent", title: "Agent child", agent: "plain", back: "menu" },
      { width: 375, parent: "Agent parent", title: "Agent child", agent: "plain", back: "icon" },
      // A 320px phone at 200% zoom: who can see the chat and the panel button
      // move into "…" as well, so "…" (with the way back) stays tappable.
      { width: 160, parent: "Site parent", title: "Site child", site: true, back: "menu" },
      // A subscription chat also keeps its account control there, and that and
      // "…" both fit. (Its title may shrink below 44px
      // there, as on a 320px subscription agent chat; the probe allows that.)
      {
        width: 160,
        parent: "Subscription parent",
        title: "Subscription child",
        agent: "subscription",
        back: "menu",
      },
      // A subscription agent chat also keeps its account control.
      {
        width: 375,
        parent: longParent,
        title: "Subscription child",
        agent: "subscription",
        back: "menu",
      },
    ];
    for (const shape of shapes) {
      await page.setViewportSize({ width: shape.width, height: 844 });
      const parent = await createSessionThroughApi(page, apiBaseUrl, workspaceId, shape.parent);
      const child = await createTitledSession(dbClient.db, {
        accountId: parent.accountId,
        workspaceId,
        parentSessionId: parent.id,
        initialMessage: shape.title,
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        createdBy: { kind: "subject", subjectId: "sessionpin-owner" },
        ...(shape.agent ? { agent: { id: agentId, subjectId: "sessionpin-owner" } } : {}),
      });
      if (shape.site) {
        // Only the header's Site link matters here, not a real Site's runtime.
        const origin = {
          _opengeniSiteOrigin: { siteId: crypto.randomUUID(), title: "Launch tracker" },
        };
        await shared.admin`
          update sessions set metadata = metadata || ${shared.admin.json(origin)} where id = ${child.id}`;
      }
      if (shape.agent === "subscription") {
        // The harness catalog lists no subscription models: move the chat to
        // a ChatGPT subscription model in place.
        await shared.admin`update sessions set model = 'codex/gpt-5.6-sol' where id = ${child.id}`;
      }
      await page.goto(`${webBaseUrl}/workspaces/${workspaceId}/sessions/${child.id}`);
      if (shape.agent === "subscription") {
        await header.locator("[data-session-header-account] button").waitFor();
      }
      if (shape.agent) {
        await header.getByRole("link", { name: "Open Release manager" }).waitFor();
      }
      const titleButton = header.getByRole("button", { name: new RegExp(`^${shape.title}`) });
      await titleButton.waitFor();
      const label = `Back to ${shape.parent}`;
      const icon = header.locator("[data-session-back]");
      // The resolved parent, not the placeholder shown while ancestry loads.
      // The row settles once the ancestry and every part have their size.
      await waitFor(
        async () => {
          if (shape.back === "icon") {
            expect(await icon.getAttribute("aria-label")).toBe(label);
            expect(await icon.isVisible()).toBe(true);
          } else {
            expect(await icon.count()).toBe(0);
          }
          return true;
        },
        { timeoutMs: 5_000 },
      );
      expect(
        await header.getByRole("navigation", { name: "Session ancestry" }).isVisible(),
        `${shape.width}px ${shape.title}`,
      ).toBe(false);
      // The composer's model pill grows to its 44px box for a moment after
      // it appears, so the probe retries like the other phone probes here.
      await waitFor(
        async () => {
          const undersized = (await page.evaluate(findUndersizedTouchTargets)).filter(
            (entry) =>
              !(
                entry.label === shape.title &&
                (shape.title.length < 4 || (shape.agent === "subscription" && shape.width < 320))
              ),
          );
          if (undersized.length > 0) {
            throw new Error(`undersized touch targets: ${JSON.stringify(undersized)}`);
          }
          return true;
        },
        { timeoutMs: 5_000 },
      );
      // At 160px the title row runs under the right-hand controls.
      for (const control of shape.width < 320
        ? []
        : [
            icon,
            header.locator("[data-session-visibility]"),
            header.getByRole("link", { name: /^Created through Launch tracker/ }),
            header.getByRole("link", { name: "Open Release manager" }),
          ]) {
        if (await control.isVisible()) await expectWholeTapBox(control);
      }
      if (shape.back === "icon") {
        expect(await icon.getAttribute("title")).toBe(shape.parent);
        // The icon sits before the title, on the title's own line, and the
        // title keeps a readable width.
        const [backBox, titleBox] = await Promise.all([
          icon.boundingBox(),
          titleButton.boundingBox(),
        ]);
        expect(backBox!.x + backBox!.width).toBeLessThanOrEqual(titleBox!.x);
        expect(
          Math.abs(backBox!.y + backBox!.height / 2 - (titleBox!.y + titleBox!.height / 2)),
        ).toBeLessThan(2);
        expect(titleBox!.width).toBeGreaterThanOrEqual(shape.title.length < 4 ? 10 : 36);
        if (shape.parent === "Site parent" && shape.width === 320) {
          await icon.tap();
          await page.waitForURL(`**/sessions/${parent.id}`);
        }
      } else {
        // "…" is the way back here, so all of it stays on screen.
        const more = header.getByRole("button", { name: "More session actions" });
        const moreBox = await more.boundingBox();
        expect(moreBox!.x).toBeGreaterThanOrEqual(0);
        expect(moreBox!.x + moreBox!.width, `${shape.width}px ${shape.title}`).toBeLessThanOrEqual(
          shape.width,
        );
        await more.tap();
        const item = page.getByRole("menuitem", { name: label, exact: true });
        await item.waitFor();
        // The first item in the menu.
        const first = page.getByRole("menu").getByRole("menuitem").first();
        expect(await first.getAttribute("aria-label")).toBe(label);
        // Below 13rem the panel button's item is in "…"; wider, the item
        // isn't mounted at all, so it can't catch the menu's type-ahead.
        const workspaceItem = page.getByRole("menuitem", { name: /^Open workspace/ });
        if (shape.width < 208) {
          await workspaceItem.waitFor();
        } else {
          expect(
            await page.locator('[role="menuitem"]', { hasText: "Open workspace" }).count(),
          ).toBe(0);
        }
        await item.tap();
        await page.waitForURL(`**/sessions/${parent.id}`);
      }
    }
    expect(browserPageErrors.get(context)).toEqual([]);
    await context.close();
  }, 180_000);

  test("keeps token-carried listing alive when removal wins, with personal state cleaned", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    const barrier = postgres(shared.adminUrl, { max: 1 });
    const removalClient = createDb(shared.appUrl, { max: 1 });
    const raceSecret = "sessionpin-browser-race-secret";
    const raceSubject = "configured:sessionpin-browser-race";
    const barrierClass = 81326028;
    const removalLock = 1;
    const triggerFunction = "sessionpin_browser_removal_first_barrier";
    const triggerName = "sessionpin_browser_removal_first_membership_barrier";
    let removalPromise: Promise<boolean> | null = null;
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      const [workspace] = await shared.admin<{ accountId: string }[]>`
        select account_id as "accountId" from workspaces where id = ${workspaceId}`;
      expect(workspace?.accountId).toBeTruthy();
      await grantWorkspaceAccess(dbClient.db, {
        accountId: workspace!.accountId,
        workspaceId,
        subjectId: raceSubject,
        permissions: ["sessions:read"] satisfies Permission[],
      });
      await createSessionThroughApi(page, apiBaseUrl, workspaceId, "API race first");
      await createSessionThroughApi(page, apiBaseUrl, workspaceId, "API race second");

      const raceApp = createApp({
        settings: testSettings({
          databaseUrl: shared.appUrl,
          productAccessMode: "configured",
          delegationSecret: raceSecret,
        }),
        db: dbClient.db,
        bus: new MemoryEventBus(),
        workflowClient,
      });
      const token = await signDelegatedAccessToken(raceSecret, {
        accountId: workspace!.accountId,
        workspaceId,
        subjectId: raceSubject,
        permissions: ["sessions:read"],
        principalKind: "human_session",
        exp: Math.floor(Date.now() / 1000) + 3600,
      });

      await barrier.unsafe(`
        create function ${triggerFunction}() returns trigger
        language plpgsql as $$
        begin
          perform pg_advisory_xact_lock(${barrierClass}, ${removalLock});
          return old;
        end
        $$;
        create trigger ${triggerName}
          before delete on workspace_memberships
          for each row when (
            old.workspace_id = '${workspaceId}'::uuid
            and old.subject_id = '${raceSubject}'
          ) execute function ${triggerFunction}();
      `);
      await barrier`select pg_advisory_lock(${barrierClass}, ${removalLock})`;

      removalPromise = (async () => {
        const removerSubjectId = `user:remover-${crypto.randomUUID()}`;
        await grantWorkspaceAccess(removalClient.db, {
          accountId: workspace!.accountId,
          workspaceId,
          subjectId: removerSubjectId,
          permissions: ["workspace:admin"],
        });
        return await removeWorkspaceMember(removalClient.db, {
          accountId: workspace!.accountId,
          workspaceId,
          actorSubjectId: removerSubjectId,
          targetSubjectId: raceSubject,
        });
      })();
      await waitForAdvisoryWait(barrier, barrierClass, removalLock);

      const listingPromise = raceApp.request(
        `/v1/workspaces/${workspaceId}/sessions?view=page&limit=1`,
        {
          headers: { authorization: `Bearer ${token}` },
        },
      );
      await waitForDatabaseQueryWait(barrier, "pg_advisory_xact_lock_shared");
      await barrier`select pg_advisory_unlock(${barrierClass}, ${removalLock})`;
      expect(await removalPromise).toBe(true);

      // The delegated token carries its own workspace grant — losing the
      // membership row must not revoke listing (that same over-reach 403'd
      // every workspace-scoped api_key principal in production). Membership
      // is personalization for non-user subjects, not authorization: removal
      // cleans their pins, while the post-removal keyset creates no durable
      // per-subject listing state.
      const response = await listingPromise;
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        pinned: unknown[];
        sessions: { id: string }[];
      };
      expect(body.pinned).toEqual([]);
      expect(body.sessions.length).toBe(1);

      const [counts] = await shared.admin<{ pins: number; unboundedSnapshots: number }[]>`
        select
          (select count(*)::int from session_pins
            where workspace_id = ${workspaceId} and subject_id = ${raceSubject}) as pins,
          (select count(*)::int from session_list_snapshots
            where workspace_id = ${workspaceId}
              and subject_id = ${raceSubject}
              and expires_at > now() + interval '11 minutes') as "unboundedSnapshots"`;
      expect(counts).toEqual({ pins: 0, unboundedSnapshots: 0 });
    } finally {
      await barrier`select pg_advisory_unlock_all()`.catch(() => undefined);
      await barrier
        .unsafe(`
        drop trigger if exists ${triggerName} on workspace_memberships;
        drop function if exists ${triggerFunction}();
      `)
        .catch(() => undefined);
      await barrier.end().catch(() => undefined);
      await Promise.allSettled([removalPromise].filter(Boolean));
      await removalClient.close().catch(() => undefined);
      await context.close().catch(() => undefined);
    }
  }, 60_000);

  test("returns authenticated 403 when removal wins a concurrent pin mutation", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    const barrier = postgres(shared.adminUrl, { max: 1 });
    const removalClient = createDb(shared.appUrl, { max: 1 });
    const raceSecret = "sessionpin-browser-pin-race-secret";
    const raceSubject = "configured:sessionpin-browser-pin-race";
    const barrierClass = 81326031;
    const removalLock = 1;
    const triggerFunction = "sessionpin_browser_pin_removal_first_barrier";
    const triggerName = "sessionpin_browser_pin_removal_first_membership_barrier";
    let removalPromise: Promise<boolean> | null = null;
    try {
      await page.goto(webBaseUrl);
      const workspaceId = await workspaceFromPage(page);
      const [workspace] = await shared.admin<{ accountId: string }[]>`
        select account_id as "accountId" from workspaces where id = ${workspaceId}`;
      expect(workspace?.accountId).toBeTruthy();
      await grantWorkspaceAccess(dbClient.db, {
        accountId: workspace!.accountId,
        workspaceId,
        subjectId: raceSubject,
        permissions: ["sessions:read"] satisfies Permission[],
      });
      const target = await createSessionThroughApi(page, apiBaseUrl, workspaceId, "API pin race");

      const raceApp = createApp({
        settings: testSettings({
          databaseUrl: shared.appUrl,
          productAccessMode: "configured",
          delegationSecret: raceSecret,
        }),
        db: dbClient.db,
        bus: new MemoryEventBus(),
        workflowClient,
      });
      const token = await signDelegatedAccessToken(raceSecret, {
        accountId: workspace!.accountId,
        workspaceId,
        subjectId: raceSubject,
        permissions: ["sessions:read"],
        principalKind: "human_session",
        exp: Math.floor(Date.now() / 1000) + 3600,
      });

      await barrier.unsafe(`
        create function ${triggerFunction}() returns trigger
        language plpgsql as $$
        begin
          perform pg_advisory_xact_lock(${barrierClass}, ${removalLock});
          return old;
        end
        $$;
        create trigger ${triggerName}
          before delete on workspace_memberships
          for each row when (
            old.workspace_id = '${workspaceId}'::uuid
            and old.subject_id = '${raceSubject}'
          ) execute function ${triggerFunction}();
      `);
      await barrier`select pg_advisory_lock(${barrierClass}, ${removalLock})`;

      removalPromise = (async () => {
        const removerSubjectId = `user:remover-${crypto.randomUUID()}`;
        await grantWorkspaceAccess(removalClient.db, {
          accountId: workspace!.accountId,
          workspaceId,
          subjectId: removerSubjectId,
          permissions: ["workspace:admin"],
        });
        return await removeWorkspaceMember(removalClient.db, {
          accountId: workspace!.accountId,
          workspaceId,
          actorSubjectId: removerSubjectId,
          targetSubjectId: raceSubject,
        });
      })();
      await waitForAdvisoryWait(barrier, barrierClass, removalLock);

      const pinPromise = raceApp.request(
        `/v1/workspaces/${workspaceId}/sessions/${target.id}/pin`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ pinned: true, expectedVersion: 0 }),
        },
      );
      await waitForDatabaseQueryWait(barrier, "pg_advisory_xact_lock");
      await barrier`select pg_advisory_unlock(${barrierClass}, ${removalLock})`;
      expect(await removalPromise).toBe(true);

      const response = await pinPromise;
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("workspace access denied");

      const [counts] = await shared.admin<{ memberships: number; pins: number; orphans: number }[]>`
        select
          (select count(*)::int from workspace_memberships
            where workspace_id = ${workspaceId} and subject_id = ${raceSubject}) as memberships,
          (select count(*)::int from session_pins
            where workspace_id = ${workspaceId} and subject_id = ${raceSubject}) as pins,
          (select count(*)::int
            from session_pins pin
            left join workspace_memberships membership
              on membership.workspace_id = pin.workspace_id
             and membership.subject_id = pin.subject_id
            where pin.workspace_id = ${workspaceId}
              and membership.id is null) as orphans`;
      expect(counts).toEqual({ memberships: 0, pins: 0, orphans: 0 });
    } finally {
      await barrier`select pg_advisory_unlock_all()`.catch(() => undefined);
      await barrier
        .unsafe(`
        drop trigger if exists ${triggerName} on workspace_memberships;
        drop function if exists ${triggerFunction}();
      `)
        .catch(() => undefined);
      await barrier.end().catch(() => undefined);
      await Promise.allSettled([removalPromise].filter(Boolean));
      await removalClient.close().catch(() => undefined);
      await context.close().catch(() => undefined);
    }
  }, 60_000);
  test("discovers older active roots and active descendants through explicit Active pagination", async () => {
    const context = await configuredContext(browser, {
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: ownerHeaders,
    });
    const page = await context.newPage();
    let workspaceId = "";
    const activatedIds: string[] = [];
    try {
      await page.goto(webBaseUrl);
      workspaceId = await workspaceFromPage(page);
      const bootstrap = await createSessionThroughApi(
        page,
        apiBaseUrl,
        workspaceId,
        "Active discovery bootstrap",
      );
      await appendSessionEventsAndUpdateSession(
        dbClient.db,
        workspaceId,
        bootstrap.id,
        [{ type: "agent.updated", payload: { source: "active pagination fixture settled" } }],
        { status: "idle" },
      );
      const seed = async (title: string, parentSessionId?: string) => {
        const seeded = await createTitledSession(dbClient.db, {
          accountId: bootstrap.accountId,
          workspaceId,
          initialMessage: title,
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
          ...(parentSessionId ? { parentSessionId } : {}),
          createdBy: { kind: "subject", subjectId: "sessionpin-owner" },
        });
        await appendSessionEventsAndUpdateSession(
          dbClient.db,
          workspaceId,
          seeded.id,
          [{ type: "agent.updated", payload: { source: "active pagination fixture settled" } }],
          { status: "idle" },
        );
        return seeded;
      };
      const activeRoot = await seed("Older active root");
      const ancestor = await seed("Older root with active child");
      const activeChild = await seed("Older active child", ancestor.id);
      for (const session of [activeRoot, activeChild]) {
        await appendSessionEventsAndUpdateSession(
          dbClient.db,
          workspaceId,
          session.id,
          [{ type: "agent.updated", payload: { source: "active pagination fixture" } }],
          { status: "running" },
        );
        activatedIds.push(session.id);
      }
      for (let index = 0; index < 60; index += 1) await seed(`Newer idle root ${index}`);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.getByRole("button", { name: /^Session view/ }).click();
      await page.getByRole("menuitem", { name: /^Group by/ }).hover();
      const discoveryPage = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          successfulSessionPageResponse(response, workspaceId, { cursor: null }) &&
          url.searchParams.get("limit") === "50" &&
          url.searchParams.get("parentSessionId") === "null" &&
          url.searchParams.get("projection") === "summary" &&
          url.searchParams.get("sortBy") === "updatedAt" &&
          url.searchParams.get("archiveStatus") === "active" &&
          !url.searchParams.has("createdBySubjectId") &&
          !url.searchParams.has("channelId")
        );
      });
      await page.getByRole("menuitemradio", { name: "Creator", exact: true }).click();
      const discovery = (await (await discoveryPage).json()) as BrowserSessionPage;
      expect(
        discovery.sessions.some((row) => row.id === activeRoot.id || row.id === ancestor.id),
      ).toBe(false);
      expect(discovery.nextCursor).toBeTruthy();
      await page.locator(`a[data-session-row="${discovery.sessions[0]!.id}"]`).waitFor();
      const activeGroup = page.getByRole("group", { name: "Active", exact: true });
      const discoverOlder = activeGroup.getByRole("button", {
        name: "Show 4 more sessions in Active",
        exact: true,
      });
      await discoverOlder.waitFor();
      expect(await activeGroup.locator("a[data-session-row]").count()).toBe(0);
      const continuation = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          successfulSessionPageResponse(response, workspaceId, { cursor: discovery.nextCursor }) &&
          url.searchParams.get("parentSessionId") === "null" &&
          url.searchParams.get("projection") === "summary" &&
          !url.searchParams.has("channelId") &&
          !url.searchParams.has("createdBySubjectId")
        );
      });
      await discoverOlder.click();
      const continued = (await (await continuation).json()) as BrowserSessionPage;
      expect(continued.sessions.some((row) => row.id === activeRoot.id)).toBe(true);
      expect(continued.sessions.some((row) => row.id === ancestor.id)).toBe(true);
      await activeGroup.locator(`a[data-session-row="${activeRoot.id}"]`).waitFor();
      await activeGroup.locator(`a[data-session-row="${ancestor.id}"]`).waitFor();
      // Other scenarios in this shared workspace can also leave active roots.
      expect(await activeGroup.locator("a[data-session-row]").count()).toBeGreaterThanOrEqual(2);
      expect(await activeGroup.locator("a[data-session-row]").count()).toBeLessThanOrEqual(4);
    } finally {
      for (const sessionId of activatedIds) {
        await appendSessionEventsAndUpdateSession(
          dbClient.db,
          workspaceId,
          sessionId,
          [{ type: "agent.updated", payload: { source: "active pagination fixture cleanup" } }],
          { status: "idle" },
        );
      }
      await context.close();
    }
  }, 90_000);
});

async function navigateWithProjectPages(
  page: Page,
  workspaceId: string,
  navigate: () => Promise<unknown>,
) {
  // Workspace rows can paint before independent folder reads finish. Wait for
  // every first page and its loading state before dragging or snapshotting rows.
  const firstPages = new Map<string, Promise<unknown>>();
  const newDocumentRequests = new Set<PlaywrightRequest>();
  let navigationCommitted = false;
  const observeNavigation = (frame: PlaywrightFrame) => {
    if (frame === page.mainFrame()) navigationCommitted = true;
  };
  const observeRequest = (request: PlaywrightRequest) => {
    if (navigationCommitted) newDocumentRequests.add(request);
  };
  const observePage = (response: PlaywrightResponse) => {
    if (!newDocumentRequests.has(response.request())) return;
    if (!successfulSessionPageResponse(response, workspaceId, { cursor: null })) return;
    const channelId = new URL(response.url()).searchParams.get("channelId");
    if (channelId !== null) firstPages.set(channelId, response.json());
  };
  // Ignore refreshes from the document being replaced by this navigation.
  page.on("framenavigated", observeNavigation);
  page.on("request", observeRequest);
  page.on("response", observePage);
  try {
    const [channels] = await Promise.all([
      page
        .waitForResponse(
          (response) =>
            newDocumentRequests.has(response.request()) &&
            response.ok() &&
            response.request().method() === "GET" &&
            new URL(response.url()).pathname === `/v1/workspaces/${workspaceId}/channels`,
        )
        .then((response) => response.json() as Promise<BrowserChannel[]>),
      navigate(),
    ]);
    const channelIds = ["null", ...channels.map((channel) => channel.id)];
    await waitFor(() => channelIds.every((channelId) => firstPages.has(channelId)), {
      timeoutMs: 30_000,
    });
    await Promise.all(channelIds.map((channelId) => firstPages.get(channelId)!));
    await waitFor(
      async () =>
        (await page.getByRole("button", { name: /^Loading(?: older)? sessions in / }).count()) ===
        0,
      { timeoutMs: 30_000 },
    );
  } finally {
    page.off("framenavigated", observeNavigation);
    page.off("request", observeRequest);
    page.off("response", observePage);
  }
}

async function openWorkspaceSearch(page: Page, query: string) {
  await page.getByRole("button", { name: "Search sessions", exact: true }).first().click();
  await page
    .getByRole("dialog", { name: "Command menu", exact: true })
    .getByRole("option", { name: "Search messages", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Search sessions", exact: true });
  await dialog
    .getByRole("searchbox", { name: "Search session titles and messages", exact: true })
    .fill(query);
  return dialog;
}

type BrowserSession = {
  id: string;
  accountId: string;
  pinned: boolean;
  pinVersion: number;
};
type BrowserChannel = {
  id: string;
  accountId: string;
  name: string;
};
type BrowserSessionPage = {
  pinned: BrowserSession[];
  sessions: BrowserSession[];
  nextCursor: string | null;
  totals?: { needsYouCount: number };
};

function sessionPageResponse(
  response: PlaywrightResponse,
  workspaceId: string,
  filters: { search?: string; cursor?: string | null } = {},
): boolean {
  const url = new URL(response.url());
  if (
    response.request().method() !== "GET" ||
    url.pathname !== `/v1/workspaces/${workspaceId}/sessions` ||
    url.searchParams.get("view") !== "page"
  ) {
    return false;
  }
  if (filters.search !== undefined && url.searchParams.get("search") !== filters.search) {
    return false;
  }
  if (
    filters.cursor !== undefined &&
    (filters.cursor === null
      ? url.searchParams.has("cursor")
      : url.searchParams.get("cursor") !== filters.cursor)
  ) {
    return false;
  }
  return true;
}

function successfulSessionPageResponse(
  response: PlaywrightResponse,
  workspaceId: string,
  filters: { search?: string; cursor?: string | null } = {},
): boolean {
  return response.ok() && sessionPageResponse(response, workspaceId, filters);
}

const browserDiagnostics = new WeakMap<BrowserContext, string[]>();
const browserPageErrors = new WeakMap<BrowserContext, string[]>();

async function configuredContext(
  browser: Browser,
  options: BrowserContextOptions,
): Promise<BrowserContext> {
  const context = await browser.newContext({
    ...options,
  });
  const diagnostics: string[] = [];
  const pageErrors: string[] = [];
  browserDiagnostics.set(context, diagnostics);
  browserPageErrors.set(context, pageErrors);
  context.on("requestfailed", (request) => {
    diagnostics.push(
      `request failed: ${request.method()} ${request.url()} (${request.failure()?.errorText ?? "unknown"})`,
    );
  });
  context.on("response", (response) => {
    if (response.status() >= 400) {
      diagnostics.push(
        `response ${response.status()}: ${response.request().method()} ${response.url()}`,
      );
    }
  });
  context.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") {
      diagnostics.push(`console ${message.type()}: ${message.text()}`);
    }
  });
  context.on("page", (page) => {
    page.on("pageerror", (error) => pageErrors.push(String(error)));
  });
  // These cases don't cover idle page warming (session-lazy-panels does in a
  // production build). Left on, every new browser here fetches and compiles
  // about ten pages' code once idle, which slows each case on a shared runner.
  // A browser asking to save data skips warming.
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "connection", {
      configurable: true,
      get: () => ({ saveData: true }),
    });
  });
  await context.addInitScript(() => {
    const windowWithReactProbe = window as Window & {
      __opengeniReactCommitCount?: number;
      __REACT_DEVTOOLS_GLOBAL_HOOK__?: {
        supportsFiber?: boolean;
        inject?: (renderer: unknown) => number;
        onCommitFiberRoot?: (...args: unknown[]) => void;
        onCommitFiberUnmount?: (...args: unknown[]) => void;
      };
    };
    windowWithReactProbe.__opengeniReactCommitCount = 0;
    const hook = windowWithReactProbe.__REACT_DEVTOOLS_GLOBAL_HOOK__ ?? {};
    hook.supportsFiber = true;
    hook.inject ??= () => 1;
    hook.onCommitFiberRoot = () => {
      windowWithReactProbe.__opengeniReactCommitCount =
        (windowWithReactProbe.__opengeniReactCommitCount ?? 0) + 1;
    };
    hook.onCommitFiberUnmount ??= () => undefined;
    windowWithReactProbe.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;
  });
  // The console's configured-token panel stores the supplied value under this
  // key. In this test-only configured deployment there is intentionally no
  // delegation secret, so the API uses its supported x-opengeni-subject
  // principal fallback; the placeholder merely satisfies the real console
  // gate and is never treated as a credential or persisted outside context.
  await context.addInitScript(() => {
    // Playwright runs init scripts for the initial opaque about:blank document
    // too. That document has no storage origin; avoid turning this test-owned
    // setup into a pageerror that obscures application failures.
    if (window.location.origin === "null") {
      return;
    }
    localStorage.setItem("opengeni.accessKey", "configured-test-placeholder");
  });
  return context;
}

/** Pin and Unpin live in the session header's "…" menu. */
async function openHeaderPinItem(page: Page, label: "Pin" | "Unpin") {
  await page
    .locator("header")
    .getByRole("button", { name: "More session actions", exact: true })
    .click();
  const item = page.getByRole("menuitem", { name: label, exact: true });
  await item.waitFor();
  return item;
}

async function expectHeaderPin(page: Page, label: "Pin" | "Unpin") {
  // The open menu's item follows the pin state live.
  await openHeaderPinItem(page, label);
  await page.keyboard.press("Escape");
  await page.getByRole("menu").waitFor({ state: "detached" });
}

async function clickHeaderPin(page: Page, label: "Pin" | "Unpin") {
  await (await openHeaderPinItem(page, label)).click();
}

async function reactCommitCount(page: Page): Promise<number> {
  return await page.evaluate(
    () =>
      (window as Window & { __opengeniReactCommitCount?: number }).__opengeniReactCommitCount ?? 0,
  );
}

async function workspaceFromPage(
  page: Page,
  groupBy: "Project" | "Last activity" | null = "Project",
): Promise<string> {
  try {
    await waitFor(() => /\/workspaces\/[^/]+\/sessions/.test(page.url()), {
      timeoutMs: 15_000,
    });
  } catch (error) {
    const body = await page
      .locator("body")
      .innerText()
      .catch(() => "<body unavailable>");
    throw new Error(
      `Workspace route did not load at ${page.url()}: ${String(error)}\n${body.slice(0, 2_000)}\n${(browserDiagnostics.get(page.context()) ?? []).slice(-20).join("\n")}`,
      { cause: error },
    );
  }
  // Project scenarios need explicit folders; activity pagination and mobile
  // header scenarios must retain their own view preconditions.
  if (groupBy !== null) {
    // The rail is available before draft hydration performs its initial autofocus.
    await page
      .getByRole("textbox", { name: "Ask anything", exact: true })
      .and(page.locator(":focus"))
      .waitFor();
    await page.getByRole("button", { name: /^Session view/ }).press("Enter");
    await page.getByRole("menuitem").first().and(page.locator(":focus")).waitFor();
    await page.getByRole("menuitem", { name: /^Group by/ }).focus();
    await page.keyboard.press("ArrowRight");
    await page.getByRole("menuitemradio").first().and(page.locator(":focus")).waitFor();
    await page.getByRole("menuitemradio", { name: groupBy, exact: true }).press("Enter");
    await page.getByRole("menu").waitFor({ state: "hidden" });
    await page
      .getByRole("button", { name: /^Session view/ })
      .and(page.locator(":focus"))
      .waitFor();
  }
  if (groupBy === "Project") {
    await page.getByRole("button", { name: /^Session view/ }).press("Enter");
    await page.getByRole("menuitem").first().and(page.locator(":focus")).waitFor();
    const emptyGroups = page.getByRole("menuitemcheckbox", { name: "Show empty groups" });
    if ((await emptyGroups.getAttribute("aria-checked")) !== "true")
      await emptyGroups.press("Enter");
    else await page.keyboard.press("Escape");
    await page.getByRole("menu").waitFor({ state: "hidden" });
    await page
      .getByRole("button", { name: /^Session view/ })
      .and(page.locator(":focus"))
      .waitFor();
  }
  return page.url().match(/\/workspaces\/([^/]+)\/sessions/)![1]!;
}

async function createSessionThroughApi(
  page: Page,
  apiBaseUrl: string,
  workspaceId: string,
  initialMessage: string,
  options: {
    channelId?: string;
    agentId?: string;
    goal?: {
      text: string;
      successCriteria?: string;
    };
  } = {},
): Promise<BrowserSession> {
  return await page.evaluate(
    async ({
      apiBaseUrl: browserApiBaseUrl,
      workspaceId: targetWorkspaceId,
      initialMessage: sessionMessage,
      options: sessionOptions,
    }) => {
      const response = await fetch(
        `${browserApiBaseUrl}/v1/workspaces/${targetWorkspaceId}/sessions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            initialMessage: sessionMessage,
            model: "scripted-model",
            reasoningEffort: "medium",
            latencyMode: "standard",
            sandboxBackend: "none",
            ...sessionOptions,
          }),
        },
      );
      if (!response.ok) {
        throw new Error(`session create failed: ${response.status} ${await response.text()}`);
      }
      const created = (await response.json()) as BrowserSession;
      // Session-pin acceptance needs stable, human-readable fixture identities.
      // Set those identities through the public manual-rename path instead of
      // relying on the first prompt to become a display title.
      const renameResponse = await fetch(
        `${browserApiBaseUrl}/v1/workspaces/${targetWorkspaceId}/sessions/${created.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: sessionMessage }),
        },
      );
      if (!renameResponse.ok) {
        throw new Error(
          `session rename failed: ${renameResponse.status} ${await renameResponse.text()}`,
        );
      }
      return (await renameResponse.json()) as BrowserSession;
    },
    { apiBaseUrl, workspaceId, initialMessage, options },
  );
}

async function createChannelThroughApi(
  page: Page,
  apiBaseUrl: string,
  workspaceId: string,
  name: string,
): Promise<BrowserChannel> {
  return await page.evaluate(
    async ({
      apiBaseUrl: browserApiBaseUrl,
      workspaceId: targetWorkspaceId,
      name: projectName,
    }) => {
      const response = await fetch(
        `${browserApiBaseUrl}/v1/workspaces/${targetWorkspaceId}/channels`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: projectName }),
        },
      );
      if (!response.ok) {
        throw new Error(`channel create failed: ${response.status} ${await response.text()}`);
      }
      return (await response.json()) as BrowserChannel;
    },
    { apiBaseUrl, workspaceId, name },
  );
}

async function createTitledSession(
  db: Parameters<typeof createSession>[0],
  input: Parameters<typeof createSession>[1],
): Promise<Awaited<ReturnType<typeof createSession>>> {
  const session = await createSession(db, input);
  const result = await updateSessionTitle(db, {
    workspaceId: input.workspaceId,
    sessionId: session.id,
    title: input.initialMessage,
    source: "user",
  });
  if (!result.updated || result.title !== input.initialMessage) {
    throw new Error(`failed to assign explicit fixture title to session ${session.id}`);
  }
  return {
    ...session,
    title: result.title,
    titleSource: "user",
  };
}

async function setSessionPinThroughApi(
  page: Page,
  apiBaseUrl: string,
  workspaceId: string,
  session: BrowserSession,
  pinned: boolean,
): Promise<BrowserSession> {
  return await page.evaluate(
    async ({
      apiBaseUrl: browserApiBaseUrl,
      workspaceId: targetWorkspaceId,
      session: targetSession,
      pinned: nextPinned,
    }) => {
      const response = await fetch(
        `${browserApiBaseUrl}/v1/workspaces/${targetWorkspaceId}/sessions/${targetSession.id}/pin`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            pinned: nextPinned,
            expectedVersion: targetSession.pinVersion ?? 0,
          }),
        },
      );
      if (!response.ok) {
        throw new Error(`session pin failed: ${response.status} ${await response.text()}`);
      }
      return (await response.json()) as BrowserSession;
    },
    { apiBaseUrl, workspaceId, session, pinned },
  );
}

async function submitQueuedComposerPrompt(
  page: Page,
  apiBaseUrl: string,
  workspaceId: string,
  sessionId: string,
  expectedText: string,
): Promise<void> {
  await waitForComposerDraftText(page, apiBaseUrl, workspaceId, sessionId, expectedText);
  const send = page.getByRole("button", { name: /Send message|Add message to queue/ });
  await waitFor(async () => !(await send.isDisabled()), { timeoutMs: 10_000 });
  const submitted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && response.url().includes("/composer-draft/submit"),
    { timeout: 15_000 },
  );
  await send.click();
  const response = await submitted;
  if (!response.ok()) {
    throw new Error(`composer submit failed: ${response.status()} ${await response.text()}`);
  }
}

async function waitForComposerDraftText(
  page: Page,
  apiBaseUrl: string,
  workspaceId: string,
  sessionId: string,
  expectedText: string,
): Promise<void> {
  // Let the 500 ms client debounce settle first. Clearing an unsaved local
  // draft is an idempotent no-op and correctly emits no PUT; if an earlier
  // autosave did start, poll until its serialized follow-up is authoritative.
  await page.waitForTimeout(600);
  await waitFor(
    async () => {
      if (await page.getByText("Saving draft…", { exact: true }).isVisible()) return false;
      return await page.evaluate(
        async ({
          apiBaseUrl: browserApiBaseUrl,
          workspaceId: targetWorkspaceId,
          sessionId: targetSessionId,
          expectedText: targetText,
        }) => {
          const response = await fetch(
            `${browserApiBaseUrl}/v1/workspaces/${targetWorkspaceId}/sessions/${targetSessionId}/composer-draft`,
          );
          if (!response.ok) return false;
          const draft = (await response.json()) as { text?: unknown; revision?: unknown };
          return (
            draft.text === targetText &&
            typeof draft.revision === "number" &&
            (targetText === "" || draft.revision >= 1)
          );
        },
        { apiBaseUrl, workspaceId, sessionId, expectedText },
      );
    },
    { timeoutMs: 10_000 },
  );
}

async function listPageFromBrowser(
  page: Page,
  apiBaseUrl: string,
  workspaceId: string,
  options: {
    limit: number;
    cursor?: string;
    search?: string;
    parentSessionId?: null;
    includeTotals?: boolean;
  },
): Promise<BrowserSessionPage> {
  return await page.evaluate(
    async ({
      apiBaseUrl: browserApiBaseUrl,
      workspaceId: targetWorkspaceId,
      options: pageOptions,
    }) => {
      const query = new URLSearchParams({
        view: "page",
        limit: String(pageOptions.limit),
      });
      if (pageOptions.cursor) query.set("cursor", pageOptions.cursor);
      if (pageOptions.search) query.set("search", pageOptions.search);
      if (pageOptions.parentSessionId === null) query.set("parentSessionId", "null");
      if (pageOptions.includeTotals) query.set("includeTotals", "true");
      const response = await fetch(
        `${browserApiBaseUrl}/v1/workspaces/${targetWorkspaceId}/sessions?${query.toString()}`,
      );
      if (!response.ok) {
        throw new Error(`session page failed: ${response.status} ${await response.text()}`);
      }
      return (await response.json()) as BrowserSessionPage;
    },
    { apiBaseUrl, workspaceId, options },
  );
}

async function needsYouCountFromBrowser(
  page: Page,
  apiBaseUrl: string,
  workspaceId: string,
): Promise<number> {
  // A one-row root page must still report the complete, member-scoped total.
  const response = await listPageFromBrowser(page, apiBaseUrl, workspaceId, {
    limit: 1,
    parentSessionId: null,
    includeTotals: true,
  });
  expect(response.totals).toBeDefined();
  return response.totals!.needsYouCount;
}

async function expectNoPageOverflow(page: Page): Promise<void> {
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <= window.innerWidth &&
        [...document.querySelectorAll("header")].every(
          (header) => header.scrollWidth <= header.clientWidth,
        ),
    ),
  ).toBe(true);
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.evaluate(async (nextTheme) => {
    if (nextTheme === "light") {
      document.documentElement.setAttribute("data-og-theme", "light");
    } else {
      document.documentElement.removeAttribute("data-og-theme");
    }
    // Theme tokens affect independently composited panels. Let the browser
    // start their CSS transitions, then wait for the session chrome transitions
    // themselves so neither Axe nor retained evidence sees mixed-theme colors.
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    const transitions = document.getAnimations().filter((animation) => {
      const target = animation.effect instanceof KeyframeEffect ? animation.effect.target : null;
      return (
        animation.constructor.name === "CSSTransition" &&
        target instanceof Element &&
        target.closest('[data-testid="session-chrome"]') !== null
      );
    });
    await Promise.all(
      transitions.map(async (transition) => await transition.finished.catch(() => undefined)),
    );
  }, theme);
}

async function expectRowPrompt(
  rows: ReturnType<Page["getByRole"]>,
  index: number,
  prompt: string,
): Promise<void> {
  try {
    await rows.nth(index).getByText(prompt, { exact: true }).waitFor({ timeout: 10_000 });
  } catch (error) {
    throw new Error(
      `Queue row ${index + 1} did not contain ${JSON.stringify(prompt)}: ${String(error)}\n${(browserDiagnostics.get(rows.page().context()) ?? []).slice(-20).join("\n")}`,
      { cause: error },
    );
  }
}

// A 44px target is either a 44px box or a slimmer box with an invisible hit
// area (::before); for the latter, hit-test points 22px either side of the centre.
async function expectTouchTarget(locator: ReturnType<Page["getByRole"]>): Promise<void> {
  // Visible is not the same as stable: the mobile composer can still be
  // settling while its status chips are already visible. The actionable point
  // must pass on every side once the layout settles, not necessarily on the
  // first frame that produced a chip.
  await waitFor(
    async () => {
      const hits = await locator.evaluate((element) => {
        const box = element.getBoundingClientRect();
        if (box.width >= 44 && box.height >= 44) return [true, true, true, true];
        const x = box.left + box.width / 2;
        const y = box.top + box.height / 2;
        const reach = 21.5;
        return [
          [x - reach, y],
          [x + reach, y],
          [x, y - reach],
          [x, y + reach],
        ].map(([px, py]) => {
          const hit = document.elementFromPoint(px!, py!);
          return hit !== null && element.contains(hit);
        });
      });
      if (!hits.every(Boolean)) throw new Error(`Touch target hit test: ${JSON.stringify(hits)}`);
      return true;
    },
    { timeoutMs: 3_000 },
  );
}

// A phone control whose own box is 44px each way (what the production
// workbench acceptance measures) takes a tap across that box: at its centre,
// 1px inside each edge and 4px inside each corner, so neither a neighbour
// (the breadcrumb above a child chat's title, say) nor rounding eats part of
// it. A button's usual small corner radius passes; a round 44px box, which
// a browser hit-tests as a circle, does not.
// `below` is how far under the centre the box must still take a tap.
// `crumb` is a breadcrumb line drawn over part of the box: a tap on its
// words (a link or button in it) is theirs; anything else is the control's.
async function expectWholeTapBox(
  locator: ReturnType<Page["locator"]>,
  { below = 21, crumb = null }: { below?: number; crumb?: Awaited<ReturnType<Page["$"]>> } = {},
): Promise<void> {
  let last = "not measured";
  await waitFor(
    async () => {
      const result = await locator.evaluate(
        (element, { reachBelow, line }) => {
          const box = element.getBoundingClientRect();
          const x = box.left + box.width / 2;
          const y = box.top + box.height / 2;
          const points = [
            [0, 0],
            [-21, 0],
            [21, 0],
            [0, -21],
            [0, reachBelow],
            [-18, -18],
            [18, -18],
            [-18, Math.min(18, reachBelow)],
            [18, Math.min(18, reachBelow)],
            // Under a breadcrumb, the strip it overlaps, every 3px across.
            ...(line
              ? Array.from({ length: 15 }, (_, step) => -21 + step * 3).flatMap((dx) => [
                  [dx, -21],
                  [dx, -17],
                ])
              : []),
          ];
          const misses = points.filter(([dx, dy]) => {
            const hit = document.elementFromPoint(x + dx!, y + dy!);
            if (hit !== null && element.contains(hit)) return false;
            const word = hit?.closest("a, button");
            return !(line && word && line.contains(word));
          });
          return { width: box.width, height: box.height, misses };
        },
        { reachBelow: below, line: crumb },
        { timeout: 1_000 },
      );
      last = JSON.stringify(result);
      return result.width >= 44 && result.height >= 44 && result.misses.length === 0;
    },
    { timeoutMs: 3_000, describe: () => `Whole tap box of ${String(locator)}: ${last}` },
  );
}

async function expectContainedInViewport(
  locator: ReturnType<Page["getByRole"]>,
  viewportWidth: number,
): Promise<void> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewportWidth);
}

async function expectNoAxeViolations(page: Page, includes: string[]): Promise<void> {
  let scan = new AxeBuilder({ page });
  for (const include of includes) scan = scan.include(include);
  const results = await scan.analyze();

  expect(
    results.violations.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      nodes: violation.nodes.map((node) => ({
        target: node.target,
        failureSummary: node.failureSummary,
        checks: node.any.map((check) => ({ message: check.message, data: check.data })),
      })),
    })),
  ).toEqual([]);
}

async function waitForAdvisoryWait(
  connection: postgres.Sql,
  classId: number,
  objectId: number,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [row] = await connection<{ waiting: boolean }[]>`
      select exists (
        select 1
        from pg_locks
        where locktype = 'advisory'
          and classid = ${classId}
          and objid = ${objectId}
          and not granted
      ) as waiting`;
    if (row?.waiting) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for advisory lock ${classId}/${objectId}`);
}

async function waitForDatabaseQueryWait(
  connection: postgres.Sql,
  queryFragment: string,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [row] = await connection<{ waiting: boolean }[]>`
      select exists (
        select 1
        from pg_stat_activity
        where datname = current_database()
          and pid <> pg_backend_pid()
          and wait_event_type = 'Lock'
          and query like ${`%${queryFragment}%`}
      ) as waiting`;
    if (row?.waiting) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for database query containing ${queryFragment}`);
}
