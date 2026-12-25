import { afterAll, beforeAll, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { bootstrapWorkspace, createDb, createSession, type DbClient } from "../src";
import { dropCachedPlans } from "./helpers/owner-posture";

// Twenty-four SECURITY DEFINER routines read (and the claimers update) every
// tenant's rows without opening a capability, or without one that admits
// every table they read. Under the owner posture docs/deployment.md describes
// (NOSUPERUSER NOBYPASSRLS, FORCE RLS) they found nothing: Slack events were
// refused, machines could not enroll, chats were never archived, and so on.
// Each now opens a maintenance claim for its operation
// (owner_rls_maintenance_definers), or its tables admit the owner outright
// (editable_artifact*_owner_read), and the maintenance_claim_* migrations
// replaced the per-operation policies with one registry of what each
// operation may do. These tests call every routine as the restricted runtime
// role, under that owner and under one that bypasses row security
// (production's), and require the same answer from both, no leftover claim,
// and no write at all under production's owner. Removing a workspace member
// likewise left the member's pins and drafts behind (member_removal_*), and
// the editable artifact projection trigger, deferred to commit, found no
// artifact to check a write against.

let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;

const SCHEMA = "definer_rls_data";

// Tables the fixtures write directly. Their CHECK constraints are dropped in
// this test's own database: the routines' answers depend on the rows they
// find, not on the checks those rows passed (foreign keys and triggers are
// skipped the same way, with session_replication_role = replica).
const SEEDED = [
  "connections",
  "slack_installation_bindings",
  "slack_interactions",
  "editable_artifacts",
  "editable_artifact_blob_refs",
  "editable_artifact_snapshots",
  "editable_artifact_materialization_jobs",
  "device_enrollment_requests",
  "sessions",
  "session_turns",
  "session_turn_attempts",
  "session_attempt_interruptions",
  "sandbox_leases",
  "sandbox_lease_holders",
  "browser_sessions",
  "browser_session_associations",
  "files",
  "file_uploads",
  "session_attempt_tool_catalogs",
  "session_attempt_model_context_snapshots",
  "workspace_content_blobs",
  "video_generation_operations",
  "session_title_operations",
  "retained_screenshot_artifacts",
  "credit_ledger_account_totals",
  "credit_ledger_entries",
  "billing_auto_top_up_settings",
  "billing_auto_top_up_operations",
];

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase(
    "owner-rls-maintenance-definers",
    SCHEMA,
  );
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
  const checks = await shared.admin<{ table: string; name: string }[]>`
    select conrelid::regclass::text as table, conname as name from pg_constraint
    where contype = 'c' and connamespace = ${SCHEMA}::regnamespace
      and conrelid = any(${SEEDED.map((table) => `${SCHEMA}.${table}`)}::regclass[])`;
  for (const { table, name } of checks) {
    await shared.admin.unsafe(`alter table ${table} drop constraint "${name}"`);
  }
  // Granted to the runtime by a later release (DEFERRED_RUNTIME_PRIVATE_ROUTINES).
  await shared.admin.unsafe(`grant execute on function
    opengeni_private.workspace_content_garbage_candidates_v1(integer),
    opengeni_private.due_auto_top_up_accounts_v1(boolean, uuid, integer) to opengeni_app`);
}, 300_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

class Rollback extends Error {}

/**
 * Run `body` in one transaction that the restricted runtime role starts, then
 * roll it back so each owner posture finds the same fixtures. The body may
 * RESET ROLE to read the transaction's own effects as the superuser.
 */
