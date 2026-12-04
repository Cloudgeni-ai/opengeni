import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { registerDom, renderComponent } from "./render-hook";

registerDom();
// The page showing the app: a workspace page on the app's own origin.
(window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(
  "https://app.example/workspaces/3e7157ca-9d54-4c0d-b5fb-135454e3cb35/artifacts/3e4ba680-762c-4508-9dd6-c9ffa5af63d7",
);
const { configureAppLinks } = await import("../src/lib/app-links");
const { siteAppLinksScript, SITE_APP_LINK_MESSAGE, SITE_APP_LINK_REFUSED } =
  await import("../src/components/artifacts/site-app-links");
const { PublishedHtmlArtifactFrame } =
  await import("../src/components/artifacts/published-html-artifact-frame");
const { Markdown } = await import("../src/components/markdown");

const ws = "3e7157ca-9d54-4c0d-b5fb-135454e3cb35";
const chat = "74d4aa53-3a1b-4229-b48a-42a39c5605bb";

afterEach(() => {
  configureAppLinks(null);
  document.body.replaceChildren();
});

/** Run the Site-side script in this document as if it were a Site frame under `parent`. */
function runSiteScript(parentOrigin: string) {
  const posted: Array<{ message: unknown; targetOrigin: string }> = [];
  const popups: unknown[][] = [];
  const parent = {
    postMessage: (message: unknown, targetOrigin: string) => posted.push({ message, targetOrigin }),
  };
  Object.defineProperty(window, "parent", { value: parent, configurable: true });
  window.open = ((...args: unknown[]) => {
    popups.push(args);
    return null;
  }) as typeof window.open;
  const script = siteAppLinksScript(parentOrigin)!;
  const body = script.replace(/^<script>/u, "").replace(/<\/script>$/u, "");
  new Function(body)();
  // Last on the window: note whether the Site script took the click, then
  // stop the test DOM from really navigating.
  window.addEventListener("click", (event) => {
    taken.set(event, event.defaultPrevented);
    event.preventDefault();
  });
  /** The host's reply that it refused `href` (with the page's `url` for a reference). */
  const refuse = (href: string, source: unknown = parent, origin = parentOrigin, url?: string) =>
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: SITE_APP_LINK_REFUSED, version: 1, href, ...(url ? { url } : {}) },
        source: source as Window,
        origin,
      }),
    );
  return { posted, popups, refuse };
}

const taken = new WeakMap<Event, boolean>();

/** Click a link like the Agent work app's "Open chat"; true when the Site script took it. */
function clickLink(
  href: string,
  init: MouseEventInit = {},
  attributes: Record<string, string> = {},
): boolean {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.target = "_blank";
  for (const [name, value] of Object.entries(attributes)) anchor.setAttribute(name, value);
  const label = document.createElement("span");
  label.textContent = "Open chat";
  anchor.append(label);
  document.body.append(anchor);
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
  // On the link itself: the test DOM runs a link's default action while a
  // click from a child is still bubbling, before the window's listeners.
  anchor.dispatchEvent(event);
  return taken.get(event) === true;
}

