import { CodeIcon, EyeIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { RetainedArtifactReference } from "@opengeni/sdk";
import {
  ArtifactButton,
  ArtifactLabelsProvider,
} from "../../../components/artifacts/artifact-chrome";
import { ArtifactSandbox } from "../../../components/artifacts/artifact-sandbox";
import { Button } from "../../../ui/button";
import { useAppContext } from "../../app-context";
import { useAppearance } from "../../lib/appearance";
import { RetainedTextView } from "./retained-text-preview";
import { decodeRetainedText } from "./retained-text-preview-policy";

/** Pages larger than this are offered as a download instead. */
export const HTML_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;

// A file is a page, not an app: its frame's controls say so.
const PAGE_LABELS = { reloadSite: "Reload", openFullScreen: "Full screen" };

/**
 * An HTML file, shown as the page it is. It renders exactly like an app's
 * HTML (`ArtifactSandbox`): in the opaque-origin sandboxed frame on the HTML
 * frame host, with no Site bridge, so the page reaches neither the console,
 * its cookies or tokens, nor the workspace. Its source is one click away.
 */
export default function RetainedHtmlPreview({
  workspaceId,
  artifact: initialArtifact,
  title,
  filename,
  height,
  fill,
}: {
  workspaceId: string;
  artifact: RetainedArtifactReference;
  title: string;
  filename?: string | undefined;
  /** Frame height in CSS pixels; the page's own size when omitted. */
  height?: number | undefined;
  /** Fill the parent's height (a whole-window view). */
  fill?: boolean | undefined;
}) {
  // Receipt identity changes remount this component in RetainedFilePreview.
  const [artifact] = useState(initialArtifact);
  const { client } = useAppContext();
  const theme = useAppearance().resolvedTheme;
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<"page" | "source">("page");
  const [result, setResult] = useState<{
    bytes?: Uint8Array | undefined;
    error?: string | undefined;
    retry?: boolean | undefined;
    client: typeof client;
  } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setResult(null);
    if (
      !Number.isSafeInteger(artifact.originalBytes) ||
      artifact.originalBytes < 0 ||
      artifact.originalBytes > HTML_PREVIEW_MAX_BYTES
    ) {
      setResult({ error: "This page is too large to show here. Download it to open it.", client });
      return;
    }
    void client
      .downloadRetainedArtifact(workspaceId, artifact, { signal: controller.signal })
      .then(({ bytes }) => {
        if (!controller.signal.aborted) setResult({ bytes, client });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setResult({ error: "Preview could not be loaded.", retry: true, client });
      });
    return () => controller.abort();
  }, [client, workspaceId, artifact, attempt]);
  const bytes = result?.client === client ? result.bytes : undefined;
  const html = useMemo(() => (bytes ? new TextDecoder("utf-8").decode(bytes) : undefined), [bytes]);
  // The highlighted source has the text view's own limits; the page has not.
  const source = useMemo(() => {
    if (!bytes) return undefined;
    try {
      return { text: decodeRetainedText(bytes), error: undefined };
    } catch (error) {
      return { text: undefined, error: (error as Error).message };
    }
  }, [bytes]);
  if (!result || result.client !== client)
    return (
      <p role="status" className="p-4 text-sm">
        Loading preview…
      </p>
    );
  if (result.error || html === undefined || source === undefined)
    return (
      <div role="status" className="p-4 text-sm">
        {result.error ?? "Preview could not be loaded."}
        {result.retry && (
          <Button variant="ghost" size="sm" onClick={() => setAttempt((n) => n + 1)}>
            Retry preview
          </Button>
        )}
      </div>
    );
  if (bytes?.byteLength === 0)
    return (
      <p role="status" className="p-4 text-sm">
        This file is empty.
      </p>
    );
  if (view === "source") {
    const showPage = (
      <Button variant="ghost" size="sm" onClick={() => setView("page")}>
        <EyeIcon aria-hidden="true" />
        View page
      </Button>
    );
    return source.text !== undefined ? (
      <RetainedTextView text={source.text} filename={filename ?? "page.html"} leading={showPage} />
    ) : (
      <div className="p-2 text-sm">
        {showPage}
        <p role="status" className="p-2">
          {source.error || "This file is empty."}
        </p>
      </div>
    );
  }
  return (
    <ArtifactLabelsProvider labels={PAGE_LABELS}>
      <ArtifactSandbox
        title={title}
        showTitle={false}
        showLiveStatus={false}
        html={html}
        height={height}
        fill={fill}
        className={fill ? "h-full rounded-none border-0" : undefined}
        loadingUntilPainted
        theme={theme}
        toolbarStart={
          <ArtifactButton
            variant="ghost"
            size="sm"
            className="h-8 px-2 text-fg-muted hover:text-fg"
            onClick={() => setView("source")}
          >
            <CodeIcon className="mr-2 size-3.5" aria-hidden="true" />
            View source
          </ArtifactButton>
        }
      />
    </ArtifactLabelsProvider>
  );
}
