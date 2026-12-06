import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

const organizationId = "33333333-3333-4333-8333-333333333333";
const workspaceId = "22222222-2222-4222-8222-222222222222";

const navigate = mock(async (_options: unknown) => undefined);
const RouterPackage = await import("@tanstack/react-router");
mock.module("@tanstack/react-router", () => ({
  ...RouterPackage,
  useNavigate: () => navigate,
  useSearch: () => ({}),
  useParams: () => ({ workspaceId, sessionId: "44444444-4444-4444-8444-444444444444" }),
  Link: ({ children }: { children?: ReactNode }) => createElement("a", { href: "#" }, children),
}));

// Console runs inside the app's own context: the signed-in owner of the organization.
const appContext = {
  accessKeyVersion: 1,
  accessContext: {
    subjectId: "user:mira",
    subjectLabel: "Mira Holt",
    accountGrants: [
      {
        accountId: organizationId,
        subjectId: "user:mira",
        role: "owner",
        permissions: ["billing:read", "billing:manage", "api_keys:manage", "account:admin"],
      },
    ],
    workspaceGrants: [],
  },
  clientConfig: {
    auth: { mode: "managedSession" },
    productAccessMode: "managed",
    managedAuthSessionSetMode: "legacy",
  },
  workspaces: [{ id: workspaceId, accountId: organizationId, name: "Analysts" }],
  authSession: { user: { name: "Mira Holt", email: "mira@kontali.test" } },
  revalidatePrincipalAccess: mock(async () => undefined),
  handleManagedSignOut: mock(async () => undefined),
};
const AppContextModule = await import("@opengeni/react/app/app-context");
mock.module("@opengeni/react/app/app-context", () => ({
  ...AppContextModule,
  useAppContext: () => ({ ...appContext, client }),
}));

const {
  ConsoleContext,
  END_USER_UNVERIFIED_NOTE,
  endUserDisplay,
  endUserLabel,
  endUserMatches,
  formatMicros,
} = await import("./console-shared");
const { ConsoleSessionsRoute } = await import("./sessions");
const { ConsoleSettingsRoute } = await import("./settings");
const { ConsoleNewApiKeyRoute } = await import("./api-keys");
const { ConsoleApiKeysRoute } = await import("./api-keys");
const { ConsoleMembersRoute } = await import("./organization-pages");
const { ConsoleSessionRoute } = await import("./session-detail");
const { ConsoleWorkspacesRoute } = await import("./workspaces");
const { RouterFrame } = await import("@/lib/list-search-test-router");
const { forgetListSearches } = await import("@opengeni/react/app/lib/list-search");

function session(index: number, reviewLevel: "full" | "metadata") {
  return {
    id: `5555555${index}-5555-4555-8555-555555555555`,
    workspaceId,
    workspaceName: "kontali-dev: Northwind Traders AS (production)",
    title: reviewLevel === "full" ? `Refund question ${index}` : null,
    firstMessage: reviewLevel === "full" ? "I was charged twice" : null,
    visibility: "private",
    endUser:
      index === 1
        ? {
            subjectId: "external_user:abc",
            externalId: "email|66b45b",
            source: "kontali",
            displayName: "Ada Lovelace",
            email: "ada@example.com",
          }
        : { subjectId: "external_user:abd", externalId: `user-${index}`, source: "kontali" },
    status: "idle",
    feedback: { positive: 1, negative: 0 },
    turns: 3,
    costMicros: 90_000,
    createdAt: "2026-11-12T10:00:00.000Z",
    updatedAt: "2026-11-12T10:05:00.000Z",
  };
}

