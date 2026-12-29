import {
  APP_SYNC_DEFAULT_PAGES,
  APP_SYNC_MAX_RECORDS,
  APP_SYNC_MAX_RUN_RECORDS,
  APP_SYNC_MAX_SUBSCRIBERS,
  type AccessGrant,
  type AppSyncAction,
  type AppSyncLastRun,
  type AppSyncRunSummary,
  FIRST_PARTY_TOOL_AUTHORIZATION,
  type ScheduledTask,
  type ToolGatewayResult,
  isAppSyncServerCodeTool,
} from "@opengeni/contracts";
import { asLimitedCredentialGrant, hasPermission } from "@opengeni/core";
import {
  APP_SYNC_SHARED_KEYS,
  DatabaseTransactionError,
  EVENT_AUTOMATION_MAX_CHAIN_DEPTH,
  QUEUE_DUE_WAKE_TRIGGERS,
  SiteDataError,
  appSyncActionOf,
  appSyncRunEventSources,
  claimAppSyncRun,
  createScheduledTaskRun,
  deleteAppSyncKeys,
  enqueueAppSyncRun,
  finishAppSyncRun,
  getAppAutomationCause,
  getScheduledTask,
  listAppSyncSubscriptions,
  listDueAppSyncRuns,
  listMissingAppSyncKeys,
  readScheduledTaskLimited,
  recordAppSyncKeys,
  recordAppSyncSubscriptionRun,
  renewAppSyncLease,
  sessionListChangesFor,
} from "@opengeni/db";
import { errorCauseAttributes, errorCauseMessage } from "@opengeni/observability";
import { HTTPException } from "hono/http-exception";
import { queueWakeTriggersReady, startWakeablePump } from "../queue-wake-pump";
import { resolveSiteDataAccess } from "../site-data/service";
import { markToolDataBeforeSyncWrite, siteToolDataTarget } from "../site-tool-data";
import {
  type AppSyncDeps,
  type AppSyncRunContext,
  type AppSyncRunAccount,
  type AppSyncToolCaller,
  appServer,
  forbidden,
  invalid,
  isObject,
  personGrant,
  readInventory,
  requireServerCodeSync,
  requireSyncTask,
  serverCodeSyncArguments,
  stableJson,
} from "./context";
import { appSyncRecords, readPath, toolResultValue, writePath } from "./records";
import { AppSyncLeaseLost, syncWriter } from "./run-writer";
import { callAppSyncToolThroughGateway, connectorToolOf, toolForPerson } from "./tool-routes";

const RUN_ATTEMPTS = 3;

/** A run's error when the database failed it. */
const SYNC_DATABASE_FAILURE = "The sync stopped on a database error. Try again later.";

/**
 * A database error, whose message quotes its SQL and values (the records
 * being written: tool data), so it is never stored or shown as a run's error;
 * also one a transaction failed with (getting a connection or committing).
 */
function isDatabaseFailure(error: unknown): boolean {
  if (error instanceof DatabaseTransactionError) return true;
  const name = errorCauseAttributes(error).causeName;
  return name === "DrizzleQueryError" || name === "PostgresError";
}

/** What the server log keeps of a failure: its class and scrubbed cause, never SQL or values. */
function failureFacts(error: unknown): Record<string, string | number | undefined> {
  // A transaction's own error says only which stage failed; its cause says why.
  const cause = error instanceof DatabaseTransactionError ? error.cause : error;
  return {
    error: errorText(error),
    ...errorCauseAttributes(cause),
    cause: errorCauseMessage(cause),
  };
}

