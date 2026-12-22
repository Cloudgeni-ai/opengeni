// Route assembly only — components live under src/routes, shared state in
// src/context.tsx, logic in src/lib. Route map:
//   /                                        → remembered/default workspace redirect
//   /workspaces/:id                          → sessions redirect
//   /workspaces/:id/agent                    → sessions redirect (legacy URL)
//   /workspaces/:id/priority                 → sessions redirect (retired "For you" page)
//   /workspaces/:id/sessions                 → sessions index + create
//   /workspaces/:id/sessions/:sessionId      → session view (queue/goal rail)
//   /sessions/:sessionId                     → authorized compatibility redirect
//   /workspaces/:id/secrets                  → vaults (?view=new|connect-1password,
//                                               ?connection=<id>[&view=choose-vaults|replace-token])
//   /workspaces/:id/secrets/:vaultId         → one vault (?view=availability|new-item&type)
//   /workspaces/:id/secrets/:vaultId/:itemId → one item (?view=edit)
//   /workspaces/:id/rigs                     → rigs list + create
//   /workspaces/:id/archived                 → archived chats (long-term storage, read-only)
//   /workspaces/:id/inbox                    → things that need you, from agents (temporary inbox)
//   /workspaces/:id/rigs/:rigId              → rig detail (overview/setup/versions/changes)

//   /workspaces/:id/capabilities             → legacy redirect to /plugins
//   /integrations?…                          → workspace-less OAuth callback → current workspace /plugins
//   /workspaces/:id/automations              → automations list
//   /workspaces/:id/automations/new          → new automation (?template, ?from, ?sourceSessionId, ?source, ?agent, ?agentTrigger, ?agentCommonTrigger, ?returnTo=agent)
//   /workspaces/:id/automations/:automationId → one automation (overview + runs)
//   /workspaces/:id/automations/:automationId/edit → edit automation
//   /workspaces/:id/automations/sources      → event sources (?kind on /new; /:sourceId for one)
//   /workspaces/:id/automations/templates    → templates: built in and saved in the workspace
//   /workspaces/:id/agents                   → agents (all or yours; new, import)
//   /workspaces/:id/enable                   → turn on a ready-made agent or app (?agent|?app, ?step)
//   /workspaces/:id/agents/new               → new agent (?sourceSessionId: Make this an agent)
//   /workspaces/:id/agents/setup             → New agent: Create with chat or ready-made (?template, ?describe: guided setup)
//   /workspaces/:id/agents/:agentId          → one agent (chats, instructions, memory, Slack)
//   /workspaces/:id/agents/:agentId/settings → an agent's setup (Instructions, Can use, Memory, access, Skills)
//   /workspaces/:id/agents/:agentId/edit     → edit agent
//   /workspaces/:id/agents/ready-made/:templateKey → a ready-made agent's preview, with one Add agent
//   /workspaces/:id/agents/:agentId/introduce/:connectionId → introduce it in Slack channels
//   /workspaces/:id/bot-templates            → old links, redirect to agents
//   /workspaces/:id/schedules[/…]            → old links, redirect to the same automation page
//   /workspaces/:id/meetings                 → meetings list with the recorder
//   /workspaces/:id/meetings/:recordingId    → one meeting (player, transcript, speakers)
//   /workspaces/:id/playground               → playground: Opengeni inside a sample product, with a guided tour
//   /workspaces/:id/state                    → Knowledge (?view, ?entry, ?page)
//   /workspaces/:id/documents, /memory       → old links, redirect to Knowledge
//   /workspaces/:id/insights                 → workspace insights (admin usage rollup)
//   /workspaces/:id/settings                 → workspace settings (general, access, API keys; Models redirects to the organization)
//   /workspaces/:id/organization             → organization settings (billing, usage, plan, members)
//   /workspaces/:id/account                  → legacy redirect to /organization
//   /console                                 → Opengeni Console (?org): Overview, for organization owners and admins
//   /console/sessions[/:wsId/:sessionId]     → end users' sessions in managed workspaces (?workspace), one transcript
//   /console/workspaces, /api-keys[/new]     → workspaces by kind; organization API keys
//   /console/agents[/new|/:agentId]          → organization agents (?tab, ?session, ?from, ?to); without the flag a placeholder
//   /console/tool-servers[/new|/:serverKey]  → the organization's tool servers
//   /console/members, /usage, /settings      → members, spend by kind, review level + audit log
//   (on a Console host, console.* or *.console.*, every app path opens a Console page; see lib/console-route.ts)
//   /billing?checkout=success|cancelled      → Stripe return → default organization's billing
//   /device?user_code=…                      → self-hosted enrollment approve page
//   /account-auth?transaction=…              → isolated browser-slot authentication popup
//   /desktop-return?url=…                    → hands a finished browser sign-in back to the desktop app
//   /connect-continue?next=…                 → signs the browser in, then finishes a desktop sign-in
//   /dev/composer-chrome                     → DEV-only SessionChrome harness (mocked)
//   /dev/composer-stack                      → DEV-only session column preview (mocked)
//   /dev/onboarding                          → DEV-only production onboarding components
//   /dev/connect-return                      → DEV-only browser pages a desktop sign-in ends on
//   /dev/ui-kit                              → DEV-only component studio (src/dev/ui-kit)
// The shared session UI renders through this app's router and API helpers.
import "./app-host";
import { lazy, useEffect } from "react";
import { toast } from "sonner";
import {
  Navigate,
  RouterProvider,
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  redirect,
  useLocation,
  useParams,
  useSearch,
} from "@tanstack/react-router";
import { ProblemPanel } from "@opengeni/react/app/components/common";
import {
  CARD_VERIFICATION_RETURN_QUERY,
  COMMON_AGENT_TRIGGER_KEYS,
  type CommonAgentTrigger,
  DESKTOP_APP_RETURN_PATH,
  OAUTH_SIGN_IN_TO_FINISH_PATH,
} from "@opengeni/contracts";
import { PASSKEY_STEP_UP_HANDOFF_PATH } from "@opengeni/contracts/managed-sign-in-methods";
import { billingReturnDestination } from "@/lib/billing-return";
import { EXCEL_ADDIN_PATH } from "@/lib/excel-addin";
import { thisComputerSearchForOldLink } from "@/lib/this-computer-link";
import { INSIGHTS_SEARCH_KEYS, type InsightsRawSearch } from "@/lib/insights-search-keys";
import { NotFoundPanel, RootRouteErrorPanel, routerErrorOptions } from "@/components/route-error";
import { ROUTER_PENDING_OPTIONS } from "@/components/route-pending";
import { routePatternFromMatches, routePatternFromRoutes } from "@/lib/client-error-reporting";
import { RootRouteComponent } from "@/context";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  parseComposerLaunchSearch,
  type ComposerLaunchSearch,
} from "@opengeni/react/app/lib/composer-launch";
import {
  parseSessionSearchRoute,
  type SessionSearchRoute,
} from "@opengeni/react/app/lib/session-search-route";
import {
  artifactReturnSearch,
  siteViewArtifactsReturn,
  siteViewSearch,
  parseCheckoutOutcome,
  type CheckoutOutcome,
} from "@opengeni/react/app/lib/routes";
import { automationPageReturn, type AutomationReturnSearch } from "@/lib/automation-return";
import { parseCheckoutSessionId } from "@/lib/checkout-session-id";
import {
  parseReturnTo,
  returnToOf,
  returnToSearch,
  type ReturnToSearch,
} from "@opengeni/react/app/lib/return-to";
import {
  parseModelsAccount,
  parseModelsView,
  workspaceModelsRedirect,
  type ModelsView,
} from "@opengeni/react/app/lib/models-route";
import {
  documentsRedirectSearch,
  parseKnowledgeSearch,
  type KnowledgeSearch,
} from "@/lib/knowledge-route";
import { parseApiKeyParam } from "@/lib/api-keys-route";
import {
  consoleHostRedirectPath,
  onConsoleHost,
  parseConsoleAgentSearch,
  parseConsoleMembersSearch,
  parseConsoleSearch,
  parseConsoleSessionsSearch,
  parseConsoleUsageSearch,
} from "@/lib/console-route";
import { parseConsoleSignInSearch } from "@/lib/console-sign-in";
import { isNativeAppPlatform, type NativeSignInSearch } from "@/lib/native-sign-in-context";
import { siteAuthSearch } from "@/lib/site-auth";
import {
  parseAgentParam,
  parseAutoConnectIssuerParam,
  parseServiceAccountParam,
  parseDeveloperView,
  parseWebhookParam,
  type DeveloperView,
} from "@/lib/developer-route";
import { parseAccessSearch, type AccessUrlView } from "@/lib/access-route";
import {
  parseCloudIdentityParam,
  parseCloudParam,
  type CloudIdentityCloud,
} from "@/lib/cloud-identities-route";
import { parseSecretsIndexSearch, type SecretsIndexSearch } from "@/lib/secrets-route";
import {
  workspaceSettingsSectionFromSearch,
  type WorkspaceSettingsSection,
} from "@opengeni/react/app/lib/workspace-management-location";
import {
  parseOrganizationSection,
  type LegacyOrganizationAdminSection,
  type OrganizationAdminSection as OrganizationSettingsSection,
} from "@opengeni/react/app/lib/organization-admin";
import {
  connectorLocation,
  parseConnectorParam,
  parseConnectorView,
  parseOrganizationRecordId,
  parseOrganizationView,
  type ConnectorView,
  type OrganizationView,
} from "@/lib/organization-route";
import {
  parseRootWorkspaceSearch,
  readLastWorkspaceId,
  resolveLandingWorkspaceId,
  type RootWorkspaceSearch,
  workspaceNavigationPreferenceStorageId,
} from "@opengeni/react/app/lib/workspace-navigation-preference";
import { navigableWorkspaces } from "@opengeni/react/app/lib/managed-self-context";
import { installDesktopShell } from "@opengeni/react/app/lib/desktop";
import {
  restoreMissedStylesheets,
  warmablePageImport,
  warmAppPages,
} from "@opengeni/react/app/lib/warm-pages";
import {
  availableSessionStorage,
  claimVitePreloadRecovery,
  currentViteBuildId,
} from "@/lib/vite-preload-recovery";
import { configureAppLinks } from "@opengeni/react/app/lib/app-links";
import { recordFeedbackNavigation } from "@opengeni/react/app/lib/feedback-trail";
import type { DocumentAuthorityKind } from "@opengeni/sdk";
import type { AgentTriggerStart } from "./components/schedules/schedule-form-page";
import {
  capabilitiesSectionFromSearch,
  readyMadeKindFromSearch,
  type CapabilitiesSection,
  type ReadyMadeKind,
} from "@/components/capabilities/capabilities-section";
import { enableHref, parseEnableSearch, type EnableSearch } from "@/lib/enable-route";

// Legacy section names (overview, knowledge, recovery, retention) still parse,
// so older links keep working; they land on the page that holds them now.
type OrganizationAdminSection = OrganizationSettingsSection | LegacyOrganizationAdminSection;

export {
  workspaceAgentPath,
  workspaceSessionPath,
  workspaceSessionsPath,
} from "@opengeni/react/app/lib/routes";

