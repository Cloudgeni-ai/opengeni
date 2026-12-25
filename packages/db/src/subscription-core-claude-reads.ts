/**
 * Claude reads on the shared subscription core (design 5.3, Claude track
 * C2a): usage (EP-N24, EP-S13), catalog readiness (EP-T18, EP-S25, EP-N26)
 * and organization custom-model admission. Every entry point is reached only
 * after the caller read the organization's Claude provider route as `core`;
 * the Claude binding is looked up in the registry, which fails closed until
 * the Claude cutover (C3) registers it.
 *
 * Legacy model ids keep their meaning on the core: an
 * `organization-claude-subscription/` model is served by the organization
 * inference pool, a `workspace-claude-subscription/` model by the workspace
 * pool or the subject's own personal connection in their own Personal
 * workspace.
 */
import type { Settings } from "@opengeni/config";
import type { ClaudeSubscriptionUsage } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { rawRows, setSubjectRlsContext, withRlsContext, type Database } from "./database";
import { listWorkspaceProviderCustomModelsByKind } from "./model-catalog";
import { listOrganizationModelProviderCustomModels } from "./organization-model-providers";
import { namedSubjectPersonalWorkspaceId } from "./slack-routing-personal-workspace";
import { resolveSubscriptionConnectionId } from "./subscription-core-repository";
import {
  listSubscriptionCorePersonalConnectionRowsInTransaction,
  readSubscriptionCoreOrganizationPool,
  readSubscriptionCorePersonalConnectionVersionsInTransaction,
  readSubscriptionCoreWorkspacePool,
  type SubscriptionCoreConnectionRow,
} from "./subscription-core/administration";
import {
  subscriptionCoreOperationConnections,
  type SubscriptionCoreConnectionProbeDeps,
  type SubscriptionCoreUsageProbe,
} from "./subscription-core/operation-connections";
import { subscriptionCoreAdministeredConnections } from "./subscription-core/administered-connections";
import { subscriptionCoreOperations } from "./subscription-core/operations";
import { subscriptionCoreProviderId } from "./subscription-core/provider";
import { SUBSCRIPTION_CORE_CLAUDE_PROVIDER } from "./subscription-core-claude-adapter";
import {
  projectSubscriptionCoreClaudeUsage,
  subscriptionCoreClaudeUsageErrorKind,
  subscriptionCoreClaudeUsageVersion,
  type SubscriptionCoreClaudeUsageReading,
  type SubscriptionCoreClaudeUsageRefresh,
} from "./subscription-core-claude-usage";
import { claudeBinding, ORGANIZATION_PREFIX, UUID } from "./subscription-core-claude-admission";
const WORKSPACE_PREFIX = "workspace-claude-subscription";
/** The legacy refresh throttle: one live usage read per connection per 30 seconds. */
export const SUBSCRIPTION_CORE_CLAUDE_USAGE_REFRESH_INTERVAL_MS = 30_000;

/** A Claude connection one usage route may read, with the legacy authority scope it maps to. */
export type SubscriptionCoreClaudeUsageTarget = {
  connectionId: string;
  /**
   * `workspace` and `organization`: a shared connection of the workspace's
   * pool by its source; `user`: the caller's own personal connection.
   */
  scope: "workspace" | "organization" | "user";
  row: SubscriptionCoreConnectionRow;
};

/**
 * The Claude connection a workspace usage route names (a canonical id or a
 * cutover alias), when the caller may see it here: a shared connection of
 * the workspace's effective pool, or the caller's own personal connection
 * in their own Personal workspace (the owner-only reader). Null otherwise.
 * The row carries its row version (shared reads select it; a personal row
 * gets it from the owner-only version reader, and is not returned without
 * one).
 */
