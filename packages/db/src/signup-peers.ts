/**
 * Stored signups grouped the way the rules (signup-rules.ts) read them. The
 * service and the replay share this.
 */
import { PROMOTION_DETECTOR_ACTOR, type SignupNetworkVelocitySettings } from "./signup-network";
import type { SignupDecision, SignupPeers, SignupRecord, SignupRuleSettings } from "./signup-rules";

export type SignupHistoryEntry = SignupDecision & {
  actor: string;
  ruleId: string;
  at: number;
  settingsRevision: number | null;
};

export type StoredSignup = {
  record: SignupRecord;
  /** Oldest first. */
  history: SignupHistoryEntry[];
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

/** An open automatic card request counts like the hold it stands for (migration 2161). */
export const countedDecision = (entry: SignupHistoryEntry): string =>
  entry.decision === "verification_required" && entry.actor === PROMOTION_DETECTOR_ACTOR
    ? "held"
    : entry.decision;

export const setUpAt = (record: SignupRecord) =>
  record.network?.setUpAt ?? record.ownerSetUpAt ?? record.mail?.setUpAt ?? null;

/** The stored signups by the keys the rules group on, as they stood at a time. */
export function signupPeersAt(
  subjects: readonly StoredSignup[],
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
  return (at, decisionOf = countedDecision) => {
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
export function recordAt(record: SignupRecord, at: number): SignupRecord {
  if (!record.mail?.firstAdmittedAt || record.mail.firstAdmittedAt <= at) return record;
  return { ...record, mail: { ...record.mail, firstAdmittedAt: null } };
}
