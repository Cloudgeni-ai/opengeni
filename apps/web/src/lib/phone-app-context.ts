// Kept from when only the iOS app was marked, so tabs already open stay marked.
const storageKey = "opengeni:ios-app-context";
const phoneApp = (value: string | null) =>
  value === "ios" || value === "android" ? value : undefined;

/** The phone app this address was opened from, when it says so itself. */
export function phoneAppClient(search: string): "ios" | "android" | undefined {
  return phoneApp(new URLSearchParams(search).get("client"));
}

/** Presentation only. Read at entry, before the router cleans route-specific search. */
export function readPhoneAppContext(browser: {
  location: Pick<Location, "pathname" | "search">;
  sessionStorage: Pick<Storage, "getItem" | "setItem">;
}): boolean {
  const { pathname, search } = browser.location;
  const params = new URLSearchParams(search);
  const marked =
    phoneAppClient(search) !== undefined ||
    ((pathname === "/native-sign-in" || pathname === "/native-sign-in/") &&
      phoneApp(params.get("platform")) !== undefined);
  try {
    if (marked) browser.sessionStorage.setItem(storageKey, "1");
    return marked || browser.sessionStorage.getItem(storageKey) === "1";
  } catch {
    // Storage can be blocked. Honor the explicit marker for this document anyway.
    return marked;
  }
}
