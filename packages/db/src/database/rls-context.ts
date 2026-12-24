import { type SQL, eq, sql } from "drizzle-orm";
import { PostgresJsSession, PostgresJsTransaction } from "drizzle-orm/postgres-js";
import type postgres from "postgres";
import * as schema from "../schema";
import { startDatabaseTiming } from "../database-timing";
import {
  DatabaseTransactionError,
  isDatabaseConnectionLoss,
  isDatabasePersistenceFailure,
  isRetryableDatabaseTransportFailure,
  nestedPostgresSqlState,
} from "../persistence-errors";
import type { RlsTransactionConfig } from "../plan-affinity";
import {
  type TransactionOpening,
  insideTransaction,
  openingTransaction,
  transactionModes,
} from "../transaction-opening";
import {
  WorkspaceNotFoundError,
  sessionRlsActorContext,
  siteViewerRlsContext,
} from "./actor-context";
import { type Database, dbBindingFor } from "./client";
import { rawRows } from "./raw-rows";
import {
  NotSharableReadError,
  enteredSharedRead,
  insideSharedReads,
  shareRead,
  withSharedReads,
} from "./shared-reads";
import { proveTenant, throwTenantRefusal } from "./tenant-proof";

export type RlsContext = {
  accountId: string;
  workspaceId?: string | null;
};

type RlsContextSettings = {
  accountId: string;
  workspaceId: string;
  subjectId: string;
  privateFileOwnerSubjectId: string;
  initiatingHumanSubjectId: string;
  personalResourceHumanSubjectId: string;
  personalResourceActorSubjectId: string;
  agentRootSessionId: string;
  siteId: string;
  siteViewerPrincipal: string;
};

export async function setRlsContext(db: Database, context: RlsContext): Promise<void> {
  // Fail loud on an empty/blank account id: a "" account would set an RLS GUC
  // that matches no tenant row, silently returning zero rows from every scoped
  // read (a phantom "not found" / "no active subscription"). An RLS context with
  // no account is always a bug at the call site, never a valid query scope.
  if (typeof context.accountId !== "string" || context.accountId.trim() === "") {
    throw new Error("setRlsContext: a non-empty accountId is required to establish an RLS context");
  }
  await applyRlsScope(db, {
    accountId: context.accountId,
    workspaceId: context.workspaceId ?? null,
    locks: [],
    readParent: false,
  });
}

/** An advisory transaction lock taken while a scope is established. `key` is
 * either a literal key or a prefix completed with the scope's account id. */
export type RlsScopeLock = {
  key: string | { accountPrefix: string };
  mode: "shared" | "exclusive";
  hash: "extended" | "text";
};

export type RlsScopeInput = {
  /** The tenant account, or null to resolve it from `workspaceId` within the
   * same statement. */
  accountId: string | null;
  workspaceId: string | null;
  /** Authenticated subject for actor-private rows; overrides the ambient
   * session actor's subject. */
  subjectId?: string;
  /** Locks taken in this order, after the context is set. */
  locks: readonly RlsScopeLock[];
  /** Return the enclosing scope's settings so a nested scope can restore them. */
  readParent: boolean;
  /** Keep one plan per statement for all values (see plan-affinity.ts). A nested
   * scope never asks: it would change the planning of its parent's statements. */
  genericPlans?: boolean;
  /** One function call that runs in this scope, in the same statement (see
   * callInRlsScope). */
  call?: SQL;
};

type AppliedRlsScope = {
  context: { accountId: string; workspaceId: string | null };
  parent: RlsContextSettings | null;
  callResult: unknown;
};

const SESSION_TENANCY_LOCK_PREFIX = "session-tenancy:";

export function sessionTenancyLock(workspaceId: string): RlsScopeLock {
  return { key: `${SESSION_TENANCY_LOCK_PREFIX}${workspaceId}`, mode: "shared", hash: "extended" };
}

/** Which of the scope's locks is the workspace's session-tenancy fence, or -1.
 * Its position is part of the statement's shape. */
function sessionTenancyLockIndex(locks: readonly RlsScopeLock[]): number {
  return locks.findIndex(
    (lock) =>
      typeof lock.key === "string" &&
      lock.hash === "extended" &&
      lock.key.startsWith(SESSION_TENANCY_LOCK_PREFIX),
  );
}

function rlsScopeLockCall(lock: RlsScopeLock, keyValue: unknown): SQL {
  const key =
    typeof lock.key === "string"
      ? sql`${keyValue}::text`
      : sql`(${keyValue}::text || resolved.account_id)`;
  const hashed =
    lock.hash === "extended" ? sql`hashtextextended(${key}, 0)` : sql`hashtext(${key})`;
  return lock.mode === "shared"
    ? sql`pg_advisory_xact_lock_shared(${hashed})`
    : sql`pg_advisory_xact_lock(${hashed})`;
}

