import type {
  EditableArtifactMaterializationFormat,
  EditableArtifactResource,
} from "@opengeni/sdk/artifacts";
import {
  createBrowserEditableArtifactSession,
  type CreateBrowserEditableArtifactSessionOptions,
  type EditableArtifactBrowserRuntime,
  type EditableArtifactCacheAuthority,
  type EditableArtifactModality,
} from "@opengeni/sdk/editable-artifacts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  ArtifactLoading,
  ArtifactProblem,
  artifactLoadErrorView,
  useArtifactLabels,
  type ArtifactLoadErrorView,
} from "./artifact-chrome";
import { EditableArtifactWorkbenchHost } from "./editable-artifact-workbench";
import { importLeftOutLine } from "./import-left-out";
import { useOpenGeniText } from "../../messages/runtime";

/**
 * The browser kernels an editor needs, one per modality, plus the host-built
 * Worker URL (for Vite: `@opengeni/sdk/editable-artifacts/worker?worker&url`).
 * Kernels come from `@opengeni/artifact-kernel-wasm-{document,spreadsheet,presentation}`.
 */
export type EditableArtifactRuntimes = Readonly<{
  document: Omit<EditableArtifactBrowserRuntime, "workerUrl" | "workerFactory">;
  spreadsheet: Omit<EditableArtifactBrowserRuntime, "workerUrl" | "workerFactory">;
  presentation: Omit<EditableArtifactBrowserRuntime, "workerUrl" | "workerFactory">;
  workerUrl: string;
  applicationOrigin?: string | undefined;
  /** Loopback development only. */
  allowInsecureDevelopmentAssets?: boolean | undefined;
}>;

/** Everything needed to open one artifact for the current principal. */
export type OpenedEditableArtifact = Readonly<{
  artifact: EditableArtifactResource;
  authority: EditableArtifactCacheAuthority;
  replicaId: string;
}>;

export type EditableArtifactViewProps = Readonly<{
  /** Absolute API (or session proxy) base the live transport talks to. */
  baseUrl: URL;
  workspaceId: string;
  artifactId: string;
  /** Resolve metadata, cache authority, and replica; called again on retry. */
  open: (signal: AbortSignal) => Promise<OpenedEditableArtifact>;
  runtimes: EditableArtifactRuntimes;
  transport?: CreateBrowserEditableArtifactSessionOptions["transport"];
  /** Show the editor's own title header (hosts with their own header hide it). */
  showHeader?: boolean | undefined;
  /** Re-open when this changes (for example the host's credential version). */
  authorityKey?: string | undefined;
  describeError?: ((error: unknown) => ArtifactLoadErrorView) | undefined;
  onTitle?: ((title: string) => void) | undefined;
  /** Loading copy; defaults to the `opening` label. */
  loadingLabel?: string | undefined;
  /**
   * Host-authenticated Office export (DOCX, XLSX, or PPTX by modality); omitted
   * for hosts without export support. An editor shows Download when set,
   * unless the server reports `exportFormats` without its Office format.
   */
  downloadArtifact?:
    | ((opened: OpenedEditableArtifact, signal: AbortSignal) => Promise<Blob>)
    | undefined;
  /**
   * Host-authenticated export in a chosen format. When set it replaces
   * `downloadArtifact`, and the editor also offers PDF wherever the server's
   * `exportFormats` lists it.
   */
  exportArtifact?:
    | ((
        opened: OpenedEditableArtifact,
        format: EditableArtifactMaterializationFormat,
        signal: AbortSignal,
      ) => Promise<Blob>)
    | undefined;
  /** Spreadsheet-only XLSX export; `downloadArtifact` takes precedence when both are set. */
  downloadSpreadsheet?:
    | ((opened: OpenedEditableArtifact, signal: AbortSignal) => Promise<Blob>)
    | undefined;
  /**
   * How a presentation shows: `editor` (default), or `slides` to look through
   * one slide at a time with a swipe, read-only (the phone app's viewer).
   */
  presentationDisplay?: "editor" | "slides" | undefined;
}>;

type LoadState =
  | Readonly<{ key: string | null; kind: "loading" }>
  | Readonly<{ key: string; kind: "ready"; value: OpenedEditableArtifact }>
  | Readonly<{ key: string; kind: "error"; error: unknown }>;

/**
 * One editable document, spreadsheet, or presentation with its first-party
 * editor. The console dock/page and embedding hosts supply only data access.
 */
