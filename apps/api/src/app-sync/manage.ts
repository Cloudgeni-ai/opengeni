import {
  type AccessGrant,
  type AppSync,
  AppSyncAction,
  AppSyncCreateRequest,
  AppSyncDefinition,
  type AppSyncDefinitionInput,
  type AppSyncLastRun,
  type AppSyncStatus,
  type AppSyncTableTarget,
  AppSyncUpdateRequest,
  type ScheduledTask,
  ScheduledTaskAgentConfig,
  type ScheduledTaskScheduleSpec,
  type ToolGatewayIdentity,
  isAppSyncServerCodeTool,
} from "@opengeni/contracts";
import {
  deleteScheduledTaskLifecycle,
  noteSecretReferencesSaved,
  scheduledTaskTemporalScheduleId,
  syncCreatedScheduledTask,
  syncUpdatedScheduledTask,
  validateScheduledTaskEvents,
  withScheduledTaskEvents,
  writeScheduledTaskEvents,
} from "@opengeni/core";
import {
  appSyncActionOf,
  clearAppSyncKeys,
  clearAppSyncSubscriptions,
  countAppSyncSubscriptions,
  createScheduledTask,
  eventSourceVisibleTo,
  getAppSyncSubscriptionsForSubject,
  getEventSource,
  getScheduledTask,
  latestAppSyncRuns,
  listAppSyncTaskIds,
  markScheduledTaskLimited,
  updateScheduledTask,
} from "@opengeni/db";
import {
  type SiteDataAccess,
  type SiteDataAuthority,
  type SiteDataSurface,
  isPublishedViewer,
  resolveSiteDataAccess,
} from "../site-data/service";
import { SiteSqlError } from "../site-sql/access";
import { requireSiteSqlForSync } from "../site-sql/run";
import { keepSyncToolDataMarked } from "../site-tool-data";
import {
  processTemporalScheduleCleanupClaims,
  scheduleCleanupDeleteInput,
} from "../temporal-schedule-cleanup";
import {
  type AppSyncDeps,
  type RoutedTool,
  appServer,
  forbidden,
  invalid,
  parseOrInvalid,
  requireServerCodeSync,
  requireSyncTask,
  sameTool,
  serverCodeSyncArguments,
  sharedSyncNeedsMembers,
  stableJson,
  syncTargetName,
} from "./context";
import { connectorToolOf, routeToolForOwner } from "./tool-routes";

const MIN_INTERVAL_SECONDS = 300;

// --- managing syncs ----------------------------------------------------------------

function validateSchedule(schedule: ScheduledTaskScheduleSpec): void {
  if (schedule.type === "interval" && schedule.everySeconds < MIN_INTERVAL_SECONDS)
    throw invalid(`A sync runs at most every ${MIN_INTERVAL_SECONDS / 60} minutes.`);
  if (
    schedule.type === "interval" &&
    schedule.startAt &&
    schedule.endAt &&
    new Date(schedule.startAt).getTime() >= new Date(schedule.endAt).getTime()
  )
    throw invalid("The schedule's end must be after its start.");
}

async function managerAccess(
  deps: AppSyncDeps,
  grant: AccessGrant,
  siteId: string,
): Promise<SiteDataAccess & { subjectId: string }> {
  const access = await resolveSiteDataAccess(deps, grant, siteId, { management: true });
  if (!access.subjectId)
    throw forbidden(
      "A sync runs on a person's connection, so a person (or their agent) must set it up.",
    );
  return access as SiteDataAccess & { subjectId: string };
}

/**
 * Where a sync writes, checked when it is saved: exactly one collection
 * (shared or per_viewer to match the mode) or, for a shared sync, one Site
 * SQL table of a Site whose SQL is on. Shared-account data goes only into a
 * members-only target: a shared sync's, and a server-code sync's when the
 * app's current code reaches shared accounts (each run checks again).
 */
