// Switching views in Console never blinks: no empty state before a view's
// data is known, the previous view stays while a filter loads, a fast first
// load shows no skeleton, and a revisit paints from the shared read cache.
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

const organizationId = "33333333-3333-4333-8333-333333333333";

type Workspace = { id: string; name: string; kind: "managed" | "team" };
type Pending = {
  kind: string;
  resolve: (workspaces: Workspace[]) => void;
};

const team: Workspace[] = [
  { id: "w-1", name: "Engineering demo", kind: "team" },
  { id: "w-2", name: "Halcyon Support", kind: "team" },
];

let pending: Pending[] = [];
/** Answer reads at once with these lists; null keeps each read waiting in `pending`. */
let instant: Record<string, Workspace[]> | null = null;
const client = {
  listConsoleWorkspaces: mock(
    (_organizationId: string, options: { kind?: string; range?: string }) =>
      new Promise((resolve) => {
        const kind = options.kind ?? "all";
        const reply = (workspaces: Workspace[]) =>
          resolve({ range: options.range ?? "30d", since: "", until: "", workspaces });
        if (instant) reply(instant[kind] ?? []);
        else pending.push({ kind, resolve: reply });
      }),
  ),
  listOrganizationApiKeys: mock(async () => []),
};

const {
  ConsoleContext,
  ConsoleLoadError,
  invalidateConsoleReads,
  useConsolePagedRead,
  useConsoleQuery,
  useConsoleRead,
} = await import("./console-shared");
const { ConsoleWorkspacesRoute } = await import("./workspaces");
const { RouterFrame } = await import("@/lib/list-search-test-router");
const { forgetListSearches } = await import("@opengeni/react/app/lib/list-search");
const { clearSharedQueries, retainSharedQueries } =
  await import("@opengeni/react/app/lib/shared-query");

let container: HTMLDivElement;
let root: Root | null = null;
/** Everything that was ever on screen since `watch()`, including transient renders. */
let seen: { skeleton: boolean; empty: string[]; rowsGone: boolean };
let observer: MutationObserver | null = null;
/** The empty state already on screen when `watch()` began, as it was then. */
let before = new Map<Element, string>();

function page() {
  return createElement(
    RouterFrame,
    { url: `/console/workspaces?org=${organizationId}` },
    createElement(
      ConsoleContext.Provider,
      {
        value: {
          client: client as never,
          organizationId,
          organizationLabel: "Kontali",
          search: { org: organizationId },
          appWorkspaceId: null,
          access: "full",
        },
      },
      createElement(ConsoleWorkspacesRoute),
    ),
  );
}

async function mount(node: ReactNode = page()) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  watch();
  await act(async () => root!.render(node));
}

async function unmount() {
  if (!root) return;
  const current = root;
  root = null;
  await act(async () => current.unmount());
  container.remove();
}

function inspect() {
  if (container.querySelector('[data-slot="skeleton"]')) seen.skeleton = true;
  for (const empty of container.querySelectorAll('[data-slot="empty-state"]')) {
    const text = empty.textContent ?? "";
    // Still the earlier view's own empty state, unchanged: not a new one.
    if (before.get(empty) === text) continue;
    seen.empty.push(text);
  }
}

function watch() {
  seen = { skeleton: false, empty: [], rowsGone: false };
  observer?.disconnect();
  before = new Map(
    [...container.querySelectorAll('[data-slot="empty-state"]')].map((empty) => [
      empty,
      empty.textContent ?? "",
    ]),
  );
  const hadRows = rowNames().length > 0;
  observer = new MutationObserver(() => {
    inspect();
    if (hadRows && rowNames().length === 0) seen.rowsGone = true;
  });
  observer.observe(container, { childList: true, subtree: true, attributes: true });
  inspect();
}

function rowNames(): string[] {
  return [...container.querySelectorAll("li, [role='row']")]
    .map((row) => row.textContent ?? "")
    .filter((text) => text.includes("Engineering demo") || text.includes("Halcyon Support"));
}

