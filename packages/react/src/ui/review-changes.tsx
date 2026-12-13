import type { ToolActionReview } from "@opengeni/sdk";
import { useOpenGeniText } from "../messages/runtime";
import { DiffView } from "./diff-view";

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
  const diffs = changes.filter((change) => change.format !== "value");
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
      {diffs.map((change) => (
        <DiffView
          key={change.key}
          title={change.label}
          meta={change.note}
          before={change.before ?? ""}
          after={change.after ?? ""}
          format={change.code ? "code" : change.format === "text" ? "markdown" : "text"}
          size="sm"
          emptyMessage={change.empty}
          // A list's unchanged items stay folded; text keeps lines around each change.
          context={change.format === "list" ? 0 : 2}
        />
      ))}
    </div>
  );
}
