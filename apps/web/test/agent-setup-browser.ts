// The guided setup in a real browser (agent-setup-fixture.tsx): checks that a
// press on Turn on right after typing a focus lands, by mouse, touch and
// keyboard, with a slow, an instant and a failing save, and that a run now
// starts once, and that cloud lines use the tool rows' 24px tile. Then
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
    await page.locator("[data-setup-clouds]").waitFor();
    const github = await page.locator("[data-slot='logo-tile']").first().boundingBox();
    const tiles = page.locator("[data-setup-clouds] [data-slot='logo-tile']");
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
        await page.locator("[data-setup-clouds]").waitFor();
        await page.waitForTimeout(300);
        await page.screenshot({
          path: `${output}/card-clouds-${name}-${width}-${theme}.png`,
          fullPage: true,
        });
        await page.context().close();
      }
      // Slack on, with its channel; an editor open with Done.
      const card = await open(`view=card&template=optimizer&theme=${theme}`, width);
      await card.locator("[data-setup-updates] [role='switch']").click();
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
