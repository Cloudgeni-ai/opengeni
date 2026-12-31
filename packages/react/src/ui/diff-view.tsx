/* ----------------------------------------------------------------------------
   DiffView - what changed in a piece of text, with enough context to judge it.

   One view for knowledge updates, instruction changes, new skills and
   revision history. Added and removed text is marked with a glyph and a
   screen-reader label as well as colour; changed lines also highlight the
   words that changed.

   Variants:
   - "inline" (default): one column, removed lines above added ones.
   - "split": before and after side by side; stacks on narrow widths.
   - "prose": the text as it reads, with removed words struck through and
     added words highlighted. For short prose like knowledge entries.
   -------------------------------------------------------------------------- */

import { Fragment, useId, useMemo, useState, type ReactNode } from "react";
import { ChevronUpIcon, ChevronsUpDownIcon } from "lucide-react";

import { cn } from "../lib/cn";
import { useOpenGeniText } from "../messages/runtime";
import { Button } from "./button";
import { ErrorMessage, type ErrorDetail } from "./error-message";
import { Skeleton } from "./skeleton";
import { apiErrorTechnicalFacts, userErrorTextWithoutReference } from "./api-error";
import {
  DIFF_ROW_PAGE,
  DIFF_WORD_CELLS,
  buildDiffRows,
  diffLines,
  diffStats,
  diffWords,
  drawnRowWords,
  pageDiffRows,
  type DiffLine,
  type DiffLineKind,
  type DiffRow,
  type DiffSegment,
  type PagedDiffRow,
} from "@opengeni/contracts/text-diff";
import { StableLabel } from "../lib/stable-label";

/* ============================================================================
   Failed loads
   ========================================================================== */

/** A load that failed: what happened, what to do next, and an optional retry. */
export interface FailedLoad {
  /** What happened: "Couldn't load the history". */
  message: string;
  /** What to do next. A raw "Opengeni API 404: ..." string is replaced with advice. */
  detail?: ReactNode | undefined;
  /** The error itself: its advice stands in for a missing detail, its facts go behind Technical details. */
  cause?: unknown | undefined;
  onRetry?: (() => void) | undefined;
}

const RAW_API_ERROR = /^(?:(?:OpenGeni|Opengeni) )?API (\d{3})\b/u;

/**
 * The line under a failed load's title and its Technical details. An API
 * error never shows as its raw string: the status and reference go behind
 * Technical details (DESIGN.md section 6).
 */
export function failedLoadParts(failure: Pick<FailedLoad, "detail" | "cause">): {
  detail: ReactNode;
  details: ErrorDetail[];
} {
  const raw = typeof failure.detail === "string" ? RAW_API_ERROR.exec(failure.detail) : null;
  const cause =
    failure.cause ??
    (raw
      ? Object.assign(new Error(String(failure.detail)), { status: Number(raw[1]) })
      : undefined);
  if (cause === undefined) return { detail: failure.detail, details: [] };
  return {
    detail: failure.detail && !raw ? failure.detail : userErrorTextWithoutReference(cause),
    details: apiErrorTechnicalFacts(cause),
  };
}

/* ============================================================================
   Diff logic (pure)
   ========================================================================== */

// The pure diff lives in contracts, so a card that counts changed lines and
// this view that draws them always agree.
export { buildDiffRows, diffLines, diffStats, diffWords };
export type { DiffLine, DiffLineKind, DiffRow, DiffSegment };

/* ============================================================================
   Rendering
   ========================================================================== */

export type DiffViewVariant = "inline" | "split" | "prose";
export type DiffFormat = "text" | "markdown" | "code";

