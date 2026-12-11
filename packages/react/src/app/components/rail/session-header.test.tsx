import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot as createReactRoot } from "react-dom/client";

import { AppContext, type AppContextValue } from "../../app-context";
import { AppHostProvider, type AppHost } from "../../lib/app-host";
import { useMemoryNavigation } from "../../embed/memory-navigation";
import { SessionUiFeaturesProvider } from "../../lib/session-ui-features";
import type { Session } from "../../types";

import { SessionHeader } from "./session-header";

// The header only renders inside the session shell, which always has the app
// context; its chat actions (copy link, pin) run through it. None of these
// tests run one, so any read of the context fails loudly. The viewer is known
// (the waiting-on label compares against it).
const appContext = new Proxy({} as AppContextValue, {
  get(_target, key) {
    if (key === "accessContext") return { subjectId: "viewer-subject" };
    throw new Error(`The SessionHeader test's app context has no ${String(key)}`);
  },
});

// Most of these tests cover the full header embeds keep (`workbench` off);
// the calm workbench header has its own tests at the end.
function createRoot(container: Element, options?: { calm?: boolean }) {
  const root = createReactRoot(container);
  return {
    render: (node: ReactNode) =>
      root.render(
        <AppContext.Provider value={appContext}>
          <SessionUiFeaturesProvider preset="app" features={{ workbench: options?.calm ?? false }}>
            {node}
          </SessionUiFeaturesProvider>
        </AppContext.Provider>,
      ),
    unmount: () => root.unmount(),
  };
}

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

const session = {
  id: "session-1",
  workspaceId: "workspace-1",
  initialMessage: "Run this exact bash script once in the workspace root.",
  title: null,
  titleSource: null,
  parentSessionId: null,
  model: "codex/gpt-5.6-sol",
  reasoningEffort: "high",
  latencyMode: "standard",
  metadata: {},
  status: "idle",
  pinned: false,
  effectiveControl: {
    state: "active",
    directState: "active",
    primaryBlocker: null,
    additionalBlockerCount: 0,
  },
} as Session;

