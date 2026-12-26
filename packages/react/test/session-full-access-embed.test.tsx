// Full access belongs to Opengeni's own app. A chat embedded in another
// product never offers it: no second yes on the approval card, no notice that
// it ended and nothing in the header, even when the server would allow it all.
// Nor does it show the person's decision cards, or read them again by itself.
import { describe, expect, mock, spyOn, test } from "bun:test";
import type { AccessContext, ChatSession as Session } from "@opengeni/sdk";
import { forwardRef } from "react";

import type { AppContextValue } from "../src/app/app-context";
import type { AppStateHost } from "../src/app/app-state/types";
import type { SessionUiPreset } from "../src/app/lib/session-ui-features";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import { actRun, flush, registerDom, renderComponent } from "./render-hook";

const { AppContext } = await import("../src/app/app-context");
const { createSlackLinkPrepareController, useAppState } = await import("../src/app/app-state");
const { configurePageAppHost } = await import("../src/app/lib/app-host");
const { browserPage } = await import("../src/app/lib/navigation");
const { RailProvider } = await import("../src/app/components/rail/rail-context");
const { SessionUiFeaturesProvider } = await import("../src/app/lib/session-ui-features");
const { OpenGeniProvider } = await import("../src/provider");
const { SessionRoute } = await import("../src/app/routes/session");

registerDom();

const ACCOUNT_ID = "33333333-3333-4333-8333-333333333333";
const TURN_ID = "44444444-4444-4444-8444-444444444444";
const AT = "2026-12-26T10:00:00.000Z";
const SECOND_YES = "Allow, and don't ask again in this chat";

const location = { pathname: "/", search: {}, searchStr: "", hash: "", state: {} };
const navigate = async () => {};
configurePageAppHost({
  navigation: {
    useNavigate: () => navigate,
    useLocation: () => location,
    useRouterState: ({ select }: { select: (state: { location: typeof location }) => unknown }) =>
      select({ location }),
    useRouter: () => ({ state: { location } }),
    useSearch: () => ({}),
    Link: forwardRef<HTMLAnchorElement>((props, ref) => <a ref={ref} {...props} />),
    stringifySearch: () => "",
    page: browserPage,
  } as never,
  api: {
    apiBaseUrl: "",
    request: async () => {
      throw new Error("not available in this test");
    },
    requestResponse: async () => new Response(null, { status: 404 }),
    voiceRealtimeClient: (client: never) => client,
  } as never,
});

const session = {
  id: SESSION_ID,
  workspaceId: WORKSPACE_ID,
  lastSequence: 3,
  title: "Waiting",
  titleSource: "user",
  status: "requires_action",
  activeTurnId: TURN_ID,
  resources: [],
  tools: [],
  toolPolicy: { mode: "default" },
  model: "model-x",
  reasoningEffort: "medium",
  latencyMode: "standard",
  effectiveControl: {
    state: "active",
    controlVersion: 0,
    controlEtag: "active-0",
    directState: "active",
    primaryBlocker: null,
    additionalBlockerCount: 0,
    blockers: [],
    resumeOptions: [],
    override: null,
    settlement: null,
  },
  createdAt: AT,
  updatedAt: AT,
} as unknown as Session;

const events = [
  { type: "user.message", payload: { text: "Start a chat for that" } },
  { type: "turn.started", payload: {} },
  {
    type: "session.requiresAction",
    payload: {
      approvals: [
        {
          rawItem: { callId: "call-1", name: "app_action_call", arguments: "{}" },
          name: "app_action_call",
          coveredByWorkspaceAccess: true,
        },
      ],
    },
  },
].map((event, index) => ({
  ...event,
  turnId: TURN_ID,
  id: `event-${index + 1}`,
  workspaceId: WORKSPACE_ID,
  sessionId: SESSION_ID,
  sequence: index + 1,
  occurredAt: AT,
  createdAt: AT,
}));

