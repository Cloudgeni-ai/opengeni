/**
 * Settings > General > New session defaults > Agent: what agents can do when
 * someone starts a new chat or schedule in this workspace. A flush form page
 * (DESIGN.md section 8): starting point, capabilities in three groups, Save.
 * Running chats keep what they started with.
 *
 * Saved as `settings.sessionAgentDefaults`; Opengeni's own defaults (every
 * capability) are stored as no value at all. The retired workspace identity is
 * never written: standing guidance belongs in workspace instructions.
 */
import {
  resolveWorkspaceAgentDefaults,
  type AgentCapabilities,
  type WorkspaceAgentDefaults,
} from "@opengeni/contracts";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { AgentCapabilityPicker } from "@opengeni/react/app/components/agent/agent-capability-picker";
import {
  learningModesEqual,
  useLearningSettings,
  type LearningModes,
} from "@opengeni/react/app/components/agent/capability-learning";
import { InAppHelpLink } from "@opengeni/react/app/components/in-app-help-link";
import { Button } from "@opengeni/react/ui/button";
import { FieldStack } from "@opengeni/react/ui/field";
import { FlushFormPage } from "@opengeni/react/ui/flush-form-page";
import { Notice } from "@opengeni/react/ui/notice";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  agentConfigErrorText,
  capabilityAvailability,
  capabilitySummary,
  draftsEqual,
  requestFromDraft,
  workspaceAgentDefaultsDraft,
  type AgentCapabilityDraft,
} from "@opengeni/react/app/lib/agent-capabilities";
import { isPersonalWorkspace } from "@opengeni/react/app/lib/managed-self-context";

