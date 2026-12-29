import { expect, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";
import { SessionConversation } from "../src/components/session-conversation";
import { ProviderRecoveryNotice } from "../src/components/provider-recovery-notice";
import { presentFailure } from "../src/lib/format";
import {
  currentProviderRecovery,
  parseProviderRecovery,
  providerRecoveryExhaustedText,
  providerRecoveryRetryingText,
} from "../src/lib/provider-recovery";
import { buildTimeline } from "../src/timeline";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import { flush, registerDom, renderComponent } from "./render-hook";
import { createOpenGeniText } from "../src/messages/runtime";
import { summarizeSessionFailure } from "../src/app/lib/events";
import { failedSessionCopy } from "../src/app/lib/failed-session-copy";
import { turnFailureClass } from "../src/app/lib/turn-failure-analytics";

const englishText = createOpenGeniText();

registerDom();

const TURN_ID = "44444444-4444-4444-8444-444444444444";

/** Exact worker recovery payload shape for an overloaded Bedrock-served Claude. */
function recoveryPayload(attempt: number): Record<string, unknown> {
  return {
    error: "Claude request failed (HTTP 503)",
    code: "provider_unavailable",
    retryable: true,
    providerCondition: "overloaded",
    model: "claude-opus-5-5",
    modelLabel: "Claude Opus 5.5",
    providerLabel: "Amazon Bedrock",
    continueDelayMs: 15_000,
    providerRecoveryCount: attempt,
    maxProviderRecoveryCount: 5,
    triggerEventId: "55555555-5555-4555-8555-555555555555",
    reason: "provider_unavailable",
  };
}

const exhaustedPayload = {
  error:
    "Claude Opus 5.5 is overloaded at the provider (Amazon Bedrock). Opengeni retried 5\u00a0times without success. Try again in a few minutes, or switch to another model.",
  code: "provider_unavailable",
  retryable: false,
  providerCondition: "overloaded",
  model: "claude-opus-5-5",
  modelLabel: "Claude Opus 5.5",
  providerLabel: "Amazon Bedrock",
  recoveryExhausted: true,
  providerRecoveryCount: 5,
  maxProviderRecoveryCount: 5,
  lastRetryableError: "Claude request failed (HTTP 503)",
  detail: "overloaded_error: Overloaded",
};

let sequence = 0;
function event(type: string, payload: unknown, turnId: string | null = TURN_ID): SessionEvent {
  sequence += 1;
  return {
    id: `66666666-6666-4666-8666-${String(sequence).padStart(12, "0")}`,
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    sequence,
    type,
    payload,
    occurredAt: new Date(1_790_000_000_000 + sequence * 1_000).toISOString(),
    turnId,
  } as SessionEvent;
}

test("live retry status names the model, provider condition and attempt", () => {
  const facts = parseProviderRecovery(recoveryPayload(2));
  expect(facts).toEqual({
    code: "provider_unavailable",
    condition: "overloaded",
    modelLabel: "Claude Opus 5.5",
    providerLabel: "Amazon Bedrock",
    attempt: 2,
    maxAttempts: 5,
    modelRoute: true,
  });
  expect(providerRecoveryRetryingText(englishText, facts!)).toBe(
    "Claude Opus 5.5 is overloaded at the provider (Amazon Bedrock) — retrying (attempt 2\u00a0of 5)…",
  );
});

test("a turn parked behind a sandbox rotation says why it is waiting", () => {
  const facts = parseProviderRecovery({
    reason: "sandbox_deadline_rotation",
    sandboxGroupId: "group",
    leaseEpoch: 5,
    rotationReason: "provider_deadline",
    transitionReason: "rotation_in_progress",
  });
  expect(facts).toMatchObject({ sandboxWait: true, modelRoute: false });
  expect(providerRecoveryRetryingText(englishText, facts!)).toBe(
    "The sandbox reached its maximum lifetime, so Opengeni is moving the workspace to a fresh sandbox…",
  );
  const lifecycle = (detail: Record<string, unknown>) =>
    providerRecoveryRetryingText(
      englishText,
      parseProviderRecovery({ reason: "sandbox_lifecycle_transition", ...detail })!,
    );
  expect(lifecycle({ transitionReason: "capture_in_progress" })).toBe(
    "Opengeni is saving the sandbox workspace…",
  );
  expect(lifecycle({ transitionReason: "provider_recovery_in_progress" })).toBe(
    "Opengeni is recovering the sandbox…",
  );
  expect(lifecycle({ rotationReason: "operator" })).toBe(
    "Opengeni is moving the workspace to a fresh sandbox…",
  );
  expect(
    providerRecoveryRetryingText(
      englishText,
      parseProviderRecovery({ reason: "sandbox_lease_superseded", rotationReason: "operator" })!,
    ),
  ).toBe("Opengeni is moving the workspace to a fresh sandbox…");
  // A superseded lease with no recorded pending transition is not a wait.
  expect(parseProviderRecovery({ reason: "sandbox_lease_superseded" })).toBeNull();
});

test("the sandbox wait notice promises no retry budget", async () => {
  const facts = parseProviderRecovery({ reason: "sandbox_deadline_rotation" });
  const view = await renderComponent(<ProviderRecoveryNotice recovery={facts} />);
  try {
    const text = view.container.textContent ?? "";
    expect(text).toContain("moving the workspace to a fresh sandbox");
    expect(text).toContain("continues automatically as soon as the sandbox is ready");
    expect(text).not.toContain("retrying");
  } finally {
    await view.unmount();
  }
});

test("other recovery reasons are never presented as provider outages", () => {
  for (const payload of [
    { reason: "human_retry", failureEventId: "x" },
    { reason: "graceful_worker_shutdown" },
    { reason: "sandbox_setup_physically_settled", retryable: true },
    { code: "codex_capacity_recovery_exhausted", recoveryExhausted: true, retryable: false },
    { code: "provider_unavailable", retryable: false },
    null,
    "provider_unavailable",
  ]) {
    expect(parseProviderRecovery(payload)).toBeNull();
  }
});

test("only the active turn's newest boundary drives the live status", () => {
  const session = {
    id: SESSION_ID,
    status: "recovering" as const,
    activeTurnId: TURN_ID,
    effectiveControl: { state: "active" },
  };
  const first = event("turn.recovery.requested", recoveryPayload(1));
  const restarted = event("turn.started", {});
  const second = event("turn.recovery.requested", recoveryPayload(2));
  expect(currentProviderRecovery(session, [second, restarted, first])?.attempt).toBe(2);
  expect(currentProviderRecovery(session, [first, restarted])).toBeNull();
  expect(currentProviderRecovery({ ...session, status: "running" }, [first])).toBeNull();
  expect(
    currentProviderRecovery({ ...session, effectiveControl: { state: "paused" } }, [first]),
  ).toBeNull();
});

test("an exhausted failure reads as one plain sentence in the timeline, not raw provider text", () => {
  expect(presentFailure(englishText, exhaustedPayload).reason).toBe(exhaustedPayload.error);
  const items = buildTimeline(englishText, [
    event("turn.recovery.requested", recoveryPayload(5)),
    event("turn.failed", exhaustedPayload),
  ]);
  const notice = items.find((item) => item.kind === "notice");
  expect(notice).toMatchObject({ tone: "failed", text: exhaustedPayload.error });
  expect(items.find((item) => item.kind === "turn-end")).toMatchObject({
    outcome: "failed",
    failureText: exhaustedPayload.error,
  });
  // Recovery requests themselves never add timeline rows.
  expect(items.filter((item) => item.kind === "notice")).toHaveLength(1);
});

test("legacy exhausted payloads lose the internal wrapper wording", () => {
  const legacy = {
    error:
      "Automatic same-turn recovery stopped after 5 retries because the upstream dependency remained unavailable. Send a new message to retry after the dependency recovers.",
    code: "provider_unavailable",
    retryable: false,
    recoveryExhausted: true,
    providerRecoveryCount: 5,
    maxProviderRecoveryCount: 5,
    lastRetryableError: "503 Service Unavailable: model overloaded",
  };
  expect(presentFailure(englishText, legacy).reason).toBe(
    "The model is overloaded at the provider. Opengeni retried 5\u00a0times without success. Try again in a few minutes, or switch to another model.",
  );
  expect(
    providerRecoveryExhaustedText(
      englishText,
      parseProviderRecovery({ ...legacy, code: "mcp_transport_timeout", lastRetryableError: "x" })!,
    ),
  ).toBe(
    "A required MCP server isn't responding. Opengeni retried 5\u00a0times without success. Try again in a few minutes.",
  );
});

const blockedPayload = {
  error: "Request blocked.",
  code: "provider_unavailable",
  retryable: true,
  providerCondition: "blocked",
  model: "codex/example",
  modelLabel: "Example Model",
  providerLabel: "OpenAI Codex",
  providerRecoveryCount: 2,
  maxProviderRecoveryCount: 5,
  reason: "provider_unavailable",
};
const BLOCKED_RETRYING = "OpenAI blocked this answer before it was finished. Trying again.";
const BLOCKED_EVERY_TRY =
  "OpenAI blocked this answer and every new try. It doesn't say why, and it can be a mistake. Send a message to try again, or switch to another model.";
const RECORDED_OUTAGE =
  "Example Model is temporarily unavailable at the provider (OpenAI Codex). Retried 5 times without success. Try again in a few minutes, or switch to another model.";
const blockedExhausted = {
  ...blockedPayload,
  error: RECORDED_OUTAGE,
  retryable: false,
  recoveryExhausted: true,
  providerRecoveryCount: 5,
  lastRetryableError: "Request blocked.",
};

test("a surface that asks for it says OpenAI blocked the answer", async () => {
  const view = await renderComponent(
    <ProviderRecoveryNotice nameProviderBlocks recovery={parseProviderRecovery(blockedPayload)} />,
  );
  try {
    expect(view.container.querySelector('[role="status"] p')?.textContent).toBe(BLOCKED_RETRYING);
  } finally {
    await view.unmount();
  }
  const items = buildTimeline(englishText, [event("turn.failed", blockedExhausted)], {
    nameProviderBlocks: true,
  });
  expect(items.find((item) => item.kind === "turn-end")).toMatchObject({
    failureText: BLOCKED_EVERY_TRY,
  });
  const failure = summarizeSessionFailure([event("turn.failed", blockedExhausted)], "failed");
  const copy = failedSessionCopy(failure, false, false, true, null, null, true, true);
  expect(copy.reason).toBe(BLOCKED_EVERY_TRY);
  expect(copy.retryUnhelpful).toBe(false);
  // The detail read of a failed chat carries only the bounded facts.
  const read = (payload: Record<string, unknown>) =>
    failedSessionCopy(
      summarizeSessionFailure([], "failed", {
        eventId: "77777777-7777-4777-8777-777777777777",
        sequence: 9,
        turnId: TURN_ID,
        occurredAt: "2026-12-29T00:00:00.000Z",
        payload: { code: "provider_unavailable", providerCondition: "blocked", ...payload },
      }),
      false,
      false,
      true,
      null,
      null,
      true,
      true,
    ).reason;
  expect(read({ error: RECORDED_OUTAGE, providerRecoveryCount: 5 })).toBe(BLOCKED_EVERY_TRY);
  // Without a retry, "every new try" would be untrue.
  expect(read({ error: "Request blocked.", providerRecoveryCount: null })).not.toMatch(/OpenAI/);
});

test("an embedding product reads a blocked answer exactly like an outage", async () => {
  const outage = { ...blockedPayload, providerCondition: "unavailable" };
  const live = providerRecoveryRetryingText(englishText, parseProviderRecovery(blockedPayload)!);
  expect(live).toBe(providerRecoveryRetryingText(englishText, parseProviderRecovery(outage)!));
  const view = await renderComponent(
    <ProviderRecoveryNotice recovery={parseProviderRecovery(blockedPayload)} />,
  );
  try {
    expect(view.container.textContent).toContain(live);
    expect(view.container.textContent).not.toContain("blocked");
  } finally {
    await view.unmount();
  }
  // A product whose own catalog leaves names out shows none, also from the recorded text.
  const hostText = createOpenGeniText({
    messages: {
      "lib.providerRecovery.modelIsTemporarilyUnavailableAt": "The assistant is unavailable",
    },
  });
  const items = buildTimeline(hostText, [event("turn.failed", blockedExhausted)]);
  expect(JSON.stringify(items)).toContain("The assistant is unavailable. ");
  expect(JSON.stringify(items)).not.toMatch(/OpenAI|Example Model|blocked/i);
  // The banner's headline and Details, from the live event and from the detail read.
  const banner = (providerCondition: string, fromDetailRead: boolean) => {
    const payload = { ...blockedExhausted, providerCondition };
    const { error, code, providerRecoveryCount } = payload;
    const failure = fromDetailRead
      ? summarizeSessionFailure([], "failed", {
          eventId: "77777777-7777-4777-8777-777777777777",
          sequence: 9,
          turnId: TURN_ID,
          occurredAt: "2026-12-29T00:00:00.000Z",
          payload: { error, code, providerCondition, providerRecoveryCount },
        })
      : summarizeSessionFailure([event("turn.failed", payload)], "failed");
    return failedSessionCopy(failure, false, false, true);
  };
  for (const fromDetailRead of [false, true]) {
    const copy = banner("blocked", fromDetailRead);
    expect(copy).toEqual(banner("unavailable", fromDetailRead));
    expect(copy.detail).toContain(RECORDED_OUTAGE);
    expect(JSON.stringify(copy)).not.toContain("OpenAI blocked");
  }
});

test("the notice renders one live status and nothing without a recovery", async () => {
  const facts = parseProviderRecovery(recoveryPayload(3));
  const view = await renderComponent(<ProviderRecoveryNotice recovery={facts} />);
  try {
    const status = view.container.querySelector('[role="status"]');
    expect(status?.getAttribute("aria-live")).toBe("polite");
    expect(status?.textContent).toContain(
      "Claude Opus 5.5 is overloaded at the provider (Amazon Bedrock) — retrying (attempt 3\u00a0of 5)…",
    );
    expect(view.container.querySelector("button")).toBeNull();
  } finally {
    await view.unmount();
  }
  const empty = await renderComponent(<ProviderRecoveryNotice recovery={null} />);
  try {
    expect(empty.container.textContent).toBe("");
  } finally {
    await empty.unmount();
  }
});

test("an embedded conversation shows the live retry status above the composer", async () => {
  const events = [
    event("user.message", { text: "Summarize the launch" }),
    event("turn.started", {}),
    event("turn.recovery.requested", recoveryPayload(2)),
    event("session.status.changed", { status: "recovering" }),
  ];
  const client = fakeClient({
    getSession: async () =>
      ({
        id: SESSION_ID,
        status: "recovering",
        activeTurnId: TURN_ID,
        effectiveControl: { state: "active" },
      }) as never,
    getQueue: async () => ({ items: [], pendingInputs: [] }) as never,
    listHumanInputRequests: async () => [],
    streamEvents: async function* () {},
    listEvents: async () => events as never,
  });
  const view = await renderComponent(
    <SessionConversation
      client={client}
      workspaceId={WORKSPACE_ID}
      sessionId={SESSION_ID}
      modelPicker={false}
    />,
  );
  try {
    await flush(100);
    const notice = view.container.querySelector("[data-og-provider-recovery]");
    expect(notice?.textContent).toContain(
      "Claude Opus 5.5 is overloaded at the provider (Amazon Bedrock) — retrying (attempt 2\u00a0of 5)…",
    );
    expect(notice?.closest("[data-og-conversation-inputs]")).not.toBeNull();
  } finally {
    await view.unmount();
  }
});

test("internal MCP outage notice waits automatically without a finite attempt budget", async () => {
  for (const payload of [
    { code: "first_party_mcp_setup_unavailable", retryable: true, continueDelayMs: 30_000 },
    {
      code: "first_party_mcp_setup_unavailable",
      retryable: true,
      databaseFailureCode: "db_failure",
    },
  ]) {
    const facts = parseProviderRecovery(payload);
    expect(facts).toMatchObject({ attempt: null, maxAttempts: null, modelRoute: false });
    const view = await renderComponent(<ProviderRecoveryNotice recovery={facts} />);
    expect(view.container.textContent).toContain(
      "Opengeni’s tool service is temporarily unavailable",
    );
    expect(view.container.textContent).toContain("retrying automatically");
    expect(view.container.textContent).not.toContain("of 5");
    await view.unmount();
  }
});

test("a file storage outage notice waits automatically without a finite attempt budget", async () => {
  const facts = parseProviderRecovery({
    code: "object_storage_unavailable",
    retryable: true,
    continueDelayMs: 60_000,
    error:
      "File storage can't be reached right now. This turn will continue automatically when it's back.",
  });
  expect(facts).toMatchObject({ attempt: null, maxAttempts: null, modelRoute: false });
  const view = await renderComponent(<ProviderRecoveryNotice recovery={facts} />);
  expect(view.container.textContent).toContain("File storage can’t be reached");
  expect(view.container.textContent).toContain(
    "The turn continues automatically as soon as it's back.",
  );
  expect(view.container.textContent).not.toContain("for a few minutes");
  expect(view.container.textContent).not.toContain("Opengeni");
  expect(view.container.textContent).toContain("retrying automatically");
  expect(view.container.textContent).not.toContain("of 5");
  await view.unmount();
});

test("a sandbox capacity wait and its spent budget name the sandbox, never the model", () => {
  const blamesModel = (text: string) => /\bmodel\b|\bprovider\b|claude/i.test(text);
  const cases = [
    {
      code: "sandbox_capacity_unavailable",
      error:
        "No sandbox capacity is available right now. The same turn will retry after a short delay.",
      subject: "No sandbox capacity is available right now",
    },
    {
      code: "sandbox_service_unavailable",
      error:
        "The sandbox service is temporarily unavailable. The same turn will retry after a short delay.",
      subject: "The sandbox service is temporarily unavailable",
    },
  ];
  for (const { code, error, subject } of cases) {
    const detail = "compute control service POST /v1/sandboxes: no host can take it now";
    const live = parseProviderRecovery({
      reason: code,
      code,
      error,
      detail,
      retryable: true,
      continueDelayMs: 60_000,
      providerRecoveryCount: 2,
      maxProviderRecoveryCount: 5,
    });
    expect(live).toMatchObject({ code, attempt: 2, maxAttempts: 5, modelRoute: false });
    expect(providerRecoveryRetryingText(englishText, live!)).toBe(
      `${subject} — retrying (attempt 2\u00a0of 5)…`,
    );

    const exhausted = {
      error: `${subject}. Retried 5 times without success. Try again in a few minutes.`,
      code,
      detail,
      retryable: false,
      recoveryExhausted: true,
      providerRecoveryCount: 5,
      maxProviderRecoveryCount: 5,
      lastRetryableError: error,
    };
    const terminal = `${subject}. Opengeni retried 5\u00a0times without success. Try again in a few minutes.`;
    expect(presentFailure(englishText, exhausted).reason).toBe(terminal);
    const timeline = buildTimeline(englishText, [event("turn.failed", exhausted)]);
    expect(timeline.find((item) => item.kind === "notice")).toMatchObject({ text: terminal });

    const summary = summarizeSessionFailure([event("turn.failed", exhausted)], "failed");
    const banner = failedSessionCopy(summary, false, false, true);
    expect(banner.reason).toStartWith(subject);
    expect(blamesModel(banner.reason)).toBe(false);
    expect(banner.unavailableModel).toBe(false);
    expect(turnFailureClass(summary)).toBe("sandbox");
  }
});

test("a sandbox failure that stops shows only its authored copy, never the service text", () => {
  const blamesModel = (text: string) => /\bmodel\b|\bprovider\b|claude/i.test(text);
  const cases = [
    {
      code: "sandbox_service_refused",
      error:
        "The sandbox service refused to provide a sandbox for this turn. This turn stopped without retrying.",
      detail: "compute control service POST /v1/sandboxes: a valid X-API-Key is needed",
    },
    {
      code: "sandbox_service_unavailable",
      error: "The sandbox service is temporarily unavailable. This turn stopped without retrying.",
      detail: "compute control service POST /v1/sandboxes/sbx/wake: busy",
    },
    {
      code: "sandbox_capacity_unavailable",
      error: "No sandbox capacity is available right now. This turn stopped without retrying.",
      // Even model-credential-looking service text must not reach the person.
      detail: "compute control service POST /v1/sandboxes: invalid api key",
    },
  ];
  for (const { code, error, detail } of cases) {
    const payload = { error, code, detail, retryable: false };
    expect(parseProviderRecovery(payload)).toBeNull();
    const presented = presentFailure(englishText, payload);
    expect(presented.reason).toBe(error);
    expect(presented.diagnostic).toBe(false);
    const timeline = buildTimeline(englishText, [event("turn.failed", payload)]);
    expect(timeline.find((item) => item.kind === "notice")).toMatchObject({ text: error });

    const summary = summarizeSessionFailure([event("turn.failed", payload)], "failed");
    const banner = failedSessionCopy(summary, false, false, true);
    expect(banner.reason).toBe(error);
    expect(banner.reason).not.toContain("compute control service");
    expect(blamesModel(banner.reason)).toBe(false);
    expect(turnFailureClass(summary)).toBe("sandbox");
  }
});

test("a workspace machine that can't start programs reads as plain words while restarting and once stopped", async () => {
  // Exact worker shapes: the retryable recovery while the box restarts, and
  // the terminal failure once a restart did not help.
  const restarting = parseProviderRecovery({
    error:
      "The workspace machine couldn't start programs, so it was restarted. Your files are kept; programs that were running stopped. The same turn continues once it is back.",
    code: "sandbox_machine_restarting",
    retryable: true,
    providerRecoveryCount: 1,
    maxProviderRecoveryCount: 5,
  });
  expect(restarting).toMatchObject({ sandboxWait: true, modelRoute: false });
  expect(providerRecoveryRetryingText(englishText, restarting!)).toBe(
    "The workspace machine couldn't start programs, so it was restarted…",
  );
  const view = await renderComponent(<ProviderRecoveryNotice recovery={restarting} />);
  try {
    const text = view.container.textContent ?? "";
    expect(text).toContain("The turn continues automatically as soon as it's back.");
    expect(text).not.toContain("sandbox");
    // Restarted once per turn: no attempt budget to count.
    expect(text).not.toContain("attempt");
  } finally {
    await view.unmount();
  }

  const error =
    "The workspace machine still can't start programs after it was restarted, so this turn stopped. Retry once more, or start a new chat if it keeps failing.";
  const payload = {
    error,
    code: "sandbox_process_start_failed",
    retryable: false,
    detail:
      "not found: start the program for a shell command: No such file or directory (os error 2)",
  };
  expect(parseProviderRecovery(payload)).toBeNull();
  // The agent's own text stays on the event for operators, never in the copy.
  const presented = presentFailure(englishText, payload);
  expect(presented).toMatchObject({ reason: error, diagnostic: false });
  const timeline = buildTimeline(englishText, [event("turn.failed", payload)]);
  expect(timeline.find((item) => item.kind === "notice")).toMatchObject({ text: error });
  const summary = summarizeSessionFailure([event("turn.failed", payload)], "failed");
  const banner = failedSessionCopy(summary, false, false, true);
  expect(banner.reason).toBe(error);
  expect(banner.reason).not.toContain("node -e");
  expect(turnFailureClass(summary)).toBe("sandbox");
});