async function requireTargetFor(
  deps: AppSyncDeps,
  access: SiteDataAccess,
  grant: AccessGrant,
  siteId: string,
  where: { collection: string | null; target: AppSyncTableTarget | null },
  mode: "shared" | "personal",
  tool: ToolGatewayIdentity,
): Promise<void> {
  const serverCode = isAppSyncServerCodeTool(tool);
  const sharedAccount =
    mode === "shared" &&
    (!serverCode ||
      (
        await (
          await appServer()
        ).appServerSyncCode(
          deps,
          { accountId: grant.accountId, workspaceId: grant.workspaceId },
          siteId,
        )
      )?.sharedAccount === true);
  if (where.target) {
    // A table sync's collection is the table's name (definitions carry it).
    if (where.collection && where.collection !== where.target.table)
      throw invalid("A sync fills either a collection or a table (target), not both.");
    if (mode !== "shared")
      throw invalid(
        "A personal sync fills each person's own records, so it needs a per_viewer collection. Only a shared sync can fill a table.",
      );
    if (!Object.keys(where.target.columns).some((column) => column !== where.target!.keyColumn))
      throw invalid("Map at least one column besides the key column in target.columns.");
    try {
      await requireSiteSqlForSync(deps, access, siteId, { sharedAccount });
    } catch (error) {
      // Saving a sync answers in Site Data terms: what is missing, readably.
      if (error instanceof SiteSqlError) throw invalid(error.message);
      throw error;
    }
    return;
  }
  if (!where.collection)
    throw invalid("Give the collection the sync fills, or a Site SQL table as target.");
  await requireCollectionFor(access, grant, siteId, where.collection, mode, {
    sharedAccount,
    serverCode,
  });
}

async function requireCollectionFor(
  access: SiteDataAccess,
  grant: AccessGrant,
  siteId: string,
  collection: string,
  mode: "shared" | "personal",
  options: { sharedAccount: boolean; serverCode: boolean },
): Promise<void> {
  const found = await access.store.getCollection(
    { accountId: grant.accountId, workspaceId: grant.workspaceId, siteId },
    collection,
  );
  if (!found) throw invalid(`The app has no collection named "${collection}". Define it first.`);
  if (mode === "personal" && found.accessMode !== "per_viewer")
    throw invalid(
      `A personal sync fills each person's own records, so "${collection}" must be a per_viewer collection (privateRecords keeps them from the app's managers too).`,
    );
  if (mode === "shared" && found.accessMode === "per_viewer")
    throw invalid(
      `"${collection}" keeps each person's records separately. Use a shared or shared_read collection for a shared sync, or make it a personal sync.`,
    );
  // None chosen yet: the sync's first run makes it members-only (markTarget).
  if (options.sharedAccount && found.audience === "app")
    throw sharedSyncNeedsMembers(collection, options.serverCode);
}

