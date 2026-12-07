import { useEffect, useMemo, useState, type MouseEvent } from "react";

import { useAppContext } from "@opengeni/react/app/app-context";
import { workspaceSessionPath } from "@opengeni/react/app/lib/routes";
import { apiErrorAdvice, isPermissionDenied } from "@opengeni/react/ui/api-error";
import { Button } from "@opengeni/react/ui/button";
import { ListRow, ListRowSkeleton, RowList, type RowListColumn } from "@opengeni/react/ui/list-row";
import { Notice } from "@opengeni/react/ui/notice";
import { SECTION_TITLE_CLASS } from "@opengeni/react/ui/section";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";

import { FilterChips, type FilterDimension } from "./filter-picker";
import { catalogLabels, modelDisplayName, type ModelLabelSource } from "./model-display";
import {
  dailyCredits,
  SPEND_GROUPS,
  spendSummary,
  spendWindow,
  type SpendGroup,
  type SpendSearch,
} from "./spend-summary";
import { StackedBarChart, type ChartBucket } from "./usage-chart";
import {
  parseModelFilterKey,
  type UsageFilterField,
  type UsageQuery,
  type UsageResponse,
  type UsageScope,
} from "./usage-contract";
import { ShareCell } from "./usage-dashboard";
import { formatBucket, formatMoney, formatMoneyAxis, sourceName } from "./usage-format";
import { breakdownRows } from "./usage-groups";
import { loadUsage } from "./usage-source";

const PANEL = "min-w-0 rounded-lg border border-border";
/** The list shows the largest few; the full dashboard has the rest. */
const LIST_LIMIT = 10;
const COLUMNS: RowListColumn[] = [
  { id: "cost", label: "Credits", width: 96, align: "end", leadsWhenFolded: true },
  { id: "share", label: "Share", width: 112, align: "end" },
];
const NAME_LABEL: Record<SpendGroup, string> = {
  rootSession: "Chat",
  person: "Person",
  model: "Model",
  agent: "Agent",
};
const FILTER_LABEL: Partial<Record<UsageFilterField, string>> = {
  person: "Person",
  model: "Model",
  source: "Source",
  rootSessionId: "Chat",
  workspaceId: "Workspace",
  agentId: "Agent",
  scheduleId: "Automation",
  projectId: "Project",
  provider: "Provider",
};

type Load = { key: string; usage: UsageResponse } | null;

/** One usage query, reloaded when it changes; null loads nothing. */
function useUsageLoad(scope: UsageScope, query: UsageQuery | null) {
  const { client } = useAppContext();
  const key = query ? `${scope.accountId}|${JSON.stringify(query)}` : null;
  const [load, setLoad] = useState<Load>(null);
  const [error, setError] = useState<{ key: string; error: unknown } | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!query || !key) return;
    const controller = new AbortController();
    loadUsage(client, scope, query, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setLoad({ key, usage: data.usage });
      })
      .catch((caught: unknown) => {
        if (!controller.signal.aborted) setError({ key, error: caught });
      });
    return () => controller.abort();
    // The key holds the scope and query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, key, retry]);
  return {
    usage: load?.key === key ? load.usage : null,
    /** The previous selection's numbers, kept on screen while the next one loads. */
    previous: load?.usage ?? null,
    error: error?.key === key ? error.error : null,
    retry: () => {
      setError(null);
      setRetry((count) => count + 1);
    },
  };
}

/**
 * Organization usage, opened from a spending notice: credits per day with the
 * noticed day against a usual day, and where they went, by chat, person, model
 * or agent. Chats open; the other rows narrow the list to their chats.
 */
