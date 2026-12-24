import { useNavigate } from "@tanstack/react-router";
import { ArrowUpRightIcon } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { RowButton } from "@opengeni/react/ui/page-actions";
import { OrganizationCreditBalance } from "@/components/organization-credit-balance";
import { Section, SectionStack } from "@opengeni/react/ui/section";
import { SettingRow, SettingRowGroup } from "@opengeni/react/ui/setting-row";
import { CardVerificationRow } from "@opengeni/react/app/components/card-verification-row";
import { CouponRedeem } from "@opengeni/react/app/components/credits/coupon-redeem";
import { useAppContext } from "@opengeni/react/app/app-context";
import { useShowPurchasePrompts } from "@opengeni/react/app/lib/purchase-presentation";
import { billingCheckoutReturnUrl } from "@opengeni/react/app/lib/credit-checkout";
import {
  CREDIT_BALANCE_CHANGED,
  notifyCreditBalanceChanged,
} from "@opengeni/react/app/lib/credit-balance-events";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { entitlementEntries } from "@opengeni/react/app/lib/format";
import { CreditTopupRow } from "@/components/credits/credit-topup-row";
import {
  beginOrganizationAdminOperation,
  organizationAdminIdentityKey,
  organizationAdminOperationSlot,
  ownsOrganizationAdminOperation,
  type OrganizationAdminIdentity,
  type OrganizationAdminOperation,
  type OrganizationAdminOperationLane,
  type OrganizationAdminOperationSlot,
} from "@opengeni/react/app/lib/organization-admin";
import type { BillingEntitlementsResponse, BillingSummary } from "@opengeni/react/app/types";
import type { BillingCheckoutStatus } from "@opengeni/sdk";
import { BillingLoadFailure } from "./billing-load-failure";
import { useOrganizationRoutes } from "./organization-nav";
import { BillingReceiptsSection } from "./billing-receipts";
import { SubscriptionPlans } from "./subscription-plans";
import { useSubscriptionCatalog } from "./use-subscription-catalog";

// Budgets load only on this page: they never join the session or rail graphs.
const CreditsCelebrationDialog = lazy(() =>
  import("@opengeni/react/app/components/credits/checkout-credits-celebration").then((module) => ({
    default: module.CreditsCelebrationDialog,
  })),
);
const WorkspaceBudgetsSection = lazy(() =>
  import("@/components/usage/workspace-budgets-section").then((module) => ({
    default: module.WorkspaceBudgetsSection,
  })),
);
const CreditProtectionSettings = lazy(() =>
  import("./credit-protection-settings").then((module) => ({
    default: module.CreditProtectionSettings,
  })),
);
const PersonalWorkspaceLimitSection = lazy(() =>
  import("@/components/usage/personal-workspace-limit-section").then((module) => ({
    default: module.PersonalWorkspaceLimitSection,
  })),
);
const WorkspaceBudgetPage = lazy(() =>
  import("@/components/usage/workspace-budget-page").then((module) => ({
    default: module.WorkspaceBudgetPage,
  })),
);

/* ----------------------------------------------------------------------------
   Organization settings > Billing: the credit balance and top-ups,
   plan limits, workspace budgets, and usage by workspace. A workspace's budget
   page (`?section=billing&workspace=<id>`) opens from the budgets list.
   -------------------------------------------------------------------------- */

export function OrganizationBillingPage({
  budgetWorkspaceId,
  ...props
}: {
  identity: OrganizationAdminIdentity;
  canReadBilling: boolean;
  canManageBilling: boolean;
  /** Absent: billing managers only. */
  canManageUnusualSpendAlerts?: boolean;
  canManageAutomaticTopUp: boolean;
  /** The workspace whose budget page is open. */
  budgetWorkspaceId?: string | undefined;
}) {
  const navigate = useNavigate();
  const routes = useOrganizationRoutes();
  const anchorWorkspaceId = props.identity.workspaceId;
  const openBudget = useCallback(
    (workspace: string | undefined) =>
      routes
        ? routes.openBudget(workspace)
        : void navigate({
            to: "/workspaces/$workspaceId/organization",
            params: { workspaceId: anchorWorkspaceId },
            search: workspace ? { section: "billing", workspace } : { section: "billing" },
          }),
    [anchorWorkspaceId, navigate, routes],
  );
  if (budgetWorkspaceId) {
    return (
      <Suspense fallback={null}>
        <WorkspaceBudgetPage
          key={budgetWorkspaceId}
          workspaceId={budgetWorkspaceId}
          onBack={() => openBudget(undefined)}
        />
      </Suspense>
    );
  }
  return <BillingOverview {...props} onOpenBudget={openBudget} />;
}

