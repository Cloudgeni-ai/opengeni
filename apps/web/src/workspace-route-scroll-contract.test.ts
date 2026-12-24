import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { moduleSource } from "../../../packages/testing/src/module-source";

type ScrollContract =
  | { kind: "page"; source: string; scrollSource?: string }
  | { kind: "self-managed"; source: string; scrollSource?: string }
  | { kind: "redirect" };

const workspaceRouteContracts = {
  workspaceIndexRoute: { kind: "redirect" },
  workspaceAgentRoute: { kind: "redirect" },
  workspaceReadyMadeAgentRoute: { kind: "page", source: "routes/agents.tsx" },
  workspaceRetiredPriorityRoute: { kind: "redirect" },
  workspaceSessionsRoute: {
    kind: "self-managed",
    source: "../../../packages/react/src/app/routes/sessions-index.tsx",
    // Home renders its scroll model through the shared new-chat layout.
    scrollSource: "../../../packages/react/src/app/components/new-chat-layout.tsx",
  },
  workspaceSessionRoute: {
    kind: "self-managed",
    source: "../../../packages/react/src/app/routes/session.tsx",
  },
  workspacePlaygroundRoute: { kind: "self-managed", source: "routes/playground.tsx" },
  // Secrets: the list, each vault and each item only match the URL; the
  // parent's single Secrets component renders them inside one ContentPage.
  workspaceSecretsRoute: { kind: "page", source: "routes/secrets.tsx" },
  workspaceSecretsIndexRoute: { kind: "page", source: "routes/secrets.tsx" },
  workspaceSecretsVaultRoute: { kind: "page", source: "routes/secrets.tsx" },
  workspaceSecretsItemRoute: { kind: "page", source: "routes/secrets.tsx" },
  workspaceRigsRoute: { kind: "page", source: "routes/rigs.tsx" },
  workspaceRigDetailRoute: { kind: "page", source: "routes/rig-detail.tsx" },
  workspaceMachinesRoute: { kind: "page", source: "routes/machines.tsx" },
  // Computer use moved to This computer; the old URL redirects.
  workspaceComputerUseRoute: { kind: "redirect" },
  workspaceThisComputerRoute: { kind: "page", source: "routes/this-computer.tsx" },
  workspaceReadOnlyChatsRoute: { kind: "page", source: "routes/read-only-chats.tsx" },
  workspaceLegacyReadOnlyChatsRoute: { kind: "redirect" },
  workspaceInboxRoute: { kind: "page", source: "routes/inbox.tsx" },
  // Get started was retired; old links redirect to the matching setup or Agents.
  workspaceGetStartedRoute: { kind: "redirect" },
  workspaceEnableRoute: { kind: "page", source: "routes/enable.tsx" },
  workspaceInsightsRoute: { kind: "page", source: "routes/insights.tsx" },
  workspaceCapabilitiesRoute: {
    kind: "self-managed",
    source: "routes/capabilities.tsx",
  },
  workspaceLegacyCapabilitiesRoute: { kind: "redirect" },
  workspaceAutomationsRoute: { kind: "page", source: "routes/automations.tsx" },
  workspaceAutomationNewRoute: { kind: "page", source: "routes/automations.tsx" },
  workspaceAutomationDetailRoute: { kind: "page", source: "routes/automations.tsx" },
  workspaceAutomationEditRoute: { kind: "page", source: "routes/automations.tsx" },
  workspaceAutomationTemplatesRoute: { kind: "page", source: "routes/automations.tsx" },
  workspaceAgentsRoute: { kind: "page", source: "routes/agents.tsx" },
  workspaceAgentNewRoute: { kind: "page", source: "routes/agents.tsx" },
  workspaceAgentSetupRoute: { kind: "page", source: "routes/agents.tsx" },
  workspaceAgentDetailRoute: { kind: "page", source: "routes/agents.tsx" },
  workspaceAgentEditRoute: { kind: "page", source: "routes/agents.tsx" },
  workspaceAgentIntroRoute: { kind: "page", source: "routes/agents.tsx" },
  workspaceAgentSettingsRoute: { kind: "page", source: "routes/agents.tsx" },
  // Bot templates became agents.
  workspaceBotTemplatesRoute: { kind: "redirect" },
  workspaceEventSourcesRoute: { kind: "page", source: "routes/automations.tsx" },
  workspaceEventSourceNewRoute: { kind: "page", source: "routes/automations.tsx" },
  workspaceEventSourceDetailRoute: { kind: "page", source: "routes/automations.tsx" },
  // The old Schedules URLs redirect to Automations.
  workspaceLegacySchedulesRoute: { kind: "redirect" },
  workspaceLegacyScheduleNewRoute: { kind: "redirect" },
  workspaceLegacyScheduleDetailRoute: { kind: "redirect" },
  workspaceLegacyScheduleEditRoute: { kind: "redirect" },
  workspaceMeetingsRoute: { kind: "page", source: "routes/meetings.tsx" },
  workspaceMeetingDetailRoute: { kind: "page", source: "routes/meetings.tsx" },
  workspaceDocumentsRoute: { kind: "redirect" },
  workspaceMemoryRoute: { kind: "redirect" },
  workspaceStateRoute: {
    kind: "page",
    source: "routes/workspace-state.tsx",
    scrollSource: "components/knowledge/knowledge-page.tsx",
  },
  workspaceArtifactsRoute: {
    kind: "page",
    source: "../../../packages/react/src/app/routes/artifacts.tsx",
  },
  workspaceAppsRoute: {
    kind: "page",
    source: "../../../packages/react/src/app/routes/apps.tsx",
  },
  workspaceArtifactDetailRoute: {
    kind: "page",
    source: "../../../packages/react/src/app/routes/artifacts.tsx",
  },
  workspaceRetainedArtifactRoute: {
    kind: "page",
    source: "../../../packages/react/src/app/routes/retained-artifact.tsx",
  },
  // The Site fills the canvas beside its conversations column; each pane scrolls itself.
  workspaceSiteViewRoute: {
    kind: "self-managed",
    source: "../../../packages/react/src/app/routes/site-view.tsx",
  },
  // An App opened from the sidebar fills the canvas; the rail shell draws it
  // (kept open across switches) and the App scrolls itself.
  workspaceAppPageRoute: {
    kind: "self-managed",
    source: "../../../packages/react/src/app/routes/app-page.tsx",
  },
  workspaceSidebarRoute: { kind: "page", source: "routes/sidebar-customize.tsx" },
  workspaceEditableArtifactRoute: {
    kind: "self-managed",
    source: "routes/editable-artifact.tsx",
  },
  workspaceSettingsRoute: {
    kind: "page",
    source: "routes/workspace-settings.tsx",
    scrollSource: "components/settings/settings-sidebar.tsx",
  },
  workspaceOrganizationRoute: {
    kind: "page",
    source: "routes/org-settings.tsx",
    scrollSource: "components/settings/settings-sidebar.tsx",
  },
  workspaceAccountRoute: { kind: "redirect" },
  // The tool approval page is a standalone consent frame that scrolls itself.
  workspaceToolApprovalRoute: { kind: "self-managed", source: "routes/tool-approval.tsx" },
} satisfies Record<string, ScrollContract>;

