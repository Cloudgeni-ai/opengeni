// The standard chat list beside a host's own conversation: the real panel over
// the real browser client, with only the API behind `fetch` scripted.
import { afterEach, describe, expect, jest, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { dropdownMenuStub } from "./dropdown-menu-stub";
import { actRun, flush, registerDom, renderComponent, type RenderedComponent } from "./render-hook";
import { createSessionListApi, LIST_CHATS, LIST_PROJECT, LIST_WORKSPACE } from "./session-list-api";
import type { SessionListPanelProps } from "../src/session-list";

mock.module("../src/ui/dropdown-menu", dropdownMenuStub);
registerDom();
const { OpenGeniProvider } = await import("../src/provider");
const { SessionListPanel } = await import("../src/session-list");

type Api = ReturnType<typeof createSessionListApi>;
let view: RenderedComponent | null = null;
let inFront = true;
(window as unknown as { happyDOM: { setURL: (url: string) => void } }).happyDOM.setURL(
  "https://shop.example/assistant",
);
document.hasFocus = () => inFront;

afterEach(async () => {
  await view?.unmount();
  view = null;
  jest.useRealTimers();
  inFront = true;
  localStorage.clear();
});

async function settle(rounds = 12) {
  for (let round = 0; round < rounds; round += 1) await flush(25);
}

async function mountPanel(api: Api, props: Partial<SessionListPanelProps> = {}) {
  const opened: string[] = [];
  const started: Array<{ channelId?: string | null | undefined }> = [];
  const client = new OpenGeniBrowserClient({
    baseUrl: "https://shop.example/assistant",
    fetch: api.fetch,
  });
  const node = (next: Partial<SessionListPanelProps>) => (
    <OpenGeniProvider client={client} workspaceId={LIST_WORKSPACE}>
      <SessionListPanel
        onOpenSession={(id) => void opened.push(id)}
        onNewSession={(request) => void started.push(request)}
        {...next}
      />
    </OpenGeniProvider>
  );
  view = await renderComponent(node(props));
  await settle();
  // A long group folds its older chats behind "Show N more".
  const folded = [...document.querySelectorAll<HTMLElement>("button")].find((button) =>
    /^Show \d+ more /u.test(button.getAttribute("aria-label") ?? button.textContent ?? ""),
  );
  if (folded) await press(folded);
  return {
    opened,
    started,
    rerender: async (next: Partial<SessionListPanelProps>) => {
      await view!.rerender(node(next));
      await settle();
    },
  };
}

const row = (id: string) =>
  document.querySelector<HTMLAnchorElement>(`a[data-session-row="${id}"]`);
const label = (id: string) => row(id)?.getAttribute("aria-label") ?? null;

function control(name: string): HTMLElement {
  const found = [...document.querySelectorAll<HTMLElement>("button,a")].find(
    (element) => element.getAttribute("aria-label") === name || element.textContent === name,
  );
  if (!found) throw new Error(`No control named ${name}`);
  return found;
}

async function press(element: HTMLElement) {
  await actRun(() => element.click());
  await settle();
}

/** The menu of one row, rendered in place by the stub. */
function rowMenu(id: string): string[] {
  const item = row(id)!.closest<HTMLElement>('[role="listitem"], li, [data-slot]') ?? row(id)!;
  let scope: HTMLElement | null = item;
  while (scope && !scope.querySelector('[role="menuitem"]')) scope = scope.parentElement;
  return [...(scope?.querySelectorAll('[role="menuitem"]') ?? [])].map(
    (entry) => entry.textContent ?? "",
  );
}

async function pressInRowMenu(title: string, item: string) {
  const trigger = control(`Actions for ${title}`);
  let scope: HTMLElement | null = trigger;
  const find = () =>
    [...(scope?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])].find(
      (entry) => entry.textContent === item,
    );
  while (scope && !find()) scope = scope.parentElement;
  await press(find()!);
}

