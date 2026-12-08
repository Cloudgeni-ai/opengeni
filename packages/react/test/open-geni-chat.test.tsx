import { describe, expect, test } from "bun:test";
import type { Session } from "@opengeni/sdk";
import { OpenGeniChat } from "../src/components/open-geni-chat";
import { SessionList } from "../src/components/session-list";
import { fakeClient, WORKSPACE_ID } from "./fake-client";
import { actRun, flush, registerDom, renderComponent } from "./render-hook";

registerDom();

function session(id: string, title: string): Session {
  return {
    id,
    workspaceId: WORKSPACE_ID,
    title,
    titleSource: "user",
    status: "idle",
    initialMessage: title,
    updatedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
  } as unknown as Session;
}

function listClient(overrides: Record<string, unknown> = {}) {
  const sessions = [session("aaaaaaaa-0000-4000-8000-000000000001", "Quarterly report")];
  const calls: string[] = [];
  const client = fakeClient({
    listSessionPage: async (_workspace, options) => {
      calls.push(`list:${options?.parentSessionId === null ? "root" : "any"}`);
      return { pinned: [], sessions: [...sessions], nextCursor: null } as never;
    },
    updateSession: async (_workspace, id, request) => {
      calls.push(`rename:${id}:${request.title}`);
      sessions[0] = { ...sessions[0]!, title: request.title ?? null };
      return sessions[0] as never;
    },
    getSession: async (_workspace, id) => ({ ...session(id, "x") }) as never,
    getQueue: async () =>
      ({ version: 1, effectiveControl: null, items: [], pendingInputs: [] }) as never,
    getWorkspaceModelCatalog: async () => ({ models: [] }) as never,
    listHumanInputRequests: async () => [],
    streamEvents: async function* (_workspace, _session, options) {
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield* [];
    },
    ...overrides,
  });
  Object.assign(client as object, {
    updateSessionArchive: async (
      _workspace: string,
      id: string,
      request: { archived: boolean; mode?: string },
    ) => {
      calls.push(`archive:${id}:${request.archived}:${request.mode}`);
      sessions.splice(0, 1);
      return {} as never;
    },
    createSession: async (_workspace: string, request: { initialMessage: string }) => {
      calls.push(`create:${request.initialMessage}`);
      const created = session("bbbbbbbb-0000-4000-8000-000000000002", request.initialMessage);
      sessions.unshift(created);
      return created;
    },
  });
  return { client, calls, sessions };
}

