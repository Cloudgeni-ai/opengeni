// The sidebar's own menu (right-click, Shift+F10, long press) and one order
// for routes and apps, on the real rail with a stateful sidebar layout API
// (apps/web/test/sidebar-layout-preview.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { freePort } from "@opengeni/testing/compose";
import { startProcess } from "@opengeni/testing/process";

let url: string;
let web: Awaited<ReturnType<typeof startProcess>>;
let browser: Browser;

beforeAll(async () => {
  const port = await freePort();
  url = `http://127.0.0.1:${port}/test/desktop-rail.html`;
  web = await startProcess(
    [
      "bun",
      "run",
      "vite",
      "dev",
      ".",
      "--config",
      "test/desktop-rail-preview.vite.config.ts",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--strictPort",
    ],
    {
      cwd: fileURLToPath(new URL("../../apps/web", import.meta.url)),
      ready: async () => (await fetch(url).catch(() => null))?.ok === true,
      timeoutMs: 45_000,
    },
  );
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await web?.stop();
});

/** What the preview's layout API exposes (`window.sidebarLayoutQa`). */
type Qa = { personal: () => Personal; requests: unknown[] };
const qa = () => (window as unknown as { sidebarLayoutQa: Qa }).sidebarLayoutQa;

type Personal = {
  hidden: string[];
  order: { root?: string[] };
  options?: { navOrder?: string[]; hiddenNavEntries?: string[] };
};