async function rolledBack<T>(body: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  let result: T | undefined;
  await shared.admin
    .begin(async (tx) => {
      await dropCachedPlans(tx);
      // The runtime's own protocol marker (lossless-json.ts); session reads need it.
      await tx`set local application_name = 'opengeni-lossless-v1-session-variable-sets-v1'`;
      await tx`set local role opengeni_app`;
      result = await body(tx);
      throw new Rollback();
    })
    .catch((error) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return result as T;
}

/**
 * Run `body` once per owner posture, ending without BYPASSRLS as the harness
 * set it up. `body` drops the cached plans of each connection it reuses.
 */
async function underEachPosture<T>(
  body: () => Promise<T>,
): Promise<Record<"nobypassrls" | "bypassrls", T>> {
  const results: Partial<Record<"nobypassrls" | "bypassrls", T>> = {};
  try {
    for (const posture of ["nobypassrls", "bypassrls"] as const) {
      await shared.admin.unsafe(`alter role "${shared.ownerRole}" ${posture}`);
      results[posture] = await body();
    }
  } finally {
    await shared.admin.unsafe(`alter role "${shared.ownerRole}" nobypassrls`);
  }
  return results as Record<"nobypassrls" | "bypassrls", T>;
}

type Column = { name: string; udt: string; required: boolean };
const columns = new Map<string, Column[]>();

/**
 * Insert one row, filling every other NOT NULL column without a default with
 * a placeholder of its type.
 */
async function seed(
  tx: postgres.TransactionSql,
  table: string,
  values: Record<string, unknown>,
): Promise<void> {
  let known = columns.get(table);
  if (!known) {
    known = [
      ...(await tx<Column[]>`
        select column_name as name, udt_name as udt,
          (is_nullable = 'NO' and column_default is null and is_generated = 'NEVER'
            and is_identity = 'NO') as required
        from information_schema.columns
        where table_schema = ${SCHEMA} and table_name = ${table}`),
    ];
    if (known.length === 0) throw new Error(`unknown fixture table ${table}`);
    columns.set(table, known);
  }
  const row: Record<string, unknown> = { ...values };
  for (const column of known) {
    if (!(column.name in row) && column.required) row[column.name] = placeholder(column.udt);
    const value = row[column.name];
    if (
      (column.udt === "jsonb" || column.udt === "json") &&
      value !== null &&
      value !== undefined
    ) {
      row[column.name] = tx.json(value as never);
    }
  }
  for (const name of Object.keys(row)) {
    if (!known.some((column) => column.name === name)) throw new Error(`${table}.${name}?`);
  }
  await tx`insert into ${tx(table)} ${tx(row as never)}`;
}

function placeholder(udt: string): unknown {
  if (udt.startsWith("_")) return [];
  switch (udt) {
    case "uuid":
      return crypto.randomUUID();
    case "int2":
    case "int4":
    case "int8":
    case "numeric":
    case "float4":
    case "float8":
      return 1;
    case "bool":
      return false;
    case "timestamptz":
    case "timestamp":
    case "date":
      return new Date();
    case "jsonb":
    case "json":
      return {};
    case "bytea":
      return Buffer.from("x");
    default:
      // Unique, for the text columns with a unique index.
      return `x-${crypto.randomUUID()}`;
  }
}

const hex = (length: number) => crypto.getRandomValues(new Uint8Array(length / 2)).toHex();
const past = () => new Date(Date.now() - 60 * 60_000);
const future = () => new Date(Date.now() + 60 * 60_000);

type Tenant = Awaited<ReturnType<typeof tenant>>;

/**
 * One tenant with a row for every routine to find. Rows the runtime has no
 * path to create here are written directly, skipping foreign keys, triggers
 * and checks.
 */
async function tenant(name: string) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "owner-rls-maintenance-definers",
    accountExternalId: `account-${suffix}`,
    accountName: name,
    workspaceExternalSource: "owner-rls-maintenance-definers",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: name,
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const accountId = grant.accountId;
  const workspaceId = grant.workspaceId!;
  const chat = async () =>
    (
      await createSession(client.db, {
        accountId,
        workspaceId,
        initialMessage: "initial",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      })
    ).id;
  // A live chat with its queued first turn, an archived chat, a chat whose
  // content was stored away, and a chat waiting for recovery.
  const live = await chat();
  const archived = await chat();
  const stored = await chat();
  const recovering = await chat();
  const scope = { account_id: accountId, workspace_id: workspaceId };
  const t = {
    accountId,
    workspaceId,
    live,
    turn: crypto.randomUUID(),
    archived,
    stored,
    recovering,
    slackTeam: `T${hex(10)}`,
    slackConnection: crypto.randomUUID(),
    routeKey: `route-${suffix}`,
    artifact: hex(32),
    job: hex(32),
    deviceCode: `device-${suffix}`,
    userCode: `user-${suffix}`,
    warmGroup: crypto.randomUUID(),
    coldGroup: crypto.randomUUID(),
    upload: crypto.randomUUID(),
    uploadFile: crypto.randomUUID(),
    screenshot: crypto.randomUUID(),
    video: crypto.randomUUID(),
    title: crypto.randomUUID(),
    toolCatalogAttempt: crypto.randomUUID(),
    snapshotAttempt: crypto.randomUUID(),
    compactedAttempt: crypto.randomUUID(),
  };
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    // The live chat's first turn is queued; the recovering chat's waits
    // for recovery.
    const turn = { id: t.turn };
    const recoveringTurn = { id: crypto.randomUUID() };
    for (const [id, session, status] of [
      [turn.id, live, "queued"],
      [recoveringTurn.id, recovering, "recovering"],
    ] as const) {
      await seed(tx, "session_turns", {
        ...scope,
        id,
        session_id: session,
        status,
        active_attempt_id: null,
      });
    }

    // Slack: an installed team, and a chat's thread.
    await seed(tx, "connections", {
      ...scope,
      id: t.slackConnection,
      provider_domain: "slack.com",
      kind: "app_install",
      status: "active",
      subject_id: null,
      credential_encrypted: "x",
      version: 1,
      verified_install_at: new Date(),
      verified_install_version: 1,
      metadata: {
        credentialRole: "opengeni_slack_bot",
        slackTeamId: t.slackTeam,
        botId: `B${suffix}`,
        botUserId: `U${suffix}`,
      },
    });
    await seed(tx, "slack_installation_bindings", {
      ...scope,
      connection_id: t.slackConnection,
      slack_team_id: t.slackTeam,
      slack_team_name: name,
      bot_id: `B${suffix}`,
      bot_user_id: `U${suffix}`,
      bot_display_name: "bot",
      state: "active",
    });
    await seed(tx, "slack_interactions", {
      ...scope,
      connection_id: t.slackConnection,
      slack_team_id: t.slackTeam,
      slack_channel_id: "C1",
      slack_thread_ts: `${Date.now()}.000`,
      route_key: t.routeKey,
      triggering_provider_event_id: `event-${suffix}`,
      owning_subject_id: "subject",
      visibility: "workspace",
      session_reservation_id: live,
      session_id: live,
    });

    // A document export waiting to run.
    const blob = hex(32);
    const snapshot = hex(32);
    const stateHash = `sha256:${hex(64)}`;
    const contentHash = `sha256:${hex(64)}`;
    const mime = "application/vnd.opengeni.editable-artifact-snapshot";
    await seed(tx, "editable_artifacts", {
      ...scope,
      id: t.artifact,
      modality: "document",
      title: "document",
      state_hash: stateHash,
      created_by_subject_id: "subject",
      authorization_revision: 1,
    });
    await seed(tx, "editable_artifact_blob_refs", {
      ...scope,
      id: blob,
      artifact_id: t.artifact,
      kind: "snapshot",
      object_reference: `blob-${suffix}`,
      byte_size: 10,
      content_hash: contentHash,
      mime_type: mime,
    });
    await seed(tx, "editable_artifact_snapshots", {
      ...scope,
      id: snapshot,
      artifact_id: t.artifact,
      blob_ref_id: blob,
      covered_head_sequence: 0,
      state_hash: stateHash,
      byte_size: 10,
      content_hash: contentHash,
      mime_type: mime,
      modality: "document",
    });
    await seed(tx, "editable_artifact_materialization_jobs", {
      ...scope,
      id: t.job,
      artifact_id: t.artifact,
      input_snapshot_id: snapshot,
      target_head_sequence: 0,
      state_hash: stateHash,
      state: "pending",
      attempt_count: 0,
      lease_owner: null,
      lease_expires_at: null,
      format: "pdf",
    });

    // A machine enrolling.
    await seed(tx, "device_enrollment_requests", {
      ...scope,
      device_code: t.deviceCode,
      user_code: t.userCode,
      status: "pending",
      expires_at: future(),
    });

    // Chats: one archived a minute ago (its sandbox kept cold), one whose
    // turn waits for recovery.
    await tx`update sessions set archived_at = now() - interval '1 minute', status = 'idle',
        active_turn_id = null, sandbox_group_id = ${t.coldGroup}::uuid
      where id = ${archived}::uuid`;
    await tx`update sessions set archived_at = now() - interval '1 day', status = 'idle',
        active_turn_id = null, content_archive_state = 'archived',
        content_archive_started_at = now() - interval '1 day'
      where id = ${stored}::uuid`;
    const attempt = crypto.randomUUID();
    await tx`update sessions set status = 'recovering', active_turn_id = ${recoveringTurn.id}::uuid
      where id = ${recovering}::uuid`;
    await seed(tx, "session_turn_attempts", {
      ...scope,
      id: attempt,
      session_id: recovering,
      turn_id: recoveringTurn.id,
      state: "closed",
      outcome: "interrupted_recoverable",
      quiesced_at: null,
    });
    await seed(tx, "session_attempt_interruptions", {
      ...scope,
      session_id: recovering,
      attempt_id: attempt,
      state: "settled",
    });

    // Sandboxes: one warm and idle, one cold behind the archived chat.
    for (const [group, liveness] of [
      [t.warmGroup, "warm"],
      [t.coldGroup, "cold"],
    ] as const) {
      await seed(tx, "sandbox_leases", {
        ...scope,
        sandbox_group_id: group,
        backend: "modal",
        liveness,
        turn_holders: 0,
        expires_at: future(),
      });
    }

    // An expired upload, and a retained screenshot queued for cleanup.
    await seed(tx, "files", {
      ...scope,
      id: t.uploadFile,
      object_key: `upload-${suffix}`,
      status: "pending",
    });
    await seed(tx, "file_uploads", {
      ...scope,
      id: t.upload,
      file_id: t.uploadFile,
      status: "pending",
      expires_at: past(),
    });
    await seed(tx, "files", { ...scope, id: t.screenshot, object_key: `screenshot-${suffix}` });
    await seed(tx, "retained_screenshot_artifacts", {
      ...scope,
      artifact_id: t.screenshot,
      session_id: live,
      status: "cleanup_queued",
      cleanup_reason: "orphaned",
      media_type: "image/png",
      retention_expires_at: past(),
    });

    // Chat content to compact and collect.
    const content = { session_id: live, turn_id: turn.id };
    await seed(tx, "session_attempt_tool_catalogs", {
      ...scope,
      ...content,
      attempt_id: t.toolCatalogAttempt,
      content_refs: null,
    });
    await seed(tx, "session_attempt_model_context_snapshots", {
      ...scope,
      ...content,
      attempt_id: t.snapshotAttempt,
      content_refs: null,
    });
    await seed(tx, "session_attempt_model_context_snapshots", {
      ...scope,
      ...content,
      attempt_id: t.compactedAttempt,
      content_refs: { v: 1 },
    });
    // A value the workspace's sessions share, for the workspace collector.
    await seed(tx, "workspace_content_blobs", { ...scope, digest: hex(64), value: { v: 1 } });

    // A video generation and a chat title due for reconciliation.
    await seed(tx, "video_generation_operations", {
      ...scope,
      id: t.video,
      status: "accepted",
      next_reconcile_at: past(),
      reconcile_lease_owner: null,
      reconcile_lease_expires_at: null,
      reconcile_revision: 0,
    });
    await seed(tx, "session_title_operations", {
      ...scope,
      id: t.title,
      session_id: live,
      source_turn_id: turn.id,
      state: "pending",
      workflow_retry_at: past(),
      holder_id: null,
      leased_until: null,
    });

    // A credit grant not yet totalled.
    await tx`insert into credit_ledger_account_totals (account_id, ready, balance_micros)
      values (${accountId}::uuid, false, 0)
      on conflict (account_id) do update set ready = false, balance_micros = 0`;
    await seed(tx, "credit_ledger_entries", {
      account_id: accountId,
      amount_micros: 1_000_000,
      type: "grant",
      idempotency_key: `grant-${suffix}`,
    });

    // Automatic top-up with a card, and a payment whose notice is still owed.
    await seed(tx, "billing_auto_top_up_settings", {
      account_id: accountId,
      enabled: true,
      payment_method_id: `pm_${suffix}`,
    });
    await seed(tx, "billing_auto_top_up_operations", {
      account_id: accountId,
      state: "succeeded",
      payment_intent_id: `pi_${suffix}`,
      charged_at: past(),
      completed_at: past(),
    });
  });
  return t;
}

let tenants: { a: Tenant; b: Tenant } | undefined;
async function fixtures() {
  tenants ??= { a: await tenant("A"), b: await tenant("B") };
  return tenants;
}

type Call = {
  /** The routine (opengeni_private.<name>) this call runs. */
  routine: string;
  /** Runs before the call, as the runtime role in the same transaction. */
  setup?: string;
  sql: string;
  /** It writes anyway (a claimer), so only its capability writes are compared. */
  writes?: boolean;
  /** Its tables admit the owner outright, so it needs and opens no claim. */
  ownerReads?: boolean;
};