export interface DiffViewProps {
  /** Precomputed lines, for example from the server. */
  lines?: readonly DiffLine[] | undefined;
  /** Or two texts to compare. */
  before?: string | undefined;
  after?: string | undefined;
  variant?: DiffViewVariant | undefined;
  /**
   * "markdown" (default) shows headings and bullets as they read; "text"
   * shows lines as they are; "code" uses the mono face.
   */
  format?: DiffFormat | undefined;
  /** "md" is 14px text; "sm" is 12px for lists and review queues. */
  size?: "sm" | "md" | undefined;
  /** Unchanged lines kept around each change before the rest collapses. Infinity shows all. */
  context?: number | undefined;
  /**
   * Rows drawn at first (default 400); "Show more" draws more. An approval
   * with several diffs shares one page between them; with 0 the diff shows
   * its title and counts, and its rows a click away.
   */
  initialRows?: number | undefined;
  /**
   * Word-highlight work for the first rows (default one page's worth). An
   * approval with several diffs shares one page's worth between them.
   */
  wordCells?: number | undefined;
  /** A heading inside the frame, for example the entry's name. */
  title?: ReactNode | undefined;
  /** Quiet line under the title: "From schedule Weekly dependency update PR". */
  meta?: ReactNode | undefined;
  /** Buttons on the right of the header: Approve, Restore. */
  actions?: ReactNode | undefined;
  /** Hide the added and removed counts. */
  hideStats?: boolean | undefined;
  /**
   * Counts to show while a diff given no lines waits to be compared, with
   * `initialRows` 0. Without them, it shows no counts until it's opened.
   */
  stats?: { added: number; removed: number } | undefined;
  /** Accessible name when there is no title. */
  label?: string | undefined;
  loading?: boolean | undefined;
  /** What happened, what to do next, and an optional retry. */
  error?: FailedLoad | undefined;
  /** Shown when nothing changed. */
  emptyMessage?: ReactNode | undefined;
  /** No frame: for use inside a sheet section or a review pane that has its own. */
  bare?: boolean | undefined;
  className?: string | undefined;
}

const GLYPH: Record<DiffLineKind, string> = { context: "", added: "+", removed: "−" };
const SR_LABEL: Record<DiffLineKind, string> = {
  context: "",
  added: "Added: ",
  removed: "Removed: ",
};

function isBlank(text: string) {
  return text.trim() === "";
}

