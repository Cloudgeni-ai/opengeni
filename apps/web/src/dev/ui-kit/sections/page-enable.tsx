import { useMemo, useState, type ReactNode } from "react";
import type { AgentTemplate, SetupReadiness } from "@opengeni/sdk";
import { OpenGeniProvider } from "@opengeni/react";
import { AppContext } from "@opengeni/react/app/app-context";
import { AvailableApps } from "@opengeni/react/app/components/artifacts/available-apps";
import { Button } from "@opengeni/react/ui/button";
import workSummary from "../../../../../../packages/core/src/app-templates/work-summary.app.json";
import { EnablePage } from "../../../components/enable/enable-page";
import { FirstAgentStep } from "../../../components/onboarding/first-agent-step";
import { OnboardingUseCaseStep } from "../../../components/onboarding/use-case-step";
import { KitCanvas, KitSection } from "../kit";

/*
 * DEV only. The production Enable page and first-run questions (how you'll
 * use it, then your first agent) over an in-memory client. Which connections are on is a fixture
 * choice; nothing is written anywhere.
 */

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";

type State =
  | "first-agent"
  | "enable-nothing"
  | "enable-ready"
  | "enable-ask-admin"
  | "enable-app"
  | "enable-app-added"
  | "apps-available"
  | "onboarding";

const STATES: { value: State; label: string }[] = [
  { value: "first-agent", label: "First agent" },
  { value: "enable-nothing", label: "Enable: nothing connected" },
  { value: "enable-ready", label: "Enable: ready" },
  { value: "enable-ask-admin", label: "Enable: ask an admin" },
  { value: "enable-app", label: "Enable: ready-made app" },
  { value: "enable-app-added", label: "Enable: app already added" },
  { value: "apps-available", label: "Apps: ready-made" },
  { value: "onboarding", label: "First run" },
];

// The real ready-made apps, as listAppTemplates returns them.
const APP_TEMPLATES = [workSummary];

const SETUP_NONE = {
  connections: [],
  repository: null,
  worksWellWith: null,
  wontDoWithoutAsking: [],
  firstMessage: null,
  firstJob: null,
};

const TEMPLATES = [
  {
    key: "dependency-updater",
    name: "Dependency updater",
    description: "Batches patch and minor upgrades into one pull request a week.",
    suggestedTriggers: [{ name: "Every Monday morning", oneClick: true }],
    setup: {
      connections: [
        {
          provider: "github.com",
          name: "GitHub",
          required: true,
          why: "Reads the repository and opens the upgrade pull request.",
        },
      ],
      repository: "required",
      worksWellWith: "pr-reviewer",
      wontDoWithoutAsking: [
        {
          text: "Merge a pull request",
          permission: "block",
          connector: "github.com",
          tools: ["merge_pull_request"],
        },
        {
          text: "Upgrade a major version",
          permission: "block",
          connector: "github.com",
          tools: ["merge_pull_request"],
        },
      ],
      firstMessage: "Say hello.",
      firstJob: "Open this week's upgrade pull request now.",
    },
  },
  {
    key: "pr-reviewer",
    name: "PR reviewer",
    description: "Reviews pull requests.",
    suggestedTriggers: [{ name: "When a pull request opens", oneClick: true }],
    setup: {
      ...SETUP_NONE,
      connections: [
        { provider: "github.com", name: "GitHub", required: true, why: "Reads pull requests." },
      ],
    },
  },
  {
    key: "triage",
    name: "Triage",
    description: "Sorts new issues.",
    suggestedTriggers: [{ name: "When a Linear issue is created" }],
    setup: {
      ...SETUP_NONE,
      connections: [
        { provider: "linear.app", name: "Linear", required: false, why: "Labels Linear issues." },
      ],
    },
  },
  {
    key: "product-analyst",
    name: "Product analyst",
    description: "Writes a weekly report.",
    suggestedTriggers: [{ name: "Every Monday morning", oneClick: true }],
    setup: {
      ...SETUP_NONE,
      connections: [
        { provider: "posthog.com", name: "PostHog", required: true, why: "Reads analytics." },
      ],
    },
  },
] as unknown as AgentTemplate[];

function readiness(connected: boolean, canConnect = true): SetupReadiness {
  return {
    ready: connected,
    reason: connected
      ? null
      : canConnect
        ? "Connect GitHub to turn this on."
        : "An admin needs to connect GitHub.",
    connections: [
      {
        provider: "github.com",
        name: "GitHub",
        mcpUrl: null,
        required: true,
        why: "Reads the repository and opens the upgrade pull request.",
        connected,
        canConnect,
        catalogItemId: "github",
        connectVia: null,
      },
      {
        provider: "slack.com",
        name: "Slack",
        mcpUrl: null,
        required: false,
        why: "Posts a line when the pull request is up.",
        connected: false,
        canConnect: true,
        catalogItemId: "slack",
        connectVia: null,
      },
    ],
    missing: connected
      ? []
      : [{ kind: "connection", provider: "github.com", name: "GitHub", reason: "" }],
    requiredConnected: connected ? 1 : 0,
    requiredTotal: 1,
  };
}