const capabilitiesRouteModule = warmablePageImport(() => import("@/routes/capabilities"));
const LazyCapabilitiesRoute = lazyRouteComponent(capabilitiesRouteModule, "CapabilitiesRoute");
const LazyIntegrationsReturnRoute = lazyRouteComponent(
  capabilitiesRouteModule,
  "IntegrationsReturnRoute",
);
const LazySidebarCustomizeRoute = lazyRouteComponent(
  () => import("@/routes/sidebar-customize"),
  "SidebarCustomizeRoute",
);
const LazyDeviceRoute = lazyRouteComponent(() => import("@/routes/device"), "DeviceRoute");
const LazyTeamsConnectRoute = lazyRouteComponent(
  () => import("@/routes/teams-connect"),
  "TeamsConnectRoute",
);
const LazyConnectAgentRoute = lazyRouteComponent(
  () => import("@/routes/connect-agent"),
  "ConnectAgentRoute",
);
const LazySecretsRoute = lazyRouteComponent(() => import("@/routes/secrets"), "SecretsRoute");
const LazyToolApprovalRoute = lazyRouteComponent(
  () => import("@/routes/tool-approval"),
  "ToolApprovalRoute",
);
const LazyMachinesRoute = lazyRouteComponent(() => import("@/routes/machines"), "MachinesRoute");
const LazyThisComputerRoute = lazyRouteComponent(
  () => import("@/routes/this-computer"),
  "ThisComputerRoute",
);
const LazyInsightsRoute = lazyRouteComponent(() => import("@/routes/insights"), "InsightsRoute");
const LazyOrgSettingsRoute = lazyRouteComponent(
  () => import("@/routes/org-settings"),
  "OrgSettingsRoute",
);
const LazyResetPasswordRoute = lazyRouteComponent(
  () => import("@/routes/reset-password"),
  "ResetPasswordRoute",
);
const LazySharedSessionRoute = lazyRouteComponent(
  () => import("@/routes/shared-session"),
  "SharedSessionRoute",
);
const LazyExcelAddinRoute = lazyRouteComponent(
  () => import("@/routes/excel-addin"),
  "ExcelAddinRoute",
);
const LazyDesktopReturnRoute = lazyRouteComponent(
  () => import("@/routes/desktop-return"),
  "DesktopReturnRoute",
);
const LazyConnectContinueRoute = lazyRouteComponent(
  () => import("@/routes/connect-continue"),
  "ConnectContinueRoute",
);
const LazySetupAccountRoute = lazyRouteComponent(
  () => import("@/routes/setup-account"),
  "SetupAccountRoute",
);
const LazyAccountAuthRoute = lazyRouteComponent(
  () => import("@/routes/account-auth"),
  "AccountAuthRoute",
);
const LazyPersonalSecurityRoute = lazyRouteComponent(
  () => import("@/routes/personal-security"),
  "PersonalSecurityRoute",
);
const LazyConfirmPasskeyRoute = lazyRouteComponent(
  () => import("@/routes/confirm-passkey"),
  "ConfirmPasskeyRoute",
);
const LazyNativeSignInRoute = lazyRouteComponent(
  () => import("@/routes/native-sign-in"),
  "NativeSignInRoute",
);
const LazyConsoleSignInRoute = lazyRouteComponent(
  () => import("@/routes/console-sign-in"),
  "ConsoleSignInRoute",
);
const LazySiteAuthorizeRoute = lazyRouteComponent(
  () => import("@/routes/site-auth"),
  "SiteAuthorizeRoute",
);
const LazyOnboardingPreviewRoute = lazyRouteComponent(
  () => import("@/routes/onboarding-preview"),
  "OnboardingPreviewRoute",
);
const LazySubscriptionPlansPreview = lazyRouteComponent(
  () => import("@/dev/subscription-plans-preview"),
  "SubscriptionPlansPreview",
);
const LazyOwnSubscriptionPlanPreview = lazyRouteComponent(
  () => import("@/dev/own-subscription-plan-preview"),
  "OwnSubscriptionPlanPreview",
);
const LazyConnectReturnPreview = lazyRouteComponent(
  () => import("@/dev/connect-return-preview"),
  "ConnectReturnPreview",
);
const LazyRigsRoute = lazyRouteComponent(() => import("@/routes/rigs"), "RigsRoute");
const LazyReadOnlyChatsRoute = lazyRouteComponent(
  () => import("@/routes/read-only-chats"),
  "ReadOnlyChatsRoute",
);
const inboxRouteModule = warmablePageImport(() => import("@/routes/inbox"));
const LazyInboxRoute = lazyRouteComponent(inboxRouteModule, "InboxRoute");
const LazyRigDetailRoute = lazyRouteComponent(
  () => import("@/routes/rig-detail"),
  "RigDetailRoute",
);
const automationsRouteModule = warmablePageImport(() => import("@/routes/automations"));
const LazyAutomationsRoute = lazyRouteComponent(automationsRouteModule, "AutomationsRoute");
const meetingsRouteModule = warmablePageImport(() => import("@/routes/meetings"));
const LazyMeetingsRoute = lazyRouteComponent(meetingsRouteModule, "MeetingsRoute");
const LazyMeetingDetailRoute = lazyRouteComponent(meetingsRouteModule, "MeetingDetailRoute");
const LazyAutomationDetailRoute = lazyRouteComponent(
  automationsRouteModule,
  "AutomationDetailRoute",
);
const LazyAutomationFormRoute = lazyRouteComponent(automationsRouteModule, "AutomationFormRoute");
const LazyEventSourcesRoute = lazyRouteComponent(automationsRouteModule, "EventSourcesRoute");
const LazyEventSourceNewRoute = lazyRouteComponent(automationsRouteModule, "EventSourceNewRoute");
const LazyEventSourceDetailRoute = lazyRouteComponent(
  automationsRouteModule,
  "EventSourceDetailRoute",
);
const LazyAutomationTemplatesRoute = lazyRouteComponent(
  automationsRouteModule,
  "AutomationTemplatesRoute",
);
const agentsRouteModule = warmablePageImport(() => import("@/routes/agents"));
const LazyAgentsRoute = lazyRouteComponent(agentsRouteModule, "AgentsRoute");
const LazyEnableRoute = lazyRouteComponent(() => import("@/routes/enable"), "EnableRoute");
const LazyAgentRoute = lazyRouteComponent(agentsRouteModule, "AgentRoute");
const LazyNewAgentRoute = lazyRouteComponent(agentsRouteModule, "NewAgentRoute");
const LazyAgentSetupRoute = lazyRouteComponent(agentsRouteModule, "AgentSetupRoute");
const LazyEditAgentRoute = lazyRouteComponent(agentsRouteModule, "EditAgentRoute");
const LazyAgentSettingsRoute = lazyRouteComponent(agentsRouteModule, "AgentSettingsRoute");
const LazyReadyMadeAgentRoute = lazyRouteComponent(agentsRouteModule, "ReadyMadeAgentRoute");
const LazyAgentSlackIntroRoute = lazyRouteComponent(agentsRouteModule, "AgentSlackIntroRoute");
const sessionRouteModule = warmablePageImport(() => import("@/routes/session-route"));
const LazySessionRoute = lazyRouteComponent(sessionRouteModule, "SessionRoute");
const LazyPlaygroundRoute = lazyRouteComponent(
  () => import("@/routes/playground"),
  "PlaygroundRoute",
);
const LazySessionDeepLinkRoute = lazyRouteComponent(
  () => import("@/routes/session-deep-link"),
  "SessionDeepLinkRoute",
);
const sessionsIndexRouteModule = warmablePageImport(
  () => import("@opengeni/react/app/routes/sessions-index"),
);
const LazySessionsIndexRoute = lazyRouteComponent(sessionsIndexRouteModule, "SessionsIndexRoute");
const LazyWorkspaceSettingsRoute = lazyRouteComponent(
  () => import("@/routes/workspace-settings"),
  "WorkspaceSettingsRoute",
);
const workspaceStateRouteModule = warmablePageImport(() => import("@/routes/workspace-state"));
const LazyWorkspaceStateRoute = lazyRouteComponent(
  workspaceStateRouteModule,
  "WorkspaceStateRoute",
);
const artifactsRouteModule = warmablePageImport(
  () => import("@opengeni/react/app/routes/artifacts"),
);
const LazyArtifactsRoute = lazyRouteComponent(artifactsRouteModule, "ArtifactsRoute");
const appsRouteModule = warmablePageImport(() => import("@opengeni/react/app/routes/apps"));
const LazyAppsRoute = lazyRouteComponent(appsRouteModule, "AppsRoute");
// The web app's own apps (Meetings) on the Apps page, loaded with it.
const LazyBuiltInApps = lazy(() =>
  import("@/components/apps/built-in-apps").then((module) => ({ default: module.BuiltInApps })),
);
const LazySiteViewRoute = lazyRouteComponent(
  () => import("@opengeni/react/app/routes/site-view"),
  "SiteViewRoute",
);
const LazyRetainedArtifactRoute = lazyRouteComponent(
  () => import("@opengeni/react/app/routes/retained-artifact"),
  "RetainedArtifactRoute",
);
const LazyRetainedFileView = lazyRouteComponent(
  () => import("@opengeni/react/app/routes/retained-artifact"),
  "RetainedFileView",
);
const LazyIdentityLinkRoute = lazyRouteComponent(
  () => import("@/routes/identity-link"),
  "IdentityLinkRoute",
);
const LazyEditableArtifactRoute = lazyRouteComponent(
  () => import("@/routes/editable-artifact"),
  "EditableArtifactRoute",
);
const LazyWorkspaceShellRoute = lazyRouteComponent(
  () => import("@/routes/workspace"),
  "WorkspaceShellRoute",
);
const LazyComposerChromeGalleryRoute = lazyRouteComponent(
  () => import("@/routes/composer-chrome"),
  "ComposerChromeGalleryRoute",
);
const LazyDevSessionTimelineRoute = lazyRouteComponent(
  () => import("@/routes/dev-session-timeline"),
  "DevSessionTimelineRoute",
);
const LazyConsoleShellRoute = lazyRouteComponent(
  () => import("@/routes/console/shell"),
  "ConsoleShellRoute",
);
const LazyConsoleOverviewRoute = lazyRouteComponent(
  () => import("@/routes/console/overview"),
  "ConsoleOverviewRoute",
);
const LazyConsoleSessionsRoute = lazyRouteComponent(
  () => import("@/routes/console/sessions"),
  "ConsoleSessionsRoute",
);
const LazyConsoleSessionRoute = lazyRouteComponent(
  () => import("@/routes/console/session-detail"),
  "ConsoleSessionRoute",
);
const LazyConsoleWorkspacesRoute = lazyRouteComponent(
  () => import("@/routes/console/workspaces"),
  "ConsoleWorkspacesRoute",
);
const LazyConsoleApiKeysRoute = lazyRouteComponent(
  () => import("@/routes/console/api-keys"),
  "ConsoleApiKeysRoute",
);
const LazyConsoleNewApiKeyRoute = lazyRouteComponent(
  () => import("@/routes/console/api-keys"),
  "ConsoleNewApiKeyRoute",
);
const LazyConsoleAgentsRoute = lazyRouteComponent(
  () => import("@/routes/console/agents"),
  "ConsoleAgentsRoute",
);
const LazyConsoleNewAgentRoute = lazyRouteComponent(
  () => import("@/routes/console/agents"),
  "ConsoleNewAgentRoute",
);
const LazyConsoleAgentRoute = lazyRouteComponent(
  () => import("@/routes/console/agent-detail"),
  "ConsoleAgentRoute",
);
const LazyConsoleToolServersRoute = lazyRouteComponent(
  () => import("@/routes/console/tool-servers"),
  "ConsoleToolServersRoute",
);
const LazyConsoleNewToolServerRoute = lazyRouteComponent(
  () => import("@/routes/console/tool-servers"),
  "ConsoleNewToolServerRoute",
);
const LazyConsoleToolServerRoute = lazyRouteComponent(
  () => import("@/routes/console/tool-servers"),
  "ConsoleToolServerRoute",
);
const LazyConsoleMembersRoute = lazyRouteComponent(
  () => import("@/routes/console/organization-pages"),
  "ConsoleMembersRoute",
);
const LazyConsoleUsageRoute = lazyRouteComponent(
  () => import("@/routes/console/organization-pages"),
  "ConsoleUsageRoute",
);
const LazyConsoleSettingsRoute = lazyRouteComponent(
  () => import("@/routes/console/settings"),
  "ConsoleSettingsRoute",
);

