import {
  BillingCreditNotificationDetails,
  BillingCreditNotificationKind,
  DEFAULT_LOW_BALANCE_THRESHOLD_MICROS,
  billingCreditUsagePath,
  isBillingCreditUsageKind,
  UpdateBillingAlertSettingsRequest,
  type BillingAlertSettings,
  type BillingCreditNotification,
} from "@opengeni/contracts/billing-credit-notifications";
import {
  BILLING_CREDIT_SPEND_SOURCES,
  BillingCreditDailySpend,
  BillingCreditDailySpendQuery,
  type BillingCreditSourceSpend,
} from "@opengeni/contracts/billing-credit-spend";
import { type SQL, sql } from "drizzle-orm";
import { rawRows, withAccountRls, type Database } from "./database";
import { getBillingBalance, generalAvailableCreditMicros } from "./credit-balances";
import {
  AUTO_TOP_UP_PAUSE_OPERATION_PREFIX,
  autoTopUpPauseCause,
  type AutoTopUpPauseCause,
} from "./billing-auto-top-up";

/** Exclude accounting movements, not only positive grants/refunds. */
const NON_SPEND_TYPES = [
  "credit_topup",
  "grant",
  "manual_credit_grant",
  "plan_credit_grant",
  "plan_credit_expiry",
  "credit_refund",
  "credit_dispute_hold",
  "credit_dispute_release",
  "video_generation_refund",
];
const HOUR_MS = 3_600_000;
const notSpend = () =>
  sql.join(
    NON_SPEND_TYPES.map((t) => sql`${t}`),
    sql`,`,
  );

/** Spend window shown with a notice, ending at its time: for unusual spend the
 * reported hour (the notice is dated at its end), a day for balance notices.
 * Other kinds show no breakdown. */
export const BILLING_CREDIT_SPEND_WINDOW_HOURS: Partial<
  Record<BillingCreditNotificationKind, number>
> = { unusual_spend: 1, low_balance: 24, exhausted: 24 };

export type BillingCreditSpendWorkspace = {
  /** A shared organization workspace, all members' personal workspaces, or
   * usage without a (still existing) workspace. */
  kind: "workspace" | "personal" | "other";
  workspaceId: string | null;
  name: string | null;
  spendMicros: number;
};
export type BillingCreditSpend = { windowHours: number; workspaces: BillingCreditSpendWorkspace[] };

/** Top three spend groups in the window ending at `end`. Read once per delivery,
 * when its message is first built; the frozen message keeps it on retries.
 * Recipients are organization owners and admins, who already see spend by
 * workspace in Billing and Insights. Personal workspaces are grouped without
 * names, and per-person attribution is left out: it would need session rows,
 * which row security keeps out of this organization-level context. */
export async function billingCreditSpendBreakdown(
  tx: Database,
  input: { accountId: string; end: string; windowHours: number },
): Promise<BillingCreditSpend | null> {
  const rows = await rawRows<{
    kind: BillingCreditSpendWorkspace["kind"];
    workspace_id: string | null;
    name: string | null;
    spend: string;
  }>(
    tx,
    sql`
    with spend as (
      select l.workspace_id,sum(-l.amount_micros) as micros from credit_ledger_entries l
      where l.account_id=${input.accountId}::uuid and l.amount_micros<0 and l.type not in (${notSpend()})
        and l.created_at>=${input.end}::timestamptz-${input.windowHours}*interval '1 hour'
        and l.created_at<=${input.end}::timestamptz
      group by l.workspace_id
    ), shared as (
      -- The organization's own inventory: every workspace except members' personal ones.
      select workspace_id from list_organization_workspace_ids(${input.accountId}::uuid)
    ), grouped as (
      select case when sh.workspace_id is not null then 'workspace' when w.id is not null then 'personal' else 'other' end as kind,
        -- Generous bound only: the email cuts names on whole visible characters.
        sh.workspace_id,case when sh.workspace_id is not null then left(w.name,1000) end as name,sum(s.micros) as micros
      from spend s left join workspaces w on w.account_id=${input.accountId}::uuid and w.id=s.workspace_id
      left join shared sh on sh.workspace_id=w.id
      group by 1,2,3
    )
    select kind,workspace_id::text,name,micros::text as spend from grouped
    order by micros desc,kind,workspace_id nulls last limit 3`,
  );
  return rows.length
    ? {
        windowHours: input.windowHours,
        workspaces: rows.map((row) => ({
          kind: row.kind,
          workspaceId: row.workspace_id,
          name: row.name,
          spendMicros: Number(row.spend),
        })),
      }
    : null;
}

/** An hour of spending is unusual when it is at least $20 and at least twice
 * the busiest hour of the previous seven days. The busiest hour, not the
 * average one: idle nights and weekends pull an average far below an ordinary
 * working hour, which made routine heavy use look unusual. */
export const UNUSUAL_SPEND_MIN_HOUR_MICROS = 20_000_000;
export const UNUSUAL_SPEND_BUSIEST_HOUR_MULTIPLE = 2;
/** Ledger history the comparison needs before it can say anything. */
export const UNUSUAL_SPEND_MIN_HISTORY_HOURS = 24;
/** How far back a late sample looks for unusual hours it didn't see end; one
 * hour covers today's sampling turns. */
export const UNUSUAL_SPEND_MAX_LOOKBACK_HOURS = 1;

