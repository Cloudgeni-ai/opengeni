import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright";
import type { SessionSidebarEvidence } from "../../apps/web/test/session-sidebar-context";
import {
  BUILT_WEB_PREVIEW_TIMEOUT_MS,
  startBuiltWebPreview,
  type BuiltWebPreview,
} from "./built-web-preview";
import { expectWindowTop, WINDOW_BAR_HEIGHT } from "./desktop-window-bar";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const redesignId = "00000000-0000-4000-8000-000000000001";
const bugfixesId = "00000000-0000-4000-8000-000000000002";
const screenshots = process.env.OPENGENI_SESSION_SIDEBAR_ARTIFACT_DIR;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let web: BuiltWebPreview;
let url: string;
let pageErrors: string[];
let consoleErrors: string[];

beforeAll(async () => {
  web = await startBuiltWebPreview({
    config: "test/session-sidebar-preview.vite.config.ts",
    page: "test/session-sidebar-preview.html",
  });
  url = web.url;
  browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
      : {}),
  });
  if (screenshots) await mkdir(screenshots, { recursive: true });
}, BUILT_WEB_PREVIEW_TIMEOUT_MS);

beforeEach(async () => {
  context = await browser.newContext({ viewport: { width: 1160, height: 1100 } });
  page = await context.newPage();
  page.setDefaultTimeout(10_000);
  // The preview serves no API; an App's connect card asks which tools need
  // connecting, and its page how its syncs last ran.
  await page.route("**/v1/workspaces/*/tools/site-setup", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: '{"items":[]}' }),
  );
  await page.route("**/v1/workspaces/*/published-artifacts/*/data/syncs", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: '{"syncs":[]}' }),
  );
  pageErrors = [];
  consoleErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
});

afterEach(async () => {
  await context?.close();
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

afterAll(async () => {
  await Promise.allSettled([browser?.close(), web?.stop()]);
});

const group = (name: string) => page.getByRole("group", { name, exact: true });
const rows = (folder: Locator) => folder.locator("a[data-session-row]");
const showMore = (name: string, count = 4) =>
  group(name).getByRole("button", { name: `Show ${count} more sessions in ${name}`, exact: true });
// Show less is not a visible control: it is in the context menu of a group's
// Show more control and header (right-click, control-click or long-press).
const showLessItem = () => page.getByRole("menuitem", { name: "Show less", exact: true });
const groupHeader = (name: string) => group(name).locator("[aria-expanded]").first();

async function waitForRows(name: string, count: number) {
  await page.waitForFunction(
    ({ name: groupName, count: expectedCount }) =>
      [...document.querySelectorAll('[role="group"]')].some(
        (folder) =>
          folder.getAttribute("aria-label") === groupName &&
          folder.querySelectorAll("a[data-session-row]").length === expectedCount,
      ),
    { name, count },
  );
  expect(await rows(group(name)).count()).toBe(count);
}

async function openActive(query = "") {
  await page.goto(`${url}${query}`);
  await waitForRows("Default", 4);
  await waitForRows("Website redesign", 4);
  if (!query.includes("fail=")) await waitForRows("Bugfixes", 4);
}

async function capture(name: string) {
  if (!screenshots) return;
  await page.mouse.move((page.viewportSize()?.width ?? 1160) - 10, 10);
  await page.screenshot({
    path: `${screenshots}/${name}.png`,
    fullPage: true,
    animations: "disabled",
  });
  if (name === "all-archived" || name === "creator") {
    await page.getByRole("complementary", { name: "Workspace sidebar" }).screenshot({
      path: `${screenshots}/${name}-sidebar.png`,
      animations: "disabled",
    });
  }
}

async function selectView(label: "Status" | "Group by" | "Sort by", value: string) {
  await page.getByRole("button", { name: /^Session view/ }).click();
  const submenu = page.getByRole("menuitem", { name: new RegExp(`^${label}`) });
  await submenu.press("ArrowRight");
  // Keyboard selection also exercises the real submenu when a narrow viewport
  // flips its Popper placement; no mock control or direct preference mutation.
  await page.getByRole("menuitemradio", { name: value, exact: true }).press("Enter");
}

async function listCalls(): Promise<SessionSidebarEvidence["listCalls"]> {
  return page.evaluate(() => window.sessionSidebarQa.listCalls);
}

test("session titles fade before icons without ellipsis across themes and widths", async () => {
  for (const theme of ["dark", "light"]) {
    for (const width of [1160, 390]) {
      await page.setViewportSize({ width, height: 850 });
      await page.goto(`${url}?scenario=hover&theme=${theme}`);
      const link = page
        .locator("a[data-session-row]")
        .filter({ hasText: "Astra strategy takeover" })
        .first();
      await link.waitFor();
      const title = link.locator("[data-session-row-title]");
      const metadata = link.locator("[data-session-row-metadata]");
      const computed = await title.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          mask: style.maskImage,
          overflow: style.textOverflow,
          clipped: element.scrollWidth > element.clientWidth,
        };
      });
      expect(computed.mask).toContain("linear-gradient");
      expect(computed.overflow).toBe("clip");
      expect(computed.clipped).toBe(true);
      const titleBox = (await title.boundingBox())!;
      const metadataBox = (await metadata.boundingBox())!;
      expect(titleBox.x + titleBox.width).toBeCloseTo(metadataBox.x - 4, 0);
      const sidebar = page.getByRole("complementary", { name: "Workspace sidebar" });
      expect(await sidebar.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      await capture(`title-fade-${theme}-${width}`);
      if (screenshots) {
        await sidebar.screenshot({
          path: `${screenshots}/title-fade-${theme}-${width}-sidebar.png`,
          animations: "disabled",
        });
      }
      await link.hover();
      expect(await title.boundingBox()).toEqual(titleBox);
      expect(await metadata.boundingBox()).toEqual(metadataBox);
      await link.focus();
      expect(await title.boundingBox()).toEqual(titleBox);
      expect(await metadata.boundingBox()).toEqual(metadataBox);
    }
  }
}, 30_000);

test("projects start at four roots and fetch the next displayed step independently", async () => {
  await openActive();
  expect(await group("Archived").count()).toBe(0);
  expect(await page.getByText(/^Archived /).count()).toBe(0);
  const initial = await listCalls();
  expect(initial).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        options: expect.objectContaining({ channelId: redesignId, limit: 4 }),
      }),
      expect.objectContaining({
        options: expect.objectContaining({ channelId: bugfixesId, limit: 4 }),
      }),
      expect.objectContaining({ options: expect.objectContaining({ channelId: null, limit: 4 }) }),
    ]),
  );
  await capture("active-projects");

  await showMore("Website redesign").click();
  await waitForRows("Website redesign", 8);
  expect(await showMore("Website redesign").count()).toBe(0);
  expect(await rows(group("Bugfixes")).count()).toBe(4);
  expect(await rows(group("Default")).count()).toBe(4);
  // Only the newly disclosed step is fetched for this project.
  expect((await listCalls()).filter((call) => call.options.channelId === redesignId).length).toBe(
    initial.filter((call) => call.options.channelId === redesignId).length + 1,
  );

  await showMore("Bugfixes").click();
  await waitForRows("Bugfixes", 8);
  expect(await rows(group("Website redesign")).count()).toBe(8);
  expect(await rows(group("Default")).count()).toBe(4);
  await capture("expanded");
}, 30_000);

test("disclosure follows four-row cursors through the final partial step", async () => {
  await openActive();
  for (let count = 8; count <= 48; count += 4) {
    await showMore("Default").click();
    await waitForRows("Default", count);
  }
  expect(
    (await listCalls()).filter((call) => call.options.channelId === null && call.options.cursor)
      .length,
  ).toBe(11);
  await showMore("Default").click();
  await waitForRows("Default", 51);
  expect(await showMore("Default").count()).toBe(0);
  expect(await rows(group("Website redesign")).count()).toBe(4);
  expect(await rows(group("Bugfixes")).count()).toBe(4);
  expect(await listCalls()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        options: expect.objectContaining({ channelId: null, cursor: "48", limit: 4 }),
        returnedIds: [
          "00000000-0000-4000-9000-000000000348",
          "00000000-0000-4000-9000-000000000349",
          "00000000-0000-4000-9000-000000000350",
        ],
        nextCursor: null,
      }),
    ]),
  );
}, 30_000);

test("Show more pages folded automation rows from the server, one four-row read per click", async () => {
  // 1,200 runs of two automations come before the person's chats; the server
  // sends each automation as one row and pages by rows.
  await page.goto(`${url}?scenario=automation-runs&runCount=1200`);
  await waitForRows("Default", 4);
  const defaultRows = rows(group("Default"));
  expect(await defaultRows.nth(0).getAttribute("aria-label")).toContain(
    "PR reviewer: When a pull request opens",
  );
  expect(await defaultRows.nth(0).getAttribute("aria-label")).toContain("99 spawned sessions");
  expect(await defaultRows.nth(1).getAttribute("aria-label")).toContain("Shadow PR reviewer");
  const defaultReads = async () =>
    (await listCalls()).filter(
      (call) => call.options.channelId === null && call.options.parentSessionId === null,
    );
  for (const call of await defaultReads())
    expect(call.options).toMatchObject({ scheduledRuns: "group" });
  const before = (await defaultReads()).length;
  await showMore("Default").click();
  await waitForRows("Default", 8);
  await showMore("Default").click();
  await waitForRows("Default", 12);
  const reads = (await defaultReads()).slice(before);
  expect(reads).toHaveLength(2);
  for (const read of reads) {
    expect(read.options).toMatchObject({ limit: 4, scheduledRuns: "group" });
    expect(read.returnedIds).toHaveLength(4);
  }
  await capture("automation-runs-server-folded");
}, 30_000);

test("an automation row reveals its older runs four at a time, named by when they ran", async () => {
  await page.goto(`${url}?scenario=automation-runs`);
  await waitForRows("Default", 4);
  const reviewer = rows(group("Default")).nth(0);
  expect(await reviewer.getAttribute("aria-label")).toContain("69 spawned sessions");
  const runReads = async () =>
    (await listCalls()).filter((call) => call.options.scheduledTaskId === "pr-reviewer");
  expect(await runReads()).toHaveLength(0);
  await group("Default")
    .getByRole("button", { name: "Expand spawned sessions", exact: true })
    .first()
    .click();
  // The group's step: the newest four runs, then the group's control in place.
  await waitForRows("Default", 4 + 4);
  const olderRuns = (count: number) =>
    group("Default").getByRole("button", {
      name: `Show ${count} more runs of PR reviewer: When a pull request opens`,
      exact: true,
    });
  expect(await olderRuns(4).textContent()).toBe("Show 4 more");
  // A run is named by when it ran; the automation's title stays in its label.
  const firstRun = rows(group("Default")).nth(1);
  expect(await firstRun.textContent()).not.toContain("PR reviewer");
  expect(await firstRun.getAttribute("aria-label")).toMatch(
    /^Open (Today|Yesterday|\w{3} \d{1,2} \w{3}), \d{2}:\d{2}.*PR reviewer: When a pull request opens/,
  );
  // Its time is its name, so it shows no second, relative time.
  expect(await reviewer.locator("span.tabular-nums").count()).toBeGreaterThan(0);
  expect(await firstRun.locator("span.tabular-nums").count()).toBe(0);
  // Nothing to collapse at the first step; then Show less goes back to it.
  await olderRuns(4).click({ button: "right" });
  expect(await showLessItem().count()).toBe(0);
  await page.keyboard.press("Escape");
  await reviewer.click({ button: "right" });
  expect(await showLessItem().count()).toBe(0);
  await page.keyboard.press("Escape");
  await olderRuns(4).click();
  await waitForRows("Default", 4 + 8);
  await olderRuns(4).click({ button: "right" });
  await showLessItem().click();
  await waitForRows("Default", 4 + 4);
  // Forty-nine runs were read on expansion; the thirteenth step reads the rest.
  for (let shown = 4; shown < 48; shown += 4) {
    await olderRuns(4).click();
    await waitForRows("Default", 4 + shown + 4);
  }
  expect(await runReads()).toHaveLength(1);
  await olderRuns(4).click();
  await waitForRows("Default", 4 + 52);
  for (let shown = 52; shown < 68; shown += 4) {
    await olderRuns(4).click();
    await waitForRows("Default", 4 + shown + 4);
  }
  await olderRuns(1).click();
  await waitForRows("Default", 4 + 69);
  expect(
    await group("Default")
      .getByRole("button", { name: /more runs of/ })
      .count(),
  ).toBe(0);
  const reads = await runReads();
  expect(reads).toHaveLength(2);
  expect(reads[0]!.options).toMatchObject({ parentSessionId: null, limit: 50 });
  expect(reads[0]!.options.scheduledRuns).toBeUndefined();
  await capture("automation-runs-older-runs");
  // With every run shown the control is gone; the automation row's menu still
  // offers Show less.
  await reviewer.click({ button: "right" });
  await showLessItem().click();
  await waitForRows("Default", 4 + 4);
}, 60_000);

