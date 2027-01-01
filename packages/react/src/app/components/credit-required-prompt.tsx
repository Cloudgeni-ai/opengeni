import { useCreditExposure } from "../lib/use-analytics-exposure";
import type { ChatClient } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { Link, usePage } from "../lib/navigation";
import { CreditCardIcon, Loader2Icon, SparklesIcon } from "lucide-react";
import type { BillingCheckoutStatus, WorkspaceModelCatalogModel } from "@opengeni/sdk";
import { useEffect, useState } from "react";
import { toast } from "../lib/toast";

import { CouponRedeem } from "./credits/coupon-redeem";
import { CreditsCelebrationDialog } from "./credits/checkout-credits-celebration";

import { Button } from "../../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import { CreditAmountPicker } from "./credit-amount-picker";
import { Notice } from "../../ui/notice";
import { useAppContext } from "../app-context";
import { useSimplifiedInterface } from "../lib/simplified-interface";
import { useCreditBalance } from "./credits/use-credit-balance";
import { userErrorText } from "../../ui/api-error";
import { validTopupAmount } from "../lib/format";
import { creditRefusalStatus, isUpgradeRefusal } from "../../lib/format";
import { useOpenGeniText } from "../../messages/runtime";
import { analyticsAction } from "../../ui/analytics-actions";
import { checkoutPageReturnUrl, checkoutTabReturnUrl } from "../lib/credit-checkout";
import { subscriptionAction } from "../lib/subscription-plans";
import type { PaymentRefusalCode } from "../lib/model-access";
import { AddCardButton } from "./add-card-button";
import { StableLabel } from "./stable-label";
import { useShowPurchasePrompts } from "../lib/purchase-presentation";

const DEFAULT_TOPUP = "25.00";

type CreditRequiredPromptProps = {
  open: boolean;
  workspaceId: string;
  accountId: string | null;
  canBuyCredits: boolean;
  purpose?: "required" | "topup" | undefined;
  /** A refusal one action fixes (own-key fee, API use): no model choice applies. */
  refusalCode?: PaymentRefusalCode | null | undefined;
  onOpenChange: (open: boolean) => void;
  /**
   * Runs before this page leaves for checkout, such as saving the composer's
   * draft now instead of after its autosave pause, so paying keeps it.
   */
  beforeLeave?: (() => Promise<unknown>) | undefined;
};

export function CreditRequiredPrompt(props: CreditRequiredPromptProps) {
  return <CreditRequiredPromptView {...props} client={useAppContext().client} />;
}

export function CreditRequiredPromptView(
  props: CreditRequiredPromptProps & { client: ChatClient<OpenGeniBrowserClient> },
) {
  if (useShowPurchasePrompts()) return <PurchasePrompt {...props} />;
  return props.open && props.purpose !== "topup" ? <CreditRefusalDialog {...props} /> : null;
}