export function unusualCreditSpend(input: {
  historyHours: number;
  /** Most spent in any 60 minutes of the seven days before the last hour. */
  busiestHourSpendMicros: number;
  lastHourSpendMicros: number;
}): boolean {
  return (
    input.historyHours >= UNUSUAL_SPEND_MIN_HISTORY_HOURS &&
    input.lastHourSpendMicros >= UNUSUAL_SPEND_MIN_HOUR_MICROS &&
    input.lastHourSpendMicros >= UNUSUAL_SPEND_BUSIEST_HOUR_MULTIPLE * input.busiestHourSpendMicros
  );
}

type SpendRow = { source: string; spend: string; non_model: string; worker: string };

/** Totals of one day or hour, with the share of each source in a fixed order. */
function spendTotals(rows: SpendRow[]): {
  spendMicros: number;
  nonModelMicros: number;
  sources: BillingCreditSourceSpend[];
} {
  const sources = BILLING_CREDIT_SPEND_SOURCES.map((source) => {
    // credit_ledger_spend_source_check admits only these sources.
    const own = rows.filter((row) => row.source === source);
    return {
      source,
      spendMicros: own.reduce((sum, row) => sum + Number(row.spend), 0),
      workerMicros: own.reduce((sum, row) => sum + Number(row.worker), 0),
    };
  }).filter((entry) => entry.spendMicros > 0);
  return {
    spendMicros: rows.reduce((sum, row) => sum + Number(row.spend), 0),
    nonModelMicros: rows.reduce((sum, row) => sum + Number(row.non_model), 0),
    sources,
  };
}

/**
 * Credits spent per UTC day, and in one hour, counted exactly like the
 * spending notices count them (every debit but accounting movements, by
 * created_at). The window is at most 31 days of one account, read through the
 * (account_id, created_at) index. Readers hold billing:read, so these are the
 * organization totals Billing already shows them.
 */
export async function getBillingCreditDailySpend(
  db: Database,
  input: BillingCreditDailySpendQuery & { accountId: string },
): Promise<BillingCreditDailySpend> {
  const query = BillingCreditDailySpendQuery.parse(input);
  const since = `${query.from}T00:00:00Z`;
  const until = new Date(Date.parse(`${query.to}T00:00:00Z`) + 24 * HOUR_MS).toISOString();
  const hourEnd = query.hourEndingAt ? new Date(query.hourEndingAt).toISOString() : null;
  const hourStart = hourEnd ? new Date(Date.parse(hourEnd) - HOUR_MS).toISOString() : null;
  return withAccountRls(db, input.accountId, async (tx) => {
    // One row per day and source; unclassified debits (written before
    // sources existed and not yet backfilled) count as "other", never dropped.
    const days = await rawRows<SpendRow & { day: string }>(
      tx,
      sql`
      select to_char(created_at at time zone 'UTC','YYYY-MM-DD') as day,coalesce(spend_source,'other') as source,
        sum(-amount_micros)::text as spend,
        coalesce(sum(-amount_micros) filter(where type<>'model_usage_debit'),0)::text as non_model,
        coalesce(sum(-amount_micros) filter(where spend_worker),0)::text as worker
      from credit_ledger_entries
      where account_id=${input.accountId}::uuid and amount_micros<0 and type not in (${notSpend()})
        and created_at>=${since}::timestamptz and created_at<${until}::timestamptz
      group by 1,2 order by 1`,
    );
    const hour =
      hourStart && hourEnd
        ? await rawRows<SpendRow>(
            tx,
            // The detector's own window: the hour up to and including its sample.
            sql`
            select coalesce(spend_source,'other') as source,sum(-amount_micros)::text as spend,
              coalesce(sum(-amount_micros) filter(where type<>'model_usage_debit'),0)::text as non_model,
              coalesce(sum(-amount_micros) filter(where spend_worker),0)::text as worker
            from credit_ledger_entries
            where account_id=${input.accountId}::uuid and amount_micros<0 and type not in (${notSpend()})
              and created_at>=${hourStart}::timestamptz and created_at<=${hourEnd}::timestamptz
            group by 1`,
          )
        : null;
    const byDay = new Map<string, SpendRow[]>();
    for (const row of days) {
      const group = byDay.get(row.day);
      if (group) group.push(row);
      else byDay.set(row.day, [row]);
    }
    return BillingCreditDailySpend.parse({
      accountId: input.accountId,
      from: query.from,
      to: query.to,
      days: [...byDay].map(([day, rows]) => ({ day, ...spendTotals(rows) })),
      hour:
        hour && hourStart && hourEnd
          ? { start: hourStart, end: hourEnd, ...spendTotals(hour) }
          : null,
    });
  });
}

export async function getBillingAlertSettings(
  db: Database,
  accountId: string,
): Promise<BillingAlertSettings> {
  return withAccountRls(db, accountId, async (tx) => {
    const [row] = await rawRows<{ threshold: string; unusual: boolean }>(
      tx,
      sql`
      select low_balance_threshold_micros::text as threshold,unusual_spend_alerts_enabled as unusual
      from billing_credit_alert_settings where account_id=${accountId}::uuid`,
    );
    return {
      accountId,
      lowBalanceThresholdMicros: row ? Number(row.threshold) : DEFAULT_LOW_BALANCE_THRESHOLD_MICROS,
      unusualSpendAlertsEnabled: row ? row.unusual : true,
    };
  });
}

/** Writes only the settings the request names, so a client that predates a
 * setting (or edits another one) never resets it. */
