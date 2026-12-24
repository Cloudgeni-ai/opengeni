// A chat's page re-renders for every new event, header or connection change.
// Messages already on screen must sit those out: a callback or option made
// anew by the page reaches every message and redraws the whole conversation.
import { describe, expect, test } from "bun:test";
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

registerDom();

const ACCOUNT_ID = "33333333-3333-4333-8333-333333333333";

const TURN_ID = "44444444-4444-4444-8444-444444444444";

const location = { pathname: "/", search: {}, searchStr: "", hash: "", state: {} };
// As the app's router does: one function for every render.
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
  lastSequence: 4,
  title: "Two messages",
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
  createdAt: "2026-11-26T10:00:00.000Z",
  updatedAt: "2026-11-26T10:00:00.000Z",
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

const events = [
  { type: "user.message", payload: { text: "What changed?" } },
  { type: "turn.started", payload: {} },
  { type: "agent.message.completed", payload: { text: "Two files changed." } },
  { type: "turn.completed", payload: {} },
].map((event, index) => ({
  ...event,
  turnId: TURN_ID,
  id: `event-${index + 1}`,
  workspaceId: WORKSPACE_ID,
  sessionId: SESSION_ID,
  sequence: index + 1,
  occurredAt: "2026-11-26T10:00:00.000Z",
  createdAt: "2026-11-26T10:00:00.000Z",
}));

/** React gives a drawn element new props each time its component renders. */
function drawnProps(node: Element): unknown {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return (node as unknown as Record<string, unknown>)[key!];
}

describe("an open chat", () => {
  test("does not redraw its messages when the page renders again", async () => {
    const own: Record<string, unknown> = {
      getSession: async () => session,
      listEvents: async () => events,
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
    // The fake's drafts and config; every other read fails, as an API
    // without that feature would.
    const client = new Proxy(own, {
      get: (target, key) => {
        if (typeof key !== "string") return undefined;
        if (key in target) return target[key];
        if (FAKE_DEFAULTS.has(key)) return base[key];
        // Optional capabilities stay absent, so the page takes its fallback.
        if (OPTIONAL.has(key) || key.startsWith("stream")) return undefined;
        return async () => {
          throw new Error(`${key} is not available in this test`);
        };
      },
      // Optional streams and capabilities are absent.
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
            permissions: ["workspace:read", "sessions:read"],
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
    let renders = 0;
    function Console(props: { open: boolean }) {
      renders += 1;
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
    try {
      const messages = () => [
        ...view.container.querySelectorAll("[data-og-timeline-group-anchor]"),
      ];
      for (let i = 0; i < 50 && messages().length < 2; i++) await flush(10);
      await flush(100);
      expect(view.container.textContent).toContain("Two files changed.");
      const before = messages();
      expect(before.length).toBeGreaterThanOrEqual(2);
      const drawn = before.map(drawnProps);
      const pageRenders = renders;
      await view.rerender(<Console open />);
      await flush(20);
      expect(renders).toBeGreaterThan(pageRenders);
      expect(messages()).toEqual(before);
      expect(before.map(drawnProps).map((props, i) => props === drawn[i])).toEqual(
        before.map(() => true),
      );
    } finally {
      await view.unmount();
    }
  });
});
