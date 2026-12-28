// The session page around a card its person has to add: a settled chat opened
// again still shows Add a card where the agent was refused, and once the card
// is added the chat continues from the row above the composer, so it does
// even while the conversation shows nothing (its history has not loaded, or
// its view was cleared), where the conversation's own trailing rows are not
// mounted.
import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { AccessContext, ChatSession as Session } from "@opengeni/sdk";
import { forwardRef } from "react";

import type { AppContextValue } from "../src/app/app-context";
import type { AppStateHost } from "../src/app/app-state/types";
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
const { holdCardContinue, settleCardContinue, startCardVerification } =
  await import("../src/app/lib/card-verification");
const { CARD_ADDED_MESSAGE } =
  await import("../src/app/components/session/session-card-required-row");

registerDom();

const ACCOUNT_ID = "33333333-3333-4333-8333-333333333333";

const location = { pathname: "/", search: {}, searchStr: "", hash: "", state: {} };
configurePageAppHost({
  navigation: {
    useNavigate: () => async () => {},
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
  lastSequence: 0,
  title: "Phone",
  titleSource: "user",
  status: "idle",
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
  createdAt: "2026-12-11T10:00:00.000Z",
  updatedAt: "2026-12-11T10:00:00.000Z",
} as unknown as Session;

const OPTIONAL = new Set(["findGoal", "listEventPage", "updateSessionAttention"]);
type StreamOptions = { onOpen?: () => void; signal?: AbortSignal };
const FAKE_DEFAULTS = new Set([
  "getClientConfig",
  "getComposerDraft",
  "listSiteAuthConnections",
  "saveComposerDraft",
  "submitComposerDraft",
]);

const sendMessage = mock(async (..._request: unknown[]) => ({}));

beforeEach(() => {
  window.sessionStorage.clear();
  sendMessage.mockClear();
  sendMessage.mockImplementation(async () => ({}));
});

/** Add a card pressed at this chat's refused step, returned verified. */
async function verifiedFromChat(): Promise<string> {
  let attempt = "";
  await startCardVerification(
    {
      getBillingCardVerification: async () => {
        throw new Error("not read in this test");
      },
      createBillingCardVerificationSession: async (request: { idempotencyKey: string }) => {
        attempt = request.idempotencyKey;
        return { url: "https://checkout.stripe.test/c/pay" };
      },
    } as never,
    ACCOUNT_ID,
    { continues: { sessionId: SESSION_ID, by: "message" } },
  );
  settleCardContinue(attempt, true);
  return attempt;
}

async function openChat(history: unknown[] = []) {
  const own: Record<string, unknown> = {
    sendMessage,
    getBillingCardVerification: async () => ({
      accountId: ACCOUNT_ID,
      required: true,
      verified: false,
      canVerify: true,
      card: null,
    }),
    getSession: async () => session,
    updateSessionAttention: async () => ({}),
    listEvents: async () => history,
    listSessionLinks: async () => ({ links: [] }),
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
  own.getAccessContext = async () =>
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
    }) as AccessContext;
  own.listWorkspaces = async () => [
    { id: WORKSPACE_ID, accountId: ACCOUNT_ID, name: "Platform", settings: {} },
  ];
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
          <SessionUiFeaturesProvider preset="app">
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
  await flush(100);
  return view;
}

describe("a settled chat opened again before its card was added", () => {
  test("still shows Add a card where the agent was refused", async () => {
    // What a conversation read returns for the settled turn: its messages and
    // the refusal's record, without the turn's steps (the refused result).
    const turnId = "44444444-4444-4444-8444-444444444444";
    const history = [
      ["user.message", { text: "Open the pricing page" }],
      ["turn.started", {}],
      ["sandbox.card_required", { toolName: "browser_open" }],
      ["agent.message.completed", { text: "Please add a card with the prompt above." }],
      ["turn.completed", {}],
    ].map(([type, payload], index) => ({
      id: `event-${index + 1}`,
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      turnId,
      sequence: index + 1,
      type,
      payload,
      occurredAt: "2026-12-11T10:00:00.000Z",
    }));
    const view = await openChat(history);
    try {
      await flush(50);
      const row = view.container.querySelector<HTMLElement>("[data-og-card-required='needed']");
      expect(row?.textContent).toContain("Add a card to continue");
      expect(row?.querySelector("button")?.textContent).toContain("Add a card");
      expect(sendMessage).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });
});

describe("a chat whose conversation shows nothing", () => {
  test("continues by itself once its card is verified", async () => {
    const attempt = await verifiedFromChat();
    const view = await openChat();
    try {
      expect(view.container.textContent).toContain("Send a prompt to start");
      expect(sendMessage).toHaveBeenCalledTimes(1);
      const [workspaceId, sessionId, request] = sendMessage.mock.calls[0]!;
      expect([workspaceId, sessionId]).toEqual([WORKSPACE_ID, SESSION_ID]);
      expect(request).toMatchObject({ text: CARD_ADDED_MESSAGE, clientEventId: attempt });
      expect(view.container.querySelector("[data-og-card-continue]")).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("offers the Continue it saved after a failed send", async () => {
    const attempt = await verifiedFromChat();
    const saved = { text: CARD_ADDED_MESSAGE, clientEventId: attempt };
    holdCardContinue(SESSION_ID, attempt, saved);
    const view = await openChat();
    try {
      expect(view.container.textContent).toContain("Send a prompt to start");
      expect(sendMessage).not.toHaveBeenCalled();
      const offer = view.container.querySelector<HTMLElement>("[data-og-card-continue='offer']");
      expect(offer?.textContent).toContain("Card added");
      const button = offer?.querySelector("button");
      expect(button?.textContent).toBe("Continue");
      await actRun(() => button?.click());
      await flush(20);
      expect(sendMessage.mock.calls).toEqual([[WORKSPACE_ID, SESSION_ID, saved]]);
      expect(view.container.querySelector("[data-og-card-continue]")).toBeNull();
    } finally {
      await view.unmount();
    }
  });
});