export async function readSubscriptionCoreClaudeWorkspaceUsageTarget(
  db: Database,
  input: { accountId: string; workspaceId: string; subjectId: string; accountIdParam: string },
): Promise<SubscriptionCoreClaudeUsageTarget | null> {
  // Every connection id and alias is a UUID; anything else names nothing.
  if (!UUID.test(input.accountIdParam)) return null;
  const binding = claudeBinding();
  const connectionId = await subscriptionCoreOperations(
    binding,
  ).resolveSubscriptionCoreConnectionId(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    connectionId: input.accountIdParam,
  });
  const ownPersonalWorkspace =
    (await namedSubjectPersonalWorkspaceId(db, {
      accountId: input.accountId,
      subjectId: input.subjectId,
    })) === input.workspaceId;
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const pool = await readSubscriptionCoreWorkspacePool(tx, binding, input);
      const shared =
        connectionId === null
          ? undefined
          : pool.connections.find((entry) => entry.row.id === connectionId);
      if (shared) return { connectionId: shared.row.id, scope: shared.source, row: shared.row };
      if (!ownPersonalWorkspace || pool.source.workspaceKind !== "personal") return null;
      // A personal connection and its aliases are invisible to the generic
      // resolver: the owner-only routine resolves them (exact owner
      // membership, in the owner's own Personal workspace).
      await setSubjectRlsContext(tx, input.subjectId);
      const [resolved] = await rawRows<{ resolved: { id?: unknown } | null }>(
        tx,
        sql`select opengeni_private.manage_subscription_core_personal(
          ${subscriptionCoreProviderId(binding)}, ${input.accountId}::uuid,
          ${input.workspaceId}::uuid, ${input.subjectId}, ${input.accountIdParam}::uuid,
          'resolve', null, null, null) as resolved`,
      );
      const personalId = resolved?.resolved?.id;
      if (typeof personalId !== "string") return null;
      const personal = await listSubscriptionCorePersonalConnectionRowsInTransaction(
        tx,
        binding,
        input,
      );
      const row = personal.find((candidate) => candidate.id === personalId);
      if (!row) return null;
      const version = (
        await readSubscriptionCorePersonalConnectionVersionsInTransaction(tx, binding, input)
      ).get(row.id);
      return version === undefined
        ? null
        : { connectionId: row.id, scope: "user" as const, row: { ...row, version } };
    },
  );
}

/**
 * The organization's own Claude connection an organization usage route
 * names, for an organization administrator (null for anyone else, and for
 * a connection outside the organization pool).
 */
export async function readSubscriptionCoreClaudeOrganizationUsageRow(
  db: Database,
  input: { organizationId: string; subjectId: string; accountIdParam: string },
): Promise<SubscriptionCoreConnectionRow | null> {
  if (!UUID.test(input.accountIdParam)) return null;
  const binding = claudeBinding();
  const pool = await readSubscriptionCoreOrganizationPool(db, binding, input);
  if (!pool) return null;
  // The canonical id, or a legacy id the drained migration kept as an alias,
  // under the administrator's organization scope.
  const connectionId = await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (tx) => {
      await setSubjectRlsContext(tx, input.subjectId);
      return await resolveSubscriptionConnectionId(tx, {
        accountId: input.organizationId,
        provider: SUBSCRIPTION_CORE_CLAUDE_PROVIDER,
        connectionId: input.accountIdParam,
      });
    },
  );
  return pool.rows.find((row) => row.id === connectionId) ?? null;
}

/**
 * Every Claude product model the workspace's catalog lists now (the
 * organization's Claude models and the workspace's own), passed to the
 * usage decoder so a model-family window cools each listed model.
 */
export async function listSubscriptionCoreClaudeCatalogModelIds(
  db: Database,
  input: { accountId: string; workspaceId: string },
): Promise<string[]> {
  const [organizationModels, workspaceModels] = await Promise.all([
    withRlsContext(
      db,
      input,
      async (tx) =>
        await rawRows<{ upstream_model_id: string }>(
          tx,
          sql`select model.upstream_model_id from organization_model_provider_custom_models model
            where model.account_id = ${input.accountId}::uuid
              and model.provider_kind = 'claude_subscription' and model.retired_at is null`,
        ),
    ),
    listWorkspaceProviderCustomModelsByKind(db, {
      ...input,
      providerKinds: ["claude_subscription"],
    }),
  ]);
  return [
    ...new Set([
      ...organizationModels.map((model) => `${ORGANIZATION_PREFIX}/${model.upstream_model_id}`),
      ...workspaceModels.claude_subscription.map(
        (model) => `${WORKSPACE_PREFIX}/${model.upstreamModelId}`,
      ),
    ]),
  ].sort();
}

type RefreshAttempt = { at: number; refresh: SubscriptionCoreClaudeUsageRefresh };
const MAX_REMEMBERED_ATTEMPTS = 1024;
/**
 * The last live read per organization, workspace (none on the organization
 * route), connection and row version in this process: the legacy throttle
 * also holds back a read that failed (the core stores readings, not failed
 * attempts). Per replica: another API replica may read once more within the
 * interval. A reconnect moves the row version, so a remembered outcome
 * never outlives the credential it read.
 */
