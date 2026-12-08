// Settings > You > Preferences: how the app looks and works for this person,
// in every workspace. Appearance (theme, colours, accent, fonts) comes first;
// the account menu keeps its Appearance and Simplified interface shortcuts.
// This page also holds the Sidebar and the person's own Agent learning modes
// for their private chats.
import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

import { AppearanceSection } from "./appearance-section";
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

// The inbox's own settings live with the person's other preferences; the
// Inbox header links here.
const InboxSettingsSections = lazy(() =>
  import("@/routes/inbox").then((module) => ({ default: module.InboxSettingsSections })),
);

export function PreferencesPage({ workspaceId }: { workspaceId: string }) {
  const context = useAppContext();
  const navigate = useNavigate();
  const { simplified, setSimplified } = useSimplifiedInterface();
  const workspace = context.workspaces.find((each) => each.id === workspaceId) ?? null;
  const organizationName = workspace?.accountId
    ? orgLabel(t, workspace.accountId, context.accessContext.accountGrants)
    : null;
  const privateChats = useLearningDefaults(workspaceId, "personal");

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
          <SettingNavRow
            label="Sidebar"
            description="Which links the sidebar shows, and in what order."
            onOpen={() =>
              void navigate({ to: "/workspaces/$workspaceId/sidebar", params: { workspaceId } })
            }
          />
        </SettingRowGroup>
      </Section>
      {hasInbox(context.accessContext) ? (
        <Suspense fallback={null}>
          <InboxSettingsSections
            workspaceId={workspaceId}
            workspaceName={workspace?.name ?? "this workspace"}
          />
        </Suspense>
      ) : null}
      <PrivateChatLearningSection defaults={privateChats} organizationName={organizationName} />
    </SectionStack>
  );
}
