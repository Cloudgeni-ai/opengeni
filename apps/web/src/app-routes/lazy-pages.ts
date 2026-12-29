import type {
  LegacyOrganizationAdminSection,
  OrganizationAdminSection as OrganizationSettingsSection,
} from "@opengeni/react/app/lib/organization-admin";
import { warmablePageImport } from "@opengeni/react/app/lib/warm-pages";
import { lazyRouteComponent } from "@tanstack/react-router";
import { lazy } from "react";

// Legacy section names (overview, knowledge, recovery, retention) still parse,
// so older links keep working; they land on the page that holds them now.
export type OrganizationAdminSection = OrganizationSettingsSection | LegacyOrganizationAdminSection;

export const capabilitiesRouteModule = warmablePageImport(() => import("@/routes/capabilities"));

export const LazyCapabilitiesRoute = lazyRouteComponent(
  capabilitiesRouteModule,
  "CapabilitiesRoute",
);

export const LazyIntegrationsReturnRoute = lazyRouteComponent(
  capabilitiesRouteModule,
  "IntegrationsReturnRoute",
);

export const LazySidebarCustomizeRoute = lazyRouteComponent(
  () => import("@/routes/sidebar-customize"),
  "SidebarCustomizeRoute",
);

export const LazyDeviceRoute = lazyRouteComponent(() => import("@/routes/device"), "DeviceRoute");

export const LazyTeamsConnectRoute = lazyRouteComponent(
  () => import("@/routes/teams-connect"),
  "TeamsConnectRoute",
);

export const LazyConnectAgentRoute = lazyRouteComponent(
  () => import("@/routes/connect-agent"),
  "ConnectAgentRoute",
);

export const LazySecretsRoute = lazyRouteComponent(
  () => import("@/routes/secrets"),
  "SecretsRoute",
);

export const LazyToolApprovalRoute = lazyRouteComponent(
  () => import("@/routes/tool-approval"),
  "ToolApprovalRoute",
);

export const LazyMachinesRoute = lazyRouteComponent(
  () => import("@/routes/machines"),
  "MachinesRoute",
);

export const LazyThisComputerRoute = lazyRouteComponent(
  () => import("@/routes/this-computer"),
  "ThisComputerRoute",
);

export const LazyInsightsRoute = lazyRouteComponent(
  () => import("@/routes/insights"),
  "InsightsRoute",
);

export const LazyOrgSettingsRoute = lazyRouteComponent(
  () => import("@/routes/org-settings"),
  "OrgSettingsRoute",
);

export const LazyResetPasswordRoute = lazyRouteComponent(
  () => import("@/routes/reset-password"),
  "ResetPasswordRoute",
);

export const LazySharedSessionRoute = lazyRouteComponent(
  () => import("@/routes/shared-session"),
  "SharedSessionRoute",
);

export const LazyExcelAddinRoute = lazyRouteComponent(
  () => import("@/routes/excel-addin"),
  "ExcelAddinRoute",
);

export const LazyDesktopReturnRoute = lazyRouteComponent(
  () => import("@/routes/desktop-return"),
  "DesktopReturnRoute",
);

export const LazyConnectContinueRoute = lazyRouteComponent(
  () => import("@/routes/connect-continue"),
  "ConnectContinueRoute",
);

export const LazySetupAccountRoute = lazyRouteComponent(
  () => import("@/routes/setup-account"),
  "SetupAccountRoute",
);

export const LazyAccountAuthRoute = lazyRouteComponent(
  () => import("@/routes/account-auth"),
  "AccountAuthRoute",
);

export const LazyPersonalSecurityRoute = lazyRouteComponent(
  () => import("@/routes/personal-security"),
  "PersonalSecurityRoute",
);

export const LazyConfirmPasskeyRoute = lazyRouteComponent(
  () => import("@/routes/confirm-passkey"),
  "ConfirmPasskeyRoute",
);

export const LazyNativeSignInRoute = lazyRouteComponent(
  () => import("@/routes/native-sign-in"),
  "NativeSignInRoute",
);

export const LazyConsoleSignInRoute = lazyRouteComponent(
  () => import("@/routes/console-sign-in"),
  "ConsoleSignInRoute",
);

export const LazySiteAuthorizeRoute = lazyRouteComponent(
  () => import("@/routes/site-auth"),
  "SiteAuthorizeRoute",
);

export const LazyOnboardingPreviewRoute = lazyRouteComponent(
  () => import("@/routes/onboarding-preview"),
  "OnboardingPreviewRoute",
);

export const LazySubscriptionPlansPreview = lazyRouteComponent(
  () => import("@/dev/subscription-plans-preview"),
  "SubscriptionPlansPreview",
);

