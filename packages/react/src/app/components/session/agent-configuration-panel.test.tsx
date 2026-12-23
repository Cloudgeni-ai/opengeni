import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { allAgentCapabilities } from "@opengeni/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";

import type { Session } from "../../types";

const workspaceId = "00000000-0000-4000-8000-000000000101";
const sessionId = "00000000-0000-4000-8000-000000000102";
const getAgentLearningSettings = mock(
  async (_workspace: string, scope: string, source?: { kind: string; id: string }) => ({
    ownerKey: scope,
    contextKey: source ? `${source.kind}:${source.id}` : "defaults",
    version: 1,
    settings: source ? {} : { knowledge: "review_first" },
  }),
);
const navigate = mock(async (_options: unknown) => undefined);
const context = {
  client: {
    getAgentLearningSettings,
    saveAgentLearningSettings: mock(async () => ({})),
    getSessionConfiguration: mock(async () => session()),
    getSessionTenancyCreateCapabilities: mock(async () => ({ canCreatePrivate: true })),
  },
  workspaces: [
    {
      id: workspaceId,
      accountId: "account-1",
      kind: "shared",
      name: "Design preview",
      settings: {},
      agentInstructions: null,
    },
  ],
  accessContext: {
    subjectId: "user-1",
    accountGrants: [],
    workspaceGrants: [{ workspaceId, permissions: ["sessions:control"] }],
  },
  clientConfig: {
    agentConfig: { enabled: true, defaultForNewSessions: true, capabilities: [] },
  } as {
    agentConfig: { enabled: boolean; defaultForNewSessions: boolean; capabilities: never[] };
    sessionArchive?: { enabled: true; idleDays: number; maxIdleDays?: number } | undefined;
  },
  managedSelfContext: null,
  workspaceDefaultToolIds: [],
  toolMcpServers: [],
  captureWorkspaceInvocation: () => ({}),
  ownsWorkspaceInvocation: () => true,
};
mock.module("../../app-context", () => ({
  useAppContext: () => context,
  useOptionalAppContext: () => context,
}));
// The rest of the module stays real: the agent form reaches the composer's
// model picker, whose shortcut wiring imports other navigation hooks.
const realNavigation = await import("../../lib/navigation");
mock.module("../../lib/navigation", () => ({ ...realNavigation, useNavigate: () => navigate }));
mock.module("sonner", () => ({
  toast: Object.assign(() => 0, { error: () => 0, success: () => 0 }),
}));
const { AgentConfigurationPanel } = await import("./agent-configuration-panel");
const { NewAgentPage } = await import("../agents/agent-form-page");

beforeAll(() => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined }).IS_REACT_ACT_ENVIRONMENT =
    true;
  Element.prototype.scrollIntoView = () => undefined;
});
afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: sessionId,
    workspaceId,
    agent: {
      version: 1,
      from: "all",
      capabilities: allAgentCapabilities(),
      unavailable: [],
      identity: null,
      renderer: "markdown",
      source: "workspace_default",
    },
    toolPolicyVersion: 1,
    mcpServers: [],
    tools: [],
    memoryScope: "workspace",
    ...overrides,
  } as unknown as Session;
}

