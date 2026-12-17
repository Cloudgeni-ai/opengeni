import { Component, type ReactNode, useEffect, useState } from "react";
import type { RetainedArtifactReference } from "@opengeni/sdk";
import { PierreFile } from "../../../components/pierre-file";
import { LoadFailureNotice } from "../../../components/load-failure-notice";
import { isChunkLoadError } from "../../../lib/chunk-load-error";
import { enablePierreDiffs } from "../../../diffs";
import { useAppContext } from "../../app-context";
import { useAppearance } from "../../lib/appearance";
import { Button } from "../../../ui/button";
import { decodeRetainedText, TEXT_PREVIEW_MAX_BYTES } from "./retained-text-preview-policy";

// Highlighted file views load @pierre/diffs lazily, only where they render.
enablePierreDiffs();

class HighlightBoundary extends Component<
  { children: ReactNode; fallback: ReactNode },
  { failed: boolean; notLoaded: boolean }
> {
  state = { failed: false, notLoaded: false };
  static getDerivedStateFromError(error: unknown) {
    return { failed: true, notLoaded: isChunkLoadError(error) };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    // The plain text still shows; Reload brings back highlighting that didn't download.
    return this.state.notLoaded ? (
      <>
        <LoadFailureNotice />
        {this.props.fallback}
      </>
    ) : (
      this.props.fallback
    );
  }
}

export default function RetainedTextPreview({
  workspaceId,
  artifact: initialArtifact,
  filename,
}: {
  workspaceId: string;
  artifact: RetainedArtifactReference;
  filename?: string | undefined;
}) {
  // Receipt identity changes remount this component in RetainedFilePreview.
  const [artifact] = useState(initialArtifact);
  const { client } = useAppContext();
  const [result, setResult] = useState<{
    text?: string | undefined;
    error?: string | undefined;
    retry?: boolean | undefined;
    client: typeof client;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setResult(null);
    if (
      !Number.isSafeInteger(artifact.originalBytes) ||
      artifact.originalBytes < 0 ||
      artifact.originalBytes > TEXT_PREVIEW_MAX_BYTES
    ) {
      setResult({ error: "This file is too large for inline preview (256 KiB limit).", client });
      return;
    }
    void client
      .downloadRetainedArtifact(workspaceId, artifact, { signal: controller.signal })
      .then(({ bytes }) => {
        if (controller.signal.aborted) return;
        try {
          setResult({ text: decodeRetainedText(bytes), client });
        } catch (error) {
          setResult({ error: (error as Error).message, client });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setResult({ error: "Preview could not be loaded.", retry: true, client });
      });
    return () => controller.abort();
  }, [client, workspaceId, artifact, attempt]);
  if (!result || result.client !== client)
    return (
      <p role="status" className="p-4 text-sm">
        Loading preview…
      </p>
    );
  if (result.error)
    return (
      <div role="status" className="p-4 text-sm">
        {result.error}
        {result.retry && (
          <Button variant="ghost" size="sm" onClick={() => setAttempt((n) => n + 1)}>
            Retry preview
          </Button>
        )}
      </div>
    );
  if (!result.text)
    return (
      <p role="status" className="p-4 text-sm">
        This file is empty.
      </p>
    );
  return <RetainedTextView text={result.text} filename={filename} />;
}

/**
 * Read-only, highlighted source of a text file. `leading` replaces the
 * "Read-only source" label, for example with a way back to a rendered page.
 */
export function RetainedTextView({
  text,
  filename,
  leading,
}: {
  text: string;
  filename?: string | undefined;
  leading?: ReactNode | undefined;
}) {
  const [plain, setPlain] = useState(false);
  const theme = useAppearance().resolvedTheme;
  const source = (
    <pre
      tabIndex={0}
      aria-label="File contents"
      className="max-h-[560px] overflow-auto whitespace-pre-wrap break-words p-3 font-og-mono text-xs"
    >
      {text}
    </pre>
  );
  return (
    <div className="min-w-0">
      <div className="flex items-center justify-between px-3 pb-2 text-xs text-og-fg-muted">
        {leading ?? <span>Read-only source</span>}
        <Button variant="ghost" size="sm" onClick={() => setPlain((value) => !value)}>
          {plain ? "Code view" : "Plain text"}
        </Button>
      </div>
      <div className="max-h-[560px] overflow-auto" tabIndex={0} aria-label="File preview">
        {plain ? (
          source
        ) : (
          <HighlightBoundary fallback={source}>
            <PierreFile
              path={filename ?? "file.txt"}
              contents={text}
              themeType={theme}
              disableWorkerPool
              fallback={source}
            />
          </HighlightBoundary>
        )}
      </div>
    </div>
  );
}
