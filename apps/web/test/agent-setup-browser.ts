// The guided setup in a real browser (agent-setup-fixture.tsx): checks that
// Turn on lands by mouse, touch and keyboard with no focus in the review,
// that the chat's saved plan shows once above the review and Turn on approves
// the plan shown,
// that Incident responder's Alerts / Schedule / When asked stay in view and
// keep their details, that a run now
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

/** Turn on by mouse, touch or keyboard turns it on once, with no focus field in the review. */
async function turnOnBy(input: Input, width: number) {
  const label = `${input}, ${width}px`;
  const page = await open("view=review", width, input === "touch");
  check(
    (await page.locator("[data-review-focus]").count()) === 0,
    `${label}: the review has no focus`,
  );
  await press(page, input);
  await page
    .locator("[data-agent-setup-done]")
    .waitFor({ timeout: 5000 })
    .catch(() => undefined);
  check((await calls(page, "activateAgentSetup")) === 1, `${label}: Turn on turns it on once`);
  check((await calls(page, "updateAgentSetup")) === 0, `${label}: nothing else is saved first`);
  await page.context().close();
}

const PLAN = "Rank the biggest cost savings first\nFlag slow CI jobs with their numbers";
const NEW_PLAN = "Rank the biggest cost savings first\nList unused databases";

/**
 * The chat's saved plan shows once, above the review. A plan the chat saves
 * after the review loaded stops Turn on, which then shows it; the next press
 * approves the plan now shown.
 */
async function planTurnOnBy(input: Input, width: number) {
  const label = `plan, ${input}, ${width}px`;
  const page = await open(`view=review&plan=${encodeURIComponent(PLAN)}`, width, input === "touch");
  const plan = page.locator("[data-review-plan]");
  await plan.waitFor();
  const review = page.locator("[data-agent-setup-review]");
  const [planBox, reviewBox] = [await plan.boundingBox(), await review.boundingBox()];
  check(
    (await plan.count()) === 1 &&
      (await plan.innerText()).includes("Flag slow CI jobs") &&
      !(await review.innerText()).includes("Flag slow CI jobs"),
    `${label}: the plan shows once, outside the review`,
  );
  check(
    planBox !== null && reviewBox !== null && planBox.y + planBox.height <= reviewBox.y,
    `${label}: the plan is above the review`,
  );
  await page.evaluate(
    (next) => (window as unknown as { __savePlan: (plan: string) => void }).__savePlan(next),
    NEW_PLAN,
  );
  await press(page, input);
  await page
    .locator("[data-review-plan]", { hasText: "List unused databases" })
    .waitFor({ timeout: 5000 })
    .catch(() => undefined);
  check(
    (await calls(page, "activateAgentSetup")) === 1 &&
      (await page.locator("[data-agent-setup-done]").count()) === 0,
    `${label}: a plan saved since stops Turn on`,
  );
  check(
    (await plan.innerText()).includes("List unused databases"),
    `${label}: the review then shows the new plan`,
  );
  await press(page, input);
  await page
    .locator("[data-agent-setup-done]")
    .waitFor({ timeout: 5000 })
    .catch(() => undefined);
  const sent = await page.evaluate(() =>
    (window as unknown as { __setupCalls: unknown[][] }).__setupCalls
      .filter((call) => call[0] === "activateAgentSetup")
      .map((call) => (call[1] as { plan?: string }).plan ?? null),
  );
  check(
    sent.length === 2 &&
      sent[1] === NEW_PLAN &&
      (await page.locator("[data-agent-setup-done]").count()) === 1,
    `${label}: the next press turns it on with the plan shown`,
  );
  await page.context().close();
}

