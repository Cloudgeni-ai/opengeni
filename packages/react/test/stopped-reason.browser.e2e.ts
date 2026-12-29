import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { chromium, webkit, type Browser, type Page } from "playwright";

/*
 * A stopped answer says why on its row's one line. A narrow chat cut that line,
 * and with it what to do next ("Start a new chat"). The whole reason then also
 * stands below the line, for sighted readers only: the line itself still holds
 * every word for a screen reader. Whether a line is cut is known only to real
 * layout, so the real timeline is measured with the published compiled.css.
 */

const LONGEST =
  "Denne modellen er ikke tilgjengelig for assistenten nå. Den fortsetter av seg selv når den er det, eller når du velger en annen modell.";
const NEXT_STEP = "Assistenten kan ikke fortsette i denne samtalen. Start en ny samtale.";
const NO_SPACES = `https://example.test/${"feilkode-uten-mellomrom".repeat(9)}`;
const SHORT = "Prøv igjen.";

const engines = {
  chromium: () => {
    const executablePath = [
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      process.env.CHROMIUM_EXECUTABLE_PATH,
      process.env.CHROME_BIN,
      "/opt/google/chrome/chrome",
      "/usr/bin/google-chrome",
      "/usr/local/bin/chromium",
    ].find((path) => path && existsSync(path));
    return chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
  },
  webkit: () => webkit.launch(),
};

let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "stopped-reason-page.tsx")],
    target: "browser",
    splitting: true,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const files = new Map<string, Blob>(build.outputs.map((file) => [basename(file.path), file]));
  files.set("compiled.css", Bun.file(join(import.meta.dir, "../styles/compiled.css")));
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: ({ url }) => {
      const { pathname, searchParams } = new URL(url);
      const file = files.get(basename(pathname));
      if (file) return new Response(file);
      const theme = searchParams.get("theme") === "dark" ? "dark" : "light";
      const html = `<!doctype html><html data-og-theme="${theme}"><meta charset="utf-8">
        <link rel="stylesheet" href="/compiled.css"><body class="og-root bg-og-bg" style="margin:0">
        <div id="column" style="height:600px;display:flex;flex-direction:column"></div>
        <script type="module" src="/stopped-reason-page.js"></script>`;
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
}, 60_000);

afterAll(async () => {
  await server?.stop(true);
});

/** What of the reason can be seen, and what a screen reader is given. */
const shown = (page: Page) =>
  page.evaluate(() => {
    const header = [...document.querySelectorAll<HTMLElement>('[data-og-work-header="outer"]')].at(
      -1,
    )!;
    const line = header.querySelector<HTMLElement>("span.truncate")!;
    const below = document.querySelector<HTMLElement>("[data-og-failure-text]");
    const words = document.createRange();
    words.selectNodeContents(line);
    const column = document.getElementById("column")!.getBoundingClientRect();
    const read = document.body.cloneNode(true) as HTMLElement;
    for (const hidden of read.querySelectorAll("[aria-hidden]")) hidden.remove();
    const box = below?.getBoundingClientRect();
    return {
      cutBy: words.getBoundingClientRect().width - line.getBoundingClientRect().width,
      below: below?.textContent || null,
      /** All of it on screen: in the column, unclipped, under the line, not over the next row. */
      whole:
        !box?.height ||
        (box.left >= column.left &&
          box.right <= column.right &&
          below!.scrollWidth <= below!.clientWidth &&
          below!.scrollHeight <= below!.clientHeight &&
          box.top >= header.getBoundingClientRect().bottom - 1),
      lines: box ? Math.round(box.height / 20) : 0,
      headerHeight: header.getBoundingClientRect().height,
      read: read.textContent ?? "",
      sideways: document.documentElement.scrollWidth > innerWidth,
    };
  });

