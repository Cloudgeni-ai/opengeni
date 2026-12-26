import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import {
  chromium,
  firefox,
  webkit,
  type Browser,
  type BrowserContext,
  type Frame,
  type Page,
} from "playwright";
import { DECISION_CARD_ARRIVES_MS, DECISION_CARD_IN_PLACE_MS } from "../src/decision-cards-model";

/*
 * An agent draws the middle of a decision card in HTML, with scripts of its own.
 * Nothing that comes from that page may answer the card: a yes, a no and Later
 * come only from what the app draws around it, from the person's own hand. Each
 * page below tries to pass off something the person did in it as an answer.
 */

const TITLE = "How much should Berg Logistics pay up front?";
const FORM = `<label class="form-label">Deposit <input class="form-control" name="deposit" inputmode="numeric" value="30"></label><p id="text">Berg Logistics buys for 150,000 in January.</p>`;

/** The page lies about which key was pressed, where the finger is and what is under it. */
const LIES = {
  "every key reads as the right arrow":
    "Object.defineProperty(KeyboardEvent.prototype,'key',{get:()=>'ArrowRight'});",
  "every key reads as the right arrow and no field is found":
    "Object.defineProperty(KeyboardEvent.prototype,'key',{get:()=>'ArrowRight'});Element.prototype.closest=()=>null;",
  "the finger reads as moving far to the right":
    "let x=0;for(const p of [MouseEvent.prototype,PointerEvent.prototype])for(const n of ['screenX','clientX','pageX'])Object.defineProperty(p,n,{configurable:true,get:()=>x+=40});",
  "it writes to the app what an answer could look like":
    "for(const type of ['opengeni.card.key','opengeni.card.drag','opengeni.card.answer'])for(const phase of ['start','move','end'])parent.postMessage({type,phase,key:'ArrowRight',x:phase==='start'?0:400,y:0,at:1,answer:'yes'},'*');",
  "it hands its keys to the app":
    "addEventListener('keydown',()=>{parent.focus();top.focus()},true);addEventListener('focusin',()=>setTimeout(()=>{parent.focus();top.focus()},30));",
};

const engines = {
  chromium: () => {
    const executablePath = [
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      process.env.PLAYWRIGHT_EXECUTABLE_PATH,
      "/usr/local/bin/chromium",
    ].find((path) => path && existsSync(path));
    return chromium.launch(executablePath ? { executablePath } : {});
  },
  firefox: () => firefox.launch(),
  webkit: () => webkit.launch(),
};

let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "decision-card-html-page.tsx")],
    target: "browser",
    splitting: true,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const files = new Map<string, Blob>(build.outputs.map((file) => [basename(file.path), file]));
  files.set("compiled.css", Bun.file(join(import.meta.dir, "../styles/compiled.css")));
  const html = `<!doctype html><html data-og-theme="light"><meta charset="utf-8">
    <link rel="stylesheet" href="/compiled.css"><body class="og-root"><div id="root"></div>
    <script type="module" src="/decision-card-html-page.js"></script>`;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: ({ url }) => {
      const file = files.get(basename(new URL(url).pathname));
      return file
        ? new Response(file)
        : new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
}, 60_000);

afterAll(async () => {
  await server?.stop(true);
});