/** Every value an RLS scope statement binds; the rest of its text is its shape. */
export type RlsScopeValues = {
  accountId: string | null;
  workspaceId: string | null;
  settingsWorkspaceId: string;
  agentRootSessionId: string;
  siteId: string;
  siteViewerPrincipal: string;
  /** Defined exactly when the subject GUC is set. */
  subjectId: string | undefined;
  /** Defined exactly when a session actor is in scope. */
  privateFileOwner: string | undefined;
  initiatingHumanSubjectId: string | undefined;
  /** Each lock's literal key or account prefix, in lock order. */
  lockKeys: string[];
  /** The scope's function call; statement text rather than a bound value. */
  call: SQL | undefined;
};

/** The scope's values: what the caller asked for, completed with the ambient
 * session actor and site viewer. */
function rlsScopeValues(scope: Omit<RlsScopeInput, "readParent">): RlsScopeValues {
  const actor = sessionRlsActorContext.getStore();
  const siteViewer = siteViewerRlsContext.getStore();
  return {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    settingsWorkspaceId: scope.workspaceId ?? "",
    agentRootSessionId: actor?.agentRootSessionId ?? "",
    siteId: siteViewer?.siteId ?? "",
    siteViewerPrincipal: siteViewer?.principal ?? "",
    subjectId: scope.subjectId ?? actor?.subjectId,
    privateFileOwner: actor ? (actor.privateFileOwnerSubjectId ?? "") : undefined,
    initiatingHumanSubjectId: actor ? (actor.initiatingHumanSubjectId ?? "") : undefined,
    lockKeys: scope.locks.map((lock) =>
      typeof lock.key === "string" ? lock.key : lock.key.accountPrefix,
    ),
    call: scope.call,
  };
}

type RlsScopeSlots = { [K in Exclude<keyof RlsScopeValues, "lockKeys">]: unknown } & {
  lockKeys: unknown[];
};

/** @internal The reference builder; exported for statement equivalence tests. */
export function buildRlsScopeStatement(input: RlsScopeInput, values: RlsScopeSlots): SQL {
  const account =
    input.accountId !== null
      ? sql`${values.accountId}::text`
      : sql`(select ${schema.workspaces.accountId}::text from ${schema.workspaces} where ${schema.workspaces.id} = ${values.workspaceId}::uuid)`;
  const settings: SQL[] = [
    sql`set_config('opengeni.account_id', resolved.account_id, true)`,
    sql`set_config('opengeni.workspace_id', ${values.settingsWorkspaceId}::text, true)`,
    sql`set_config('opengeni.lossless_content_writer', '1', true)`,
    sql`set_config('opengeni.sandbox_recovery_protocol_v2', '1', true)`,
    sql`set_config('opengeni.pending_tool_event_output_v1', '1', true)`,
    sql`set_config('opengeni.session_variable_set_attachments_v1', '1', true)`,
    sql`set_config('opengeni.shared_personal_choice_v1', '1', true)`,
    sql`set_config('opengeni.site_session_audience_v1', '1', true)`,
    // This release never reads a file read only through its chat by its id
    // (file-read-authority.ts); the files_read_through_session policy (2073)
    // hides such files from transactions that do not say so.
    sql`set_config('opengeni.file_read_through_session_v1', '1', true)`,
    sql`set_config('jit', 'off', true)`,
    sql`set_config('opengeni.agent_root_session_id', ${values.agentRootSessionId}::text, true)`,
    sql`set_config('opengeni.site_id', ${values.siteId}::text, true)`,
    sql`set_config('opengeni.site_viewer_principal', ${values.siteViewerPrincipal}::text, true)`,
  ];
  if (input.genericPlans) {
    settings.push(sql`set_config('plan_cache_mode', 'force_generic_plan', true)`);
  }
  // Tells the fence trigger on session tables (2135) which fence this
  // transaction takes below, so it need not search every lock on the server
  // for it. Only a hint: the trigger takes the lock itself to be sure.
  const fence = sessionTenancyLockIndex(input.locks);
  if (fence !== -1) {
    settings.push(
      sql`set_config('opengeni.session_tenancy_fence', ${values.lockKeys[fence]}::text, true)`,
    );
  }
  if (values.subjectId !== undefined) {
    settings.push(sql`set_config('opengeni.subject_id', ${values.subjectId}::text, true)`);
  }
  if (values.privateFileOwner !== undefined) {
    settings.push(
      sql`set_config('opengeni.private_file_owner', ${values.privateFileOwner}::text, true)`,
      sql`set_config('opengeni.initiating_human_subject_id', ${values.initiatingHumanSubjectId}::text, true)`,
    );
  }
  const steps: SQL[] = [
    sql`parent as materialized (select
      current_setting('opengeni.account_id', true) as account_id,
      current_setting('opengeni.workspace_id', true) as workspace_id,
      current_setting('opengeni.subject_id', true) as subject_id,
      current_setting('opengeni.private_file_owner', true) as private_file_owner,
      current_setting('opengeni.initiating_human_subject_id', true) as initiating_human_subject_id,
      current_setting('opengeni.personal_resource_human_subject_id', true) as personal_resource_human_subject_id,
      current_setting('opengeni.personal_resource_actor_subject_id', true) as personal_resource_actor_subject_id,
      current_setting('opengeni.agent_root_session_id', true) as agent_root_session_id,
      current_setting('opengeni.site_id', true) as site_id,
      current_setting('opengeni.site_viewer_principal', true) as site_viewer_principal)`,
    sql`resolved as materialized (select ${account} as account_id from parent)`,
    sql`scope as materialized (select ${sql.join(
      settings.map((setting, index) => sql`${setting} as ${sql.raw(`s${index}`)}`),
      sql`, `,
    )} from resolved where resolved.account_id is not null and resolved.account_id <> '')`,
  ];
  let last = "scope";
  input.locks.forEach((lock, index) => {
    const name = `lock_${index}`;
    steps.push(
      sql`${sql.raw(name)} as materialized (select ${rlsScopeLockCall(lock, values.lockKeys[index])} as locked from ${sql.raw(last)}, resolved)`,
    );
    last = name;
  });
  return sql`with ${sql.join(steps, sql`, `)}
      select
        resolved.account_id as resolved_account_id,
        current_setting('opengeni.account_id', true) as account_id,
        current_setting('opengeni.workspace_id', true) as workspace_id,
        current_setting('opengeni.subject_id', true) as subject_id,
        parent.account_id as parent_account_id,
        parent.workspace_id as parent_workspace_id,
        parent.subject_id as parent_subject_id,
        parent.private_file_owner as parent_private_file_owner,
        parent.initiating_human_subject_id as parent_initiating_human_subject_id,
        parent.personal_resource_human_subject_id as parent_personal_resource_human_subject_id,
        parent.personal_resource_actor_subject_id as parent_personal_resource_actor_subject_id,
        parent.agent_root_session_id as parent_agent_root_session_id,
        parent.site_id as parent_site_id,
        parent.site_viewer_principal as parent_site_viewer_principal${
          values.call === undefined ? sql`` : sql`, ${values.call} as call_result`
        }
      from ${sql.raw(last)}, resolved, parent`;
}