function errorText(error: unknown): string {
  if (error instanceof SiteDataError) return error.message;
  if (error instanceof HTTPException) {
    const message = error.message;
    if (message === "tool_gateway_approval_required")
      return "This tool asks for approval before it runs, and nobody can approve a sync run. Allow the tool without asking for this connection, or choose another tool.";
    if (message === "tool_blocked" || message === "tool_gateway_blocked")
      return "This tool is blocked in this workspace, so the sync can't call it.";
    if (error.status === 404) return "The tool is no longer available on this connection.";
    return message || `The tool call failed (HTTP ${error.status}).`;
  }
  if (isDatabaseFailure(error)) return SYNC_DATABASE_FAILURE;
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

function clip(text: string, max = 2000): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * Renew the run's lease, or stop: a renewal that fails (another executor
 * claimed the run, it settled, or the renewal itself failed) ends this
 * execution before any further tool call or write.
 */
async function holdLease(context: AppSyncRunContext): Promise<void> {
  if (!context.renew) return;
  let held: boolean | void;
  try {
    held = await context.renew();
  } catch {
    held = false;
  }
  if (held === false) throw new AppSyncLeaseLost();
}

/** The tool's error text, when the result is an error. */
function toolErrorOf(result: ToolGatewayResult): string | null {
  if ((result as { isError?: unknown }).isError !== true) return null;
  let detail = "";
  const content = (result as { content?: unknown }).content;
  if (Array.isArray(content))
    for (const part of content)
      if (isObject(part) && part.type === "text" && typeof part.text === "string") {
        detail = part.text;
        break;
      }
  return clip(`The tool returned an error${detail ? `: ${detail}` : "."}`, 1000);
}

/** The fixed arguments with one (dot path) argument set, for the next page. */
function argumentsWith(
  base: Record<string, unknown>,
  path: string,
  value: unknown,
): Record<string, unknown> {
  const next = structuredClone(base);
  writePath(next, path, value);
  return next;
}

/**
 * One call of a sync that names `app_server_run`: its own app's current
 * server code, run as `app_server_run` runs it for the owner (a manager of
 * the app who may publish), recorded as a `sync` run whose writes carry the
 * sync run's chain depth. Its answer is the tool's answer with the whole
 * body; code that throws, times out or answers 4xx or 5xx fails the run.
 */
async function runServerCodeForSync(
  deps: AppSyncDeps,
  grant: AccessGrant,
  action: AppSyncAction,
  args: Record<string, unknown>,
  context: AppSyncRunContext,
): Promise<{ value: unknown; versionId: string | null }> {
  requireServerCodeSync(action, args);
  const request = serverCodeSyncArguments(action.tool, args);
  for (const permission of FIRST_PARTY_TOOL_AUTHORIZATION.app_server_run.allOf)
    if (!hasPermission(grant.permissions, permission, grant.permissionMode))
      throw forbidden(
        "The sync's owner can no longer publish apps here, so the sync can't run the app's server code. Someone who manages the app should save the sync again.",
      );
  const { versionId = null, ...answer } = await (
    await appServer()
  ).appServerRunAnswer(deps, grant, action.siteId, request, {
    chainDepth: context.chainDepth,
    ...(context.runId ? { syncRunId: context.runId } : {}),
    ...(context.limitedCredential ? { limitedCredential: true } : {}),
  });
  // The code's error and body stay in its server runs, where only managers
  // who may use its tools read them; the sync's status is seen more widely.
  if (answer.error || answer.response.status >= 400)
    throw invalid(
      `The app's server code failed${answer.response.status >= 400 ? ` (HTTP ${answer.response.status})` : ""}. See run ${answer.response.runId} in the app's server code runs.`,
    );
  return { value: answer, versionId };
}

type PersonRun = { summary: AppSyncRunSummary; error: string | null };

const emptySummary = (): AppSyncRunSummary => ({
  received: 0,
  written: 0,
  skipped: 0,
  truncated: false,
  pages: 0,
  removed: 0,
  people: null,
});

/**
 * One person's run: call the tool page by page, write each page, and, after
 * a complete run, remove what this sync wrote before that the tool no longer
 * returns. Throws `AppSyncLeaseLost` when the run lost its lease.
 */
