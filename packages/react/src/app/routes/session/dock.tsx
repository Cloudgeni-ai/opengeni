import type { ChatLineageNode as LineageNode } from "@opengeni/sdk";
import {
  BugIcon,
  GitPullRequestIcon,
  InfoIcon,
  LinkIcon,
  MenuIcon,
  PanelsTopLeftIcon,
  SettingsIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LazyPart } from "../../../components/lazy-part";
import { WORKBENCH_TAB_CHANGES, initialWorkspaceTab } from "../../../components/sandbox-workspace";
import type { WorkspaceTab } from "../../../components/workspace-dock";
import {
  latestSequenceAfter,
  useSessionHistoryBaseline,
} from "../../../hooks/use-live-session-events";
import { type useSessionEvents, useSessionLineage } from "../../../session";
import { userErrorText } from "../../../ui/api-error";
import { Button } from "../../../ui/button";
import { type AppContextValue, useAppContext } from "../../app-context";
import { LoadingPanel } from "../../components/common";
import { ArtifactLinkBoundary } from "../../components/session/artifact-link-boundary";
import type { SessionEditableArtifactSummary } from "../../components/session/editable-artifacts-workspace";
import {
  OPEN_PULL_REQUEST_MESSAGE,
  SessionLinkedPanel,
  openPullRequestFromLinks,
  useSessionLinks,
} from "../../components/session/linked-panel";
import {
  SessionPullRequestPanel,
  mergePullRequestMessage,
  pullRequestLinkFromLinks,
  pullRequestNumber,
} from "../../components/session/pull-request-panel";
import { SessionWorkspace } from "../../components/session/sandbox-workspace";
import { sessionReadOnlyArchive } from "../../components/session/session-retention";
import { isEditableArtifactKind } from "../../lib/artifact-catalog";
import { updatePin } from "../../lib/app-pins";
import { expireArtifactCatalog } from "../../lib/artifact-catalog-cache";
import { connectionLogos } from "../../lib/connection-logos";
import { hasWorkspacePermission } from "../../lib/permissions";
import {
  readSessionDockNavigation,
  sessionDockLayoutStorageId,
  updateSessionDockNavigation,
} from "../../lib/session-dock-preferences";
import { sessionDisplayTitle } from "../../lib/session-rename";
import { useSessionUiFeature } from "../../lib/session-ui-features";
import {
  OPEN_SESSION_USAGE_LIMIT_EVENT,
  goalPausedAtUsageLimit,
} from "../../lib/session-usage-limit";
import { toast } from "../../lib/toast";
import { useArtifactCatalogMutationInvalidation } from "../../lib/use-artifact-catalog-mutation-invalidation";
import {
  useDescendantRequestsRefresh,
  useLineagePollInterval,
} from "../../lib/use-descendant-requests-refresh";
import { appViewerKey } from "../../lib/viewer-key";
import type { Session, SessionEvent } from "../../types";
import { useSessionEditableArtifactSummaries } from "./editable-artifacts";
import {
  LazyAgentConfigurationPanel,
  LazyChatDetailsPanel,
  LazySessionEditableArtifactsWorkspace,
  LazySessionInspector,
  PULL_REQUEST_TAB,
} from "./lazy-parts";
import { type RouteSession, isArtifactRefreshEvent, lastAgentChange } from "./route-session";