try {
  for (const width of process.env.OPENGENI_AGENT_SETUP_SCREENSHOTS_ONLY === "1" ? [] : [900, 390]) {
    for (const input of ["mouse", "touch", "keyboard"] as const) {
      await turnOnBy(input, width);
      await planTurnOnBy(input, width);
    }
  }

  // The picked option reads clearly in both themes: its own border and text
  // colour, not only a faint fill on the track.
  for (const theme of ["light", "dark"]) {
    const page = await open(
      `view=card&template=incident-responder&clouds=none&theme=${theme}`,
      390,
    );
    const segments = page.locator("[data-setup-when] [role='radio']");
    await segments.first().waitFor();
    const looks = await segments.evaluateAll((nodes) =>
      nodes.map((node) => {
        const style = getComputedStyle(node);
        return `${style.color}|${style.borderTopColor}|${style.backgroundColor}`;
      }),
    );
    const [on, ...off] = looks;
    check(
      off.every((look) => {
        const [color, border, background] = look.split("|");
        const [onColor, onBorder, onBackground] = on!.split("|");
        return color !== onColor && border !== onBorder && background !== onBackground;
      }),
      `when ${theme}: the picked option has its own text, border and fill`,
    );
    await page.context().close();
  }

  // An approval set back to Block with the real selector clears a plan that
  // may count on it in the same save and asks the chat for one that fits.
  const MERGE_RULE = "[data-review-rule='github.com:merge_pull_request,pull_request_merge']";
  const approvalSaves = (page: Page) =>
    page.evaluate(() =>
      (window as unknown as { __setupCalls: unknown[][] }).__setupCalls
        .filter((call) => call[0] === "updateAgentSetup")
        .map((call) => {
          const request = call[1] as { plan?: unknown; choice?: { approvals: unknown[] } };
          return `${"plan" in request ? String(request.plan) : "-"}:${request.choice?.approvals.length ?? "-"}`;
        }),
    );
  const pick = async (page: Page, option: RegExp) => {
    await page.locator(MERGE_RULE).locator("[role='combobox']").click();
    await page.locator("[role='option']").filter({ hasText: option }).first().click();
  };
  for (const [theme, width] of [
    ["light", 1280],
    ["light", 390],
    ["dark", 1280],
    ["dark", 390],
  ] as const) {
    const label = `approval ${width} ${theme}`;
    const page = await open(
      `view=review&approvals=ask&plan=${encodeURIComponent(PLAN)}&theme=${theme}`,
      width,
    );
    await page.locator("[data-review-plan]").waitFor();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await page.screenshot({
      path: `${output}/approval-block-before-${width}-${theme}.png`,
      fullPage: true,
    });
    await pick(page, /^Block/);
    await page
      .locator("[data-review-plan]")
      .waitFor({ state: "detached", timeout: 5000 })
      .catch(() => undefined);
    check(
      (await approvalSaves(page)).join(",") === "null:0",
      `${label}: Block saves the choice and clears the plan in one save`,
    );
    check(
      (await page.locator("[data-review-plan]").count()) === 0,
      `${label}: the plan no longer shows`,
    );
    const told = await page.evaluate(() => (window as unknown as { __sent: string[] }).__sent);
    check(
      told.length === 1 &&
        told[0]!.startsWith("Changed: ") &&
        told[0]!.endsWith("Update its plan to fit."),
      `${label}: the chat is asked for a plan that fits`,
    );
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await page.screenshot({
      path: `${output}/approval-block-after-${width}-${theme}.png`,
      fullPage: true,
    });
    await page.context().close();
  }
  // Loosening one takes nothing away: the plan stays and the chat hears nothing.
  {
    const page = await open(`view=review&plan=${encodeURIComponent(PLAN)}`, 1280);
    await page.locator("[data-review-plan]").waitFor();
    await pick(page, /^Ask first/);
    await page
      .waitForFunction(
        () =>
          (window as unknown as { __setupCalls: unknown[][] }).__setupCalls.some(
            (call) => call[0] === "updateAgentSetup",
          ),
        undefined,
        { timeout: 5000 },
      )
      .catch(() => undefined);
    await page.waitForTimeout(300);
    const told = await page.evaluate(() => (window as unknown as { __sent: string[] }).__sent);
    check(
      (await approvalSaves(page)).join(",") === "-:2" &&
        (await page.locator("[data-review-plan]").count()) === 1 &&
        told.length === 0,
      "approval loosened: saved, the plan stays and the chat isn't asked for another",
    );
    await page.context().close();
  }

  // An older setup's scope shows with the plan, and Remove takes it out before Turn on.
  for (const width of [900, 390]) {
    const page = await open(
      `view=review&scope=${encodeURIComponent("Payments API")}&plan=${encodeURIComponent(PLAN)}`,
      width,
    );
    const scope = page.locator("[data-review-scope]");
    await scope.waitFor();
    check(
      (await page.locator("[data-review-plan]").count()) === 1 &&
        (await scope.innerText()).includes("It looks at: Payments API"),
      `scope ${width}: an older scope shows with the plan`,
    );
    await page.locator("[aria-label='Remove what it looks at']").click();
    await scope.waitFor({ state: "detached", timeout: 5000 }).catch(() => undefined);
    await press(page, "mouse");
    await page
      .locator("[data-agent-setup-done]")
      .waitFor({ timeout: 5000 })
      .catch(() => undefined);
    const sent = await page.evaluate(() =>
      (window as unknown as { __setupCalls: unknown[][] }).__setupCalls
        .filter((call) => call[0] === "updateAgentSetup" || call[0] === "activateAgentSetup")
        .map((call) => {
          const request = call[1] as {
            expectedRevision: number;
            plan?: string;
            choice?: { scope: string | null };
          };
          return `${call[0]}:${request.expectedRevision}:${request.choice?.scope ?? ""}:${request.plan ?? ""}`;
        }),
    );
    check(
      sent.join(",") === `updateAgentSetup:1::,activateAgentSetup:2::${PLAN}`,
      `scope ${width}: Remove saves first, then Turn on approves the plan without it`,
    );
    const told = await page.evaluate(() => (window as unknown as { __sent: string[] }).__sent);
    check(
      told.length === 1 && told[0]!.endsWith("It no longer looks only at Payments API."),
      `scope ${width}: the chat is told it no longer looks only there`,
    );
    await page.context().close();
  }

  // The chat saves only its plan while the review is open: a review edit still
  // saves (once more, on top), the new plan shows, and Turn on approves exactly it.
  for (const [theme, width] of [
    ["light", 1280],
    ["light", 390],
    ["dark", 1280],
    ["dark", 390],
  ] as const) {
    const page = await open(
      `view=review&scope=${encodeURIComponent("Payments API")}&plan=${encodeURIComponent(PLAN)}&theme=${theme}`,
      width,
    );
    await page.locator("[data-review-scope]").waitFor();
    await page.evaluate((plan) => {
      (window as unknown as { __savePlan: (plan: string) => void }).__savePlan(plan);
    }, NEW_PLAN);
    await page.locator("[aria-label='Remove what it looks at']").click();
    await page
      .locator("[data-review-scope]")
      .waitFor({ state: "detached", timeout: 5000 })
      .catch(() => undefined);
    check(
      (await page.locator("[data-review-scope]").count()) === 0 &&
        (await page.locator("[data-review-plan]").innerText()).includes("List unused databases"),
      `plan-only ${width} ${theme}: the edit is kept and the chat's new plan shows`,
    );
    await page.mouse.move(0, 0);
    await page.screenshot({
      path: `${output}/review-plan-retry-${width}-${theme}.png`,
      fullPage: true,
    });
    await press(page, "mouse");
    await page
      .locator("[data-agent-setup-done]")
      .waitFor({ timeout: 5000 })
      .catch(() => undefined);
    const sent = await page.evaluate(() =>
      (window as unknown as { __setupCalls: unknown[][] }).__setupCalls
        .filter((call) => call[0] === "updateAgentSetup" || call[0] === "activateAgentSetup")
        .map((call) => {
          const request = call[1] as { expectedRevision: number; plan?: string };
          return `${call[0]}:${request.expectedRevision}:${request.plan ?? ""}`;
        }),
    );
    check(
      sent.join(",") === `updateAgentSetup:1:,updateAgentSetup:2:,activateAgentSetup:3:${NEW_PLAN}`,
      `plan-only ${width} ${theme}: one retry on top of the plan, then Turn on approves the plan shown`,
    );
    await page.context().close();
  }

  // Incident responder: Alerts, Schedule and When asked stay in view. Each
  // keeps its own time or event when another is picked; nothing is hidden
  // behind a link, and every option can be reached and picked.
  for (const width of [1280, 390]) {
    const page = await open("view=card&template=incident-responder&clouds=none", width);
    const what = `when ${width}`;
    const segments = page.locator("[data-setup-when] [role='radio']");
    await segments.first().waitFor();
    check(
      (await segments.allTextContents()).join("/") === "Alerts/Schedule/When asked",
      `${what}: Alerts, Schedule and When asked are in view`,
    );
    const summary = page.locator("[data-setup-when-summary]");
    const selected = async () =>
      page.locator("[data-setup-when] [role='radio'][aria-checked='true']").textContent();
    check(
      (await selected()) === "Alerts" && (await summary.textContent()) === "When an alert arrives",
      `${what}: it starts on an alert`,
    );
    check(
      (await page.locator("[data-setup-when-note], [data-setup-when-alternative]").count()) === 0 &&
        !(await page.locator("[data-setup-when-section]").textContent())?.includes("webhook"),
      `${what}: no webhook paragraph or link`,
    );
    // Its event, then another one; then Schedule with a new time.
    await page.locator("[aria-label='Change its event']").click();
    const eventCards = page.locator("[data-setup-events] [role='radio']");
    check((await eventCards.count()) === 3, `${what}: its event choices are reachable`);
    await eventCards.nth(1).click();
    await page.locator("[aria-label='Done: its event']").click();
    const slackEvent = await summary.textContent();
    check(slackEvent === "When someone posts in a Slack channel", `${what}: another event is kept`);
    await segments.nth(1).click();
    check(
      (await selected()) === "Schedule" &&
        /every day at 08:00/i.test((await summary.textContent()) ?? ""),
      `${what}: Schedule shows its daily 08:00 log check`,
    );
    check(
      (await page
        .locator("[data-setup-when-section] input, [data-setup-when-section] select")
        .count()) === 0,
      `${what}: its time opens only on demand`,
    );
    await page.locator("[aria-label='Change its time']").click();
    await page.locator("[data-setup-when-section] input[placeholder='08:00']").fill("07:30");
    await page.locator("[aria-label='Done: its time']").click();
    const scheduled = await summary.textContent();
    check(/07:30/.test(scheduled ?? ""), `${what}: the new time shows`);
    // Back and forth: each keeps its own details, in the same place.
    const box = await page.locator("[data-setup-when]").boundingBox();
    await segments.nth(0).click();
    check((await summary.textContent()) === slackEvent, `${what}: back to Alerts keeps its event`);
    await segments.nth(2).click();
    check(
      (await selected()) === "When asked" &&
        /when you ask/.test((await summary.textContent()) ?? ""),
      `${what}: When asked says how it runs`,
    );
    await segments.nth(1).click();
    check((await summary.textContent()) === scheduled, `${what}: back to Schedule keeps its time`);
    const after = await page.locator("[data-setup-when]").boundingBox();
    check(
      box?.y === after?.y && box?.width === after?.width,
      `${what}: the choice stays in the same place`,
    );
    // Every segment is a visible, enabled radio a keyboard reaches.
    for (let index = 0; index < 3; index += 1) {
      const segment = segments.nth(index);
      check(
        (await segment.isVisible()) && (await segment.isEnabled()),
        `${what}: segment ${index + 1} can be picked`,
      );
    }
    // From the keyboard: back from its pencil into the choice, on to the next, and pick it.
    await page.locator("[aria-label='Change its time']").focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("ArrowRight");
    // The control moves focus on the next tick.
    await page.waitForTimeout(100);
    await page.keyboard.press("Space");
    check(
      (await selected()) === "When asked",
      `${what}: a keyboard reaches and picks the next one`,
    );
    await page.context().close();
  }
  // Done sits right-aligned on its heading's line, and opening or closing an
  // editor never moves the Alerts / Schedule / When asked control. Click,
  // touch and Enter on Done all close it, keeping the change.
  for (const theme of ["light", "dark"]) {
    for (const width of [1280, 390]) {
      for (const input of ["mouse", "touch", "keyboard"] as const) {
        const what = `done ${input} ${width} ${theme}`;
        const page = await open(
          `view=card&template=incident-responder&clouds=none&theme=${theme}`,
          width,
          input === "touch",
        );
        const section = page.locator("[data-setup-when-section]");
        const control = page.locator("[data-setup-when]");
        const heading = section.locator("[data-setup-heading]");
        await control.waitFor();
        const [controlBefore, headingBefore] = [
          await control.boundingBox(),
          await heading.boundingBox(),
        ];
        await page.locator("[aria-label='Change its event']").click();
        const done = section.locator("[data-setup-done]");
        await done.waitFor();
        const [doneBox, headingOpen, controlOpen, sectionBox] = [
          await done.boundingBox(),
          await heading.boundingBox(),
          await control.boundingBox(),
          await section.boundingBox(),
        ];
        const padding = await section.evaluate(
          (node) => Number.parseFloat(getComputedStyle(node).paddingRight) || 0,
        );
        const doneMiddle = doneBox ? doneBox.y + doneBox.height / 2 : -1;
        check(
          (await heading.locator("[data-setup-done]").count()) === 1 &&
            !!headingOpen &&
            doneMiddle >= headingOpen.y &&
            doneMiddle <= headingOpen.y + headingOpen.height,
          `${what}: Done is on the heading's line`,
        );
        check(
          !!doneBox &&
            !!sectionBox &&
            Math.abs(doneBox.x + doneBox.width - (sectionBox.x + sectionBox.width - padding)) <= 2,
          `${what}: Done is right-aligned`,
        );
        check(
          headingBefore?.height === headingOpen?.height && controlBefore?.y === controlOpen?.y,
          `${what}: opening adds no space and the control stays put`,
        );
        await section.locator("[data-setup-events] [role='radio']").nth(1).click();
        if (input === "mouse") await done.click();
        else if (input === "touch") await done.tap();
        else {
          await done.focus();
          await page.keyboard.press("Enter");
        }
        await done.waitFor({ state: "detached", timeout: 2000 }).catch(() => undefined);
        check(
          (await done.count()) === 0 &&
            (await page.locator("[data-setup-when-summary]").textContent()) ===
              "When someone posts in a Slack channel" &&
            (await control.boundingBox())?.y === controlBefore?.y,
          `${what}: Done closes it, keeps the change, and the control stays put`,
        );
        // Schedule's time: the same place for Done.
        await page.locator("[data-setup-when] [role='radio']").nth(1).click();
        await page.locator("[aria-label='Change its time']").click();
        check(
          (await heading.locator("[aria-label='Done: its time']").count()) === 1 &&
            (await control.boundingBox())?.y === controlBefore?.y,
          `${what}: its time's Done is on the heading's line too`,
        );
        await page.context().close();
      }
      // Another job's When and the reviewer's posts: Done on the heading's line.
      const page = await open(`view=card&template=pr-reviewer&theme=${theme}`, width);
      for (const [section, change] of [
        ["[data-setup-when-section]", "Change when it runs"],
        ["[data-setup-posts]", "Change what it posts"],
      ] as const) {
        await page.locator(`[aria-label='${change}']`).click();
        const box = page.locator(section);
        const [doneBox, headingBox] = [
          await box.locator("[data-setup-done]").boundingBox(),
          await box.locator("[data-setup-heading]").boundingBox(),
        ];
        const middle = doneBox ? doneBox.y + doneBox.height / 2 : -1;
        check(
          !!headingBox && middle >= headingBox.y && middle <= headingBox.y + headingBox.height,
          `done ${section} ${width} ${theme}: Done is on the heading's line`,
        );
        await box.locator("[data-setup-done]").click();
        check(
          (await box.locator("[data-setup-done]").count()) === 0 &&
            (await page.locator(`[aria-label='${change}']`).count()) === 1,
          `done ${section} ${width} ${theme}: Done closes it`,
        );
      }
      await page.context().close();
    }
  }

  // An event's trigger is set up before anything is added: closing it (Escape
  // or Cancel) adds nothing and keeps the review; without a webhook, Create
  // webhook adds one and shows its URL, still adding no agent; its Turn on adds
  // the agent and the trigger together, once.
  for (const theme of ["light", "dark"]) {
    for (const width of [1280, 390]) {
      for (const close of ["Escape", "Cancel"] as const) {
        const what = `event ${close} ${width} ${theme}`;
        const shot = async (page: Page, name: string) => {
          if (close !== "Escape") return;
          await page.mouse.move(0, 0);
          // A double press selects a word; the picture shouldn't.
          await page.evaluate(() => window.getSelection()?.removeAllRanges());
          await page.waitForTimeout(300);
          await page.screenshot({
            path: `${output}/event-${name}-${width}-${theme}.png`,
            fullPage: true,
          });
        };
        let page = await open(
          `view=review&template=incident-responder&when=alerts&theme=${theme}`,
          width,
        );
        let action = page.locator("[data-turn-on]");
        await action.waitFor();
        await shot(page, "review");
        check(
          (await action.textContent()) === "Set up its trigger",
          `${what}: one action, Set up its trigger`,
        );
        let dialog = page.locator("[role='dialog']");
        await action.click();
        await dialog.waitFor();
        await shot(page, "dialog");
        check(
          (await calls(page, "activateAgentSetup")) === 0,
          `${what}: opening its trigger adds nothing`,
        );
        if (close === "Escape") await page.keyboard.press("Escape");
        else await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await dialog.waitFor({ state: "detached", timeout: 3000 }).catch(() => undefined);
        await shot(page, "closed");
        check(
          (await dialog.count()) === 0 &&
            (await calls(page, "activateAgentSetup")) === 0 &&
            (await page.locator("[data-agent-setup-done]").count()) === 0 &&
            (await page.locator("[data-review-when]").textContent()) === "When an alert arrives",
          `${what}: closing adds nothing and the review keeps its choices`,
        );
        await action.click();
        await dialog.waitFor();
        check(
          (await dialog.locator("[data-agent-trigger-setup]").innerText()).includes(
            "It stays there even if you don't turn this on.",
          ) && (await calls(page, "createEventSource")) === 0,
          `${what}: its webhook is created only on its own press, and says it stays`,
        );
        await dialog.getByRole("button", { name: "Create webhook", exact: true }).click();
        await dialog.locator("[data-agent-trigger-webhook]").waitFor({ timeout: 5000 });
        await shot(page, "webhook");
        check(
          (await calls(page, "createEventSource")) === 1 &&
            (await calls(page, "activateAgentSetup")) === 0 &&
            (await page.locator("[data-agent-setup-done]").count()) === 0 &&
            (
              await dialog.locator("[data-agent-trigger-webhook] input").first().inputValue()
            ).startsWith("https://hooks.example.com/"),
          `${what}: its webhook URL shows in the dialog, with nothing else added`,
        );
        check(
          (await dialog.locator("[data-agent-trigger-webhook-page]").count()) === 0,
          `${what}: a webhook made here shows its secret, with no rotate link`,
        );
        // Closed and opened again: the webhook it made is used, not made twice.
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await dialog.waitFor({ state: "detached", timeout: 3000 }).catch(() => undefined);
        await action.click();
        await dialog.waitFor();
        await dialog.getByRole("button", { name: "Turn on", exact: true }).waitFor();
        check(
          (await dialog.getByRole("button", { name: "Create webhook", exact: true }).count()) ===
            0 &&
            (await calls(page, "createEventSource")) === 1 &&
            (await calls(page, "activateAgentSetup")) === 0,
          `${what}: reopened after a cancel, its webhook is used again, not created twice`,
        );
        check(
          (
            await dialog.locator("[data-agent-trigger-webhook] input").first().inputValue()
          ).startsWith("https://hooks.example.com/") &&
            !(await dialog.innerText()).includes("Signing secret"),
          `${what}: reopened, it shows that webhook's URL but not its secret again`,
        );
        const webhookPage = dialog.locator("[data-agent-trigger-webhook-page]");
        check(
          (await webhookPage.count()) === 1 &&
            (await webhookPage.getAttribute("target")) === "_blank" &&
            /^\/workspaces\/[^/]+\/automations\/sources\/[^/]+$/.test(
              (await webhookPage.getAttribute("href")) ?? "",
            ),
          `${what}: without its secret, the URL links to its page in a new tab to rotate it`,
        );
        await shot(page, "reopened");
        await dialog.getByRole("button", { name: "Turn on", exact: true }).dblclick();
        await page
          .locator("[data-agent-setup-done]")
          .waitFor({ timeout: 5000 })
          .catch(() => undefined);
        await shot(page, "done");
        const activations = await page.evaluate(() =>
          (window as unknown as { __setupCalls: unknown[][] }).__setupCalls
            .filter((call) => call[0] === "activateAgentSetup")
            .map((call) => (call[1] as { trigger: unknown }).trigger !== null),
        );
        check(
          activations.join(",") === "true" &&
            (await calls(page, "createEventSource")) === 1 &&
            (await page.locator("[data-agent-setup-done]").innerText()).includes("is on."),
          `${what}: its Turn on adds the agent and its trigger together, once`,
        );
        const openAgent = page.locator("[data-agent-setup-open]");
        check(
          (await openAgent.innerText()).trim() === "Open" &&
            (await openAgent.getAttribute("aria-label")) === "Open Incident responder",
          `${what}: the done card's Open is short and named in full`,
        );
        await page.context().close();

        // A workspace that already has a webhook: the dialog goes straight to Turn on.
        page = await open(
          `view=review&template=incident-responder&when=alerts&webhook=1&theme=${theme}`,
          width,
        );
        action = page.locator("[data-turn-on]");
        dialog = page.locator("[role='dialog']");
        await action.click();
        await dialog.waitFor();
        await dialog.getByRole("button", { name: "Turn on", exact: true }).waitFor();
        await shot(page, "turn-on");
        check(
          (await calls(page, "activateAgentSetup")) === 0 &&
            (await calls(page, "createEventSource")) === 0,
          `${what}: with a webhook in place nothing is created or added before Turn on`,
        );
        check(
          (await dialog.locator("[data-agent-trigger-webhook] input").first().inputValue()) ===
            "https://hooks.example.com/source-hook" &&
            (await dialog.innerText()).includes("Alerts"),
          `${what}: with a webhook in place its source and URL show before Turn on`,
        );
        check(
          (await dialog.innerText()).includes(
            "Each run starts a new chat with Incident responder",
          ) && !(await dialog.innerText()).includes("New chat each run"),
          `${what}: the setup's trigger step says each run starts a new chat, with no Chat choice`,
        );
        check(
          (await dialog.locator("[data-agent-trigger-webhook-page]").getAttribute("target")) ===
            "_blank",
          `${what}: a webhook they may change links to its page to rotate its secret`,
        );
        await page.context().close();

        // One they may only use: who has its secret, never a Rotate they can't reach.
        page = await open(
          `view=review&template=incident-responder&when=alerts&webhook=shared&theme=${theme}`,
          width,
        );
        dialog = page.locator("[role='dialog']");
        await page.locator("[data-turn-on]").click();
        await dialog.getByRole("button", { name: "Turn on", exact: true }).waitFor();
        await shot(page, "shared");
        check(
          (await dialog.locator("[data-agent-trigger-webhook-page]").count()) === 0 &&
            (await dialog.innerText()).includes("Its owner or a workspace admin has its secret."),
          `${what}: a webhook they may only use names who has its secret, with no rotate link`,
        );
        await page.context().close();

        // One turned off before the step opens counts as none: Create webhook.
        page = await open(
          `view=review&template=incident-responder&when=alerts&webhook=off&theme=${theme}`,
          width,
        );
        dialog = page.locator("[role='dialog']");
        await page.locator("[data-turn-on]").click();
        await dialog.getByRole("button", { name: "Create webhook", exact: true }).waitFor();
        await shot(page, "off");
        check(
          (await dialog.locator("[data-agent-trigger-webhook]").count()) === 0 &&
            !(await dialog.innerText()).includes("hooks.example.com/source-hook") &&
            (await calls(page, "createEventSource")) === 0,
          `${what}: a webhook turned off before the step opens counts as none`,
        );
        await page.context().close();
      }
    }
  }

  // The PR reviewer posts on the pull request: no Slack updates offered. Other jobs keep them.
  for (const [template, offered] of [
    ["pr-reviewer", false],
    ["optimizer", true],
    ["incident-responder", true],
  ] as const) {
    const page = await open(`view=card&template=${template}&clouds=none`, 1280);
    await page.locator("[data-agent-setup-card]").waitFor();
    check(
      ((await page.locator("[data-setup-updates-switch]").count()) === 1) === offered &&
        (await page.locator("[data-agent-setup-card]").innerText()).includes(
          "Also post to Slack",
        ) === offered,
      `slack ${template}: ${offered ? "offers" : "doesn't offer"} Slack updates`,
    );
    await page.context().close();
  }

  // Without event triggers on this server, Alerts says why and can't be picked.
  const off = await open("view=card&template=incident-responder&clouds=none&events=off", 1280);
  const alerts = off.locator("[data-setup-when] [role='radio']").first();
  await alerts.waitFor();
  check(
    (await alerts.isDisabled()) || (await alerts.getAttribute("aria-disabled")) === "true",
    "when, events off: Alerts can't be picked",
  );
  check(
    (await off.locator("[data-setup-events-off]").count()) === 1,
    "when, events off: it says why",
  );
  await off.context().close();
  // The review says once that the webhook comes when it's turned on; nothing claims it's on.
  const cueReview = await open("view=review&template=incident-responder&when=alerts", 900);
  await cueReview.locator("[data-review-when]").waitFor();
  check(
    ((await cueReview.locator("[data-agent-setup-review]").textContent()) ?? "").split("webhook")
      .length === 2,
    "when, review: one short webhook cue before Turn on",
  );
  check(
    !/Uses [^.]* · /.test((await cueReview.locator("body").textContent()) ?? ""),
    "when, review: no model line",
  );
  await cueReview.context().close();
  const modelCard = await open("view=card&template=incident-responder&clouds=none", 1280);
  await modelCard.locator("[data-setup-continue]").waitFor();
  check(
    !/Uses [^.]* · /.test((await modelCard.locator("body").textContent()) ?? ""),
    "card: no model line",
  );
  await modelCard.context().close();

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

  // A schedule saved but still being set up: on with a note, read again by itself, no run.
  // A schedule refused before it was saved: Add its trigger adds it once.
  for (const [pending, settles] of [
    ["1", "set up"],
    ["fail", "refused"],
  ] as const) {
    for (const width of [1280, 390]) {
      const label = `trigger ${settles}, ${width}px`;
      const page = await open(`view=review&pending=${pending}`, width);
      await page.locator("[data-turn-on]").click();
      const done = page.locator("[data-agent-setup-done]");
      await done.waitFor();
      const text = (await done.textContent()) ?? "";
      check(!text.includes("Add it on its page"), `${label}: no manual add on its page`);
      if (settles === "set up") {
        check(
          text.includes("Optimizer is on.") && text.includes("Its schedule is still being set up"),
          `${label}: on, with a note that its schedule is still being set up`,
        );
        check(!text.includes("Add its trigger"), `${label}: offers no retry`);
        await page
          .locator("[data-agent-setup-done]", { hasText: "still being set up" })
          .waitFor({ state: "detached", timeout: 10_000 });
      } else {
        check(text.includes("Its trigger isn't on yet."), `${label}: says it isn't on yet`);
        const add = page.locator("[data-agent-setup-add-trigger]");
        await add.waitFor();
        await add.dblclick();
      }
      await page.locator("[data-agent-setup-done]", { hasText: "Optimizer is on." }).waitFor();
      check(
        (await calls(page, "activateAgentSetup")) === (settles === "refused" ? 2 : 1),
        `${label}: ${settles === "refused" ? "Add its trigger adds it once through the setup" : "reading it again adds nothing"}`,
      );
      check((await calls(page, "triggerScheduledTask")) === 0, `${label}: starts no run`);
      await page.context().close();
    }
  }

  // A schedule the scheduler can't accept: added, not on, with its fix; no run.
  for (const width of [1280, 390]) {
    const label = `schedule rejected, ${width}px`;
    const page = await open("view=review&pending=rejected", width);
    await page.locator("[data-turn-on-run-now]").click();
    await page.locator("[data-turn-on]").click();
    const done = page.locator("[data-agent-setup-done]");
    await done.waitFor();
    const text = (await done.textContent()) ?? "";
    check(
      text.includes("Optimizer is added.") &&
        text.includes("Its schedule couldn't be set up. Change it on its page."),
      `${label}: added, with how to fix its schedule`,
    );
    check(
      !text.includes("is on.") && !text.includes("Add its trigger"),
      `${label}: not on, no retry`,
    );
    check((await calls(page, "triggerScheduledTask")) === 0, `${label}: starts no run`);
    await page.context().close();
  }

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
      // Incident responder's When: Alerts (its event open), Schedule (its time open), When asked.
      const when = await open(
        `view=card&template=incident-responder&clouds=none&theme=${theme}`,
        width,
      );
      const segments = when.locator("[data-setup-when] [role='radio']");
      await segments.first().waitFor();
      const shot = async (name: string) => {
        await when.mouse.move(0, 0);
        await when.waitForTimeout(300);
        await when.locator("[data-agent-setup-card]").screenshot({
          path: `${output}/when-${name}-${width}-${theme}.png`,
        });
      };
      await shot("alerts");
      await when.locator("[aria-label='Change its event']").click();
      await shot("alerts-event");
      await when.locator("[aria-label='Done: its event']").click();
      await segments.nth(1).click();
      await shot("schedule");
      await when.locator("[aria-label='Change its time']").click();
      await shot("schedule-time");
      await when.locator("[aria-label='Done: its time']").click();
      await segments.nth(2).click();
      await shot("manual");
      await when.context().close();
      const alertReview = await open(
        `view=review&template=incident-responder&when=alerts&theme=${theme}`,
        width,
      );
      await alertReview.locator("[data-review-when]").waitFor();
      await alertReview.waitForTimeout(300);
      await alertReview.screenshot({
        path: `${output}/review-alerts-${width}-${theme}.png`,
        fullPage: true,
      });
      await alertReview.context().close();
      // A schedule saved and still being set up: the card under the chat.
      const pending = await open(`view=review&pending=1&theme=${theme}`, width);
      await pending.locator("[data-turn-on]").click();
      await pending.locator("[data-agent-setup-done]", { hasText: "still being set up" }).waitFor();
      await pending.mouse.move(0, 0);
      await pending.waitForTimeout(300);
      await pending.screenshot({ path: `${output}/pending-${width}-${theme}.png`, fullPage: true });
      await pending.context().close();
      const rejected = await open(`view=review&pending=rejected&theme=${theme}`, width);
      await rejected.locator("[data-turn-on]").click();
      await rejected
        .locator("[data-agent-setup-done]", { hasText: "couldn't be set up" })
        .waitFor();
      await rejected.mouse.move(0, 0);
      await rejected.waitForTimeout(300);
      await rejected.screenshot({
        path: `${output}/rejected-${width}-${theme}.png`,
        fullPage: true,
      });
      await rejected.context().close();
      const planned = await open(
        `view=review&plan=${encodeURIComponent(PLAN)}&theme=${theme}`,
        width,
      );
      await planned.locator("[data-review-plan]").waitFor();
      await planned.waitForTimeout(300);
      await planned.screenshot({
        path: `${output}/review-plan-${width}-${theme}.png`,
        fullPage: true,
      });
      await planned.context().close();
      const scoped = await open(
        `view=review&scope=${encodeURIComponent("Payments API")}&plan=${encodeURIComponent(PLAN)}&theme=${theme}`,
        width,
      );
      await scoped.locator("[data-review-scope]").waitFor();
      await scoped.waitForTimeout(300);
      await scoped.screenshot({
        path: `${output}/review-scope-plan-${width}-${theme}.png`,
        fullPage: true,
      });
      await scoped.context().close();
      const review = await open(`view=review&tools=none&theme=${theme}`, width);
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
