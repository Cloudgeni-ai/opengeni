import { AddCustomDialog } from "@/components/capabilities/add-custom-dialog";
import { BundlesSection } from "@/components/capabilities/bundles-section";
import type { ReadyMadeKind } from "@/components/capabilities/capabilities-section";
import { OWNERSHIP_HELP, capabilityDescription } from "@/components/capabilities/capability-copy";
import {
  CapabilityPageSlotContext,
  type CapabilityPageSlotValue,
} from "@/components/capabilities/capability-page-slot";
import { CatalogActionContext, CatalogHeader } from "@/components/capabilities/catalog-header";
import { CatalogItemPage } from "@/components/capabilities/catalog-item-page";
import { ConnectionAccessNotice } from "@/components/capabilities/connection-access-notice";
import { CustomApiSection } from "@/components/capabilities/custom-api-section";
import { IntegrationPage } from "@/components/capabilities/integration-page";
import { OrganizationApiKeyDialog } from "@/components/capabilities/organization-api-key-dialog";
import { PrReviewAutomationCard } from "@/components/capabilities/pr-review-automation-card";
import { type ProviderMode, ProviderPage } from "@/components/capabilities/provider-page";
import { ReadyMadeSection } from "@/components/capabilities/ready-made-section";
import { SetupTabs } from "@/components/capabilities/setup-tabs";
import { SlackConnectionsPage } from "@/components/capabilities/slack-connections-page";
import { PERSONAL_INTEGRATION_SETUP_PERMISSION } from "@opengeni/contracts/personal-integration-setup";
import type { ConnectAction } from "@opengeni/react/app/components/capabilities/capability-detail-sheet";
import type { IntegrationViewModel } from "@opengeni/react/app/components/capabilities/integration-view-model";
import { nativeProviderAvailable } from "@opengeni/react/app/components/capabilities/native-connect-readiness";
import { LoadErrorState } from "@opengeni/react/app/components/common";
import type { CapabilityFormState, ConnectionHealth } from "@opengeni/react/app/lib/capabilities";
import { integrationClassFromDomain } from "@opengeni/react/app/lib/integration-connect-analytics";
import { hasWorkspacePermission } from "@opengeni/react/app/lib/permissions";
import { returnToSearch } from "@opengeni/react/app/lib/return-to";
import { humanizeName } from "@opengeni/react/app/lib/skill-names";
import { cn } from "@opengeni/react/app/lib/utils";
import type {
  CapabilityCatalogItem,
  ConnectionMetadata,
  SocialConnection,
} from "@opengeni/react/app/types";
import { ConnectionCatalog, type ConnectionCatalogService } from "@opengeni/react/connect";
import { Button } from "@opengeni/react/ui/button";
import { CapabilityMark } from "@opengeni/react/ui/capability-page";
import { ConfirmDialog } from "@opengeni/react/ui/confirm-dialog";
import { BackLink, DetailPage } from "@opengeni/react/ui/detail-page";
import { DetailSkeleton } from "@opengeni/react/ui/detail-sheet";
import { EmptyState } from "@opengeni/react/ui/empty-state";
import { ErrorText } from "@opengeni/react/ui/error-text";
import { Notice } from "@opengeni/react/ui/notice";
import { PageHeader } from "@opengeni/react/ui/page-header";
import { SECTION_TITLE_CLASS } from "@opengeni/react/ui/section";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { Toolbar, ToolbarSearch } from "@opengeni/react/ui/toolbar";
import { WindowBarTitleBoundary } from "@opengeni/react/ui/window-bar-title";
import type { ChatClient } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { PlugIcon, PlusIcon } from "lucide-react";
import { toast } from "sonner";
import {
  type Dispatch,
  Fragment,
  type ReactNode,
  type SetStateAction,
  Suspense,
  lazy,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CatalogConnectAccess } from "../../components/capabilities/capability-copy";
import type { IntegrationAdapter } from "../../components/capabilities/use-api-integration-accounts";
import { SKILL_OWNER_FILTER_OPTIONS, SkillsPanel } from "../skills-panel";
import type { CustomApiSetup } from "./custom-api-setup";
import type {
  CapabilitiesCatalogState,
  CapabilitiesDialogs,
  CapabilitiesNavigation,
} from "./page-state";
import { SERVICE_ROW_COPY, providerModeCopy } from "./provider-copy";
import { ConnectedServiceList, TrackedMcpConnectionCard } from "./service-list";

// Custom API creation is a fundamentally different "define a new connector
// from a spec" flow (paste a URL, preview, pick tools, authenticate, create),
// not a catalog connect - its own multi-phase dialog stays lazy since it is
// only needed once a workspace admin opens "Add custom API".
const CustomApiSetupDialog = lazy(async () => {
  const module = await import("@/components/capabilities/custom-api-setup-dialog");
  return { default: module.CustomApiSetupDialog };
});

