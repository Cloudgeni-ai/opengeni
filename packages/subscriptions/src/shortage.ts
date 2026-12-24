import { subscriptionPoolNoticeChanged, type SubscriptionPoolNoticeTold } from "./pool-notice";

/** What one pool of a shortage was told as, with its accounts and the workspaces that use them. */
export type SubscriptionShortagePool = SubscriptionPoolNoticeTold & {
  connectionIds: string[];
  workspaceIds: string[];
  /** Those of the workspaces the person told is in: the others are only counted. */
  sees: string[];
};
export type SubscriptionShortagePools = Record<string, SubscriptionShortagePool>;

/** A shortage one person was told about, of one provider's accounts. */
export type SubscriptionShortageTold = {
  key: string;
  /** False: it was closed, and is only remembered until `endsAt`. */
  open: boolean;
  startedAt: number;
  /** What is still low after this is a new shortage. */
  endsAt: number;
  pools: SubscriptionShortagePools;
};

export type SubscriptionShortagePlan = {
  /** Keys of open shortages that are over, or that another one took in. */
  close: string[];
  /** Shortages to tell or update. `key` null: a new one. `absorbed`: others whose accounts it shares, and so what they told. */
  tell: Array<{ key: string | null; pools: SubscriptionShortagePools; absorbed: string[] }>;
};

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  const known = new Set(left);
  return known.size === new Set(right).size && right.every((value) => known.has(value));
}

function shortageChanged(
  told: SubscriptionShortagePools,
  next: SubscriptionShortagePools,
  now: number,
): boolean {
  return (
    !sameSet(Object.keys(told), Object.keys(next)) ||
    Object.entries(next).some(
      ([key, pool]) =>
        !sameSet(told[key]!.workspaceIds, pool.workspaceIds) ||
        !sameSet(told[key]!.sees, pool.sees) ||
        subscriptionPoolNoticeChanged(told[key]!, pool, now),
    )
  );
}

/**
 * One person's low pools of one provider as shortages. Workspaces often share most of
 * their accounts, so pools that share any are one shortage, also through what an open one
 * was told about. A pool that joins an open shortage updates it. One that recovered and is
 * low again before the shortage's end reopens it, so the same episode is told once.
 */
export function planSubscriptionShortages(
  low: SubscriptionShortagePools,
  told: readonly SubscriptionShortageTold[],
  now: number,
): SubscriptionShortagePlan {
  const open = told
    .filter((shortage) => shortage.open)
    .sort((left, right) => left.startedAt - right.startedAt);
  const plan: SubscriptionShortagePlan = {
    close: open.filter(({ endsAt }) => endsAt <= now).map(({ key }) => key),
    tell: [],
  };
  type Group = {
    connections: Set<string>;
    shortages: SubscriptionShortageTold[];
    pools: SubscriptionShortagePools;
  };
  let groups: Group[] = [];
  const add = (group: Group) => {
    const shares = (other: Group) => [...group.connections].some((id) => other.connections.has(id));
    const joined = groups.filter(shares);
    groups = groups.filter((other) => !joined.includes(other));
    groups.push(
      joined.reduce(
        (all, other) => ({
          connections: new Set([...all.connections, ...other.connections]),
          shortages: [...all.shortages, ...other.shortages],
          pools: { ...all.pools, ...other.pools },
        }),
        group,
      ),
    );
  };
  for (const shortage of open) {
    if (shortage.endsAt <= now) continue;
    const connections = Object.values(shortage.pools).flatMap((pool) => pool.connectionIds);
    add({ connections: new Set(connections), shortages: [shortage], pools: {} });
  }
  for (const [key, pool] of Object.entries(low)) {
    add({ connections: new Set(pool.connectionIds), shortages: [], pools: { [key]: pool } });
  }

  const closed = told
    .filter((shortage) => !shortage.open && shortage.endsAt > now)
    .sort((left, right) => right.startedAt - left.startedAt);
  for (const { connections, shortages, pools } of groups) {
    const keys = Object.keys(pools);
    const [first, ...others] = shortages.sort((left, right) => left.startedAt - right.startedAt);
    if (keys.length === 0) {
      plan.close.push(...shortages.map(({ key }) => key));
      continue;
    }
    const absorbed = others.map(({ key }) => key);
    plan.close.push(...absorbed);
    // Closed ones told their workspaces too, until their end.
    const known = [
      ...absorbed,
      ...closed
        .filter((shortage) =>
          Object.values(shortage.pools).some((pool) =>
            pool.connectionIds.some((id) => connections.has(id)),
          ),
        )
        .map(({ key }) => key),
    ];
    if (first) {
      if (absorbed.length > 0 || shortageChanged(first.pools, pools, now)) {
        plan.tell.push({ key: first.key, pools, absorbed: known });
      }
      continue;
    }
    const again = closed.findIndex((shortage) => keys.some((key) => key in shortage.pools));
    const [reopened] = again === -1 ? [] : closed.splice(again, 1);
    plan.tell.push({ key: reopened?.key ?? null, pools, absorbed: known });
  }
  return plan;
}
