import { sql } from "drizzle-orm";
import { rawRows, type Database } from "./database";

// Migration 1915. The GitHub webhook reconciler's position per GitHub App:
// one replica at a time runs a pass (a lease with a claim generation), passes
// are spaced by next_run_at, and settled_before is the time before which
// every delivery GitHub recorded is settled, so a pass reads back only that
// far. Deployment-wide; it holds no workspace data.
//
// Migration 2023. A pass reads the App's attempts in steps and saves each page
// as it goes: redelivery_scanned_through_at is the newest attempt a finished
// scan covered (never moved back), redelivery_scan_cursor and
// redelivery_scan_top_at where the scan in progress continues and the newest
// attempt it started from, and redelivery_scan_from how far back the first
// scan reads. github_webhook_redelivery_states keeps, per delivery that failed
// or was redelivered, what its attempts read so far say, with exact attempt
// ids. settled_before is still written, because releases before 2023 read it
// as their position, and a claim reads it to take over a receiver change
// one of their replicas recorded.
//
// Migration 2011's scan columns and github_webhook_delivery_states held the
// earlier design's state (attempt ids rounded past 2^53). Nothing reads or
// writes them; readiness lets the table be absent (RETIRING_FEATURE_TABLES),
// and a later release drops them.

export type GitHubWebhookReconciliationClaim = {
  generation: number;
  /** Every delivery GitHub recorded before this is settled; null before the first pass. */
  settledBefore: Date | null;
  /**
   * No scan reads back before this: where the release before had settled
   * everything when this release's state was added, or the App's latest
   * receiver change; null to read all GitHub keeps.
   */
  scanFrom: Date | null;
  /** The newest attempt a finished scan covered; null before the first one. */
  scannedThroughAt: Date | null;
  /** The scan in progress: where it continues and the newest attempt it started from. */
  scan: { cursor: string; topAt: Date } | null;
  /** Passes in a row on which GitHub refused the saved cursor. */
  scanFailures: number;
};

function timestamp(value: Date | string | null): Date | null {
  if (value === null) return null;
  return value instanceof Date ? value : new Date(value);
}

/**
 * Lease the App's next reconciler pass when it is due and no other replica
 * runs one; null otherwise. The first claim for an App creates its row.
 *
 * A receiver change a replica of an earlier release recorded since this
 * release's last pass becomes this release's cutoff too: its states are
 * dropped and no scan reads back before it, as after one it sees itself.
 * That release sets settled_before to the moment it saw the App's webhooks
 * go elsewhere, where its finished passes set it at least a listing delay
 * before they end (replica and database clocks are assumed within 150
 * seconds). That release leaves no other trace of the change, so one it
 * records and then overwrites with an ordinary pass before this release
 * claims (the App pointed elsewhere and back within a pass interval while
 * both releases run) is missed.
 */
export async function claimGitHubWebhookReconciliation(
  db: Database,
  appId: string,
  leaseMs: number,
): Promise<GitHubWebhookReconciliationClaim | null> {
  const lease = sql`now() + make_interval(secs => ${Math.max(1, leaseMs) / 1000}::double precision)`;
  type Row = {
    claim_generation: string | number;
    settled_before: Date | string | null;
    redelivery_scan_from: Date | string | null;
    redelivery_scanned_through_at: Date | string | null;
    redelivery_scan_cursor: string | null;
    redelivery_scan_top_at: Date | string | null;
    redelivery_scan_failures: string | number | null;
  };
  const columns = sql.raw(`claim_generation, settled_before, redelivery_scan_from,
    redelivery_scanned_through_at, redelivery_scan_cursor, redelivery_scan_top_at,
    redelivery_scan_failures`);
  const row = await db.transaction(async (tx) => {
    const [claimed] = await rawRows<Row>(
      tx,
      sql`insert into github_webhook_reconciliations (app_id, lease_until, claim_generation)
        values (${appId}, ${lease}, 1)
        on conflict (app_id) do update
          set lease_until = excluded.lease_until,
            claim_generation = github_webhook_reconciliations.claim_generation + 1,
            updated_at = now()
          where github_webhook_reconciliations.next_run_at <= now()
            and (github_webhook_reconciliations.lease_until is null
              or github_webhook_reconciliations.lease_until <= now())
        returning ${columns}`,
    );
    if (!claimed) return null;
    // Like the reset a pass makes when it sees the receiver change itself.
    const [reset] = await rawRows<Row>(
      tx,
      sql`update github_webhook_reconciliations
        set redelivery_scan_from = settled_before,
          redelivery_settled_before = settled_before,
          redelivery_scanned_through_at = settled_before + interval '5 minutes',
          redelivery_scan_cursor = null,
          redelivery_scan_top_at = null,
          redelivery_scan_failures = 0
        where app_id = ${appId} and claim_generation = ${claimed.claim_generation}
          and settled_before is distinct from redelivery_settled_before
          and settled_before > last_success_at - interval '150 seconds'
          and settled_before > coalesce(redelivery_scan_from, '-infinity'::timestamptz)
        returning ${columns}`,
    );
    if (!reset) return claimed;
    await tx.execute(sql`delete from github_webhook_redelivery_states where app_id = ${appId}`);
    return reset;
  });
  if (!row) return null;
  const scanTopAt = timestamp(row.redelivery_scan_top_at);
  return {
    generation: Number(row.claim_generation),
    settledBefore: timestamp(row.settled_before),
    scanFrom: timestamp(row.redelivery_scan_from),
    scannedThroughAt: timestamp(row.redelivery_scanned_through_at),
    scan:
      row.redelivery_scan_cursor && scanTopAt
        ? { cursor: row.redelivery_scan_cursor, topAt: scanTopAt }
        : null,
    scanFailures: Number(row.redelivery_scan_failures ?? 0),
  };
}

