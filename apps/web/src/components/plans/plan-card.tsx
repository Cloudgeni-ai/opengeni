import type { BillingSubscriptionCatalog } from "@opengeni/sdk";
import { planIncludesOwnSubscriptions } from "@opengeni/contracts/billing-origin";
import { formatCreditAmount } from "@opengeni/react/app/lib/onboarding-use-case";
import { MetaChip } from "@opengeni/react/ui/meta-chip";
import { cn } from "@opengeni/react/app/lib/utils";
import { CheckIcon } from "lucide-react";
import type { ReactNode } from "react";

type Plan = BillingSubscriptionCatalog["plans"][number];

/** A catalog price in whole dollars when it has no cents ("$20", "$0"), else with cents. */
export function planPrice(micros: number): string {
  return formatCreditAmount(micros, "usd");
}

/**
 * What a plan includes, in plain words: its monthly credit, its seats, and
 * own AI subscriptions when the plan and this interface offer them.
 */
export function planFeatures(plan: Plan, options: { ownSubscriptions: boolean }): string[] {
  return [
    plan.key === "enterprise"
      ? "Custom credit"
      : plan.monthlyCreditMicros > 0
        ? `${planPrice(plan.monthlyCreditMicros)} credit every month`
        : null,
    plan.seatLimit === null
      ? "Unlimited seats"
      : plan.seatLimit === 1
        ? "1 seat"
        : `${plan.seatLimit} seats`,
    options.ownSubscriptions && planIncludesOwnSubscriptions(plan)
      ? "Your own AI subscriptions, no fee"
      : null,
  ].filter((line): line is string => line !== null);
}

/**
 * The one plan card, on Billing and in onboarding: name, price, a short list
 * of what it includes, and one action pinned to the bottom so the actions of
 * cards side by side line up. The current plan is marked with a quiet chip.
 */
export function PlanCard({
  plan,
  priceMicros,
  current = false,
  ownSubscriptions = true,
  note,
  action,
  headingLevel = 3,
  className,
  ...props
}: {
  plan: Plan;
  /** Shown instead of the plan's price (an older price a subscriber keeps); what the plan includes still follows the plan. */
  priceMicros?: number | null | undefined;
  current?: boolean | undefined;
  /** Whether this interface offers connecting your own AI subscriptions. */
  ownSubscriptions?: boolean | undefined;
  /** One short muted line under the list ("Eligible accounts only"). */
  note?: ReactNode | undefined;
  /** The card's one action, or a short muted line saying why there is none. */
  action?: ReactNode | undefined;
  /** 3 in a list of plans under a section title; 2 for a card that stands alone. */
  headingLevel?: 2 | 3 | undefined;
  className?: string | undefined;
  "data-testid"?: string | undefined;
}) {
  const features = planFeatures(plan, { ownSubscriptions });
  const price = priceMicros ?? plan.monthlyPriceMicros;
  const Heading = headingLevel === 2 ? "h2" : "h3";
  return (
    <div
      data-slot="plan-card"
      data-current={current || undefined}
      className={cn(
        "flex min-w-0 flex-col rounded-lg border bg-surface p-5",
        current ? "border-border-strong" : "border-border",
        className,
      )}
      {...props}
    >
      <div className="flex min-h-5.5 items-center justify-between gap-2">
        <Heading className="text-sm leading-5 font-medium text-fg">{plan.label}</Heading>
        {current ? <MetaChip variant="outline">Current</MetaChip> : null}
      </div>
      <p className="mt-2 flex items-baseline gap-1 text-fg">
        {price === null ? (
          <span className="text-2xl leading-8 font-semibold tracking-[-0.5px]">Custom</span>
        ) : (
          <>
            <span className="text-2xl leading-8 font-semibold tracking-[-0.5px] tabular-nums">
              {planPrice(price)}
            </span>
            <span className="text-sm text-fg-muted">/ month</span>
          </>
        )}
      </p>
      <ul className="mt-4 grid gap-2 text-sm leading-5 text-fg">
        {features.map((line) => (
          <li key={line} className="flex items-start gap-2">
            <CheckIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-fg-subtle" />
            {line}
          </li>
        ))}
      </ul>
      {note ? <p className="mt-2 pl-6 text-xs leading-[18px] text-fg-muted">{note}</p> : null}
      {action ? <div className="mt-auto flex flex-col pt-5">{action}</div> : null}
    </div>
  );
}
