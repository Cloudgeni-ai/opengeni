import { expect, test } from "bun:test";
import { pageWarmupInFlight, warmAppPages } from "./warm-pages";

function host(overrides: { desktop?: boolean; saveData?: boolean } = {}) {
  const idle: Array<() => void> = [];
  return {
    idle,
    host: {
      desktop: overrides.desktop ?? false,
      saveData: overrides.saveData ?? false,
      whenIdle: (task: () => void) => void idle.push(task),
    },
    async runIdle() {
      // Let each preload settle, then run the idle moment it asked for.
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        const task = idle.shift();
        if (!task) return;
        task();
      }
    },
  };
}

test("the browser loads each page's code ahead, one page per idle moment", async () => {
  const loaded: string[] = [];
  const page = (name: string) => ({
    load: async () => undefined,
    page: { preload: async () => void loaded.push(name) },
  });
  const browser = host();
  warmAppPages([page("inbox"), page("agents"), page("apps")], browser.host);
  // Nothing loads before the page is idle.
  expect(loaded).toEqual([]);
  browser.idle.shift()!();
  await browser.runIdle();
  expect(loaded).toEqual(["inbox", "agents", "apps"]);
});

test("a page that fails to load is left for its first visit and does not stop the others", async () => {
  const loaded: string[] = [];
  const routerAsked: string[] = [];
  const failing = (name: string, load: () => Promise<unknown>) => ({
    load,
    page: { preload: () => void routerAsked.push(name) },
  });
  const browser = host();
  warmAppPages(
    [
      failing("inbox", () => {
        throw new Error("chunk");
      }),
      failing("agents", async () => Promise.reject(new Error("network"))),
      { load: async () => undefined, page: {} },
      { load: async () => undefined, page: { preload: async () => void loaded.push("apps") } },
    ],
    browser.host,
  );
  await browser.runIdle();
  // The router never holds a failed load, so the first visit loads afresh.
  expect(routerAsked).toEqual([]);
  expect(loaded).toEqual(["apps"]);
});

test("a browser that asks to save data loads nothing ahead; the desktop app still does", async () => {
  const loaded: string[] = [];
  const pages = [
    { load: async () => undefined, page: { preload: async () => void loaded.push("inbox") } },
  ];
  const saving = host({ saveData: true });
  warmAppPages(pages, saving.host);
  await saving.runIdle();
  expect(loaded).toEqual([]);
  const desktop = host({ desktop: true, saveData: true });
  warmAppPages(pages, desktop.host);
  await desktop.runIdle();
  expect(loaded).toEqual(["inbox"]);
});

test("a warm-up counts as in flight until its page has loaded or failed", async () => {
  let fail!: (error: Error) => void;
  const browser = host();
  warmAppPages(
    [
      {
        load: () =>
          new Promise((_resolve, reject) => {
            fail = reject;
          }),
        page: {},
      },
    ],
    browser.host,
  );
  expect(pageWarmupInFlight()).toBe(false);
  browser.idle.shift()!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(pageWarmupInFlight()).toBe(true);
  fail(new Error("chunk"));
  await browser.runIdle();
  expect(pageWarmupInFlight()).toBe(false);
});