export const LazyOwnSubscriptionPlanPreview = lazyRouteComponent(
  () => import("@/dev/own-subscription-plan-preview"),
  "OwnSubscriptionPlanPreview",
);

export const LazyConnectReturnPreview = lazyRouteComponent(
  () => import("@/dev/connect-return-preview"),
  "ConnectReturnPreview",
);

export const LazyRigsRoute = lazyRouteComponent(() => import("@/routes/rigs"), "RigsRoute");

export const LazyReadOnlyChatsRoute = lazyRouteComponent(
  () => import("@/routes/read-only-chats"),
  "ReadOnlyChatsRoute",
);

export const inboxRouteModule = warmablePageImport(() => import("@/routes/inbox"));

export const LazyInboxRoute = lazyRouteComponent(inboxRouteModule, "InboxRoute");

export const LazyRigDetailRoute = lazyRouteComponent(
  () => import("@/routes/rig-detail"),
  "RigDetailRoute",
);

export const automationsRouteModule = warmablePageImport(() => import("@/routes/automations"));

export const LazyAutomationsRoute = lazyRouteComponent(automationsRouteModule, "AutomationsRoute");

export const meetingsRouteModule = warmablePageImport(() => import("@/routes/meetings"));

export const LazyMeetingsRoute = lazyRouteComponent(meetingsRouteModule, "MeetingsRoute");

export const LazyMeetingDetailRoute = lazyRouteComponent(meetingsRouteModule, "MeetingDetailRoute");

export const LazyAutomationDetailRoute = lazyRouteComponent(
  automationsRouteModule,
  "AutomationDetailRoute",
);

export const LazyAutomationFormRoute = lazyRouteComponent(
  automationsRouteModule,
  "AutomationFormRoute",
);

export const LazyEventSourcesRoute = lazyRouteComponent(
  automationsRouteModule,
  "EventSourcesRoute",
);

export const LazyEventSourceNewRoute = lazyRouteComponent(
  automationsRouteModule,
  "EventSourceNewRoute",
);

export const LazyEventSourceDetailRoute = lazyRouteComponent(
  automationsRouteModule,
  "EventSourceDetailRoute",
);

export const LazyAutomationTemplatesRoute = lazyRouteComponent(
  automationsRouteModule,
  "AutomationTemplatesRoute",
);

export const agentsRouteModule = warmablePageImport(() => import("@/routes/agents"));

export const LazyAgentsRoute = lazyRouteComponent(agentsRouteModule, "AgentsRoute");

export const LazyEnableRoute = lazyRouteComponent(() => import("@/routes/enable"), "EnableRoute");

export const LazyAgentRoute = lazyRouteComponent(agentsRouteModule, "AgentRoute");

export const LazyNewAgentRoute = lazyRouteComponent(agentsRouteModule, "NewAgentRoute");

export const LazyAgentSetupRoute = lazyRouteComponent(agentsRouteModule, "AgentSetupRoute");

export const LazyEditAgentRoute = lazyRouteComponent(agentsRouteModule, "EditAgentRoute");

export const LazyAgentSettingsRoute = lazyRouteComponent(agentsRouteModule, "AgentSettingsRoute");

export const LazyReadyMadeAgentRoute = lazyRouteComponent(agentsRouteModule, "ReadyMadeAgentRoute");

export const LazyAgentSlackIntroRoute = lazyRouteComponent(
  agentsRouteModule,
  "AgentSlackIntroRoute",
);

export const sessionRouteModule = warmablePageImport(() => import("@/routes/session-route"));

export const LazySessionRoute = lazyRouteComponent(sessionRouteModule, "SessionRoute");

export const LazyPlaygroundRoute = lazyRouteComponent(
  () => import("@/routes/playground"),
  "PlaygroundRoute",
);

export const LazySessionDeepLinkRoute = lazyRouteComponent(
  () => import("@/routes/session-deep-link"),
  "SessionDeepLinkRoute",
);

export const sessionsIndexRouteModule = warmablePageImport(
  () => import("@opengeni/react/app/routes/sessions-index"),
);

export const LazySessionsIndexRoute = lazyRouteComponent(
  sessionsIndexRouteModule,
  "SessionsIndexRoute",
);

export const LazyWorkspaceSettingsRoute = lazyRouteComponent(
  () => import("@/routes/workspace-settings"),
  "WorkspaceSettingsRoute",
);

export const workspaceStateRouteModule = warmablePageImport(
  () => import("@/routes/workspace-state"),
);

export const LazyWorkspaceStateRoute = lazyRouteComponent(
  workspaceStateRouteModule,
  "WorkspaceStateRoute",
);

