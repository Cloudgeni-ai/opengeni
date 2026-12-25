import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  KNOWLEDGE_FILE_PARSER_VERSION,
  type ApiRouteDeps,
  type SessionWorkflowClient,
} from "@opengeni/core";
import {
  claimWorkspaceDeletionCleanups,
  createDb,
  createWorkspace,
  listDueWorkspaceDeletionCleanups,
  settleWorkspaceDeletionCleanups,
  withRlsContext,
  type DbClient,
} from "@opengeni/db";
import { sql } from "drizzle-orm";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { siteSqlTransport } from "../src/site-sql/access";
import {
  drainWorkspaceDeletionCleanups,
  startWorkspaceDeletionCleanupPump,
} from "../src/workspace-deletion-cleanup";
import { deleteWorkspaceForRequest } from "../src/workspace-deletion";

/**
 * A deleted workspace's objects outside Postgres (Site SQL Durable Objects,
 * stored app package and Site Data files) lose their rows to the cascade.
 * The deletion transaction records them in a durable outbox, so a removal
 * that fails right after the deletion is retried until it succeeds.
 */

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

const BUCKET = "workspace-files";
const GATEWAY = {
  sitesGatewayInternalOrigin: "https://internal.sites.test",
  sitesGatewaySecret: "workspace-deletion-cleanup-secret-0123456789",
};

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-workspace-deletion-cleanup");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("workspace deletion cleanup tests require PostgreSQL");
    }
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

type OutboxRow = {
  kind: string;
  target_key: string;
  bucket: string | null;
  claim_id: string | null;
  attempt_count: number;
  last_error: string | null;
  due: boolean;
};

async function outbox(workspaceId: string): Promise<OutboxRow[]> {
  return await shared!.admin<OutboxRow[]>`
    select kind, target_key, bucket, claim_id, attempt_count, last_error,
      next_attempt_at <= now() as due
    from workspace_deletion_cleanup_outbox where workspace_id = ${workspaceId}
    order by kind, target_key`;
}

async function makeDue(workspaceId: string, kind?: "site_sql" | "object"): Promise<void> {
  await shared!.admin`update workspace_deletion_cleanup_outbox
    set next_attempt_at = now() - interval '1 second'
    where workspace_id = ${workspaceId} and (${kind ?? null}::text is null or kind = ${kind ?? null})`;
}