test("the host opens a posted app link in place, only from its own frame after a click in it", async () => {
  const opened: string[] = [];
  configureAppLinks({ open: (path) => opened.push(path) });
  const view = await renderComponent(
    <>
      <textarea aria-label="Composer" />
      <PublishedHtmlArtifactFrame html="<!doctype html><main>Site</main>" title="Agent work" />
    </>,
  );
  const frame = view.container.querySelector("iframe")!;
  const composer = view.container.querySelector("textarea")!;
  expect(frame.getAttribute("srcdoc")).toContain(SITE_APP_LINK_MESSAGE);
  // A refused link goes back to the Site, which opens it as before.
  const refused: string[] = [];
  (frame.contentWindow as unknown as { postMessage: (message: unknown) => void }).postMessage = (
    message,
  ) => {
    const reply = message as { type: string; href: string };
    if (reply.type === SITE_APP_LINK_REFUSED) refused.push(reply.href);
  };
  const post = (href: string, source: unknown) =>
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: SITE_APP_LINK_MESSAGE, version: 1, href },
          source: source as Window,
        }),
      );
    });
  const appUrl = `${window.location.origin}/workspaces/${ws}/sessions/${chat}`;
  // The person is typing in the composer, not clicking in the Site: nothing opens.
  composer.focus();
  await post(appUrl, frame.contentWindow);
  expect(opened).toEqual([]);
  expect(refused).toEqual([appUrl]);
  // A click in the Site gives it focus.
  frame.focus();
  expect(document.activeElement).toBe(frame);
  await post(appUrl, {});
  await post("https://other.example/workspaces/x", frame.contentWindow);
  await post(`${window.location.origin}/api/v1/x`, frame.contentWindow);
  await post(`${window.location.origin}/confirm-passkey`, frame.contentWindow);
  expect(opened).toEqual([]);
  // A post from elsewhere gets no reply.
  expect(refused).toEqual([
    appUrl,
    "https://other.example/workspaces/x",
    `${window.location.origin}/api/v1/x`,
    `${window.location.origin}/confirm-passkey`,
  ]);
  refused.length = 0;
  // The page's user activation has expired: nothing opens.
  const activation = { isActive: false };
  Object.defineProperty(navigator, "userActivation", { value: activation, configurable: true });
  await post(appUrl, frame.contentWindow);
  expect(opened).toEqual([]);
  activation.isActive = true;
  await post(appUrl, frame.contentWindow);
  expect(opened).toEqual([`/workspaces/${ws}/sessions/${chat}`]);
  // The host took the focus back: the next link needs the frame focused again.
  expect(document.activeElement).not.toBe(frame);
  await post(appUrl, frame.contentWindow);
  expect(opened).toHaveLength(1);
  // Even if the Site takes the focus back, one click opens one page.
  frame.focus();
  await post(appUrl, frame.contentWindow);
  expect(opened).toHaveLength(1);
  expect(refused).toEqual([appUrl, appUrl, appUrl]);
  delete (navigator as { userActivation?: unknown }).userActivation;
  await view.unmount();
});

test("where a tap doesn't focus the Site (WebKit), a click in it still opens in place", async () => {
  const opened: string[] = [];
  configureAppLinks({ open: (path) => opened.push(path) });
  const view = await renderComponent(
    <>
      <textarea aria-label="Composer" />
      <PublishedHtmlArtifactFrame html="<!doctype html><main>Site</main>" title="Agent work" />
    </>,
  );
  const frame = view.container.querySelector("iframe")!;
  const composer = view.container.querySelector("textarea")!;
  const post = () =>
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: SITE_APP_LINK_MESSAGE,
            version: 1,
            href: `${window.location.origin}/workspaces/${ws}/sessions/${chat}`,
          },
          source: frame.contentWindow,
        }),
      );
    });
  Object.defineProperty(navigator, "userActivation", {
    value: { isActive: true },
    configurable: true,
  });
  const realNow = Date.now;
  try {
    // The click that showed the Site is still active: a Site posting as it loads opens nothing.
    await post();
    expect(opened).toEqual([]);
    // The page is active because the person is typing here: nothing opens.
    composer.focus();
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await post();
    expect(opened).toEqual([]);
    // Later, the page is active with no input of its own: the click was in the Site.
    Date.now = () => realNow() + 6000;
    // Unless another frame is on the page: the click may have been in that one.
    const other = document.createElement("iframe");
    document.body.append(other);
    await post();
    expect(opened).toEqual([]);
    other.remove();
    await post();
    expect(opened).toEqual([`/workspaces/${ws}/sessions/${chat}`]);
    await post();
    expect(opened).toHaveLength(1);
  } finally {
    Date.now = realNow;
    delete (navigator as { userActivation?: unknown }).userActivation;
  }
  await view.unmount();
});

test("without app links configured (an embed), a Site's links stay as they were", async () => {
  const view = await renderComponent(
    <PublishedHtmlArtifactFrame html="<!doctype html><main>Site</main>" title="Agent work" />,
  );
  expect(view.container.querySelector("iframe")!.getAttribute("srcdoc")).not.toContain(
    SITE_APP_LINK_MESSAGE,
  );
  await view.unmount();
});

