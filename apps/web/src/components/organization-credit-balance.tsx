import { formatMoneyMicros } from "@opengeni/react/app/lib/format";
import { useShowPurchasePrompts } from "@opengeni/react/app/lib/purchase-presentation";
import type { CardVerificationClient } from "@opengeni/react/app/lib/card-verification";
import type { BillingSummary } from "@opengeni/react/app/types";
import { CreditScopeDetails } from "@/components/credits/credit-scope-details";
import { PromotionReviewNotice } from "@/components/promotion-review-notice";

// Hairlines between the balance rows, inset to the text like the card's own
// rows: the rows reach 8px past it so an expandable row's hover fills the edge.
const BALANCE_ROWS_CLASS =
  "-mx-2 [&>*+*]:relative [&>*+*]:before:absolute [&>*+*]:before:inset-x-2 [&>*+*]:before:top-0 [&>*+*]:before:h-px [&>*+*]:before:bg-border";

/** "Resets Nov 1", or "Resets monthly" without a known reset time. */
function resetsLabel(periodResetAt: string | null | undefined): string {
  if (!periodResetAt || !Number.isFinite(Date.parse(periodResetAt))) return "Resets monthly";
  return `Resets ${new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(
    new Date(periodResetAt),
  )}`;
}

/**
 * The credit balance, as rows of the Billing "Credits" card: plan credit and
 * credits apart, or one large total with a line on what it means.
 */
