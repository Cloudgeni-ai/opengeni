import type { UpdateChannelRequest } from "@opengeni/sdk";
import { useCallback } from "react";
import type { AppContextValue } from "../../../app-context";
import { useCollapsedSessionSections } from "../../../lib/session-browse-preferences";
import {
  beginSessionChannelMove,
  commitSessionChannelMove,
  discardRejectedSessionChannelMove,
  rollbackSessionChannelMove,
} from "../../../lib/session-channel-move";
import type { SessionFocusTarget } from "../../../lib/session-focus";
import type { RailSession as Session } from "../../../lib/session-list-entry";
import { toast } from "../../../lib/toast";
import type { Channel } from "../../../types";
import type { RailBrowsing } from "./browsing";
import type { RailOverrides } from "./overrides";
import type { RailPages } from "./pages";
import type { RailTree } from "./tree";

/** Creating, changing, sharing and ordering projects. */
export function useRailProjectActions({
  browsing,
  pages,
  overrides,
  tree,
  context,
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  overrides: RailOverrides;
  tree: RailTree;
  context: AppContextValue;
}) {
  const { browsePreferenceStorageId } = browsing;
  const {
    channels,
    requestCreateChannel,
    updateProject,
    removeProject,
    reorderProjects,
    setChannelDialogOpen,
    channelNameDraft,
    setChannelNameDraft,
    channelAudienceDraft,
    setChannelAudienceDraft,
    canMakeOnlyMeProject,
    projectPendingDelete,
    projectPendingShare,
    refreshSessionPages,
  } = pages;
  const {
    setChannelMoveOverrides,
    moveRequestOwner,
    focusRestoreOperation,
    pendingSessionFocus,
    setFocusRestoreRevision,
  } = overrides;
  const { verifySessionChannelMove } = tree;

  // Sections open by default. The ones this person collapsed are remembered
  // per workspace on this device, so they stay collapsed after a reload while
  // new or newly loaded sections still open.
  const [collapsedChannelSections, setCollapsedChannelSections] =
    useCollapsedSessionSections(browsePreferenceStorageId);
  const toggleChannelSection = useCallback(
    (sectionKey: string) => {
      setCollapsedChannelSections((current) => {
        const next = new Set(current);
        if (next.has(sectionKey)) next.delete(sectionKey);
        else next.add(sectionKey);
        return next;
      });
    },
    [setCollapsedChannelSections],
  );
  const submitCreateChannel = useCallback(async () => {
    const name = channelNameDraft.trim();
    if (!name) return;
    const created = await requestCreateChannel({
      name,
      ...(canMakeOnlyMeProject ? { visibility: channelAudienceDraft } : {}),
    });
    if (created) {
      setChannelDialogOpen(false);
      setChannelNameDraft("");
      setChannelAudienceDraft("workspace");
    } else {
      toast.error("Couldn't create the project. The name may already be in use.");
    }
  }, [
    canMakeOnlyMeProject,
    channelAudienceDraft,
    channelNameDraft,
    requestCreateChannel,
    setChannelDialogOpen,
    setChannelNameDraft,
    setChannelAudienceDraft,
  ]);
  const onMoveToChannel = useCallback(
    async (
      session: Session,
      channelId: string | null,
      restoreFocusTo: SessionFocusTarget = "row",
    ) => {
      if (session.channelId === channelId) return;
      const acceptedTransition = context.captureWorkspaceInvocation(session.workspaceId);
      if (!acceptedTransition) return;
      const moveRequest = context.sessionChannelProjectionAuthority.beginMove(
        moveRequestOwner.current,
        session,
      );
      if (!moveRequest) return;
      const operation = moveRequest.operation;
      const focusOperation = ++focusRestoreOperation.current;
      pendingSessionFocus.current = {
        sessionId: session.id,
        operation: focusOperation,
        target: restoreFocusTo,
        settled: false,
      };
      setCollapsedChannelSections((current) => {
        const destinationKey = channelId ?? "default";
        if (!current.has(destinationKey)) return current;
        const next = new Set(current);
        next.delete(destinationKey);
        return next;
      });
      setChannelMoveOverrides((current) =>
        beginSessionChannelMove(current, session.id, channelId, operation),
      );
      try {
        let moved: Session | null = null;
        try {
          moved = await context.client.updateSessionChannel(session.workspaceId, session.id, {
            channelId,
          });
        } catch {
          // Preserve the existing optimistic rollback UX, while keeping the
          // raw successful response available after this component unmounts.
        }
        if (
          !context.ownsWorkspaceInvocation(session.workspaceId, acceptedTransition) ||
          !context.sessionChannelProjectionAuthority.ownsMove(moveRequestOwner.current, moveRequest)
        ) {
          return;
        }
        if (moved) {
          // The successful write response is exact evidence. Settlement
          // fences reads that started before it returned, while a completed
          // newer read requires the post-response point verification below.
          const disposition = context.sessionChannelProjectionAuthority.recordMove(
            moveRequestOwner.current,
            moveRequest,
            moved,
          );
          if (disposition === "rejected") {
            setChannelMoveOverrides((current) =>
              discardRejectedSessionChannelMove(current, session.id, operation),
            );
            return;
          }
          setChannelMoveOverrides((current) =>
            commitSessionChannelMove(current, session.id, moved.channelId ?? null, operation),
          );
          context.setSession((current) =>
            current?.id === moved.id && current.workspaceId === moved.workspaceId
              ? { ...current, channelId: moved.channelId ?? null }
              : current,
          );
          // Always start and await an exact read after the successful response
          // settles. It distinguishes the committed B from a genuinely newer
          // C; if it fails, the persistent move token and settlement fence keep
          // B visible through rail remounts and late overlapping reads.
          await verifySessionChannelMove(session.id, operation);
        } else {
          setChannelMoveOverrides((current) =>
            rollbackSessionChannelMove(current, session.id, operation),
          );
          // Rows don't carry a chat's audience, so name the likely reason here.
          const onlyMeTarget =
            channels.find((project) => project.id === channelId)?.visibility === "private";
          toast.error(
            "Couldn't move the workstream. Its previous project was restored.",
            onlyMeTarget
              ? { description: "An Only me project holds only your own Only me chats." }
              : undefined,
          );
        }
        await refreshSessionPages(null, [session.id, session.rootSessionId]);
      } finally {
        context.sessionChannelProjectionAuthority.finishMove(moveRequestOwner.current, moveRequest);
        const pending = pendingSessionFocus.current;
        if (pending?.sessionId === session.id && pending.operation === focusOperation) {
          pending.settled = true;
          setFocusRestoreRevision((current) => current + 1);
        }
      }
    },
    [
      channels,
      context,
      refreshSessionPages,
      setCollapsedChannelSections,
      verifySessionChannelMove,
      moveRequestOwner,
      focusRestoreOperation,
      pendingSessionFocus,
      setChannelMoveOverrides,
      setFocusRestoreRevision,
    ],
  );
  const saveProjectProfile = useCallback(
    async (project: Channel, change: UpdateChannelRequest): Promise<boolean> => {
      const updated = await updateProject(project.id, change);
      if (!updated) {
        toast.error(
          change.name !== undefined
            ? "Couldn't save the project. The name may already be in use."
            : "Couldn't save the project.",
        );
      }
      return updated !== null;
    },
    [updateProject],
  );
  const onToggleProjectPin = useCallback(
    async (project: Channel) => {
      const updated = await updateProject(project.id, { pinned: !project.pinned });
      if (!updated) toast.error("Couldn't update the project pin.");
    },
    [updateProject],
  );
  const onDeleteProject = useCallback(async (): Promise<boolean> => {
    if (!projectPendingDelete) return false;
    const deleted = await removeProject(projectPendingDelete.id);
    if (!deleted) {
      toast.error("Couldn't delete the project.");
      return false;
    }
    await refreshSessionPages();
    return true;
  }, [projectPendingDelete, refreshSessionPages, removeProject]);
  const onShareProject = useCallback(async (): Promise<boolean> => {
    if (!projectPendingShare) return false;
    const shared = await updateProject(projectPendingShare.id, { visibility: "workspace" });
    if (!shared) {
      toast.error(
        "Couldn't share the project. A shared project may already use this name; rename it and try again.",
      );
      return false;
    }
    return true;
  }, [projectPendingShare, updateProject]);
  const onReorderProjects = useCallback(
    async (sourceProjectId: string, targetProjectId: string) => {
      if (sourceProjectId === targetProjectId) return;
      const sourceIndex = channels.findIndex((project) => project.id === sourceProjectId);
      const sourceProject = channels[sourceIndex];
      const targetProject = channels.find((project) => project.id === targetProjectId);
      if (!sourceProject || !targetProject) return;
      if (sourceProject.pinned !== targetProject.pinned) {
        toast.error(
          "Pinned projects stay at the top. Pin or unpin it before moving it between groups.",
        );
        return;
      }
      const ordered = [...channels];
      const [moved] = ordered.splice(sourceIndex, 1);
      if (!moved) return;
      // Dropping on a project always places the dragged project immediately
      // before it, regardless of whether the source began above or below.
      ordered.splice(
        ordered.findIndex((project) => project.id === targetProjectId),
        0,
        moved,
      );
      const result = await reorderProjects(ordered.map((project) => project.id));
      if (!result) toast.error("Couldn't save the project order. Try again.");
    },
    [channels, reorderProjects],
  );

  return {
    collapsedChannelSections,
    setCollapsedChannelSections,
    toggleChannelSection,
    submitCreateChannel,
    onMoveToChannel,
    saveProjectProfile,
    onToggleProjectPin,
    onDeleteProject,
    onShareProject,
    onReorderProjects,
  };
}

export type RailProjectActions = ReturnType<typeof useRailProjectActions>;
