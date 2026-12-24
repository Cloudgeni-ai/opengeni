/**
 * The signup rules as pure functions: network velocity (migrations 1354 and
 * 1471), denied network (1368, 1375) and email clusters (1489, 1493). They
 * read stored facts and answer whether a rule matches, whether it holds and
 * with which evidence. They read no clock and no database.
 *
 * signup-decisions.ts applies them for the service. The database routines decide
 * where it can't; signup-rules-postgres.test.ts runs both on the same signups
 * and requires the same evidence and the same holds.
 *
 * Times are whole microseconds since 1970, the precision of the stored times.
 */
import type { SignupMailDomainKind } from "./signup-mail-domains";

export type SignupRuleMode = "off" | "observe" | "enforce";

export type SignupRuleSettings = {
  revision: number;
  mode: SignupRuleMode;
  windowHours: number;
  exactHoldThreshold: number;
  prefixHoldThreshold: number | null;
  deniedNetworkMode: SignupRuleMode;
  signInNetworkMode: SignupRuleMode;
  emailDomainMode: SignupRuleMode;
  emailDomainHoldThreshold: number;
  emailDomainWindowMinutes: number;
  burstMode: SignupRuleMode;
  burstHoldThreshold: number;
  burstWindowSeconds: number;
  deniedDomainMode: SignupRuleMode;
  deniedDomainHoldThreshold: number;
  deniedDomainLookbackDays: number;
  disposableMailMode: SignupRuleMode;
  slowDomainMode: SignupRuleMode;
  slowDomainHoldThreshold: number;
  slowDomainWindowHours: number;
};

/** One self-serve organization as the rules see it. */
export type SignupRecord = {
  accountId: string;
  /** The setup request's network (signup_network_sources). */
  network: { addressHash: string; prefixHash: string; setUpAt: number } | null;
  /** The recorded setup time without a network (signup_network_owner_setups). */
  ownerSetUpAt: number | null;
  /** The owner's sign-in networks (signup_network_owner_addresses). */
  signIns: { addressHash: string; firstSeenAt: number; lastSeenAt: number }[];
  /** The owner's mail domain (signup_owner_email_domains). */
  mail: {
    ownerAuthUserId: string | null;
    kind: SignupMailDomainKind;
    domainHash: string | null;
    providerHash: string | null;
    signal: "disposable" | "clear" | null;
    setUpAt: number;
    firstAdmittedAt: number | null;
  } | null;
};

/** The decision that stood for an organization at the evaluated time. */
export type SignupDecision = { decision: string; policyVersion: string };

/** Other stored signups, by the keys the rules group on. */
export type SignupPeers = {
  byAddress(addressHash: string): readonly SignupRecord[];
  byPrefix(prefixHash: string): readonly SignupRecord[];
  bySignInAddress(addressHash: string): readonly SignupRecord[];
  byDomain(domainHash: string): readonly SignupRecord[];
  /** Mail records set up within the two times, both included. */
  setUpBetween(from: number, to: number): readonly SignupRecord[];
  decision(accountId: string): SignupDecision | null;
};

export type SignupRuleMatch = {
  policyVersion: "ip-velocity-v1" | "denied-network-v1" | "email-cluster-v1";
  ruleId: string;
  /** The rule is enforced and holds the organization. */
  hold: boolean;
  evidence: Record<string, unknown>;
};

const SECOND = 1_000_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A setup is evaluated for this long. */
export const SIGNUP_RULE_EVALUATION_WINDOW = 7 * DAY;
const DENIED_NETWORK_LOOKBACK_DAYS = 90;
/** Groups are read with this bound; a larger group still meets any threshold. */
const GROUP_LIMIT = 501;
const SIGN_IN_NETWORKS = 5;
const SIGN_IN_CANDIDATES = 200;

const iso = (time: number, digits: 16 | 19) =>
  `${new Date(Math.floor(time / 1000)).toISOString().slice(0, digits)}Z`;
