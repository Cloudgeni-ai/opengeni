import { stableJson } from "@opengeni/contracts";
import { type SQL, sql } from "drizzle-orm";
import { type AppRecordChange, recordAppRecordChangesInTransaction } from "../app-activity-events";
import { type Database, rawRows, withRlsContext } from "../database";
import {
  SITE_DATA_AUDIENCES,
  SITE_DATA_COLLECTION_NAME,
  SITE_DATA_DEFAULT_PAGE,
  SITE_DATA_MAX_BATCH,
  SITE_DATA_MAX_FILTERS,
  SITE_DATA_MAX_KEY_LENGTH,
  SITE_DATA_MAX_PAGE,
  SITE_DATA_MAX_SORT_KEYS,
  SITE_DATA_RECORD_OVERHEAD_BYTES,
  type SiteDataReach,
  isPlainJsonObject,
  parseSiteDataPath,
  readSiteDataPath,
  siteDataGuestMayCreate,
  siteDataGuestModifyReach,
  siteDataGuestReadReach,
  siteDataMayCreate,
  siteDataModifyReach,
  siteDataReadReach,
  siteDataScopedPerViewer,
  writeSiteDataPath,
} from "../site-data-policy";
import {
  BADGE_EVERYONE,
  badgeReadByEveryone,
  hintBadgeChanges,
  stampBadgeChanges,
  syncBadgeMatches,
} from "./badges";
import { normalizeSiteDataCollectionDefinition } from "./definitions";
import { audienceLocked, databaseErrorCode, validationError, withUnstorableErrors } from "./errors";
import {
  assertFilterValue,
  compileFilter,
  cursorTimestamp,
  decodeCursor,
  encodeCursor,
  sortKey,
} from "./queries";
import {
  type CollectionRow,
  type FileRow,
  type RecordRow,
  UUID,
  type UsageRow,
  num,
  toCollection,
  toFile,
  toRecord,
} from "./rows";
import { type SiteDataChangeFact, sameJson, siteDataActorKind } from "./support";
import {
  SITE_DATA_CHANGES_KEPT,
  SITE_DATA_CHANGE_RECORD_IDS,
  SITE_DATA_FILES_CHANGE,
  SITE_DATA_VALIDATION_MS_PER_OPERATION,
  type SiteDataCaller,
  type SiteDataChange,
  type SiteDataCollection,
  SiteDataError,
  type SiteDataFile,
  type SiteDataLimits,
  type SiteDataQueryResult,
  type SiteDataRecord,
  type SiteDataRecordRef,
  type SiteDataScope,
  type SiteDataStore,
  type SiteDataStoreOptions,
  type SiteDataStoredFile,
  type SiteDataTouchedRecord,
  type SiteDataWriteResultItem,
  type SiteDataWriteSummary,
  pathLiteral,
} from "./types";

export function publicSiteDataFile(file: SiteDataStoredFile): SiteDataFile {
  const { objectKey: _objectKey, ...rest } = file;
  return rest;
}

function recordBytes(data: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(data), "utf8");
}

/** Storage charged against quotas for a record of this JSON size. */
export function siteDataChargedBytes(sizeBytes: number): number {
  return sizeBytes + SITE_DATA_RECORD_OVERHEAD_BYTES;
}

// --- the store -------------------------------------------------------------

