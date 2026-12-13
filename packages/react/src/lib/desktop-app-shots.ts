/**
 * The desktop app's window captures (app-shots), shared by the parts of a
 * page that take them. The desktop bridge hands captures to one listener
 * only, so this module is that listener and passes each capture along an
 * ordered chain: a meeting being recorded takes the captures made during it,
 * and a host with chats (the Opengeni app) takes the rest. A host without
 * chats still gets its meeting's screenshots.
 */
import { getDesktopBridge, type DesktopAppShotResult } from "@opengeni/sdk/desktop-bridge";

/**
 * Handles a capture or passes it on with `next`, which returns false when no
 * later handler is mounted. Returns false when it couldn't take it after all
 * (a chat on a server without attachments), so whoever passed it can say so.
 */
export type DesktopAppShotHandler = (
  result: DesktopAppShotResult,
  next: (result: DesktopAppShotResult) => boolean,
) => boolean | void;

/** Where a handler sits in the chain: lower goes first. */
export const APP_SHOT_ORDER = {
  /** A meeting being recorded: captures taken during it. */
  meeting: 0,
  /** Chats: everything the meeting passes on. */
  chat: 10,
} as const;

type Registered = { order: number; handler: DesktopAppShotHandler };

let handlers: Registered[] = [];
let unsubscribe: (() => void) | null = null;

/** Run the handlers after `afterOrder` on a capture; false when none is mounted or none took it. */
export function passDesktopAppShot(result: DesktopAppShotResult, afterOrder = -1): boolean {
  const chain = handlers.filter((entry) => entry.order > afterOrder);
  const run = (index: number, current: DesktopAppShotResult): boolean => {
    const entry = chain[index];
    if (!entry) return false;
    return entry.handler(current, (passed) => run(index + 1, passed)) !== false;
  };
  return run(0, result);
}

/** Whether a handler after `afterOrder` is mounted, such as a chat to send a capture to. */
export function hasDesktopAppShotHandler(afterOrder: number): boolean {
  return handlers.some((entry) => entry.order > afterOrder);
}

/**
 * Take the desktop app's captures at `order` in the chain, while mounted.
 * Outside a desktop app with app-shots it does nothing.
 */
export function handleDesktopAppShots(order: number, handler: DesktopAppShotHandler): () => void {
  const appShots = getDesktopBridge()?.appShots;
  if (!appShots) return () => undefined;
  const entry: Registered = { order, handler };
  handlers = [...handlers, entry].sort((left, right) => left.order - right.order);
  unsubscribe ??= appShots.onCapture((result) => void passDesktopAppShot(result));
  return () => {
    handlers = handlers.filter((candidate) => candidate !== entry);
    if (handlers.length > 0) return;
    unsubscribe?.();
    unsubscribe = null;
  };
}

/** For tests: forget every handler and the bridge listener. */
export function resetDesktopAppShotHandlersForTest(): void {
  unsubscribe?.();
  unsubscribe = null;
  handlers = [];
}