/** One attempt GitHub made to deliver one of the App's webhooks, as the reconciler saves it. */
export type GitHubWebhookAttemptRecord = {
  /** In decimal: GitHub's attempt ids are past what a number holds exactly. */
  id: string;
  guid: string;
  deliveredAt: Date;
  /** The receiver's HTTP status; 0 when GitHub got no response. */
  statusCode: number;
  redelivery: boolean;
};

/** No response, a timeout, rate limiting or a server error: asking again can help. */
export function githubWebhookAttemptRetryable(statusCode: number): boolean {
  return statusCode === 0 || statusCode === 408 || statusCode === 429 || statusCode >= 500;
}

function githubWebhookAttemptSucceeded(statusCode: number): boolean {
  return statusCode >= 200 && statusCode < 300;
}

const RETRYABLE_STATUS_SQL = sql.raw("(latest_status in (0, 408, 429) or latest_status >= 500)");

/**
 * Save one page of a scan: the page's attempts, folded into the deliveries'
 * states, and where the scan continues (`next`), or, when the page finished
 * it, the newest attempt it covered (`finishedThrough`). One transaction, and
 * only while this pass still holds its claim; false otherwise, and nothing is
 * saved.
 *
 * Folding is order-free, so pages read twice (a resumed scan, or the overlap
 * with the previous scan) change nothing: a delivery is settled once any
 * attempt succeeded or it was given up, and otherwise its latest attempt (by
 * id) decides. A delivery whose page shows only its first attempt and that
 * attempt settled it needs no row; other deliveries get one.
 *
 * A delivery seen so far only through redeliveries is awaiting its first
 * attempt and isn't asked for: pages are read newest first, so its first
 * attempt may still come, and it may have succeeded (someone asked GitHub to
 * deliver it again). Seeing the first attempt ends the wait. When the App's
 * first scan finishes and the App has no cutoff (redelivery_scan_from), the
 * deliveries still waiting had their first attempt before all GitHub keeps,
 * and are asked for like the others. With a cutoff, one still waiting had
 * its first attempt before it, so it was settled then or sent to a former
 * receiver, and it stays waiting. After the first scan, one still waiting had
 * a first attempt that settled it (a failed one, within the range read, has
 * a row), so it stays waiting.
 */