function BillingOverview({
  identity,
  canReadBilling,
  canManageBilling,
  canManageUnusualSpendAlerts = canManageBilling,
  canManageAutomaticTopUp,
  onOpenBudget,
}: {
  identity: OrganizationAdminIdentity;
  canReadBilling: boolean;
  canManageBilling: boolean;
  canManageUnusualSpendAlerts?: boolean;
  canManageAutomaticTopUp: boolean;
  onOpenBudget: (workspaceId: string) => void;
}) {
  const { client, clientConfig } = useAppContext();
  const showPurchasePrompts = useShowPurchasePrompts();
  const navigate = useNavigate();
  const routes = useOrganizationRoutes();
  const accountId = identity.organizationId;
  const workspaceId = identity.workspaceId;
  const returnUrl = routes
    ? routes.billingPortalReturnUrl
    : `${window.location.origin}/workspaces/${encodeURIComponent(workspaceId)}/organization?section=billing`;
  const identityKey = organizationAdminIdentityKey(identity);
  const [billing, setBilling] = useState<BillingSummary | null>(null);
  const [billingOwnerKey, setBillingOwnerKey] = useState("");
  const [billingError, setBillingError] = useState<Error | null>(null);
  const [billingLoading, setBillingLoading] = useState(false);
  const [entitlements, setEntitlements] = useState<BillingEntitlementsResponse | null>(null);
  const [entitlementsOwnerKey, setEntitlementsOwnerKey] = useState("");
  const [entitlementsError, setEntitlementsError] = useState<Error | null>(null);
  const [topupAmount, setTopupAmount] = useState("25.00");
  const [busy, setBusy] = useState(false);
  // A coupon just redeemed here, celebrated with its real amount.
  const [redeemed, setRedeemed] = useState<BillingCheckoutStatus | null>(null);
  const [busyOwnerKey, setBusyOwnerKey] = useState("");
  const identityRef = useRef<OrganizationAdminIdentity | null>(identity);
  identityRef.current = identity;
  const billingSequenceRef = useRef(new Map<OrganizationAdminOperationSlot, number>());
  const billingOperationRef = useRef(
    new Map<OrganizationAdminOperationSlot, OrganizationAdminOperation>(),
  );
  const claimBillingOperation = useCallback(
    (resource: "billing" | "entitlements", lane: OrganizationAdminOperationLane) => {
      const slot = organizationAdminOperationSlot(resource, lane);
      const operation = beginOrganizationAdminOperation({
        identity,
        resource,
        lane,
        previousSequence: billingSequenceRef.current.get(slot) ?? 0,
      });
      billingSequenceRef.current.set(slot, operation.sequence);
      billingOperationRef.current.set(slot, operation);
      return operation;
    },
    [identity],
  );
  const ownsBillingOperation = useCallback(
    (operation: OrganizationAdminOperation) =>
      ownsOrganizationAdminOperation({
        currentIdentity: identityRef.current,
        currentOperation:
          billingOperationRef.current.get(
            organizationAdminOperationSlot(operation.resource, operation.lane),
          ) ?? null,
        accepted: operation,
      }),
    [],
  );
  useEffect(() => {
    const activeOperations = billingOperationRef.current;
    identityRef.current = identity;
    return () => {
      identityRef.current = null;
      activeOperations.clear();
    };
  }, [identity]);
  const refreshBilling = useCallback(async () => {
    if (!accountId || !canReadBilling) {
      setBilling(null);
      setBillingOwnerKey(identityKey);
      setBillingError(null);
      return;
    }
    const operation = claimBillingOperation("billing", "read");
    setBillingOwnerKey(identityKey);
    setBillingLoading(true);
    try {
      const result = await client.getBilling({ accountId });
      if (!ownsBillingOperation(operation)) return;
      setBilling(result);
      setBillingError(null);
    } catch (error) {
      if (!ownsBillingOperation(operation)) return;
      setBilling(null);
      setBillingError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      if (ownsBillingOperation(operation)) setBillingLoading(false);
    }
  }, [accountId, canReadBilling, claimBillingOperation, client, identityKey, ownsBillingOperation]);

  const refreshEntitlements = useCallback(async () => {
    if (!accountId || !canReadBilling) {
      setEntitlements(null);
      setEntitlementsOwnerKey(identityKey);
      setEntitlementsError(null);
      return;
    }
    const operation = claimBillingOperation("entitlements", "read");
    setEntitlementsOwnerKey(identityKey);
    setEntitlements(null);
    try {
      const result = await client.getBillingEntitlements({ accountId });
      if (!ownsBillingOperation(operation)) return;
      setEntitlements(result);
      setEntitlementsError(null);
    } catch (error) {
      if (!ownsBillingOperation(operation)) return;
      setEntitlements(null);
      setEntitlementsError(error instanceof Error ? error : new Error(String(error)));
    }
  }, [accountId, canReadBilling, claimBillingOperation, client, identityKey, ownsBillingOperation]);

  const refresh = useCallback(async () => {
    await Promise.all([refreshBilling(), refreshEntitlements()]);
  }, [refreshBilling, refreshEntitlements]);

  useEffect(() => {
    if (!workspaceId) {
      return;
    }
    void refresh();
  }, [workspaceId, refresh]);

  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<{ accountId: string }>).detail.accountId === accountId)
        void refreshBilling();
    };
    window.addEventListener(CREDIT_BALANCE_CHANGED, changed);
    return () => window.removeEventListener(CREDIT_BALANCE_CHANGED, changed);
  }, [accountId, refreshBilling]);

  async function startCheckout(amountUsd: number) {
    const operation = claimBillingOperation("billing", "mutation");
    setBusyOwnerKey(identityKey);
    setBusy(true);
    try {
      const session = await client.createBillingCheckout({
        amountUsd,
        ...(accountId ? { accountId } : {}),
        successUrl: routes
          ? routes.billingReturnUrl("success")
          : billingCheckoutReturnUrl(window.location.origin, workspaceId, "success"),
        cancelUrl: routes
          ? routes.billingReturnUrl("cancelled")
          : billingCheckoutReturnUrl(window.location.origin, workspaceId, "cancelled"),
      });
      if (!ownsBillingOperation(operation)) return;
      window.location.assign(session.url);
    } catch (error) {
      if (!ownsBillingOperation(operation)) return;
      toast.error("Couldn't open checkout", { description: userErrorText(error) });
    } finally {
      if (ownsBillingOperation(operation)) setBusy(false);
    }
  }

  async function openBillingPortal() {
    const operation = claimBillingOperation("billing", "mutation");
    setBusyOwnerKey(identityKey);
    setBusy(true);
    try {
      const session = await client.createBillingPortalSession({
        ...(accountId ? { accountId } : {}),
        returnUrl: window.location.href,
      });
      if (!ownsBillingOperation(operation)) return;
      window.location.assign(session.url);
    } catch (error) {
      if (!ownsBillingOperation(operation)) return;
      toast.error("Couldn't open Stripe billing", { description: userErrorText(error) });
    } finally {
      if (ownsBillingOperation(operation)) setBusy(false);
    }
  }

  const visibleBilling = canReadBilling && billingOwnerKey === identityKey ? billing : null;
  const visibleBillingError = billingOwnerKey === identityKey ? billingError : null;
  const visibleBillingLoading = billingOwnerKey === identityKey ? billingLoading : true;
  const visibleEntitlements = entitlementsOwnerKey === identityKey ? entitlements : null;
  const visibleEntitlementsError = entitlementsOwnerKey === identityKey ? entitlementsError : null;
  const visibleBusy = busyOwnerKey === identityKey && busy;
  const subscriptions = useSubscriptionCatalog(
    client,
    accountId,
    identityKey,
    showPurchasePrompts ? visibleBilling?.balance.plan : undefined,
  );
  const showPlans = Boolean(subscriptions.catalog && visibleBilling?.balance.plan);

  const stripe = showPurchasePrompts && visibleBilling?.mode === "stripe";
  // Plan and balance lead the page: the current plan, then credits, then the plans.
  // Balances and their actions are rows of one card.
  const credits = (
    <section
      key={`credits:${identityKey}`}
      aria-label={showPurchasePrompts ? "Credits and payments" : "Credits"}
      className="min-w-0"
    >
      <Section title="Credits">
        {!showPurchasePrompts && visibleBilling?.balance.plan ? (
          <p className="py-4 text-sm text-fg-muted">Plan: {visibleBilling.balance.plan.label}</p>
        ) : null}
        <OrganizationCreditBalance
          billing={visibleBilling}
          canReadBilling={canReadBilling}
          hasAccount={Boolean(accountId)}
          loading={visibleBillingLoading}
          hasError={Boolean(visibleBillingError)}
          showPlanCredit={showPlans || !showPurchasePrompts}
          supportEmail={clientConfig.supportEmail}
          client={client}
        />
        {visibleBillingError ? (
          <div className="py-4">
            <BillingLoadFailure
              what="the billing balance"
              denied="You can't see the billing balance. Ask an organization owner for access."
              error={visibleBillingError}
              retrying={visibleBillingLoading}
              onRetry={() => void refreshBilling()}
            />
          </div>
        ) : null}
        {/* A hold's own notice above already offers the card that lifts it. */}
        {stripe &&
        canReadBilling &&
        accountId &&
        !(
          showPurchasePrompts &&
          visibleBilling?.balance.promotionDecision === "verification_required"
        ) ? (
          <CardVerificationRow key={accountId} client={client} accountId={accountId} />
        ) : null}
        {canReadBilling && accountId && (!routes || routes.openInsights) ? (
          <SettingRow
            label="Where credits went"
            controlWidth="auto"
            control={
              <RowButton
                onClick={() =>
                  routes?.openInsights
                    ? routes.openInsights()
                    : void navigate({
                        to: "/workspaces/$workspaceId/organization",
                        params: { workspaceId },
                        search: { section: "insights", view: "credits" },
                      })
                }
              >
                See usage
              </RowButton>
            }
          />
        ) : null}
        {stripe && canManageBilling ? (
          <>
            <CreditTopupRow
              amount={topupAmount}
              onAmountChange={setTopupAmount}
              onCheckout={(amount) => void startCheckout(amount)}
              busy={visibleBusy}
              hasPlan={showPlans}
            />
            {accountId ? (
              <SettingRow
                label="Promo code"
                description="Opens Stripe to confirm your code."
                controlWidth="auto"
                control={
                  <CouponRedeem
                    variant="inline"
                    client={client}
                    accountId={accountId}
                    workspaceId={workspaceId}
                    disabled={visibleBusy}
                    onGranted={(status) => {
                      setRedeemed(status);
                    }}
                  />
                }
              />
            ) : null}
            <SettingRow
              label="Payment details"
              description="Your card and billing details, in Stripe."
              controlWidth="auto"
              control={
                <RowButton disabled={visibleBusy} onClick={() => void openBillingPortal()}>
                  Open Stripe
                  <ArrowUpRightIcon aria-hidden="true" />
                </RowButton>
              }
            />
          </>
        ) : stripe ? (
          <p className="py-4 text-xs leading-[18px] text-fg-muted">
            Only organization owners can buy credits.
          </p>
        ) : showPurchasePrompts && visibleBilling ? (
          <p className="py-4 text-xs leading-[18px] text-fg-muted">
            Buying credits needs Stripe billing, which this deployment hasn't turned on.
          </p>
        ) : null}
      </Section>
    </section>
  );
  // Sibling keys must differ: React leaks the DOM of siblings that share a key,
  // so a shared `identityKey` here duplicated the plan block on every render.
  return (
    <SectionStack>
      {redeemed ? (
        <Suspense fallback={null}>
          <CreditsCelebrationDialog
            status={redeemed}
            open
            onOpenChange={(open) => {
              if (!open) setRedeemed(null);
            }}
          />
        </Suspense>
      ) : null}
      {/* Always mounted, so the balance between the current plan and the plan
          comparison keeps its state when the catalog arrives or is retried. */}
      <SubscriptionPlans
        key={`plans:${identityKey}`}
        client={client}
        accountId={accountId}
        returnUrl={returnUrl}
        catalog={subscriptions.catalog}
        plan={visibleBilling?.balance.plan}
        canManage={canManageBilling}
        supportEmail={clientConfig.supportEmail}
        onChanged={() => notifyCreditBalanceChanged(accountId)}
        unavailable={
          subscriptions.error ? (
            <BillingLoadFailure
              what="subscription options"
              denied="Ask an organization owner to manage subscriptions."
              error={
                subscriptions.error instanceof Error
                  ? subscriptions.error
                  : new Error(String(subscriptions.error))
              }
              retrying={subscriptions.retrying}
              onRetry={subscriptions.retry}
            />
          ) : null
        }
        afterSummary={credits}
      />

      {canReadBilling && accountId ? (
        <Suspense fallback={null}>
          <CreditProtectionSettings
            key={`protection:${identityKey}`}
            client={client}
            accountId={accountId}
            canManageAlerts={canManageBilling}
            canManageUnusualSpendAlerts={canManageUnusualSpendAlerts}
            canManageAutoTopUp={canManageAutomaticTopUp}
            returnUrl={returnUrl}
          />
        </Suspense>
      ) : null}

      {stripe && canReadBilling && accountId ? (
        <BillingReceiptsSection
          key={`receipts:${identityKey}`}
          client={client}
          accountId={accountId}
        />
      ) : null}

      <EntitlementsSection
        enabled={canReadBilling && Boolean(accountId)}
        entitlements={visibleEntitlements}
        error={visibleEntitlementsError}
        onRetry={() => void refreshEntitlements()}
      />

      <Suspense fallback={null}>
        <WorkspaceBudgetsSection onOpenWorkspace={onOpenBudget} />
      </Suspense>

      {accountId ? (
        <Suspense fallback={null}>
          <PersonalWorkspaceLimitSection key={accountId} organizationId={accountId} />
        </Suspense>
      ) : null}
    </SectionStack>
  );
}

