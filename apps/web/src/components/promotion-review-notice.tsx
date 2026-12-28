import { lazy, Suspense, useEffect } from "react";
import {
  useCardVerificationStatus,
  type CardVerificationClient,
} from "@opengeni/react/app/lib/card-verification";
import { notifyCreditBalanceChanged } from "@opengeni/react/app/lib/credit-balance-events";
import { Notice } from "@opengeni/react/ui/notice";
import type { BillingSummary } from "@opengeni/react/app/types";

// The rail loads this notice for everyone; the button only when it is needed.
const AddCardButton = lazy(() =>
  import("@opengeni/react/app/components/add-card-button").then((module) => ({
    default: module.AddCardButton,
  })),
);

type PromotionDecision = NonNullable<BillingSummary["balance"]>["promotionDecision"];

/** Public funding status only: never include private review evidence in the browser or email. */
export function PromotionReviewNotice({
  decision,
  accountId,
  supportEmail,
  banner = false,
  client,
}: {
  decision: PromotionDecision;
  accountId: string;
  supportEmail?: string | undefined;
  banner?: boolean;
  /** Reads whether the organization's card can lift the hold; without it the notice points to support. */
  client?: CardVerificationClient | null | undefined;
}) {
  // Only a hold that asks for verification reads the card status.
  const { status: card } = useCardVerificationStatus(
    decision === "verification_required" ? client : null,
    accountId,
  );
  const cardVerified = card?.verified === true;
  useEffect(() => {
    // The card may have been added in another tab: read the funding status
    // again before saying that it did not help.
    if (cardVerified) notifyCreditBalanceChanged(accountId);
  }, [accountId, cardVerified]);
  if (!decision || decision === "eligible") return null;
  const review = decision === "held" || decision === "denied";
  const denied = decision === "denied";
  const restriction = denied ? "agent restriction" : "Free credit restriction";
  // An automatic hold the owner's own card lifts (docs/signup-abuse-protection.md,
  // "Clearing a hold with a card"). It never says which check matched.
  const needsCard = !review && card?.required === true && !cardVerified;
  const addsCard = needsCard && card.canVerify;
  const href = supportEmail
    ? `mailto:${supportEmail}?subject=${encodeURIComponent(`Request review of ${restriction}`)}&body=${encodeURIComponent(`Please review the ${restriction} for my organization.\n\nOrganization reference: ${accountId}\n\nWhy I believe this may be a mistake:\n`)}`
    : null;
  return (
    <Notice
      tone="waiting"
      title={
        denied
          ? "Agents restricted · Review available"
          : review
            ? "Free credit restricted · Review available"
            : needsCard
              ? "Verify a card to use Free credit"
              : "Free credit needs verification"
      }
      layout={banner ? "banner" : undefined}
      actionLayout="responsive"
      live="polite"
      className={banner ? "shrink-0" : undefined}
      action={
        addsCard || href ? (
          <span className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {addsCard ? (
              <Suspense fallback={null}>
                <AddCardButton client={client} accountId={accountId} variant="outline" />
              </Suspense>
            ) : null}
            {href ? (
              <a
                href={href}
                className="inline-flex min-h-8 items-center text-sm font-medium og-link pointer-coarse:min-h-11"
              >
                Request review
              </a>
            ) : null}
          </span>
        ) : undefined
      }
    >
      {denied
        ? "This organization can't run agents after a review. This may be a mistake; you can request a review. You can still sign in and view your account."
        : needsCard
          ? `Free credit is on hold because this signup needs one more check. ${
              card.canVerify
                ? "Add your own credit or debit card to lift it."
                : "Ask the organization owner to add their credit or debit card to lift it."
            } Enter the number of the physical card: Apple Pay, Google Pay and Link don't lift the hold. Nothing is charged, and purchased credit isn't affected. A person or card can use Free credit in one organization.`
          : !review && cardVerified
            ? "The card is verified, but it didn't lift the hold on Free credit. The card or its owner may already have used Free credit in another organization, or this hold needs a review. You can buy credit, or request a review."
            : `${
                review
                  ? "Free credit is restricted because repeated claims are suspected. This may be a mistake; you can request a review."
                  : "Free credit is on hold until verification is complete. Contact support to request a review."
              } This review applies to Free credit; purchased credit is not part of the hold. You can still sign in and view your account.`}
      {!href ? " Ask your deployment administrator how to contact support." : null}
    </Notice>
  );
}
