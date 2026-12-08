// Migration 1934 retires the checkpoints the previous release left retrying a
// deletion fence for good (staging's checkpoints bound to Modal environment
// "main" after it moved to its own environment). It runs as the production
// migration owner (NOSUPERUSER NOBYPASSRLS), for whom FORCE ROW LEVEL
// SECURITY hides every row outside an owner window, so a backfill outside one
// would retire nothing and still succeed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { migrate } from "../src/migrate";

const migration = "1934_checkpoint_delete_fenced.sql";
const FENCE =
  "Modal checkpoint deletion refused because the configured credential workspace changed";
const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let owned: OwnerMigratedTestDatabase | null = null;
let prefix: string | null = null;
const artifacts: Record<string, string> = {};

async function artifact(shape: { state: string; attempts: number; error: string | null }) {
  const admin = owned!.admin;
  const artifactId = crypto.randomUUID();
  const objectId = `im-${artifactId}`;
  const bytes = Buffer.from(
    `MODAL_SANDBOX_FS_SNAPSHOT_V1\n${JSON.stringify({ snapshot_id: objectId, workspace_persistence: "snapshot_filesystem" })}`,
  );
  const hash = createHash("sha256").update(bytes).digest("hex");
  const descriptor = {
    version: 2,
    kind: "provider_snapshot",
    revision: `wa2:1:${hash}`,
    archiveSha256: hash,
    archiveBytes: bytes.length,
    snapshotId: objectId,
    provider: "modal_snapshot_filesystem",
    workspacePersistence: "snapshot_filesystem",
  };
  const key =
    '{"version":1,"serverUrl":"https://api.modal.com:443","workspaceName":"fixture","environment":"main"}';
  await admin.begin(async (tx) => {
    await tx`SELECT set_config('opengeni.sandbox_recovery_protocol_v2','1',true)`;
    const [account] =
      await tx`INSERT INTO managed_accounts(name) VALUES ('fenced backfill') RETURNING id`;
    const [workspace] =
      await tx`INSERT INTO workspaces(account_id,name) VALUES (${account!.id},'fenced backfill') RETURNING id`;
    await tx`INSERT INTO sandbox_checkpoint_artifacts
      (id,account_id,workspace_id,sandbox_group_id,source_lease_id,source_lease_epoch,
       provenance,provider_backend,provider_binding_key,provider_binding,
       object_kind,object_id,archive_base64,archive_sha256,archive_bytes,descriptor,descriptor_revision,
       state,created_at,delete_after,delete_attempts,last_delete_error)
      VALUES (${artifactId},${account!.id},${workspace!.id},${crypto.randomUUID()},${crypto.randomUUID()},1,
        'legacy_provider_adopted','modal',${key},${key}::text::jsonb,
        'modal_filesystem_snapshot',${objectId},${bytes.toString("base64")},${hash},${bytes.length},
        ${JSON.stringify(descriptor)}::text::jsonb,${descriptor.revision},
        ${shape.state},now() - interval '90 days',now() + interval '6 hours',
        ${shape.attempts},${shape.error})`;
  });
  return artifactId;
}

beforeAll(async () => {
  if (!realDatabase) return;
  owned = await acquireOwnerMigratedTestDatabase("checkpoint-fenced-backfill");
  if (!owned) throw new Error("Real PostgreSQL is required for the 1934 backfill");
  prefix = await mkdtemp(join(tmpdir(), "opengeni-before-checkpoint-fenced-"));
  const source = join(import.meta.dir, "../drizzle");
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name < migration) {
      await copyFile(join(source, name), join(prefix, name));
    }
  }
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: prefix });
  artifacts.retryingTheFence = await artifact({
    state: "delete_failed",
    attempts: 11,
    error: FENCE,
  });
  artifacts.fencedOnce = await artifact({ state: "delete_failed", attempts: 2, error: FENCE });
  artifacts.otherError = await artifact({
    state: "delete_failed",
    attempts: 11,
    error: "Modal API unavailable",
  });
  artifacts.pending = await artifact({ state: "delete_pending", attempts: 11, error: FENCE });
  await migrate(owned.ownerUrl);
}, 900_000);

afterAll(async () => {
  await owned?.release();
  if (prefix) await rm(prefix, { recursive: true, force: true });
}, 180_000);

describe.skipIf(!realDatabase)("1934 retires checkpoints stuck behind the deletion fence", () => {
  test("fences exactly the failed deletions that kept hitting the fence", async () => {
    const rows = await owned!.admin<
      { id: string; state: string; delete_after: Date | null; delete_fence_refusals: number }[]
    >`
      SELECT id, state, delete_after, delete_fence_refusals FROM sandbox_checkpoint_artifacts
      WHERE id IN ${owned!.admin(Object.values(artifacts))}`;
    const byLabel = Object.fromEntries(
      Object.entries(artifacts).map(([label, id]) => [label, rows.find((row) => row.id === id)!]),
    );
    expect(byLabel.retryingTheFence).toMatchObject({
      state: "delete_fenced",
      delete_after: null,
      delete_fence_refusals: 11,
    });
    expect(byLabel.fencedOnce!.delete_fence_refusals).toBe(0);
    expect(byLabel.fencedOnce!.state).toBe("delete_failed");
    expect(byLabel.otherError!.state).toBe("delete_failed");
    expect(byLabel.pending!.state).toBe("delete_pending");
    for (const label of ["fencedOnce", "otherError", "pending"]) {
      expect(byLabel[label]!.delete_after).not.toBeNull();
    }
  });

  test("leaves the table forcing row security, the state check validated and the resolver owner-only", async () => {
    const [table] = await owned!.admin<{ forced: boolean; validated: boolean }[]>`
      SELECT relation.relforcerowsecurity AS forced, constraint_.convalidated AS validated
      FROM pg_catalog.pg_class relation
      JOIN pg_catalog.pg_constraint constraint_ ON constraint_.conrelid = relation.oid
      WHERE relation.oid = 'sandbox_checkpoint_artifacts'::regclass
        AND constraint_.conname = 'sandbox_checkpoint_artifacts_state_check'`;
    expect(table).toEqual({ forced: true, validated: true });
    const [routine] = await owned!.admin<{ public_execute: boolean; owned: boolean }[]>`
      SELECT has_function_privilege('public',
          'opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1(text,text,text,uuid[],uuid)',
          'EXECUTE') AS public_execute,
        pg_get_userbyid(proowner) = ${owned!.ownerRole} AS owned
      FROM pg_catalog.pg_proc
      WHERE oid = 'opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1(text,text,text,uuid[],uuid)'::regprocedure`;
    expect(routine).toEqual({ public_execute: false, owned: true });
  });
});
