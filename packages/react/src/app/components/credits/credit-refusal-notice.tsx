import { Link } from "../../lib/navigation";
import { CreditCardIcon } from "lucide-react";

import { Button } from "../../../ui/button";
import { Notice } from "../../../ui/notice";
import { analyticsAction } from "../../../ui/analytics-actions";
import { apiErrorFacts } from "../../../ui/api-error";
import { modelListSummary } from "../../lib/credit-coverage";
import type { FreeCreditGap } from "../../lib/free-credit-gap";
import type { PaymentRefusalCode } from "../../lib/model-access";
import { creditRefusalStatus, isUpgradeRefusal } from "../../../lib/format";
import { useAppContext } from "../../app-context";
import { useSimplifiedInterface } from "../../lib/simplified-interface";
import { useCreditBalance } from "./use-credit-balance";
import { useShowPurchasePrompts } from "../../lib/purchase-presentation";
import { useOpenGeniText } from "../../../messages/runtime";

/**
 * The API refused a Send or a new chat because no credit pays for its model.
 * Stays above the composer until the next accepted message, so the refusal is
 * not only a short line under a failed bubble: it names the model, the
 * server's reason, the models the remaining credit covers, and the next step.
 * When no credit covers any model, it says that plainly instead, in the same
 * words as the notice shown before the first Send: with no credit at all, that
 * there is none; with credit this model can't use (for example promotional
 * credit for other models), that this model can't use it.
 */
