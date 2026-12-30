import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { HiddenChatScheduledTask } from "@opengeni/react/app/types";

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

const workspaceId = "workspace-example";
const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

let server: HiddenChatScheduledTask[] = [];
/** The ordinary list. */
let ordinary: unknown[] = [];
let read: () => Promise<unknown> = async () => ({ schedules: server });
/** Settles the next pause or delete. */
let answer: { resolve: () => void; reject: (error: Error) => void } | null = null;
const pending = () =>
  new Promise<void>((resolve, reject) => {
    answer = { resolve, reject };
  });
const pauseHidden = mock(async (_workspace: string, id: string) => {
  await pending();
  server = server.map((row) => (row.id === id ? { ...row, status: "paused" } : row));
});
const deleteHidden = mock(async (_workspace: string, id: string) => {
  await pending();
  server = server.filter((row) => row.id !== id);
});
const listHidden = mock(() => read());
const context = {
  client: {
    listScheduledTasks: async () => ordinary,
    listScheduledTaskAccessAttention: async () => [],
    listHiddenChatScheduledTasks: listHidden,
    pauseHiddenChatScheduledTask: pauseHidden,
    deleteHiddenChatScheduledTask: deleteHidden,
    getSession: async () => {
      throw new Error("not used");
    },
    listSessionScheduledTasks: async () => [],
  },
  clientConfig: {},
  accessContext: {
    subjectId: "viewer",
    workspaceGrants: [{ workspaceId, permissions: ["scheduled_tasks:manage"] }],
  },
};
const toastPlain = mock((_title: string, _options?: unknown) => undefined);
const toastError = mock((_title: string, _options?: unknown) => undefined);
const toastSuccess = mock((_title: string, _options?: unknown) => undefined);
mock.module("sonner", () => ({
  toast: Object.assign(toastPlain, { error: toastError, success: toastSuccess }),
}));
mock.module("@tanstack/react-router", () => ({
  Link: () => null,
  useNavigate: () => () => undefined,
}));
mock.module("@opengeni/react/app/app-context", () => ({ useAppContext: () => context }));
mock.module("./create-with-opengeni", () => ({
  CreateWithOpenGeniButton: () => null,
  useCanCreateScheduleWithAgent: () => false,
  useCreateWithOpenGeni: () => ({ open: () => undefined, dialog: null }),
}));
const { SchedulesListPage } = await import("./schedules-list-page");

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

