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
import { t } from "../../lib/console-text";

/** Pages larger than this are offered as a download instead. */
export const HTML_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;

/**
 * The page's text: the content type's charset when the browser knows it (a
 * UTF-16 byte order mark wins), otherwise UTF-8.
 */
export function decodeHtmlPage(bytes: Uint8Array, contentType: string): string {
  const bom =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? "utf-16le"
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? "utf-16be"
        : null;
  const declared = /;\s*charset\s*=\s*"?([^";\s]+)/iu.exec(contentType)?.[1];
  for (const label of [bom, declared]) {
    if (!label) continue;
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      // An unknown label: try the next.
    }
  }
  return new TextDecoder("utf-8").decode(bytes);
}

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
  const [fullScreen, setFullScreen] = useState(false);
  // A file is a page, not an app: its frame's controls say so.
  const pageLabels = useMemo(
    () => ({
      reloadSite: t("artifacts.artifactChrome.reloadPage"),
      openFullScreen: t("artifacts.artifactChrome.openPageFullScreen"),
    }),
    [],
  );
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
  const html = useMemo(
    () => (bytes ? decodeHtmlPage(bytes, artifact.contentType) : undefined),
    [bytes, artifact.contentType],
  );
  // Highlighting has the text view's limits; a larger page shows plain source.
  const highlighted = useMemo(() => {
    if (!bytes) return false;
    try {
      decodeRetainedText(bytes);
      return true;
    } catch {
      return false;
    }
  }, [bytes]);
  if (!result || result.client !== client)
    return (
      <p role="status" className="p-4 text-sm">
        Loading preview…
      </p>
    );
  if (result.error || html === undefined)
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
  const showPage = (
    <Button variant="ghost" size="sm" onClick={() => setView("page")}>
      <EyeIcon aria-hidden="true" />
      View page
    </Button>
  );
  return (
    <>
      {view === "source" ? (
        highlighted ? (
          <RetainedTextView text={html} filename={filename ?? "page.html"} leading={showPage} />
        ) : (
          <div className="min-w-0">
            <div className="px-3 pb-2">{showPage}</div>
            <pre
              tabIndex={0}
              aria-label="File contents"
              className="max-h-[560px] overflow-auto whitespace-pre-wrap break-words p-3 font-og-mono text-xs"
            >
              {html}
            </pre>
          </div>
        )
      ) : null}
      {/* Kept mounted under the source, so the page keeps its place (a deck its slide). */}
      <div hidden={view === "source"} className={fill ? "h-full" : undefined}>
        <ArtifactLabelsProvider labels={pageLabels}>
          <ArtifactSandbox
            // Full screen names the saved file (not chat text), so a page can't pass for the console.
            title={filename ?? title}
            showTitle={fullScreen}
            showLiveStatus={false}
            showFullScreen={!fill}
            fullScreen={fullScreen}
            onFullScreenChange={setFullScreen}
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
                className="h-8 px-2 text-og-fg-muted hover:text-og-fg"
                onClick={() => setView("source")}
              >
                <CodeIcon className="mr-2 size-3.5" aria-hidden="true" />
                View source
              </ArtifactButton>
            }
          />
        </ArtifactLabelsProvider>
      </div>
    </>
  );
}