const rootRoute = createRootRoute({
  // On a Console host, an in-app link into the app (a workspace, a chat, the
  // organization settings) opens the matching Console page instead.
  beforeLoad: ({ location, preload, abortController }) => {
    if (typeof window === "undefined") return;
    const target = consoleHostRedirectPath(
      window.location.hostname,
      location.pathname,
      location.searchStr,
    );
    if (target) throw redirect({ href: target, replace: true });
    // A stylesheet a page warm-up missed is fetched again before the next page
    // draws (for a moment at most): many pages and panels share it, and Vite
    // never asks again. Which pages need it isn't known here, so an outage
    // never reloads (the page whose own warm-up missed it does that). Only a
    // stylesheet the server no longer has, from an older build, makes this
    // navigation the tab's one recovery reload.
    const { signal } = abortController;
    const restoring = restoreMissedStylesheets(preload ? undefined : { signal });
    if (!restoring) return;
    return restoring.then((outcome) => {
      // A navigation replaced by another must not spend the one reload.
      if (outcome !== "gone" || preload || signal.aborted) return;
      const storage = availableSessionStorage(window);
      if (storage && claimVitePreloadRecovery(storage, currentViteBuildId(document)))
        throw redirect({ href: location.href, reloadDocument: true });
    });
  },
  component: RootRouteComponent,
  errorComponent: RootRouteErrorPanel,
  notFoundComponent: NotFoundPanel,
});
const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  validateSearch: (search: Record<string, unknown>): RootWorkspaceSearch =>
    parseRootWorkspaceSearch(search),
  component: RootIndexRoute,
});
const sessionDeepLinkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "sessions/$sessionId",
  component: SessionDeepLink,
});
const identityLinkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "identity-links/$linkId",
  validateSearch: (search: Record<string, unknown>): { organization?: string } =>
    typeof search.organization === "string" && /^[0-9a-f-]{36}$/i.test(search.organization)
      ? { organization: search.organization }
      : {},
  component: IdentityLink,
});
// Stripe return target: the billing portal's default return, and checkouts
// made before they defaulted to the checkout-complete page. This top-level
// route forwards the shopper onto their default workspace's organization
// billing (where the balance lives) so the redirect resolves instead of
// hitting the not-found page. A card verification return names its
// organization, and opens that organization's Billing instead.
const billingReturnRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "billing",
  validateSearch: (
    search: Record<string, unknown>,
  ): { checkout?: CheckoutOutcome; cardAccount?: string } => {
    const checkout = parseCheckoutOutcome(search);
    const cardAccount = search[CARD_VERIFICATION_RETURN_QUERY.account];
    return {
      ...(checkout ? { checkout } : {}),
      ...(typeof cardAccount === "string" && cardAccount ? { cardAccount } : {}),
    };
  },
  component: BillingReturnRoute,
});
// Integration callbacks whose state names no workspace land here (see the API's
// INTEGRATIONS_FALLBACK_PATH); forward them to the current workspace's Plugins.
const integrationsReturnRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "integrations",
  component: LazyIntegrationsReturnRoute,
});
// Self-hosted device-flow APPROVE page (design 11 §B). Top-level (sibling of
// /billing, NOT workspace-scoped): the agent prints `${origin}/device?user_code=…`
// when it starts an enrollment; the page resolves the owning workspace from the
// code via `lookupDeviceEnrollment`, so no workspace lives in the URL.
// Where an agent's sign-in to the organization MCP server lands: the person
// picks the organization, what the agent can do and where (/v1/mcp OAuth).
const teamsConnectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "teams/connect",
  component: LazyTeamsConnectRoute,
});
const connectAgentRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "connect-agent",
  validateSearch: (search: Record<string, unknown>): { request?: string; authorize?: string } => ({
    ...(typeof search.request === "string" && search.request ? { request: search.request } : {}),
    ...(typeof search.authorize === "string" && search.authorize
      ? { authorize: search.authorize }
      : {}),
  }),
  component: ConnectAgent,
});
const deviceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "device",
  validateSearch: (search: Record<string, unknown>): { user_code?: string } =>
    typeof search.user_code === "string" && search.user_code ? { user_code: search.user_code } : {},
  component: Device,
});
// Password-reset completion page. Top-level and PUBLIC: the emailed link
// (`<PUBLIC_BASE_URL>/reset-password?token=…`) is opened by a signed-out user,
// so `RootRouteComponent` renders this route ahead of the auth gate (see the
// `isPublicAuthRoute` branch there). Only `token` is read from the query.
const resetPasswordRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "reset-password",
  validateSearch: (search: Record<string, unknown>): { token?: string } =>
    typeof search.token === "string" && search.token ? { token: search.token } : {},
  component: ResetPassword,
});
const accountDeletionRequestedRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "account-deletion-requested",
  component: lazyRouteComponent(
    () => import("./routes/account-deletion-requested"),
    "AccountDeletionRequested",
  ),
});
// A chat someone shared with a link. PUBLIC, like `/reset-password`: the
// person opening it usually isn't signed in and may have no account.
const sharedSessionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "share/$shareId",
  component: SharedSession,
});
// How to add the Excel add-in. PUBLIC, like `/reset-password`: agents and
// colleagues send this link to people who may not be signed in.
const excelAddinRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: EXCEL_ADDIN_PATH.slice(1),
  component: LazyExcelAddinRoute,
});
// Where a sign-in started in the desktop app lands in the person's browser:
// hand them back to the app. PUBLIC, like `/reset-password`.
const desktopReturnRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: DESKTOP_APP_RETURN_PATH.slice(1),
  component: LazyDesktopReturnRoute,
});
// A sign-in started in the desktop app that came back to a browser signed in
// to no one: the auth gate signs the browser in, then it finishes. NOT public.
const connectContinueRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: OAUTH_SIGN_IN_TO_FINISH_PATH.slice(1),
  component: LazyConnectContinueRoute,
});
const setupAccountRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "setup-account",
  component: SetupAccount,
});
const accountAuthRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "account-auth",
  validateSearch: (
    search: Record<string, unknown>,
  ): { transaction?: string; social?: "complete" | "error" } => ({
    ...(typeof search.transaction === "string" ? { transaction: search.transaction } : {}),
    ...(search.social === "complete" || search.social === "error" ? { social: search.social } : {}),
  }),
  component: AccountAuth,
});
const personalSecurityRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "settings/security",
  component: LazyPersonalSecurityRoute,
});
// Where the desktop app sends the person's browser to confirm an admin change
// with their passkey, since passkey prompts can't open in the app itself.
const confirmPasskeyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: PASSKEY_STEP_UP_HANDOFF_PATH.slice(1),
  component: LazyConfirmPasskeyRoute,
});
// Where the Opengeni phone app's sign-in opens in the system auth browser:
// sign in with any web method, then allow the device (code + PKCE).
const nativeSignInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "native-sign-in",
  validateSearch: (search: Record<string, unknown>): NativeSignInSearch => {
    const text = (key: string) =>
      typeof search[key] === "string" && search[key] ? { [key]: search[key] } : {};
    return {
      ...text("redirect_uri"),
      ...text("code_challenge"),
      ...text("state"),
      ...text("device_name"),
      ...text("relay"),
      ...(isNativeAppPlatform(search.platform) ? { platform: search.platform } : {}),
    };
  },
  component: NativeSignIn,
});
// The Opengeni phone app's in-app viewers for a Site and for a document,
// spreadsheet or presentation: the Site or editor alone, without the web app's
// rail or header (the app draws its own). The app signs its web view in with
// the device session. `?page=` opens an app at one of its pages (a sidebar
// link's path).
const nativeSiteViewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "native-view/workspaces/$workspaceId/sites/$siteId",
  validateSearch: (search: Record<string, unknown>): { page?: string | undefined } => ({
    page: siteViewSearch(search).page,
  }),
  component: NativeSiteView,
});
const nativeEditableArtifactViewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "native-view/workspaces/$workspaceId/artifacts/editable/$artifactId",
  component: NativeEditableArtifactView,
});
// A saved file alone (an HTML file shows as its page), for the app's viewer.
const nativeRetainedFileViewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "native-view/workspaces/$workspaceId/artifacts/files/$artifactId",
  component: NativeRetainedFileView,
});
// Where Opengeni Console, on its own host, sends a signed-out person: sign in
// here if needed, then go back to Console with a one-time code (code + PKCE).
const consoleSignInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "console-sign-in",
  validateSearch: parseConsoleSignInSearch,
  component: ConsoleSignIn,
});
// Where a published Site's gateway sends a viewer to sign in: confirm the
// Site and account, then hand the gateway a one-time code (code + PKCE).
const siteAuthorizeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "site-auth/authorize",
  validateSearch: siteAuthSearch,
  component: SiteAuthorize,
});
// DEV-only visual harness for the Session composer chrome stack (queue / goal /
// agents / composer). Public so it needs no live auth or session; omitted from
// production route trees.
const composerChromeGalleryRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "dev/composer-chrome",
  component: ComposerChromeGallery,
});
const onboardingPreviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "dev/onboarding",
  component: LazyOnboardingPreviewRoute,
});
const subscriptionPlansPreviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "dev/subscription-plans",
  component: LazySubscriptionPlansPreview,
});
const ownSubscriptionPlanPreviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "dev/own-subscription-plan",
  component: LazyOwnSubscriptionPlanPreview,
});
const connectReturnPreviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "dev/connect-return",
  component: LazyConnectReturnPreview,
});
// DEV-only: production MessageTimeline replaying deterministic scenarios (native parity reference).
const devSessionTimelineRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "dev/session-timeline",
  component: LazyDevSessionTimelineRoute,
});
// DEV-only: full-height session column (timeline, status stack, composer) for
// composer-stack screenshots and measurements. Created only in development so
// its fixtures are never emitted into a production build.
const composerStackPreviewRoute = import.meta.env.DEV
  ? createRoute({
      getParentRoute: () => rootRoute,
      path: "dev/composer-stack",
      component: lazyRouteComponent(
        () => import("@/routes/composer-stack"),
        "ComposerStackPreviewRoute",
      ),
    })
  : null;
// DEV-only component studio. Created only in development so the kit chunk is
// never emitted into a production build.
const uiKitRoute = import.meta.env.DEV
  ? createRoute({
      getParentRoute: () => rootRoute,
      path: "dev/ui-kit",
      component: lazyRouteComponent(() => import("@/dev/ui-kit"), "UiKitRoute"),
    })
  : null;
