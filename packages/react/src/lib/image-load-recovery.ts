import { useCallback, useEffect, useRef, useState } from "react";
import { listenToPage } from "./page-listener";

/**
 * Images (agent icons, avatars, logos, attachment thumbnails) that fail to
 * load because their server is briefly unreachable, for example while
 * Opengeni's file storage restarts, load again by themselves once it is
 * back, without a page reload. A failed image shows its fallback and is
 * tried again after growing pauses that settle at a minute, and at once
 * when the page comes back into view, the connection returns or another
 * image recovers (a sign the server is back). A hidden page tries nothing.
 */
export const IMAGE_RECOVERY_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000];
/**
 * Timed tries before an image waits only for those signals: about half an
 * hour, enough for a host reboot, and never polling forever for an image
 * that is gone.
 */
export const MAX_TIMED_IMAGE_RECOVERIES = 30;

const wakers = new Set<() => void>();
let lastRecoveryWake = Number.NEGATIVE_INFINITY;
let detachListeners: (() => void) | null = null;

function pageHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function wakeAll() {
  for (const wake of [...wakers]) wake();
}

function syncListeners() {
  if (wakers.size > 0 && !detachListeners && typeof window !== "undefined") {
    const onVisible = () => {
      if (!pageHidden()) wakeAll();
    };
    const stopOnline = listenToPage(window, "online", wakeAll);
    const stopVisibility = listenToPage(document, "visibilitychange", onVisible);
    detachListeners = () => {
      stopOnline();
      stopVisibility();
    };
  } else if (wakers.size === 0 && detachListeners) {
    detachListeners();
    detachListeners = null;
  }
}

/**
 * An image loaded after failing: the server is likely back, so every other
 * waiting image tries now. At most once a second, so a page of recovering
 * images doesn't set each other off in a loop.
 */
export function imageLoadRecovered(now = Date.now()) {
  if (now - lastRecoveryWake < 1_000) return;
  lastRecoveryWake = now;
  queueMicrotask(wakeAll);
}

/**
 * Call `tryAgain` after growing pauses, and at once on the signals above,
 * until it resolves true. Returns a function that stops trying.
 */
export function retryImageUntilRecovered(
  tryAgain: () => Promise<boolean>,
  onRecovered: () => void,
): () => void {
  let timed = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let trying = false;
  let stopped = false;
  const stop = () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    wakers.delete(wake);
    syncListeners();
  };
  const schedule = () => {
    if (stopped || timed >= MAX_TIMED_IMAGE_RECOVERIES) return;
    const delay = IMAGE_RECOVERY_DELAYS_MS[Math.min(timed, IMAGE_RECOVERY_DELAYS_MS.length - 1)]!;
    timed += 1;
    timer = setTimeout(() => {
      timer = undefined;
      // A hidden page waits until it is shown again.
      if (!pageHidden()) void attempt();
    }, delay);
  };
  const attempt = async () => {
    if (stopped || trying) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    trying = true;
    let recovered = false;
    try {
      recovered = await tryAgain();
    } catch {
      recovered = false;
    }
    trying = false;
    if (stopped) return;
    if (recovered) {
      stop();
      onRecovered();
      imageLoadRecovered();
      return;
    }
    schedule();
  };
  const wake = () => void attempt();
  wakers.add(wake);
  syncListeners();
  schedule();
  return stop;
}

export type ImageProbeOptions = {
  referrerPolicy?: ReferrerPolicy | undefined;
  crossOrigin?: "anonymous" | "use-credentials" | undefined;
};

/** Load `src` the way the page's `<img>` does; true once it loads. */
export function loadsAsImage(src: string, options: ImageProbeOptions = {}): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof Image === "undefined") {
      resolve(false);
      return;
    }
    const image = new Image();
    if (options.referrerPolicy) image.referrerPolicy = options.referrerPolicy;
    if (options.crossOrigin) image.crossOrigin = options.crossOrigin;
    image.onload = () => resolve(true);
    image.onerror = () => resolve(false);
    image.src = src;
  });
}

// One probe per address, however many places show the same image.
const watches = new Map<string, { listeners: Set<() => void>; stop: () => void }>();

function watchImageSource(src: string, options: ImageProbeOptions, onRecovered: () => void) {
  const key = `${options.referrerPolicy ?? ""}\0${options.crossOrigin ?? ""}\0${src}`;
  let watch = watches.get(key);
  if (!watch) {
    const listeners = new Set<() => void>();
    const created = {
      listeners,
      stop: retryImageUntilRecovered(
        () => loadsAsImage(src, options),
        () => {
          if (watches.get(key) === created) watches.delete(key);
          for (const listener of [...listeners]) listener();
        },
      ),
    };
    watch = created;
    watches.set(key, watch);
  }
  const current = watch;
  current.listeners.add(onRecovered);
  return () => {
    current.listeners.delete(onRecovered);
    if (current.listeners.size === 0) {
      current.stop();
      if (watches.get(key) === current) watches.delete(key);
    }
  };
}

/** A page-local image (`data:`, `blob:`) that fails is broken, not unreachable. */
function recoverableSource(src: string): boolean {
  return !/^(?:data|blob):/i.test(src);
}

/**
 * For an `<img>` with its own fallback: `failed` while the current `src` has
 * failed and not loaded again since. Pass `onError` to the `<img>`; when the
 * address loads again, `failed` turns false and the image shows.
 */
export function useImageLoadRecovery(
  src: string | null | undefined,
  options: ImageProbeOptions = {},
): { failed: boolean; onError: () => void } {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const failed = typeof src === "string" && src !== "" && failedSrc === src;
  const onError = useCallback(() => {
    if (typeof src === "string" && src !== "") setFailedSrc(src);
  }, [src]);
  const { referrerPolicy, crossOrigin } = options;
  useEffect(() => {
    if (!failed || typeof src !== "string" || !recoverableSource(src)) return;
    return watchImageSource(src, { referrerPolicy, crossOrigin }, () =>
      setFailedSrc((current) => (current === src ? null : current)),
    );
  }, [failed, src, referrerPolicy, crossOrigin]);
  return { failed, onError };
}

/**
 * A failed image fetch (`fetch`, an API client) worth trying again: no answer
 * at all, a timeout, throttling or a server error. A refusal or a missing
 * image (4xx) is not.
 */
export function isTransientImageLoadError(error: unknown): boolean {
  const status =
    error && typeof error === "object" && "status" in error
      ? Number((error as { status?: unknown }).status)
      : Number.NaN;
  if (!Number.isFinite(status) || status === 0) return true;
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/**
 * For an image fetched by code rather than an `<img>`: while `failing`, calls
 * `retry` after growing pauses and on the same signals. `retry` should fetch
 * again without first clearing the failure, so the timer keeps its place;
 * the hook stops once `failing` turns false and tells other images then.
 */
export function useAutomaticImageRetry(failing: boolean, retry: () => void): void {
  const retryRef = useRef(retry);
  retryRef.current = retry;
  const wasFailing = useRef(false);
  useEffect(() => {
    if (!failing) {
      if (wasFailing.current) imageLoadRecovered();
      wasFailing.current = false;
      return;
    }
    wasFailing.current = true;
    return retryImageUntilRecovered(
      async () => {
        retryRef.current();
        return false;
      },
      () => {},
    );
  }, [failing]);
}