async function rename(title: string, next: string) {
  await pressInRowMenu(title, "Rename");
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Session title"]')!;
  await type(input, next);
  await actRun(() =>
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
  await settle();
}

describe("what the list shows", () => {
  test("pins, projects, activity, and what needs the person", async () => {
    await mountPanel(createSessionListApi());
    expect(label(LIST_CHATS.pinned)).toContain("Pinned");
    expect(label(LIST_CHATS.running)).toContain("Working");
    expect(label(LIST_CHATS.question)).toContain("Needs you");
    expect(label(LIST_CHATS.unread)).toContain("unread");
    expect(label(LIST_CHATS.colleague)).toContain("Jonas Lind");
    expect(row(LIST_CHATS.archived)).toBeNull();
    const project = document.querySelector<HTMLElement>('[aria-label="New website"]')!;
    expect(project.contains(row(LIST_CHATS.project))).toBe(true);
    expect(project.contains(row(LIST_CHATS.old))).toBe(false);
  });

  test("a change elsewhere arrives through the live stream", async () => {
    const api = createSessionListApi();
    await mountPanel(api);
    expect(api.openStreams()).toBe(1);
    api.update(LIST_CHATS.running, { status: "idle", activelyWorking: false, title: "Sales" });
    await actRun(() => api.hint([LIST_CHATS.running]));
    await settle(30);
    expect(label(LIST_CHATS.running)).toContain("Sales. Done");
    await view!.unmount();
    view = null;
    expect(api.openStreams()).toBe(0);
  });

  test("the app's other pages and an app-only link are left out", async () => {
    await mountPanel(createSessionListApi());
    const names = [...document.querySelectorAll("button,a")].map((entry) => entry.textContent);
    expect(names).not.toContain("Copy link");
    // "Archived" is a status filter here, never a link to the app's page.
    const archived = [...document.querySelectorAll("[role^=menuitem]")].filter(
      (entry) => entry.textContent === "Archived",
    );
    expect(archived.map((entry) => entry.getAttribute("role"))).toEqual(["menuitemradio"]);
    expect(row(LIST_CHATS.old)!.getAttribute("href")).toBe("#");
  });
});

describe("the page decides", () => {
  test("opening a chat only asks; the page's choice is what gets highlighted", async () => {
    const pageHref = window.location.href;
    const panel = await mountPanel(createSessionListApi());
    await press(row(LIST_CHATS.old)!);
    expect(panel.opened).toEqual([LIST_CHATS.old]);
    expect(row(LIST_CHATS.old)!.getAttribute("aria-current")).toBeNull();
    await panel.rerender({ sessionId: LIST_CHATS.old });
    expect(row(LIST_CHATS.old)!.getAttribute("aria-current")).toBe("page");
    expect(panel.opened).toHaveLength(1);
    expect(window.location.href).toBe(pageHref);
  });

  test("a new chat names the project it was asked for in", async () => {
    const panel = await mountPanel(createSessionListApi());
    await press(control("New chat in New website"));
    await press(control("New chat in Default"));
    expect(panel.started).toEqual([{ channelId: LIST_PROJECT }, { channelId: null }]);
    expect(panel.opened).toEqual([]);
  });

  test("an empty list offers the first chat", async () => {
    const panel = await mountPanel(createSessionListApi({ empty: true }));
    await press(control("Start your first session"));
    expect(panel.started).toEqual([{}]);
  });

  test("with sessionHref, rows link to the page's own address and offer it to copy", async () => {
    await mountPanel(createSessionListApi(), { sessionHref: (id) => `/assistant/${id}` });
    expect(row(LIST_CHATS.old)!.getAttribute("href")).toBe(`/assistant/${LIST_CHATS.old}`);
    expect(control("New chat in Default").getAttribute("href")).toBe("#");
    expect(rowMenu(LIST_CHATS.old)).toContain("Copy link");
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void copied.push(text) },
    });
    await pressInRowMenu("Return policy in plain words", "Copy link");
    expect(copied).toEqual([`https://shop.example/assistant/${LIST_CHATS.old}`]);
  });
});