// Opengeni Console: the organization surface for products that embed
// Opengeni. Its own frame (no chat rail); every page keeps `?org`.
const consoleRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "console",
  validateSearch: parseConsoleSearch,
  component: LazyConsoleShellRoute,
});
const consoleIndexRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "/",
  component: LazyConsoleOverviewRoute,
});
const consoleSessionsRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "sessions",
  validateSearch: parseConsoleSessionsSearch,
  component: LazyConsoleSessionsRoute,
});
const consoleSessionRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "sessions/$workspaceId/$sessionId",
  component: LazyConsoleSessionRoute,
});
const consoleWorkspacesRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "workspaces",
  component: LazyConsoleWorkspacesRoute,
});
const consoleApiKeysRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "api-keys",
  component: LazyConsoleApiKeysRoute,
});
const consoleNewApiKeyRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "api-keys/new",
  component: LazyConsoleNewApiKeyRoute,
});
const consoleAgentsRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "agents",
  component: LazyConsoleAgentsRoute,
});
const consoleNewAgentRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "agents/new",
  component: LazyConsoleNewAgentRoute,
});
const consoleAgentRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "agents/$agentId",
  validateSearch: parseConsoleAgentSearch,
  component: LazyConsoleAgentRoute,
});
const consoleToolServersRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "tool-servers",
  component: LazyConsoleToolServersRoute,
});
const consoleNewToolServerRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "tool-servers/new",
  component: LazyConsoleNewToolServerRoute,
});
const consoleToolServerRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "tool-servers/$serverKey",
  component: LazyConsoleToolServerRoute,
});
const consoleMembersRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "members",
  validateSearch: parseConsoleMembersSearch,
  component: LazyConsoleMembersRoute,
});
const consoleUsageRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "usage",
  validateSearch: parseConsoleUsageSearch,
  component: LazyConsoleUsageRoute,
});
const consoleSettingsRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "settings",
  component: LazyConsoleSettingsRoute,
});
const workspaceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "workspaces/$workspaceId",
  // Start the shell's code with the page's other chunks, not after the router
  // has matched and rendered; rendering is unchanged.
  beforeLoad: () => {
    preloadPage(LazyWorkspaceShellRoute);
  },
  component: WorkspaceShell,
});
const workspaceIndexRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "/",
  component: WorkspaceIndexRedirect,
});
// Legacy URL from the previous console layout.
const workspaceAgentRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agent",
  component: WorkspaceIndexRedirect,
});
// The "For you" feed was retired. Attention now lives in the sessions rail
// ("Needs you" view), so its old links land on sessions.
const workspaceRetiredPriorityRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "priority",
  component: WorkspaceIndexRedirect,
});
const workspaceSessionsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "sessions",
  validateSearch: (search: Record<string, unknown>): ComposerLaunchSearch =>
    parseComposerLaunchSearch(search),
  beforeLoad: () => {
    preloadPage(LazySessionsIndexRoute);
  },
  component: SessionsIndex,
});
const workspaceSessionRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "sessions/$sessionId",
  // The chat's code is its own chunk group: start fetching it with the
  // workspace shell's, not after the shell has loaded and rendered. This only
  // starts the download; the page renders exactly as before.
  beforeLoad: () => {
    preloadPage(LazySessionRoute);
  },
  validateSearch: (search: Record<string, unknown>): ComposerLaunchSearch & SessionSearchRoute => ({
    ...parseComposerLaunchSearch(search),
    ...parseSessionSearchRoute(search),
  }),
  component: SessionView,
});
const workspaceSecretsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "secrets",
  // The list, each vault and each item share one component, so moving between
  // them never re-reads the vaults. The child routes only match the URL.
  component: Secrets,
});
const workspaceSecretsIndexRoute = createRoute({
  getParentRoute: () => workspaceSecretsRoute,
  path: "/",
  validateSearch: (search: Record<string, unknown>): SecretsIndexSearch =>
    parseSecretsIndexSearch(search),
});
const workspaceSecretsVaultRoute = createRoute({
  getParentRoute: () => workspaceSecretsRoute,
  path: "$vaultId",
  validateSearch: (
    search: Record<string, unknown>,
  ): { view?: "availability" | "new-item"; type?: string } => ({
    ...(search.view === "availability" || search.view === "new-item" ? { view: search.view } : {}),
    ...(search.view === "new-item" && typeof search.type === "string" ? { type: search.type } : {}),
  }),
});
const workspaceSecretsItemRoute = createRoute({
  getParentRoute: () => workspaceSecretsRoute,
  path: "$vaultId/$itemId",
  validateSearch: (search: Record<string, unknown>): { view?: "edit" } =>
    search.view === "edit" ? { view: "edit" } : {},
});
const workspaceRigsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "rigs",
  validateSearch: (search: Record<string, unknown>): { view?: "new" } =>
    search.view === "new" ? { view: "new" } : {},
  component: Rigs,
});
const workspaceReadOnlyChatsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "archived",
  component: ReadOnlyChats,
});
// The Archived page was called Read-only chats; old links still land on it.
const workspaceLegacyReadOnlyChatsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "read-only-chats",
  component: LegacyReadOnlyChatsRedirect,
});
const workspaceInboxRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "inbox",
  component: Inbox,
});
const workspaceRigDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "rigs/$rigId",
  validateSearch: (search: Record<string, unknown>): { view?: "edit" | "edit-setup" } =>
    search.view === "edit" || search.view === "edit-setup" ? { view: search.view } : {},
  component: RigDetail,
});
const workspaceMachinesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "machines",
  component: Machines,
});
// A connected agent's link for approving one tool call (organization MCP tool_call).
const workspaceToolApprovalRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "tool-approval",
  component: ToolApproval,
});
// Settings > You > This computer: what Opengeni may do on the computer the
// desktop app runs on. `view=dictation` opens Dictation's own page.
const workspaceThisComputerRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "this-computer",
  validateSearch: (search: Record<string, unknown>): { view?: "dictation" } =>
    search.view === "dictation" ? { view: "dictation" } : {},
  component: LazyThisComputerRoute,
});
// Computer use was this page's earlier name; its links (and #dictation) still open it.
const workspaceComputerUseRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "computer-use",
  beforeLoad: ({ params, location }) => {
    throw redirect({
      to: "/workspaces/$workspaceId/this-computer",
      params: { workspaceId: params.workspaceId },
      search: thisComputerSearchForOldLink(location.hash),
      replace: true,
    });
  },
});
const workspaceInsightsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "insights",
  // Insights filters pass as strings (the lazy chunk validates their values);
  // `from` is set when opened from Organization settings > Billing.
  validateSearch: (search: Record<string, unknown>): InsightsRawSearch & ReturnToSearch => ({
    ...Object.fromEntries(
      INSIGHTS_SEARCH_KEYS.flatMap((key) =>
        typeof search[key] === "string" ? [[key, search[key]]] : [],
      ),
    ),
    ...parseReturnTo(search),
  }),
  component: Insights,
});
/** `?section=` names a Capabilities tab; `?kind=` narrows Ready-made. */
function capabilitiesSearch(search: Record<string, unknown>): ReturnToSearch & {
  section?: CapabilitiesSection;
  kind?: ReadyMadeKind;
} {
  const section = capabilitiesSectionFromSearch(search.section);
  const kind = section === "ready-made" ? readyMadeKindFromSearch(search.kind) : undefined;
  return { ...(section ? { section } : {}), ...(kind ? { kind } : {}), ...parseReturnTo(search) };
}
const workspaceCapabilitiesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "plugins",
  validateSearch: capabilitiesSearch,
  component: Capabilities,
});
const workspaceLegacyCapabilitiesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "capabilities",
  validateSearch: capabilitiesSearch,
  component: CapabilitiesLegacyRedirect,
});
const AUTOMATIONS_SEARCH_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
type AutomationsSearch = ReturnToSearch & {
  sourceSessionId?: string;
  taskId?: string;
  targetSessionId?: string;
};
function automationsSearch(search: Record<string, unknown>): AutomationsSearch {
  return {
    ...parseReturnTo(search),
    ...(typeof search.sourceSessionId === "string" &&
    AUTOMATIONS_SEARCH_UUID.test(search.sourceSessionId)
      ? { sourceSessionId: search.sourceSessionId }
      : {}),
    ...(typeof search.targetSessionId === "string" &&
    AUTOMATIONS_SEARCH_UUID.test(search.targetSessionId)
      ? { targetSessionId: search.targetSessionId }
      : {}),
    // Set when arriving from a session that an automation started, so the page
    // can reveal that one automation instead of leaving the reader to find it.
    ...(typeof search.taskId === "string" && AUTOMATIONS_SEARCH_UUID.test(search.taskId)
      ? { taskId: search.taskId }
      : {}),
  };
}
// Template ids and source kinds are only shape-checked here; the pages ignore
// one they don't know, so the router never keeps a second list of them.
const AUTOMATIONS_SEARCH_SLUG = /^[a-z][a-z0-9-]{0,39}$/u;
type NewAutomationSearch = AutomationReturnSearch & {
  template?: string;
  from?: string;
  sourceSessionId?: string;
  /** Start with a trigger on this event source. */
  source?: string;
  /** Each run is a chat with this agent (its "Starts when"). */
  agent?: string;
  /** Start from this one of the agent's suggested triggers. */
  agentTrigger?: number;
  /** Start from this common trigger (`commonAgentTriggers()`). */
  agentCommonTrigger?: CommonAgentTrigger["key"];
  /** Cancel and Save go back to the agent's page. Needs `agent`. */
  returnTo?: "agent";
};
function newAutomationSearch(search: Record<string, unknown>): NewAutomationSearch {
  return {
    ...automationPageReturn(search),
    // A built-in template's id, or the id of one saved in the workspace.
    ...(typeof search.template === "string" &&
    (AUTOMATIONS_SEARCH_SLUG.test(search.template) || AUTOMATIONS_SEARCH_UUID.test(search.template))
      ? { template: search.template }
      : {}),
    ...(typeof search.from === "string" && AUTOMATIONS_SEARCH_UUID.test(search.from)
      ? { from: search.from }
      : {}),
    ...(typeof search.sourceSessionId === "string" &&
    AUTOMATIONS_SEARCH_UUID.test(search.sourceSessionId)
      ? { sourceSessionId: search.sourceSessionId }
      : {}),
    ...(typeof search.source === "string" && AUTOMATIONS_SEARCH_UUID.test(search.source)
      ? { source: search.source }
      : {}),
    ...(typeof search.agent === "string" && AUTOMATIONS_SEARCH_UUID.test(search.agent)
      ? { agent: search.agent }
      : {}),
    ...(Number.isInteger(Number(search.agentTrigger)) &&
    Number(search.agentTrigger) >= 0 &&
    Number(search.agentTrigger) < 10
      ? { agentTrigger: Number(search.agentTrigger) }
      : {}),
    ...(COMMON_AGENT_TRIGGER_KEYS.some((key) => key === search.agentCommonTrigger)
      ? { agentCommonTrigger: search.agentCommonTrigger as CommonAgentTrigger["key"] }
      : {}),
    ...(search.returnTo === "agent" ? { returnTo: "agent" as const } : {}),
  };
}
const workspaceAutomationsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "automations",
  validateSearch: automationsSearch,
  component: Automations,
});
const workspaceAutomationNewRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "automations/new",
  validateSearch: newAutomationSearch,
  component: AutomationNew,
});
const workspaceAutomationDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "automations/$automationId",
  validateSearch: automationPageReturn,
  component: AutomationDetail,
});
const workspaceAutomationEditRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "automations/$automationId/edit",
  validateSearch: automationPageReturn,
  component: AutomationEdit,
});
const workspaceEventSourcesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "automations/sources",
  validateSearch: automationPageReturn,
  component: EventSources,
});
const workspaceEventSourceNewRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "automations/sources/new",
  validateSearch: (
    search: Record<string, unknown>,
  ): AutomationReturnSearch & { kind?: string } => ({
    ...automationPageReturn(search),
    ...(typeof search.kind === "string" && AUTOMATIONS_SEARCH_SLUG.test(search.kind)
      ? { kind: search.kind }
      : {}),
  }),
  component: EventSourceNew,
});
const workspaceEventSourceDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "automations/sources/$sourceId",
  validateSearch: automationPageReturn,
  component: EventSourceDetail,
});
const workspaceAutomationTemplatesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "automations/templates",
  validateSearch: automationPageReturn,
  component: AutomationTemplates,
});
const workspaceAgentsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agents",
  component: Agents,
});
// Get started was retired for onboarding's first-agent step and the Agents
// page; its links (bookmarks, sidebar links, a Connect step returning after a
// sign-in) open the matching guided setup, Enable step or Agents.
const workspaceGetStartedRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "get-started",
  // Loaded only when a Get started link is opened, not with every page.
  beforeLoad: async ({ params, search }) => {
    const { getStartedRedirectHref } = await import("@/components/enable/enable-setup");
    throw redirect({
      href: getStartedRedirectHref(params.workspaceId, search as Record<string, unknown>),
      replace: true,
    });
  },
});
// Enable: one ready-made agent (?agent=) or app (?app=), opened on a step (?step=).
const workspaceEnableRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "enable",
  validateSearch: (search: Record<string, unknown>): EnableSearch => parseEnableSearch(search),
  component: Enable,
});
const workspaceAgentNewRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agents/new",
  validateSearch: (search: Record<string, unknown>): { sourceSessionId?: string } =>
    typeof search.sourceSessionId === "string" && search.sourceSessionId.length > 0
      ? { sourceSessionId: search.sourceSessionId }
      : {},
  component: AgentNew,
});
const AGENT_TEMPLATE_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const workspaceAgentSetupRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agents/setup",
  validateSearch: (
    search: Record<string, unknown>,
  ): { template?: string; describe?: string; resume?: string; model?: string; effort?: string } => {
    if (typeof search.template === "string" && AGENT_TEMPLATE_KEY.test(search.template)) {
      // An onboarding checkout returns with the credits model it paid for;
      // the setup chat uses it only while the workspace can run it.
      const model = typeof search.model === "string" ? search.model.trim().slice(0, 200) : "";
      const effort = typeof search.effort === "string" ? search.effort.slice(0, 32) : "";
      return {
        template: search.template,
        ...(model ? { model } : {}),
        ...(model && effort ? { effort } : {}),
      };
    }
    if (typeof search.describe === "string" && search.describe.trim())
      return { describe: search.describe.slice(0, 2000) };
    // A described setup back from Connect; its description waits in this tab.
    if (typeof search.resume === "string" && /^[A-Za-z0-9_-]{8,64}$/u.test(search.resume))
      return { resume: search.resume };
    return {};
  },
  component: AgentSetup,
});
const workspaceAgentDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agents/$agentId",
  component: AgentDetail,
});
const workspaceAgentEditRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agents/$agentId/edit",
  component: AgentEdit,
});
const workspaceAgentSettingsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agents/$agentId/settings",
  component: AgentSettings,
});
const workspaceReadyMadeAgentRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agents/ready-made/$templateKey",
  component: ReadyMadeAgent,
});
const workspaceAgentIntroRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agents/$agentId/introduce/$connectionId",
  component: AgentIntro,
});
// Bot templates became agents; old links land on Agents.
const workspaceBotTemplatesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "bot-templates",
  component: BotTemplatesRedirect,
});
// Automations were called Schedules; their links in old messages and
// bookmarks still land on the same page.
const workspaceLegacySchedulesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "schedules",
  validateSearch: automationsSearch,
  component: LegacySchedulesRedirect,
});
const workspaceLegacyScheduleNewRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "schedules/new",
  validateSearch: newAutomationSearch,
  component: LegacyScheduleNewRedirect,
});
const workspaceLegacyScheduleDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "schedules/$automationId",
  component: LegacyScheduleDetailRedirect,
});
const workspaceLegacyScheduleEditRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "schedules/$automationId/edit",
  component: LegacyScheduleEditRedirect,
});
const workspaceMeetingsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "meetings",
  component: Meetings,
});
const workspaceMeetingDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "meetings/$recordingId",
  component: MeetingDetail,
});
const workspacePlaygroundRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "playground",
  component: Playground,
});
const workspaceDocumentsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "documents",
  // Old Documents links (and `?memory=<id>` bookmarks) open Knowledge.
  validateSearch: (
    search: Record<string, unknown>,
  ): { memory?: string; from?: "brain"; authority?: DocumentAuthorityKind } => ({
    ...(typeof search.memory === "string" ? { memory: search.memory } : {}),
    ...(search.from === "brain" ? { from: "brain" as const } : {}),
    ...(search.authority === "organization" ||
    search.authority === "workspace" ||
    search.authority === "personal"
      ? { authority: search.authority }
      : {}),
  }),
  component: Documents,
});
const workspaceMemoryRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "memory",
  // Memory is Knowledge now: `?memory=<id>` (from a timeline step) opens that entry.
  validateSearch: (search: Record<string, unknown>): { memory?: string; from?: "brain" } => ({
    ...(typeof search.memory === "string" ? { memory: search.memory } : {}),
    ...(search.from === "brain" ? { from: "brain" as const } : {}),
  }),
  component: Memory,
});
const workspaceSettingsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "settings",
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    section?: WorkspaceSettingsSection | "plugins";
    account?: string;
    view?: ModelsView | AccessUrlView | DeveloperView | "agent-defaults" | "meetings";
    key?: string;
    member?: string;
    webhook?: string;
    cloud?: CloudIdentityCloud;
    identity?: string;
  } & ReturnToSearch => {
    // Older sections still parse: Members is Access, Danger zone lives in
    // General, and the Capabilities stub opens the Capabilities page.
    const section =
      search.section === "plugins" || search.section === "capabilities"
        ? ("plugins" as const)
        : (workspaceSettingsSectionFromSearch(search.section) ?? undefined);
    const account = section === "models" ? parseModelsAccount(search.account) : undefined;
    const view =
      section === "models"
        ? parseModelsView(search.view)
        : section === "developer"
          ? parseDeveloperView(search.view)
          : (section ?? "general") === "general" &&
              (search.view === "agent-defaults" || search.view === "meetings")
            ? search.view
            : undefined;
    const key = section === "api-keys" ? parseApiKeyParam(search.key) : undefined;
    const webhook = section === "developer" ? parseWebhookParam(search.webhook) : undefined;
    const cloud = section === "cloud" ? parseCloudParam(search.cloud) : undefined;
    const identity = cloud ? parseCloudIdentityParam(search.identity) : undefined;
    const access = section === "access" ? parseAccessSearch(search) : {};
    return {
      ...(section ? { section } : {}),
      ...(account ? { account } : {}),
      ...(view ? { view } : {}),
      ...(key ? { key } : {}),
      ...(webhook ? { webhook } : {}),
      ...(cloud ? { cloud } : {}),
      ...(identity ? { identity } : {}),
      ...access,
      ...parseReturnTo(search),
    };
  },
  component: WorkspaceSettings,
});
const workspaceStateRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "state",
  validateSearch: (search: Record<string, unknown>): KnowledgeSearch =>
    parseKnowledgeSearch(search),
  component: WorkspaceState,
});
const workspaceArtifactsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "artifacts",
  validateSearch: artifactReturnSearch,
  component: Artifacts,
});
// Apps: the apps here and the ready-made ones to add (docs/app-packages.md).
const workspaceAppsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "apps",
  validateSearch: artifactReturnSearch,
  component: Apps,
});
const workspaceArtifactDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  // A Site's details, by tab; without a tab it opens the Site view instead.
  path: "artifacts/$artifactId",
  validateSearch: artifactReturnSearch,
  component: ArtifactDetail,
});
// A Site with its conversations beside it, where it is edited live. Every
// way into a Site opens it: the rail, the Artifacts list, links and Edit with
// Opengeni (`?new`, a new conversation with its composer focused).
const workspaceSiteViewRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "sites/$siteId",
  validateSearch: siteViewSearch,
  component: SiteViewPage,
});
// An app opened from the sidebar, as a page: its own address after `apps/<id>/`
// (its query and fragment, rarely, in `?at=`, or the whole address where the
// router would tidy the path). The app itself is drawn by `AppPages` in the
// rail shell, which keeps the last few open, and which checks `at` where it
// reads it (`matchAppPage`): any string is kept here.
const workspaceAppPageRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "apps/$appId/$",
  validateSearch: (search: Record<string, unknown>): { at?: string } =>
    typeof search.at === "string" ? { at: search.at } : {},
  component: AppPageOutlet,
});
// The sidebar's links and groups: your own, and the workspace default for admins.
const workspaceSidebarRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "sidebar",
  component: SidebarCustomize,
});
const workspaceEditableArtifactRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "artifacts/editable/$artifactId",
  validateSearch: artifactReturnSearch,
  component: EditableArtifact,
});
const workspaceRetainedArtifactRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "artifacts/files/$artifactId",
  validateSearch: artifactReturnSearch,
  component: RetainedArtifact,
});
const workspaceOrganizationRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "organization",
  // `?checkout=success|cancelled` arrives via the /billing Stripe-return
  // redirect so the organization page can confirm the top-up.
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    checkout?: CheckoutOutcome;
    /** Stripe's session id on a same-tab return, so billing can celebrate its credits. */
    checkoutSession?: string;
    section?: OrganizationAdminSection;
    antigravity?: "connected" | "denied" | "failed";
    account?: string;
    view?: ModelsView | OrganizationView | DeveloperView | ConnectorView | "credits";
    person?: string;
    invitation?: string;
    workspace?: string;
    webhook?: string;
    agent?: string;
    issuer?: string;
    serviceAccount?: string;
    connector?: string;
  } & InsightsRawSearch &
    ReturnToSearch => {
    const checkout = parseCheckoutOutcome(search);
    const checkoutSession =
      checkout === "success" ? parseCheckoutSessionId(search.checkoutSession) : null;
    const requestedSection = parseOrganizationSection(search.section);
    // Connected agents moved from Developer to their own page; older links
    // (Connect an agent, an agent's page) still land on it.
    const section =
      requestedSection === "developer" &&
      (search.view === "connect-agent" || parseAgentParam(search.agent))
        ? ("agents" as const)
        : requestedSection;
    const account = section === "models" ? parseModelsAccount(search.account) : undefined;
    const view =
      section === "models"
        ? parseModelsView(search.view)
        : section === "people" || section === "workspaces"
          ? parseOrganizationView(search.view)
          : section === "developer"
            ? (parseOrganizationView(search.view) ?? parseDeveloperView(search.view))
            : section === "integrations"
              ? parseConnectorView(search.view)
              : undefined;
    const webhook = section === "developer" ? parseWebhookParam(search.webhook) : undefined;
    const agent = section === "agents" ? parseAgentParam(search.agent) : undefined;
    const issuer =
      section === "agents" && !agent ? parseAutoConnectIssuerParam(search.issuer) : undefined;
    const connector =
      section === "integrations" ? parseConnectorParam(search.connector) : undefined;
    const serviceAccount =
      section === "developer" ? parseServiceAccountParam(search.serviceAccount) : undefined;
    const person = section === "people" ? parseOrganizationRecordId(search.person) : undefined;
    const invitation =
      section === "people" ? parseOrganizationRecordId(search.invitation) : undefined;
    // Workspaces: the workspace whose page is open. Models: the workspace whose
    // model page is open, or that a page was opened from. Billing: the
    // workspace whose budget page is open.
    const workspace =
      section === "workspaces" || section === "models" || section === "billing"
        ? parseOrganizationRecordId(search.workspace)
        : undefined;
    return {
      ...(checkout ? { checkout } : {}),
      ...(checkoutSession ? { checkoutSession } : {}),
      ...(section ? { section } : {}),
      ...(section === "models" &&
      (search.antigravity === "connected" ||
        search.antigravity === "denied" ||
        search.antigravity === "failed")
        ? { antigravity: search.antigravity }
        : {}),
      ...(account ? { account } : {}),
      ...(view ? { view } : {}),
      ...(person ? { person } : {}),
      ...(invitation ? { invitation } : {}),
      ...(workspace ? { workspace } : {}),
      ...(webhook ? { webhook } : {}),
      ...(agent ? { agent } : {}),
      ...(issuer ? { issuer } : {}),
      ...(serviceAccount ? { serviceAccount } : {}),
      ...(connector ? { connector } : {}),
      ...(section === "insights"
        ? Object.fromEntries(
            INSIGHTS_SEARCH_KEYS.flatMap((key) =>
              // Organization usage has one extra view: where credits went.
              (key !== "view" || search[key] === "credits") && typeof search[key] === "string"
                ? [[key, search[key]]]
                : [],
            ),
          )
        : {}),
      ...parseReturnTo(search),
    };
  },
  component: Organization,
});
// Legacy URL: the old "account" surface is now "organization". Forward, keeping
// the checkout outcome so post-payment confirmations still land.
const workspaceAccountRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "account",
  validateSearch: (search: Record<string, unknown>): { checkout?: CheckoutOutcome } => {
    const checkout = parseCheckoutOutcome(search);
    return checkout ? { checkout } : {};
  },
  component: AccountRedirect,
});
const routeTree = rootRoute.addChildren([
  indexRoute,
  sessionDeepLinkRoute,
  billingReturnRoute,
  integrationsReturnRoute,
  deviceRoute,
  connectAgentRoute,
  teamsConnectRoute,
  resetPasswordRoute,
  accountDeletionRequestedRoute,
  sharedSessionRoute,
  excelAddinRoute,
  desktopReturnRoute,
  connectContinueRoute,
  identityLinkRoute,
  setupAccountRoute,
  accountAuthRoute,
  personalSecurityRoute,
  confirmPasskeyRoute,
  nativeSignInRoute,
  nativeSiteViewRoute,
  nativeEditableArtifactViewRoute,
  nativeRetainedFileViewRoute,
  consoleSignInRoute,
  siteAuthorizeRoute,
  ...(import.meta.env.DEV
    ? [
        composerChromeGalleryRoute,
        onboardingPreviewRoute,
        subscriptionPlansPreviewRoute,
        ownSubscriptionPlanPreviewRoute,
        connectReturnPreviewRoute,
        devSessionTimelineRoute,
      ]
    : []),
  ...(import.meta.env.DEV && composerStackPreviewRoute ? [composerStackPreviewRoute] : []),
  ...(import.meta.env.DEV && uiKitRoute ? [uiKitRoute] : []),
  consoleRoute.addChildren([
    consoleIndexRoute,
    consoleSessionsRoute,
    consoleSessionRoute,
    consoleWorkspacesRoute,
    consoleApiKeysRoute,
    consoleNewApiKeyRoute,
    consoleAgentsRoute,
    consoleNewAgentRoute,
    consoleAgentRoute,
    consoleToolServersRoute,
    consoleNewToolServerRoute,
    consoleToolServerRoute,
    consoleMembersRoute,
    consoleUsageRoute,
    consoleSettingsRoute,
  ]),
  workspaceRoute.addChildren([
    workspaceIndexRoute,
    workspaceAgentRoute,
    workspaceRetiredPriorityRoute,
    workspaceSessionsRoute,
    workspaceSessionRoute,
    workspaceSecretsRoute.addChildren([
      workspaceSecretsIndexRoute,
      workspaceSecretsVaultRoute,
      workspaceSecretsItemRoute,
    ]),
    workspaceRigsRoute,
    workspaceRigDetailRoute,
    workspaceToolApprovalRoute,
    workspaceReadOnlyChatsRoute,
    workspaceLegacyReadOnlyChatsRoute,
    workspaceInboxRoute,
    workspaceMachinesRoute,
    workspaceThisComputerRoute,
    workspaceComputerUseRoute,
    workspaceInsightsRoute,
    workspaceCapabilitiesRoute,
    workspaceLegacyCapabilitiesRoute,
    workspaceAutomationsRoute,
    workspaceAutomationNewRoute,
    workspaceAutomationDetailRoute,
    workspaceAutomationEditRoute,
    workspaceEventSourcesRoute,
    workspaceEventSourceNewRoute,
    workspaceEventSourceDetailRoute,
    workspaceAutomationTemplatesRoute,
    workspaceGetStartedRoute,
    workspaceEnableRoute,
    workspaceAgentsRoute,
    workspaceAgentNewRoute,
    workspaceAgentSetupRoute,
    workspaceAgentDetailRoute,
    workspaceAgentEditRoute,
    workspaceAgentSettingsRoute,
    workspaceReadyMadeAgentRoute,
    workspaceAgentIntroRoute,
    workspaceBotTemplatesRoute,
    workspaceLegacySchedulesRoute,
    workspaceLegacyScheduleNewRoute,
    workspaceLegacyScheduleDetailRoute,
    workspaceLegacyScheduleEditRoute,
    workspaceMeetingsRoute,
    workspaceMeetingDetailRoute,
    workspacePlaygroundRoute,
    workspaceDocumentsRoute,
    workspaceMemoryRoute,
    workspaceStateRoute,
    workspaceArtifactsRoute,
    workspaceAppsRoute,
    workspaceRetainedArtifactRoute,
    workspaceArtifactDetailRoute,
    workspaceSiteViewRoute,
    workspaceAppPageRoute,
    workspaceSidebarRoute,
    workspaceEditableArtifactRoute,
    workspaceSettingsRoute,
    workspaceOrganizationRoute,
    workspaceAccountRoute,
  ]),
]);
// Every match needs its own Suspense boundary. Without a default pending
// component, a cold lazy workspace page suspends through WorkspaceShell and is
// caught only by the root Outlet, briefly replacing the rail along with the
// canvas. The leaf boundary keeps the persistent workspace chrome mounted.
// The default error component likewise gives every match its own styled
// boundary, so a failing page keeps the workspace rail instead of replacing
// the whole app; the root route supplies the app canvas for its own failures.
const router = createRouter({
  routeTree,
  ...ROUTER_PENDING_OPTIONS,
  ...routerErrorOptions(() => appRoutePattern()),
});
installDesktopShell((path) => router.history.push(path));
// A link from an app (Site) to one of this app's pages opens in place, like
// the app's own links. The phone app's views leave the page instead, so the
// phone app opens it on its own screen.
configureAppLinks({
  open: (path) => {
    if (window.location.pathname.startsWith("/native-view/")) window.location.assign(path);
    else router.history.push(path);
  },
});
// The screens the person moved through go with their next feedback report.
router.history.subscribe(({ location }) => recordFeedbackNavigation(location.pathname));
// The pages people move between open at once, without a loading flash.
warmAppPages([
  { load: sessionRouteModule, page: LazySessionRoute },
  { load: sessionsIndexRouteModule, page: LazySessionsIndexRoute },
  { load: inboxRouteModule, page: LazyInboxRoute },
  { load: agentsRouteModule, page: LazyAgentsRoute },
  { load: appsRouteModule, page: LazyAppsRoute },
  { load: automationsRouteModule, page: LazyAutomationsRoute },
  { load: workspaceStateRouteModule, page: LazyWorkspaceStateRoute },
  { load: meetingsRouteModule, page: LazyMeetingsRoute },
  { load: capabilitiesRouteModule, page: LazyCapabilitiesRoute },
  { load: artifactsRouteModule, page: LazyArtifactsRoute },
]);

