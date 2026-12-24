import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { userErrorText } from "../../ui/api-error";
import { useAppContext } from "../app-context";
import {
  CARD_REQUIRED_EVENT,
  CARD_RETURN_QUERY,
  cardConfirmationRefused,
  forgetCardVerificationReturn,
  heldCardConfirmation,
  holdCardConfirmation,
  noteCardVerified,
  readCardVerificationReturn,
  releaseCardConfirmation,
  rememberedCardVerificationReturn,
  settleCardContinue,
  type CardConfirmation,
  type CardRequiredDetail,
} from "../lib/card-verification";
import { notifyCreditBalanceChanged } from "../lib/credit-balance-events";
import { usePage } from "../lib/navigation";
import { toast } from "../lib/toast";

// The dialog and its card glyph load only when a card is asked for, so they
// stay out of the eager bundle.
const CardRequiredDialog = lazy(() =>
  import("./add-card-dialog").then((module) => ({ default: module.CardRequiredDialog })),
);

/**
 * Mounted once beside the routes (with CreditRequiredGate): asks for a card
 * when a surface is refused for one, and confirms the card when checkout
 * returns to this page.
 */
export function CardRequiredGate() {
  const [required, setRequired] = useState<CardRequiredDetail | null>(null);
  // Each workspace asks once per page: a viewer refused again does not
  // reopen the dialog (the session's banner keeps Add a card).
  const asked = useRef(new Set<string>());
  const { workspaces, client } = useAppContext();
  useCardVerificationReturn();
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<CardRequiredDetail>).detail;
      if (!detail?.workspaceId || asked.current.has(detail.workspaceId)) return;
      asked.current.add(detail.workspaceId);
      setRequired(detail);
    };
    window.addEventListener(CARD_REQUIRED_EVENT, listener);
    return () => window.removeEventListener(CARD_REQUIRED_EVENT, listener);
  }, []);
  if (!required) return null;
  const accountId =
    required.accountId ??
    workspaces.find((workspace) => workspace.id === required.workspaceId)?.accountId ??
    null;
  return (
    <Suspense fallback={null}>
      <CardRequiredDialog
        client={client}
        accountId={accountId}
        // A refused viewer has no step in the chat to answer: a turn that
        // failed for the card is what continues, through its banner.
        continues={required.sessionId ? { sessionId: required.sessionId, by: "retry" } : undefined}
        onClose={() => setRequired(null)}
      />
    </Suspense>
  );
}

function useCardVerificationReturn(): void {
  const page = usePage();
  const client = useAppContext().client;
  // Read on the first render; when a route already rewrote the address (a
  // return to /billing is redirected), the return remembered at launch.
  const [query] = useState(() => {
    const current = page.readQuery();
    return current.has(CARD_RETURN_QUERY.outcome)
      ? current
      : (rememberedCardVerificationReturn() ?? current);
  });
  useEffect(() => {
    // Confirms one returned checkout. A definite answer (verified, not
    // verified, or refused) ends it. A request that never arrived or a server
    // failure decides nothing: the checkout stays kept, Try again confirms
    // that same one, and so does the next page load.
    const confirm = (returned: CardConfirmation, retrying = false) => {
      // One toast per checkout, replaced as its confirmation moves on, so
      // Try again is always there for the same checkout and never stacks.
      const id = `card-confirm:${returned.checkoutSessionId}`;
      // A retry keeps its toast up as a progress note: the answer replaces
      // it, instead of landing in a toast that is already on its way out.
      if (retrying) toast.loading("Verifying the card…", { id, ...NO_TOAST_EXTRAS });
      client
        .confirmBillingCardVerification({
          accountId: returned.accountId,
          checkoutSessionId: returned.checkoutSessionId,
        })
        .then((status) => {
          releaseCardConfirmation(returned.checkoutSessionId);
          // Before the event: the chat reads this when it hears the card is verified.
          settleCardContinue(returned.attempt, status.verified);
          if (!status.verified) {
            toast.dismiss(id);
            return;
          }
          toast.success("Card added", {
            id,
            ...NO_TOAST_EXTRAS,
            // No press on this page started it (an agent handed over the card
            // page, or a chat embedded elsewhere opened it in this browser):
            // the chat that asked is somewhere else and does not continue by
            // itself.
            ...(returned.attempt ? {} : { description: CARD_ADDED_ELSEWHERE }),
          });
          noteCardVerified();
          // The card may have released Free credit an automatic hold kept back.
          notifyCreditBalanceChanged(returned.accountId);
        })
        .catch((error: unknown) => {
          if (cardConfirmationRefused(error)) {
            releaseCardConfirmation(returned.checkoutSessionId);
            settleCardContinue(returned.attempt, false);
            toast.error("Couldn't verify the card", {
              id,
              ...NO_TOAST_EXTRAS,
              description: userErrorText(error),
            });
            return;
          }
          // Stays until it is answered or closed: the checkout is still
          // kept, and this is where it is confirmed again without a reload.
          toast.error("Couldn't verify the card", {
            id,
            duration: Number.POSITIVE_INFINITY,
            closeButton: true,
            description: userErrorText(error),
            action: {
              label: "Try again",
              onClick: (event) => {
                // Keep the toast: the retry reports in it.
                event.preventDefault();
                confirm(returned, true);
              },
            },
          });
        });
    };
    if (!query.has(CARD_RETURN_QUERY.outcome)) {
      // No return in this address: a checkout whose confirmation got no
      // definite answer before (a reload after a failure) is confirmed now.
      const held = heldCardConfirmation();
      if (held) confirm(held);
      return;
    }
    forgetCardVerificationReturn();
    const returned = readCardVerificationReturn(query);
    const current = page.readQuery();
    if (current.has(CARD_RETURN_QUERY.outcome)) {
      for (const key of Object.values(CARD_RETURN_QUERY)) current.delete(key);
      page.replaceQuery(current, { keepHistoryState: true });
    }
    if (returned?.outcome !== "success") {
      // Cancelled: the chat that asked for this card does not continue.
      if (returned) settleCardContinue(returned.attempt, false);
      return;
    }
    holdCardConfirmation(returned);
    confirm(returned);
    // Once per mount: the return is in the address the page opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

const CARD_ADDED_ELSEWHERE = "Go back to the chat you came from and send a message to continue.";

// A toast replaced under the same id keeps what the new one leaves out, so
// each replacement says that it has no description and no Try again, and
// that it closes by itself again like any other toast. Sonner's types leave
// `undefined` out of these, but it is how a replacement returns to the
// toaster's own defaults.
const NO_TOAST_EXTRAS = {
  description: undefined,
  action: undefined,
  duration: undefined,
  closeButton: undefined,
} as Record<never, never>;
