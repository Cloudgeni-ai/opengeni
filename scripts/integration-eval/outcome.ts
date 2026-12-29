/** Turns one chat's events into its verdict; shared by `run` and `regrade`. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionEvent } from "./api";
import { DEADLINE_REASON } from "./drive";
import { gradeCase, type Verification } from "./grade";
import { parseReceipts } from "./receipts";
import type { ApprovalAttempt, EvalCase, Grade, RunRecord } from "./types";

/** The harness stopped this chat at the run deadline (its cancel left a reason in the events). */
export function stoppedAtDeadline(events: readonly SessionEvent[]): boolean {
  return events.some(
    (event) =>
      (event.type === "turn.cancelled" || event.type === "session.status.changed") &&
      (event.payload as { reason?: string } | null)?.reason === DEADLINE_REASON,
  );
}

/** The chat's last status change before the harness stopped it was waiting for model capacity. */
export function stalledOnCapacity(events: readonly SessionEvent[]): boolean {
  const statuses = events
    .filter((event) => event.type === "session.status.changed")
    .map((event) => (event.payload as { status?: string; reason?: string } | null) ?? {})
    .filter((payload) => payload.reason !== DEADLINE_REASON);
  return statuses.at(-1)?.status === "waiting_capacity";
}

type GradedFields = Pick<
  RunRecord,
  "grade" | "toolsUsed" | "cards" | "approvals" | "finalAnswerExcerpt" | "usage"
>;

/** Grades one finished chat from its events; shared by `run` and `regrade`. */
export function gradeEvents(
  testCase: EvalCase,
  events: SessionEvent[],
  timedOut: boolean,
  verification: Verification | null,
  receiptsFile: string,
  complete = true,
  attempts: readonly ApprovalAttempt[] = [],
): GradedFields {
  mkdirSync(join(receiptsFile, ".."), { recursive: true });
  const receipts = parseReceipts(events);
  writeFileSync(receiptsFile, JSON.stringify(receipts, null, 2));
  // A run still going at the deadline is the agent's verdict (looping or
  // stalled), not the harness's; an event history cut short is the harness's.
  // The main key couldn't decide an approval (the harness stopped the chat):
  // a setup problem, not the agent's verdict.
  const refused = attempts.find((attempt) => attempt.key === "main" && attempt.status === 403);
  let grade: Grade = !complete
    ? {
        pass: false,
        category: "harness_error",
        reasons: ["session events were cut short or trimmed"],
      }
    : refused
      ? {
          pass: false,
          category: "harness_error",
          reasons: [
            `the main key may not decide approvals here (403${refused.detail ? `: ${refused.detail.slice(0, 120)}` : ""}); for a personal connection it must be the owner's key`,
          ],
        }
      : timedOut && stalledOnCapacity(events)
        ? {
            pass: false,
            category: "harness_error",
            reasons: ["no model capacity (provider quota or capacity); not a product verdict"],
          }
        : timedOut
          ? {
              pass: false,
              category: "timeout",
              reasons: ["agent still active at the run deadline"],
            }
          : gradeCase(testCase, receipts, verification, attempts);
  if (
    !timedOut &&
    receipts.tools.length === 0 &&
    receipts.finalAnswer === "" &&
    receipts.cards.length === 0
  ) {
    grade = {
      pass: false,
      category: "harness_error",
      reasons: ["no answer and no tool calls", ...grade.reasons],
    };
  }
  return {
    grade,
    toolsUsed: receipts.tools.map((tool) => `${tool.effectiveName}${tool.errored ? "!" : ""}`),
    cards: receipts.cards.map((card) => card.capabilityName ?? card.capabilityId ?? "?"),
    approvals: receipts.approvals.map(
      (approval) => `${approval.name}:${approval.decision ?? "pending"}`,
    ),
    finalAnswerExcerpt: receipts.finalAnswer.slice(0, 600),
    usage: receipts.usage,
  };
}