export function CreditRefusalNotice({
  gap,
  message,
  refusalCode,
  workspaceId,
  accountId,
  canBuyCredits: hasBillingPermission,
  canReadBilling = false,
  canConnectModel,
  continuing = false,
  onChooseModel,
  onAddCredits,
  onDismiss,
}: {
  gap: FreeCreditGap;
  /** The API's refusal text. */
  message?: string | null | undefined;
  /** A refusal one action fixes (own-key fee, API use): no model choice applies. */
  refusalCode?: PaymentRefusalCode | null | undefined;
  workspaceId: string;
  /** The organization whose balance tells "no credit" from "credit this model can't use". */
  accountId?: string | null | undefined;
  canBuyCredits: boolean;
  canReadBilling?: boolean | undefined;
  canConnectModel: boolean;
  /** The chat already has messages, so "keep chatting" reads true. */
  continuing?: boolean | undefined;
  /** Select a covered model in the composer. */
  onChooseModel?: ((id: string) => void) | undefined;
  /** Opens the add-credits prompt on this page; without it, Add credits opens billing. */
  onAddCredits?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
}) {
  const t = useOpenGeniText();
  const showPurchasePrompts = useShowPurchasePrompts();
  const canBuyCredits = showPurchasePrompts && hasBillingPermission;
  const switchTo = !gap.selectionUsable && onChooseModel ? gap.covered[0] : undefined;
  const coverage = gap.selectionUsable
    ? "Send again to use the selected model."
    : gap.covered.length > 0
      ? `Your credits cover ${modelListSummary(gap.covered.map((model) => model.label))}.`
      : null;
  // The simplified interface runs on credits only, so it never offers a provider account.
  const { simplified, productName } = useSimplifiedInterface();
  const connect =
    !simplified && canConnectModel && gap.covered.length === 0 && !gap.selectionUsable;
  // Nothing left to switch to, so the server's advice to pick a model covered
  // by promotional credit doesn't apply. The balance says why: no credit at
  // all, or credit this model can't use.
  const uncovered = !refusalCode && gap.covered.length === 0 && !gap.selectionUsable;
  const client = useAppContext().client;
  const { balance, settled } = useCreditBalance(
    client,
    uncovered ? accountId : null,
    canReadBilling,
  );
  // Wait for the balance rather than show words it would contradict.
  if (uncovered && !settled) return null;
  if (refusalCode) {
    if (!showPurchasePrompts) {
      return (
        <Notice
          tone="waiting"
          live="assertive"
          title={creditRefusalStatus(t, refusalCode)}
          {...(onDismiss ? { onDismiss } : {})}
        />
      );
    }
    // One action fixes this, whichever model is chosen.
    const upgrade = isUpgradeRefusal(refusalCode);
    const askOwner = canBuyCredits
      ? null
      : upgrade
        ? "Ask an organization owner to upgrade to Pro."
        : "Ask an organization owner to add credits.";
    return (
      <Notice
        tone="waiting"
        live="assertive"
        title={
          refusalCode === "subscription_upgrade_required"
            ? "Upgrade to Pro to use your own subscription"
            : upgrade
              ? "Upgrade to Pro to use your own key"
              : refusalCode === "byok_paid_credit_required"
                ? "Add credits to use your own key"
                : "API usage uses credits, not your plan credit"
        }
        {...(onDismiss ? { onDismiss } : {})}
        data-testid="credit-refusal-notice"
        // The one fix sits centred on the title line, and under it on narrow screens.
        actionLayout="responsive"
        action={
          canBuyCredits ? (
            <span className="flex @md/notice:-my-1.5">
              {upgrade ? (
                <UpgradeButton workspaceId={workspaceId} />
              ) : (
                <AddCreditsButton
                  workspaceId={workspaceId}
                  outline={false}
                  {...(onAddCredits ? { onAddCredits } : {})}
                />
              )}
            </span>
          ) : undefined
        }
      >
        {askOwner ? <span>{askOwner}</span> : null}
      </Notice>
    );
  }
  const credit = !uncovered ? null : !balance ? "unknown" : balance.someCredit ? "some" : "none";
  // The server's sentence, without the SDK's "API 402:" prefix or the reference.
  const reason = !showPurchasePrompts
    ? credit === "none"
      ? `This organization is out of ${productName} credits.`
      : credit === "some"
        ? `This model can't use the ${productName} credits available right now.`
        : credit === "unknown"
          ? creditRefusalStatus(t)
          : undefined
    : credit === "none"
      ? canBuyCredits
        ? `Chats here are paid with ${productName} credits, and you don't have any right now.`
        : `Chats here are paid with ${productName} credits, and there are none left. Ask an organization owner to add some.`
      : credit === "some"
        ? canBuyCredits
          ? `This model can't use the ${productName} credits you have right now. Add credits, or choose another model.`
          : `This model can't use your organization's ${productName} credits right now. Choose another model, or ask an organization owner to add credits.`
        : credit === "unknown"
          ? canBuyCredits
            ? `This model needs ${productName} credits. Add credits, or choose another model.`
            : `This model needs ${productName} credits. Choose another model, or ask an organization owner to add credits.`
          : message
            ? apiErrorFacts(message).serverMessage
            : undefined;
  const title =
    credit === "none"
      ? canBuyCredits
        ? continuing
          ? "Add credits to keep chatting"
          : "Add credits to start chatting"
        : "No credits left"
      : credit
        ? canBuyCredits
          ? "Add credits to use this model"
          : "Credits needed for this model"
        : `Your credits don't cover ${gap.modelLabel}`;
  return (
    <Notice
      tone={credit ? "waiting" : "failed"}
      live="assertive"
      title={title}
      {...(onDismiss ? { onDismiss } : {})}
    >
      <span data-testid="credit-refusal-notice">
        {reason ? <span className="block">{reason}</span> : null}
        {coverage ? <span className="block">{coverage}</span> : null}
      </span>
      {switchTo || canBuyCredits || connect ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {switchTo ? (
            <Button type="button" size="sm" onClick={() => onChooseModel!(switchTo.id)}>
              Use {switchTo.label}
            </Button>
          ) : null}
          {canBuyCredits ? (
            <AddCreditsButton
              workspaceId={workspaceId}
              outline={Boolean(switchTo)}
              {...(onAddCredits ? { onAddCredits } : {})}
            />
          ) : null}
          {connect ? (
            <Button asChild type="button" size="sm" variant="outline">
              <Link
                to="/workspaces/$workspaceId/organization"
                params={{ workspaceId }}
                search={{ section: "models", workspace: workspaceId }}
                {...analyticsAction("connect_model")}
              >
                Use your own provider account
              </Link>
            </Button>
          ) : null}
        </div>
      ) : null}
    </Notice>
  );
}

/** Opens billing, where the plan picker offers Pro. */
function UpgradeButton({ workspaceId }: { workspaceId: string }) {
  return (
    <Button asChild type="button" size="sm">
      <Link
        to="/workspaces/$workspaceId/organization"
        params={{ workspaceId }}
        search={{ section: "billing" }}
        {...analyticsAction("upgrade_plan")}
      >
        Upgrade to Pro
      </Link>
    </Button>
  );
}

/** Opens the add-credits prompt on this page, or billing without one. */
function AddCreditsButton({
  workspaceId,
  outline,
  onAddCredits,
}: {
  workspaceId: string;
  outline: boolean;
  onAddCredits?: (() => void) | undefined;
}) {
  return onAddCredits ? (
    <Button
      type="button"
      size="sm"
      variant={outline ? "outline" : "default"}
      onClick={onAddCredits}
      {...analyticsAction("buy_credits")}
    >
      <CreditCardIcon className="size-3.5" />
      Add credits
    </Button>
  ) : (
    <Button asChild type="button" size="sm" variant={outline ? "outline" : "default"}>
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
  );
}