export function SpendView(props: {
  accountId: string;
  search: SpendSearch;
  onSearchChange: (next: SpendSearch) => void;
  modelLabels?: ReadonlyArray<{ id: string; label: string }>;
  onOpenSession: (sessionId: string, workspaceId: string) => void;
  /** The full usage dashboard for the same days and filters. */
  onOpenDetails: (window: { from: string; to: string }) => void;
  deniedMessage: string;
  /** Tests pin the clock. */
  now?: Date;
}) {
  const [mountedAt] = useState(() => props.now ?? new Date());
  const window = useMemo(
    () => spendWindow(props.search.at, mountedAt),
    [props.search.at, mountedAt],
  );
  const scope = useMemo<UsageScope>(
    () => ({ kind: "organization", accountId: props.accountId, workspaceId: null }),
    [props.accountId],
  );
  // Credits only: the notices count Opengeni credits, never plans or own keys.
  const filters = useMemo(
    () => ({ ...props.search.filters, payer: ["opengeni_credits" as const] }),
    [props.search.filters],
  );
  const chartQuery: UsageQuery = {
    range: "custom",
    from: window.from,
    to: window.to,
    // With a focus day the list loads that day; the chart's grouping then stays put.
    groupBy: window.focus ? "rootSession" : props.search.group,
    filters,
  };
  const listQuery: UsageQuery | null = window.focus
    ? {
        range: "custom",
        from: window.focus,
        to: window.focus,
        groupBy: props.search.group,
        filters,
      }
    : null;
  const chart = useUsageLoad(scope, chartQuery);
  // Without a focus day the chart's response answers the list too.
  const focusList = useUsageLoad(scope, listQuery);
  const list = listQuery ? focusList : chart;
  const labels = useMemo(() => catalogLabels(props.modelLabels ?? []), [props.modelLabels]);

  const failure = chart.error ?? focusList.error;
  if (failure && isPermissionDenied(failure)) {
    return (
      <p role="alert" className="text-sm text-fg-muted">
        {props.deniedMessage}
      </p>
    );
  }
  if (failure) {
    return (
      <div role="alert">
        <Notice
          tone="failed"
          title="Usage couldn't load"
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                chart.retry();
                focusList.retry();
              }}
            >
              Try again
            </Button>
          }
        >
          {apiErrorAdvice(failure)}
        </Notice>
      </div>
    );
  }

  const chartUsage = chart.usage ?? chart.previous;
  const values = chartUsage ? dailyCredits(chartUsage, window.days) : null;
  const summary = values ? spendSummary(values, window, mountedAt) : null;
  const buckets: ChartBucket[] = window.days.map((day, index) => ({
    key: day,
    label: formatBucket(`${day}T00:00:00Z`, "day"),
    title: formatBucket(`${day}T00:00:00Z`, "day", true),
    values: { credits: values?.[index] ?? 0 },
  }));
  const today = mountedAt.toISOString().slice(0, 10);
  const when = window.focus
    ? window.focus === today
      ? "today"
      : `on ${formatBucket(`${window.focus}T00:00:00Z`, "day")}`
    : `in the last ${window.days.length} days`;

  return (
    <div data-spend-view className="flex min-w-0 flex-col gap-6">
      <section
        aria-label="Credits per day"
        aria-busy={!chart.usage || undefined}
        className={`${PANEL} flex flex-col gap-4 p-4`}
      >
        {summary ? (
          <h2 className="text-sm leading-5 font-semibold text-fg">{summary.sentence}</h2>
        ) : (
          <span className="h-5 w-64 max-w-full rounded-[6px] bg-surface-2 animate-og-skeleton" />
        )}
        {values ? (
          <StackedBarChart
            label="Credits used per day"
            buckets={buckets}
            series={[{ id: "credits", label: "Credits", text: "text-chart-1", bg: "bg-chart-1" }]}
            formatValue={(value) => formatMoney(value)}
            formatAxis={formatMoneyAxis}
            showLegend={false}
            emphasis={window.focus ?? undefined}
            {...(window.focus && summary && summary.usual > 0
              ? { reference: { value: summary.usual, label: "Usual day" } }
              : {})}
          />
        ) : (
          <div className="h-[220px] rounded-md bg-surface-2 animate-og-skeleton" />
        )}
      </section>
      <WhereItWent
        when={when}
        search={props.search}
        usage={list.usage}
        stale={list.previous}
        labels={labels}
        groups={SPEND_GROUPS.filter(
          (option) =>
            !chartUsage ||
            option.value === props.search.group ||
            chartUsage.capabilities.groupBy.includes(option.value),
        )}
        onSearchChange={props.onSearchChange}
        onOpenSession={props.onOpenSession}
        onOpenDetails={() => props.onOpenDetails({ from: window.from, to: window.to })}
      />
    </div>
  );
}

