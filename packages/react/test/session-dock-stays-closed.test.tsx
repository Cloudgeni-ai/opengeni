// The dock stays mounted while the person goes from chat to chat. What opened it
// in a chat (an artifact link, Chat settings) counts once: a panel they closed
// afterwards is still closed when they come back.
import { afterEach, describe, expect, test } from "bun:test";
import type { AccessContext, ChatSession as Session } from "@opengeni/sdk";
import { type ComponentProps, forwardRef, useMemo, useState } from "react";

import type { AppContextValue } from "../src/app/app-context";
import { fakeClient, WORKSPACE_ID } from "./fake-client";
import { actRun, flush, registerDom, renderComponent } from "./render-hook";

const { AppContext } = await import("../src/app/app-context");
const { configurePageAppHost } = await import("../src/app/lib/app-host");
const { browserPage } = await import("../src/app/lib/navigation");
const { SessionUiFeaturesProvider } = await import("../src/app/lib/session-ui-features");
const { OpenGeniProvider } = await import("../src/provider");
const { sessionDockLayoutStorageId, updateSessionDockNavigation } =
  await import("../src/app/lib/session-dock-preferences");
const { SessionDock } = await import("../src/app/routes/session/dock");

registerDom();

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
    page: { ...browserPage, origin: () => "https://console.example" },
  } as never,
  api: { apiBaseUrl: "" } as never,
});

const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";
const ARTIFACT = "44444444-4444-4444-8444-444444444444";
const OTHER_ARTIFACT = "55555555-5555-4555-8555-555555555555";
const ACCOUNT_ID = "33333333-3333-4333-8333-333333333333";

const accessContext = {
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
} as unknown as AccessContext;

const app = (id: string, title: string) => ({
  id,
  kind: "site",
  title,
  status: "active",
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
});
let catalog = [app(ARTIFACT, "Report"), app(OTHER_ARTIFACT, "Budget")];
const base = fakeClient({
  listArtifactCatalog: async (_workspaceId: string, options: { status?: string } = {}) => ({
    items: options.status === "archived" ? [] : catalog,
    nextCursor: null,
  }),
  listSessionLinks: async () => ({ links: [] }),
} as never) as unknown as Record<string, unknown>;
// Every read the fake lacks fails, as an API without that feature would.
const client = new Proxy(base, {
  get: (target, key) => {
    if (typeof key !== "string") return undefined;
    if (key in target) return target[key];
    if (key.startsWith("stream")) return undefined;
    return async () => {
      throw new Error(`${key} is not available in this test`);
    };
  },
});

const clientConfig = await (base.getClientConfig as () => Promise<unknown>)();

type AgentSettingsRequest = ComponentProps<typeof SessionDock>["openAgentSettingsRequest"];

let open = false;
let setOpen: (open: boolean) => void = () => {};

function Page({
  sessionId,
  agentSettingsRequest = null,
}: {
  sessionId: string;
  agentSettingsRequest?: AgentSettingsRequest;
}) {
  const [inspectorOpen, setInspectorOpen] = useState(false);
  open = inspectorOpen;
  setOpen = setInspectorOpen;
  const context = useMemo(
    () =>
      ({
        accessContext,
        client,
        clientConfig,
        setInspectorOpen,
        workspaces: [],
      }) as unknown as AppContextValue,
    [],
  );
  return (
    <AppContext.Provider value={context}>
      <OpenGeniProvider client={client as never} workspaceId={WORKSPACE_ID}>
        <SessionUiFeaturesProvider preset="app">
          <SessionDock
            workspaceId={WORKSPACE_ID}
            sessionId={sessionId}
            session={
              {
                id: sessionId,
                workspaceId: WORKSPACE_ID,
                resources: [],
                tools: [],
                firstPartyMcpTools: [],
                toolPolicy: { mode: "default" },
              } as unknown as Session
            }
            events={[]}
            historyReady
            connectionState="live"
            primary={
              <a href={`/workspaces/${WORKSPACE_ID}/artifacts/${ARTIFACT}`} id="artifact-link">
                Report
              </a>
            }
            onReloadSession={async () => {}}
            dockCollapsed={!inspectorOpen}
            onDockCollapsedChange={(collapsed) => setInspectorOpen(!collapsed)}
            onOpenNavigation={() => {}}
            openAgentSettingsRequest={agentSettingsRequest}
          />
        </SessionUiFeaturesProvider>
      </OpenGeniProvider>
    </AppContext.Provider>
  );
}

afterEach(() => window.localStorage.clear());

