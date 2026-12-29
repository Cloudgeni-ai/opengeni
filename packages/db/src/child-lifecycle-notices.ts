import {
  CHILD_PAUSED_REASON_MAX_BYTES,
  CHILD_PROGRESS_NOTE_MAX_BYTES,
  CHILD_REQUIRES_ACTION_MAX_REQUESTS,
  CHILD_REQUIRES_ACTION_OPTION_LABEL_MAX_BYTES,
  CHILD_REQUIRES_ACTION_PAYLOAD_MAX_BYTES,
  CHILD_REQUIRES_ACTION_QUESTION_PREVIEW_MAX_BYTES,
  approvalIdentifier,
  type ChildPausedPayload,
  type ChildProgressPayload,
  type ChildRequiresActionPayload,
  type ChildRequiresActionQuestion,
  type ChildRequiresActionRequest,
  type ChildRequiresActionResolvedPayload,
  type ChildWaitingCapacityPayload,
  type HumanInputQuestion,
  secretUseApprovalIdFromQuestionId,
} from "@opengeni/contracts";
import type { StoredSessionAdmissionBlock } from "./session-admission-block";
import {
  capacityWaitProviderName,
  capacityWaitResetText,
  isPinnedAccountWaitReason,
} from "./capacity-wait-attention";

/**
 * Child lifecycle notices (`child_requires_action`,
 * `child_requires_action_resolved`, `child_paused`, `child_waiting_capacity`,
 * `child_progress`) are produced only while this process-global flag is on.
 * The deployment value is `OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED`, parsed
 * once at boot by `@opengeni/config` (`settings.childLifecycleNoticesEnabled`)
 * and installed here by the API app and both worker roles. Rolling hazard: a
 * worker from before these kinds existed throws in `mapSessionSystemUpdate`
 * on an unknown kind, and current workers drop a row they cannot parse, so a
 * release turns the flag on only once its whole fleet runs the candidate, or
 * from its first rollout when the live and candidate
 * `child-lifecycle-notice-protocol.gen.json` are byte-identical. Changing
 * anything here an older consumer relies on (dedupe keys, `sourceId`,
 * classification, summary, lineage) requires bumping
 * `CHILD_LIFECYCLE_NOTICE_PROTOCOL_REVISION`. Delivery and consumption of an
 * already committed notice never read the flag; only production does.
 */
let childLifecycleNoticesEnabledFlag = false;

export function configureChildLifecycleNotices(input: { enabled: boolean }): void {
  childLifecycleNoticesEnabledFlag = input.enabled === true;
}

export function childLifecycleNoticesEnabled(): boolean {
  return childLifecycleNoticesEnabledFlag;
}

