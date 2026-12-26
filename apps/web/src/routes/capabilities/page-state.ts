import type { CapabilitiesSection } from "@/components/capabilities/capabilities-section";
import {
  CustomApiOAuthAppReads,
  customApiFlowReducer,
  filterCustomApiInstances,
  initialCustomApiFlowState,
} from "@/components/capabilities/custom-api-flow";
import { featuredConnectors } from "@/components/capabilities/featured-connectors";
import { capabilitiesListKey, setupTabLabel } from "@/components/capabilities/setup-tabs";
import { useAppContext } from "@opengeni/react/app/app-context";
import { nativeCatalogItemVisible } from "@opengeni/react/app/components/capabilities/native-connect-readiness";
import { useCapabilitiesCatalog } from "@opengeni/react/app/components/capabilities/use-capabilities-catalog";
import {
  type CapabilityFilter,
  type SheetSelection,
  isConnectorCatalogItem,
} from "@opengeni/react/app/lib/capabilities";
import { useListScrollPosition, useListSearch } from "@opengeni/react/app/lib/list-search";
import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";
import type {
  ApiIntegrationInstallationSummary,
  CapabilityCatalogItem,
  ListCustomApiOAuthAppsResponse,
  SkillUninstallPreview,
} from "@opengeni/react/app/types";
import type { SkillSummary } from "@opengeni/sdk";
import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import type { SkillOwnerFilter } from "../skills-panel";
import { catalogNavigation } from "./catalog-access";
import { CAPABILITIES_LIST_PARAMS, skillOwnerFilterOf } from "./provider-copy";

/** The workspace's catalog, connections and accounts. */
export function useCapabilitiesCatalogState({ workspaceId }: { workspaceId: string }) {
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

export type CapabilitiesCatalogState = ReturnType<typeof useCapabilitiesCatalogState>;

/** The open tab, search and item, all kept in the address. */
export function useCapabilitiesNavigation({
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

export type CapabilitiesNavigation = ReturnType<typeof useCapabilitiesNavigation>;

/** Which sheet or dialog is open, and the workspace's own API integrations. */
export function useCapabilitiesDialogs({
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
  const catalogShown = () => !new URLSearchParams(window.location.search).get("open");
  const captureCatalogScroll = () => {
    if (catalogShown()) {
      catalogScroll.current = capabilityFocusFallbackRef.current?.scrollTop ?? 0;
    }
  };
  // The catalog row a page opened from. Going on to another page from there keeps it.
  const rememberOpener = (opener: RefObject<HTMLElement | null>) => {
    if (!catalogShown()) return;
    const active = document.activeElement;
    opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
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
    rememberOpener,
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

export type CapabilitiesDialogs = ReturnType<typeof useCapabilitiesDialogs>;