/** The matched route pattern (for example `/workspaces/$workspaceId/sessions`), never the URL. */
export function appRoutePattern(): string {
  return routePatternFromMatches(router.state.matches);
}

/**
 * The pattern of the route the router is showing or still loading. A lazy
 * route chunk fails while its navigation is pending, before `state.matches`
 * names the destination, so the chunk-load report uses the latest location.
 */
export function appDestinationRoutePattern(): string {
  return routePatternFromRoutes(router.getMatchedRoutes(router.latestLocation.pathname)[0]);
}

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

export function App() {
  return <RouterProvider router={router} />;
}

function RootIndexRoute() {
  const context = useAppContext();
  const { workspaceId: requestedWorkspaceId } = indexRoute.useSearch();
  const workspaceId = resolveLandingWorkspaceId({
    requestedWorkspaceId,
    rememberedWorkspaceId: readLastWorkspaceId(
      workspaceNavigationPreferenceStorageId(context.accessContext.subjectId),
    ),
    // Never land in a Personal workspace the organization turned off.
    workspaces: navigableWorkspaces(
      context.workspaces,
      context.managedSelfContext,
      requestedWorkspaceId,
    ),
    accessContext: context.accessContext,
  });
  if (!workspaceId) {
    return (
      <ProblemPanel
        title="No workspace access"
        description="You don't have access to any workspace yet."
      />
    );
  }
  return <Navigate to="/workspaces/$workspaceId/sessions" params={{ workspaceId }} replace />;
}

