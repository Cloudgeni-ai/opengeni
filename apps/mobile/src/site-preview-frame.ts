import {
  HTML_FRAME_PREVIEW_POLICY,
  SITE_PREVIEW_PAINTED_MESSAGE,
  SITE_PREVIEW_WIDTH,
} from "@opengeni/sdk/site-preview";

/*
 * A Site's preview page on an artifact card runs inside a sandboxed frame in
 * its web view, as the web library's frame does. The page's own overrides
 * stop `alert`, `confirm`, `prompt` and `print` on its window, but a page can
 * reach fresh ones through a frame it makes itself (an `about:blank` frame
 * shares its window's origin and is not blocked by the frame policy), and a
 * mobile web view shows those dialogs over the library. A frame sandboxed
 * with `allow-scripts` alone has no dialogs at all, and every frame inside it
 * inherits that, with no way to reach the shell around it (an opaque origin).
 *
 * The shell only passes on the page's "painted" report, rebuilt from its two
 * fields, and only from that frame.
 */

/** The shell's policy: the page's own, plus the one sandboxed frame. */
export const SITE_PREVIEW_SHELL_POLICY = HTML_FRAME_PREVIEW_POLICY.replace(
  "frame-src 'none'",
  "frame-src about:",
);

function attribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Passes the frame's paint report to the app, rebuilt from checked fields.
 * On Android the WebView's bridge is reachable from every frame, so the app
 * still validates each message (`sitePreviewPainted`).
 */
export const SITE_PREVIEW_FORWARD_SCRIPT = [
  `(()=>{"use strict";const f=document.getElementById("page"),N=window.ReactNativeWebView;`,
  `addEventListener("message",(e)=>{if(!f||e.source!==f.contentWindow)return;const d=e.data;`,
  `if(!d||typeof d!=="object"||d.type!==${JSON.stringify(SITE_PREVIEW_PAINTED_MESSAGE)}||typeof d.painted!=="boolean")return;`,
  `try{N&&N.postMessage(JSON.stringify({type:d.type,painted:d.painted}));}catch{}});})();`,
].join("");

/** The web view's document: `page` (a `sitePreviewDocument`) in a frame with no dialogs. */
export function sitePreviewShell(page: string): string {
  return (
    `<!doctype html><meta http-equiv="Content-Security-Policy" content="${SITE_PREVIEW_SHELL_POLICY}">` +
    `<meta name="viewport" content="width=${SITE_PREVIEW_WIDTH}"><meta name="referrer" content="no-referrer">` +
    `<style>html,body{margin:0;height:100%;overflow:hidden;background:#fff}` +
    `iframe{display:block;border:0;width:100%;height:100%}</style>` +
    `<iframe id="page" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${attribute(page)}"></iframe>` +
    `<script>${SITE_PREVIEW_FORWARD_SCRIPT}</script>`
  );
}