describe("the open chat", () => {
  test("is marked read while the page is in front, once per new message", async () => {
    const api = createSessionListApi();
    const panel = await mountPanel(api, { sessionId: LIST_CHATS.open });
    const receipts = () => api.bodies.filter((entry) => entry.route.endsWith("/attention"));
    expect(receipts().map((entry) => entry.body)).toEqual([
      { unread: false, acknowledgedThroughSequence: 2 },
    ]);
    expect(label(LIST_CHATS.open)).not.toContain("unread");

    // The person's own "Mark as unread" stays, although the chat is open.
    await pressInRowMenu("Double charge on an order", "Mark as unread");
    expect(api.chat(LIST_CHATS.open)!.unread).toBe(true);
    expect(receipts()).toHaveLength(2);

    api.update(LIST_CHATS.open, { unread: true, lastSequence: 3 });
    await actRun(() => api.hint([LIST_CHATS.open]));
    await settle(30);
    expect(receipts().at(-1)!.body).toMatchObject({ unread: false });
    expect(receipts()).toHaveLength(3);
    await panel.rerender({ sessionId: null });
    expect(receipts()).toHaveLength(3);
  });

  test("is read again when it is opened again, and stays unread when marked so", async () => {
    jest.useFakeTimers();
    const api = createSessionListApi();
    const receipts = () =>
      api.bodies.filter((entry) => entry.route.endsWith("/attention") && !entry.body.unread);
    const panel = await mountPanel(api, { sessionId: LIST_CHATS.open });
    expect(receipts()).toHaveLength(1);
    for (const away of [null, LIST_CHATS.old]) {
      const before = receipts().length;
      await panel.rerender({ sessionId: away });
      await pressInRowMenu("Double charge on an order", "Mark as unread");
      expect(label(LIST_CHATS.open)).toContain("unread");
      await panel.rerender({ sessionId: LIST_CHATS.open });
      expect(receipts()).toHaveLength(before + 1);
      expect(label(LIST_CHATS.open)).not.toContain("unread");
    }
    // Opened as read, so no receipt came first: marking it unread still holds.
    await panel.rerender({ sessionId: LIST_CHATS.old });
    const before = receipts().length;
    await pressInRowMenu("Return policy in plain words", "Mark as unread");
    await settle(30);
    expect(api.chat(LIST_CHATS.old)!.unread).toBe(true);
    expect(receipts()).toHaveLength(before);
  });

  test("is read again when another tab marked it unread while it was closed here", async () => {
    const api = createSessionListApi();
    const receipts = () => api.bodies.filter((entry) => entry.route.endsWith("/attention"));
    const panel = await mountPanel(api, { sessionId: LIST_CHATS.old });
    await panel.rerender({ sessionId: null });
    expect(receipts()).toHaveLength(0);
    api.update(LIST_CHATS.old, { unread: true });
    await panel.rerender({ sessionId: LIST_CHATS.old });
    expect(receipts()).toHaveLength(1);
    expect(api.chat(LIST_CHATS.old)!.unread).toBe(false);
  });

  test("a failed receipt is sent once more, then again when the page is back in front", async () => {
    let failing = true;
    const api = createSessionListApi({
      fail: (request) => failing && request.endsWith("/attention"),
    });
    const sent = () => api.requests.filter((entry) => entry.endsWith("/attention")).length;
    await mountPanel(api, { sessionId: LIST_CHATS.open });
    expect(sent()).toBe(2);
    expect(api.chat(LIST_CHATS.open)!.unread).toBe(true);
    failing = false;
    inFront = false;
    await actRun(() => window.dispatchEvent(new Event("blur")));
    inFront = true;
    await actRun(() => window.dispatchEvent(new Event("focus")));
    await settle();
    expect(sent()).toBe(3);
    expect(api.chat(LIST_CHATS.open)!.unread).toBe(false);
  });

  test("stays unread behind another window", async () => {
    inFront = false;
    const api = createSessionListApi();
    await mountPanel(api, { sessionId: LIST_CHATS.open });
    expect(api.bodies).toEqual([]);
    inFront = true;
    await actRun(() => window.dispatchEvent(new Event("focus")));
    await settle();
    expect(api.bodies.map((entry) => entry.route)).toEqual([
      "PUT /v1/workspaces/:workspace/sessions/:session/attention",
    ]);
  });
});

