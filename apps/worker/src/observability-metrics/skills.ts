import {
  BundledSkillId,
  SandboxBackend,
  type SkillReadKind,
  type SkillUseSource,
} from "@opengeni/contracts";
import type { Observability } from "@opengeni/observability";
import { REPOSITORY_SKILL_DISCOVERY_ERROR_CLASSES } from "@opengeni/runtime";

const REPOSITORY_SKILL_DISCOVERY_ERROR_CLASS_SET: ReadonlySet<string> = new Set(
  REPOSITORY_SKILL_DISCOVERY_ERROR_CLASSES,
);

const REPOSITORY_SKILL_DISCOVERY_HANDLING = new Set(["propagated", "degraded", "unreachable"]);

/** Failed repository skill discovery runs by bounded error class. `handling`
 * says whether the turn continued without repository skills (`degraded`,
 * `unreachable`) or the error reached turn recovery (`propagated`). */
export function recordRepositorySkillDiscoveryFailure(
  observability: Observability,
  input: { backend: string; errorClass: string; handling: string },
): void {
  observability.incrementCounter({
    name: "opengeni_repository_skill_discovery_failures_total",
    help: "Failed repository skill discovery runs by bounded error class and handling (propagated reached turn recovery; degraded and unreachable continued without repository skills).",
    labels: {
      backend: SandboxBackend.safeParse(input.backend).success ? input.backend : "unknown",
      error_class: REPOSITORY_SKILL_DISCOVERY_ERROR_CLASS_SET.has(input.errorClass)
        ? input.errorClass
        : "other",
      handling: REPOSITORY_SKILL_DISCOVERY_HANDLING.has(input.handling) ? input.handling : "other",
    },
  });
}

/** One unusable repository skill search path or skill folder skipped in a
 * run that otherwise completed. Counts entries, not runs. */
export function recordRepositorySkillEntrySkipped(
  observability: Observability,
  input: { backend: string; errorClass: string },
): void {
  observability.incrementCounter({
    name: "opengeni_repository_skill_entries_skipped_total",
    help: "Repository skill search paths or skill folders skipped because the workspace answered but the entry could not be used, by bounded error class. Counts entries, not discovery runs.",
    labels: {
      backend: SandboxBackend.safeParse(input.backend).success ? input.backend : "unknown",
      error_class: REPOSITORY_SKILL_DISCOVERY_ERROR_CLASS_SET.has(input.errorClass)
        ? input.errorClass
        : "other",
    },
  });
}

export type CodeSearchCallOutcome =
  | "completed"
  | "decision_unavailable"
  | "decision_rejected"
  | "workspace_unavailable"
  | "invalid_arguments"
  | "breaker_open"
  | "cancelled"
  | "failed";

/** One code-search call and the typed decision inference it used. */
export function recordCodeSearchCall(
  observability: Observability,
  input: {
    outcome: CodeSearchCallOutcome;
    durationSeconds: number;
    decisionRequests: number;
    decisionCostUsd: number | null;
  },
): void {
  observability.incrementCounter({
    name: "opengeni_code_search_calls_total",
    help: "Decision-model-backed code_search tool calls by outcome.",
    labels: { outcome: input.outcome },
  });
  observability.observeHistogram({
    name: "opengeni_code_search_duration_seconds",
    help: "Wall time of one code_search tool call.",
    buckets: [0.5, 1, 2, 4, 8, 15, 30, 60],
    labels: { outcome: input.outcome },
    value: Math.max(0, input.durationSeconds),
  });
  if (input.decisionRequests > 0) {
    observability.incrementCounter({
      name: "opengeni_code_search_decision_requests_total",
      help: "Typed decision requests made by code_search.",
      amount: input.decisionRequests,
    });
  }
  if (input.decisionCostUsd !== null && input.decisionCostUsd > 0) {
    observability.incrementCounter({
      name: "opengeni_code_search_decision_cost_micro_usd_total",
      help: "Known decision cost of code_search, in micro-USD; usage events identify estimates.",
      amount: Math.round(input.decisionCostUsd * 1_000_000),
    });
  }
}

/**
 * One skill_read call. Labels are closed sets: `skill` is a built-in id or
 * `custom` for every other Skill, so tenant Skill ids, names, and requested
 * identifiers never become labels. `source` is `unknown` when the read was
 * refused before a Skill resolved.
 */
export function recordSkillRead(
  observability: Observability,
  read: {
    caller: "model" | "codemode";
    kind: SkillReadKind;
    source: SkillUseSource | null;
    /** The resolved Skill id, or the requested identifier when none resolved. */
    skill: string;
  },
): void {
  observability.incrementCounter({
    name: "opengeni_skill_reads_total",
    help: "skill_read calls by Skill source, built-in Skill id (custom for any other Skill), result kind, and caller.",
    labels: {
      source: read.source ?? "unknown",
      skill: skillReadMetricLabel(read.source, read.skill),
      kind: read.kind,
      caller: read.caller,
    },
  });
}

/**
 * One skill_checkout call. Labels are closed sets and never carry Skill ids,
 * names, or paths. Phases that did not run are not observed.
 */
export function recordSkillCheckout(
  observability: Observability,
  checkout: {
    outcome: "written" | "unchanged" | "refused" | "failed";
    selection: "all" | "paths";
    written: number;
    unchanged: number;
    resolveSeconds: number | null;
    sandboxSeconds: number | null;
    writeSeconds: number | null;
    totalSeconds: number;
  },
): void {
  observability.incrementCounter({
    name: "opengeni_skill_checkouts_total",
    help: "skill_checkout calls by outcome and whether they selected specific paths.",
    labels: { outcome: checkout.outcome, selection: checkout.selection },
  });
  const phases = [
    ["resolve", checkout.resolveSeconds],
    ["sandbox", checkout.sandboxSeconds],
    ["write", checkout.writeSeconds],
    ["total", checkout.totalSeconds],
  ] as const;
  for (const [phase, seconds] of phases) {
    if (seconds === null) continue;
    observability.observeHistogram({
      name: "opengeni_skill_checkout_duration_seconds",
      help: "Wall time of skill_checkout phases: resolve (authority and Skill read), sandbox (filesystem handle, including lazy box start), write (batched file write), and total.",
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 30, 60],
      labels: { phase, outcome: checkout.outcome },
      value: Math.max(0, seconds),
    });
  }
  for (const [result, amount] of [
    ["written", checkout.written],
    ["unchanged", checkout.unchanged],
  ] as const) {
    if (amount <= 0) continue;
    observability.incrementCounter({
      name: "opengeni_skill_checkout_files_total",
      help: "Files skill_checkout wrote or found already present with the same content.",
      labels: { result },
      amount,
    });
  }
}

function skillReadMetricLabel(source: SkillUseSource | null, skill: string): string {
  if (source !== null && source !== "builtin") return "custom";
  // A refused read may name a built-in by its plain name.
  for (const candidate of source === null ? [skill, `builtin:${skill}`] : [skill]) {
    const parsed = BundledSkillId.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return "custom";
}
