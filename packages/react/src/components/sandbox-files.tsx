import { FileCode2Icon, FileWarningIcon, LoaderCircleIcon } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { cn } from "../lib/cn";
import { prefersReducedMotion } from "../lib/motion";
import { useThemeType } from "../lib/use-theme-type";
import {
  CapturedFileUnavailableError,
  type SandboxFilesGitSummary,
  type UseSandboxFilesResult,
} from "../hooks/use-sandbox-files";
import type { UseSandboxGitResult } from "../hooks/use-sandbox-git";
import {
  filePathVisibility,
  isHiddenByDefault,
  pathMayBeHiddenByDefault,
  treeRootIsRepository,
  type FileNodeVisibilityPredicate,
} from "../file-node-visibility";
import { CodeEditor } from "./code-editor";
import { FileBrowser } from "./file-browser";
import { PierreFile } from "./pierre-file";
import { useOpenGeniText } from "../messages/runtime";

export type SandboxFilesProps = {
  /** From `useSandboxFiles(...)`. */
  files: UseSandboxFilesResult;
  /** Compatibility fallback for callers that have not yet adopted `files.gitSummary`. */
  git?: UseSandboxGitResult | undefined;
  /** @deprecated Diffs live in the dedicated Changes tab now; accepted for
   *  source-compat but unused (the Files surface is a browser + viewer). */
  stagedGit?: UseSandboxGitResult | undefined;
  /** Whether a FileSystem surface is advertised (drives the unavailable notice). */
  fileSystemAvailable?: boolean | undefined;
  /** Use Pierre's Shiki highlighter for the viewer (default true; plain fallback). */
  usePierre?: boolean | undefined;
  /** Allow in-place editing of tree files (CodeMirror). Default true. When false
   *  the surface is review-only: every text file opens in the read-only viewer. */
  editable?: boolean | undefined;
  /** Fired once when the user first edits an open file (wake-on-edit intent). The
   *  dock warms the box on this so the save lands fast; opening/reading never fires
   *  it. Browsing the tree/diff must not warm a box. */
  onEditIntent?: (() => void) | undefined;
  /** Restore the file last viewed in this task. Invalid/missing paths still
   * surface the ordinary file-view error instead of changing files silently. */
  initialSelectedPath?: string | null | undefined;
  onSelectedPathChange?: ((path: string | null) => void) | undefined;
  /** Presentation-only node filter shared with the tree and selected-file view. */
  isNodeVisible?: FileNodeVisibilityPredicate | undefined;
  /**
   * Leave tool and cache folders (`node_modules`, `.cache`, the sandbox
   * home's dot folders) out of the tree behind a Show hidden toggle. On by
   * default; `false` shows everything and drops the toggle.
   */
  hideToolFolders?: boolean | undefined;
  /** A deliberate file-open path routed here by the parent workspace. */
  requestedPath?: string | undefined;
  /** 1-based line to reveal after `requestedPath` opens. */
  requestedLine?: number | null | undefined;
  /** Identity for one guarded-file request. Increment this when the same path is
   *  deliberately requested again; it also lets a pending request be consumed
   *  without overriding later manual tree navigation. Defaults to the path. */
  requestedPathRequestId?: string | number | undefined;
  /** False while the parent is waking a cold sandbox for `requestedPath`. */
  requestedPathReady?: boolean | undefined;
  /** The machine is cold and no durable capture exists yet. Render an explicit
   *  wake gate instead of an empty-tree lie or an implicit Channel-A read. */
  workspaceResting?: boolean | undefined;
  /** A deliberate wake has started but the live file surface is not ready yet. */
  workspaceWaking?: boolean | undefined;
  /** Whether live reads are currently authoritative. */
  liveWorkspaceReady?: boolean | undefined;
  /** Failed live negotiation; never present a failure as an ongoing wake. */
  workspaceError?: Error | null | undefined;
  /** Deliberately wake the machine to read content absent from the capture. */
  onWakeWorkspace?: (() => void) | undefined;
  themeType?: "dark" | "light" | undefined;
  className?: string | undefined;
};

/**
 * The Files surface: a branch/dirty header, the full lazy file tree, and a
 * viewer/editor pane for the selected file. This is the workspace BROWSER — pick
 * a file to read or edit it. Diff review lives in the dedicated Changes tab (this
 * surface deliberately does NOT replicate the changed-files list, and does not
 * diff here — one job per tab). The agent commits; the human reviews.
 */
