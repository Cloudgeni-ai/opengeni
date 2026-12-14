import { useEffect, useState } from "react";

import { SettingRow } from "../../ui/setting-row";
import { CARD_VERIFIED_EVENT, type CardVerificationClient } from "../lib/card-verification";
import { AddCardButton } from "./add-card-button";

/**
 * Billing's card verification row (docs/signup-abuse-protection.md, "Card
 * verification"): shown while a Free organization still needs a card its
 * owner verified. A card saved under Payment details, in Stripe's portal, is
 * not a verified card, so the action that verifies one sits beside it.
 */
export function CardVerificationRow(props: { client: CardVerificationClient; accountId: string }) {
  const { client, accountId } = props;
  const [needed, setNeeded] = useState<{ accountId: string; value: boolean } | null>(null);
  useEffect(() => {
    // Only the newest read counts: one started before the card was confirmed
    // may answer after the one started by the confirmation.
    let newest = 0;
    let active = true;
    const load = () => {
      const read = ++newest;
      const current = () => active && read === newest;
      client
        .getBillingCardVerification({ accountId })
        .then((status) => {
          if (current()) setNeeded({ accountId, value: status.required && !status.verified });
        })
        .catch(() => {
          // Unknown: say nothing here; a refused sandbox still asks for the card.
          if (current()) setNeeded({ accountId, value: false });
        });
    };
    load();
    // Checkout returned to this page and the card was confirmed.
    window.addEventListener(CARD_VERIFIED_EVENT, load);
    return () => {
      active = false;
      window.removeEventListener(CARD_VERIFIED_EVENT, load);
    };
  }, [client, accountId]);
  if (!needed?.value || needed.accountId !== accountId) return null;
  return (
    <SettingRow
      label="Verify your card"
      description="The Free plan needs a verified card for sandboxes and Free credit. You won't be charged. A card saved under Payment details doesn't count."
      controlWidth="auto"
      control={<AddCardButton client={client} accountId={accountId} variant="outline" />}
    />
  );
}