export function SessionDefaultsPage({
  workspaceId,
  canManage,
  onClose,
}: {
  workspaceId: string;
  canManage: boolean;
  onClose: () => void;
}) {
  const context = useAppContext();
  const workspace = context.workspaces.find((candidate) => candidate.id === workspaceId) ?? null;
  const availability = useMemo(
    () => capabilityAvailability(context.clientConfig.agentConfig),
    [context.clientConfig.agentConfig],
  );
  const saved = useMemo(() => {
    if (!workspace) return null;
    const defaults = resolveWorkspaceAgentDefaults(workspace.settings);
    return {
      defaults,
      draft: workspaceAgentDefaultsDraft({
        capabilities: defaults?.capabilities,
        legacyHumanInputOff: workspace.settings.agentHumanInputEnabled === false,
      }),
    };
  }, [workspace]);
  const [draft, setDraft] = useState<AgentCapabilityDraft | null>(saved?.draft ?? null);
  // Agent learning for this workspace's chats: Skills and Knowledge show it inline.
  const personal = isPersonalWorkspace(workspace, context.managedSelfContext);
  const learning = useLearningSettings({ workspaceId, scope: personal ? "personal" : "workspace" });
  const [learningDraft, setLearningDraft] = useState<LearningModes | null>(null);
  const learningKey = learning.modes ? JSON.stringify(learning.modes) : null;
  useEffect(() => {
    setLearningDraft(learning.modes);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- reset only when the saved value changes
  }, [learningKey]);
  const learningChanged =
    learning.modes !== null &&
    learningDraft !== null &&
    !learningModesEqual(learning.modes, learningDraft);
  // A fresh read (first load, or someone else saved) resets the form.
  const savedKey = saved ? JSON.stringify(saved.defaults) : null;
  useEffect(() => {
    if (!saved) return;
    setDraft(saved.draft);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- reset only when the saved value changes
  }, [savedKey]);

  const capabilitiesChanged = saved !== null && draft !== null && !draftsEqual(draft, saved.draft);
  const dirty = capabilitiesChanged || learningChanged;
  const legacyHumanInputOff = workspace?.settings.agentHumanInputEnabled === false;
  const capabilitiesRequest = (current: AgentCapabilityDraft): AgentCapabilities => {
    const request = requestFromDraft(current, availability, { saved: true });
    // The workspace's older "Ask questions" switch is off: say "on" out loud.
    if (!legacyHumanInputOff || current.values.humanInput !== true) return request;
    return typeof request === "string"
      ? { from: request, humanInput: true }
      : { ...request, humanInput: true };
  };
  const openGeniDefaults = draft !== null && capabilitiesRequest(draft) === "all";
  const readOnlyReason = canManage ? undefined : "Only workspace admins can change these.";
  async function save(): Promise<boolean> {
    if (!workspace || !draft || !saved || !canManage) return false;
    const invocation = context.captureWorkspaceInvocation(workspaceId);
    if (!invocation) return false;
    const next: WorkspaceAgentDefaults | null = openGeniDefaults
      ? null
      : {
          capabilities: capabilitiesRequest(draft),
          ...(saved.defaults?.renderer ? { renderer: saved.defaults.renderer } : {}),
        };
    if (capabilitiesChanged) {
      try {
        await context.client.updateWorkspaceSettings(workspaceId, { sessionAgentDefaults: next });
      } catch (error) {
        throw new Error(
          agentConfigErrorText(
            error,
            "Couldn't save the defaults. Nothing was changed. Try again.",
          ),
          { cause: error },
        );
      }
    }
    if (learningChanged && learningDraft) {
      try {
        await learning.save(learningDraft);
      } catch (error) {
        throw new Error(
          agentConfigErrorText(
            error,
            capabilitiesChanged
              ? "Saved what agents can do, but not whether their saves need review. Try again."
              : "Couldn't save whether agent saves need review. Nothing was changed. Try again.",
          ),
          { cause: error },
        );
      }
    }
    if (context.ownsWorkspaceInvocation(workspaceId, invocation)) {
      await context.refreshWorkspace(workspaceId);
      toast.success("Agent defaults saved", {
        description: "New chats and automations start with them.",
      });
    }
    return true;
  }

  return (
    <FlushFormPage
      backLabel="General"
      onClose={onClose}
      title="Agent defaults"
      description="New chats and automations in this workspace start with these. Running chats keep what they started with."
      loading={!draft}
      loadingFields={4}
      submitLabel="Save"
      pendingLabel="Saving…"
      submitDisabled={!canManage || !dirty}
      // The footer shows only while there is something to save.
      className={canManage && dirty ? undefined : "[&>form>footer]:hidden"}
      footerStart={draft ? capabilitySummary(draft.values, availability) : null}
      onSubmit={save}
      onSubmitted={onClose}
    >
      {draft ? (
        <FieldStack>
          {readOnlyReason ? <Notice>{readOnlyReason}</Notice> : null}
          <AgentCapabilityPicker
            draft={draft}
            onChange={setDraft}
            availability={availability}
            disabled={!canManage}
            startingPointLabel="What agents can do"
            startingPointDescription="People can change this for one chat in the composer or in the chat's Settings tab."
            learning={
              learningDraft ? { modes: learningDraft, onChange: setLearningDraft } : undefined
            }
          />
          {!personal ? (
            <p className="-mt-2 text-xs leading-4.5 text-fg-muted">
              These apply to shared chats. Only-me chats use{" "}
              <InAppHelpLink href={`/workspaces/${workspaceId}/settings?section=preferences`}>
                your private chat settings
              </InAppHelpLink>
              .
            </p>
          ) : null}
          {canManage && !openGeniDefaults ? (
            <div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="-ml-3 text-fg-muted pointer-coarse:h-11"
                onClick={() => {
                  setDraft(
                    workspaceAgentDefaultsDraft({
                      capabilities: undefined,
                      legacyHumanInputOff: false,
                    }),
                  );
                }}
              >
                Use Opengeni's defaults
              </Button>
            </div>
          ) : null}
        </FieldStack>
      ) : null}
    </FlushFormPage>
  );
}