export function SandboxFiles({
  files,
  git,
  fileSystemAvailable = true,
  usePierre = true,
  editable = true,
  onEditIntent,
  initialSelectedPath,
  onSelectedPathChange,
  isNodeVisible,
  hideToolFolders = true,
  requestedPath,
  requestedLine,
  requestedPathRequestId,
  requestedPathReady = true,
  workspaceResting = false,
  workspaceWaking = false,
  liveWorkspaceReady = true,
  workspaceError = null,
  onWakeWorkspace,
  themeType,
  className,
}: SandboxFilesProps) {
  const t = useOpenGeniText();
  const [selected, setSelected] = useState<string | null>(() => initialSelectedPath ?? null);
  // View vs Edit for the selected file. Resets to View on every new selection so
  // opening a file never lands you in a stale dirty editor for a different path.
  const [editMode, setEditMode] = useState(false);
  const [focusLine, setFocusLine] = useState<number | null>(null);
  const [treeRevealRequest, setTreeRevealRequest] = useState<{
    path: string;
    requestId: string | number;
  } | null>(null);
  const [liveRequestedPath, setLiveRequestedPath] = useState<string | null>(null);
  const [viewReloadRevision, setViewReloadRevision] = useState(0);
  const viewerScrollRef = useRef<HTMLDivElement | null>(null);
  const pendingRequestRef = useRef<string | number | null>(null);
  const handledRequestRef = useRef<string | number | null>(null);
  const requestKey = requestedPath ? (requestedPathRequestId ?? requestedPath) : null;
  // Tool and cache folders (and the sandbox home's dot folders) stay out of
  // the tree until the person shows hidden files; see `isHiddenByDefault`.
  const [showHiddenChoice, setShowHiddenChoice] = useShowHiddenFiles();
  // A file opened inside a hidden folder shows hidden files in this view only;
  // the remembered choice changes only through the toggle.
  const [revealHidden, setRevealHidden] = useState(false);
  const showHidden = !hideToolFolders || showHiddenChoice || revealHidden;
  const setShowHidden = useCallback(
    (show: boolean) => {
      setRevealHidden(false);
      setShowHiddenChoice(show);
    },
    [setShowHiddenChoice],
  );
  const rootIsRepository = useMemo(() => treeRootIsRepository(files.tree), [files.tree]);
  const treeNodeVisible = useCallback<FileNodeVisibilityPredicate>(
    (node, context) =>
      (isNodeVisible ? isNodeVisible(node, context) : true) &&
      (showHidden || !isHiddenByDefault(node, context, rootIsRepository)),
    [isNodeVisible, rootIsRepository, showHidden],
  );
  const visibleByDefault = useCallback<FileNodeVisibilityPredicate>(
    (node, context) => !isHiddenByDefault(node, context, rootIsRepository),
    [rootIsRepository],
  );
  // Everything at the top is hidden: say so, with the way to show it.
  const onlyHiddenEntries = useMemo(() => {
    if (showHidden) return false;
    const top = { depth: 0, parent: null };
    return (
      !files.tree.some((node) => treeNodeVisible(node, top)) &&
      files.tree.some((node) => (isNodeVisible ? isNodeVisible(node, top) : true))
    );
  }, [files.tree, isNodeVisible, showHidden, treeNodeVisible]);

  useEffect(() => {
    if (!requestedPath || requestKey === null) {
      pendingRequestRef.current = null;
      handledRequestRef.current = null;
      setTreeRevealRequest(null);
      return;
    }
    if (handledRequestRef.current === requestKey) {
      return;
    }
    if (!requestedPathReady) {
      pendingRequestRef.current = requestKey;
      setTreeRevealRequest(null);
      return;
    }
    // Wait for the tree when a filter (the host's, or the default hiding)
    // needs it to judge the path.
    if ((isNodeVisible || hideToolFolders) && files.loading && files.tree.length === 0) return;
    if (isNodeVisible && !files.loading && files.tree.length === 0) {
      handledRequestRef.current = requestKey;
      pendingRequestRef.current = null;
      setTreeRevealRequest(null);
      return;
    }
    if (filePathVisibility(files.tree, requestedPath, isNodeVisible) === "hidden") {
      handledRequestRef.current = requestKey;
      pendingRequestRef.current = null;
      setTreeRevealRequest(null);
      return;
    }
    // A file opened on purpose (from Changes, a link) inside a hidden or
    // cache folder shows hidden files, so the tree can show where it is.
    if (!showHidden) {
      const visibility = filePathVisibility(files.tree, requestedPath, visibleByDefault);
      if (
        visibility === "hidden" ||
        (visibility === "unknown" && pathMayBeHiddenByDefault(requestedPath))
      ) {
        setRevealHidden(true);
      }
    }
    handledRequestRef.current = requestKey;
    pendingRequestRef.current = null;
    setSelected(requestedPath);
    onSelectedPathChange?.(requestedPath);
    setEditMode(false);
    setFocusLine(requestedLine != null && requestedLine > 0 ? requestedLine : null);
    setTreeRevealRequest({ path: requestedPath, requestId: requestKey });
    setViewReloadRevision((revision) => revision + 1);
  }, [
    files.loading,
    files.tree,
    hideToolFolders,
    visibleByDefault,
    isNodeVisible,
    onSelectedPathChange,
    requestKey,
    requestedLine,
    requestedPath,
    requestedPathReady,
    showHidden,
  ]);

  // Side-by-side (tree left, viewer right) once the surface is wide enough;
  // stacked (tree over viewer) on a narrow dock. Tracked off the container so it
  // reacts to the dock resize, not just the viewport.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const update = () => setWide(el.getBoundingClientRect().width >= 720);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    // WorkspaceDock maximization changes its persistent surface from a sized
    // panel child to `fixed inset-0`. Chromium can retain the child's observer
    // size across that containing-block change even though its visible bounding
    // box is now viewport-wide. Follow the surface mode as a deterministic
    // second signal so the tree/viewer orientation matches what is painted.
    const surface = el.closest("[data-workspace-surface]");
    const surfaceObserver =
      surface && typeof MutationObserver !== "undefined" ? new MutationObserver(update) : null;
    surfaceObserver?.observe(surface!, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });
    return () => {
      observer.disconnect();
      surfaceObserver?.disconnect();
    };
  }, []);
  // Resolve the effective viewer theme from the host palette (the `data-og-theme`
  // attribute the demo/app sets), defaulting to dark, unless the caller forced one.
  const resolvedTheme = useThemeType(themeType);

  // The selected tree file opens in the viewer (read-only) or the editor (when
  // writable). Nothing is auto-selected — the pane waits for a tree click, so the
  // Files tab opens as a calm browser, not a diff.
  const selectedVisibility = selected
    ? filePathVisibility(files.tree, selected, isNodeVisible)
    : "unknown";
  const visibilityPending = Boolean(isNodeVisible && files.loading && files.tree.length === 0);
  const viewPath = selectedVisibility === "hidden" || visibilityPending ? null : selected;
  useEffect(() => {
    if (selected === null || selectedVisibility !== "hidden") return;
    setSelected(null);
    onSelectedPathChange?.(null);
    setEditMode(false);
    setFocusLine(null);
    setTreeRevealRequest(null);
    setLiveRequestedPath(null);
  }, [onSelectedPathChange, selected, selectedVisibility]);
  const fileView = useFileView(
    viewPath,
    files.readFile,
    `${files.contentRevision ?? 0}:${viewReloadRevision}`,
  );

  useEffect(() => {
    if (focusLine === null && viewReloadRevision > 0 && viewerScrollRef.current) {
      viewerScrollRef.current.scrollTop = 0;
    }
  }, [focusLine, viewReloadRevision]);

  // Selecting a (different) file always returns to View — never drop the user into
  // an editor whose buffer belongs to the previously-selected path. Manual
  // navigation also consumes a pending guarded-file request: a late cold→warm
  // transition must never pull the user away from the file they chose meanwhile.
  const selectFile = useCallback(
    (path: string) => {
      if (pendingRequestRef.current !== null) {
        handledRequestRef.current = pendingRequestRef.current;
        pendingRequestRef.current = null;
      }
      setSelected(path);
      onSelectedPathChange?.(path);
      setEditMode(false);
      setFocusLine(null);
      setTreeRevealRequest(null);
      setLiveRequestedPath(null);
      setViewReloadRevision(0);
    },
    [onSelectedPathChange],
  );

  // A tree file is editable only when it is a real, fully-loaded text file: not
  // binary (would corrupt on save) and not truncated (we only hold a PREFIX). The
  // editor is then additionally gated on the `editable` prop; anything failing this
  // opens read-only in the viewer.
  const canEdit =
    editable &&
    viewPath !== null &&
    !fileView.loading &&
    fileView.error === null &&
    !fileView.isBinary &&
    !fileView.truncated &&
    fileView.content !== null;
  const showEditor = canEdit && editMode;
  const captureFileUnavailable =
    fileView.error instanceof CapturedFileUnavailableError ? fileView.error : null;
  const waitingForSelectedFile =
    !workspaceError &&
    liveRequestedPath === viewPath &&
    (!liveWorkspaceReady || files.loading) &&
    captureFileUnavailable !== null;

  if (workspaceError && !liveWorkspaceReady && files.source !== "capture") {
    return (
      <Notice
        className={className}
        title={t("sandboxFiles.couldNotOpenLiveWorkspace")}
        announce="alert"
      >
        <p>{workspaceError.message}</p>
        {onWakeWorkspace ? (
          <WakeButton onClick={onWakeWorkspace}>{t("sandboxFiles.retryLiveWorkspace")}</WakeButton>
        ) : null}
      </Notice>
    );
  }

  if (workspaceResting || workspaceWaking) {
    return (
      <div className={cn("h-full", className)} data-opengeni-workspace-resting>
        <Notice
          icon={
            workspaceWaking ? (
              <LoaderCircleIcon
                className="size-5 animate-og-tw-spin motion-reduce:animate-none"
                aria-hidden
              />
            ) : (
              <FileCode2Icon className="size-5" aria-hidden />
            )
          }
          title={
            workspaceWaking
              ? t("sandboxFiles.wakingWorkspace")
              : t("sandboxFiles.workspaceIsResting")
          }
          announce="status"
        >
          <p>
            {workspaceWaking
              ? t("sandboxFiles.connectingToTheLiveFile")
              : t("sandboxFiles.noCapturedRevisionIsAvailable")}
          </p>
          {!workspaceWaking && onWakeWorkspace ? (
            <WakeButton onClick={onWakeWorkspace}>{t("sandboxFiles.openLiveWorkspace")}</WakeButton>
          ) : null}
        </Notice>
      </div>
    );
  }

  if (!fileSystemAvailable) {
    return (
      <Notice
        className={className}
        icon={<FileWarningIcon className="size-5" aria-hidden />}
        title={t("sandboxFiles.filesUnavailable")}
        announce="alert"
      >
        {t("sandboxFiles.thisSandboxDoesNotExpose")}
      </Notice>
    );
  }

  return (
    <div ref={rootRef} className={cn("flex h-full min-h-0 min-w-0 flex-col", className)}>
      {/* Branch + dirty header (context; NOT the changed-files list). */}
      <GitHeader
        loading={
          Boolean(files.loading || files.gitLoading || files.source === null || git?.loading) &&
          files.gitSummary === null
        }
        git={
          files.gitSummary ?? {
            branch: git?.branch ?? null,
            isRepo: git?.isRepo ?? false,
            repoCount: git?.repoCount ?? 0,
            ahead: git?.ahead ?? 0,
            behind: git?.behind ?? 0,
            dirtyCount: git?.diff.length ?? 0,
          }
        }
      />

      <Group
        orientation={wide ? "horizontal" : "vertical"}
        className={cn("min-h-0 flex-1", wide ? "flex-row" : "flex-col")}
      >
        {/* Tree pane: the full lazy file tree. A fixed left column when wide, a top
            band when narrow. */}
        <Panel
          id="sandbox-files-tree"
          defaultSize={wide ? "280px" : "40%"}
          minSize={wide ? "180px" : "120px"}
          maxSize={wide ? "60%" : "70%"}
          className="flex min-h-0 min-w-0 flex-col"
        >
          <FileBrowser
            result={files}
            isNodeVisible={treeNodeVisible}
            showHidden={showHidden}
            {...(hideToolFolders ? { onShowHiddenChange: setShowHidden } : {})}
            selectedPath={selected ?? undefined}
            {...(treeRevealRequest
              ? {
                  revealPath: treeRevealRequest.path,
                  revealPathRequestId: treeRevealRequest.requestId,
                }
              : {})}
            onSelectFile={selectFile}
            editable={editable}
            emptyState={
              onlyHiddenEntries ? (
                <span>
                  {t("sandboxFiles.onlyHiddenFilesHere")}{" "}
                  <button
                    type="button"
                    className="font-medium text-og-fg underline underline-offset-2 hover:text-og-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent"
                    onClick={() => setShowHidden(true)}
                  >
                    {t("fileBrowser.showHiddenFiles")}
                  </button>
                </span>
              ) : (
                t("sandboxFiles.thisDirectoryIsEmpty")
              )
            }
            className="min-w-0 flex-1"
          />
        </Panel>

        <Separator
          aria-label={t("sandboxFiles.resizeFileTree")}
          className={cn(
            "group relative z-10 shrink-0 cursor-col-resize outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-og-accent",
            "w-px bg-og-border after:absolute after:inset-y-0 after:left-1/2 after:w-3 after:-translate-x-1/2",
            "hover:bg-og-accent focus-visible:bg-og-accent data-[separator-state=dragging]:bg-og-accent",
            !wide &&
              "h-px w-full cursor-row-resize after:inset-x-0 after:inset-y-auto after:top-1/2 after:h-3 after:w-full after:-translate-x-0 after:-translate-y-1/2",
          )}
        />

        {/* Viewer pane: the selected file's contents (read-only) or the editor.
            Fills the remaining width when side-by-side, sits below the tree when
            stacked. */}
        <Panel
          id="sandbox-files-viewer"
          minSize={wide ? "240px" : "160px"}
          className={cn("flex min-h-0 min-w-0 flex-col", !wide && "border-t border-og-border")}
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-og-border bg-og-surface-1 px-2 py-1">
            <span
              data-opengeni-selected-file
              className="min-w-0 truncate font-og-mono text-og-xs text-og-fg-muted"
            >
              {selected
                ? focusLine !== null
                  ? `${selected}:${focusLine}`
                  : selected
                : t("sandboxFiles.noFileSelected")}
            </span>
            {/* View/Edit toggle — only for a real, fully-loaded text file the editor
                can safely round-trip. Binary/truncated/read-only files never get an
                Edit affordance (they'd corrupt on save or can't be written). */}
            {canEdit && (
              <Segmented
                options={[
                  { value: "view", label: t("sandboxFiles.view") },
                  { value: "edit", label: t("sandboxFiles.edit") },
                ]}
                value={editMode ? "edit" : "view"}
                onChange={(v) => setEditMode(v === "edit")}
              />
            )}
          </div>
          <div
            ref={viewerScrollRef}
            className="min-h-0 flex-1 overflow-auto"
            data-opengeni-file-viewer-scroll
          >
            {viewPath ? (
              showEditor && fileView.content !== null ? (
                <CodeEditor
                  key={viewPath}
                  path={viewPath}
                  initialContents={fileView.content}
                  themeType={resolvedTheme}
                  onSave={(contents, expectedContents) =>
                    files.writeFile(viewPath, contents, { expectedContent: expectedContents })
                  }
                  onOverwrite={(contents) => files.writeFile(viewPath, contents, { force: true })}
                  onReload={() => setViewReloadRevision((revision) => revision + 1)}
                  {...(onEditIntent ? { onEditIntent } : {})}
                  className="h-full"
                />
              ) : workspaceError &&
                (liveRequestedPath === viewPath || requestedPath === viewPath) &&
                !liveWorkspaceReady ? (
                <Notice title={t("sandboxFiles.couldNotOpenLiveFile")} announce="alert">
                  <p>{workspaceError.message}</p>
                  {onWakeWorkspace ? (
                    <WakeButton onClick={onWakeWorkspace}>
                      {t("sandboxFiles.retryLiveFile")}
                    </WakeButton>
                  ) : null}
                </Notice>
              ) : waitingForSelectedFile ? (
                <Notice
                  icon={
                    <LoaderCircleIcon
                      className="size-5 animate-og-tw-spin motion-reduce:animate-none"
                      aria-hidden
                    />
                  }
                  title={t("sandboxFiles.wakingWorkspace")}
                  announce="status"
                >
                  {t("sandboxFiles.openingViewpathWhenTheLive", { viewPath })}
                </Notice>
              ) : captureFileUnavailable ? (
                <Notice
                  icon={<FileCode2Icon className="size-5" aria-hidden />}
                  title={t("sandboxFiles.onMachine")}
                >
                  <p>
                    {captureFileUnavailable.reason === "too-large"
                      ? t("sandboxFiles.thisFileIsLargerThan")
                      : captureFileUnavailable.reason === "content-missing"
                        ? t("sandboxFiles.theCapturedCopyIsNo")
                        : t("sandboxFiles.thisFileWasIndexedBut")}
                  </p>
                  {onWakeWorkspace ? (
                    <WakeButton
                      onClick={() => {
                        setLiveRequestedPath(viewPath);
                        if (liveWorkspaceReady) void files.refresh();
                        else onWakeWorkspace();
                      }}
                    >
                      {liveWorkspaceReady
                        ? t("sandboxFiles.retryLiveFile")
                        : t("sandboxFiles.openLiveFile")}
                    </WakeButton>
                  ) : null}
                </Notice>
              ) : fileView.error ? (
                <Notice announce="alert">
                  {t("sandboxFiles.couldNotOpenViewpathMessage", {
                    viewPath,
                    message: fileView.error.message,
                  })}
                </Notice>
              ) : fileView.loading ? (
                <Notice announce="status">{t("sandboxFiles.loadingViewpath", { viewPath })}</Notice>
              ) : fileView.imageUrl ? (
                <RasterFilePreview
                  key={fileView.imageUrl}
                  src={fileView.imageUrl}
                  path={viewPath}
                />
              ) : fileView.isBinary ? (
                <Notice>
                  {t("sandboxFiles.viewpathIsABinaryFile", { viewPath })}
                  {fileView.sizeBytes ?? 0} {t("sandboxFiles.bytes")}
                </Notice>
              ) : fileView.content !== null ? (
                <>
                  {fileView.truncated && (
                    <div className="border-b border-og-border bg-og-surface-1 px-2 py-1 text-og-xs text-og-status-running">
                      {t("sandboxFiles.largeFileShowingATruncated")}
                      {fileView.sizeBytes ?? 0} {t("sandboxFiles.bytesLoadedEditingIsDisabled")}
                    </div>
                  )}
                  {usePierre && focusLine === null ? (
                    <PierreFile
                      key={`${viewPath}:${viewReloadRevision}`}
                      path={viewPath}
                      contents={fileView.content}
                      themeType={resolvedTheme}
                      fallback={
                        <pre className="overflow-auto whitespace-pre p-2 font-og-mono text-og-sm text-og-fg">
                          {fileView.content}
                        </pre>
                      }
                      className="p-1"
                    />
                  ) : focusLine !== null ? (
                    <LineNumberedFile
                      path={viewPath}
                      contents={fileView.content}
                      focusLine={focusLine}
                    />
                  ) : (
                    <pre className="overflow-auto whitespace-pre p-2 font-og-mono text-og-sm text-og-fg">
                      {fileView.content}
                    </pre>
                  )}
                </>
              ) : (
                <Notice announce="status">{t("sandboxFiles.loadingViewpath", { viewPath })}</Notice>
              )
            ) : // Nothing selected — the tree shows the whole workspace; pick a file.
            requestedPath && !requestedPathReady ? (
              workspaceError ? (
                <Notice title={t("sandboxFiles.couldNotOpenLiveFile")} announce="alert">
                  <p>{workspaceError.message}</p>
                  {onWakeWorkspace ? (
                    <WakeButton onClick={onWakeWorkspace}>
                      {t("sandboxFiles.retryLiveFile")}
                    </WakeButton>
                  ) : null}
                </Notice>
              ) : (
                <Notice
                  icon={
                    <LoaderCircleIcon
                      className="size-5 animate-og-tw-spin motion-reduce:animate-none"
                      aria-hidden
                    />
                  }
                  title={t("sandboxFiles.wakingSandbox")}
                  announce="status"
                >
                  {t("sandboxFiles.openingRequestedpathWhenTheLive", { requestedPath })}
                </Notice>
              )
            ) : (
              <Notice
                icon={<FileCode2Icon className="size-5" aria-hidden />}
                title={t("sandboxFiles.chooseAFile")}
              >
                {t("sandboxFiles.selectAFileInThe")}
              </Notice>
            )}
          </div>
        </Panel>
      </Group>
    </div>
  );
}