/** Bounded UTF-8 prefix with an explicit marker; never splits a code point. */
export function boundedChildNoticeText(
  value: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(value);
  if (bytes.byteLength <= maxBytes) return { text: value, truncated: false };
  const marker = "…";
  const budget = Math.max(0, maxBytes - encoder.encode(marker).byteLength);
  let end = Math.min(budget, bytes.byteLength);
  while (end > 0 && end < bytes.byteLength && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return { text: `${new TextDecoder().decode(bytes.subarray(0, end))}${marker}`, truncated: true };
}

export const CHILD_LIFECYCLE_DEDUPE_PREFIX = {
  requiresAction: "child-requires-action",
  requiresActionResolved: "child-requires-action-resolved",
  paused: "child-paused",
  waitingCapacity: "child-waiting-capacity",
  progress: "child-progress",
} as const;

export function childRequiresActionDedupeKey(input: {
  childSessionId: string;
  turnId: string;
  turnGeneration: number;
}): string {
  return `${CHILD_LIFECYCLE_DEDUPE_PREFIX.requiresAction}:${input.childSessionId}:${input.turnId}:${input.turnGeneration}`;
}

/**
 * One notice for each time a message can't go on, and cause: a block that an
 * access change releases and the next start puts back is not news to the
 * parent. Once the message has run, a later block is.
 */
export function childAdmissionBlockedDedupeKey(input: {
  childSessionId: string;
  turnId: string;
  turnGeneration: number;
  reason: StoredSessionAdmissionBlock["reason"];
}): string {
  return `${CHILD_LIFECYCLE_DEDUPE_PREFIX.requiresAction}:${input.childSessionId}:${input.turnId}:admission:${input.reason}:${input.turnGeneration}`;
}

/** A `child_requires_action` of a child that can't start: there is nothing to answer. */
export function isChildAdmissionBlockedNotice(
  payload: Pick<ChildRequiresActionPayload, "requests" | "truncated">,
): boolean {
  return payload.requests.length === 0 && !payload.truncated;
}

export function childRequiresActionResolvedDedupeKey(input: {
  childSessionId: string;
  turnId: string;
  turnGeneration: number;
  requestId: string | null;
  approvalId: string | null;
}): string {
  return `${CHILD_LIFECYCLE_DEDUPE_PREFIX.requiresActionResolved}:${input.childSessionId}:${input.turnId}:${input.turnGeneration}:${input.requestId ?? input.approvalId ?? "unknown"}`;
}

export function childPausedDedupeKey(input: { childSessionId: string; receiptId: string }): string {
  return `${CHILD_LIFECYCLE_DEDUPE_PREFIX.paused}:${input.childSessionId}:${input.receiptId}`;
}

export function childWaitingCapacityDedupeKey(input: {
  childSessionId: string;
  waiterId: string;
  /**
   * The reset a restatement names (ISO, or null when none is known). A key
   * from it alone is kept for notices written before every restatement
   * carried `restatedReasonSequence`; the first notice of a waiter has no
   * suffix.
   */
  restatedResetsAt?: string | null;
  /**
   * Sequence of the child's waiting event appended with the restatement.
   * Every restatement carries it and it takes precedence over
   * `restatedResetsAt`, so a restatement whose text recurs within one wait
   * (a second "no reset time is known") is never dropped as a duplicate.
   */
  restatedReasonSequence?: number;
}): string {
  const base = `${CHILD_LIFECYCLE_DEDUPE_PREFIX.waitingCapacity}:${input.childSessionId}:${input.waiterId}`;
  return input.restatedReasonSequence !== undefined
    ? `${base}:reason:${input.restatedReasonSequence}`
    : input.restatedResetsAt === undefined
      ? base
      : `${base}:${input.restatedResetsAt ?? "unknown"}`;
}

export function childProgressDedupeKey(input: {
  childSessionId: string;
  receiptId: string;
}): string {
  return `${CHILD_LIFECYCLE_DEDUPE_PREFIX.progress}:${input.childSessionId}:${input.receiptId}`;
}

/** Bounded, secret-free tool name of a serialized SDK approval interruption. */
function approvalToolName(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const approval = value as Record<string, unknown>;
  const rawItem =
    approval.rawItem && typeof approval.rawItem === "object"
      ? (approval.rawItem as Record<string, unknown>)
      : null;
  const candidate = rawItem?.name ?? approval.name;
  return typeof candidate === "string" && candidate.length > 0
    ? boundedChildNoticeText(candidate, 128).text
    : null;
}

/**
 * A question only a person can answer, never the agent above: a secret, a
 * Skill review confirmation, or Opengeni's own secret-use approval.
 */
export function humanInputQuestionIsPersonOnly(question: HumanInputQuestion): boolean {
  return (
    question.kind === "secret" ||
    question.skillReview != null ||
    secretUseApprovalIdFromQuestionId(question.id) !== null
  );
}

/** Compact, secret-free copy of one question: ids, kind, prompt and option labels. */
function compactChildQuestion(question: HumanInputQuestion): ChildRequiresActionQuestion {
  return {
    id: question.id,
    kind: question.kind,
    prompt: boundedChildNoticeText(
      typeof question.prompt === "string" ? question.prompt : "",
      CHILD_REQUIRES_ACTION_QUESTION_PREVIEW_MAX_BYTES,
    ).text,
    required: question.required !== false,
    options:
      question.kind === "secret"
        ? []
        : (question.options ?? []).map((option) => ({
            id: option.id,
            label: boundedChildNoticeText(
              option.label,
              CHILD_REQUIRES_ACTION_OPTION_LABEL_MAX_BYTES,
            ).text,
          })),
    ...(question.skillReview != null || secretUseApprovalIdFromQuestionId(question.id) !== null
      ? { humanOnly: true as const }
      : {}),
  };
}

/**
 * Build the bounded child_requires_action payload from the child's frozen
 * human-input requests and pending approvals. Typed facts, a bounded
 * first-question preview and a compact copy of every question (ids, kind,
 * prompt, option labels) cross to the parent so its agent can answer:
 * never subject ids, secret specs, credentials, or raw tool arguments. The
 * whole payload stays within CHILD_REQUIRES_ACTION_PAYLOAD_MAX_BYTES: compact
 * questions are dropped from trailing requests first, then trailing requests
 * themselves, recording `truncated`.
 */
export function buildChildRequiresActionPayload(input: {
  childSessionId: string;
  childTurnId: string;
  childTurnGeneration: number;
  humanInputRequests: ReadonlyArray<{
    id: string;
    questions: readonly HumanInputQuestion[];
    allowSkip: boolean;
    expiresAt?: Date | null;
  }>;
  pendingApprovals: readonly unknown[];
}): ChildRequiresActionPayload {
  const requests: ChildRequiresActionRequest[] = [];
  for (const request of input.humanInputRequests) {
    const first = request.questions[0];
    requests.push({
      kind: "human_input",
      requestId: request.id,
      questionCount: request.questions.length,
      firstQuestion: boundedChildNoticeText(
        typeof first?.prompt === "string" ? first.prompt : "",
        CHILD_REQUIRES_ACTION_QUESTION_PREVIEW_MAX_BYTES,
      ).text,
      allowSkip: request.allowSkip,
      expiresAt: request.expiresAt ? request.expiresAt.toISOString() : null,
      questions: request.questions.map(compactChildQuestion),
    });
  }
  const seenApprovals = new Set<string>();
  for (const pending of input.pendingApprovals) {
    const approvalId = approvalIdentifier(pending);
    if (!approvalId || seenApprovals.has(approvalId)) continue;
    seenApprovals.add(approvalId);
    requests.push({
      kind: "approval",
      approvalId: boundedChildNoticeText(approvalId, 256).text,
      toolName: approvalToolName(pending),
    });
  }
  let truncated = requests.length > CHILD_REQUIRES_ACTION_MAX_REQUESTS;
  let bounded = requests.slice(0, CHILD_REQUIRES_ACTION_MAX_REQUESTS);
  const build = (): ChildRequiresActionPayload => ({
    type: "child_requires_action",
    childSessionId: input.childSessionId,
    childTurnId: input.childTurnId,
    childTurnGeneration: input.childTurnGeneration,
    requests: bounded,
    truncated,
  });
  let payload = build();
  // Compact questions are a convenience: drop them (last request first)
  // before dropping a whole request.
  for (
    let index = bounded.length - 1;
    index >= 0 &&
    Buffer.byteLength(JSON.stringify(payload)) > CHILD_REQUIRES_ACTION_PAYLOAD_MAX_BYTES;
    index -= 1
  ) {
    const request = bounded[index]!;
    if (request.kind !== "human_input" || request.questions === undefined) continue;
    const { questions: _omitted, ...withoutQuestions } = request;
    bounded = [...bounded.slice(0, index), withoutQuestions, ...bounded.slice(index + 1)];
    payload = build();
  }
  while (
    bounded.length > 0 &&
    Buffer.byteLength(JSON.stringify(payload)) > CHILD_REQUIRES_ACTION_PAYLOAD_MAX_BYTES
  ) {
    bounded = bounded.slice(0, -1);
    truncated = true;
    payload = build();
  }
  return payload;
}

export function childRequiresActionSummary(
  childSessionId: string,
  payload: ChildRequiresActionPayload,
): string {
  const humanInputs = payload.requests.filter((request) => request.kind === "human_input");
  const approvals = payload.requests.filter((request) => request.kind === "approval");
  const first = humanInputs[0];
  const lines = [
    `Worker ${childSessionId} is blocked and needs input (turn ${payload.childTurnId}).`,
  ];
  if (first && first.kind === "human_input") {
    lines.push(
      `It asked: ${first.firstQuestion}${first.questionCount > 1 ? ` (+${first.questionCount - 1} more question${first.questionCount > 2 ? "s" : ""})` : ""}${humanInputs.length > 1 ? ` [${humanInputs.length} open requests]` : ""}.`,
    );
  }
  if (approvals.length > 0) {
    const names = approvals
      .map((request) => (request.kind === "approval" ? request.toolName : null))
      .filter((name): name is string => name !== null);
    lines.push(
      `${approvals.length} tool approval${approvals.length > 1 ? "s are" : " is"} waiting for a human${names.length > 0 ? ` (${names.join(", ")})` : ""}.`,
    );
  }
  if (payload.truncated) lines.push("The request list was truncated.");
  if (
    humanInputs.some((request) => request.kind === "human_input" && request.questions === undefined)
  ) {
    lines.push(
      "Some questions did not fit this notice; read the worker's request_human_input call with session_events before answering.",
    );
  }
  return lines.join(" ");
}

const CHILD_ADMISSION_BLOCKED: Record<StoredSessionAdmissionBlock["reason"], string> = {
  initiator_membership_required:
    "the person its message was sent for no longer has access to this workspace. A workspace admin can restore their access, and the worker then starts by itself.",
  personal_resource_grant_required:
    "it needs a person's approval to use a personal machine or another personal resource. They can give it in the worker's chat, and the worker then starts by itself.",
  database_claim_rejected:
    "the server refused its message. The worker's chat says more, and a person can try again there.",
};

export function childAdmissionBlockedSummary(
  childSessionId: string,
  reason: StoredSessionAdmissionBlock["reason"],
): string {
  return `Worker ${childSessionId} can't start: ${CHILD_ADMISSION_BLOCKED[reason]} No result comes until then.`;
}

export function childRequiresActionResolvedSummary(
  childSessionId: string,
  payload: ChildRequiresActionResolvedPayload,
): string {
  const subject = payload.requestId ? "input request" : "approval";
  return `Worker ${childSessionId}: its ${subject} was ${payload.outcome} (by ${payload.respondedByKind.replace("_", " ")}); the worker is no longer blocked on it.`;
}

export function childPausedSummary(childSessionId: string, payload: ChildPausedPayload): string {
  const base = `Worker ${childSessionId} was paused by ${payload.actorKind === "agent" ? "an agent" : payload.actorKind === "api" ? "the API" : "a human"}.`;
  return payload.reason ? `${base} Reason: ${payload.reason}` : base;
}

export function childWaitingCapacitySummary(
  childSessionId: string,
  payload: ChildWaitingCapacityPayload,
  explanation?: string,
  options: { waitReason?: string } = {},
): string {
  const name = capacityWaitProviderName(payload.provider);
  // Rows from before `resetsAt` existed keep their original wording.
  if (payload.resetsAt === undefined) {
    return `Worker ${childSessionId} is waiting for ${payload.provider === "codex" ? "Codex" : "xAI"} provider capacity${payload.nextCheckAt ? ` (next check ${payload.nextCheckAt})` : ""}; its turn resumes automatically.`;
  }
  const reset = capacityWaitResetText(payload.resetsAt);
  if (explanation && options.waitReason && isPinnedAccountWaitReason(options.waitReason)) {
    // The pin keeps the turn on its account whatever the model, so a model
    // switch is no way out: returning the worker to automatic account choice is.
    const roomAgain =
      reset && options.waitReason === "pinned_account_unavailable"
        ? ` That account is expected to have room again around ${reset}.`
        : "";
    return `Worker ${childSessionId} is blocked. ${explanation}${roomAgain} To switch the worker back to automatic account choice, call the setSessionModelAccount action for it with connectionId null and provider ${payload.provider}; its waiting turn then continues on another account.`;
  }
  if (explanation && options.waitReason === "accepted_authority_unavailable") {
    // The work's own account access is missing, so no other model continues
    // it: the explanation says what does.
    return `Worker ${childSessionId} is blocked. ${explanation}`;
  }
  if (explanation) {
    return `Worker ${childSessionId} is blocked. ${explanation}${reset ? ` Expected around ${reset}.` : ""} To continue on a different model, use session_set_model; its waiting turn then continues on that model.`;
  }
  return `Worker ${childSessionId} is blocked: no ${name} subscription has capacity ${reset ? `until about ${reset}` : "and no reset time is known"}. Its turn resumes by itself then. To continue sooner, switch the worker to a model with capacity with session_set_model; its waiting turn then continues on that model.`;
}

export function childProgressSummary(
  childSessionId: string,
  payload: ChildProgressPayload,
): string {
  return `Worker ${childSessionId} progress: ${payload.progressNote}`;
}

export function boundedChildPausedReason(reason: string | null | undefined): string | null {
  if (reason === null || reason === undefined || reason.length === 0) return null;
  return boundedChildNoticeText(reason, CHILD_PAUSED_REASON_MAX_BYTES).text;
}

export function boundedChildProgressNote(note: string): string {
  return boundedChildNoticeText(note, CHILD_PROGRESS_NOTE_MAX_BYTES).text;
}
