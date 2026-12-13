import type { ToolActionReview } from "@opengeni/sdk";
import {
  countDiffRows,
  diffContentKey,
  diffLines,
  shareDiffRowPage,
} from "@opengeni/contracts/text-diff";
import { useMemo } from "react";
import { useOpenGeniText } from "../messages/runtime";
import { DiffView, type DiffFormat } from "./diff-view";

type ToolReviewChange = NonNullable<ToolActionReview["changes"]>[number];

/**
 * One change an approval shows. `note` is a quiet line under a diff's title
 * ("New file"); `code` reads a diff in the mono face with lines as they are;
 * `empty` says what changes when no line does ("Only the line endings change.").
 */
export type ReviewChange = Pick<
  ToolReviewChange,
  "key" | "label" | "format" | "before" | "after"
> & {
  note?: string | undefined;
  code?: boolean | undefined;
  empty?: string | undefined;
};

/**
 * What an update changes, one field at a time: short values on one row each,
 * "Memory  On → Off" with the old value struck through, as the card words
 * them; long text as a line diff and lists with their unchanged items folded.
 * Every approval of an update to something that exists reads through this
 * one view: agents, settings, apps, connections and Skills.
 */
export function ReviewChanges({ changes }: { changes: readonly ReviewChange[] }) {
  const t = useOpenGeniText();
  const values = changes.filter((change) => change.format === "value");
  // The diffs share one page of rows, so many changed files still open quickly.
  const diffs = useMemo(() => {
    const each = changes
      .filter((change) => change.format !== "value")
      .map((change) => {
        const format: DiffFormat = change.code
          ? "code"
          : change.format === "text"
            ? "markdown"
            : "text";
        // A list's unchanged items stay folded; text keeps lines around each change.
        const context = change.format === "list" ? 0 : 2;
        const lines = diffLines(change.before ?? "", change.after ?? "");
        // DiffView leaves out unchanged blank lines outside code; count as it draws.
        const drawn =
          format === "code"
            ? lines
            : lines.filter((line) => line.kind !== "context" || line.text.trim() !== "");
        return {
          change,
          format,
          context,
          lines,
          rows: countDiffRows(drawn, context),
          content: diffContentKey(change.before ?? "", change.after ?? ""),
        };
      });
    const starts = shareDiffRowPage(each.map((diff) => diff.rows));
    return each.map((diff, index) => ({ ...diff, initialRows: starts[index]! }));
  }, [changes]);
  return (
    <div className="flex min-w-0 flex-col gap-3" data-og-review-changes="">
      {values.length > 0 ? (
        <dl className="m-0 divide-y divide-og-border border-y border-og-border">
          {values.map((change) => (
            <div
              key={change.key}
              className="flex min-w-0 items-baseline gap-x-4 py-3 text-og-sm"
              data-og-review-value-change=""
            >
              <dt className="m-0 w-32 shrink-0 break-words text-og-fg-muted">{change.label}</dt>
              <dd className="m-0 min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                {change.before !== null ? (
                  <>
                    <del className="text-og-fg-muted line-through">{change.before}</del>
                    <span className="mx-1 text-og-fg-muted" aria-hidden="true">
                      →
                    </span>
                    <span className="sr-only"> {t("toolActionReview.changesTo")} </span>
                  </>
                ) : null}
                <span className="font-medium text-og-fg">
                  {change.after ?? t("toolActionReview.none")}
                </span>
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {diffs.map(({ change, format, context, lines, initialRows, content }) => (
        <DiffView
          // New content starts over: its own first page, with no folds open.
          key={`${change.key}:${initialRows}:${content}`}
          title={change.label}
          meta={change.note}
          lines={lines}
          format={format}
          size="sm"
          emptyMessage={change.empty}
          context={context}
          initialRows={initialRows}
        />
      ))}
    </div>
  );
}
