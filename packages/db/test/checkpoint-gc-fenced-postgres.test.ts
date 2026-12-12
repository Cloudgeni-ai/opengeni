// A checkpoint whose Modal binding this deployment's credential does not own
// is refused by the deletion fence on every attempt. Migration 1934 stops GC
// retrying it after a few refusals in a row (delete_fenced) and gives the
// owner alone a way to resolve it. These run through the real runtime role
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
  registerSandboxCheckpointArtifact,
  SandboxCheckpointArtifactRegistrationConflictError,
  settleSandboxCheckpointArtifactGc,
} from "../src/index";

// The runtime's exact refusal (packages/runtime MODAL_CHECKPOINT_BINDING_FENCED_MESSAGE);
// the runtime test asserts the two stay identical.
const FENCE =
  "Modal checkpoint deletion refused because the configured credential workspace changed";
// Refusals in a row that fence a checkpoint (migration 1934).
const FENCE_REFUSALS = 5;

let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
let owner: postgres.Sql;
let runtime: postgres.Sql;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("checkpoint-gc-fenced");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  app = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
  const connection = { search_path: shared.schema };
  owner = postgres(shared.ownerUrl, { max: 1, onnotice: () => undefined, connection });
  runtime = postgres(shared.appUrl, { max: 1, onnotice: () => undefined, connection });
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
function binding(environment: string) {
  const value = {
    version: 1,
    serverUrl: "https://api.modal.com:443",
    workspaceName: "fixture",
    environment,
  };
  return { key: JSON.stringify(value), value };
}
function receipt(objectId: string) {
  const bytes = Buffer.from(
    `MODAL_SANDBOX_FS_SNAPSHOT_V1\n${JSON.stringify({ snapshot_id: objectId, workspace_persistence: "snapshot_filesystem" })}`,
  );
  const hash = createHash("sha256").update(bytes).digest("hex");
  const capturedAtMs = 1_900_000_000_000;
  return {
    archive: bytes.toString("base64"),
    hash,
    length: bytes.length,
    descriptor: {
      version: 2 as const,
      kind: "provider_snapshot" as const,
      revision: `wa2:${capturedAtMs}:${hash}`,
      archiveSha256: hash,
      archiveBytes: bytes.length,
      capturedAt: new Date(capturedAtMs).toISOString(),
      snapshotId: objectId,
      provider: "modal_snapshot_filesystem" as const,
      workspacePersistence: "snapshot_filesystem" as const,
    },
  };
}

async function tenant() {
  const [account] = await shared.admin<{ id: string }[]>`
    INSERT INTO managed_accounts(name) VALUES ('fenced checkpoint') RETURNING id`;
  const [workspace] = await shared.admin<{ id: string }[]>`
    INSERT INTO workspaces(account_id,name) VALUES (${account!.id},'fenced checkpoint') RETURNING id`;
  return { accountId: account!.id, workspaceId: workspace!.id };
}

/** A committed, unreferenced checkpoint due for GC in `state`, with
 * `attempts` failed deletions and `refusals` refusals in a row behind it. */
async function artifact(
  environment: string,
  options: { state?: string; attempts?: number; refusals?: number } = {},
) {
  const state = options.state ?? "candidate";
  const artifactId = crypto.randomUUID();
  const data = receipt(`im-${artifactId}`);
  const { key } = binding(environment);
  const { accountId, workspaceId } = await tenant();
  await shared.admin.begin(async (tx) => {
    await tx`SELECT set_config('opengeni.sandbox_recovery_protocol_v2','1',true)`;
    await tx`INSERT INTO sandbox_checkpoint_artifacts
      (id,account_id,workspace_id,sandbox_group_id,source_lease_id,source_lease_epoch,
       provenance,provider_backend,provider_binding_key,provider_binding,
       object_kind,object_id,archive_base64,archive_sha256,archive_bytes,descriptor,descriptor_revision,
       state,created_at,delete_after,delete_attempts,delete_fence_refusals,last_delete_error)
      VALUES (${artifactId},${accountId},${workspaceId},${crypto.randomUUID()},${crypto.randomUUID()},1,
        'legacy_provider_adopted','modal',${key},${key}::text::jsonb,
        'modal_filesystem_snapshot',${data.descriptor.snapshotId},${data.archive},${data.hash},${data.length},
        ${JSON.stringify(data.descriptor)}::text::jsonb,${data.descriptor.revision},
        ${state},${past},${state === "delete_failed" ? past : null},
        ${options.attempts ?? 0},${options.refusals ?? 0},${state === "candidate" ? null : FENCE})`;
  });
  return { id: artifactId, key };
}

