// A member whose retention period has ended, for the tests of what the deletion
// takes and what it leaves.
import { expect } from "bun:test";
import type postgres from "postgres";
import {
  claimOrganizationRetentionDeletion,
  completeOrganizationRetentionDeletion,
  createSession,
  finalizeOrganizationRetentionDeletion,
  listOrganizationRetentionDeletionObjects,
  previewOrganizationRetentionDeletions,
  recordOrganizationRetentionObjectDeleted,
  type DbClient,
} from "../../src";
import { memberTeardowns, provisionMemberOrganization } from "./member-organization";
import { documentedCheck, type OwnerPostureDatabase } from "./owner-posture";

let database: OwnerPostureDatabase;
/** The database the rows below are written to. */
export const useRetentionDatabase = (acquired: OwnerPostureDatabase) => {
  database = acquired;
};

export const uuid = () => crypto.randomUUID();
export const hexId = () => uuid().replaceAll("-", "");
export const bucket = "retention-bucket";

export type Fixture = Awaited<ReturnType<typeof provision>>;
export type Row = readonly [table: string, id: string];

export async function provision(client: DbClient) {
  const org = await provisionMemberOrganization(client, database.admin);
  const [membership] = await database.admin<{ personal: string }[]>`
    select personal_workspace_id as personal from organization_memberships where id = ${org.member.id}`;
  return {
    client,
    org,
    account: org.organizationId,
    shared: org.workspaceId,
    personal: membership!.personal,
    membership: org.member.id,
    member: org.targetSubject,
    colleague: org.ownerSubject,
  };
}

/** Seed as the superuser without triggers: only the rows matter here. */
export const seed = async (body: (tx: postgres.TransactionSql) => Promise<void>) =>
  await database.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await body(tx);
  });

export const exists = async ([table, id]: Row) =>
  (
    await database.admin.unsafe(
      // Editable artifacts have an id without dashes, as text.
      `select 1 from ${table} where id = $1${table === "editable_artifacts" ? "" : "::uuid"}`,
      [id],
    )
  ).length === 1;

export const objectKey = (workspace: string, name: string) =>
  `workspaces/${workspace}/${name}/${uuid()}`;

/**
 * A row of any table: the columns a test cares about, and something of the right
 * type in the others that need a value. The table's checks are left out for this
 * row alone.
 */
export async function insertRow(
  tx: postgres.TransactionSql,
  table: string,
  values: Record<string, unknown>,
) {
  const columns = await tx<{ name: string; type: string; needed: boolean }[]>`
    select attname as name, format_type(atttypid, null) as type,
      attnotnull and not atthasdef as needed
    from pg_attribute where attrelid = ${table}::regclass and attnum > 0 and not attisdropped`;
  const filler: Record<string, () => unknown> = {
    uuid,
    text: hexId,
    jsonb: () => ({}),
    smallint: () => 1,
    integer: () => 1,
    bigint: () => 1,
    boolean: () => false,
    "text[]": () => [],
    "timestamp with time zone": () => new Date(),
  };
  const row: Record<string, unknown> = Object.fromEntries(
    columns
      .filter((column) => column.needed || (column.name === "id" && column.type === "uuid"))
      .map((column) => {
        if (!filler[column.type] && !(column.name in values))
          throw new Error(`${table}.${column.name} needs a value: ${column.type}`);
        return [column.name, filler[column.type]?.()];
      }),
  );
  Object.assign(row, values);
  const checks = await tx<{ name: string; definition: string }[]>`
    select conname as name, pg_get_constraintdef(oid) as definition from pg_constraint
    where conrelid = ${table}::regclass and contype = 'c'`;
  for (const { name } of checks) await tx.unsafe(`alter table ${table} drop constraint "${name}"`);
  await tx.unsafe(
    `insert into ${table} (${Object.keys(row).join(", ")})
     select ${Object.keys(row).join(", ")} from jsonb_populate_record(null::${table}, $1::jsonb)`,
    [row as never],
  );
  for (const { name, definition } of checks)
    await tx.unsafe(
      `alter table ${table} add constraint "${name}" ${definition.replace(/ NOT VALID$/, "")} not valid`,
    );
  return row["id"] as string;
}

export async function insertFile(
  tx: postgres.TransactionSql,
  on: Fixture,
  workspace: string,
  input: { owner?: string; private?: boolean; throughChat?: string } = {},
) {
  const id = uuid();
  const key = objectKey(workspace, "files");
  await tx`insert into files (id, account_id, workspace_id, filename,
      safe_filename, content_type, size_bytes, bucket, object_key, owner_subject_id,
      private_owner_subject_ids, read_through_session_id, status)
    values (${id}, ${on.account}, ${workspace}, 'a', 'a',
      'text/plain', 1, ${bucket}, ${key}, ${input.owner ?? null},
      ${input.private ? [input.owner!] : null}, ${input.throughChat ?? null}, 'ready')`;
  return { id, key };
}

