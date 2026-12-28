import { InteractionDefiniteDriverError } from "@opengeni/interaction";

const EXTENSION_RESTRICTED_SCHEMES = [
  "about:",
  "chrome:",
  "chrome-extension:",
  "devtools:",
  "edge:",
  "view-source:",
] as const;

/** Chrome's limit on which pages an extension may control, mirrored from the
 * extension's tab policy (a parity test keeps the two identical). Checking it
 * before a tab is created or navigated means a refused page never strands a
 * tab or takes the user's tab out of control. */
export function attachedChromePageRestriction(url: string): string | null {
  const lower = url.toLowerCase();
  if (EXTENSION_RESTRICTED_SCHEMES.some((scheme) => lower.startsWith(scheme))) {
    return "Chrome does not permit extensions to control this browser page";
  }
  if (
    lower.startsWith("https://chromewebstore.google.com/") ||
    lower.startsWith("https://chrome.google.com/webstore/")
  ) {
    return "Chrome does not permit extensions to control the Chrome Web Store";
  }
  return null;
}

export function restrictedPageError(reason: string): InteractionDefiniteDriverError {
  return new InteractionDefiniteDriverError(
    "unsupported",
    `${reason}; the connected browser cannot open it`,
  );
}

export const MAX_TAB_URL_LENGTH = 65_536;
