import {
  PROVIDER_CONNECTION_CONFIGS,
  ProviderAccessPage,
  ProviderConnectPage,
  type ProviderConnection,
  ProviderConnectionPage,
  ProviderConnectionRow,
  providerListed,
  useProviderConnection,
} from "@/components/ai-gateway-connection";
import { useCodexSubscriptions } from "@/components/codex-connection";
import { AllowedModelsFormPage } from "@/components/model-access-policy";
import {
  ACCOUNT_COLUMNS,
  CodexAccessPage,
  CodexAccountPage,
  CodexAccountRows,
  CodexConnectPage,
  type CodexPlaces,
  CodexSettingRows,
  type OrganizationCodexPool,
  codexListedCount,
  codexSectionVisible,
} from "@/components/models/codex-models";
import {
  type ConnectAudience,
  ConnectAudienceFields,
  EVERYONE,
  applyConnectAudience,
  audienceBlockedReason,
  useOrganizationWorkspaces,
} from "@/components/models/connect-audience";
import { offersDeploymentModelPrices } from "@/components/models/deployment-model-prices";
import { ElevenLabsVoiceConnection } from "@/components/models/elevenlabs-voice-connection";
import { OpenAiLiveVoiceConnection } from "@/components/models/openai-live-voice-connection";
import { OpenGeniCreditsRow } from "@/components/models/opengeni-credits-row";
import { OrganizationAnthropicApiKeys } from "@/components/models/organization-anthropic-api-keys";
import {
  OrgCodexAccessPage,
  OrgCodexAccountPage,
  OrgCodexConnectPage,
  type OrgCodexPlaces,
} from "@/components/models/organization-codex-models";
import {
  CompatibleEndpointConnectPage,
  CompatibleEndpointView,
  organizationEndpointConnect,
} from "@/components/models/organization-compatible-endpoints";
import {
  GATEWAYS,
  type ModelsWorkspace,
  OrganizationModelsList,
  possessive,
  readyOrganizationKeyModels,
} from "@/components/models/organization-models-list";
import { ORGANIZATION_PROVIDER_META } from "@/components/models/provider-metadata";
import { RealtimeVoiceSettingsRows } from "@/components/models/realtime-voice-settings";
import { AccountGroupHeading } from "@/components/models/subscription-account-ui";
import {
  type OrganizationSuperGrokPool,
  SuperGrokAccessPage,
  SuperGrokAccountPage,
  SuperGrokAccountRows,
  SuperGrokConnectPage,
  type SuperGrokPlaces,
  SuperGrokSettingRows,
  superGrokListedCount,
  superGrokSectionVisible,
} from "@/components/models/supergrok-models";
import { OrganizationCodexDetailPrefetch } from "@/components/models/use-organization-codex-overview";
import { VertexAiConnectPage } from "@/components/models/vertex-ai-connect";
import {
  WorkspaceModelKeyRows,
  useWorkspaceModelKeyConnect,
  useWorkspaceModelKeys,
  workspaceEndpointConnect,
} from "@/components/models/workspace-model-keys";
import { useOrganizationProviderConnection } from "@/components/organization-model-provider-connection";
import { useSuperGrokSubscriptions } from "@/components/supergrok-connection";
import { useOpenGeniCredits } from "@/lib/opengeni-credits";
import { useFocusOnNavigation } from "@/lib/use-focus-on-navigation";
import { useAppContext } from "@opengeni/react/app/app-context";
import { OwnSubscriptionPlanNote } from "@opengeni/react/app/components/credits/own-subscription-plan-notice";
import {
  ModelsListLabelProvider,
  ProviderTile,
  modelsScopeLabels,
  useModelsNavigation,
} from "@opengeni/react/app/components/models/models-ui";
import {
  type GatewayId,
  type ModelsView,
  type WorkspaceGatewayId,
  accountKey,
  accountKeyOf,
  connectStepOf,
} from "@opengeni/react/app/lib/models-route";
import { notifyModelConnectionsChanged } from "@opengeni/react/app/lib/shared-query";
import { useWorkspaceModelCatalog } from "@opengeni/react/app/lib/use-workspace-model-catalog";
import { DetailPage, DetailPageHeader } from "@opengeni/react/ui/detail-page";
import { DetailSkeleton } from "@opengeni/react/ui/detail-sheet";
import { FLUSH_DETAIL_PAGE_CLASS } from "@opengeni/react/ui/flush-form-page";
import { ListRow, RowList } from "@opengeni/react/ui/list-row";
import { Section } from "@opengeni/react/ui/section";
import { RetryButton } from "@opengeni/react/ui/retry-button";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AntigravityAccountPage,
  AntigravityAccountRows,
  AntigravityConnectPage,
  useAntigravityAccounts,
} from "../antigravity-models";
import {
  CursorAccountPage,
  CursorAccountRows,
  CursorConnectPage,
  useCursorAccounts,
} from "../cursor-models";
import { ClaudeCodeApiIntro } from "../claude-code-api-intro";
import {
  ClaudeAccessPage,
  ClaudeAccountPage,
  ClaudeAccountRows,
  ClaudeConnectPage,
  type ClaudePlaces,
  ClaudeSettingRows,
  type OrganizationClaudePool,
  claudeListedCount,
} from "../claude-subscription-models";
import {
  AccountRuleLocksPage,
  useModelAccountSettingsOverview,
  useWorkspaceModelAccountSettings,
} from "../model-account-settings";
import { ModelCompactionPage } from "../model-compaction-page";
import { ModelsRefreshControl } from "../models-refresh-control";
import { ModelsScopePicker } from "../models-scope-picker";
import { ConnectedSubscriptionUsagePool } from "../subscription-usage-pool";
import { useClaudeSubscriptions } from "../use-claude-subscriptions";
import { useOrganizationModelDefaults } from "../use-organization-model-defaults";
import {
  API_KEYS_FOR_ADMINS,
  ConnectPickerPage,
  connectChoices,
  subscriptionProvider,
} from "./connect-picker";
import {
  WorkspaceKeyFootnote,
  codexUsageReadout,
  modelCount,
  ownSubscriptionNote,
  payerPhrase,
  workspaceOwnedNote,
} from "./labels";
import { ModelsList, WhoCanConnect } from "./models-list";
import {
  ORGANIZATION_KIND,
  OrganizationGatewayPage,
  OrganizationGatewayRow,
  type OrganizationModelAccounts,
} from "./organization-accounts";

export type WorkspaceModelsPageProps = Parameters<typeof WorkspaceModelsPageBody>[0];

