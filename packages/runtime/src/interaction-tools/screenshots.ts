import type {
  AttemptToolResult as AttemptToolResultValue,
  ComputerTarget,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { type BrowserFrame, OpenGeniApiError } from "@opengeni/sdk";
import { BROWSER_TOOL_IMAGE_MAX_BYTES } from "./schemas/browser-pages";

/** The screen computer_open includes a screenshot of: the one this computer
 * works in, else the focused one, else the one showing the focused window;
 * with no screen, the window it works in, else the focused one. */
export function openedScreenshotTarget(
  targets: readonly ComputerTarget[],
  { screenOnly = false }: { screenOnly?: boolean } = {},
): ComputerTarget | undefined {
  const screens = targets.filter((target) => target.kind === "screen");
  const windows = targets.filter((target) => target.kind === "window");
  const focusedWindow = windows.find((target) => target.focused)?.bounds;
  const centre = focusedWindow && {
    x: focusedWindow.x + focusedWindow.width / 2,
    y: focusedWindow.y + focusedWindow.height / 2,
  };
  const shownScreen =
    screens.find((screen) => screen.current) ??
    screens.find((screen) => screen.focused) ??
    (centre &&
      screens.find(
        ({ bounds }) =>
          bounds !== null &&
          centre.x >= bounds.x &&
          centre.x < bounds.x + bounds.width &&
          centre.y >= bounds.y &&
          centre.y < bounds.y + bounds.height,
      )) ??
    screens[0];
  if (shownScreen || screenOnly) return shownScreen;
  return (
    windows.find((window) => window.current) ??
    windows.find((window) => window.focused) ??
    windows[0]
  );
}

export function screenshotFailureReason(error: unknown): string {
  const message = errorMessage(error);
  return message.replace(/\s+/gu, " ").trim().slice(0, 300) || "unknown error";
}

/** Failed requests a reading names; browser_debug lists the rest. */
export const BROWSER_FAILED_REQUESTS_LISTED = 3;

export const NO_BROWSER_DIAGNOSTICS = {
  consoleErrorCount: 0,
  failedRequestCount: 0,
  downloadCount: 0,
  pageErrorCount: 0,
};

export const BROWSER_DIALOG_NO_SCREENSHOT =
  "No screenshot: a JavaScript dialog is open in this tab. Handle it first with browser_act action {type:'handle_dialog'}.";

/**
 * Whether a screenshot shows the document a result's page outline describes.
 * The outline and the image are read one after the other, so a page that
 * commits a new document in between would pair one page's elements with
 * another page's picture. Without an outline there is nothing to contradict.
 */
export function screenshotShowsObservedDocument(
  observation:
    | { target: { targetGeneration: string; documentGeneration: string | null } }
    | null
    | undefined,
  frame: BrowserFrame,
): boolean {
  if (!observation) return true;
  return (
    observation.target.targetGeneration === frame.targetGeneration &&
    (observation.target.documentGeneration === null ||
      observation.target.documentGeneration === frame.documentGeneration)
  );
}

export const BROWSER_ACT_SCREENSHOT_NEWER_DOCUMENT =
  "The action ran, but the tab moved on to another page after this outline was read, so its screenshot is left out: it would show a different page from the outline. Observe the tab to see the page it shows now.";

export const BROWSER_OPEN_SCREENSHOT_NEWER_DOCUMENT =
  "The browser opened, but the tab moved on to another page after this outline was read, so its screenshot is left out: it would show a different page from the outline. Observe the tab to see the page it shows now.";

export function browserToolImageContent(
  data: Uint8Array,
  mimeType: string,
): AttemptToolResultValue["content"][number] {
  if (data.byteLength > BROWSER_TOOL_IMAGE_MAX_BYTES) {
    throw new OpenGeniApiError(
      413,
      "Browser screenshot exceeds the Code Mode image limit; capture the viewport or lower JPEG quality.",
      { code: "browser_screenshot_too_large", retryable: false },
    );
  }
  return { type: "image", data: Buffer.from(data).toString("base64"), mimeType };
}
