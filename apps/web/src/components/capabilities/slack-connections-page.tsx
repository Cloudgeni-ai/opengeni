import { useEffect, useMemo, useState } from "react";
import { connectionAccountIdentityLabel } from "@opengeni/contracts/connection-account-label";
import { toast } from "sonner";
import { useAppContext } from "@opengeni/react/app/app-context";
import { hasWorkspacePermission } from "@opengeni/react/app/lib/permissions";
import { clearSlackInstallResult, slackInstallFeedback } from "@/lib/slack-install-feedback";
import { slackAppSetupNotice } from "@/lib/slack-app-setup";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { copyText } from "@opengeni/react/ui/copy-field";
import type { OpenGeniSlackAppSetup } from "@opengeni/sdk";
import { openGeniSlackBotConnections, openGeniSlackBotUiMetadata } from "@/lib/slack-bot";
import {
  personalSlackCapability,
  enableNewSlackAccountTools,
  hostedSlackConnections,
} from "@/lib/personal-slack";
import type {
  CapabilityCatalogItem,
  ConnectionMetadata,
  SlackInstallationBinding,
} from "@opengeni/react/app/types";
import { Button } from "@opengeni/react/ui/button";
import { DetailSection } from "@opengeni/react/ui/detail-sheet";
import { RowList, ListRow } from "@opengeni/react/ui/list-row";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { Notice } from "@opengeni/react/ui/notice";
import { ConfirmDialog } from "@opengeni/react/ui/confirm-dialog";
import { CapabilityPage, CapabilityMark } from "@opengeni/react/ui/capability-page";
import { SlackChannelRoutingDialogBody } from "./slack-channel-routing-dialog";
import { SlackBotAccessSection } from "./slack-bot-access-section";
import { SlackAgentUpdatesSection } from "./slack-agent-updates-section";
import { ConnectorToolPermissions } from "@opengeni/react/app/components/capabilities/connector-tool-permissions";
import { Disclosure } from "@opengeni/react/ui/disclosure";
import { IntegrationPage, OptionRow } from "./integration-page";
import {
  NativeConnectSetup,
  type NativeConnectRequest,
} from "@opengeni/react/app/components/capabilities/native-connect-setup";
import { useSlackInstallationDiscovery } from "./use-slack-installation-discovery";
import { useSlackIntegration, SLACK_LOGO_URL } from "./use-slack-integration";
import { useNavigate } from "@opengeni/react/app/lib/navigation";
import { useAgents } from "@opengeni/react/app/lib/agents";
import { useDismissedNotice } from "@opengeni/react/app/components/agents/agent-notices";

/** Slack agents became agents; this page says so once and points to them. */
export const SLACK_AGENTS_MOVED_HERE = "Slack agents are now agents. Nothing changes in Slack.";

/** One inventory in every workspace. Selecting a connection does not navigate
 * away or grant access to its storage workspace; every request keeps its real scope. */
