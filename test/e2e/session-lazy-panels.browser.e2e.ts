import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright";
import { freePort } from "@opengeni/testing/compose";
import { runCommand, startProcess, type StartedProcess } from "@opengeni/testing/process";
import { OPENGENI_API_CONTRACT_REVISION } from "@opengeni/sdk";
import { fakeCapabilities } from "../../packages/react/test/sandbox-fixtures";
import { hideWorkspace, openDockTab } from "./dock";

const repoRoot = new URL("../..", import.meta.url).pathname;
const workspaceId = "11111111-1111-4111-8111-111111111111";
const accountId = "22222222-2222-4222-8222-222222222222";
const sessionId = "33333333-3333-4333-8333-333333333333";
const turnId = "44444444-4444-4444-8444-444444444444";
const requestId = "55555555-5555-4555-8555-555555555555";
const fileId = "66666666-6666-4666-8666-666666666666";
const now = "2026-01-01T12:00:00.000Z";
const effectiveControl = {
  state: "active",
  directState: "active",
  controlVersion: 0,
  controlEtag: "fixture-0",
  primaryBlocker: null,
  additionalBlockerCount: 0,
  blockers: [],
  resumeOptions: [],
  override: null,
  settlement: null,
};

type Mode = "questions" | "commands" | "attachments" | "variables";
type State = {
  mode: Mode;
  answers: unknown[];
  stops: number;
  commandReads: number;
  fileReads: number;
};