const off = { active: false, expiresAt: null, grantedBy: null };
const OPTIONAL = new Set(["findGoal", "listEventPage", "updateSessionAttention"]);
type StreamOptions = { onOpen?: () => void; signal?: AbortSignal };
const FAKE_DEFAULTS = new Set([
  "getClientConfig",
  "getComposerDraft",
  "listSiteAuthConnections",
  "saveComposerDraft",
  "submitComposerDraft",
]);

async function openChat(preset: SessionUiPreset) {
  // The most a server can offer: theirs to give, and one that just ended.
  const getSessionAdminAccess = mock(async () => ({
    ...off,
    allowed: true,
    canGrant: true,
    canRevoke: true,
    workspaceAccess: { ...off, withApproval: true },
    ended: { reach: "everywhere", endedAt: AT },
  }));
  // The approval is a card in the person's stack too.
  const listDecisionCards = mock(async () => ({
    enabled: true,
    cards: [
      {
        id: "card-1",
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        kind: "decision",
        title: "Start a chat",
        choices: [],
        answers: [],
        state: "waiting",
        revision: 1,
        request: { kind: "approval", sourceKey: "call-1", round: null },
        createdAt: AT,
        updatedAt: AT,
      },
    ],
    sessionParents: {},
  }));
  const own: Record<string, unknown> = {
    getSessionAdminAccess,
    listDecisionCards,
    listInbox: async () => ({ items: [], unreadCount: 0, needsYouCount: 0 }),
    getSession: async () => session,
    listEvents: async () => events,
    listSessionLinks: async () => ({ links: [] }),
    listHumanInputRequests: async () => [],
    getToolActionReview: async (_workspaceId: string, _sessionId: string, approvalId: string) => ({
      version: 1,
      id: approvalId,
      actionDigest: "saved-action",
      revision: "revision-1",
      status: "pending",
      title: "Start a chat",
      effects: [],
      samples: [],
      fields: [],
      moreFields: 0,
      reason: "Review this change.",
      createdAt: AT,
      updatedAt: AT,
      approveLabel: "Start chat",
      availableActions: ["approve", "reject"],
      detailsAvailable: false,
    }),
    connectTransport: () => ({}),
    catalogAssetUrl: () => null,
    streamEvents: (_workspaceId: string, _sessionId: string, options: StreamOptions = {}) =>
      (async function* () {
        options.onOpen?.();
        await new Promise<void>((resolve) =>
          options.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        yield* [];
      })(),
    getAccessContext: async () =>
      ({
        mode: "managed",
        subjectId: "user:one",
        defaultWorkspaceId: WORKSPACE_ID,
        defaultAccountId: ACCOUNT_ID,
        accountGrants: [],
        workspaceGrants: [
          {
            workspaceId: WORKSPACE_ID,
            accountId: ACCOUNT_ID,
            subjectId: "user:one",
            permissions: ["workspace:read", "sessions:read", "sessions:control"],
          },
        ],
      }) as AccessContext,
    listWorkspaces: async () => [
      { id: WORKSPACE_ID, accountId: ACCOUNT_ID, name: "Platform", settings: {} },
    ],
  };
  const base = fakeClient(own as never) as unknown as Record<string, unknown>;
  const client = new Proxy(own, {
    get: (target, key) => {
      if (typeof key !== "string") return undefined;
      if (key in target) return target[key];
      if (FAKE_DEFAULTS.has(key)) return base[key];
      if (OPTIONAL.has(key) || key.startsWith("stream")) return undefined;
      return async () => {
        throw new Error(`${key} is not available in this test`);
      };
    },
    has: (target, key) => key in target || FAKE_DEFAULTS.has(String(key)),
  });
  const host = {
    authority: "host",
    createOpenGeniClient: () => client,
    fetchClientConfig: async () => await (base.getClientConfig as () => Promise<unknown>)(),
    captureProductEvent: () => {},
    fetchAuthSession: async () => null,
    configureManagedActorEpoch: () => {},
    getStoredAccessKey: () => null,
    setStoredAccessKey: () => {},
    clearStoredAccessKey: () => {},
    slackLink: createSlackLinkPrepareController(null),
    initialInvalidSlackLinkQueryWorkspaceId: null,
  } as unknown as AppStateHost;
  let context: AppContextValue | null = null;
  function Console(props: { open: boolean }) {
    const state = useAppState(host, { bootstrapSuspended: false });
    context = state.appContext;
    if (!context || !props.open) return null;
    return (
      <AppContext.Provider value={context}>
        <OpenGeniProvider client={context.client} workspaceId={WORKSPACE_ID}>
          <SessionUiFeaturesProvider preset={preset}>
            <RailProvider workspaceId={WORKSPACE_ID}>
              <SessionRoute workspaceId={WORKSPACE_ID} sessionId={SESSION_ID} />
            </RailProvider>
          </SessionUiFeaturesProvider>
        </OpenGeniProvider>
      </AppContext.Provider>
    );
  }
  const view = await renderComponent(<Console open={false} />);
  // The app state reads access and workspaces before it has a context.
  const ready = () => context !== null;
  for (let i = 0; i < 20 && !ready(); i++) await flush(10);
  await actRun(() => context!.prepareWorkspaceTransition(WORKSPACE_ID));
  await view.rerender(<Console open />);
  const buttons = () =>
    [...document.querySelectorAll("button")].map((each) => each.textContent?.trim());
  for (let i = 0; i < 50 && !buttons().includes("Start chat"); i++) await flush(10);
  await flush(100);
  return { view, buttons, getSessionAdminAccess, listDecisionCards };
}

describe("full access in a chat that waits for an approval", () => {
  test("Opengeni's own app offers it on the card and says that it ended", async () => {
    const { view, buttons, getSessionAdminAccess } = await openChat("app");
    try {
      expect(buttons()).toContain("Start chat");
      expect(buttons()).toContain(SECOND_YES);
      expect(view.container.querySelector("[data-session-access-ended]")).not.toBeNull();
      expect(getSessionAdminAccess).toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  for (const preset of ["embed", "companion"] as const) {
    test(`the ${preset} preset shows the card without any of it, and never asks the server`, async () => {
      const { view, buttons, getSessionAdminAccess } = await openChat(preset);
      try {
        expect(buttons()).toContain("Start chat");
        expect(buttons()).not.toContain(SECOND_YES);
        expect(view.container.querySelector("[data-session-access-ended]")).toBeNull();
        expect(view.container.querySelector("[data-session-admin-access]")).toBeNull();
        expect(document.body.textContent).not.toMatch(/full access/i);
        expect(getSessionAdminAccess).not.toHaveBeenCalled();
      } finally {
        await view.unmount();
      }
    });
  }
});

describe("the person's decision cards that wait in the chat", () => {
  const chip = () => document.querySelector('[data-testid="session-chrome-cards"]');
  /** They come back to the page a minute after the cards were read. */
  const comesBack = async () => {
    const now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now + 60_000);
    try {
      await actRun(() => void document.dispatchEvent(new Event("visibilitychange")));
      await flush(50);
    } finally {
      clock.mockRestore();
    }
  };

  test("Opengeni's own app says how many over the composer, and keeps them up to date", async () => {
    const { view, listDecisionCards } = await openChat("app");
    try {
      for (let i = 0; i < 100 && !chip(); i++) await flush(20);
      expect(chip()?.textContent).toMatch(/^1\s+card$/u);
      const before = listDecisionCards.mock.calls.length;
      await comesBack();
      expect(listDecisionCards.mock.calls.length).toBe(before + 1);
    } finally {
      await view.unmount();
    }
  });

  for (const preset of ["embed", "companion"] as const) {
    test(`the ${preset} preset does neither`, async () => {
      const { view, buttons, listDecisionCards } = await openChat(preset);
      try {
        expect(buttons()).toContain("Start chat");
        await flush(500);
        const before = listDecisionCards.mock.calls.length;
        await comesBack();
        expect(listDecisionCards.mock.calls.length).toBe(before);
        expect(chip()).toBeNull();
      } finally {
        await view.unmount();
      }
    });
  }
});
