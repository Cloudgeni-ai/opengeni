/**
 * Migrations 2036 and 2050: retirement of workspace archive tars nothing
 * references. The definers run as an owner that row security binds (the
 * production posture), called by the restricted runtime role in each
 * workspace's scope.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  grantDeferredRuntimeAccess,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  claimSandboxArchiveRetirements,
  createDb,
  dryRunSandboxArchiveObjects,
  listSandboxArchiveRetirementWorkspaces,
  observeSandboxArchiveObjects,
  pruneSandboxArchiveRetirements,
  sandboxArchiveRetirementAvailable,
  sandboxArchiveRetirementDryRunAvailable,
  settleSandboxArchiveRetirement,
  summarizeSandboxArchiveRetirements,
  type SandboxArchiveListedObject,
} from "../src";

setDefaultTimeout(180_000);

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const MIN_AGE = DAY;
const QUARANTINE = 7 * DAY;
const CLAIM_TTL = 10 * 60_000;

let shared: RestrictedRuntimeTestDatabase;
let client: ReturnType<typeof createDb>;
let availableBeforeGrant: boolean | null = null;
let dryRunAvailableBeforeGrant: boolean | null = null;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("archive-retirement");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
  availableBeforeGrant = await sandboxArchiveRetirementAvailable(client.db);
  dryRunAvailableBeforeGrant = await sandboxArchiveRetirementDryRunAvailable(client.db);
  await grantDeferredRuntimeAccess(shared.admin);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

type Scope = { accountId: string; workspaceId: string };

const id = () => crypto.randomUUID();
const hex = (length: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(length / 2)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

async function workspace(): Promise<Scope> {
  const [account] =
    await shared.admin`INSERT INTO managed_accounts(name) VALUES ('archive retirement') RETURNING id`;
  const [created] =
    await shared.admin`INSERT INTO workspaces(account_id, name) VALUES (${account!.id}, 'archive retirement') RETURNING id`;
  await shared.admin`INSERT INTO workspace_inference_controls(account_id, workspace_id)
    VALUES (${account!.id}, ${created!.id})`;
  return { accountId: account!.id as string, workspaceId: created!.id as string };
}

function archiveKey(scope: Scope, group: string, upload: string | null = id()): string {
  const revision = `wa1:${String(Date.now()).padStart(13, "0")}:${hex(64)}`;
  return `sandbox-archives/v1/${scope.accountId}/${scope.workspaceId}/${group}/${revision}${
    upload === null ? "" : `.${upload}`
  }.tar`;
}

function ref(key: string) {
  return {
    schema: "sandbox_archive_object_v1",
    key,
    sha256: hex(64),
    bytes: 1024,
    backend: "s3-compatible",
  };
}

function listed(key: string, ageMs = 2 * DAY, bytes = 1_000): SandboxArchiveListedObject {
  return { key, bytes, lastModified: new Date(Date.now() - ageMs) };
}

async function lease(
  scope: Scope,
  group: string,
  options: {
    current?: string;
    previous?: string;
    resumeExtra?: Record<string, unknown>;
    publicRecovery?: Record<string, unknown>;
    capture?: boolean;
  } = {},
): Promise<string> {
  const leaseId = id();
  const sessionState: Record<string, unknown> = {};
  if (options.current) sessionState.workspaceArchiveRef = ref(options.current);
  if (options.previous) sessionState.workspaceArchivePrevRef = ref(options.previous);
  const resume = { sessionState, ...options.resumeExtra };
  const capture = options.capture === true;
  await shared.admin.begin(async (tx) => {
    await tx`SELECT set_config('opengeni.sandbox_recovery_protocol_v2', '1', true)`;
    await tx`INSERT INTO sandbox_leases(id, account_id, workspace_id, sandbox_group_id, liveness,
        instance_id, backend, lease_epoch, workspace_generation, archive_generation,
        resume_backend_id, resume_state, public_recovery, expires_at,
        archive_capture_id, archive_capture_operation_id, archive_capture_provider_request_id,
        archive_capture_attempt, archive_capture_generation, archive_capture_started_at,
        archive_capture_deadline_at)
      VALUES (${leaseId}, ${scope.accountId}, ${scope.workspaceId}, ${group},
        ${capture ? "warm" : "cold"}, ${capture ? "box" : null}, 'modal', 1, 2, 2, 'modal',
        ${JSON.stringify(resume)}::text::jsonb,
        ${options.publicRecovery ? JSON.stringify(options.publicRecovery) : null}::text::jsonb,
        ${new Date("2100-01-01T00:00:00Z")},
        ${capture ? id() : null}, ${capture ? id() : null}, ${capture ? id() : null},
        ${capture ? 1 : null}, ${capture ? 2 : null},
        ${capture ? new Date(Date.now() - HOUR) : null},
        ${capture ? new Date(Date.now() + HOUR) : null})`;
  });
  return leaseId;
}

async function setLeaseRefs(leaseId: string, current: string | null, previous: string | null) {
  const sessionState: Record<string, unknown> = {};
  if (current) sessionState.workspaceArchiveRef = ref(current);
  if (previous) sessionState.workspaceArchivePrevRef = ref(previous);
  await shared.admin.begin(async (tx) => {
    await tx`SELECT set_config('opengeni.sandbox_recovery_protocol_v2', '1', true)`;
    await tx`UPDATE sandbox_leases
      SET resume_state = ${JSON.stringify({ sessionState })}::text::jsonb
      WHERE id = ${leaseId}`;
  });
}

/**
 * A chat of the workspace using sandbox group `group` (its own id by
 * default), optionally archived, private to another person, and with a
 * sandbox envelope.
 */