function viewOf(
  task: ScheduledTask,
  action: AppSyncAction,
  lastRun: AppSyncLastRun | null,
  subscribers: number | null,
): AppSync {
  return {
    id: task.id,
    siteId: action.siteId,
    name: task.name,
    status: task.status,
    mode: action.mode,
    collection: syncTargetName(action),
    tool: action.tool,
    arguments: action.arguments,
    recordsPath: action.recordsPath,
    key: action.key,
    fields: action.fields,
    target: action.target ?? null,
    paging: action.paging ?? null,
    maxRecords: action.maxRecords ?? null,
    removeMissing: action.removeMissing === true,
    account: action.ownerAccount ?? null,
    schedule: task.schedule,
    events: task.events ?? null,
    ownerSubjectId: action.ownerSubjectId,
    subscribers,
    lastRun,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

async function syncViews(deps: AppSyncDeps, tasks: ScheduledTask[]): Promise<AppSync[]> {
  if (tasks.length === 0) return [];
  const workspaceId = tasks[0]!.workspaceId;
  const ids = tasks.map((task) => task.id);
  const [runs, counts, withEvents] = await Promise.all([
    latestAppSyncRuns(deps.db, workspaceId, ids),
    countAppSyncSubscriptions(deps.db, workspaceId, ids),
    withScheduledTaskEvents(deps.db, tasks),
  ]);
  return withEvents.flatMap((task) => {
    const action = appSyncActionOf(task.action);
    if (!action) return [];
    return [
      viewOf(
        task,
        action,
        runs.get(task.id) ?? null,
        action.mode === "personal" ? (counts.get(task.id) ?? 0) : null,
      ),
    ];
  });
}

async function siteSyncTasks(
  deps: AppSyncDeps,
  scope: { accountId: string; workspaceId: string },
  siteId: string,
): Promise<ScheduledTask[]> {
  const ids = await listAppSyncTaskIds(deps.db, scope, siteId);
  const tasks = await Promise.all(
    ids.map((id) => getScheduledTask(deps.db, scope.workspaceId, id).catch(() => null)),
  );
  return tasks.filter((task): task is ScheduledTask => task !== null);
}

/** A Site's syncs, for its managers. */
export async function listAppSyncs(
  deps: AppSyncDeps,
  grant: AccessGrant,
  siteId: string,
): Promise<AppSync[]> {
  await managerAccess(deps, grant, siteId);
  return await syncViews(deps, await siteSyncTasks(deps, grant, siteId));
}

type CreateOptions = {
  /** Installed syncs start paused until someone confirms the account. */
  status?: "active" | "paused";
};

/** The optional settings an action stores only when they are used. */
function syncOptions(settings: {
  target?: AppSyncTableTarget | null | undefined;
  paging?: AppSyncAction["paging"] | undefined;
  maxRecords?: number | null | undefined;
  removeMissing?: boolean | undefined;
}): {
  target?: AppSyncTableTarget;
  paging?: NonNullable<AppSyncAction["paging"]>;
  maxRecords?: number;
  removeMissing?: true;
} {
  return {
    ...(settings.target ? { target: settings.target } : {}),
    ...(settings.paging ? { paging: settings.paging } : {}),
    ...(settings.maxRecords ? { maxRecords: settings.maxRecords } : {}),
    ...(settings.removeMissing ? { removeMissing: true } : {}),
  };
}

/**
 * The routed tool as action fields. `ownerAccount` is stored only when the
 * owner chose one: older releases parse the action strictly, so a sync saved
 * without the new options keeps the previous shape.
 */
function routedFields({
  ownerAccount,
  ...routed
}: RoutedTool & { ownerAccount: string | null }): RoutedTool & { ownerAccount?: string } {
  return { ...routed, ...(ownerAccount ? { ownerAccount } : {}) };
}

async function insertSync(
  deps: AppSyncDeps,
  grant: AccessGrant,
  siteId: string,
  request: ReturnType<typeof AppSyncCreateRequest.parse>,
  ownerSubjectId: string,
  limited: boolean,
): Promise<ScheduledTask> {
  validateSchedule(request.schedule);
  const routed = await routeToolForOwner(
    deps,
    grant,
    ownerSubjectId,
    request.tool,
    request.mode,
    undefined,
    request.account,
  );
  const action: AppSyncAction = AppSyncAction.parse({
    kind: "app_sync",
    siteId,
    ownerSubjectId,
    collection: request.target ? request.target.table : request.collection,
    mode: request.mode,
    ...routedFields(routed),
    arguments: serverCodeSyncArguments(request.tool, request.arguments),
    recordsPath: request.recordsPath,
    key: request.key,
    fields: request.fields,
    ...syncOptions(request),
  });
  requireServerCodeSync(action, request.arguments);
  const events =
    request.events && request.events.triggers.length > 0
      ? await validateScheduledTaskEvents({
          settings: deps.settings,
          db: deps.db,
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          // The owner's own event sources fire their syncs too (the event
          // matcher reads the owner from the sync's action).
          ownerSubjectId,
          actorSubjectId: ownerSubjectId,
          schedule: request.schedule,
          action,
          events: request.events,
        })
      : null;
  const id = crypto.randomUUID();
  // Secret references in the sync's tool call are used by every run.
  await noteSecretReferencesSaved(deps.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
    value: { action, events: request.events },
  });
  const task = await deps.db.transaction(async (tx) => {
    const created = await createScheduledTask(tx, {
      id,
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      name: request.name.trim(),
      status: request.status,
      visibility: "workspace_shared",
      schedule: request.schedule,
      temporalScheduleId: scheduledTaskTemporalScheduleId(id),
      runMode: "new_session_per_run",
      overlapPolicy: "skip",
      action,
      agentConfig: ScheduledTaskAgentConfig.parse({ prompt: `App data sync: ${request.name}` }),
      createdBy: { kind: "subject", subjectId: ownerSubjectId },
      metadata: { appSync: { siteId } },
    });
    if (events && events.triggers.length > 0) await writeScheduledTaskEvents(tx, created, events);
    if (limited)
      await markScheduledTaskLimited(tx, {
        accountId: created.accountId,
        workspaceId: created.workspaceId,
        taskId: created.id,
      });
    return created;
  });
  await syncCreatedScheduledTask({ db: deps.db, workflowClient: deps.workflowClient, task });
  return task;
}

/** Create a sync for a Site. The person saving it owns it: a shared sync runs on their connection. */
export async function createAppSync(
  deps: AppSyncDeps,
  grant: AccessGrant,
  siteId: string,
  input: unknown,
  options: CreateOptions = {},
): Promise<AppSync> {
  const access = await managerAccess(deps, grant, siteId);
  const request = parseOrInvalid(AppSyncCreateRequest, input);
  if (options.status) request.status = options.status;
  // A server-code sync's own shape first: its target's audience depends on it.
  requireServerCodeSync(
    { ...request, siteId, paging: request.paging ?? undefined },
    request.arguments,
  );
  await requireTargetFor(
    deps,
    access,
    grant,
    siteId,
    { collection: request.collection ?? null, target: request.target ?? null },
    request.mode,
    request.tool,
  );
  const task = await insertSync(
    deps,
    grant,
    siteId,
    request,
    access.subjectId,
    access.caller.limitedCredential === true,
  );
  const [view] = await syncViews(deps, [task]);
  return view!;
}

/** Change a sync. Whoever saves it becomes its owner. */
export async function updateAppSync(
  deps: AppSyncDeps,
  grant: AccessGrant,
  siteId: string,
  syncId: string,
  input: unknown,
): Promise<AppSync> {
  const access = await managerAccess(deps, grant, siteId);
  const patch = parseOrInvalid(AppSyncUpdateRequest, input);
  const { task, action } = await requireSyncTask(deps, grant, siteId, syncId);
  const mode = patch.mode ?? action.mode;
  // A collection replaces a table target and the other way round.
  const target =
    patch.target !== undefined
      ? patch.target
      : patch.collection !== undefined
        ? null
        : (action.target ?? null);
  const collection = target ? null : (patch.collection ?? action.collection);
  const targetChanged =
    patch.mode !== undefined || patch.collection !== undefined || patch.target !== undefined;
  if (targetChanged && patch.tool === undefined)
    await requireTargetFor(deps, access, grant, siteId, { collection, target }, mode, action.tool);
  const schedule = patch.schedule ?? task.schedule;
  if (patch.schedule) validateSchedule(schedule);
  const ownerChanged = action.ownerSubjectId !== access.subjectId;
  const reroute =
    patch.tool !== undefined || patch.account !== undefined || ownerChanged || mode !== action.mode;
  const routed: RoutedTool & { ownerAccount: string | null } = reroute
    ? await routeToolForOwner(
        deps,
        grant,
        access.subjectId,
        // A new account choice starts from the connector, not the old route.
        patch.tool ?? (patch.account !== undefined ? connectorToolOf(action) : action.tool),
        mode,
        patch.tool ? undefined : action,
        patch.account,
        // The same owner keeps their earlier choice while it is still theirs.
        ownerChanged ? null : (action.ownerAccount ?? null),
      )
    : {
        tool: action.tool,
        declaredTools: action.declaredTools,
        connectorTool: connectorToolOf(action),
        ownerAccount: action.ownerAccount ?? null,
      };
  // The triggers of a sync whose owner changes must still be ones the new
  // owner may use: another person's own event source would stop firing.
  if (ownerChanged && !patch.events) await requireTriggersUsableBy(deps, task, access.subjectId);
  const {
    target: _target,
    paging: _paging,
    maxRecords: _maxRecords,
    removeMissing: _removeMissing,
    ownerAccount: _ownerAccount,
    ...kept
  } = action;
  const nextAction = AppSyncAction.parse({
    ...kept,
    ownerSubjectId: access.subjectId,
    collection: target ? target.table : collection,
    mode,
    ...routedFields(routed),
    arguments: serverCodeSyncArguments(routed.tool, patch.arguments ?? action.arguments),
    ...(patch.recordsPath !== undefined ? { recordsPath: patch.recordsPath } : {}),
    ...(patch.key !== undefined ? { key: patch.key } : {}),
    ...(patch.fields !== undefined ? { fields: patch.fields } : {}),
    ...syncOptions({
      target,
      paging: patch.paging !== undefined ? patch.paging : action.paging,
      maxRecords: patch.maxRecords !== undefined ? patch.maxRecords : action.maxRecords,
      removeMissing: patch.removeMissing ?? action.removeMissing,
    }),
  });
  requireServerCodeSync(nextAction, patch.arguments ?? action.arguments);
  // A new tool may change what the target must hold (a server-code sync's audience).
  if (patch.tool !== undefined)
    await requireTargetFor(
      deps,
      access,
      grant,
      siteId,
      { collection, target },
      mode,
      nextAction.tool,
    );
  const events = patch.events
    ? await validateScheduledTaskEvents({
        settings: deps.settings,
        db: deps.db,
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        ownerSubjectId: access.subjectId,
        actorSubjectId: access.subjectId,
        taskId: task.id,
        schedule,
        action: nextAction,
        events: patch.events,
      })
    : null;
  // What the sync stored stays restricted after it changes mode or target.
  await keepSyncToolDataMarked(
    deps,
    { accountId: grant.accountId, workspaceId: grant.workspaceId },
    siteId,
    action,
  );
  // Secret references in the sync's tool call are used by every run.
  await noteSecretReferencesSaved(deps.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
    value: { action: nextAction, events: patch.events },
  });
  // People opted in to run one tool with one set of arguments into one
  // collection; anything else needs their consent again.
  const consentChanged =
    !sameTool(connectorToolOf(action), connectorToolOf(nextAction)) ||
    stableJson(action.arguments) !== stableJson(nextAction.arguments) ||
    // Paging fills in arguments of its own on every call.
    stableJson(action.paging ?? null) !== stableJson(nextAction.paging ?? null) ||
    action.collection !== nextAction.collection ||
    action.mode !== nextAction.mode;
  // An edit with a limited credential limits every later run, except its owner pausing it.
  const pauseOnly =
    !ownerChanged &&
    patch.status === "paused" &&
    Object.entries(patch).every(([key, value]) => key === "status" || value === undefined);
  const limited = !pauseOnly && access.caller.limitedCredential === true;
  // Keys this sync wrote name records in one place; written elsewhere they
  // mean nothing, so removeMissing starts over.
  const keysMoved =
    syncTargetName(action) !== syncTargetName(nextAction) ||
    stableJson(action.target ?? null) !== stableJson(nextAction.target ?? null) ||
    action.key !== nextAction.key ||
    action.mode !== nextAction.mode;
  // One transaction: a change that needs new consent never saves without
  // ending the old one, and saving it again would find nothing changed.
  const updated = await deps.db.transaction(async (tx) => {
    const next = await updateScheduledTask(tx, grant.workspaceId, task.id, {
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.schedule !== undefined ? { schedule: patch.schedule } : {}),
      action: nextAction,
    });
    if (events) await writeScheduledTaskEvents(tx, next, events);
    if (consentChanged) await clearAppSyncSubscriptions(tx, grant.workspaceId, task.id);
    if (keysMoved) await clearAppSyncKeys(tx, grant.workspaceId, task.id);
    if (limited)
      await markScheduledTaskLimited(tx, {
        accountId: task.accountId,
        workspaceId: task.workspaceId,
        taskId: task.id,
      });
    return next;
  });
  await syncUpdatedScheduledTask({
    db: deps.db,
    workflowClient: deps.workflowClient,
    previous: { task },
    task: updated,
  });
  const [view] = await syncViews(deps, [updated]);
  return view!;
}

