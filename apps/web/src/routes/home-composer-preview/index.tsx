// DEV-only preview of the proposed Home (new chat) and composer, built from
// the production components with sample data: NewChatLayout, ChatComposer,
// the "+" menu, the setup row, the model picker, the privacy button and the
// voice button. Nothing is sent.
// Open: http://127.0.0.1:3000/dev/home-composer?state=empty&theme=dark
//   state = empty | typing | long | plus | more | connectors | privacy | voice | running
//   theme = dark | light
//   lines = 5 | 9   (the message box's line cap; 9 is today's height)
import { ChatComposer, MessageTimeline, type ComposerState } from "@opengeni/react";
import { NewChatLayout } from "@opengeni/react/app/components/new-chat-layout";
import { ComposerMobilePlus } from "@opengeni/react/app/components/composer-mobile-plus";
import { ModelPicker } from "@opengeni/react/app/components/pickers";
import { ComposerPrivacyButton } from "@opengeni/react/app/components/session/composer-privacy-button";
import { SessionSetupStrip } from "@opengeni/react/app/components/session/new-session-setup-strip";
import type { IntelligenceEffort } from "@opengeni/react/app/lib/session-tools";
import { RealtimeVoiceControl, type RealtimeModelOption } from "@opengeni/react/realtime";
import { DropdownMenuItem } from "@opengeni/react/ui/dropdown-menu";
import { labScenarios } from "@opengeni/react/testing";
import type { ClientVoiceInputConfig } from "@opengeni/sdk";
import { BoxIcon, LaptopIcon } from "lucide-react";
import { useEffect, useMemo, useState, type CSSProperties } from "react";

import {
  galleryFirstPartyTools,
  galleryModelRows,
  gallerySession,
  galleryToolSelection,
  GALLERY_WORKSPACE_ID,
  idleComposer,
} from "@/dev/composer-chrome-fixtures";
import { previewAttachments, usePreviewTheme } from "@/routes/composer-stack/preview-fixtures";

type HomePreviewState =
  | "empty"
  | "typing"
  | "long"
  | "plus"
  | "more"
  | "connectors"
  | "privacy"
  | "voice"
  | "running";

const STATES: readonly HomePreviewState[] = [
  "empty",
  "typing",
  "long",
  "plus",
  "more",
  "connectors",
  "privacy",
  "voice",
  "running",
];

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

const CONNECTORS = [
  { id: "github", name: "GitHub" },
  { id: "linear", name: "Linear" },
  { id: "slack", name: "Slack" },
  { id: "gmail", name: "Gmail" },
  { id: "google-drive", name: "Google Drive" },
  { id: "posthog", name: "PostHog" },
];

/** Sample rows in Home's Recent sessions markup (the phone shows chats above the composer). */
const SAMPLE_CHATS = [
  ["Fix checkout tests after currency change", "2m"],
  ["Weekly product analytics summary", "1h"],
  ["Draft reply to Nordic Bank security review", "3h"],
  ["Plan the onboarding email sequence", "Yesterday"],
  ["Compare voice models for support calls", "Yesterday"],
  ["Clean up staging test accounts", "Mon"],
] as const;

