import { useServerChatSearch } from "@opengeni/react/chat-search";
import {
  scheduledTaskIdOf,
  sessionDisplayTitle,
  type PinnedSessionLists,
  type SessionListRow,
} from "@opengeni/react/session-list-model";
import { searchTitle, type SearchRow } from "@/chat-directory";
import type { Channel, SessionListPageOptions, Workspace } from "@opengeni/sdk";
import {
  fontStyle,
  Icon,
  SessionAvatar,
  SessionRowList,
  type SessionAvatarClient,
  useNativeTimelineTheme,
  useSessionCreators,
} from "@opengeni/react-native/timeline";
import { router } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
  type TextInput as TextInputHandle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccount } from "@/account";
import { appSessionPath } from "@/app-links";
import { viewerPath } from "@/artifacts";
import { chatParentTitle, rankChatSearch, workspacesToSearch } from "@/chat-search";
import { SessionRowPlaceholders } from "@/session-row-placeholders";
import { ShowMoreRow } from "@/show-more-row";
import { useChatParentTitles } from "@/use-chat-parent-titles";
import {
  applyShowMore,
  MENU_ROWS,
  newestPageFacts,
  previewPosition,
  projectChannelOf,
  projectChatSections,
  projectKeyOf,
  projectMore,
  projectReadFailed,
  projectsToPreview,
  projectWindow,
  readProjectPreviews,
  readProjectWindow,
  workspaceReads,
  withProjectChats,
  withPreviewRead,
  readShowMore,
  withSavedPages,
  withEndRereadFailed,
  pagesToSave,
  expandedProjects,
  type ProjectChatCounts,
  type ProjectChatSection,
  type ProjectPage,
  type ProjectRead,
  type ReadPosition,
  type SavedProjectPage,
} from "@/project-chats";
import { useSessionPinToggle } from "@/session-pins";
import {
  cachedSidebarLayout,
  refreshSidebarLayout,
  sidebarLayoutKey,
  sidebarHiddenEntries,
  loadAppBadges,
  sidebarMenuSections,
  subscribeSidebarLayout,
} from "@/sidebar-layout";
import { SidebarLayoutSection } from "@/sidebar-layout-section";
import { openOnWeb, webPaths } from "@/web-links";
import { WorkspaceSwitcherBlock } from "@/workspace-switcher";

type MenuLists = PinnedSessionLists<SessionListRow>;
const EMPTY_MENU_LISTS: MenuLists = { pinned: [], sessions: [] };

/* The chats menu: the web rail's session list at phone width: search, the workspace's
   sidebar links (docs/sidebar-layout.md), the person's pinned chats, then
   the workspace's projects in their server order (running
   sessions first in each), then Default for unfiled sessions (shared grouping
   rules). Each project counts all of its chats, shows its newest few and reads
   the rest of them with Show more (project-chats.ts). A long press on a row pins or unpins
   it, as on the web. Typing
   searches chat titles in all of the person's workspaces, as ⌘K does on the
   web: matching workspaces to switch to, then the chats, this workspace's
   first and the others labelled with their workspace, then this workspace's
   matching sub-agent chats, each saying which chat it is in. */
export interface SessionsMenuProps {
  /** Changes when the menu is shown again: the lists refresh quietly. */
  refreshSignal: number;
  /** Changes when the menu should open ready to type (Home's search). */
  focusSearchSignal: number;
  /** Called before the menu opens somewhere else, so a drawer can close first. */
  onLeave?: (() => void) | undefined;
  /** Drawn above the list, inside its scroll (the drawer's title row). */
  header?: ReactNode;
  /** Room above the list (the drawer reaches under the status bar). */
  topInset?: number | undefined;
}

export function SessionsMenu(props: SessionsMenuProps) {
  const { account } = useAccount();
  return <AccountSessionsMenu key={account?.id} {...props} />;
}