const minute = (time: number) => iso(time, 16);
const short = (hash: string | null | undefined) => hash?.slice(0, 16) ?? null;
const within = (time: number, from: number, to: number) => time >= from && time <= to;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const setUpAt = (record: SignupRecord) => record.network?.setUpAt ?? record.ownerSetUpAt;
const setupTimes = (times: number[]) =>
  [...times]
    .sort((a, b) => a - b)
    .slice(0, 20)
    .map(minute);

function due(time: number | null, now: number): time is number {
  return time !== null && time >= now - SIGNUP_RULE_EVALUATION_WINDOW;
}

/** Several new organizations from one network, or whose owners share one. */
export function networkVelocity(
  settings: SignupRuleSettings,
  own: SignupRecord,
  peers: SignupPeers,
  now: number,
): SignupRuleMatch | null {
  const { mode, signInNetworkMode: signInMode, exactHoldThreshold, prefixHoldThreshold } = settings;
  if (mode === "off" && signInMode === "off") return null;
  const setupTime = signInMode === "off" ? (own.network?.setUpAt ?? null) : setUpAt(own);
  if (!due(setupTime, now)) return null;
  const window = settings.windowHours * HOUR;
  const near = (time: number) => within(time, setupTime - window, setupTime + window);

  let exactTimes: number[] = [];
  let prefixCount = 0;
  if (mode !== "off" && own.network) {
    const nearby = (records: readonly SignupRecord[]) =>
      records.map((peer) => peer.network!.setUpAt).filter(near);
    exactTimes = nearby(peers.byAddress(own.network.addressHash))
      .sort((a, b) => a - b)
      .slice(0, GROUP_LIMIT);
    prefixCount = Math.min(nearby(peers.byPrefix(own.network.prefixHash)).length, GROUP_LIMIT);
  }
  const exactCount = exactTimes.length;

  // The largest group of new organizations whose owners signed in from one of
  // this owner's networks around their own setup.
  let signInGroup: string | null = null;
  let signInTimes: number[] = [];
  if (signInMode !== "off" && !(mode === "enforce" && exactCount >= exactHoldThreshold)) {
    const networks = own.signIns
      .filter(
        (seen) => seen.firstSeenAt <= setupTime + window && seen.lastSeenAt >= setupTime - window,
      )
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt || compare(a.addressHash, b.addressHash))
      .slice(0, SIGN_IN_NETWORKS)
      .sort((a, b) => compare(a.addressHash, b.addressHash));
    for (const { addressHash } of networks) {
      const times = peers
        .bySignInAddress(addressHash)
        .map((peer) => ({
          setUpAt: setUpAt(peer),
          seen: peer.signIns.find((signIn) => signIn.addressHash === addressHash)!,
        }))
        .filter(
          ({ seen }) =>
            seen.lastSeenAt >= setupTime - 2 * window && seen.firstSeenAt <= setupTime + 2 * window,
        )
        .sort((a, b) => b.seen.lastSeenAt - a.seen.lastSeenAt)
        .slice(0, SIGN_IN_CANDIDATES)
        .flatMap(({ setUpAt: time, seen }) =>
          time !== null &&
          near(time) &&
          seen.firstSeenAt <= time + window &&
          seen.lastSeenAt >= time - window
            ? [time]
            : [],
        );
      if (signInGroup === null || times.length > signInTimes.length) {
        signInGroup = addressHash;
        signInTimes = times;
      }
    }
  }
  const signInCount = signInTimes.length;
  if (exactCount < 2 && prefixCount < 2 && signInCount < 2) return null;

  const exact = exactCount >= exactHoldThreshold;
  const prefix = prefixHoldThreshold !== null && prefixCount >= prefixHoldThreshold;
  const signIn = signInCount >= exactHoldThreshold;
  const velocityHolds = mode === "enforce" && (exact || prefix);
  const signInHolds = signInMode === "enforce" && signIn;
  // The rule that holds first, then the observed ones.
  const ruleId =
    mode === "enforce" && exact
      ? "ip-velocity-exact-v1"
      : velocityHolds
        ? "ip-velocity-prefix-v1"
        : signInHolds
          ? "ip-velocity-sign-in-v1"
          : exact
            ? "ip-velocity-exact-v1"
            : signIn
              ? "ip-velocity-sign-in-v1"
              : prefix
                ? "ip-velocity-prefix-v1"
                : "ip-velocity-observed-v1";
  return {
    policyVersion: "ip-velocity-v1",
    ruleId,
    hold: velocityHolds || signInHolds,
    evidence: {
      ruleId,
      exactGroupSize: exactCount,
      prefixGroupSize: prefixCount,
      signInGroupSize: signInCount,
      groupSizeAtLeast: Math.max(exactCount, prefixCount, signInCount) >= GROUP_LIMIT,
      exactHoldThreshold,
      prefixHoldThreshold,
      windowHours: settings.windowHours,
      settingsRevision: settings.revision,
      signInNetworkMode: signInMode,
      addressGroup: short(own.network?.addressHash),
      prefixGroup: short(own.network?.prefixHash),
      signInGroup: short(signInGroup),
      setUpAt: minute(setupTime),
      exactGroupSetupTimes: setupTimes(exactTimes),
      signInGroupSetupTimes: setupTimes(signInTimes),
    },
  };
}