export const artifactsRouteModule = warmablePageImport(
  () => import("@opengeni/react/app/routes/artifacts"),
);

export const LazyArtifactsRoute = lazyRouteComponent(artifactsRouteModule, "ArtifactsRoute");

export const appsRouteModule = warmablePageImport(() => import("@opengeni/react/app/routes/apps"));

export const LazyAppsRoute = lazyRouteComponent(appsRouteModule, "AppsRoute");

// The web app's own apps (Meetings) on the Apps page, loaded with it.
export const LazyBuiltInApps = lazy(() =>
  import("@/components/apps/built-in-apps").then((module) => ({ default: module.BuiltInApps })),
);

export const LazySiteViewRoute = lazyRouteComponent(
  () => import("@opengeni/react/app/routes/site-view"),
  "SiteViewRoute",
);

export const LazyRetainedArtifactRoute = lazyRouteComponent(
  () => import("@opengeni/react/app/routes/retained-artifact"),
  "RetainedArtifactRoute",
);

export const LazyRetainedFileView = lazyRouteComponent(
  () => import("@opengeni/react/app/routes/retained-artifact"),
  "RetainedFileView",
);

export const LazyIdentityLinkRoute = lazyRouteComponent(
  () => import("@/routes/identity-link"),
  "IdentityLinkRoute",
);

export const LazyEditableArtifactRoute = lazyRouteComponent(
  () => import("@/routes/editable-artifact"),
  "EditableArtifactRoute",
);

export const LazyWorkspaceShellRoute = lazyRouteComponent(
  () => import("@/routes/workspace"),
  "WorkspaceShellRoute",
);

export const LazyComposerChromeGalleryRoute = lazyRouteComponent(
  () => import("@/routes/composer-chrome"),
  "ComposerChromeGalleryRoute",
);

export const LazyDevSessionTimelineRoute = lazyRouteComponent(
  () => import("@/routes/dev-session-timeline"),
  "DevSessionTimelineRoute",
);

export const LazyConsoleShellRoute = lazyRouteComponent(
  () => import("@/routes/console/shell"),
  "ConsoleShellRoute",
);

export const LazyConsoleOverviewRoute = lazyRouteComponent(
  () => import("@/routes/console/overview"),
  "ConsoleOverviewRoute",
);

export const LazyConsoleSessionsRoute = lazyRouteComponent(
  () => import("@/routes/console/sessions"),
  "ConsoleSessionsRoute",
);

export const LazyConsoleSessionRoute = lazyRouteComponent(
  () => import("@/routes/console/session-detail"),
  "ConsoleSessionRoute",
);

export const LazyConsoleWorkspacesRoute = lazyRouteComponent(
  () => import("@/routes/console/workspaces"),
  "ConsoleWorkspacesRoute",
);

export const LazyConsoleApiKeysRoute = lazyRouteComponent(
  () => import("@/routes/console/api-keys"),
  "ConsoleApiKeysRoute",
);

export const LazyConsoleNewApiKeyRoute = lazyRouteComponent(
  () => import("@/routes/console/api-keys"),
  "ConsoleNewApiKeyRoute",
);

export const LazyConsoleAgentsRoute = lazyRouteComponent(
  () => import("@/routes/console/agents"),
  "ConsoleAgentsRoute",
);

export const LazyConsoleNewAgentRoute = lazyRouteComponent(
  () => import("@/routes/console/agents"),
  "ConsoleNewAgentRoute",
);

export const LazyConsoleAgentRoute = lazyRouteComponent(
  () => import("@/routes/console/agent-detail"),
  "ConsoleAgentRoute",
);

export const LazyConsoleToolServersRoute = lazyRouteComponent(
  () => import("@/routes/console/tool-servers"),
  "ConsoleToolServersRoute",
);

export const LazyConsoleNewToolServerRoute = lazyRouteComponent(
  () => import("@/routes/console/tool-servers"),
  "ConsoleNewToolServerRoute",
);

export const LazyConsoleToolServerRoute = lazyRouteComponent(
  () => import("@/routes/console/tool-servers"),
  "ConsoleToolServerRoute",
);

export const LazyConsoleMembersRoute = lazyRouteComponent(
  () => import("@/routes/console/organization-pages"),
  "ConsoleMembersRoute",
);

export const LazyConsoleUsageRoute = lazyRouteComponent(
  () => import("@/routes/console/organization-pages"),
  "ConsoleUsageRoute",
);

export const LazyConsoleSettingsRoute = lazyRouteComponent(
  () => import("@/routes/console/settings"),
  "ConsoleSettingsRoute",
);
