// A checkpoint whose Modal binding this deployment's credential does not own
// is refused by the deletion fence on every attempt. Migration 1934 stops GC
// retrying it after a bounded number of refusals (delete_fenced) and gives
// the owner alone a way to resolve it. These run through the real runtime role
// and a NOSUPERUSER NOBYPASSRLS migration owner.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  claimSandboxCheckpointArtifactsForGc,
  countSandboxCheckpointArtifactsByState,
  createDb,
  SANDBOX_CHECKPOINT_DELETE_FENCE_ATTEMPTS,
  settleSandboxCheckpointArtifactGc,
} from "../src/index";

// The runtime's exact refusal (packages/runtime MODAL_CHECKPOINT_BINDING_FENCED_MESSAGE);
// the runtime test asserts the two stay identical.
const FENCE =
  "Modal checkpoint deletion refused because the configured credential workspace changed";

let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
let owner: postgres.Sql;
let runtime: postgres.Sql;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("checkpoint-gc-fenced");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  app = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
  owner = postgres(shared.ownerUrl, {
    max: 1,
    onnotice: () => undefined,
    connection: { search_path: shared.schema },
  });
  runtime = postgres(shared.appUrl, {
    max: 1,
    onnotice: () => undefined,
    connection: { search_path: shared.schema },
  });
}, 180_000);
afterEach(async () => {
  await shared.admin.begin(async (tx) => {
    await tx`SELECT set_config('opengeni.sandbox_recovery_protocol_v2','1',true)`;
    await tx`DELETE FROM sandbox_checkpoint_artifacts`;
  });
});
afterAll(async () => {
  await owner?.end().catch(() => undefined);
  await runtime?.end().catch(() => undefined);
  await app?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

const past = new Date("2000-01-01T00:00:00Z");
function bindingKey(environment: string) {
  return `{"version":1,"serverUrl":"https://api.modal.com:443","workspaceName":"fixture","environment":${JSON.stringify(environment)}}`;
}

/** A committed, unreferenced checkpoint due for GC with `attempts` failed
 * deletions behind it. */
async function artifact(environment: string, attempts: number) {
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
  const key = bindingKey(environment);
  await shared.admin.begin(async (tx) => {
    await tx`SELECT set_config('opengeni.sandbox_recovery_protocol_v2','1',true)`;
    const [account] =
      await tx`INSERT INTO managed_accounts(name) VALUES ('fenced checkpoint') RETURNING id`;
    const [workspace] =
      await tx`INSERT INTO workspaces(account_id,name) VALUES (${account!.id},'fenced checkpoint') RETURNING id`;
    await tx`INSERT INTO sandbox_checkpoint_artifacts
      (id,account_id,workspace_id,sandbox_group_id,source_lease_id,source_lease_epoch,
       provenance,provider_backend,provider_binding_key,provider_binding,
       object_kind,object_id,archive_base64,archive_sha256,archive_bytes,descriptor,descriptor_revision,
       state,created_at,delete_after,delete_attempts,last_delete_error)
      VALUES (${artifactId},${account!.id},${workspace!.id},${crypto.randomUUID()},${crypto.randomUUID()},1,
        'legacy_provider_adopted','modal',${key},${key}::text::jsonb,
        'modal_filesystem_snapshot',${objectId},${bytes.toString("base64")},${hash},${bytes.length},
        ${JSON.stringify(descriptor)}::text::jsonb,${descriptor.revision},
        ${attempts === 0 ? "candidate" : "delete_failed"},${past},${attempts === 0 ? null : past},
        ${attempts},${attempts === 0 ? null : FENCE})`;
  });
  return { id: artifactId, key };
}

async function row(artifactId: string) {
  const [found] = await shared.admin<
    {
      state: string;
      delete_after: Date | null;
      delete_attempts: number;
      last_delete_error: string | null;
    }[]
  >`SELECT state, delete_after, delete_attempts, last_delete_error
    FROM sandbox_checkpoint_artifacts WHERE id = ${artifactId}`;
  return found!;
}

async function makeDue(artifactId: string) {
  await shared.admin.begin(async (tx) => {
    await tx`SELECT set_config('opengeni.sandbox_recovery_protocol_v2','1',true)`;
    await tx`UPDATE sandbox_checkpoint_artifacts SET delete_after = ${past}
      WHERE id = ${artifactId} AND delete_after IS NOT NULL`;
  });
}

/** One GC pass as the runtime role: claim everything due, settle each claim
 * with `error`. */
async function gcPass(error: string) {
  const claimId = crypto.randomUUID();
  const claims = await claimSandboxCheckpointArtifactsForGc(app.db, {
    claimId,
    limit: 500,
    claimTtlMs: 60_000,
  });
  for (const claim of claims) {
    expect(
      await settleSandboxCheckpointArtifactGc(app.db, {
        artifactId: claim.id,
        claimId,
        deleted: false,
        error,
        retryAfterMs: 5_000,
      }),
    ).toBe(true);
  }
  return claims;
}

async function resolveAsOwner(
  key: string,
  resolution: string,
  note: string | null,
  ids: string[] | null,
) {
  const [result] = await owner<{ changed: number }[]>`
    SELECT opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1(
      ${key}, ${resolution}, ${note}, ${ids}::uuid[]) AS changed`;
  return result!.changed;
}

test("the migration and the runtime fence after the same number of attempts", async () => {
  const sqlText = await readFile(
    new URL("../drizzle/1934_checkpoint_delete_fenced.sql", import.meta.url),
    "utf8",
  );
  expect(sqlText).toContain(`'${FENCE}'`);
  const thresholds = [...sqlText.matchAll(/delete_attempts >= (\d+)/g)].map((match) =>
    Number(match[1]),
  );
  expect(thresholds.length).toBeGreaterThan(0);
  expect(new Set(thresholds)).toEqual(new Set([SANDBOX_CHECKPOINT_DELETE_FENCE_ATTEMPTS]));
});

test("a refused deletion is retried a bounded number of times, then fenced and never claimed again", async () => {
  const fenced = await artifact("main", 0);
  for (let attempt = 1; attempt < SANDBOX_CHECKPOINT_DELETE_FENCE_ATTEMPTS; attempt += 1) {
    const claims = await gcPass(FENCE);
    expect(claims.map((claim) => [claim.id, claim.deleteAttempts])).toEqual([[fenced.id, attempt]]);
    const settled = await row(fenced.id);
    expect(settled.state).toBe("delete_failed");
    expect(settled.delete_after).not.toBeNull();
    await makeDue(fenced.id);
  }
  const last = await gcPass(FENCE);
  expect(last.map((claim) => claim.deleteAttempts)).toEqual([
    SANDBOX_CHECKPOINT_DELETE_FENCE_ATTEMPTS,
  ]);
  expect(await row(fenced.id)).toMatchObject({
    state: "delete_fenced",
    delete_after: null,
    delete_attempts: SANDBOX_CHECKPOINT_DELETE_FENCE_ATTEMPTS,
    last_delete_error: FENCE,
  });
  // Terminal: not due, not claimable, counted under its own state.
  const [due] = await shared.admin`
    SELECT opengeni_private.sandbox_checkpoint_artifact_gc_due_v1(60000) AS due`;
  expect(due!.due).toBe(false);
  expect(await gcPass(FENCE)).toHaveLength(0);
  const counts = await countSandboxCheckpointArtifactsByState(app.db);
  expect(counts.delete_fenced).toBe(1);
  expect(counts.delete_failed).toBe(0);
});

test("other deletion errors keep retrying however many attempts they took", async () => {
  const failing = await artifact("main", 20);
  expect(await gcPass("Modal API unavailable")).toHaveLength(1);
  expect(await row(failing.id)).toMatchObject({
    state: "delete_failed",
    delete_attempts: 21,
    last_delete_error: "Modal API unavailable",
  });
  expect((await row(failing.id)).delete_after).not.toBeNull();
  // A refusal that merely contains the fence text is not the fence.
  await makeDue(failing.id);
  expect(await gcPass(`wrapped: ${FENCE}`)).toHaveLength(1);
  expect((await row(failing.id)).state).toBe("delete_failed");
});

test("only the owner resolves fenced checkpoints, by exact binding and named ids", async () => {
  const main = [await artifact("main", 10), await artifact("main", 10), await artifact("main", 10)];
  const other = await artifact("staging", 10);
  await gcPass(FENCE);
  for (const fenced of [...main, other]) expect((await row(fenced.id)).state).toBe("delete_fenced");

  await expect(
    runtime`SELECT opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1(
      ${main[0]!.key}, 'requeue', 'runtime may not', null::uuid[])`,
  ).rejects.toMatchObject({ code: "42501" });
  await expect(resolveAsOwner(main[0]!.key, "requeue", " ", null)).rejects.toMatchObject({
    code: "22023",
  });
  await expect(resolveAsOwner(main[0]!.key, "forget", "note", null)).rejects.toMatchObject({
    code: "22023",
  });

  // Named ids of another binding change nothing.
  expect(await resolveAsOwner(main[0]!.key, "deleted", "wrong binding", [other.id])).toBe(0);
  expect(
    await resolveAsOwner(main[0]!.key, "deleted", "removed by ops job 123", [main[0]!.id]),
  ).toBe(1);
  expect(await row(main[0]!.id)).toMatchObject({
    state: "deleted",
    delete_after: null,
    last_delete_error: "deleted outside GC after delete_fenced: removed by ops job 123",
  });
  expect(await resolveAsOwner(main[0]!.key, "requeue", "credential owns main again", null)).toBe(2);
  for (const requeued of main.slice(1)) {
    expect(await row(requeued.id)).toMatchObject({
      state: "delete_pending",
      delete_attempts: 0,
      last_delete_error: "requeued after delete_fenced: credential owns main again",
    });
  }
  expect((await row(other.id)).state).toBe("delete_fenced");
  expect(
    await shared.admin`SELECT 1 FROM opengeni_private.maintenance_claim_capabilities`,
  ).toHaveLength(0);

  // Requeued checkpoints are GC's again; a deployment that owns the binding deletes them.
  const claimId = crypto.randomUUID();
  const claims = await claimSandboxCheckpointArtifactsForGc(app.db, {
    claimId,
    limit: 500,
    claimTtlMs: 60_000,
  });
  expect(claims.map((claim) => claim.id).sort()).toEqual(
    main
      .slice(1)
      .map((a) => a.id)
      .sort(),
  );
  for (const claim of claims) {
    expect(
      await settleSandboxCheckpointArtifactGc(app.db, {
        artifactId: claim.id,
        claimId,
        deleted: true,
        retryAfterMs: 1_000,
      }),
    ).toBe(true);
  }
  for (const deleted of main.slice(1)) expect((await row(deleted.id)).state).toBe("deleted");
});
