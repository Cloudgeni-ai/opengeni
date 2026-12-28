import { withoutProviderTrackingInText } from "@opengeni/contracts/citation-urls";
import { rewriteClaudeCiteTags } from "@opengeni/contracts/claude-cite-tags";
import { withoutProviderCitationHandles } from "@opengeni/contracts/provider-citation-handles";
import {
  type SessionEvent,
  type TimelineAnnotation,
  parseMediaGenerationResult,
} from "@opengeni/sdk";
import { parseHumanInputDelegation } from "../../human-input-delegation";
import { answeredDecisionCardTitle } from "../decision-card-link";
import type { OpenGeniText } from "../../messages/runtime";
import { refusedUpdateText } from "../refused-update-copy";
import type {
  AgentMessageItem,
  AutomationRunPresentation,
  MachineInputBatchItem,
  UserMessageItem,
} from "../types";
import {
  type TimelineBuild,
  clearUnscopedTerminalTracking,
  closeStreamingTail,
  last,
  rememberAgentResponse,
} from "./build-state";
import { humanInputItemFromResponse } from "./human-input";
import { asRecord, assistantMessagePhase, stringValue } from "./values";
import { workerCompletionPayload } from "./workers";

/** A message to the agent, from the person or from another chat. */
export function onUserMessage(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  // A steering message must not mark in-flight tools complete; it only
  // ends whatever text was streaming. Turn lifecycle events finalize.
  clearUnscopedTerminalTracking(timeline);
  closeStreamingTail(timeline);
  const childCompletion = workerCompletionPayload(payload.childCompletion);
  if (childCompletion) {
    timeline.workerSessions.add(childCompletion.childSessionId);
    timeline.pendingWorkerSessions.delete(childCompletion.childSessionId);
    timeline.items.push({
      kind: "worker-completion",
      id: event.id,
      turnId,
      occurredAt: event.occurredAt,
      childSessionId: childCompletion.childSessionId,
      childStatus: childCompletion.childStatus,
      goalStatus: childCompletion.goalStatus,
      goalText: childCompletion.goalText,
      evidence: childCompletion.evidence,
      pausedReason: childCompletion.pausedReason,
      text: stringValue(payload.text),
    });
    return;
  }
  const voiceMessage = realtimeVoiceMessage(timeline.t, payload);
  const sender = messageSender(payload.initiator);
  const humanInputDelegation = parseHumanInputDelegation(payload.modelContext);
  const answersCard = answeredDecisionCardTitle(payload.modelContext);
  if (answersCard) {
    // Asked again after an answer is a new question, even in the same words.
    for (const [cardId, title] of timeline.decisionCardTitles)
      if (title === answersCard) timeline.decisionCardTitles.delete(cardId);
  }
  const userMessage: UserMessageItem = {
    kind: "user-message",
    id: event.id,
    ...(event.clientEventId ? { reconciliationKey: `user-message:${event.clientEventId}` } : {}),
    text: voiceMessage?.text ?? stringValue(payload.text),
    annotations: timelineAnnotations(payload.annotations),
    annotationSource: {
      kind: "user_message",
      eventId: event.id,
      eventType: "user.message",
      sequence: event.sequence,
      turnId,
      text: voiceMessage?.text ?? stringValue(payload.text),
    },
    ...(voiceMessage ? { presentation: voiceMessage.presentation } : {}),
    resources: resourceRefs(payload.resources),
    tools: toolRefs(payload.tools),
    ...(sender ? { sender } : {}),
    ...(humanInputDelegation ? { humanInputDelegation } : {}),
    ...(answersCard ? { answersCard } : {}),
    occurredAt: event.occurredAt,
  };
  timeline.items.push(userMessage);
  if (
    timeline.runningTurnId !== null &&
    (payload.delivery === "steer" || payload.routing === "accepted_for_steering")
  ) {
    timeline.steerBubblesAwaitingHandover.push({
      bubble: userMessage,
      turnId: timeline.runningTurnId,
    });
  }
}

