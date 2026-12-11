import type { ConsoleSessionSummary, ConsoleWorkspace } from "@opengeni/sdk";
import { Link, useNavigate } from "@tanstack/react-router";
import { LockIcon, MessagesSquareIcon, ThumbsDownIcon, ThumbsUpIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@opengeni/react/ui/button";
import { EmptyState } from "@opengeni/react/ui/empty-state";
import { ListRow, ListRowSkeleton, RowList } from "@opengeni/react/ui/list-row";
import { PageHeader } from "@opengeni/react/ui/page-header";
import { RelativeTime } from "@opengeni/react/ui/relative-time";
import { SelectMenu } from "@opengeni/react/ui/select-menu";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { Toolbar, ToolbarSearch } from "@opengeni/react/ui/toolbar";
import { listSearchKey, useListSearch } from "@opengeni/react/app/lib/list-search";

import { parseConsoleSessionsSearch } from "@/lib/console-route";
import {
  ConsoleLoadError,
  ConsolePage,
  ConsoleQueryState,
  EndUserName,
  WorkspaceName,
  formatCount,
  formatMicros,
  isReviewOff,
  useConsole,
  useConsolePagedRead,
  useConsoleRead,
} from "./console-shared";

const PAGE_SIZE = 50;
const ALL = "all";
const SESSIONS_LIST_PARAMS = ["q", "workspace"] as const;

/** The Sessions list's key; a session's back link returns to its last search. */
export function consoleSessionsListKey(organizationId: string): string {
  return listSearchKey("console-sessions", organizationId);
}

/** Words for a session's state, only when it needs a look ("Idle" and "Completed" say nothing). */
export function sessionStatus(status: string) {
  switch (status) {
    case "running":
    case "queued":
    case "recovering":
    case "waiting_capacity":
      return <StatusBadge variant="dot" status="running" />;
    case "failed":
      return <StatusBadge variant="dot" status="failed" />;
    case "requires_action":
      return (
        <StatusBadge variant="dot" tone="attention">
          Waiting for answer
        </StatusBadge>
      );
    default:
      return null;
  }
}

export function FeedbackCounts({ positive, negative }: { positive: number; negative: number }) {
  if (!positive && !negative) return <span className="text-fg-subtle">—</span>;
  return (
    <span className="inline-flex items-center gap-2.5 tabular-nums">
      {positive ? (
        <span className="inline-flex items-center gap-1" title={`${positive} positive`}>
          <ThumbsUpIcon aria-hidden="true" className="size-3.5 text-status-idle" />
          {positive}
          <span className="sr-only"> positive</span>
        </span>
      ) : null}
      {negative ? (
        <span className="inline-flex items-center gap-1" title={`${negative} negative`}>
          <ThumbsDownIcon aria-hidden="true" className="size-3.5 text-danger" />
          {negative}
          <span className="sr-only"> negative</span>
        </span>
      ) : null}
    </span>
  );
}

export function sessionTitle(
  session: Pick<ConsoleSessionSummary, "title" | "firstMessage">,
): string {
  return session.title?.trim() || session.firstMessage?.trim() || "Content hidden";
}

export function ConsoleSessionsRoute() {
  const { client, organizationId, search, access } = useConsole();
  const navigate = useNavigate();
  // The search and workspace are the address's, so a session's "← Sessions"
  // and Back find them.
  const list = useListSearch(consoleSessionsListKey(organizationId), SESSIONS_LIST_PARAMS);
  const query = list.values.q;
  const setQuery = (q: string) => list.set({ q });
  const { workspace: workspaceFilter } = parseConsoleSessionsSearch({
    workspace: list.values.workspace,
  });
  const [debounced, setDebounced] = useState(() => query.trim());
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);

  const workspaces = useConsoleRead("workspaces", [null, "managed"], (signal) =>
    client.listConsoleWorkspaces(organizationId, { kind: "managed", signal }),
  );
  const managed: ConsoleWorkspace[] = workspaces.data?.workspaces ?? [];

  const sessions = useConsolePagedRead(
    "sessions",
    [workspaceFilter ?? null, debounced],
    (cursor, signal) =>
      client.listConsoleSessions(organizationId, {
        limit: PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
        ...(workspaceFilter ? { workspaceId: workspaceFilter } : {}),
        ...(debounced ? { q: debounced } : {}),
        ...(signal ? { signal } : {}),
      }),
    { items: (page) => page.sessions, next: (page) => page.nextCursor },
  );
  const first = sessions.first;

  const header = (
    <PageHeader
      title="Sessions"
      icon={<MessagesSquareIcon />}
      description="What your end users asked and got back"
    />
  );

  if (first.error && isReviewOff(first.error)) {
    return (
      <ConsolePage>
        {header}
        <EmptyState
          variant="page"
          icon={<LockIcon />}
          title="Session review is off"
          description={
            access === "full"
              ? "Turn it on to read your end users' sessions."
              : "An owner or admin can turn it on."
          }
          action={
            access !== "full" ? undefined : (
              <Button variant="outline" asChild>
                <Link to="/console/settings" search={search}>
                  Data and privacy
                </Link>
              </Button>
            )
          }
        />
      </ConsolePage>
    );
  }

  // People and workspace names are searchable at every review level; questions only with full review.
  const reviewLevel = first.data?.reviewLevel ?? null;
  const searchable = reviewLevel !== null;
  const searchPlaceholder =
    reviewLevel === "full"
      ? "Search questions, people and workspaces"
      : "Search people and workspaces";
  const filtered = Boolean(workspaceFilter || debounced);
  const workspaceOptions = [
    { value: ALL, label: "All workspaces" },
    ...managed.map((workspace) => ({ value: workspace.id, label: workspace.name })),
  ];

  return (
    <ConsolePage>
      {header}
      {searchable || managed.length > 1 || workspaceFilter ? (
        <Toolbar>
          {searchable ? (
            <ToolbarSearch
              value={query}
              onValueChange={setQuery}
              placeholder={searchPlaceholder}
              aria-label="Search sessions"
              wrapperClassName="min-w-56 flex-1"
            />
          ) : null}
          {managed.length > 1 || workspaceFilter ? (
            <SelectMenu
              aria-label="Workspace"
              options={workspaceOptions}
              value={workspaceFilter ?? ALL}
              onValueChange={(next) => list.set({ workspace: next === ALL ? "" : next })}
              className="w-56"
              align="end"
            />
          ) : null}
        </Toolbar>
      ) : null}
      <ConsoleQueryState
        query={first}
        className="flex flex-col gap-6"
        skeleton={<ListRowSkeleton count={6} />}
        empty={
          sessions.items.length === 0 ? (
            <EmptyState
              variant="page"
              icon={<MessagesSquareIcon />}
              title={filtered ? "No sessions match" : "No sessions yet"}
              description={
                filtered
                  ? "Try another search or workspace."
                  : "Sessions appear here once your end users chat in a managed workspace."
              }
            />
          ) : null
        }
      >
        <RowList
          variant="table"
          label="Sessions"
          nameLabel="Session"
          columns={[
            { id: "workspace", label: "Workspace", width: 160 },
            { id: "user", label: "End user", width: 176 },
            { id: "feedback", label: "Feedback", width: 60 },
            { id: "turns", label: "Turns", width: 44, align: "end" },
            { id: "cost", label: "Cost", width: 64, align: "end", leadsWhenFolded: true },
            { id: "updated", label: "Updated", width: 88, align: "end" },
          ]}
        >
          {sessions.items.map((session) => (
            <ListRow
              key={session.id}
              title={sessionTitle(session)}
              status={sessionStatus(session.status)}
              cells={{
                workspace: <WorkspaceName name={session.workspaceName} />,
                user: <EndUserName endUser={session.endUser} />,
                feedback: (
                  <FeedbackCounts
                    positive={session.feedback.positive}
                    negative={session.feedback.negative}
                  />
                ),
                turns: formatCount(session.turns),
                cost: formatMicros(session.costMicros),
                updated: <RelativeTime date={session.updatedAt} />,
              }}
              // A real link: the title is its target, and it opens in a new tab too.
              href={`/console/sessions/${encodeURIComponent(session.workspaceId)}/${encodeURIComponent(session.id)}?org=${encodeURIComponent(search.org)}`}
              onOpen={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                void navigate({
                  to: "/console/sessions/$workspaceId/$sessionId",
                  params: { workspaceId: session.workspaceId, sessionId: session.id },
                  search,
                });
              }}
            />
          ))}
        </RowList>
        {sessions.moreError ? (
          <ConsoleLoadError error={sessions.moreError} onRetry={() => void sessions.loadMore()} />
        ) : sessions.nextCursor ? (
          <div className="flex justify-center">
            <Button
              variant="outline"
              disabled={sessions.loadingMore}
              onClick={() => void sessions.loadMore()}
            >
              {sessions.loadingMore ? "Loading…" : "Load more"}
            </Button>
          </div>
        ) : null}
      </ConsoleQueryState>
    </ConsolePage>
  );
}
