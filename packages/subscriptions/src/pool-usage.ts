/** Pure limit projections. All timestamps are milliseconds; no currency leaves this module. */
export type SubscriptionUsagePoolWindowId = "five_hour" | "weekly";

export type SubscriptionUsagePoolInput = {
  provider: string;
  now: number;
  accounts: Array<{
    id: string;
    label: string;
    plan: string | null;
    /**
     * Adapter-owned relative tier estimate, not call units. Unknown tiers default to 1.
     * Keep provider/tier tables outside the provider-neutral policy package.
     * The same tier scale must be used for every account in this pool.
     */
    planWeight?: number;
    /**
     * The provider refuses this window until the given time (a usage-limit
     * response), whatever its last percentage said: none of it is left.
     * Null means the provider refused it without reporting when it resets.
     */
    blocked?: Partial<Record<SubscriptionUsagePoolWindowId, number | null>>;
    windows: Array<{
      id: SubscriptionUsagePoolWindowId;
      usedPercent: number | null;
      resetsAt: number | null;
      observedAt: number | null;
    }>;
    /**
     * Windows this account does not have, as a complete provider reading
     * shows (a plan with only a weekly limit has no five-hour window). The
     * account is listed in such a window as unknown and is no part of its
     * total or forecast, even while its other limit holds it: a limit it
     * does not have cannot run out.
     */
    absentWindows?: SubscriptionUsagePoolWindowId[];
  }>;
  readings: Array<{
    connectionId: string;
    window: SubscriptionUsagePoolWindowId;
    usedPercent: number;
    resetsAt: number | null;
    observedAt: number;
  }>;
  /**
   * Attributed, estimated API-equivalent usage; used only for calibration and shape.
   * An entry may total `count` calls (default 1) that fall between the same two
   * readings and in the same hour, with `at` the last of them.
   */
  calls: Array<{ connectionId: string; at: number; units: number; count?: number }>;
  historyStart: number | null;
};

export type SubscriptionUsagePoolAccount = {
  id: string;
  label: string;
  remainingPercent: number | null;
  resetsAt: number | null;
  weight: number;
  weightBasis: "observed" | "plan_estimate";
  observedAt: number | null;
};

export type SubscriptionUsagePoolForecast = {
  kind: "runs_out" | "unused" | "insufficient_history";
  basis: string;
  runsOutAt: number | null;
  nextResetAt: number | null;
  /** Fraction of original full capacity discarded at each account's FIRST upcoming reset. */
  unusedPercent: number | null;
  /** Included capacity used by each account's first upcoming reset, including use so far. */
  utilizationPercent: number | null;
  /** Lowest aggregate remaining percentage, sampled BEFORE reset refills. */
  lowestPercent: number | null;
  historyDays: number;
};

export type SubscriptionUsagePool = {
  provider: string;
  observedAt: number | null;
  windows: Array<{
    id: SubscriptionUsagePoolWindowId;
    remainingPercent: number | null;
    accounts: SubscriptionUsagePoolAccount[];
    forecast: SubscriptionUsagePoolForecast;
  }>;
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const EPSILON = 1e-10;
const WINDOW_DURATION = { five_hour: 5 * HOUR, weekly: WEEK };
// A reading is not refreshed by the passage of a reset. These TTLs are presentation policy.
const FRESHNESS = { five_hour: HOUR, weekly: DAY };
// How far back the weekly forecast looks for the hours just ahead of it.
const RECENT_PACE = { minHours: 1, maxHours: 12 };
const WINDOW_IDS: SubscriptionUsagePoolWindowId[] = ["five_hour", "weekly"];

type Reading = { usedPercent: number; resetsAt: number | null; observedAt: number };
type Call = SubscriptionUsagePoolInput["calls"][number];
type Segment = { start: number; end: number; reset: number; fraction: number; calls: Call[] };
type Bucket = { amount: number; hours: number };
type Pace = {
  profile: number[];
  buckets: Map<number, Bucket>;
  fallback: boolean;
  callShape: boolean;
};

const finite = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value);
const percent = (value: number | null): value is number =>
  finite(value) && value >= 0 && value <= 100;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}
