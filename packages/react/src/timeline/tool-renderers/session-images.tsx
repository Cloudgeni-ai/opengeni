import type { RetainedArtifactReference } from "@opengeni/sdk";
import { ImageIcon } from "lucide-react";
import { type ReactNode, useContext } from "react";
import { useOpenGeniText } from "../../messages/runtime";
import type { generatedImageReceipt } from "../parsers";
import type { ToolRendererProps } from "../registry";
import { useRetainedImageObjectUrl } from "../retained-image";
import {
  ActivityDisclosure,
  BodyNote,
  CompactActivityContext,
  MediaEmpty,
  MediaSkeleton,
  ScreenshotFigure,
  Thumbnail,
} from "../shared";
import { truncatePreview } from "../tool-presentation/text";
import { ICON_SIZE } from "./presented-row";

type RetainedSessionImageDisclosureProps = {
  artifact: RetainedArtifactReference;
  load: ToolRendererProps["loadRetainedArtifact"];
  title: string;
  caption: string;
  noun: "image" | "screenshot";
  icon: ReactNode;
  lightboxLabel: string;
  batched: string | null;
  failed: boolean;
  cancelled: boolean;
  filename?: string;
  defaultOpen?: boolean;
  children?: ReactNode;
};

export function RetainedSessionImageDisclosure(props: RetainedSessionImageDisclosureProps) {
  const compact = useContext(CompactActivityContext);
  // The rolling progress label has no screenshot loader by design. Do not run
  // the full image hook there: it would report the missing loader as an error.
  if (compact) {
    return (
      <ActivityDisclosure
        icon={props.icon}
        title={props.title}
        compactPreview={null}
        failed={props.failed}
        cancelled={props.cancelled}
      />
    );
  }
  return <LoadedRetainedSessionImageDisclosure {...props} />;
}

function LoadedRetainedSessionImageDisclosure({
  artifact,
  load,
  title,
  caption,
  noun,
  icon,
  lightboxLabel,
  batched,
  failed,
  cancelled,
  filename,
  defaultOpen,
  children,
}: RetainedSessionImageDisclosureProps) {
  const msg = useOpenGeniText();
  const state = useRetainedImageObjectUrl(artifact, load);
  const downloadFilename = filename ?? retainedImageFilename(artifact);
  const figure = {
    src: state.kind === "ready" ? state.url : "",
    caption,
    alt: caption,
    expandLabel: msg("timeline.toolRenderers.expandNoun", { noun }),
    lightboxLabel,
    downloadFilename,
  };

  return (
    <ActivityDisclosure
      icon={icon}
      iconTone={failed ? "failed" : state.kind === "ready" ? "accent" : "muted"}
      title={title}
      defaultOpen={defaultOpen}
      failed={failed}
      cancelled={cancelled}
      preview={
        state.kind === "loading"
          ? msg("timeline.toolRenderers.loadingRetainedNoun", { noun })
          : state.kind === "error"
            ? msg("timeline.toolRenderers.nounRetrievalFailed", { noun })
            : state.kind === "unavailable"
              ? `${noun} ${state.label}`
              : undefined
      }
      media={
        state.kind === "ready" ? (
          <Thumbnail {...figure} />
        ) : state.kind === "loading" ? (
          <MediaSkeleton />
        ) : (
          <MediaEmpty />
        )
      }
    >
      {state.kind === "ready" ? (
        <ScreenshotFigure {...figure} showCaption={caption !== title} />
      ) : state.kind === "loading" ? (
        <BodyNote>{msg("timeline.toolRenderers.loadingTheRetainedNoun", { noun })}</BodyNote>
      ) : state.kind === "unavailable" ? (
        <BodyNote>
          {noun === "screenshot"
            ? msg("timeline.toolRenderers.screenshot")
            : msg("timeline.toolRenderers.image")}{" "}
          {state.label}.
        </BodyNote>
      ) : (
        <ImageRetrievalError noun={noun} retry={state.retry} />
      )}
      {batched ? (
        <BodyNote>{msg("timeline.toolRenderers.batchedBatched", { batched })}</BodyNote>
      ) : null}
      {children}
    </ActivityDisclosure>
  );
}