async function runForPerson(
  deps: AppSyncDeps,
  callTool: AppSyncToolCaller,
  task: ScheduledTask,
  action: AppSyncAction,
  subjectId: string,
  context: AppSyncRunContext,
  chosenAccount: string | null,
): Promise<PersonRun> {
  const summary = emptySummary();
  try {
    const person = await personGrant(deps, task, subjectId);
    if (!person)
      throw forbidden(
        action.mode === "shared"
          ? "The sync's owner is no longer in this workspace. Someone who manages the app should save the sync again."
          : "This person is no longer in the workspace.",
      );
    // The tool may be one of Opengeni's own, so what it starts keeps the limit too.
    const grant = context.limitedCredential ? asLimitedCredentialGrant(person) : person;
    // A sync of the app's own server code calls no connected tool. Its
    // answer is stored like the code's own writes: when the version may reach
    // the workspace's shared accounts (tools or vault secrets), only into a
    // members-only target; otherwise anywhere the sync may write.
    const serverCode = isAppSyncServerCodeTool(action.tool);
    if (serverCode) requireServerCodeSync(action, action.arguments);
    const code = serverCode
      ? await (
          await appServer()
        ).appServerSyncCode(
          deps,
          { accountId: task.accountId, workspaceId: task.workspaceId },
          action.siteId,
        )
      : null;
    const sharedAccount = serverCode ? code?.sharedAccount === true : action.mode === "shared";
    const writer = await syncWriter(deps, grant, task, action, context, sharedAccount);
    const identity = serverCode
      ? action.tool
      : await toolForPerson(deps, grant, action, chosenAccount);
    const target = action.target
      ? siteToolDataTarget("sql")
      : siteToolDataTarget("collection", action.collection);
    // A target that holds shared-account data is marked before each write
    // (the writer above already checked it is members-only), so reads need a
    // member who may use the connector. Marking per page keeps it marked if a
    // manager resets the data while this run is still writing (a reset
    // removes earlier marks), and restarts the reset grace each time. Each
    // mark checks the target is still members-only under its row lock: one a
    // manager widened during the tool call is refused, never narrowed back.
    let markTarget = async () => {};
    /** The version of the app's server code whose answer is written next. */
    let ranVersion: string | null = null;
    if (serverCode && sharedAccount) {
      // Marked as the code's own writes are: with what the version that ran may reach.
      markTarget = async () => {
        if (summary.pages === 0) return;
        // Nothing is stored unmarked.
        if (!ranVersion) throw invalid("Couldn't read which version of the app's server code ran.");
        const sources = await (
          await appServer()
        ).appServerSyncDataSources(deps, task, action.siteId, ranVersion);
        if (sources.length > 0)
          await markToolDataBeforeSyncWrite(
            deps,
            { accountId: task.accountId, workspaceId: task.workspaceId },
            action.siteId,
            sources.map((source) => ({ ...source, target })),
          );
      };
    } else if (!serverCode && action.mode === "shared") {
      const inventory = await readInventory(deps, grant).catch(() => null);
      const account = inventory?.accounts.find((item) => item.serverId === identity.serverId);
      const source = {
        target,
        connector: account?.canonicalServerId ?? connectorToolOf(action).serverId,
        route: identity.serverId,
        shared: account?.shared === true,
      };
      markTarget = () =>
        markToolDataBeforeSyncWrite(
          deps,
          { accountId: task.accountId, workspaceId: task.workspaceId },
          action.siteId,
          [source],
        );
    }
    await markTarget();
    const limit = Math.min(action.maxRecords ?? APP_SYNC_MAX_RECORDS, APP_SYNC_MAX_RUN_RECORDS);
    const paging = action.paging ?? null;
    const maxPages = paging ? (paging.maxPages ?? APP_SYNC_DEFAULT_PAGES) : 1;
    const ledger = action.mode === "shared" ? APP_SYNC_SHARED_KEYS : subjectId;
    // Marks the keys this execution saw; another execution of the same run
    // (after a lost lease) gets its own.
    const pass = crypto.randomUUID();
    const seen = new Set<string>();
    const cursors = new Set<string>();
    const account: AppSyncRunAccount = {};
    let page = paging?.mode === "page" ? (paging.firstPage ?? 1) : 0;
    let args =
      paging?.mode === "page"
        ? argumentsWith(action.arguments, paging.pageArgument, page)
        : action.arguments;
    let ended = false;
    while (!ended) {
      if (summary.pages >= maxPages || summary.received >= limit) {
        summary.truncated = true;
        break;
      }
      // A run that lost its lease makes no further tool calls.
      if (summary.pages > 0) await holdLease(context);
      let value: unknown;
      if (serverCode) {
        const ran = await runServerCodeForSync(deps, grant, action, args, context);
        value = ran.value;
        ranVersion = ran.versionId;
        summary.pages += 1;
        await holdLease(context);
        // Stored only from the version checked above, while it is still current.
        const server = await appServer();
        if (
          !ran.versionId ||
          ran.versionId !== code?.versionId ||
          (await server.appServerSyncCode(deps, task, action.siteId))?.versionId !== ran.versionId
        )
          throw server.appServerSyncVersionReplaced();
      } else {
        const result = await callTool({ deps, grant, identity, arguments: args, account });
        summary.pages += 1;
        // The lease renews per call; a lost lease stops before anything is written.
        await holdLease(context);
        const toolError = toolErrorOf(result);
        if (toolError) throw invalid(toolError);
        value = toolResultValue(result);
      }
      const extracted = appSyncRecords(value, action, { maxRecords: limit - summary.received });
      summary.received += extracted.received;
      summary.skipped += extracted.skipped;
      let fresh = 0;
      for (const record of extracted.records)
        if (!seen.has(record.key)) {
          seen.add(record.key);
          fresh += 1;
        }
      await markTarget();
      summary.written += await writer.write(extracted.records);
      if (action.removeMissing)
        await recordAppSyncKeys(deps.db, {
          accountId: task.accountId,
          workspaceId: task.workspaceId,
          taskId: task.id,
          subjectId: ledger,
          pass,
          keys: extracted.records.map((record) => record.key),
          ...(writer.fingerprints ? { hashes: writer.fingerprints(extracted.records) } : {}),
        });
      if (extracted.truncated) {
        summary.truncated = true;
        break;
      }
      if (!paging) ended = true;
      else if (paging.mode === "cursor") {
        const cursor = readPath(value, paging.cursorPath);
        if (cursor === undefined || cursor === null || cursor === "" || cursor === false)
          ended = true;
        else {
          const marker = stableJson(cursor);
          // A cursor that comes back again would read the same pages forever.
          if (cursors.has(marker)) {
            summary.truncated = true;
            break;
          }
          cursors.add(marker);
          args = argumentsWith(action.arguments, paging.cursorArgument, cursor);
        }
      } else if (fresh === 0) ended = true;
      else {
        page += 1;
        args = argumentsWith(action.arguments, paging.pageArgument, page);
      }
    }
    // Only a complete, clean run (every page read, nothing cut off or
    // skipped, no failure, at least one record) shows what the tool no longer
    // returns. An empty or unreadable answer (an error body, a renamed key
    // field) never empties the collection.
    if (
      action.removeMissing &&
      ended &&
      !summary.truncated &&
      summary.skipped === 0 &&
      seen.size > 0
    )
      for (let round = 0; round < 20; round += 1) {
        await holdLease(context);
        const missing = await listMissingAppSyncKeys(deps.db, {
          workspaceId: task.workspaceId,
          taskId: task.id,
          subjectId: ledger,
          pass,
          limit: 1_000,
        });
        if (missing.length === 0) break;
        summary.removed += await writer.remove(missing);
        await deleteAppSyncKeys(deps.db, {
          workspaceId: task.workspaceId,
          taskId: task.id,
          subjectId: ledger,
          // Removed or kept, they are no longer this sync's.
          keys: missing.map((entry) => entry.key),
        });
      }
    return { summary, error: null };
  } catch (error) {
    if (error instanceof AppSyncLeaseLost) throw error;
    if (isDatabaseFailure(error))
      deps.observability?.warn?.("App data sync run failed on the database", {
        taskId: task.id,
        runId: context.runId,
        ...failureFacts(error),
      });
    return { summary, error: clip(errorText(error)) };
  }
}