const callCount = (call: Call) => call.count ?? 1;
/** Five-minute slots from the Unix epoch, as the history read keeps readings. */
const slot = (at: number) => Math.floor(at / (HOUR / 12));
const countCalls = (calls: Call[]) => sum(calls.map(callCount));
/** The median single call, counting a total of several calls as that many average calls. */
function medianCallUnits(calls: Call[]): number {
  const sorted = calls
    .map((call) => ({ units: call.units / callCount(call), count: callCount(call) }))
    .sort((a, b) => a.units - b.units);
  const total = sum(sorted.map((call) => call.count));
  const at = (position: number) => {
    let seen = 0;
    for (const call of sorted) {
      seen += call.count;
      if (position < seen) return call.units;
    }
    return sorted.at(-1)!.units;
  };
  return (at(Math.floor((total - 1) / 2)) + at(Math.floor(total / 2))) / 2;
}
function hourOfWeek(at: number): number {
  const date = new Date(at);
  return ((date.getUTCDay() + 6) % 7) * 24 + date.getUTCHours();
}

/**
 * Both windows and every supplied account stay visible, including missing windows.
 * Snapshots are authoritative for CURRENT remaining; historical readings never fill a
 * missing snapshot. A reading stays current until its window resets: usage only grows
 * within a window, so an older reading is still what the account list shows. The total
 * and forecast cover the accounts with a current reading; accounts without one are
 * listed with an unknown remaining so the caller can say they are left out.
 * An account at its other window's limit (a weekly account at its five-hour limit, or
 * the reverse) serves nothing until that limit resets: each account keeps its own
 * reading, but the window's total counts none of it as usable now, and the forecast
 * makes it usable again only when that limit ends. A pool with nothing usable now
 * reports when capacity next returns instead of a runout. An account without the
 * window at all (`absentWindows`) is not part of that window, so a weekly-only plan
 * at its weekly limit never reads as five-hour exhaustion.
 * Call units never set demand magnitude: stable percentage movements include usage
 * outside this application. Calibration is only a relative proxy for usable capacity.
 */
