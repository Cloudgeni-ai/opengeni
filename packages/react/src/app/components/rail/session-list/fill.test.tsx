import { expect, test } from "bun:test";
import { useRef, useState } from "react";
import { actRun, registerDom, renderHook } from "../../../../../test/render-hook";
import { sessionPaginationProjectGroup } from "../../../lib/session-group-pagination";
import { emptySessionListDirtyScopes } from "../../../lib/session-list-dirty-scopes";
import {
  type SessionContinuationState,
  activeSessionContinuation,
  emptySessionContinuation,
} from "../../../lib/session-pagination";
import { useGroupPagination } from "./fill";

registerDom();

const project = sessionPaginationProjectGroup("project-1", "Project");
const PROJECT_ROWS = 12;
const rowIds = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => `session-${from + index}`);

/** The project's rows, newest first, paged by offset. */
function projectClient() {
  const requests: { cursor: string | undefined; limit: number; mineOnly?: boolean }[] = [];
  const client = {
    requests,
    ids: rowIds(0, PROJECT_ROWS),
    /** Settles the next read; without it reads answer at once. */
    gate: undefined as Promise<void> | undefined,
    listSessionSummaryPage: async (
      _workspaceId: string,
      { cursor, limit, mineOnly }: { cursor?: string; limit: number; mineOnly?: boolean },
    ) => {
      requests.push({ cursor, limit, ...(mineOnly ? { mineOnly } : {}) });
      const gate = client.gate;
      client.gate = undefined;
      await gate;
      const start = Number(cursor ?? 0);
      const end = Math.min(client.ids.length, start + limit);
      return {
        sessions: client.ids
          .slice(start, end)
          .map((id) => ({ id, channelId: "project-1", pinned: false })),
        pinned: [],
        nextCursor: end < client.ids.length ? String(end) : null,
      };
    },
  };
  return client;
}

type Props = {
  rootReadRevision: number;
  cursorCommitted: boolean;
  hints?: boolean;
  mineOnly?: boolean;
};

function projectHook(client: ReturnType<typeof projectClient>) {
  const noop = () => undefined;
  const browseFilter = { creator: null, dateField: "activity", dateRange: "any" };
  const deletedRootIds = { current: new Set<string>() };
  const paginationIdentity = { current: { generation: 1 } };
  const useProject = ({
    rootReadRevision,
    cursorCommitted,
    hints = false,
    mineOnly = false,
  }: Props) => {
    const { generation } = paginationIdentity.current;
    const [groupContinuations, setGroupContinuations] = useState<
      ReadonlyMap<string, SessionContinuationState>
    >(() => new Map());
    // Until the first page's cursor is committed, a second read starts over.
    const groupContinuationsRef = useRef(groupContinuations);
    if (cursorCommitted) groupContinuationsRef.current = groupContinuations;
    const [groupLoadingGenerations, setGroupLoadingGenerations] = useState(
      () => new Map<string, number>(),
    );
    const windows = {
      paginationIdentity,
      pageGeneration: generation,
      groupContinuations,
      setGroupContinuations,
      groupContinuationsRef,
      deletedRootIds,
      groupLoadAttempts: useRef(new Map()),
      groupLoadingRef: useRef(new Map()),
      groupRefreshing: useRef(new Set()),
      groupLoadingGenerations,
      setGroupLoadingGenerations,
      setAnnouncement: noop,
      visibleCountForGroup: () => 4,
      baseCountForGroup: () => 4,
      fillCountForGroup: () => 0,
    };
    const { loadMoreInGroup } = useGroupPagination({
      browsing: { search: "", browseGroupBy: "project", browseStatus: "active", mineOnly },
      pages: {
        channelsQuery: { error: null },
        nextCursor: null,
        rootReadRevision,
        listReader: {
          readPage: (query: { cursor?: string; limit: number }) =>
            client.listSessionSummaryPage("workspace-1", query),
        },
      },
      windows,
      overrides: { childPages: new Map(), activeLineage: { error: null } },
      merged: { allSessions: [] },
      tree: {
        paginationBrowseFilter: browseFilter,
        forest: { grouped: [] },
        projectPaginationGroups: [],
        channelSections: [],
      },
      branches: { loadChildPage: noop },
      context: { sessionChannelProjectionAuthority: { beginRead: () => 1 } },
      listHintsAvailable: hints,
      dirtyScopes: emptySessionListDirtyScopes(),
      documentForeground: true,
    } as unknown as Parameters<typeof useGroupPagination>[0]);
    const { sessions, nextCursor, failed } = activeSessionContinuation(
      groupContinuations.get(project.key) ?? emptySessionContinuation(generation),
      generation,
    );
    return { loadMoreInGroup, shown: { ids: sessions.map(({ id }) => id), nextCursor, failed } };
  };
  return { useProject, deletedRootIds, paginationIdentity };
}

