import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";

import type { AppContextValue } from "../../app-context";
import type { Session } from "../../types";

// The header's own data and controls, each tested on its own. What is left is
// how the header follows its chat.
mock.module("./session-header", () => ({
  SessionHeader: ({ session }: { session: Session }) => (
    <output>{session.retention?.keepLive ? "kept" : "not kept"}</output>
  ),
}));
mock.module("../../../hooks/use-last-started-turn-policy", () => ({
  useLastStartedTurnPolicy: () => ({ policy: null, loading: false }),
}));
mock.module("../../lib/use-workspace-model-catalog", () => ({
  useWorkspaceModelCatalog: () => ({ rows: [], loading: false }),
}));
mock.module("../../lib/navigation", () => ({ useNavigate: () => async () => undefined }));
mock.module("../../lib/next-turn-model", () => ({ useNextTurnModel: () => null }));
mock.module("../../lib/inbox", () => ({ useSessionRepliesMute: () => null }));
mock.module("../session/session-admin-access", () => ({ useSessionAdminAccess: () => null }));
mock.module("../session/sandbox-switcher", () => ({ SessionComputeIndicator: () => null }));
mock.module("../session/subscription-account-indicator", () => ({
  SubscriptionAccountIndicator: () => null,
}));
mock.module("./session-access-slot", () => ({ SessionAccessSlot: () => null }));
mock.module("./rail-context", () => ({ useRail: () => ({ isMobile: false }) }));
mock.module("sonner", () => ({
  toast: Object.assign(() => 0, { error: () => 0, success: () => 0 }),
}));

const { AppContext } = await import("../../app-context");
const { saveNeverArchive } = await import("../../lib/archive-session");
const { SessionRouteHeader } = await import("./session-route-header");

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(async () => {
  mock.restore();
  await GlobalRegistrator.unregister();
});

const chat = (id: string) =>
  ({
    id,
    workspaceId: "workspace-1",
    model: "scripted-model",
    status: "idle",
    retention: { keepLive: false, archive: null },
  }) as unknown as Session;

const context = {
  clientConfig: { sessionArchive: { enabled: true, idleDays: 14 } },
  workspaces: [],
  // The page's own chat is another one: a pane keeps its chat itself.
  setSession: () => undefined,
  client: {
    updateSessionRetention: async (
      workspaceId: string,
      id: string,
      body: { keepLive: boolean },
    ) => ({ id, workspaceId, retention: { ...body, archive: null } }),
  },
} as unknown as AppContextValue;

test("a chat pane's header follows the keep mark changed in the sidebar, for its own chat only", async () => {
  function Pane() {
    const [session, setSession] = useState<Session | null>(chat("chat-1"));
    return (
      <SessionRouteHeader
        session={session!}
        ancestors={[]}
        lineageLoading={false}
        lineageError={null}
        events={[]}
        hamburger={null}
        setSession={setSession}
      />
    );
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const shown = () => container.querySelector("output")?.textContent;
  const change = async (id: string, keepLive: boolean) =>
    await act(async () => void (await saveNeverArchive(context, chat(id), keepLive)));
  try {
    await act(async () =>
      root.render(
        <AppContext.Provider value={context}>
          <Pane />
        </AppContext.Provider>,
      ),
    );
    expect(shown()).toBe("not kept");
    await change("chat-2", true);
    expect(shown()).toBe("not kept");
    await change("chat-1", true);
    expect(shown()).toBe("kept");
    await change("chat-1", false);
    expect(shown()).toBe("not kept");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
