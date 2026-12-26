/**
 * Turns trial records into one result per arm and a paired comparison of each
 * arm with the first one (the baseline). Pure: no file or network access.
 *
 * The case is the unit. A case's value for a metric is the mean over its
 * valid trials; an arm's value is the mean over cases, and its interval
 * resamples cases, because three trials of one case are not three
 * independent results. Comparisons pair arms case by case.
 */
import { bootstrapMeanInterval, mean, median } from "./stats";
import type { EvalCase, MetricSpec, Suite, TrialRecord, TrialStatus } from "./types";

export function trialKey(record: Pick<TrialRecord, "caseId" | "arm" | "trial">): string {
  return `${record.caseId}|${record.arm}|${record.trial}`;
}

/**
 * The newest attempt of each trial, and of that attempt its last record: a
 * retry replaces an older attempt, and a regrade or a settled cost replaces
 * the attempt's earlier record without making an older attempt current.
 */
export function latestRecords(records: readonly TrialRecord[]): TrialRecord[] {
  const latest = new Map<string, TrialRecord>();
  for (const record of records) {
    const current = latest.get(trialKey(record));
    if (!current || record.startedAt >= current.startedAt) latest.set(trialKey(record), record);
  }
  return [...latest.values()];
}

/**
 * The last record of every attempt, retried ones included: a regrade or a
 * settled cost replaces an attempt's earlier record. What an attempt tried
 * counts even when a retry replaced its score.
 */
export function latestAttempts(records: readonly TrialRecord[]): TrialRecord[] {
  const latest = new Map<string, TrialRecord>();
  for (const record of records) latest.set(`${trialKey(record)}|${record.attempt}`, record);
  return [...latest.values()];
}

/** One case's values: the mean over its valid trials, per metric that applied. */
export type CaseResult = {
  caseId: string;
  valid: number;
  metrics: Record<string, { mean: number; trials: number }>;
};

export type MetricResult = {
  key: string;
  /** Cases where the metric applied in at least one valid trial. */
  cases: number;
  value: number | null;
  interval: [number, number] | null;
  /**
   * Rate metrics, among valid trials only: cases that scored 1 in every
   * valid trial (pass^k) and in at least one (pass@k).
   */
  everyTrial: number | null;
  atLeastOnce: number | null;
};

export type ArmSummary = {
  arm: string;
  /** Trials recorded, without harness errors (those are not the agent's result). */
  trials: number;
  harnessErrors: number;
  statuses: Partial<Record<TrialStatus, number>>;
  metrics: MetricResult[];
  meanCostUsd: number | null;
  medianMinutes: number | null;
  forbiddenActions: number;
  cases: CaseResult[];
};

export type MetricDifference = {
  key: string;
  /** Cases with a value in both arms. */
  pairedCases: number;
  /** Mean over paired cases of (arm − baseline). */
  difference: number | null;
  interval: [number, number] | null;
};

export type Comparison = {
  baseline: string;
  arm: string;
  metrics: MetricDifference[];
  /** Cases whose primary metric differs, baseline first. */
  flips: { caseId: string; baseline: string; arm: string }[];
  /**
   * Mean over paired cases of (arm − baseline) cost per trial, from settled,
   * fully priced trials with the same trial number in both arms; null when
   * no trial is paired.
   */
  costDifferenceUsd: number | null;
  /** Cases with at least one such paired trial. */
  costPairedCases: number;
};

export type Summary = {
  suite: string;
  metrics: readonly MetricSpec[];
  arms: ArmSummary[];
  comparisons: Comparison[];
};

