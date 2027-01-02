/**
 * The session-event view for an embedded text conversation whose product
 * offers its own choices. The person chatting sees the conversation, never
 * what serves it: no model, provider, account, reasoning effort, speed or
 * usage, and no service telemetry or runtime error text.
 *
 * One raw durable event (an HTTP event-page item or a parsed SSE frame, live
 * or compact replay) is projected by positive selection:
 *
 * - The envelope keeps the event id, workspace id, session id, sequence,
 *   coverage (`coveredThrough`), occurrence time and turn id. Attempt ids,
 *   generations, turn association and duplicate diagnostics are dropped.
 *   `clientEventId` stays only on the person's own actions, so a browser can
 *   match what it sent.
 * - Only the event types in `PROJECTORS` keep their type, each with the
 *   payload fields its projector selects. Text the person or the agent wrote
 *   (messages, quotes, notes, answers) passes through exactly as stored.
 * - A message keeps its file attachments (`fileId` only) and its annotations
 *   on conversation messages; annotations quoting tool output are dropped.
 * - Tool calls keep their call id, tool name and display title, and a result
 *   says only whether it failed: never arguments, raw provider items, output,
 *   analytics family or account labels. Approvals keep their id, tool name
 *   and display title. Questions keep their choices; secret, Skill-review and
 *   secret-use-approval requests are not part of this conversation.
 * - Every other event (reasoning, model and usage telemetry, accounts,
 *   sandbox, goals, memory, policy and settings, late or duplicate
 *   deliveries, types this build does not know) becomes
 *   `session.event.envelope_omitted` with an empty payload at the same sequence and
 *   coverage, so cursors and gap detection keep working.
 *
 * A malformed envelope throws an error that names nothing from the event.
 * The input is never mutated.
 */

const OMITTED_TYPE = "session.event.envelope_omitted";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const SESSION_STATUSES = new Set([
  "queued",
  "running",
  "idle",
  "requires_action",
  "recovering",
  "waiting_capacity",
  "failed",
  "cancelled",
]);
const PROMPT_DELIVERIES = new Set(["send", "steer", "steer_or_send"]);
const PROMPT_ROUTINGS = new Set([
  "accepted_for_execution",
  "queued_for_execution",
  "accepted_for_steering",
]);
const MESSAGE_PHASES = new Set(["commentary", "final_answer"]);
const QUEUE_OPERATIONS = new Set(["move", "delete", "edit"]);
const QUESTION_KINDS = new Set(["text", "single_select", "multi_select"]);
const APPROVAL_DECISIONS = new Set(["approve", "reject"]);
/** Annotation sources this audience can see; tool output is never shown. */
const ANNOTATION_SOURCES = new Map([
  ["user_message", "user.message"],
  ["assistant_message", "agent.message.completed"],
]);

/** The person's own actions, whose browser key a client matches. */
const CLIENT_KEYED_TYPES = new Set([
  "user.message",
  "user.approvalDecision",
  "user.humanInputResponse",
]);

type JsonRecord = Record<string, unknown>;
type Projector = (payload: JsonRecord) => JsonRecord | null;