export function buildSubscriptionUsagePool(
  input: SubscriptionUsagePoolInput,
): SubscriptionUsagePool {
  if (!finite(input.now) || Math.abs(input.now) > 8.64e15 - 2 * WEEK) {
    throw new RangeError("now must be a valid millisecond timestamp");
  }
  const ids = new Set(input.accounts.map((account) => account.id));
  if (ids.size !== input.accounts.length) throw new RangeError("account ids must be unique");
  const since = Math.max(
    input.now - 2 * WEEK,
    finite(input.historyStart) ? Math.min(input.now, input.historyStart) : -Infinity,
  );
  const callsByAccount = new Map<string, Call[]>();
  for (const call of input.calls) {
    if (
      !ids.has(call.connectionId) ||
      !finite(call.at) ||
      call.at < since ||
      call.at > input.now ||
      !finite(call.units) ||
      call.units <= 0 ||
      !Number.isSafeInteger(callCount(call)) ||
      callCount(call) < 1
    )
      continue;
    const calls = callsByAccount.get(call.connectionId) ?? [];
    calls.push(call);
    callsByAccount.set(call.connectionId, calls);
  }
  for (const calls of callsByAccount.values()) calls.sort((a, b) => a.at - b.at);
  const readingsByAccount = new Map<string, Map<SubscriptionUsagePoolWindowId, Reading[]>>();
  for (const reading of input.readings) {
    if (
      !ids.has(reading.connectionId) ||
      !percent(reading.usedPercent) ||
      !finite(reading.observedAt) ||
      reading.observedAt < since ||
      reading.observedAt > input.now
    )
      continue;
    const windows = readingsByAccount.get(reading.connectionId) ?? new Map();
    const readings = windows.get(reading.window) ?? [];
    readings.push(reading);
    windows.set(reading.window, readings);
    readingsByAccount.set(reading.connectionId, windows);
  }

  const readWindows = WINDOW_IDS.map((id) => {
    const duration = WINDOW_DURATION[id];
    const data = input.accounts.map((account) => {
      // Newest supplied snapshot wins; an explicit null must not resurrect older quota.
      const snapshot = [...account.windows.filter((window) => window.id === id)].sort(
        (a, b) => (b.observedAt ?? -Infinity) - (a.observedAt ?? -Infinity),
      )[0];
      const observedAt =
        finite(snapshot?.observedAt) && snapshot.observedAt <= input.now
          ? snapshot.observedAt
          : null;
      const observedReset = finite(snapshot?.resetsAt) ? snapshot.resetsAt : null;
      const blockedUntil = account.blocked?.[id];
      const blocked = blockedUntil === null || (finite(blockedUntil) && blockedUntil > input.now);
      // A refusal of this window outranks a reading that said the account has none.
      const absent = !blocked && account.absentWindows?.includes(id) === true;
      const resetsAt = blocked ? (blockedUntil ?? null) : observedReset;
      const current =
        observedAt !== null &&
        (observedReset === null
          ? input.now - observedAt <= FRESHNESS[id]
          : observedReset > input.now && observedReset <= observedAt + duration);
      const remainingPercent = blocked
        ? 0
        : !absent && current && snapshot && percent(snapshot.usedPercent)
          ? 100 - snapshot.usedPercent
          : null;
      const readings = [...(readingsByAccount.get(account.id)?.get(id) ?? [])];
      if (snapshot && percent(snapshot.usedPercent) && observedAt !== null && observedAt >= since) {
        readings.push({ usedPercent: snapshot.usedPercent, observedAt, resetsAt: observedReset });
      }
      const segments = stableSegments(readings, callsByAccount.get(account.id) ?? [], duration);
      const planWeight =
        finite(account.planWeight) && account.planWeight > 0 ? account.planWeight : 1;
      return {
        account,
        absent,
        observedAt,
        resetsAt,
        remainingPercent,
        segments,
        planWeight,
        calibrated: calibratedCapacity(segments),
        readings,
      };
    });

    // Convert measured capacities to the SAME dimensionless scale as plan estimates.
    // Known-tier anchors take priority; otherwise the median measured account is one tier.
    const knownAnchors = data.filter(
      (row) =>
        row.calibrated !== null && finite(row.account.planWeight) && row.account.planWeight > 0,
    );
    const anchors = knownAnchors.length
      ? knownAnchors
      : data.filter((row) => row.calibrated !== null);
    const anchor = anchors.length
      ? median(anchors.map((row) => row.calibrated! / row.planWeight))
      : 1;
    const accounts: SubscriptionUsagePoolAccount[] = data.map((row) => ({
      id: row.account.id,
      label: row.account.label,
      remainingPercent: row.remainingPercent,
      resetsAt: row.resetsAt,
      weight: clamp(
        row.calibrated === null ? row.planWeight : row.calibrated / anchor,
        0.01,
        10_000,
      ),
      weightBasis: row.calibrated === null ? "plan_estimate" : "observed",
      observedAt: row.observedAt,
    }));
    // Until when each account is at this window's own limit (unknown end: never).
    const limitedUntil = accounts.map((account) =>
      account.remainingPercent === 0 ? (account.resetsAt ?? Infinity) : null,
    );
    return { id, duration, data, accounts, limitedUntil };
  });

  const windows = readWindows.map(({ id, duration, data, accounts }) => {
    // The latest end of any OTHER window's limit holds the account in this one.
    const heldUntil = accounts.map((_, index) =>
      readWindows.reduce<number | null>((until, other) => {
        const limit = other.id === id ? null : other.limitedUntil[index]!;
        return limit === null ? until : Math.max(until ?? limit, limit);
      }, null),
    );
    // Accounts without a current reading are left out of the total and forecast
    // (and stay listed as unknown), rather than hiding what the others report;
    // so is an account without this window, whatever holds it.
    const knownIndexes = accounts.flatMap((account, index) =>
      data[index]!.absent || (account.remainingPercent === null && heldUntil[index] === null)
        ? []
        : [index],
    );
    const known = knownIndexes.map((index) => accounts[index]!);
    const held = knownIndexes.map((index) => heldUntil[index]!);
    const totalWeight = sum(known.map((account) => account.weight));
    const complete = known.length > 0;
    // Capacity usable now: an account held by its other limit serves nothing yet.
    const remainingPercent = complete
      ? clamp(
          sum(
            known.map((account, index) =>
              held[index] === null ? account.weight * account.remainingPercent! : 0,
            ),
          ) / totalWeight,
          0,
          100,
        )
      : null;
    const earliest = data.reduce(
      (at, row) =>
        row.readings.reduce((minimum, reading) => Math.min(minimum, reading.observedAt), at),
      input.now,
    );
    const historyDays = (input.now - Math.max(since, earliest)) / DAY;
    const resets = known
      .map((account) => account.resetsAt)
      .filter((at): at is number => at !== null && at > input.now && at <= input.now + duration);
    const nextResetAt = resets.length ? Math.min(...resets) : null;
    const insufficient = (basis: string): SubscriptionUsagePoolForecast => ({
      kind: "insufficient_history",
      basis,
      runsOutAt: null,
      nextResetAt,
      unusedPercent: null,
      utilizationPercent: null,
      lowestPercent: null,
      historyDays,
    });
    let forecast: SubscriptionUsagePoolForecast;
    if (!complete) {
      forecast = insufficient(
        data.length > 0 && data.every((row) => row.absent)
          ? "No account has this limit."
          : "No account has a current observation for this window.",
      );
    } else if (remainingPercent === 0) {
      // Nothing is usable now: report when the first account can serve again, which
      // is when the later of its own limit and any other window's limit ends.
      const returns = known
        .map((account, index) =>
          Math.max(
            account.remainingPercent === null
              ? Infinity
              : account.remainingPercent === 0
                ? (account.resetsAt ?? Infinity)
                : -Infinity,
            held[index] ?? -Infinity,
          ),
        )
        .filter((at) => Number.isFinite(at) && at > input.now);
      forecast = {
        kind: "runs_out",
        basis: "Observed pool exhaustion.",
        runsOutAt: input.now,
        nextResetAt: returns.length ? Math.min(...returns) : null,
        unusedPercent: null,
        // A short-window hold does not mean the weekly allowance was consumed.
        utilizationPercent: known.every((account) => account.remainingPercent === 0) ? 100 : null,
        lowestPercent: 0,
        historyDays,
      };
    } else if (
      known.some((account) => account.remainingPercent === null) ||
      resets.length !== known.length
    ) {
      forecast = insufficient(
        "A future reset is unknown; remaining limits are observed, not forecast.",
      );
    } else {
      const paces = knownIndexes.map((index) =>
        buildPace(data[index]!.segments, accounts[index]!, duration, input.now),
      );
      if (paces.some((pace) => pace === null)) {
        forecast = insufficient(
          "Insufficient observed activity coverage; absence of calls is not zero demand.",
        );
      } else {
        const availablePaces = paces as Pace[];
        const profile = Array.from({ length: 168 }, (_, hour) =>
          sum(availablePaces.map((pace) => pace.profile[hour]!)),
        );
        const trend = weeklyTrend(availablePaces, input.now);
        const recent = id === "five_hour" ? lastHourAdjustment(availablePaces, input.now) : 1;
        const scale = clamp(trend * recent, 0.5, 2);
        const basis = [
          availablePaces.some((pace) => pace.fallback)
            ? "Last-reset average fallback"
            : "Observed percentage movements",
          historyDays >= 7
            ? "last 7 days"
            : `${Math.max(1, Math.ceil(historyDays))} days of history`,
          `same-hours weekly trend ${trend.toFixed(2)}x`,
          ...(id === "five_hour"
            ? [`last-hour adjustment ${recent.toFixed(2)}x`]
            : [`next ${RECENT_PACE.maxHours} hours at the recent pace`]),
        ].join("; ");
        forecast = simulate(
          known,
          held,
          (at) => {
            const usual = profile[hourOfWeek(at)]! * scale;
            if (id === "five_hour") return usual;
            return (
              recentRate(
                knownIndexes.map((index, position) => ({
                  segments: data[index]!.segments,
                  weight: accounts[index]!.weight,
                  pace: availablePaces[position]!,
                })),
                input.now,
                at,
              ) ?? usual
            );
          },
          input.now,
          duration,
          historyDays,
          basis,
        );
      }
    }
    return { id, remainingPercent, accounts, forecast };
  });
  const observations = windows
    .flatMap((window) => window.accounts.map((account) => account.observedAt))
    .filter((at): at is number => at !== null);
  return {
    provider: input.provider,
    observedAt: observations.length ? Math.max(...observations) : null,
    windows,
  };
}

