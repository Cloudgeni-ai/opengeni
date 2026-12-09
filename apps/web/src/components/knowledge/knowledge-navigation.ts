import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";
import { listReturnSearch, listSearchKey } from "@opengeni/react/app/lib/list-search";

import type { KnowledgeSearch, KnowledgeSubpage, KnowledgeTab } from "@/lib/knowledge-route";

export type { KnowledgeSearch, KnowledgeSubpage, KnowledgeTab } from "@/lib/knowledge-route";
export { parseKnowledgeSearch } from "@/lib/knowledge-route";

/* ----------------------------------------------------------------------------
   Where the Knowledge page is: which tab, or which page you opened from it.
   Everything lives in the /state URL so every page has a link and the
   browser's back button works. The Library's own search and filters are in
   the address too (`?q=…&type=…`, see LIBRARY_SEARCH_PARAMS); every way back
   to the Library (a back link, the tab, clearing a file) returns to the
   search it last showed.
   -------------------------------------------------------------------------- */

/** The Library list's key for its remembered search (list-search). */
export function knowledgeLibraryKey(workspaceId: string): string {
  return listSearchKey("knowledge", workspaceId);
}

/** The address shows the Library list, not an entry, page or another tab. */
export function showsLibraryList(search: KnowledgeSearch): boolean {
  return (
    (search.view === undefined || search.view === "files") &&
    !search.entry &&
    !search.page &&
    !search.proposal
  );
}

export interface KnowledgeNavigation {
  /** `personal` opens the Instructions tab on the signed-in person's own instructions. */
  showTab: (tab: KnowledgeTab, options?: { replace?: boolean; personal?: boolean }) => void;
  /** Opens one change waiting in Review; `replace` moves on without a new history entry. */
  openProposal: (key: string, options?: { replace?: boolean }) => void;
  /** Opens an entry's page; `from` is the tab its back link returns to. */
  openEntry: (entryId: string, options?: EntryLinkOptions) => void;
  openPage: (page: KnowledgeSubpage, extra?: PageLinkOptions) => void;
  /** Replace the URL without adding history, for legacy links. */
  replace: (search: KnowledgeSearch) => void;
}

export interface EntryLinkOptions {
  revision?: string;
  from?: KnowledgeTab;
  /** The agent whose page the entry was opened from, kept while you stay on it. */
  agent?: string;
}

export interface PageLinkOptions {
  entry?: string;
  collection?: string;
  view?: KnowledgeTab;
  agent?: string;
}

export function entrySearch(entry: string, options: EntryLinkOptions = {}): KnowledgeSearch {
  return {
    entry,
    ...(options.revision ? { revision: options.revision } : {}),
    ...(options.from && options.from !== "library" ? { view: options.from } : {}),
    ...(options.agent ? { agent: options.agent } : {}),
  };
}

/**
 * Another version of the entry you're on, or its Edit page and back, stays in
 * the agent's context it was opened from ("Agents › <agent> › Memory").
 */
export function keepAgentContext(
  current: KnowledgeSearch,
  entryId: string,
): Pick<EntryLinkOptions, "agent"> {
  return current.agent && current.entry === entryId ? { agent: current.agent } : {};
}

export function pageSearch(page: KnowledgeSubpage, extra: PageLinkOptions = {}): KnowledgeSearch {
  return {
    page,
    ...(extra.entry ? { entry: extra.entry } : {}),
    ...(extra.collection ? { collection: extra.collection } : {}),
    ...(extra.view && extra.view !== "library" ? { view: extra.view } : {}),
    // The agent only means something on an entry's pages.
    ...(extra.agent && extra.entry ? { agent: extra.agent } : {}),
  };
}

export function useKnowledgeNavigation(workspaceId: string): KnowledgeNavigation {
  const navigate = useNavigate();
  const go = useCallback(
    (search: KnowledgeSearch, replace = false) => {
      void navigate({
        to: "/workspaces/$workspaceId/state",
        params: { workspaceId },
        search: showsLibraryList(search)
          ? { ...listReturnSearch(knowledgeLibraryKey(workspaceId)), ...search }
          : search,
        replace,
      });
    },
    [navigate, workspaceId],
  );
  const showTab = useCallback(
    (tab: KnowledgeTab, options: { replace?: boolean; personal?: boolean } = {}) =>
      go(
        tab === "library"
          ? {}
          : {
              view: tab,
              ...(tab === "instructions" && options.personal
                ? { instructions: "personal" as const }
                : {}),
            },
        options.replace,
      ),
    [go],
  );
  const openProposal = useCallback(
    (proposal: string, options: { replace?: boolean } = {}) =>
      go({ view: "review", proposal }, options.replace),
    [go],
  );
  const openEntry = useCallback(
    (entry: string, options: EntryLinkOptions = {}) => go(entrySearch(entry, options)),
    [go],
  );
  const openPage = useCallback<KnowledgeNavigation["openPage"]>(
    (page, extra = {}) => go(pageSearch(page, extra)),
    [go],
  );
  const replace = useCallback((search: KnowledgeSearch) => go(search, true), [go]);
  // Stable across renders: pages depend on it in effects (legacy-link redirects).
  return useMemo(
    () => ({ showTab, openProposal, openEntry, openPage, replace }),
    [showTab, openProposal, openEntry, openPage, replace],
  );
}
