import { describe, expect, test } from "bun:test";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import type { Database, SandboxArchiveObservation } from "@opengeni/db";
import type { ListedObject, ObjectStorage } from "@opengeni/storage";
import {
  emptySandboxArchiveObservation,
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

/** Every key quarantined, its group's cause `no_chat`. */
function emptyObservation(objects: readonly ListedObject[]): SandboxArchiveObservation {
  return {
    ...emptySandboxArchiveObservation(),
    listed: objects.length,
    quarantined: objects.length,
    unreferencedBytes: objects.reduce((sum, entry) => sum + entry.bytes, 0),
    unreferencedGroups: objects.map((entry) => ({
      sandboxGroupId: entry.key.split("/")[4]!,
      objects: 1,
      bytes: entry.bytes,
      cause: "no_chat" as const,
    })),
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
      return emptyObservation(input.objects);
    },
    listDue: async () => (claimable.length ? [{ accountId: account, workspaceId: workspace }] : []),
    claim: async () => {
      calls.claims += 1;
      return claimable.splice(0).map((objectKey) => ({ objectKey, bytes: 100, deleteAttempts: 2 }));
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

  test("a completed listing publishes archive storage by state and cause", async () => {
    const [referenced, superseded, archived] = [key(), key(), key()];
    const { storage } = fakeStorage([
      object(`${SANDBOX_ARCHIVE_PREFIX}not-an-archive.tar`),
      object(key(), HOUR),
      object(referenced),
      object(superseded),
      { ...object(archived), bytes: 250 },
    ]);
    const fake = fakeDeps({
      observe: async (_db, input) => {
        const observed = emptySandboxArchiveObservation();
        observed.listed = input.objects.length;
        for (const entry of input.objects) {
          if (entry.key === referenced) {
            observed.referenced += 1;
            observed.referencedBytes += entry.bytes;
            continue;
          }
          observed.quarantined += 1;
          observed.unreferencedBytes += entry.bytes;
          observed.unreferencedGroups.push({
            sandboxGroupId: entry.key.split("/")[4]!,
            objects: 1,
            bytes: entry.bytes,
            cause: entry.key === archived ? "archived_chat" : "superseded",
          });
        }
        return observed;
      },
    });
    const metrics = observability();
    const cursor = newSandboxArchiveRetirementCursor();
    const result = await retireSandboxArchives(
      { db, settings: settings("preview"), observability: metrics, objectStorage: storage, cursor },
      fake.deps,
    );
    expect(result.cycleCompleted).toBe(true);
    expect(cursor.cycle.states).toEqual({
      referenced: { objects: 1, bytes: 100 },
      busy: { objects: 0, bytes: 0 },
      too_young: { objects: 1, bytes: 100 },
      unreferenced: { objects: 2, bytes: 350 },
      ignored: { objects: 1, bytes: 100 },
    });
    const text = await metrics.prometheusMetrics();
    const gauge = (name: string, label: string, value: number) =>
      expect(text).toMatch(new RegExp(`${name}\\{[^}]*${label}[^}]*\\} ${value}\\n`));
    gauge("opengeni_sandbox_archive_storage_objects", 'state="unreferenced"', 2);
    gauge("opengeni_sandbox_archive_storage_bytes", 'state="unreferenced"', 350);
    gauge("opengeni_sandbox_archive_storage_bytes", 'state="ignored"', 100);
    gauge("opengeni_sandbox_archive_storage_objects", 'state="too_young"', 1);
    gauge("opengeni_sandbox_archive_storage_unreferenced_bytes", 'cause="archived_chat"', 250);
    gauge("opengeni_sandbox_archive_storage_unreferenced_objects", 'cause="superseded"', 1);
    gauge("opengeni_sandbox_archive_storage_unreferenced_objects", 'cause="deleted_chat"', 0);
    expect(text).toMatch(
      new RegExp(
        `opengeni_sandbox_archive_storage_listed_timestamp_seconds\\{?[^}\\n]*\\}? ${NOW / 1000}\\n`,
      ),
    );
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
    const metrics = observability();
    const pass = () =>
      retireSandboxArchives(
        {
          db,
          settings: settings("preview"),
          observability: metrics,
          objectStorage: slow,
          cursor,
        },
        fake.deps,
      );

    const first = await pass();
    expect(first).toMatchObject({ pages: 3, cycleCompleted: false });
    expect(cursor.listing).toBe(true);
    // Nothing is published for a cycle still in progress.
    expect(await metrics.prometheusMetrics()).not.toContain(
      "opengeni_sandbox_archive_storage_objects",
    );
    const second = await pass();
    expect(second).toMatchObject({ pages: 1, cycleCompleted: true });
    expect(calls.list).toEqual([undefined, "2", "4", "6"]);
    expect(fake.calls.observed.flat()).toEqual(keys);
    expect(cursor.cycle.states.unreferenced).toEqual({ objects: 7, bytes: 700 });
    expect(cursor.cycle.unreferencedByCause.no_chat).toEqual({ objects: 7, bytes: 700 });

    // Within the hour nothing lists again; then a new cycle starts at the top.
    expect(sandboxArchiveRetirementMayHaveWork(settings("preview"), cursor, NOW + 30_000)).toBe(
      false,
    );
    expect((await pass()).status).toBe("idle");
    fake.advance(SANDBOX_ARCHIVE_RETIREMENT_CYCLE_MS);
    await pass();
    expect(calls.list.slice(4, 5)).toEqual([undefined]);
    // The new cycle counts from zero.
    expect(cursor.cycle.states.unreferenced.objects).toBeLessThan(7);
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
        return emptyObservation(input.objects);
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
    // The failed page is counted once, when it is recorded.
    expect(cursor.cycle.states.unreferenced).toEqual({ objects: 4, bytes: 400 });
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
