import { afterEach, expect, test } from "bun:test";
import { useRef } from "react";
import {
  HTML_FRAME_HOST_DOCUMENT,
  HTML_FRAME_HOST_MESSAGE,
  HTML_FRAME_HOST_SANDBOX,
  HTML_FRAME_HOST_VERSION,
} from "@opengeni/contracts/html-frame-host";
import {
  configureContentHosting,
  contentHosting,
  displayImageSrc,
  setImageProxyAvailable,
  setImageProxyTicket,
  UNAVAILABLE_IMAGE_SRC,
} from "../src/lib/content-hosting";
import { htmlFrameHostSrc, useHtmlFrameHost } from "../src/components/artifacts/html-frame-host";
import { PublishedHtmlArtifactFrame } from "../src/components/artifacts/published-html-artifact-frame";
import { actRun, registerDom, renderComponent, renderHook } from "./render-hook";

registerDom();

afterEach(() => configureContentHosting({}));

const proxy = {
  imageProxy: {
    url: "/v1/image-proxy",
    directOrigins: ["https://acct.blob.core.windows.net"],
  },
};

test("images load directly only from listed, same-origin or inline sources", () => {
  const page = "https://app.example.com";
  expect(displayImageSrc("https://elsewhere.example/a.png", {}, page)).toBe(
    "https://elsewhere.example/a.png",
  );
  expect(displayImageSrc("https://elsewhere.example/a.png?x=1", proxy, page)).toBe(
    `/v1/image-proxy?url=${encodeURIComponent("https://elsewhere.example/a.png?x=1")}`,
  );
  expect(displayImageSrc("http://elsewhere.example/a.png", proxy, page)).toBe(
    `/v1/image-proxy?url=${encodeURIComponent("https://elsewhere.example/a.png")}`,
  );
  for (const direct of [
    "https://acct.blob.core.windows.net/c/a.png?sig=1",
    "https://app.example.com/v1/workspaces/ws/files/a.png",
    "/v1/workspaces/ws/files/a.png",
    "data:image/png;base64,AAAA",
    "blob:https://app.example.com/1",
  ]) {
    expect(displayImageSrc(direct, proxy, page)).toBe(direct);
  }
});

test("a page signed in with a bearer token adds its image proxy ticket", () => {
  const page = "https://app.example.com";
  setImageProxyTicket("t1");
  expect(contentHosting().imageProxy).toBeUndefined();
  configureContentHosting({
    imageProxy: { url: "https://api.example.com/v1/image-proxy", directOrigins: [] },
  });
  setImageProxyTicket("a.b+c");
  expect(displayImageSrc("https://elsewhere.example/a.png", contentHosting(), page)).toBe(
    `https://api.example.com/v1/image-proxy?url=${encodeURIComponent("https://elsewhere.example/a.png")}&ticket=${encodeURIComponent("a.b+c")}`,
  );
  setImageProxyTicket(null);
  expect(contentHosting().imageProxy?.ticket).toBeUndefined();
});

test("where the deployment turned its image proxy off, other sites' images are not requested", () => {
  const page = "https://app.example.com";
  configureContentHosting(proxy);
  setImageProxyAvailable(false);
  expect(contentHosting().imageProxy?.unavailable).toBe(true);
  // Neither the proxy nor the image's own site is named: nothing is requested.
  expect(displayImageSrc("https://elsewhere.example/a.png", contentHosting(), page)).toBe(
    UNAVAILABLE_IMAGE_SRC,
  );
  expect(UNAVAILABLE_IMAGE_SRC.startsWith("data:")).toBe(true);
  // What the page loads directly still loads.
  for (const direct of [
    "https://acct.blob.core.windows.net/c/a.png?sig=1",
    "https://app.example.com/v1/workspaces/ws/files/a.png",
    "/v1/workspaces/ws/files/a.png",
    "data:image/png;base64,AAAA",
  ]) {
    expect(displayImageSrc(direct, contentHosting(), page)).toBe(direct);
  }
  // A ticket change keeps it off; turning it back on restores the proxy.
  setImageProxyTicket("t1");
  expect(contentHosting().imageProxy?.unavailable).toBe(true);
  setImageProxyAvailable(true);
  expect(contentHosting().imageProxy?.unavailable).toBeUndefined();
  expect(displayImageSrc("https://elsewhere.example/a.png", contentHosting(), page)).toContain(
    "/v1/image-proxy?url=",
  );
});