export function createPostgresSiteDataStore(
  db: Database,
  storeOptions: SiteDataStoreOptions = {},
): SiteDataStore {
  const scoped = <T>(scope: SiteDataScope, fn: (tx: Database) => Promise<T>) =>
    withRlsContext(db, { accountId: scope.accountId, workspaceId: scope.workspaceId }, fn);

  /**
   * A write transaction that reports its change events after it commits.
   * The listener only hears about committed work, and a failed listener
   * never fails the write.
   */
  const writing = async <T>(
    scope: SiteDataScope,
    fn: (tx: Database, changes: SiteDataChange[]) => Promise<T>,
  ): Promise<T> => {
    let changes: SiteDataChange[] = [];
    const result = await scoped(scope, (tx) => {
      changes = [];
      return fn(tx, changes);
    });
    const listener = storeOptions.onChange;
    if (listener)
      for (const change of changes) {
        try {
          listener(change);
        } catch {
          // Hints are best effort; open pages fall back to polling.
        }
      }
    return result;
  };

  // Collections carry their own record count and charged bytes, maintained
  // in the write transaction, so no read ever counts a collection.
  const loadCollections = async (tx: Database, scope: SiteDataScope) => {
    const rows = await rawRows<CollectionRow>(
      tx,
      sql`select c.* from site_data_collections c
        where c.workspace_id = ${scope.workspaceId} and c.site_id = ${scope.siteId}
        order by c.name`,
    );
    return rows.map(toCollection);
  };

  // `lock` reads the row under its row lock, the lock a sync's first run
  // and the previous release's marks take to make it members-only: a
  // setting read this way is current, never a value one of them replaced.
  const loadCollection = async (tx: Database, scope: SiteDataScope, name: string, lock = false) => {
    const rows = await rawRows<CollectionRow>(
      tx,
      sql`select c.* from site_data_collections c
        where c.workspace_id = ${scope.workspaceId} and c.site_id = ${scope.siteId} and c.name = ${name}
        ${lock ? sql`for update` : sql``}`,
    );
    return rows[0] ? toCollection(rows[0]) : null;
  };

  const requireCollection = async (
    tx: Database,
    scope: SiteDataScope & { guest?: boolean },
    name: string,
    lock = false,
  ) => {
    if (typeof name !== "string" || !SITE_DATA_COLLECTION_NAME.test(name))
      throw new SiteDataError("not_found", `Collection ${String(name)} does not exist`);
    const collection = await loadCollection(tx, scope, name, lock);
    if (!collection) throw new SiteDataError("not_found", `Collection ${name} does not exist`);
    // Guests see only collections the owner opened to them.
    if (scope.guest === true && collection.guestAccess === "none")
      throw new SiteDataError("forbidden", `Guests cannot use ${name}; sign in to continue`, {
        reason: "guest_access",
      });
    return collection;
  };

  /** Read reach for this caller: guests by the collection's guest rule. */
  const readReach = (caller: SiteDataCaller, collection: SiteDataCollection): SiteDataReach =>
    caller.guest === true
      ? siteDataGuestReadReach(collection, collection.guestAccess)
      : siteDataReadReach(collection, caller.role);

  const mayCreate = (caller: SiteDataCaller, collection: SiteDataCollection): boolean =>
    caller.guest === true
      ? siteDataGuestMayCreate(collection, collection.guestAccess)
      : siteDataMayCreate(collection, caller.role);

  const modifyReach = (caller: SiteDataCaller, collection: SiteDataCollection): SiteDataReach =>
    caller.guest === true
      ? siteDataGuestModifyReach(collection, collection.guestAccess)
      : siteDataModifyReach(collection, caller.role);

  /**
   * Guests (anonymous viewers of a public Site) read the Site's shared files,
   * as every other viewer does, but never upload, delete or see private ones.
   */
  const refuseGuestFileWrites = (caller: SiteDataCaller) => {
    if (caller.guest === true)
      throw new SiteDataError("forbidden", "Sign in to use this app's files", {
        reason: "guest_access",
      });
  };

  /** The files a caller may see: managers all, guests shared only, viewers shared and their own. */
  const visibleFiles = (caller: SiteDataCaller): SQL =>
    caller.role === "manager"
      ? sql``
      : caller.guest === true
        ? sql`and f.scope = 'shared'`
        : sql`and (f.scope = 'shared' or f.owner_principal = ${caller.principal})`;

  /**
   * The write windows a caller counts against: managers share one generous
   * window per Site, apart from viewers and Site frames, who count per person
   * and per Site.
   */
  const writeWindows = (
    caller: SiteDataCaller,
    limits: SiteDataLimits,
  ): Array<[string, number, string]> =>
    caller.role === "manager" && !caller.framed
      ? [["manager:*", limits.managerWritesPerMinute, "This app's managers are writing too fast."]]
      : [
          [caller.principal, limits.viewerWritesPerMinute, "Too many writes."],
          ["*", limits.siteWritesPerMinute, "This app is receiving too many writes."],
        ];

  /** Add operations to one fixed one-minute window and return its total. */
  const countRateWindow = async (
    tx: Database,
    caller: SiteDataCaller,
    principal: string,
    operations: number,
  ) => {
    const [row] = await rawRows<{ operations: number }>(
      tx,
      sql`insert into site_data_rate_windows
          (account_id, workspace_id, site_id, principal_key, window_started_at, operations)
        values (${caller.accountId}, ${caller.workspaceId}, ${caller.siteId}, ${principal},
          date_trunc('minute', now()), ${operations})
        on conflict (workspace_id, site_id, principal_key) do update set
          operations = case
            when site_data_rate_windows.window_started_at = excluded.window_started_at
            then least(site_data_rate_windows.operations + excluded.operations, 1000000000)
            else excluded.operations end,
          window_started_at = excluded.window_started_at
        returning operations`,
    );
    return row?.operations ?? 0;
  };

  /** Whether any of these collections has a JSON Schema. */
  const touchesSchema = async (tx: Database, caller: SiteDataCaller, names: readonly string[]) => {
    const valid = [...new Set(names)].filter((name) => SITE_DATA_COLLECTION_NAME.test(name));
    if (valid.length === 0) return false;
    const [row] = await rawRows<{ found: boolean }>(
      tx,
      sql`select exists (
          select 1 from site_data_collections
          where workspace_id = ${caller.workspaceId} and site_id = ${caller.siteId}
            and name in (${sql.join(
              valid.map((name) => sql`${name}`),
              sql`, `,
            )})
            and json_schema is not null
        ) as found`,
    );
    return row?.found === true;
  };

  /**
   * The stored size of the records a write merges into, in collections with
   * a schema, found as the write will find them (a key in a per-viewer
   * collection is the caller's own). Reads only sizes, and stops once
   * `enough` bytes are found.
   */
  const touchedStoredBytes = async (
    tx: Database,
    caller: SiteDataCaller,
    touched: readonly SiteDataTouchedRecord[],
    enough: number,
  ): Promise<number> => {
    const collections = new Map<string, SiteDataCollection | null>();
    let bytes = 0;
    for (const ref of touched) {
      if (bytes >= enough) break;
      if (typeof ref.collection !== "string" || !SITE_DATA_COLLECTION_NAME.test(ref.collection))
        continue;
      if (!collections.has(ref.collection))
        collections.set(ref.collection, await loadCollection(tx, caller, ref.collection));
      const collection = collections.get(ref.collection);
      if (!collection?.jsonSchema) continue;
      let rows: Array<{ size_bytes: number }> = [];
      if (ref.id !== undefined) {
        if (typeof ref.id !== "string" || !UUID.test(ref.id)) continue;
        rows = await rawRows<{ size_bytes: number }>(
          tx,
          sql`select size_bytes from site_data_records
            where workspace_id = ${caller.workspaceId} and collection_id = ${collection.id}
              and id = ${ref.id}`,
        );
      } else if (typeof ref.key === "string") {
        const scope = siteDataScopedPerViewer(collection.accessMode) ? caller.principal : "";
        rows = await rawRows<{ size_bytes: number }>(
          tx,
          sql`select size_bytes from site_data_records
            where workspace_id = ${caller.workspaceId} and collection_id = ${collection.id}
              and key_scope = ${scope} and record_key = ${ref.key}`,
        );
      }
      bytes += num(rows[0]?.size_bytes);
    }
    return bytes;
  };

  /**
   * Add (or, with a negative amount, refund) validation time on the Site's
   * and the workspace's current one-minute windows and return both totals
   * and the current window's start (epoch seconds). A window from an earlier
   * minute starts over; totals never go below zero.
   */
  const addValidationTime = async (
    tx: Database,
    caller: SiteDataCaller,
    micros: number,
  ): Promise<[number, number, number]> => {
    const [site] = await rawRows<{
      validation_micros: string | number;
      window_epoch: string | number;
    }>(
      tx,
      sql`insert into site_data_validation_windows
          (account_id, workspace_id, site_id, window_started_at, validation_micros)
        values (${caller.accountId}, ${caller.workspaceId}, ${caller.siteId},
          date_trunc('minute', now()), greatest(0, ${micros}::bigint))
        on conflict (workspace_id, site_id) do update set
          validation_micros = case
            when site_data_validation_windows.window_started_at = excluded.window_started_at
            then least(greatest(0, site_data_validation_windows.validation_micros + ${micros}::bigint),
              1000000000000000)
            else excluded.validation_micros end,
          window_started_at = excluded.window_started_at
        returning validation_micros,
          extract(epoch from window_started_at)::bigint as window_epoch`,
    );
    const [workspace] = await rawRows<{ validation_micros: string | number }>(
      tx,
      sql`insert into site_data_workspace_validation_windows
          (account_id, workspace_id, window_started_at, validation_micros)
        values (${caller.accountId}, ${caller.workspaceId},
          date_trunc('minute', now()), greatest(0, ${micros}::bigint))
        on conflict (workspace_id) do update set
          validation_micros = case
            when site_data_workspace_validation_windows.window_started_at = excluded.window_started_at
            then least(
              greatest(0, site_data_workspace_validation_windows.validation_micros + ${micros}::bigint),
              1000000000000000)
            else excluded.validation_micros end,
          window_started_at = excluded.window_started_at
        returning validation_micros`,
    );
    return [
      num(site?.validation_micros),
      num(workspace?.validation_micros),
      num(site?.window_epoch),
    ];
  };

  /** Serialize every write to one Site's data and return its totals. */
  const lockUsage = async (tx: Database, scope: SiteDataScope) => {
    await tx.execute(
      sql`insert into site_data_usage (account_id, workspace_id, site_id)
        values (${scope.accountId}, ${scope.workspaceId}, ${scope.siteId})
        on conflict (workspace_id, site_id) do nothing`,
    );
    const [row] = await rawRows<UsageRow>(
      tx,
      sql`select collection_count, record_count, record_bytes, file_count, file_bytes
        from site_data_usage where workspace_id = ${scope.workspaceId} and site_id = ${scope.siteId}
        for update`,
    );
    if (!row) throw new SiteDataError("not_found", "App not found");
    return {
      collectionCount: row.collection_count,
      recordCount: num(row.record_count),
      recordBytes: num(row.record_bytes),
      fileCount: row.file_count,
      fileBytes: num(row.file_bytes),
    };
  };

  /**
   * Viewers write only to an active Site. Checked inside the write
   * transaction, holding the Site row, so archiving cannot race a write.
   */
  const assertWritableSite = async (tx: Database, caller: SiteDataCaller) => {
    if (caller.role === "manager" && !caller.framed) return;
    const [row] = await rawRows<{ status: string }>(
      tx,
      sql`select status from workspace_artifacts
        where workspace_id = ${caller.workspaceId} and id = ${caller.siteId}
        for share`,
    );
    if (!row) throw new SiteDataError("not_found", "App not found");
    if (row.status !== "active") throw new SiteDataError("forbidden", "This app is archived");
  };

  const workspaceBytes = async (tx: Database, scope: SiteDataScope) => {
    const [row] = await rawRows<{ total: string | number | null }>(
      tx,
      sql`select coalesce(sum(record_bytes + file_bytes), 0) as total
        from site_data_usage where workspace_id = ${scope.workspaceId}`,
    );
    return num(row?.total);
  };

  /**
   * Apply a transaction's usage delta and, when it changed something, take
   * the Site's next change number in the same statement (the caller holds
   * the usage row lock, so numbers follow commit order). Only while the Site
   * is watched does the change also go to the outbox and the listener, so an
   * unwatched Site pays nothing beyond the counter.
   */
  const applyUsage = async (
    tx: Database,
    caller: SiteDataCaller,
    delta: Partial<
      Record<"collections" | "records" | "recordBytes" | "files" | "fileBytes", number>
    >,
    change?: { changes: SiteDataChange[]; fact: SiteDataChangeFact | null },
  ) => {
    const bump = change?.fact ? 1 : 0;
    const [row] = await rawRows<{ change_seq: string | number; live: boolean | null }>(
      tx,
      sql`update site_data_usage set
          collection_count = greatest(0, collection_count + ${delta.collections ?? 0}),
          record_count = greatest(0, record_count + ${delta.records ?? 0}),
          record_bytes = greatest(0, record_bytes + ${delta.recordBytes ?? 0}),
          file_count = greatest(0, file_count + ${delta.files ?? 0}),
          file_bytes = greatest(0, file_bytes + ${delta.fileBytes ?? 0}),
          change_seq = change_seq + ${bump}::bigint,
          updated_at = now()
        where workspace_id = ${caller.workspaceId} and site_id = ${caller.siteId}
        returning change_seq, live_until > now() as live`,
    );
    const fact = change?.fact;
    if (!row || !fact || row.live !== true) return;
    const seq = num(row.change_seq);
    const recordIds = [...new Set(fact.recordIds ?? [])];
    const collections = [...new Set(fact.collections)].sort();
    await tx.execute(
      sql`insert into site_data_changes
          (account_id, workspace_id, site_id, change_seq, kind, collections, op_counts, record_ids,
           truncated, actor_kind, chain_depth)
        values (${caller.accountId}, ${caller.workspaceId}, ${caller.siteId}, ${seq}, ${fact.kind},
          ${JSON.stringify(collections)}::jsonb, ${JSON.stringify(fact.opCounts ?? {})}::jsonb,
          ${JSON.stringify(recordIds.slice(0, SITE_DATA_CHANGE_RECORD_IDS))}::jsonb,
          ${recordIds.length > SITE_DATA_CHANGE_RECORD_IDS}, ${siteDataActorKind(caller)},
          ${Math.max(0, Math.min(32767, Math.trunc(caller.chainDepth ?? 0)))})
        on conflict do nothing`,
    );
    // Keep the newest changes only; pruning every few changes is enough.
    if (seq % 20 === 0)
      await tx.execute(
        sql`delete from site_data_changes
          where workspace_id = ${caller.workspaceId} and site_id = ${caller.siteId}
            and change_seq <= ${seq - SITE_DATA_CHANGES_KEPT}`,
      );
    change.changes.push({
      accountId: caller.accountId,
      workspaceId: caller.workspaceId,
      siteId: caller.siteId,
      seq,
      kind: fact.kind,
      collections,
    });
  };

  const fileQuota = async (
    tx: Database,
    caller: SiteDataCaller,
    usage: { fileBytes: number },
    sizeBytes: number,
    limits: SiteDataLimits,
  ) => {
    if (sizeBytes > limits.maxFileBytes)
      throw new SiteDataError(
        "quota_exceeded",
        `A file can be at most ${Math.floor(limits.maxFileBytes / (1024 * 1024))} MB`,
        { quota: "file_bytes", limit: limits.maxFileBytes },
      );
    if (usage.fileBytes + sizeBytes > limits.fileBytesPerSite)
      throw new SiteDataError("quota_exceeded", "This app's file storage is full", {
        quota: "site_file_bytes",
        limit: limits.fileBytesPerSite,
      });
    if ((await workspaceBytes(tx, caller)) + sizeBytes > limits.workspaceBytes)
      throw new SiteDataError("quota_exceeded", "This workspace's app data is full", {
        quota: "workspace_bytes",
        limit: limits.workspaceBytes,
      });
  };

  const deleteValues = async (tx: Database, caller: SiteDataScope, recordId: string) => {
    await tx.execute(
      sql`delete from site_data_record_values where workspace_id = ${caller.workspaceId} and record_id = ${recordId}`,
    );
  };

  /**
   * Derive unique-set hashes and indexed values from the stored records in
   * one set-based statement, for one record or a whole collection. The unique
   * index decides conflicts atomically; the first conflicting set is returned.
   */
  const syncValues = async (
    tx: Database,
    caller: SiteDataScope,
    collection: SiteDataCollection,
    records: SQL,
  ): Promise<string | null> => {
    const owner = siteDataScopedPerViewer(collection.accessMode)
      ? sql`r.owner_principal`
      : sql`''::text`;
    const value = (field: string) =>
      sql`(r.data #> ${pathLiteral(parseSiteDataPath(field) ?? [])}::text[])`;
    const candidates: SQL[] = [];
    for (const set of collection.uniqueFields) {
      const values = set.map(value);
      candidates.push(sql`select r.account_id, r.workspace_id, r.collection_id, r.id as record_id,
          'unique'::text as kind, ${set.join("+")}::text as name, ${owner} as scope,
          encode(sha256(convert_to(jsonb_build_array(${sql.join(values, sql`, `)})::text, 'UTF8')), 'hex') as value_hash,
          null::text as value_text, null::double precision as value_num
        from site_data_records r
        where ${records} and ${sql.join(
          values.map((item) => sql`coalesce(${item}, 'null'::jsonb) <> 'null'::jsonb`),
          sql` and `,
        )}`);
    }
    for (const field of collection.indexedFields) {
      const item = value(field);
      candidates.push(sql`select r.account_id, r.workspace_id, r.collection_id, r.id as record_id,
          'index'::text as kind, ${field}::text as name, ''::text as scope, null::text as value_hash,
          case when jsonb_typeof(${item}) = 'string' then ${item} #>> '{}' end as value_text,
          case when jsonb_typeof(${item}) = 'number' then (${item} #>> '{}')::double precision end as value_num
        from site_data_records r
        where ${records} and (jsonb_typeof(${item}) = 'number'
          or (jsonb_typeof(${item}) = 'string' and char_length(${item} #>> '{}') <= 256))`);
    }
    if (candidates.length === 0) return null;
    const [conflict] = await rawRows<{ name: string }>(
      tx,
      sql`with candidates as materialized (${sql.join(candidates, sql` union all `)}),
        inserted as (
          insert into site_data_record_values
            (account_id, workspace_id, collection_id, record_id, kind, name, scope, value_hash, value_text, value_num)
          select * from candidates
          on conflict (collection_id, name, scope, value_hash) where kind = 'unique' do nothing
          returning record_id, kind, name
        )
        select c.name from candidates c
        where c.kind = 'unique' and not exists (
          select 1 from inserted i where i.record_id = c.record_id and i.kind = 'unique' and i.name = c.name)
        limit 1`,
    );
    return conflict?.name ?? null;
  };

  const uniqueConflict = (name: string, message: string, details: Record<string, unknown> = {}) =>
    new SiteDataError("conflict", message.replace("%s", name.split("+").join(" + ")), {
      reason: "unique",
      fields: name.split("+"),
      ...details,
    });

  const findRecord = async (
    tx: Database,
    caller: SiteDataCaller,
    collection: SiteDataCollection,
    ref: SiteDataRecordRef,
    lock: boolean,
  ): Promise<RecordRow | null> => {
    if (ref.id !== undefined) {
      if (typeof ref.id !== "string" || !UUID.test(ref.id)) return null;
      const rows = await rawRows<RecordRow>(
        tx,
        sql`select * from site_data_records
          where workspace_id = ${caller.workspaceId} and collection_id = ${collection.id} and id = ${ref.id}
          ${lock ? sql`for update` : sql``}`,
      );
      return rows[0] ?? null;
    }
    if (typeof ref.key !== "string") throw validationError("Give a record id or key");
    const scope = siteDataScopedPerViewer(collection.accessMode) ? caller.principal : "";
    const rows = await rawRows<RecordRow>(
      tx,
      sql`select * from site_data_records
        where workspace_id = ${caller.workspaceId} and collection_id = ${collection.id}
          and key_scope = ${scope} and record_key = ${ref.key}
        ${lock ? sql`for update` : sql``}`,
    );
    return rows[0] ?? null;
  };

  const readable = (caller: SiteDataCaller, collection: SiteDataCollection, row: RecordRow) => {
    const reach = readReach(caller, collection);
    return reach === "all" || (reach === "own" && row.owner_principal === caller.principal);
  };

  /** Turn a malformed cursor's or filter's value errors into validation, never a 500. */
  const withValueErrors = async <T>(
    given: { cursor: boolean; filters: boolean },
    run: () => Promise<T>,
  ): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (databaseErrorCode(error).startsWith("22")) {
        if (given.cursor) throw validationError("Invalid cursor for this query");
        if (given.filters)
          throw validationError(
            "A filter value can't be compared: check for impossible dates, numbers out of range, and NUL or broken Unicode characters",
          );
      }
      throw error;
    }
  };

  const store: SiteDataStore = {
    async describe(scope) {
      return scoped(scope, async (tx) => {
        const collections = await loadCollections(tx, scope);
        const [usage] = await rawRows<UsageRow>(
          tx,
          sql`select collection_count, record_count, record_bytes, file_count, file_bytes
            from site_data_usage where workspace_id = ${scope.workspaceId} and site_id = ${scope.siteId}`,
        );
        return {
          collections,
          usage: {
            collectionCount: collections.length,
            recordCount: num(usage?.record_count),
            recordBytes: num(usage?.record_bytes),
            fileCount: usage?.file_count ?? 0,
            fileBytes: num(usage?.file_bytes),
            workspaceBytes: await workspaceBytes(tx, scope),
          },
        };
      });
    },

    async getCollection(scope, name) {
      if (!SITE_DATA_COLLECTION_NAME.test(name)) return null;
      return scoped(scope, (tx) => loadCollection(tx, scope, name));
    },

    async consumeRate(caller, kind, operations, limits, validation) {
      const windows: Array<[string, number, string]> =
        kind === "read"
          ? [[`read:${caller.principal}`, limits.viewerReadsPerMinute, "Too many requests."]]
          : writeWindows(caller, limits);
      // Committed on its own, before any work, so failed attempts count too.
      return scoped(caller, async (tx) => {
        for (const [principal, limit, message] of windows) {
          const total = await countRateWindow(tx, caller, principal, operations);
          if (total > limit)
            throw new SiteDataError("rate_limited", `${message} Try again in a minute.`, {
              retryAfterSeconds: 60,
            });
        }
        if (kind !== "write" || !validation || !(validation.reserveMs > 0))
          return { reservedMs: 0, windowStartedAt: null };
        if (!validation.schema && !(await touchesSchema(tx, caller, validation.collections ?? [])))
          return { reservedMs: 0, windowStartedAt: null };
        // Patches and increments validate the whole merged record: reserve
        // for the stored records they touch too, within the request's cap.
        let reserveMs = validation.reserveMs;
        const perByte = validation.reserveMsPerStoredByte ?? 0;
        const maxMs = validation.maxReserveMs ?? reserveMs;
        if (validation.touched?.length && perByte > 0 && reserveMs < maxMs) {
          const stored = await touchedStoredBytes(
            tx,
            caller,
            validation.touched,
            (maxMs - reserveMs) / perByte,
          );
          reserveMs = Math.min(maxMs, reserveMs + stored * perByte);
        }
        const micros = Math.ceil(reserveMs * 1000);
        const [site, workspace, windowStartedAt] = await addValidationTime(tx, caller, micros);
        if (site > limits.siteValidationMsPerMinute * 1000)
          throw new SiteDataError(
            "rate_limited",
            "This app has used its schema-checking time for this minute. Try again in a minute.",
            { retryAfterSeconds: 60, quota: "site_validation_time" },
          );
        if (workspace > limits.workspaceValidationMsPerMinute * 1000)
          throw new SiteDataError(
            "rate_limited",
            "This workspace's apps have used their schema-checking time for this minute. Try again in a minute.",
            { retryAfterSeconds: 60, quota: "workspace_validation_time" },
          );
        return { reservedMs: reserveMs, windowStartedAt };
      });
    },

    async settleValidation(caller, time, limits) {
      const reserved = Math.max(0, time.reservedMs);
      const spent = Math.max(0, time.spentMs);
      if (reserved === 0 && spent === 0) return;
      const extra = spent < 1 ? 0 : Math.ceil(spent / SITE_DATA_VALIDATION_MS_PER_OPERATION);
      const spentMicros = Math.ceil(spent * 1000);
      const reservedMicros = Math.ceil(reserved * 1000);
      await scoped(caller, async (tx) => {
        if (extra > 0)
          for (const [principal] of writeWindows(caller, limits))
            await countRateWindow(tx, caller, principal, extra);
        // Refund or charge the difference only within the window the
        // reservation was taken from; once the minute rolled over, that
        // window is gone and only the overrun lands on the current one.
        const [now] = await rawRows<{ window_epoch: string | number }>(
          tx,
          sql`select extract(epoch from date_trunc('minute', now()))::bigint as window_epoch`,
        );
        const sameWindow =
          reserved > 0 &&
          time.windowStartedAt !== null &&
          num(now?.window_epoch) === time.windowStartedAt;
        const delta = sameWindow
          ? spentMicros - reservedMicros
          : Math.max(0, spentMicros - reservedMicros);
        if (delta !== 0) await addValidationTime(tx, caller, delta);
      });
    },

    async defineCollection(caller, input, limits) {
      if (caller.role !== "manager" || caller.framed)
        throw new SiteDataError("forbidden", "Only the app's managers can define collections");
      const definition = normalizeSiteDataCollectionDefinition(input);
      const run = () =>
        writing(caller, async (tx, changes) => {
          // The usage lock, then the collection's row lock (as writes), so the
          // audience kept or checked below is the current one.
          const usage = await lockUsage(tx, caller);
          const existing = await loadCollection(tx, caller, definition.name, true);
          if (!existing) {
            if (usage.collectionCount >= limits.maxCollectionsPerSite)
              throw new SiteDataError(
                "quota_exceeded",
                `An app can have at most ${limits.maxCollectionsPerSite} collections`,
                { quota: "collections", limit: limits.maxCollectionsPerSite },
              );
            const [row] = await rawRows<CollectionRow>(
              tx,
              sql`insert into site_data_collections
                (account_id, workspace_id, site_id, name, access_mode, private_records, guest_access,
                 audience, json_schema, indexed_fields, unique_fields, badge, created_by, updated_by)
              values (${caller.accountId}, ${caller.workspaceId}, ${caller.siteId}, ${definition.name},
                ${definition.accessMode}, ${definition.privateRecords},
                ${definition.guestAccess ?? "none"}, ${definition.audience ?? null},
                ${definition.jsonSchema === null ? null : JSON.stringify(definition.jsonSchema)}::jsonb,
                ${JSON.stringify(definition.indexedFields)}::jsonb,
                ${JSON.stringify(definition.uniqueFields)}::jsonb,
                ${definition.badge ? JSON.stringify(definition.badge) : null}::jsonb,
                ${caller.actor}, ${caller.actor})
              returning *`,
            );
            await applyUsage(
              tx,
              caller,
              { collections: 1 },
              { changes, fact: { kind: "collection", collections: [definition.name] } },
            );
            if (definition.badge)
              await hintBadgeChanges(tx, caller, { everyone: true, principals: new Set() });
            return { collection: toCollection(row!), created: true };
          }
          if (
            existing.recordCount > 0 &&
            (existing.accessMode !== definition.accessMode ||
              existing.privateRecords !== definition.privateRecords)
          )
            throw new SiteDataError(
              "conflict",
              "Change who can read and write a collection only while it is empty",
              { reason: "access_mode_locked" },
            );
          // Widening is refused while it holds records: they may be data from
          // the workspace's shared accounts. Writes take the same usage lock,
          // so none lands between this check and the update; the row lock
          // keeps a members audience set meanwhile by a sync's first run.
          const audience = definition.audience ?? existing.audience;
          if (existing.audience === "members" && audience !== "members" && existing.recordCount > 0)
            throw audienceLocked(existing.name);
          const badge = definition.badge === undefined ? existing.badge : definition.badge;
          const [row] = await rawRows<CollectionRow>(
            tx,
            sql`update site_data_collections set
              access_mode = ${definition.accessMode},
              private_records = ${definition.privateRecords},
              guest_access = ${definition.guestAccess ?? existing.guestAccess},
              audience = ${audience ?? null},
              json_schema = ${definition.jsonSchema === null ? null : JSON.stringify(definition.jsonSchema)}::jsonb,
              indexed_fields = ${JSON.stringify(definition.indexedFields)}::jsonb,
              unique_fields = ${JSON.stringify(definition.uniqueFields)}::jsonb,
              badge = ${badge ? JSON.stringify(badge) : null}::jsonb,
              updated_by = ${caller.actor},
              updated_at = now()
            where workspace_id = ${caller.workspaceId} and id = ${existing.id}
            returning *`,
          );
          const updated = toCollection(row!);
          const valuesChanged =
            JSON.stringify(existing.indexedFields) !== JSON.stringify(updated.indexedFields) ||
            JSON.stringify(existing.uniqueFields) !== JSON.stringify(updated.uniqueFields);
          if (valuesChanged && existing.recordCount > 0) {
            // Re-derive every record's values in set-based statements.
            await tx.execute(
              sql`delete from site_data_record_values where workspace_id = ${caller.workspaceId} and collection_id = ${existing.id}`,
            );
            const conflict = await syncValues(
              tx,
              caller,
              updated,
              sql`r.workspace_id = ${caller.workspaceId} and r.collection_id = ${existing.id}`,
            );
            if (conflict)
              throw uniqueConflict(conflict, "Existing records repeat %s, so it cannot be unique");
          }
          // A changed count rule recounts every record once, here; writes then
          // keep the count current. Giving the same rule again changes nothing
          // (remove it and give it again to recount). Access decides who reads
          // which records, so it changes counts too, but only while empty.
          const countChanged =
            stableJson(existing.badge?.count ?? null) !== stableJson(updated.badge?.count ?? null);
          if (countChanged) await syncBadgeMatches(tx, caller, updated, null);
          if (
            stableJson(existing.badge) !== stableJson(updated.badge) ||
            (updated.badge && existing.accessMode !== updated.accessMode)
          )
            await hintBadgeChanges(tx, caller, { everyone: true, principals: new Set() });
          await applyUsage(
            tx,
            caller,
            {},
            { changes, fact: { kind: "collection", collections: [definition.name] } },
          );
          return { collection: updated, created: false };
        });
      return withUnstorableErrors([definition], run);
    },

    async setCollectionAudience(caller, name, audience) {
      if (caller.role !== "manager" || caller.framed)
        throw new SiteDataError("forbidden", "Only the app's managers can define collections");
      if (!SITE_DATA_AUDIENCES.includes(audience))
        throw validationError(`Audience must be one of ${SITE_DATA_AUDIENCES.join(", ")}`);
      return writing(caller, async (tx, changes) => {
        // The lock defineCollection and every write take: no record lands
        // between the check and the change, and no other setting is read here
        // or written back, so a concurrent definition keeps its own change.
        await lockUsage(tx, caller);
        const existing = await requireCollection(tx, caller, name, true);
        if (existing.audience === audience) return existing;
        if (existing.audience === "members" && existing.recordCount > 0)
          throw audienceLocked(existing.name);
        const [row] = await rawRows<CollectionRow>(
          tx,
          sql`update site_data_collections set
              audience = ${audience}, updated_by = ${caller.actor}, updated_at = now()
            where workspace_id = ${caller.workspaceId} and id = ${existing.id}
            returning *`,
        );
        // Who may read its records changed, and with them the badge counts.
        if (existing.badge)
          await hintBadgeChanges(tx, caller, { everyone: true, principals: new Set() });
        await applyUsage(
          tx,
          caller,
          {},
          { changes, fact: { kind: "collection", collections: [existing.name] } },
        );
        return toCollection(row!);
      });
    },

    async deleteCollection(caller, name) {
      if (caller.role !== "manager" || caller.framed)
        throw new SiteDataError("forbidden", "Only the app's managers can delete collections");
      return writing(caller, async (tx, changes) => {
        await lockUsage(tx, caller);
        const collection = await requireCollection(tx, caller, name);
        await tx.execute(
          sql`delete from site_data_collections where workspace_id = ${caller.workspaceId} and id = ${collection.id}`,
        );
        if (collection.badge)
          await hintBadgeChanges(tx, caller, { everyone: true, principals: new Set() });
        await applyUsage(
          tx,
          caller,
          {
            collections: -1,
            records: -collection.recordCount,
            recordBytes: -collection.recordBytes,
          },
          { changes, fact: { kind: "collection", collections: [collection.name] } },
        );
        return { deletedRecords: collection.recordCount };
      });
    },

    async resetCollection(caller, name) {
      if (caller.role !== "manager" || caller.framed)
        throw new SiteDataError("forbidden", "Only the app's managers can clear collections");
      return writing(caller, async (tx, changes) => {
        await lockUsage(tx, caller);
        const collection = await requireCollection(tx, caller, name);
        // Whose records go, for the dot, before they go.
        const owners =
          collection.badge?.dot && !badgeReadByEveryone(collection)
            ? (
                await rawRows<{ owner_principal: string }>(
                  tx,
                  sql`select distinct owner_principal from site_data_records
                    where workspace_id = ${caller.workspaceId} and collection_id = ${collection.id}`,
                )
              ).map((row) => row.owner_principal)
            : [BADGE_EVERYONE];
        await tx.execute(
          sql`delete from site_data_records where workspace_id = ${caller.workspaceId} and collection_id = ${collection.id}`,
        );
        await tx.execute(
          sql`update site_data_collections set record_count = 0, record_bytes = 0
            where workspace_id = ${caller.workspaceId} and id = ${collection.id}`,
        );
        // Its badge matches went with the records.
        if (collection.badge?.dot) await stampBadgeChanges(tx, caller, collection, owners);
        if (collection.badge)
          await hintBadgeChanges(tx, caller, { everyone: true, principals: new Set() });
        await applyUsage(
          tx,
          caller,
          { records: -collection.recordCount, recordBytes: -collection.recordBytes },
          { changes, fact: { kind: "reset", collections: [collection.name] } },
        );
        return { deletedRecords: collection.recordCount };
      });
    },

    async query(caller, query) {
      return scoped(caller, async (tx) => {
        const collection = await requireCollection(tx, caller, query.collection);
        const reach = readReach(caller, collection);
        if (reach === "none")
          throw new SiteDataError("forbidden", `You cannot read ${collection.name}`, {
            reason: "guest_access",
          });
        const scope =
          query.scope ??
          (caller.framed && siteDataScopedPerViewer(collection.accessMode) ? "own" : "all");
        const own = reach === "own" || scope === "own";
        const where = query.where ?? [];
        if (!Array.isArray(where) || where.length > SITE_DATA_MAX_FILTERS)
          throw validationError(`Use at most ${SITE_DATA_MAX_FILTERS} filters`);
        const conditions: SQL[] = [
          sql`r.workspace_id = ${caller.workspaceId}`,
          sql`r.collection_id = ${collection.id}`,
          ...(own ? [sql`r.owner_principal = ${caller.principal}`] : []),
          ...where.map((filter) => {
            if (!filter || typeof filter.field !== "string")
              throw validationError("Each filter needs a field and an op");
            assertFilterValue(filter);
            return compileFilter(caller, collection, filter);
          }),
        ];
        const sorts = query.sort?.length
          ? query.sort
          : [{ field: "$createdAt", direction: "desc" as const }];
        if (!Array.isArray(sorts) || sorts.length > SITE_DATA_MAX_SORT_KEYS)
          throw validationError(`Sort by at most ${SITE_DATA_MAX_SORT_KEYS} fields`);
        const keys = sorts.filter((sort) => sort.field !== "$id").map(sortKey);
        const lastDirection =
          keys.at(-1)?.direction ?? (sorts[0]?.direction === "desc" ? "desc" : "asc");
        const signature = JSON.stringify([
          ...keys.map((key) => [key.field, key.direction]),
          lastDirection,
        ]);
        const limit = Math.min(
          Math.max(
            1,
            Math.trunc(Number(query.limit ?? SITE_DATA_DEFAULT_PAGE)) || SITE_DATA_DEFAULT_PAGE,
          ),
          SITE_DATA_MAX_PAGE,
        );
        const filtered = sql.join(conditions, sql` and `);
        const paging: SQL[] = [];
        if (query.cursor) {
          const cursor = decodeCursor(query.cursor, signature);
          if (cursor.v.length !== keys.length)
            throw validationError("Invalid cursor for this query");
          const all = [
            ...keys.map((key, index) => ({
              expr: key.expr,
              direction: key.direction,
              value: key.cursor(cursor.v[index]),
            })),
            { expr: sql`r.id`, direction: lastDirection, value: sql`${cursor.id}::uuid` },
          ];
          const branches = all.map((key, index) =>
            sql.join(
              [
                ...all.slice(0, index).map((prior) => sql`${prior.expr} = ${prior.value}`),
                sql`${key.expr} ${sql.raw(key.direction === "desc" ? "<" : ">")} ${key.value}`,
              ],
              sql` and `,
            ),
          );
          paging.push(
            sql`(${sql.join(
              branches.map((branch) => sql`(${branch})`),
              sql` or `,
            )})`,
          );
        }
        const order = sql.join(
          [
            ...keys.map((key) => sql`${key.expr} ${sql.raw(key.direction)}`),
            sql`r.id ${sql.raw(lastDirection)}`,
          ],
          sql`, `,
        );
        const cursorValues = keys.length
          ? sql`jsonb_build_array(${sql.join(
              keys.map((key) => sql`to_jsonb(${key.expr})`),
              sql`, `,
            )})`
          : sql`'[]'::jsonb`;
        const rows = await withValueErrors(
          { cursor: Boolean(query.cursor), filters: where.length > 0 },
          () =>
            rawRows<RecordRow>(
              tx,
              sql`select r.*, ${cursorValues} as cursor_values from site_data_records r
              where ${filtered} ${paging.length ? sql`and ${paging[0]}` : sql``}
              order by ${order}
              limit ${limit + 1}`,
            ),
        );
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        const result: SiteDataQueryResult = {
          records: page.map(toRecord),
          nextCursor:
            rows.length > limit && last
              ? encodeCursor(signature, (last.cursor_values ?? []) as unknown[], last.id)
              : null,
        };
        if (query.count) {
          // An unfiltered count of everything readable uses the maintained counter.
          if (where.length === 0 && !own) result.count = collection.recordCount;
          else {
            const [counted] = await withValueErrors({ cursor: false, filters: true }, () =>
              rawRows<{ count: string | number }>(
                tx,
                sql`select count(*) as count from site_data_records r where ${filtered}`,
              ),
            );
            result.count = num(counted?.count);
          }
        }
        return result;
      });
    },

    async get(caller, name, ref) {
      const run = () =>
        scoped(caller, async (tx) => {
          const collection = await requireCollection(tx, caller, name);
          const row = await findRecord(tx, caller, collection, ref, false);
          return row && readable(caller, collection, row) ? toRecord(row) : null;
        });
      return withUnstorableErrors([ref], run);
    },

    async write(caller, ops, options) {
      if (!Array.isArray(ops) || ops.length === 0)
        throw validationError("Give at least one operation");
      if (ops.length > SITE_DATA_MAX_BATCH)
        throw validationError(`A batch has at most ${SITE_DATA_MAX_BATCH} operations`);
      const run = () =>
        writing(caller, async (tx, changes) => {
          const usage = await lockUsage(tx, caller);
          await assertWritableSite(tx, caller);
          // What this transaction changes, for the change outbox.
          const changedCollections = new Set<string>();
          const opCounts: Record<string, number> = {};
          // Distinct ids; one past the cap is kept so the row says it is truncated.
          const changedIdSet = new Set<string>();
          // Per-record changes, for App change events (app.record.*).
          const appChanges: AppRecordChange[] = [];
          // Collections with a badge rule whose records this write changed: the
          // records whose match must be recomputed (a delete's goes with it),
          // their owners, and whether any was deleted. Rewriting the same data
          // (a sync's refresh) changes no badge.
          const badgeTouched = new Map<
            string,
            {
              collection: SiteDataCollection;
              ids: Set<string>;
              owners: Set<string>;
              deleted: boolean;
            }
          >();
          const changed = (
            collection: SiteDataCollection,
            op: string,
            id: string,
            app?: { change: AppRecordChange["change"]; record: SiteDataRecord },
          ) => {
            changedCollections.add(collection.name);
            opCounts[op] = (opCounts[op] ?? 0) + 1;
            if (changedIdSet.size <= SITE_DATA_CHANGE_RECORD_IDS) changedIdSet.add(id);
            if (collection.badge && app) {
              let touched = badgeTouched.get(collection.id);
              if (!touched) {
                touched = { collection, ids: new Set(), owners: new Set(), deleted: false };
                badgeTouched.set(collection.id, touched);
              }
              touched.owners.add(app.record.owner);
              if (op === "delete") touched.deleted = true;
              else touched.ids.add(id);
            }
            if (app)
              appChanges.push({
                change: app.change,
                collection: {
                  name: collection.name,
                  accessMode: collection.accessMode,
                  privateRecords: collection.privateRecords,
                },
                record: {
                  id: app.record.id,
                  key: app.record.key,
                  owner: app.record.owner,
                  version: app.record.version,
                  data: app.record.data,
                },
              });
          };
          const collections = new Map<string, SiteDataCollection>();
          const collectionFor = async (name: string) => {
            const cached = collections.get(name);
            if (cached) return cached;
            const loaded = await requireCollection(tx, caller, name);
            // Checked under the usage lock, so a definition can't widen it meanwhile.
            if (caller.sharedAccount === true && loaded.audience !== "members")
              throw new SiteDataError(
                "forbidden",
                `${name} isn't for workspace members only, so data from the workspace's shared accounts can't be stored in it. Set its audience to members with app_data_set_audience, then try again.`,
                { reason: "audience_too_broad", collection: name },
              );
            collections.set(name, loaded);
            return loaded;
          };
          const summary: SiteDataWriteSummary = {
            operations: ops.length,
            bytesWritten: 0,
            recordDelta: 0,
            byteDelta: 0,
          };
          const perCollection = new Map<string, { records: number; bytes: number }>();
          const account = (collection: SiteDataCollection, records: number, bytes: number) => {
            const current = perCollection.get(collection.id) ?? { records: 0, bytes: 0 };
            current.records += records;
            current.bytes += bytes;
            perCollection.set(collection.id, current);
            summary.recordDelta += records;
            summary.byteDelta += bytes;
          };
          const results: SiteDataWriteResultItem[] = [];

          const prepare = (collection: SiteDataCollection, data: unknown, index: number) => {
            if (!isPlainJsonObject(data))
              throw validationError("Record data must be a JSON object", { index });
            const size = recordBytes(data);
            if (size > options.limits.maxRecordBytes)
              throw new SiteDataError(
                "quota_exceeded",
                `A record can be at most ${Math.floor(options.limits.maxRecordBytes / 1024)} KB`,
                { quota: "record_bytes", limit: options.limits.maxRecordBytes, index },
              );
            if (collection.jsonSchema && options.validate) {
              const problem = options.validate(collection.jsonSchema, data);
              if (problem)
                throw validationError(`Record does not match the collection schema: ${problem}`, {
                  index,
                });
            }
            return size;
          };
          const storeValues = async (
            collection: SiteDataCollection,
            recordId: string,
            replacing: boolean,
            index: number,
          ) => {
            if (collection.uniqueFields.length === 0 && collection.indexedFields.length === 0)
              return;
            if (replacing) await deleteValues(tx, caller, recordId);
            const conflict = await syncValues(
              tx,
              caller,
              collection,
              sql`r.workspace_id = ${caller.workspaceId} and r.id = ${recordId}`,
            );
            if (conflict)
              throw uniqueConflict(conflict, "Another record already has this %s", { index });
          };
          const insertRecord = async (
            collection: SiteDataCollection,
            key: string | null,
            data: Record<string, unknown>,
            index: number,
          ) => {
            if (!mayCreate(caller, collection))
              throw new SiteDataError(
                "forbidden",
                `Only the app's managers can add to ${collection.name}`,
                { index },
              );
            const size = prepare(collection, data, index);
            const keyScope = siteDataScopedPerViewer(collection.accessMode) ? caller.principal : "";
            if (key !== null) {
              const existing = await findRecord(tx, caller, collection, { key }, false);
              if (existing)
                throw new SiteDataError("conflict", `A record with key ${key} already exists`, {
                  reason: "key_exists",
                  index,
                });
            }
            const [row] = await rawRows<RecordRow>(
              tx,
              sql`insert into site_data_records
                (account_id, workspace_id, site_id, collection_id, key_scope, record_key, data,
                 owner_principal, created_by, updated_by, size_bytes)
              values (${caller.accountId}, ${caller.workspaceId}, ${caller.siteId}, ${collection.id},
                ${keyScope}, ${key}, ${JSON.stringify(data)}::jsonb, ${caller.principal},
                ${caller.actor}, ${caller.actor}, ${size})
              returning *`,
            );
            await storeValues(collection, row!.id, false, index);
            summary.bytesWritten += size;
            account(collection, 1, siteDataChargedBytes(size));
            return toRecord(row!);
          };
          const targetFor = async (
            collection: SiteDataCollection,
            ref: SiteDataRecordRef,
            index: number,
          ) => {
            const row = await findRecord(tx, caller, collection, ref, true);
            if (!row || !readable(caller, collection, row)) return null;
            const modify = modifyReach(caller, collection);
            if (modify === "none" || (modify === "own" && row.owner_principal !== caller.principal))
              throw new SiteDataError(
                "forbidden",
                `You cannot change records in ${collection.name}`,
                {
                  index,
                },
              );
            return row;
          };
          const checkVersion = (
            row: RecordRow | null,
            expected: number | undefined,
            index: number,
          ) => {
            if (expected === undefined) return;
            if (!Number.isInteger(expected) || expected < 0)
              throw validationError("expectedVersion must be a non-negative integer", { index });
            const actual = row?.version ?? 0;
            if (actual !== expected)
              throw new SiteDataError(
                "conflict",
                expected === 0
                  ? "The record already exists"
                  : "The record changed since you read it",
                { reason: "version", expectedVersion: expected, currentVersion: actual, index },
              );
          };
          const replaceRecord = async (
            collection: SiteDataCollection,
            row: RecordRow,
            data: Record<string, unknown>,
            index: number,
          ) => {
            const size = prepare(collection, data, index);
            const [updated] = await rawRows<RecordRow>(
              tx,
              sql`update site_data_records set data = ${JSON.stringify(data)}::jsonb,
                size_bytes = ${size}, version = version + 1, updated_by = ${caller.actor}, updated_at = now()
              where workspace_id = ${caller.workspaceId} and id = ${row.id}
              returning *`,
            );
            await storeValues(collection, row.id, true, index);
            summary.bytesWritten += size;
            account(collection, 0, size - row.size_bytes);
            return toRecord(updated!);
          };
          const idempotencyKeyOf = (key: unknown, index: number): string | null => {
            if (key === undefined || key === null) return null;
            if (
              typeof key !== "string" ||
              key.length === 0 ||
              key.length > SITE_DATA_MAX_KEY_LENGTH
            )
              throw validationError(
                `Idempotency keys are 1 to ${SITE_DATA_MAX_KEY_LENGTH} characters`,
                { index },
              );
            return key;
          };
          let prunedKeys = false;
          /** The record an earlier insert with this idempotency key created, if it still exists. */
          const keyedInsert = async (collection: SiteDataCollection, key: string) => {
            if (!prunedKeys) {
              prunedKeys = true;
              await tx.execute(
                sql`delete from site_data_insert_keys
                where workspace_id = ${caller.workspaceId} and site_id = ${caller.siteId}
                  and created_at < now() - interval '1 day'`,
              );
            }
            const [row] = await rawRows<RecordRow>(
              tx,
              sql`select r.* from site_data_insert_keys k
              join site_data_records r on r.workspace_id = k.workspace_id and r.id = k.record_id
              where k.workspace_id = ${caller.workspaceId} and k.collection_id = ${collection.id}
                and k.principal = ${caller.principal} and k.idempotency_key = ${key}`,
            );
            return row ? toRecord(row) : null;
          };
          const keyOf = (key: unknown, index: number): string | null => {
            if (key === undefined || key === null) return null;
            if (
              typeof key !== "string" ||
              key.length === 0 ||
              key.length > SITE_DATA_MAX_KEY_LENGTH
            )
              throw validationError(`Record keys are 1 to ${SITE_DATA_MAX_KEY_LENGTH} characters`, {
                index,
              });
            return key;
          };
          const refOf = (op: SiteDataRecordRef, index: number): SiteDataRecordRef => {
            if (op.id !== undefined) return { id: op.id };
            if (op.key !== undefined) return { key: keyOf(op.key, index)! };
            throw validationError("Give a record id or key", { index });
          };

          for (const [index, op] of ops.entries()) {
            if (!op || typeof op !== "object")
              throw validationError("Invalid operation", { index });
            const collection = await collectionFor(op.collection);
            switch (op.op) {
              case "insert": {
                const idempotencyKey = idempotencyKeyOf(op.idempotencyKey, index);
                if (idempotencyKey !== null) {
                  const original = await keyedInsert(collection, idempotencyKey);
                  if (original) {
                    results.push({ op: "insert", record: original, replayed: true });
                    break;
                  }
                }
                const record = await insertRecord(collection, keyOf(op.key, index), op.data, index);
                if (idempotencyKey !== null)
                  await tx.execute(
                    sql`insert into site_data_insert_keys
                      (account_id, workspace_id, site_id, collection_id, principal, idempotency_key,
                       record_id)
                    values (${caller.accountId}, ${caller.workspaceId}, ${caller.siteId},
                      ${collection.id}, ${caller.principal}, ${idempotencyKey}, ${record.id})`,
                  );
                changed(collection, "insert", record.id, { change: "added", record });
                results.push({ op: "insert", record });
                break;
              }
              case "put": {
                const key = keyOf(op.key, index);
                if (key === null) throw validationError("put needs a key", { index });
                const row = await findRecord(tx, caller, collection, { key }, true);
                const visible = row && readable(caller, collection, row) ? row : null;
                if (row && !visible)
                  throw new SiteDataError("conflict", `A record with key ${key} already exists`, {
                    reason: "key_exists",
                    index,
                  });
                checkVersion(visible, op.expectedVersion, index);
                const record = visible
                  ? await replaceRecord(
                      collection,
                      (await targetFor(collection, { id: visible.id }, index))!,
                      op.data,
                      index,
                    )
                  : await insertRecord(collection, key, op.data, index);
                changed(
                  collection,
                  "put",
                  record.id,
                  // Putting the same data again (a sync's refresh) is no App event.
                  visible && sameJson(visible.data, record.data)
                    ? undefined
                    : { change: visible ? "changed" : "added", record },
                );
                results.push({ op: "put", record });
                break;
              }
              case "patch": {
                const row = await targetFor(collection, refOf(op, index), index);
                if (!row) throw new SiteDataError("not_found", "Record not found", { index });
                checkVersion(row, op.expectedVersion, index);
                if (!isPlainJsonObject(op.data))
                  throw validationError("Patch data must be a JSON object", { index });
                const record = await replaceRecord(
                  collection,
                  row,
                  { ...row.data, ...op.data },
                  index,
                );
                changed(
                  collection,
                  "patch",
                  record.id,
                  sameJson(row.data, record.data) ? undefined : { change: "changed", record },
                );
                results.push({ op: "patch", record });
                break;
              }
              case "delete": {
                const row = await targetFor(collection, refOf(op, index), index);
                if (!row) throw new SiteDataError("not_found", "Record not found", { index });
                checkVersion(row, op.expectedVersion, index);
                await tx.execute(
                  sql`delete from site_data_records where workspace_id = ${caller.workspaceId} and id = ${row.id}`,
                );
                account(collection, -1, -siteDataChargedBytes(row.size_bytes));
                changed(collection, "delete", row.id, { change: "removed", record: toRecord(row) });
                results.push({ op: "delete", deleted: { id: row.id } });
                break;
              }
              case "increment": {
                const segments = parseSiteDataPath(op.field);
                if (!segments)
                  throw validationError(`Invalid field: ${String(op.field)}`, { index });
                const by = op.by ?? 1;
                if (typeof by !== "number" || !Number.isFinite(by))
                  throw validationError("increment needs a finite number", { index });
                const ref = refOf(op, index);
                const row = await targetFor(collection, ref, index);
                if (!row) {
                  if (ref.key === undefined)
                    throw new SiteDataError("not_found", "Record not found", { index });
                  const record = await insertRecord(
                    collection,
                    ref.key,
                    writeSiteDataPath({}, segments, by),
                    index,
                  );
                  changed(collection, "increment", record.id, { change: "added", record });
                  results.push({ op: "increment", record });
                  break;
                }
                const current = readSiteDataPath(row.data, segments);
                if (current !== undefined && current !== null && typeof current !== "number")
                  throw validationError(`${op.field} is not a number`, { index });
                const record = await replaceRecord(
                  collection,
                  row,
                  writeSiteDataPath(row.data, segments, (current ?? 0) + by),
                  index,
                );
                changed(collection, "increment", record.id, { change: "changed", record });
                results.push({ op: "increment", record });
                break;
              }
              default:
                throw validationError(`Unknown operation: ${String((op as { op?: unknown }).op)}`, {
                  index,
                });
            }
          }
          for (const collection of collections.values()) {
            const delta = perCollection.get(collection.id);
            if (!delta) continue;
            if (
              delta.records > 0 &&
              collection.recordCount + delta.records > options.limits.maxRecordsPerCollection
            )
              throw new SiteDataError(
                "quota_exceeded",
                `A collection can have at most ${options.limits.maxRecordsPerCollection} records`,
                {
                  quota: "collection_records",
                  limit: options.limits.maxRecordsPerCollection,
                  collection: collection.name,
                },
              );
            await tx.execute(
              sql`update site_data_collections set
                record_count = greatest(0, record_count + ${delta.records}),
                record_bytes = greatest(0, record_bytes + ${delta.bytes})
              where workspace_id = ${caller.workspaceId} and id = ${collection.id}`,
            );
          }
          if (summary.byteDelta > 0) {
            if (usage.recordBytes + summary.byteDelta > options.limits.recordBytesPerSite)
              throw new SiteDataError(
                "quota_exceeded",
                "This app's records are full. Delete records to make room.",
                { quota: "site_record_bytes", limit: options.limits.recordBytesPerSite },
              );
            if (
              (await workspaceBytes(tx, caller)) + summary.byteDelta >
              options.limits.workspaceBytes
            )
              throw new SiteDataError(
                "quota_exceeded",
                "This workspace's app data is full. Delete records or files to make room.",
                { quota: "workspace_bytes", limit: options.limits.workspaceBytes },
              );
          }
          const imported = options.changeKind === "import";
          await applyUsage(
            tx,
            caller,
            { records: summary.recordDelta, recordBytes: summary.byteDelta },
            {
              changes,
              // A batch of replayed inserts changed nothing.
              fact:
                changedCollections.size === 0
                  ? null
                  : {
                      kind: imported ? "import" : "write",
                      collections: [...changedCollections],
                      opCounts,
                      recordIds: imported ? [] : [...changedIdSet],
                    },
            },
          );
          // Imports are bulk loads, not record-by-record changes: they send no App events.
          if (!imported)
            await recordAppRecordChangesInTransaction(
              tx,
              caller,
              {
                principal: caller.principal,
                writerKind: siteDataActorKind(caller),
                automationId: caller.automationId ?? null,
                automationRunId: caller.automationRunId ?? null,
                chainDepth: caller.chainDepth ?? 0,
              },
              appChanges,
            );
          await options.afterWrite?.(tx, summary);
          // Badges last, just before commit: the dot's stamp is then as late as
          // it can be, so an open before the commit never hides this change.
          if (badgeTouched.size > 0) {
            const hint = { everyone: false, principals: new Set<string>() };
            for (const { collection, ids, owners, deleted } of badgeTouched.values()) {
              const everyone = badgeReadByEveryone(collection);
              const counted =
                collection.badge?.count &&
                ((await syncBadgeMatches(tx, caller, collection, [...ids])) || deleted);
              if (counted) {
                if (everyone) hint.everyone = true;
                else for (const owner of owners) hint.principals.add(owner);
              }
              if (collection.badge?.dot) {
                const dotted = await stampBadgeChanges(
                  tx,
                  caller,
                  collection,
                  everyone ? [BADGE_EVERYONE] : [...owners],
                );
                for (const owner of dotted)
                  if (owner === BADGE_EVERYONE) hint.everyone = true;
                  else hint.principals.add(owner);
              }
            }
            if (hint.everyone || hint.principals.size > 0) await hintBadgeChanges(tx, caller, hint);
          }
          return { results, summary };
        });
      return withUnstorableErrors(ops, run, true);
    },

    async listFiles(caller, options = {}) {
      return scoped(caller, async (tx) => {
        const limit = Math.min(
          Math.max(1, Math.trunc(options.limit ?? 100) || 100),
          SITE_DATA_MAX_PAGE,
        );
        let after: SQL | null = null;
        if (options.cursor) {
          const decoded = decodeCursor(options.cursor, "files");
          after = sql`(f.created_at, f.id) < (${cursorTimestamp(decoded.v[0])}, ${decoded.id}::uuid)`;
        }
        const rows = await withValueErrors({ cursor: Boolean(after), filters: false }, () =>
          rawRows<FileRow & { cursor_at: string }>(
            tx,
            sql`select f.*, to_jsonb(f.created_at) #>> '{}' as cursor_at from site_data_files f
              where f.workspace_id = ${caller.workspaceId} and f.site_id = ${caller.siteId}
                ${visibleFiles(caller)}
                ${after ? sql`and ${after}` : sql``}
              order by f.created_at desc, f.id desc
              limit ${limit + 1}`,
          ),
        );
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
          files: page.map((row) => publicSiteDataFile(toFile(row))),
          nextCursor:
            rows.length > limit && last ? encodeCursor("files", [last.cursor_at], last.id) : null,
        };
      });
    },

    async getFile(caller, fileId) {
      if (!UUID.test(fileId)) return null;
      return scoped(caller, async (tx) => {
        const [row] = await rawRows<FileRow>(
          tx,
          sql`select f.* from site_data_files f
            where f.workspace_id = ${caller.workspaceId} and f.site_id = ${caller.siteId} and f.id = ${fileId}
              ${visibleFiles(caller)}`,
        );
        return row ? toFile(row) : null;
      });
    },

    async checkFileQuota(caller, sizeBytes, limits) {
      refuseGuestFileWrites(caller);
      await scoped(caller, async (tx) => {
        const [row] = await rawRows<UsageRow>(
          tx,
          sql`select collection_count, record_count, record_bytes, file_count, file_bytes
            from site_data_usage where workspace_id = ${caller.workspaceId} and site_id = ${caller.siteId}`,
        );
        await fileQuota(tx, caller, { fileBytes: num(row?.file_bytes) }, sizeBytes, limits);
      });
    },

    async insertFile(caller, file, options) {
      refuseGuestFileWrites(caller);
      const run = () =>
        writing(caller, async (tx, changes) => {
          const usage = await lockUsage(tx, caller);
          await assertWritableSite(tx, caller);
          await fileQuota(tx, caller, usage, file.sizeBytes, options.limits);
          const [row] = await rawRows<FileRow>(
            tx,
            sql`insert into site_data_files
              (id, account_id, workspace_id, site_id, name, content_type, size_bytes, sha256, object_key,
               scope, owner_principal, created_by)
            values (${file.id}, ${caller.accountId}, ${caller.workspaceId}, ${caller.siteId}, ${file.name},
              ${file.contentType}, ${file.sizeBytes}, ${file.sha256}, ${file.objectKey}, ${file.scope},
              ${caller.principal}, ${caller.actor})
            returning *`,
          );
          await applyUsage(
            tx,
            caller,
            { files: 1, fileBytes: file.sizeBytes },
            {
              changes,
              fact: {
                kind: "files",
                collections: [SITE_DATA_FILES_CHANGE],
                opCounts: { upload: 1 },
                recordIds: [row!.id],
              },
            },
          );
          await options.afterWrite?.(tx, {
            operations: 1,
            bytesWritten: file.sizeBytes,
            recordDelta: 0,
            byteDelta: file.sizeBytes,
          });
          return publicSiteDataFile(toFile(row!));
        });
      return withUnstorableErrors([file.name, file.contentType], run);
    },

    async deleteFile(caller, fileId) {
      refuseGuestFileWrites(caller);
      if (!UUID.test(fileId)) throw new SiteDataError("not_found", "File not found");
      return writing(caller, async (tx, changes) => {
        await lockUsage(tx, caller);
        await assertWritableSite(tx, caller);
        const [row] = await rawRows<FileRow>(
          tx,
          sql`select * from site_data_files
            where workspace_id = ${caller.workspaceId} and site_id = ${caller.siteId} and id = ${fileId}
            for update`,
        );
        const visible =
          row &&
          (caller.role === "manager" ||
            row.scope === "shared" ||
            row.owner_principal === caller.principal);
        if (!row || !visible) throw new SiteDataError("not_found", "File not found");
        if (caller.role !== "manager" && row.owner_principal !== caller.principal)
          throw new SiteDataError(
            "forbidden",
            "Only the uploader or the app's managers can delete this file",
          );
        await tx.execute(
          sql`delete from site_data_files where workspace_id = ${caller.workspaceId} and id = ${fileId}`,
        );
        await applyUsage(
          tx,
          caller,
          { files: -1, fileBytes: -num(row.size_bytes) },
          {
            changes,
            fact: {
              kind: "files",
              collections: [SITE_DATA_FILES_CHANGE],
              opCounts: { delete: 1 },
              recordIds: [row.id],
            },
          },
        );
        return toFile(row);
      });
    },

    async watch(caller, ttlSeconds) {
      const ttl = Math.max(1, Math.min(3600, Math.trunc(ttlSeconds) || 1));
      return scoped(caller, async (tx) => {
        await tx.execute(
          sql`insert into site_data_usage (account_id, workspace_id, site_id)
            values (${caller.accountId}, ${caller.workspaceId}, ${caller.siteId})
            on conflict (workspace_id, site_id) do nothing`,
        );
        // Extend the lease only when less than half of it is left, so many
        // viewers renewing together rarely write the row a write locks.
        // `remaining`: how long this watch lasts, so a connection never
        // outlives the flag that makes writes publish changes.
        type Watched = { change_seq: string | number; remaining: string | number | null };
        const [extended] = await rawRows<Watched>(
          tx,
          sql`update site_data_usage set live_until = now() + ${ttl}::integer * interval '1 second'
            where workspace_id = ${caller.workspaceId} and site_id = ${caller.siteId}
              and (live_until is null
                or live_until < now() + ${Math.ceil(ttl / 2)}::integer * interval '1 second')
            returning change_seq, floor(extract(epoch from (live_until - now()))) as remaining`,
        );
        const [current] = extended
          ? [extended]
          : await rawRows<Watched>(
              tx,
              sql`select change_seq, floor(extract(epoch from (live_until - now()))) as remaining
                from site_data_usage
                where workspace_id = ${caller.workspaceId} and site_id = ${caller.siteId}`,
            );
        const collections = (await loadCollections(tx, caller))
          .filter((collection) => {
            if (caller.guest === true && collection.guestAccess === "none") return false;
            return readReach(caller, collection) !== "none";
          })
          .map((collection) => collection.name);
        // Every caller that can read Site Data can list (at least shared) files.
        collections.push(SITE_DATA_FILES_CHANGE);
        const remaining = Math.max(1, Math.min(ttl, num(current?.remaining)));
        return { seq: num(current?.change_seq), collections, ttlSeconds: remaining };
      });
    },
  };
  return store;
}
