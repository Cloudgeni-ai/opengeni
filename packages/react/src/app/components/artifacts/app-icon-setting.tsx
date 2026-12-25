import type { SessionAvatar as SessionAvatarValue, WorkspaceArtifact } from "@opengeni/sdk";
import { useState } from "react";

import { userErrorText } from "../../../ui/api-error";
import { SettingRow } from "../../../ui/setting-row";
import { useAppContext } from "../../app-context";
import { updateAppAvatar } from "../../lib/app-pins";
import { toast } from "../../lib/toast";
import { sameAvatar } from "../session/session-avatar";
import {
  SessionAvatarPickerButton,
  sessionAvatarDraft,
  sessionAvatarDraftErrors,
  sessionAvatarFromDraft,
  sessionAvatarSeedHue,
  type SessionAvatarDraft,
} from "../session/session-avatar-picker";
import { sessionAvatarFallbackHue } from "../session/session-avatar";

/**
 * The app's icon, chosen with the picker chats use. It is saved once the
 * picker closes; a choice that can't be saved, or isn't, falls back to the
 * icon the app has.
 */
export function AppIconSetting({
  workspaceId,
  artifact,
  onChanged,
}: {
  workspaceId: string;
  artifact: WorkspaceArtifact;
  onChanged: (artifact: WorkspaceArtifact) => void;
}) {
  const { client } = useAppContext();
  const [open, setOpen] = useState(false);
  // What is being chosen or saved; null shows the app's own icon.
  const [draft, setDraft] = useState<SessionAvatarDraft | null>(null);
  const saved: SessionAvatarValue | null = artifact.avatar ?? null;
  const shown =
    draft ?? sessionAvatarDraft(saved, sessionAvatarSeedHue(sessionAvatarFallbackHue(artifact.id)));
  const errors = sessionAvatarDraftErrors(shown, artifact.title, saved);
  const close = async () => {
    setOpen(false);
    if (!draft) return;
    const next = sessionAvatarFromDraft(draft, artifact.title, saved);
    if (errors.emoji || errors.letters || sameAvatar(next, saved)) {
      setDraft(null);
      return;
    }
    try {
      onChanged(await updateAppAvatar(client, workspaceId, artifact.id, next));
    } catch (error) {
      toast.error("Couldn't save the icon", { description: userErrorText(error) });
    } finally {
      // Unless the picker was opened again meanwhile.
      setDraft((current) => (current === draft ? null : current));
    }
  };
  return (
    <SettingRow
      label="Icon"
      description="Shown wherever the app is listed."
      control={
        <SessionAvatarPickerButton
          draft={shown}
          onChange={setDraft}
          name={artifact.title}
          image={saved}
          errors={errors}
          label="Icon"
          workspaceId={workspaceId}
          seed={artifact.id}
          open={open}
          onOpenChange={(next) => (next ? setOpen(true) : void close())}
        />
      }
    />
  );
}
