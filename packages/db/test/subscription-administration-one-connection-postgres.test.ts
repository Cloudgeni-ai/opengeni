/**
 * Whether a person administers the account is asked before the transaction
 * opens. The answer may read the caller's access on the pool, and a transaction
 * that waits for a second connection can leave every connection waiting for
 * another one. Every place that asks runs here on a pool of one connection,
 * where asking inside the transaction can't be answered. A new place needs a
 * case: the last test compares the cases with the source.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Settings } from "@opengeni/config";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  createDb,
  ensureManagedAccessForUser,
  getOrganizationInstructionPolicy,
  resolveSubscriptionAdministration,
  subscriptionCoreAdministeredConnections,
  type Database,
  type DbClient,
} from "../src";
import { designateSubscriptionCoreCodexApps } from "../src/subscription-core-codex-apps";
import { keepingStoredLimits } from "../src/subscription-core-cursor";
import { subscriptionCoreProvider } from "../src/subscription-core-providers";
import { withSubscriptionCoreAccessScope } from "../src/subscription-core/access";
import {
  readSubscriptionCoreOrganizationPool,
  renameSubscriptionCoreConnection,
} from "../src/subscription-core/administration";
import {
  connectSubscriptionCoreConnection,
  disconnectAllSubscriptionCoreConnections,
  disconnectSubscriptionCoreConnection,
  resolveSubscriptionCoreRouteConnectionId,
} from "../src/subscription-core/connections";
import {
  readOrganizationSubscriptionSettings,
  readWorkspaceSubscriptionSettings,
} from "../src/subscription-settings";
import { readSubscriptionUsagePool } from "../src/subscription-usage-pool";
import { withOrganizationCodexAdministrator } from "../src/subscriptions/codex-administration";
import { administratorQuestions } from "./helpers/one-connection-administrator";

setDefaultTimeout(180_000);

type Caller = { accountId: string; workspaceId: string; subjectId: string };

let shared: SharedTestDatabase;
let client: DbClient;
let caller: Caller;
const connectionId = crypto.randomUUID();
const codex = () => subscriptionCoreProvider("codex");

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("subscription-administration-one-connection");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 1 });
  const userId = `one-connection-${crypto.randomUUID()}`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "One connection fixture",
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  caller = { accountId, workspaceId, subjectId: `user:${userId}` };
});

afterAll(async () => {
  await client?.close();
  await shared?.release();
});

const organization = () => ({
  organizationId: caller.accountId,
  actorSubjectId: caller.subjectId,
});

const administeredRead = (db: Database, kind: "organization_administrator" | "personal_owner") =>
  subscriptionCoreAdministeredConnections(codex()).runSubscriptionCoreAdministeredConnectionRead(
    db,
    {} as Settings,
    { ...caller, kind },
    connectionId,
    async () => undefined,
  );

/** `asks`: the function in `packages/db/src` that asks, as `file#function`. */
const cases: Array<{ asks: string; name?: string; run: (db: Database) => Promise<unknown> }> = [
  {
    asks: "organization-instruction-policies.ts#withOrganizationInstructionAdministrator",
    run: (db) => getOrganizationInstructionPolicy(db, organization()),
  },
  {
    asks: "subscription-core-codex-apps.ts#withAppsAdministration",
    run: (db) =>
      designateSubscriptionCoreCodexApps(db, { ...caller, connectionId, expectedVersion: 0 }),
  },
  {
    asks: "subscription-core-cursor.ts#keepingStoredLimits",
    run: (db) => keepingStoredLimits(db, caller, connectionId, async () => ({ kind: "kept" })),
  },
  {
    asks: "subscription-core/access.ts#withSubscriptionCoreAccessScope",
    name: "a workspace's account",
    run: (db) =>
      withSubscriptionCoreAccessScope(db, { ...caller, connectionId }, async () => undefined),
  },
  {
    asks: "subscription-core/access.ts#withSubscriptionCoreAccessScope",
    name: "the organization's account",
    run: (db) =>
      withSubscriptionCoreAccessScope(
        db,
        { ...caller, workspaceId: null, connectionId },
        async () => undefined,
      ),
  },
  {
    asks: "subscription-core/administered-connections.ts#organizationAccess",
    run: (db) => administeredRead(db, "organization_administrator"),
  },
  {
    asks: "subscription-core/administered-connections.ts#ownerAccess",
    run: (db) => administeredRead(db, "personal_owner"),
  },
  {
    asks: "subscription-core/administration.ts#readSubscriptionCoreOrganizationPool",
    run: (db) =>
      readSubscriptionCoreOrganizationPool(db, codex(), {
        organizationId: caller.accountId,
        subjectId: caller.subjectId,
      }),
  },
  {
    asks: "subscription-core/administration.ts#withAdministration",
    run: (db) =>
      renameSubscriptionCoreConnection(db, codex(), { ...caller, connectionId, label: "Renamed" }),
  },
  {
    asks: "subscription-core/connections.ts#connectSubscriptionCoreConnection",
    run: (db) =>
      connectSubscriptionCoreConnection(db, codex(), {
        ...caller,
        credentialEncrypted: "unreadable",
        providerAccountId: null,
        providerSubjectId: null,
        planType: null,
        providerState: {},
        expiresAt: null,
        lastRefreshAt: null,
        accountEmail: null,
        label: null,
      }),
  },
  {
    asks: "subscription-core/connections.ts#resolveSubscriptionCoreRouteConnectionId",
    run: (db) => resolveSubscriptionCoreRouteConnectionId(db, codex(), { ...caller, connectionId }),
  },
  {
    asks: "subscription-core/connections.ts#disconnectSubscriptionCoreConnection",
    run: (db) => disconnectSubscriptionCoreConnection(db, codex(), { ...caller, connectionId }),
  },
  {
    asks: "subscription-core/connections.ts#disconnectAllSubscriptionCoreConnections",
    run: (db) => disconnectAllSubscriptionCoreConnections(db, codex(), caller),
  },
  {
    asks: "subscription-settings.ts#withOrganizationAdministrator",
    run: (db) => readOrganizationSubscriptionSettings(db, organization()),
  },
  {
    asks: "subscription-settings.ts#withWorkspaceSubject",
    run: (db) => readWorkspaceSubscriptionSettings(db, caller),
  },
  {
    asks: "subscription-usage-pool.ts#readSubscriptionUsagePool",
    run: (db) => readSubscriptionUsagePool(db, { ...caller, workspaceId: null, provider: "codex" }),
  },
  {
    asks: "subscriptions/codex-administration.ts#withOrganizationCodexAdministrator",
    run: (db) => withOrganizationCodexAdministrator(db, organization(), async () => undefined),
  },
];