test("a page without an image proxy still requests no other site's images once the deployment turned fetching off", () => {
  const page = "http://localhost:3000";
  const api = "http://127.0.0.1:8000";
  const external = "https://elsewhere.example/a.png";
  // Fetching on (or not yet known): the page loads every image itself.
  expect(displayImageSrc(external, contentHosting(), page)).toBe(external);
  setImageProxyAvailable(true, [api]);
  expect(contentHosting().remoteImagesUnavailable).toBeUndefined();
  expect(displayImageSrc(external, contentHosting(), page)).toBe(external);

  setImageProxyAvailable(false, [api]);
  expect(contentHosting().imageProxy).toBeUndefined();
  expect(contentHosting().remoteImagesUnavailable).toEqual({ directOrigins: [api] });
  for (const blocked of [
    external,
    "http://elsewhere.example/a.png",
    "https://api.example.com/x.png",
  ]) {
    expect(displayImageSrc(blocked, contentHosting(), page)).toBe(UNAVAILABLE_IMAGE_SRC);
  }
  // Same-origin, inline, relative and the named API origin still load as given.
  for (const allowed of [
    `${page}/assets/logo.svg`,
    `${api}/v1/workspaces/ws/files/a.png`,
    "/v1/workspaces/ws/files/a.png",
    "data:image/png;base64,AAAA",
    "blob:http://localhost:3000/1234",
  ]) {
    expect(displayImageSrc(allowed, contentHosting(), page)).toBe(allowed);
  }

  setImageProxyAvailable(true, [api]);
  expect(contentHosting().remoteImagesUnavailable).toBeUndefined();
  expect(displayImageSrc(external, contentHosting(), page)).toBe(external);
});

test("relative image addresses are judged by where the page resolves them", () => {
  const page = "https://app.example.com";
  configureContentHosting(proxy);
  // Protocol-relative reaches another site: proxied, never requested as given.
  expect(displayImageSrc("//elsewhere.example/a.png", contentHosting(), page)).toBe(
    `/v1/image-proxy?url=${encodeURIComponent("https://elsewhere.example/a.png")}`,
  );
  // Same-origin relative paths load as given.
  for (const relative of ["/v1/files/a.png", "a.png", "../b.png", "//app.example.com/c.png"]) {
    expect(displayImageSrc(relative, contentHosting(), page)).toBe(relative);
  }
  setImageProxyAvailable(false);
  expect(displayImageSrc("//elsewhere.example/a.png", contentHosting(), page)).toBe(
    UNAVAILABLE_IMAGE_SRC,
  );

  // A page without a proxy, with fetching off: the same holds.
  configureContentHosting({});
  setImageProxyAvailable(false, ["http://127.0.0.1:8000"]);
  const local = "http://localhost:3000";
  expect(displayImageSrc("//elsewhere.example/a.png", contentHosting(), local)).toBe(
    UNAVAILABLE_IMAGE_SRC,
  );
  expect(displayImageSrc("//127.0.0.1:8000/v1/a.png", contentHosting(), local)).toBe(
    "//127.0.0.1:8000/v1/a.png",
  );
  for (const relative of ["/assets/logo.svg", "logo.svg", "//localhost:3000/x.png"]) {
    expect(displayImageSrc(relative, contentHosting(), local)).toBe(relative);
  }
  // A base URL on another site moves a plain relative path there too.
  expect(
    displayImageSrc("logo.svg", contentHosting(), local, "https://cdn.elsewhere.example/app/"),
  ).toBe(UNAVAILABLE_IMAGE_SRC);
});

test("the frame host address names the embedding page as its parent", () => {
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(
    "https://app.example.com/workspaces/w",
  );
  const origin = window.location.origin;
  expect(origin).toBe("https://app.example.com");
  expect(htmlFrameHostSrc(null)).toBeNull();
  expect(htmlFrameHostSrc("https://og.example.site")).toBe(
    `https://og.example.site/_og/html-frame?parent=${encodeURIComponent(origin)}`,
  );
  expect(htmlFrameHostSrc("self")).toBe(
    `${origin}/_og/html-frame?parent=${encodeURIComponent(origin)}`,
  );
});

test("without content hosting an HTML artifact keeps its srcdoc frame; with it, the frame host", async () => {
  const plain = await renderComponent(<PublishedHtmlArtifactFrame html="<p>hi</p>" title="A" />);
  const before = plain.container.querySelector("iframe")!;
  expect(before.getAttribute("srcdoc")).toContain("<p>hi</p>");
  await plain.unmount();

  configureContentHosting({ htmlFrameHost: "https://og.example.site" });
  const hosted = await renderComponent(<PublishedHtmlArtifactFrame html="<p>hi</p>" title="A" />);
  const frame = hosted.container.querySelector("iframe")!;
  expect(frame.getAttribute("srcdoc")).toBeNull();
  expect(frame.getAttribute("src")).toStartWith("https://og.example.site/_og/html-frame?parent=");
  expect(frame.getAttribute("sandbox")).toBe(HTML_FRAME_HOST_SANDBOX);
  expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
  await hosted.unmount();
});

