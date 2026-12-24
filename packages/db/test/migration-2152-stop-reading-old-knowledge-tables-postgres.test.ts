import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import {
  bootstrapWorkspace,
  createDb,
  GovernedLearningActivationConflictError,
  undoGovernedLearningActivation,
  type Database,
  type DbClient,
} from "../src";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

const MIGRATION = "2152_stop_reading_old_knowledge_tables.sql";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const subjectId = "user:stop-reading-old-knowledge";
const source = join(import.meta.dir, "../drizzle");
const HASH = "a".repeat(64);
const OLD_TABLES = [
  "knowledge_change_proposals",
  "knowledge_claim_evidence",
  "knowledge_claim_relations",
  "knowledge_claim_reviews",
  "knowledge_claims",
  "knowledge_document_versions",
  "knowledge_entities",
  "knowledge_entity_aliases",
  "knowledge_facts",
  "knowledge_lifecycle_events",
  "knowledge_operation_receipts",
  "knowledge_providers",
  "knowledge_source_acl_versions",
  "knowledge_source_objects",
  "knowledge_sources",
  "knowledge_sync_runs",
];
/**
 * Routines that go together with the tables: nothing outside this list and the
 * tables' own triggers reads them. Two immutability triggers of receipt tables
 * that stay are replaced when the tables are dropped.
 */
const GO_WITH_THE_TABLES = [
  "activate_governed_learning_decision",
  "activate_human_confirmed_learning_decision",
  "confirm_remember_knowledge_claim",
  "evaluate_governed_learning_proposal",
  "governed_learning_apply_knowledge_review",
  "knowledge_entry_confirm_legacy",
  "knowledge_legacy_version_visible",
  "knowledge_source_sync_lock_authority",
  "materialize_remember_knowledge_memory",
  "reject_governed_learning_decision_receipt_mutation",
  "reject_remember_knowledge_confirmation_receipt_mutation",
  "validate_task_note_knowledge_evidence",
];

type Scope = { accountId: string; workspaceId: string };
type Destination = "preference" | "instruction_policy";
type Activation = {
  scope: Scope;
  receiptId: string;
  claimId: string;
  approvalRevision: number;
  destination: Destination;
};

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let before: string | null = null;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("stop-reading-old-knowledge");
  if (!owned) {
    if (requireRealDatabase) throw new Error("2152 PostgreSQL fixture is unavailable");
    return;
  }
  before = await mkdtemp(join(tmpdir(), "opengeni-2152-"));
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
    accountExternalSource: "stop-reading-old-knowledge-test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Old Knowledge",
    workspaceExternalSource: "stop-reading-old-knowledge-test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Old Knowledge",
    subjectId,
  });
  return { accountId: access.defaultAccountId!, workspaceId: access.defaultWorkspaceId! };
}

