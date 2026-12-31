import type { BrowserDownload, BrowserDownloadSaveResponse } from "@opengeni/sdk/interaction";
import { DownloadIcon, FileCheck2Icon, LoaderCircleIcon, SaveIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { formatBytes } from "../../lib/format";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import { StableLabel } from "../../lib/stable-label";

export function BrowserDownloadsPanel(props: {
  downloads: BrowserDownload[];
  loading: boolean;
  refreshing: boolean;
  error: Error | null;
  savingDownloadIds: string[];
  onSave: (
    downloadId: string,
    destinationPath: string,
    overwrite: boolean,
  ) => Promise<BrowserDownloadSaveResponse>;
  onRefresh: () => void;
}) {
  const t = useOpenGeniText();
  const [paths, setPaths] = useState<Record<string, string>>({});
  const [overwrite, setOverwrite] = useState<Record<string, boolean>>({});
  const [savedPaths, setSavedPaths] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const saving = useMemo(() => new Set(props.savingDownloadIds), [props.savingDownloadIds]);

  const save = (download: BrowserDownload) => {
    const destinationPath = (paths[download.id] ?? defaultDownloadDestination(download)).trim();
    if (!destinationPath || saving.has(download.id)) return;
    setErrors((current) => ({ ...current, [download.id]: "" }));
    void props
      .onSave(download.id, destinationPath, overwrite[download.id] ?? false)
      .then((response) => {
        setSavedPaths((current) => ({ ...current, [download.id]: response.destinationPath }));
      })
      .catch((cause) => {
        setErrors((current) => ({
          ...current,
          [download.id]:
            cause instanceof Error ? cause.message : t("browserViewer.couldNotSaveThisDownload"),
        }));
      });
  };

  return (
    <section className="border-b border-og-border p-3" aria-labelledby="browser-downloads-title">
      <div className="flex items-center gap-2">
        <DownloadIcon className="size-3.5 text-og-fg-muted" />
        <h3
          id="browser-downloads-title"
          className="text-[10px] font-semibold uppercase tracking-[0.14em] text-og-fg-subtle"
        >
          {t("browserViewer.downloads")}
        </h3>
        {props.refreshing ? (
          <LoaderCircleIcon className="ml-auto size-3 animate-og-tw-spin text-og-fg-muted" />
        ) : null}
      </div>

      {props.loading ? (
        <div className="flex items-center gap-2 py-5 text-og-control text-og-fg-muted">
          <LoaderCircleIcon className="size-3.5 animate-og-tw-spin" />{" "}
          {t("browserViewer.loadingDownloads")}
        </div>
      ) : props.error ? (
        <div className="py-4">
          <p className="text-og-control text-og-danger">{props.error.message}</p>
          <button
            type="button"
            onClick={props.onRefresh}
            className="mt-2 text-og-control font-medium og-link"
          >
            {t("browserViewer.tryAgain")}
          </button>
        </div>
      ) : props.downloads.length === 0 ? (
        <p className="py-4 text-og-control text-og-fg-muted">
          {t("browserViewer.noFilesDownloadedYet")}
        </p>
      ) : (
        <ol className="mt-2 space-y-2">
          {props.downloads.map((download) => {
            const destinationPath = paths[download.id] ?? defaultDownloadDestination(download);
            const isSaving = saving.has(download.id);
            const isSaved = savedPaths[download.id] === destinationPath;
            return (
              <li
                key={download.id}
                className="rounded-og-sm border border-og-border bg-og-bg p-2.5"
              >
                <div className="flex min-w-0 items-start gap-2">
                  <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-og-md bg-og-surface-2 text-og-fg-muted">
                    {isSaved ? (
                      <FileCheck2Icon className="size-3.5 text-og-status-idle" />
                    ) : (
                      <DownloadIcon className="size-3.5" />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p
                      className="truncate text-og-xs font-medium text-og-fg"
                      title={download.filename}
                    >
                      {download.filename}
                    </p>
                    <p className="mt-0.5 text-[10px] text-og-fg-subtle">
                      {downloadStatusLabel(t, download)}
                    </p>
                  </div>
                </div>

                {download.status === "completed" ? (
                  <div className="mt-2">
                    <div className="flex gap-1.5">
                      <input
                        type="text"
                        value={destinationPath}
                        onInput={(event) => {
                          const value = event.currentTarget.value;
                          setPaths((current) => ({ ...current, [download.id]: value }));
                          setErrors((current) => ({ ...current, [download.id]: "" }));
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") save(download);
                        }}
                        disabled={isSaving}
                        aria-label={t("browserViewer.workspacePathForFilename", {
                          filename: download.filename,
                        })}
                        className="h-7 min-w-0 flex-1 rounded-og-sm border border-og-border bg-og-surface-1 px-2 font-og-mono text-[10px] text-og-fg transition focus:border-og-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent disabled:opacity-50"
                      />
                      <button
                        type="button"
                        onClick={() => save(download)}
                        disabled={
                          isSaving ||
                          !destinationPath.trim() ||
                          (isSaved && !overwrite[download.id])
                        }
                        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-og-sm border border-og-border bg-og-surface-1 px-2 text-[10px] font-medium text-og-fg transition hover:bg-og-surface-2 disabled:opacity-40"
                      >
                        {isSaving ? (
                          <LoaderCircleIcon className="size-3 animate-og-tw-spin" />
                        ) : (
                          <SaveIcon className="size-3" />
                        )}
                        <StableLabel>
                          {isSaving
                            ? t("browserViewer.saving")
                            : isSaved
                              ? t("browserViewer.saved")
                              : overwrite[download.id]
                                ? t("browserViewer.replace")
                                : t("browserViewer.save")}
                        </StableLabel>
                      </button>
                    </div>
                    <label className="mt-1.5 flex w-fit items-center gap-1.5 text-[10px] text-og-fg-subtle">
                      <input
                        type="checkbox"
                        checked={overwrite[download.id] ?? false}
                        onChange={(event) => {
                          setOverwrite((current) => ({
                            ...current,
                            [download.id]: event.currentTarget.checked,
                          }));
                          setErrors((current) => ({ ...current, [download.id]: "" }));
                        }}
                        disabled={isSaving}
                        className="size-3 accent-og-accent"
                      />
                      {t("browserViewer.replaceAnExistingWorkspaceFile")}
                    </label>
                    {errors[download.id] ? (
                      <p className="mt-1.5 break-words text-[10px] text-og-danger">
                        {errors[download.id]}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

function downloadStatusLabel(t: OpenGeniText, download: BrowserDownload): string {
  if (download.status === "completed") return formatBytes(download.receivedBytes);
  if (download.status === "in_progress") {
    const received = formatBytes(download.receivedBytes);
    return download.totalBytes === null
      ? t("browserViewer.downloadingReceived", { received })
      : t("browserViewer.downloadingReceivedOfBytes", {
          received,
          bytes: formatBytes(download.totalBytes),
        });
  }
  if (download.status === "cancelled") return t("browserViewer.cancelled");
  if (download.status === "unavailable") return t("browserViewer.noLongerAvailable");
  return t("browserViewer.downloadFailed");
}

function defaultDownloadDestination(download: BrowserDownload): string {
  const leaf = download.filename.split(/[\\/]/u).at(-1)?.trim() ?? "";
  const portable = leaf
    .normalize("NFC")
    .replace(/[<>:"|?*\u0000-\u001f\u007f]/gu, "-")
    .replace(/[ .]+$/u, "");
  if (portable.length === 0 || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(portable)) {
    return `download-${download.id.slice(0, 8)}`;
  }
  return portable;
}
