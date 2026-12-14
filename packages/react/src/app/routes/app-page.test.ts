import { describe, expect, test } from "bun:test";
import { APP_PAGES_KEPT_OPEN, keptAppPages, matchAppPage, splitAppSiteHref } from "./app-page";

const APP = "0f8c1a52-7d4b-4c55-9a1e-2b3c4d5e6f70";

describe("app pages", () => {
  test("the page URL carries the app's own address", () => {
    expect(matchAppPage(`/workspaces/w1/apps/${APP}`, undefined)).toEqual({
      workspaceId: "w1",
      appId: APP,
      siteHref: "/",
    });
    expect(
      matchAppPage(`/workspaces/w1/apps/${APP.toUpperCase()}/releases/2`, "?tab=1#top"),
    ).toEqual({ workspaceId: "w1", appId: APP, siteHref: "/releases/2?tab=1#top" });
    // `at` is only a query or fragment.
    expect(matchAppPage(`/workspaces/w1/apps/${APP}/a`, "//evil")?.siteHref).toBe("/a");
  });

  test("other pages and malformed ids are not app pages", () => {
    expect(matchAppPage(`/workspaces/w1/sites/${APP}`, undefined)).toBeNull();
    expect(matchAppPage("/workspaces/w1/apps/not-an-id", undefined)).toBeNull();
  });

  test("an app's own address splits back into the page URL", () => {
    expect(splitAppSiteHref("/")).toEqual({ splat: "", at: undefined });
    expect(splitAppSiteHref("/releases?tab=2#x")).toEqual({ splat: "releases", at: "?tab=2#x" });
    // The router encodes the path it's given, so it gets the decoded path.
    expect(splitAppSiteHref("/team%20reports/q?x=%20#y")).toEqual({
      splat: "team reports/q",
      at: "?x=%20#y",
    });
    // An escaped slash, or a stray %, stays as it is.
    expect(splitAppSiteHref("/a%2Fb/100%")).toEqual({ splat: "a%2Fb/100%", at: undefined });
  });

  test("an app's address survives the round trip through the page URL", () => {
    // As the router builds the URL: each splat segment URI-encoded.
    const pageUrl = (href: string) => {
      const { splat, at } = splitAppSiteHref(href);
      const path = splat.split("/").map(encodeURIComponent).join("/");
      return matchAppPage(`/workspaces/w1/apps/${APP}/${path}`, at)?.siteHref;
    };
    for (const href of [
      "/team%20reports?tab=2#top",
      "/caf%C3%A9/menu",
      "/releases/2?q=a%20b",
      "/plain",
    ])
      expect(pageUrl(href)).toBe(href);
  });
  test("the app on screen and the last 3 others stay open", () => {
    expect(APP_PAGES_KEPT_OPEN).toBe(3);
    let recent: string[] = [];
    for (const key of ["a", "b", "c", "d", "e"]) recent = keptAppPages(recent, key);
    expect(recent).toEqual(["e", "d", "c", "b"]);
    // Coming back to one keeps the others; the one shown longest ago closes next.
    recent = keptAppPages(recent, "c");
    expect(recent).toEqual(["c", "e", "d", "b"]);
    expect(keptAppPages(recent, "f")).toEqual(["f", "c", "e", "d"]);
  });
});