/** "max_concurrent_sessions" as "Max concurrent sessions". */
function entitlementLabel(name: string): string {
  const words = name
    .replace(/^limits?\./, "")
    .replace(/[_.-]+/g, " ")
    .trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Only limits a customer can run into: numbers. Feature switches
 * ("managed.api_keys": true) are how the deployment is built, not a limit.
 */
function customerLimits(entitlements: BillingEntitlementsResponse["entitlements"]) {
  return entitlementEntries(entitlements).filter(
    (row) => !row.name.startsWith("managed.") && /^[\d,.]+$/.test(row.value),
  );
}

/**
 * Plan & entitlements (/v1/billing/entitlements): the limits the organization
 * runs under. Shown only when there are some, or when loading them failed.
 */
function EntitlementsSection(props: {
  enabled: boolean;
  entitlements: BillingEntitlementsResponse | null;
  error: Error | null;
  onRetry: () => void;
}) {
  const rows = props.entitlements ? customerLimits(props.entitlements.entitlements) : [];
  if (!props.enabled) return null;
  if (props.error) {
    // Limits are rare; a failed read of them is not worth a red box on Billing.
    return null;
  }
  if (rows.length === 0) return null;
  return (
    <Section title="Plan limits">
      <SettingRowGroup>
        {rows.map((row) => (
          <SettingRow
            key={row.name}
            label={entitlementLabel(row.name)}
            controlWidth="auto"
            control={
              <span className="text-sm text-fg-muted tabular-nums">
                {row.value.charAt(0).toUpperCase() + row.value.slice(1)}
              </span>
            }
          />
        ))}
      </SettingRowGroup>
    </Section>
  );
}
