import { CreditCardIcon, Loader2Icon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../ui/button";
import { isPermissionDenied, userErrorText } from "../../ui/api-error";
import {
  startCardVerification,
  useCardVerificationStatus,
  type CardContinueTarget,
  type CardVerificationClient,
} from "../lib/card-verification";
import { usePage } from "../lib/navigation";
import { toast } from "../lib/toast";

/**
 * Where a card checkout opened beside an embed ends: the small static page,
 * which asks the person to go back and continue there.
 */
export function cardCheckoutTabReturnUrl(origin: string, outcome: "success" | "cancelled"): string {
  return `${origin}/checkout-complete.html?checkout=${outcome === "success" ? "card" : outcome}`;
}

/** The one action for a missing card: Stripe Checkout in setup mode, no
 * charge. Only the organization's owner adds its card. */
export function AddCardButton(props: {
  client: CardVerificationClient | null | undefined;
  accountId: string | null | undefined;
  variant?: "default" | "outline";
  /** The chat that asked for the card, and how it continues once this checkout returns verified. */
  continues?: CardContinueTarget | undefined;
}) {
  const client = props.client;
  // The page as this part of the screen sees it: a chat open beside another
  // returns from checkout to its own address.
  const page = usePage();
  const [busy, setBusy] = useState(false);
  // Shared with everything else on the page that shows this organization's
  // card status. Refused for permission (a member without billing access):
  // only the owner adds the card. Any other failure is unknown: offer the
  // button; setup refuses a non-owner with a reason.
  const {
    status,
    error: unread,
    settled: known,
  } = useCardVerificationStatus(client, props.accountId);
  const canVerify = status ? status.canVerify : !isPermissionDenied(unread);
  if (!client || !props.accountId || (known && !canVerify)) {
    return <span className="text-sm text-fg-muted">Ask the organization owner to add a card.</span>;
  }
  const accountId = props.accountId;
  return (
    <Button
      type="button"
      size="sm"
      variant={props.variant ?? "default"}
      disabled={busy || !known}
      onClick={() => {
        setBusy(true);
        startCardVerification(client, accountId, {
          continues: props.continues,
          page,
          // An embed opens checkout in the person's browser and never sees
          // it return: it ends on a page that asks them to come back.
          returnTo: page.opensBeside
            ? {
                success: cardCheckoutTabReturnUrl(page.origin(), "success"),
                cancelled: cardCheckoutTabReturnUrl(page.origin(), "cancelled"),
              }
            : undefined,
        }).then(
          (opening) => {
            // A later press took over, or checkout opened beside the page:
            // this button is ready again.
            if (!opening) setBusy(false);
          },
          (error: unknown) => {
            setBusy(false);
            toast.error("Couldn't add a card", { description: userErrorText(error) });
          },
        );
      }}
    >
      {busy ? (
        <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
      ) : (
        <CreditCardIcon className="size-4" aria-hidden="true" />
      )}
      Add a card
    </Button>
  );
}