export function EditableArtifactView({
  baseUrl,
  workspaceId,
  artifactId,
  open,
  runtimes,
  transport,
  showHeader = true,
  authorityKey,
  describeError,
  onTitle,
  loadingLabel,
  downloadArtifact,
  exportArtifact,
  downloadSpreadsheet,
  presentationDisplay,
}: EditableArtifactViewProps) {
  const t = useOpenGeniText();
  const [loadEpoch, setLoadEpoch] = useState(0);
  const labels = useArtifactLabels();
  const loadKey = JSON.stringify([artifactId, authorityKey, baseUrl.href, workspaceId, loadEpoch]);
  const [state, setState] = useState<LoadState>({ key: null, kind: "loading" });
  const current = state.key === loadKey ? state : null;
  const openRef = useRef(open);
  openRef.current = open;
  const onTitleRef = useRef(onTitle);
  onTitleRef.current = onTitle;
  useEffect(() => {
    const abort = new AbortController();
    setState({ key: loadKey, kind: "loading" });
    void openRef
      .current(abort.signal)
      .then((value) => {
        if (abort.signal.aborted) return;
        setState({ key: loadKey, kind: "ready", value });
        onTitleRef.current?.(value.artifact.title);
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted) setState({ key: loadKey, kind: "error", error });
      });
    return () => abort.abort();
  }, [loadKey]);

  const ready = current?.kind === "ready" ? current.value : null;
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const sessionKey = useMemo(
    () =>
      ready
        ? JSON.stringify({
            baseUrl: baseUrl.href,
            authorityKey,
            workspaceId,
            artifact: { id: ready.artifact.id, modality: ready.artifact.modality },
            authority: ready.authority,
            replicaId: ready.replicaId,
            workerUrl: runtimes.workerUrl,
          })
        : "",
    [authorityKey, baseUrl.href, ready, runtimes.workerUrl, workspaceId],
  );
  const createSession = useCallback(() => {
    if (!ready) throw new Error("Artifact is not open");
    return createBrowserEditableArtifactSession({
      baseUrl,
      workspaceId,
      artifact: ready.artifact,
      storageAuthority: ready.authority,
      replicaId: ready.replicaId,
      runtime: {
        ...runtimeFor(runtimes, ready.artifact.modality),
        workerUrl: runtimes.workerUrl,
        ...(runtimes.applicationOrigin ? { applicationOrigin: runtimes.applicationOrigin } : {}),
        ...(runtimes.allowInsecureDevelopmentAssets
          ? { allowInsecureDevelopmentAssets: true }
          : {}),
      },
      ...(transportRef.current ? { transport: transportRef.current } : {}),
    });
  }, [baseUrl, ready, runtimes, workspaceId]);

  if (!current || current.kind === "loading")
    return <ArtifactLoading label={loadingLabel ?? labels.opening} />;
  if (current.kind === "error") {
    return (
      <ArtifactProblem
        view={
          describeError
            ? describeError(current.error)
            : artifactLoadErrorView(t, current.error, "editable", labels)
        }
        onRetry={() => setLoadEpoch((value) => value + 1)}
      />
    );
  }
  const { artifact } = current.value;
  const surface = { title: artifact.title, showHeader };
  const opened = current.value;
  const exportFor = (
    host: ((opened: OpenedEditableArtifact, signal: AbortSignal) => Promise<Blob>) | undefined,
  ) => {
    if (!serverExports(artifact)) return undefined;
    if (exportArtifact) {
      const format = OFFICE_EXPORT_FORMAT[artifact.modality];
      return (signal: AbortSignal) => exportArtifact(opened, format, signal);
    }
    return host ? (signal: AbortSignal) => host(opened, signal) : undefined;
  };
  // PDF only where the server says it makes one; older servers never list it.
  const downloadPdf =
    exportArtifact && artifact.exportFormats?.includes("pdf")
      ? (signal: AbortSignal) => exportArtifact(opened, "pdf", signal)
      : undefined;
  const pdf = downloadPdf ? { downloadPdf } : {};
  const leftOut = importLeftOutLine(t, artifact.importLeftOut, artifact.importFormulaValues);
  return (
    <div className="flex h-full min-h-0 flex-col bg-og-bg text-og-fg">
      {leftOut ? (
        <p className="max-h-24 shrink-0 overflow-y-auto px-3 py-1.5 text-og-xs text-og-fg-muted">
          {leftOut}
        </p>
      ) : null}
      <div className="min-h-0 flex-1">
        <EditableArtifactWorkbenchHost
          sessionKey={sessionKey}
          createSession={createSession}
          document={{ ...surface, download: exportFor(downloadArtifact), ...pdf }}
          spreadsheet={{ ...surface, download: exportFor(downloadArtifact ?? downloadSpreadsheet) }}
          presentation={{
            ...surface,
            download: exportFor(downloadArtifact),
            ...pdf,
            ...(presentationDisplay ? { display: presentationDisplay } : {}),
          }}
        />
      </div>
    </div>
  );
}

const OFFICE_EXPORT_FORMAT = {
  document: "docx",
  spreadsheet: "xlsx",
  presentation: "pptx",
} as const satisfies Record<EditableArtifactModality, string>;

/** Servers that report export formats are believed; older ones leave it to the host. */
function serverExports(artifact: EditableArtifactResource): boolean {
  return artifact.exportFormats
    ? artifact.exportFormats.includes(OFFICE_EXPORT_FORMAT[artifact.modality])
    : true;
}

function runtimeFor(
  runtimes: EditableArtifactRuntimes,
  modality: EditableArtifactModality,
): Omit<EditableArtifactBrowserRuntime, "workerUrl" | "workerFactory"> {
  switch (modality) {
    case "document":
      return runtimes.document;
    case "spreadsheet":
      return runtimes.spreadsheet;
    case "presentation":
      return runtimes.presentation;
  }
}
