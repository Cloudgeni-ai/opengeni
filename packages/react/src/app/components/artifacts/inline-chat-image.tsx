import { useEffect, useMemo, useRef, useState } from "react";
import type { RetainedArtifactMetadata, RetainedArtifactReference } from "@opengeni/sdk";
import {
  isTransientImageLoadError,
  useAutomaticImageRetry,
  useImageLoadRecovery,
} from "../../../lib/image-load-recovery";
import { isRetainedImageContentType, useRetainedImageObjectUrl } from "../../../artifacts";
import { createWorkspaceRetainedArtifactLoader, useLightboxOptional } from "../../../timeline";
import { useAppContext } from "../../app-context";
import { Button } from "../../../ui/button";
import { Link } from "../../lib/navigation";
import { isDeletedFileLoadError } from "../../lib/retained-artifact-load-error";
import { DeferredChatMedia } from "../../../artifacts";
import {
  cachedRetainedArtifactLoader,
  cachedRetainedMetadata,
  retainedImageCache,
  retainedImageScope,
} from "./retained-image-cache";

const CHAT_IMAGE_HEIGHT = 360;

type InlineChatImageProps = {
  workspaceId: string;
  artifactId: string;
  alt: string;
  /** Non-interactive image for a surrounding catalog link; no nested controls. */
  thumbnail?: boolean | undefined;
  /** Full artifact viewer uses the page width instead of the fixed chat slot. */
  viewer?: boolean | undefined;
  showArtifactLink?: boolean | undefined;
  fromSession?: string | undefined;
};

export function InlineChatImage(props: InlineChatImageProps) {
  if (props.thumbnail || props.viewer) return <InlineChatImageBody {...props} />;
  return (
    <DeferredChatMedia
      key={`${props.workspaceId}:${props.artifactId}`}
      height={CHAT_IMAGE_HEIGHT}
      label={props.alt || "image"}
    >
      {/* Metadata must not change the height reserved before viewport entry. */}
      <div
        className="flex w-full min-w-0 flex-col overflow-hidden rounded-og-md"
        style={{ height: CHAT_IMAGE_HEIGHT }}
      >
        <InlineChatImageBody {...props} />
      </div>
    </DeferredChatMedia>
  );
}

function InlineChatImageBody({
  workspaceId,
  artifactId,
  alt,
  thumbnail = false,
  viewer = false,
  showArtifactLink = false,
  fromSession,
}: InlineChatImageProps) {
  const { client, accessKeyVersion } = useAppContext();
  const cache = retainedImageCache(client);
  const scope = retainedImageScope(accessKeyVersion, workspaceId, artifactId);
  // A remount (tab switch, search, scroll) starts from what this page already has.
  const [loaded, setLoaded] = useState<{
    client: typeof client;
    workspaceId: string;
    accessKeyVersion: number;
    artifact: RetainedArtifactReference;
  } | null>(() => {
    const artifact = cache.peek<RetainedArtifactMetadata>(`${scope}meta`);
    return artifact && usableImage(artifact, artifactId)
      ? { client, workspaceId, accessKeyVersion, artifact }
      : null;
  });
  // "transient": the server couldn't be reached; it is asked again by itself.
  const [error, setError] = useState<false | "transient" | "deleted" | "final">(false);
  const [retry, setRetry] = useState(0);
  const quietRetry = useRef(false);
  useAutomaticImageRetry(error === "transient", () => {
    quietRetry.current = true;
    setRetry((v) => v + 1);
  });
  useEffect(() => {
    let active = true;
    const quiet = quietRetry.current;
    quietRetry.current = false;
    if (!quiet) setError(false);
    void cachedRetainedMetadata(retainedImageCache(client), scope, () =>
      client.getRetainedArtifact(workspaceId, artifactId),
    )
      .then((artifact) => {
        if (!active) return;
        if (!usableImage(artifact, artifactId)) {
          setError("final");
          return;
        }
        setError(false);
        setLoaded((current) =>
          current?.artifact === artifact &&
          current.client === client &&
          current.workspaceId === workspaceId &&
          current.accessKeyVersion === accessKeyVersion
            ? current
            : { client, workspaceId, accessKeyVersion, artifact },
        );
      })
      .catch((cause: unknown) => {
        if (active)
          setError(
            isTransientImageLoadError(cause)
              ? "transient"
              : isDeletedFileLoadError(cause)
                ? "deleted"
                : "final",
          );
      });
    return () => {
      active = false;
    };
  }, [client, workspaceId, accessKeyVersion, artifactId, scope, retry]);
  const load = useMemo(
    () =>
      cachedRetainedArtifactLoader(
        retainedImageCache(client),
        accessKeyVersion,
        workspaceId,
        createWorkspaceRetainedArtifactLoader(client, workspaceId),
      ),
    [client, workspaceId, accessKeyVersion],
  );
  // Retry means "fetch again": never answer it from the cache.
  const retryFresh = () => {
    cache.forget(scope);
    setLoaded(null);
    setRetry((v) => v + 1);
  };
  if (error === "deleted")
    return (
      <span role="status" className="max-w-full break-words p-2 text-sm text-og-fg-muted">
        {alt ? `${alt} was deleted.` : "This image was deleted."}
      </span>
    );
  if (error)
    return (
      <span role="status" className="max-w-full break-words p-2 text-sm">
        {alt || "Image"} unavailable.{" "}
        {!thumbnail ? (
          <Button variant="ghost" size="sm" onClick={retryFresh}>
            Retry
          </Button>
        ) : null}
      </span>
    );
  if (
    !loaded ||
    loaded.client !== client ||
    loaded.workspaceId !== workspaceId ||
    loaded.accessKeyVersion !== accessKeyVersion ||
    loaded.artifact.artifactId !== artifactId
  )
    return (
      <span role="status" className="p-2 text-xs text-og-fg-subtle">
        Loading image…
      </span>
    );
  const image = (
    <LoadedImage
      key={`${workspaceId}:${artifactId}:${retry}`}
      artifact={loaded.artifact}
      load={load}
      alt={alt}
      thumbnail={thumbnail}
      viewer={viewer}
      onRetry={retryFresh}
    />
  );
  return (
    <>
      {thumbnail ? (
        image
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center">{image}</div>
      )}
      {showArtifactLink && !thumbnail ? (
        <Link
          to="/workspaces/$workspaceId/artifacts/files/$artifactId"
          params={{ workspaceId, artifactId }}
          search={fromSession ? { fromSession } : {}}
          className="mt-1 inline-flex min-h-9 shrink-0 items-center text-xs og-link text-og-fg-muted hover:text-og-fg focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent"
        >
          Open in Artifacts
        </Link>
      ) : null}
    </>
  );
}

