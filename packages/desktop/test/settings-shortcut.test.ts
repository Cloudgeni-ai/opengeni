// The Settings shortcut (Command+, or Ctrl+,) and menu item open Settings and
// leave it again, but never close anything the person isn't looking at.
import { expect, mock, test } from "bun:test";
import { OPENGENI_WEB_PATHS } from "@opengeni/sdk/app-links";
import { electronStub, FakeWebContents } from "./electron-stub";

mock.module("electron", () => electronStub);
const { DesktopShell } = await import("../src/main/app");
const { MainWindow } = await import("../src/main/window");

const settingsPath = "/workspaces/w1/settings";

/** The page's side of the call, as the web app of this or an older server has it. */
type Page = { calls: unknown[][]; run: (code: string) => Promise<unknown> };
function page(functions: "current" | "older" | "loading"): Page {
  const calls: unknown[][] = [];
  const record =
    (name: string) =>
    (...args: unknown[]) =>
      calls.push([name, ...args]);
  const window = {
    ...(functions !== "loading" ? { __opengeniDesktopNavigate: record("navigate") } : {}),
    ...(functions === "current" ? { __opengeniDesktopSettings: record("settings") } : {}),
  };
  return {
    calls,
    run: async (code) => new Function("window", `return ${code}`)(window),
  };
}

/** The real shell and window logic, without the native window. */
function fixture(input: {
  functions?: "current" | "older" | "loading";
  visible?: boolean;
  minimized?: boolean;
  focused?: boolean;
  shownAccountId?: string | null;
}) {
  const { calls, run } = page(input.functions ?? "current");
  const contents = new FakeWebContents();
  contents.answer = run;
  const loaded: string[] = [];
  const order: string[] = [];
  const main = Object.create(MainWindow.prototype) as any;
  Object.assign(main, {
    window: {
      isVisible: () => input.visible ?? true,
      isMinimized: () => input.minimized ?? false,
      isFocused: () => input.focused ?? true,
    },
    views: new Map([["a1", { view: { webContents: contents }, baseUrl: "https://team.example" }]]),
    shownAccountId: input.shownAccountId === undefined ? "a1" : input.shownAccountId,
    load: (_contents: unknown, url: string) => loaded.push(String(url)),
    reveal: () => order.push("reveal"),
  });
  const shown: unknown[][] = [];
  const shell = Object.create(DesktopShell.prototype) as any;
  Object.assign(shell, {
    window: main,
    paths: OPENGENI_WEB_PATHS,
    showAccount: (...args: unknown[]) => shown.push(args),
  });
  const press = async () => {
    shell.showOrLeaveSettings("a1", settingsPath);
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  };
  return { press, calls, loaded, shown, revealed: () => order.length };
}

test("in front of the person, the page opens or leaves Settings", async () => {
  const { press, calls, loaded, revealed } = fixture({});
  await press();
  expect(calls).toEqual([["settings", settingsPath, true]]);
  expect(loaded).toEqual([]);
  expect(revealed()).toBe(1);
});

for (const [state, unseen] of Object.entries({
  hidden: { visible: false },
  minimized: { minimized: true },
  "behind another app": { focused: false },
})) {
  test(`with the window ${state}, it only ever shows Settings`, async () => {
    const { press, calls, revealed } = fixture(unseen);
    await press();
    expect(calls).toEqual([["settings", settingsPath, false]]);
    expect(revealed()).toBe(1);
  });
}

test("another account's page or the welcome page gives way to Settings", async () => {
  for (const shownAccountId of ["a2", null]) {
    const { press, calls, shown } = fixture({ shownAccountId });
    await press();
    expect(shown).toEqual([["a1", settingsPath]]);
    expect(calls).toEqual([]);
  }
});

test("an older server's page still opens Settings", async () => {
  const { press, calls, loaded } = fixture({ functions: "older" });
  await press();
  expect(calls).toEqual([["navigate", settingsPath]]);
  expect(loaded).toEqual([]);
});

test("a page that hasn't started yet loads Settings", async () => {
  const { press, loaded } = fixture({ functions: "loading" });
  await press();
  expect(loaded).toEqual([`https://team.example${settingsPath}`]);
});
