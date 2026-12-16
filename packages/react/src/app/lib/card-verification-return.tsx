// The card verification return the app opened with. A leaf with no imports:
// the web app reads the address at launch, before anything else loads.

/** `CARD_VERIFICATION_RETURN_QUERY.outcome` (@opengeni/contracts), kept literal here. */
export const CARD_RETURN_OUTCOME_KEY = "cardVerification";

/** The card return in the address the app opened with, until the page reads it. */
let launchCardReturn: URLSearchParams | null = null;

/**
 * Remember a card verification return from the address the app opened with,
 * before a route rewrites the address: a return to `/billing` is redirected to
 * the organization's Billing page, which drops the keys. The page that
 * confirms the card reads it once it mounts.
 */
export function rememberCardVerificationReturn(search: string): void {
  const query = new URLSearchParams(search);
  launchCardReturn = query.has(CARD_RETURN_OUTCOME_KEY) ? query : null;
}

/** The remembered launch return, if it hasn't been confirmed yet. */
export function rememberedCardVerificationReturn(): URLSearchParams | null {
  return launchCardReturn;
}

/** Forget the launch return once a page has handled it. */
export function forgetCardVerificationReturn(): void {
  launchCardReturn = null;
}
