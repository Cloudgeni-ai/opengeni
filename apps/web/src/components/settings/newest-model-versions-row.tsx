// The person's own "Newest model versions only" switch in Preferences. It
// shows what their pickers do now (their own choice, else their
// organization's default, as the workspace catalog reports it) and saves
// their own choice, the same in every organization. While they have their own
// choice, one link goes back to following the organization. Visibility only.
import { useState } from "react";
import { toast } from "sonner";

import { useAppContext } from "@opengeni/react/app/app-context";
import { invalidateSharedQueries, useSharedQuery } from "@opengeni/react/app/lib/shared-query";
import { useWorkspaceModelCatalog } from "@opengeni/react/app/lib/use-workspace-model-catalog";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { SettingRow, SettingRowLink } from "@opengeni/react/ui/setting-row";
import { Switch } from "@opengeni/react/ui/switch";

export const NEWEST_MODEL_VERSIONS_LABEL = "Newest model versions only";

const OWN_CHOICE_KEY = ["model-settings", "model-picker-preferences"];

export function NewestModelVersionsRow({ workspaceId }: { workspaceId: string }) {
  const client = useAppContext().client;
  const catalog = useWorkspaceModelCatalog(workspaceId);
  const own = useSharedQuery(client, OWN_CHOICE_KEY, () => client.getModelPickerPreferences());
  const [saving, setSaving] = useState<{ value: boolean | null } | null>(null);
  const checked = saving && saving.value !== null ? saving.value : catalog.newestModelVersionsOnly;
  const ownChoice = own.data?.newestModelVersionsOnly ?? null;

  async function change(next: boolean | null) {
    setSaving({ value: next });
    try {
      await client.updateModelPickerPreferences({ newestModelVersionsOnly: next });
      // Every workspace's pickers follow the person's choice.
      await Promise.all([
        invalidateSharedQueries(client, ["model-settings", "workspace-catalog"]),
        invalidateSharedQueries(client, OWN_CHOICE_KEY),
      ]);
    } catch (caught) {
      toast.error(userErrorText(caught, "Couldn't save. Try again."));
    } finally {
      setSaving(null);
    }
  }

  return (
    <SettingRow
      label={NEWEST_MODEL_VERSIONS_LABEL}
      description="Model pickers hide a model when a newer version of it is available to you."
      hint={
        ownChoice !== null ? (
          <SettingRowLink disabled={saving !== null} onClick={() => void change(null)}>
            Use organization default
          </SettingRowLink>
        ) : undefined
      }
      control={
        <Switch
          aria-label={NEWEST_MODEL_VERSIONS_LABEL}
          checked={checked}
          disabled={saving !== null || catalog.loading || catalog.error !== null}
          onCheckedChange={(next) => void change(next)}
        />
      }
    />
  );
}
