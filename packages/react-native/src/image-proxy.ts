/* ----------------------------------------------------------------------------
   The API's image proxy for the native app. The app signs in with a bearer
   token, which an image request cannot carry, so third-party images (a
   connector's upstream logo, a service's site icon) load through the API's
   image proxy with a short-lived ticket, as the Excel add-in does. The ticket
   is only ever put into image proxy URLs, never logged or sent elsewhere.
   -------------------------------------------------------------------------- */
import {
  configureContentHosting,
  contentHosting,
  useContentHosting,
} from "@opengeni/react/app/lib/content-hosting";
import { useEffect } from "react";

/** Image proxy tickets last 12 hours; renew well before. */
export const IMAGE_PROXY_TICKET_REFRESH_MS = 60 * 60 * 1000;
const IMAGE_PROXY_TICKET_TIMEOUT_MS = 10_000;

type TicketFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

function apiRoot(baseUrl: string): string | null {
  return /^https:\/\/[^/?#]+/iu.test(baseUrl) ? baseUrl.replace(/\/+$/u, "") : null;
}

function originOf(url: string): string | null {
  return /^(https?:\/\/[^/?#]+)/iu.exec(url)?.[1]?.toLowerCase() ?? null;
}

function withoutImageProxy(): void {
  const { imageProxy: _previous, ...rest } = contentHosting();
  if (_previous !== undefined) configureContentHosting(rest);
}

/**
 * Keeps the signed-in account's image proxy ticket current while mounted.
 * Until a ticket arrives (or with no token, or `enabled` false where the
 * deployment turned remote images off), no proxy is configured and logos that
 * need one show their letters.
 */
export function useNativeImageProxy({
  baseUrl,
  token,
  enabled = true,
  fetchImpl,
}: {
  /** The API's base URL (an `https://` address). */
  baseUrl: string;
  token: string | null | undefined;
  enabled?: boolean | undefined;
  /** Test seam; defaults to the global fetch. */
  fetchImpl?: TicketFetch | undefined;
}): void {
  useEffect(() => {
    const root = apiRoot(baseUrl);
    if (!root || !token || !enabled) return;
    const origin = originOf(root)!;
    const request = fetchImpl ?? (globalThis.fetch as unknown as TicketFetch);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: AbortController | undefined;
    const refresh = async () => {
      const abort = new AbortController();
      pending = abort;
      const deadline = setTimeout(() => abort.abort(), IMAGE_PROXY_TICKET_TIMEOUT_MS);
      try {
        const response = await request(`${root}/v1/image-proxy/ticket`, {
          headers: { authorization: `Bearer ${token}` },
          signal: abort.signal,
        });
        const body = response.ok ? ((await response.json()) as { ticket?: unknown } | null) : null;
        if (!stopped && typeof body?.ticket === "string" && body.ticket)
          configureContentHosting({
            ...contentHosting(),
            imageProxy: {
              url: `${root}/v1/image-proxy`,
              directOrigins: [origin],
              ticket: body.ticket,
            },
          });
      } catch {
        // Third-party images stay letters until the next try.
      } finally {
        clearTimeout(deadline);
      }
      if (!stopped) timer = setTimeout(() => void refresh(), IMAGE_PROXY_TICKET_REFRESH_MS);
    };
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
      pending?.abort();
      withoutImageProxy();
    };
  }, [baseUrl, token, enabled, fetchImpl]);
}

/**
 * Where the app may load an image from: inline marks and the API itself
 * directly; an `https` image elsewhere only through the image proxy with a
 * ticket. Null when it may not be loaded, so the caller shows its fallback.
 */
export function nativeImageSource(
  src: string | null | undefined,
  apiOrigin: string | null,
  proxy: NativeImageProxy | null = currentImageProxy(),
): string | null {
  if (!src) return null;
  if (src.startsWith("data:image/")) return src;
  const origin = originOf(src);
  if (!origin) return null;
  if (apiOrigin !== null && origin === apiOrigin.toLowerCase()) return src;
  if (!proxy?.ticket || proxy.unavailable) return null;
  if (proxy.directOrigins.some((direct) => direct.toLowerCase() === origin)) return src;
  // The proxy fetches only https; an http image is asked for over https.
  const upstream = src.replace(/^http:/iu, "https:");
  const separator = proxy.url.includes("?") ? "&" : "?";
  return `${proxy.url}${separator}url=${encodeURIComponent(upstream)}&ticket=${encodeURIComponent(proxy.ticket)}`;
}

/** The configured image proxy, as `nativeImageSource` reads it. */
export type NativeImageProxy = NonNullable<ReturnType<typeof contentHosting>["imageProxy"]>;

function currentImageProxy(): NativeImageProxy | null {
  return contentHosting().imageProxy ?? null;
}

/** The image proxy now, following changes: views pass it to their logo lookup. */
export function useNativeImageProxyState(): NativeImageProxy | null {
  return useContentHosting().imageProxy ?? null;
}