const committed: Props = { rootReadRevision: 1, cursorCommitted: true };

/**
 * Read the project's next page and start a quiet reread before React applies
 * that page: effects left from the previous commit run first and can do this.
 */
async function rereadBeforeNextPageIsApplied(before?: () => void) {
  const client = projectClient();
  const { useProject, ...refs } = projectHook(client);
  const hook = await renderHook(useProject, committed);
  await actRun(() => hook.result.current.loadMoreInGroup(project));
  expect(hook.result.current.shown).toEqual({ ids: rowIds(0, 4), nextCursor: "4", failed: false });
  const reread = Promise.withResolvers<void>();
  await actRun(async () => {
    await hook.result.current.loadMoreInGroup(project);
    client.gate = reread.promise;
    void hook.result.current.loadMoreInGroup(project, true);
    before?.();
  });
  return { client, hook, reread, ...refs };
}

test("a project whose first page was read twice refreshes only the rows it loaded", async () => {
  const client = projectClient();
  const { useProject } = projectHook(client);
  const hook = await renderHook(useProject, { rootReadRevision: 1, cursorCommitted: false });
  await actRun(() => hook.result.current.loadMoreInGroup(project));
  await actRun(() => hook.result.current.loadMoreInGroup(project));
  await hook.rerender({ rootReadRevision: 1, cursorCommitted: true });
  await actRun(() => hook.result.current.loadMoreInGroup(project));
  expect(client.requests).toEqual([
    { cursor: undefined, limit: 4 },
    { cursor: undefined, limit: 4 },
    { cursor: "4", limit: 4 },
  ]);

  client.requests.length = 0;
  await hook.rerender({ rootReadRevision: 2, cursorCommitted: true });
  // Eight rows are loaded: 4 from the top, read twice, and 4 after them.
  expect(client.requests).toEqual([{ cursor: undefined, limit: 8 }]);
  await hook.unmount();
});

test("a first page stays when a reread starts before it is shown", async () => {
  const client = projectClient();
  const hook = await renderHook(projectHook(client).useProject, committed);
  const reread = Promise.withResolvers<void>();
  await actRun(async () => {
    await hook.result.current.loadMoreInGroup(project);
    client.gate = reread.promise;
    void hook.result.current.loadMoreInGroup(project, true);
  });
  expect(client.requests).toHaveLength(2);
  expect(hook.result.current.shown).toEqual({ ids: rowIds(0, 4), nextCursor: "4", failed: false });
  await actRun(async () => reread.resolve());
  expect(hook.result.current.shown).toEqual({ ids: rowIds(0, 4), nextCursor: "4", failed: false });
  await hook.unmount();
});

test("older rows stay when a reread starts before they are shown, then the reread wins", async () => {
  const { client, hook, reread } = await rereadBeforeNextPageIsApplied();
  expect(hook.result.current.shown).toEqual({ ids: rowIds(0, 8), nextCursor: "8", failed: false });

  // Meanwhile a chat arrived and session-5 was moved, archived or deleted.
  client.ids = ["session-new", ...client.ids.filter((id) => id !== "session-5")];
  await actRun(async () => reread.resolve());
  expect(hook.result.current.shown).toEqual({
    ids: ["session-new", ...rowIds(0, 5), ...rowIds(6, 8)],
    nextCursor: "8",
    failed: false,
  });
  await hook.unmount();
});

test("a reread that finishes before older rows are shown replaces them", async () => {
  const client = projectClient();
  const hook = await renderHook(projectHook(client).useProject, committed);
  await actRun(() => hook.result.current.loadMoreInGroup(project));
  await actRun(async () => {
    await hook.result.current.loadMoreInGroup(project);
    client.ids = client.ids.filter((id) => id !== "session-5");
    await hook.result.current.loadMoreInGroup(project, true);
  });
  expect(hook.result.current.shown).toEqual({
    ids: [...rowIds(0, 5), ...rowIds(6, 9)],
    nextCursor: "8",
    failed: false,
  });
  await hook.unmount();
});

test("a failed reread keeps the rows already received", async () => {
  const { hook, reread } = await rereadBeforeNextPageIsApplied();
  await actRun(async () => reread.reject(new Error("offline")));
  expect(hook.result.current.shown).toEqual({ ids: rowIds(0, 8), nextCursor: "8", failed: false });
  await hook.unmount();
});

test("a chat deleted before older rows are shown does not come back", async () => {
  const client = projectClient();
  const { useProject, deletedRootIds } = projectHook(client);
  const hook = await renderHook(useProject, committed);
  await actRun(async () => {
    await hook.result.current.loadMoreInGroup(project, false, 8);
    client.gate = new Promise(() => undefined);
    void hook.result.current.loadMoreInGroup(project, true);
    deletedRootIds.current.add("session-5");
  });
  expect(hook.result.current.shown.ids).toEqual([...rowIds(0, 5), ...rowIds(6, 8)]);
  await hook.unmount();
});

