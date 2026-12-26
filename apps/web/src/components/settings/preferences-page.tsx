// Settings > You > Preferences: how the app looks and works for this person,
// in every workspace. Appearance (theme, colours, accent, fonts) comes first;
// the account menu keeps its Appearance and Simplified interface shortcuts.
// This page also holds the Sidebar, whether chats they start here get full
// access in this workspace, the person's Inbox settings (the Inbox page's
// settings icon opens them here) and their own Agent learning modes for their
// private chats.
import { useLocation, useNavigate } from "@tanstack/react-router";

import { AppearanceSection } from "./appearance-section";
import { INBOX_SETTINGS_ANCHOR, InboxSettingsSections } from "./inbox-settings-sections";
import { NewestModelVersionsRow } from "./newest-model-versions-row";
import { SessionAccessDefaultSection } from "./session-access-default-row";
import {
  PrivateChatLearningSection,
  useLearningDefaults,
} from "@/components/knowledge/knowledge-learning";
import { useAppContext } from "@opengeni/react/app/app-context";
import { t } from "@opengeni/react/app/lib/console-text";
import { orgLabel } from "@opengeni/react/app/lib/org";
import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";
import { hasInbox } from "@opengeni/react/app/lib/inbox";
import { Section, SectionStack } from "@opengeni/react/ui/section";
import { SettingNavRow, SettingRow, SettingRowGroup } from "@opengeni/react/ui/setting-row";
import { Switch } from "@opengeni/react/ui/switch";

export function PreferencesPage({ workspaceId }: { workspaceId: string }) {
  const context = useAppContext();
  const navigate = useNavigate();
  const hash = useLocation({ select: (location) => location.hash });
  const { simplified, setSimplified } = useSimplifiedInterface();
  const workspace = context.workspaces.find((each) => each.id === workspaceId) ?? null;
  const organizationName = workspace?.accountId
    ? orgLabel(t, workspace.accountId, context.accessContext.accountGrants)
    : null;
  const privateChats = useLearningDefaults(workspaceId, "personal");
  const inbox = hasInbox(context.accessContext);

  return (
    <SectionStack>
      <AppearanceSection synced={Boolean(context.authSession)} />
      <Section title="Interface">
        <SettingRowGroup>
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
          {/* The person's own choice is saved to their account. */}
          {context.authSession ? <NewestModelVersionsRow workspaceId={workspaceId} /> : null}
          <SettingNavRow
            label="Sidebar"
            description="Which links the sidebar shows, and in what order."
            onOpen={() =>
              void navigate({ to: "/workspaces/$workspaceId/sidebar", params: { workspaceId } })
            }
          />
        </SettingRowGroup>
      </Section>
      {inbox ? <SessionAccessDefaultSection workspaceId={workspaceId} /> : null}
      {inbox ? (
        <InboxSettingsSections
          workspaceId={workspaceId}
          workspaceName={workspace?.name ?? "this workspace"}
          // Opened from the Inbox page's settings icon: show its settings, not the top.
          scrollIntoView={hash === INBOX_SETTINGS_ANCHOR}
        />
      ) : null}
      <PrivateChatLearningSection defaults={privateChats} organizationName={organizationName} />
    </SectionStack>
  );
}
