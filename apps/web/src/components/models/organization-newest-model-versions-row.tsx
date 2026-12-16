// The organization's default for "Newest model versions only": what model
// pickers do for its people who haven't chosen for themselves. Owners and
// admins change it on the organization's Models page. Visibility only.
import { useState } from "react";
import { toast } from "sonner";

import { userErrorText } from "@opengeni/react/ui/api-error";
import { SettingRow } from "@opengeni/react/ui/setting-row";
import { Switch } from "@opengeni/react/ui/switch";

import { NEWEST_MODEL_VERSIONS_LABEL } from "@/components/settings/newest-model-versions-row";
import type { OrganizationModelDefaultsState } from "./use-organization-model-defaults";

export function OrganizationNewestModelVersionsRow({
  defaults,
}: {
  defaults: OrganizationModelDefaultsState;
}) {
  const [saving, setSaving] = useState<boolean | null>(null);
  const checked = saving ?? defaults.defaults?.newestModelVersionsOnly === true;

  async function change(next: boolean) {
    setSaving(next);
    try {
      await defaults.update({ newestModelVersionsOnly: next });
    } catch (caught) {
      toast.error(userErrorText(caught, "Couldn't save. Try again."));
    } finally {
      setSaving(null);
    }
  }

  return (
    <SettingRow
      label={NEWEST_MODEL_VERSIONS_LABEL}
      description="Model pickers hide a model when a newer version of it is available. People can change this for themselves."
      control={
        <Switch
          aria-label={NEWEST_MODEL_VERSIONS_LABEL}
          checked={checked}
          disabled={saving !== null || !defaults.defaults}
          onCheckedChange={(next) => void change(next)}
        />
      }
    />
  );
}
