import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import {
  createMeetingRecorderStore,
  MeetingDefaultsView,
  MeetingDetailPage,
  MeetingsListPage,
  MeetingRecorderStoreProvider,
  type MeetingRecorder,
} from "@opengeni/react/meetings";
import type { WorkspaceRecordingSettings } from "@opengeni/contracts";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";

import { KitBlock, KitCanvas, KitSection } from "../kit";
import {
  createMeetingsFixture,
  ELSEWHERE_RECORDING_ID,
  FAILED_RECORDING_ID,
  LIVE_LINES,
  LIVE_RECORDING_ID,
} from "@opengeni/react/testing/meetings";

type View = "list" | "meeting" | "settings";
/** The fixture's 31-minute meeting still being transcribed. */
const TRANSCRIBING_RECORDING_ID = "0c1d2e3f-4a5b-4c6d-8e7f-a0b1c2d3e4f5";
/** The viewer's team workspaces beside the fixture's, for ?share=personal|shared. */
const SALES_WORKSPACE_ID = "b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e";
const DESIGN_WORKSPACE_ID = "c3d4e5f6-a7b8-4c9d-8e0f-2a3b4c5d6e7f";
type RecorderMode = "idle" | "recording" | "paused" | "offline" | "blocked" | "stopped" | "denied";
type LivePreview = "off" | "on" | "reconnecting" | "unavailable";
/** A track whose device went away mid-recording: the microphone waiting for one, or shared audio that ended. */
type LostTrack = "none" | "microphone" | "system" | "microphone-stopped" | "both";
/** An earlier meeting this device still holds audio of, while the recorder is idle. */
type BackgroundUpload = "none" | "uploading" | "failed";

/**
 * ?desktop=shortcut|shortcut-off: the page as a desktop app with the
 * screenshot shortcut shows it, on or off, and with its screen picker
 * (Add image while recording). Installed before the section renders, as the
 * app's preload does.
 */