async function settle() {
  for (let index = 0; index < 4; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
}

test("the Agent tab is one page: Identity, then Capabilities with Agent learning inside", async () => {
  getAgentLearningSettings.mockClear();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(<AgentConfigurationPanel session={session()} onReloadSession={async () => {}} />),
    );
    await settle();
    const headings = [...container.querySelectorAll("[data-agent-section] > div > h3")].map(
      (heading) => heading.textContent,
    );
    expect(headings).toEqual(["Identity", "Capabilities"]);
    // Where each part comes from. The workspace identity is retired, so an
    // empty identity is Opengeni's own and links to no workspace setting.
    const identity = container.querySelector<HTMLElement>('[data-agent-section="Identity"]')!;
    expect(identity.textContent).toContain("Opengeni's default");
    expect(identity.querySelector<HTMLAnchorElement>("a[href*='view=agent-defaults']")).toBeNull();
    const capabilities = container.querySelector<HTMLElement>(
      '[data-agent-section="Capabilities"]',
    )!;
    expect(capabilities.textContent).toContain("Workspace default");
    // This chat's learning is read and shown inside Knowledge and Skills.
    expect(getAgentLearningSettings).toHaveBeenCalledWith(workspaceId, "workspace", {
      kind: "chat",
      id: sessionId,
    });
    const knowledge = capabilities.querySelector<HTMLElement>('[data-capability="knowledge"]')!;
    expect(knowledge.textContent).toContain("Read and write · Review first");
    expect(knowledge.textContent).toContain("can save to them");
    expect(capabilities.querySelector('[data-capability="skills"]')?.textContent).toContain(
      "Read and write",
    );
    expect(capabilities.querySelector('[data-capability="webSearch"]')?.textContent).not.toContain(
      "Read and write",
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("read-only chat viewers do not fetch operator configuration", async () => {
  const read = context.client.getSessionConfiguration;
  read.mockClear();
  const grant = context.accessContext.workspaceGrants[0]!;
  const permissions = grant.permissions;
  grant.permissions = ["sessions:read"];
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(<AgentConfigurationPanel session={session()} onReloadSession={async () => {}} />),
    );
    await settle();
    expect(read).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Loading tool details");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    grant.permissions = permissions;
  }
});

test("configuration errors can be retried without blocking the settings", async () => {
  const read = context.client.getSessionConfiguration;
  read.mockClear();
  read.mockRejectedValueOnce(new Error("offline"));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(<AgentConfigurationPanel session={session()} onReloadSession={async () => {}} />),
    );
    await settle();
    expect(container.textContent).toContain("Could not load tool details.");
    const retry = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Try again",
    )!;
    await act(async () => retry.click());
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain("Could not load tool details.");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("a private chat's learning comes from your private chat settings", async () => {
  getAgentLearningSettings.mockClear();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <AgentConfigurationPanel
          session={session({ tenancy: { visibility: "private" } } as Partial<Session>)}
          onReloadSession={async () => {}}
        />,
      ),
    );
    await settle();
    expect(getAgentLearningSettings).toHaveBeenCalledWith(workspaceId, "personal", {
      kind: "chat",
      id: sessionId,
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("Chat settings from the composer opens the editor on Capabilities", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <AgentConfigurationPanel
          session={session()}
          onReloadSession={async () => {}}
          learningFocusRequest={1}
        />,
      ),
    );
    await settle();
    expect(container.textContent).toContain("Edit agent");
    expect(document.activeElement?.textContent).toBe("Capabilities");
    expect(document.activeElement?.tagName).toBe("H3");
    // Knowledge is one Off / Read / Read and write choice with its review mode beside it.
    const knowledge = container.querySelector<HTMLElement>('[data-capability="knowledge"]')!;
    expect(knowledge.textContent).toContain("Read and write");
    expect(knowledge.textContent).toContain("Saved knowledge");
    expect(knowledge.textContent).toContain("Edits to instructions");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("Storage offers Never archive automatically, with the workspace's own time, only where idle chats are archived", async () => {
  const { clientConfig, workspaces } = context;
  const updateSessionRetention = mock(
    async (_workspace: string, _session: string, request: { keepLive: boolean }) =>
      ({
        id: sessionId,
        workspaceId,
        retention: { keepLive: request.keepLive, archive: null },
      }) as unknown as Session,
  );
  const setSession = mock((_update: unknown) => undefined);
  Object.assign(context.client, { updateSessionRetention });
  Object.assign(context, { setSession });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const storageSection = () =>
    container.querySelector<HTMLElement>('[data-agent-section="Storage"]');
  try {
    // Off on this deployment: no Storage section at all.
    await act(async () =>
      root.render(<AgentConfigurationPanel session={session()} onReloadSession={async () => {}} />),
    );
    await settle();
    expect(storageSection()).toBeNull();

    context.clientConfig = {
      ...clientConfig,
      sessionArchive: { enabled: true, idleDays: 30, maxIdleDays: 90 },
    };
    context.workspaces = [
      {
        ...workspaces[0],
        id: workspaceId,
        settings: { sessionArchiveIdleDays: 60 },
      } as (typeof workspaces)[number],
    ];
    await act(async () =>
      root.render(
        <AgentConfigurationPanel
          session={session({ retention: { keepLive: false, archive: null } })}
          onReloadSession={async () => {}}
        />,
      ),
    );
    await settle();
    const storage = storageSection()!;
    expect(storage.textContent).toContain("Never archive automatically");
    expect(storage.textContent).toContain("no activity for 60 days are archived");
    const toggle = storage.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle.click());
    await settle();
    expect(updateSessionRetention).toHaveBeenCalledWith(workspaceId, sessionId, {
      keepLive: true,
    });
    expect(setSession).toHaveBeenCalled();

    // An archived chat has nothing left to exempt.
    await act(async () =>
      root.render(
        <AgentConfigurationPanel
          session={session({
            retention: {
              keepLive: false,
              archive: { state: "archived", archivedAt: "2026-01-01T00:00:00.000Z" },
            },
          })}
          onReloadSession={async () => {}}
        />,
      ),
    );
    await settle();
    expect(storageSection()).toBeNull();
  } finally {
    context.workspaces = workspaces;
    context.clientConfig = clientConfig;
    await act(async () => root.unmount());
    container.remove();
  }
});

test("create agent from chat prefills instructions from the explicit configuration read", async () => {
  const read = context.client.getSessionConfiguration;
  read.mockClear();
  read.mockImplementationOnce(async () =>
    session({ title: "Support", instructions: "Use the approved guide." }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(<NewAgentPage workspaceId={workspaceId} sourceSessionId={sessionId} />),
    );
    await settle();
    expect(read).toHaveBeenCalledWith(workspaceId, sessionId);
    expect([...container.querySelectorAll("textarea")].map((element) => element.value)).toContain(
      "Use the approved guide.",
    );
    expect([...container.querySelectorAll("input")].map((element) => element.value)).toContain(
      "Support",
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("the chat's Work without me switch shows its setting and saves it", async () => {
  const saved: unknown[] = [];
  const client = context.client as unknown as Record<string, unknown>;
  const original = client.updateSessionUnattended;
  (context as unknown as Record<string, unknown>).setSession = () => undefined;
  client.updateSessionUnattended = async (
    _workspaceId: string,
    _sessionId: string,
    request: { unattended: boolean },
  ) => {
    saved.push(request);
    return session({ unattended: request.unattended } as Partial<Session>);
  };
  try {
    for (const [unattended, checked] of [
      [true, "true"],
      [false, "false"],
      [undefined, null],
    ] as const) {
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      try {
        await act(async () =>
          root.render(
            <AgentConfigurationPanel
              session={session({ unattended } as Partial<Session>)}
              onReloadSession={async () => {}}
            />,
          ),
        );
        await settle();
        const row = container.querySelector("[data-unattended-setting]");
        // An older server sends no setting: no switch.
        const toggle = row?.querySelector<HTMLButtonElement>('[role="switch"]') ?? null;
        expect(toggle?.getAttribute("aria-checked") ?? null).toBe(checked);
        if (!toggle) continue;
        expect(row?.textContent).toContain("Work without me");
        await act(async () => toggle.click());
        await settle();
        expect(saved.at(-1)).toEqual({ unattended: !unattended });
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    }
  } finally {
    client.updateSessionUnattended = original;
  }
});
