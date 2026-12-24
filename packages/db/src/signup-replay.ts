/**
 * Replays the signup rules (signup-rules.ts) on the stored signups and compares
 * the result with the decisions the database made, to measure how many real
 * customers a rule stops. Reads only: one owner transaction that is always
 * rolled back. The report holds counts, never an organization, address or
 * domain.
 */
import { sql } from "drizzle-orm";
import type { Database } from "./database";
import { rawRows } from "./database";
import { signupMailDomainKind, type SignupMailDomainKind } from "./signup-mail-domains";
import {
  readSignupNetworkVelocitySettings,
  type SignupNetworkVelocitySettings,
} from "./signup-network";
import {
  emailCluster,
  signupRuleMatches,
  SIGNUP_RULE_EVALUATION_WINDOW,
  type SignupDecision,
  type SignupPeers,
  type SignupRecord,
  type SignupRuleMatch,
  type SignupRuleSettings,
} from "./signup-rules";

const DETECTOR = "service:promotion-detector";
const SIGNUP_POLICIES: readonly string[] = [
  "ip-velocity-v1",
  "denied-network-v1",
  "email-cluster-v1",
];
/** Automatic holds a verified card never clears (migration 2161). */
const CARD_NEVER_CLEARS: readonly string[] = ["farm-signals-v1", "linked-owner-v1"];

export type SignupHistoryEntry = SignupDecision & {
  actor: string;
  ruleId: string;
  at: number;
  settingsRevision: number | null;
};

export type SignupReplaySubject = {
  record: SignupRecord;
  /** False when the organization is gone: it still counts as a peer. */
  exists: boolean;
  /** The mail domain's class by this release's lists, null without an address. */
  currentMailKind: SignupMailDomainKind | null;
  /** Oldest first. */
  history: SignupHistoryEntry[];
  paying: boolean;
  boughtCredit: boolean;
  verifiedCard: boolean;
};

export type SignupReplaySnapshot = {
  settings: SignupRuleSettings;
  now: number;
  subjects: SignupReplaySubject[];
};

/** What is known today about a group of organizations. */
export type SignupReplayGroup = {
  organizations: number;
  paying: number;
  boughtCredit: number;
  verifiedCard: number;
  /** Admitted at least one model call. A held organization seldom could. */
  usedModel: number;
  operatorReleased: number;
  operatorDenied: number;
  /** Paying, bought credit or released by an operator, and not denied: a hold here was wrong. */
  realCustomers: number;
};

export type SignupReplayReport = {
  schemaVersion: 1;
  settings: SignupRuleSettings;
  replayedAt: string;
  stored: {
    organizations: number;
    withNetwork: number;
    withSignIns: number;
    withMailDomain: number;
    oldestSetUpAt: string | null;
  };
  /** Every replayed organization, to compare the groups below with. */
  all: SignupReplayGroup;
  /** Organizations at least one enforced rule holds. */
  held: SignupReplayGroup;
  /** The same by the rule that holds; an organization can be in several. */
  heldByRule: Record<string, SignupReplayGroup>;
  /** Rules that match but only observe. */
  observedByRule: Record<string, SignupReplayGroup>;
  /** The replay against the first hold these rules placed at the time. */
  comparedWithStored: {
    sameRule: number;
    otherRule: number;
    /** Held in the replay, but another rule or an operator had decided before. */
    replayOnlyDecidedOtherwise: number;
    replayOnly: number;
    storedOnly: number;
    /** Of otherRule, replayOnly and storedOnly: stored under other settings. */
    underOtherSettings: number;
  };
  /**
   * With "a verified card clears an automatic hold" switched on: an
   * unanswered card request no longer counts against others on its network.
   */
  withCardClearing: { held: number; noLongerHeld: number };
  /** Mail domains whose stored class differs from this release's lists. */
  mailDomainClasses: { compared: number; different: number };
};