/** A network that a denied or held organization used before. */
export function deniedNetwork(
  settings: SignupRuleSettings,
  own: SignupRecord,
  peers: SignupPeers,
  now: number,
): SignupRuleMatch | null {
  const mode = settings.deniedNetworkMode;
  const setupTime = setUpAt(own);
  if (mode === "off" || !due(setupTime, now)) return null;
  const since = setupTime - DENIED_NETWORK_LOOKBACK_DAYS * DAY;
  type Use = { accountId: string; via: "signup" | "sign-in"; at: number };
  const uses: Use[] = [];
  if (own.network) {
    for (const peer of peers.byAddress(own.network.addressHash)) {
      const at = peer.network!.setUpAt;
      if (within(at, since, setupTime)) uses.push({ accountId: peer.accountId, via: "signup", at });
    }
  }
  for (const { addressHash } of own.signIns) {
    for (const peer of peers.bySignInAddress(addressHash)) {
      const seen = peer.signIns.find((signIn) => signIn.addressHash === addressHash)!;
      if (seen.firstSeenAt <= setupTime && seen.lastSeenAt >= since)
        uses.push({
          accountId: peer.accountId,
          via: "sign-in",
          at: Math.min(seen.lastSeenAt, setupTime),
        });
    }
  }
  const flagged = new Map<string, { decision: string; via: Set<string>; at: number }>();
  for (const use of uses) {
    if (use.accountId === own.accountId) continue;
    const decision = peers.decision(use.accountId);
    // A hold this same rule placed never spreads further.
    if (
      decision?.decision !== "denied" &&
      !(decision?.decision === "held" && decision.policyVersion !== "denied-network-v1")
    )
      continue;
    const known = flagged.get(use.accountId);
    if (known) {
      known.via.add(use.via);
      known.at = Math.max(known.at, use.at);
    } else
      flagged.set(use.accountId, {
        decision: decision.decision,
        via: new Set([use.via]),
        at: use.at,
      });
  }
  const matches = [...flagged]
    .sort(([a, one], [b, other]) => other.at - one.at || compare(a, b))
    .slice(0, GROUP_LIMIT);
  if (matches.length === 0) return null;
  const count = (decision: string) =>
    matches.filter(([, match]) => match.decision === decision).length;
  return {
    policyVersion: "denied-network-v1",
    ruleId: "denied-network-exact-v1",
    hold: mode === "enforce",
    evidence: {
      ruleId: "denied-network-exact-v1",
      deniedAccounts: count("denied"),
      heldAccounts: count("held"),
      groupSizeAtLeast: matches.length >= GROUP_LIMIT,
      matchedVia: ["sign-in", "signup"].filter((via) =>
        matches.some(([, match]) => match.via.has(via)),
      ),
      matchedAccountIds: matches.slice(0, 20).map(([accountId]) => accountId),
      lastFlaggedUseAt: minute(matches[0]![1].at),
      lookbackDays: DENIED_NETWORK_LOOKBACK_DAYS,
      mode,
      settingsRevision: settings.revision,
      addressGroup: short(own.network?.addressHash),
      setUpAt: minute(setupTime),
    },
  };
}

