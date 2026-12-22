import {
  DRIVE_CONNECT_RETURN_PARAM,
  DRIVE_MCP_URL,
  resolveDriveConnectReturn,
  completeDriveConnectReturn,
} from "@opengeni/react/app/lib/drive-connect-return";
import type { ChatClient } from "@opengeni/sdk";
import { PERSONAL_INTEGRATION_SETUP_PERMISSION } from "@opengeni/contracts/personal-integration-setup";
import { sameConnectorProviderDomain } from "@opengeni/contracts/nango";
import type { SkillSummary } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import {
  deleteCustomApiOAuthApp as deleteCustomApiOAuthAppRequest,
  listCustomApiOAuthApps,
  saveCustomApiOAuthApp as saveCustomApiOAuthAppRequest,
  startCustomApiOAuth,
} from "@opengeni/sdk/custom-api-oauth";
import {
  personalExtensionOrigin,
  sortConnectorsForPresentation,
} from "@/components/capabilities/catalog-presentation";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { parseReturnTo, returnToOf, returnToSearch } from "@opengeni/react/app/lib/return-to";
import {
  ConnectionCatalog,
  ConnectionInstalled,
  McpConnectionCard,
  type ConnectionCatalogService,
} from "@opengeni/react/connect";
import "@opengeni/react/connect.css";
import { CapabilityMark } from "@opengeni/react/ui/capability-page";
import { CatalogItemPage } from "@/components/capabilities/catalog-item-page";
import { humanizeName } from "@opengeni/react/app/lib/skill-names";
import {
  CapabilityPageSlotContext,
  type CapabilityPageSlotValue,
} from "@/components/capabilities/capability-page-slot";
import { SlackConnectionsPage } from "@/components/capabilities/slack-connections-page";
import { IntegrationPage } from "@/components/capabilities/integration-page";
import { ProviderPage, type ProviderMode } from "@/components/capabilities/provider-page";
import {
  addConnectionErrorCopy,
  capabilityDescription,
  catalogConnectAccess,
  isCommunityCapability,
  OWNERSHIP_HELP,
} from "@/components/capabilities/capability-copy";
import { ConnectionAccessNotice } from "@/components/capabilities/connection-access-notice";
import {
  connectorRowDetail,
  connectorRowHealth,
  connectorRowRepairAction,
} from "@/components/capabilities/connector-row-health";
import {
  catalogServiceIdentity,
  collapseConnectionService,
  connectedConnectionServices,
  mergeConnectionServices,
  partitionConnectionServices,
} from "@/components/capabilities/connection-services";
import { capabilityStateChip } from "@opengeni/react/app/lib/capabilities";
import { CatalogHeader, CatalogActionContext } from "@/components/capabilities/catalog-header";
import { performCapabilityAction } from "@opengeni/react/app/components/capabilities/perform-capability-action";
import {
  beginIntegrationConnect,
  integrationClassFromDomain,
  integrationConnectErrorOutcome,
  useIntegrationConnectJourney,
  type IntegrationClass,
  type IntegrationConnectTracker,
} from "@opengeni/react/app/lib/integration-connect-analytics";

// Capabilities has one overview and dedicated Connections, Skills, and Plugins
// tabs. Connections group provider accounts and use the normal connection
// authorization flow. Imported Skills and Plugins retain their own lifecycle
// controls; they are not projected into the connector catalog.

import { PlugIcon, PlusIcon } from "lucide-react";

import { CapabilitiesLegacyRedirect } from "@/routes/capabilities-legacy-redirect";
import {
  Fragment,
  Suspense,
  useLayoutEffect,
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  lazy,
} from "react";
import { toast } from "sonner";

import { useListScrollPosition, useListSearch } from "@opengeni/react/app/lib/list-search";
import { AddCustomDialog } from "@/components/capabilities/add-custom-dialog";
import { BundlesSection } from "@/components/capabilities/bundles-section";
import type {
  CapabilitiesSection,
  ReadyMadeKind,
} from "@/components/capabilities/capabilities-section";
import { ReadyMadeSection } from "@/components/capabilities/ready-made-section";
import {
  capabilitiesListKey,
  SetupTabs,
  setupTabLabel,
} from "@/components/capabilities/setup-tabs";
import { Toolbar, ToolbarSearch } from "@opengeni/react/ui/toolbar";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { SKILL_OWNER_FILTER_OPTIONS, SkillsPanel, type SkillOwnerFilter } from "./skills-panel";
import { partitionSimplifiedInterfaceServices } from "@/components/capabilities/simplified-interface-services";
import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";
import { skillReleaseMessage } from "@/components/capabilities/skill-release-message";
import { capabilityLogoSource } from "@opengeni/react/app/components/capabilities/capability-logo-source";
import { type ConnectAction } from "@opengeni/react/app/components/capabilities/capability-detail-sheet";
import {
  customApiAuthenticationMayBeRequired,
  customApiConnectionRequest,
  customApiFlowReducer,
  customApiInstallValidationError,
  customApiProviderDomain,
  customApiSourceFromDraft,
  customApiOAuthFailureMessage,
  customApiSignInResultFor,
  customApiSignInResultFromSearch,
  customApiSignInReturnPath,
  customApiSignInWindowName,
  previewForCustomApiAttempt,
  runCustomApiSignInAttempt,
  CustomApiOAuthAppReads,
  CUSTOM_API_NO_RENEWAL_TEXT,
  customApiPreviewActions,
  customApiPreviewStartActions,
  customApiPreviewConnection,
  withSavedCustomApiOAuthApp,
  withoutCustomApiOAuthApp,
  CUSTOM_API_SIGN_IN_CHANNEL,
  CUSTOM_API_SIGN_IN_RESULT_PARAMS,
  type CustomApiSignInResult,
  filterCustomApiInstances,
  initialCustomApiFlowState,
  isCustomApiOAuthConnection,
  connectionOwnership,
  customApiSignInRenewal,
} from "@/components/capabilities/custom-api-flow";
import { CustomApiSection } from "@/components/capabilities/custom-api-section";
import {
  OrganizationApiKeyDialog,
  organizationApiKeyNoun,
} from "@/components/capabilities/organization-api-key-dialog";
import { featuredConnectors } from "@/components/capabilities/featured-connectors";
import {
  useApiIntegrationOAuthCallback,
  useFinishUnfinishedConnectSetups,
} from "@/components/capabilities/use-api-integration-accounts";
import {
  nativeCatalogItemCannotConnect,
  nativeCatalogItemNotice,
  nativeCatalogItemVisible,
  nativeIntegrationModel,
  nativeIntegrationVisible,
  nativeProviderAvailable,
} from "@opengeni/react/app/components/capabilities/native-connect-readiness";
import { useCapabilitiesCatalog } from "@opengeni/react/app/components/capabilities/use-capabilities-catalog";
import { useCatalogConnectionAccounts } from "@/components/capabilities/use-catalog-connection-accounts";
import { useGitHubIntegration } from "@/components/capabilities/use-github-integration";
import { useOneDriveIntegration } from "@/components/capabilities/use-onedrive-integration";
import { useSharePointIntegration } from "@/components/capabilities/use-sharepoint-integration";
import { useOutlookCalendarIntegration } from "@/components/capabilities/use-outlook-calendar-integration";
import { useOutlookContactsIntegration } from "@/components/capabilities/use-outlook-contacts-integration";
import { useOutlookMailIntegration } from "@/components/capabilities/use-outlook-mail-integration";
import { useTeamsBotIntegration } from "@/components/capabilities/use-teams-bot-integration";
import { useMicrosoftTeamsIntegration } from "@/components/capabilities/use-microsoft-teams-integration";
import {
  canManageSlackReactionSummon,
  useSlackIntegration,
} from "@/components/capabilities/use-slack-integration";

import { LogoTile } from "@opengeni/react/ui/logo-tile";
import { PageHeader } from "@opengeni/react/ui/page-header";
import { SECTION_TITLE_CLASS } from "@opengeni/react/ui/section";
import { WindowBarTitleBoundary } from "@opengeni/react/ui/window-bar-title";
import { cn } from "@opengeni/react/app/lib/utils";
import { PrReviewAutomationCard } from "@/components/capabilities/pr-review-automation-card";
import { desktopBridge } from "@opengeni/react/app/lib/desktop";
import {
  DESKTOP_CONNECT_POLL_MS,
  desktopConnectAlreadyFinished,
  finishedDesktopConnection,
  rememberDesktopConnectFinished,
  startDesktopConnectWatch,
  type DesktopConnectWatch,
} from "@/lib/desktop-connect-watch";
import { catalogConnectReturnPath } from "@/lib/integrations-callback-return";
import { Button } from "@opengeni/react/ui/button";
import { BackLink, DetailPage } from "@opengeni/react/ui/detail-page";
import { DetailSkeleton } from "@opengeni/react/ui/detail-sheet";
import { EmptyState } from "@opengeni/react/ui/empty-state";
import { ErrorText } from "@opengeni/react/ui/error-text";
import { Notice } from "@opengeni/react/ui/notice";
import { ConfirmDialog } from "@opengeni/react/ui/confirm-dialog";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  capabilityConnectPlan,
  capabilityErrorToast,
  capabilityInputFromForm,
  connectionHealth,
  isConnectorCatalogItem,
  isMissingCredentialsError,
  oauthConnectionRef,
  catalogConnectionAccountSelection,
  oauthConnectionOwnership,
  oauthServerFinish,
  oauthResumeAction,
  registryResultsForQuery,
  resolveSheetItem,
  type CapabilityFilter,
  type CapabilityFormState,
  type ConnectionHealth,
  type SheetSelection,
} from "@opengeni/react/app/lib/capabilities";
import {
  mcpOAuthCallbackFailureMessage,
  oauthCallbackFailureMessage,
  oauthCallbackReasonMessage,
} from "@opengeni/react/app/lib/oauth-callback-messages";
import {
  markPersonalGitHubRepositoryChooser,
  personalGitHubOAuthFailureMessage,
  personalGitHubOAuthReturn,
} from "@/lib/personal-github-oauth";
import {
  canAddWorkspaceIntegrations,
  canChangeWorkspaceIntegrations,
  canManageWorkspaceIntegrations,
  hasWorkspacePermission,
} from "@opengeni/react/app/lib/permissions";
import { LoadErrorState } from "@opengeni/react/app/components/common";
import { userErrorText } from "@opengeni/react/ui/api-error";

/** Whether this window was opened by a page of this same app (the sign-in window). */
function openedBySameOrigin(): boolean {
  try {
    return Boolean(window.opener) && window.opener.location.origin === window.location.origin;
  } catch {
    return false;
  }
}

// Custom API creation is a fundamentally different "define a new connector
// from a spec" flow (paste a URL, preview, pick tools, authenticate, create),
// not a catalog connect - its own multi-phase dialog stays lazy since it is
// only needed once a workspace admin opens "Add custom API".
const CustomApiSetupDialog = lazy(async () => {
  const module = await import("@/components/capabilities/custom-api-setup-dialog");
  return { default: module.CustomApiSetupDialog };
});

import {
  catalogStatusForChip,
  connectionAccessChip,
  connectionAccessModel,
  type IntegrationViewModel,
} from "@opengeni/react/app/components/capabilities/integration-view-model";

import type {
  AccessContext,
  ApiIntegrationInstallationSummary,
  CustomApiOAuthApp,
  ListCustomApiOAuthAppsResponse,
  SaveCustomApiOAuthAppRequest,
  CapabilityCatalogItem,
  ConnectionMetadata,
  ConnectionOwnership,
  CreateConnectionRequest,
  SkillUninstallPreview,
} from "@opengeni/react/app/types";
import type { IntegrationAdapter } from "../components/capabilities/use-api-integration-accounts";
import type { Dispatch } from "react";
import type { SetStateAction } from "react";
import type { CatalogConnectAccess } from "../components/capabilities/capability-copy";
import type { SocialConnection } from "@opengeni/react/app/types";

// Served from this chunk so `/integrations` adds no route chunk of its own.
export { IntegrationsReturnRoute } from "@/routes/capabilities-legacy-redirect";

/** About 30 popular providers before search; the registry long tail needs a search. */
const POPULAR_LIMIT = 30;

/** The catalog's search and the Skills owner filter, kept in the address. */
const CAPABILITIES_LIST_PARAMS = ["q", "owner"] as const;