test("against a server without run folding, Show more still reveals four new rows", async () => {
  await page.goto(`${url}?scenario=automation-runs&runs=unfolded`);
  // 140 runs of two automations fold into two rows; the person's chats are older.
  await waitForRows("Default", 2);
  const before = (await listCalls()).length;
  await showMore("Default").click();
  await waitForRows("Default", 6);
  expect(await rows(group("Default")).nth(2).textContent()).toContain("Research conversation 1");
  // Folded pages are read in larger steps, not one four-run request at a time.
  const reads = (await listCalls()).slice(before);
  expect(reads.length).toBeLessThanOrEqual(4);
  expect(reads.slice(1).every((call) => call.options.limit === 50)).toBe(true);
  await showMore("Default").click();
  await waitForRows("Default", 10);
  await capture("automation-runs-expanded");

  expect(
    await group("Default")
      .getByRole("button", { name: /Show less/ })
      .count(),
  ).toBe(0);
  await showMore("Default").click({ button: "right" });
  await capture("automation-runs-show-less-menu");
  await showLessItem().click();
  await waitForRows("Default", 4);
  await showMore("Default").click();
  await waitForRows("Default", 8);
  // The keyboard opens the same menu from the focused control.
  await showMore("Default").focus();
  await page.keyboard.press("Shift+F10");
  await showLessItem().press("Enter");
  await waitForRows("Default", 4);
  // Focus returns to Show more once the menu's exit animation ends.
  await page.waitForFunction(
    () => document.activeElement?.getAttribute("aria-label") === "Show 4 more sessions in Default",
  );
}, 30_000);

test("Show less collapses a project the person expanded, also once every row is shown", async () => {
  await openActive();
  // Nothing to collapse yet: the header keeps the browser's own menu.
  await groupHeader("Website redesign").click({ button: "right" });
  expect(await showLessItem().count()).toBe(0);
  await showMore("Website redesign").click();
  await waitForRows("Website redesign", 8);
  expect(await showMore("Website redesign").count()).toBe(0);
  // With no Show more left, the header's context menu still collapses it.
  await groupHeader("Website redesign").click({ button: "right" });
  await showLessItem().click();
  await waitForRows("Website redesign", 4);
  await groupHeader("Website redesign").click({ button: "right" });
  expect(await showLessItem().count()).toBe(0);
  // The loaded rows come back at once, without another read.
  const before = (await listCalls()).length;
  await showMore("Website redesign").click();
  await waitForRows("Website redesign", 8);
  expect((await listCalls()).length).toBe(before);

  // The project's actions menu offers it too.
  await group("Website redesign")
    .getByRole("button", { name: "Actions for Website redesign" })
    .click({ force: true });
  await showLessItem().click();
  await waitForRows("Website redesign", 4);

  // On touch, a long-press opens the same menu.
  await showMore("Website redesign").click();
  await waitForRows("Website redesign", 8);
  const box = (await groupHeader("Website redesign").boundingBox())!;
  const touch = { pointerType: "touch", isPrimary: true, bubbles: true };
  const point = { clientX: box.x + 20, clientY: box.y + box.height / 2 };
  await groupHeader("Website redesign").dispatchEvent("pointerdown", { ...touch, ...point });
  await showLessItem().waitFor();
  await showLessItem().click();
  await waitForRows("Website redesign", 4);

  // A collapsed project shows none of its rows, so it offers no Show less.
  await showMore("Website redesign").click();
  await waitForRows("Website redesign", 8);
  await groupHeader("Website redesign").click();
  await group("Website redesign").locator('[aria-expanded="false"]').first().waitFor();
  await groupHeader("Website redesign").click({ button: "right" });
  expect(await showLessItem().count()).toBe(0);
  await page.keyboard.press("Escape");
  await group("Website redesign")
    .getByRole("button", { name: "Actions for Website redesign" })
    .click({ force: true });
  await page.getByRole("menuitem", { name: /pin project/i }).waitFor();
  expect(await showLessItem().count()).toBe(0);
  await page.keyboard.press("Escape");
  await groupHeader("Website redesign").click();
  await waitForRows("Website redesign", 8);

  // A described project's header keeps its description tooltip under the menu.
  await groupHeader("Bugfixes").hover();
  await page.getByRole("tooltip").filter({ hasText: "Fixes for reported bugs." }).first().waitFor();
}, 30_000);

test("ungrouped, Show less is in the Session view menu", async () => {
  await openActive();
  await selectView("Group by", "None");
  const list = group("Sessions");
  await rows(list).first().waitFor();
  const shown = await rows(list).count();
  const view = page.getByRole("button", { name: /^Session view/ });
  await view.click();
  await page.getByRole("menuitem", { name: "Archived", exact: true }).waitFor();
  expect(await showLessItem().count()).toBe(0);
  await page.keyboard.press("Escape");
  await list.getByRole("button", { name: /^Show \d+ more/ }).click();
  await page.waitForFunction(
    (count) =>
      [...document.querySelectorAll('[role="group"][aria-label="Sessions"] a[data-session-row]')]
        .length > count,
    shown,
  );
  await view.click();
  await showLessItem().click();
  await waitForRows("Sessions", shown);
}, 30_000);

test("keyboard navigation follows only rendered rows and exhaustion restores folder focus", async () => {
  await openActive();
  const defaultRows = rows(group("Default"));
  const designRows = rows(group("Website redesign"));
  const bugfixRows = rows(group("Bugfixes"));
  await designRows.last().focus();
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(
    () =>
      document.activeElement?.getAttribute("data-session-row") ===
      "00000000-0000-4000-9000-000000000201",
  );
  expect(await bugfixRows.first().evaluate((row) => row === document.activeElement)).toBe(true);
  await bugfixRows.last().focus();
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(
    () =>
      document.activeElement?.getAttribute("data-session-row") ===
      "00000000-0000-4000-9000-000000000001",
  );
  expect(await defaultRows.first().evaluate((row) => row === document.activeElement)).toBe(true);
  const indices = await page
    .locator("a[data-session-row]")
    .evaluateAll((links) => links.map((link) => Number(link.getAttribute("data-session-index"))));
  expect(indices).toEqual(Array.from({ length: indices.length }, (_, index) => index));

  await showMore("Website redesign").focus();
  await page.keyboard.press("Enter");
  await waitForRows("Website redesign", 8);
  await page.waitForFunction(() =>
    document.activeElement?.textContent?.includes("Website redesign"),
  );
  expect(
    await group("Website redesign")
      .getByRole("button", { name: "Website redesign", exact: true })
      .evaluate((heading) => heading === document.activeElement),
  ).toBe(true);
  const expandedIndices = await page
    .locator("a[data-session-row]")
    .evaluateAll((links) => links.map((link) => Number(link.getAttribute("data-session-index"))));
  expect(expandedIndices).toEqual(
    Array.from({ length: expandedIndices.length }, (_, index) => index),
  );
}, 30_000);

test("All isolates archives in the last collapsed folder and uses archive filing order", async () => {
  await openActive();
  await selectView("Status", "All");
  const archived = group("Archived");
  const heading = archived.getByRole("button", { name: "Archived", exact: true });
  await heading.waitFor();
  expect(await heading.getAttribute("aria-expanded")).toBe("false");
  expect(await rows(archived).count()).toBe(0);
  await waitForRows("Website redesign", 4);
  await waitForRows("Bugfixes", 4);
  expect(
    await page
      .getByRole("region", { name: "Sessions", exact: true })
      .locator(':scope > [role="group"]')
      .last()
      .getAttribute("aria-label"),
  ).toBe("Archived");
  for (const name of ["Default", "Website redesign", "Bugfixes"])
    expect(
      await group(name)
        .getByText(/^Archived /)
        .count(),
    ).toBe(0);
  expect(await archived.getByRole("link", { name: "New chat in Archived" }).count()).toBe(0);
  await heading.click();
  await waitForRows("Archived", 4);
  expect(
    await rows(archived).evaluateAll((links) => links.map((link) => link.textContent)),
  ).toEqual([
    expect.stringContaining("Archived design kickoff"),
    expect.stringContaining("Archived bugfix review"),
    expect.stringContaining("Archived workspace notes"),
    expect.stringContaining("Archived design handoff"),
  ]);
  await capture("all-archived");
  await showMore("Archived", 2).click();
  await waitForRows("Archived", 6);
  expect(await showMore("Archived").count()).toBe(0);
  const archiveCall = (await listCalls()).find((call) => call.options.archivedOnly);
  expect(archiveCall?.options).toMatchObject({
    archiveStatus: "archived",
    parentSessionId: null,
    limit: 50,
  });
  expect(archiveCall?.options.channelId).toBeUndefined();
  expect(archiveCall?.options.sortBy).toBeUndefined();
}, 30_000);

test("Archived filter opens only the archive folder; an archived chat's menu offers no Restore (that is in the chat)", async () => {
  await openActive();
  await selectView("Status", "Archived");
  await waitForRows("Archived", 4);
  const archived = group("Archived");
  expect(
    await archived
      .getByRole("button", { name: "Archived", exact: true })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  expect(await group("Default").count()).toBe(0);
  expect(await group("Website redesign").count()).toBe(0);
  expect(await group("Bugfixes").count()).toBe(0);
  await rows(archived).first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete chat", exact: true }).waitFor();
  expect(await page.getByRole("menuitem", { name: "Restore", exact: true }).count()).toBe(0);
  expect(await page.getByRole("menuitem", { name: /^Archive/ }).count()).toBe(0);
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => window.sessionSidebarQa.archiveCalls)).toEqual([]);
  await selectView("Status", "Active");
  await group("Website redesign").waitFor();
  expect(await group("Archived").count()).toBe(0);
  expect(
    await group("Website redesign").getByText("Archived design kickoff", { exact: true }).count(),
  ).toBe(0);
}, 30_000);