export async function updateBillingAlertSettings(
  db: Database,
  input: UpdateBillingAlertSettingsRequest,
): Promise<BillingAlertSettings> {
  const settings = UpdateBillingAlertSettingsRequest.parse(input);
  const threshold = settings.lowBalanceThresholdMicros ?? null;
  const unusual = settings.unusualSpendAlertsEnabled ?? null;
  // Nothing to change: report the stored settings without writing.
  if (threshold === null && unusual === null)
    return getBillingAlertSettings(db, settings.accountId);
  return withAccountRls(db, settings.accountId, async (tx) => {
    // Preserve crossing state; the next sample applies the new settings.
    const [row] = await rawRows<{ threshold: string; unusual: boolean }>(
      tx,
      sql`insert into billing_credit_alert_settings as s(account_id,low_balance_threshold_micros,unusual_spend_alerts_enabled)
      values (${settings.accountId}::uuid,coalesce(${threshold}::bigint,${DEFAULT_LOW_BALANCE_THRESHOLD_MICROS}),coalesce(${unusual}::boolean,true))
      on conflict(account_id) do update set
        low_balance_threshold_micros=coalesce(${threshold}::bigint,s.low_balance_threshold_micros),
        unusual_spend_alerts_enabled=coalesce(${unusual}::boolean,s.unusual_spend_alerts_enabled),
        updated_at=clock_timestamp()
      returning low_balance_threshold_micros::text as threshold,unusual_spend_alerts_enabled as unusual`,
    );
    return {
      accountId: settings.accountId,
      lowBalanceThresholdMicros: Number(row!.threshold),
      unusualSpendAlertsEnabled: row!.unusual,
    };
  });
}

export type EnqueueBillingCreditNotificationInput = {
  accountId: string;
  /** Stable, caller-owned key, e.g. topup:<operation UUID>:failed. Never a timestamp on retry. */
  operationKey: string;
  kind: BillingCreditNotificationKind;
  details: BillingCreditNotificationDetails;
  /** The instant the notice describes, when the caller measured it earlier in
   * the same transaction; usage links and email windows end here. */
  createdAt?: string;
};

/** May use a caller's transaction: receipt, recipients and charge result can commit together. */
export async function enqueueBillingCreditNotification(
  db: Database,
  input: EnqueueBillingCreditNotificationInput,
): Promise<string> {
  const kind = BillingCreditNotificationKind.parse(input.kind);
  const details = BillingCreditNotificationDetails.parse(input.details);
  if (!input.operationKey || Buffer.byteLength(input.operationKey) > 512)
    throw new Error("billing notification operation key must contain 1..512 bytes");
  return withAccountRls(db, input.accountId, async (tx) => {
    const inserted = await rawRows<{ id: string }>(
      tx,
      sql`insert into billing_credit_notifications(account_id,operation_key,kind,details,created_at)
      values (${input.accountId}::uuid,${input.operationKey},${kind},${JSON.stringify(details)}::jsonb,
        coalesce(${input.createdAt ?? null}::timestamptz,clock_timestamp()))
      on conflict(account_id,operation_key) do nothing returning id`,
    );
    const [receipt] = await rawRows<{ id: string; matches: boolean }>(
      tx,
      sql`
      select id,kind=${kind} and details=${JSON.stringify(details)}::jsonb as matches
      from billing_credit_notifications where account_id=${input.accountId}::uuid and operation_key=${input.operationKey}`,
    );
    if (!receipt?.matches)
      throw new Error("billing notification operation key already has different details");
    if (!inserted.length) return receipt.id;
    // Replay never adds newly promoted recipients to an old event.
    // Creation time equality is not used: the receipt row lock serializes all fanout.
    await tx.execute(
      sql`select id from billing_credit_notifications where id=${receipt.id}::uuid for update`,
    );
    await tx.execute(sql`insert into billing_credit_notification_deliveries(account_id,notification_id,subject_id,email)
      select r.account_id,${receipt.id}::uuid,r.subject_id,
        case when u.email_verified and lower(u.email) not like '%@passkey.invalid' then u.email end
      from billing_credit_notification_recipients r join auth_users u on r.subject_id='user:' || u.id
      where r.account_id=${input.accountId}::uuid
        and not exists(select 1 from billing_credit_notification_deliveries where notification_id=${receipt.id}::uuid)
      on conflict(notification_id,subject_id) do nothing`);
    return receipt.id;
  });
}

/** Bounded ID-only discovery from the existing runtime-readable organization
 * registry, also covering a first failed top-up with no ledger entry yet. */
export async function listBillingCreditAlertAccounts(
  db: Database,
  afterAccountId: string | null = null,
  limit = 50,
): Promise<string[]> {
  const rows = await rawRows<{ account_id: string }>(
    db,
    sql`
    select id as account_id from managed_accounts
    where (${afterAccountId}::uuid is null or id>${afterAccountId}::uuid)
    order by id limit ${Math.max(1, Math.min(100, limit))}`,
  );
  return rows.map((row) => row.account_id);
}

/** The latest unusual hour that ended after `since` (or the hour ending now),
 * with the busiest hour of the seven days before it and when it ended.
 *
 * Accounts are sampled in turns, so samples can be many minutes apart; every
 * hour that ended in between is judged by the same rule. An hour can become
 * unusual only when a spend entry joins it or when an entry leaves its week,
 * so those instants (and now) are the hours judged, each rounded up to a whole
 * millisecond (now down), the precision of the notice's usage link: the hour
 * judged is then exactly the hour its link and email show. Only hours that
 * ended once the account had a day of history, and, outside an open incident,
 * after the cooldown, count (`notBefore`). The busiest 60 minutes of a week end at a
 * spend entry, or, against the week's start, begin at one; running one-hour
 * sums over the week's entries (read once through the (account_id,
 * created_at) index) give them all. Each judged hour's week is three parts:
 * the hours that ended from 168 hours before now to an hour before `since`,
 * one maximum shared by every judged hour; after that, a running maximum of
 * the hours that ended before the judged hour began; and its oldest hours, a
 * week before the hours judged, which a running maximum taken newest first and
 * shifted forward a week gives.
 *
 * `peak` is the biggest hour judged. Most weeks hold an hour over half of it,
 * which rules every judged hour out; that is asked first, newest hours first
 * (a backward index scan), and stops at the first such hour, so only a real
 * spike reads the whole week. During an incident already reported it rarely
 * rules anything out, so it is skipped. */
