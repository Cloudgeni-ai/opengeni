import { type SessionEvent, parseCustomMcpSetupRequest } from "@opengeni/sdk";
import { ACTION_CAPACITY_WAIT_CODE, capacityWaitText } from "../../lib/subscription-failure-text";
import type { OpenGeniText } from "../../messages/runtime";
import type { AuthNeededItem, NoticeItem } from "../types";
import {
  type TimelineBuild,
  approvalKey,
  closeStreamingTail,
  finalizeOpen,
  rememberPresentationWait,
  resolveAnsweredApprovalWait,
} from "./build-state";
import { asRecord, stringValue } from "./values";

/** A machine refused because no card is on file. */
export function onCardRequired(
  timeline: TimelineBuild,
  event: SessionEvent,
  turnId: string | null,
): void {
  // The lasting record of a tool refused for a missing verified card:
  // it is in the conversation whenever the chat is read, unlike the
  // refused result, which is one of the turn's steps. Once per turn,
  // shared with the result's own notice below.
  const key = turnId ?? event.id;
  if (!timeline.cardRequiredNotices.has(key)) {
    timeline.cardRequiredNotices.add(key);
    closeStreamingTail(timeline);
    timeline.items.push({
      kind: "notice",
      id: `${event.id}-card-required`,
      tone: "failed",
      text: timeline.t("lib.format.sandboxUnavailableInApp"),
      cardRequired: true,
      occurredAt: event.occurredAt,
    });
  }
}

/** A switch to another subscription account. */
export function onAccountSwitched(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
): void {
  // One neutral receipt, not its provider-specific compatibility alias.
  // Never expose connection ids, personal labels, or provider error text.
  const text =
    payload.reason === "return_to_preferred"
      ? timeline.t("timeline.projection.returnedToYourPreferredModel")
      : payload.reason === "failover_cross_provider"
        ? timeline.t("timeline.projection.switchedToAFallbackModel")
        : timeline.t("timeline.projection.switchedToAnotherSubscriptionAccount");
  timeline.items.push({
    kind: "notice",
    id: event.id,
    tone: "input",
    text,
    occurredAt: event.occurredAt,
  });
}

/** A turn waiting for model capacity. */
export function onCapacityWaiting(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const capacityWait = capacityWaitPresentation(timeline.t, payload, turnId);
  const item: NoticeItem = {
    kind: "notice",
    id: event.id,
    tone: "waiting",
    text: capacityWait.text,
    capacityWait: {
      turnId: capacityWait.turnId,
      label: capacityWait.label,
      detail: capacityWait.detail,
    },
    occurredAt: event.occurredAt,
  };
  // A re-armed wait continues the same blocked span; one live wait per turn.
  timeline.openCapacityWaits = timeline.openCapacityWaits.filter((open) => {
    if ((open.capacityWait?.turnId ?? null) !== turnId) return true;
    open.resolvedAt = event.occurredAt;
    return false;
  });
  timeline.items.push(item);
  timeline.openCapacityWaits.push(item);
}