export function SlackConnectionsPage(props: {
  workspaceId: string;
  items: CapabilityCatalogItem[];
  connections: ConnectionMetadata[] | null;
  /** This workspace's connections couldn't load; `connections` may stay null. */
  connectionsLoadFailed?: boolean | undefined;
  bindings: SlackInstallationBinding[];
  refresh: () => Promise<void>;
  onRuntimeChanged: () => void;
  backLabel?: string;
  onBack: () => void;
}) {
  const context = useAppContext();
  const { client, accessContext } = context;
  const discovery = useSlackInstallationDiscovery(props.workspaceId, true);
  const [available, setAvailable] = useState<ConnectionMetadata[]>([]);
  const [sharedIds, setSharedIds] = useState<string[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [installFailure, setInstallFailure] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("slack") === "error" ? slackInstallFeedback(params.get("reason")) : null;
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [request, setRequest] = useState<NativeConnectRequest | null>(null);
  const [remove, setRemove] = useState<ConnectionMetadata | null>(null);
  const navigate = useNavigate();
  const agents = useAgents(props.workspaceId);
  const agentsMoved = useDismissedNotice("slack.agentsMoved");
  const showAgentsMoved =
    !agentsMoved.dismissed && (agents.agents ?? []).some((agent) => agent.slack.length > 0);
  const transport = useMemo(() => client.connectTransport(), [client]);
  useEffect(() => {
    let live = true;
    setAvailable([]);
    setSharedIds([]);
    setLoadError(null);
    void client
      .listAvailableOpenGeniSlackBots(props.workspaceId)
      .then((result) => {
        if (!live) return;
        setAvailable(result.connections);
        setSharedIds(result.organizationSharedConnectionIds);
      })
      .catch((error) => {
        if (live) setLoadError(userErrorText(error));
      });
    return () => {
      live = false;
    };
  }, [client, props.workspaceId, revision]);
  const bots = openGeniSlackBotConnections([
    ...new Map(
      [...discovery.connections, ...(props.connections ?? []), ...available].map((row) => [
        row.id,
        row,
      ]),
    ).values(),
  ]).filter((row) => row.status !== "revoked");
  const bindings = [...props.bindings, ...discovery.bindings];
  const selected = bots.find((row) => row.id === selectedId);
  const canWrite = hasWorkspacePermission(accessContext, props.workspaceId, "connections:write");
  // Members connect their own Slack accounts; adding the workspace bot is integration administration.
  const canInstallBot = hasWorkspacePermission(
    accessContext,
    props.workspaceId,
    "capabilities:manage",
  );
  // A self-hosted install without a Slack app offers its admins "Create Slack
  // app" instead of an Add that can only say Slack isn't set up.
  const [appSetup, setAppSetup] = useState<OpenGeniSlackAppSetup | null>(null);
  const [appSetupStarted, setAppSetupStarted] = useState(false);
  useEffect(() => {
    setAppSetup(null);
    setAppSetupStarted(false);
    if (!canInstallBot) return;
    let live = true;
    void Promise.resolve()
      .then(() => client.getOpenGeniSlackAppSetup(props.workspaceId))
      .then((result) => {
        if (live && result.open && result.createUrl) setAppSetup(result);
      })
      .catch(() => {
        /* Without it the page keeps the ordinary Add Slack workspace. */
      });
    return () => {
      live = false;
    };
  }, [client, props.workspaceId, canInstallBot]);
  const appSetupNotice = appSetup
    ? slackAppSetupNotice(appSetup.missingSettings, appSetupStarted)
    : null;
  function createSlackApp() {
    if (!appSetup?.createUrl) return;
    window.open(appSetup.createUrl, "_blank", "noopener,noreferrer");
    setAppSetupStarted(true);
  }
  function copySlackAppManifest() {
    if (!appSetup?.manifest) return;
    void copyText(appSetup.manifest).then((copied) => {
      if (!copied) {
        toast.error("Couldn't copy the manifest");
        return;
      }
      toast.success("Manifest copied");
      setAppSetupStarted(true);
    });
  }
  const personal = hostedSlackConnections(props.connections ?? []).filter(
    (row) => row.subjectId === accessContext.subjectId && row.status !== "revoked",
  );
  const selectedPersonal = personal.find((row) => row.id === selectedId);
  const personalCapability = personalSlackCapability(props.items);
  const connectionsLoadFailed = props.connectionsLoadFailed === true;
  const connectionsError =
    loadError ??
    (discovery.failed || connectionsLoadFailed ? "Some connections could not be checked." : null);
  function retryConnections() {
    if (connectionsLoadFailed) void props.refresh();
    discovery.retry();
    setRevision((value) => value + 1);
  }
  async function refresh() {
    await props.refresh();
    discovery.retry();
    setRevision((value) => value + 1);
    props.onRuntimeChanged();
  }
  function connect(providerId: "slack-bot" | "slack-personal", account?: ConnectionMetadata) {
    const workspaceId = account?.workspaceId ?? props.workspaceId;
    setRequest({
      scope: { workspaceId, transport },
      providerId,
      ownership: providerId === "slack-bot" ? "workspace" : "personal",
      displayName: providerId === "slack-bot" ? "Opengeni bot" : "Your Slack account",
      logoUrl: SLACK_LOGO_URL,
      authorizeLabel: "Continue to Slack",
      returnUrl: window.location.href,
      idempotencyKey: crypto.randomUUID(),
      ...(account ? { reconnectAccountId: account.id } : {}),
    });
  }
  if (selected && hasWorkspacePermission(accessContext, selected.workspaceId, "connections:read")) {
    return (
      <SlackBotDetails
        key={selected.id}
        {...props}
        connection={selected}
        bindings={bindings}
        refresh={refresh}
        onBack={() => setSelectedId(null)}
      />
    );
  }
  const workspaceName =
    context.workspaces.find((row) => row.id === props.workspaceId)?.name ?? "this workspace";
  return (
    <>
      {selectedPersonal ? (
        <CapabilityPage
          title={connectionAccountIdentityLabel(selectedPersonal.metadata, "Slack account")}
          mark={<CapabilityMark name="Slack" src={SLACK_LOGO_URL} />}
          onBack={() => setSelectedId(null)}
          backLabel="Slack"
          meta={["Personal account", "Only you"]}
        >
          <DetailSection
            title="Connection"
            description="Reads and sends messages as you."
            action={
              canWrite ? (
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    className="pointer-coarse:min-h-11"
                    onClick={() => connect("slack-personal", selectedPersonal)}
                  >
                    Reconnect
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="pointer-coarse:min-h-11"
                    onClick={() => setRemove(selectedPersonal)}
                  >
                    Remove
                  </Button>
                </div>
              ) : undefined
            }
          >
            <StatusBadge
              variant="dot"
              status={selectedPersonal.status === "active" ? "connected" : "needs_reconnect"}
            />
          </DetailSection>
          {selectedPersonal.status === "active" && personalCapability?.enabled ? (
            <DetailSection title="Approvals" description="Choose which actions run automatically.">
              <ConnectorToolPermissions
                key={`${selectedPersonal.id}:${selectedPersonal.version}`}
                workspaceId={props.workspaceId}
                capabilityId={personalCapability.id}
                connectionId={selectedPersonal.id}
                bare
              />
            </DetailSection>
          ) : null}
        </CapabilityPage>
      ) : (
        <CapabilityPage
          title="Slack"
          mark={<CapabilityMark name="Slack" src={SLACK_LOGO_URL} />}
          onBack={props.onBack}
          backLabel={props.backLabel ?? "Capabilities"}
          meta={["Bots and personal accounts"]}
        >
          {installFailure ? (
            <Notice
              tone="waiting"
              title={installFailure.title}
              action={
                <Button
                  variant="ghost"
                  size="sm"
                  className="pointer-coarse:min-h-11"
                  onClick={() => {
                    setInstallFailure(null);
                    clearSlackInstallResult();
                  }}
                >
                  Dismiss
                </Button>
              }
            >
              {installFailure.description}
            </Notice>
          ) : null}
          {connectionsError ? (
            <Notice
              tone="failed"
              title="Couldn't load all Slack connections"
              action={
                <Button
                  variant="outline"
                  size="sm"
                  className="pointer-coarse:min-h-11"
                  onClick={retryConnections}
                >
                  Retry
                </Button>
              }
            >
              {connectionsError}
            </Notice>
          ) : null}
          <DetailSection
            title="Opengeni bot"
            description="Posts as Opengeni and responds to you in Slack."
            action={
              appSetup ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="pointer-coarse:min-h-11"
                  onClick={createSlackApp}
                >
                  Create Slack app
                </Button>
              ) : canInstallBot ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="pointer-coarse:min-h-11"
                  onClick={() => connect("slack-bot")}
                >
                  Add Slack workspace
                </Button>
              ) : undefined
            }
          >
            {appSetupNotice ? (
              <Notice
                tone={appSetupNotice.tone}
                title={appSetupNotice.title}
                action={
                  <Button
                    variant="ghost"
                    size="sm"
                    className="pointer-coarse:min-h-11"
                    onClick={copySlackAppManifest}
                  >
                    Copy manifest
                  </Button>
                }
              >
                {appSetupNotice.description}
              </Notice>
            ) : null}
            <RowList
              label="Slack bot workspaces"
              flush
              busy={(props.connections === null && !connectionsLoadFailed) || discovery.loading}
            >
              {bots.map((bot) => {
                const metadata = openGeniSlackBotUiMetadata(bot)!;
                const availableHere =
                  bot.workspaceId === props.workspaceId || sharedIds.includes(bot.id);
                const canInspect = hasWorkspacePermission(
                  accessContext,
                  bot.workspaceId,
                  "connections:read",
                );
                return (
                  <ListRow
                    key={bot.id}
                    title={metadata.slackTeamName}
                    description={
                      availableHere
                        ? `Available in ${workspaceName}`
                        : `Not available in ${workspaceName}`
                    }
                    onOpen={canInspect ? () => setSelectedId(bot.id) : undefined}
                    meta={canInspect ? [] : ["Settings managed by your organization admin"]}
                    status={
                      <StatusBadge
                        variant="dot"
                        status={
                          bot.status === "active" &&
                          (!canInspect ||
                            bindings.some(
                              (binding) =>
                                binding.connectionId === bot.id &&
                                binding.state === "active" &&
                                binding.connectionVersion === bot.version,
                            ))
                            ? "connected"
                            : "needs_reconnect"
                        }
                      />
                    }
                  />
                );
              })}
            </RowList>
            {!bots.length && props.connections !== null && !discovery.loading && !appSetupNotice ? (
              <p className="text-sm text-fg-muted">No Slack workspaces connected.</p>
            ) : null}
          </DetailSection>
          {showAgentsMoved ? (
            <Notice
              tone="info"
              className="mb-6"
              onDismiss={agentsMoved.dismiss}
              action={
                <Button
                  size="sm"
                  variant="outline"
                  className="pointer-coarse:min-h-11"
                  onClick={() =>
                    void navigate({
                      to: "/workspaces/$workspaceId/agents",
                      params: { workspaceId: props.workspaceId },
                    })
                  }
                >
                  Open Agents
                </Button>
              }
            >
              {SLACK_AGENTS_MOVED_HERE}
            </Notice>
          ) : null}
          <DetailSection
            title="Your accounts"
            description="Reads and sends messages as you."
            action={
              canWrite ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="pointer-coarse:min-h-11"
                  onClick={() => connect("slack-personal")}
                >
                  Add account
                </Button>
              ) : undefined
            }
          >
            <RowList label="Your Slack accounts" flush>
              {personal.map((account) => (
                <ListRow
                  key={account.id}
                  title={connectionAccountIdentityLabel(account.metadata, "Slack account")}
                  description={
                    account.status === "active"
                      ? "Only you · Connected"
                      : "Only you · Reconnect needed"
                  }
                  onOpen={() => setSelectedId(account.id)}
                />
              ))}
            </RowList>
            {!personal.length && props.connections !== null ? (
              <p className="text-sm text-fg-muted">No personal accounts connected.</p>
            ) : null}
          </DetailSection>
          {bots.some((bot) => bot.workspaceId === props.workspaceId) ? (
            <Disclosure title="Workspace automation" summary={workspaceName}>
              <SlackWorkspaceAutomation
                {...props}
                connections={bots.filter((bot) => bot.workspaceId === props.workspaceId)}
                bindings={bindings}
                refresh={refresh}
              />
            </Disclosure>
          ) : null}
        </CapabilityPage>
      )}
      {request ? (
        <NativeConnectSetup
          request={request}
          transport={transport}
          workspaceId={request.scope.workspaceId}
          onClose={() => setRequest(null)}
          onComplete={(attempt) => {
            setRequest(null);
            void enableNewSlackAccountTools(
              client,
              props.workspaceId,
              personalSlackCapability(props.items),
              attempt,
            )
              .then(refresh)
              .catch((error) =>
                toast.error("Couldn't refresh Slack", { description: userErrorText(error) }),
              );
          }}
        />
      ) : null}
      <ConfirmDialog
        open={remove !== null}
        onOpenChange={(open) => {
          if (!open) setRemove(null);
        }}
        title={`Remove ${remove ? connectionAccountIdentityLabel(remove.metadata, "Slack account") : "Slack account"}?`}
        description="Chats and automations using this account will lose its access. Your other Slack connections stay connected."
        confirmLabel="Remove account"
        onConfirm={async () => {
          if (!remove) return true;
          try {
            await client.deleteConnection(remove.workspaceId, remove.id);
            await refresh();
            setRemove(null);
            return true;
          } catch (error) {
            toast.error("Couldn't remove account", { description: userErrorText(error) });
            return false;
          }
        }}
      />
    </>
  );
}