/** Disposable mail, bursts, and mail domains shared by farms. */
export function emailCluster(
  settings: SignupRuleSettings,
  own: SignupRecord,
  peers: SignupPeers,
  now: number,
  /** The slow domain rule holds it now: evaluate whatever its age and matches. */
  slowDomainHold = false,
): SignupRuleMatch | null {
  const mail = own.mail;
  const modes = {
    disposable: settings.disposableMailMode,
    denied: settings.deniedDomainMode,
    burst: settings.burstMode,
    slow: settings.slowDomainMode,
    domain: settings.emailDomainMode,
  };
  if (!slowDomainHold && Object.values(modes).every((mode) => mode === "off")) return null;
  if (!mail || mail.kind === "reserved") return null;
  if (!slowDomainHold && !due(mail.setUpAt, now)) return null;
  const around = (records: readonly SignupRecord[], reach: number) =>
    records
      .filter((peer) => within(peer.mail!.setUpAt, mail.setUpAt - reach, mail.setUpAt + reach))
      .sort((a, b) => a.mail!.setUpAt - b.mail!.setUpAt)
      .slice(0, GROUP_LIMIT);
  // One person's additional organizations count once.
  const owners = (records: readonly SignupRecord[]) =>
    new Set(records.map((peer) => peer.mail!.ownerAuthUserId ?? peer.accountId)).size;
  // Only a company or personal relay domain says that its owners belong together.
  const grouped = mail.kind === "company" || mail.kind === "personal_relay";
  const sameDomain = mail.domainHash === null ? [] : peers.byDomain(mail.domainHash);

  const domainCount =
    modes.domain !== "off" && grouped
      ? owners(around(sameDomain, settings.emailDomainWindowMinutes * MINUTE))
      : 0;
  const deniedCount =
    modes.denied !== "off" &&
    (grouped || mail.kind === "academic") &&
    settings.deniedDomainLookbackDays > 0
      ? sameDomain
          .filter(
            (peer) =>
              peer.accountId !== own.accountId &&
              within(
                peer.mail!.setUpAt,
                mail.setUpAt - settings.deniedDomainLookbackDays * DAY,
                mail.setUpAt,
              ) &&
              peers.decision(peer.accountId)?.decision === "denied",
          )
          .slice(0, 51).length
      : 0;

  let burstCount = 0;
  let relatedBurstCount = 0;
  let enforceableBurstCount = 0;
  if (modes.burst !== "off") {
    const reach = settings.burstWindowSeconds * SECOND;
    const burst = around(
      peers
        .setUpBetween(mail.setUpAt - reach, mail.setUpAt + reach)
        .filter((peer) => peer.mail!.kind !== "reserved"),
      reach,
    );
    burstCount = burst.length;
    for (const peer of burst) {
      const self = peer.accountId === own.accountId;
      const domain = mail.domainHash !== null && peer.mail!.domainHash === mail.domainHash;
      const provider = mail.providerHash !== null && peer.mail!.providerHash === mail.providerHash;
      const network =
        own.network !== null &&
        peer.network !== null &&
        (peer.network.addressHash === own.network.addressHash ||
          peer.network.prefixHash === own.network.prefixHash);
      if (self || domain || provider || network) relatedBurstCount += 1;
      if (self || provider || (domain && network)) enforceableBurstCount += 1;
    }
  }

  const slow =
    (modes.slow !== "off" || slowDomainHold) && grouped
      ? around(sameDomain, settings.slowDomainWindowHours * HOUR)
      : [];
  const slowCount = owners(slow);
  const slowUsed = slow.some((peer) => peer.mail!.firstAdmittedAt !== null);
  const disposable = mail.signal === "disposable";
  if (
    !slowDomainHold &&
    domainCount < 2 &&
    burstCount < 2 &&
    deniedCount === 0 &&
    slowCount < 2 &&
    !disposable
  )
    return null;

  // A per-person relay or dynamic DNS name is one person: one denial is enough.
  const deniedThreshold = mail.kind === "personal_relay" ? 1 : settings.deniedDomainHoldThreshold;
  const denied = deniedCount >= deniedThreshold;
  const slowMatch =
    modes.slow !== "off" && slowCount >= settings.slowDomainHoldThreshold && !slowUsed;
  const domain = domainCount >= settings.emailDomainHoldThreshold;
  const held = [
    [disposable, modes.disposable, "disposable-mail-v1"],
    [denied && mail.kind !== "academic", modes.denied, "email-denied-domain-v1"],
    [enforceableBurstCount >= settings.burstHoldThreshold, modes.burst, "signup-burst-v1"],
    [slowMatch, modes.slow, "email-slow-domain-v1"],
    [domain, modes.domain, "email-domain-v1"],
  ].find(([match, mode]) => match && mode === "enforce");
  const observed = [
    [disposable && modes.disposable !== "off", "disposable-mail-v1"],
    [denied, "email-denied-domain-v1"],
    [relatedBurstCount >= settings.burstHoldThreshold, "signup-burst-v1"],
    [slowMatch, "email-slow-domain-v1"],
    [domain, "email-domain-v1"],
  ].find(([match]) => match);
  const ruleId = String(held?.[2] ?? observed?.[1] ?? "email-cluster-observed-v1");
  return {
    policyVersion: "email-cluster-v1",
    ruleId,
    hold: held !== undefined,
    evidence: {
      ruleId,
      domainKind: mail.kind,
      domainGroup: short(mail.domainHash),
      domainGroupSize: domainCount,
      burstGroupSize: burstCount,
      relatedBurstGroupSize: relatedBurstCount,
      enforceableBurstGroupSize: enforceableBurstCount,
      deniedDomainAccounts: deniedCount,
      groupSizeAtLeast: Math.max(domainCount, burstCount) >= GROUP_LIMIT,
      emailDomainMode: modes.domain,
      emailDomainHoldThreshold: settings.emailDomainHoldThreshold,
      emailDomainWindowMinutes: settings.emailDomainWindowMinutes,
      burstMode: modes.burst,
      burstHoldThreshold: settings.burstHoldThreshold,
      burstWindowSeconds: settings.burstWindowSeconds,
      deniedDomainMode: modes.denied,
      deniedDomainHoldThreshold: deniedThreshold,
      deniedDomainLookbackDays: settings.deniedDomainLookbackDays,
      mailSignal: mail.signal,
      disposableMailMode: modes.disposable,
      slowDomainGroupSize: slowCount,
      slowDomainGroupUsed: slowUsed,
      slowDomainMode: modes.slow,
      slowDomainHoldThreshold: settings.slowDomainHoldThreshold,
      slowDomainWindowHours: settings.slowDomainWindowHours,
      settingsRevision: settings.revision,
      setUpAt: iso(mail.setUpAt, 19),
    },
  };
}

/** Every signup rule that matches, in the order the service evaluates them. */
export function signupRuleMatches(
  settings: SignupRuleSettings,
  own: SignupRecord,
  peers: SignupPeers,
  now: number,
  slowDomainHold = false,
): SignupRuleMatch[] {
  return [
    networkVelocity(settings, own, peers, now),
    deniedNetwork(settings, own, peers, now),
    emailCluster(settings, own, peers, now, slowDomainHold),
  ].filter((match) => match !== null);
}