/** A turn waiting for the person to approve something. */
export function onRequiresAction(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  finalizeOpen(timeline, turnId, "complete", event.occurredAt);
  const askedIn = turnId ?? timeline.presentationTurnId;
  const rounds = approvalRoundsOf(payload);
  const decidedAlready = (id: string) =>
    timeline.approvalDecisions.get(approvalKey(askedIn, id, rounds.get(id)));
  // The calls named here have not run: they wait for the person.
  for (const callId of approvalCallIds(payload)) {
    const call = timeline.callsById.get(callId);
    if (
      call?.kind === "tool-call" &&
      call.status === "complete" &&
      call.output == null &&
      !decidedAlready(callId)
    ) {
      call.awaitingApproval = true;
    }
  }
  const approvalActions = approvalActionsOf(payload).map((action) => {
    const earlier = timeline.approvalWordingById.get(action.id);
    if (earlier) {
      const { facts: _later, ...rest } = action;
      return { ...rest, ...earlier };
    }
    const worded = { ...action, title: action.title ?? null };
    if (worded.title)
      timeline.approvalWordingById.set(action.id, {
        title: worded.title,
        ...(action.facts ? { facts: action.facts } : {}),
      });
    return worded;
  });
  const notice: NoticeItem = {
    kind: "notice",
    id: event.id,
    tone: "waiting",
    text: timeline.t("timeline.projection.approvalNeededTheTurnIs"),
    approval: true,
    ...(askedIn ? { approvalTurnId: askedIn } : {}),
    ...(approvalActions.length > 0 ? { approvalActions } : {}),
    occurredAt: event.occurredAt,
  };
  for (const action of approvalActions) {
    const known = decidedAlready(action.id);
    if (known) {
      applyAnswer(action, known);
      continue;
    }
    // A wait that had already ended is a separate ask, not this one again.
    const key = approvalKey(askedIn, action.id, rounds.get(action.id));
    const waits = (timeline.approvalWaitsByKey.get(key) ?? []).filter(
      (wait) => !wait.notice.resolvedAt,
    );
    waits.push({ notice, turnId });
    timeline.approvalWaitsByKey.set(key, waits);
  }
  timeline.latestApprovalWaitByTurn.set(askedIn, {
    notice,
    approvalId: stringValue(payload.approvalId),
  });
  if (
    approvalActions.length > 0 &&
    approvalActions.every((action) => action.decision !== undefined)
  ) {
    // Everything it asks was already answered: it is history at once.
    notice.resolvedAt = event.occurredAt;
    timeline.items.push(notice);
  } else {
    rememberPresentationWait(timeline, notice, turnId);
  }
}

/** The person's answer to an approval. */
export function onApprovalDecision(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  // The person answered: the wait reads as answered at once, saying how,
  // rather than waiting for the run to resume.
  if (event.duplicateOfEventId) return;
  const approvalId = stringValue(payload.approvalId);
  if (!approvalId || (payload.decision !== "approve" && payload.decision !== "reject")) return;
  // Opengeni itself rejects a call it refused or whose approval expired;
  // that is not the person's answer and never reads as theirs.
  const automatic =
    payload.decision === "reject" &&
    (payload.refusal !== undefined || event.clientEventId?.startsWith("system:") === true);
  const decision = automatic ? "automatic_reject" : payload.decision;
  // Only a server with decision cards on says that the words are the person's own.
  const declinedSaying =
    decision === "reject" && payload.messageBy === "person"
      ? stringValue(payload.message)?.trim()
      : undefined;
  const facts = factsOf(payload.shownFacts);
  const answer = {
    decision,
    ...(declinedSaying ? { declinedSaying } : {}),
    ...(facts.length > 0 ? { facts } : {}),
  } as const;
  const round = typeof payload.elicitationRound === "number" ? payload.elicitationRound : undefined;
  let key = approvalKey(turnId ?? timeline.presentationTurnId, approvalId, round);
  if (!timeline.approvalWaitsByKey.has(key) && (turnId === null || round === undefined)) {
    // An older decision can lack its turn or its MCP question round: it
    // answers the latest open question with its id that matches what it
    // does carry.
    for (const asked of timeline.approvalWaitsByKey.keys()) {
      const [askedTurn, askedId, askedRound] = asked.split("\u0000");
      if (askedId !== approvalId) continue;
      if (turnId !== null && askedTurn !== turnId) continue;
      if (round !== undefined && askedRound !== String(round)) continue;
      key = asked;
    }
  }
  timeline.approvalDecisions.set(key, answer);
  // The call it names stops waiting too: an approved call runs now, a
  // rejected one never will.
  const call = timeline.callsById.get(approvalId);
  if (call?.kind === "tool-call" && call.awaitingApproval) {
    delete call.awaitingApproval;
    if (decision === "approve") call.status = "running";
    else call.approvalRejected = automatic ? "automatic" : "person";
  }
  const waits = timeline.approvalWaitsByKey.get(key);
  if (!waits) {
    // An older request lists no actions: a decision for its turn answers
    // it, unless the request named another approval. Another turn's
    // decision never does.
    const latest = timeline.latestApprovalWaitByTurn.get(turnId ?? timeline.presentationTurnId);
    if (
      latest &&
      !latest.notice.approvalActions?.length &&
      (!latest.approvalId || latest.approvalId === approvalId)
    ) {
      latest.notice.unmatchedDecision = automatic ? "automatic" : "person";
    }
    return;
  }
  timeline.approvalWaitsByKey.delete(key);
  for (const open of waits) {
    const action = open.notice.approvalActions?.find((each) => each.id === approvalId);
    if (action) applyAnswer(action, answer);
    if (open.notice.approvalActions?.every((each) => each.decision !== undefined)) {
      resolveAnsweredApprovalWait(timeline, event, open.notice, turnId ?? open.turnId);
    }
  }
}

