import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ChatClient } from "@opengeni/sdk";
import type { BillingPlanBalance, BillingSubscriptionCatalog } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { Field, TextInput } from "@opengeni/react/ui/field";
import { FormDialog } from "@opengeni/react/ui/form-dialog";
import { Notice } from "@opengeni/react/ui/notice";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { Section } from "@opengeni/react/ui/section";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { planCheckoutReturnUrl } from "@opengeni/react/app/lib/credit-checkout";
import {
  planDate,
  planSeats,
  subscriptionAction,
  type CatalogPlan,
  type PlanAction,
} from "@opengeni/react/app/lib/subscription-plans";
import { PlanCard, planPrice } from "@/components/plans/plan-card";

type Selection = { target: CatalogPlan; action: PlanAction; idempotencyKey: string };

/**
 * The current plan, then `afterSummary` (the balance on Billing), then the
 * plan comparison. Without a catalog or plan it renders only `unavailable` and
 * `afterSummary`, in the same places, so the balance keeps its state (a typed
 * promo code, an open row) when the catalog arrives or is retried.
 * Key this controller by the full organization admin identity.
 */
export function SubscriptionPlans({
  client,
  accountId,
  returnUrl,
  catalog,
  plan,
  canManage,
  onChanged,
  supportEmail,
  afterSummary,
  unavailable,
}: {
  client: ChatClient<OpenGeniBrowserClient>;
  accountId: string;
  returnUrl: string;
  catalog: BillingSubscriptionCatalog | null | undefined;
  plan: BillingPlanBalance | null | undefined;
  canManage: boolean;
  supportEmail?: string | null | undefined;
  onChanged: () => void;
  /** Sections between the current plan and the plan comparison. */
  afterSummary?: ReactNode | undefined;
  /** In the current plan's place while there is no catalog or plan (a failed read). */
  unavailable?: ReactNode | undefined;
}) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [promotionCode, setPromotionCode] = useState("");
  const live = useRef(false);
  const inFlight = useRef(false);
  // Keep retry identity even when a confirmation is closed and reopened.
  const attempts = useRef(new Map<string, string>());
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const current = plan ? catalog?.plans.find((item) => item.key === plan.key) : undefined;
  const reset = planDate(plan?.periodResetAt ?? null);
  const next = plan
    ? catalog?.plans.find(
        (item) =>
          subscriptionAction(plan, catalog.plans, item) ===
          (plan.key === "free" ? "checkout" : "upgrade"),
      )
    : undefined;

  function choose(target: CatalogPlan, action: PlanAction) {
    const key = `${action}:${target.key}`;
    const idempotencyKey = attempts.current.get(key) ?? crypto.randomUUID();
    attempts.current.set(key, idempotencyKey);
    setSelection({ target, action, idempotencyKey });
    setPromotionCode("");
    setError(null);
  }

  async function confirm() {
    if (!selection || !canManage || inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const request = {
      accountId,
      planKey: selection.target.key,
      idempotencyKey: selection.idempotencyKey,
    };
    try {
      if (selection.action === "checkout") {
        const code = promotionCode.trim();
        const result = await client.createSubscriptionCheckout({
          ...request,
          ...(code ? { promotionCode: code } : {}),
          // Back on Billing, the app confirms the plan once it is active.
          successUrl: planCheckoutReturnUrl(returnUrl, accountId, selection.target.key),
          cancelUrl: returnUrl,
        });
        if (live.current) window.location.assign(result.url);
      } else {
        const result =
          selection.action === "upgrade"
            ? await client.upgradeBillingSubscription(request)
            : selection.action === "downgrade"
              ? await client.changeBillingSubscription(request)
              : await client.cancelBillingSubscription({
                  accountId,
                  idempotencyKey: selection.idempotencyKey,
                });
        if (!live.current) return false;
        setNotice(
          selection.action === "upgrade"
            ? `Upgraded to ${selection.target.label}. Your new plan credit is available.`
            : `${selection.target.label} starts ${planDate(result.effectiveAt)}. Your current plan continues until then.`,
        );
        attempts.current.delete(`${selection.action}:${selection.target.key}`);
        setSelection(null);
        onChanged();
      }
    } catch (caught) {
      if (live.current) setError(userErrorText(caught));
    } finally {
      inFlight.current = false;
      if (live.current) setBusy(false);
    }
    return false;
  }

  async function portal() {
    if (!canManage || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await client.createSubscriptionPortalSession({ accountId, returnUrl });
      if (live.current) window.location.assign(result.url);
    } catch (caught) {
      if (live.current) setError(userErrorText(caught));
    } finally {
      inFlight.current = false;
      if (live.current) setBusy(false);
    }
  }

  // A subscriber kept on an older price sees what they pay, not today's price,
  // but only while the catalog was read for the plan shown (not before an
  // upgrade the balance already reflects).
  const subscribed =
    plan && catalog?.plan?.key === plan.key ? (catalog.subscribedMonthlyPriceMicros ?? null) : null;
  const price = subscribed ?? current?.monthlyPriceMicros ?? null;
  if (!catalog || !plan)
    return (
      <>
        {unavailable}
        {afterSummary}
      </>
    );
  return (
    <>
      <Section title="Your plan">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 py-4">
          <div className="min-w-0">
            <p className="text-base leading-6 font-semibold tracking-[-0.012em] text-fg">
              {plan.label}
            </p>
            <p className="mt-0.5 text-sm leading-5 text-fg-muted">
              {price !== null ? `${planPrice(price)} / month · ` : null}
              {planSeats(plan)}
            </p>
          </div>
          {canManage ? (
            <RowButton disabled={busy} onClick={() => void portal()}>
              Manage billing
            </RowButton>
          ) : null}
        </div>
        {plan.cancelAtPeriodEnd ? (
          <Notice title="Cancellation scheduled">
            Your paid plan ends{reset ? ` ${reset}` : " at the end of this period"}. You'll move to
            Free. Credits stay available.
          </Notice>
        ) : plan.status !== "active" ? (
          <Notice title="Your subscription needs attention">
            Manage billing to check your payment and subscription status.
          </Notice>
        ) : null}
        {notice ? (
          <Notice tone="success" live="polite">
            {notice}
          </Notice>
        ) : null}
        {error && !selection ? (
          <Notice tone="failed" live="assertive">
            {error}
          </Notice>
        ) : null}
      </Section>
      {afterSummary}
      <Section
        variant="open"
        title="Plans"
        description="Plan credit covers app use. API use spends credits and can't use connected subscriptions."
      >
        <div className="@container">
          <div className="grid grid-cols-1 gap-3 @lg:grid-cols-2 @3xl:grid-cols-4">
            {catalog.plans.map((item) => {
              const action = subscriptionAction(plan, catalog.plans, item);
              const selected = item.key === plan.key;
              const legacy =
                selected && subscribed !== null && subscribed !== item.monthlyPriceMicros;
              return (
                <PlanCard
                  key={item.key}
                  plan={item}
                  priceMicros={legacy ? subscribed : undefined}
                  current={selected}
                  note={
                    item.freeCredit
                      ? "For free-credit models. Eligible accounts only."
                      : legacy && item.monthlyPriceMicros !== null
                        ? `Your price. New subscribers pay ${planPrice(item.monthlyPriceMicros)} / month.`
                        : null
                  }
                  action={
                    selected ? null : item.key === "enterprise" ? (
                      supportEmail ? (
                        <RowButton asChild>
                          <a href={`mailto:${supportEmail}?subject=Enterprise%20plan`}>
                            Talk to us
                          </a>
                        </RowButton>
                      ) : (
                        <p className="text-xs leading-[18px] text-fg-muted">
                          Contact your deployment operator
                        </p>
                      )
                    ) : canManage && action ? (
                      <RowButton
                        variant={item.key === next?.key ? "default" : "outline"}
                        disabled={busy}
                        onClick={() => choose(item, action)}
                      >
                        {action === "checkout"
                          ? `Get ${item.label}`
                          : action === "upgrade"
                            ? `Upgrade to ${item.label}`
                            : action === "cancel"
                              ? "Cancel plan"
                              : `Downgrade to ${item.label}`}
                      </RowButton>
                    ) : (
                      <p className="text-xs leading-[18px] text-fg-muted">
                        {!canManage
                          ? "Ask an owner to change plans"
                          : plan.cancelAtPeriodEnd
                            ? "Cancellation scheduled"
                            : !item.selfService && item.key !== "free"
                              ? "Not available for checkout yet"
                              : "Manage billing to change plans"}
                      </p>
                    )
                  }
                />
              );
            })}
          </div>
        </div>
      </Section>
      {selection ? (
        <FormDialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) {
              setSelection(null);
              setError(null);
            }
          }}
          size="sm"
          title={
            selection.action === "cancel"
              ? "Cancel your paid plan?"
              : `${selection.action === "upgrade" ? "Upgrade" : selection.action === "downgrade" ? "Downgrade" : "Subscribe"} to ${selection.target.label}`
          }
          submitLabel={
            selection.action === "checkout"
              ? "Continue to checkout"
              : selection.action === "cancel"
                ? "Cancel at period end"
                : `${selection.action === "upgrade" ? "Upgrade" : "Downgrade"} to ${selection.target.label}`
          }
          pendingLabel="Confirming…"
          pending={busy}
          error={error}
          onSubmit={confirm}
        >
          <div className="space-y-3 text-sm leading-6 text-fg-muted">
            <p>
              {selection.action === "checkout"
                ? `Subscribe for ${planPrice(selection.target.monthlyPriceMicros ?? 0)} per month. Review taxes and payment details in Stripe.`
                : selection.action === "upgrade"
                  ? `Your upgrade takes effect immediately at ${planPrice(selection.target.monthlyPriceMicros ?? 0)} per month. Stripe prorates unused time on your current plan and charges the new period now; taxes may apply.`
                  : `Your current plan continues${reset ? ` until ${reset}` : " until the end of this period"}. ${selection.target.label} starts then.`}
            </p>
            {selection.action === "checkout" || selection.action === "upgrade" ? (
              <p>
                After payment, you'll receive {planPrice(selection.target.monthlyCreditMicros)} in
                fresh plan credit. Unused credit from your old plan is replaced, not added.
              </p>
            ) : (
              <p>
                Unused plan credit expires. Credits stay available.
                {selection.target.seatLimit !== null
                  ? ` ${selection.target.label} allows ${selection.target.seatLimit} seats; existing people keep access, but you can't add more while over the limit.`
                  : ""}
              </p>
            )}
            {selection.action === "checkout" ? (
              <Field label="Promo code" optional>
                <TextInput
                  value={promotionCode}
                  maxLength={64}
                  autoComplete="off"
                  disabled={busy}
                  onChange={(event) => {
                    setPromotionCode(event.target.value);
                    setError(null);
                  }}
                />
              </Field>
            ) : null}
          </div>
        </FormDialog>
      ) : null}
    </>
  );
}