describe("production session conditional loading", () => {
  let web: StartedProcess;
  let browser: Browser;
  let baseUrl: string;
  let panelAsset: string;
  let workspaceFilesAsset: string;
  let inboxAsset: string;
  let agentsAsset: string;
  let agentsStylesheets: string[];
  let sharedWithCapabilities: string[];
  let sharedWithSettings: string[];
  const evidenceDir = `${repoRoot}/.agent/evidence/session-lazy-panels`;

  beforeAll(async () => {
    // Exercise the normal production build, including the unmodified budget gate.
    const build = await runCommand(["bun", "run", "build"], {
      cwd: `${repoRoot}/apps/web`,
      env: { NODE_ENV: "production", VITE_API_BASE_URL: "" },
      timeoutMs: 120_000,
    });
    if (build.exitCode !== 0)
      throw new Error(`Production build failed:\n${build.stderr}\n${build.stdout.slice(-6000)}`);
    const manifest = JSON.parse(
      await readFile(`${repoRoot}/apps/web/dist/.vite/manifest.json`, "utf8"),
    ) as Record<
      string,
      { file: string; name?: string; imports?: string[]; css?: string[]; isEntry?: boolean }
    >;
    const panelKey = Object.keys(manifest).find(
      (key) => manifest[key]?.name === "session-conditional-panels",
    )!;
    panelAsset = manifest[panelKey]!.file;
    const filesKey = "../../packages/react/src/components/sandbox-files.tsx";
    workspaceFilesAsset = manifest[filesKey]!.file;
    inboxAsset = manifest["src/routes/inbox.tsx"]!.file;
    agentsAsset = manifest["src/routes/agents.tsx"]!.file;
    const eager = new Set<string>();
    const visit = (key: string) => {
      if (eager.has(key)) return;
      eager.add(key);
      for (const dependency of manifest[key]?.imports ?? []) visit(dependency);
    };
    for (const [key, entry] of Object.entries(manifest))
      if (entry.isEntry || key === "src/routes/session-route.tsx") visit(key);
    expect(eager.has(filesKey)).toBe(false);
    // The stylesheets only the Agents page brings, which a warm-up fetches.
    const eagerCss = new Set([...eager].flatMap((key) => manifest[key]?.css ?? []));
    const pageStylesheets = (root: string) => {
      const graph = new Set<string>();
      const visitPage = (key: string) => {
        if (graph.has(key) || eager.has(key)) return;
        graph.add(key);
        for (const dependency of manifest[key]?.imports ?? []) visitPage(dependency);
      };
      visitPage(root);
      return [
        ...new Set(
          [...graph]
            .flatMap((key) => manifest[key]?.css ?? [])
            .filter((file) => !eagerCss.has(file)),
        ),
      ];
    };
    agentsStylesheets = pageStylesheets("src/routes/agents.tsx");
    // More than one, so a blip that fails them all is covered.
    expect(agentsStylesheets.length).toBeGreaterThan(1);
    // Capabilities, warmed after Agents, shares some of them.
    const capabilitiesStylesheets = new Set(pageStylesheets("src/routes/capabilities.tsx"));
    sharedWithCapabilities = agentsStylesheets.filter((file) => capabilitiesStylesheets.has(file));
    expect(sharedWithCapabilities.length).toBeGreaterThan(0);
    // Workspace settings, which is never warmed, shares some too.
    const settingsStylesheets = new Set(pageStylesheets("src/routes/workspace-settings.tsx"));
    sharedWithSettings = agentsStylesheets.filter((file) => settingsStylesheets.has(file));
    expect(sharedWithSettings.length).toBeGreaterThan(0);
    // Shared conversation state must not pull the embedded view's optional
    // question/command implementations into the direct session's static graph.
    expect(eager.has(panelKey)).toBe(false);
    // The mobile menu is shared with settings; its icon must not bring the
    // lazy payment and organization-identity glyphs into a direct session.
    const eagerSource = (
      await Promise.all(
        [...eager].map((key) =>
          readFile(`${repoRoot}/apps/web/dist/${manifest[key]!.file}`, "utf8"),
        ),
      )
    ).join("\n");
    expect(eagerSource).not.toMatch(/["'`]credit-card["'`]/u);
    expect(eagerSource).not.toMatch(/["'`]fingerprint-pattern["'`]/u);
    // The composer's Plus glyph shares the request of the helpers every page loads.
    const sharedGlyphs = Object.values(manifest).find(
      (entry) => entry.name === "barrel-shared-helpers",
    )!;
    expect(await readFile(`${repoRoot}/apps/web/dist/${sharedGlyphs.file}`, "utf8")).toMatch(
      /["'`]plus["'`]/u,
    );
    expect(panelAsset).toBeTruthy();
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    web = await startProcess(
      [
        "bun",
        "run",
        "vite",
        "preview",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--strictPort",
      ],
      {
        cwd: `${repoRoot}/apps/web`,
        ready: async () =>
          (await fetch(baseUrl, { signal: AbortSignal.timeout(2000) }).catch(() => null))?.ok ===
          true,
        timeoutMs: 30_000,
      },
    );
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    await mkdir(evidenceDir, { recursive: true });
  }, 180_000);

  afterAll(async () => {
    await Promise.allSettled([browser?.close(), web?.stop()]);
  });

  test("a page warm-up that fails to load leaves the open chat alone", async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const errors: string[] = [];
    const documents: string[] = [];
    let inboxFetches = 0;
    let agentsFetched!: () => void;
    const agentsWarmed = new Promise<void>((resolve) => {
      agentsFetched = resolve;
    });
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      if (request.resourceType() === "document") documents.push(request.url());
    });
    // The Inbox's code fails once while the app is idle, as during a deploy.
    await page.route(`${baseUrl}/${inboxAsset}`, async (route) => {
      inboxFetches++;
      if (inboxFetches === 1) await route.fulfill({ status: 503, body: "" });
      else await route.continue();
    });
    await page.route(`${baseUrl}/${agentsAsset}`, async (route) => {
      agentsFetched();
      await route.continue();
    });
    await installApi(page, baseUrl, {
      mode: "variables",
      answers: [],
      stops: 0,
      commandReads: 0,
      fileReads: 0,
    });
    try {
      await page.goto(`${baseUrl}/workspaces/${workspaceId}/sessions/${sessionId}`);
      const transcript = page
        .locator('[data-testid="timeline-user"]')
        .getByText("Keep this message visible.", { exact: true });
      await transcript.waitFor();
      // Warming moves on past the failed page to the next one.
      await agentsWarmed;
      expect(inboxFetches).toBe(1);
      // No reload: the person never navigated, and the one reload kept for a
      // deploy that removed the page's code is still unused.
      expect(documents).toHaveLength(1);
      expect(
        await page.evaluate(() => sessionStorage.getItem("opengeni:vite-preload-recovery-build")),
      ).toBeNull();
      expect(await transcript.isVisible()).toBe(true);
      expect(errors).toEqual([]);
    } catch (error) {
      throw new Error(
        `failed-warmup: ${JSON.stringify({ errors, documents, inboxFetches })}\n${await page.locator("body").innerText()}`,
        { cause: error },
      );
    } finally {
      await context.close();
    }
  }, 45_000);

  test("a panel the person opens that fails during a warm-up still reloads to recover", async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const documents: string[] = [];
    page.on("request", (request) => {
      if (request.resourceType() === "document") documents.push(request.url());
    });
    let inboxStarted!: () => void;
    const inboxWarming = new Promise<void>((resolve) => {
      inboxStarted = resolve;
    });
    let releaseInbox!: () => void;
    const inboxHeld = new Promise<void>((resolve) => {
      releaseInbox = resolve;
    });
    // The Inbox warm-up stays in flight while the person opens Files.
    await page.route(`${baseUrl}/${inboxAsset}`, async (route) => {
      inboxStarted();
      await inboxHeld;
      await route.continue();
    });
    // Files' code is gone, as after a deploy.
    await page.route(`${baseUrl}/${workspaceFilesAsset}`, (route) =>
      route.fulfill({ status: 503, body: "" }),
    );
    await installApi(page, baseUrl, {
      mode: "variables",
      answers: [],
      stops: 0,
      commandReads: 0,
      fileReads: 0,
    });
    try {
      await page.goto(`${baseUrl}/workspaces/${workspaceId}/sessions/${sessionId}`);
      const transcript = page
        .locator('[data-testid="timeline-user"]')
        .getByText("Keep this message visible.", { exact: true });
      await transcript.waitFor();
      await inboxWarming;
      const reload = page.waitForRequest(
        (request) => request.resourceType() === "document" && documents.length >= 1,
        { timeout: 15_000 },
      );
      await page.getByRole("button", { name: "Open workspace", exact: true }).click();
      await openDockTab(page, "Files");
      // The usual recovery: one reload for this build, while the warm-up is
      // still fetching.
      await reload;
      await page.waitForLoadState("load");
      await transcript.waitFor();
      expect(documents).toHaveLength(2);
      expect(
        await page.evaluate(() => sessionStorage.getItem("opengeni:vite-preload-recovery-build")),
      ).not.toBeNull();
    } catch (error) {
      throw new Error(`panel-during-warmup: ${JSON.stringify({ documents })}`, { cause: error });
    } finally {
      releaseInbox();
      await context.close();
    }
  }, 45_000);

  test("stylesheets a warm-up missed are fetched again, without a reload", async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const documents: string[] = [];
    page.on("request", (request) => {
      if (request.resourceType() === "document") documents.push(request.url());
    });
    const stylesheetFetches: Record<string, number> = {};
    // Every stylesheet of the Agents page fails once while it warms, as on a blip.
    for (const file of agentsStylesheets) {
      stylesheetFetches[file] = 0;
      await page.route(`${baseUrl}/${file}`, async (route) => {
        stylesheetFetches[file]! += 1;
        if (stylesheetFetches[file] === 1) await route.fulfill({ status: 503, body: "" });
        else await route.continue();
      });
    }
    await installApi(page, baseUrl, {
      mode: "variables",
      answers: [],
      stops: 0,
      commandReads: 0,
      fileReads: 0,
    });
    try {
      await page.goto(`${baseUrl}/workspaces/${workspaceId}/sessions/${sessionId}`);
      // All applied in the end, so the page draws styled on its first visit.
      // (A failed stylesheet is an empty sheet, so look for its rules.)
      await page.waitForFunction(
        (files) =>
          files.every((file) =>
            Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).some(
              (link) => link.href.endsWith(`/${file}`) && (link.sheet?.cssRules.length ?? 0) > 0,
            ),
          ),
        agentsStylesheets,
        { timeout: 20_000 },
      );
      expect(Object.values(stylesheetFetches)).toEqual(agentsStylesheets.map(() => 2));
      expect(documents).toHaveLength(1);
    } catch (error) {
      throw new Error(`stylesheet-refetch: ${JSON.stringify({ stylesheetFetches, documents })}`, {
        cause: error,
      });
    } finally {
      await context.close();
    }
  }, 45_000);

  test("a page opened while its warm-up's stylesheets are still loading waits for them", async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const documents: string[] = [];
    page.on("request", (request) => {
      if (request.resourceType() === "document") documents.push(request.url());
    });
    // The warm-up's requests hang, then fail once the page is opened. The
    // next request works; any after it would fail again, so an idle retry
    // left over from the warm-up must not replace the restored stylesheet.
    const stylesheetFetches: Record<string, number> = {};
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held!: () => void;
    const allHeld = new Promise<void>((resolve) => {
      held = resolve;
    });
    for (const file of agentsStylesheets) {
      stylesheetFetches[file] = 0;
      await page.route(`${baseUrl}/${file}`, async (route) => {
        stylesheetFetches[file]! += 1;
        const count = stylesheetFetches[file]!;
        if (count === 1) {
          if (Object.values(stylesheetFetches).every((fetches) => fetches >= 1)) held();
          await released;
          await route.fulfill({ status: 503, body: "" });
        } else if (count === 2) await route.continue();
        else await route.fulfill({ status: 503, body: "" });
      });
    }
    await installApi(page, baseUrl, {
      mode: "variables",
      answers: [],
      stops: 0,
      commandReads: 0,
      fileReads: 0,
    });
    try {
      await page.goto(`${baseUrl}/workspaces/${workspaceId}/sessions/${sessionId}`);
      await allHeld;
      // Note whether Agents' stylesheets were applied when its heading first drew.
      await page.evaluate((files) => {
        const state = window as unknown as { agentsDrewStyled?: boolean };
        const check = () => {
          const drawn = Array.from(document.querySelectorAll("h1")).some(
            (heading) => heading.textContent?.trim() === "Agents",
          );
          if (!drawn) return void requestAnimationFrame(check);
          state.agentsDrewStyled = files.every((file) =>
            Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).some(
              (link) => link.href.endsWith(`/${file}`) && (link.sheet?.cssRules.length ?? 0) > 0,
            ),
          );
        };
        requestAnimationFrame(check);
      }, agentsStylesheets);
      await page.evaluate((path) => {
        window.history.pushState(null, "", path);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, `/workspaces/${workspaceId}/agents`);
      await page.waitForTimeout(500);
      release();
      const styled = (files: string[]) =>
        files.every((file) =>
          Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).some(
            (link) => link.href.endsWith(`/${file}`) && (link.sheet?.cssRules.length ?? 0) > 0,
          ),
        );
      await page.waitForFunction(styled, agentsStylesheets, { timeout: 20_000 });
      await page.waitForFunction(
        () => (window as unknown as { agentsDrewStyled?: boolean }).agentsDrewStyled !== undefined,
        undefined,
        { timeout: 20_000 },
      );
      // It drew only once its stylesheets were back.
      expect(
        await page.evaluate(
          () => (window as unknown as { agentsDrewStyled?: boolean }).agentsDrewStyled,
        ),
      ).toBe(true);
      // Past the idle retries' deadline: still styled, nothing fetched again.
      await page.waitForTimeout(4_000);
      expect(await page.evaluate(styled, agentsStylesheets)).toBe(true);
      expect(Object.values(stylesheetFetches)).toEqual(agentsStylesheets.map(() => 2));
      expect(documents).toHaveLength(1);
    } catch (error) {
      throw new Error(
        `stylesheets-while-warming: ${JSON.stringify({ stylesheetFetches, documents })}`,
        {
          cause: error,
        },
      );
    } finally {
      release();
      await context.close();
    }
  }, 60_000);

  test("another page opened while a warm-up's stylesheets stall opens after a moment", async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const documents: string[] = [];
    page.on("request", (request) => {
      if (request.resourceType() === "document") documents.push(request.url());
    });
    // Agents' warm-up requests never answer; Apps doesn't need them.
    const stylesheetFetches: Record<string, number> = {};
    let held!: () => void;
    const allHeld = new Promise<void>((resolve) => {
      held = resolve;
    });
    for (const file of agentsStylesheets) {
      stylesheetFetches[file] = 0;
      await page.route(`${baseUrl}/${file}`, async () => {
        stylesheetFetches[file]! += 1;
        if (Object.values(stylesheetFetches).every((fetches) => fetches >= 1)) held();
        await new Promise(() => undefined);
      });
    }
    await installApi(page, baseUrl, {
      mode: "variables",
      answers: [],
      stops: 0,
      commandReads: 0,
      fileReads: 0,
    });
    try {
      await page.goto(`${baseUrl}/workspaces/${workspaceId}/sessions/${sessionId}`);
      await allHeld;
      const started = Date.now();
      await page.evaluate((path) => {
        window.history.pushState(null, "", path);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, `/workspaces/${workspaceId}/apps`);
      await page.getByRole("heading", { level: 1, name: "Apps" }).waitFor({ timeout: 10_000 });
      expect(Date.now() - started).toBeLessThan(5_000);
      // The stalled warm-up is waited on once: the next page opens at once.
      const next = Date.now();
      await page.evaluate((path) => {
        window.history.pushState(null, "", path);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, `/workspaces/${workspaceId}/plugins`);
      await page
        .getByRole("heading", { level: 1, name: "Capabilities" })
        .waitFor({ timeout: 10_000 });
      expect(Date.now() - next).toBeLessThan(2_000);
      expect(documents).toHaveLength(1);
    } catch (error) {
      throw new Error(`stalled-warmup: ${JSON.stringify({ stylesheetFetches, documents })}`, {
        cause: error,
      });
    } finally {
      await context.close();
    }
  }, 60_000);

  for (const [opened, outage] of [
    ["agents", "over"],
    ["agents", "ongoing"],
    // Warmed after Agents, it shares stylesheets Vite then never asks for again.
    ["plugins", "over"],
    // Never warmed, it shares them too: the navigation fetches them again.
    ["settings", "over"],
    // The connection stalls instead: the page still opens after a moment.
    ["plugins", "stalled"],
    // One stalls and the other keeps failing: the stalled one doesn't hide it.
    ["plugins", "mixed"],
    // One keeps failing while another comes back slowly: Settings waits for
    // the slow one instead of drawing as soon as the other fails.
    ["settings", "partial"],
    // One fails late and the server never says whether it's gone: the
    // navigation still waits only the one short deadline.
    ["settings", "late-failure"],
    // Gone from the server (an older build): a page that needs them, never
    // warmed, takes the one recovery reload.
    ["settings", "gone"],
    // One is gone while the other stalls: the stalled one doesn't hide it.
    ["settings", "gone-stalled"],
    // Capabilities first, replaced at once by Settings: only Settings reloads.
    ["settings", "gone-superseded"],
  ] as const) {
    test(`a page whose stylesheets stayed missing through warming, opened with the outage ${outage} (${opened})`, async () => {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      const documents: string[] = [];
      page.on("request", (request) => {
        if (request.resourceType() === "document") documents.push(request.url());
      });
      // A longer outage: the warm-up and all three idle tries fail. Then the
      // connection is back, or not yet.
      const failures = 4;
      const stylesheetFetches: Record<string, number> = {};
      // Superseded: the first navigation's probes are held until the second
      // has started, then answered before the second's.
      let probes = 0;
      let firstProbesArrived!: () => void;
      const firstProbes = new Promise<void>((resolve) => {
        firstProbesArrived = resolve;
      });
      let releaseProbes!: () => void;
      const probesReleased = new Promise<void>((resolve) => {
        releaseProbes = resolve;
      });
      let exhausted!: () => void;
      const retriesExhausted = new Promise<void>((resolve) => {
        exhausted = resolve;
      });
      for (const file of agentsStylesheets) {
        stylesheetFetches[file] = 0;
        await page.route(`${baseUrl}/${file}`, async (route) => {
          // Asking whether it's gone isn't a fetch of the stylesheet.
          const gone = outage.startsWith("gone");
          const stalls = outage === "gone-stalled" && file === agentsStylesheets[0];
          if (route.request().method() === "HEAD") {
            if (stalls || outage === "late-failure") return new Promise(() => undefined);
            if (outage === "gone-superseded") {
              probes += 1;
              if (probes === agentsStylesheets.length) firstProbesArrived();
              const second = probes > agentsStylesheets.length;
              await probesReleased;
              if (second) await new Promise((resolve) => setTimeout(resolve, 300));
              // A probe the app gave up on can't be answered.
              return route.fulfill({ status: 404, body: "" }).catch(() => undefined);
            }
            return route.fulfill({ status: gone ? 404 : 503, body: "" });
          }
          stylesheetFetches[file]! += 1;
          if (Object.values(stylesheetFetches).every((count) => count >= failures)) exhausted();
          if (stalls && stylesheetFetches[file]! > failures) await new Promise(() => undefined);
          else if (stalls) await route.fulfill({ status: 503, body: "" });
          else if (gone) await route.fulfill({ status: 404, body: "" });
          else if (outage === "ongoing" || stylesheetFetches[file]! <= failures)
            await route.fulfill({ status: 503, body: "" });
          else if (outage === "stalled") await new Promise(() => undefined);
          else if (outage === "late-failure") {
            await new Promise((resolve) => setTimeout(resolve, 2_300));
            await route.fulfill({ status: 503, body: "" }).catch(() => undefined);
          } else if (outage === "partial") {
            if (file !== sharedWithSettings[0]) await route.fulfill({ status: 503, body: "" });
            else {
              await new Promise((resolve) => setTimeout(resolve, 1_800));
              await route.continue();
            }
          } else if (outage === "mixed") {
            if (file === agentsStylesheets[0]) await new Promise(() => undefined);
            else await route.fulfill({ status: 503, body: "" });
          } else await route.continue();
        });
      }
      await installApi(page, baseUrl, {
        mode: "variables",
        answers: [],
        stops: 0,
        commandReads: 0,
        fileReads: 0,
      });
      try {
        await page.goto(`${baseUrl}/workspaces/${workspaceId}/sessions/${sessionId}`);
        await page
          .locator('[data-testid="timeline-user"]')
          .getByText("Keep this message visible.", { exact: true })
          .waitFor();
        await retriesExhausted;
        // Let the last idle try settle; nothing more is fetched while idle.
        await page.waitForTimeout(500);
        // (An app navigation meanwhile may already have fetched them once more.)
        const before = Object.values(stylesheetFetches);
        expect(before.every((count) => count === failures || count === failures + 1)).toBe(true);
        // Opening the page fetches each at most once more.
        const fetchedOnceMore = () =>
          Object.values(stylesheetFetches).every(
            (count, index) => count - before[index]! <= 1 && count >= failures + 1,
          );
        const reload = page.waitForRequest((request) => request.resourceType() === "document", {
          timeout: 20_000,
        });
        // Open the page inside the app, as the person would.
        const open = (path: string) =>
          page.evaluate((target) => {
            window.history.pushState(null, "", target);
            window.dispatchEvent(new PopStateEvent("popstate"));
          }, path);
        if (outage === "partial") {
          void reload.catch(() => undefined);
          const slow = sharedWithSettings[0]!;
          expect(agentsStylesheets.some((file) => file !== slow)).toBe(true);
          // Note whether the slow one was applied when Settings first drew.
          await page.evaluate((file) => {
            const state = window as unknown as { settingsDrewStyled?: boolean };
            const check = () => {
              const drawn =
                window.location.pathname.endsWith("/settings") &&
                document.querySelector("[data-settings-rail]") !== null;
              if (!drawn) return void requestAnimationFrame(check);
              state.settingsDrewStyled = Array.from(
                document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
              ).some(
                (link) => link.href.endsWith(`/${file}`) && (link.sheet?.cssRules.length ?? 0) > 0,
              );
            };
            requestAnimationFrame(check);
          }, slow);
          await open(`/workspaces/${workspaceId}/${opened}`);
          await page.waitForFunction(
            () =>
              (window as unknown as { settingsDrewStyled?: boolean }).settingsDrewStyled !==
              undefined,
            undefined,
            { timeout: 20_000 },
          );
          expect(
            await page.evaluate(
              () => (window as unknown as { settingsDrewStyled?: boolean }).settingsDrewStyled,
            ),
          ).toBe(true);
          // The other one is still failing, but it isn't gone: nothing reloads.
          await page.waitForTimeout(1_000);
          expect(documents).toHaveLength(1);
          return;
        }
        if (outage === "late-failure") {
          void reload.catch(() => undefined);
          const started = Date.now();
          await open(`/workspaces/${workspaceId}/${opened}`);
          await page.locator("[data-settings-rail]").waitFor({ timeout: 10_000 });
          // The 2.5 s deadline, not that plus another for the gone check.
          expect(Date.now() - started).toBeLessThan(4_000);
          await page.waitForTimeout(1_000);
          expect(documents).toHaveLength(1);
          return;
        }
        if (outage === "gone-superseded") {
          await open(`/workspaces/${workspaceId}/plugins`);
          await firstProbes;
          await open(`/workspaces/${workspaceId}/${opened}`);
          await page.waitForTimeout(200);
          releaseProbes();
        } else await open(`/workspaces/${workspaceId}/${opened}`);
        if (outage === "ongoing" || outage.startsWith("gone")) {
          // Still failing when opened: the usual single reload for this build.
          const reloaded = page.waitForEvent("load");
          await reload;
          await reloaded;
          expect(documents).toHaveLength(2);
          expect(new URL(page.url()).pathname).toBe(`/workspaces/${workspaceId}/${opened}`);
          expect(
            await page.evaluate(() =>
              sessionStorage.getItem("opengeni:vite-preload-recovery-build"),
            ),
          ).not.toBeNull();
          return;
        }
        if (outage === "mixed") {
          void reload.catch(() => undefined);
          await page
            .getByRole("heading", { level: 1, name: "Capabilities" })
            .waitFor({ timeout: 15_000 });
          expect(documents).toHaveLength(1);
          // Back to the chat, which needs neither: the failing one is fetched
          // again without waiting on the stalled one, and nothing reloads.
          const failing = agentsStylesheets[1]!;
          const fetchedBefore = stylesheetFetches[failing]!;
          const started = Date.now();
          await page.evaluate(() => window.history.back());
          await page
            .locator('[data-testid="timeline-user"]')
            .getByText("Keep this message visible.", { exact: true })
            .waitFor({ timeout: 10_000 });
          expect(Date.now() - started).toBeLessThan(2_000);
          expect(stylesheetFetches[failing]).toBeGreaterThan(fetchedBefore);
          await page.waitForTimeout(1_000);
          expect(documents).toHaveLength(1);
          return;
        }
        void reload.catch(() => undefined);
        if (outage === "stalled") {
          await page
            .getByRole("heading", { level: 1, name: "Capabilities" })
            .waitFor({ timeout: 10_000 });
          expect(fetchedOnceMore()).toBe(true);
          // The stalled fetches aren't waited on again: going back is prompt.
          const started = Date.now();
          await page.evaluate(() => window.history.back());
          await page
            .locator('[data-testid="timeline-user"]')
            .getByText("Keep this message visible.", { exact: true })
            .waitFor({ timeout: 10_000 });
          expect(Date.now() - started).toBeLessThan(2_000);
          expect(documents).toHaveLength(1);
          return;
        }
        const expected =
          opened === "agents"
            ? agentsStylesheets
            : opened === "plugins"
              ? sharedWithCapabilities
              : sharedWithSettings;
        await page.waitForFunction(
          (files) =>
            files.every((file) =>
              Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).some(
                (link) => link.href.endsWith(`/${file}`) && (link.sheet?.cssRules.length ?? 0) > 0,
              ),
            ),
          expected,
          { timeout: 20_000 },
        );
        // Every stylesheet still missing is fetched once more before the page draws.
        expect(fetchedOnceMore()).toBe(true);
        if (opened === "plugins")
          await page.getByRole("heading", { level: 1 }).first().waitFor({ timeout: 20_000 });
        expect(documents).toHaveLength(1);
      } catch (error) {
        throw new Error(
          `stylesheets-on-open: ${JSON.stringify({ stylesheetFetches, documents, url: page.url() })}`,
          { cause: error },
        );
      } finally {
        await context.close();
      }
    }, 60_000);
  }

  for (const width of [320, 1280]) {
    test(`workspace Files loads outside the eager graph without replacing chat at ${width}px`, async () => {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      const errors: string[] = [];
      let requests = 0;
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route(`${baseUrl}/${workspaceFilesAsset}`, async (route) => {
        requests++;
        await blocked;
        await route.continue();
      });
      await installApi(page, baseUrl, {
        mode: "variables",
        answers: [],
        stops: 0,
        commandReads: 0,
        fileReads: 0,
      });
      try {
        await page.goto(`${baseUrl}/workspaces/${workspaceId}/sessions/${sessionId}`);
        const transcript = page
          .locator('[data-testid="timeline-user"]')
          .getByText("Keep this message visible.", { exact: true });
        await transcript.waitFor();
        const originalMessage = await transcript.elementHandle();
        // The selected pane may mount in the collapsed dock. Its pending chunk
        // must not suspend the already usable chat or change that dock lifetime.
        expect(await transcript.isVisible()).toBe(true);
        await page.getByRole("button", { name: "Open workspace", exact: true }).click();
        await openDockTab(page, "Files");
        await page.getByText("Opening Files", { exact: true }).waitFor();
        expect(requests).toBe(1);
        expect(await originalMessage!.evaluate((node) => node.isConnected)).toBe(true);
        await page.screenshot({ path: `${evidenceDir}/workspace-files-${width}-loading.png` });
        release();
        const files = page.getByRole("tabpanel", { name: "Files", exact: true });
        await files.getByText("Files unavailable", { exact: true }).waitFor();
        await page.screenshot({ path: `${evidenceDir}/workspace-files-${width}-loaded.png` });
        await hideWorkspace(page);
        expect(await transcript.isVisible()).toBe(true);
        await page.getByRole("button", { name: "Open workspace", exact: true }).click();
        // A phone's × closed Files with the panel, which comes back on its
        // list; the loaded chunk opens again without another request.
        if (width < 1024) await openDockTab(page, "Files");
        await files.getByText("Files unavailable", { exact: true }).waitFor();
        expect(requests).toBe(1);
        expect(await originalMessage!.evaluate((node) => node.isConnected)).toBe(true);
        expect(errors).toEqual([]);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
        ).toBeLessThanOrEqual(1);
      } catch (error) {
        throw new Error(
          `workspace-files/${width}: ${JSON.stringify(errors)}\n${await page.locator("body").innerText()}`,
          { cause: error },
        );
      } finally {
        release();
        await context.close();
      }
    }, 45_000);
  }

  for (const width of [320, 1280]) {
    // A sent file shows above its message, as it looked in the composer, and
    // its image opens larger.
    test(`a sent message shows its attached image at ${width}px`, async () => {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
      const state: State = {
        mode: "attachments",
        answers: [],
        stops: 0,
        commandReads: 0,
        fileReads: 0,
      };
      await installApi(page, baseUrl, state);
      try {
        await page.goto(`${baseUrl}/workspaces/${workspaceId}/sessions/${sessionId}`);
        const transcript = page
          .locator('[data-testid="timeline-user"]')
          .getByText("Keep this message visible.", { exact: true });
        await transcript.waitFor({ timeout: 20_000 });
        const preview = page.getByRole("button", { name: "Preview fixture.svg", exact: true });
        await preview.waitFor();
        await page.waitForFunction(() => {
          const image = document.querySelector(
            "[data-og-message-attachments] img",
          ) as HTMLImageElement | null;
          return Boolean(image?.complete && image.naturalWidth > 0);
        });
        expect(state.fileReads).toBe(1);
        await page.screenshot({ path: `${evidenceDir}/attachments-${width}.png`, fullPage: true });
        await preview.click();
        await page.getByRole("dialog").waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        expect(await transcript.isVisible()).toBe(true);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
        ).toBeLessThanOrEqual(1);
        expect(errors).toEqual([]);
      } catch (error) {
        throw new Error(
          `attachments/${width}: ${JSON.stringify(errors)}\n${await page.locator("body").innerText()}`,
          { cause: error },
        );
      } finally {
        await context.close();
      }
    }, 45_000);

    for (const mode of ["questions", "commands"] as const) {
      test(`${mode} remains usable across its production lazy boundary at ${width}px`, async () => {
        const context = await browser.newContext({
          viewport: { width, height: 900 },
          reducedMotion: "reduce",
        });
        // Once idle, the app fetches other pages' code ahead of a visit, and
        // that can include these panels. Ask to save data, which turns that
        // off, so this checks only what opening a chat loads.
        await context.addInitScript(() => {
          Object.defineProperty(navigator, "connection", {
            configurable: true,
            value: { saveData: true },
          });
        });
        const page = await context.newPage();
        const errors: string[] = [];
        const consoleErrors: string[] = [];
        const assets: string[] = [];
        page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
        page.on("console", async (message) => {
          if (message.type() !== "error") return;
          for (const argument of message.args()) {
            consoleErrors.push(
              await argument
                .evaluate((value) =>
                  value instanceof Error ? (value.stack ?? value.message) : String(value),
                )
                .catch(() => "Console argument unavailable"),
            );
          }
        });
        page.on("request", (request) => {
          if (request.url().includes("/assets/")) assets.push(request.url());
        });
        const state: State = { mode, answers: [], stops: 0, commandReads: 0, fileReads: 0 };
        let release!: () => void;
        const blocked = new Promise<void>((resolve) => {
          release = resolve;
        });
        const blockedAsset = panelAsset;
        await page.route(`${baseUrl}/${blockedAsset}`, async (route) => {
          await blocked;
          await route.continue();
        });
        await installApi(page, baseUrl, state);
        try {
          await page.goto(`${baseUrl}/workspaces/${workspaceId}/sessions/${sessionId}`);
          const transcript = page
            .locator('[data-testid="timeline-user"]')
            .getByText("Keep this message visible.", { exact: true });
          await Promise.race([
            transcript.waitFor({ timeout: 20_000 }),
            page
              .getByRole("button", { name: "Show Error", exact: true })
              .waitFor({ timeout: 20_000 })
              .then(() => {
                throw new Error("Route render failed");
              }),
          ]);
          if (mode === "commands") {
            expect(state.commandReads).toBe(0);
            expect(assets.some((url) => url.endsWith(panelAsset))).toBe(false);
            await page.getByRole("button", { name: "Session activity", exact: true }).click();
            await page.getByRole("button", { name: "1 command", exact: true }).waitFor();
            await page.getByText("Loading commands…", { exact: true }).waitFor();
          } else {
            await page.getByText("Loading questions…", { exact: true }).waitFor();
          }
          expect(await transcript.isVisible()).toBe(true);
          await page.screenshot({
            path: `${evidenceDir}/${mode}-${width}-loading.png`,
            fullPage: true,
          });
          release();

          if (mode === "questions") {
            const choice = page.getByRole("radio", { name: "Staging", exact: true });
            await choice.waitFor();
            await page.screenshot({
              path: `${evidenceDir}/${mode}-${width}-loaded.png`,
              fullPage: true,
            });
            await choice.focus();
            await page.keyboard.press("Space");
            await page.getByRole("button", { name: "Send answer", exact: true }).focus();
            await page.keyboard.press("Enter");
            await page.waitForFunction(() => !document.querySelector("[data-human-input-surface]"));
            expect(state.answers).toEqual([
              {
                outcome: "answered",
                answers: [{ questionId: "environment", values: ["staging"] }],
              },
            ]);
          } else {
            const stop = page.getByRole("button", { name: "Stop bun run verify", exact: true });
            await stop.waitFor();
            await page.screenshot({
              path: `${evidenceDir}/${mode}-${width}-loaded.png`,
              fullPage: true,
            });
            await stop.focus();
            await page.keyboard.press("Enter");
            await page.getByText("Stopping…", { exact: true }).waitFor();
            expect(state.stops).toBe(1);
            expect(state.commandReads).toBeGreaterThanOrEqual(2);
          }
          expect(await transcript.isVisible()).toBe(true);
          expect(assets.some((url) => url.endsWith(blockedAsset))).toBe(true);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
          ).toBeLessThanOrEqual(1);
          expect(errors).toEqual([]);
          await page.screenshot({
            path: `${evidenceDir}/${mode}-${width}-ready.png`,
            fullPage: true,
          });
        } catch (error) {
          const showError = page.getByRole("button", { name: "Show Error", exact: true });
          if (await showError.isVisible()) await showError.click();
          throw new Error(
            `${mode}/${width}: ${JSON.stringify({ errors, consoleErrors })}\n${await page.locator("body").innerText()}`,
            { cause: error },
          );
        } finally {
          release();
          await context.close();
        }
      }, 45_000);
    }
  }
});

