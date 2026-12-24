import {
  decideSubscriptionPoolNotice,
  planSubscriptionShortages,
  subscriptionPoolMayRunOutSoon,
  type SubscriptionShortagePool,
  type SubscriptionShortagePools,
  type SubscriptionShortageTold,
} from "@opengeni/subscriptions";
import type { SubscriptionUsagePool } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { rawRows, withDatabaseStatementTimeout, type Database } from "./database";
import { readSubscriptionUsagePool, subscriptionPlanWeight } from "./subscription-usage-pool";

type Provider = "claude" | "codex";
type Workspace = { id: string; name: string };
/** A set of accounts some workspace used in the last day, or that a shortage names. */
type SweptPool = {
  accountId: string;
  provider: Provider;
  poolKey: string;
  /** A workspace whose Models page shows this pool, and its owner when it is Personal. */
  workspaceId: string;
  subjectId: string | null;
  /** Every workspace with exactly these accounts. */
  workspaces: Workspace[];
  /** Who is told, by their Personal workspace, and which of the workspaces they are in. */
  recipients: Array<{ workspaceId: string; sees: string[] }>;
  connections: Array<{
    id: string;
    label: string;
    active: boolean;
    plan: string | null;
    usedPercent: number | null;
    resetsAt: number | null;
    recent: Array<{ hours: number; points: number }>;
  }>;
};
/** What one person, by their Personal workspace, was told. */
type SweptShortage = {
  accountId: string;
  provider: Provider;
  poolKey: string;
  workspaceId: string;
  shortage: Omit<SubscriptionShortageTold, "key">;
};
/** An organization whose accounts couldn't be read in time. */
type SweptTooSlow = { accountId: string; timedOut: true };
type Swept = SweptPool | SweptShortage | SweptTooSlow;

/** For one call, which takes some of the organizations. */
const SWEEP_TIMEOUT_MS = 30_000;
const WEEK_MS = 7 * 24 * 3_600_000;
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

const earliest = (times: readonly (number | null)[]) => {
  const known = times.filter((time) => time !== null);
  return known.length === 0 ? null : Math.min(...known);
};

/** When capacity returns: where it has run out already, if it has anywhere. */
function capacityReturnsAt(pools: readonly SubscriptionShortagePool[]): number | null {
  const dry = pools.filter((pool) => pool.state === "dry");
  return earliest((dry.length > 0 ? dry : pools).map((pool) => pool.returnsAt));
}

/** "Design, Sales and 3 more"; `total` counts the workspaces the reader isn't in too. */
function workspaceNames(names: readonly string[], total: number): string {
  // A long name is shortened, so that a few of them fit one line of a notice.
  const shown = names
    .slice(0, 3)
    .map((name) => (name.length > 40 ? `${name.slice(0, 39).trimEnd()}…` : name));
  if (shown.length === 0) return `${total}`;
  const rest = total - shown.length;
  if (rest > 0) return `${shown.join(", ")} and ${rest} more`;
  return shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}