async function chat(
  scope: Scope,
  options: {
    group?: string;
    envelope?: Record<string, unknown>;
    archived?: boolean;
    privateToSomeoneElse?: boolean;
  } = {},
): Promise<string> {
  const sessionId = id();
  await shared.admin.begin(async (tx) => {
    // The session triggers run as the row-security-bound owner, so they read
    // sessions through its protocol policy: set what every runtime
    // transaction sets (the RLS scope statement) instead of relying on
    // another trigger to set it first.
    await tx`SELECT set_config('opengeni.account_id', ${scope.accountId}, true),
      set_config('opengeni.workspace_id', ${scope.workspaceId}, true),
      set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
    await tx`
      INSERT INTO sessions(id, account_id, workspace_id, initial_message, model,
        reasoning_effort, latency_mode, sandbox_backend, sandbox_group_id, tool_policy,
        root_session_id, status, created_by_kind, created_by_subject_id)
      VALUES (${sessionId}, ${scope.accountId}, ${scope.workspaceId}, 'archive retirement',
        'test-model', 'medium', 'standard', 'none', ${options.group ?? sessionId},
        ${tx.json({ mode: "explicit", inheritedFromSessionId: null })}, ${sessionId},
        'idle', 'subject', 'user:archive-retirement')`;
    if (options.envelope) {
      await tx`INSERT INTO sandbox_session_envelopes(account_id, workspace_id, session_id, envelope)
        VALUES (${scope.accountId}, ${scope.workspaceId}, ${sessionId},
          ${JSON.stringify(options.envelope)}::text::jsonb)`;
    }
    if (options.archived || options.privateToSomeoneElse) {
      // As the restrictive visibility policy sees it: a chat private to a
      // person the caller is not, archived for everyone.
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE sessions SET
          archived_at = CASE WHEN ${options.archived === true} THEN now() - interval '30 days'
            ELSE archived_at END,
          visibility = CASE WHEN ${options.privateToSomeoneElse === true} THEN 'user_private'
            ELSE visibility END,
          owner_organization_membership_id = CASE WHEN ${options.privateToSomeoneElse === true}
            THEN gen_random_uuid() ELSE owner_organization_membership_id END,
          owner_subject_id = CASE WHEN ${options.privateToSomeoneElse === true}
            THEN 'user:someone-else' ELSE owner_subject_id END
        WHERE id = ${sessionId}`;
      await tx`SET LOCAL session_replication_role = origin`;
    }
  });
  return sessionId;
}

async function envelope(scope: Scope, envelopeBody: Record<string, unknown>): Promise<void> {
  await chat(scope, { envelope: envelopeBody });
}

async function portableSelection(scope: Scope, group: string, key: string): Promise<void> {
  await shared.admin`INSERT INTO audit_events(account_id, workspace_id, subject_id, action,
      target_type, target_id, metadata)
    VALUES (${scope.accountId}, ${scope.workspaceId}, 'operator', 'sandbox.portable_copy.selected',
      'sandbox_group', ${group},
      ${JSON.stringify({ version: 1, request: { action: "select", ref: ref(key) } })}::text::jsonb)`;
}

