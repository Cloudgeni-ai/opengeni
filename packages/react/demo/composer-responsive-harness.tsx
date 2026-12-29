import type {
  ClientModel,
  EffectiveSessionControl,
  LatencyMode,
  ReasoningEffort,
} from "@opengeni/sdk";
import type { SessionRealtimeControllerSnapshot } from "@opengeni/sdk/realtime";
import {
  ChatComposer,
  ModelPolicyPicker,
  OpenGeniMessagesProvider,
  type ComposerState,
  type FileAttachment,
  type UseFileAttachmentsResult,
  type SlashCommand,
} from "@opengeni/react";
import { RealtimeVoiceControl, type RealtimeModelOption } from "@opengeni/react/realtime";
import { createRoot } from "react-dom/client";
import { useMemo, useRef, useState } from "react";

import { MessageContextPills } from "@opengeni/react/app/components/message-context-pills";
import { AppHostProvider, type AppHost } from "@opengeni/react/app/lib/app-host";
import { createMessageContextStore } from "@opengeni/react/app/lib/message-context";

import { MANAGER_SESSION_ID, MockOpenGeniClient } from "./mock";
import "./styles.css";

const params = new URLSearchParams(window.location.search);
const initialWidth = Number(params.get("width") ?? 320);
const initialDensity = params.get("density") === "compact" ? "compact" : "default";
const initialTheme = params.get("theme") === "light" ? "light" : "dark";
const initialVoiceActive = params.get("voice") === "active";
const hostBranding = params.get("branding") === "host";
const openGeniBranding = params.get("branding") === "opengeni";
const deploymentModelsRequested = params.get("models") === "deployment";
// `?speed=ultrafast` adds an Ultrafast tier, so the picker shows its Speed choice.
const ultrafastRequested = params.get("speed") === "ultrafast";
// `?basis=viewport` sizes the composer by the screen instead of its own width.
const responsiveBasis = params.get("basis") === "viewport" ? "viewport" : "container";
// `?menu=context` puts the voice options behind the button instead of an arrow.
const voiceMenu = params.get("menu") === "context" ? "context" : "split";
// `?endCall=Avslutt samtalen` shows the row with a translated "End call".
const endCallLabel = params.get("endCall");
// `?quiet=1` shows a voice muted by a spoken stop, and `?quiet=<words>|<button>`
// shows it with translated words.
const quietParam = params.get("quiet");
const initialVoiceQuiet = quietParam !== null;
const [quietWords, quietButton] = quietParam?.split("|") ?? [];
// `?notice=<kind>|<words>` shows a call that says something, in these words:
// failure, busy, reconnecting, microphone, replies, silent or camera.
const [noticeKind, noticeWords] = params.get("notice")?.split("|") ?? [];
const noticeSnapshot: Partial<SessionRealtimeControllerSnapshot> =
  noticeKind === "failure"
    ? { status: "error", error: "x", failureCode: "allowance_exhausted" }
    : noticeKind === "busy"
      ? { status: "starting", busyRetry: { retryAt: Date.now() + 25_000, reconnecting: false } }
      : noticeKind === "reconnecting"
        ? { status: "recovering", microphone: "active" }
        : noticeKind === "replies"
          ? { audibleOutput: "blocked" }
          : noticeKind === "microphone" || noticeKind === "silent"
            ? {
                diagnostic: {
                  kind: noticeKind === "silent" ? "output_silent" : "no_input_audio",
                  message: "x",
                  recoverable: true,
                  connectionGeneration: 1,
                  attempt: 0,
                },
              }
            : {};
const noticeKey = {
  failure: "realtime.startFailure.usageLimitReached",
  busy: "realtime.busyRetry.busy",
  reconnecting: "realtime.realtimeControl.reconnecting",
  microphone: "realtime.realtimeControl.noMicrophoneSound",
  replies: "realtime.realtimeControl.tapToHearReplies",
  silent: "realtime.realtimeControl.replyNotPlayed",
  camera: "realtime.realtimeControl.cameraNotAllowed",
}[noticeKind ?? ""];
// `?context=excel` adds a host context pill, as the Excel add-in's selection shows.
const contextStore =
  params.get("context") === "excel"
    ? createMessageContextStore([
        { id: "workbook", text: "In the open workbook Q3 budget.xlsx." },
        {
          id: "selection",
          label: "Budget · B2:D14",
          detail: "Budget!B2:D14 in Q3 budget.xlsx",
          text: "Selected Budget!B2:D14.",
        },
      ])
    : null;
const contextHost = { messageContext: contextStore ?? undefined } as unknown as AppHost;
const widths = [280, 320, 360, 390, 420, 430, 640, 768] as const;
const client = new MockOpenGeniClient();

