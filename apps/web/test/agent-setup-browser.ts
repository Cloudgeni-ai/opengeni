// The guided setup in a real browser (agent-setup-fixture.tsx): checks that a
// press on Turn on right after typing a focus lands, by mouse, touch and
// keyboard, with a slow, an instant and a failing save, and that a run now
// starts once, that cloud lines use the tool rows' 24px tile, and that every
// row of the access list (tools, clouds, Slack) has the same hairline. Then
// screenshots of the card and the review (skipped with
// OPENGENI_AGENT_SETUP_CHECKS_ONLY=1; OPENGENI_AGENT_SETUP_SCREENSHOTS_ONLY=1
// skips the Turn on checks).
// Run with: bun apps/web/test/agent-setup-browser.ts
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright";
import { freePort } from "@opengeni/testing/compose";
import { startProcess } from "@opengeni/testing/process";

const port = await freePort();
const base = `http://127.0.0.1:${port}/test/agent-setup.html`;
const output = process.env.OPENGENI_AGENT_SETUP_SCREENSHOTS ?? "/workspace/.agent/agent-setup";
await mkdir(output, { recursive: true });
const web = await startProcess(
  ["bun", "run", "vite", "dev", ".", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
  {
    cwd: new URL("..", import.meta.url).pathname,
    ready: async () => (await fetch(base).catch(() => null))?.ok === true,
    timeoutMs: 60_000,
  },
);
const browser: Browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.OPENGENI_TEST_CHROMIUM ??
    (existsSync("/usr/local/bin/chromium") ? "/usr/local/bin/chromium" : undefined),
});

const failures: string[] = [];
const check = (ok: boolean, what: string) => {
  if (!ok) failures.push(what);
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
};

async function open(query: string, width: number, touch = false): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width, height: 1000 },
    hasTouch: touch,
    isMobile: touch,
    timezoneId: "Europe/Oslo",
  });
  const page = await context.newPage();
  await page.goto(`${base}?${query}`);
  return page;
}

const calls = (page: Page, name: string) =>
  page.evaluate(
    (wanted) =>
      (window as unknown as { __setupCalls: unknown[][] }).__setupCalls.filter(
        (call) => call[0] === wanted,
      ).length,
    name,
  );
const lastRequest = (page: Page, name: string) =>
  page.evaluate(
    (wanted) =>
      (window as unknown as { __setupCalls: unknown[][] }).__setupCalls
        .filter((call) => call[0] === wanted)
        .at(-1)?.[1] as { expectedRevision?: number; choice?: { scope?: string | null } },
    name,
  );

type Input = "mouse" | "touch" | "keyboard";

async function press(page: Page, input: Input) {
  const turnOn = page.locator("[data-turn-on]");
  if (input === "mouse") await turnOn.click();
  else if (input === "touch") await turnOn.tap();
  else {
    await turnOn.focus();
    await page.keyboard.press("Enter");
  }
}