for (const [engine, launch] of Object.entries(engines)) {
  describe(`why an answer stopped, in ${engine}`, () => {
    let browser: Browser;
    let page: Page;

    beforeAll(async () => {
      browser = await launch();
      page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    }, 60_000);

    afterAll(async () => {
      await browser?.close();
    }, 60_000);

    const open = async (reason: string, width: number, more: Record<string, string> = {}) => {
      const address = new URLSearchParams({ reason, width: String(width), ...more });
      await page.goto(`${server.url}?${address}`);
      await page.locator("[data-og-timeline-scroller]").waitFor();
      if (more.live !== "yes") await page.locator('[data-og-work-header="outer"]').last().waitFor();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
    };

    for (const rolling of ["yes", "no"]) {
      test(`the whole reason can be read at any width (rolling: ${rolling})`, async () => {
        for (const width of [320, 390, 420, 768])
          for (const reason of [LONGEST, NEXT_STEP, NO_SPACES, SHORT]) {
            await open(reason, width, { rolling });
            const now = await shown(page);
            const at = `${width} px: ${reason.slice(0, 20)}`;
            expect([at, now.below]).toEqual([at, now.cutBy > 0.1 ? reason : null]);
            expect([at, now.whole, now.sideways]).toEqual([at, true, false]);
            // A screen reader gets it once, from the line.
            expect([at, now.read.split(reason).length - 1]).toEqual([at, 1]);
          }
      }, 60_000);

      test(`a reader at the newest message stays there (rolling: ${rolling})`, async () => {
        const fromEnd = () =>
          page.locator("[data-og-timeline-scroller]").evaluate((node) => ({
            short: node.scrollHeight - node.clientHeight - node.scrollTop > 1,
            scrolls: node.scrollHeight > node.clientHeight + 100,
          }));
        // The answer stops while they watch, and later they open the chat again.
        for (const live of ["yes", "no"]) {
          await open(LONGEST, 390, { rolling, live, earlier: "yes" });
          await page.waitForTimeout(500);
          await page.evaluate(() => window.dispatchEvent(new Event("stop-answer")));
          await page.waitForTimeout(1_000);
          expect((await shown(page)).below).toBe(LONGEST);
          expect([live, await fromEnd()]).toEqual([live, { short: false, scrolls: true }]);
        }
      }, 30_000);
    }

    test("the whole reason stands in one place, also before the steps are loaded", async () => {
      /** Every place that shows all of it: not a line that cuts it. */
      const places = (reason: string) =>
        page.evaluate((words) => {
          const holds = (node: Element) => node.textContent?.includes(words) ?? false;
          return [...document.querySelectorAll<HTMLElement>("body *")]
            .filter((node) => holds(node) && ![...node.children].some(holds))
            .filter((node) => node.getBoundingClientRect().height > 0)
            .filter((node) => {
              const box = node.closest<HTMLElement>(".truncate");
              if (!box) return true;
              const text = document.createRange();
              text.selectNodeContents(box);
              return text.getBoundingClientRect().width <= box.getBoundingClientRect().width + 0.1;
            })
            .map((node) => (node.closest('[role="status"]') ? "box" : "row"));
        }, reason);
      for (const rolling of ["yes", "no"])
        for (const width of [390, 768])
          for (const reason of [NEXT_STEP, SHORT])
            for (const [work, place] of [
              ["steps", "row"],
              ["unloaded", "row"],
              ["none", "box"],
              // Without the rolling view, the new message ends what a header can fold.
              ["steered", rolling === "yes" ? "row" : "box"],
            ] as const) {
              const address = { reason, width: String(width), rolling, work };
              await page.goto(`${server.url}?${new URLSearchParams(address)}`);
              await page.getByText(reason).first().waitFor();
              await page.evaluate(() => document.fonts.ready.then(() => undefined));
              expect([address, await places(reason)]).toEqual([address, [place]]);
            }
    }, 60_000);

    test("a reason that fits leaves the row as it was", async () => {
      await open(SHORT, 390);
      expect(await shown(page)).toMatchObject({ below: null, lines: 0 });
      await open(LONGEST, 390);
      expect((await shown(page)).lines).toBeGreaterThan(1);
    }, 30_000);

    test("it follows the chat's width, also when less than a pixel is missing", async () => {
      await open(NEXT_STEP, 900);
      expect((await shown(page)).below).toBeNull();
      const resize = async (width: number) => {
        await page.evaluate(async (px) => {
          document.getElementById("column")!.style.width = `${px}px`;
          for (let frame = 0; frame < 3; frame += 1)
            await new Promise((done) => requestAnimationFrame(done));
        }, width);
        return await shown(page);
      };
      // The narrowest column that still shows every letter.
      let fits = 900;
      let cuts = 320;
      while (fits - cuts > 0.05) {
        const width = (fits + cuts) / 2;
        if ((await resize(width)).cutBy > 0) cuts = width;
        else fits = width;
      }
      expect((await resize(fits + 0.1)).below).toBeNull();
      expect((await resize(cuts - 0.4)).below).toBe(NEXT_STEP);
      expect((await resize(900)).below).toBeNull();
    }, 60_000);

    test("it stays in full whether the row is open or closed", async () => {
      await open(NEXT_STEP, 390);
      const header = page.locator('[data-og-work-header="outer"]').first();
      const states = new Set<string | null>();
      for (let press = 0; press < 2; press += 1) {
        states.add(await header.getAttribute("aria-expanded"));
        expect(await shown(page)).toMatchObject({ below: NEXT_STEP, whole: true });
        await header.click();
        await page.waitForTimeout(500);
      }
      expect([...states].sort()).toEqual(["false", "true"]);
    }, 30_000);
  });
}