/** Every fixed routine's call, as SQL the runtime role runs, with stable columns. */
function calls({ a, b }: { a: Tenant; b: Tenant }): Call[] {
  const ids = (rows: string[]) => rows.map((id) => `'${id}'::uuid`).join(", ");
  const workspaces = `workspace_id in (${ids([a.workspaceId, b.workspaceId])})`;
  return [
    {
      routine: "resolve_slack_installation",
      sql: `select account_id::text, workspace_id::text, connection_id::text
        from opengeni_private.resolve_slack_installation('${a.slackTeam}')`,
    },
    {
      // Tenant B installing tenant A's team.
      routine: "inspect_slack_installation_binding",
      setup: `select set_config('opengeni.account_id', '${b.accountId}', true),
        set_config('opengeni.workspace_id', '${b.workspaceId}', true)`,
      sql: `select outcome, connection_id::text
        from opengeni_private.inspect_slack_installation_binding('${a.slackTeam}', 'B', 'U')`,
    },
    {
      routine: "resolve_slack_interaction_tenancy",
      sql: `select account_id::text, workspace_id::text, interaction_id::text
        from opengeni_private.resolve_slack_interaction_tenancy(
          '${a.slackConnection}'::uuid, '${a.routeKey}')`,
      writes: true,
    },
    {
      routine: "resolve_slack_interaction_tenancy",
      sql: `select account_id::text, workspace_id::text, interaction_id::text
        from opengeni_private.resolve_slack_interaction_tenancy(
          '${b.accountId}'::uuid, '${b.slackConnection}'::uuid, '${b.routeKey}')`,
      writes: true,
    },
    {
      routine: "claim_editable_artifact_materializations",
      // Only the materializer's own role may call it; a definer runs as its
      // owner whoever calls it. The artifacts and snapshots it reads admit
      // the owner outright (editable_artifact*_owner_read), as its other tables already did.
      setup: "reset role",
      sql: `select account_id::text, workspace_id::text, artifact_id, job_id, attempt_count
        from opengeni_private.claim_editable_artifact_materializations(
          'owner', 60000, 10, '${SCHEMA}')
        order by job_id`,
      writes: true,
      ownerReads: true,
    },
    {
      routine: "resolve_device_enrollment_request",
      sql: `select account_id::text, workspace_id::text
        from opengeni_private.resolve_device_enrollment_request('${a.deviceCode}')`,
    },
    {
      routine: "resolve_pending_device_enrollment_by_user_code",
      sql: `select account_id::text, workspace_id::text
        from opengeni_private.resolve_pending_device_enrollment_by_user_code('${b.userCode}')`,
    },
    {
      routine: "session_archive_candidates",
      sql: `select session_id::text from opengeni_private.session_archive_candidates(3600, 100)
        where ${workspaces} order by 1`,
    },
    {
      routine: "session_archive_unfinished",
      sql: `select session_id::text, state
        from opengeni_private.session_archive_unfinished(300, 100)
        where ${workspaces} order by 1`,
    },
    {
      routine: "list_meterable_warm_leases",
      sql: `select sandbox_group_id::text from opengeni_private.list_meterable_warm_leases()
        where ${workspaces} order by 1`,
    },
    {
      routine: "cold_sandboxes_of_archived_chats_v1",
      sql: `select sandbox_group_id::text
        from opengeni_private.cold_sandboxes_of_archived_chats_v1(0, null, null, 1000)
        where ${workspaces} order by 1`,
    },
    {
      routine: "claim_expired_file_upload_cleanup",
      sql: `select upload_id::text, file_id::text, object_key
        from opengeni_private.claim_expired_file_upload_cleanup(0, 0, 100)
        where ${workspaces} order by 1`,
      writes: true,
    },
    {
      routine: "claim_retained_screenshot_maintenance",
      sql: `select action, artifact_id::text, object_key, cleanup_reason
        from opengeni_private.claim_retained_screenshot_maintenance(0, 0, 100)
        where ${workspaces} order by 2`,
      writes: true,
    },
    {
      routine: "session_content_compaction_candidates",
      sql: `select attempt_id::text from opengeni_private.session_content_compaction_candidates(
          'tool_catalog', null, 1000)
        where ${workspaces} order by 1`,
    },
    {
      routine: "session_content_compaction_candidates",
      sql: `select attempt_id::text from opengeni_private.session_content_compaction_candidates(
          'model_context_snapshot', null, 1000)
        where ${workspaces} order by 1`,
    },
    {
      routine: "session_content_garbage_candidates_v1",
      sql: `select session_id::text
        from opengeni_private.session_content_garbage_candidates_v1(1000)
        where ${workspaces} order by 1`,
    },
    {
      routine: "claim_video_generation_operations",
      sql: `select operation_id::text
        from opengeni_private.claim_video_generation_operations('owner', 60, 100)
        where ${workspaces} order by 1`,
      writes: true,
    },
    {
      routine: "claim_session_title_workflows",
      sql: `select operation_id::text from opengeni_private.claim_session_title_workflows(100)
        where ${workspaces} order by 1`,
      writes: true,
    },
    {
      routine: "count_queued_turns",
      sql: `select opengeni_private.count_queued_turns()::int as count`,
    },
    {
      routine: "summarize_session_recovery_backlog",
      sql: `select state, count::int, scheduled::int
        from opengeni_private.summarize_session_recovery_backlog() order by 1`,
    },
    {
      routine: "count_session_recovery_backlog",
      sql: `select state, count::int
        from opengeni_private.count_session_recovery_backlog() order by 1`,
    },
    {
      routine: "credit_balance_by_account",
      sql: `select account_id::text, balance_micros::text
        from opengeni_private.credit_balance_by_account()
        where account_id in (${ids([a.accountId, b.accountId])}) order by 1`,
    },
    {
      routine: "workspace_content_garbage_candidates_v1",
      sql: `select workspace_id::text
        from opengeni_private.workspace_content_garbage_candidates_v1(1000)
        where ${workspaces} order by 1`,
    },
    ...[true, false].map((unfinished) => ({
      routine: "due_auto_top_up_accounts_v1",
      sql: `select account_id::text
        from opengeni_private.due_auto_top_up_accounts_v1(${unfinished}, null, 100)
        where account_id in (${ids([a.accountId, b.accountId])}) order by 1`,
    })),
  ];
}

/** Each call's answer, and the claims left in its transaction, one rolled-back transaction each. */
async function answers(list: Call[], prepare?: (tx: postgres.TransactionSql) => Promise<void>) {
  const results: { routine: string; rows: unknown[]; claims: number }[] = [];
  for (const call of list) {
    results.push(
      await rolledBack(async (tx) => {
        if (prepare) await prepare(tx);
        if (call.setup) await tx.unsafe(call.setup);
        const rows = [...(await tx.unsafe(call.sql))];
        await tx`reset role`;
        const [left] = await tx<{ count: number }[]>`
          select count(*)::int as count from opengeni_private.maintenance_claim_capabilities`;
        return { routine: call.routine, rows, claims: left!.count };
      }),
    );
  }
  return results;
}