function usableImage(
  artifact: RetainedArtifactMetadata,
  artifactId: string,
): artifact is RetainedArtifactReference {
  return (
    artifact.available &&
    artifact.artifactId === artifactId &&
    isRetainedImageContentType(artifact.contentType)
  );
}

function LoadedImage({
  artifact,
  load,
  alt,
  onRetry,
  thumbnail,
  viewer,
}: {
  artifact: RetainedArtifactReference;
  load: ReturnType<typeof createWorkspaceRetainedArtifactLoader>;
  alt: string;
  onRetry: () => void;
  thumbnail: boolean;
  viewer: boolean;
}) {
  const state = useRetainedImageObjectUrl(artifact, load);
  const lightbox = useLightboxOptional();
  const { failed, onError } = useImageLoadRecovery(state.kind === "ready" ? state.url : null);
  if (state.kind === "loading")
    return (
      <span role="status" className="p-2 text-xs text-og-fg-subtle">
        Loading image…
      </span>
    );
  if (state.kind !== "ready" || failed)
    return (
      <span role="status" className="max-w-full break-words p-2 text-sm">
        {alt || "Image"} unavailable.{" "}
        {!thumbnail ? (
          <Button variant="ghost" size="sm" onClick={onRetry}>
            Retry
          </Button>
        ) : null}
      </span>
    );
  const image = (
    <img
      src={state.url}
      alt={alt}
      loading="lazy"
      width={artifact.dimensions?.width}
      height={artifact.dimensions?.height}
      className={
        thumbnail
          ? "h-full w-full object-contain"
          : viewer
            ? "block h-auto max-h-[calc(100dvh-12rem)] w-full min-w-0 rounded-og-md object-contain"
            : "h-full w-full min-w-0 rounded-og-md object-contain"
      }
      onError={onError}
    />
  );
  return lightbox && !thumbnail ? (
    <button
      type="button"
      aria-label={`Expand ${alt || "image"}`}
      className={`block w-full min-w-0 cursor-zoom-in rounded-og-md outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40 focus-visible:ring-offset-2 focus-visible:ring-offset-og-bg ${viewer ? "" : "h-full"}`}
      onClick={(event) => lightbox.open(state.url, alt, event.currentTarget, "Image")}
    >
      {image}
    </button>
  ) : (
    image
  );
}