function WakeButton({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="mt-1 inline-flex min-h-11 items-center justify-center rounded-og-md border border-og-primary-border bg-og-primary text-og-primary-fg px-3 py-2 text-og-sm font-medium transition-colors hover:bg-og-primary-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent focus-visible:ring-offset-2 focus-visible:ring-offset-og-bg"
    >
      {children}
    </button>
  );
}

function LineNumberedFile({
  path,
  contents,
  focusLine,
}: {
  path: string;
  contents: string;
  focusLine: number;
}) {
  const t = useOpenGeniText();
  const lines = contents.split("\n");
  const inRange = focusLine >= 1 && focusLine <= lines.length;
  const targetRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    targetRef.current?.scrollIntoView({
      block: "center",
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  }, [path, focusLine, contents]);

  return (
    <div
      className="h-full min-h-0 overflow-auto font-og-mono text-og-sm text-og-fg"
      role="region"
      aria-label={inRange ? t("sandboxFiles.pathAtLineFocusline", { path, focusLine }) : path}
    >
      {!inRange ? (
        <p
          className="border-b border-og-border bg-og-surface-1 px-2 py-1 text-og-xs text-og-fg-muted"
          role="status"
        >
          {t("sandboxFiles.lineFocuslineIsPastThe", { focusLine })}
        </p>
      ) : null}
      <div>
        {lines.map((text, index) => {
          const lineNumber = index + 1;
          const focused = inRange && lineNumber === focusLine;
          return (
            <div
              key={lineNumber}
              ref={focused ? targetRef : undefined}
              data-opengeni-file-line={lineNumber}
              {...(focused ? { "data-opengeni-focus-line": "" } : {})}
              aria-current={focused ? "location" : undefined}
              className={cn("flex gap-3 px-2 py-0.5 leading-6", focused && "bg-og-accent-soft")}
            >
              <span className="w-11 shrink-0 select-none text-right tabular-nums text-og-fg-subtle">
                {lineNumber}
              </span>
              <pre className="min-w-0 flex-1 whitespace-pre-wrap break-words">{text || " "}</pre>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function GitHeader({ git, loading }: { git: SandboxFilesGitSummary; loading: boolean }) {
  const t = useOpenGeniText();
  if (loading) {
    return (
      <div
        className="flex shrink-0 items-center gap-2 border-b border-og-border bg-og-surface-1 px-2 py-1 text-og-sm text-og-fg-muted"
        role="status"
        aria-live="polite"
      >
        <LoaderCircleIcon
          className="size-3.5 shrink-0 animate-og-tw-spin motion-reduce:animate-none"
          aria-hidden
        />
        <span>{t("sandboxFiles.loadingRepository")}</span>
      </div>
    );
  }
  const dirty = git.dirtyCount > 0;
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-og-border bg-og-surface-1 px-2 py-1 text-og-sm">
      <span
        aria-hidden="true"
        className={cn(
          "size-2 shrink-0 rounded-full",
          dirty ? "bg-og-status-running" : "bg-og-status-idle",
        )}
      />
      <span className="sr-only">
        {dirty
          ? t("sandboxFiles.uncommittedChangesInDirtycountFiles", { dirtyCount: git.dirtyCount })
          : t("sandboxFiles.noUncommittedChanges")}
      </span>
      <span className="truncate font-og-mono text-og-fg">
        {git.repoCount > 1
          ? t("sandboxFiles.repocountRepositories", { repoCount: git.repoCount })
          : (git.branch ?? (git.isRepo ? t("sandboxFiles.detached") : t("sandboxFiles.noRepo")))}
      </span>
      {(git.ahead > 0 || git.behind > 0) && (
        <span className="flex shrink-0 items-center gap-1.5 text-og-xs text-og-fg-subtle">
          {/* Small arrow glyphs can make axe's pixel overlap heuristic inconclusive.
              Keep both counters in the same computed-contrast audit as the dirty count. */}
          {git.ahead > 0 && <span data-contrast-audited>↑{git.ahead}</span>}
          {git.behind > 0 && <span data-contrast-audited>↓{git.behind}</span>}
        </span>
      )}
      {dirty && (
        <span
          aria-hidden="true"
          data-contrast-audited
          className="ml-auto shrink-0 text-og-xs text-og-fg-subtle"
        >
          {t("sandboxFiles.dirtycountChanged", { dirtyCount: git.dirtyCount })}
        </span>
      )}
    </div>
  );
}

function Segmented({
  options,
  value,
  onChange,
}: {
  options: { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center rounded-og-sm border border-og-border p-0.5">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          onClick={() => onChange(opt.value)}
          className={cn(
            "min-h-7 rounded-og-xs px-1.5 py-0.5 text-og-xs focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent max-[1023px]:min-h-11 max-[1023px]:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11",
            opt.value === value
              ? "bg-og-accent-soft text-og-fg"
              : "text-og-fg-subtle hover:text-og-fg",
          )}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

type FileViewState = {
  content: string | null;
  imageUrl?: string | null;
  isBinary: boolean;
  /** The backend truncated the read (size cap hit) — content is a PREFIX only.
   *  Editing+saving such a file would write the prefix back and corrupt it, so
   *  the editor must stay read-only for a truncated read. */
  truncated: boolean;
  sizeBytes: number | null;
  loading: boolean;
  error: Error | null;
};

/**
 * Read a file's contents for the viewer pane. Calls `fs.read` (text by default;
 * the backend flags binary), decodes a base64 payload if one comes back, and
 * exposes loading/error/binary state. Re-fetches when the path changes; ignores
 * a stale resolve after the selection moves on.
 */
function useFileView(
  path: string | null,
  readFile: UseSandboxFilesResult["readFile"],
  reloadRevision: string | number = 0,
): FileViewState {
  const previousPathRef = useRef<string | null>(null);
  const [state, setState] = useState<FileViewState>({
    content: null,
    isBinary: false,
    truncated: false,
    sizeBytes: null,
    loading: false,
    error: null,
  });
  useEffect(() => {
    if (!path) {
      previousPathRef.current = null;
      setState({
        content: null,
        isBinary: false,
        truncated: false,
        sizeBytes: null,
        loading: false,
        error: null,
      });
      return;
    }
    const pathChanged = previousPathRef.current !== path;
    previousPathRef.current = path;
    let cancelled = false;
    const abort = new AbortController();
    if (pathChanged) {
      setState({
        content: null,
        isBinary: false,
        truncated: false,
        sizeBytes: null,
        loading: true,
        error: null,
      });
    } else {
      // Keep the last successful preview visible while a remote Modal read
      // revalidates it. Replacing useful content with a multi-second spinner
      // makes a live workspace feel slower and hides the state being refreshed.
      setState((previous) => ({ ...previous, error: null }));
    }
    void readFile(path, { signal: abort.signal })
      .then((res) => {
        if (cancelled) return;
        const content = res.isBinary
          ? null
          : res.encoding === "base64"
            ? decodeBase64Utf8(res.content)
            : res.content;
        setState({
          content,
          imageUrl:
            !res.truncated && res.encoding === "base64" ? rasterImageUrl(path, res.content) : null,
          isBinary: res.isBinary,
          truncated: res.truncated,
          sizeBytes: res.sizeBytes,
          loading: false,
          error: null,
        });
      })
      .catch((cause) => {
        if (cancelled) return;
        const error = cause instanceof Error ? cause : new Error(String(cause));
        setState((previous) =>
          pathChanged
            ? {
                content: null,
                isBinary: false,
                truncated: false,
                sizeBytes: null,
                loading: false,
                error,
              }
            : { ...previous, loading: false, error },
        );
      });
    return () => {
      cancelled = true;
      abort.abort();
    };
  }, [path, readFile, reloadRevision]);
  return state;
}

/** Only raster formats belong in this preview; never interpret SVG/HTML as a document. */
function rasterImageUrl(path: string, content: string): string | null {
  const extension = path.split(".").pop()?.toLowerCase();
  const mime =
    extension === "png"
      ? "image/png"
      : extension === "jpg" || extension === "jpeg"
        ? "image/jpeg"
        : extension === "gif"
          ? "image/gif"
          : extension === "webp"
            ? "image/webp"
            : null;
  return mime ? `data:${mime};base64,${content}` : null;
}

function RasterFilePreview({ src, path }: { src: string; path: string }) {
  const t = useOpenGeniText();
  const [failed, setFailed] = useState(false);
  return failed ? (
    <Notice title={t("sandboxFiles.imagePreviewUnavailable")} announce="alert">
      {t("sandboxFiles.couldNotDecodePathAs", { path })}
    </Notice>
  ) : (
    <img
      src={src}
      alt={path}
      onError={() => setFailed(true)}
      className="max-w-full object-contain"
    />
  );
}

/** Decode a base64 payload to a UTF-8 string (browser `atob` + TextDecoder). */
function decodeBase64Utf8(b64: string): string {
  try {
    if (typeof atob === "function") {
      const binary = atob(b64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new TextDecoder().decode(bytes);
    }
  } catch {
    /* fall through to returning the raw payload */
  }
  return b64;
}

function Notice({
  children,
  className,
  icon,
  title,
  announce,
}: {
  children: ReactNode;
  className?: string | undefined;
  icon?: ReactNode | undefined;
  title?: string | undefined;
  announce?: "status" | "alert" | undefined;
}) {
  return (
    <div
      role={announce}
      aria-atomic={announce ? "true" : undefined}
      aria-live={announce === "alert" ? "assertive" : announce === "status" ? "polite" : undefined}
      className={cn(
        "flex h-full items-center justify-center p-4 text-center text-og-sm text-og-fg-subtle",
        className,
      )}
    >
      <div className="flex max-w-sm flex-col items-center gap-2.5">
        {icon ? (
          <span className="grid size-10 place-items-center rounded-og-lg border border-og-border bg-og-surface-1 text-og-fg-muted shadow-og-tw-sm">
            {icon}
          </span>
        ) : null}
        {title ? <p className="font-medium text-og-fg">{title}</p> : null}
        <div data-contrast-audited className="leading-5">
          {children}
        </div>
      </div>
    </div>
  );
}

const SHOW_HIDDEN_FILES_KEY = "og.files.show-hidden:v1";

/**
 * Whether the Files tree shows hidden and cache folders, remembered in this
 * browser. Storage that is blocked only means the choice lasts for the page.
 */
function useShowHiddenFiles(): [boolean, (show: boolean) => void] {
  const [show, setShow] = useState(() => {
    try {
      return (
        typeof window !== "undefined" && window.localStorage.getItem(SHOW_HIDDEN_FILES_KEY) === "1"
      );
    } catch {
      return false;
    }
  });
  const update = useCallback((next: boolean) => {
    setShow(next);
    try {
      if (next) window.localStorage.setItem(SHOW_HIDDEN_FILES_KEY, "1");
      else window.localStorage.removeItem(SHOW_HIDDEN_FILES_KEY);
    } catch {
      // The choice lasts until the page reloads.
    }
  }, []);
  return [show, update];
}