type RlsScopeTemplate = { text: string[]; slots: Array<(values: RlsScopeValues) => unknown> };

/**
 * Compiled RLS scope statements per database dialect and shape. This
 * statement runs at the start of nearly every transaction, and building and
 * rendering its few hundred SQL chunks dominated its cost. Its text depends
 * only on its shape (account given or resolved, subject, actor, lock kinds);
 * every value is a bound parameter. A shape is rendered once with a marker in
 * every value position, so the template records exactly which value each
 * parameter is; later scopes of that shape bind their values into the
 * rendered text, producing the identical statement and parameters.
 */
const rlsScopeTemplates = new WeakMap<object, Map<string, RlsScopeTemplate | null>>();

function rlsScopeShape(input: RlsScopeInput, values: RlsScopeValues): string {
  return [
    input.accountId === null ? "resolve" : "account",
    values.subjectId === undefined ? "-" : "subject",
    values.privateFileOwner === undefined ? "-" : "actor",
    input.genericPlans ? "generic" : "-",
    sessionTenancyLockIndex(input.locks),
    values.call === undefined ? "-" : "call",
    ...input.locks.map(
      (lock) => `${typeof lock.key === "string" ? "key" : "prefix"}:${lock.hash}:${lock.mode}`,
    ),
  ].join("|");
}

/** @internal The statement `applyRlsScope` runs; exported for equivalence tests. */
export function rlsScopeStatement(db: Database, input: RlsScopeInput, values: RlsScopeValues): SQL {
  const dialect = (db as unknown as { dialect?: { sqlToQuery?: unknown } }).dialect;
  if (!dialect || typeof dialect.sqlToQuery !== "function") {
    return buildRlsScopeStatement(input, values);
  }
  let templates = rlsScopeTemplates.get(dialect);
  if (!templates) {
    templates = new Map();
    rlsScopeTemplates.set(dialect, templates);
  }
  const shape = rlsScopeShape(input, values);
  let template = templates.get(shape);
  if (template === undefined) {
    template = compileRlsScopeTemplate(
      input,
      values,
      dialect as { sqlToQuery(query: SQL): { sql: string; params: unknown[] } },
    );
    templates.set(shape, template);
  }
  if (!template) return buildRlsScopeStatement(input, values);
  return sql(
    template.text as unknown as TemplateStringsArray,
    ...template.slots.map((slot) => slot(values)),
  );
}

