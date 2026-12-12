// Agents UI in a browser: the production pages, chip and header with an
// in-memory client. `?view=` picks the screen; nothing reaches a server.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { Agent, AgentChat, Session } from "@opengeni/sdk";
import { ChatComposer } from "@opengeni/react";
import { TooltipProvider } from "@opengeni/react/ui/tooltip";
import type { AppContextValue } from "@opengeni/react/app/app-context";
import { ComposerAgentChip } from "@opengeni/react/app/components/agents/composer-agent-chip";
import {
  SessionSetupStrip,
  visibilitySetupIcon,
  type SessionSetupSetting,
} from "@opengeni/react/app/components/session/new-session-setup-strip";
import {
  VisibilityMenuBody,
  visibilitySummary,
} from "@opengeni/react/app/components/session/new-session-settings-menu";
import { SessionHeader } from "@opengeni/react/app/components/rail/session-header";
import { AGENT_ONLY_ME_CHAT, useComposerAgent } from "@opengeni/react/app/lib/composer-agent";
import {
  AgentsTestHost,
  WORKSPACE_ID,
  appContext,
  fakeAgentsClient,
  makeAgent,
  summary,
} from "../../../packages/react/test/agents-test-kit";
import { getNewSessionSendBlocker } from "@opengeni/react/app/lib/composer-send-blocking";
import { emptyAttachments, idleComposer } from "../src/dev/composer-chrome-fixtures";
import { AgentRoute, AgentSettingsRoute, AgentsRoute, NewAgentRoute } from "../src/routes/agents";
import triageTemplate from "../../../packages/core/src/agent-templates/triage.agent.json";
import bugFixerTemplate from "../../../packages/core/src/agent-templates/bug-fixer.agent.json";
import prReviewerTemplate from "../../../packages/core/src/agent-templates/pr-reviewer.agent.json";
import cveScannerTemplate from "../../../packages/core/src/agent-templates/cve-scanner.agent.json";
import incidentResponderTemplate from "../../../packages/core/src/agent-templates/incident-responder.agent.json";
import dependencyUpdaterTemplate from "../../../packages/core/src/agent-templates/dependency-updater.agent.json";
import "../src/styles.css";

const params = new URLSearchParams(location.search);
const view = params.get("view") ?? "agents";
// `&template=<key>`: the agent-template view shows that ready-made agent just added.
const addedTemplateKey = params.get("template") ?? "cve-scanner";
// `&private=off`: a workspace where Only me chats aren't available.
const privateChats = params.get("private") !== "off";
const SLACK_CONNECTION = "55555555-5555-4555-8555-555555555555";
const SECOND_CONNECTION = "66666666-6666-4666-8666-666666666666";
const SESSION_ID = "77777777-7777-4777-8777-777777777777";