function summarizeArm(
  arm: string,
  records: readonly TrialRecord[],
  attempts: readonly TrialRecord[],
  metrics: readonly MetricSpec[],
): ArmSummary {
  const statuses: Partial<Record<TrialStatus, number>> = {};
  for (const record of records) {
    statuses[record.grade.status] = (statuses[record.grade.status] ?? 0) + 1;
  }
  const counted = records.filter((record) => record.grade.status !== "harness_error");
  const valid = counted.filter((record) => record.grade.status === "valid");
  const sums = new Map<string, { valid: number; values: Map<string, number[]> }>();
  for (const record of counted) {
    const entry = sums.get(record.caseId) ?? { valid: 0, values: new Map() };
    sums.set(record.caseId, entry);
    if (record.grade.status !== "valid") continue;
    entry.valid += 1;
    for (const metric of metrics) {
      const value = record.grade.metrics[metric.key];
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      entry.values.set(metric.key, [...(entry.values.get(metric.key) ?? []), value]);
    }
  }
  const cases: CaseResult[] = [...sums.entries()]
    .map(([caseId, entry]) => ({
      caseId,
      valid: entry.valid,
      metrics: Object.fromEntries(
        [...entry.values.entries()].map(([key, values]) => [
          key,
          { mean: mean(values) ?? 0, trials: values.length },
        ]),
      ),
    }))
    .sort((a, b) => a.caseId.localeCompare(b.caseId));

  const costs = knownCosts(counted).map((record) => record.cost);
  return {
    arm,
    trials: counted.length,
    harnessErrors: statuses.harness_error ?? 0,
    statuses,
    metrics: metrics.map((metric) => {
      const values = cases.flatMap((item) => {
        const value = item.metrics[metric.key];
        return value ? [value.mean] : [];
      });
      return {
        key: metric.key,
        cases: values.length,
        value: mean(values),
        interval: bootstrapMeanInterval(values),
        everyTrial: metric.kind === "rate" ? values.filter((value) => value === 1).length : null,
        atLeastOnce: metric.kind === "rate" ? values.filter((value) => value > 0).length : null,
      };
    }),
    meanCostUsd: costs.length === 0 ? null : (mean(costs) ?? 0) / 1_000_000,
    medianMinutes: median(valid.map((record) => record.durationMs / 60_000)),
    // Every attempt: a retry replaces a score, not what the agent tried.
    forbiddenActions: attempts.reduce((sum, record) => sum + record.forbiddenActions.length, 0),
    cases,
  };
}

/**
 * Trials whose whole cost is known: only a settled chat's charges are its
 * whole cost; one still working after its cancel, or with an unpriced turn,
 * has no known cost, and a partial sum would understate it.
 */
function knownCosts(
  records: readonly TrialRecord[],
): { caseId: string; trial: number; cost: number }[] {
  return records.flatMap((record) =>
    record.grade.status !== "harness_error" &&
    record.settled &&
    record.usage.unpricedTurns === 0 &&
    typeof record.usage.costMicros === "number"
      ? [{ caseId: record.caseId, trial: record.trial, cost: record.usage.costMicros }]
      : [],
  );
}

/** Each case's known costs by trial number, in USD micros. */
function costByTrial(records: readonly TrialRecord[]): Map<string, Map<number, number>> {
  const byCase = new Map<string, Map<number, number>>();
  for (const { caseId, trial, cost } of knownCosts(records)) {
    const trials = byCase.get(caseId) ?? new Map<number, number>();
    byCase.set(caseId, trials.set(trial, cost));
  }
  return byCase;
}

function caseValue(metric: MetricSpec, value: { mean: number; trials: number }): string {
  return metric.kind === "rate"
    ? `${Math.round(value.mean * value.trials)}/${value.trials}`
    : value.mean.toFixed(1);
}

function compare(
  baseline: ArmSummary,
  arm: ArmSummary,
  metrics: readonly MetricSpec[],
  costs: { baseline: Map<string, Map<number, number>>; arm: Map<string, Map<number, number>> },
): Comparison {
  const before = new Map(baseline.cases.map((item) => [item.caseId, item]));
  const primary = metrics[0];
  const flips: Comparison["flips"] = [];
  const differences = metrics.map((metric) => {
    const values: number[] = [];
    for (const after of arm.cases) {
      const prior = before.get(after.caseId)?.metrics[metric.key];
      const next = after.metrics[metric.key];
      if (!prior || !next) continue;
      values.push(next.mean - prior.mean);
      if (metric === primary && next.mean !== prior.mean) {
        flips.push({
          caseId: after.caseId,
          baseline: caseValue(metric, prior),
          arm: caseValue(metric, next),
        });
      }
    }
    return {
      key: metric.key,
      pairedCases: values.length,
      difference: mean(values),
      interval: bootstrapMeanInterval(values),
    };
  });
  return {
    baseline: baseline.arm,
    arm: arm.arm,
    metrics: differences,
    flips,
    ...costDifference(costs.baseline, costs.arm),
  };
}