describe("who administers is asked before the transaction, on a pool of one connection", () => {
  for (const { asks, name, run } of cases) {
    test(name ? `${asks}: ${name}` : asks, async () => {
      expect(await administratorQuestions(client, () => run(client.db))).toEqual(["answered"]);
    });
  }

  test("the check itself notices a question inside a transaction", async () => {
    const questions = await administratorQuestions(client, () =>
      client.db.transaction(async () => await resolveSubscriptionAdministration(caller)),
    );
    expect(questions).toEqual(["asked inside a transaction"]);
  });

  test("an answer for another account or person is refused", async () => {
    for (const other of [
      { ...caller, accountId: crypto.randomUUID() },
      { ...caller, subjectId: "user:someone-else" },
    ]) {
      const administration = await resolveSubscriptionAdministration(other);
      await expect(
        readSubscriptionCoreOrganizationPool(client.db, codex(), {
          organizationId: caller.accountId,
          subjectId: caller.subjectId,
          administration,
        }),
      ).rejects.toThrow("resolved for another account or person");
    }
  });

  test("every place that asks has a case above", () => {
    const source = join(import.meta.dir, "../src");
    const asking = new Set<string>();
    for (const entry of readdirSync(source, { recursive: true, encoding: "utf8" })) {
      const file = entry.replaceAll("\\", "/");
      // Where the two askers are defined.
      if (!file.endsWith(".ts") || file === "subscription-core/account-administrator.ts") continue;
      const text = readFileSync(join(source, entry), "utf8");
      for (const call of text.matchAll(
        /\b(?:resolveSubscriptionAdministration|subscriptionAdministrationFor)\(/gu,
      )) {
        const asker = [...text.slice(0, call.index).matchAll(/\bfunction (\w+)/gu)].at(-1)?.[1];
        asking.add(`${file}#${asker}`);
      }
    }
    expect([...asking].sort()).toEqual([...new Set(cases.map(({ asks }) => asks))].sort());
  });
});