let reviewLevel: "full" | "metadata" = "full";
const client = {
  listConsoleSessions: mock(async () => ({
    reviewLevel,
    sessions: [session(1, reviewLevel), session(2, reviewLevel)],
    nextCursor: null,
  })),
  listConsoleWorkspaces: mock(async () => ({
    range: "30d",
    since: "2026-10-13T00:00:00.000Z",
    until: "2026-11-12T00:00:00.000Z",
    workspaces: [{ id: workspaceId, name: "Analysts", kind: "team" }],
  })),
  listOrganizationApiKeys: mock(async () => [
    apiKey("key-org", "Production server", "og_live_live", "2026-11-12T09:00:00.000Z"),
  ]),
  listApiKeys: mock(async () => [
    apiKey("key-ws", "Production server", "og_live_old1", "2026-03-01T09:00:00.000Z", workspaceId),
  ]),
  getConsoleApiKeyUsage: mock(async () => ({ apiKeys: [] })),
  listOrganizationAdministrationMembers: mock(async () => ({
    members: [
      member("m1", "user:mira", "Mira Holt", "owner"),
      member("m2", "external_user:kontali:anna", "anna", "member"),
      member("m3", "external_user:kontali:lars", "lars", "member"),
    ],
  })),
  getOrganizationAdministrationOverview: mock(async () => ({
    organization: {
      id: organizationId,
      name: "Tech",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    roles: [],
    workspaces: [],
  })),
  listOrganizationInvitationsForOrganization: mock(async () => ({
    invitations: [],
    nextCursor: null,
  })),
  listOrganizationMemberNames: mock(async () => ({ available: false, members: [] })),
  getConsoleSettings: mock(async () => ({
    organizationId,
    reviewLevel: "full",
    updatedAt: null,
    updatedBySubjectId: null,
  })),
  updateConsoleSettings: mock(async (_org: string, request: { reviewLevel: string }) => ({
    organizationId,
    reviewLevel: request.reviewLevel,
    updatedAt: "2026-11-12T11:00:00.000Z",
    updatedBySubjectId: "user:owner",
  })),
  listConsoleAuditLog: mock(async () => ({ events: [], nextCursor: null })),
  getConsoleSession: mock(async () => ({
    reviewLevel: "full",
    session: session(1, "full"),
    model: "azure-sol/gpt-6.1-sol",
    reasoningEffort: "medium",
    durationMs: 12_000,
    tokens: { input: 18_200, output: 950, cached: 0, total: 19_150 },
    modelCalls: 3,
    models: ["azure-sol/gpt-6.1-sol"],
    toolCalls: 1,
    feedback: [],
    auditEventId: null,
  })),
  listConsoleSessionEvents: mock(async () => ({
    events: transcriptEvents(),
    hasMore: false,
    nextAfter: null,
  })),
  createOrganizationApiKey: mock(async () => ({
    apiKey: { id: "key", name: "Production server", prefix: "og_live_ab12" },
    token: "og_live_ab12_secret_token_value",
  })),
};

function transcriptEvents() {
  const sessionId = "44444444-4444-4444-8444-444444444444";
  let sequence = 0;
  const event = (turnId: string, type: string, payload: unknown, second: number) => {
    sequence += 1;
    return {
      id: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
      workspaceId,
      sessionId,
      sequence,
      type,
      payload,
      turnId,
      clientEventId: null,
      occurredAt: `2026-11-12T10:00:${String(second).padStart(2, "0")}.000Z`,
    };
  };
  const usage = (creditsMicros: number | null) => ({
    creditsMicros,
    tokens: { input: 100, output: 10 },
    breakdown: { model: creditsMicros ?? 0, webSearch: 0, imageGeneration: 0, other: 0 },
  });
  const first = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const second = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const third = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  return [
    event(first, "user.message", { text: "I was charged twice" }, 1),
    event(first, "turn.started", {}, 2),
    event(first, "agent.message.completed", { text: "Let me look.", phase: "commentary" }, 3),
    event(first, "agent.message.completed", { text: "You were refunded." }, 4),
    event(first, "turn.completed", { usage: usage(41_230) }, 5),
    event(second, "user.message", { text: "Thanks" }, 6),
    event(second, "turn.started", {}, 7),
    event(second, "agent.message.completed", { text: "Anytime." }, 8),
    event(second, "turn.completed", { usage: usage(null) }, 9),
    event(third, "user.message", { text: "Bye" }, 10),
    event(third, "turn.started", {}, 11),
    event(third, "agent.message.completed", { text: "Goodbye." }, 12),
    event(third, "turn.completed", {}, 13),
  ];
}

function apiKey(
  id: string,
  name: string,
  prefix: string,
  lastUsedAt: string,
  keyWorkspaceId: string | null = null,
) {
  return {
    id,
    accountId: organizationId,
    workspaceId: keyWorkspaceId,
    name,
    description: null,
    prefix,
    permissions: [],
    ...(keyWorkspaceId ? {} : { access: "full", workspaceScope: { kind: "all" } }),
    expiresAt: null,
    revokedAt: null,
    lastUsedAt,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function member(id: string, subjectId: string, name: string, role: string) {
  return {
    id,
    organizationId,
    subjectId,
    name,
    email: null,
    role,
    status: "active",
    authorizationRevision: 1,
    sharedWorkspaceAccess: [],
    revokedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

let container: HTMLDivElement;
let root: Root;

let consoleAccess: "viewer" | "editor" | "full" = "full";

async function render(node: ReactNode, url = "/console") {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(
        RouterFrame,
        { url },
        createElement(
          ConsoleContext.Provider,
          {
            value: {
              client: client as never,
              organizationId,
              organizationLabel: "Kontali",
              search: { org: organizationId },
              appWorkspaceId: workspaceId,
              access: consoleAccess,
            },
          },
          node,
        ),
      ),
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

beforeEach(async () => {
  if (root) await act(async () => root.unmount());
  consoleAccess = "full";
  document.body.innerHTML = "";
  navigate.mockClear();
  for (const fn of Object.values(client)) fn.mockClear();
  forgetListSearches();
});

describe("Console sessions", () => {
  test("lists sessions with their end user, and searches full transcripts", async () => {
    reviewLevel = "full";
    await render(createElement(ConsoleSessionsRoute));
    expect(container.textContent).toContain("Refund question 1");
    expect(container.textContent).toContain("Refund question 2");
    // Name, then email; the product's id on hover.
    expect(container.textContent).toContain("Ada Lovelace");
    expect(container.textContent).toContain("ada@example.com");
    expect(
      container.querySelector(`[title="email|66b45b\n${END_USER_UNVERIFIED_NOTE}"]`),
    ).not.toBeNull();
    expect(container.textContent).toContain("user-2");
    // The full workspace name, never cut.
    expect(container.textContent).toContain("kontali-dev: Northwind Traders AS (production)");
    expect(container.textContent).toContain("$0.09");
    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search sessions"]');
    expect(search?.placeholder).toBe("Search questions, people and workspaces");
  });

  test("searches people and workspaces when only metadata is shown", async () => {
    reviewLevel = "metadata";
    await render(createElement(ConsoleSessionsRoute));
    expect(container.textContent).toContain("Content hidden");
    expect(container.textContent).toContain("user-2");
    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search sessions"]');
    expect(search?.placeholder).toBe("Search people and workspaces");
  });
});

describe("Console lists keep their search", () => {
  function searchBox(label: string) {
    const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
    if (!input) throw new Error(`Missing search: ${label}`);
    return input;
  }
  async function typeInto(input: HTMLInputElement, value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      const key = Object.keys(input).find((property) => property.startsWith("__reactProps$"))!;
      (
        input as unknown as Record<
          string,
          { onChange: (event: { target: HTMLInputElement }) => void }
        >
      )[key]!.onChange({ target: input });
    });
  }

  test("Sessions: Back and a session's ← Sessions find the same search", async () => {
    reviewLevel = "full";
    // The browser's Back lands on the list's address, which keeps the search.
    await render(
      createElement(ConsoleSessionsRoute),
      `/console/sessions?org=${organizationId}&q=ada`,
    );
    expect(searchBox("Search sessions").value).toBe("ada");
    expect(client.listConsoleSessions).toHaveBeenLastCalledWith(
      organizationId,
      expect.objectContaining({ q: "ada" }),
    );
    // Typing replaces the address rather than adding a history entry per key.
    await typeInto(searchBox("Search sessions"), "refund");
    expect(navigate).toHaveBeenLastCalledWith(
      expect.objectContaining({ replace: true, search: expect.objectContaining({ q: "refund" }) }),
    );
    await act(async () => root.unmount());

    await render(createElement(ConsoleSessionRoute));
    const back = [...container.querySelectorAll("button")].find(
      (each) => each.textContent?.trim() === "Sessions",
    );
    await act(async () => back!.click());
    await act(async () => root.unmount());
    await render(createElement(ConsoleSessionsRoute), `/console/sessions?org=${organizationId}`);
    expect(searchBox("Search sessions").value).toBe("refund");
  });

  test("Workspaces: the search and kind come back with the address", async () => {
    await render(
      createElement(ConsoleWorkspacesRoute),
      `/console/workspaces?org=${organizationId}&q=nothing&kind=managed`,
    );
    expect(searchBox("Search workspaces").value).toBe("nothing");
    expect(client.listConsoleWorkspaces).toHaveBeenLastCalledWith(
      organizationId,
      expect.objectContaining({ kind: "managed" }),
    );
    expect(container.textContent).not.toContain("Analysts");
    await typeInto(searchBox("Search workspaces"), "ana");
    expect(navigate).toHaveBeenLastCalledWith(
      expect.objectContaining({ replace: true, search: expect.objectContaining({ q: "ana" }) }),
    );
  });
});

describe("Console end users", () => {
  test("name, then email, then the product's id, then a short subject", () => {
    expect(endUserDisplay(null)).toBeNull();
    expect(
      endUserDisplay({
        subjectId: "external_user:1",
        externalId: "auth0|1",
        source: "default",
        displayName: "Ada",
        email: "ada@example.com",
      }),
    ).toEqual({ primary: "Ada", secondary: "ada@example.com", id: "auth0|1", unverified: true });
    expect(
      endUserDisplay({
        subjectId: "external_user:1",
        externalId: "auth0|1",
        source: "default",
        email: "ada@example.com",
      }),
    ).toEqual({ primary: "ada@example.com", secondary: null, id: "auth0|1", unverified: true });
    // Older servers send no display details: today's label.
    expect(
      endUserDisplay({ subjectId: "external_user:1", externalId: "auth0|1", source: "default" }),
    ).toEqual({ primary: "auth0|1", secondary: null, id: "auth0|1", unverified: false });
    expect(
      endUserLabel({
        subjectId: "external_user:0123456789abcdef",
        externalId: null,
        source: null,
        displayName: null,
        email: null,
      }),
    ).toBe("0123456789ab…");
    expect(endUserLabel(null)).toBe("—");
  });

  test("matches searches on name, email and id", () => {
    const ada = {
      subjectId: "external_user:1",
      externalId: "auth0|1",
      source: "default",
      displayName: "Ada Lovelace",
      email: "ada@example.com",
    };
    expect(endUserMatches(ada, "lovelace")).toBe(true);
    expect(endUserMatches(ada, "EXAMPLE.com")).toBe(true);
    expect(endUserMatches(ada, "auth0|1")).toBe(true);
    expect(endUserMatches(ada, "grace")).toBe(false);
    expect(endUserMatches(null, "ada")).toBe(false);
    expect(endUserMatches(null, " ")).toBe(true);
  });
});

describe("Console session", () => {
  test("shows what each answer cost beside the reply, once per turn", async () => {
    await render(createElement(ConsoleSessionRoute));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(client.listConsoleSessionEvents).toHaveBeenCalled();
    const text = container.textContent ?? "";
    expect(text).toContain("You were refunded.");
    // $0.04123 rounds to 4 cents; one value, no label.
    const cost = formatMicros(41_230, { precise: true });
    expect(text.split(cost).length - 1).toBe(1);
    // Unknown and pre-release turns show no cost rather than $0.
    expect(text).not.toContain(formatMicros(0, { precise: true }));
  });
});

describe("Console members", () => {
  test("leaves the product's end users out of members", async () => {
    await render(createElement(ConsoleMembersRoute));
    expect(container.textContent).toContain("Mira Holt");
    expect(container.textContent).not.toContain("anna");
    expect(container.textContent).not.toContain("lars");
    // Invite people is right here, not in the app.
    expect(container.textContent).toContain("Invite people");
  });
});

describe("Console settings", () => {
  test("changes the review level", async () => {
    await render(createElement(ConsoleSettingsRoute));
    const metadata = [...container.querySelectorAll<HTMLElement>('[role="radio"]')].find(
      (element) => element.textContent?.includes("Metadata only"),
    );
    expect(metadata).toBeDefined();
    await act(async () => {
      metadata!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(client.updateConsoleSettings).toHaveBeenCalledTimes(1);
    expect(client.updateConsoleSettings.mock.calls[0]).toEqual([
      organizationId,
      { reviewLevel: "metadata" },
    ]);
    expect(metadata!.getAttribute("aria-checked")).toBe("true");
  });
});

describe("Console API keys", () => {
  test("tells an organization key from a workspace key with the same name", async () => {
    await render(createElement(ConsoleApiKeysRoute));
    const rows = [...container.querySelectorAll('[role="row"]')].filter((row) =>
      row.textContent?.includes("Production server"),
    );
    expect(rows).toHaveLength(2);
    // The key in daily use comes first.
    expect(rows[0]!.textContent).toContain("og_live_live");
    expect(rows[0]!.textContent).toContain("Organization");
    expect(rows[0]!.textContent).toContain("All workspaces");
    expect(rows[1]!.textContent).toContain("Workspace");
    expect(rows[1]!.textContent).toContain("Analysts");
  });

  test("creates a key and shows its token once", async () => {
    await render(createElement(ConsoleNewApiKeyRoute));
    expect(container.textContent).not.toContain("og_live_ab12_secret_token_value");
    const form = container.querySelector("form");
    expect(form).not.toBeNull();
    await act(async () => {
      form!.requestSubmit();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(client.createOrganizationApiKey).toHaveBeenCalledTimes(1);
    expect(client.createOrganizationApiKey.mock.calls[0]).toEqual([
      organizationId,
      { name: "Production server", access: "full" },
    ] as never);
    const html = container.innerHTML;
    expect(html.split("og_live_ab12_secret_token_value").length - 1).toBeGreaterThanOrEqual(1);
    expect(container.textContent).toContain("You won't be able to see it again");
  });
});

describe("Console money", () => {
  test("a cost under a cent never reads $0.00", () => {
    expect(formatMicros(2_471)).toBe("<$0.01");
    expect(formatMicros(2_471, { precise: true })).toBe("$0.0025");
    expect(formatMicros(0)).toBe("$0.00");
    expect(formatMicros(90_000)).toBe("$0.09");
  });
});
