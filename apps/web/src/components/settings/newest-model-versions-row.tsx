// The person's own "Newest model versions only" switch in Preferences. It
// shows what their pickers do now (their own choice, else their
// organization's default, as the workspace catalog reports it) and saves
// their own choice, the same in every organization. Visibility only.
import { useState } from "react";
import { toast } from "sonner";

import { useAppContext } from "@opengeni/react/app/app-context";
import { invalidateSharedQueries } from "@opengeni/react/app/lib/shared-query";
import { useWorkspaceModelCatalog } from "@opengeni/react/app/lib/use-workspace-model-catalog";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { SettingRow } from "@opengeni/react/ui/setting-row";
import { Switch } from "@opengeni/react/ui/switch";

export const NEWEST_MODEL_VERSIONS_LABEL = "Newest model versions only";

export function NewestModelVersionsRow({ workspaceId }: { workspaceId: string }) {
  const client = useAppContext().client;
  const catalog = useWorkspaceModelCatalog(workspaceId);
  const [saving, setSaving] = useState<boolean | null>(null);
  const checked = saving ?? catalog.newestModelVersionsOnly;

  async function change(next: boolean) {
    setSaving(next);
    try {
      await client.updateModelPickerPreferences({ newestModelVersionsOnly: next });
      // Every workspace's pickers follow the person's choice.
      await invalidateSharedQueries(client, ["model-settings", "workspace-catalog"]);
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