function AccountSessionsMenu(props: SessionsMenuProps) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const insets = useSafeAreaInsets();
  const {
    client,
    account,
    accessContext,
    chatLists,
    models,
    workspaceId,
    workspaces,
    organizations,
    setWorkspaceId,
    reload,
  } = useAccount();
  const {
    cachedLists,
    cachedProjectPages,
    rememberLists,
    rememberProjectPages,
    subscribeLists,
    updateSessions,
  } = chatLists;
  // Home's search button opens the menu ready to type.
  const searchField = useRef<TextInputHandle>(null);
  useEffect(() => {
    if (props.focusSearchSignal) searchField.current?.focus();
  }, [props.focusSearchSignal]);
  const leave = props.onLeave;
  const go = useCallback(
    (path: Parameters<typeof router.push>[0]) => {
      leave?.();
      router.push(path);
    },
    [leave],
  );
  // The last list paints at once; refreshes run quietly behind it.
  // Rows change in the cache, and the menu follows it (the subscription below).
  const [lists, setLists] = useState<MenuLists>(
    () => cachedLists(workspaceId).sessions ?? EMPTY_MENU_LISTS,
  );
  const changeLists = useCallback(
    (update: (current: MenuLists) => MenuLists) => {
      if (workspaceId) updateSessions(workspaceId, update);
    },
    [updateSessions, workspaceId],
  );
  const [projects, setProjects] = useState<Channel[]>(
    () => cachedLists(workspaceId).projects ?? [],
  );
  const [loaded, setLoaded] = useState(() => cachedLists(workspaceId).sessions !== undefined);
  // The lists are being read, so chats counted but not here yet are on their way.
  const [reading, setReading] = useState(true);
  const [chatCounts, setChatCounts] = useState<ProjectChatCounts | null>(
    () => cachedLists(workspaceId).chatCounts ?? null,
  );
  const [sessionsComplete, setSessionsComplete] = useState(
    () => cachedLists(workspaceId).sessionsComplete ?? false,
  );
  // Projects the person read further with Show more, keyed by section. They
  // outlive the menu (it closes for every chat it opens), as its rows do.
  const [projectPages, setProjectPages] = useState<ReadonlyMap<string, ProjectPage>>(() =>
    restoredPages(cachedProjectPages(workspaceId)),
  );
  const projectPagesRef = useRef(projectPages);
  // What the last refresh read of projects it previewed: Show more goes on from there.
  const previewsRef = useRef<ReadonlyMap<string, ProjectRead>>(new Map());
  // Projects whose newest chats the last refresh couldn't read: they offer Retry.
  const [unread, setUnread] = useState<ReadonlySet<string>>(new Set());
  const workspaceRef = useRef(workspaceId);
  workspaceRef.current = workspaceId;
  // Projects whose end recheck hasn't succeeded yet, per workspace.
  const rechecking = useRef(new Map<string, Set<string>>());
  const recheckingIn = useCallback((workspace: string) => {
    let keys = rechecking.current.get(workspace);
    if (!keys) rechecking.current.set(workspace, (keys = new Set()));
    return keys;
  }, []);
  const updatePages = useCallback(
    (
      workspace: string,
      update: (pages: ReadonlyMap<string, ProjectPage>) => ReadonlyMap<string, ProjectPage>,
    ) => {
      if (workspaceRef.current !== workspace) return;
      const next = update(projectPagesRef.current);
      projectPagesRef.current = next;
      setProjectPages(next);
      rememberProjectPages(workspace, pagesToSave(next, recheckingIn(workspace)));
    },
    [recheckingIn, rememberProjectPages],
  );
  // Show more and pins count here, so a load that began before them reads
  // again instead of putting back what they changed.
  const changes = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Leaving the workspace or closing the menu ends its projects' read.
  const reads = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    reads.current = controller;
    return () => controller.abort();
  }, [workspaceId]);
  const [pulling, setPulling] = useState(false);
  const [query, setQuery] = useState("");
  // The sidebar's links, per account and workspace (they include the person's own).
  const sidebarKey = account && workspaceId ? sidebarLayoutKey(account.id, workspaceId) : null;
  const [sidebar, setSidebar] = useState(() =>
    sidebarKey ? cachedSidebarLayout(sidebarKey) : null,
  );
  useEffect(() => {
    setSidebar(sidebarKey ? cachedSidebarLayout(sidebarKey) : null);
    if (!sidebarKey) return;
    return subscribeSidebarLayout(sidebarKey, setSidebar);
  }, [sidebarKey]);
  const sidebarSections = useMemo(
    () => sidebarMenuSections(sidebar?.items, sidebar?.apps),
    [sidebar],
  );
  const automationsHidden = useMemo(
    () => sidebarHiddenEntries(sidebar).includes("automations"),
    [sidebar],
  );
  // App badges are read whenever the menu opens or is pulled, like the lists.
  const [appBadges, setAppBadges] = useState<Awaited<ReturnType<typeof loadAppBadges>>>(
    () => new Map(),
  );
  const loadSidebar = useCallback(async () => {
    if (!sidebarKey || !workspaceId) return;
    await Promise.all([
      refreshSidebarLayout(client, sidebarKey, workspaceId),
      loadAppBadges(client, workspaceId).then(setAppBadges),
    ]);
  }, [client, sidebarKey, workspaceId]);

  /** One read of the lists; false when Show more or a pin changed them meanwhile. */
  const loadOnce = useCallback(async (): Promise<boolean> => {
    if (!workspaceId || !mounted.current) return true;
    const started = changes.current;
    const signal = reads.current?.signal;
    // A closed menu or a workspace switch ends this read, writing nothing
    // (`ended`); a change in this one reads again.
    const ended = () => !mounted.current || workspaceRef.current !== workspaceId;
    const superseded = () => ended() || changes.current !== started;
    // Projects read further are read again as far, so a refresh keeps what
    // they show. Their pages say how far, whichever workspace showed last.
    const expanded = expandedProjects(projectPagesRef.current);
    const shownIn = (key: string) => projectPagesRef.current.get(key)?.read ?? 0;
    const [page, read, windows] = await Promise.all([
      // Top-level conversations, as web's rail: sub-agents open from their
      // parent, and an automation's runs are one row. The page also carries
      // every pin, wherever it is, and how many rows each project holds.
      client
        .listSessionSummaryPage(workspaceId, { ...MENU_ROWS, limit: 100, includeTotals: true })
        .catch(() => client.listSessionSummaryPage(workspaceId, { ...MENU_ROWS, limit: 100 })),
      client.listChannels(workspaceId).catch(() => null),
      Promise.all(
        expanded.map((key) =>
          readProjectWindow(
            (options) => client.listSessionSummaryPage(workspaceId, options),
            projectChannelOf(key),
            shownIn(key),
          ).catch(() => null),
        ),
      ),
    ]);
    if (superseded()) return ended();
    // Projects that fail to read keep the last ones, so their chats stay in them.
    const channels = read ?? cachedLists(workspaceId).projects ?? [];
    const known = new Set(channels.map((channel) => channel.id));
    // A project whose read failed keeps the rows this workspace showed.
    const shown = cachedLists(workspaceId).sessions?.sessions ?? [];
    const kept = expanded.flatMap(
      (key, index) =>
        windows[index]?.sessions ?? shown.filter((session) => projectKeyOf(session, known) === key),
    );
    let next = withProjectChats({ pinned: page.pinned, sessions: page.sessions }, kept);
    const { counts, complete } = newestPageFacts(page);
    const show = (sessions: MenuLists) => {
      rememberLists(workspaceId, {
        sessions,
        projects: channels,
        chatCounts: counts,
        sessionsComplete: complete,
      });
      setLists(sessions);
      setProjects(channels);
      setChatCounts(counts);
      setSessionsComplete(complete);
      setLoaded(true);
    };
    // Nothing on screen yet: the newest chats and every count show now, and
    // quieter projects hold their rows' places while their own reads run.
    if (cachedLists(workspaceId).sessions === undefined) show(next);
    // Projects without their newest chats among the newest overall read them.
    const previews = projectsToPreview(
      projectChatSections({ sessions: next.sessions, projects: channels, counts, complete }),
      new Set(expanded),
    );
    const previewed = await readProjectPreviews(
      client,
      workspaceId,
      previews.map((section) => section.channelId),
      signal,
    );
    // Left and came back meanwhile: its projects' read was ended, not failed.
    if (superseded() || signal?.aborted) return ended();
    next = withProjectChats(
      next,
      // One that failed to read keeps the rows it showed, too.
      previewed.flatMap(
        (preview, index) =>
          preview?.sessions ??
          shown.filter((session) => projectKeyOf(session, known) === previews[index]?.key),
      ),
    );
    // Cursors first: a menu that hears of the rows takes the cursors with them.
    updatePages(workspaceId, (pages) => {
      let updated: ReadonlyMap<string, ProjectPage> = new Map(pages);
      expanded.forEach((key, index) => {
        const reread = windows[index];
        const current = updated.get(key);
        if (!current) return;
        if (reread) {
          recheckingIn(workspaceId).delete(key);
          updated = new Map(updated).set(key, {
            ...current,
            cursor: reread.nextCursor,
            read: reread.sessions.length,
            failed: false,
          });
        } else updated = withEndRereadFailed(updated, key);
      });
      previews.forEach(({ key }, index) => {
        if (previewed[index]) updated = withPreviewRead(updated, key);
      });
      return updated;
    });
    previewsRef.current = new Map(
      previews.flatMap((section, index) => {
        const preview = previewed[index];
        return preview ? [[section.key, preview] as const] : [];
      }),
    );
    setUnread(new Set(previews.flatMap(({ key }, index) => (previewed[index] ? [] : [key]))));
    show(next);
    return true;
  }, [client, recheckingIn, updatePages, workspaceId, cachedLists, rememberLists]);
  const loadOnceRef = useRef(loadOnce);
  loadOnceRef.current = loadOnce;
  const [readLists] = useState(() =>
    workspaceReads({
      current: () => workspaceRef.current,
      read: () => loadOnceRef.current(),
      setReading,
    }),
  );
  const load = useCallback(() => {
    if (!workspaceRef.current) setLoaded(true);
    return readLists();
  }, [readLists]);

  // Show more: the next chats of one project, through that project's own page.
  const showMore = useCallback(
    async (section: ProjectChatSection) => {
      if (!workspaceId) return;
      const current = projectPagesRef.current.get(section.key);
      if (current?.loading) return;
      const { cursor, read } = current ?? { cursor: undefined, read: 0 };
      // Where the project is read to: its own pages, else the refresh's preview.
      const position = (): ReadPosition => {
        const page = projectPagesRef.current.get(section.key);
        if (page && page.cursor !== undefined) return page;
        return (
          previewPosition(
            previewsRef.current.get(section.key),
            cachedLists(workspaceId).sessions ?? EMPTY_MENU_LISTS,
          ) ?? { cursor: undefined, read: 0 }
        );
      };
      const settle = (page: ProjectPage) => {
        changes.current += 1;
        updatePages(workspaceId, (pages) => new Map(pages).set(section.key, page));
      };
      settle({ cursor, read, loading: true, failed: false });
      try {
        await readShowMore(
          (options) => client.listSessionSummaryPage(workspaceId, options),
          section.channelId,
          section.listed,
          position(),
          position,
          (more) => {
            // A menu closed meanwhile keeps neither these rows nor their
            // cursor, so the cached cursor still follows the cached rows.
            if (!mounted.current || workspaceRef.current !== workspaceId) return;
            applyShowMore(section.key, more, {
              rechecking: recheckingIn(workspaceId),
              settle,
              changeLists,
            });
            if (more.recheck)
              void load().catch(() => {
                if (mounted.current)
                  updatePages(workspaceId, (pages) => withEndRereadFailed(pages, section.key));
              });
          },
        );
      } catch {
        if (mounted.current && workspaceRef.current === workspaceId) {
          // A refresh may have moved the project on meanwhile; keep where it is.
          const now = projectPagesRef.current.get(section.key) ?? { cursor, read };
          settle({ cursor: now.cursor, read: now.read, loading: false, failed: true });
        }
      }
    },
    [cachedLists, changeLists, client, load, recheckingIn, updatePages, workspaceId],
  );

  useEffect(() => {
    const cached = cachedLists(workspaceId);
    setLists(cached.sessions ?? EMPTY_MENU_LISTS);
    setProjects(cached.projects ?? []);
    setLoaded(cached.sessions !== undefined);
    setChatCounts(cached.chatCounts ?? null);
    setSessionsComplete(cached.sessionsComplete ?? false);
    projectPagesRef.current = restoredPages(cachedProjectPages(workspaceId));
    setProjectPages(projectPagesRef.current);
    previewsRef.current = new Map();
    setUnread(new Set());
    if (!workspaceId) return;
    // A chat open above this screen keeps its row here current, so coming back
    // shows the list already in order instead of reordering under a tap.
    return subscribeLists(workspaceId, (next) => {
      if (next.sessions) {
        setLists(next.sessions);
        setLoaded(true);
        // Rows saved by another menu come with its Show more pages.
        const pages = withSavedPages(
          projectPagesRef.current,
          cachedProjectPages(workspaceId),
          recheckingIn(workspaceId),
        );
        if (pages !== projectPagesRef.current) {
          // A load already running reads again with them, so it never saves
          // these pages with rows that didn't read them.
          changes.current += 1;
          projectPagesRef.current = pages;
          setProjectPages(pages);
        }
      }
    });
  }, [recheckingIn, workspaceId, cachedLists, cachedProjectPages, subscribeLists]);

  // Opening, a refresh, or a new workspace or client reads the lists.
  useEffect(() => {
    void load();
    void loadSidebar();
  }, [client, load, loadSidebar, props.refreshSignal, workspaceId]);

  // A pin moves a chat out of its project: read the counts again once it settles.
  // Settling counts as a change, so a load that read the old pin reads again.
  const recount = useCallback(() => {
    changes.current += 1;
    void load();
  }, [load]);
  const togglePin = useSessionPinToggle({
    client,
    workspaceId,
    setLists: changeLists,
    onSettled: recount,
  });

  const searching = query.trim().length > 0;
  const { pinned, sections } = useMemo(
    () =>
      searching
        ? { pinned: [], sections: [] }
        : {
            pinned: lists.pinned,
            // As on web, projects show even when empty, so a new one is visible at
            // once; before the first read nothing says what they hold.
            sections: loaded
              ? projectChatSections({
                  sessions: lists.sessions,
                  projects,
                  counts: chatCounts,
                  complete: sessionsComplete,
                }).map((section) => projectWindow(section, projectPages.get(section.key), reading))
              : [],
          },
    [lists, projects, projectPages, searching, chatCounts, sessionsComplete, loaded, reading],
  );
  const directory = searching ? chatLists.directory : undefined;
  const searchedWorkspaces = workspacesToSearch(
    workspaceId,
    workspaces,
    directory?.recentWorkspaces,
  );
  // The SDK projects older servers' full pages into the same summary rows.
  const loadPage = useCallback(
    (id: string, options: SessionListPageOptions) => client.listSessionSummaryPage(id, options),
    [client],
  );
  const server = useServerChatSearch(loadPage, searchedWorkspaces, query, {
    onPage: (rows) => directory?.remember(rows),
  });
  const results = useMemo(
    () =>
      rankChatSearch({
        query,
        currentWorkspaceId: workspaceId,
        directory,
        local: [...lists.pinned, ...lists.sessions],
        remote: server.query === query.trim() ? server.matches : [],
        workspaces,
      }),
    [query, workspaceId, lists, server, workspaces, directory],
  );
  const listedHits = useMemo(
    () => [...results.chats, ...results.subagentChats],
    [results.chats, results.subagentChats],
  );
  // Titles of every chat the menu has, so a sub-agent chat can say which chat it is in.
  const knownTitles = useMemo(() => {
    const titles = new Map<string, string>();
    for (const { session } of listedHits) {
      if (!session.parentSessionId) continue;
      const parent = directory?.rows.get(session.parentSessionId);
      if (parent?.workspaceId === session.workspaceId) titles.set(parent.id, searchTitle(parent));
    }
    return titles;
  }, [directory, listedHits]);
  const listedRows = useMemo(
    () => [...lists.pinned, ...lists.sessions, ...listedHits.map((hit) => hit.session)],
    [lists, listedHits],
  );
  const creatorOf = useSessionCreators({
    client,
    workspaceId,
    self: accessContext,
    sessions: listedRows,
  });
  const readParents = useChatParentTitles(client, listedHits, knownTitles);
  const parentTitles = useMemo(
    () => new Map([...readParents, ...knownTitles]),
    [readParents, knownTitles],
  );
  const parentTitleOf = (session: SearchRow) => chatParentTitle(session, parentTitles);
  const workspaceNames = useMemo(
    () => new Map(workspaces.map((workspace) => [workspace.id, workspace.name])),
    [workspaces],
  );
  const hitWorkspace = useMemo(
    () => new Map(listedHits.map((hit) => [hit.session.id, hit.workspaceId])),
    [listedHits],
  );
  const workspaceNameOf = (session: SearchRow) => {
    const where = hitWorkspace.get(session.id);
    return where && where !== workspaceId ? workspaceNames.get(where) : undefined;
  };
  const open = (sessionId: string) => go(`/session/${sessionId}`);
  // An automation's row lists every one of its runs on their own page.
  const showRuns = (session: SessionListRow) => {
    const taskId = scheduledTaskIdOf(session);
    if (taskId)
      go({ pathname: "/runs/[id]", params: { id: taskId, title: sessionDisplayTitle(session) } });
  };
  const openResult = (sessionId: string) => {
    const target = hitWorkspace.get(sessionId) ?? workspaceId;
    if (!target) return open(sessionId);
    // A chat elsewhere opens in its own workspace, which becomes the current one.
    if (target !== workspaceId) setWorkspaceId(target);
    go(appSessionPath(sessionId, target, null));
  };
  const switchTo = (workspace: Workspace) => {
    setQuery("");
    setWorkspaceId(workspace.id);
  };
  const organizationOf = (workspace: Workspace) =>
    organizations.length > 1
      ? organizations.find((each) => each.accountId === workspace.accountId)?.label
      : undefined;
  const onTogglePin = (session: SessionListRow) => {
    changes.current += 1;
    void togglePin(session);
  };

  return (
    <>
      <ScrollView
        style={{ flex: 1, backgroundColor: c.bg }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        refreshControl={
          <RefreshControl
            refreshing={pulling}
            onRefresh={() => {
              setPulling(true);
              // Pull to refresh covers the workspace switcher above the list too.
              void Promise.all([load(), loadSidebar(), reload()]).finally(() => setPulling(false));
            }}
          />
        }
        contentContainerStyle={{
          // Rows press 8 wider than their text, so everything lines up at 16.
          paddingHorizontal: 8,
          paddingTop: props.topInset ?? 0,
          paddingBottom: insets.bottom + 24,
        }}
      >
        {props.header}
        <View style={{ marginTop: 4 }}>
          <WorkspaceSwitcherBlock />
        </View>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            minHeight: 44,
            paddingVertical: 6,
            paddingHorizontal: 12,
            marginHorizontal: 8,
            marginTop: 8,
            marginBottom: 8,
            borderRadius: theme.radius.md,
            borderWidth: 1,
            borderColor: c.border,
            backgroundColor: c["surface-1"],
          }}
        >
          <Icon scaleWithText name="search" size={14} color={c["fg-subtle"]} />
          <TextInput
            accessibilityLabel="Search chats in all workspaces"
            value={query}
            onChangeText={setQuery}
            placeholder="Search chats and workspaces"
            placeholderTextColor={c["fg-subtle"]}
            autoCorrect={false}
            autoCapitalize="none"
            ref={searchField}
            clearButtonMode="while-editing"
            returnKeyType="search"
            onSubmitEditing={() => {
              const first = results.chats[0] ?? results.subagentChats[0];
              if (first) openResult(first.session.id);
              else if (results.workspaces[0]) switchTo(results.workspaces[0]);
            }}
            style={{ ...fontStyle(theme), flex: 1, fontSize: 14, color: c.fg }}
          />
        </View>
        {searching || automationsHidden ? null : (
          <RailRow icon="zap" label="Automations" onPress={() => go("/automations")} />
        )}
        {searching || !workspaceId ? null : (
          <SidebarLayoutSection
            sections={sidebarSections}
            workspaceId={workspaceId}
            client={client}
            appBadges={appBadges}
            onOpenAgent={(row) => {
              if (account) openOnWeb(account.baseUrl, webPaths.agent(workspaceId, row.agentId));
            }}
            onOpenApp={(row) =>
              go(
                viewerPath({
                  id: row.appId,
                  kind: "site",
                  workspaceId,
                  title: row.label,
                  page: row.path ?? undefined,
                }),
              )
            }
          />
        )}
        {searching ? (
          <>
            {results.workspaces.length > 0 ? (
              <View style={{ marginTop: 4 }}>
                <SectionHeader icon="folder" name="Workspaces" count={results.workspaces.length} />
                {results.workspaces.map((workspace) => (
                  <WorkspaceResultRow
                    key={workspace.id}
                    name={workspace.name}
                    organization={organizationOf(workspace)}
                    onPress={() => switchTo(workspace)}
                  />
                ))}
              </View>
            ) : null}
            {results.chats.length > 0 ? (
              <View style={{ marginTop: results.workspaces.length > 0 ? 16 : 4 }}>
                <SectionHeader icon="message-square" name="Chats" count={results.chats.length} />
                <SessionRowList
                  variant="plain"
                  sessions={results.chats.map((hit) => hit.session)}
                  models={models}
                  avatarClient={client}
                  creatorOf={creatorOf}
                  onOpen={openResult}
                  workspaceNameOf={workspaceNameOf}
                  parentTitleOf={parentTitleOf}
                />
              </View>
            ) : null}
            {results.subagentChats.length > 0 ? (
              <View
                style={{
                  marginTop: results.chats.length + results.workspaces.length > 0 ? 16 : 4,
                }}
              >
                <SectionHeader
                  icon="bot"
                  name="Sub-agent chats"
                  count={results.subagentChats.length}
                />
                <SessionRowList
                  variant="plain"
                  sessions={results.subagentChats.map((hit) => hit.session)}
                  models={models}
                  avatarClient={client}
                  creatorOf={creatorOf}
                  onOpen={openResult}
                  workspaceNameOf={workspaceNameOf}
                  parentTitleOf={parentTitleOf}
                />
              </View>
            ) : null}
            {listedHits.length === 0 && results.workspaces.length === 0 ? (
              server.loading || server.query !== query.trim() ? (
                <ActivityIndicator style={{ marginTop: 32 }} color={c["fg-muted"]} />
              ) : (
                <Text
                  style={{
                    ...fontStyle(theme),
                    fontSize: 13,
                    color: c["fg-muted"],
                    textAlign: "center",
                    marginTop: 32,
                  }}
                >
                  No chats or workspaces match.
                </Text>
              )
            ) : null}
          </>
        ) : null}
        {pinned.length > 0 ? (
          <View style={{ marginTop: 20 }}>
            <SectionHeader icon="pin" name="Pinned" count={pinned.length} />
            <SessionRowList
              variant="plain"
              sessions={pinned}
              models={models}
              avatarClient={client}
              creatorOf={creatorOf}
              onOpen={open}
              onTogglePin={onTogglePin}
            />
          </View>
        ) : null}
        {sections.map((section) => {
          const page = projectPages.get(section.key);
          const more = projectMore(section, page, !sessionsComplete);
          return (
            <View key={section.key} style={{ marginTop: 20 }}>
              <SectionHeader
                icon="folder"
                name={section.name}
                count={section.count}
                project={projects.find((project) => project.id === section.channelId)}
                client={client}
              />
              <SessionRowList
                variant="plain"
                sessions={section.sessions}
                models={models}
                avatarClient={client}
                creatorOf={creatorOf}
                onOpen={open}
                onTogglePin={onTogglePin}
                onShowRuns={showRuns}
              />
              {section.placeholders > 0 ? (
                <SessionRowPlaceholders
                  count={section.placeholders}
                  label={`Loading chats in ${section.name}`}
                />
              ) : null}
              {more ? (
                <ShowMoreRow
                  align="start"
                  what={`chats in ${section.name}`}
                  reveal={more.reveal}
                  loading={page?.loading === true}
                  failed={projectReadFailed(section.key, page, unread)}
                  onPress={() => void showMore(section)}
                />
              ) : null}
            </View>
          );
        })}
        {searching ? null : !loaded && reading ? (
          <View style={{ marginTop: 20 }}>
            <SessionRowPlaceholders count={6} label="Loading chats" />
          </View>
        ) : !loaded ? (
          <View style={{ marginTop: 32 }}>
            <Text
              style={{
                ...fontStyle(theme),
                fontSize: 13,
                color: c["fg-muted"],
                textAlign: "center",
              }}
            >
              Couldn't load chats
            </Text>
            <ShowMoreRow
              what="chats"
              reveal={undefined}
              loading={false}
              failed
              onPress={() => void load().catch(() => undefined)}
            />
          </View>
        ) : sections.length === 0 && pinned.length === 0 ? (
          <Text
            style={{
              ...fontStyle(theme),
              fontSize: 13,
              color: c["fg-muted"],
              textAlign: "center",
              marginTop: 32,
            }}
          >
            No sessions yet.
          </Text>
        ) : null}
      </ScrollView>
    </>
  );
}

