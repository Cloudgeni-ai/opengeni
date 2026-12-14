import type { ToolActionReview } from "@opengeni/sdk";
import {
  DIFF_ALIGN_CELLS,
  DIFF_PLAN_LINES,
  DIFF_ROW_PAGE,
  buildDiffRows,
  countDiffRows,
  diffContentKey,
  diffLines,
  diffStats,
  pageDiffRows,
  planDiffLines,
  shareDiffRowPage,
  type DiffLine,
} from "@opengeni/contracts/text-diff";
import { useOpenGeniText } from "@opengeni/react/messages";
import { useMemo, useState } from "react";
import { Pressable, Text, View, type TextStyle } from "react-native";
import { Icon } from "./icon";
import { fontStyle, useNativeTimelineTheme } from "./theme";

/**
 * One change; `note` is a quiet line by its title ("New file"), `code` reads
 * it in the mono face, `empty` says what changes when no line does.
 */
export type NativeReviewChange = NonNullable<ToolActionReview["changes"]>[number] & {
  note?: string | undefined;
  code?: boolean | undefined;
  empty?: string | undefined;
};
type ReviewChange = NativeReviewChange;

/**
 * What an update changes, as the web card shows it: short values on one row
 * each, the old value struck through; long text and lists as a line diff
 * with unchanged lines folded behind "Show N unchanged lines".
 */