const lastAttempts = new Map<string, RefreshAttempt>();

function rememberAttempt(key: string, attempt: RefreshAttempt): void {
  lastAttempts.delete(key);
  lastAttempts.set(key, attempt);
  while (lastAttempts.size > MAX_REMEMBERED_ATTEMPTS) {
    const oldest = lastAttempts.keys().next().value;
    if (oldest === undefined) break;
    lastAttempts.delete(oldest);
  }
}

/** Forget remembered attempts (tests). */
export function resetSubscriptionCoreClaudeUsageThrottle(): void {
  lastAttempts.clear();
}

/**
 * The stored projection of a connection a refresh could not read (C2a's
 * rule): `unavailable` with no check time, never `available` for a read that
 * did not happen, unless the connection itself needs a new sign-in or lacks
 * the usage scope.
 */
function unreadableClaudeUsage(
  row: SubscriptionCoreConnectionRow,
  now: number,
): ClaudeSubscriptionUsage {
  const stored = projectSubscriptionCoreClaudeUsage(row, undefined, { now });
  return stored.refreshStatus === "reconnect" || stored.refreshStatus === "scope_required"
    ? stored
    : projectSubscriptionCoreClaudeUsage(row, { status: "unavailable", checkedAt: null }, { now });
}

/**
 * A live usage refresh of one Claude connection a usage route may refresh:
 * a shared connection of the workspace's pool through the core connection
 * seam (workspace scope), or the caller's own personal connection in their
 * own Personal workspace through the owner-only seam (design 5.3, C2c).
 * Returns the connection's projected usage after the read and whether the
 * reading ended a stored exhaustion (the caller wakes the Claude core
 * waiters; a failed wake never fails the committed read).
 *
 * Throttle (legacy: one read per 30 seconds): a stored usage-endpoint
 * reading younger than the interval answers first; else this replica's
 * remembered attempt, when it is younger than the interval and newer than
 * the stored reading. A reading the core did not apply (the generation
 * fence, or a failed write) is reported `unavailable`, never `available`;
 * one a newer stored observation superseded (a turn's response headers that
 * arrived meanwhile) is a successful check of an account whose stored quota
 * is at least as current. Every check that ends `unavailable` is logged with
 * its cause (`logClaudeUsageCheckFailure`).
 * `deps.force` reads live whatever the throttle says: a limit reset claim
 * has just changed the provider's answer. `deps.afterLimitReset` says the
 * provider settled that claim (`subscriptionCoreClaudeUsageLimitsCleared`).
 */
export async function refreshSubscriptionCoreClaudeWorkspaceUsage(
  db: Database,
  settings: Settings,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    target: SubscriptionCoreClaudeUsageTarget;
  },
  deps: Pick<SubscriptionCoreConnectionProbeDeps, "fetchImpl" | "requestFetch" | "resolver"> & {
    now?: () => number;
    force?: boolean;
    afterLimitReset?: boolean;
  } = {},
): Promise<{ usage: ClaudeSubscriptionUsage; recovered: boolean }> {
  const { target } = input;
  const binding = claudeBinding();
  return await refreshClaudeUsage({
    key: [input.accountId, input.workspaceId, target.connectionId],
    log: { route: "workspace", accountId: input.accountId, connectionId: target.connectionId },
    row: target.row,
    now: deps.now ?? Date.now,
    force: deps.force === true,
    probe: async () => {
      const modelIds = await listSubscriptionCoreClaudeCatalogModelIds(db, input);
      if (target.scope === "user")
        return await subscriptionCoreAdministeredConnections(
          binding,
        ).probeSubscriptionCoreAdministeredConnectionUsage(
          db,
          settings,
          {
            kind: "personal_owner",
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: input.subjectId,
          },
          target.connectionId,
          {
            ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
            ...(deps.afterLimitReset ? { afterLimitReset: true } : {}),
            modelIds,
          },
        );
      return await subscriptionCoreOperationConnections(
        binding,
      ).probeSubscriptionCoreConnectionUsage(
        db,
        settings,
        {
          kind: "workspace",
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId,
        },
        target.connectionId,
        {
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          ...(deps.requestFetch ? { requestFetch: deps.requestFetch } : {}),
          ...(deps.resolver ? { resolver: deps.resolver } : {}),
          ...(deps.afterLimitReset ? { afterLimitReset: true } : {}),
          modelIds,
        },
      );
    },
    readBack: async () =>
      (
        await readSubscriptionCoreClaudeWorkspaceUsageTarget(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId,
          accountIdParam: target.connectionId,
        })
      )?.row ?? null,
  });
}

