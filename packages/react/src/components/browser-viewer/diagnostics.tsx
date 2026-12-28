import type {
  BrowserDiagnosticBatch,
  BrowserDownload,
  BrowserDownloadSaveResponse,
  BrowserIdentity,
  BrowserObservation,
  BrowserSession,
  BrowserTarget,
} from "@opengeni/sdk/interaction";
import { BugIcon, LoaderCircleIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { cn } from "../../lib/cn";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import { BrowserDownloadsPanel } from "./downloads";
import { placementLabel, shortUrl } from "./labels";
import type { BrowserDiagnosticsView } from "./types";

export function BrowserDiagnosticsDrawer(props: {
  session: BrowserSession | null;
  profile: BrowserIdentity | null;
  target: BrowserTarget | null;
  observation: BrowserObservation | null;
  baseRevisionOrdinal: number | null;
  state: BrowserDiagnosticsView;
  downloads: BrowserDownload[];
  downloadsEnabled: boolean;
  downloadsLoading: boolean;
  downloadsRefreshing: boolean;
  downloadsError: Error | null;
  savingDownloadIds: string[];
  onSaveDownload: (
    downloadId: string,
    destinationPath: string,
    overwrite: boolean,
  ) => Promise<BrowserDownloadSaveResponse>;
  onRefreshDownloads: () => void;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const t = useOpenGeniText();
  const session = props.session;
  const diagnostics = props.observation?.diagnostics;
  const semanticMode = props.observation?.semantic
    ? t("browserViewer.semanticPageStructureAvailable")
    : props.observation?.screenshot
      ? t("browserViewer.visualFallbackInUse")
      : t("browserViewer.waitingForPageObservation");
  return (
    <aside
      id="browser-diagnostics-drawer"
      role="region"
      aria-label={t("browserViewer.browserDiagnostics")}
      className="absolute inset-y-0 right-0 z-40 flex min-h-0 w-full max-w-md flex-col border-l border-og-border bg-og-surface-1 shadow-og-tw-2xl"
    >
      <div className="flex min-h-11 shrink-0 items-center gap-2 border-b border-og-border px-3 py-2">
        <BugIcon className="size-4 shrink-0 text-og-fg-muted" />
        <div className="min-w-0 flex-1">
          <p className="text-og-control font-semibold text-og-fg">
            {t("browserViewer.browserDiagnostics")}
          </p>
          <p className="truncate text-og-xs text-og-fg-subtle">
            {props.target?.title ||
              shortUrl(props.target?.url ?? "") ||
              t("browserViewer.currentTab")}
          </p>
        </div>
        <button
          type="button"
          onClick={props.onRefresh}
          disabled={props.state.loading}
          className="grid size-7 shrink-0 place-items-center rounded-og-sm text-og-fg-muted transition hover:bg-og-surface-2 hover:text-og-fg disabled:opacity-40"
          aria-label={t("browserViewer.refreshBrowserDiagnostics")}
        >
          <RefreshCwIcon className={cn("size-3.5", props.state.loading && "animate-og-tw-spin")} />
        </button>
        <button
          type="button"
          onClick={props.onClose}
          className="grid size-7 shrink-0 place-items-center rounded-og-sm text-og-fg-muted transition hover:bg-og-surface-2 hover:text-og-fg"
          aria-label={t("browserViewer.closeBrowserDiagnostics")}
        >
          <XIcon className="size-3.5" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <section className="border-b border-og-border p-3" aria-labelledby="browser-runtime-title">
          <h3
            id="browser-runtime-title"
            className="text-[10px] font-semibold uppercase tracking-[0.14em] text-og-fg-subtle"
          >
            {t("browserViewer.runtime")}
          </h3>
          <dl className="mt-2 grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-og-xs">
            <DiagnosticFact
              label={t("browserViewer.engine")}
              value={browserEngineLabel(t, session)}
            />
            <DiagnosticFact
              label={t("browserViewer.driver")}
              value={session?.driverId ?? t("browserViewer.unavailable")}
            />
            <DiagnosticFact
              label={t("browserViewer.placement")}
              value={placementLabel(t, session ?? undefined)}
            />
            <DiagnosticFact
              label={t("browserViewer.profile")}
              value={
                props.profile
                  ? `${props.profile.name}${props.baseRevisionOrdinal ? ` · v${props.baseRevisionOrdinal}` : ""}`
                  : t("browserViewer.temporary")
              }
            />
            <DiagnosticFact
              label={t("browserViewer.controller")}
              value={shortGeneration(t, session?.controller?.controllerGeneration)}
            />
            <DiagnosticFact
              label={t("browserViewer.network")}
              value={
                session?.networkRouteId
                  ? t("browserViewer.customRoute")
                  : t("browserViewer.placementDefault")
              }
            />
            <DiagnosticFact label={t("browserViewer.observation")} value={semanticMode} />
          </dl>
        </section>

        <section className="border-b border-og-border p-3" aria-labelledby="browser-page-title">
          <h3
            id="browser-page-title"
            className="text-[10px] font-semibold uppercase tracking-[0.14em] text-og-fg-subtle"
          >
            {t("browserViewer.tabDiagnostics")}
          </h3>
          <p className="mt-1 text-og-xs text-og-fg-subtle">
            {t("browserViewer.includesEarlierPagesInThis")}
          </p>
          <dl className="mt-2 grid grid-cols-2 gap-2">
            <DiagnosticCount
              label={t("browserViewer.consoleErrors")}
              value={diagnostics?.consoleErrorCount}
            />
            <DiagnosticCount
              label={t("browserViewer.pageErrors")}
              value={diagnostics?.pageErrorCount}
            />
            <DiagnosticCount
              label={t("browserViewer.failedRequests")}
              value={diagnostics?.failedRequestCount}
            />
            <DiagnosticCount
              label={t("browserViewer.downloads")}
              value={diagnostics?.downloadCount}
            />
          </dl>
          {session?.failureCode ? (
            <p className="mt-2 rounded-og-sm border border-og-danger/30 bg-og-danger/5 px-2.5 py-2 text-og-xs text-og-danger">
              {t("browserViewer.browserStateFailurecode", { failureCode: session.failureCode })}
            </p>
          ) : null}
        </section>

        {props.downloadsEnabled ? (
          <BrowserDownloadsPanel
            downloads={props.downloads}
            loading={props.downloadsLoading}
            refreshing={props.downloadsRefreshing}
            error={props.downloadsError}
            savingDownloadIds={props.savingDownloadIds}
            onSave={props.onSaveDownload}
            onRefresh={props.onRefreshDownloads}
          />
        ) : null}

        <section className="p-3" aria-labelledby="browser-events-title">
          <div className="flex items-center justify-between gap-2">
            <h3
              id="browser-events-title"
              className="text-[10px] font-semibold uppercase tracking-[0.14em] text-og-fg-subtle"
            >
              {t("browserViewer.recentEvents")}
            </h3>
            {props.state.batch?.truncated ? (
              <span className="text-[10px] text-og-fg-subtle">{t("browserViewer.newest100")}</span>
            ) : null}
          </div>
          {props.state.loading && !props.state.batch ? (
            <div className="flex items-center gap-2 py-6 text-og-control text-og-fg-muted">
              <LoaderCircleIcon className="size-3.5 animate-og-tw-spin" />{" "}
              {t("browserViewer.loadingDiagnostics")}
            </div>
          ) : props.state.error ? (
            <div className="py-5">
              <p className="text-og-control text-og-danger">{props.state.error.message}</p>
              <button
                type="button"
                onClick={props.onRefresh}
                className="mt-2 text-og-control font-medium og-link"
              >
                {t("browserViewer.tryAgain")}
              </button>
            </div>
          ) : props.state.batch?.entries.length ? (
            <ol className="mt-2 space-y-2">
              {props.state.batch.entries.map((entry) => (
                <li
                  key={entry.sequence}
                  className="rounded-og-sm border border-og-border bg-og-bg p-2.5"
                >
                  <div className="flex items-center gap-2 text-[10px] text-og-fg-subtle">
                    <span
                      className={cn(
                        "font-semibold uppercase tracking-wide",
                        diagnosticTone(entry.level),
                      )}
                    >
                      {diagnosticKindLabel(t, entry.kind)}
                    </span>
                    <span className="ml-auto">{formatDiagnosticTime(t, entry.occurredAt)}</span>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap break-words text-og-xs leading-5 text-og-fg">
                    {entry.message}
                  </p>
                  {entry.url || entry.filename || entry.method || entry.status ? (
                    <p className="mt-1 truncate font-og-mono text-[10px] text-og-fg-subtle">
                      {[entry.method, entry.status, entry.filename, entry.url]
                        .filter((value) => value !== null)
                        .join(" · ")}
                    </p>
                  ) : null}
                </li>
              ))}
            </ol>
          ) : (
            <p className="py-6 text-og-control text-og-fg-muted">
              {t("browserViewer.noDiagnosticsForThisTab")}
            </p>
          )}
        </section>
      </div>
    </aside>
  );
}

function DiagnosticFact(props: { label: string; value: string }) {
  return (
    <>
      <dt className="text-og-fg-subtle">{props.label}</dt>
      <dd className="min-w-0 truncate text-og-fg" title={props.value}>
        {props.value}
      </dd>
    </>
  );
}

function DiagnosticCount(props: { label: string; value: number | undefined }) {
  const t = useOpenGeniText();
  return (
    <div className="rounded-og-sm border border-og-border bg-og-bg px-2.5 py-2">
      <dt className="text-[10px] text-og-fg-subtle">{props.label}</dt>
      <dd
        className={cn(
          "mt-0.5 text-og-sm font-semibold",
          props.value ? "text-og-fg" : "text-og-fg-muted",
        )}
      >
        {props.value ?? t("browserViewer.unavailable")}
      </dd>
    </div>
  );
}

function browserEngineLabel(t: OpenGeniText, session: BrowserSession | null): string {
  if (!session) return t("browserViewer.unavailable");
  const version = session.engineVersion ? ` ${session.engineVersion}` : "";
  return `${session.engine}${version} · ${session.headless ? "headless" : "headed"}`;
}

function shortGeneration(t: OpenGeniText, value: string | null | undefined): string {
  if (!value) return t("browserViewer.unavailable");
  return value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value;
}

function diagnosticKindLabel(
  t: OpenGeniText,
  kind: BrowserDiagnosticBatch["entries"][number]["kind"],
): string {
  switch (kind) {
    case "console":
      return t("browserViewer.console");
    case "page_error":
      return t("browserViewer.pageError");
    case "failed_request":
    case "request":
      return t("browserViewer.request");
    case "download":
      return t("browserViewer.download");
  }
}

function diagnosticTone(level: BrowserDiagnosticBatch["entries"][number]["level"]): string {
  if (level === "error") return "text-og-danger";
  if (level === "warning") return "text-og-status-waiting";
  return "text-og-fg-muted";
}

function formatDiagnosticTime(t: OpenGeniText, value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleTimeString(t.locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