async function requireTriggersUsableBy(
  deps: AppSyncDeps,
  task: ScheduledTask,
  subjectId: string,
): Promise<void> {
  const [withEvents] = await withScheduledTaskEvents(deps.db, [task]);
  for (const trigger of withEvents?.events?.triggers ?? []) {
    const source = await getEventSource(deps.db, task.workspaceId, trigger.sourceId).catch(
      () => null,
    );
    if (source && !eventSourceVisibleTo(source, subjectId))
      throw invalid(
        "This sync is started by its owner's own event source, which you can't use. Save it with new triggers (events) to take it over.",
      );
  }
}

/** Delete a sync. Records it already wrote stay. */
export async function deleteAppSync(
  deps: AppSyncDeps,
  grant: AccessGrant,
  siteId: string,
  syncId: string,
): Promise<{ deleted: string }> {
  const access = await managerAccess(deps, grant, siteId);
  const { action } = await requireSyncTask(deps, grant, siteId, syncId);
  // Its stored data outlives the sync, so it stays restricted.
  await keepSyncToolDataMarked(
    deps,
    { accountId: grant.accountId, workspaceId: grant.workspaceId },
    siteId,
    action,
  );
  await deleteScheduledTaskLifecycle({
    db: deps.db,
    workspaceId: grant.workspaceId,
    taskId: syncId,
    subjectId: access.subjectId,
    processCleanupClaims: async (claims) => {
      await processTemporalScheduleCleanupClaims(
        {
          db: deps.db,
          deleteSchedule: async (temporalScheduleId, claim) =>
            await deps.workflowClient.deleteScheduledTaskSchedule(
              scheduleCleanupDeleteInput(temporalScheduleId, claim),
            ),
        },
        claims,
      );
    },
  });
  return { deleted: syncId };
}

