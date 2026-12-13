import { expect, test } from "bun:test";
import type { ChatSession as Session } from "@opengeni/sdk";
import { RUNS_STEP, runsQuery, withRunsPage } from "./automation-runs";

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
