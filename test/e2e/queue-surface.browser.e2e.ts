import AxeBuilder from "@axe-core/playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { freePort } from "@opengeni/testing/compose";
import { runCommand, startProcess, type StartedProcess } from "@opengeni/testing/process";
import {
  OMITTED_QUEUE_SOURCE_MARKER,
  QUEUE_VISIBILITY_PROBE_KINDS,
  queueBoundaryPrompt,
  queueBoundarySummary,
  queueFallbackPrompt,
  queueHarnessError,
  queueHarnessPrompt,
  queuePromptFingerprint,
  queuePromptVisibleIdentity,
  queueVisibilityProbePrompt,
  type QueueBoundaryCluster,
  type QueueBoundaryEdge,
  type QueueBoundaryMaximum,
  type QueueFallbackKind,
  type QueueHarnessErrorShape,
  type QueueVisibilityProbeKind,
} from "../../packages/react/demo/queue-fixtures";

const repoRoot = new URL("../..", import.meta.url).pathname;
const evidenceDir =
  process.env.OPENGENI_QUEUE_EVIDENCE_DIR ?? "/tmp/opengeni-queue-queue-evidence-grapheme";
const viewports = [
  { width: 320, height: 800 },
  { width: 360, height: 800 },
  { width: 375, height: 812 },
  { width: 768, height: 960 },
  { width: 1440, height: 1000 },
] as const;
const themes = ["dark", "light"] as const;

type BrowserMeasurement = {
  viewport: (typeof viewports)[number];
  theme: (typeof themes)[number];
  collapsedHeight: number;
  expandedListHeight: number;
  expandedListScrollHeight: number;
  disclosedHeight: number;
  disclosedScrollHeight: number;
  documentOverflow: number;
  backgroundColor: string;
  backgroundLightness: number | null;
  colorScheme: string;
  focusOrder: FocusMeasurement[];
  identityGeometry: QueueIdentityGeometry[];
  portalMenuGeometry: PortalMenuGeometry;
};

type FocusMeasurement = {
  name: string;
  centerX: number;
  centerY: number;
};

type QueueIdentityGeometry = {
  text: string;
  elementWidth: number;
  textWidth: number;
  intersectionWidth: number;
  intersectionHeight: number;
  fullyVisible: boolean;
  insideRow: boolean;
  insideViewport: boolean;
};

type PortalMenuGeometry = {
  itemCount: number;
  itemHeights: number[];
  itemWidths: number[];
  insideViewport: boolean;
};

type BrowserAccessibilityEvidence = {
  viewport: { width: number; height: number };
  queueSize: number;
  collapsed: {
    controlName: string;
    boundedDescription: string;
    fingerprintPresent: boolean;
    omittedMiddleSourcePresent: boolean;
  };
  expanded: {
    summaryCount: number;
    uniqueContentSummaryCount: number;
    distinctiveFingerprintCount: number;
    repeatedDescendantCount: number;
    firstSummary: string;
    lastSummary: string;
    omittedMiddleSourcePresent: boolean;
  };
  disclosed: {
    regionName: string;
    exactPromptPresent: boolean;
    omittedMiddleSourcePresent: boolean;
  };
};

type GraphemeBoundaryEvidence = {
  viewport: { width: number; height: number };
  maxCharacters: QueueBoundaryMaximum;
  edge: QueueBoundaryEdge;
  cluster: QueueBoundaryCluster;
  summary: string;
  codePointLength: number;
  chromeAccessibleSummary: string;
  exactDisclosure: boolean;
};

type TextPaintGeometry = {
  text: string;
  elementWidth: number;
  textWidth: number;
  textHeight: number;
  intersectionWidth: number;
  intersectionHeight: number;
  fullyVisible: boolean;
  insideRow: boolean | null;
  insideViewport: boolean;
};

type QueueVisibilityEvidence = {
  viewport: (typeof viewports)[number];
  theme: (typeof themes)[number];
  kind: QueueVisibilityProbeKind;
  usedFallback: boolean;
  collapsedSummary: string;
  collapsedVisual: string;
  collapsedGeometry: TextPaintGeometry;
  expandedSummary: string;
  expandedVisual: string;
  expandedGeometry: TextPaintGeometry;
  collapsedAccessibleDescription: string;
  expandedAccessibleName: string;
  exactDisclosure: boolean;
};

type ReflowGeometry = {
  text: string;
  left: number;
  right: number;
  width: number;
  height: number;
  scrollWidth: number;
  clientWidth: number;
  horizontalOverflow: number;
  visible: boolean;
  textInside: boolean;
  insideViewport: boolean;
  insideRow: boolean | null;
  insideList: boolean | null;
};

type TextResizeReflowEvidence = {
  viewport: { width: 320; height: 800 };
  rootFontSize: "32px";
  theme: (typeof themes)[number];
  collapsed: TextPaintGeometry;
  surfaceCollapsed: ReflowGeometry;
  listExpanded: ReflowGeometry;
  rowExpanded: ReflowGeometry;
  expanded: TextPaintGeometry;
  disclosureControl: ReflowGeometry;
  controls: ReflowGeometry[];
  menu: PortalMenuGeometry;
  full: ReflowGeometry;
  hideDisclosureControl: ReflowGeometry;
  exactDisclosure: boolean;
};

type QueueErrorSource = "queue" | "mutation";

type QueueErrorBoxGeometry = {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
  clientWidth: number;
  scrollWidth: number;
  clientHeight: number;
  scrollHeight: number;
  horizontalOverflow: number;
  verticalOverflow: number;
  insideViewport: boolean;
};

type QueueErrorGeometry = {
  alert: QueueErrorBoxGeometry;
  message: QueueErrorBoxGeometry;
  retry: QueueErrorBoxGeometry;
  surface: QueueErrorBoxGeometry;
  documentOverflow: number;
  messageTextInside: boolean;
  messageInsideAlert: boolean;
  retryInsideAlert: boolean;
  messageRetryOverlap: boolean;
  messageOverflowWrap: string;
  messageWhiteSpace: string;
  messageOverflowX: string;
  messageOverflowY: string;
  messageDirection: string;
  alertDirection: string;
};

type QueueErrorEvidence = {
  viewport: { width: 320; height: 800 };
  rootFontSize: "32px";
  theme: (typeof themes)[number];
  source: QueueErrorSource;
  shape: QueueHarnessErrorShape;
  direction: "ltr" | "rtl";
  collapsed: QueueErrorGeometry;
  expanded: QueueErrorGeometry;
  menu: PortalMenuGeometry;
  menuOpen: QueueErrorGeometry;
  keyboardScrollTop: number;
  axAlertPresent: boolean;
  axRegionPresent: boolean;
  axExactMessagePresent: boolean;
  refreshCount: number;
  clearMutationErrorCount: number;
};