/** An answer to a question the agent asked. */
export function onHumanInputResponse(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
): void {
  // A structured answer resumes the frozen tool call rather than adding a
  // synthetic user.message to model history. Keep the original question
  // and the resolved human choice together as first-class chat history;
  // neither belongs behind the generic activity fold. An agent's answer
  // is the exception: readable turns fold it into work.
  const item = humanInputItemFromResponse(event, payload, timeline.humanInputRequests);
  if (!item) return;
  closeStreamingTail(timeline);
  timeline.items.push(item);
}

/** A background update that reached its end. */
export function onSystemUpdateSettled(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
): void {
  // An operator retirement is a passive historical receipt, not a new
  // prompt or model-input delivery. Reuse the existing agent-result row
  // while ordinary turn-input settlement metadata remains quiet.
  if (payload.notificationOnly !== true || payload.reason !== "operator_retirement") return;
  const members = machineInputMembers(payload.members).filter(
    (member) => member.kind === "child_terminal_result" && member.classification === "failure",
  );
  if (members.length === 0) return;
  for (const member of members) {
    timeline.workerSessions.add(member.sourceId);
    timeline.pendingWorkerSessions.delete(member.sourceId);
  }
  timeline.items.push({
    kind: "machine-input-batch",
    id: event.id,
    turnId: null,
    members,
    occurredAt: event.occurredAt,
  });
}

/** Background updates the agent will not get. Only one the chat could not take
 * in is news: a Stop or a result the agent already read needs no line. */
export function onSystemUpdateCancelled(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
): void {
  if (payload.reason !== "admission_refused") return;
  for (const member of machineInputMembers(payload.members)) {
    if (member.kind === "child_terminal_result") {
      timeline.workerSessions.add(member.sourceId);
      timeline.pendingWorkerSessions.delete(member.sourceId);
    }
    timeline.items.push({
      kind: "notice",
      id: `${event.id}-${member.id}`,
      tone: "failed",
      text: refusedUpdateText(timeline.t, member),
      refusedUpdate: member,
      occurredAt: event.occurredAt,
    });
  }
}

/** Background updates handed to the agent. */
export function onSystemUpdateDelivered(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const inputs = machineInputMembers(payload.members);
  for (const input of inputs) {
    if (input.kind === "child_terminal_result") {
      timeline.workerSessions.add(input.sourceId);
      timeline.pendingWorkerSessions.delete(input.sourceId);
    }
  }
  if (inputs.length === 0) return;
  // Background command receipts are agent-facing inputs, not chat messages.
  // The durable event remains available to the agent and audit history.
  const visibleInputs = inputs.filter((member) => member.kind !== "background_command_result");
  // Goal continuations already have GoalRows. A batch with no other
  // visible update must not interrupt an in-flight streaming message.
  if (
    visibleInputs.length === 0 ||
    visibleInputs.every((member) => member.kind === "goal_continuation")
  ) {
    return;
  }
  closeStreamingTail(timeline);
  timeline.items.push({
    kind: "machine-input-batch",
    id: event.id,
    turnId,
    members: visibleInputs,
    occurredAt: event.occurredAt,
  });
}

/** A piece of the agent's answer while it is written. */
export function onAgentMessageDelta(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const text = stringValue(payload.text);
  if (!text) {
    return;
  }
  const messageId = stringValue(payload.messageId);
  const messageKey = messageId ? JSON.stringify([turnId, messageId]) : null;
  // Responses providers declare the phase when they announce the item, so
  // a streaming progress note is known as commentary before it completes.
  const phase = assistantMessagePhase(payload.phase);
  if (
    (!timeline.completeHistoryPrefix && !timeline.knownMessagePrefixTurns.has(turnId)) ||
    (messageKey && timeline.incompleteMessageKeys.has(messageKey))
  ) {
    if (messageKey) timeline.incompleteMessageKeys.add(messageKey);
    return;
  }
  const identified = messageKey ? timeline.identifiedMessages.get(messageKey) : undefined;
  if (identified) {
    if (identified.annotationSource?.eventType !== "agent.message.completed") {
      identified.text += text;
      if (phase && !identified.phase) identified.phase = phase;
      rememberAgentResponse(timeline, turnId, identified, false);
    }
    return;
  }
  const open = last(timeline);
  if (!messageKey && open?.kind === "tool-call" && open.status === "running") {
    const previous = timeline.latestAgentResponseByTurn.get(turnId);
    const previousIndex = previous ? timeline.items.indexOf(previous.item) : -1;
    if (
      previous &&
      !previous.completed &&
      previousIndex >= 0 &&
      timeline.items
        .slice(previousIndex + 1)
        .every(
          (item) =>
            item.kind === "tool-call" && item.turnId === turnId && item.status === "running",
        )
    ) {
      // Legacy deltas have no provider message identity. Tool creation
      // alone is not a text boundary; completed output still is.
      previous.item.text += text;
      return;
    }
  }
  if (!messageKey && open?.kind === "agent-message" && open.streaming && open.turnId === turnId) {
    open.text += text;
    rememberAgentResponse(timeline, turnId, open, false);
    return;
  }
  closeStreamingTail(timeline);
  const item: AgentMessageItem = {
    kind: "agent-message",
    id: event.id,
    turnId,
    text,
    ...(phase ? { phase } : {}),
    streaming: true,
    occurredAt: event.occurredAt,
  };
  timeline.items.push(item);
  timeline.unsettledStreamedMessages.add(item);
  if (messageKey) timeline.identifiedMessages.set(messageKey, item);
  else timeline.unidentifiedStreamedMessages.set(turnId, item);
  rememberAgentResponse(timeline, turnId, item, false);
}

