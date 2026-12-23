import { CODEX_CLIENT_VERSION, fetchCodexModels } from "@opengeni/codex";
import { configuredModels, withCodexCatalogProvider, type Settings } from "@opengeni/config";
import {
  buildSubscriptionCoreCodexConnectionTokenResolver,
  buildSubscriptionCoreCodexOperationFetch,
  listSubscriptionCoreCodexServingConnections,
  subscriptionCoreCodexConnectionAllowsModel,
  recordSubscriptionCoreCodexModelCatalog,
  SUBSCRIPTION_MODEL_CATALOG_TTL_MS,
  subscriptionModelListNames,
  type CodexCredentialTokenSnapshot,
  type Database,
  type SubscriptionCoreCodexServingConnection,
} from "@opengeni/db";
import {
  modelServiceTierCatalogEntry,
  type LatencyMode,
  type SubscriptionPersonalAuthorityV2,
} from "@opengeni/contracts";
import { startChildSpan } from "@opengeni/observability";
import type { ModelAvailabilityObservation } from "./model-catalog";

const CATALOG_CACHE_MS = SUBSCRIPTION_MODEL_CATALOG_TTL_MS;
const CATALOG_ERROR_CACHE_MS = 5_000;
/**
 * How long a display read (picker, page load) waits for a live account list
 * before it uses the last known one. The live read keeps going and records
 * its result, so the next read is fresh.
 */
export const CODEX_CATALOG_DISPLAY_WAIT_MS = 300;
type CatalogCacheEntry = {
  expiresAt: number;
  result: Promise<{ ok: boolean; slugs: string[]; checkedAt: string; expiresAt: number }>;
};
const catalogs = new Map<string, CatalogCacheEntry>();

/** The workspace, organization and acting subject of a Codex catalog read. */
export type WorkspaceCodexCatalogContext = {
  accountId: string;
  workspaceId: string;
  /**
   * The person whose new work the catalog describes: the authenticated
   * caller, or a scheduled task's execution owner. Their own personal
   * connection counts only in their own Personal workspace; null or a
   * non-human subject sees shared capacity only.
   */
  subjectId: string | null;
  /** The personal authority the work was accepted with, when it was frozen earlier. */
  acceptedPersonalAuthority?: SubscriptionPersonalAuthorityV2 | undefined;
};

export type WorkspaceCodexCatalogReadiness = {
  /** Codex models are ready in this workspace (the catalog's connection readiness). */
  active: boolean;
  /** Live per-model availability, keyed by model definition version. */
  observations: Record<string, ModelAvailabilityObservation>;
};

type CatalogDependencies = {
  recordModels: typeof recordSubscriptionCoreCodexModelCatalog;
  listServing: typeof listSubscriptionCoreCodexServingConnections;
  fetchModels: typeof fetchCodexModels;
  getCoreToken: (
    db: Database,
    settings: Settings,
    context: WorkspaceCodexCatalogContext,
    connectionId: string,
    refreshCredentials: boolean,
  ) => Promise<CodexCredentialTokenSnapshot | null>;
};

const CATALOG_SERVICE_SUBJECT = "service:subscription-core";

const defaultCatalogDependencies = (): CatalogDependencies => ({
  recordModels: recordSubscriptionCoreCodexModelCatalog,
  listServing: listSubscriptionCoreCodexServingConnections,
  fetchModels: fetchCodexModels,
  // A connection-level read (no operation lease), like live usage: the 0671
  // seam serves only shared organization- or workspace-scoped connections in
  // this workspace's scope, and refreshes under the per-connection key.
  getCoreToken: (targetDb, targetSettings, context, connectionId, refreshCredentials) => {
    const resolver = buildSubscriptionCoreCodexConnectionTokenResolver(
      targetDb,
      targetSettings,
      {
        kind: "workspace",
        accountId: context.accountId,
        workspaceId: context.workspaceId,
        subjectId: context.subjectId ?? CATALOG_SERVICE_SUBJECT,
      },
      connectionId,
      null,
    );
    return refreshCredentials ? resolver.getToken() : resolver.getFreshToken();
  },
});

function codexCatalogModels(settings: Settings) {
  return configuredModels(withCodexCatalogProvider(settings)).filter(
    (model) =>
      model.credentialSource.kind === "connected_subscription" &&
      model.credentialSource.provider === "codex",
  );
}

