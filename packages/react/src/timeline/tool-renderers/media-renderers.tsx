import { ImageIcon, VideoIcon } from "lucide-react";
import { tryParseJson } from "../../lib/format";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import {
  generatedImageReceipt,
  mediaPreviewFact,
  parseToolArgs,
  retainedScreenshotMetadata,
} from "../parsers";
import type { ToolRendererProps } from "../registry";
import {
  ActivityDisclosure,
  BodyNote,
  MediaEmpty,
  MediaSkeleton,
  PayloadBlock,
  ScreenshotFigure,
  Thumbnail,
} from "../shared";
import { pathBasename } from "../tool-presentation/patches";
import { truncatePreview } from "../tool-presentation/text";
import { GenericRenderer } from "./generic-renderers";
import { ICON_SIZE, RunningPreview } from "./presented-row";
import { GeneratedImageDisclosure, RetainedSessionImageDisclosure } from "./session-images";

export function GeneratedImageRenderer({ item, loadRetainedArtifact }: ToolRendererProps) {
  const msg = useOpenGeniText();
  const args = parseToolArgs(item.arguments);
  const prompt = typeof args.prompt === "string" ? args.prompt : "";
  const raw =
    item.raw && typeof item.raw === "object" && !Array.isArray(item.raw)
      ? (item.raw as Record<string, unknown>)
      : null;
  // Function tools settle through agent.toolCall.output; OpenAI's hosted image
  // call is already complete on agent.toolCall.created and carries the compact
  // receipt in raw.output. Both paths deliberately converge on one renderer.
  const receipt = generatedImageReceipt(item.output) ?? generatedImageReceipt(raw?.output);
  if (item.status === "running") {
    return (
      <ActivityDisclosure
        icon={<ImageIcon className={ICON_SIZE} />}
        iconTone="running"
        title={msg("timeline.toolRenderers.generatingImage")}
        running
        preview={
          <RunningPreview>
            {truncatePreview(prompt, 72) || msg("timeline.toolRenderers.creating")}
          </RunningPreview>
        }
        media={<MediaSkeleton />}
      >
        {prompt ? <BodyNote>{prompt}</BodyNote> : null}
      </ActivityDisclosure>
    );
  }
  if (!receipt) return <GenericRenderer item={item} />;
  return (
    <GeneratedImageDisclosure
      receipt={receipt}
      load={loadRetainedArtifact}
      prompt={prompt}
      failed={item.status === "failed"}
      cancelled={item.status === "cancelled"}
    />
  );
}

export function GeneratedVideoRenderer({ item }: ToolRendererProps) {
  const msg = useOpenGeniText();
  const args = parseToolArgs(item.arguments);
  const prompt = typeof args.prompt === "string" ? args.prompt : "";
  const parsedOutput = typeof item.output === "string" ? tryParseJson(item.output) : item.output;
  const accepted =
    parsedOutput &&
    typeof parsedOutput === "object" &&
    !Array.isArray(parsedOutput) &&
    (parsedOutput as Record<string, unknown>).status === "accepted";
  const failed = item.status === "failed";
  const cancelled = item.status === "cancelled";
  const running = item.status === "running";
  return (
    <ActivityDisclosure
      icon={<VideoIcon className={ICON_SIZE} />}
      iconTone={failed ? "failed" : running ? "running" : accepted ? "accent" : "muted"}
      title={
        running
          ? msg("timeline.toolRenderers.startingVideoGeneration")
          : accepted
            ? msg("timeline.toolRenderers.generatingVideo")
            : msg("timeline.toolRenderers.generateVideo")
      }
      running={running}
      failed={failed}
      cancelled={cancelled}
      preview={
        truncatePreview(prompt, 88) ||
        (accepted ? msg("timeline.toolRenderers.requestAccepted") : undefined)
      }
    >
      {prompt ? <BodyNote>{prompt}</BodyNote> : null}
      {accepted ? (
        <BodyNote>{msg("timeline.toolRenderers.theVideoWillAppearHere")}</BodyNote>
      ) : item.output !== undefined ? (
        <PayloadBlock label={msg("timeline.toolRenderers.output")} value={item.output} />
      ) : null}
    </ActivityDisclosure>
  );
}

/* ---- web_search ------------------------------------------------------------ */

/* ---- view_image ------------------------------------------------------------ */

// Fragments of the tool's own (English) error output; matched, never displayed.
const VIEW_IMAGE_ERRORS = (msg: OpenGeniText) => [
  msg("timeline.toolRenderers.wasNotFound"),
  msg("timeline.toolRenderers.isNotAFile"),
  msg("timeline.toolRenderers.exceededTheAllowedSize"),
  msg("timeline.toolRenderers.isNotASupportedImage"),
  msg("timeline.toolRenderers.unableToReadImage"),
];

