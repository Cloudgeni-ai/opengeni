// Deterministic session states and a production composer for /dev/composer-stack.
import {
  ChatComposer,
  type ComposerState,
  type FileAttachment,
  type UseFileAttachmentsResult,
} from "@opengeni/react";
import { ComposerMobilePlus } from "@opengeni/react/app/components/composer-mobile-plus";
import { ModelPicker } from "@opengeni/react/app/components/pickers";
import type { IntelligenceEffort } from "@opengeni/react/app/lib/session-tools";
import type { ClientVoiceInputConfig, ChatSession as Session } from "@opengeni/sdk";
import { useLayoutEffect, useMemo, useState } from "react";

import {
  emptyAttachments,
  galleryFirstPartyTools,
  galleryGoal,
  galleryModelRows,
  gallerySession,
  galleryToolSelection,
  galleryToolServers,
  GALLERY_WORKSPACE_ID,
} from "@/dev/composer-chrome-fixtures";

export type StackPreviewState = "idle" | "running" | "paused" | "waiting" | "all";

const WAIT_REASON = "Waiting for the app sidebar and app panel workers to finish.";

// A 1x1 neutral PNG keeps the attachment thumbnail deterministic.
const THUMB =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPIK2sCAAK8AWdO3aHkAAAAAElFTkSuQmCC";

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

export function previewState(): StackPreviewState {
  const value = new URLSearchParams(window.location.search).get("state");
  return value === "running" || value === "paused" || value === "waiting" || value === "all"
    ? value
    : "idle";
}

export function usePreviewTheme() {
  const theme =
    new URLSearchParams(window.location.search).get("theme") === "light" ? "light" : "dark";
  // `?desktop=macos|windows`: the desktop shell's platform attribute.
  const desktop = new URLSearchParams(window.location.search).get("desktop");
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.ogTheme = theme;
    root.classList.toggle("dark", theme === "dark");
    if (desktop && desktop !== "browser") root.dataset.desktop = desktop;
  }, [theme, desktop]);
  return theme;
}

export function previewAttachments(withAttachment: boolean): UseFileAttachmentsResult {
  const base = emptyAttachments();
  if (!withAttachment) return base;
  return {
    ...base,
    attachments: [
      {
        id: "preview-attachment",
        name: "Screenshot 2026-10-23 at 13.10.28.png",
        contentType: "image/png",
        sizeBytes: 25_600,
        status: "ready",
        previewUrl: THUMB,
      },
    ],
  };
}

/**
 * `?interactive=1`: the composer keeps what you type and paste, and files added
 * (picked, dropped or pasted) show as ready chips at once. Preview-only wiring:
 * nothing is uploaded or sent.
 */
export function useInteractivePreview(
  composer: ComposerState,
  attachments: UseFileAttachmentsResult,
): { composer: ComposerState; attachments: UseFileAttachmentsResult } {
  const interactive = new URLSearchParams(window.location.search).get("interactive") === "1";
  const [value, setValue] = useState("");
  const [files, setFiles] = useState<FileAttachment[]>([]);
  const liveComposer = useMemo<ComposerState>(
    () =>
      interactive
        ? {
            ...composer,
            value,
            setValue,
            canSend: value.trim().length > 0 || files.length > 0,
            hasDraftContent: () => value.length > 0 || files.length > 0,
          }
        : composer,
    [composer, files.length, interactive, value],
  );
  const liveAttachments = useMemo<UseFileAttachmentsResult>(() => {
    if (!interactive) return attachments;
    const add = (incoming: Iterable<File>, extra: Partial<FileAttachment> = {}) =>
      setFiles((current) => [
        ...current,
        ...[...incoming].map((file, index) => ({
          id: `preview-file-${current.length + index}`,
          name: file.name,
          contentType: file.type || "application/octet-stream",
          sizeBytes: file.size,
          status: "ready" as const,
          ...extra,
        })),
      ]);
    return {
      ...emptyAttachments(),
      attachments: files,
      addFiles: add,
      remove: (id) => setFiles((current) => current.filter((file) => file.id !== id)),
      clear: () => setFiles([]),
    };
  }, [attachments, files, interactive]);
  return { composer: liveComposer, attachments: liveAttachments };
}

/** When the paused preview's pause began: its frozen clock reads 2m 14s. */
export const PREVIEW_PAUSED_AT = new Date(Date.now() - 3 * 60_000).toISOString();

export function previewSession(state: StackPreviewState): Session {
  const base = gallerySession();
  return gallerySession({
    status: state === "running" ? "running" : "idle",
    // Pause parks the running turn for Resume: idle, its turn still open.
    ...(state === "paused"
      ? {
          activeTurnId: "turn-working",
          effectiveControl: {
            ...base.effectiveControl,
            state: "paused",
            directState: "paused",
            controlVersion: 1,
            controlEtag: "preview-paused",
            primaryBlocker: {
              kind: "session",
              sessionId: base.id,
              displayName: "Paused here",
              actor: "preview",
              reason: null,
              changedAt: PREVIEW_PAUSED_AT,
              revision: 1,
            },
          },
        }
      : {}),
    backgroundCommandActivity:
      state === "running" || state === "all" ? { count: 1, state: "running" as const } : null,
    inputWait:
      state === "waiting" || state === "all"
        ? { reason: WAIT_REASON, deadlineAt: new Date(Date.now() + 47 * 60_000).toISOString() }
        : null,
  } as Partial<Session>);
}

export function previewGoal(state: StackPreviewState) {
  // `?goal=done`: a goal the agent already completed (its landmark is in the transcript).
  if (new URLSearchParams(window.location.search).get("goal") === "done") {
    return galleryGoal({
      status: "completed",
      text: "Make the status stack above the composer compact",
      evidence: "Status row shipped and verified in light and dark.",
    });
  }
  return state === "all"
    ? galleryGoal({
        text: "Make the status stack above the composer compact",
        continuation: {
          state: "blocked",
          reason: "held_for_input",
          holdReason: WAIT_REASON,
          wakeRevision: 1,
          observedRevision: 1,
          nextAttemptAt: new Date(Date.now() + 47 * 60_000).toISOString(),
          lastError: null,
        },
      })
    : galleryGoal(null);
}

/** The production ChatComposer with the session route's leading and model controls. */
export function PreviewComposer({
  composer,
  session,
  attachments,
  running,
}: {
  composer: ComposerState;
  session: Session;
  attachments: UseFileAttachmentsResult;
  running: boolean;
}) {
  const [model, setModel] = useState("opper/aws/claude-opus-5-5");
  const [effort, setEffort] = useState<IntelligenceEffort>("high");
  const [toolSelection, setToolSelection] = useState(galleryToolSelection);
  const [customizing, setCustomizing] = useState(false);
  return (
    <ChatComposer
      composer={composer}
      effectiveControl={session.effectiveControl}
      placeholder="Send a follow-up…"
      attachments={attachments}
      attachButtonClassName="hidden"
      running={running}
      transcription={{
        client: fixtureClient as never,
        workspaceId: GALLERY_WORKSPACE_ID,
        capability: VOICE_CAPABILITY,
        workspaceEnabled: true,
      }}
      controlsLeading={
        <ComposerMobilePlus
          fileUploadsEnabled
          servers={galleryToolServers}
          firstPartyTools={galleryFirstPartyTools}
          selection={toolSelection}
          connectorCustomizing={customizing}
          onConnectorCustomizingChange={setCustomizing}
          onToolSelectionChange={setToolSelection}
        />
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
    />
  );
}
