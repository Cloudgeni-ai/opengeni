import { describe, expect, test } from "bun:test";
import { ChatPendingFold, ChatTurnFold } from "../src/chat/fold";
import { projectTextChoiceEvent } from "../src/text-choice-event";
import type { SessionEvent } from "../src/types";

const WORKSPACE = "00000000-0000-4000-8000-000000000001";
const SESSION = "00000000-0000-4000-8000-000000000002";
const TURN = "00000000-0000-4000-8000-000000000003";
const OTHER_TURN = "00000000-0000-4000-8000-000000000004";
const FILE = "00000000-0000-4000-8000-000000000005";
const REQUEST = "00000000-0000-4000-8000-000000000006";
const ANNOTATION = "00000000-0000-4000-8000-000000000007";
const ANSWER_EVENT = "00000000-0000-4000-8000-000000000008";
const ATTEMPT = "00000000-0000-4000-8000-000000000009";
const OCCURRED_AT = "2026-01-02T03:04:05.000Z";

/** Values that must never reach this audience, wherever they sit in a payload. */
const PRIVATE_MARKERS = [
  "example-model",
  "example-effort",
  "example-speed",
  "creditsMicros",
  "Example account",
  "example-provider",
  "example-subscription",
  "Example internal failure",
  "example_failure_code",
  "example-secret-vault",
  "example-mount",
  "example-application-context",
  "example-tool-argument",
  "example-tool-output",
  "example-reasoning",
  "example-attempt",
  ATTEMPT,
];

let nextSequence = 0;