function compileRlsScopeTemplate(
  input: RlsScopeInput,
  values: RlsScopeValues,
  dialect: { sqlToQuery(query: SQL): { sql: string; params: unknown[] } },
): RlsScopeTemplate | null {
  const readers = new Map<unknown, (values: RlsScopeValues) => unknown>();
  const marker = (name: string, read: (values: RlsScopeValues) => unknown) => {
    const value = `\u0000opengeni-rls-scope-slot:${name}\u0000`;
    readers.set(value, read);
    return value;
  };
  const query = dialect.sqlToQuery(
    buildRlsScopeStatement(input, {
      accountId: marker("accountId", (v) => v.accountId),
      workspaceId: marker("workspaceId", (v) => v.workspaceId),
      settingsWorkspaceId: marker("settingsWorkspaceId", (v) => v.settingsWorkspaceId),
      agentRootSessionId: marker("agentRootSessionId", (v) => v.agentRootSessionId),
      siteId: marker("siteId", (v) => v.siteId),
      siteViewerPrincipal: marker("siteViewerPrincipal", (v) => v.siteViewerPrincipal),
      subjectId:
        values.subjectId === undefined ? undefined : marker("subjectId", (v) => v.subjectId),
      privateFileOwner:
        values.privateFileOwner === undefined
          ? undefined
          : marker("privateFileOwner", (v) => v.privateFileOwner),
      initiatingHumanSubjectId:
        values.privateFileOwner === undefined
          ? undefined
          : marker("initiatingHumanSubjectId", (v) => v.initiatingHumanSubjectId),
      lockKeys: input.locks.map((_lock, index) => marker(`lock${index}`, (v) => v.lockKeys[index])),
      call: values.call === undefined ? undefined : marker("call", (v) => v.call),
    }),
  );
  // The rendered text numbers each bound parameter in order. Anything else
  // (an unexpected placeholder, a value that is not one of the markers) keeps
  // this shape on the ordinary builder.
  const text = query.sql.split(/\$\d+/);
  const placeholders = query.sql.match(/\$\d+/g) ?? [];
  if (
    placeholders.length !== query.params.length ||
    placeholders.some((placeholder, index) => placeholder !== `$${index + 1}`)
  ) {
    return null;
  }
  const slots: RlsScopeTemplate["slots"] = [];
  for (const param of query.params) {
    const read = readers.get(param);
    if (!read) return null;
    slots.push(read);
  }
  return { text, slots };
}

/**
 * Establish a transaction's whole RLS scope in ONE statement, on the backend
 * that runs the rest of the transaction: read the enclosing scope (nested
 * only), resolve the tenant account from the workspace when it is not known,
 * set the tenant, writer-capability, subject and session-actor GUCs, take the
 * scope's advisory locks in order, and read the applied tenant and subject
 * back. Each step is a MATERIALIZED CTE that selects from the previous one, so
 * PostgreSQL evaluates them in exactly that order. A missing workspace yields
 * no row and fails loud.
 *
 * Transaction-local writer identity covers supported injected/embedded
 * database handles whose connection-level application_name is host-owned.
 * Standalone createDb connections also carry the writer receipt at the end of
 * their application_name (application-name.ts), while old Opengeni binaries
 * set neither current receipt.
 *
 * JIT is off for these short request transactions: row-level security
 * functions inflate planner cost estimates past jit_above_cost, so PostgreSQL
 * spent seconds compiling queries that execute in milliseconds (the session
 * list's tree-stats query: 0.4 s of work behind 3.8 s of JIT). Transaction-local,
 * so it is safe behind transaction poolers and never leaks to other work.
 */
async function applyRlsScope(db: Database, input: RlsScopeInput): Promise<AppliedRlsScope> {
  if (input.accountId !== null && input.accountId.trim() === "") {
    throw new Error("setRlsContext: a non-empty accountId is required to establish an RLS context");
  }
  if (input.accountId === null && !input.workspaceId) {
    throw new Error("an RLS scope needs an accountId or a workspaceId to resolve it from");
  }
  if (input.subjectId !== undefined && !input.subjectId.trim()) {
    throw new Error("setSubjectRlsContext: a non-empty subjectId is required");
  }
  const values = rlsScopeValues(input);
  const { subjectId } = values;
  const [row] = await rawRows<{
    resolved_account_id: string;
    account_id: string | null;
    workspace_id: string | null;
    subject_id: string | null;
    parent_account_id: string | null;
    parent_workspace_id: string | null;
    parent_subject_id: string | null;
    parent_private_file_owner: string | null;
    parent_initiating_human_subject_id: string | null;
    parent_personal_resource_human_subject_id: string | null;
    parent_personal_resource_actor_subject_id: string | null;
    parent_agent_root_session_id: string | null;
    parent_site_id: string | null;
    parent_site_viewer_principal: string | null;
    call_result?: unknown;
  }>(db, rlsScopeStatement(db, input, values));
  if (!row) {
    if (input.accountId === null) throw new WorkspaceNotFoundError(input.workspaceId!);
    throw new Error("RLS context could not be applied on the active backend");
  }
  const expectedWorkspaceId = input.workspaceId ?? "";
  // A caller-supplied account is the expectation; otherwise the account the
  // same statement resolved from the workspace.
  const expectedAccountId = input.accountId ?? row.resolved_account_id;
  // Defense-in-depth: the applied values are read back by the same statement
  // on the backend that keeps them for the rest of the transaction. A
  // mismatch means the context was genuinely lost, so fail loud instead of
  // running scoped reads that would see zero rows (a phantom "not found").
  if (!expectedAccountId || (row.account_id ?? "") !== expectedAccountId) {
    throw new Error(
      `RLS context not applied on the active backend: expected account ${expectedAccountId}, got "${row.account_id ?? ""}"`,
    );
  }
  if ((row.workspace_id ?? "") !== expectedWorkspaceId) {
    throw new Error(
      `RLS context not applied on the active backend: expected workspace "${expectedWorkspaceId}", got "${row.workspace_id ?? ""}"`,
    );
  }
  if (subjectId !== undefined && (row.subject_id ?? "") !== subjectId) {
    throw new Error("Authenticated subject RLS context was not applied on the active backend");
  }
  return {
    context: { accountId: expectedAccountId, workspaceId: input.workspaceId },
    parent: input.readParent
      ? {
          accountId: row.parent_account_id ?? "",
          workspaceId: row.parent_workspace_id ?? "",
          subjectId: row.parent_subject_id ?? "",
          privateFileOwnerSubjectId: row.parent_private_file_owner ?? "",
          initiatingHumanSubjectId: row.parent_initiating_human_subject_id ?? "",
          personalResourceHumanSubjectId: row.parent_personal_resource_human_subject_id ?? "",
          personalResourceActorSubjectId: row.parent_personal_resource_actor_subject_id ?? "",
          agentRootSessionId: row.parent_agent_root_session_id ?? "",
          siteId: row.parent_site_id ?? "",
          siteViewerPrincipal: row.parent_site_viewer_principal ?? "",
        }
      : null,
    callResult: row.call_result ?? null,
  };
}

