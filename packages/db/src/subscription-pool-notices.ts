import {
  decideSubscriptionPoolNotice,
  subscriptionPoolMayRunOutSoon,
  subscriptionPoolNoticeChanged,
  type SubscriptionPoolNoticeTold,
} from "@opengeni/subscriptions";
import type { SubscriptionUsagePool } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { rawRows, withDatabaseStatementTimeout, type Database } from "./database";
import { readSubscriptionUsagePool, subscriptionPlanWeight } from "./subscription-usage-pool";

/** A pool some workspace used in the last day, or that has an open notice. */
type SweptPool = {
  accountId: string;
  provider: "claude" | "codex";
  poolKey: string;
  /** A workspace whose Models page shows this pool, and its owner when it is Personal. */
  workspaceId: string;
  subjectId: string | null;
  open: SubscriptionPoolNoticeTold | null;
  /** Empty when no workspace has exactly these accounts any more. */
  connections: Array<{
    id: string;
    active: boolean;
    plan: string | null;
    usedPercent: number | null;
    resetsAt: number | null;
    recent: Array<{ hours: number; points: number }>;
  }>;
};

const SWEEP_TIMEOUT_MS = 30_000;
/** Reads a shared workspace's pool as nobody in particular: it has no personal accounts. */
const SWEEP_SUBJECT = "system:subscription-pool-notices";
const SERVICE = { claude: "Claude", codex: "ChatGPT" } as const;

/**
 * Whether this role may run both routines. False while their runtime EXECUTE is
 * withheld (DEFERRED_RUNTIME_PRIVATE_ROUTINES) or before they exist.
 */
export async function subscriptionPoolNoticesAvailable(db: Database): Promise<boolean> {
  const [grant] = await rawRows<{ granted: boolean | null }>(
    db,
    sql`select has_function_privilege(to_regprocedure(
        'opengeni_private.claim_subscription_pool_notice_sweep_v1(integer)')::oid, 'EXECUTE')
      and has_function_privilege(to_regprocedure(
        'opengeni_private.sync_subscription_pool_notice_v1(uuid,text,text,uuid,uuid[],text,timestamptz,timestamptz,text,text,text,jsonb)')::oid, 'EXECUTE')
      as granted`,
  );
  return grant?.granted === true;
}

/** "Tue 5 May, 14:30 UTC": notices carry no time zone of their reader. */
function noticeTime(at: number): string {
  const [weekday, day, month] = new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
  })
    .formatToParts(at)
    .filter((part) => part.type !== "literal")
    .map((part) => part.value);
  return `${weekday} ${day} ${month}, ${new Date(at).toISOString().slice(11, 16)} UTC`;
}
/** A forecast is no better than ten minutes. */
const roundedTime = (at: number) => noticeTime(Math.round(at / 600_000) * 600_000);

/** What the notice says: which accounts, when they run out, when they return, what to do. */
export function subscriptionPoolNoticeText(input: {
  provider: "claude" | "codex";
  accounts: readonly string[];
  notice: SubscriptionPoolNoticeTold;
}): {
  title: string;
  subtitle: string;
  body: string;
  facts: Array<{ label: string; value: string }>;
} {
  const { accounts, notice } = input;
  const service = SERVICE[input.provider];
  const one = accounts.length === 1;
  const these = one ? `this ${service} account` : `these ${accounts.length} ${service} accounts`;
  const names = `${one ? "" : `${accounts.length} accounts: `}${accounts.join(", ")}`;
  const returns = notice.returnsAt === null ? null : noticeTime(notice.returnsAt);
  const back =
    returns === null
      ? "The provider has not said when capacity returns."
      : `Capacity next returns ${returns}.`;
  const returnFact = { label: "Capacity returns", value: returns ?? "Unknown" };
  if (notice.state === "dry") {
    return {
      title: `${service} has run out`,
      subtitle: names.slice(0, 120),
      body: `The weekly allowance of ${these} is used up. ${back} To keep working until then, add an account or move work to another model.`,
      facts: [returnFact],
    };
  }
  const runsOut = roundedTime(notice.runsOutAt);
  return {
    title: `${service} is on course to run out`,
    subtitle: names.slice(0, 120),
    body: `At the current pace, the weekly allowance of ${these} is used up at about ${runsOut}. ${back} To avoid a stop, add an account, move work to another model, or run less.`,
    facts: [{ label: "Runs out about", value: runsOut }, returnFact],
  };
}

function epochPool(pool: SubscriptionUsagePool) {
  const epoch = (value: string | null) => (value === null ? null : Date.parse(value));
  return {
    windows: pool.windows.map((window) => ({
      ...window,
      accounts: window.accounts.map((account) => ({
        ...account,
        resetsAt: epoch(account.resetsAt),
      })),
      forecast: {
        ...window.forecast,
        runsOutAt: epoch(window.forecast.runsOutAt),
        nextResetAt: epoch(window.forecast.nextResetAt),
        utilizationPercent: window.forecast.utilizationPercent ?? null,
      },
    })),
  };
}