/** A workspace with one Site SQL database, one app package file and one Site Data file. */
async function fixture() {
  const [account] = await shared!.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('deletion cleanup') returning id`;
  const accountId = account!.id;
  const home = await createWorkspace(client!.db, { accountId, name: "Home" });
  const personal = await createWorkspace(client!.db, { accountId, name: "Personal" });
  await shared!.admin`insert into organization_memberships
    (account_id, subject_id, status, personal_workspace_id)
    values (${accountId}, ${`user:owner-${crypto.randomUUID()}`}, 'active', ${personal.id})`;
  const doomed = await createWorkspace(client!.db, { accountId, name: "Doomed" });
  const add = async (workspaceId: string) => {
    const siteId = crypto.randomUUID();
    const exportKey = `exports/${workspaceId}/${crypto.randomUUID()}.zip`;
    const fileKey = `site-data/${workspaceId}/${crypto.randomUUID()}`;
    // Fixture rows skip their Site foreign keys.
    await shared!.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`insert into site_sql_databases (account_id, workspace_id, site_id, created_by, updated_by)
        values (${accountId}, ${workspaceId}, ${siteId}, 'user:owner', 'user:owner')`;
      await tx`insert into app_package_exports (account_id, workspace_id, object_key, expires_at, next_attempt_at)
        values (${accountId}, ${workspaceId}, ${exportKey}, now() + interval '1 day', now() + interval '1 day')`;
      await tx`insert into site_data_files (account_id, workspace_id, site_id, name, content_type,
          size_bytes, sha256, object_key, scope, owner_principal, created_by)
        values (${accountId}, ${workspaceId}, ${crypto.randomUUID()}, 'notes.txt', 'text/plain',
          0, ${"0".repeat(64)}, ${fileKey}, 'shared', 'user:owner', 'user:owner')`;
    });
    return { siteId, exportKey, fileKey };
  };
  return { accountId, home, doomed, objects: await add(doomed.id), kept: await add(home.id) };
}

function deps(objectStorage: { bucket: string; deleteObject: (key: string) => Promise<void> }) {
  return {
    db: client!.db,
    settings: testSettings({ sandboxBackend: "none" }),
    workflowClient: {
      deleteScheduledTaskSchedule: async () => undefined,
    } as unknown as SessionWorkflowClient,
    objectStorage,
  } as unknown as ApiRouteDeps;
}

describe("workspace deletion cleanup outbox", () => {
  test("a deleted workspace's uploaded files leave object storage with a later pass", async () => {
    if (!client) return;
    const f = await fixture();
    const file = async (workspaceId: string) => {
      const key = `workspaces/${workspaceId}/files/${crypto.randomUUID()}/original/a`;
      await shared!.admin`insert into files (account_id, workspace_id, filename, safe_filename,
          content_type, size_bytes, bucket, object_key, status)
        values (${f.accountId}, ${workspaceId}, 'a', 'a', 'text/plain', 1, ${BUCKET}, ${key}, 'ready')`;
      return key;
    };
    const [uploaded, kept] = [await file(f.doomed.id), await file(f.home.id)];
    const removed: string[] = [];
    // Text a worker read for Knowledge, still waiting beside its original.
    const readId = crypto.randomUUID();
    const texts = `${uploaded!.replace(/original\/a$/u, "")}text/${KNOWLEDGE_FILE_PARSER_VERSION}`;
    const storage = {
      bucket: BUCKET,
      getObjectBytes: async (key: string) =>
        key === `${texts}/read.json`
          ? { bytes: new TextEncoder().encode(JSON.stringify({ readId })), contentType: "" }
          : null,
      deleteObject: async (key: string) => {
        removed.push(key);
      },
    };
    await deleteWorkspaceForRequest(deps(storage), {
      accountId: f.accountId,
      workspaceId: f.doomed.id,
    });
    // The request doesn't wait for them: a workspace can hold very many.
    expect(removed).not.toContain(uploaded);
    expect(await outbox(f.doomed.id)).toContainEqual({
      kind: "object",
      target_key: uploaded!,
      bucket: BUCKET,
      claim_id: null,
      attempt_count: 0,
      last_error: null,
      due: true,
    });
    await drainWorkspaceDeletionCleanups({ db: client.db, objectStorage: storage });
    expect(removed).toContain(uploaded);
    expect(removed).toContain(`${texts}/read.json`);
    expect(removed).toContain(`${texts}/${readId}.json`);
    expect(removed).not.toContain(kept);
    expect((await outbox(f.doomed.id)).filter((row) => row.kind === "object")).toEqual([]);
  }, 60_000);

  test("objects whose removal fails at deletion stay recorded and are removed by a later pass", async () => {
    if (!client) return;
    const f = await fixture();
    const attempted: string[] = [];
    await deleteWorkspaceForRequest(
      deps({
        bucket: BUCKET,
        deleteObject: async (key) => {
          attempted.push(key);
          throw new Error("object storage is down");
        },
      }),
      { accountId: f.accountId, workspaceId: f.doomed.id },
    );
    expect(
      (
        await shared!.admin<{ count: number }[]>`
          select count(*)::int as count from workspaces where id = ${f.doomed.id}`
      )[0]!.count,
    ).toBe(0);
    // The request tried every stored file once, right after the commit.
    expect(attempted.toSorted()).toEqual([f.objects.exportKey, f.objects.fileKey].toSorted());

    // Every object outlives its cascaded row as a released, backed-off record;
    // the surviving workspace's objects are not recorded.
    const recorded = await outbox(f.doomed.id);
    expect(recorded.map((row) => [row.kind, row.target_key, row.bucket])).toEqual(
      [
        ["object", f.objects.exportKey, BUCKET],
        ["object", f.objects.fileKey, BUCKET],
        ["site_sql", f.objects.siteId, null],
      ].toSorted((a, b) => `${a[0]}${a[1]}`.localeCompare(`${b[0]}${b[1]}`)),
    );
    for (const row of recorded) {
      expect(row.claim_id).toBeNull();
      expect(row.attempt_count).toBe(1);
      expect(row.due).toBe(false);
      expect(row.last_error).toBeTruthy();
    }
    expect(await outbox(f.home.id)).toEqual([]);

    // Another workspace's context never sees them; the retry pass sees them
    // only once they are due.
    const visibleToHome = await withRlsContext(
      client!.db,
      { accountId: f.accountId, workspaceId: f.home.id },
      async (tx) =>
        (await tx.execute(
          sql`select count(*)::int as count from workspace_deletion_cleanup_outbox`,
        )) as unknown as { count: number }[],
    );
    expect(visibleToHome[0]!.count).toBe(0);
    const dueBefore = await listDueWorkspaceDeletionCleanups(client!.db, 200);
    expect(dueBefore.some((row) => row.workspaceId === f.doomed.id)).toBe(false);
    await makeDue(f.doomed.id);
    expect(
      (await listDueWorkspaceDeletionCleanups(client!.db, 200)).filter(
        (row) => row.workspaceId === f.doomed.id,
      ),
    ).toHaveLength(3);

    // Storage recovers and the Site gateway answers: the next pass removes
    // everything and deletes the records.
    const removed: string[] = [];
    const resets: string[] = [];
    const realFetch = siteSqlTransport.fetch;
    siteSqlTransport.fetch = async (input) => {
      resets.push(String(input));
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json", "x-og-site-db-legacy-erase": "erased" },
      });
    };
    try {
      await drainWorkspaceDeletionCleanups({
        db: client!.db,
        settings: testSettings({ sandboxBackend: "none", ...GATEWAY }),
        objectStorage: {
          bucket: BUCKET,
          deleteObject: async (key) => {
            removed.push(key);
          },
        },
      });
    } finally {
      siteSqlTransport.fetch = realFetch;
    }
    expect(removed.toSorted()).toEqual([f.objects.exportKey, f.objects.fileKey].toSorted());
    expect(resets).toHaveLength(1);
    expect(resets[0]).toContain(f.objects.siteId);
    expect(await outbox(f.doomed.id)).toEqual([]);
  }, 180_000);

  test("a removal that never answers or leaves a copy behind keeps its row; other workspaces settle", async () => {
    if (!client) return;
    const stuck = await fixture();
    const healthy = await fixture();
    const unconfirmed = await fixture();
    for (const f of [stuck, healthy, unconfirmed]) {
      await deleteWorkspaceForRequest(
        deps({
          bucket: BUCKET,
          deleteObject: async () => {
            throw new Error("object storage is down");
          },
        }),
        { accountId: f.accountId, workspaceId: f.doomed.id },
      );
      await makeDue(f.doomed.id);
    }

    // The stuck workspace's stored files never answer, and its Site database
    // resets but its legacy (pre-EU) copy cannot be erased yet. An earlier
    // gateway release answers a reset without saying whether every copy is gone.
    const stuckKeys = new Set([stuck.objects.exportKey, stuck.objects.fileKey]);
    const removed: string[] = [];
    const realFetch = siteSqlTransport.fetch;
    siteSqlTransport.fetch = async (input) => {
      const url = String(input);
      return new Response("{}", {
        status: 200,
        headers: {
          "content-type": "application/json",
          ...(url.includes(unconfirmed.objects.siteId)
            ? {}
            : {
                "x-og-site-db-legacy-erase": url.includes(stuck.objects.siteId)
                  ? "pending"
                  : "erased",
              }),
        },
      });
    };
    const started = Date.now();
    try {
      await drainWorkspaceDeletionCleanups({
        db: client!.db,
        settings: testSettings({ sandboxBackend: "none", ...GATEWAY }),
        objectDeleteTimeoutMs: 200,
        objectStorage: {
          bucket: BUCKET,
          deleteObject: async (key) => {
            if (stuckKeys.has(key)) return await new Promise<void>(() => undefined);
            removed.push(key);
          },
        },
      });
    } finally {
      siteSqlTransport.fetch = realFetch;
    }
    expect(Date.now() - started).toBeLessThan(10_000);

    // The healthy workspace's objects are gone with their records.
    expect(removed).toEqual(
      expect.arrayContaining([healthy.objects.exportKey, healthy.objects.fileKey]),
    );
    expect(await outbox(healthy.doomed.id)).toEqual([]);
    // The stuck workspace's records stay, released with a backoff and the reason.
    const kept = await outbox(stuck.doomed.id);
    expect(kept.map((row) => [row.kind, row.target_key])).toEqual(
      [
        ["object", stuck.objects.exportKey],
        ["object", stuck.objects.fileKey],
        ["site_sql", stuck.objects.siteId],
      ].toSorted((a, b) => `${a[0]}${a[1]}`.localeCompare(`${b[0]}${b[1]}`)),
    );
    for (const row of kept) {
      expect(row.claim_id).toBeNull();
      expect(row.attempt_count).toBe(2);
      expect(row.due).toBe(false);
      expect(row.last_error).toMatch(
        row.kind === "object"
          ? /did not answer within 200 ms/
          : /Site SQL reset failed: The legacy copy of the app database is not erased yet/,
      );
    }
    // A reset an earlier gateway release did not confirm keeps its record too.
    const unconfirmedRows = await outbox(unconfirmed.doomed.id);
    expect(unconfirmedRows.map((row) => [row.kind, row.last_error])).toEqual([
      [
        "site_sql",
        "Site SQL reset failed: The Site gateway did not confirm that every copy is erased (an earlier release?)",
      ],
    ]);
  }, 180_000);

  test("a held claim is not taken again or settled by anyone else", async () => {
    if (!client) return;
    const f = await fixture();
    // No object storage and no Site gateway: nothing can be removed yet.
    await deleteWorkspaceForRequest(
      {
        ...deps({ bucket: BUCKET, deleteObject: async () => undefined }),
        objectStorage: null,
      } as unknown as ApiRouteDeps,
      { accountId: f.accountId, workspaceId: f.doomed.id },
    );
    // Without object storage its files are still recorded, with no bucket.
    const recorded = await outbox(f.doomed.id);
    expect(recorded.map((row) => [row.kind, row.bucket])).toEqual([
      ["object", null],
      ["object", null],
      ["site_sql", null],
    ]);
    expect(recorded.map((row) => row.last_error)).toEqual([
      "object storage is not configured",
      "object storage is not configured",
      "Site SQL gateway is not configured",
    ]);
    await makeDue(f.doomed.id, "site_sql");

    const [due] = (await listDueWorkspaceDeletionCleanups(client!.db, 200)).filter(
      (row) => row.workspaceId === f.doomed.id,
    );
    const holder = crypto.randomUUID();
    const held = await claimWorkspaceDeletionCleanups(client!.db, {
      accountId: f.accountId,
      workspaceId: f.doomed.id,
      ids: [due!.id],
      claimId: holder,
    });
    expect(held).toHaveLength(1);
    expect(held[0]!.attemptCount).toBe(2);
    // Neither a second claim nor the retry pass takes it while it is held.
    expect(
      await claimWorkspaceDeletionCleanups(client!.db, {
        accountId: f.accountId,
        workspaceId: f.doomed.id,
        ids: [due!.id],
        claimId: crypto.randomUUID(),
      }),
    ).toEqual([]);
    expect(
      (await listDueWorkspaceDeletionCleanups(client!.db, 200)).some(
        (row) => row.workspaceId === f.doomed.id,
      ),
    ).toBe(false);
    // Only the holder settles it, and only inside its own workspace.
    expect(
      await settleWorkspaceDeletionCleanups(client!.db, {
        accountId: f.accountId,
        workspaceId: f.doomed.id,
        claimId: crypto.randomUUID(),
        removed: [due!.id],
        failed: [],
        released: [],
      }),
    ).toBe(0);
    expect(
      await settleWorkspaceDeletionCleanups(client!.db, {
        accountId: f.accountId,
        workspaceId: f.home.id,
        claimId: holder,
        removed: [due!.id],
        failed: [],
        released: [],
      }),
    ).toBe(0);
    expect(
      await settleWorkspaceDeletionCleanups(client!.db, {
        accountId: f.accountId,
        workspaceId: f.doomed.id,
        claimId: holder,
        removed: [],
        failed: [],
        released: [due!.id],
      }),
    ).toBe(1);
    // Released untried: due at once, and the attempt is not counted.
    const released = (await outbox(f.doomed.id)).find((row) => row.kind === "site_sql");
    expect(released!.claim_id).toBeNull();
    expect(released!.attempt_count).toBe(1);
    expect(released!.due).toBe(true);
  }, 180_000);

  test("files recorded while object storage was not configured are removed once it is", async () => {
    if (!client) return;
    const f = await fixture();
    await deleteWorkspaceForRequest(
      {
        ...deps({ bucket: BUCKET, deleteObject: async () => undefined }),
        objectStorage: null,
      } as unknown as ApiRouteDeps,
      { accountId: f.accountId, workspaceId: f.doomed.id },
    );
    expect((await outbox(f.doomed.id)).map((row) => [row.kind, row.target_key])).toEqual(
      [
        ["object", f.objects.exportKey],
        ["object", f.objects.fileKey],
        ["site_sql", f.objects.siteId],
      ].toSorted((a, b) => `${a[0]}${a[1]}`.localeCompare(`${b[0]}${b[1]}`)),
    );
    await makeDue(f.doomed.id);
    const removed: string[] = [];
    const realFetch = siteSqlTransport.fetch;
    siteSqlTransport.fetch = async () =>
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json", "x-og-site-db-legacy-erase": "erased" },
      });
    try {
      await drainWorkspaceDeletionCleanups({
        db: client!.db,
        settings: testSettings({ sandboxBackend: "none", ...GATEWAY }),
        objectStorage: {
          bucket: BUCKET,
          deleteObject: async (key) => {
            removed.push(key);
          },
        },
      });
    } finally {
      siteSqlTransport.fetch = realFetch;
    }
    expect(removed).toEqual(expect.arrayContaining([f.objects.exportKey, f.objects.fileKey]));
    expect(await outbox(f.doomed.id)).toEqual([]);
  }, 180_000);

  test("stopping the pump abandons removals in flight and releases every held record", async () => {
    if (!client) return;
    const first = await fixture();
    const second = await fixture();
    for (const f of [first, second]) {
      await deleteWorkspaceForRequest(
        deps({
          bucket: BUCKET,
          deleteObject: async () => {
            throw new Error("object storage is down");
          },
        }),
        { accountId: f.accountId, workspaceId: f.doomed.id },
      );
      await makeDue(f.doomed.id);
    }
    // Nothing answers: object storage and the Site gateway hang until abandoned.
    let deletesStarted = 0;
    const anyDeleteStarted = () => deletesStarted > 0;
    const realFetch = siteSqlTransport.fetch;
    siteSqlTransport.fetch = async (_input, init) =>
      await new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      });
    try {
      const stop = startWorkspaceDeletionCleanupPump({
        db: client!.db,
        settings: testSettings({ sandboxBackend: "none", ...GATEWAY }),
        objectDeleteTimeoutMs: 60_000,
        objectStorage: {
          bucket: BUCKET,
          deleteObject: async () => {
            deletesStarted += 1;
            return await new Promise<void>(() => undefined);
          },
        },
      });
      for (let waited = 0; waited < 1_500 && !anyDeleteStarted(); waited += 1) await Bun.sleep(20);
      expect(deletesStarted).toBeGreaterThan(0);
      const stopping = Date.now();
      await stop();
      expect(Date.now() - stopping).toBeLessThan(3_000);
    } finally {
      siteSqlTransport.fetch = realFetch;
    }
    // The workspace in flight and the one not reached are both released,
    // untried: due again at once, with the attempt not counted.
    for (const f of [first, second]) {
      const rows = await outbox(f.doomed.id);
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row.claim_id).toBeNull();
        expect(row.attempt_count).toBe(1);
        expect(row.due).toBe(true);
      }
    }
  }, 180_000);
});
