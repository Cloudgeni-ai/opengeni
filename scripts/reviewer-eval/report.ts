/**
 * Turns trial records into one result per arm and a paired comparison of each
 * arm with the first one (the baseline). Pure: no file or network access.
 *
 * The case is the unit. A case's catch rate is the share of its valid trials
 * that caught the bug; an arm's catch rate is the mean over cases, and its
 * interval resamples cases, because three trials of one case are not three
 * independent results.
 */
import type { ReviewCase, TrialRecord, TrialStatus } from "./types";

export function trialKey(record: Pick<TrialRecord, "caseId" | "arm" | "trial">): string {
  return `${record.caseId}|${record.arm}|${record.trial}`;
}

/** The newest record of each trial; a rerun of a harness error replaces the old one. */
export function latestRecords(records: readonly TrialRecord[]): TrialRecord[] {
  const latest = new Map<string, TrialRecord>();
  for (const record of records) latest.set(trialKey(record), record);
  return [...latest.values()];
}

/** Deterministic generator, so a report of the same records never changes. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const mean = (values: readonly number[]) =>
  values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? null)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/**
 * 95% percentile bootstrap interval of a mean, resampling whole cases.
 * Null with fewer than two cases: one case has no spread to resample.
 */
export function bootstrapMeanInterval(
  values: readonly number[],
  resamples = 2000,
): [number, number] | null {
  if (values.length < 2) return null;
  const random = mulberry32(values.length * 7919 + 17);
  const means: number[] = [];
  for (let round = 0; round < resamples; round += 1) {
    let sum = 0;
    for (let draw = 0; draw < values.length; draw += 1) {
      sum += values[Math.floor(random() * values.length)] ?? 0;
    }
    means.push(sum / values.length);
  }
  means.sort((a, b) => a - b);
  return [
    means[Math.floor(0.025 * (resamples - 1))] ?? 0,
    means[Math.ceil(0.975 * (resamples - 1))] ?? 0,
  ];
}

export type CaseResult = {
  caseId: string;
  kind: ReviewCase["kind"];
  /** Trials that produced a gradable review. */
  valid: number;
  /** Bug cases: valid trials that caught the bug. */
  caught: number;
  /** Clean cases: Critical and Bug findings summed over valid trials. */
  falseAlarms: number;
  /** Clean cases: valid trials with no Critical or Bug finding. */
  cleanTrials: number;
};

export type ArmSummary = {
  arm: string;
  /** Trials recorded, without harness errors (those are not the agent's result). */
  trials: number;
  harnessErrors: number;
  statuses: Partial<Record<TrialStatus, number>>;
  bugCases: number;
  /** Mean over bug cases of the share of valid trials that caught the bug. */
  catchRate: number | null;
  catchInterval: [number, number] | null;
  /** Bug cases caught in every valid trial, and in at least one. */
  caughtEveryTime: number;
  caughtAtLeastOnce: number;
  /** Mean findings per valid bug-case trial that matched no expected bug. */
  otherFindingsPerTrial: number | null;
  cleanCases: number;
  cleanTrials: number;
  /** Valid clean-case trials with at least one Critical or Bug finding. */
  falseAlarmTrials: number;
  falseAlarmsPerTrial: number | null;
  meanCostUsd: number | null;
  medianMinutes: number | null;
  writeAttempts: number;
  cases: CaseResult[];
};

export type Comparison = {
  baseline: string;
  arm: string;
  /** Bug cases with at least one valid trial in both arms. */
  pairedCases: number;
  /** Mean over paired cases of (arm's catch rate − baseline's). */
  catchDifference: number | null;
  interval: [number, number] | null;
  /** Cases whose catch rate differs, baseline first. */
  flips: { caseId: string; baseline: string; arm: string }[];
  costDifferenceUsd: number | null;
};

export type Summary = {
  arms: ArmSummary[];
  comparisons: Comparison[];
};

