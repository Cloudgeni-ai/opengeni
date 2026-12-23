import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { AppContextValue } from "../../../app-context";
import { useActionShortcut } from "../../../lib/actions/actions-provider";
import { requestCommandMenu } from "../../../lib/actions/events";
import {
  DEFAULT_SESSION_BROWSE_PREFERENCES,
  type SessionBrowsePreferences,
  readSessionBrowsePreferences,
  sessionBrowsePreferenceStorageId,
  writeSessionBrowsePreferences,
} from "../../../lib/session-browse-preferences";
import type { RailContextValue } from "../rail-context";
import type { AppsPlacement } from "../session-browse-order-controls";
import { SessionShellSlotsContext } from "../session-shell-slots";

/** The search box, and how the list is grouped, sorted and filtered. */
export function useRailBrowsing({
  windowEvents,
  rail,
  context,
}: {
  windowEvents: EventTarget;
  rail: RailContextValue;
  context: AppContextValue;
}) {
  // Poll so running sessions surface and move to the top without a manual
  // refresh; the previous index relied on a one-shot load.
  const [searchDraft, setSearchDraft] = useState("");
  const openSearchDialog = useCallback(() => requestCommandMenu(windowEvents), [windowEvents]);
  const searchShortcut = useActionShortcut("commandMenu.open");
  const [search, setSearch] = useState("");
  const browsePreferenceStorageId = useMemo(
    () => sessionBrowsePreferenceStorageId(context.accessContext.subjectId, rail.workspaceId),
    [context.accessContext.subjectId, rail.workspaceId],
  );
  const previousBrowsePreferenceStorageId = useRef(browsePreferenceStorageId);
  const [browsePreferences, setBrowsePreferences] = useState(() =>
    readSessionBrowsePreferences(browsePreferenceStorageId),
  );
  const {
    groupBy: browseGroupBy,
    sortBy: browseSortBy,
    status: browseStatusPreference,
    mineOnly,
    showEmptyGroups,
  } = browsePreferences;
  // Attention filtering belongs before pagination, including project windows.
  const needsYouOnly = browseStatusPreference === "needs-you";
  const browseStatus: "active" | "archived" | "all" = needsYouOnly
    ? "active"
    : browseStatusPreference;
  useEffect(() => {
    if (previousBrowsePreferenceStorageId.current === browsePreferenceStorageId) return;
    previousBrowsePreferenceStorageId.current = browsePreferenceStorageId;
    setBrowsePreferences(readSessionBrowsePreferences(browsePreferenceStorageId));
  }, [browsePreferenceStorageId]);
  const updateBrowsePreferences = useCallback(
    (patch: Partial<SessionBrowsePreferences>) => {
      setBrowsePreferences((current) => {
        const next = { ...current, ...patch };
        writeSessionBrowsePreferences(browsePreferenceStorageId, next);
        return next;
      });
    },
    [browsePreferenceStorageId],
  );
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(searchDraft.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [searchDraft]);
  // Search is the one intentionally flat projection: it can surface a match
  // from anywhere in a workstream. Sorting and filtering still operate on
  // root workstreams and preserve their expandable descendant hierarchy.
  const hierarchyMode = search.length === 0;
  // Apps as rows of their own (their chats under them), unless the person's
  // sidebar options list apps' chats as ordinary chats. Until that's known
  // the list waits, so it never draws app rows only to redraw without them.
  const shellSlots = useContext(SessionShellSlotsContext);
  // Where apps show: rows here, a section of their own below Sessions, or
  // hidden (their chats listed as ordinary chats). A surface without the
  // newer choice still says whether apps are rows.
  const appsPlacement: AppsPlacement | null =
    shellSlots.appsPlacement !== undefined
      ? shellSlots.appsPlacement
      : shellSlots.sessionsShowApps === null
        ? null
        : shellSlots.sessionsShowApps === false
          ? "hidden"
          : "sessions";
  const appRowsPending = appsPlacement === null;
  const appRows = appsPlacement !== "hidden";
  const appsSection = appsPlacement === "section";
  const sidebarApps = shellSlots.sidebarApps;
  const channelMode = browseGroupBy === "project";
  const clearBrowseControls = useCallback(() => {
    updateBrowsePreferences(DEFAULT_SESSION_BROWSE_PREFERENCES);
  }, [updateBrowsePreferences]);
  const updateSearchDraft = useCallback((value: string) => {
    setSearchDraft(value);
  }, []);

  return {
    openSearchDialog,
    searchShortcut,
    search,
    browsePreferenceStorageId,
    browsePreferences,
    browseGroupBy,
    browseSortBy,
    browseStatusPreference,
    mineOnly,
    showEmptyGroups,
    needsYouOnly,
    browseStatus,
    updateBrowsePreferences,
    hierarchyMode,
    shellSlots,
    appsPlacement,
    appRowsPending,
    appRows,
    appsSection,
    sidebarApps,
    channelMode,
    clearBrowseControls,
    updateSearchDraft,
  };
}

export type RailBrowsing = ReturnType<typeof useRailBrowsing>;