async function observe(scope: Scope, objects: SandboxArchiveListedObject[], minAgeMs = MIN_AGE) {
  return await observeSandboxArchiveObjects(client.db, { ...scope, objects, minAgeMs });
}

async function claim(scope: Scope, claimId = id()) {
  const claims = await claimSandboxArchiveRetirements(client.db, {
    ...scope,
    claimId,
    limit: 50,
    quarantineMs: QUARANTINE,
    claimTtlMs: CLAIM_TTL,
  });
  return { claimId, keys: claims.map((entry) => entry.objectKey).sort(), claims };
}

type LedgerRow = {
  object_key: string;
  state: string;
  delete_attempts: number;
  delete_after: Date | null;
  last_delete_error: string | null;
  sandbox_group_id: string;
};

async function ledger(scope: Scope): Promise<LedgerRow[]> {
  return (await shared.admin`SELECT object_key, state, delete_attempts, delete_after,
      last_delete_error, sandbox_group_id
    FROM opengeni_private.sandbox_archive_retirements
    WHERE workspace_id = ${scope.workspaceId}
    ORDER BY object_key`) as unknown as LedgerRow[];
}

async function age(keys: string[], unreferencedForMs: number): Promise<void> {
  await shared.admin`UPDATE opengeni_private.sandbox_archive_retirements
    SET first_unreferenced_at = now() - ${`${Math.round(unreferencedForMs / 1000)} seconds`}::interval
    WHERE object_key = ANY(${keys}::text[])`;
}