async function row(artifactId: string) {
  const [found] = await shared.admin<
    {
      state: string;
      delete_after: Date | null;
      delete_attempts: number;
      delete_fence_refusals: number;
      last_delete_error: string | null;
    }[]
  >`SELECT state, delete_after, delete_attempts, delete_fence_refusals, last_delete_error
    FROM sandbox_checkpoint_artifacts WHERE id = ${artifactId}`;
  return found!;
}

async function makeDue(artifactId: string, always = false) {
  await shared.admin.begin(async (tx) => {
    await tx`SELECT set_config('opengeni.sandbox_recovery_protocol_v2','1',true)`;
    await tx`UPDATE sandbox_checkpoint_artifacts SET delete_after = ${past}
      WHERE id = ${artifactId} AND (${always} OR delete_after IS NOT NULL)`;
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
  ids: (string | null)[] | null,
  reservation: string | null = null,
) {
  const [result] = await owner<{ changed: number }[]>`
    SELECT opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1(
      ${key}, ${resolution}, ${note}, ${ids}::uuid[], ${reservation}::uuid) AS changed`;
  return result!.changed;
}

test("the migration fences on exactly this many refusals in a row of exactly the runtime's text", async () => {
  const sqlText = await readFile(
    new URL("../drizzle/1934_checkpoint_delete_fenced.sql", import.meta.url),
    "utf8",
  );
  expect(sqlText).toContain(`fence_text constant text :=\n        '${FENCE}';`);
  expect(sqlText).toContain("AND p_error = fence_text;");
  const streak = "(CASE WHEN last_delete_error = fence_text THEN delete_fence_refusals ELSE 0 END)";
  const clauses = [...sqlText.matchAll(/WHEN fence_refusal AND (.+?) THEN (?:'|null)/g)].map(
    (match) => match[1],
  );
  // The state and the retry deadline decide on the same condition.
  expect(clauses).toEqual([
    `${streak} + 1 >= ${FENCE_REFUSALS}`,
    `${streak} + 1 >= ${FENCE_REFUSALS}`,
  ]);
  expect(sqlText).toContain(`WHEN fence_refusal THEN ${streak} + 1`);
});

test("refusals in a row fence a checkpoint, which is then never claimed again", async () => {
  const fenced = await artifact("main");
  for (let refusal = 1; refusal < FENCE_REFUSALS; refusal += 1) {
    const claims = await gcPass(FENCE);
    expect(claims.map((claim) => [claim.id, claim.deleteAttempts])).toEqual([[fenced.id, refusal]]);
    expect(await row(fenced.id)).toMatchObject({
      state: "delete_failed",
      delete_fence_refusals: refusal,
    });
    expect((await row(fenced.id)).delete_after).not.toBeNull();
    await makeDue(fenced.id);
  }
  expect(await gcPass(FENCE)).toHaveLength(1);
  expect(await row(fenced.id)).toMatchObject({
    state: "delete_fenced",
    delete_after: null,
    delete_attempts: FENCE_REFUSALS,
    delete_fence_refusals: FENCE_REFUSALS,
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

test("earlier failures of other kinds do not count toward the fence, and any other failure resets it", async () => {
  const failing = await artifact("main", { state: "delete_failed", attempts: 20 });
  expect(await gcPass(FENCE)).toHaveLength(1);
  expect(await row(failing.id)).toMatchObject({
    state: "delete_failed",
    delete_attempts: 21,
    delete_fence_refusals: 1,
  });
  const nearly = await artifact("main", {
    state: "delete_failed",
    attempts: FENCE_REFUSALS - 1,
    refusals: FENCE_REFUSALS - 1,
  });
  await makeDue(failing.id);
  expect(await gcPass("Modal API unavailable")).toHaveLength(2);
  for (const reset of [failing, nearly]) {
    expect(await row(reset.id)).toMatchObject({
      state: "delete_failed",
      delete_fence_refusals: 0,
      last_delete_error: "Modal API unavailable",
    });
    expect((await row(reset.id)).delete_after).not.toBeNull();
  }
  // Text that merely contains the refusal is not the refusal.
  await makeDue(nearly.id);
  await shared.admin.begin(async (tx) => {
    await tx`SELECT set_config('opengeni.sandbox_recovery_protocol_v2','1',true)`;
    await tx`UPDATE sandbox_checkpoint_artifacts SET delete_fence_refusals = ${FENCE_REFUSALS - 1}
      WHERE id = ${nearly.id}`;
  });
  await makeDue(failing.id);
  await gcPass(`wrapped: ${FENCE}`);
  expect(await row(nearly.id)).toMatchObject({ state: "delete_failed", delete_fence_refusals: 0 });

  // A count left behind by a release that cleared the error without knowing
  // the column (a revival or publication) does not carry over.
  const revived = await artifact("main", {
    state: "delete_failed",
    attempts: FENCE_REFUSALS - 1,
    refusals: FENCE_REFUSALS - 1,
  });
  await shared.admin.begin(async (tx) => {
    await tx`SELECT set_config('opengeni.sandbox_recovery_protocol_v2','1',true)`;
    await tx`UPDATE sandbox_checkpoint_artifacts SET last_delete_error = null
      WHERE id = ${revived.id}`;
  });
  await makeDue(nearly.id);
  await makeDue(failing.id);
  await gcPass(FENCE);
  expect(await row(revived.id)).toMatchObject({
    state: "delete_failed",
    delete_fence_refusals: 1,
    last_delete_error: FENCE,
  });
});

test("only the owner resolves fenced checkpoints, by exact binding and named ids", async () => {
  const main = [
    await artifact("main", { state: "delete_fenced", attempts: 7, refusals: 5 }),
    await artifact("main", { state: "delete_fenced", attempts: 7, refusals: 5 }),
    await artifact("main", { state: "delete_fenced", attempts: 7, refusals: 5 }),
  ];
  const other = await artifact("staging", { state: "delete_fenced", attempts: 7, refusals: 5 });
  const key = main[0]!.key;

  await expect(
    runtime`SELECT opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1(
      ${key}, 'requeue', 'runtime may not', null::uuid[], null::uuid)`,
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runtime`SELECT * FROM opengeni_private.list_fenced_sandbox_checkpoint_artifacts_v1(null, 10)`,
  ).rejects.toMatchObject({ code: "42501" });

  // The owner, who sees no rows of the table outside a claim, lists them by id.
  for (const limit of [0, 1001, null]) {
    await expect(
      owner`SELECT * FROM opengeni_private.list_fenced_sandbox_checkpoint_artifacts_v1(null, ${limit}::integer)`,
    ).rejects.toMatchObject({ code: "22023" });
  }
  const everyId = [...main, other].map((a) => a.id).sort();
  const firstPage = await owner<
    { artifact_id: string; provider_binding_key: string; object_id: string }[]
  >`SELECT * FROM opengeni_private.list_fenced_sandbox_checkpoint_artifacts_v1(null, 3)`;
  expect(firstPage.map((listed) => listed.artifact_id)).toEqual(everyId.slice(0, 3));
  const secondPage = await owner<{ artifact_id: string; provider_binding_key: string }[]>`
    SELECT * FROM opengeni_private.list_fenced_sandbox_checkpoint_artifacts_v1(
      ${firstPage[2]!.artifact_id}::uuid, 3)`;
  expect(secondPage.map((listed) => listed.artifact_id)).toEqual(everyId.slice(3));
  const listedKeys = new Map(
    [...firstPage, ...secondPage].map((listed) => [
      listed.artifact_id,
      listed.provider_binding_key,
    ]),
  );
  for (const fenced of main) expect(listedKeys.get(fenced.id)).toBe(key);
  expect(listedKeys.get(other.id)).toBe(other.key);
  expect(
    await shared.admin`SELECT 1 FROM opengeni_private.maintenance_claim_capabilities`,
  ).toHaveLength(0);

  const jobA = crypto.randomUUID();
  const jobB = crypto.randomUUID();
  for (const [resolution, note, ids, reservation] of [
    ["requeue", " ", null, null],
    ["forget", "note", null, null],
    // Reserving and forgetting objects need the exact ids the operator deletes.
    ["reserve", "ops job 123", null, jobA],
    ["deleted", "removed by ops job", null, jobA],
    ["deleted", "removed by ops job", [main[0]!.id, null], jobA],
    ["deleted", "removed by ops job", [], jobA],
    // ...and the reservation id of the job.
    ["reserve", "ops job 123", [main[0]!.id], null],
    ["deleted", "removed by ops job", [main[0]!.id], null],
    // A reservation is one way: nothing hands a reserved checkpoint back.
    ["release", "ops job 123", [main[0]!.id], jobA],
  ] as const) {
    await expect(
      resolveAsOwner(key, resolution, note, ids as (string | null)[] | null, reservation),
    ).rejects.toMatchObject({ code: "22023" });
  }
  // A fenced checkpoint must be reserved before its deletion is recorded.
  await expect(
    resolveAsOwner(key, "deleted", "removed by ops job", [main[0]!.id], jobA),
  ).rejects.toMatchObject({ code: "22023" });
  // Every named id must be an artifact of that binding in the starting state,
  // or nothing changes.
  await expect(
    resolveAsOwner(key, "reserve", "ops job 123", [main[0]!.id, other.id], jobA),
  ).rejects.toMatchObject({ code: "22023" });
  expect((await row(main[0]!.id)).state).toBe("delete_fenced");

  expect(
    await resolveAsOwner(
      key,
      "reserve",
      "ops job 123",
      [main[0]!.id, main[0]!.id, main[1]!.id],
      jobA,
    ),
  ).toBe(2);
  // Repeating the call whose answer was lost changes nothing and succeeds.
  expect(
    await resolveAsOwner(key, "reserve", "ops job 123", [main[0]!.id, main[1]!.id], jobA),
  ).toBe(0);
  for (const reserved of main.slice(0, 2)) {
    expect(await row(reserved.id)).toMatchObject({
      state: "delete_reserved",
      delete_after: null,
      delete_fence_refusals: 5,
      last_delete_error: "reserved for deletion outside GC: ops job 123",
    });
  }
  const listed = await owner<{ artifact_id: string; state: string; reservation: string | null }[]>`
    SELECT * FROM opengeni_private.list_fenced_sandbox_checkpoint_artifacts_v1(null, 10)`;
  expect(
    new Map(listed.map((entry) => [entry.artifact_id, [entry.state, entry.reservation]])),
  ).toEqual(
    new Map([
      [main[0]!.id, ["delete_reserved", jobA]],
      [main[1]!.id, ["delete_reserved", jobA]],
      [main[2]!.id, ["delete_fenced", null]],
      [other.id, ["delete_fenced", null]],
    ]),
  );
  // GC never claims or counts as due a reserved checkpoint, even one due by
  // time; the inventory counts it under its own state.
  await makeDue(main[0]!.id, true);
  expect((await row(main[0]!.id)).delete_after).not.toBeNull();
  const [due] = await runtime<{ due: boolean }[]>`
    SELECT opengeni_private.sandbox_checkpoint_artifact_gc_due_v1(60000) AS due`;
  expect(due!.due).toBe(false);
  expect(await gcPass(FENCE)).toHaveLength(0);
  const counts = await countSandboxCheckpointArtifactsByState(app.db);
  expect(counts).toMatchObject({ delete_reserved: 2, delete_fenced: 2 });
  // While its object is being deleted, nothing but the owner's resolve moves a
  // reserved checkpoint: a binding-wide requeue takes only the fenced one.
  expect(await resolveAsOwner(key, "requeue", "credential owns main again", null)).toBe(1);
  expect((await row(main[0]!.id)).state).toBe("delete_reserved");
  expect((await row(main[1]!.id)).state).toBe("delete_reserved");
  await expect(
    resolveAsOwner(key, "requeue", "credential owns main again", [main[0]!.id]),
  ).rejects.toMatchObject({ code: "22023" });

  // Another job can neither reserve nor record a checkpoint job A reserved.
  for (const resolution of ["reserve", "deleted"]) {
    await expect(
      resolveAsOwner(key, resolution, "ops job 456", [main[1]!.id], jobB),
    ).rejects.toMatchObject({ code: "22023" });
  }
  expect(await row(main[1]!.id)).toMatchObject({
    state: "delete_reserved",
    last_delete_error: "reserved for deletion outside GC: ops job 123",
  });
  expect(
    await resolveAsOwner(
      key,
      "deleted",
      "removed by ops job 123",
      [main[0]!.id, main[1]!.id],
      jobA,
    ),
  ).toBe(2);
  // Repeating it after a lost answer, or replaying the reserve, changes nothing.
  expect(
    await resolveAsOwner(
      key,
      "deleted",
      "removed by ops job 123",
      [main[0]!.id, main[1]!.id],
      jobA,
    ),
  ).toBe(0);
  expect(await resolveAsOwner(key, "reserve", "ops job 123", [main[0]!.id], jobA)).toBe(0);
  await expect(
    resolveAsOwner(key, "reserve", "ops job 123", [main[0]!.id, main[2]!.id], jobA),
  ).rejects.toMatchObject({ code: "22023" });
  for (const deleted of main.slice(0, 2)) {
    expect(await row(deleted.id)).toMatchObject({
      state: "deleted",
      delete_after: null,
      last_delete_error: "deleted outside GC after delete_fenced: removed by ops job 123",
    });
  }
  expect(await row(main[2]!.id)).toMatchObject({
    state: "delete_pending",
    delete_attempts: 0,
    delete_fence_refusals: 0,
    last_delete_error: "requeued after delete_fenced: credential owns main again",
  });
  expect(await resolveAsOwner(key, "requeue", "credential owns main again", null)).toBe(0);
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
  expect(claims.map((claim) => claim.id)).toEqual([main[2]!.id]);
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
  expect((await row(main[2]!.id)).state).toBe("deleted");
});

test("an identical resolve running while the first is in flight succeeds without changing anything again", async () => {
  const fenced = [
    await artifact("main", { state: "delete_fenced", attempts: 7, refusals: 5 }),
    await artifact("main", { state: "delete_fenced", attempts: 7, refusals: 5 }),
  ];
  const key = fenced[0]!.key;
  const ids = fenced.map((fencedArtifact) => fencedArtifact.id);
  const job = crypto.randomUUID();
  expect(await resolveAsOwner(key, "reserve", "ops job 789", ids, job)).toBe(2);
  const second = postgres(shared.ownerUrl, {
    max: 1,
    onnotice: () => undefined,
    connection: { search_path: shared.schema },
  });
  let finishFirst!: () => void;
  const firstHeld = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  let firstMoved!: () => void;
  const moved = new Promise<void>((resolve) => {
    firstMoved = resolve;
  });
  const first = owner.begin(async (tx) => {
    const [result] = await tx<{ changed: number }[]>`
      SELECT opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1(
        ${key}, 'deleted', 'removed by ops job 789', ${ids}::uuid[], ${job}::uuid) AS changed`;
    firstMoved();
    await firstHeld;
    return result!.changed;
  });
  try {
    const [secondBackend] = await second<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    await moved;
    // The retry is sent now, waits on the first call's row locks, then finds
    // its work done.
    const retry = second<{ changed: number }[]>`
      SELECT opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1(
        ${key}, 'deleted', 'removed by ops job 789', ${ids}::uuid[], ${job}::uuid) AS changed`.execute();
    // Commit the first call only once the retry is blocked on its row locks.
    for (let waited = 0; ; waited += 1) {
      const [blocked] = await shared.admin<{ waiting: boolean }[]>`
        SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity
        WHERE pid = ${secondBackend!.pid}`;
      if (blocked?.waiting) break;
      if (waited >= 200) throw new Error("the retry never waited on the first call's locks");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    finishFirst();
    expect(await first).toBe(2);
    expect((await retry)[0]!.changed).toBe(0);
  } finally {
    finishFirst();
    await first.catch(() => undefined);
    await second.end();
  }
  for (const deleted of fenced) expect((await row(deleted.id)).state).toBe("deleted");
});

test("registering the same provider object never revives a fenced or reserved checkpoint, only a failed one", async () => {
  const ids = await tenant();
  const data = receipt(`im-${crypto.randomUUID()}`);
  const { key, value } = binding("main");
  const input = {
    ...ids,
    sandboxGroupId: crypto.randomUUID(),
    sourceLeaseId: crypto.randomUUID(),
    sourceLeaseEpoch: 1,
    sourceInstanceId: "box",
    sourceWorkspaceGeneration: 2,
    providerBindingKey: key,
    providerBinding: value,
    workspaceArchive: data.archive,
    workspaceArchiveMeta: data.descriptor,
    registrationIdentity: "provider_object" as const,
  };
  const registered = await registerSandboxCheckpointArtifact(app.db, input);
  await shared.admin.begin(async (tx) => {
    await tx`SELECT set_config('opengeni.sandbox_recovery_protocol_v2','1',true)`;
    await tx`UPDATE sandbox_checkpoint_artifacts SET state = 'delete_fenced',
      delete_fence_refusals = 5, last_delete_error = ${FENCE} WHERE id = ${registered.id}`;
  });
  // An operator may have listed it to delete its object: it stays fenced
  // until the owner resolves it.
  await expect(registerSandboxCheckpointArtifact(app.db, input)).rejects.toBeInstanceOf(
    SandboxCheckpointArtifactRegistrationConflictError,
  );
  expect(await row(registered.id)).toMatchObject({
    state: "delete_fenced",
    delete_fence_refusals: 5,
  });
  expect(
    await resolveAsOwner(key, "reserve", "ops job 124", [registered.id], crypto.randomUUID()),
  ).toBe(1);
  await expect(registerSandboxCheckpointArtifact(app.db, input)).rejects.toBeInstanceOf(
    SandboxCheckpointArtifactRegistrationConflictError,
  );
  expect((await row(registered.id)).state).toBe("delete_reserved");

  // A failed one with refusals behind it is revived and starts its count again.
  await shared.admin.begin(async (tx) => {
    await tx`SELECT set_config('opengeni.sandbox_recovery_protocol_v2','1',true)`;
    await tx`UPDATE sandbox_checkpoint_artifacts SET state = 'delete_failed',
      delete_after = now(), delete_fence_refusals = 4 WHERE id = ${registered.id}`;
  });
  expect(await registerSandboxCheckpointArtifact(app.db, input)).toEqual({
    id: registered.id,
    state: "candidate",
    objectId: data.descriptor.snapshotId,
  });
  expect(await row(registered.id)).toMatchObject({
    state: "candidate",
    last_delete_error: null,
    delete_fence_refusals: 0,
  });
});
