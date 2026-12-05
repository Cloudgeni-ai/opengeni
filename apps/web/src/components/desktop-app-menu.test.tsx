import { expect, test } from "bun:test";

import { registerDom } from "../../../../packages/react/test/render-hook";

registerDom();
Object.defineProperty(navigator, "userAgent", {
  configurable: true,
  value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15",
});
const { DesktopAppSubmenu } = await import("./desktop-app-menu");

test("the account menu offers the desktop app where the deployment serves it", () => {
  expect(DesktopAppSubmenu()).not.toBeNull();
  expect(DesktopAppSubmenu({ downloadsAvailable: true })).not.toBeNull();
});

test("a deployment that serves no desktop release offers no download, command or release page", () => {
  expect(DesktopAppSubmenu({ downloadsAvailable: false })).toBeNull();
});
