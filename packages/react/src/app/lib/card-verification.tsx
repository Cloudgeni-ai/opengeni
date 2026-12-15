import type { ChatClient } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import {
  type BillingCardVerificationStatus,
  CARD_VERIFICATION_RETURN_QUERY,
  cardVerificationConfirmationSettled,
  SANDBOX_CARD_REQUIRED_CODE,
} from "@opengeni/contracts";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import { apiErrorFacts } from "../../ui/api-error";
import type { PageHost } from "./navigation";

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
 * What a card checkout continues once it returns verified, and how. The
 * chat's refused step sends a message (`message`); a failed turn's banner
 * retries that turn (`retry`, bound to the failure when it is known). Only
 * the path that started the checkout continues it.
 */
export type CardContinueTarget =
  | { sessionId: string; by: "message" }
  | { sessionId: string; by: "retry"; failureEventId?: string | null | undefined };

// The latest Add a card press in this tab, from a chat or from Billing: only
// its checkout opens.
let latestCardSetup: string | null = null;

/**
 * Opens Stripe Checkout for the card in this tab. `continues` names the chat
 * that asked for the card and the way it continues by itself once this very
 * checkout returns verified. Any other start forgets an earlier chat's wish,
 * so only the latest press can continue one, and only the latest press opens
 * its checkout: resolves false, opening nothing, for a press a later one took
 * over while it waited. Resolves true when this tab is leaving for checkout.
 *
 * An embed opens checkout beside the page (`opensBeside`) and never sees it
 * return: that checkout ends on a page asking the person to go back, and
 * continues no chat. The embed reads the card status again when the person
 * comes back to it, and they continue by hand.
 */
