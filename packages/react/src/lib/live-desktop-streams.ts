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

/** How long until the stream counts as silent unless a frame arrives; 0 when it does. */
export function desktopStreamSilentInMs(url: string): number {
  const at = lastFrameAt.get(url);
  return at === undefined ? 0 : Math.max(0, at + LIVE_WINDOW_MS - Date.now());
}
