import { type AccessUrlView, parseAccessSearch } from "@/lib/access-route";
import { parseApiKeyParam } from "@/lib/api-keys-route";
import { type AutomationReturnSearch, automationPageReturn } from "@/lib/automation-return";
import { parseCheckoutSessionId } from "@/lib/checkout-session-id";
import {
  type CloudIdentityCloud,
  parseCloudIdentityParam,
  parseCloudParam,
} from "@/lib/cloud-identities-route";
import {
  type DeveloperView,
  parseAgentParam,
  parseAutoConnectIssuerParam,
  parseDeveloperView,
  parseServiceAccountParam,
  parseWebhookParam,
} from "@/lib/developer-route";
import { type EnableSearch, enableHref, parseEnableSearch } from "@/lib/enable-route";
import { INSIGHTS_SEARCH_KEYS, type InsightsRawSearch } from "@/lib/insights-search-keys";
import {
  type KnowledgeSearch,
  documentsRedirectSearch,
  parseKnowledgeSearch,
} from "@/lib/knowledge-route";
import {
  type ConnectorView,
  type OrganizationView,
  connectorLocation,
  parseConnectorParam,
  parseConnectorView,
  parseOrganizationRecordId,
  parseOrganizationView,
} from "@/lib/organization-route";
import { type SecretsIndexSearch, parseSecretsIndexSearch } from "@/lib/secrets-route";
import { thisComputerSearchForOldLink } from "@/lib/this-computer-link";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  type ComposerLaunchSearch,
  parseComposerLaunchSearch,
} from "@opengeni/react/app/lib/composer-launch";
import {
  type ModelsView,
  parseModelsAccount,
  parseModelsView,
  workspaceModelsRedirect,
} from "@opengeni/react/app/lib/models-route";
import { parseOrganizationSection } from "@opengeni/react/app/lib/organization-admin";
import {
  type ReturnToSearch,
  parseReturnTo,
  returnToOf,
  returnToSearch,
} from "@opengeni/react/app/lib/return-to";
import {
  type CheckoutOutcome,
  artifactReturnSearch,
  parseCheckoutOutcome,
  siteViewArtifactsReturn,
  siteViewSearch,
} from "@opengeni/react/app/lib/routes";
import {
  type SessionSearchRoute,
  parseSessionSearchRoute,
} from "@opengeni/react/app/lib/session-search-route";
import {
  type WorkspaceSettingsSection,
  workspaceSettingsSectionFromSearch,
} from "@opengeni/react/app/lib/workspace-management-location";
import type { DocumentAuthorityKind } from "@opengeni/sdk";
import {
  Navigate,
  createRoute,
  redirect,
  useLocation,
  useParams,
  useSearch,
} from "@tanstack/react-router";
import { useEffect } from "react";
import { toast } from "sonner";
import type { AgentTriggerStart } from "../components/schedules/schedule-form-page/types";
import {
  LazyAgentRoute,
  LazyAgentSettingsRoute,
  LazyAgentSetupRoute,
  LazyAgentSlackIntroRoute,
  LazyAgentsRoute,
  LazyAppsRoute,
  LazyArtifactsRoute,
  LazyAutomationDetailRoute,
  LazyAutomationFormRoute,
  LazyAutomationTemplatesRoute,
  LazyAutomationsRoute,
  LazyBuiltInApps,
  LazyCapabilitiesRoute,
  LazyEditAgentRoute,
  LazyEditableArtifactRoute,
  LazyEnableRoute,
  LazyEventSourceDetailRoute,
  LazyEventSourceNewRoute,
  LazyEventSourcesRoute,
  LazyInboxRoute,
  LazyInsightsRoute,
  LazyMachinesRoute,
  LazyMeetingDetailRoute,
  LazyMeetingsRoute,
  LazyNewAgentRoute,
  LazyOrgSettingsRoute,
  LazyPlaygroundRoute,
  LazyReadOnlyChatsRoute,
  LazyReadyMadeAgentRoute,
  LazyRetainedArtifactRoute,
  LazyRigDetailRoute,
  LazyRigsRoute,
  LazySecretsRoute,
  LazySessionRoute,
  LazySessionsIndexRoute,
  LazySidebarCustomizeRoute,
  LazySiteViewRoute,
  LazyThisComputerRoute,
  LazyToolApprovalRoute,
  LazyWorkspaceSettingsRoute,
  LazyWorkspaceShellRoute,
  LazyWorkspaceStateRoute,
  type OrganizationAdminSection,
} from "./lazy-pages";
import { rootRoute } from "./root";
import {
  AGENT_TEMPLATE_KEY,
  AUTOMATIONS_SEARCH_SLUG,
  automationsSearch,
  capabilitiesSearch,
  newAutomationSearch,
} from "./search";