describe("SessionList", () => {
  test("lists root chats, selects, renames, and archives", async () => {
    const { client, calls } = listClient();
    const selected: string[] = [];
    const view = await renderComponent(
      <SessionList
        client={client}
        workspaceId={WORKSPACE_ID}
        onSelect={(id) => selected.push(id)}
      />,
    );
    try {
      await flush(50);
      expect(calls[0]).toBe("list:root");
      const row = view.container.querySelector<HTMLButtonElement>("[data-og-session-row]")!;
      expect(row.textContent).toContain("Quarterly report");
      await actRun(() => row.click());
      expect(selected).toEqual(["aaaaaaaa-0000-4000-8000-000000000001"]);

      await actRun(() =>
        view.container
          .querySelector<HTMLButtonElement>("[aria-label='Rename: Quarterly report']")!
          .click(),
      );
      const input = view.container.querySelector<HTMLInputElement>("input[aria-label='Rename']")!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "Q3 report");
      const key = Object.keys(input).find((name) => name.startsWith("__reactProps$"))!;
      await actRun(() =>
        (input as unknown as Record<string, { onChange: (event: unknown) => void }>)[key]!.onChange(
          {
            target: input,
          },
        ),
      );
      await actRun(() => input.form!.requestSubmit());
      await flush(50);
      expect(calls).toContain("rename:aaaaaaaa-0000-4000-8000-000000000001:Q3 report");

      await actRun(() =>
        view.container.querySelector<HTMLButtonElement>("[aria-label^='Archive:']")!.click(),
      );
      await flush(50);
      expect(calls).toContain("archive:aaaaaaaa-0000-4000-8000-000000000001:true:undefined");
      expect(view.container.textContent).toContain("No chats yet");
      // Undo is offered for a few seconds and un-archives the same chat.
      const undo = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === "Undo",
      );
      expect(view.container.textContent).toContain("Archived “");
      await actRun(() => undo!.click());
      await flush(50);
      expect(calls).toContain("archive:aaaaaaaa-0000-4000-8000-000000000001:false:undefined");
    } finally {
      await view.unmount();
    }
  });

  test("Show more keeps the shown chats and says it is loading until the next ones arrive", async () => {
    const first = session("aaaaaaaa-0000-4000-8000-000000000001", "Quarterly report");
    const second = session("aaaaaaaa-0000-4000-8000-000000000002", "Board deck");
    let release!: () => void;
    const larger = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client } = listClient({
      listSessionPage: async (_workspace: string, options?: { limit?: number }) => {
        if ((options?.limit ?? 0) <= 1)
          return { pinned: [], sessions: [first], nextCursor: "next" } as never;
        await larger;
        return { pinned: [], sessions: [first, second], nextCursor: null } as never;
      },
    });
    const view = await renderComponent(
      <SessionList client={client} workspaceId={WORKSPACE_ID} pageSize={1} onSelect={() => {}} />,
    );
    const more = () =>
      [...view.container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
        /Show more|Loading chats/.test(button.textContent ?? ""),
      );
    const titles = () =>
      [...view.container.querySelectorAll("[data-og-session-row]")].map((row) => row.textContent);
    try {
      await flush(50);
      expect(titles().join()).toContain("Quarterly report");
      await actRun(() => more()!.click());
      await flush(20);
      expect(titles().join()).toContain("Quarterly report");
      expect(more()?.textContent).toBe("Loading chats…");
      expect(more()?.disabled).toBe(true);
      await actRun(() => release());
      await flush(50);
      expect(titles()).toHaveLength(2);
      expect(more()).toBeUndefined();
    } finally {
      await view.unmount();
    }
  });

  test("a failed Show more keeps the shown chats and the same control retries it", async () => {
    const first = session("aaaaaaaa-0000-4000-8000-000000000001", "Quarterly report");
    const second = session("aaaaaaaa-0000-4000-8000-000000000002", "Board deck");
    let failNext = true;
    const { client } = listClient({
      listSessionPage: async (_workspace: string, options?: { limit?: number }) => {
        if ((options?.limit ?? 0) <= 1)
          return { pinned: [], sessions: [first], nextCursor: "next" } as never;
        if (failNext) {
          failNext = false;
          throw new Error("Network down");
        }
        return { pinned: [], sessions: [first, second], nextCursor: null } as never;
      },
    });
    const view = await renderComponent(
      <SessionList client={client} workspaceId={WORKSPACE_ID} pageSize={1} onSelect={() => {}} />,
    );
    const more = () =>
      [...view.container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
        /Show more|Loading chats|Retry/.test(button.textContent ?? ""),
      );
    const titles = () =>
      [...view.container.querySelectorAll("[data-og-session-row]")].map((row) => row.textContent);
    try {
      await flush(50);
      await actRun(() => more()!.click());
      await flush(50);
      expect(view.container.querySelector("[role=alert]")).not.toBeNull();
      expect(titles().join()).toContain("Quarterly report");
      expect(more()?.textContent).toBe("Retry");
      expect(more()?.disabled).toBe(false);
      await actRun(() => more()!.click());
      await flush(50);
      expect(titles()).toHaveLength(2);
      expect(more()).toBeUndefined();
    } finally {
      await view.unmount();
    }
  });
});

