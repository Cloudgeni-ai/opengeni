// The session page on a phone: the route turns on the timeline's floating
// jump buttons and the status row's floating chips together, and positions
// the status row so the chips sit just above it. On a desktop all stays off.
import { afterEach, describe, expect, mock, test } from "bun:test";
import type { AccessContext, ChatSession as Session } from "@opengeni/sdk";
import { forwardRef, type ComponentProps } from "react";

import type { AppContextValue } from "../src/app/app-context";
import type { AppStateHost } from "../src/app/app-state/types";
import * as SessionUi from "../src/session-ui";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import { actRun, flush, registerDom, renderComponent } from "./render-hook";

const seen: { floatingControls: unknown[]; floatingSignals: unknown[] } = {
  floatingControls: [],
  floatingSignals: [],
};
const RealTimeline = SessionUi.MessageTimeline;
const RealChrome = SessionUi.SessionChrome;
mock.module("../src/session-ui", () => ({
  ...SessionUi,
  MessageTimeline: (props: ComponentProps<typeof RealTimeline>) => {
    seen.floatingControls.push(props.floatingControls);
    return <RealTimeline {...props} />;
  },
  SessionChrome: (props: ComponentProps<typeof RealChrome>) => {
    seen.floatingSignals.push(props.floatingSignals);
    return (
      <>
        <span data-test-status-row-chrome="" />
        <RealChrome {...props} />
      </>
    );
  },
}));

const { AppContext } = await import("../src/app/app-context");
const { createSlackLinkPrepareController, useAppState } = await import("../src/app/app-state");
const { configurePageAppHost } = await import("../src/app/lib/app-host");
const { browserPage } = await import("../src/app/lib/navigation");
const { RailProvider } = await import("../src/app/components/rail/rail-context");
const { SessionUiFeaturesProvider } = await import("../src/app/lib/session-ui-features");
const { OpenGeniProvider } = await import("../src/provider");
const { SessionRoute } = await import("../src/app/routes/session");
const { PHONE_TOUCH_QUERY } = await import("../src/lib/phone-touch");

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

const realMatchMedia = window.matchMedia;
afterEach(() => {
  window.matchMedia = realMatchMedia;
  seen.floatingControls = [];
  seen.floatingSignals = [];
});

function stubMatchMedia(phone: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: phone && query === PHONE_TOUCH_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

async function openChat() {
  const own: Record<string, unknown> = {
    getSession: async () => session,
    listEvents: async () => [],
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

/** The status row's positioned box: the one holding the chrome. */
function statusRow(container: HTMLElement): HTMLElement {
  const marker = container.querySelector<HTMLElement>("[data-test-status-row-chrome]");
  expect(marker).not.toBeNull();
  return marker!.parentElement!;
}

describe("the session page on a phone", () => {
  test("a conversation too short for them keeps the chips in the row", async () => {
    stubMatchMedia(true);
    // Remember what each observer watches, to resize the conversation and the
    // status row below it.
    const watched = new Map<Element, Array<() => void>>();
    const RealResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      active = true;
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        const list = watched.get(target) ?? [];
        list.push(() => {
          if (this.active) this.callback([], this as unknown as ResizeObserver);
        });
        watched.set(target, list);
      }
      unobserve() {}
      disconnect() {
        this.active = false;
      }
    } as unknown as typeof ResizeObserver;
    const view = await openChat();
    try {
      expect(seen.floatingSignals.at(-1)).toBe(true);
      const conversation = view.container.querySelector<HTMLElement>(
        '[data-testid="session-timeline"]',
      )!;
      const row = statusRow(view.container).parentElement!;
      expect(row.className).toContain("mb-1");
      let heights = { conversation: 70, row: 0 };
      Object.defineProperty(conversation, "clientHeight", { get: () => heights.conversation });
      Object.defineProperty(row, "offsetHeight", { get: () => heights.row });
      const resize = async (next: typeof heights) => {
        heights = next;
        await actRun(() =>
          [conversation, row].forEach((node) =>
            (watched.get(node) ?? []).forEach((callback) => callback()),
          ),
        );
        await flush(20);
      };
      await resize({ conversation: 70, row: 0 });
      // The chips go back into the row; the timeline still floats ↓ (its own
      // guard hides ↑ at this height).
      expect(seen.floatingSignals.at(-1)).toBe(false);
      expect(seen.floatingControls.at(-1)).toBe(true);
      // The chips' row squeezes the conversation shut: still short, so they
      // stay in the row rather than flipping back and forth.
      await resize({ conversation: 0, row: 70 });
      expect(seen.floatingSignals.at(-1)).toBe(false);
      await resize({ conversation: 364, row: 36 });
      expect(seen.floatingSignals.at(-1)).toBe(true);
      // A chip's panel that leaves the conversation room: the chips stay put.
      await resize({ conversation: 250, row: 150 });
      expect(seen.floatingSignals.at(-1)).toBe(true);
      // A panel squeezing the conversation too short for them: into the row,
      // even while it's open, so they never cover a pinned work row.
      await resize({ conversation: 90, row: 310 });
      expect(seen.floatingSignals.at(-1)).toBe(false);
      await resize({ conversation: 30, row: 236 });
      expect(seen.floatingSignals.at(-1)).toBe(false);
      await resize({ conversation: 400, row: 0 });
      expect(seen.floatingSignals.at(-1)).toBe(true);
    } finally {
      await view.unmount();
      globalThis.ResizeObserver = RealResizeObserver;
    }
  });

  test("floats the jump buttons and chips, over a positioned status row", async () => {
    stubMatchMedia(true);
    const view = await openChat();
    try {
      expect(view.container.textContent).toContain("Send a prompt to start");
      expect(seen.floatingControls.at(-1)).toBe(true);
      expect(seen.floatingSignals.at(-1)).toBe(true);
      expect(statusRow(view.container).className.split(" ")).toContain("relative");
    } finally {
      await view.unmount();
    }
  });

  test("keeps the desktop layout off a phone", async () => {
    stubMatchMedia(false);
    const view = await openChat();
    try {
      expect(view.container.textContent).toContain("Send a prompt to start");
      expect(seen.floatingControls.at(-1)).toBe(false);
      expect(seen.floatingSignals.at(-1)).toBe(false);
      expect(statusRow(view.container).className.split(" ")).not.toContain("relative");
    } finally {
      await view.unmount();
    }
  });
});