export const workspaceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "workspaces/$workspaceId",
  // Start the shell's code with the page's other chunks, not after the router
  // has matched and rendered; rendering is unchanged.
  beforeLoad: () => {
    preloadPage(LazyWorkspaceShellRoute);
  },
  component: WorkspaceShell,
});

export const workspaceIndexRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "/",
  component: WorkspaceIndexRedirect,
});

// Legacy URL from the previous console layout.
export const workspaceAgentRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agent",
  component: WorkspaceIndexRedirect,
});

// The "For you" feed was retired. Attention now lives in the sessions rail
// ("Needs you" view), so its old links land on sessions.
export const workspaceRetiredPriorityRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "priority",
  component: WorkspaceIndexRedirect,
});

export const workspaceSessionsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "sessions",
  validateSearch: (search: Record<string, unknown>): ComposerLaunchSearch =>
    parseComposerLaunchSearch(search),
  beforeLoad: () => {
    preloadPage(LazySessionsIndexRoute);
  },
  component: SessionsIndex,
});

export const workspaceSessionRoute = createRoute({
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

export const workspaceSecretsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "secrets",
  // The list, each vault and each item share one component, so moving between
  // them never re-reads the vaults. The child routes only match the URL.
  component: Secrets,
});

export const workspaceSecretsIndexRoute = createRoute({
  getParentRoute: () => workspaceSecretsRoute,
  path: "/",
  validateSearch: (search: Record<string, unknown>): SecretsIndexSearch =>
    parseSecretsIndexSearch(search),
});

export const workspaceSecretsVaultRoute = createRoute({
  getParentRoute: () => workspaceSecretsRoute,
  path: "$vaultId",
  validateSearch: (
    search: Record<string, unknown>,
  ): { view?: "availability" | "new-item"; type?: string } => ({
    ...(search.view === "availability" || search.view === "new-item" ? { view: search.view } : {}),
    ...(search.view === "new-item" && typeof search.type === "string" ? { type: search.type } : {}),
  }),
});

export const workspaceSecretsItemRoute = createRoute({
  getParentRoute: () => workspaceSecretsRoute,
  path: "$vaultId/$itemId",
  validateSearch: (search: Record<string, unknown>): { view?: "edit" } =>
    search.view === "edit" ? { view: "edit" } : {},
});

export const workspaceRigsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "rigs",
  validateSearch: (search: Record<string, unknown>): { view?: "new" } =>
    search.view === "new" ? { view: "new" } : {},
  component: Rigs,
});

export const workspaceReadOnlyChatsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "archived",
  component: ReadOnlyChats,
});

// The Archived page was called Read-only chats; old links still land on it.
export const workspaceLegacyReadOnlyChatsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "read-only-chats",
  component: LegacyReadOnlyChatsRedirect,
});

export const workspaceInboxRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "inbox",
  validateSearch: (search: Record<string, unknown>): { card?: string; view?: "more" } => ({
    ...(typeof search.card === "string" ? { card: search.card } : {}),
    ...(search.view === "more" ? { view: "more" } : {}),
  }),
  component: Inbox,
});

export const workspaceRigDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "rigs/$rigId",
  validateSearch: (search: Record<string, unknown>): { view?: "edit" | "edit-setup" } =>
    search.view === "edit" || search.view === "edit-setup" ? { view: search.view } : {},
  component: RigDetail,
});