describe("actions", () => {
  test("pin, rename, archive and move go through the page's client", async () => {
    const api = createSessionListApi();
    await mountPanel(api);
    await pressInRowMenu("Return policy in plain words", "Pin");
    expect(api.chat(LIST_CHATS.old)!.pinned).toBe(true);
    expect(label(LIST_CHATS.old)).toContain("Pinned");
    await pressInRowMenu("Return policy in plain words", "Archive");
    expect(api.chat(LIST_CHATS.old)!.archived).toBe(true);
    await pressInRowMenu("Opening hours in December", "New website");
    expect(api.chat(LIST_CHATS.colleague)!.channelId).toBe(LIST_PROJECT);

    await rename("Stock check for the autumn range", "Autumn stock");
    expect(api.chat(LIST_CHATS.unread)!.title).toBe("Autumn stock");
  });

  test("archiving the open chat leaves it open; deleting it asks for a new one", async () => {
    const api = createSessionListApi();
    const panel = await mountPanel(api, { sessionId: LIST_CHATS.open });
    await pressInRowMenu("Double charge on an order", "Archive");
    expect(api.chat(LIST_CHATS.open)!.archived).toBe(true);
    expect(panel.started).toEqual([]);

    // Only an archived chat can be deleted, from the list's "Archived" view.
    await press(
      [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
        (entry) => entry.textContent === "Archived",
      )!,
    );
    await pressInRowMenu("Double charge on an order", "Delete chat");
    const confirm = document.querySelector<HTMLElement>('[role="alertdialog"],[role="dialog"]')!;
    await press(
      [...confirm.querySelectorAll("button")].find((button) =>
        button.textContent?.startsWith("Delete"),
      )!,
    );
    expect(api.chat(LIST_CHATS.open)).toBeUndefined();
    expect(panel.started).toEqual([{}]);
    expect(panel.opened).toEqual([]);
  });

  test("search finds message text and opens the chat through the page", async () => {
    const api = createSessionListApi();
    const panel = await mountPanel(api);
    await press(control("Search sessions"));
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="Search session titles and messages"]',
    )!;
    await type(input, "charged");
    await settle(40);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("The order was charged twice.");
    // Overlays leave the page's column and keep the list's styles.
    expect(dialog.closest("[data-og-overlays]")!.className).toContain("og-session-app");
    await press(control("Open here"));
    expect(panel.opened).toEqual([LIST_CHATS.open]);
  });
});

async function type(input: HTMLInputElement, value: string) {
  await actRun(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
  });
}

/** The route tables of docs/embedding.md's chat-list section, `METHOD /path` each. */
const documented = (() => {
  const docs = readFileSync(resolve(import.meta.dir, "../../../docs/embedding.md"), "utf8");
  const section = docs.slice(docs.indexOf("### The chat list beside your own conversation"));
  return new Set(
    [
      ...section.slice(0, section.indexOf("\n### ", 4)).matchAll(/^\| `([A-Z]+) ([^`?]+)[^`]*`/gmu),
    ].map((match) => `${match[1]} ${match[2]}`),
  );
})();

