import { useCallback, useEffect, useRef, useState } from "react";

import type {
  OrganizationAdministrationOverviewQuery,
  OrganizationWorkspaceAccess,
} from "@opengeni/react/app/types";

import type { OrganizationDirectory } from "./organization-directory";
import { filterWorkspacesByName } from "./organization-people-model";

/** How long typing pauses before a search goes to the server. */
const SEARCH_DELAY_MS = 250;

export interface WorkspacePages {
  /** The workspaces read so far that match the query, in name order. */
  workspaces: OrganizationWorkspaceAccess[];
  /** Every shared workspace in the organization. Null until the first page. */
  workspaceCount: number | null;
  /** The pages hold every workspace that matches. */
  complete: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: Error | null;
  loadMore: () => Promise<void>;
}

interface PagesState {
  /** The organization and roster filter the pages were read with. */
  filterKey: string;
  /** The query the pages were read with; "" for every workspace. */
  query: string;
  revision: number;
  workspaces: OrganizationWorkspaceAccess[];
  workspaceCount: number | null;
  nextCursor: string | null;
  loaded: boolean;
  loading: boolean;
  error: Error | null;
}

/**
 * Shared workspaces read page by page from the server for one list (a
 * person's workspace access, a picker). While every workspace fits the pages
 * read without a query, a search filters them here; otherwise it pauses for
 * typing and asks the server, so a workspace beyond the loaded pages is found.
 * `filter.organizationMembershipId` narrows each roster to that person. After
 * a workspace or access change the pages are read again, as deep as before.
 */
export function useWorkspacePages(
  directory: OrganizationDirectory,
  query: string,
  filter: Pick<OrganizationAdministrationOverviewQuery, "organizationMembershipId" | "memberLimit">,
  enabled = true,
): WorkspacePages {
  const { readWorkspacePage, accessRevision } = directory;
  const organizationId = directory.identity.organizationId;
  const needle = query.trim();
  const [searched, setSearched] = useState(needle);
  useEffect(() => {
    if (searched === needle) return;
    const timer = setTimeout(() => setSearched(needle), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [needle, searched]);

  const filterKey = JSON.stringify([
    organizationId,
    filter.organizationMembershipId ?? null,
    filter.memberLimit ?? null,
  ]);
  const [state, setState] = useState<PagesState>({
    filterKey: "",
    query: "",
    revision: -1,
    workspaces: [],
    workspaceCount: null,
    nextCursor: null,
    loaded: false,
    loading: true,
    error: null,
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  // Only a list the pages haven't fully read sends its search to the server.
  const unfilteredComplete =
    state.filterKey === filterKey && state.loaded && state.query === "" && !state.nextCursor;
  const serverQuery = unfilteredComplete ? "" : searched;
  const [loadingMore, setLoadingMore] = useState(false);

  const page = useCallback(
    (cursor?: string) =>
      readWorkspacePage({
        ...(cursor ? { cursor } : {}),
        ...(serverQuery ? { query: serverQuery } : {}),
        ...(filter.organizationMembershipId
          ? { organizationMembershipId: filter.organizationMembershipId }
          : {}),
        ...(filter.memberLimit === undefined ? {} : { memberLimit: filter.memberLimit }),
      }),
    [filter.memberLimit, filter.organizationMembershipId, readWorkspacePage, serverQuery],
  );

  useEffect(() => {
    if (!enabled) return;
    const previous = stateRef.current;
    const same = previous.filterKey === filterKey && previous.query === serverQuery;
    if (same && previous.revision === accessRevision && !previous.error) return;
    // A re-read after a change keeps the list as deep as it was.
    const keep = same ? previous.workspaces.length : 0;
    const run = { live: true };
    setState((current) => ({
      ...(same ? current : { ...current, workspaces: [], nextCursor: null, loaded: false }),
      filterKey,
      query: serverQuery,
      revision: accessRevision,
      loading: true,
      error: null,
    }));
    void (async () => {
      try {
        let value = await page();
        let workspaces = value.workspaces;
        while (run.live && value.nextCursor && workspaces.length < keep) {
          value = await page(value.nextCursor);
          const seen = new Set(workspaces.map((workspace) => workspace.id));
          workspaces = [...workspaces, ...value.workspaces.filter((each) => !seen.has(each.id))];
        }
        if (!run.live) return;
        setState({
          filterKey,
          query: serverQuery,
          revision: accessRevision,
          workspaces,
          workspaceCount: value.workspaceCount,
          nextCursor: value.nextCursor ?? null,
          loaded: true,
          loading: false,
          error: null,
        });
      } catch (error) {
        if (!run.live) return;
        setState((current) => ({
          ...current,
          loading: false,
          error: error instanceof Error ? error : new Error(String(error)),
        }));
      }
    })();
    return () => {
      run.live = false;
    };
  }, [accessRevision, enabled, filterKey, page, serverQuery]);

  const loadMore = useCallback(async () => {
    const current = stateRef.current;
    if (!current.nextCursor || current.loading) return;
    const cursor = current.nextCursor;
    setLoadingMore(true);
    try {
      const value = await page(cursor);
      setState((latest) => {
        if (latest.nextCursor !== cursor) return latest;
        const seen = new Set(latest.workspaces.map((workspace) => workspace.id));
        return {
          ...latest,
          workspaces: [
            ...latest.workspaces,
            ...value.workspaces.filter((workspace) => !seen.has(workspace.id)),
          ],
          workspaceCount: value.workspaceCount,
          nextCursor: value.nextCursor ?? null,
        };
      });
    } finally {
      setLoadingMore(false);
    }
  }, [page]);

  const current = state.filterKey === filterKey;
  return {
    // The server matched the query; filtering here too keeps what's shown in
    // step with the search box while the server answers.
    workspaces: current ? filterWorkspacesByName(state.workspaces, needle) : [],
    workspaceCount: current ? state.workspaceCount : null,
    complete: current && state.loaded && !state.nextCursor,
    // True until the first pages arrive; a re-read after a change keeps the rows shown.
    loading: enabled && (!current || !state.loaded),
    loadingMore,
    error: current ? state.error : null,
    loadMore,
  };
}