function stableSegments(readings: Reading[], calls: Call[], duration: number): Segment[] {
  // Identical duplicates are harmless. Conflicting same-time readings break continuity.
  const grouped = new Map<number, Reading[]>();
  for (const reading of readings) {
    const group = grouped.get(reading.observedAt) ?? [];
    group.push(reading);
    grouped.set(reading.observedAt, group);
  }
  const ordered = [...grouped]
    .sort(([a], [b]) => a - b)
    .map(([, group]) =>
      group.every(
        (row) => row.usedPercent === group[0]!.usedPercent && row.resetsAt === group[0]!.resetsAt,
      )
        ? group[0]!
        : null,
    );
  const result: Segment[] = [];
  let callIndex = 0;
  let before: Reading | null = null;
  for (const after of ordered) {
    if (
      !before ||
      !after ||
      !finite(before.resetsAt) ||
      before.resetsAt !== after.resetsAt ||
      before.resetsAt < after.observedAt ||
      before.resetsAt > before.observedAt + duration ||
      after.observedAt - before.observedAt > Math.min(duration, DAY) ||
      after.usedPercent < before.usedPercent ||
      before.usedPercent === 100
    ) {
      before = after;
      continue;
    }
    // Polling more often than five minutes accumulates into a sample, rather than
    // dropping every adjacent pair. A correction/reset still breaks the chain above.
    // A sample ends at the first reading two or more five-minute slots (UTC) after
    // the one it starts in, so it spans at least five minutes and a history read
    // that keeps only each slot's first reading and every change samples the same.
    if (slot(after.observedAt) < slot(before.observedAt) + 2) continue;
    while (callIndex < calls.length && calls[callIndex]!.at <= before.observedAt) callIndex++;
    const start = callIndex;
    while (callIndex < calls.length && calls[callIndex]!.at <= after.observedAt) callIndex++;
    result.push({
      start: before.observedAt,
      end: after.observedAt,
      reset: before.resetsAt,
      fraction: (after.usedPercent - before.usedPercent) / 100,
      calls: calls.slice(start, callIndex),
    });
    before = after;
  }
  return result;
}