/** The page itself. */
export function CapabilitiesView({
  workspaceCatalog,
  navigation,
  dialogs,
  customApis,
  workspaceId,
  readyMadeKind,
  logoUrl,
  connectionsRetryable,
  integrationAccess,
  canManageSkills,
  teamsBot,
  slackBotMode,
  integrations,
  connectedServices,
  popularServices,
  communityServices,
  simplifiedApps,
  openIntegrationModel,
  setAuthInspection,
  setAuthInspectionRevision,
  needsAuthInspection,
  selectedItem,
  selectedHealth,
  selectedConnectAccess,
  selectedSetupUnavailable,
  selectedSocialConnections,
  selectedSocialSetupAvailable,
  canManageSocial,
  catalogConnectionAccounts,
  visibleRegistry,
  openItem,
  handleAction,
  removeSelectedSkill,
  submitAddCustom,
  searchRegistry,
  searchReviewed,
  searchCommunity,
  backFrom,
  servicePage,
}: {
  workspaceCatalog: CapabilitiesCatalogState;
  navigation: CapabilitiesNavigation;
  dialogs: CapabilitiesDialogs;
  customApis: CustomApiSetup;
  workspaceId: string;
  readyMadeKind: ReadyMadeKind | undefined;
  logoUrl: (item: CapabilityCatalogItem) => string | null;
  connectionsRetryable: boolean;
  integrationAccess: { add: boolean; manage: boolean; change: boolean };
  canManageSkills: boolean;
  teamsBot: IntegrationAdapter & { visible: boolean; sections: ReactNode };
  slackBotMode: boolean;
  integrations: { dialogs: ReactNode; model: IntegrationViewModel }[];
  connectedServices: ConnectionCatalogService[];
  popularServices: ConnectionCatalogService[];
  communityServices: ConnectionCatalogService[];
  simplifiedApps: { apps: ConnectionCatalogService[]; others: ConnectionCatalogService[] };
  openIntegrationModel: IntegrationViewModel | null;
  setAuthInspection: Dispatch<
    SetStateAction<{
      id: string;
      url: string;
      kind: "none" | "oauth2" | "unknown";
      message?: string | undefined;
    } | null>
  >;
  setAuthInspectionRevision: Dispatch<SetStateAction<number>>;
  needsAuthInspection: boolean;
  selectedItem: CapabilityCatalogItem | null;
  selectedHealth: ConnectionHealth;
  selectedConnectAccess: CatalogConnectAccess | null;
  selectedSetupUnavailable:
    | {
        tone: "failed" | "muted" | "waiting";
        title: string;
        description?: string | undefined;
        action?: { label: string; onClick: () => void; disabled?: boolean | undefined } | undefined;
        onDismiss?: (() => void) | undefined;
      }
    | undefined;
  selectedSocialConnections: SocialConnection[];
  selectedSocialSetupAvailable: boolean;
  canManageSocial: boolean;
  catalogConnectionAccounts: {
    connections: ConnectionMetadata[] | null;
    loadFailed: boolean;
    accessDenied: boolean;
    onRetry: () => void;
    ownReach: { client: ChatClient<OpenGeniBrowserClient>; workspaceId: string };
  };
  visibleRegistry: CapabilityCatalogItem[];
  openItem: (item: CapabilityCatalogItem, registry?: boolean, snapshotFallback?: boolean) => void;
  handleAction: (action: ConnectAction) => Promise<boolean>;
  removeSelectedSkill: () => Promise<boolean>;
  submitAddCustom: (form: CapabilityFormState) => Promise<void>;
  searchRegistry: () => Promise<void>;
  searchReviewed: ConnectionCatalogService[];
  searchCommunity: ConnectionCatalogService[];
  backFrom: (optionId: string) => { label: string; onBack: () => void };
  servicePage: ConnectionCatalogService | null;
}) {
  const {
    context,
    client,
    eventTriggersEnabled,
    publicSkillSources,
    onRuntimeChanged,
    items,
    nativeConnectCatalog,
    connections,
    connectionsAccessDenied,
    slackInstallationBindings,
    loading,
    loadError,
    refresh,
  } = workspaceCatalog;
  const {
    setCatalogActionTarget,
    busyId,
    filter,
    focused,
    automationsTab,
    activeTab,
    moreAppsShown,
    setMoreAppsShown,
    listSearch,
    query,
    setQuery,
    skillOwner,
    setSkillOwner,
    hasQuery,
    catalogScrollRef,
    navigate,
    openKey,
    returnTo,
    goTo,
  } = navigation;
  const {
    accountConnectOpen,
    setAccountConnectOpen,
    catalogScroll,
    captureCatalogScroll,
    sheetOpenerRef,
    integrationOpenerRef,
    capabilityFocusFallbackRef,
    bundlesRef,
    skillsRevision,
    setSkillsRevision,
    canonicalSkills,
    setCanonicalSkills,
    openSkillRef,
    importSkillRef,
    catalogToolbar,
    sheetError,
    setSheetError,
    callbackNotice,
    setCallbackNotice,
    addOpen,
    setAddOpen,
    addError,
    setAddError,
    skillRemoval,
    setSkillRemoval,
    customApi,
    dispatchCustomApi,
    customApiBusyKey,
    customApiOAuthApps,
    customApiSigningIn,
    customApiSavingApp,
    ownKeyFor,
    setOwnKeyFor,
    customApiRemoveTarget,
    setCustomApiRemoveTarget,
    registrySearchOffered,
    registryBusy,
    registrySearched,
    visibleCustomApiInstances,
  } = dialogs;
  const {
    openCustomApi,
    editCustomApi,
    previewCustomApi,
    authenticateCustomApi,
    installCustomApi,
    customApiBack,
    saveCustomApiOAuthApp,
    deleteCustomApiOAuthApp,
    signInCustomApi,
    cancelCustomApiSignIn,
    toggleCustomApiTool,
    previewRemoveCustomApi,
    setOrganizationApiHere,
    addOrganizationApiKey,
    removeCustomApiInstance,
  } = customApis;

  const pageOpen = openKey !== null;
  let detailPage: ReactNode = null;
  if (openIntegrationModel) {
    const back = backFrom(openIntegrationModel.id);
    detailPage =
      openIntegrationModel.id === "slack" ? (
        <SlackConnectionsPage
          key={`${workspaceId}:${context.accessContext?.subjectId ?? ""}`}
          workspaceId={workspaceId}
          items={items}
          connections={connections}
          connectionsLoadFailed={connectionsRetryable}
          bindings={slackInstallationBindings}
          refresh={refresh}
          onRuntimeChanged={onRuntimeChanged}
          backLabel={back.label}
          onBack={back.onBack}
        />
      ) : (
        <IntegrationPage
          model={openIntegrationModel}
          onBack={back.onBack}
          backLabel={back.label}
          setupLabel={
            openIntegrationModel.id === "slack"
              ? slackBotMode
                ? "Add Opengeni to Slack"
                : "Connect your Slack"
              : undefined
          }
        >
          {openIntegrationModel.id === teamsBot.model.id ? teamsBot.sections : null}
        </IntegrationPage>
      );
  } else if (selectedItem) {
    const back = backFrom(selectedItem.id);
    detailPage = (
      <CatalogItemPage
        key={selectedItem.id}
        workspaceId={workspaceId}
        item={selectedItem}
        health={selectedHealth}
        logoSrc={logoUrl(selectedItem)}
        busy={busyId === selectedItem.id}
        errorMessage={sheetError}
        setupUnavailable={selectedSetupUnavailable}
        personalOnly={selectedConnectAccess?.personalOnly === true}
        workspaces={context.workspaces}
        fikenSetup={{
          oauthAvailable: nativeProviderAvailable(nativeConnectCatalog, "fiken-oauth"),
          tokenAvailable: nativeProviderAvailable(nativeConnectCatalog, "fiken-token"),
        }}
        socialConnections={selectedSocialConnections}
        connectionAccounts={{
          ...catalogConnectionAccounts,
          ownReach: {
            ...catalogConnectionAccounts.ownReach,
            // Your login's switch turned this connector on here: show it on.
            onConnectorTurnedOn: (target) => {
              if (target !== workspaceId) return;
              void refresh();
              onRuntimeChanged();
            },
          },
        }}
        accountManagement={{
          viewerSubjectId: context.accessContext?.subjectId ?? null,
          canWrite: hasWorkspacePermission(context.accessContext, workspaceId, "connections:write"),
          canRemoveOwnIn: (accountWorkspaceId) =>
            hasWorkspacePermission(
              context.accessContext,
              accountWorkspaceId,
              PERSONAL_INTEGRATION_SETUP_PERMISSION,
            ) ||
            hasWorkspacePermission(context.accessContext, accountWorkspaceId, "connections:write"),
          canReconnectOwnIn: (accountWorkspaceId) =>
            hasWorkspacePermission(context.accessContext, accountWorkspaceId, "connections:write"),
          onRemove: (connection) =>
            handleAction({ type: "remove_connection", item: selectedItem, connection }),
          onRename: (connection, label) =>
            handleAction({ type: "rename_connection", item: selectedItem, connection, label }),
        }}
        canManageSocial={canManageSocial}
        socialSetupAvailable={selectedSocialSetupAvailable}
        canManageSkills={canManageSkills}
        canTurnOnOrOff={integrationAccess.change}
        onChangeAddress={async (request) => {
          const moved = await client.changeConnectorAddress(workspaceId, selectedItem.id, request);
          await refresh();
          onRuntimeChanged();
          toast.success(`${selectedItem.name} has moved`, {
            description:
              moved.signIn === "sign_in_again"
                ? "Sign in again to use it at the new address."
                : "Chats use the new address from their next message.",
          });
        }}
        readSignIn={async () => {
          const { installations } = await client.listCapabilities(workspaceId);
          const names = installations.find((each) => each.capabilityId === selectedItem.id)?.config
            .headerNames;
          return Array.isArray(names) && names.length > 0 ? "key" : "none";
        }}
        onAction={(action) => void handleAction(action)}
        onConnectAccount={() => setAccountConnectOpen(true)}
        onRetryAuthInspection={
          needsAuthInspection
            ? () => {
                setAuthInspection(null);
                setAuthInspectionRevision((revision) => revision + 1);
              }
            : undefined
        }
        onBack={() => {
          setSheetError(null);
          back.onBack();
        }}
        backLabel={back.label}
      />
    );
  } else if (servicePage) {
    const modes: ProviderMode[] = servicePage.options.map((option) => {
      const copy = providerModeCopy(servicePage.id, option.name);
      return {
        id: option.id,
        title: copy?.title ?? option.name,
        description: copy?.description ?? option.description ?? "",
        status: option.status,
        onOpen: option.onOpen,
      };
    });
    detailPage = (
      <ProviderPage
        name={servicePage.name}
        mark={servicePage.logo}
        description={SERVICE_ROW_COPY[servicePage.id] ?? ""}
        modes={modes}
        onBack={() => goTo(null)}
      />
    );
  } else if (
    pageOpen &&
    (openKey.startsWith("item:") ||
      openKey.startsWith("integration:") ||
      openKey.startsWith("service:"))
  ) {
    detailPage = (
      <DetailPage back={{ label: "Capabilities", onClick: () => goTo(null) }}>
        {loading ? (
          <DetailSkeleton />
        ) : (
          <EmptyState
            variant="page"
            icon={<PlugIcon />}
            title="This isn't available here"
            description="It may have been removed from the catalog, or you may not have access to it."
            action={
              <Button type="button" variant="outline" size="sm" onClick={() => goTo(null)}>
                Back to Capabilities
              </Button>
            }
          />
        )}
      </DetailPage>
    );
  }

  const [pageSlotTarget, setPageSlotTarget] = useState<HTMLDivElement | null>(null);
  const pageSlot = useMemo<CapabilityPageSlotValue>(
    () => ({
      target: pageSlotTarget,
      openKey,
      open: (key, options) => {
        const active = document.activeElement;
        sheetOpenerRef.current =
          active instanceof HTMLElement && active !== document.body ? active : null;
        captureCatalogScroll();
        goTo(key, options?.replace);
      },
      close: (options) => goTo(null, options?.replace),
    }),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- captureCatalogScroll reads refs only
    [pageSlotTarget, openKey, goTo, sheetOpenerRef],
  );

  // Back on the catalog: the same scroll position, focus on the row that opened the page.
  const wasPageOpen = useRef(pageOpen);
  useLayoutEffect(() => {
    if (wasPageOpen.current && !pageOpen) {
      const root = capabilityFocusFallbackRef.current;
      if (root) root.scrollTop = catalogScroll.current;
      const opener = [sheetOpenerRef.current, integrationOpenerRef.current].find(
        (element) => element?.isConnected,
      );
      opener?.focus({ preventScroll: true });
      sheetOpenerRef.current = null;
      integrationOpenerRef.current = null;
    }
    wasPageOpen.current = pageOpen;
  }, [pageOpen, capabilityFocusFallbackRef, catalogScroll, sheetOpenerRef, integrationOpenerRef]);

  return (
    // The app shell (RailShell) hands each route a fixed-height overflow-hidden
    // flex column, so the PAGE never body-scrolls - the route must own its own
    // vertical scroll. This root IS that scroll viewport (min-h-0 so it can
    // shrink inside the flex parent, overflow-y-auto so the tall catalog grid
    // scrolls); the centered max-width column lives inside it.
    <div
      ref={capabilityFocusFallbackRef}
      data-workspace-scroll-owner="self-managed"
      role="region"
      aria-label="Capabilities"
      tabIndex={-1}
      className="min-h-0 flex-1 overflow-y-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-inset"
    >
      <CapabilityPageSlotContext.Provider value={pageSlot}>
        {pageOpen ? detailPage : null}
        <div ref={setPageSlotTarget} data-capability-page-slot="" />
        {/*
          The same frame as every resource page, at the wide catalog width: a
          header with the tab's add action on the right and the tabs under it,
          then the search in a toolbar.
        */}
        <div
          hidden={pageOpen}
          className="mx-auto w-full max-w-[1200px] px-4 pt-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-6 lg:px-8"
        >
          <div className="min-w-0">
            {/*
              The catalog stays mounted, hidden, under the pages it opens: its
              header names the macOS window bar only until an open page does.
              Only the header: skill, plugin and bundle pages render inside
              this tree (portaled out) and take the bar.
            */}
            <WindowBarTitleBoundary fallback>
              {!pageOpen && returnTo ? (
                <BackLink
                  back={{
                    label: returnTo.label,
                    onClick: () => void navigate({ href: returnTo.path }),
                  }}
                />
              ) : null}
              <PageHeader
                icon={<PlugIcon />}
                title="Capabilities"
                description={
                  focused
                    ? "Connect the tools you already use"
                    : "What your agents can use and know"
                }
                actions={
                  <div
                    ref={setCatalogActionTarget}
                    className="flex items-center gap-2 empty:hidden"
                  />
                }
                tabs={
                  focused ? undefined : (
                    <SetupTabs
                      workspaceId={workspaceId}
                      active={activeTab}
                      returnTo={returnTo}
                      search={{ q: query, owner: listSearch.values.owner }}
                      automations={automationsTab}
                    />
                  )
                }
              />
            </WindowBarTitleBoundary>
            {(connectionsAccessDenied ||
              (context.accessContext?.workspaceGrants.some(
                (grant) => grant.workspaceId === workspaceId,
              ) &&
                !hasWorkspacePermission(
                  context.accessContext,
                  workspaceId,
                  "connections:read",
                ))) && <ConnectionAccessNotice />}

            {callbackNotice ? (
              <Notice tone="failed" title="Couldn't finish connecting" className="mt-4">
                <p role="alert">
                  <ErrorText>{callbackNotice}</ErrorText>
                </p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setCallbackNotice(null);
                      void navigate({
                        to: "/workspaces/$workspaceId/plugins",
                        params: { workspaceId },
                        search: returnToSearch(returnTo),
                      });
                    }}
                  >
                    Show connections
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setCallbackNotice(null)}
                  >
                    Dismiss
                  </Button>
                </div>
              </Notice>
            ) : null}

            <Toolbar className="mt-6">
              <ToolbarSearch
                value={query}
                onValueChange={setQuery}
                placeholder={focused ? "Search apps" : `Search ${activeTab}`}
              />
              {activeTab === "skills" ? (
                <SegmentedControl
                  aria-label="Whose skills"
                  options={SKILL_OWNER_FILTER_OPTIONS}
                  value={skillOwner}
                  onValueChange={setSkillOwner}
                />
              ) : null}
            </Toolbar>
            <CatalogActionContext.Provider value={catalogToolbar}>
              <div ref={catalogScrollRef} className="min-w-0">
                <div>
                  <div hidden={activeTab !== "connections"}>
                    <CatalogHeader
                      title="Connections"
                      hidden={focused}
                      action={
                        <Button type="button" onClick={() => setAddOpen(true)}>
                          <PlusIcon />
                          Add connection
                        </Button>
                      }
                    />

                    {nativeConnectCatalog.status === "loading" ? (
                      <p role="status" className="mt-4 text-sm text-fg-muted">
                        Checking available connected tools…
                      </p>
                    ) : nativeConnectCatalog.status === "error" ? (
                      <Notice
                        className="mt-4"
                        tone="failed"
                        title="Couldn't check available connected tools"
                        action={
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => void refresh()}
                          >
                            Retry
                          </Button>
                        }
                      >
                        Existing connections can still be managed. Try again to see which new tools
                        you can connect.
                      </Notice>
                    ) : null}
                    {loading && items.length === 0 ? (
                      <p role="status" className="mt-6 text-sm text-fg-muted">
                        Loading connections…
                      </p>
                    ) : hasQuery ? (
                      <>
                        {searchReviewed.length > 0 ? (
                          <section aria-label="Connections" className="mt-6">
                            <h2 className={cn(SECTION_TITLE_CLASS, "mb-2")}>Connections</h2>
                            <ConnectionCatalog
                              grouped={false}
                              columns={2}
                              services={searchReviewed}
                            />
                          </section>
                        ) : null}
                        {searchCommunity.length > 0 ? (
                          <section aria-label="Community" className="mt-6">
                            <h2 className={SECTION_TITLE_CLASS}>Community</h2>
                            <p className="mt-1 mb-2 text-xs leading-4.5 text-fg-muted">
                              From the public registry. Not reviewed by Opengeni.
                            </p>
                            <ConnectionCatalog
                              grouped={false}
                              columns={2}
                              services={searchCommunity}
                            />
                          </section>
                        ) : null}
                        {searchReviewed.length === 0 && searchCommunity.length === 0 ? (
                          <p role="status" className="mt-6 text-sm leading-5 text-fg-muted">
                            {`No connections match "${query.trim()}". `}
                            <button
                              type="button"
                              className="font-medium og-link"
                              onClick={() => setQuery("")}
                            >
                              Clear search
                            </button>
                          </p>
                        ) : null}
                      </>
                    ) : (
                      <>
                        {connectedServices.length > 0 ? (
                          // What you have is a resource list (64px rows, one
                          // column); what you can add below is the catalog.
                          <div className="mt-6">
                            <ConnectedServiceList services={connectedServices} />
                          </div>
                        ) : null}
                        {focused && simplifiedApps.apps.length > 0 ? (
                          <section aria-label="Recommended" className="mt-6">
                            <h2 className={cn(SECTION_TITLE_CLASS, "mb-2")}>Recommended</h2>
                            <ConnectionCatalog
                              grouped={false}
                              columns={2}
                              services={simplifiedApps.apps}
                            />
                          </section>
                        ) : null}
                        {focused &&
                        simplifiedApps.apps.length > 0 &&
                        simplifiedApps.others.length > 0 &&
                        !moreAppsShown ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="mt-6"
                            onClick={() => setMoreAppsShown(true)}
                          >
                            Show more apps
                          </Button>
                        ) : null}
                        <section
                          aria-label={focused ? "More apps" : "Popular"}
                          className="mt-6"
                          hidden={
                            focused &&
                            (simplifiedApps.others.length === 0 ||
                              (simplifiedApps.apps.length > 0 && !moreAppsShown))
                          }
                        >
                          <h2 className={cn(SECTION_TITLE_CLASS, "mb-2")}>
                            {focused ? "More apps" : "Popular"}
                          </h2>
                          <ConnectionCatalog
                            grouped={false}
                            columns={2}
                            services={focused ? simplifiedApps.others : popularServices}
                          />
                          {communityServices.length > 0 ? (
                            <p className="mt-4 text-xs leading-4.5 text-fg-muted">
                              {`Search to find ${communityServices.length} more community connections from the public registry.`}
                            </p>
                          ) : null}
                        </section>
                      </>
                    )}

                    {/*
          One <section> per top-level surface. Featured, the discovery controls,
          Enabled, Custom APIs, and Browse are all Connectors, so they live
          inside this element rather than beside it: otherwise the accessibility
          tree says they belong to no section at all.
        */}
                    {(filter === "all" || filter === "api") &&
                    visibleCustomApiInstances.length > 0 ? (
                      <CustomApiSection
                        instances={visibleCustomApiInstances}
                        connections={connections}
                        canAdd={integrationAccess.add}
                        canManage={integrationAccess.manage}
                        canChange={integrationAccess.change}
                        busyKey={customApiBusyKey}
                        onConnect={openCustomApi}
                        onUpdate={(instance) => editCustomApi(instance, "update")}
                        onReconnect={(instance) => editCustomApi(instance, "reconnect")}
                        onRemove={(instance) => void previewRemoveCustomApi(instance)}
                        onAddOwnKey={setOwnKeyFor}
                        onSetOrganizationHere={(instance, enabledHere) =>
                          void setOrganizationApiHere(instance, enabledHere)
                        }
                      />
                    ) : null}

                    {hasQuery && registrySearchOffered ? (
                      <div className="mt-4">
                        <p className="mb-3 text-xs leading-5 text-fg-muted">
                          Still can’t find it?{" "}
                          <button
                            type="button"
                            className="rounded-sm font-medium text-fg underline decoration-current/30 underline-offset-4 hover:decoration-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:cursor-wait disabled:opacity-60"
                            disabled={registryBusy}
                            onClick={() => void searchRegistry()}
                          >
                            {registryBusy ? "Searching…" : "Search the whole public registry"}
                          </button>
                        </p>
                        {visibleRegistry.length ? (
                          <ConnectionCatalog
                            grouped={false}
                            columns={2}
                            services={visibleRegistry.map((item) => ({
                              id: item.id,
                              name: item.name,
                              logo: <CapabilityMark src={logoUrl(item)} name={item.name} />,
                              options: [
                                {
                                  id: item.id,
                                  name: "Community",
                                  description: item.description ?? undefined,
                                  status: "Available",
                                  connected: false,
                                  state: "available",
                                  onOpen: () => openItem(item, true),
                                },
                              ],
                            }))}
                          />
                        ) : registrySearched === query.trim() ? (
                          <p className="text-sm text-fg-muted">
                            Nothing else found. Connections that need a local install aren’t
                            included.
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                    {loadError ? (
                      <div className="mt-6">
                        <LoadErrorState
                          title="Couldn't load connections"
                          error={loadError}
                          onRetry={() => void refresh()}
                        />
                      </div>
                    ) : null}
                  </div>
                  <div className="pt-6" hidden={activeTab !== "skills"}>
                    <SkillsPanel
                      refreshRevision={skillsRevision}
                      onSkillsChange={setCanonicalSkills}
                      onRemoved={() => {
                        setSkillsRevision((value) => value + 1);
                        void refresh();
                        onRuntimeChanged();
                      }}
                      openSkillRef={openSkillRef}
                      key={workspaceId}
                      workspaceId={workspaceId}
                      query={query}
                      owner={skillOwner}
                      onImportSkill={
                        publicSkillSources ? () => importSkillRef.current?.() : undefined
                      }
                      onFindSkill={
                        publicSkillSources
                          ? () => {
                              const search =
                                capabilityFocusFallbackRef.current?.querySelector<HTMLInputElement>(
                                  'input[type="search"]',
                                );
                              search?.scrollIntoView({ block: "center", behavior: "smooth" });
                              search?.focus({ preventScroll: true });
                            }
                          : undefined
                      }
                    />
                  </div>
                  {activeTab === "ready-made" ? (
                    <div className="pt-6">
                      <ReadyMadeSection
                        workspaceId={workspaceId}
                        query={query}
                        kind={readyMadeKind}
                        returnTo={returnTo}
                        canInstallSkills={canManageSkills}
                        onSkillAdded={async () => {
                          setSkillsRevision((value) => value + 1);
                          await refresh();
                          onRuntimeChanged();
                        }}
                      />
                    </div>
                  ) : null}
                  <div
                    ref={bundlesRef}
                    className="pt-6"
                    hidden={
                      activeTab !== "skills" && !(activeTab === "ready-made" && !readyMadeKind)
                    }
                  >
                    <BundlesSection
                      refreshRevision={skillsRevision}
                      overviewSkills={canonicalSkills
                        .filter((skill) =>
                          `${skill.title} ${skill.stableKey} ${skill.description ?? ""}`
                            .toLowerCase()
                            .includes(query.trim().toLowerCase()),
                        )
                        .map((skill) => ({
                          id: skill.id,
                          name: skill.title || humanizeName(skill.stableKey),
                          status: skill.pendingRevisionIds.length
                            ? "attention"
                            : skill.status === "active"
                              ? "added"
                              : "unavailable",
                          statusLabel: skill.pendingRevisionIds.length
                            ? "Pending changes"
                            : skill.status === "active"
                              ? "Installed"
                              : "Inactive",
                          ...(skill.description ? { description: skill.description } : {}),
                          onOpen: () => {
                            openSkillRef.current?.(skill.id);
                          },
                        }))}
                      discoveryEnabled={activeTab === "skills" || activeTab === "ready-made"}
                      publicSkillSources={publicSkillSources}
                      onSearchSkills={() => {
                        const search =
                          capabilityFocusFallbackRef.current?.querySelector<HTMLInputElement>(
                            'input[type="search"]',
                          );
                        search?.scrollIntoView({ block: "center", behavior: "smooth" });
                        search?.focus({ preventScroll: true });
                      }}
                      importSkillRef={importSkillRef}
                      section={activeTab === "skills" ? "skills" : "plugins"}
                      query={query}
                      client={client}
                      workspaceId={workspaceId}
                      connections={connections}
                      canManage={canManageSkills}
                      canManagePlugins={integrationAccess.manage}
                      canInstallPlugins={integrationAccess.add}
                      canUpdatePlugins={integrationAccess.change}
                      items={items}
                      logoUrl={logoUrl}
                      busyCatalogId={busyId}
                      onOpenCatalogItem={(item) => openItem(item, false, true)}
                      onChanged={async () => {
                        setSkillsRevision((value) => value + 1);
                        await refresh();
                        onRuntimeChanged();
                      }}
                    />
                    {activeTab === "ready-made" && eventTriggersEnabled ? (
                      <div className="mt-6 grid gap-4">
                        <PrReviewAutomationCard workspaceId={workspaceId} />
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            </CatalogActionContext.Provider>
          </div>
        </div>

        {integrations.map((adapter) => (
          <Fragment key={adapter.model.id}>{adapter.dialogs}</Fragment>
        ))}

        {accountConnectOpen &&
        selectedItem?.kind === "mcp" &&
        selectedItem.authKind === "oauth2" &&
        !selectedItem.enabled &&
        !selectedSetupUnavailable ? (
          <TrackedMcpConnectionCard
            integrationClass={integrationClassFromDomain(
              selectedItem.providerDomain ?? selectedItem.mcpUrl ?? selectedItem.endpointUrl,
            )}
            client={client}
            workspaceId={workspaceId}
            capabilityId={selectedItem.id}
            name={selectedItem.name}
            returnUrl={window.location.href}
            dialogOnly
            personalOnly={selectedConnectAccess?.personalOnly === true}
            connectLabel={`Connect ${selectedItem.name}`}
            dialogSubtitle="Review access, then sign in"
            description={capabilityDescription(selectedItem) ?? undefined}
            logoSrc={logoUrl(selectedItem)}
            ownershipCopy={{
              legend: "Who can use it?",
              workspace: OWNERSHIP_HELP.workspace,
              personal: OWNERSHIP_HELP.personal,
            }}
            onConfigured={refresh}
            onClose={() => {
              setAccountConnectOpen(false);
              setSheetError(null);
            }}
          />
        ) : null}

        <ConfirmDialog
          open={skillRemoval !== null}
          onOpenChange={(open) => {
            if (!open) setSkillRemoval(null);
          }}
          title={skillRemoval ? `Remove Skill “${skillRemoval.item.name}”?` : "Remove Skill?"}
          description="This removes only the direct workspace installation. Skills used by Plugins are kept. Connections and credentials are unchanged."
          confirmLabel="Remove Skill"
          cancelAutoFocus
          onConfirm={removeSelectedSkill}
        >
          {skillRemoval ? (
            <div className="rounded-lg border border-border bg-bg/50 p-3 text-xs leading-5 text-fg-muted">
              {skillRemoval.preview.removesRuntimeSkill
                ? "No other owner retains this Skill, so its reviewed instructions will stop loading for new agent runs."
                : `${skillRemoval.preview.remainingOwners.length} other owner${skillRemoval.preview.remainingOwners.length === 1 ? "" : "s"} will retain this Skill after the direct installation is removed.`}
            </div>
          ) : null}
        </ConfirmDialog>

        <AddCustomDialog
          onCustomApi={(protocol) => {
            setAddOpen(false);
            dispatchCustomApi({ type: "new", draft: { protocol, advanced: true } });
          }}
          open={addOpen}
          onOpenChange={(open) => {
            setAddOpen(open);
            setAddError(null);
          }}
          busy={busyId === "add"}
          error={addError}
          onSubmit={submitAddCustom}
        />

        <OrganizationApiKeyDialog
          instance={ownKeyFor}
          onOpenChange={(open) => {
            if (!open) setOwnKeyFor(null);
          }}
          onAdd={addOrganizationApiKey}
        />

        <ConfirmDialog
          open={customApiRemoveTarget !== null}
          onOpenChange={(open) => {
            if (!open) setCustomApiRemoveTarget(null);
          }}
          title={
            customApiRemoveTarget
              ? `Remove ${customApiRemoveTarget.instance.displayName}?`
              : "Remove custom API?"
          }
          description={
            customApiRemoveTarget
              ? `This removes only this named instance${customApiRemoveTarget.removesDefinition ? " and its now-unused shared definition" : ""}. The authenticated Connection remains intact.`
              : ""
          }
          confirmLabel="Remove instance"
          destructive
          onConfirm={removeCustomApiInstance}
        />

        <Suspense fallback={null}>
          <CustomApiSetupDialog
            state={customApi}
            connections={connections}
            canManage={integrationAccess.add}
            onOpenChange={(open) => dispatchCustomApi({ type: open ? "open" : "close" })}
            onDraftChange={(patch) => dispatchCustomApi({ type: "draft", patch })}
            onPreview={() => void previewCustomApi()}
            onAuthenticate={() => void authenticateCustomApi()}
            onInstall={() => void installCustomApi()}
            onBack={customApiBack}
            onToggleTool={toggleCustomApiTool}
            signIn={{
              apps: customApiOAuthApps?.apps ?? null,
              redirectUri: customApiOAuthApps?.redirectUri ?? null,
              canConfigure: integrationAccess.change,
              signingIn: customApiSigningIn,
              savingApp: customApiSavingApp,
              onSignIn: signInCustomApi,
              onCancelSignIn: cancelCustomApiSignIn,
              onSaveApp: saveCustomApiOAuthApp,
              onDeleteApp: deleteCustomApiOAuthApp,
            }}
          />
        </Suspense>
      </CapabilityPageSlotContext.Provider>
    </div>
  );
}