/**
 * Declared speeds that live account lists show as offered per model. Ultrafast
 * is recorded as `<slug>@ultrafast`; it is unoffered only when every account
 * that could serve the model is known and none lists it.
 */
function unofferedLatencyModes(
  model: ReturnType<typeof codexCatalogModels>[number],
  accounts: { reachable: ReadonlyArray<{ slugs: string[] }>; unknown: boolean },
): LatencyMode[] {
  if (accounts.unknown) return [];
  const declared = model.capabilities.latencyModes.some(
    (mode) => mode.id === "ultrafast" && mode.runnable,
  );
  if (!declared) return [];
  const entry = modelServiceTierCatalogEntry(model.upstreamModelId, "ultrafast");
  return accounts.reachable.some(
    ({ slugs }) => slugs.includes(model.upstreamModelId) && slugs.includes(entry),
  )
    ? []
    : ["ultrafast"];
}

/** One shared core connection's live model list (cached per refresh generation). */
async function loadCoreConnectionCatalog(
  db: Database,
  settings: Settings,
  context: WorkspaceCodexCatalogContext,
  connection: SubscriptionCoreCodexServingConnection,
  deps: CatalogDependencies,
  refreshCredentials = true,
): Promise<{ ok: boolean; slugs: string[]; checkedAt: string; expiresAt: number }> {
  // listServing has just checked live scope, cutover, health and credential
  // generation. Reuse the database observation across API/worker processes;
  // a cache hit needs neither a bearer read nor a physical provider request.
  const observed = connection.modelCatalog;
  const now = Date.now();
  if (observed && observed.observedAt <= now && observed.expiresAt > now) {
    return {
      ok: true,
      slugs: observed.slugs,
      checkedAt: new Date(observed.observedAt).toISOString(),
      expiresAt: observed.expiresAt,
    };
  }
  try {
    // The token read rechecks the enabled cutover and the workspace scope
    // before the cache is consulted.
    const token = await deps.getCoreToken(
      db,
      settings,
      context,
      connection.connectionId,
      refreshCredentials,
    );
    if (token === null) {
      // Typing is only a hint. Renewal can rotate secrets or mark an account
      // needs-sign-in, so it belongs to ordinary access, never preparation.
      return {
        ok: false,
        slugs: [],
        checkedAt: new Date().toISOString(),
        expiresAt: Date.now() + CATALOG_ERROR_CACHE_MS,
      };
    }
    const key = `core:${context.workspaceId}:${connection.connectionId}:${token.credentialVersion}`;
    const cached = catalogs.get(key);
    if (cached && cached.expiresAt > Date.now()) return await cached.result;
    for (const [id, entry] of catalogs) {
      if (entry.expiresAt <= Date.now()) catalogs.delete(id);
    }
    if (catalogs.size >= 1_024) catalogs.delete(catalogs.keys().next().value!);
    const entry: CatalogCacheEntry = {
      expiresAt: Date.now() + CATALOG_CACHE_MS,
      result: deps
        .fetchModels(
          {
            accessToken: token.accessToken,
            chatgptAccountId: token.chatgptAccountId,
            isFedramp: token.isFedramp,
            clientVersion: CODEX_CLIENT_VERSION,
          },
          buildSubscriptionCoreCodexOperationFetch(
            db,
            {
              kind: "workspace",
              accountId: context.accountId,
              workspaceId: context.workspaceId,
              subjectId: context.subjectId ?? CATALOG_SERVICE_SUBJECT,
            },
            null,
            connection.connectionId,
          ),
        )
        .catch(() => ({ ok: false, slugs: [] as string[] }))
        .then(async (result) => {
          entry.expiresAt = Date.now() + (result.ok ? CATALOG_CACHE_MS : CATALOG_ERROR_CACHE_MS);
          const observedAt = Date.now();
          if (result.ok && token.credentialVersion !== null) {
            await deps.recordModels(
              db,
              {
                kind: "workspace",
                ...context,
                subjectId: context.subjectId ?? CATALOG_SERVICE_SUBJECT,
              },
              connection.connectionId,
              { slugs: result.slugs, refreshGeneration: token.credentialVersion, observedAt },
            );
          }
          return {
            ok: result.ok,
            slugs: result.slugs,
            checkedAt: new Date(observedAt).toISOString(),
            expiresAt: entry.expiresAt,
          };
        }),
    };
    catalogs.set(key, entry);
    return await entry.result;
  } catch {
    return {
      ok: false,
      slugs: [],
      checkedAt: new Date().toISOString(),
      expiresAt: Date.now() + CATALOG_ERROR_CACHE_MS,
    };
  }
}