const releases = makeAgent({
  id: "aaaaaaaa-0000-4000-8000-000000000001",
  name: "Release manager",
  description: "Plans and checks our weekly releases",
  avatar: { kind: "emoji", emoji: "🚀", hue: 210 },
  origin: "slack_agent",
  instructions:
    "You run our weekly release. Check the changelog, open PRs labelled release, and the staging dashboards. Post a short go/no-go summary with links. Never deploy yourself.",
  memory: { enabled: true, collectionId: "c1", scope: "workspace", reviewFirst: false },
  slack: [
    {
      connectionId: SLACK_CONNECTION,
      slackTeamId: "T01",
      slackTeamName: "Acme",
      handle: "releases",
      open: false,
      enabledBySubjectId: "user-me",
      version: 1,
      createdAt: "2026-10-01T09:00:00.000Z",
      updatedAt: "2026-10-01T09:00:00.000Z",
    },
  ],
});
const onboarding = makeAgent({
  id: "aaaaaaaa-0000-4000-8000-000000000002",
  name: "Onboarding buddy",
  description: "Sets up a new teammate's tools and answers first-week questions",
  avatar: { kind: "icon", icon: "bot", hue: 140 },
  origin: "bot_template",
  instructions:
    "Help new teammates get set up. Be patient and concrete.\n\nSet me up: install the onboarding Skills, connect GitHub and Linear, and ask which team I'm joining.",
});
const notes = makeAgent({
  id: "aaaaaaaa-0000-4000-8000-000000000003",
  name: "Meeting notes",
  description: "Turns my call transcripts into decisions and follow-ups",
  avatar: null,
  visibility: "private",
  ownerSubjectId: "user-me",
  instructions: "Summarise transcripts into decisions, owners and dates.",
});
const duplicate = makeAgent({
  id: "aaaaaaaa-0000-4000-8000-000000000004",
  name: "Release Manager",
  description: "Old template for release checklists",
  avatar: { kind: "letters", letters: "RM", hue: 20 },
  origin: "bot_template",
  createdBySubjectId: "user-kari",
  viewer: { canEdit: false, canManageSlack: false, canOpenInSlack: false },
});
// Added from the "Add an agent" gallery: its suggested triggers, Can use and Memory.
const triage = makeAgent({
  id: "aaaaaaaa-0000-4000-8000-000000000005",
  name: "Triage",
  description: triageTemplate.description,
  avatar: { kind: "icon", icon: "bot", hue: 30 },
  instructions: triageTemplate.instructions,
  templateKey: "triage",
  memory: { enabled: true, collectionId: "c5", scope: "workspace", reviewFirst: false },
  toolPermissions: [
    { connector: "github.com", tool: "merge_pull_request", permission: "block" },
    { connector: "gmail.com", tool: "*", permission: "ask" },
  ],
  skills: [{ name: "incident-runbook" }],
});
const TEMPLATES = [
  triageTemplate,
  bugFixerTemplate,
  prReviewerTemplate,
  cveScannerTemplate,
  incidentResponderTemplate,
  dependencyUpdaterTemplate,
];
// Every shared agent is in each linked Slack workspace, as in production.
for (const agent of [onboarding, duplicate, triage]) {
  agent.slack = [{ ...releases.slack[0]!, handle: agent.name.toLowerCase().replaceAll(" ", "-") }];
}
const addedTemplate = TEMPLATES.find((template) => template.key === addedTemplateKey)!;
// A ready-made agent just added from the gallery (only on the agent-template view).
const added = makeAgent({
  id: "aaaaaaaa-0000-4000-8000-000000000006",
  name: addedTemplate.name,
  description: addedTemplate.description,
  avatar: addedTemplate.avatar as Agent["avatar"],
  instructions: addedTemplate.instructions,
  templateKey: addedTemplate.key,
  memory: { enabled: true, collectionId: null, scope: "workspace", reviewFirst: false },
  toolPermissions: addedTemplate.toolPermissions as Agent["toolPermissions"],
});
const agents: Agent[] = [
  releases,
  onboarding,
  notes,
  duplicate,
  triage,
  ...(view === "agent-template" ? [added] : []),
];
const TRIAGE_TRIGGER = {
  id: "eeeeeeee-0000-4000-8000-000000000001",
  name: "Triage: When a GitHub issue opens",
  status: "active",
  schedule: { type: "manual" },
  events: {
    once: false,
    triggers: [
      {
        sourceId: "ffffffff-0000-4000-8000-000000000001",
        eventTypes: ["issues.opened"],
        conditions: [],
      },
    ],
  },
  agentConfig: { agentId: triage.id },
};
const capability = (id: string, name: string, domain: string) => ({
  id,
  name,
  kind: "mcp",
  source: "integration",
  enabled: true,
  providerDomain: domain,
  connectionRef: { providerDomain: domain },
  tools: [{ kind: "mcp", id }],
});

const chats: AgentChat[] = [
  {
    sessionId: "88888888-8888-4888-8888-000000000001",
    title: "Release 2026.44 go/no-go",
    visibility: "workspace",
    createdBySubjectId: "user-kari",
    source: "slack",
    slack: {
      connectionId: SLACK_CONNECTION,
      channelId: "C01",
      threadTs: "1.1",
      initiatingSlackUserId: "U01",
    },
    createdAt: "2026-10-30T09:00:00.000Z",
    updatedAt: "2026-10-30T10:00:00.000Z",
  },
  {
    sessionId: "88888888-8888-4888-8888-000000000002",
    title: "Draft the changelog for 2026.45",
    visibility: "workspace",
    createdBySubjectId: "user-me",
    source: "app",
    slack: null,
    createdAt: "2026-10-29T09:00:00.000Z",
    updatedAt: "2026-10-29T11:00:00.000Z",
  },
];

