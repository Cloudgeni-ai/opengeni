import { expect, test } from "bun:test";
import type { ChatSession as Session } from "@opengeni/sdk";
import {
  RUNS_STEP,
  readMoreRuns,
  readRunsWindow,
  runsQuery,
  withRunsPage,
} from "./automation-runs";

const run = (id: string, updatedAt: string, task = "nightly", patch: Partial<Session> = {}) =>
  ({
    id,
    title: id,
    updatedAt,
    createdBy: { kind: "service", subjectId: "scheduler" },
    createdByContext: { scheduledTaskId: task },
    metadata: { scheduledTaskId: task },
    ...patch,
  }) as unknown as Session;

test("an automation's runs read every top-level run, pins only with the first page", () => {
  expect(runsQuery("nightly", undefined)).toEqual({
    scheduledTaskId: "nightly",
    parentSessionId: null,
    limit: RUNS_STEP,
  });
  expect(runsQuery("nightly", "next")).toEqual({
    scheduledTaskId: "nightly",
    parentSessionId: null,
    limit: RUNS_STEP,
    cursor: "next",
    includePinned: false,
  });
});

test("runs list newest first, each once, with the automation's own pins among them", () => {
  const shown = [run("r3", "2026-12-10T00:00:00Z"), run("r2", "2026-12-09T00:00:00Z")];
  const next = withRunsPage(
    shown,
    {
      sessions: [run("r2", "2026-12-11T00:00:00Z"), run("r1", "2026-12-08T00:00:00Z")],
      pinned: [
        run("pinned-run", "2026-12-09T12:00:00Z"),
        // Pins of other automations, or chats that only name this one, stay out.
        run("other", "2026-12-12T00:00:00Z", "weekly"),
        run("forged", "2026-12-12T00:00:00Z", "nightly", {
          createdBy: { kind: "user", subjectId: "u1" },
        } as Partial<Session>),
      ],
    },
    "nightly",
  );
  expect(next.map((session) => [session.id, session.updatedAt])).toEqual([
    ["r2", "2026-12-11T00:00:00Z"],
    ["r3", "2026-12-10T00:00:00Z"],
    ["pinned-run", "2026-12-09T12:00:00Z"],
    ["r1", "2026-12-08T00:00:00Z"],
  ]);
});

test("a refresh rereads every run the page shows, past one 500-run page, then continues after them", async () => {
  const all = Array.from({ length: 600 }, (_, index) =>
    run(`r${index}`, new Date(Date.UTC(2026, 11, 13) - index * 60_000).toISOString()),
  );
  const reads: Array<Record<string, unknown>> = [];
  const list = async (options: Record<string, unknown>) => {
    reads.push(options);
    const from = options.cursor ? Number(options.cursor) : 0;
    const to = from + (options.limit as number);
    return {
      sessions: all.slice(from, to),
      pinned: options.cursor ? [] : [run("pin", "2026-12-01T00:00:00Z")],
      nextCursor: to < all.length ? String(to) : null,
    };
  };
  const window = await readRunsWindow(list, "nightly", 530);
  expect(window.sessions).toHaveLength(530);
  expect(window.pinned.map((pin) => pin.id)).toEqual(["pin"]);
  expect(window.nextCursor).toBe("530");
  expect(reads.map((read) => [read.limit, read.cursor, read.includePinned])).toEqual([
    [500, undefined, undefined],
    [30, "500", false],
  ]);
  // Nothing shown yet still reads a page; a short automation ends with no cursor.
  expect((await readRunsWindow(list, "nightly", 0)).sessions).toHaveLength(RUNS_STEP);
  const short = await readRunsWindow(
    async () => ({ sessions: all.slice(0, 3), nextCursor: null }),
    "nightly",
    40,
  );
  expect([short.sessions.length, short.nextCursor]).toEqual([3, null]);
});

test("a run that moved above the cursor is reached when Show more ends the history", async () => {
  // Runs by activity; the cursor is the last run read.
  let order = Array.from({ length: 30 }, (_, index) => `r${index + 1}`);
  let fail = false;
  const list = async (options: Record<string, unknown>) => {
    if (fail && !options.cursor) throw new Error("offline");
    const from = options.cursor ? order.indexOf(options.cursor as string) + 1 : 0;
    const ids = order.slice(from, from + (options.limit as number));
    const end = from + ids.length;
    return {
      sessions: ids.map((id) => run(id, "2026-12-10T00:00:00Z")),
      nextCursor: end < order.length ? ids.at(-1)! : null,
    };
  };
  // The first page read r1..r25; then r28, never listed, gets new activity.
  order = ["r28", ...order.filter((id) => id !== "r28")];
  const more = await readMoreRuns(list, "nightly", "r25", 25);
  // The continuation ends without r28, so the newest 29 are read again:
  // r28 is among them and r30 is left for Show more.
  expect(more.kind).toBe("window");
  if (more.kind !== "window") return;
  expect(more.window.sessions.map((session) => session.id)).toContain("r28");
  expect([more.read, more.window.nextCursor]).toEqual([29, "r29"]);
  // A continuation that doesn't end is just the next page.
  const page = await readMoreRuns(list, "nightly", "r1", 2);
  expect([page.kind, page.read]).toEqual(["page", 27]);
  // When the reread fails, the page still applies and Retry reads the end again.
  fail = true;
  const failed = await readMoreRuns(list, "nightly", "r25", 25);
  expect([failed.kind, failed.read]).toEqual(["recheckFailed", 29]);
});