type AppSyncExecution =
  | { status: "succeeded" | "failed"; error: string | null; summary: AppSyncRunSummary }
  /** The run lost its lease part way; whoever holds it now settles it. */
  | { status: "lease_lost" };

/**
 * Who a personal sync's event run is for: everyone opted in, unless only
 * people's own (private) event sources fired it; then only those people.
 */
async function eventRunPeople(
  deps: AppSyncDeps,
  task: ScheduledTask,
  context: AppSyncRunContext,
): Promise<Set<string> | null> {
  if (context.triggerType !== "event" || !context.runId) return null;
  const sources = await appSyncRunEventSources(deps.db, task.workspaceId, context.runId);
  if (!sources || sources.workspaceWide) return null;
  return new Set(sources.owners);
}

/** Run one sync once. Shared: as the owner. Personal: once for each person who opted in. */
export async function executeAppSync(
  deps: AppSyncDeps,
  task: ScheduledTask,
  context: AppSyncRunContext,
  callTool: AppSyncToolCaller = callAppSyncToolThroughGateway,
): Promise<AppSyncExecution> {
  const action = appSyncActionOf(task.action);
  if (!action)
    return {
      status: "failed",
      error: "This sync's settings can't be read. Save it again.",
      summary: emptySummary(),
    };
  try {
    if (action.mode === "shared") {
      const run = await runForPerson(
        deps,
        callTool,
        task,
        action,
        action.ownerSubjectId,
        context,
        action.ownerAccount ?? null,
      );
      return { status: run.error ? "failed" : "succeeded", error: run.error, summary: run.summary };
    }
    const only = await eventRunPeople(deps, task, context);
    const people = (
      await listAppSyncSubscriptions(deps.db, task.workspaceId, task.id, APP_SYNC_MAX_SUBSCRIBERS)
    ).filter((person) => !only || only.has(person.subjectId));
    const total: AppSyncRunSummary = {
      ...emptySummary(),
      people: { total: people.length, failed: 0 },
    };
    let firstError: string | null = null;
    for (const person of people) {
      const run = await runForPerson(
        deps,
        callTool,
        task,
        action,
        person.subjectId,
        // Opted in with a limited credential: that limits this person's part only.
        person.limitedCredential ? { ...context, limitedCredential: true } : context,
        person.account,
      );
      total.received += run.summary.received;
      total.written += run.summary.written;
      total.skipped += run.summary.skipped;
      total.pages += run.summary.pages;
      total.removed += run.summary.removed;
      total.truncated ||= run.summary.truncated;
      if (run.error) {
        total.people!.failed += 1;
        firstError ??= run.error;
      }
      await recordAppSyncSubscriptionRun(deps.db, {
        workspaceId: task.workspaceId,
        taskId: task.id,
        subjectId: person.subjectId,
        status: run.error ? "failed" : "succeeded",
        error: run.error,
        summary: run.summary,
      }).catch(() => undefined);
      await holdLease(context);
    }
    const failed = total.people!.failed;
    return {
      status: failed > 0 ? "failed" : "succeeded",
      error:
        failed > 0
          ? clip(
              `${failed} of ${people.length} ${people.length === 1 ? "person" : "people"} failed. First error: ${firstError}`,
            )
          : null,
      summary: total,
    };
  } catch (error) {
    if (error instanceof AppSyncLeaseLost) return { status: "lease_lost" };
    throw error;
  }
}