/** The side panel: sub-chats, files and settings opened from the chat. */
export function useRouteDock({
  openSession,
  workspaceId,
  sessionId,
  uiEvents,
  context,
}: {
  openSession: RouteSession;
  workspaceId: string;
  sessionId: string;
  uiEvents: EventTarget;
  context: AppContextValue;
}) {
  const { events } = openSession;

  // The workspace shell already needs the capability catalog for session tool
  // policy. Reuse that authoritative read for timeline logos instead of
  // downloading the same large catalog again from the session route.
  const logos = useMemo(
    () =>
      connectionLogos(context.workspaceCapabilityCatalog, (path) =>
        context.client.catalogAssetUrl(path),
      ),
    [context.client, context.workspaceCapabilityCatalog],
  );
  // One lineage read feeds the single composer-anchored agents surface. Events
  // refresh it instantly on spawn/worker-completion, list hints on child-side
  // status changes, and a poll (faster when hints are unavailable) ensures the
  // pill's "running" count doesn't go stale on CHILD-side status changes that
  // emit no event on this parent's feed. Must sit above the loading/error
  // early-returns — it's a hook, so it has to run unconditionally on every render.
  const lineagePoll = useLineagePollInterval(workspaceId);
  const lineage = useSessionLineage(sessionId, {
    events,
    pollIntervalMs: lineagePoll.pollIntervalMs,
    viewer: appViewerKey(context),
  });
  const agentNodes = useMemo(() => lineage.lineage?.children ?? [], [lineage.lineage]);
  const observeLineageTree = lineagePoll.observeTree;
  useEffect(() => observeLineageTree(agentNodes), [agentNodes, observeLineageTree]);
  // Sub-sessions waiting on the person surface on this page: list hints that
  // name one, and this agent answering one, re-read the tree.
  const descendantRefreshSignal = useDescendantRequestsRefresh({
    client: context.client,
    workspaceId,
    sessionId,
    events,
    nodes: agentNodes,
    refreshLineage: lineage.refresh,
  });
  // The same lineage read names the agents the timeline spawns, messages, and
  // hears from (parent and descendants), following renames.
  const lineageTitles = useMemo(() => {
    const titles = new Map<string, string>();
    for (const ancestor of lineage.lineage?.ancestors ?? []) {
      titles.set(ancestor.id, sessionDisplayTitle(ancestor));
    }
    const visit = (nodes: readonly LineageNode[]) => {
      for (const node of nodes) {
        titles.set(node.session.id, sessionDisplayTitle(node.session));
        visit(node.children);
      }
    };
    visit(lineage.lineage?.children ?? []);
    return titles;
  }, [lineage.lineage]);
  const resolveSessionTitle = useCallback(
    (agentSessionId: string) => lineageTitles.get(agentSessionId) ?? null,
    [lineageTitles],
  );
  const sandboxFileRequestSeq = useRef(0);
  const [sandboxFileRequest, setSandboxFileRequest] = useState<{
    path: string;
    line?: number | undefined;
    requestId: number;
  } | null>(null);
  const setInspectorOpen = context.setInspectorOpen;
  // Composer + > Chat settings opens the dock's Settings tab at its Agent learning;
  // the header menu and the usage limit notice open it at Usage limit.
  const agentSettingsRequestSeq = useRef(0);
  const [agentSettingsRequest, setAgentSettingsRequest] = useState<{
    sessionId: string;
    requestId: number;
    target: "learning" | "usage-limit";
  } | null>(null);
  // A request belongs to the visit it was made in, not to the next one.
  useEffect(() => {
    setSandboxFileRequest(null);
    setAgentSettingsRequest(null);
  }, [sessionId]);
  const openAgentSettings = useCallback(() => {
    setAgentSettingsRequest({
      sessionId,
      requestId: ++agentSettingsRequestSeq.current,
      target: "learning",
    });
    setInspectorOpen(true);
  }, [sessionId, setInspectorOpen]);
  const openUsageLimit = useCallback(() => {
    setAgentSettingsRequest({
      sessionId,
      requestId: ++agentSettingsRequestSeq.current,
      target: "usage-limit",
    });
    setInspectorOpen(true);
  }, [sessionId, setInspectorOpen]);
  useEffect(() => {
    uiEvents.addEventListener(OPEN_SESSION_USAGE_LIMIT_EVENT, openUsageLimit);
    return () => uiEvents.removeEventListener(OPEN_SESSION_USAGE_LIMIT_EVENT, openUsageLimit);
  }, [openUsageLimit, uiEvents]);
  const openSandboxFile = useCallback(
    (path: string, line?: number) => {
      setSandboxFileRequest({
        path,
        line,
        requestId: ++sandboxFileRequestSeq.current,
      });
      setInspectorOpen(true);
    },
    [setInspectorOpen],
  );

  return {
    logos,
    lineage,
    agentNodes,
    descendantRefreshSignal,
    resolveSessionTitle,
    sandboxFileRequest,
    agentSettingsRequest,
    openAgentSettings,
    openUsageLimit,
    openSandboxFile,
  };
}