/**
 * A live usage refresh of one organization-pool Claude connection on the
 * organization route, for an organization administrator, through the
 * administrator seam (design 5.3, C2c). The same throttle, projection and
 * wake rule as the workspace path. The decoder knows the organization's
 * Claude models (the organization route has no workspace catalog; a
 * workspace's own models get their cooldowns from that workspace's reads,
 * and a stored cooldown is never shortened by a later reading). When the
 * administrator's model list cannot be read, nothing is read live.
 * `deps.force` reads live whatever the throttle says.
 */
export async function refreshSubscriptionCoreClaudeOrganizationUsage(
  db: Database,
  settings: Settings,
  input: { organizationId: string; subjectId: string; row: SubscriptionCoreConnectionRow },
  deps: {
    fetchImpl?: SubscriptionCoreConnectionProbeDeps["fetchImpl"];
    now?: () => number;
    force?: boolean;
    afterLimitReset?: boolean;
  } = {},
): Promise<{ usage: ClaudeSubscriptionUsage; recovered: boolean }> {
  return await refreshClaudeUsage({
    key: [input.organizationId, "organization", input.row.id],
    log: { route: "organization", accountId: input.organizationId, connectionId: input.row.id },
    row: input.row,
    now: deps.now ?? Date.now,
    force: deps.force === true,
    probe: async () => {
      const models = await listOrganizationModelProviderCustomModels(db, {
        organizationId: input.organizationId,
        actorSubjectId: input.subjectId,
        providerKind: "claude_subscription",
      }).catch(() => null);
      if (!models) return { kind: "not_visible" };
      return await subscriptionCoreAdministeredConnections(
        claudeBinding(),
      ).probeSubscriptionCoreAdministeredConnectionUsage(
        db,
        settings,
        {
          kind: "organization_administrator",
          accountId: input.organizationId,
          subjectId: input.subjectId,
        },
        input.row.id,
        {
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          ...(deps.afterLimitReset ? { afterLimitReset: true } : {}),
          modelIds: [
            ...new Set(models.map((model) => `${ORGANIZATION_PREFIX}/${model.upstreamModelId}`)),
          ].sort(),
        },
      );
    },
    readBack: async () =>
      await readSubscriptionCoreClaudeOrganizationUsageRow(db, {
        organizationId: input.organizationId,
        subjectId: input.subjectId,
        accountIdParam: input.row.id,
      }),
  });
}

/** Where a live check ran, for its failure log. */
type ClaudeUsageCheckContext = {
  route: "organization" | "workspace";
  accountId: string;
  connectionId: string;
};

/**
 * One operator log line for a live usage check that ended `unavailable`:
 * the probe's outcome, Claude's HTTP status or the transport error's kind,
 * or why a reading was not stored. Never a token, header, message or body.
 */
function logClaudeUsageCheckFailure(
  context: ClaudeUsageCheckContext,
  probe: SubscriptionCoreUsageProbe,
  durationMs: number,
): void {
  const reading =
    probe.kind === "read" ? (probe.response as SubscriptionCoreClaudeUsageReading | null) : null;
  const failure = reading?.failure;
  const cause =
    probe.kind === "token_error" || probe.kind === "fetch_error"
      ? { reason: probe.kind, error: subscriptionCoreClaudeUsageErrorKind(probe.error) }
      : probe.kind !== "read"
        ? { reason: probe.kind }
        : failure?.kind === "http_status"
          ? { reason: "http_status", httpStatus: failure.status }
          : failure?.kind === "fetch_error"
            ? { reason: "fetch_error", error: failure.error }
            : failure?.kind === "no_reading"
              ? { reason: "no_reading" }
              : {
                  reason: "not_applied",
                  notApplied: probe.notApplied ?? "unknown",
                  ...(probe.writeError !== undefined
                    ? { error: subscriptionCoreClaudeUsageErrorKind(probe.writeError) }
                    : {}),
                };
  console.warn("[claude-usage] live usage check failed", {
    ...context,
    ...cause,
    durationMs: Math.round(durationMs),
  });
}