/** A connection that needs the person to sign in. */
export function onAuthNeeded(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const capability = capabilityAuthorizationRequest(payload.capability);
  const setupRequest = customMcpSetupRequest(payload.setupRequest);
  if (
    event.type === "tool.auth_needed" &&
    !stringValue(payload.toolName) &&
    stringValue(payload.serverId) !== "codex_apps"
  ) {
    // Historical optional-MCP initialize/tools-list credential misses are
    // setup availability, not evidence of a concrete conversational tool
    // call. Keep the raw event in Debug/audit but do not manufacture an
    // actionable reconnect card in the transcript. Actual tools/call auth
    // failures carry a concrete toolName and remain visible.
    return;
  }
  // Keep the whole structured payload — the renderer turns it into a clean
  // inline reconnect card, and the app starts the recovery flow off the
  // connectionId/resource. Losing it to a plain-text notice was the ugly
  // "linear.app needs to be reconnected." line users complained about.
  closeStreamingTail(timeline);
  timeline.items.push({
    kind: "auth-needed",
    id: event.id,
    turnId,
    serverId: typeof payload.serverId === "string" ? payload.serverId : null,
    canonicalServerId:
      typeof payload.canonicalServerId === "string" ? payload.canonicalServerId : null,
    connectionSubjectScope:
      payload.connectionSubjectScope === "subject" || payload.connectionSubjectScope === "workspace"
        ? payload.connectionSubjectScope
        : null,
    accountLabel: stringValue(payload.accountLabel) || null,
    source:
      capability || setupRequest
        ? "capability"
        : event.type === "tool.auth_needed"
          ? "tool"
          : "credential",
    providerDomain: stringValue(payload.providerDomain),
    connectionId: typeof payload.connectionId === "string" ? payload.connectionId : null,
    authoritySource: payload.authoritySource === "host" ? "host" : null,
    // The exact account reason beside a legacy-safe reason, when known.
    reason:
      payload.accountReason === "account_scope_fixed"
        ? "account_scope_fixed"
        : authNeededReason(
            payload.authoritySource === "host" && typeof payload.authorizationUrl === "string"
              ? (payload.hostReason ?? payload.reason)
              : payload.reason,
          ),
    scopes: stringList(payload.scopes),
    resource: typeof payload.resource === "string" ? payload.resource : null,
    toolName: typeof payload.toolName === "string" ? payload.toolName : null,
    authorizationUrl:
      typeof payload.authorizationUrl === "string" ? payload.authorizationUrl : null,
    capability,
    setupRequest,
    requestedSandboxId: stringValue(payload.requestedSandboxId) || null,
    ...(payload.purpose === "chrome" ? { purpose: "chrome" as const } : {}),
    occurredAt: event.occurredAt,
  });
}

