// Real billing page, controller and SDK. Only responses are fixtures: no payments.
import "./preview-host-setup";
import { createRoot } from "react-dom/client";
import { createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import type { BillingCreditNotification } from "@opengeni/sdk";
import { AppContext, type AppContextValue } from "@opengeni/react/app/app-context";
import { PurchasePresentationProvider } from "@opengeni/react/app/lib/purchase-presentation";
import { EmptyCreditsNotice } from "@opengeni/react/app/components/credit-required-prompt";
import { TooltipProvider } from "@opengeni/react/ui/tooltip";
import { SectionVariantProvider } from "@opengeni/react/ui/section";
import { useState } from "react";
import { Button } from "@opengeni/react/ui/button";
import {
  CreditRequiredGate,
  type CreditRequired,
} from "@opengeni/react/app/components/credit-required-gate";
import { OrganizationBillingPage } from "../src/components/organization/billing-page";
import { groupBillingNotices } from "@opengeni/react/app/lib/inbox-billing";
import { BillingInboxSection } from "../src/components/billing-inbox";
import { OrganizationDirectoryProvider } from "../src/components/organization/organization-directory";
import { previewPlan, previewPlans, previewReceipts } from "../src/dev/subscription-plans-preview";
import { iosAppContext } from "../src/lib/ios-app-context-boot";
import "../src/styles.css";

const params = new URLSearchParams(location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.dataset.ogTheme = theme;
document.documentElement.classList.toggle("dark", theme === "dark");
const scenario = params.get("scenario") ?? "ready";
const withPlans = params.has("plans");
const composer = params.has("composer");
const inbox = params.has("inbox");
const refusal = params.has("refusal");
const plan = composer
  ? { ...previewPlan("free"), creditGrantedMicros: 0, creditRemainingMicros: 0 }
  : previewPlan("free");
const canManage = scenario !== "readonly";
const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const inboxNotices: BillingCreditNotification[] = (
  ["unusual_spend", "topup_failed", "cap_reached"] as const
).map((kind) => ({
  id: kind,
  accountId,
  kind,
  eventType: `billing.credits.${kind}`,
  read: false,
  details: { availableBalanceMicros: 0, lastHourSpendMicros: 18_500_000 },
  createdAt: "2026-11-26T12:00:00Z",
  action: {
    label: "Manage billing",
    path: `/workspaces/${workspaceId}/organization?section=billing`,
  },
  ...(kind === "topup_failed" && scenario === "paused" ? { pauseReason: "refund" as const } : {}),
}));
const identity = {
  organizationId: accountId,
  workspaceId,
  subjectId: "user:preview",
  principalGeneration: 0,
};
const calls: { url: string; method: string }[] = [];
let alerts = { lowBalanceThresholdMicros: 10_000_000, unusualSpendAlertsEnabled: true };
let topUp = {
  accountId,
  enabled: scenario !== "failed" && scenario !== "paused",
  thresholdMicros: 10_000_000,
  amountMicros: 25_000_000,
  monthlyCapMicros: 100_000_000,
  spentThisMonthMicros: 25_000_000,
  status: scenario === "failed" ? "payment_failed" : scenario === "paused" ? "off" : "ready",
  paymentMethod: { brand: "visa", last4: "4242" },
  failureReason:
    scenario === "failed"
      ? "Update your saved card, then turn on automatic top-ups again."
      : scenario === "paused"
        ? "Automatic top-up is off because a payment was refunded. To use it again, turn it on in your billing settings."
        : null,
};
const client = new OpenGeniBrowserClient({
  baseUrl: "https://credit-billing-fixture.invalid",
  fetch: async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push({ url: url.pathname + url.search, method });
    if (url.pathname === "/v1/billing")
      return Response.json({
        mode: "stripe",
        balance: {
          accountId,
          balanceMicros: composer ? 0 : 25_000_000,
          creditsMicros: composer ? 0 : 25_000_000,
          generalBalanceMicros: composer ? 0 : 25_000_000,
          byokPlatformFeeMonthMicros: 0,
          currency: "usd",
          updatedAt: "2026-11-03T19:00:00Z",
          ...(withPlans ? { plan } : {}),
        },
      });
    if (scenario === "own-card" && url.pathname === "/v1/billing/card-verification") {
      return Response.json({
        accountId,
        required: false,
        verified: false,
        canVerify: canManage,
        ownCardMissing: true,
        card: null,
      });
    }
    if (composer && url.pathname === "/v1/billing/card-verification") {
      return Response.json({
        accountId,
        required: true,
        verified: false,
        canVerify: true,
        card: null,
      });
    }
    if (url.pathname === "/v1/billing/entitlements")
      return Response.json({ accountId, mode: "managed", entitlements: {} });
    if (withPlans && url.pathname === "/v1/billing/subscription/plans")
      return Response.json({
        accountId,
        revision: 1,
        plans: previewPlans,
        plan,
      });
    if (url.pathname === "/v1/billing/receipts") {
      if (scenario === "no-receipts") return Response.json({ receipts: [], nextCursor: null });
      const start = Math.max(
        0,
        previewReceipts.findIndex((receipt) => receipt.id === url.searchParams.get("cursor")) + 1,
      );
      const page = previewReceipts.slice(start, start + 4);
      const last = page.at(-1);
      return Response.json({
        receipts: page,
        nextCursor: last && start + 4 < previewReceipts.length ? last.id : null,
      });
    }
    if (url.pathname === "/v1/billing/alerts") {
      if (method === "PUT") {
        const { accountId: _account, ...changes } = JSON.parse(String(init?.body));
        alerts = { ...alerts, ...changes };
      }
      return Response.json({ accountId, ...alerts });
    }
    if (url.pathname === "/v1/billing/auto-top-up") {
      if (scenario === "unavailable")
        return Response.json(
          { error: { message: "Automatic top-ups are unavailable." } },
          { status: 404 },
        );
      if (method === "PUT") {
        const next = JSON.parse(String(init?.body));
        topUp = {
          ...topUp,
          ...next,
          status: next.enabled ? "ready" : "off",
          failureReason: null,
        };
      }
      return Response.json(topUp);
    }
    if (url.pathname.endsWith("/privacy-settings"))
      return Response.json({ organizationId: accountId, personalWorkspaces: false });
    if (url.pathname.endsWith("/overview"))
      return Response.json({
        organization: { id: accountId, name: "Preview organization" },
        workspaces: [],
      });
    if (url.pathname.endsWith("/members")) return Response.json({ members: [] });
    if (url.pathname.endsWith("/invitations"))
      return Response.json({ invitations: [], nextCursor: null });
    return Response.json(
      { error: { message: "Preview-only endpoint is unavailable." } },
      { status: 404 },
    );
  },
});
const context = {
  client,
  clientConfig: { auth: { mode: "managedSession" } },
  accessKeyVersion: 0,
  authSession: { user: { id: "preview", email: "preview@example.test" } },
  accessContext: {
    mode: "managed",
    subjectId: identity.subjectId,
    defaultAccountId: accountId,
    defaultWorkspaceId: workspaceId,
    workspaceGrants: [],
    accountGrants: [
      {
        accountId,
        subjectId: identity.subjectId,
        role: canManage ? "owner" : "admin",
        permissions: ["billing:read", ...(canManage ? ["billing:manage"] : [])],
      },
    ],
  },
  workspaces: [{ id: workspaceId, accountId, name: "Preview" }],
} as AppContextValue;
Object.assign(window, { creditBillingPreview: { calls } });
function RefusedRequestPreview() {
  const [creditRequired, setCreditRequired] = useState<CreditRequired | null>(null);
  return (
    <>
      <Button
        onClick={() => setCreditRequired({ workspaceId, accountId, code: "api_credits_required" })}
      >
        Ask about the meeting
      </Button>
      <CreditRequiredGate
        creditRequired={creditRequired}
        setCreditRequired={setCreditRequired}
        accessContext={context.accessContext}
      />
    </>
  );
}

const rootRoute = createRootRoute({
  component: () => (
    <AppContext.Provider value={context}>
      <TooltipProvider>
        <OrganizationDirectoryProvider
          client={client}
          identity={identity}
          actorRole={canManage ? "owner" : "admin"}
          managedSession
          singleUser={false}
          accessibleWorkspaceIds={new Set([workspaceId])}
          onAuthorityChanged={() => {}}
          onCreateWorkspace={async () => null}
          onDeleteWorkspace={async () => {}}
        >
          <main data-canvas className="h-dvh overflow-y-auto bg-canvas px-6 py-8 text-fg">
            <div className="mx-auto max-w-[960px]">
              <p className="mb-4 text-xs text-fg-muted">
                Implementation preview · Sample data · No payments
              </p>
              <h1 className="mb-6 text-xl font-semibold">
                {refusal ? "Meeting" : composer ? "New chat" : inbox ? "Inbox" : "Billing & usage"}
              </h1>
              <SectionVariantProvider variant="group">
                {refusal ? (
                  <RefusedRequestPreview />
                ) : inbox ? (
                  <BillingInboxSection
                    groups={groupBillingNotices(inboxNotices)}
                    workspaces={[{ id: workspaceId, accountId }]}
                    onOpen={() => {}}
                    onDismiss={() => {}}
                  />
                ) : composer ? (
                  <EmptyCreditsNotice
                    accountId={accountId}
                    workspaceId={workspaceId}
                    canBuyCredits
                    canReadBilling
                  />
                ) : (
                  <OrganizationBillingPage
                    identity={identity}
                    canReadBilling
                    canManageBilling={canManage}
                    canManageAutomaticTopUp={canManage}
                  />
                )}
              </SectionVariantProvider>
            </div>
          </main>
        </OrganizationDirectoryProvider>
      </TooltipProvider>
    </AppContext.Provider>
  ),
});
createRoot(document.getElementById("root")!).render(
  <PurchasePresentationProvider showPurchasePrompts={!iosAppContext}>
    <RouterProvider router={createRouter({ routeTree: rootRoute })} />
  </PurchasePresentationProvider>,
);
