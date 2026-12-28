import {
  SiteBridgeHost,
  injectSiteBridgeBootstrap,
  openGeniSiteLocationHref,
  resolveOpenGeniSiteLocation,
  type OpenGeniSiteLocationValue,
  type SiteBridgeLocationHandlers,
  type SiteBridgeToolHandlers,
  type SiteBridgeViewerHandlers,
} from "@opengeni/sdk/site-bridge-host";
import type { OpenGeniSiteSignInResult, OpenGeniSiteViewer } from "@opengeni/sdk/site";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { resolveSiteClientScript } from "@opengeni/sdk/site-document";
import { resolveSiteUiStylesheet } from "@opengeni/sdk/site-ui";
import { HTML_FRAME_HOST_SANDBOX } from "@opengeni/contracts/html-frame-host";
import { appLinkPath } from "../../lib/app-link-path";
import { useAppLinks } from "../../lib/app-links";
import { useContentHosting } from "../../lib/content-hosting";
import { htmlFrameHostSrc, useHtmlFrameHost } from "./html-frame-host";
import {
  injectSiteAppLinks,
  isSiteAppLinkMessage,
  SITE_APP_LINK_REFUSED,
  SITE_APP_LINK_VERSION,
} from "./site-app-links";

export {
  SiteBridgeDocumentLease,
  SiteBridgeRequestRegistry,
  handleSiteBridgeRequest,
  openGeniSiteBridgePortFromBootstrap,
  siteBridgeError,
  siteBridgeReadyMessage,
} from "@opengeni/sdk/site-bridge-host";

export const PUBLISHED_HTML_ARTIFACT_IFRAME_SANDBOX = HTML_FRAME_HOST_SANDBOX;

/**
 * After the frame host's page loads, how long its `ready` may take before the
 * frame counts as failed (the host unreachable, blocked or not framable).
 * `ready` is posted while that page parses, so this is only message latency.
 */
export const HTML_FRAME_HOST_READY_GRACE_MS = 2000;
/** How long a click's user activation lasts in Chromium; one Site click opens one app page. */
const SITE_APP_LINK_CLICK_MS = 5000;

export type PublishedHtmlArtifactFrameProps = {
  html: string;
  /**
   * Size the frame to the height its document reports (`opengeni.preview.height`),
   * between 80 px and `maxAutoHeight` (default 1200 px). Taller content scrolls
   * inside the frame.
   */
  autoHeight?: boolean;
  /** Upper bound for `autoHeight`, in CSS pixels. */
  maxAutoHeight?: number;
  /** Lower bound for `autoHeight`, in CSS pixels (default 80). */
  minAutoHeight?: number;
  /**
   * Any object the frame's document posts to this page. The document wrote it
   * itself: check it like any other untrusted input.
   */
  onMessage?: (message: Record<string, unknown>) => void;
  /**
   * The document can show its content: its first height report (inline
   * previews post one once their stylesheets have loaded) or, failing that,
   * its load. Called at most once per frame.
   */
  onPainted?: () => void;
  /**
   * The HTML could not be delivered: the frame host's page loaded but never
   * announced itself. Reloading the frame tries again.
   */
  onFailed?: () => void;
  /**
   * The document reported (`opengeni.preview.failed`, see `inlineHtmlDocument`)
   * that it hit an error and shows nothing (`true`), or that it shows
   * something again (`false`).
   */
  onContentFailed?: (failed: boolean) => void;
  theme?: "light" | "dark";
  title: string;
  className?: string;
  style?: CSSProperties;
  toolBridge?: PublishedHtmlArtifactToolBridge;
  /**
   * The signed-in member viewing the Site, answered to `site.viewer`. When
   * omitted the frame does not advertise viewers and the SDK resolves `null`.
   */
  viewer?: OpenGeniSiteViewer;
  /**
   * Answer `site.auth.signIn()`. The console viewer is already signed in, so
   * the default resolves `{ started: false }`.
   */
  onSignIn?: () => Promise<OpenGeniSiteSignInResult> | OpenGeniSiteSignInResult;
  /**
   * The Site's own address in this page (`/admin?tab=2#top`), answered to
   * `site.location`; defaults to `/`. Changing it moves the Site there (the
   * Site hears it through `site.onLocationChange`) without reloading it.
   */
  location?: string;
  /**
   * The Site moved itself with `site.navigate`: a host that keeps the
   * address (for example in its own URL) stores `href` and passes it back as
   * `location`. `replace` asks not to add a history entry.
   */
  onLocationChange?: (href: string, options: { replace: boolean }) => void;
};