export async function insertEditableArtifact(
  tx: postgres.TransactionSql,
  on: Fixture,
  workspace: string,
  key: string,
) {
  const id = hexId();
  await tx`insert into editable_artifacts (account_id, workspace_id, id, modality, title,
      authorization_revision, state_hash, created_by_subject_id)
    values (${on.account}, ${workspace}, ${id}, 'document', 'Draft', 1, ${`sha256:${"a".repeat(64)}`},
      ${on.member})`;
  await tx`insert into editable_artifact_blob_refs (account_id, workspace_id, artifact_id, id,
      kind, object_reference, byte_size, content_hash, mime_type)
    values (${on.account}, ${workspace}, ${id}, ${hexId()}, 'snapshot', ${key}, 1,
      ${`sha256:${"b".repeat(64)}`}, 'application/json')`;
  return id;
}

export async function insertSchedule(tx: postgres.TransactionSql, on: Fixture, config: object) {
  const id = uuid();
  await tx`insert into scheduled_tasks (id, name, schedule, temporal_schedule_id, agent_config,
      account_id, workspace_id, execution_digest)
    values (${id}, 'Report', '{}', ${id}, ${tx.json(config as never)}, ${on.account}, ${on.shared},
      ${"9".repeat(64)})`;
  return id;
}

export const chatOf = async (
  on: Fixture,
  subject: string,
  workspaceId: string,
  visibility: "user_private" | "workspace_shared",
) =>
  (
    await createSession(on.client.db, {
      accountId: on.account,
      workspaceId,
      initialMessage: "Hello",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: subject },
      subjectId: subject,
      model: "m",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      visibility,
    } as Parameters<typeof createSession>[1])
  ).id;

/** Offboard the member and let the retention period pass. */
export async function offboard(on: Fixture) {
  await memberTeardowns.offboarding(on.client, on.org);
  await database.admin`update organization_memberships
    set personal_retention_until = now() - interval '1 day' where id = ${on.membership}`;
}

export const preview = async (on: Fixture) =>
  (
    await previewOrganizationRetentionDeletions(on.client.db, {
      organizationId: on.account,
      limit: 10,
    })
  )[0];

export async function claim(on: Fixture) {
  const operationId = uuid();
  const claimed = await claimOrganizationRetentionDeletion(on.client.db, {
    organizationId: on.account,
    operationId,
  });
  return {
    claimed: claimed!,
    scope: {
      organizationId: on.account,
      membershipId: on.membership,
      operationId,
      objectBucket: bucket,
    },
  };
}
export type Scope = Awaited<ReturnType<typeof claim>>["scope"];

export async function eraseObjects(on: Fixture, scope: Scope) {
  const erased: string[] = [];
  for (;;) {
    const objects = await listOrganizationRetentionDeletionObjects(on.client.db, scope);
    if (objects.length === 0) return erased;
    for (const object of objects) {
      erased.push(object.objectKey);
      await recordOrganizationRetentionObjectDeleted(on.client.db, { ...scope, ...object });
    }
  }
}

/** Every step of deleting the rows, as the sweep takes them. */
export async function finalize(on: Fixture, scope: Scope, stepLimit?: number) {
  for (;;) {
    const step = await finalizeOrganizationRetentionDeletion(on.client.db, {
      ...scope,
      ...(stepLimit ? { stepLimit } : {}),
    });
    if (step.outcome === "cleanup_pending") return step;
    if (Object.keys(step.taken).length === 0)
      throw new Error(`the deletion stands still: ${JSON.stringify(step)}`);
  }
}

export async function deleteAll(on: Fixture, stepLimit?: number) {
  const { claimed, scope } = await claim(on);
  const finalized = await finalize(on, scope, stepLimit);
  // Asked again, for example after a lost answer, it says the same.
  expect(await finalize(on, scope)).toEqual(finalized);
  const erased = await eraseObjects(on, scope);
  const completed = await completeOrganizationRetentionDeletion(on.client.db, scope);
  return { claimed, finalized, erased, completed, scope };
}

/** The check in docs/deployment.md, as an operator would run it. */
export async function documentedLeftovers(on: Fixture) {
  const rows = await documentedCheck(database.admin, "Deletion after the retention period");
  return rows.filter((row) => row.membership_id === on.membership);
}

export const rootCause = (error: unknown): Error & { constraint_name?: string } => {
  let current = error as Error;
  while (current.cause instanceof Error) current = current.cause;
  return current;
};
export const failure = async (run: Promise<unknown>) =>
  await run.then(
    () => undefined,
    (error) => rootCause(error),
  );