function malformed(): TypeError {
  return new TypeError("Malformed session event envelope");
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSequence(value: unknown): value is number {
  return isCount(value) && value > 0;
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isClosed(set: ReadonlySet<string>, value: unknown): value is string {
  return typeof value === "string" && set.has(value);
}

/** Project every entry; null when any entry cannot be shown. */
function every(
  value: unknown,
  project: (entry: unknown) => JsonRecord | null,
): JsonRecord[] | null {
  if (!Array.isArray(value)) return null;
  const kept: JsonRecord[] = [];
  for (const entry of value) {
    const projected = project(entry);
    if (!projected) return null;
    kept.push(projected);
  }
  return kept;
}

/**
 * Project the entries that can be shown. Bounded replay previews may hold a
 * marker in place of omitted middle entries; it is skipped like any entry
 * this audience does not see.
 */
function each(value: unknown, project: (entry: unknown) => JsonRecord | null): JsonRecord[] {
  if (!Array.isArray(value)) return [];
  const kept: JsonRecord[] = [];
  for (const entry of value) {
    const projected = project(entry);
    if (projected) kept.push(projected);
  }
  return kept;
}

/* ---------------------------------------------------------------------------
   Payload projectors. Each returns the kept payload, or null when the event
   cannot be shown safely and becomes the omitted placeholder.
   ------------------------------------------------------------------------- */

const empty: Projector = () => ({});

/** A file attachment by reference; its sandbox mount path is not shown. */
function fileAttachment(value: unknown): JsonRecord | null {
  return isRecord(value) && value.kind === "file" && isUuid(value.fileId)
    ? { kind: "file", fileId: value.fileId }
    : null;
}

function annotation(value: unknown): JsonRecord | null {
  if (!isRecord(value) || !isRecord(value.source)) return null;
  const source = value.source;
  const eventType = typeof source.kind === "string" ? ANNOTATION_SOURCES.get(source.kind) : null;
  if (!eventType || source.eventType !== eventType) return null;
  if (!isUuid(value.id) || typeof value.quote !== "string" || typeof value.note !== "string")
    return null;
  if (!isUuid(source.eventId) || !isSequence(source.sequence)) return null;
  if (!isCount(source.startOffset) || !isCount(source.endOffset)) return null;
  if (source.turnId !== null && !isUuid(source.turnId)) return null;
  const projectedSource: JsonRecord = {
    kind: source.kind,
    eventId: source.eventId,
    eventType,
    sequence: source.sequence,
    turnId: source.turnId,
    startOffset: source.startOffset,
    endOffset: source.endOffset,
  };
  for (const name of ["contextBefore", "contextAfter", "label"]) {
    if (typeof source[name] === "string") projectedSource[name] = source[name];
  }
  const projected: JsonRecord = {
    id: value.id,
    source: projectedSource,
    quote: value.quote,
    note: value.note,
  };
  if (isSequence(value.ordinal)) projected.ordinal = value.ordinal;
  return projected;
}

function userMessage(payload: JsonRecord): JsonRecord | null {
  if (typeof payload.text !== "string") return null;
  const projected: JsonRecord = { text: payload.text };
  const annotations = each(payload.annotations, annotation);
  if (annotations.length > 0) projected.annotations = annotations;
  const resources = each(payload.resources, fileAttachment);
  if (resources.length > 0) projected.resources = resources;
  if (isClosed(PROMPT_DELIVERIES, payload.delivery)) projected.delivery = payload.delivery;
  if (isClosed(PROMPT_ROUTINGS, payload.routing)) projected.routing = payload.routing;
  return projected;
}

function messageText(payload: JsonRecord, delta: boolean): JsonRecord | null {
  if (typeof payload.text !== "string") return null;
  const projected: JsonRecord = { text: payload.text };
  if (isText(payload.messageId)) projected.messageId = payload.messageId;
  if (isClosed(MESSAGE_PHASES, payload.phase)) projected.phase = payload.phase;
  // A coalesced replay delta names the last durable sequence it covers.
  if (delta && isSequence(payload.coalescedUntil))
    projected.coalescedUntil = payload.coalescedUntil;
  return projected;
}

/** `toolName` and `title` of a tool's display metadata; never its account label. */
function toolDisplay(value: unknown): JsonRecord | undefined {
  if (!isRecord(value) || !isText(value.toolName)) return undefined;
  return isText(value.title)
    ? { toolName: value.toolName, title: value.title }
    : { toolName: value.toolName };
}

function toolCallCreated(payload: JsonRecord): JsonRecord {
  const projected: JsonRecord = {};
  if (isText(payload.id)) projected.id = payload.id;
  else if (isText(payload.callId)) projected.id = payload.callId;
  if (isText(payload.name)) projected.name = payload.name;
  const display = toolDisplay(payload.display);
  if (display) projected.display = display;
  return projected;
}

function toolCallOutput(payload: JsonRecord): JsonRecord {
  const projected: JsonRecord = {};
  if (isText(payload.id)) projected.id = payload.id;
  else if (isText(payload.callId)) projected.id = payload.callId;
  // A failed tool says so (an MCP error result, an uncertain outcome) without its output.
  if (
    payload.error === true ||
    payload.failed === true ||
    (isRecord(payload.output) && payload.output.isError === true)
  )
    projected.error = true;
  return projected;
}

function approval(value: unknown): JsonRecord | null {
  if (!isRecord(value)) return null;
  const raw = isRecord(value.rawItem) ? value.rawItem : {};
  // `id` is the approvalId `user.approvalDecision` takes; older entries carry it on the raw item.
  const id = [value.id, raw.callId, raw.id].find(isText);
  if (id === undefined) return null;
  const projected: JsonRecord = { id };
  const name = [value.name, value.toolName, raw.name].find(isText);
  if (name !== undefined) projected.name = name;
  const display = toolDisplay(value.display);
  if (display) projected.display = display;
  return projected;
}

function requiresAction(payload: JsonRecord): JsonRecord | null {
  return Array.isArray(payload.approvals) ? { approvals: each(payload.approvals, approval) } : null;
}

function option(value: unknown): JsonRecord | null {
  if (!isRecord(value) || !isText(value.id) || !isText(value.label)) return null;
  const projected: JsonRecord = { id: value.id, label: value.label };
  if (isNullableString(value.description)) projected.description = value.description;
  if (value.recommended === null || typeof value.recommended === "boolean")
    projected.recommended = value.recommended;
  if (isNullableString(value.preview)) projected.preview = value.preview;
  return projected;
}

function question(value: unknown): JsonRecord | null {
  if (!isRecord(value)) return null;
  // Vault secrets and Skill reviews are workspace workflows, not this conversation.
  if ((value.secret ?? null) !== null || (value.skillReview ?? null) !== null) return null;
  if (!isText(value.id) || !isClosed(QUESTION_KINDS, value.kind) || !isText(value.prompt))
    return null;
  const projected: JsonRecord = { id: value.id, kind: value.kind, prompt: value.prompt };
  if (isNullableString(value.label)) projected.label = value.label;
  if (isNullableString(value.helpText)) projected.helpText = value.helpText;
  if (value.options !== undefined) {
    // A choice set is shown whole or not at all.
    const options = every(value.options, option);
    if (!options) return null;
    projected.options = options;
  }
  if (typeof value.required === "boolean") projected.required = value.required;
  if (value.confirm === null || typeof value.confirm === "boolean")
    projected.confirm = value.confirm;
  if (typeof value.allowOther === "boolean") projected.allowOther = value.allowOther;
  if (value.validation === null) {
    projected.validation = null;
  } else if (isRecord(value.validation)) {
    const bounds: JsonRecord = {};
    for (const name of ["minSelections", "maxSelections"]) {
      const bound = value.validation[name];
      if (bound === null || isCount(bound)) bounds[name] = bound;
    }
    projected.validation = bounds;
  }
  return projected;
}

function humanInputRequested(payload: JsonRecord): JsonRecord | null {
  const request = payload.request;
  if (!isRecord(request) || !isUuid(request.id)) return null;
  // Opengeni's own secret-use approval card belongs to the workspace, not this chat.
  if (request.origin !== undefined && request.origin !== "tool_call") return null;
  const questions = every(request.questions, question);
  if (!questions || questions.length === 0) return null;
  const projected: JsonRecord = { id: request.id, questions };
  if (typeof request.allowSkip === "boolean") projected.allowSkip = request.allowSkip;
  if (isNullableString(request.expiresAt)) projected.expiresAt = request.expiresAt;
  if (request.origin === "tool_call") projected.origin = "tool_call";
  return { request: projected };
}

/** The same ordinary questions the event feed supports, read as a pending list. */
export function textChoiceQuestion(request: JsonRecord): JsonRecord | null {
  const visible = humanInputRequested({ request })?.request;
  if (!isRecord(visible)) return null;
  for (const field of ["workspaceId", "sessionId", "turnId", "status", "createdAt", "updatedAt"])
    if (isText(request[field])) visible[field] = request[field];
  visible.response =
    humanInputResponse({ requestId: request.id, response: request.response })?.response ?? null;
  return visible;
}

function approvalDecision(payload: JsonRecord): JsonRecord | null {
  if (!isText(payload.approvalId) || !isClosed(APPROVAL_DECISIONS, payload.decision)) return null;
  const projected: JsonRecord = { approvalId: payload.approvalId, decision: payload.decision };
  if (typeof payload.message === "string") projected.message = payload.message;
  // What the embedding app's own card showed, in the bounds it was accepted with.
  const shown = (Array.isArray(payload.shownFacts) ? payload.shownFacts : [])
    .slice(0, 12)
    .flatMap((fact) =>
      isRecord(fact) &&
      isText(fact.label) &&
      fact.label.length <= 64 &&
      isText(fact.value) &&
      fact.value.length <= 256
        ? [{ label: fact.label, value: fact.value }]
        : [],
    );
  if (shown.length > 0) projected.shownFacts = shown;
  return projected;
}

function answer(value: unknown): JsonRecord | null {
  if (!isRecord(value) || !isText(value.questionId) || !Array.isArray(value.values)) return null;
  if (!value.values.every((entry) => typeof entry === "string")) return null;
  // A saved secret's reference, vault and item names are never shown.
  const projected: JsonRecord = { questionId: value.questionId, values: [...value.values] };
  if (isNullableString(value.other)) projected.other = value.other;
  return projected;
}

function humanInputResponse(payload: JsonRecord): JsonRecord | null {
  const response = payload.response;
  if (!isUuid(payload.requestId) || !isRecord(response)) return null;
  const requestId = payload.requestId;
  switch (response.outcome) {
    case "answered": {
      const answers = every(response.answers, answer);
      return answers ? { requestId, response: { outcome: "answered", answers } } : null;
    }
    case "skipped":
      return {
        requestId,
        response:
          response.agentDecides === true
            ? { outcome: "skipped", agentDecides: true }
            : { outcome: "skipped" },
      };
    case "expired":
    case "cancelled":
      return { requestId, response: { outcome: response.outcome } };
    default:
      return null;
  }
}

function statusChanged(payload: JsonRecord): JsonRecord | null {
  if (!isClosed(SESSION_STATUSES, payload.status)) return null;
  const projected: JsonRecord = { status: payload.status };
  if (isClosed(SESSION_STATUSES, payload.previousStatus))
    projected.previousStatus = payload.previousStatus;
  return projected;
}

function queueChanged(payload: JsonRecord): JsonRecord {
  const projected: JsonRecord = {};
  if (isClosed(QUEUE_OPERATIONS, payload.operation)) projected.operation = payload.operation;
  if (isCount(payload.queueVersion)) projected.queueVersion = payload.queueVersion;
  if (isUuid(payload.turnId)) projected.turnId = payload.turnId;
  if (payload.beforeTurnId === null || isUuid(payload.beforeTurnId))
    projected.beforeTurnId = payload.beforeTurnId;
  if (isCount(payload.draftRevision)) projected.draftRevision = payload.draftRevision;
  return projected;
}

function steerRequested(payload: JsonRecord): JsonRecord {
  const projected: JsonRecord = {};
  for (const name of ["targetTurnId", "replacedTurnId"]) {
    if (payload[name] === null || isUuid(payload[name])) projected[name] = payload[name];
  }
  return projected;
}

function turnQueued(payload: JsonRecord): JsonRecord {
  const projected: JsonRecord = {};
  if (isUuid(payload.turnId)) projected.turnId = payload.turnId;
  if (isUuid(payload.triggerEventId)) projected.triggerEventId = payload.triggerEventId;
  if (isClosed(PROMPT_ROUTINGS, payload.routing)) projected.routing = payload.routing;
  return projected;
}

function turnStarted(payload: JsonRecord): JsonRecord {
  return isUuid(payload.triggerEventId) ? { triggerEventId: payload.triggerEventId } : {};
}

function turnCompleted(payload: JsonRecord): JsonRecord {
  // Only the turn's own answer: never usage, limits or maintenance detail.
  const projected: JsonRecord = {};
  if (typeof payload.output === "string") projected.output = payload.output;
  if (typeof payload.reply === "string") projected.reply = payload.reply;
  if (payload.emptyFinalReply === true) projected.emptyFinalReply = true;
  return projected;
}

function turnFailed(payload: JsonRecord): JsonRecord {
  // Failure codes and messages name providers, subscriptions and internals.
  return typeof payload.retryable === "boolean" ? { retryable: payload.retryable } : {};
}

function turnSuperseded(payload: JsonRecord): JsonRecord {
  // Only the person's own Steer is shown; capacity and agent supersession stay internal.
  if (payload.reason !== "steer") return {};
  return isUuid(payload.targetTurnId)
    ? { reason: "steer", targetTurnId: payload.targetTurnId }
    : { reason: "steer" };
}

/** Event types this audience receives, with how each payload is kept. */
const PROJECTORS: ReadonlyMap<string, Projector> = new Map<string, Projector>([
  ["session.created", empty],
  [
    "session.title_set",
    ({ title, source }) => ({
      ...(isNullableString(title) ? { title } : {}),
      ...(source === "agent" || source === "user" ? { source } : {}),
    }),
  ],
  // These invalidate the session and its following draft. No native policy
  // or wait details are needed: the client reads the projected snapshot.
  ["session.model_settings.updated", empty],
  ["goal.set", empty],
  ["goal.updated", empty],
  ["goal.completed", empty],
  ["goal.paused", empty],
  ["goal.resumed", empty],
  ["goal.cleared", empty],
  ["session.wait.started", empty],
  ["session.wait.finished", empty],
  ["session.waiting_on.changed", empty],
  ["session.profile_set", empty],
  ["session.status.changed", statusChanged],
  ["session.requiresAction", requiresAction],
  ["session.humanInput.requested", humanInputRequested],
  ["session.control.paused", empty],
  ["session.control.resumed", empty],
  ["session.control.steer_requested", steerRequested],
  ["session.queue.changed", queueChanged],
  ["session.queue.prompt.cancelled", empty],
  ["user.message", userMessage],
  ["user.pause", empty],
  ["user.approvalDecision", approvalDecision],
  ["user.humanInputResponse", humanInputResponse],
  ["turn.queued", turnQueued],
  ["turn.started", turnStarted],
  ["turn.completed", turnCompleted],
  ["turn.failed", turnFailed],
  ["turn.cancelled", empty],
  ["turn.superseded", turnSuperseded],
  ["agent.message.delta", (payload) => messageText(payload, true)],
  ["agent.message.completed", (payload) => messageText(payload, false)],
  ["agent.toolCall.created", toolCallCreated],
  ["agent.toolCall.output", toolCallOutput],
]);

/**
 * Project one raw durable session event (an HTTP event-page item or a parsed
 * SSE frame) for an embedded text conversation. Hidden or unfamiliar events
 * become `session.event.envelope_omitted` with an empty payload at the same sequence
 * and coverage; a malformed envelope throws a content-free error.
 */
export function projectTextChoiceEvent(event: unknown): Record<string, unknown> {
  if (!isRecord(event)) throw malformed();
  const { id, workspaceId, sessionId, sequence, coveredThrough, type, occurredAt } = event;
  const { turnId, clientEventId, turnAssociation, duplicateOfEventId } = event;
  if (!isUuid(id) || !isUuid(workspaceId) || !isUuid(sessionId)) throw malformed();
  if (!isSequence(sequence) || !isText(type) || !isText(occurredAt)) throw malformed();
  if ((coveredThrough ?? null) !== null && !(isCount(coveredThrough) && coveredThrough >= sequence))
    throw malformed();
  if ((turnId ?? null) !== null && !isUuid(turnId)) throw malformed();
  if ((clientEventId ?? null) !== null && typeof clientEventId !== "string") throw malformed();

  const envelope: JsonRecord = {
    id,
    workspaceId,
    sessionId,
    sequence,
    ...(typeof coveredThrough === "number" ? { coveredThrough } : {}),
  };
  const current =
    (turnAssociation ?? "current") === "current" && (duplicateOfEventId ?? null) === null;
  const projector = current ? PROJECTORS.get(type) : undefined;
  // A missing payload is the contract's `{}` default; another non-object has nothing to select.
  const source = event.payload === undefined ? {} : event.payload;
  const payload = projector && isRecord(source) ? projector(source) : null;
  if (!payload) return { ...envelope, type: OMITTED_TYPE, payload: {}, occurredAt };
  return {
    ...envelope,
    type,
    payload,
    occurredAt,
    ...(CLIENT_KEYED_TYPES.has(type) && isText(clientEventId) ? { clientEventId } : {}),
    ...(turnId === undefined ? {} : { turnId }),
  };
}
