import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  claimGitHubWebhookReconciliation,
  createDb,
  finishGitHubWebhookReconciliation,
  settleTooLargeGitHubWebhookDeliveries,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  GITHUB_WEBHOOK_REDELIVERY_GIVEN_UP_COUNTER,
  reconcileGitHubWebhookDeliveries,
  type GitHubWebhookDeliveryToCheck,
  type GitHubWebhookRedeliveryPort,
} from "../src/domain/event-triggers/github-redelivery";

// Migration 2123 adds a delivery's event, installation and repository to
// github_webhook_redelivery_states. The release with it runs against a
// database without it too (a rollout runs new pods before the migration, and
// a self-hoster may update the app first): it reconciles as before, and a
// delivery it gives up is logged without its event and never taken as
// recorded.

const RECEIVER = "https://opengeni.example/v1/webhooks/github";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("github-redelivery-without-2123-details");
  if (!shared) throw new Error("the GitHub webhook reconciler tests require PostgreSQL");
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
});

test("the reconciler redelivers, gives up and forgets deliveries on a database without migration 2123", async () => {
  await shared!.admin.unsafe(`alter table github_webhook_redelivery_states
    drop column if exists event,
    drop column if exists installation_id,
    drop column if exists repository_id`);

  let nowMs = Date.now();
  let nextId = 3_859_604_931_728_113_737n;
  const attempts: Array<{
    attemptId: string;
    guid: string;
    deliveredAt: Date;
    statusCode: number;
  }> = [];
  const add = (guid: string, ageMs: number, statusCode: number) =>
    attempts.push({
      attemptId: String(nextId++),
      guid,
      deliveredAt: new Date(nowMs - ageMs),
      statusCode,
    });
  add("healing", 10 * MINUTE, 502);
  add("old", 71.5 * HOUR, 0);
  // GitHub's redelivery endpoint keeps failing for it until GitHub stops keeping it.
  add("lost", 9 * MINUTE, 0);
  const redelivered: string[] = [];
  const port: GitHubWebhookRedeliveryPort = {
    appId: `app-${crypto.randomUUID().slice(0, 8)}`,
    getWebhookUrl: async () => RECEIVER,
    listAttempts: async () => ({
      attempts: [...attempts].reverse().map((attempt) => ({
        ...attempt,
        id: Number(attempt.attemptId),
        event: "push",
        installationId: 7,
        repositoryId: 77,
      })),
      nextCursor: null,
    }),
    redeliver: async () => {
      throw new Error("redelivery by a rounded number");
    },
    redeliverExact: async (attemptId) => {
      const attempt = attempts.find((candidate) => candidate.attemptId === attemptId)!;
      if (attempt.guid === "old") {
        throw Object.assign(new Error("Not Found"), { name: "GitHubAppApiError", status: 404 });
      }
      if (attempt.guid === "lost") {
        throw Object.assign(new Error("Bad Gateway"), { name: "GitHubAppApiError", status: 502 });
      }
      redelivered.push(attempt.guid);
      add(attempt.guid, 0, 200);
    },
  };
  const warns: Array<{ message: string; attributes: Record<string, unknown> }> = [];
  const counters: Array<{ name: string; labels?: Record<string, string> }> = [];
  const checked: GitHubWebhookDeliveryToCheck[] = [];
  // A fresh handle each pass: a handle remembers for a while that the columns
  // are missing, so each pass's first statement naming them meets the error.
  const pass = async () => {
    await shared!.admin`update github_webhook_reconciliations
      set next_run_at = now() - interval '1 second' where app_id = ${port.appId}`;
    const handle = createDb(shared!.appUrl);
    try {
      return await passWith(handle);
    } finally {
      await handle.close();
    }
  };
  const passWith = async (handle: DbClient) =>
    await reconcileGitHubWebhookDeliveries({
      db: handle.db,
      settings: { publicBaseUrl: "https://opengeni.example", webhookBaseUrl: undefined },
      github: port,
      now: () => new Date(nowMs),
      deliveryRecorded: async (delivery) => {
        checked.push(delivery);
        return delivery.installationId !== null;
      },
      observability: {
        info: () => {},
        warn: (message: string, attributes: Record<string, unknown> = {}) => {
          warns.push({ message, attributes });
        },
        error: () => {},
        incrementCounter: (counter: {
          name: string;
          labels?: Record<string, string>;
          amount?: number;
        }) => {
          if (counter.amount !== 0) counters.push(counter);
        },
      } as never,
    });

  expect(await pass()).toMatchObject({ ran: true, caughtUp: true, redelivered: 1, unsettled: 2 });
  expect(redelivered).toEqual(["healing"]);
  // Not known without the columns: checked, but not taken as recorded.
  expect(checked).toEqual([
    expect.objectContaining({ deliveryId: "old", installationId: null, repositoryId: null }),
  ]);
  expect(counters).toEqual([
    expect.objectContaining({
      name: GITHUB_WEBHOOK_REDELIVERY_GIVEN_UP_COUNTER,
      labels: { reason: "gone" },
    }),
  ]);
  expect(warns.find((warn) => warn.attributes.reason === "gone")?.attributes).toMatchObject({
    correlationId: "old",
    eventType: "unknown",
  });

  // The healed one is settled once a scan reads its redelivery.
  nowMs += 5 * MINUTE;
  expect(await pass()).toMatchObject({ ran: true, caughtUp: true, unsettled: 1 });
  // Days later GitHub keeps none of them: the lost one is forgotten and given up.
  nowMs += 74 * HOUR;
  attempts.splice(0);
  expect(await pass()).toMatchObject({ ran: true, caughtUp: true, unsettled: 0 });
  expect(checked.at(-1)).toEqual(
    expect.objectContaining({ deliveryId: "lost", installationId: null, repositoryId: null }),
  );
  expect(counters.map((counter) => counter.labels?.reason)).toEqual(["gone", "expired"]);
  expect(warns.find((warn) => warn.attributes.reason === "expired")?.attributes).toMatchObject({
    correlationId: "lost",
    eventType: "unknown",
  });
  const [row] = await shared!.admin<{ last_error: string | null; states: number }[]>`
    select last_error, (select count(*)::int from github_webhook_redelivery_states
      where app_id = ${port.appId}) as states
    from github_webhook_reconciliations where app_id = ${port.appId}`;
  expect(row).toEqual({ last_error: null, states: 0 });
});

