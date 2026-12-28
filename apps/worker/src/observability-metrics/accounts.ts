import { CREDIT_GRANT_CLASSES } from "@opengeni/contracts";
import { ACTIVE_USER_WINDOWS, type ActiveUserWindow, type CreditGrantTotals } from "@opengeni/db";
import type { Observability } from "@opengeni/observability";

export type CreditBalanceGauge = { accountId: string; balanceMicros: number };

const creditBalanceGaugeAccounts = new WeakMap<Observability, Set<string>>();

export function recordCreditBalanceGauges(
  observability: Observability,
  balances: CreditBalanceGauge[],
): void {
  const previous = creditBalanceGaugeAccounts.get(observability) ?? new Set<string>();
  const current = new Set<string>();
  for (const balance of balances) {
    current.add(balance.accountId);
    observability.setGauge({
      name: "opengeni_credit_balance_micros",
      help: "Current credit balance in micros by account.",
      labels: { account_id: balance.accountId },
      value: balance.balanceMicros,
    });
  }
  for (const accountId of previous) {
    if (!current.has(accountId)) {
      observability.setGauge({
        name: "opengeni_credit_balance_micros",
        help: "Current credit balance in micros by account.",
        labels: { account_id: accountId },
        value: 0,
      });
    }
  }
  creditBalanceGaugeAccounts.set(observability, current);
}

/**
 * The latest sampled consistency check of the per-account ledger totals that
 * balance reads use: how many sampled accounts differ from a recount of their
 * ledger. Anything above zero is drift and is also logged with the accounts.
 */
export function recordCreditLedgerTotalsCheck(
  observability: Observability,
  check: { checked: number; mismatchedAccountIds: string[] },
): void {
  observability.setGauge({
    name: "opengeni_credit_ledger_totals_mismatched_accounts",
    help: "Sampled accounts whose kept credit ledger totals differ from a ledger recount.",
    value: check.mismatchedAccountIds.length,
  });
  if (check.mismatchedAccountIds.length > 0) {
    observability.warn("credit ledger totals differ from the ledger", {
      checked: check.checked,
      accountIds: check.mismatchedAccountIds.join(","),
    });
  }
}

export function recordSessionTurnCreditTotalsCheck(
  observability: Observability,
  /** Null when the check failed: both gauges read -1, never "no drift". */
  check: { checked: number; skipped?: number; mismatchedTurnIds: string[] } | null,
): void {
  // Mismatched 0 with checked 0 means nothing was compared, not "no drift".
  observability.setGauge({
    name: "opengeni_session_turn_credit_totals_checked_turns",
    help: "Sampled turns whose kept credit totals were compared with a full recount; -1 when the check failed.",
    value: check ? check.checked : -1,
  });
  observability.setGauge({
    name: "opengeni_session_turn_credit_totals_skipped_turns",
    help: "Sampled kept turns left out of the full recount because they have too many calls; -1 when the check failed.",
    value: check ? (check.skipped ?? 0) : -1,
  });
  observability.setGauge({
    name: "opengeni_session_turn_credit_totals_mismatched_turns",
    help: "Sampled turns whose kept credit totals give a different usage than a full recount; -1 when the check failed.",
    value: check ? check.mismatchedTurnIds.length : -1,
  });
  if (check && check.mismatchedTurnIds.length > 0) {
    observability.warn("session turn credit totals differ from a full recount", {
      checked: check.checked,
      turnIds: check.mismatchedTurnIds.join(","),
    });
  }
}

/** Up to `count` distinct ids chosen uniformly at random (partial Fisher-Yates). */
export function sampleAccountIds(
  accountIds: readonly string[],
  count: number,
  random: () => number = Math.random,
): string[] {
  const pool = [...accountIds];
  const size = Math.min(count, pool.length);
  for (let index = 0; index < size; index += 1) {
    const pick = index + Math.floor(random() * (pool.length - index));
    [pool[index], pool[pick]] = [pool[pick]!, pool[index]!];
  }
  return pool.slice(0, size);
}