function calibratedCapacity(segments: Segment[]): number | null {
  // Accumulate quantized/small movements without ever spanning a gap or reset.
  const positive: Segment[] = [];
  let pending: Segment | null = null;
  for (const segment of segments) {
    if (pending && pending.end === segment.start && pending.reset === segment.reset) {
      pending.end = segment.end;
      pending.fraction += segment.fraction;
      for (const call of segment.calls) pending.calls.push(call);
    } else {
      pending = { ...segment, calls: [...segment.calls] };
    }
    if (pending.fraction >= 0.01 - EPSILON) {
      positive.push(pending);
      pending = null;
    }
  }
  const paired = positive
    .map((segment) => ({
      segment,
      capacity: sum(segment.calls.map((call) => call.units)) / segment.fraction,
    }))
    .filter((sample) => finite(sample.capacity) && sample.capacity > 0);
  if (paired.length < 3) return null;
  const center = median(paired.map((sample) => sample.capacity));
  const stable = paired.filter(
    (sample) => sample.capacity >= center / 2 && sample.capacity <= center * 2,
  );
  // Three samples, six calls, ten percentage points, an hour, 60% movement coverage,
  // and median absolute dispersion <= 35%. Reset crossings/corrections never calibrate.
  if (
    stable.length < 3 ||
    stable.length < paired.length * 0.6 ||
    sum(stable.map(({ segment }) => countCalls(segment.calls))) < 6 ||
    sum(stable.map(({ segment }) => segment.fraction)) < 0.1 ||
    sum(stable.map(({ segment }) => segment.end - segment.start)) < HOUR ||
    sum(stable.map(({ segment }) => segment.fraction)) <
      sum(segments.map((segment) => segment.fraction)) * 0.6 ||
    median(stable.map((sample) => Math.abs(sample.capacity - center))) > center * 0.35
  )
    return null;
  return median(stable.map((sample) => sample.capacity));
}