function WorkspaceIndexRedirect() {
  const { workspaceId } = workspaceRoute.useParams();
  return <Navigate to="/workspaces/$workspaceId/sessions" params={{ workspaceId }} replace />;
}

function WorkspaceShell() {
  const { workspaceId } = workspaceRoute.useParams();
  // Once a signed-in workspace is up, fetch the chat's code in the background,
  // so opening a chat from the list doesn't wait for it.
  useEffect(() => whenIdle(() => preloadPage(LazySessionRoute)), []);
  return <LazyWorkspaceShellRoute workspaceId={workspaceId} />;
}

/** Start loading a lazy page's code; a failure loads (and reports) on its first visit. */
function preloadPage(page: { preload?: (() => unknown) | undefined }): void {
  try {
    void Promise.resolve(page.preload?.()).catch(() => undefined);
  } catch {
    // As above.
  }
}

/** Run `work` once the browser is idle (within 3 s); returns a cancel. */
function whenIdle(work: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const handle = window.requestIdleCallback(work, { timeout: 3_000 });
    return () => window.cancelIdleCallback(handle);
  }
  const timer = window.setTimeout(work, 1_500);
  return () => window.clearTimeout(timer);
}

function SessionsIndex() {
  const { workspaceId } = workspaceSessionsRoute.useParams();
  const launch = workspaceSessionsRoute.useSearch();
  return <LazySessionsIndexRoute workspaceId={workspaceId} launch={launch} />;
}

function SessionView() {
  const { workspaceId, sessionId } = workspaceSessionRoute.useParams();
  const launch = workspaceSessionRoute.useSearch();
  return (
    <LazySessionRoute
      workspaceId={workspaceId}
      sessionId={sessionId}
      followOwnSend={false}
      launch={launch}
      realtimeAutostartModel={launch.realtime}
      searchTarget={launch}
    />
  );
}

