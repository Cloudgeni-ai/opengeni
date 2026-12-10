// DEV-only preview of the proposed Home (new chat) and composer, built from
// the production components with sample data: NewChatLayout, ChatComposer,
// the "+" menu, the setup row, the model picker, the privacy button and the
// voice button. Nothing is sent.
// Open: http://127.0.0.1:3000/dev/home-composer?state=empty&theme=dark
//   state = empty | typing | long | plus | repos | connectors | search | runs-on | more
//           | capabilities | secrets | usage-limit | settings | privacy | voice | running | chat
//           | chat-typing | running-typing | voice-tip | voice-more | voice-model
//   theme = dark | light
// The message box grows to 9 lines on desktop and 5 on a phone (the token's media query).
import { ChatComposer, MessageTimeline, type ComposerState } from "@opengeni/react";
import { NewChatLayout } from "@opengeni/react/app/components/new-chat-layout";
import { AppContext, useAppContext, type AppContextValue } from "@opengeni/react/app/app-context";
import { ComposerMobilePlus } from "@opengeni/react/app/components/composer-mobile-plus";
import type { Panel } from "@opengeni/react/app/components/composer-mobile-plus-panel";
import { RepositoryContextMenuBody } from "@opengeni/react/app/components/repository-picker";
import {
  SessionSecretsMenuBody,
  sessionSecretsSummary,
} from "@opengeni/react/app/components/secrets/session-secrets-panel";
import {
  RunsOnMenuBody,
  UsageLimitMenuBody,
  runsOnSummary,
  type RunsOnChoices,
} from "@opengeni/react/app/components/session/new-session-settings-menu";
import { SessionTenancyControl } from "@opengeni/react/app/components/session/session-tenancy-control";
import {
  capabilityAvailability,
  draftFromRequest,
  type AgentCapabilityDraft,
} from "@opengeni/react/app/lib/agent-capabilities";
import { emptySessionDraft } from "@opengeni/react/app/lib/session-create";
import { sessionTenancyOperationController } from "@opengeni/react/app/lib/session-tenancy-operation-controller";
import {
  NO_SESSION_USAGE_LIMIT,
  sessionUsageLimitDraftSummary,
  type SessionUsageLimitDraft,
} from "@opengeni/react/app/lib/session-usage-limit";
import { StatusDot } from "@opengeni/react/ui/status-dot";
import { ModelPicker } from "@opengeni/react/app/components/pickers";
import { ComposerPrivacyButton } from "@opengeni/react/app/components/session/composer-privacy-button";
import { SessionSetupStrip } from "@opengeni/react/app/components/session/new-session-setup-strip";
import {
  groupRepositories,
  type IntelligenceEffort,
  type McpServerOption,
} from "@opengeni/react/app/lib/session-tools";
import {
  RealtimeVoiceControl,
  RealtimeVoiceModelPanel,
  type RealtimeModelOption,
} from "@opengeni/react/realtime";
import { labScenarios } from "@opengeni/react/testing";
import type {
  AgentLearningOverrides,
  ClientVoiceInputConfig,
  GitHubRepository,
  VaultPolicy,
} from "@opengeni/sdk";
import { useEffect, useMemo, useState } from "react";

import {
  galleryFirstPartyTools,
  galleryModelRows,
  gallerySession,
  galleryToolSelection,
  GALLERY_WORKSPACE_ID,
  idleComposer,
} from "@/dev/composer-chrome-fixtures";
import { previewAttachments, usePreviewTheme } from "@/routes/composer-stack/preview-fixtures";
import driveLogo from "@/assets/integration-logos/google-drive.png";
import slackLogo from "@/assets/integration-logos/slack.png";

import linearLogo from "../../../../../data/catalog/logos/linear-app-4b4a9f349c60.png";
import notionLogo from "../../../../../data/catalog/logos/notion-com-3b56ae2f8166.png";
import posthogLogo from "../../../../../data/catalog/logos/posthog-com-bc08ccdbe582.jpg";
import sentryLogo from "../../../../../data/catalog/logos/sentry-io-2bcd2164011c.svg";