function addBucket(buckets: Map<number, Bucket>, at: number, amount: number, hours: number): void {
  const previous = buckets.get(at) ?? { amount: 0, hours: 0 };
  buckets.set(at, { amount: previous.amount + amount, hours: previous.hours + hours });
}

function buildPace(
  segments: Segment[],
  account: SubscriptionUsagePoolAccount,
  duration: number,
  now: number,
): Pace | null {
  const buckets = new Map<number, Bucket>();
  let callShape = false;
  for (const segment of segments) {
    const hours = (segment.end - segment.start) / HOUR;
    const shape = new Map<number, number>();
    const reliableCalls = countCalls(segment.calls) >= 3 && segment.fraction > 0;
    if (reliableCalls) {
      const cap = medianCallUnits(segment.calls) * 3;
      for (const call of segment.calls) {
        // An endpoint call belongs to the interval ending there, not a future hour.
        const hour = Math.floor(Math.min(call.at, segment.end - 1) / HOUR) * HOUR;
        // A total of several calls is capped per call, at its average.
        const units = call.units / callCount(call) <= cap ? call.units : callCount(call) * cap;
        shape.set(hour, (shape.get(hour) ?? 0) + units);
      }
    }
    const shapeTotal = sum([...shape.values()]);
    callShape ||= shapeTotal > 0;
    for (let at = Math.floor(segment.start / HOUR) * HOUR; at < segment.end; at += HOUR) {
      const overlap = (Math.min(at + HOUR, segment.end) - Math.max(at, segment.start)) / HOUR;
      // Preserve total observed movement, with a uniform floor for unattributed activity.
      const fraction =
        shapeTotal > 0
          ? (0.25 * overlap) / hours + (0.75 * (shape.get(at) ?? 0)) / shapeTotal
          : overlap / hours;
      addBucket(buckets, at, segment.fraction * account.weight * fraction, overlap);
    }
  }
  const recentSegments = segments.filter((segment) => segment.end > now - WEEK);
  const recent = [...buckets].filter(([at]) => at + HOUR > now - WEEK);
  const coverage = sum(recent.map(([, bucket]) => bucket.hours));
  // Explicit flat percentage observations ARE evidence of zero use; an empty call log is not.
  if (
    recentSegments.length < 2 ||
    coverage < 1 ||
    !recentSegments.some(
      (segment) => segment.end >= now - FRESHNESS[duration === WEEK ? "weekly" : "five_hour"],
    )
  ) {
    const elapsed =
      account.resetsAt !== null && account.observedAt !== null
        ? (account.observedAt - (account.resetsAt - duration)) / HOUR
        : 0;
    if (
      account.remainingPercent === null ||
      account.remainingPercent >= 100 ||
      elapsed < 0.25 ||
      elapsed > duration / HOUR
    )
      return null;
    const rate = (account.weight * (1 - account.remainingPercent / 100)) / elapsed;
    return { buckets, profile: Array(168).fill(rate), fallback: true, callShape: false };
  }
  const positiveRates = [...buckets.values()]
    .filter((bucket) => bucket.amount > 0)
    .map((bucket) => bucket.amount / bucket.hours);
  const cap = positiveRates.length >= 3 ? median(positiveRates) * 3 : Infinity;
  // Winsorization damps isolated activity spikes without turning genuine idle observations into gaps.
  for (const bucket of buckets.values())
    bucket.amount = Math.min(bucket.amount, cap * bucket.hours);
  const average = sum(recent.map(([, bucket]) => bucket.amount)) / coverage;
  const profile = Array<number>(168).fill(average);
  const slots = new Map<number, Bucket>();
  for (const [at, bucket] of recent) addBucket(slots, hourOfWeek(at), bucket.amount, bucket.hours);
  for (const [hour, bucket] of slots) {
    const confidence = Math.min(1, bucket.hours);
    profile[hour] = (confidence * bucket.amount) / bucket.hours + (1 - confidence) * average;
  }
  return { buckets, profile, fallback: false, callShape };
}