describe("sandbox archive retirement", () => {
  test("the routines are withheld until granted, and PUBLIC never has them", async () => {
    expect(availableBeforeGrant).toBe(false);
    expect(dryRunAvailableBeforeGrant).toBe(false);
    expect(await sandboxArchiveRetirementAvailable(client.db)).toBe(true);
    // Once granted, the runtime may run the dry run too: it calls only the
    // observing definer.
    expect(await sandboxArchiveRetirementDryRunAvailable(client.db)).toBe(true);
    const [publicExecute] = await shared.admin`
      SELECT bool_or(acl.grantee = 0) AS granted
      FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
      WHERE p.pronamespace = 'opengeni_private'::regnamespace
        AND acl.privilege_type = 'EXECUTE'
        AND p.oid = ANY(ARRAY[
          'opengeni_private.observe_sandbox_archive_objects_v1(jsonb, bigint)'::regprocedure,
          'opengeni_private.sandbox_archive_retirement_summary_v1(bigint, integer)'::regprocedure,
          'opengeni_private.claim_sandbox_archive_retirements_v1(uuid, integer, bigint, bigint)'::regprocedure])`;
    expect(publicExecute).toEqual({ granted: false });
  });

  test("observation reports the bytes of each class", async () => {
    const scope = await workspace();
    const [live, busy, orphan] = [id(), id(), id()];
    const current = archiveKey(scope, live);
    await lease(scope, live, { current });
    await lease(scope, busy, { capture: true });
    const observed = await observe(scope, [
      listed(current, 2 * DAY, 10),
      listed(archiveKey(scope, live), 2 * DAY, 20),
      listed(archiveKey(scope, busy), 2 * DAY, 40),
      listed(archiveKey(scope, orphan), 2 * DAY, 80),
      listed(archiveKey(scope, orphan), HOUR, 160),
    ]);
    expect(observed).toMatchObject({
      referenced: 1,
      busy: 1,
      tooYoung: 1,
      quarantined: 2,
      referencedBytes: 10,
      busyBytes: 40,
      tooYoungBytes: 160,
      unreferencedBytes: 100,
      foreignBytes: 0,
    });
    // A key of an account this database does not have is ignored, with its bytes.
    const foreign = { accountId: id(), workspaceId: id() };
    expect(await observe(foreign, [listed(archiveKey(foreign, id()), 2 * DAY, 320)])).toMatchObject(
      { ignored: 1, quarantined: 0, foreignBytes: 320, unreferencedBytes: 0 },
    );
  });

  test("unreferenced groups say why nothing names them", async () => {
    const scope = await workspace();
    const [superseded, deleted, archived, restored, none] = [id(), id(), id(), id(), id()];
    await lease(scope, superseded, { current: archiveKey(scope, superseded) });
    await shared.admin`INSERT INTO retired_session_sandbox_groups(account_id, workspace_id, sandbox_group_id)
      VALUES (${scope.accountId}, ${scope.workspaceId}, ${deleted})`;
    // Every chat of the group archived, one private to someone else.
    await chat(scope, { group: archived, archived: true });
    await chat(scope, { group: archived, archived: true, privateToSomeoneElse: true });
    // A chat restored after its sandbox was forgotten.
    await chat(scope, { group: restored, archived: true });
    await chat(scope, { group: restored, privateToSomeoneElse: true });
    const groups: string[] = [superseded, deleted, archived, restored, none];
    const observed = await observe(
      scope,
      groups.flatMap((group, index) => [
        listed(archiveKey(scope, group), 2 * DAY, 100 * (index + 1)),
        listed(archiveKey(scope, group), 2 * DAY, 100 * (index + 1)),
      ]),
    );
    expect(observed.quarantined).toBe(10);
    expect(observed.unreferencedBytes).toBe(3_000);
    expect(
      [...observed.unreferencedGroups].sort(
        (a, b) => groups.indexOf(a.sandboxGroupId) - groups.indexOf(b.sandboxGroupId),
      ),
    ).toEqual([
      { sandboxGroupId: superseded, objects: 2, bytes: 200, cause: "superseded" },
      { sandboxGroupId: deleted, objects: 2, bytes: 400, cause: "deleted_chat" },
      { sandboxGroupId: archived, objects: 2, bytes: 600, cause: "archived_chat" },
      { sandboxGroupId: restored, objects: 2, bytes: 800, cause: "live_chat" },
      { sandboxGroupId: none, objects: 2, bytes: 1_000, cause: "no_chat" },
    ]);
  });

  test("an archived chat's envelope keeps its keys, also when the chat is private", async () => {
    const scope = await workspace();
    const [shared_, privately] = [id(), id()];
    const [sharedKey, privateKey, privatePrevious] = [
      archiveKey(scope, shared_),
      archiveKey(scope, privately),
      archiveKey(scope, privately),
    ];
    // The archived-chat sweep forgot both sandboxes: only the envelopes remain.
    await chat(scope, {
      group: shared_,
      archived: true,
      envelope: { sessionState: { workspaceArchiveRef: ref(sharedKey) } },
    });
    await chat(scope, {
      group: privately,
      archived: true,
      privateToSomeoneElse: true,
      envelope: {
        sessionState: {
          workspaceArchiveRef: ref(privateKey),
          workspaceArchivePrevRef: ref(privatePrevious),
        },
      },
    });
    const observed = await observe(
      scope,
      [sharedKey, privateKey, privatePrevious].map((key) => listed(key)),
    );
    expect(observed).toMatchObject({ referenced: 3, quarantined: 0, unreferencedGroups: [] });
    expect(await ledger(scope)).toEqual([]);
  });

  test("CURRENT and PREVIOUS of every lease are never quarantined or claimed", async () => {
    const scope = await workspace();
    const [groupA, groupB] = [id(), id()];
    const [currentA, previousA, olderA, currentB] = [
      archiveKey(scope, groupA),
      archiveKey(scope, groupA),
      archiveKey(scope, groupA),
      archiveKey(scope, groupB),
    ];
    await lease(scope, groupA, { current: currentA, previous: previousA });
    await lease(scope, groupB, { current: currentB });
    const observed = await observe(
      scope,
      [currentA, previousA, olderA, currentB].map((key) => listed(key)),
    );
    expect(observed).toMatchObject({ listed: 4, referenced: 3, busy: 0, quarantined: 1 });
    expect((await ledger(scope)).map((row) => row.object_key)).toEqual([olderA]);
    await age([olderA], QUARANTINE + HOUR);
    expect((await claim(scope)).keys).toEqual([olderA]);
  });

  test("a group with no lease row is quarantined, then claimed only after the quarantine", async () => {
    const scope = await workspace();
    const group = id();
    const keys = [archiveKey(scope, group), archiveKey(scope, group, null)].sort();
    const observed = await observe(
      scope,
      keys.map((key) => listed(key, 3 * DAY, 5_000)),
    );
    expect(observed).toMatchObject({ referenced: 0, quarantined: 2, refreshed: 0 });
    const rows = await ledger(scope);
    expect(rows.map((row) => [row.object_key, row.state, row.sandbox_group_id])).toEqual(
      keys.map((key) => [key, "quarantined", group]),
    );
    // Seen again: refreshed, still quarantined from the first sighting.
    expect(
      await observe(
        scope,
        keys.map((key) => listed(key, 3 * DAY, 5_000)),
      ),
    ).toMatchObject({
      quarantined: 0,
      refreshed: 2,
    });

    expect((await claim(scope)).keys).toEqual([]);
    await age(keys, QUARANTINE - HOUR);
    expect((await claim(scope)).keys).toEqual([]);
    expect(
      await listSandboxArchiveRetirementWorkspaces(client.db, {
        quarantineMs: QUARANTINE,
        claimTtlMs: CLAIM_TTL,
        limit: 1000,
      }),
    ).not.toContainEqual(scope);
    await age(keys, QUARANTINE + HOUR);
    expect(
      await listSandboxArchiveRetirementWorkspaces(client.db, {
        quarantineMs: QUARANTINE,
        claimTtlMs: CLAIM_TTL,
        limit: 1000,
      }),
    ).toContainEqual(scope);
    const claimed = await claim(scope);
    expect(claimed.keys).toEqual(keys);
    expect(claimed.claims.every((entry) => entry.bytes === 5_000)).toBe(true);
    for (const key of keys) {
      expect(
        await settleSandboxArchiveRetirement(client.db, {
          objectKey: key,
          claimId: claimed.claimId,
          deleted: true,
          retryAfterMs: 1_000,
        }),
      ).toBe(true);
    }
    expect((await ledger(scope)).map((row) => row.state)).toEqual(["deleted", "deleted"]);
    expect((await claim(scope)).keys).toEqual([]);
  });

  test("a deleted workspace of a known account is retired too", async () => {
    const known = await workspace();
    const scope = { accountId: known.accountId, workspaceId: id() };
    const key = archiveKey(scope, id());
    expect(await observe(scope, [listed(key)])).toMatchObject({ quarantined: 1 });
    await age([key], QUARANTINE + HOUR);
    expect((await claim(scope)).keys).toEqual([key]);
  });

  test("keys of an account this database does not have are never quarantined", async () => {
    // Another deployment writing the same bucket and prefix.
    const scope = { accountId: id(), workspaceId: id() };
    const key = archiveKey(scope, id());
    expect(await observe(scope, [listed(key)])).toMatchObject({
      listed: 1,
      ignored: 1,
      quarantined: 0,
    });
    expect(await ledger(scope)).toEqual([]);
    // Even a ledger row from elsewhere is refused at claim time.
    await shared.admin`INSERT INTO opengeni_private.sandbox_archive_retirements(
        data_schema, object_key, account_id, workspace_id, sandbox_group_id, bytes,
        object_last_modified, first_unreferenced_at, last_seen_unreferenced_at, state)
      VALUES (${shared.schema}, ${key}, ${scope.accountId}, ${scope.workspaceId},
        ${key.split("/")[4]!}, 1000, now() - interval '30 days', now() - interval '30 days',
        now(), 'quarantined')`;
    expect((await claim(scope)).keys).toEqual([]);
    expect((await ledger(scope)).map((row) => row.state)).toEqual(["quarantined"]);
  });

  test("objects younger than the minimum age, never under six hours, are ignored", async () => {
    const scope = await workspace();
    const group = id();
    const fresh = archiveKey(scope, group);
    const fiveHours = archiveKey(scope, group);
    const observed = await observe(scope, [listed(fresh, HOUR)]);
    expect(observed).toMatchObject({ listed: 1, tooYoung: 1, quarantined: 0 });
    // A smaller minimum age than the floor is raised to six hours.
    expect(await observe(scope, [listed(fiveHours, 5 * HOUR)], HOUR)).toMatchObject({
      tooYoung: 1,
      quarantined: 0,
    });
    expect(await ledger(scope)).toEqual([]);
  });

  test("keys of a busy group are skipped", async () => {
    const scope = await workspace();
    const [capturing, recovering, late, historical, fresh] = [id(), id(), id(), id(), id()];
    await lease(scope, capturing, { capture: true });
    await lease(scope, recovering, {
      resumeExtra: { opengeniAutomaticCheckpointRecovery: { version: 1, status: "accepted" } },
    });
    await lease(scope, fresh, {
      resumeExtra: { opengeniFreshWorkspaceRecovery: { version: 1, status: "accepted" } },
    });
    await lease(scope, late, {
      resumeExtra: {
        opengeniRecovery: {
          lateArchiveCapture: { version: 1, captureId: id(), recordedAt: new Date().toISOString() },
        },
      },
    });
    await lease(scope, historical, { resumeExtra: { opengeniHistoricalArchiveRecoveryId: id() } });
    const keys = [capturing, recovering, late, historical, fresh].map((group) =>
      archiveKey(scope, group),
    );
    const observed = await observe(
      scope,
      keys.map((key) => listed(key)),
    );
    expect(observed).toMatchObject({ listed: 5, busy: 5, referenced: 0, quarantined: 0 });
    expect(await ledger(scope)).toEqual([]);
  });

  test("session envelopes and portable copy selections keep their keys", async () => {
    const scope = await workspace();
    const [enveloped, selected, nested] = [id(), id(), id()];
    const envelopeKey = archiveKey(scope, enveloped);
    const envelopePrevious = archiveKey(scope, enveloped);
    const selectedKey = archiveKey(scope, selected);
    const nestedKey = archiveKey(scope, nested);
    const unreferenced = archiveKey(scope, enveloped);
    await envelope(scope, {
      backendId: "modal",
      sessionState: {
        workspaceArchiveRef: ref(envelopeKey),
        workspaceArchivePrevRef: ref(envelopePrevious),
      },
    });
    // Anywhere in the envelope, not only the two slots.
    await envelope(scope, { history: [{ note: { archive: { key: nestedKey } } }] });
    await portableSelection(scope, selected, selectedKey);
    const observed = await observe(
      scope,
      [envelopeKey, envelopePrevious, selectedKey, nestedKey, unreferenced].map((key) =>
        listed(key),
      ),
    );
    expect(observed).toMatchObject({ referenced: 4, quarantined: 1 });
    expect((await ledger(scope)).map((row) => row.object_key)).toEqual([unreferenced]);
  });

  test("non-canonical keys and other workspaces' keys are ignored", async () => {
    const scope = await workspace();
    const other = await workspace();
    const group = id();
    const canonical = archiveKey(scope, group);
    const objects = [
      `sandbox-archives/v1/${scope.accountId}/${scope.workspaceId}/${group}/not-a-revision.tar`,
      `${canonical}.bak`,
      canonical.replace(".tar", ".zip"),
      archiveKey(scope, group).replace(/\.([0-9a-f-]{36})\.tar$/, ".not-a-uuid.tar"),
      `sandbox-archives/v1/${scope.accountId}/${scope.workspaceId}/${"-".repeat(36)}/wa1:${"1".repeat(13)}:${hex(64)}.tar`,
      archiveKey(other, group),
      `other-prefix/${canonical}`,
    ];
    const observed = await observe(
      scope,
      objects.map((key) => listed(key)),
    );
    expect(observed).toMatchObject({ listed: objects.length, ignored: objects.length });
    expect(await ledger(scope)).toEqual([]);
    expect(await ledger(other)).toEqual([]);
  });

  test("a key referenced again is released on observation and refused at claim time", async () => {
    const scope = await workspace();
    const group = id();
    const [first, second, third] = [
      archiveKey(scope, group),
      archiveKey(scope, group),
      archiveKey(scope, group),
    ];
    expect(
      await observe(
        scope,
        [first, second, third].map((key) => listed(key)),
      ),
    ).toMatchObject({
      quarantined: 3,
    });
    // A lease now names the first two (it should not happen; it is counted).
    const leaseId = await lease(scope, group, { current: first });
    expect(await observe(scope, [listed(first)])).toMatchObject({ released: 1, referenced: 1 });
    await setLeaseRefs(leaseId, third, second);
    await age([second, third], QUARANTINE + HOUR);
    // The claim's own check finds both referenced and releases their rows.
    expect((await claim(scope)).keys).toEqual([]);
    expect(await ledger(scope)).toEqual([]);
  });

  test("the claim waits while publication holds a lease of the group", async () => {
    const scope = await workspace();
    const group = id();
    const leaseId = await lease(scope, group, { current: archiveKey(scope, group) });
    const old = archiveKey(scope, group);
    expect(await observe(scope, [listed(old)])).toMatchObject({ quarantined: 1 });
    await age([old], QUARANTINE + HOUR);
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = shared.admin.begin(async (tx) => {
      await tx`SELECT id FROM sandbox_leases WHERE id = ${leaseId} FOR UPDATE`;
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    try {
      expect((await claim(scope)).keys).toEqual([]);
    } finally {
      release.resolve();
      await holder;
    }
    expect((await ledger(scope)).map((row) => row.state)).toEqual(["quarantined"]);
    expect((await claim(scope)).keys).toEqual([old]);
  });

  test("a failed delete backs off, a stale claim cannot settle, and tombstones are pruned", async () => {
    const scope = await workspace();
    const key = archiveKey(scope, id());
    await observe(scope, [listed(key)]);
    await age([key], QUARANTINE + HOUR);
    const first = await claim(scope);
    expect(first.claims).toEqual([{ objectKey: key, bytes: 1_000, deleteAttempts: 0 }]);
    // A deleting row is listed again: it stays claimed.
    expect(await observe(scope, [listed(key)])).toMatchObject({ refreshed: 1 });
    expect((await ledger(scope))[0]!.state).toBe("deleting");
    expect(
      await settleSandboxArchiveRetirement(client.db, {
        objectKey: key,
        claimId: first.claimId,
        deleted: false,
        error: "storage unavailable",
        retryAfterMs: HOUR,
      }),
    ).toBe(true);
    const [failed] = await ledger(scope);
    expect(failed).toMatchObject({
      state: "delete_failed",
      delete_attempts: 1,
      last_delete_error: "storage unavailable",
    });
    expect(failed!.delete_after!.getTime()).toBeGreaterThan(Date.now() + HOUR - 5 * 60_000);
    expect((await claim(scope)).keys).toEqual([]);
    await shared.admin`UPDATE opengeni_private.sandbox_archive_retirements
      SET delete_after = now() - interval '1 second' WHERE object_key = ${key}`;
    const second = await claim(scope);
    expect(second.claims).toEqual([{ objectKey: key, bytes: 1_000, deleteAttempts: 1 }]);
    expect(
      await settleSandboxArchiveRetirement(client.db, {
        objectKey: key,
        claimId: first.claimId,
        deleted: true,
        retryAfterMs: 1_000,
      }),
    ).toBe(false);
    // A claim that outlives its TTL is claimed again by a later pass.
    await shared.admin`UPDATE opengeni_private.sandbox_archive_retirements
      SET delete_claimed_at = now() - interval '11 minutes' WHERE object_key = ${key}`;
    const third = await claim(scope);
    expect(third.keys).toEqual([key]);
    expect(
      await settleSandboxArchiveRetirement(client.db, {
        objectKey: key,
        claimId: second.claimId,
        deleted: true,
        retryAfterMs: 1_000,
      }),
    ).toBe(false);
    expect(
      await settleSandboxArchiveRetirement(client.db, {
        objectKey: key,
        claimId: third.claimId,
        deleted: true,
        retryAfterMs: 1_000,
      }),
    ).toBe(true);
    expect((await ledger(scope))[0]).toMatchObject({ state: "deleted", last_delete_error: null });

    // A deleted key listed again (its delete did not take) starts over.
    expect(await observe(scope, [listed(key)])).toMatchObject({ refreshed: 1 });
    expect((await ledger(scope))[0]!.state).toBe("quarantined");
    expect((await claim(scope)).keys).toEqual([]);
    await age([key], QUARANTINE + HOUR);
    const fourth = await claim(scope);
    await settleSandboxArchiveRetirement(client.db, {
      objectKey: key,
      claimId: fourth.claimId,
      deleted: true,
      retryAfterMs: 1_000,
    });
    expect(await pruneSandboxArchiveRetirements(client.db, 30 * DAY, 500)).toBe(0);
    await shared.admin`UPDATE opengeni_private.sandbox_archive_retirements
      SET deleted_at = now() - interval '31 days' WHERE object_key = ${key}`;
    expect(await pruneSandboxArchiveRetirements(client.db, 30 * DAY, 500)).toBe(1);
    expect(await ledger(scope)).toEqual([]);
  });

  test("the summary shows totals, what enforce would delete now, ages and top groups", async () => {
    const scope = await workspace();
    const [big, small] = [id(), id()];
    const bigKeys = [archiveKey(scope, big), archiveKey(scope, big)];
    const smallKey = archiveKey(scope, small);
    await observe(scope, [
      ...bigKeys.map((key) => listed(key, 2 * DAY, 4_000_000_000)),
      listed(smallKey, 2 * DAY, 10),
    ]);
    await age(bigKeys, QUARANTINE + HOUR);
    const summary = await summarizeSandboxArchiveRetirements(client.db, {
      quarantineMs: QUARANTINE,
      topGroups: 1000,
    });
    expect(summary.states.quarantined!.objects).toBeGreaterThanOrEqual(3);
    expect(summary.deletableNow.bytes).toBeGreaterThanOrEqual(8_000_000_000);
    expect(summary.byAge.map((entry) => entry.age)).toContain("7 to 30 days");
    const groups = summary.topGroups.filter((entry) => entry.workspaceId === scope.workspaceId);
    expect(groups).toEqual([
      { ...scope, sandboxGroupId: big, objects: 2, bytes: 8_000_000_000 },
      { ...scope, sandboxGroupId: small, objects: 1, bytes: 10 },
    ]);
  });

  test("a dry run reports what observation would quarantine and keeps nothing", async () => {
    // The migration owner runs it, granted or not.
    const owner = createDb(shared.ownerUrl, { max: 1, searchPath: shared.schema });
    try {
      expect(await sandboxArchiveRetirementDryRunAvailable(owner.db)).toBe(true);
      const scope = await workspace();
      const [live, forgotten, enveloped, earlier] = [id(), id(), id(), id()];
      const [current, previous, older] = [
        archiveKey(scope, live),
        archiveKey(scope, live),
        archiveKey(scope, live),
      ];
      const orphan = archiveKey(scope, forgotten);
      const young = archiveKey(scope, forgotten);
      const envelopeKey = archiveKey(scope, enveloped);
      const alreadyQuarantined = archiveKey(scope, earlier);
      await lease(scope, live, { current, previous });
      await envelope(scope, { sessionState: { workspaceArchiveRef: ref(envelopeKey) } });
      await observe(scope, [listed(alreadyQuarantined)]);
      const before = await shared.admin`SELECT object_key, last_seen_unreferenced_at, updated_at
        FROM opengeni_private.sandbox_archive_retirements
        WHERE workspace_id = ${scope.workspaceId}`;
      expect(before.map((row) => row.object_key)).toEqual([alreadyQuarantined]);

      const result = await dryRunSandboxArchiveObjects(owner.db, {
        ...scope,
        objects: [
          listed(current, 2 * DAY, 10),
          listed(previous, 2 * DAY, 20),
          listed(older, 2 * DAY, 40),
          listed(orphan, 3 * DAY, 80),
          listed(young, HOUR, 160),
          listed(envelopeKey, 2 * DAY, 320),
          listed(alreadyQuarantined, 2 * DAY, 640),
        ],
        minAgeMs: MIN_AGE,
      });
      expect(result.observation).toMatchObject({
        listed: 7,
        ignored: 0,
        tooYoung: 1,
        referenced: 3,
        busy: 0,
        quarantined: 2,
        refreshed: 1,
        tooYoungBytes: 160,
        referencedBytes: 350,
        unreferencedBytes: 760,
      });
      expect(
        [...result.observation.unreferencedGroups].sort((a, b) =>
          a.sandboxGroupId < b.sandboxGroupId ? -1 : 1,
        ),
      ).toEqual(
        [
          { sandboxGroupId: live, objects: 1, bytes: 40, cause: "superseded" as const },
          { sandboxGroupId: forgotten, objects: 1, bytes: 80, cause: "no_chat" as const },
          { sandboxGroupId: earlier, objects: 1, bytes: 640, cause: "no_chat" as const },
        ].sort((a, b) => (a.sandboxGroupId < b.sandboxGroupId ? -1 : 1)),
      );

      // Nothing was kept: the ledger is exactly as before.
      const after = await shared.admin`SELECT object_key, last_seen_unreferenced_at, updated_at
        FROM opengeni_private.sandbox_archive_retirements
        WHERE workspace_id = ${scope.workspaceId}`;
      expect(after).toEqual(before);
    } finally {
      await owner.close();
    }
  });
});
