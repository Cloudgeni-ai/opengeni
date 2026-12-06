import { expect, test } from "bun:test";
import { SITE_PREVIEW_PAINTED_MESSAGE } from "@opengeni/sdk/site-preview";
import {
  SITE_PREVIEW_FORWARD_SCRIPT,
  SITE_PREVIEW_SHELL_POLICY,
  sitePreviewShell,
} from "./site-preview-frame";

/*
 * A Site preview on an artifact card could still open an alert over the
 * library through a frame it made itself. The page now runs in a frame
 * sandboxed with scripts only: no dialogs there or in any frame inside it.
 */
test("the page runs in a frame with scripts only: no dialogs, no shared origin", () => {
  const shell = sitePreviewShell(`<p title="a & b">Hi</p><script>alert(1)</script>`);
  const frame = shell.match(/<iframe\b[^>]*>/)?.[0] ?? "";
  expect(frame).toContain(`sandbox="allow-scripts"`);
  expect(frame).not.toContain("allow-modals");
  expect(frame).not.toContain("allow-same-origin");
  expect(frame).not.toContain("allow-top-navigation");
  // The page is the frame's whole document, escaped so it can't break out.
  const srcdoc = frame.match(/srcdoc="([^"]*)"/)?.[1] ?? "";
  const decoded = srcdoc
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
  expect(decoded).toBe(`<p title="a & b">Hi</p><script>alert(1)</script>`);
  // The shell keeps the page's policy and allows only its own frame.
  expect(SITE_PREVIEW_SHELL_POLICY).toContain("connect-src 'none'");
  expect(SITE_PREVIEW_SHELL_POLICY).toContain("frame-src about:");
  expect(SITE_PREVIEW_SHELL_POLICY).not.toContain("frame-src 'none'");
});

test("only the frame's painted report reaches the app, rebuilt from its fields", () => {
  const sent: string[] = [];
  const page = {};
  let listener: ((event: { source: unknown; data: unknown }) => void) | null = null;
  const run = new Function("document", "window", "addEventListener", SITE_PREVIEW_FORWARD_SCRIPT);
  run(
    { getElementById: () => ({ contentWindow: page }) },
    { ReactNativeWebView: { postMessage: (message: string) => sent.push(message) } },
    (_type: string, handler: typeof listener) => {
      listener = handler;
    },
  );
  const report = { type: SITE_PREVIEW_PAINTED_MESSAGE, painted: true, extra: "x" };
  listener!({ source: {}, data: report });
  listener!({ source: page, data: { type: "other", painted: true } });
  listener!({ source: page, data: { type: SITE_PREVIEW_PAINTED_MESSAGE, painted: "yes" } });
  expect(sent).toEqual([]);
  listener!({ source: page, data: report });
  expect(sent.map((message) => JSON.parse(message))).toEqual([
    { type: SITE_PREVIEW_PAINTED_MESSAGE, painted: true },
  ]);
});
