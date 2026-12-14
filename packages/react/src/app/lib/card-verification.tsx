import type { ChatClient } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import {
  CARD_VERIFICATION_RETURN_QUERY,
  cardVerificationConfirmationSettled,
  SANDBOX_CARD_REQUIRED_CODE,
} from "@opengeni/contracts";

import { apiErrorFacts } from "../../ui/api-error";

// Card verification (docs/signup-abuse-protection.md, "Card verification"):
// a Free organization's owner adds a card through Stripe Checkout (no
// charge). Checkout returns to the page it started from, which confirms the
// card and continues what was refused.

export { SANDBOX_CARD_REQUIRED_CODE };
// The launch return lives in its own leaf, which the web app loads first.
export {
  forgetCardVerificationReturn,
  rememberCardVerificationReturn,
  rememberedCardVerificationReturn,
} from "./card-verification-return";

export type CardVerificationClient = Pick<
  ChatClient<OpenGeniBrowserClient>,
  | "getBillingCardVerification"
  | "createBillingCardVerificationSession"
  | "confirmBillingCardVerification"
>;

/**
 * Raised (on `window`) when a surface is refused for a missing card; the
 * session's box attach (hooks/use-session-capabilities.ts) raises it.
 */
export const CARD_REQUIRED_EVENT = "opengeni:card-required";
/** Raised (on `window`) once a card is verified on return from checkout. */
export const CARD_VERIFIED_EVENT = "opengeni:card-verified";
export type CardRequiredDetail = {
  workspaceId: string;
  accountId: string | null;
  /** The chat that was refused, which continues once the card is added from here. */
  sessionId?: string | null | undefined;
};

export const CARD_RETURN_QUERY = CARD_VERIFICATION_RETURN_QUERY;

export function cardVerificationReturnUrl(
  href: string,
  accountId: string,
  outcome: "success" | "cancelled",
  attempt?: string,
): string {
  const url = new URL(href);
  url.hash = "";
  for (const key of Object.values(CARD_RETURN_QUERY)) url.searchParams.delete(key);
  url.searchParams.set(CARD_RETURN_QUERY.outcome, outcome);
  url.searchParams.set(CARD_RETURN_QUERY.account, accountId);
  if (attempt) url.searchParams.set(CARD_RETURN_QUERY.attempt, attempt);
  // Appended raw: URL encoding would turn Stripe's placeholder into %7B…%7D.
  return outcome === "success"
    ? `${url.toString()}&${CARD_RETURN_QUERY.session}={CHECKOUT_SESSION_ID}`
    : url.toString();
}

/**
 * Opens Stripe Checkout for the card in this tab. `continueSessionId` names
 * the chat that asked for the card: that chat continues by itself once this
 * very checkout returns verified (see `takeCardContinue`). Any other start
 * forgets an earlier chat's wish, so only the latest press can continue one.
 */