function SessionDeepLink() {
  const { sessionId } = sessionDeepLinkRoute.useParams();
  return <LazySessionDeepLinkRoute sessionId={sessionId} />;
}

function Secrets() {
  const { workspaceId } = workspaceSecretsRoute.useParams();
  const { vaultId, itemId } = useParams({ strict: false });
  const { view, type, connection, owner } = useSearch({ strict: false });
  return (
    <LazySecretsRoute
      workspaceId={workspaceId}
      vaultId={vaultId}
      itemId={itemId}
      view={view}
      type={type}
      connectionId={connection}
      owner={owner}
    />
  );
}

function ToolApproval() {
  const { workspaceId } = workspaceToolApprovalRoute.useParams();
  return <LazyToolApprovalRoute workspaceId={workspaceId} />;
}

function Rigs() {
  const { workspaceId } = workspaceRigsRoute.useParams();
  const { view } = workspaceRigsRoute.useSearch();
  return <LazyRigsRoute workspaceId={workspaceId} view={view} />;
}

function ReadOnlyChats() {
  const { workspaceId } = workspaceReadOnlyChatsRoute.useParams();
  return <LazyReadOnlyChatsRoute workspaceId={workspaceId} />;
}

function Inbox() {
  const { workspaceId } = workspaceInboxRoute.useParams();
  return <LazyInboxRoute workspaceId={workspaceId} />;
}

function RigDetail() {
  const { workspaceId, rigId } = workspaceRigDetailRoute.useParams();
  const { view } = workspaceRigDetailRoute.useSearch();
  return <LazyRigDetailRoute workspaceId={workspaceId} rigId={rigId} view={view} />;
}

function Machines() {
  const { workspaceId } = workspaceMachinesRoute.useParams();
  return <LazyMachinesRoute workspaceId={workspaceId} />;
}

function Insights() {
  const { workspaceId } = workspaceInsightsRoute.useParams();
  const search = workspaceInsightsRoute.useSearch();
  const navigate = workspaceInsightsRoute.useNavigate();
  const { from: _from, fromLabel: _fromLabel, ...insightsSearch } = search;
  const returnTo = returnToOf(search);
  return (
    <LazyInsightsRoute
      workspaceId={workspaceId}
      search={insightsSearch}
      returnTo={returnTo}
      onSearchChange={(next, options) =>
        void navigate({
          // Filters replace the search; the back link's origin stays.
          search: { ...next, ...returnToSearch(returnTo) },
          replace: options?.replace ?? false,
        })
      }
    />
  );
}

function CapabilitiesLegacyRedirect() {
  const { workspaceId } = workspaceLegacyCapabilitiesRoute.useParams();
  const { section } = workspaceLegacyCapabilitiesRoute.useSearch();
  return (
    <LazyCapabilitiesRoute workspaceId={workspaceId} initialSection={section} legacyRedirect />
  );
}

function Capabilities() {
  const { workspaceId } = workspaceCapabilitiesRoute.useParams();
  const { section, kind } = workspaceCapabilitiesRoute.useSearch();
  return (
    <LazyCapabilitiesRoute
      key={workspaceId}
      workspaceId={workspaceId}
      initialSection={section}
      readyMadeKind={kind}
    />
  );
}

function Automations() {
  const { workspaceId } = workspaceAutomationsRoute.useParams();
  const search = workspaceAutomationsRoute.useSearch();
  return (
    <LazyAutomationsRoute
      workspaceId={workspaceId}
      sourceSessionId={search.sourceSessionId}
      focusTaskId={search.taskId}
      targetSessionId={search.targetSessionId}
      returnTo={returnToOf(search)}
    />
  );
}

function AutomationNew() {
  const { workspaceId } = workspaceAutomationNewRoute.useParams();
  const {
    template,
    from,
    sourceSessionId,
    source,
    agent,
    agentTrigger,
    agentCommonTrigger,
    returnTo,
  } = workspaceAutomationNewRoute.useSearch();
  const agentTriggerStart = useLocation({
    select: (location) => agentTriggerStartOf(location.state.agentTriggerStart),
  });
  return (
    <LazyAutomationFormRoute
      workspaceId={workspaceId}
      mode={{
        kind: "create",
        template,
        from,
        sourceSessionId,
        eventSourceId: source,
        agentId: agent,
        agentTrigger,
        agentCommonTrigger,
        returnTo,
        ...(agent && agentTriggerStart ? { agentTriggerStart } : {}),
      }}
    />
  );
}

/** Add automation's note, chat choice and repositories from history state, when well formed. */
function agentTriggerStartOf(value: unknown): AgentTriggerStart | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { note, chat, repositories, runAs } = value as {
    note?: unknown;
    chat?: unknown;
    repositories?: unknown;
    runAs?: unknown;
  };
  const names = Array.isArray(repositories)
    ? [
        ...new Set(
          repositories.filter(
            (name): name is string =>
              typeof name === "string" && /^[^\s/]+\/[^\s/]+$/u.test(name) && name.length <= 200,
          ),
        ),
      ]
    : [];
  const mode = (chat as { mode?: unknown } | null | undefined)?.mode;
  const sessionId = (chat as { sessionId?: unknown } | null | undefined)?.sessionId;
  return {
    ...(typeof note === "string" && note.trim() ? { note } : {}),
    ...(mode === "new_session_per_run" || mode === "reusable_session"
      ? { chat: { mode } }
      : mode === "existing_session" && typeof sessionId === "string"
        ? { chat: { mode, sessionId } }
        : {}),
    ...(names.length > 0 ? { repositories: names } : {}),
    ...(runAs === "workspace" ? { runAs } : {}),
  };
}

function EventSources() {
  const { workspaceId } = workspaceEventSourcesRoute.useParams();
  return <LazyEventSourcesRoute workspaceId={workspaceId} />;
}

function EventSourceNew() {
  const { workspaceId } = workspaceEventSourceNewRoute.useParams();
  const { kind } = workspaceEventSourceNewRoute.useSearch();
  return <LazyEventSourceNewRoute workspaceId={workspaceId} kind={kind} />;
}

function EventSourceDetail() {
  const { workspaceId, sourceId } = workspaceEventSourceDetailRoute.useParams();
  return <LazyEventSourceDetailRoute workspaceId={workspaceId} sourceId={sourceId} />;
}

function AutomationTemplates() {
  const { workspaceId } = workspaceAutomationTemplatesRoute.useParams();
  return <LazyAutomationTemplatesRoute workspaceId={workspaceId} />;
}

function Agents() {
  const { workspaceId } = workspaceAgentsRoute.useParams();
  return <LazyAgentsRoute workspaceId={workspaceId} />;
}

function Enable() {
  const { workspaceId } = workspaceEnableRoute.useParams();
  const search = workspaceEnableRoute.useSearch();
  return <LazyEnableRoute workspaceId={workspaceId} search={search} />;
}

function AgentNew() {
  const { workspaceId } = workspaceAgentNewRoute.useParams();
  const { sourceSessionId } = workspaceAgentNewRoute.useSearch();
  return <LazyNewAgentRoute workspaceId={workspaceId} sourceSessionId={sourceSessionId} />;
}

function AgentSetup() {
  const { workspaceId } = workspaceAgentSetupRoute.useParams();
  const { template, describe, resume, model, effort } = workspaceAgentSetupRoute.useSearch();
  return (
    <LazyAgentSetupRoute
      workspaceId={workspaceId}
      templateKey={template}
      describe={describe}
      resumeKey={resume}
      launchModel={model}
      launchEffort={effort}
    />
  );
}

function AgentDetail() {
  const { workspaceId, agentId } = workspaceAgentDetailRoute.useParams();
  return <LazyAgentRoute workspaceId={workspaceId} agentId={agentId} />;
}

function AgentEdit() {
  const { workspaceId, agentId } = workspaceAgentEditRoute.useParams();
  return <LazyEditAgentRoute workspaceId={workspaceId} agentId={agentId} />;
}

function AgentSettings() {
  const { workspaceId, agentId } = workspaceAgentSettingsRoute.useParams();
  return <LazyAgentSettingsRoute workspaceId={workspaceId} agentId={agentId} />;
}

function ReadyMadeAgent() {
  const { workspaceId, templateKey } = workspaceReadyMadeAgentRoute.useParams();
  return <LazyReadyMadeAgentRoute workspaceId={workspaceId} templateKey={templateKey} />;
}

function AgentIntro() {
  const { workspaceId, agentId, connectionId } = workspaceAgentIntroRoute.useParams();
  return (
    <LazyAgentSlackIntroRoute
      workspaceId={workspaceId}
      agentId={agentId}
      connectionId={connectionId}
    />
  );
}

function BotTemplatesRedirect() {
  const { workspaceId } = workspaceBotTemplatesRoute.useParams();
  return <Navigate to="/workspaces/$workspaceId/agents" params={{ workspaceId }} replace />;
}

function LegacyReadOnlyChatsRedirect() {
  const { workspaceId } = workspaceLegacyReadOnlyChatsRoute.useParams();
  return <Navigate to="/workspaces/$workspaceId/archived" params={{ workspaceId }} replace />;
}

function LegacySchedulesRedirect() {
  const { workspaceId } = workspaceLegacySchedulesRoute.useParams();
  const search = workspaceLegacySchedulesRoute.useSearch();
  return (
    <Navigate
      to="/workspaces/$workspaceId/automations"
      params={{ workspaceId }}
      search={search}
      replace
    />
  );
}

function LegacyScheduleNewRedirect() {
  const { workspaceId } = workspaceLegacyScheduleNewRoute.useParams();
  const search = workspaceLegacyScheduleNewRoute.useSearch();
  return (
    <Navigate
      to="/workspaces/$workspaceId/automations/new"
      params={{ workspaceId }}
      search={search}
      replace
    />
  );
}

function LegacyScheduleDetailRedirect() {
  const params = workspaceLegacyScheduleDetailRoute.useParams();
  return (
    <Navigate to="/workspaces/$workspaceId/automations/$automationId" params={params} replace />
  );
}

function LegacyScheduleEditRedirect() {
  const params = workspaceLegacyScheduleEditRoute.useParams();
  return (
    <Navigate
      to="/workspaces/$workspaceId/automations/$automationId/edit"
      params={params}
      replace
    />
  );
}

function Playground() {
  const { workspaceId } = workspacePlaygroundRoute.useParams();
  return <LazyPlaygroundRoute key={workspaceId} workspaceId={workspaceId} />;
}

function AutomationDetail() {
  const { workspaceId, automationId } = workspaceAutomationDetailRoute.useParams();
  return <LazyAutomationDetailRoute workspaceId={workspaceId} scheduleId={automationId} />;
}

function Meetings() {
  const { workspaceId } = workspaceMeetingsRoute.useParams();
  return <LazyMeetingsRoute workspaceId={workspaceId} />;
}

function MeetingDetail() {
  const { workspaceId, recordingId } = workspaceMeetingDetailRoute.useParams();
  return <LazyMeetingDetailRoute workspaceId={workspaceId} recordingId={recordingId} />;
}

function AutomationEdit() {
  const { workspaceId, automationId } = workspaceAutomationEditRoute.useParams();
  return (
    <LazyAutomationFormRoute
      workspaceId={workspaceId}
      mode={{ kind: "edit", scheduleId: automationId }}
    />
  );
}

