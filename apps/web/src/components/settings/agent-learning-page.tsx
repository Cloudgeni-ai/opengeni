import { useNavigate } from "@tanstack/react-router";

import { LearningSettings, useLearningDefaults } from "@/components/knowledge/knowledge-learning";
import { useReviewQueue } from "@/components/knowledge/knowledge-review";
import { useAppContext } from "@opengeni/react/app/app-context";
import { isPersonalWorkspace } from "@opengeni/react/app/lib/managed-self-context";
import { canManageWorkspaceSettings } from "@opengeni/react/app/lib/permissions";

/**
 * Settings > Agent learning: what agents may change on their own in this
 * workspace's shared chats, and what waits in Knowledge > Review for your OK.
 * Your private chats' modes are in Preferences.
 */
export function AgentLearningSettingsPage({ workspaceId }: { workspaceId: string }) {
  const context = useAppContext();
  const navigate = useNavigate();
  const workspace = context.workspaces.find((each) => each.id === workspaceId) ?? null;
  const personal = isPersonalWorkspace(workspace, context.managedSelfContext);
  const canManageWorkspace = canManageWorkspaceSettings(
    context.accessContext,
    workspace,
    context.managedSelfContext,
  );
  const shared = useLearningDefaults(workspaceId, "workspace");
  const queue = useReviewQueue(workspaceId, 0);

  return (
    <LearningSettings
      workspaceName={workspace?.name ?? "this workspace"}
      personal={personal}
      canManageWorkspace={canManageWorkspace}
      shared={shared}
      review={{
        count: queue.loading ? null : queue.count,
        partial: queue.partial,
        failed: queue.error !== null,
        onOpen: () =>
          void navigate({
            to: "/workspaces/$workspaceId/state",
            params: { workspaceId },
            search: { view: "review" },
          }),
      }}
      onOpenPrivateChats={() =>
        void navigate({
          to: "/workspaces/$workspaceId/settings",
          params: { workspaceId },
          search: { section: "preferences" },
        })
      }
    />
  );
}
