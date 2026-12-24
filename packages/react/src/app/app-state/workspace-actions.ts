import type { UpdateSessionRequest } from "@opengeni/sdk";
import { OpenGeniApiError } from "@opengeni/sdk/browser";
import { useCallback } from "react";
import { claimHumanInputDraftOwner } from "../../human-input-draft-store";
import { userErrorText } from "../../ui/api-error";
import type { AnalyticsEventName, AnalyticsProperties } from "../lib/analytics-types";
import {
  applySessionPinProjection,
  notifySessionPinChanged,
  reconcileFailedSessionPin,
} from "../lib/session-pins";
import { toast } from "../lib/toast";
import { deleteWorkspaceWithReconciliation } from "../lib/workspace-deletion";
import {
  ownsTransitionInvocation,
  runCurrentTransitionInvocation,
} from "../lib/workspace-transition";
import {
  workspaceCreated,
  workspaceInferenceChanged,
  workspaceRemoved,
  workspaceUpdated,
} from "../lib/workspaces";
import type {
  CreateWorkspaceRequest,
  Session,
  UpdateWorkspaceSettingsRequest,
  Workspace,
} from "../types";
import type { AppAuth } from "./auth";
import type { AppStateFields } from "./fields";
import type { WorkspaceReset } from "./workspace-reset";

