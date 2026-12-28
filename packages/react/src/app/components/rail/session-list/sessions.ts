import { useEffect, useLayoutEffect, useMemo } from "react";
import type { AppContextValue } from "../../../app-context";
import {
  type SessionAttentionProjection,
  applySessionAttentionProjections,
  latestSessionAttentionProjection,
} from "../../../lib/session-attention";
import { authoritativeSessionBranchChannels } from "../../../lib/session-branch-cache";
import { applySessionChannelMove } from "../../../lib/session-channel-move";
import type { RailSession as Session } from "../../../lib/session-list-entry";
import {
  projectSessionArchiveMembership,
  reconcileRetainedSessionContinuationChannel,
} from "../../../lib/session-pagination";
import { applySessionPinProjection, applySessionRailProjection } from "../../../lib/session-pins";
import { mergeSessionForRail } from "../../../lib/sessions-group";
import type { RailContextValue } from "../rail-context";
import type { RailBrowsing } from "./browsing";
import type { GroupWindows } from "./group-windows";
import type { RailOverrides } from "./overrides";
import type { RailPages } from "./pages";

/** One list of chats from every page and change, with the newest state of each. */
export function useRailSessions({
  browsing,
  pages,
  windows,
  overrides,
  rail,
  context,
  activeSessionId,
  documentForeground,
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  windows: GroupWindows;
  overrides: RailOverrides;
  rail: RailContextValue;
  context: AppContextValue;
  activeSessionId: string | null;
  documentForeground: boolean;
}): { channelAuthoritySessions: Session[]; serverSessions: Session[]; allSessions: Session[] } {
  const { browseStatus, hierarchyMode } = browsing;
  const {
    sessions,
    rootReadRevision,
    rootReadGeneration,
    globalPinned,
    globalPinsReadGeneration,
    pinned,
  } = pages;
  const {
    pageGeneration,
    setGroupContinuations,
    archiveMembershipEvidence,
    archiveReadEvidence,
    extraSessions,
    authoritativeExtraSessionEvidence,
  } = windows;
  const {
    childPages,
    pinOverrides,
    channelMoveOverrides,
    acceptedChannelReadRevision,
    attentionOverrides,
    rootChannelProjectionOwner,
    continuationChannelProjectionOwner,
    branchChannelProjectionOwner,
    pinsChannelProjectionOwner,
    lineageChannelProjectionOwner,
    moveChannelProjectionOwner,
    activeLineage,
    lineageChannelAuthoritySessions,
    loadedChildren,
  } = overrides;

  const loadedChildChannelEvidence = useMemo(
    () => [...childPages.values()].flatMap(authoritativeSessionBranchChannels),
    [childPages],
  );
  const pinnedChannelReadGeneration = hierarchyMode ? globalPinsReadGeneration : rootReadGeneration;
  const currentListChannelEvidence = useMemo(() => {
    void acceptedChannelReadRevision;
    const evidence = new Map<string, readonly [session: Session, readGeneration: number]>();
    const add = (candidates: readonly Session[], readGeneration: number) => {
      for (const session of candidates) {
        const current = evidence.get(session.id);
        if (!current || readGeneration >= current[1]) {
          evidence.set(session.id, [session, readGeneration]);
        }
      }
    };
    for (const [session, readGeneration] of authoritativeExtraSessionEvidence) {
      add([session], readGeneration);
    }
    add(sessions, rootReadGeneration);
    add(pinned, pinnedChannelReadGeneration);
    for (const [session, readGeneration] of loadedChildChannelEvidence) {
      add([session], readGeneration);
    }
    return evidence;
  }, [
    acceptedChannelReadRevision,
    authoritativeExtraSessionEvidence,
    loadedChildChannelEvidence,
    pinned,
    pinnedChannelReadGeneration,
    rootReadGeneration,
    sessions,
  ]);
  const listedSessions = useMemo(() => {
    const source = new Map<string, Session>();
    for (const session of [...extraSessions, ...sessions, ...loadedChildren, ...pinned]) {
      const current = source.get(session.id);
      source.set(session.id, current ? mergeSessionForRail(current, session) : session);
    }
    return [...source.values()].map((session) => {
      const evidence = currentListChannelEvidence.get(session.id);
      const projected =
        evidence && (session.channelId ?? null) !== (evidence[0].channelId ?? null)
          ? { ...session, channelId: evidence[0].channelId ?? null }
          : session;
      return context.sessionChannelProjectionAuthority.project(projected, evidence?.[1] ?? 0);
    });
  }, [
    context.sessionChannelProjectionAuthority,
    currentListChannelEvidence,
    extraSessions,
    loadedChildren,
    pinned,
    sessions,
  ]);
  const rootChannelAuthoritySessions = useMemo(() => sessions, [sessions]);
  const channelAuthoritySessions = useMemo(() => {
    return [...currentListChannelEvidence.values()].map(([session, readGeneration]) =>
      context.sessionChannelProjectionAuthority.project(session, readGeneration),
    );
  }, [context.sessionChannelProjectionAuthority, currentListChannelEvidence]);
  const channelAuthorityById = useMemo(
    () => new Map(channelAuthoritySessions.map((session) => [session.id, session])),
    [channelAuthoritySessions],
  );
  useEffect(() => {
    setGroupContinuations((current) => {
      let changed = false;
      const next = new Map(current);
      for (const [key, continuation] of current) {
        const reconciled = reconcileRetainedSessionContinuationChannel(
          continuation,
          pageGeneration,
          rootReadRevision,
          context.session,
          rootReadGeneration,
        );
        if (reconciled !== continuation) {
          next.set(key, reconciled);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [
    context.session,
    pageGeneration,
    rootReadGeneration,
    rootReadRevision,
    setGroupContinuations,
  ]);
  useLayoutEffect(() => {
    const owner = rootChannelProjectionOwner.current;
    context.sessionChannelProjectionAuthority.replace(
      owner,
      rootChannelAuthoritySessions,
      0,
      rootReadGeneration,
    );
    return () => context.sessionChannelProjectionAuthority.clear(owner);
  }, [
    context.sessionChannelProjectionAuthority,
    rootChannelAuthoritySessions,
    rootReadGeneration,
    rootChannelProjectionOwner,
  ]);
  useLayoutEffect(() => {
    const owner = continuationChannelProjectionOwner.current;
    context.sessionChannelProjectionAuthority.replaceOwner(
      owner,
      authoritativeExtraSessionEvidence,
    );
    return () => context.sessionChannelProjectionAuthority.clear(owner);
  }, [
    authoritativeExtraSessionEvidence,
    context.sessionChannelProjectionAuthority,
    continuationChannelProjectionOwner,
  ]);
  useLayoutEffect(() => {
    const owner = branchChannelProjectionOwner.current;
    context.sessionChannelProjectionAuthority.replaceOwner(owner, loadedChildChannelEvidence);
    return () => context.sessionChannelProjectionAuthority.clear(owner);
  }, [
    context.sessionChannelProjectionAuthority,
    loadedChildChannelEvidence,
    branchChannelProjectionOwner,
  ]);
  useLayoutEffect(() => {
    const owner = pinsChannelProjectionOwner.current;
    context.sessionChannelProjectionAuthority.replace(
      owner,
      hierarchyMode ? globalPinned : [],
      0,
      globalPinsReadGeneration,
    );
    return () => context.sessionChannelProjectionAuthority.clear(owner);
  }, [
    context.sessionChannelProjectionAuthority,
    globalPinned,
    globalPinsReadGeneration,
    hierarchyMode,
    pinsChannelProjectionOwner,
  ]);
  useLayoutEffect(() => {
    const owner = lineageChannelProjectionOwner.current;
    context.sessionChannelProjectionAuthority.replace(
      owner,
      hierarchyMode ? lineageChannelAuthoritySessions : [],
      0,
      activeLineage.readGeneration,
    );
    return () => context.sessionChannelProjectionAuthority.clear(owner);
  }, [
    activeLineage.readGeneration,
    context.sessionChannelProjectionAuthority,
    hierarchyMode,
    lineageChannelAuthoritySessions,
    lineageChannelProjectionOwner,
  ]);
  useLayoutEffect(() => {
    const owner = moveChannelProjectionOwner.current;
    context.sessionChannelProjectionAuthority.replace(
      owner,
      [...channelMoveOverrides].map(([id, override]) => ({
        id,
        workspaceId: rail.workspaceId,
        channelId: override.channelId,
      })),
      1,
    );
    return () => context.sessionChannelProjectionAuthority.clear(owner);
  }, [
    channelMoveOverrides,
    context.sessionChannelProjectionAuthority,
    rail.workspaceId,
    moveChannelProjectionOwner,
  ]);
  const serverSessions = useMemo(() => {
    const source = new Map(listedSessions.map((session) => [session.id, session]));
    // Search is intentionally flat. Normal navigation starts with real roots,
    // then adds only explicitly loaded child pages and the active session's
    // lineage. A child can therefore never become a fake root merely because
    // its parent fell outside a global recency page.
    // List/page projections own personal pin revisions and server treeStats.
    // Insert those first, with the current pinned section last so an older
    // ordinary continuation cannot overwrite a newer pin projection.
    // Route/lineage projections own lifecycle and content. Project their
    // channel through persistent authority first, then merge list-owned fields
    // rather than replacing either domain wholesale; in particular, a stale
    // route object must not resurrect a cross-device pin or project move.
    const lineageSessions = hierarchyMode
      ? [...(activeLineage.lineage?.ancestors ?? []), ...(context.session ? [context.session] : [])]
      : [];
    for (const session of lineageSessions) {
      const lineageProjected = context.sessionChannelProjectionAuthority.project(
        session,
        activeLineage.readGeneration,
      );
      const projected = source.get(session.id);
      const authoritative = channelAuthorityById.get(session.id);
      const channelOwned =
        authoritative !== undefined &&
        context.sessionChannelProjectionAuthority.owns(authoritative) &&
        (authoritative.channelId ?? null) === (projected?.channelId ?? null);
      source.set(
        session.id,
        projected
          ? applySessionRailProjection(lineageProjected, projected, { channelOwned })
          : lineageProjected,
      );
    }
    return [...source.values()];
  }, [
    activeLineage.lineage?.ancestors,
    activeLineage.readGeneration,
    channelAuthorityById,
    context.sessionChannelProjectionAuthority,
    context.session,
    hierarchyMode,
    listedSessions,
  ]);
  const allSessions = useMemo(() => {
    const source = new Map(serverSessions.map((session) => [session.id, session]));
    for (const [id, override] of pinOverrides) {
      const current = source.get(id);
      source.set(
        id,
        current
          ? (applySessionPinProjection(current, override.session) ?? current)
          : override.session,
      );
    }
    for (const [id, override] of channelMoveOverrides) {
      const current = source.get(id);
      if (current) source.set(id, applySessionChannelMove(current, override));
    }
    const archiveProjected = projectSessionArchiveMembership(
      [...source.values()],
      archiveMembershipEvidence,
      browseStatus === "all" ? "all" : browseStatus === "archived",
      rail.workspaceId,
      { flat: !hierarchyMode, ...archiveReadEvidence },
    );
    const projectedAttention = new Map(attentionOverrides);
    const active = activeSessionId
      ? archiveProjected.find((session) => session.id === activeSessionId)
      : null;
    if (documentForeground && active?.unread && active.workspaceId === rail.workspaceId) {
      const foregroundProjection: SessionAttentionProjection = {
        id: active.id,
        workspaceId: active.workspaceId,
        unread: false,
        ...(active.attentionVersion !== undefined
          ? { attentionVersion: active.attentionVersion }
          : {}),
        lastSequence: active.lastSequence,
      };
      projectedAttention.set(
        active.id,
        latestSessionAttentionProjection(projectedAttention.get(active.id), foregroundProjection),
      );
    }
    return applySessionAttentionProjections(archiveProjected, projectedAttention);
  }, [
    activeSessionId,
    archiveMembershipEvidence,
    archiveReadEvidence,
    attentionOverrides,
    hierarchyMode,
    channelMoveOverrides,
    documentForeground,
    pinOverrides,
    rail.workspaceId,
    serverSessions,
    browseStatus,
  ]);

  return { channelAuthoritySessions, serverSessions, allSessions };
}

export type RailSessions = ReturnType<typeof useRailSessions>;
