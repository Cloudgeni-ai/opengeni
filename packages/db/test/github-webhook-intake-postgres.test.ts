import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  claimGitHubWebhooks,
  createDb,
  enqueueGitHubWebhook,
  finishGitHubWebhook,
  pruneGitHubWebhooks,
  releaseGitHubWebhook,
  retryGitHubWebhook,
  type Database,
  type DbClient,
} from "../src";
import { rawRows } from "../src/database";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

// Migration 2112's queue of GitHub App deliveries acknowledged before they
// were recorded, on real PostgreSQL as the runtime role.

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let nextInstallation = 900_000_000 + Math.floor(Math.random() * 1_000_000) * 100;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("github-webhook-intake");
  if (!shared) throw new Error("the GitHub webhook intake tests require PostgreSQL");
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
});

const body = new TextEncoder().encode(JSON.stringify({ action: "opened" }));

/** A fresh block of installation ids, above every other test's. */
function installations(): number {
  nextInstallation += 100;
  return nextInstallation;
}

async function enqueue(
  installationId: number,
  deliveryId = crypto.randomUUID(),
  availableInMs = 0,
) {
  expect(
    await enqueueGitHubWebhook(client.db, {
      deliveryId,
      installationId,
      event: "pull_request",
      body,
      receivedAt: new Date(),
      availableInMs,
    }),
  ).toBe("queued");
  return deliveryId;
}

/** Claims only this test's installations: those from `base` on. */
async function claim(base: number, limit: number, db: Database = client.db) {
  const claimed = await claimGitHubWebhooks(db, {
    limit,
    perInstallation: 2,
    leaseMs: 60_000,
    afterInstallationId: base - 1,
  });
  if (claimed === "unavailable") throw new Error("the table is missing");
  return claimed.filter(
    (entry) => entry.installationId >= base && entry.installationId < base + 100,
  );
}

async function row(deliveryId: string) {
  const [found] = await rawRows<{
    attempts: number;
    available_in: number;
    dead: boolean;
    last_error: string | null;
  }>(
    client.db,
    sql`select attempts, extract(epoch from available_at - now())::float8 as available_in,
        dead_at is not null as dead, last_error
      from github_webhook_intake where delivery_id = ${deliveryId}`,
  );
  return found ?? null;
}

