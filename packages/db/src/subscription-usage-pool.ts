import { sql } from "drizzle-orm";
import { buildSubscriptionUsagePool } from "@opengeni/subscriptions";
import { claudeUsageCreditsState, type SubscriptionUsagePool } from "@opengeni/contracts";
import { rawRows, setSubjectRlsContext, withRlsContext, type Database } from "./database";
import { subscriptionCoreProvider } from "./subscription-core-providers";
import {
  readSubscriptionCoreOrganizationPool,
  readSubscriptionCoreWorkspaceView,
  type SubscriptionCoreConnectionRow,
} from "./subscription-core/administration";
import { resolveSubscriptionAdministration } from "./subscription-core/account-administrator";
import { projectSubscriptionCoreAccountUsage } from "./subscription-core/account-usage-presentation";
import { decodeSubscriptionQuota } from "./subscription-core/quota-codec";
import { subscriptionCoreClaudeUsageDetails } from "./subscription-core-claude-usage";

type Provider = SubscriptionUsagePool["provider"];
type Window = "five_hour" | "weekly";
type Reading = {
  connectionId: string;
  window: string;
  usedPercent: number | null;
  resetsAt: number | null;
  observedAt: number;
};
type Call = { connectionId: string; at: number; units: number; count?: number };

/** Provider wire ids are normalized only at the presentation boundary. */
function windowId(provider: Provider, id: string): Window | null {
  if ((provider === "codex" && id === "primary") || id === "five_hour") return "five_hour";
  if ((provider === "codex" && id === "secondary") || id === "seven_day" || id === "weekly")
    return "weekly";
  return null;
}
function epoch(value: string | null): number | null {
  return value === null ? null : new Date(value).getTime();
}
function iso(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}
type PoolAccountRow = Pick<
  SubscriptionCoreConnectionRow,
  | "id"
  | "label"
  | "account_email"
  | "provider_account_id"
  | "quota"
  | "quota_revision"
  | "quota_observed_refresh_generation"
  | "quota_updated_at"
>;
function accountLabel(row: PoolAccountRow): string {
  return row.label ?? row.account_email ?? row.provider_account_id ?? "Account";
}

/** Each pooled Claude account's usage-credits state, from its stored usage reading. */
export function subscriptionPoolUsageCredits(
  rows: readonly PoolAccountRow[],
): NonNullable<SubscriptionUsagePool["usageCredits"]> {
  return rows.map((row) => ({
    id: row.id,
    label: accountLabel(row),
    state: claudeUsageCreditsState(
      subscriptionCoreClaudeUsageDetails(decodeSubscriptionQuota(row)).extraUsage,
    ),
  }));
}

/**
 * Windows the provider refuses until a later time, as the account list shows
 * "Limit reached": an exhausted window, or the account's usage-limit deadline
 * matched to the window that resets then (otherwise by its distance, among
 * the windows the account has).
 */
export function blockedSubscriptionWindows(
  provider: Provider,
  usage: ReturnType<typeof projectSubscriptionCoreAccountUsage>,
  now: number,
  absent: readonly Window[] = [],
): Partial<Record<Window, number | null>> {
  const blocked: Partial<Record<Window, number | null>> = {};
  if (!usage) return blocked;
  const block = (id: Window, until: number) => {
    if (until > now && blocked[id] !== null) blocked[id] = Math.max(blocked[id] ?? 0, until);
  };
  const windows = usage.windows.flatMap((window) => {
    const id = windowId(provider, window.id);
    const resetsAt = epoch(window.resetsAt);
    return id === null ? [] : [{ id, resetsAt, status: window.status }];
  });
  for (const window of windows) {
    if (window.status === "exhausted") {
      if (window.resetsAt === null) blocked[window.id] = null;
      else block(window.id, window.resetsAt);
    }
  }
  const until = epoch(usage.exhaustedUntil);
  if (until !== null && until > now) {
    const matched = windows.find(
      (window) => window.resetsAt !== null && Math.abs(window.resetsAt - until) <= 15 * 60_000,
    );
    const guessed = until - now > 5 * 3_600_000 ? "weekly" : "five_hour";
    const other = guessed === "weekly" ? "five_hour" : "weekly";
    block(
      matched?.id ?? (absent.includes(guessed) && !absent.includes(other) ? other : guessed),
      until,
    );
  }
  return blocked;
}

/**
 * Windows the account does not have: a usage-endpoint snapshot of a provider
 * whose usage readings are complete reports every window that limits the
 * account and replaces the stored windows, so a window it omits does not
 * exist for that plan (a weekly-only plan has no five-hour window). Any other
 * snapshot (a refusal, response headers, an incomplete provider) can omit a
 * running window, so nothing is absent.
 */
export function absentSubscriptionWindows(
  provider: Provider,
  usage: ReturnType<typeof projectSubscriptionCoreAccountUsage>,
  usageReadingsComplete: boolean,
): Window[] {
  if (!usage || !usageReadingsComplete || usage.source !== "usage_endpoint") return [];
  const reported = new Set(usage.windows.map((window) => windowId(provider, window.id)));
  return (["five_hour", "weekly"] as const).filter((id) => !reported.has(id));
}

/** Relative estimates, not promised provider allowances; observations supersede these. */
export function subscriptionPlanWeight(provider: Provider, plan: string | null): number {
  const tier = plan?.toLowerCase().replaceAll(/[^a-z0-9]/g, "") ?? "";
  if (provider === "codex") return tier === "pro" || tier === "chatgptpro" ? 10 : 1;
  if (provider === "claude") {
    if (tier.includes("max") && tier.includes("20")) return 20;
    if (tier.includes("max") && tier.includes("5")) return 5;
    if (tier.includes("max")) return 5;
  }
  return 1;
}

