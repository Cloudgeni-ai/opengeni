import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import { AppContext, type AppContextValue } from "../../app-context";
import type { Session } from "../../types";

// The menu's items, rendered inline so the test reads what the person sees.
const inline = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
mock.module("../../../ui/dropdown-menu", () => ({
  DropdownMenu: inline,
  DropdownMenuTrigger: inline,
  DropdownMenuContent: inline,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuMeta: inline,
  DropdownMenuShortcut: () => null,
  DropdownMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => (
    <button type="button" data-menu-item="" onClick={() => onSelect?.()}>
      {children}
    </button>
  ),
  DropdownMenuCheckboxItem: ({
    children,
    checked,
    onCheckedChange,
  }: {
    children: ReactNode;
    checked: boolean;
    onCheckedChange: (next: boolean) => void;
  }) => (
    <button
      type="button"
      data-menu-item=""
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
    >
      {children}
    </button>
  ),
}));
mock.module("sonner", () => ({
  toast: Object.assign(() => 0, { error: () => 0, success: () => 0 }),
}));

const { SessionHeader } = await import("./session-header");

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

function chat(keepLive: boolean): Session {
  return {
    id: "session-1",
    workspaceId: "workspace-1",
    initialMessage: "Keep an eye on the release.",
    title: null,
    titleSource: null,
    parentSessionId: null,
    model: "codex/gpt-5.6-sol",
    reasoningEffort: "high",
    latencyMode: "standard",
    metadata: {},
    status: "idle",
    pinned: false,
    archived: false,
    retention: { keepLive, archive: null },
    effectiveControl: {
      state: "active",
      directState: "active",
      primaryBlocker: null,
      additionalBlockerCount: 0,
    },
  } as unknown as Session;
}

test("the chat menu keeps a chat from being archived automatically, next to Archive, and the header shows it", async () => {
  const saved: unknown[] = [];
  const context = (permissions: string[], archives = true) =>
    ({
      accessContext: {
        subjectId: "user-1",
        accountGrants: [],
        workspaceGrants: [{ workspaceId: "workspace-1", permissions, permissionMode: "explicit" }],
      },
      clientConfig: archives ? { sessionArchive: { enabled: true, idleDays: 14 } } : {},
      setSession: () => undefined,
      client: {
        updateSessionRetention: async (
          workspaceId: string,
          id: string,
          body: { keepLive: boolean },
        ) => {
          saved.push(body);
          return { id, workspaceId, retention: { ...body, archive: null } };
        },
      },
    }) as unknown as AppContextValue;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const show = async (keepLive: boolean, value = context(["sessions:control"])) =>
    await act(async () =>
      root.render(
        <AppContext.Provider value={value}>
          <SessionHeader
            session={chat(keepLive)}
            ancestors={[]}
            connectionState="live"
            status="idle"
            keyAuthRequired={false}
            onForgetAccessKey={() => undefined}
            inspectorOpen={false}
            onToggleInspector={() => undefined}
            onRename={async () => null}
            onPin={async () => null}
            onArchive={async () => undefined}
          />
        </AppContext.Provider>,
      ),
    );
  const items = () => [...container.querySelectorAll<HTMLButtonElement>("[data-menu-item]")];
  const item = () =>
    items().find((entry) => entry.textContent?.trim() === "Never archive automatically");
  const mark = () => container.querySelector('[aria-label="Never archived automatically"]');
  try {
    await show(false);
    const labels = items().map((entry) => entry.textContent?.trim());
    expect(labels.slice(-2)).toEqual(["Archive", "Never archive automatically"]);
    expect(item()!.getAttribute("aria-checked")).toBe("false");
    expect(mark()).toBeNull();
    await act(async () => item()!.click());

    await show(true);
    expect(item()!.getAttribute("aria-checked")).toBe("true");
    expect(mark()).not.toBeNull();
    await act(async () => item()!.click());
    expect(saved).toEqual([{ keepLive: true }, { keepLive: false }]);

    // Someone who can't change it still sees that it is on.
    await show(true, context(["sessions:read"]));
    expect(item()).toBeUndefined();
    expect(mark()).not.toBeNull();
    // Nothing to say where idle chats are never archived.
    await show(true, context(["sessions:control"], false));
    expect(item()).toBeUndefined();
    expect(mark()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