/** The throttled live read, its projection and the committed read-back, for either route. */
async function refreshClaudeUsage(plan: {
  /** The throttle key's scope: organization, workspace (or the organization route) and connection. */
  key: readonly string[];
  log: ClaudeUsageCheckContext;
  row: SubscriptionCoreConnectionRow;
  now: () => number;
  /** Read live even within the throttle interval. */
  force: boolean;
  probe: () => Promise<SubscriptionCoreUsageProbe>;
  /** The connection as the caller sees it after the read (null: no longer visible). */
  readBack: () => Promise<SubscriptionCoreConnectionRow | null>;
}): Promise<{ usage: ClaudeSubscriptionUsage; recovered: boolean }> {
  const { now } = plan;
  const stored = projectSubscriptionCoreClaudeUsage(plan.row, undefined, { now: now() });
  const key = [...plan.key, subscriptionCoreClaudeUsageVersion(plan.row)].join(":");
  // The connection needs a new sign-in: no read until it reconnects.
  if (stored.refreshStatus === "reconnect") return { usage: stored, recovered: false };
  const storedAt =
    stored.refreshStatus === "available" && stored.refreshCheckedAt !== null
      ? Date.parse(stored.refreshCheckedAt)
      : null;
  if (
    !plan.force &&
    storedAt !== null &&
    now() - storedAt < SUBSCRIPTION_CORE_CLAUDE_USAGE_REFRESH_INTERVAL_MS
  )
    return { usage: stored, recovered: false };
  const last = lastAttempts.get(key);
  if (
    !plan.force &&
    last &&
    now() - last.at < SUBSCRIPTION_CORE_CLAUDE_USAGE_REFRESH_INTERVAL_MS &&
    (storedAt === null || last.at > storedAt)
  )
    return {
      usage: projectSubscriptionCoreClaudeUsage(plan.row, last.refresh, { now: now() }),
      recovered: false,
    };
  const startedAt = performance.now();
  const probe = await plan.probe();
  // A seam that refuses (not visible here: another scope, maintenance, a
  // revoked authority, personal connections switched off) or cannot read
  // reads nothing: the stored projection, `unavailable` with no check time
  // unless the row itself needs a new sign-in or the usage scope. Nothing
  // was sent, so the refusal is not remembered and never outlives its cause.
  if (probe.kind === "not_visible" || probe.kind === "unsupported") {
    const usage = unreadableClaudeUsage(plan.row, now());
    if (usage.refreshStatus === "unavailable")
      logClaudeUsageCheckFailure(plan.log, probe, performance.now() - startedAt);
    return { usage, recovered: false };
  }
  const checkedAt = new Date(now()).toISOString();
  const reading =
    probe.kind === "read" ? (probe.response as SubscriptionCoreClaudeUsageReading) : null;
  const refresh: SubscriptionCoreClaudeUsageRefresh =
    reading !== null && probe.kind === "read"
      ? {
          // An available reading the core did not record is not reported as
          // read, unless the stored quota already holds a newer observation.
          status:
            reading.status === "available" && !probe.applied && probe.notApplied !== "superseded"
              ? "unavailable"
              : reading.status,
          checkedAt: reading.checkedAt,
        }
      : probe.kind === "relogin"
        ? { status: "reconnect", checkedAt }
        : // A credential or transport failure: a remembered failed attempt.
          { status: "unavailable", checkedAt };
  if (refresh.status === "unavailable")
    logClaudeUsageCheckFailure(plan.log, probe, performance.now() - startedAt);
  rememberAttempt(key, { at: now(), refresh });
  // The reading (or a relogin the refresh seam recorded) is read back as
  // committed. When the read-back fails (or the connection is no longer
  // visible), the row read before is answered, never as a fresh
  // `available` reading.
  const after = await plan.readBack().catch(() => null);
  return {
    usage: after
      ? projectSubscriptionCoreClaudeUsage(after, refresh, { now: now() })
      : projectSubscriptionCoreClaudeUsage(
          plan.row,
          refresh.status === "available" ? { status: "unavailable", checkedAt } : refresh,
          { now: now() },
        ),
    recovered: probe.kind === "read" && probe.recovered,
  };
}