test("finishing a pass forgets and counts expired deliveries on a database without migration 2123", async () => {
  await shared!.admin.unsafe(`alter table github_webhook_redelivery_states
    drop column if exists event,
    drop column if exists installation_id,
    drop column if exists repository_id`);
  const appId = `app-${crypto.randomUUID().slice(0, 8)}`;
  // A fresh handle, so the finish statement is the first to name the columns:
  // the transaction (lease update, then the delete) fails, rolls back and is
  // run again without them.
  const handle = createDb(shared!.appUrl);
  try {
    const claim = (await claimGitHubWebhookReconciliation(handle.db, appId, 60_000))!;
    await shared!.admin`insert into github_webhook_redelivery_states
      (app_id, guid, first_at, latest_attempt_id, latest_at, latest_status, settled)
      values
        (${appId}, 'lost', now() - interval '4 days', 1, now() - interval '4 days', 502, false),
        (${appId}, 'settled', now() - interval '4 days', 2, now() - interval '4 days', 502, true),
        (${appId}, 'refused', now() - interval '4 days', 3, now() - interval '4 days', 404, false),
        (${appId}, 'kept', now() - interval '1 hour', 4, now() - interval '1 hour', 502, false)`;
    const finished = await finishGitHubWebhookReconciliation(handle.db, appId, claim.generation, {
      nextRunAt: new Date(),
      outcome: {
        kind: "success",
        settledBefore: new Date(Date.now() - 60_000),
        forgetBefore: new Date(Date.now() - 3 * 24 * HOUR),
      },
    });
    expect(finished).toEqual({
      finished: true,
      expired: 1,
      expiredSample: [
        {
          guid: "lost",
          event: null,
          firstAt: expect.any(Date),
          installationId: null,
          repositoryId: null,
        },
      ],
    });
    const rows = await shared!.admin<{ guid: string; lease_until: Date | null }[]>`
      select state.guid, reconciliation.lease_until
      from github_webhook_redelivery_states state
      join github_webhook_reconciliations reconciliation using (app_id)
      where state.app_id = ${appId}`;
    expect(rows).toEqual([{ guid: "kept", lease_until: null }]);
  } finally {
    await handle.close();
  }
});

test("deliveries refused as too large are settled on a database without migration 2123", async () => {
  await shared!.admin.unsafe(`alter table github_webhook_redelivery_states
    drop column if exists event,
    drop column if exists installation_id,
    drop column if exists repository_id`);
  const appId = `app-${crypto.randomUUID().slice(0, 8)}`;
  const handle = createDb(shared!.appUrl);
  try {
    const claim = (await claimGitHubWebhookReconciliation(handle.db, appId, 60_000))!;
    await shared!.admin`insert into github_webhook_redelivery_states
      (app_id, guid, first_at, latest_attempt_id, latest_at, latest_status, settled, awaiting_first_attempt)
      values
        (${appId}, 'older', now() - interval '3 hours', 1, now() - interval '3 hours', 413, false, false),
        (${appId}, 'newer', now() - interval '2 hours', 2, now() - interval '2 hours', 413, false, false),
        (${appId}, 'settled', now() - interval '4 hours', 3, now() - interval '4 hours', 413, true, false),
        (${appId}, 'awaiting', now() - interval '4 hours', 4, now() - interval '4 hours', 413, false, true),
        (${appId}, 'failed', now() - interval '4 hours', 5, now() - interval '4 hours', 502, false, false)`;
    const settle = async (generation: number) =>
      await settleTooLargeGitHubWebhookDeliveries(handle.db, appId, generation, 1);
    expect(await settle(claim.generation + 1)).toEqual([]);
    const unknown = {
      event: null,
      firstAt: expect.any(Date),
      installationId: null,
      repositoryId: null,
    };
    expect(await settle(claim.generation)).toEqual([{ guid: "older", ...unknown }]);
    expect(await settle(claim.generation)).toEqual([{ guid: "newer", ...unknown }]);
    expect(await settle(claim.generation)).toEqual([]);
  } finally {
    await handle.close();
  }
});
