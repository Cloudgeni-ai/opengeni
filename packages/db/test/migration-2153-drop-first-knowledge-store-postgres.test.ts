import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  assertRuntimeDatabasePosture,
  bootstrapWorkspace,
  createDb,
  deleteWorkspaceIfQuiescent,
  undoGovernedLearningActivation,
  type DbClient,
} from "../src";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import { RETIRING_FEATURE_TABLES } from "../src/runtime-posture/retiring-features";
import {
  insertLearningActivation,
  type LearningActivationDestination,
  type LearningActivationRows,
} from "./helpers/learning-activation-rows";

const MIGRATION = "2153_drop_first_knowledge_store.sql";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const subjectId = "user:drop-first-knowledge-store";
const source = join(import.meta.dir, "../drizzle");
const HASH = "a".repeat(64);

type Scope = { accountId: string; workspaceId: string };
type Activation = LearningActivationRows & { scope: Scope };

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let before: string | null = null;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("drop-first-knowledge-store");
  if (!owned) {
    if (requireRealDatabase) throw new Error("2153 PostgreSQL fixture is unavailable");
    return;
  }
  before = await mkdtemp(join(tmpdir(), "opengeni-2153-"));
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name < MIGRATION)
      await copyFile(join(source, name), join(before, name));
  }
  // The NOSUPERUSER NOBYPASSRLS owner, exactly like production.
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: before });
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 4 });
}, 900_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
  if (before) await rm(before, { recursive: true, force: true });
}, 180_000);

async function workspace(): Promise<Scope> {
  const access = await bootstrapWorkspace(client!.db, {
    accountExternalSource: "drop-first-knowledge-store-test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Old Knowledge",
    workspaceExternalSource: "drop-first-knowledge-store-test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Old Knowledge",
    subjectId,
  });
  return { accountId: access.defaultAccountId!, workspaceId: access.defaultWorkspaceId! };
}

async function activation(destination: LearningActivationDestination): Promise<Activation> {
  const scope = await workspace();
  return {
    scope,
    ...(await insertLearningActivation(owned!.admin, scope, subjectId, destination)),
  };
}

/** Runs statements as the seeding superuser, past the guards that keep these rows immutable. */
async function unguarded(run: (tx: OwnerMigratedTestDatabase["admin"]) => Promise<unknown>) {
  await owned!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await run(tx as unknown as OwnerMigratedTestDatabase["admin"]);
  });
}

async function refusal(): Promise<string> {
  return await migrate(owned!.ownerUrl).then(
    () => "",
    (error: unknown) => String(error),
  );
}

