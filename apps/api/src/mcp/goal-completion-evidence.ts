import type { SessionGoal } from "@opengeni/contracts";

/** The goal ledger's evidence limit (SessionGoal evidence). */
export const GOAL_EVIDENCE_MAX_CHARACTERS = 8192;

export type GoalRequirementCheck = { requirement: string; check: string };

/**
 * The ledger evidence for `goal_complete`: the agent's summary followed by one
 * line per requirement it checked. A goal that states success criteria needs at
 * least one check, so completion names what was verified rather than only
 * claiming success. Nothing here judges whether the checks match the criteria;
 * an obviously missing list or an oversized ledger is refused with an error the
 * agent can act on, and nothing is written.
 */
export function goalCompletionEvidence(
  goal: Pick<SessionGoal, "status" | "successCriteria">,
  summary: string,
  requirementChecks: readonly GoalRequirementCheck[] | undefined,
): string {
  const checks = (requirementChecks ?? [])
    .map((entry) => ({ requirement: entry.requirement.trim(), check: entry.check.trim() }))
    .filter((entry) => entry.requirement && entry.check);
  // Repeating a completion of an already completed goal stays a no-op.
  if (checks.length === 0 && goal.successCriteria?.trim() && goal.status !== "completed") {
    throw new Error(
      "Goal not completed: it states success criteria, so list each requirement or criterion in requirementChecks with how you checked it against the final state, then call goal_complete again.",
    );
  }
  const evidence =
    checks.length === 0
      ? summary
      : `${summary.trimEnd()}\n\nRequirement checks:\n${checks
          .map((entry) => `- ${entry.requirement}: ${entry.check}`)
          .join("\n")}`;
  if (evidence.length > GOAL_EVIDENCE_MAX_CHARACTERS) {
    throw new Error(
      `Goal not completed: evidence and requirementChecks together are ${evidence.length} characters, over the ${GOAL_EVIDENCE_MAX_CHARACTERS}-character ledger limit. Shorten them and call goal_complete again.`,
    );
  }
  return evidence;
}
