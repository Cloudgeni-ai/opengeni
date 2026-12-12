// Organization settings: General, People, Workspaces, Models, Integrations, Insights, Billing, Developer and Security & data.
// They render inside the settings shell's Organization section
// (components/settings/workspace-settings-shell.tsx); pages this person can't
// use are hidden from the rail (lib/organization-settings-access.ts).
import { t } from "@opengeni/react/app/lib/console-text";
import { useNavigate } from "@tanstack/react-router";
import { PlusIcon, UserPlusIcon } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";

import type { ReturnTo } from "@opengeni/react/app/lib/return-to";
import type { ModelsView } from "@opengeni/react/app/lib/models-route";
import { OrganizationBillingPage } from "@/components/organization/billing-page";
import { OrganizationGeneralPage } from "@/components/organization/general-page";
import { useSettingsPlaceLabel, useSettingsPlaceTabs } from "@/components/settings/settings-places";
import {
  OrganizationDirectoryProvider,
  useOptionalOrganizationDirectory,
} from "@/components/organization/organization-directory";
import { useOrganizationNavigation } from "@/components/organization/organization-nav";
import {
  OrganizationPeoplePage,
  type ConsoleRolesView,
} from "@/components/organization/people-page";
import { OrganizationSecurityPage } from "@/components/organization/security-page";
import { OrganizationWorkspacesPage } from "@/components/organization/workspaces-page";
import { OrganizationIntegrationsSection } from "@/components/organization-integrations-section";
import { OrganizationConnectors } from "@/components/organization-connectors";
import type { ConnectorLocation } from "@/lib/organization-route";
import { SectionStack } from "@opengeni/react/ui/section";
import {
  organizationSettingsDescription,
  organizationSettingsLabel,
} from "@/components/settings/organization-settings-pages";
import { Button } from "@opengeni/react/ui/button";
import { DetailPage, DetailPageHeader } from "@opengeni/react/ui/detail-page";
import { FLUSH_DETAIL_PAGE_CLASS } from "@opengeni/react/ui/flush-form-page";
import { PageHeader } from "@opengeni/react/ui/page-header";
import { Skeleton } from "@opengeni/react/ui/skeleton";
import { useAppContext } from "@opengeni/react/app/app-context";
import { useShowPurchasePrompts } from "@opengeni/react/app/lib/purchase-presentation";
import { orgLabel } from "@opengeni/react/app/lib/org";
import {
  canInviteOrganizationRole,
  organizationAdminIdentityKey,
  type OrganizationAdminIdentity,
  type OrganizationAdminSection,
} from "@opengeni/react/app/lib/organization-admin";
import {
  organizationSettingsAccess,
  resolveOrganizationSettingsSection,
} from "@/lib/organization-settings-access";
import type { OrganizationView } from "@/lib/organization-route";
import { useOrganizationWorkspaces } from "@/components/models/connect-audience";
import type { DeveloperLocation } from "@/lib/developer-route";
import { openSettingsDestination } from "@/lib/open-settings-destination";
import type { SharedPlace } from "@/components/settings/shared-overview-model";
import { hiddenPersonalWorkspaceIds } from "@opengeni/react/app/lib/managed-self-context";
import {
  completeWorkspaceDeletionFollowUp,
  deleteOrganizationWorkspaceWithReconciliation,
} from "@opengeni/react/app/lib/workspace-deletion";
import type { OrganizationMembershipRole } from "@opengeni/react/app/types";
import { useConsoleMemberRoles } from "@/lib/console-access";
import { useOrgAgentsFlag } from "@/lib/organization-agents";

const CheckoutCreditsCelebration = lazy(async () => {
  const module =
    await import("@opengeni/react/app/components/credits/checkout-credits-celebration");
  return { default: module.CheckoutCreditsCelebration };
});

const OrganizationDeveloperIntegrations = lazy(async () => {
  const module = await import("@/components/workspace-developer-settings");
  return { default: module.OrganizationDeveloperIntegrations };
});

const LazyOrganizationConnectedAgents = lazy(async () => {
  const module = await import("@/components/organization-access/organization-connected-agents");
  return { default: module.OrganizationConnectedAgents };
});

const LazyOrganizationPersonalApiKeys = lazy(async () => {
  const module = await import("@/components/organization-access/personal-api-keys");
  return { default: module.OrganizationPersonalApiKeys };
});
const LazyOrganizationServiceAccounts = lazy(async () => {
  const module = await import("@/components/organization-access/organization-service-accounts");
  return { default: module.OrganizationServiceAccounts };
});