const commands: readonly SlashCommand[] = [
  {
    name: "help",
    description: "Show every command available in this embedded composer",
    run: () => ({ status: "ok" }),
  },
  {
    name: "status",
    description: "Inspect the current workstream status and recent activity",
    run: () => ({ status: "ok" }),
  },
];

const models: ClientModel[] = [
  {
    id: "codex/gpt-5.6-container-responsive-example",
    label: "GPT-5.6 Container Responsive Example",
    shortLabel: "5.6 Example",
    provider: "codex",
    providerLabel: "Codex",
    source: "codex",
    api: "responses",
    capabilities: {
      reasoning: {
        upstream: "supported",
        runnable: true,
        efforts: ["low", "medium", "high"],
        defaultEffort: "medium",
        required: false,
      },
      functionCalling: { upstream: "supported", runnable: true },
      structuredOutput: { upstream: "supported", runnable: true },
      hostedTools: {
        webSearch: { upstream: "unsupported", runnable: false },
        xSearch: { upstream: "unsupported", runnable: false },
        codeExecution: { upstream: "unsupported", runnable: false },
      },
      inputModalities: ["text"],
      outputModalities: ["text"],
      transports: {
        sse: { upstream: "supported", runnable: true },
        responsesWebSocket: { upstream: "unsupported", runnable: false },
        realtimeAudio: { upstream: "unsupported", runnable: false },
      },
      latencyModes: [
        { id: "standard", upstream: "supported", runnable: true },
        { id: "fast", upstream: "supported", runnable: true },
        ...(ultrafastRequested
          ? [
              {
                id: "ultrafast" as const,
                upstream: "supported" as const,
                runnable: true,
                billingMultiplierBps: 60_000,
              },
            ]
          : []),
      ],
    },
  },
];

// Synthetic catalog facts exercise the real shared picker; no model is invoked.
const deploymentModels: ClientModel[] = [
  {
    ...models[0]!,
    id: "deployment/credits",
    label: "Credit-backed model",
    shortLabel: "Credit model",
    provider: "openai",
    providerLabel: "OpenAI",
    source: "opengeni",
    cost: "credits",
  },
  {
    ...models[0]!,
    id: "deployment/free",
    label: "Free deployment model",
    shortLabel: "Free model",
    provider: "openai",
    providerLabel: "OpenAI",
    source: "opengeni",
    cost: "free",
  },
];

const realtimeModels: RealtimeModelOption[] = [
  {
    id: "gpt-live-1-boulder-alpha",
    label: "Codex Live With A Long Descriptive Name",
    provider: "Connected Codex",
    description: "Deep session integration",
    available: true,
    unavailableReason: null,
    recommended: true,
  },
  {
    id: "opengeni-gateway/openai/gpt-realtime-2.1",
    label: "GPT Realtime 2.1",
    provider: "OpenGeni",
    description: "Managed realtime voice",
    available: true,
    unavailableReason: null,
    recommended: false,
  },
];

const activeControl: EffectiveSessionControl = {
  state: "active",
  controlVersion: 0,
  controlEtag: "active",
  directState: "active",
  primaryBlocker: null,
  additionalBlockerCount: 0,
  blockers: [],
  resumeOptions: [],
  override: null,
  settlement: null,
};

const pausedBlocker = {
  kind: "session" as const,
  sessionId: MANAGER_SESSION_ID,
  displayName: "Parent workstream with a long descriptive title",
  actor: null,
  reason: "Waiting for review",
  changedAt: null,
  revision: 1,
};

const pausedControl: EffectiveSessionControl = {
  ...activeControl,
  state: "paused",
  controlVersion: 1,
  controlEtag: "paused",
  directState: "paused",
  primaryBlocker: pausedBlocker,
  blockers: [pausedBlocker],
  resumeOptions: [
    {
      scope: "selected",
      targetId: MANAGER_SESSION_ID,
      selectedStateAfter: "active",
      impactCopy: "Runs this workstream",
    },
  ],
};

