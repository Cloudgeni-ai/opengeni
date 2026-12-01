// Settings > You > Preferences: how the app looks and works for this person,
// in every workspace. The account menu keeps its Appearance and Simplified
// interface shortcuts; this page holds them with the Sidebar and the person's
// own Agent learning modes for their private chats.
import { useNavigate } from "@tanstack/react-router";

import {
  PrivateChatLearningSection,
  useLearningDefaults,
} from "@/components/knowledge/knowledge-learning";
import { useAppContext } from "@opengeni/react/app/app-context";
import { parseAppearance, useAppearance } from "@opengeni/react/app/lib/appearance";
import { t } from "@opengeni/react/app/lib/console-text";
import { orgLabel } from "@opengeni/react/app/lib/org";
import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";
import { Section, SectionStack } from "@opengeni/react/ui/section";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { SettingNavRow, SettingRow, SettingRowGroup } from "@opengeni/react/ui/setting-row";
import { Switch } from "@opengeni/react/ui/switch";

const APPEARANCES = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
] as const;

export function PreferencesPage({ workspaceId }: { workspaceId: string }) {
  const context = useAppContext();
  const navigate = useNavigate();
  const { appearance, setAppearance } = useAppearance();
  const { simplified, setSimplified } = useSimplifiedInterface();
  const workspace = context.workspaces.find((each) => each.id === workspaceId) ?? null;
  const organizationName = workspace?.accountId
    ? orgLabel(t, workspace.accountId, context.accessContext.accountGrants)
    : null;
  const privateChats = useLearningDefaults(workspaceId, "personal");

  return (
    <SectionStack>
      <Section title="Interface">
        <SettingRowGroup>
          <SettingRow
            controlWidth="auto"
            label="Appearance"
            control={
              <SegmentedControl
                size="sm"
                aria-label="Appearance"
                options={APPEARANCES}
                value={appearance}
                onValueChange={(value) => setAppearance(parseAppearance(value))}
              />
            }
          />
          <SettingRow
            label="Simplified interface"
            description="Shorter menus with only what most teams use. Every page still opens from search."
            control={
              <Switch
                aria-label="Simplified interface"
                checked={simplified}
                onCheckedChange={setSimplified}
              />
            }
          />
          <SettingNavRow
            label="Sidebar"
            description="Which links the sidebar shows, and in what order."
            onOpen={() =>
              void navigate({ to: "/workspaces/$workspaceId/sidebar", params: { workspaceId } })
            }
          />
        </SettingRowGroup>
      </Section>
      <PrivateChatLearningSection defaults={privateChats} organizationName={organizationName} />
    </SectionStack>
  );
}