function ImageRetrievalError({ noun = "image", retry }: { noun?: string; retry: () => void }) {
  const msg = useOpenGeniText();
  return (
    <BodyNote tone="error">
      {noun === "screenshot"
        ? msg("timeline.toolRenderers.screenshot")
        : msg("timeline.toolRenderers.image")}{" "}
      {msg("timeline.toolRenderers.retrievalFailed")}{" "}
      <button
        type="button"
        aria-label={msg("timeline.toolRenderers.retryNounRetrieval", { noun })}
        onClick={retry}
        className="underline underline-offset-2"
      >
        {msg("timeline.toolRenderers.retry")}
      </button>
    </BodyNote>
  );
}

export function GeneratedImageDisclosure({
  receipt,
  load,
  prompt,
  failed,
  cancelled,
}: {
  receipt: NonNullable<ReturnType<typeof generatedImageReceipt>>;
  load: ToolRendererProps["loadRetainedArtifact"];
  prompt: string;
  failed: boolean;
  cancelled: boolean;
}) {
  const msg = useOpenGeniText();
  const state = useRetainedImageObjectUrl(receipt.artifact, load);
  const dimensions = receipt.artifact.dimensions!;
  const title = failed
    ? msg("timeline.toolRenderers.imageGenerationFailed")
    : msg("timeline.toolRenderers.generatedImage");
  const caption =
    prompt ||
    msg("timeline.toolRenderers.generatedImageWidthHeight", {
      width: dimensions.width,
      height: dimensions.height,
    });
  return (
    <ActivityDisclosure
      icon={<ImageIcon className={ICON_SIZE} />}
      iconTone={failed ? "failed" : state.kind === "ready" ? "accent" : "muted"}
      title={title}
      defaultOpen={!failed && !cancelled}
      failed={failed}
      cancelled={cancelled}
      preview={
        state.kind === "loading"
          ? msg("timeline.toolRenderers.loadingImage")
          : state.kind === "error"
            ? msg("timeline.toolRenderers.imageRetrievalFailed")
            : state.kind === "unavailable"
              ? `image ${state.label}`
              : truncatePreview(prompt, 88) || `${dimensions.width}×${dimensions.height}`
      }
      media={
        state.kind === "ready" ? (
          <Thumbnail
            src={state.url}
            caption={caption}
            alt={caption}
            expandLabel={msg("timeline.toolRenderers.expandGeneratedImage")}
            lightboxLabel={msg("timeline.toolRenderers.generatedImage")}
          />
        ) : state.kind === "loading" ? (
          <MediaSkeleton />
        ) : (
          <MediaEmpty />
        )
      }
    >
      {state.kind === "ready" ? (
        <ScreenshotFigure
          src={state.url}
          caption={caption}
          alt={caption}
          expandLabel={msg("timeline.toolRenderers.expandGeneratedImage")}
          lightboxLabel={msg("timeline.toolRenderers.generatedImage")}
        />
      ) : state.kind === "loading" ? (
        <BodyNote>{msg("timeline.toolRenderers.loadingTheGeneratedImage")}</BodyNote>
      ) : state.kind === "unavailable" ? (
        <BodyNote>{msg("timeline.toolRenderers.imageLabel", { label: state.label })}</BodyNote>
      ) : (
        <ImageRetrievalError retry={state.retry} />
      )}
      <BodyNote>
        {dimensions.width}×{dimensions.height}
        {receipt.notice ? null : ` · ${receipt.sandboxPath}`}
      </BodyNote>
    </ActivityDisclosure>
  );
}

function retainedImageFilename(artifact: RetainedArtifactReference): string {
  const extension =
    artifact.contentType === "image/jpeg"
      ? "jpg"
      : artifact.contentType === "image/webp"
        ? "webp"
        : "png";
  return `${artifact.kind}-${artifact.artifactId}.${extension}`;
}