const client = fakeAgentsClient(agents, {
  chats,
  slack: {
    routingEnabled: true,
    installs: [
      {
        connectionId: SLACK_CONNECTION,
        slackTeamId: "T01",
        slackTeamName: "Acme",
        availability: releases.slack[0]!,
        unavailable: null,
      },
      {
        connectionId: SECOND_CONNECTION,
        slackTeamId: "T02",
        slackTeamName: "Acme Support",
        // A shared agent is in every linked Slack workspace.
        availability: {
          ...releases.slack[0]!,
          connectionId: SECOND_CONNECTION,
          slackTeamId: "T02",
          slackTeamName: "Acme Support",
        },
        unavailable: null,
      },
    ],
  },
  session: {
    title: "Weekly metrics review",
    description: "Pulls the weekly KPIs and flags anything unusual",
    avatar: { kind: "emoji", emoji: "📈", hue: 280 },
    instructions:
      "Pull the weekly KPIs from the metrics dashboards every Monday. Flag anything more than 10% off last week, with a link.",
    visibility: "workspace",
  },
  yours: (agent) => agent.createdBySubjectId === "user-me",
  canCreatePrivate: privateChats,
  templates: TEMPLATES,
  tasks: [TRIAGE_TRIGGER],
  capabilities: [
    capability("github", "GitHub", "github.com"),
    capability("gmail", "Gmail", "gmail.com"),
    capability("linear", "Linear", "linear.app"),
  ],
  connectorTools: { gmail: ["list_messages", "read_message", "send_email"] },
  memoryEntries: [
    {
      id: "m1",
      version: 2,
      revision: {
        title: "Duplicates of the login timeout",
        preview: "Reports mentioning 'session expired' after 5 minutes are the same bug as #412.",
      },
    },
    {
      id: "m2",
      version: 1,
      revision: {
        title: "Who owns billing issues",
        preview: "Billing and invoices go to the payments team; label them payments.",
      },
    },
  ],
  skills: ["incident-runbook", "release-notes"],
  eventSources: [{ id: "ffffffff-0000-4000-8000-000000000001", name: "acme/web on GitHub" }],
});
// Every shared agent is in Slack on its own; an Only me agent stays in the
// app. Meeting notes has only its owner's chat.
const listInstalls = client.listAgentSlackInstalls.bind(client);
client.listAgentSlackInstalls = async (workspaceId: string, id: string) => {
  const response = await listInstalls(workspaceId, id);
  const agent = agents.find((candidate) => candidate.id === id);
  return agent?.visibility !== "private"
    ? response
    : {
        ...response,
        installs: response.installs.map((install) => ({
          ...install,
          availability: null,
          unavailable: "agent_slack_requires_workspace_visibility" as const,
        })),
      };
};
const listChats = client.listAgentChats.bind(client);
client.listAgentChats = async (workspaceId: string, id: string, request) => {
  const response = await listChats(workspaceId, id, request);
  return id === releases.id
    ? response
    : { ...response, chats: response.chats.filter((chat) => chat.source === "app") };
};
// What the workspace's GitHub shares with Opengeni: an agent's Repositories choose from these.
const GITHUB_REPOS = ["acme/api", "acme/web", "acme/infra", "acme/docs"].map((fullName, index) => ({
  id: index + 1,
  installationId: 1,
  fullName,
  cloneUrl: `https://github.com/${fullName}.git`,
  defaultBranch: "main",
}));

const context: AppContextValue = appContext(client, {
  workspaces: [{ id: WORKSPACE_ID, name: "Platform", kind: "shared", accountId: "account-1" }],
  githubCatalogReady: true,
  githubRepos: GITHUB_REPOS,
});

const session = {
  id: SESSION_ID,
  workspaceId: WORKSPACE_ID,
  initialMessage: "Is 2026.44 ready to ship?",
  title: "Is 2026.44 ready to ship?",
  titleSource: "auto",
  parentSessionId: null,
  model: "codex/gpt-5.6-sol",
  reasoningEffort: "high",
  latencyMode: "standard",
  metadata: {},
  status: "idle",
  pinned: false,
  effectiveControl: {
    state: "active",
    directState: "active",
    primaryBlocker: null,
    additionalBlockerCount: 0,
  },
} as unknown as Session;

function Header({ agentChat }: { agentChat: boolean }) {
  const patch = agentChat
    ? {
        agentId: releases.id,
        metadata: { slackAgent: { id: releases.id, name: releases.name } },
        createdBy: { kind: "subject", subjectId: "user-kari", label: "Kari" },
      }
    : {
        title: "Weekly metrics review",
        avatar: { kind: "emoji", emoji: "📈", hue: 280 },
        agentId: null,
      };
  return (
    <div className="border-b border-border">
      <SessionHeader
        session={{ ...session, ...patch } as Session}
        ancestors={[]}
        connectionState="live"
        status="idle"
        keyAuthRequired={false}
        onForgetAccessKey={() => undefined}
        inspectorOpen={false}
        onRename={async () => null}
        onPin={async () => null}
        onMakeAgent={() => undefined}
      />
    </div>
  );
}

/**
 * The new-chat composer's agent part, wired as the new-chat page wires it:
 * the same hooks for loading the agent and who can see the chat.
 * `data-draft-text` is what the saved draft would keep.
 */
