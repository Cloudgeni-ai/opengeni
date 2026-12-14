import type { ChatClient } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { CARD_VERIFICATION_RETURN_QUERY, SANDBOX_CARD_REQUIRED_CODE } from "@opengeni/contracts";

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
      ? {
          sessionId: options.continueSessionId,
          attempt,
          at: Date.now(),
          confirmed: false,
          tried: false,
          request: null,
        }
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
// lets the chat continue. `tried` and `request` keep a message the chat's row
// sent until the server takes it, so a reload offers the same request again.
const CONTINUE_KEY = "opengeni:card-continue";
const CONTINUE_FRESH_MS = 30 * 60_000;
type CardContinue = {
  sessionId: string;
  attempt: string;
  at: number;
  confirmed: boolean;
  tried: boolean;
  request: unknown;
};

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
      tried: stored.tried === true,
      request: stored.request ?? null,
    };
  } catch {
    return null;
  }
}

function writeCardContinue(value: CardContinue | null): void {
  try {
    if (!value) return window.sessionStorage.removeItem(CONTINUE_KEY);
    let stored: string;
    try {
      stored = JSON.stringify(value);
    } catch {
      // A request that cannot be kept is built again on the next try.
      stored = JSON.stringify({ ...value, request: null });
    }
    window.sessionStorage.setItem(CONTINUE_KEY, stored);
  } catch {
    // Storage may be unavailable; the chat then continues by hand.
  }
}

/**
 * This chat's own checkout, once it returned verified. One nobody acted on
 * lapses half an hour after the press, so an old checkout never surprises a
 * chat much later. One whose message was already offered or tried stays, with
 * its request, until the server takes that message.
 */
function confirmedCardContinue(sessionId: string): CardContinue | null {
  const pending = readCardContinue();
  if (!pending || pending.sessionId !== sessionId || !pending.confirmed) return null;
  if (pending.tried || Date.now() - pending.at < CONTINUE_FRESH_MS) return pending;
  writeCardContinue(null);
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
  writeCardContinue(verified ? { ...pending, confirmed: true } : null);
}

/**
 * The press whose verified return lets this chat continue, once (and forgets
 * it): for a continuation that needs nothing kept, the failed turn's Retry.
 * Null when this chat's own checkout has not returned verified, or its row
 * already started continuing.
 */
export function takeCardContinue(sessionId: string): string | null {
  const pending = confirmedCardContinue(sessionId);
  if (!pending || pending.tried) return null;
  writeCardContinue(null);
  return pending.attempt;
}

/**
 * What the chat's row continues with, kept until `finishCardContinue`: the
 * press, whether a message was already tried, and that message when its
 * outcome is unknown. Null when this chat's own checkout has not returned
 * verified.
 */
export function pendingCardContinue(
  sessionId: string,
): { attempt: string; tried: boolean; request: unknown } | null {
  const pending = confirmedCardContinue(sessionId);
  return pending
    ? { attempt: pending.attempt, tried: pending.tried, request: pending.request }
    : null;
}

/** The row started continuing: keep the request it sends (null: build it again). */
export function holdCardContinue(sessionId: string, request: unknown): void {
  const pending = confirmedCardContinue(sessionId);
  if (pending) writeCardContinue({ ...pending, tried: true, request: request ?? null });
}

/** The server took the row's message: nothing is left to continue. */
export function finishCardContinue(sessionId: string): void {
  if (readCardContinue()?.sessionId === sessionId) writeCardContinue(null);
}

/** Tells the page a card was just verified, so what shows its status reads it again. */
export function noteCardVerified(): void {
  window.dispatchEvent(new Event(CARD_VERIFIED_EVENT));
}