export async function saveGitHubWebhookScanPage(
  db: Database,
  appId: string,
  generation: number,
  input: {
    attempts: GitHubWebhookAttemptRecord[];
    position:
      | { kind: "continue"; cursor: string; topAt: Date }
      | { kind: "finished"; through: Date };
  },
): Promise<boolean> {
  type Fold = {
    guid: string;
    first_at: string;
    latest_attempt_id: string;
    latest_at: string;
    latest_status: number;
    settled: boolean;
    keep: boolean;
    /** The page shows its first attempt, not only redeliveries. */
    original: boolean;
  };
  const folds = new Map<string, Fold>();
  for (const attempt of input.attempts) {
    if (attempt.guid.length < 1 || attempt.guid.length > 128) continue;
    if (!/^\d{1,19}$/u.test(attempt.id)) continue;
    const at = attempt.deliveredAt.toISOString();
    const succeeded = githubWebhookAttemptSucceeded(attempt.statusCode);
    const current = folds.get(attempt.guid);
    if (!current) {
      folds.set(attempt.guid, {
        guid: attempt.guid,
        first_at: at,
        latest_attempt_id: attempt.id,
        latest_at: at,
        latest_status: attempt.statusCode,
        settled: succeeded,
        keep: attempt.redelivery,
        original: !attempt.redelivery,
      });
      continue;
    }
    current.settled ||= succeeded;
    current.keep = true;
    current.original ||= !attempt.redelivery;
    if (at < current.first_at) current.first_at = at;
    if (BigInt(attempt.id) > BigInt(current.latest_attempt_id)) {
      current.latest_attempt_id = attempt.id;
      current.latest_at = at;
      current.latest_status = attempt.statusCode;
    }
  }
  const kept: Array<Fold & { awaiting_first_attempt: boolean }> = [];
  // Deliveries the page shows only through their first attempt, which
  // settled them or was refused by the receiver: no new row, but a row
  // made from later redeliveries learns of it.
  const firstOnly: Array<{ guid: string; settled: boolean }> = [];
  for (const fold of folds.values()) {
    const unsettled = !fold.settled && githubWebhookAttemptRetryable(fold.latest_status);
    if (fold.keep || unsettled) kept.push({ ...fold, awaiting_first_attempt: !fold.original });
    else firstOnly.push({ guid: fold.guid, settled: fold.settled });
  }
  const position = input.position;
  const cursor = position.kind === "continue" ? position.cursor : null;
  const topAt = position.kind === "continue" ? position.topAt.toISOString() : null;
  const through = position.kind === "finished" ? position.through.toISOString() : null;
  return await db.transaction(async (tx) => {
    // Whether a scan had finished before this page (this page may finish
    // one), and whether the App has a cutoff.
    const [before] = await rawRows<{ scanned: boolean; cutoff: boolean }>(
      tx,
      sql`select redelivery_scanned_through_at is not null as scanned,
          redelivery_scan_from is not null as cutoff
        from github_webhook_reconciliations where app_id = ${appId}`,
    );
    const owned = await rawRows<{ app_id: string }>(
      tx,
      sql`update github_webhook_reconciliations
        set redelivery_scan_cursor = ${cursor},
          redelivery_scan_top_at = ${topAt}::timestamptz,
          redelivery_scanned_through_at = greatest(redelivery_scanned_through_at, ${through}::timestamptz),
          redelivery_scan_failures = 0,
          updated_at = now()
        where app_id = ${appId} and claim_generation = ${generation}
          and lease_until is not null
        returning app_id`,
    );
    if (owned.length === 0) return false;
    if (kept.length > 0) {
      await tx.execute(
        sql`insert into github_webhook_redelivery_states as state
            (app_id, guid, first_at, latest_attempt_id, latest_at, latest_status, settled,
              awaiting_first_attempt)
          select ${appId}, page.guid, page.first_at, page.latest_attempt_id, page.latest_at,
            page.latest_status, page.settled, page.awaiting_first_attempt
          from jsonb_to_recordset(${JSON.stringify(kept)}::jsonb) as page(
            guid text, first_at timestamptz, latest_attempt_id bigint, latest_at timestamptz,
            latest_status integer, settled boolean, awaiting_first_attempt boolean)
          on conflict (app_id, guid) do update set
            first_at = least(state.first_at, excluded.first_at),
            settled = state.settled or excluded.settled,
            awaiting_first_attempt = state.awaiting_first_attempt
              and excluded.awaiting_first_attempt,
            latest_attempt_id = greatest(state.latest_attempt_id, excluded.latest_attempt_id),
            latest_at = case when excluded.latest_attempt_id > state.latest_attempt_id
              then excluded.latest_at else state.latest_at end,
            latest_status = case when excluded.latest_attempt_id > state.latest_attempt_id
              then excluded.latest_status else state.latest_status end,
            updated_at = now()`,
      );
    }
    if (firstOnly.length > 0) {
      // A delivery seen before only through a later redelivery: its first
      // attempt ends the wait, and settles it when it succeeded.
      await tx.execute(
        sql`update github_webhook_redelivery_states state
          set settled = state.settled or page.settled, awaiting_first_attempt = false,
            updated_at = now()
          from jsonb_to_recordset(${JSON.stringify(firstOnly)}::jsonb) as page(
            guid text, settled boolean)
          where state.app_id = ${appId} and state.guid = page.guid
            and (state.awaiting_first_attempt or (page.settled and not state.settled))`,
      );
    }
    if (through !== null && before?.scanned === false && !before.cutoff) {
      // The first scan of an App without a cutoff finished: deliveries still
      // awaiting their first attempt had it before all GitHub keeps.
      await tx.execute(
        sql`update github_webhook_redelivery_states
          set awaiting_first_attempt = false, updated_at = now()
          where app_id = ${appId} and awaiting_first_attempt`,
      );
    }
    return true;
  });
}