function installDesktopShortcut(enabledAtStart: boolean): void {
  let enabled = enabledAtStart;
  const listeners = new Set<() => void>();
  const status = () => ({
    supported: true,
    settings: { enabled, shortcut: { kind: "modifierPair", modifier: "command" } },
    permissions: [
      { id: "screenRecording", granted: true },
      { id: "accessibility", granted: true },
    ],
  });
  (globalThis as Record<string, unknown>).opengeniDesktop = {
    version: 1,
    platform: "macos",
    capabilities: ["appShots", "screenPicker"],
    appShots: {
      status: async () => status(),
      update: async (settings: { enabled?: boolean }) => {
        enabled = settings.enabled ?? enabled;
        for (const listener of listeners) listener();
        return status();
      },
      requestPermission: async () => undefined,
      onCapture: () => () => undefined,
      onChange: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    screenPicker: {
      sources: async (only?: "window" | "screen") => ({
        ok: true,
        sources: FAKE_SOURCES.filter((source) => !only || source.kind === only).map(
          ({ id, kind, name, app, color }) => ({
            id,
            kind,
            name,
            ...(app ? { app } : {}),
            thumbnail: fakeSourcePicture(kind, name, color),
          }),
        ),
      }),
      capture: async (id: string) => {
        const source = FAKE_SOURCES.find((entry) => entry.id === id);
        if (!source) return { ok: false, code: "no_window", message: "That window has closed." };
        return {
          ok: true,
          shot: {
            image: await fakeSourcePng(source.name, source.color),
            mimeType: "image/png",
            app: source.app ?? "",
            title: source.name,
            capturedAt: new Date().toISOString(),
            platform: "macos",
          },
        };
      },
    },
  };
}

/** Made-up windows and screens for the screen picker. */
const FAKE_SOURCES: {
  id: string;
  kind: "window" | "screen";
  name: string;
  app?: string;
  color: string;
}[] = [
  { id: "window:11:0", kind: "window", name: "Q3 roadmap", app: "Browser", color: "#2563eb" },
  { id: "window:12:0", kind: "window", name: "Budget.xlsx", app: "Spreadsheet", color: "#16a34a" },
  { id: "window:13:0", kind: "window", name: "Design review", app: "Slides", color: "#ea580c" },
  { id: "window:14:0", kind: "window", name: "Notes", app: "Editor", color: "#7c3aed" },
  { id: "screen:1:0", kind: "screen", name: "Built-in Display", color: "#0f172a" },
  { id: "screen:2:0", kind: "screen", name: "External Display", color: "#334155" },
];

/** A window's picture: a title bar, a sidebar and lines of content in its colour. */
function fakeSourcePicture(kind: "window" | "screen", name: string, color: string): string {
  const lines = [0, 1, 2, 3, 4]
    .map(
      (index) =>
        `<rect x="150" y="${78 + index * 34}" width="${280 - index * 30}" height="14" rx="4" fill="#cbd5e1"/>`,
    )
    .join("");
  const svg =
    kind === "screen"
      ? `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300"><rect width="480" height="300" fill="${color}"/><rect x="60" y="40" width="300" height="190" rx="8" fill="#f8fafc"/><rect x="200" y="90" width="230" height="160" rx="8" fill="#e2e8f0"/><rect y="282" width="480" height="18" fill="#1e293b"/></svg>`
      : `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300"><rect width="480" height="300" rx="10" fill="#f8fafc"/><rect width="480" height="40" rx="10" fill="${color}"/><text x="20" y="26" font-family="sans-serif" font-size="16" fill="#fff">${name}</text><rect x="16" y="60" width="110" height="224" rx="6" fill="#e2e8f0"/>${lines}</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

async function fakeSourcePng(name: string, color: string): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = 800;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#f8fafc";
  context.fillRect(0, 0, 1280, 800);
  context.fillStyle = color;
  context.fillRect(0, 0, 1280, 96);
  context.fillStyle = "#ffffff";
  context.font = "40px sans-serif";
  context.fillText(name, 40, 62);
  const blob = await new Promise<Blob>((resolve) =>
    canvas.toBlob((value) => resolve(value!), "image/png"),
  );
  return new Uint8Array(await blob.arrayBuffer());
}

const desktopParam = new URLSearchParams(window.location.search).get("desktop");
if (desktopParam === "shortcut" || desktopParam === "shortcut-off") {
  installDesktopShortcut(desktopParam === "shortcut");
}

/**
 * The live preview as the recorder holds it: four lines heard, one still
 * being heard, and the microphone's echo of a line from the call (no
 * headphones), which the preview leaves out.
 */
function fakeLive(preview: LivePreview): MeetingRecorder["live"] {
  if (preview === "off") return null;
  const heard: (typeof LIVE_LINES)[number][] =
    preview === "unavailable"
      ? []
      : [
          ...LIVE_LINES.slice(0, 4),
          [0, 13.3, "The build went out last night, the error rate is flat."],
        ];
  return [0, 1].map((trackNumber) => ({
    trackNumber,
    state:
      preview === "unavailable"
        ? "unavailable"
        : preview === "reconnecting" && trackNumber === 1
          ? "reconnecting"
          : "live",
    partial: preview === "on" && trackNumber === 1 ? "Only the review on the schema" : "",
    segments: heard
      .map(([track, seconds, text], index) => ({
        trackNumber: track,
        segmentNumber: index,
        startMilliseconds: seconds * 1000,
        endMilliseconds: seconds * 1000 + 3500,
        text,
      }))
      .filter((segment) => segment.trackNumber === trackNumber),
    error:
      preview === "unavailable"
        ? { code: "credential_unavailable", message: "No speech provider key" }
        : null,
  }));
}

function fakeRecorder(
  mode: RecorderMode,
  startedAt: number,
  audio: "desktop" | "display",
  preview: LivePreview = "off",
  background: BackgroundUpload = "none",
  lost: LostTrack = "none",
): MeetingRecorder {
  // Offline: nothing answers. Blocked: online, but storage refuses the upload.
  const waiting = mode === "offline" || mode === "blocked";
  const live = mode === "recording" || mode === "paused" || waiting;
  // Just stopped: the last few seconds of audio are on their way, so it reads Transcribing.
  const stopped = mode === "stopped";
  const held = live || stopped;
  return {
    state: live
      ? mode === "paused"
        ? "paused"
        : "recording"
      : stopped
        ? "stopping"
        : mode === "denied"
          ? "failed"
          : "idle",
    // The fixture's meeting in progress, so Take notes opens the one being recorded.
    recordingId: held ? LIVE_RECORDING_ID : null,
    title: live ? "Platform standup" : null,
    elapsedMilliseconds: live ? Date.now() - startedAt : 0,
    tracks: held
      ? [
          {
            trackNumber: 0,
            source: "microphone",
            label: "MacBook Pro Microphone",
            ...(lost === "microphone" || lost === "both"
              ? { lost: "reconnecting" as const }
              : lost === "microphone-stopped"
                ? { lost: "stopped" as const }
                : {}),
          },
          {
            trackNumber: 1,
            source: "system",
            label: audio === "desktop" ? "Computer audio" : "Meet tab",
            ...(lost === "system" || lost === "both" ? { lost: "stopped" as const } : {}),
          },
        ]
      : [],
    upload: held
      ? {
          recordingId: LIVE_RECORDING_ID,
          created: mode !== "offline",
          pendingChunks: waiting ? 7 : 1,
          pendingBytes: 120_000,
          uploading: !waiting,
          retryingAfterError:
            mode === "offline"
              ? "Failed to fetch"
              : mode === "blocked"
                ? "Storage refused a chunk upload (HTTP 403)."
                : null,
          ...(waiting ? { retryingWhileOnline: mode === "blocked" } : {}),
          failed: null,
          finalized: false,
          discarded: false,
        }
      : null,
    error: mode === "denied" ? { code: "microphone_denied", message: "Permission denied" } : null,
    // Stopped, the recorder still holds what it heard until the transcript is ready.
    live: held ? fakeLive(preview) : null,
    supported: true,
    systemAudioSupported: true,
    systemAudioKind: audio,
    recovered: [],
    uploads:
      background === "none" || held
        ? {}
        : {
            [LIVE_RECORDING_ID]: {
              recordingId: LIVE_RECORDING_ID,
              created: true,
              pendingChunks: 3,
              pendingBytes: 360_000,
              uploading: background === "uploading",
              retryingAfterError: null,
              failed:
                background === "failed"
                  ? { code: "conflict", message: "The recording changed on the server" }
                  : null,
              finalized: false,
              discarded: false,
            },
          },
    retryUpload: () => false,
    start: async () => {},
    pause: () => {},
    resume: () => {},
    stop: async () => {},
    discard: async () => {},
    rename: async () => {},
    reconnectTrack: async () => {},
    importAudio: async () => LIVE_RECORDING_ID,
    levels: () => {
      const t = Date.now() / 180;
      return {
        0: 0.35 + 0.3 * Math.abs(Math.sin(t)),
        1: 0.2 + 0.25 * Math.abs(Math.cos(t * 0.7)),
      };
    },
  };
}

export default function PageMeetingsSection() {
  const initial = new URLSearchParams(window.location.search);
  const [view, setView] = useState<View>(
    initial.get("view") === "meeting"
      ? "meeting"
      : initial.get("view") === "settings"
        ? "settings"
        : "list",
  );
  const [settings, setSettings] = useState<WorkspaceRecordingSettings>(
    initial.get("voices") === "off"
      ? { liveTranscript: true }
      : { voiceprints: true, liveTranscript: true },
  );
  const [mode, setMode] = useState<RecorderMode>(
    (initial.get("recorder") as RecorderMode | null) ?? "idle",
  );
  // ?live=on|reconnecting|unavailable shows the live transcript while recording.
  const [preview, setPreview] = useState<LivePreview>(
    (initial.get("live") as LivePreview | null) ?? "off",
  );
  const [data, setData] = useState<"ready" | "empty">(
    initial.get("data") === "empty" ? "empty" : "ready",
  );
  // ?models=pinned previews a deployment that pins one speech-to-text model.
  const pinned = initial.get("models") === "pinned";
  // ?models=credits: every model is charged in credits, so a refusal's fix is adding them.
  const creditsOnly = initial.get("models") === "credits";
  // ?models=subscription adds the organization's ChatGPT subscription.
  const subscription = initial.get("models") === "subscription";
  // ?failure=missing_provider_key makes the failed meeting's transcript fail
  // for a provider that isn't connected, instead of a used-up provider account.
  const failure = initial.get("failure");
  // ?elsewhere=off hides the viewer's Only me meetings from another workspace.
  const otherWorkspaces = initial.get("elsewhere") !== "off";
  // ?upload=elsewhere: the meeting in progress has no live preview, so its
  // audio is only on the device that recorded it.
  const elsewhereAudio = initial.get("upload") === "elsewhere";
  // ?gaps=on: the ready meeting's microphone was unplugged for a while, and
  // tab sharing ended before the meeting did. ?gaps=all: both tracks went
  // silent together. ?gaps=long: the microphone dropped an hour in.
  const gapsParam = initial.get("gaps");
  const gaps = gapsParam === "on" || gapsParam === "all" || gapsParam === "long";
  // ?share=personal: the fixture workspace is the viewer's Personal one and the
  // ready meeting is Only me, so Share lists their team workspaces.
  // ?share=shared: the same, already shared with Sales. ?share=member: a
  // teammate shared the ready meeting from their Personal workspace, read only.
  const shareParam = initial.get("share");
  const sharePersonal = shareParam === "personal" || shareParam === "shared";
  // ?notes=writing|slow|failed|finished: the ready meeting has no notes yet,
  // and its notes chat is writing them, has been for a while, failed, or
  // finished without saving any.
  const notesParam = initial.get("notes");
  // ?images=live: the meeting in progress already has pictures, shown under
  // the live recorder's controls.
  const liveImages = initial.get("images") === "live";
  const notesChat =
    notesParam === "writing" ||
    notesParam === "slow" ||
    notesParam === "failed" ||
    notesParam === "finished"
      ? notesParam
      : null;
  const fixture = useMemo(() => {
    const created = createMeetingsFixture({
      state: data,
      pinned,
      otherWorkspaces,
      creditsOnly,
      subscription,
      sharedFromPersonal: shareParam === "member",
      liveImages,
    });
    const base = notesChat
      ? {
          ...created,
          client: {
            ...created.client,
            listRecordingNotes: async (workspaceId: string, id: string) => {
              const listed = await created.client.listRecordingNotes(workspaceId, id);
              if (id !== created.readyId) return listed;
              const recording = await created.client.getRecording(workspaceId, id);
              const readyAt = Date.parse(recording.transcript?.completedAt ?? "") || Date.now();
              const startedAt =
                notesChat === "writing"
                  ? Date.now() - 20_000
                  : notesChat === "slow"
                    ? Date.now() - 12 * 60_000
                    : readyAt + 5_000;
              return {
                notes: listed.notes.filter((note) => note.kind !== "notes"),
                summary: {
                  automatic: true,
                  chat: {
                    sessionId: "6f1e2d3c-4b5a-4968-8776-655443322110",
                    state:
                      notesChat === "writing" || notesChat === "slow"
                        ? ("writing" as const)
                        : notesChat,
                    startedAt: new Date(Math.max(startedAt, readyAt)).toISOString(),
                  },
                },
              };
            },
          },
        }
      : created;
    if (sharePersonal) {
      // The fixture applies the change before its first await.
      void base.client.updateRecording(
        base.workspaceId,
        base.readyId,
        shareParam === "shared"
          ? { visibility: "workspace", sharedWorkspaceId: SALES_WORKSPACE_ID }
          : { visibility: "private" },
      );
    }
    if (!failure && !elsewhereAudio && !gaps) return base;
    const getRecording: typeof base.client.getRecording = async (workspaceId, id) => {
      const recording = await base.client.getRecording(workspaceId, id);
      if (elsewhereAudio && id === LIVE_RECORDING_ID) {
        // No live preview: nothing here shows it is still being recorded.
        return {
          ...recording,
          tracks: recording.tracks.map((track) => ({ ...track, live: null })),
        };
      }
      if (gaps && id === base.readyId) {
        if (gapsParam === "long") {
          return {
            ...recording,
            durationMilliseconds: 3_910_000,
            tracks: recording.tracks.map((track) => ({
              ...track,
              unrecorded:
                track.source === "microphone"
                  ? [{ startMilliseconds: 3_759_000, endMilliseconds: null }]
                  : [],
            })),
          };
        }
        return {
          ...recording,
          tracks: recording.tracks.map((track) => ({
            ...track,
            unrecorded:
              gapsParam === "all"
                ? [{ startMilliseconds: 46_000, endMilliseconds: 68_000 }]
                : track.source === "microphone"
                  ? [{ startMilliseconds: 46_000, endMilliseconds: 68_000 }]
                  : [{ startMilliseconds: 148_000, endMilliseconds: null }],
          })),
        };
      }
      return failure && recording.transcript && id === FAILED_RECORDING_ID
        ? { ...recording, transcript: { ...recording.transcript, errorCode: failure } }
        : recording;
    };
    return { ...base, client: { ...base.client, getRecording } };
  }, [
    data,
    pinned,
    failure,
    otherWorkspaces,
    creditsOnly,
    subscription,
    elsewhereAudio,
    gaps,
    gapsParam,
    shareParam,
    sharePersonal,
    notesChat,
    liveImages,
  ]);
  const reachWorkspaces = sharePersonal
    ? [
        { id: fixture.workspaceId, name: "Personal", personal: true },
        { id: SALES_WORKSPACE_ID, name: "Sales" },
        { id: DESIGN_WORKSPACE_ID, name: "Design" },
      ]
    : undefined;
  const store = useMemo(() => createMeetingRecorderStore(), []);
  const [startedAt] = useState(() => Date.now() - 754_000);
  // ?audio=desktop previews the desktop app, which records other apps' audio.
  const audio = initial.get("audio") === "desktop" ? "desktop" : "display";
  // ?upload=uploading|failed: this device still holds the meeting in
  // progress's audio, uploading it in the background or refused for good.
  const uploadParam = initial.get("upload");
  const background: BackgroundUpload =
    uploadParam === "uploading" || uploadParam === "failed" ? uploadParam : "none";
  // ?lost=microphone|microphone-stopped|system|both: a track's device went away while recording.
  const lost = (initial.get("lost") as LostTrack | null) ?? "none";
  useEffect(() => {
    // The recording is in the fixture's workspace, as a host's recorder says.
    store.set(fakeRecorder(mode, startedAt, audio, preview, background, lost), fixture.workspaceId);
    if (mode !== "recording") return;
    const timer = window.setInterval(
      () =>
        store.set(
          fakeRecorder(mode, startedAt, audio, preview, background, lost),
          fixture.workspaceId,
        ),
      250,
    );
    return () => window.clearInterval(timer);
  }, [mode, startedAt, store, audio, preview, background, lost, fixture.workspaceId]);
  // ?open=live opens the meeting in progress: recorded here while the recorder
  // records, or elsewhere while it is idle. ?open=failed opens the one whose
  // transcript failed, ?open=transcribing the long one still transcribing,
  // ?open=elsewhere the viewer's own Only me meeting stored in Sales.
  const [openId, setOpenId] = useState(
    initial.get("open") === "live"
      ? LIVE_RECORDING_ID
      : initial.get("open") === "failed"
        ? FAILED_RECORDING_ID
        : initial.get("open") === "transcribing"
          ? TRANSCRIBING_RECORDING_ID
          : initial.get("open") === "elsewhere"
            ? ELSEWHERE_RECORDING_ID
            : fixture.readyId,
  );

  return (
    <KitSection sectionKey="page-meetings">
      <KitBlock
        title="Meetings"
        description="The production Meetings pages over an in-memory recordings API. Open a meeting, switch Summary, Transcript and Notepad, name a speaker, change a turn's speaker or correct its words, or ask about it."
      >
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <SegmentedControl
            size="sm"
            aria-label="Page"
            value={view}
            onValueChange={(value) => setView(value as View)}
            options={[
              { value: "list", label: "List" },
              { value: "meeting", label: "Meeting" },
              { value: "settings", label: "Settings" },
            ]}
          />
          <SegmentedControl
            size="sm"
            aria-label="Recorder"
            value={mode}
            onValueChange={(value) => setMode(value as RecorderMode)}
            options={[
              { value: "idle", label: "Idle" },
              { value: "recording", label: "Recording" },
              { value: "paused", label: "Paused" },
              { value: "offline", label: "Offline" },
              { value: "blocked", label: "Can't upload" },
              { value: "stopped", label: "Stopped" },
              { value: "denied", label: "Mic blocked" },
            ]}
          />
          <SegmentedControl
            size="sm"
            aria-label="Live transcript"
            value={preview}
            onValueChange={(value) => setPreview(value as LivePreview)}
            options={[
              { value: "off", label: "No live text" },
              { value: "on", label: "Live text" },
              { value: "reconnecting", label: "Reconnecting" },
              { value: "unavailable", label: "Unavailable" },
            ]}
          />
          <SegmentedControl
            size="sm"
            aria-label="Data"
            value={data}
            onValueChange={(value) => setData(value as "ready" | "empty")}
            options={[
              { value: "ready", label: "6 meetings" },
              { value: "empty", label: "Empty" },
            ]}
          />
        </div>
        <MeetingRecorderStoreProvider value={store}>
          <KitCanvas className="min-h-[760px]" padding={view !== "meeting"}>
            {view === "settings" ? (
              <div className="mx-auto max-w-[720px]">
                <MeetingDefaultsView
                  workspaceId={fixture.workspaceId}
                  recordings={fixture.client}
                  settings={settings}
                  personal={false}
                  canManage
                  viewer={{ subjectId: fixture.viewerSubjectId, name: "Ingrid Solberg" }}
                  onConnectModels={() => {}}
                  onSave={async (next) => {
                    setSettings(next);
                    return true;
                  }}
                />
              </div>
            ) : view === "list" ? (
              <MeetingsListPage
                key={data}
                workspaceId={fixture.workspaceId}
                recordings={fixture.client}
                liveTranscriptDefault={settings.liveTranscript === true}
                defaultLanguage={settings.language ?? null}
                viewerName="Ingrid Solberg"
                meetingHref={(id) => `#meeting-${id}`}
                onOpen={(id) => {
                  setOpenId(id);
                  setView("meeting");
                }}
              />
            ) : (
              <MeetingDetailPage
                key={openId}
                workspaceId={fixture.workspaceId}
                recordingId={openId}
                viewerSubjectId={fixture.viewerSubjectId}
                viewerName="Ingrid Solberg"
                voiceRecognition={settings.voiceprints === true}
                reachWorkspaces={reachWorkspaces}
                onOpenSettings={() => setView("settings")}
                onOpenBilling={() => toast("Opens the organization's billing")}
                onConnectModels={() => toast("Opens the workspace's models")}
                recordings={fixture.client}
                onBack={() => setView("list")}
                onOpenChat={() => toast("Opens the chat that wrote the notes")}
                // The console starts a chat with the meeting attached and the question first.
                onAsk={(_recordingId, question) => {
                  toast("Starts a chat about this meeting", { description: question });
                }}
              />
            )}
          </KitCanvas>
        </MeetingRecorderStoreProvider>
      </KitBlock>
    </KitSection>
  );
}
