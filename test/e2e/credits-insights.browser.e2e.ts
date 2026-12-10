import { afterAll, beforeAll, expect, test } from "bun:test";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";
import { chromium, type Browser, type Page } from "playwright";

let web: StartedProcess;
let browser: Browser;
let origin: string;

beforeAll(async () => {
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  web = await startProcess(
    [
      "bun",
      "run",
      "vite",
      "dev",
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
      ready: async () => (await fetch(origin).catch(() => null))?.ok === true,
      timeoutMs: 45_000,
    },
  );
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
}, 60_000);

afterAll(async () => {
  await Promise.allSettled([browser?.close(), web?.stop()]);
});

const preview = "/test/credits-insights-preview.html";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const productWorkspaceId = "33333333-3333-4333-8333-333333333333";
const spikeChat = "44444444-4444-4444-8444-444444444444";

async function capture(page: Page, name: string): Promise<void> {
  if (process.env.OPENGENI_CREDITS_INSIGHTS_SCREENSHOTS) {
    await page.screenshot({
      path: `${process.env.OPENGENI_CREDITS_INSIGHTS_SCREENSHOTS}/${name}.png`,
      animations: "disabled",
      fullPage: true,
    });
  }
}

function spikeNotice(page: Page) {
  return page
    .getByRole("list", { name: "Billing notifications" })
    .getByRole("listitem")
    .filter({ hasText: "$26.10 used in the last hour." });
}

async function openSpikeFromInbox(page: Page) {
  const spike = spikeNotice(page);
  await spike.waitFor();
  await spike.getByRole("link", { name: "See usage" }).click();
  await page.getByText(/^Where it went in the hour to /).waitFor();
}

test("the spending notice opens where the credits went: the spike day, its chats and people", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    const page = await context.newPage();
    await page.goto(`${origin}${preview}?theme=light`);
    await openSpikeFromInbox(page);
    const hash = new URL(page.url()).hash;
    expect(hash).toStartWith(`#/workspaces/${workspaceId}/organization?`);
    expect(hash).toContain("section=insights");
    expect(hash).toContain("view=credits");
    expect(decodeURIComponent(hash)).toMatch(/at=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);

    // One plain sentence in the notice's own figure, and one chart against a usual day.
    const summary = page.getByRole("heading", { level: 2 }).first();
    expect(await summary.textContent()).toMatch(
      /^\$26\.10 in the hour to .+, more than a usual day \(\$\d+\.\d{2}\)\.$/,
    );
    expect(await page.locator("[data-chart-reference]").textContent()).toMatch(/^Usual day \$\d/);
    expect(await page.locator("[data-emphasis]").count()).toBe(1);

    // Chats link to themselves; private chats and automations are amounts only.
    const table = page.getByRole("table", { name: "Credits by chat" });
    const chat = table.getByRole("link", { name: /Translate the help center/ });
    expect(await chat.getAttribute("href")).toBe(
      `/workspaces/${productWorkspaceId}/sessions/${spikeChat}`,
    );
    expect(await table.getByRole("link").count()).toBe(2);
    await table.getByText("Private chats", { exact: true }).waitFor();
    // Images, video and other media count in the figure but have no chat rows.
    await page.getByText(/^\$1\.20 went to images, video, search and other services/).waitFor();
    await capture(page, "after-light-2-opens");
    await chat.click();
    await page.getByRole("heading", { name: `Chat ${spikeChat}` }).waitFor();
    await page.goBack();

    // Source says how the work came in; workers count under the chat that started them.
    await page.getByRole("radio", { name: "Source" }).click();
    const sources = page.getByRole("table", { name: "Credits by source" });
    await sources.getByText("People in chat", { exact: true }).waitFor();
    await sources.getByText("Automations", { exact: true }).waitFor();
    await sources.getByText("Apps and API", { exact: true }).waitFor();
    expect(await sources.getByText(/^incl\. \$\d+\.\d{2} by workers$/).count()).toBe(1);
    expect(await sources.getByRole("link").count()).toBe(0);
    expect(new URL(page.url()).hash).toContain("group=source");
    await capture(page, "after-light-3-source");

    // People narrow the list to their chats, with a chip to undo it.
    await page.getByRole("radio", { name: "People" }).click();
    await page.getByRole("table", { name: "Credits by person" }).waitFor();
    await page.getByRole("button", { name: "Linus" }).click();
    await page.getByRole("button", { name: "Remove filter Person: Linus" }).waitFor();
    const narrowed = page.getByRole("table", { name: "Credits by chat" });
    await narrowed.getByRole("link", { name: /Translate the help center/ }).waitFor();
    expect(await narrowed.getByText("Review open pull requests").count()).toBe(0);
    expect(new URL(page.url()).hash).toContain("who=user");

    // The full dashboard is one quiet step away, on the same hour and credits.
    await page.getByRole("button", { name: "All usage details" }).click();
    await page.getByRole("button", { name: "Remove filter Person: Linus" }).waitFor();
    const details = new URL(page.url()).hash;
    expect(details).toContain("range=custom");
    expect(details).toContain("payer=opengeni_credits");
    expect(details).not.toContain("view=credits");
  } finally {
    await context.close();
  }
}, 60_000);

test("billing stays one quiet step away on the notice", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    const page = await context.newPage();
    await page.goto(`${origin}${preview}`);
    await spikeNotice(page).getByRole("link", { name: "Manage billing" }).click();
    await page.getByRole("heading", { name: "Billing" }).waitFor();
    expect(new URL(page.url()).hash).toBe(
      `#/workspaces/${workspaceId}/organization?section=billing`,
    );
  } finally {
    await context.close();
  }
}, 45_000);

test("on a phone the usage view fits the screen", async () => {
  const context = await browser.newContext({
    viewport: { width: 393, height: 852 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const page = await context.newPage();
    await page.goto(`${origin}${preview}?theme=dark`);
    await openSpikeFromInbox(page);
    await page.getByRole("table", { name: "Credits by chat" }).waitFor();
    await page.getByRole("radiogroup", { name: "Group by" }).waitFor();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await capture(page, "after-phone-2-opens");
    await page.getByRole("radio", { name: "Source" }).click();
    await page.getByRole("table", { name: "Credits by source" }).waitFor();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    ).toBeLessThanOrEqual(0);
    await capture(page, "after-phone-3-source");
  } finally {
    await context.close();
  }
}, 45_000);