/** Runs a statement block of docs/knowledge.md, "Claims that exist nowhere else", as the owner. */
async function documented(
  step: "list" | "revoke",
  claimId = "",
): Promise<Record<string, unknown>[]> {
  const docs = await readFile(join(import.meta.dir, "../../../docs/knowledge.md"), "utf8");
  const section = docs.split("### Claims that exist nowhere else\n")[1]!.split(/^##/mu)[0]!;
  const blocks = [...section.matchAll(/```sql\n([\s\S]*?)```/gu)].map((match) => match[1]!);
  expect(blocks).toHaveLength(2);
  const text = blocks[step === "list" ? 0 : 1]!.replaceAll("user:you", subjectId).replaceAll(
    "00000000-0000-0000-0000-000000000000",
    claimId,
  );
  const owner = postgres(owned!.ownerUrl, { max: 1, onnotice: () => undefined });
  try {
    const results = (await owner.unsafe(text)) as unknown as Record<string, unknown>[][];
    return results.flatMap((rows) => [...rows]);
  } finally {
    await owner.end();
  }
}

async function remainingTables(): Promise<string[]> {
  const rows = await owned!.admin<{ name: string }[]>`
    select relname as name from pg_class
    where relnamespace = 'public'::regnamespace and relkind = 'r'
      and relname in ${owned!.admin([...RETIRING_FEATURE_TABLES.scopedKnowledge])}`;
  return rows.map((row) => row.name).sort();
}

async function count(table: string, workspaceId: string): Promise<number> {
  const [row] = await owned!.admin<[{ count: number }]>`
    select count(*)::int as count from ${owned!.admin(table)} where workspace_id = ${workspaceId}`;
  return row.count;
}

describe("2153: the first Knowledge store goes", () => {
  test("stops while a claim would be lost, then drops the store and keeps the receipts", async () => {
    if (!owned) return;
    const admin = owned.admin;
    const skill = await activation("preference");
    const instruction = await activation("instruction_policy");
    const removedSkill = await activation("preference");
    const lostSkill = await activation("preference");
    const unapplied = await activation("preference");
    const rowsBefore = await admin`
      select * from governed_learning_activation_receipts order by id`;
    const everyTable = [...RETIRING_FEATURE_TABLES.scopedKnowledge].sort();

    // Two applied Skill revisions are gone without a removal receipt, and one
    // approved claim was neither applied nor moved to an entry.
    await unguarded(async (tx) => {
      await tx`
        delete from preference_registry_revisions
        where id in (${removedSkill.revisionId}, ${lostSkill.revisionId})`;
      await tx`delete from governed_learning_activation_receipts where id = ${unapplied.receiptId}`;
    });
    expect(await refusal()).toContain(
      "still holds 2 applied and 1 approved claims that exist nowhere else",
    );
    expect(await remainingTables()).toEqual(everyTable);
    const unforced = await admin<{ relname: string }[]>`
      select relname from pg_class
      where relnamespace = 'public'::regnamespace and relkind = 'r'
        and relrowsecurity and not relforcerowsecurity`;
    expect(unforced.map((row) => row.relname)).toEqual([]);

    // A person removed one Skill on purpose. The other claims are still not accounted for.
    const { accountId, workspaceId } = removedSkill.scope;
    await unguarded(
      (tx) => tx`
        insert into skill_write_receipts (account_id, workspace_id, operation_id, fingerprint,
          actor, receipt)
        values (${accountId}, ${workspaceId}, ${crypto.randomUUID()}, ${HASH},
          ${tx.json({ kind: "human" })},
          ${tx.json({ skillId: removedSkill.destinationId, removed: true })})`,
    );
    expect(await refusal()).toContain("still holds 1 applied and 1 approved claims");
    expect(await remainingTables()).toEqual(everyTable);

    // The decision the documentation asks for: these claims aren't wanted.
    const listed = await documented("list");
    expect(listed.map((row) => row.id).sort()).toEqual(
      [lostSkill.claimId, unapplied.claimId].sort(),
    );
    await documented("revoke", lostSkill.claimId);
    expect(await refusal()).toContain("still holds 0 applied and 1 approved claims");
    await documented("revoke", unapplied.claimId);
    expect(await documented("list")).toEqual([]);
    await migrate(owned.ownerUrl);
    await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword });
    expect(await remainingTables()).toEqual([]);
    await assertRuntimeDatabasePosture(client!.db, { rlsStrategy: "force" });

    expect([
      ...(await admin`select * from governed_learning_activation_receipts order by id`),
    ]).toEqual(rowsBefore.filter((row) => row.id !== unapplied.receiptId));
    for (const target of [skill, instruction]) {
      const receipt = await undoGovernedLearningActivation(client!.db, {
        caller: { workspaceId: target.scope.workspaceId, subjectId },
        request: { operationId: crypto.randomUUID(), activationReceiptId: target.receiptId },
      });
      expect(receipt.superseded).toBe(false);
    }
  }, 900_000);

  test("nothing names the dropped tables or routines", async () => {
    if (!owned) return;
    const names = [...RETIRING_FEATURE_TABLES.scopedKnowledge, "scoped_knowledge_\\w+"].join("|");
    const routines = await owned.admin<{ name: string }[]>`
      select p.proname as name from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public', 'opengeni_private')
        and (p.prosrc ~ ${`\\m(${names})\\M`} or p.proname like 'scoped\\_knowledge\\_%')
      order by 1`;
    // It decides who sees documents and their chunks.
    expect(routines.map((row) => row.name)).toEqual(["scoped_knowledge_scope_visible"]);
  });

  test("decision receipts stay immutable and go with their workspace", async () => {
    if (!owned) return;
    const admin = owned.admin;
    const [receipt] = await admin<[{ id: string; account_id: string; workspace_id: string }]>`
      select id, account_id, workspace_id from governed_learning_decision_receipts limit 1`;
    await expect(
      admin`delete from governed_learning_decision_receipts where id = ${receipt.id}`.execute(),
    ).rejects.toMatchObject({ code: "55000" });
    expect(await count("governed_learning_decision_receipts", receipt.workspace_id)).toBe(1);
    // An account keeps its last workspace, so it needs another one first.
    const otherWorkspaceId = crypto.randomUUID();
    await admin`
      insert into workspaces (id, account_id, name)
      values (${otherWorkspaceId}, ${receipt.account_id}, 'Other')`;
    await admin`
      insert into workspace_inference_controls (workspace_id, account_id)
      values (${otherWorkspaceId}, ${receipt.account_id})`;
    const result = await deleteWorkspaceIfQuiescent(client!.db, {
      accountId: receipt.account_id,
      workspaceId: receipt.workspace_id,
    });
    expect(result.status).toBe("deleted");
    expect(await count("governed_learning_decision_receipts", receipt.workspace_id)).toBe(0);
  }, 120_000);
});