test("a discovered creator auto-hydrates to four before disclosure and expands independently to eight", async () => {
  await openActive();
  await selectView("Group by", "Creator");
  await waitForRows("Jamie Chen", 4);
  await waitForRows("Alex Morgan", 4);
  const calls = await listCalls();
  const discovery = calls.find(
    (call) =>
      !call.options.pinsOnly &&
      call.options.limit === 50 &&
      call.options.channelId === undefined &&
      !call.options.createdBy &&
      call.options.archiveStatus === "active",
  );
  expect(
    discovery?.returnedIds.filter((id) => id.startsWith("00000000-0000-4000-9000-0000000003")),
  ).toHaveLength(1);
  const creatorCall = calls.find((call) => call.options.createdBy?.subjectId === "jamie-preview");
  expect(creatorCall?.returnedIds).toHaveLength(50);
  expect(creatorCall?.options).toMatchObject({
    limit: 50,
    parentSessionId: null,
    archiveStatus: "active",
    createdBy: { kind: "subject", subjectId: "jamie-preview" },
  });
  await capture("creator");
  await showMore("Jamie Chen").click();
  await waitForRows("Jamie Chen", 8);
  expect(await rows(group("Alex Morgan")).count()).toBe(4);
  expect(
    (await listCalls()).filter((call) => call.options.createdBy?.subjectId === "jamie-preview")
      .length,
  ).toBe(calls.filter((call) => call.options.createdBy?.subjectId === "jamie-preview").length);
}, 30_000);

test("an off-page project's first-read error exposes retry and recovers only four rows", async () => {
  await openActive("?scenario=retry&fail=bugfixes");
  const bugfixes = group("Bugfixes");
  const retry = bugfixes.getByRole("button", { name: "Retry sessions in Bugfixes", exact: true });
  await retry.waitFor();
  expect(await rows(bugfixes).count()).toBe(0);
  await bugfixes.getByText("Older sessions in this group didn't load.", { exact: true }).waitFor();
  await retry.click();
  await waitForRows("Bugfixes", 4);
  expect(await retry.count()).toBe(0);
  expect(await rows(group("Website redesign")).count()).toBe(4);
  await showMore("Bugfixes").click();
  await waitForRows("Bugfixes", 8);
  const calls = (await listCalls()).filter((call) => call.options.channelId === bugfixesId);
  expect(calls.map((call) => call.outcome)).toEqual(["error", "success", "success"]);
  expect(calls.every((call) => call.options.limit === 4)).toBe(true);
  expect(calls.map((call) => call.options.cursor)).toEqual([undefined, undefined, "4"]);
}, 30_000);

for (const hints of [false, true])
  test(`Only mine hides other people's chats in every project, hints ${hints ? "on" : "off"}`, async () => {
    await openActive(hints ? "?hints=1" : "");
    if (hints) {
      // A hint naming one Bugfixes chat says nothing about the other projects.
      await page.waitForFunction(() =>
        window.sessionSidebarQa.listCalls.some((call) => call.options.counts === "all"),
      );
      const beforeHint = (await listCalls()).length;
      await page.evaluate(() =>
        window.sessionSidebarQa.hintRemotely(["00000000-0000-4000-9000-000000000201"], []),
      );
      await page.waitForFunction(
        ({ count, channelId }) =>
          window.sessionSidebarQa.listCalls
            .slice(count)
            .some((call) => call.options.channelId === channelId && call.outcome === "success"),
        { count: beforeHint, channelId: bugfixesId },
      );
    }
    const toggleOnlyMine = async () => {
      await page.getByRole("button", { name: /^Session view/ }).click();
      await page.getByRole("menuitemcheckbox", { name: "Only mine", exact: true }).press("Enter");
      await page.keyboard.press("Escape");
    };
    await toggleOnlyMine();
    // Default holds one of Alex's chats; the rest are Jamie's.
    await waitForRows("Default", 1);
    expect(await rows(group("Default")).textContent()).toContain("Workspace planning");
    await waitForRows("Website redesign", 4);
    await toggleOnlyMine();
    await waitForRows("Default", 4);
    if (!hints) return;
    // The switch read each project once; it did not replay the earlier hint.
    const mineReads = (await listCalls()).filter(
      ({ options }) => options.mineOnly && options.channelId !== undefined && !options.cursor,
    );
    expect(mineReads.filter(({ options }) => options.channelId === bugfixesId)).toHaveLength(1);
    expect(mineReads.filter(({ options }) => options.channelId === null)).toHaveLength(1);
  }, 45_000);

test("chats are counted here only while hints name the ones that change", async () => {
  const counts = async () =>
    (await listCalls())
      .filter((call) => call.options.includeTotals)
      .map((call) => call.options.counts);
  await openActive();
  expect(new Set(await counts())).toEqual(new Set([undefined]));
  // The first hint says the stream is up.
  await openActive("?hints=1");
  await page.waitForFunction(() =>
    window.sessionSidebarQa.listCalls.some((call) => call.options.counts === "all"),
  );
  expect((await counts()).at(-1)).toBe("all");
}, 30_000);

test("a hint's chats, also those inside a Site, are the ones counted again", async () => {
  await openActive("?hints=1&counts=1");
  await page.waitForFunction(() =>
    window.sessionSidebarQa.listCalls.some((call) => call.options.counts === "all"),
  );
  const changedId = "00000000-0000-4000-9000-000000000201";
  const insideSiteId = "00000000-0000-4000-9000-00000000ffff";
  const beforeHint = (await listCalls()).length;
  await page.evaluate(
    ([id, siteChatId]) => window.sessionSidebarQa.hintRemotely([id!], [siteChatId!]),
    [changedId, insideSiteId],
  );
  await page.waitForFunction(
    (count) =>
      window.sessionSidebarQa.listCalls
        .slice(count)
        .some((call) => call.options.counts !== undefined),
    beforeHint,
  );
  const counted = (await listCalls())
    .slice(beforeHint)
    .flatMap((call) => (call.options.counts ? [call.options.counts] : []));
  expect(counted[0]).toEqual({ after: "preview", changed: [changedId, insideSiteId], trees: [] });
}, 30_000);

test("a commit hint while Retry is shown rereads the loaded window once Retry succeeds", async () => {
  await openActive("?hints=1");
  const bugfixes = group("Bugfixes");
  await showMore("Bugfixes").click();
  await waitForRows("Bugfixes", 8);
  // Bugfix conversation 6 arrived with the second page.
  const archivedId = "00000000-0000-4000-9000-000000000206";
  const archived = bugfixes.locator(`a[data-session-row="${archivedId}"]`);
  await archived.waitFor();
  await page.evaluate((channelId) => {
    window.sessionSidebarQa.failChannelId = channelId;
    window.sessionSidebarQa.failCursor = "8";
  }, bugfixesId);
  await showMore("Bugfixes").click();
  const retry = bugfixes.getByRole("button", { name: "Retry sessions in Bugfixes", exact: true });
  await retry.waitFor();

  // Another device archives an already loaded row. Its commit hint reaches
  // the sidebar while the explicit page failure owns this group.
  const beforeHint = (await listCalls()).length;
  await page.evaluate((id) => window.sessionSidebarQa.archiveRemotely(id), archivedId);
  await page.waitForFunction((count) => {
    const reads = window.sessionSidebarQa.listCalls.slice(count);
    return (
      reads.some((call) => call.options.pinsOnly) &&
      reads.some((call) => !call.options.pinsOnly && call.options.channelId === undefined)
    );
  }, beforeHint);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  const bugfixReads = async () =>
    (await listCalls()).slice(beforeHint).filter((call) => call.options.channelId === bugfixesId);
  // The quiet reconciliation does not consume the explicit retry: the cached
  // rows and the Retry control stay, and nothing rereads the group yet.
  expect(await retry.count()).toBe(1);
  expect(await archived.count()).toBe(1);
  expect(await bugfixReads()).toEqual([]);

  await retry.click();
  await showMore("Bugfixes").waitFor();
  // The hint stayed dirty, so the settled retry rereads the loaded window once.
  await archived.waitFor({ state: "detached" });
  const reads = await bugfixReads();
  expect(reads.map((call) => [call.options.cursor ?? null, call.outcome])).toEqual([
    ["8", "success"],
    [null, "success"],
  ]);
  expect(reads[1]!.options.limit).toBe(12);
  expect(reads[1]!.returnedIds).not.toContain(archivedId);
  // The retry keeps its visible window: the next loaded row fills the gap.
  await waitForRows("Bugfixes", 8);
  expect(
    await rows(bugfixes).evaluateAll((links) =>
      links.map((link) => link.getAttribute("data-session-row")!.slice(-3)),
    ),
  ).toEqual(["201", "202", "203", "204", "205", "207", "208", "209"]);
  expect(await retry.count()).toBe(0);
}, 30_000);

test("Show more during a quiet refresh does not leave an archived chat behind", async () => {
  await openActive("?hints=1");
  const bugfixes = group("Bugfixes");
  await page.waitForFunction(() =>
    window.sessionSidebarQa.listCalls.some((call) => call.options.counts === "all"),
  );
  const archivedId = "00000000-0000-4000-9000-000000000202";
  const archived = bugfixes.locator(`a[data-session-row="${archivedId}"]`);
  await archived.waitFor();
  // Another device archives the chat; the reread for its hint is held open.
  await page.evaluate(
    ({ channelId, id }) => {
      window.sessionSidebarQa.holdChannelId = channelId;
      window.sessionSidebarQa.holdChannelCursor = null;
      window.sessionSidebarQa.heldPageStarted = false;
      window.sessionSidebarQa.archiveRemotely(id);
    },
    { channelId: bugfixesId, id: archivedId },
  );
  await page.waitForFunction(() => window.sessionSidebarQa.heldPageStarted);

  await showMore("Bugfixes").click();
  await archived.waitFor({ state: "detached" });
  await waitForRows("Bugfixes", 8);
  await page.evaluate(() => window.sessionSidebarQa.releaseHeldPage());
  await waitForRows("Bugfixes", 8);
  expect(await archived.count()).toBe(0);
}, 30_000);

test("a failed quiet refresh retried during an explicit read rereads the window once that read settles", async () => {
  // Only the quiet-refresh retry cadence is advanced; every other timer runs normally.
  await page.clock.install();
  await openActive("?hints=1");
  const bugfixes = group("Bugfixes");
  await showMore("Bugfixes").click();
  await waitForRows("Bugfixes", 8);
  const archivedId = "00000000-0000-4000-9000-000000000206";
  const archived = bugfixes.locator(`a[data-session-row="${archivedId}"]`);
  await archived.waitFor();

  // Another device archives a loaded row; the quiet window refresh for its hint fails.
  const beforeHint = (await listCalls()).length;
  const bugfixReads = async () =>
    (await listCalls()).slice(beforeHint).filter((call) => call.options.channelId === bugfixesId);
  await page.evaluate((channelId) => {
    window.sessionSidebarQa.failChannelId = channelId;
    window.sessionSidebarQa.failCursor = null;
  }, bugfixesId);
  await page.evaluate((id) => window.sessionSidebarQa.archiveRemotely(id), archivedId);
  await page.waitForFunction(
    ({ count, channelId }) =>
      window.sessionSidebarQa.listCalls
        .slice(count)
        .some((call) => call.options.channelId === channelId && call.outcome === "error"),
    { count: beforeHint, channelId: bugfixesId },
  );
  // A failed background refresh keeps the rows and the ordinary disclosure.
  await showMore("Bugfixes").waitFor();
  expect(await archived.count()).toBe(1);

  // Its retry falls due while an explicit read owns the group.
  await page.evaluate((channelId) => {
    window.sessionSidebarQa.holdChannelId = channelId;
    window.sessionSidebarQa.holdChannelCursor = "8";
    window.sessionSidebarQa.heldPageStarted = false;
  }, bugfixesId);
  await showMore("Bugfixes").click();
  await page.waitForFunction(() => window.sessionSidebarQa.heldPageStarted);
  await page.clock.fastForward(15_000);
  expect((await bugfixReads()).map((call) => call.options.cursor ?? null)).toEqual([null, "8"]);
  await page.evaluate(() => window.sessionSidebarQa.releaseHeldPage());

  // The skipped retry left the window dirty: it is reread once the explicit read settles.
  await archived.waitFor({ state: "detached" });
  const reads = await bugfixReads();
  expect(reads.map((call) => [call.options.cursor ?? null, call.outcome])).toEqual([
    [null, "error"],
    ["8", "success"],
    [null, "success"],
  ]);
  expect(reads[2]!.options.limit).toBe(12);
  expect(reads[2]!.returnedIds).not.toContain(archivedId);
  // The settled disclosure keeps its four new rows; the next row fills the gap.
  await waitForRows("Bugfixes", 12);
  expect(
    await rows(bugfixes).evaluateAll((links) =>
      links.map((link) => link.getAttribute("data-session-row")!.slice(-3)),
    ),
  ).toEqual(["201", "202", "203", "204", "205", "207", "208", "209", "210", "211", "212", "213"]);
}, 30_000);

