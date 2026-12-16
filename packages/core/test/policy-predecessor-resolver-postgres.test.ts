import { afterAll, beforeAll, expect, test } from "bun:test";
import { configuredModels, withCodexCatalogProvider } from "@opengeni/config";
import { createDb, type DbClient } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { sql } from "drizzle-orm";

import { deploymentPolicyPredecessorResolver } from "../src/model-catalog";

// Subscription placement resolves catalog predecessors while a caller may
// already hold a transaction (placement with failover does). On a pool of one
// connection, a catalog read through the pool would wait forever for the
// connection that transaction holds; it must read through the transaction.

let shared: SharedTestDatabase | null = null;
let oneConnection: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("policy-predecessor-resolver");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  oneConnection = createDb(shared.appUrl, { max: 1 });
}, 180_000);

afterAll(async () => {
  await oneConnection?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

function withinSeconds<T>(seconds: number, work: Promise<T>): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error("catalog read waited on a held connection")),
        seconds * 1_000,
      ),
    ),
  ]);
}

test("a catalog read inside a transaction on a one-connection pool goes through that transaction", async () => {
  if (!shared || !oneConnection) return;
  const settings = testSettings({ modelCatalogSource: "database", codexSubscriptionEnabled: true });
  const capabilities = configuredModels(withCodexCatalogProvider(settings)).find(
    (model) => model.id === "codex/gpt-6-sol",
  )!.capabilities;
  // The test database is an isolated fixture, never a deployment.
  await shared.admin`
    insert into deployment_model_catalog (singleton, document)
    values (true, ${shared.admin.json({
      schemaVersion: 1,
      defaultModel: "gpt-5.6-sol",
      builtInModels: ["gpt-5.6-sol"],
      codexModels: [
        { id: "codex/fixture-sol-1", upstreamModelId: "fixture-sol-1", capabilities },
        {
          id: "codex/fixture-sol-2",
          upstreamModelId: "fixture-sol-2",
          capabilities,
          supersedes: "codex/fixture-sol-1",
        },
      ],
    })})
    on conflict (singleton) do update set document = excluded.document,
      version = deployment_model_catalog.version + 1`;
  const db = oneConnection.db;
  const resolve = deploymentPolicyPredecessorResolver(db, settings);

  // Cold cache, inside a transaction holding the only connection.
  const inside = await withinSeconds(
    20,
    db.transaction(async (tx) => {
      await tx.execute(sql`select 1`);
      return await resolve("codex/fixture-sol-2", tx as never);
    }),
  );
  expect(inside).toEqual(["codex/fixture-sol-1"]);

  // A warm cache answers both with and without a transaction.
  expect(
    await withinSeconds(
      20,
      db.transaction(async (tx) => await resolve("codex/fixture-sol-2", tx as never)),
    ),
  ).toEqual(["codex/fixture-sol-1"]);
  expect(await withinSeconds(20, resolve("codex/fixture-sol-2"))).toEqual(["codex/fixture-sol-1"]);

  // A fresh resolver outside a transaction reads through the pool as before.
  expect(
    await withinSeconds(
      20,
      deploymentPolicyPredecessorResolver(db, settings)("codex/fixture-sol-2"),
    ),
  ).toEqual(["codex/fixture-sol-1"]);
}, 120_000);