test("every fixed routine finds the same rows under either owner posture", async () => {
  const { a, b } = await fixtures();
  const list = calls({ a, b });
  const results = await underEachPosture(() => answers(list));
  // Identical answers under production's owner, and no claim outlives a call.
  expect(results.nobypassrls).toEqual(results.bypassrls);
  for (const result of results.nobypassrls) expect(result.claims).toBe(0);
  const rows = Object.fromEntries(
    results.nobypassrls.map((result, index) => [`${index} ${result.routine}`, result.rows]),
  );
  // Before owner_rls_maintenance_definers each of these found nothing (or a wrong answer) under the
  // owner without BYPASSRLS.
  expect(rows).toEqual({
    "0 resolve_slack_installation": [
      { account_id: a.accountId, workspace_id: a.workspaceId, connection_id: a.slackConnection },
    ],
    "1 inspect_slack_installation_binding": [
      { outcome: "conflicting_workspace", connection_id: null },
    ],
    "2 resolve_slack_interaction_tenancy": [
      { account_id: a.accountId, workspace_id: a.workspaceId, interaction_id: expect.any(String) },
    ],
    "3 resolve_slack_interaction_tenancy": [
      { account_id: b.accountId, workspace_id: b.workspaceId, interaction_id: expect.any(String) },
    ],
    "4 claim_editable_artifact_materializations": [a, b]
      .map((t) => ({
        account_id: t.accountId,
        workspace_id: t.workspaceId,
        artifact_id: t.artifact,
        job_id: t.job,
        attempt_count: 1,
      }))
      .sort((x, y) => x.job_id.localeCompare(y.job_id)),
    "5 resolve_device_enrollment_request": [
      { account_id: a.accountId, workspace_id: a.workspaceId },
    ],
    "6 resolve_pending_device_enrollment_by_user_code": [
      { account_id: b.accountId, workspace_id: b.workspaceId },
    ],
    "7 session_archive_candidates": sorted([a.archived, b.archived]).map((session_id) => ({
      session_id,
    })),
    "8 session_archive_unfinished": sorted([a.stored, b.stored]).map((session_id) => ({
      session_id,
      state: "archived",
    })),
    "9 list_meterable_warm_leases": sorted([a.warmGroup, b.warmGroup]).map((sandbox_group_id) => ({
      sandbox_group_id,
    })),
    "10 cold_sandboxes_of_archived_chats_v1": sorted([a.coldGroup, b.coldGroup]).map(
      (sandbox_group_id) => ({ sandbox_group_id }),
    ),
    "11 claim_expired_file_upload_cleanup": [a, b]
      .map((t) => ({ upload_id: t.upload, file_id: t.uploadFile, object_key: expect.any(String) }))
      .sort((x, y) => x.upload_id.localeCompare(y.upload_id)),
    "12 claim_retained_screenshot_maintenance": [a, b]
      .map((t) => ({
        action: "delete",
        artifact_id: t.screenshot,
        object_key: expect.any(String),
        cleanup_reason: "orphaned",
      }))
      .sort((x, y) => x.artifact_id.localeCompare(y.artifact_id)),
    "13 session_content_compaction_candidates": sorted([
      a.toolCatalogAttempt,
      b.toolCatalogAttempt,
    ]).map((attempt_id) => ({ attempt_id })),
    "14 session_content_compaction_candidates": sorted([a.snapshotAttempt, b.snapshotAttempt]).map(
      (attempt_id) => ({ attempt_id }),
    ),
    "15 session_content_garbage_candidates_v1": sorted([a.live, b.live]).map((session_id) => ({
      session_id,
    })),
    "16 claim_video_generation_operations": sorted([a.video, b.video]).map((operation_id) => ({
      operation_id,
    })),
    "17 claim_session_title_workflows": expect.arrayContaining(
      [a.title, b.title].map((operation_id) => ({ operation_id })),
    ),
    "18 count_queued_turns": [{ count: expect.any(Number) }],
    "19 summarize_session_recovery_backlog": [
      { state: "projection_stale", count: 0, scheduled: 0 },
      { state: "quiescence_missing", count: 2, scheduled: 0 },
    ],
    "20 count_session_recovery_backlog": [
      { state: "projection_stale", count: 0 },
      { state: "quiescence_missing", count: 2 },
    ],
    "21 credit_balance_by_account": sorted([a.accountId, b.accountId]).map((account_id) => ({
      account_id,
      balance_micros: "1000000",
    })),
    "22 workspace_content_garbage_candidates_v1": sorted([a.workspaceId, b.workspaceId]).map(
      (workspace_id) => ({ workspace_id }),
    ),
    "23 due_auto_top_up_accounts_v1": sorted([a.accountId, b.accountId]).map((account_id) => ({
      account_id,
    })),
    "24 due_auto_top_up_accounts_v1": sorted([a.accountId, b.accountId]).map((account_id) => ({
      account_id,
    })),
  });
  // Both tenants' first turns are still queued.
  expect((rows["18 count_queued_turns"]![0] as { count: number }).count).toBeGreaterThanOrEqual(2);
}, 180_000);

/**
 * Makes both tenants' chats private to a subject other than the transaction's
 * own, and their files private to that subject, as the superuser; then sets
 * the runtime role back with that other subject. The restrictive visibility
 * policies on sessions and files then hide every fixture row from an owner
 * that does not bypass row security, unless its claim holds the visibility
 * capability.
 */
