import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { electronStub } from "./electron-stub";

mock.module("electron", () => electronStub);
const { MainWindow } = await import("../src/main/window");

/** An account's page, guarded as the app guards it, with where links went. */
function accountPage() {
  const inApp: string[] = [];
  const external: string[] = [];
  const window = Object.create(MainWindow.prototype) as any;
  window.config = { scheme: "opengeni", productName: "Test", background: {} };
  window.events = { connectComputer: () => undefined };
  electronStub.shell.openExternal = async (url: string) => {
    external.push(url);
  };
  const contents = new EventEmitter() as any;
  contents.setWindowOpenHandler = (handler: unknown) => {
    contents.openWindow = handler;
  };
  window.guardNavigation(contents, "https://app.example", (path: string) => inApp.push(path));
  return { inApp, external, contents };
}

test("a chat an app or a reply opens in a new window shows in the app instead of the browser", () => {
  const { inApp, external, contents } = accountPage();
  const chat = "https://app.example/workspaces/w1/sessions/s1";
  expect(contents.openWindow({ url: chat })).toEqual({ action: "deny" });
  expect(contents.openWindow({ url: "https://app.example/workspaces/w1/artifacts/a1" })).toEqual({
    action: "deny",
  });
  expect(inApp).toEqual(["/workspaces/w1/sessions/s1", "/workspaces/w1/artifacts/a1"]);
  expect(external).toEqual([]);
});

test("other sites and the account's browser-only pages still open in the browser", () => {
  const { inApp, external, contents } = accountPage();
  for (const url of [
    "https://github.com/Cloudgeni-ai/opengeni/pull/1",
    "https://other.example/workspaces/w1/sessions/s1",
    "https://app.example/confirm-passkey?x=1",
  ])
    expect(contents.openWindow({ url })).toEqual({ action: "deny" });
  expect(inApp).toEqual([]);
  expect(external).toEqual([
    "https://github.com/Cloudgeni-ai/opengeni/pull/1",
    "https://other.example/workspaces/w1/sessions/s1",
    "https://app.example/confirm-passkey?x=1",
  ]);
  // A blank window for a sign-in flow is still kept as a placeholder.
  expect(contents.openWindow({ url: "about:blank" }).action).toBe("allow");
});
