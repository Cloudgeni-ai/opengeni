import type {
  CapabilitiesSection,
  ReadyMadeKind,
} from "@/components/capabilities/capabilities-section";
import {
  addConnectionErrorCopy,
  capabilityDescription,
  catalogConnectAccess,
  isCommunityCapability,
} from "@/components/capabilities/capability-copy";
import {
  personalExtensionOrigin,
  sortConnectorsForPresentation,
} from "@/components/capabilities/catalog-presentation";
import {
  catalogServiceIdentity,
  collapseConnectionService,
  connectedConnectionServices,
  mergeConnectionServices,
  partitionConnectionServices,
} from "@/components/capabilities/connection-services";
import {
  connectorRowDetail,
  connectorRowHealth,
  connectorRowRepairAction,
} from "@/components/capabilities/connector-row-health";
import { partitionSimplifiedInterfaceServices } from "@/components/capabilities/simplified-interface-services";
import { skillReleaseMessage } from "@/components/capabilities/skill-release-message";
import { useFinishUnfinishedConnectSetups } from "@/components/capabilities/use-api-integration-accounts";
import { useCatalogConnectionAccounts } from "@/components/capabilities/use-catalog-connection-accounts";
import { useGitHubIntegration } from "@/components/capabilities/use-github-integration";
import { useMicrosoftTeamsIntegration } from "@/components/capabilities/use-microsoft-teams-integration";
import { useOneDriveIntegration } from "@/components/capabilities/use-onedrive-integration";
import { useOutlookCalendarIntegration } from "@/components/capabilities/use-outlook-calendar-integration";
import { useOutlookContactsIntegration } from "@/components/capabilities/use-outlook-contacts-integration";
import { useOutlookMailIntegration } from "@/components/capabilities/use-outlook-mail-integration";
import { useSharePointIntegration } from "@/components/capabilities/use-sharepoint-integration";
import {
  canManageSlackReactionSummon,
  useSlackIntegration,
} from "@/components/capabilities/use-slack-integration";
import { useTeamsBotIntegration } from "@/components/capabilities/use-teams-bot-integration";
import { startDesktopConnectWatch } from "@/lib/desktop-connect-watch";
import { catalogConnectReturnPath } from "@/lib/integrations-callback-return";
import type { ConnectAction } from "@opengeni/react/app/components/capabilities/capability-detail-sheet";
import { capabilityLogoSource } from "@opengeni/react/app/components/capabilities/capability-logo-source";
import {
  catalogStatusForChip,
  connectionAccessChip,
  connectionAccessModel,
} from "@opengeni/react/app/components/capabilities/integration-view-model";
import {
  nativeCatalogItemCannotConnect,
  nativeCatalogItemNotice,
  nativeIntegrationModel,
  nativeIntegrationVisible,
  nativeProviderAvailable,
} from "@opengeni/react/app/components/capabilities/native-connect-readiness";
import { canAdministerOrganization } from "@opengeni/react/app/lib/workspaces";
import { performCapabilityAction } from "@opengeni/react/app/components/capabilities/perform-capability-action";
import { useSignInSiteConfirm } from "@opengeni/react/app/components/capabilities/sign-in-site-confirm";
import {
  type CapabilityFormState,
  type ConnectionHealth,
  capabilityConnectPlan,
  capabilityErrorToast,
  capabilityInputFromForm,
  capabilityStateChip,
  connectionHealth,
  isMissingCredentialsError,
  registryResultsForQuery,
  resolveSheetItem,
} from "@opengeni/react/app/lib/capabilities";
import { desktopBridge } from "@opengeni/react/app/lib/desktop";
import { DRIVE_MCP_URL } from "@opengeni/react/app/lib/drive-connect-return";
import {
  beginIntegrationConnect,
  integrationConnectErrorOutcome,
} from "@opengeni/react/app/lib/integration-connect-analytics";
import { oauthCallbackReasonMessage } from "@opengeni/react/app/lib/oauth-callback-messages";
import { hasWorkspacePermission } from "@opengeni/react/app/lib/permissions";
import { returnToSearch } from "@opengeni/react/app/lib/return-to";
import type { CapabilityCatalogItem } from "@opengeni/react/app/types";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { CapabilityMark } from "@opengeni/react/ui/capability-page";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { apiIntegrationAccess } from "./catalog-access";
import { useCustomApiSetup } from "./custom-api-setup";
import { useOAuthReturns } from "./oauth-return";
import {
  useCapabilitiesCatalogState,
  useCapabilitiesDialogs,
  useCapabilitiesNavigation,
} from "./page-state";
import { INTEGRATION_ROW_COPY, POPULAR_LIMIT, SERVICE_ROW_COPY } from "./provider-copy";
import { CapabilitiesView } from "./view";

export type CapabilitiesRouteProps = {
  workspaceId: string;
  initialSection?: CapabilitiesSection | undefined;
  /** `?kind=` of Ready-made, for example agents from the Agents page. */
  readyMadeKind?: ReadyMadeKind | undefined;
  legacyRedirect?: boolean;
};

export function CapabilitiesBody({
  workspaceId,
  initialSection,
  readyMadeKind,
}: CapabilitiesRouteProps) {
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
  const { confirmSignIn, signInSiteDialog } = useSignInSiteConfirm();
  const {
    captureCatalogScroll,
    rememberOpener,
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

  const canUpdateOrganizationSkills = canAdministerOrganization({
    accessContext: context.accessContext,
    clientConfig: context.clientConfig,
    accountId: context.accessContext.workspaceGrants.find(
      (grant) => grant.workspaceId === workspaceId,
    )?.accountId,
  });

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
  // every connected account into that row's Connected accounts block.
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
    rememberOpener(integrationOpenerRef);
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
    rememberOpener(sheetOpenerRef);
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
      const completed = await performCapabilityAction(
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
          confirmSignIn,
        },
        action,
      );
      if (!completed) return false;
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
    <>
      {signInSiteDialog}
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
        canUpdateOrganizationSkills={canUpdateOrganizationSkills}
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
    </>
  );
}