async function wait(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function answer(kind: string, workspaces: Workspace[]) {
  const read = pending.find((each) => each.kind === kind);
  if (!read) throw new Error(`no read waiting for ${kind}`);
  pending = pending.filter((each) => each !== read);
  await act(async () => {
    read.resolve(workspaces);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function choose(label: string) {
  const option = [...container.querySelectorAll<HTMLElement>("[role='radio'], button")].find(
    (each) => each.textContent?.trim() === label,
  );
  if (!option) throw new Error(`no ${label} option`);
  await act(async () => option.click());
}

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

beforeEach(async () => {
  await unmount();
  observer?.disconnect();
  document.body.innerHTML = "";
  pending = [];
  instant = null;
  client.listConsoleWorkspaces.mockClear();
  clearSharedQueries(client);
  forgetListSearches();
});

describe("Console view switches", () => {
  test("a first load shows no empty state, and a skeleton only once it is slow", async () => {
    await mount();
    expect(seen.empty).toEqual([]);
    expect(seen.skeleton).toBe(false);
    await wait(400);
    expect(seen.empty).toEqual([]);
    expect(container.querySelector('[data-slot="skeleton"]')).not.toBeNull();
    await answer("all", team);
    expect(rowNames()).toHaveLength(2);
    expect(container.querySelector('[data-slot="skeleton"]')).toBeNull();
    expect(seen.empty).toEqual([]);
  });

  test("a fast first load never shows a skeleton", async () => {
    await mount();
    await wait(50);
    await answer("all", team);
    await wait(400);
    expect(rowNames()).toHaveLength(2);
    expect(seen.skeleton).toBe(false);
    expect(seen.empty).toEqual([]);
  });

  test("switching the kind keeps the previous list until the new one arrives", async () => {
    await mount();
    await answer("all", team);
    watch();
    await choose("Managed by product");
    await wait(50);
    // The old rows stay in place, marked busy; no skeleton, no empty state.
    expect(rowNames()).toHaveLength(2);
    expect(container.querySelector("[data-stale]")).not.toBeNull();
    expect(seen.rowsGone).toBe(false);
    expect(seen.skeleton).toBe(false);
    expect(seen.empty).toEqual([]);
    await answer("managed", []);
    // Only now is the managed view known to be empty.
    expect(container.textContent).toContain("No workspaces here");
    expect(container.querySelector("[data-stale]")).toBeNull();
  });

  test("from an empty view, the next view never flashes that empty state or a skeleton", async () => {
    await mount();
    await answer("all", team);
    await choose("Managed by product");
    await answer("managed", []);
    expect(container.textContent).toContain("No workspaces here");
    watch();
    await choose("All");
    await wait(50);
    await answer("all", team);
    await wait(400);
    expect(rowNames()).toHaveLength(2);
    // The bug report: "No workspaces here" under All before the list appeared.
    expect(seen.empty).toEqual([]);
    expect(seen.skeleton).toBe(false);
  });

  test("a revisit paints from the cache at once and makes no extra request", async () => {
    const release = retainSharedQueries(client);
    try {
      await mount();
      await answer("all", team);
      await unmount();
      const reads = client.listConsoleWorkspaces.mock.calls.length;
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
      watch();
      await act(async () => root!.render(page()));
      // The first frame already has the rows.
      expect(rowNames()).toHaveLength(2);
      expect(seen.skeleton).toBe(false);
      expect(seen.empty).toEqual([]);
      expect(client.listConsoleWorkspaces.mock.calls.length).toBe(reads);
    } finally {
      release();
    }
  });

  test("a cached view switches back instantly", async () => {
    instant = { all: team, managed: [] };
    await mount();
    await wait(10);
    await choose("Managed by product");
    await wait(10);
    expect(container.textContent).toContain("No workspaces here");
    watch();
    await choose("All");
    // Painted from the cache in the same commit as the click.
    expect(rowNames()).toHaveLength(2);
    expect(seen.empty).toEqual([]);
    expect(seen.skeleton).toBe(false);
  });

  test("an uncached read reports loading in the very render its inputs change", async () => {
    const renders: { input: string; loading: boolean; data: string | null; stale: boolean }[] = [];
    function Reader({ input }: { input: string }) {
      const query = useConsoleQuery(async () => `data for ${input}`, [input]);
      renders.push({ input, loading: query.loading, data: query.data, stale: query.stale });
      return null;
    }
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(createElement(Reader, { input: "a" })));
    await wait(0);
    renders.length = 0;
    await act(async () => root!.render(createElement(Reader, { input: "b" })));
    // Never "loaded" with the other input's data.
    expect(renders[0]).toEqual({ input: "b", loading: true, data: "data for a", stale: true });
    await wait(0);
    expect(renders.at(-1)).toEqual({
      input: "b",
      loading: false,
      data: "data for b",
      stale: false,
    });
  });
});

describe("Console reads keep what is right to keep", () => {
  const readClient = {};
  function provide(child: ReactNode, org = organizationId) {
    return createElement(
      ConsoleContext.Provider,
      {
        value: {
          client: readClient as never,
          organizationId: org,
          organizationLabel: "Kontali",
          search: { org },
          appWorkspaceId: null,
          access: "full",
        },
      },
      child,
    );
  }
  async function render(child: ReactNode, org = organizationId) {
    if (!root) {
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
    }
    await act(async () => root!.render(provide(child, org)));
    await wait(0);
  }

  test("pages loaded with Load more survive a quiet recheck of the first page", async () => {
    clearSharedQueries(readClient);
    let firstReads = 0;
    let latest: { items: string[]; loadMore: () => Promise<void> } | null = null;
    function List() {
      const paged = useConsolePagedRead(
        "paged",
        [],
        async (cursor) => {
          if (cursor === null) {
            firstReads += 1;
            return { rows: ["a", "b"], next: "c1" };
          }
          return { rows: ["c", "d"], next: null };
        },
        { items: (response) => response.rows, next: (response) => response.next },
      );
      latest = { items: paged.items, loadMore: paged.loadMore };
      return null;
    }
    await render(createElement(List));
    expect(latest!.items).toEqual(["a", "b"]);
    await act(async () => latest!.loadMore());
    expect(latest!.items).toEqual(["a", "b", "c", "d"]);
    // A quiet recheck (a tab return or another page's change) rereads page one.
    await act(async () => invalidateConsoleReads(readClient, organizationId, "paged"));
    await wait(0);
    expect(firstReads).toBe(2);
    expect(latest!.items).toEqual(["a", "b", "c", "d"]);
  });

  test("an access refusal never shows the previous view's data", async () => {
    clearSharedQueries(readClient);
    let latest: { data: string | null; error: unknown } | null = null;
    function Panel({ view }: { view: string }) {
      const read = useConsoleRead("refusal", [view], async () => {
        if (view === "denied") throw Object.assign(new Error("Forbidden"), { status: 403 });
        return `rows for ${view}`;
      });
      latest = { data: read.data, error: read.error };
      return null;
    }
    await render(createElement(Panel, { view: "open" }));
    expect(latest!.data).toBe("rows for open");
    await render(createElement(Panel, { view: "denied" }));
    await wait(0);
    expect(latest!.error).not.toBeNull();
    expect(latest!.data).toBeNull();
  });

  test("a failed quiet recheck keeps this view's own rows", async () => {
    clearSharedQueries(readClient);
    let reads = 0;
    let latest: { data: string | null; error: unknown } | null = null;
    function Panel() {
      const read = useConsoleRead("blip", [], async () => {
        reads += 1;
        if (reads > 1) throw new Error("network blip");
        return "rows";
      });
      latest = { data: read.data, error: read.error };
      return null;
    }
    await render(createElement(Panel));
    expect(latest!.data).toBe("rows");
    await act(async () => invalidateConsoleReads(readClient, organizationId, "blip"));
    await wait(0);
    expect(reads).toBe(2);
    expect(latest!.data).toBe("rows");
    expect(latest!.error).toBeNull();
  });

  test("switching organization never keeps the previous organization's loaded pages", async () => {
    clearSharedQueries(readClient);
    const otherOrg = "44444444-4444-4444-8444-444444444444";
    let latest: { items: string[]; loadMore: () => Promise<void> } | null = null;
    function List({ org }: { org: string }) {
      const tag = org === organizationId ? "A" : "B";
      const paged = useConsolePagedRead(
        "org-paged",
        [],
        async (cursor) =>
          cursor === null
            ? { rows: [`${tag}-1`], next: `${tag}-c` }
            : { rows: [`${tag}-2`], next: null },
        { items: (response) => response.rows, next: (response) => response.next },
      );
      latest = { items: paged.items, loadMore: paged.loadMore };
      return null;
    }
    await render(createElement(List, { org: organizationId }));
    await act(async () => latest!.loadMore());
    expect(latest!.items).toEqual(["A-1", "A-2"]);
    await render(createElement(List, { org: otherOrg }), otherOrg);
    await wait(0);
    expect(latest!.items).toEqual(["B-1"]);
  });

  test("after an access refusal, an earlier view's data never stands in again", async () => {
    clearSharedQueries(readClient);
    const answers: Record<string, () => Promise<string>> = {
      open: async () => "rows for open",
      denied: async () => {
        throw Object.assign(new Error("Forbidden"), { status: 403 });
      },
      later: () => new Promise(() => {}),
    };
    let latest: { data: string | null; stale: boolean } | null = null;
    function Panel({ view }: { view: string }) {
      const read = useConsoleRead("refused-then", [view], () => answers[view]!());
      latest = { data: read.data, stale: read.stale };
      return null;
    }
    await render(createElement(Panel, { view: "open" }));
    await render(createElement(Panel, { view: "denied" }));
    await wait(0);
    await render(createElement(Panel, { view: "later" }));
    expect(latest!.data).toBeNull();
    expect(latest!.stale).toBe(false);
  });

  test("an access refusal forgets loaded pages, so a later recheck never brings them back", async () => {
    clearSharedQueries(readClient);
    let phase: "open" | "denied" | "reopened" = "open";
    let latest: { items: string[]; loadMore: () => Promise<void> } | null = null;
    function List() {
      const paged = useConsolePagedRead(
        "refused-pages",
        [],
        async (cursor) => {
          if (phase === "denied") throw Object.assign(new Error("Forbidden"), { status: 403 });
          if (phase === "reopened") return { rows: ["z"], next: null };
          return cursor === null
            ? { rows: ["a", "b"], next: "c1" }
            : { rows: ["c", "d"], next: null };
        },
        { items: (response) => response.rows, next: (response) => response.next },
      );
      latest = { items: paged.items, loadMore: paged.loadMore };
      return null;
    }
    await render(createElement(List));
    await act(async () => latest!.loadMore());
    expect(latest!.items).toEqual(["a", "b", "c", "d"]);
    phase = "denied";
    await act(async () => invalidateConsoleReads(readClient, organizationId, "refused-pages"));
    await wait(0);
    expect(latest!.items).toEqual([]);
    phase = "reopened";
    await act(async () => invalidateConsoleReads(readClient, organizationId, "refused-pages"));
    await wait(0);
    expect(latest!.items).toEqual(["z"]);
  });

  test("an access refusal drops a Load more still loading, so it never returns with access", async () => {
    clearSharedQueries(readClient);
    let phase: "open" | "denied" | "reopened" = "open";
    let releaseMore: (() => void) | null = null;
    let latest: { items: string[]; loadMore: () => Promise<void> } | null = null;
    function List() {
      const paged = useConsolePagedRead(
        "refused-in-flight",
        [],
        async (cursor) => {
          if (phase === "denied") throw Object.assign(new Error("Unauthorized"), { status: 401 });
          if (phase === "reopened") return { rows: ["z"], next: null };
          if (cursor === null) return { rows: ["a", "b"], next: "c1" };
          await new Promise<void>((resolve) => (releaseMore = resolve));
          return { rows: ["c", "d"], next: null };
        },
        { items: (response) => response.rows, next: (response) => response.next },
      );
      latest = { items: paged.items, loadMore: paged.loadMore };
      return null;
    }
    await render(createElement(List));
    let more: Promise<void> | null = null;
    await act(async () => {
      more = latest!.loadMore();
    });
    phase = "denied";
    await act(async () => invalidateConsoleReads(readClient, organizationId, "refused-in-flight"));
    await wait(0);
    phase = "reopened";
    await act(async () => invalidateConsoleReads(readClient, organizationId, "refused-in-flight"));
    await wait(0);
    await act(async () => {
      releaseMore!();
      await more;
    });
    await wait(0);
    expect(latest!.items).toEqual(["z"]);
  });

  test("Try again answers the click until a failed list is read again", async () => {
    clearSharedQueries(readClient);
    let reads = 0;
    let fail: (() => void) | null = null;
    function List() {
      const paged = useConsolePagedRead(
        "failing",
        [],
        async () => {
          reads += 1;
          if (reads > 1) await new Promise<void>((resolve) => (fail = resolve));
          throw new Error("synthetic failure");
        },
        { items: () => [] as string[], next: () => null },
      );
      return paged.first.error
        ? createElement(ConsoleLoadError, { error: paged.first.error, onRetry: paged.first.reload })
        : null;
    }
    await render(createElement(List));
    const button = () =>
      [...document.querySelectorAll("button")].find((each) =>
        /^Try(ing)? again/.test(each.textContent ?? ""),
      )!;
    expect(button().textContent).toBe("Try again");
    await act(async () => button().click());
    await wait(450);
    expect(reads).toBe(2);
    expect(button().textContent).toBe("Trying again…");
    await act(async () => fail!());
    await wait(0);
    expect(button().textContent).toBe("Try again");
  });
});
