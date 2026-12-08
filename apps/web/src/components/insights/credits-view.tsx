import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import type { BillingCreditDailySpend, BillingCreditSourceSpend } from "@opengeni/sdk";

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
  CREDITS_DAYS,
  CREDITS_GROUPS,
  CREDITS_SOURCE_LABEL,
  creditsHourWords,
  creditsSources,
  creditsSummary,
  creditsWindow,
  dailyCredits,
  type CreditsGroup,
  type CreditsListGroup,
  type CreditsSearch,
} from "./credits-summary";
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
import { loadUsage, routeUnsupported, UsageWindowUnsupported } from "./usage-source";

const PANEL = "min-w-0 rounded-lg border border-border";
/** The list shows the largest few; the full dashboard has the rest. */
const LIST_LIMIT = 10;
const COLUMNS: RowListColumn[] = [
  { id: "cost", label: "Credits", width: 96, align: "end", leadsWhenFolded: true },
  { id: "share", label: "Share", width: 112, align: "end" },
];
const NAME_LABEL: Record<CreditsGroup, string> = {
  rootSession: "Chat",
  person: "Person",
  model: "Model",
  source: "Source",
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

/** One read, reloaded when its key changes; a null key loads nothing. */
function useLoad<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>) {
  const [state, setState] = useState<{ key: string; value: T } | null>(null);
  const [error, setError] = useState<{ key: string; error: unknown } | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    // A new read of the same key answers afresh: an earlier failure doesn't outlive it.
    setError((current) => (current?.key === key ? null : current));
    load(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setState({ key, value });
      })
      .catch((caught: unknown) => {
        if (!controller.signal.aborted) setError({ key, error: caught });
      });
    return () => controller.abort();
    // The key holds everything the read depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, retry]);
  return {
    value: state?.key === key ? state.value : null,
    /** The previous selection's result, kept on screen while the next one loads. */
    previous: state?.value ?? null,
    error: error?.key === key ? error.error : null,
    retry: () => {
      setError(null);
      setRetry((count) => count + 1);
    },
  };
}

/**
 * Organization usage, opened from a spending or credit notice: credits per day
 * (counted as the notices count them) against a usual day, and where they went
 * in the noticed hour, by chat, person, model or source (how the work came in).
 * Chats open; people and models narrow the list to their chats.
 */
