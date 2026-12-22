/**
 * How long one renewal holds a browser. The renewal pump (`index.ts`) runs
 * every `BROWSER_HOLD_RENEWAL_INTERVAL_MS`, well inside it, so a held browser
 * stays held across a missed pass, and a browser whose session stopped is
 * released at most this long plus the normal idle time later.
 */
export const BROWSER_HOLD_RENEWAL_MS = 5 * 60_000;

/** How often the API renews the holds of the browsers agent sessions hold. */
export const BROWSER_HOLD_RENEWAL_INTERVAL_MS = 2 * 60_000;

/** What one renewal pass did. */
export type BrowserHoldRenewal = {
  /** Browsers agent sessions hold right now. */
  listed: number;
  /** Of those, the browsers whose controllers hold them. */
  held: number;
  /** The pass reached its limit, so less recently used held browsers may
   * have been left to their plain idle release. */
  capped: boolean;
};
