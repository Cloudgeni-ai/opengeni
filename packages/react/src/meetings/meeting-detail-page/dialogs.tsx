import { type Recording, meetingSharingTargets } from "@opengeni/contracts";
import { useEffect, useState } from "react";
import {
  type ReachWorkspace,
  type WorkspaceReach,
  WorkspaceReachFields,
} from "../../app/components/workspace-reach";
import { createOpenGeniText, useOpenGeniText } from "../../messages/runtime";
import { Field, FieldStack, TextInput } from "../../ui/field";
import { FormDialog } from "../../ui/form-dialog";
import { Notice } from "../../ui/notice";
import { errorText } from "./errors";

export const defaultText = createOpenGeniText();

export function RenameDialog({
  open,
  title,
  onClose,
  onRename,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  onRename: (title: string) => Promise<void>;
}) {
  const msg = useOpenGeniText();
  const [value, setValue] = useState(title);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setValue(title);
      setError(null);
    }
  }, [open, title]);
  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={msg("meetings.detailPage.renameMeeting")}
      submitLabel={msg("meetings.detailPage.save")}
      pendingLabel={msg("meetings.detailPage.saving")}
      submitDisabled={!value.trim() || value.trim() === title}
      error={error}
      onSubmit={async () => {
        try {
          await onRename(value.trim());
        } catch (cause) {
          setError(errorText(cause) ?? msg("meetings.detailPage.couldnTRenameThisMeeting"));
          return false;
        }
      }}
      onSubmitted={onClose}
    >
      <FieldStack>
        <Field label={msg("meetings.detailPage.title")}>
          <TextInput
            value={value}
            maxLength={300}
            onChange={(event) => setValue(event.target.value)}
          />
        </Field>
      </FieldStack>
    </FormDialog>
  );
}

/**
 * Where the owner's own Only me meeting works: the workspace that stores it
 * and their Personal workspace always, plus the ones they pick, or all of
 * their workspaces in the organization. Only they, and agent turns they
 * start, see it in any of them.
 */
export function MeetingReachDialog({
  open,
  recording,
  hereId,
  workspaces,
  organizationName,
  onClose,
  onSave,
}: {
  open: boolean;
  recording: Recording;
  /** The workspace the page was opened from. */
  hereId: string;
  workspaces: readonly ReachWorkspace[];
  organizationName: string;
  onClose: () => void;
  /** Saves the other workspaces it works in (null for all), and says whether it still works here. */
  onSave: (reachWorkspaceIds: string[] | null, leavesHere: boolean) => Promise<void>;
}) {
  const msg = useOpenGeniText();
  const saved = recording.reachWorkspaceIds ?? null;
  const savedKey = saved === null ? null : saved.join(",");
  const [value, setValue] = useState<WorkspaceReach>({
    workspaceIds: saved,
    personalWorkspaces: true,
  });
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setValue({
        workspaceIds: savedKey === null ? null : savedKey.split(",").filter(Boolean),
        personalWorkspaces: true,
      });
      setError(null);
    }
  }, [open, savedKey]);
  const home = recording.workspaceId;
  const here = workspaces.find((workspace) => workspace.id === hereId);
  const chosen =
    value.workspaceIds === null ? null : value.workspaceIds.filter((id) => id !== home).sort();
  // Opened from another workspace it was turned on in, which it would leave.
  const leavesHere =
    hereId !== home && here?.personal !== true && chosen !== null && !chosen.includes(hereId);
  const unchanged =
    chosen === null
      ? saved === null
      : saved !== null && [...saved].sort().join(",") === chosen.join(",");
  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={msg("meetings.detailPage.availableIn")}
      description={msg("meetings.detailPage.onlyYouSeeItInThese")}
      submitLabel={msg("meetings.detailPage.save")}
      pendingLabel={msg("meetings.detailPage.saving")}
      submitDisabled={unchanged}
      error={error}
      onSubmit={async () => {
        try {
          await onSave(chosen, leavesHere);
        } catch (cause) {
          setError(errorText(cause) ?? msg("meetings.detailPage.couldnTChangeWhereItWorks"));
          return false;
        }
      }}
      onSubmitted={onClose}
    >
      <div className="flex min-w-0 flex-col gap-4">
        <WorkspaceReachFields
          owner={{ kind: "person" }}
          organizationName={organizationName}
          label={msg("meetings.detailPage.availableIn")}
          labelHidden
          value={value}
          onChange={setValue}
          workspaces={workspaces}
          hereId={hereId}
          alwaysIncluded={{ [home]: msg("meetings.detailPage.recordedThereAlwaysIncluded") }}
          // Switching from All keeps the workspace it was opened from.
          seedSelected={() => (hereId !== home && here?.personal !== true ? [hereId] : [])}
          personalWorkspaces="always"
        />
        {leavesHere ? (
          <Notice tone="info" live="polite">
            {msg("meetings.detailPage.itWillNoLongerShowHere")}
          </Notice>
        ) : null}
      </div>
    </FormDialog>
  );
}

/** A workspace a meeting can be shared with: everyone in it can open it. */
export type MeetingShareTarget = { id: string; name: string };

/**
 * Who can open a meeting: Only me, or one workspace. A meeting recorded in
 * the owner's Personal workspace can be shared with any of their team
 * workspaces; one a team workspace stores, only with that workspace. Agents
 * decide it the same way (`meetingSharingTargets`).
 */
export function meetingShareTargets(
  recording: Pick<
    Recording,
    "workspaceId" | "visibility" | "sharedWorkspaceId" | "sourceWorkspace"
  >,
  workspaces: readonly ReachWorkspace[] | undefined,
  fallbackName: string,
): { targets: MeetingShareTarget[]; current: string | null } {
  const storing = recording.workspaceId;
  const { targets, current } = meetingSharingTargets(recording, workspaces);
  return {
    targets: targets.map((id) => ({
      id,
      name:
        id === storing
          ? workspaces === undefined
            ? fallbackName
            : (workspaces.find((workspace) => workspace.id === id)?.name ??
              recording.sourceWorkspace?.name ??
              fallbackName)
          : (workspaces?.find((workspace) => workspace.id === id)?.name ?? fallbackName),
    })),
    current,
  };
}