test("a chat link in an agent's reply opens in place; a modified click keeps the new tab", async () => {
  const opened: string[] = [];
  configureAppLinks({ open: (path) => opened.push(path) });
  const appUrl = `${window.location.origin}/workspaces/${ws}/sessions/${chat}`;
  const view = await renderComponent(
    <Markdown>{`[Open chat](${appUrl}) and [docs](https://docs.example.com/x)`}</Markdown>,
  );
  const [chatLink, docsLink] = Array.from(view.container.querySelectorAll("a"));
  expect(chatLink!.getAttribute("href")).toBe(appUrl);
  const plain = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  await act(() => {
    chatLink!.dispatchEvent(plain);
  });
  expect(plain.defaultPrevented).toBe(true);
  const modified = new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true });
  await act(() => {
    chatLink!.dispatchEvent(modified);
  });
  expect(modified.defaultPrevented).toBe(false);
  expect(docsLink!.getAttribute("target")).toBe("_blank");
  expect(opened).toEqual([`/workspaces/${ws}/sessions/${chat}`]);
  await view.unmount();
});

// Last: the Site script stays on this window once it runs.
test("a Site posts a plain click on a link to the app's own pages to the host", () => {
  const { posted, popups, refuse } = runSiteScript(window.location.origin);
  const appUrl = `${window.location.origin}/workspaces/${ws}/sessions/${chat}`;

  expect(clickLink(appUrl)).toBe(true);
  expect(posted).toEqual([
    {
      message: { type: SITE_APP_LINK_MESSAGE, version: 1, href: appUrl },
      targetOrigin: window.location.origin,
    },
  ]);

  // `session:` references and window.open go the same way.
  clickLink(`session:${chat}`);
  expect(window.open(appUrl, "_blank")).toBeNull();
  expect(posted.map((entry) => (entry.message as { href: string }).href)).toEqual([
    appUrl,
    `session:${chat}`,
    appUrl,
  ]);
  expect(popups).toEqual([]);

  // A refused link opens in a new tab as before, once, and only on the host's word.
  refuse(appUrl, {});
  refuse(appUrl, undefined, "https://other.example");
  refuse("https://github.com/x");
  expect(popups).toEqual([]);
  refuse(appUrl);
  refuse(appUrl);
  expect(popups).toEqual([[appUrl, "_blank", "noopener"]]);
  popups.length = 0;
  // A refused `session:` reference opens the page the host names; a foreign address doesn't.
  clickLink(`session:${chat}`);
  refuse(`session:${chat}`, undefined, undefined, "https://evil.example/x");
  clickLink(`session:${chat}`);
  refuse(`session:${chat}`, undefined, undefined, appUrl);
  expect(popups).toEqual([[appUrl, "_blank", "noopener"]]);
  popups.length = 0;
  posted.length = 0;

  // Everything else keeps the browser's handling: external links, the API,
  // the Site's own relative pages, modified clicks, downloads, links the Site handles.
  posted.length = 0;
  for (const tookIt of [
    clickLink("https://github.com/Cloudgeni-ai/opengeni/pull/1"),
    clickLink(`${window.location.origin}/api/v1/files/x`),
    clickLink(`${window.location.origin}/settings/security`),
    clickLink(`${window.location.origin}//evil.example/x`),
    clickLink("/about"),
    clickLink(appUrl, { metaKey: true }),
    clickLink(appUrl, { ctrlKey: true }),
    clickLink(appUrl, { shiftKey: true }),
    clickLink(appUrl, { button: 1 }),
    clickLink(appUrl, {}, { download: "" }),
  ])
    expect(tookIt).toBe(false);
  const handled = document.createElement("a");
  handled.href = appUrl;
  handled.addEventListener("click", (event) => event.preventDefault());
  document.body.append(handled);
  handled.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  window.open("https://example.com/", "_blank");
  expect(posted).toEqual([]);
  expect(popups).toEqual([["https://example.com/", "_blank"]]);
});