export function signupRuleSettings(settings: SignupNetworkVelocitySettings): SignupRuleSettings {
  return {
    revision: settings.revision,
    mode: settings.mode,
    windowHours: settings.windowHours,
    exactHoldThreshold: settings.exactHoldThreshold,
    prefixHoldThreshold: settings.prefixHoldThreshold,
    deniedNetworkMode: settings.deniedNetworkMode ?? "off",
    signInNetworkMode: settings.signInNetworkMode ?? "off",
    emailDomainMode: settings.emailDomainMode ?? "observe",
    emailDomainHoldThreshold: settings.emailDomainHoldThreshold ?? 3,
    emailDomainWindowMinutes: settings.emailDomainWindowMinutes ?? 60,
    burstMode: settings.burstMode ?? "enforce",
    burstHoldThreshold: settings.burstHoldThreshold ?? 4,
    burstWindowSeconds: settings.burstWindowSeconds ?? 10,
    deniedDomainMode: settings.deniedDomainMode ?? "enforce",
    deniedDomainHoldThreshold: settings.deniedDomainHoldThreshold ?? 2,
    deniedDomainLookbackDays: settings.deniedDomainLookbackDays ?? 30,
    disposableMailMode: settings.disposableMailMode ?? "enforce",
    slowDomainMode: settings.slowDomainMode ?? "enforce",
    slowDomainHoldThreshold: settings.slowDomainHoldThreshold ?? 3,
    slowDomainWindowHours: settings.slowDomainWindowHours ?? 24,
  };
}

const setUpAt = (record: SignupRecord) =>
  record.network?.setUpAt ?? record.ownerSetUpAt ?? record.mail?.setUpAt ?? null;

