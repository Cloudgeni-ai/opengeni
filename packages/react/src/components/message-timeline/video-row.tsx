import type { MediaGenerationResult } from "@opengeni/sdk";
import { CheckCircle2Icon, PlayIcon, XCircleIcon } from "lucide-react";
import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import type { VideoArtifactPlaybackLoader } from "../../timeline";
import { useEntranceAnimation } from "../../timeline/entrance";
import { GeneratedVideoPlayer } from "../generated-video-player";

export function VideoGenerationResultRow({
  result,
  loadVideoArtifactPlayback,
  compact = false,
}: {
  result: MediaGenerationResult;
  loadVideoArtifactPlayback?: VideoArtifactPlaybackLoader | undefined;
  compact?: boolean | undefined;
}) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  if (result.status !== "ready") {
    return (
      <div
        className={cn(
          enter && "animate-og-enter",
          "mx-auto w-full max-w-lg rounded-og-md border border-og-status-failed/30 bg-og-status-failed/5 px-3.5 py-3",
        )}
      >
        <div className="flex items-center gap-2 text-og-sm font-medium text-og-status-failed">
          <XCircleIcon aria-hidden className="size-4" />
          {t("messageTimeline.videoGenerationFailed")}
        </div>
        <p className="mt-1 text-og-sm leading-5 text-og-fg-muted">{result.boundedPublicReason}</p>
      </div>
    );
  }
  const { receipt } = result;
  const facts = receipt.video;
  return (
    <section
      aria-label={t("messageTimeline.generatedVideo")}
      className={cn(
        enter && "animate-og-enter",
        "mx-auto w-full max-w-2xl overflow-hidden rounded-og-lg border border-og-border bg-og-surface-1 shadow-og-tw-sm",
        compact && "max-w-lg",
      )}
    >
      {loadVideoArtifactPlayback ? (
        <GeneratedVideoPlayer
          receipt={receipt}
          loadPlaybackSource={loadVideoArtifactPlayback}
          className="rounded-none border-0 shadow-none"
        />
      ) : (
        <div className="flex aspect-video items-center justify-center bg-og-surface-2 text-og-fg-subtle">
          <PlayIcon aria-hidden className="size-6" />
        </div>
      )}
      <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
        <div className="min-w-0">
          <p className="text-og-sm font-medium text-og-fg">{t("messageTimeline.generatedVideo")}</p>
          <p className="truncate text-og-xs text-og-fg-subtle">
            {facts.width}×{facts.height} · {formatVideoDuration(facts.durationSeconds)}
            {facts.hasAudio ? " · Audio" : ""}
          </p>
        </div>
        <CheckCircle2Icon
          aria-label={t("messageTimeline.ready")}
          className="size-4 shrink-0 text-og-status-idle"
        />
      </div>
    </section>
  );
}

function formatVideoDuration(seconds: number): string {
  return `${Math.round(seconds * 10) / 10}s`;
}
