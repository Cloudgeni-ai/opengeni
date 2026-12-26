import { SettingRow } from "../../ui/setting-row";
import { useCardVerificationStatus, type CardVerificationClient } from "../lib/card-verification";
import { AddCardButton } from "./add-card-button";

/**
 * Billing's card verification row (docs/signup-abuse-protection.md, "Card
 * verification"): shown while a Free organization still needs a card its
 * owner verified, and to an owner whose card from another organization covers
 * only their own work here. A card saved under Payment details, in Stripe's portal, is
 * not a verified card, so the action that verifies one sits beside it.
 */
export function CardVerificationRow(props: { client: CardVerificationClient; accountId: string }) {
  const { client, accountId } = props;
  // Shared with the row's own button. Unknown (unread, or a read that never
  // answered with a status): say nothing here; a refused sandbox still asks
  // for the card.
  const { status } = useCardVerificationStatus(client, accountId);
  if (!status || status.accountId !== accountId || status.verified) return null;
  const ownCardMissing = !status.required && status.ownCardMissing && status.canVerify;
  if (!status.required && !ownCardMissing) return null;
  return (
    <SettingRow
      label="Verify your card"
      description={
        ownCardMissing
          ? "The card you verified in another organization covers only your own work here. Other members' work needs one verified here. You won't be charged."
          : "The Free plan needs a verified card for sandboxes and Free credit. You won't be charged. A card saved under Payment details doesn't count."
      }
      controlWidth="auto"
      control={<AddCardButton client={client} accountId={accountId} variant="outline" />}
    />
  );
}