describe("GitHub webhook intake (migration 2112)", () => {
  test("a delivery is kept once by its delivery id; one given up is kept afresh", async () => {
    const base = installations();
    const id = await enqueue(base);
    const again = await enqueueGitHubWebhook(client.db, {
      deliveryId: id,
      installationId: base,
      event: "pull_request",
      body,
      receivedAt: new Date(),
      availableInMs: 0,
    });
    expect(again).toBe("duplicate");
    const [claimed] = await claim(base, 1);
    await retryGitHubWebhook(client.db, {
      deliveryId: id,
      attempts: claimed!.attempts,
      error: "boom",
      retryInMs: 0,
      dead: true,
    });
    expect(await row(id)).toMatchObject({ dead: true, last_error: "boom", attempts: 1 });
    // GitHub sends it again (an operator redelivers it): it is queued afresh.
    await enqueue(base, id);
    expect(await row(id)).toMatchObject({ dead: false, last_error: null, attempts: 0 });
  });

  test("a claim takes turns between installations, the first of each before any second", async () => {
    const base = installations();
    const busy = [];
    for (let index = 0; index < 6; index += 1) busy.push(await enqueue(base));
    const quiet = await enqueue(base + 1);
    const third = await enqueue(base + 2);
    const first = await claim(base, 3);
    // One of each installation, the burst's oldest first, not three of the burst.
    expect(first.map((entry) => entry.deliveryId).sort()).toEqual([busy[0]!, quiet, third].sort());
    expect(first.every((entry) => entry.attempts === 1)).toBe(true);
    expect(new TextDecoder().decode(first[0]!.body)).toBe(JSON.stringify({ action: "opened" }));
    const rest = await claim(base, 10);
    // The rest of the burst, at most two per claim per installation.
    expect(rest.map((entry) => entry.deliveryId)).toEqual([busy[1]!, busy[2]!]);
  });

  test("claimed and leased deliveries wait; concurrent claims never take the same one", async () => {
    const base = installations();
    const leased = await enqueue(base, crypto.randomUUID(), 60_000);
    const ids = [];
    for (let index = 0; index < 4; index += 1) ids.push(await enqueue(base + index));
    const [a, b] = await Promise.all([claim(base, 2), claim(base, 2)]);
    const taken = [...a!, ...b!].map((entry) => entry.deliveryId);
    expect(new Set(taken).size).toBe(taken.length);
    expect(taken).not.toContain(leased);
    const rest = await claim(base, 10);
    expect([...taken, ...rest.map((entry) => entry.deliveryId)].sort()).toEqual(ids.sort());
    // Leased for a minute.
    expect((await row(ids[0]!))!.available_in).toBeGreaterThan(50);
  });

  test("a claim skips deliveries another claim holds and takes the next of the same installation", async () => {
    const base = installations();
    const ids: string[] = [];
    for (let index = 0; index < 4; index += 1) ids.push(await enqueue(base));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    // Another replica's claim, still open, holds the two oldest.
    const holder = client.db.transaction(async (tx) => {
      await tx.execute(
        sql`select delivery_id from github_webhook_intake
          where delivery_id in (${ids[0]!}, ${ids[1]!}) for update`,
      );
      held();
      await released;
    });
    await holding;
    try {
      // Not nothing: the installation's next two.
      const claimed = await claim(base, 2);
      expect(claimed.map((entry) => entry.deliveryId)).toEqual([ids[2]!, ids[3]!]);
    } finally {
      release();
      await holder;
    }
  });

  test("a retry waits its backoff, and only the latest claim can change it", async () => {
    const base = installations();
    const id = await enqueue(base);
    const [stale] = await claim(base, 1);
    // Its lease runs out and another replica claims it.
    await client.db.execute(
      sql`update github_webhook_intake set available_at = now() where delivery_id = ${id}`,
    );
    const [latest] = await claim(base, 1);
    expect(latest!.attempts).toBe(2);
    await retryGitHubWebhook(client.db, {
      deliveryId: id,
      attempts: stale!.attempts,
      error: "late",
      retryInMs: 0,
      dead: true,
    });
    expect(await row(id)).toMatchObject({ dead: false, last_error: null, attempts: 2 });
    await retryGitHubWebhook(client.db, {
      deliveryId: id,
      attempts: latest!.attempts,
      error: "boom",
      retryInMs: 30_000,
      dead: false,
    });
    const retried = (await row(id))!;
    expect(retried).toMatchObject({ dead: false, last_error: "boom", attempts: 2 });
    expect(retried.available_in).toBeGreaterThan(25);
    expect(await claim(base, 1)).toEqual([]);
  });

  test("a request that failed after answering hands its delivery to the processor at once", async () => {
    const base = installations();
    const id = await enqueue(base, crypto.randomUUID(), 60_000);
    expect(await claim(base, 1)).toEqual([]);
    await releaseGitHubWebhook(client.db, { deliveryId: id, error: "request failed" });
    const [claimed] = await claim(base, 1);
    expect(claimed!.deliveryId).toBe(id);
    // Once claimed, the request's late failure no longer moves it.
    await releaseGitHubWebhook(client.db, { deliveryId: id, error: "again" });
    expect((await row(id))!.available_in).toBeGreaterThan(50);
    await finishGitHubWebhook(client.db, id);
    expect(await row(id)).toBeNull();
  });

  test("given-up deliveries go after their retention; waiting ones stay", async () => {
    const base = installations();
    const dead = await enqueue(base);
    const waiting = await enqueue(base + 1, crypto.randomUUID(), 60_000);
    const [claimed] = await claim(base, 1);
    await retryGitHubWebhook(client.db, {
      deliveryId: dead,
      attempts: claimed!.attempts,
      error: "boom",
      retryInMs: 0,
      dead: true,
    });
    expect(await pruneGitHubWebhooks(client.db, { retentionMs: 60_000 })).toBe(0);
    await client.db.execute(
      sql`update github_webhook_intake set dead_at = now() - interval '2 minutes'
        where delivery_id = ${dead}`,
    );
    expect(await pruneGitHubWebhooks(client.db, { retentionMs: 60_000 })).toBeGreaterThanOrEqual(1);
    expect(await row(dead)).toBeNull();
    expect(await row(waiting)).not.toBeNull();
  });
});