export function NativeReviewChanges({ changes }: { changes: readonly ReviewChange[] }) {
  const theme = useNativeTimelineTheme();
  const t = useOpenGeniText();
  const c = theme.colors;
  const small: TextStyle = { ...fontStyle(theme), fontSize: theme.size.sm, lineHeight: 18 };
  const values = changes.filter((change) => change.format === "value");
  // The diffs share one page of rows, so many changed files still open quickly.
  const diffs = useMemo(() => {
    // Aligning lines is shared work too: a diff past it is compared when opened.
    const align = { cells: DIFF_ALIGN_CELLS, lines: DIFF_PLAN_LINES };
    const each = changes
      .filter((change) => change.format !== "value")
      .map((change) => {
        const plan = planDiffLines(change.before ?? "", change.after ?? "", align);
        const lines = plan.kind === "exact" ? drawnLines(plan.lines) : undefined;
        // A list's unchanged items stay folded; text keeps lines around each change.
        const context = change.format === "list" ? 0 : 2;
        return {
          change,
          lines,
          stats: plan.kind === "exact" ? undefined : plan.stats,
          rough: plan.kind === "rough",
          context,
          rows: lines ? countDiffRows(lines, context) : 0,
          content: diffContentKey(change.before ?? "", change.after ?? ""),
        };
      });
    const starts = shareDiffRowPage(each.map((diff) => diff.rows));
    return each.map((diff, index) => ({
      ...diff,
      // Not compared yet: its title, with its changes a tap away.
      initialRows: diff.lines === undefined ? 0 : starts[index]!,
    }));
  }, [changes]);
  return (
    <View style={{ gap: 12 }}>
      {values.length > 0 ? (
        <View style={{ borderTopWidth: 1, borderBottomWidth: 1, borderColor: c.border }}>
          {values.map((change, index) => (
            <View
              key={change.key}
              style={{
                flexDirection: "row",
                gap: 12,
                paddingVertical: 10,
                borderTopWidth: index === 0 ? 0 : 1,
                borderColor: c.border,
              }}
            >
              <Text style={{ ...small, color: c["fg-muted"], width: 96 }}>{change.label}</Text>
              <Text style={{ ...small, color: c.fg, flex: 1, minWidth: 0 }}>
                {change.before !== null ? (
                  <>
                    <Text
                      accessibilityLabel={`${change.before} ${t("toolActionReview.changesTo")}`}
                      style={{ color: c["fg-muted"], textDecorationLine: "line-through" }}
                    >
                      {change.before}
                    </Text>
                    <Text style={{ color: c["fg-muted"] }}>{" → "}</Text>
                  </>
                ) : null}
                <Text style={fontStyle(theme, 500)}>
                  {change.after ?? t("toolActionReview.none")}
                </Text>
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {diffs.map(({ change, lines, stats, rough, context, initialRows, content }) => (
        <NativeDiff
          // New content starts over: its own first page, with no folds open.
          key={`${change.key}:${initialRows}:${content}`}
          change={change}
          lines={lines}
          stats={stats}
          rough={rough}
          context={context}
          initialRows={initialRows}
        />
      ))}
    </View>
  );
}

/** Unchanged blank lines only space out prose, so they're dropped; an added or removed one is part of what saves, so it stays and counts. */
function drawnLines(lines: readonly DiffLine[]): DiffLine[] {
  return lines.filter((line) => line.kind !== "context" || line.text.trim() !== "");
}

function NativeDiff({
  change,
  lines: linesProp,
  stats: plannedStats,
  rough = false,
  context,
  initialRows,
}: {
  change: ReviewChange;
  /** The compared lines; without them the diff is compared when opened. */
  lines: readonly DiffLine[] | undefined;
  /** Counts to show until a diff given no lines is opened and compared. */
  stats?: { added: number; removed: number } | undefined;
  /** Too large to compare line by line: its changed middle reads as removed and added lines. */
  rough?: boolean;
  context: number;
  /** Rows drawn at first; with 0 the diff shows its title and counts, and its rows a tap away. */
  initialRows: number;
}) {
  const theme = useNativeTimelineTheme();
  const t = useOpenGeniText();
  const c = theme.colors;
  const small: TextStyle = { ...fontStyle(theme), fontSize: theme.size.sm, lineHeight: 18 };
  // A large change draws a page of rows at a time, so it opens quickly; with
  // none to draw yet, its rows wait until the person opens it.
  const [limit, setLimit] = useState(initialRows);
  const deferred = limit <= 0;
  const pending = deferred && linesProp === undefined;
  const lines = useMemo(
    () =>
      linesProp ?? (pending ? [] : drawnLines(diffLines(change.before ?? "", change.after ?? ""))),
    [change.after, change.before, linesProp, pending],
  );
  // Mobile draws no word highlights, so the pairs aren't compared word by word.
  const rows = useMemo(
    () => (deferred ? [] : buildDiffRows(lines, context, { words: false })),
    [context, deferred, lines],
  );
  const stats = pending && plannedStats ? plannedStats : diffStats(lines);
  // An opened fold shows a page of its lines at a time, and can close again.
  const [opened, setOpened] = useState<ReadonlyMap<string, number>>(() => new Map());
  const page = useMemo(() => pageDiffRows(rows, opened, limit), [opened, limit, rows]);
  const fold = (key: string, label: string, onPress: () => void, hide = false) => (
    <Pressable
      key={key}
      accessibilityRole="button"
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: 32,
        paddingHorizontal: 10,
      }}
    >
      <Icon name={hide ? "chevron-up" : "chevrons-up-down"} size={14} color={c["fg-muted"]} />
      <Text style={{ ...small, color: c["fg-muted"] }}>{label}</Text>
    </Pressable>
  );
  const line = (each: DiffLine, key: string) => (
    <View
      key={key}
      // The +/− glyph and tint are visual only; a screen reader hears the change.
      accessible={each.kind !== "context"}
      accessibilityLabel={
        each.kind === "context"
          ? undefined
          : t(each.kind === "added" ? "reviewChanges.addedLine" : "reviewChanges.removedLine", {
              text: each.text.trim() === "" ? t("reviewChanges.blankLine") : each.text,
            })
      }
      style={{
        flexDirection: "row",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 2,
        borderLeftWidth: 2,
        borderColor:
          each.kind === "added"
            ? c["status-idle"]
            : each.kind === "removed"
              ? c.danger
              : "transparent",
        backgroundColor:
          each.kind === "added"
            ? c["diff-add-bg"]
            : each.kind === "removed"
              ? c["diff-del-bg"]
              : "transparent",
      }}
    >
      <Text
        accessibilityElementsHidden
        importantForAccessibility="no"
        style={{
          ...small,
          width: 10,
          color: each.kind === "added" ? c["status-idle"] : c.danger,
        }}
      >
        {each.kind === "added" ? "+" : each.kind === "removed" ? "−" : ""}
      </Text>
      <Text
        selectable
        style={{
          ...small,
          ...(change.code ? fontStyle(theme, 400, "mono") : null),
          flex: 1,
          minWidth: 0,
          color: each.kind === "context" ? c["fg-muted"] : c.fg,
        }}
      >
        {each.text}
      </Text>
    </View>
  );
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: c.border,
        borderRadius: theme.radius.md,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "baseline",
          flexWrap: "wrap",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderColor: c.border,
        }}
      >
        <Text style={{ ...small, ...fontStyle(theme, 500), color: c.fg, flexShrink: 1 }}>
          {change.label}
        </Text>
        {change.note || rough ? (
          <Text style={{ ...small, fontSize: theme.size.xs, color: c["fg-muted"] }}>
            {[change.note, rough ? t("reviewChanges.tooLargeToCompare") : undefined]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        ) : null}
        {stats.added > 0 ? (
          <Text style={{ ...small, fontSize: theme.size.xs, color: c["status-idle"] }}>
            +{stats.added}
          </Text>
        ) : null}
        {stats.removed > 0 ? (
          <Text style={{ ...small, fontSize: theme.size.xs, color: c.danger }}>
            −{stats.removed}
          </Text>
        ) : null}
      </View>
      {!pending && stats.added === 0 && stats.removed === 0 && change.empty ? (
        <Text style={{ ...small, color: c["fg-muted"], padding: 10 }}>{change.empty}</Text>
      ) : (
        <View style={{ paddingVertical: 6, gap: 1 }}>
          {page.rows.map((row, index) => {
            if (row.type === "line") return line(row.line, `line-${index}`);
            if (row.type === "fold" && row.action === "hide") {
              return fold(
                `${row.id}-hide`,
                t("reviewChanges.hideUnchangedLines"),
                () =>
                  setOpened((current) => {
                    const next = new Map(current);
                    next.delete(row.id);
                    return next;
                  }),
                true,
              );
            }
            const count = row.type === "collapsed" ? row.lines.length : row.count;
            return fold(
              row.type === "collapsed" ? row.id : `${row.id}-more`,
              count === 1
                ? t("reviewChanges.showOneUnchangedLine")
                : count > DIFF_ROW_PAGE
                  ? t("reviewChanges.showSomeUnchangedLines", { shown: DIFF_ROW_PAGE, count })
                  : t("reviewChanges.showUnchangedLines", { count }),
              () =>
                setOpened((current) =>
                  new Map(current).set(row.id, (current.get(row.id) ?? 0) + DIFF_ROW_PAGE),
                ),
            );
          })}
          {(deferred && (pending || stats.added + stats.removed > 0)) || page.hidden > 0
            ? fold(
                "more",
                deferred || page.rows.length === 0
                  ? t("reviewChanges.showChanges")
                  : page.hidden === 1
                    ? t("reviewChanges.showOneMoreLine")
                    : t("reviewChanges.showMoreLines", { count: page.hidden }),
                () => setLimit((current) => current + DIFF_ROW_PAGE),
              )
            : null}
        </View>
      )}
    </View>
  );
}
