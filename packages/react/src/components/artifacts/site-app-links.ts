/**
 * Links from an app (Site) to the Opengeni app showing it. A Site runs in an
 * opaque-origin frame, so its links would open the app's pages in a new
 * browser tab, or in the browser from the desktop app. When the page
 * configures app links (`configureAppLinks`), the host puts this script at
 * the top of the Site's document: an ordinary click on a link to a workspace
 * page or chat on the app's own origin, a `session:`/`meeting:` link, or the
 * Site calling `window.open` with one, is posted to the host page instead,
 * which checks it again (`appLinkPath`) and opens the page in place. Every
 * other link, and a ⌘/Ctrl/Shift/middle click, keeps the browser's own
 * handling. Relative links are the Site's own pages (see `@opengeni/sdk/site`)
 * and are never taken.
 */
export const SITE_APP_LINK_MESSAGE = "opengeni.site.open-link";
export const SITE_APP_LINK_VERSION = 1;

export type SiteAppLinkMessage = {
  type: typeof SITE_APP_LINK_MESSAGE;
  version: typeof SITE_APP_LINK_VERSION;
  href: string;
};

export function isSiteAppLinkMessage(value: unknown): value is SiteAppLinkMessage {
  if (!value || typeof value !== "object") return false;
  const message = value as Record<string, unknown>;
  return (
    message.type === SITE_APP_LINK_MESSAGE &&
    message.version === SITE_APP_LINK_VERSION &&
    typeof message.href === "string" &&
    message.href.length > 0 &&
    message.href.length <= 4096
  );
}

/** The script for a host page on `appOrigin`, or null when that is not a web origin. */
export function siteAppLinksScript(appOrigin: string): string | null {
  let origin: string;
  try {
    origin = new URL(appOrigin).origin;
  } catch {
    return null;
  }
  if (origin !== appOrigin || !/^https?:\/\//u.test(origin)) return null;
  return [
    `<script>(()=>{"use strict";`,
    `const O=${JSON.stringify(origin)},T=${JSON.stringify(SITE_APP_LINK_MESSAGE)},V=${SITE_APP_LINK_VERSION},P=window.parent;`,
    `if(!P||P===window)return;`,
    // An address the host may open in place, as the host would check it.
    `const link=(raw)=>{`,
    `if(typeof raw!=="string"&&!(raw instanceof URL))return null;`,
    `const value=String(raw).trim();`,
    `if(/^(session|meeting):/i.test(value))return value;`,
    `let url;try{url=new URL(value);}catch{return null;}`,
    // Workspace pages and chats only, as the host's workspacePagePath.
    `if(url.origin!==O||url.username||url.password||!/^\\/(workspaces\\/[A-Za-z0-9][\\w-]*(\\/|$)|sessions\\/[A-Za-z0-9][\\w-]*\\/?$)/.test(url.pathname))return null;`,
    `return url.href;};`,
    `const send=(href)=>{try{P.postMessage({type:T,version:V,href},O);}catch{}};`,
    // While the click bubbles, so the Site's own handlers run first and keep it with preventDefault.
    `addEventListener("click",(event)=>{`,
    `if(event.defaultPrevented||event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;`,
    // composedPath also finds a link inside a shadow root.
    `const anchor=event.composedPath().find((node)=>node instanceof Element&&node.matches("a[href],area[href]"));`,
    `if(!anchor||anchor.hasAttribute("download"))return;`,
    `const href=link(anchor.getAttribute("href")||"");`,
    `if(href===null)return;`,
    `event.preventDefault();send(href);});`,
    `const open=window.open;`,
    `window.open=function(url,...rest){const href=url==null?null:link(url);`,
    `if(href===null)return open.apply(window,[url,...rest]);send(href);return null;};`,
    `})();</script>`,
  ].join("");
}

/** Insert the script right after a leading doctype (or at the start). */
export function injectSiteAppLinks(html: string, appOrigin: string): string {
  const script = siteAppLinksScript(appOrigin);
  if (!script) return html;
  const doctype = /^(?:\uFEFF)?(?:\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/iu.exec(html);
  if (!doctype) return `${script}${html}`;
  return `${html.slice(0, doctype[0].length)}${script}${html.slice(doctype[0].length)}`;
}
