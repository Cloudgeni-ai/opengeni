import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";
import { chromium, type Browser, type Page } from "playwright";

const root = new URL("../..", import.meta.url).pathname;

describe("agents in the browser", () => {
  let browser: Browser;
  let web: StartedProcess;
  let url: string;

  beforeAll(async () => {
    const port = await freePort();
    url = `http://127.0.0.1:${port}/test/agents.html`;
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
        cwd: `${root}/apps/web`,
        ready: async () => (await fetch(url).catch(() => null))?.ok === true,
        timeoutMs: 60_000,
      },
    );
    browser = await chromium.launch({
      headless: true,
      executablePath:
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
        (existsSync("/usr/local/bin/chromium") ? "/usr/local/bin/chromium" : undefined),
    });
  }, 90_000);

  afterAll(async () => {
    await Promise.allSettled([browser?.close(), web?.stop()]);
  });

  async function open(view: string, width = 1280): Promise<Page> {
    const page = await browser.newPage({
      viewport: { width, height: 1600 },
      reducedMotion: "reduce",
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${url}?view=${view}`, { waitUntil: "networkidle" });
    expect(errors).toEqual([]);
    return page;
  }

  test("the Agents page lists agents with the move banners and a rename notice", async () => {
    const page = await open("agents");
    await page.getByText("Bot templates are now agents.").waitFor();
    await page.getByText("Slack agents are now agents. Manage them here.").waitFor();
    await page.getByText(/More than one agent is called/).waitFor();
    // This viewer can't create sessions, so the page offers no way to add an agent.
    expect(await page.getByRole("button", { name: "New agent" }).count()).toBe(0);
    expect(await page.getByText("Release manager", { exact: true }).count()).toBe(1);
    // A dismissed banner stays dismissed.
    await page.getByRole("button", { name: "Dismiss" }).first().click();
    await page.reload({ waitUntil: "networkidle" });
    await page.getByText("Slack agents are now agents. Manage them here.").waitFor();
    expect(await page.getByText("Bot templates are now agents.").count()).toBe(0);
    await page.close();
  }, 60_000);

  test("a ready-made CVE scanner gets several repositories on its page, each saved at once", async () => {
    const page = await open("agent-template&template=cve-scanner");
    const section = page.locator("[data-agent-repositories]");
    await section.getByText("Repositories", { exact: true }).waitFor();
    for (const name of ["acme/api", "acme/web"]) {
      await section.getByRole("button", { name: "Add a repository" }).click();
      await page.getByRole("option", { name }).click();
      await section.locator(`[data-agent-repository='${name}']`).waitFor();
    }
    await section.getByText("Every new chat and run opens these.", { exact: false }).waitFor();
    // Switching one off keeps it on the agent; switching it on again restores it.
    await section.getByRole("switch", { name: "acme/web on" }).click();
    await section
      .locator("[data-agent-repository='acme/web'][data-agent-repository-on='false']")
      .waitFor();
    await section
      .getByText("New chats open the ones that are on. Chats that already have one keep it.")
      .waitFor();
    await section.getByRole("switch", { name: "acme/web on" }).click();
    await section
      .locator("[data-agent-repository='acme/web'][data-agent-repository-on='true']")
      .waitFor();
    // Removing is in the row's ⋯, never a button beside the switch.
    expect(await section.getByRole("button", { name: "Remove acme/api" }).count()).toBe(0);
    await section.getByRole("button", { name: "More actions for acme/api" }).click();
    await page.getByRole("menuitem", { name: "Remove" }).click();
    await section.locator("[data-agent-repository='acme/api']").waitFor({ state: "detached" });
    expect(await section.locator("[data-agent-repository]").count()).toBe(1);
    await page.close();
  }, 60_000);

  test("an agent's Settings show how to call it in each linked Slack workspace", async () => {
    const page = await open("agent-settings");
    // One handle per linked Slack workspace, so wait on the first.
    await page.getByText("@Opengeni Release manager", { exact: true }).first().waitFor();
    // There is no switch to make it available: it is, wherever it can be.
    expect(await page.getByRole("switch", { name: /^Available in/u }).count()).toBe(0);
    // It is in every linked Slack workspace at once, each with its own intros
    // (Starts when's "Always on" row names it too, so match the handles exactly).
    expect(await page.getByText("@Opengeni Release manager", { exact: true }).count()).toBe(2);
    expect(await page.getByText("one Slack workspace").count()).toBe(0);
    expect(await page.getByRole("button", { name: "Introduce" }).count()).toBe(2);
    await page.close();
  }, 60_000);

  test("an Only me agent says why it can't be in Slack", async () => {
    const page = await open("agent-private-settings");
    await page.getByText("Only me agents stay in the app.", { exact: false }).first().waitFor();
    await page.close();
  }, 60_000);

  test("choosing an agent in the composer selects it and leaves the composer empty", async () => {
    const page = await open("composer", 390);
    const main = page.locator("main");
    const composer = page.getByRole("textbox").first();
    const chip = page.getByRole("button", { name: /^Chat with:/ });
    const choose = async (name: RegExp) => {
      await chip.click();
      await page.getByRole("menuitem", { name: /Browse agents/ }).waitFor();
      await page.getByRole("menuitem", { name }).click();
    };
    await page.getByRole("button", { name: /^Chat with: Onboarding buddy/ }).waitFor();
    expect(await composer.inputValue()).toBe("");
    expect(await main.getAttribute("data-draft-text")).toBe("");

    // An Only me agent: its chat is Only me, and Workspace says why it's off.
    await choose(/^Meeting notes/);
    expect(await composer.inputValue()).toBe("");
    await page.getByRole("button", { name: "Visibility: Only me" }).click();
    const workspace = page.getByRole("menuitemradio", { name: /Workspace/ });
    expect(await workspace.getAttribute("aria-disabled")).toBe("true");
    expect(await workspace.textContent()).toContain("Only me agents have Only me chats.");
    await page.keyboard.press("Escape");
    // Back to Opengeni restores who can see it.
    await choose(/^Opengeni/);
    await page.getByRole("button", { name: "Visibility: Workspace" }).waitFor();

    // What the person typed is theirs: it is saved and stays across agents.
    await composer.pressSequentially("Set up my laptop.");
    await choose(/^Onboarding buddy/);
    expect(await composer.inputValue()).toBe("Set up my laptop.");
    expect(await main.getAttribute("data-draft-text")).toBe("Set up my laptop.");
    expect(await main.getAttribute("data-can-send")).toBe("true");
    await choose(/^Opengeni/);
    expect(await composer.inputValue()).toBe("Set up my laptop.");
    await page.close();
  }, 60_000);

  test("where Only me chats aren't available, an Only me agent says so and Send stays off", async () => {
    const page = await open("composer-only-me&private=off", 390);
    await page.getByRole("alert").getByText("Only me agents need Only me chats").waitFor();
    expect(await page.locator("main").getAttribute("data-can-send")).toBe("false");
    await page.getByRole("button", { name: "Chat with: Meeting notes" }).click();
    const notes = page.getByRole("menuitem", { name: /^Meeting notes/ });
    expect(await notes.getAttribute("aria-disabled")).toBe("true");
    await page.close();
  }, 60_000);

  test("an agent chat names the agent and says where it started", async () => {
    const page = await open("header", 390);
    await page.getByText("Started in Slack by Kari").waitFor();
    expect(await page.locator("[data-session-agent]").textContent()).toBe("Release manager");
    await page.close();
  }, 60_000);

  test("an ordinary chat offers Make this an agent", async () => {
    const page = await open("header-menu");
    await page.getByRole("button", { name: "More session actions" }).click();
    await page.getByRole("menuitem", { name: "Make this an agent" }).waitFor();
    await page.close();
  }, 60_000);
});