function SlackBotDetails(props: {
  workspaceId: string;
  connection: ConnectionMetadata;
  bindings: SlackInstallationBinding[];
  items: CapabilityCatalogItem[];
  refresh: () => Promise<void>;
  onRuntimeChanged: () => void;
  onBack: () => void;
}) {
  const [channelsOpen, setChannelsOpen] = useState(false);
  const { accessContext } = useAppContext();
  const adapter = useSlackIntegration({
    workspaceId: props.connection.workspaceId,
    items: props.items,
    connections: [props.connection],
    connectionsLoaded: true,
    slackInstallationBindings: props.bindings.filter(
      (row) => row.connectionId === props.connection.id,
    ),
    selectedBotConnectionId: props.connection.id,
    sheetOpen: true,
    refresh: props.refresh,
    onRuntimeChanged: props.onRuntimeChanged,
  });
  const model = {
    ...adapter.model,
    name: openGeniSlackBotUiMetadata(props.connection)!.slackTeamName,
    outcomes: undefined,
    access: undefined,
    options: adapter.model.options.filter((option) => option.id === "slack-knowledge-destination"),
    presentation: adapter.model.presentation
      ? {
          ...adapter.model.presentation,
          summary: {
            ...adapter.model.presentation.summary,
            description: "Opengeni bot · Messages are sent as Opengeni.",
          },
          routing: adapter.model.presentation.routing
            ? {
                ...adapter.model.presentation.routing,
                description: "Choose where work starts when someone messages the bot in a channel.",
                action: adapter.model.presentation.routing.action
                  ? { label: "Channels", onClick: () => setChannelsOpen(true) }
                  : undefined,
              }
            : undefined,
        }
      : undefined,
  };
  if (channelsOpen)
    return (
      <SlackChannelRoutingDialogBody
        pageMode
        workspaceId={props.connection.workspaceId}
        connectionId={props.connection.id}
        canManage={hasWorkspacePermission(
          accessContext,
          props.connection.workspaceId,
          "capabilities:manage",
        )}
        onClose={() => setChannelsOpen(false)}
        onSaved={() => void props.refresh()}
      />
    );
  return (
    <>
      <IntegrationPage model={model} onBack={props.onBack} backLabel="Slack" compactSettings>
        <SlackBotAccessSection connection={props.connection} onSaved={props.refresh} />
        <SlackAgentUpdatesSection connection={props.connection} />
      </IntegrationPage>
      {adapter.dialogs}
    </>
  );
}