function skillOwnerFilterOf(value: string): SkillOwnerFilter {
  return value === "mine" || value === "workspace" || value === "organization" ? value : "all";
}

/** Row copy for integrations whose adapter description is written for the page, not the row. */
const INTEGRATION_ROW_COPY: Record<string, string> = {
  github: "Work on repositories, issues, and pull requests.",
  "google-drive": "Let agents read the Drive folders you choose.",
};

/** One row per provider: the outcome sentence for providers with several modes. */
const SERVICE_ROW_COPY: Record<string, string> = {
  slack: "Chat with Opengeni in Slack, or let it read and send messages as you.",
  atlassian: "Read and update the issues and pages you can already see.",
};

/** The modes of a multi-mode provider, as outcomes. Keyed by service, then option id. */
function providerModeCopy(
  serviceId: string,
  optionName: string,
): { title: string; description: string } | null {
  if (serviceId === "slack") {
    return optionName === "Opengeni bot"
      ? {
          title: "Add Opengeni to Slack",
          description: "Everyone can mention or message Opengeni in your Slack workspace.",
        }
      : {
          title: "Connect your own Slack",
          description: "Agents read and send messages as you. Only work you start can use it.",
        };
  }
  if (serviceId === "atlassian") {
    return {
      title: "Let agents work in Jira and Confluence",
      description: "Read and update the issues and pages you can already see in Atlassian.",
    };
  }
  return null;
}

/** Keep the OAuth-return connection read alive even when the catalog read fails. */
export function fetchOAuthReturnRows(
  client: Pick<ChatClient<OpenGeniBrowserClient>, "listCapabilities">,
  workspaceId: string,
  fetchConnections: () => Promise<ConnectionMetadata[] | null>,
) {
  return Promise.all([client.listCapabilities(workspaceId), fetchConnections()]);
}

/**
 * What the viewer may do with plugins and API integrations here, matching the
 * API: members add (unless their organization keeps that for admins) and
 * remove; changing what is already set up stays with integration admins.
 */
export function apiIntegrationAccess(
  accessContext: AccessContext | null,
  workspaceId: string,
  memberIntegrationSetup?: "members" | "admins",
): { add: boolean; manage: boolean; change: boolean } {
  return {
    add: canAddWorkspaceIntegrations(accessContext, workspaceId, memberIntegrationSetup),
    manage: canManageWorkspaceIntegrations(accessContext, workspaceId),
    change: canChangeWorkspaceIntegrations(accessContext, workspaceId),
  };
}

// A direct Connect link returns to its origin. An option opened inside the
// catalog keeps that outer link for after the provider and list, even across OAuth.
function catalogNavigation(params: URLSearchParams) {
  const returnTo = returnToOf(parseReturnTo(Object.fromEntries(params)));
  const parent = params.get("catalogParent");
  const catalogParent = returnTo && (parent === "provider" || parent === "list") ? parent : null;
  return { returnTo, catalogParent, directReturnTo: catalogParent ? null : returnTo } as const;
}

type CapabilitiesRouteProps = {
  workspaceId: string;
  initialSection?: CapabilitiesSection | undefined;
  /** `?kind=` of Ready-made, for example agents from the Agents page. */
  readyMadeKind?: ReadyMadeKind | undefined;
  legacyRedirect?: boolean;
};

export function CapabilitiesRoute(props: CapabilitiesRouteProps) {
  return props.legacyRedirect ? (
    <CapabilitiesLegacyRedirect workspaceId={props.workspaceId} section={props.initialSection} />
  ) : (
    <CapabilitiesBody {...props} />
  );
}

/** The workspace's catalog, connections and accounts. */
function useCapabilitiesCatalogState({ workspaceId }: { workspaceId: string }) {
  const context = useAppContext();

  const client = context.client;
  // Where event triggers run, pull-request review is an automation.
  const eventTriggersEnabled = context.clientConfig.eventTriggers?.enabled === true;
  // Public Skill search and import (skills.sh and GitHub), unless this
  // deployment's operator turned them off.
  const publicSkillSources = context.clientConfig.publicSkillSources !== false;
  const onRuntimeChanged = useCallback(
    () => void context.refreshWorkspaceMcpServers(workspaceId),
    [context, workspaceId],
  );

  // The whole workspace-scoped data load lives in one hook that fences every
  // response on the exact client + workspace it was requested for.
  const catalogData = useCapabilitiesCatalog(workspaceId);
  const {
    items,
    nativeConnectCatalog,
    authorityKey,
    setItems,
    connections,
    connectionsLoadFailed,
    connectionsAccessDenied,
    accounts,
    fetchConnections,
    apiIntegrationDefinitions,
    apiIntegrationInstances,
    socialConnections,
    slackInstallationBindings,
    memberIntegrationSetup,
    loading,
    loadError,
    refresh,
  } = catalogData;

  return {
    context,
    client,
    eventTriggersEnabled,
    publicSkillSources,
    onRuntimeChanged,
    catalogData,
    items,
    nativeConnectCatalog,
    authorityKey,
    setItems,
    connections,
    connectionsLoadFailed,
    connectionsAccessDenied,
    accounts,
    fetchConnections,
    apiIntegrationDefinitions,
    apiIntegrationInstances,
    socialConnections,
    slackInstallationBindings,
    memberIntegrationSetup,
    loading,
    loadError,
    refresh,
  };
}

type CapabilitiesCatalogState = ReturnType<typeof useCapabilitiesCatalogState>;

/** The open tab, search and item, all kept in the address. */
function useCapabilitiesNavigation({
  workspaceCatalog,
  workspaceId,
  initialSection,
}: {
  workspaceCatalog: CapabilitiesCatalogState;
  workspaceId: string;
  initialSection: CapabilitiesSection | undefined;
}) {
  const { items, loading } = workspaceCatalog;

  const [catalogActionTarget, setCatalogActionTarget] = useState<HTMLDivElement | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Connectors-only discovery: the chips offer exactly the kinds that grid can

  // now, so it scrolls that section into view instead.
  const [filter] = useState<CapabilityFilter>("all");
  // Each tab is its own address (`?section=`), so links and Back keep it.
  const chosenTab: CapabilitiesSection = initialSection ?? "connections";
  // The simplified interface shows one thing here: the apps to connect. Other
  // tabs opened by their own address still show, with the full page around them.
  const { simplified } = useSimplifiedInterface();
  const focused = simplified && chosenTab === "connections";
  // Automations is a tab here in the full console (`automationsUnderCapabilities`
  // in the rail's workspace-nav-data).
  const automationsTab = !simplified;
  const activeTab = chosenTab;
  // Its own apps come first; the rest of the catalog waits behind one button.
  const [moreAppsShown, setMoreAppsShown] = useState(false);
  // The search and the Skills owner filter are the address's (`?q=`,
  // `?owner=`), with the tab, so Back from anything opened here finds them.
  const listSearch = useListSearch(capabilitiesListKey(workspaceId), CAPABILITIES_LIST_PARAMS);
  const query = listSearch.values.q;
  const setListSearch = listSearch.set;
  const setQuery = useCallback((q: string) => setListSearch({ q }), [setListSearch]);
  const skillOwner: SkillOwnerFilter = skillOwnerFilterOf(listSearch.values.owner);
  const setSkillOwner = (owner: SkillOwnerFilter) =>
    setListSearch({ owner: owner === "all" ? "" : owner });
  const hasQuery = query.trim().length > 0;
  const catalogScrollRef = useListScrollPosition(
    capabilitiesListKey(workspaceId),
    // Per tab, and only for a filtered list: an unfiltered list opens at the top.
    query || listSearch.values.owner ? { ...listSearch.values, section: activeTab } : {},
    !loading,
  );

  // Detail/connect sheet. We store the id (+ registry flag + a snapshot for
  // registry items not yet in the catalog), NOT the item object: the rendered
  // item is derived from the LIVE `items` list by id, so any mutation + refresh

  // of leaving it on a stale snapshot that could re-enable what was just disabled.
  // Every row opens its own page inside this route, addressed by `?open=`:
  //   integration:<id>  an integration Opengeni runs (Slack bot, GitHub, Drive)
  //   item:<id>         a catalog entry (connection, first-party API, skill)
  //   service:<id>      one provider with several ways to use it (Slack, Jira)
  // The catalog stays mounted underneath, so Back returns to the same tab,
  // search and scroll position.
  const navigate = useNavigate();
  const searchStr = useLocation({ select: (location) => location.searchStr });
  const pageParams = useMemo(() => new URLSearchParams(searchStr), [searchStr]);
  const openKey = pageParams.get("open");
  const { returnTo, catalogParent, directReturnTo } = useMemo(
    () => catalogNavigation(pageParams),
    [pageParams],
  );
  const goTo = useCallback(
    (key: string | null, replace = false) => {
      const url = new URL(window.location.href);
      const current = url.searchParams.get("open");
      if (current !== key) {
        url.searchParams.delete("catalogParent");
        const openingOption = key?.startsWith("item:") || key?.startsWith("integration:");
        if (returnTo && !replace && openingOption) {
          if (current?.startsWith("service:")) url.searchParams.set("catalogParent", "provider");
          else if (!current) url.searchParams.set("catalogParent", "list");
        }
      }
      if (key) url.searchParams.set("open", key);
      else url.searchParams.delete("open");
      void navigate({ href: `${url.pathname}${url.search}${url.hash}`, replace });
    },
    [navigate, returnTo],
  );
  // Strip one-shot return parameters (OAuth outcomes) but keep the tab and the open page.
  // `search` puts that in the search box instead (a deep link that found nothing).
  const clearReturnParams = useCallback(
    (search?: string) => {
      const current = new URLSearchParams(window.location.search);
      const kept = new URLSearchParams();
      for (const key of [
        "section",
        "kind",
        "open",
        "catalogParent",
        "from",
        "fromLabel",
        ...CAPABILITIES_LIST_PARAMS,
      ]) {
        const value = current.get(key);
        if (value) kept.set(key, value);
      }
      if (search) kept.set("q", search);
      const next = kept.size > 0 ? `?${kept.toString()}` : "";
      window.history.replaceState(window.history.state, "", `${window.location.pathname}${next}`);
      void navigate({ href: `${window.location.pathname}${next}`, replace: true });
    },
    [navigate],
  );
  const [selectionSnapshot, setSelectionSnapshot] = useState<SheetSelection | null>(null);
  const itemKey = openKey?.startsWith("item:") ? openKey.slice("item:".length) : null;
  const selected: SheetSelection | null = useMemo(() => {
    if (!itemKey) return null;
    if (selectionSnapshot?.id === itemKey) return selectionSnapshot;
    const live = items.find((entry) => entry.id === itemKey);
    return live ? { id: live.id, registry: false, snapshotFallback: false, snapshot: live } : null;
  }, [itemKey, selectionSnapshot, items]);
  const setSelected = useCallback(
    (next: SheetSelection | null, replace = false) => {
      if (next) {
        setSelectionSnapshot(next);
        goTo(`item:${next.id}`, replace);
        return;
      }
      setSelectionSnapshot(null);
      const open = new URLSearchParams(window.location.search).get("open");
      if (open?.startsWith("item:")) goTo(null, replace);
    },
    [goTo],
  );

  return {
    catalogActionTarget,
    setCatalogActionTarget,
    busyId,
    setBusyId,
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
    searchStr,
    openKey,
    returnTo,
    catalogParent,
    directReturnTo,
    goTo,
    clearReturnParams,
    itemKey,
    selected,
    setSelected,
  };
}

type CapabilitiesNavigation = ReturnType<typeof useCapabilitiesNavigation>;

