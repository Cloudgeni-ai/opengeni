import { describe, expect, test } from "bun:test";
import {
  expandedRowChildren,
  groupScheduledRuns,
  mergeSessionForRail,
  parseScheduledRunsBranchKey,
  scheduledRunsBranchKey,
  scheduledRunsOf,
  scheduledTaskIdOf,
  visibleTreeRows,
  type SessionTreeNode,
} from "./sessions-group";
import type { Session } from "../types";

const run = (id: string, minutesAgo: number, scheduledRuns?: { count: number }) =>
  ({
    id,
    parentSessionId: null,
    status: "idle",
    metadata: { scheduledTaskId: "reviewer" },
    createdBy: { kind: "service", subjectId: "scheduler" },
    createdByContext: { scheduledTaskId: "reviewer" },
    createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    updatedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    ...(scheduledRuns ? { scheduledRuns } : {}),
  }) as unknown as Session;
const node = (session: Session): SessionTreeNode => ({
  session,
  children: [],
  hasActiveDescendant: false,
});

describe("server-folded automation rows", () => {
  test("the same run read again unfolded keeps the count its folded read gave", () => {
    const folded = run("run-1", 1, { count: 40 });
    const unfolded = run("run-1", 1);
    expect(scheduledRunsOf(mergeSessionForRail(folded, unfolded))).toEqual({ count: 40 });
    // A newer folded read replaces the count.
    expect(scheduledRunsOf(mergeSessionForRail(folded, run("run-1", 1, { count: 41 })))).toEqual({
      count: 41,
    });
    expect(scheduledRunsOf(mergeSessionForRail(unfolded, unfolded))).toBeNull();
  });

  test("older runs loaded for an expanded row fold under the newest run, which keeps its count", () => {
    const head = run("run-1", 1, { count: 3 });
    const [row, ...rest] = groupScheduledRuns([
      node(head),
      node(run("run-2", 5)),
      node(run("run-3", 9)),
    ]);
    expect(rest).toHaveLength(0);
    expect(row!.session).toBe(head);
    expect(row!.children.map((child) => child.session.id)).toEqual(["run-2", "run-3"]);
  });

  test("the row a folded read returned stays the umbrella when an older run was active later", () => {
    // Creation or name order: the server's row is not the most recently active run.
    const head = run("run-1", 9, { count: 3 });
    const [row, ...rest] = groupScheduledRuns([
      node(run("run-2", 1)),
      node(head),
      node(run("run-3", 5)),
    ]);
    expect(rest).toHaveLength(0);
    expect(row!.session).toBe(head);
    expect(row!.children.map((child) => child.session.id)).toEqual(["run-2", "run-3"]);
  });

  test("a runs branch key names its automation and nothing else", () => {
    expect(parseScheduledRunsBranchKey(scheduledRunsBranchKey("reviewer"))).toBe("reviewer");
    expect(parseScheduledRunsBranchKey("00000000-0000-4000-8000-000000000001")).toBeNull();
    expect(parseScheduledRunsBranchKey("site:00000000-0000-4000-8000-000000000001")).toBeNull();
    expect(parseScheduledRunsBranchKey(scheduledRunsBranchKey(""))).toBeNull();
  });

  test("a full Session is a run only when the scheduler started it for that automation", () => {
    const genuine = run("run-1", 1);
    expect(scheduledTaskIdOf(genuine)).toBe("reviewer");
    // Anyone can write the metadata key; only the server's rule groups a chat.
    const forged = (patch: Record<string, unknown>) => ({ ...genuine, ...patch }) as Session;
    expect(scheduledTaskIdOf(forged({ createdBy: { kind: "subject", subjectId: "user:a" } }))).toBe(
      null,
    );
    expect(scheduledTaskIdOf(forged({ createdByContext: {} }))).toBeNull();
    expect(
      scheduledTaskIdOf(forged({ createdByContext: { scheduledTaskId: "other" } })),
    ).toBeNull();
    expect(
      groupScheduledRuns([node(genuine), node(forged({ id: "chat", createdByContext: {} }))]),
    ).toHaveLength(2);
    // List entries carry the server's answer as is.
    expect(scheduledTaskIdOf({ ...genuine, scheduledTaskId: null } as Session)).toBeNull();
    // An unfolded read's entry names the metadata's automation; a person's chat is still no run.
    expect(
      scheduledTaskIdOf({
        ...genuine,
        createdBy: { kind: "subject", subjectId: "user:a" },
        scheduledTaskId: "reviewer",
      } as Session),
    ).toBeNull();
  });

  describe("an expanded automation row", () => {
    // Ten older runs, loaded out of start order (a browse sort reorders them),
    // plus a sub-session the newest run spawned.
    const spawned = node({
      ...run("worker", 0),
      metadata: {},
      createdByContext: {},
      parentSessionId: "head",
    } as Session);
    const olderRuns = Array.from({ length: 10 }, (_, index) =>
      node(run(`run-${index + 2}`, (index + 1) * 60)),
    );
    const head: SessionTreeNode = {
      ...node(run("head", 0, { count: 11 })),
      children: [olderRuns[3]!, spawned, ...olderRuns.filter((_, index) => index !== 3)],
    };
    const ids = (rows: readonly SessionTreeNode[]) => rows.map((row) => row.session.id);

    test("lists its spawned sessions, then the newest four runs by start", () => {
      const { spawned: own, runs, shownRuns } = expandedRowChildren(head, null, 4, null);
      expect(ids(own)).toEqual(["worker"]);
      expect(ids(runs)).toEqual(ids(olderRuns));
      expect(ids(shownRuns)).toEqual(["run-2", "run-3", "run-4", "run-5"]);
      // A run listed under its automation lists no runs of its own.
      expect(expandedRowChildren(head, "reviewer", 4, null).runs).toEqual([]);
    });

    test("keyboard order walks exactly the rows shown, and the open run is always shown", () => {
      const walk = (revealed: number, selected: string | null) =>
        ids(
          visibleTreeRows([head], new Set(["head"]), selected, new Map([["head", revealed]])).map(
            (row) => row.node,
          ),
        );
      expect(walk(4, null)).toEqual(["head", "worker", "run-2", "run-3", "run-4", "run-5"]);
      expect(walk(8, null)).toHaveLength(2 + 8);
      // The open chat is the eighth older run: the rows reach it.
      expect(walk(4, "run-9")).toEqual(["head", "worker", ...ids(olderRuns.slice(0, 8))]);
    });
  });
});
