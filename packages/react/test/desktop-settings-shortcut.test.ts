// What the desktop app may call in the page for its Settings shortcut.
import { expect, test } from "bun:test";
import type { DesktopBridge } from "@opengeni/sdk/desktop-bridge";
import { offerDesktopSettings } from "../src/app/lib/desktop";
import { registerDom } from "./render-hook";

registerDom();
const app = { version: 1, platform: "linux", capabilities: [] } as unknown as DesktopBridge;

test("a page answers the Settings shortcut while it is open, with its own pages only", () => {
  const calls: unknown[][] = [];
  const stop = offerDesktopSettings((...args) => calls.push(args), app);
  window.__opengeniDesktopSettings?.("/workspaces/w1/settings", true);
  window.__opengeniDesktopSettings?.("/workspaces/w1/settings", false);
  window.__opengeniDesktopSettings?.("//evil.example", true);
  window.__opengeniDesktopSettings?.("https://evil.example", true);
  expect(calls).toEqual([
    ["/workspaces/w1/settings", true],
    ["/workspaces/w1/settings", false],
  ]);
  stop();
  // Without it the app opens Settings the way it opens any page.
  expect(window.__opengeniDesktopSettings).toBeUndefined();
});

test("the page that took over keeps answering when the one before it goes", () => {
  const calls: string[] = [];
  const stopFirst = offerDesktopSettings(() => calls.push("first"), app);
  const stopSecond = offerDesktopSettings(() => calls.push("second"), app);
  stopFirst();
  window.__opengeniDesktopSettings?.("/workspaces/w1/settings", true);
  expect(calls).toEqual(["second"]);
  stopSecond();
});

test("an ordinary browser gets nothing", () => {
  offerDesktopSettings(() => {}, null);
  expect(window.__opengeniDesktopSettings).toBeUndefined();
});