/**
 * What the App's own page may know about its syncs: when each last ran and
 * whether it failed. Anyone who can see the App reads it; a personal sync's
 * last run and opt-in are the viewer's own.
 */
export async function appSyncStatusForSite(
  deps: AppSyncDeps,
  authority: SiteDataAuthority,
  siteId: string,
  surface: SiteDataSurface = {},
): Promise<{ syncs: AppSyncStatus[] }> {
  const access = await resolveSiteDataAccess(deps, authority, siteId, surface);
  const scope = { accountId: access.caller.accountId, workspaceId: access.caller.workspaceId };
  const tasks = await siteSyncTasks(deps, scope, siteId);
  if (tasks.length === 0) return { syncs: [] };
  const ids = tasks.map((task) => task.id);
  // A shared run's error can quote the connector: it is for the App's members,
  // not for visitors from outside the workspace.
  const outsider =
    isPublishedViewer(authority) && authority.access !== undefined && authority.access !== "member";
  const sharedRun = (run: AppSyncLastRun | undefined): AppSyncLastRun | null =>
    run
      ? { ...run, error: outsider && run.error !== null ? "The last run failed" : run.error }
      : null;
  const [runs, own] = await Promise.all([
    latestAppSyncRuns(deps.db, scope.workspaceId, ids),
    access.subjectId
      ? getAppSyncSubscriptionsForSubject(deps.db, scope.workspaceId, ids, access.subjectId)
      : Promise.resolve(new Map()),
  ]);
  return {
    syncs: tasks.flatMap((task) => {
      const action = appSyncActionOf(task.action);
      if (!action) return [];
      const personal = action.mode === "personal";
      const subscription = own.get(task.id);
      return [
        {
          id: task.id,
          name: task.name,
          collection: syncTargetName(action),
          ...(action.target ? { table: action.target.table } : {}),
          mode: action.mode,
          active: task.status === "active",
          lastRun: personal ? (subscription?.lastRun ?? null) : sharedRun(runs.get(task.id)),
          optedIn: personal ? subscription !== undefined : null,
        },
      ];
    }),
  };
}

