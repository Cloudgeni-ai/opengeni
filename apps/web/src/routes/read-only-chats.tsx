// Archived: every archived chat in the workspace, whether someone archived it
// or it was archived after a long idle period. Archived chats move to
// long-term storage; they stay readable (open one to read the whole
// conversation) and searchable, and can be restored from the open chat or
// continued in a new chat.
// Reached from the session list's view menu.
import { resolveWorkspaceSessionArchiveIdleDays } from "@opengeni/contracts";
import { useChannels } from "@opengeni/react";
import type { SessionListEntry } from "@opengeni/sdk";
import { useNavigate } from "@tanstack/react-router";
import { ArchiveIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@opengeni/react/ui/button";
import { ContentPage } from "@opengeni/react/ui/content-layout";
import { EmptyState } from "@opengeni/react/ui/empty-state";
import { ListRow, ListRowSkeleton, RowList, type RowListColumn } from "@opengeni/react/ui/list-row";
import { Notice } from "@opengeni/react/ui/notice";
import { PageHeader } from "@opengeni/react/ui/page-header";
import { RelativeTime } from "@opengeni/react/ui/relative-time";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { SelectMenu } from "@opengeni/react/ui/select-menu";
import { Toolbar, ToolbarGroup, ToolbarSearch } from "@opengeni/react/ui/toolbar";
import { useAppContext } from "@opengeni/react/app/app-context";
import { listSearchKey, useListSearch } from "@opengeni/react/app/lib/list-search";
import { apiErrorFacts } from "@opengeni/react/ui/api-error";

type SortBy = "archivedAt" | "updatedAt" | "createdAt" | "name";
const SORT_OPTIONS: Array<{ value: SortBy; label: string }> = [
  { value: "archivedAt", label: "Archived" },
  { value: "updatedAt", label: "Active" },
  { value: "createdAt", label: "Created" },
  { value: "name", label: "Name" },
];
const ALL_PROJECTS = "all";
const NO_PROJECT = "none";
const PAGE_SIZE = 50;
const ARCHIVED_LIST_PARAMS = ["q", "project", "sort"] as const;

function sortByOf(value: string): SortBy {
  return SORT_OPTIONS.find((option) => option.value === value)?.value ?? "archivedAt";
}

const COLUMNS: RowListColumn[] = [{ id: "activity", label: "Last activity", width: 112 }];

export function readOnlyChatsDescription(idleDays: number | undefined): string {
  const idle = idleDays
    ? ` Chats with no activity for ${idleDays} ${idleDays === 1 ? "day" : "days"} are archived too.`
    : "";
  return `Archived chats are in long-term storage. You can read and search them, open one to restore it, or continue its work in a new chat.${idle}`;
}

export function ReadOnlyChatsRoute({ workspaceId }: { workspaceId: string }) {
  const context = useAppContext();
  const navigate = useNavigate();
  const channelsQuery = useChannels({ pollIntervalMs: 60_000 });
  // Search, project and sort are the address's, so Back from a chat finds them.
  const list = useListSearch(listSearchKey("archived-chats", workspaceId), ARCHIVED_LIST_PARAMS);
  const searchDraft = list.values.q;
  const setSearchDraft = (q: string) => list.set({ q });
  const [search, setSearch] = useState(() => searchDraft.trim());
  const sortBy = sortByOf(list.values.sort);
  const setSortBy = (sort: SortBy) => list.set({ sort: sort === "archivedAt" ? "" : sort });
  const project = list.values.project || ALL_PROJECTS;
  const setProject = (next: string) => list.set({ project: next === ALL_PROJECTS ? "" : next });
  const [rows, setRows] = useState<SessionListEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(searchDraft.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [searchDraft]);

  const readPage = useCallback(
    async (cursor: string | undefined) =>
      await context.client.listSessionSummaryPage(workspaceId, {
        archiveStatus: "archived",
        parentSessionId: null,
        includePinned: false,
        limit: PAGE_SIZE,
        sortBy,
        ...(search ? { search } : {}),
        ...(project === ALL_PROJECTS ? {} : { channelId: project === NO_PROJECT ? null : project }),
        ...(cursor ? { cursor } : {}),
      }),
    [context.client, project, search, sortBy, workspaceId],
  );

  const load = useCallback(async () => {
    const current = ++generation.current;
    setLoading(true);
    setError(null);
    try {
      const page = await readPage(undefined);
      if (generation.current !== current) return;
      setRows(page.sessions);
      setNextCursor(page.nextCursor);
    } catch (caught) {
      if (generation.current !== current) return;
      setRows([]);
      setNextCursor(null);
      setError(apiErrorFacts(caught).serverMessage ?? "Something went wrong.");
    } finally {
      if (generation.current === current) setLoading(false);
    }
  }, [readPage]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    const current = generation.current;
    setLoadingMore(true);
    try {
      const page = await readPage(nextCursor);
      if (generation.current !== current) return;
      setRows((existing) => {
        const seen = new Set(existing.map((row) => row.id));
        return [...existing, ...page.sessions.filter((row) => !seen.has(row.id))];
      });
      setNextCursor(page.nextCursor);
    } catch (caught) {
      if (generation.current !== current) return;
      setError(apiErrorFacts(caught).serverMessage ?? "Something went wrong.");
    } finally {
      setLoadingMore(false);
    }
  };

  const channels = channelsQuery.channels;
  const projectNames = useMemo(
    () => new Map(channels.map((channel) => [channel.id, channel.name])),
    [channels],
  );
  const projectOptions = useMemo(
    () => [
      { value: ALL_PROJECTS, label: "All projects" },
      { value: NO_PROJECT, label: "No project" },
      ...channels.map((channel) => ({ value: channel.id, label: channel.name })),
    ],
    [channels],
  );
  const filtered = search.length > 0 || project !== ALL_PROJECTS;
  const { sessionArchive } = context.clientConfig;
  const settings = context.workspaces.find((item) => item.id === workspaceId)?.settings;
  const idleDays = sessionArchive
    ? resolveWorkspaceSessionArchiveIdleDays(settings, sessionArchive)
    : undefined;
  const openSession = (sessionId: string) =>
    void navigate({
      to: "/workspaces/$workspaceId/sessions/$sessionId",
      params: { workspaceId, sessionId },
    });

  let body;
  if (loading && rows.length === 0) {
    body = (
      <RowList label="Archived chats" columns={COLUMNS} flush busy>
        <ListRowSkeleton count={4} />
      </RowList>
    );
  } else if (error && rows.length === 0) {
    body = (
      <Notice
        tone="failed"
        title="Couldn't load archived chats"
        action={
          <Button type="button" size="sm" variant="outline" onClick={() => void load()}>
            Try again
          </Button>
        }
      >
        {error}
      </Notice>
    );
  } else if (rows.length === 0) {
    body = filtered ? (
      <EmptyState
        variant="page"
        icon={<ArchiveIcon />}
        title="No archived chats match"
        description="Try another search or project."
        action={
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setSearchDraft("");
              setSearch("");
              setProject(ALL_PROJECTS);
            }}
          >
            Clear search and filters
          </Button>
        }
      />
    ) : (
      <EmptyState
        variant="page"
        icon={<ArchiveIcon />}
        title="No archived chats"
        description="Chats you archive show up here, readable and searchable."
      />
    );
  } else {
    body = (
      <div className="flex min-w-0 flex-col gap-4">
        <RowList label="Archived chats" columns={COLUMNS} flush busy={loading}>
          {rows.map((row) => (
            <ReadOnlyChatRow
              key={row.id}
              row={row}
              projectName={row.channelId ? (projectNames.get(row.channelId) ?? null) : null}
              onOpen={() => openSession(row.id)}
            />
          ))}
        </RowList>
        {error ? (
          <Notice tone="failed" live="polite">
            Couldn't load more. {error}
          </Notice>
        ) : null}
        {nextCursor ? (
          <div className="flex justify-center">
            <Button
              type="button"
              variant="outline"
              disabled={loadingMore}
              onClick={() => void loadMore()}
              className="pointer-coarse:h-11"
            >
              {loadingMore ? "Loading…" : "Show more"}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <ContentPage width="standard">
      <div className="min-w-0 pb-7">
        <PageHeader title="Archived" description={readOnlyChatsDescription(idleDays)} />
        <div className="flex min-w-0 flex-col gap-4 pt-6">
          <Toolbar>
            <ToolbarSearch
              value={searchDraft}
              onValueChange={setSearchDraft}
              placeholder="Search archived chats"
            />
            <ToolbarGroup>
              <SelectMenu
                aria-label="Project"
                size="md"
                className="w-44"
                value={project}
                onValueChange={setProject}
                options={projectOptions}
              />
              <SegmentedControl<SortBy>
                aria-label="Sort by"
                value={sortBy}
                onValueChange={setSortBy}
                options={SORT_OPTIONS}
              />
            </ToolbarGroup>
          </Toolbar>
          {body}
        </div>
      </div>
    </ContentPage>
  );
}

function ReadOnlyChatRow({
  row,
  projectName,
  onOpen,
}: {
  row: SessionListEntry;
  projectName: string | null;
  onOpen: () => void;
}) {
  const archivedAt = row.archivedAt ?? row.retention?.archive?.archivedAt ?? null;
  const meta = [
    projectName,
    archivedAt ? (
      <span key="archived">
        Archived <RelativeTime date={archivedAt} inSentence />
      </span>
    ) : null,
  ].filter((part) => part !== null);
  return (
    <ListRow
      title={row.displayTitle}
      meta={meta}
      cells={{ activity: <RelativeTime date={row.updatedAt} /> }}
      indicator="open"
      onOpen={onOpen}
    />
  );
}