test("sends the HTML once, only to its own opaque-origin frame, and reports its load", async () => {
  const posted: Array<{ message: unknown; target: string }> = [];
  const frameWindow = {
    postMessage: (message: unknown, target: string) => posted.push({ message, target }),
  };
  const other = { postMessage: () => undefined };
  let loaded = 0;
  const hook = await renderHook(() => {
    const frameRef = useRef({ contentWindow: frameWindow } as unknown as HTMLIFrameElement);
    return useHtmlFrameHost({
      frameRef,
      enabled: true,
      html: "<p>agent</p>",
      mode: "interactive",
      onLoaded: () => {
        loaded += 1;
      },
    });
  }, undefined);
  const send = (source: unknown, origin: string, type: string) =>
    actRun(() => {
      const event = new MessageEvent("message", {
        data: { type, version: HTML_FRAME_HOST_VERSION },
        origin,
      });
      Object.defineProperty(event, "source", { value: source });
      window.dispatchEvent(event);
    });

  // Another window, or a named origin, is ignored.
  await send(other, "null", HTML_FRAME_HOST_MESSAGE.ready);
  await send(frameWindow, "https://evil.example", HTML_FRAME_HOST_MESSAGE.ready);
  expect(posted).toHaveLength(0);

  await send(frameWindow, "null", HTML_FRAME_HOST_MESSAGE.ready);
  expect(posted).toEqual([
    {
      message: {
        type: HTML_FRAME_HOST_MESSAGE.render,
        version: HTML_FRAME_HOST_VERSION,
        mode: "interactive",
        html: "<p>agent</p>",
      },
      target: "*",
    },
  ]);
  // A second ready (the HTML navigating its frame to a page that claims to
  // be the loader) never gets the HTML again.
  await send(frameWindow, "null", HTML_FRAME_HOST_MESSAGE.ready);
  expect(posted).toHaveLength(1);
  expect(hook.result.current.onFrameLoad()).toBe(false);
  await send(frameWindow, "null", HTML_FRAME_HOST_MESSAGE.loaded);
  expect(loaded).toBe(1);
  expect(hook.result.current.onFrameLoad()).toBe(true);
  await hook.unmount();
});

test("sends the HTML again when the browser re-creates the frame, never to a page in the same window", async () => {
  // Moving an iframe in the DOM (a list reordering around it) makes the
  // browser load the frame host again in a new window. That loader must get
  // the HTML, or the frame stays on the empty frame host page.
  const posted: Array<{ to: string; message: unknown }> = [];
  const frameWindow = (name: string) => ({
    postMessage: (message: unknown) => posted.push({ to: name, message }),
  });
  let current = frameWindow("first");
  let loaded = 0;
  const hook = await renderHook(() => {
    const frameRef = useRef({
      get contentWindow() {
        return current;
      },
    } as unknown as HTMLIFrameElement);
    return useHtmlFrameHost({
      frameRef,
      enabled: true,
      html: "<p>agent</p>",
      mode: "interactive",
      onLoaded: () => {
        loaded += 1;
      },
    });
  }, undefined);
  const send = (type: string) =>
    actRun(() => {
      const event = new MessageEvent("message", {
        data: { type, version: HTML_FRAME_HOST_VERSION },
        origin: "null",
      });
      Object.defineProperty(event, "source", { value: current });
      window.dispatchEvent(event);
    });
  const renders = () => posted.map((entry) => entry.to);

  await send(HTML_FRAME_HOST_MESSAGE.ready);
  await send(HTML_FRAME_HOST_MESSAGE.loaded);
  expect(renders()).toEqual(["first"]);
  expect(loaded).toBe(1);
  // A later load in the same window is the HTML navigating, as before.
  expect(hook.result.current.onFrameLoad()).toBe(true);

  // Moved: a new window loads the frame host, its load event first.
  current = frameWindow("second");
  expect(hook.result.current.onFrameLoad()).toBe(false);
  expect(hook.result.current.phaseRef.current).toBe("loader");
  await send(HTML_FRAME_HOST_MESSAGE.ready);
  expect(renders()).toEqual(["first", "second"]);
  // The page it shows can still never get the HTML a second time.
  await send(HTML_FRAME_HOST_MESSAGE.ready);
  expect(renders()).toEqual(["first", "second"]);
  await send(HTML_FRAME_HOST_MESSAGE.loaded);
  expect(loaded).toBe(2);

  // Moved again, and this time the loader's ready arrives before its load.
  current = frameWindow("third");
  await send(HTML_FRAME_HOST_MESSAGE.ready);
  expect(renders()).toEqual(["first", "second", "third"]);
  expect(hook.result.current.onFrameLoad()).toBe(false);
  await send(HTML_FRAME_HOST_MESSAGE.loaded);
  expect(loaded).toBe(3);
  await hook.unmount();
});

test("the frame host page takes either color scheme, so it never paints an opaque sheet", () => {
  // A document whose color scheme differs from its iframe element's is
  // painted on an opaque canvas: white in a dark console.
  expect(HTML_FRAME_HOST_DOCUMENT).toContain('<meta name="color-scheme" content="light dark">');
});