const LazyOrganizationInsightsPage = lazy(async () => {
  const module = await import("@/components/organization/insights-page");
  return { default: module.OrganizationInsightsPage };
});
const LazyOrganizationModelsSection = lazy(async () => {
  const module = await import("@/components/models/organization-models-section");
  return { default: module.OrganizationModelsSection };
});
const LazyOrganizationApiKeysSection = lazy(async () => {
  const module = await import("@/components/organization-api-keys-section");
  return { default: module.OrganizationApiKeysSection };
});
const LazySharedOverview = lazy(async () => {
  const module = await import("@/components/settings/shared-overview");
  return { default: module.SharedOverview };
});

// A Stripe return is a full page load, so one report per outcome per document
// is one report per return, even when an effect runs twice.
const reportedCheckoutReturns = new Set<string>();
function takeCheckoutReturn(outcome: string): boolean {
  if (reportedCheckoutReturns.has(outcome)) return false;
  reportedCheckoutReturns.add(outcome);
  return true;
}

export function OrgSettingsRoute({
  workspaceId,
  checkout,
  checkoutSession,
  section: requestedSection,
  modelsAccount,
  modelsView,
  returnTo,
  organizationView,
  person,
  invitation,
  workspace,
  developer,
  connectedAgent,
  autoConnectIssuer,
  connectors,
  insights,
}: {
  workspaceId: string;
  /** Insights: the dashboard selection from the URL and how to change it. */
  insights?:
    | {
        search: Record<string, string>;
        onSearchChange: (next: Record<string, string | undefined>) => void;
      }
    | undefined;
  /** Developer: the webhook or provider page, or form, that is open. */
  developer?: DeveloperLocation | undefined;
  /** Connected agents: the agent whose page is open. */
  connectedAgent?: string | undefined;
  /** Connected agents: Set up auto-connect ("new"), or an auto-connect issuer's page. */
  autoConnectIssuer?: string | undefined;
  /** Integrations: Add connector, or an organization connector's page or form. */
  connectors?: ConnectorLocation | undefined;
  checkout?: "success" | "cancelled";
  /** Stripe's session id on a same-tab return; its credits are celebrated once they land. */
  checkoutSession?: string | undefined;
  section?: OrganizationAdminSection;
  /** Models: the account page that is open. */
  modelsAccount?: string | undefined;
  /** Models: the form page that is open. */
  modelsView?: ModelsView | undefined;
  /** Where a cross-scope link came from; the back link returns there. */
  returnTo?: ReturnTo | undefined;
  /** People or Workspaces: the form page that is open. */
  organizationView?: OrganizationView | undefined;
  /** People: the person whose page is open (organization membership id). */
  person?: string | undefined;
  /** People: the invitation whose page is open. */
  invitation?: string | undefined;
  /**
   * Workspaces: the workspace whose page is open. Models: the workspace whose
   * model page is open, or that a page was opened from. Billing: the workspace
   * whose budget page is open.
   */
  workspace?: string | undefined;
}) {
  const context = useAppContext();
  const showPurchasePrompts = useShowPurchasePrompts();
  const navigate = useNavigate();
  const client = context.client;
  const activeWorkspace =
    context.workspaces.find((candidate) => candidate.id === workspaceId) ?? null;
  const accountId = activeWorkspace?.accountId ?? "";
  const fallbackLabel = accountId
    ? orgLabel(t, accountId, context.accessContext.accountGrants)
    : "Organization";
  // The same rule decides which pages the settings rail lists.
  const {
    actorRole,
    singleUser,
    organizationAdministratorSession,
    canReadBilling,
    canManageBilling,
    canManageUnusualSpendAlerts,
    canManageAutomaticTopUp,
    canManageOrganizationApiKeys,
    canManageOwnerLevelApiKeys,
    canManageOrganizationIntegrations,
    canMakeServiceAccountAdmin,
    administrator,
    modelsAdministrator,
    administeredWorkspaceIds,
    visibleSections,
  } = organizationSettingsAccess({
    accessContext: context.accessContext,
    clientConfig: context.clientConfig,
    accountId,
  });
  const section: OrganizationAdminSection = resolveOrganizationSettingsSection(
    requestedSection,
    visibleSections,
  );

  const adminIdentity = useMemo<OrganizationAdminIdentity>(
    () => ({
      principalGeneration: context.accessKeyVersion,
      subjectId: context.accessContext.subjectId,
      organizationId: accountId,
      workspaceId,
    }),
    [accountId, context.accessContext.subjectId, context.accessKeyVersion, workspaceId],
  );
  const identityKey = organizationAdminIdentityKey(adminIdentity);
  const accessibleWorkspaceIds = useMemo(
    () => new Set(context.workspaces.map((candidate) => candidate.id)),
    [context.workspaces],
  );

  // Confirm the Stripe checkout outcome the /billing return redirect forwarded
  // here. Credits post via the asynchronous webhook, so success is phrased as
  // "shortly" rather than implying the balance already reflects the top-up.
  // The outcome is one-shot: it is dropped from the URL right away so a reload,
  // back navigation, or bookmark neither repeats the toast nor re-counts the
  // funnel event. The Stripe return is a full page load, so the event waits for
  // the analytics module instead of the not-yet-installed observer shim.
  useEffect(() => {
    if (!checkout || !showPurchasePrompts) return;
    if (takeCheckoutReturn(checkout)) {
      void import("@/lib/analytics")
        .then(({ captureAnalyticsEvent }) =>
          captureAnalyticsEvent(
            checkout === "success" ? "checkout_completed" : "checkout_cancelled",
          ),
        )
        .catch(() => undefined);
    }
    if (checkout === "success") {
      // With the session id, the celebration below names the real amount.
      if (!checkoutSession) {
        toast.success("Payment received", {
          description: "Your credits will appear shortly.",
        });
      }
    } else {
      toast("Checkout cancelled", { description: "No charge was made." });
    }
    void navigate({
      to: "/workspaces/$workspaceId/organization",
      params: { workspaceId },
      search: requestedSection ? { section: requestedSection } : {},
      replace: true,
    });
  }, [checkout, checkoutSession, navigate, requestedSection, showPurchasePrompts, workspaceId]);
  // Kept past the URL cleanup above, which drops the session id right away.
  const [celebratedCheckout] = useState(() =>
    showPurchasePrompts ? (checkoutSession ?? null) : null,
  );

  const createWorkspace = useCallback(
    async (name: string, operationId: string): Promise<string | null> => {
      if (singleUser) {
        const created = await context.createWorkspace({ accountId, name });
        if (!created) throw new Error("The workspace wasn't created. Try again.");
        return created.id;
      }
      const created = await client.createOrganizationWorkspace(accountId, { name, operationId });
      await context.revalidatePrincipalAccess();
      return created.id;
    },
    [accountId, client, context, singleUser],
  );

  const deleteWorkspace = useCallback(
    async (deletedId: string) => {
      let remaining: readonly { id: string }[] = context.workspaces.filter(
        (candidate) => candidate.accountId === accountId && candidate.id !== deletedId,
      );
      if (singleUser) {
        const deleted = await context.deleteWorkspace(deletedId);
        if (!deleted) throw new Error("The workspace wasn't deleted. Try again.");
      } else {
        const overview = await deleteOrganizationWorkspaceWithReconciliation({
          client,
          organizationId: accountId,
          workspaceId: deletedId,
        });
        if (overview) remaining = overview.workspaces.filter((each) => each.id !== deletedId);
      }
      // The URL is anchored on a workspace; leave it when that's the one deleted.
      const next =
        deletedId === workspaceId
          ? (remaining.find((each) => accessibleWorkspaceIds.has(each.id)) ??
            context.workspaces.find((each) => each.id !== deletedId) ??
            null)
          : { id: workspaceId };
      const followUp = await completeWorkspaceDeletionFollowUp({
        refreshAccess: async () => {
          if (!singleUser) await context.revalidatePrincipalAccess();
        },
        navigate: async () => {
          if (next) {
            await navigate({
              to: "/workspaces/$workspaceId/organization",
              params: { workspaceId: next.id },
              search: { section: "workspaces" },
              replace: true,
            });
          } else {
            await navigate({ to: "/", replace: true });
          }
        },
      });
      if (followUp.status === "failed") {
        toast.warning("Workspace deleted, but the page may be out of date", {
          description: "Reload to refresh your workspace access.",
        });
      }
    },
    [accessibleWorkspaceIds, accountId, client, context, navigate, singleUser, workspaceId],
  );

  // A webhook or provider page, or a form, brings its own back link and title.
  // Create API key may name a service account to hold the key; that is the key
  // form, not the service account's page.
  const keyServiceAccount = organizationView === "new-key" ? developer?.serviceAccount : undefined;
  const serviceAccountsLocation =
    developer?.view === "new-service-account"
      ? { view: "new-service-account" as const }
      : developer?.serviceAccount && !keyServiceAccount
        ? { serviceAccount: developer.serviceAccount }
        : null;
  const developerSubPage = Boolean(
    developer?.view || developer?.webhook || serviceAccountsLocation,
  );
  // Personal API keys belong to the people who create them, so any signed-in
  // member sees their own; keys and services have none.
  const showConnectedAgents =
    Boolean(accountId) &&
    context.clientConfig.productAccessMode === "managed" &&
    context.accessContext.subjectId.startsWith("user:");
  // Shared workspaces for an API key's "Only selected workspaces".
  const organizationWorkspaces = useOrganizationWorkspaces(
    client,
    accountId,
    section === "developer" && canManageOrganizationApiKeys && Boolean(accountId),
  );
  const listServiceAccounts = useCallback(
    async () => (await client.listOrganizationServiceAccounts(accountId)).serviceAccounts,
    [accountId, client],
  );
  const navigateDeveloper = (next: DeveloperLocation) =>
    void navigate({
      to: "/workspaces/$workspaceId/organization",
      params: { workspaceId },
      search: { section: "developer", ...next },
    });
  const navigateConnectedAgents = (next: { agent?: string; issuer?: string }) =>
    void navigate({
      to: "/workspaces/$workspaceId/organization",
      params: { workspaceId },
      search: {
        section: "agents",
        ...(next.agent ? { agent: next.agent } : next.issuer ? { issuer: next.issuer } : {}),
      },
    });
  const navigateConnectors = (next: ConnectorLocation) =>
    void navigate({
      to: "/workspaces/$workspaceId/organization",
      params: { workspaceId },
      search: {
        section: "integrations",
        ...(next.kind === "new"
          ? { view: "new-connector" as const }
          : next.kind === "connector"
            ? { connector: next.connectorId, ...(next.view === "page" ? {} : { view: next.view }) }
            : {}),
      },
    });
  // Organization connectors are administered by organization owners and admins,
  // like the integration policy beside them.
  const integrationsAdministrator =
    organizationAdministratorSession &&
    Boolean(accountId) &&
    (actorRole === "owner" || actorRole === "admin");
  const connectorPage =
    integrationsAdministrator && connectors !== undefined && connectors.kind !== "list";
  // People shows a small "Console: Viewer" label for members with a Console role.
  // Console roles exist only where Console agents are on for the organization.
  const peopleConsoleRoles = section === "people" && integrationsAdministrator;
  const orgAgentsOn = useOrgAgentsFlag(client, peopleConsoleRoles ? accountId || null : null);
  const memberRoles = useConsoleMemberRoles(
    client,
    accountId || null,
    peopleConsoleRoles && orgAgentsOn === true,
  );
  const appConsoleRoles = useMemo<ConsoleRolesView | undefined>(
    () =>
      memberRoles.data && orgAgentsOn === true
        ? { mode: "app", roles: memberRoles.data.roles }
        : undefined,
    [memberRoles.data, orgAgentsOn],
  );
  // Models is for owners and admins, account administrators (a key or service
  // with account:admin) and signed-in members; anyone else gets a plain refusal.
  const modelsRefused = requestedSection === "models" && !visibleSections.has("models");
  const showInsights = section === "insights" && !modelsRefused;

  const subPage =
    // A workspace picked in "Models for" is a scope of the same page, so it keeps the header.
    (section === "models" && Boolean(modelsAccount || modelsView)) ||
    (section === "people" && Boolean(person || invitation || organizationView)) ||
    (section === "workspaces" && Boolean(workspace || organizationView)) ||
    (section === "developer" && (organizationView === "new-key" || developerSubPage)) ||
    (section === "agents" && Boolean(connectedAgent || autoConnectIssuer)) ||
    (section === "integrations" && connectorPage) ||
    // Opened from another scope (a workspace's Models): Billing brings its own back link.
    // A workspace's budget page brings its own back link and title too.
    (section === "billing" && Boolean(returnTo || workspace));

  const checkoutCelebration =
    celebratedCheckout && accountId && canReadBilling ? (
      <Suspense fallback={null}>
        <CheckoutCreditsCelebration
          client={client}
          accountId={accountId}
          checkoutSessionId={celebratedCheckout}
        />
      </Suspense>
    ) : null;

  return (
    <OrganizationDirectoryProvider
      key={identityKey}
      client={client}
      identity={adminIdentity}
      actorRole={actorRole}
      managedSession={organizationAdministratorSession}
      singleUser={singleUser}
      accessibleWorkspaceIds={accessibleWorkspaceIds}
      youLabel={context.accessContext.subjectLabel ?? null}
      onAuthorityChanged={context.revalidatePrincipalAccess}
      onCreateWorkspace={createWorkspace}
      onDeleteWorkspace={deleteWorkspace}
    >
      {checkoutCelebration}
      {showInsights ? (
        <Suspense fallback={null}>
          <OrganizationInsightsWithName
            organizationId={accountId}
            fallbackLabel={fallbackLabel}
            anchorWorkspaceId={workspaceId}
            canRead={canReadBilling}
            search={insights?.search ?? {}}
            onSearchChange={(next) => insights?.onSearchChange(next)}
          />
        </Suspense>
      ) : null}
      {showInsights ? null : (
        <OrganizationSettingsFrame
          workspaceId={workspaceId}
          fallbackLabel={fallbackLabel}
          section={modelsRefused ? "models" : section}
          hideDescription={modelsRefused}
          hideHeader={subPage}
          actorRole={actorRole}
        >
          {modelsRefused ? (
            <p className="m-0 text-sm leading-5 text-fg-muted">
              Only admins manage models. Ask an admin to add one.
            </p>
          ) : null}

          {/* Owners and admins rename the organization; a direct link says who can. */}
          {!modelsRefused && section === "general" ? (
            administrator ? (
              <OrganizationGeneralPage />
            ) : (
              <p className="m-0 text-sm leading-5 text-fg-muted">
                Only admins manage the organization.
              </p>
            )
          ) : null}

          {!modelsRefused && section === "people" ? (
            <OrganizationPeoplePage
              workspaceId={workspaceId}
              person={person}
              invitation={invitation}
              view={organizationView === "invite" ? "invite" : undefined}
              canManageBilling={canManageBilling}
              consoleRoles={appConsoleRoles}
            />
          ) : null}

          {!modelsRefused && section === "workspaces" ? (
            <OrganizationWorkspacesPage
              workspaceId={workspaceId}
              workspace={workspace}
              view={organizationView === "new-workspace" ? "new-workspace" : undefined}
              returnTo={returnTo}
              onEnterWorkspace={(createdId) => {
                context.resetSessionView();
                void navigate({
                  to: "/workspaces/$workspaceId/sessions",
                  params: { workspaceId: createdId },
                });
              }}
            />
          ) : null}

          {!modelsRefused && section === "models" ? (
            <Suspense fallback={<Skeleton className="h-48 w-full rounded-lg" />}>
              <OrganizationModelsSectionWithName
                key={`${identityKey}:models`}
                anchorWorkspaceId={workspaceId}
                organizationId={accountId}
                fallbackLabel={fallbackLabel}
                administrator={modelsAdministrator}
                personAdministrator={administrator}
                administeredWorkspaceIds={administeredWorkspaceIds}
                workspace={workspace}
                account={modelsAccount}
                view={modelsView}
              />
            </Suspense>
          ) : null}

          {!modelsRefused && section === "shared" ? (
            <Suspense fallback={<Skeleton className="h-48 w-full rounded-lg" />}>
              <SharedOverviewSection
                key={`${identityKey}:shared`}
                workspaceId={workspaceId}
                fallbackLabel={fallbackLabel}
                canOpenDeveloper={canManageOrganizationApiKeys}
              />
            </Suspense>
          ) : null}

          {!modelsRefused && section === "integrations" ? (
            // One position for the connectors, so moving between the list and a
            // connector's page keeps what was loaded.
            <SectionStack>
              {integrationsAdministrator ? (
                <OrganizationConnectors
                  key={`${identityKey}:connectors`}
                  client={client}
                  organizationId={accountId}
                  organizationName={fallbackLabel}
                  workspaceId={workspaceId}
                  location={connectorPage && connectors ? connectors : { kind: "list" }}
                  onNavigate={navigateConnectors}
                />
              ) : null}
              {connectorPage ? null : (
                <OrganizationIntegrationsSection
                  key={`${identityKey}:integrations`}
                  client={client}
                  identity={adminIdentity}
                  actorRole={actorRole}
                  managedSession={organizationAdministratorSession}
                />
              )}
            </SectionStack>
          ) : null}

          {!modelsRefused && section === "agents" ? (
            <Suspense fallback={<Skeleton className="h-48 w-full rounded-lg" />}>
              <LazyOrganizationConnectedAgents
                key={`${identityKey}:connected-agents`}
                client={client}
                organizationId={accountId}
                organizationName={fallbackLabel}
                location={
                  connectedAgent
                    ? { agent: connectedAgent }
                    : autoConnectIssuer
                      ? { issuer: autoConnectIssuer }
                      : {}
                }
                onNavigate={navigateConnectedAgents}
                {...(canManageOrganizationApiKeys
                  ? {
                      onCreateApiKey: () =>
                        void navigate({
                          to: "/workspaces/$workspaceId/organization",
                          params: { workspaceId },
                          search: { section: "developer", view: "new-key" },
                        }),
                    }
                  : {})}
              />
            </Suspense>
          ) : null}

          {!modelsRefused &&
          section === "developer" &&
          showConnectedAgents &&
          developer?.view === "new-personal-key" ? (
            <Suspense fallback={<Skeleton className="h-48 w-full rounded-lg" />}>
              <LazyOrganizationPersonalApiKeys
                key={`${identityKey}:personal-api-keys`}
                client={client}
                organizationId={accountId}
                organizationName={fallbackLabel}
                location={{ view: "new-personal-key" }}
                onNavigate={navigateDeveloper}
              />
            </Suspense>
          ) : !modelsRefused &&
            section === "developer" &&
            canManageOrganizationApiKeys &&
            serviceAccountsLocation ? (
            <Suspense fallback={<Skeleton className="h-48 w-full rounded-lg" />}>
              <LazyOrganizationServiceAccounts
                key={`${identityKey}:service-accounts`}
                client={client}
                organizationId={accountId}
                canMakeAdmin={canMakeServiceAccountAdmin}
                memberLevelOnly={!canManageOwnerLevelApiKeys}
                location={serviceAccountsLocation}
                onNavigate={navigateDeveloper}
                onCreateKey={(serviceAccount) =>
                  void navigate({
                    to: "/workspaces/$workspaceId/organization",
                    params: { workspaceId },
                    search: { section: "developer", view: "new-key", serviceAccount },
                  })
                }
              />
            </Suspense>
          ) : !modelsRefused && section === "developer" && developerSubPage ? (
            <Suspense fallback={<Skeleton className="h-48 w-full rounded-lg" />}>
              <OrganizationDeveloperIntegrations
                key={`${identityKey}:developer-integrations`}
                client={client}
                organizationId={accountId}
                canManage={canManageOrganizationIntegrations}
                location={developer}
                onNavigate={navigateDeveloper}
              />
            </Suspense>
          ) : !modelsRefused && section === "developer" ? (
            <div className="flex min-w-0 flex-col gap-8">
              {organizationView !== "new-key" && showConnectedAgents ? (
                <Suspense fallback={<Skeleton className="h-48 w-full rounded-lg" />}>
                  <LazyOrganizationPersonalApiKeys
                    key={`${identityKey}:personal-api-keys`}
                    client={client}
                    organizationId={accountId}
                    organizationName={fallbackLabel}
                    location={{}}
                    onNavigate={navigateDeveloper}
                  />
                </Suspense>
              ) : null}
              {organizationView !== "new-key" && canManageOrganizationApiKeys && accountId ? (
                <Suspense fallback={<Skeleton className="h-48 w-full rounded-lg" />}>
                  <LazyOrganizationServiceAccounts
                    key={`${identityKey}:service-accounts`}
                    client={client}
                    organizationId={accountId}
                    canMakeAdmin={canMakeServiceAccountAdmin}
                    memberLevelOnly={!canManageOwnerLevelApiKeys}
                    location={{}}
                    onNavigate={navigateDeveloper}
                    onCreateKey={(serviceAccount) =>
                      void navigate({
                        to: "/workspaces/$workspaceId/organization",
                        params: { workspaceId },
                        search: { section: "developer", view: "new-key", serviceAccount },
                      })
                    }
                  />
                </Suspense>
              ) : null}
              <Suspense fallback={<Skeleton className="h-48 w-full rounded-lg" />}>
                <LazyOrganizationApiKeysSection
                  key={`${identityKey}:organization-api-keys`}
                  organizationId={accountId}
                  canManage={canManageOrganizationApiKeys && Boolean(accountId)}
                  memberLevelOnly={!canManageOwnerLevelApiKeys}
                  creatorGrants={{
                    organizationId: accountId,
                    accountGrants: context.accessContext.accountGrants,
                    workspaceGrants: context.accessContext.workspaceGrants,
                  }}
                  view={organizationView === "new-key" ? "new-key" : undefined}
                  onViewChange={(view) =>
                    void navigate({
                      to: "/workspaces/$workspaceId/organization",
                      params: { workspaceId },
                      search: view ? { section: "developer", view } : { section: "developer" },
                    })
                  }
                  listApiKeys={async () => await client.listOrganizationApiKeys(accountId)}
                  createApiKey={async (request) =>
                    await client.createOrganizationApiKey(accountId, request)
                  }
                  deleteApiKey={async (apiKeyId) =>
                    await client.deleteOrganizationApiKey(accountId, apiKeyId)
                  }
                  workspaces={organizationWorkspaces.workspaces}
                  listServiceAccounts={listServiceAccounts}
                  {...(keyServiceAccount ? { initialServiceAccountId: keyServiceAccount } : {})}
                />
              </Suspense>
              {organizationView !== "new-key" && canManageOrganizationIntegrations && accountId ? (
                <Suspense fallback={<Skeleton className="h-48 w-full rounded-lg" />}>
                  <OrganizationDeveloperIntegrations
                    key={`${identityKey}:developer-integrations`}
                    client={client}
                    organizationId={accountId}
                    canManage
                    location={{}}
                    onNavigate={navigateDeveloper}
                  />
                </Suspense>
              ) : null}
            </div>
          ) : null}

          {!modelsRefused && section === "billing" ? (
            <BillingSection returnTo={workspace ? undefined : returnTo}>
              <OrganizationBillingPage
                key={`${identityKey}:billing`}
                identity={adminIdentity}
                canReadBilling={canReadBilling}
                canManageBilling={canManageBilling}
                canManageUnusualSpendAlerts={canManageUnusualSpendAlerts}
                canManageAutomaticTopUp={canManageAutomaticTopUp}
                budgetWorkspaceId={workspace}
              />
            </BillingSection>
          ) : null}

          {!modelsRefused && section === "security" ? <OrganizationSecurityPage /> : null}
        </OrganizationSettingsFrame>
      )}
    </OrganizationDirectoryProvider>
  );
}