async function unusualSpendHour(
  tx: Database,
  accountId: string,
  input: {
    now: string;
    since: string;
    peak: number;
    incidentOpen: boolean;
    firstAt: string;
    lastUnusualAt: string | null;
  },
) {
  const { now, since, peak } = input;
  // Rounded up to a whole millisecond (a no-op when it is one already).
  const ms = (at: SQL) => sql`date_trunc('milliseconds',${at}+interval '999 microseconds')`;
  // An hour needs a day of history before it began and, outside an open
  // incident, must end after the cooldown.
  const notBefore = ms(sql`greatest(${input.firstAt}::timestamptz+interval '25 hours',
    ${input.incidentOpen ? null : input.lastUnusualAt}::timestamptz+interval '24 hours')`);
  if (!input.incidentOpen) {
    const [ordinary] = await rawRows<{ ruled_out: boolean }>(
      tx,
      sql`
    select exists(select 1 from (
      select sum(-amount_micros) over (order by created_at desc range between current row and interval '1 hour' following) as hour
      from credit_ledger_entries where account_id=${accountId}::uuid and amount_micros<0 and type not in (${notSpend()})
        and created_at>=${now}::timestamptz-interval '169 hours' and created_at<${since}::timestamptz-interval '1 hour'
    ) hours where ${UNUSUAL_SPEND_BUSIEST_HOUR_MULTIPLE}::numeric*hour>${peak}::numeric) as ruled_out`,
    );
    if (ordinary?.ruled_out) return null;
  }
  const [row] = await rawRows<{ hour: string; busiest: string; ended_at: string }>(
    tx,
    sql`
    with spend as (
      select created_at,-amount_micros as micros from credit_ledger_entries
      where account_id=${accountId}::uuid and amount_micros<0 and type not in (${notSpend()})
        and created_at>=${since}::timestamptz-interval '169 hours' and created_at<=${now}::timestamptz
      union all select date_trunc('milliseconds',${now}::timestamptz),0
      union all select ${notBefore},0 where ${notBefore}>${since}::timestamptz and ${notBefore}<=${now}::timestamptz
      -- The hours judged, each ending at a whole millisecond: when an entry
      -- joins them, and just after one leaves their week.
      union all select at,0 from (
        select ${ms(sql`created_at`)} as at from credit_ledger_entries
        where account_id=${accountId}::uuid and amount_micros<0 and type not in (${notSpend()})
          and created_at>${since}::timestamptz-interval '1 millisecond' and created_at<=${now}::timestamptz
        union all select ${ms(sql`created_at+interval '169 hours 1 microsecond'`)} from credit_ledger_entries
        where account_id=${accountId}::uuid and amount_micros<0 and type not in (${notSpend()})
          and created_at>=${since}::timestamptz-interval '169 hours 1 millisecond'
          and created_at<${now}::timestamptz-interval '169 hours') instants
      where at>${since}::timestamptz and at<=${now}::timestamptz
    ), hours as (
      select created_at,sum(micros) over (order by created_at range between interval '1 hour' preceding and current row) as hour
      from spend
    ), judged as (
      select created_at,hour,
        max(hour) over (order by created_at range between unbounded preceding and interval '1 hour 1 microsecond' preceding) as near
      from hours where created_at>=${since}::timestamptz-interval '1 hour'
    ), oldest as (
      select created_at+interval '169 hours' as created_at,hour from (
        select created_at,sum(-amount_micros) over (order by created_at range between current row and interval '1 hour' following) as hour
        from credit_ledger_entries where account_id=${accountId}::uuid and amount_micros<0 and type not in (${notSpend()})
          and created_at>=${since}::timestamptz-interval '169 hours' and created_at<=${now}::timestamptz-interval '167 hours') starting
      where created_at<=${now}::timestamptz-interval '168 hours'
      union all select created_at+interval '168 hours',hour from hours
      where created_at>=${since}::timestamptz-interval '168 hours' and created_at<${now}::timestamptz-interval '168 hours'
    ), weeks as (
      select created_at,hour,near,
        max(oldest) over (order by created_at desc,oldest is null rows unbounded preceding) as oldest
      from (select created_at,hour,null::numeric as oldest,near from judged
          where (created_at>${since}::timestamptz or created_at=date_trunc('milliseconds',${now}::timestamptz))
            and created_at=date_trunc('milliseconds',created_at)
        union all select created_at,null,hour,null from oldest) parts
    ), busiest as (
      select created_at,hour,greatest(b.base,coalesce(near,0),coalesce(oldest,0)) as busiest
      from weeks,(select coalesce(max(hour),0) as base from hours
        where created_at>=${now}::timestamptz-interval '168 hours' and created_at<${since}::timestamptz-interval '1 hour') b
      where hour is not null
    )
    select hour::text,busiest::text,created_at::text as ended_at
    from busiest
    where hour>=${UNUSUAL_SPEND_MIN_HOUR_MICROS}::numeric
      and hour>=${UNUSUAL_SPEND_BUSIEST_HOUR_MULTIPLE}::numeric*busiest
      and created_at>=${notBefore}
    order by created_at desc limit 1`,
  );
  return row
    ? { hour: Number(row.hour), busiest: Number(row.busiest), endedAt: row.ended_at }
    : null;
}