/**
 * Execute one queued run, if this executor can claim it. A run of a sync
 * that is gone or paused settles skipped, and so does one whose sync has
 * another run in progress (overlap policy `skip`). The run renews its lease
 * with its claim's token as it goes, so a long personal sync is not claimed
 * a second time; once a renewal fails it stops calling and writing, and
 * leaves the run to the executor that holds it now (null).
 */
export async function executeQueuedAppSyncRun(
  deps: AppSyncDeps,
  due: { workspaceId: string; runId: string },
  callTool: AppSyncToolCaller = callAppSyncToolThroughGateway,
): Promise<AppSyncLastRun | null> {
  const claimed = await claimAppSyncRun(deps.db, due);
  if (!claimed) return null;
  const lease = { leaseToken: claimed.leaseToken, attempts: claimed.attempts };
  const settle = async (
    status: "succeeded" | "failed" | "skipped",
    error: string | null,
    summary: AppSyncRunSummary | null,
  ): Promise<AppSyncLastRun | null> => {
    const settled = await finishAppSyncRun(deps.db, {
      workspaceId: claimed.workspaceId,
      runId: claimed.runId,
      status,
      error,
      summary,
      lease,
    });
    if (!settled) return null;
    return { runId: claimed.runId, status, at: new Date().toISOString(), error, summary };
  };
  if (claimed.attempts > RUN_ATTEMPTS)
    return await settle(
      "failed",
      "The sync run stopped before it finished. It will run again at its next time.",
      null,
    );
  if (claimed.overlapping)
    return await settle("skipped", "Another run of this sync was still in progress.", null);
  const task = await getScheduledTask(deps.db, claimed.workspaceId, claimed.taskId);
  if (!task) return await settle("skipped", "The sync was deleted.", null);
  if (task.status !== "active" && claimed.triggerType !== "manual")
    return await settle("skipped", "The sync is paused.", null);
  const limitedCredential =
    claimed.limitedCredential ||
    (await readScheduledTaskLimited(deps.db, {
      accountId: claimed.accountId,
      workspaceId: claimed.workspaceId,
      taskId: claimed.taskId,
    }));
  const result = await executeAppSync(
    deps,
    task,
    {
      chainDepth: claimed.chainDepth,
      limitedCredential,
      runId: claimed.runId,
      triggerType: claimed.triggerType,
      renew: async () =>
        await renewAppSyncLease(deps.db, {
          workspaceId: claimed.workspaceId,
          runId: claimed.runId,
          lease,
        }),
    },
    callTool,
  );
  if (result.status === "lease_lost") return null;
  return await settle(result.status, result.error, result.summary);
}

