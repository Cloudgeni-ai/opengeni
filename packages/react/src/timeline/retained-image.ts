import { useCallback, useEffect, useRef, useState } from "react";
import type { RetainedArtifactReference } from "@opengeni/sdk";
import type { ToolRendererProps } from "./registry";
import { useOpenGeniText } from "../messages/runtime";
import { isTransientImageLoadError, useAutomaticImageRetry } from "../lib/image-load-recovery";
type RetainedImageState =
  | { kind: "loading" }
  | { kind: "ready"; url: string }
  | { kind: "unavailable"; label: string }
  | { kind: "error"; message: string; transient?: boolean };

export { isRetainedImageContentType } from "./presented-image";

export function useRetainedImageObjectUrl(
  artifact: RetainedArtifactReference,
  load: ToolRendererProps["loadRetainedArtifact"],
): RetainedImageState & { retry: () => void } {
  const t = useOpenGeniText();
  const [state, setState] = useState<RetainedImageState>({ kind: "loading" });
  const [retrievalAttempt, setRetrievalAttempt] = useState(0);
  // Retry only the immutable retained artifact; never issue a new capture or
  // rewrite the tool receipt/model history to repair a human preview.
  const retry = useCallback(() => setRetrievalAttempt((attempt) => attempt + 1), []);
  // A fetch that failed because the server was briefly unreachable tries
  // again by itself, keeping its fallback showing until the image loads.
  const quietRetry = useRef(false);
  useAutomaticImageRetry(state.kind === "error" && state.transient === true, () => {
    quietRetry.current = true;
    setRetrievalAttempt((attempt) => attempt + 1);
  });
  // Function outputs are commonly serialized JSON. Parsing them creates a new
  // object on every render, so depend on the immutable wire value rather than
  // object identity; otherwise the loader can refetch after its own setState.
  const artifactValue = retainedArtifactValue(artifact);
  const stableArtifactRef = useRef({ value: artifactValue, artifact });
  if (stableArtifactRef.current.value !== artifactValue) {
    stableArtifactRef.current = { value: artifactValue, artifact };
  }
  const stableArtifact = stableArtifactRef.current.artifact;
  useEffect(() => {
    const quiet = quietRetry.current;
    quietRetry.current = false;
    if (!load) {
      setState({
        kind: "unavailable",
        label: t("timeline.retainedImage.retrievalIsNotConfigured"),
      });
      return;
    }
    const controller = new AbortController();
    let objectUrl: string | null = null;
    if (!quiet) setState({ kind: "loading" });
    void load(stableArtifact, controller.signal)
      .then((source) => {
        if (controller.signal.aborted) return;
        if (!source) {
          setState({ kind: "unavailable", label: t("timeline.retainedImage.bytesAreUnavailable") });
          return;
        }
        if (!(source instanceof Uint8Array)) {
          if (!source.url.trim()) {
            setState({ kind: "unavailable", label: t("timeline.retainedImage.urlIsUnavailable") });
            return;
          }
          setState({ kind: "ready", url: source.url });
          return;
        }
        objectUrl = URL.createObjectURL(
          new Blob([source as unknown as BlobPart], { type: stableArtifact.contentType }),
        );
        setState({ kind: "ready", url: objectUrl });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const status =
          error && typeof error === "object" && "status" in error
            ? Number((error as { status?: unknown }).status)
            : null;
        setState(
          status === 404
            ? { kind: "unavailable", label: "deleted" }
            : status === 410
              ? { kind: "unavailable", label: t("timeline.retainedImage.expiredOrUnavailable") }
              : {
                  kind: "error",
                  message: t("timeline.retainedImage.retrievalFailed"),
                  transient: isTransientImageLoadError(error),
                },
        );
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [stableArtifact, load, retrievalAttempt, t]);
  return { ...state, retry };
}

function retainedArtifactValue(artifact: RetainedArtifactReference): string {
  return [
    artifact.artifactId,
    artifact.kind,
    artifact.contentType,
    artifact.originalBytes,
    artifact.sha256,
    artifact.retainedAt,
    artifact.dimensions?.width ?? "",
    artifact.dimensions?.height ?? "",
    artifact.retention.policy,
    artifact.retention.expiresAt ?? "",
    artifact.retrieval.method,
    artifact.retrieval.path,
    artifact.retrieval.acceptRanges,
    artifact.retrieval.maxRangeBytes,
  ].join("\0");
}