/** The stored signups by the keys the rules group on, as they stood at a time. */
export function signupPeersAt(
  subjects: readonly SignupReplaySubject[],
): (at: number, decisionOf?: (entry: SignupHistoryEntry) => string) => SignupPeers {
  const group = () => new Map<string, SignupRecord[]>();
  const [addresses, prefixes, signIns, domains] = [group(), group(), group(), group()];
  const add = (map: Map<string, SignupRecord[]>, key: string, record: SignupRecord) => {
    const known = map.get(key);
    if (known) known.push(record);
    else map.set(key, [record]);
  };
  const history = new Map<string, SignupHistoryEntry[]>();
  const mails: SignupRecord[] = [];
  for (const { record, history: entries } of subjects) {
    if (record.network) {
      add(addresses, record.network.addressHash, record);
      add(prefixes, record.network.prefixHash, record);
    }
    for (const seen of record.signIns) add(signIns, seen.addressHash, record);
    if (record.mail) mails.push(record);
    if (record.mail?.domainHash) add(domains, record.mail.domainHash, record);
    if (entries.length > 0) history.set(record.accountId, entries);
  }
  mails.sort((a, b) => a.mail!.setUpAt - b.mail!.setUpAt);
  const firstFrom = (time: number) => {
    let low = 0;
    let high = mails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (mails[middle]!.mail!.setUpAt < time) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  return (at, decisionOf = (entry) => entry.decision) => {
    const known = (records: readonly SignupRecord[] | undefined) =>
      (records ?? []).filter((record) => (setUpAt(record) ?? at) <= at);
    return {
      byAddress: (hash) => known(addresses.get(hash)),
      byPrefix: (hash) => known(prefixes.get(hash)),
      bySignInAddress: (hash) => known(signIns.get(hash)),
      byDomain: (hash) => known(domains.get(hash)).map((record) => recordAt(record, at)),
      setUpBetween: (from, to) => mails.slice(firstFrom(from), firstFrom(Math.min(to, at) + 1)),
      decision: (accountId) => {
        const entry = history
          .get(accountId)
          ?.filter((candidate) => candidate.at <= at)
          .at(-1);
        return entry ? { decision: decisionOf(entry), policyVersion: entry.policyVersion } : null;
      },
    };
  };
}

/** The record without a first model call that came later. */
function recordAt(record: SignupRecord, at: number): SignupRecord {
  if (!record.mail?.firstAdmittedAt || record.mail.firstAdmittedAt <= at) return record;
  return { ...record, mail: { ...record.mail, firstAdmittedAt: null } };
}

/**
 * The rules that match an organization at the end of its evaluation, plus the
 * slow domain rule at the moment its group was full: that one ends once a
 * member works, while the others only grow.
 */
function replayOne(
  settings: SignupRuleSettings,
  record: SignupRecord,
  peersAt: (at: number) => SignupPeers,
  now: number,
): SignupRuleMatch[] {
  const start = setUpAt(record);
  if (start === null) return [];
  const end = Math.min(now, start + SIGNUP_RULE_EVALUATION_WINDOW);
  const matches = signupRuleMatches(settings, recordAt(record, end), peersAt(end), end);
  const { mail } = record;
  if (
    settings.slowDomainMode === "enforce" &&
    mail?.domainHash &&
    !matches.some((match) => match.policyVersion === "email-cluster-v1" && match.hold)
  ) {
    const reach = mail.setUpAt + settings.slowDomainWindowHours * 3_600_000_000;
    const moments = peersAt(end)
      .byDomain(mail.domainHash)
      .map((peer) => peer.mail!.setUpAt)
      .filter((time) => time >= mail.setUpAt && time <= reach)
      .sort((a, b) => a - b);
    for (const moment of moments) {
      const match = emailCluster(settings, recordAt(record, moment), peersAt(moment), moment);
      if (match?.hold) {
        return [...matches.filter((other) => other.policyVersion !== match.policyVersion), match];
      }
      if (Number(match?.evidence.slowDomainGroupSize ?? 0) >= settings.slowDomainHoldThreshold)
        break;
    }
  }
  return matches;
}

function emptyGroup(): SignupReplayGroup {
  return {
    organizations: 0,
    paying: 0,
    boughtCredit: 0,
    verifiedCard: 0,
    usedModel: 0,
    operatorReleased: 0,
    operatorDenied: 0,
    realCustomers: 0,
  };
}

function count(group: SignupReplayGroup, subject: SignupReplaySubject): void {
  const latest = subject.history.at(-1);
  const operator = latest?.actor.startsWith("operator:") ? latest.decision : null;
  const released = operator === "eligible";
  const denied = latest?.decision === "denied";
  group.organizations += 1;
  if (subject.paying) group.paying += 1;
  if (subject.boughtCredit) group.boughtCredit += 1;
  if (subject.verifiedCard) group.verifiedCard += 1;
  if (subject.record.mail?.firstAdmittedAt) group.usedModel += 1;
  if (released) group.operatorReleased += 1;
  if (denied) group.operatorDenied += 1;
  if (!denied && (subject.paying || subject.boughtCredit || released)) group.realCustomers += 1;
}

export function replaySignups(snapshot: SignupReplaySnapshot): SignupReplayReport {
  const { settings, now, subjects } = snapshot;
  const replayed = subjects.filter((subject) => subject.exists && setUpAt(subject.record) !== null);
  const peersAt = signupPeersAt(subjects);
  const asCardRequest = (entry: SignupHistoryEntry) =>
    entry.decision === "held" &&
    entry.actor === DETECTOR &&
    !CARD_NEVER_CLEARS.includes(entry.policyVersion)
      ? "verification_required"
      : entry.decision;
  const times = replayed.map((subject) => setUpAt(subject.record)!);
  const oldest = times.reduce((least, time) => Math.min(least, time), Infinity);
  const report: SignupReplayReport = {
    schemaVersion: 1,
    settings,
    replayedAt: new Date(now / 1000).toISOString(),
    stored: {
      organizations: replayed.length,
      withNetwork: replayed.filter(({ record }) => record.network).length,
      withSignIns: replayed.filter(({ record }) => record.signIns.length > 0).length,
      withMailDomain: replayed.filter(({ record }) => record.mail).length,
      oldestSetUpAt: times.length > 0 ? new Date(oldest / 1000).toISOString() : null,
    },
    all: emptyGroup(),
    held: emptyGroup(),
    heldByRule: {},
    observedByRule: {},
    comparedWithStored: {
      sameRule: 0,
      otherRule: 0,
      replayOnlyDecidedOtherwise: 0,
      replayOnly: 0,
      storedOnly: 0,
      underOtherSettings: 0,
    },
    withCardClearing: { held: 0, noLongerHeld: 0 },
    mailDomainClasses: { compared: 0, different: 0 },
  };
  const compared = report.comparedWithStored;
  for (const subject of replayed) {
    const { record, history } = subject;
    count(report.all, subject);
    if (record.mail && subject.currentMailKind) {
      report.mailDomainClasses.compared += 1;
      if (record.mail.kind !== subject.currentMailKind) report.mailDomainClasses.different += 1;
    }
    const matches = replayOne(settings, record, peersAt, now);
    for (const match of matches) {
      const byRule = match.hold ? report.heldByRule : report.observedByRule;
      count((byRule[match.ruleId] ??= emptyGroup()), subject);
    }
    const holds = matches.filter((match) => match.hold);
    if (holds.length > 0) {
      count(report.held, subject);
      const still = replayOne(settings, record, (at) => peersAt(at, asCardRequest), now);
      report.withCardClearing[still.some((match) => match.hold) ? "held" : "noLongerHeld"] += 1;
    }
    const stored = history.find(
      (entry) =>
        entry.actor === DETECTOR &&
        (entry.decision === "held" || entry.decision === "verification_required") &&
        SIGNUP_POLICIES.includes(entry.policyVersion),
    );
    if (!stored) {
      if (holds.length > 0)
        compared[history.length > 0 ? "replayOnlyDecidedOtherwise" : "replayOnly"] += 1;
    } else if (holds.some((match) => match.ruleId === stored.ruleId)) compared.sameRule += 1;
    else {
      compared[holds.length > 0 ? "otherRule" : "storedOnly"] += 1;
      if (stored.settingsRevision !== settings.revision) compared.underOtherSettings += 1;
    }
  }
  return report;
}

class RolledBack extends Error {
  constructor(readonly snapshot: SignupReplaySnapshot) {
    super("rolled back read");
  }
}

/** Everything the replay needs. Owner connection only; always rolled back. */
export async function readSignupReplaySnapshot(ownerDb: Database): Promise<SignupReplaySnapshot> {
  try {
    await ownerDb.transaction(async (transaction) => {
      const tx = transaction as unknown as Database;
      await rawRows(tx, sql`set transaction isolation level repeatable read`);
      await rawRows(tx, sql`set local statement_timeout = '60s'`);
      await rawRows(
        tx,
        sql`select set_config('opengeni.session_variable_set_attachments_v1', '1', true)`,
      );
      // The owner's read-only view across organizations, for this transaction.
      await rawRows(
        tx,
        sql`select opengeni_private.open_session_tenancy_fence_inventory(session_tenancy_fence_target_schema())`,
      );
      throw new RolledBack(await readSnapshot(tx));
    });
  } catch (error) {
    if (error instanceof RolledBack) return error.snapshot;
    throw error;
  }
  throw new Error("the signup replay read did not roll back");
}

async function readSnapshot(tx: Database): Promise<SignupReplaySnapshot> {
  const micros = (column: string) => sql.raw(`(extract(epoch from ${column}) * 1000000)::bigint`);
  const target = sql`session_tenancy_fence_target_schema()::regnamespace::text`;
  const time = (value: unknown) => (value === null ? null : Number(value));
  const settings = signupRuleSettings(await readSignupNetworkVelocitySettings(tx));
  const [clock] = await rawRows<{ now: string }>(
    tx,
    sql`select ${micros("transaction_timestamp()")} as now`,
  );
  const subjects = new Map<string, SignupReplaySubject>();
  const subject = (accountId: string) => {
    let known = subjects.get(accountId);
    if (!known) {
      known = {
        record: { accountId, network: null, ownerSetUpAt: null, signIns: [], mail: null },
        exists: false,
        currentMailKind: null,
        history: [],
        paying: false,
        boughtCredit: false,
        verifiedCard: false,
      };
      subjects.set(accountId, known);
    }
    return known;
  };
  type Row = { account_id: string } & Record<string, unknown>;

  for (const row of await rawRows<Row>(
    tx,
    sql`select account_id::text as account_id, address_hash, prefix_hash,
        ${micros("set_up_at")} as set_up_at
      from opengeni_private.signup_network_sources where data_schema = ${target}`,
  )) {
    subject(row.account_id).record.network = {
      addressHash: String(row.address_hash),
      prefixHash: String(row.prefix_hash),
      setUpAt: Number(row.set_up_at),
    };
  }
  for (const row of await rawRows<Row>(
    tx,
    sql`select account_id::text as account_id, ${micros("set_up_at")} as set_up_at
      from opengeni_private.signup_network_owner_setups where data_schema = ${target}`,
  )) {
    subject(row.account_id).record.ownerSetUpAt = Number(row.set_up_at);
  }
  for (const row of await rawRows<Row>(
    tx,
    sql`select account_id::text as account_id, address_hash,
        ${micros("first_seen_at")} as first_seen_at, ${micros("last_seen_at")} as last_seen_at
      from opengeni_private.signup_network_owner_addresses where data_schema = ${target}`,
  )) {
    subject(row.account_id).record.signIns.push({
      addressHash: String(row.address_hash),
      firstSeenAt: Number(row.first_seen_at),
      lastSeenAt: Number(row.last_seen_at),
    });
  }
  for (const row of await rawRows<Row>(
    tx,
    sql`select m.account_id::text as account_id, m.owner_auth_user_id, m.domain_kind,
        m.domain_hash, m.provider_hash, m.mail_signal,
        ${micros("m.set_up_at")} as set_up_at, ${micros("m.first_admitted_at")} as first_admitted_at,
        nullif(split_part(u.email, '@', 2), '') as domain
      from opengeni_private.signup_owner_email_domains m
      left join auth_users u on u.id = m.owner_auth_user_id
      where m.data_schema = ${target}`,
  )) {
    const known = subject(row.account_id);
    known.record.mail = {
      ownerAuthUserId: row.owner_auth_user_id as string | null,
      kind: row.domain_kind as SignupMailDomainKind,
      domainHash: row.domain_hash as string | null,
      providerHash: row.provider_hash as string | null,
      signal: row.mail_signal as "disposable" | "clear" | null,
      setUpAt: Number(row.set_up_at),
      firstAdmittedAt: time(row.first_admitted_at),
    };
    // Only the class is kept; the domain goes no further.
    if (row.domain) known.currentMailKind = signupMailDomainKind(String(row.domain));
  }
  for (const row of await rawRows<Row>(
    tx,
    sql`select account_id::text as account_id, decision, actor, policy_version, rule_id,
        ${micros("updated_at")} as at, evidence->>'settingsRevision' as settings_revision
      from opengeni_private.promotion_decision_history where data_schema = ${target}
      order by account_id, revision`,
  )) {
    // Decisions on organizations without a stored signup have no part here.
    subjects.get(row.account_id)?.history.push({
      decision: String(row.decision),
      actor: String(row.actor),
      policyVersion: String(row.policy_version),
      ruleId: String(row.rule_id),
      at: Number(row.at),
      settingsRevision: time(row.settings_revision),
    });
  }
  for (const row of await rawRows<Row>(
    tx,
    sql`select a.id::text as account_id,
        exists (select 1 from organization_plans plan where plan.account_id = a.id
          and (plan.stripe_subscription_id is not null or plan.plan_key = 'enterprise'
            or (plan.plan_key <> 'free' and plan.status in ('active', 'trialing', 'past_due')))) as paying,
        exists (select 1 from credit_ledger_entries entry where entry.account_id = a.id
          and entry.type = 'credit_topup' and entry.amount_micros > 0) as bought_credit,
        exists (select 1 from billing_card_verifications card where card.account_id = a.id) as verified_card
      from managed_accounts a
      where a.id in (
        select account_id from opengeni_private.signup_network_sources where data_schema = ${target}
        union select account_id from opengeni_private.signup_network_owner_setups where data_schema = ${target}
        union select account_id from opengeni_private.signup_owner_email_domains where data_schema = ${target})`,
  )) {
    const known = subject(row.account_id);
    known.exists = true;
    known.paying = row.paying === true;
    known.boughtCredit = row.bought_credit === true;
    known.verifiedCard = row.verified_card === true;
  }
  return { settings, now: Number(clock!.now), subjects: [...subjects.values()] };
}

/** Counts only. Owner connection only; writes nothing. */
export async function replayStoredSignups(ownerDb: Database): Promise<SignupReplayReport> {
  return replaySignups(await readSignupReplaySnapshot(ownerDb));
}
