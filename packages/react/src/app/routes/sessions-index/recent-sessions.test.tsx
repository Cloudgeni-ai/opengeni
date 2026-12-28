import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { SessionListPageOptions } from "@opengeni/sdk";
import { act, type AnchorHTMLAttributes } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Session } from "../../types";

const workspaceId = "ws";
mock.module("../../lib/navigation", () => ({
  Link: ({
    params,
    to: _to,
    ...props
  }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string; params: { sessionId: string } }) => (
    <a {...props} href={`#${params.sessionId}`} />
  ),
}));
mock.module("../../app-context", () => ({
  useAppContext: () => ({ client, accessContext: { subjectId } }),
}));

type Query = SessionListPageOptions & { signal?: AbortSignal };
const START = Date.parse("2026-12-28T08:00:00Z");
const EVERY_FIVE_MINUTES = 5 * 60_000;

function chat(id: string, minutes: number, extra: Partial<Session> = {}): Session {
  const at = new Date(START + minutes * 60_000).toISOString();
  return {
    id,
    workspaceId: "ws",
    parentSessionId: null,
    title: id,
    titleSource: "user",
    status: "idle",
    createdAt: at,
    updatedAt: at,
    pinned: false,
    pinnedAt: null,
    effectiveControl: { state: "active" },
    inputWait: null,
    resources: [],
    metadata: {},
    initialMessage: "",
    model: "codex/gpt-6-luna",
    ...extra,
  } as unknown as Session;
}
const run = (index: number, extra: Partial<Session> = {}) =>
  chat(`run-${index}`, (index * EVERY_FIVE_MINUTES) / 60_000, {
    title: "Inbox triage",
    scheduledTaskId: "task",
    createdBy: { kind: "service", subjectId: "scheduler" },
    ...extra,
  } as Partial<Session>);

/** Lists the way the server does: a folded page counts rows, not runs. */
let runs: Session[] = [];
let chats: Session[] = [];
let groups = true;
let failRuns = false;
let queries: Query[] = [];
let subjectId = "person";
const client = {
  getWorkspaceModelCatalog: async () => ({ models: [] }),
  listSessionPage: async (_workspaceId: string, query: Query) => {
    queries.push(query);
    const newest = (rows: Session[]) =>
      [...rows].sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
    let rows: Session[];
    if (query.scheduledTaskId) {
      if (failRuns) throw new Error("Connection lost");
      const from = Number(query.cursor ?? 0);
      const to = from + query.limit!;
      return {
        pinned: [],
        sessions: newest(runs).slice(from, to),
        nextCursor: to < runs.length ? String(to) : null,
      };
    } else if (groups && query.scheduledRuns === "group" && runs.length > 0) {
      const head = newest(runs)[0]!;
      rows = newest([...chats, { ...head, scheduledRuns: { count: runs.length } } as Session]);
    } else {
      rows = newest([...chats, ...runs]);
    }
    return { pinned: [], sessions: rows.slice(0, query.limit), nextCursor: null };
  },
};