/** Changing workspaces and the chats in them. */
export function useWorkspaceActions({
  fields,
  auth,
  reset,
  captureProductEvent,
}: {
  fields: AppStateFields;
  auth: AppAuth;
  reset: WorkspaceReset;
  captureProductEvent: (
    name: AnalyticsEventName,
    properties?: AnalyticsProperties | undefined,
  ) => void;
}) {
  const { session, setAccessContext, workspaces, changeWorkspaces, workspaceTransitionIdentity } =
    fields;
  const { client, setSession } = auth;
  const { captureWorkspaceInvocation, ownsWorkspaceInvocation } = reset;

  // Workspace create/rename keep the cached `workspaces` list and the access
  // context (the create grants the caller an owner grant) in sync.
  async function createWorkspace(request: CreateWorkspaceRequest): Promise<Workspace | null> {
    const acceptedTransition = workspaceTransitionIdentity.current;
    const ownsInvocation = () =>
      ownsTransitionInvocation(workspaceTransitionIdentity.current, acceptedTransition);
    let created: Workspace;
    try {
      const creation = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () => await client.createWorkspace(request),
      });
      if (creation.status === "stale") return null;
      created = creation.value;
    } catch (error) {
      toast.error("Failed to create workspace", {
        description: userErrorText(error),
      });
      return null;
    }
    changeWorkspaces(workspaceCreated(created));
    captureProductEvent("workspace_created", {
      $insert_id: `workspace_created:${created.id}`,
      account_id: created.accountId,
      workspace_id: created.id,
    });
    // Refresh grants so the new workspace's owner permissions apply at once;
    // the workspace itself is already usable if this refresh fails — surface a
    // soft warning so a stale permission set doesn't fail silently.
    try {
      const accessRefresh = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () => await client.getAccessContext(),
      });
      if (accessRefresh.status === "stale") return null;
      claimHumanInputDraftOwner(accessRefresh.value.subjectId);
      setAccessContext(accessRefresh.value);
    } catch {
      toast.warning("Permissions may be out of date", {
        description: "Reload if something looks off.",
      });
    }
    return created;
  }

  async function renameWorkspace(workspaceId: string, name: string): Promise<Workspace | null> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return null;
    try {
      const update = await runCurrentTransitionInvocation({
        isCurrent: () => ownsWorkspaceInvocation(workspaceId, acceptedTransition),
        request: async () => await client.updateWorkspace(workspaceId, { name }),
      });
      if (update.status === "stale") return null;
      changeWorkspaces(workspaceUpdated(update.value));
      return update.value;
    } catch (error) {
      toast.error("Failed to rename workspace", {
        description: userErrorText(error),
      });
      return null;
    }
  }

  async function setWorkspaceInferenceControl(
    workspaceId: string,
    action: "pause" | "resume",
  ): Promise<boolean> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return false;
    const current = workspaces.find((workspace) => workspace.id === workspaceId);
    const update = await runCurrentTransitionInvocation({
      isCurrent: () => ownsWorkspaceInvocation(workspaceId, acceptedTransition),
      request: async () =>
        await client.setWorkspaceInferenceState(workspaceId, {
          action,
          clientEventId: crypto.randomUUID(),
          ...(current ? { expectedRevision: current.inferenceControl.revision } : {}),
        }),
    });
    if (update.status === "stale") return false;
    const response = update.value;
    changeWorkspaces(
      workspaceInferenceChanged(workspaceId, {
        state: response.state,
        revision: response.revision,
        reason: null,
        changedBy: null,
        changedAt: new Date().toISOString(),
      }),
    );
    return true;
  }

  const refreshWorkspace = useCallback(
    async (workspaceId: string): Promise<void> => {
      const acceptedTransition = captureWorkspaceInvocation(workspaceId);
      if (!acceptedTransition) return;
      const refresh = await runCurrentTransitionInvocation({
        isCurrent: () => ownsWorkspaceInvocation(workspaceId, acceptedTransition),
        request: async () => await client.getWorkspace(workspaceId),
      });
      if (refresh.status === "stale") return;
      changeWorkspaces(workspaceUpdated(refresh.value));
    },
    [captureWorkspaceInvocation, changeWorkspaces, client, ownsWorkspaceInvocation],
  );

  // Settings PATCH deep-merges server-side; upsert the returned workspace so the
  // cached list (and any settings-derived UI, e.g. the Documents memory pane)
  // reflects the change without a reload.
  async function updateWorkspaceSettings(
    workspaceId: string,
    settings: UpdateWorkspaceSettingsRequest,
  ): Promise<Workspace | null> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return null;
    try {
      const update = await runCurrentTransitionInvocation({
        isCurrent: () => ownsWorkspaceInvocation(workspaceId, acceptedTransition),
        request: async () => await client.updateWorkspaceSettings(workspaceId, settings),
      });
      if (update.status === "stale") return null;
      changeWorkspaces(workspaceUpdated(update.value));
      return update.value;
    } catch (error) {
      toast.error("Failed to update workspace settings", {
        description: userErrorText(error),
      });
      return null;
    }
  }

  async function setWorkspaceDefaultRig(
    workspaceId: string,
    rigId: string | null,
  ): Promise<Workspace | null> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return null;
    try {
      const update = await runCurrentTransitionInvocation({
        isCurrent: () => ownsWorkspaceInvocation(workspaceId, acceptedTransition),
        request: async () =>
          await client.setWorkspaceDefaultRig(workspaceId, {
            rigId,
          }),
      });
      if (update.status === "stale") return null;
      changeWorkspaces(workspaceUpdated(update.value));
      return update.value;
    } catch (error) {
      toast.error("Failed to update the workspace default sandbox environment", {
        description: userErrorText(error),
      });
      return null;
    }
  }

  // Manual session rename: writes a permanent (source='user') title via the
  // PATCH route, then patches the open session in-place so the header reflects
  // it at once. The rail list (its own polled hook) and any cross-client view
  // pick the change up via the session.title_set SSE event / next poll.
  async function updateSessionTitle(
    workspaceId: string,
    sessionId: string,
    title: string,
  ): Promise<Session | null> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return null;
    try {
      const update = await runCurrentTransitionInvocation({
        isCurrent: () => ownsWorkspaceInvocation(workspaceId, acceptedTransition),
        request: async () =>
          await client.updateSession(workspaceId, sessionId, {
            title,
          }),
      });
      if (update.status === "stale") return null;
      const updated = update.value;
      setSession((current) =>
        current && current.id === updated.id
          ? {
              ...current,
              title: updated.title,
              titleSource: updated.titleSource,
            }
          : current,
      );
      return updated;
    } catch (error) {
      toast.error("Failed to rename session", {
        description: userErrorText(error),
      });
      return null;
    }
  }

  // Name, description and avatar from the profile dialog: one PATCH as the
  // person, then the open session shows it at once (the rail and other
  // clients follow through session.title_set / session.profile_set).
  async function updateSessionProfile(
    workspaceId: string,
    sessionId: string,
    change: UpdateSessionRequest,
  ): Promise<Session | null> {
    // Failures reach the dialog, which shows them inside the form.
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return null;
    const update = await runCurrentTransitionInvocation({
      isCurrent: () => ownsWorkspaceInvocation(workspaceId, acceptedTransition),
      request: async () => await client.updateSession(workspaceId, sessionId, change),
    });
    if (update.status === "stale") return null;
    const updated = update.value;
    setSession((current) =>
      current && current.id === updated.id
        ? {
            ...current,
            title: updated.title,
            titleSource: updated.titleSource,
            description: updated.description ?? null,
            avatar: updated.avatar ?? null,
          }
        : current,
    );
    return updated;
  }

  // Personal session pinning never changes shared session activity. Keep the
  // header immediate on this device, use its known revision when available, and
  // restore the authoritative prior state if the request (including a stale-tab
  // 409) fails. The rail owns its own corresponding optimistic list projection.
  async function updateSessionPin(
    workspaceId: string,
    sessionId: string,
    pinned: boolean,
    expectedVersion?: number,
  ): Promise<Session | null> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return null;
    const ownsInvocation = () => ownsWorkspaceInvocation(workspaceId, acceptedTransition);
    const before = session;
    const optimisticVersion = (expectedVersion ?? before?.pinVersion ?? 0) + 1;
    const optimistic: Session | null =
      before && before.id === sessionId
        ? {
            ...before,
            pinned,
            pinnedAt: pinned ? new Date().toISOString() : null,
            pinVersion: optimisticVersion,
          }
        : null;
    if (optimistic) {
      setSession(optimistic);
    }
    try {
      const update = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () =>
          await client.updateSessionPin(workspaceId, sessionId, {
            pinned,
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          }),
      });
      if (update.status === "stale") return null;
      const updated = update.value;
      // The mutation can race a newer page poll/other-device write, and its
      // full Session projection can lag lifecycle/SSE fields. Merge only the
      // monotonic personal pin fields rather than replacing the open session.
      setSession((current) => applySessionPinProjection(current, updated));
      notifySessionPinChanged(workspaceId, sessionId);
      return updated;
    } catch (error) {
      // Re-read on every failure, not only OCC conflicts. A transport failure
      // may have happened after the server committed; blindly restoring
      // `before` would temporarily lie and could overwrite a newer device.
      const reconciliation = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () =>
          await client.getSession(workspaceId, sessionId, { fresh: true }).catch(() => null),
      });
      if (reconciliation.status === "stale") return null;
      const authoritative = reconciliation.value;
      if (authoritative) {
        setSession((current) => reconcileFailedSessionPin(current, optimistic, authoritative));
        notifySessionPinChanged(workspaceId, sessionId);
        // A lost response after commit is a successful desired-state mutation,
        // not a failed pin. Returning the point-read result keeps the UI
        // announcement honest while preserving the same idempotent retry path.
        if (Boolean(authoritative.pinned) === pinned) {
          return authoritative;
        }
      } else if (optimistic) {
        // If reconciliation is also unavailable (for example while offline),
        // roll back only the exact optimistic projection this call installed.
        // Any intervening poll/device response remains untouched.
        setSession((current) =>
          current?.id === sessionId &&
          Boolean(current.pinned) === Boolean(optimistic.pinned) &&
          (current.pinnedAt ?? null) === (optimistic.pinnedAt ?? null) &&
          (current.pinVersion ?? 0) === (optimistic.pinVersion ?? 0)
            ? before
            : current,
        );
      }
      toast.error(
        error instanceof OpenGeniApiError && error.status === 409
          ? "Session pin changed elsewhere"
          : `Couldn't ${pinned ? "pin" : "unpin"} session`,
        {
          description: userErrorText(error),
        },
      );
      return null;
    }
  }

  // Delete drops the workspace from the cached list and refreshes grants (the
  // owner grant for the deleted workspace is gone). The caller navigates away.
  async function deleteWorkspace(workspaceId: string): Promise<boolean> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return false;
    const ownsInvocation = () => ownsWorkspaceInvocation(workspaceId, acceptedTransition);
    try {
      const deletion = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () =>
          await deleteWorkspaceWithReconciliation({
            deleteWorkspace: async () => await client.deleteWorkspace(workspaceId),
            readWorkspace: async () => await client.getWorkspace(workspaceId),
          }),
      });
      if (deletion.status === "stale") return false;
    } catch (error) {
      toast.error("Failed to delete workspace", {
        description: userErrorText(error),
      });
      return false;
    }
    changeWorkspaces(workspaceRemoved(workspaceId));
    try {
      const accessRefresh = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () => await client.getAccessContext(),
      });
      if (accessRefresh.status === "stale") return false;
      claimHumanInputDraftOwner(accessRefresh.value.subjectId);
      setAccessContext(accessRefresh.value);
    } catch {
      toast.warning("Permissions may be out of date", {
        description: "Reload if something looks off.",
      });
    }
    return true;
  }

  return {
    createWorkspace,
    renameWorkspace,
    setWorkspaceInferenceControl,
    refreshWorkspace,
    updateWorkspaceSettings,
    setWorkspaceDefaultRig,
    updateSessionTitle,
    updateSessionProfile,
    updateSessionPin,
    deleteWorkspace,
  };
}