test("mobile width preserves four-row disclosure and the actual view menu without overflow", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openActive();
  const sidebar = page.getByRole("complementary", { name: "Workspace sidebar" });
  expect(Math.round((await sidebar.boundingBox())!.width)).toBe(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await capture("mobile");
  await showMore("Bugfixes").click();
  await waitForRows("Bugfixes", 8);
  expect(await rows(group("Website redesign")).count()).toBe(4);
  await selectView("Status", "All");
  const heading = group("Archived").getByRole("button", { name: "Archived", exact: true });
  await heading.waitFor();
  expect(await heading.getAttribute("aria-expanded")).toBe("false");
  await heading.click();
  await waitForRows("Archived", 4);
  await heading.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
}, 30_000);

test("a cold archived root loads its archived child on expansion and includes it in keyboard order", async () => {
  await openActive("?scenario=archived-child");
  await selectView("Status", "Archived");
  await waitForRows("Archived", 4);
  const archived = group("Archived");
  const rootId = "00000000-0000-4000-9000-000000000401";
  const childId = "00000000-0000-4000-9000-000000000801";
  expect(await archived.getByText("Archived design investigation", { exact: true }).count()).toBe(
    0,
  );
  expect((await listCalls()).some((call) => call.options.parentSessionId === rootId)).toBe(false);

  await archived.getByRole("button", { name: "Expand spawned sessions", exact: true }).click();
  await archived.getByText("Archived design investigation", { exact: true }).waitFor();
  await waitForRows("Archived", 5);
  const childCalls = (await listCalls()).filter((call) => call.options.parentSessionId === rootId);
  expect(childCalls).toHaveLength(1);
  expect(childCalls[0]).toMatchObject({
    options: { parentSessionId: rootId, limit: 50, archiveStatus: "archived" },
    returnedIds: [childId],
    nextCursor: null,
  });
  await archived.locator(`a[data-session-row="${rootId}"]`).focus();
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(
    (id) => document.activeElement?.getAttribute("data-session-row") === id,
    childId,
  );
  await archived.getByRole("button", { name: "Collapse spawned sessions", exact: true }).click();
  await waitForRows("Archived", 4);
  await archived.getByRole("button", { name: "Expand spawned sessions", exact: true }).click();
  await waitForRows("Archived", 5);
  expect(
    (await listCalls()).filter((call) => call.options.parentSessionId === rootId),
  ).toHaveLength(1);
}, 30_000);

test("one Active disclosure traverses overlapping and sparse fifty-row pages to fill four new roots", async () => {
  await page.goto(`${url}?scenario=sparse-active`);
  await selectView("Group by", "Last activity");
  await waitForRows("Active", 4);
  const peers = async () =>
    page
      .getByRole("region", { name: "Sessions", exact: true })
      .locator(':scope > [role="group"]')
      .evaluateAll((groups) =>
        groups
          .filter((folder) => folder.getAttribute("aria-label") !== "Active")
          .map((folder) => ({
            label: folder.getAttribute("aria-label"),
            ids: [...folder.querySelectorAll("a[data-session-row]")].map((row) =>
              row.getAttribute("data-session-row"),
            ),
          })),
      );
  const beforePeers = await peers();
  const beforeCalls = (await listCalls()).length;
  await showMore("Active").click();
  await waitForRows("Active", 8);
  expect(await showMore("Active").count()).toBe(0);
  expect(await peers()).toEqual(beforePeers);
  expect(
    await rows(group("Active")).evaluateAll((links) => links.map((link) => link.textContent)),
  ).toEqual([
    expect.stringContaining("Sparse workstream 1"),
    expect.stringContaining("Sparse workstream 11"),
    expect.stringContaining("Sparse workstream 21"),
    expect.stringContaining("Sparse workstream 31"),
    expect.stringContaining("Sparse workstream 111"),
    expect.stringContaining("Sparse workstream 186"),
    expect.stringContaining("Sparse workstream 202"),
    expect.stringContaining("Sparse workstream 210"),
  ]);
  const calls = (await listCalls()).slice(beforeCalls);
  expect(calls.map((call) => call.options.cursor ?? null)).toEqual([
    null,
    "50",
    "100",
    "150",
    "200",
  ]);
  expect(
    calls.every(
      (call) =>
        call.options.limit === 50 &&
        call.options.archiveStatus === "active" &&
        call.options.parentSessionId === null &&
        call.options.channelId === undefined,
    ),
  ).toBe(true);
  expect(calls.map((call) => call.returnedIds.length)).toEqual([50, 50, 50, 50, 10]);
}, 30_000);

async function openKeyboardFocus(visibleCount: number) {
  // Keep all 106 recent fixtures in Today, including when CI runs at midnight.
  // Fix only the wall clock; loading and keyboard timers still run normally.
  const noon = await page.evaluate(() => {
    const date = new Date();
    date.setHours(12, 0, 0, 0);
    return date.getTime();
  });
  await page.clock.setFixedTime(noon);
  // Control hints isolate keyboard disclosure from the unrelated 15-second fallback poll.
  await page.goto(`${url}?scenario=keyboard-focus&hints=1`);
  await waitForRows("Today", 4);
  for (let count = 8; count <= visibleCount; count += 4) {
    await showMore("Today").click();
    await waitForRows("Today", count);
  }
}

async function holdTodayPage(cursor: string, fail = false) {
  await page.evaluate(
    ({ cursor: nextCursor, fail: shouldFail }) => {
      window.sessionSidebarQa.holdTodayCursor = nextCursor;
      window.sessionSidebarQa.heldPageStarted = false;
      window.sessionSidebarQa.failTodayCursor = shouldFail ? nextCursor : null;
    },
    { cursor, fail },
  );
}

async function waitForHeldTodayPage() {
  await page.waitForFunction(() => window.sessionSidebarQa.heldPageStarted);
  expect(
    await group("Today")
      .getByRole("button", { name: "Loading sessions in Today", exact: true })
      .isDisabled(),
  ).toBe(true);
}

async function releaseTodayPage() {
  await page.evaluate(() => window.sessionSidebarQa.releaseHeldPage());
}

test("keyboard retry keeps its visible window and recovers disclosure focus before final four-plus-two exhaustion", async () => {
  await openKeyboardFocus(100);
  const todayCalls = (await listCalls()).filter((call) => call.options.updatedFrom);
  expect(todayCalls.map((call) => call.options.cursor ?? null)).toEqual([null, "50"]);
  expect(todayCalls.map((call) => call.returnedIds.length)).toEqual([50, 50]);
  expect(todayCalls.every((call) => call.options.limit === 50)).toBe(true);

  await holdTodayPage("100", true);
  await showMore("Today").focus();
  await page.keyboard.press("Enter");
  await waitForHeldTodayPage();
  await releaseTodayPage();
  const retry = group("Today").getByRole("button", {
    name: "Retry sessions in Today",
    exact: true,
  });
  await retry.waitFor();
  expect(await rows(group("Today")).count()).toBe(100);
  const retryElement = await retry.elementHandle();

  await holdTodayPage("100");
  await retry.focus();
  await page.keyboard.press("Enter");
  await waitForHeldTodayPage();
  await releaseTodayPage();
  const reveal = showMore("Today");
  await reveal.waitFor();
  expect(await rows(group("Today")).count()).toBe(100);
  const finalPageCalls = (await listCalls()).filter(
    (call) => call.options.updatedFrom && call.options.cursor === "100",
  );
  expect(finalPageCalls.map((call) => call.outcome)).toEqual(["error", "success"]);
  expect(finalPageCalls[1]).toMatchObject({
    options: { limit: 50 },
    nextCursor: null,
  });
  expect(finalPageCalls[1]!.returnedIds).toHaveLength(6);
  await reveal.and(page.locator(":focus")).waitFor();
  expect(await retryElement!.evaluate((element) => element === document.activeElement)).toBe(true);
  if (screenshots) {
    await reveal.scrollIntoViewIfNeeded();
    await page.mouse.move((page.viewportSize()?.width ?? 1160) - 10, 10);
    await page.getByText("Created by Alex Morgan", { exact: true }).waitFor({ state: "hidden" });
  }
  await capture("retry-focus");

  await page.keyboard.press("Enter");
  await waitForRows("Today", 104);
  const lastTwo = showMore("Today", 2);
  await lastTwo.and(page.locator(":focus")).waitFor();
  await page.keyboard.press("Enter");
  await waitForRows("Today", 106);
  expect(await lastTwo.count()).toBe(0);
  await page.waitForFunction(() => document.activeElement?.id === "session-group-today");
  expect((await listCalls()).filter((call) => call.options.updatedFrom).length).toBe(
    todayCalls.length + 2,
  );
}, 30_000);

test("keyboard page failure recovers the surviving Retry control without disclosing rows", async () => {
  await openKeyboardFocus(48);
  await holdTodayPage("50", true);
  await showMore("Today").focus();
  await page.keyboard.press("Enter");
  await waitForHeldTodayPage();
  await releaseTodayPage();
  await group("Today")
    .getByRole("button", { name: "Retry sessions in Today", exact: true })
    .and(page.locator(":focus"))
    .waitFor();
  expect(await rows(group("Today")).count()).toBe(48);
}, 30_000);

for (const blurMovedFocus of [false, true]) {
  test(`pending continuation does not steal moved focus${blurMovedFocus ? " even after it returns to BODY" : ""}`, async () => {
    await openKeyboardFocus(48);
    await holdTodayPage("50");
    await showMore("Today").focus();
    await page.keyboard.press("Enter");
    await waitForHeldTodayPage();
    const view = page.getByRole("button", { name: /^Session view/ });
    await view.focus();
    if (blurMovedFocus) await view.evaluate((element) => element.blur());
    await releaseTodayPage();
    await waitForRows("Today", 52);
    // Observe the focus-restoration frame, not only the row commit before it.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    if (blurMovedFocus)
      expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
    else expect(await view.evaluate((element) => element === document.activeElement)).toBe(true);
    expect(await showMore("Today").count()).toBe(1);
  }, 30_000);
}