function privately({ a, b }: { a: Tenant; b: Tenant }) {
  return async (tx: postgres.TransactionSql) => {
    const workspaces = [a.workspaceId, b.workspaceId];
    await tx`reset role`;
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set visibility = 'user_private',
        owner_organization_membership_id = gen_random_uuid(),
        owner_subject_id = 'definer-rls-owner'
      where workspace_id = any(${workspaces}::uuid[])`;
    await tx`update files set private_owner_subject_ids = '{definer-rls-owner}'
      where workspace_id = any(${workspaces}::uuid[])`;
    await tx`set local session_replication_role = origin`;
    await tx`set local role opengeni_app`;
    await tx`select set_config('opengeni.subject_id', 'definer-rls-intruder', true)`;
  };
}

test("the claim sees chats and files private to another subject", async () => {
  const { a, b } = await fixtures();
  const list = calls({ a, b });
  const hide = privately({ a, b });
  // A claim that may read sessions and files, but holds no visibility
  // capability, sees them all until they are private to someone else: the
  // restrictive visibility policies are what hide them.
  const seenBy = (prepare?: (tx: postgres.TransactionSql) => Promise<void>) =>
    rolledBack(async (tx) => {
      if (prepare) await prepare(tx);
      await tx`reset role`;
      await tx`insert into opengeni_private.maintenance_claim_grants (operation, capability)
        values ('definer_rls_probe', ${`select:${SCHEMA}.sessions`}),
          ('definer_rls_probe', ${`select:${SCHEMA}.files`})`;
      await tx.unsafe(`set local role "${shared.ownerRole}"`);
      await tx`select opengeni_private.maintenance_claim_open('definer_rls_probe')`;
      const workspaces = [a.workspaceId, b.workspaceId];
      return [
        ...(await tx<{ sessions: number; files: number }[]>`
          select
            (select count(*)::int from sessions where workspace_id = any(${workspaces}::uuid[]))
              as sessions,
            (select count(*)::int from files where workspace_id = any(${workspaces}::uuid[]))
              as files`),
      ][0]!;
    });
  const open = await seenBy();
  expect(open.sessions).toBeGreaterThan(0);
  expect(open.files).toBeGreaterThan(0);
  expect(await seenBy(hide)).toEqual({ sessions: 0, files: 0 });
  const ordinary = await underEachPosture(() => answers(list));
  const hidden = await underEachPosture(() => answers(list, hide));
  expect(hidden.nobypassrls).toEqual(hidden.bypassrls);
  expect(hidden.nobypassrls).toEqual(ordinary.bypassrls);
  for (const result of hidden.nobypassrls) expect(result.claims).toBe(0);
}, 180_000);

test("the reaper and upload-cleanup claims still find files read only through a chat", async () => {
  const { a, b } = await fixtures();
  const list = calls({ a, b });
  // Every fixture file becomes a recording excerpt of a chat in its
  // workspace. files_read_through_session hides those from sessions that do
  // not apply the read-through rule (an earlier release), but the claims that
  // expire and delete them hold the files visibility capability, so they find
  // exactly what they found before, whichever release calls them.
  const asExcerpts = async (tx: postgres.TransactionSql) => {
    const workspaces = [a.workspaceId, b.workspaceId];
    await tx`reset role`;
    await tx`set local session_replication_role = replica`;
    await tx`update files f set read_through_session_id = (
        select s.id from sessions s where s.workspace_id = f.workspace_id order by s.id limit 1)
      where f.workspace_id = any(${workspaces}::uuid[])`;
    await tx`set local session_replication_role = origin`;
    const [marked] = await tx<{ unmarked: number }[]>`
      select count(*) filter (where read_through_session_id is null)::int as unmarked
      from files where workspace_id = any(${workspaces}::uuid[])`;
    expect(marked!.unmarked).toBe(0);
    await tx`set local role opengeni_app`;
  };
  const ordinary = await underEachPosture(() => answers(list));
  const excerpts = await underEachPosture(() => answers(list, asExcerpts));
  expect(excerpts.nobypassrls).toEqual(excerpts.bypassrls);
  expect(excerpts.nobypassrls).toEqual(ordinary.bypassrls);
}, 180_000);

function sorted(values: string[]) {
  return [...values].sort();
}

const CAPABILITY_TABLES = [
  "opengeni_private.maintenance_claim_capabilities",
  "opengeni_private.session_tenancy_fence_inventory_capabilities",
];

test("no fixed routine writes anything under an owner that bypasses row security", async () => {
  const list = calls(await fixtures());
  await shared.admin.unsafe(`
    create function definer_rls_count_capability() returns trigger language plpgsql as $$
    begin
      perform set_config('definer_rls.capability_writes',
        (coalesce(nullif(current_setting('definer_rls.capability_writes', true), ''), '0')::int + 1)::text,
        true);
      return null;
    end $$;
    ${CAPABILITY_TABLES.map(
      (table) => `create trigger definer_rls_count_capability after insert on ${table}
        for each row execute function definer_rls_count_capability();`,
    ).join("\n")}`);
  // Which calls wrote a capability row (counted by a test trigger in a
  // transaction-local setting, which assigns no transaction id, though each
  // row is deleted again), and which left a read-only call's transaction with
  // a transaction id.
  const writes = async () => {
    const wrote: { routine: string; capability: boolean; xid: boolean | null }[] = [];
    for (const call of list) {
      wrote.push(
        await rolledBack(async (tx) => {
          if (call.setup) await tx.unsafe(call.setup);
          await tx.unsafe(call.sql);
          const [after] = await tx<{ assigned: boolean; count: string | null }[]>`
            select pg_current_xact_id_if_assigned() is not null as assigned,
              current_setting('definer_rls.capability_writes', true) as count`;
          return {
            routine: call.routine,
            capability: Number(after!.count || 0) > 0,
            xid: call.writes ? null : after!.assigned,
          };
        }),
      );
    }
    return wrote;
  };
  let results!: Record<"nobypassrls" | "bypassrls", Awaited<ReturnType<typeof writes>>>;
  try {
    results = await underEachPosture(writes);
  } finally {
    await shared.admin.unsafe(`
      ${CAPABILITY_TABLES.map((table) => `drop trigger definer_rls_count_capability on ${table};`).join("\n")}
      drop function definer_rls_count_capability();`);
  }
  // Production's owner: no claim is written, and the reads stay read-only.
  expect(results.bypassrls).toEqual(
    list.map((call) => ({
      routine: call.routine,
      capability: false,
      xid: call.writes ? null : false,
    })),
  );
  // Without BYPASSRLS every call opens its claim, unless its tables admit the
  // owner outright.
  expect(results.nobypassrls).toEqual(
    list.map((call) => ({
      routine: call.routine,
      capability: !call.ownerReads,
      xid: call.writes ? null : true,
    })),
  );
}, 120_000);

test("a claim admits only its own transaction and the tables its operation is granted", async () => {
  await fixtures();
  const connect = () =>
    postgres(shared.ownerUrl, {
      max: 1,
      onnotice: () => undefined,
      connection: {
        search_path: SCHEMA,
        application_name: "opengeni-lossless-v1-session-variable-sets-v1",
      },
    });
  const owner = connect();
  const other = connect();
  const visible = async (sql: postgres.Sql | postgres.TransactionSql) => {
    const [row] = await sql<{ enrollments: number; sessions: number; bindings: number }[]>`
      select
        (select count(*)::int from device_enrollment_requests) as enrollments,
        (select count(*)::int from sessions) as sessions,
        (select count(*)::int from slack_installation_bindings) as bindings`;
    return row!;
  };
  try {
    const seen = await owner.begin(async (tx) => {
      const [opened] = await tx<{ claim: string | null }[]>`
        select opengeni_private.maintenance_claim_open('device_enrollment')::text as claim`;
      const held = await visible(tx);
      // Another session of the same owner, while the claim is held.
      const elsewhere = await visible(other);
      // An operation with no grant opens nothing and admits nothing.
      const [unknown] = await tx<{ claim: string | null }[]>`
        select opengeni_private.maintenance_claim_open('no_such_operation')::text as claim`;
      return { opened: opened!.claim, held, elsewhere, unknown: unknown!.claim };
    });
    expect(seen.opened).toEqual(expect.any(String));
    expect(seen.held).toEqual({ enrollments: 2, sessions: 0, bindings: 0 });
    expect(seen.elsewhere).toEqual({ enrollments: 0, sessions: 0, bindings: 0 });
    expect(seen.unknown).toBeNull();
    // The committed claim outlives its transaction but admits no later one,
    // even on the same connection (same backend pid).
    expect(await owner.begin((tx) => visible(tx))).toEqual({
      enrollments: 0,
      sessions: 0,
      bindings: 0,
    });
    // Under production's owner it writes nothing and assigns no transaction id.
    await shared.admin.unsafe(`alter role "${shared.ownerRole}" bypassrls`);
    const bypass = await connect();
    try {
      const [row] = await bypass.begin(
        (tx) => tx<{ claim: string | null; assigned: boolean }[]>`
          select opengeni_private.maintenance_claim_open('device_enrollment')::text as claim,
            pg_current_xact_id_if_assigned() is not null as assigned`,
      );
      expect(row).toEqual({ claim: null, assigned: false });
    } finally {
      await bypass.end();
      await shared.admin.unsafe(`alter role "${shared.ownerRole}" nobypassrls`);
    }
  } finally {
    await owner.end();
    await other.end();
    await shared.admin`
      delete from opengeni_private.maintenance_claim_capabilities
      where operation = 'device_enrollment'`;
  }
  // The runtime role can neither open a claim nor grant an operation anything.
  const denied = await rolledBack(async (tx) => {
    const attempt = (statement: string) =>
      tx
        .savepoint((sp) => sp.unsafe(statement))
        .then(
          () => "allowed",
          (error: Error) => error.message,
        );
    return [
      await attempt(`select opengeni_private.maintenance_claim_open('device_enrollment')`),
      await attempt(
        `insert into opengeni_private.maintenance_claim_grants values ('device_enrollment', 'select:${SCHEMA}.sessions')`,
      ),
      await attempt(
        `insert into opengeni_private.maintenance_claim_capabilities
          values (gen_random_uuid(), pg_backend_pid(), pg_current_xact_id(), 'device_enrollment')`,
      ),
    ];
  });
  for (const message of denied) expect(message).toContain("permission denied");
}, 60_000);

test("removing a member reaches the member's own pins and drafts under the visibility capability", async () => {
  const { a } = await fixtures();
  // workspace_membership_removal_command deletes the removed member's pins
  // and drafts while an admin's settings are in force and the session
  // visibility write capability is held (member_removal_*).
  const member = `member-${crypto.randomUUID()}`;
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    const scope = { account_id: a.accountId, workspace_id: a.workspaceId, subject_id: member };
    await seed(tx, "session_pins", { ...scope, session_id: a.live });
    await seed(tx, "new_session_drafts", { ...scope, model: "scripted-model" });
  });
  const owner = postgres(shared.ownerUrl, {
    max: 1,
    onnotice: () => undefined,
    connection: {
      search_path: SCHEMA,
      application_name: "opengeni-lossless-v1-session-variable-sets-v1",
    },
  });
  const removal = (capability: boolean) =>
    owner
      .begin(async (tx) => {
        await tx`select set_config('opengeni.account_id', ${a.accountId}, true),
          set_config('opengeni.workspace_id', ${a.workspaceId}, true),
          set_config('opengeni.subject_id', ${`admin-${crypto.randomUUID()}`}, true)`;
        if (capability) {
          const id = crypto.randomUUID();
          await tx`insert into session_visibility_write_capabilities
            values (pg_backend_pid(), pg_current_xact_id(), ${id}::uuid)`;
          await tx`select set_config('opengeni.session_visibility_write_capability', ${id}, true)`;
        }
        const pins = await tx`delete from session_pins where subject_id = ${member}`;
        const drafts = await tx`delete from new_session_drafts where subject_id = ${member}`;
        const removed = { pins: pins.count, drafts: drafts.count };
        throw Object.assign(new Rollback(), { removed });
      })
      .catch((error) => {
        if (!(error instanceof Rollback)) throw error;
        return (error as Rollback & { removed: { pins: number; drafts: number } }).removed;
      });
  try {
    expect(await removal(false)).toEqual({ pins: 0, drafts: 0 });
    expect(await removal(true)).toEqual({ pins: 1, drafts: 1 });
  } finally {
    await owner.end();
    await shared.admin`delete from session_pins where subject_id = ${member}`;
    await shared.admin`delete from new_session_drafts where subject_id = ${member}`;
  }
}, 60_000);

test("the Slack binding trigger and the browser hold listers see every tenant's rows", async () => {
  const { a, b } = await fixtures();
  // Tenant B installs the Slack team tenant A already has: the connections
  // trigger (sync_slack_installation_binding) must refuse it.
  const install = () =>
    rolledBack(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${b.accountId}, true),
        set_config('opengeni.workspace_id', ${b.workspaceId}, true)`;
      return tx
        .savepoint((sp) =>
          seed(sp, "connections", {
            account_id: b.accountId,
            workspace_id: b.workspaceId,
            provider_domain: "slack.com",
            kind: "app_install",
            status: "active",
            subject_id: null,
            credential_encrypted: "x",
            version: 1,
            verified_install_at: new Date(),
            verified_install_version: 1,
            metadata: {
              credentialRole: "opengeni_slack_bot",
              slackTeamId: a.slackTeam,
              slackTeamName: "B",
              botId: "BSECOND",
              botUserId: "USECOND",
              botDisplayName: "Opengeni",
            },
          }),
        )
        .then(
          () => "installed",
          (error: Error) => error.message,
        );
    });

  // A warm interaction box per tenant, idle by its holder and browser. Tenant
  // A's browser is still used by a chat that is working (an association), so
  // list_idle_interaction_leases keeps it and list_agent_held_browser_sessions
  // renews its hold; tenant B's has none, so it is released.
  const groups = { a: crypto.randomUUID(), b: crypto.randomUUID() };
  const browsers = { a: crypto.randomUUID(), b: crypto.randomUUID() };
  const [liveRow] = await shared.admin<{ status: string }[]>`
    select status from sessions where id = ${a.live}::uuid`;
  const liveStatus = liveRow!.status;
  const idle = new Date(Date.now() - 30 * 60_000);
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    for (const [t, group, associated] of [
      [a, groups.a, true],
      [b, groups.b, false],
    ] as const) {
      const scope = { account_id: t.accountId, workspace_id: t.workspaceId };
      const lease = crypto.randomUUID();
      const browser = browsers[associated ? "a" : "b"];
      await seed(tx, "sandbox_leases", {
        ...scope,
        id: lease,
        sandbox_group_id: group,
        backend: "modal",
        liveness: "warm",
        instance_id: `instance-${group}`,
        expires_at: future(),
        rotation_requested_at: null,
        archive_capture_id: null,
        unobservable_command_drain_ids: null,
        reaper_hold_until: null,
        holders_changed_at: past(),
      });
      await seed(tx, "sandbox_lease_holders", {
        ...scope,
        lease_id: lease,
        kind: "interaction",
        holder_id: `browser-session:${browser}`,
        last_heartbeat_at: past(),
      });
      await seed(tx, "browser_sessions", {
        ...scope,
        id: browser,
        lifecycle: "active",
        controller_generation: "controller",
        last_used_at: idle,
        controller_heartbeat_at: null,
      });
      if (associated) {
        await tx`update sessions set status = 'running' where id = ${t.live}::uuid`;
        await seed(tx, "browser_session_associations", {
          ...scope,
          browser_session_id: browser,
          session_id: t.live,
          relationship: "using",
        });
      }
    }
  });
  const listed = () =>
    rolledBack(async (tx) => {
      // Only the worker's maintenance role may call it.
      await tx`reset role`;
      const rows = await tx<{ sandbox_group_id: string }[]>`
        select sandbox_group_id::text from opengeni_private.list_idle_interaction_leases(100, 900000)
        where sandbox_group_id = any(${[groups.a, groups.b]}::uuid[])`;
      return rows.map((row) => row.sandbox_group_id);
    });
  const held = () =>
    rolledBack(async (tx) => {
      await tx`reset role`;
      const rows = await tx<{ browser_session_id: string }[]>`
        select browser_session_id::text
        from opengeni_private.list_agent_held_browser_sessions(1000, 3600000)
        where browser_session_id = any(${[browsers.a, browsers.b]}::uuid[])`;
      return rows.map((row) => row.browser_session_id);
    });

  // The deferred editable artifact projection trigger checks a write against
  // the artifact's own rows at commit, with no tenant scope set; the owner
  // reads them outright (editable_artifact*_owner_read). The runtime role still reads none.
  const artifactTables = [
    "editable_artifacts",
    "editable_artifact_snapshots",
    "editable_artifact_transactions",
  ];
  const owner = postgres(shared.ownerUrl, {
    max: 1,
    onnotice: () => undefined,
    connection: { search_path: SCHEMA },
  });
  const artifactRows = async () => {
    await dropCachedPlans(owner);
    const [ownerRow] = await owner<{ artifacts: number }[]>`
      select count(*)::int as artifacts from editable_artifacts
      where id = any(${[a.artifact, b.artifact]})`;
    const runtime = await rolledBack(async (tx) => {
      const counts: number[] = [];
      for (const table of artifactTables) {
        const [row] = await tx<
          { count: number }[]
        >`select count(*)::int as count from ${tx(table)}`;
        counts.push(row!.count);
      }
      return counts;
    });
    return { owner: ownerRow!.artifacts, runtime };
  };

  try {
    const results = await underEachPosture(async () => ({
      install: await install(),
      listed: await listed(),
      held: await held(),
      artifacts: await artifactRows(),
    }));
    expect(results.nobypassrls).toEqual(results.bypassrls);
    expect(results.nobypassrls).toEqual({
      install: expect.stringContaining("Slack team already bound or quarantined"),
      listed: [groups.b],
      held: [browsers.a],
      artifacts: { owner: 2, runtime: [0, 0, 0] },
    });
    const policies = await shared.admin<{ table: string; roles: string[]; expression: string }[]>`
      select c.relname as table,
        array(select pg_get_userbyid(role) from unnest(p.polroles) role) as roles,
        pg_get_expr(p.polqual, p.polrelid) as expression
      from pg_policy p join pg_class c on c.oid = p.polrelid
      where c.relnamespace = ${SCHEMA}::regnamespace and c.relname = any(${artifactTables})
        and p.polname = 'editable_artifact_materializer_owner' and p.polcmd = 'r'
      order by 1`;
    expect([...policies]).toEqual(
      [...artifactTables]
        .sort()
        .map((table) => ({ table, roles: [shared.ownerRole], expression: "true" })),
    );
  } finally {
    await owner.end();
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set status = ${liveStatus} where id = ${a.live}::uuid`;
    });
  }
}, 120_000);

/** The registry, the claim policies and the fixed routines, as the catalog has them. */
async function mechanism() {
  const owner = shared.ownerRole;
  return {
    grants: [
      ...(await shared.admin<{ operation: string; capability: string }[]>`
        select operation, capability from opengeni_private.maintenance_claim_grants
        order by 1, 2`),
    ],
    policies: [
      ...(await shared.admin<
        {
          table: string;
          policy: string;
          command: string;
          permissive: boolean;
          roles: string[];
          expression: string;
        }[]
      >`
        select c.relname as table, p.polname as policy, p.polcmd::text as command,
          p.polpermissive as permissive,
          array(select pg_get_userbyid(role) from unnest(p.polroles) role order by 1) as roles,
          pg_get_expr(coalesce(p.polqual, p.polwithcheck), p.polrelid) as expression
        from pg_policy p join pg_class c on c.oid = p.polrelid
        where c.relnamespace = ${SCHEMA}::regnamespace
          and pg_get_expr(coalesce(p.polqual, p.polwithcheck), p.polrelid)
            like '%maintenance_claim_active%'
        order by 1, 2`),
    ],
    routines: [
      ...(await shared.admin<{ signature: string; definition: string; owner: string }[]>`
        select p.oid::regprocedure::text as signature, pg_get_functiondef(p.oid) as definition,
          pg_get_userbyid(p.proowner) as owner
        from pg_proc p where p.pronamespace = 'opengeni_private'::regnamespace
          and (p.prosrc like '%maintenance_claim_open%'
            or p.proname in ('maintenance_claim_active', 'maintenance_claim_open'))
        order by 1`),
    ],
    constraints: [
      ...(await shared.admin<{ name: string; definition: string }[]>`
        select conname::text as name, pg_get_constraintdef(oid) as definition from pg_constraint
        where conrelid = 'opengeni_private.maintenance_claim_capabilities'::regclass
          and contype = 'c'
        order by 1`),
    ],
    indexes: [
      ...(await shared.admin<{ definition: string }[]>`
        select pg_get_indexdef(indexrelid) as definition from pg_index
        where indrelid = 'opengeni_private.maintenance_claim_capabilities'::regclass
        order by 1`),
    ].map((index) => index.definition),
    owner,
  };
}

test("one owner-only policy per table and command tests the registry", async () => {
  const before = await mechanism();
  // An operation is a name, never a capability string, and every
  // maintenance_claim_active call finds its transaction's claims by index.
  expect(before.constraints).toEqual([
    {
      name: "maintenance_claim_capabilities_operation_format",
      definition: "CHECK ((operation ~ '^[a-z][a-z0-9_]*$'::text))",
    },
  ]);
  expect(before.indexes).toContainEqual(
    expect.stringContaining("USING btree (backend_pid, transaction_id)"),
  );
  await expect(
    rolledBack(async (tx) => {
      await tx`reset role`;
      await tx`insert into opengeni_private.maintenance_claim_capabilities
        values (gen_random_uuid(), pg_backend_pid(), pg_current_xact_id(),
          ${`select:${SCHEMA}.sessions`})`;
    }),
  ).rejects.toThrow(/maintenance_claim_capabilities_operation_format/);
  const capability = new RegExp(
    `^\\( SELECT opengeni_private\\.maintenance_claim_active\\(\\(CURRENT_USER\\)::text, '(select|insert|update|delete):${SCHEMA}\\.([a-z_0-9]+)'::text\\) AS maintenance_claim_active\\)$`,
  );
  const commands: Record<string, string> = { select: "r", insert: "a", update: "w", delete: "d" };
  const claimPolicies = before.policies.filter((policy) =>
    policy.policy.startsWith("zz_maintenance_claim_"),
  );
  // Every command a grant names on a table has its policy there, binding the
  // owner alone, testing exactly that capability.
  for (const grant of before.grants) {
    expect(grant.capability).toMatch(/^(select|insert|update|delete|visibility):[^:]+$/);
    const [command, relation] = grant.capability.split(":") as [string, string];
    const table = relation.slice(SCHEMA.length + 1);
    expect(relation).toBe(`${SCHEMA}.${table}`);
    if (command === "visibility") continue;
    expect(claimPolicies).toContainEqual({
      table,
      policy: `zz_maintenance_claim_${command}`,
      command: commands[command]!,
      permissive: true,
      roles: [before.owner],
      expression: `( SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, '${grant.capability}'::text) AS maintenance_claim_active)`,
    });
  }
  // ...and no policy tests a capability nothing grants.
  for (const policy of claimPolicies) {
    const [, command, table] = capability.exec(policy.expression) ?? [];
    expect(policy.policy).toBe(`zz_maintenance_claim_${command}`);
    expect(before.grants.map((grant) => grant.capability)).toContain(
      `${command}:${SCHEMA}.${table}`,
    );
  }
  // No per-operation permissive policy is left. The titles reader keeps its
  // own policy, whose test also reads the event's type.
  const others = before.policies.filter(
    (policy) => !policy.policy.startsWith("zz_maintenance_claim_"),
  );
  // Only the owner can hold a claim, so it binds the owner alone.
  for (const policy of others.filter((candidate) => candidate.permissive)) {
    expect([policy.table, policy.policy, policy.roles]).toEqual([
      "session_events",
      "maintenance_titles_select",
      [before.owner],
    ]);
  }
  // The restrictive visibility policies test one capability each. Those
  // added to a per-row test put it first, for the owner alone.
  for (const policy of others.filter((candidate) => !candidate.permissive)) {
    expect(["sessions", "files", "session_title_operations"]).toContain(policy.table);
    expect(policy.expression).toContain(`'visibility:${SCHEMA}.${policy.table}'::text`);
    expect(policy.expression.match(/maintenance_claim_active\(/g)).toHaveLength(1);
    if (policy.table !== "sessions") {
      expect(policy.expression.replace(/^\(+/, "")).toStartWith(
        `CURRENT_USER = '${before.owner}'::name) AND ( SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, 'visibility:${SCHEMA}.${policy.table}'::text)`,
      );
    }
  }
  expect(others.filter((policy) => !policy.permissive).map((policy) => policy.policy)).toEqual(
    expect.arrayContaining([
      "session_visibility_isolation",
      "site_viewer_isolation",
      "files_personal_owner",
      "files_personal_owner_update",
    ]),
  );
  // PostgreSQL ORs permissive policies in reverse name order: the claim's
  // one-time test comes before any row-by-row one.
  const names = await shared.admin<{ table: string; last: string }[]>`
    select c.relname as table, max(p.polname collate "C") as last
    from pg_policy p join pg_class c on c.oid = p.polrelid
    where c.relnamespace = ${SCHEMA}::regnamespace and p.polpermissive
      and c.relname = any(${[...new Set(claimPolicies.map((policy) => policy.table))]})
    group by 1`;
  for (const { last } of names) expect(last).toStartWith("zz_maintenance_claim_");
  // Every operation a routine opens is granted something.
  const opened = new Set<string>();
  for (const routine of before.routines) {
    expect(routine.owner).toBe(before.owner);
    for (const match of routine.definition.matchAll(/maintenance_claim_open\('([a-z_0-9]+)'\)/g))
      opened.add(match[1]!);
  }
  expect(opened.size).toBeGreaterThanOrEqual(14);
  const granted = new Set(before.grants.map((grant) => grant.operation));
  for (const operation of opened) expect(granted).toContain(operation);

  // Rerunning this change's migrations, and the later ones that pin their
  // routines' paths with pg_temp last, redefine one of them or wrap it (1968),
  // or revoke the runtime role's EXECUTE on the rest (1989), changes nothing.
  const directory = new URL("../drizzle/", import.meta.url);
  const files = (await readdir(directory))
    .filter((name) =>
      /^\d{4}_(maintenance_claim_(grants|policies_|session_visibility|file_visibility|title_visibility)|owner_rls_maintenance_definers|member_removal_[a-z_]+_owner_rls|editable_artifact[a-z_]*_owner_read|owner_routines_temp_schema_last|archive_candidates_follow_goal_and_wake_rules|retained_media_claim_follows_recording_retention|session_content_garbage_candidates_weekly_pass|owner_routines_catalog_path_temp_last|runtime_role_owner_trigger_execute|access_changes_see_every_session|keep_recent_model_context_snapshots|workspace_session_archive_idle_days|decision_card_alerts_and_archive)/.test(
        name,
      ),
    )
    .sort();
  expect(files).toHaveLength(69);
  const migrator = postgres(shared.ownerUrl, {
    max: 1,
    onnotice: () => undefined,
    connection: { search_path: SCHEMA },
  });
  try {
    for (let replay = 0; replay < 2; replay++) {
      for (const file of files)
        await migrator.unsafe(await readFile(new URL(file, directory), "utf8"));
    }
  } finally {
    await migrator.end();
  }
  expect(await mechanism()).toEqual(before);
}, 120_000);

/** Shared buffers a call touches, from EXPLAIN (ANALYZE, BUFFERS) of its query. */
function buffersOf(plan: unknown): number {
  const top = (plan as { Plan: Record<string, number> }[])[0]!.Plan;
  return (top["Shared Hit Blocks"] ?? 0) + (top["Shared Read Blocks"] ?? 0);
}

/**
 * Buffers each call touches with an owner that does not bypass row security,
 * minus those it touches with one that does (production's).
 *
 * One connection, so each routine's plans are cached once per posture
 * before it is measured. A cached plan can still be invalidated at any time
 * (autovacuum analyzes grown tables), and replanning reads the catalog, so
 * each call is measured three times and its least is kept.
 */
async function overheadsOf(list: Call[]): Promise<Record<string, number>> {
  const single = postgres(shared.adminUrl, {
    max: 1,
    onnotice: () => undefined,
    // Compiling these large plans takes seconds per call, and the catalog that
    // parallel tests make this backend read again meanwhile counts as buffers.
    connection: { search_path: SCHEMA, jit: "off" },
  });
  const measure = async () => {
    await dropCachedPlans(single);
    const spent: Record<string, number> = {};
    for (const [index, call] of list.entries()) {
      let measured = Number.POSITIVE_INFINITY;
      for (const pass of ["warm", "measure", "measure", "measure"] as const) {
        await single
          .begin(async (tx) => {
            await tx`set local application_name = 'opengeni-lossless-v1-session-variable-sets-v1'`;
            await tx`set local role opengeni_app`;
            if (call.setup) await tx.unsafe(call.setup);
            if (pass === "warm") {
              await tx.unsafe(call.sql);
            } else {
              const [row] = await tx.unsafe(`explain (analyze, buffers, format json) ${call.sql}`);
              measured = Math.min(
                measured,
                buffersOf((row as Record<string, unknown>)["QUERY PLAN"]),
              );
            }
            throw new Rollback();
          })
          .catch((error) => {
            if (!(error instanceof Rollback)) throw error;
          });
      }
      spent[`${index} ${call.routine}`] = measured;
    }
    return spent;
  };
  try {
    const results = await underEachPosture(measure);
    return Object.fromEntries(
      Object.entries(results.bypassrls).map(([call, production]) => [
        call,
        results.nobypassrls[call]! - production,
      ]),
    );
  } finally {
    await single.end();
  }
}

/**
 * Copies one seeded row count times, each copy with its own overridden
 * columns (expressions may use the generate_series value "series"). Run with
 * session_replication_role = replica.
 */
async function cloneRows(
  tx: postgres.TransactionSql,
  table: string,
  id: string,
  count: number,
  overrides: Record<string, string>,
): Promise<void> {
  const attributes = await tx<{ name: string }[]>`
    select attname::text as name from pg_attribute
    where attrelid = ${`${SCHEMA}.${table}`}::regclass
      and attnum > 0 and not attisdropped and attgenerated = ''
    order by attnum`;
  const names = attributes.map((column) => `"${column.name}"`).join(", ");
  const values = attributes
    .map((column) => overrides[column.name] ?? `source."${column.name}"`)
    .join(", ");
  await tx.unsafe(
    `insert into ${table} (${names})
      select ${values} from ${table} source, generate_series(1, ${count}) series
      where source.id = '${id}'::uuid`,
  );
}

test("each row a hot claimer matches costs the claim policies a few buffers at most", async () => {
  const { a, b } = await fixtures();
  const matching = calls({ a, b }).filter((call) =>
    [
      "count_queued_turns",
      "claim_session_title_workflows",
      "claim_expired_file_upload_cleanup",
    ].includes(call.routine),
  );
  // Each step adds count chats of tenant A, each with a queued turn and a
  // pending title, and count expired uploads: rows the routines return or
  // count, so each pays the restrictive visibility tests (under the claims'
  // limit of 100).
  const added: { salt: string; count: number }[] = [];
  const grow = async (count: number) => {
    const salt = crypto.randomUUID();
    added.push({ salt, count });
    const chat = `md5(series || '${salt}')::uuid`;
    const file = `md5(series || '${salt}-file')::uuid`;
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await cloneRows(tx, "sessions", a.live, count, { id: chat });
      await cloneRows(tx, "session_turns", a.turn, count, {
        id: "gen_random_uuid()",
        session_id: chat,
      });
      await cloneRows(tx, "session_title_operations", a.title, count, {
        id: "gen_random_uuid()",
        session_id: chat,
        source_turn_id: "gen_random_uuid()",
      });
      await cloneRows(tx, "files", a.uploadFile, count, {
        id: file,
        object_key: `'upload-' || ${file}`,
      });
      await cloneRows(tx, "file_uploads", a.upload, count, {
        id: "gen_random_uuid()",
        file_id: file,
      });
      await tx.unsafe(
        "analyze sessions, session_turns, session_title_operations, files, file_uploads",
      );
    });
  };
  const step = 50;
  let few!: Record<string, number>;
  let many!: Record<string, number>;
  try {
    await grow(10);
    few = await overheadsOf(matching);
    await grow(step);
    many = await overheadsOf(matching);
  } finally {
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      for (const { salt, count } of added) {
        const chats = `(select md5(series || '${salt}')::uuid from generate_series(1, ${count}) series)`;
        const files = `(select md5(series || '${salt}-file')::uuid from generate_series(1, ${count}) series)`;
        await tx.unsafe(`delete from session_title_operations where session_id in ${chats}`);
        await tx.unsafe(`delete from session_turns where session_id in ${chats}`);
        await tx.unsafe(`delete from sessions where id in ${chats}`);
        await tx.unsafe(`delete from file_uploads where file_id in ${files}`);
        await tx.unsafe(`delete from files where id in ${files}`);
      }
    });
  }
  // A per-row test that runs a query of its own (session_reference_visible
  // on titles, session_file_read_allowed on files) costs several buffers a
  // row; the claim's one-time test placed before it costs none.
  const perRow = Object.fromEntries(
    Object.entries(many).map(([call, overhead]) => [call, (overhead - few[call]!) / step]),
  );
  expect(Object.keys(perRow)).toHaveLength(matching.length);
  for (const [call, cost] of Object.entries(perRow)) {
    expect({ call, cost }).toEqual({ call, cost: expect.any(Number) });
    expect(cost).toBeLessThanOrEqual(PER_ROW_BUFFERS[call.replace(/^\d+ /, "")]!);
  }
}, 300_000);

/**
 * Buffers per matching row an owner without BYPASSRLS may add. count_queued_turns
 * pays the restrictive session_turns policy's index probe of sessions per
 * queued turn; the claimers' rows are admitted by one-time tests.
 */
const PER_ROW_BUFFERS: Record<string, number> = {
  count_queued_turns: 5,
  claim_session_title_workflows: 3,
  claim_expired_file_upload_cleanup: 3,
};

test("a claim table full of dead rows still answers each policy test in a few buffers", async () => {
  const holder = postgres(shared.adminUrl, { max: 1, onnotice: () => undefined });
  const single = postgres(shared.adminUrl, { max: 1, onnotice: () => undefined });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holding: Promise<unknown> | undefined;
  try {
    const [backend] = await single<{ pid: number }[]>`select pg_backend_pid() as pid`;
    const pid = backend!.pid;
    // An older snapshot keeps every deleted claim row from being pruned,
    // as a long report or backup does while claims come and go.
    let held!: () => void;
    const snapshot = new Promise<void>((resolve) => {
      held = resolve;
    });
    holding = holder.begin("isolation level repeatable read", async (tx) => {
      await tx`select 1`;
      held();
      await released;
    });
    await snapshot;
    await shared.admin`
      insert into opengeni_private.maintenance_claim_capabilities
      select gen_random_uuid(), ${pid}::int, (1000000000 + series)::text::xid8, 'titles'
      from generate_series(1, 10000) series`;
    await shared.admin`
      delete from opengeni_private.maintenance_claim_capabilities where backend_pid = ${pid}::int`;
    const spent = await single.begin(async (tx) => {
      // Without a transaction id the test answers before looking.
      await tx`select pg_current_xact_id()`;
      let least = Number.POSITIVE_INFINITY;
      for (const pass of [0, 1, 2, 3]) {
        const [row] = await tx.unsafe(
          `explain (analyze, buffers, format json)
            select opengeni_private.maintenance_claim_active(
              '${shared.ownerRole}', 'visibility:${SCHEMA}.sessions')`,
        );
        if (pass > 0) {
          least = Math.min(least, buffersOf((row as Record<string, unknown>)["QUERY PLAN"]));
        }
      }
      return least;
    });
    expect(spent).toBeLessThanOrEqual(5);
  } finally {
    release();
    await holding;
    await holder.end();
    await single.end();
  }
}, 120_000);

test("opening a claim under an owner that bypasses row security reads a few buffers and writes nothing", async () => {
  const single = postgres(shared.adminUrl, {
    max: 1,
    onnotice: () => undefined,
    connection: { search_path: SCHEMA },
  });
  try {
    await shared.admin.unsafe(`alter role "${shared.ownerRole}" bypassrls`);
    const result = await single.begin(async (tx) => {
      await tx.unsafe(`set local role "${shared.ownerRole}"`);
      let least = Number.POSITIVE_INFINITY;
      for (const pass of [0, 1, 2, 3]) {
        const [row] = await tx.unsafe(
          `explain (analyze, buffers, format json)
            select opengeni_private.maintenance_claim_open('session_archive')`,
        );
        if (pass > 0) {
          least = Math.min(least, buffersOf((row as Record<string, unknown>)["QUERY PLAN"]));
        }
      }
      const [opened] = await tx<{ claim: string | null; xid: string | null }[]>`
        select opengeni_private.maintenance_claim_open('session_archive')::text as claim,
          pg_current_xact_id_if_assigned()::text as xid`;
      return { buffers: least, ...opened! };
    });
    expect(result.claim).toBeNull();
    expect(result.xid).toBeNull();
    expect(result.buffers).toBeLessThanOrEqual(3);
  } finally {
    await shared.admin.unsafe(`alter role "${shared.ownerRole}" nobypassrls`);
    await single.end();
  }
}, 120_000);

test("the claim policies cost hot routines nothing more as their tables grow", async () => {
  const { a, b } = await fixtures();
  const hot = calls({ a, b }).filter((call) =>
    [
      "resolve_slack_installation",
      "resolve_slack_interaction_tenancy",
      "count_queued_turns",
      "claim_session_title_workflows",
      "claim_expired_file_upload_cleanup",
      "list_meterable_warm_leases",
      "session_archive_unfinished",
      "session_archive_candidates",
      "cold_sandboxes_of_archived_chats_v1",
    ].includes(call.routine),
  );
  const atSeed = await overheadsOf(hot);
  // Thousands of rows the routines must pass over (other tenants' chats,
  // settled turns and titles, cold sandboxes, finished uploads, other teams).
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    const fresh = { id: "gen_random_uuid()" };
    await cloneRows(tx, "sessions", a.live, 5000, fresh);
    await cloneRows(tx, "session_turns", a.turn, 5000, { ...fresh, status: "'completed'" });
    await cloneRows(tx, "session_title_operations", a.title, 3000, {
      ...fresh,
      source_turn_id: "gen_random_uuid()",
      state: "'completed'",
    });
    await cloneRows(tx, "file_uploads", a.upload, 3000, {
      ...fresh,
      file_id: "gen_random_uuid()",
      status: "'completed'",
    });
    const [lease] = await tx<{ id: string }[]>`
        select id::text from sandbox_leases where sandbox_group_id = ${a.warmGroup}::uuid`;
    await cloneRows(tx, "sandbox_leases", lease!.id, 3000, {
      ...fresh,
      sandbox_group_id: "gen_random_uuid()",
      liveness: "'cold'",
    });
    const [binding] = await tx<{ id: string }[]>`
        select id::text from slack_installation_bindings where slack_team_id = ${a.slackTeam}`;
    await cloneRows(tx, "slack_installation_bindings", binding!.id, 2000, {
      ...fresh,
      connection_id: "gen_random_uuid()",
      slack_team_id: `'T' || series || '${hex(8)}'`,
    });
    await tx.unsafe(
      "analyze sessions, session_turns, session_title_operations, file_uploads, sandbox_leases, slack_installation_bindings",
    );
  });
  const atVolume = await overheadsOf(hot);
  // Under an owner without BYPASSRLS each call pays a fixed amount (writing
  // and removing the claim, the policies' one-time tests) plus the restrictive
  // visibility test of each row it returns or updates. Nothing is checked for
  // the rows a routine passes over: a test per row would cost thousands more
  // buffers here, while a few dozen come from larger tables' plans.
  expect(Object.keys(atVolume)).toEqual(Object.keys(atSeed));
  for (const [call, overhead] of Object.entries(atVolume)) {
    expect({ call, overhead }).toEqual({ call, overhead: expect.any(Number) });
    expect(overhead).toBeLessThanOrEqual(Math.max(atSeed[call]!, 0) + 50);
  }
}, 300_000);
