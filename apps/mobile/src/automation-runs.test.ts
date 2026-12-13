import { expect, test } from "bun:test";
import type { ChatSession as Session } from "@opengeni/sdk";
import { RUNS_STEP, readRunsWindow, runsQuery, withRunsPage } from "./automation-runs";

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