test("stale pagination completion does not restore focus or grow a new browse generation", async () => {
  await openKeyboardFocus(48);
  await holdTodayPage("50");
  await showMore("Today").focus();
  await page.keyboard.press("Enter");
  await waitForHeldTodayPage();
  await selectView("Status", "All");
  await waitForRows("Today", 4);
  const view = page.getByRole("button", { name: /^Session view/ });
  // Finish the menu's deferred focus handoff before testing stale pagination.
  await view.and(page.locator(":focus")).waitFor();
  await view.evaluate((element) => element.blur());
  await releaseTodayPage();
  await page.waitForFunction(() =>
    window.sessionSidebarQa.listCalls.some(
      (call) =>
        call.options.updatedFrom && call.options.cursor === "50" && call.returnedIds.length === 50,
    ),
  );
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  expect(await rows(group("Today")).count()).toBe(4);
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
}, 30_000);

test("a chat's unread reply shows over its working sub-sessions, which still say so", async () => {
  const row = (number: number) =>
    page.locator(
      `a[data-session-row="00000000-0000-4000-9000-${String(number).padStart(12, "0")}"]`,
    );
  const marker = (number: number) => row(number).locator("[data-session-row-metadata] [title]");
  for (const desktop of ["browser", "macos"]) {
    for (const theme of ["light", "dark"]) {
      await page.goto(`${url}?scenario=unread-reply&theme=${theme}&desktop=${desktop}`);
      await row(4001).waitFor();
      // The disclosure is remembered across the reloads below.
      const more = page.getByRole("button", { name: /^Show 3\smore sessions/ });
      if (await more.count()) await more.click();
      await row(4009).waitFor();

      // The manager answered while two workers run and it waits on them.
      expect(await marker(4001).getAttribute("title")).toBe("1 unread · 2 working");
      expect(await marker(4001).locator(".bg-og-session-update").count()).toBe(1);
      expect(await marker(4001).locator(".animate-og-tw-spin, .lucide-hourglass").count()).toBe(0);
      expect(await row(4001).getAttribute("aria-label")).toContain("1 unread · 2 working");
      // The same with a worker running.
      expect(await marker(4004).getAttribute("title")).toBe("1 unread · 1 working");
      // Its own turn keeps the spinner: progress posted mid-turn is not the answer.
      expect(await marker(4005).getAttribute("title")).toBe("1 working");
      expect(await marker(4005).locator(".animate-og-tw-spin").count()).toBe(1);
      // Without an unread reply the row still shows the work.
      expect(await marker(4006).getAttribute("title")).toBe("1 working");
      expect(await marker(4006).locator(".animate-og-tw-spin").count()).toBe(1);
      expect(await marker(4008).locator(".lucide-hourglass").count()).toBe(1);
      // Something that needs you still comes first.
      expect(await marker(4007).getAttribute("title")).toBe("1 needs you");
      expect(await marker(4009).getAttribute("title")).toBe("1 unread");
      await capture(`unread-reply-${desktop}-${theme}`);

      // Expanded, each worker keeps its own spinner.
      await row(4001)
        .locator("xpath=..")
        .getByRole("button", { name: "Expand spawned sessions" })
        .click();
      await row(4002).waitFor();
      // Focus on the toggle swaps the row's metadata for its quick actions.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      for (const worker of [4002, 4003])
        expect(await marker(worker).locator(".animate-og-tw-spin").count()).toBe(1);
      await capture(`unread-reply-${desktop}-${theme}-expanded`);
      await row(4001)
        .locator("xpath=..")
        .getByRole("button", { name: "Collapse spawned sessions" })
        .click();
      await row(4002).waitFor({ state: "detached" });
    }
  }
}, 60_000);

test("an idle parent of paused workers is not shown paused; its workers are", async () => {
  const row = (number: number) =>
    page.locator(
      `a[data-session-row="00000000-0000-4000-9000-${String(number).padStart(12, "0")}"]`,
    );
  const paused = (number: number) => row(number).locator("[data-og-rail-paused]");
  await page.goto(`${url}?scenario=paused&theme=light`);
  await row(5007).waitFor();
  await page.mouse.move(1150, 10);

  // Pinned, finished and never paused itself; all three of its workers are paused.
  expect(await paused(5007).count()).toBe(0);
  expect(await row(5007).locator("[data-session-row-metadata] [title]").count()).toBe(0);
  expect(await row(5007).getAttribute("aria-label")).not.toContain("paused");
  // A paused manager holding its workers' parked work, and a chat's own parked turn, still show it.
  expect(await paused(5003).count()).toBe(1);
  expect(await paused(5002).count()).toBe(1);
  await capture("paused-parent-collapsed");

  // The workers' pause is still one hover away, and on each worker's own row.
  await row(5007).hover();
  const card = page.locator("[data-session-row-hover-details]");
  await card.waitFor();
  expect(await card.innerText()).toContain("3 sub-agents · 3 paused");
  await page.mouse.move(1150, 10);
  await card.waitFor({ state: "detached" });
  await row(5007)
    .locator("xpath=..")
    .getByRole("button", { name: "Expand spawned sessions" })
    .click();
  await row(5008).waitFor();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (const worker of [5008, 5009, 5010]) expect(await paused(worker).count()).toBe(1);
  expect(await paused(5007).count()).toBe(0);
  await capture("paused-parent-expanded");
}, 30_000);

test("the row hover explains status, model and activity from the compact list row", async () => {
  await page.goto(`${url}?scenario=hover&theme=light`);
  const row = (number: number) =>
    page.locator(
      `a[data-session-row="00000000-0000-4000-9000-${String(number).padStart(12, "0")}"]`,
    );
  const card = page.locator("[data-session-row-hover-details]");

  await row(3001).hover();
  await card.waitFor();
  const working = await card.innerText();
  expect(working).toContain("Astra strategy takeover - preserve and improve Grocery Bot");
  expect(working).toContain("Working");
  expect(working).toContain("GPT-6 Astra · Max reasoning");
  expect(working).toContain("5 sub-agents · 1 needs you · 1 unread failure · 2 running · 1 paused");
  expect(working).toContain("2 background commands running");
  expect(working).not.toMatch(/\b0 /);
  await capture("hover-working");
  // The card is not announced; the row describes the same facts instead.
  const description = await row(3001).evaluate((link) =>
    (link.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" "),
  );
  expect(description).toContain("GPT-6 Astra, Max reasoning");
  expect(description).toContain("5 sub-agents, 1 needs you, 1 unread failure, 2 running, 1 paused");

  // Keyboard focus opens the same card for the roving row.
  await page.mouse.move(1150, 10);
  await card.waitFor({ state: "detached" });
  await row(3003).focus();
  await card.waitFor();
  const waiting = await card.innerText();
  // The fixture deadline is relative to the wall clock, so near midnight it
  // lands on the next day and the label reads "tomorrow, HH:MM".
  expect(waiting).toMatch(/Next check (?:at|tomorrow,) \d{2}:\d{2}/);
  expect(waiting).toContain("Waiting for the nightly import to finish");

  await page.mouse.move(1150, 10);
  await row(3004).focus();
  await row(3004)
    .locator("xpath=..")
    .getByRole("button", { name: "Expand spawned sessions" })
    .click();
  await row(3005).hover();
  await page.waitForFunction(() =>
    document
      .querySelector("[data-session-row-hover-details]")
      ?.textContent?.includes("Paused through"),
  );
  expect(await card.innerText()).toContain("Paused through Grocery Bot setup");

  // On a phone-width rail the card opens below the row and stays on screen.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}?scenario=hover&theme=light`);
  await row(3002).hover();
  await card.waitFor();
  const box = (await page.locator("[data-slot=hover-card-content]").boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(await card.innerText()).toContain("Waiting on you for 24 min");
}, 30_000);

const usageSiteId = "00000000-0000-4000-a000-000000000001";
const checklistSiteId = "00000000-0000-4000-a000-000000000004";
const conversationId = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;
const sidebar = () => page.getByRole("complementary", { name: "Workspace sidebar" });
const sitePanel = () => page.getByRole("complementary", { name: "Chat", exact: true });
const siteRow = (title: string) =>
  sidebar().getByRole("link", { name: new RegExp(`^Open ${title}\\. App`) });
const railConversation = (title: string) =>
  sidebar().getByRole("link", { name: new RegExp(`^Open ${title}\\.`) });
const usageConversations = [
  "Time filters across all graphs",
  "Weekly active users by plan",
  "Export usage to CSV",
];

/** Each conversation is listed exactly once, and still is after the rail settles. */
async function expectEachConversationOnce(titles: string[]) {
  const counts = () => Promise.all(titles.map((title) => railConversation(title).count()));
  const deadline = Date.now() + 5_000;
  while ((await counts()).some((count) => count !== 1) && Date.now() < deadline)
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  expect(await counts()).toEqual(titles.map(() => 1));
}

test("with apps not grouped, the list waits for that choice instead of drawing app rows first", async () => {
  await page.goto(`${url}?scenario=sites&theme=light&appRows=pending`, { timeout: 60_000 });
  await sidebar().locator(".animate-og-tw-pulse").first().waitFor();
  // Record every Site row the list ever draws from here on.
  await page.evaluate(() => {
    const seen = { siteRows: 0 };
    Object.assign(window, { appRowsSeen: seen });
    new MutationObserver(() => {
      seen.siteRows = Math.max(seen.siteRows, document.querySelectorAll("[data-site-row]").length);
    }).observe(document.body, { childList: true, subtree: true });
  });
  // The list reads meanwhile but draws nothing until the choice is known.
  await page.waitForTimeout(500);
  expect(await sidebar().locator("[data-site-row], a[data-session-row]").count()).toBe(0);
  await page.evaluate(() =>
    (
      window as unknown as { sessionSidebarAppRows: (value: boolean) => void }
    ).sessionSidebarAppRows(false),
  );
  // An app's chats are ordinary chats; no app row was ever drawn.
  await railConversation("Time filters across all graphs").waitFor();
  expect(await siteRow("Opengeni usage").count()).toBe(0);
  expect(
    await page.evaluate(
      () => (window as unknown as { appRowsSeen: { siteRows: number } }).appRowsSeen.siteRows,
    ),
  ).toBe(0);
}, 60_000);

const appsSection = () => sidebar().getByRole("region", { name: "Apps", exact: true });
const sessionsList = () => sidebar().getByRole("region", { name: "Sessions", exact: true });

test("with apps in their own section, Apps is a peer section below Sessions", async () => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await page.goto(`${url}?scenario=sites&theme=light&apps=section`, { timeout: 60_000 });
  await railConversation("Slack community connection test").waitFor();
  await appsSection().locator("[data-site-row]").first().waitFor();
  // Sessions leaves the apps out, their chats with them; Apps lists only apps.
  expect(await sessionsList().locator("[data-site-row]").count()).toBe(0);
  for (const title of usageConversations)
    expect(
      await sessionsList()
        .getByRole("link", { name: new RegExp(`^Open ${title}\\.`) })
        .count(),
    ).toBe(0);
  expect(await appsSection().locator("a[data-session-row]:not([data-site-row] a)").count()).toBe(0);
  expect(await appsSection().locator("[data-site-row]").count()).toBe(4);
  // Below Sessions, with the same header and no divider; four apps need no Show more.
  const header = (name: string) =>
    sidebar()
      .locator("span")
      .filter({ hasText: new RegExp(`^${name}$`) })
      .first();
  const style = (name: string) =>
    header(name).evaluate((node) => {
      const css = getComputedStyle(node);
      return [css.fontSize, css.fontWeight, css.color, node.getBoundingClientRect().left];
    });
  expect(await style("Apps")).toEqual(await style("Sessions"));
  const appsBox = (await appsSection().boundingBox())!;
  const sessionsBox = (await sessionsList().boundingBox())!;
  expect(appsBox.y).toBeGreaterThanOrEqual(sessionsBox.y + sessionsBox.height);
  expect(appsBox.y - (sessionsBox.y + sessionsBox.height)).toBeLessThan(16);
  expect(
    await appsSection().evaluate((node) => {
      const css = getComputedStyle(node);
      return [css.borderTopWidth, css.borderBottomWidth];
    }),
  ).toEqual(["0px", "0px"]);
  expect(
    await appsSection()
      .getByRole("button", { name: /^Show / })
      .count(),
  ).toBe(0);
  // An app's chats open under it, in the Apps section.
  await appsSection()
    .getByRole("button", { name: "Expand 3 conversations from Opengeni usage", exact: true })
    .click();
  for (const title of usageConversations)
    await appsSection()
      .getByRole("link", { name: new RegExp(`^Open ${title}\\.`) })
      .waitFor();
  // The keyboard moves through its chats, and on from Sessions into the section.
  const appChat = (title: string) =>
    appsSection().getByRole("link", { name: new RegExp(`^Open ${title}\\.`) });
  await appChat(usageConversations[0]!).focus();
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(
    () => document.activeElement?.closest("[data-sessions-apps-section]") !== null,
  );
  expect(
    await appChat(usageConversations[1]!).evaluate((row) => row === document.activeElement),
  ).toBe(true);
  await sessionsList().locator("a[data-session-row]").last().focus();
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(
    () => document.activeElement?.closest("[data-sessions-apps-section]") !== null,
  );
  expect(
    await appsSection()
      .locator("a[data-session-row]")
      .first()
      .evaluate((row) => row === document.activeElement),
  ).toBe(true);

  // The view menu moves apps back into Sessions: no Apps section, app rows in the list.
  await page.getByRole("button", { name: /^Session view/ }).click();
  await page.getByRole("menuitem", { name: /^Apps/ }).click();
  await page.getByRole("menuitemradio", { name: "In Sessions", exact: true }).click();
  await sessionsList().locator("[data-site-row]").first().waitFor();
  expect(await appsSection().count()).toBe(0);
  // And Own section brings it back.
  await page.getByRole("button", { name: /^Session view/ }).click();
  await page.getByRole("menuitem", { name: /^Apps/ }).click();
  await page.getByRole("menuitemradio", { name: "Own section", exact: true }).click();
  await appsSection().locator("[data-site-row]").first().waitFor();
  expect(await sessionsList().locator("[data-site-row]").count()).toBe(0);
}, 90_000);