function ResponsiveComposerHarness() {
  const [width, setWidth] = useState(
    widths.includes(initialWidth as (typeof widths)[number]) ? initialWidth : 320,
  );
  // `?attachments=none` shows the attach button without a file.
  const [attachmentItems, setAttachmentItems] = useState<FileAttachment[]>(() =>
    params.has("attachments") && params.get("attachments") !== "none"
      ? ["e2e screenshot.png", "neighbor.png"].map((name) => ({
          id: name,
          name,
          contentType: "image/png",
          sizeBytes: 2048,
          status: params.get("attachments") === "uploading" ? "uploading" : "ready",
          previewUrl:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL2GQAAAABJRU5ErkJggg==",
        }))
      : [],
  );
  const attachmentState: UseFileAttachmentsResult | undefined = params.has("attachments")
    ? {
        attachments: attachmentItems,
        readyResources: [],
        uploading: attachmentItems.some((item) => item.status === "uploading"),
        hasUnresolved: attachmentItems.some((item) => item.status !== "ready"),
        addFiles: () => {},
        addFromPaste: () => {},
        restoreReadyFiles: () => {},
        retry: () => {},
        retainPreview: () => undefined,
        remove: (id) => setAttachmentItems((items) => items.filter((item) => item.id !== id)),
        removeReadyFiles: () => {},
        clear: () => setAttachmentItems([]),
      }
    : undefined;
  const [density, setDensity] = useState(initialDensity);
  const [theme, setTheme] = useState(initialTheme);
  const [voiceQuiet, setVoiceQuiet] = useState(initialVoiceQuiet);
  const [paused, setPaused] = useState(params.get("paused") === "1");
  const [voiceActive, setVoiceActive] = useState(initialVoiceActive);
  const [value, setValue] = useState("A long prompt remains editable while the panel resizes.");
  const [model, setModel] = useState(
    deploymentModelsRequested
      ? params.get("selected") === "free"
        ? "deployment/free"
        : "deployment/credits"
      : models[0]!.id,
  );
  const [effort, setEffort] = useState<ReasoningEffort>("medium");
  const [latencyMode, setLatencyMode] = useState<LatencyMode>(
    ultrafastRequested ? "ultrafast" : "fast",
  );
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const composer = useMemo<ComposerState>(
    () => ({
      value,
      setValue,
      hasDraftContent: () => value.trim().length > 0,
      send: async () => true,
      steer: async () => true,
      sending: false,
      canSend: value.trim().length > 0,
      pause: async () => setPaused(true),
      pausing: false,
      resume: async () => setPaused(false),
      resumeScope: async () => setPaused(false),
      resuming: false,
      draft: null,
      draftRevision: 0,
      draftLoading: false,
      draftSaving: false,
      draftConflict: null,
      applyDraft: () => {},
      reloadDraft: async () => {},
      resolveDraftConflict: async () => {},
      restoredResources: [],
      removeRestoredResource: () => {},
      error: null,
      clearError: () => {},
    }),
    [value],
  );

  const realtimeSnapshot: SessionRealtimeControllerSnapshot = voiceActive
    ? {
        status: "active",
        realtimeId: "33333333-3333-4333-8333-333333333333",
        mode: {
          id: "33333333-3333-4333-8333-333333333333",
          sessionId: MANAGER_SESSION_ID,
          operationId: "44444444-4444-4444-8444-444444444444",
          browserInstanceId: "55555555-5555-4555-8555-555555555555",
          model: realtimeModels[0]!.id,
          state: "active",
          version: 1,
          connectionEpoch: 1,
          leaseExpiresAt: "2026-08-06T12:00:30.000Z",
          lastHeartbeatAt: "2026-08-06T12:00:00.000Z",
          startedAt: "2026-08-06T12:00:00.000Z",
          endedAt: null,
          endReason: null,
        },
        bridge: null,
        microphone: "active",
        inputMuted: false,
        audibleOutput: "audible",
        outputMuted: false,
        voiceQuiet,
        connectionGeneration: 1,
        reconnectAttempt: 0,
        diagnostic: null,
        error: null,
        ...noticeSnapshot,
      }
    : {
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
        ...(noticeKind === "failure" ? noticeSnapshot : undefined),
      };

  return (
    <main className="og-root min-h-dvh bg-og-bg p-8 text-og-fg">
      <section className="mx-auto max-w-6xl">
        <h1 className="text-og-md font-semibold">Container-responsive composer matrix</h1>
        <div className="mt-4 flex flex-wrap gap-2" aria-label="Harness controls">
          {widths.map((candidate) => (
            <button
              key={candidate}
              type="button"
              onClick={() => setWidth(candidate)}
              className="rounded-og-md border border-og-border px-2 py-1 text-og-xs"
            >
              {candidate}px
            </button>
          ))}
          <button
            type="button"
            onClick={() => setDensity((current) => (current === "compact" ? "default" : "compact"))}
            className="rounded-og-md border border-og-border px-2 py-1 text-og-xs"
          >
            Density: {density}
          </button>
          <button
            type="button"
            onClick={() => setTheme((current) => (current === "light" ? "dark" : "light"))}
            className="rounded-og-md border border-og-border px-2 py-1 text-og-xs"
          >
            Theme: {theme}
          </button>
          <button
            type="button"
            onClick={() => setPaused((current) => !current)}
            className="rounded-og-md border border-og-border px-2 py-1 text-og-xs"
          >
            Paused: {String(paused)}
          </button>
          <button
            type="button"
            onClick={() => setVoiceActive((current) => !current)}
            className="rounded-og-md border border-og-border px-2 py-1 text-og-xs"
          >
            Voice: {voiceActive ? "active" : "idle"}
          </button>
        </div>
        <div className="mt-8 min-h-[30rem] rounded-og-xl border border-dashed border-og-border p-4">
          <div
            data-composer-panel
            data-panel-width={width}
            data-og-theme={theme}
            data-og-density={density === "compact" ? "compact" : undefined}
            className="rounded-og-xl bg-og-surface-1 p-3 shadow-og-lg transition-[width] duration-200"
            style={{ width, maxWidth: "100%" }}
          >
            <ChatComposer
              header={contextStore ? <MessageContextPills /> : undefined}
              composer={composer}
              attachments={attachmentState}
              responsiveBasis={responsiveBasis}
              effectiveControl={paused ? pausedControl : activeControl}
              transcription={{}}
              transcriptionSuppressed={voiceActive}
              controlsStart={
                <ModelPolicyPicker
                  models={
                    deploymentModelsRequested
                      ? [...deploymentModels, ...models]
                      : hostBranding
                        ? [
                            ...models,
                            {
                              ...models[0]!,
                              id: "host/example",
                              provider: "openai",
                              source: "opengeni",
                              label: "Host model",
                              cost: "credits",
                            },
                          ]
                        : models
                  }
                  groupPresentation={
                    openGeniBranding
                      ? {
                          opengeni_credits: {
                            label: "Opengeni",
                            // Explicit host-owned branding in the existing 14px slot.
                            icon: (
                              <svg
                                viewBox="0 0 176 138.73"
                                fill="currentColor"
                                aria-hidden="true"
                                data-testid="opted-in-opengeni-mark"
                              >
                                <path
                                  transform="translate(-75 -39.5966)"
                                  d="M251 83.5966L207 109L163 83.5966L119 109L75 83.5966L141 45.4915A44 44 0 0 1 185 45.4915ZM185.25 172.3642A44.5 44.5 0 0 1 140.75 172.3642L75 134.4034L119 109L163 134.4034L207 109L251 134.4034Z"
                                />
                              </svg>
                            ),
                          },
                        }
                      : hostBranding
                        ? {
                            opengeni_credits: {
                              label: "Acme Assist",
                              description: "Provided by your workspace",
                              icon: (
                                <svg viewBox="0 0 16 16" aria-hidden="true">
                                  <path fill="currentColor" d="M8 1 15 15H1ZM8 6l-3 7h6Z" />
                                </svg>
                              ),
                            },
                            codex_subscription: {
                              label: "Your connected plan",
                              description: null,
                              icon: null,
                            },
                          }
                        : undefined
                  }
                  model={model}
                  effort={effort}
                  latencyMode={latencyMode}
                  onModelChange={setModel}
                  onEffortChange={setEffort}
                  onLatencyModeChange={setLatencyMode}
                />
              }
              actionsStart={
                <RealtimeVoiceControl
                  snapshot={realtimeSnapshot}
                  canStart={!voiceActive}
                  modelAvailable
                  modelMenu={voiceMenu}
                  showDiagnostics={false}
                  audioRef={audioRef}
                  selectedModel={realtimeModels[0]}
                  models={realtimeModels}
                  onSelectModel={() => {}}
                  onStart={async () => setVoiceActive(true)}
                  onStop={async () => setVoiceActive(false)}
                  onRetry={async () => {}}
                  onRetryAudibleOutput={async () => {}}
                  onSetInputMuted={() => {}}
                  onSetOutputMuted={() => {}}
                  onHearVoiceAgain={() => setVoiceQuiet(false)}
                  {...(noticeKind === "camera"
                    ? {
                        video: { available: true, source: null },
                        onShareVideo: () =>
                          Promise.reject(new DOMException("Not allowed", "NotAllowedError")),
                      }
                    : undefined)}
                />
              }
              commands={commands}
              commandContext={{
                client,
                workspaceId: "11111111-2222-4333-8444-555555555555",
                sessionId: MANAGER_SESSION_ID,
                status: "idle",
                permissions: [],
              }}
            />
          </div>
        </div>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppHostProvider host={contextHost}>
    <OpenGeniMessagesProvider
      messages={{
        ...(endCallLabel
          ? { "realtime.realtimeControl.endVoiceConversation": endCallLabel }
          : undefined),
        ...(noticeKey && noticeWords ? { [noticeKey]: noticeWords } : undefined),
        ...(quietWords && quietButton
          ? {
              "realtime.realtimeControl.voiceQuiet": quietWords,
              "realtime.realtimeControl.voiceQuietTurnOn": quietButton,
            }
          : undefined),
      }}
    >
      <ResponsiveComposerHarness />
    </OpenGeniMessagesProvider>
  </AppHostProvider>,
);
