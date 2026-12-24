/**
 * When each open relay desktop stream last received a frame, by stream url. The
 * stream belongs to the viewer component and the attach to the capabilities hook;
 * this is how the hook sees that the stream it attached is still running.
 */
const lastFrameAt = new Map<string, number>();

/** A running desktop sends several frames a second, also when nothing changes. */
const LIVE_WINDOW_MS = 20_000;

export function recordDesktopFrame(url: string): void {
  lastFrameAt.set(url, Date.now());
}

export function forgetDesktopStream(url: string): void {
  lastFrameAt.delete(url);
}

export function desktopStreamIsLive(url: string): boolean {
  const at = lastFrameAt.get(url);
  return at !== undefined && Date.now() - at < LIVE_WINDOW_MS;
}