const STATES = [
  "empty",
  "typing",
  "long",
  "plus",
  "repos",
  "connectors",
  "search",
  "runs-on",
  "more",
  "capabilities",
  "secrets",
  "usage-limit",
  "settings",
  "privacy",
  "voice",
  "running",
  "chat",
  "chat-typing",
  "running-typing",
  "voice-tip",
  "voice-more",
  "voice-model",
] as const;
type HomePreviewState = (typeof STATES)[number];

/** Which "+" level each menu state opens. */
const PLUS_PANEL: Partial<Record<HomePreviewState, Panel>> = {
  plus: "root",
  repos: "repos",
  connectors: "tools",
  search: "tools",
  "runs-on": "runs-on",
  more: "more",
  capabilities: "capabilities",
  secrets: "secrets",
  "usage-limit": "usage-limit",
  settings: "settings",
  "voice-more": "more",
  "voice-model": "voice",
};

const ONE_LINE = "Summarize what changed in the billing service this week";
const LONG_TEXT = [
  "Look at the checkout flow in the web app and tell me where people drop off.",
  "Use the last four weeks of product analytics, split by phone and desktop.",
  "Compare it with the four weeks before the pricing change on 14 November.",
  "For each step, give the share of people who continue and the biggest change.",
  "Then suggest three fixes, starting with the one that affects the most people.",
  "Keep it short: one table and a few sentences, no charts.",
  "If the data is missing for a step, say so instead of guessing.",
  "Mark which numbers come from the analytics and which are estimates.",
  "Leave out sessions from our own team and from test accounts.",
  "Use the Oslo time zone for every date.",
  "Link the dashboards you used at the end.",
].join("\n");

const CONNECTORS: McpServerOption[] = [
  { id: "github", name: "GitHub", logoSrc: "/capability-logos/github.svg" },
  { id: "linear", name: "Linear", logoSrc: linearLogo },
  { id: "slack", name: "Slack", logoSrc: slackLogo },
  { id: "gmail", name: "Gmail", logoSrc: "/capability-logos/gmail.ico" },
  { id: "google-drive", name: "Google Drive", logoSrc: driveLogo },
  { id: "notion", name: "Notion", logoSrc: notionLogo },
  { id: "posthog", name: "PostHog", logoSrc: posthogLogo },
  { id: "sentry", name: "Sentry", logoSrc: sentryLogo, connectionStatus: "connect" },
];

const REPOSITORIES: GitHubRepository[] = ["web-app", "billing-service", "mobile", "infra"].map(
  (name, index) => ({
    id: 100 + index,
    installationId: 1,
    fullName: `acme/${name}`,
    name,
    private: true,
    htmlUrl: `https://github.com/acme/${name}`,
    cloneUrl: `https://github.com/acme/${name}.git`,
    defaultBranch: "main",
    accountLogin: "acme",
    accountType: "Organization",
  }),
);

const MACHINES = [
  {
    sandboxId: "sandbox-mac",
    name: "Bendik's MacBook",
    state: "online",
    os: "macos",
    arch: "arm64",
  },
  { sandboxId: "sandbox-build", name: "build-01", state: "online", os: "linux", arch: "x86_64" },
] as never[];
const RIGS = [
  { id: "rig-node", name: "Node 22", scope: "workspace" },
  { id: "rig-python", name: "Python 3.13", scope: "workspace" },
] as never[];

const VAULTS = [
  { id: "vault-shared", name: "Shared", selected: true, selectable: true },
  { id: "vault-mine", name: "Personal", selected: true, selectable: true },
  { id: "vault-ops", name: "Operations", selected: false, selectable: true },
] as never[];