/** Due runs one executor pass looks at; a full page means more may be due. */
const APP_SYNC_DRAIN_PAGE = 8;

/** One executor pass: claim and run due sync runs, one at a time. */
export async function drainAppSyncRuns(
  deps: AppSyncDeps,
  options: { limit?: number; callTool?: AppSyncToolCaller } = {},
): Promise<{ claimed: number; due: number }> {
  const due = await listDueAppSyncRuns(deps.db, options.limit ?? APP_SYNC_DRAIN_PAGE);
  let claimed = 0;
  for (const run of due) {
    try {
      const result = await executeQueuedAppSyncRun(deps, run, options.callTool);
      if (result) claimed += 1;
    } catch (error) {
      deps.observability?.warn?.("App data sync run failed to settle", {
        runId: run.runId,
        ...failureFacts(error),
      });
    }
  }
  return { claimed, due: due.length };
}

/**
 * One non-overlapping executor loop per API replica; queue leases coordinate
 * replicas. A queued run hints (migration 1714), so an idle executor waits
 * for it instead of polling; it looks every `intervalMs` while it finds work
 * or can't hear hints. A lease left by a crashed replica waits for the idle cap.
 */
export function startAppSyncPump(
  deps: AppSyncDeps,
  options: { intervalMs?: number; idleMaxMs?: number } = {},
): () => Promise<void> {
  const intervalMs = Math.max(250, options.intervalMs ?? 5_000);
  return startWakeablePump({
    name: "app_sync",
    queues: ["app_sync"],
    source: sessionListChangesFor(deps.db),
    intervalMs,
    idleMaxMs: options.idleMaxMs ?? 60_000,
    hintsReady: queueWakeTriggersReady(deps.db, QUEUE_DUE_WAKE_TRIGGERS.app_sync),
    observability: deps.observability,
    pass: async () => {
      try {
        return (await drainAppSyncRuns(deps)).due >= APP_SYNC_DRAIN_PAGE;
      } catch (error) {
        deps.observability?.warn?.("App data sync pass failed", failureFacts(error));
        return "failed";
      }
    },
  });
}