function eventId(sequence: number): string {
  return `10000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
}

function raw(
  type: string,
  payload: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  nextSequence += 1;
  return {
    id: eventId(nextSequence),
    workspaceId: WORKSPACE,
    sessionId: SESSION,
    sequence: nextSequence,
    type,
    payload,
    occurredAt: OCCURRED_AT,
    turnId: TURN,
    turnGeneration: 1,
    turnAttemptId: ATTEMPT,
    turnAssociation: "current",
    ...extra,
  };
}

function envelope(event: Record<string, unknown>) {
  return {
    id: event.id,
    workspaceId: WORKSPACE,
    sessionId: SESSION,
    sequence: event.sequence,
  };
}

function omitted(event: Record<string, unknown>, coveredThrough?: number) {
  return {
    ...envelope(event),
    ...(coveredThrough === undefined ? {} : { coveredThrough }),
    type: "session.event.envelope_omitted",
    payload: {},
    occurredAt: OCCURRED_AT,
  };
}

function kept(event: Record<string, unknown>, payload: Record<string, unknown>) {
  return {
    ...envelope(event),
    type: event.type,
    payload,
    occurredAt: OCCURRED_AT,
    turnId: TURN,
  };
}

function annotationOn(kind: string, eventType: string, quote: string) {
  return {
    id: ANNOTATION,
    source: {
      kind,
      eventId: ANSWER_EVENT,
      eventType,
      sequence: 2,
      turnId: TURN,
      startOffset: 0,
      endOffset: quote.length,
      contextBefore: "",
      contextAfter: " and more",
      label: "Answer",
    },
    quote,
    note: "Could you expand on this?",
    ordinal: 1,
  };
}

function userMessage(extra: Record<string, unknown> = {}) {
  return raw(
    "user.message",
    {
      text: "Plan a two-day trip  with *exact* spacing\nand a second line.",
      annotations: [
        annotationOn("assistant_message", "agent.message.completed", "Day one"),
        annotationOn("tool_output", "agent.toolCall.output", "example-tool-output"),
      ],
      resources: [
        { kind: "file", fileId: FILE, mountPath: "example-mount/notes.pdf" },
        { kind: "repository", uri: "https://example.test/repo.git", ref: "main" },
      ],
      presentation: { kind: "example", context: "example-application-context" },
      modelContext: "example-application-context",
      timeZone: "Europe/Oslo",
      model: "example-model",
      reasoningEffort: "example-effort",
      latencyMode: "example-speed",
      delivery: "send",
      routing: "accepted_for_execution",
      initiator: { kind: "human", subjectId: "example-attempt" },
    },
    { clientEventId: "browser-key-1", ...extra },
  );
}

describe("projectTextChoiceEvent", () => {
  test("keeps a person's message text, file attachments and visible annotations only", () => {
    const event = userMessage();
    expect(projectTextChoiceEvent(event)).toEqual({
      ...kept(event, {
        text: "Plan a two-day trip  with *exact* spacing\nand a second line.",
        annotations: [annotationOn("assistant_message", "agent.message.completed", "Day one")],
        resources: [{ kind: "file", fileId: FILE }],
        delivery: "send",
        routing: "accepted_for_execution",
      }),
      clientEventId: "browser-key-1",
    });
  });

  test("keeps attachments and annotations from a compact replay preview", () => {
    // A bounded replay page keeps head and tail entries around a marker and
    // records its truncation beside the payload.
    const event = raw("user.message", {
      text: "Hello …[middle omitted]… world",
      annotations: [
        annotationOn("user_message", "user.message", "Hello"),
        { omittedEntries: 3, preview: "[middle array entries omitted]" },
      ],
      resources: [
        { kind: "file", fileId: FILE },
        { omittedEntries: 3, preview: "[middle array entries omitted]" },
      ],
      truncation: { truncated: true, surface: "http_projection", originalBytes: 99_999 },
    });
    expect(projectTextChoiceEvent(event)).toEqual(
      kept(event, {
        text: "Hello …[middle omitted]… world",
        annotations: [annotationOn("user_message", "user.message", "Hello")],
        resources: [{ kind: "file", fileId: FILE }],
      }),
    );
  });

  test("keeps live and coalesced answer deltas with their coverage", () => {
    const live = raw("agent.message.delta", {
      text: " two",
      messageId: "m1",
      phase: "final_answer",
    });
    expect(projectTextChoiceEvent(live)).toEqual(
      kept(live, { text: " two", messageId: "m1", phase: "final_answer" }),
    );

    const coalesced = raw(
      "agent.message.delta",
      { text: "One two three", messageId: "m1", coalescedUntil: 40 },
      { coveredThrough: 40 },
    );
    expect(projectTextChoiceEvent(coalesced)).toEqual({
      ...envelope(coalesced),
      coveredThrough: 40,
      type: "agent.message.delta",
      payload: { text: "One two three", messageId: "m1", coalescedUntil: 40 },
      occurredAt: OCCURRED_AT,
      turnId: TURN,
    });
  });

  test("an omitted coalesced run keeps its coverage so the cursor moves past it", () => {
    const event = raw(
      "agent.reasoning.delta",
      { text: "example-reasoning", coalescedUntil: 90 },
      { coveredThrough: 90 },
    );
    expect(projectTextChoiceEvent(event)).toEqual(omitted(event, 90));
  });

  test("keeps the final answer and drops turn usage", () => {
    const completed = raw("agent.message.completed", {
      text: "Here is the plan.",
      messageId: "m1",
      phase: "final_answer",
    });
    expect(projectTextChoiceEvent(completed)).toEqual(
      kept(completed, { text: "Here is the plan.", messageId: "m1", phase: "final_answer" }),
    );

    const settled = raw("turn.completed", {
      output: "Here is the plan.",
      reply: "Here is the plan.",
      usage: { creditsMicros: 12, breakdown: { model: "example-model" } },
      segmentLimit: "example-subscription",
      maintenance: "example-provider",
    });
    expect(projectTextChoiceEvent(settled)).toEqual(
      kept(settled, { output: "Here is the plan.", reply: "Here is the plan." }),
    );
  });

  test("a failed turn says only whether it can be retried", () => {
    const event = raw("turn.failed", {
      error: "Example internal failure",
      code: "example_failure_code",
      failureCode: "example_failure_code",
      retryable: true,
      trigger: { text: "hi", model: "example-model" },
    });
    expect(projectTextChoiceEvent(event)).toEqual(kept(event, { retryable: true }));
  });

  test("tool calls keep id, name and display title, never arguments or output", () => {
    const created = raw("agent.toolCall.created", {
      id: "call-1",
      name: "lookup_flights",
      arguments: { query: "example-tool-argument" },
      raw: { providerData: { provider: "example-provider" } },
      toolFamily: "example-provider",
      display: {
        toolName: "lookup_flights",
        title: "Find flights",
        accountLabel: "Example account",
      },
    });
    expect(projectTextChoiceEvent(created)).toEqual(
      kept(created, {
        id: "call-1",
        name: "lookup_flights",
        display: { toolName: "lookup_flights", title: "Find flights" },
      }),
    );

    const succeeded = raw("agent.toolCall.output", { id: "call-1", output: "example-tool-output" });
    expect(projectTextChoiceEvent(succeeded)).toEqual(kept(succeeded, { id: "call-1" }));

    const failed = raw("agent.toolCall.output", {
      id: "call-2",
      output: { isError: true, content: [{ type: "text", text: "example-tool-output" }] },
    });
    expect(projectTextChoiceEvent(failed)).toEqual(kept(failed, { id: "call-2", error: true }));
  });

  test("approvals keep their decision id, tool name and display title", () => {
    const event = raw("session.requiresAction", {
      approvals: [
        {
          id: "call-3",
          name: "send_email",
          arguments: { body: "example-tool-argument" },
          rawItem: { callId: "call-3", arguments: "example-tool-argument" },
          display: {
            toolName: "send_email",
            title: "Send an email",
            accountLabel: "Example account",
          },
          elicitation: { message: "example-tool-argument" },
          targetFacts: ["example-tool-argument"],
        },
        { rawItem: { callId: "call-4", name: "legacy_tool" } },
        { arguments: "example-tool-argument" },
      ],
    });
    expect(projectTextChoiceEvent(event)).toEqual(
      kept(event, {
        approvals: [
          {
            id: "call-3",
            name: "send_email",
            display: { toolName: "send_email", title: "Send an email" },
          },
          { id: "call-4", name: "legacy_tool" },
        ],
      }),
    );
  });

  test("questions keep their choices; secret and workspace cards are omitted", () => {
    const question = {
      id: "q1",
      kind: "single_select",
      prompt: "Which day suits you?",
      label: "Day",
      helpText: null,
      options: [
        { id: "sat", label: "Saturday", description: "Weekend", recommended: true, preview: null },
        { id: "mon", label: "Monday" },
      ],
      secret: null,
      skillReview: null,
      required: true,
      confirm: null,
      allowOther: false,
      validation: { minSelections: 1, maxSelections: null },
    };
    const asked = raw("session.humanInput.requested", {
      request: { id: REQUEST, questions: [question], allowSkip: true, expiresAt: null },
    });
    const { secret: _secret, skillReview: _skillReview, ...shown } = question;
    expect(projectTextChoiceEvent(asked)).toEqual(
      kept(asked, {
        request: { id: REQUEST, questions: [shown], allowSkip: true, expiresAt: null },
      }),
    );

    const secretQuestion = raw("session.humanInput.requested", {
      request: {
        id: REQUEST,
        questions: [
          { id: "s", kind: "secret", prompt: "Key?", secret: { item: "example-secret-vault" } },
        ],
      },
    });
    expect(projectTextChoiceEvent(secretQuestion)).toEqual(omitted(secretQuestion));

    const card = raw("session.humanInput.requested", {
      request: { id: REQUEST, questions: [question], origin: "secret_use_approval" },
    });
    expect(projectTextChoiceEvent(card)).toEqual(omitted(card));
  });

  test("the person's answers and decisions keep their text but not saved secrets", () => {
    const answered = raw(
      "user.humanInputResponse",
      {
        requestId: REQUEST,
        response: {
          outcome: "answered",
          answers: [
            { questionId: "q1", values: ["sat"], other: "Early, please" },
            {
              questionId: "s",
              values: [],
              secret: { reference: "x", vaultName: "example-secret-vault", itemName: "y" },
            },
          ],
        },
        respondedByKind: "example-provider",
      },
      { clientEventId: "browser-key-2" },
    );
    expect(projectTextChoiceEvent(answered)).toEqual({
      ...kept(answered, {
        requestId: REQUEST,
        response: {
          outcome: "answered",
          answers: [
            { questionId: "q1", values: ["sat"], other: "Early, please" },
            { questionId: "s", values: [] },
          ],
        },
      }),
      clientEventId: "browser-key-2",
    });

    const decided = raw("user.approvalDecision", {
      approvalId: "call-3",
      decision: "reject",
      message: "Not now.",
      content: { field: "example-tool-argument" },
    });
    expect(projectTextChoiceEvent(decided)).toEqual(
      kept(decided, { approvalId: "call-3", decision: "reject", message: "Not now." }),
    );

    const who = { label: "Who", value: "Anna Berg" };
    const shown = raw("user.approvalDecision", {
      approvalId: "call-3",
      decision: "approve",
      shownFacts: [
        { ...who, id: "42" },
        { label: "Day" },
        { label: "Note", value: "x".repeat(257) },
      ],
    });
    expect(projectTextChoiceEvent(shown)).toEqual(
      kept(shown, { approvalId: "call-3", decision: "approve", shownFacts: [who] }),
    );
  });

  test("lifecycle and queue indicators keep only conversational facts", () => {
    const status = raw("session.status.changed", {
      status: "idle",
      previousStatus: "running",
      reason: "example-subscription",
      code: "example_failure_code",
      admissionBlock: { provider: "example-provider" },
    });
    expect(projectTextChoiceEvent(status)).toEqual(
      kept(status, { status: "idle", previousStatus: "running" }),
    );

    const queued = raw("turn.queued", {
      turnId: TURN,
      triggerEventId: ANSWER_EVENT,
      source: "api",
      routing: "queued_for_execution",
      initiator: { kind: "human" },
    });
    expect(projectTextChoiceEvent(queued)).toEqual(
      kept(queued, { turnId: TURN, triggerEventId: ANSWER_EVENT, routing: "queued_for_execution" }),
    );

    const edited = raw("session.queue.changed", {
      operation: "edit",
      queueVersion: 4,
      turnId: OTHER_TURN,
      draftRevision: 2,
    });
    expect(projectTextChoiceEvent(edited)).toEqual(
      kept(edited, { operation: "edit", queueVersion: 4, turnId: OTHER_TURN, draftRevision: 2 }),
    );

    const quiesced = raw("session.queue.changed", {
      operation: "attempt_quiesced",
      attemptId: ATTEMPT,
      queueVersion: 5,
    });
    expect(projectTextChoiceEvent(quiesced)).toEqual(kept(quiesced, { queueVersion: 5 }));

    const steered = raw("turn.superseded", { reason: "steer", targetTurnId: OTHER_TURN });
    expect(projectTextChoiceEvent(steered)).toEqual(
      kept(steered, { reason: "steer", targetTurnId: OTHER_TURN }),
    );
    const capacity = raw("turn.superseded", { provider: "example-provider", reason: "x" });
    expect(projectTextChoiceEvent(capacity)).toEqual(kept(capacity, {}));

    const cancelled = raw("turn.cancelled", { reason: "example-subscription" });
    expect(projectTextChoiceEvent(cancelled)).toEqual(kept(cancelled, {}));
  });

  test("a session change invalidates the snapshot without exposing policy", () => {
    const settings = raw("session.model_settings.updated", { reasoningEffort: "example-effort" });
    expect(projectTextChoiceEvent(settings)).toEqual(kept(settings, {}));
    const title = raw("session.title_set", {
      title: "New title",
      source: "agent",
      metadata: "example-model",
    });
    expect(projectTextChoiceEvent(title)).toEqual(
      kept(title, { title: "New title", source: "agent" }),
    );
  });

  test("sensitive, unfamiliar, late and duplicate events become neutral placeholders", () => {
    const events = [
      raw("agent.model.request", { provider: "example-provider", model: "example-model" }),
      raw("agent.model.usage", { creditsMicros: 1 }),
      raw("codex.account.switched", { accountLabel: "Example account" }),
      raw("usage.exhausted", { creditsMicros: 1 }),
      raw("session.event.envelope_omitted", { preview: "Example internal failure" }),
      raw("a.future.event", { text: "example-reasoning" }),
      raw("agent.message.delta", { text: "late" }, { turnAssociation: "late_rejected" }),
      raw("agent.message.delta", { text: "again" }, { duplicateOfEventId: ANSWER_EVENT }),
      raw("user.message", { text: 42 }, { clientEventId: "browser-key-3" }),
      raw("user.message", "not an object"),
    ];
    for (const event of events) expect(projectTextChoiceEvent(event)).toEqual(omitted(event));
  });

  test("a malformed envelope throws the same content-free error", () => {
    const valid = raw("user.message", { text: "Example internal failure" });
    const malformed: unknown[] = [
      null,
      "Example internal failure",
      [valid],
      { ...valid, id: "Example internal failure" },
      { ...valid, workspaceId: undefined },
      { ...valid, sessionId: 7 },
      { ...valid, sequence: 0 },
      { ...valid, sequence: 1.5 },
      { ...valid, coveredThrough: (valid.sequence as number) - 1 },
      { ...valid, type: "" },
      { ...valid, occurredAt: undefined },
      { ...valid, turnId: "Example internal failure" },
      { ...valid, clientEventId: 9 },
    ];
    for (const event of malformed) {
      let thrown: unknown;
      try {
        projectTextChoiceEvent(event);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TypeError);
      expect((thrown as Error).message).toBe("Malformed session event envelope");
    }
  });

  test("is deterministic, does not mutate, and agrees for HTTP and SSE input", () => {
    const event = userMessage();
    const before = structuredClone(event);
    const first = projectTextChoiceEvent(event);
    expect(event).toEqual(before);
    // An SSE frame's data and an HTTP page item are the same JSON.
    const reparsed = JSON.parse(JSON.stringify(event)) as unknown;
    expect(projectTextChoiceEvent(reparsed)).toEqual(first);
    expect(projectTextChoiceEvent(event)).toEqual(first);
    // The result shares no containers with the input.
    (first.payload as { resources: unknown[] }).resources.push("changed");
    expect(event).toEqual(before);
  });

  test("no private marker survives a whole projected conversation", () => {
    nextSequence = 0;
    const conversation = [
      userMessage(),
      raw("turn.queued", { turnId: TURN, source: "example-provider" }),
      raw("turn.started", { triggerEventId: eventId(1), provider: "example-provider" }),
      raw("agent.model.request", { model: "example-model", provider: "example-provider" }),
      raw("agent.reasoning.delta", { text: "example-reasoning" }),
      raw("agent.toolCall.created", {
        id: "call-1",
        name: "lookup",
        arguments: "example-tool-argument",
      }),
      raw("agent.toolCall.output", { id: "call-1", output: "example-tool-output" }),
      raw("agent.message.delta", { text: "Done", messageId: "m1" }),
      raw("agent.message.completed", { text: "Done", messageId: "m1", phase: "final_answer" }),
      raw("turn.completed", { output: "Done", usage: { creditsMicros: 3 } }),
    ];
    const projected = conversation.map(projectTextChoiceEvent);
    const wire = JSON.stringify(projected);
    for (const marker of PRIVATE_MARKERS) expect(wire).not.toContain(marker);
    expect(projected.map((event) => event.sequence)).toEqual(
      conversation.map((event) => event.sequence),
    );
    for (const event of projected) {
      expect(Object.keys(event)).not.toContain("turnAttemptId");
      expect(Object.keys(event)).not.toContain("turnGeneration");
      expect(Object.keys(event)).not.toContain("turnAssociation");
    }
  });

  test("the SDK chat folds read the projected events", () => {
    nextSequence = 0;
    const projected = [
      userMessage(),
      raw("turn.started", {}),
      raw("agent.message.delta", { text: "Checking", messageId: "c1", phase: "commentary" }),
      raw("agent.toolCall.created", { id: "call-1", name: "lookup", arguments: {} }),
      raw("agent.toolCall.output", { id: "call-1", output: { isError: true } }),
      raw("agent.message.delta", { text: "Saturday ", messageId: "m1", phase: "final_answer" }),
      raw("agent.message.delta", { text: "works.", messageId: "m1", phase: "final_answer" }),
      raw("session.humanInput.requested", {
        request: {
          id: REQUEST,
          questions: [{ id: "q1", kind: "text", prompt: "Anything else?" }],
          allowSkip: false,
          expiresAt: null,
        },
      }),
    ].map((event) => projectTextChoiceEvent(event) as unknown as SessionEvent);

    const fold = new ChatTurnFold(WORKSPACE, SESSION, TURN);
    const pendingFold = new ChatPendingFold();
    const chunks = [];
    let terminal = null;
    for (const event of projected) {
      const step = fold.push(event);
      pendingFold.push(event);
      chunks.push(...step.chunks);
      terminal = step.terminal ?? terminal;
    }
    expect(fold.text).toBe("Saturday works.");
    expect(terminal).toBe("pending");
    expect(chunks.filter((chunk) => chunk.type === "tool")).toEqual([
      { type: "tool", name: "lookup", status: "started", callId: "call-1" },
      { type: "tool", name: "lookup", status: "failed", callId: "call-1" },
    ]);
    expect(pendingFold.pending(Date.parse(OCCURRED_AT))).toEqual([
      {
        kind: "human_input",
        requestId: REQUEST,
        name: null,
        payload: {
          id: REQUEST,
          questions: [{ id: "q1", kind: "text", prompt: "Anything else?" }],
          allowSkip: false,
          expiresAt: null,
        },
      },
    ]);
  });
});