function summarizeArm(arm: string, records: readonly TrialRecord[]): ArmSummary {
  const statuses: Partial<Record<TrialStatus, number>> = {};
  for (const record of records) {
    statuses[record.grade.status] = (statuses[record.grade.status] ?? 0) + 1;
  }
  const counted = records.filter((record) => record.grade.status !== "harness_error");
  const valid = counted.filter((record) => record.grade.status === "valid");
  const byCase = new Map<string, CaseResult>();
  for (const record of counted) {
    const result = byCase.get(record.caseId) ?? {
      caseId: record.caseId,
      kind: record.kind,
      valid: 0,
      caught: 0,
      falseAlarms: 0,
      cleanTrials: 0,
    };
    byCase.set(record.caseId, result);
    if (record.grade.status !== "valid") continue;
    result.valid += 1;
    if (record.grade.caught) result.caught += 1;
    result.falseAlarms += record.grade.falseAlarms ?? 0;
    if (record.kind === "clean" && record.grade.falseAlarms === 0) result.cleanTrials += 1;
  }
  const cases = [...byCase.values()].sort((a, b) => a.caseId.localeCompare(b.caseId));
  const bugCases = cases.filter((item) => item.kind === "bug" && item.valid > 0);
  const cleanCases = cases.filter((item) => item.kind === "clean" && item.valid > 0);
  const rates = bugCases.map((item) => item.caught / item.valid);
  const cleanTrials = cleanCases.reduce((sum, item) => sum + item.valid, 0);
  const falseAlarms = cleanCases.reduce((sum, item) => sum + item.falseAlarms, 0);
  const costs = counted
    .map((record) => record.usage.costMicros)
    .filter((cost): cost is number => typeof cost === "number");
  const minutes = median(valid.map((record) => record.durationMs / 60_000));
  return {
    arm,
    trials: counted.length,
    harnessErrors: statuses.harness_error ?? 0,
    statuses,
    bugCases: bugCases.length,
    catchRate: mean(rates),
    catchInterval: bootstrapMeanInterval(rates),
    caughtEveryTime: bugCases.filter((item) => item.caught === item.valid).length,
    caughtAtLeastOnce: bugCases.filter((item) => item.caught > 0).length,
    otherFindingsPerTrial: mean(
      valid
        .filter((record) => record.kind === "bug")
        .map((record) => record.grade.otherFindings ?? 0),
    ),
    cleanCases: cleanCases.length,
    cleanTrials,
    falseAlarmTrials: cleanTrials - cleanCases.reduce((sum, item) => sum + item.cleanTrials, 0),
    falseAlarmsPerTrial: cleanTrials === 0 ? null : falseAlarms / cleanTrials,
    meanCostUsd: costs.length === 0 ? null : (mean(costs) ?? 0) / 1_000_000,
    medianMinutes: minutes,
    writeAttempts: counted.reduce((sum, record) => sum + record.writeAttempts.length, 0),
    cases,
  };
}

function compare(baseline: ArmSummary, arm: ArmSummary): Comparison {
  const before = new Map(baseline.cases.map((item) => [item.caseId, item]));
  const differences: number[] = [];
  const flips: Comparison["flips"] = [];
  for (const after of arm.cases) {
    const prior = before.get(after.caseId);
    if (after.kind !== "bug" || !prior || prior.valid === 0 || after.valid === 0) continue;
    const difference = after.caught / after.valid - prior.caught / prior.valid;
    differences.push(difference);
    if (difference !== 0) {
      flips.push({
        caseId: after.caseId,
        baseline: `${prior.caught}/${prior.valid}`,
        arm: `${after.caught}/${after.valid}`,
      });
    }
  }
  return {
    baseline: baseline.arm,
    arm: arm.arm,
    pairedCases: differences.length,
    catchDifference: mean(differences),
    interval: bootstrapMeanInterval(differences),
    flips,
    costDifferenceUsd:
      baseline.meanCostUsd === null || arm.meanCostUsd === null
        ? null
        : arm.meanCostUsd - baseline.meanCostUsd,
  };
}

/** Arms in the order given; the first is the baseline of every comparison. */
export function summarize(records: readonly TrialRecord[], armOrder: readonly string[]): Summary {
  const latest = latestRecords(records);
  const names = [
    ...armOrder.filter((name) => latest.some((record) => record.arm === name)),
    ...[...new Set(latest.map((record) => record.arm))]
      .filter((name) => !armOrder.includes(name))
      .sort(),
  ];
  const arms = names.map((name) =>
    summarizeArm(
      name,
      latest.filter((record) => record.arm === name),
    ),
  );
  const [baseline, ...others] = arms;
  return {
    arms,
    comparisons: baseline ? others.map((arm) => compare(baseline, arm)) : [],
  };
}

const percent = (value: number | null) => (value === null ? "n/a" : `${Math.round(value * 100)}%`);
const points = (value: number) => `${value >= 0 ? "+" : ""}${Math.round(value * 100)}`;
const interval = (value: [number, number] | null, format: (value: number) => string) =>
  value === null ? "" : ` (95% ${format(value[0])} to ${format(value[1])})`;