export async function startCardVerification(
  client: CardVerificationClient,
  accountId: string,
  options: { continueSessionId?: string | undefined } = {},
): Promise<void> {
  const href = window.location.href;
  const attempt = crypto.randomUUID();
  writeCardContinue(
    options.continueSessionId
      ? { sessionId: options.continueSessionId, attempt, at: Date.now(), confirmed: false }
      : null,
  );
  try {
    const { url } = await client.createBillingCardVerificationSession({
      accountId,
      idempotencyKey: attempt,
      successUrl: cardVerificationReturnUrl(href, accountId, "success", attempt),
      cancelUrl: cardVerificationReturnUrl(href, accountId, "cancelled", attempt),
    });
    window.location.assign(url);
  } catch (error) {
    // Nothing was started, so nothing continues.
    settleCardContinue(attempt, false);
    throw error;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export type CardVerificationReturn =
  | { outcome: "success"; accountId: string; checkoutSessionId: string; attempt: string | null }
  | { outcome: "cancelled"; attempt: string | null };

export function readCardVerificationReturn(query: URLSearchParams): CardVerificationReturn | null {
  const outcome = query.get(CARD_RETURN_QUERY.outcome);
  const named = query.get(CARD_RETURN_QUERY.attempt);
  const attempt = named && UUID.test(named) ? named : null;
  if (outcome === "cancelled") return { outcome, attempt };
  if (outcome !== "success") return null;
  const accountId = query.get(CARD_RETURN_QUERY.account);
  const checkoutSessionId = query.get(CARD_RETURN_QUERY.session);
  if (!accountId || !checkoutSessionId || !/^cs_[A-Za-z0-9_]{1,250}$/u.test(checkoutSessionId)) {
    return null;
  }
  return { outcome, accountId, checkoutSessionId, attempt };
}

// The chat that continues once its own card checkout returns verified. One
// press at a time: `attempt` is that press, and only its confirmed return
// lets the chat continue. Any later press replaces it.
const CONTINUE_KEY = "opengeni:card-continue";
const CONTINUE_FRESH_MS = 30 * 60_000;
type CardContinue = { sessionId: string; attempt: string; at: number; confirmed: boolean };

function readCardContinue(): CardContinue | null {
  try {
    const stored = JSON.parse(
      window.sessionStorage.getItem(CONTINUE_KEY) ?? "null",
    ) as Partial<CardContinue> | null;
    if (
      !stored ||
      typeof stored.sessionId !== "string" ||
      typeof stored.attempt !== "string" ||
      typeof stored.at !== "number"
    ) {
      return null;
    }
    return {
      sessionId: stored.sessionId,
      attempt: stored.attempt,
      at: stored.at,
      confirmed: stored.confirmed === true,
    };
  } catch {
    return null;
  }
}

function writeCardContinue(value: CardContinue | null): void {
  try {
    if (value) window.sessionStorage.setItem(CONTINUE_KEY, JSON.stringify(value));
    else window.sessionStorage.removeItem(CONTINUE_KEY);
  } catch {
    // Storage may be unavailable; the chat then continues by hand.
  }
}

/**
 * This chat's own checkout, once it returned verified and while nobody acted
 * on it. It lapses half an hour after it was verified, so an old checkout
 * never surprises a chat much later.
 */
function confirmedCardContinue(sessionId: string): CardContinue | null {
  const pending = readCardContinue();
  if (!pending || pending.sessionId !== sessionId || !pending.confirmed) return null;
  if (Date.now() - pending.at < CONTINUE_FRESH_MS) return pending;
  writeCardContinue(null);
  return null;
}

// A message a chat's row already offered or tried, kept apart from the
// checkout marker under its own chat and press. No other checkout touches
// it and it does not lapse: only the server taking that message clears it.
const HELD_PREFIX = "opengeni:card-continue-held:";

function heldCardContinue(sessionId: string): { attempt: string; request: unknown } | null {
  try {
    const prefix = `${HELD_PREFIX}${sessionId}:`;
    for (let index = 0; index < window.sessionStorage.length; index += 1) {
      const key = window.sessionStorage.key(index);
      if (!key?.startsWith(prefix)) continue;
      const stored = JSON.parse(window.sessionStorage.getItem(key) ?? "null") as {
        request?: unknown;
      } | null;
      return { attempt: key.slice(prefix.length), request: stored?.request ?? null };
    }
  } catch {
    // Unreadable: nothing is held.
  }
  return null;
}

/**
 * Record how a card checkout ended. A verified return lets the chat that
 * started that very checkout continue; a cancelled, refused or failed one
 * forgets it. A return for any other press changes nothing.
 */
export function settleCardContinue(attempt: string | null, verified: boolean): void {
  const pending = readCardContinue();
  if (!pending || pending.attempt !== attempt) return;
  // Fresh from now: a confirmation that needed retries still continues its chat.
  writeCardContinue(verified ? { ...pending, confirmed: true, at: Date.now() } : null);
}

/**
 * The press whose verified return lets this chat continue, once (and forgets
 * it): for a continuation that needs nothing kept, the failed turn's Retry.
 * Null when this chat's own checkout has not returned verified, or its row
 * already started continuing.
 */
export function takeCardContinue(sessionId: string): string | null {
  if (heldCardContinue(sessionId)) return null;
  const pending = confirmedCardContinue(sessionId);
  if (!pending) return null;
  writeCardContinue(null);
  return pending.attempt;
}

/**
 * What the chat's row continues with: the press, whether a message was
 * already offered or tried, and that message when its outcome is unknown. A
 * tried one comes first and stays until `finishCardContinue`. Null when this
 * chat's own checkout has not returned verified.
 */
export function pendingCardContinue(
  sessionId: string,
): { attempt: string; tried: boolean; request: unknown } | null {
  const held = heldCardContinue(sessionId);
  if (held) return { ...held, tried: true };
  const pending = confirmedCardContinue(sessionId);
  return pending ? { attempt: pending.attempt, tried: false, request: null } : null;
}

/**
 * The row offered or started continuing under this press: keep the request
 * it sends (null: build it again) until `finishCardContinue`.
 */
export function holdCardContinue(sessionId: string, attempt: string, request: unknown): void {
  try {
    let stored: string;
    try {
      stored = JSON.stringify({ request: request ?? null });
    } catch {
      // A request that cannot be kept is built again on the next try.
      stored = JSON.stringify({ request: null });
    }
    window.sessionStorage.setItem(`${HELD_PREFIX}${sessionId}:${attempt}`, stored);
  } catch {
    // Storage may be unavailable; the chat then continues by hand.
  }
  // The checkout has done its part.
  if (readCardContinue()?.attempt === attempt) writeCardContinue(null);
}

/** The server took the row's message for this press: nothing is left to continue. */
export function finishCardContinue(sessionId: string, attempt: string): void {
  try {
    window.sessionStorage.removeItem(`${HELD_PREFIX}${sessionId}:${attempt}`);
  } catch {
    // Nothing was kept.
  }
  // A second checkout from the same chat has nothing more to continue.
  if (readCardContinue()?.sessionId === sessionId) writeCardContinue(null);
}

// A checkout that returned as added and whose confirmation has no definite
// answer yet (the request never arrived, or the server failed). Kept so a
// retry, or the next page load, confirms that same checkout.
const CONFIRM_KEY = "opengeni:card-confirm";
const CONFIRM_FRESH_MS = 24 * 60 * 60_000;
export type CardConfirmation = {
  accountId: string;
  checkoutSessionId: string;
  attempt: string | null;
};

/** Keep a returned checkout until its confirmation gets a definite answer. */
export function holdCardConfirmation(returned: CardConfirmation): void {
  try {
    window.sessionStorage.setItem(
      CONFIRM_KEY,
      JSON.stringify({
        accountId: returned.accountId,
        checkoutSessionId: returned.checkoutSessionId,
        attempt: returned.attempt,
        at: Date.now(),
      }),
    );
  } catch {
    // Storage may be unavailable; the confirmation is then tried once.
  }
}

/** The returned checkout still waiting for a definite confirmation, if any. */
export function heldCardConfirmation(): CardConfirmation | null {
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(CONFIRM_KEY) ?? "null") as
      | (Partial<CardConfirmation> & { at?: unknown })
      | null;
    if (
      !stored ||
      typeof stored.accountId !== "string" ||
      typeof stored.checkoutSessionId !== "string" ||
      typeof stored.at !== "number"
    ) {
      return null;
    }
    // Stripe keeps a checkout for a day; an older one confirms nothing.
    if (Date.now() - stored.at >= CONFIRM_FRESH_MS) {
      window.sessionStorage.removeItem(CONFIRM_KEY);
      return null;
    }
    return {
      accountId: stored.accountId,
      checkoutSessionId: stored.checkoutSessionId,
      attempt: typeof stored.attempt === "string" ? stored.attempt : null,
    };
  } catch {
    return null;
  }
}

/**
 * Whether a failed confirmation is the server's final word on that checkout
 * (a rejected card, a request it will not take). A request that never
 * arrived, a timeout, a rate limit or a server failure is not: the checkout
 * stays kept and is confirmed again.
 */
export function cardConfirmationRefused(error: unknown): boolean {
  return cardVerificationConfirmationSettled(apiErrorFacts(error).status);
}

/** That checkout's confirmation got a definite answer: nothing is left to retry. */
export function releaseCardConfirmation(checkoutSessionId: string): void {
  try {
    if (heldCardConfirmation()?.checkoutSessionId === checkoutSessionId) {
      window.sessionStorage.removeItem(CONFIRM_KEY);
    }
  } catch {
    // Nothing was kept.
  }
}

/** Tells the page a card was just verified, so what shows its status reads it again. */
export function noteCardVerified(): void {
  window.dispatchEvent(new Event(CARD_VERIFIED_EVENT));
}
