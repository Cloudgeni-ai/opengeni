// Real touch on the approval card while the card changes under the finger.
//
// A browser sends a tap's click to whatever is under the finger when it lifts,
// not to what it was put down on. A decision may only come from a press that
// began on that same button, for that same request, while it was usable.
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";
// Types `window.approvalPress`.
import type {
  ApprovalPressDecision,
  PressQuestion,
} from "../../packages/react/demo/approval-press-test";

const repoRoot = new URL("../..", import.meta.url).pathname;
// The first page load builds the demo.
setDefaultTimeout(60_000);

type Point = { x: number; y: number };

describe("a press that spans a change of the approval card", () => {
  let browser: Browser;
  let demo: StartedProcess;
  let baseUrl: string;

  beforeAll(async () => {
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const configuredChromium = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    const sandboxChromium = "/usr/local/bin/chromium";
    const executablePath =
      configuredChromium ?? (existsSync(sandboxChromium) ? sandboxChromium : undefined);
    browser = await chromium.launch(executablePath ? { executablePath } : undefined);
    demo = await startProcess(
      [
        "bun",
        "run",
        "vite",
        "dev",
        "demo",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--strictPort",
        "--force",
      ],
      {
        cwd: `${repoRoot}/packages/react`,
        ready: async () =>
          (
            await fetch(`${baseUrl}/approval-press-test.html`, {
              signal: AbortSignal.timeout(2_000),
            }).catch(() => null)
          )?.ok === true,
        timeoutMs: 45_000,
      },
    );
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([demo?.stop(), browser?.close()]);
  }, 30_000);

  type Card = {
    page: Page;
    /** The middle of a button of the card, by its words. */
    at: (name: string | RegExp) => Promise<Point>;
    down: (point: Point) => Promise<void>;
    up: () => Promise<void>;
    decisions: () => Promise<ApprovalPressDecision[]>;
    /** Clicks the browser sent to an enabled button, so "nothing decided" is not a lost tap. */
    clicked: () => Promise<string[]>;
  };

  async function card(
    width: number,
    pointer: "touch" | "mouse",
    run: (card: Card) => Promise<void>,
  ): Promise<void> {
    const context = await browser.newContext({
      viewport: { width, height: 844 },
      hasTouch: pointer === "touch",
      isMobile: pointer === "touch" && width < 600,
    });
    const page = await context.newPage();
    try {
      await page.goto(`${baseUrl}/approval-press-test.html`);
      await page.waitForFunction(() => Boolean(window.approvalPress), undefined, {
        timeout: 30_000,
      });
      await page.evaluate(() => {
        const clicks: string[] = [];
        (window as unknown as { clicks: string[] }).clicks = clicks;
        window.addEventListener(
          "click",
          (event) => {
            const button = (event.target as Element).closest("button");
            if (button) clicks.push(button.textContent ?? "");
          },
          true,
        );
      });
      const cdp = await context.newCDPSession(page);
      const settledFrames = () =>
        page.evaluate(
          () =>
            new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );
      await run({
        page,
        at: async (name) => {
          const box = (await page.getByRole("button", { name }).boundingBox())!;
          return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        },
        down: async (point) => {
          if (pointer === "touch")
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [point],
            });
          else {
            await page.mouse.move(point.x, point.y);
            await page.mouse.down();
          }
          await settledFrames();
        },
        up: async () => {
          await settledFrames();
          if (pointer === "touch")
            await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          else await page.mouse.up();
          // The tap's click follows the lifted finger.
          await page.waitForTimeout(80);
        },
        decisions: () => page.evaluate(() => [...window.approvalPress!.decisions()]),
        clicked: () => page.evaluate(() => (window as unknown as { clicks: string[] }).clicks),
      });
    } finally {
      await context.close();
    }
  }

  for (const width of [390, 1440]) {
    describe(`touch at ${width} px`, () => {
      test("Decline that grows over a waiting Approve declines nothing", () =>
        card(width, "touch", async ({ page, at, down, up, decisions, clicked }) => {
          await page.evaluate(() => window.approvalPress!.wait("one"));
          const before = (await page.getByRole("button", { name: "Decline" }).boundingBox())!;
          const approve = (await page.locator("[data-og-review-approve]").boundingBox())!;
          expect(await page.locator("[data-og-review-approve]").isDisabled()).toBe(true);
          await down({ x: approve.x + approve.width / 2, y: approve.y + approve.height / 2 });
          await page.evaluate(() => window.approvalPress!.settle("one", ["reject"]));
          await page.locator("[data-og-review-approve]").waitFor({ state: "detached" });
          const after = (await page.getByRole("button", { name: "Decline" }).boundingBox())!;
          expect(after.x + after.width).toBeGreaterThan(before.x + before.width + 20);
          await up();
          expect(await clicked()).toEqual(["Decline"]);
          expect(await decisions()).toEqual([]);
          // The next tap on it counts.
          await down(await at("Decline"));
          await up();
          expect(await decisions()).toEqual([{ decision: "reject", id: "one" }]);
        }));

      test("Approve that becomes usable under a finger approves nothing", () =>
        card(width, "touch", async ({ page, at, down, up, decisions, clicked }) => {
          await page.evaluate(() => window.approvalPress!.wait("one"));
          const box = (await page.locator("[data-og-review-approve]").boundingBox())!;
          await down({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
          await page.evaluate(() => window.approvalPress!.settle("one", ["approve", "reject"]));
          await page.locator("[data-og-review-approve]:enabled").waitFor();
          await up();
          expect(await clicked()).toEqual(["Archive"]);
          expect(await decisions()).toEqual([]);
          await down(await at("Archive"));
          await up();
          expect(await decisions()).toEqual([{ decision: "approve", id: "one" }]);
        }));

      test("Approve replaced by Decline when the request goes out of date declines nothing", () =>
        card(width, "touch", async ({ page, at, down, up, decisions, clicked }) => {
          await page.evaluate(() => {
            window.approvalPress!.settle("one", ["approve", "reject"]);
            window.approvalPress!.wait("one");
          });
          await page.locator("[data-og-review-approve]:enabled").waitFor();
          await down(await at("Archive"));
          await page.evaluate(() => {
            window.approvalPress!.readAgain();
            window.approvalPress!.settle("one", ["reject"]);
          });
          await page.locator("[data-og-review-approve]").waitFor({ state: "detached" });
          await up();
          expect(await clicked()).toEqual(["Decline"]);
          expect(await decisions()).toEqual([]);
        }));

      for (const [name, decision] of [
        ["Archive", "approve"],
        ["Decline", "reject"],
      ] as const)
        test(`${decision} pressed for one request does not decide the next`, () =>
          card(width, "touch", async ({ page, at, down, up, decisions, clicked }) => {
            await page.evaluate(() => {
              window.approvalPress!.settle("one", ["approve", "reject"]);
              window.approvalPress!.settle("two", ["approve", "reject"]);
              window.approvalPress!.wait("one");
            });
            await page.locator("[data-og-review-approve]:enabled").waitFor();
            await down(await at(name));
            await page.evaluate(() => window.approvalPress!.wait("two"));
            await page
              .locator('[data-approval-id="two"] [data-og-review-approve]:enabled')
              .waitFor();
            await up();
            expect(await clicked()).toEqual([name]);
            expect(await decisions()).toEqual([]);
            await down(await at(name));
            await up();
            expect(await decisions()).toEqual([{ decision, id: "two" }]);
          }));

      test("Decline pressed before the same request's facts changed declines nothing", () =>
        card(width, "touch", async ({ page, at, down, up, decisions, clicked }) => {
          await page.evaluate(() => window.approvalPress!.waitWithFolder("one", "Reports"));
          await down(await at("Decline"));
          await page.evaluate(() => window.approvalPress!.waitWithFolder("one", "Invoices"));
          await up();
          expect(await clicked()).toEqual(["Decline"]);
          expect(await decisions()).toEqual([]);
        }));

      test("Allow pressed for one question does not answer the next", () =>
        card(width, "touch", async ({ page, at, down, up, decisions, clicked }) => {
          await page.evaluate(() => window.approvalPress!.ask("one", 1));
          await down(await at("Allow"));
          await page.evaluate(() => window.approvalPress!.ask("one", 2));
          await page.getByText("Archive folder number 2?").waitFor();
          await up();
          expect(await clicked()).toEqual(["Allow"]);
          expect(await decisions()).toEqual([]);
          await down(await at("Allow"));
          await up();
          expect(await decisions()).toEqual([{ decision: "approve", id: "one", round: 2 }]);
        }));

      test("Approve all decides only what waited when it was pressed", () =>
        card(width, "touch", async ({ page, at, down, up, decisions, clicked }) => {
          await page.evaluate(() => {
            for (const id of ["one", "two", "three"])
              window.approvalPress!.settle(id, ["approve", "reject"]);
            window.approvalPress!.wait("one", "two");
          });
          await page.getByRole("button", { name: /^Approve all/ }).waitFor();
          await down(await at(/^Approve all/));
          await page.evaluate(() => window.approvalPress!.wait("two", "three"));
          await page.waitForTimeout(50);
          await up();
          expect((await clicked()).length).toBe(1);
          expect(await decisions()).toEqual([]);
        }));

      test("a card that appears under a finger decides nothing", () =>
        card(width, "touch", async ({ page, at, down, up, decisions, clicked }) => {
          await page.evaluate(() => {
            window.approvalPress!.settle("one", ["approve", "reject"]);
            window.approvalPress!.wait("one");
          });
          await page.locator("[data-og-review-approve]:enabled").waitFor();
          const approve = await at("Archive");
          await page.evaluate(() => window.approvalPress!.wait());
          await down(approve);
          await page.evaluate(() => window.approvalPress!.wait("one"));
          await page.locator("[data-og-review-approve]:enabled").waitFor();
          await up();
          expect(await clicked()).toEqual(["Archive"]);
          expect(await decisions()).toEqual([]);
        }));

      for (const [kind, name, decision] of [
        ["yes-no", "Archive", "answered"],
        ["yes-no", "Keep", "answered"],
        ["yes-no", "Let the agent decide", "agent decides"],
        ["text", /^Send/, "answered"],
        ["skip", "Skip", "skipped"],
      ] as [PressQuestion, string | RegExp, ApprovalPressDecision["decision"]][])
        test(`${name} pressed for one of the agent's questions does not settle the next`, () =>
          card(width, "touch", async ({ page, at, down, up, decisions, clicked }) => {
            const ask = (id: string) =>
              page.evaluate((shown) => window.approvalPress!.question(...shown), [
                id,
                kind,
              ] as const);
            await ask("one");
            await down(await at(name));
            await ask("two");
            await up();
            expect((await clicked()).length).toBe(1);
            expect(await decisions()).toEqual([]);
            await down(await at(name));
            await up();
            expect(await decisions()).toEqual([{ decision, id: "two" }]);
          }));

      test("a question that appears under a finger is not answered", () =>
        card(width, "touch", async ({ page, at, down, up, decisions, clicked }) => {
          await page.evaluate(() => window.approvalPress!.question("one"));
          const archive = await at("Archive");
          await page.evaluate(() => window.approvalPress!.question());
          await down(archive);
          await page.evaluate(() => window.approvalPress!.question("one"));
          await up();
          expect(await clicked()).toEqual(["Archive"]);
          expect(await decisions()).toEqual([]);
        }));

      test("a connect card that appears or changes under a finger starts nothing", () =>
        card(width, "touch", async ({ page, down, up, decisions, clicked }) => {
          const middle = async () => {
            const box = (await page.locator("main button").boundingBox())!;
            return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
          };
          await page.evaluate(() => window.approvalPress!.connect("one"));
          const button = await middle();
          await down(button);
          await page.evaluate(() => window.approvalPress!.connect("two"));
          await up();
          await page.evaluate(() => window.approvalPress!.connect());
          await down(button);
          await page.evaluate(() => window.approvalPress!.connect("three"));
          await up();
          expect((await clicked()).length).toBe(2);
          expect(await decisions()).toEqual([]);
          await down(await middle());
          await up();
          expect(await decisions()).toEqual([{ decision: "connect", id: "three" }]);
        }));

      test("Decline pressed while the review loads still counts once it has loaded", () =>
        card(width, "touch", async ({ page, at, down, up, decisions }) => {
          await page.evaluate(() => window.approvalPress!.wait("one"));
          await down(await at("Decline"));
          await page.evaluate(() => window.approvalPress!.settle("one", ["approve", "reject"]));
          await page.locator("[data-og-review-approve]:enabled").waitFor();
          await up();
          expect(await decisions()).toEqual([{ decision: "reject", id: "one" }]);
        }));
    });
  }

  test("a mouse press that spans the change decides nothing", () =>
    card(1440, "mouse", async ({ page, at, down, up, decisions }) => {
      await page.evaluate(() => window.approvalPress!.wait("one"));
      const box = (await page.locator("[data-og-review-approve]").boundingBox())!;
      await down({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
      await page.evaluate(() => window.approvalPress!.settle("one", ["approve", "reject"]));
      await page.locator("[data-og-review-approve]:enabled").waitFor();
      await up();
      expect(await decisions()).toEqual([]);
      await down(await at("Archive"));
      await up();
      expect(await decisions()).toEqual([{ decision: "approve", id: "one" }]);
    }));

  for (const pointer of ["touch", "mouse"] as const)
    test(`a click with no press before it decides after a ${pointer} press elsewhere`, () =>
      card(1440, pointer, async ({ page, down, up, decisions }) => {
        await page.evaluate(() => {
          window.approvalPress!.settle("one", ["approve", "reject"]);
          window.approvalPress!.wait("one");
          // A page may keep its own clicks to itself.
          document.body.addEventListener("click", (event) => event.stopPropagation());
        });
        const approve = page.locator("[data-og-review-approve]:enabled");
        await approve.waitFor();
        await down({ x: 200, y: 200 });
        await up();
        // As some assistive technology may send it: a click count, no pointer.
        await approve.evaluate((button) =>
          button.dispatchEvent(
            new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
          ),
        );
        expect(await decisions()).toEqual([{ decision: "approve", id: "one" }]);
      }));

  for (const how of ["Enter", "Space", "click()", "simulated click"] as const)
    test(`${how} still decides, also after a press that never ended in a click`, () =>
      card(1440, "mouse", async ({ page, down, decisions }) => {
        await page.evaluate(() => {
          window.approvalPress!.settle("one", ["approve", "reject"]);
          window.approvalPress!.wait("one");
        });
        const approve = page.locator("[data-og-review-approve]:enabled");
        await approve.waitFor();
        // Down on the empty page, and never seen going up again.
        await down({ x: 200, y: 200 });
        if (how === "click()") await approve.evaluate((button: HTMLElement) => button.click());
        else if (how === "simulated click")
          // As a browser reports a click made for assistive technology.
          await approve.evaluate((button) =>
            button.dispatchEvent(
              new PointerEvent("click", {
                bubbles: true,
                cancelable: true,
                detail: 1,
                pointerId: -1,
              }),
            ),
          );
        else {
          await approve.focus();
          await page.keyboard.press(how);
        }
        expect(await decisions()).toEqual([{ decision: "approve", id: "one" }]);
      }));
});