function WorkspaceResultRow(props: {
  name: string;
  organization: string | undefined;
  onPress: () => void;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Switch to ${props.name}`}
      onPress={props.onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 44,
        paddingHorizontal: 8,
        paddingVertical: 8,
        borderRadius: theme.radius.md,
        backgroundColor: pressed ? c.hover : "transparent",
      })}
    >
      <View
        style={{
          width: 22,
          height: 22,
          borderRadius: 6,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: c["surface-2"],
        }}
      >
        <Text style={{ ...fontStyle(theme, 600), fontSize: 11, color: c["fg-muted"] }}>
          {props.name.trim().charAt(0).toUpperCase() || "W"}
        </Text>
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text
          numberOfLines={1}
          style={{ ...fontStyle(theme), fontSize: 14, lineHeight: 20, color: c.fg }}
        >
          {props.name}
        </Text>
        {props.organization ? (
          <Text
            numberOfLines={1}
            style={{ ...fontStyle(theme), fontSize: 11, lineHeight: 16, color: c["fg-subtle"] }}
          >
            {props.organization}
          </Text>
        ) : null}
      </View>
      <Text style={{ ...fontStyle(theme), fontSize: 11, color: c["fg-subtle"] }}>Switch</Text>
    </Pressable>
  );
}

/** A workspace page above the chats (Automations), as on the web's rail. */
function RailRow(props: { icon: "zap"; label: string; onPress: () => void }) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 44,
        paddingVertical: 8,
        paddingHorizontal: 8,
        borderRadius: theme.radius.md,
        backgroundColor: pressed ? c.hover : "transparent",
      })}
    >
      <Icon scaleWithText name={props.icon} size={16} color={c["fg-muted"]} />
      <Text style={{ ...fontStyle(theme, 500), flex: 1, fontSize: 15, color: c.fg }}>
        {props.label}
      </Text>
      <Icon scaleWithText name="chevron-right" size={14} color={c["fg-subtle"]} />
    </Pressable>
  );
}

/** The projects a workspace's menu read further, as it left them. */
function restoredPages(
  saved: ReadonlyMap<string, SavedProjectPage>,
): ReadonlyMap<string, ProjectPage> {
  const pages = new Map<string, ProjectPage>();
  for (const [key, { cursor, read, failed }] of saved)
    pages.set(key, { cursor, read, loading: false, failed });
  return pages;
}

/** A section's name and how many chats it holds, its name in line with its chats' titles. */
function SectionHeader(props: {
  icon: "pin" | "folder" | "message-square" | "bot";
  name: string;
  /** Left out when unknown. */
  count: number | undefined;
  /** A project shows its avatar, as in the web sidebar; the folder without one. */
  project?: Channel | undefined;
  client?: SessionAvatarClient | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const project = props.project;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 8,
        marginBottom: 4,
      }}
    >
      {project?.avatar ? (
        <SessionAvatar
          avatar={project.avatar}
          name={project.name}
          workspaceId={project.workspaceId}
          seed={project.id}
          size="xs"
          client={props.client}
        />
      ) : (
        <Icon scaleWithText name={props.icon} size={14} color={c["fg-muted"]} />
      )}
      <Text
        accessibilityRole="header"
        numberOfLines={1}
        style={{
          ...fontStyle(theme, 600),
          fontSize: 13,
          lineHeight: 18,
          color: c.fg,
          flexShrink: 1,
        }}
      >
        {props.name}
      </Text>
      {props.count === undefined ? null : (
        <Text
          style={{
            ...fontStyle(theme),
            fontSize: 12,
            lineHeight: 18,
            color: c["fg-subtle"],
            fontVariant: ["tabular-nums"],
          }}
        >
          {props.count}
        </Text>
      )}
    </View>
  );
}
