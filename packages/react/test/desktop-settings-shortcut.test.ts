// What the desktop app may call in the page for its Settings shortcut.
import { afterEach, expect, test } from "bun:test";
import type { DesktopBridge } from "@opengeni/sdk/desktop-bridge";
import { installDesktopShell } from "../src/app/lib/desktop";
import { registerDom } from "./render-hook";

registerDom();
const app = { version: 1, platform: "linux", capabilities: [] } as unknown as DesktopBridge;

afterEach(() => {
  delete window.__opengeniDesktopNavigate;
  delete window.__opengeniDesktopSettings;
});

test("the page offers the Settings shortcut beside the older way to open a page", () => {
  const opened: string[] = [];
  const settings: unknown[][] = [];
  installDesktopShell(
    (path) => opened.push(path),
    (...args) => settings.push(args),
    app,
  );
  // An older app only knows this one, so its shortcut still opens Settings.
  window.__opengeniDesktopNavigate?.("/workspaces/w1/settings");
  expect(opened).toEqual(["/workspaces/w1/settings"]);

  window.__opengeniDesktopSettings?.("/workspaces/w1/settings", true);
  window.__opengeniDesktopSettings?.("/workspaces/w1/settings", false);
  window.__opengeniDesktopSettings?.("//evil.example", true);
  window.__opengeniDesktopSettings?.("https://evil.example", true);
  expect(settings).toEqual([
    ["/workspaces/w1/settings", true],
    ["/workspaces/w1/settings", false],
  ]);
});

test("an ordinary browser gets neither", () => {
  installDesktopShell(
    () => {},
    () => {},
    null,
  );
  expect(window.__opengeniDesktopNavigate).toBeUndefined();
  expect(window.__opengeniDesktopSettings).toBeUndefined();
});