test("the Apps section shows its first five apps and Show more for the rest", async () => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await page.goto(`${url}?scenario=sites&theme=light&apps=section&manyApps=1`, {
    timeout: 60_000,
  });
  await appsSection().locator("[data-site-row]").first().waitFor();
  expect(await appsSection().locator("[data-site-row]").count()).toBe(5);
  // Five apps and Show more stay in view below Sessions without scrolling.
  await railConversation("Slack community connection test").waitFor();
  const more = appsSection().getByRole("button", { name: "Show 2 more apps", exact: true });
  const moreBox = (await more.boundingBox())!;
  expect(moreBox.y + moreBox.height).toBeLessThanOrEqual(900);
  expect(await more.textContent()).toBe("Show 2 more");
  await capture("apps-section-more");
  const title = appsSection().locator('span[id$="-title"]');
  // Nothing to collapse yet: neither the title nor Show more offers Show less.
  await title.click({ button: "right" });
  expect(await showLessItem().count()).toBe(0);
  await page.keyboard.press("Escape");
  await more.click({ button: "right" });
  expect(await showLessItem().count()).toBe(0);
  await page.keyboard.press("Escape");
  await more.click();
  await appsSection().locator("[data-site-row]").nth(6).waitFor();
  expect(await appsSection().locator("[data-site-row]").count()).toBe(7);
  // Every app is shown: no visible control, and Show less is in the title's menu.
  expect(await appsSection().getByRole("button", { name: /Show/ }).count()).toBe(0);
  await capture("apps-section-all");
  await title.click({ button: "right" });
  await showLessItem().click();
  await more.waitFor();
  expect(await appsSection().locator("[data-site-row]").count()).toBe(5);
  // On touch, a long-press on the title opens the same menu.
  await more.click();
  await appsSection().locator("[data-site-row]").nth(6).waitFor();
  const box = (await title.boundingBox())!;
  await title.dispatchEvent("pointerdown", {
    pointerType: "touch",
    isPrimary: true,
    bubbles: true,
    clientX: box.x + 10,
    clientY: box.y + box.height / 2,
  });
  await showLessItem().click();
  await more.waitFor();
  expect(await appsSection().locator("[data-site-row]").count()).toBe(5);
}, 90_000);

test("with an Apps section, Sessions still fills the rail's spare height", async () => {
  await page.setViewportSize({ width: 1160, height: 1400 });
  for (const apps of ["hidden", "section"]) {
    await page.goto(`${url}?scenario=sites&theme=light&apps=${apps}&fill=1`, { timeout: 60_000 });
    await railConversation("Slack community connection test").waitFor();
    // Every Default chat loads to use the spare height; none waits behind Show more.
    await page.waitForFunction(
      () =>
        !document.querySelector(
          '[role="group"][aria-label="Default"] button[aria-label^="Show "]',
        ) &&
        ![...document.querySelectorAll('[role="group"][aria-label="Default"] button')].some(
          (button) => /^Show \d+ more/.test(button.textContent ?? ""),
        ),
    );
  }
  await appsSection().locator("[data-site-row]").first().waitFor();
  // Filling leaves room for the Apps section below it.
  const appsBox = (await appsSection().boundingBox())!;
  expect(appsBox.y + appsBox.height).toBeLessThanOrEqual(1400);
}, 90_000);

test("the Apps section at desktop and phone widths", async () => {
  for (const [name, size] of [
    ["desktop", { width: 1160, height: 900 }],
    ["narrow", { width: 390, height: 844 }],
  ] as const) {
    await page.setViewportSize(size);
    await page.goto(`${url}?scenario=sites&theme=light&apps=section`, { timeout: 60_000 });
    await railConversation("Slack community connection test").waitFor();
    await appsSection().locator("[data-site-row]").first().waitFor();
    // Its header and rows fit the sidebar's width.
    const fits = await appsSection().evaluate((node) => {
      const box = node.getBoundingClientRect();
      return [...node.querySelectorAll("a, button")].every((child) => {
        const inner = child.getBoundingClientRect();
        return inner.width === 0 || (inner.left >= box.left - 1 && inner.right <= box.right + 1);
      });
    });
    expect(fits).toBe(true);
    await capture(`apps-section-${name}`);
  }
}, 60_000);

test("the Apps section follows the list's view: every grouping, Needs you and Archived", async () => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await page.goto(`${url}?scenario=sites&theme=light&apps=section`, { timeout: 60_000 });
  await appsSection().locator("[data-site-row]").first().waitFor();
  for (const grouping of ["Last activity", "Created date", "Creator", "None", "Project"]) {
    await selectView("Group by", grouping);
    await appsSection()
      .getByRole("link", { name: /^Open Opengeni usage\. App/ })
      .waitFor();
    expect(await sessionsList().locator("[data-site-row]").count()).toBe(0);
  }
  // Archived lists no apps, and Needs you only apps with a chat that needs
  // the person (none here): the section takes no room then.
  for (const status of ["Archived", "Needs you"]) {
    await selectView("Status", status);
    await appsSection().waitFor({ state: "detached" });
    expect(await siteRow("Opengeni usage").count()).toBe(0);
  }
  await selectView("Status", "Active");
  await appsSection().locator("[data-site-row]").first().waitFor();
}, 90_000);

test("the Apps section lists an app once when its chats are in several projects", async () => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await page.goto(`${url}?scenario=sites&theme=light&apps=section&splitApp=1`, {
    timeout: 60_000,
  });
  await appsSection().locator("[data-site-row]").first().waitFor();
  await selectView("Group by", "Project");
  await appsSection()
    .getByRole("button", { name: "Expand 3 conversations from Opengeni usage", exact: true })
    .click();
  expect(
    await appsSection()
      .getByRole("link", { name: /^Open Opengeni usage\. App/ })
      .count(),
  ).toBe(1);
  // Its chats from both projects open under the one row.
  for (const title of usageConversations)
    await appsSection()
      .getByRole("link", { name: new RegExp(`^Open ${title}\\.`) })
      .waitFor();
}, 90_000);

test("a Site row keeps its conversations nested whichever session is selected", async () => {
  await page.goto(`${url}?scenario=sites&theme=light`);
  await siteRow("Opengeni usage").waitFor();
  // Its newest conversation is 2 minutes old, but its row sits at its last
  // publish: below a chat active an hour ago.
  expect(
    await page.evaluate(() =>
      [
        ...document.querySelectorAll(
          '[role="group"][aria-label="Default"] :is(a[data-session-row], [data-site-row] a)',
        ),
      ]
        .slice(0, 2)
        .map((row) => row.getAttribute("aria-label")?.split(".")[0]),
    ),
  ).toEqual(["Open Slack community connection test", "Open Opengeni usage"]);
  // Collapsed by default with a count; nothing from the Site at the top level.
  for (const title of usageConversations) expect(await railConversation(title).count()).toBe(0);
  await sidebar()
    .getByRole("button", { name: "Expand 3 conversations from Opengeni usage", exact: true })
    .click();
  for (const title of usageConversations) await railConversation(title).waitFor();
  // Opening a nested conversation and then another session leaves the Site's
  // conversations where they are.
  const currentUrl = page.url();
  await railConversation("Export usage to CSV").click();
  await page.waitForURL((next) => next.toString() !== currentUrl);
  await expectEachConversationOnce(usageConversations);
  const nestedUrl = page.url();
  await railConversation("Slack community connection test").click();
  await page.waitForURL(
    (next) => next.toString() !== nestedUrl && /\/sessions\//u.test(next.toString()),
  );
  await siteRow("Opengeni usage").waitFor();
  expect(await siteRow("Opengeni usage").count()).toBe(1);
  await expectEachConversationOnce(usageConversations);
  // Collapsing and reopening lists them again.
  await sidebar()
    .getByRole("button", { name: "Collapse 3 conversations from Opengeni usage", exact: true })
    .click();
  for (const title of usageConversations) expect(await railConversation(title).count()).toBe(0);
  await sidebar()
    .getByRole("button", { name: "Expand 3 conversations from Opengeni usage", exact: true })
    .click();
  for (const title of usageConversations) await railConversation(title).waitFor();
}, 30_000);