let unmount: (() => void)[] = [];
beforeEach(async () => {
  await act(async () => unmount.forEach((each) => each()));
  unmount = [];
  document.body.replaceChildren();
  for (const each of [pauseHidden, deleteHidden, listHidden, toastPlain, toastError, toastSuccess])
    each.mockClear();
  answer = null;
  ordinary = [];
  read = async () => ({ schedules: server.map((row) => ({ ...row })) });
  context.accessContext.workspaceGrants[0]!.permissions = ["scheduled_tasks:manage"];
  server = [
    {
      id: "h",
      name: "Customer digest",
      status: "active",
      schedule: { type: "interval", everySeconds: 3600 },
      createdAt: daysAgo(40),
      lastRunAt: daysAgo(3),
    },
  ];
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function renderList(props: { targetSessionId?: string } = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  unmount.push(() => root.unmount());
  await act(async () => {
    root.render(<SchedulesListPage workspaceId={workspaceId} {...props} />);
  });
  await flush();
  return container;
}

async function openMenu(container: HTMLElement) {
  const button = container.querySelector<HTMLElement>(
    '[aria-label="More actions for Customer digest"]',
  )!;
  await act(async () => {
    button.focus();
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await flush();
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}

async function click(element: HTMLElement) {
  await act(async () => element.click());
  await flush();
}

async function settle(how: "resolve" | "reject") {
  await act(async () => {
    if (how === "resolve") answer!.resolve();
    else answer!.reject(new Error("Try later"));
  });
  await flush();
}

test("the row says what the owner set and that its chat isn't available, and doesn't open", async () => {
  const container = await renderList();
  const row = container.querySelector('[aria-label^="More actions for"]')!.closest("li")!;
  for (const words of [
    "Customer digest",
    "Its chat isn't available to you",
    "Active",
    "Every hour",
    "Created",
    "3 days ago",
  ])
    expect(row.textContent!.replaceAll("\u00a0", " ")).toContain(words);
  expect(row.querySelector("a, [role=switch], [data-row-action]")).toBeNull();
  expect(container.textContent).not.toContain("No automations yet");
  expect((await openMenu(container)).map((item) => item.textContent)).toEqual(["Pause", "Delete"]);
});

test("pausing shows at once, and goes back when the server refuses", async () => {
  const container = await renderList();
  await click((await openMenu(container))[0]!);
  expect(container.textContent).toContain("Paused");
  await settle("reject");
  expect(container.textContent).not.toContain("Paused");
  expect(toastError).toHaveBeenCalledWith("Couldn't pause the automation", {
    description: "Try later.",
  });

  await click((await openMenu(container))[0]!);
  await settle("resolve");
  expect(pauseHidden).toHaveBeenLastCalledWith(workspaceId, "h");
  expect(container.textContent).toContain("Paused");
  // Only its owner stops it here; there is nothing to resume it with.
  expect((await openMenu(container)).map((item) => item.textContent)).toEqual(["Delete"]);
});

test("deleting asks first and removes the row", async () => {
  const container = await renderList();
  await click((await openMenu(container))[1]!);
  expect(deleteHidden).not.toHaveBeenCalled();
  const confirm = [...document.querySelectorAll<HTMLElement>("button")].find(
    (button) => button.textContent === "Delete automation",
  )!;
  await click(confirm);
  await settle("resolve");
  expect(deleteHidden).toHaveBeenCalledWith(workspaceId, "h");
  expect(container.textContent).not.toContain("Customer digest");
  expect(container.textContent).toContain("No automations yet");
});

test("someone who can't manage automations gets no menu", async () => {
  context.accessContext.workspaceGrants[0]!.permissions = ["scheduled_tasks:run"];
  const container = await renderList();
  expect(container.textContent).toContain("Customer digest");
  expect(container.querySelector('[aria-label^="More actions for"]')).toBeNull();
});

test("a server that doesn't know these automations leaves the list as it was", async () => {
  for (const broken of [
    async () => {
      throw new Error("Not found");
    },
    async () => ({}),
    async () => null,
  ]) {
    read = broken;
    const container = await renderList();
    expect(container.textContent).toContain("No automations yet");
    expect(container.textContent).not.toContain("Couldn't load automations");
  }
});

test("an automation whose chat came back is one ordinary row, even if the next read fails", async () => {
  const container = await renderList();
  ordinary = [
    {
      id: "h",
      workspaceId,
      name: "Customer digest",
      ownerSubjectId: "viewer",
      visibility: "workspace",
      status: "active",
      schedule: { type: "interval", everySeconds: 3600 },
      runMode: "reusable_session",
      overlapPolicy: "allow_concurrent",
      action: { kind: "agent_turn" },
      agentConfig: { prompt: "Example", resources: [], metadata: {} },
      runSummary: { lastRun: null },
      metadata: {},
    },
  ];
  read = async () => {
    throw new Error("Try later");
  };
  await act(async () => window.dispatchEvent(new Event("focus")));
  await flush();
  expect(listHidden).toHaveBeenCalledTimes(2);
  expect(container.querySelectorAll('[aria-label="More actions for Customer digest"]').length).toBe(
    1,
  );
  expect(container.textContent).not.toContain("available to you");
});

test("a list for one chat doesn't ask for them", async () => {
  await renderList({ targetSessionId: "chat" });
  expect(listHidden).not.toHaveBeenCalled();
});
