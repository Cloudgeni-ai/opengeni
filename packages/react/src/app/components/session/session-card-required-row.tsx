import type { BillingCardVerificationStatus } from "@opengeni/contracts";
import type { ChatClient } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { CheckIcon, CreditCardIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { userErrorText } from "../../../ui/api-error";
import { Button } from "../../../ui/button";
import { CARD_VERIFIED_EVENT, type CardVerificationClient } from "../../lib/card-verification";
import { AddCardButton } from "../add-card-button";
import type { ChatSendContext } from "../capabilities/session-github-repositories";

/** What the person's chat sends once their card is verified. */
export const CARD_ADDED_MESSAGE = "I added a card. Please continue.";

const CONTINUE_KEY = "opengeni:card-continue-session";
const CONTINUE_FRESH_MS = 30 * 60_000;

/**
 * Remember, before leaving for the card page, that this chat continues once
 * the card is verified. Only the chat the person added the card from continues
 * by itself; a card verified from anywhere else leaves every chat as it is.
 */
export function rememberCardContinue(sessionId: string): void {
  try {
    window.sessionStorage.setItem(CONTINUE_KEY, JSON.stringify({ sessionId, at: Date.now() }));
  } catch {
    // Storage may be unavailable; the row then offers Continue by hand.
  }
}

/** True once for the chat the card was added from (and forgets it). */
export function takeCardContinue(sessionId: string): boolean {
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(CONTINUE_KEY) ?? "null") as {
      sessionId?: unknown;
      at?: unknown;
    } | null;
    if (!stored || stored.sessionId !== sessionId) return false;
    window.sessionStorage.removeItem(CONTINUE_KEY);
    return typeof stored.at === "number" && Date.now() - stored.at < CONTINUE_FRESH_MS;
  } catch {
    return false;
  }
}

type SendClient = Pick<ChatClient<OpenGeniBrowserClient>, "sendMessage">;

/**
 * The step a person takes when the agent could not start a sandbox or browser
 * for a missing verified card: Add a card, at the place it was refused. The
 * card is verified when they return from adding it, and the chat they added it
 * from then continues by itself.
 */
export function SessionCardRequiredRow(props: {
  client: (CardVerificationClient & SendClient) | null | undefined;
  accountId: string | null | undefined;
  workspaceId: string;
  sessionId: string;
  /** Whether this person may write in the chat. */
  canMessage: boolean;
  /** What a composer Send would carry now, so continuing follows the same rules. */
  sendContext?: (() => ChatSendContext) | undefined;
}) {
  const { client, accountId, workspaceId, sessionId, canMessage, sendContext } = props;
  const [status, setStatus] = useState<BillingCardVerificationStatus | null>(null);
  const [continuing, setContinuing] = useState<"idle" | "sending" | "sent" | "offer">("idle");
  const [sendError, setSendError] = useState<string | null>(null);

  useEffect(() => {
    if (!client || !accountId) return;
    let active = true;
    const load = () => {
      client
        .getBillingCardVerification({ accountId })
        .then((next) => {
          if (active) setStatus(next);
        })
        .catch(() => {
          // Unknown: the button below still asks, and setup explains a refusal.
        });
    };
    load();
    window.addEventListener(CARD_VERIFIED_EVENT, load);
    return () => {
      active = false;
      window.removeEventListener(CARD_VERIFIED_EVENT, load);
    };
  }, [client, accountId]);

  const sending = useRef(false);
  const sendContinue = useCallback(async () => {
    if (!client || sending.current) return;
    const chat = sendContext?.() ?? { blocked: null, awaitingHuman: false, extras: {} };
    if (chat.blocked) {
      setSendError(chat.blocked);
      setContinuing("offer");
      return;
    }
    sending.current = true;
    setContinuing("sending");
    setSendError(null);
    try {
      await client.sendMessage(workspaceId, sessionId, {
        text: CARD_ADDED_MESSAGE,
        ...chat.extras,
        clientEventId: crypto.randomUUID(),
      });
      setContinuing("sent");
    } catch (failure) {
      setSendError(userErrorText(failure, "Try again."));
      setContinuing("offer");
    } finally {
      sending.current = false;
    }
  }, [client, sendContext, sessionId, workspaceId]);

  const done = status !== null && (status.verified || !status.required);
  const verified = status?.verified === true;
  useEffect(() => {
    // Only a verified card continues the chat, only the chat it was added
    // from, and only once.
    if (!verified || !canMessage || !takeCardContinue(sessionId)) return;
    // A chat waiting on the person's answer is not replaced by this message.
    if (sendContext?.().awaitingHuman) {
      setContinuing("offer");
      return;
    }
    void sendContinue();
  }, [verified, canMessage, sessionId, sendContext, sendContinue]);

  return (
    <div
      className="flex items-start gap-2.5 rounded-og-md border border-og-status-waiting/35 bg-og-status-waiting/8 px-3.5 py-2.5 text-og-menu text-og-fg"
      role="status"
      data-og-card-required={done ? "done" : "needed"}
    >
      {done ? (
        <CheckIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-og-status-idle" />
      ) : (
        <CreditCardIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-og-status-waiting" />
      )}
      <div className="min-w-0 flex-1">
        {done ? (
          <>
            <p className="font-medium">{verified ? "Card added" : "A card is no longer needed"}</p>
            {continuing === "sending" ? (
              <p className="mt-0.5 text-og-fg-muted">Continuing…</p>
            ) : null}
            {sendError ? (
              <p className="mt-0.5 text-og-fg-muted">{`Couldn't continue. ${sendError}`}</p>
            ) : null}
            {continuing === "offer" && canMessage ? (
              <div className="mt-2">
                <Button type="button" size="sm" onClick={() => void sendContinue()}>
                  Continue
                </Button>
              </div>
            ) : null}
          </>
        ) : (
          <>
            <p className="font-medium">Add a card to continue</p>
            <p className="mt-0.5 text-og-fg-muted">
              Sandboxes and browsers on the Free plan need a verified card. You won't be charged.
            </p>
            <div className="mt-2">
              <AddCardButton
                client={client}
                accountId={accountId}
                onStart={() => rememberCardContinue(sessionId)}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
