// Preferences: the person's own choice that chats they start in this workspace
// get full access in it from the start. Shown while the organization allows
// full access for sessions; it changes no chat that exists.
import { useState } from "react";
import { toast } from "sonner";

import { useAppContext } from "@opengeni/react/app/app-context";
import { sharedQueryWriter, useSharedQuery } from "@opengeni/react/app/lib/shared-query";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { Section } from "@opengeni/react/ui/section";
import { SettingRow, SettingRowGroup } from "@opengeni/react/ui/setting-row";
import { Switch } from "@opengeni/react/ui/switch";

export const SESSION_ACCESS_DEFAULT_LABEL = "Chats I start here get full access in this workspace";

export function SessionAccessDefaultSection({ workspaceId }: { workspaceId: string }) {
  const client = useAppContext().client;
  const key = ["session-access-default", workspaceId];
  // An older server doesn't have it: nothing to show.
  const { data } = useSharedQuery(client, key, () => client.getSessionAccessDefault(workspaceId));
  const [saving, setSaving] = useState<boolean | null>(null);
  if (!data?.allowed) return null;

  async function change(next: boolean) {
    setSaving(next);
    const write = sharedQueryWriter(client);
    try {
      write(key, await client.updateSessionAccessDefault(workspaceId, { workspaceAccess: next }));
    } catch (caught) {
      toast.error(userErrorText(caught, "Couldn't save. Try again."));
    } finally {
      setSaving(null);
    }
  }

  return (
    <Section title="Chats">
      <SettingRowGroup>
        <SettingRow
          label={SESSION_ACCESS_DEFAULT_LABEL}
          description="Their agents change things in this workspace as you, without asking. They still ask before they give anyone more access, handle a secret, spend credits, delete the workspace, or read or change anything outside it. It also covers chats your own agents start for you, never other people's. Chats you already have stay as they are."
          control={
            <Switch
              aria-label={SESSION_ACCESS_DEFAULT_LABEL}
              checked={saving ?? data.workspaceAccess}
              pending={saving !== null}
              onCheckedChange={(next) => void change(next)}
            />
          }
        />
      </SettingRowGroup>
    </Section>
  );
}
