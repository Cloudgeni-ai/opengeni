import { BROWSER_LOCATOR_WAIT_MS } from "@opengeni/contracts";
import { InteractionDefiniteDriverError } from "@opengeni/interaction";
import { CdpProtocolError } from "../cdp";
import type { OwnedManagedBrowserProcess } from "../runner/types";
import type { BrowserCdpConnection, MainFrame, PageFrameTree } from "./types";

export const TARGET_CLOSE_SETTLE_TIMEOUT_MS = 2_000;

export const FRAME_CAPTURE_TIMEOUT_MS = 2_000;

// Still captures share the target/input queue. Bound the whole read phase so
// a renderer that stops producing pixels cannot hold it for successive CDP deadlines.
export const SCREENSHOT_CAPTURE_TIMEOUT_MS = 10_000;

export const UNDRAWN_SURFACE_TIMED_OUT =
  "browser screenshot timed out: Chrome had not drawn this tab yet; retry shortly, or read it with browser_observe.";

export const FRAME_CAPTURE_FAILURE_LIMIT = 3;

/** How long an action's locator waits for its element to appear or enable. */
export const LOCATOR_WAIT_MS = BROWSER_LOCATOR_WAIT_MS;

/** Recent main-frame loaders remembered per tab, to recognize a navigation's
 * commit even after a later document (a client redirect) replaced it. */
export const COMMITTED_LOADER_HISTORY = 16;

export const MAX_FRAME_TREES = 512;

/** How long checking whether a tab whose page did not answer before answers
 * now waits, while a dialog only the person sees may hold it: a page that
 * answers at all does so in well under this. */
export const UNANSWERED_PROBE_TIMEOUT_MS = 1_000;

export function boundedTextField(value: unknown, maxLength: number): string | null {
  return typeof value === "string" ? value.slice(0, maxLength) : null;
}

export function boundedUrlField(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return value.slice(0, 16_384);
}

/** Chrome's answer to a Runtime call on a page that has no JavaScript context
 * at that moment: one between documents, or one whose document was replaced
 * while the call ran. */
export function missingExecutionContext(error: unknown): boolean {
  return (
    error instanceof CdpProtocolError &&
    /(cannot find (default )?(execution )?context|execution context was destroyed)/iu.test(
      error.message,
    )
  );
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function numberField(value: Record<string, unknown>, key: string): number | null {
  const candidate = value[key];
  return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : null;
}

export function finiteScale(value: number): number {
  if (!Number.isFinite(value) || value <= 0 || value > 100) {
    throw new Error("browser frame has an invalid scale");
  }
  return value;
}

export function flattenFrameTree(root: PageFrameTree): MainFrame[] {
  const frames: MainFrame[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.shift()!;
    frames.push(current.frame);
    pending.unshift(...current.childFrames);
  }
  return frames;
}

export async function assertOwnedCdpProcess(
  connection: BrowserCdpConnection,
  process: OwnedManagedBrowserProcess,
) {
  if ((await ownedCdpProcessId(connection)) !== process.pid)
    throw new Error("CDP endpoint does not identify the exact owned browser process");
}

export async function ownedCdpProcessId(connection: BrowserCdpConnection): Promise<number> {
  const result = await connection.send<{ processInfo?: unknown }>(
    "SystemInfo.getProcessInfo",
    {},
    { timeoutMs: 2_000 },
  );
  if (!Array.isArray(result.processInfo))
    throw new Error("owned browser CDP process identity is unavailable");
  const browsers = result.processInfo.filter(
    (value: unknown): value is { type: string; id: number } =>
      typeof value === "object" &&
      value !== null &&
      (value as { type?: unknown }).type === "browser",
  );
  const pid = browsers[0]?.id;
  if (
    browsers.length !== 1 ||
    !Number.isSafeInteger(pid) ||
    pid === undefined ||
    pid < 2 ||
    pid > 2_147_483_647
  ) {
    throw new Error("CDP endpoint does not identify the exact owned browser process");
  }
  return pid;
}

/** The tab's attachment ended, or another replaced it, while an operation on
 * it was queued or under way: Chrome ends it when another extension adds a
 * frame to the page, and its detach can arrive between two commands of one
 * read. */
export class AttachmentChangedError extends InteractionDefiniteDriverError {
  constructor() {
    super("target_stale", "Browser tab attachment changed");
    this.name = "AttachmentChangedError";
  }
}

/** The page committed a new document after an action found its element and
 * before its first input event: nothing was sent to either document. */
export class DocumentMovedBeforeInputError extends InteractionDefiniteDriverError {
  constructor(message: string) {
    super("document_stale", message);
    this.name = "DocumentMovedBeforeInputError";
  }
}

/** The server never answered and the tab stopped loading: unlike a slow
 * page, nothing will appear in it later. */
export class NavigationNotAnsweredError extends InteractionDefiniteDriverError {
  constructor(timeoutMs: number) {
    super(
      "timeout",
      `browser could not load the requested URL: its server did not respond within ${Math.round(
        timeoutMs / 1_000,
      )} seconds`,
      true,
    );
    this.name = "NavigationNotAnsweredError";
    this.failureReason = "destination_not_answered";
  }
}