/**
 * One shared connection's model list for a display read. A fresh database
 * observation is used as is. Otherwise the live read (token renewal and the
 * provider's model list, up to its own timeout) gets a short wait; if it is
 * still running, the last list observed under the current credential
 * generation is used, or the account counts as unknown (selectable, never
 * denied). Placement never uses this: it reads entitlements itself.
 */
async function readCoreConnectionCatalogForDisplay(
  db: Database,
  settings: Settings,
  context: WorkspaceCodexCatalogContext,
  connection: SubscriptionCoreCodexServingConnection,
  deps: CatalogDependencies,
  waitMs = CODEX_CATALOG_DISPLAY_WAIT_MS,
): Promise<{ ok: boolean; slugs: string[]; checkedAt: string; expiresAt: number }> {
  const observed = connection.modelCatalog;
  const now = Date.now();
  if (observed && observed.observedAt <= now && observed.expiresAt > now) {
    return {
      ok: true,
      slugs: observed.slugs,
      checkedAt: new Date(observed.observedAt).toISOString(),
      expiresAt: observed.expiresAt,
    };
  }
  const previous = observed && observed.observedAt <= now ? observed : null;
  const span = startChildSpan(
    "codex.model_catalog.refresh",
    { "opengeni.model_catalog.previous": previous ? "expired" : "none" },
    "internal",
  );
  // loadCoreConnectionCatalog never rejects: failures resolve as not ok.
  const live = loadCoreConnectionCatalog(db, settings, context, connection, deps);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    live,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), waitMs);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (settled) {
    span?.end({
      attributes: {
        "opengeni.model_catalog.outcome": settled.ok ? "refreshed" : "unavailable",
      },
    });
    return settled;
  }
  span?.end({
    attributes: {
      "opengeni.model_catalog.outcome": previous ? "served_expired" : "served_unknown",
    },
  });
  if (previous) {
    return {
      ok: true,
      slugs: previous.slugs,
      checkedAt: new Date(previous.observedAt).toISOString(),
      expiresAt: previous.expiresAt,
    };
  }
  return {
    ok: false,
    slugs: [],
    checkedAt: new Date(now).toISOString(),
    expiresAt: now + CATALOG_ERROR_CACHE_MS,
  };
}

/**
 * Placement consumes the same per-account catalog facts as the picker, never
 * the union of another account's entitlements. Failed reads remain unknown.
 * Personal credentials require an accepted-turn lease and are not probed by
 * this workspace reader; their proven refusals remain model cooldowns.
 *
 * A turn that names what it needs (`wanted`) does not wait for lists that
 * could not change where it goes: when every account's latest list named it
 * within the last hour, the turn is placed on those (`subscriptionModelListNames`)
 * and the lists that are due are read again beside it. A list without the model
 * proves nothing once it is due, so then the turn waits for the current ones.
 */
export async function refreshCoreCodexModelEntitlements(
  db: Database,
  settings: Settings,
  context: WorkspaceCodexCatalogContext,
  deps: CatalogDependencies = defaultCatalogDependencies(),
  options: {
    refreshCredentials?: boolean;
    /** The catalog entries the turn needs (`subscriptionTurnCatalogEntries`). */
    wanted?: readonly string[] | null;
    /** A refresh of the same lists that is already running. */
    running?: Promise<unknown> | undefined;
  } = {},
): Promise<number> {
  const idleExpiry = Date.now() + CATALOG_CACHE_MS;
  const load = (connection: SubscriptionCoreCodexServingConnection) =>
    loadCoreConnectionCatalog(
      db,
      settings,
      context,
      connection,
      deps,
      options.refreshCredentials !== false,
    );
  const listShared = async () =>
    (await deps.listServing(db, context)).filter((connection) => connection.ownership === "shared");
  let connections = await listShared();
  const { wanted, running } = options;
  if (wanted?.length) {
    const now = Date.now();
    const known = connections.every(({ modelCatalog }) =>
      subscriptionModelListNames(modelCatalog, wanted, now),
    );
    if (known) {
      // Never rejects, records what it reads, and is shared with other turns.
      const due = connections.filter(({ modelCatalog }) => modelCatalog!.expiresAt <= now);
      for (const connection of due) void load(connection);
      return due.length > 0 ? now : idleExpiry;
    }
  }
  if (running) {
    await Promise.allSettled([running]);
    connections = await listShared();
  }
  const observations = await Promise.all(connections.map(load));
  // A draft hint may suppress later hints only while the facts it reused
  // remain fresh, not for another full TTL starting at the hint itself.
  return Math.min(idleExpiry, ...observations.map((observation) => observation.expiresAt));
}

