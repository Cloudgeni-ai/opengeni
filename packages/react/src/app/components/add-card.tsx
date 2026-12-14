import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { apiErrorFacts, userErrorText } from "../../ui/api-error";
import { useAppContext } from "../app-context";
import {
  CARD_REQUIRED_EVENT,
  CARD_RETURN_QUERY,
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
        continueSessionId={required.sessionId ?? undefined}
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
    const confirm = (returned: CardConfirmation) => {
      client
        .confirmBillingCardVerification({
          accountId: returned.accountId,
          checkoutSessionId: returned.checkoutSessionId,
        })
        .then((status) => {
          releaseCardConfirmation(returned.checkoutSessionId);
          // Before the event: the chat reads this when it hears the card is verified.
          settleCardContinue(returned.attempt, status.verified);
          if (!status.verified) return;
          toast.success("Card added");
          noteCardVerified();
        })
        .catch((error: unknown) => {
          if (cardConfirmationRefused(error)) {
            releaseCardConfirmation(returned.checkoutSessionId);
            settleCardContinue(returned.attempt, false);
            toast.error("Couldn't verify the card", { description: userErrorText(error) });
            return;
          }
          toast.error("Couldn't verify the card", {
            description: userErrorText(error),
            action: { label: "Try again", onClick: () => confirm(returned) },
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

/**
 * Whether the server answered a confirmation with a refusal that another try
 * cannot change. A request that never arrived, a timeout, a rate limit or a
 * server failure is not one.
 */
function cardConfirmationRefused(error: unknown): boolean {
  const { status } = apiErrorFacts(error);
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}
