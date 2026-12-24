import { OpenGeniApiError } from "@opengeni/sdk";

/** The remembered browser or tab no longer exists. */
export function isGoneBrowserError(error: unknown): boolean {
  return error instanceof OpenGeniApiError && (error.status === 404 || error.status === 410);
}

/** The named tab no longer exists, while its browser does: the controller's
 * target_not_found, which the API publishes with the controller's message
 * (the error reads "API 404: browser target does not exist…"). */
export function isGoneBrowserTabError(error: unknown): boolean {
  return (
    error instanceof OpenGeniApiError &&
    error.status === 404 &&
    /(?:^|: )browser target does not exist\b/u.test(error.message)
  );
}

/** Either way a controller says a tab it was asked for does not exist: the
 * driver's "browser target does not exist…", or the controller's own check,
 * which names the tab ("browser target \"10\" does not exist…"). */
export function isMissingBrowserTabError(error: unknown): boolean {
  return (
    error instanceof OpenGeniApiError &&
    error.status === 404 &&
    /(?:^|: )browser target (?:"[^"]*" )?does not exist\b/u.test(error.message)
  );
}

/** What a computer call's 404 or 410 found gone: the computer itself (a 410,
 * or a 404 saying its session was not found or is not active) or else the
 * window it named, which the controller reports in many words ("computer
 * target … does not exist", "CUA window is no longer present"). */
export function goneComputerPart(error: unknown): "window" | "computer" {
  return error instanceof OpenGeniApiError &&
    error.status === 404 &&
    !/session (?:operation )?(?:not found|is not active)/iu.test(error.message)
    ? "window"
    : "computer";
}

/** The API refused the call before running it, possibly because its browser
 * is not running. */
export function isBrowserNotRunningError(error: unknown): boolean {
  return error instanceof OpenGeniApiError && error.status === 409 && !error.outcomeUnknown;
}

/** The named browser was removed because it had gone unused; the message says
 * when, and to open a new one. */
export function isRemovedUnusedBrowserError(error: unknown): boolean {
  return (
    error instanceof OpenGeniApiError &&
    error.status === 409 &&
    /BrowserSession is not active: .* because it had gone unused\b/u.test(error.message)
  );
}