/**
 * The resizable Workspace dock: chat on the left, a collapsible/maximizable dock
 * on the right with the capability-gated sandbox surfaces (Files |
 * Terminal | Desktop) + Debug. Replaces the old fixed 390px aside.
 */
type SessionDockProps = {
  workspaceId: string;
  sessionId: string;
  session: Session | null;
  events: SessionEvent[];
  /** The chat's history has loaded (or failed to) once; the dock's own reads start then. */
  historyReady: boolean;
  connectionState: ReturnType<typeof useSessionEvents>["connectionState"];
  primary: React.ReactNode;
  onReloadSession: () => Promise<void>;
  dockCollapsed: boolean;
  onDockCollapsedChange: (collapsed: boolean) => void;
  onOpenNavigation: () => void;
  openFileRequest?:
    | {
        path: string;
        line?: number | null | undefined;
        requestId: number;
      }
    | null
    | undefined;
  /** Open the Settings tab at Agent learning or Usage limit. A new requestId reopens it. */
  openAgentSettingsRequest?:
    | { requestId: number; target: "learning" | "usage-limit" }
    | null
    | undefined;
};

/** Both route branches render the dock under this key so it never remounts. */
export const SESSION_DOCK_KEY = "session-dock";

/** The chat with the session panel beside it, or the chat alone when the surface has no panel. */
export function SessionDock(props: SessionDockProps) {
  if (!useSessionUiFeature("dock")) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{props.primary}</div>
    );
  }
  return <SessionDockPanel {...props} />;
}