export function ViewImageRenderer({ item, loadRetainedScreenshot }: ToolRendererProps) {
  const msg = useOpenGeniText();
  const args = parseToolArgs(item.arguments);
  const path = typeof args.path === "string" ? args.path : "";
  const out = item.output;
  const text = typeof out === "string" ? out : "";
  const retained = retainedScreenshotMetadata(out);
  const omittedMedia = mediaPreviewFact(out);

  if (item.status === "running") {
    return (
      <ActivityDisclosure
        icon={<ImageIcon className={ICON_SIZE} />}
        iconTone="running"
        title={msg("timeline.toolRenderers.viewPathbasename", { pathBasename: pathBasename(path) })}
        running
        preview={<RunningPreview>{msg("timeline.toolRenderers.reading")}</RunningPreview>}
        media={<MediaSkeleton />}
      >
        <BodyNote>{msg("timeline.toolRenderers.readingImage")}</BodyNote>
      </ActivityDisclosure>
    );
  }

  const viewFailed = item.status === "failed";
  const viewCancelled = item.status === "cancelled";

  if (retained) {
    const title = msg("timeline.toolRenderers.viewedPathbasename", {
      pathBasename: pathBasename(path),
    });
    if (!retained.available) {
      const state =
        retained.reason === "expired" || retained.reason === "deleted"
          ? retained.reason
          : "unavailable";
      return (
        <ActivityDisclosure
          icon={<ImageIcon className={ICON_SIZE} />}
          iconTone={viewFailed ? "failed" : "muted"}
          title={`${title} · ${state}`}
          failed={viewFailed}
          cancelled={viewCancelled}
          preview={`image ${state}`}
          media={<MediaEmpty />}
        >
          <BodyNote tone={viewFailed ? "error" : undefined}>
            {msg("timeline.toolRenderers.imageStateReplaceall", {
              state,
              replaceAll: retained.reason.replaceAll("_", " "),
            })}
          </BodyNote>
        </ActivityDisclosure>
      );
    }
    return (
      <RetainedSessionImageDisclosure
        artifact={retained}
        load={loadRetainedScreenshot}
        title={title}
        caption={path || title}
        noun="image"
        icon={<ImageIcon className={ICON_SIZE} />}
        lightboxLabel={msg("timeline.toolRenderers.image")}
        batched={null}
        failed={viewFailed}
        cancelled={viewCancelled}
      />
    );
  }

  const errMatch = VIEW_IMAGE_ERRORS(msg).find((p) => text.includes(p));
  if (errMatch) {
    const tooBig = text.includes("exceeded the allowed size");
    return (
      <ActivityDisclosure
        icon={<ImageIcon className={ICON_SIZE} />}
        iconTone="failed"
        title={msg("timeline.toolRenderers.viewPathbasename", { pathBasename: pathBasename(path) })}
        chip={{
          tone: "bad",
          text: tooBig ? msg("timeline.toolRenderers.tooLarge") : msg("timeline.chip.error"),
        }}
        preview={text}
      >
        <BodyNote tone="error">{text}</BodyNote>
      </ActivityDisclosure>
    );
  }
  if (text.startsWith("OpenAI file reference:")) {
    return (
      <ActivityDisclosure
        icon={<ImageIcon className={ICON_SIZE} />}
        iconTone={viewFailed ? "failed" : "muted"}
        title={msg("timeline.toolRenderers.viewedPathbasename", {
          pathBasename: pathBasename(path),
        })}
        failed={viewFailed}
        cancelled={viewCancelled}
        preview={path}
      >
        <BodyNote>{text}</BodyNote>
      </ActivityDisclosure>
    );
  }
  if (omittedMedia) {
    return (
      <ActivityDisclosure
        icon={<ImageIcon className={ICON_SIZE} />}
        iconTone={viewFailed ? "failed" : "muted"}
        title={msg("timeline.toolRenderers.viewedPathbasenameImageOmittedNot", {
          pathBasename: pathBasename(path),
        })}
        failed={viewFailed}
        cancelled={viewCancelled}
        preview={msg("timeline.toolRenderers.inlineImageOmittedNotRetained")}
        media={<MediaEmpty />}
      >
        <BodyNote>
          {msg("timeline.toolRenderers.theInlineMediatypeOutputWas", {
            mediaType: omittedMedia.mediaType,
          })}
        </BodyNote>
      </ActivityDisclosure>
    );
  }
  if (text.includes("No image data")) {
    return (
      <ActivityDisclosure
        icon={<ImageIcon className={ICON_SIZE} />}
        iconTone={viewFailed ? "failed" : "muted"}
        title={msg("timeline.toolRenderers.viewedPathbasename", {
          pathBasename: pathBasename(path),
        })}
        failed={viewFailed}
        cancelled={viewCancelled}
        preview={msg("timeline.toolRenderers.noImage")}
      >
        <BodyNote>
          {viewFailed
            ? msg("timeline.toolRenderers.viewImageFailedNoImage")
            : viewCancelled
              ? msg("timeline.toolRenderers.viewImageInterrupted")
              : msg("timeline.toolRenderers.noImageTheSandboxSession")}
        </BodyNote>
      </ActivityDisclosure>
    );
  }
  if (text.startsWith("data:")) {
    return (
      <ActivityDisclosure
        icon={<ImageIcon className={ICON_SIZE} />}
        iconTone={viewFailed ? "failed" : "accent"}
        title={msg("timeline.toolRenderers.viewedPathbasename", {
          pathBasename: pathBasename(path),
        })}
        failed={viewFailed}
        cancelled={viewCancelled}
        media={<Thumbnail src={text} caption={path} alt={path} />}
      >
        <ScreenshotFigure src={text} caption={path} alt={path} />
      </ActivityDisclosure>
    );
  }
  return <GenericRenderer item={item} />;
}