export function OrganizationCreditBalance({
  billing,
  canReadBilling,
  hasAccount,
  loading,
  hasError,
  showPlanCredit = false,
  supportEmail,
  client,
}: {
  billing: BillingSummary | null;
  canReadBilling: boolean;
  hasAccount: boolean;
  loading: boolean;
  /** The caller shows the failed read; without a balance this shows nothing. */
  hasError: boolean;
  /** Only true after the enabled subscription catalog has been read. */
  showPlanCredit?: boolean;
  supportEmail?: string | undefined;
  /** Lets the hold notice offer the card that lifts it. */
  client?: CardVerificationClient | undefined;
}) {
  const showPurchasePrompts = useShowPurchasePrompts();
  const balance = billing?.balance;
  const holdNotice =
    balance?.promotionDecision && balance.promotionDecision !== "eligible" ? (
      <div className="mt-2">
        {showPurchasePrompts ? (
          <PromotionReviewNotice
            decision={balance.promotionDecision}
            accountId={balance.accountId}
            supportEmail={supportEmail}
            client={client}
          />
        ) : null}
        {(balance.heldCreditMicros ?? 0) > 0 ? (
          <p className="mt-2 text-sm text-fg-muted">
            {formatMoneyMicros(balance.heldCreditMicros!, balance.currency)} of the balance is on
            hold.
          </p>
        ) : null}
      </div>
    ) : null;
  const isNegative = balance !== undefined && balance.balanceMicros < 0;
  const denied = !canReadBilling || !hasAccount;
  // The failed read is explained, with Try again, by the error beside this.
  if (!balance && hasError && !denied) return null;
  if (!balance) {
    return (
      <p role={loading ? "status" : undefined} className="py-4 text-sm leading-5 text-fg-muted">
        {denied
          ? "You don't have permission to view billing."
          : loading
            ? "Loading balance…"
            : "The balance isn't available on this deployment."}
      </p>
    );
  }
  // A period without a monthly grant shows no "$0.00 monthly plan credit" row.
  const plan = showPlanCredit && (balance.plan?.creditGrantedMicros ?? 0) > 0 ? balance.plan : null;
  const byokFee = balance.byokPlatformFeeMonthMicros ?? 0;
  // Amounts line up with the right edge of the rows; beside an expandable row
  // (its chevron at the far right) they line up with its amount instead.
  const expandable = Boolean(balance.promotionalCredits?.length);
  const rowClass = `flex min-h-16 items-center justify-between gap-4 py-3 pl-2 ${expandable ? "pr-8" : "pr-2"}`;
  // A charge, not a balance: set apart below the balances.
  const feeLine =
    byokFee > 0 ? (
      <div
        data-testid="byok-platform-fee"
        className={`mt-3 flex items-center justify-between gap-4 border-t border-border pt-3 ${expandable ? "pr-6" : ""}`}
      >
        <div className="min-w-0">
          <p className="text-sm text-fg-muted">Platform fee on your own API keys</p>
          <p className="mt-0.5 text-xs leading-[18px] text-fg-subtle">Charged this month</p>
        </div>
        <span className="shrink-0 text-sm text-fg-muted tabular-nums">
          {formatMoneyMicros(byokFee, balance.currency)}
        </span>
      </div>
    ) : null;
  if (balance.promotionalCredits?.length || plan) {
    // Credits: what API use spends, and app use beyond plan credit. Without a
    // plan row, plan credit stays in this row so the rows add up.
    const general = plan
      ? (balance.creditsMicros ??
        (balance.generalBalanceMicros ?? balance.balanceMicros) -
          (plan.creditScoped ? 0 : plan.creditRemainingMicros))
      : (balance.generalBalanceMicros ?? balance.balanceMicros);
    const scopedPlan = balance.promotionalCredits?.find((grant) => grant.planCredit);
    // With a plan, plan credit and credits pay for different use, so they
    // show as two balances without a blended total.
    return (
      <div className={plan ? "min-w-0" : "min-w-0 pt-4"}>
        {plan ? null : (
          <>
            <p className="text-2xl leading-8 font-semibold tracking-[-0.5px] text-fg tabular-nums">
              {formatMoneyMicros(balance.balanceMicros, balance.currency)}
            </p>
            <p className="mt-1 text-xs leading-[18px] text-fg-muted">Total balance</p>
          </>
        )}
        {holdNotice}
        <div
          data-slot="credit-balance-rows"
          className={plan ? BALANCE_ROWS_CLASS : `mt-4 ${BALANCE_ROWS_CLASS}`}
        >
          {plan && !scopedPlan ? (
            <div className={rowClass}>
              <div>
                <p className="text-sm font-medium text-fg">Plan credit</p>
                <p className="mt-0.5 text-xs text-fg-muted">
                  {plan.creditScoped
                    ? `For free-credit models in the app. ${resetsLabel(plan.periodResetAt)}.`
                    : `For app use. ${resetsLabel(plan.periodResetAt)}.`}
                </p>
              </div>
              <div className="shrink-0 text-right tabular-nums">
                <p className="text-sm font-medium text-fg">
                  {formatMoneyMicros(plan.creditRemainingMicros, balance.currency)}
                </p>
                <p className="mt-0.5 text-xs text-fg-muted">
                  of {formatMoneyMicros(plan.creditGrantedMicros, balance.currency)}
                </p>
              </div>
            </div>
          ) : null}
          {balance.promotionalCredits?.map((grant) => (
            <CreditScopeDetails
              key={grant.grantId}
              label={grant.planCredit ? "Plan credit" : grant.label}
              amount={formatMoneyMicros(grant.remainingMicros, balance.currency)}
              {...(grant.planCredit && plan
                ? {
                    amountDetail: `of ${formatMoneyMicros(plan.creditGrantedMicros, balance.currency)}`,
                  }
                : {})}
              eligibleModelIds={grant.eligibleModelIds}
              coversVoice={grant.coversVoice}
              description={
                grant.held
                  ? "On hold · Not available to spend"
                  : grant.planCredit
                    ? `For app use · ${resetsLabel(balance.plan?.periodResetAt)} · View models`
                    : undefined
              }
            />
          ))}
          <div className={rowClass}>
            <div className="min-w-0">
              <p className="text-sm font-medium text-fg">Credits</p>
              <p className="mt-0.5 text-xs leading-[18px] text-fg-muted">
                {general < 0
                  ? showPurchasePrompts
                    ? "Future purchases cover prior usage first."
                    : "Prior usage."
                  : general === 0 && balance.promotionalCredits?.length
                    ? "Other models need credits."
                    : plan
                      ? "For API use, and app use beyond plan credit."
                      : "For any model and platform usage."}
              </p>
            </div>
            <span className="shrink-0 text-sm font-medium text-fg tabular-nums">
              {formatMoneyMicros(general, balance.currency)}
            </span>
          </div>
        </div>
        {feeLine ? <div className="pb-3">{feeLine}</div> : null}
      </div>
    );
  }
  return (
    <div className="min-w-0 py-4">
      <p className="text-2xl leading-8 font-semibold tracking-[-0.5px] text-fg tabular-nums">
        {isNegative
          ? `${formatMoneyMicros(Math.abs(balance.balanceMicros), balance.currency)} in prior usage`
          : formatMoneyMicros(balance.balanceMicros, balance.currency)}
      </p>
      <p className="mt-1 text-xs leading-[18px] text-fg-muted">
        {isNegative
          ? showPurchasePrompts
            ? "Future credit purchases cover prior usage first. Your card is not charged automatically."
            : null
          : "Total balance"}
      </p>
      {holdNotice}
      {feeLine}
    </div>
  );
}