async function installApi(page: Page, baseUrl: string, state: State) {
  const workspace = {
    id: workspaceId,
    accountId,
    kind: "shared",
    name: "Session loading test",
    slug: "session-loading",
    settings: {},
    agentInstructions: null,
    inferenceControl: {
      state: "active",
      revision: 0,
      reason: null,
      changedBy: null,
      changedAt: null,
    },
    defaultRigId: null,
    createdAt: now,
    updatedAt: now,
  };
  const resources = state.mode === "attachments" ? [{ kind: "file", fileId }] : [];
  const session = {
    id: sessionId,
    workspaceId,
    accountId,
    status: state.mode === "questions" ? "requires_action" : "idle",
    title: "Conditional session surfaces",
    titleSource: "user",
    initialMessage: "Keep this message visible.",
    instructions: null,
    policyRole: null,
    resources,
    skills: [],
    tools: [],
    toolPolicy: { mode: "explicit" },
    toolPolicyVersion: 0,
    metadata: {},
    createdBy: { type: "user", id: "fixture" },
    createdByContext: {},
    model: "gpt-5.6-sol",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
    sandboxOs: "linux",
    sandboxGroupId: sessionId,
    activeSandboxId: null,
    activeEpoch: 0,
    workingDir: null,
    rigId: null,
    rigVersionId: null,
    channelId: null,
    firstPartyMcpPermissions: null,
    firstPartyMcpTools: [],
    mcpServers: [],
    parentSessionId: null,
    rootSessionId: sessionId,
    nestedAgentDepth: 0,
    maxNestedAgentDepthOverride: null,
    effectiveMaxNestedAgentDepth: 8,
    nestedAgentDepthPolicySource: "default",
    nestedAgentDepthPolicySessionId: null,
    createIdempotencyKey: null,
    temporalWorkflowId: null,
    activeTurnId: state.mode === "questions" ? turnId : null,
    queueVersion: 0,
    queueHeadPosition: 0,
    queueTailPosition: 0,
    effectiveControl,
    lastSequence: 1,
    codexCompactionMode: "portable",
    createdAt: now,
    updatedAt: now,
    backgroundCommandActivity: { state: "running", count: state.mode === "commands" ? 1 : 0 },
  };
  const event = {
    id: "77777777-7777-4777-8777-777777777777",
    workspaceId,
    sessionId,
    turnId,
    sequence: 1,
    type: "user.message",
    payload: { text: "Keep this message visible.", resources },
    occurredAt: now,
  };
  await page.route(`${baseUrl}/fixture.svg`, (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#7861a8"/></svg>',
    }),
  );
  await page.route(`${baseUrl}/v1/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (body: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: "application/json",
        headers: { "x-opengeni-api-contract": OPENGENI_API_CONTRACT_REVISION },
        body: JSON.stringify(body),
      });
    if (path === "/v1/config/client")
      return json({
        deploymentRevision: "",
        apiContractRevision: OPENGENI_API_CONTRACT_REVISION,
        defaultModel: "gpt-5.6-sol",
        allowedModels: ["gpt-5.6-sol"],
        models: [],
        defaultReasoningEffort: "low",
        allowedReasoningEfforts: ["low"],
        mcpServers: [],
        fileUploads: { enabled: false, maxSizeBytes: 1048576 },
        productAccessMode: "configured",
        auth: { mode: "none" },
        structuredServices: { fileSystem: false, git: false, terminalEvents: false },
      });
    if (path === "/v1/access/me")
      return json({
        mode: "configured",
        subjectId: "fixture",
        subjectLabel: "Fixture",
        accountGrants: [
          {
            accountId,
            subjectId: "fixture",
            role: "owner",
            permissions: ["account:admin", "workspace:admin"],
          },
        ],
        workspaceGrants: [
          {
            workspaceId,
            accountId,
            subjectId: "fixture",
            permissions: [
              "workspace:admin",
              "sessions:read",
              "sessions:write",
              "sessions:control",
              "files:read",
              "capabilities:read",
              "connections:read",
            ],
          },
        ],
        defaultAccountId: accountId,
        defaultWorkspaceId: workspaceId,
      });
    if (path === "/v1/workspaces") return json([workspace]);
    if (path === `/v1/workspaces/${workspaceId}`) return json(workspace);
    if (path === `/v1/workspaces/${workspaceId}/sessions`) {
      const params = new URL(request.url()).searchParams;
      const archived = params.get("archiveStatus") === "archived";
      const pinsOnly = params.get("pinsOnly") === "true";
      const attention = session.status === "requires_action";
      const filtered = params.get("needsYouOnly") === "true" && !attention;
      return json({
        sessions:
          pinsOnly ||
          archived ||
          filtered ||
          (params.has("parentSessionId") && params.get("parentSessionId") !== "null")
            ? []
            : [session],
        pinned: [],
        pinnedTruncated: false,
        nextCursor: null,
        filtersApplied: true,
        sortBy: params.get("sortBy") ?? "updatedAt",
        archiveStatus: params.get("archiveStatus") ?? "active",
        ...(params.get("needsYouOnly") === "true" ? { needsYouOnly: true } : {}),
        ...(params.get("includeTotals") === "true"
          ? {
              totals: {
                needsYouCount: archived && !pinsOnly ? 0 : Number(attention),
                groups:
                  (archived || filtered) && !pinsOnly
                    ? []
                    : [
                        {
                          channelId: null,
                          total: 1,
                          attention: Number(attention),
                          attentionSince: null,
                          failed: 0,
                          active: 0,
                          queued: 0,
                          unread: 0,
                          activeWork: 0,
                        },
                      ],
              },
            }
          : {}),
      });
    }
    if (path === `/v1/workspaces/${workspaceId}/sessions/${sessionId}`) return json(session);
    if (path.endsWith("/events/stream"))
      return route.fulfill({
        contentType: "text/event-stream",
        headers: { "x-opengeni-api-contract": OPENGENI_API_CONTRACT_REVISION },
        body: ": fixture\n\n",
      });
    if (path.endsWith("/events") && request.method() === "POST") {
      const input = request.postDataJSON();
      if (input.type === "user.humanInputResponse") state.answers.push(input.payload.response);
      return json({
        ...event,
        id: crypto.randomUUID(),
        sequence: 2,
        type: input.type,
        payload: input.payload,
      });
    }
    if (path.endsWith("/events")) return json([event]);
    if (path.endsWith("/human-input-requests"))
      return json({
        requests:
          state.mode === "questions" && !state.answers.length
            ? [
                {
                  id: requestId,
                  workspaceId,
                  sessionId,
                  turnId,
                  turnGeneration: 1,
                  creationAttemptId: requestId,
                  toolCallId: "question",
                  status: "pending",
                  questions: [
                    {
                      id: "environment",
                      kind: "single_select",
                      prompt: "Choose an environment",
                      options: [{ id: "staging", label: "Staging" }],
                      required: true,
                      allowOther: false,
                    },
                  ],
                  allowSkip: true,
                  response: null,
                  respondedBy: null,
                  respondedAt: null,
                  expiresAt: null,
                  createdAt: now,
                  updatedAt: now,
                },
              ]
            : [],
      });
    const command = {
      id: "command-1",
      workspaceId,
      sessionId,
      provider: "managed",
      state: state.stops ? "stopping" : "running",
      commandPreview: "bun run verify",
      cancelRequestedAt: state.stops ? now : null,
      exitCode: null,
      settlementReason: null,
      startedAt: now,
      settledAt: null,
      updatedAt: now,
    };
    if (path.endsWith("/background-commands/command-1")) {
      state.stops++;
      return json({ accepted: true, command: { ...command, state: "stopping" } });
    }
    if (path.endsWith("/background-commands")) {
      state.commandReads++;
      return json({ commands: [command] });
    }
    if (path.endsWith("/queue"))
      return json({
        version: 0,
        effectiveControl,
        activePersonalConnections: [],
        stoppingPreviousAttempt: false,
        items: [],
        pendingInputs: [],
        pendingInputAttachment: null,
      });
    if (path.endsWith("/goal")) return json({ message: "No goal" }, 404);
    if (path.endsWith("/composer-draft"))
      return json({
        revision: 0,
        text: "",
        resources: [],
        model: "gpt-5.6-sol",
        reasoningEffort: "low",
        latencyMode: "standard",
        sourceTurnId: null,
        sourceTurnVersion: null,
        updatedAt: null,
      });
    if (path.endsWith("/lineage")) return json({ ancestors: [], children: [], truncated: false });
    if (path.endsWith(`/files/${fileId}`)) {
      state.fileReads++;
      return json({
        id: fileId,
        workspaceId,
        filename: "fixture.svg",
        contentType: "image/svg+xml",
        sizeBytes: 140,
        createdAt: now,
      });
    }
    if (path.includes(`/files/${fileId}/`))
      return json({ url: `${baseUrl}/fixture.svg`, expiresAt: "2099-01-01T00:00:00.000Z" });
    if (path.endsWith("/models") || path.endsWith("/model-catalog")) return json({ models: [] });
    if (path.endsWith("/stream-capabilities"))
      return json(
        fakeCapabilities({
          sessionId,
          FileSystem: {
            available: false,
            readOnly: true,
            root: "/",
            pathSep: "/",
            treeMode: "lazy",
            reason: "backend_unsupported",
          },
          Git: { available: false, repos: [], reason: "backend_unsupported" },
        }),
      );
    if (path.endsWith("/machines"))
      return json({ machines: [], activeSandboxId: null, activeEpoch: 0 });
    if (path.endsWith("/capabilities")) return json({ items: [], installations: [] });
    if (path.endsWith("/connections")) return json({ connections: [] });
    if (path.endsWith("/integrations")) return json({ integrations: [] });
    if (path.endsWith("/editable-artifacts") || path.endsWith("/published-artifacts"))
      return json({ artifacts: [], nextCursor: null });
    if (path.endsWith("/connection-authorities")) return json({ authorities: [] });
    if (path.endsWith("/skills")) return json({ skills: [] });
    if (path.endsWith("/plugins")) return json({ plugins: [] });

    if (path.endsWith("/github/app"))
      return json({
        configured: false,
        status: "disabled",
        missing: [],
        installUrl: null,
        installations: [],
      });
    if (path.endsWith("/connections/github")) return json({ enabled: false, connection: null });
    if (path.endsWith("/feedback") || path.endsWith("/feedback/mine"))
      return json({ feedback: [], turns: [] });
    if (/\/(channels|variable-sets|rigs|machines|sandboxes|repositories)$/.test(path))
      return json([]);
    return json({ message: "Endpoint not provided by this fixture" }, 404);
  });
}