export function CreditsView(props: {
  accountId: string;
  search: CreditsSearch;
  onSearchChange: (next: CreditsSearch) => void;
  modelLabels?: ReadonlyArray<{ id: string; label: string }>;
  onOpenSession: (sessionId: string, workspaceId: string) => void;
  /** The full usage dashboard for the same window and filters. */
  onOpenDetails: (details: { from: string; to: string; group?: CreditsListGroup }) => void;
  deniedMessage: string;
  /** Tests pin the clock. */
  now?: Date;
}) {
  const { client } = useAppContext();
  const [mountedAt] = useState(() => props.now ?? new Date());
  const window = useMemo(
    () => creditsWindow(props.search.at, mountedAt),
    [props.search.at, mountedAt],
  );
  const scope = useMemo<UsageScope>(
    () => ({ kind: "organization", accountId: props.accountId, workspaceId: null }),
    [props.accountId],
  );
  // Daily totals come from the credit ledger, like the notices: model usage,
  // images, video, voice, search and fees alike.
  const spend = useLoad<BillingCreditDailySpend>(
    `${props.accountId}|${window.from}|${window.to}|${window.hour?.at ?? ""}`,
    (signal) =>
      client.getBillingCreditDailySpend(
        {
          accountId: props.accountId,
          from: window.from,
          to: window.to,
          ...(window.hour ? { hourEndingAt: window.hour.at } : {}),
        },
        { signal },
      ),
  );
  // A server without sources, or without the daily read, answers Source with
  // chats instead. While the read loads or after it fails, Source stays.
  const sources = spend.value ? creditsSources(spend.value, window) : null;
  const sourcesUnsupported = Boolean(
    (spend.value && !sources) || (spend.error && routeUnsupported(spend.error)),
  );
  const group: CreditsGroup =
    props.search.group === "source" && sourcesUnsupported ? "rootSession" : props.search.group;
  // Where it went: the noticed hour, or the whole window. Credits only.
  const listWindow = window.hour
    ? { from: window.hour.start, to: window.hour.end }
    : { from: window.from, to: window.to };
  // The dashboard reads whole minutes or days.
  const detailsWindow = window.hour
    ? { from: window.hour.minutes.start, to: window.hour.minutes.end }
    : listWindow;
  const listGroup: CreditsListGroup | null = group === "source" ? null : group;
  const listQuery: UsageQuery = {
    range: "custom",
    ...listWindow,
    groupBy: listGroup ?? "rootSession",
    filters: { ...props.search.filters, payer: ["opengeni_credits"] },
  };
  // Sources come with the daily totals; only the other groupings read Insights.
  const list = useLoad<UsageResponse>(
    listGroup ? `${props.accountId}|${JSON.stringify(listQuery)}` : null,
    async (signal) => {
      const loaded = await loadUsage(client, scope, listQuery, signal, { legacy: false });
      // Rows that ignore the window or a filter would answer a different question.
      if (loaded.ignoredFilters.length > 0) throw new UsageWindowUnsupported();
      return loaded.usage;
    },
  );
  const labels = useMemo(() => catalogLabels(props.modelLabels ?? []), [props.modelLabels]);

  // A server from before the daily read still answers the list.
  const spendFailure = spend.error && !routeUnsupported(spend.error) ? spend.error : null;
  // A server from before the usage query API answers the chart only.
  const listUnsupported = list.error instanceof UsageWindowUnsupported;
  const failure = spendFailure ?? (listUnsupported ? null : list.error);
  if (failure && isPermissionDenied(failure)) {
    return (
      <p role="alert" className="text-sm text-fg-muted">
        {props.deniedMessage}
      </p>
    );
  }
  const failed = failure ? (
    <div role="alert">
      <Notice
        tone="failed"
        title="Usage couldn't load"
        action={
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => (spendFailure ? spend.retry() : list.retry())}
          >
            Try again
          </Button>
        }
      >
        {apiErrorAdvice(failure)}
      </Notice>
    </div>
  ) : null;
  // An Insights problem takes the rows' place; the switch stays, so Source still answers.
  const listProblem = !listGroup ? null : listUnsupported ? (
    <p className="py-6 text-center text-sm text-fg-muted">
      This server can&apos;t show where credits went yet.
    </p>
  ) : list.error && !spendFailure ? (
    failed
  ) : null;

  const daily = spend.value ?? spend.previous;
  const values = daily ? dailyCredits(daily, window.days) : null;
  const summary = daily ? creditsSummary(daily, window, mountedAt) : null;
  const buckets: ChartBucket[] = window.days.map((day, index) => ({
    key: day,
    label: formatBucket(`${day}T00:00:00Z`, "day"),
    title: formatBucket(`${day}T00:00:00Z`, "day", true),
    values: { credits: values?.[index] ?? 0 },
  }));
  const when = window.hour
    ? creditsHourWords(window.hour, mountedAt)
    : `in the last ${CREDITS_DAYS} days`;
  // Credits the list can't split by chat: the hour's, or the whole window's.
  // They are the organization's, so a narrowed list doesn't claim them.
  const narrowed = Object.values(props.search.filters).some((chosen) => (chosen?.length ?? 0) > 0);
  const unlisted = narrowed
    ? 0
    : window.hour
      ? daily?.hour?.nonModelMicros
      : daily?.days.reduce((sum, day) => sum + day.nonModelMicros, 0);
  // The ledger's model credits for the same window, to say when the list differs.
  const ledgerModel =
    narrowed || !daily
      ? null
      : window.hour
        ? daily.hour
          ? daily.hour.spendMicros - daily.hour.nonModelMicros
          : null
        : daily.days.reduce((sum, day) => sum + day.spendMicros - day.nonModelMicros, 0);

  return (
    <div data-credits-view className="flex min-w-0 flex-col gap-6">
      {spendFailure ? (
        failed
      ) : spend.error ? null : (
        <section
          aria-label="Credits per day"
          aria-busy={!spend.value || undefined}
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
              {...(summary && summary.usual > 0
                ? { reference: { value: summary.usual, label: "Usual day" } }
                : {})}
            />
          ) : (
            <div className="h-[220px] rounded-md bg-surface-2 animate-og-skeleton" />
          )}
        </section>
      )}
      <WhereItWent
        when={when}
        search={{ ...props.search, group }}
        sources={group === "source" ? sources : null}
        sourcesFailed={Boolean(spendFailure)}
        listProblem={listProblem}
        usage={list.value}
        stale={list.previous}
        labels={labels}
        unlistedMicros={unlisted ?? 0}
        ledgerModelMicros={ledgerModel}
        groups={CREDITS_GROUPS.filter((option) =>
          option.value === "source"
            ? !sourcesUnsupported
            : !list.previous ||
              option.value === group ||
              list.previous.capabilities.groupBy.includes(option.value),
        )}
        onSearchChange={props.onSearchChange}
        onOpenSession={props.onOpenSession}
        // The dashboard opens on the same grouping; it has no ledger sources.
        onOpenDetails={() =>
          props.onOpenDetails({ ...detailsWindow, ...(listGroup ? { group: listGroup } : {}) })
        }
      />
    </div>
  );
}