/** What the notice says: which accounts and workspaces, when they run out and return, what to do. */
export function subscriptionPoolNoticeText(input: {
  provider: Provider;
  accounts: readonly string[];
  pools: readonly SubscriptionShortagePool[];
  /** Names of the affected workspaces the reader is in. */
  workspaces: readonly string[];
}): {
  title: string;
  subtitle: string;
  body: string;
  facts: Array<{ label: string; value: string }>;
} {
  const { accounts, pools } = input;
  const service = SERVICE[input.provider];
  const these =
    accounts.length === 1
      ? `this ${service} account`
      : `these ${accounts.length} ${service} accounts`;
  const names = accounts.join(", ");
  const subtitle = (accounts.length === 1 ? names : `${accounts.length} accounts: ${names}`).slice(
    0,
    120,
  );
  const returnsAt = capacityReturnsAt(pools);
  const returns = returnsAt === null ? null : noticeTime(returnsAt);
  const back =
    returns === null
      ? "The provider has not said when capacity returns."
      : `Capacity next returns ${returns}.`;
  const used = (some: readonly SubscriptionShortagePool[]) =>
    new Set(some.flatMap((pool) => pool.workspaceIds)).size;
  const total = used(pools);
  const dry = pools.filter((pool) => pool.state === "dry");
  const runsOutAt = earliest(
    pools.filter((pool) => pool.state === "running_out").map((pool) => pool.runsOutAt),
  );
  const runsOut = runsOutAt === null ? null : roundedTime(runsOutAt);
  const many = pools.length > 1;
  const facts = [
    ...(runsOut === null
      ? []
      : [
          {
            label: !many
              ? "Runs out about"
              : dry.length > 0
                ? "Next runs out about"
                : "First runs out about",
            value: runsOut,
          },
        ]),
    { label: "Capacity returns", value: returns ?? "Unknown" },
    { label: "Workspaces", value: workspaceNames(input.workspaces, total) },
  ];
  const wait = `${back} To keep working until then, add an account or move work to another model.`;
  if (runsOut === null) {
    return {
      title: many ? `${service} has run out in ${total} workspaces` : `${service} has run out`,
      subtitle,
      body: `The weekly allowance of ${these} is used up. ${wait}`,
      facts,
    };
  }
  if (dry.length > 0) {
    return {
      title: `${service} has run out in ${used(dry)} of ${total} workspaces`,
      subtitle,
      body: `At the current pace, the next workspace runs out at about ${runsOut}. ${wait}`,
      facts,
    };
  }
  const avoid = `${back} To avoid a stop, add an account, move work to another model, or run less.`;
  return {
    title: `${service} is on course to run out${many ? ` in ${total} workspaces` : ""}`,
    subtitle,
    body: many
      ? `These workspaces share ${accounts.length} ${service} accounts. At the current pace, the first one uses up its weekly allowance at about ${runsOut}. ${avoid}`
      : `At the current pace, the weekly allowance of ${these} is used up at about ${runsOut}. ${avoid}`,
    facts,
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

/** Write one person's notice about a shortage, or close it (`pools` null). */
async function syncShortage(
  db: Database,
  person: { accountId: string; provider: Provider; workspaceId: string },
  key: string,
  low: {
    pools: SubscriptionShortagePools;
    absorbed: readonly string[];
    swept: readonly SweptPool[];
  } | null,
): Promise<number> {
  const at = (value: number | null) => (value === null ? null : new Date(value).toISOString());
  let state: "clear" | "dry" | "running_out" = "clear";
  let runsOutAt: number | null = null;
  let returnsAt: number | null = null;
  let connectionIds: string[] = [];
  let text: ReturnType<typeof subscriptionPoolNoticeText> | null = null;
  let facts: Record<string, unknown> = {};
  if (low) {
    const pools = Object.values(low.pools);
    const seen = new Set(pools.flatMap((pool) => pool.sees));
    const used = new Set(pools.flatMap((pool) => pool.workspaceIds));
    const names = new Map(
      low.swept.flatMap(({ workspaces }) => workspaces.map(({ id, name }) => [id, name] as const)),
    );
    const accounts = new Map(
      low.swept.flatMap(({ connections }) =>
        connections
          .filter((connection) => connection.active)
          .map(({ id, label }) => [id, label] as const),
      ),
    );
    const next = [...pools].sort((left, right) => left.runsOutAt - right.runsOutAt);
    state = pools.some((pool) => pool.state === "dry") ? "dry" : "running_out";
    runsOutAt = next[0]!.runsOutAt;
    returnsAt = capacityReturnsAt(pools);
    connectionIds = [...new Set(pools.flatMap((pool) => pool.connectionIds))];
    text = subscriptionPoolNoticeText({
      provider: person.provider,
      accounts: [...accounts.values()].sort((left, right) => left.localeCompare(right)),
      pools,
      workspaces: [...used]
        .filter((id) => seen.has(id))
        .map((id) => names.get(id)!)
        .sort((left, right) => left.localeCompare(right)),
    });
    facts = {
      facts: text.facts,
      pools: low.pools,
      absorbed: low.absorbed,
      // Without a time from the provider, a week is the longest an allowance lasts.
      endsAt: at(Math.max(...pools.map((pool) => pool.returnsAt ?? Date.now() + WEEK_MS))),
      // The link opens the workspace that runs out first, if the reader is in it.
      workspaceId: next.flatMap((pool) => pool.workspaceIds).find((id) => seen.has(id)) ?? null,
    };
  }
  const ids = sql.join(
    connectionIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const [row] = await rawRows<{ opened: number }>(
    db,
    sql`select opengeni_private.sync_subscription_pool_notice_v1(${person.accountId}::uuid,
      ${person.provider}, ${key}, ${person.workspaceId}::uuid, ARRAY[${ids}]::uuid[],
      ${state}, ${at(runsOutAt)}::timestamptz, ${at(returnsAt)}::timestamptz,
      ${text?.title ?? null}, ${text?.subtitle ?? null}, ${text?.body ?? null},
      ${JSON.stringify(facts)}::text::jsonb) as opened`,
  );
  return row?.opened ?? 0;
}

/** What an open shortage last told about this pool, while that still holds. */
function toldPool(
  pool: SweptPool,
  shortages: readonly SweptShortage[],
  now: number,
): SubscriptionShortagePool | undefined {
  const told = shortages
    .filter(
      ({ accountId, provider, shortage }) =>
        accountId === pool.accountId &&
        provider === pool.provider &&
        shortage.open &&
        shortage.endsAt > now,
    )
    // Capacity returned as told: that is over, and running out again is news.
    .flatMap(({ shortage }) =>
      Object.entries(shortage.pools).filter(
        ([, { returnsAt }]) => returnsAt === null || returnsAt > now,
      ),
    );
  // An account added or removed gives the workspace another pool, in the same shortage.
  const mine = new Set(pool.workspaces.map(({ id }) => id));
  return (told.find(([key]) => key === pool.poolKey) ??
    told.find(([, { workspaceIds }]) => workspaceIds.some((id) => mine.has(id))))?.[1];
}

/**
 * Tell people about the pools that are on course to run out, update what was told and
 * close what no longer holds. Each person gets one notice per shortage: the low pools of a
 * provider that share accounts. It is done once per period, some organizations at a time,
 * so that what one of them needs doesn't keep the others waiting. The forecast is the one the Models page shows, read the same way; it takes two weeks of readings, so
 * pools that a few readings already rule out are not read.
 */
export async function sweepSubscriptionPoolNotices(
  db: Database,
  input: {
    periodSeconds: number;
    providers: readonly Provider[];
    now?: () => number;
    claimTimeoutMs?: number;
    onError?: (error: unknown, accountId: string) => void;
  },
): Promise<SweepResult> {
  const result = { pools: 0, forecasts: 0, opened: 0 };
  for (;;) {
    const swept = await claimSweep(db, input);
    if (swept === null) return result;
    await tellSwept(db, input, swept, result);
  }
}

type SweepInput = Parameters<typeof sweepSubscriptionPoolNotices>[1];
type SweepResult = { pools: number; forecasts: number; opened: number };

/** The next organizations of this period's check, or null when there are none. */
async function claimSweep(db: Database, input: SweepInput): Promise<Swept[] | null> {
  const [claim] = await withDatabaseStatementTimeout(
    db,
    input.claimTimeoutMs ?? SWEEP_TIMEOUT_MS,
    (bounded) =>
      rawRows<{ swept: Swept[] | null }>(
        bounded,
        sql`select opengeni_private.claim_subscription_pool_notice_sweep_v1(
          ${input.periodSeconds}::integer) as swept`,
      ),
  );
  return claim?.swept ?? null;
}

async function tellSwept(
  db: Database,
  input: SweepInput,
  swept: readonly Swept[],
  result: SweepResult,
): Promise<void> {
  for (const entry of swept) {
    if ("timedOut" in entry) {
      input.onError?.(new Error("Reading the accounts took too long"), entry.accountId);
    }
  }
  const pools = swept.filter(
    (entry): entry is SweptPool => "connections" in entry && !("shortage" in entry),
  );
  const shortages = swept.filter((entry): entry is SweptShortage => "shortage" in entry);
  result.pools += pools.length;

  type Person = {
    accountId: string;
    provider: Provider;
    workspaceId: string;
    pools: SubscriptionShortagePools;
    swept: Map<string, SweptPool>;
    told: SubscriptionShortageTold[];
  };
  const people = new Map<string, Person>();
  const personFor = (
    { accountId, provider }: Pick<SweptPool, "accountId" | "provider">,
    workspaceId: string,
  ): Person => {
    const key = `${accountId}:${provider}:${workspaceId}`;
    const known = people.get(key) ?? {
      accountId,
      provider,
      workspaceId,
      pools: {},
      swept: new Map(),
      told: [],
    };
    people.set(key, known);
    return known;
  };
  for (const entry of shortages) {
    personFor(entry, entry.workspaceId).told.push({ key: entry.poolKey, ...entry.shortage });
  }

  const clock = input.now ?? Date.now;
  for (const pool of pools) {
    if (!input.providers.includes(pool.provider)) continue;
    const told = toldPool(pool, shortages, clock());
    let low: Omit<SubscriptionShortagePool, "connectionIds" | "workspaceIds" | "sees"> | null =
      told ?? null;
    try {
      low = await lowPool(db, pool, told, clock(), result);
    } catch (error) {
      // What was told stays until the forecast can be read again.
      input.onError?.(error, pool.accountId);
    }
    if (!low) continue;
    for (const { workspaceId, sees } of pool.recipients) {
      const person = personFor(pool, workspaceId);
      person.swept.set(pool.poolKey, pool);
      person.pools[pool.poolKey] = {
        state: low.state,
        runsOutAt: low.runsOutAt,
        returnsAt: low.returnsAt,
        connectionIds: pool.connections.map(({ id }) => id),
        workspaceIds: pool.workspaces.map(({ id }) => id),
        sees,
      };
    }
  }

  for (const person of people.values()) {
    try {
      const plan = planSubscriptionShortages(person.pools, person.told, clock());
      for (const key of plan.close) await syncShortage(db, person, key, null);
      for (const { key, pools: low, absorbed } of plan.tell) {
        result.opened += await syncShortage(db, person, key ?? crypto.randomUUID(), {
          pools: low,
          absorbed,
          swept: Object.keys(low).map((poolKey) => person.swept.get(poolKey)!),
        });
      }
    } catch (error) {
      input.onError?.(error, person.accountId);
    }
  }
}

/** Whether a pool is low now, and until when: null when there is nothing to tell. */
async function lowPool(
  db: Database,
  pool: SweptPool,
  told: SubscriptionShortagePool | undefined,
  now: number,
  counted: { forecasts: number },
): Promise<Omit<SubscriptionShortagePool, "connectionIds" | "workspaceIds" | "sees"> | null> {
  const active = pool.connections.filter((connection) => connection.active);
  // Still used up, as told: nothing changes until an account's week ends. Another set of
  // accounts returns at another time.
  const stillDry =
    told?.state === "dry" &&
    told.connectionIds.length === pool.connections.length &&
    pool.connections.every(({ id }) => told.connectionIds.includes(id)) &&
    active.length > 0 &&
    active.every(({ usedPercent, resetsAt }) => (usedPercent ?? 0) >= 100 && (resetsAt ?? 0) > now);
  if (stillDry) return told;
  const mayRunOut = subscriptionPoolMayRunOutSoon(
    active.map((connection) => ({
      ...connection,
      planWeight: subscriptionPlanWeight(pool.provider, connection.plan),
    })),
    now,
  );
  if (!mayRunOut && !told) return null;
  counted.forecasts++;
  const usage = await readSubscriptionUsagePool(db, {
    accountId: pool.accountId,
    workspaceId: pool.workspaceId,
    subjectId: pool.subjectId ?? SWEEP_SUBJECT,
    provider: pool.provider,
    now,
  });
  const decision = decideSubscriptionPoolNotice(epochPool(usage), now, told !== undefined);
  if (decision.kind === "unchanged") return told ?? null;
  if (decision.kind === "clear") return null;
  return { state: decision.kind, runsOutAt: decision.runsOutAt, returnsAt: decision.returnsAt };
}