/** The agent's finished message. */
export function onAgentMessageCompleted(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  timeline.knownMessagePrefixTurns.add(turnId);
  const text = stringValue(payload.text);
  const messageId = stringValue(payload.messageId);
  const messageKey = messageId ? JSON.stringify([turnId, messageId]) : null;
  const phase = assistantMessagePhase(payload.phase);
  // A completion that names its message for the first time settles the
  // unnamed text it continues; otherwise the answer would show twice.
  const unidentified = timeline.unidentifiedStreamedMessages.get(turnId);
  if (
    messageKey &&
    !timeline.identifiedMessages.has(messageKey) &&
    unidentified &&
    timeline.unsettledStreamedMessages.has(unidentified) &&
    text.startsWith(unidentified.text)
  ) {
    timeline.identifiedMessages.set(messageKey, unidentified);
  }
  // Reconcile the most recent same-turn agent message — even when
  // activity (tool calls, reasoning) landed after its deltas — so the
  // completed text never duplicates the streamed one.
  let openIndex = messageKey
    ? timeline.items.indexOf(timeline.identifiedMessages.get(messageKey)!)
    : -1;
  for (let index = messageKey ? -1 : timeline.items.length - 1; index >= 0; index -= 1) {
    const candidate = timeline.items[index];
    if (candidate?.kind === "agent-message" && candidate.turnId === turnId) {
      openIndex = index;
      break;
    }
  }
  const candidate = openIndex >= 0 ? timeline.items[openIndex] : undefined;
  const open: AgentMessageItem | undefined =
    candidate?.kind === "agent-message" ? candidate : undefined;
  if (
    open &&
    (messageKey || open.streaming || !open.text || text === open.text || text.startsWith(open.text))
  ) {
    // Identity makes the final text authoritative even if it corrects the
    // draft; legacy receipts still require an extension match.
    if (!open.text || (text && (messageKey || text.startsWith(open.text)))) {
      open.text = text || open.text;
    }
    // A phase-less settlement mirror (the worker's final-output receipt)
    // must not erase the provider-declared phase captured by the SDK item.
    if (phase) open.phase = phase;
    // Completion time is what the footer shows ("finished at"); the
    // first-delta stamp stays as the stream's start.
    if (open.startedAt === undefined && open.occurredAt !== event.occurredAt) {
      open.startedAt = open.occurredAt;
    }
    open.streaming = false;
    open.occurredAt = event.occurredAt;
    open.annotationSource =
      text && open.text === text
        ? {
            kind: "assistant_message",
            eventId: event.id,
            eventType: "agent.message.completed",
            sequence: event.sequence,
            turnId,
            text,
          }
        : undefined;
    // The SDK can emit a hosted-tool item only after its provider-native
    // operation has completed, even though answer deltas were already
    // streamed. The completed message event is the durable ordering
    // authority, so move the reconciled row after any intervening tool
    // activity instead of leaving completed web searches below the answer.
    if (openIndex < timeline.items.length - 1) {
      timeline.items.splice(openIndex, 1);
      timeline.items.push(open);
    }
    timeline.unsettledStreamedMessages.delete(open);
    rememberAgentResponse(timeline, turnId, open, true);
    return;
  }
  if (text) {
    const item: AgentMessageItem = {
      kind: "agent-message",
      id: event.id,
      turnId,
      text,
      ...(phase ? { phase } : {}),
      streaming: false,
      occurredAt: event.occurredAt,
      annotationSource: {
        kind: "assistant_message",
        eventId: event.id,
        eventType: "agent.message.completed",
        sequence: event.sequence,
        turnId,
        text,
      },
    };
    timeline.items.push(item);
    if (messageKey) timeline.identifiedMessages.set(messageKey, item);
    rememberAgentResponse(timeline, turnId, item, true);
  }
}