test("a Site a chat made sits in that chat's project, and opening a Site keeps its place", async () => {
  await page.goto(`${url}?scenario=sites&theme=light`);
  // "Pricing page copy" made it in Website redesign; nobody has asked it
  // anything, so the row has no count and nothing to disclose.
  await group("Website redesign")
    .getByRole("link", { name: "Open Pricing calculator. App", exact: true })
    .waitFor();
  expect(
    await sidebar()
      .getByRole("button", { name: /from Pricing calculator$/u })
      .count(),
  ).toBe(0);
  // An untouched Site sorts down with the old rows, behind Default's first step.
  expect(await siteRow("Launch checklist").count()).toBe(0);
  await showMore("Default").click();
  await siteRow("Launch checklist").click();
  await page.waitForURL(new RegExp(`/sites/${checklistSiteId}$`, "u"));
  await page.waitForFunction(
    (id) => window.sessionSidebarQa.siteOpens.includes(id),
    checklistSiteId,
  );
  // Opening it is not activity, as opening a chat is not: it keeps its place
  // once the sidebar has read the list again after the open.
  const listsAtOpen = await page.evaluate(() => window.sessionSidebarQa.listCalls.length);
  await page.evaluate(
    ([workspace, site]) =>
      window.dispatchEvent(
        new CustomEvent("opengeni:site-opened", {
          detail: { workspaceId: workspace, siteId: site },
        }),
      ),
    [workspaceId, checklistSiteId] as const,
  );
  await page.waitForFunction(
    (count) => window.sessionSidebarQa.listCalls.length > count,
    listsAtOpen,
  );
  await page.waitForTimeout(300);
  expect(await siteRow("Launch checklist").getAttribute("aria-current")).toBe("page");
  expect(
    await page.evaluate(() => {
      const folder = document.querySelector('[role="group"][aria-label="Default"]');
      const first = folder?.querySelector("a[data-session-row], [data-site-row] a");
      return first?.textContent?.includes("Launch checklist") === true;
    }),
  ).toBe(false);
  await capture("site-row-opened");
}, 30_000);

test("a Site row opens the Site beside its conversations; a nested one opens selected", async () => {
  await page.goto(`${url}?scenario=sites&theme=dark`);
  await siteRow("Opengeni usage").click();
  await page.waitForURL(new RegExp(`/sites/${usageSiteId}$`, "u"));
  expect(await siteRow("Opengeni usage").getAttribute("aria-current")).toBe("page");
  await page.frameLocator("iframe").first().getByText("Weekly active users").first().waitFor();
  // The newest conversation is open as a regular chat; the sidebar, not the
  // panel, lists the others.
  await sitePanel().getByText("filters all four graphs together").waitFor();
  expect(await sitePanel().getByRole("navigation").count()).toBe(0);
  expect(await sitePanel().getByRole("heading", { level: 2 }).innerText()).toBe(
    "Time filters across all graphs",
  );
  await capture("site-view");

  // Clicking a nested conversation opens the same view with it selected, and
  // its Site row opens so the selection is visible in the sidebar.
  await page.goto(`${url}?scenario=sites&theme=dark`);
  await sidebar()
    .getByRole("button", { name: "Expand 3 conversations from Opengeni usage", exact: true })
    .click();
  await railConversation("Export usage to CSV").click();
  await page.waitForURL(
    new RegExp(`/sites/${usageSiteId}\\?conversation=${conversationId(903)}$`, "u"),
  );
  await sitePanel().getByText("one row per workspace and week").waitFor();
  expect(await railConversation("Export usage to CSV").getAttribute("aria-current")).toBe("page");
  expect(await siteRow("Opengeni usage").getAttribute("aria-current")).toBeNull();

  // Switching in the sidebar updates the address and the panel together.
  await railConversation("Weekly active users by plan").click();
  await page.waitForURL(new RegExp(`conversation=${conversationId(902)}$`, "u"));
  await sitePanel().getByText("Weekly active users last week").waitFor();
  expect(await sitePanel().getByRole("heading", { level: 2 }).innerText()).toBe(
    "Weekly active users by plan",
  );
  expect(await railConversation("Weekly active users by plan").getAttribute("aria-current")).toBe(
    "page",
  );

  // Closing the Site row is respected while moving between its conversations.
  await sidebar()
    .getByRole("button", { name: "Collapse 3 conversations from Opengeni usage", exact: true })
    .click();
  await page.goBack();
  await page.waitForURL(new RegExp(`conversation=${conversationId(903)}$`, "u"));
  await sitePanel().getByText("one row per workspace and week").waitFor();
  await sidebar()
    .getByRole("button", { name: "Expand 3 conversations from Opengeni usage", exact: true })
    .waitFor();
  // As for any collapsed branch, only the selected conversation stays visible.
  expect(await railConversation("Export usage to CSV").count()).toBe(1);
  expect(await railConversation("Weekly active users by plan").count()).toBe(0);
  expect(await railConversation("Time filters across all graphs").count()).toBe(0);

  // A hidden chat comes back when a conversation is chosen in the sidebar.
  await sidebar()
    .getByRole("button", { name: "Expand 3 conversations from Opengeni usage", exact: true })
    .click();
  await sitePanel().getByRole("button", { name: "Hide chat" }).click();
  await page.getByRole("button", { name: "Show chat", exact: true }).waitFor();
  expect(await sitePanel().isHidden()).toBe(true);
  await railConversation("Time filters across all graphs").click();
  await page.waitForURL(new RegExp(`conversation=${conversationId(901)}$`, "u"));
  await sitePanel().getByText("filters all four graphs together").waitFor();

  // New is the one action: the composer replaces the open conversation.
  await sitePanel().getByRole("button", { name: "New", exact: true }).click();
  await sitePanel().getByText("Ask about Opengeni usage").waitFor();
  await page.waitForURL(new RegExp(`/sites/${usageSiteId}$`, "u"));
  expect(await siteRow("Opengeni usage").getAttribute("aria-current")).toBe("page");
}, 30_000);

// On macOS and Windows the window controls sit in the desktop window bar
// across the top of the window; the Site view starts below it and keeps its
// own spacing beside the collapsed and the open rail.
const openSiteView = async (desktop: string, rail: string, query = "") => {
  await page.goto(`${url}?scenario=sites&theme=dark&desktop=${desktop}&rail=${rail}${query}`);
  // Chromium has no Windows window controls overlay: stand in for its title bar area.
  if (desktop === "windows") {
    await page.evaluate((height) => {
      document.documentElement.style.setProperty("--og-window-bar-height", `${height}px`);
    }, WINDOW_BAR_HEIGHT);
  }
};

test("the Site view starts below the desktop window bar", async () => {
  const toolbarStart = async (desktop: string, rail: string) => {
    await openSiteView(desktop, rail);
    // The collapsed rail has no Site rows; open the Site view the way the
    // router would after a link.
    await page.evaluate((path) => {
      history.pushState(null, "", path);
      dispatchEvent(new PopStateEvent("popstate"));
    }, `/workspaces/${workspaceId}/sites/${usageSiteId}`);
    await page.frameLocator("iframe").first().getByText("Weekly active users").first().waitFor();
    // Only the Site's own column: previews in its chat keep their spacing.
    expect(await page.locator("[data-site-column] [aria-label='Chat']").count()).toBe(0);
    // The Site's header row starts its column (this page has no window-bar
    // row to lift it into).
    const first = await page
      .locator("[data-site-column] [data-site-header] > *")
      .first()
      .boundingBox();
    expect(first).not.toBeNull();
    await expectWindowTop(page, desktop);
    return first!;
  };

  for (const [desktop, rail, railWidth] of [
    ["macos", "collapsed", 56],
    ["windows", "collapsed", 56],
    ["browser", "collapsed", 56],
    ["macos", "open", 288],
  ] as const) {
    const start = await toolbarStart(desktop, rail);
    expect(start.x).toBeLessThan(railWidth + 24);
    expect(start.y).toBeGreaterThanOrEqual(desktop === "browser" ? 0 : WINDOW_BAR_HEIGHT);
    if (desktop === "macos" && rail === "collapsed") {
      await capture("site-view-macos-collapsed-rail");
      // Full screen starts below the bar too, with its usual spacing.
      await page.getByRole("button", { name: "More app actions" }).click();
      await page.getByRole("menuitem", { name: "Open app full screen" }).click();
      const back = await page.getByRole("button", { name: "Back", exact: true }).boundingBox();
      expect(back!.x).toBeLessThan(30);
      expect(back!.y).toBeGreaterThanOrEqual(WINDOW_BAR_HEIGHT);
      await expectWindowTop(page, desktop);
      await page.keyboard.press("Escape");
    }
  }
}, 30_000);

test("the Site publish form starts below the desktop window bar in a narrow Site column", async () => {
  const backStart = async (desktop: string) => {
    await openSiteView(desktop, "collapsed", "&publish&publishable");
    // The widest chat leaves the Site its narrowest column (under 416px),
    // where the form's page padding halves. The preview person is
    // "sidebar-preview"; the Site view reads the width when it opens.
    await page.evaluate((path) => {
      localStorage.setItem(
        "og.site-view.chat:v1:sidebar-preview",
        JSON.stringify({ width: 720, collapsed: false }),
      );
      // The chat is open for this person and Site.
      localStorage.setItem(
        "og.site-view.chat-open:v1:sidebar-preview",
        JSON.stringify({ [path.split("/").pop()!]: true }),
      );
      history.pushState(null, "", path);
      dispatchEvent(new PopStateEvent("popstate"));
    }, `/workspaces/${workspaceId}/sites/${usageSiteId}`);
    await page.frameLocator("iframe").first().getByText("Weekly active users").first().waitFor();
    await page
      .locator("[data-site-column] [data-site-header]")
      .getByRole("button", { name: "Share" })
      .click();
    const form = page.locator("[data-site-column] [data-slot='form-frame'] > form");
    const header = form.locator(":scope > header");
    const back = header.getByRole("button").first();
    await back.waitFor();
    const column = await page.locator("[data-site-column]").boundingBox();
    expect(column!.width).toBeLessThan(416);
    const box = await back.boundingBox();
    expect(box).not.toBeNull();
    // The form keeps one left edge: the title, the fields and the buttons.
    const edges = await form.evaluate((element) =>
      [
        element.querySelector(":scope > header h1"),
        element.querySelector(":scope > [data-slot='form-body'] > div"),
        element.querySelector(":scope > footer > div > div"),
      ].map((node) => Math.round(node!.getBoundingClientRect().left)),
    );
    expect(new Set(edges).size).toBe(1);
    expect(edges[0]).toBe(Math.round(box!.x));
    await expectWindowTop(page, desktop);
    return box!.x;
  };

  // The back link keeps the form's usual spacing on every platform.
  for (const desktop of ["macos", "windows", "browser"]) {
    expect(await backStart(desktop)).toBeLessThan(56 + 24);
    if (desktop === "macos") await capture("site-publish-form-macos-narrow-column");
  }
}, 30_000);

const parentId = conversationId(1);
const childId = conversationId(11);
const sessionRowBox = (id: string) =>
  sidebar().locator(`a[data-session-row="${id}"]`).locator("..");
