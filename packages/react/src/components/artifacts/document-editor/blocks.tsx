import { MessageSquareTextIcon } from "lucide-react";
import {
  type CSSProperties,
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  memo,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "../../../lib/cn";
import { useOpenGeniText } from "../../../messages/runtime";
import { annotateRuns, toRunStyle } from "./annotations";
import {
  MAX_PLAIN_TEXT_TRANSFER,
  insertPlainText,
  isDocumentImeComposing,
  stabilizeCaretAfterTrailingNewline,
  syncTrailingBreak,
} from "./caret";
import {
  breakableCellRuns,
  displayFontFamily,
  fittedTableLayout,
  measureColumnContentPt,
} from "./display-style";
import {
  type DocumentViewBlock,
  type DocumentViewChange,
  type DocumentViewComment,
  type DocumentViewPageBreak,
  type DocumentViewParagraph,
  type DocumentViewTable,
  isDocumentTable,
} from "./view-model";

export function DocumentBlockView({
  block,
  viewBlockId,
  comments,
  changes,
  projectionRevision,
  listOrdinal,
  readOnly,
  selected,
  openThreadId,
  registerEditor,
  onThreadToggle,
  onInput,
  onBlur,
  onSelection,
  onKeyDown,
}: {
  block: Exclude<DocumentViewBlock, DocumentViewPageBreak>;
  viewBlockId: string;
  comments: readonly DocumentViewComment[];
  changes: readonly DocumentViewChange[];
  projectionRevision: number;
  listOrdinal?: number | undefined;
  readOnly: boolean;
  selected: boolean;
  openThreadId: string | null;
  registerEditor: (node: HTMLElement | null) => void;
  onThreadToggle: (threadId: string) => void;
  onInput: (paragraph: DocumentViewParagraph, text: string) => void;
  onBlur: () => void;
  onSelection: (paragraph: DocumentViewParagraph) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>, paragraph: DocumentViewParagraph) => void;
}) {
  const t = useOpenGeniText();
  if (isDocumentTable(block)) {
    return <DocumentTableView rows={block.rows} style={block.style} viewBlockId={viewBlockId} />;
  }

  const unresolved = comments.filter((thread) => !thread.resolved);
  const commentPanelOpen = comments.some((thread) => thread.id === openThreadId);
  const paragraphStyle = toParagraphStyle(block);
  const segments = annotateRuns(block, unresolved, changes);
  const marker = block.style.list
    ? block.style.list.kind === "number"
      ? `${listOrdinal ?? 1}.`
      : "•"
    : null;

  return (
    <div
      data-og-document-block={viewBlockId}
      data-og-block-kind="paragraph"
      className={cn(
        "group relative flex min-h-7 min-w-0 gap-2 rounded-og-sm px-1 transition-colors",
        selected && "bg-og-accent-soft ring-1 ring-inset ring-og-accent",
      )}
    >
      {marker ? (
        <span
          aria-hidden
          className="w-7 shrink-0 select-none text-right opacity-70"
          style={{
            paddingLeft: `${(block.style.list?.level ?? 0) * 12}px`,
            paddingTop: "0.1em",
          }}
        >
          {marker}
        </span>
      ) : null}
      <ParagraphLeaf
        key={`${block.id}:${projectionRevision}`}
        paragraph={block}
        viewBlockId={viewBlockId}
        segments={segments}
        paragraphStyle={paragraphStyle}
        listOrdinal={listOrdinal}
        readOnly={readOnly}
        registerEditor={registerEditor}
        onInput={onInput}
        onBlur={onBlur}
        onSelection={onSelection}
        onKeyDown={onKeyDown}
      />

      {comments.length > 0 || changes.length > 0 ? (
        <div className="relative flex w-7 shrink-0 flex-col items-center gap-1 pt-0.5">
          {comments.length > 0 ? (
            <button
              type="button"
              aria-label={
                unresolved.length > 0
                  ? t("artifacts.documentEditor.unresolvedComments", { count: unresolved.length })
                  : t("artifacts.documentEditor.resolvedComments", { count: comments.length })
              }
              aria-expanded={commentPanelOpen}
              onClick={() => onThreadToggle((unresolved[0] ?? comments[0])!.id)}
              className={cn(
                "grid size-6 place-items-center rounded-full focus-visible:outline-hidden focus-visible:ring-2",
                unresolved.length > 0
                  ? "bg-og-accent-soft text-og-status-waiting hover:bg-og-surface-3 focus-visible:ring-og-status-waiting"
                  : "bg-og-surface-3 text-og-fg-muted hover:text-og-fg focus-visible:ring-og-accent",
              )}
            >
              <MessageSquareTextIcon className="size-3.5" />
            </button>
          ) : null}
          {changes.length > 0 ? (
            <span
              role="img"
              aria-label={t("artifacts.documentEditor.trackedChanges", { count: changes.length })}
              className="mt-1 h-4 w-1 rounded-full bg-og-status-idle"
            />
          ) : null}
          {commentPanelOpen ? (
            <aside
              aria-label={t("artifacts.documentEditor.commentThread")}
              className="absolute right-0 top-8 z-20 w-64 rounded-og-md border border-og-border bg-og-surface-1 p-3 text-og-xs text-og-fg shadow-og-lg"
            >
              <div className="mb-2 font-medium">
                {comments.length === 1
                  ? t("artifacts.documentEditor.comment")
                  : t("artifacts.documentEditor.lengthComments", { length: comments.length })}
              </div>
              <ol className="max-h-72 space-y-3 overflow-y-auto">
                {comments.map((thread) => (
                  <li key={thread.id} className="space-y-2">
                    <div className="text-og-fg-muted">
                      {thread.resolved
                        ? t("artifacts.documentEditor.resolved")
                        : t("artifacts.documentEditor.open")}
                    </div>
                    {thread.replies.map((reply, index) => (
                      // Reply position is stable within the append-only comment thread.
                      // oxlint-disable-next-line react/no-array-index-key
                      <div key={`${reply.createdAt}:${index}`}>
                        <div className="text-og-fg-muted">{reply.author}</div>
                        <div className="whitespace-pre-wrap">{reply.text}</div>
                      </div>
                    ))}
                  </li>
                ))}
              </ol>
            </aside>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type ParagraphLeafProps = {
  paragraph: DocumentViewParagraph;
  viewBlockId: string;
  segments: ReturnType<typeof annotateRuns>;
  paragraphStyle: CSSProperties;
  listOrdinal?: number | undefined;
  readOnly: boolean;
  registerEditor: (node: HTMLElement | null) => void;
  onInput: (paragraph: DocumentViewParagraph, text: string) => void;
  onBlur: () => void;
  onSelection: (paragraph: DocumentViewParagraph) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>, paragraph: DocumentViewParagraph) => void;
};

/**
 * The active contentEditable leaf is memo-frozen while focused. Browser input
 * and IME therefore own its DOM until blur; host rerenders caused by onCommit
 * cannot reconcile run spans underneath the live caret. The revision key on
 * the caller remounts a normalized model projection after blur.
 */
const ParagraphLeaf = memo(
  function ParagraphLeaf({
    paragraph,
    viewBlockId,
    segments,
    paragraphStyle,
    listOrdinal,
    readOnly,
    registerEditor,
    onInput,
    onBlur,
    onSelection,
    onKeyDown,
  }: ParagraphLeafProps) {
    const t = useOpenGeniText();
    const composing = useRef(false);
    const suppressNextEnter = useRef(false);
    const Tag = headingTag(paragraph.style.headingLevel);
    const label =
      paragraph.style.list?.kind === "number"
        ? t("artifacts.documentEditor.numberedListItemListordinal", {
            listOrdinal: listOrdinal ?? 1,
          })
        : paragraph.style.list?.kind === "bullet"
          ? t("artifacts.documentEditor.bulletListItem")
          : paragraph.style.headingLevel
            ? t("artifacts.documentEditor.headingHeadinglevel", {
                headingLevel: paragraph.style.headingLevel,
              })
            : t("artifacts.documentEditor.paragraph");

    return (
      <Tag
        ref={registerEditor}
        contentEditable={!readOnly}
        suppressContentEditableWarning
        tabIndex={readOnly ? 0 : undefined}
        role={!readOnly && !paragraph.style.headingLevel ? "textbox" : undefined}
        aria-label={label}
        aria-multiline={!readOnly || undefined}
        aria-readonly={readOnly}
        spellCheck={!readOnly}
        data-og-paragraph={viewBlockId}
        onFocus={() => onSelection(paragraph)}
        onSelect={() => onSelection(paragraph)}
        onKeyUp={() => onSelection(paragraph)}
        onMouseUp={() => onSelection(paragraph)}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={(event) => {
          composing.current = false;
          // IME commit Enter often arrives in the same turn as compositionend.
          // Suppress that key so it cannot also insert a trailing newline, but
          // clear before the next task so a later explicit Enter still works.
          suppressNextEnter.current = true;
          queueMicrotask(() => {
            suppressNextEnter.current = false;
          });
          syncTrailingBreak(event.currentTarget);
          stabilizeCaretAfterTrailingNewline(event.currentTarget);
          onInput(paragraph, event.currentTarget.textContent ?? "");
          onSelection(paragraph);
        }}
        onPaste={(event) => {
          if (readOnly) return;
          // contentEditable otherwise accepts HTML-only clipboard payloads,
          // including live images/links. The artifact surface is a plain-text
          // editing boundary; always suppress the browser's rich insertion.
          event.preventDefault();
          const text = event.clipboardData.getData("text/plain").slice(0, MAX_PLAIN_TEXT_TRANSFER);
          if (!text) return;
          insertPlainText(event.currentTarget, text);
          onInput(paragraph, event.currentTarget.textContent ?? "");
          onSelection(paragraph);
        }}
        onDragOver={(event) => {
          if (!readOnly) event.preventDefault();
        }}
        onDrop={(event) => {
          if (!readOnly) event.preventDefault();
        }}
        onKeyDown={(event) => {
          onKeyDown(event, paragraph);
          if (event.defaultPrevented || readOnly) return;
          if (event.key !== "Enter" || event.metaKey || event.ctrlKey || event.altKey) return;
          if (isDocumentImeComposing(event, composing.current)) return;
          event.preventDefault();
          if (suppressNextEnter.current) return;
          insertPlainText(event.currentTarget, "\n");
          onInput(paragraph, event.currentTarget.textContent ?? "");
          onSelection(paragraph);
        }}
        onInput={(event) => {
          if (!composing.current && !(event.nativeEvent as InputEvent).isComposing) {
            syncTrailingBreak(event.currentTarget);
            stabilizeCaretAfterTrailingNewline(event.currentTarget);
            onInput(paragraph, event.currentTarget.textContent ?? "");
          }
        }}
        onBlur={onBlur}
        className={cn(
          "min-w-0 flex-1 whitespace-pre-wrap break-words rounded-og-sm outline-hidden",
          !readOnly && "cursor-text focus-visible:ring-2 focus-visible:ring-og-accent",
        )}
        style={paragraphStyle}
      >
        {segments.map((segment, index) => (
          <span
            // Segment boundaries are derived from immutable offsets, so index
            // is stable until this paragraph is intentionally edited.
            // oxlint-disable-next-line react/no-array-index-key
            key={`${segment.start}:${index}`}
            data-og-commented={segment.commented || undefined}
            data-og-change={segment.changeKind}
            style={segment.style}
          >
            {segment.text}
          </span>
        ))}
        {segments.at(-1)?.text.endsWith("\n") ? (
          <br data-og-trailing-break="" aria-hidden="true" />
        ) : null}
      </Tag>
    );
  },
  (previous, next) => {
    if (next.readOnly || previous.viewBlockId !== next.viewBlockId) return false;
    const active = globalThis.document?.activeElement;
    return active instanceof HTMLElement && active.dataset.ogParagraph === next.viewBlockId;
  },
);

/**
 * Every saved edit projects the whole document again; an unchanged table keeps its layout.
 * Takes the table's immutable parts: a live document's table changes in place.
 */
const DocumentTableView = memo(function DocumentTableView({
  rows,
  style,
  viewBlockId,
}: DocumentTableViewProps) {
  const tableRef = useRef<HTMLTableElement>(null);
  const contentWidthsPt = useColumnContentWidths(tableRef, rows, style);
  const layout = useMemo(
    () => fittedTableLayout({ rows, style }, contentWidthsPt),
    [rows, style, contentWidthsPt],
  );
  const headerColor = tableHeaderTextColor(style.headerFill);
  return (
    <div
      data-og-document-block={viewBlockId}
      data-og-block-kind="table"
      className="w-full max-w-full overflow-x-auto py-2"
    >
      <table
        ref={tableRef}
        className="w-full border-collapse text-left"
        style={{
          fontSize: "0.92em",
          maxWidth: layout.maxWidth,
          minWidth: layout.minWidth,
        }}
      >
        {layout.columns ? (
          <colgroup>
            {layout.columns.map((width, index) => (
              // Column position is its identity in the document table model.
              // oxlint-disable-next-line react/no-array-index-key
              <col key={index} style={{ width }} />
            ))}
          </colgroup>
        ) : null}
        <tbody>
          {rows.map((row, rowIndex) => (
            // Row position is its identity in the document table model.
            // oxlint-disable-next-line react/no-array-index-key
            <tr key={rowIndex}>
              {row.map((cell, columnIndex) => {
                const header = rowIndex < (style.headerRows ?? 0);
                const Cell = header ? "th" : "td";
                const pieces = breakableCellRuns(cell.map((run) => run.text));
                return (
                  <Cell
                    // Column position is its identity in the document table model.
                    // oxlint-disable-next-line react/no-array-index-key
                    key={columnIndex}
                    scope={header ? "col" : undefined}
                    className={cn("border align-middle", header && "font-semibold")}
                    style={{
                      borderColor: style.borderColor ?? "#d1d5db",
                      background: header ? (style.headerFill ?? "#f3f4f6") : undefined,
                      // An explicitly colored run still owns its authored text style.
                      color: header ? headerColor : undefined,
                      padding: `${style.cellPaddingPt ?? 6}pt`,
                    }}
                  >
                    {cell.map((run, index) => (
                      // Run position is stable within the immutable cell projection.
                      // oxlint-disable-next-line react/no-array-index-key
                      <span key={index} style={toRunStyle(run.style)}>
                        {pieces[index]!.map((piece, pieceIndex) => (
                          // Piece position is stable within the immutable run.
                          // oxlint-disable-next-line react/no-array-index-key
                          <Fragment key={pieceIndex}>
                            {pieceIndex > 0 ? <wbr /> : null}
                            {piece}
                          </Fragment>
                        ))}
                      </span>
                    ))}
                  </Cell>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}, sameTable);

type DocumentTableViewProps = Pick<DocumentViewTable, "rows" | "style"> & { viewBlockId: string };

/** Both parts are plain data, so text compares them without another shared file in the chat's load. */
function sameTable(previous: DocumentTableViewProps, next: DocumentTableViewProps): boolean {
  return (
    previous.viewBlockId === next.viewBlockId &&
    (previous.style === next.style ||
      JSON.stringify(previous.style) === JSON.stringify(next.style)) &&
    (previous.rows === next.rows || JSON.stringify(previous.rows) === JSON.stringify(next.rows))
  );
}

/** Measured before paint, and again once hidden text is shown or its fonts have loaded. */
function useColumnContentWidths(
  tableRef: RefObject<HTMLTableElement | null>,
  rows: DocumentViewTable["rows"],
  style: DocumentViewTable["style"],
): number[] | undefined {
  const [widths, setWidths] = useState<number[]>();
  useLayoutEffect(() => {
    const element = tableRef.current;
    if (!element) return;
    let measured = false;
    const measure = () => {
      const next = measureColumnContentPt(element);
      measured = next.some((width) => width > 0);
      setWidths((current) =>
        current?.length === next.length && current.every((width, index) => width === next[index])
          ? current
          : next,
      );
    };
    measure();
    const fonts = element.ownerDocument.fonts;
    fonts?.addEventListener?.("loadingdone", measure);
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (!measured) measure();
          });
    observer?.observe(element);
    return () => {
      fonts?.removeEventListener?.("loadingdone", measure);
      observer?.disconnect();
    };
  }, [rows, style, tableRef]);
  return widths;
}

/** Choose a theme-independent header color only when both light and dark backdrops allow one. */
function tableHeaderTextColor(fill: string | undefined): string | undefined {
  if (!fill) return "#171717";
  const hex = /^#([\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/i.exec(fill)?.[1];
  if (!hex) return undefined;
  const channels =
    hex.length === 3
      ? [...hex].map((digit) => Number.parseInt(digit + digit, 16))
      : [0, 2, 4].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
  const alpha = hex.length === 8 ? Number.parseInt(hex.slice(6), 16) / 255 : 1;
  const luminanceOn = (backdrop: number) => {
    const linear = channels.map((channel) => {
      const normalized = (channel * alpha + backdrop * (1 - alpha)) / 255;
      return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
    });
    return linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722;
  };
  // The page is white, except that a light theme can tint the continuous one.
  // For alpha fills, choose a fixed foreground only if it contrasts on both
  // extremes; otherwise the header inherits the page's own text color.
  const backdrops = alpha < 1 ? [luminanceOn(0), luminanceOn(255)] : [luminanceOn(255)];
  const darkTextLuminance = ((23 / 255 + 0.055) / 1.055) ** 2.4;
  const whiteContrast = Math.min(...backdrops.map((value) => 1.05 / (value + 0.05)));
  const darkContrast = Math.min(
    ...backdrops.map(
      (value) =>
        (Math.max(value, darkTextLuminance) + 0.05) / (Math.min(value, darkTextLuminance) + 0.05),
    ),
  );
  if (Math.max(whiteContrast, darkContrast) < 4.5) {
    // Opaque midtones need pure black where the softer #171717 cannot meet
    // normal-text contrast. Translucent fills inherit the theme's text color.
    return alpha < 1 ? undefined : "#000";
  }
  return whiteContrast > darkContrast ? "#fff" : "#171717";
}

function headingTag(level: number | undefined): "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" {
  if (!level) return "p";
  return `h${Math.max(1, Math.min(6, level))}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
}

function toParagraphStyle(paragraph: DocumentViewParagraph): CSSProperties {
  const firstRun = paragraph.runs[0];
  return {
    textAlign: paragraph.style.alignment,
    marginTop: `${paragraph.style.spaceBeforePt ?? 0}pt`,
    marginBottom: `${paragraph.style.spaceAfterPt ?? 0}pt`,
    lineHeight: paragraph.style.lineHeight ?? 1.35,
    breakBefore: paragraph.style.pageBreakBefore ? "page" : undefined,
    fontFamily: displayFontFamily(firstRun?.style.fontFamily),
    fontSize: firstRun?.style.fontSizePt ? `${firstRun.style.fontSizePt}pt` : undefined,
    fontWeight: paragraph.style.headingLevel ? 650 : undefined,
  };
}