async function clickArtifact(container: HTMLElement) {
  await actRun(() => {
    container
      .querySelector("#artifact-link")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await flush(20);
}

const shown = (container: HTMLElement) =>
  container.querySelector("[data-og-artifact-header] p")?.textContent;

async function click(find: () => Element | null | undefined) {
  await actRun(() => (find() as HTMLElement).click());
  await flush(20);
}

async function pickBudget(container: HTMLElement) {
  await click(() => container.querySelector('[aria-label="Back to session artifacts"]'));
  await click(() =>
    [...container.querySelectorAll("button, a:not(#artifact-link)")].find((row) =>
      row.textContent?.includes("Budget"),
    ),
  );
}

describe("a chat panel the person closed", () => {
  test("stays closed on return, after an artifact link had opened it", async () => {
    const view = await renderComponent(<Page sessionId={FIRST} />);
    try {
      await flush(20);
      expect(open).toBe(false);
      await clickArtifact(view.container);
      expect(open).toBe(true);

      // Left open, it is open on return.
      await view.rerender(<Page sessionId={SECOND} />);
      await flush(20);
      expect(open).toBe(false);
      await view.rerender(<Page sessionId={FIRST} />);
      await flush(20);
      expect(open).toBe(true);

      // Closed, it is closed on return, however often.
      await actRun(() => setOpen(false));
      for (let visit = 0; visit < 2; visit++) {
        await view.rerender(<Page sessionId={SECOND} />);
        await flush(20);
        await view.rerender(<Page sessionId={FIRST} />);
        await flush(20);
        expect(open).toBe(false);
      }

      // The same link still opens it again.
      await clickArtifact(view.container);
      expect(open).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("stays closed on return, after Chat settings had opened it", async () => {
    const request = { requestId: 1, target: "learning" } as const;
    const view = await renderComponent(<Page sessionId={FIRST} />);
    try {
      await flush(20);
      await view.rerender(<Page sessionId={FIRST} agentSettingsRequest={request} />);
      await flush(20);
      expect(open).toBe(true);
      await actRun(() => setOpen(false));

      // The route passes a chat only its own request.
      await view.rerender(<Page sessionId={SECOND} />);
      await flush(20);
      await view.rerender(<Page sessionId={FIRST} agentSettingsRequest={request} />);
      await flush(20);
      expect(open).toBe(false);

      await view.rerender(
        <Page sessionId={FIRST} agentSettingsRequest={{ ...request, requestId: 2 }} />,
      );
      await flush(20);
      expect(open).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("shows the artifact picked last on return, not the one a link had opened", async () => {
    const view = await renderComponent(<Page sessionId={FIRST} />);
    try {
      await flush(20);
      await clickArtifact(view.container);
      expect(shown(view.container)).toBe("Report");
      await pickBudget(view.container);
      expect(shown(view.container)).toBe("Budget");

      await view.rerender(<Page sessionId={SECOND} />);
      await flush(20);
      await view.rerender(<Page sessionId={FIRST} />);
      await flush(20);
      expect(shown(view.container)).toBe("Budget");

      // The link still leads to its own artifact.
      await clickArtifact(view.container);
      expect(shown(view.container)).toBe("Report");
    } finally {
      await view.unmount();
    }
  });

  test("keeps the open artifact when the window becomes narrow, and wide again", async () => {
    const original = window.matchMedia;
    let narrow = false;
    const listeners = new Set<() => void>();
    window.matchMedia = ((query: string) => ({
      get matches() {
        return query.includes("max-width") ? narrow : !narrow;
      },
      media: query,
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    })) as unknown as typeof window.matchMedia;
    const view = await renderComponent(<Page sessionId={FIRST} />);
    const setNarrow = async (next: boolean) => {
      const before = view.container.querySelector("[data-og-artifact-header]");
      narrow = next;
      await actRun(() => {
        for (const listener of listeners) listener();
      });
      await flush(20);
      // The panel was built anew, so the test covers what it says.
      expect(view.container.querySelector("[data-og-artifact-header]")).not.toBe(before);
    };
    try {
      await flush(20);
      await clickArtifact(view.container);
      await setNarrow(true);
      expect(shown(view.container)).toBe("Report");
      await setNarrow(false);
      expect(shown(view.container)).toBe("Report");
      await pickBudget(view.container);
      await setNarrow(true);
      expect(shown(view.container)).toBe("Budget");
      await setNarrow(false);
      expect(shown(view.container)).toBe("Budget");
    } finally {
      await view.unmount();
      window.matchMedia = original;
    }
  });

  test("settles in a chat without artifacts", async () => {
    const listed = catalog;
    catalog = [];
    const dock = sessionDockLayoutStorageId("user:one", FIRST);
    updateSessionDockNavigation(dock, { activeTab: "artifacts" });
    const view = await renderComponent(<Page sessionId={FIRST} />);
    const setItem = Storage.prototype.setItem;
    let writes = 0;
    try {
      await flush(20);
      await actRun(() => setOpen(true));
      await flush(50);
      expect(view.container.textContent).toContain("No artifacts yet");
      Storage.prototype.setItem = function (key: string, value: string) {
        writes += 1;
        setItem.call(this, key, value);
      };
      await flush(100);
      expect(writes).toBe(0);
    } finally {
      Storage.prototype.setItem = setItem;
      await view.unmount();
      catalog = listed;
    }
  });
});
