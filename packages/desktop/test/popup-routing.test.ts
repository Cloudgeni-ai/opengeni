import { describe, expect, test } from "bun:test";

import { workspacePagePath } from "@opengeni/sdk/app-links";
import { routeNewWindow, routePopupNavigation } from "../src/main/popup-routing";

const base = "https://app.example.com";

describe("windows a web app opens", () => {
  test("a blank window reserved by an account's page is kept as a placeholder", () => {
    expect(routeNewWindow("about:blank", base)).toBe("placeholder");
    expect(routeNewWindow("", base)).toBe("placeholder");
  });

  test("a window with a known destination opens in the browser", () => {
    expect(routeNewWindow("https://docs.example.org/guide", base)).toBe("browser");
    expect(routeNewWindow(`${base}/workspaces`, base)).toBe("browser");
  });

  test("the local pages never keep placeholders", () => {
    expect(routeNewWindow("about:blank", null)).toBe("browser");
  });

  test("the account's own chats and workspace pages open in the app's window", () => {
    const chat = `${base}/workspaces/ws1/sessions/s1?at=4#end`;
    expect(routeNewWindow(chat, base)).toBe("app");
    expect(workspacePagePath(chat, base)).toBe("/workspaces/ws1/sessions/s1?at=4#end");
    expect(routeNewWindow(`${base}/workspaces/ws1/artifacts/a1`, base)).toBe("app");
    expect(routeNewWindow(`${base}/sessions/s1`, base)).toBe("app");
    // Another server's chat, or the local pages, still open in the browser.
    expect(routeNewWindow("https://other.example.com/workspaces/ws1/sessions/s1", base)).toBe(
      "browser",
    );
    expect(routeNewWindow(`${base}.evil.test/workspaces/ws1`, base)).toBe("browser");
    expect(routeNewWindow(`${base}/workspaces/ws1/sessions/s1`, null)).toBe("browser");
  });

  test("pages outside a workspace keep opening in the browser", () => {
    // Passkey confirmation and similar hand-offs are meant for the browser.
    for (const path of ["/confirm-passkey?x=1", "/api/v1/files/f1", "/settings/security", "/"])
      expect(routeNewWindow(`${base}${path}`, base)).toBe("browser");
    expect(workspacePagePath("https://user:pw@app.example.com/workspaces/ws1", base)).toBeNull();
  });
});

describe("where a placeholder goes", () => {
  test("a provider's sign-in page opens in the browser", () => {
    expect(routePopupNavigation("https://accounts.google.com/o/oauth2/v2/auth?x=1", base)).toBe(
      "browser",
    );
    expect(routePopupNavigation("https://app.example.com.evil.test/", base)).toBe("browser");
  });

  test("the account's own page shows in the app", () => {
    expect(routePopupNavigation(`${base}/account-auth/abc`, base)).toBe("app");
  });

  test("staying blank decides nothing yet", () => {
    expect(routePopupNavigation("about:blank", base)).toBe("blank");
  });
});