function Documents() {
  const { workspaceId } = workspaceDocumentsRoute.useParams();
  const { memory, authority } = workspaceDocumentsRoute.useSearch();
  return (
    <Navigate
      to="/workspaces/$workspaceId/state"
      params={{ workspaceId }}
      search={documentsRedirectSearch({ memory, authority })}
      replace
    />
  );
}

function Memory() {
  const { workspaceId } = workspaceMemoryRoute.useParams();
  const { memory } = workspaceMemoryRoute.useSearch();
  return (
    <Navigate
      to="/workspaces/$workspaceId/state"
      params={{ workspaceId }}
      search={memory ? parseKnowledgeSearch({ entry: memory }) : {}}
      replace
    />
  );
}

function WorkspaceSettings() {
  const { workspaceId } = workspaceSettingsRoute.useParams();
  const { section, account, view, key, member, webhook, cloud, identity } =
    workspaceSettingsRoute.useSearch();
  if (section === "plugins") {
    return <Navigate to="/workspaces/$workspaceId/plugins" params={{ workspaceId }} replace />;
  }
  // Every model setting lives on Organization > Models; a workspace's Models
  // URL opens that workspace's page there, keeping the account or form.
  if (section === "models") {
    return (
      <Navigate
        to="/workspaces/$workspaceId/organization"
        params={{ workspaceId }}
        search={workspaceModelsRedirect({
          workspaceId,
          account,
          view: view as ModelsView | undefined,
        })}
        replace
      />
    );
  }
  return (
    <LazyWorkspaceSettingsRoute
      workspaceId={workspaceId}
      section={section ?? "general"}
      generalView={
        (section ?? "general") === "general" && (view === "agent-defaults" || view === "meetings")
          ? view
          : undefined
      }
      apiKey={key}
      cloud={cloud}
      cloudIdentity={identity}
      developer={
        section === "developer"
          ? {
              ...(view ? { view: view as DeveloperView } : {}),
              ...(webhook ? { webhook } : {}),
            }
          : undefined
      }
      access={
        section === "access"
          ? { ...(view ? { view: view as AccessUrlView } : {}), ...(member ? { member } : {}) }
          : undefined
      }
    />
  );
}

function WorkspaceState() {
  const { workspaceId } = workspaceStateRoute.useParams();
  const search = workspaceStateRoute.useSearch();
  return <LazyWorkspaceStateRoute workspaceId={workspaceId} search={search} />;
}

function Artifacts() {
  const { workspaceId } = workspaceArtifactsRoute.useParams();
  const { fromSession } = workspaceArtifactsRoute.useSearch();
  return <LazyArtifactsRoute workspaceId={workspaceId} fromSession={fromSession} />;
}
function Apps() {
  const { workspaceId } = workspaceAppsRoute.useParams();
  const { fromSession } = workspaceAppsRoute.useSearch();
  const navigate = workspaceAppsRoute.useNavigate();
  // A ready-made app is added on its Enable page, the one place to add it.
  return (
    <LazyAppsRoute
      workspaceId={workspaceId}
      fromSession={fromSession}
      onChooseReadyMade={(templateKey) =>
        void navigate({
          href: enableHref(workspaceId, { kind: "app", templateKey }, undefined, { fromSession }),
        })
      }
      builtInApps={LazyBuiltInApps}
    />
  );
}
function IdentityLink() {
  const { linkId } = identityLinkRoute.useParams();
  const { organization } = identityLinkRoute.useSearch();
  return <LazyIdentityLinkRoute linkId={linkId} organizationId={organization} />;
}

function ArtifactDetail() {
  const params = workspaceArtifactDetailRoute.useParams();
  const { fromSession } = workspaceArtifactDetailRoute.useSearch();
  return <LazyArtifactsRoute {...params} fromSession={fromSession} />;
}

function SiteViewPage() {
  const { workspaceId, siteId } = workspaceSiteViewRoute.useParams();
  const search = workspaceSiteViewRoute.useSearch();
  return (
    <LazySiteViewRoute
      key={`${workspaceId}:${siteId}`}
      workspaceId={workspaceId}
      siteId={siteId}
      conversation={search.conversation}
      startNew={search.new === true}
      page={search.page}
      artifactsReturn={siteViewArtifactsReturn(search)}
      connect={search.connect}
      publishing={search.publishing === true}
    />
  );
}

function AppPageOutlet() {
  return null;
}

function SidebarCustomize() {
  const { workspaceId } = workspaceSidebarRoute.useParams();
  return <LazySidebarCustomizeRoute workspaceId={workspaceId} />;
}

function EditableArtifact() {
  const params = workspaceEditableArtifactRoute.useParams();
  const { fromSession } = workspaceEditableArtifactRoute.useSearch();
  return <LazyEditableArtifactRoute {...params} fromSession={fromSession} />;
}

function NativeSiteView() {
  const { workspaceId, siteId } = nativeSiteViewRoute.useParams();
  const { page } = nativeSiteViewRoute.useSearch();
  return (
    <div className="h-dvh w-dvw overflow-hidden bg-og-bg">
      <LazySiteViewRoute
        key={`${workspaceId}:${siteId}`}
        workspaceId={workspaceId}
        siteId={siteId}
        page={page}
        embedded
      />
    </div>
  );
}

function NativeEditableArtifactView() {
  const params = nativeEditableArtifactViewRoute.useParams();
  return (
    <div className="h-dvh w-dvw overflow-hidden bg-og-bg">
      <LazyEditableArtifactRoute {...params} embedded presentationDisplay="slides" />
    </div>
  );
}

function NativeRetainedFileView() {
  const params = nativeRetainedFileViewRoute.useParams();
  return (
    <div className="h-dvh w-dvw overflow-hidden bg-og-bg">
      <LazyRetainedFileView {...params} />
    </div>
  );
}

function RetainedArtifact() {
  const params = workspaceRetainedArtifactRoute.useParams();
  const { fromSession } = workspaceRetainedArtifactRoute.useSearch();
  return <LazyRetainedArtifactRoute {...params} fromSession={fromSession} />;
}

function Organization() {
  const { workspaceId } = workspaceOrganizationRoute.useParams();
  const search = workspaceOrganizationRoute.useSearch();
  const navigate = workspaceOrganizationRoute.useNavigate();
  const { clientConfig } = useAppContext();
  useEffect(() => {
    const { antigravity, ...rest } = search;
    if (!antigravity || !clientConfig.antigravitySubscriptionEnabled) return;
    const options = { id: "antigravity-return" };
    if (antigravity === "connected") toast.success("Google Antigravity connected", options);
    else
      toast.error(
        antigravity === "denied"
          ? "Google sign-in was cancelled. Choose Connect provider to try again."
          : "Couldn't connect Google Antigravity. Try again with the Google account that has your subscription.",
        options,
      );
    void navigate({ search: rest, replace: true });
  }, [clientConfig.antigravitySubscriptionEnabled, navigate, search]);
  const {
    checkout,
    checkoutSession,
    section,
    account,
    view,
    person,
    invitation,
    workspace,
    webhook,
    agent,
    issuer,
    serviceAccount,
    connector,
    from,
    fromLabel,
  } = workspaceOrganizationRoute.useSearch();
  const page = parseOrganizationSection(section);
  return (
    <LazyOrgSettingsRoute
      workspaceId={workspaceId}
      checkout={checkout}
      checkoutSession={checkoutSession}
      section={page}
      modelsAccount={page === "models" ? account : undefined}
      modelsView={page === "models" ? parseModelsView(view) : undefined}
      returnTo={returnToOf({ from, fromLabel })}
      organizationView={page === "models" ? undefined : parseOrganizationView(view)}
      developer={
        page === "developer"
          ? {
              ...(parseDeveloperView(view) ? { view: parseDeveloperView(view)! } : {}),
              ...(webhook ? { webhook } : {}),
              ...(serviceAccount ? { serviceAccount } : {}),
            }
          : undefined
      }
      connectedAgent={page === "agents" ? agent : undefined}
      autoConnectIssuer={page === "agents" ? issuer : undefined}
      connectors={
        page === "integrations"
          ? connectorLocation({ connector, view: parseConnectorView(view) })
          : undefined
      }
      person={person}
      invitation={invitation}
      workspace={workspace}
      insights={
        page === "insights"
          ? {
              search: Object.fromEntries(
                INSIGHTS_SEARCH_KEYS.flatMap((key) =>
                  typeof search[key] === "string" ? [[key, search[key]]] : [],
                ),
              ),
              onSearchChange: (next: Record<string, string | undefined>) =>
                void navigate({ search: { section: "insights", ...next } }),
            }
          : undefined
      }
    />
  );
}

function AccountRedirect() {
  const { workspaceId } = workspaceAccountRoute.useParams();
  const { checkout } = workspaceAccountRoute.useSearch();
  return (
    <Navigate
      to="/workspaces/$workspaceId/organization"
      params={{ workspaceId }}
      search={checkout ? { checkout } : {}}
      replace
    />
  );
}

function ConnectAgent() {
  const { request, authorize } = connectAgentRoute.useSearch();
  return <LazyConnectAgentRoute request={request} authorize={authorize} />;
}

function Device() {
  const { user_code } = deviceRoute.useSearch();
  return <LazyDeviceRoute userCode={user_code} />;
}

function NativeSignIn() {
  const search = nativeSignInRoute.useSearch();
  return <LazyNativeSignInRoute search={search} />;
}

function ConsoleSignIn() {
  const search = consoleSignInRoute.useSearch();
  return <LazyConsoleSignInRoute search={search} />;
}

function SiteAuthorize() {
  const search = siteAuthorizeRoute.useSearch();
  return <LazySiteAuthorizeRoute search={search} />;
}

function ResetPassword() {
  const { token } = resetPasswordRoute.useSearch();
  return <LazyResetPasswordRoute token={token} />;
}

function SharedSession() {
  const { shareId } = sharedSessionRoute.useParams();
  return <LazySharedSessionRoute shareId={shareId} />;
}

function SetupAccount() {
  return <LazySetupAccountRoute />;
}

function AccountAuth() {
  const { transaction, social } = accountAuthRoute.useSearch();
  return <LazyAccountAuthRoute transactionId={transaction} socialOutcome={social} />;
}

function ComposerChromeGallery() {
  return <LazyComposerChromeGalleryRoute />;
}

function BillingReturnRoute() {
  const context = useAppContext();
  const { checkout, cardAccount } = billingReturnRoute.useSearch();
  const destination = billingReturnDestination({
    consoleHost: onConsoleHost(),
    defaultWorkspaceId: context.accessContext.defaultWorkspaceId,
    workspaces: context.workspaces,
    grantedWorkspaceId: context.accessContext.workspaceGrants[0]?.workspaceId,
    accountId: cardAccount,
  });
  if (!destination) {
    return (
      <ProblemPanel
        title="No workspace access"
        description="You don't have access to any workspace yet."
      />
    );
  }
  if (destination.page === "console-usage") {
    return (
      <Navigate
        to="/console/usage"
        search={{ org: destination.org, ...(checkout ? { checkout } : {}) }}
        replace
      />
    );
  }
  return (
    <Navigate
      to="/workspaces/$workspaceId/organization"
      params={{ workspaceId: destination.workspaceId }}
      // Billing, where the balance and this checkout's confirmation show.
      search={{ section: "billing", ...(checkout ? { checkout } : {}) }}
      replace
    />
  );
}