/** Sample once per minute, serializing canonical balance and the crossing receipt. */
export async function evaluateBillingCreditAlerts(
  db: Database,
  accountId: string,
): Promise<string[]> {
  return withAccountRls(db, accountId, async (tx) => {
    // Shared: this reads membership (the notice's recipients) against the
    // lifecycle writers, which hold the key exclusively. The account lock and
    // the settings row lock below serialize concurrent evaluations, so this
    // per-minute sample never queues the organization's other readers, such
    // as request authentication and session creation.
    await tx.execute(
      sql`select pg_advisory_xact_lock_shared(hashtextextended(${`organization-membership:${accountId}`},0))`,
    );
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${accountId}))`);
    await tx.execute(
      sql`insert into billing_credit_alert_settings(account_id) values (${accountId}::uuid) on conflict do nothing`,
    );
    const [state] = await rawRows<{
      low_balance_threshold_micros: string;
      low_active: boolean;
      exhausted_active: boolean;
      unusual_active: boolean;
      last_unusual_at: string | null;
      unusual_spend_alerts_enabled: boolean;
      funded: boolean;
      now: string;
      since: string;
      due: boolean;
    }>(
      tx,
      // One clock reading, taken once the row is locked. A first sample
      // starts at its whole millisecond, the end of the only hour it judges.
      sql`select s.*,c.at::text as now,
      greatest(coalesce(s.checked_at,date_trunc('milliseconds',c.at)),
        c.at-${UNUSUAL_SPEND_MAX_LOOKBACK_HOURS}::int*interval '1 hour')::text as since,
      s.checked_at is null or s.checked_at <= c.at-interval '1 minute' as due
      from (select * from billing_credit_alert_settings where account_id=${accountId}::uuid for update) s
      cross join lateral (select clock_timestamp() as at where s.account_id is not null) c`,
    );
    if (!state?.due) return [];
    const unusualEnabled = state.unusual_spend_alerts_enabled !== false;
    // Each part reads only what it needs: the oldest entry and, while the
    // unusual-spend alert is on, the hours since the previous sample, through
    // the (account_id, created_at) ledger index. Funding is searched for only
    // until it is first seen; the ledger is append-only, so it stays seen.
    const [usage] = await rawRows<{
      funded: boolean;
      first_at: string | null;
      peak: string;
      previous: string;
    }>(
      tx,
      sql`
      select ${state.funded === true}::boolean or exists(select 1 from credit_ledger_entries where not ${state.funded === true}::boolean
          and account_id=${accountId}::uuid
          and amount_micros>0 and eligible_model_ids is null
          and type in ('credit_topup','grant','manual_credit_grant','plan_credit_grant')) as funded,
        (select min(created_at) from credit_ledger_entries where account_id=${accountId}::uuid)::text as first_at,
        (select coalesce(max(hour),0) from (
          select created_at,sum(micros) over (order by created_at range between interval '1 hour' preceding and current row) as hour
          from (select created_at,-amount_micros as micros from credit_ledger_entries where ${unusualEnabled}::boolean
              and account_id=${accountId}::uuid and amount_micros<0 and type not in (${notSpend()})
              and created_at>=${state.since}::timestamptz-interval '1 hour' and created_at<=${state.now}::timestamptz
            union all select ${state.since}::timestamptz,0 union all select ${state.now}::timestamptz,0) spend
          -- Every hour judged is at most the hour ending at an entry after
          -- since, at now, or at since itself.
          ) hours where created_at>=${state.since}::timestamptz)::text as peak,
        (select coalesce(sum(-amount_micros),0) from credit_ledger_entries where ${unusualEnabled}::boolean
          and account_id=${accountId}::uuid and amount_micros<0 and type not in (${notSpend()})
          and created_at>=${state.since}::timestamptz-interval '2 hours' and created_at<${state.since}::timestamptz-interval '1 hour')::text as previous`,
    );
    // No usage selector: canonical app-general availability excludes all scoped
    // promotional funding, held legacy grants, pending expiry and applicable debt.
    const availableBalanceMicros = generalAvailableCreditMicros(
      await getBillingBalance(tx, accountId),
    );
    const threshold = Number(state.low_balance_threshold_micros);
    const low = Boolean(usage?.funded) && availableBalanceMicros <= threshold;
    const exhausted = Boolean(usage?.funded) && availableBalanceMicros === 0;
    const historyHours = usage?.first_at
      ? Math.max(0, (Date.parse(state.now) - Date.parse(usage.first_at)) / HOUR_MS - 1)
      : 0;
    // The week matters only when an hour since the previous sample could be
    // unusual and a notice could follow. Every such hour's week holds the hour
    // before `since` minus an hour, so its busiest hour is at least that much:
    // when that is over half the biggest hour since, none is unusual. Steady
    // heavy use therefore never reads the week either. During the cooldown with
    // no incident open, nothing can be sent and nothing is remembered, so the
    // answer cannot matter.
    const peak = Number(usage?.peak ?? 0);
    const cooling =
      !state.unusual_active &&
      state.last_unusual_at !== null &&
      Date.parse(state.now) - Date.parse(state.last_unusual_at) < 24 * HOUR_MS;
    const candidate =
      unusualEnabled &&
      !cooling &&
      historyHours >= UNUSUAL_SPEND_MIN_HISTORY_HOURS &&
      peak >= UNUSUAL_SPEND_MIN_HOUR_MICROS &&
      peak >= UNUSUAL_SPEND_BUSIEST_HOUR_MULTIPLE * Number(usage?.previous ?? 0)
        ? await unusualSpendHour(tx, accountId, {
            now: state.now,
            since: state.since,
            peak,
            incidentOpen: state.unusual_active,
            firstAt: usage!.first_at!,
            lastUnusualAt: state.last_unusual_at,
          })
        : null;
    const unusual =
      candidate !== null &&
      unusualCreditSpend({
        historyHours,
        busiestHourSpendMicros: candidate.busiest,
        lastHourSpendMicros: candidate.hour,
      });
    const ids: string[] = [];
    const enqueue = async (
      kind: BillingCreditNotificationKind,
      details: BillingCreditNotificationDetails,
      createdAt = state.now,
    ) => {
      ids.push(
        await enqueueBillingCreditNotification(tx, {
          accountId,
          operationKey: `crossing:${crypto.randomUUID()}`,
          kind,
          details,
          // The notice's time is the cutoff the spend was measured at: for
          // unusual spend the end of the reported hour, so its usage link and
          // email breakdown cover exactly that hour.
          createdAt,
        }),
      );
    };
    // A jump directly to zero sends only the more useful exhausted notice.
    if (exhausted && !state.exhausted_active)
      await enqueue("exhausted", { availableBalanceMicros, lowBalanceThresholdMicros: threshold });
    else if (low && !state.low_active && !exhausted)
      await enqueue("low_balance", {
        availableBalanceMicros,
        lowBalanceThresholdMicros: threshold,
      });
    const unusualSent =
      unusual &&
      !state.unusual_active &&
      (!state.last_unusual_at ||
        Date.parse(state.now) - Date.parse(state.last_unusual_at) >= 24 * HOUR_MS);
    if (unusualSent)
      await enqueue(
        "unusual_spend",
        {
          availableBalanceMicros,
          lastHourSpendMicros: candidate!.hour,
          baselineHourlySpendMicros: candidate!.busiest,
        },
        candidate!.endedAt,
      );
    await tx.execute(sql`update billing_credit_alert_settings set funded=${Boolean(usage?.funded)},
      low_active=${low},exhausted_active=${exhausted},
      unusual_active=${unusual && (state.unusual_active || unusualSent)},
      last_unusual_at=case when ${unusualSent} then ${state.now}::timestamptz else last_unusual_at end,
      checked_at=${state.now}::timestamptz where account_id=${accountId}::uuid`);
    return ids;
  });
}

const pauseNotices = `${AUTO_TOP_UP_PAUSE_OPERATION_PREFIX}%`;

export async function listBillingCreditNotifications(
  db: Database,
  input: {
    accountId: string;
    subjectId: string;
    /**
     * Leave out notices whose state is over. Used-up and low credits show
     * only for the current incident: while the organization's latest balance
     * check still finds it so (a purchase, plan refill or grant creates no
     * notice of its own), and only the newest crossing, unless a later notice
     * ended it (credits added after low ones; used-up credits after low ones,
     * a low balance after used-up ones). A failed top-up stops showing once a
     * later credit purchase went through; a top-up paused by a refund or
     * dispute once an owner has saved the top-up settings again. The inbox reads
     * this; the billing listing reads every undismissed notice.
     */
    currentOnly?: boolean;
  },
): Promise<BillingCreditNotification[]> {
  const currentOnly = input.currentOnly ?? false;
  return withAccountRls(db, input.accountId, async (tx) => {
    const rows = await rawRows<{
      id: string;
      operation_key: string;
      kind: BillingCreditNotificationKind;
      details: BillingCreditNotificationDetails;
      created_at: string;
      read: boolean;
      personal_workspace_id: string | null;
    }>(
      tx,
      sql`
      select n.id,n.operation_key,n.kind,n.details,n.created_at::text,d.read_at is not null as read,r.personal_workspace_id
      from billing_credit_notifications n join billing_credit_notification_deliveries d on d.notification_id=n.id
      join billing_credit_notification_recipients r on r.account_id=d.account_id and r.subject_id=d.subject_id
      left join billing_credit_alert_settings s on s.account_id=n.account_id
      where n.account_id=${input.accountId}::uuid and d.subject_id=${input.subjectId} and d.dismissed_at is null
      and (not ${currentOnly}::boolean or (
        not (n.kind='exhausted' and (s.exhausted_active is false
          or exists(select 1 from billing_credit_notifications l where l.account_id=n.account_id
            and l.kind in ('exhausted','low_balance') and (l.created_at,l.id)>(n.created_at,n.id))))
        and not (n.kind='low_balance' and (s.low_active is false
          or exists(select 1 from billing_credit_notifications l where l.account_id=n.account_id
            and l.kind in ('low_balance','exhausted','topup_success') and (l.created_at,l.id)>(n.created_at,n.id))))
        and not (n.kind='topup_failed' and case when n.operation_key like ${pauseNotices}
          then exists(select 1 from billing_auto_top_up_settings t
            where t.account_id=n.account_id and t.consent_at>n.created_at)
          else exists(select 1 from credit_ledger_entries e
            where e.account_id=n.account_id and e.type='credit_topup' and e.amount_micros>0
            and e.eligible_model_ids is null and e.created_at>n.created_at) end)))
      order by n.created_at desc,n.id desc limit 100`,
    );
    return rows.map((row) => {
      const pauseReason = autoTopUpPauseCause(row.operation_key);
      return {
        id: row.id,
        accountId: input.accountId,
        kind: row.kind,
        eventType: `billing.credits.${row.kind}`,
        details: row.details,
        createdAt: new Date(row.created_at).toISOString(),
        ...(pauseReason ? { pauseReason } : {}),
        read: row.read,
        action: {
          label: "Manage billing",
          path: billingCreditActionPath(row.personal_workspace_id),
        },
      };
    });
  });
}

export async function markBillingCreditNotificationRead(
  db: Database,
  input: { accountId: string; subjectId: string; notificationId: string },
): Promise<void> {
  await withAccountRls(db, input.accountId, async (tx) => {
    await tx.execute(sql`update billing_credit_notification_deliveries d set read_at=coalesce(read_at,clock_timestamp())
      where d.account_id=${input.accountId}::uuid and d.subject_id=${input.subjectId} and d.notification_id=${input.notificationId}::uuid
      and exists(select 1 from billing_credit_notification_recipients r where r.account_id=d.account_id and r.subject_id=d.subject_id)`);
  });
}

/**
 * Dismisses a notice for its recipient, with every earlier notice of the same
 * kind: the inbox shows repeats as one row, so dismissing the row clears the
 * repeats it stood for. Dismissing a notice that resolves earlier ones
 * (credits added after a failed, not paused, top-up or low credits; a low, non-zero
 * balance after used-up credits; used-up credits after low credits)
 * also dismisses the earlier notices it resolved, so they never return; this
 * mirrors RESOLVED_BY in @opengeni/react's inbox-billing. A later repeat still
 * arrives. Dismissed notices are read.
 */
export async function dismissBillingCreditNotification(
  db: Database,
  input: { accountId: string; subjectId: string; notificationId: string },
): Promise<void> {
  await withAccountRls(db, input.accountId, async (tx) => {
    await tx.execute(sql`update billing_credit_notification_deliveries d
      set dismissed_at=coalesce(d.dismissed_at,clock_timestamp()),read_at=coalesce(d.read_at,clock_timestamp())
      from billing_credit_notifications n,billing_credit_notifications target
      where target.account_id=${input.accountId}::uuid and target.id=${input.notificationId}::uuid
      and exists(select 1 from billing_credit_notification_deliveries t
        where t.account_id=target.account_id and t.notification_id=target.id and t.subject_id=${input.subjectId})
      and n.account_id=target.account_id and (n.created_at,n.id)<=(target.created_at,target.id)
      and (n.kind=target.kind
        or (target.kind='topup_success' and n.kind in ('topup_failed','low_balance')
          and n.operation_key not like ${pauseNotices})
        or (target.kind='low_balance' and n.kind='exhausted')
        or (target.kind='exhausted' and n.kind='low_balance'))
      and d.account_id=n.account_id and d.notification_id=n.id and d.subject_id=${input.subjectId} and d.dismissed_at is null
      and exists(select 1 from billing_credit_notification_recipients r where r.account_id=d.account_id and r.subject_id=d.subject_id)`);
  });
}

export type BillingCreditEmailMessage = {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
};
export function billingCreditActionPath(personalWorkspaceId: string | null): string {
  return personalWorkspaceId
    ? `/workspaces/${encodeURIComponent(personalWorkspaceId)}/organization?section=billing`
    : "/billing";
}
/** The organization billing page opened on one workspace's budget and usage,
 * when the recipient has a workspace to anchor the organization page. */
export function billingCreditWorkspacePath(
  personalWorkspaceId: string | null,
  workspaceId: string,
): string | null {
  return personalWorkspaceId
    ? `${billingCreditActionPath(personalWorkspaceId)}&workspace=${encodeURIComponent(workspaceId)}`
    : null;
}
export type BillingCreditMessageContext = {
  /** Display name of the organization, null when unavailable. */
  organizationName: string | null;
  workspacePath: (workspaceId: string) => string | null;
  /** The usage view that explains a usage notice; null for other kinds or without a workspace. */
  usagePath: string | null;
  /** Where the notice's window spend went, for kinds that show it. */
  spend: BillingCreditSpend | null;
  /** Why automatic top-up was paused, null for every other notice. */
  pauseReason: AutoTopUpPauseCause | null;
};
export type BillingCreditDeliveryClaim = {
  id: string;
  accountId: string;
  claimId: string;
  subjectId: string;
  email: string;
  message: BillingCreditEmailMessage;
};

/** Claims commit before I/O. Stable key + immutable payload + provider scope and
 * retention deadline make crash recovery safe; expired ambiguity is never resent. */
export async function claimBillingCreditNotification(
  db: Database,
  input: {
    accountId: string;
    sender: string;
    providerScope: string;
    retentionSeconds: number;
    message: (
      kind: BillingCreditNotificationKind,
      details: BillingCreditNotificationDetails,
      email: string,
      actionPath: string,
      context: BillingCreditMessageContext,
    ) => BillingCreditEmailMessage;
  },
): Promise<BillingCreditDeliveryClaim | null> {
  return withAccountRls(db, input.accountId, async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`organization-membership:${input.accountId}`},0))`,
    );
    const [row] = await rawRows<{
      id: string;
      operation_key: string;
      subject_id: string;
      email: string | null;
      kind: BillingCreditNotificationKind;
      details: BillingCreditNotificationDetails;
      message: BillingCreditEmailMessage | null;
      provider_scope: string | null;
      live_email: string | null;
      personal_workspace_id: string | null;
      organization_name: string | null;
      notification_created_at: string;
      notification_minute: string;
    }>(
      tx,
      sql`
      select d.*,n.operation_key,n.kind,n.details,r.personal_workspace_id,case when u.email_verified and lower(u.email) not like '%@passkey.invalid' then u.email end as live_email,
        (select a.name from managed_accounts a where a.id=d.account_id) as organization_name,
        n.created_at::text as notification_created_at,
        to_char(n.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as notification_minute
      from billing_credit_notification_deliveries d join billing_credit_notifications n on n.id=d.notification_id
      left join billing_credit_notification_recipients r on r.account_id=d.account_id and r.subject_id=d.subject_id
      left join auth_users u on r.subject_id='user:' || u.id
      where d.account_id=${input.accountId}::uuid and d.status in ('pending','failed','sending','outcome_unknown')
        and d.next_attempt_at<=clock_timestamp() and (d.lease_until is null or d.lease_until<=clock_timestamp())
        and (d.first_attempt_at is null or d.retry_before>clock_timestamp()+interval '30 seconds')
      order by d.next_attempt_at,d.id limit 1 for update of d skip locked`,
    );
    if (!row) return null;
    if (
      !row.live_email ||
      (row.message &&
        (row.live_email !== row.email ||
          row.provider_scope !== input.providerScope ||
          row.message.from !== input.sender))
    ) {
      await tx.execute(
        sql`update billing_credit_notification_deliveries set status='suppressed',error_class='recipient_or_transport_changed' where id=${row.id}::uuid`,
      );
      return null;
    }
    let message = row.message;
    if (!message) {
      const windowHours = BILLING_CREDIT_SPEND_WINDOW_HOURS[row.kind];
      message = input.message(
        row.kind,
        row.details,
        row.live_email,
        billingCreditActionPath(row.personal_workspace_id),
        {
          organizationName: row.organization_name,
          workspacePath: (workspaceId) =>
            billingCreditWorkspacePath(row.personal_workspace_id, workspaceId),
          usagePath:
            row.personal_workspace_id && isBillingCreditUsageKind(row.kind)
              ? billingCreditUsagePath(row.personal_workspace_id, {
                  kind: row.kind,
                  createdAt: row.notification_minute,
                })
              : null,
          spend: windowHours
            ? await billingCreditSpendBreakdown(tx, {
                accountId: input.accountId,
                end: row.notification_created_at,
                windowHours,
              })
            : null,
          pauseReason: autoTopUpPauseCause(row.operation_key),
        },
      );
    }
    const claimId = crypto.randomUUID();
    await tx.execute(sql`update billing_credit_notification_deliveries set status='sending',claim_id=${claimId}::uuid,
      lease_until=clock_timestamp()+interval '1 minute',email=${row.live_email},message=${JSON.stringify(message)}::jsonb,
      provider_scope=coalesce(provider_scope,${input.providerScope}),
      retry_before=coalesce(retry_before,clock_timestamp()+${Math.max(0, Math.min(86400, input.retentionSeconds))}*interval '1 second'),
      first_attempt_at=coalesce(first_attempt_at,clock_timestamp()),attempt_count=attempt_count+1 where id=${row.id}::uuid`);
    return {
      id: row.id,
      accountId: input.accountId,
      claimId,
      subjectId: row.subject_id,
      email: row.live_email,
      message,
    };
  });
}