/** A delivery to ask GitHub for again, by its latest attempt. */
export type GitHubWebhookDueRedelivery = { guid: string; attemptId: string };

/**
 * Unsettled deliveries whose latest attempt GitHub still keeps (at or after
 * `keptSince`) and whose wait is over: one minute after the
 * later of their latest attempt and the last redelivery asked for, doubling
 * with each redelivery asked for. A delivery already asked for is due again
 * only once a finished scan has read the attempts since (its newest attempt
 * at least `listingDelayMs` after the request), so a redelivery that worked
 * is not asked for again while a long scan is still on older pages.
 * Deliveries never asked for come first, oldest first, then the ones asked
 * for longest ago, so one GitHub keeps refusing goes to the back. Deliveries
 * awaiting their first attempt are left out.
 */
export async function listDueGitHubWebhookRedeliveries(
  db: Database,
  appId: string,
  input: { now: Date; keptSince: Date; limit: number; listingDelayMs: number },
): Promise<GitHubWebhookDueRedelivery[]> {
  const rows = await rawRows<{
    guid: string;
    latest_attempt_id: string;
  }>(
    db,
    sql`select state.guid, state.latest_attempt_id::text as latest_attempt_id
      from github_webhook_redelivery_states state
      left join github_webhook_reconciliations reconciliation
        on reconciliation.app_id = state.app_id
      where state.app_id = ${appId} and not state.settled and ${RETRYABLE_STATUS_SQL}
        and not state.awaiting_first_attempt
        and state.latest_at >= ${input.keptSince.toISOString()}::timestamptz
        and greatest(state.latest_at, coalesce(state.last_requested_at, state.latest_at))
          + make_interval(secs => 60 * power(2, least(state.redeliveries, 20))::double precision)
          <= ${input.now.toISOString()}::timestamptz
        and (state.last_requested_at is null
          or state.last_requested_at <= reconciliation.redelivery_scanned_through_at
            - make_interval(secs => ${Math.max(0, input.listingDelayMs) / 1000}::double precision))
      order by state.last_requested_at nulls first, state.first_at, state.guid
      limit ${Math.max(0, Math.floor(input.limit))}`,
  );
  return rows.map((row) => ({
    guid: row.guid,
    attemptId: row.latest_attempt_id,
  }));
}

/**
 * Record what came of asking GitHub to redeliver a delivery, while this pass
 * still holds its claim: `requested`, `refused` or `uncertain` (no answer, or
 * one that doesn't say whether GitHub took it; asked for either way: its
 * wait doubles), `refusal_confirmed` (the refusal was about this delivery,
 * not throttling: given up at the `giveUpAfter`th) or `gone` (GitHub no
 * longer has it; given up). `settled` tells whether it is given up or
 * settled now.
 */
export async function recordGitHubWebhookRedelivery(
  db: Database,
  appId: string,
  generation: number,
  input:
    | { guid: string; outcome: "requested" | "refused" | "uncertain"; at: Date }
    | { guid: string; outcome: "refusal_confirmed"; giveUpAfter: number }
    | { guid: string; outcome: "gone" },
): Promise<{ recorded: boolean; settled: boolean }> {
  const at = "at" in input ? input.at.toISOString() : null;
  const confirmed = input.outcome === "refusal_confirmed";
  const giveUpAfter = input.outcome === "refusal_confirmed" ? Math.max(1, input.giveUpAfter) : 1;
  const rows = await rawRows<{ guid: string; settled: boolean }>(
    db,
    sql`update github_webhook_redelivery_states
      set redeliveries = case when ${at}::timestamptz is null
          then redeliveries else redeliveries + 1 end,
        last_requested_at = coalesce(${at}::timestamptz, last_requested_at),
        refusals = case when ${confirmed} then refusals + 1 else refusals end,
        settled = settled
          or ${input.outcome === "gone"}
          or (${confirmed} and refusals + 1 >= ${giveUpAfter}),
        updated_at = now()
      where app_id = ${appId} and guid = ${input.guid}
        and exists (select 1 from github_webhook_reconciliations reconciliation
          where reconciliation.app_id = ${appId}
            and reconciliation.claim_generation = ${generation}
            and reconciliation.lease_until is not null)
      returning guid, settled`,
  );
  return { recorded: rows.length > 0, settled: rows[0]?.settled === true };
}