const siteRowBox = (siteId: string) => sidebar().locator(`[data-site-row="${siteId}"]`);
async function openRowActions() {
  await page.goto(`${url}?scenario=row-actions&theme=light`);
  await siteRow("Opengeni usage").waitFor();
  await sessionRowBox(parentId).getByRole("button", { name: "Expand spawned sessions" }).click();
  await railConversation("Check Slack bot scopes").waitFor();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

test("every row shows Pin and Archive (or Hide) over its time on hover or focus, without moving", async () => {
  await openRowActions();
  const targets = [
    {
      box: sessionRowBox(parentId),
      actions: sessionRowBox(parentId).locator("[data-session-quick-actions]"),
      names: ["Pin session", "Archive session"],
    },
    {
      box: sessionRowBox(childId),
      actions: sessionRowBox(childId).locator("[data-session-quick-actions]"),
      // Archive belongs to the workstream, so a spawned row names it.
      names: ["Pin session", "Archive workstream"],
    },
    {
      box: siteRowBox(usageSiteId),
      actions: siteRowBox(usageSiteId).locator("[data-site-quick-actions]"),
      names: ["Pin chats: Opengeni usage", "Hide chats: Opengeni usage"],
    },
  ];
  for (const row of targets) {
    await page.mouse.move(1100, 1000);
    await page.waitForFunction(
      (element) => element && getComputedStyle(element).opacity === "0",
      await row.actions.elementHandle(),
    );
    const title = row.box.locator("a").first();
    const before = { row: await row.box.boundingBox(), title: await title.boundingBox() };
    await row.box.hover();
    await page.waitForFunction(
      (element) => element && getComputedStyle(element).opacity === "1",
      await row.actions.elementHandle(),
    );
    for (const name of row.names)
      await row.box.getByRole("button", { name, exact: true }).waitFor();
    // The actions replace the time in place: the row and title keep their size.
    expect(await row.box.boundingBox()).toEqual(before.row);
    expect(await title.boundingBox()).toEqual(before.title);
    const time = row.box.locator("[data-session-row-slot]").last();
    expect(await time.evaluate((element) => getComputedStyle(element).visibility)).toBe("hidden");
  }

  // Tooltips name each action.
  await siteRowBox(usageSiteId)
    .getByRole("button", { name: "Pin chats: Opengeni usage", exact: true })
    .hover();
  expect((await page.getByRole("tooltip").first().innerText()).trim()).toBe("Pin chats");
  await capture("row-actions-site-hover");

  // Keyboard: focus alone reveals them, and Tab reaches each one.
  await page.mouse.move(1100, 1000);
  await siteRow("Opengeni usage").focus();
  const siteActions = siteRowBox(usageSiteId).locator("[data-site-quick-actions]");
  await page.waitForFunction(
    (element) => element && getComputedStyle(element).opacity === "1",
    await siteActions.elementHandle(),
  );
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe(
    "Pin chats: Opengeni usage",
  );
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe(
    "Hide chats: Opengeni usage",
  );
}, 30_000);

test("Pin moves an app's chats and a spawned row into Pinned and back", async () => {
  await openRowActions();
  const pinned = () => group("Pinned");
  await siteRowBox(usageSiteId).hover();
  await siteRowBox(usageSiteId)
    .getByRole("button", { name: "Pin chats: Opengeni usage", exact: true })
    .click();
  await pinned()
    .getByRole("link", { name: /^Open Opengeni usage\. App\. Pinned/u })
    .waitFor();
  expect(await siteRow("Opengeni usage").count()).toBe(1);
  await page.waitForFunction(() =>
    window.sessionSidebarQa.siteSidebarCalls.some((call) => call.pinned === true),
  );
  // The toggle names its next action instead of also announcing a state.
  const unpin = pinned().getByRole("button", { name: "Unpin chats: Opengeni usage", exact: true });
  expect(await unpin.getAttribute("aria-pressed")).toBeNull();

  // A spawned chat is pinned as its own shortcut, by keyboard.
  await sessionRowBox(childId).getByRole("button", { name: "Pin session", exact: true }).focus();
  await page.keyboard.press("Enter");
  await pinned().locator(`a[data-session-row="${childId}"]`).waitFor();
  await capture("row-actions-pinned");

  await siteRowBox(usageSiteId).hover();
  await unpin.click();
  await page.waitForFunction(() => {
    const folder = document.querySelector('[role="group"][aria-label="Pinned"]');
    return !folder?.querySelector("[data-site-row]");
  });
  await group("Default")
    .getByRole("link", { name: /^Open Opengeni usage\. App,/u })
    .waitFor();
}, 30_000);

test("Hide chats hides an app's row for this person with Undo; a spawned row archives its workstream", async () => {
  await openRowActions();
  await siteRowBox(usageSiteId).hover();
  await siteRowBox(usageSiteId)
    .getByRole("button", { name: "Hide chats: Opengeni usage", exact: true })
    .click();
  await page.getByText("Chats hidden", { exact: true }).waitFor();
  await page
    .getByText("Only from your own list. Opening Opengeni usage shows them again.", { exact: true })
    .waitFor();
  expect(await siteRow("Opengeni usage").count()).toBe(0);
  // Its conversations leave with it.
  expect(await railConversation("Time filters across all graphs").count()).toBe(0);
  await capture("row-actions-site-archived");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await siteRow("Opengeni usage").waitFor();
  expect(
    await page.evaluate(() =>
      window.sessionSidebarQa.siteSidebarCalls.map((call) => call.archived),
    ),
  ).toEqual([true, false]);

  // Hiding from the right-click menu hands focus to the next row, not <body>.
  await siteRowBox(usageSiteId).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Hide chats", exact: true }).click();
  await page.getByText("Chats hidden", { exact: true }).waitFor();
  await page.waitForFunction((siteId) => {
    const active = document.activeElement;
    return Boolean(
      active?.closest("[data-session-row], [data-site-row]") &&
      !active.closest(`[data-site-row="${siteId}"]`),
    );
  }, usageSiteId);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await siteRow("Opengeni usage").waitFor();

  // Archiving from the spawned row archives the whole workstream, with Undo.
  await sessionRowBox(childId).hover();
  await sessionRowBox(childId)
    .getByRole("button", { name: "Archive workstream", exact: true })
    .click();
  await page.getByText(/^Archived “/).waitFor();
  await page.waitForFunction(
    (id) => !document.querySelector(`a[data-session-row="${id}"]`),
    parentId,
  );
  expect(
    await page.evaluate(() =>
      window.sessionSidebarQa.archiveCalls.map((call) => [call.sessionId, call.archived]),
    ),
  ).toEqual([[parentId, true]]);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await sidebar().locator(`a[data-session-row="${parentId}"]`).waitFor();
}, 30_000);

const ipoSiteId = "00000000-0000-4000-a000-000000000002";
const pricingSiteId = "00000000-0000-4000-a000-000000000003";
const siteInProject = (project: string, siteId: string) =>
  group(project).locator(`[data-site-row="${siteId}"]`);

/** Drag a row onto a project's header, as a person does. */
async function dragRowToProject(row: Locator, project: string) {
  await row.locator("a").first().hover();
  await page.mouse.down();
  try {
    const header = group(project).locator(":scope > div[draggable]").first();
    // Deliver dragover after entering the target before releasing the mouse.
    await header.hover();
    await header.hover();
  } finally {
    await page.mouse.up();
  }
}

test("a Site row moves to another project or Default like a chat row, by menu or by dragging", async () => {
  // `publish`: a member who may publish, so the row also offers Duplicate.
  await page.goto(`${url}?scenario=sites&theme=light&publish`);
  await siteInProject("Website redesign", pricingSiteId).waitFor();

  // Right-click offers the Site's actions and the chat row's Move to project
  // list, current project checked.
  await siteInProject("Website redesign", pricingSiteId)
    .locator("a")
    .first()
    .click({ button: "right" });
  const menu = page.getByRole("menu");
  await menu.getByText("Move to project", { exact: true }).waitFor();
  expect(await menu.getByRole("menuitem").allInnerTexts()).toEqual([
    "Copy link",
    "Copy title",
    "Pin in list",
    "Duplicate",
    "App details",
    "Hide from list",
    "Default",
    "Website redesign",
    "Bugfixes",
  ]);
  expect(
    await menu
      .getByRole("menuitem", { name: "Website redesign", exact: true })
      .getAttribute("aria-current"),
  ).toBe("true");
  await capture("site-row-move-menu");
  await menu.getByRole("menuitem", { name: "Bugfixes", exact: true }).click();
  await siteInProject("Bugfixes", pricingSiteId).waitFor();
  expect(await siteInProject("Website redesign", pricingSiteId).count()).toBe(0);
  expect(await page.evaluate(() => window.sessionSidebarQa.siteProjectCalls)).toEqual([
    { siteId: pricingSiteId, fromChannelId: redesignId, channelId: bugfixesId },
  ]);

  // Default takes a Site out of its project, with its conversation; the Site
  // is not archived.
  await siteInProject("Website redesign", ipoSiteId)
    .locator("a")
    .first()
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Default", exact: true }).click();
  await page.waitForFunction(() => window.sessionSidebarQa.siteProjectCalls.length === 2);
  await page.waitForFunction(
    (siteId) =>
      !document.querySelector(`[aria-label="Website redesign"] [data-site-row="${siteId}"]`),
    ipoSiteId,
  );
  if ((await siteInProject("Default", ipoSiteId).count()) === 0) await showMore("Default").click();
  await siteInProject("Default", ipoSiteId)
    .getByRole("button", { name: "Expand 1 conversation from IPO research dashboard", exact: true })
    .click();
  await railConversation("Compare IPO filings").waitFor();
  expect(await railConversation("Compare IPO filings").count()).toBe(1);
  expect(await page.evaluate(() => window.sessionSidebarQa.siteSidebarCalls)).toEqual([]);

  // Dragging a Site row onto a project header moves it there.
  await dragRowToProject(siteInProject("Bugfixes", pricingSiteId), "Website redesign");
  await siteInProject("Website redesign", pricingSiteId).waitFor();
  expect(await siteInProject("Bugfixes", pricingSiteId).count()).toBe(0);
  expect((await page.evaluate(() => window.sessionSidebarQa.siteProjectCalls)).at(-1)).toEqual({
    siteId: pricingSiteId,
    fromChannelId: bugfixesId,
    channelId: redesignId,
  });

  // A refused move puts the row back where it was, as for a chat.
  await page.evaluate(() => {
    window.sessionSidebarQa.failSiteProject = true;
  });
  await siteInProject("Website redesign", pricingSiteId)
    .locator("a")
    .first()
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Bugfixes", exact: true }).click();
  await page
    .getByText("Couldn't move the app. Its previous project was restored.", { exact: true })
    .waitFor();
  await siteInProject("Website redesign", pricingSiteId).waitFor();
  expect(await siteInProject("Bugfixes", pricingSiteId).count()).toBe(0);
}, 30_000);

test("right-click and the touch overflow menu offer Pin, Archive or Hide, and Move on every row", async () => {
  await openRowActions();
  for (const target of [
    { row: siteRowBox(usageSiteId), pin: "Pin chats", archive: "Hide chats" },
    { row: sessionRowBox(childId), pin: "Pin", archive: "Archive workstream" },
  ]) {
    await target.row.locator("a").first().click({ button: "right" });
    await page.getByRole("menuitem", { name: target.pin, exact: true }).waitFor();
    await page.getByRole("menuitem", { name: target.archive, exact: true }).waitFor();
    await page.keyboard.press("Escape");
  }
  const touch = await browser.newContext({
    hasTouch: true,
    viewport: { width: 1160, height: 1100 },
  });
  try {
    const touchPage = await touch.newPage();
    await touchPage.goto(`${url}?scenario=row-actions&theme=light`);
    const row = touchPage.locator(`[data-site-row="${usageSiteId}"]`);
    await row.waitFor();
    expect(await row.locator("[data-site-quick-actions]").isVisible()).toBe(false);
    await row.getByRole("button", { name: "Actions for Opengeni usage", exact: true }).click();
    await touchPage.getByRole("menuitem", { name: "Pin chats", exact: true }).waitFor();
    await touchPage.getByRole("menuitem", { name: "Hide chats", exact: true }).waitFor();
    // And the same Move to project list as a chat row's.
    await touchPage.getByRole("menu").getByText("Move to project", { exact: true }).waitFor();
    expect(
      await touchPage
        .getByRole("menuitem", { name: "Default", exact: true })
        .getAttribute("aria-current"),
    ).toBe("true");
    await touchPage.getByRole("menuitem", { name: "Bugfixes", exact: true }).waitFor();
  } finally {
    await touch.close();
  }
}, 30_000);
