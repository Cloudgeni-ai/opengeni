import type { EditableArtifactSession } from "@opengeni/sdk/editable-artifacts";
import { ChevronDownIcon, DownloadIcon, LoaderCircleIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { saveBlob } from "../../app/lib/save-blob";
import { StableLabel } from "../../lib/stable-label";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../ui/dropdown-menu";
import { ArtifactButton } from "./artifact-chrome";
import { useArtifactSubmissions } from "./artifact-submissions";
import { useEditableArtifactView } from "./editable-artifact-ui";
import { useOpenGeniText } from "../../messages/runtime";

/** Host-authenticated export of the saved native head as one file format. */
export type EditableArtifactDownload = (signal: AbortSignal) => Promise<Blob>;
export type EditableArtifactDownloadFormat = "xlsx" | "docx" | "pptx";
type DownloadFileFormat = EditableArtifactDownloadFormat | "pdf";

const LABELS = {
  xlsx: {
    download: "artifacts.spreadsheetDownload.download",
    preparing: "artifacts.spreadsheetDownload.preparing",
    failed: "artifacts.spreadsheetDownload.downloadFailedTryAgain",
    title: "artifacts.spreadsheetDownload.downloadWorkbookAsXlsx",
    titleWithPdf: "artifacts.spreadsheetDownload.downloadWorkbookAsXlsx",
    wait: "artifacts.spreadsheetDownload.waitForWorkbookChangesTo",
    fallbackName: "artifacts.spreadsheetDownload.workbook",
    formatName: "artifacts.artifactDownload.formatSpreadsheet",
  },
  docx: {
    download: "artifacts.artifactDownload.download",
    preparing: "artifacts.artifactDownload.preparing",
    failed: "artifacts.artifactDownload.downloadFailedTryAgain",
    title: "artifacts.artifactDownload.downloadDocumentAsDocx",
    titleWithPdf: "artifacts.artifactDownload.downloadDocumentAsDocxOrPdf",
    wait: "artifacts.artifactDownload.waitForDocumentChangesTo",
    fallbackName: "artifacts.artifactDownload.document",
    formatName: "artifacts.artifactDownload.formatWordDocument",
  },
  pptx: {
    download: "artifacts.artifactDownload.download",
    preparing: "artifacts.artifactDownload.preparing",
    failed: "artifacts.artifactDownload.downloadFailedTryAgain",
    title: "artifacts.artifactDownload.downloadPresentationAsPptx",
    titleWithPdf: "artifacts.artifactDownload.downloadPresentationAsPptxOrPdf",
    wait: "artifacts.artifactDownload.waitForPresentationChangesTo",
    fallbackName: "artifacts.artifactDownload.presentation",
    formatName: "artifacts.artifactDownload.formatPresentation",
  },
} as const;

/**
 * Download action shared by every editable modality. It waits for live sync
 * with no pending or still-submitting edits, so the export is the latest head.
 * With `pdf` set (the server lists PDF), Download opens a two-item menu: the
 * Office format or PDF. Without it, Download is one click.
 */
export function EditableArtifactDownloadButton({
  session,
  title,
  download,
  pdf,
  format,
}: {
  session: EditableArtifactSession;
  title: string;
  download: EditableArtifactDownload;
  /** PDF export of the same saved head; omitted where the server lists no PDF. */
  pdf?: EditableArtifactDownload | undefined;
  format: EditableArtifactDownloadFormat;
}) {
  const t = useOpenGeniText();
  const labels = LABELS[format];
  const view = useEditableArtifactView(session);
  const submissions = useArtifactSubmissions();
  const submitting = useSyncExternalStore(
    submissions.subscribe,
    submissions.getPending,
    submissions.getPending,
  );
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const ready =
    view.state === "live" &&
    submitting === 0 &&
    view.pendingTransactions === 0 &&
    view.blockedPending.length === 0 &&
    !view.authoringBlockedReason;
  useEffect(() => () => active.current?.abort(), [session]);
  useEffect(() => {
    if (view.state === "failed" || view.state === "closed") {
      active.current?.abort();
      active.current = null;
      setBusy(false);
    }
  }, [view.state]);

  const start = async (run: EditableArtifactDownload, fileFormat: DownloadFileFormat) => {
    if (active.current || !ready || submissions.getPending()) return;
    // Re-read the live view: a just-committed edit may precede React's next render.
    const current = session.getView();
    if (
      current.state !== "live" ||
      current.pendingTransactions ||
      current.blockedPending.length ||
      current.authoringBlockedReason
    )
      return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError(false);
    try {
      const blob = await run(controller.signal);
      if (controller.signal.aborted) return;
      saveBlob(blob, downloadFileName(title, fileFormat, t(labels.fallbackName)));
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setBusy(false);
      }
    }
  };

  const alert = error ? (
    <span role="alert" className="text-og-xs text-og-fg-muted">
      {t(labels.failed)}
    </span>
  ) : null;
  const content = (
    <>
      {busy ? (
        <LoaderCircleIcon className="animate-og-tw-spin" aria-hidden />
      ) : (
        <DownloadIcon aria-hidden />
      )}
      <StableLabel>{busy ? t(labels.preparing) : t(labels.download)}</StableLabel>
    </>
  );
  if (!pdf) {
    return (
      <>
        {alert}
        <ArtifactButton
          onClick={() => void start(download, format)}
          disabled={busy || !ready}
          title={ready ? t(labels.title) : t(labels.wait)}
        >
          {content}
        </ArtifactButton>
      </>
    );
  }
  return (
    <>
      {alert}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild disabled={busy || !ready}>
          <ArtifactButton title={ready ? t(labels.titleWithPdf) : t(labels.wait)}>
            {content}
            {busy ? null : <ChevronDownIcon aria-hidden className="size-3.5 opacity-60" />}
          </ArtifactButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => void start(download, format)}>
            {t(labels.formatName)}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void start(pdf, "pdf")}>
            {t("artifacts.artifactDownload.formatPdf")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

/** Safe local file name: the artifact title with exactly one matching extension. */
export function downloadFileName(
  title: string,
  format: DownloadFileFormat,
  fallback: string,
): string {
  const base =
    title
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
      .trim()
      // "Report.docx" saved as PDF is "Report.pdf", not "Report.docx.pdf".
      .replace(/\.(?:docx|xlsx|pptx|pdf)$/i, "")
      .trim() || fallback;
  return `${base}.${format}`;
}