/**
 * Distinct managed people with authenticated browser activity in each fixed
 * window (migration 0565 presence). Every control worker publishes the same
 * global value, so dashboards must aggregate with `max()` across pods, never
 * `sum()`. API keys, services and embedded hosts are never counted.
 */
export function recordActiveUserGauges(
  observability: Observability,
  counts: Record<ActiveUserWindow, number>,
): void {
  for (const window of ACTIVE_USER_WINDOWS) {
    observability.setGauge({
      name: "opengeni_active_users",
      help: "Distinct managed users with authenticated activity within the window (global; use max across pods).",
      labels: { window },
      value: counts[window],
    });
  }
}

/**
 * Positive credit grants observed by the ledger trigger since migration 0565,
 * by closed class. These are cumulative database totals published as gauges by
 * every control worker: aggregate with `max()` across pods, then subtract the
 * same expression `offset` by the window. A per-pod `increase()` sees only one
 * pod's lifetime and undercounts across control-worker restarts.
 * Counting in the database covers the grants no application process writes:
 * the verified-signup trial grant (a setup trigger) and operator grants.
 */
export function recordCreditGrantGauges(
  observability: Observability,
  totals: CreditGrantTotals,
): void {
  for (const grantClass of CREDIT_GRANT_CLASSES) {
    const total = totals[grantClass];
    observability.setGauge({
      name: "opengeni_credit_grants_total",
      help: "Positive credit grants observed in the ledger since migration 0565, by grant class (global cumulative; use max across pods).",
      labels: { grant_class: grantClass },
      value: total.count,
    });
    observability.setGauge({
      name: "opengeni_credit_granted_micros_total",
      help: "Credit micros granted in the ledger since migration 0565, by grant class (global cumulative; use max across pods).",
      labels: { grant_class: grantClass },
      value: total.micros,
    });
  }
}

/**
 * The deployment-level runtime switch for the one-time verified signup trial
 * credit (migration 0521): 1 while it allows grants, 0 when an operator has
 * disabled it or no revision exists. A grant also needs the API's
 * OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED master opt-in, which
 * {@link recordVerifiedSignupTrialDeploymentFlagGauge} reports separately.
 */
export function recordVerifiedSignupTrialSwitchGauge(
  observability: Observability,
  grantsEnabled: boolean,
): void {
  observability.setGauge({
    name: "opengeni_verified_signup_trial_credits_runtime_enabled",
    help: "Whether the runtime switch allows new verified signup trial credit grants (1) or blocks them (0).",
    value: grantsEnabled ? 1 : 0,
  });
}

/**
 * The deployment-level runtime switch for new managed account sign-ups
 * (migration 0585): 1 while it allows new accounts (also when no revision
 * exists), 0 when an operator has paused them. The API additionally honours
 * its OPENGENI_MANAGED_AUTH_NEW_SIGNUPS_ENABLED ceiling, which this gauge does
 * not see; `GET /v1/config/client` reports the combined decision.
 */
export function recordManagedAuthNewSignupsSwitchGauge(
  observability: Observability,
  signupsEnabled: boolean,
): void {
  observability.setGauge({
    name: "opengeni_managed_auth_new_signups_runtime_enabled",
    help: "Whether the runtime switch allows new managed account sign-ups (1) or has paused them (0).",
    value: signupsEnabled ? 1 : 0,
  });
}

/**
 * The OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED master opt-in as this
 * worker's configuration sees it. The API reads the same shared setting; new
 * grants happen only while this gauge and the runtime switch gauge are both 1.
 */
export function recordVerifiedSignupTrialDeploymentFlagGauge(
  observability: Observability,
  enabled: boolean,
): void {
  observability.setGauge({
    name: "opengeni_verified_signup_trial_credits_deployment_enabled",
    help: "Whether the OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED master opt-in is on (1) or off (0) in this deployment's configuration.",
    value: enabled ? 1 : 0,
  });
}
