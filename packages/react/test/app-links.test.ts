import { expect, test } from "bun:test";
import { appChatLinkPath, appLinkPath } from "../src/lib/app-links";
import {
  injectSiteAppLinks,
  isSiteAppLinkMessage,
  siteAppLinksScript,
  SITE_APP_LINK_MESSAGE,
} from "../src/components/artifacts/site-app-links";
import { publishedHtmlArtifactDocument } from "../src/components/artifacts/published-html-artifact-frame";

const origin = "https://app.example";
const ws = "3e7157ca-9d54-4c0d-b5fb-135454e3cb35";
const chat = "74d4aa53-3a1b-4229-b48a-42a39c5605bb";
const page = {
  origin,
  pathname: `/workspaces/${ws}/artifacts/3e4ba680-762c-4508-9dd6-c9ffa5af63d7`,
};

test("an app's link to one of this app's pages opens that path", () => {
  expect(appLinkPath(`${origin}/workspaces/${ws}/sessions/${chat}`, page)).toBe(
    `/workspaces/${ws}/sessions/${chat}`,
  );
  expect(appLinkPath(`${origin}/workspaces/${ws}/sessions/${chat}?at=12#end`, page)).toBe(
    `/workspaces/${ws}/sessions/${chat}?at=12#end`,
  );
  expect(appLinkPath(`${origin}/settings/security`, page)).toBe("/settings/security");
});

test("chat and meeting references open in the workspace showing the app", () => {
  expect(appLinkPath(`session:${chat}`, page)).toBe(`/workspaces/${ws}/sessions/${chat}`);
  expect(
    appLinkPath(`meeting:${chat}`, { origin, pathname: `/native-view/workspaces/${ws}/sites/x` }),
  ).toBe(`/workspaces/${ws}/meetings/${chat}`);
  // No workspace to open it in, or not a valid reference.
  expect(appLinkPath(`session:${chat}`, { origin, pathname: "/" })).toBeNull();
  expect(appLinkPath("session:not-an-id", page)).toBeNull();
});

test("other servers, the API, relative and non-web addresses are never app pages", () => {
  for (const href of [
    `https://other.example/workspaces/${ws}/sessions/${chat}`,
    `https://app.example.evil.test/workspaces/${ws}`,
    `http://app.example/workspaces/${ws}`,
    `https://user:pw@app.example/workspaces/${ws}`,
    `${origin}/api/v1/workspaces/${ws}/files/x`,
    `${origin}/_og/html-frame`,
    `/workspaces/${ws}/sessions/${chat}`,
    "javascript:alert(1)",
    `artifact:${chat}`,
    "",
  ])
    expect(appLinkPath(href, page)).toBeNull();
});

test("a chat link in agent text opens in place; other app pages keep their own handling", () => {
  expect(appChatLinkPath(`${origin}/workspaces/${ws}/sessions/${chat}`, page)).toBe(
    `/workspaces/${ws}/sessions/${chat}`,
  );
  expect(appChatLinkPath(`${origin}/workspaces/${ws}`, page)).toBe(`/workspaces/${ws}`);
  // The chat's dock opens artifact links itself; references resolve through the link resolvers.
  expect(appChatLinkPath(`${origin}/workspaces/${ws}/artifacts/${chat}`, page)).toBeNull();
  expect(appChatLinkPath(`session:${chat}`, page)).toBeNull();
  expect(appChatLinkPath(`https://other.example/workspaces/${ws}`, page)).toBeNull();
});

test("the Site link script names only the host's own web origin", () => {
  const script = siteAppLinksScript(origin)!;
  expect(script).toContain(JSON.stringify(origin));
  expect(script).toContain(SITE_APP_LINK_MESSAGE);
  for (const bad of ["https://app.example/", "javascript:x", "null", "file:///x", ""])
    expect(siteAppLinksScript(bad)).toBeNull();
});

test("the script goes after a leading doctype and the Site's HTML stays as written", () => {
  const html = "<!-- c --><!DOCTYPE html><main>Site</main>";
  const document = injectSiteAppLinks(html, origin);
  expect(document.startsWith("<!-- c --><!DOCTYPE html><script>")).toBe(true);
  expect(document.endsWith("<main>Site</main>")).toBe(true);
  expect(injectSiteAppLinks("<p>x</p>", origin).startsWith("<script>")).toBe(true);
  expect(injectSiteAppLinks("<p>x</p>", "bad")).toBe("<p>x</p>");
});

test("the frame document carries the script only when the page configures app links", () => {
  const html = "<!doctype html><main>Site</main>";
  expect(publishedHtmlArtifactDocument(html, true)).not.toContain(SITE_APP_LINK_MESSAGE);
  const linked = publishedHtmlArtifactDocument(html, true, origin);
  expect(linked).toContain(SITE_APP_LINK_MESSAGE);
  expect(linked).toContain("opengeni.site.ready");
  expect(publishedHtmlArtifactDocument(html, false, origin)).toContain(SITE_APP_LINK_MESSAGE);
});

test("only a well-formed link message is accepted", () => {
  expect(isSiteAppLinkMessage({ type: SITE_APP_LINK_MESSAGE, version: 1, href: "x" })).toBe(true);
  for (const value of [
    null,
    "x",
    { type: SITE_APP_LINK_MESSAGE, version: 2, href: "x" },
    { type: SITE_APP_LINK_MESSAGE, version: 1, href: "" },
    { type: SITE_APP_LINK_MESSAGE, version: 1, href: 1 },
    { type: SITE_APP_LINK_MESSAGE, version: 1, href: "x".repeat(4097) },
    { type: "opengeni.preview.height", version: 1, href: "x" },
  ])
    expect(isSiteAppLinkMessage(value)).toBe(false);
});