/** Type a focus, then press Turn on at once, the way the input does it. */
async function focusThenTurnOn(input: Input, save: string, width: number) {
  const label = `${input}, save ${save}, ${width}px`;
  const page = await open(`view=review&save=${save}`, width, input === "touch");
  await page.locator("[data-review-focus-edit]").click();
  await page.locator("[data-review-focus] input").fill("Payments API");
  const turnOn = page.locator("[data-turn-on]");
  const before = await turnOn.boundingBox();
  if (!before) throw new Error("Turn on isn't shown");
  const x = before.x + before.width / 2;
  const y = before.y + before.height / 2;
  if (input === "mouse") {
    await page.mouse.move(x, y);
    await page.mouse.down();
    // The field's blur has run by now; Turn on must still be under the pointer.
    await page.waitForTimeout(80);
    const during = await turnOn.boundingBox();
    check(during?.y === before.y, `${label}: Turn on doesn't move between press and release`);
    await page.mouse.up();
  } else if (input === "touch") {
    await page.touchscreen.tap(x, y);
  } else {
    await turnOn.focus();
    await page.keyboard.press("Enter");
  }
  if (save === "fail" || save === "fail-once") {
    await page.waitForTimeout(1200);
    check((await calls(page, "activateAgentSetup")) === 0, `${label}: nothing turns on`);
    check(
      (await page.locator("[data-review-focus] input").inputValue()) === "Payments API",
      `${label}: the focus stays as typed`,
    );
    // Pressed again, without going back into the field: the focus is saved
    // first, and it turns on only once the server has it.
    await press(page, input);
    await page.waitForTimeout(1200);
    check((await calls(page, "updateAgentSetup")) === 2, `${label}, again: the focus is saved`);
    if (save === "fail") {
      check((await calls(page, "activateAgentSetup")) === 0, `${label}, again: nothing turns on`);
    } else {
      await page.locator("[data-agent-setup-done]").waitFor({ timeout: 5000 });
      check((await calls(page, "activateAgentSetup")) === 1, `${label}, again: turned on once`);
      const activation = await lastRequest(page, "activateAgentSetup");
      check(activation?.expectedRevision === 2, `${label}, again: on the revision with the focus`);
    }
  } else {
    await page
      .locator("[data-agent-setup-done]")
      .waitFor({ timeout: 5000 })
      .catch(() => undefined);
    check((await calls(page, "activateAgentSetup")) === 1, `${label}: Turn on turns it on once`);
    check((await calls(page, "updateAgentSetup")) === 1, `${label}: the focus is saved first`);
  }
  await page.context().close();
}