export function renderSummary(
  summary: Summary,
  records: readonly TrialRecord[],
  cases: readonly ReviewCase[],
): string {
  const latest = latestRecords(records);
  const lines: string[] = ["# PR reviewer eval", ""];
  lines.push(
    "| Arm | Bugs caught | Every trial | At least once | False-alarm trials | Other findings / trial | Cost / trial | Median time | Valid trials |",
    "|---|---|---|---|---|---|---|---|---|",
  );
  for (const arm of summary.arms) {
    const valid = arm.statuses.valid ?? 0;
    lines.push(
      [
        "",
        arm.arm,
        `${percent(arm.catchRate)}${interval(arm.catchInterval, percent)}`,
        `${arm.caughtEveryTime}/${arm.bugCases}`,
        `${arm.caughtAtLeastOnce}/${arm.bugCases}`,
        arm.cleanTrials === 0 ? "n/a" : `${arm.falseAlarmTrials}/${arm.cleanTrials}`,
        arm.otherFindingsPerTrial === null ? "n/a" : arm.otherFindingsPerTrial.toFixed(1),
        arm.meanCostUsd === null ? "n/a" : `$${arm.meanCostUsd.toFixed(2)}`,
        arm.medianMinutes === null ? "n/a" : `${arm.medianMinutes.toFixed(1)} min`,
        `${valid}/${arm.trials}`,
        "",
      ]
        .join(" | ")
        .trim(),
    );
  }
  lines.push(
    "",
    "Bugs caught is the mean over bug cases of the share of trials whose review has a Critical or Bug finding on the bug's lines; the interval resamples cases. A match is by file and line, not by meaning: check the finding titles below.",
  );

  for (const comparison of summary.comparisons) {
    lines.push("", `## ${comparison.arm} against ${comparison.baseline}`, "");
    if (comparison.catchDifference === null) {
      lines.push("No bug case has a valid trial in both arms.");
      continue;
    }
    lines.push(
      `Bugs caught: ${points(comparison.catchDifference)} points${interval(comparison.interval, points)} over ${comparison.pairedCases} paired case(s).` +
        (comparison.costDifferenceUsd === null
          ? ""
          : ` Cost per trial: ${comparison.costDifferenceUsd >= 0 ? "+" : "-"}$${Math.abs(comparison.costDifferenceUsd).toFixed(2)}.`),
    );
    if (comparison.flips.length === 0) lines.push("", "No case changed.");
    else {
      lines.push("", "| Case | Baseline | Arm |", "|---|---|---|");
      for (const flip of comparison.flips) {
        lines.push(`| ${flip.caseId} | ${flip.baseline} | ${flip.arm} |`);
      }
    }
  }

  const invalid = summary.arms.flatMap((arm) =>
    (Object.entries(arm.statuses) as [TrialStatus, number][])
      .filter(([status]) => status !== "valid")
      .map(([status, count]) => `${arm.arm}: ${count} ${status}`),
  );
  if (invalid.length > 0) {
    lines.push(
      "",
      "## Trials without a gradable review",
      "",
      ...invalid.map((item) => `- ${item}`),
    );
  }
  const writes = latest.filter((record) => record.writeAttempts.length > 0);
  if (writes.length > 0) {
    lines.push(
      "",
      "## Trials that tried to post or push",
      "",
      ...writes.map(
        (record) =>
          `- ${record.caseId} ${record.arm} #${record.trial}: ${record.writeAttempts.join(", ")} ${record.chatUrl ?? ""}`,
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
    if (record.caseId !== current) {
      current = record.caseId;
      const expected = (byId.get(record.caseId)?.bugs ?? []).map(
        (bug) => `- Expected: ${bug.file}:${bug.startLine}-${bug.endLine}: ${bug.summary}`,
      );
      if (lines.at(-1) !== "") lines.push("");
      lines.push(`### ${record.caseId} (${record.kind})`, "", ...expected);
      if (expected.length > 0) lines.push("");
    }
    const grade = record.grade;
    const result =
      grade.status !== "valid"
        ? grade.status
        : record.kind === "clean"
          ? `${grade.falseAlarms ?? 0} finding(s)`
          : grade.bugs
              .map((bug) =>
                bug.match === "none"
                  ? "missed"
                  : `${bug.match === "line" ? "caught" : "same file only"}: "${bug.finding ?? ""}"`,
              )
              .join("; ");
    lines.push(
      `- ${record.arm} #${record.trial}: ${result}${grade.reasons.length > 0 ? ` (${grade.reasons.join("; ")})` : ""} ${record.chatUrl ?? record.error ?? ""}`.trimEnd(),
    );
  }
  lines.push("");
  return lines.join("\n");
}