async function open(
  query: string,
  options: { touch?: boolean; viewport?: { width: number; height: number } } = {},
): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browser.newContext({
    viewport: options.viewport ?? { width: 1100, height: 760 },
    hasTouch: options.touch ?? false,
    isMobile: options.touch ?? false,
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${url}?${query}`);
  await page.locator('[data-sidebar-entry="new_session"]').waitFor({ timeout: 90_000 });
  await page.locator('[data-sidebar-entry^="item:"]').first().waitFor();
  return { context, page, errors };
}

function entries(page: Page): Promise<string[]> {
  return page
    .locator("[data-sidebar-entry]")
    .evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.sidebarEntry!));
}

/** Waits until the sidebar's entries are in an order `done` accepts. */
async function until(page: Page, done: (order: string[]) => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done(await entries(page))) {
    if (Date.now() > deadline) throw new Error(`Sidebar order: ${await entries(page)}`);
    await page.waitForTimeout(100);
  }
}

function personal(page: Page): Promise<Personal> {
  return page.evaluate(`(${qa})().personal()`) as Promise<Personal>;
}

function requests(page: Page): Promise<unknown[]> {
  return page.evaluate(`(${qa})().requests`) as Promise<unknown[]>;
}

function menuItems(page: Page): Promise<string[]> {
  return page.locator("[data-sidebar-entry-menu] [role=menuitem]").allInnerTexts();
}

/**
 * Clicks Undo on the newest toast. A toast whose Undo was clicked stays in
 * the page while it leaves, so only toasts still showing count.
 */
function undo(page: Page): Promise<void> {
  return page
    .locator('[data-sonner-toast]:not([data-removed="true"])')
    .first()
    .getByRole("button", { name: "Undo" })
    .click();
}

/**
 * Whether the page takes the row's contextmenu event, so no native link menu
 * opens (the desktop app shows its own only for events the page leaves).
 */
async function takesContextMenu(page: Page, entry: string): Promise<boolean> {
  const taken = await page
    .locator(`[data-sidebar-entry="${entry}"] a`)
    .first()
    .evaluate((link) => {
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      link.dispatchEvent(event);
      return event.defaultPrevented;
    });
  await closeMenu(page);
  return taken;
}

async function closeMenu(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await page.locator("[data-sidebar-entry-menu]").waitFor({ state: "detached" });
}

const CUSTOMIZED = [
  "new_session",
  "inbox",
  "agents",
  "apps",
  "meetings",
  "capabilities",
  // Saved under the old More group: the full console shows no group.
  "knowledge",
  "artifacts",
  "item:my-crm",
  "item:app-agent-work",
  "item:app-incidents",
  "item:my-abuse",
];

test("a layout saved before apps could move looks as it did, without saving anything", async () => {
  const { context, page, errors } = await open("platform=browser&layout=customized");
  try {
    expect(await entries(page)).toEqual(CUSTOMIZED);
    expect(await requests(page)).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
  const fresh = await open("platform=browser&layout=default");
  try {
    // Someone who never customized keeps the default: entries, then the workspace's apps.
    expect(await entries(fresh.page)).toEqual([
      "new_session",
      "inbox",
      "agents",
      "apps",
      "capabilities",
      "knowledge",
      "artifacts",
      "item:app-agent-work",
      "item:app-incidents",
    ]);
    expect(await requests(fresh.page)).toEqual([]);
  } finally {
    await fresh.context.close();
  }
}, 120_000);

test("right-click on routes and apps opens the sidebar menu and removes the entry for good", async () => {
  const { context, page, errors } = await open("platform=browser&layout=customized");
  try {
    for (const entry of ["agents", "capabilities", "item:my-crm", "item:app-incidents"])
      expect(await takesContextMenu(page, entry)).toBe(true);

    // An app: Open in new tab keeps the browser's own choice at hand.
    await page.locator('[data-sidebar-entry="item:app-incidents"]').click({ button: "right" });
    expect(await menuItems(page)).toEqual([
      "Open in new tab",
      "Remove from sidebar",
      "Customize sidebar",
    ]);
    await page.getByRole("menuitem", { name: "Remove from sidebar" }).click();
    await page.locator('[data-sidebar-entry="item:app-incidents"]').waitFor({ state: "detached" });
    await page.waitForFunction(`(${qa})().personal().hidden.includes("app-incidents")`);

    // A route, from the keyboard.
    await page.locator('[data-sidebar-entry="capabilities"] a').focus();
    await page.keyboard.press("Shift+F10");
    await page.locator('[data-sidebar-entry-menu="capabilities"]').waitFor();
    await page.getByRole("menuitem", { name: "Remove from sidebar" }).click();
    await page.locator('[data-sidebar-entry="capabilities"]').waitFor({ state: "detached" });
    await page.waitForFunction(
      `(${qa})().personal().options?.hiddenNavEntries?.includes("capabilities")`,
    );

    // "New session" always stays.
    await page.locator('[data-sidebar-entry="new_session"]').click({ button: "right" });
    expect(await menuItems(page)).not.toContain("Remove from sidebar");
    await closeMenu(page);

    await page.reload();
    await page.locator('[data-sidebar-entry="item:my-crm"]').waitFor({ timeout: 90_000 });
    const after = await entries(page);
    expect(after).not.toContain("item:app-incidents");
    expect(after).not.toContain("capabilities");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);

test("an app dragged above the routes stays there after a reload", async () => {
  const { context, page, errors } = await open("platform=browser&layout=customized");
  try {
    const abuse = page.locator('[data-sidebar-entry="item:my-abuse"]');
    await abuse.waitFor({ timeout: 90_000 });
    const agents = page.locator('[data-sidebar-entry="agents"]');
    await abuse.dragTo(agents, { targetPosition: { x: 20, y: 2 } });
    await until(page, (order) => order.indexOf("item:my-abuse") < order.indexOf("agents"));
    const order = await entries(page);
    const saved = await personal(page);
    expect(saved.options?.navOrder?.indexOf("item:my-abuse")).toBeLessThan(
      saved.options!.navOrder!.indexOf("agents"),
    );
    // The layout's own order (what the Sidebar page lists) moved with it.
    expect(saved.order.root?.[0]).toBe("my-abuse");
    // One save for both.
    expect(await requests(page)).toHaveLength(1);

    await page.reload();
    await page.locator('[data-sidebar-entry="item:my-abuse"]').waitFor({ timeout: 90_000 });
    expect(await entries(page)).toEqual(order);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);

test("Undo brings a removed app back to its place above the routes, and a removed entry back", async () => {
  const { context, page, errors } = await open("platform=browser&layout=customized");
  try {
    const abuse = page.locator('[data-sidebar-entry="item:my-abuse"]');
    await abuse.dragTo(page.locator('[data-sidebar-entry="agents"]'), {
      targetPosition: { x: 20, y: 2 },
    });
    await until(page, (order) => order.indexOf("item:my-abuse") < order.indexOf("agents"));
    const placed = await entries(page);
    const navOrder = (await personal(page)).options?.navOrder;

    await abuse.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Remove from sidebar" }).click();
    await abuse.waitFor({ state: "detached" });
    await undo(page);
    await until(page, (order) => order.join() === placed.join());
    await page.waitForFunction(`(${qa})().personal().added.some((e) => e.item.id === "my-abuse")`);
    expect((await personal(page)).options?.navOrder).toEqual(navOrder);
    await page.reload();
    await abuse.waitFor({ timeout: 90_000 });
    expect(await entries(page)).toEqual(placed);

    await page.locator('[data-sidebar-entry="capabilities"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Remove from sidebar" }).click();
    await page.locator('[data-sidebar-entry="capabilities"]').waitFor({ state: "detached" });
    await undo(page);
    await until(page, (order) => order.join() === placed.join());
    await page.waitForFunction(
      `!(${qa})().personal().options?.hiddenNavEntries?.includes("capabilities")`,
    );

    // Remove, move another entry while the toast is open, then Undo: the
    // app still comes back above Agents.
    await abuse.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Remove from sidebar" }).click();
    await abuse.waitFor({ state: "detached" });
    await page.locator('[data-sidebar-entry="meetings"] a').focus();
    await page.keyboard.press("Alt+ArrowUp");
    await page.waitForFunction(() => {
      const rows = [...document.querySelectorAll<HTMLElement>("[data-sidebar-entry]")].map(
        (row) => row.dataset.sidebarEntry,
      );
      return rows.indexOf("meetings") < rows.indexOf("apps");
    });
    await undo(page);
    await until(
      page,
      (order) =>
        order.includes("item:my-abuse") &&
        order.indexOf("item:my-abuse") < order.indexOf("agents") &&
        order.indexOf("meetings") < order.indexOf("apps"),
    );
    await page.waitForFunction(
      `(${qa})().personal().options?.navOrder?.includes("item:my-abuse") && (${qa})().personal().added.some((e) => e.item.id === "my-abuse")`,
    );
    await page.reload();
    await abuse.waitFor({ timeout: 90_000 });
    const after = await entries(page);
    expect(after.indexOf("item:my-abuse")).toBeLessThan(after.indexOf("agents"));
    expect(after.indexOf("meetings")).toBeLessThan(after.indexOf("apps"));
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);

test("in the desktop app the menu has no tabs to open", async () => {
  const { context, page } = await open("platform=macos&layout=customized");
  try {
    expect(await takesContextMenu(page, "item:app-incidents")).toBe(true);
    await page.locator('[data-sidebar-entry="item:app-incidents"]').click({ button: "right" });
    expect(await menuItems(page)).toEqual(["Remove from sidebar", "Customize sidebar"]);
  } finally {
    await context.close();
  }
}, 120_000);

test("an app the default places above Inbox stays there; the person's own order doesn't take its place", async () => {
  const { context, page, errors } = await open("platform=browser&layout=ordered");
  try {
    // The admin named Incidents; the person's layout lists CRM first, which
    // follows the entries as before.
    expect(await entries(page)).toEqual([
      "new_session",
      "item:app-incidents",
      "inbox",
      "agents",
      "apps",
      "capabilities",
      "knowledge",
      "artifacts",
      "item:my-crm",
      "item:app-agent-work",
    ]);
    expect(await requests(page)).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);

test("Open in new tab opens the app the menu was opened on, inside a list too", async () => {
  const { context, page } = await open("platform=browser&layout=pinned");
  try {
    const crm = page.locator('[data-sidebar-entry="item:pinned-apps"] a', { hasText: "CRM" });
    await crm.waitFor({ timeout: 90_000 });
    await page.evaluate(() => {
      (window as unknown as { opened: string[] }).opened = [];
      window.open = (target) => {
        (window as unknown as { opened: string[] }).opened.push(String(target));
        return null;
      };
    });
    await crm.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Open in new tab" }).click();
    const opened = await page.evaluate(() => (window as unknown as { opened: string[] }).opened);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toBe(await crm.evaluate((link) => (link as HTMLAnchorElement).href));
  } finally {
    await context.close();
  }
}, 120_000);

test("moving an entry on the phone's Workspace tab keeps the apps placed among the entries", async () => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 780 },
    hasTouch: true,
    isMobile: true,
  });
  try {
    // On a computer first: Abuse goes above Agents.
    const desk = await context.newPage();
    await desk.setViewportSize({ width: 1100, height: 760 });
    await desk.goto(`${url}?platform=browser&layout=customized`);
    const abuse = desk.locator('[data-sidebar-entry="item:my-abuse"]');
    await abuse.waitFor({ timeout: 90_000 });
    await abuse.dragTo(desk.locator('[data-sidebar-entry="agents"]'), {
      targetPosition: { x: 20, y: 2 },
    });
    await until(desk, (order) => order.indexOf("item:my-abuse") < order.indexOf("agents"));
    await desk.waitForFunction(`(${qa})().personal().options?.navOrder?.includes("item:my-abuse")`);
    await desk.close();

    // Then on the phone's Workspace tab, Agents moves down.
    const phone = await context.newPage();
    await phone.goto(`${url}?platform=browser&layout=customized&mobile=1`);
    await phone.locator('[data-sidebar-entry="new_session"]').waitFor({ timeout: 90_000 });
    await phone.getByRole("tab", { name: "Workspace" }).click();
    const agents = phone.locator('[data-sidebar-entry="agents"]').last();
    await agents.waitFor();
    const box = (await agents.boundingBox())!;
    const cdp = await context.newCDPSession(phone);
    const point = { x: box.x + 40, y: box.y + box.height / 2 };
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await phone.locator('[data-sidebar-entry-menu="agents"]').waitFor();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await phone.getByRole("menuitem", { name: "Move down" }).click();
    await phone.waitForFunction(() => {
      const order = (
        window as unknown as { sidebarLayoutQa: { personal(): Personal } }
      ).sidebarLayoutQa.personal().options?.navOrder;
      return order !== undefined && order.indexOf("apps") < order.indexOf("agents");
    });
    const saved = (await personal(phone)).options!.navOrder!;
    expect(saved.indexOf("item:my-abuse")).toBeGreaterThan(saved.indexOf("inbox"));
    expect(saved.indexOf("item:my-abuse")).toBeLessThan(saved.indexOf("apps"));
    await phone.close();

    const again = await context.newPage();
    await again.setViewportSize({ width: 1100, height: 760 });
    await again.goto(`${url}?platform=browser&layout=customized`);
    await again.locator('[data-sidebar-entry="item:my-abuse"]').waitFor({ timeout: 90_000 });
    const order = await entries(again);
    expect(order.indexOf("item:my-abuse")).toBeLessThan(order.indexOf("apps"));
    expect(order.indexOf("apps")).toBeLessThan(order.indexOf("agents"));
  } finally {
    await context.close();
  }
}, 120_000);

test("on a phone a long press opens the menu, which moves the app", async () => {
  const { context, page, errors } = await open("platform=browser&layout=customized&mobile=1", {
    touch: true,
    viewport: { width: 390, height: 780 },
  });
  try {
    const incidents = page.locator('[data-sidebar-entry="item:app-incidents"]');
    await incidents.waitFor({ timeout: 90_000 });
    const box = (await incidents.boundingBox())!;
    const cdp = await context.newCDPSession(page);
    const point = { x: box.x + 40, y: box.y + box.height / 2 };
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await page.locator('[data-sidebar-entry-menu="item:app-incidents"]').waitFor();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    expect(await menuItems(page)).toEqual([
      "Move up",
      "Move down",
      "Remove from sidebar",
      "Customize sidebar",
    ]);
    const before = await entries(page);
    await page.getByRole("menuitem", { name: "Move up" }).click();
    await until(
      page,
      (order) => order.indexOf("item:app-incidents") < order.indexOf("item:app-agent-work"),
    );
    expect(before.indexOf("item:app-incidents")).toBeGreaterThan(
      before.indexOf("item:app-agent-work"),
    );
    await page.reload();
    await incidents.waitFor({ timeout: 90_000 });
    const order = await entries(page);
    expect(order.indexOf("item:app-incidents")).toBeLessThan(order.indexOf("item:app-agent-work"));
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);