export function WorkspaceModelsPageBody({
  organizationAccounts,
  anchorWorkspaceId,
  workspacePage,
  workspaces,
  workspacesError = false,
  workspaceId,
  workspaceName,
  personal = false,
  organizationId,
  organizationName,
  canManageSettings,
  canManageCustomModels = canManageSettings,
  canAdministerWorkspace,
  canManageConnections,
  canManageOrganizationModels,
  organizationPeopleAdministrator = canManageOrganizationModels,
  account,
  view,
  onConnectionChange,
}: {
  /** The workspace the settings URL goes through (`/workspaces/<id>/organization`). */
  anchorWorkspaceId: string;
  /** `?workspace=` names this workspace: its model page, or a page opened from it. */
  workspacePage: boolean;
  /** The workspaces on the organization's list. */
  workspaces: readonly ModelsWorkspace[];
  /** The organization's workspace list couldn't be read. */
  workspacesError?: boolean;
  workspaceId: string;
  workspaceName: string;
  /** A Personal workspace: private to one person. */
  personal?: boolean;
  /** The organization that owns the workspace. */
  organizationId?: string | undefined;
  /** Its name, or "your organization" when it has none. */
  organizationName: string;
  /** Workspace admins: default model and Allowed models. */
  canManageSettings: boolean;
  /**
   * Add and remove the workspace's custom model entries: anyone who can start
   * chats in a shared workspace, as well as its settings managers. Defaults
   * to `canManageSettings`.
   */
  canManageCustomModels?: boolean;
  /**
   * The viewer holds `workspace:admin` here. A Personal workspace's owner
   * manages its settings without that grant, so a regular member's own
   * subscription there is connected as theirs (scope `user`), not as the
   * workspace's.
   */
  canAdministerWorkspace: boolean;
  /** Connect, change and disconnect this workspace's own accounts. */
  canManageConnections: boolean;
  /** Organization owners and admins: connect for everyone, and manage the organization's accounts. */
  canManageOrganizationModels: boolean;
  /**
   * An owner or admin acting as a person: also the organization's model
   * defaults. False for an account administrator without a person (a key or
   * service), which manages the subscription accounts only.
   */
  organizationPeopleAdministrator?: boolean;
  account: string | undefined;
  view: ModelsView | undefined;
  onConnectionChange: () => void;
  /** The organization's accounts, from `useOrganizationModelAccounts`. */
  organizationAccounts: OrganizationModelAccounts;
}) {
  const { client, clientConfig } = useAppContext();
  const claudeEnabled = clientConfig.claudeSubscriptionEnabled === true;
  const claudeCodeApiEnabled = clientConfig.claudeCodeApiKeyEnabled === true;
  const scope = useMemo(
    () => ({
      anchorWorkspaceId,
      workspaceId: workspacePage ? workspaceId : undefined,
    }),
    [anchorWorkspaceId, workspaceId, workspacePage],
  );
  const nav = useModelsNavigation(scope, { account, view });
  const [revision, setRevision] = useState(0);
  const [claudeSigningIn, setClaudeSigningIn] = useState(false);
  const connectionChanged = () => {
    setRevision((value) => value + 1);
    onConnectionChange();
  };
  const labels = modelsScopeLabels(organizationName, personal, workspaceName);
  const organizationAdmin = canManageOrganizationModels && Boolean(organizationId);
  const organizationPeopleAdmin = organizationPeopleAdministrator && Boolean(organizationId);
  const here = useMemo(() => ({ id: workspaceId, personal }), [workspaceId, personal]);

  /* This workspace's view of every provider. */
  const codex = useCodexSubscriptions({ client, workspaceId, canManage: canManageConnections });
  const grok = useSuperGrokSubscriptions({ client, workspaceId, canManage: canManageConnections });
  const google = useAntigravityAccounts(workspaceId, canManageConnections);
  const cursor = useCursorAccounts(workspaceId, canManageConnections);
  const cursorRows =
    cursor.accounts.length || cursor.loadError ? (
      <CursorAccountRows pool={cursor} onOpen={(id) => nav.openAccount(accountKey("cursor", id))} />
    ) : null;
  const googleRows =
    google.accounts.length || google.loadError ? (
      <AntigravityAccountRows
        pool={google}
        onOpen={(id) => nav.openAccount(accountKey("antigravity", id))}
      />
    ) : null;
  const claude = useClaudeSubscriptions({
    client,
    workspaceId,
    canManage: canManageConnections,
    enabled: claudeEnabled,
  });
  // A person's own subscriptions are kept in their Personal workspace and
  // serve them anywhere in the organization (SUB-OWN-03). On a shared
  // workspace's page everyone who can connect accounts, owners and admins
  // included, lists and manages their own here too, read through their
  // Personal workspace, and turns each on for their own messages here (D-53).
  const ownWorkspaceId =
    workspacePage && !personal && canManageConnections
      ? workspaces.find((each) => each.personal)?.id
      : undefined;
  const ownScope = {
    client,
    workspaceId: ownWorkspaceId ?? workspaceId,
    canManage: canManageConnections,
  };
  const ownCodex = useCodexSubscriptions({ ...ownScope, enabled: Boolean(ownWorkspaceId) });
  const ownGrok = useSuperGrokSubscriptions({
    ...ownScope,
    enabled: Boolean(ownWorkspaceId) && !grok.unavailable,
  });
  const ownClaude = useClaudeSubscriptions({
    ...ownScope,
    enabled: claudeEnabled && Boolean(ownWorkspaceId),
  });
  // A shared workspace's provider key decides what every session runs on: a
  // setting. Members connect their own accounts instead.
  const canManageWorkspaceKeys = canManageConnections && (personal || canManageSettings);
  const workspaceGateway = (id: WorkspaceGatewayId, enabled = true) => ({
    client,
    config: PROVIDER_CONNECTION_CONFIGS[id],
    workspaceId,
    canManageConnection: canManageWorkspaceKeys,
    canManageCustomModels,
    canManageAccess: canManageSettings,
    onConnectionChange: connectionChanged,
    enabled,
  });
  const gateways: Record<GatewayId, ProviderConnection> = {
    vercel: useProviderConnection(workspaceGateway("vercel")),
    openrouter: useProviderConnection(workspaceGateway("openrouter")),
    opper: useProviderConnection(workspaceGateway("opper")),
    // OpenAI and Azure OpenAI keys are the organization's here; a workspace's
    // own key is a direct connection (OpenAI and Azure OpenAI below). Hidden,
    // reads nothing.
    openai: useOrganizationProviderConnection({
      client,
      organizationId: organizationId ?? "",
      providerKind: "openai",
      enabled: false,
    }),
    azure_openai: useOrganizationProviderConnection({
      client,
      organizationId: organizationId ?? "",
      providerKind: "azure_openai",
      enabled: false,
    }),
    anthropic: useProviderConnection(workspaceGateway("anthropic")),
    claude_subscription: useProviderConnection({
      ...workspaceGateway("claude_subscription", claudeEnabled),
      catalogConnection: {
        connected: claude.accounts.some((candidate) => candidate.status === "active"),
        loaded: !claude.loading,
        error: claude.loadError ? new Error(claude.loadError) : null,
      },
    }),
  };

  // A workspace's own OpenAI, Azure OpenAI and custom endpoint keys: its
  // admins connect them with the same steps as the organization's, and the
  // API requires workspace administration for them.
  const canConnectWorkspaceKeys = canManageConnections && canAdministerWorkspace;
  const workspaceKeys = useWorkspaceModelKeys(
    client,
    workspaceId,
    workspacePage || !organizationAdmin,
  );
  const workspaceKeyConnect = {
    openai: useWorkspaceModelKeyConnect({
      client,
      workspaceId,
      provider: "openai",
      canManage: canConnectWorkspaceKeys,
    }),
    azure_openai: useWorkspaceModelKeyConnect({
      client,
      workspaceId,
      provider: "azure_openai",
      canManage: canConnectWorkspaceKeys,
    }),
  };

  /* The organization's own accounts: read only for people who manage them. */
  const orgId = organizationId ?? "";
  const { orgCodex, orgGrok, orgClaude, orgGateways, orgCompatible, audiences, setAudiences } =
    organizationAccounts;
  const catalog = useWorkspaceModelCatalog(workspaceId);
  // Connecting a subscription says when the organization's plan doesn't
  // include using it, with the plan and price from the plan catalog.
  const subscriptionPlanNote = catalog.ownSubscriptionPlan ? (
    <OwnSubscriptionPlanNote plan={catalog.ownSubscriptionPlan} />
  ) : null;
  const credits = useOpenGeniCredits(organizationId);
  // What every workspace follows until it changes it: owners and admins only.
  const organizationDefaults = useOrganizationModelDefaults(
    organizationId,
    organizationPeopleAdmin,
  );
  // On a workspace's page too: its rules name the default each would go back to.
  const accountRules = useModelAccountSettingsOverview(organizationId, organizationAdmin);
  const workspaceAccountRules = useWorkspaceModelAccountSettings(
    workspaceId,
    workspacePage || !organizationAdmin,
  );

  const backToList = () => nav.openAccount(undefined);
  // Another workspace's own subscription account shared with this one: its
  // tag names that workspace where known, and this workspace's admins can stop
  // using it here (a Personal workspace is never shared with).
  const sharedByName = (id: string) => workspaces.find((candidate) => candidate.id === id)?.name;
  const removeShared =
    canManageSettings && !personal
      ? (kind: "codex" | "supergrok" | "claude_subscription") => async (accountId: string) => {
          await client.removeModelConnectionFromWorkspace({
            workspaceId,
            kind,
            connectionId: accountId,
          });
          await notifyModelConnectionsChanged(client).catch(() => undefined);
          toast.success(`Removed from ${workspaceName}`);
        }
      : null;
  // "Models for: [Defaults ▾]", on the Defaults (or Overview) and on each workspace's page.
  const scopePicker = (
    <ModelsScopePicker
      workspaces={workspaces}
      workspace={workspacePage ? { id: workspaceId, name: workspaceName, personal } : undefined}
      administrator={organizationAdmin}
      onSelect={(id) => nav.openWorkspace(id)}
    />
  );
  // Where your own subscriptions work for your own messages, chosen from this
  // page: from your Personal workspace for everything listed there, and from a
  // shared workspace for your own accounts listed with its accounts.
  const ownReach = { workspaceId };
  const codexPlaces: CodexPlaces = {
    personal,
    workspaceName,
    organizationName,
    scope: labels,
    openAccount: (id) => nav.openAccount(accountKey("codex", id)),
    openConnect: () => nav.openView("connect:codex"),
    openAccess: (id) => nav.openView("model-access", accountKey("codex", id)),
    sharePersonal:
      personal && organizationAdmin
        ? (id) => nav.openView("model-access", accountKey("codex", id, true))
        : undefined,
    ownReach: personal ? ownReach : undefined,
    workspaceNameOf: sharedByName,
    removeFromWorkspace: removeShared?.("codex"),
    backToList,
  };
  const orgCodexPlaces: OrgCodexPlaces = {
    organizationName,
    scope: labels,
    openAccount: (id) => nav.openAccount(accountKey("codex", id, true)),
    openConnect: (id) =>
      nav.openView("connect-org:codex", id ? accountKey("codex", id, true) : undefined),
    openAccess: (id) => nav.openView("model-access", accountKey("codex", id, true)),
    backToList,
  };
  const grokPlaces: SuperGrokPlaces = {
    scopeName: workspaceName,
    organizationName,
    scope: labels,
    openAccount: (id) => nav.openAccount(accountKey("supergrok", id)),
    openConnect: () => nav.openView("connect:supergrok"),
    openAccess: (id) => nav.openView("model-access", accountKey("supergrok", id)),
    sharePersonal: organizationAdmin
      ? (id) => nav.openView("model-access", accountKey("supergrok", id, true))
      : undefined,
    ownReach: personal ? ownReach : undefined,
    workspaceName: sharedByName,
    removeFromWorkspace: removeShared?.("supergrok"),
    backToList,
  };
  const orgGrokPlaces: SuperGrokPlaces = {
    scopeName: organizationName,
    organizationName,
    scope: labels,
    openAccount: (id) => nav.openAccount(accountKey("supergrok", id, true)),
    openConnect: (id) =>
      nav.openView("connect-org:supergrok", id ? accountKey("supergrok", id, true) : undefined),
    openAccess: (id) => nav.openView("model-access", accountKey("supergrok", id, true)),
    backToList,
  };
  const claudePlaces: ClaudePlaces = {
    scopeName: workspaceName,
    organizationName,
    scope: labels,
    openAccount: (id) => nav.openAccount(accountKey("claude", id)),
    openConnect: (id) =>
      nav.openView("connect:claude_subscription", id ? accountKey("claude", id) : undefined),
    openAccess: (id) => nav.openView("model-access", accountKey("claude", id)),
    sharePersonal: organizationAdmin
      ? (id) => nav.openView("model-access", accountKey("claude", id, true))
      : undefined,
    ownReach: personal ? ownReach : undefined,
    workspaceName: sharedByName,
    removeFromWorkspace: removeShared?.("claude_subscription"),
    backToList,
  };
  const orgClaudePlaces: ClaudePlaces = {
    scopeName: organizationName,
    organizationName,
    scope: labels,
    openAccount: (id) => nav.openAccount(accountKey("claude", id, true)),
    openConnect: (id) =>
      nav.openView(
        "connect-org:claude_subscription",
        id ? accountKey("claude", id, true) : undefined,
      ),
    openAccess: (id) => nav.openView("model-access", accountKey("claude", id, true)),
    backToList,
  };
  // Your own subscriptions on a shared workspace's page: tagged "Only you",
  // opened, reconnected and removed here. Their accounts are read through your
  // Personal workspace, which keeps them.
  const ownLabels = { ...labels, workspace: labels.user };
  // Signing one in again keeps it yours: the step opens with its account.
  const ownCodexPlaces: CodexPlaces = {
    ...codexPlaces,
    personal: true,
    scope: ownLabels,
    openConnect: () => nav.openView("connect:codex", account),
    ownReach,
    removeFromWorkspace: undefined,
  };
  const ownGrokPlaces: SuperGrokPlaces = {
    ...grokPlaces,
    scope: ownLabels,
    openConnect: (id) =>
      nav.openView("connect:supergrok", id ? accountKey("supergrok", id) : account),
    sharePersonal: undefined,
    ownReach,
    removeFromWorkspace: undefined,
  };
  const ownClaudePlaces: ClaudePlaces = {
    ...claudePlaces,
    scope: ownLabels,
    sharePersonal: undefined,
    ownReach,
    removeFromWorkspace: undefined,
  };
  const ownCodexRows = {
    ...ownCodex,
    accounts: ownWorkspaceId
      ? ownCodex.accounts.filter((each) => each.source !== "organization")
      : [],
    sourceDisabled: false,
    pending: null,
  };
  const ownGrokRows = {
    ...ownGrok,
    accounts:
      ownWorkspaceId && !ownGrok.inherited
        ? ownGrok.accounts.filter((each) => each.scope === "user")
        : [],
    pending: null,
  };
  const ownClaudeRows = {
    ...ownClaude,
    accounts:
      ownWorkspaceId && !ownClaude.inherited
        ? ownClaude.accounts.filter((each) => each.scope === "user")
        : [],
  };
  const workspaceNameOf = (id: string) => workspaces.find((candidate) => candidate.id === id)?.name;
  const claudePool: OrganizationClaudePool | null =
    organizationAdmin && claudeEnabled && !orgClaude.unavailable
      ? {
          pool: orgClaude,
          workspace: here,
          workspaceName: workspaceNameOf,
          openAccount: orgClaudePlaces.openAccount,
        }
      : null;
  const codexPool: OrganizationCodexPool | null = organizationAdmin
    ? {
        codex: orgCodex,
        workspace: here,
        workspaceName: workspaceNameOf,
        openAccount: orgCodexPlaces.openAccount,
      }
    : null;
  const grokPool: OrganizationSuperGrokPool | null =
    organizationAdmin && !orgGrok.unavailable
      ? {
          grok: orgGrok,
          workspace: here,
          workspaceName: workspaceNameOf,
          openAccount: orgGrokPlaces.openAccount,
        }
      : null;

  const requestedKey = accountKeyOf(account);
  const legacyClaude =
    requestedKey?.provider === "gateway" && requestedKey.id === "claude_subscription";
  const legacyPool = requestedKey?.organization ? orgClaude : claude;
  const legacyAccountId = legacyPool.activeAccountId ?? legacyPool.accounts[0]?.id;
  const key =
    legacyClaude && legacyAccountId
      ? {
          provider: "claude" as const,
          id: legacyAccountId,
          organization: requestedKey.organization,
        }
      : requestedKey;
  // An account key names one of your own subscriptions when this workspace's
  // list has loaded without it and your Personal workspace lists it (or is
  // still loading).
  const ownKey = (() => {
    if (!ownWorkspaceId || !key || key.organization) return false;
    const has = (accounts: readonly { id: string }[]) =>
      accounts.some((each) => each.id === key.id);
    if (key.provider === "codex")
      return (
        !codex.loading && !has(codex.accounts) && (ownCodex.loading || has(ownCodexRows.accounts))
      );
    if (key.provider === "supergrok")
      return !grok.loading && !has(grok.accounts) && (ownGrok.loading || has(ownGrokRows.accounts));
    if (key.provider === "claude")
      return (
        !claude.loading &&
        !has(claude.accounts) &&
        (ownClaude.loading || has(ownClaudeRows.accounts))
      );
    return false;
  })();
  const keyCodex = ownKey ? ownCodex : codex;
  const keyGrok = ownKey ? ownGrok : grok;
  const keyClaude = ownKey ? ownClaude : claude;
  useEffect(() => {
    if (!legacyClaude || !claudeEnabled || legacyPool.loading || legacyPool.loadError) return;
    if (!legacyAccountId) {
      nav.openAccount(undefined);
      return;
    }
    const canonical = accountKey("claude", legacyAccountId, requestedKey.organization);
    if (view) nav.openView(view, canonical);
    else nav.openAccount(canonical);
  }, [
    legacyClaude,
    claudeEnabled,
    legacyPool.loading,
    legacyPool.loadError,
    legacyAccountId,
    requestedKey?.organization,
    view,
    nav,
  ]);
  const step = connectStepOf(view);
  const orgWorkspaces = useOrganizationWorkspaces(
    client,
    orgId,
    organizationAdmin && Boolean(step),
  );
  // Connect account opened from a workspace's page starts from that workspace.
  const connectHere = workspacePage ? { id: workspaceId, name: workspaceName, personal } : null;
  const reconnectStep = useRef<string | null>(null);
  const pageKey = `${view ?? ""}|${account ?? ""}`;
  const root = useFocusOnNavigation(pageKey, {
    onList: pageKey === "|",
    rememberTitle: Boolean(account) && !view,
  });

  // Connecting for everyone, and managing the organization's accounts, is
  // for its owners and admins; an organization URL opened by anyone else
  // shows the list instead.
  const organizationPage = Boolean(key?.organization || step?.organization);
  // A connected organization key is replaced on its own step, not connected anew.
  const orgStepReplaces = (provider: string) =>
    (GATEWAYS as readonly string[]).includes(provider) &&
    orgGateways[provider as GatewayId].connected;
  // Someone who can't add accounts may still sign this workspace's own
  // account in again, or replace its key.
  const reconnecting = (provider: string): boolean => {
    if (!canManageConnections) return false;
    if (provider === "codex") {
      return (
        Boolean(codex.pending) ||
        codex.accounts.some((each) => each.source !== "organization" && each.status !== "active")
      );
    }
    if (provider === "supergrok") {
      return (
        Boolean(grok.pending) ||
        (!grok.inherited && grok.accounts.some((each) => each.status !== "active"))
      );
    }
    if (provider === "claude_subscription") {
      return (
        !claude.inherited &&
        key?.provider === "claude" &&
        claude.accounts.some((each) => each.id === key.id)
      );
    }
    return (GATEWAYS as readonly string[]).includes(provider)
      ? canManageWorkspaceKeys && gateways[provider as GatewayId].connected
      : false;
  };
  const providerLoading = (provider: string): boolean =>
    provider === "codex"
      ? codex.loading
      : provider === "supergrok"
        ? !grok.unavailable && grok.loading
        : provider === "claude_subscription"
          ? claude.loading
          : // A workspace's own OpenAI, Azure OpenAI and endpoint keys always add one.
            provider !== "openai" &&
            provider !== "azure_openai" &&
            (GATEWAYS as readonly string[]).includes(provider) &&
            !gateways[provider as GatewayId].settled;
  // Once a sign-in-again step opens it stays open, even after the account
  // turns active again while its page is still being opened.
  const workspaceStep = step && !step.organization ? step : null;
  if (workspaceStep && reconnecting(workspaceStep.provider)) reconnectStep.current = view ?? null;
  const reconnectAllowed = Boolean(workspaceStep && reconnectStep.current === view);
  // Anyone who can manage connections here may connect their own account on a
  // workspace's page: in their Personal workspace, or as "Only me" in a shared
  // one. A shared workspace's admins connect subscriptions and keys for
  // everyone in that workspace: the workspace's own accounts, which the
  // organization still owns and its owners and admins see. Accounts for
  // everyone in the organization stay with its owners and admins.
  const memberConnects = !organizationAdmin && workspacePage && canManageConnections;
  // A member who isn't a workspace admin connects for themselves only.
  const onlyMe = memberConnects && !personal && !canManageSettings;
  // A shared workspace's admin who isn't an organization owner or admin.
  const workspaceAdminConnects = memberConnects && !personal && !onlyMe;
  // A Personal workspace's owner without workspace admin rights there (a
  // regular organization member) connects a Claude subscription as their own:
  // the API refuses the workspace's scope without `workspace:admin`.
  const personalOwnConnect = memberConnects && personal && !canAdministerWorkspace;
  const listLabel = workspacePage
    ? personal
      ? "Your Personal workspace"
      : workspaceName
    : "Models";
  let page: ReactNode;
  if (google.enabled && view === "connect:antigravity") {
    const reconnect = key?.provider === "antigravity" ? key.id : undefined;
    page = (
      <AntigravityConnectPage
        key={pageKey}
        pool={google}
        accountId={reconnect}
        planNote={subscriptionPlanNote}
        onClose={() => {
          if (reconnect) nav.openAccount(account);
          else nav.openView("connect");
        }}
      />
    );
  } else if (google.enabled && key?.provider === "antigravity") {
    page = (
      <AntigravityAccountPage
        key={pageKey}
        pool={google}
        accountId={key.id}
        places={{
          scopeName: workspaceName,
          organizationName,
          scope: ownLabels,
          openAccount: (id) => nav.openAccount(accountKey("antigravity", id)),
          openConnect: (id) =>
            nav.openView("connect:antigravity", id ? accountKey("antigravity", id) : undefined),
          openAccess: () => {},
          // Your own account: choose the workspaces where it works for your messages.
          ownReach,
          backToList,
        }}
      />
    );
  } else if (cursor.enabled && view === "connect:cursor") {
    const reconnect = key?.provider === "cursor" ? key.id : undefined;
    page = (
      <CursorConnectPage
        key={pageKey}
        pool={cursor}
        accountId={reconnect}
        planNote={subscriptionPlanNote}
        onConnected={(id) => nav.openAccount(accountKey("cursor", id))}
        onClose={() => {
          if (reconnect) nav.openAccount(account);
          else nav.openView("connect");
        }}
      />
    );
  } else if (cursor.enabled && key?.provider === "cursor") {
    page = (
      <CursorAccountPage
        key={pageKey}
        pool={cursor}
        accountId={key.id}
        places={{
          scopeName: workspaceName,
          organizationName,
          scope: ownLabels,
          openAccount: (id) => nav.openAccount(accountKey("cursor", id)),
          openConnect: (id) =>
            nav.openView("connect:cursor", id ? accountKey("cursor", id) : undefined),
          openAccess: () => {},
          // Your own account: choose the workspaces where it works for your messages.
          ownReach,
          backToList,
        }}
      />
    );
  } else if (organizationPage && !organizationAdmin) {
    page = (
      <DetailPage
        back={{ label: "Models", onClick: backToList }}
        className={FLUSH_DETAIL_PAGE_CLASS}
      >
        <DetailPageHeader title="Only organization owners and admins can open this" />
        <p className="mt-2 text-sm text-fg-muted">
          {`Ask an owner or admin of ${organizationName} to change the organization's accounts.`}
        </p>
      </DetailPage>
    );
  } else if (
    !claudeEnabled &&
    (step?.provider === "claude_subscription" ||
      (key?.provider === "gateway" && key.id === "claude_subscription") ||
      key?.provider === "claude")
  ) {
    page = (
      <DetailPage
        back={{ label: "Models", onClick: backToList }}
        className={FLUSH_DETAIL_PAGE_CLASS}
      >
        <DetailPageHeader title="Claude subscriptions are not enabled" />
      </DetailPage>
    );
  } else if (step?.claudeCodeApi && !claudeCodeApiEnabled) {
    page = (
      <DetailPage
        back={{ label: "Models", onClick: backToList }}
        className={FLUSH_DETAIL_PAGE_CLASS}
      >
        <DetailPageHeader title="Claude Code (API key) is not enabled" />
      </DetailPage>
    );
  } else if (legacyClaude && (legacyPool.loading || legacyPool.loadError || !legacyAccountId)) {
    page = (
      <DetailPage
        back={{ label: listLabel, onClick: backToList }}
        className={FLUSH_DETAIL_PAGE_CLASS}
      >
        {legacyPool.loadError ? (
          <>
            <DetailPageHeader title="Couldn’t load Claude accounts" />
            <RetryButton className="mt-4" onRetry={() => legacyPool.refresh()} />
          </>
        ) : (
          <DetailSkeleton />
        )}
      </DetailPage>
    );
  } else if (
    workspaceStep &&
    !organizationAdmin &&
    !reconnectAllowed &&
    providerLoading(workspaceStep.provider)
  ) {
    // Whether this is a sign-in again isn't known until the accounts load.
    page = (
      <DetailPage
        back={{ label: listLabel, onClick: backToList }}
        className={FLUSH_DETAIL_PAGE_CLASS}
      >
        <DetailSkeleton />
      </DetailPage>
    );
  } else if (
    (view === "connect" || view === "connect-workspace" || workspaceStep) &&
    !organizationAdmin &&
    !reconnectAllowed &&
    !memberConnects
  ) {
    // Only owners and admins add accounts for everyone. Anyone else who can
    // change this workspace's own accounts may still sign one in again or
    // replace its key, and connect their own on a workspace's page.
    page = (
      <DetailPage
        back={{ label: listLabel, onClick: backToList }}
        className={FLUSH_DETAIL_PAGE_CLASS}
      >
        <DetailPageHeader
          title={
            workspacePage
              ? "You can't add accounts here"
              : "Only organization owners and admins can add accounts"
          }
        />
        <p className="mt-2 text-sm text-fg-muted">
          {workspacePage
            ? `Ask an admin of ${workspaceName} or of ${organizationName} to connect a subscription or an API key.`
            : `To connect your own subscription, open one of your workspaces. Ask an owner or admin of ${organizationName} to connect one for everyone.`}
        </p>
      </DetailPage>
    );
  } else if ((view === "connect" || view === "connect-workspace") && memberConnects) {
    // Your own account, connected right here. A shared workspace's member
    // connects their own subscriptions ("Only me"): they're kept in their
    // Personal workspace and serve them anywhere in the organization.
    page = (
      <ConnectPickerPage
        title="Connect provider"
        subtitle={
          personal
            ? "It pays for models in your Personal workspace, so only you use it."
            : onlyMe
              ? "A subscription you connect here is yours: only you use it."
              : google.enabled || cursor.enabled
                ? `Choose a provider for ${workspaceName}.`
                : `Connect it for everyone in ${workspaceName}.`
        }
        choices={connectChoices({
          subscriptions: {
            grokUnavailable: grok.unavailable,
            claudeEnabled,
            googleEnabled: google.enabled,
            cursorEnabled: cursor.enabled,
          },
          claudeCodeApiEnabled,
          gateway: (id) => {
            if (id === "openai" || id === "azure_openai")
              return canConnectWorkspaceKeys ? "available" : API_KEYS_FOR_ADMINS;
            if (!canManageWorkspaceKeys || !gateways[id].canManageConnection)
              return API_KEYS_FOR_ADMINS;
            return gateways[id].connected ? "connected" : "available";
          },
          compatible: canConnectWorkspaceKeys ? "available" : API_KEYS_FOR_ADMINS,
        })}
        backLabel={listLabel}
        onClose={backToList}
        onPick={(provider) => nav.openView(`connect:${provider}`)}
        onOpenConnected={(provider) => nav.openAccount(accountKey("gateway", provider))}
      />
    );
  } else if (view === "connect" || view === "connect-workspace") {
    // Owners and admins connect for the organization and choose the
    // workspaces, Personal workspaces included, on the next step.
    page = (
      <ConnectPickerPage
        title="Connect provider"
        subtitle={
          google.enabled || cursor.enabled
            ? `Choose a provider for ${organizationName} or just for you.`
            : `Connect it once for ${organizationName}, then choose who can use it.`
        }
        choices={connectChoices({
          subscriptions: {
            grokUnavailable: orgGrok.unavailable,
            claudeEnabled,
            googleEnabled: google.enabled,
            cursorEnabled: cursor.enabled,
          },
          claudeCodeApiEnabled,
          gateway: (id) =>
            orgGateways[id].hidden || !orgGateways[id].canManageConnection
              ? undefined
              : orgGateways[id].connected
                ? "connected"
                : "available",
          compatible: orgCompatible.enabled ? "available" : undefined,
        })}
        backLabel={listLabel}
        onClose={backToList}
        onPick={(provider) =>
          nav.openView(
            provider === "antigravity" || provider === "cursor"
              ? `connect:${provider}`
              : `connect-org:${provider}`,
          )
        }
        onOpenConnected={(provider) => nav.openAccount(accountKey("gateway", provider, true))}
      />
    );
  } else if (
    step?.organization &&
    organizationAdmin &&
    !account &&
    !orgStepReplaces(step.provider)
  ) {
    // A new organization account: choose which workspaces can use it, then
    // sign in or paste the key.
    const provider = step.provider;
    const accessKind =
      provider === "codex" || provider === "supergrok" || provider === "openai_compatible"
        ? provider
        : ORGANIZATION_KIND[provider];
    const audience: ConnectAudience = audiences[provider] ?? EVERYONE;
    const signingIn =
      provider === "codex"
        ? Boolean(orgCodex.pending || codex.pending)
        : provider === "supergrok"
          ? Boolean(orgGrok.pending || grok.pending)
          : provider === "claude_subscription"
            ? claudeSigningIn
            : false;
    const fields = (
      <>
        {subscriptionProvider(provider) ? subscriptionPlanNote : null}
        {step.claudeCodeApi ? <ClaudeCodeApiIntro /> : null}
        <ConnectAudienceFields
          organizationName={organizationName}
          here={connectHere}
          workspaces={orgWorkspaces.workspaces}
          workspacesError={orgWorkspaces.error}
          onRetryWorkspaces={orgWorkspaces.retry}
          value={audience}
          onChange={(next) => setAudiences((current) => ({ ...current, [provider]: next }))}
          disabled={signingIn}
        />
      </>
    );
    const blockedReason = audienceBlockedReason(audience);
    // The default (all workspaces, Personal ones too) changes nothing, so
    // signing an existing account in again keeps its Available in; any other
    // choice always applies.
    const limitAfterConnect = async (connectionId: string | null) => {
      if (!connectionId) return;
      const applied = await applyConnectAudience(
        client,
        { organizationId: orgId, kind: accessKind, connectionId },
        audience,
      );
      if (!applied) {
        const target =
          provider === "codex" || provider === "supergrok"
            ? accountKey(provider, connectionId, true)
            : provider === "claude_subscription"
              ? accountKey("claude", connectionId, true)
              : provider === "openai_compatible"
                ? accountKey("compatible", connectionId, true)
                : accountKey("gateway", provider, true);
        toast.error("Connected, but its Available in couldn't be saved", {
          description: "Every workspace can use it until you change Available in.",
          action: {
            label: "Change Available in",
            onClick: () => nav.openView("model-access", target),
          },
        });
      }
    };
    if (provider === "openai_compatible") {
      const EndpointConnectPage = step.vertexAi
        ? VertexAiConnectPage
        : CompatibleEndpointConnectPage;
      page = (
        <EndpointConnectPage
          connect={organizationEndpointConnect(orgCompatible)}
          onClose={backToList}
          onConnected={(id) => nav.openAccount(accountKey("compatible", id, true))}
          fields={fields}
          blockedReason={blockedReason}
          afterSave={(id) => limitAfterConnect(id)}
        />
      );
    } else if (provider === "codex") {
      page = (
        <OrgCodexConnectPage
          codex={orgCodex}
          places={orgCodexPlaces}
          onClose={backToList}
          fields={fields}
          blockedReason={blockedReason}
          onAccountConnected={(id) => limitAfterConnect(id)}
        />
      );
    } else if (provider === "supergrok") {
      page = (
        <SuperGrokConnectPage
          grok={orgGrok}
          places={orgGrokPlaces}
          onClose={backToList}
          fields={fields}
          blockedReason={blockedReason}
          onAccountConnected={(id) => limitAfterConnect(id)}
        />
      );
    } else if (provider === "claude_subscription") {
      page = (
        <ClaudeConnectPage
          claude={orgClaude}
          onClose={backToList}
          onConnected={(id) => (id ? orgClaudePlaces.openAccount(id) : backToList())}
          onPendingChange={setClaudeSigningIn}
          fields={fields}
          blockedReason={blockedReason}
          afterSave={(id) => limitAfterConnect(id ?? null)}
          footerStart={false}
        />
      );
    } else {
      page = (
        <ProviderConnectPage
          key={`org:${provider}`}
          state={orgGateways[provider]}
          onClose={backToList}
          onConnected={() => nav.openAccount(accountKey("gateway", provider, true))}
          fields={fields}
          blockedReason={blockedReason}
          afterSave={() => limitAfterConnect("current")}
          footerStart={false}
        />
      );
    }
  } else if (step?.organization) {
    // Signing an organization account in again, or replacing its key.
    const provider = step.provider;
    const back = account ? () => nav.openAccount(account) : backToList;
    page =
      provider === "codex" ? (
        <OrgCodexConnectPage codex={orgCodex} places={orgCodexPlaces} onClose={back} />
      ) : provider === "supergrok" ? (
        <SuperGrokConnectPage grok={orgGrok} places={orgGrokPlaces} onClose={back} />
      ) : provider === "claude_subscription" ? (
        <ClaudeConnectPage
          claude={orgClaude}
          reconnectAccountId={key?.provider === "claude" ? key.id : undefined}
          onClose={back}
          onConnected={(id) => (id ? orgClaudePlaces.openAccount(id) : backToList())}
        />
      ) : provider === "openai_compatible" && step.vertexAi ? (
        <VertexAiConnectPage
          connect={organizationEndpointConnect(orgCompatible)}
          onClose={back}
          onConnected={(id) => nav.openAccount(accountKey("compatible", id, true))}
        />
      ) : provider === "openai_compatible" ? (
        <CompatibleEndpointConnectPage
          connect={organizationEndpointConnect(orgCompatible)}
          onClose={back}
          onConnected={(id) => nav.openAccount(accountKey("compatible", id, true))}
        />
      ) : (
        <ProviderConnectPage
          key={`org:${provider}`}
          state={orgGateways[provider]}
          onClose={() =>
            orgGateways[provider].connected
              ? nav.openAccount(accountKey("gateway", provider, true))
              : backToList()
          }
          onConnected={() => nav.openAccount(accountKey("gateway", provider, true))}
        />
      );
  } else if (step) {
    // An account owned by this workspace. Owners and admins reach it only
    // where one is needed (Codex Apps, usage limit resets, a key in a Personal
    // workspace, a team with its own key), so the page says what it is.
    const provider = step.provider;
    const note = organizationAdmin ? (
      <p className="m-0 text-sm leading-5 text-fg-muted">
        {workspaceOwnedNote(provider, { workspaceName, personal })}
      </p>
    ) : onlyMe ? (
      <p className="m-0 text-sm leading-5 text-fg-muted">{ownSubscriptionNote(workspaceName)}</p>
    ) : // A subscription's admin chooses who uses it below.
    workspaceAdminConnects && provider !== "supergrok" && provider !== "claude_subscription" ? (
      <p className="m-0 text-sm leading-5 text-fg-muted">
        {`It will belong to ${workspaceName}: everyone here can use it. ${workspaceName}'s admins and ${organizationName}'s owners and admins can change or remove it.`}
      </p>
    ) : undefined;
    // A subscription says what using it needs, above its sign-in.
    const subscriptionFields =
      subscriptionPlanNote && subscriptionProvider(provider) ? (
        <>
          {subscriptionPlanNote}
          {note}
        </>
      ) : (
        note
      );
    // A workspace's own key is added, not replaced: it opens the list again.
    const keyConnected = () => {
      connectionChanged();
      backToList();
    };
    page =
      (provider === "openai" || provider === "azure_openai" || provider === "openai_compatible") &&
      !canConnectWorkspaceKeys ? (
        <DetailPage
          back={{ label: listLabel, onClick: backToList }}
          className={FLUSH_DETAIL_PAGE_CLASS}
        >
          <DetailPageHeader title={`Only ${workspaceName}'s admins can add API keys`} />
          <p className="mt-2 text-sm text-fg-muted">
            {`Ask an admin of ${workspaceName} or of ${organizationName} to connect it.`}
          </p>
        </DetailPage>
      ) : provider === "openai_compatible" && step.vertexAi ? (
        <VertexAiConnectPage
          connect={workspaceEndpointConnect(client, workspaceId)}
          onClose={backToList}
          onConnected={keyConnected}
          fields={note}
        />
      ) : provider === "openai_compatible" ? (
        <CompatibleEndpointConnectPage
          connect={workspaceEndpointConnect(client, workspaceId)}
          onClose={backToList}
          onConnected={keyConnected}
          fields={note}
        />
      ) : provider === "openai" || provider === "azure_openai" ? (
        <ProviderConnectPage
          key={`workspace:${provider}`}
          state={workspaceKeyConnect[provider]}
          onClose={backToList}
          onConnected={keyConnected}
          fields={note}
        />
      ) : provider === "codex" ? (
        <CodexConnectPage
          codex={codex}
          places={codexPlaces}
          onClose={backToList}
          fields={subscriptionFields}
          scope={onlyMe || (key?.provider === "codex" && ownKey) ? "user" : undefined}
        />
      ) : provider === "supergrok" ? (
        <SuperGrokConnectPage
          grok={grok}
          places={grokPlaces}
          onClose={backToList}
          fields={subscriptionFields}
          // Your own in a Personal workspace, as a member, or signing your
          // own in again; a shared workspace's admin chooses.
          scope={
            onlyMe || personal || (key?.provider === "supergrok" && ownKey)
              ? "user"
              : workspaceAdminConnects
                ? undefined
                : "workspace"
          }
        />
      ) : provider === "claude_subscription" ? (
        <ClaudeConnectPage
          claude={key?.provider === "claude" ? keyClaude : claude}
          reconnectAccountId={key?.provider === "claude" ? key.id : undefined}
          scope={(onlyMe || personalOwnConnect) && key?.provider !== "claude" ? "user" : undefined}
          scopeName={workspaceName}
          allowPrivate={!personal}
          onClose={account ? () => nav.openAccount(account) : backToList}
          onConnected={(id) => (id ? claudePlaces.openAccount(id) : backToList())}
          fields={subscriptionFields}
        />
      ) : (
        <ProviderConnectPage
          key={provider}
          state={gateways[provider]}
          onClose={backToList}
          onConnected={() => nav.openAccount(accountKey("gateway", provider))}
          fields={
            step.claudeCodeApi ? (
              <>
                <ClaudeCodeApiIntro />
                {note}
              </>
            ) : (
              note
            )
          }
        />
      );
  } else if (view === "account-rule-locks" && !workspacePage && organizationAdmin) {
    page = (
      <AccountRuleLocksPage
        key={`account-rule-locks:${orgId}`}
        organizationName={organizationName}
        state={accountRules}
        onClose={backToList}
      />
    );
  } else if ((view === "compaction" || view === "allowed-models") && !workspacePage) {
    // Opened from the organization's list: the defaults every workspace follows.
    page = !organizationPeopleAdmin ? (
      <DetailPage
        back={{ label: "Models", onClick: backToList }}
        className={FLUSH_DETAIL_PAGE_CLASS}
      >
        <DetailPageHeader title="Only organization owners and admins can open this" />
        <p className="mt-2 text-sm text-fg-muted">
          Each workspace’s admins can change its own models on the workspace’s page.
        </p>
      </DetailPage>
    ) : view === "compaction" ? (
      <ModelCompactionPage
        key={`organization:${orgId}`}
        workspaceId={anchorWorkspaceId}
        canManage={organizationPeopleAdmin}
        onClose={backToList}
        organizationName={organizationName}
        organizationDefaults={organizationDefaults}
      />
    ) : (
      <AllowedModelsFormPage
        key={`organization-allowed:${orgId}:${revision}`}
        workspaceId={anchorWorkspaceId}
        canManage={organizationPeopleAdmin}
        onClose={backToList}
        organizationName={organizationName}
        organizationDefaults={organizationDefaults}
      />
    );
  } else if (view === "compaction") {
    page = (
      <ModelCompactionPage
        key={workspaceId}
        workspaceId={workspaceId}
        canManage={canManageSettings}
        onClose={backToList}
        organizationName={organizationName}
      />
    );
  } else if (view === "allowed-models") {
    page = (
      <AllowedModelsFormPage
        key={`allowed:${revision}`}
        workspaceId={workspaceId}
        canManage={canManageSettings}
        onClose={backToList}
        organizationName={organizationName}
      />
    );
  } else if (
    view === "model-access" &&
    key &&
    key.provider !== "antigravity" &&
    key.provider !== "cursor"
  ) {
    // A personal account isn't in the organization's inventory until sharing
    // commits. Both Cancel and Save must leave a usable page; saving already
    // invalidates the provider lists through model-connections-changed.
    const personalShare =
      key.organization &&
      ((key.provider === "codex" &&
        personal &&
        codex.accounts.some(
          (candidate) => candidate.id === key.id && candidate.source !== "organization",
        )) ||
        (key.provider === "claude" &&
          claude.accounts.some(
            (candidate) => candidate.id === key.id && candidate.scope === "user",
          )) ||
        (key.provider === "supergrok" &&
          grok.accounts.some(
            (candidate) => candidate.id === key.id && candidate.scope === "user",
          )));
    const back = () => nav.openAccount(personalShare ? undefined : account);
    if (key.organization) {
      page =
        key.provider === "codex" ? (
          <OrgCodexAccessPage
            codex={orgCodex}
            accountId={key.id}
            organizationName={organizationName}
            onClose={back}
          />
        ) : key.provider === "supergrok" ? (
          <SuperGrokAccessPage
            grok={orgGrok}
            accountId={key.id}
            client={client}
            organizationName={organizationName}
            onClose={back}
          />
        ) : key.provider === "claude" ? (
          <ClaudeAccessPage
            claude={orgClaude}
            accountId={key.id}
            organizationName={organizationName}
            onClose={back}
          />
        ) : key.provider === "compatible" ? (
          <CompatibleEndpointView endpoints={orgCompatible} connectionId={key.id}>
            {(state) => (
              <ProviderAccessPage
                state={state}
                organizationName={organizationName}
                onClose={back}
              />
            )}
          </CompatibleEndpointView>
        ) : (
          <ProviderAccessPage
            state={orgGateways[key.id as GatewayId]}
            organizationName={organizationName}
            onClose={back}
          />
        );
    } else {
      page =
        key.provider === "codex" ? (
          <CodexAccessPage codex={keyCodex} accountId={key.id} onClose={back} />
        ) : key.provider === "supergrok" ? (
          <SuperGrokAccessPage grok={keyGrok} accountId={key.id} client={client} onClose={back} />
        ) : key.provider === "claude" ? (
          <ClaudeAccessPage claude={keyClaude} accountId={key.id} onClose={back} />
        ) : (
          <ProviderAccessPage state={gateways[key.id as GatewayId]} onClose={back} />
        );
    }
  } else if (key?.provider === "codex" && key.organization) {
    page = <OrgCodexAccountPage codex={orgCodex} accountId={key.id} places={orgCodexPlaces} />;
  } else if (key?.provider === "codex") {
    page = (
      <CodexAccountPage
        codex={keyCodex}
        accountId={key.id}
        places={ownKey ? ownCodexPlaces : codexPlaces}
      />
    );
  } else if (key?.provider === "supergrok") {
    page = key.organization ? (
      <SuperGrokAccountPage
        grok={orgGrok}
        accountId={key.id}
        places={orgGrokPlaces}
        client={client}
      />
    ) : (
      <SuperGrokAccountPage
        grok={keyGrok}
        accountId={key.id}
        places={ownKey ? ownGrokPlaces : grokPlaces}
        client={client}
      />
    );
  } else if (key?.provider === "claude") {
    page = (
      <ClaudeAccountPage
        claude={key.organization ? orgClaude : keyClaude}
        accountId={key.id}
        places={key.organization ? orgClaudePlaces : ownKey ? ownClaudePlaces : claudePlaces}
        models={key.organization ? orgGateways.claude_subscription : gateways.claude_subscription}
        readOnlyCatalog={
          !key.organization && !ownKey && claude.inherited
            ? {
                models: catalog.models.filter(
                  (model) => model.provider === "organization-claude-subscription",
                ),
                loading: catalog.loading,
                error: catalog.error,
              }
            : undefined
        }
      />
    );
  } else if (key?.provider === "compatible") {
    page = (
      <CompatibleEndpointView endpoints={orgCompatible} connectionId={key.id}>
        {(state) => (
          <OrganizationGatewayPage
            state={state}
            labels={labels}
            onBack={backToList}
            onConnect={() => nav.openView("connect-org:openai_compatible")}
            onEditAccess={() => nav.openView("model-access", account)}
          />
        )}
      </CompatibleEndpointView>
    );
  } else if (key?.provider === "gateway") {
    page = key.organization ? (
      <OrganizationGatewayPage
        state={orgGateways[key.id]}
        labels={labels}
        keys={
          key.id === "anthropic" &&
          organizationId &&
          organizationAdmin &&
          orgGateways.anthropic.connected ? (
            <OrganizationAnthropicApiKeys
              client={client}
              organizationId={organizationId}
              canManage={orgGateways.anthropic.canManageConnection}
            />
          ) : null
        }
        footnote={
          organizationAdmin &&
          canManageConnections &&
          key.id !== "openai" &&
          key.id !== "azure_openai" ? (
            <WorkspaceKeyFootnote
              title={orgGateways[key.id].config.title}
              workspaceName={workspaceName}
              personal={personal}
              onConnect={() => nav.openWorkspace(workspaceId, undefined, `connect:${key.id}`)}
            />
          ) : null
        }
        onBack={backToList}
        onConnect={() => nav.openView(`connect-org:${key.id}`, account)}
        onEditAccess={() => nav.openView("model-access", account)}
      />
    ) : (
      <ProviderConnectionPage
        state={gateways[key.id]}
        scopeName={labels.workspace}
        onBack={backToList}
        onConnect={() => nav.openView(`connect:${key.id}`)}
        onEditAccess={() => nav.openView("model-access", account)}
      />
    );
  } else if (!workspacePage) {
    page = (
      <>
        {scopePicker}
        <OrganizationModelsList
          client={client}
          organizationId={organizationId}
          organizationDefaults={organizationPeopleAdmin ? organizationDefaults : null}
          accountRules={organizationAdmin ? accountRules : null}
          modelLabel={(id) => catalog.models.find((model) => model.id === id)?.label ?? id}
          onEditAllowed={() => nav.openView("allowed-models")}
          onEditCompaction={() => nav.openView("compaction")}
          onEditAccountRuleLocks={() => nav.openView("account-rule-locks")}
          organizationName={organizationName}
          administrator={organizationAdmin}
          claudeEnabled={claudeEnabled}
          personalGoogleRows={googleRows}
          personalGoogleLoading={google.loading}
          personalCursorRows={cursorRows}
          personalCursorLoading={cursor.loading}
          labels={labels}
          workspaces={workspaces}
          workspacesError={workspacesError}
          credits={credits}
          creditsReturnLabel={organizationName}
          anchorWorkspaceId={anchorWorkspaceId}
          orgCodex={orgCodex}
          orgGrok={orgGrok}
          orgClaude={orgClaude}
          orgGateways={orgGateways}
          orgCompatible={orgCompatible}
          liveCodexUsage={Object.fromEntries(
            codex.accounts
              .filter((candidate) => candidate.source === "organization")
              .map((candidate) => [candidate.id, codexUsageReadout(codex, candidate.id)]),
          )}
          onOpenAccount={(target) => nav.openAccount(target)}
          onOpenWorkspace={(id, target) => nav.openWorkspace(id, target)}
          onConnect={() => nav.openView("connect")}
          deploymentModelPrices={offersDeploymentModelPrices(clientConfig)}
        />
      </>
    );
  } else {
    const listedGateways = GATEWAYS.filter((id) => providerListed(gateways[id]));
    const listedOrgGateways = organizationAdmin
      ? GATEWAYS.filter((id) => providerListed(orgGateways[id]))
      : [];
    const listedOrgEndpoints = organizationAdmin ? orgCompatible.endpoints : [];
    // People who can't read the organization's keys see the ones that reach
    // this workspace, from the models it can use.
    const readyOrgKeys = organizationAdmin
      ? []
      : GATEWAYS.filter(
          (id) =>
            (claudeEnabled || id !== "claude_subscription") &&
            readyOrganizationKeyModels(catalog.models, id) > 0,
        );
    const listed = [
      // Credits pay for credit models, so the list is never "nothing pays" on such a deployment.
      credits.visible ? 1 : 0,
      codexListedCount(codex),
      superGrokListedCount(grok),
      claudeEnabled ? claudeListedCount(claude) : 0,
      listedGateways.length + workspaceKeys.keys.length,
      listedOrgGateways.length + listedOrgEndpoints.length,
      readyOrgKeys.length,
      // Your own subscriptions, kept in your Personal workspace.
      ownWorkspaceId
        ? codexListedCount(ownCodexRows) +
          superGrokListedCount(ownGrokRows) +
          (claudeEnabled ? claudeListedCount(ownClaudeRows) : 0)
        : 0,
      (googleRows ? 1 : 0) + (cursorRows ? 1 : 0),
    ];
    const subscriptionsListed = listed[1]! + listed[2]! + listed[3]! + listed[7]! + listed[8]!;
    const payAsYouGoListed = listed[0]! + listed[4]! + listed[5]! + listed[6]!;
    const loadingAccounts =
      google.loading ||
      cursor.loading ||
      codex.loading ||
      (!grok.unavailable && grok.loading) ||
      (claudeEnabled && (claude.loading || (organizationAdmin && orgClaude.loading))) ||
      (organizationAdmin && orgCodex.loading) ||
      (Boolean(ownWorkspaceId) &&
        (ownCodex.loading ||
          (!ownGrok.unavailable && ownGrok.loading) ||
          (claudeEnabled && ownClaude.loading))) ||
      (!organizationAdmin && catalog.loading) ||
      workspaceKeys.loading ||
      GATEWAYS.some((id) => !gateways[id].hidden && !gateways[id].settled);
    // Owners and admins add accounts for everyone; others their own (see memberConnects).
    const canConnect = organizationAdmin || memberConnects;
    page = (
      <div className="min-w-0">
        {/* The picker's tinted header says plainly this is one workspace, not the defaults. */}
        {scopePicker}
        <div className="min-w-0">
          <ModelsList
            workspaceId={workspaceId}
            workspaceName={personal ? "your Personal workspace" : workspaceName}
            defaultRules={accountRules.overview?.organization.values}
            accountRules={workspaceAccountRules}
            personal={personal}
            organizationName={organizationName}
            revision={revision}
            canManageSettings={canManageSettings}
            canConnect={canConnect}
            empty={!loadingAccounts && listed.every((count) => count === 0)}
            describePayer={(model) =>
              payerPhrase(model, {
                organizationName,
                codexFromOrganization: codex.source?.effectiveSource === "organization",
                grokFromOrganization: grok.inherited,
              })
            }
            whoCanConnect={
              canConnect ? null : <WhoCanConnect organizationName={organizationName} />
            }
            onEditAllowed={() => nav.openView("allowed-models")}
            onEditCompaction={() => nav.openView("compaction")}
            onConnect={() => nav.openView("connect")}
            accounts={
              <RowList label="Model providers" columns={ACCOUNT_COLUMNS} flush>
                {subscriptionsListed > 0 ? (
                  <AccountGroupHeading>Subscriptions</AccountGroupHeading>
                ) : null}
                <ConnectedSubscriptionUsagePool
                  client={client}
                  scope="workspace"
                  id={workspaceId}
                  provider="codex"
                />
                <CodexAccountRows codex={codex} places={codexPlaces} organization={codexPool} />
                {claudeEnabled ? (
                  <ConnectedSubscriptionUsagePool
                    client={client}
                    scope="workspace"
                    id={workspaceId}
                    provider="claude"
                  />
                ) : null}
                {claudeEnabled ? (
                  <ClaudeAccountRows
                    claude={claude}
                    places={claudePlaces}
                    organization={claudePool}
                  />
                ) : null}
                <SuperGrokAccountRows grok={grok} places={grokPlaces} organization={grokPool} />
                {googleRows}
                {cursorRows}
                {ownWorkspaceId ? (
                  <>
                    <CodexAccountRows codex={ownCodexRows} places={ownCodexPlaces} />
                    {claudeEnabled ? (
                      <ClaudeAccountRows claude={ownClaudeRows} places={ownClaudePlaces} />
                    ) : null}
                    <SuperGrokAccountRows grok={ownGrokRows} places={ownGrokPlaces} />
                  </>
                ) : null}
                {payAsYouGoListed > 0 ? (
                  <AccountGroupHeading>Pay as you go</AccountGroupHeading>
                ) : null}
                <OpenGeniCreditsRow
                  credits={credits}
                  workspaceId={anchorWorkspaceId}
                  workspaceName={workspaceName}
                  scope={labels.everyone}
                />
                {listedOrgGateways.map((id) => (
                  <OrganizationGatewayRow
                    key={`org:${id}`}
                    state={orgGateways[id]}
                    labels={labels}
                    workspace={here}
                    onOpen={() => nav.openAccount(accountKey("gateway", id, true))}
                  />
                ))}
                {listedOrgEndpoints.map((endpoint) => (
                  <CompatibleEndpointView
                    key={`org:compatible:${endpoint.id}`}
                    endpoints={orgCompatible}
                    connectionId={endpoint.id}
                  >
                    {(state) => (
                      <OrganizationGatewayRow
                        state={state}
                        labels={labels}
                        workspace={here}
                        onOpen={() => nav.openAccount(accountKey("compatible", endpoint.id, true))}
                      />
                    )}
                  </CompatibleEndpointView>
                ))}
                {readyOrgKeys.map((id) => (
                  <ListRow
                    key={`org:${id}`}
                    leading={<ProviderTile provider={id} size="lg" />}
                    title={ORGANIZATION_PROVIDER_META[ORGANIZATION_KIND[id]].title}
                    meta={[
                      labels.organization,
                      id === "claude_subscription" ? "Claude plan" : "API key",
                      modelCount(readyOrganizationKeyModels(catalog.models, id)),
                    ]}
                  />
                ))}
                {listedGateways.map((id) => (
                  <ProviderConnectionRow
                    key={id}
                    state={gateways[id]}
                    scope={labels.workspace}
                    onOpen={() => nav.openAccount(accountKey("gateway", id))}
                  />
                ))}
                <WorkspaceModelKeyRows
                  client={client}
                  workspaceId={workspaceId}
                  keys={workspaceKeys.keys}
                  scope={labels.workspace}
                  canManage={canConnectWorkspaceKeys}
                  onChange={connectionChanged}
                />
              </RowList>
            }
            providerSections={
              <>
                {workspacePage ? (
                  <Section
                    title="Voice"
                    description={
                      personal
                        ? "Voice models are only used in voice chat. Connect ElevenLabs for Eleven Realtime voices or OpenAI for GPT-Live, and choose how each voice model sounds and listens."
                        : `Voice models are only used in voice chat. Choose how each one sounds and listens in this workspace. Anything not set here follows ${possessive(organizationName)} defaults.`
                    }
                  >
                    <ElevenLabsVoiceConnection
                      key={workspaceId}
                      workspaceId={workspaceId}
                      canManage={canManageWorkspaceKeys}
                      organizationName={organizationName}
                      onConnectionChange={connectionChanged}
                    />
                    <OpenAiLiveVoiceConnection
                      key={`openai-live:${workspaceId}`}
                      workspaceId={workspaceId}
                      canManage={canManageWorkspaceKeys}
                      onConnectionChange={connectionChanged}
                    />
                    <RealtimeVoiceSettingsRows
                      key={`voice-settings:${workspaceId}`}
                      workspaceId={workspaceId}
                      canManage={canManageSettings}
                      organizationName={organizationName}
                    />
                  </Section>
                ) : null}
                {codexSectionVisible(codex) ? (
                  <Section title="Codex">
                    <CodexSettingRows
                      codex={codex}
                      // A Personal workspace's settings are its owner's, as the server says.
                      canChangeSettings={
                        personal ? workspaceAccountRules.settings?.canEdit === true : undefined
                      }
                      showRotation={Boolean(
                        workspaceAccountRules.settings &&
                        !workspaceAccountRules.settings.values.rotation.codex,
                      )}
                      places={codexPlaces}
                      onConnectForWorkspace={
                        organizationAdmin && canManageConnections
                          ? () => nav.openView("connect:codex")
                          : undefined
                      }
                    />
                  </Section>
                ) : null}
                {workspaceAccountRules.settings &&
                !workspaceAccountRules.settings.values.rotation.claude &&
                claudeEnabled &&
                !claude.inherited &&
                claude.accounts.length > 1 ? (
                  <Section title="Claude">
                    <ClaudeSettingRows claude={claude} />
                  </Section>
                ) : null}
                {workspaceAccountRules.settings &&
                !workspaceAccountRules.settings.values.rotation.xai &&
                superGrokSectionVisible(grok) ? (
                  <Section title="SuperGrok">
                    <SuperGrokSettingRows grok={grok} />
                  </Section>
                ) : null}
              </>
            }
          />
        </div>
      </div>
    );
  }

  return (
    <ModelsListLabelProvider value={listLabel}>
      <div ref={root} className="min-w-0">
        {!key && !view ? <ModelsRefreshControl client={client} /> : null}
        {organizationAdmin
          ? orgCodex.accounts
              // A workspace's own account opens on that workspace's page.
              .filter((candidate) => !candidate.reach?.ownerWorkspaceId)
              .map((candidate) => (
                <OrganizationCodexDetailPrefetch
                  key={candidate.id}
                  client={client}
                  organizationId={orgId}
                  account={candidate}
                />
              ))
          : null}
        {page}
      </div>
    </ModelsListLabelProvider>
  );
}