/** Sample rows in Home's Recent sessions markup (RecentSessionRow: status, title, model, time). */
const SAMPLE_CHATS = [
  ["Fix checkout tests after currency change", "Opus 5.5 · acme/web-app", "2m", "running"],
  ["Weekly product analytics summary", "Opus 5.5", "1h", "idle"],
  ["Draft reply to Nordic Bank security review", "GPT-6", "3h", "idle"],
  ["Plan the onboarding email sequence", "Opus 5.5", "Yesterday", "waiting"],
  ["Compare voice models for support calls", "Sonnet 5", "Yesterday", "idle"],
  ["Clean up staging test accounts", "Opus 5.5 · acme/infra", "Mon", "idle"],
] as const;

function SampleChats() {
  return (
    <section>
      <h2 className="mb-1.5 px-0.5 text-2xs font-semibold uppercase tracking-wider text-fg">
        Recent sessions
      </h2>
      <ul className="flex min-w-0 flex-col divide-y divide-border/60">
        {SAMPLE_CHATS.map(([title, meta, time, status]) => (
          <li key={title} className="min-w-0">
            <a
              href="#chat"
              className="group flex items-center gap-3 rounded-md px-1 py-2.5 transition-colors hover:bg-hover"
            >
              <StatusDot
                tone={status === "running" ? "running" : status === "waiting" ? "waiting" : "idle"}
                pulse={status === "running"}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-fg">{title}</span>
                <span className="mt-0.5 block truncate text-2xs text-fg-subtle">{meta}</span>
              </span>
              <span className="shrink-0 text-2xs tabular-nums text-fg-subtle">{time}</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

const VOICE_MODELS: RealtimeModelOption[] = [
  {
    id: "workspace-elevenlabs/eleven_realtime_v1_max",
    label: "Eleven Realtime v1 max",
    provider: "Your ElevenLabs",
    description: "Reasons before replying; best at hard questions",
    available: true,
    unavailableReason: null,
    recommended: true,
  } as RealtimeModelOption,
  {
    id: "workspace-elevenlabs/eleven_realtime_v1_mini",
    label: "Eleven Realtime v1 mini",
    provider: "Your ElevenLabs",
    description: "Lowest latency and cost",
    available: true,
    unavailableReason: null,
    recommended: false,
  } as RealtimeModelOption,
];

const VOICE_CAPABILITY: ClientVoiceInputConfig = {
  available: true,
  maxDurationSeconds: 60,
  maxSizeBytes: 25 * 1024 * 1024,
  acceptedMimeTypes: ["audio/webm"],
};

const fixtureClient = {
  async transcribeAudio(): Promise<{ text: string; languages: string[] }> {
    return { text: "", languages: [] };
  },
};

function previewState(): HomePreviewState {
  const value = new URLSearchParams(window.location.search).get("state");
  return (STATES as readonly string[]).includes(value ?? "")
    ? (value as HomePreviewState)
    : "empty";
}

/** A stand-in client for the few drill-ins that read settings (Chat settings). */
function previewContext(): AppContextValue {
  const client = new Proxy(
    {
      getAgentLearningSettings: async () => ({
        ownerKey: "preview",
        contextKey: "preview",
        version: 1,
        settings: {},
      }),
    } as Record<string, unknown>,
    {
      get: (target, key) =>
        typeof key === "string" && !(key in target) ? async () => ({}) : target[key as string],
    },
  );
  return {
    client,
    authSession: null,
    clientConfig: {},
    workspaces: [],
    accessContext: { subjectId: "user:preview", accountGrants: [], workspaceGrants: [] },
  } as unknown as AppContextValue;
}

export function HomeComposerPreviewRoute() {
  const context = useMemo(previewContext, []);
  return (
    <AppContext.Provider value={context}>
      <HomeComposerPreview />
    </AppContext.Provider>
  );
}

function HomeComposerPreview() {
  usePreviewTheme();
  const appClient = useAppContext().client;
  const state = previewState();
  const running = state === "running" || state === "running-typing";
  const inChat = running || state === "chat" || state === "chat-typing";
  // The scenarios moved to now, so their clocks read a couple of minutes.
  const chatEvents = useMemo(() => {
    const events = labScenarios().find(
      (entry) => entry.id === (running ? "working" : "answer"),
    )!.events;
    const started = events.find((event) => event.type === "turn.started") ?? events[0]!;
    const shift = Date.now() - 134_000 - Date.parse(started.occurredAt);
    return events.map((event) => ({
      ...event,
      occurredAt: new Date(Date.parse(event.occurredAt) + shift).toISOString(),
    }));
  }, [running]);
  const [value, setValue] = useState(
    state === "typing"
      ? ONE_LINE
      : state === "chat-typing" || state === "running-typing"
        ? "Also add the numbers for Sweden"
        : state === "long"
          ? LONG_TEXT
          : "",
  );
  const composer = useMemo<ComposerState>(
    () =>
      idleComposer({
        value,
        setValue,
        canSend: value.trim().length > 0,
        hasDraftContent: () => value.length > 0,
        working: running,
      }),
    [running, value],
  );
  const attachments = useMemo(() => previewAttachments(false), []);
  const [visibility, setVisibility] = useState<"private" | "workspace">("workspace");
  const [project, setProject] = useState<string | null>(null);
  const [model, setModel] = useState("opper/aws/claude-opus-5-5");
  const [effort, setEffort] = useState<IntelligenceEffort>("high");
  const [toolSelection, setToolSelection] = useState(() => ({
    ...galleryToolSelection,
    mcpServerIds: new Set(
      CONNECTORS.filter((server) => server.id !== "sentry" && server.id !== "notion").map(
        (server) => server.id,
      ),
    ),
  }));
  const [connectorsCustomizing, setConnectorsCustomizing] = useState(false);
  const [capabilities, setCapabilities] = useState<AgentCapabilityDraft | null>(null);
  const workspaceCapabilities = useMemo(() => draftFromRequest(undefined), []);
  const availability = useMemo(() => capabilityAvailability(null), []);
  const [sessionDraft, setSessionDraft] = useState(() => emptySessionDraft());
  const [selectedRepoIds, setSelectedRepoIds] = useState(() => new Set<number>([100]));
  const [vaultPolicy, setVaultPolicy] = useState<VaultPolicy>({ mode: "all" });
  const [usageLimit, setUsageLimit] = useState<SessionUsageLimitDraft>(NO_SESSION_USAGE_LIMIT);
  const [learning, setLearning] = useState<AgentLearningOverrides>({});
  const [voiceModel, setVoiceModel] = useState<string>(VOICE_MODELS[0]!.id);
  const plusPanel = PLUS_PANEL[state] ?? null;
  const runsOnChoices = {
    draft: sessionDraft,
    machines: MACHINES,
    rigs: RIGS,
    workspaceDefaultRigId: "rig-node",
    selfhostedPrimary: false,
    fleetLoadFailed: false,
    selectedChannelId: project,
    selectionHistory: { projects: [] },
  } as RunsOnChoices;

  // The voice state opens the voice menu the way a person does: right-click
  // (or a long press) on the voice button. The tip state hovers it.
  useEffect(() => {
    if (state !== "voice" && state !== "voice-tip") return;
    const timer = window.setTimeout(() => {
      const button = document.querySelector<HTMLElement>('[data-testid="realtime-primary-action"]');
      if (state === "voice-tip") {
        button?.focus();
        return;
      }
      button?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    }, 600);
    return () => window.clearTimeout(timer);
  }, [state]);

  const voice = (
    <RealtimeVoiceControl
      snapshot={IDLE_VOICE}
      canStart
      modelAvailable
      menuSide="top"
      modelMenu="context"
      primary={inChat ? "when-empty" : true}
      selectedModel={VOICE_MODELS.find((entry) => entry.id === voiceModel)}
      models={VOICE_MODELS}
      onSelectModel={setVoiceModel}
      onStart={async () => {}}
      onStop={async () => {}}
      onRetry={async () => {}}
      onRetryAudibleOutput={async () => {}}
      onSetInputMuted={() => {}}
      onSetOutputMuted={() => {}}
    />
  );

  const capabilityDraft = capabilities ?? workspaceCapabilities;
  const plus = (
    <ComposerMobilePlus
      fileUploadsEnabled
      servers={CONNECTORS}
      firstPartyTools={galleryFirstPartyTools}
      selection={toolSelection}
      onToolSelectionChange={setToolSelection}
      connectorCustomizing={connectorsCustomizing}
      onConnectorCustomizingChange={setConnectorsCustomizing}
      onManageConnectors={() => {}}
      menuSide="top"
      repositories={{
        selectedCount: selectedRepoIds.size,
        panel: (
          <RepositoryContextMenuBody
            setupMode="platform"
            configured
            status="bound"
            installUrl={null}
            linkUrl={null}
            installations={[]}
            repositories={REPOSITORIES}
            groups={groupRepositories(REPOSITORIES)}
            selectedRepoIds={selectedRepoIds}
            selectedRepoRefs={{}}
            manualRepos={[]}
            manualOpen={false}
            org=""
            pending={false}
            repoBusy={false}
            githubAppBusy={false}
            onRefresh={async () => {}}
            onToggleRepo={(repo) =>
              setSelectedRepoIds((current) => {
                const next = new Set(current);
                if (next.has(repo.id)) next.delete(repo.id);
                else next.add(repo.id);
                return next;
              })
            }
            onRefChange={() => {}}
            onManualOpenChange={() => {}}
            onManualAdd={() => {}}
            onManualUpdate={() => {}}
            onManualRemove={() => {}}
            onOrgChange={() => {}}
            onStartGitHubApp={() => {}}
            onConnectWorkspaceApp={() => {}}
          />
        ),
      }}
      {...(inChat
        ? {}
        : {
            runsOn: {
              summary: runsOnSummary(runsOnChoices),
              panel: (
                <RunsOnMenuBody
                  {...runsOnChoices}
                  disabled={false}
                  onChange={setSessionDraft}
                  onComputeChange={setSessionDraft}
                  onRetryMachines={() => {}}
                />
              ),
            },
          })}
      agentCapabilities={{
        customized: capabilities !== null,
        draft: capabilityDraft,
        availability,
        onCustomizedChange: (customized) =>
          setCapabilities(customized ? workspaceCapabilities : null),
        onChange: setCapabilities,
      }}
      usageLimit={{
        summary: sessionUsageLimitDraftSummary(usageLimit),
        panel: <UsageLimitMenuBody value={usageLimit} disabled={false} onChange={setUsageLimit} />,
      }}
      secrets={{
        summary: sessionSecretsSummary(vaultPolicy, VAULTS),
        panel: (
          <SessionSecretsMenuBody
            vaults={VAULTS}
            policy={vaultPolicy}
            narrowedByParent={false}
            canEdit
            onPolicyChange={setVaultPolicy}
            onManage={() => {}}
          />
        ),
      }}
      draftChatSettings={{
        workspaceId: GALLERY_WORKSPACE_ID,
        scope: "workspace",
        value: learning,
        onChange: setLearning,
      }}
      // The alternative: voice settings as a row under More, beside the
      // right-click menu on the voice button.
      {...(state === "voice-more" || state === "voice-model"
        ? {
            voiceModel: {
              selectedLabel: VOICE_MODELS.find((entry) => entry.id === voiceModel)!.label,
              panel: (
                <RealtimeVoiceModelPanel
                  models={VOICE_MODELS}
                  selectedModel={VOICE_MODELS.find((entry) => entry.id === voiceModel)!}
                  onSelect={setVoiceModel}
                />
              ),
            },
          }
        : {})}
      {...(plusPanel ? { openRequest: { panel: plusPanel, nonce: 1 } } : {})}
    />
  );

  const composerElement = (
    <ChatComposer
      responsiveBasis="container"
      composer={composer}
      effectiveControl={gallerySession().effectiveControl}
      canControlWorkspace
      placeholder={inChat ? "Send a follow-up…" : "Ask anything"}
      attachments={attachments}
      attachButtonClassName="hidden"
      running={running}
      runControl={running ? "stop" : "pause"}
      transcription={{
        client: fixtureClient as never,
        workspaceId: GALLERY_WORKSPACE_ID,
        capability: VOICE_CAPABILITY,
        workspaceEnabled: true,
      }}
      controlsLeading={plus}
      controlsStart={
        <div className="@container/model-controls flex min-w-0 flex-1 items-center gap-1.5">
          <ModelPicker
            rows={galleryModelRows}
            model={model}
            effort={effort}
            latencyMode="standard"
            menuSide="top"
            onModelChange={setModel}
            onEffortChange={setEffort}
            onLatencyModeChange={() => {}}
          />
        </div>
      }
      // Home: voice takes Send's place. An open chat: voice stays beside Send
      // (a live voice session keeps its control) and Send hides when empty.
      {...(inChat ? { actionsEnd: voice, idleAction: null } : { idleAction: voice })}
    />
  );

  if (inChat) {
    const session = gallerySession({
      tenancy: { visibility, authorityEpoch: 1, ownedByCurrentUser: true, fork: null },
    });
    return (
      <main className="flex h-dvh w-full flex-col overflow-hidden bg-bg text-fg">
        <div className="min-h-0 min-w-0 flex-1">
          <MessageTimeline
            className="h-full"
            events={chatEvents}
            status={running ? "running" : "idle"}
            turnSummary={{ rolling: running }}
          />
        </div>
        <div className="shrink-0 px-4 pb-4 sm:px-6">
          <div className="mx-auto w-full max-w-3xl">
            {/* The open chat's quiet row: who can see it, as on Home. */}
            <div
              role="group"
              aria-label="Chat setup"
              className="flex min-h-8 min-w-0 items-center gap-0.5 px-1.5 pb-1.5"
            >
              <SessionTenancyControl
                session={session}
                variant="composer"
                client={appClient}
                managedSession
                canForkPrivately
                scopeLabel="Acme"
                captureWorkspaceInvocation={() => ({ revision: 1 }) as never}
                ownsWorkspaceInvocation={() => true}
                operationController={sessionTenancyOperationController}
                operationScope={{
                  principalId: "user:preview",
                  workspaceId: GALLERY_WORKSPACE_ID,
                  sessionId: session.id,
                  workspaceTransitionRevision: 1,
                }}
                onOpenSession={() => {}}
              />
            </div>
            {composerElement}
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="flex h-dvh w-full flex-col overflow-hidden bg-bg text-fg">
      <NewChatLayout
        chats={<SampleChats />}
        heading={
          <h1 className="text-balance text-2xl font-semibold tracking-tight sm:text-3xl">
            What can I help with?
          </h1>
        }
        setupRow={
          <SessionSetupStrip
            placement="above"
            disabled={false}
            project={{
              channels: PROJECTS,
              selectedChannelId: project,
              onChange: setProject,
              onCreate: () => {},
            }}
            runsOn={null}
            visibility={null}
            trailing={
              <ComposerPrivacyButton
                value={visibility}
                defaultOpen={state === "privacy"}
                onChange={setVisibility}
              />
            }
          />
        }
        composer={composerElement}
      />
    </main>
  );
}

const IDLE_VOICE = {
  status: "idle",
  realtimeId: null,
  mode: null,
  bridge: null,
  microphone: "inactive",
  inputMuted: false,
  audibleOutput: "inactive",
  outputMuted: false,
  connectionGeneration: 0,
  reconnectAttempt: 0,
  diagnostic: null,
  error: null,
} as const;

const PROJECTS = [
  { id: "project-growth", name: "Growth", visibility: "workspace" },
  { id: "project-billing", name: "Billing", visibility: "workspace" },
] as never[];