/**
 * Codex readiness and live model availability for a workspace catalog,
 * default-model or picker read, by the organization's Codex cutover row:
 *
 * - a missing or disabled row (maintenance): Codex is not ready and no legacy Codex
 *   table is read;
 * - an enabled row (`core`): the core connections that can serve new work of
 *   `context.subjectId` here. A shared connection's live model list is read
 *   through the connection-level core seam. A personal connection's list
 *   cannot be read outside an exact accepted turn, so a model it permits and
 *   has not been refused for (no live model cooldown) is reported without an
 *   observation (selectable, status unknown); placement still decides.
 */
export async function loadWorkspaceCodexCatalogReadiness(
  db: Database,
  settings: Settings,
  context: WorkspaceCodexCatalogContext,
  options: {
    observeAvailability?: boolean;
    /** Deployment-level readiness settings, when different from the model catalog. */
    activeSettings?: Pick<Settings, "codexSubscriptionEnabled">;
  } = {},
  deps: CatalogDependencies = defaultCatalogDependencies(),
): Promise<WorkspaceCodexCatalogReadiness> {
  const activeSettings = options.activeSettings ?? settings;
  const observe = options.observeAvailability !== false;
  // Codex disabled for the deployment: never ready, nothing read.
  if (!activeSettings.codexSubscriptionEnabled) return { active: false, observations: {} };
  const serving = await deps.listServing(db, context);
  if (!observe || !settings.codexSubscriptionEnabled || serving.length === 0) {
    return { active: serving.length > 0, observations: {} };
  }
  const shared = serving.filter((connection) => connection.ownership === "shared");
  const personal = serving.filter((connection) => connection.ownership === "personal");
  const live = await Promise.all(
    shared.map(async (connection) => ({
      connection,
      ...(await readCoreConnectionCatalogForDisplay(db, settings, context, connection, deps)),
    })),
  );
  const observations: Record<string, ModelAvailabilityObservation> = {};
  for (const model of codexCatalogModels(settings)) {
    // Support and permission must hold on the SAME serving connection.
    const permitted = live.filter(({ connection }) =>
      subscriptionCoreCodexConnectionAllowsModel(connection, model.id),
    );
    const reachable = permitted.filter(({ ok }) => ok);
    const supported = reachable.find(({ slugs }) => slugs.includes(model.upstreamModelId));
    if (supported) {
      const unavailableLatencyModes = unofferedLatencyModes(model, {
        reachable,
        // An unreachable shared account or the person's own account (whose
        // list is unknown here) may still offer the tier.
        unknown:
          permitted.some(({ ok }) => !ok) ||
          personal.some(
            (connection) =>
              subscriptionCoreCodexConnectionAllowsModel(connection, model.id) &&
              !connection.cooledDownModelIds.includes(model.id),
          ),
      });
      observations[model.definitionVersion] = {
        status: "available",
        reason: null,
        checkedAt: supported.checkedAt,
        ...(unavailableLatencyModes.length ? { unavailableLatencyModes } : {}),
      };
      continue;
    }
    // The person's own connection may serve it: its list is unknown here.
    if (
      personal.some(
        (connection) =>
          subscriptionCoreCodexConnectionAllowsModel(connection, model.id) &&
          !connection.cooledDownModelIds.includes(model.id),
      )
    ) {
      continue;
    }
    // A reachable Free account cannot establish that an unreachable Pro
    // account lacks entitlement. Only definitive observations may deny it.
    // Omit a negative observation when a permitted account is unknown. The
    // shared catalog projects this as selectable/unknown, not unavailable;
    // actual placement still rechecks scope, health and plan per account.
    if (permitted.some(({ ok }) => !ok)) continue;
    observations[model.definitionVersion] = {
      status: "unavailable",
      reason: "not_entitled",
      checkedAt: permitted[0]?.checkedAt ?? new Date().toISOString(),
    };
  }
  return { active: true, observations };
}