/** Which sheet or dialog is open, and the workspace's own API integrations. */
function useCapabilitiesDialogs({
  workspaceCatalog,
  navigation,
}: {
  workspaceCatalog: CapabilitiesCatalogState;
  navigation: CapabilitiesNavigation;
}) {
  const {
    context,
    items,
    nativeConnectCatalog,
    authorityKey,
    connections,
    apiIntegrationInstances,
    socialConnections,
  } = workspaceCatalog;
  const { catalogActionTarget, activeTab, query, hasQuery, openKey, goTo, itemKey } = navigation;

  const [accountConnectOpen, setAccountConnectOpen] = useState(false);
  // The catalog's scroll position, restored when a page closes.
  const catalogScroll = useRef(0);
  const captureCatalogScroll = () => {
    if (!new URLSearchParams(window.location.search).get("open")) {
      catalogScroll.current = capabilityFocusFallbackRef.current?.scrollTop ?? 0;
    }
  };
  useEffect(() => setAccountConnectOpen(false), [itemKey, authorityKey]);
  const sheetOpenerRef = useRef<HTMLElement | null>(null);
  // The element that opened the integration sheet, captured synchronously so
  // closing it returns focus to that row instead of dropping it on the body.
  const integrationOpenerRef = useRef<HTMLElement | null>(null);
  const capabilityFocusFallbackRef = useRef<HTMLDivElement | null>(null);

  // Bundles now, so that deep link scrolls the Bundles section into view
  // instead of selecting a kind filter the Connectors grid no longer offers.
  const bundlesRef = useRef<HTMLDivElement | null>(null);
  const [skillsRevision, setSkillsRevision] = useState(0);
  const [canonicalSkills, setCanonicalSkills] = useState<SkillSummary[]>([]);
  const openSkillRef = useRef<((id: string) => void) | null>(null);
  const importSkillRef = useRef<(() => void) | null>(null);

  const catalogToolbar = useMemo(
    () => ({
      target: catalogActionTarget,
      // Ready-made's one action is its plugins' Import plugin.
      activeTitle: activeTab === "ready-made" ? "Plugins" : setupTabLabel(activeTab),
    }),
    [catalogActionTarget, activeTab],
  );
  const [sheetError, setSheetError] = useState<string | null>(null);
  // A callback outcome that names no catalog item (for example a stale link
  // forwarded from `/integrations`) stays on the page until dismissed, so the
  // explanation and the way to retry don't vanish with a toast.
  const [callbackNotice, setCallbackNotice] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addError, setAddError] = useState<{ title: string; description: string } | null>(null);
  // Which integration's page is open.
  const openIntegration = openKey?.startsWith("integration:")
    ? openKey.slice("integration:".length)
    : null;
  const setOpenIntegration = useCallback(
    (id: string | null, replace = false) => goTo(id ? `integration:${id}` : null, replace),
    [goTo],
  );
  const openService = openKey?.startsWith("service:") ? openKey.slice("service:".length) : null;
  // Older links (Slack install return, `?integration=slack`) open the Slack page.
  const legacySlackLinkHandled = useRef(false);
  useEffect(() => {
    if (legacySlackLinkHandled.current) return;
    legacySlackLinkHandled.current = true;
    const params = new URLSearchParams(window.location.search);
    if (!params.get("open") && (params.get("integration") === "slack" || params.has("slack"))) {
      setOpenIntegration("slack", true);
    }
  }, [setOpenIntegration]);
  const [skillRemoval, setSkillRemoval] = useState<{
    item: CapabilityCatalogItem;
    preview: SkillUninstallPreview;
  } | null>(null);

  // Custom (workspace-defined OpenAPI/GraphQL) API instances render as an
  // ordinary Connectors list, fed directly from `apiIntegrationInstances`
  // rather than through the generic CapabilityCatalogItem catalog: their
  // creation flow (paste a spec, preview, pick tools, authenticate, create) is
  // its own multi-phase wizard, not a catalog connect.
  const customApiInstances = useMemo(
    () =>
      apiIntegrationInstances.filter((instance) => instance.definitionProvenance === "workspace"),
    [apiIntegrationInstances],
  );
  const [customApi, dispatchCustomApi] = useReducer(
    customApiFlowReducer,
    undefined,
    initialCustomApiFlowState,
  );
  const [customApiBusyKey, setCustomApiBusyKey] = useState<string | null>(null);
  // Sign-in apps for custom APIs (members sign in with their own account).
  const [customApiOAuthApps, setCustomApiOAuthApps] =
    useState<ListCustomApiOAuthAppsResponse | null>(null);
  const [customApiSigningIn, setCustomApiSigningIn] = useState(false);
  const [customApiSavingApp, setCustomApiSavingApp] = useState(false);
  const customApiSignInAbort = useRef<AbortController | null>(null);
  // Orders the sign-in app list's reads against its writes and workspace changes.
  const customApiOAuthAppsReads = useRef(new CustomApiOAuthAppReads());
  // An organization API where each person signs in, the person adding their own key.
  const [ownKeyFor, setOwnKeyFor] = useState<ApiIntegrationInstallationSummary | null>(null);
  const [customApiRemoveTarget, setCustomApiRemoveTarget] = useState<{
    instance: ApiIntegrationInstallationSummary;
    removesDefinition: boolean;
  } | null>(null);

  // Public MCP registry search (only offered when the catalog has no matches,
  // and never on a deployment whose operator turned the registry lookup off).
  const registrySearchOffered = context.clientConfig.mcpRegistryDiscovery !== false;
  const [registryBusy, setRegistryBusy] = useState(false);
  const [registryResults, setRegistryResults] = useState<CapabilityCatalogItem[]>([]);
  const [registrySearched, setRegistrySearched] = useState<string | null>(null);

  // The Connectors surface owns exactly MCP servers and API connectors. Skills,

  // filtered by the chips) so no Enabled, Browse, or search result can ever
  // contain one, and so the chip counts describe what this grid can show.
  const nativeConnectionFacts = useMemo(
    () => ({ connections, socialConnections }),
    [connections, socialConnections],
  );
  const connectorItems = useMemo(
    () =>
      items.filter(
        (item) =>
          isConnectorCatalogItem(item) &&
          nativeCatalogItemVisible(item, nativeConnectCatalog, nativeConnectionFacts, {
            searching: hasQuery,
          }),
      ),
    [items, nativeConnectCatalog, nativeConnectionFacts, hasQuery],
  );
  // The Featured strip shows curated connectors when nothing narrows the list;
  // the grid then carries the long tail. A search or a non-MCP filter hides the
  // strip and the grid shows every match again. The partition is stable, so
  // within the featured and non-featured groups the server order (kind,
  // category, name) is preserved.
  const featured = useMemo(() => featuredConnectors(connectorItems), [connectorItems]);
  // One placement per integration: a featured tile carries its own Enabled
  // badge, so an enabled featured item stays in the strip and is excluded from
  // the Enabled section; everything else enabled lives in the Enabled section
  // and Browse shows only the rest of the catalog.
  // Custom APIs answer the same search as every other connector: a query that
  // matches nothing here must not still list every workspace-defined API.
  const visibleCustomApiInstances = useMemo(
    () => filterCustomApiInstances(customApiInstances, query),
    [customApiInstances, query],
  );

  return {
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
    openIntegration,
    setOpenIntegration,
    openService,
    skillRemoval,
    setSkillRemoval,
    customApi,
    dispatchCustomApi,
    customApiBusyKey,
    setCustomApiBusyKey,
    customApiOAuthApps,
    setCustomApiOAuthApps,
    customApiSigningIn,
    setCustomApiSigningIn,
    customApiSavingApp,
    setCustomApiSavingApp,
    customApiSignInAbort,
    customApiOAuthAppsReads,
    ownKeyFor,
    setOwnKeyFor,
    customApiRemoveTarget,
    setCustomApiRemoveTarget,
    registrySearchOffered,
    registryBusy,
    setRegistryBusy,
    registryResults,
    setRegistryResults,
    registrySearched,
    setRegistrySearched,
    nativeConnectionFacts,
    connectorItems,
    featured,
    visibleCustomApiInstances,
  };
}

type CapabilitiesDialogs = ReturnType<typeof useCapabilitiesDialogs>;