describe("queue surface browser acceptance", () => {
  let browser: Browser | null = null;
  let chromeExecutablePath: string | undefined;
  let browserRelaunchCount = 0;
  let demo: StartedProcess;
  let baseUrl: string;
  const measurements: BrowserMeasurement[] = [];
  const graphemeBoundaryEvidence: GraphemeBoundaryEvidence[] = [];
  const visibilityEvidence: QueueVisibilityEvidence[] = [];
  const textResizeReflowEvidence: TextResizeReflowEvidence[] = [];
  const queueErrorEvidence: QueueErrorEvidence[] = [];
  let accessibilityEvidence: BrowserAccessibilityEvidence | null = null;

  async function launchChrome(): Promise<Browser> {
    return await chromium.launch(
      chromeExecutablePath ? { executablePath: chromeExecutablePath } : undefined,
    );
  }

  async function startDemo(): Promise<StartedProcess> {
    return await startProcess(
      [
        "bun",
        "run",
        "vite",
        "preview",
        "demo",
        "--host",
        "127.0.0.1",
        "--port",
        new URL(baseUrl).port,
        "--strictPort",
      ],
      {
        cwd: `${repoRoot}/packages/react`,
        ready: demoAnswers,
        timeoutMs: 45_000,
      },
    );
  }

  async function demoAnswers(): Promise<boolean> {
    const response = await fetch(`${baseUrl}/queue.html`, {
      signal: AbortSignal.timeout(2_000),
    }).catch(() => null);
    return response?.ok === true;
  }

  async function newBrowserContext(
    options?: Parameters<Browser["newContext"]>[0],
  ): Promise<Awaited<ReturnType<Browser["newContext"]>>> {
    if (!browser) throw new Error("Queue acceptance Chrome is not available");
    return await browser.newContext(options);
  }

  beforeAll(async () => {
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    await mkdir(evidenceDir, { recursive: true });
    try {
      const build = await runCommand(["bun", "run", "vite", "build", "demo"], {
        cwd: `${repoRoot}/packages/react`,
        timeoutMs: 60_000,
      });
      if (build.exitCode !== 0) {
        throw new Error(`Queue demo build failed:\n${build.stdout}\n${build.stderr}`);
      }
      const configuredChromium = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
      const sandboxChromium = "/usr/local/bin/chromium";
      chromeExecutablePath =
        configuredChromium ?? (existsSync(sandboxChromium) ? sandboxChromium : undefined);
      browser = await launchChrome();
      demo = await startDemo();
    } catch (error) {
      await Promise.allSettled([demo?.stop(), browser?.close()]);
      throw error;
    }
  }, 90_000);

  /**
   * One shared Chrome serves every test in this file, so a Chrome that dies
   * mid-run used to take the whole file with it: the test that was driving it
   * failed on a timeout (its Playwright call never returns), and every later
   * test then failed with `Target page, context or browser has been closed`.
   * That cascade destroys the acceptance evidence of every remaining test and
   * buries the one real failure. Killing Chrome mid-run reproduces exactly that
   * pair of symptoms.
   *
   * Replacing a provably dead Chrome at a TEST BOUNDARY softens nothing. The
   * test that was driving the dead Chrome still fails, so a crash caused by the
   * surface under test stays visible, and every later test still proves its own
   * guarantee against a live Chrome instead of reporting a meaningless
   * closed-browser error. Replacements are counted into the written evidence, so
   * a crash is never silent.
   *
   * The repair deliberately happens only here and never inside a test helper: a
   * Bun test that exceeds its timeout is abandoned, not cancelled, and keeps
   * running concurrently with the tests that follow it. A repair reachable from
   * that abandoned test could swap the shared Chrome out from under a live one.
   *
   * A Bun test that times out also takes the demo server with it, because Bun
   * kills the processes the file started. A server that no longer answers is
   * started again here for the same reason. It is asked, and Chrome looked at
   * after that: the exit of a process killed a moment ago is not known yet.
   */
  beforeEach(async () => {
    if (!(await demoAnswers())) {
      await demo.stop();
      demo = await startDemo();
    }
    if (browser?.isConnected()) return;
    browserRelaunchCount += 1;
    const dead = browser;
    browser = null;
    // Never await the dead handle: `close()` can wait on a connection that a
    // killed Chrome will never answer, and the process is already gone.
    void dead?.close().catch(() => undefined);
    browser = await launchChrome();
  }, 60_000);

  afterAll(async () => {
    await writeFile(
      `${evidenceDir}/measurements.json`,
      `${JSON.stringify({ measurements, browserRelaunchCount }, null, 2)}\n`,
    );
    if (accessibilityEvidence) {
      await writeFile(
        `${evidenceDir}/accessibility.json`,
        `${JSON.stringify(accessibilityEvidence, null, 2)}\n`,
      );
    }
    await writeFile(
      `${evidenceDir}/grapheme-boundaries.json`,
      `${JSON.stringify({ cases: graphemeBoundaryEvidence }, null, 2)}\n`,
    );
    await writeFile(
      `${evidenceDir}/painted-fallbacks.json`,
      `${JSON.stringify({ cases: visibilityEvidence }, null, 2)}\n`,
    );
    await writeFile(
      `${evidenceDir}/text-resize-reflow.json`,
      `${JSON.stringify({ cases: textResizeReflowEvidence }, null, 2)}\n`,
    );
    await writeFile(
      `${evidenceDir}/queue-errors.json`,
      `${JSON.stringify({ cases: queueErrorEvidence }, null, 2)}\n`,
    );
    await Promise.allSettled([demo?.stop(), browser?.close()]);
  }, 60_000);

  test("large prompts and 100 rows stay bounded across the viewport and theme matrix", async () => {
    for (const viewport of viewports) {
      for (const theme of themes) {
        const context = await newBrowserContext({
          viewport,
          hasTouch: viewport.width <= 768,
          isMobile: viewport.width <= 375,
        });
        const page = await context.newPage();
        const diagnostics = observePageFailures(page);
        await page.goto(`${baseUrl}/queue.html?count=100&theme=${theme}`, {
          waitUntil: "networkidle",
        });
        const surface = page.getByTestId("queue-surface");
        await surface.waitFor();

        const collapsed = await pageMetrics(page);
        expect(collapsed.documentOverflow).toBeLessThanOrEqual(1);
        expect(collapsed.surfaceHeight).toBeLessThanOrEqual(48);
        expect(collapsed.collapsedPreviewCharacters).toBeLessThanOrEqual(180);
        expect(collapsed.colorScheme).toBe(theme);
        expect(collapsed.backgroundLightness).not.toBeNull();
        if (theme === "light") {
          expect(collapsed.backgroundLightness ?? 0).toBeGreaterThan(0.9);
        } else {
          // The polished-black dark canvas (#141414) sits well below OKLab L 0.35.
          expect(collapsed.backgroundLightness ?? 1).toBeLessThan(0.35);
        }
        const collapsedTree = await chromeAccessibilityTree(page);
        const collapsedControl = collapsedTree.find(
          (node) =>
            !node.ignored && node.role === "button" && node.name === "100\u00a0queued prompts",
        );
        expect(collapsedControl?.description).toContain(queuePromptFingerprint(0));
        expect(exposedTreeIncludes(collapsedTree, OMITTED_QUEUE_SOURCE_MARKER)).toBe(false);
        expect(exposedNodesContaining(collapsedTree, queuePromptFingerprint(0))).toHaveLength(1);
        await capture(page, viewport.width, theme, "collapsed");

        const toggle = page.getByRole("button", { name: "100 queued prompts" });
        await toggle.focus();
        await page.keyboard.press("Enter");
        const list = page.getByTestId("queue-list");
        await list.waitFor();
        expect(await list.getAttribute("aria-label")).toBe("Queued prompts");
        expect(await page.locator("[data-queue-turn-id]").count()).toBe(100);
        expect(await page.locator('[data-testid^="queue-prompt-full-"]').count()).toBe(0);

        const expanded = await pageMetrics(page);
        expect(expanded.documentOverflow).toBeLessThanOrEqual(1);
        expect(expanded.listHeight).toBeLessThanOrEqual(
          Math.min(480, Math.round(viewport.height * 0.6)) + 2,
        );
        expect(expanded.listScrollHeight).toBeGreaterThan(expanded.listHeight);
        expect(expanded.maxPreviewHeight).toBeLessThanOrEqual(61);
        expect(expanded.maxRowHeight).toBeLessThanOrEqual(viewport.width <= 375 ? 194 : 160);

        const expandedTree = await chromeAccessibilityTree(page);
        const summaryNodes = queueSummaryNodes(expandedTree);
        const contentSummaries = summaryNodes.map((node) =>
          node.name.replace(/^Queued prompt \d+\ssummary: /, ""),
        );
        expect(summaryNodes).toHaveLength(100);
        expect(new Set(contentSummaries).size).toBe(100);
        expect(exposedTreeIncludes(expandedTree, OMITTED_QUEUE_SOURCE_MARKER)).toBe(false);
        for (let index = 0; index < summaryNodes.length; index += 1) {
          expect(summaryNodes[index]?.name).toContain(queuePromptFingerprint(index));
          expect(
            unignoredDescendants(expandedTree, summaryNodes[index]?.nodeId ?? ""),
          ).toHaveLength(0);
          expect(exposedNodesContaining(expandedTree, queuePromptFingerprint(index))).toHaveLength(
            1,
          );
        }

        const identityGeometry = await queueIdentityGeometry(page, 2);
        expect(identityGeometry).toHaveLength(2);
        expect(new Set(identityGeometry.map((identity) => identity.text)).size).toBe(2);
        for (let index = 0; index < identityGeometry.length; index += 1) {
          const identity = identityGeometry[index];
          expect(identity?.text).toBe(queuePromptVisibleIdentity(index));
          expect(identity?.elementWidth ?? 0).toBeGreaterThan(0);
          expect(identity?.textWidth ?? 0).toBeGreaterThan(0);
          expect(identity?.intersectionWidth ?? 0).toBeGreaterThan(0);
          expect(identity?.intersectionHeight ?? 0).toBeGreaterThan(0);
          expect(identity?.fullyVisible).toBe(true);
          expect(identity?.insideRow).toBe(true);
          expect(identity?.insideViewport).toBe(true);
        }

        const focusOrder = await sequentialQueueFocusOrder(page);
        expect(focusOrder.map((item) => item.name)).toEqual([
          "Reorder queued prompt 1",
          "Show full content for queued prompt 1",
          "Steer queued prompt 1",
          "Delete queued prompt 1",
          "More actions for queued prompt 1",
          "Reorder queued prompt 2",
        ]);
        assertCoherentFocusGeometry(focusOrder, viewport.width);

        if (viewport.width <= 768) {
          for (const height of expanded.coarseControlHeights) {
            expect(height).toBeGreaterThanOrEqual(43);
          }
        }

        await page
          .getByRole("button", { name: "More actions for queued prompt 1", exact: true })
          .click();
        const portalMenuGeometry = await measurePortalMenu(page, 1);
        expect(portalMenuGeometry.itemCount).toBe(5);
        expect(portalMenuGeometry.insideViewport).toBe(true);
        expect(portalMenuGeometry.itemWidths.every((width) => width > 0)).toBe(true);
        if (viewport.width <= 768) {
          expect(portalMenuGeometry.itemHeights.every((height) => height >= 43)).toBe(true);
        }
        if (viewport.width === 320 && theme === "light") {
          await page.screenshot({
            path: `${evidenceDir}/after-320-light-menu.png`,
            animations: "disabled",
          });
        }
        await page.keyboard.press("Escape");
        await capture(page, viewport.width, theme, "expanded");

        const disclosure = page.getByRole("button", {
          name: "Show full content for queued prompt 1",
          exact: true,
        });
        await disclosure.focus();
        await page.keyboard.press("Enter");
        expect(
          await page
            .getByRole("button", {
              name: "Hide full content for queued prompt 1",
              exact: true,
            })
            .getAttribute("aria-expanded"),
        ).toBe("true");
        const full = page.getByRole("region", {
          name: "Full content for queued prompt 1",
          exact: true,
        });
        expect(await full.textContent()).toBe(queueHarnessPrompt(0));

        const disclosed = await pageMetrics(page);
        expect(disclosed.documentOverflow).toBeLessThanOrEqual(1);
        expect(disclosed.fullHeight).toBeLessThanOrEqual(258);
        expect(disclosed.fullScrollHeight).toBeGreaterThan(disclosed.fullHeight);
        expect(disclosed.fullOverflow).toBeLessThanOrEqual(1);
        await page.keyboard.press("Tab");
        expect(await full.evaluate((element) => document.activeElement === element)).toBe(true);
        await capture(page, viewport.width, theme, "disclosed");

        await refreshQueue(page);
        await page.getByRole("button", { name: "101 queued prompts" }).waitFor();
        const refreshed = await pageMetrics(page);
        expect(refreshed.documentOverflow).toBeLessThanOrEqual(1);
        expect(refreshed.listHeight).toBeLessThanOrEqual(
          Math.min(480, Math.round(viewport.height * 0.6)) + 2,
        );
        expect(await full.textContent()).toBe(queueHarnessPrompt(0));

        if (viewport.width === 360 || viewport.width === 1440) {
          const report = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
          expect(report.violations).toEqual([]);
        }
        expect(diagnostics).toEqual([]);
        measurements.push({
          viewport,
          theme,
          collapsedHeight: collapsed.surfaceHeight,
          expandedListHeight: expanded.listHeight,
          expandedListScrollHeight: expanded.listScrollHeight,
          disclosedHeight: disclosed.fullHeight,
          disclosedScrollHeight: disclosed.fullScrollHeight,
          documentOverflow: disclosed.documentOverflow,
          backgroundColor: collapsed.backgroundColor,
          backgroundLightness: collapsed.backgroundLightness,
          colorScheme: collapsed.colorScheme,
          focusOrder,
          identityGeometry,
          portalMenuGeometry,
        });
        await context.close();
      }
    }
  }, 120_000);

  test("dragging and read-only disclosure cannot escape the viewport", async () => {
    const context = await newBrowserContext({ viewport: { width: 375, height: 812 } });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/queue.html?count=2&theme=dark`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "2 queued prompts" }).click();
    const handle = page.getByRole("button", { name: "Reorder queued prompt 1" });
    const box = await handle.boundingBox();
    expect(box).not.toBeNull();
    if (!box) throw new Error("queue drag handle has no layout box");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height + 24, { steps: 4 });
    const overlay = page.getByTestId("queue-drag-overlay");
    await overlay.waitFor();
    const overlayBox = await overlay.boundingBox();
    expect(overlayBox).not.toBeNull();
    expect(overlayBox?.height ?? Infinity).toBeLessThanOrEqual(82);
    expect(overlayBox?.width ?? Infinity).toBeLessThanOrEqual(343);
    await page.mouse.up();
    expect((await pageMetrics(page)).documentOverflow).toBeLessThanOrEqual(1);
    await context.close();

    const readOnlyContext = await newBrowserContext({ viewport: { width: 768, height: 960 } });
    const readOnlyPage = await readOnlyContext.newPage();
    await readOnlyPage.goto(`${baseUrl}/queue.html?count=1&theme=light&readOnly=1`, {
      waitUntil: "networkidle",
    });
    await readOnlyPage.getByRole("button", { name: /1\squeued prompt Read-only/ }).click();
    expect(await readOnlyPage.getByRole("button", { name: /^Steer queued prompt/ }).count()).toBe(
      0,
    );
    await readOnlyPage
      .getByRole("button", { name: "Show full content for queued prompt 1", exact: true })
      .click();
    expect(
      await readOnlyPage
        .getByRole("region", { name: "Full content for queued prompt 1", exact: true })
        .textContent(),
    ).toBe(queueHarnessPrompt(0));
    expect((await pageMetrics(readOnlyPage)).documentOverflow).toBeLessThanOrEqual(1);
    await readOnlyContext.close();
  }, 30_000);

  test("portaled actions retain a 44px coarse-pointer target at every acceptance width", async () => {
    for (const viewport of viewports) {
      const context = await newBrowserContext({ viewport, hasTouch: true });
      try {
        const page = await context.newPage();
        const diagnostics = observePageFailures(page);
        await page.goto(`${baseUrl}/queue.html?count=2&theme=light`, {
          waitUntil: "networkidle",
        });
        await page.getByRole("button", { name: "2 queued prompts", exact: true }).click();
        await page
          .getByRole("button", { name: "More actions for queued prompt 1", exact: true })
          .click();
        const geometry = await measurePortalMenu(page, 1);
        expect(geometry.itemCount).toBe(5);
        expect(geometry.itemHeights.every((height) => height >= 43)).toBe(true);
        expect(geometry.itemWidths.every((width) => width > 0)).toBe(true);
        expect(geometry.insideViewport).toBe(true);
        expect(diagnostics).toEqual([]);
      } finally {
        await context.close();
      }
    }
  }, 30_000);

  test("Chrome exposes one useful bounded summary per duplicate-prefix prompt", async () => {
    const viewport = { width: 320, height: 800 };
    const context = await newBrowserContext({ viewport, hasTouch: true, isMobile: true });
    // This test has hung in CI with nothing to show where. Bun's own timeout
    // names only the test, so name the step just before it.
    let step = "opening the page";
    const stuck = setTimeout(() => console.error(`Still ${step} after 25 s`), 25_000);
    try {
      const page = await context.newPage();
      const diagnostics = observePageFailures(page);
      await page.goto(`${baseUrl}/queue.html?count=100&theme=light`, {
        waitUntil: "networkidle",
      });

      step = "reading the collapsed tree";
      const collapsedTree = await chromeAccessibilityTree(page);
      const collapsedControl = collapsedTree.find(
        (node) =>
          !node.ignored && node.role === "button" && node.name === "100\u00a0queued prompts",
      );
      expect(collapsedControl).toBeDefined();
      expect(collapsedControl?.description).toMatch(/^# Production migration/);
      expect(collapsedControl?.description).toContain(queuePromptFingerprint(0));
      expect(Array.from(collapsedControl?.description ?? "").length).toBeLessThanOrEqual(180);
      expect(exposedNodesContaining(collapsedTree, queuePromptFingerprint(0))).toHaveLength(1);
      expect(exposedTreeIncludes(collapsedTree, OMITTED_QUEUE_SOURCE_MARKER)).toBe(false);

      step = "expanding the queue";
      await page.getByRole("button", { name: "100 queued prompts", exact: true }).click();
      step = "reading the expanded tree";
      const expandedTree = await chromeAccessibilityTree(page);
      const summaryNodes = queueSummaryNodes(expandedTree);
      const contentSummaries = summaryNodes.map((node) =>
        node.name.replace(/^Queued prompt \d+\ssummary: /, ""),
      );
      expect(summaryNodes).toHaveLength(100);
      expect(new Set(contentSummaries).size).toBe(100);
      for (let index = 0; index < summaryNodes.length; index += 1) {
        expect(summaryNodes[index]?.name).toContain(queuePromptFingerprint(index));
        expect(Array.from(contentSummaries[index] ?? "").length).toBeLessThanOrEqual(360);
        expect(unignoredDescendants(expandedTree, summaryNodes[index]?.nodeId ?? "")).toHaveLength(
          0,
        );
        expect(exposedNodesContaining(expandedTree, queuePromptFingerprint(index))).toHaveLength(1);
      }
      expect(exposedTreeIncludes(expandedTree, OMITTED_QUEUE_SOURCE_MARKER)).toBe(false);
      expect(
        expandedTree.some(
          (node) =>
            !node.ignored &&
            node.role === "region" &&
            node.name === "Full content for queued prompt 1",
        ),
      ).toBe(false);

      step = "showing the full prompt";
      await page
        .getByRole("button", {
          name: "Show full content for queued prompt 1",
          exact: true,
        })
        .click();
      const exactPrompt = queueHarnessPrompt(0);
      step = "reading the disclosed tree";
      const disclosedTree = await chromeAccessibilityTree(page);
      const disclosedRegion = disclosedTree.find(
        (node) =>
          !node.ignored &&
          node.role === "region" &&
          node.name === "Full content for queued prompt 1",
      );
      expect(disclosedRegion).toBeDefined();
      expect(disclosedTree.some((node) => !node.ignored && node.name === exactPrompt)).toBe(true);
      expect(exposedTreeIncludes(disclosedTree, OMITTED_QUEUE_SOURCE_MARKER)).toBe(true);
      expect((await pageMetrics(page)).documentOverflow).toBeLessThanOrEqual(1);
      expect(diagnostics).toEqual([]);

      accessibilityEvidence = {
        viewport,
        queueSize: summaryNodes.length,
        collapsed: {
          controlName: collapsedControl?.name ?? "",
          boundedDescription: collapsedControl?.description ?? "",
          fingerprintPresent:
            collapsedControl?.description.includes(queuePromptFingerprint(0)) ?? false,
          omittedMiddleSourcePresent: exposedTreeIncludes(
            collapsedTree,
            OMITTED_QUEUE_SOURCE_MARKER,
          ),
        },
        expanded: {
          summaryCount: summaryNodes.length,
          uniqueContentSummaryCount: new Set(contentSummaries).size,
          distinctiveFingerprintCount: summaryNodes.filter((node, index) =>
            node.name.includes(queuePromptFingerprint(index)),
          ).length,
          repeatedDescendantCount: summaryNodes.reduce(
            (count, node) => count + unignoredDescendants(expandedTree, node.nodeId).length,
            0,
          ),
          firstSummary: summaryNodes[0]?.name ?? "",
          lastSummary: summaryNodes.at(-1)?.name ?? "",
          omittedMiddleSourcePresent: exposedTreeIncludes(
            expandedTree,
            OMITTED_QUEUE_SOURCE_MARKER,
          ),
        },
        disclosed: {
          regionName: disclosedRegion?.name ?? "",
          exactPromptPresent: disclosedTree.some(
            (node) => !node.ignored && node.name === exactPrompt,
          ),
          omittedMiddleSourcePresent: exposedTreeIncludes(
            disclosedTree,
            OMITTED_QUEUE_SOURCE_MARKER,
          ),
        },
      };
      step = "taking the screenshot";
      await capture(page, viewport.width, "light", "disclosed");
      step = "closing the page";
    } finally {
      await context.close();
      clearTimeout(stuck);
    }
  }, 30_000);

  test("Chrome exposes bounded fallback references and exact source disclosure", async () => {
    const fallbackKinds = [
      "whitespace",
      "combining",
      "zwj",
    ] as const satisfies readonly QueueFallbackKind[];
    const context = await newBrowserContext({
      viewport: { width: 320, height: 800 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      const page = await context.newPage();
      const diagnostics = observePageFailures(page);
      for (const fallback of fallbackKinds) {
        await page.goto(`${baseUrl}/queue.html?count=1&theme=light&fallback=${fallback}`, {
          waitUntil: "networkidle",
        });
        const collapsedVisual =
          (await page.getByTestId("queue-collapsed-preview").textContent()) ?? "";
        expect(collapsedVisual).toMatch(/^Omitted · [0-9A-F]{8}$/);
        expect(Array.from(collapsedVisual).length).toBeLessThanOrEqual(180);
        expect(isWellFormedUnicode(collapsedVisual)).toBe(true);
        const collapsedTree = await chromeAccessibilityTree(page);
        const collapsedControl = collapsedTree.find(
          (node) => !node.ignored && node.role === "button" && node.name === "1\u00a0queued prompt",
        );
        const collapsedSummary = collapsedControl?.description ?? "";
        expect(collapsedSummary).toMatch(/^Content omitted at safe boundary · ref [0-9A-F]{8}$/);
        expect(collapsedSummary.endsWith(collapsedVisual.replace("Omitted · ", ""))).toBe(true);

        await page.getByRole("button", { name: "1 queued prompt", exact: true }).click();
        const preview = page.getByTestId("queue-prompt-preview-1");
        const expandedSummary = ((await preview.getAttribute("aria-label")) ?? "").replace(
          /^Queued prompt 1\ssummary: /,
          "",
        );
        expect(expandedSummary).toBe(collapsedSummary);
        expect(await page.getByTestId("queue-prompt-start-1").textContent()).toBe(collapsedVisual);
        expect(await page.getByTestId("queue-prompt-identity-1").count()).toBe(0);
        const expandedTree = await chromeAccessibilityTree(page);
        const summaryNode = queueSummaryNodes(expandedTree)[0];
        expect(summaryNode?.name).toBe(`Queued prompt 1\u00a0summary: ${collapsedSummary}`);
        expect(unignoredDescendants(expandedTree, summaryNode?.nodeId ?? "")).toHaveLength(0);

        if (fallback === "zwj") {
          await page.screenshot({
            path: `${evidenceDir}/after-320-light-safe-boundary.png`,
            animations: "disabled",
          });
        }

        await page
          .getByRole("button", {
            name: "Show full content for queued prompt 1",
            exact: true,
          })
          .click();
        expect(
          await page
            .getByRole("region", {
              name: "Full content for queued prompt 1",
              exact: true,
            })
            .textContent(),
        ).toBe(queueFallbackPrompt(fallback));
        await page.evaluate(() => document.fonts.ready);
        expect((await pageMetrics(page)).documentOverflow).toBeLessThanOrEqual(1);
      }
      expect(diagnostics).toEqual([]);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("styled Chrome paints bounded identities for non-rendering prompt code points", async () => {
    for (const viewport of viewports) {
      const context = await newBrowserContext({
        viewport,
        hasTouch: viewport.width <= 768,
        isMobile: viewport.width <= 375,
      });
      try {
        const page = await context.newPage();
        const diagnostics = observePageFailures(page);
        for (const theme of themes) {
          for (const kind of QUEUE_VISIBILITY_PROBE_KINDS) {
            const exactPrompt = queueVisibilityProbePrompt(kind);
            const usedFallback = kind !== "mixed-visible";
            await page.goto(`${baseUrl}/queue.html?count=1&theme=${theme}&visibility=${kind}`, {
              waitUntil: "networkidle",
            });

            const collapsedVisual =
              (await page.getByTestId("queue-collapsed-preview").textContent()) ?? "";
            const collapsedTree = await chromeAccessibilityTree(page);
            const collapsedControl = collapsedTree.find(
              (node) =>
                !node.ignored && node.role === "button" && node.name === "1\u00a0queued prompt",
            );
            const collapsedSummary = collapsedControl?.description ?? "";
            if (usedFallback) {
              expect(collapsedSummary).toMatch(
                /^Content omitted at safe boundary · ref [0-9A-F]{8}$/,
              );
              expect(collapsedSummary).not.toContain(exactPrompt);
              expect(collapsedVisual).toMatch(/^Omitted · [0-9A-F]{8}$/);
              expect(collapsedSummary.endsWith(collapsedVisual.replace("Omitted · ", ""))).toBe(
                true,
              );
            } else {
              expect(collapsedSummary).toBe(exactPrompt);
              expect(collapsedSummary).toContain("Visible identity 😀");
              expect(collapsedVisual).toBe(exactPrompt);
            }
            expect(Array.from(collapsedSummary).length).toBeLessThanOrEqual(180);
            expect(isWellFormedUnicode(collapsedSummary)).toBe(true);
            const collapsedGeometry = await textPaintGeometry(page, "queue-collapsed-preview");
            expect(collapsedGeometry.textWidth).toBeGreaterThan(0);
            expect(collapsedGeometry.intersectionWidth).toBeGreaterThan(0);
            expect(collapsedGeometry.intersectionHeight).toBeGreaterThan(0);
            expect(collapsedGeometry.fullyVisible).toBe(true);
            expect(collapsedGeometry.insideViewport).toBe(true);

            if (usedFallback) {
              expect(collapsedControl?.description).toBe(collapsedSummary);
            } else {
              expect(collapsedControl?.description).toContain("Visible identity 😀");
            }
            expect(await page.locator('[data-testid^="queue-prompt-full-"]').count()).toBe(0);

            const captureFallbackScreenshots =
              viewport.width === 320 && theme === "light" && kind === "short-zwj";
            if (captureFallbackScreenshots) {
              await page.screenshot({
                path: `${evidenceDir}/after-320-light-default-ignorable-fallback-collapsed.png`,
                animations: "disabled",
              });
            }

            await page.getByRole("button", { name: "1 queued prompt", exact: true }).click();
            const preview = page.getByTestId("queue-prompt-preview-1");
            const expandedSummary = ((await preview.getAttribute("aria-label")) ?? "").replace(
              /^Queued prompt 1\ssummary: /,
              "",
            );
            expect(expandedSummary).toBe(collapsedSummary);
            const expandedStart =
              (await page.getByTestId("queue-prompt-start-1").textContent()) ?? "";
            expect(expandedStart).toBe(collapsedVisual);
            const expandedGeometry = await textPaintGeometry(page, "queue-prompt-start-1");
            expect(expandedGeometry.textWidth).toBeGreaterThan(0);
            expect(expandedGeometry.intersectionWidth).toBeGreaterThan(0);
            expect(expandedGeometry.intersectionHeight).toBeGreaterThan(0);
            expect(expandedGeometry.fullyVisible).toBe(true);
            expect(expandedGeometry.insideRow).toBe(true);
            expect(expandedGeometry.insideViewport).toBe(true);

            const expandedTree = await chromeAccessibilityTree(page);
            const summaryNode = queueSummaryNodes(expandedTree)[0];
            if (usedFallback) {
              expect(summaryNode?.name).toBe(`Queued prompt 1\u00a0summary: ${collapsedSummary}`);
            } else {
              expect(summaryNode?.name).toContain("Visible identity 😀");
            }
            expect(unignoredDescendants(expandedTree, summaryNode?.nodeId ?? "")).toHaveLength(0);

            if (captureFallbackScreenshots) {
              await page.screenshot({
                path: `${evidenceDir}/after-320-light-default-ignorable-fallback-expanded.png`,
                animations: "disabled",
              });
            }

            await page
              .getByRole("button", {
                name: "Show full content for queued prompt 1",
                exact: true,
              })
              .click();
            const disclosedPrompt =
              (await page
                .getByRole("region", {
                  name: "Full content for queued prompt 1",
                  exact: true,
                })
                .textContent()) ?? "";
            expect(disclosedPrompt).toBe(exactPrompt);
            expect((await pageMetrics(page)).documentOverflow).toBeLessThanOrEqual(1);

            visibilityEvidence.push({
              viewport,
              theme,
              kind,
              usedFallback,
              collapsedSummary,
              collapsedVisual,
              collapsedGeometry,
              expandedSummary,
              expandedVisual: expandedStart,
              expandedGeometry,
              collapsedAccessibleDescription: collapsedControl?.description ?? "",
              expandedAccessibleName: summaryNode?.name ?? "",
              exactDisclosure: disclosedPrompt === exactPrompt,
            });
          }
        }
        expect(diagnostics).toEqual([]);
      } finally {
        await context.close();
      }
    }
  }, 180_000);

  test("320px mobile queue reflows at 200% root text in both themes", async () => {
    const viewport = { width: 320, height: 800 } as const;
    const context = await newBrowserContext({ viewport, hasTouch: true, isMobile: true });
    try {
      const page = await context.newPage();
      const diagnostics = observePageFailures(page);
      for (const theme of themes) {
        await page.goto(`${baseUrl}/queue.html?count=1&theme=${theme}&visibility=short-zwj`, {
          waitUntil: "networkidle",
        });
        await page.addStyleTag({ content: ":root { font-size: 32px !important; }" });
        await page.evaluate(() => document.fonts.ready);

        const collapsed = await textPaintGeometry(page, "queue-collapsed-preview");
        expect(collapsed.text).toMatch(/^Omitted · [0-9A-F]{8}$/);
        expect(collapsed.elementWidth).toBeGreaterThan(0);
        expect(collapsed.textWidth).toBeGreaterThan(0);
        expect(collapsed.intersectionWidth).toBeGreaterThan(0);
        expect(collapsed.intersectionHeight).toBeGreaterThan(0);
        expect(collapsed.fullyVisible).toBe(true);
        expect(collapsed.insideViewport).toBe(true);
        const surfaceCollapsed = await reflowGeometry(page.getByTestId("queue-surface"));
        expect(surfaceCollapsed.horizontalOverflow).toBeLessThanOrEqual(1);
        expect(surfaceCollapsed.insideViewport).toBe(true);
        expect((await pageMetrics(page)).documentOverflow).toBeLessThanOrEqual(1);
        const collapsedTree = await chromeAccessibilityTree(page);
        const collapsedControl = collapsedTree.find(
          (node) => !node.ignored && node.role === "button" && node.name === "1\u00a0queued prompt",
        );
        expect(collapsedControl?.description).toMatch(
          /^Content omitted at safe boundary · ref [0-9A-F]{8}$/,
        );
        await page.screenshot({
          path: `${evidenceDir}/after-320-${theme}-text-resize-collapsed.png`,
          animations: "disabled",
        });

        await page.getByRole("button", { name: "1 queued prompt", exact: true }).click();
        const expanded = await textPaintGeometry(page, "queue-prompt-start-1");
        expect(expanded.text).toBe(collapsed.text);
        expect(expanded.elementWidth).toBeGreaterThan(0);
        expect(expanded.textWidth).toBeGreaterThan(0);
        expect(expanded.intersectionWidth).toBeGreaterThan(0);
        expect(expanded.fullyVisible).toBe(true);
        expect(expanded.insideRow).toBe(true);
        expect(expanded.insideViewport).toBe(true);

        const listExpanded = await reflowGeometry(page.getByTestId("queue-list"));
        const rowExpanded = await reflowGeometry(page.locator("[data-queue-turn-id]").first());
        expect(listExpanded.horizontalOverflow).toBeLessThanOrEqual(1);
        expect(rowExpanded.horizontalOverflow).toBeLessThanOrEqual(1);
        expect(listExpanded.insideViewport).toBe(true);
        expect(rowExpanded.insideViewport).toBe(true);

        const disclosure = page.getByRole("button", {
          name: "Show full content for queued prompt 1",
          exact: true,
        });
        await disclosure.scrollIntoViewIfNeeded();
        const disclosureControl = await reflowGeometry(disclosure);
        expect(disclosureControl.width).toBeGreaterThan(0);
        expect(disclosureControl.textInside).toBe(true);
        expect(disclosureControl.insideRow).toBe(true);
        expect(disclosureControl.insideViewport).toBe(true);

        const controlLocators = [
          page.getByRole("button", { name: "Reorder queued prompt 1", exact: true }),
          page.getByRole("button", { name: "Steer queued prompt 1", exact: true }),
          page.getByRole("button", { name: "Delete queued prompt 1", exact: true }),
          page.getByRole("button", { name: "More actions for queued prompt 1", exact: true }),
        ];
        const controls: ReflowGeometry[] = [];
        for (const control of controlLocators) {
          await control.scrollIntoViewIfNeeded();
          const geometry = await reflowGeometry(control);
          expect(geometry.width).toBeGreaterThanOrEqual(43);
          expect(geometry.height).toBeGreaterThanOrEqual(43);
          expect(geometry.insideRow).toBe(true);
          expect(geometry.insideViewport).toBe(true);
          controls.push(geometry);
        }

        await page
          .getByRole("button", { name: "More actions for queued prompt 1", exact: true })
          .click();
        const menu = await measurePortalMenu(page, 1);
        expect(menu.itemCount).toBe(5);
        expect(menu.insideViewport).toBe(true);
        expect(menu.itemWidths.every((width) => width > 0 && width <= viewport.width)).toBe(true);
        expect(menu.itemHeights.every((height) => height >= 43)).toBe(true);
        await page.screenshot({
          path: `${evidenceDir}/after-320-${theme}-text-resize-menu.png`,
          animations: "disabled",
        });
        await page.keyboard.press("Escape");
        await page.screenshot({
          path: `${evidenceDir}/after-320-${theme}-text-resize-expanded.png`,
          animations: "disabled",
        });

        await disclosure.scrollIntoViewIfNeeded();
        await disclosure.click();
        const fullLocator = page.getByRole("region", {
          name: "Full content for queued prompt 1",
          exact: true,
        });
        await fullLocator.scrollIntoViewIfNeeded();
        const full = await reflowGeometry(fullLocator);
        const exactPrompt = queueVisibilityProbePrompt("short-zwj");
        expect(await fullLocator.textContent()).toBe(exactPrompt);
        expect(full.width).toBeGreaterThan(0);
        expect(full.horizontalOverflow).toBeLessThanOrEqual(1);
        expect(full.insideRow).toBe(true);
        expect(full.insideViewport).toBe(true);
        const hideDisclosure = page.getByRole("button", {
          name: "Hide full content for queued prompt 1",
          exact: true,
        });
        await hideDisclosure.scrollIntoViewIfNeeded();
        const hideDisclosureControl = await reflowGeometry(hideDisclosure);
        expect(hideDisclosureControl.textInside).toBe(true);
        expect(hideDisclosureControl.insideRow).toBe(true);
        expect(hideDisclosureControl.insideViewport).toBe(true);
        expect((await pageMetrics(page)).documentOverflow).toBeLessThanOrEqual(1);
        const disclosedTree = await chromeAccessibilityTree(page);
        expect(
          disclosedTree.some(
            (node) =>
              !node.ignored &&
              node.role === "region" &&
              node.name === "Full content for queued prompt 1",
          ),
        ).toBe(true);
        await page.screenshot({
          path: `${evidenceDir}/after-320-${theme}-text-resize-disclosed.png`,
          animations: "disabled",
        });

        textResizeReflowEvidence.push({
          viewport,
          rootFontSize: "32px",
          theme,
          collapsed,
          surfaceCollapsed,
          listExpanded,
          rowExpanded,
          expanded,
          disclosureControl,
          controls,
          menu,
          full,
          hideDisclosureControl,
          exactDisclosure: (await fullLocator.textContent()) === exactPrompt,
        });
      }
      expect(diagnostics).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);

  test("queue action menus scroll within a short viewport and retain keyboard access at 200% text", async () => {
    const viewport = { width: 320, height: 480 };
    const context = await newBrowserContext({ viewport, hasTouch: true, isMobile: true });
    try {
      const page = await context.newPage();
      const diagnostics = observePageFailures(page);
      for (const theme of themes) {
        await page.goto(`${baseUrl}/queue.html?count=3&theme=${theme}&visibility=short-zwj`, {
          waitUntil: "networkidle",
        });
        await page.addStyleTag({ content: ":root { font-size: 32px !important; }" });
        await page.evaluate(() => document.fonts.ready);
        await page.getByRole("button", { name: "3 queued prompts", exact: true }).click();
        const trigger = page.getByRole("button", {
          name: "More actions for queued prompt 1",
          exact: true,
        });
        await trigger.focus();
        await page.keyboard.press("Enter");

        const menu = page.getByTestId("queue-actions-menu-1");
        const geometry = await measurePortalMenu(page, 1);
        expect(geometry.itemCount).toBe(5);
        expect(geometry.insideViewport).toBe(true);
        expect(geometry.itemWidths.every((width) => width > 0 && width <= viewport.width)).toBe(
          true,
        );
        expect(geometry.itemHeights.every((height) => height >= 43)).toBe(true);
        expect(await menu.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
          true,
        );

        // Roving focus must reveal the last enabled action, not leave it clipped
        // behind a height cap; Home must bring the first action back into view.
        for (const [key, label] of [
          ["End", "Move to bottom"],
          ["Home", "Edit in composer"],
        ] as const) {
          await page.keyboard.press(key);
          await page.waitForFunction(
            (name) =>
              document.activeElement?.getAttribute("role") === "menuitem" &&
              document.activeElement.textContent?.trim() === name,
            label,
          );
          const item = menu.getByRole("menuitem", { name: label, exact: true });
          const itemGeometry = await reflowGeometry(item);
          expect(await item.evaluate((element) => document.activeElement === element)).toBe(true);
          expect(itemGeometry.textInside).toBe(true);
          expect(itemGeometry.insideViewport).toBe(true);
          expect(
            await item.evaluate((element) => {
              const itemBounds = element.getBoundingClientRect();
              const menuBounds = element.closest('[role="menu"]')!.getBoundingClientRect();
              return itemBounds.top >= menuBounds.top && itemBounds.bottom <= menuBounds.bottom;
            }),
          ).toBe(true);
        }
        expect(await menu.evaluate((element) => element.scrollTop)).toBe(0);
        const menuReport = await new AxeBuilder({ page })
          .include('[data-testid="queue-actions-menu-1"]')
          .withTags(["wcag2a", "wcag2aa"])
          .analyze();
        expect(menuReport.violations).toEqual([]);
        await page.keyboard.press("Escape");
        // Radix restores focus after the menu's unmount, on a deferred timer.
        await trigger.and(page.locator(":focus")).waitFor();
        expect(await trigger.evaluate((element) => document.activeElement === element)).toBe(true);
        expect((await pageMetrics(page)).documentOverflow).toBeLessThanOrEqual(1);
        const report = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
        expect(report.violations).toEqual([]);
      }
      expect(diagnostics).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);

  test("default queue errors use neutral copy and preserve retry behavior", async () => {
    for (const source of ["queue", "mutation"] as const) {
      const context = await newBrowserContext({ viewport: { width: 320, height: 800 } });
      try {
        const page = await context.newPage();
        await page.goto(`${baseUrl}/queue.html?count=1&error=${source}&errorShape=multiline`);
        const message = page.getByRole("region", { name: "Queue error details", exact: true });
        await message.waitFor();
        expect(await message.textContent()).toBe("The request could not be completed.");
        expect(await message.textContent()).not.toContain(queueHarnessError("multiline"));
        await page
          .getByRole("button", { name: "Dismiss queue error and retry", exact: true })
          .click();
        await page.getByRole("alert").waitFor({ state: "detached" });
        expect(
          await page.locator("[data-queue-harness]").evaluate((element) => ({
            refresh: Number((element as HTMLElement).dataset.refreshCount),
            clearMutationError: Number((element as HTMLElement).dataset.clearMutationErrorCount),
          })),
        ).toEqual({ refresh: 1, clearMutationError: 1 });
        expect((await pageMetrics(page)).documentOverflow).toBeLessThanOrEqual(1);
      } finally {
        await context.close();
      }
    }
  }, 30_000);

  test("host-owned hostile queue errors stay lossless and bounded at 320px and 200% text", async () => {
    const viewport = { width: 320, height: 800 } as const;
    const sources = ["queue", "mutation"] as const satisfies readonly QueueErrorSource[];
    const shapes = ["unbroken", "multiline"] as const satisfies readonly QueueHarnessErrorShape[];

    for (const theme of themes) {
      for (const source of sources) {
        for (const shape of shapes) {
          const direction = shape === "multiline" ? "rtl" : "ltr";
          const context = await newBrowserContext({
            viewport,
            hasTouch: true,
            isMobile: true,
            reducedMotion: "reduce",
          });
          try {
            const page = await context.newPage();
            const diagnostics = observePageFailures(page);
            const search = new URLSearchParams({
              count: "1",
              error: source,
              errorShape: shape,
              customError: "1",
              theme,
            });
            await page.goto(`${baseUrl}/queue.html?${search}`, { waitUntil: "networkidle" });
            await page.addStyleTag({ content: ":root { font-size: 32px !important; }" });
            await page.evaluate((value) => {
              document.documentElement.dir = value;
            }, direction);
            await page.evaluate(() => document.fonts.ready);

            const exactMessage = queueHarnessError(shape);
            const message = page.getByRole("region", {
              name: "Queue error details",
              exact: true,
            });
            const retry = page.getByRole("button", {
              name: "Dismiss queue error and retry",
              exact: true,
            });
            await message.waitFor();
            expect(await message.textContent()).toBe(exactMessage);

            const collapsed = await queueErrorGeometry(page);
            assertBoundedQueueError(collapsed, direction === "ltr");
            expect(collapsed.message.verticalOverflow).toBeGreaterThan(0);
            expect(collapsed.message.height).toBeLessThanOrEqual(161);
            expect(collapsed.retry.width).toBeGreaterThanOrEqual(43);
            expect(collapsed.retry.height).toBeGreaterThanOrEqual(43);
            expect(collapsed.messageDirection).toBe("ltr");
            expect(collapsed.alertDirection).toBe(direction);

            const tree = await chromeAccessibilityTree(page);
            const axAlertPresent = tree.some((node) => !node.ignored && node.role === "alert");
            const axRegionPresent = tree.some(
              (node) =>
                !node.ignored && node.role === "region" && node.name === "Queue error details",
            );
            const axExactMessagePresent = tree.some(
              (node) => !node.ignored && node.name === exactMessage,
            );
            expect(axAlertPresent).toBe(true);
            expect(axRegionPresent).toBe(true);
            expect(axExactMessagePresent).toBe(true);
            await page.screenshot({
              path: `${evidenceDir}/after-320-${theme}-${source}-${shape}-error-collapsed.png`,
              animations: "disabled",
            });

            await page.getByRole("button", { name: "1 queued prompt", exact: true }).click();
            await message.scrollIntoViewIfNeeded();
            const expanded = await queueErrorGeometry(page);
            assertBoundedQueueError(expanded, direction === "ltr");
            expect(expanded.message.verticalOverflow).toBeGreaterThan(0);

            const moreActionsName = "More actions for queued prompt 1";
            const moreActions = page.getByRole("button", {
              name: moreActionsName,
              exact: true,
            });
            await moreActions.click();
            const menu = await measurePortalMenu(page, 1);
            expect(menu.itemCount).toBe(5);
            expect(menu.insideViewport).toBe(true);
            expect(menu.itemWidths.every((width) => width > 0 && width <= viewport.width)).toBe(
              true,
            );
            expect(menu.itemHeights.every((height) => height >= 43)).toBe(true);
            const menuOpen = await queueErrorGeometry(page);
            assertBoundedQueueError(menuOpen, direction === "ltr");
            await page.screenshot({
              path: `${evidenceDir}/after-320-${theme}-${source}-${shape}-error-menu.png`,
              animations: "disabled",
            });
            await page.keyboard.press("Escape");
            await page.waitForFunction(
              (name) => document.activeElement?.getAttribute("aria-label") === name,
              moreActionsName,
            );
            expect(
              await moreActions.evaluate((element) => document.activeElement === element),
            ).toBe(true);

            await message.focus();
            expect(await message.evaluate((element) => document.activeElement === element)).toBe(
              true,
            );
            await message.evaluate((element) => {
              element.scrollTop = 0;
            });
            await page.keyboard.press("PageDown");
            await page.waitForTimeout(50);
            const keyboardScrollTop = await message.evaluate((element) => element.scrollTop);
            expect(keyboardScrollTop).toBeGreaterThan(0);
            await page.keyboard.press("Tab");
            expect(await retry.evaluate((element) => document.activeElement === element)).toBe(
              true,
            );
            await page.keyboard.press("Enter");
            await page.getByRole("alert").waitFor({ state: "detached" });
            const retryCounts = await page.locator("[data-queue-harness]").evaluate((element) => ({
              refresh: Number((element as HTMLElement).dataset.refreshCount),
              clearMutationError: Number((element as HTMLElement).dataset.clearMutationErrorCount),
            }));
            expect(retryCounts).toEqual({ refresh: 1, clearMutationError: 1 });
            expect((await pageMetrics(page)).documentOverflow).toBeLessThanOrEqual(1);

            if (source === "queue" && shape === "multiline") {
              const report = await new AxeBuilder({ page })
                .withTags(["wcag2a", "wcag2aa"])
                .analyze();
              expect(report.violations).toEqual([]);
            }
            expect(diagnostics).toEqual([]);
            queueErrorEvidence.push({
              viewport,
              rootFontSize: "32px",
              theme,
              source,
              shape,
              direction,
              collapsed,
              expanded,
              menu,
              menuOpen,
              keyboardScrollTop,
              axAlertPresent,
              axRegionPresent,
              axExactMessagePresent,
              refreshCount: retryCounts.refresh,
              clearMutationErrorCount: retryCounts.clearMutationError,
            });
          } finally {
            await context.close();
          }
        }
      }
    }
  }, 90_000);

  test("Chrome exposes whole graphemes at every head and tail preview boundary", async () => {
    const boundaryViewports = [
      { width: 320, height: 800 },
      { width: 360, height: 800 },
      { width: 375, height: 812 },
    ] as const;
    const clusterNames = ["zwj", "combining"] as const;

    for (const viewport of boundaryViewports) {
      const context = await newBrowserContext({ viewport, hasTouch: true, isMobile: true });
      try {
        const page = await context.newPage();
        const diagnostics = observePageFailures(page);
        for (const maxCharacters of [180, 360] as const) {
          for (const edge of ["head", "tail"] as const) {
            for (const cluster of clusterNames) {
              const search = new URLSearchParams({
                boundaryCluster: cluster,
                boundaryEdge: edge,
                boundaryMax: String(maxCharacters),
                count: "1",
                theme: "light",
              });
              await page.goto(`${baseUrl}/queue.html?${search}`, { waitUntil: "networkidle" });

              let summary: string;
              let chromeAccessibleSummary: string;
              if (maxCharacters === 180) {
                summary = (await page.getByTestId("queue-collapsed-preview").textContent()) ?? "";
                const tree = await chromeAccessibilityTree(page);
                const control = tree.find(
                  (node) =>
                    !node.ignored && node.role === "button" && node.name === "1\u00a0queued prompt",
                );
                chromeAccessibleSummary = control?.description ?? "";
                expect(exposedNodesContaining(tree, summary)).toHaveLength(1);
                await page.getByRole("button", { name: "1 queued prompt", exact: true }).click();
              } else {
                await page.getByRole("button", { name: "1 queued prompt", exact: true }).click();
                summary = (
                  (await page.getByTestId("queue-prompt-preview-1").getAttribute("aria-label")) ??
                  ""
                ).replace(/^Queued prompt 1\ssummary: /, "");
                const tree = await chromeAccessibilityTree(page);
                const summaryNode = queueSummaryNodes(tree)[0];
                chromeAccessibleSummary = (summaryNode?.name ?? "").replace(
                  /^Queued prompt 1\ssummary: /,
                  "",
                );
                expect(unignoredDescendants(tree, summaryNode?.nodeId ?? "")).toHaveLength(0);
              }

              expect(summary).toBe(queueBoundarySummary(maxCharacters, edge));
              expect(chromeAccessibleSummary).toBe(summary);
              expect(Array.from(summary).length).toBeLessThanOrEqual(maxCharacters);
              expect(isWellFormedUnicode(summary)).toBe(true);

              if (
                (cluster === "zwj" && edge === "head") ||
                (cluster === "combining" && edge === "tail")
              ) {
                await page.screenshot({
                  path: `${evidenceDir}/grapheme-${viewport.width}-${maxCharacters}-${edge}-${cluster}.png`,
                  animations: "disabled",
                });
              }

              await page
                .getByRole("button", {
                  name: "Show full content for queued prompt 1",
                  exact: true,
                })
                .click();
              const exactPrompt = queueBoundaryPrompt(maxCharacters, edge, cluster);
              expect(
                await page
                  .getByRole("region", {
                    name: "Full content for queued prompt 1",
                    exact: true,
                  })
                  .textContent(),
              ).toBe(exactPrompt);
              const disclosedTree = await chromeAccessibilityTree(page);
              const exactDisclosure = disclosedTree.some(
                (node) => !node.ignored && node.name === exactPrompt,
              );
              expect(exactDisclosure).toBe(true);
              expect((await pageMetrics(page)).documentOverflow).toBeLessThanOrEqual(1);

              graphemeBoundaryEvidence.push({
                viewport,
                maxCharacters,
                edge,
                cluster,
                summary,
                codePointLength: Array.from(summary).length,
                chromeAccessibleSummary,
                exactDisclosure,
              });
            }
          }
        }
        expect(diagnostics).toEqual([]);
      } finally {
        await context.close();
      }
    }
  }, 90_000);
});

type AccessibleTreeNode = {
  nodeId: string;
  parentId: string | null;
  childIds: string[];
  ignored: boolean;
  role: string;
  name: string;
  description: string;
};

async function chromeAccessibilityTree(page: Page): Promise<AccessibleTreeNode[]> {
  const session = await page.context().newCDPSession(page);
  try {
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    return nodes.map((node) => ({
      nodeId: node.nodeId,
      parentId: node.parentId ?? null,
      childIds: node.childIds ?? [],
      ignored: node.ignored,
      role: accessibilityValue(node.role),
      name: accessibilityValue(node.name),
      description: accessibilityValue(node.description),
    }));
  } finally {
    await session.detach();
  }
}

function accessibilityValue(value: { value?: unknown } | undefined): string {
  return typeof value?.value === "string" ? value.value : "";
}

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const current = value.charCodeAt(index);
    if (current >= 0xd800 && current <= 0xdbff) {
      if (
        index + 1 >= value.length ||
        value.charCodeAt(index + 1) < 0xdc00 ||
        value.charCodeAt(index + 1) > 0xdfff
      ) {
        return false;
      }
      index += 1;
    } else if (current >= 0xdc00 && current <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function queueSummaryNodes(nodes: AccessibleTreeNode[]): AccessibleTreeNode[] {
  return nodes.filter(
    (node) =>
      !node.ignored && node.role === "note" && /^Queued prompt \d+\ssummary: /.test(node.name),
  );
}

function exposedTreeIncludes(nodes: AccessibleTreeNode[], expected: string): boolean {
  return exposedNodesContaining(nodes, expected).length > 0;
}

function exposedNodesContaining(
  nodes: AccessibleTreeNode[],
  expected: string,
): AccessibleTreeNode[] {
  return nodes.filter(
    (node) =>
      !node.ignored && (node.name.includes(expected) || node.description.includes(expected)),
  );
}

function unignoredDescendants(
  nodes: AccessibleTreeNode[],
  rootNodeId: string,
): AccessibleTreeNode[] {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const pending = [...(byId.get(rootNodeId)?.childIds ?? [])];
  const descendants: AccessibleTreeNode[] = [];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const nodeId = pending.shift();
    if (!nodeId || visited.has(nodeId)) continue;
    visited.add(nodeId);
    const node = byId.get(nodeId);
    if (!node) continue;
    if (!node.ignored) descendants.push(node);
    pending.push(...node.childIds);
  }
  return descendants;
}

async function sequentialQueueFocusOrder(page: Page): Promise<FocusMeasurement[]> {
  const order: FocusMeasurement[] = [];
  for (let index = 0; index < 6; index += 1) {
    await page.keyboard.press("Tab");
    order.push(
      await page.evaluate(() => {
        const element = document.activeElement as HTMLElement | null;
        const bounds = element?.getBoundingClientRect();
        return {
          name: element?.getAttribute("aria-label") ?? "",
          centerX: (bounds?.x ?? 0) + (bounds?.width ?? 0) / 2,
          centerY: (bounds?.y ?? 0) + (bounds?.height ?? 0) / 2,
        };
      }),
    );
  }
  return order;
}

function assertCoherentFocusGeometry(order: FocusMeasurement[], viewportWidth: number): void {
  expect(order).toHaveLength(6);
  if (viewportWidth <= 375) {
    for (let index = 1; index < order.length; index += 1) {
      expect((order[index]?.centerY ?? 0) + 1).toBeGreaterThanOrEqual(
        order[index - 1]?.centerY ?? Infinity,
      );
    }
    expect(order[1]?.centerY ?? 0).toBeGreaterThan(order[0]?.centerY ?? Infinity);
    expect(order[2]?.centerY ?? 0).toBeGreaterThan(order[1]?.centerY ?? Infinity);
    expect(order[3]?.centerX ?? 0).toBeGreaterThan(order[2]?.centerX ?? Infinity);
    expect(order[4]?.centerX ?? 0).toBeGreaterThan(order[3]?.centerX ?? Infinity);
    expect(order[5]?.centerY ?? 0).toBeGreaterThan(order[4]?.centerY ?? Infinity);
    return;
  }

  for (let index = 1; index < 5; index += 1) {
    expect(order[index]?.centerX ?? 0).toBeGreaterThan(order[index - 1]?.centerX ?? Infinity);
  }
  expect(order[5]?.centerY ?? 0).toBeGreaterThan(order[4]?.centerY ?? Infinity);
}

async function queueIdentityGeometry(page: Page, count: number): Promise<QueueIdentityGeometry[]> {
  return page.evaluate((expectedCount) => {
    const intersect = (first: DOMRect, second: DOMRect) => ({
      width: Math.max(0, Math.min(first.right, second.right) - Math.max(first.left, second.left)),
      height: Math.max(0, Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top)),
    });
    return Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid^="queue-prompt-identity-"]'),
    )
      .filter((element) => !element.dataset.testid?.includes("-row-"))
      .slice(0, expectedCount)
      .map((element) => {
        const elementBounds = element.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(element);
        const textBounds = range.getBoundingClientRect();
        const rowBounds = element
          .closest<HTMLElement>("[data-queue-turn-id]")
          ?.getBoundingClientRect();
        const intersection = intersect(elementBounds, textBounds);
        const styles = getComputedStyle(element);
        return {
          text: element.textContent ?? "",
          elementWidth: elementBounds.width,
          textWidth: textBounds.width,
          intersectionWidth: intersection.width,
          intersectionHeight: intersection.height,
          fullyVisible:
            styles.display !== "none" &&
            styles.visibility !== "hidden" &&
            Number(styles.opacity) > 0 &&
            textBounds.left >= elementBounds.left - 0.5 &&
            textBounds.right <= elementBounds.right + 0.5 &&
            textBounds.top >= elementBounds.top - 0.5 &&
            textBounds.bottom <= elementBounds.bottom + 0.5,
          insideRow:
            rowBounds !== undefined &&
            textBounds.left >= rowBounds.left - 0.5 &&
            textBounds.right <= rowBounds.right + 0.5 &&
            textBounds.top >= rowBounds.top - 0.5 &&
            textBounds.bottom <= rowBounds.bottom + 0.5,
          insideViewport:
            textBounds.left >= -0.5 &&
            textBounds.right <= window.innerWidth + 0.5 &&
            textBounds.top >= -0.5 &&
            textBounds.bottom <= window.innerHeight + 0.5,
        };
      });
  }, count);
}

async function textPaintGeometry(page: Page, testId: string): Promise<TextPaintGeometry> {
  return page.getByTestId(testId).evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    const textBounds = range.getBoundingClientRect();
    const rowBounds = element.closest<HTMLElement>("[data-queue-turn-id]")?.getBoundingClientRect();
    const intersectionWidth = Math.max(
      0,
      Math.min(bounds.right, textBounds.right) - Math.max(bounds.left, textBounds.left),
    );
    const intersectionHeight = Math.max(
      0,
      Math.min(bounds.bottom, textBounds.bottom) - Math.max(bounds.top, textBounds.top),
    );
    const styles = getComputedStyle(element);
    return {
      text: element.textContent ?? "",
      elementWidth: bounds.width,
      textWidth: textBounds.width,
      textHeight: textBounds.height,
      intersectionWidth,
      intersectionHeight,
      fullyVisible:
        styles.display !== "none" &&
        styles.visibility !== "hidden" &&
        Number(styles.opacity) > 0 &&
        textBounds.left >= bounds.left - 0.5 &&
        textBounds.right <= bounds.right + 0.5 &&
        textBounds.top >= bounds.top - 0.5 &&
        textBounds.bottom <= bounds.bottom + 0.5,
      insideRow:
        rowBounds === undefined
          ? null
          : textBounds.left >= rowBounds.left - 0.5 &&
            textBounds.right <= rowBounds.right + 0.5 &&
            textBounds.top >= rowBounds.top - 0.5 &&
            textBounds.bottom <= rowBounds.bottom + 0.5,
      insideViewport:
        textBounds.left >= -0.5 &&
        textBounds.right <= window.innerWidth + 0.5 &&
        textBounds.top >= -0.5 &&
        textBounds.bottom <= window.innerHeight + 0.5,
    };
  });
}

async function reflowGeometry(locator: Locator): Promise<ReflowGeometry> {
  return locator.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const textRects: DOMRect[] = [];
    const textWalker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (textWalker.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(textWalker.currentNode);
      const textBounds = range.getBoundingClientRect();
      if (textBounds.width > 0 || textBounds.height > 0) textRects.push(textBounds);
    }
    const rowBounds = element.closest<HTMLElement>("[data-queue-turn-id]")?.getBoundingClientRect();
    const listBounds = element
      .closest<HTMLElement>('[data-testid="queue-list"]')
      ?.getBoundingClientRect();
    const styles = getComputedStyle(element);
    const inside = (inner: DOMRect, outer: DOMRect) =>
      inner.left >= outer.left - 0.5 &&
      inner.right <= outer.right + 0.5 &&
      inner.top >= outer.top - 0.5 &&
      inner.bottom <= outer.bottom + 0.5;
    return {
      text: element.textContent ?? "",
      left: bounds.left,
      right: bounds.right,
      width: bounds.width,
      height: bounds.height,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      horizontalOverflow: Math.max(0, element.scrollWidth - element.clientWidth),
      visible:
        styles.display !== "none" && styles.visibility !== "hidden" && Number(styles.opacity) > 0,
      textInside: textRects.every(
        (textBounds) =>
          textBounds.left >= bounds.left - 0.5 && textBounds.right <= bounds.right + 0.5,
      ),
      insideViewport:
        bounds.left >= -0.5 &&
        bounds.right <= window.innerWidth + 0.5 &&
        bounds.top >= -0.5 &&
        bounds.bottom <= window.innerHeight + 0.5,
      insideRow: rowBounds ? inside(bounds, rowBounds) : null,
      insideList: listBounds ? inside(bounds, listBounds) : null,
    };
  });
}

async function measurePortalMenu(page: Page, index: number): Promise<PortalMenuGeometry> {
  const menu = page.getByTestId(`queue-actions-menu-${index}`);
  await menu.waitFor();
  return menu.evaluate((element) => {
    const menuBounds = element.getBoundingClientRect();
    const items = Array.from(element.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    return {
      itemCount: items.length,
      itemHeights: items.map((item) => item.getBoundingClientRect().height),
      itemWidths: items.map((item) => item.getBoundingClientRect().width),
      insideViewport:
        menuBounds.left >= -0.5 &&
        menuBounds.right <= window.innerWidth + 0.5 &&
        menuBounds.top >= -0.5 &&
        menuBounds.bottom <= window.innerHeight + 0.5,
    };
  });
}

async function queueErrorGeometry(page: Page): Promise<QueueErrorGeometry> {
  return page.evaluate(() => {
    const alert = document.querySelector<HTMLElement>('[role="alert"]');
    const message = document.querySelector<HTMLElement>('[data-testid="queue-error-message"]');
    const retry = document.querySelector<HTMLElement>(
      'button[aria-label="Dismiss queue error and retry"]',
    );
    const surface = document.querySelector<HTMLElement>('[data-testid="queue-surface"]');
    if (!alert || !message || !retry || !surface) {
      throw new Error("Queue error geometry requires the alert, message, retry, and surface");
    }

    const box = (element: HTMLElement): QueueErrorBoxGeometry => {
      const bounds = element.getBoundingClientRect();
      return {
        left: bounds.left,
        right: bounds.right,
        top: bounds.top,
        bottom: bounds.bottom,
        width: bounds.width,
        height: bounds.height,
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
        horizontalOverflow: Math.max(0, element.scrollWidth - element.clientWidth),
        verticalOverflow: Math.max(0, element.scrollHeight - element.clientHeight),
        insideViewport:
          bounds.left >= -0.5 &&
          bounds.right <= window.innerWidth + 0.5 &&
          bounds.top >= -0.5 &&
          bounds.bottom <= window.innerHeight + 0.5,
      };
    };
    const inside = (inner: DOMRect, outer: DOMRect) =>
      inner.left >= outer.left - 0.5 &&
      inner.right <= outer.right + 0.5 &&
      inner.top >= outer.top - 0.5 &&
      inner.bottom <= outer.bottom + 0.5;
    const alertBounds = alert.getBoundingClientRect();
    const messageBounds = message.getBoundingClientRect();
    const retryBounds = retry.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(message);
    const textBounds = range.getBoundingClientRect();
    const messageStyles = getComputedStyle(message);

    return {
      alert: box(alert),
      message: box(message),
      retry: box(retry),
      surface: box(surface),
      documentOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
      messageTextInside:
        textBounds.left >= messageBounds.left - 0.5 &&
        textBounds.right <= messageBounds.right + 0.5,
      messageInsideAlert: inside(messageBounds, alertBounds),
      retryInsideAlert: inside(retryBounds, alertBounds),
      messageRetryOverlap:
        Math.max(
          0,
          Math.min(messageBounds.right, retryBounds.right) -
            Math.max(messageBounds.left, retryBounds.left),
        ) > 0.5 &&
        Math.max(
          0,
          Math.min(messageBounds.bottom, retryBounds.bottom) -
            Math.max(messageBounds.top, retryBounds.top),
        ) > 0.5,
      messageOverflowWrap: messageStyles.overflowWrap,
      messageWhiteSpace: messageStyles.whiteSpace,
      messageOverflowX: messageStyles.overflowX,
      messageOverflowY: messageStyles.overflowY,
      messageDirection: messageStyles.direction,
      alertDirection: getComputedStyle(alert).direction,
    };
  });
}

function assertBoundedQueueError(
  geometry: QueueErrorGeometry,
  requireAggregateTextBounds: boolean,
): void {
  expect(geometry.documentOverflow).toBeLessThanOrEqual(1);
  expect(geometry.alert.horizontalOverflow).toBeLessThanOrEqual(1);
  expect(geometry.message.horizontalOverflow).toBeLessThanOrEqual(1);
  expect(geometry.surface.horizontalOverflow).toBeLessThanOrEqual(1);
  expect(geometry.alert.insideViewport).toBe(true);
  expect(geometry.message.insideViewport).toBe(true);
  expect(geometry.retry.insideViewport).toBe(true);
  if (requireAggregateTextBounds) expect(geometry.messageTextInside).toBe(true);
  expect(geometry.messageInsideAlert).toBe(true);
  expect(geometry.retryInsideAlert).toBe(true);
  expect(geometry.messageRetryOverlap).toBe(false);
  expect(geometry.messageOverflowWrap).toBe("anywhere");
  expect(geometry.messageWhiteSpace).toBe("pre-wrap");
  expect(geometry.messageOverflowX).toBe("auto");
  expect(geometry.messageOverflowY).toBe("auto");
}

async function refreshQueue(page: Page): Promise<void> {
  await page.evaluate(() => window.__queueSetQueueLoading?.(true));
  await page.locator('[data-testid="queue-surface"] .animate-og-tw-spin').waitFor();
  await page.evaluate(() => window.__queueAppendQueuePrompt?.());
  await page.getByRole("button", { name: "101 queued prompts" }).waitFor();
  await page.evaluate(() => window.__queueSetQueueLoading?.(false));
}

async function capture(
  page: Page,
  width: number,
  theme: (typeof themes)[number],
  state: "collapsed" | "expanded" | "disclosed",
): Promise<void> {
  await page.screenshot({
    path: `${evidenceDir}/after-${width}-${theme}-${state}.png`,
    animations: "disabled",
  });
}

async function pageMetrics(page: Page) {
  return page.evaluate(() => {
    const surface = document.querySelector<HTMLElement>('[data-testid="queue-surface"]');
    const list = document.querySelector<HTMLElement>('[data-testid="queue-list"]');
    const full = document.querySelector<HTMLElement>('[data-testid="queue-prompt-full-1"]');
    const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-queue-turn-id]"));
    const previews = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid^="queue-prompt-preview-"]'),
    );
    const controls = Array.from(
      document.querySelectorAll<HTMLElement>(
        "[data-queue-turn-id]:first-child button[aria-label], [data-queue-turn-id]:first-child [data-queue-handle]",
      ),
    );
    const harness = document.querySelector<HTMLElement>("[data-queue-harness]");
    const harnessStyles = harness ? getComputedStyle(harness) : null;
    const backgroundColor = harnessStyles?.backgroundColor ?? "";
    const lightnessMatch = /^oklch\(([\d.]+)(%)?/.exec(backgroundColor);
    const rgbMatch = /^rgba?\(([\d.]+),? ([\d.]+),? ([\d.]+)/.exec(backgroundColor);
    // OKLab lightness of an sRGB color (hex tokens compute to rgb()).
    const oklabLightness = (red: number, green: number, blue: number) => {
      const [r, g, b] = [red, green, blue].map((value) => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      }) as [number, number, number];
      const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
      const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
      const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
      return 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
    };
    const backgroundLightness = lightnessMatch
      ? Number(lightnessMatch[1]) / (lightnessMatch[2] ? 100 : 1)
      : rgbMatch
        ? oklabLightness(Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3]))
        : null;
    return {
      documentOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
      surfaceHeight: Math.round(surface?.getBoundingClientRect().height ?? 0),
      collapsedPreviewCharacters: Array.from(
        document.querySelector<HTMLElement>('[data-testid="queue-collapsed-preview"]')
          ?.textContent ?? "",
      ).length,
      listHeight: Math.round(list?.getBoundingClientRect().height ?? 0),
      listScrollHeight: list?.scrollHeight ?? 0,
      maxRowHeight: Math.round(
        Math.max(0, ...rows.map((row) => row.getBoundingClientRect().height)),
      ),
      maxPreviewHeight: Math.round(
        Math.max(0, ...previews.map((preview) => preview.getBoundingClientRect().height)),
      ),
      coarseControlHeights: controls.map((control) =>
        Math.round(control.getBoundingClientRect().height),
      ),
      fullHeight: Math.round(full?.getBoundingClientRect().height ?? 0),
      fullScrollHeight: full?.scrollHeight ?? 0,
      fullOverflow: full ? Math.max(0, full.scrollWidth - full.clientWidth) : 0,
      backgroundColor,
      backgroundLightness,
      colorScheme: harnessStyles?.colorScheme ?? "",
    };
  });
}

function observePageFailures(page: Page): string[] {
  const diagnostics: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "warning" || message.type() === "error") {
      diagnostics.push(`console:${message.text()}`);
    }
  });
  page.on("pageerror", (error) => diagnostics.push(`page:${String(error)}`));
  page.on("requestfailed", (request) => diagnostics.push(`request:${request.url()}`));
  return diagnostics;
}