/** Headings and bullets read as text, not as markdown syntax; a nested bullet keeps its indent. */
function renderText(
  text: string,
  format: DiffFormat,
): { node: ReactNode; heading: boolean; bullet: boolean; indent: number } {
  if (format !== "markdown") return { node: text, heading: false, bullet: false, indent: 0 };
  const heading = /^(#{1,6})\s+(.*)$/.exec(text);
  if (heading) return { node: heading[2], heading: true, bullet: false, indent: 0 };
  const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(text);
  if (bullet)
    return {
      node: bullet[2],
      heading: false,
      bullet: true,
      indent: bullet[1]!.replace(/\t/gu, "    ").length,
    };
  return { node: text, heading: false, bullet: false, indent: 0 };
}

/**
 * Lines a markdown diff shows as written rather than rendered: those inside
 * a fenced block (and its fences), where indentation and markers are the
 * content, in the mono face; and a removed and added line that would render
 * the same (a heading's level, a bullet's marker), so the change still shows.
 */
function literalLines(lines: readonly DiffLine[]): Map<DiffLine, DiffFormat> {
  const literal = new Map<DiffLine, DiffFormat>();
  // Each side has its own fences: a removed line is on the old text, an added one on the new.
  const open = { before: null as string | null, after: null as string | null };
  for (const line of lines) {
    // A Skill file that mixes line endings marks a CRLF line end ␍␊, a CR one ␍.
    const text = line.text.replace(/\u240d\u240a?$/u, "");
    const fence = /^\s*(`{3,}|~{3,})/u.exec(text)?.[1];
    // A closing fence has nothing after it; "```bash" inside a block is content.
    // Like an opener, it may be indented, as in a list item.
    const closer = /^\s*(`{3,}|~{3,})\s*$/u.exec(text)?.[1];
    const sides =
      line.kind === "removed"
        ? (["before"] as const)
        : line.kind === "added"
          ? (["after"] as const)
          : (["before", "after"] as const);
    let inside = false;
    for (const side of sides) {
      const current = open[side];
      if (current !== null) {
        inside = true;
        if (closer && closer[0] === current[0] && closer.length >= current.length) {
          open[side] = null;
        }
      } else if (fence) {
        inside = true;
        open[side] = fence;
      }
    }
    if (inside) literal.set(line, "code");
  }
  const shown = (line: DiffLine) => {
    const { node, heading, indent } = renderText(line.text, "markdown");
    return `${heading ? "#" : ""}${" ".repeat(indent)}${String(node)}`;
  };
  // One pass per block: removed lines grouped by how they render, then by
  // what they say, so a large rewrite stays linear.
  let index = 0;
  while (index < lines.length) {
    if (lines[index]!.kind === "context") {
      index += 1;
      continue;
    }
    let end = index;
    while (end < lines.length && lines[end]!.kind !== "context") end += 1;
    const block = lines.slice(index, end).filter((line) => !literal.has(line));
    const removed = new Map<string, Map<string, DiffLine[]>>();
    for (const line of block) {
      if (line.kind !== "removed") continue;
      const key = shown(line);
      const byText = removed.get(key) ?? new Map<string, DiffLine[]>();
      const same = byText.get(line.text) ?? [];
      same.push(line);
      byText.set(line.text, same);
      removed.set(key, byText);
    }
    for (const line of block) {
      if (line.kind !== "added") continue;
      const byText = removed.get(shown(line));
      if (!byText) continue;
      // A heading's levels or a bullet's markers: a handful of texts at most.
      for (const [text, matches] of byText) {
        if (text === line.text) continue;
        literal.set(line, "text");
        for (const match of matches) literal.set(match, "text");
        // Marked once; later added lines only need marking themselves.
        matches.length = 0;
      }
    }
    index = end;
  }
  return literal;
}

/** Strip the markdown marker from the first segment so word highlights line up. */
function stripMarker(words: DiffSegment[], format: DiffFormat): DiffSegment[] {
  if (format !== "markdown" || words.length === 0) return words;
  const [first, ...rest] = words;
  const stripped = first!.text.replace(/^(#{1,6}\s+|\s*[-*+]\s+)/, "");
  return stripped === "" ? rest : [{ ...first!, text: stripped }, ...rest];
}

function Words({ words, kind }: { words: DiffSegment[]; kind: DiffLineKind }) {
  return (
    <>
      {words.map((segment, index) =>
        segment.kind === "same" ? (
          // oxlint-disable-next-line react/no-array-index-key -- segments never reorder
          <Fragment key={index}>{segment.text}</Fragment>
        ) : kind === "added" ? (
          // oxlint-disable-next-line react/no-array-index-key -- segments never reorder
          <ins key={index} className="rounded-[3px] bg-og-status-idle/20 px-px no-underline">
            {segment.text}
          </ins>
        ) : (
          <del
            // oxlint-disable-next-line react/no-array-index-key -- segments never reorder
            key={index}
            className="rounded-[3px] bg-og-danger/15 px-px line-through decoration-og-danger/60"
          >
            {segment.text}
          </del>
        ),
      )}
    </>
  );
}

function LineRow({
  line,
  words,
  format,
  size,
  side,
}: {
  line: DiffLine;
  words?: DiffSegment[] | undefined;
  format: DiffFormat;
  size: "sm" | "md";
  /** In split view, which column this row is in. */
  side?: "before" | "after" | undefined;
}) {
  const t = useOpenGeniText();
  const { node, heading, bullet, indent } = renderText(line.text, format);
  const blank = isBlank(line.text);
  return (
    <div
      className={cn(
        // A change is a soft tint with a coloured rule on its left edge, the
        // way the text reads in a review, not a row in a table.
        "grid min-w-0 grid-cols-[1rem_minmax(0,1fr)] gap-x-1.5 rounded-r-[6px] border-l-2 border-transparent pr-3 pl-2",
        size === "sm" ? "text-xs leading-4.5" : "text-sm leading-5",
        line.kind === "added" && "border-og-status-idle/70 bg-og-status-idle/[0.07]",
        line.kind === "removed" && "border-og-danger/60 bg-og-danger/[0.06]",
        blank ? "min-h-2" : "py-1",
        heading && "not-first:pt-2.5",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "text-center font-og-mono text-og-fg-subtle select-none",
          line.kind === "added" && "text-og-status-idle",
          line.kind === "removed" && "text-og-danger",
        )}
      >
        {side === undefined || line.kind !== "context" ? GLYPH[line.kind] : ""}
      </span>
      <span
        className={cn(
          // "pretty" keeps a lone "1." from dangling after a hyphen break.
          "min-w-0 break-words whitespace-pre-wrap text-pretty",
          format === "code" && "font-og-mono text-xs leading-5",
          heading && "font-semibold",
          line.kind === "context"
            ? "text-og-fg-muted"
            : line.kind === "removed"
              ? "text-og-fg-label"
              : "text-og-fg",
          heading && line.kind === "context" && "text-og-fg",
          bullet && "relative pl-3.5",
        )}
        style={indent > 0 ? { marginLeft: `${indent}ch` } : undefined}
      >
        {bullet ? (
          <span aria-hidden="true" className="absolute left-0.5 text-og-fg-subtle">
            •
          </span>
        ) : null}
        {SR_LABEL[line.kind] ? <span className="sr-only">{SR_LABEL[line.kind]}</span> : null}
        {blank && line.kind !== "context" ? (
          <span className="sr-only">{t("reviewChanges.blankLine")}</span>
        ) : null}
        {words ? <Words words={stripMarker(words, format)} kind={line.kind} /> : node}
      </span>
    </div>
  );
}

function FoldButton({
  label,
  onExpand,
  size,
  hide,
}: {
  label: string;
  onExpand: () => void;
  size: "sm" | "md";
  /** Closes an opened fold instead of opening one. */
  hide?: boolean | undefined;
}) {
  return (
    <button
      type="button"
      onClick={onExpand}
      className={cn(
        "flex w-full items-center gap-2 bg-og-surface-2/60 px-4 text-left text-og-fg-muted transition-colors duration-[120ms] hover:bg-og-surface-2 hover:text-og-fg pointer-coarse:min-h-11",
        size === "sm" ? "h-7 text-xs" : "h-8 text-xs",
      )}
    >
      {hide ? (
        <ChevronUpIcon aria-hidden="true" className="size-3.5 shrink-0" />
      ) : (
        <ChevronsUpDownIcon aria-hidden="true" className="size-3.5 shrink-0" />
      )}
      <StableLabel>{label}</StableLabel>
    </button>
  );
}

/** A fold of unchanged lines, or a control on one the person opened. */
type FoldRow = Extract<PagedDiffRow, { type: "collapsed" | "fold" }>;

function Stats({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-2 text-og-2xs leading-4 font-medium tabular-nums">
      {added > 0 ? (
        <span className="text-og-status-idle">
          +{added}
          <span className="sr-only"> added</span>
        </span>
      ) : null}
      {removed > 0 ? (
        <span className="text-og-danger">
          −{removed}
          <span className="sr-only"> removed</span>
        </span>
      ) : null}
    </span>
  );
}

function InlineBody({
  rows,
  format,
  literal,
  size,
  fold,
}: {
  rows: PagedDiffRow[];
  format: DiffFormat;
  /** Lines shown as written instead of in `format`. */
  literal: ReadonlyMap<DiffLine, DiffFormat>;
  size: "sm" | "md";
  fold: (row: FoldRow) => ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 py-2">
      {rows.map((row, index) =>
        row.type !== "line" ? (
          <Fragment key={row.type === "fold" ? `${row.id}-${row.action}` : row.id}>
            {fold(row)}
          </Fragment>
        ) : (
          <LineRow
            // oxlint-disable-next-line react/no-array-index-key -- rows never reorder
            key={index}
            line={row.line}
            words={row.words}
            format={literal.get(row.line) ?? format}
            size={size}
          />
        ),
      )}
    </div>
  );
}

function SplitBody({
  rows,
  format,
  literal,
  size,
  fold,
}: {
  rows: PagedDiffRow[];
  format: DiffFormat;
  /** Lines shown as written instead of in `format`. */
  literal: ReadonlyMap<DiffLine, DiffFormat>;
  size: "sm" | "md";
  fold: (row: FoldRow) => ReactNode;
}) {
  // Align each changed block: removed on the left, added on the right.
  type Pair =
    | {
        key: string;
        before?: (DiffRow & { type: "line" }) | undefined;
        after?: (DiffRow & { type: "line" }) | undefined;
      }
    | { key: string; fold: FoldRow };
  const pairs: Pair[] = [];
  const key = () => `row-${pairs.length}`;
  let index = 0;
  while (index < rows.length) {
    const row = rows[index]!;
    if (row.type !== "line") {
      pairs.push({ key: key(), fold: row });
      index += 1;
      continue;
    }
    if (row.line.kind === "context") {
      pairs.push({ key: key(), before: row, after: row });
      index += 1;
      continue;
    }
    const removed: Array<DiffRow & { type: "line" }> = [];
    const added: Array<DiffRow & { type: "line" }> = [];
    while (index < rows.length) {
      const next = rows[index]!;
      if (next.type !== "line" || next.line.kind === "context") break;
      if (next.line.kind === "removed") removed.push(next);
      else added.push(next);
      index += 1;
    }
    for (let at = 0; at < Math.max(removed.length, added.length); at += 1) {
      pairs.push({ key: key(), before: removed[at], after: added[at] });
    }
  }
  const column = (side: "before" | "after") => (
    <div className="min-w-0 py-2">
      <div className="px-4 pb-1.5 text-xs leading-4.5 font-medium text-og-fg-subtle">
        {side === "before" ? "Before" : "After"}
      </div>
      {pairs.map((pair) => {
        if ("fold" in pair) return <Fragment key={pair.key}>{fold(pair.fold)}</Fragment>;
        const row = side === "before" ? pair.before : pair.after;
        if (!row) {
          return (
            <div
              key={pair.key}
              aria-hidden="true"
              className={cn(size === "sm" ? "h-[22px]" : "h-6", "bg-og-surface-2/40")}
            />
          );
        }
        return (
          <LineRow
            key={pair.key}
            line={row.line}
            words={row.words}
            format={literal.get(row.line) ?? format}
            size={size}
            side={side}
          />
        );
      })}
    </div>
  );
  return (
    <div className="grid min-w-0 divide-y divide-og-border @xl/diff:grid-cols-2 @xl/diff:divide-x @xl/diff:divide-y-0">
      {column("before")}
      {column("after")}
    </div>
  );
}

function ProseBody({
  lines,
  format,
  size,
}: {
  lines: readonly DiffLine[];
  format: DiffFormat;
  size: "sm" | "md";
}) {
  // Pair changes into single flowing lines where possible.
  const rows = buildDiffRows(lines, Number.POSITIVE_INFINITY);
  const out: ReactNode[] = [];
  let index = 0;
  while (index < rows.length) {
    const row = rows[index]!;
    if (row.type !== "line") {
      index += 1;
      continue;
    }
    const next = rows[index + 1];
    const pairedRemoved =
      row.line.kind === "removed" &&
      next?.type === "line" &&
      next.line.kind === "added" &&
      row.words;
    if (pairedRemoved && next.type === "line") {
      const words = stripMarker(diffWords(row.line.text, next.line.text), format);
      const { heading, bullet } = renderText(next.line.text, format);
      out.push(
        <p
          key={index}
          className={cn(
            "min-w-0 break-words text-og-fg",
            heading && "font-semibold",
            bullet && "relative pl-3.5",
          )}
        >
          {bullet ? (
            <span aria-hidden="true" className="absolute left-0.5 text-og-fg-subtle">
              •
            </span>
          ) : null}
          <span className="sr-only">Changed: </span>
          {words.map((segment, at) =>
            segment.kind === "same" ? (
              // oxlint-disable-next-line react/no-array-index-key -- segments never reorder
              <Fragment key={at}>{segment.text}</Fragment>
            ) : segment.kind === "added" ? (
              <ins
                // oxlint-disable-next-line react/no-array-index-key -- segments never reorder
                key={at}
                className="rounded-[3px] bg-og-status-idle/20 px-0.5 text-og-fg no-underline"
              >
                <span className="sr-only">added </span>
                {segment.text}
              </ins>
            ) : (
              // oxlint-disable-next-line react/no-array-index-key -- segments never reorder
              <del key={at} className="rounded-[3px] px-0.5 text-og-danger decoration-og-danger/60">
                <span className="sr-only">removed </span>
                {segment.text}
              </del>
            ),
          )}
        </p>,
      );
      index += 2;
      continue;
    }
    const { node, heading, bullet } = renderText(row.line.text, format);
    if (isBlank(row.line.text)) {
      index += 1;
      continue;
    }
    out.push(
      <p
        key={index}
        className={cn(
          "min-w-0 break-words",
          heading && "font-semibold",
          bullet && "relative pl-3.5",
          row.line.kind === "context" && "text-og-fg-muted",
          heading && row.line.kind === "context" && "text-og-fg",
        )}
      >
        {bullet ? (
          <span aria-hidden="true" className="absolute left-0.5 text-og-fg-subtle">
            •
          </span>
        ) : null}
        {row.line.kind === "added" ? (
          <ins className="rounded-[3px] bg-og-status-idle/20 px-0.5 text-og-fg no-underline">
            <span className="sr-only">Added: </span>
            {node}
          </ins>
        ) : row.line.kind === "removed" ? (
          <del className="rounded-[3px] px-0.5 text-og-danger decoration-og-danger/60">
            <span className="sr-only">Removed: </span>
            {node}
          </del>
        ) : (
          node
        )}
      </p>,
    );
    index += 1;
  }
  return (
    <div
      className={cn(
        "flex flex-col gap-1.5 px-4 py-3",
        size === "sm" ? "text-xs leading-4.5" : "text-sm leading-5",
        format === "code" && "font-og-mono",
      )}
    >
      {out}
    </div>
  );
}

/** Loading placeholder lines, shaped like a short document. */
function LoadingBody() {
  return (
    <div aria-hidden="true" className="flex flex-col gap-2.5 px-4 py-3.5">
      {["w-40", "w-4/5", "w-3/5", "w-2/3"].map((width) => (
        <Skeleton key={width} className={cn("h-3 rounded-full bg-og-surface-3", width)} />
      ))}
    </div>
  );
}

/** Inline added and removed text with context. */
export function DiffView({
  lines: linesProp,
  before = "",
  after = "",
  variant = "inline",
  format = "markdown",
  size = "md",
  context = 3,
  initialRows = DIFF_ROW_PAGE,
  wordCells = DIFF_WORD_CELLS,
  title,
  meta,
  actions,
  hideStats,
  stats: pendingStats,
  label,
  loading,
  error,
  emptyMessage = "No changes. This version matches the one before it.",
  bare,
  className,
}: DiffViewProps) {
  const titleId = useId();
  // A large change draws a page of rows at a time, so it opens quickly; with
  // none to draw yet, its rows wait until the person opens it. Given no
  // lines, it isn't compared until then either.
  const [limit, setLimit] = useState(initialRows);
  const deferred = limit <= 0;
  const pending = deferred && linesProp === undefined;
  const lines = useMemo(() => {
    if (pending) return [];
    const all = linesProp ?? diffLines(before, after);
    if (format === "code") return all;
    // Flowing prose has no rows to show a blank line in, so it drops them all.
    if (variant === "prose") return all.filter((line) => !isBlank(line.text));
    // Unchanged blank lines only space out prose, so they're dropped; an
    // added or removed one is part of what saves, so it stays and counts.
    return all.filter((line) => line.kind !== "context" || !isBlank(line.text));
  }, [after, before, format, linesProp, pending, variant]);
  // Word highlights wait until a row is drawn, so a long diff opens quickly.
  const rows = useMemo(
    () => (deferred ? [] : buildDiffRows(lines, context, { words: false })),
    [context, deferred, lines],
  );
  const literal = useMemo(
    () =>
      format === "markdown" && !deferred ? literalLines(lines) : new Map<DiffLine, DiffFormat>(),
    [deferred, format, lines],
  );
  // An opened fold shows a page of its lines at a time, and can close again.
  const [opened, setOpened] = useState<ReadonlyMap<string, number>>(() => new Map());
  const openMore = (id: string) =>
    setOpened((current) => new Map(current).set(id, (current.get(id) ?? 0) + DIFF_ROW_PAGE));
  const close = (id: string) =>
    setOpened((current) => {
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  const page = useMemo(() => {
    const paged = pageDiffRows(rows, opened, limit);
    // Each "Show more" brings its own page's worth of word-highlight work.
    const pages = Math.max(0, Math.ceil((limit - initialRows) / DIFF_ROW_PAGE));
    const budget = wordCells + DIFF_WORD_CELLS * pages;
    return { rows: drawnRowWords(paged.rows, budget), hidden: paged.hidden };
  }, [opened, limit, rows, initialRows, wordCells]);
  const proseHidden = Math.max(0, lines.length - limit);
  const hidden = variant === "prose" ? proseHidden : deferred ? 1 : page.hidden;
  const nothingShown = deferred || page.rows.length === 0;
  const t = useOpenGeniText();
  const fold = (row: FoldRow) => {
    const count = row.type === "collapsed" ? row.lines.length : row.count;
    if (row.type === "fold" && row.action === "hide") {
      return (
        <FoldButton
          hide
          size={size}
          onExpand={() => close(row.id)}
          label={t("reviewChanges.hideUnchangedLines")}
        />
      );
    }
    return (
      <FoldButton
        size={size}
        onExpand={() => openMore(row.id)}
        label={
          count === 1
            ? t("reviewChanges.showOneUnchangedLine")
            : count > DIFF_ROW_PAGE
              ? t("reviewChanges.showSomeUnchangedLines", { shown: DIFF_ROW_PAGE, count })
              : t("reviewChanges.showUnchangedLines", { count })
        }
      />
    );
  };
  const stats = pending && pendingStats ? pendingStats : diffStats(lines);
  const failure = error ? failedLoadParts(error) : undefined;
  const unchanged = !loading && !error && !pending && stats.added === 0 && stats.removed === 0;
  const showStats =
    !hideStats && !loading && !error && !unchanged && (!pending || pendingStats !== undefined);
  const hasHeader = Boolean(title || meta || actions || showStats);

  return (
    <figure
      aria-labelledby={title ? titleId : undefined}
      aria-label={title ? undefined : (label ?? "Changes")}
      aria-busy={loading || undefined}
      data-variant={variant}
      className={cn(
        "@container/diff m-0 min-w-0 overflow-hidden",
        !bare && "rounded-[14px] border border-og-border bg-og-surface-1",
        className,
      )}
    >
      {hasHeader ? (
        <figcaption
          className={cn(
            "flex min-w-0 flex-col gap-3 px-4 py-3 @lg/diff:flex-row @lg/diff:items-start @lg/diff:justify-between @lg/diff:gap-4",
            !bare && "border-b border-og-border",
            bare && "px-0 pt-0",
          )}
        >
          <div className="min-w-0 flex-1">
            {title ? (
              <div id={titleId} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <span className="min-w-0 text-sm font-semibold text-og-fg">{title}</span>
                {showStats ? <Stats {...stats} /> : null}
              </div>
            ) : showStats ? (
              <Stats {...stats} />
            ) : null}
            {meta ? (
              <div className="mt-0.5 text-xs leading-4.5 text-og-fg-muted">{meta}</div>
            ) : null}
          </div>
          {actions ? (
            <div className="flex min-w-0 flex-wrap items-center gap-2 @lg/diff:shrink-0 @lg/diff:justify-end">
              {actions}
            </div>
          ) : null}
        </figcaption>
      ) : null}
      {loading ? (
        <>
          <span className="sr-only">Loading the changes</span>
          <LoadingBody />
        </>
      ) : error ? (
        <ErrorMessage
          title={error.message}
          details={failure?.details}
          action={
            error.onRetry ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={error.onRetry}
                className="pointer-coarse:min-h-11"
              >
                Try again
              </Button>
            ) : undefined
          }
          className="px-4 py-4"
        >
          {failure?.detail}
        </ErrorMessage>
      ) : unchanged ? (
        <p className="px-4 py-4 text-sm text-og-fg-muted">{emptyMessage}</p>
      ) : nothingShown ? null : variant === "prose" ? (
        <ProseBody
          lines={proseHidden > 0 ? lines.slice(0, limit) : lines}
          format={format}
          size={size}
        />
      ) : variant === "split" ? (
        <SplitBody rows={page.rows} format={format} literal={literal} size={size} fold={fold} />
      ) : (
        <InlineBody rows={page.rows} format={format} literal={literal} size={size} fold={fold} />
      )}
      {!loading && !error && !unchanged && hidden > 0 ? (
        <FoldButton
          size={size}
          onExpand={() => setLimit((current) => current + DIFF_ROW_PAGE)}
          label={
            nothingShown
              ? t("reviewChanges.showChanges")
              : hidden === 1
                ? t("reviewChanges.showOneMoreLine")
                : t("reviewChanges.showMoreLines", { count: hidden })
          }
        />
      ) : null}
    </figure>
  );
}