function CreditRefusalDialog({ refusalCode, onOpenChange }: CreditRequiredPromptProps) {
  const t = useOpenGeniText();
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Couldn’t start the request</DialogTitle>
          <DialogDescription>{creditRefusalStatus(t, refusalCode)}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PurchasePrompt({
  client,
  open,
  workspaceId,
  accountId,
  canBuyCredits,
  purpose = "required",
  refusalCode = null,
  onOpenChange,
  beforeLeave,
}: CreditRequiredPromptProps & { client: ChatClient<OpenGeniBrowserClient> }) {
  const page = usePage();
  const { simplified, productName } = useSimplifiedInterface();
  const [topupAmount, setTopupAmount] = useState(DEFAULT_TOPUP);
  const [busy, setBusy] = useState(false);
  // A redeemed coupon, celebrated in this dialog with its real amount.
  const [granted, setGranted] = useState<BillingCheckoutStatus | null>(null);
  useEffect(() => {
    if (!open) setGranted(null);
  }, [open]);
  const [stripeEnabled, setStripeEnabled] = useState(false);
  const [upgradeAccountId, setUpgradeAccountId] = useState<string | null>(null);
  const canUpgrade = open && canBuyCredits && accountId !== null && upgradeAccountId === accountId;
  // A Free organization without a verified card gets its Free credit once a
  // card is added (card verification gate).
  const [cardAccountId, setCardAccountId] = useState<string | null>(null);
  const offerCard =
    open && canBuyCredits && purpose === "required" && !refusalCode && cardAccountId === accountId;

  useEffect(() => {
    setUpgradeAccountId(null);
    if (!open || !accountId || !canBuyCredits) {
      setStripeEnabled(false);
      return;
    }
    let active = true;
    setStripeEnabled(false);
    setCardAccountId(null);
    void client
      .getBilling({ accountId })
      .then(async (billing) => {
        if (active) setStripeEnabled(billing.mode === "stripe");
        if (!active || billing.mode !== "stripe") return;
        // A brand-new organization may not be enrolled in Free yet; it
        // still needs its card for Free credit.
        void client
          .getBillingCardVerification?.({ accountId })
          .then((card) => {
            if (active && card.required && !card.verified && card.canVerify)
              setCardAccountId(accountId);
          })
          .catch(() => undefined);
        if (!billing.balance.plan) return;
        const catalog = await client.getBillingSubscriptionPlans({ accountId }).catch(() => null);
        if (
          active &&
          catalog?.plan &&
          catalog.plans.some((target) => {
            const action = subscriptionAction(billing.balance.plan!, catalog.plans, target);
            return action === "checkout" || action === "upgrade";
          })
        )
          setUpgradeAccountId(accountId);
      })
      .catch(() => {
        if (active) setStripeEnabled(false);
      });
    return () => {
      active = false;
    };
  }, [accountId, canBuyCredits, client, open]);

  async function buyCredits(): Promise<void> {
    if (!accountId || !validTopupAmount(topupAmount) || busy) return;
    setBusy(true);
    try {
      const session = await client.createBillingCheckout({
        amountUsd: Number(topupAmount),
        accountId,
        // Beside an embed, checkout ends on a page that asks to go back to it.
        // Otherwise it returns to this page (the chat, with its draft), which
        // confirms the credits.
        successUrl: page.opensBeside
          ? checkoutTabReturnUrl(page.origin(), "success")
          : checkoutPageReturnUrl(page.href(), accountId, "success"),
        cancelUrl: page.opensBeside
          ? checkoutTabReturnUrl(page.origin(), "cancelled")
          : checkoutPageReturnUrl(page.href(), accountId, "cancelled"),
      });
      // A failed save (a conflict, a dropped request) doesn't hold up checkout.
      if (!page.opensBeside) await beforeLeave?.().catch(() => undefined);
      page.assign(session.url);
      // The web app has left for checkout; an embed stays and can buy again.
      if (page.opensBeside) setBusy(false);
    } catch (error) {
      toast.error("Checkout failed", { description: userErrorText(error) });
      setBusy(false);
    }
  }

  if (granted) {
    return <CreditsCelebrationDialog status={granted} open={open} onOpenChange={onOpenChange} />;
  }

  if (isUpgradeRefusal(refusalCode)) {
    // On the Free plan, own keys and own subscriptions need a paid plan: one action.
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {refusalCode === "subscription_upgrade_required"
                ? "Upgrade to Pro to use your own subscription"
                : "Upgrade to Pro to use your own key"}
            </DialogTitle>
            <DialogDescription className={canBuyCredits ? "sr-only" : undefined}>
              {canBuyCredits
                ? "Upgrade to Pro on Billing."
                : "Ask an organization owner to upgrade to Pro."}
            </DialogDescription>
          </DialogHeader>
          {canBuyCredits ? (
            <DialogFooter>
              <Button asChild type="button">
                <Link
                  to="/workspaces/$workspaceId/organization"
                  params={{ workspaceId }}
                  search={{ section: "billing" }}
                  onClick={() => onOpenChange(false)}
                  {...analyticsAction("upgrade_plan")}
                >
                  Upgrade to Pro
                </Link>
              </Button>
            </DialogFooter>
          ) : null}
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {purpose === "topup"
              ? `Add ${productName} credits`
              : refusalCode === "byok_paid_credit_required"
                ? "Add credits to use your own key"
                : refusalCode === "api_credits_required"
                  ? "API usage uses credits, not your plan credit"
                  : `Add ${productName} credits to continue`}
          </DialogTitle>
          {/* A refusal's title names its fix; the line below it says how. With
              only the Billing link to show, the link says it. */}
          <DialogDescription
            className={
              purpose === "required" && refusalCode && canBuyCredits && !stripeEnabled
                ? "sr-only"
                : undefined
            }
          >
            {purpose === "topup"
              ? refusalCode === "byok_paid_credit_required"
                ? "Choose an amount and pay in Stripe Checkout."
                : "Choose an amount and pay in Stripe Checkout, or redeem a coupon code."
              : refusalCode
                ? canBuyCredits && stripeEnabled
                  ? "Choose an amount and pay in Stripe Checkout."
                  : canBuyCredits
                    ? "Add credits on Billing."
                    : "Ask an organization owner to add credits."
                : "Add credits to use this model, or choose another model."}
          </DialogDescription>
        </DialogHeader>
        {offerCard ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-og-md border border-og-border p-3 text-sm">
            <span>Add a card so this organization can get Free credit. You won't be charged.</span>
            <AddCardButton client={client} accountId={accountId} variant="outline" />
          </div>
        ) : null}
        {canBuyCredits && stripeEnabled ? (
          <div className="grid gap-4">
            <CreditAmountPicker value={topupAmount} onChange={setTopupAmount} disabled={busy} />
            <Button
              type="button"
              disabled={busy || !validTopupAmount(topupAmount)}
              onClick={() => void buyCredits()}
              {...analyticsAction("buy_credits")}
            >
              {busy ? (
                <Loader2Icon className="size-4 animate-og-tw-spin" />
              ) : (
                <CreditCardIcon className="size-4" />
              )}
              <StableLabel>
                {purpose === "topup" ? "Continue to Stripe" : "Add credits"}
              </StableLabel>
            </Button>
            {/* A coupon's credit can't pay the own-key fee, so it would not fix this refusal. */}
            {accountId && refusalCode !== "byok_paid_credit_required" ? (
              <div className="border-t border-og-border pt-3">
                <CouponRedeem
                  client={client}
                  accountId={accountId}
                  workspaceId={workspaceId}
                  disabled={busy}
                  onGranted={setGranted}
                />
              </div>
            ) : null}
          </div>
        ) : !canBuyCredits ? (
          refusalCode ? null : (
            <p className="text-sm text-og-fg-muted">
              Ask an organization owner to add credits, or an admin to connect a model.
            </p>
          )
        ) : refusalCode && purpose === "required" ? (
          // Checkout isn't available here (yet): Billing still has the one fix.
          <DialogFooter>
            <Button asChild type="button">
              <Link
                to="/workspaces/$workspaceId/organization"
                params={{ workspaceId }}
                search={{ section: "billing" }}
                onClick={() => onOpenChange(false)}
                {...analyticsAction("buy_credits")}
              >
                Add credits
              </Link>
            </Button>
          </DialogFooter>
        ) : null}
        {/* Own-key and API refusals have one fix: credits. */}
        {purpose === "required" && !refusalCode && (canUpgrade || !simplified) ? (
          <DialogFooter>
            {/* Credits are the main action when they can be bought here. */}
            <Button
              asChild
              type="button"
              variant={canBuyCredits && stripeEnabled ? "outline" : "default"}
            >
              <Link
                to="/workspaces/$workspaceId/organization"
                params={{ workspaceId }}
                search={
                  canUpgrade
                    ? { section: "billing" }
                    : { section: "models", workspace: workspaceId }
                }
                onClick={() => onOpenChange(false)}
                {...(canUpgrade ? {} : analyticsAction("connect_model"))}
              >
                {canUpgrade ? (
                  <CreditCardIcon className="size-3.5" />
                ) : (
                  <SparklesIcon className="size-3.5" />
                )}
                <StableLabel>
                  {canUpgrade ? "View upgrade options" : "Use your own provider account"}
                </StableLabel>
              </Link>
            </Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Before the person types: the selected model is paid with Opengeni credits
 * and none are left. Says so once, in plain words, with the one action that
 * fixes it; using your own provider account stays as a quiet second choice.
 */
export function EmptyCreditsNotice({
  workspaceId,
  accountId,
  canBuyCredits,
  canReadBilling,
  creditFunding,
  onAddCredits,
}: {
  workspaceId: string;
  accountId: string | null;
  canBuyCredits: boolean;
  canReadBilling: boolean;
  creditFunding?: WorkspaceModelCatalogModel["creditFunding"] | undefined;
  /** Opens the add-credits prompt on this page; without it, Add credits opens billing. */
  onAddCredits?: (() => void) | undefined;
}) {
  const client = useAppContext().client;
  const showPurchasePrompts = useShowPurchasePrompts();
  const { simplified, productName } = useSimplifiedInterface();
  // The balance is positive but this model can't use it (for example free
  // credit for other models), so "you don't have any" would be untrue. Only
  // that much is known, so the words claim no more. The chat's refusal
  // notice words the same two states the same way.
  const { balance } = useCreditBalance(client, accountId, canReadBilling);
  const someCredit = balance?.someCredit ?? false;
  const stripeEnabled = balance?.stripeEnabled ?? false;
  const legacyEmpty = Boolean(balance?.billingEnabled && !balance.someCredit);

  const empty =
    stripeEnabled && (creditFunding === undefined ? legacyEmpty : creditFunding === "unavailable");
  const canAdd = showPurchasePrompts && canBuyCredits && stripeEnabled;
  // An unverified Free organization gets its Free credit once its owner adds
  // a card (card verification gate): that is the one action, not buying.
  const [cardAccountId, setCardAccountId] = useState<string | null>(null);
  const cardCheck = empty && canAdd && !someCredit && accountId ? accountId : null;
  useEffect(() => {
    setCardAccountId(null);
    if (!cardCheck) return;
    let active = true;
    client
      .getBillingCardVerification?.({ accountId: cardCheck })
      .then((card) => {
        if (active && card.required && !card.verified && card.canVerify)
          setCardAccountId(cardCheck);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [cardCheck, client]);
  useCreditExposure(empty, workspaceId);
  if (!empty) return null;
  if (cardCheck && cardAccountId === cardCheck) {
    return (
      <Notice
        tone="waiting"
        title="Add a card for Free credit"
        actionLayout="responsive"
        action={
          <span className="flex @md/notice:-my-1.5">
            <AddCardButton client={client} accountId={cardCheck} />
          </span>
        }
      >
        You won't be charged.
      </Notice>
    );
  }
  const body = !showPurchasePrompts
    ? someCredit
      ? `This model can't use the ${productName} credits available right now.`
      : `This organization is out of ${productName} credits.`
    : someCredit
      ? canAdd
        ? `This model can't use the ${productName} credits you have right now. Add credits, or choose another model.`
        : `This model can't use your organization's ${productName} credits right now. Choose another model, or ask an organization owner to add credits.`
      : canAdd
        ? `Chats here are paid with ${productName} credits, and you don't have any right now.`
        : `Chats here are paid with ${productName} credits, and there are none left. Ask an organization owner to add some.`;
  return (
    <Notice
      tone="waiting"
      title={
        canAdd
          ? someCredit
            ? "Add credits to use this model"
            : "Add credits to start chatting"
          : someCredit
            ? "Credits needed for this model"
            : "No credits left"
      }
    >
      {body}
      {canAdd || !simplified ? (
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
          {canAdd ? (
            onAddCredits ? (
              <Button
                type="button"
                size="sm"
                onClick={onAddCredits}
                {...analyticsAction("buy_credits")}
              >
                <CreditCardIcon className="size-3.5" />
                Add credits
              </Button>
            ) : (
              <Button asChild type="button" size="sm">
                <Link
                  to="/workspaces/$workspaceId/organization"
                  params={{ workspaceId }}
                  search={{ section: "billing" }}
                  {...analyticsAction("buy_credits")}
                >
                  <CreditCardIcon className="size-3.5" />
                  Add credits
                </Link>
              </Button>
            )
          ) : null}
          {/* Beside Add credits it is a quiet link, flush with the text when it wraps.
            Geni chats run on credits only, so it has no provider account to offer. */}
          {simplified ? null : (
            <Button
              asChild
              type="button"
              size="sm"
              variant={canAdd ? "link" : "outline"}
              className={canAdd ? "px-0" : undefined}
            >
              <Link
                to="/workspaces/$workspaceId/organization"
                params={{ workspaceId }}
                search={{ section: "models", workspace: workspaceId }}
                {...analyticsAction("connect_model")}
              >
                Use your own provider account
              </Link>
            </Button>
          )}
        </div>
      ) : null}
    </Notice>
  );
}