export async function startCardVerification(
  client: CardVerificationClient,
  accountId: string,
  options: {
    continues?: CardContinueTarget | undefined;
    /**
     * The page the press was made on, as its part of the screen sees it: a
     * chat open beside another returns to its own address, and is told
     * before the tab leaves. The browser window when left out.
     */
    page?: Pick<PageHost, "href" | "assign" | "opensBeside"> | undefined;
    /** Where a checkout opened beside the page ends, in place of the page. */
    returnTo?: { success: string; cancelled: string } | undefined;
  } = {},
): Promise<boolean> {
  const page = options.page;
  const beside = page?.opensBeside === true;
  const href = page ? page.href() : window.location.href;
  const attempt = crypto.randomUUID();
  latestCardSetup = attempt;
  // A checkout opened beside the page returns somewhere this page cannot
  // see, so it is never kept as one that continues a chat.
  const continues = beside ? undefined : options.continues;
  writeCardContinue(
    continues
      ? {
          sessionId: continues.sessionId,
          attempt,
          at: Date.now(),
          confirmed: false,
          taken: false,
          by: continues.by,
          failureEventId: continues.by === "retry" ? (continues.failureEventId ?? null) : null,
        }
      : null,
  );
  try {
    const { url } = await client.createBillingCardVerificationSession({
      accountId,
      idempotencyKey: attempt,
      successUrl:
        options.returnTo?.success ?? cardVerificationReturnUrl(href, accountId, "success", attempt),
      cancelUrl:
        options.returnTo?.cancelled ??
        cardVerificationReturnUrl(href, accountId, "cancelled", attempt),
    });
    // A later press took over while this one waited: its checkout is the one
    // the tab opens, and the one whose return continues anything.
    if (latestCardSetup !== attempt) return false;
    if (!page) {
      window.location.assign(url);
      return true;
    }
    page.assign(url);
    // An embed opens checkout beside the page, which stays.
    return !beside;
  } catch (error) {
    if (latestCardSetup !== attempt) return false;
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
// lets the chat continue, by the path that started it (`by`). Any later
// press replaces it. `taken` says that path has started continuing; the
// record stays a while as the fact that this chat's card was verified.
const CONTINUE_KEY = "opengeni:card-continue";
const CONTINUE_FRESH_MS = 30 * 60_000;
type CardContinue = {
  sessionId: string;
  attempt: string;
  at: number;
  confirmed: boolean;
  taken: boolean;
  by: "message" | "retry";
  failureEventId: string | null;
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
      typeof stored.at !== "number" ||
      (stored.by !== "message" && stored.by !== "retry")
    ) {
      return null;
    }
    return {
      sessionId: stored.sessionId,
      attempt: stored.attempt,
      at: stored.at,
      confirmed: stored.confirmed === true,
      taken: stored.taken === true,
      by: stored.by,
      failureEventId: typeof stored.failureEventId === "string" ? stored.failureEventId : null,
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
 * This chat's own checkout, once it returned verified. It lapses half an
 * hour after it was verified, so an old checkout never surprises a chat much
 * later.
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
 * Whether a card checkout started from this chat returned verified a moment
 * ago, whichever path started it and whether or not it has continued yet:
 * the card is there, even when a status read fails.
 */
export function cardVerifiedFromChat(sessionId: string): boolean {
  return heldCardContinue(sessionId) !== null || confirmedCardContinue(sessionId) !== null;
}

/**
 * The press whose verified return retries this chat's failed turn, once: for
 * a checkout the failed turn's banner (or the dialog a refused viewer opened)
 * started. A checkout bound to a failure retries only that failure. Null when
 * no such checkout returned verified, or it was already taken.
 */
export function takeCardContinue(
  sessionId: string,
  failureEventId?: string | null | undefined,
): string | null {
  const pending = confirmedCardContinue(sessionId);
  if (!pending || pending.taken || pending.by !== "retry") return null;
  if (pending.failureEventId !== null && pending.failureEventId !== (failureEventId ?? null)) {
    return null;
  }
  writeCardContinue({ ...pending, taken: true });
  return pending.attempt;
}

/**
 * What the chat's row continues with, for a checkout a row started: the
 * press, whether a message was already offered or tried, and that message
 * when its outcome is unknown. A tried one comes first and stays until
 * `finishCardContinue`. Null when no such checkout returned verified.
 */
export function pendingCardContinue(
  sessionId: string,
): { attempt: string; tried: boolean; request: unknown } | null {
  const held = heldCardContinue(sessionId);
  if (held) return { ...held, tried: true };
  const pending = confirmedCardContinue(sessionId);
  return pending && !pending.taken && pending.by === "message"
    ? { attempt: pending.attempt, tried: false, request: null }
    : null;
}

/**
 * Whether this chat has had a continuation to act on since it was shown: a
 * verified return of its own Add a card, or a message kept from an earlier
 * try. Stays true once seen, so what continues the chat (loaded only then)
 * stays up until the chat is left.
 */
export function useCardContinueWanted(sessionId: string): boolean {
  const [wanted, setWanted] = useState(() => (pendingCardContinue(sessionId) ? sessionId : null));
  useEffect(() => {
    const look = () => {
      if (pendingCardContinue(sessionId)) setWanted(sessionId);
    };
    look();
    window.addEventListener(CARD_VERIFIED_EVENT, look);
    return () => window.removeEventListener(CARD_VERIFIED_EVENT, look);
  }, [sessionId]);
  return wanted === sessionId;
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
  const pending = readCardContinue();
  if (pending?.attempt === attempt) writeCardContinue({ ...pending, taken: true });
}

/** The server took the row's message for this press: nothing is left to continue. */
export function finishCardContinue(sessionId: string, attempt: string): void {
  try {
    window.sessionStorage.removeItem(`${HELD_PREFIX}${sessionId}:${attempt}`);
  } catch {
    // Nothing was kept.
  }
  // A second checkout a row started in the same chat has nothing more to send.
  const pending = readCardContinue();
  if (pending?.sessionId === sessionId && pending.by === "message") {
    writeCardContinue({ ...pending, taken: true });
  }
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

/** What an organization's card status last read as. */
export type CardVerificationStatusRead = {
  /** The newest status read; kept when a later read fails. */
  status: BillingCardVerificationStatus | null;
  /** Why the newest read failed, when it did. */
  error: unknown;
  /** Whether a read has answered at all, with a status or a failure. */
  settled: boolean;
};

const UNREAD_CARD_STATUS: CardVerificationStatusRead = {
  status: null,
  error: null,
  settled: false,
};

type CardStatusQuery = {
  client: Pick<CardVerificationClient, "getBillingCardVerification">;
  accountId: string;
  read: CardVerificationStatusRead;
  newest: number;
  /** Whether the newest read is still on its way. */
  reading: boolean;
  /** When the newest answer arrived. */
  answeredAt: number;
  listeners: Set<() => void>;
};

/** How long an answer is taken as current by something new that shows it. */
export const CARD_STATUS_FRESH_MS = 10_000;

// One status query per client and organization, shared by everything on the
// page that shows it (a chat can hold many refused steps, each with its row
// and button): one read when the first of them mounts, and one more each time
// the page hears a card was verified. A card can also be verified where this
// page does not hear of it (another tab), so an answer that is no longer
// fresh is read again, once, when something new shows it or the person comes
// back to the page. Kept only while something shows it.
const cardStatusQueries = new WeakMap<object, Map<string, CardStatusQuery>>();
const shownCardStatusQueries = new Set<CardStatusQuery>();

function readCardStatus(query: CardStatusQuery): void {
  // Only the newest read counts: one started before the card was confirmed
  // may answer after the one started by the confirmation.
  const read = ++query.newest;
  query.reading = true;
  const answer = (next: CardVerificationStatusRead) => {
    if (read !== query.newest) return;
    query.reading = false;
    query.answeredAt = Date.now();
    query.read = next;
    for (const listener of [...query.listeners]) listener();
  };
  query.client.getBillingCardVerification({ accountId: query.accountId }).then(
    (status) => answer({ status, error: null, settled: true }),
    (error: unknown) => answer({ status: query.read.status, error, settled: true }),
  );
}

function readShownCardStatuses(): void {
  for (const query of [...shownCardStatusQueries]) readCardStatus(query);
}

/** Reads again an answer that is no longer fresh, unless a read is on its way. */
function refreshCardStatus(query: CardStatusQuery): void {
  if (query.reading || Date.now() - query.answeredAt < CARD_STATUS_FRESH_MS) return;
  readCardStatus(query);
}

function refreshShownCardStatuses(): void {
  if (document.visibilityState === "hidden") return;
  for (const query of [...shownCardStatusQueries]) refreshCardStatus(query);
}

function watchCardStatuses(watch: boolean): void {
  const change = watch ? "addEventListener" : "removeEventListener";
  window[change](CARD_VERIFIED_EVENT, readShownCardStatuses);
  window[change]("focus", refreshShownCardStatuses);
  document[change]("visibilitychange", refreshShownCardStatuses);
}

/**
 * An organization's card status, read once for everything on the page that
 * shows it, again once whenever a card is verified, and again once when an
 * answer older than CARD_STATUS_FRESH_MS meets something new that shows it or
 * the person coming back to the page. Unread without a client or an
 * organization.
 */
export function useCardVerificationStatus(
  client: Pick<CardVerificationClient, "getBillingCardVerification"> | null | undefined,
  accountId: string | null | undefined,
): CardVerificationStatusRead {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!client || !accountId) return () => {};
      let queries = cardStatusQueries.get(client);
      if (!queries) cardStatusQueries.set(client, (queries = new Map()));
      let query = queries.get(accountId);
      if (!query) {
        query = {
          client,
          accountId,
          read: UNREAD_CARD_STATUS,
          newest: 0,
          reading: false,
          answeredAt: 0,
          listeners: new Set(),
        };
        queries.set(accountId, query);
      }
      const shown = query;
      shown.listeners.add(listener);
      if (shown.listeners.size === 1) {
        if (shownCardStatusQueries.size === 0) watchCardStatuses(true);
        shownCardStatusQueries.add(shown);
        readCardStatus(shown);
      } else {
        // Something new shows a status others already do (another chat was
        // opened beside this one): an old answer is read again, once for all
        // that mount together.
        refreshCardStatus(shown);
      }
      return () => {
        shown.listeners.delete(listener);
        if (shown.listeners.size > 0) return;
        // Nothing shows it any more: the next to show it reads it anew.
        shown.newest += 1;
        shownCardStatusQueries.delete(shown);
        if (cardStatusQueries.get(client)?.get(accountId) === shown) {
          cardStatusQueries.get(client)?.delete(accountId);
        }
        if (shownCardStatusQueries.size === 0) watchCardStatuses(false);
      };
    },
    [client, accountId],
  );
  const snapshot = useCallback(
    () =>
      (client && accountId ? cardStatusQueries.get(client)?.get(accountId)?.read : undefined) ??
      UNREAD_CARD_STATUS,
    [client, accountId],
  );
  return useSyncExternalStore(subscribe, snapshot, () => UNREAD_CARD_STATUS);
}