/**
 * Run one database function in its own transaction and tenant scope, as a
 * single statement: one wait on the database instead of three (BEGIN with the
 * scope, the call, COMMIT). The statement sets the scope, takes its locks and
 * only then calls the function; each step selects from the one before it.
 *
 * What the call must be, because nothing here can check it:
 * - one VOLATILE function. Its own statements take new snapshots, so they see
 *   what was committed while the scope waited for its locks. A table read
 *   beside the call would keep the statement's older snapshot, and row
 *   security could judge it before the scope is set.
 * - repeatable. A lost connection is tried again, like a pool admission,
 *   although the call may have committed by then.
 *
 * Inside an open transaction it is an ordinary nested scope.
 */
export async function callInRlsScope<T>(
  db: Database,
  context: RlsContext,
  call: SQL,
  sessionTenancyFence: "shared" | "none" = "shared",
): Promise<T | null> {
  const scope = rlsContextScope(context, sessionTenancyFence);
  if (isTransactionHandle(db)) {
    return await withRlsScope(db, scope, async (scoped) => {
      const [row] = await rawRows<{ call_result: T | null }>(
        scoped,
        sql`select ${call} as call_result`,
      );
      return row?.call_result ?? null;
    });
  }
  const timing = startDatabaseTiming("scoped_callback");
  for (let attempt = 1; ; attempt += 1) {
    try {
      const applied = await applyRlsScope(db, { ...scope, readParent: false, call });
      timing("completed");
      return applied.callResult as T | null;
    } catch (error) {
      if (attempt < MAX_POOL_ADMISSION_ATTEMPTS && isRetryablePoolAdmissionFailure(error)) {
        await poolAdmissionBackoff(attempt);
        continue;
      }
      timing("failed");
      throw error;
    }
  }
}

async function restoreRlsContextSettings(
  db: Database,
  settings: RlsContextSettings,
): Promise<void> {
  const [restored] = await rawRows<{
    account_id: string;
    workspace_id: string;
    subject_id: string;
    private_file_owner: string;
    initiating_human_subject_id: string;
    personal_resource_human_subject_id: string;
    personal_resource_actor_subject_id: string;
    agent_root_session_id: string;
    site_id: string;
    site_viewer_principal: string;
  }>(
    db,
    sql`select
      set_config('opengeni.account_id', ${settings.accountId}, true) as account_id,
      set_config('opengeni.workspace_id', ${settings.workspaceId}, true) as workspace_id,
      set_config('opengeni.subject_id', ${settings.subjectId}, true) as subject_id,
      set_config('opengeni.private_file_owner', ${settings.privateFileOwnerSubjectId}, true) as private_file_owner,
      set_config('opengeni.initiating_human_subject_id', ${settings.initiatingHumanSubjectId}, true) as initiating_human_subject_id,
      set_config('opengeni.personal_resource_human_subject_id', ${settings.personalResourceHumanSubjectId}, true) as personal_resource_human_subject_id,
      set_config('opengeni.personal_resource_actor_subject_id', ${settings.personalResourceActorSubjectId}, true) as personal_resource_actor_subject_id,
      set_config('opengeni.agent_root_session_id', ${settings.agentRootSessionId}, true) as agent_root_session_id,
      set_config('opengeni.site_id', ${settings.siteId}, true) as site_id,
      set_config('opengeni.site_viewer_principal', ${settings.siteViewerPrincipal}, true) as site_viewer_principal`,
  );
  if (
    restored?.account_id !== settings.accountId ||
    restored.workspace_id !== settings.workspaceId ||
    restored.subject_id !== settings.subjectId ||
    restored.private_file_owner !== settings.privateFileOwnerSubjectId ||
    restored.initiating_human_subject_id !== settings.initiatingHumanSubjectId ||
    restored.personal_resource_human_subject_id !== settings.personalResourceHumanSubjectId ||
    restored.personal_resource_actor_subject_id !== settings.personalResourceActorSubjectId ||
    restored.agent_root_session_id !== settings.agentRootSessionId ||
    restored.site_id !== settings.siteId ||
    restored.site_viewer_principal !== settings.siteViewerPrincipal
  ) {
    throw new Error("RLS context could not be restored after a nested scope");
  }
}

