import type { ApiRouteDeps } from "@opengeni/core";
import {
  dueAutoTopUpAccountsAvailable,
  listBillingCreditAlertAccounts,
  listDueAutoTopUpAccounts,
  nestedPostgresSqlState,
} from "@opengeni/db";
import { createBillingAutoTopUpService } from "./routes/billing-auto-top-up";

const PAGE_SIZE = 50;
const PERIOD_MS = 60_000;
/** Organizations one pass may take to Stripe, one after the other: what a full
 * page of the plain walk could always reach. */
const STRIPE_BUDGET = 50;
/** Of those, how many may go to unfinished payments, so that stuck ones leave
 * room for organizations that need credit. */
const UNFINISHED_PAGE = 25;
/** How many organizations of the second list one pass checks. The list can name
 * plan customers who turn out to have enough credit, and each costs one short
 * locked read. */
const CHECKS_PER_PASS = 1_000;

type ListAccounts = (after: string | null, limit: number) => Promise<string[]>;
export type DueAutoTopUpAccounts = {
  /** A payment in progress, or a result not yet passed on. */
  unfinished: ListAccounts;
  /** May need a new charge. Null while new charges are off. */
  fresh: ListAccounts | null;
};
type MaintenancePorts = {
  /** Every organization in turn. */
  discover: ListAccounts;
  /** Only organizations with work. Null while the database cannot list them. */
  due?(): Promise<DueAutoTopUpAccounts | null>;
  /** Anything but "idle" counts as contact with Stripe. */
  process(accountId: string): Promise<"idle" | "worked" | void>;
  onError(error: unknown, accountId?: string): void;
};

/** One organization at a time, a bounded number per pass; neither overlapping
 * timer ticks nor broken accounts can monopolize this replica. Cross-replica
 * authority stays in the DB reservation/confirmation fence, never in these
 * advisory cursors. */
export function billingAutoTopUpMaintenance(ports: MaintenancePorts) {
  let cursor: string | null = null;
  let unfinishedCursor: string | null = null;
  // Replicas start at different places, so they rarely want the same lock.
  let freshCursor: string = crypto.randomUUID();
  let active = false;
  let stopped = false;
  let currentPass = Promise.resolve();
  const report = (error: unknown, accountId?: string) => {
    try {
      ports.onError(error, accountId);
    } catch {
      // An observability failure must not lose recovery's next pass.
    }
  };
  const attempt = async (accountId: string): Promise<boolean> => {
    try {
      return (await ports.process(accountId)) !== "idle";
    } catch (error) {
      report(error, accountId);
      return true;
    }
  };

  /** The next `limit` of all organizations. */
  const walkAll = async (limit: number, seen: ReadonlySet<string>) => {
    const accounts = await ports.discover(cursor, limit);
    for (const accountId of accounts) {
      if (stopped) break;
      if (!seen.has(accountId)) await attempt(accountId);
      cursor = accountId;
    }
    if (accounts.length < limit) cursor = null;
  };

  /** Every organization with work, as far as the budget goes. */
  const walkDue = async (
    due: DueAutoTopUpAccounts,
    budget: { left: number },
    seen: Set<string>,
  ) => {
    const unfinished = await due.unfinished(unfinishedCursor, UNFINISHED_PAGE);
    for (const accountId of unfinished) {
      if (stopped) return;
      seen.add(accountId);
      if (await attempt(accountId)) budget.left--;
      unfinishedCursor = accountId;
    }
    if (unfinished.length < UNFINISHED_PAGE) unfinishedCursor = null;
    if (!due.fresh) return;

    // Once around, from where the last pass stopped: organizations whose
    // charge keeps failing cannot use up every pass's budget.
    const start = freshCursor;
    let after: string | null = start;
    let wrapped = false;
    let checks = CHECKS_PER_PASS;
    while (budget.left > 0 && checks > 0) {
      const accounts = await due.fresh(after, PAGE_SIZE);
      for (const accountId of accounts) {
        if (stopped || budget.left <= 0 || checks <= 0 || (wrapped && accountId > start)) return;
        if (!seen.has(accountId)) {
          seen.add(accountId);
          checks--;
          if (await attempt(accountId)) budget.left--;
        }
        after = freshCursor = accountId;
      }
      if (accounts.length === PAGE_SIZE) continue;
      if (wrapped) return;
      wrapped = true;
      after = null;
    }
  };

  return {
    run(): Promise<void> {
      if (active || stopped) return Promise.resolve();
      active = true;
      currentPass = (async () => {
        const budget = { left: STRIPE_BUDGET };
        // One turn per organization and pass, so that finishing a payment is
        // never followed by the next charge in the same pass.
        const seen = new Set<string>();
        try {
          try {
            const due = (await ports.due?.()) ?? null;
            if (stopped) return;
            if (due) {
              await walkDue(due, budget, seen);
              return;
            }
          } catch (error) {
            // Without the list, top-ups are slower but must not stop.
            report(error);
          }
          if (!stopped && budget.left > 0) await walkAll(budget.left, seen);
        } catch (error) {
          report(error);
        } finally {
          active = false;
        }
      })();
      return currentPass;
    },
    stop() {
      stopped = true;
      return currentPass;
    },
  };
}

type Maintenance = ReturnType<typeof billingAutoTopUpMaintenance>;
type MaintenanceHandle = { stop(): Promise<void> };
const started = new WeakMap<object, MaintenanceHandle>();

/** Stripe I/O belongs to the API process. Start even with fresh charging off:
 * already-reserved payments still need reconciliation and outbox delivery. */
export function startBillingAutoTopUpMaintenance(
  deps: ApiRouteDeps,
  createMaintenance: (deps: ApiRouteDeps) => Maintenance = (current) => {
    const service = createBillingAutoTopUpService(current);
    const list =
      (unfinished: boolean): ListAccounts =>
      (after, limit) =>
        listDueAutoTopUpAccounts(current.db, { unfinished, after, limit });
    return billingAutoTopUpMaintenance({
      discover: (after, limit) => listBillingCreditAlertAccounts(current.db, after, limit),
      // Asked again every pass: a later migration grants the list.
      due: async () =>
        (await dueAutoTopUpAccountsAvailable(current.db))
          ? {
              unfinished: list(true),
              fresh: current.settings.billingAutoTopUpEnabled ? list(false) : null,
            }
          : null,
      process: (accountId) => service.process(accountId),
      onError: (error, accountId) => {
        if (accountId) {
          current.observability?.warn("Automatic top-up reconciliation will retry", { accountId });
          return;
        }
        // Only the code: a database message can quote customer data.
        current.observability?.warn("Automatic top-up could not list organizations", {
          sqlState: nestedPostgresSqlState(error) ?? null,
        });
      },
    });
  },
): MaintenanceHandle | null {
  if (deps.settings.billingMode !== "stripe" || !deps.settings.stripeSecretKey) return null;
  const existing = started.get(deps.db);
  if (existing) return existing;
  const maintenance = createMaintenance(deps);
  const timer = setInterval(() => void maintenance.run(), PERIOD_MS);
  timer.unref?.();
  const handle = {
    stop() {
      clearInterval(timer);
      const stopped = maintenance.stop();
      if (started.get(deps.db) === handle) started.delete(deps.db);
      return stopped;
    },
  };
  started.set(deps.db, handle);
  void maintenance.run();
  return handle;
}