/** The tool call ids a `session.requiresAction` payload asks a person to approve. */
function approvalCallIds(payload: Record<string, unknown>): string[] {
  const approvals = Array.isArray(payload.approvals) ? payload.approvals : [];
  const ids: string[] = [];
  for (const approval of approvals) {
    const record = asRecord(approval);
    const raw = asRecord(record.rawItem);
    const id = [raw.callId, raw.id, record.id, record.callId].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    if (id) ids.push(id);
  }
  return ids;
}

/** Recorded facts about an action, bounded and without empty ones. */
function factsOf(value: unknown): Array<{ label: string; value: string }> {
  return (Array.isArray(value) ? value : [])
    .slice(0, 12)
    .map((fact) => ({
      label: stringValue(asRecord(fact).label).trim(),
      value: stringValue(asRecord(fact).value).trim(),
    }))
    .filter((fact) => fact.label && fact.value);
}

type ApprovalAction = NonNullable<NoticeItem["approvalActions"]>[number];

/** Record the answer; what the card showed never replaces facts the server read. */
function applyAnswer(
  action: ApprovalAction,
  { facts: shown, ...answer }: Pick<ApprovalAction, "decision" | "declinedSaying" | "facts">,
): void {
  Object.assign(action, answer, !action.facts && shown ? { facts: shown, factsShown: true } : {});
}

/** The actions an approval request asks about, with their display titles when given. */
function approvalActionsOf(
  payload: Record<string, unknown>,
): NonNullable<NoticeItem["approvalActions"]> {
  const approvals = Array.isArray(payload.approvals) ? payload.approvals : [];
  const actions: NonNullable<NoticeItem["approvalActions"]> = [];
  for (const approval of approvals) {
    const record = asRecord(approval);
    const raw = asRecord(record.rawItem);
    // The same id `user.approvalDecision` answers (see `approvalCallIds`).
    const id = [raw.callId, raw.id, record.id, record.callId].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    if (!id) continue;
    const display = asRecord(record.display);
    const title = stringValue(display.title).trim();
    const toolName = stringValue(display.toolName).trim();
    // Beside the display, which stays the strict shape every client parses.
    const facts = factsOf(record.targetFacts);
    actions.push({
      id,
      title: title || null,
      ...(toolName ? { toolName } : {}),
      ...(facts.length > 0 ? { facts } : {}),
    });
  }
  return actions;
}

/** The MCP question round each approval asks about, by the id it is answered by. */
function approvalRoundsOf(payload: Record<string, unknown>): Map<string, number> {
  const rounds = new Map<string, number>();
  for (const approval of Array.isArray(payload.approvals) ? payload.approvals : []) {
    const record = asRecord(approval);
    const raw = asRecord(record.rawItem);
    const id = [raw.callId, raw.id, record.id, record.callId].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    const round = asRecord(record.elicitation).round;
    if (id && typeof round === "number") rounds.set(id, round);
  }
  return rounds;
}

/** Wait reasons that need a person or a policy change, not only time. */
const ACTION_CAPACITY_WAIT_REASONS: ReadonlySet<string> = new Set([
  "pinned_account_disabled",
  "pinned_account_ineligible",
  "model_not_allowed",
  "codex_relogin_required",
  "codex_plan_no_capacity",
  // Only sending the work again ends it (design 5.3 decision 4).
  "accepted_authority_unavailable",
]);

/**
 * A quota or capacity wait reads as "Waiting for capacity" with one plain
 * line: the message is answered as soon as there is room (the waiting turn
 * stays queued and resumes by itself when an account can serve it), or
 * sooner on another model. It names no time: the timeline cannot keep a
 * time current. Named rate limits and waits that a person must resolve
 * keep their explanation, and so does a wait on the account the chat is
 * pinned to: another model would not help it, automatic account choice does.
 * Every explanation is worded in the host's language from the recorded
 * reason or code; the recorded English text is never shown.
 */
