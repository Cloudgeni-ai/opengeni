import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  createDb,
  getPreferenceRegistryFullContent,
  getWorkspaceStateAcceptedAttemptGovernance,
  nestedPostgresSqlState,
  withSessionRlsActorContext,
  type DbClient,
} from "../src";
import { preferenceDescriptorSetFixture } from "./helpers/preference-descriptor-sets-fixture";

// Preference snapshots store each descriptor list once per initiating human
// (migration 2082). These tests cover the expand release (sets written, rows
// still carry descriptors) and rows without descriptors, the shape the next
// release writes, simulated here by clearing a row's copy as the superuser.
// They run under the production role posture: a NOSUPERUSER, NOBYPASSRLS app
// role and migration owner, forced RLS and a dedicated schema, so every
// definer and policy is exercised as it runs in production.

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let helpers: ReturnType<typeof preferenceDescriptorSetFixture> | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("preference-descriptor-sets");
  if (!shared && requireRealDatabase) {
    throw new Error("[preference-descriptor-sets] real PostgreSQL is required");
  }
  if (shared) {
    client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
    helpers = preferenceDescriptorSetFixture(shared, client);
  }
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

async function expectSqlState(action: () => Promise<unknown>, state: string) {
  let failure: unknown;
  try {
    await action();
  } catch (error) {
    failure = error;
  }
  expect(nestedPostgresSqlState(failure)).toBe(state);
}

function appSql() {
  return postgres(shared!.appUrl, { max: 1, connection: { search_path: shared!.schema } });
}