/** Workspace-wide behavior is deliberately outside any selected bot page. */
function SlackWorkspaceAutomation(props: {
  workspaceId: string;
  connections: ConnectionMetadata[];
  bindings: SlackInstallationBinding[];
  items: CapabilityCatalogItem[];
  refresh: () => Promise<void>;
  onRuntimeChanged: () => void;
}) {
  const { workspaces } = useAppContext();
  const workspace = workspaces.find((row) => row.id === props.workspaceId);
  const adapter = useSlackIntegration({
    workspaceId: props.workspaceId,
    items: props.items,
    connections: props.connections,
    connectionsLoaded: true,
    slackInstallationBindings: props.bindings,
    sheetOpen: true,
    refresh: props.refresh,
    onRuntimeChanged: props.onRuntimeChanged,
  });
  const options = adapter.model.options.filter((option) =>
    [
      "slack-reaction",
      "slack-child-requires-action-notice",
      "slack-goal-paused-notice",
      "slack-publication",
    ].includes(option.id),
  );
  return (
    <div className="space-y-4">
      <p className="text-sm text-fg-muted">
        Settings for the {workspace?.name ?? "current"} Opengeni workspace. Reaction settings apply
        to all bots installed here.
      </p>
      {options.map((option) => (
        <OptionRow key={option.id} option={option} />
      ))}
      {adapter.dialogs}
    </div>
  );
}