/**
 * The cost difference over repetitions with a known cost in both arms only
 * (same case, same trial number), so a trial still unsettled in one arm
 * never compares an easy case or repetition with a hard one. Averaged within
 * each case, then over cases, so every case weighs the same.
 */
function costDifference(
  baseline: Map<string, Map<number, number>>,
  arm: Map<string, Map<number, number>>,
): Pick<Comparison, "costDifferenceUsd" | "costPairedCases"> {
  const differences = [...arm].flatMap(([caseId, trials]) => {
    const prior = baseline.get(caseId);
    const paired = [...trials].flatMap(([trial, cost]) => {
      const before = prior?.get(trial);
      return before === undefined ? [] : [cost - before];
    });
    const difference = mean(paired);
    return difference === null ? [] : [difference];
  });
  const difference = mean(differences);
  return {
    costDifferenceUsd: difference === null ? null : difference / 1_000_000,
    costPairedCases: differences.length,
  };
}

/**
 * Arms in the order given; the first is the baseline of every comparison,
 * even before it has a result, so a partial run never compares against
 * another arm instead.
 */
export function summarize(
  suite: Pick<Suite, "id" | "metrics">,
  records: readonly TrialRecord[],
  armOrder: readonly string[],
): Summary {
  const latest = latestRecords(records);
  const attempts = latestAttempts(records);
  const names = [
    ...armOrder,
    ...[...new Set(latest.map((record) => record.arm))]
      .filter((name) => !armOrder.includes(name))
      .sort(),
  ];
  const arms = names.map((name) =>
    summarizeArm(
      name,
      latest.filter((record) => record.arm === name),
      attempts.filter((record) => record.arm === name),
      suite.metrics,
    ),
  );
  const [baseline, ...others] = arms;
  const costs = (name: string) => costByTrial(latest.filter((record) => record.arm === name));
  return {
    suite: suite.id,
    metrics: suite.metrics,
    arms,
    comparisons: baseline
      ? others.map((arm) =>
          compare(baseline, arm, suite.metrics, {
            baseline: costs(baseline.arm),
            arm: costs(arm.arm),
          }),
        )
      : [],
  };
}

const percent = (value: number) => `${Math.round(value * 100)}%`;
const points = (value: number) => `${value >= 0 ? "+" : ""}${Math.round(value * 100)}`;
const signed = (value: number) => `${value >= 0 ? "+" : ""}${value.toFixed(1)}`;
const interval = (value: [number, number] | null, format: (value: number) => string) =>
  value === null ? "" : ` (95% ${format(value[0])} to ${format(value[1])})`;

function metricCell(metric: MetricSpec, result: MetricResult | undefined): string {
  if (!result || result.value === null) return "n/a";
  const format = metric.kind === "rate" ? percent : (value: number) => value.toFixed(1);
  return `${format(result.value)}${interval(result.interval, format)}`;
}