/** A piece of the agent's reasoning. */
export function onReasoningDelta(
  timeline: TimelineBuild,
  event: SessionEvent,
  turnId: string | null,
): void {
  const text = reasoningText(event.payload);
  if (!text) {
    return;
  }
  const open = last(timeline);
  if (open?.kind === "reasoning" && open.streaming && open.turnId === turnId) {
    open.text += reasoningDeltaJoiner(open.text, text) + text;
    return;
  }
  closeStreamingTail(timeline);
  timeline.items.push({
    kind: "reasoning",
    id: event.id,
    turnId,
    text,
    streaming: true,
    occurredAt: event.occurredAt,
  });
}

/**
 * A voice request shows its transcript. A voice handoff's stored text is a
 * fixed English notice, not something the person said, so it shows in the
 * reader's language.
 */
function realtimeVoiceMessage(
  t: OpenGeniText,
  payload: Record<string, unknown>,
): {
  text: string;
  presentation: {
    kind: "realtime_voice" | "realtime_voice_handoff";
    context: string;
  };
} | null {
  const presentation = asRecord(payload.presentation);
  const visibleText = stringValue(payload.text);
  if (presentation.kind === "realtime_voice" || presentation.kind === "realtime_voice_handoff") {
    const context = stringValue(presentation.context);
    if (!visibleText || !context) return null;
    return {
      text:
        presentation.kind === "realtime_voice_handoff"
          ? t("timeline.projection.voiceSessionEnded")
          : visibleText,
      presentation: { kind: presentation.kind, context },
    };
  }
  return null;
}

/**
 * Model-authored text as a person reads it in the timeline. Web-search
 * citation handles that name no openable page are removed
 * (`withoutProviderCitationHandles`); ordinary markdown links and structured
 * URL citations remain. The canonical model-history item stays untouched.
 *
 * Claude's web-search citation tags (a `cite` tag with an `index="N-M"`
 * attribute) become their quoted text. The Claude transport already links them to their
 * search results where it can; any tag left over, for example in an answer
 * stored before that, would otherwise show as raw markup. Code keeps them.
 *
 * Displayed links omit UTM tracking as well as the hosted-search query on
 * recognized provider links. This is shared by web/native rendering and copy;
 * stored history keeps the links as the model wrote them.
 */
export function stripOpaqueCitationTokens(text: string): string {
  return withoutProviderTrackingInText(
    rewriteClaudeCiteTags(withoutProviderCitationHandles(text)),
    "all-utm",
  );
}

function machineInputMembers(value: unknown): MachineInputBatchItem["members"] {
  const kinds = new Set<MachineInputBatchItem["members"][number]["kind"]>([
    "scheduled_occurrence",
    "goal_continuation",
    "background_command_result",
    "session_wait_timeout",
    "agent_message",
    "agent_steer_instruction",
    "child_terminal_result",
    "media_generation_result",
    "secret_use_approval_decided",
    "child_requires_action",
    "child_requires_action_resolved",
    "child_paused",
    "child_waiting_capacity",
    "child_progress",
    "capability_setup_completed",
  ]);
  const classifications = new Set<MachineInputBatchItem["members"][number]["classification"]>([
    "success",
    "failure",
    "action_required",
    "info",
  ]);
  return Array.isArray(value)
    ? value.flatMap((candidate) => {
        const member = asRecord(candidate);
        return typeof member.id === "string" &&
          typeof member.kind === "string" &&
          kinds.has(member.kind as MachineInputBatchItem["members"][number]["kind"]) &&
          typeof member.classification === "string" &&
          classifications.has(
            member.classification as MachineInputBatchItem["members"][number]["classification"],
          ) &&
          typeof member.sourceId === "string"
          ? (() => {
              const kind = member.kind as MachineInputBatchItem["members"][number]["kind"];
              const result =
                kind === "media_generation_result"
                  ? parseMediaGenerationResult(member.result)
                  : null;
              const automation =
                kind === "scheduled_occurrence"
                  ? automationRunPresentation(member.automation)
                  : null;
              return [
                {
                  id: member.id,
                  kind,
                  classification:
                    member.classification as MachineInputBatchItem["members"][number]["classification"],
                  sourceId: member.sourceId,
                  summary: stringValue(member.summary),
                  ...(result ? { result } : {}),
                  ...(automation ? { automation } : {}),
                },
              ];
            })()
          : [];
      })
    : [];
}