const MAX_POOL_ADMISSION_ATTEMPTS = 8;

function isRetryablePoolAdmissionFailure(error: unknown): boolean {
  return (
    nestedPostgresSqlState(error) === "53300" ||
    isDatabaseConnectionLoss(error) ||
    isRetryableDatabaseTransportFailure(error)
  );
}

/** Equal jitter, 250 ms doubling to 4 s: at most 15.75 s of backoff. No pooled
 * connection is held while waiting; each try reacquires one. */
async function poolAdmissionBackoff(attempt: number): Promise<void> {
  const ceilingMs = Math.min(250 * 2 ** (attempt - 1), 4_000);
  await new Promise((resolve) => setTimeout(resolve, ceilingMs * (0.5 + Math.random() / 2)));
}

/** Attribute only failures outside the application callback to our transaction
 * driver. BEGIN/COMMIT/ROLLBACK can throw raw postgres.js errors, unlike ORM
 * queries. Only unentered pool admission can retry; entered callbacks cannot. */
async function withDatabaseTransactionProvenance<T>(
  db: Database,
  fn: (db: Database) => Promise<T>,
  {
    planFamily,
    sharedRead: _shared,
    sendFirst: _first,
    ...transactionConfig
  }: RlsTransactionConfig = {},
  first?: TransactionOpening["first"],
): Promise<T> {
  // An empty configuration would still cost a SET TRANSACTION round trip.
  const config = Object.keys(transactionConfig).length > 0 ? transactionConfig : undefined;
  const opening = takesTransactionOpening(db)
    ? { modes: transactionModes(transactionConfig), planFamily, first }
    : undefined;
  // Only admission on a pool can be retried here. Once the driver entered the
  // callback, COMMIT may have succeeded and external effects may have run.
  // A savepoint cannot repair its parent's lost connection either.
  const maxAttempts = isTransactionHandle(db) ? 1 : MAX_POOL_ADMISSION_ATTEMPTS;
  for (let attempt = 1; ; attempt += 1) {
    let entered = false;
    let callbackFailure: { error: unknown } | undefined;
    try {
      const transaction = async (tx: unknown) => {
        entered = true;
        try {
          return await insideTransaction(() => fn(tx as Database));
        } catch (error) {
          callbackFailure = { error };
          throw error;
        }
      };
      return await (opening
        ? openingTransaction(opening, () => db.transaction(transaction))
        : db.transaction(transaction, config));
    } catch (error) {
      // A provider/tool rejection propagated by a successful rollback is still
      // the provider/tool's error, even if it has a connection-looking code.
      if (callbackFailure && callbackFailure.error === error) throw error;
      if (!entered && attempt < maxAttempts && isRetryablePoolAdmissionFailure(error)) {
        await poolAdmissionBackoff(attempt);
        continue;
      }
      if (!isDatabasePersistenceFailure(error)) throw error;
      throw new DatabaseTransactionError(
        entered ? "settlement" : "admission",
        error,
        callbackFailure?.error,
      );
    }
  }
}

export async function withRlsContext<T>(
  db: Database,
  context: RlsContext,
  fn: (db: Database) => Promise<T>,
  transactionConfig?: RlsTransactionConfig,
  sessionTenancyFence: "shared" | "none" = "shared",
): Promise<T> {
  return await withRlsScope(
    db,
    rlsContextScope(context, sessionTenancyFence),
    (scoped) => fn(scoped),
    transactionConfig,
  );
}

export function rlsContextScope(
  context: RlsContext,
  sessionTenancyFence: "shared" | "none" = "shared",
): Omit<RlsScopeInput, "readParent"> {
  if (typeof context.accountId !== "string" || context.accountId.trim() === "") {
    throw new Error("setRlsContext: a non-empty accountId is required to establish an RLS context");
  }
  const workspaceId = context.workspaceId || null;
  return {
    accountId: context.accountId,
    workspaceId: context.workspaceId ?? null,
    locks: workspaceId && sessionTenancyFence === "shared" ? [sessionTenancyLock(workspaceId)] : [],
  };
}

/** A pool that prepares nothing, as behind some poolers, has no plan to keep:
 * one plan for all values would only be a less precise one each time. */
function keepsPreparedPlans(db: Database): boolean {
  const { $client } = db as { $client?: { options?: { prepare?: boolean } } };
  return $client?.options?.prepare !== false;
}

export function takesTransactionOpening(db: Database): boolean {
  return !isTransactionHandle(db) && dbBindingFor(db)?.transactionOpenings === true;
}

/**
 * The transaction's own handle, as Drizzle builds it, for statements that leave
 * together with BEGIN. It is good for sending only until the callback that got
 * it returns; what follows uses the handle of the transaction.
 */
export function openingTransactionHandle(db: Database, driver: postgres.Sql): Database {
  const { dialect, session } = db as unknown as {
    dialect: ConstructorParameters<typeof PostgresJsTransaction>[0];
    session: {
      schema: ConstructorParameters<typeof PostgresJsTransaction>[2];
      options: ConstructorParameters<typeof PostgresJsSession>[3];
    };
  };
  const opening = new PostgresJsSession(driver, dialect, session.schema, session.options);
  return new PostgresJsTransaction(
    dialect,
    opening as unknown as ConstructorParameters<typeof PostgresJsTransaction>[1],
    session.schema,
  ) as unknown as Database;
}

