import slackLogo from "@/assets/integration-logos/slack.png";
import {
  hasOpenGeniSlackBotIdentityScope,
  hasOpenGeniSlackReactionScope,
  resolveWorkspaceSlackOrchestrationNoticeSettings,
  resolveWorkspaceSlackReactionSummonSettings,
  type ResolvedWorkspaceSlackOrchestrationNoticeSettings,
  type WorkspaceSlackReactionSummonSettings,
} from "@opengeni/contracts";
import { OPENGENI_SLACK_BOT_REQUESTED_SCOPES } from "@opengeni/contracts/slack-bot-scopes";
import type {
  MemorySlackPublicationConfiguration,
  OpenGeniSlackAppSetup,
  SlackChannelRoute,
  SlackReactionChannel,
} from "@opengeni/sdk";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  NativeConnectSetup,
  type NativeConnectRequest,
} from "@opengeni/react/app/components/capabilities/native-connect-setup";
import { toast } from "sonner";

import type {
  IntegrationAccess,
  IntegrationChip,
  IntegrationFact,
  IntegrationFooter,
  IntegrationOption,
  IntegrationViewModel,
} from "@opengeni/react/app/components/capabilities/integration-view-model";
import { SlackChannelRoutingDialog } from "@/components/capabilities/slack-channel-routing-dialog";
import { SlackReactionChannelsDialog } from "@/components/capabilities/slack-reaction-channels-dialog";
import { useSlackInstallationDiscovery } from "@/components/capabilities/use-slack-installation-discovery";
import type { IntegrationAdapter } from "@/components/capabilities/use-api-integration-accounts";
import { ConfirmDialog } from "@opengeni/react/ui/confirm-dialog";
import { copyText } from "@opengeni/react/ui/copy-field";
import { useAppContext } from "@opengeni/react/app/app-context";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { hasWorkspacePermission } from "@opengeni/react/app/lib/permissions";
import { canAdministerOrganization } from "@opengeni/react/app/lib/workspaces";
import { clearSlackInstallResult, slackInstallFeedback } from "@/lib/slack-install-feedback";
import {
  enableNewSlackAccountTools,
  personalSlackAccountState,
  personalSlackCapability,
  preferredHostedSlackConnection,
  type PersonalSlackAccountState,
} from "@/lib/personal-slack";
import {
  openGeniSlackBotConnections,
  openGeniSlackBotUiMetadata,
  preferredOpenGeniSlackBotConnection,
} from "@/lib/slack-bot";
import type {
  CapabilityCatalogItem,
  ConnectionMetadata,
  ConnectorDocumentDestinationAuthority,
  SlackInstallationBinding,
} from "@opengeni/react/app/types";

// The publication dialog and its SDK client stay behind a lazy boundary: they
// are admin-only detail and would otherwise fold the memory-slack client into
// the shared startup graph.
const MemorySlackPublicationDialog = lazy(async () => {
  const module = await import("@/components/capabilities/memory-slack-publication-dialog");
  return { default: module.MemorySlackPublicationDialog };
});
async function memorySlackClient(client: ReturnType<typeof useAppContext>["client"]) {
  const module = await import("@/components/capabilities/memory-slack-publication-dialog");
  return module.createMemorySlackClient(client);
}

export const SLACK_APP_DESCRIPTION = "Mention @Opengeni or chat with the bot in Slack.";
const SLACK_BOT_OUTCOMES = [
  {
    title: "Chat with Opengeni in Slack",
    description: "Mention @Opengeni in a channel or send it a direct message.",
  },
  {
    title: "Start work where the conversation is",
    description: "Replies and progress stay in the Slack thread the request came from.",
  },
];
export const SLACK_LOGO_URL = slackLogo;
const OPENGENI_REACTION_EMOJI = "genie" as const;

/** A DEV-only connected preview so the sheet can be reviewed without real Slack rows. */
export function localConnectedSlackPreview(
  search: string,
  workspaceId: string,
  enabled = import.meta.env.DEV,
): { bot: ConnectionMetadata; personal: PersonalSlackAccountState } | null {
  if (!enabled || new URLSearchParams(search).get("previewSlack") !== "connected") return null;
  const now = new Date().toISOString();
  const shared = {
    accountId: "00000000-0000-4000-8000-000000000001",
    workspaceId,
    providerDomain: "slack.com",
    status: "active" as const,
    expiresAt: null,
    lastRefreshAt: now,
    lastUsedAt: now,
    lastError: null,
    version: 1,
    createdBySubjectId: "preview-user",
    updatedBySubjectId: "preview-user",
    createdAt: now,
    updatedAt: now,
  };
  const personal: ConnectionMetadata = {
    ...shared,
    id: "00000000-0000-4000-8000-000000000002",
    subjectId: "preview-user",
    kind: "oauth2",
    grantedScopes: ["search:read.public", "channels:history", "chat:write"],
    metadata: {},
  };
  return {
    bot: {
      ...shared,
      id: "00000000-0000-4000-8000-000000000003",
      subjectId: null,
      kind: "app_install" as const,
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      verifiedInstallAt: now,
      verifiedInstallVersion: 1,
      metadata: {
        credentialRole: "opengeni_slack_bot",
        credentialLabel: "OpenGeni Slack bot",
        slackTeamId: "T_CLOUDGENI_PREVIEW",
        slackTeamName: "CloudGeni",
        botId: "B_CLOUDGENI_PREVIEW",
        botUserId: "U_CLOUDGENI_PREVIEW",
        botDisplayName: "Opengeni",
      },
    } satisfies ConnectionMetadata,
    personal: {
      state: "connected" as const,
      connection: personal,
      accessTokenRefreshDue: false,
    },
  };
}

export function canWriteWorkspaceConnections(
  accessContext: ReturnType<typeof useAppContext>["accessContext"],
  workspaceId: string,
): boolean {
  return hasWorkspacePermission(accessContext, workspaceId, "connections:write");
}

export function canInstallOpenGeniSlackBot(
  accessContext: ReturnType<typeof useAppContext>["accessContext"],
  workspaceId: string,
): boolean {
  // The workspace Slack bot is workspace configuration (capabilities:manage);
  // Members with connections:write connect their own Slack instead.
  return hasWorkspacePermission(accessContext, workspaceId, "capabilities:manage");
}

/**
 * What "Create Slack app" tells an admin: before, that Slack isn't set up;
 * after, which settings take the new app's values. `missingSettings` comes
 * from the server, so only what this deployment still lacks is named.
 */
