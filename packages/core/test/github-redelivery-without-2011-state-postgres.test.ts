import { afterAll, beforeAll, expect, test } from "bun:test";
import { createDb, type DbClient } from "@opengeni/db";
import { githubWebhookReconciliations } from "@opengeni/db/schema";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  reconcileGitHubWebhookDeliveries,
  type GitHubWebhookRedeliveryPort,
} from "../src/domain/event-triggers/github-redelivery";

// Migration 2011's github_webhook_delivery_states and its four scan columns
// on github_webhook_reconciliations are retiring: a later release drops
// them. This proves the reconciler, and the ORM table it is declared with,
// work on a database without them.

const RECEIVER = "https://opengeni.example/v1/webhooks/github";
const MINUTE = 60_000;

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("github-redelivery-without-2011-state");
  if (!shared) throw new Error("the GitHub webhook reconciler tests require PostgreSQL");
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
});

test("the reconciler redelivers a failed delivery once migration 2011's state is gone", async () => {
  // IF EXISTS keeps this a regression test after the drop migration lands.
  await shared!.admin.unsafe(`drop table if exists github_webhook_delivery_states;
    alter table github_webhook_reconciliations
      drop column if exists scanned_through_at,
      drop column if exists scan_cursor,
      drop column if exists scan_top_at,
      drop column if exists scan_failures`);

  let nowMs = Date.now();
  // GitHub's attempt ids are past 2^53, where a JavaScript number rounds them.
  const failedId = "3859604931728113737";
  const redelivered: string[] = [];
  const port: GitHubWebhookRedeliveryPort = {
    appId: `app-${crypto.randomUUID().slice(0, 8)}`,
    getWebhookUrl: async () => RECEIVER,
    listAttempts: async () => ({
      attempts: [
        {
          id: Number(failedId),
          attemptId: failedId,
          guid: "failing",
          deliveredAt: new Date(nowMs - 10 * MINUTE),
          statusCode: 502,
        },
      ],
      nextCursor: null,
    }),
    redeliver: async () => {
      throw new Error("redelivery by a rounded number");
    },
    redeliverExact: async (attemptId) => {
      redelivered.push(attemptId);
    },
  };
  const pass = async () => {
    await shared!.admin`update github_webhook_reconciliations
      set next_run_at = now() - interval '1 second' where app_id = ${port.appId}`;
    return await reconcileGitHubWebhookDeliveries({
      db: client.db,
      settings: { publicBaseUrl: "https://opengeni.example", webhookBaseUrl: undefined },
      github: port,
      now: () => new Date(nowMs),
    });
  };

  expect(await pass()).toMatchObject({ ran: true, caughtUp: true, redelivered: 1 });
  expect(redelivered).toEqual([failedId]);
  nowMs += 5 * MINUTE;
  expect(await pass()).toMatchObject({ ran: true, caughtUp: true });
  const [row] = await shared!.admin<{ last_error: string | null; last_success_at: Date | null }[]>`
    select last_error, last_success_at from github_webhook_reconciliations
    where app_id = ${port.appId}`;
  expect(row).toMatchObject({ last_error: null });
  expect(row!.last_success_at).not.toBeNull();
  // An ORM select names only declared columns, none of them 2011's.
  expect(await client.db.select().from(githubWebhookReconciliations)).toHaveLength(1);
});
