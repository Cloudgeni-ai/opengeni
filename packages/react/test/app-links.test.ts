import { expect, test } from "bun:test";
import { appLinkPath } from "../src/lib/app-link-path";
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

test("an app's link to one of this app's workspace pages or chats opens that path", () => {
  expect(appLinkPath(`${origin}/workspaces/${ws}/sessions/${chat}`, page)).toBe(
    `/workspaces/${ws}/sessions/${chat}`,
  );
  expect(appLinkPath(`${origin}/workspaces/${ws}/sessions/${chat}?at=12#end`, page)).toBe(
    `/workspaces/${ws}/sessions/${chat}?at=12#end`,
  );
  expect(appLinkPath(`${origin}/workspaces/${ws}/artifacts/${chat}`, page)).toBe(
    `/workspaces/${ws}/artifacts/${chat}`,
  );
  expect(appLinkPath(`${origin}/sessions/${chat}`, page)).toBe(`/sessions/${chat}`);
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

test("other servers, pages outside a workspace, relative and non-web addresses never open in place", () => {
  for (const href of [
    `https://other.example/workspaces/${ws}/sessions/${chat}`,
    `https://app.example.evil.test/workspaces/${ws}`,
    `http://app.example/workspaces/${ws}`,
    `https://user:pw@app.example/workspaces/${ws}`,
    `${origin}/api/v1/workspaces/${ws}/files/x`,
    `${origin}/%61pi/v1/workspaces/${ws}`,
    `${origin}/_og/html-frame`,
    // Sign-in, consent and passkey hand-offs, and account pages.
    `${origin}/confirm-passkey?x=1`,
    `${origin}/device?user_code=ABCD`,
    `${origin}/site-auth/authorize?client=x`,
    `${origin}/native-sign-in`,
    `${origin}/console-sign-in`,
    `${origin}/account-auth/x`,
    `${origin}/reset-password?token=x`,
    `${origin}/settings/security`,
    `${origin}/workspaces/${ws}/%2e%2e/%2e%2e/confirm-passkey`,
    // Paths a browser reads as another host.
    `${origin}//evil.example/x`,
    `${origin}/\\evil.example/x`,
    `/workspaces/${ws}/sessions/${chat}`,
    "javascript:alert(1)",
    `artifact:${chat}`,
    "",
  ])
    expect(appLinkPath(href, page)).toBeNull();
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