/** Hold the canonical membership fence through dispatch admission and bounded
 * waiting. A revocation committed before this fence prevents I/O; an admitted
 * transport may still finish after the caller stops waiting. */
export async function withBillingCreditDeliveryAuthority<T>(
  db: Database,
  claim: BillingCreditDeliveryClaim,
  send: () => Promise<T>,
): Promise<T | null> {
  return withAccountRls(db, claim.accountId, async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`organization-membership:${claim.accountId}`},0))`,
    );
    const [valid] = await rawRows<{ id: string; retry_allowed: boolean }>(
      tx,
      sql`select d.id,(d.attempt_count=1 or d.retry_before>clock_timestamp()+interval '30 seconds') as retry_allowed
      from billing_credit_notification_deliveries d
      join billing_credit_notification_recipients r on r.account_id=d.account_id and r.subject_id=d.subject_id
      join auth_users u on r.subject_id='user:' || u.id
      where d.id=${claim.id}::uuid and d.claim_id=${claim.claimId}::uuid and d.status='sending'
        and d.lease_until>clock_timestamp() and u.email=${claim.email} and u.email_verified`,
    );
    if (!valid) return null;
    if (!valid.retry_allowed) {
      // A claimed retry may wait behind a membership operation or a busy pool.
      // Preserve ambiguity rather than sending after the provider forgets its
      // key. The caller's later settlement cannot replace this terminal fence.
      await tx.execute(sql`update billing_credit_notification_deliveries set status='outcome_unknown',
        lease_until=null,error_class='idempotency_window_expired'
        where id=${claim.id}::uuid and claim_id=${claim.claimId}::uuid and status='sending'`);
      return null;
    }
    return send();
  });
}

export async function settleBillingCreditNotification(
  db: Database,
  claim: BillingCreditDeliveryClaim,
  result: {
    status: "sent" | "failed" | "outcome_unknown" | "suppressed";
    providerMessageId?: string | null;
    errorClass?: string;
  },
): Promise<void> {
  await withAccountRls(db, claim.accountId, async (tx) => {
    await tx.execute(sql`update billing_credit_notification_deliveries set status=${result.status},lease_until=null,
      next_attempt_at=clock_timestamp()+interval '5 minutes',provider_message_id=${result.providerMessageId ?? null},error_class=${result.errorClass ?? null}
      where account_id=${claim.accountId}::uuid and id=${claim.id}::uuid and claim_id=${claim.claimId}::uuid and status='sending'`);
  });
}