function SessionDockPanel(props: SessionDockProps) {
  const context = useAppContext();
  // One request sequence for every tab the host opens (an artifact, the Agent
  // tab): the dock ignores a requestId it has already handled.
  const tabRequestSeq = useRef(0);
  const [tabRequest, setTabRequest] = useState<{
    sessionId: string;
    tab: string;
    requestId: number;
    expand?: boolean;
  } | null>(null);
  const agentSettingsRequestId = props.openAgentSettingsRequest?.requestId ?? null;
  const agentSettingsTarget = props.openAgentSettingsRequest?.target ?? "learning";
  const [agentLearningFocus, setAgentLearningFocus] = useState(0);
  const [usageLimitFocus, setUsageLimitFocus] = useState(0);
  const [inspectContextRequest, setInspectContextRequest] = useState<{
    sessionId: string;
    count: number;
  } | null>(null);
  // The dock stays mounted from chat to chat, so each request opens it once:
  // coming back to its chat must not reopen a panel the person has closed.
  const openedAgentSettingsRequest = useRef<number | null>(null);
  const openedArtifactRequest = useRef<number | null>(null);
  useEffect(() => {
    if (
      agentSettingsRequestId === null ||
      openedAgentSettingsRequest.current === agentSettingsRequestId
    )
      return;
    openedAgentSettingsRequest.current = agentSettingsRequestId;
    setTabRequest({
      sessionId: props.sessionId,
      tab: "agent",
      requestId: ++tabRequestSeq.current,
    });
    if (agentSettingsTarget === "usage-limit") setUsageLimitFocus((value) => value + 1);
    else setAgentLearningFocus((value) => value + 1);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the target travels with its request
  }, [agentSettingsRequestId, props.sessionId]);
  const goalPausedAtLimit = useMemo(() => goalPausedAtUsageLimit(props.events), [props.events]);
  const currentTabRequest = tabRequest?.sessionId === props.sessionId ? tabRequest : null;
  // The calm workbench's panel: one tool at a time, from a list. Its tools have
  // no number keys: ⌥⌘1 – ⌥⌘9 switch accounts in the desktop app.
  const workbench = useSessionUiFeature("workbench");
  const dockLayoutStorageId = sessionDockLayoutStorageId(
    context.accessContext.subjectId,
    props.sessionId,
  );
  const dockNavigation = useMemo(
    () => readSessionDockNavigation(dockLayoutStorageId),
    [dockLayoutStorageId],
  );
  const rememberArtifact = useCallback(
    (artifactId: string | null) => updateSessionDockNavigation(dockLayoutStorageId, { artifactId }),
    [dockLayoutStorageId],
  );
  // The workbench (Changes | Files | Terminal | Desktop + machine chip) lives in
  // the package now; the app injects durable artifacts and Debug around it.
  // Heavy editor/runtime code stays lazy until the user opens the tab.
  // The first artifact and link reads start once the history has loaded; after
  // that only newer events re-read them, never older history arriving later.
  const historyBaseline = useSessionHistoryBaseline(
    props.sessionId,
    props.events,
    props.historyReady,
  );
  // Tool output may have published a file or Site, here or in a sub-session;
  // the end of a turn settles everything. Either re-reads the chat's artifacts.
  const artifactRefreshSequence = useMemo(
    () => latestSequenceAfter(props.events, historyBaseline, isArtifactRefreshEvent),
    [props.events, historyBaseline],
  );
  // Let the Artifacts page show its cached rows on the next visit but refetch them.
  useEffect(() => {
    if (artifactRefreshSequence) expireArtifactCatalog(context.client, props.workspaceId);
  }, [artifactRefreshSequence, context.client, props.workspaceId]);
  const artifactState = useSessionEditableArtifactSummaries({
    workspaceId: props.workspaceId,
    sessionId: props.sessionId,
    refreshSequence: artifactRefreshSequence,
  });
  const expireAfterArtifactMutation = useArtifactCatalogMutationInvalidation(
    context.client,
    props.workspaceId,
    expireArtifactCatalog,
  );
  const [artifactRequest, setArtifactRequest] = useState<{
    sessionId: string;
    artifactId: string;
    artifactKind?: SessionEditableArtifactSummary["modality"] | undefined;
    requestId: number;
    tab: string;
  } | null>(null);
  const currentArtifactRequest =
    artifactRequest?.sessionId === props.sessionId ? artifactRequest : null;
  const artifactTabRequestId = currentArtifactRequest?.requestId ?? null;
  useEffect(() => {
    if (artifactTabRequestId === null || openedArtifactRequest.current === artifactTabRequestId)
      return;
    openedArtifactRequest.current = artifactTabRequestId;
    setTabRequest({
      sessionId: props.sessionId,
      tab: "artifacts",
      requestId: ++tabRequestSeq.current,
    });
  }, [artifactTabRequestId, props.sessionId]);
  // The artifacts view is mounted anew for each visit to a chat, and within one
  // when the panel becomes an overlay. It then starts from the last selection: a
  // link it has followed is not passed again.
  const [followedArtifactRequest, setFollowedArtifactRequest] = useState<number | null>(null);
  const [selectedArtifact, setSelectedArtifact] = useState<{
    sessionId: string;
    artifactId: string | null;
  } | null>(null);
  const selectArtifact = useCallback(
    (artifactId: string | null) => {
      // Another chat's own picks leave the followed link alone.
      if (artifactTabRequestId !== null) setFollowedArtifactRequest(artifactTabRequestId);
      // The view repeats what it shows, an empty list on every draw of the dock:
      // only a change may draw the dock again.
      setSelectedArtifact((previous) =>
        previous?.sessionId === props.sessionId && previous.artifactId === artifactId
          ? previous
          : { sessionId: props.sessionId, artifactId },
      );
      rememberArtifact(artifactId);
    },
    [artifactTabRequestId, props.sessionId, rememberArtifact],
  );
  const artifactSummaries = [...artifactState.artifacts];
  // A just-published artifact may be linked before discovery refresh completes, or
  // belong to another session in this workspace. The viewer still authorizes its read.
  if (
    currentArtifactRequest &&
    !artifactSummaries.some(
      (item) =>
        item.id === currentArtifactRequest.artifactId &&
        (!currentArtifactRequest.artifactKind ||
          item.modality === currentArtifactRequest.artifactKind ||
          (currentArtifactRequest.artifactKind === "file" && item.modality === "image")),
    )
  ) {
    artifactSummaries.push({
      id: currentArtifactRequest.artifactId,
      modality: currentArtifactRequest.artifactKind ?? "site",
      title:
        currentArtifactRequest.artifactKind === "image"
          ? "Image"
          : currentArtifactRequest.artifactKind === "file"
            ? "File"
            : "App",
    });
  }
  const linkState = useSessionLinks({
    workspaceId: props.workspaceId,
    sessionId: props.sessionId,
    events: props.events,
    historyBaseline,
  });
  const canControlSession = hasWorkspacePermission(
    context.accessContext,
    props.workspaceId,
    "sessions:control",
  );
  const linkedPullRequest = useMemo(
    () => openPullRequestFromLinks(linkState.links),
    [linkState.links],
  );
  // One request at a time: a double click must not ask twice.
  const openPullRequestPending = useRef(false);
  const openPullRequest = useCallback(() => {
    if (openPullRequestPending.current) return;
    openPullRequestPending.current = true;
    void context.client
      .sendMessage(props.workspaceId, props.sessionId, {
        text: OPEN_PULL_REQUEST_MESSAGE,
        clientEventId: crypto.randomUUID(),
      })
      .catch((failure: unknown) => toast.error(userErrorText(failure, "Try again.")))
      .finally(() => {
        openPullRequestPending.current = false;
      });
  }, [context.client, props.workspaceId, props.sessionId]);
  const sessionArchived = props.session ? sessionReadOnlyArchive(props.session) !== null : false;
  const canAskAgent = canControlSession && Boolean(props.session) && !sessionArchived;
  // The PR tab shows the chat's pull request; Linked keeps everything else
  // (issues, threads, records, other pull requests), in the dock's menu, and
  // only when there is something.
  const pullRequestLink = useMemo(
    () => pullRequestLinkFromLinks(linkState.links),
    [linkState.links],
  );
  const otherLinks = useMemo(
    () => ({
      ...linkState,
      links: linkState.links.filter((link) => link.id !== pullRequestLink?.id),
    }),
    [linkState, pullRequestLink],
  );
  const mergePullRequest = useCallback(
    async (url: string) => {
      try {
        await context.client.sendMessage(props.workspaceId, props.sessionId, {
          text: mergePullRequestMessage(url),
          clientEventId: crypto.randomUUID(),
        });
      } catch (failure) {
        toast.error(userErrorText(failure, "Try again."));
        throw failure;
      }
    },
    [context.client, props.workspaceId, props.sessionId],
  );
  // A chat that already has a pull request opens on it the first time.
  const pullRequestTabOpened = useRef<string | null>(null);
  useEffect(() => {
    if (!pullRequestLink || pullRequestTabOpened.current === props.sessionId) return;
    pullRequestTabOpened.current = props.sessionId;
    // The person's latest tab choice wins, read now rather than at mount.
    if (readSessionDockNavigation(dockLayoutStorageId).activeTab) return;
    setTabRequest({
      sessionId: props.sessionId,
      tab: PULL_REQUEST_TAB,
      requestId: ++tabRequestSeq.current,
      // Select it, but don't open a closed panel in the middle of reading.
      expand: false,
    });
  }, [pullRequestLink, props.sessionId, dockLayoutStorageId]);
  // Something new in a closed panel (the first change, a pull request or the
  // first artifact) puts a small dot on the header toggle until it's opened.
  const hasChanges = useMemo(
    () => initialWorkspaceTab(props.events) === WORKBENCH_TAB_CHANGES,
    [props.events],
  );
  const contentBits =
    (hasChanges ? 1 : 0) | (pullRequestLink ? 2 : 0) | (artifactSummaries.length > 0 ? 4 : 0);
  // Links and artifacts load after the chat opens; what they bring then isn't new.
  const contentLoaded = linkState.status !== "loading" && artifactState.status !== "loading";
  const seenContent = useRef<{ sessionId: string; bits: number } | null>(null);
  const setInspectorHint = context.setInspectorHint;
  useEffect(() => {
    if (!setInspectorHint) return;
    const seen = seenContent.current;
    if (!seen || seen.sessionId !== props.sessionId || !props.dockCollapsed || !contentLoaded) {
      seenContent.current = { sessionId: props.sessionId, bits: contentBits };
      setInspectorHint(false);
      return;
    }
    if ((contentBits & ~seen.bits) !== 0) setInspectorHint(true);
  }, [contentBits, contentLoaded, props.dockCollapsed, props.sessionId, setInspectorHint]);
  useEffect(() => () => setInspectorHint?.(false), [setInspectorHint]);
  const pullRequestNumberLabel = pullRequestLink ? pullRequestNumber(pullRequestLink) : null;
  const leadingTabs: WorkspaceTab[] = pullRequestLink
    ? [
        {
          id: PULL_REQUEST_TAB,
          label: pullRequestNumberLabel ? `PR #${pullRequestNumberLabel}` : "PR",
          icon: <GitPullRequestIcon />,
          content: (
            <SessionPullRequestPanel
              // A different chat or pull request starts fresh (view, Merge).
              key={`${props.sessionId}:${pullRequestLink.id}`}
              workspaceId={props.workspaceId}
              sessionId={props.sessionId}
              link={pullRequestLink}
              {...(canAskAgent ? { onMerge: () => mergePullRequest(pullRequestLink.url) } : {})}
              {...(canControlSession && !sessionArchived
                ? { onRemove: () => void linkState.remove(pullRequestLink.id) }
                : {})}
            />
          ),
        },
      ]
    : [];
  const trailingTabs: WorkspaceTab[] = [];
  if (otherLinks.links.length > 0) {
    trailingTabs.push({
      id: "linked",
      label: "Linked",
      icon: <LinkIcon />,
      optional: true,
      content: (
        <SessionLinkedPanel
          state={otherLinks}
          canEdit={canControlSession && !sessionArchived}
          connectHref={(connect) =>
            connect.capabilityId
              ? `/workspaces/${encodeURIComponent(props.workspaceId)}/plugins?suggested_capability=${encodeURIComponent(connect.capabilityId)}`
              : `/workspaces/${encodeURIComponent(props.workspaceId)}/plugins`
          }
        />
      ),
    });
  }
  trailingTabs.push({
    id: "artifacts",
    label: "Artifacts",
    icon: <PanelsTopLeftIcon />,
    // On the strip once the chat has artifacts; until then, in the "+" menu.
    ...(artifactSummaries.length === 0 ? { optional: true, inMenu: true } : {}),
    content: (
      <LazyPart fallback={<LoadingPanel label="Opening artifact" />}>
        <LazySessionEditableArtifactsWorkspace
          key={props.sessionId}
          workspaceId={props.workspaceId}
          sessionId={props.sessionId}
          artifacts={artifactSummaries}
          status={artifactState.status}
          onRetry={artifactState.retry}
          initialSelectedArtifactId={
            selectedArtifact?.sessionId === props.sessionId
              ? selectedArtifact.artifactId
              : dockNavigation.artifactId
          }
          openArtifactRequest={
            followedArtifactRequest === artifactTabRequestId ? null : currentArtifactRequest
          }
          onSelectedArtifactIdChange={selectArtifact}
          onPin={
            hasWorkspacePermission(context.accessContext, props.workspaceId, "artifacts:publish")
              ? async (item, pinned) => {
                  await updatePin(context.client, props.workspaceId, item, pinned);
                  artifactState.applyPin(item.kind, item.id, pinned);
                  expireAfterArtifactMutation();
                  artifactState.retry();
                }
              : undefined
          }
        />
      </LazyPart>
    ),
  });
  if (props.session && workbench) {
    const openTab = (tab: string) =>
      setTabRequest({ sessionId: props.sessionId, tab, requestId: ++tabRequestSeq.current });
    trailingTabs.push({
      id: "details",
      label: "Details",
      icon: <InfoIcon />,
      optional: true,
      inMenu: true,
      content: (
        <LazyPart fallback={<LoadingPanel label="Opening details" />}>
          <LazyChatDetailsPanel
            key={props.session.id}
            session={props.session}
            events={props.events}
            onOpenSettings={() => openTab("agent")}
            onInspectContext={() => {
              setInspectContextRequest((value) => ({
                sessionId: props.sessionId,
                count: (value?.count ?? 0) + 1,
              }));
              openTab("debug");
            }}
          />
        </LazyPart>
      ),
    });
  }
  if (props.session) {
    trailingTabs.push({
      id: "agent",
      label: "Settings",
      icon: <SettingsIcon />,
      optional: true,
      // Rarely needed: kept in "+" even when the strip has room.
      inMenu: true,
      content: (
        <LazyPart fallback={<LoadingPanel label="Opening settings" />}>
          <LazyAgentConfigurationPanel
            key={props.session.id}
            session={props.session}
            lastChange={lastAgentChange(props.events)}
            onReloadSession={props.onReloadSession}
            learningFocusRequest={agentLearningFocus}
            usageLimitFocusRequest={usageLimitFocus}
            goalPausedAtUsageLimit={goalPausedAtLimit}
          />
        </LazyPart>
      ),
    });
  }
  if (props.session) {
    trailingTabs.push({
      id: "debug",
      label: "Debug",
      icon: <BugIcon />,
      optional: true,
      inMenu: true,
      content: (
        <LazyPart fallback={<LoadingPanel label="Opening debug inspector" />}>
          <LazySessionInspector
            session={props.session}
            events={props.events}
            connectionState={props.connectionState}
            onReloadSession={props.onReloadSession}
            contextRequest={
              inspectContextRequest?.sessionId === props.sessionId
                ? inspectContextRequest.count
                : undefined
            }
          />
        </LazyPart>
      ),
    });
  }

  return (
    <SessionWorkspace
      workspaceId={props.workspaceId}
      sessionId={props.sessionId}
      preferenceOwnerId={context.accessContext.subjectId}
      events={props.events}
      primary={
        <ArtifactLinkBoundary
          workspaceId={props.workspaceId}
          onOpen={(target) => {
            // Editable artifacts require their discovered modality; unlisted editor
            // links retain the normal full-page destination.
            if (
              target.editable &&
              !artifactSummaries.some(
                (item) => item.id === target.id && isEditableArtifactKind(item.modality),
              )
            )
              return false;
            setArtifactRequest((previous) => ({
              sessionId: props.sessionId,
              artifactId: target.id,
              artifactKind:
                target.kind === "file"
                  ? (artifactSummaries.find(
                      (item) =>
                        item.id === target.id &&
                        (item.modality === "file" || item.modality === "image"),
                    )?.modality ?? "file")
                  : target.editable
                    ? artifactSummaries.find(
                        (item) => item.id === target.id && isEditableArtifactKind(item.modality),
                      )?.modality
                    : "site",
              requestId: (previous?.requestId ?? 0) + 1,
              tab: "artifacts",
            }));
            return true;
          }}
        >
          {props.primary}
        </ArtifactLinkBoundary>
      }
      openTabRequest={currentTabRequest}
      {...(workbench ? { launcher: true } : {})}
      leadingTabs={leadingTabs}
      trailingTabs={trailingTabs}
      pullRequest={linkedPullRequest}
      {...(canAskAgent ? { onOpenPullRequest: openPullRequest } : {})}
      collapsed={props.dockCollapsed}
      onCollapsedChange={props.onDockCollapsedChange}
      {...(props.openFileRequest ? { openFileRequest: props.openFileRequest } : {})}
      mobileLeadingControl={
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Open navigation"
          onClick={props.onOpenNavigation}
          className="size-11"
        >
          <MenuIcon className="size-4" />
        </Button>
      }
    />
  );
}
