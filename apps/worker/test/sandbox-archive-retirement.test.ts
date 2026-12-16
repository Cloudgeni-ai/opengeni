import { describe, expect, test } from "bun:test";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import type { Database, SandboxArchiveObservation } from "@opengeni/db";
import type { ListedObject, ObjectStorage } from "@opengeni/storage";
import {
  newSandboxArchiveRetirementCursor,
  retireSandboxArchives,
  sandboxArchiveRetirementMayHaveWork,
  SANDBOX_ARCHIVE_PREFIX,
  SANDBOX_ARCHIVE_RETIREMENT_CYCLE_MS,
  type SandboxArchiveRetirementDeps,
  type SandboxArchiveRetirementSettings,
} from "../src/sandbox-archive-retirement";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 16, 12);
const db = {} as Database;

const account = crypto.randomUUID();
const workspace = crypto.randomUUID();
const hex = (length: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(length / 2)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

function key(group = crypto.randomUUID()): string {
  return `${SANDBOX_ARCHIVE_PREFIX}${account}/${workspace}/${group}/wa1:${String(NOW).padStart(13, "0")}:${hex(64)}.${crypto.randomUUID()}.tar`;
}

function object(objectKey: string, ageMs = 2 * DAY): ListedObject {
  return { key: objectKey, bytes: 100, lastModified: new Date(NOW - ageMs) };
}

function settings(
  mode: SandboxArchiveRetirementSettings["sandboxArchiveRetirement"],
): SandboxArchiveRetirementSettings {
  return {
    sandboxArchiveRetirement: mode,
    sandboxArchiveRetirementMinAgeMs: DAY,
    sandboxArchiveRetirementQuarantineMs: 7 * DAY,
  };
}

function emptyObservation(listed: number): SandboxArchiveObservation {
  return {
    listed,
    ignored: 0,
    tooYoung: 0,
    referenced: 0,
    busy: 0,
    quarantined: listed,
    refreshed: 0,
    released: 0,
    referencedWhileDeleting: 0,
  };
}

/** A bucket whose listing pages hold `pageSize` keys each. */
function fakeStorage(objects: ListedObject[], options: { failDelete?: Set<string> } = {}) {
  const calls = { list: [] as Array<string | undefined>, deleted: [] as string[] };
  const storage = {
    async listObjects(args: { prefix: string; continuationToken?: string; pageSize?: number }) {
      expect(args.prefix).toBe(SANDBOX_ARCHIVE_PREFIX);
      calls.list.push(args.continuationToken);
      const start = Number(args.continuationToken ?? 0);
      const size = 2;
      const next = start + size;
      return {
        objects: objects.slice(start, next),
        ...(next < objects.length ? { nextContinuationToken: String(next) } : {}),
      };
    },
    async deleteObject(objectKey: string) {
      if (options.failDelete?.has(objectKey)) throw new Error("store unavailable");
      calls.deleted.push(objectKey);
    },
  } as unknown as ObjectStorage;
  return { storage, calls };
}

function fakeDeps(
  overrides: Partial<SandboxArchiveRetirementDeps> & { claimable?: string[] } = {},
) {
  const calls = {
    observed: [] as string[][],
    claims: 0,
    settled: [] as Array<{ objectKey: string; deleted: boolean; retryAfterMs: number }>,
    pruned: 0,
  };
  let clock = NOW;
  const claimable = [...(overrides.claimable ?? [])];
  const deps: Partial<SandboxArchiveRetirementDeps> = {
    available: async () => true,
    observe: async (_db, input) => {
      calls.observed.push(input.objects.map((entry) => entry.key));
      return emptyObservation(input.objects.length);
    },
    listDue: async () => (claimable.length ? [{ accountId: account, workspaceId: workspace }] : []),
    claim: async () => {
      calls.claims += 1;
      return claimable
        .splice(0)
        .map((objectKey) => ({ objectKey, bytes: 100, deleteAttempts: 2 }));
    },
    settle: async (_db, input) => {
      calls.settled.push({
        objectKey: input.objectKey,
        deleted: input.deleted,
        retryAfterMs: input.retryAfterMs,
      });
      return true;
    },
    prune: async () => {
      calls.pruned += 1;
      return 0;
    },
    summarize: async () => ({
      states: { quarantined: { objects: 3, bytes: 300 } },
      deletableNow: { objects: 1, bytes: 100 },
      byAge: [],
      topGroups: [],
    }),
    now: () => clock,
    ...overrides,
  };
  return {
    deps,
    calls,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

function observability() {
  return createObservability(testSettings(), { component: "worker" });
}

describe("sandbox archive retirement sweep", () => {
  test("off lists nothing and deletes nothing", async () => {
    const { storage, calls } = fakeStorage([object(key())]);
    const fake = fakeDeps({ claimable: [key()] });
    const result = await retireSandboxArchives(
      {
        db,
        settings: settings("off"),
        observability: observability(),
        objectStorage: storage,
        cursor: newSandboxArchiveRetirementCursor(),
      },
      fake.deps,
    );
    expect(result.status).toBe("off");
    expect(calls.list).toEqual([]);
    expect(calls.deleted).toEqual([]);
    expect(fake.calls.observed).toEqual([]);
    expect(sandboxArchiveRetirementMayHaveWork(settings("off"))).toBe(false);
  });

  test("preview records every page and never claims or deletes", async () => {
    const keys = [key(), key(), key()];
    const { storage, calls } = fakeStorage(keys.map((entry) => object(entry)));
    const fake = fakeDeps({ claimable: [keys[0]!] });
    const metrics = observability();
    const result = await retireSandboxArchives(
      {
        db,
        settings: settings("preview"),
        observability: metrics,
        objectStorage: storage,
        cursor: newSandboxArchiveRetirementCursor(),
      },
      fake.deps,
    );
    expect(result).toMatchObject({ status: "ran", pages: 2, cycleCompleted: true, claimed: 0 });
    expect(fake.calls.observed.flat()).toEqual(keys);
    expect(fake.calls.claims).toBe(0);
    expect(calls.deleted).toEqual([]);
    const text = await metrics.prometheusMetrics();
    expect(text).toMatch(
      /opengeni_sandbox_archive_retirement_operations_total\{[^}]*outcome="quarantined"[^}]*\} 3/,
    );
    expect(text).toMatch(/opengeni_sandbox_archive_retirement_deletable_bytes\{?[^}\n]*\}? 100/);
  });

  test("non-canonical and too-young objects never reach the database", async () => {
    const old = key();
    const { storage } = fakeStorage([
      object(`${SANDBOX_ARCHIVE_PREFIX}not-an-archive.tar`),
      object(key(), HOUR),
      object(old),
    ]);
    const fake = fakeDeps();
    const result = await retireSandboxArchives(
      {
        db,
        settings: settings("preview"),
        observability: observability(),
        objectStorage: storage,
        cursor: newSandboxArchiveRetirementCursor(),
      },
      fake.deps,
    );
    expect(fake.calls.observed).toEqual([[old]]);
    expect(result.observed).toMatchObject({ ignored: 1, tooYoung: 1, quarantined: 1 });
  });

  test("enforce deletes exactly the claimed keys and backs off a failed delete", async () => {
    const [gone, failing] = [key(), key()];
    const { storage, calls } = fakeStorage([], { failDelete: new Set([failing]) });
    const fake = fakeDeps({ claimable: [gone, failing] });
    const result = await retireSandboxArchives(
      {
        db,
        settings: settings("enforce"),
        observability: observability(),
        objectStorage: storage,
        cursor: newSandboxArchiveRetirementCursor(),
      },
      fake.deps,
    );
    expect(result).toMatchObject({ claimed: 2, deleted: 1, failed: 1 });
    expect(calls.deleted).toEqual([gone]);
    expect(fake.calls.settled).toContainEqual({ objectKey: gone, deleted: true, retryAfterMs: 0 });
    // 5 s doubled per earlier attempt (two here).
    expect(fake.calls.settled).toContainEqual({
      objectKey: failing,
      deleted: false,
      retryAfterMs: 20_000,
    });
    expect(fake.calls.pruned).toBe(1);
  });

  test("the listing continues across passes and restarts only with the next cycle", async () => {
    const keys = Array.from({ length: 7 }, () => key());
    const { storage, calls } = fakeStorage(keys.map((entry) => object(entry)));
    const cursor = newSandboxArchiveRetirementCursor();
    const fake = fakeDeps();
    // Each page takes six seconds: two pages fit the 15 s pass budget, three do not.
    const listObjects = storage.listObjects!;
    const slow = {
      ...storage,
      listObjects: async (args: Parameters<typeof listObjects>[0]) => {
        fake.advance(6_000);
        return await listObjects(args);
      },
    } as ObjectStorage;
    const pass = () =>
      retireSandboxArchives(
        {
          db,
          settings: settings("preview"),
          observability: observability(),
          objectStorage: slow,
          cursor,
        },
        fake.deps,
      );

    const first = await pass();
    expect(first).toMatchObject({ pages: 3, cycleCompleted: false });
    expect(cursor.listing).toBe(true);
    const second = await pass();
    expect(second).toMatchObject({ pages: 1, cycleCompleted: true });
    expect(calls.list).toEqual([undefined, "2", "4", "6"]);
    expect(fake.calls.observed.flat()).toEqual(keys);

    // Within the hour nothing lists again; then a new cycle starts at the top.
    expect(sandboxArchiveRetirementMayHaveWork(settings("preview"), cursor, NOW + 30_000)).toBe(
      false,
    );
    expect((await pass()).status).toBe("idle");
    fake.advance(SANDBOX_ARCHIVE_RETIREMENT_CYCLE_MS);
    await pass();
    expect(calls.list.slice(4, 5)).toEqual([undefined]);
  });

  test("a failed page is listed again on the next pass", async () => {
    const keys = Array.from({ length: 4 }, () => key());
    const { storage, calls } = fakeStorage(keys.map((entry) => object(entry)));
    const cursor = newSandboxArchiveRetirementCursor();
    let failNext = false;
    const fake = fakeDeps({
      observe: async (_db, input) => {
        if (failNext) {
          failNext = false;
          throw new Error("database unavailable");
        }
        return emptyObservation(input.objects.length);
      },
    });
    const listObjects = storage.listObjects!;
    const flaky = {
      ...storage,
      listObjects: async (args: Parameters<typeof listObjects>[0]) => {
        failNext = args.continuationToken === "2" && calls.list.length === 1;
        return await listObjects(args);
      },
    } as ObjectStorage;
    const run = () =>
      retireSandboxArchives(
        {
          db,
          settings: settings("preview"),
          observability: observability(),
          objectStorage: flaky,
          cursor,
        },
        fake.deps,
      );
    await run();
    expect(cursor).toMatchObject({ listing: true, continuationToken: "2" });
    await run();
    expect(calls.list).toEqual([undefined, "2", "2"]);
    expect(cursor.listing).toBe(false);
  });

  test("without listing support or granted routines the sweep only reports it", async () => {
    const unsupported = await retireSandboxArchives(
      {
        db,
        settings: settings("enforce"),
        observability: observability(),
        objectStorage: { deleteObject: async () => undefined } as unknown as ObjectStorage,
        cursor: newSandboxArchiveRetirementCursor(),
      },
      fakeDeps().deps,
    );
    expect(unsupported.status).toBe("unsupported");

    const { storage, calls } = fakeStorage([object(key())]);
    const fake = fakeDeps({ available: async () => false, claimable: [key()] });
    const unavailable = await retireSandboxArchives(
      {
        db,
        settings: settings("enforce"),
        observability: observability(),
        objectStorage: storage,
        cursor: newSandboxArchiveRetirementCursor(),
      },
      fake.deps,
    );
    expect(unavailable.status).toBe("unavailable");
    expect(calls.list).toEqual([]);
    expect(calls.deleted).toEqual([]);
  });
});