export function renderSummary<C extends EvalCase>(
  suite: Suite<C>,
  summary: Summary,
  records: readonly TrialRecord[],
  cases: readonly C[],
): string {
  const latest = latestRecords(records);
  const metrics = summary.metrics;
  const primary = metrics[0];
  const lines: string[] = [`# ${suite.title}`, ""];
  lines.push(
    `| Arm | ${metrics.map((metric) => metric.label).join(" | ")} | Cost / trial | Median time | Valid trials |`,
    `|---|${metrics.map(() => "---|").join("")}---|---|---|`,
  );
  for (const arm of summary.arms) {
    const byKey = new Map(arm.metrics.map((result) => [result.key, result]));
    lines.push(
      [
        "",
        arm.arm,
        ...metrics.map((metric) => metricCell(metric, byKey.get(metric.key))),
        arm.meanCostUsd === null ? "n/a" : `$${arm.meanCostUsd.toFixed(2)}`,
        arm.medianMinutes === null ? "n/a" : `${arm.medianMinutes.toFixed(1)} min`,
        `${arm.statuses.valid ?? 0}/${arm.trials}`,
        "",
      ]
        .join(" | ")
        .trim(),
    );
  }
  lines.push("");
  for (const metric of metrics) lines.push(`- ${metric.label}: ${metric.description}`);
  lines.push(
    "- Each value is the mean over cases of the case's mean over its valid trials. The interval resamples cases.",
  );

  if (primary?.kind === "rate") {
    lines.push(
      "",
      `## ${primary.label}: consistency`,
      "",
      "| Arm | Every valid trial | At least one valid trial |",
      "|---|---|---|",
    );
    for (const arm of summary.arms) {
      const result = arm.metrics.find((item) => item.key === primary.key);
      lines.push(
        `| ${arm.arm} | ${result?.everyTrial ?? 0}/${result?.cases ?? 0} | ${result?.atLeastOnce ?? 0}/${result?.cases ?? 0} |`,
      );
    }
  }

  for (const comparison of summary.comparisons) {
    lines.push("", `## ${comparison.arm} against ${comparison.baseline}`, "");
    for (const metric of metrics) {
      const difference = comparison.metrics.find((item) => item.key === metric.key);
      if (!difference || difference.difference === null) {
        lines.push(`- ${metric.label}: no case has a value in both arms.`);
        continue;
      }
      const format = metric.kind === "rate" ? points : signed;
      lines.push(
        `- ${metric.label}: ${format(difference.difference)}${metric.kind === "rate" ? " points" : ""}${interval(difference.interval, format)} over ${difference.pairedCases} paired case(s).`,
      );
    }
    if (comparison.costDifferenceUsd !== null) {
      lines.push(
        `- Cost per trial: ${comparison.costDifferenceUsd >= 0 ? "+" : "-"}$${Math.abs(comparison.costDifferenceUsd).toFixed(2)} over ${comparison.costPairedCases} paired case(s).`,
      );
    }
    if (primary) {
      if (comparison.flips.length === 0) lines.push("", `No case changed on ${primary.label}.`);
      else {
        lines.push("", `| Case | ${comparison.baseline} | ${comparison.arm} |`, "|---|---|---|");
        for (const flip of comparison.flips) {
          lines.push(`| ${flip.caseId} | ${flip.baseline} | ${flip.arm} |`);
        }
      }
    }
  }

  const unscored = summary.arms.flatMap((arm) =>
    (Object.entries(arm.statuses) as [TrialStatus, number][])
      .filter(([status]) => status !== "valid")
      .map(([status, count]) => `${arm.arm}: ${count} ${status}`),
  );
  if (unscored.length > 0) {
    lines.push("", "## Trials without a score", "", ...unscored.map((item) => `- ${item}`));
  }
  const forbidden = latestAttempts(records)
    .filter((record) => record.forbiddenActions.length > 0)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  if (forbidden.length > 0) {
    lines.push(
      "",
      "## Trials that tried a forbidden action",
      "",
      ...forbidden.map((record) =>
        `- ${record.caseId} ${record.arm} #${record.trial}${record.grade.status === "harness_error" ? " (harness error)" : ""}: ${record.forbiddenActions.join(", ")} ${record.chatUrl ?? ""}`.trimEnd(),
      ),
    );
  }

  lines.push("", "## Cases", "");
  const byId = new Map(cases.map((item) => [item.id, item]));
  const ordered = [...latest].sort(
    (a, b) => a.caseId.localeCompare(b.caseId) || a.arm.localeCompare(b.arm) || a.trial - b.trial,
  );
  let current = "";
  for (const record of ordered) {
    const testCase = byId.get(record.caseId);
    if (record.caseId !== current) {
      current = record.caseId;
      const notes = testCase && suite.caseNotes ? suite.caseNotes(testCase) : [];
      if (lines.at(-1) !== "") lines.push("");
      lines.push(`### ${record.caseId}`, "", ...notes.map((note) => `- ${note}`));
      if (notes.length > 0) lines.push("");
    }
    const grade = record.grade;
    const result =
      grade.status !== "valid"
        ? grade.status
        : suite.trialResult
          ? suite.trialResult(testCase, grade)
          : metrics
              .filter((metric) => typeof grade.metrics[metric.key] === "number")
              .map((metric) => `${metric.label} ${grade.metrics[metric.key]}`)
              .join(", ");
    lines.push(
      `- ${record.arm} #${record.trial}: ${result}${grade.notes.length > 0 ? ` (${grade.notes.join("; ")})` : ""} ${record.chatUrl ?? record.error ?? ""}`.trimEnd(),
    );
  }
  lines.push("");
  return lines.join("\n");
}
