// A ready-made agent's guided setup in a browser: the production card and
// the setup chat's review, with an in-memory client. Nothing reaches a server.
// `?view=card|review`, `&template=<key>`, `&theme=light|dark`,
// `&save=<ms>|fail|fail-once` (how a review save answers), `&tools=none`,
// `&when=manual|alerts` (alerts: its first event), `&events=off` (a server without event triggers),
// `&webhook=1` (the workspace already has a webhook source for alerts),
// `&clouds=<comma-separated clouds with a default identity>` (or `none`), as
// seen by an admin.
// `window.__setupCalls` lists the client calls; `window.__sent` what the chat was told.
import { createRoot } from "react-dom/client";
import { OpenGeniApiError } from "@opengeni/sdk";
import { TooltipProvider } from "@opengeni/react/ui/tooltip";
import { AgentSetupPage } from "@opengeni/react/app/components/agents/agent-setup-page";
import AgentSetupReview from "@opengeni/react/app/components/agents/agent-setup-review";
import {
  AgentsTestHost,
  WORKSPACE_ID,
  appContext,
  fakeAgentsClient,
  makeAgent,
} from "../../../packages/react/test/agents-test-kit";
import optimizer from "../../../packages/core/src/agent-templates/optimizer.agent.json";
import prReviewer from "../../../packages/core/src/agent-templates/pr-reviewer.agent.json";
import incidentResponder from "../../../packages/core/src/agent-templates/incident-responder.agent.json";
import "../src/styles.css";

const params = new URLSearchParams(location.search);
const view = params.get("view") ?? "card";
const templateKey = params.get("template") ?? "optimizer";
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");
document.documentElement.dataset.ogTheme = theme;
const save = params.get("save") ?? "0";
const SESSION_ID = "77777777-7777-4777-8777-777777777777";
const templates = [prReviewer, optimizer, incidentResponder];
const template = templates.find((entry) => entry.key === templateKey) ?? optimizer;

const client = fakeAgentsClient([], {
  templates,
  // `1`: a webhook already here; `shared`: one its viewer may only use; `off`: one turned off.
  ...(params.get("webhook")
    ? {
        eventSources: [
          {
            id: "source-hook",
            name: "Alerts",
            kind: "webhook",
            adapter: "standard",
            status: params.get("webhook") === "off" ? "disabled" : "active",
            ...(params.get("webhook") === "shared" ? { viewerAccess: "use" } : {}),
            webhookUrl: "https://hooks.example.com/source-hook",
          },
        ],
      }
    : {}),
});
(window as unknown as { __setupCalls: unknown[] }).__setupCalls = client.calls;
(window as unknown as { __sent: string[] }).__sent = [];
const clouds = params.get("clouds");
if (clouds !== null) {
  const on = clouds === "none" ? [] : clouds.split(",");
  // `pending`: the identities never arrive, as while they load.
  (client as unknown as Record<string, unknown>).listAgentCloudIdentities =
    clouds === "pending"
      ? () => new Promise(() => undefined)
      : async () =>
          on.map((cloud, index) => ({
            id: `00000000-0000-4000-8000-00000000000${index}`,
            cloud,
            name: `${cloud}-readonly`,
            default: true,
            enabled: true,
          }));
}

const choice = {
  when:
    params.get("when") === "manual"
      ? { kind: "manual" }
      : params.get("when") === "alerts"
        ? { kind: "event", key: "template:0" }
        : {
            kind: "schedule",
            cadence: {
              rule: { frequency: "weekly", days: ["mon"], time: "09:00" },
              timeZone: "Europe/Oslo",
            },
          },
  tools: params.get("tools") === "none" ? [] : ["github.com"],
  updates: null,
  repositories: [],
  // `scope=`: what an older setup saved to look at.
  scope: params.get("scope"),
  // `approvals=ask`: both GitHub merge tools loosened to Ask first.
  approvals:
    params.get("approvals") === "ask"
      ? [
          { connector: "github.com", tool: "merge_pull_request", permission: "ask" },
          { connector: "github.com", tool: "pull_request_merge", permission: "ask" },
        ]
      : [],
  posts: null,
};