function capacityWaitPresentation(
  t: OpenGeniText,
  payload: Record<string, unknown>,
  turnId: string | null,
): { turnId: string | null; label: string; detail: string; text: string } {
  if (
    ACTION_CAPACITY_WAIT_REASONS.has(stringValue(payload.waitReason)) ||
    payload.waitReason === "pinned_account_unavailable" ||
    payload.waitReason === "codex_rate_limited" ||
    payload.waitReason === "api_key_credits_exhausted" ||
    // A reason newer than this client that the server says needs a person.
    payload.actionRequired === true ||
    ACTION_CAPACITY_WAIT_CODE.test(stringValue(payload.code))
  ) {
    const detail = capacityWaitText(t, payload);
    return {
      turnId,
      label:
        stringValue(payload.waitReason) === "pinned_account_disabled"
          ? t("timeline.projection.needsYou")
          : t("timeline.projection.waiting"),
      detail,
      text: detail,
    };
  }
  return {
    turnId,
    label: CAPACITY_LIMIT_LABEL(t),
    detail: CAPACITY_LIMIT_DETAIL(t),
    text: `${CAPACITY_LIMIT_LABEL(t)}. ${CAPACITY_LIMIT_DETAIL(t)}`,
  };
}

const CAPACITY_LIMIT_LABEL = (t: OpenGeniText) => t("timeline.projection.waitingForCapacity");

const CAPACITY_LIMIT_DETAIL = (t: OpenGeniText) =>
  t("timeline.projection.messageAnsweredWhenThereIsRoom");

const AUTH_NEEDED_REASONS: ReadonlySet<string> = new Set([
  "missing_connection",
  "expired",
  "insufficient_scope",
  "refresh_failed",
  "personal_authority_unavailable",
  "unsupported_auth",
  "resource_scope_unavailable",
  "designated_credential_unavailable",
  "account_scope_fixed",
]);

function authNeededReason(value: unknown): AuthNeededItem["reason"] {
  return typeof value === "string" && AUTH_NEEDED_REASONS.has(value)
    ? (value as AuthNeededItem["reason"])
    : null;
}

function capabilityAuthorizationRequest(
  value: unknown,
): NonNullable<AuthNeededItem["capability"]> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  const source = record.source;
  const action = record.action;
  if (
    typeof record.id !== "string" ||
    typeof record.name !== "string" ||
    !["mcp", "api", "skill", "plugin"].includes(String(kind)) ||
    !["built_in", "library", "configured", "public_registry", "registry", "manual"].includes(
      String(source),
    ) ||
    !["connect", "add_credentials", "enable"].includes(String(action)) ||
    typeof record.rationale !== "string"
  ) {
    return null;
  }
  return {
    id: record.id,
    name: record.name,
    kind: kind as NonNullable<AuthNeededItem["capability"]>["kind"],
    source: source as NonNullable<AuthNeededItem["capability"]>["source"],
    action: action as NonNullable<AuthNeededItem["capability"]>["action"],
    rationale: record.rationale,
    requiredVariables: stringList(record.requiredVariables),
    ...connectInputs(record.inputs),
  };
}

/** The values a capability card asks the person for before connecting. */
function connectInputs(value: unknown): Pick<NonNullable<AuthNeededItem["capability"]>, "inputs"> {
  if (!Array.isArray(value)) return {};
  const inputs = value.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const input = entry as Record<string, unknown>;
    if (typeof input.id !== "string" || !input.id || typeof input.label !== "string") return [];
    return [
      {
        id: input.id,
        label: input.label,
        ...(typeof input.placeholder === "string" ? { placeholder: input.placeholder } : {}),
        ...(typeof input.value === "string" ? { value: input.value } : {}),
      },
    ];
  });
  return inputs.length > 0 ? { inputs } : {};
}

function customMcpSetupRequest(value: unknown): NonNullable<AuthNeededItem["setupRequest"]> | null {
  return parseCustomMcpSetupRequest(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
}
