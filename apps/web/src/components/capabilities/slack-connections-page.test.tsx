import { afterAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { OpenGeniApiError } from "@opengeni/sdk/browser";
import * as SonnerPackage from "sonner";

// React reads the DOM when it loads (input events), so register first.
GlobalRegistrator.register({ url: "https://example.test/workspaces/w/capabilities" });
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

const WORKSPACE_ID = "33333333-3333-4333-8333-333333333333";
const ACCOUNT_ID = "22222222-2222-4222-8222-222222222222";
const CONNECTION_ID = "66666666-6666-4666-8666-666666666666";

let botsLoad: () => Promise<unknown> = async () => {
  throw new OpenGeniApiError(503, "{}", { code: "service_unavailable" });
};
const botLoads = mock(() => botsLoad());
const served: Record<string, unknown> = {
  connectTransport: () => ({}),
  listAvailableOpenGeniSlackBots: botLoads,
  listOpenGeniSlackAgents: async () => ({ agents: [], routingEnabled: true }),
  listAgents: async () => agentsInSlack,
};
let agentsInSlack: unknown[] = [];
const navigations: unknown[] = [];
// Anything else the page asks for is refused, as a server without it would.
const client = new Proxy(served, {
  get: (target, property) =>
    typeof property !== "string" || property in target || property === "then"
      ? Reflect.get(target, property)
      : async () => {
          throw new OpenGeniApiError(404, "{}");
        },
});
const context = {
  client,
  workspaces: [{ id: WORKSPACE_ID, accountId: ACCOUNT_ID, kind: "shared", name: "Platform" }],
  managedSelfContext: null,
  accessContext: {
    mode: "managed",
    subjectId: "subject-a",
    accountGrants: [],
    workspaceGrants: [
      {
        workspaceId: WORKSPACE_ID,
        accountId: ACCOUNT_ID,
        subjectId: "subject-a",
        permissions: ["workspace:admin", "connections:read", "connections:write"],
      },
    ],
    defaultAccountId: ACCOUNT_ID,
    defaultWorkspaceId: WORKSPACE_ID,
  },
};
mock.module("@opengeni/react/app/app-context", () => ({ useAppContext: () => context }));
mock.module("sonner", () => ({
  ...SonnerPackage,
  toast: Object.assign(() => undefined, { success: () => undefined, error: () => undefined }),
}));

// Keep every real export; only navigation is recorded.
const navigation = await import("@opengeni/react/app/lib/navigation");
mock.module("@opengeni/react/app/lib/navigation", () => ({
  ...navigation,
  useNavigate: () => async (options: unknown) => {
    navigations.push(options);
  },
}));

const { SlackConnectionsPage, SLACK_AGENTS_MOVED_HERE } = await import("./slack-connections-page");

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

function button(host: ParentNode, label: string) {
  const match = [...host.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}

function renderPage(refresh: () => Promise<void>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const page = (
    <SlackConnectionsPage
      workspaceId={WORKSPACE_ID}
      items={[]}
      connections={null}
      connectionsLoadFailed
      bindings={[]}
      refresh={refresh}
      onRuntimeChanged={() => undefined}
      onBack={() => undefined}
    />
  );
  return { host, root, page };
}

test("after the Slack workspaces fail to load, the page says why and Retry loads both again", async () => {
  const refresh = mock(async () => undefined);
  const { host, root, page } = renderPage(refresh);
  await act(async () => root.render(page));
  await settle();
  // Not "Add a Slack workspace": nothing says there is none.
  expect(host.textContent).toContain("Couldn't load all Slack connections");
  expect(host.textContent).not.toContain("Add a Slack workspace");
  // Slack agents moved to Agents; nothing here creates one.
  expect(host.textContent).not.toContain("Create agent");
  expect(host.textContent).not.toContain(SLACK_AGENTS_MOVED_HERE);

  // Retry loads both again: the shared bots and this workspace's connections.
  const loadsBefore = botLoads.mock.calls.length;
  botsLoad = async () => ({
    connections: [
      { id: CONNECTION_ID, accountId: ACCOUNT_ID, workspaceId: WORKSPACE_ID, status: "active" },
    ],
    organizationSharedConnectionIds: [],
  });
  await act(async () => button(host, "Retry").click());
  await settle();
  expect(botLoads.mock.calls.length).toBe(loadsBefore + 1);
  expect(refresh).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
  host.remove();
});

test("when an agent is in Slack, a notice says Slack agents are now agents and opens Agents", async () => {
  agentsInSlack = [{ id: "a1", name: "Release manager", slack: [{ handle: "releases" }] }];
  const { host, root, page } = renderPage(async () => undefined);
  await act(async () => root.render(page));
  await settle();
  expect(host.textContent).toContain(SLACK_AGENTS_MOVED_HERE);
  await act(async () => button(host, "Open Agents").click());
  expect(navigations).toEqual([
    { to: "/workspaces/$workspaceId/agents", params: { workspaceId: WORKSPACE_ID } },
  ]);
  await act(async () => root.unmount());
  host.remove();
});

test("on an install without a Slack app, an admin gets Create Slack app and then the settings to set", async () => {
  agentsInSlack = [];
  const createUrl = "https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D";
  served.getOpenGeniSlackAppSetup = async () => ({
    open: true,
    createUrl,
    manifest: "{}",
    missingSettings: [
      "OPENGENI_SLACK_CLIENT_ID",
      "OPENGENI_SLACK_CLIENT_SECRET",
      "OPENGENI_SLACK_SIGNING_SECRET",
      "OPENGENI_INTEGRATIONS_ENABLED",
    ],
  });
  const opened: unknown[][] = [];
  const realOpen = window.open;
  window.open = ((...args: unknown[]) => {
    opened.push(args);
    return null;
  }) as typeof window.open;
  const { host, root, page } = renderPage(async () => undefined);
  try {
    await act(async () => root.render(page));
    await settle();
    // Add Slack workspace could only say Slack isn't set up, so it gives way.
    expect(() => button(host, "Add Slack workspace")).toThrow();
    expect(host.textContent).toContain("Slack isn't set up on this server yet");
    button(host, "Copy manifest");
    await act(async () => button(host, "Create Slack app").click());
    expect(opened).toEqual([[createUrl, "_blank", "noopener,noreferrer"]]);
    expect(host.textContent).toContain("Finish setting up Slack");
    expect(host.textContent).toContain(
      "Copy the app's Client ID, Client Secret and Signing Secret (under Basic Information) into OPENGENI_SLACK_CLIENT_ID, OPENGENI_SLACK_CLIENT_SECRET and OPENGENI_SLACK_SIGNING_SECRET. " +
        'Set OPENGENI_INTEGRATIONS_ENABLED to "true". ' +
        "Restart Opengeni, then in Slack choose Retry next to the Request URL under Event Subscriptions.",
    );
  } finally {
    window.open = realOpen;
    delete served.getOpenGeniSlackAppSetup;
    await act(async () => root.unmount());
    host.remove();
  }
});

test("when the server offers no Slack app setup, an admin keeps Add Slack workspace", async () => {
  const { host, root, page } = renderPage(async () => undefined);
  await act(async () => root.render(page));
  await settle();
  button(host, "Add Slack workspace");
  expect(host.textContent).not.toContain("Create Slack app");
  await act(async () => root.unmount());
  host.remove();
});