try {
  for (const width of process.env.OPENGENI_AGENT_SETUP_SCREENSHOTS_ONLY === "1" ? [] : [900, 390]) {
    for (const input of ["mouse", "touch", "keyboard"] as const) {
      for (const save of ["1200", "0", "fail", "fail-once"]) {
        await focusThenTurnOn(input, save, width);
      }
    }
  }

  // Run now: only when asked, once, for a schedule.
  const runNow = await open("view=review", 900);
  await runNow.locator("[data-turn-on-run-now]").click();
  check(
    (await runNow.locator("[data-turn-on]").textContent()) === "Turn on and run now",
    "run now: Turn on says it runs now",
  );
  await runNow.locator("[data-turn-on]").dblclick();
  await runNow.locator("[data-agent-setup-done]").waitFor();
  check((await calls(runNow, "activateAgentSetup")) === 1, "run now: turned on once");
  check((await calls(runNow, "triggerScheduledTask")) === 1, "run now: one run started");
  await runNow.context().close();
  const manual = await open("view=review&when=manual", 900);
  check(
    (await manual.locator("[data-turn-on-run-now]").count()) === 0,
    "run now: not offered when it runs only when asked",
  );
  await manual.context().close();

  // Cloud lines: the same 24px tile as GitHub's row, in line with it.
  for (const clouds of ["aws", "aws,gcp", "none"]) {
    const page = await open(`view=card&template=optimizer&clouds=${clouds}`, 1280);
    await page.locator("[data-setup-cloud-row]").first().waitFor();
    const github = await page.locator("[data-slot='logo-tile']").first().boundingBox();
    const tiles = page.locator("[data-setup-cloud-row] [data-slot='logo-tile']");
    const count = await tiles.count();
    check(count > 0, `clouds ${clouds}: each line has a tile`);
    for (let index = 0; index < count; index += 1) {
      const box = await tiles.nth(index).boundingBox();
      check(
        box?.width === 24 && box.height === 24 && box.x === github?.x,
        `clouds ${clouds}: line ${index + 1} has a 24px tile in line with GitHub's`,
      );
    }
    const generic = await page
      .locator("[data-setup-cloud-missing] [data-setup-cloud-generic]")
      .count();
    // "aws" and "none" miss several clouds: a plain cloud. "aws,gcp" misses only Azure: its mark.
    check(
      generic === (clouds === "aws,gcp" ? 0 : 1),
      `clouds ${clouds}: the right icon for what's missing`,
    );
    await page.context().close();
  }

  // The access list: GitHub (with its repositories), each cloud row and Slack
  // are peers, each but the first under the same inset hairline, with no rule
  // above a row's own repositories or channel and no other rule in the list.
  const accessRows = (page: Page) =>
    page.evaluate(() => {
      const list = document.querySelector(
        "[data-setup-access] ul[aria-label='What it has access to']",
      );
      if (!list) return null;
      return [...list.children].map((element) => {
        const row = element as HTMLElement;
        const line = getComputedStyle(row, "::before");
        const box = row.getBoundingClientRect();
        const tile = row.querySelector("[data-slot='logo-tile']")?.getBoundingClientRect();
        const kind = row.hasAttribute("data-setup-cloud-row")
          ? "cloud"
          : row.querySelector("[data-setup-updates-switch]")
            ? "slack"
            : row.querySelector("[data-setup-tool]")
              ? "tool"
              : "nested";
        return {
          kind,
          line: line.content !== "none" && line.display !== "none" && line.height === "1px",
          lineX: Math.round(box.left + parseFloat(line.left || "0")),
          lineWidth: Math.round(parseFloat(line.width || "0")),
          ruled: getComputedStyle(row).borderTopWidth !== "0px",
          height: Math.round(box.height),
          offCenter: tile ? Math.abs((tile.top + tile.bottom) / 2 - (box.top + box.bottom) / 2) : 0,
        };
      });
    });
  const setSwitch = async (page: Page, selector: string, on: boolean) => {
    const control = page.locator(selector);
    if (((await control.getAttribute("aria-checked")) === "true") !== on) await control.click();
  };
  for (const width of [1280, 390]) {
    for (const [name, query, github, slack, cloudRows] of [
      // Bendik's screen: GitHub and Slack off, no cloud identity.
      ["off/off/no cloud", "template=incident-responder&clouds=none", false, false, 1],
      ["mixed, GitHub expanded, Slack on", "template=optimizer&clouds=aws", true, true, 2],
      ["two clouds", "template=optimizer&clouds=aws,gcp", true, false, 3],
      ["clouds only", "template=optimizer&clouds=aws", false, false, 2],
      ["clouds still loading", "template=optimizer&clouds=pending", true, false, 0],
    ] as const) {
      const page = await open(`view=card&${query}`, width);
      await page.locator("[data-setup-access]").waitFor();
      if (cloudRows > 0) await page.locator("[data-setup-cloud-row]").first().waitFor();
      else await page.waitForTimeout(500);
      await setSwitch(page, "[data-setup-tool='github.com']", github);
      await setSwitch(page, "[data-setup-updates-switch]", slack);
      const rows = (await accessRows(page)) ?? [];
      const peers = rows.filter((row) => row.kind !== "nested");
      const what = `dividers ${name} ${width}`;
      check(
        rows.filter((row) => row.kind === "cloud").length === cloudRows,
        `${what}: ${cloudRows} cloud rows`,
      );
      check(peers.at(-1)?.kind === "slack", `${what}: Slack is the last row of the same list`);
      check(
        (await page.locator("[data-setup-access] [data-slot='row-list']").count()) === 1,
        `${what}: one list`,
      );
      check(rows[0]?.line === false, `${what}: no hairline above the first row`);
      check(
        peers.slice(1).every((row) => row.line) &&
          rows.every((row) => row.kind !== "nested" || !row.line),
        `${what}: a hairline above every other row, none above repositories or a channel`,
      );
      const lines = rows.filter((row) => row.line);
      check(
        lines.every(
          (row) => row.lineX === lines[0]!.lineX && row.lineWidth === lines[0]!.lineWidth,
        ),
        `${what}: every hairline has the same inset and width`,
      );
      check(
        rows.every((row) => !row.ruled),
        `${what}: no other rule in the list`,
      );
      check(
        peers.every((row) => row.height >= 64 && row.offCenter <= 1),
        `${what}: every row has the list's height with its tile centred`,
      );
      check(
        (await page.locator("[data-setup-repositories]").count()) === (github ? 1 : 0) &&
          (await page.locator("[data-setup-updates-channel]").count()) === (slack ? 1 : 0),
        `${what}: repositories and channel only under rows that are on`,
      );
      await page.context().close();
    }
  }

  if (process.env.OPENGENI_AGENT_SETUP_CHECKS_ONLY === "1") throw new Error("checks only");
  // Screenshots: each featured agent's card, both themes, desktop and phone.
  for (const template of ["pr-reviewer", "optimizer", "incident-responder"]) {
    for (const theme of ["light", "dark"]) {
      for (const width of [1280, 390]) {
        const page = await open(`view=card&template=${template}&theme=${theme}`, width);
        await page.locator("[data-agent-setup-card]").waitFor();
        await page.waitForTimeout(300);
        await page.screenshot({
          path: `${output}/card-${template}-${width}-${theme}.png`,
          fullPage: true,
        });
        await page.context().close();
      }
    }
  }
  for (const theme of ["light", "dark"]) {
    for (const width of [1280, 390]) {
      // Clouds: one inherited and several missing; two inherited and one missing.
      for (const [name, clouds] of [
        ["mixed", "aws"],
        ["single", "aws,gcp"],
      ]) {
        const page = await open(
          `view=card&template=optimizer&clouds=${clouds}&theme=${theme}`,
          width,
        );
        await page.locator("[data-setup-cloud-row]").first().waitFor();
        await page.waitForTimeout(300);
        await page.screenshot({
          path: `${output}/card-clouds-${name}-${width}-${theme}.png`,
          fullPage: true,
        });
        await page.context().close();
      }
      // The access list's dividers: Bendik's screen (GitHub and Slack off, no
      // cloud), GitHub expanded with a cloud and Slack on, and clouds only.
      for (const [name, query, github, slack] of [
        ["off-off-nocloud", "template=incident-responder&clouds=none", false, false],
        ["expanded-slack", "template=optimizer&clouds=aws", true, true],
        ["clouds-only", "template=optimizer&clouds=aws,gcp", false, false],
      ] as const) {
        const page = await open(`view=card&${query}&theme=${theme}`, width);
        await page.locator("[data-setup-cloud-row]").first().waitFor();
        for (const [selector, on] of [
          ["[data-setup-tool='github.com']", github],
          ["[data-setup-updates-switch]", slack],
        ] as const) {
          const control = page.locator(selector);
          if (((await control.getAttribute("aria-checked")) === "true") !== on)
            await control.click();
        }
        await page.mouse.move(0, 0);
        await page.waitForTimeout(300);
        await page.screenshot({
          path: `${output}/card-dividers-${name}-${width}-${theme}.png`,
          fullPage: true,
        });
        await page.context().close();
      }
      // Slack on, with its channel; an editor open with Done.
      const card = await open(`view=card&template=optimizer&theme=${theme}`, width);
      await card.locator("[data-setup-updates-switch]").click();
      await card.locator("[aria-label='Change when it runs']").click();
      await card.waitForTimeout(300);
      await card.screenshot({
        path: `${output}/card-editing-${width}-${theme}.png`,
        fullPage: true,
      });
      await card.context().close();
      const review = await open(`view=review&tools=none&theme=${theme}`, width);
      await review.locator("[data-review-focus-edit]").click();
      await review.locator("[data-review-focus] input").fill("Payments API");
      await review.locator("[data-turn-on-run-now]").click();
      await review.waitForTimeout(300);
      await review.screenshot({ path: `${output}/review-${width}-${theme}.png`, fullPage: true });
      await review.context().close();
    }
  }
} catch (error) {
  if (!(error instanceof Error && error.message === "checks only")) throw error;
} finally {
  await browser.close();
  await web.stop();
}

if (failures.length > 0) {
  console.error(`${failures.length} failed:\n${failures.join("\n")}`);
  process.exit(1);
}
console.log(`All checks passed. Screenshots in ${output}`);