function fixtureClient(state: State) {
  const client = {
    listAgentTemplates: async () => TEMPLATES,
    listAppTemplates: async () => APP_TEMPLATES,
    // Work summary is already added in "enable-app-added".
    listAppPackageStatus: async () =>
      state === "enable-app-added"
        ? [
            {
              appId: "kit-work-summary",
              title: workSummary.name,
              packageId: workSummary.package.packageId,
              packageVersion: workSummary.package.packageVersion,
              archived: false,
              customized: false,
              skills: [],
              automations: [],
              previous: null,
              update: null,
            },
          ]
        : [],
    getAgentTemplateReadiness: async () =>
      readiness(state === "enable-ready", state !== "enable-ask-admin"),
    requestSetupConnection: async () => ({ status: "requested", adminsAsked: 2 }),
    listAgents: async () => [],
    listScheduledTasks: async () => [],
  };
  return new Proxy(client as Record<string, unknown>, {
    get(target, key) {
      if (typeof key !== "string") return undefined;
      if (key in target) return target[key];
      if (key === "then") return undefined;
      return async () => (key.startsWith("list") ? Object.assign([], { items: [] }) : {});
    },
  });
}

// What the workspace's GitHub shares with Opengeni, for the Repositories row.
const GITHUB_REPOS = ["acme/api", "acme/web", "acme/infra", "acme/docs"].map((fullName, index) => ({
  id: index + 1,
  installationId: 1,
  fullName,
  name: fullName.split("/")[1]!,
  private: true,
  htmlUrl: `https://github.com/${fullName}`,
  cloneUrl: `https://github.com/${fullName}.git`,
  defaultBranch: "main",
  accountLogin: "acme",
  accountType: "Organization",
}));

function Provider({ state, children }: { state: State; children: ReactNode }) {
  const value = useMemo(
    () => ({
      client: fixtureClient(state),
      githubStatus: { status: "bound" },
      githubRepos: GITHUB_REPOS,
      githubCatalogReady: true,
      accessContext: {
        subjectId: "kit-person",
        workspaceGrants: [
          { workspaceId: WORKSPACE_ID, permissions: ["sessions:create", "artifacts:publish"] },
        ],
        accountGrants: [],
      },
      workspaces: [{ id: WORKSPACE_ID, name: "Platform", kind: "shared", settings: {} }],
    }),
    [state],
  );
  return (
    <OpenGeniProvider client={value.client as never} workspaceId={WORKSPACE_ID}>
      <AppContext.Provider value={value as never}>{children}</AppContext.Provider>
    </OpenGeniProvider>
  );
}

export default function EnableSection() {
  const initial = new URLSearchParams(window.location.search).get("state");
  const [state, setState] = useState<State>(
    STATES.some((entry) => entry.value === initial) ? (initial as State) : "first-agent",
  );
  return (
    <KitSection sectionKey="page-enable">
      <div className="flex flex-wrap items-center gap-2">
        {STATES.map((entry) => (
          <Button
            key={entry.value}
            size="sm"
            variant={entry.value === state ? "default" : "outline"}
            onClick={() => setState(entry.value)}
          >
            {entry.label}
          </Button>
        ))}
      </div>
      <KitCanvas className="min-h-[640px]" padding={false}>
        <div data-kit-enable-state={state}>
          <Provider key={state} state={state}>
            {state === "first-agent" ? (
              <FirstAgentStep
                workspaceId={WORKSPACE_ID}
                onChoose={() => undefined}
                onSkip={() => undefined}
              />
            ) : state === "onboarding" ? (
              <OnboardingUseCaseStep onChoose={() => undefined} />
            ) : state === "apps-available" ? (
              <div className="p-6">
                <AvailableApps
                  workspaceId={WORKSPACE_ID}
                  installed={[]}
                  onChoose={() => undefined}
                />
              </div>
            ) : state === "enable-app" || state === "enable-app-added" ? (
              <EnablePage
                workspaceId={WORKSPACE_ID}
                subject={{ kind: "app", templateKey: "work-summary" }}
                back={{ label: "Apps", onClick: () => undefined }}
              />
            ) : (
              <EnablePage
                workspaceId={WORKSPACE_ID}
                subject={{ kind: "agent", templateKey: "dependency-updater" }}
                back={{ label: "Agents", onClick: () => undefined }}
              />
            )}
          </Provider>
        </div>
      </KitCanvas>
    </KitSection>
  );
}