async function syncNotice(
  db: Database,
  pool: SweptPool,
  notice: SubscriptionPoolNoticeTold | null,
  accounts: readonly string[],
): Promise<number> {
  const at = (value: number | null | undefined) =>
    value === null || value === undefined ? null : new Date(value).toISOString();
  const text = notice && subscriptionPoolNoticeText({ provider: pool.provider, accounts, notice });
  const ids = sql.join(
    pool.connections.map(({ id }) => sql`${id}::uuid`),
    sql`, `,
  );
  const [row] = await rawRows<{ opened: number }>(
    db,
    sql`select opengeni_private.sync_subscription_pool_notice_v1(${pool.accountId}::uuid,
      ${pool.provider}, ${pool.poolKey}, ${pool.workspaceId}::uuid, ARRAY[${ids}]::uuid[],
      ${notice?.state ?? "clear"}, ${at(notice?.runsOutAt)}::timestamptz,
      ${at(notice?.returnsAt)}::timestamptz, ${text?.title ?? null}, ${text?.subtitle ?? null},
      ${text?.body ?? null}, ${JSON.stringify(text?.facts ?? [])}::text::jsonb) as opened`,
  );
  return row?.opened ?? 0;
}

/**
 * Tell people about the pools that are on course to run out, update what was told and
 * close what no longer holds. At most one process does it per period. The forecast is
 * the one the Models page shows, read the same way; it takes two weeks of readings, so
 * pools that a few readings already rule out are not read.
 */
export async function sweepSubscriptionPoolNotices(
  db: Database,
  input: {
    periodSeconds: number;
    providers: readonly ("claude" | "codex")[];
    now?: () => number;
    onError?: (error: unknown, accountId: string) => void;
  },
): Promise<{ pools: number; forecasts: number; opened: number }> {
  const [claim] = await withDatabaseStatementTimeout(db, SWEEP_TIMEOUT_MS, (bounded) =>
    rawRows<{ pools: SweptPool[] | null }>(
      bounded,
      sql`select opengeni_private.claim_subscription_pool_notice_sweep_v1(
        ${input.periodSeconds}::integer) as pools`,
    ),
  );
  const pools = claim?.pools ?? [];
  const result = { pools: pools.length, forecasts: 0, opened: 0 };
  for (const pool of pools) {
    try {
      const now = (input.now ?? Date.now)();
      if (pool.connections.length === 0 || !input.providers.includes(pool.provider)) {
        if (pool.open) await syncNotice(db, pool, null, []);
        continue;
      }
      // Capacity returned as told: that notice is over, and running out again is a new one.
      if (pool.open && pool.open.returnsAt !== null && pool.open.returnsAt <= now) {
        await syncNotice(db, pool, null, []);
        pool.open = null;
      }
      const active = pool.connections.filter((connection) => connection.active);
      // Still used up, as told: nothing changes until an account's week ends.
      const stillDry =
        pool.open?.state === "dry" &&
        active.length > 0 &&
        active.every(
          ({ usedPercent, resetsAt }) => (usedPercent ?? 0) >= 100 && (resetsAt ?? 0) > now,
        );
      if (stillDry) continue;
      const mayRunOut = subscriptionPoolMayRunOutSoon(
        active.map((connection) => ({
          ...connection,
          planWeight: subscriptionPlanWeight(pool.provider, connection.plan),
        })),
        now,
      );
      if (!mayRunOut && !pool.open) continue;
      result.forecasts++;
      const usage = await readSubscriptionUsagePool(db, {
        accountId: pool.accountId,
        workspaceId: pool.workspaceId,
        subjectId: pool.subjectId ?? SWEEP_SUBJECT,
        provider: pool.provider,
        now,
      });
      const decision = decideSubscriptionPoolNotice(epochPool(usage), now, pool.open !== null);
      if (decision.kind === "unchanged") continue;
      if (decision.kind === "clear") {
        if (pool.open) await syncNotice(db, pool, null, []);
        continue;
      }
      const notice = {
        state: decision.kind,
        runsOutAt: decision.runsOutAt,
        returnsAt: decision.returnsAt,
      };
      if (pool.open && !subscriptionPoolNoticeChanged(pool.open, notice, now)) continue;
      const accounts = usage.windows.find((window) => window.id === "weekly")?.accounts ?? [];
      result.opened += await syncNotice(
        db,
        pool,
        notice,
        accounts.map((account) => account.label),
      );
    } catch (error) {
      input.onError?.(error, pool.accountId);
    }
  }
  return result;
}