export function slackAppSetupNotice(
  missingSettings: readonly string[],
  started: boolean,
): NonNullable<IntegrationViewModel["notice"]> {
  if (!started)
    return {
      tone: "muted",
      title: "Slack isn't set up on this server yet",
      description: "Create its Slack app here. Slack opens with this server's settings filled in.",
    };
  const slackSettings = missingSettings.filter((name) => name.startsWith("OPENGENI_SLACK_"));
  const steps = [
    slackSettings.length > 0
      ? `Copy the app's Client ID, Client Secret and Signing Secret (under Basic Information) into ${joinNames(slackSettings)}.`
      : null,
    missingSettings.includes("OPENGENI_INTEGRATIONS_ENABLED")
      ? 'Set OPENGENI_INTEGRATIONS_ENABLED to "true".'
      : null,
    "Restart Opengeni, then in Slack choose Retry next to the Request URL under Event Subscriptions.",
  ];
  return {
    tone: "waiting",
    title: "Finish setting up Slack",
    description: steps.filter((step) => step !== null).join(" "),
  };
}

function joinNames(names: readonly string[]): string {
  return names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Installing the Opengeni Slack app, or installing it again over an existing
 * installation (`reconnectAccountId`), which asks Slack for every scope the
 * app uses now. One request for every place that starts it.
 */
export function openGeniSlackBotConnectRequest(input: {
  workspaceId: string;
  transport: NativeConnectRequest["scope"]["transport"];
  reconnectAccountId?: string | undefined;
}): NativeConnectRequest {
  return {
    scope: { workspaceId: input.workspaceId, transport: input.transport },
    providerId: "slack-bot",
    displayName: "Opengeni Slack bot",
    description: SLACK_APP_DESCRIPTION,
    logoUrl: SLACK_LOGO_URL,
    authorizeLabel: "Continue to Slack",
    ownership: "workspace",
    returnUrl: window.location.href,
    idempotencyKey: crypto.randomUUID(),
    ...(input.reconnectAccountId ? { reconnectAccountId: input.reconnectAccountId } : {}),
  };
}

/** Copy for a Slack app that can't post as agents (no `chat:write.customize`). */
export const SLACK_AGENT_IDENTITY_MISSING = {
  title: "Replies show as Opengeni",
  description: "Agents' names and icons show once Slack is updated.",
  /** On one agent's Slack row. */
  agentDescription: "Its name and icon show once Slack is updated.",
  action: "Update",
} as const;

/** The note's title, naming the app as it appears in that Slack workspace. */
export function slackAgentIdentityMissingTitle(botDisplayName?: string | null): string {
  const name = botDisplayName?.trim();
  return name ? `Replies show as ${name}` : SLACK_AGENT_IDENTITY_MISSING.title;
}

export function canManageSlackReactionSummon(
  accessContext: ReturnType<typeof useAppContext>["accessContext"],
  workspaceId: string,
): boolean {
  return hasWorkspacePermission(accessContext, workspaceId, "capabilities:manage");
}

export function slackBotDocumentDestinationAuthority(
  metadata: Record<string, unknown> | undefined,
): ConnectorDocumentDestinationAuthority {
  const destination = metadata?.documentDestination;
  if (!destination || typeof destination !== "object" || Array.isArray(destination)) {
    return "workspace";
  }
  const authorityKind = (destination as Record<string, unknown>).authorityKind;
  return authorityKind === "organization" || authorityKind === "workspace"
    ? authorityKind
    : "workspace";
}

/**
 * Slack bot knowledge destinations are shared-only (workspace or organization).
 * A legacy stored `personal` value displays as Workspace, and every save
 * persists the same shared coercion instead of echoing `personal` back.
 */
export function slackBotPersistableDestinationAuthority(
  value: string,
): ConnectorDocumentDestinationAuthority {
  return value === "organization" ? "organization" : "workspace";
}

/** The member-facing sentence when personal Slack needs connections:write. */
export const SLACK_PERSONAL_PERMISSION_SENTENCE =
  "Slack connects here as your own personal Slack account. Connection management permission is required to connect or change it; ask a workspace admin to grant it.";

/**
 * Maps Slack onto the shared integration view-model. Anyone who manages
 * workspace integrations (capabilities:manage) sees the Opengeni bot (its
 * installation, what it can see, and install/reconnect/disconnect); everyone
 * else sees their own personal Slack account. Nobody is offered both.
 */
export function useSlackIntegration({
  workspaceId,
  items,
  connections,
  connectionsLoaded,
  slackInstallationBindings,
  sheetOpen,
  refresh,
  onRuntimeChanged,
  selectedBotConnectionId,
}: {
  selectedBotConnectionId?: string;
  workspaceId: string;
  items: CapabilityCatalogItem[];
  connections: ConnectionMetadata[] | null;
  connectionsLoaded: boolean;
  slackInstallationBindings: SlackInstallationBinding[];
  sheetOpen: boolean;
  refresh: () => Promise<void>;
  onRuntimeChanged: () => void;
}): IntegrationAdapter & { catalogName: "Opengeni bot" | "Your account" } {
  const context = useAppContext();
  const client = context.client;
  const connectTransport = useMemo(() => client.connectTransport(), [client]);
  const [connectRequest, setConnectRequest] = useState<NativeConnectRequest | null>(null);
  useEffect(() => {
    setConnectRequest(null);
  }, [workspaceId, context.accessContext.subjectId]);
  const completeConnect = useCallback(() => {
    setConnectRequest(null);
    void refresh()
      .then(onRuntimeChanged)
      .catch(() => toast.error("Connected, but Slack details could not be refreshed"));
  }, [refresh, onRuntimeChanged]);
  const isAdmin = canManageSlackReactionSummon(context.accessContext, workspaceId);
  const canInstallBot = canInstallOpenGeniSlackBot(context.accessContext, workspaceId);
  const canManagePersonal = canWriteWorkspaceConnections(context.accessContext, workspaceId);
  const workspaceGrant = context.accessContext?.workspaceGrants.find(
    (grant) => grant.workspaceId === workspaceId,
  );
  const canManageWorkspaceDestination = isAdmin;
  const canManageOrganizationDestination = canAdministerOrganization({
    accessContext: context.accessContext,
    clientConfig: context.clientConfig,
    accountId: workspaceGrant?.accountId,
  });
  const workspace = context.workspaces.find((candidate) => candidate.id === workspaceId);
  const reactionSettings = useMemo(
    () => resolveWorkspaceSlackReactionSummonSettings(workspace?.settings),
    [workspace?.settings],
  );
  // Both orchestration notices are off until this workspace turns them on.
  const orchestrationNotices = useMemo(
    () => resolveWorkspaceSlackOrchestrationNoticeSettings(workspace?.settings),
    [workspace?.settings],
  );

  const [botBusy, setBotBusy] = useState(false);
  const botOperationPending = useRef(false);
  const [personalBusy, setPersonalBusy] = useState(false);
  const [destinationBusy, setDestinationBusy] = useState(false);
  const [reactionBusy, setReactionBusy] = useState(false);
  const [orchestrationNoticeBusy, setOrchestrationNoticeBusy] = useState<
    keyof ResolvedWorkspaceSlackOrchestrationNoticeSettings | null
  >(null);
  // The rendered `busy`/`disabled` flags come from the state above; this ref is
  // the actual mutual exclusion. State is only observable to a closure created
  // by a later render, so a handler captured from an earlier one would sail
  // straight past a state-based guard.
  const orchestrationNoticeWriting = useRef(false);
  const [publicationBusy, setPublicationBusy] = useState(false);
  const [personalDisconnectOpen, setPersonalDisconnectOpen] = useState(false);
  const [botDisconnectOpen, setBotDisconnectOpen] = useState(false);
  const [reactionChannelsOpen, setReactionChannelsOpen] = useState(false);
  // True while the channel dialog was opened by an enable attempt on an empty
  // allowlist, so saving from it actually enables the shortcut.
  const [reactionEnableIntent, setReactionEnableIntent] = useState(false);
  const [publicationOpen, setPublicationOpen] = useState(false);
  // Opened by an attempt to turn publishing on: saving the dialog turns it on.
  const [publicationEnableIntent, setPublicationEnableIntent] = useState(false);
  const [invitedChannels, setInvitedChannels] = useState<SlackReactionChannel[] | null>(null);
  const [channelRoutes, setChannelRoutes] = useState<SlackChannelRoute[] | null>(null);
  // Null until the read succeeds. With routing off the stored routes are inert,
  // so the sheet must not advertise a control that changes nothing.
  const [routingEnabled, setRoutingEnabled] = useState<boolean | null>(null);
  const [routingOpen, setRoutingOpen] = useState(false);
  const [publication, setPublication] = useState<MemorySlackPublicationConfiguration | null>(null);
  const [publicationLoaded, setPublicationLoaded] = useState(false);
  const [installError, setInstallError] = useState<{
    workspaceId: string;
    feedback: ReturnType<typeof slackInstallFeedback>;
  } | null>(null);

  const preview = localConnectedSlackPreview(window.location.search, workspaceId);
  const readOnly = preview !== null;
  const loaded = connectionsLoaded || readOnly;
  const botConnections = useMemo(
    () => openGeniSlackBotConnections(connections ?? []),
    [connections],
  );
  const botConnection =
    preview?.bot ??
    (selectedBotConnectionId
      ? (botConnections.find((connection) => connection.id === selectedBotConnectionId) ?? null)
      : preferredOpenGeniSlackBotConnection(botConnections));
  const botMetadata = botConnection ? openGeniSlackBotUiMetadata(botConnection) : null;
  const binding = botConnection
    ? (slackInstallationBindings.find((row) => row.connectionId === botConnection.id) ?? null)
    : null;
  const bindingActive = readOnly || binding?.state === "active";
  const botActive = botConnection?.status === "active";
  const botHealthy = Boolean(botConnection && botMetadata && botActive && bindingActive);
  // A known local installation owns its recovery, even if a sibling has a
  // different Slack team. Replacing it would hide Reconnect or create loops.
  const discovery = useSlackInstallationDiscovery(
    workspaceId,
    loaded &&
      !selectedBotConnectionId &&
      !botConnection &&
      slackInstallationBindings.length === 0 &&
      !readOnly,
  );
  const canMutateInstalledBot = canInstallBot && bindingActive;
  // A self-hosted install without a Slack app offers its admins "Create Slack
  // app" instead of a Set up that can only fail.
  const [appSetup, setAppSetup] = useState<OpenGeniSlackAppSetup | null>(null);
  const [appSetupStarted, setAppSetupStarted] = useState(false);
  const hasBotConnection = botConnection !== null;
  useEffect(() => {
    setAppSetup(null);
    setAppSetupStarted(false);
    if (!sheetOpen || !loaded || readOnly || !canInstallBot || hasBotConnection) return;
    let current = true;
    void Promise.resolve()
      .then(() => client.getOpenGeniSlackAppSetup(workspaceId))
      .then((result) => {
        if (current && result.open && result.createUrl) setAppSetup(result);
      })
      .catch(() => {
        /* Without it the sheet keeps the ordinary Set up. */
      });
    return () => {
      current = false;
    };
  }, [client, sheetOpen, loaded, readOnly, canInstallBot, hasBotConnection, workspaceId]);
  function createSlackApp() {
    if (!appSetup?.createUrl) return;
    window.open(appSetup.createUrl, "_blank", "noopener,noreferrer");
    setAppSetupStarted(true);
  }
  function copySlackAppManifest() {
    if (!appSetup?.manifest) return;
    void copyText(appSetup.manifest).then((copied) =>
      copied ? toast.success("Manifest copied") : toast.error("Couldn't copy the manifest"),
    );
    setAppSetupStarted(true);
  }
  // Reaction summon, knowledge destination, and decision publication are
  // gated on the same integration-administration authority as the bot sheet.
  const canManageReaction = isAdmin && bindingActive;
  const scopeReady = botConnection
    ? hasOpenGeniSlackReactionScope(botConnection.grantedScopes)
    : false;
  const savedDestination = slackBotDocumentDestinationAuthority(botConnection?.metadata);

  const personalItem = personalSlackCapability(items);
  const visiblePersonalConnections = (connections ?? []).filter(
    (connection) =>
      connection.workspaceId === workspaceId &&
      (connection.subjectId === null || connection.subjectId === context.accessContext.subjectId),
  );
  // The account page represents this human first. A newer shared account must
  // not replace their own account as the reconnect/disconnect target.
  const personalConnection =
    preferredHostedSlackConnection(
      visiblePersonalConnections.filter((connection) => connection.subjectId !== null),
    ) ??
    preferredHostedSlackConnection(
      visiblePersonalConnections.filter((connection) => connection.subjectId === null),
    );
  const personalState = preview?.personal ?? personalSlackAccountState(personalConnection, loaded);
  const personalAvailable = personalItem !== null || readOnly;

  // Slack install callback (bot).
  const slackInstallHandled = useRef<string | null>(null);
  useEffect(() => {
    if (slackInstallHandled.current === workspaceId) return;
    const params = new URLSearchParams(window.location.search);
    const outcome = params.get("slack");
    if (!outcome) return;
    slackInstallHandled.current = workspaceId;
    if (outcome === "connected") {
      clearSlackInstallResult();
      setInstallError(null);
      void refresh();
      toast.success("Opengeni installed in Slack");
    } else {
      // Leave the bounded outcome in the URL so a reload cannot erase the
      // failure. It is explanatory text only, never installation authority.
      setInstallError({ workspaceId, feedback: slackInstallFeedback(params.get("reason")) });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);

  // Invited channels and the publication configuration are loaded only while the
  // admin sheet is open; both are cheap reads but not needed for the row.
  const botConnectionId = botConnection?.id ?? null;
  const sharingScope = `${workspaceId}:${botConnectionId ?? ""}`;
  const [botSharing, setBotSharing] = useState<{ scope: string; enabled: boolean } | null>(null);
  const [botSharingError, setBotSharingError] = useState<string | null>(null);
  const [botSharingBusy, setBotSharingBusy] = useState(false);
  const botSharingPending = useRef(false);
  useEffect(() => {
    setBotSharingError(null);
    if (!sheetOpen || !botConnectionId || readOnly) return;
    let current = true;
    void client
      .getOpenGeniSlackBotOrganizationAccess(workspaceId, botConnectionId)
      .then((result) => {
        if (current) setBotSharing({ scope: sharingScope, enabled: result.enabled });
      })
      .catch((error: unknown) => {
        if (current) setBotSharingError(userErrorText(error));
      });
    return () => {
      current = false;
    };
  }, [client, sheetOpen, workspaceId, botConnectionId, readOnly, sharingScope]);
  async function toggleBotSharing(enabled: boolean) {
    if (!botConnectionId || !canManageOrganizationDestination || botSharingPending.current) return;
    if (enabled && !botHealthy) return;
    botSharingPending.current = true;
    setBotSharingBusy(true);
    try {
      const result = await client.setOpenGeniSlackBotOrganizationAccess(
        workspaceId,
        botConnectionId,
        { enabled },
      );
      setBotSharing({ scope: sharingScope, enabled: result.enabled });
      setBotSharingError(null);
      await onRuntimeChanged();
    } catch (error) {
      toast.error("Couldn't update bot access", { description: userErrorText(error) });
    } finally {
      botSharingPending.current = false;
      setBotSharingBusy(false);
    }
  }
  // A reconnect or reinstall may point at a different connection row; drop the
  // cached publication configuration so the sheet refetches it.
  useEffect(() => {
    setPublication(null);
    setPublicationLoaded(false);
  }, [botConnectionId]);
  useEffect(() => {
    if (!sheetOpen || !isAdmin || !botConnectionId || !botHealthy || readOnly) return;
    let cancelled = false;
    void (async () => {
      try {
        const collected: SlackReactionChannel[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 5; page += 1) {
          const result = await client.listOpenGeniSlackReactionChannels(
            workspaceId,
            botConnectionId,
            cursor,
          );
          collected.push(...result.channels);
          cursor = result.nextCursor ?? undefined;
          if (!cursor) break;
        }
        if (!cancelled) {
          setInvitedChannels([...new Map(collected.map((c) => [c.id, c])).values()]);
        }
      } catch {
        if (!cancelled) setInvitedChannels(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [botConnectionId, botHealthy, client, isAdmin, readOnly, sheetOpen, workspaceId]);

  useEffect(() => {
    if (!sheetOpen || !botConnectionId || !botHealthy || readOnly) return;
    let cancelled = false;
    void (async () => {
      try {
        const result = await client.listOpenGeniSlackChannelRoutes(workspaceId, botConnectionId);
        if (!cancelled) {
          setChannelRoutes(result.routes);
          setRoutingEnabled(result.routingEnabled);
        }
      } catch {
        // A workspace with routing switched off has no routes to show, and a
        // reader without `connections:read` should see the rest of the sheet
        // rather than an error.
        if (!cancelled) {
          setChannelRoutes(null);
          setRoutingEnabled(null);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [botConnectionId, botHealthy, client, readOnly, sheetOpen, workspaceId]);

  useEffect(() => {
    if (!sheetOpen || !isAdmin || !botConnectionId || readOnly || publicationLoaded) return;
    let cancelled = false;
    void (async () => {
      try {
        const memoryClient = await memorySlackClient(client);
        const config = await memoryClient.getMemorySlackPublicationConfiguration(workspaceId);
        if (!cancelled) {
          setPublication(config.current);
          setPublicationLoaded(true);
        }
      } catch {
        if (!cancelled) setPublicationLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [botConnectionId, client, isAdmin, publicationLoaded, readOnly, sheetOpen, workspaceId]);

  async function startPersonalOAuth() {
    if (!personalItem) {
      toast.error("Slack account connection is unavailable", {
        description: "The official hosted Slack connected tool is not present in this catalog.",
      });
      return;
    }
    const request: NativeConnectRequest = {
      scope: { workspaceId, transport: connectTransport },
      providerId: "slack-personal",
      displayName: "Slack account",
      description: "Let Opengeni read and send Slack messages as you.",
      logoUrl: SLACK_LOGO_URL,
      authorizeLabel: "Continue to Slack",
      // Slack's hosted MCP is personal-only: every member connects their own
      // account, so there is no ownership choice. Only an existing legacy
      // workspace-owned row is repaired as what it is.
      ownership: personalConnection && !personalConnection.subjectId ? "workspace" : "personal",
      returnUrl: window.location.href,
      idempotencyKey: crypto.randomUUID(),
      ...(personalConnection ? { reconnectAccountId: personalConnection.id } : {}),
    };
    setConnectRequest(request);
  }

  async function disconnectPersonal(): Promise<boolean> {
    if (!personalConnection) return true;
    setPersonalBusy(true);
    try {
      await client.deleteConnection(workspaceId, personalConnection.id);
      await refresh();
      onRuntimeChanged();
      toast.success("Slack account disconnected");
      return true;
    } catch (error) {
      toast.error("Couldn't disconnect your Slack account", {
        description: userErrorText(error),
      });
      return false;
    } finally {
      setPersonalBusy(false);
    }
  }

  async function installBot() {
    if (botOperationPending.current) return;
    if (discovery.loading || discovery.failed || discovery.bindings.length > 0) return;
    if (botConnection && !bindingActive) {
      toast.error("Slack installation repair is blocked", {
        description: "A verified active installation binding is required before Slack can change.",
      });
      return;
    }
    botOperationPending.current = true;
    setConnectRequest(
      openGeniSlackBotConnectRequest({
        workspaceId,
        transport: connectTransport,
        ...(botConnection ? { reconnectAccountId: botConnection.id } : {}),
      }),
    );
  }

  async function disconnectBot(): Promise<boolean> {
    if (botOperationPending.current) return false;
    if (!botConnection) return true;
    botOperationPending.current = true;
    setBotBusy(true);
    try {
      await client.deleteConnection(workspaceId, botConnection.id);
      await refresh();
      toast.success("Opengeni Slack bot disconnected");
      return true;
    } catch (error) {
      toast.error("Couldn't disconnect the Opengeni Slack bot", {
        description: userErrorText(error),
      });
      return false;
    } finally {
      setBotBusy(false);
      botOperationPending.current = false;
    }
  }

  async function saveDestination(authorityKind: string) {
    if (!botConnection || !bindingActive) return;
    setDestinationBusy(true);
    try {
      await client.updateConnection(workspaceId, botConnection.id, {
        metadata: {
          documentDestination: {
            // Shared destinations only: a legacy `personal` value can never be
            // echoed back through this save path.
            authorityKind: slackBotPersistableDestinationAuthority(authorityKind),
            collectionId: null,
          },
        },
      });
      await refresh();
      toast.success("Slack knowledge destination saved");
    } catch (error) {
      toast.error("Couldn't save the Slack knowledge destination", {
        description: userErrorText(error),
      });
    } finally {
      setDestinationBusy(false);
    }
  }

  async function saveReactionSettings(
    next: WorkspaceSlackReactionSummonSettings,
  ): Promise<boolean> {
    if (next.enabled && !(botActive && scopeReady)) {
      toast.error("Reconnect Slack to allow reading reactions before turning this on");
      return false;
    }
    const acceptedTransition = context.captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return false;
    setReactionBusy(true);
    try {
      const updated = await context.updateWorkspaceSettings(workspaceId, {
        slackReactionSummon: { ...next, emoji: OPENGENI_REACTION_EMOJI },
      });
      if (updated && context.ownsWorkspaceInvocation(workspaceId, acceptedTransition)) {
        toast.success("Slack reaction shortcut saved");
      }
      return updated !== null && context.ownsWorkspaceInvocation(workspaceId, acceptedTransition);
    } finally {
      setReactionBusy(false);
    }
  }

  /**
   * Persist one orchestration notice through the ordinary workspace-settings
   * patch. The full resolved pair is written every time so a partially stored
   * object can never resolve back to the fail-closed default and silently
   * switch the other notice off.
   */
  async function saveOrchestrationNotice(
    notice: keyof ResolvedWorkspaceSlackOrchestrationNoticeSettings,
    enabled: boolean,
  ) {
    // One write carries the whole pair, so a second concurrent write would send
    // the pre-write value of the notice it is not changing and revert it. Both
    // toggles render unavailable while one is in flight, and this ref is the
    // authority behind that, because a caller may still hold a handler from an
    // earlier render. Sequential toggles are unaffected: a completed write
    // upserts the workspace, so the next one reads the persisted pair.
    if (orchestrationNoticeWriting.current) return;
    const acceptedTransition = context.captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return;
    orchestrationNoticeWriting.current = true;
    setOrchestrationNoticeBusy(notice);
    try {
      const updated = await context.updateWorkspaceSettings(workspaceId, {
        slackOrchestrationNotices: { ...orchestrationNotices, [notice]: enabled },
      });
      if (updated && context.ownsWorkspaceInvocation(workspaceId, acceptedTransition)) {
        toast.success(enabled ? "Slack notice turned on" : "Slack notice turned off");
      }
    } finally {
      orchestrationNoticeWriting.current = false;
      setOrchestrationNoticeBusy(null);
    }
  }

  function toggleReaction(enabled: boolean) {
    if (
      enabled &&
      reactionSettings.channelPolicy.mode === "allowlist" &&
      reactionSettings.channelPolicy.channelIds.length === 0
    ) {
      setReactionEnableIntent(true);
      setReactionChannelsOpen(true);
      return;
    }
    void saveReactionSettings({ ...reactionSettings, enabled });
  }

  async function togglePublication(enabled: boolean) {
    if (enabled && (!publication?.connectionId || !publication.slackChannelId)) {
      setPublicationEnableIntent(true);
      setPublicationOpen(true);
      return;
    }
    setPublicationBusy(true);
    try {
      const memoryClient = await memorySlackClient(client);
      const next = await memoryClient.updateMemorySlackPublicationConfiguration(workspaceId, {
        expectedRevision: publication?.revision ?? 0,
        enabled,
        connectionId: publication?.connectionId ?? null,
        slackChannelId: publication?.slackChannelId ?? null,
        slackChannelName: publication?.slackChannelName ?? null,
        autoImportances: publication?.autoImportances ?? [],
        reviewImportances: publication?.reviewImportances ?? [],
      });
      setPublication(next);
      toast.success(enabled ? "Decision publication turned on" : "Decision publication turned off");
    } catch (error) {
      toast.error("Could not save Slack publication settings", {
        description: userErrorText(error),
      });
    } finally {
      setPublicationBusy(false);
    }
  }

  // Integration administrators manage the bot; everyone else sees their own
  // personal Slack account.
  const model =
    discovery.bindings.length > 0 || discovery.loading || discovery.failed
      ? organizationModel()
      : canInstallBot || selectedBotConnectionId
        ? botModel()
        : memberModel();

  function organizationModel(): IntegrationViewModel {
    const bindings = discovery.bindings;
    const healthy =
      bindings.length > 0 &&
      bindings.every((row) => row.state === "active" && discovery.verifiedIds.includes(row.id));
    const openSettings = (row: SlackInstallationBinding) => {
      window.location.assign(
        `/workspaces/${encodeURIComponent(row.workspaceId)}/plugins?integration=slack`,
      );
    };
    return {
      id: "slack",
      name: "Slack",
      description: SLACK_APP_DESCRIPTION,
      mark: { logoSrc: SLACK_LOGO_URL, monogram: "S" },
      chip: discovery.loading
        ? { label: "Loading", tone: "plain" }
        : discovery.failed || !healthy
          ? { label: "Needs attention", tone: "warn" }
          : { label: "Connected", tone: "ok" },
      connection: [],
      options: [],
      presentation: {
        summary: {
          title: bindings.length === 1 ? bindings[0]!.slackTeamName : "Slack in your organization",
          description:
            "Manage the existing Slack connection in the workspace where it was set up. You do not need a separate installation for each workspace.",
        },
      },
      access:
        bindings.length > 1
          ? {
              title: "Connections",
              items: bindings.map((row) => ({
                id: row.id,
                name: row.slackTeamName,
                meta: row.workspaceName,
                status:
                  row.state === "active" && discovery.verifiedIds.includes(row.id) ? "ok" : "warn",
                actions: [{ label: "Open settings", onClick: () => openSettings(row) }],
              })),
            }
          : undefined,
      footer:
        bindings.length === 1
          ? {
              kind: "actions",
              primary: { label: "Open Slack settings", onClick: () => openSettings(bindings[0]!) },
            }
          : {
              kind: "locked",
              message: discovery.loading
                ? "Checking your organization's Slack connections…"
                : "Connections are managed in their original workspace.",
            },
      notice: discovery.failed
        ? {
            tone: "waiting",
            title: "Couldn't check all Slack connections",
            description: "Retry before setting up another installation.",
            action: { label: "Retry", onClick: discovery.retry },
          }
        : !discovery.loading && !healthy
          ? {
              tone: "waiting",
              title: "The existing Slack connection needs attention",
              description:
                "Open its settings to review the connection and available recovery steps.",
            }
          : undefined,
    };
  }

  function botModel(): IntegrationViewModel {
    const feedback = installError?.workspaceId === workspaceId ? installError.feedback : null;
    const unresolvedLocalBinding = !botConnection && slackInstallationBindings.length > 0;
    const chip: IntegrationChip = !loaded
      ? { label: "Loading", tone: "plain" }
      : feedback || unresolvedLocalBinding
        ? { label: "Needs attention", tone: "warn" }
        : !botConnection
          ? { label: "Not connected", tone: "idle" }
          : botHealthy
            ? { label: "Connected", tone: "ok" }
            : { label: "Needs attention", tone: "warn" };

    const facts: IntegrationFact[] = [];
    if (botConnection && botMetadata) {
      facts.push({
        label: "Slack workspace",
        value: `${botMetadata.slackTeamName} (${botMetadata.slackTeamId})`,
      });
      facts.push({
        label: "Status",
        value: botActive ? "Installed" : "Reinstall needed",
      });
      facts.push({ label: "Bot", value: `${botMetadata.botId} · user ${botMetadata.botUserId}` });
      if (binding) {
        facts.push({ label: "Bound account", value: binding.accountName });
        facts.push({ label: "Bound workspace", value: binding.workspaceName });
        facts.push({ label: "Binding", value: `${binding.state} · version ${binding.version}` });
      } else if (!readOnly) {
        facts.push({ label: "Binding", value: "No verified installation binding is available" });
      }
      facts.push({ label: "Installed", value: formatDate(botConnection.createdAt) });
    }

    const access: IntegrationAccess | undefined =
      botConnection && botMetadata
        ? {
            title: "What Opengeni can see",
            ...(canManageReaction && botActive && !readOnly && routingEnabled === true
              ? {
                  editLabel: "Manage routing",
                  onEdit: () => setRoutingOpen(true),
                }
              : {}),
            items: [
              {
                name: "Conversations Opengeni has joined",
                meta: "recent messages and threads",
              },
              { name: "Direct messages to Opengeni", meta: "messages you send the bot" },
              ...(invitedChannels ?? []).map((channel) => {
                const route = (channelRoutes ?? []).find(
                  (candidate) => candidate.slackChannelId === channel.id,
                );
                const invited = channel.isPrivate ? "private, invited" : "invited";
                // With routing off the stored routes do not apply, so saying
                // where work goes would be untrue.
                if (routingEnabled !== true) {
                  return {
                    name: channel.isPrivate
                      ? (channel.name ?? channel.id)
                      : `#${channel.name ?? channel.id}`,
                    meta: invited,
                  };
                }
                return {
                  name: channel.isPrivate
                    ? (channel.name ?? channel.id)
                    : `#${channel.name ?? channel.id}`,
                  // A channel with no route asks the person once and remembers
                  // the answer, so say that rather than leaving it blank.
                  meta: route
                    ? `${invited} · starts work in ${route.targetWorkspaceName ?? "another workspace"}`
                    : `${invited} · asks once, then remembers`,
                };
              }),
              { name: "Other channels", meta: "invite Opengeni to read messages there" },
            ],
          }
        : undefined;

    const options: IntegrationOption[] = [];
    if (botConnection && botMetadata) {
      options.push({
        kind: "toggle",
        id: "slack-organization-bot",
        label: "Use the bot across the organization",
        description:
          botSharingError ??
          "Let authorized chats and automations in this organization post as this bot. Personal Slack accounts stay separate.",
        checked: botSharing?.scope === sharingScope && botSharing.enabled,
        disabled:
          !canManageOrganizationDestination ||
          (!botHealthy && !botSharing?.enabled) ||
          readOnly ||
          botSharing?.scope !== sharingScope,
        busy: botSharingBusy,
        onChange: toggleBotSharing,
      });
      options.push({
        kind: "toggle",
        id: "slack-reaction",
        label: "Start work with a reaction",
        description: scopeReady
          ? `React with :${OPENGENI_REACTION_EMOJI}: on any message Opengeni can see. ${
              reactionSettings.channelPolicy.mode === "allowlist"
                ? `Works in ${reactionSettings.channelPolicy.channelIds.length} selected conversation${reactionSettings.channelPolicy.channelIds.length === 1 ? "" : "s"}.`
                : "Works anywhere Opengeni is a member."
            }`
          : "Reconnect Slack to allow reading reactions first.",
        checked: reactionSettings.enabled,
        disabled: !canManageReaction || !botActive || !scopeReady || readOnly,
        busy: reactionBusy,
        onChange: toggleReaction,
        ...(canManageReaction && botActive && scopeReady && !readOnly
          ? {
              action: {
                label: "Choose where it works",
                onClick: () => setReactionChannelsOpen(true),
              },
            }
          : {}),
      });
      options.push({
        kind: "choice",
        id: "slack-knowledge-destination",
        label: "Save Slack knowledge to",
        description: "Where knowledge captured from Slack is stored.",
        value: savedDestination,
        choices: [
          { value: "workspace", label: "Workspace", disabled: !canManageWorkspaceDestination },
          {
            value: "organization",
            label: "Organization",
            disabled: !canManageOrganizationDestination,
          },
        ],
        disabled:
          !canMutateInstalledBot ||
          readOnly ||
          (!canManageWorkspaceDestination && !canManageOrganizationDestination),
        busy: destinationBusy,
        onChange: (value) => void saveDestination(value),
      });
      // Both default off: an unsolicited Slack post is worse than a missed one,
      // and the in-app rail and priority feed already surface this work. Each
      // write sends the whole pair, so an in-flight write makes BOTH toggles
      // unavailable: toggling the second one meanwhile would read the pre-write
      // pair and silently revert the first.
      const orchestrationNoticeWriteInFlight = orchestrationNoticeBusy !== null;
      options.push({
        kind: "toggle",
        id: "slack-child-requires-action-notice",
        label: "Tell me in Slack when a worker I started needs input",
        description:
          "Posts one pointer to the blocked worker in the task's thread. You still answer on its Opengeni card.",
        checked: orchestrationNotices.childRequiresAction,
        disabled: !canManageReaction || !botActive || readOnly || orchestrationNoticeWriteInFlight,
        busy: orchestrationNoticeBusy === "childRequiresAction",
        onChange: (checked) => void saveOrchestrationNotice("childRequiresAction", checked),
      });
      options.push({
        kind: "toggle",
        id: "slack-goal-paused-notice",
        label: "Tell me in Slack when a goal pauses for budget or the continuation cap",
        description: "Posts one line in the task's thread. Pauses you asked for stay quiet.",
        checked: orchestrationNotices.goalPaused,
        disabled: !canManageReaction || !botActive || readOnly || orchestrationNoticeWriteInFlight,
        busy: orchestrationNoticeBusy === "goalPaused",
        onChange: (checked) => void saveOrchestrationNotice("goalPaused", checked),
      });
      options.push({
        kind: "toggle",
        id: "slack-publication",
        label: "Publish important decisions to Slack",
        description: publication?.slackChannelName
          ? `Posts as ${botConnections.find((row) => row.id === publication.connectionId)?.metadata.slackTeamName ?? "the configured Slack workspace"} · ${publication.slackChannelName}. Major items publish automatically; lower-signal items wait for review or stay quiet.`
          : "Posts short summaries of workspace Knowledge changes to one channel you choose.",
        checked: publication?.enabled ?? false,
        disabled: !isAdmin || !botActive || readOnly || !publicationLoaded,
        busy: publicationBusy,
        onChange: (checked) => void togglePublication(checked),
        ...(isAdmin && botActive && !readOnly
          ? { action: { label: "Configure", onClick: () => setPublicationOpen(true) } }
          : {}),
      });
    }

    const footer: IntegrationFooter = !loaded
      ? { kind: "setup", onSetup: () => {}, disabled: true }
      : unresolvedLocalBinding || (feedback && !feedback.retryable)
        ? {
            kind: "locked",
            message:
              "Your organization owner needs to resolve the existing Slack installation before setup can continue.",
          }
        : !botConnection
          ? canInstallBot
            ? appSetup
              ? {
                  kind: "actions",
                  primary: { label: "Create Slack app", onClick: createSlackApp },
                  secondary: { label: "Copy manifest", onClick: copySlackAppManifest },
                }
              : {
                  kind: "setup",
                  onSetup: () => void installBot(),
                  busy: botBusy,
                  disabled: readOnly,
                }
            : { kind: "locked" }
          : {
              kind: botHealthy ? "connected" : "repair",
              onReconnect: () => void installBot(),
              onDisconnect: () => setBotDisconnectOpen(true),
              reconnectDisabled: !canMutateInstalledBot || readOnly,
              disconnectDisabled: !canInstallBot || !botActive || readOnly,
              busy: botBusy,
            };

    const quarantine = binding?.quarantineReason;
    const notice: IntegrationViewModel["notice"] = feedback
      ? {
          tone: "waiting",
          title: feedback.title,
          description: feedback.description,
          onDismiss: () => {
            clearSlackInstallResult();
            setInstallError(null);
          },
          ...(feedback.retryable && canMutateInstalledBot && botConnection
            ? {
                action: { label: "Try again", onClick: () => void installBot(), disabled: botBusy },
              }
            : {}),
        }
      : unresolvedLocalBinding
        ? {
            tone: "waiting",
            title: "This Slack installation needs attention",
            description:
              "Its connection could not be verified. Ask your organization owner to arrange connection recovery before setting it up again.",
          }
        : !botConnection && appSetup
          ? slackAppSetupNotice(appSetup.missingSettings, appSetupStarted)
          : botConnection
            ? quarantine
              ? {
                  tone: "failed",
                  title: "The existing Slack connection needs attention",
                  description:
                    quarantine === "legacy_conflicting_installations"
                      ? "Older installations conflict. Ask your organization owner to arrange connection recovery. Repeating setup will not resolve this conflict."
                      : "This installation could not be verified. Ask your organization owner to arrange connection recovery.",
                }
              : !binding && !readOnly
                ? {
                    tone: "waiting",
                    title: "This Slack connection could not be verified",
                    description:
                      "Ask your organization owner to review the installation before reconnecting it.",
                  }
                : !botHealthy
                  ? {
                      tone: "waiting",
                      title: "Slack needs your permission again",
                      description: "Reconnect Slack to restore the connection.",
                      ...(canMutateInstalledBot && !readOnly
                        ? { action: { label: "Reconnect Slack", onClick: () => void installBot() } }
                        : {}),
                    }
                  : !hasOpenGeniSlackBotIdentityScope(botConnection.grantedScopes)
                    ? {
                        tone: "waiting",
                        title: SLACK_AGENT_IDENTITY_MISSING.title,
                        description: SLACK_AGENT_IDENTITY_MISSING.description,
                        ...(canMutateInstalledBot && !readOnly
                          ? {
                              action: {
                                label: SLACK_AGENT_IDENTITY_MISSING.action,
                                onClick: () => void installBot(),
                                disabled: botBusy,
                              },
                            }
                          : {}),
                      }
                    : undefined
            : undefined;

    return {
      id: "slack",
      name: "Slack",
      description: SLACK_APP_DESCRIPTION,
      mark: { logoSrc: SLACK_LOGO_URL, monogram: "S" },
      chip,
      connection: facts,
      outcomes: SLACK_BOT_OUTCOMES,
      ...(botConnection && botMetadata
        ? {
            presentation: {
              summary: {
                title: botMetadata.slackTeamName,
                description: binding
                  ? `${botHealthy ? "Connected for" : "Set up for"} ${binding.accountName}. ${routingEnabled === true ? "Start work in workspaces you have access to in this organization." : "Manage how Opengeni connects to Slack here."}`
                  : SLACK_APP_DESCRIPTION,
              },
              ...(routingEnabled === true
                ? {
                    routing: {
                      description:
                        "Choose a workspace in Slack the first time you use a channel. Direct messages default to your Personal workspace. Existing threads keep their workspace.",
                      ...(canManageReaction && botActive && !readOnly
                        ? {
                            action: {
                              label: "Choose channel workspaces",
                              onClick: () => setRoutingOpen(true),
                            },
                          }
                        : {}),
                    },
                  }
                : {}),
              diagnostics: facts,
            },
          }
        : {}),
      ...(access ? { access } : {}),
      options,
      footer,
      ...(notice ? { notice } : {}),
    };
  }

  function memberModel(): IntegrationViewModel {
    const state = personalState;
    const connectedPersonal = state.state === "connected";
    const chip: IntegrationChip =
      state.state === "unverified"
        ? { label: "Loading", tone: "plain" }
        : connectedPersonal
          ? { label: "Connected", tone: "ok" }
          : state.state === "reconnect_required"
            ? { label: "Needs attention", tone: "warn" }
            : botConnection && !canManagePersonal
              ? { label: "Set up by an admin", tone: "plain" }
              : { label: "Not connected", tone: "idle" };

    const facts: IntegrationFact[] = [];
    if (botMetadata) {
      facts.push({ label: "Slack workspace", value: botMetadata.slackTeamName });
    }
    if ("connection" in state) {
      facts.push({
        label: state.connection.subjectId === null ? "Shared account" : "Your account",
        value:
          state.state === "connected"
            ? state.accessTokenRefreshDue
              ? "Connected · refresh pending"
              : "Connected"
            : state.state === "reconnect_required"
              ? "Reconnect needed"
              : "Disconnected",
      });
      facts.push({
        label: "Available to",
        value: state.connection.subjectId === null ? "This workspace" : "Only me",
      });
      facts.push({ label: "Last used", value: formatDate(state.connection.lastUsedAt) });
    }

    const notice: IntegrationViewModel["notice"] =
      state.state === "reconnect_required"
        ? {
            tone: "waiting",
            title: "Your Slack account needs to be reconnected",
            description:
              state.reason === "expired"
                ? "The connection expired. Reconnect it to restore access."
                : state.reason === "provider_rejected"
                  ? "Slack no longer accepts this connection. Reconnect it to restore access."
                  : "Opengeni could not use this connection. Reconnect it to restore access.",
          }
        : connectedPersonal && !personalItem?.enabled
          ? {
              tone: "muted",
              title: "Account connected; Slack tools are not enabled",
              description: "Enabling tools requires workspace capability-management permission.",
            }
          : !personalAvailable && state.state === "not_connected"
            ? {
                tone: "muted",
                title: "Personal Slack is not available in this deployment's catalog.",
              }
            : undefined;

    const canStartOAuth = personalAvailable && canManagePersonal && !readOnly;
    // Changing an account still requires connection management permission.
    const lockedFooter: IntegrationFooter = !canManagePersonal
      ? { kind: "locked", message: SLACK_PERSONAL_PERMISSION_SENTENCE }
      : !personalAvailable
        ? {
            kind: "locked",
            message: "Personal Slack is not available in this deployment's catalog.",
          }
        : { kind: "locked" };
    const footer: IntegrationFooter =
      state.state === "unverified"
        ? { kind: "setup", onSetup: () => {}, disabled: true }
        : state.state === "not_connected"
          ? canStartOAuth
            ? { kind: "setup", onSetup: () => void startPersonalOAuth(), busy: personalBusy }
            : lockedFooter
          : canManagePersonal
            ? {
                kind: connectedPersonal ? "connected" : "repair",
                onReconnect: () => void startPersonalOAuth(),
                onDisconnect: () => setPersonalDisconnectOpen(true),
                reconnectDisabled: !canStartOAuth,
                disconnectDisabled: readOnly || state.state === "disconnected",
                busy: personalBusy,
              }
            : lockedFooter;

    return {
      id: "slack",
      name: "Slack",
      description:
        "connection" in state && state.connection.subjectId === null
          ? "Let Opengeni read and send Slack messages through the shared account."
          : "Let Opengeni read and send Slack messages as you.",
      mark: { logoSrc: SLACK_LOGO_URL, monogram: "S" },
      chip,
      connection: facts,
      ...(connectedPersonal
        ? {
            access: {
              title:
                state.connection.subjectId === null
                  ? "What Opengeni can access through the shared account"
                  : "What Opengeni can see as you",
              items: [
                {
                  name:
                    state.connection.subjectId === null
                      ? "Channels and DMs the shared Slack account can access"
                      : "Channels and DMs your Slack account can access",
                  meta: "recent messages and threads allowed by your connection permissions",
                },
                {
                  name:
                    state.connection.subjectId === null
                      ? "Send messages through the shared account"
                      : "Send messages as you",
                  meta: "workspace-wide message search is unavailable",
                },
              ],
            },
          }
        : {}),
      options: [],
      footer,
      ...(notice ? { notice } : {}),
    };
  }

  const dialogs = (
    <>
      {connectRequest && (
        <NativeConnectSetup
          transport={connectTransport}
          workspaceId={workspaceId}
          request={connectRequest}
          onClose={() => {
            botOperationPending.current = false;
            setConnectRequest(null);
          }}
          onComplete={(attempt) => {
            botOperationPending.current = false;
            void enableNewSlackAccountTools(client, workspaceId, personalItem, attempt)
              .catch(() =>
                toast.error(
                  "Account connected, but Slack tools could not be enabled. Retry from Connectors.",
                ),
              )
              .finally(completeConnect);
          }}
        />
      )}
      <ConfirmDialog
        open={personalDisconnectOpen}
        onOpenChange={setPersonalDisconnectOpen}
        title="Disconnect your Slack account?"
        description="Opengeni will stop using this Slack account connection. This does not disconnect the workspace bot or revoke access inside Slack."
        confirmLabel="Disconnect my Slack account"
        cancelAutoFocus
        onConfirm={disconnectPersonal}
      />
      <ConfirmDialog
        open={botDisconnectOpen}
        onOpenChange={setBotDisconnectOpen}
        title="Disconnect the Opengeni Slack bot?"
        description="This disconnects the bot for the whole organization, including channels routed to other workspaces. Opengeni stops answering and automations stop posting to Slack. Existing tasks and history remain. The app stays installed in Slack until you remove it there."
        confirmLabel="Disconnect Slack bot"
        cancelAutoFocus
        onConfirm={disconnectBot}
      />
      {isAdmin ? (
        <>
          <SlackChannelRoutingDialog
            workspaceId={workspaceId}
            connectionId={botConnectionId}
            open={routingOpen}
            canManage={canManageReaction && !readOnly}
            onOpenChange={setRoutingOpen}
            onSaved={() => {
              // Re-read rather than patching local state: the server decides
              // which routes actually exist after a save.
              if (!botConnectionId) return;
              void client
                .listOpenGeniSlackChannelRoutes(workspaceId, botConnectionId)
                .then((result) => setChannelRoutes(result.routes))
                .catch(() => setChannelRoutes(null));
            }}
          />
          <SlackReactionChannelsDialog
            workspaceId={workspaceId}
            connectionId={botConnectionId}
            connections={botConnections}
            // Opened by an enable attempt, the dialog carries that intent so
            // picking channels and saving actually enables the shortcut.
            settings={
              reactionEnableIntent ? { ...reactionSettings, enabled: true } : reactionSettings
            }
            open={reactionChannelsOpen}
            canManage={canManageReaction && !readOnly}
            onOpenChange={(open) => {
              setReactionChannelsOpen(open);
              if (!open) setReactionEnableIntent(false);
            }}
            onSave={saveReactionSettings}
          />
          {publicationOpen ? (
            <Suspense fallback={null}>
              <MemorySlackPublicationDialog
                workspaceId={workspaceId}
                connections={botConnections}
                canManage={isAdmin && !readOnly}
                enableOnSave={publicationEnableIntent}
                open={publicationOpen}
                onOpenChange={(open) => {
                  setPublicationOpen(open);
                  if (!open) setPublicationEnableIntent(false);
                }}
                onSaved={setPublication}
              />
            </Suspense>
          ) : null}
        </>
      ) : null}
    </>
  );

  return {
    model,
    dialogs,
    catalogName:
      discovery.bindings.length > 0 || discovery.loading || discovery.failed || canInstallBot
        ? "Opengeni bot"
        : "Your account",
  };
}

function formatDate(value: string | null): string {
  if (!value) return "Not reported";
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return "Not reported";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(parsed);
}