/**
 * The page header and body of one organization page, with the organization's
 * real name once it has loaded. The settings shell around it draws the rail.
 */
function OrganizationSettingsFrame({
  workspaceId,
  fallbackLabel,
  section,
  hideHeader,
  hideDescription = false,
  actorRole,
  children,
}: {
  workspaceId: string;
  fallbackLabel: string;
  section: OrganizationAdminSection;
  /** The page only says who can use it, so its usual subtitle would mislead. */
  hideDescription?: boolean;
  /** A sub-page (a person, a workspace, a form) brings its own back link and title. */
  hideHeader: boolean;
  actorRole: OrganizationMembershipRole | null;
  children: ReactNode;
}) {
  const directory = useOptionalOrganizationDirectory();
  const showPurchasePrompts = useShowPurchasePrompts();
  const nav = useOrganizationNavigation(workspaceId);
  const organizationLabel = directory?.overview.value?.organization.name ?? fallbackLabel;
  const placeTabs = useSettingsPlaceTabs();
  // A tab of a place (Billing › Usage) is headed by the place, like workspace pages.
  const placeLabel = useSettingsPlaceLabel();
  let actions: ReactNode = null;
  if (section === "people" && canInviteOrganizationRole(actorRole, "member")) {
    actions = (
      <Button type="button" onClick={nav.openInvite} className="pointer-coarse:h-11">
        <UserPlusIcon aria-hidden="true" />
        Invite people
      </Button>
    );
  } else if (section === "workspaces" && directory?.canAdminister) {
    actions = (
      <Button type="button" onClick={nav.openNewWorkspace} className="pointer-coarse:h-11">
        <PlusIcon aria-hidden="true" />
        New workspace
      </Button>
    );
  }
  const body = <div className="grid min-w-0 gap-8 text-left">{children}</div>;
  // One tree shape with or without the header: opening a sub-page (a Models
  // account) must not remount the section and repeat its live provider reads.
  return (
    <>
      {hideHeader ? null : (
        <PageHeader
          title={placeLabel ?? organizationSettingsLabel(section)}
          description={
            hideDescription
              ? undefined
              : section === "billing" && !showPurchasePrompts
                ? "Your plan, credit balance and workspace budgets."
                : organizationSettingsDescription(
                    section,
                    organizationLabel,
                    directory?.canAdminister ?? true,
                  )
          }
          actions={actions}
          tabs={placeTabs}
        />
      )}
      <div className={hideHeader ? undefined : "mt-6"}>{body}</div>
    </>
  );
}