function coveredRate(paces: Pace[], at: number): number | null {
  const buckets = paces.map((pace) => pace.buckets.get(at));
  if (buckets.some((bucket) => !bucket || bucket.hours < 0.75)) return null;
  return sum(buckets.map((bucket) => bucket!.amount / bucket!.hours));
}

function weeklyTrend(paces: Pace[], now: number): number {
  const completed = Math.floor(now / HOUR) * HOUR;
  const weekStart = completed - hourOfWeek(completed) * HOUR;
  let current = 0;
  let previous = 0;
  let pairs = 0;
  for (let at = weekStart; at < completed; at += HOUR) {
    const here = coveredRate(paces, at);
    const there = coveredRate(paces, at - WEEK);
    if (here === null || there === null) continue;
    current += here;
    previous += there;
    pairs++;
  }
  return pairs >= 3 && previous > EPSILON ? clamp(Math.sqrt(current / previous), 0.5, 2) : 1;
}

function lastHourAdjustment(paces: Pace[], now: number): number {
  // Use the last FULL hour: partial current-hour observations must not inflate the pace.
  const at = Math.floor(now / HOUR) * HOUR - HOUR;
  const actual = coveredRate(paces, at);
  const average = sum(paces.map((pace) => sum(pace.profile) / 168));
  return actual !== null && average > EPSILON ? clamp(Math.sqrt(actual / average), 0.5, 2) : 1;
}

/**
 * The weekly demand expected at `at`, a moment just ahead, from what the pool has
 * used lately: null once that says nothing about it and the usual week applies.
 *
 * What was used in the last hour says what the next hour will use, and the last
 * twelve hours what the next twelve will: the pool is followed over as long a time
 * as the forecast looks ahead. A burst that lasts carries through, while one busy
 * hour weighs less with every hour ahead and nothing beyond the twelve. The observed
 * movement is taken as it is: the usual week damps unusual hours, and a burst is
 * unusual hours that are happening now.
 */
function recentRate(
  accounts: Array<{ segments: Segment[]; weight: number; pace: Pace }>,
  now: number,
  at: number,
): number | null {
  const hours = Math.max(RECENT_PACE.minHours, (at - now) / HOUR + 0.5);
  if (hours > RECENT_PACE.maxHours) return null;
  return sum(
    accounts.map(({ segments, weight, pace }) => {
      // Too little was observed of this account to have a recent pace of its own.
      if (pace.fallback) return pace.profile[0]!;
      // An account observed for less time than that is measured over what there is.
      const from = Math.max(now - hours * HOUR, segments[0]!.start);
      const moved = sum(
        segments.map((segment) => {
          const overlap = segment.end - Math.max(segment.start, from);
          return overlap > 0 ? (segment.fraction * overlap) / (segment.end - segment.start) : 0;
        }),
      );
      return (weight * moved) / ((now - from) / HOUR);
    }),
  );
}