/** Runs a statement with the driver's `sql`, before Drizzle's transaction exists. */
function openingExecutor(db: Database, driver: postgres.Sql): Database {
  const { dialect } = db as unknown as {
    dialect: { sqlToQuery(query: SQL): { sql: string; params: unknown[] } };
  };
  const execute = (query: SQL) => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    return driver.unsafe(text, params as never);
  };
  return { dialect, execute } as unknown as Database;
}

type ProvenRlsScopeInput = Omit<RlsScopeInput, "readParent"> & {
  /** Refuse to commit if `fn` left another tenant applied (see tenant-proof.ts). */
  proveTenantAtEnd?: boolean | undefined;
};

/**
 * Run `fn` in one transaction (or savepoint, when nested) whose RLS scope is
 * established by a single statement (see applyRlsScope). The callback gets the
 * resolved tenant context. A nested scope restores its parent's tenant and
 * actor settings when it returns. A `sharedRead` starts together with BEGIN, and
 * inside `withSharedReads` it may use a transaction with other reads of the same
 * scope (see shared-reads.ts).
 */
export async function withRlsScope<T>(
  db: Database,
  { proveTenantAtEnd, ...scope }: ProvenRlsScopeInput,
  fn: (db: Database, context: AppliedRlsScope["context"]) => Promise<T>,
  transactionConfig?: RlsTransactionConfig,
): Promise<T> {
  // A reader that a shared read uses, in the scope that already is.
  const entered = enteredSharedRead<EnteredRlsScope, AppliedRlsScope["context"]>(db);
  if (entered && !proveTenantAtEnd && asksNothingNew(entered.scope, scope)) {
    const context = await entered.context;
    if (scope.accountId === null || scope.accountId === context.accountId) {
      return await fn(db, context);
    }
  }
  if (!transactionConfig?.sharedRead || proveTenantAtEnd || isTransactionHandle(db)) {
    return await withOwnRlsScope(db, { ...scope, proveTenantAtEnd }, fn, transactionConfig);
  }
  // The transaction resolves the account from the workspace, so a read that
  // names it and one that does not can share; one that names another account
  // than the workspace's must not, and gets its answer alone.
  const shared = scope.workspaceId ? { ...scope, accountId: null } : scope;
  const values = rlsScopeValues(shared);
  // One transaction serves many reads inside `withSharedReads`, so none of them
  // chooses how it plans. Outside it a read shares with no other, but still
  // starts with BEGIN and does not wait for a COMMIT that has nothing to commit.
  const { planFamily: _family, ...sharedConfig } = transactionConfig;
  const config = insideSharedReads() ? sharedConfig : transactionConfig;
  return await withSharedReads(() =>
    shareRead<T, AppliedRlsScope["context"]>({
      db,
      scopeKey: JSON.stringify([values, scope.locks, sharedConfig]),
      scope: { values, locks: scope.locks } satisfies EnteredRlsScope,
      fits: (context) => scope.accountId === null || scope.accountId === context.accountId,
      read: fn,
      earlyContext: earlyScopeContext(scope),
      handleFor: (driver) => openingTransactionHandle(db, driver),
      open: (body, startEarly) =>
        withOwnRlsScope(db, shared, body, {
          ...config,
          accessMode: "read only",
          sendFirst: startEarly,
        }),
      alone: () => withOwnRlsScope(db, scope, fn, transactionConfig),
    }),
  );
}

type EnteredRlsScope = { values: RlsScopeValues; locks: readonly RlsScopeLock[] };

/** Whether a scope nested in `entered` would set and lock only what that has
 * already. What it leaves alone (undefined) stays as it is, nested or not. The
 * account is compared separately, once it is known. */
function asksNothingNew(
  entered: EnteredRlsScope,
  scope: Omit<RlsScopeInput, "readParent">,
): boolean {
  const asked = rlsScopeValues(scope);
  const has = entered.values;
  return (
    asked.call === undefined &&
    asked.settingsWorkspaceId === has.settingsWorkspaceId &&
    asked.agentRootSessionId === has.agentRootSessionId &&
    asked.siteId === has.siteId &&
    asked.siteViewerPrincipal === has.siteViewerPrincipal &&
    (asked.subjectId === undefined || asked.subjectId === has.subjectId) &&
    (asked.privateFileOwner === undefined || asked.privateFileOwner === has.privateFileOwner) &&
    (asked.initiatingHumanSubjectId === undefined ||
      asked.initiatingHumanSubjectId === has.initiatingHumanSubjectId) &&
    scope.locks.every((lock) =>
      entered.locks.some((held) => JSON.stringify(held) === JSON.stringify(lock)),
    )
  );
}