/** Host handlers for Site tools and the Site HTTP channel (see `@opengeni/sdk/site-bridge-host`). */
export type PublishedHtmlArtifactToolBridge = SiteBridgeToolHandlers;

/**
 * The document the frame renders. With `appOrigin` (the page configures app
 * links), the Site's links to that origin's pages open in place (see
 * `site-app-links.ts`).
 */
export function publishedHtmlArtifactDocument(
  html: string,
  toolBridgeEnabled: boolean,
  appOrigin?: string | null,
): string {
  // The opt-in Opengeni look (`/__opengeni/ui.css`) is inlined, so it is there
  // on the first paint.
  const styled = resolveSiteUiStylesheet(html);
  const linked = appOrigin ? injectSiteAppLinks(styled, appOrigin) : styled;
  if (!toolBridgeEnabled) return linked;
  return injectSiteBridgeBootstrap(resolveSiteClientScript(linked));
}

const SITE_ROOT: OpenGeniSiteLocationValue = { path: "/", search: "", hash: "" };

/** A host-kept Site address as a location; anything unusable is the Site's root. */
export function siteFrameLocation(href: string | undefined): OpenGeniSiteLocationValue {
  return (href ? resolveOpenGeniSiteLocation(SITE_ROOT, href) : null) ?? SITE_ROOT;
}

/**
 * In place before the browser can run the page that was just put in the frame:
 * a small page says how high it is at once, and an ordinary effect can be later.
 */
const useListenerEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * Render exact published HTML in an opaque-origin iframe. Artifact scripts,
 * external resources, forms, popups, downloads, and the host-filtered tool
 * bridge work without granting parent-origin authority, shared cookies/storage,
 * or top-level navigation.
 *
 * When the page configures an HTML frame host (`configureContentHosting`),
 * the HTML is rendered there rather than in a `srcdoc` frame, so the page's
 * own Content-Security-Policy does not apply to it.
 */
