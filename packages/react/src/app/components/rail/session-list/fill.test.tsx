import { expect, test } from "bun:test";
import { useRef, useState } from "react";
import { actRun, registerDom, renderHook } from "../../../../../test/render-hook";
import { sessionPaginationProjectGroup } from "../../../lib/session-group-pagination";
import { emptySessionListDirtyScopes } from "../../../lib/session-list-dirty-scopes";
import type { SessionContinuationState } from "../../../lib/session-pagination";
import { useGroupPagination } from "./fill";

registerDom();

const project = sessionPaginationProjectGroup("project-1", "Project");
const PROJECT_ROWS = 12;

/** The project's rows, newest first, paged by offset. */
function projectClient() {
  const requests: { cursor: string | undefined; limit: number }[] = [];
  return {
    requests,
    listSessionSummaryPage: async (
      _workspaceId: string,
      { cursor, limit }: { cursor?: string; limit: number },
    ) => {
      requests.push({ cursor, limit });
      const start = Number(cursor ?? 0);
      const end = Math.min(PROJECT_ROWS, start + limit);
      return {
        sessions: Array.from({ length: end - start }, (_, index) => ({
          id: `session-${start + index}`,
          channelId: "project-1",
          pinned: false,
        })),
        pinned: [],
        nextCursor: end < PROJECT_ROWS ? String(end) : null,
      };
    },
  };
}

type Props = { rootReadRevision: number; cursorCommitted: boolean };

test("a project whose first page was read twice refreshes only the rows it loaded", async () => {
  const client = projectClient();
  const noop = () => undefined;
  const browseFilter = { creator: null, dateField: "activity", dateRange: "any" };
  const useProject = ({ rootReadRevision, cursorCommitted }: Props) => {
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
      paginationIdentity: useRef({ generation: 1 }),
      pageGeneration: 1,
      groupContinuations,
      setGroupContinuations,
      groupContinuationsRef,
      deletedRootIds: useRef(new Set()),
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
    return useGroupPagination({
      browsing: { search: "", browseGroupBy: "project", browseStatus: "active" },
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
      listHintsAvailable: false,
      dirtyScopes: emptySessionListDirtyScopes(),
      documentForeground: true,
    } as unknown as Parameters<typeof useGroupPagination>[0]);
  };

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