function Composer({ initialAgentId }: { initialAgentId?: string | undefined }) {
  const [agentId, setAgentId] = useState<string | undefined>(initialAgentId);
  const [message, setMessage] = useState("");
  const [visibility, setVisibility] = useState<"private" | "workspace">("workspace");
  const composerAgent = useComposerAgent({
    workspaceId: WORKSPACE_ID,
    agentId,
    canCreatePrivateChat: privateChats,
    visibility,
    setVisibility,
  });
  // The new-chat page's Send guard, with everything but the agent ready.
  const sendBlocker = getNewSessionSendBlocker({
    created: false,
    draftLoading: false,
    catalogLoading: false,
    catalogFailed: false,
    replacingModel: false,
    policyValid: true,
    anyModelSelectable: true,
    selectedModelNotConnected: false,
    selectedModelSelectable: true,
    privateSessionUnavailable: false,
    toolsLoading: false,
    accountsLoading: false,
    accountsFailed: false,
    accountChoice: false,
    resourcesLoading: false,
    resourcesResolved: true,
    uploadPending: false,
    computeLoading: false,
    computeReady: true,
    agentLoading: composerAgent.loading,
    agentBlocked: composerAgent.blocker !== null,
  });
  const canSend = message.trim().length > 0 && sendBlocker === null;
  const visibilitySetting: SessionSetupSetting | null = privateChats
    ? {
        label: "Visibility",
        summary: visibilitySummary(visibility),
        icon: visibilitySetupIcon(visibility),
        disabled: false,
        renderMenu: (close) => (
          <VisibilityMenuBody
            value={visibility}
            disabled={false}
            workspaceUnavailable={composerAgent.onlyMe ? AGENT_ONLY_ME_CHAT : null}
            onChange={(next) => {
              composerAgent.visibilityChosen();
              setVisibility(next);
              close();
            }}
          />
        ),
      }
    : null;
  return (
    <main
      className="mx-auto w-full max-w-3xl px-4 pt-16"
      data-draft-text={message}
      data-can-send={String(canSend)}
    >
      <h1 className="mb-6 text-center text-2xl font-semibold tracking-tight">
        What should we work on?
      </h1>
      <ChatComposer
        composer={idleComposer({
          value: message,
          setValue: setMessage,
          hasDraftContent: () => message.length > 0,
          canSend,
        })}
        attachments={emptyAttachments()}
        header={
          <SessionSetupStrip
            disabled={false}
            agent={
              <ComposerAgentChip
                workspaceId={WORKSPACE_ID}
                agents={agents.map(summary)}
                selection={composerAgent.selection}
                disabled={false}
                onlyMeUnavailable={!privateChats}
                onSelect={(id) => setAgentId(id ?? undefined)}
                onBrowse={() => undefined}
              />
            }
            agentError={composerAgent.blocker}
            project={null}
            runsOn={null}
            visibility={visibilitySetting}
          />
        }
      />
    </main>
  );
}

function Screen() {
  switch (view) {
    case "agent":
      return <AgentRoute workspaceId={WORKSPACE_ID} agentId={releases.id} />;
    case "agent-setup":
      return <AgentRoute workspaceId={WORKSPACE_ID} agentId={triage.id} />;
    case "agent-template":
      return <AgentRoute workspaceId={WORKSPACE_ID} agentId={added.id} />;
    case "agent-private":
      return <AgentRoute workspaceId={WORKSPACE_ID} agentId={notes.id} />;
    // Slack lives in an agent's Settings.
    case "agent-settings":
      return <AgentSettingsRoute workspaceId={WORKSPACE_ID} agentId={releases.id} />;
    case "agent-private-settings":
      return <AgentSettingsRoute workspaceId={WORKSPACE_ID} agentId={notes.id} />;
    case "make-agent":
      return <NewAgentRoute workspaceId={WORKSPACE_ID} sourceSessionId={SESSION_ID} />;
    case "new-agent":
      return <NewAgentRoute workspaceId={WORKSPACE_ID} />;
    case "composer":
      return <Composer initialAgentId={onboarding.id} />;
    case "composer-only-me":
      return <Composer initialAgentId={notes.id} />;
    case "header":
      return <Header agentChat />;
    case "header-menu":
      return <Header agentChat={false} />;
    default:
      return <AgentsRoute workspaceId={WORKSPACE_ID} />;
  }
}

createRoot(document.getElementById("root")!).render(
  <TooltipProvider>
    <AgentsTestHost context={context}>
      <div className="flex min-h-dvh min-w-0 flex-col bg-bg text-fg">
        <Screen />
      </div>
    </AgentsTestHost>
  </TooltipProvider>,
);
