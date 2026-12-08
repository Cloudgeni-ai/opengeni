import { describe, expect, mock, test } from "bun:test";
import { withActivityLivenessHeartbeat } from "../src/activities/activity-liveness";
import { createSessionStorageActivities } from "../src/activities/session-storage";
import type { ActivityServices } from "../src/activities/types";

function services(observability: { info: unknown; warn: unknown }) {
  return async () =>
    ({
      db: {} as never,
      objectStorage: null,
      observability: observability as never,
    }) as unknown as ActivityServices;
}

describe("session storage maintenance", () => {
  test("runs one bounded lossless compaction pass and reports row failures without content", async () => {
    const info = mock(() => undefined);
    const warn = mock(() => undefined);
    const compactLegacyContent = mock(
      async (
        _db: unknown,
        options: {
          maxRows?: number;
          onRowError?: (candidate: Record<string, string>, error: unknown) => void;
        },
      ) => {
        options.onRowError?.(
          {
            kind: "tool_catalog",
            attemptId: "33333333-3333-4333-8333-333333333333",
            accountId: "11111111-1111-4111-8111-111111111111",
            workspaceId: "22222222-2222-4222-8222-222222222222",
            sessionId: "44444444-4444-4444-8444-444444444444",
          },
          new Error("contains private content"),
        );
        return compactLegacyContent.mock.calls.length === 1
          ? { scanned: 3, compacted: 2, skipped: 0, failed: 1 }
          : { scanned: 1, compacted: 0, skipped: 1, failed: 0 };
      },
    );
    const activities = createSessionStorageActivities(services({ info, warn }), {
      compactionRowsPerPass: 7,
      compactLegacyContent: compactLegacyContent as never,
      collectContentGarbage: (async () => ({
        available: true,
        sessions: 0,
        deleted: 0,
        failed: 0,
      })) as never,
    });

    expect(await activities.maintainSessionStorage()).toEqual({
      contentCompaction: { scanned: 4, compacted: 2, skipped: 1, failed: 1 },
      contentCollection: { available: true, sessions: 0, deleted: 0, failed: 0 },
    });
    // It keeps compacting while a batch gains rows, then stops.
    expect(compactLegacyContent).toHaveBeenCalledTimes(2);
    expect(compactLegacyContent.mock.calls[0]?.[1]).toMatchObject({ maxRows: 7 });
    const attributes = warn.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(attributes).toMatchObject({ kind: "tool_catalog", errorName: "Error" });
    expect(JSON.stringify(attributes)).not.toContain("private content");
    expect(info).toHaveBeenCalledTimes(1);
  });

  test("then collects unreferenced content within the same deadline, reporting failures without content", async () => {
    const info = mock(() => undefined);
    const warn = mock(() => undefined);
    let clock = 1_000;
    const collectContentGarbage = mock(
      async (
        _db: unknown,
        options: {
          deadline: number;
          now: () => number;
          onSessionError?: (candidate: Record<string, string>, error: unknown) => void;
        },
      ) => {
        options.onSessionError?.(
          {
            accountId: "11111111-1111-4111-8111-111111111111",
            workspaceId: "22222222-2222-4222-8222-222222222222",
            sessionId: "44444444-4444-4444-8444-444444444444",
          },
          new Error("contains private content"),
        );
        return { available: true, sessions: 3, deleted: 120, failed: 1 };
      },
    );
    const activities = createSessionStorageActivities(services({ info, warn }), {
      compactLegacyContent: (async () => ({
        scanned: 0,
        compacted: 0,
        skipped: 0,
        failed: 0,
      })) as never,
      collectContentGarbage: collectContentGarbage as never,
      timeBudgetMs: 5_000,
      now: () => clock,
    });

    expect(await activities.maintainSessionStorage()).toEqual({
      contentCompaction: { scanned: 0, compacted: 0, skipped: 0, failed: 0 },
      contentCollection: { available: true, sessions: 3, deleted: 120, failed: 1 },
    });
    expect(collectContentGarbage).toHaveBeenCalledTimes(1);
    expect(collectContentGarbage.mock.calls[0]?.[1]).toMatchObject({ deadline: 6_000 });
    clock = 2_000;
    expect(collectContentGarbage.mock.calls[0]?.[1].now()).toBe(2_000);
    const attributes = warn.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(attributes).toMatchObject({ errorName: "Error" });
    expect(JSON.stringify(attributes)).not.toContain("private content");
    expect(info).toHaveBeenCalledWith(
      "session content collection pass finished",
      expect.objectContaining({ deleted: 120 }),
    );
  });

  test("heartbeats through a slow step with its progress, and stops when the pass returns", async () => {
    const beats: Record<string, unknown>[] = [];
    const heartbeat = mock((details: Record<string, unknown>) => {
      beats.push(details);
    });
    const activities = createSessionStorageActivities(
      services({ info: () => undefined, warn: () => undefined }),
      {
        compactLegacyContent: (async () => ({
          scanned: 2,
          compacted: 0,
          skipped: 0,
          failed: 0,
        })) as never,
        // One collection step that outlasts several beat intervals, like a
        // long purge; nothing in it reports progress itself.
        collectContentGarbage: (async () => {
          await Bun.sleep(60);
          return { available: true, sessions: 1, deleted: 5, failed: 0 };
        }) as never,
        liveness: { context: { heartbeat } as never, intervalMs: 10 },
      },
    );

    await activities.maintainSessionStorage();
    const beatsWhenDone = heartbeat.mock.calls.length;
    expect(beatsWhenDone).toBeGreaterThanOrEqual(4);
    expect(beats[0]).toEqual({
      phase: "compaction",
      scanned: 0,
      compacted: 0,
      skipped: 0,
      failed: 0,
    });
    expect(beats.at(-1)).toEqual({
      phase: "collection",
      scanned: 2,
      compacted: 0,
      skipped: 0,
      failed: 0,
    });
    await Bun.sleep(40);
    expect(heartbeat).toHaveBeenCalledTimes(beatsWhenDone);
  });

  test("a failing heartbeat never fails the work, and the work's own error still surfaces", async () => {
    const heartbeat = mock(() => {
      throw new Error("activity cancelled");
    });
    expect(
      await withActivityLivenessHeartbeat(
        () => ({}),
        async () => {
          await Bun.sleep(25);
          return "done";
        },
        { context: { heartbeat } as never, intervalMs: 5 },
      ),
    ).toBe("done");
    expect(heartbeat.mock.calls.length).toBeGreaterThan(1);
    await expect(
      withActivityLivenessHeartbeat(
        () => ({}),
        async () => {
          throw new Error("purge failed");
        },
        { context: { heartbeat } as never, intervalMs: 5 },
      ),
    ).rejects.toThrow("purge failed");
  });
});