/** The scope of a read that starts before the database has answered. */
function earlyScopeContext({
  accountId,
  workspaceId,
}: Pick<RlsScopeInput, "accountId" | "workspaceId">): AppliedRlsScope["context"] {
  return {
    get accountId(): string {
      if (accountId !== null) return accountId;
      throw new NotSharableReadError("the workspace's account is not known yet");
    },
    workspaceId,
  };
}

export async function withOwnRlsScope<T>(
  db: Database,
  { proveTenantAtEnd, ...scope }: ProvenRlsScopeInput,
  fn: (db: Database, context: AppliedRlsScope["context"]) => Promise<T>,
  transactionConfig?: RlsTransactionConfig,
): Promise<T> {
  const restoreParentScope = isTransactionHandle(db);
  const input: RlsScopeInput = {
    ...scope,
    readParent: restoreParentScope,
    genericPlans:
      !restoreParentScope && transactionConfig?.planFamily !== undefined && keepsPreparedPlans(db),
  };
  // One statement sets the scope, takes its locks and reads the applied tenant
  // back on this transaction's backend (see applyRlsScope). A pool sends it
  // together with BEGIN; outside a transaction it would have no lasting effect.
  let applying: Promise<AppliedRlsScope> | undefined;
  const applyFirst = (driver: postgres.Sql) => {
    const opening = openingExecutor(db, driver);
    applying = applyRlsScope(opening, input);
    // Reported below, or not at all when BEGIN itself failed.
    applying.catch(() => undefined);
    transactionConfig?.sendFirst?.(openingTransactionHandle(db, driver));
  };
  // Callback entry includes connection admission AND BEGIN/SAVEPOINT round-trip.
  // This is deliberately not advertised as pure pool wait.
  const admission = startDatabaseTiming(
    restoreParentScope ? "savepoint_admission" : "transaction_admission",
  );
  let proving: Promise<void> | undefined;
  try {
    const result = await withDatabaseTransactionProvenance(
      db,
      async (tx) => {
        admission("completed");
        const setup = startDatabaseTiming("rls_setup");
        const scoped = tx as unknown as Database;
        let applied: AppliedRlsScope;
        try {
          applied = await (applying ?? applyRlsScope(scoped, input));
          setup("completed");
        } catch (error) {
          setup("failed");
          throw error;
        }
        const callback = startDatabaseTiming("scoped_callback");
        let value: T;
        try {
          value = await fn(scoped, applied.context);
          if (proveTenantAtEnd) proving = proveTenant(scoped, applied.context);
          // A savepoint's parent goes on after it, so a nested scope waits here.
          if (restoreParentScope) await proving;
          callback("completed");
        } catch (error) {
          callback("failed");
          throw error;
        }
        // A nested transaction is a savepoint, and SET LOCAL survives successful
        // savepoint release. Restore the parent tenant and actor proof together;
        // writer/protocol capabilities intentionally remain transaction-wide.
        if (applied.parent) await restoreRlsContextSettings(scoped, applied.parent);
        return value;
      },
      transactionConfig,
      applyFirst,
    );
    await proving;
    return result;
  } catch (error) {
    // No-op after callback entry; only admission failures are counted here.
    admission("failed");
    await throwTenantRefusal(proving);
    throw error;
  }
}

/**
 * Run one bounded database operation on a transaction-pinned backend.
 *
 * Callers that also have an application deadline should check their abort
 * signal before returning from `fn`; throwing there rolls the transaction back
 * even when the application deadline won a surrounding Promise race.
 */
export async function withDatabaseStatementTimeout<T>(
  db: Database,
  timeoutMs: number,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("withDatabaseStatementTimeout requires a positive timeout");
  }
  const boundedTimeoutMs = Math.max(1, Math.floor(timeoutMs));
  return await db.transaction(async (tx) => {
    const scoped = tx as unknown as Database;
    await scoped.execute(
      sql`select set_config('statement_timeout', ${`${boundedTimeoutMs}ms`}, true)`,
    );
    return await fn(scoped);
  });
}

export async function rlsContextForWorkspace(
  db: Database,
  workspaceId: string,
): Promise<RlsContext> {
  const [row] = await db
    .select({ accountId: schema.workspaces.accountId })
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, workspaceId))
    .limit(1);
  if (!row) {
    throw new WorkspaceNotFoundError(workspaceId);
  }
  return { accountId: row.accountId, workspaceId };
}

export async function withWorkspaceRls<T>(
  db: Database,
  workspaceId: string,
  fn: (db: Database) => Promise<T>,
  transactionConfig?: RlsTransactionConfig,
): Promise<T> {
  // The tenant account is resolved inside the scope's setup statement.
  return await withRlsScope(
    db,
    { accountId: null, workspaceId, locks: [sessionTenancyLock(workspaceId)] },
    (scoped) => fn(scoped),
    transactionConfig,
  );
}

/** True for an open transaction (or savepoint) handle rather than a pool handle. */
export function isTransactionHandle(db: Database): boolean {
  return typeof (db as Database & { rollback?: unknown }).rollback === "function";
}

/**
 * How a session-activity scope holds the organization-membership fence:
 * false takes none, true or "exclusive" takes it exclusively, "shared" takes
 * it shared (see withSessionActivityRlsScope).
 */
export type OrganizationMembershipFence = boolean | "shared" | "exclusive";
