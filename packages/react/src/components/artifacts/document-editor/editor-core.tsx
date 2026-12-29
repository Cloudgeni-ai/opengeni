import {
  BoldIcon,
  Columns2Icon,
  ItalicIcon,
  PilcrowIcon,
  Rows3Icon,
  UnderlineIcon,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type UIEvent as ReactUIEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "../../../lib/cn";
import { useOpenGeniText } from "../../../messages/runtime";
import { DocumentBlockView } from "./blocks";
import { restoreSelection, selectionOffsets, toggledTextStyle } from "./caret";
import {
  CONTINUOUS_GAP,
  DEFAULT_VIEWPORT_HEIGHT,
  MeasuredPageBody,
  PAGINATED_GAP,
  POINT_TO_CSS_PIXEL,
  type PageScrollAnchor,
  RESPONSIVE_CONTINUOUS_LAYOUT_WIDTH,
  type RenderedPage,
  buildPageAxis,
  pageAtOffset,
  pageContentStyle,
  projectPages,
  responsiveDocumentPageScale,
  visiblePageIndexes,
} from "./page-layout";
import { EMPTY_CHANGES, EMPTY_COMMENTS } from "./projection-view";
import type {
  DocumentCommit,
  DocumentEditorProps,
  DocumentLayoutMode,
  DocumentSelection,
} from "./types";
import { useDarkSurroundings } from "./use-dark-surroundings";
import {
  type DocumentViewChange,
  type DocumentViewComment,
  type DocumentViewModel,
  type DocumentViewParagraph,
  isDocumentParagraph,
} from "./view-model";

type DocumentEditorCoreProps = Omit<DocumentEditorProps, "document"> & {
  document: DocumentViewModel;
  revisionToken?: string | number | undefined;
  blockIdForView?: ((blockId: string) => string) | undefined;
};

export function DocumentEditorCore({
  document,
  revisionToken,
  layout: controlledLayout,
  defaultLayout,
  onLayoutChange,
  onSelectionChange,
  onCommit,
  onCommandError,
  blockIdForView = identity,
  readOnly = false,
  ariaLabel: ariaLabelProp,
  viewportHeight = DEFAULT_VIEWPORT_HEIGHT,
  overscanPages = 1,
  className,
}: DocumentEditorCoreProps) {
  const t = useOpenGeniText();
  const ariaLabel =
    ariaLabelProp === undefined ? t("artifacts.documentEditor.documentEditor") : ariaLabelProp;
  const [uncontrolledLayout, setUncontrolledLayout] = useState<DocumentLayoutMode>(
    defaultLayout ?? "paginated",
  );
  const [scrollTop, setScrollTop] = useState(0);
  const [measuredViewport, setMeasuredViewport] = useState({ width: 0, height: 0 });
  const [localRevision, setLocalRevision] = useState(document.revision);
  const [measuredPageHeights, setMeasuredPageHeights] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [hasTextSelection, setHasTextSelection] = useState(false);
  const selectionRef = useRef<DocumentSelection | null>(null);
  const [openThreadId, setOpenThreadId] = useState<string | null>(null);
  const [pendingCommands, setPendingCommands] = useState(0);
  const [commandFailure, setCommandFailure] = useState<{
    message: string;
    retry: () => void;
  } | null>(null);
  const editorNodes = useRef(new Map<string, HTMLElement>());
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollTop = useRef(0);
  const scrollFrame = useRef<number | null>(null);
  const pendingMeasurementAnchor = useRef<PageScrollAnchor | null>(null);
  const responsiveLayoutInitialized = useRef(false);
  const measuredPageHeightsRef = useRef<ReadonlyMap<string, number>>(new Map());
  const mountedRef = useRef(true);
  const commandScopeRef = useRef(0);
  const commandVersionsRef = useRef(new Map<string, number>());
  const layout = controlledLayout ?? uncontrolledLayout;
  // Authors choose their colors for white paper, so the page stays white in a
  // dark theme, and what sits on it takes the light tokens. A continuous page
  // fills the viewport, so there all of it is paper. `.og-light` rather than
  // `data-og-theme`: diffs and terminals read the document's first
  // `data-og-theme` as the theme of the whole app.
  const dark = useDarkSurroundings(viewportRef);
  const whitePage = layout === "paginated" || dark;
  const documentRevision = revisionToken ?? document.revision;
  const pageGap = layout === "paginated" ? PAGINATED_GAP : CONTINUOUS_GAP;

  // localRevision intentionally participates in this projection. The public
  // reference model is synchronous; hosts can still replace/rerender the same
  // document after remote changes without the editor owning persistence state.
  const basePages = useMemo(
    () => projectPages(document, layout),
    // The revision values intentionally invalidate projections over the mutable public model.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [document, documentRevision, layout, localRevision],
  );
  const naturalPages = useMemo(
    () =>
      basePages.map((page) => ({
        ...page,
        // Estimates seed unmounted pages only. Once mounted, intrinsic content
        // may correct the page in either direction while preserving paper size.
        height: measuredPageHeights.has(page.key)
          ? Math.max(page.minimumHeight, measuredPageHeights.get(page.key) ?? page.height)
          : page.height,
      })),
    [basePages, measuredPageHeights],
  );
  const pages = useMemo<RenderedPage[]>(
    () =>
      naturalPages.map((page) => {
        const renderScale =
          layout === "paginated"
            ? responsiveDocumentPageScale(page.page, measuredViewport.width)
            : 1;
        return {
          ...page,
          naturalHeight: page.height,
          renderScale,
          height: page.height * renderScale,
          minimumHeight: page.minimumHeight * renderScale,
        };
      }),
    [layout, measuredViewport.width, naturalPages],
  );
  const annotations = useMemo(
    () => indexAnnotations(document),
    // The revision values intentionally invalidate indexes over the mutable public model.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [document, documentRevision, localRevision],
  );
  const axis = useMemo(() => buildPageAxis(pages, pageGap), [pages, pageGap]);
  const pagesRef = useRef(pages);
  const axisRef = useRef(axis);
  pagesRef.current = pages;
  axisRef.current = axis;
  const blockPageIndex = useMemo(() => {
    const index = new Map<string, number>();
    pages.forEach((page, pageIndex) => {
      for (const { block } of page.blocks) index.set(block.id, pageIndex);
    });
    return index;
  }, [pages]);
  const activePage = selectedBlockId ? (blockPageIndex.get(selectedBlockId) ?? -1) : -1;
  const mountedIndexes = useMemo(
    () =>
      visiblePageIndexes(
        axis,
        pages.length,
        scrollTop,
        Math.max(1, measuredViewport.height || viewportHeight),
        Math.max(0, Math.floor(overscanPages)),
        activePage,
      ),
    [
      activePage,
      axis,
      measuredViewport.height,
      overscanPages,
      pages.length,
      scrollTop,
      viewportHeight,
    ],
  );

  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const measure = () => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      if (width <= 0 && height <= 0) return;
      setMeasuredViewport((current) =>
        current.width === width && current.height === height ? current : { width, height },
      );
    };
    measure();
    const observer = globalThis.ResizeObserver ? new globalThis.ResizeObserver(measure) : null;
    observer?.observe(element);
    globalThis.addEventListener?.("resize", measure);
    return () => {
      observer?.disconnect();
      globalThis.removeEventListener?.("resize", measure);
    };
  }, []);

  useLayoutEffect(() => {
    if (
      responsiveLayoutInitialized.current ||
      controlledLayout !== undefined ||
      defaultLayout !== undefined ||
      measuredViewport.width <= 0
    ) {
      return;
    }
    responsiveLayoutInitialized.current = true;
    if (measuredViewport.width < RESPONSIVE_CONTINUOUS_LAYOUT_WIDTH) {
      setUncontrolledLayout("continuous");
      onLayoutChange?.("continuous");
    }
  }, [controlledLayout, defaultLayout, measuredViewport.width, onLayoutChange]);

  useEffect(() => {
    commandScopeRef.current += 1;
    commandVersionsRef.current.clear();
    selectionRef.current = null;
    setSelectedBlockId(null);
    setHasTextSelection(false);
    setOpenThreadId(null);
    setLocalRevision(document.revision);
    setPendingCommands(0);
    setCommandFailure(null);
  }, [document, revisionToken]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (scrollFrame.current !== null && globalThis.cancelAnimationFrame) {
        globalThis.cancelAnimationFrame(scrollFrame.current);
      }
    };
  }, []);

  const handleScroll = useCallback((event: ReactUIEvent<HTMLElement>) => {
    pendingScrollTop.current = event.currentTarget.scrollTop;
    if (scrollFrame.current !== null) return;
    if (!globalThis.requestAnimationFrame) {
      scrollFrame.current = -1;
      queueMicrotask(() => {
        scrollFrame.current = null;
        setScrollTop(pendingScrollTop.current);
      });
      return;
    }
    scrollFrame.current = globalThis.requestAnimationFrame(() => {
      scrollFrame.current = null;
      setScrollTop(pendingScrollTop.current);
    });
  }, []);

  const clearSelection = useCallback(() => {
    selectionRef.current = null;
    setSelectedBlockId(null);
    setHasTextSelection(false);
  }, []);

  const recordPageHeight = useCallback((key: string, height: number) => {
    if (!Number.isFinite(height) || height <= 0) return;
    const rounded = Math.ceil(height);
    const current = measuredPageHeightsRef.current;
    if (Math.abs((current.get(key) ?? 0) - rounded) <= 1) return;

    const currentPages = pagesRef.current;
    if (!currentPages.some((page) => page.key === key)) return;
    const viewport = viewportRef.current;
    // Absolute positioning prevents useful native scroll anchoring. Retain the
    // visible page and its intra-page offset across the upcoming axis change.
    if (viewport && pendingMeasurementAnchor.current === null) {
      const currentAxis = axisRef.current;
      const anchorIndex = pageAtOffset(currentAxis, currentPages.length, viewport.scrollTop);
      const anchorPage = currentPages[anchorIndex];
      if (anchorPage) {
        pendingMeasurementAnchor.current = {
          axis: currentAxis,
          key: anchorPage.key,
          offset: viewport.scrollTop - currentAxis.offsets[anchorIndex]!,
          scrollTop: viewport.scrollTop,
        };
      }
    }

    // Page keys include layout, section, position, and the first stable block
    // id. Prune measurements that no longer belong to the current projection
    // here instead of clearing them in an effect: a passive reset can run after
    // a newly mounted page's layout-effect measurement and erase that report.
    const next = new Map<string, number>();
    for (const page of currentPages) {
      const measured = current.get(page.key);
      if (measured !== undefined) next.set(page.key, measured);
    }
    next.set(key, rounded);
    measuredPageHeightsRef.current = next;
    setMeasuredPageHeights(next);
  }, []);

  useLayoutEffect(() => {
    const anchor = pendingMeasurementAnchor.current;
    if (!anchor || anchor.axis === axis) return;
    pendingMeasurementAnchor.current = null;
    const viewport = viewportRef.current;
    if (!viewport || Math.abs(viewport.scrollTop - anchor.scrollTop) > 1) return;
    const anchorIndex = pages.findIndex((page) => page.key === anchor.key);
    if (anchorIndex < 0) return;
    const nextScrollTop = Math.max(0, axis.offsets[anchorIndex]! + anchor.offset);
    if (Math.abs(viewport.scrollTop - nextScrollTop) > 0.5) {
      viewport.scrollTop = nextScrollTop;
    }
    const correctedScrollTop = viewport.scrollTop;
    pendingScrollTop.current = correctedScrollTop;
    setScrollTop((current) =>
      Math.abs(current - correctedScrollTop) > 0.5 ? correctedScrollTop : current,
    );
  }, [axis, pages]);

  const publishSelection = useCallback(
    (next: DocumentSelection) => {
      selectionRef.current = next;
      setSelectedBlockId((current) => (current === next.blockId ? current : next.blockId));
      const nextHasTextSelection = next.end > next.start;
      setHasTextSelection((current) =>
        current === nextHasTextSelection ? current : nextHasTextSelection,
      );
      onSelectionChange?.(next);
    },
    [onSelectionChange],
  );

  const readDomSelection = useCallback(
    (blockId: string): DocumentSelection => {
      const node = editorNodes.current.get(blockId);
      const offsets = node ? selectionOffsets(node) : null;
      const next = {
        blockId,
        start: offsets?.start ?? 0,
        end: offsets?.end ?? 0,
      };
      publishSelection(next);
      return next;
    },
    [publishSelection],
  );

  const runCommit = useCallback(
    (command: DocumentCommit) => {
      if (!onCommit) return;
      const scope = commandScopeRef.current;
      const submit = () => {
        const key = command.blockId;
        const version = (commandVersionsRef.current.get(key) ?? 0) + 1;
        commandVersionsRef.current.set(key, version);
        setCommandFailure(null);
        const fail = (cause: unknown) => {
          if (
            !mountedRef.current ||
            commandScopeRef.current !== scope ||
            commandVersionsRef.current.get(key) !== version
          ) {
            return;
          }
          const error = asDocumentError(cause);
          setCommandFailure({ message: error.message, retry: submit });
          onCommandError?.(error);
        };
        let result: void | Promise<void>;
        try {
          result = onCommit(command);
        } catch (cause) {
          fail(cause);
          return;
        }
        if (!result || typeof result.then !== "function") return;
        setPendingCommands((current) => current + 1);
        void Promise.resolve(result).then(
          () => {
            if (!mountedRef.current || commandScopeRef.current !== scope) return;
            setPendingCommands((current) => Math.max(0, current - 1));
          },
          (cause) => {
            if (!mountedRef.current || commandScopeRef.current !== scope) return;
            setPendingCommands((current) => Math.max(0, current - 1));
            fail(cause);
          },
        );
      };
      submit();
    },
    [onCommandError, onCommit],
  );

  const commitText = useCallback(
    (paragraph: DocumentViewParagraph, text: string) => {
      if (readOnly || paragraph.text === text) return;
      paragraph.text = text;
      runCommit({
        kind: "text",
        blockId: paragraph.id,
        text,
        revision: revisionToken ?? document.revision,
      });
    },
    [document, readOnly, revisionToken, runCommit],
  );

  const applyFormat = useCallback(
    (property: "bold" | "italic" | "underline") => {
      const selection = selectionRef.current;
      if (readOnly || !selection) return;
      let block: unknown;
      try {
        block = document.resolve(selection.blockId);
      } catch {
        clearSelection();
        return;
      }
      if (!isDocumentParagraph(block)) return;
      const node = editorNodes.current.get(block.id);
      if (node) commitText(block, node.textContent ?? "");
      const current = selectionOffsets(node) ?? selection;
      const start = Math.max(0, Math.min(current.start, block.text.length));
      const end = Math.max(start, Math.min(current.end, block.text.length));
      if (end <= start) return;
      const effectiveEnd = end;
      const effectiveStart = start;
      const style = toggledTextStyle(block, effectiveStart, effectiveEnd, property);
      block.format({ start: effectiveStart, end: effectiveEnd, style });
      runCommit({
        kind: "format",
        blockId: block.id,
        range: { start: effectiveStart, end: effectiveEnd },
        style,
        revision: revisionToken ?? document.revision,
      });
      queueMicrotask(() => restoreSelection(editorNodes.current.get(block.id), start, end));
    },
    [clearSelection, commitText, document, readOnly, revisionToken, runCommit],
  );

  const handleEditorKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>, paragraph: DocumentViewParagraph) => {
      const modifier = event.metaKey || event.ctrlKey;
      if (!modifier) return;
      const key = event.key.toLowerCase();
      if (key !== "b" && key !== "i" && key !== "u") return;
      event.preventDefault();
      const current = readDomSelection(paragraph.id);
      selectionRef.current = current;
      const property = key === "b" ? "bold" : key === "i" ? "italic" : "underline";
      const start = current.start;
      const end = current.end;
      if (end <= start || readOnly) return;
      const effectiveStart = start;
      const effectiveEnd = end;
      const style = toggledTextStyle(paragraph, effectiveStart, effectiveEnd, property);
      paragraph.format({ start: effectiveStart, end: effectiveEnd, style });
      runCommit({
        kind: "format",
        blockId: paragraph.id,
        range: { start: effectiveStart, end: effectiveEnd },
        style,
        revision: revisionToken ?? document.revision,
      });
      queueMicrotask(() => restoreSelection(editorNodes.current.get(paragraph.id), start, end));
    },
    [document, readDomSelection, readOnly, revisionToken, runCommit],
  );

  const changeLayout = (next: DocumentLayoutMode) => {
    if (controlledLayout === undefined) setUncontrolledLayout(next);
    onLayoutChange?.(next);
  };

  const addFirstParagraph = () => {
    if (readOnly) return;
    const paragraph = document.blocks.addParagraph("");
    setLocalRevision(document.revision);
    publishSelection({ blockId: paragraph.id, start: 0, end: 0 });
    runCommit({
      kind: "insert-paragraph",
      blockId: paragraph.id,
      revision: revisionToken ?? document.revision,
    });
  };

  return (
    <div
      data-og-document-editor=""
      data-og-document-layout={layout}
      data-og-command-state={commandFailure ? "error" : pendingCommands > 0 ? "pending" : "idle"}
      aria-busy={pendingCommands > 0 ? "true" : undefined}
      className={cn("flex h-full min-h-0 min-w-0 flex-col bg-og-surface-2", className)}
    >
      <div
        role="toolbar"
        aria-label={t("artifacts.documentEditor.documentFormatting")}
        className="flex min-h-10 shrink-0 items-center gap-1 border-b border-og-border bg-og-surface-1 px-2"
      >
        <ToolbarButton
          label={t("artifacts.documentEditor.bold")}
          shortcut="⌘B"
          disabled={readOnly || !selectedBlockId || !hasTextSelection}
          onPress={() => applyFormat("bold")}
        >
          <BoldIcon className="size-4" />
        </ToolbarButton>
        <ToolbarButton
          label={t("artifacts.documentEditor.italic")}
          shortcut="⌘I"
          disabled={readOnly || !selectedBlockId || !hasTextSelection}
          onPress={() => applyFormat("italic")}
        >
          <ItalicIcon className="size-4" />
        </ToolbarButton>
        <ToolbarButton
          label={t("artifacts.documentEditor.underline")}
          shortcut="⌘U"
          disabled={readOnly || !selectedBlockId || !hasTextSelection}
          onPress={() => applyFormat("underline")}
        >
          <UnderlineIcon className="size-4" />
        </ToolbarButton>
        <span aria-hidden className="mx-1 h-5 w-px bg-og-border" />
        <ToolbarButton
          label={t("artifacts.documentEditor.continuousLayout")}
          pressed={layout === "continuous"}
          onPress={() => changeLayout("continuous")}
        >
          <Rows3Icon className="size-4" />
        </ToolbarButton>
        <ToolbarButton
          label={t("artifacts.documentEditor.paginatedLayout")}
          pressed={layout === "paginated"}
          onPress={() => changeLayout("paginated")}
        >
          <Columns2Icon className="size-4" />
        </ToolbarButton>
        <span className="ml-auto truncate text-og-xs text-og-fg-muted">
          {commandFailure
            ? t("artifacts.documentEditor.changeNotSaved")
            : pendingCommands > 0
              ? t("artifacts.documentEditor.saving")
              : readOnly
                ? t("artifacts.documentEditor.readOnly")
                : t("artifacts.documentEditor.editing")}{" "}
          {t("artifacts.documentEditor.localestringBlocks", {
            localeString: document.blocks.items.length.toLocaleString(t.locale),
          })}
        </span>
      </div>

      <div role="status" aria-live="polite" className="sr-only">
        {commandFailure?.message ??
          (pendingCommands > 0 ? t("artifacts.documentEditor.savingDocumentChanges") : "")}
      </div>

      <div
        ref={viewportRef}
        role="document"
        aria-label={ariaLabel}
        aria-readonly={readOnly}
        tabIndex={-1}
        onPointerDown={(event) => {
          const target = event.target;
          if (target instanceof Element && !target.closest("[data-og-paragraph]")) {
            clearSelection();
          }
        }}
        onScroll={handleScroll}
        className={cn(
          // The stable gutter keeps the width fixed when a scrollbar appears, so a
          // fitted table can't switch back and forth between fitting and scrolling.
          "relative min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain outline-hidden [overflow-anchor:none] [scrollbar-gutter:stable]",
          layout === "paginated" ? "bg-og-surface-3" : "bg-og-surface-1",
          dark && layout === "continuous" && "og-light",
        )}
        style={{
          height: Math.max(1, viewportHeight),
          backgroundColor: dark && layout === "continuous" ? "#fff" : undefined,
        }}
      >
        {commandFailure ? (
          <div
            role="alert"
            className="absolute left-2 top-2 z-30 flex w-fit items-center gap-2 rounded-og-sm border border-og-status-failed/30 bg-og-surface-1/95 px-2 py-1 text-og-xs text-og-status-failed shadow-og-sm"
            style={{ maxWidth: "calc(100% - 1rem)" }}
          >
            <span className="truncate">{commandFailure.message}</span>
            <button
              type="button"
              onClick={commandFailure.retry}
              className="shrink-0 rounded-og-xs px-1.5 py-0.5 font-medium outline-hidden hover:bg-og-surface-3 focus-visible:ring-2 focus-visible:ring-og-accent"
            >
              {t("artifacts.documentEditor.retry")}
            </button>
          </div>
        ) : null}
        {pages.length === 0 ? (
          <div className="grid h-full place-items-center p-8 text-center">
            <div>
              <PilcrowIcon aria-hidden className="mx-auto mb-3 size-7 text-og-fg-subtle" />
              <p className="text-og-sm text-og-fg-muted">
                {t("artifacts.documentEditor.thisDocumentIsEmpty")}
              </p>
              {!readOnly ? (
                <button
                  type="button"
                  onClick={addFirstParagraph}
                  className="mt-3 rounded-og-md border border-og-primary-border bg-og-primary px-3 py-1.5 text-og-sm text-og-primary-fg hover:bg-og-primary-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent"
                >
                  {t("artifacts.documentEditor.startWriting")}
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <div
            className="relative min-w-full"
            style={{
              height: axis.total,
              minWidth:
                layout === "paginated"
                  ? pages.reduce(
                      (width, page) =>
                        Math.max(
                          width,
                          page.page.widthPt * POINT_TO_CSS_PIXEL * page.renderScale + 32,
                        ),
                      0,
                    )
                  : undefined,
            }}
          >
            {mountedIndexes.map((pageIndex) => {
              const page = pages[pageIndex]!;
              const top = axis.offsets[pageIndex]!;
              const pageWidth = page.page.widthPt * POINT_TO_CSS_PIXEL * page.renderScale;
              return (
                <article
                  key={page.key}
                  aria-label={`${layout === "paginated" ? t("artifacts.documentEditor.page") : t("artifacts.documentEditor.section")} ${pageIndex + 1} of ${pages.length}`}
                  aria-posinset={pageIndex + 1}
                  aria-setsize={pages.length}
                  data-og-document-page={pageIndex + 1}
                  data-og-page-width-pt={page.page.widthPt}
                  data-og-page-height-pt={page.page.heightPt}
                  className={cn(
                    "absolute overflow-hidden",
                    layout === "paginated"
                      ? "border shadow-og-sm"
                      : "left-0 right-0 border-b border-og-border bg-og-surface-1 text-og-fg",
                    dark && layout === "paginated" && "og-light",
                  )}
                  style={{
                    top,
                    // Center against the visible viewport, not the shared width
                    // reserved for the widest section in this document.
                    left:
                      layout === "paginated"
                        ? Math.max(16, (measuredViewport.width - pageWidth) / 2)
                        : undefined,
                    color: whitePage ? "#171717" : undefined,
                    backgroundColor: whitePage ? "#fff" : undefined,
                    borderColor: layout === "paginated" ? "#0000001a" : undefined,
                    width: layout === "paginated" ? pageWidth : undefined,
                    height: page.height,
                    containerType: layout === "continuous" ? "inline-size" : undefined,
                  }}
                >
                  <MeasuredPageBody
                    pageKey={page.key}
                    measureToken={documentRevision}
                    onHeight={recordPageHeight}
                    className={cn(
                      layout === "paginated" ? "absolute left-0 top-0 overflow-hidden" : "mx-auto",
                    )}
                    style={{
                      ...pageContentStyle(page.page, layout),
                      maxWidth: layout === "continuous" ? "68rem" : undefined,
                      ...(layout === "paginated"
                        ? {
                            width: page.page.widthPt * POINT_TO_CSS_PIXEL,
                            minHeight: page.naturalHeight,
                            transform: `scale(${page.renderScale})`,
                            transformOrigin: "top left",
                          }
                        : {}),
                    }}
                  >
                    {page.blocks.map(({ block, listOrdinal }) => (
                      <DocumentBlockView
                        key={block.id}
                        block={block}
                        viewBlockId={blockIdForView(block.id)}
                        comments={annotations.comments.get(block.id) ?? EMPTY_COMMENTS}
                        changes={annotations.changes.get(block.id) ?? EMPTY_CHANGES}
                        projectionRevision={localRevision}
                        listOrdinal={listOrdinal}
                        readOnly={readOnly}
                        selected={selectedBlockId === block.id}
                        openThreadId={openThreadId}
                        registerEditor={(node) => {
                          if (node) editorNodes.current.set(block.id, node);
                          else editorNodes.current.delete(block.id);
                        }}
                        onThreadToggle={(threadId) =>
                          setOpenThreadId((current) => (current === threadId ? null : threadId))
                        }
                        onInput={(paragraph, text) => commitText(paragraph, text)}
                        onBlur={() => setLocalRevision(document.revision)}
                        onSelection={(paragraph) => readDomSelection(paragraph.id)}
                        onKeyDown={handleEditorKeyDown}
                      />
                    ))}
                  </MeasuredPageBody>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function ToolbarButton({
  label,
  shortcut,
  pressed,
  disabled,
  onPress,
  children,
}: {
  label: string;
  shortcut?: string | undefined;
  pressed?: boolean | undefined;
  disabled?: boolean | undefined;
  onPress: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      title={shortcut ? `${label} (${shortcut})` : label}
      disabled={disabled}
      onMouseDown={(event: ReactMouseEvent<HTMLButtonElement>) => event.preventDefault()}
      onClick={onPress}
      className={cn(
        "grid size-7 place-items-center rounded-og-sm text-og-fg-muted outline-hidden transition-colors hover:bg-og-surface-3 hover:text-og-fg focus-visible:ring-2 focus-visible:ring-og-accent disabled:pointer-events-none disabled:opacity-40",
        pressed && "bg-og-surface-3 text-og-fg",
      )}
    >
      {children}
    </button>
  );
}

function indexAnnotations(document: DocumentViewModel): {
  comments: Map<string, DocumentViewComment[]>;
  changes: Map<string, DocumentViewChange[]>;
} {
  const comments = new Map<string, DocumentViewComment[]>();
  const changes = new Map<string, DocumentViewChange[]>();
  for (const thread of document.comments.items) {
    const items = comments.get(thread.blockId);
    if (items) items.push(thread);
    else comments.set(thread.blockId, [thread]);
  }
  for (const change of document.changes.items) {
    const items = changes.get(change.blockId);
    if (items) items.push(change);
    else changes.set(change.blockId, [change]);
  }
  return { comments, changes };
}

export function mapDocumentCommit(
  command: DocumentCommit,
  externalIdByInternal: ReadonlyMap<string, string>,
): DocumentCommit {
  return {
    ...command,
    blockId: externalIdByInternal.get(command.blockId) ?? command.blockId,
  };
}

function identity(value: string): string {
  return value;
}

function asDocumentError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error("Document change failed");
}