function simulate(
  accounts: SubscriptionUsagePoolAccount[],
  /** When an account held by its other window's limit can serve again; null: now. */
  heldUntil: Array<number | null>,
  /** Expected demand per hour at a moment ahead. */
  demandRate: (at: number) => number,
  now: number,
  duration: number,
  historyDays: number,
  basis: string,
): SubscriptionUsagePoolForecast {
  const total = sum(accounts.map((account) => account.weight));
  const remaining = accounts.map((account) => (account.weight * account.remainingPercent!) / 100);
  const resets = accounts.map((account) => account.resetsAt!);
  const releases = heldUntil.filter(
    (at): at is number => at !== null && Number.isFinite(at) && at > now,
  );
  // A held account with something left returns capacity when its other limit ends.
  const returns = heldUntil.filter(
    (at, index): at is number =>
      at !== null && Number.isFinite(at) && at > now && remaining[index]! > 0,
  );
  const reliefs = resets.map((reset, index) => Math.max(reset, heldUntil[index] ?? reset));
  const open = (at: number) => heldUntil.map((until) => until === null || until <= at);
  const usable = (serving: boolean[]) => sum(remaining.filter((_, index) => serving[index]));
  const horizon = Math.min(now + duration, Math.max(...resets));
  let at = now;
  let lowest = usable(open(now));
  let unused = 0;
  let runsOutAt: number | null = null;
  while (at < horizon) {
    const nextRelief = Math.min(...[...reliefs, ...returns].filter((event) => event > at));
    const end = Math.min(
      horizon,
      (Math.floor(at / HOUR) + 1) * HOUR,
      ...[...resets, ...releases].filter((event) => event > at),
    );
    const rate = demandRate(at);
    const demand = (rate * (end - at)) / HOUR;
    const serving = open(at);
    const available = usable(serving);
    if (rate > 0 && demand >= available && runsOutAt === null) {
      const exhaustedAt = at + (available / rate) * HOUR;
      // Empty exactly as a reset or return refills the pool is not a period without capacity.
      if (exhaustedAt < nextRelief - 0.001) runsOutAt = exhaustedAt;
    }
    consume(remaining, accounts, serving, Math.min(demand, available));
    lowest = Math.min(lowest, usable(serving));
    // Do not carry unserved demand as debt into the next account's renewed window.
    for (let index = 0; index < accounts.length; index++) {
      if (resets[index] === end) {
        unused += remaining[index]!;
        remaining[index] = accounts[index]!.weight;
      }
    }
    at = end;
  }
  const nextResetAt = Math.min(
    ...[...reliefs, ...returns].filter((event) => event >= (runsOutAt ?? now)),
  );
  return {
    kind: runsOutAt === null ? "unused" : "runs_out",
    basis,
    runsOutAt,
    nextResetAt: finite(nextResetAt) ? nextResetAt : null,
    unusedPercent: runsOutAt === null ? clamp((unused / total) * 100, 0, 100) : null,
    utilizationPercent: clamp(100 - (unused / total) * 100, 0, 100),
    lowestPercent: clamp((lowest / total) * 100, 0, 100),
    historyDays,
  };
}

/** Water-fill by relative capacity, reallocating only what a depleted account cannot serve. */
function consume(
  remaining: number[],
  accounts: SubscriptionUsagePoolAccount[],
  serving: boolean[],
  demand: number,
): void {
  let active = remaining
    .map((amount, index) => ({ amount, index }))
    .filter((row) => row.amount > 0 && serving[row.index]);
  while (demand > EPSILON && active.length) {
    const totalWeight = sum(active.map((row) => accounts[row.index]!.weight));
    let consumed = 0;
    for (const { index } of active) {
      const amount = Math.min(remaining[index]!, (demand * accounts[index]!.weight) / totalWeight);
      remaining[index] = Math.max(0, remaining[index]! - amount);
      consumed += amount;
    }
    demand = Math.max(0, demand - consumed);
    active = active.filter((row) => remaining[row.index]! > EPSILON);
  }
}