test("rows received for a list that has since changed never appear", async () => {
  const client = projectClient();
  const { useProject, paginationIdentity } = projectHook(client);
  const hook = await renderHook(useProject, committed);
  await actRun(async () => {
    await hook.result.current.loadMoreInGroup(project);
    // Another filter, sort order or workspace was chosen.
    paginationIdentity.current = { generation: 2 };
  });
  expect(hook.result.current.shown).toEqual({ ids: [], nextCursor: undefined, failed: false });
  await hook.unmount();
});

test("a first page read again before it is shown is replaced, not merged", async () => {
  const client = projectClient();
  const hook = await renderHook(projectHook(client).useProject, committed);
  await actRun(async () => {
    await hook.result.current.loadMoreInGroup(project);
    client.ids = client.ids.filter((id) => id !== "session-1");
    await hook.result.current.loadMoreInGroup(project);
  });
  expect(client.requests).toEqual([
    { cursor: undefined, limit: 4 },
    { cursor: undefined, limit: 4 },
  ]);
  expect(hook.result.current.shown).toEqual({
    ids: ["session-0", ...rowIds(2, 5)],
    nextCursor: "4",
    failed: false,
  });
  await hook.unmount();
});

test("older rows requested during a reread do not cancel it for good", async () => {
  const client = projectClient();
  const hook = await renderHook(projectHook(client).useProject, committed);
  await actRun(() => hook.result.current.loadMoreInGroup(project));
  client.ids = client.ids.filter((id) => id !== "session-1");
  const reread = Promise.withResolvers<void>();
  client.gate = reread.promise;
  await hook.rerender({ ...committed, rootReadRevision: 2 });
  client.requests.length = 0;
  await actRun(() => hook.result.current.loadMoreInGroup(project));
  // The older page settled, so the loaded window is read again, once.
  expect(client.requests).toEqual([
    { cursor: "4", limit: 4 },
    { cursor: undefined, limit: 8 },
  ]);
  const shown = { ids: ["session-0", ...rowIds(2, 9)], nextCursor: "8", failed: false };
  expect(hook.result.current.shown).toEqual(shown);
  await actRun(async () => reread.resolve());
  expect(client.requests).toHaveLength(2);
  expect(hook.result.current.shown).toEqual(shown);
  await hook.unmount();
});

test("a finished reread stays when older rows are requested before it is shown", async () => {
  const client = projectClient();
  const hook = await renderHook(projectHook(client).useProject, committed);
  await actRun(() => hook.result.current.loadMoreInGroup(project));
  client.ids = client.ids.filter((id) => id !== "session-1");
  const older = Promise.withResolvers<void>();
  await actRun(async () => {
    await hook.result.current.loadMoreInGroup(project, true);
    client.gate = older.promise;
    void hook.result.current.loadMoreInGroup(project);
  });
  expect(hook.result.current.shown).toEqual({
    ids: ["session-0", ...rowIds(2, 5)],
    nextCursor: "4",
    failed: false,
  });
  await actRun(async () => older.resolve());
  expect(hook.result.current.shown).toEqual({
    ids: ["session-0", ...rowIds(2, 9)],
    nextCursor: "8",
    failed: false,
  });
  await hook.unmount();
});

test("Only mine rereads a loaded project once, without waiting for a hint", async () => {
  const client = projectClient();
  const hook = await renderHook(projectHook(client).useProject, { ...committed, hints: true });
  await actRun(() => hook.result.current.loadMoreInGroup(project));
  expect(client.requests).toEqual([{ cursor: undefined, limit: 4 }]);
  await hook.rerender({ ...committed, hints: true, mineOnly: true });
  await hook.rerender({ ...committed, hints: true, mineOnly: true, rootReadRevision: 2 });
  expect(client.requests).toEqual([
    { cursor: undefined, limit: 4 },
    { cursor: undefined, limit: 4, mineOnly: true },
  ]);
  await hook.unmount();
});

test("Only mine switched twice while polling rereads a project each time", async () => {
  const client = projectClient();
  const hook = await renderHook(projectHook(client).useProject, committed);
  await actRun(() => hook.result.current.loadMoreInGroup(project));
  client.requests.length = 0;
  // The root page has no revision until it is read under the new filter.
  await hook.rerender({ ...committed, rootReadRevision: 0, mineOnly: true });
  await hook.rerender({ ...committed, rootReadRevision: 0 });
  expect(client.requests).toEqual([
    { cursor: undefined, limit: 4, mineOnly: true },
    { cursor: undefined, limit: 4 },
  ]);
  await hook.unmount();
});