function WhereItWent(props: {
  when: string;
  search: SpendSearch;
  usage: UsageResponse | null;
  stale: UsageResponse | null;
  labels: ModelLabelSource;
  /** The groupings this server answers. */
  groups: typeof SPEND_GROUPS;
  onSearchChange: (next: SpendSearch) => void;
  onOpenSession: (sessionId: string, workspaceId: string) => void;
  onOpenDetails: () => void;
}) {
  const { search } = props;
  // Keep the last list while a new grouping loads, unless it was grouped differently.
  const usage = props.usage ?? (props.stale?.groupBy === search.group ? props.stale : null);
  const rows = useMemo(
    () => (usage ? breakdownRows(usage, props.labels) : []),
    [usage, props.labels],
  );
  const shown = rows.slice(0, LIST_LIMIT);
  const total = usage?.totals.chargedMicros ?? 0;
  const dimensions = activeDimensions(search, usage ?? props.stale, rows, props.labels);
  const setFilter = (field: UsageFilterField, values: string[]) => {
    const filters = { ...search.filters };
    if (values.length > 0) (filters as Record<string, string[]>)[field] = values;
    else delete filters[field];
    props.onSearchChange({ ...search, filters });
  };

  return (
    <section
      aria-label="Where it went"
      aria-busy={!props.usage || undefined}
      className="flex min-w-0 flex-col gap-3"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h2 className={SECTION_TITLE_CLASS}>{`Where it went ${props.when}`}</h2>
        <SegmentedControl<SpendGroup>
          size="sm"
          aria-label="Group by"
          value={search.group}
          onValueChange={(group) => props.onSearchChange({ ...search, group })}
          options={props.groups}
        />
      </div>
      <FilterChips
        dimensions={dimensions}
        onChange={(field, values) => setFilter(field as UsageFilterField, values)}
        onClear={() => props.onSearchChange({ ...search, filters: {} })}
      />
      {!usage ? (
        <div className="flex flex-col" aria-hidden="true">
          {[0, 1, 2, 3].map((index) => (
            <ListRowSkeleton key={index} />
          ))}
        </div>
      ) : shown.length === 0 ? (
        <p className="py-6 text-center text-sm text-fg-muted">{`No credits were used ${props.when}.`}</p>
      ) : (
        <RowList
          variant="table"
          label={`Credits by ${NAME_LABEL[search.group].toLowerCase()}`}
          nameLabel={NAME_LABEL[search.group]}
          columns={COLUMNS}
        >
          {shown.map((row) => {
            const cells = {
              cost: <span className="text-sm text-fg tabular-nums">{formatMoney(row.cost)}</span>,
              share: <ShareCell share={total > 0 ? row.cost / total : null} />,
            };
            const meta = row.detail ? [row.detail] : undefined;
            const addon = row.you ? <span className="text-xs text-fg-subtle">You</span> : undefined;
            if (row.sessionId && row.workspaceId) {
              const href = workspaceSessionPath(row.workspaceId, row.sessionId);
              return (
                <ListRow
                  key={row.id}
                  title={row.label}
                  titleAddon={addon}
                  meta={meta}
                  cells={cells}
                  href={href}
                  linkProps={{
                    onClick: (event: MouseEvent<HTMLAnchorElement>) => {
                      if (
                        event.button !== 0 ||
                        event.metaKey ||
                        event.ctrlKey ||
                        event.shiftKey ||
                        event.altKey
                      )
                        return;
                      event.preventDefault();
                      props.onOpenSession(row.sessionId!, row.workspaceId!);
                    },
                  }}
                  indicator="open"
                />
              );
            }
            // People, models and agents narrow the list to their chats.
            const drill = row.filter && search.group !== "rootSession" ? row.filter : null;
            return (
              <ListRow
                key={row.id}
                title={row.label}
                titleAddon={addon}
                meta={meta}
                cells={cells}
                {...(drill
                  ? {
                      onOpen: () =>
                        props.onSearchChange({
                          ...search,
                          group: "rootSession",
                          filters: { ...search.filters, [drill.field]: drill.values },
                        }),
                      indicator: { kind: "open" as const, label: "Show chats" },
                    }
                  : {})}
              />
            );
          })}
        </RowList>
      )}
      <p className="text-xs leading-4.5 text-fg-subtle">
        {rows.length > shown.length ? `The ${shown.length} largest. ` : ""}
        {rows.some((row) => row.kind === "private")
          ? "Other people's private chats show as amounts only. "
          : ""}
        <button
          type="button"
          onClick={props.onOpenDetails}
          className="font-medium text-fg-muted underline-offset-2 hover:text-fg hover:underline"
        >
          All usage details
        </button>
      </p>
    </section>
  );
}

/** Chips for the active drill-down filters, named from the response where it can. */
function activeDimensions(
  search: SpendSearch,
  usage: UsageResponse | null,
  rows: ReturnType<typeof breakdownRows>,
  labels: ModelLabelSource,
): FilterDimension[] {
  const fromRows = new Map<string, string>();
  for (const row of rows)
    for (const value of row.filter?.values ?? []) fromRows.set(value, row.label);
  const name = (field: UsageFilterField, value: string): string => {
    if (field === "person") {
      const person = usage?.facets.people.find((each) => each.key === value);
      if (person) return person.you ? "You" : (person.name ?? "Someone");
    }
    if (field === "model") {
      const parsed = parseModelFilterKey(value);
      if (parsed) return modelDisplayName(parsed.provider, parsed.model, labels);
    }
    if (field === "source") return sourceName(value);
    if (field === "agentId") {
      const agent = usage?.facets.agents?.find((each) => each.id === value);
      if (agent) return agent.name;
    }
    if (field === "workspaceId") {
      const workspace = usage?.facets.workspaces.find((each) => each.id === value);
      if (workspace) return workspace.name;
    }
    return fromRows.get(value) ?? value;
  };
  return (Object.entries(search.filters) as Array<[UsageFilterField, string[] | undefined]>)
    .filter(([, values]) => (values?.length ?? 0) > 0)
    .map(([field, values]) => ({
      id: field,
      label: FILTER_LABEL[field] ?? field,
      options: values!.map((value) => ({ id: value, label: name(field, value) })),
      selected: values!,
    }));
}