describe("OpenGeniChat", () => {
  test("default new chat preserves newer text through uncertain retry and native draft hydration", async () => {
    const { client } = listClient();
    const calls: unknown[][] = [];
    let finish!: (id: string) => void;
    const view = await renderComponent(
      <OpenGeniChat
        client={client}
        workspaceId={WORKSPACE_ID}
        createSession={async (...args) => {
          calls.push(args);
          if (calls.length === 1) throw new TypeError("Response lost");
          return new Promise((resolve) => {
            finish = resolve;
          });
        }}
      />,
    );
    const edit = async (text: string) => {
      const input = view.container.querySelector<HTMLTextAreaElement>(
        "[data-og-new-chat-composer] textarea",
      )!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        input,
        text,
      );
      const key = Object.keys(input).find((name) => name.startsWith("__reactProps$"))!;
      await actRun(() =>
        (input as unknown as Record<string, { onChange: (event: unknown) => void }>)[key]!.onChange(
          { target: input },
        ),
      );
      return input;
    };
    try {
      await flush(40);
      const input = await edit("First question");
      await actRun(() => input.form!.requestSubmit());
      expect(view.container.textContent).toContain("Creation is not confirmed");
      await edit("Keep this newer thought");
      const retry = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === "Retry",
      )!;
      await actRun(() => retry.click());
      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual(calls[0]);
      await actRun(() => finish("bbbbbbbb-0000-4000-8000-000000000002"));
      await flush(50);
      expect(view.container.querySelector("[data-og-new-chat-composer]")).toBeNull();
      expect(
        view.container.querySelector<HTMLTextAreaElement>(
          "[data-og-conversation-composer] textarea",
        )?.value,
      ).toBe("Keep this newer thought");
      await flush(650);
      expect(
        view.container.querySelector<HTMLTextAreaElement>(
          "[data-og-conversation-composer] textarea",
        )?.value,
      ).toBe("Keep this newer thought");
    } finally {
      await view.unmount();
    }
  });

  test("conversation appearance reaches the stock model picker without replacing the conversation", async () => {
    const { client, sessions } = listClient();
    const view = await renderComponent(
      <OpenGeniChat
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={sessions[0]!.id}
        conversationProps={{
          modelPicker: true,
          modelPickerProps: {
            groupPresentation: {
              opengeni_credits: {
                label: "Acme Assist",
                icon: <svg data-testid="acme-conversation-model-mark" />,
              },
            },
            messages: { label: "Choose a model" },
          },
        }}
      />,
    );
    try {
      await flush(150);
      const trigger = view.container.querySelector('button[aria-label="Choose a model"]');
      expect(trigger).not.toBeNull();
      expect(
        trigger?.querySelector(
          '[aria-label="Acme Assist"] [data-testid="acme-conversation-model-mark"]',
        ),
      ).not.toBeNull();
      expect(
        view.container.querySelector("[data-og-conversation-composer] textarea"),
      ).not.toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("starts a new chat from the first message and switches to it", async () => {
    const { client, calls } = listClient();
    const changes: Array<string | null> = [];
    const view = await renderComponent(
      <OpenGeniChat
        client={client}
        workspaceId={WORKSPACE_ID}
        onSessionChange={(id) => changes.push(id)}
      />,
    );
    try {
      await flush(50);
      expect(view.container.querySelector("[data-og-new-chat-composer]")).not.toBeNull();
      expect(view.container.querySelector("[data-og-chat-sidebar]")).not.toBeNull();
      const textarea = view.container.querySelector<HTMLTextAreaElement>(
        "[data-og-new-chat-composer] textarea",
      )!;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "Draft the launch email");
      const key = Object.keys(textarea).find((name) => name.startsWith("__reactProps$"))!;
      await actRun(() =>
        (textarea as unknown as Record<string, { onChange: (event: unknown) => void }>)[
          key
        ]!.onChange({ target: textarea }),
      );
      await actRun(() => textarea.form!.requestSubmit());
      await flush(100);
      expect(calls).toContain("create:Draft the launch email");
      expect(changes).toEqual(["bbbbbbbb-0000-4000-8000-000000000002"]);
      expect(view.container.querySelector("[data-og-conversation]")).not.toBeNull();
      // The list refetched and shows the new chat.
      expect(view.container.textContent).toContain("Draft the launch email");

      // "New chat" returns to the composer; the drawer opens from the menu.
      await actRun(() =>
        view.container.querySelector<HTMLButtonElement>("[data-og-new-chat]")!.click(),
      );
      expect(changes.at(-1)).toBeNull();
      await actRun(() =>
        view.container.querySelector<HTMLButtonElement>("[data-og-chat-menu]")!.click(),
      );
      expect(view.container.querySelector("[data-og-chat-drawer]")).not.toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("reports when the host has not enabled new chats", async () => {
    const { client } = listClient();
    Object.assign(client as object, {
      createSession: async () => {
        throw new Error("Not found.");
      },
    });
    const view = await renderComponent(
      <OpenGeniChat
        client={client}
        workspaceId={WORKSPACE_ID}
        createSession={async () => {
          throw new Error("custom create failed");
        }}
      />,
    );
    try {
      await flush(30);
      const textarea = view.container.querySelector<HTMLTextAreaElement>("textarea")!;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "hi");
      const key = Object.keys(textarea).find((name) => name.startsWith("__reactProps$"))!;
      await actRun(() =>
        (textarea as unknown as Record<string, { onChange: (event: unknown) => void }>)[
          key
        ]!.onChange({ target: textarea }),
      );
      await actRun(() => textarea.form!.requestSubmit());
      await flush(30);
      expect(view.container.querySelector("[role='alert']")?.textContent).toBe(
        "The request could not be completed.",
      );
    } finally {
      await view.unmount();
    }
  });
});

describe("OpenGeniChat theme follows the host", () => {
  test("a light host page gets a light chat blended into its background", async () => {
    const { client } = listClient();
    document.body.style.backgroundColor = "rgb(255, 255, 255)";
    const view = await renderComponent(<OpenGeniChat client={client} workspaceId={WORKSPACE_ID} />);
    try {
      await flush(50);
      const root = view.container.querySelector<HTMLElement>("[data-og-chat]")!;
      expect(root.getAttribute("data-og-theme")).toBe("light");
      expect(root.style.getPropertyValue("--og-color-canvas")).toBe("rgb(255 255 255)");
    } finally {
      await view.unmount();
      document.body.style.backgroundColor = "";
    }
  });

  test("an explicit theme wins and surface='theme' keeps the stock surfaces", async () => {
    const { client } = listClient();
    document.documentElement.classList.add("dark");
    const view = await renderComponent(
      <OpenGeniChat client={client} workspaceId={WORKSPACE_ID} theme="light" surface="theme" />,
    );
    try {
      await flush(50);
      const root = view.container.querySelector<HTMLElement>("[data-og-chat]")!;
      expect(root.getAttribute("data-og-theme")).toBe("light");
      expect(root.style.getPropertyValue("--og-color-canvas")).toBe("");
    } finally {
      await view.unmount();
      document.documentElement.classList.remove("dark");
    }
  });

  test("the nested conversation inherits the chat's resolution", async () => {
    const { client } = listClient();
    document.body.style.backgroundColor = "rgb(255, 255, 255)";
    const view = await renderComponent(
      <OpenGeniChat
        client={client}
        workspaceId={WORKSPACE_ID}
        defaultSessionId="aaaaaaaa-0000-4000-8000-000000000001"
      />,
    );
    try {
      await flush(80);
      const conversation = view.container.querySelector<HTMLElement>("[data-og-conversation]")!;
      expect(conversation).not.toBeNull();
      expect(conversation.hasAttribute("data-og-theme")).toBe(false);
      expect(conversation.style.getPropertyValue("--og-color-canvas")).toBe("");
    } finally {
      await view.unmount();
      document.body.style.backgroundColor = "";
    }
  });
});