/** An automatic activation as the removed evaluator left it, without its foreign rows. */
async function activation(destination: Destination): Promise<Activation> {
  const scope = await workspace();
  const { accountId, workspaceId } = scope;
  const sessionId = crypto.randomUUID();
  const turnId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const proposalId = crypto.randomUUID();
  const claimId = crypto.randomUUID();
  const evidenceId = crypto.randomUUID();
  const decisionId = crypto.randomUUID();
  const receiptId = crypto.randomUUID();
  const destinationId = crypto.randomUUID();
  const revisionId = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  const firstReview = crypto.randomUUID();
  const approval = crypto.randomUUID();
  let approvalRevision = 0;
  const service = `service:governed-learning-activation:${HASH}`;
  const content = "Write short release notes.";
  await owned!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    const [{ hash }] = await tx<[{ hash: string }]>`
      select encode(sha256(convert_to(${content}, 'UTF8')), 'hex') as hash`;
    await tx`
      insert into sessions (id, account_id, workspace_id, initial_message, model, sandbox_backend,
        sandbox_group_id, tool_policy, root_session_id, nested_agent_depth,
        effective_max_nested_agent_depth, nested_agent_depth_policy_source, reasoning_effort,
        latency_mode)
      values (${sessionId}, ${accountId}, ${workspaceId}, 'Remember this', 'test-model', 'none',
        ${sessionId}, ${tx.json({ mode: "workspace_default", inheritedFromSessionId: null })}, ${sessionId}, 0, 1,
        'default', 'low', 'standard')`;
    await tx`
      insert into knowledge_claims (id, account_id, scope_kind, scope_workspace_id, scope_key,
        fact_id, origin, confidence_bps, effective_at, extraction_method, operation_id, input_hash,
        actor_kind, actor_subject_id, initiating_human_subject_id)
      values (${claimId}, ${accountId}, 'workspace', ${workspaceId}, ${`workspace:${workspaceId}:-`},
        ${crypto.randomUUID()}, 'explicit', 9500, now(), 'task-note-promotion-v1', ${claimId},
        ${HASH}, 'human', ${subjectId}, ${subjectId})`;
    const revisions: string[] = [];
    for (const [id, state] of [
      [firstReview, "proposed"],
      [approval, "approved"],
    ] as const) {
      const [review] = await tx<[{ revision: string }]>`
        insert into knowledge_claim_reviews (id, account_id, scope_kind, scope_workspace_id,
          scope_key, claim_id, state, reason, operation_id, input_hash, actor_kind,
          actor_subject_id, initiating_human_subject_id)
        values (${id}, ${accountId}, 'workspace', ${workspaceId}, ${`workspace:${workspaceId}:-`},
          ${claimId}, ${state}, 'Automatic governed-learning activation.', ${id},
          ${HASH}, 'service', ${service}, ${subjectId})
        returning review_revision as revision`;
      revisions.push(review.revision);
    }
    approvalRevision = Number(revisions[1]);
    if (destination === "preference") {
      await tx`
        insert into preference_registry_preferences (id, account_id, stable_key, scope,
          scope_workspace_id, status, active_revision_id, active_revision, active_content_hash,
          activation_version, created_by_subject_id)
        values (${destinationId}, ${accountId}, ${`note-${destinationId.slice(0, 8)}`}, 'workspace',
          ${workspaceId}, 'active', ${revisionId}, 1, ${hash}, 1, ${service})`;
      await tx`
        insert into preference_registry_revisions (id, account_id, preference_id, revision, title,
          description, content, content_hash, conflict_strategy, provenance_source,
          provenance_source_id, trust, created_by_subject_id)
        values (${revisionId}, ${accountId}, ${destinationId}, 1, 'Release notes', 'Length',
          ${content}, ${hash}, 'override', 'knowledge_proposal', ${proposalId},
          'untrusted_proposal', ${service})`;
      await tx`
        insert into preference_registry_events (id, account_id, preference_id, type, version,
          new_revision_id, actor_subject_id, reason)
        values (${eventId}, ${accountId}, ${destinationId}, 'activated', 1, ${revisionId},
          ${service}, 'Automatic governed-learning activation.')`;
      await tx`
        insert into company_brain_preference_proposal_receipts (account_id, workspace_id,
          operation_id, input_hash, knowledge_proposal_id, preference_id, revision_id,
          creation_event_id, session_id, turn_id, attempt_id, execution_generation,
          actor_subject_id, initiating_human_subject_id)
        values (${accountId}, ${workspaceId}, ${crypto.randomUUID()}, ${HASH}, ${proposalId},
          ${destinationId}, ${revisionId}, ${eventId}, ${sessionId}, ${turnId}, ${attemptId}, 1,
          ${service}, ${subjectId})`;
    } else {
      await tx`
        insert into workspace_instruction_policy_revisions (id, account_id, workspace_id, revision,
          kind, scope, content, content_hash, provenance_source, provenance_source_id,
          created_by_subject_id)
        values (${revisionId}, ${accountId}, ${workspaceId}, 1, 'policy', 'global', ${content},
          ${hash}, 'knowledge_proposal', ${proposalId}, ${service})`;
      await tx`
        insert into workspace_instruction_policy_onboarding_proposals (id, operation_id,
          request_fingerprint, account_id, workspace_id, kind, scope, source_id, source_version,
          confidence_bps, baseline_activation_version, draft_revision_id, draft_revision,
          draft_content_hash, created_by_subject_id)
        values (${destinationId}, ${crypto.randomUUID()}, ${HASH}, ${accountId}, ${workspaceId},
          'policy', 'global', ${proposalId}, ${hash}, 9500, 0, ${revisionId}, 1, ${hash},
          ${service})`;
      await tx`
        insert into workspace_instruction_policy_heads (account_id, workspace_id, kind, scope,
          revision_id, revision, content_hash, activation_version)
        values (${accountId}, ${workspaceId}, 'policy', 'global', ${revisionId}, 1, ${hash}, 1)`;
    }
    await tx`
      insert into governed_learning_decision_receipts (id, account_id, workspace_id, operation_id,
        input_hash, session_id, turn_id, attempt_id, execution_generation,
        initiating_human_subject_id, policy_snapshot_id, policy_snapshot_hash,
        policy_activation_version, source_kind, source_id, proposal_id, proposal_input_hash,
        proposal_content_hash, claim_id, claim_input_hash, evidence_id, evidence_input_hash,
        evidence_content_hash, evidence_authority_hash, review_revision, review_state,
        effective_mode, confidence_bps, conflict_count, outcome, reason_codes, automatic_eligible,
        confidence_floor_bps)
      values (${decisionId}, ${accountId}, ${workspaceId}, ${crypto.randomUUID()}, ${HASH},
        ${sessionId}, ${turnId}, ${attemptId}, 1, ${subjectId}, ${crypto.randomUUID()}, ${HASH}, 1,
        'task-note', ${crypto.randomUUID()}, ${proposalId}, ${HASH}, ${HASH}, ${claimId}, ${HASH},
        ${evidenceId}, ${HASH}, ${HASH}, ${HASH}, 1, 'proposed', 'automatic', 9500, 0, 'automatic',
        '{policy_automatic}', true, 8500)`;
    await tx`
      insert into governed_learning_activation_receipts (id, account_id, workspace_id, operation_id,
        input_hash, decision_receipt_id, initiating_human_subject_id, service_actor_subject_id,
        policy_revision_id, policy_hash, policy_activation_version, source_kind, source_id,
        source_authority_hash, proposal_id, claim_id, evidence_id, knowledge_previous_review_id,
        knowledge_previous_review_revision, knowledge_approval_review_id,
        knowledge_approval_review_revision, knowledge_approval_input_hash, destination,
        destination_proposal_id, destination_revision_id, destination_old_version,
        destination_new_content_hash, destination_new_version, destination_event_id, effective_at)
      values (${receiptId}, ${accountId}, ${workspaceId}, ${crypto.randomUUID()}, ${HASH},
        ${decisionId}, ${subjectId}, ${service}, ${crypto.randomUUID()}, ${HASH}, 1, 'task-note',
        ${crypto.randomUUID()}, ${HASH}, ${proposalId}, ${claimId}, ${evidenceId}, ${firstReview},
        ${revisions[0]!}, ${approval}, ${revisions[1]!}, ${HASH}, ${destination}, ${destinationId}, ${revisionId}, 0, ${hash}, 1,
        ${eventId}, now())`;
  });
  return { scope, receiptId, claimId, approvalRevision, destination };
}