export async function readSubscriptionUsagePool(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string | null;
    subjectId: string;
    provider: Provider;
    now?: number;
  },
): Promise<SubscriptionUsagePool> {
  const provider = subscriptionCoreProvider(input.provider);
  const now = input.now ?? Date.now();
  // Before the transaction: it must not wait for a second connection.
  const administration =
    input.workspaceId === null ? await resolveSubscriptionAdministration(input) : undefined;
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      await setSubjectRlsContext(tx, input.subjectId);
      let rows: SubscriptionCoreConnectionRow[];
      if (input.workspaceId === null) {
        const pool = await readSubscriptionCoreOrganizationPool(tx, provider, {
          organizationId: input.accountId,
          subjectId: input.subjectId,
          administration,
        });
        if (!pool) throw new Error("Organization subscription pool is not visible");
        rows = pool.rows;
      } else {
        const { pool, personal } = await readSubscriptionCoreWorkspaceView(tx, provider, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          viewerSubjectId: input.subjectId,
          includeAllAvailableConnections: true,
        });
        rows = [
          ...new Map(
            [...pool.connections.map(({ row }) => row), ...personal].map((row) => [row.id, row]),
          ).values(),
        ];
      }
      // Only accounts that can serve work hold included usage: a disabled or
      // disconnected account is left out, as it is for routing.
      rows = rows.filter((row) => row.status === "active" && row.allocator_enabled);
      // Workspace scope selects accounts, never a fraction of their usage: a shared
      // account's history and forecast include activity from every workspace.
      const ids = rows.map((row) => row.id);
      const [data] =
        ids.length === 0
          ? []
          : await rawRows<{
              history: { readings: Reading[]; calls: Call[]; start?: number | null };
            }>(
              tx,
              sql`select opengeni_private.read_subscription_usage_history(${input.accountId}::uuid,
        ${input.workspaceId}::uuid, ${input.subjectId}, ${input.provider},
        ARRAY[${sql.join(
          ids.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}]) as history`,
            );
      const readings = (data?.history.readings ?? []).flatMap((reading) => {
        const id = windowId(input.provider, reading.window);
        return id === null ? [] : [{ ...reading, window: id }];
      });
      const calls = data?.history.calls ?? [];
      const result = buildSubscriptionUsagePool({
        provider: input.provider,
        now,
        accounts: rows.map((row) => {
          const usage = projectSubscriptionCoreAccountUsage(row);
          const history = readings.filter((reading) => reading.connectionId === row.id);
          const absentWindows = absentSubscriptionWindows(
            input.provider,
            usage,
            provider.adapter.usageReadingsComplete === true,
          );
          return {
            id: row.id,
            label: accountLabel(row),
            plan: row.plan_type,
            planWeight: subscriptionPlanWeight(input.provider, row.plan_type),
            blocked: blockedSubscriptionWindows(input.provider, usage, now, absentWindows),
            absentWindows,
            // The stored snapshot and the retained readings compete by time:
            // the newest observation of each window is its current value.
            windows: [
              ...(usage?.windows ?? []).flatMap((window) => {
                const id = windowId(input.provider, window.id);
                return id === null
                  ? []
                  : [
                      {
                        id,
                        usedPercent: window.usedPercent,
                        resetsAt: epoch(window.resetsAt),
                        observedAt: epoch(usage?.observedAt ?? null),
                      },
                    ];
              }),
              ...history.map((reading) => ({
                id: reading.window,
                usedPercent: reading.usedPercent,
                resetsAt: reading.resetsAt,
                observedAt: reading.observedAt,
              })),
            ],
          };
        }),
        readings: readings.flatMap((reading) =>
          reading.usedPercent === null ? [] : [{ ...reading, usedPercent: reading.usedPercent }],
        ),
        calls,
        // The read returns each call total at its last call, so it reports
        // when the retained history starts.
        historyStart:
          data?.history.start !== undefined
            ? data.history.start
            : readings.length || calls.length
              ? readings.reduce(
                  (at, r) => Math.min(at, r.observedAt),
                  calls.reduce((at, c) => Math.min(at, c.at), now),
                )
              : null,
      });
      return {
        ...result,
        provider: input.provider,
        observedAt: iso(result.observedAt),
        ...(input.provider === "claude"
          ? { usageCredits: subscriptionPoolUsageCredits(rows) }
          : {}),
        windows: result.windows.map((window) => ({
          ...window,
          accounts: window.accounts.map((account) => ({
            ...account,
            resetsAt: iso(account.resetsAt),
            observedAt: iso(account.observedAt),
          })),
          forecast: {
            ...window.forecast,
            runsOutAt: iso(window.forecast.runsOutAt),
            nextResetAt: iso(window.forecast.nextResetAt),
          },
        })),
      };
    },
  );
}

export async function subscriptionUsageHistoryPruneDue(db: Database): Promise<boolean> {
  const [row] = await rawRows<{ due: boolean }>(
    db,
    sql`select opengeni_private.subscription_usage_history_prune_due() as due`,
  );
  return row?.due === true;
}
export async function pruneSubscriptionUsageHistory(db: Database): Promise<number> {
  const [row] = await rawRows<{ count: number }>(
    db,
    sql`select opengeni_private.prune_subscription_usage_history() as count`,
  );
  return row?.count ?? 0;
}