function automationRunPresentation(value: unknown): AutomationRunPresentation | null {
  const record = asRecord(value);
  const name = stringValue(record.name).trim();
  if (!name) return null;
  const eventSummaries = Array.isArray(record.eventSummaries)
    ? record.eventSummaries.filter(
        (summary): summary is string => typeof summary === "string" && summary.trim().length > 0,
      )
    : [];
  const eventCount =
    typeof record.eventCount === "number" && Number.isFinite(record.eventCount)
      ? Math.max(eventSummaries.length, Math.floor(record.eventCount))
      : eventSummaries.length;
  return { name, eventSummaries, eventCount };
}

/** Keep only entries that match the wire shapes; user payloads are untyped. */
function resourceRefs(value: unknown): import("@opengeni/sdk").ResourceRef[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is import("@opengeni/sdk").ResourceRef => {
    const record = asRecord(entry);
    if (record.kind === "repository") {
      return typeof record.uri === "string" && typeof record.ref === "string";
    }
    return record.kind === "file" && typeof record.fileId === "string";
  });
}

/** The person behind a message, when its initiator is a signed-in subject. */
function messageSender(value: unknown): import("../types").MessageSender | undefined {
  const record = asRecord(value);
  if (record.kind !== "subject" || typeof record.subjectId !== "string" || !record.subjectId)
    return undefined;
  const label = typeof record.label === "string" && record.label.trim() ? record.label : null;
  return { subjectId: record.subjectId, label };
}

function timelineAnnotations(value: unknown): TimelineAnnotation[] {
  if (!Array.isArray(value)) return [];
  return value.filter((candidate): candidate is TimelineAnnotation => {
    const annotation = asRecord(candidate);
    const source = asRecord(annotation.source);
    return (
      typeof annotation.id === "string" &&
      typeof annotation.ordinal === "number" &&
      typeof annotation.quote === "string" &&
      typeof annotation.note === "string" &&
      typeof source.eventId === "string" &&
      typeof source.eventType === "string" &&
      typeof source.sequence === "number" &&
      typeof source.startOffset === "number" &&
      typeof source.endOffset === "number"
    );
  });
}

function toolRefs(value: unknown): import("@opengeni/sdk").ToolRef[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is import("@opengeni/sdk").ToolRef => {
    const record = asRecord(entry);
    return record.kind === "mcp" && typeof record.id === "string";
  });
}

/**
 * Some providers stream each reasoning summary part as its own delta
 * ("**Checking the workspace**", then "**Inspecting guidance**"). Joined
 * as-is the parts run together and their bold markers collide ("****"), so a
 * new part that opens bold right after one that closed bold starts a new
 * paragraph. Ordinary token deltas are joined unchanged. The worker's
 * write-time merge and the read-side coalescer apply the same rule
 * (`reasoningDeltaSeparator` in @opengeni/events), so stored, coalesced and
 * live fragments render identically.
 */
function reasoningDeltaJoiner(previous: string, next: string): string {
  return previous.endsWith("**") && next.startsWith("**") ? "\n\n" : "";
}

function reasoningText(payload: unknown): string {
  const record = asRecord(payload);
  if (typeof record.text === "string") {
    return record.text;
  }
  const content = asRecord(asRecord(record.item).rawItem).content;
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) => {
      const text = asRecord(part).text;
      return stringValue(text);
    })
    .join("");
}
