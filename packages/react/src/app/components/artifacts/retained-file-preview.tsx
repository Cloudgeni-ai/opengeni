import { PdfPreviewSurface } from "../../lib/app-surfaces";
import { Link } from "../../lib/navigation";
import {
  Component,
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { RetainedArtifactReference } from "@opengeni/sdk";
import {
  createWorkspaceRetainedArtifactLoader,
  useLightboxGalleryItem,
  type LightboxGalleryEntry,
} from "../../../timeline";
import { isRetainedImageContentType } from "../../../artifacts";
import { useAppContext } from "../../app-context";
import { Button } from "../../../ui/button";
import { cn } from "../../lib/utils";
import {
  PRIVATE_FILE_PRESENTATION,
  DELETED_FILE_PRESENTATION,
  isDeletedFileLoadError,
  isPrivateFileLoadError,
} from "../../lib/retained-artifact-load-error";
import { InlineChatImage } from "./inline-chat-image";
import { DeferredChatMedia } from "../../../artifacts";
import { LoadFailureNotice } from "../../../components/load-failure-notice";
import { isChunkLoadError } from "../../../lib/chunk-load-error";
import { isRetainedTextPreview } from "./retained-text-preview-policy";
import {
  cachedRetainedArtifactLoader,
  cachedRetainedMetadata,
  retainedImageCache,
  retainedImageScope,
} from "./retained-image-cache";
const RetainedTextPreview = lazy(() => import("./retained-text-preview"));
const RetainedHtmlPreview = lazy(() => import("./retained-html-preview"));

/** A chat's inline HTML page: the frame, below its toolbar, within the chat slot. */
const INLINE_HTML_PREVIEW_HEIGHT = 300;

function mediaTypeEssence(contentType: string): string {
  return (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();
}

export function retainedPreviewKind(contentType: string, filename?: string) {
  // Older sandbox publications predate media MIME classification. Use only the
  // saved filename, never chat labels, and leave the integrity receipt unchanged.
  if (mediaTypeEssence(contentType) === "application/octet-stream" && filename) {
    const extension = filename.split(".").pop()?.toLowerCase();
    if (["mp4", "webm", "ogv"].includes(extension ?? "")) return "video";
    if (["mp3", "m4a", "ogg", "wav", "flac"].includes(extension ?? "")) return "audio";
    if (["html", "htm"].includes(extension ?? "")) return "html";
  }
  if (isRetainedImageContentType(contentType)) return "image";
  if (["video/mp4", "video/webm", "video/ogg"].includes(contentType)) return "video";
  if (
    ["audio/mpeg", "audio/mp4", "audio/ogg", "audio/wav", "audio/webm", "audio/flac"].includes(
      contentType,
    )
  )
    return "audio";
  if (contentType === "application/pdf") return "pdf";
  // A page renders in the same sandboxed frame as an app (RetainedHtmlPreview).
  if (mediaTypeEssence(contentType) === "text/html") return "html";
  return null;
}

/** The same authorized preview is used by the artifact page and chat. */
type PreviewProps = {
  workspaceId: string;
  artifact: RetainedArtifactReference;
  title: string;
  filename?: string | undefined;
  /** Explicit opt-in for the workbench; chat and other viewers stay unchanged. */
  workbenchTextPreview?: boolean | undefined;
  /** Let artifact pages size images and video to the window instead of the chat slot. */
  fullSize?: boolean | undefined;
  /** Fill the parent's height with a page (a whole-window viewer). */
  fill?: boolean | undefined;
};

export function RetainedFilePreview(props: PreviewProps) {
  const { accessKeyVersion } = useAppContext();
  if (!props.artifact.available) return <p role="status">Artifact unavailable.</p>;
  if (
    props.artifact.kind === "file" &&
    retainedPreviewKind(props.artifact.contentType, props.filename) === "html"
  )
    return (
      <Suspense fallback={<p role="status">Loading preview…</p>}>
        <RetainedHtmlPreview
          key={JSON.stringify([props.workspaceId, accessKeyVersion, props.artifact])}
          workspaceId={props.workspaceId}
          artifact={props.artifact}
          title={props.title}
          filename={props.filename}
          height={props.fullSize || props.fill ? undefined : INLINE_HTML_PREVIEW_HEIGHT}
          fill={props.fill}
        />
      </Suspense>
    );
  if (
    props.workbenchTextPreview &&
    props.artifact.kind === "file" &&
    isRetainedTextPreview(props.artifact.contentType, props.filename)
  )
    return (
      <Suspense fallback={<p role="status">Loading preview…</p>}>
        <RetainedTextPreview
          key={JSON.stringify([props.workspaceId, accessKeyVersion, props.artifact])}
          workspaceId={props.workspaceId}
          artifact={props.artifact}
          filename={props.filename}
        />
      </Suspense>
    );
  return (
    <RetainedFilePreviewBody
      key={JSON.stringify([props.workspaceId, accessKeyVersion, props.artifact])}
      {...props}
    />
  );
}

function RetainedFilePreviewBody({
  workspaceId,
  artifact: initialArtifact,
  title,
  filename,
  fullSize,
}: PreviewProps) {
  // The parent remounts on receipt changes, not object allocation on a rerender.
  const [artifact] = useState(initialArtifact);
  const { client, accessKeyVersion } = useAppContext();
  // Pages render only for files (RetainedFilePreview); other kinds download.
  const previewKind = retainedPreviewKind(artifact.contentType, filename);
  const kind = previewKind === "html" ? null : previewKind;
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState(false);
  const [source, setSource] = useState<{
    key: string;
    client: typeof client;
    url: string;
  } | null>(null);
  const key = `${workspaceId}:${artifact.artifactId}:${artifact.sha256}:${accessKeyVersion}:${retry}`;
  useEffect(() => {
    setSource(null);
    setFailed(false);
    if (!kind || kind === "image") return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void (async () => {
      // PDFs need an inline Blob rather than a storage URL with download disposition.
      const url =
        kind === "pdf"
          ? URL.createObjectURL(
              new Blob(
                [
                  (
                    await client.downloadRetainedArtifact(workspaceId, artifact, {
                      signal: controller.signal,
                    })
                  ).bytes as BlobPart,
                ],
                { type: "application/pdf" },
              ),
            )
          : artifact.kind === "generated_video"
            ? (
                await client.createVideoArtifactPlaybackSource(workspaceId, artifact.artifactId, {
                  signal: controller.signal,
                })
              ).url
            : (
                await client.createRetainedArtifactDownloadUrl(workspaceId, artifact, {
                  signal: controller.signal,
                })
              ).url;
      if (kind === "pdf") objectUrl = url;
      if (controller.signal.aborted) {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        return;
      }
      setSource({ key, client, url });
    })().catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [client, key, kind, workspaceId, artifact]);
  if (kind === "image")
    return (
      <InlineChatImage
        workspaceId={workspaceId}
        artifactId={artifact.artifactId}
        alt={title}
        viewer={fullSize}
      />
    );
  if (!kind)
    return (
      <p className="p-4 text-sm text-og-fg-muted">
        Preview is not available for this file. Download it to open it.
      </p>
    );
  if (failed)
    return (
      <div role="status" className="p-4 text-sm">
        Preview could not be loaded. Use the artifact action to open the file.{" "}
        <Button variant="ghost" size="sm" onClick={() => setRetry((n) => n + 1)}>
          Retry preview
        </Button>
      </div>
    );
  if (!source || source.key !== key || source.client !== client)
    return (
      <p role="status" className="p-4 text-sm">
        Loading preview…
      </p>
    );
  if (kind === "video")
    return (
      <video
        key={source.url}
        src={source.url}
        controls
        playsInline
        preload="metadata"
        aria-label={title}
        onError={() => setFailed(true)}
        className={cn(
          "w-full rounded-og-md",
          fullSize ? "max-h-[calc(100dvh-12rem)]" : "max-h-[480px]",
        )}
      />
    );
  if (kind === "audio")
    return (
      <audio
        key={source.url}
        src={source.url}
        controls
        preload="metadata"
        aria-label={title}
        onError={() => setFailed(true)}
        className="w-full"
      />
    );
  return (
    <PreviewErrorBoundary key={source.url}>
      <Suspense fallback={<p role="status">Loading PDF…</p>}>
        <PdfPreviewSurface key={source.url} url={source.url} title={title} />
      </Suspense>
    </PreviewErrorBoundary>
  );
}

class PreviewErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean; notLoaded: boolean }
> {
  state = { failed: false, notLoaded: false };
  static getDerivedStateFromError(error: unknown) {
    return { failed: true, notLoaded: isChunkLoadError(error) };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return this.state.notLoaded ? (
      <LoadFailureNotice />
    ) : (
      <p role="status">PDF preview unavailable. Download the file or reload to try again.</p>
    );
  }
}

export function InlineChatArtifact({
  workspaceId,
  artifactId,
  alt,
}: {
  workspaceId: string;
  artifactId: string;
  alt: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  useChatImageGalleryEntry(host, workspaceId, artifactId, alt);
  return (
    <div ref={host}>
      <DeferredChatMedia height={400} label={alt || "artifact"}>
        {/* One line about a file that can't be shown doesn't need the preview's room. */}
        <div className="h-[400px] overflow-auto has-[[data-og-settled]]:h-auto">
          <InlineArtifactBody
            key={`${workspaceId}:${artifactId}`}
            workspaceId={workspaceId}
            artifactId={artifactId}
            alt={alt}
          />
        </div>
      </DeferredChatMedia>
    </div>
  );
}

/**
 * Lets the lightbox page through every image in the chat, including ones that
 * have not scrolled into view yet. Reuses the page's retained-image cache.
 */
function useChatImageGalleryEntry(
  host: RefObject<HTMLElement | null>,
  workspaceId: string,
  artifactId: string,
  alt: string,
) {
  const { client, accessKeyVersion } = useAppContext();
  const entry = useMemo((): LightboxGalleryEntry => {
    const cache = retainedImageCache(client);
    const scope = retainedImageScope(accessKeyVersion, workspaceId, artifactId);
    const metadata = () =>
      cachedRetainedMetadata(cache, scope, () =>
        client.getRetainedArtifact(workspaceId, artifactId),
      );
    const load = cachedRetainedArtifactLoader(
      cache,
      accessKeyVersion,
      workspaceId,
      createWorkspaceRetainedArtifactLoader(client, workspaceId),
    );
    return {
      isImage: async () => {
        const artifact = await metadata();
        return artifact.available && isRetainedImageContentType(artifact.contentType);
      },
      load: async () => {
        const artifact = await metadata();
        if (!artifact.available || !isRetainedImageContentType(artifact.contentType)) return null;
        const source = await load(artifact, new AbortController().signal);
        if (!source) return null;
        if (!(source instanceof Uint8Array))
          return source.url.trim() ? { src: source.url, caption: alt || undefined } : null;
        const url = URL.createObjectURL(
          new Blob([source as unknown as BlobPart], {
            type: artifact.contentType,
          }),
        );
        return {
          src: url,
          caption: alt || undefined,
          label: "Image",
          release: () => URL.revokeObjectURL(url),
        };
      },
    };
  }, [client, accessKeyVersion, workspaceId, artifactId, alt]);
  useLightboxGalleryItem(host, entry);
}

function InlineArtifactBody({
  workspaceId,
  artifactId,
  alt,
}: {
  workspaceId: string;
  artifactId: string;
  alt: string;
}) {
  const { client, accessKeyVersion } = useAppContext();
  const [retry, setRetry] = useState(0);
  const [loaded, setLoaded] = useState<{
    client: typeof client;
    accessKeyVersion: number;
    artifact?: RetainedArtifactReference | undefined;
    filename?: string | undefined;
    error?: boolean | undefined;
    /** Deleted, or someone else's Only me file: say so, with nothing to try again. */
    settled?: { title: string; description: string } | undefined;
  } | null>(null);
  useEffect(() => {
    let active = true;
    setLoaded(null);
    void client
      .getRetainedArtifact(workspaceId, artifactId)
      .then(async (artifact) => {
        if (!active) return;
        if (!artifact.available || artifact.artifactId !== artifactId) {
          setLoaded({ client, accessKeyVersion, error: true });
          return;
        }
        // Legacy binary publications need their authorized saved filename, not
        // model-authored alt text, to share the panel's media classification;
        // a page needs it to name itself in full screen.
        const essence = mediaTypeEssence(artifact.contentType);
        const file =
          artifact.kind === "file" &&
          (essence === "application/octet-stream" || essence === "text/html")
            ? await client.getFile(workspaceId, artifactId).catch(() => null)
            : null;
        if (active)
          setLoaded({
            client,
            accessKeyVersion,
            artifact,
            filename:
              file?.id === artifactId && file.workspaceId === workspaceId
                ? file.filename
                : undefined,
          });
      })
      .catch((error: unknown) => {
        if (!active) return;
        setLoaded({
          client,
          accessKeyVersion,
          error: true,
          ...(isPrivateFileLoadError(error)
            ? { settled: PRIVATE_FILE_PRESENTATION }
            : isDeletedFileLoadError(error)
              ? { settled: DELETED_FILE_PRESENTATION }
              : {}),
        });
      });
    return () => {
      active = false;
    };
  }, [client, accessKeyVersion, workspaceId, artifactId, retry]);
  const current =
    loaded?.client === client && loaded.accessKeyVersion === accessKeyVersion ? loaded : null;
  return (
    <div className="my-2 min-w-0">
      {!current ? (
        <p role="status">Loading artifact…</p>
      ) : current.artifact ? (
        <RetainedFilePreview
          workspaceId={workspaceId}
          artifact={current.artifact}
          filename={current.filename}
          title={alt || "Artifact"}
        />
      ) : current.settled ? (
        <p role="status" data-og-settled="" className="text-sm">
          <span className="font-medium text-og-fg">{current.settled.title}.</span>{" "}
          <span className="text-og-fg-muted">{current.settled.description}</span>
        </p>
      ) : (
        <p role="status">
          Artifact unavailable.{" "}
          <Button variant="ghost" size="sm" onClick={() => setRetry((n) => n + 1)}>
            Retry
          </Button>
        </p>
      )}
      {/* Images open in the lightbox on click; other files keep a way to open them. */}
      {!current ||
      current.settled ||
      (current.artifact &&
        retainedPreviewKind(current.artifact.contentType, current.filename) === "image") ? null : (
        <Link
          to="/workspaces/$workspaceId/artifacts/files/$artifactId"
          params={{ workspaceId, artifactId }}
          className="text-sm underline"
        >
          Open {alt || "artifact"} in Artifacts
        </Link>
      )}
    </div>
  );
}