describe("a proxy that allows fewer routes", () => {
  test("every request the list made is in the documented table", async () => {
    const api = createSessionListApi();
    await mountPanel(api, { sessionId: LIST_CHATS.open });
    await press(control("Search sessions"));
    await type(
      document.querySelector<HTMLInputElement>(
        'input[aria-label="Search session titles and messages"]',
      )!,
      "charged",
    );
    await settle(40);
    expect(documented.size).toBeGreaterThan(15);
    expect([...new Set(api.requests)].filter((request) => !documented.has(request))).toEqual([]);
  });

  test("the two chat reads alone still give a working list", async () => {
    const reads = [
      "GET /v1/workspaces/:workspace/sessions",
      "GET /v1/workspaces/:workspace/sessions/:session",
    ];
    const api = createSessionListApi({ refuse: (request) => !reads.includes(request) });
    const panel = await mountPanel(api, { sessionId: LIST_CHATS.open });
    expect(label(LIST_CHATS.pinned)).toContain("Pinned");
    expect(label(LIST_CHATS.running)).toContain("Working");
    expect(row(LIST_CHATS.project)).not.toBeNull();
    await press(row(LIST_CHATS.old)!);
    expect(panel.opened).toEqual([LIST_CHATS.old]);
  });

  test("a refused action says so and changes nothing", async () => {
    const api = createSessionListApi({ refuse: (request) => request.endsWith("/pin") });
    await mountPanel(api);
    await pressInRowMenu("Return policy in plain words", "Pin");
    await settle(30);
    expect(label(LIST_CHATS.old)).not.toContain("Pinned");
    expect(document.body.textContent).toContain("Couldn't pin session");
  });

  const SESSION = "/v1/workspaces/:workspace/sessions/:session";
  const OLD = "Return policy in plain words";
  test.each([
    [`PATCH ${SESSION}`, "Failed to rename session", "title", () => rename(OLD, "New name")],
    [
      `PUT ${SESSION}/archive`,
      "Couldn't archive the chat",
      "archived",
      () => pressInRowMenu(OLD, "Archive"),
    ],
    [
      `PUT ${SESSION}/attention`,
      "Couldn't update the session status",
      "unread",
      () => pressInRowMenu(OLD, "Mark as unread"),
    ],
    [
      `PUT ${SESSION}/channel`,
      "Its previous project was restored",
      "channelId",
      () => pressInRowMenu(OLD, "New website"),
    ],
  ] as const)("%s refused: says so and keeps the row", async (route, message, field, act) => {
    const api = createSessionListApi({ refuse: (request) => request === route });
    await mountPanel(api);
    const before = { ...api.chat(LIST_CHATS.old)! };
    const shown = label(LIST_CHATS.old);
    await act();
    await settle(30);
    expect(api.requests).toContain(route);
    expect(api.chat(LIST_CHATS.old)![field]).toEqual(before[field]);
    expect(label(LIST_CHATS.old)).toBe(shown);
    expect(document.body.textContent).toContain(message);
  });

  test("without access, colleagues' names or projects, the rest still works", async () => {
    const api = createSessionListApi({
      refuse: (request) => /\/(access\/me|members|channels)$/u.test(request),
    });
    await mountPanel(api);
    expect(rowMenu(LIST_CHATS.old)).not.toContain("Archive");
    expect(rowMenu(LIST_CHATS.old)).toContain("Pin");
    expect(label(LIST_CHATS.colleague)).not.toContain("Jonas Lind");
    expect(document.querySelector('[aria-label="New website"]')).toBeNull();
    expect(row(LIST_CHATS.project)).not.toBeNull();
  });

  test("a failed look at who is asking is repeated; a refused one is not", async () => {
    jest.useFakeTimers();
    let failing = true;
    const access = "GET /v1/access/me";
    const api = createSessionListApi({ fail: (request) => failing && request === access });
    await mountPanel(api);
    expect(row(LIST_CHATS.old)).not.toBeNull();
    expect(rowMenu(LIST_CHATS.old)).not.toContain("Archive");
    failing = false;
    await flush(2_000);
    await settle();
    expect(rowMenu(LIST_CHATS.old)).toContain("Archive");
    await view!.unmount();

    const refused = createSessionListApi({ refuse: (request) => request === access });
    await mountPanel(refused);
    await flush(60_000);
    expect(refused.requests.filter((request) => request === access)).toHaveLength(1);
    expect(rowMenu(LIST_CHATS.old)).not.toContain("Archive");
  });

  test.each(["/session-message-search", "/message-preview", "/events"])(
    "search without %s says so and offers to try again",
    async (route) => {
      await mountPanel(createSessionListApi({ refuse: (request) => request.endsWith(route) }));
      await press(control("Search sessions"));
      await type(
        document.querySelector<HTMLInputElement>(
          'input[aria-label="Search session titles and messages"]',
        )!,
        "charged",
      );
      await settle(40);
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(dialog.textContent).toContain("Search access is unavailable. Try again.");
    },
  );

  test("without the chat list itself, the panel offers to try again", async () => {
    await mountPanel(
      createSessionListApi({
        refuse: (request) => request === "GET /v1/workspaces/:workspace/sessions",
      }),
    );
    await settle(30);
    expect(row(LIST_CHATS.old)).toBeNull();
    expect(document.body.textContent).toMatch(/retry|try again/iu);
  });
});

test("the entry loads the list, not the app", async () => {
  const root = resolve(import.meta.dir, "..");
  const result = await Bun.build({
    entrypoints: [resolve(root, "src/session-list.ts")],
    target: "browser",
    splitting: true,
    packages: "external",
    metafile: true,
  });
  expect(result.success).toBe(true);
  const outputs = result.metafile!.outputs;
  const entry = Object.keys(outputs).find((name) =>
    outputs[name]!.entryPoint?.endsWith("src/session-list.ts"),
  )!;
  const loaded = new Set<string>();
  const queue = [entry];
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    if (loaded.has(name)) continue;
    loaded.add(name);
    for (const imported of outputs[name]!.imports) {
      if (imported.kind === "dynamic-import") continue;
      const chunk = Object.keys(outputs).find(
        (key) => key.replace(/^\.\//u, "") === imported.path.replace(/^\.\//u, ""),
      );
      if (chunk) queue.push(chunk);
    }
  }
  const sources = [...loaded].flatMap((name) => Object.keys(outputs[name]!.inputs)).join("\n");
  expect(sources).toContain("components/rail/session-list.tsx");
  for (const part of [
    "embed/session-app",
    "app/app-state",
    "app/routes/",
    "components/message-timeline",
    "components/chat-composer",
    "components/rail/session-shell.tsx",
  ]) {
    expect(sources, part).not.toContain(part);
  }
});