describe("SessionHeader mobile touch targets", () => {
  test("keeps the editable session title at least 44px high on coarse pointers", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <SessionHeader
            session={session}
            ancestors={[]}
            connectionState="live"
            status="idle"
            keyAuthRequired={false}
            onForgetAccessKey={() => undefined}
            inspectorOpen={false}
            onToggleInspector={() => undefined}
            onRename={async () => null}
            onPin={async () => null}
          />,
        );
      });

      const title = container.querySelector<HTMLButtonElement>(
        'button[title$="· click to rename"]',
      );
      expect(title).not.toBeNull();
      expect(title!.className).toContain("pointer-coarse:min-h-11");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("renders access beside the title actions and names workspace open/hide state", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const render = (inspectorOpen: boolean) => (
      <SessionHeader
        session={session}
        ancestors={[]}
        connectionState="live"
        status="idle"
        keyAuthRequired={false}
        onForgetAccessKey={() => undefined}
        inspectorOpen={inspectorOpen}
        onToggleInspector={() => undefined}
        onRename={async () => null}
        onPin={async () => null}
        accessSlot={<span data-testid="session-access-slot">Private</span>}
      />
    );

    try {
      await act(async () => root.render(render(false)));
      const access = container.querySelector('[data-testid="session-access-slot"]');
      const title = container.querySelector('button[title$="· click to rename"]');
      expect(access).not.toBeNull();
      expect(title).not.toBeNull();
      // Access sits on the title's row.
      expect(access?.closest("[data-session-title-row]")?.contains(title ?? null)).toBe(true);
      expect(container.querySelector('[aria-label="Open workspace"]')).not.toBeNull();
      await act(async () => root.render(render(true)));
      expect(container.querySelector('[aria-label="Hide workspace"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

test("reuses the compact Schedule button without requiring creation metadata", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let opened = 0;
  const render = (linked: boolean) => (
    <SessionHeader
      session={{ ...session, hasSchedules: linked }}
      ancestors={[]}
      connectionState="live"
      status="idle"
      keyAuthRequired={false}
      onForgetAccessKey={() => undefined}
      inspectorOpen={false}
      onToggleInspector={() => undefined}
      onRename={async () => null}
      onPin={async () => null}
      onOpenAutomations={
        linked
          ? () => {
              opened++;
            }
          : null
      }
    />
  );
  try {
    await act(async () => root.render(render(true)));
    const button = container.querySelector<HTMLButtonElement>("button[data-automation-wait]");
    expect(button?.getAttribute("data-automation-wait")).toBe("schedule");
    expect(button?.getAttribute("aria-label")).toBe("On a schedule. Open this chat's automations.");
    // The hover card explains the wait; no native tooltip doubles it.
    expect(button?.hasAttribute("title")).toBe(false);
    expect(button?.textContent?.trim()).toBe("On a schedule");
    // One header row: the chip shares the title's row instead of adding one above it.
    const title = container.querySelector("button[title$='click to rename']");
    const row = container.querySelector("header")?.firstElementChild;
    expect(row?.contains(title ?? null)).toBe(true);
    expect(row?.contains(button ?? null)).toBe(true);
    await act(async () => button?.click());
    expect(opened).toBe(1);
    await act(async () => root.render(render(false)));
    expect(container.querySelector("button[data-automation-wait]")).toBeNull();
    // A paused or finished automation still links to its settings, marked inactive.
    await act(async () =>
      root.render(
        <SessionHeader
          session={{ ...session, hasSchedules: true, hasUpcomingSchedules: false }}
          ancestors={[]}
          connectionState="live"
          status="idle"
          keyAuthRequired={false}
          onForgetAccessKey={() => undefined}
          inspectorOpen={false}
          onToggleInspector={() => undefined}
          onRename={async () => null}
          onPin={async () => null}
          onOpenAutomations={() => {
            opened++;
          }}
        />,
      ),
    );
    const inactive = container.querySelector<HTMLButtonElement>(
      'button[data-automation-wait="none"]',
    );
    expect(inactive?.getAttribute("aria-label")).toBe(
      "Nothing upcoming. Open this chat's automations.",
    );
    expect(inactive?.textContent?.trim()).toBe("Automation");
    expect(inactive?.querySelector("svg")?.getAttribute("class")).toContain("lucide-zap-off");
    await act(async () => inactive?.click());
    expect(opened).toBe(2);
    // An automation an event can still wake says so.
    await act(async () =>
      root.render(
        <SessionHeader
          session={{ ...session, hasSchedules: true, waitingForEvents: true }}
          ancestors={[]}
          connectionState="live"
          status="idle"
          keyAuthRequired={false}
          onForgetAccessKey={() => undefined}
          inspectorOpen={false}
          onToggleInspector={() => undefined}
          onRename={async () => null}
          onPin={async () => null}
          onOpenAutomations={() => undefined}
        />,
      ),
    );
    const listening = container.querySelector<HTMLButtonElement>(
      'button[data-automation-wait="event"]',
    );
    expect(listening?.getAttribute("aria-label")).toBe(
      "Waiting for an event. Open this chat's automations.",
    );
    expect(listening?.textContent?.trim()).toBe("Waiting on an event");
    expect(listening?.querySelector("svg")?.getAttribute("class")).toContain("lucide-zap");
    // With the details, the pill names the source and its tooltip the event.
    await act(async () =>
      root.render(
        <SessionHeader
          session={{
            ...session,
            hasSchedules: true,
            waitingForEvents: true,
            automationWait: {
              nextRunAt: null,
              event: {
                source: { kind: "github", name: "GitHub" },
                eventTypes: ["check_suite.completed"],
              },
              automations: 1,
            },
          }}
          ancestors={[]}
          connectionState="live"
          status="idle"
          keyAuthRequired={false}
          onForgetAccessKey={() => undefined}
          inspectorOpen={false}
          onToggleInspector={() => undefined}
          onRename={async () => null}
          onPin={async () => null}
          onOpenAutomations={() => undefined}
        />,
      ),
    );
    const detailed = container.querySelector<HTMLButtonElement>(
      'button[data-automation-wait="event"]',
    );
    expect(detailed?.getAttribute("aria-label")).toBe(
      "Waiting for “All checks finished” from GitHub. Open this chat's automations.",
    );
    expect(detailed?.textContent?.trim()).toBe("Waiting on GitHub");
    // Two automations on two apps: the pill names both, not only the first.
    const checks = {
      source: { kind: "github" as const, name: "GitHub" },
      eventTypes: ["check_suite.completed"],
    };
    const mail = {
      source: { kind: "gmail" as const, name: "Gmail" },
      eventTypes: ["message.received"],
    };
    await act(async () =>
      root.render(
        <SessionHeader
          session={{
            ...session,
            hasSchedules: true,
            waitingForEvents: true,
            automationWait: {
              nextRunAt: null,
              event: checks,
              events: [checks, mail],
              automations: 2,
            },
          }}
          ancestors={[]}
          connectionState="live"
          status="idle"
          keyAuthRequired={false}
          onForgetAccessKey={() => undefined}
          inspectorOpen={false}
          onToggleInspector={() => undefined}
          onRename={async () => null}
          onPin={async () => null}
          onOpenAutomations={() => undefined}
        />,
      ),
    );
    const both = container.querySelector<HTMLButtonElement>('button[data-automation-wait="event"]');
    expect(both?.getAttribute("aria-label")).toBe(
      "Waiting for “All checks finished” from GitHub or “Email received” from Gmail. Open this chat's automations.",
    );
    expect(both?.textContent?.trim()).toBe("Waiting on GitHub and Gmail");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("narrow headers keep a compact lifecycle dot instead of hiding status", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (value: Session, status: Session["status"]) => (
    <SessionHeader
      session={value}
      ancestors={[]}
      connectionState="live"
      status={status}
      keyAuthRequired={false}
      onForgetAccessKey={() => undefined}
      inspectorOpen={false}
      onToggleInspector={() => undefined}
      onRename={async () => null}
      onPin={async () => null}
    />
  );
  const compact = () => container.querySelector<HTMLElement>("[data-compact-session-status]");
  try {
    for (const [status, label] of [
      ["running", "Working"],
      ["failed", "Failed"],
      ["requires_action", "Waiting on you"],
      ["waiting_capacity", "Limit reached"],
    ] as const) {
      await act(async () => root.render(render(session, status)));
      expect(compact()?.dataset.compactSessionStatus).toBe(status);
      expect(compact()?.textContent).toBe(label);
      expect(compact()?.className).toContain("lg:hidden");
    }
    // A session the runtime could not start is stuck, not waiting on you.
    await act(async () =>
      root.render(
        render(
          {
            ...session,
            admissionBlock: {
              reason: "database_claim_rejected",
              sqlState: "42501",
              retryPolicy: "explicit_recheck",
              blockedAt: "2026-09-25T12:00:00.000Z",
            },
          } as Session,
          "requires_action",
        ),
      ),
    );
    expect(compact()?.dataset.compactSessionStatus).toBe("blocked");
    expect(compact()?.textContent).toBe("Stuck");
    expect(container.textContent).not.toContain("Waiting on you");
    await act(async () =>
      root.render(
        render(
          {
            ...session,
            inputWait: { deadlineAt: "2026-09-25T12:00:00.000Z", reason: "Waiting for CI" },
          } as Session,
          "idle",
        ),
      ),
    );
    expect(compact()?.textContent).toBe("Waiting");
    // Only the desktop badge carries the wait marker, so selectors stay unique.
    expect(container.querySelectorAll("[data-session-wait-badge]")).toHaveLength(1);
    await act(async () =>
      root.render(
        render(
          {
            ...session,
            effectiveControl: {
              ...session.effectiveControl,
              state: "paused",
              directState: "paused",
            },
          } as Session,
          "idle",
        ),
      ),
    );
    expect(compact()?.textContent).toBe("Paused");
    expect(container.querySelector(".sr-only.lg\\:hidden")?.textContent).toBe("Connection live.");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("an archived chat reads as Archived, never cancelled, paused or waiting", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (value: Session, status: Session["status"]) => (
    <SessionHeader
      session={value}
      ancestors={[]}
      connectionState="live"
      status={status}
      keyAuthRequired={false}
      onForgetAccessKey={() => undefined}
      inspectorOpen={false}
      onToggleInspector={() => undefined}
      onRename={async () => null}
      onPin={async () => null}
    />
  );
  const compact = () => container.querySelector<HTMLElement>("[data-compact-session-status]");
  const badge = () =>
    container.querySelector<HTMLElement>("[data-status]:not([data-compact-session-status])");
  try {
    // Archiving a running chat cancels its work, which also pauses it and
    // settles its waits: the header still names only the archive.
    await act(async () =>
      root.render(
        render(
          {
            ...session,
            status: "cancelled",
            archived: true,
            archivedAt: "2026-11-05T08:00:00.000Z",
            inputWait: { deadlineAt: "2026-11-05T09:00:00.000Z", reason: "Waiting for CI" },
            effectiveControl: {
              ...session.effectiveControl,
              state: "paused",
              directState: "paused",
            },
          } as Session,
          "cancelled",
        ),
      ),
    );
    expect(compact()?.dataset.compactSessionStatus).toBe("archived");
    expect(compact()?.textContent).toBe("Archived");
    expect(badge()?.dataset.status).toBe("archived");
    expect(badge()?.textContent).toBe("Archived");
    expect(container.textContent).not.toMatch(/cancel|paused|waiting/i);
    // An idle chat the deployment moved to long-term storage reads the same.
    await act(async () =>
      root.render(
        render(
          {
            ...session,
            retention: {
              keepLive: false,
              archive: { state: "archived", archivedAt: "2026-11-05T08:00:00.000Z" },
            },
          } as Session,
          "idle",
        ),
      ),
    );
    expect(compact()?.textContent).toBe("Archived");
    expect(badge()?.textContent).toBe("Archived");
    expect(container.textContent).not.toContain("Done");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("names the model cleanly for org- and workspace-connected copies alike", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (model: string) => (
    <SessionHeader
      session={{ ...session, model }}
      ancestors={[]}
      connectionState="live"
      status="idle"
      keyAuthRequired={false}
      onForgetAccessKey={() => undefined}
      inspectorOpen={false}
      onToggleInspector={() => undefined}
      onRename={async () => null}
      onPin={async () => null}
      billingClass="claude_subscription"
    />
  );
  try {
    const seen: string[] = [];
    for (const model of [
      "organization-claude-subscription/claude-opus-5-5",
      "workspace-claude-subscription/claude-opus-5-5",
    ]) {
      await act(async () => root.render(render(model)));
      const text = container.querySelector("header")?.textContent ?? "";
      expect(text).toContain("Opus 5.5");
      expect(text).not.toContain("claude-subscription");
      const mark = container.querySelector(
        '[data-testid="billing-class-icon-claude_subscription"]',
      );
      expect(mark).not.toBeNull();
      seen.push(mark?.parentElement?.textContent ?? "");
    }
    expect(seen[0]).toBe(seen[1]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

// Bendik's report: a Claude chat showed a static Claude logo where a Codex chat
// shows its account control. Every subscription rail gets the same control.
test.each([
  ["codex_subscription", "codex/gpt-6-astra"],
  ["claude_subscription", "organization-claude-subscription/claude-opus-5-5"],
  ["supergrok_subscription", "supergrok/grok-4.6"],
] as const)("the %s header shows the account control", async (billingClass, model) => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <SessionHeader
          session={{ ...session, model }}
          ancestors={[]}
          connectionState="live"
          status="idle"
          keyAuthRequired={false}
          onForgetAccessKey={() => undefined}
          inspectorOpen={false}
          onToggleInspector={() => undefined}
          onRename={async () => null}
          onPin={async () => null}
          billingClass={billingClass}
          accountSlot={<button type="button" data-testid="account-control" />}
        />,
      ),
    );
    expect(container.querySelector('[data-testid="account-control"]')).not.toBeNull();
    expect(container.querySelector("[data-model-vendor]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("other payment rails keep the maker's logo and never show an account control", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <SessionHeader
          session={{ ...session, model: "opper/aws/claude-opus-5-5" }}
          ancestors={[]}
          connectionState="live"
          status="idle"
          keyAuthRequired={false}
          onForgetAccessKey={() => undefined}
          inspectorOpen={false}
          onToggleInspector={() => undefined}
          onRename={async () => null}
          onPin={async () => null}
          billingClass="opengeni_credits"
          accountSlot={<button type="button" data-testid="account-control" />}
        />,
      ),
    );
    expect(container.querySelector('[data-testid="account-control"]')).toBeNull();
    expect(container.querySelector('[data-model-vendor="anthropic"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

function MemoryHost({ children }: { children: ReactNode }) {
  const navigation = useMemoryNavigation({
    initialPath: "/workspaces/workspace-1/sessions/session-1",
    consoleOrigin: "https://app.example.test",
    handles: () => true,
  });
  return <AppHostProvider host={{ navigation } as unknown as AppHost}>{children}</AppHostProvider>;
}

// An agent that can't be read (deleted, or out of reach).
const failedAgentContext = {
  accessContext: { subjectId: "user-me" },
  client: { getAgent: async () => Promise.reject(new Error("Agent not found")) },
} as unknown as AppContextValue;

// An agent whose read never finishes.
const pendingAgentContext = {
  accessContext: { subjectId: "user-me" },
  client: { getAgent: () => new Promise(() => undefined) },
} as unknown as AppContextValue;

const agentReads: string[] = [];
const agentContext = {
  accessContext: { subjectId: "user-me" },
  client: {
    getAgent: async (_workspaceId: string, agentId: string) => {
      agentReads.push(agentId);
      return { name: "Data desk", avatar: null };
    },
  },
} as unknown as AppContextValue;

test("a chat with an agent names it beside its title, says where it started, and links to it", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const reads = agentReads;
  const context = agentContext;
  const root = createReactRoot(container);
  const agentId = "11111111-1111-4111-8111-111111111111";
  const render = (patch: Partial<Session>) => (
    <MemoryHost>
      <AppContext.Provider value={context}>
        <SessionHeader
          session={{ ...session, ...patch } as Session}
          ancestors={[]}
          connectionState="live"
          status="idle"
          keyAuthRequired={false}
          onForgetAccessKey={() => undefined}
          inspectorOpen={false}
          onRename={async () => null}
          onPin={async () => null}
        />
      </AppContext.Provider>
    </MemoryHost>
  );
  try {
    // A Slack chat: the chat's own record names the agent until it loads.
    await act(async () =>
      root.render(
        render({
          agentId,
          metadata: { slackAgent: { id: agentId, name: "Data team" } },
          createdBy: { kind: "subject", subjectId: "user-kari", label: "Kari" },
        } as Partial<Session>),
      ),
    );
    const chip = container.querySelector("[data-session-agent]");
    // No "Slack agent:" prefix: just the agent, by its current name.
    expect(chip?.textContent).toBe("Data desk");
    expect(reads).toEqual([agentId]);
    expect(chip?.closest("a")?.getAttribute("href")).toContain(`/agents/${agentId}`);
    expect(chip?.closest("[data-session-title-row]")).not.toBeNull();
    expect(container.querySelector("[data-session-source]")?.textContent).toBe(
      "Started in Slack by Kari",
    );

    // A chat started here with an agent: the chip, no source line.
    await act(async () => root.render(render({ agentId, metadata: {} })));
    expect(container.querySelector("[data-session-agent]")?.textContent).toBe("Data desk");
    expect(container.querySelector("[data-session-source]")).toBeNull();

    // An ordinary chat: neither.
    await act(async () => root.render(render({ agentId: null, metadata: {} })));
    expect(container.querySelector("[data-session-agent]")).toBeNull();
    expect(container.querySelector("[data-session-source]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

describe("the calm workbench header", () => {
  const render = (value: Session, status: Session["status"], connection = "live" as const) => (
    <SessionHeader
      session={value}
      ancestors={[]}
      connectionState={connection}
      status={status}
      keyAuthRequired={false}
      onForgetAccessKey={() => undefined}
      inspectorOpen={false}
      onToggleInspector={() => undefined}
      onRename={async () => null}
      onPin={async () => null}
      accessSlot={<span data-testid="session-access-slot">Private</span>}
    />
  );

  test("shows no status, dot or connection state, whatever the chat is doing", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container, { calm: true });
    try {
      const paused = {
        ...session,
        effectiveControl: { ...session.effectiveControl, state: "paused", directState: "paused" },
      } as Session;
      const waiting = {
        ...session,
        inputWait: { deadlineAt: "2026-09-25T12:00:00.000Z", reason: "Waiting for CI" },
      } as Session;
      for (const [value, status] of [
        [session, "running"],
        [session, "idle"],
        [session, "failed"],
        [session, "requires_action"],
        [session, "waiting_capacity"],
        [paused, "idle"],
        [waiting, "idle"],
      ] as const) {
        await act(async () => root.render(render(value, status)));
        const header = container.querySelector("header");
        expect(header).not.toBeNull();
        expect(container.querySelector("[data-compact-session-status]")).toBeNull();
        expect(container.querySelector("[data-session-wait-badge]")).toBeNull();
        expect(container.querySelector("[data-session-waiting-on]")).toBeNull();
        for (const word of ["Done", "Working", "Waiting", "Paused", "Failed", "Connection"]) {
          expect(header?.textContent).not.toContain(word);
        }
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("beside the title: who can see it and the model; the right side is Share, the panel and More", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container, { calm: true });
    try {
      await act(async () => root.render(render(session, "idle")));
      const row = container.querySelector("[data-session-title-row]");
      // Who can see it and what runs it stay visible next to the title.
      expect(row?.querySelector('[data-testid="session-access-slot"]')).not.toBeNull();
      const models = container.querySelectorAll("[data-session-header-model]");
      expect(models).toHaveLength(1);
      expect(models[0]!.closest("[data-session-title-row]")).toBe(row);
      expect(models[0]!.textContent).toContain("High");
      // The title comes first, then who can see it, then the model.
      const order = [
        row!.querySelector('button[title$="· click to rename"]'),
        row!.querySelector('[data-testid="session-access-slot"]'),
        models[0]!,
      ];
      for (let index = 1; index < order.length; index++) {
        expect(
          order[index - 1]!.compareDocumentPosition(order[index]!) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
      }
      expect(container.querySelector("[data-session-share-trigger]")).not.toBeNull();
      expect(container.querySelector('[aria-label="Open workspace"]')).not.toBeNull();
      expect(container.querySelector('[aria-label="More session actions"]')).not.toBeNull();
      expect(container.querySelector("[data-conversation-find-trigger]")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("a phone-narrow row keeps the panel button: the title gives way, nothing moves into …", async () => {
    // Every box measures 100px in a 200px row, so the title has less than its
    // readable width and the header would move parts into "…". The calm header
    // keeps the panel button, who can see the chat and the model in the row.
    const proto = HTMLElement.prototype;
    const overrides: Record<string, PropertyDescriptor> = {
      getBoundingClientRect: { configurable: true, value: () => new DOMRect(0, 0, 100, 24) },
      scrollWidth: { configurable: true, get: () => 500 },
      clientWidth: { configurable: true, get: () => 200 },
    };
    // Whatever HTMLElement.prototype had of its own comes back afterwards.
    const saved = Object.keys(overrides).map(
      (key) => [key, Object.getOwnPropertyDescriptor(proto, key)] as const,
    );
    for (const [key, descriptor] of Object.entries(overrides)) {
      Object.defineProperty(proto, key, descriptor);
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container, { calm: true });
    try {
      await act(async () => root.render(render(session, "idle")));
      expect(container.querySelector('header button[aria-label="Open workspace"]')).not.toBeNull();
      const row = container.querySelector("[data-session-title-row]");
      expect(row?.querySelector('[data-testid="session-access-slot"]')).not.toBeNull();
      expect(row?.querySelector("[data-session-header-model]")).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(proto, key, descriptor);
        else delete (proto as unknown as Record<string, unknown>)[key];
      }
    }
    for (const [key, descriptor] of saved) {
      expect(Object.getOwnPropertyDescriptor(proto, key)).toEqual(descriptor);
    }
  });

  test("the model chip opens the composer's model picker, the one control that changes it", async () => {
    const { useAnnounceComposerModelPicker } =
      await import("../../lib/actions/composer-model-picker");
    let toggles = 0;
    function Composer() {
      useAnnounceComposerModelPicker(document, () => void toggles++);
      return null;
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container, { calm: true });
    try {
      // No composer on screen: the chip is a plain label.
      await act(async () => root.render(render(session, "idle")));
      expect(container.querySelector("[data-session-choose-model]")).toBeNull();
      await act(async () =>
        root.render(
          <>
            {render(session, "idle")}
            <Composer />
          </>,
        ),
      );
      const choose = container.querySelector<HTMLButtonElement>("[data-session-choose-model]");
      expect(choose).not.toBeNull();
      expect(choose!.getAttribute("aria-label")).toEndWith("Choose model");
      await act(async () => choose!.click());
      expect(toggles).toBe(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("a chat with an agent shows the agent instead of the model", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createReactRoot(container);
    const agentId = "22222222-2222-4222-8222-222222222222";
    try {
      await act(async () =>
        root.render(
          <MemoryHost>
            <AppContext.Provider value={agentContext}>
              <SessionUiFeaturesProvider preset="app" features={{ workbench: true }}>
                <SessionHeader
                  session={{ ...session, agentId } as Session}
                  ancestors={[]}
                  connectionState="live"
                  status="idle"
                  keyAuthRequired={false}
                  onForgetAccessKey={() => undefined}
                  inspectorOpen={false}
                  onRename={async () => null}
                  onPin={async () => null}
                  accessSlot={<span data-testid="session-access-slot">Workspace</span>}
                />
              </SessionUiFeaturesProvider>
            </AppContext.Provider>
          </MemoryHost>,
        ),
      );
      const row = container.querySelector("[data-session-title-row]");
      expect(row?.querySelector("[data-session-agent]")?.textContent).toBe("Data desk");
      expect(row?.querySelector('[data-testid="session-access-slot"]')).not.toBeNull();
      expect(container.querySelector("[data-session-header-model]")).toBeNull();
      // Quiet like who can see it: no fill, and its name still says where it goes when narrow.
      const link = row!.querySelector("[data-session-agent]")!.closest("a");
      expect(link?.className).not.toContain("bg-surface-2");
      expect(link?.getAttribute("aria-label")).toBe("Open Data desk");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("the model beside the title wears the composer picker's mark and no fill", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container, { calm: true });
    try {
      await act(async () =>
        root.render(
          <SessionHeader
            session={{ ...session, model: "openai/gpt-6-luna" }}
            ancestors={[]}
            connectionState="live"
            status="idle"
            keyAuthRequired={false}
            onForgetAccessKey={() => undefined}
            inspectorOpen={false}
            onRename={async () => null}
            onPin={async () => null}
            billingClass="opengeni_credits"
          />,
        ),
      );
      const model = container.querySelector("[data-session-header-model]");
      expect(model).not.toBeNull();
      // Opengeni credits: the Opengeni mark the composer shows, not the maker's logo.
      expect(
        model!.querySelector('[data-testid="billing-class-icon-opengeni_credits"]'),
      ).not.toBeNull();
      expect(model!.querySelector("[data-model-vendor]")).toBeNull();
      expect(model!.className).not.toContain("bg-surface-2");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("an aliased deployment wears its maker's mark from the catalog row, as in the composer", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container, { calm: true });
    try {
      await act(async () =>
        root.render(
          <SessionHeader
            session={{ ...session, model: "azure/production-mini" }}
            ancestors={[]}
            connectionState="live"
            status="idle"
            keyAuthRequired={false}
            onForgetAccessKey={() => undefined}
            inspectorOpen={false}
            onRename={async () => null}
            onPin={async () => null}
            billingClass="byok"
            modelLabel="GPT-4o Mini"
            modelCatalog={{ id: "azure/production-mini", label: "GPT-4o Mini", logoUrl: null }}
          />,
        ),
      );
      const model = container.querySelector("[data-session-header-model]");
      expect(model?.textContent).toContain("GPT-4o Mini");
      // The deployment's name says nothing; its catalog label names the maker.
      expect(model?.querySelector('[data-model-vendor="openai"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("a model with no catalog row wears the mark the composer assumes for it", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container, { calm: true });
    try {
      // A Claude subscription chat whose model left the workspace catalog: no row, no billing class.
      await act(async () =>
        root.render(
          <SessionHeader
            session={{ ...session, model: "claude/claude-opus-5-5" }}
            ancestors={[]}
            connectionState="live"
            status="idle"
            keyAuthRequired={false}
            onForgetAccessKey={() => undefined}
            inspectorOpen={false}
            onRename={async () => null}
            onPin={async () => null}
          />,
        ),
      );
      const model = container.querySelector("[data-session-header-model]");
      expect(
        model?.querySelector('[data-testid="billing-class-icon-claude_subscription"]'),
      ).not.toBeNull();
      expect(
        model?.querySelector('[data-testid="billing-class-icon-opengeni_credits"]'),
      ).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("a subscription chat names its model beside the title and chooses the account in …", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container, { calm: true });
    try {
      await act(async () =>
        root.render(
          <SessionHeader
            session={{ ...session, model: "organization-claude-subscription/claude-opus-5-5" }}
            ancestors={[]}
            connectionState="live"
            status="idle"
            keyAuthRequired={false}
            onForgetAccessKey={() => undefined}
            inspectorOpen={false}
            onRename={async () => null}
            onPin={async () => null}
            billingClass="claude_subscription"
            accountSlot={<button type="button" data-testid="account-control" />}
          />,
        ),
      );
      const row = container.querySelector("[data-session-title-row]");
      const model = row?.querySelector("[data-session-header-model]");
      expect(model?.textContent).toContain("Opus 5.5");
      expect(
        model?.querySelector('[data-testid="billing-class-icon-claude_subscription"]'),
      ).not.toBeNull();
      // One quiet item beside the title; the account picker isn't in the bar.
      expect(container.querySelector('[data-testid="account-control"]')).toBeNull();
      await act(async () => {
        container
          .querySelector('[aria-label="More session actions"]')!
          .dispatchEvent(
            new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }),
          );
      });
      const account = document.querySelector("[role='menu'] [data-session-menu-account]");
      expect(account?.querySelector('[data-testid="account-control"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("an agent already read names itself from a header's first paint, with no placeholder", async () => {
    const agentId = "44444444-4444-4444-8444-444444444444";
    const header = (
      <MemoryHost>
        <AppContext.Provider value={agentContext}>
          <SessionUiFeaturesProvider preset="app" features={{ workbench: true }}>
            <SessionHeader
              session={{ ...session, agentId } as Session}
              ancestors={[]}
              connectionState="live"
              status="idle"
              keyAuthRequired={false}
              onForgetAccessKey={() => undefined}
              inspectorOpen={false}
              onRename={async () => null}
              onPin={async () => null}
            />
          </SessionUiFeaturesProvider>
        </AppContext.Provider>
      </MemoryHost>
    );
    const first = document.createElement("div");
    const second = document.createElement("div");
    document.body.append(first, second);
    const firstRoot = createReactRoot(first);
    const secondRoot = createReactRoot(second);
    try {
      await act(async () => firstRoot.render(header));
      expect(first.querySelector("[data-session-agent]")?.textContent).toBe("Data desk");
      // Another chat with the same agent opens: its first commit, before any read settles.
      act(() => secondRoot.render(header));
      expect(second.querySelector("[data-session-agent-loading]")).toBeNull();
      expect(second.querySelector("[data-session-agent]")?.textContent).toBe("Data desk");
    } finally {
      await act(async () => {
        firstRoot.unmount();
        secondRoot.unmount();
      });
      first.remove();
      second.remove();
    }
  });

  test("an agent chat whose agent can't be read says so and never offers the model", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createReactRoot(container);
    try {
      await act(async () =>
        root.render(
          <MemoryHost>
            <AppContext.Provider value={failedAgentContext}>
              <SessionUiFeaturesProvider preset="app" features={{ workbench: true }}>
                <SessionHeader
                  session={
                    { ...session, agentId: "55555555-5555-4555-8555-555555555555" } as Session
                  }
                  ancestors={[]}
                  connectionState="live"
                  status="idle"
                  keyAuthRequired={false}
                  onForgetAccessKey={() => undefined}
                  inspectorOpen={false}
                  onRename={async () => null}
                  onPin={async () => null}
                />
              </SessionUiFeaturesProvider>
            </AppContext.Provider>
          </MemoryHost>,
        ),
      );
      const row = container.querySelector("[data-session-title-row]");
      const mark = row?.querySelector("[data-session-agent-unavailable]");
      expect(mark?.getAttribute("role")).toBe("img");
      expect(mark?.getAttribute("aria-label")).toBe("Agent unavailable");
      expect(container.querySelector("[data-session-agent-loading]")).toBeNull();
      expect(container.querySelector("[data-session-header-model]")).toBeNull();
      expect(container.querySelector("[data-session-choose-model]")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("an agent chat holds the agent's place while it loads, never showing the model first", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createReactRoot(container);
    try {
      await act(async () =>
        root.render(
          <MemoryHost>
            <AppContext.Provider value={pendingAgentContext}>
              <SessionUiFeaturesProvider preset="app" features={{ workbench: true }}>
                <SessionHeader
                  session={
                    { ...session, agentId: "33333333-3333-4333-8333-333333333333" } as Session
                  }
                  ancestors={[]}
                  connectionState="live"
                  status="idle"
                  keyAuthRequired={false}
                  onForgetAccessKey={() => undefined}
                  inspectorOpen={false}
                  onRename={async () => null}
                  onPin={async () => null}
                />
              </SessionUiFeaturesProvider>
            </AppContext.Provider>
          </MemoryHost>,
        ),
      );
      const row = container.querySelector("[data-session-title-row]");
      expect(row?.querySelector("[data-session-agent-loading]")).not.toBeNull();
      expect(container.querySelector("[data-session-header-model]")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