export function PublishedHtmlArtifactFrame(props: PublishedHtmlArtifactFrameProps) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const themeRef = useRef(props.theme);
  themeRef.current = props.theme;
  const [reportedHeight, setHeight] = useState<number>();
  const onPaintedRef = useRef(props.onPainted);
  onPaintedRef.current = props.onPainted;
  const onFailedRef = useRef(props.onFailed);
  onFailedRef.current = props.onFailed;
  const onContentFailedRef = useRef(props.onContentFailed);
  onContentFailedRef.current = props.onContentFailed;
  const paintedRef = useRef(false);
  // Once per document: new HTML is a new page that has not painted yet.
  const paintedHtmlRef = useRef(props.html);
  if (paintedHtmlRef.current !== props.html) {
    paintedHtmlRef.current = props.html;
    paintedRef.current = false;
  }
  const painted = useRef(() => {
    if (paintedRef.current) return;
    paintedRef.current = true;
    onPaintedRef.current?.();
  }).current;
  const listensForHeight =
    props.autoHeight === true ||
    props.onPainted !== undefined ||
    props.onContentFailed !== undefined;
  const height =
    reportedHeight === undefined
      ? undefined
      : Math.min(
          props.maxAutoHeight ?? 1200,
          Math.max(props.minAutoHeight ?? 80, Math.ceil(reportedHeight)),
        );
  const onMessageRef = useRef(props.onMessage);
  onMessageRef.current = props.onMessage;
  const listens = props.onMessage !== undefined;
  useListenerEffect(() => {
    if (!listens) return;
    const receive = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      if (event.data && typeof event.data === "object") onMessageRef.current?.(event.data);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [listens]);
  useListenerEffect(() => {
    if (!listensForHeight) return;
    const receive = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      if (event.data?.type === "opengeni.preview.failed") {
        if (typeof event.data.failed === "boolean") onContentFailedRef.current?.(event.data.failed);
        return;
      }
      if (event.data?.type !== "opengeni.preview.height") return;
      const value = event.data.height;
      if (typeof value !== "number" || !Number.isFinite(value)) return;
      setHeight(value);
      painted();
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [listensForHeight, painted]);
  useEffect(() => {
    frameRef.current?.contentWindow?.postMessage(
      { type: "opengeni.preview.theme", theme: props.theme },
      "*",
    );
  }, [props.theme]);
  const bridgeRef = useRef(props.toolBridge);
  const viewerRef = useRef(siteViewerHandlers(props.viewer, props.onSignIn));
  const hostRef = useRef<SiteBridgeHost | null>(null);
  const locationRef = useRef(siteFrameLocation(props.location));
  const onLocationChangeRef = useRef(props.onLocationChange);
  const onFrameLoadRef = useRef<() => void>(() => undefined);
  const frameLoadPendingRef = useRef(false);
  // The bridge (and its bootstrap script) exists only when the host offers
  // something over it: tools/Site HTTP, or the viewer.
  const toolBridgeEnabled = props.toolBridge !== undefined || props.viewer !== undefined;
  const frameHostSrc = htmlFrameHostSrc(useContentHosting().htmlFrameHost);
  const appLinks = useAppLinks();
  const appOrigin = appLinks && typeof window !== "undefined" ? window.location.origin : null;
  const documentHtml = publishedHtmlArtifactDocument(props.html, toolBridgeEnabled, appOrigin);
  // A link the Site's document posted (see `site-app-links.ts`): open the
  // app's page in place, only for this frame and only from the person's click
  // in it. The page's user activation alone is not enough (typing in the
  // composer sets it too), so either the frame holds the focus a click in it
  // gives it, or (where a tap doesn't focus the frame, as in WebKit) the page
  // is active while the person did nothing on the page itself and this is
  // the page's only frame, so the click was in it. One click opens at most
  // one page in place: the host takes the focus back and refuses the frame's
  // links until that click's activation has passed. A refused link goes back
  // to the Site (with its address, for a `session:` reference), which opens
  // it in a new tab as before.
  const lastAppLinkOpenRef = useRef(0);
  const lastHostInputRef = useRef(0);
  useEffect(() => {
    if (!appLinks) return;
    // The click that showed the Site happened before these listeners: count
    // it, so a Site posting as it loads can't spend that activation.
    lastHostInputRef.current = Date.now();
    const noteHostInput = () => {
      lastHostInputRef.current = Date.now();
    };
    const receive = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow || !isSiteAppLinkMessage(event.data))
        return;
      const { href } = event.data;
      const activation = (navigator as { userActivation?: { isActive: boolean } }).userActivation;
      const now = Date.now();
      const focused = document.activeElement === frame && (!activation || activation.isActive);
      const onlyFrame = Array.from(document.querySelectorAll("iframe")).every(
        (other) => other === frame,
      );
      const activeFromFrame =
        activation?.isActive === true &&
        onlyFrame &&
        now - lastHostInputRef.current > SITE_APP_LINK_CLICK_MS;
      const clicked =
        (focused || activeFromFrame) && now - lastAppLinkOpenRef.current > SITE_APP_LINK_CLICK_MS;
      const path = appLinkPath(href, window.location);
      if (!path || !clicked) {
        try {
          frame.contentWindow?.postMessage(
            {
              type: SITE_APP_LINK_REFUSED,
              version: SITE_APP_LINK_VERSION,
              href,
              ...(path ? { url: new URL(path, window.location.origin).href } : {}),
            },
            "*",
          );
        } catch {
          // The frame is gone.
        }
        return;
      }
      frame.blur();
      lastAppLinkOpenRef.current = now;
      appLinks.open(path);
    };
    window.addEventListener("message", receive);
    window.addEventListener("pointerdown", noteHostInput, true);
    window.addEventListener("keydown", noteHostInput, true);
    return () => {
      window.removeEventListener("message", receive);
      window.removeEventListener("pointerdown", noteHostInput, true);
      window.removeEventListener("keydown", noteHostInput, true);
    };
  }, [appLinks]);
  const documentLoaded = () => {
    frameRef.current?.contentWindow?.postMessage(
      { type: "opengeni.preview.theme", theme: themeRef.current },
      "*",
    );
    // Every load of the page counts, also in a frame the browser re-created
    // after its frame host answered late.
    paintedRef.current = false;
    painted();
    frameLoadPendingRef.current = true;
    onFrameLoadRef.current();
  };
  const frameHost = useHtmlFrameHost({
    frameRef,
    enabled: frameHostSrc !== null,
    html: documentHtml,
    mode: "interactive",
    onLoaded: documentLoaded,
  });
  // The frame host's page loaded without announcing itself: it is an error
  // page (unreachable, blocked, refused framing), and the HTML never arrives.
  const readyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      clearTimeout(readyTimerRef.current);
      readyTimerRef.current = undefined;
    },
    [documentHtml],
  );
  useEffect(() => {
    bridgeRef.current = props.toolBridge;
  }, [props.toolBridge]);
  useEffect(() => {
    viewerRef.current = siteViewerHandlers(props.viewer, props.onSignIn);
  }, [props.viewer, props.onSignIn]);
  useEffect(() => {
    onLocationChangeRef.current = props.onLocationChange;
  }, [props.onLocationChange]);
  // The host moved the Site (its Back/Forward, a link): tell the Site.
  useEffect(() => {
    const next = siteFrameLocation(props.location);
    if (openGeniSiteLocationHref(next) === openGeniSiteLocationHref(locationRef.current)) return;
    locationRef.current = next;
    hostRef.current?.notifyLocation(next);
  }, [props.location]);
  const locationHandlers = useRef<SiteBridgeLocationHandlers>({
    get: () => locationRef.current,
    navigate: (to, { replace }) => {
      locationRef.current = to;
      hostRef.current?.notifyLocation(to);
      onLocationChangeRef.current?.(openGeniSiteLocationHref(to), { replace });
      return to;
    },
  }).current;
  useEffect(() => {
    if (!toolBridgeEnabled || typeof window === "undefined") return;
    const host = new SiteBridgeHost({
      tools: () => bridgeRef.current,
      viewer: () => viewerRef.current,
      location: () => locationHandlers,
    });
    hostRef.current = host;
    const onFrameLoad = () => {
      frameLoadPendingRef.current = false;
      const frameWindow = frameRef.current?.contentWindow ?? null;
      if (!frameWindow) return;
      host.load(frameWindow);
    };
    onFrameLoadRef.current = onFrameLoad;
    if (frameLoadPendingRef.current) {
      frameLoadPendingRef.current = false;
      onFrameLoad();
    }
    return () => {
      onFrameLoadRef.current = () => undefined;
      if (hostRef.current === host) hostRef.current = null;
      host.close();
    };
  }, [props.html, toolBridgeEnabled, locationHandlers]);
  // The frame's color-scheme is the app's `prefers-color-scheme`, so an app
  // follows Opengeni's light or dark theme, and switches without reloading.
  const style: CSSProperties = {
    ...(props.theme ? { colorScheme: props.theme } : {}),
    ...props.style,
    ...(props.autoHeight && height ? { height } : {}),
  };
  if (frameHostSrc) {
    return (
      <iframe
        // New HTML loads the frame host again.
        key={documentHtml}
        ref={frameRef}
        title={props.title}
        sandbox={PUBLISHED_HTML_ARTIFACT_IFRAME_SANDBOX}
        referrerPolicy="no-referrer"
        src={frameHostSrc}
        onLoad={() => {
          // Loads before the HTML's own document are the frame host's; a
          // later one is the HTML navigating, as with srcdoc.
          if (frameHost.onFrameLoad()) {
            documentLoaded();
          } else if (frameHost.phaseRef.current === "loader" && onFailedRef.current) {
            clearTimeout(readyTimerRef.current);
            readyTimerRef.current = setTimeout(() => {
              readyTimerRef.current = undefined;
              if (frameHost.phaseRef.current === "loader") onFailedRef.current?.();
            }, HTML_FRAME_HOST_READY_GRACE_MS);
          }
        }}
        className={props.className}
        style={style}
      />
    );
  }
  return (
    <iframe
      ref={frameRef}
      title={props.title}
      sandbox={PUBLISHED_HTML_ARTIFACT_IFRAME_SANDBOX}
      referrerPolicy="no-referrer"
      srcDoc={documentHtml}
      onLoad={documentLoaded}
      className={props.className}
      style={style}
    />
  );
}

function siteViewerHandlers(
  viewer: OpenGeniSiteViewer | undefined,
  onSignIn: PublishedHtmlArtifactFrameProps["onSignIn"],
): SiteBridgeViewerHandlers | undefined {
  if (!viewer) return undefined;
  return {
    viewer: () => viewer,
    signIn: async () => (onSignIn ? await onSignIn() : { started: false }),
  };
}