let modules: {
  RecentSessions: typeof import("./recent-sessions").RecentSessions;
  OpenGeniContext: typeof import("../../../session-context").OpenGeniContext;
  recordChatVisit: typeof import("../../lib/actions/chat-directory").recordChatVisit;
};
let ownsDom = false;
let container: HTMLElement;
let root: Root;
beforeAll(async () => {
  ownsDom = !GlobalRegistrator.isRegistered;
  if (ownsDom) GlobalRegistrator.register({ url: "https://example.test" });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  modules = {
    ...(await import("./recent-sessions")),
    ...(await import("../../../session-context")),
    ...(await import("../../lib/actions/chat-directory")),
  };
});
afterAll(async () => {
  if (ownsDom) await GlobalRegistrator.unregister();
});
beforeEach(() => {
  runs = Array.from({ length: 30 }, (_, index) => run(index));
  chats = Array.from({ length: 5 }, (_, index) => chat(`chat-${index}`, index));
  groups = true;
  failRuns = false;
  queries = [];
  subjectId = `person-${crypto.randomUUID()}`;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
let hint = 0;
const nextContext = () =>
  ({
    client,
    workspaceId,
    workspaceSessionListEvent: {
      workspaceId,
      available: true,
      sessionIds: null,
      sequence: ++hint,
    },
  }) as never;
/** Renders Home's list; again, it is told that chats changed, as by the live stream. */
async function show() {
  const { OpenGeniContext, RecentSessions } = modules;
  const context = nextContext();
  await act(async () =>
    root.render(
      <OpenGeniContext.Provider value={context}>
        <RecentSessions workspaceId={workspaceId} />
      </OpenGeniContext.Provider>,
    ),
  );
  await flush();
}
const rowLinks = () =>
  [...container.querySelectorAll("li > a, li > div > a")].map((link) => link.getAttribute("href"));
const olderRuns = () =>
  [...container.querySelectorAll('[role="list"] a')].map((link) => link.getAttribute("href"));
const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (node) => (node.getAttribute("aria-label") ?? node.textContent) === name,
  );
const click = async (name: string) => {
  expect(button(name)).toBeDefined();
  await act(async () => button(name)!.click());
  await flush();
};

test("an automation that runs every five minutes is one row among the person's chats", async () => {
  await show();
  expect(rowLinks()).toEqual(["#run-29", "#chat-4", "#chat-3", "#chat-2", "#chat-1", "#chat-0"]);
  expect(container.textContent).toContain("30\u00a0runs");
  // One read fills the list; the runs are read only when asked for.
  expect(queries.every((query) => query.scheduledRuns === "group" && !query.scheduledTaskId)).toBe(
    true,
  );
});

test("a server that doesn't group runs gives one row with a count that says it is partial", async () => {
  groups = false;
  await show();
  expect(rowLinks()).toEqual(["#run-29"]);
  expect(container.textContent).toContain("12+ runs");
});

test("a single run looks like any chat", async () => {
  runs = [run(0, { updatedAt: new Date(START + 60 * 60_000).toISOString() })];
  await show();
  expect(rowLinks()[0]).toBe("#run-0");
  expect(container.textContent).not.toContain("1\u00a0run");
  expect(container.querySelector("button")).toBeNull();
});

test("every older run opens from the row, a few at a time", async () => {
  await show();
  expect(button("Runs of Inbox triage")!.getAttribute("aria-expanded")).toBe("false");
  await click("Runs of Inbox triage");
  expect(button("Runs of Inbox triage")!.getAttribute("aria-expanded")).toBe("true");
  expect(olderRuns()).toEqual(["#run-28", "#run-27", "#run-26", "#run-25"]);
  for (let shown = 4; shown < 28; shown += 4) await click("Show 4 more runs of Inbox triage");
  expect(olderRuns()).toHaveLength(28);
  await click("Show 1 more runs of Inbox triage");
  expect(olderRuns()).toHaveLength(29);
  expect(olderRuns().at(-1)).toBe("#run-0");
  expect(container.textContent).not.toContain("Show ");
  await click("Runs of Inbox triage");
  expect(olderRuns()).toEqual([]);
});

test("a new run takes the row and keeps it open, with the last one below it", async () => {
  await show();
  await click("Runs of Inbox triage");
  runs = [...runs, run(30, { status: "running" })];
  await show();
  await flush();
  expect(rowLinks()[0]).toBe("#run-30");
  expect(container.textContent).toContain("31\u00a0runs");
  expect(olderRuns()).toEqual(["#run-29", "#run-28", "#run-27", "#run-26", "#run-25"]);
});

test("a failed read says so, and Retry reads again", async () => {
  failRuns = true;
  await show();
  await click("Runs of Inbox triage");
  expect(olderRuns()).toEqual([]);
  failRuns = false;
  await click("Retry runs of Inbox triage");
  expect(olderRuns()).toHaveLength(4);
});

test("a run that waits for the person says so on the row, and an older one below it", async () => {
  runs = runs.map((session, index) =>
    index >= 28 ? { ...session, status: "requires_action" } : session,
  );
  await show();
  expect(container.querySelector("li")!.textContent).toContain("1 needs you");
  await click("Runs of Inbox triage");
  // The row now counts both; the older run carries its own mark.
  expect(container.querySelector("li")!.textContent).toContain("2 need you");
  expect(container.querySelector('[role="list"] a')!.textContent).toContain("1 needs you");
});

test("opening several runs leaves one row, not one per run", async () => {
  for (const index of [3, 9, 29]) modules.recordChatVisit(subjectId, runs[index]!);
  modules.recordChatVisit(subjectId, chats[0]!);
  await show();
  expect(rowLinks()).toEqual(["#chat-0", "#run-29", "#chat-4", "#chat-3", "#chat-2", "#chat-1"]);
});

test("runs that started since are read into the list, open or closed", async () => {
  await show();
  await click("Runs of Inbox triage");
  runs = [...runs, run(30), run(31)];
  await show();
  await flush();
  expect(olderRuns().slice(0, 2)).toEqual(["#run-30", "#run-29"]);
  await click("Runs of Inbox triage");
  runs = [...runs, run(32), run(33)];
  await show();
  await click("Runs of Inbox triage");
  await flush();
  expect(olderRuns().slice(0, 2)).toEqual(["#run-32", "#run-31"]);
});

test("a pinned run is left out of its automation's older runs", async () => {
  runs = runs.map((session, index) => (index === 28 ? { ...session, pinned: true } : session));
  await show();
  await click("Runs of Inbox triage");
  expect(olderRuns().slice(0, 2)).toEqual(["#run-27", "#run-26"]);
});

test("more runs than one page are all reached, each once", async () => {
  runs = Array.from({ length: 120 }, (_, index) => run(index));
  await show();
  await click("Runs of Inbox triage");
  for (let step = 0; step < 60 && olderRuns().length < 119; step += 1) {
    const more = [...container.querySelectorAll("button")].find(
      (node) => node.textContent!.startsWith("Show ") && !node.textContent!.includes("less"),
    );
    if (!more) break;
    await act(async () => more.click());
    await flush();
  }
  expect(olderRuns()).toEqual(Array.from({ length: 119 }, (_, index) => `#run-${118 - index}`));
});

test("opened runs of an automation the list doesn't hold keep their own rows", async () => {
  for (const index of [3, 9]) modules.recordChatVisit(subjectId, runs[index]!);
  runs = [];
  await show();
  expect(rowLinks().slice(0, 2)).toEqual(["#run-9", "#run-3"]);
});