function SampleChats() {
  return (
    <section>
      <h2 className="mb-1.5 px-0.5 text-2xs font-semibold uppercase tracking-wider text-fg">
        Recent sessions
      </h2>
      <ul className="flex min-w-0 flex-col divide-y divide-border/60">
        {SAMPLE_CHATS.map(([title, time]) => (
          <li key={title} className="flex min-h-11 min-w-0 items-center gap-3 px-0.5 py-2">
            <span className="min-w-0 flex-1 truncate text-sm text-fg">{title}</span>
            <span className="shrink-0 text-xs text-fg-subtle">{time}</span>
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

/** A sample Runs on menu: the real one needs the workspace's machines and rigs. */
function sampleRunsOnMenu(close: () => void) {
  return (
    <>
      <DropdownMenuItem onSelect={close}>
        <BoxIcon />
        Sandbox
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={close}>
        <LaptopIcon />
        This computer
      </DropdownMenuItem>
    </>
  );
}

function previewState(): HomePreviewState {
  const value = new URLSearchParams(window.location.search).get("state");
  return (STATES as readonly string[]).includes(value ?? "")
    ? (value as HomePreviewState)
    : "empty";
}

export function HomeComposerPreviewRoute() {
  usePreviewTheme();
  const state = previewState();
  const maxLines = new URLSearchParams(window.location.search).get("lines") === "9" ? 9 : 5;
  const running = state === "running";
  // The working scenario moved to now, so its clock reads a couple of minutes.
  const workingEvents = useMemo(() => {
    const events = labScenarios().find((entry) => entry.id === "working")!.events;
    const started = events.find((event) => event.type === "turn.started") ?? events[0]!;
    const shift = Date.now() - 134_000 - Date.parse(started.occurredAt);
    return events.map((event) => ({
      ...event,
      occurredAt: new Date(Date.parse(event.occurredAt) + shift).toISOString(),
    }));
  }, []);
  const [value, setValue] = useState(
    state === "typing" ? ONE_LINE : state === "long" ? LONG_TEXT : "",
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
  const [model, setModel] = useState("opper/aws/claude-opus-5-5");
  const [effort, setEffort] = useState<IntelligenceEffort>("high");
  const [toolSelection, setToolSelection] = useState(() => ({
    ...galleryToolSelection,
    mcpServerIds: new Set(CONNECTORS.map((server) => server.id)),
  }));
  const [voiceModel, setVoiceModel] = useState<string>(VOICE_MODELS[0]!.id);
  const plusPanel =
    state === "plus" ? "root" : state === "more" ? "more" : state === "connectors" ? "tools" : null;

  // The voice state opens the voice menu the way a person does: right-click
  // (or a long press) on the voice button.
  useEffect(() => {
    if (state !== "voice") return;
    const timer = window.setTimeout(() => {
      document
        .querySelector<HTMLElement>('[data-testid="realtime-primary-action"]')
        ?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    }, 400);
    return () => window.clearTimeout(timer);
  }, [state]);

  const voice = (
    <RealtimeVoiceControl
      snapshot={{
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
      }}
      canStart
      modelAvailable
      menuSide={running ? "top" : "top"}
      modelMenu="context"
      primary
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

  const composerElement = (
    <ChatComposer
      responsiveBasis="container"
      composer={composer}
      effectiveControl={gallerySession().effectiveControl}
      canControlWorkspace
      placeholder={running ? "Send a follow-up…" : "Ask anything"}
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
      controlsLeading={
        <>
          <ComposerMobilePlus
            fileUploadsEnabled
            servers={CONNECTORS}
            firstPartyTools={galleryFirstPartyTools}
            selection={toolSelection}
            onToolSelectionChange={setToolSelection}
            menuSide="top"
            repositories={{
              selectedCount: 1,
              panel: <div className="p-3 text-sm text-fg-muted">Repositories</div>,
            }}
            // Only the More row's "Default" summary reads this in the preview.
            agentCapabilities={{
              customized: false,
              draft: { values: {} } as never,
              availability: {} as never,
              onCustomizedChange: () => {},
              onChange: () => {},
            }}
            usageLimit={{
              summary: "No limit",
              panel: <div className="p-3 text-sm text-fg-muted">Usage limit</div>,
            }}
            secrets={{
              summary: "All",
              panel: <div className="p-3 text-sm text-fg-muted">Secrets</div>,
            }}
            draftChatSettings={{
              workspaceId: GALLERY_WORKSPACE_ID,
              scope: "workspace",
              value: {},
              onChange: () => {},
            }}
            {...(plusPanel ? { openRequest: { panel: plusPanel, nonce: 1 } } : {})}
          />
          <ComposerPrivacyButton
            value={visibility}
            defaultOpen={state === "privacy"}
            onChange={setVisibility}
          />
        </>
      }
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
      idleAction={voice}
    />
  );

  if (running) {
    return (
      <main className="flex h-dvh w-full flex-col overflow-hidden bg-bg text-fg">
        <div className="min-h-0 min-w-0 flex-1">
          <MessageTimeline
            className="h-full"
            events={workingEvents}
            status="running"
            turnSummary={{ rolling: true }}
          />
        </div>
        <div className="shrink-0 px-4 pb-4 sm:px-6">
          <div className="mx-auto w-full max-w-3xl">{composerElement}</div>
        </div>
      </main>
    );
  }

  return (
    <main
      className="flex h-dvh w-full flex-col overflow-hidden bg-bg text-fg"
      style={{ "--og-composer-max-lines": maxLines } as CSSProperties}
    >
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
              channels: [],
              selectedChannelId: null,
              onChange: () => {},
              onCreate: () => {},
            }}
            runsOn={{
              label: "Runs on",
              summary: "Sandbox",
              icon: <BoxIcon className="size-3.5" />,
              disabled: false,
              renderMenu: sampleRunsOnMenu,
            }}
            visibility={null}
          />
        }
        composer={composerElement}
      />
    </main>
  );
}