/** Billing, with a back link to where a cross-scope link came from ("Design preview · Models"). */
function BillingSection({
  returnTo,
  children,
}: {
  returnTo: ReturnTo | undefined;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  if (!returnTo) return <>{children}</>;
  return (
    <DetailPage
      back={{ label: returnTo.label, onClick: () => void navigate({ href: returnTo.path }) }}
      className={FLUSH_DETAIL_PAGE_CLASS}
    >
      <DetailPageHeader title="Billing" />
      <div className="mt-6 min-w-0">{children}</div>
    </DetailPage>
  );
}

/** Insights, named with the organization's real name once it has loaded. */
function OrganizationInsightsWithName({
  fallbackLabel,
  ...props
}: {
  organizationId: string;
  fallbackLabel: string;
  anchorWorkspaceId: string;
  canRead: boolean;
  search: Record<string, string>;
  onSearchChange: (next: Record<string, string | undefined>) => void;
}) {
  const directory = useOptionalOrganizationDirectory();
  return (
    <LazyOrganizationInsightsPage
      {...props}
      organizationName={directory?.overview.value?.organization.name ?? fallbackLabel}
    />
  );
}

/** Models, named with the organization's real name once it has loaded. */
function OrganizationModelsSectionWithName({
  fallbackLabel,
  ...props
}: {
  anchorWorkspaceId: string;
  organizationId: string;
  fallbackLabel: string;
  administrator: boolean;
  personAdministrator: boolean;
  administeredWorkspaceIds: readonly string[];
  workspace: string | undefined;
  account: string | undefined;
  view: ModelsView | undefined;
}) {
  const directory = useOptionalOrganizationDirectory();
  return (
    <LazyOrganizationModelsSection
      {...props}
      organizationName={directory?.overview.value?.organization.name ?? fallbackLabel}
    />
  );
}

/**
 * Shared, with the organization's workspaces named: where each vault works,
 * and which of those workspaces the viewer can open it in.
 */
function SharedOverviewSection({
  workspaceId,
  fallbackLabel,
  canOpenDeveloper,
}: {
  workspaceId: string;
  fallbackLabel: string;
  canOpenDeveloper: boolean;
}) {
  const context = useAppContext();
  const navigate = useNavigate();
  const directory = useOptionalOrganizationDirectory();
  const overview = directory?.overview.value ?? null;
  const place = useMemo<SharedPlace>(() => {
    const anchor = context.workspaces.find((candidate) => candidate.id === workspaceId) ?? null;
    const accountId = anchor?.accountId ?? "";
    const inOrganization = context.workspaces.filter(
      (candidate) => candidate.accountId === accountId,
    );
    // A Personal workspace the organization turned off is never opened.
    const hidden = hiddenPersonalWorkspaceIds(context.managedSelfContext);
    const personalWorkspace = inOrganization.find(
      (candidate) => candidate.kind === "personal" && !hidden.has(candidate.id),
    );
    return {
      workspaceId,
      workspaceName: anchor?.name ?? "this workspace",
      personal: anchor?.kind === "personal",
      workspaces:
        overview?.workspaces ?? inOrganization.filter((candidate) => candidate.kind !== "personal"),
      accessibleWorkspaceIds: new Set(inOrganization.map((candidate) => candidate.id)),
      personalWorkspaceId: personalWorkspace?.id ?? null,
    };
  }, [context.managedSelfContext, context.workspaces, overview, workspaceId]);
  return (
    <LazySharedOverview
      client={context.client}
      organizationName={overview?.organization.name ?? fallbackLabel}
      place={place}
      canOpenDeveloper={canOpenDeveloper}
      onOpen={(destination) => openSettingsDestination(navigate, workspaceId, destination)}
    />
  );
}