// The server's setup for this chat: a revision each save checks, one agent.
const state = {
  choice: choice as unknown,
  revision: 1,
  agentAdded: false,
  taskId: null as string | null,
  failedOnce: false,
  // `pending=1`: Turn on saves its trigger, and the scheduler sets it up a
  // moment later (`triggerPending`). `pending=fail`: the first trigger is
  // refused before anything is saved, so Add its trigger adds it.
  // `pending=rejected`: saved, but the scheduler can't accept its schedule.
  pending: params.get("pending"),
  triggerPending: false,
  triggerFailed: false,
  // `plan=`: the plan the setup chat saved; Turn on must name the same one.
  plan: params.get("plan"),
};
const setupView = () => ({
  sessionId: SESSION_ID,
  templateKey: template.key,
  describe: null,
  choice: state.choice,
  revision: state.revision,
  agentId: "agent-of-setup",
  active: state.agentAdded,
  agentAdded: state.agentAdded,
  triggerAdded: state.taskId !== null,
  triggerTaskId: state.taskId,
  triggerPending: state.triggerPending,
  triggerFailed: state.triggerFailed,
  plan: state.plan,
});
const fake = client as typeof client & Record<string, unknown>;
fake.getAgentSetup = async () => setupView();
// The chat saves another plan, as agent_setup_plan_save does, without this view hearing of it.
(window as unknown as { __savePlan: (plan: string | null) => void }).__savePlan = (plan) => {
  state.plan = plan;
  state.revision += 1;
};
fake.updateAgentSetup = async (
  _workspaceId: string,
  _id: string,
  request: { expectedRevision: number; choice?: unknown; plan?: string | null },
) => {
  client.calls.push(["updateAgentSetup", request]);
  const failing = save === "fail" || (save === "fail-once" && !state.failedOnce);
  await new Promise((resolve) => setTimeout(resolve, failing ? 600 : Number(save) || 0));
  if (failing) {
    state.failedOnce = true;
    throw new OpenGeniApiError(
      503,
      JSON.stringify({ error: { code: "unavailable", message: "The server is busy." } }),
    );
  }
  if (request.expectedRevision !== state.revision) {
    throw new OpenGeniApiError(
      409,
      JSON.stringify({
        error: {
          code: "conflict",
          message: "The setup changed.",
          details: { code: "agent_setup_revision_conflict" },
        },
      }),
    );
  }
  if (request.choice !== undefined) state.choice = request.choice;
  if (request.plan !== undefined) state.plan = request.plan || null;
  state.revision += 1;
  return setupView();
};
fake.activateAgentSetup = async (
  _workspaceId: string,
  _id: string,
  request: { expectedRevision: number; plan?: string; trigger: unknown },
) => {
  client.calls.push(["activateAgentSetup", request]);
  if (request.expectedRevision !== state.revision || (request.plan ?? null) !== state.plan) {
    throw new OpenGeniApiError(
      409,
      JSON.stringify({
        error: {
          code: "conflict",
          message: "The setup changed.",
          details: { code: "agent_setup_revision_conflict" },
        },
      }),
    );
  }
  const agentCreated = !state.agentAdded;
  state.agentAdded = true;
  const pending = request.trigger && state.taskId === null ? state.pending : null;
  state.pending = null;
  if (pending === "fail") {
    return {
      setup: setupView(),
      agent: makeAgent({ id: "agent-of-setup" as never, name: template.name }),
      agentCreated,
      trigger: null,
      triggerCreated: false,
      triggerError: { message: "The schedule limit was reached." },
    };
  }
  if (request.trigger && state.taskId === null) state.taskId = "task-of-setup";
  if (pending === "rejected") {
    state.triggerFailed = true;
  } else if (pending) {
    state.triggerPending = true;
    setTimeout(() => (state.triggerPending = false), 1_500);
  }
  return {
    setup: setupView(),
    agent: makeAgent({ id: "agent-of-setup" as never, name: template.name }),
    agentCreated,
    trigger: state.taskId ? { id: state.taskId } : null,
    triggerCreated: state.taskId !== null,
    triggerError: null,
  };
};
fake.triggerScheduledTask = async (_workspaceId: string, id: string, options: unknown) => {
  client.calls.push(["triggerScheduledTask", id, options]);
  return { id };
};

const context = appContext(client, {
  accessContext: {
    subjectId: "user-me",
    subjectLabel: "Maja",
    workspaceGrants: [
      {
        workspaceId: WORKSPACE_ID,
        subjectId: "user-me",
        permissions: [
          "sessions:read",
          "sessions:create",
          "scheduled_tasks:manage",
          "scheduled_tasks:run",
          ...(clouds !== null ? ["workspace:admin"] : []),
        ],
      },
    ],
    accountGrants: [],
  },
  ...(clouds !== null
    ? { workspaces: [{ id: WORKSPACE_ID, accountId: "acct", kind: "shared", name: "Team" }] }
    : {}),
  workspaceMcpCatalogReady: true,
  workspaceCapabilityCatalog: [],
  githubStatus: { status: "bound" },
  clientConfig: { eventTriggers: { enabled: params.get("events") !== "off" } },
});

const session = {
  id: SESSION_ID,
  workspaceId: WORKSPACE_ID,
  status: "idle",
  metadata: { agentSetup: { v: 1, templateKey: template.key, choice } },
  createdBy: { kind: "subject", subjectId: "user-me" },
  createdAt: "2026-12-14T09:00:00.000Z",
} as never;

function Screen() {
  if (view === "review") {
    return (
      <div className="mx-auto w-full max-w-[720px] px-4 py-6">
        <AgentSetupReview
          session={session}
          events={[{ type: "turn.completed" } as never]}
          onSend={async (text) => {
            // What the chat is told, for the checks.
            (window as unknown as { __sent: string[] }).__sent.push(text);
            return null;
          }}
        />
      </div>
    );
  }
  return (
    <AgentSetupPage
      workspaceId={WORKSPACE_ID}
      templateKey={template.key}
      startChat={async () => true}
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <TooltipProvider>
    <AgentsTestHost context={context}>
      <div className="flex min-h-dvh min-w-0 flex-col bg-bg text-fg">
        <Screen />
      </div>
    </AgentsTestHost>
  </TooltipProvider>,
);