function WhereItWent(props: {
  when: string;
  search: CreditsSearch;
  /** Credits by source when the list shows Source; null while they load. */
  sources: BillingCreditSourceSpend[] | null;
  /** The daily read failed; its notice above offers to try again. */
  sourcesFailed: boolean;
  /** Why the list's rows can't show, in their place. */
  listProblem: ReactNode;
  usage: UsageResponse | null;
  stale: UsageResponse | null;
  labels: ModelLabelSource;
  /** Credits in the window that aren't model usage, so not split by chat. */
  unlistedMicros: number;
  /** The ledger's model credits for the window, or null when not comparable. */
  ledgerModelMicros: number | null;
  /** The groupings this server answers. */
  groups: typeof CREDITS_GROUPS;
  onSearchChange: (next: CreditsSearch) => void;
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
  // The largest amounts, private and folded rows included; breakdownRows puts named rows first.
  const shown = useMemo(
    () => [...rows].sort((a, b) => b.cost - a.cost).slice(0, LIST_LIMIT),
    [rows],
  );
  const total = usage?.totals.chargedMicros ?? 0;
  // Rows count each call when it ran; the total counts its debit when booked.
  const ledger = props.ledgerModelMicros;
  const drifts =
    usage !== null && ledger !== null && Math.abs(total - ledger) > Math.max(10_000, ledger / 100);
  const dimensions = activeDimensions(search, usage ?? props.stale, rows, props.labels);
  const setFilter = (field: UsageFilterField, values: string[]) => {
    const filters = { ...search.filters };
    if (values.length > 0) (filters as Record<string, string[]>)[field] = values;
    else delete filters[field];
    props.onSearchChange({ ...search, filters });
  };

  const header = (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
      <h2 className={SECTION_TITLE_CLASS}>{`Where it went ${props.when}`}</h2>
      <SegmentedControl<CreditsGroup>
        size="sm"
        aria-label="Group by"
        value={search.group}
        onValueChange={(group) =>
          props.onSearchChange({
            ...search,
            group,
            // Sources are the organization's totals; no drill-down applies.
            filters: group === "source" ? {} : search.filters,
          })
        }
        options={props.groups}
      />
    </div>
  );
  const details = (
    <button
      type="button"
      onClick={props.onOpenDetails}
      className="font-medium text-fg-muted underline-offset-2 hover:text-fg hover:underline"
    >
      All usage details
    </button>
  );

  if (search.group === "source") {
    const sources = props.sources;
    const sourceTotal = sources?.reduce((sum, each) => sum + each.spendMicros, 0) ?? 0;
    return (
      <section
        aria-label="Where it went"
        aria-busy={(!sources && !props.sourcesFailed) || undefined}
        className="flex min-w-0 flex-col gap-3"
      >
        {header}
        {props.sourcesFailed ? null : !sources ? (
          <div className="flex flex-col" aria-hidden="true">
            {[0, 1, 2].map((index) => (
              <ListRowSkeleton key={index} />
            ))}
          </div>
        ) : sources.length === 0 ? (
          <p className="py-6 text-center text-sm text-fg-muted">{`No credits were used ${props.when}.`}</p>
        ) : (
          <RowList
            variant="table"
            label="Credits by source"
            nameLabel={NAME_LABEL.source}
            columns={COLUMNS}
          >
            {sources.map((each) => (
              <ListRow
                key={each.source}
                title={CREDITS_SOURCE_LABEL[each.source]}
                meta={
                  each.workerMicros > 0
                    ? [`incl. ${formatMoney(each.workerMicros)} by workers`]
                    : undefined
                }
                cells={{
                  cost: (
                    <span className="text-sm text-fg tabular-nums">
                      {formatMoney(each.spendMicros)}
                    </span>
                  ),
                  share: (
                    <ShareCell share={sourceTotal > 0 ? each.spendMicros / sourceTotal : null} />
                  ),
                }}
              />
            ))}
          </RowList>
        )}
        <p className="text-xs leading-4.5 text-fg-subtle">{details}</p>
      </section>
    );
  }

  return (
    <section
      aria-label="Where it went"
      aria-busy={(!props.usage && !props.listProblem) || undefined}
      className="flex min-w-0 flex-col gap-3"
    >
      {header}
      <FilterChips
        dimensions={dimensions}
        onChange={(field, values) => setFilter(field as UsageFilterField, values)}
        onClear={() => props.onSearchChange({ ...search, filters: {} })}
      />
      {props.listProblem ? (
        props.listProblem
      ) : !usage ? (
        <div className="flex flex-col" aria-hidden="true">
          {[0, 1, 2, 3].map((index) => (
            <ListRowSkeleton key={index} />
          ))}
        </div>
      ) : shown.length === 0 ? (
        <p className="py-6 text-center text-sm text-fg-muted">{`No model usage ${props.when}.`}</p>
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
            // People and models narrow the list to their chats.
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
        {props.unlistedMicros > 0
          ? `${formatMoney(props.unlistedMicros)} went to images, video, search and other services, which aren't listed here. `
          : ""}
        {rows.some((row) => row.kind === "private")
          ? "Other people's private chats show as amounts only. "
          : ""}
        {drifts
          ? "Amounts are by when each call ran, so they can differ slightly from the total. "
          : ""}
        {details}
      </p>
    </section>
  );
}

/** Chips for the active drill-down filters, named from the response where it can. */
function activeDimensions(
  search: CreditsSearch,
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