/**
 * The unsettled deliveries GitHub still keeps, other than those awaiting
 * their first attempt: how many, and when the oldest one's first attempt was.
 */
export async function summarizeUnsettledGitHubWebhookDeliveries(
  db: Database,
  appId: string,
  keptSince: Date,
): Promise<{ count: number; oldestFirstAt: Date | null }> {
  const [row] = await rawRows<{
    count: string | number;
    oldest: Date | string | null;
  }>(
    db,
    sql`select count(*) as count, min(first_at) as oldest
      from github_webhook_redelivery_states
      where app_id = ${appId} and not settled and ${RETRYABLE_STATUS_SQL}
        and not awaiting_first_attempt
        and latest_at >= ${keptSince.toISOString()}::timestamptz`,
  );
  return {
    count: Number(row?.count ?? 0),
    oldestFirstAt: timestamp(row?.oldest ?? null),
  };
}

/**
 * End a pass: release the lease, set when the next pass is due and, after a
 * good pass, how far deliveries are settled. `restartScanThrough` drops any
 * scan in progress, counts everything up to then as scanned and forgets
 * every delivery's state (the App sends its webhooks elsewhere, so nothing
 * before then is ours to repeat).
 * `forgetBefore` deletes delivery states whose latest attempt GitHub no
 * longer keeps. A no-op when another replica has claimed the App since.
 */
export async function finishGitHubWebhookReconciliation(
  db: Database,
  appId: string,
  generation: number,
  result: {
    nextRunAt: Date;
    outcome:
      | {
          kind: "success";
          settledBefore: Date;
          restartScanThrough?: Date | undefined;
          forgetBefore?: Date | undefined;
        }
      | {
          kind: "failure";
          error: string;
          /** GitHub refused the saved cursor: counts toward dropping it. */
          cursorRefused?: boolean | undefined;
          /** The pass dropped the scan in progress (its cursor went stale): forget it. */
          scanDropped?: boolean | undefined;
        };
  },
): Promise<boolean> {
  const outcome = result.outcome;
  const success = outcome.kind === "success";
  const cursorRefused = outcome.kind === "failure" && outcome.cursorRefused === true;
  const keepScan = !(outcome.kind === "failure" && outcome.scanDropped === true);
  const settledBefore = outcome.kind === "success" ? outcome.settledBefore.toISOString() : null;
  const restart =
    outcome.kind === "success" && outcome.restartScanThrough
      ? outcome.restartScanThrough.toISOString()
      : null;
  const forgetBefore =
    outcome.kind === "success" && outcome.forgetBefore ? outcome.forgetBefore.toISOString() : null;
  const error = outcome.kind === "failure" ? outcome.error.slice(0, 500) : null;
  return await db.transaction(async (tx) => {
    const rows = await rawRows<{ app_id: string }>(
      tx,
      sql`update github_webhook_reconciliations
        set lease_until = null,
          next_run_at = ${result.nextRunAt.toISOString()}::timestamptz,
          settled_before = case when ${success}
            then ${settledBefore}::timestamptz else settled_before end,
          redelivery_settled_before = case when ${success}
            then ${settledBefore}::timestamptz else redelivery_settled_before end,
          redelivery_scan_from = case when ${restart}::timestamptz is null
            then redelivery_scan_from else ${settledBefore}::timestamptz end,
          redelivery_scanned_through_at = coalesce(${restart}::timestamptz, redelivery_scanned_through_at),
          redelivery_scan_cursor = case when ${restart}::timestamptz is null and ${keepScan}
            then redelivery_scan_cursor end,
          redelivery_scan_top_at = case when ${restart}::timestamptz is null and ${keepScan}
            then redelivery_scan_top_at end,
          last_success_at = case when ${success} then now() else last_success_at end,
          redelivery_scan_failures = case when ${cursorRefused} then redelivery_scan_failures + 1 else 0 end,
          last_error = ${error},
          updated_at = now()
        where app_id = ${appId} and claim_generation = ${generation}
        returning app_id`,
    );
    if (rows.length === 0) return false;
    if (restart !== null) {
      await tx.execute(sql`delete from github_webhook_redelivery_states where app_id = ${appId}`);
    }
    if (forgetBefore !== null) {
      await tx.execute(
        sql`delete from github_webhook_redelivery_states
          where app_id = ${appId} and latest_at < ${forgetBefore}::timestamptz`,
      );
    }
    return true;
  });
}