describe("preference descriptor sets", () => {
  test("a person's first snapshot under forced RLS creates the set, and later attempts reuse it", async () => {
    if (!shared || !client || !helpers) return;
    const { fixture, seedAttempt, snapshot } = helpers;
    const f = await fixture();
    // First use: no snapshot and no set exist for this person yet. The set's
    // insert must not depend on a visible snapshot naming it.
    const first = await seedAttempt({ ...f, sessionId: f.session.id });
    const firstSnapshot = await snapshot(first);
    expect(firstSnapshot.descriptors).toEqual([]);
    const second = await seedAttempt({ ...f, sessionId: f.session.id });
    const secondSnapshot = await snapshot(second);
    expect(secondSnapshot.descriptorHash).toBe(firstSnapshot.descriptorHash);
    const [sets] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from preference_registry_descriptor_sets
      where account_id = ${f.accountId} and workspace_id = ${f.workspaceId}
        and initiating_human_subject_id = ${f.ownerSubjectId}`;
    expect(sets!.count).toBe(1);
  });

  test("with a saved Skill, every reader returns byte-identical results with and without the row copy", async () => {
    if (!shared || !client || !helpers) return;
    const {
      fixture,
      savePersonalSkill,
      seedAttempt,
      snapshot,
      archiveRows,
      humanArchiveRows,
      clearRowDescriptors,
    } = helpers;
    const f = await fixture();
    const skillBody = "Use the descriptor-set fixture body, with ø and emoji 🧪.";
    const saved = await savePersonalSkill(f, skillBody);
    const first = await seedAttempt({ ...f, sessionId: f.session.id });
    const firstSnapshot = await snapshot(first);
    const second = await seedAttempt({ ...f, sessionId: f.session.id });
    const secondSnapshot = await snapshot(second);
    expect(secondSnapshot.descriptorHash).toBe(firstSnapshot.descriptorHash);
    const descriptor = secondSnapshot.descriptors.find(
      (entry) => entry.stableKey === saved.stableKey,
    );
    expect(descriptor).toBeDefined();

    const [sets] = await shared.admin<{ count: number; descriptors: string }[]>`
      select count(*)::int as count, min(descriptors::text) as descriptors
      from preference_registry_descriptor_sets
      where account_id = ${f.accountId} and workspace_id = ${f.workspaceId}
        and initiating_human_subject_id = ${f.ownerSubjectId}`;
    expect(sets!.count).toBe(1);
    // Expand release: each row still carries its own copy as well, so readers
    // of the previous release read exactly what they read before.
    const rows = await shared.admin<{ copy: string | null }[]>`
      select descriptors::text as copy from preference_registry_snapshots
      where workspace_id = ${f.workspaceId} and session_id = ${f.session.id} order by created_at`;
    expect(rows.map((row) => row.copy)).toEqual([sets!.descriptors, sets!.descriptors]);

    const fullContent = async () =>
      await withSessionRlsActorContext(
        { subjectId: "worker:descriptor-sets", initiatingHumanSubjectId: f.ownerSubjectId },
        async () =>
          getPreferenceRegistryFullContent(
            client!.db,
            helpers!.claims(second),
            descriptor!.retrievalHandle,
          ),
      );
    const governance = async () =>
      await getWorkspaceStateAcceptedAttemptGovernance(client!.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        subjectId: f.ownerSubjectId,
        attemptId: second.attemptId,
      });
    const contentBefore = await fullContent();
    expect(contentBefore.content).toContain(skillBody);
    const governanceBefore = await governance();
    // Under a NOBYPASSRLS definer owner the archive definer's snapshot read
    // is subject to the snapshots' human-only policy. Without a human context
    // the app role's export reads no rows, on the previous release as well;
    // this change keeps that behaviour exactly and does not widen it.
    const archiveBefore = await archiveRows(second);
    const humanArchiveBefore = await humanArchiveRows(f, second);
    expect(humanArchiveBefore).toHaveLength(2);
    expect(humanArchiveBefore.every((row) => row.includes(saved.stableKey))).toBe(true);
    const snapshotBytes = JSON.stringify(secondSnapshot);

    await clearRowDescriptors(secondSnapshot.id);
    const [cleared] = await shared.admin<{ copy: string | null }[]>`
      select descriptors::text as copy from preference_registry_snapshots where id = ${secondSnapshot.id}`;
    expect(cleared!.copy).toBeNull();

    // The worker's snapshot (what the turn's governance renders from) is
    // byte-identical through the definer's existing-winner path.
    expect(JSON.stringify(await snapshot(second))).toBe(snapshotBytes);
    // The archive export, read by the app role, is byte-identical: the row
    // without a copy exports the set's descriptors in the copy's place.
    expect(await archiveRows(second)).toEqual(archiveBefore);
    expect(await humanArchiveRows(f, second)).toEqual(humanArchiveBefore);
    // Governance inspection and full-content retrieval return the same.
    expect(JSON.stringify(await governance())).toBe(JSON.stringify(governanceBefore));
    expect(JSON.stringify(await fullContent())).toBe(JSON.stringify(contentBefore));
    // A handle outside the hydrated list is still not found.
    await expect(
      withSessionRlsActorContext(
        { subjectId: "worker:descriptor-sets", initiatingHumanSubjectId: f.ownerSubjectId },
        async () =>
          getPreferenceRegistryFullContent(client!.db, helpers!.claims(second), "no-such-handle"),
      ),
    ).rejects.toThrow("Preference retrieval handle is not in this attempt snapshot");
  });

  test("a later generation recovers the frozen descriptors of an earlier snapshot without a row copy", async () => {
    if (!shared || !client || !helpers) return;
    const { fixture, savePersonalSkill, seedAttempt, snapshot, clearRowDescriptors } = helpers;
    const f = await fixture();
    await savePersonalSkill(f, "Frozen for recovery.");
    const first = await seedAttempt({ ...f, sessionId: f.session.id });
    const frozen = await snapshot(first);
    expect(frozen.descriptors.length).toBeGreaterThan(0);
    await clearRowDescriptors(frozen.id);
    // A Skill saved after the turn was accepted must not reach its recovery.
    await savePersonalSkill(f, "Saved after acceptance.");
    const recovered = await seedAttempt({
      ...f,
      sessionId: f.session.id,
      turnId: first.turnId,
      generation: 2,
    });
    const next = await snapshot(recovered);
    expect(JSON.stringify(next.descriptors)).toBe(JSON.stringify(frozen.descriptors));
    expect(next.descriptorHash).toBe(frozen.descriptorHash);
    expect(next.truncated).toBe(frozen.truncated);
  });

  test("direct SQL sees a set only as the initiating human and only with a visible snapshot naming it", async () => {
    if (!shared || !client || !helpers) return;
    const { fixture, seedAttempt, snapshot } = helpers;
    const f = await fixture();
    const attempt = await seedAttempt({ ...f, sessionId: f.session.id });
    const frozen = await snapshot(attempt);
    const orphanDescriptors = '[{"orphan": "ø"}]';
    const [orphan] = await shared.admin<{ hash: string }[]>`
      select encode(sha256(convert_to(${orphanDescriptors}::text::jsonb::text, 'UTF8')), 'hex') as hash`;
    await shared.admin`
      insert into preference_registry_descriptor_sets (
        account_id, workspace_id, initiating_human_subject_id, descriptor_hash, descriptors
      ) values (${f.accountId}, ${f.workspaceId}, ${f.ownerSubjectId}, ${orphan!.hash},
        ${orphanDescriptors}::text::jsonb)`;
    const app = appSql();
    try {
      const scoped = async <T>(
        subjectId: string,
        action: (tx: postgres.TransactionSql) => Promise<T>,
      ) =>
        await app.begin(async (tx) => {
          await tx`select
            set_config('opengeni.account_id', ${f.accountId}, true),
            set_config('opengeni.workspace_id', ${f.workspaceId}, true),
            set_config('opengeni.subject_id', ${subjectId}, true),
            set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
          return await action(tx);
        });
      const visible = async (subjectId: string) =>
        await scoped(subjectId, async (tx) => {
          const rows = await tx<{ descriptor_hash: string }[]>`
            select descriptor_hash from preference_registry_descriptor_sets order by descriptor_hash`;
          return rows.map((row) => row.descriptor_hash);
        });
      expect(await visible(f.ownerSubjectId)).toEqual([frozen.descriptorHash]);
      expect(await visible(`user:someone-else-${crypto.randomUUID()}`)).toEqual([]);
      // Without an account and workspace context nothing is visible.
      expect(
        await app.begin(async (tx) => [
          ...(await tx`select descriptor_hash from preference_registry_descriptor_sets`),
        ]),
      ).toEqual([]);
      await expectSqlState(
        () =>
          scoped(
            f.ownerSubjectId,
            (tx) => tx`
              insert into preference_registry_descriptor_sets (
                account_id, workspace_id, initiating_human_subject_id, descriptor_hash, descriptors
              ) values (${f.accountId}, ${f.workspaceId}, ${f.ownerSubjectId}, ${"a".repeat(64)}, '[]')`,
          ),
        "42501",
      );
    } finally {
      await app.end();
    }
  });

  test("sets are immutable, self-verifying and required by rows without a copy", async () => {
    if (!shared || !client || !helpers) return;
    const { fixture, seedAttempt, snapshot } = helpers;
    const f = await fixture();
    const attempt = await seedAttempt({ ...f, sessionId: f.session.id });
    const frozen = await snapshot(attempt);
    await expectSqlState(
      () =>
        shared!.admin`
          update preference_registry_descriptor_sets set descriptors = '[]'
          where workspace_id = ${f.workspaceId}`,
      "55000",
    );
    await expectSqlState(
      () =>
        shared!.admin`
          delete from preference_registry_descriptor_sets where workspace_id = ${f.workspaceId}`,
      "55000",
    );
    // A set whose hash is not the SHA-256 of its descriptors is refused.
    await expectSqlState(
      () =>
        shared!.admin`
          insert into preference_registry_descriptor_sets (
            account_id, workspace_id, initiating_human_subject_id, descriptor_hash, descriptors
          ) values (${f.accountId}, ${f.workspaceId}, ${f.ownerSubjectId}, ${"b".repeat(64)}, '[]')`,
      "23514",
    );
    const second = await seedAttempt({ ...f, sessionId: f.session.id });
    // A row without its copy still needs the canonical hash (validation trigger) ...
    await expectSqlState(
      () =>
        shared!.admin`
          insert into preference_registry_snapshots (
            account_id, workspace_id, session_id, turn_id, attempt_id, execution_generation,
            initiating_human_subject_id, descriptors, descriptor_hash, truncated
          ) values (${f.accountId}, ${f.workspaceId}, ${f.session.id}, ${second.turnId},
            ${second.attemptId}, 1, ${f.ownerSubjectId}, null, ${"c".repeat(64)}, false)`,
      "23514",
    );
    // ... and must name an existing set: the foreign key checks every new row.
    await expectSqlState(
      () =>
        shared!.admin.begin(async (tx) => {
          await tx`alter table preference_registry_snapshots disable trigger preference_registry_snapshots_validate`;
          await tx`
            insert into preference_registry_snapshots (
              account_id, workspace_id, session_id, turn_id, attempt_id, execution_generation,
              initiating_human_subject_id, descriptors, descriptor_hash, truncated
            ) values (${f.accountId}, ${f.workspaceId}, ${f.session.id}, ${second.turnId},
              ${second.attemptId}, 1, ${f.ownerSubjectId}, null, ${"d".repeat(64)}, false)`;
        }),
      "23503",
    );
    // The canonical hash with no copy and an existing set is accepted.
    await shared.admin`
      insert into preference_registry_snapshots (
        account_id, workspace_id, session_id, turn_id, attempt_id, execution_generation,
        initiating_human_subject_id, descriptors, descriptor_hash, truncated
      ) values (${f.accountId}, ${f.workspaceId}, ${f.session.id}, ${second.turnId},
        ${second.attemptId}, 1, ${f.ownerSubjectId}, null, ${frozen.descriptorHash}, false)`;
    expect(await snapshot(second)).toMatchObject({
      descriptorHash: frozen.descriptorHash,
      descriptors: frozen.descriptors,
    });
  });
});
