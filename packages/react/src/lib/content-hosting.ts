import { useSyncExternalStore } from "react";

/**
 * Where the page that hosts these components lets third-party content load
 * from. Opt-in: with nothing configured, agent-authored HTML renders in a
 * `srcdoc` frame and images load from their own address, as before.
 *
 * A page with a strict Content-Security-Policy (the Opengeni console)
 * configures both:
 * - `htmlFrameHost`: the origin of the HTML frame host page
 *   (`@opengeni/contracts/html-frame-host`), or `self` for the page's own
 *   origin. Agent-authored HTML is rendered
 *   there instead of in a `srcdoc` frame, which would inherit the page's
 *   policy.
 * - `imageProxy`: images from origins the page's `img-src` does not list are
 *   loaded through this same-origin proxy URL (`?url=<image URL>`), so they
 *   still show.
 */
export type ContentHostingConfig = {
  htmlFrameHost?: string | null;
  imageProxy?: {
    /** Absolute or root-relative proxy endpoint, called with `?url=`. */
    url: string;
    /** Origins (`https://host[:port]`) the page loads images from directly. */
    directOrigins: readonly string[];
    /**
     * A ticket identifying the signed-in person, for pages that sign in with
     * a bearer token an `<img>` cannot send (see `setImageProxyTicket`).
     */
    ticket?: string;
    /**
     * True where the deployment turned its image proxy off
     * (`ClientConfig.remoteImageFetch === false`, see
     * `setImageProxyAvailable`): images from origins the page does not load
     * directly are not requested at all, and components show their fallback.
     */
    unavailable?: boolean;
  } | null;
  /**
   * Set by `setImageProxyAvailable(false, ...)` on a page without an image
   * proxy (the Vite dev server, a static host): the deployment turned
   * server-side image fetching off, so images from other origins are not
   * requested either, except from these origins the page names (such as its
   * API's own origin).
   */
  remoteImagesUnavailable?: { directOrigins: readonly string[] } | null;
};

/**
 * What an image the page can't load resolves to: an inline address that is
 * not an image, so nothing is requested and the `<img>` reports an error, as
 * it does for any image that fails to load.
 */
export const UNAVAILABLE_IMAGE_SRC = "data:,";

let current: ContentHostingConfig = {};
const listeners = new Set<() => void>();

/** Configure content hosting for every component on this page. */
export function configureContentHosting(config: ContentHostingConfig): void {
  current = { ...config };
  for (const listener of listeners) listener();
}

export function contentHosting(): ContentHostingConfig {
  return current;
}

/** Attach (or clear) the image proxy ticket of the person signed in on this page. */
export function setImageProxyTicket(ticket: string | null): void {
  const proxy = current.imageProxy;
  if (!proxy || (proxy.ticket ?? null) === ticket) return;
  const { ticket: _previous, ...rest } = proxy;
  configureContentHosting({ ...current, imageProxy: ticket ? { ...rest, ticket } : rest });
}

/**
 * Say whether this deployment fetches images from other sites for the page
 * (`ClientConfig.remoteImageFetch`). Unavailable, an image from an origin the
 * page does not load directly resolves to `UNAVAILABLE_IMAGE_SRC` instead of
 * a proxy URL that would only answer 404. On a page without an image proxy,
 * images from other origins are not requested either: only same-origin,
 * inline (`data:`/`blob:`), relative and `directOrigins` images still load.
 * `directOrigins` is used only by a page without a proxy; a configured proxy
 * keeps its own list.
 */
export function setImageProxyAvailable(
  available: boolean,
  directOrigins: readonly string[] = [],
): void {
  const proxy = current.imageProxy;
  if (!proxy) {
    const previous = current.remoteImagesUnavailable ?? null;
    if (available ? previous === null : sameOrigins(previous?.directOrigins, directOrigins)) {
      return;
    }
    const { remoteImagesUnavailable: _previous, ...rest } = current;
    configureContentHosting(
      available
        ? rest
        : { ...rest, remoteImagesUnavailable: { directOrigins: [...directOrigins] } },
    );
    return;
  }
  if ((proxy.unavailable === true) === !available) return;
  const { unavailable: _previous, ...rest } = proxy;
  configureContentHosting({
    ...current,
    imageProxy: available ? rest : { ...rest, unavailable: true },
  });
}

function sameOrigins(left: readonly string[] | undefined, right: readonly string[]): boolean {
  return left !== undefined && left.length === right.length && left.every((o, i) => o === right[i]);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useContentHosting(): ContentHostingConfig {
  return useSyncExternalStore(subscribe, contentHosting, contentHosting);
}

/**
 * The address to load an image from on this page: the image itself when it
 * is same-origin, inline (`data:`/`blob:`), relative, or from a direct
 * origin; otherwise the configured proxy, or `UNAVAILABLE_IMAGE_SRC` where
 * the deployment turned remote image fetching off.
 */
export function displayImageSrc(
  src: string,
  config: ContentHostingConfig = current,
  pageOrigin: string | undefined = typeof window === "undefined"
    ? undefined
    : window.location.origin,
): string {
  const proxy = config.imageProxy;
  const blocked = proxy ? null : (config.remoteImagesUnavailable ?? null);
  if ((!proxy && !blocked) || !src) return src;
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    // Relative: resolved against the page itself.
    return src;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return src;
  if (url.origin === pageOrigin) return src;
  if (!proxy) {
    // No proxy to upgrade through: the browser loads the address as given.
    return blocked?.directOrigins.includes(url.origin) ? src : UNAVAILABLE_IMAGE_SRC;
  }
  // Browsers upgrade http images on https pages; the proxy only fetches https.
  if (url.protocol === "http:") url.protocol = "https:";
  if (proxy.directOrigins.includes(url.origin)) return src;
  if (proxy.unavailable) return UNAVAILABLE_IMAGE_SRC;
  const separator = proxy.url.includes("?") ? "&" : "?";
  const ticket = proxy.ticket ? `&ticket=${encodeURIComponent(proxy.ticket)}` : "";
  return `${proxy.url}${separator}url=${encodeURIComponent(url.toString())}${ticket}`;
}

/** `displayImageSrc` for a component, following configuration changes. */
export function useDisplayImageSrc<T extends string | null | undefined>(src: T): T {
  const config = useContentHosting();
  if (typeof src !== "string") return src;
  return displayImageSrc(src, config) as T;
}