// --- export and install ------------------------------------------------------------

/** A Site's syncs as plain, portable definitions (no ids, owners or accounts). */
export async function listAppSyncDefinitions(
  deps: AppSyncDeps,
  scope: { accountId: string; workspaceId: string },
  siteId: string,
): Promise<AppSyncDefinition[]> {
  const tasks = await withScheduledTaskEvents(deps.db, await siteSyncTasks(deps, scope, siteId));
  return tasks.flatMap((task) => {
    const action = appSyncActionOf(task.action);
    if (!action) return [];
    const definition: AppSyncDefinitionInput = {
      name: task.name,
      collection: action.collection,
      mode: action.mode,
      // The connector, not one person's account: each installer's sync runs
      // on their own account of it.
      tool: connectorToolOf(action),
      arguments: action.arguments,
      recordsPath: action.recordsPath,
      key: action.key,
      fields: action.fields,
      // Only what the sync uses, so a definition without them stays the same JSON.
      ...syncOptions(action),
      schedule: task.schedule,
      ...(task.events && task.events.triggers.length > 0
        ? {
            events: {
              // A source id names a source in this workspace; install maps
              // or drops sources the target workspace doesn't have.
              triggers: task.events.triggers.map((trigger) => ({
                sourceId: trigger.sourceId,
                eventTypes: trigger.eventTypes,
                conditions: trigger.conditions,
                includeOwnEvents: trigger.includeOwnEvents,
                ...(trigger.arguments ? { arguments: trigger.arguments } : {}),
              })),
              maxRunsPerHour: task.events.maxRunsPerHour,
              once: task.events.once,
              ...(task.events.runPerSubject ? { runPerSubject: true } : {}),
              ...(task.events.quietSeconds !== null
                ? { quietSeconds: task.events.quietSeconds }
                : {}),
            },
          }
        : {}),
    };
    const parsed = AppSyncDefinition.safeParse(definition);
    if (parsed.success) return [parsed.data];
    // Keep the sync even when its triggers can't be described portably.
    const { events: _events, ...withoutEvents } = definition;
    const plain = AppSyncDefinition.safeParse(withoutEvents);
    return plain.success ? [plain.data] : [];
  });
}

/**
 * Create a sync from a definition, for App install. It starts paused: the
 * installer confirms the account it runs on by resuming it (saving it with
 * `status: "active"`), which makes them its owner.
 */
export async function createAppSyncFromDefinition(
  deps: AppSyncDeps,
  grant: AccessGrant,
  siteId: string,
  definition: AppSyncDefinitionInput,
): Promise<AppSync> {
  return await createAppSync(deps, grant, siteId, definition, { status: "paused" });
}
