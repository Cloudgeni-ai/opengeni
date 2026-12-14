import type { BillingCardVerificationStatus } from "@opengeni/contracts";
import { OpenGeniApiError, type ChatClient, type SendMessageInput } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { CheckIcon, CreditCardIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { userErrorText } from "../../../ui/api-error";
import { Button } from "../../../ui/button";
import {
  CARD_VERIFIED_EVENT,
  cardVerifiedFromChat,
  finishCardContinue,
  holdCardContinue,
  pendingCardContinue,
  type CardVerificationClient,
} from "../../lib/card-verification";
import { AddCardButton } from "../add-card-button";
import type { ChatSendContext } from "../capabilities/session-github-repositories";

// One row continues a chat: with several refused steps on the page, the
// others stay as they are.
const continuingRows = new Map<string, symbol>();

/** What the person's chat sends once their card is verified. */
export const CARD_ADDED_MESSAGE = "I added a card. Please continue.";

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

  // Raised each time this page hears a card was verified, so the row looks
  // again for its own checkout's return even when its status did not change.
  const [heard, setHeard] = useState(0);
  // This chat's own checkout returned verified: that is the card being there,
  // whatever the status read below answers, or even if it fails.
  const [verifiedHere, setVerifiedHere] = useState(() => cardVerifiedFromChat(sessionId));
  useEffect(() => {
    if (!client || !accountId) return;
    // Only the newest read counts: one started before the card was confirmed
    // may answer after the one started by the confirmation.
    let newest = 0;
    let active = true;
    const load = () => {
      const read = ++newest;
      client
        .getBillingCardVerification({ accountId })
        .then((next) => {
          if (active && read === newest) setStatus(next);
        })
        .catch(() => {
          // Unknown: the button below still asks, and setup explains a refusal.
        });
    };
    const verified = () => {
      setHeard((count) => count + 1);
      if (cardVerifiedFromChat(sessionId)) setVerifiedHere(true);
      load();
    };
    load();
    window.addEventListener(CARD_VERIFIED_EVENT, verified);
    return () => {
      active = false;
      window.removeEventListener(CARD_VERIFIED_EVENT, verified);
    };
  }, [client, accountId, sessionId]);

  // The one message this row sends, kept whole (here and across a reload)
  // until the server takes it: a retry after an unclear failure repeats the
  // same request, so the server never takes it twice.
  const request = useRef<SendMessageInput | null>(null);
  const eventId = useRef<string | null>(null);
  const [row] = useState(() => Symbol("card-required-row"));
  useEffect(
    () => () => {
      if (continuingRows.get(sessionId) === row) continuingRows.delete(sessionId);
    },
    [sessionId, row],
  );
  const sending = useRef(false);
  const sendContinue = useCallback(async () => {
    if (!client || sending.current) return;
    const attempt = (eventId.current ??= crypto.randomUUID());
    const chat = sendContext?.() ?? { blocked: null, awaitingHuman: false, extras: {} };
    if (chat.blocked) {
      holdCardContinue(sessionId, attempt, request.current);
      setSendError(chat.blocked);
      setContinuing("offer");
      return;
    }
    request.current ??= { text: CARD_ADDED_MESSAGE, ...chat.extras, clientEventId: attempt };
    holdCardContinue(sessionId, attempt, request.current);
    sending.current = true;
    setContinuing("sending");
    setSendError(null);
    try {
      await client.sendMessage(workspaceId, sessionId, request.current);
      finishCardContinue(sessionId, attempt);
      setContinuing("sent");
    } catch (failure) {
      // A definite refusal took nothing, so the next try carries what a Send
      // would carry then, under the same id. An unclear failure repeats the
      // request as it was sent.
      if (failure instanceof OpenGeniApiError && !failure.outcomeUnknown) {
        request.current = null;
        holdCardContinue(sessionId, attempt, null);
      }
      setSendError(userErrorText(failure, "Try again."));
      setContinuing("offer");
    } finally {
      sending.current = false;
    }
  }, [client, sendContext, sessionId, workspaceId]);

  const verified = verifiedHere || status?.verified === true;
  const done = verified || (status !== null && !status.required);
  useEffect(() => {
    // Only a verified card continues the chat, and only after the checkout
    // this chat started returned verified.
    if (!verified || !canMessage) return;
    const pending = pendingCardContinue(sessionId);
    if (!pending) return;
    const continuingRow = continuingRows.get(sessionId) ?? row;
    if (continuingRow !== row) return;
    continuingRows.set(sessionId, row);
    eventId.current = pending.attempt;
    if (pending.tried) {
      // A message was already tried (before a reload, or a moment ago): offer
      // Continue with that same request rather than sending by itself again.
      request.current ??= (pending.request as SendMessageInput | null) ?? null;
      setContinuing((current) => (current === "idle" ? "offer" : current));
      return;
    }
    // A chat waiting on the person's answer is not replaced by this message.
    if (sendContext?.().awaitingHuman) {
      holdCardContinue(sessionId, pending.attempt, null);
      setContinuing("offer");
      return;
    }
    void sendContinue();
  }, [verified, heard, canMessage, sessionId, sendContext, sendContinue, row]);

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
                continues={{ sessionId, by: "message" }}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