async function undo(target: Activation, operationId: string = crypto.randomUUID()) {
  return await undoGovernedLearningActivation(client!.db, {
    caller: { workspaceId: target.scope.workspaceId, subjectId },
    request: { operationId, activationReceiptId: target.receiptId },
  });
}

/**
 * The previous undo locks the claim's review and claim rows, which the policies of those tables
 * allow the database owner only for the claim named in this setting. Without it every undo was
 * refused as superseded where the owner is not a superuser.
 */
async function undoWithOldLocks(target: Activation, operationId: string) {
  return await client!.db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('opengeni.knowledge_legacy_lock_claim', ${target.claimId}, true)`,
    );
    return await undoGovernedLearningActivation(tx as unknown as Database, {
      caller: { workspaceId: target.scope.workspaceId, subjectId },
      request: { operationId, activationReceiptId: target.receiptId },
    });
  });
}

/** What the receipt says apart from the identifiers and times of its own chain. */
function outcome(receipt: Awaited<ReturnType<typeof undo>>) {
  return {
    destination: receipt.destination,
    outcome: receipt.outcome,
    superseded: receipt.superseded,
    destinationOldVersion: receipt.destinationOldVersion,
    destinationNewVersion: receipt.destinationNewVersion,
    destinationActivatedContentHash: receipt.destinationActivatedContentHash,
    destinationRestoredRevisionId: receipt.destinationRestoredRevisionId,
    initiatingHumanSubjectId: receipt.initiatingHumanSubjectId,
    keys: Object.keys(receipt).sort(),
  };
}

async function reviews(target: Activation): Promise<number> {
  const [row] = await owned!.admin<[{ count: number }]>`
    select count(*)::int as count from knowledge_claim_reviews where claim_id = ${target.claimId}`;
  return row.count;
}

describe("2152: nothing reads the old Knowledge tables", () => {
  test("stops while imported document versions remain, then undoes activations without review rows", async () => {
    if (!owned) return;
    const admin = owned.admin;
    const undoneBefore = await activation("preference");
    const undoneAfter = await activation("preference");
    const instructionBefore = await activation("instruction_policy");
    const instructionAfter = await activation("instruction_policy");
    const superseded = await activation("instruction_policy");
    const beforeOperation = crypto.randomUUID();
    await expect(undo(undoneBefore)).rejects.toThrow(GovernedLearningActivationConflictError);
    const receiptBefore = await undoWithOldLocks(undoneBefore, beforeOperation);
    const instructionReceiptBefore = await undoWithOldLocks(instructionBefore, crypto.randomUUID());
    expect(await reviews(undoneBefore)).toBe(3);

    // An installation whose files came from the removed source sync keeps its rule.
    const versionId = crypto.randomUUID();
    const entryId = crypto.randomUUID();
    const scope = undoneBefore.scope;
    const refusal = async () =>
      await migrate(owned!.ownerUrl).then(
        () => "migrated",
        (error: unknown) => String(error),
      );
    await admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        insert into knowledge_entries (id, account_id, origin_workspace_id, scope,
          scope_workspace_id, legacy_document_version_id)
        values (${entryId}, ${scope.accountId}, ${scope.workspaceId}, 'workspace',
          ${scope.workspaceId}, ${versionId})`;
    });
    expect(await refusal()).toContain("still limits who may read 0 files and 1 Knowledge entries");
    await admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        insert into knowledge_document_versions (id, account_id, scope_kind, scope_workspace_id,
          scope_key, source_id, object_id, version_generation, external_version_id, content_sha256,
          ingestion_key, acl_version_id, acl_generation, operation_id, input_hash, actor_kind,
          actor_subject_id, file_id)
        values (${versionId}, ${scope.accountId}, 'workspace', ${scope.workspaceId},
          ${`workspace:${scope.workspaceId}:-`}, ${crypto.randomUUID()}, ${crypto.randomUUID()}, 1,
          '1', ${HASH}, 'imported', ${crypto.randomUUID()}, 1, 'imported', ${HASH}, 'service',
          'service:sync', ${crypto.randomUUID()})`;
    });
    expect(await refusal()).toContain("still limits who may read 1 files and 1 Knowledge entries");
    const [{ applied }] = await admin<[{ applied: boolean }]>`
      select exists(select 1 from schema_migrations where name = ${MIGRATION}) as applied`;
    expect(applied).toBe(false);
    const forced = await admin<{ relforcerowsecurity: boolean }[]>`
      select relforcerowsecurity from pg_class
      where oid in ('knowledge_entries'::regclass, 'knowledge_document_versions'::regclass)`;
    expect(forced.map((row) => row.relforcerowsecurity)).toEqual([true, true]);

    // The statements the documentation gives for that case, run by the database owner.
    const guide = await readFile(join(import.meta.dir, "../../../docs/knowledge.md"), "utf8");
    const release = guide
      .slice(guide.indexOf("### Documents imported by the old Google Drive source sync"))
      .match(/```sql\n([\s\S]*?)```/)![1]!;
    const owner = postgres(owned.ownerUrl, { max: 1 });
    await owner.unsafe(release).finally(() => owner.end());
    const [version] = await admin<[{ file_id: string | null }]>`
      select file_id from knowledge_document_versions where id = ${versionId}`;
    expect(version.file_id).toBeNull();
    const [entry] = await admin<[{ legacy_document_version_id: string | null }]>`
      select legacy_document_version_id from knowledge_entries where id = ${entryId}`;
    expect(entry.legacy_document_version_id).toBeNull();
    await migrate(owned.ownerUrl);
    await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword });

    for (const [target, earlier] of [
      [undoneAfter, receiptBefore],
      [instructionAfter, instructionReceiptBefore],
    ] as const) {
      const operationId = crypto.randomUUID();
      const receipt = await undo(target, operationId);
      expect(outcome(receipt)).toEqual(outcome(earlier));
      expect(receipt.knowledgeRevocationReviewRevision).toBe(target.approvalRevision + 1);
      expect(await reviews(target)).toBe(2);
      expect(await undo(target, operationId)).toEqual(receipt);
      // The same activation can't be undone a second time.
      await expect(undo(target)).rejects.toThrow(GovernedLearningActivationConflictError);
    }
    // A receipt written before the migration still answers its exact retry.
    expect(await undo(undoneBefore, beforeOperation)).toEqual(receiptBefore);

    // Someone changed the instruction since: the undo leaves their text alone.
    await admin`update workspace_instruction_policy_heads set activation_version = 2
      where workspace_id = ${superseded.scope.workspaceId}`;
    await expect(undo(superseded)).rejects.toThrow(GovernedLearningActivationConflictError);
  }, 900_000);

  test("only routines that go with the tables still name them", async () => {
    if (!owned) return;
    const rows = await owned.admin<{ name: string }[]>`
      select distinct p.proname as name from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public', 'opengeni_private')
        and p.prosrc ~ ${`\\m(${OLD_TABLES.join("|")})\\M`}
        and p.proname not like 'scoped_knowledge_%'
      order by 1`;
    expect(rows.map((row) => row.name)).toEqual(GO_WITH_THE_TABLES);
  });

  test("no TypeScript source reads them", async () => {
    // The table definitions, and the readiness lists that say who may use the tables.
    const names = /^packages\/db\/src\/(scoped-knowledge-schema\.ts|runtime-posture\/)/;
    const camel = OLD_TABLES.map((table) =>
      table.replace(/_(\w)/g, (_match, letter: string) => letter.toUpperCase()),
    );
    const mention = new RegExp(`\\b(${[...OLD_TABLES, ...camel].join("|")})\\b`);
    const root = join(import.meta.dir, "../../..");
    const files = new Bun.Glob("{apps,packages}/*/src/**/*.{ts,tsx}");
    const readers: string[] = [];
    let scanned = 0;
    for await (const file of files.scan({ cwd: root })) {
      scanned += 1;
      if (!names.test(file) && mention.test(await Bun.file(join(root, file)).text()))
        readers.push(file);
    }
    expect(scanned).toBeGreaterThan(1_000);
    expect(readers).toEqual([]);
  });
});