export const workspaceMachinesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "machines",
  component: Machines,
});

// A connected agent's link for approving one tool call (organization MCP tool_call).
export const workspaceToolApprovalRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "tool-approval",
  component: ToolApproval,
});

// Settings > You > This computer: what Opengeni may do on the computer the
// desktop app runs on. `view=dictation` opens Dictation's own page.
export const workspaceThisComputerRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "this-computer",
  validateSearch: (search: Record<string, unknown>): { view?: "dictation" } =>
    search.view === "dictation" ? { view: "dictation" } : {},
  component: LazyThisComputerRoute,
});

// Computer use was this page's earlier name; its links (and #dictation) still open it.
export const workspaceComputerUseRoute = createRoute({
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

export const workspaceInsightsRoute = createRoute({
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

export const workspaceCapabilitiesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "plugins",
  validateSearch: capabilitiesSearch,
  component: Capabilities,
});

export const workspaceLegacyCapabilitiesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "capabilities",
  validateSearch: capabilitiesSearch,
  component: CapabilitiesLegacyRedirect,
});

export const workspaceAutomationsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "automations",
  validateSearch: automationsSearch,
  component: Automations,
});

export const workspaceAutomationNewRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "automations/new",
  validateSearch: newAutomationSearch,
  component: AutomationNew,
});

export const workspaceAutomationDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "automations/$automationId",
  validateSearch: automationPageReturn,
  component: AutomationDetail,
});

export const workspaceAutomationEditRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "automations/$automationId/edit",
  validateSearch: automationPageReturn,
  component: AutomationEdit,
});

export const workspaceEventSourcesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "automations/sources",
  validateSearch: automationPageReturn,
  component: EventSources,
});

export const workspaceEventSourceNewRoute = createRoute({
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

export const workspaceEventSourceDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "automations/sources/$sourceId",
  validateSearch: automationPageReturn,
  component: EventSourceDetail,
});

export const workspaceAutomationTemplatesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "automations/templates",
  validateSearch: automationPageReturn,
  component: AutomationTemplates,
});

export const workspaceAgentsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agents",
  component: Agents,
});

// Get started was retired for onboarding's first-agent step and the Agents
// page; its links (bookmarks, sidebar links, a Connect step returning after a
// sign-in) open the matching guided setup, Enable step or Agents.
export const workspaceGetStartedRoute = createRoute({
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
export const workspaceEnableRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "enable",
  validateSearch: (search: Record<string, unknown>): EnableSearch => parseEnableSearch(search),
  component: Enable,
});

export const workspaceAgentNewRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agents/new",
  validateSearch: (search: Record<string, unknown>): { sourceSessionId?: string } =>
    typeof search.sourceSessionId === "string" && search.sourceSessionId.length > 0
      ? { sourceSessionId: search.sourceSessionId }
      : {},
  component: AgentNew,
});

export const workspaceAgentSetupRoute = createRoute({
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

export const workspaceAgentDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agents/$agentId",
  component: AgentDetail,
});

export const workspaceAgentEditRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agents/$agentId/edit",
  component: AgentEdit,
});

export const workspaceAgentSettingsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agents/$agentId/settings",
  component: AgentSettings,
});

export const workspaceReadyMadeAgentRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agents/ready-made/$templateKey",
  component: ReadyMadeAgent,
});

export const workspaceAgentIntroRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "agents/$agentId/introduce/$connectionId",
  component: AgentIntro,
});

// Bot templates became agents; old links land on Agents.
export const workspaceBotTemplatesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "bot-templates",
  component: BotTemplatesRedirect,
});

// Automations were called Schedules; their links in old messages and
// bookmarks still land on the same page.
export const workspaceLegacySchedulesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "schedules",
  validateSearch: automationsSearch,
  component: LegacySchedulesRedirect,
});

export const workspaceLegacyScheduleNewRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "schedules/new",
  validateSearch: newAutomationSearch,
  component: LegacyScheduleNewRedirect,
});

export const workspaceLegacyScheduleDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "schedules/$automationId",
  component: LegacyScheduleDetailRedirect,
});

export const workspaceLegacyScheduleEditRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "schedules/$automationId/edit",
  component: LegacyScheduleEditRedirect,
});

export const workspaceMeetingsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "meetings",
  component: Meetings,
});

export const workspaceMeetingDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "meetings/$recordingId",
  component: MeetingDetail,
});

export const workspacePlaygroundRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "playground",
  component: Playground,
});

export const workspaceDocumentsRoute = createRoute({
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

export const workspaceMemoryRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "memory",
  // Memory is Knowledge now: `?memory=<id>` (from a timeline step) opens that entry.
  validateSearch: (search: Record<string, unknown>): { memory?: string; from?: "brain" } => ({
    ...(typeof search.memory === "string" ? { memory: search.memory } : {}),
    ...(search.from === "brain" ? { from: "brain" as const } : {}),
  }),
  component: Memory,
});

type WorkspaceSettingsSearch = {
  section?: WorkspaceSettingsSection | "plugins";
  account?: string;
  view?: ModelsView | AccessUrlView | DeveloperView | "agent-defaults" | "meetings";
  key?: string;
  member?: string;
  webhook?: string;
  cloud?: CloudIdentityCloud;
  identity?: string;
} & ReturnToSearch;

function parseWorkspaceSettingsSearch(search: Record<string, unknown>): WorkspaceSettingsSearch {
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
}

export const workspaceSettingsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "settings",
  validateSearch: parseWorkspaceSettingsSearch,
  component: WorkspaceSettings,
});

export const workspaceStateRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "state",
  validateSearch: (search: Record<string, unknown>): KnowledgeSearch =>
    parseKnowledgeSearch(search),
  component: WorkspaceState,
});

export const workspaceArtifactsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "artifacts",
  validateSearch: artifactReturnSearch,
  component: Artifacts,
});

// Apps: the apps here and the ready-made ones to add (docs/app-packages.md).
export const workspaceAppsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "apps",
  validateSearch: artifactReturnSearch,
  component: Apps,
});

export const workspaceArtifactDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  // A Site's details, by tab; without a tab it opens the Site view instead.
  path: "artifacts/$artifactId",
  validateSearch: artifactReturnSearch,
  component: ArtifactDetail,
});

// A Site with its conversations beside it, where it is edited live. Every
// way into a Site opens it: the rail, the Artifacts list, links and Edit with
// Opengeni (`?new`, a new conversation with its composer focused).
export const workspaceSiteViewRoute = createRoute({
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
export const workspaceAppPageRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "apps/$appId/$",
  validateSearch: (search: Record<string, unknown>): { at?: string } =>
    typeof search.at === "string" ? { at: search.at } : {},
  component: AppPageOutlet,
});

// The sidebar's links and groups: your own, and the workspace default for admins.
export const workspaceSidebarRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "sidebar",
  component: SidebarCustomize,
});

export const workspaceEditableArtifactRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "artifacts/editable/$artifactId",
  validateSearch: artifactReturnSearch,
  component: EditableArtifact,
});

export const workspaceRetainedArtifactRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "artifacts/files/$artifactId",
  validateSearch: artifactReturnSearch,
  component: RetainedArtifact,
});

export const workspaceOrganizationRoute = createRoute({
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
export const workspaceAccountRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "account",
  validateSearch: (search: Record<string, unknown>): { checkout?: CheckoutOutcome } => {
    const checkout = parseCheckoutOutcome(search);
    return checkout ? { checkout } : {};
  },
  component: AccountRedirect,
});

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
  const search = workspaceInboxRoute.useSearch();
  return <LazyInboxRoute workspaceId={workspaceId} {...search} />;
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
  // The router keeps a value validateSearch dropped, as the URL has it, so an
  // unknown section or cloud is dropped again here: the page would be blank.
  const { section, account, view, key, member, webhook, cloud, identity } =
    parseWorkspaceSettingsSearch(workspaceSettingsRoute.useSearch());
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