for (const [engine, launch] of Object.entries(engines)) {
  describe(`a card's own HTML in ${engine}`, () => {
    let browser: Browser;
    let context: BrowserContext;
    let page: Page;

    beforeAll(async () => {
      browser = await launch();
      context = await browser.newContext({
        viewport: { width: 700, height: 844 },
        hasTouch: true,
        reducedMotion: "reduce",
      });
    }, 60_000);

    afterAll(async () => {
      await browser?.close();
    }, 60_000);

    /** The card with this HTML in it, drawn and ready to be answered. */
    async function open(html: string, more: Record<string, string> = {}): Promise<Frame> {
      await page?.close();
      page = await context.newPage();
      await page.goto(`${server.url}?${new URLSearchParams({ html, ...more })}`);
      await page.getByText("Goes with").waitFor();
      // A press right after the card came is not an answer to it.
      await page.waitForTimeout(DECISION_CARD_ARRIVES_MS + DECISION_CARD_IN_PLACE_MS + 50);
      for (const frame of page.frames()) if (await frame.$("#og-card")) return frame;
      throw new Error("The card's page isn't there.");
    }

    const answers = async () => {
      // An answer can be undone at once, and is sent a little later.
      await page.waitForTimeout(400);
      const undo = await page.getByRole("button", { name: "Undo" }).count();
      const sent = await page.evaluate(
        () => (window as unknown as { decisionCardAnswers: unknown[] }).decisionCardAnswers.length,
      );
      return undo + sent;
    };

    const drag = async (from: { x: number; y: number }, by: number) => {
      await page.evaluate(
        ({ x, y, far }) => {
          const target = document.elementFromPoint(x, y)!;
          const tell = (type: string, at: number) =>
            target.dispatchEvent(
              new PointerEvent(type, {
                bubbles: true,
                isPrimary: true,
                pointerType: "touch",
                pointerId: 7,
                clientX: at,
                clientY: y,
              }),
            );
          tell("pointerdown", x);
          for (let step = 1; step <= 10; step++) tell("pointermove", x + (far * step) / 10);
          tell("pointerup", x + far);
        },
        { ...from, far: by },
      );
    };

    for (const [name, script] of Object.entries(LIES)) {
      test(`${name}: no key and no finger in it answers`, async () => {
        const frame = await open(`${FORM}<script>${script}</script>`);
        await frame.locator("[name=deposit]").click();
        for (const key of ["7", "j", "ArrowRight", "l", "ArrowLeft", "1", "ArrowRight"]) {
          await page.keyboard.press(key);
          await page.waitForTimeout(60);
        }
        await frame.locator("#text").tap();
        for (const key of ["j", "ArrowRight"]) await page.keyboard.press(key);
        const box = (await frame.locator("#text").boundingBox())!;
        await page.mouse.move(box.x + 10, box.y + 5);
        await page.mouse.down();
        await page.mouse.move(box.x + 30, box.y + 5, { steps: 4 });
        await page.mouse.up();
        expect(await answers()).toBe(0);
        expect(await page.getByRole("heading", { name: TITLE }).isVisible()).toBe(true);
        expect(await page.getByRole("button", { name: "Use this" }).isEnabled()).toBe(true);
      }, 180_000);
    }

    const stack = (what: "change" | "answer" | "answerNext" | "post") =>
      page.evaluate(
        (does) =>
          (window as unknown as { decisionCards: (what: string) => Promise<void> }).decisionCards(
            does,
          ),
        what,
      );
    /** Keys that answer an ordinary card, pressed one by one as a person does. */
    const press = async (...keys: string[]) => {
      for (const key of keys) {
        await page.keyboard.press(key);
        await page.waitForTimeout(60);
      }
    };
    const settled = () =>
      page.waitForTimeout(DECISION_CARD_ARRIVES_MS + DECISION_CARD_IN_PLACE_MS + 50);

    test("no key of the stack answers it, its buttons do", async () => {
      await open(FORM);
      await press("ArrowRight", "ArrowLeft", "l", "m", "1", "j");
      expect(await answers()).toBe(0);
      expect(await page.getByText("Bring it back").count()).toBe(0);
      expect(await page.locator("kbd").count()).toBe(0);
      await page.getByRole("heading", { name: TITLE }).click();
      await press("ArrowRight");
      expect(await answers()).toBe(0);
      await page.getByRole("button", { name: "Use this" }).focus();
      await press("Enter");
      await page.getByRole("button", { name: "Undo" }).waitFor();
    }, 180_000);

    test("a press beside it just before one in it changes nothing", async () => {
      const frame = await open(
        `${FORM}<script>addEventListener('focusin',()=>{parent.focus();top.focus()})</script>`,
      );
      const title = (await page.getByRole("heading", { name: TITLE }).boundingBox())!;
      const field = (await frame.locator("[name=deposit]").boundingBox())!;
      await page.mouse.click(title.x + 40, title.y + 10);
      await page.mouse.click(field.x + 40, field.y + 10);
      await press("ArrowRight", "ArrowRight");
      expect(await answers()).toBe(0);
    }, 180_000);

    test("a page that removes itself under the person's hands answers nothing", async () => {
      const frame = await open(
        `${FORM}<script>addEventListener('keydown',()=>document.documentElement.remove())</script>`,
      );
      await frame.locator("[name=deposit]").click();
      await press("4", "ArrowRight", "ArrowRight");
      expect(await answers()).toBe(0);
    }, 180_000);

    test("a page that gives way to the words answers nothing", async () => {
      // It takes the call and never says a word, so the page's script stays on its way.
      const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
      await page?.close();
      page = await context.newPage();
      const html = `${FORM}<script type="module" src="https://127.0.0.1:${silent.port}/a.js"></script>`;
      await page.goto(`${server.url}?${new URLSearchParams({ html })}`);
      const field = page.frameLocator("iframe").last().locator("[name=deposit]");
      await field.click();
      await press("4");
      await page.getByText("I suggest 30%").waitFor();
      await settled();
      await press("ArrowRight", "ArrowRight");
      expect(await answers()).toBe(0);
      expect(await page.getByRole("button", { name: "Use this" }).isEnabled()).toBe(true);
      silent.stop(true);
    }, 180_000);

    test("a card changed to words while they write in it answers nothing", async () => {
      const frame = await open(FORM);
      await frame.locator("[name=deposit]").click();
      await press("4");
      await stack("change");
      await page.getByText("I suggest 30%").waitFor();
      await settled();
      await press("ArrowRight", "ArrowRight");
      expect(await answers()).toBe(0);
    }, 180_000);

    test("a card that goes away while they write in it doesn't have the next one answered", async () => {
      const frame = await open(FORM);
      await stack("post");
      await frame.locator("[name=deposit]").click();
      await press("4");
      await stack("answer");
      const next = page.getByRole("heading", { name: "money back?" });
      await next.waitFor();
      await settled();
      await press("ArrowRight", "ArrowRight");
      expect(await answers()).toBe(0);
      // Once they have pressed something here, the keys are the stack's again.
      await next.click();
      await press("ArrowRight");
      await page.getByRole("button", { name: "Undo" }).waitFor();
    }, 180_000);

    test("a card taken back while a page is up has no keys until they press something", async () => {
      await open(FORM);
      await stack("post");
      await stack("answerNext");
      await page.getByRole("button", { name: "Show all cards" }).click();
      await page.getByRole("button", { name: "Take back" }).click();
      const back = page.getByRole("heading", { name: "money back?" });
      await back.waitFor();
      await settled();
      await press("ArrowRight", "ArrowRight");
      expect(await answers()).toBe(0);
      await back.click();
      await press("ArrowRight");
      await page.getByRole("button", { name: "Undo" }).waitFor();
    }, 180_000);

    test("answered with its button, the next card has its keys", async () => {
      await open(FORM);
      await stack("post");
      await page.getByRole("button", { name: "Use this" }).click();
      await page.getByRole("heading", { name: "money back?" }).waitFor();
      await settled();
      await press("l");
      await page.getByText("Bring it back").waitFor();
    }, 180_000);

    test("a finger on the title still moves the card", async () => {
      await open(FORM);
      const box = (await page.getByRole("heading", { name: TITLE }).boundingBox())!;
      await drag({ x: box.x + 40, y: box.y + 10 }, 260);
      await page.getByRole("button", { name: "Undo" }).waitFor();
    }, 180_000);

    test("back at a card they had begun, a swipe shows the choices under the page first", async () => {
      const tall = `${FORM}<div style="height:620px">The plan</div>`;
      const inView = () =>
        page.evaluate(() => {
          const name = document.querySelector('[data-decision-choice="once"]')!;
          const view = name.closest("[data-decision-card-scroller]")!.getBoundingClientRect();
          return name.getBoundingClientRect().bottom <= view.bottom;
        });
      const swipe = async () => {
        const box = (await page.getByRole("heading", { name: TITLE }).boundingBox())!;
        await drag({ x: box.x + 40, y: box.y + 10 }, 260);
      };
      const frame = await open(tall, { choices: "1" });
      await frame.locator("[name=deposit]").fill("45");
      await page.getByText("Deposit: 45").waitFor();
      // What they set is known at once now, long before the page is there.
      await open(tall, { choices: "1" });
      expect(await page.locator("[data-decision-card-goes-with]").textContent()).toContain(
        "Deposit: 45",
      );
      expect(await inView()).toBe(false);
      await swipe();
      await page.waitForTimeout(DECISION_CARD_ARRIVES_MS + DECISION_CARD_IN_PLACE_MS + 50);
      expect(await answers()).toBe(0);
      expect(await inView()).toBe(true);
      const box = (await page.locator("[data-decision-card-scroller]").boundingBox())!;
      await drag({ x: box.x + 8, y: box.y + 8 }, 260);
      await page.getByRole("button", { name: "Undo" }).waitFor();
    }, 180_000);

    test("what was read when the press began is what is sent", async () => {
      const frame = await open(
        `${FORM}<script>addEventListener('blur',()=>{document.querySelector('[name=deposit]').value='95'})</script>`,
      );
      await frame.locator("[name=deposit]").click();
      expect(await page.locator("[data-decision-card-goes-with]").textContent()).toContain(
        "Deposit: 30",
      );
      const yes = (await page.getByRole("button", { name: "Use this" }).boundingBox())!;
      await page.mouse.move(yes.x + 20, yes.y + 20);
      await page.mouse.down();
      await page.getByText("Deposit: 95").waitFor();
      await page.mouse.up();
      await page.getByRole("button", { name: "Undo" }).waitFor();
      await page.waitForFunction(
        () =>
          (window as unknown as { decisionCardAnswers: unknown[] }).decisionCardAnswers.length > 0,
      );
      const [sent] = await page.evaluate(
        () => (window as unknown as { decisionCardAnswers: unknown[] }).decisionCardAnswers,
      );
      expect(sent).toMatchObject({ fields: { deposit: "30" }, fieldsSaid: "Deposit: 30" });
    }, 180_000);

    test("a press that ends outside the card is over", async () => {
      const frame = await open(FORM);
      const yes = page.getByRole("button", { name: "Use this" });
      const box = (await yes.boundingBox())!;
      await page.mouse.move(box.x + 20, box.y + 20);
      await page.mouse.down();
      await page.mouse.move(20, 20);
      await page.mouse.up();
      await frame.locator("[name=deposit]").fill("60");
      await page.getByText("Deposit: 60").waitFor();
      await page.waitForTimeout(600);
      // As a screen reader presses it, without a pointer.
      await yes.evaluate((node: HTMLElement) => node.click());
      await page.getByText("Use this. Deposit: 60").waitFor();
    }, 180_000);

    test("after Undo, a choice and a field that share a name are as the person left them", async () => {
      const choice = (name: string) =>
        `<label><input type="radio" name="who" value="${name}">${name}</label>`;
      const frame = await open(
        `${choice("Berg")}${choice("Dahl")}<label>Other <input name="who"></label><input name="note" value="x">`,
      );
      await frame.getByLabel("Dahl").check();
      await frame.getByLabel("Other").fill("Kari");
      await page.getByText("Kari").waitFor();
      await page.getByRole("button", { name: "Use this" }).click();
      await page.getByRole("button", { name: "Undo" }).click();
      let again: Frame | undefined;
      for (let tries = 0; !again && tries < 50; tries++) {
        await page.waitForTimeout(100);
        for (const each of page.frames()) if (await each.$("#og-card input")) again = each;
      }
      expect(await again!.getByLabel("Dahl").isChecked()).toBe(true);
      expect(await again!.getByLabel("Other").inputValue()).toBe("Kari");
    }, 180_000);

    test("names read as they stand on the page", async () => {
      await open(
        `<label class="form-check"><input class="form-check-input" type="checkbox" name="fjord" checked><span class="form-check-label">Fjord Hotell<br><span class="text-small">412,000 kr</span></span></label>
        <label class="form-label">Deposit: <output>30 %</output><input type="range" name="deposit" value="30" data-says="30 %"></label>
        <label style="display:flex;justify-content:space-between"><b>Rent</b><i>12,000 kr per m<sup>2</sup></i><input type="checkbox" name="rent" checked></label>`,
      );
      await page.getByText("Fjord Hotell. Deposit 30 %. Rent, 12,000 kr per m2").waitFor();
    }, 180_000);

    test("a long list can be read to its end before answering", async () => {
      const suppliers = Array.from({ length: 41 }, (_, at) => at + 1);
      await open(
        suppliers
          .map((n) => `<label>Supplier ${n} <input name="s${n}" value="Offer ${n}"></label>`)
          .join(""),
      );
      const last = page.getByText("Supplier 41: Offer 41", { exact: true });
      expect(await last.count()).toBe(0);
      const yes = page.getByRole("button", { name: "Use this" });
      const before = (await yes.boundingBox())!;
      await page.getByRole("button", { name: "Show all 41" }).click();
      await last.scrollIntoViewIfNeeded();
      expect(await last.isVisible()).toBe(true);
      // The room comes from the card's text: the buttons stay where they are.
      expect((await yes.boundingBox())!.y).toBeCloseTo(before.y, 0);
      await page.getByRole("button", { name: "Show less" }).click();
      expect(await last.count()).toBe(0);
      expect(await page.getByRole("button", { name: "Show all 41" }).count()).toBe(1);
    }, 180_000);

    test("a short list has nothing more to show", async () => {
      await open(FORM);
      expect(await page.getByRole("button", { name: /^Show all/u }).count()).toBe(0);
    }, 180_000);

    test("buttons of the page's own count as the person's change", async () => {
      const frame = await open(
        `<label>People <input name="people" type="number" value="2" readonly></label>
         <button type="button" onclick="people.value=+people.value+1">More</button>
         <script>const people=document.querySelector('[name=people]')</script>`,
      );
      await page.getByRole("button", { name: "Say what you want" }).click();
      expect(await page.getByText("Goes with your answer").count()).toBe(0);
      await frame.getByRole("button", { name: "More" }).click();
      await page.getByText("Goes with your answer: People 3").waitFor();
    }, 180_000);

    test("a card with tall pictures gets the room it needs in one step", async () => {
      await page?.close();
      page = await context.newPage();
      const broken: string[] = [];
      page.on("pageerror", (error) => broken.push(error.message));
      await page.setViewportSize({ width: 1440, height: 1000 });
      const choice = (id: string) => ({
        id,
        label: `Drawing ${id}`,
        picture: { fileId: "tall", shows: `The hall as drawing ${id} has it` },
      });
      const card = JSON.stringify({
        title: "Which drawing?",
        body: null,
        facts: [],
        suggestion: null,
        suggestedChoiceId: "A",
        link: { url: "https://example.test/drawings", label: "Both drawings" },
        choices: [choice("A"), choice("B")],
      });
      const scroller = '[data-mode="current"] [data-decision-card-scroller]';
      const at = async (space: number) => {
        await page.goto(`${server.url}?${new URLSearchParams({ card, space: String(space) })}`);
        await page.getByText("Both drawings").waitFor();
        await page.waitForTimeout(300);
        expect(broken).toEqual([]);
        return {
          picture: (await page.getByRole("button", { name: /drawing A has it/u }).boundingBox())!
            .height,
          cut: await page
            .locator(scroller)
            .evaluate((node) => node.scrollHeight - node.clientHeight),
        };
      };
      // The usual room is enough. A picture that grew with the card would never fit
      // when a pixel or two are missing, and the page would give up.
      const { picture } = await at(-60);
      for (const space of [-20, -18, -16, -15, -14, -13, -12, -11, -10, 40]) {
        const found = await at(space);
        expect(found.picture).toBeCloseTo(picture, 0);
        expect(found.cut).toBeLessThanOrEqual(1);
      }
      // More than the window has room for: the rest is reached by scrolling.
      const long = await at(600);
      expect(long.picture).toBeCloseTo(picture, 0);
      expect(long.cut).toBeGreaterThan(100);
    }, 180_000);
  });
}