async function source(path: string): Promise<string> {
  return moduleSource(join("apps/web/src", path));
}

describe("workspace route scroll ownership", () => {
  test("classifies every route mounted inside the fixed app canvas", async () => {
    const app = await source("app-routes");
    const workspaceChildren = app.match(/workspaceRoute\.addChildren\(\[([\s\S]*?)\n  \]\),/);
    const workspaceChildrenSource = workspaceChildren?.[1];
    expect(workspaceChildrenSource).toBeDefined();
    if (!workspaceChildrenSource) throw new Error("Workspace route children were not found");

    const registeredRoutes = Array.from(
      // Leaf routes (`workspaceXRoute,`) and parents with nested children
      // (`workspaceXRoute.addChildren([`).
      workspaceChildrenSource.matchAll(/^\s+(workspace[A-Z]\w+Route)(?:,|\.addChildren\(\[)$/gm),
      (match) => match[1],
    ).sort();

    expect(registeredRoutes).toEqual(Object.keys(workspaceRouteContracts).sort());
  });

  test("ordinary pages use ContentPage and workbenches declare self-managed overflow", async () => {
    const sources = new Map<string, string>();
    for (const contract of Object.values(workspaceRouteContracts)) {
      if (contract.kind === "redirect" || sources.has(contract.source)) continue;
      sources.set(contract.source, await source(contract.source));
      const scrollSource = "scrollSource" in contract ? contract.scrollSource : undefined;
      if (scrollSource && !sources.has(scrollSource)) {
        sources.set(scrollSource, await source(scrollSource));
      }
    }

    for (const [route, contract] of Object.entries(workspaceRouteContracts)) {
      if (contract.kind === "redirect") continue;
      const routeSource = sources.get(contract.source)!;
      if (contract.kind === "page") {
        const explicitScrollSource = "scrollSource" in contract ? contract.scrollSource : undefined;
        const scrollSource = sources.get(explicitScrollSource ?? contract.source)!;
        expect(scrollSource, `${route} must render the canonical ContentPage scrollport`).toContain(
          "<ContentPage",
        );
      } else {
        const explicitScrollSource = "scrollSource" in contract ? contract.scrollSource : undefined;
        expect(
          explicitScrollSource ? sources.get(explicitScrollSource)! : routeSource,
          `${route} must declare its intentional internal scroll model`,
        ).toContain('data-workspace-scroll-owner="self-managed"');
      }
    }
  });

  test("settings shells consume the app canvas remainder instead of reclaiming the viewport", async () => {
    const sharedSource = await source("components/settings/settings-sidebar.tsx");
    const shellClasses = sharedSource.match(/export const SETTINGS_SHELL_CLASS =\s*"([^"]+)"/)?.[1];
    expect(shellClasses, "shared settings layout must fit below persistent app chrome").toContain(
      "h-full",
    );
    expect(shellClasses).toContain("min-h-0");
    expect(shellClasses).not.toContain("h-dvh");
    for (const path of [
      "components/settings/workspace-settings-shell.tsx",
      "components/settings/personal-settings-shell.tsx",
    ]) {
      const shellSource = await source(path);
      expect(shellSource, `${path} must render the shared settings shell`).toContain(
        "<SettingsShell",
      );
      expect(shellSource).not.toContain("h-dvh");
    }
  });

  test("legacy max-width wrappers cannot return as route scroll owners", async () => {
    const legacyWrapper =
      'className="mx-auto flex w-full max-w-5xl flex-1 flex-col px-4 py-5 sm:px-6 lg:px-8"';
    for (const path of [
      "routes/automations.tsx",
      "routes/rigs.tsx",
      "routes/rig-detail.tsx",
      "routes/machines.tsx",
    ]) {
      expect(await source(path), path).not.toContain(legacyWrapper);
    }
  });
});
