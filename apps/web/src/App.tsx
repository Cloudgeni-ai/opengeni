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
import { configureAppLinks } from "@opengeni/react/app/lib/app-links";
import { installDesktopShell } from "@opengeni/react/app/lib/desktop";
import { recordFeedbackNavigation } from "@opengeni/react/app/lib/feedback-trail";
import { warmAppPages } from "@opengeni/react/app/lib/warm-pages";
import { RouterProvider } from "@tanstack/react-router";
import {
  LazyAgentsRoute,
  LazyAppsRoute,
  LazyArtifactsRoute,
  LazyAutomationsRoute,
  LazyCapabilitiesRoute,
  LazyInboxRoute,
  LazyMeetingsRoute,
  LazySessionRoute,
  LazySessionsIndexRoute,
  LazyWorkspaceStateRoute,
  agentsRouteModule,
  appsRouteModule,
  artifactsRouteModule,
  automationsRouteModule,
  capabilitiesRouteModule,
  inboxRouteModule,
  meetingsRouteModule,
  sessionRouteModule,
  sessionsIndexRouteModule,
  workspaceStateRouteModule,
} from "./app-routes/lazy-pages";
import { router } from "./app-routes/router";
import { showOrLeaveSettings } from "./lib/settings-return";

export {
  workspaceAgentPath,
  workspaceSessionPath,
  workspaceSessionsPath,
} from "@opengeni/react/app/lib/routes";
export { appRoutePattern, appDestinationRoutePattern } from "./app-routes/router";

installDesktopShell(
  (path) => router.history.push(path),
  (path, toggle) =>
    showOrLeaveSettings({
      // Where the router is going, also while that page still loads.
      pathname: router.latestLocation.pathname,
      shownPathname: router.state.resolvedLocation?.pathname,
      path,
      toggle,
      navigate: (to) => router.history.push(to),
      goBack: () => router.history.back(),
    }),
);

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

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

export function App() {
  return <RouterProvider router={router} />;
}