/**
 * The chain depth of a manual run. A person's run starts a chain (1). An
 * agent's run continues the chain of the automation behind its turn (that
 * run's depth plus one), so an automation woken by the App's changes can't
 * loop through `app_sync_run`: past the chain limit it is refused, as the
 * event dispatcher refuses deeper event runs.
 */
async function manualRunChainDepth(deps: AppSyncDeps, grant: AccessGrant): Promise<number> {
  if (grant.principalKind !== "agent_attempt" && grant.metadata?.delegated !== true) return 1;
  const sessionId = grant.metadata?.sessionId;
  if (typeof sessionId !== "string" || sessionId.length === 0) return 1;
  const turnId = grant.metadata?.turnId;
  const cause = await getAppAutomationCause(
    deps.db,
    { accountId: grant.accountId, workspaceId: grant.workspaceId },
    { sessionId, turnId: typeof turnId === "string" && turnId.length > 0 ? turnId : null },
  );
  if (!cause) return 1;
  const limit = deps.settings.automationMaxChainDepth ?? EVENT_AUTOMATION_MAX_CHAIN_DEPTH;
  if (cause.chainDepth >= limit)
    throw new SiteDataError(
      "forbidden",
      `This automation was started by other automations ${cause.chainDepth} levels deep, so it can't run a sync: that could make automations wake each other in a loop. Run the sync from Opengeni or let its schedule run it.`,
      { reason: "automation_chain_limit", maxChainDepth: limit },
    );
  return cause.chainDepth + 1;
}

/**
 * Run a sync now and wait for it. Works while it is paused too, so its owner
 * can try it out; a paused sync (an installed one arrives paused until the
 * installer confirms the account by turning it on) runs only for its owner.
 */
export async function runAppSyncNow(
  deps: AppSyncDeps,
  grant: AccessGrant,
  siteId: string,
  syncId: string,
  callTool: AppSyncToolCaller = callAppSyncToolThroughGateway,
): Promise<{ syncId: string; lastRun: AppSyncLastRun }> {
  const access = await resolveSiteDataAccess(deps, grant, siteId, { management: true });
  const { task, action } = await requireSyncTask(deps, grant, siteId, syncId);
  if (task.status !== "active" && access.subjectId !== action.ownerSubjectId)
    throw new SiteDataError(
      "conflict",
      "This sync is paused, so only the person who set it up can run it now. Turn it on to let its schedule run it.",
      { reason: "paused_sync_owner_only" },
    );
  const chainDepth = await manualRunChainDepth(deps, grant);
  const run = await createScheduledTaskRun(deps.db, {
    workspaceId: task.workspaceId,
    taskId: task.id,
    triggerType: "manual",
    producerKey: `app-sync-manual:${crypto.randomUUID()}`,
  });
  await enqueueAppSyncRun(deps.db, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    taskId: task.id,
    runId: run.id,
    chainDepth,
    limitedCredential: access.caller.limitedCredential,
  });
  const result = await executeQueuedAppSyncRun(
    deps,
    { workspaceId: task.workspaceId, runId: run.id },
    callTool,
  );
  return {
    syncId,
    lastRun: result ?? {
      runId: run.id,
      status: "queued",
      at: run.firedAt,
      error: null,
      summary: null,
    },
  };
}