/** Adding, signing in to, editing and removing an API integration. */
function useCustomApiSetup({
  workspaceCatalog,
  dialogs,
  workspaceId,
}: {
  workspaceCatalog: CapabilitiesCatalogState;
  dialogs: CapabilitiesDialogs;
  workspaceId: string;
}) {
  const { client, onRuntimeChanged, connections, refresh } = workspaceCatalog;
  const {
    customApi,
    dispatchCustomApi,
    setCustomApiBusyKey,
    setCustomApiOAuthApps,
    setCustomApiSigningIn,
    setCustomApiSavingApp,
    customApiSignInAbort,
    customApiOAuthAppsReads,
    ownKeyFor,
    setOwnKeyFor,
    customApiRemoveTarget,
    setCustomApiRemoveTarget,
  } = dialogs;

  // --- Custom (workspace-defined) API connectors ------------------------------
  // The creation wizard (paste a spec, preview, pick tools, authenticate,
  // create) stays its own multi-phase flow; an already-installed instance
  // renders as an ordinary row in the Connectors section via CustomApiSection.

  function openCustomApi() {
    if (
      customApi.draft.url.trim() ||
      customApi.preview ||
      customApi.error ||
      customApi.editingInstance
    ) {
      dispatchCustomApi({ type: "open" });
      return;
    }
    dispatchCustomApi({ type: "new" });
  }

  function editCustomApi(
    instance: ApiIntegrationInstallationSummary,
    intent: "update" | "reconnect",
  ) {
    const connection = instance.connectionId
      ? ((connections ?? []).find((candidate) => candidate.id === instance.connectionId) ?? null)
      : null;
    dispatchCustomApi({ type: "edit", intent, instance, connection });
  }

  /**
   * Reads the API. `adopt` is for a sign-in's Connection, which joins the
   * wizard only once this preview settles (see `customApiPreviewActions`).
   */
  async function previewCustomApi(
    connection = customApiPreviewConnection(customApi),
    signal?: AbortSignal,
    adopt = false,
  ) {
    let source;
    try {
      source = customApiSourceFromDraft(customApi.draft);
    } catch (error) {
      dispatchCustomApi({
        type: "preview_error",
        message: userErrorText(error),
        authenticationMayBeRequired: false,
      });
      return;
    }
    for (const action of customApiPreviewStartActions(adopt)) dispatchCustomApi(action);
    // A sign-in attempt's preview can return after the wizard was closed and
    // another setup started: it then leaves the wizard alone.
    const read = await previewForCustomApiAttempt({
      signal,
      read: () =>
        client.previewApiIntegration(workspaceId, {
          source,
          // The Connection's own ownership, which a renewal keeps whatever the draft says.
          ...(connection
            ? { connectionId: connection.id, ownership: connectionOwnership(connection) }
            : {}),
        }),
    });
    for (const action of customApiPreviewActions(read, {
      connection,
      adopt,
      previewError: (error) => ({
        type: "preview_error",
        message: `Couldn't read this API. ${userErrorText(error)}`,
        authenticationMayBeRequired: customApiAuthenticationMayBeRequired(source, error),
      }),
    })) {
      dispatchCustomApi(action);
    }
  }

  // Consent-gated connect journey for a custom API: started when the person
  // submits credentials (or installs a keyless API), finished by the install.
  const customApiJourney = useRef<IntegrationConnectTracker | null>(null);
  const startCustomApiJourney = () => {
    customApiJourney.current?.finish("abandoned");
    customApiJourney.current = beginIntegrationConnect("other", "custom");
  };

  async function authenticateCustomApi() {
    startCustomApiJourney();
    let connection: ConnectionMetadata;
    dispatchCustomApi({ type: "phase", phase: "creating_connection", error: null });
    try {
      if (customApi.draft.connectionMode === "existing") {
        const selectedConnection = (connections ?? []).find(
          (candidate) => candidate.id === customApi.draft.existingConnectionId,
        );
        if (!selectedConnection) throw new Error("Choose a compatible existing Connection.");
        connection = selectedConnection;
      } else {
        const providerDomain =
          customApi.preview?.providerDomain ?? customApiProviderDomain(customApi.draft);
        connection = await client.createConnection(
          workspaceId,
          customApiConnectionRequest({
            preview: customApi.preview,
            draft: customApi.draft,
            providerDomain,
          }),
        );
        await refresh();
      }
      dispatchCustomApi({ type: "connection", connection });
      await previewCustomApi(connection);
    } catch (error) {
      customApiJourney.current?.finish(integrationConnectErrorOutcome(error));
      customApiJourney.current = null;
      dispatchCustomApi({
        type: "phase",
        phase: "auth",
        error: `Couldn't connect your account. ${userErrorText(error)}`,
      });
    }
  }

  async function installCustomApi() {
    const validationError = customApiInstallValidationError(customApi);
    if (validationError) {
      dispatchCustomApi({ type: "phase", phase: "review", error: validationError });
      return;
    }
    const preview = customApi.preview!;
    const source = preview.source;
    if (source.kind === "openapi_document") {
      // The web flow only previews URL sources; an inline document must be
      // resent in full on install, which this echo intentionally omits.
      dispatchCustomApi({
        type: "phase",
        phase: "review",
        error: "Inline API documents are installed through the API.",
      });
      return;
    }
    dispatchCustomApi({ type: "phase", phase: "installing", error: null });
    const editing = customApi.editingInstance;
    if (!customApiJourney.current && !editing) startCustomApiJourney();
    try {
      await client.installApiIntegration(workspaceId, {
        source,
        expectedRevisionId: preview.revisionId,
        expectedContentSha256: preview.contentSha256,
        ...(customApi.connection && preview.auth.kind !== "none"
          ? {
              connectionId: customApi.connection.id,
              // The Connection's own ownership, as Preview sends it.
              ownership: connectionOwnership(customApi.connection),
            }
          : {}),
        instanceKey: editing?.instanceKey ?? `custom-${crypto.randomUUID()}`,
        displayName: customApi.draft.displayName.trim(),
        ...(editing ? { expectedInstanceVersion: editing.instanceVersion } : {}),
        allowedTools: customApi.selectedTools,
      });
      await refresh();
      onRuntimeChanged();
      toast.success(`${customApi.draft.displayName.trim()} ${editing ? "updated" : "installed"}`, {
        description: `${customApi.selectedTools.length} tools are available through this exact instance.`,
      });
      customApiJourney.current?.finish("connected");
      customApiJourney.current = null;
      dispatchCustomApi({ type: "reset" });
    } catch (error) {
      customApiJourney.current?.finish(integrationConnectErrorOutcome(error));
      customApiJourney.current = null;
      dispatchCustomApi({
        type: "phase",
        phase: "review",
        error: `Couldn't ${editing ? "update" : "install"} this API. ${userErrorText(error)}`,
      });
    }
  }

  function customApiBack() {
    if (customApi.phase === "review" && customApi.preview?.auth.kind !== "none") {
      dispatchCustomApi({ type: "phase", phase: "auth", error: null });
      return;
    }
    dispatchCustomApi({ type: "phase", phase: "source", error: null });
  }

  // Another workspace starts from no list and discards reads still in flight.
  useEffect(() => {
    customApiOAuthAppsReads.current.changeWorkspace();
    setCustomApiOAuthApps(null);
  }, [client, workspaceId, customApiOAuthAppsReads, setCustomApiOAuthApps]);

  // The sign-in apps load when the wizard opens, so the authentication step can
  // offer "Sign in" for an API whose provider has one.
  useEffect(() => {
    if (!customApi.open) return;
    let cancelled = false;
    const reads = customApiOAuthAppsReads.current;
    const ticket = reads.startRead();
    void listCustomApiOAuthApps(client, workspaceId).then(
      (response) => {
        if (!cancelled && reads.isCurrent(ticket)) setCustomApiOAuthApps(response);
      },
      () => {
        if (!cancelled && reads.isCurrent(ticket)) setCustomApiOAuthApps(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, workspaceId, customApi.open, customApiOAuthAppsReads, setCustomApiOAuthApps]);

  // Closing the wizard stops waiting for a sign-in that never finished.
  useEffect(() => {
    if (customApi.open) return;
    customApiSignInAbort.current?.abort();
    customApiSignInAbort.current = null;
    setCustomApiSigningIn(false);
  }, [customApi.open, customApiSignInAbort, setCustomApiSigningIn]);

  // The sign-in window comes back to this page with `custom_api_oauth` set.
  // It reports the result of its own attempt on a same-origin channel (which
  // works even when the identity provider's cross-origin isolation severed it
  // from the page that opened it), then closes itself when it can. Opened any
  // other way, it says what happened and cleans the address.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const outcome = params.get("custom_api_oauth");
    if (!outcome) return;
    const result = customApiSignInResultFromSearch(window.location.search);
    if (result && typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(CUSTOM_API_SIGN_IN_CHANNEL);
      channel.postMessage(result);
      channel.close();
    }
    if (openedBySameOrigin()) {
      window.close();
      return;
    }
    const reason = params.get("reason");
    const cleaned = new URL(window.location.href);
    for (const key of CUSTOM_API_SIGN_IN_RESULT_PARAMS) cleaned.searchParams.delete(key);
    window.history.replaceState(null, "", `${cleaned.pathname}${cleaned.search}${cleaned.hash}`);
    if (outcome === "success") {
      toast.success("Signed in", {
        description: `The account is connected.${
          params.get("renewal") === "unavailable" ? ` ${CUSTOM_API_NO_RENEWAL_TEXT}` : ""
        } Close this window and finish setup in the other.`,
      });
    } else {
      toast.error("Sign-in didn't finish", { description: customApiOAuthFailureMessage(reason) });
    }
  }, []);

  async function saveCustomApiOAuthApp(
    providerDomain: string,
    request: SaveCustomApiOAuthAppRequest,
  ): Promise<boolean> {
    setCustomApiSavingApp(true);
    const workspace = customApiOAuthAppsReads.current.writeScope();
    let saved: CustomApiOAuthApp;
    try {
      saved = await saveCustomApiOAuthAppRequest(client, workspaceId, providerDomain, request);
    } catch (error) {
      toast.error("Couldn't save the sign-in app", { description: userErrorText(error) });
      return false;
    } finally {
      setCustomApiSavingApp(false);
    }
    toast.success(`Sign-in set up for ${providerDomain}`);
    applyCustomApiOAuthAppWrite(workspace, (current) => withSavedCustomApiOAuthApp(current, saved));
    return true;
  }

  async function deleteCustomApiOAuthApp(app: CustomApiOAuthApp): Promise<boolean> {
    setCustomApiSavingApp(true);
    const workspace = customApiOAuthAppsReads.current.writeScope();
    try {
      await deleteCustomApiOAuthAppRequest(client, workspaceId, app.providerDomain, app.version);
    } catch (error) {
      toast.error("Couldn't remove the sign-in app", { description: userErrorText(error) });
      return false;
    } finally {
      setCustomApiSavingApp(false);
    }
    applyCustomApiOAuthAppWrite(workspace, (current) =>
      withoutCustomApiOAuthApp(current, app.providerDomain),
    );
    toast.success(`Sign-in removed for ${app.providerDomain}`, {
      description:
        "Connected accounts stop renewing their access; members sign in again once sign-in is set up.",
    });
    return true;
  }

  // A successful save or removal is authoritative: it makes every earlier read
  // stale and updates the list itself. The reload afterwards only picks up
  // other changes, so its failure keeps the list as it is.
  function applyCustomApiOAuthAppWrite(
    workspace: number,
    apply: (
      current: ListCustomApiOAuthAppsResponse | null,
    ) => ListCustomApiOAuthAppsResponse | null,
  ) {
    const reads = customApiOAuthAppsReads.current;
    const ticket = reads.writeSucceeded(workspace);
    if (!ticket) return;
    setCustomApiOAuthApps(apply);
    void listCustomApiOAuthApps(client, workspaceId).then(
      (response) => {
        if (reads.isCurrent(ticket)) setCustomApiOAuthApps(response);
      },
      () => {},
    );
  }

  /**
   * Signs in to a custom API in a separate window, then picks up the
   * Connection that exact attempt created: the wizard keeps its preview and
   * tool choices. The window reports its attempt's result on a same-origin
   * channel; a sibling sign-in (another member, another tab) never counts, and
   * a closed-looking window is not a result, since cross-origin isolation can
   * make it look closed while consent is still open. Waiting ends with the
   * result, the person's Cancel, or after ten minutes. The window is opened
   * before any await so a pop-up blocker allows it. Each attempt has its own
   * window, and an attempt that was cancelled or replaced touches neither the
   * new attempt's window nor the wizard (`runCustomApiSignInAttempt`).
   */
  function signInCustomApi(providerDomain: string) {
    // Reconnect renews the exact Connection the install uses, keeping its ownership.
    const renewing = customApiSignInRenewal(customApi, connections, providerDomain);
    const ownership = renewing ? connectionOwnership(renewing) : customApi.draft.ownership;
    const attempt = crypto.randomUUID();
    const popup = window.open(
      "about:blank",
      customApiSignInWindowName(attempt),
      "popup,width=520,height=720",
    );
    if (!popup) {
      dispatchCustomApi({
        type: "phase",
        phase: "auth",
        error: "Allow pop-ups for this site to sign in, then try again.",
      });
      return;
    }
    if (typeof BroadcastChannel === "undefined") {
      popup.close();
      dispatchCustomApi({
        type: "phase",
        phase: "auth",
        error: "This browser can't finish a sign-in here. Paste a token instead.",
      });
      return;
    }
    customApiSignInAbort.current?.abort();
    const abort = new AbortController();
    customApiSignInAbort.current = abort;
    // Listen before the window can report, so no result is missed.
    const channel = new BroadcastChannel(CUSTOM_API_SIGN_IN_CHANNEL);
    const result = new Promise<CustomApiSignInResult | null>((resolve) => {
      const timeout = setTimeout(() => resolve(null), 10 * 60_000);
      const done = (value: CustomApiSignInResult | null) => {
        clearTimeout(timeout);
        resolve(value);
      };
      channel.onmessage = (event: MessageEvent) => {
        const reported = customApiSignInResultFor(event.data, attempt);
        if (reported) done(reported);
      };
      abort.signal.addEventListener("abort", () => done(null), { once: true });
    });
    startCustomApiJourney();
    setCustomApiSigningIn(true);
    dispatchCustomApi({ type: "phase", phase: "auth", error: null });
    void runCustomApiSignInAttempt({
      signal: abort.signal,
      popup,
      start: () =>
        startCustomApiOAuth(client, workspaceId, {
          providerDomain,
          ...(renewing ? { connectionId: renewing.id } : { ownership }),
          returnPath: customApiSignInReturnPath(window.location, attempt),
        }),
      result,
      // Exactly the Connection this attempt created, and still the sign-in asked for.
      findConnection: async (connectionId) =>
        (await client.listConnections(workspaceId)).find(
          (candidate) =>
            candidate.id === connectionId &&
            (!renewing || candidate.id === renewing.id) &&
            isCustomApiOAuthConnection(candidate, providerDomain, ownership),
        ) ?? null,
    })
      .then(async (outcome) => {
        if (outcome.kind === "superseded" || abort.signal.aborted) return;
        if (outcome.kind === "failed") {
          customApiJourney.current?.finish("abandoned");
          customApiJourney.current = null;
          dispatchCustomApi({
            type: "phase",
            phase: "auth",
            error: outcome.result
              ? `Sign-in didn't finish. ${customApiOAuthFailureMessage(outcome.result.reason)}`
              : "Sign-in didn't finish. Try again, or paste a token instead.",
          });
          return;
        }
        await refresh();
        if (abort.signal.aborted) return;
        if (outcome.renewalUnavailable) {
          toast.warning("Signed in without renewal", { description: CUSTOM_API_NO_RENEWAL_TEXT });
        }
        // Kept to this attempt until its preview settles, so Cancel meanwhile
        // leaves the fallback draft (a pasted token and its ownership) intact.
        await previewCustomApi(outcome.connection, abort.signal, true);
      })
      .catch((error) => {
        if (abort.signal.aborted) return;
        customApiJourney.current?.finish(integrationConnectErrorOutcome(error));
        customApiJourney.current = null;
        dispatchCustomApi({
          type: "phase",
          phase: "auth",
          error: `Couldn't sign in. ${userErrorText(error)}`,
        });
      })
      .finally(() => {
        channel.close();
        // A cancelled or replaced attempt leaves the waiting state to whoever
        // replaced it (Cancel and closing the wizard clear it themselves).
        if (customApiSignInAbort.current !== abort) return;
        customApiSignInAbort.current = null;
        setCustomApiSigningIn(false);
      });
  }

  /** Stop waiting for a sign-in the person gave up on. */
  function cancelCustomApiSignIn() {
    const abort = customApiSignInAbort.current;
    if (!abort) return;
    customApiSignInAbort.current = null;
    abort.abort();
    customApiJourney.current?.finish("abandoned");
    customApiJourney.current = null;
    setCustomApiSigningIn(false);
    dispatchCustomApi({ type: "phase", phase: "auth", error: null });
  }

  function toggleCustomApiTool(toolId: string, toolSelected: boolean) {
    const next = toolSelected
      ? [...new Set([...customApi.selectedTools, toolId])]
      : customApi.selectedTools.filter((candidate) => candidate !== toolId);
    dispatchCustomApi({ type: "tools", selectedTools: next });
  }

  async function previewRemoveCustomApi(instance: ApiIntegrationInstallationSummary) {
    setCustomApiBusyKey(instance.instanceKey);
    try {
      const preview = await client.previewApiIntegrationUninstall(
        workspaceId,
        instance.capabilityId,
        instance.instanceKey,
      );
      setCustomApiRemoveTarget({ instance, removesDefinition: preview.removesDefinition });
    } catch (error) {
      toast.error("Couldn't inspect removal impact", {
        description: userErrorText(error),
      });
    } finally {
      setCustomApiBusyKey(null);
    }
  }

  // An organization's API is managed in its settings; a workspace manager
  // only turns it off here or back on.
  async function setOrganizationApiHere(
    instance: ApiIntegrationInstallationSummary,
    enabledHere: boolean,
  ) {
    setCustomApiBusyKey(instance.instanceKey);
    try {
      await client.setOrganizationApiIntegrationHere(workspaceId, instance.capabilityId, {
        enabledHere,
      });
      await refresh();
      onRuntimeChanged();
      toast.success(
        enabledHere ? `${instance.displayName} is on here` : `${instance.displayName} is off here`,
        {
          description: enabledHere
            ? "Chats in this workspace can use it again."
            : "Chats in this workspace stop using it. Your organization's other workspaces keep it.",
        },
      );
    } catch (error) {
      toast.error("Couldn't change it", { description: userErrorText(error) });
    } finally {
      setCustomApiBusyKey(null);
    }
  }

  async function addOrganizationApiKey(connectionRequest: CreateConnectionRequest) {
    if (!ownKeyFor) return;
    const instance = ownKeyFor;
    await client.createConnection(workspaceId, connectionRequest);
    await refresh();
    onRuntimeChanged();
    setOwnKeyFor(null);
    toast.success(`Your ${organizationApiKeyNoun(instance)} for ${instance.displayName} is added`, {
      description: "Only you can use it.",
    });
  }

  async function removeCustomApiInstance(): Promise<boolean> {
    if (!customApiRemoveTarget) return false;
    const { instance } = customApiRemoveTarget;
    setCustomApiBusyKey(instance.instanceKey);
    try {
      await client.uninstallApiIntegration(
        workspaceId,
        instance.capabilityId,
        instance.instanceKey,
        {
          expectedInstallationVersion: instance.installationVersion,
          expectedInstanceVersion: instance.instanceVersion,
        },
      );
      setCustomApiRemoveTarget(null);
      await refresh();
      onRuntimeChanged();
      toast.success(`${instance.displayName} removed`, {
        description: "Its Connection was retained and can be reused or disconnected separately.",
      });
      return true;
    } catch (error) {
      toast.error("Couldn't remove this instance", {
        description: userErrorText(error),
      });
      return false;
    } finally {
      setCustomApiBusyKey(null);
    }
  }

  return {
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
  };
}

type CustomApiSetup = ReturnType<typeof useCustomApiSetup>;

/** Finishing a sign-in that comes back from another site or the desktop app. */
function useOAuthReturns({
  workspaceCatalog,
  navigation,
  dialogs,
  workspaceId,
  catalogConnectionAccounts,
}: {
  workspaceCatalog: CapabilitiesCatalogState;
  navigation: CapabilitiesNavigation;
  dialogs: CapabilitiesDialogs;
  workspaceId: string;
  catalogConnectionAccounts: {
    connections: ConnectionMetadata[] | null;
    loadFailed: boolean;
    accessDenied: boolean;
    onRetry: () => void;
    ownReach: { client: ChatClient<OpenGeniBrowserClient>; workspaceId: string };
  };
}) {
  const { context, client, onRuntimeChanged, items, setItems, fetchConnections, loading, refresh } =
    workspaceCatalog;
  const { setBusyId, setQuery, navigate, searchStr, clearReturnParams, setSelected } = navigation;
  const { setSheetError, setCallbackNotice, setOpenIntegration } = dialogs;

  const personalGitHubOAuthHandled = useRef(false);
  useEffect(() => {
    if (personalGitHubOAuthHandled.current) return;
    const result = personalGitHubOAuthReturn(window.location.search);
    if (!result) return;
    personalGitHubOAuthHandled.current = true;
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${result.cleanedSearch}${window.location.hash}`,
    );
    setOpenIntegration("github", true);
    if (result.outcome === "success") {
      // The GitHub page opens its repository chooser once the connection loads.
      markPersonalGitHubRepositoryChooser(workspaceId);
      void context
        .refreshPersonalGitHub(workspaceId, undefined, { userInitiated: true })
        .then(() => {
          toast.success("Your GitHub is connected");
        });
      return;
    }
    toast.error("Couldn't connect your GitHub", {
      description: personalGitHubOAuthFailureMessage(result.reason),
    });
  }, [context, workspaceId, setOpenIntegration]);

  const socialOAuthHandled = useRef(false);
  useEffect(() => {
    if (socialOAuthHandled.current || loading) return;
    const params = new URLSearchParams(window.location.search);
    const outcome = params.get("social_oauth");
    if (!outcome) return;
    socialOAuthHandled.current = true;
    const itemId = params.get("connect_item");
    const accountHandle = params.get("accountHandle");
    clearReturnParams();
    if (outcome === "success") {
      void refresh();
      toast.success(accountHandle ? `Connected @${accountHandle}` : "Social account connected");
      return;
    }
    const reason = params.get("reason");
    const item = itemId ? (items.find((candidate) => candidate.id === itemId) ?? null) : null;
    const message = oauthCallbackFailureMessage(reason);
    if (item) {
      setSheetError(message);
      setSelected(
        {
          id: item.id,
          registry: false,
          snapshotFallback: false,
          snapshot: item,
        },
        true,
      );
    } else {
      setCallbackNotice(message);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, items, setQuery, setSheetError, setCallbackNotice]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (
      params.get("google_drive") === "error" &&
      params.get("reason") === "google_drive_native_retired"
    ) {
      setCallbackNotice(
        "The previous Google Drive connected tool is retired. Connect Google Drive MCP and use an automation for recurring work. Your imported documents and history are kept.",
      );
      clearReturnParams();
    }
  }, [clearReturnParams, setCallbackNotice]);

  const driveReturnHandled = useRef(false);
  useEffect(() => {
    if (driveReturnHandled.current || loading) return;
    const params = new URLSearchParams(window.location.search);
    const nonce = params.get(DRIVE_CONNECT_RETURN_PARAM);
    if (!nonce) return;
    driveReturnHandled.current = true;
    let active = true;
    void resolveDriveConnectReturn({ client, workspaceId, nonce, storage: window.sessionStorage })
      .then(async ({ itemId, connectionId }) => {
        if (!active) return;
        const catalog = await client.listCapabilities(workspaceId);
        if (!active) return;
        const item = catalog.items.find((candidate) => candidate.id === itemId);
        if ((item?.mcpUrl ?? item?.endpointUrl) !== DRIVE_MCP_URL)
          throw new Error("The Google Drive connector changed. Open Drive to finish setup.");
        const finished = await resumeOAuthConnect(
          itemId,
          connectionId,
          "drivemcp.googleapis.com",
          "personal",
        );
        if (!active || !finished) return;
        completeDriveConnectReturn(workspaceId, nonce, window.sessionStorage);
        const url = new URL(window.location.href);
        if (url.searchParams.get(DRIVE_CONNECT_RETURN_PARAM) === nonce) {
          url.searchParams.delete(DRIVE_CONNECT_RETURN_PARAM);
          window.history.replaceState(window.history.state, "", url.toString());
        }
      })
      .catch((error: unknown) => {
        if (!active) return;
        const message = userErrorText(
          error,
          "Google Drive setup could not be checked. Reload to try again.",
        );
        setCallbackNotice(message);
        toast.error("Google Drive setup needs attention", { description: message });
      });
    return () => {
      active = false;
      driveReturnHandled.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, client, workspaceId, setCallbackNotice]);

  // Resume an OAuth round-trip. The callback lands back on this path with
  // ?integration_oauth=success|error; we read it once, strip it from the URL,
  // and either auto-enable with the fresh connection or reopen the sheet with a
  // human error + retry. Runs after the catalog loads so the item is resolvable.
  // Keyed by the search it read: the desktop app can bring a later outcome to
  // this page while it is open, without a reload.
  const oauthHandled = useRef<string | null>(null);
  useEffect(() => {
    if (loading) return;
    const search = window.location.search;
    if (oauthHandled.current === search) return;
    const params = new URLSearchParams(search);
    const outcome = params.get("integration_oauth");
    if (!outcome) return;
    // Provider-definition API integrations have their own immutable preview/install
    // continuation. Leave those callback parameters intact for the control
    // center instead of treating them as a legacy MCP catalog connection.
    if (params.has("api_integration_definition")) return;
    oauthHandled.current = search;

    const itemId = params.get("connect_item");
    // Strip the OAuth params so a refresh doesn't reprocess them.
    clearReturnParams();

    const connectionId = params.get("connectionId");
    if (outcome === "success" && connectionId && desktopConnectAlreadyFinished(connectionId)) {
      // The app finished this connection while the browser was still open.
      void refresh();
      return;
    }
    if (outcome === "success" && connectionId) {
      // The hand-back arrived first: finish here, and stop watching for it.
      rememberDesktopConnectFinished(connectionId);
      setDesktopWatch(null);
    }
    if (outcome === "success") {
      const { directReturnTo: backTo } = catalogNavigation(params);
      void resumeOAuthConnect(
        itemId,
        connectionId,
        params.get("providerDomain"),
        oauthConnectionOwnership(params.get("ownership")),
        oauthServerFinish(params.get("capability")),
      ).then((finished) => {
        if (finished && backTo) void navigate({ href: backTo.path });
      });
    } else {
      const reason = params.get("reason");
      const message = mcpOAuthCallbackFailureMessage(params.get("stage"), reason);
      const item = itemId ? (items.find((candidate) => candidate.id === itemId) ?? null) : null;
      if (item) {
        setSheetError(message);
        setSelected(
          {
            id: item.id,
            registry: false,
            snapshotFallback: false,
            snapshot: item,
          },
          true,
        );
      } else {
        setCallbackNotice(message);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, items, setQuery, searchStr, setSheetError, setCallbackNotice]);

  // An agent recommendation deep-links to the same human-reviewed setup sheet
  // as a marketplace click. Loading the live catalog again prevents an old
  // session event from authorizing a removed or changed entry.
  const suggestionHandled = useRef(false);
  useEffect(() => {
    if (suggestionHandled.current || loading) return;
    const params = new URLSearchParams(window.location.search);
    const capabilityId = params.get("suggested_capability");
    if (!capabilityId) return;
    suggestionHandled.current = true;
    clearReturnParams();
    const item = items.find((candidate) => candidate.id === capabilityId);
    if (item) {
      setSelected(
        {
          id: item.id,
          registry: false,
          snapshotFallback: false,
          snapshot: item,
        },
        true,
      );
    } else {
      clearReturnParams(capabilityId.replace(/^[^:]+:/, ""));
      toast.error("That recommended capability is no longer available");
    }
  }, [loading, items, setQuery, setSelected, clearReturnParams]);

  // Deep-link from an in-session reconnect card for an api-key connection:
  // ?reconnect_domain=<domain> opens the connect sheet for the enabled item on
  // that provider so the credential can be re-entered. Runs after the catalog
  // loads (it resolves the item by connectionRef domain); a miss just seeds the
  // search so the user can find it. Stripped from the URL after one read.
  const reconnectHandled = useRef(false);
  useEffect(() => {
    if (reconnectHandled.current || loading) return;
    const params = new URLSearchParams(window.location.search);
    const domain = params.get("reconnect_domain");
    if (!domain) return;
    reconnectHandled.current = true;
    clearReturnParams();
    const item = items.find(
      (candidate) =>
        candidate.enabled &&
        candidate.connectionRef &&
        sameConnectorProviderDomain(candidate.connectionRef.providerDomain, domain),
    );
    if (item) {
      setSelected(
        {
          id: item.id,
          registry: false,
          snapshotFallback: false,
          snapshot: item,
        },
        true,
      );
    } else {
      clearReturnParams(domain);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, items, setQuery]);

  async function resumeOAuthConnect(
    itemId: string | null,
    connectionId: string | null,
    providerDomain: string | null,
    ownership: ConnectionOwnership | null,
    // What the sign-in callback already did with the capability. The callback
    // turns it on itself, so this page usually only shows the result.
    serverFinish: "enabled" | "on" | null = null,
  ) {
    setBusyId(itemId ?? "oauth-return");
    // Hoisted above the try so the catch can reopen the sheet from the freshly
    // fetched rows (falling back to closure items only if the fetch itself failed).
    let freshItems: CapabilityCatalogItem[] | null = null;
    try {
      // Resolve the item from a FRESH catalog fetch: a registry item persisted
      // moments before the redirect won't be in the pre-redirect snapshot.
      const [catalog, conns] = await fetchOAuthReturnRows(client, workspaceId, fetchConnections);
      freshItems = catalog.items;
      setItems(catalog.items);
      const item =
        (itemId ? catalog.items.find((candidate) => candidate.id === itemId) : undefined) ?? null;
      const action = oauthResumeAction(item, connectionId);

      if (action === "missing") {
        // Connection was created but the catalog row is gone - never leave the
        // success half-handled silently; say plainly it wasn't enabled.
        toast.success(
          "Connected - but this connected tool is no longer in the catalog, so it wasn't enabled.",
        );
        return false;
      }
      if (action === "no_connection") {
        toast.success(`Connected ${item!.name}. Open it to finish enabling.`);
        return false;
      }
      if (action === "reconnect") {
        // Already enabled: the exact pinned row was refreshed in place, or a
        // personal account (refreshed or newly added) joined the generic binding,
        // or the sign-in callback turned it on.
        onRuntimeChanged();
        catalogConnectionAccounts.onRetry();
        toast.success(
          serverFinish === "enabled" && !items.find((candidate) => candidate.id === itemId)?.enabled
            ? `Connected and enabled ${item!.name}`
            : item!.connectionRef?.connectionId === connectionId && serverFinish !== "enabled"
              ? `Reconnected ${item!.name}`
              : `Connected ${item!.name}`,
        );
        return true;
      }

      // Build the enable connectionRef from the redirect's own authoritative
      // values - the callback carries the canonical providerDomain alongside the
      // connectionId - so enabling never depends on listConnections succeeding
      // (a transient failure or a grant without connections:read would otherwise
      // leave the connection created but the capability un-enabled). Fall back to
      // the fetched row only for an older callback that omitted providerDomain.
      const refDomain =
        providerDomain ??
        conns?.find((candidate) => candidate.id === connectionId)?.providerDomain ??
        null;
      if (!refDomain) {
        toast.success(`Connected ${item!.name}. Open it to finish enabling.`);
        return false;
      }
      const returnedConnection = conns?.find((candidate) => candidate.id === connectionId) ?? null;
      const resolvedOwnership =
        ownership ?? (returnedConnection?.subjectId === null ? "workspace" : "personal");
      await client.enableCapability(workspaceId, item!.id, {
        connectionRef: oauthConnectionRef(
          resolvedOwnership,
          connectionId!,
          refDomain,
          catalogConnectionAccountSelection(item!),
        ),
      });
      await refresh();
      onRuntimeChanged();
      // An already-enabled item reached here only because its old connection row
      // was gone and OAuth minted a new one - that's a reconnect, not a first enable.
      catalogConnectionAccounts.onRetry();
      toast.success(
        !item!.enabled
          ? `Connected and enabled ${item!.name}`
          : item!.connectionRef?.accountSelection === "all_eligible"
            ? `Connected ${item!.name}`
            : `Reconnected ${item!.name}`,
      );
      return true;
    } catch (error) {
      // The sign-in callback may have turned it on at the same moment (the
      // desktop app sees the new account as soon as it is saved). If it is on
      // with this account now, setup is done.
      if (itemId && connectionId) {
        const settled = await client.listCapabilities(workspaceId).catch(() => null);
        const now = settled?.items.find((candidate) => candidate.id === itemId) ?? null;
        if (settled && now && oauthResumeAction(now, connectionId) === "reconnect") {
          setItems(settled.items);
          onRuntimeChanged();
          catalogConnectionAccounts.onRetry();
          toast.success(`Connected ${now.name}`);
          return true;
        }
      }
      const copy = capabilityErrorToast(error, "Couldn't finish connecting");
      setSheetError(copy.description);
      // Reopen the sheet on the item so the failure has a Retry, when resolvable.
      const item = itemId
        ? ((freshItems ?? items).find((candidate) => candidate.id === itemId) ?? null)
        : null;
      if (item)
        setSelected(
          {
            id: item.id,
            registry: false,
            snapshotFallback: false,
            snapshot: item,
          },
          true,
        );
      toast.error(copy.title, { description: copy.description });
      return false;
    } finally {
      setBusyId(null);
    }
  }

  // In the desktop app a connection's sign-in finishes in the person's
  // browser. Watch for the new connection and finish here as soon as it
  // appears, instead of waiting for the browser to hand the person back.
  const [desktopWatch, setDesktopWatch] = useState<DesktopConnectWatch | null>(null);
  const resumeFromWatch = useRef(resumeOAuthConnect);
  resumeFromWatch.current = resumeOAuthConnect;
  useEffect(() => {
    if (!desktopWatch) return;
    let stopped = false;
    let checking = false;
    const check = async () => {
      if (stopped || checking) return;
      if (Date.now() > desktopWatch.until) {
        stopped = true;
        setDesktopWatch(null);
        return;
      }
      checking = true;
      try {
        const finished = finishedDesktopConnection(
          desktopWatch,
          await client.listConnections(workspaceId),
          (id) => desktopConnectAlreadyFinished(id),
        );
        if (!finished || stopped) return;
        stopped = true;
        setDesktopWatch(null);
        rememberDesktopConnectFinished(finished.id);
        await resumeFromWatch.current(
          desktopWatch.itemId,
          finished.id,
          finished.providerDomain,
          desktopWatch.ownership,
        );
      } catch {
        // Read again on the next tick.
      } finally {
        checking = false;
      }
    };
    const timer = window.setInterval(() => void check(), DESKTOP_CONNECT_POLL_MS);
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [desktopWatch, client, workspaceId]);

  return { setDesktopWatch };
}

/** The page itself. */
function CapabilitiesView({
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

function CapabilitiesBody({ workspaceId, initialSection, readyMadeKind }: CapabilitiesRouteProps) {
  const workspaceCatalog = useCapabilitiesCatalogState({ workspaceId });
  const {
    context,
    client,
    onRuntimeChanged,
    catalogData,
    items,
    nativeConnectCatalog,
    authorityKey,
    connections,
    connectionsLoadFailed,
    connectionsAccessDenied,
    accounts,
    apiIntegrationDefinitions,
    apiIntegrationInstances,
    socialConnections,
    slackInstallationBindings,
    memberIntegrationSetup,
    loading,
    refresh,
  } = workspaceCatalog;
  const navigation = useCapabilitiesNavigation({ workspaceCatalog, workspaceId, initialSection });
  const {
    busyId,
    setBusyId,
    query,
    hasQuery,
    navigate,
    returnTo,
    catalogParent,
    directReturnTo,
    goTo,
    clearReturnParams,
    itemKey,
    selected,
    setSelected,
  } = navigation;
  const dialogs = useCapabilitiesDialogs({ workspaceCatalog, navigation });
  const {
    captureCatalogScroll,
    sheetOpenerRef,
    integrationOpenerRef,
    setSheetError,
    setAddOpen,
    setAddError,
    openIntegration,
    setOpenIntegration,
    openService,
    skillRemoval,
    setSkillRemoval,
    setRegistryBusy,
    registryResults,
    setRegistryResults,
    registrySearched,
    setRegistrySearched,
    nativeConnectionFacts,
    connectorItems,
    featured,
  } = dialogs;

  // Community entries never hotlink a third-party logo: many are blank or
  // white-on-transparent marks, and each row would call out to the registry.
  const logoUrl = useCallback(
    (item: CapabilityCatalogItem) =>
      isCommunityCapability(item)
        ? item.logoAssetPath
          ? client.catalogAssetUrl(item.logoAssetPath)
          : null
        : capabilityLogoSource(item, (path) => client.catalogAssetUrl(path)),
    [client],
  );
  const connectionsLoaded = connections !== null;
  const connectionsRetryable = connectionsLoadFailed && !connectionsAccessDenied;
  const integrationAccess = apiIntegrationAccess(
    context.accessContext,
    workspaceId,
    memberIntegrationSetup,
  );
  // Skills are shared team procedures that Members may install and manage.
  const canManageSkills = hasWorkspacePermission(
    context.accessContext,
    workspaceId,
    "documents:manage",
  );

  // One adapter per integration maps its own data onto the shared view-model.
  // The row and the sheet know nothing provider-specific.
  const slack = useSlackIntegration({
    workspaceId,
    items,
    connections,
    connectionsLoaded,
    slackInstallationBindings,
    sheetOpen: openIntegration === "slack",
    refresh,
    onRuntimeChanged,
  });
  const github = useGitHubIntegration({ workspaceId, pageOpen: openIntegration === "github" });
  // Outlook Mail/Calendar/Contacts and OneDrive: one row per provider, folding
  // every connected account into that row's Connected accounts block. Every
  // curated definition here is oauth2-only, so a single shared effect (below)
  // handles the OAuth return for all of them.
  useApiIntegrationOAuthCallback({ workspaceId, refresh, onRuntimeChanged });
  // A setup interrupted after sign-in (closed dialog, reload, closed app)
  // finishes here without reopening it.
  useFinishUnfinishedConnectSetups({ workspaceId, refresh, onRuntimeChanged });
  const teamsBot = useTeamsBotIntegration({ workspaceId, refreshRevision: catalogData.revision });
  const microsoftTeams = useMicrosoftTeamsIntegration({
    workspaceId,
    definitions: apiIntegrationDefinitions,
    instances: apiIntegrationInstances,
    refresh,
    onRuntimeChanged,
    refreshRevision: catalogData.revision,
  });
  const outlookMail = useOutlookMailIntegration({
    workspaceId,
    definitions: apiIntegrationDefinitions,
    instances: apiIntegrationInstances,
    refresh,
    onRuntimeChanged,
    refreshRevision: catalogData.revision,
  });
  const outlookCalendar = useOutlookCalendarIntegration({
    workspaceId,
    definitions: apiIntegrationDefinitions,
    instances: apiIntegrationInstances,
    refresh,
    onRuntimeChanged,
    refreshRevision: catalogData.revision,
  });
  const outlookContacts = useOutlookContactsIntegration({
    workspaceId,
    definitions: apiIntegrationDefinitions,
    instances: apiIntegrationInstances,
    refresh,
    onRuntimeChanged,
    refreshRevision: catalogData.revision,
  });
  const oneDrive = useOneDriveIntegration({
    workspaceId,
    definitions: apiIntegrationDefinitions,
    instances: apiIntegrationInstances,
    refresh,
    onRuntimeChanged,
    refreshRevision: catalogData.revision,
  });
  const sharePoint = useSharePointIntegration({
    workspaceId,
    definitions: apiIntegrationDefinitions,
    instances: apiIntegrationInstances,
    refresh,
    onRuntimeChanged,
    refreshRevision: catalogData.revision,
  });
  const slackBotMode = slack.catalogName === "Opengeni bot";
  const integrations = [
    { ...slack, model: connectionAccessModel(slack.model, connectionsAccessDenied) },
    github,
    ...(teamsBot.visible ? [teamsBot] : []),
    microsoftTeams,
    outlookMail,
    outlookCalendar,
    outlookContacts,
    oneDrive,
    sharePoint,
  ].map((adapter) => ({
    ...adapter,
    model: nativeIntegrationModel(
      adapter.model,
      nativeConnectCatalog,
      slackBotMode,
      () => void refresh(),
    ),
  }));
  const connectorChip = (item: CapabilityCatalogItem) =>
    !item.enabled && nativeCatalogItemCannotConnect(item)
      ? { label: "Unavailable" as const, tone: "plain" as const }
      : connectionAccessChip(
          capabilityStateChip(item, connectionHealth(item, accounts ?? [], accounts !== null)),
          connectionsAccessDenied,
        );
  // One state source with the item page: the reason names what needs fixing
  // and the row offers that page's one repair.
  const connectorRowStatus = (item: CapabilityCatalogItem) => {
    const health = connectionHealth(item, accounts ?? [], accounts !== null);
    return connectorRowHealth({
      item,
      health,
      chip: connectorChip(item),
      repairable: !connectionsAccessDenied,
      busy: busyId !== null,
      onRepair: () => repairFromList(item, health),
    });
  };
  const openIntegrationFrom = () => {
    integrationOpenerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    captureCatalogScroll();
  };
  const allConnectionServices = mergeConnectionServices([
    ...integrations
      .filter(({ model }) => nativeIntegrationVisible(model, nativeConnectCatalog, slackBotMode))
      .map(({ model }) => ({
        id: model.id,
        name: model.name,
        logo: (
          <CapabilityMark
            src={"logoSrc" in model.mark ? model.mark.logoSrc : null}
            name={model.name}
          />
        ),
        options: [
          {
            id: model.id,
            name: model.id === "slack" ? slack.catalogName : model.name,
            description: INTEGRATION_ROW_COPY[model.id] ?? model.description,
            status: model.chip.label,
            state: catalogStatusForChip(model.chip),
            connected: model.chip.label === "Connected" || model.chip.label === "Needs attention",
            onOpen: () => {
              openIntegrationFrom();
              setOpenIntegration(model.id);
            },
          },
        ],
      })),
    ...sortConnectorsForPresentation(connectorItems)
      // Without the bot, the Slack integration already is "your account".
      .filter(
        (item) =>
          !(
            !slackBotMode &&
            catalogServiceIdentity(item.id, item.name, item.providerDomain).id === "slack"
          ),
      )
      .map((item) => ({
        ...catalogServiceIdentity(item.id, item.name, item.providerDomain),
        logo: <CapabilityMark src={logoUrl(item)} name={item.name} />,
        options: [
          {
            id: item.id,
            name:
              catalogServiceIdentity(item.id, item.name, item.providerDomain).id === "slack"
                ? "Your account"
                : "Agent tools",
            description: personalExtensionOrigin(item)
              ? `From ${personalExtensionOrigin(item)}`
              : (capabilityDescription(item) ?? undefined),
            detail: connectorRowDetail(
              item,
              connectionHealth(item, accounts ?? [], accounts !== null),
            ),
            ...connectorRowStatus(item),
            connected: item.enabled,
            onOpen: () => openItem(item),
          },
        ],
      })),
  ]);
  // One row per provider: a provider with several modes opens its own page,
  // where the mode is chosen as an outcome.
  const connectionServices = allConnectionServices.map((service) =>
    collapseConnectionService(service, {
      description: SERVICE_ROW_COPY[service.id] ?? service.options[0]?.description,
      onOpen: () => {
        openIntegrationFrom();
        goTo(`service:${service.id}`);
      },
    }),
  );
  const { featuredServices, remainingServices } = partitionConnectionServices(
    connectionServices,
    true,
    featured,
    integrations.map(({ model }) => model.id),
    connectorItems,
  );
  // Connected first, then about 30 popular providers. The long tail of the
  // public registry is reached only by searching, labelled Community.
  const connectedServices = connectedConnectionServices(connectionServices);
  const availableFeaturedServices = featuredServices.filter(
    (service) => !connectedServices.includes(service),
  );
  const popularServices = availableFeaturedServices.slice(0, POPULAR_LIMIT);
  const communityServices = remainingServices.filter(
    (service) => !connectedServices.includes(service),
  );
  // The simplified interface's own apps first, wherever they rank among the popular.
  const simplifiedPartition = partitionSimplifiedInterfaceServices(availableFeaturedServices);
  const simplifiedApps = {
    apps: simplifiedPartition.apps,
    others: simplifiedPartition.others.slice(0, POPULAR_LIMIT),
  };
  const openIntegrationModel =
    integrations.find((adapter) => adapter.model.id === openIntegration)?.model ?? null;
  // The item the sheet renders, always from the live catalog. Registry items
  // aren't in `items` until persisted, so they fall back to their snapshot; a
  // non-registry selection with no live row resolves to null and the effect
  // below closes the sheet rather than render a ghost.
  const [authInspection, setAuthInspection] = useState<{
    id: string;
    url: string;
    kind: "oauth2" | "none" | "unknown";
    message?: string | undefined;
  } | null>(null);
  const [authInspectionRevision, setAuthInspectionRevision] = useState(0);
  const rawSelectedItem: CapabilityCatalogItem | null = useMemo(
    () => resolveSheetItem(selected, items),
    [selected, items],
  );
  const inspectUrl = rawSelectedItem?.mcpUrl ?? rawSelectedItem?.endpointUrl;
  const selectedItemId = rawSelectedItem?.id;
  const needsAuthInspection =
    rawSelectedItem?.kind === "mcp" &&
    !rawSelectedItem.enabled &&
    capabilityConnectPlan(rawSelectedItem).mode === "setup_required" &&
    Boolean(inspectUrl);
  useEffect(() => {
    if (!needsAuthInspection || !selectedItemId || !inspectUrl) return;
    let active = true;
    const id = selectedItemId;
    setAuthInspection(null);
    void client.inspectMcpAuthentication(workspaceId, inspectUrl).then(
      (result) => {
        if (active) setAuthInspection({ id, url: inspectUrl, ...result });
      },
      () => {
        if (active) setAuthInspection({ id, url: inspectUrl, kind: "unknown" });
      },
    );
    return () => {
      active = false;
    };
  }, [
    client,
    workspaceId,
    selectedItemId,
    inspectUrl,
    needsAuthInspection,
    authInspectionRevision,
  ]);
  const inspection =
    authInspection?.id === rawSelectedItem?.id && authInspection?.url === inspectUrl
      ? authInspection
      : null;
  const selectedItem =
    rawSelectedItem && needsAuthInspection
      ? {
          ...rawSelectedItem,
          authKind:
            inspection?.kind === "oauth2"
              ? ("oauth2" as const)
              : inspection?.kind === "none"
                ? ("none" as const)
                : null,
          metadata: {
            ...rawSelectedItem.metadata,
            authDiscovery: inspection?.kind ?? "checking",
            authDiscoveryMessage: inspection?.message,
          },
        }
      : rawSelectedItem;
  const selectedHealth: ConnectionHealth = selectedItem
    ? connectionHealth(selectedItem, accounts ?? [], accounts !== null)
    : { state: "none" };
  const currentWorkspace = context.workspaces.find((workspace) => workspace.id === workspaceId);
  const selectedConnectAccess = selectedItem
    ? catalogConnectAccess(
        selectedItem,
        context.accessContext?.workspaceGrants.find((grant) => grant.workspaceId === workspaceId),
        currentWorkspace?.kind,
        memberIntegrationSetup,
      )
    : null;
  const setupUnavailableFor = (item: CapabilityCatalogItem) => {
    const connectAccess =
      item === selectedItem
        ? selectedConnectAccess
        : catalogConnectAccess(
            item,
            context.accessContext?.workspaceGrants.find(
              (grant) => grant.workspaceId === workspaceId,
            ),
            currentWorkspace?.kind,
            memberIntegrationSetup,
          );
    return (
      nativeCatalogItemNotice(
        item,
        nativeConnectCatalog,
        () => void refresh(),
        nativeConnectionFacts,
      ) ??
      (connectAccess?.blocked ? { tone: "muted" as const, ...connectAccess.blocked } : undefined)
    );
  };
  const selectedSetupUnavailable = selectedItem ? setupUnavailableFor(selectedItem) : undefined;
  const selectedSocialConnections = selectedItem
    ? (() => {
        const plan = capabilityConnectPlan(selectedItem);
        return plan.mode === "social_oauth"
          ? socialConnections.filter((connection) => connection.provider === plan.provider)
          : [];
      })()
    : [];
  const selectedConnectPlan = selectedItem ? capabilityConnectPlan(selectedItem) : null;
  const selectedSocialSetupAvailable =
    selectedConnectPlan?.mode !== "social_oauth" ||
    nativeProviderAvailable(nativeConnectCatalog, selectedConnectPlan.provider);
  const canManageSocial = canManageSlackReactionSummon(context.accessContext, workspaceId);
  const canReadConnections =
    context.accessContext === null
      ? null
      : hasWorkspacePermission(context.accessContext, workspaceId, "connections:read");
  const catalogConnectionAccounts = useCatalogConnectionAccounts(
    client,
    workspaceId,
    authorityKey,
    canReadConnections,
    Boolean(
      selectedItem?.kind === "mcp" &&
      selectedItem.surfaceType !== "codex_apps" &&
      selectedItem.connectionRef?.authoritySource !== "host",
    ),
    catalogData.revision,
  );

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, canReadConnections, authorityKey]);

  const fikenOAuthHandled = useRef(false);
  useEffect(() => {
    if (fikenOAuthHandled.current) return;
    const params = new URLSearchParams(window.location.search);
    const outcome = params.get("fiken");
    if (!outcome) return;
    fikenOAuthHandled.current = true;
    const reason = params.get("reason");
    clearReturnParams();
    if (outcome === "connected") {
      void refresh();
      toast.success("Fiken connected");
    } else {
      toast.error("Couldn't connect Fiken", {
        description:
          reason === "provider_denied"
            ? "The Fiken authorization was declined."
            : reason === "provider_error"
              ? "Fiken refused the connection. Your Fiken user may not be approved for this app yet."
              : reason === "no_api_company"
                ? "The Fiken account has API access to no company. Order API module access in Fiken first."
                : // An expired or reused link is not a reason to switch to a token.
                  (oauthCallbackReasonMessage(reason) ??
                  "Try again, or connect with a personal API token instead."),
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);

  // Close the page if a live-bound selection vanished from the catalog after a
  // refresh (deleted/unregistered elsewhere) - never leave a ghost open. A
  // snapshot-fallback selection (registry result, or a just-created item not yet
  // in `items`, e.g. after a failed refresh) legitimately isn't in the catalog
  // yet, so it renders from its snapshot instead of being closed here.
  useEffect(() => {
    if (loading || !itemKey) return;
    if (selected?.snapshotFallback) return;
    if (!items.some((entry) => entry.id === itemKey)) {
      setSelected(null, true);
      setSheetError(null);
    }
  }, [itemKey, selected, items, loading, setSelected, setSheetError]);

  // Registry hits stay in state after a search; gate them on the searched term
  // still matching the live query so an old search never renders against a new
  // one (invalidation without a clearing effect that flashes stale tiles first).
  const visibleRegistry = registryResultsForQuery(query, registrySearched, registryResults);

  // `snapshotFallback` defaults to `registry` (a registry result renders from its
  // snapshot until persisted); the add-custom flow passes it explicitly for a
  // just-created item whose row may not be in `items` yet.
  function openItem(item: CapabilityCatalogItem, registry = false, snapshotFallback = registry) {
    const active = document.activeElement;
    sheetOpenerRef.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
    setSheetError(null);
    captureCatalogScroll();
    setSelected({ id: item.id, registry, snapshotFallback, snapshot: item });
  }
  const customApis = useCustomApiSetup({ workspaceCatalog, dialogs, workspaceId });

  // --- Connect flows ---------------------------------------------------------

  async function handleAction(action: ConnectAction): Promise<boolean> {
    // Removing or renaming one account is management of an existing row, never
    // fresh setup.
    if (
      !selected ||
      !selectedItem ||
      busyId !== null ||
      (selectedSetupUnavailable &&
        action.type !== "remove_connection" &&
        action.type !== "rename_connection" &&
        action.type !== "turn_on_here")
    )
      return false;
    return await runAction(selectedItem, selected.registry, action);
  }

  /** A list row's one repair; without one the item's page opens and offers it. */
  function repairFromList(item: CapabilityCatalogItem, health: ConnectionHealth) {
    const action = connectorRowRepairAction(item, health, {
      setupUnavailable: setupUnavailableFor(item) !== undefined,
    });
    if (action) void runAction(item, false, action);
    else openItem(item);
  }

  async function runAction(
    targetItem: CapabilityCatalogItem,
    registry: boolean,
    action: ConnectAction,
  ): Promise<boolean> {
    if (busyId !== null) return false;
    // Social authorization starts a new provider attempt even when existing
    // rows are retained for management. Disconnect never needs this readiness.
    if (
      action.type === "social_oauth" &&
      !nativeProviderAvailable(nativeConnectCatalog, action.provider)
    )
      return false;
    setBusyId(targetItem.id);
    setSheetError(null);
    // The id the sign-in returns to: a registry entry is saved first and gets its own.
    let returnItemId = targetItem.id;
    try {
      await performCapabilityAction(
        {
          client,
          workspaceId,
          item: targetItem,
          registry,
          connections: connectionsLoadFailed ? null : connections,
          canManageSkills,
          refresh,
          onRuntimeChanged,
          // The page stays open and shows the new state.
          onComplete: () => setSheetError(null),
          onSkillRemoval: setSkillRemoval,
          connectReturnUrl: window.location.href,
          returnPathFor: (id) => {
            returnItemId = id;
            // Keep both levels of Back navigation when sign-in reopens this item.
            const path = catalogConnectReturnPath(window.location.pathname, id);
            const back = new URLSearchParams(returnToSearch(returnTo) as Record<string, string>);
            if (catalogParent) back.set("catalogParent", catalogParent);
            return back.size > 0 ? `${path}&${back.toString()}` : path;
          },
          redirect: (url) => {
            watchDesktopConnect(targetItem, returnItemId, action);
            window.location.assign(url);
          },
        },
        action,
      );
      if (
        action.type === "remove_connection" ||
        action.type === "rename_connection" ||
        action.type === "turn_on_here"
      )
        catalogConnectionAccounts.onRetry();
      return true;
    } catch (error) {
      await refresh();
      if (
        action.type === "remove_connection" ||
        action.type === "rename_connection" ||
        action.type === "turn_on_here"
      )
        catalogConnectionAccounts.onRetry();
      const copy = capabilityErrorToast(error, "Something went wrong");
      setSheetError(
        isMissingCredentialsError(error)
          ? "This connected tool needs credentials before it can be enabled."
          : copy.description,
      );
      toast.error(copy.title, { description: copy.description });
      return false;
    } finally {
      setBusyId(null);
    }
  }

  async function removeSelectedSkill(): Promise<boolean> {
    if (!skillRemoval || skillRemoval.preview.installationVersion === null) return false;
    setBusyId(skillRemoval.item.id);
    try {
      const result = await client.uninstallSkill(workspaceId, skillRemoval.item.id, {
        expectedInstallationVersion: skillRemoval.preview.installationVersion,
      });
      await refresh();
      onRuntimeChanged();
      toast.success(`Removed ${skillRemoval.item.name}`, {
        description:
          skillReleaseMessage(result.skillReleases) ??
          (result.status === "retained_by_other_owners"
            ? "Another Plugin still owns this Skill, so it remains available."
            : "The Skill is no longer active in this workspace."),
      });
      setSkillRemoval(null);
      setSelected(null);
      return true;
    } catch (error) {
      const copy = capabilityErrorToast(error, "Couldn't remove Skill");
      toast.error(copy.title, { description: copy.description });
      return false;
    } finally {
      setBusyId(null);
    }
  }
  const { setDesktopWatch } = useOAuthReturns({
    workspaceCatalog,
    navigation,
    dialogs,
    workspaceId,
    catalogConnectionAccounts,
  });

  function watchDesktopConnect(
    item: CapabilityCatalogItem,
    itemId: string,
    action: ConnectAction,
  ): void {
    if (!desktopBridge || connections === null) return;
    if (
      action.type !== "oauth" &&
      action.type !== "reconnect_oauth" &&
      action.type !== "add_oauth_account"
    )
      return;
    // Google Drive resumes through its own return step.
    if ((item.mcpUrl ?? item.endpointUrl) === DRIVE_MCP_URL) return;
    const plan = capabilityConnectPlan(item);
    setDesktopWatch(
      startDesktopConnectWatch({
        itemId,
        providerDomain:
          plan.mode === "oauth"
            ? plan.providerDomain
            : (item.connectionRef?.providerDomain ?? null),
        mcpUrl: plan.mode === "oauth" ? plan.mcpUrl : (item.mcpUrl ?? item.endpointUrl ?? null),
        ownership: action.ownership,
        viewerSubjectId: context.accessContext?.subjectId ?? null,
        reconnectConnectionId: action.type === "reconnect_oauth" ? action.connectionId : null,
        connections,
      }),
    );
  }

  async function submitAddCustom(form: CapabilityFormState) {
    const input = capabilityInputFromForm(form);
    if (!input) return;
    setBusyId("add");
    setAddError(null);
    try {
      const created = await client.createCapability(workspaceId, input);
      if (form.enableAfterAdd) {
        // A freshly added item may still need credentials; open the sheet so the
        // connect flow drives it rather than firing a bare enable that 422s.
        const plan = capabilityConnectPlan(created);
        if (plan.mode === "enable") {
          const journey = beginIntegrationConnect("other", "custom");
          try {
            await client.enableCapability(workspaceId, created.id);
          } catch (error) {
            journey.finish(integrationConnectErrorOutcome(error));
            throw error;
          }
          journey.finish("connected");
          if (created.kind === "mcp") onRuntimeChanged();
          toast.success(
            created.kind === "mcp"
              ? `Added and enabled ${created.name}`
              : `Added and enabled ${created.name}`,
          );
        } else {
          toast.success(`Added ${created.name}`);
          // Freshly created: the row isn't in `items` until refresh() lands, and
          // a failed refresh must not drop the connect sheet - render from the
          // returned snapshot until the live row appears.
          openItem(created, false, true);
        }
      } else {
        toast.success(`Added ${created.name}`);
      }
      setAddOpen(false);
      await refresh();
    } catch (error) {
      // The dialog stays open on failure; say why there, next to the form.
      setAddError(addConnectionErrorCopy(error));
    } finally {
      setBusyId(null);
    }
  }

  // --- Registry search -------------------------------------------------------
  async function searchRegistry() {
    const term = query.trim();
    if (!term) return;
    setRegistryBusy(true);
    try {
      const response = await client.discoverMcpCapabilities(workspaceId, {
        query: term,
        limit: 30,
      });
      setRegistryResults(response.items);
      setRegistrySearched(term);
    } catch (error) {
      setRegistryResults([]);
      setRegistrySearched(null);
      toast.error("Couldn't search the registry", {
        description: userErrorText(error),
      });
    } finally {
      setRegistryBusy(false);
    }
  }

  // Search matches the same text the catalog rows show.
  const searchTerm = query.trim().toLowerCase();
  const serviceMatches = (service: (typeof connectionServices)[number]) =>
    [service.name, ...service.options.flatMap((option) => [option.name, option.description ?? ""])]
      .join(" ")
      .toLowerCase()
      .includes(searchTerm);
  const searchReviewed = hasQuery
    ? [
        ...connectedServices,
        ...featuredServices.filter((service) => !connectedServices.includes(service)),
      ].filter(serviceMatches)
    : [];
  const searchCommunity = hasQuery ? communityServices.filter(serviceMatches) : [];

  // --- The page for whatever row was opened ----------------------------------
  const serviceOf = (optionId: string) =>
    allConnectionServices.find(
      (service) =>
        service.options.length > 1 && service.options.some((option) => option.id === optionId),
    ) ?? null;
  const backFrom = (optionId: string) => {
    if (directReturnTo) {
      return {
        label: directReturnTo.label,
        onBack: () => void navigate({ href: directReturnTo.path }),
      };
    }
    const service = catalogParent === "list" ? null : serviceOf(optionId);
    return service
      ? { label: service.name, onBack: () => goTo(`service:${service.id}`) }
      : { label: "Capabilities", onBack: () => goTo(null) };
  };
  const servicePage = openService
    ? (allConnectionServices.find(
        (service) => service.id === openService && service.options.length > 1,
      ) ?? null)
    : null;
  return (
    <CapabilitiesView
      workspaceCatalog={workspaceCatalog}
      navigation={navigation}
      dialogs={dialogs}
      customApis={customApis}
      workspaceId={workspaceId}
      readyMadeKind={readyMadeKind}
      logoUrl={logoUrl}
      connectionsRetryable={connectionsRetryable}
      integrationAccess={integrationAccess}
      canManageSkills={canManageSkills}
      teamsBot={teamsBot}
      slackBotMode={slackBotMode}
      integrations={integrations}
      connectedServices={connectedServices}
      popularServices={popularServices}
      communityServices={communityServices}
      simplifiedApps={simplifiedApps}
      openIntegrationModel={openIntegrationModel}
      setAuthInspection={setAuthInspection}
      setAuthInspectionRevision={setAuthInspectionRevision}
      needsAuthInspection={needsAuthInspection}
      selectedItem={selectedItem}
      selectedHealth={selectedHealth}
      selectedConnectAccess={selectedConnectAccess}
      selectedSetupUnavailable={selectedSetupUnavailable}
      selectedSocialConnections={selectedSocialConnections}
      selectedSocialSetupAvailable={selectedSocialSetupAvailable}
      canManageSocial={canManageSocial}
      catalogConnectionAccounts={catalogConnectionAccounts}
      visibleRegistry={visibleRegistry}
      openItem={openItem}
      handleAction={handleAction}
      removeSelectedSkill={removeSelectedSkill}
      submitAddCustom={submitAddCustom}
      searchRegistry={searchRegistry}
      searchReviewed={searchReviewed}
      searchCommunity={searchCommunity}
      backFrom={backFrom}
      servicePage={servicePage}
    />
  );
}

/**
 * True while this integration has a real mutation in flight, from the adapter's
 * own footer state - never inferred from a chip label.
 */
export function integrationRowBusy(model: Pick<IntegrationViewModel, "footer">): boolean {
  return model.footer.kind !== "locked" && model.footer.busy === true;
}

/**
 * The row-icon quick-connect action for an integration: only when it is
 * genuinely not connected, its adapter offers a one-click setup, and that
 * setup is neither disabled nor already running. Guarding on `busy` here is
 * what stops a double click from starting two OAuth redirects with two
 * different minted instance keys.
 */
export function integrationQuickConnect(
  model: Pick<IntegrationViewModel, "chip" | "footer">,
): (() => void) | undefined {
  const { chip, footer } = model;
  if (chip.tone !== "idle" || footer.kind !== "setup") return undefined;
  if (footer.disabled === true || footer.busy === true) return undefined;
  return footer.onSetup;
}

/**
 * Connections you have, in the same rows as the catalog under them: logo,
 * name and one status line ("Connected"), and what needs you first.
 */
function ConnectedServiceList({ services }: { services: ConnectionCatalogService[] }) {
  const rows = services.flatMap((service) =>
    service.options.map((option) => ({
      service,
      option,
      name:
        service.options.length > 1 && option.name !== service.name
          ? `${service.name} · ${option.name}`
          : service.name,
    })),
  );
  // Two connections with one name read the same; their address tells them apart.
  const shared = new Set(
    rows.map((row) => row.name).filter((name, index, names) => names.indexOf(name) !== index),
  );
  return (
    <ConnectionInstalled
      // Not "Connected": a signed-out connection is listed here too, and its
      // row says so. The heading names whose they are, not their state.
      title="Your connections"
      items={rows.map(({ service, option, name }) => {
        const needsAttention = option.state === "attention" || option.state === "unavailable";
        return {
          id: `${service.id}/${option.id}`,
          name,
          icon: service.logo ?? <LogoTile name={name} />,
          status: option.status,
          // The account or address that needs signing in again, or that tells
          // two connections with one name apart.
          detail: needsAttention || shared.has(name) ? option.detail : undefined,
          needsAttention,
          // The row's one fix sits on the row: no second trip to its page.
          action: needsAttention ? option.action : undefined,
          onOpen: option.onOpen,
        };
      })}
    />
  );
}

/** The Plugins page MCP OAuth dialog with its consent-gated connect journey. */
function TrackedMcpConnectionCard({
  integrationClass,
  onConfigured,
  ...props
}: ComponentProps<typeof McpConnectionCard> & { integrationClass: IntegrationClass }) {
  const finish = useIntegrationConnectJourney(integrationClass, "oauth");
  return (
    <McpConnectionCard
      {...props}
      onConfigured={async () => {
        finish("connected");
        await onConfigured?.();
      }}
    />
  );
}
