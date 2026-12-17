import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";
import { CREDIT_EXHAUSTION_MESSAGE } from "../src/lib/format";
import {
  COMPACTION_TRIMMED_SUBTITLE,
  COMPACTION_TRIMMED_TITLE,
  compactionFailureDetails,
  compactionSkipSubtitle,
  compactionSkipTitle,
  isTrimmedCompaction,
  presentTurnFailureText,
} from "../src/timeline/compaction-copy";
import { readableWorkStatus } from "../src/timeline/work-presentation";
import {
  agentWorkHumanInputSummary,
  isAgentWorkHumanInput,
} from "../src/timeline/agent-work-human-input";
import {
  buildTimeline,
  creditExhaustedFromEvents,
  creditRefusalFromEvents,
  extractSessionRef,
  groupTimeline,
  sessionStatusFromEvents,
  toolDisplayName,
  type AgentMessageItem,
  type FleetDecisionItem,
  type HumanInputItem,
  type MemoryItem,
  type SandboxItem,
  type StartupPhaseItem,
  type TimelineGroup,
  type TurnEndItem,
  type ToolCallItem,
  type UserMessageItem,
  type WorkerCompletionItem,
  type WorkerItem,
} from "../src/timeline";
import { createOpenGeniText } from "../src/messages/runtime";

const englishText = createOpenGeniText();

describe("toolDisplayName", () => {
  test("persisted account labels survive reload without interpreting a model hash as a title", () => {
    const name = "a".repeat(64);
    const display = {
      toolName: "search_documents",
      title: "Search documents",
      accountLabel: "Documents — Personal: alice@example.test",
    };
    const events = [
      event("agent.toolCall.created", { id: "account-call", name, arguments: {}, display }),
    ];
    const [item] = buildTimeline(englishText, JSON.parse(JSON.stringify(events)));
    expect(item).toMatchObject({ kind: "tool-call", name, display });
    // Older events carry the long route label on every account; the tool name reads better.
    expect(toolDisplayName(englishText, name, display)).toBe("Search documents");
  });
  test("names a connector account only when the connector has several", () => {
    const single = {
      toolName: "list_issues",
      connector: "Issues",
      providerDomain: "issues.example.test",
    };
    expect(toolDisplayName(englishText, "a".repeat(64), single)).toBe("List issues");
    expect(
      toolDisplayName(englishText, "a".repeat(64), {
        ...single,
        accountLabel: "alice@example.test",
      }),
    ).toBe("List issues · alice@example.test");
  });
  test("strips the MCP server-id prefix and title-cases the leaf", () => {
    // Catalog-imported MCP server: <opaque slug+hash>__<tool>.
    expect(
      toolDisplayName(
        englishText,
        "mcp-integrations-sh-supabase-com-34ed9dcf1390-0i6tcf8__list_organizations",
      ),
    ).toBe("List organizations");
    expect(toolDisplayName(englishText, "opengeni__set_session_title")).toBe("Named the chat");
  });

  test("built-in tool names read as plain steps; other bare names are de-slugged", () => {
    expect(toolDisplayName(englishText, "session_create")).toBe("Started a worker");
    expect(toolDisplayName(englishText, "bash")).toBe("Bash");
  });

  test("splits on the FIRST __ so a tool name containing __ survives whole", () => {
    expect(toolDisplayName(englishText, "mcp-supabase-abc123__do__thing")).toBe("Do thing");
  });
});

let sequence = 0;

describe("SUB-FAIL-06 serving switch presentation", () => {
  test("one identity-free notice survives replay without duplicating provider aliases", () => {
    const recorded = [
      event("subscription.account.switched", {
        reason: "failover_cross_provider",
        fromAccountId: "secret-owner",
        toAccountId: "secret-account",
        accountEmail: "private@example.test",
      }),
      event("subscription.account.selected", { provider: "claude", modelId: "fallback-model" }),
      event("codex.account.switched", { accountEmail: "private@example.test" }),
    ];
    const items = buildTimeline(englishText, JSON.parse(JSON.stringify(recorded)));
    expect(items.filter((item) => item.kind === "notice")).toMatchObject([
      { kind: "notice", tone: "input", text: "Switched to a fallback model." },
    ]);
    expect(JSON.stringify(items)).not.toContain("secret-");
    expect(JSON.stringify(items)).not.toContain("private@example.test");
  });

  test("same-provider rotation and return to preferred have distinct quiet notices", () => {
    const items = buildTimeline(englishText, [
      event("subscription.account.switched", { reason: "failover_same_provider" }),
      event("subscription.account.switched", { reason: "return_to_preferred" }),
    ]);
    expect(items.filter((item) => item.kind === "notice").map((item) => item.text)).toEqual([
      "Switched to another subscription account.",
      "Returned to your preferred model.",
    ]);
  });
});

function event(
  type: string,
  payload: unknown,
  options: { turnId?: string | null; turnAttemptId?: string | null } = {},
): SessionEvent {
  sequence += 1;
  return {
    id: `evt-${sequence}`,
    workspaceId: "ws-1",
    sessionId: "session-1",
    sequence,
    type,
    payload,
    occurredAt: new Date(1718000000000 + sequence * 1000).toISOString(),
    turnId: options.turnId === undefined ? "turn-1" : options.turnId,
    ...(options.turnAttemptId === undefined ? {} : { turnAttemptId: options.turnAttemptId }),
  };
}

function eventAt(
  sequenceNumber: number,
  type: string,
  payload: unknown,
  options: { turnId?: string | null; turnAttemptId?: string | null } = {},
): SessionEvent {
  return {
    id: `evt-${sequenceNumber}`,
    workspaceId: "ws-1",
    sessionId: "session-1",
    sequence: sequenceNumber,
    type,
    payload,
    occurredAt: new Date(1718000000000 + sequenceNumber * 1000).toISOString(),
    turnId: options.turnId === undefined ? "turn-1" : options.turnId,
    ...(options.turnAttemptId === undefined ? {} : { turnAttemptId: options.turnAttemptId }),
  };
}

function reset(): void {
  sequence = 0;
}

function fleetDecisionPayload(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    mode: "shadow",
    actual: { outcome: "selected", candidateKey: "c00", reason: "active" },
    comparison: "match",
    replay: {
      schemaVersion: 1,
      policyVersion: "adaptive-shadow-v1",
      mode: "shadow",
      input: { candidates: [{ key: "c00" }, { key: "c01" }] },
      truncatedCandidateCount: 0,
      policyFingerprint: "must-not-reach-the-view",
      inputFingerprint: "must-not-reach-the-view",
      decisionFingerprint: "must-not-reach-the-view",
      decision: {
        outcome: "selected",
        selectedCandidateKey: "c00",
        reason: "affinity_best",
        admission: {
          outcome: "admit",
          reason: "pacing_disabled",
          borrowedIdleCapacity: false,
        },
        borrowedOverlayCapacity: false,
        strandedEligibleCount: 0,
        confidence: "unknown",
        scores: [
          {
            candidateKey: "c00",
            eligible: true,
            rejectionReason: null,
            total: -2_400,
            confidence: "unknown",
          },
          {
            candidateKey: "c01",
            eligible: true,
            rejectionReason: null,
            total: 1_600,
            confidence: "unknown",
          },
        ],
      },
    },
    accountEmail: "secret-owner@example.test",
    credentialId: "credential-secret",
  };
}

type ActivityGroup = Extract<TimelineGroup, { kind: "activity" }>;
type TurnGroup = Extract<TimelineGroup, { kind: "turn" }>;

function activityGroups(groups: TimelineGroup[]): ActivityGroup[] {
  const activities: ActivityGroup[] = [];
  for (const group of groups) {
    if (group.kind === "activity") {
      activities.push(group);
    } else if (group.kind === "turn") {
      activities.push(...activityGroups(group.groups));
    }
  }
  return activities;
}

function turnGroups(groups: TimelineGroup[]): TurnGroup[] {
  return groups.filter((group): group is TurnGroup => group.kind === "turn");
}

function flattenActivityIds(group: TurnGroup | undefined): string[] {
  return activityGroups(group?.groups ?? []).flatMap((activity) =>
    activity.items.map((item) => item.id),
  );
}

describe("buildTimeline", () => {
  test("projects a bounded identity-free fleet shadow decision", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("codex.fleet.decision", fleetDecisionPayload()),
    ]);

    expect(items).toHaveLength(1);
    const decision = items[0] as FleetDecisionItem;
    expect(decision).toMatchObject({
      kind: "fleet-decision",
      turnId: "turn-1",
      policyVersion: "adaptive-shadow-v1",
      actualOutcome: "selected",
      actualCandidateKey: "c00",
      shadowOutcome: "selected",
      shadowCandidateKey: "c00",
      comparison: "match",
      candidateCount: 2,
      truncatedCandidateCount: 0,
      scoreRowsTruncatedCount: 0,
    });
    expect(decision.scores).toEqual([
      {
        candidateKey: "c00",
        eligible: true,
        rejectionReason: null,
        total: -2_400,
        confidence: "unknown",
      },
      {
        candidateKey: "c01",
        eligible: true,
        rejectionReason: null,
        total: 1_600,
        confidence: "unknown",
      },
    ]);
    const projected = JSON.stringify(decision);
    expect(projected).not.toContain("secret-owner@example.test");
    expect(projected).not.toContain("credential-secret");
    expect(projected).not.toContain("Fingerprint");
    expect(projected).not.toContain("must-not-reach-the-view");
  });

  test("projects allocator-disabled policy waits without exposing credential identity", () => {
    reset();
    const payload = fleetDecisionPayload();
    Object.assign(payload.actual as Record<string, unknown>, {
      outcome: "waiting",
      candidateKey: null,
      reason: "allocator_disabled",
    });
    payload.comparison = "different_outcome";

    const [item] = buildTimeline(englishText, [event("codex.fleet.decision", payload)]);
    expect(item).toMatchObject({
      kind: "fleet-decision",
      actualOutcome: "waiting",
      actualCandidateKey: null,
      actualReason: "allocator_disabled",
    });
    expect(JSON.stringify(item)).not.toContain("credential-secret");
  });

  test("projects authoritative allocator-disabled waits without the shadow feature", () => {
    reset();
    const [item] = buildTimeline(englishText, [
      event("codex.capacity.waiting", {
        code: "codex_allocator_disabled",
        detail: "waiting for a credential policy mutation",
      }),
    ]);
    const worded =
      "The accounts that can serve this chat are turned off. This turn continues once one is turned back on or another account is chosen.";
    expect(item).toMatchObject({
      kind: "notice",
      tone: "waiting",
      text: worded,
      capacityWait: { label: "Waiting", detail: worded },
    });
    expect(JSON.stringify(item)).not.toContain("credential policy");
  });

  test.each([
    [{ reason: "no_eligible_capacity" }],
    [{ detail: null, error: null }],
    [{ detail: 42, error: {} }],
    [{ detail: "", error: "" }],
    [
      {
        waitReason: "no_eligible_capacity",
        error:
          "No Codex subscription has capacity for this turn right now. It continues automatically when an account is available.",
      },
    ],
    [{ waitReason: "compaction_provider_locked", error: "Provider has no capacity." }],
  ] as const)("a capacity wait for %j reads as a short waiting-for-capacity state", (payload) => {
    reset();
    const [item] = buildTimeline(englishText, [event("codex.capacity.waiting", payload)]);
    expect(item).toMatchObject({
      kind: "notice",
      tone: "waiting",
      text: "Waiting for capacity. Your message will be answered as soon as there is room. To continue sooner, switch to another model.",
      capacityWait: {
        turnId: "turn-1",
        label: "Waiting for capacity",
        detail:
          "Your message will be answered as soon as there is room. To continue sooner, switch to another model.",
      },
    });
  });

  test("a wait that needs a person shows its actionable reason in the host's words", () => {
    reset();
    const error =
      "The Codex account chosen for this session can no longer serve this work. This turn continues once another account is chosen or the session is switched back to automatic.";
    const worded =
      "The account chosen for this session can no longer serve this work. This turn continues once another account is chosen or the session is switched back to automatic.";
    const [item] = buildTimeline(englishText, [
      event("codex.capacity.waiting", { waitReason: "pinned_account_ineligible", error }),
    ]);
    expect(item).toMatchObject({
      kind: "notice",
      text: worded,
      capacityWait: { label: "Waiting", detail: worded },
    });
    const norwegian = createOpenGeniText({
      locale: "nb",
      messages: {
        "lib.subscriptionFailure.waitPinnedAccountIneligible": "Kontoen kan ikke brukes lenger.",
      },
    });
    const [translated] = buildTimeline(norwegian, [
      event("codex.capacity.waiting", { waitReason: "pinned_account_ineligible", error }),
    ]);
    expect(translated).toMatchObject({ text: "Kontoen kan ikke brukes lenger." });
  });

  test("a wait reason this client does not know reads generically, never as the recorded text", () => {
    reset();
    const error = "A newer server explains this wait in its own words.";
    const needsAttention =
      "This turn is waiting on an account that needs attention. Check the chat’s accounts, or switch to another model.";
    const [actionable] = buildTimeline(englishText, [
      event("codex.capacity.waiting", {
        waitReason: "some_future_reason",
        actionRequired: true,
        error,
      }),
    ]);
    expect(actionable).toMatchObject({
      text: needsAttention,
      capacityWait: { label: "Waiting", detail: needsAttention },
    });
    // An older code still says what the person must do.
    const [coded] = buildTimeline(englishText, [
      event("codex.capacity.waiting", {
        waitReason: "some_future_reason",
        actionRequired: true,
        code: "codex_relogin_required",
        error,
      }),
    ]);
    expect(coded).toMatchObject({
      text: "The account serving this chat needs a new sign-in. This turn continues once it is reconnected or another account can serve it.",
    });
    // Without a sign that a person must act, it is a capacity wait.
    const [quiet] = buildTimeline(englishText, [
      event("turn.capacity_waiting", { waitReason: "some_future_reason", error }),
    ]);
    expect(quiet).toMatchObject({ capacityWait: { label: "Waiting for capacity" } });
    for (const item of [actionable, coded, quiet])
      expect(JSON.stringify(item)).not.toContain(error);
    const hosted = createOpenGeniText({
      locale: "nb",
      messages: { "lib.subscriptionFailure.waitNeedsAttention": "Kontoen trenger tilsyn." },
    });
    const [translated] = buildTimeline(hosted, [
      event("codex.capacity.waiting", {
        waitReason: "some_future_reason",
        actionRequired: true,
        error,
      }),
    ]);
    expect(translated).toMatchObject({ text: "Kontoen trenger tilsyn." });
  });

  test.each([
    [
      "xai_allocator_disabled",
      "All connected SuperGrok subscription accounts are disabled for allocation",
      "waiting for an eligible account, reconnect, pin change, or quota reset",
      "The accounts that can serve this chat are turned off. This turn continues once one is turned back on or another account is chosen.",
    ],
    [
      "claude_relogin_required",
      "The serving Claude account requires reconnection",
      "the same accepted turn is waiting for another eligible account",
      "The account serving this chat needs a new sign-in. This turn continues once it is reconnected or another account can serve it.",
    ],
    [
      "claude_account_forbidden",
      "The serving Claude account is not authorized for this request",
      "the same accepted turn is waiting for another eligible account",
      "The account serving this chat refused this request. This turn continues once another account can serve it.",
    ],
  ] as const)(
    "a %s wait needs a person and is not a reached limit",
    (code, error, detail, worded) => {
      reset();
      const [item] = buildTimeline(englishText, [
        event("turn.capacity_waiting", { provider: "claude", code, error, detail }),
      ]);
      expect(item).toMatchObject({
        kind: "notice",
        text: worded,
        capacityWait: { label: "Waiting", detail: worded },
      });
      expect(JSON.stringify(item)).not.toContain(error);
      expect(JSON.stringify(item)).not.toMatch(/limit reached/i);
    },
  );

  test("a rate-limited subscription account wait reads as a reached limit", () => {
    reset();
    const [item] = buildTimeline(englishText, [
      event("turn.capacity_waiting", {
        provider: "claude",
        code: "claude_account_rate_limited",
        error: "The serving Claude account is temporarily rate limited",
        detail: "the same accepted turn is waiting for another eligible account",
      }),
    ]);
    expect(item).toMatchObject({
      text: "Waiting for capacity. Your message will be answered as soon as there is room. To continue sooner, switch to another model.",
      capacityWait: { label: "Waiting for capacity" },
    });
  });

  test("an API-key credit wait names why the chat cannot run", () => {
    reset();
    const error =
      "The model provider is out of API credits. This chat will continue automatically when credits are available again or when you change its model.";
    const worded =
      "The model provider is out of API credits. This chat continues automatically when credits are available again or when you change its model.";
    const [item] = buildTimeline(englishText, [
      event("turn.capacity_waiting", {
        code: "provider_quota_exhausted",
        waitReason: "api_key_credits_exhausted",
        error,
      }),
    ]);
    expect(item).toMatchObject({
      kind: "notice",
      tone: "waiting",
      text: worded,
      capacityWait: { label: "Waiting", detail: worded },
    });
    const hosted = createOpenGeniText({
      locale: "nb",
      messages: { "lib.subscriptionFailure.apiKeyCreditsExhausted": "Tomt for API-kreditt." },
    });
    const [translated] = buildTimeline(hosted, [
      event("turn.capacity_waiting", { waitReason: "api_key_credits_exhausted", error }),
    ]);
    expect(translated).toMatchObject({ text: "Tomt for API-kreditt." });
  });

  test("a disabled explicit pin is actionable rather than a healthy quota wait", () => {
    reset();
    const error =
      "The account pinned to this chat is turned off. Turn it back on or choose another account.";
    const worded =
      "The account pinned to this chat is turned off. Turn it back on, choose another account, or switch the chat to automatic. Waiting alone won’t fix this.";
    const [item] = buildTimeline(englishText, [
      event("codex.capacity.waiting", {
        waitReason: "pinned_account_disabled",
        actionRequired: true,
        error,
      }),
    ]);
    expect(item).toMatchObject({
      text: worded,
      capacityWait: { label: "Needs you", detail: worded },
    });
    expect(JSON.stringify(item)).not.toMatch(/limit reached|automatically/i);
  });

  test.each([
    [
      "codex_relogin_required",
      "The Codex account “Primary” needs a new sign-in. An admin must reconnect it.",
      "The Codex account needs a new sign-in. It must be reconnected.",
    ],
    [
      "codex_plan_no_capacity",
      "The ChatGPT plans available to this chat don’t provide Codex capacity for this model.",
      "The ChatGPT plans available to this chat don’t provide Codex capacity for this model. Connect an account with access or switch to another model.",
    ],
    [
      "codex_rate_limited",
      "Codex is rate-limited. This turn continues automatically when an account has capacity again.",
      "Codex is rate-limited. This turn continues automatically when an account has capacity again.",
    ],
  ])("a %s wait reads its reason in the host's words", (waitReason, error, worded) => {
    reset();
    const [item] = buildTimeline(englishText, [
      event("codex.capacity.waiting", { waitReason, error }),
    ]);
    expect(item).toMatchObject({ text: worded, capacityWait: { detail: worded } });
  });

  test.each([
    [{ waitReason: "no_eligible_capacity" }],
    [{ waitReason: "compaction_provider_locked" }],
    [{ code: "claude_account_rate_limited", provider: "claude" }],
  ] as const)(
    "a capacity wait for %j says the message is answered when there is room",
    (payload) => {
      reset();
      for (const type of ["codex.capacity.waiting", "turn.capacity_waiting"]) {
        const [item] = buildTimeline(englishText, [event(type, payload)]);
        expect(item).toMatchObject({
          text: "Waiting for capacity. Your message will be answered as soon as there is room. To continue sooner, switch to another model.",
          capacityWait: { label: "Waiting for capacity" },
        });
        expect(JSON.stringify(item)).not.toMatch(/automatic|continues/i);
      }
    },
  );

  test("a wait on the chat's pinned account explains the pin, not the model-switch line", () => {
    reset();
    const explanation =
      "This chat is pinned to the Claude account “Team”, which has no capacity right now. It continues by itself when that account has room again, or sooner on another account once the chat is switched back to automatic account choice.";
    const worded =
      "This chat is pinned to an account that has no capacity right now. It continues by itself when that account has room again, or sooner on another account once the chat is switched back to automatic account choice.";
    const [claude] = buildTimeline(englishText, [
      event("turn.capacity_waiting", {
        provider: "claude-subscription",
        waitReason: "pinned_account_unavailable",
        error: explanation,
        detail: "internal note",
      }),
    ]);
    expect(claude).toMatchObject({
      text: worded,
      capacityWait: { label: "Waiting", detail: worded },
    });
    expect(JSON.stringify(claude)).not.toContain("another model");
    // Codex records its readable sentence as `detail`.
    const [codex] = buildTimeline(englishText, [
      event("codex.capacity.waiting", {
        waitReason: "pinned_account_unavailable",
        detail: explanation,
      }),
    ]);
    expect(codex).toMatchObject({ text: worded });
  });

  test("a capacity wait row has no clock; approval and agent waits keep theirs", () => {
    reset();
    const workOf = (events: SessionEvent[]) => {
      const groups = groupTimeline(englishText, buildTimeline(englishText, events), {
        readableTurns: true,
      });
      const work = groups.find((group) => group.kind === "activity" && group.work);
      if (!work || work.kind !== "activity" || !work.work)
        throw new Error(`expected work: ${JSON.stringify(groups).slice(0, 600)}`);
      return { ...work, work: work.work };
    };
    for (const payload of [
      { waitReason: "no_eligible_capacity" },
      { waitReason: "pinned_account_ineligible", error: "Choose another account." },
      { code: "claude_relogin_required", error: "Reconnect your Claude account." },
    ]) {
      const status = readableWorkStatus(
        englishText,
        workOf([
          event("turn.started", {}),
          event("codex.capacity.waiting", payload),
          event("session.status.changed", { status: "waiting_capacity" }),
        ]),
      );
      expect(status.kind).toBe("waiting");
      expect(status).not.toHaveProperty("since");
      expect(status).not.toHaveProperty("untimed");
    }
    const approval = readableWorkStatus(
      englishText,
      workOf([
        event("turn.started", {}),
        event("agent.toolCall.created", { id: "a", name: "exec_command", arguments: {} }),
        event("session.requiresAction", {}),
        event("session.status.changed", { status: "requires_action" }),
      ]),
    );
    expect(approval).toMatchObject({ kind: "waiting", label: "Waiting for you" });
    expect(typeof approval.since).toBe("string");
    const working = readableWorkStatus(
      englishText,
      workOf([
        event("turn.started", {}),
        event("agent.toolCall.created", { id: "w", name: "exec_command", arguments: {} }),
      ]),
    );
    expect(working.kind).toBe("working");
    expect(typeof working.since).toBe("string");
  });

  test.each([
    ["codex.capacity.resumed", {}],
    ["session.status.changed", { status: "recovering" }],
    ["session.status.changed", { status: "running" }],
    ["turn.completed", {}],
    ["turn.failed", { error: "stopped" }],
  ] as const)("%s %j resolves an open capacity wait", (type, payload) => {
    reset();
    const items = buildTimeline(englishText, [
      event("turn.capacity_waiting", { provider: "claude", error: "No Claude capacity." }),
      event("session.status.changed", { status: "waiting_capacity" }),
      event(type, payload),
    ]);
    const wait = items.find((item) => item.kind === "notice" && item.capacityWait);
    expect(wait).toMatchObject({
      text: "Waiting for capacity. Your message will be answered as soon as there is room. To continue sooner, switch to another model.",
    });
    expect(wait && "resolvedAt" in wait ? wait.resolvedAt : undefined).toBe(
      new Date(1718000000000 + 3000).toISOString(),
    );
  });

  test("cancelling a queued follow-up does not end another turn's capacity wait", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("codex.capacity.waiting", { waitReason: "no_eligible_capacity" }),
      event("session.status.changed", { status: "waiting_capacity" }),
      event("turn.cancelled", {}, { turnId: "turn-queued" }),
      event("session.status.changed", { status: "waiting_capacity" }, { turnId: null }),
    ]);
    const wait = items.find((item) => item.kind === "notice" && item.capacityWait);
    expect(wait).toBeDefined();
    expect(wait).not.toHaveProperty("resolvedAt");
  });

  test("a recovered capacity wait leaves no row in either grouping", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("turn.started", {}),
      event("codex.capacity.waiting", { waitReason: "no_eligible_capacity" }),
      event("session.status.changed", { status: "waiting_capacity" }),
      event("codex.capacity.resumed", {}),
      event("session.status.changed", { status: "running" }),
      event("agent.message.completed", { text: "You're welcome!", phase: "final_answer" }),
      event("turn.completed", {}),
    ]);
    for (const groups of [
      groupTimeline(englishText, items),
      groupTimeline(englishText, items, { readableTurns: true }),
    ]) {
      expect(JSON.stringify(groups)).not.toMatch(/waiting for capacity/i);
      expect(JSON.stringify(groups)).toContain("You're welcome!");
    }
  });

  test("readable work carries a live wait and excludes settled wait time from work", () => {
    reset();
    const at = (seconds: number, value: SessionEvent): SessionEvent => ({
      ...value,
      occurredAt: new Date(1718000000000 + seconds * 1000).toISOString(),
    });
    const blocked = [
      at(0, event("turn.queued", { turnId: "turn-1" })),
      at(1, event("turn.started", {})),
      at(2, event("codex.capacity.waiting", { waitReason: "no_eligible_capacity" })),
      at(2, event("session.status.changed", { status: "waiting_capacity" })),
    ];
    const live = groupTimeline(englishText, buildTimeline(englishText, blocked), {
      readableTurns: true,
    });
    const liveWork = live.find((group) => group.kind === "activity" && group.work);
    expect(live.some((group) => group.kind === "item" && group.item.kind === "notice")).toBe(false);
    expect(liveWork && liveWork.kind === "activity" ? liveWork.work?.waiting : null).toEqual({
      label: "Waiting for capacity",
      since: new Date(1718000000000 + 2000).toISOString(),
      detail:
        "Your message will be answered as soon as there is room. To continue sooner, switch to another model.",
      untimed: true,
    });

    const hours = 4 * 3600;
    const settled = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        ...blocked,
        at(hours, event("codex.capacity.resumed", {})),
        at(hours, event("session.status.changed", { status: "recovering" })),
        at(hours + 1, event("session.status.changed", { status: "running" })),
        at(hours + 1, event("turn.started", {})),
        at(hours + 10, event("agent.toolCall.created", { id: "t", name: "exec", arguments: {} })),
        at(hours + 20, event("agent.toolCall.output", { id: "t", output: "ok" })),
        at(hours + 30, event("agent.message.completed", { text: "Done", phase: "final_answer" })),
        at(hours + 31, event("turn.completed", {})),
      ]),
      { readableTurns: true },
    );
    const work = settled.find((group) => group.kind === "activity" && group.work);
    expect(work && work.kind === "activity" ? work.work?.pausedMs : null).toBe((hours - 2) * 1000);
    expect(JSON.stringify(settled)).not.toMatch(/waiting for capacity/i);
  });

  test("a retried turn's worked time excludes the idle gap before Retry", () => {
    reset();
    const at = (seconds: number, value: SessionEvent): SessionEvent => ({
      ...value,
      occurredAt: new Date(1718000000000 + seconds * 1000).toISOString(),
    });
    // The attempt fails at start; the person clicks Retry about a minute later.
    const failedAttempt = () => [
      at(0, event("turn.queued", { turnId: "turn-1" })),
      at(1, event("turn.started", {})),
      at(3, event("turn.failed", { error: "Model provider unavailable" })),
    ];
    const retried = [
      ...failedAttempt(),
      at(73, event("turn.recovery.requested", { reason: "human_retry" })),
      at(74, event("turn.started", {})),
      at(80, event("agent.toolCall.created", { id: "t", name: "exec", arguments: {} })),
      at(90, event("agent.toolCall.output", { id: "t", output: "ok" })),
      at(100, event("agent.message.completed", { text: "Done", phase: "final_answer" })),
      at(101, event("turn.completed", {})),
    ];
    const workOf = (events: SessionEvent[]) => {
      const group = groupTimeline(englishText, buildTimeline(englishText, events), {
        readableTurns: true,
      }).find((entry) => entry.kind === "activity" && entry.work);
      if (!group || group.kind !== "activity" || !group.work) throw new Error("no work row");
      return { ...group, work: group.work };
    };
    const settled = workOf(retried);
    // Seventy seconds between the failure and Retry are not work.
    expect(settled.work.pausedMs).toBe(70_000);
    const status = readableWorkStatus(englishText, settled);
    expect(status.kind).toBe("worked");
    expect(status.durationMs).toBe(
      Date.parse(settled.work.endedAt!) - Date.parse(settled.work.startedAt) - 70_000,
    );
    expect(status.durationMs).toBeLessThan(40_000);

    // While the retried attempt runs, the live clock starts after the gap too.
    reset();
    const running = workOf([
      ...failedAttempt(),
      at(73, event("turn.recovery.requested", { reason: "human_retry" })),
      at(74, event("turn.started", {})),
      at(80, event("agent.toolCall.created", { id: "t", name: "exec", arguments: {} })),
    ]);
    const live = readableWorkStatus(englishText, running);
    expect(live.kind).toBe("working");
    expect(Date.parse(live.since!) - Date.parse(running.work.startedAt)).toBe(70_000);
  });

  test("accepts every typed admission reason with its matching event semantics", () => {
    reset();
    const cases = [
      { reason: "fenced_in_flight", outcome: "admit", borrowedIdleCapacity: false },
      { reason: "pacing_disabled", outcome: "admit", borrowedIdleCapacity: false },
      { reason: "capacity_unknown", outcome: "admit", borrowedIdleCapacity: false },
      { reason: "capacity_available", outcome: "admit", borrowedIdleCapacity: false },
      { reason: "work_conserving_borrow", outcome: "admit", borrowedIdleCapacity: true },
      { reason: "manager_priority", outcome: "pace", borrowedIdleCapacity: false },
      { reason: "standard_starvation_bound", outcome: "admit", borrowedIdleCapacity: false },
      { reason: "capacity_saturated", outcome: "pace", borrowedIdleCapacity: false },
      { reason: "emergency_fuse", outcome: "pace", borrowedIdleCapacity: false },
    ] as const satisfies ReadonlyArray<{
      reason: FleetDecisionItem["admissionReason"];
      outcome: FleetDecisionItem["admissionOutcome"];
      borrowedIdleCapacity: boolean;
    }>;

    for (const admissionCase of cases) {
      const payload = fleetDecisionPayload();
      const isPaced = admissionCase.outcome === "pace";
      payload.comparison = isPaced ? "different_outcome" : "match";
      const replay = payload.replay as { decision: Record<string, unknown> };
      replay.decision = {
        ...replay.decision,
        outcome: isPaced ? "paced" : "selected",
        selectedCandidateKey: isPaced ? null : "c00",
        reason: isPaced ? "admission_paced" : "affinity_best",
        admission: {
          outcome: admissionCase.outcome,
          reason: admissionCase.reason,
          borrowedIdleCapacity: admissionCase.borrowedIdleCapacity,
        },
        borrowedOverlayCapacity: false,
        strandedEligibleCount: 0,
        scores: isPaced ? [] : (replay.decision.scores ?? []),
      };

      const [item] = buildTimeline(englishText, [event("codex.fleet.decision", payload)]);
      expect(item).toMatchObject({
        kind: "fleet-decision",
        shadowOutcome: isPaced ? "paced" : "selected",
        shadowReason: isPaced ? "admission_paced" : "affinity_best",
        admissionOutcome: admissionCase.outcome,
        admissionReason: admissionCase.reason,
        borrowedIdleCapacity: admissionCase.borrowedIdleCapacity,
      });
    }
  });

  test("caps score rows at 32 without reading an extra secret-shaped row", () => {
    reset();
    const payload = fleetDecisionPayload();
    const replay = payload.replay as Record<string, unknown>;
    const input = replay.input as Record<string, unknown>;
    const decision = replay.decision as Record<string, unknown>;
    input.candidates = Array.from({ length: 32 }, (_, index) => ({
      key: `c${index.toString(36).padStart(2, "0")}`,
    }));
    decision.scores = [
      ...Array.from({ length: 32 }, (_, index) => ({
        candidateKey: `c${index.toString(36).padStart(2, "0")}`,
        eligible: true,
        rejectionReason: null,
        total: index,
        confidence: "unknown",
      })),
      {
        candidateKey: "credential-secret@example.test",
        eligible: true,
        rejectionReason: null,
        total: 33,
        confidence: "unknown",
      },
    ];

    const [item] = buildTimeline(englishText, [event("codex.fleet.decision", payload)]);
    expect(item?.kind).toBe("fleet-decision");
    if (item?.kind !== "fleet-decision") throw new Error("expected fleet decision");
    expect(item.scores).toHaveLength(32);
    expect(item.scoreRowsTruncatedCount).toBe(1);
    expect(JSON.stringify(item)).not.toContain("credential-secret@example.test");
  });

  test("drops malformed or identity-shaped fleet events instead of rendering payload strings", () => {
    reset();
    const invalidAlias = fleetDecisionPayload();
    (invalidAlias.actual as Record<string, unknown>).candidateKey =
      "credential-secret@example.test";

    const invalidEnum = fleetDecisionPayload();
    (invalidEnum.replay as { decision: Record<string, unknown> }).decision.reason =
      "operator supplied this arbitrary message";

    const invalidNumber = fleetDecisionPayload();
    const invalidScores = (invalidNumber.replay as { decision: { scores: unknown[] } }).decision
      .scores;
    (invalidScores[0] as Record<string, unknown>).total = Number.POSITIVE_INFINITY;

    const inconsistentReason = fleetDecisionPayload();
    (inconsistentReason.actual as Record<string, unknown>).reason = "all_capped";

    expect(buildTimeline(englishText, [event("codex.fleet.decision", invalidAlias)])).toEqual([]);
    expect(buildTimeline(englishText, [event("codex.fleet.decision", invalidEnum)])).toEqual([]);
    expect(buildTimeline(englishText, [event("codex.fleet.decision", invalidNumber)])).toEqual([]);
    expect(buildTimeline(englishText, [event("codex.fleet.decision", inconsistentReason)])).toEqual(
      [],
    );
  });

  test("projects childCompletion user messages as worker-completion items", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("user.message", {
        text: "Worker finished",
        childCompletion: {
          childSessionId: "22222222-3333-4444-9555-666666666672",
          status: "idle",
          goal: {
            status: "completed",
            text: "Ship the patch",
            evidence: "Tests passed",
            pausedReason: "none",
          },
        },
      }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["worker-completion"]);
    const completion = items[0] as WorkerCompletionItem;
    expect(completion.childSessionId).toBe("22222222-3333-4444-9555-666666666672");
    expect(completion.childStatus).toBe("idle");
    expect(completion.goalStatus).toBe("completed");
    expect(completion.goalText).toBe("Ship the patch");
    expect(completion.evidence).toBe("Tests passed");
    expect(completion.pausedReason).toBe("none");
    expect(completion.text).toBe("Worker finished");
  });

  test("a worker's report and evidence show without web-search citation handles", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("user.message", {
        text: "The permit is required. \uE200cite\uE202turn559410search0\uE201",
        childCompletion: {
          childSessionId: "22222222-3333-4444-9555-666666666672",
          status: "idle",
          goal: {
            status: "completed",
            text: "Check the permit",
            evidence: "Read the rules citeturn1search2",
            pausedReason: "none",
          },
        },
      }),
    ]);
    const completion = items[0] as WorkerCompletionItem;
    expect(completion.text).toBe("The permit is required.");
    expect(completion.evidence).toBe("Read the rules");
  });

  test("leaves malformed childCompletion payloads as plain user messages", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("user.message", {
        text: "Still readable",
        childCompletion: { childSessionId: "22222222-3333-4444-9555-666666666672" },
      }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["user-message"]);
    expect((items[0] as UserMessageItem).text).toBe("Still readable");
  });

  test("leaves invalid childCompletion session ids as plain user messages", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("user.message", {
        text: "Still readable",
        childCompletion: { childSessionId: "not-a-uuid", status: "idle" },
      }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["user-message"]);
    expect((items[0] as UserMessageItem).text).toBe("Still readable");
  });

  test("omits model context from the rendered user message", () => {
    reset();
    const hidden = "Application-only selected record 42";
    const items = buildTimeline(englishText, [
      event("user.message", { text: "Visible request", modelContext: hidden }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "user-message", text: "Visible request" });
    expect(JSON.stringify(items)).not.toContain(hidden);
  });

  test("accumulates streaming deltas into one agent message and finalizes on completed", () => {
    reset();
    const user = event("user.message", { text: "Deploy staging" });
    const deltaA = event("agent.message.delta", { text: "On it — " });
    const deltaB = event("agent.message.delta", { text: "checking the cluster." });
    const done = event("agent.message.completed", { text: "On it — checking the cluster." });
    const items = buildTimeline(englishText, [user, deltaA, deltaB, done]);
    expect(items.map((item) => item.kind)).toEqual(["user-message", "agent-message"]);
    const message = items[1] as AgentMessageItem;
    expect(message.text).toBe("On it — checking the cluster.");
    expect(message.streaming).toBe(false);
    // Footer "finished at" uses the completed event time, not the first delta.
    expect(message.occurredAt).toBe(done.occurredAt);
    expect(message.occurredAt).not.toBe(deltaA.occurredAt);
    expect(message.annotationSource).toEqual({
      kind: "assistant_message",
      eventId: done.id,
      eventType: "agent.message.completed",
      sequence: done.sequence,
      turnId: done.turnId ?? null,
      text: "On it — checking the cluster.",
    });
  });

  test("projects sent annotations and canonical source descriptors", () => {
    reset();
    const sourceEventId = "00000000-0000-4000-8000-000000000402";
    const user = event("user.message", {
      text: "Use the selected source",
      annotations: [
        {
          id: "00000000-0000-4000-8000-000000000401",
          ordinal: 1,
          source: {
            kind: "assistant_message",
            eventId: sourceEventId,
            eventType: "agent.message.completed",
            sequence: 9,
            turnId: "00000000-0000-4000-8000-000000000403",
            startOffset: 0,
            endOffset: 5,
            contextBefore: "",
            contextAfter: "",
          },
          quote: "Exact",
          note: "Preserve this.",
        },
      ],
    });
    const [message] = buildTimeline(englishText, [user]);
    expect(message).toMatchObject({
      kind: "user-message",
      annotations: [{ ordinal: 1, quote: "Exact", note: "Preserve this." }],
      annotationSource: {
        kind: "user_message",
        eventId: user.id,
        eventType: "user.message",
        sequence: user.sequence,
        text: "Use the selected source",
      },
    });
  });

  test("normalizes settled tool output into the server-compatible annotation source", () => {
    reset();
    const created = eventAt(1, "agent.toolCall.created", {
      id: "call-annotation",
      name: "exec_command",
      arguments: { cmd: "printf ok" },
    });
    const output = eventAt(2, "agent.toolCall.output", {
      id: "call-annotation",
      output: "Chunk ID: abc\nProcess exited with code 0\nOutput:\n\u001b[32mok\u001b[0m",
    });
    const [tool] = buildTimeline(englishText, [created, output]);
    expect((tool as ToolCallItem).annotationSource).toEqual({
      kind: "tool_output",
      eventId: output.id,
      eventType: "agent.toolCall.output",
      sequence: output.sequence,
      turnId: output.turnId ?? null,
      text: "ok",
      label: "exec_command",
    });
  });

  test("an unmatched explicit tool output id never completes another running call", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", { id: "call-open", name: "lookup", arguments: {} }),
      event("agent.toolCall.output", { id: "call-missing", output: "wrong result" }),
    ]);
    const [call] = items as ToolCallItem[];

    expect(call).toMatchObject({
      callId: "call-open",
      status: "running",
      output: undefined,
    });
  });

  test("duplicate creation merges only tool rows while output targets the latest matching call", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", { id: "shared", name: "lookup", arguments: { page: 1 } }),
      event("agent.toolCall.created", { id: "shared", name: "session_create", arguments: {} }),
      event("agent.toolCall.created", { id: "shared", name: "lookup", arguments: { page: 2 } }),
      event("agent.toolCall.output", {
        id: "shared",
        output: { sessionId: "11111111-1111-4111-8111-111111111111" },
      }),
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: "tool-call",
      callId: "shared",
      arguments: { page: 2 },
      status: "running",
    });
    expect(items[1]).toMatchObject({
      kind: "worker",
      callId: "shared",
      status: "complete",
      workerSessionId: "11111111-1111-4111-8111-111111111111",
    });
  });

  test("uncorrelated outputs retain reverse-running order after settled and unmatched receipts", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", { id: "first", name: "lookup" }),
      event("agent.toolCall.created", { id: "second", name: "lookup" }),
      event("agent.toolCall.output", { id: "second", output: "second result" }),
      event("agent.toolCall.output", { id: "missing", output: "ignored" }),
      event("agent.toolCall.output", { output: "first result" }),
      event("agent.toolCall.output", { id: "second", output: "updated second result" }),
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ callId: "first", status: "complete", output: "first result" });
    expect(items[1]).toMatchObject({
      callId: "second",
      status: "complete",
      output: "updated second result",
    });
  });

  test("keeps accumulated text when completed text does not extend it", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.message.delta", { text: "Streamed body" }),
      event("agent.message.completed", { text: "different" }),
    ]);
    const message = items[0] as AgentMessageItem;
    expect(message.text).toBe("Streamed body");
    expect(message.streaming).toBe(false);
    expect(message.annotationSource).toBeUndefined();
  });

  test("completed reconciles the same-turn message even after intervening activity", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.message.delta", { text: "Checking the cluster" }),
      event("agent.toolCall.created", {
        id: "call-1",
        name: "exec",
        arguments: { cmd: "kubectl get pods" },
      }),
      event("agent.toolCall.output", { id: "call-1", output: "ok" }),
      event("agent.message.completed", { text: "Checking the cluster now." }),
    ]);
    const messages = items.filter((item) => item.kind === "agent-message");
    expect(messages).toHaveLength(1);
    expect((messages[0] as AgentMessageItem).text).toBe("Checking the cluster now.");
    expect((messages[0] as AgentMessageItem).streaming).toBe(false);
  });

  test("a steering user message does not complete in-flight tool calls", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", { id: "call-1", name: "terraform_apply", arguments: {} }),
      event("user.message", { text: "Hold off on the database changes" }),
    ]);
    expect((items[0] as ToolCallItem).status).toBe("running");
    expect(items[1]?.kind).toBe("user-message");
  });

  test("legacy user messages with no queued turn keep their ledger position", () => {
    reset();
    const items = buildTimeline(englishText, [
      event(
        "agent.toolCall.created",
        { id: "call-1", name: "exec_command", arguments: { cmd: "make build" } },
        { turnId: "turn-a" },
      ),
      event("user.message", { text: "legacy steering" }, { turnId: null }),
      event(
        "agent.toolCall.created",
        { id: "call-2", name: "exec_command", arguments: { cmd: "make test" } },
        { turnId: "turn-a" },
      ),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["tool-call", "user-message", "tool-call"]);
    expect((items[1] as UserMessageItem).text).toBe("legacy steering");
  });

  test("a genesis user message with queued and started events stays first", () => {
    const items = buildTimeline(englishText, [
      eventAt(2, "user.message", { text: "First message" }, { turnId: null }),
      eventAt(
        4,
        "turn.queued",
        { turnId: "turn-a", triggerEventId: "evt-2", source: "user" },
        { turnId: "turn-a" },
      ),
      eventAt(6, "turn.started", { triggerEventId: "evt-2" }, { turnId: "turn-a" }),
      eventAt(9, "agent.message.completed", { text: "First answer." }, { turnId: "turn-a" }),
    ]);
    expect(items.map((item) => item.kind)).toEqual([
      "user-message",
      "startup-phase",
      "agent-message",
    ]);
    expect((items[0] as UserMessageItem).text).toBe("First message");
  });

  test("a queued user message anchors where its turn starts instead of its ledger sequence", () => {
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        eventAt(2, "user.message", { text: "First message" }, { turnId: null }),
        eventAt(
          4,
          "turn.queued",
          { turnId: "turn-a", triggerEventId: "evt-2", source: "user" },
          { turnId: "turn-a" },
        ),
        eventAt(6, "turn.started", { triggerEventId: "evt-2" }, { turnId: "turn-a" }),
        eventAt(
          9,
          "agent.toolCall.created",
          { id: "call-a-1", name: "exec_command", arguments: { cmd: "first step" } },
          { turnId: "turn-a" },
        ),
        eventAt(16, "user.message", { text: "QUEUED-MSG" }, { turnId: null }),
        eventAt(
          17,
          "turn.queued",
          { turnId: "turn-b", triggerEventId: "evt-16", source: "user" },
          { turnId: "turn-b" },
        ),
        eventAt(
          41,
          "agent.toolCall.created",
          { id: "call-a-2", name: "exec_command", arguments: { cmd: "second step" } },
          { turnId: "turn-a" },
        ),
        eventAt(
          57,
          "agent.message.completed",
          { text: "Turn A final answer." },
          { turnId: "turn-a" },
        ),
        eventAt(58, "turn.completed", {}, { turnId: "turn-a" }),
        eventAt(61, "turn.started", { triggerEventId: "evt-16" }, { turnId: "turn-b" }),
        eventAt(
          62,
          "agent.toolCall.created",
          { id: "call-b-1", name: "exec_command", arguments: { cmd: "queued work" } },
          { turnId: "turn-b" },
        ),
        eventAt(
          80,
          "agent.message.completed",
          { text: "Turn B final answer." },
          { turnId: "turn-b" },
        ),
        eventAt(94, "turn.completed", {}, { turnId: "turn-b" }),
      ]),
    );

    expect(
      groups.map((group) =>
        group.kind === "item" ? `${group.kind}:${group.item.kind}` : group.kind,
      ),
    ).toEqual([
      "item:user-message",
      "turn",
      "item:agent-message",
      "item:user-message",
      "turn",
      "item:agent-message",
    ]);
    const turns = turnGroups(groups);
    expect(turns).toHaveLength(2);
    expect(flattenActivityIds(turns[0])).toEqual(["turn-a-queue", "evt-9", "evt-41"]);
    expect(flattenActivityIds(turns[1])).toEqual(["turn-b-queue", "evt-62"]);
    expect(groups[2]?.kind === "item" ? groups[2].item : null).toMatchObject({
      kind: "agent-message",
      text: "Turn A final answer.",
    });
    expect(groups[3]?.kind === "item" ? groups[3].item : null).toMatchObject({
      kind: "user-message",
      text: "QUEUED-MSG",
    });
  });

  test("a prompt queued behind running work does not count the wait as its turn's work", () => {
    // Queued at second 20 while turn-a runs; turn-a is superseded at 200 by a
    // steer and turn-b starts one second later.
    const items = buildTimeline(englishText, [
      eventAt(2, "user.message", { text: "Start" }, { turnId: null }),
      eventAt(
        3,
        "turn.queued",
        { turnId: "turn-a", triggerEventId: "evt-2", routing: "accepted_for_execution" },
        { turnId: "turn-a" },
      ),
      eventAt(4, "turn.started", { triggerEventId: "evt-2" }, { turnId: "turn-a" }),
      eventAt(10, "agent.message.delta", { text: "Working." }, { turnId: "turn-a" }),
      eventAt(20, "user.message", { text: "Queued for later" }, { turnId: null }),
      eventAt(
        21,
        "turn.queued",
        { turnId: "turn-b", triggerEventId: "evt-20", routing: "queued" },
        { turnId: "turn-b" },
      ),
      eventAt(200, "turn.superseded", {}, { turnId: "turn-a" }),
      eventAt(201, "turn.started", { triggerEventId: "evt-20" }, { turnId: "turn-b" }),
      eventAt(203, "turn.superseded", {}, { turnId: "turn-b" }),
    ]);
    const queue = items.find(
      (item): item is StartupPhaseItem =>
        item.kind === "startup-phase" && item.phase === "queue" && item.turnId === "turn-b",
    );
    expect(queue).toMatchObject({
      startedAt: new Date(1718000000000 + 200 * 1000).toISOString(),
      durationMs: 1_000,
    });
  });

  test("queued prompts steered in quick succession leave no empty work rows", () => {
    const events: SessionEvent[] = [
      eventAt(1, "user.message", { text: "Start" }, { turnId: null }),
      eventAt(2, "turn.queued", { turnId: "t0", triggerEventId: "evt-1" }, { turnId: "t0" }),
      eventAt(3, "turn.started", { triggerEventId: "evt-1" }, { turnId: "t0" }),
      eventAt(4, "agent.message.completed", { text: "Working on it." }, { turnId: "t0" }),
    ];
    const queuedAt = [20, 40, 60];
    queuedAt.forEach((second, index) => {
      events.push(
        eventAt(second, "user.message", { text: `Later ${index + 1}` }, { turnId: null }),
      );
      events.push(
        eventAt(
          second + 1,
          "turn.queued",
          { turnId: `t${index + 1}`, triggerEventId: `evt-${second}` },
          { turnId: `t${index + 1}` },
        ),
      );
    });
    // All three are steered within seconds; each new turn hands over to the
    // next Steer at its first model step.
    queuedAt.forEach((_, index) => {
      events.push(
        eventAt(
          150 + index,
          "session.control.steer_requested",
          {
            stopping: false,
            targetTurnId: `t${index + 1}`,
            replacedTurnId: index === 0 ? "t0" : "t1",
            deferredUntilModelStep: true,
          },
          { turnId: index === 0 ? "t0" : "t1" },
        ),
      );
    });
    let second = 200;
    for (let index = 0; index < 3; index += 1) {
      events.push(
        eventAt(
          second,
          "turn.superseded",
          { reason: "steer", atModelStep: true },
          {
            turnId: `t${index}`,
          },
        ),
      );
      events.push(
        eventAt(
          second + 1,
          "turn.started",
          { triggerEventId: `evt-${queuedAt[index]}` },
          {
            turnId: `t${index + 1}`,
          },
        ),
      );
      second += 2;
    }
    events.push(eventAt(second, "agent.message.delta", { text: "On it." }, { turnId: "t3" }));

    const groups = groupTimeline(englishText, buildTimeline(englishText, events), {
      readableTurns: true,
    });
    const workRows = groups.filter(
      (group): group is Extract<TimelineGroup, { kind: "activity" }> =>
        group.kind === "activity" && group.work !== undefined,
    );
    // The first turn did real work before the Steer; the last is still live.
    // The two turns that only started up before handing over show nothing.
    expect(workRows.map((group) => group.id)).toEqual(["work-t0", "work-t3"]);
    expect(
      groups
        .filter((group) => group.kind === "item" && group.item.kind === "user-message")
        .map((group) => (group.kind === "item" ? (group.item as UserMessageItem).text : "")),
    ).toEqual(["Start", "Later 1", "Later 2", "Later 3"]);
  });

  test("a recovered turn keeps its prompt anchored at the first attempt start", () => {
    const items = buildTimeline(englishText, [
      eventAt(2, "user.message", { text: "Recover this work" }, { turnId: null }),
      eventAt(
        4,
        "turn.queued",
        { turnId: "turn-a", triggerEventId: "evt-2", source: "user" },
        { turnId: "turn-a" },
      ),
      eventAt(5, "turn.started", { triggerEventId: "evt-2" }, { turnId: "turn-a" }),
      eventAt(
        8,
        "agent.message.completed",
        { text: "Durable output from the first attempt." },
        { turnId: "turn-a" },
      ),
      eventAt(10, "turn.recovery.requested", { reason: "worker_shutdown" }, { turnId: "turn-a" }),
      eventAt(12, "turn.started", { triggerEventId: "evt-2" }, { turnId: "turn-a" }),
    ]);

    const promptIndex = items.findIndex(
      (item) => item.kind === "user-message" && item.text === "Recover this work",
    );
    const durableOutputIndex = items.findIndex(
      (item) =>
        item.kind === "agent-message" && item.text === "Durable output from the first attempt.",
    );
    expect(promptIndex).toBeGreaterThanOrEqual(0);
    expect(durableOutputIndex).toBeGreaterThan(promptIndex);
    expect(
      items.filter((item) => item.kind === "startup-phase" && item.phase === "queue"),
    ).toHaveLength(1);
  });

  test("a queued user message stays out of the timeline until the queued turn starts", () => {
    const waitingItems = buildTimeline(englishText, [
      eventAt(2, "user.message", { text: "First message" }, { turnId: null }),
      eventAt(
        4,
        "turn.queued",
        { turnId: "turn-a", triggerEventId: "evt-2", source: "user" },
        { turnId: "turn-a" },
      ),
      eventAt(6, "turn.started", { triggerEventId: "evt-2" }, { turnId: "turn-a" }),
      eventAt(9, "agent.message.delta", { text: "Still working." }, { turnId: "turn-a" }),
      eventAt(16, "user.message", { text: "Queued follow-up" }, { turnId: null }),
      eventAt(
        17,
        "turn.queued",
        { turnId: "turn-b", triggerEventId: "evt-16", source: "user" },
        { turnId: "turn-b" },
      ),
    ]);
    expect(
      waitingItems.find((item) => item.kind === "user-message" && item.text === "Queued follow-up"),
    ).toBeUndefined();
    expect(waitingItems.at(-1)).toMatchObject({
      kind: "agent-message",
      text: "Still working.",
    });

    const anchoredItems = buildTimeline(englishText, [
      eventAt(2, "user.message", { text: "First message" }, { turnId: null }),
      eventAt(
        4,
        "turn.queued",
        { turnId: "turn-a", triggerEventId: "evt-2", source: "user" },
        { turnId: "turn-a" },
      ),
      eventAt(6, "turn.started", { triggerEventId: "evt-2" }, { turnId: "turn-a" }),
      eventAt(9, "agent.message.delta", { text: "Still working." }, { turnId: "turn-a" }),
      eventAt(16, "user.message", { text: "Queued follow-up" }, { turnId: null }),
      eventAt(
        17,
        "turn.queued",
        { turnId: "turn-b", triggerEventId: "evt-16", source: "user" },
        { turnId: "turn-b" },
      ),
      eventAt(57, "agent.message.completed", { text: "Turn A done." }, { turnId: "turn-a" }),
      eventAt(58, "turn.completed", {}, { turnId: "turn-a" }),
      eventAt(61, "turn.started", { triggerEventId: "evt-16" }, { turnId: "turn-b" }),
      eventAt(
        62,
        "agent.toolCall.created",
        { id: "call-b-1", name: "exec_command", arguments: { cmd: "follow-up" } },
        { turnId: "turn-b" },
      ),
    ]);
    const followUpIndex = anchoredItems.findIndex(
      (item) => item.kind === "user-message" && item.text === "Queued follow-up",
    );
    const turnBIndex = anchoredItems.findIndex(
      (item) => item.kind === "tool-call" && item.turnId === "turn-b",
    );
    expect(followUpIndex).toBeGreaterThan(-1);
    expect(turnBIndex).toBeGreaterThan(followUpIndex);
  });

  test("an accepted Send stays directly in chat before start and across reconstruction", () => {
    const items = buildTimeline(englishText, [
      eventAt(16, "user.message", { text: "Run this now" }, { turnId: null }),
      eventAt(
        17,
        "turn.queued",
        {
          turnId: "turn-accepted",
          triggerEventId: "evt-16",
          source: "user",
          routing: "accepted_for_execution",
        },
        { turnId: "turn-accepted" },
      ),
    ]);

    expect(items).toEqual([
      expect.objectContaining({
        kind: "user-message",
        id: "evt-16",
        text: "Run this now",
      }),
    ]);
  });

  test("an explicitly queued Send never flashes into chat before its turn event arrives", () => {
    const waiting = eventAt(
      16,
      "user.message",
      { text: "Wait behind current work", routing: "queued_for_execution" },
      { turnId: null },
    );
    expect(buildTimeline(englishText, [waiting])).toEqual([]);

    const started = buildTimeline(englishText, [
      waiting,
      eventAt(
        20,
        "turn.started",
        { triggerEventId: "evt-16" },
        { turnId: "turn-with-partial-history" },
      ),
    ]);
    expect(started[0]).toMatchObject({
      kind: "user-message",
      text: "Wait behind current work",
    });
  });

  test("an accepted Steer stays directly in chat before start and across reconstruction", () => {
    const items = buildTimeline(englishText, [
      eventAt(
        16,
        "user.message",
        { text: "Change direction now", delivery: "steer" },
        { turnId: null },
      ),
      eventAt(
        17,
        "turn.queued",
        { turnId: "turn-steer", triggerEventId: "evt-16", source: "user" },
        { turnId: "turn-steer" },
      ),
    ]);

    expect(items).toEqual([
      expect.objectContaining({
        kind: "user-message",
        id: "evt-16",
        text: "Change direction now",
      }),
    ]);
  });

  test("queue-row Steer moves the existing prompt into chat at the control event", () => {
    const items = buildTimeline(englishText, [
      eventAt(16, "user.message", { text: "Previously queued direction" }, { turnId: null }),
      eventAt(
        17,
        "turn.queued",
        { turnId: "turn-steer", triggerEventId: "evt-16", source: "user" },
        { turnId: "turn-steer" },
      ),
      eventAt(20, "agent.message.completed", { text: "Older active work" }, { turnId: "turn-a" }),
      eventAt(
        25,
        "session.control.steer_requested",
        { targetTurnId: "turn-steer", stopping: true },
        { turnId: "turn-a" },
      ),
    ]);

    const olderWorkIndex = items.findIndex(
      (item) => item.kind === "agent-message" && item.text === "Older active work",
    );
    const steerIndex = items.findIndex(
      (item) => item.kind === "user-message" && item.text === "Previously queued direction",
    );
    expect(olderWorkIndex).toBeGreaterThan(-1);
    expect(steerIndex).toBeGreaterThan(olderWorkIndex);
    expect(
      items.filter(
        (item) => item.kind === "user-message" && item.text === "Previously queued direction",
      ),
    ).toHaveLength(1);
  });

  test("a queued user message cancelled before start is omitted without touching a running turn", () => {
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        eventAt(2, "user.message", { text: "First message" }, { turnId: null }),
        eventAt(
          4,
          "turn.queued",
          { turnId: "turn-a", triggerEventId: "evt-2", source: "user" },
          { turnId: "turn-a" },
        ),
        eventAt(6, "turn.started", { triggerEventId: "evt-2" }, { turnId: "turn-a" }),
        eventAt(
          9,
          "agent.toolCall.created",
          { id: "call-a-1", name: "exec_command", arguments: { cmd: "first step" } },
          { turnId: "turn-a" },
        ),
        eventAt(16, "user.message", { text: "Retracted follow-up" }, { turnId: null }),
        eventAt(
          17,
          "turn.queued",
          { turnId: "turn-b", triggerEventId: "evt-16", source: "user" },
          { turnId: "turn-b" },
        ),
        eventAt(
          18,
          "session.queue.changed",
          { operation: "move", targetTurnId: "turn-b", queueVersion: 2 },
          { turnId: "turn-b" },
        ),
        eventAt(
          19,
          "turn.cancelled",
          { turnId: "turn-b", triggerEventId: "evt-16" },
          { turnId: "turn-b" },
        ),
        eventAt(
          41,
          "agent.toolCall.created",
          { id: "call-a-2", name: "exec_command", arguments: { cmd: "second step" } },
          { turnId: "turn-a" },
        ),
        eventAt(
          57,
          "agent.message.completed",
          { text: "Turn A final answer." },
          { turnId: "turn-a" },
        ),
        eventAt(58, "turn.completed", {}, { turnId: "turn-a" }),
      ]),
    );

    expect(JSON.stringify(groups)).not.toContain("Retracted follow-up");
    expect(JSON.stringify(groups)).not.toContain("Interrupted.");
    expect(
      groups.map((group) =>
        group.kind === "item" ? `${group.kind}:${group.item.kind}` : group.kind,
      ),
    ).toEqual(["item:user-message", "turn", "item:agent-message"]);
    const [turn] = turnGroups(groups);
    expect(turn?.outcome).toBe("complete");
    expect(flattenActivityIds(turn)).toEqual(["turn-a-queue", "evt-9", "evt-41"]);
  });

  for (const operation of ["edit", "delete"] as const) {
    test(`a queued user message withdrawn by ${operation} never resurrects in chat`, () => {
      const items = buildTimeline(englishText, [
        eventAt(16, "user.message", { text: "Waiting prompt" }, { turnId: null }),
        eventAt(
          17,
          "turn.queued",
          { turnId: "turn-waiting", triggerEventId: "evt-16", source: "user" },
          { turnId: "turn-waiting" },
        ),
        eventAt(
          18,
          "session.queue.changed",
          { operation, turnId: "turn-waiting", queueVersion: 2 },
          { turnId: "turn-waiting" },
        ),
      ]);

      expect(items).toEqual([]);
    });
  }

  test("a queued turn without turn.started anchors on the first same-turn activity", () => {
    const items = buildTimeline(englishText, [
      eventAt(2, "user.message", { text: "First message" }, { turnId: null }),
      eventAt(
        4,
        "turn.queued",
        { turnId: "turn-a", triggerEventId: "evt-2", source: "user" },
        { turnId: "turn-a" },
      ),
      eventAt(6, "turn.started", { triggerEventId: "evt-2" }, { turnId: "turn-a" }),
      eventAt(16, "user.message", { text: "Crash-resumed follow-up" }, { turnId: null }),
      eventAt(
        17,
        "turn.queued",
        { turnId: "turn-b", triggerEventId: "evt-16", source: "user" },
        { turnId: "turn-b" },
      ),
      eventAt(
        61,
        "agent.toolCall.created",
        { id: "call-b-1", name: "exec_command", arguments: { cmd: "follow-up" } },
        { turnId: "turn-b" },
      ),
    ]);
    expect(items.map((item) => item.kind)).toEqual([
      "user-message",
      "startup-phase",
      "user-message",
      "tool-call",
    ]);
    expect(items[2]).toMatchObject({ kind: "user-message", text: "Crash-resumed follow-up" });
  });

  test("user messages carry their attached resources and requested tools", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("user.message", {
        text: "Review the repo",
        resources: [
          { kind: "repository", uri: "https://github.com/org/repo.git", ref: "main" },
          { kind: "file", fileId: "file-1" },
          { kind: "file" }, // malformed: dropped
          "garbage",
        ],
        tools: [
          { kind: "mcp", id: "opengeni" },
          { kind: "other", id: "x" },
        ],
      }),
    ]);
    expect(items[0]?.kind).toBe("user-message");
    const message = items[0] as UserMessageItem;
    expect(message.resources).toEqual([
      { kind: "repository", uri: "https://github.com/org/repo.git", ref: "main" },
      { kind: "file", fileId: "file-1" },
    ]);
    expect(message.tools).toEqual([{ kind: "mcp", id: "opengeni" }]);
  });

  test("user messages without payload extras get empty resource and tool lists", () => {
    reset();
    const items = buildTimeline(englishText, [event("user.message", { text: "hi" })]);
    const message = items[0] as UserMessageItem;
    expect(message.resources).toEqual([]);
    expect(message.tools).toEqual([]);
  });

  test("projects answered structured input as a persistent question-and-answer item", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("session.humanInput.requested", {
        request: {
          id: "request-1",
          questions: [
            {
              id: "repository",
              kind: "text",
              label: "Repository",
              prompt: "Which repository?",
              options: [],
            },
            {
              id: "github_access",
              kind: "single_select",
              label: "GitHub access",
              prompt: "How should access be provided?",
              options: [{ id: "connect_workspace", label: "Connect the workspace integration" }],
            },
            {
              id: "regions",
              kind: "multi_select",
              label: "Regions",
              prompt: "Where should this run?",
              options: [{ id: "eu_north", label: "EU North" }],
              allowOther: true,
            },
          ],
        },
      }),
      event("user.humanInputResponse", {
        requestId: "request-1",
        response: {
          outcome: "answered",
          answers: [
            { questionId: "repository", values: ["https://github.com/acme/widget"] },
            { questionId: "github_access", values: ["connect_workspace"] },
            { questionId: "regions", values: ["eu_north"], other: "On-premises" },
          ],
        },
      }),
    ]);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "human-input",
      requestId: "request-1",
      answers: [
        {
          questionId: "repository",
          label: "Repository",
          values: ["https://github.com/acme/widget"],
        },
        {
          questionId: "github_access",
          label: "GitHub access",
          values: ["Connect the workspace integration"],
        },
        { questionId: "regions", label: "Regions", values: ["EU North", "On-premises"] },
      ],
    });
    expect((items[0] as HumanInputItem).answers.flatMap((answer) => answer.values)).not.toContain(
      "connect_workspace",
    );
  });

  test("keeps structured answers visible when the request event is outside the loaded page", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("user.humanInputResponse", {
        requestId: "request-before-window",
        response: {
          outcome: "answered",
          answers: [{ questionId: "release_channel", values: ["canary"] }],
        },
      }),
    ]);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "human-input",
      requestId: "request-before-window",
      answers: [{ questionId: "release_channel", label: "Release Channel", values: ["canary"] }],
    });
  });

  test("marks an answer given by an agent, such as a sub-session's parent", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("user.humanInputResponse", {
        requestId: "request-agent",
        respondedByKind: "agent_attempt",
        response: { outcome: "answered", answers: [{ questionId: "region", values: ["eu"] }] },
      }),
      event("user.humanInputResponse", {
        requestId: "request-human",
        respondedByKind: "human",
        response: { outcome: "answered", answers: [{ questionId: "region", values: ["us"] }] },
      }),
      event("user.humanInputResponse", {
        requestId: "request-legacy",
        response: { outcome: "answered", answers: [{ questionId: "region", values: ["ap"] }] },
      }),
    ]);

    expect(items.map((item) => (item as HumanInputItem).answeredByAgent)).toEqual([
      true,
      false,
      false,
    ]);
  });

  test("folds a question an agent or the system answered into its turn's work details", () => {
    const questions = [
      {
        id: "region",
        kind: "single_select",
        label: "Region",
        prompt: "Where should it run?",
        options: [{ id: "eu", label: "EU North" }],
      },
    ];
    const turn = (turnId: string, respondedByKind: string | undefined, outcome = "answered") => [
      event("turn.started", {}, { turnId }),
      event(
        "agent.toolCall.created",
        {
          id: `ask-${turnId}`,
          name: "request_human_input",
          arguments: { questions },
        },
        { turnId },
      ),
      event(
        "session.humanInput.requested",
        {
          request: {
            id: `request-${turnId}`,
            toolCallId: `ask-${turnId}`,
            questions,
          },
        },
        { turnId },
      ),
      event(
        "user.humanInputResponse",
        {
          requestId: `request-${turnId}`,
          ...(respondedByKind ? { respondedByKind } : {}),
          response:
            outcome === "answered"
              ? { outcome, answers: [{ questionId: "region", values: ["eu"] }] }
              : { outcome },
        },
        { turnId },
      ),
      event("agent.message.completed", { messageId: `m-${turnId}`, text: "Done." }, { turnId }),
      event("turn.completed", {}, { turnId }),
    ];
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        ...turn("by-agent", "agent_attempt"),
        ...turn("by-system", "system", "skipped"),
        ...turn("skipped-by-agent", "agent_attempt", "skipped"),
        ...turn("by-person", "human"),
        ...turn("by-api", "api"),
        ...turn("legacy", undefined),
        ...turn("expired", "system", "expired"),
      ]),
      { readableTurns: true },
    );
    const topLevel = groups.flatMap((group) =>
      group.kind === "item" && group.item.kind === "human-input" ? [group.item.turnId] : [],
    );
    // A system skip is a scheduled run's question nobody answered in time: the
    // person must still see it, like an expired question.
    expect(topLevel).toEqual(["by-system", "by-person", "by-api", "legacy", "expired"]);
    const inWork: Record<string, HumanInputItem> = {};
    for (const group of groups) {
      if (group.kind !== "activity" || !group.work) continue;
      for (const detail of group.work.details) {
        if (detail.kind !== "item" || detail.item.kind !== "human-input") continue;
        // Each question folds into its own turn's work, not a neighbour's.
        expect(group.id).toBe(`work-${detail.item.turnId}`);
        inWork[detail.item.turnId!] = detail.item;
      }
    }
    expect(Object.keys(inWork)).toEqual(["by-agent", "skipped-by-agent"]);
    expect(isAgentWorkHumanInput(inWork["by-agent"]!)).toBe(true);
    const labels = {
      answered: "Answered",
      skipped: "Skipped",
      secretSaved: (secret: { vaultName: string }) => `Saved to ${secret.vaultName}`,
    };
    expect(agentWorkHumanInputSummary(inWork["by-agent"]!, labels)).toBe("Region → EU North");
    expect(agentWorkHumanInputSummary(inWork["skipped-by-agent"]!, labels)).toBe(
      "Region → Skipped",
    );
  });

  test("summarizes several agent answers on one line without secret values", () => {
    const item: HumanInputItem = {
      kind: "human-input",
      id: "h",
      turnId: "t",
      requestId: "r",
      questions: [],
      response: { outcome: "answered", answers: [] },
      answers: [
        {
          questionId: "a",
          label: "Branch",
          prompt: "Which branch?",
          values: ["main", "release"],
        },
        {
          questionId: "b",
          label: "Deploy\n token",
          prompt: "Token?",
          values: [],
          secret: {
            reference: "vault-reference-placeholder",
            username: null,
            vaultName: "Deploy",
            itemName: "token",
            saveTo: "task",
          },
        },
        { questionId: "c", label: "Notes", prompt: "Notes?", values: [] },
      ],
      answeredByAgent: true,
      occurredAt: new Date(0).toISOString(),
    };
    expect(
      agentWorkHumanInputSummary(item, {
        answered: "Answered",
        skipped: "Skipped",
        secretSaved: (secret) => `Saved to ${secret.vaultName}`,
      }),
    ).toBe("Branch → main, release · Deploy token → Saved to Deploy · Notes → Answered");
    expect(isAgentWorkHumanInput({ ...item, answeredByAgent: false })).toBe(false);
    expect(
      isAgentWorkHumanInput({
        ...item,
        response: { outcome: "expired" },
      }),
    ).toBe(false);
  });

  test("projects realtime voice text while retaining expandable execution context", () => {
    reset();
    const context = [
      "<realtime_delegation>",
      "  <input>Check the active task</input>",
      "  <transcript_delta>user: include tests</transcript_delta>",
      "</realtime_delegation>",
    ].join("\n");
    const [message] = buildTimeline(englishText, [
      event("user.message", {
        text: "Check the active task",
        presentation: { kind: "realtime_voice", context },
      }),
    ]) as UserMessageItem[];
    expect(message).toMatchObject({
      kind: "user-message",
      text: "Check the active task",
      presentation: { kind: "realtime_voice", context },
    });
  });

  test("a voice handoff's fixed notice reads in the host's language", () => {
    // The stored text is an English notice, not something the person said.
    reset();
    const context =
      "<realtime_delegation>\n  <transcript_delta>user: sjekk timene</transcript_delta>\n</realtime_delegation>";
    const norwegian = createOpenGeniText({
      locale: "nb",
      messages: {
        "timeline.projection.voiceSessionEnded":
          "Taleøkten er avsluttet. Resten av samtalen ble sendt til agenten.",
      },
    });
    const [message] = buildTimeline(norwegian, [
      event("user.message", {
        text: "Voice session ended. Remaining conversation context was sent to the agent.",
        presentation: { kind: "realtime_voice_handoff", context },
      }),
    ]) as UserMessageItem[];
    expect(message).toMatchObject({
      text: "Taleøkten er avsluttet. Resten av samtalen ble sendt til agenten.",
      annotationSource: {
        text: "Taleøkten er avsluttet. Resten av samtalen ble sendt til agenten.",
      },
      presentation: { kind: "realtime_voice_handoff", context },
    });
  });

  test("a delta after a tool call starts a new message instead of appending", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.message.delta", { text: "First." }),
      event("agent.toolCall.created", { id: "call-1", name: "exec", arguments: { cmd: "ls" } }),
      event("agent.toolCall.output", { id: "call-1", output: "ok" }),
      event("agent.message.delta", { text: "Second." }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["agent-message", "tool-call", "agent-message"]);
    expect((items[0] as AgentMessageItem).streaming).toBe(false);
  });

  test("message identity joins interleaved chunks but preserves distinct replies", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.message.delta", { text: "Checking this calc", messageId: "message-a" }),
      event("agent.toolCall.created", { id: "call-1", name: "read_record", arguments: {} }),
      event("agent.message.delta", { text: "ulation.", messageId: "message-a" }),
      event("agent.toolCall.output", { id: "call-1", output: "ok" }),
      event("agent.message.completed", {
        text: "Checking this calculation.",
        messageId: "message-a",
      }),
      event("agent.message.delta", { text: "Another reply.", messageId: "message-b" }),
    ]);
    expect(items.filter((item) => item.kind === "agent-message").map((item) => item.text)).toEqual([
      "Checking this calculation.",
      "Another reply.",
    ]);
  });

  test("identified completion replaces a draft closed by intervening activity", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.message.delta", {
        text: "Draft calculation.",
        messageId: "message-a",
      }),
      event("agent.toolCall.created", {
        id: "call-1",
        name: "read_record",
        arguments: {},
      }),
      event("agent.toolCall.output", { id: "call-1", output: "ok" }),
      event("agent.message.completed", {
        text: "Corrected calculation.",
        messageId: "message-a",
      }),
      event("agent.message.delta", {
        text: "late draft",
        messageId: "message-a",
      }),
    ]);
    const messages = items.filter((item) => item.kind === "agent-message");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      text: "Corrected calculation.",
      streaming: false,
    });
  });

  test("legacy pending tool creation does not split an unfinished word", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.message.delta", { text: "Checking this calc" }),
      event("agent.toolCall.created", { id: "call-1", name: "read_record", arguments: {} }),
      event("agent.message.delta", { text: "ulation before continuing." }),
      event("agent.toolCall.output", { id: "call-1", output: "ok" }),
    ]);
    expect(items.filter((item) => item.kind === "agent-message").map((item) => item.text)).toEqual([
      "Checking this calculation before continuing.",
    ]);
  });

  test("matches tool outputs to calls by id and marks them complete", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", {
        id: "call-1",
        name: "terraform_plan",
        arguments: { dir: "infra" },
      }),
      event("agent.toolCall.created", {
        id: "call-2",
        name: "read_file",
        arguments: { path: "main.tf" },
      }),
      event("agent.toolCall.output", { id: "call-2", output: "resource {}" }),
    ]);
    const first = items[0] as ToolCallItem;
    const second = items[1] as ToolCallItem;
    expect(first.status).toBe("running");
    expect(second.status).toBe("complete");
    expect(second.output).toBe("resource {}");
  });

  test("projects a bounded tool-output preview with truthful truncation metadata", () => {
    reset();
    const preview = '{"id":"call-1","output":"bounded preview"}';
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "incident-canary-telemetry" },
      }),
      event("agent.toolCall.output", {
        id: "call-1",
        preview,
        truncation: {
          truncated: true,
          surface: "browser_legacy_guard",
          reason: "event_envelope_bytes_exceeded",
          omittedBytes: 83_000,
          fullEvidence: { available: false, reason: "not_retained" },
        },
      }),
    ]);

    expect(items[0]).toMatchObject({
      kind: "tool-call",
      output: preview,
      truncation: {
        truncated: true,
        surface: "browser_legacy_guard",
        reason: "event_envelope_bytes_exceeded",
        omittedBytes: 83_000,
        fullEvidence: { available: false, reason: "not_retained" },
      },
    });
  });

  test("does not synthesize truncation metadata for an ordinary tool output", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "incident-canary-telemetry" },
      }),
      event("agent.toolCall.output", {
        id: "call-1",
        output: '{"id":"call-1","output":"bounded preview"}',
      }),
    ]);

    expect(items[0]).toMatchObject({
      kind: "tool-call",
      output: '{"id":"call-1","output":"bounded preview"}',
      truncation: null,
    });
  });

  test("a completed hosted web-search item settles without a separate output event", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", {
        id: "ws-1",
        name: "web_search_call",
        raw: {
          type: "hosted_tool_call",
          status: "completed",
          providerData: {
            action: { type: "search", query: "OpenAI official website" },
          },
        },
      }),
    ]);

    expect((items[0] as ToolCallItem).status).toBe("complete");
  });

  test("hosted search between stream and completed message keeps event order", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.message.delta", { text: "Answer" }),
      event("agent.toolCall.created", {
        id: "ws-1",
        name: "web_search_call",
        raw: {
          type: "hosted_tool_call",
          status: "completed",
          providerData: { action: { type: "search", query: "source" } },
        },
      }),
      event("agent.message.completed", { text: "Answer with sources." }),
    ]);

    expect(items.map((item) => item.kind)).toEqual(["tool-call", "agent-message"]);
    expect((items[1] as AgentMessageItem).text).toBe("Answer with sources.");
  });

  test("duplicate web_search toolCall.created events merge by call id", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.message.delta", { text: "Search 1/5" }),
      event("agent.toolCall.created", {
        id: "ws-1",
        name: "web_search_call",
        arguments: { type: "search", query: "hexagonal diamond" },
        raw: {
          type: "hosted_tool_call",
          status: "in_progress",
          providerData: { action: { type: "search", query: "hexagonal diamond" } },
        },
      }),
      event("agent.toolCall.created", {
        id: "ws-1",
        name: "web_search_call",
        raw: {
          type: "hosted_tool_call",
          status: "completed",
          providerData: { type: "web_search_call" },
        },
      }),
      event("agent.message.completed", { text: "Search 1/5\nResult from 1" }),
    ]);

    expect(items.map((item) => item.kind)).toEqual(["tool-call", "agent-message"]);
    const search = items[0] as ToolCallItem;
    expect(search.status).toBe("complete");
    expect(
      (search.raw as { providerData?: { action?: { query?: string } } }).providerData?.action
        ?.query,
    ).toBe("hexagonal diamond");
  });

  test("ordinary tools after a completed mid-turn message keep append order", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.message.completed", { text: "I'll check next." }),
      event("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "ls" },
      }),
      event("agent.message.completed", { text: "Done." }),
    ]);

    expect(items.map((item) => item.kind)).toEqual(["agent-message", "tool-call", "agent-message"]);
  });

  test("removes unresolved private citation handles from timeline text", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.message.completed", {
        text: "OpenAI docs. citeturn1search3turn2view0",
      }),
    ]);

    expect((items[0] as AgentMessageItem).text).toBe("OpenAI docs.");
  });

  test.each([
    [
      "a handle with several references",
      "Prices rose. \uE200cite\uE202turn0search3\uE202turn1view0\uE201 They fell later.",
      "Prices rose. They fell later.",
    ],
    ["a file citation", "See the notes \uE200filecite\uE202turn3file0\uE201.", "See the notes."],
    [
      "a handle written as plain text",
      "It ends in March.citeturn0search1turn0news2\nUse v3.",
      "It ends in March.\nUse v3.",
    ],
    ["a plain-text file citation", "Done fileciteturn2file0.", "Done."],
    ["a handle still streaming", "The answer is 42. \uE200cite\uE202turn0sea", "The answer is 42."],
    [
      "a handle that never closed before a paragraph",
      "First. \uE200cite\uE202\uE202\n\nNext paragraph.",
      "First.\n\nNext paragraph.",
    ],
    [
      "a handle that never closed, with a stray closer later",
      "We cite sources. \uE200cite\uE202\uE202\n\nNext paragraph.\uE201",
      "We cite sources.\n\nNext paragraph.",
    ],
    ["stray delimiters from a cut-short handle", "Before \uE202 after\uE201.", "Before  after."],
  ] as const)("hides %s from timeline text", (_label, text, visible) => {
    reset();
    const items = buildTimeline(englishText, [event("agent.message.completed", { text })]);

    expect((items[0] as AgentMessageItem).text).toBe(visible);
  });

  test("streams the paragraph after a handle that never closed, without the handle", () => {
    // Events stored by a release that kept the handles in streamed text.
    reset();
    const deltas = ["First. \uE200ci", "te\uE202\uE202", "\n\nNext", " paragraph."].map((text) =>
      event("agent.message.delta", { text, messageId: "msg-1" }),
    );
    const streaming = buildTimeline(englishText, deltas.slice(0, 3));
    expect((streaming[0] as AgentMessageItem).text).toBe("First.\n\nNext");
    reset();
    const done = buildTimeline(englishText, [
      ...deltas,
      event("agent.message.completed", {
        text: "First. \uE200cite\uE202\uE202\n\nNext paragraph.",
        messageId: "msg-1",
      }),
    ]);
    expect((done[0] as AgentMessageItem).text).toBe("First.\n\nNext paragraph.");
  });

  // Built from escapes so no tool that acts on citation tags rewrites this file.
  const claudeCite = (index: string, inner: string) =>
    `\u003ccite index="${index}">${inner}\u003c/cite>`;

  test("shows Claude citation tags as their quoted text, outside code only", () => {
    reset();
    const text = [
      `Vals describes it as ${claudeCite("23-5", '"a fresh set of 66 tasks"')} (tbench.ai).`,
      "```html",
      claudeCite("1-1", "kept"),
      "```",
      `The board ${claudeCite("15-1", '"added no model since 3 Sep"')}; \`${claudeCite("2-2", "x")}\` too.`,
    ].join("\n");
    const items = buildTimeline(englishText, [
      event("agent.message.completed", { text, phase: "final_answer" }),
    ]);
    expect((items[0] as AgentMessageItem).text).toBe(
      [
        'Vals describes it as "a fresh set of 66 tasks" (tbench.ai).',
        "```html",
        claudeCite("1-1", "kept"),
        "```",
        `The board "added no model since 3 Sep"; \`${claudeCite("2-2", "x")}\` too.`,
      ].join("\n"),
    );
  });

  test("hides a Claude citation tag that is still streaming", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.message.delta", { text: 'Done. \u003ccite index="4-2">"half' }),
    ]);
    expect((items[0] as AgentMessageItem).text).toBe('Done. "half');
  });

  test("shows source links without hosted-search tracking, outside code only", () => {
    reset();
    const text = [
      "The café opens at nine ([example.com](https://example.com/hours?_t_q=cafe+hours&utm_source=openai)).",
      "Watch https://example.com/watch?v=abc&utm_source=openai",
      "`https://example.com/code?utm_source=openai`",
    ].join("\n");
    const items = buildTimeline(englishText, [
      event("agent.message.completed", { text, phase: "final_answer" }),
    ]);
    expect((items[0] as AgentMessageItem).text).toBe(
      [
        "The café opens at nine ([example.com](https://example.com/hours)).",
        "Watch https://example.com/watch?v=abc",
        "`https://example.com/code?utm_source=openai`",
      ].join("\n"),
    );
  });

  test("strips all UTM keys from assistant links without changing the source or other URL parts", () => {
    reset();
    const labelled =
      "[The guide](https://example.com/guide?utm_campaign=launch&lang=en&lang=nb&utm_source=newsletter&q=a%20b+c#steps)";
    const bare = "https://example.com/page?utm_medium=email&utm_medium=other#top";
    const selfLabelled = "https://example.com/article?UTM%5FCONTENT=sidebar&id=7#footnote";
    const code = "`https://example.com/example?utm_term=keep`";
    const text = [labelled, `<${bare}>`, `[${selfLabelled}](${selfLabelled})`, code].join("\n");
    const source = event("agent.message.completed", { text, phase: "final_answer" });
    const userSource = event("user.message", { text: bare });

    const items = buildTimeline(englishText, [source, userSource]);

    expect(items.find((item) => item.kind === "agent-message")?.text).toBe(
      [
        "[The guide](https://example.com/guide?lang=en&lang=nb&q=a%20b+c#steps)",
        "<https://example.com/page#top>",
        "[https://example.com/article?id=7#footnote](https://example.com/article?id=7#footnote)",
        code,
      ].join("\n"),
    );
    expect(source.payload).toMatchObject({ text });
    expect(items.find((item) => item.kind === "user-message")?.text).toBe(bare);
  });

  test("keeps ordinary words that contain cite", () => {
    reset();
    const text = "Please cite turn 3 of the excited recital; citeturn4 stays.";
    const items = buildTimeline(englishText, [event("agent.message.completed", { text })]);

    expect((items[0] as AgentMessageItem).text).toBe(text);
  });

  test("session_create becomes a worker item with prompt and spawned session id from MCP output", () => {
    reset();
    const workerId = "0b3ba745-1111-4222-8333-9c76ad9e0000";
    const receipt = {
      receiptVersion: "mcp-mutation-receipt.v1",
      operation: "session_create",
      resource: { type: "session", id: workerId, state: "queued" },
    };
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", {
        id: "call-1",
        name: "session_create",
        arguments: JSON.stringify({ initialMessage: "Run the drift check on prod" }),
      }),
      event("agent.toolCall.output", {
        id: "call-1",
        output: { content: [{ type: "text", text: JSON.stringify(receipt) }] },
      }),
    ]);
    expect(items).toHaveLength(1);
    const item = items[0] as WorkerItem;
    expect(item.kind).toBe("worker");
    expect(item.action).toBe("spawn");
    expect(item.prompt).toBe("Run the drift check on prod");
    expect(item.status).toBe("complete");
    expect(item.workerSessionId).toBe(workerId);
    expect(item.failure).toBeNull();
  });

  test("a worker started through tool_invoke is the same worker item", () => {
    reset();
    const workerId = "0b3ba745-1111-4222-8333-9c76ad9e0001";
    const receipt = {
      receiptVersion: "mcp-mutation-receipt.v1",
      operation: "session_create",
      resource: { type: "session", id: workerId, state: "queued" },
    };
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", {
        id: "call-1",
        name: "tool_invoke",
        arguments: JSON.stringify({
          name: "opengeni__session_create",
          arguments: { title: "Drift check", initialMessage: "Run the drift check on prod" },
        }),
      }),
      event("agent.toolCall.output", {
        id: "call-1",
        output: { content: [{ type: "text", text: JSON.stringify(receipt) }] },
      }),
    ]);
    expect(items).toHaveLength(1);
    const item = items[0] as WorkerItem;
    expect(item.kind).toBe("worker");
    expect(item.action).toBe("spawn");
    expect(item.title).toBe("Drift check");
    expect(item.prompt).toBe("Run the drift check on prod");
    expect(item.workerSessionId).toBe(workerId);
  });

  test("session_create keeps the manager's title for the spawned agent", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", {
        id: "call-1",
        name: "session_create",
        arguments: JSON.stringify({
          title: "  Release   audit ",
          initialMessage: "Diff the public SDK surface",
        }),
      }),
      event("agent.toolCall.created", {
        id: "call-2",
        name: "session_send_message",
        arguments: { sessionId: "0b3ba745-1111-4222-8333-9c76ad9e0000", text: "Status?" },
      }),
    ]);
    expect((items[0] as WorkerItem).title).toBe("Release audit");
    expect((items[1] as WorkerItem).title).toBeUndefined();
  });

  test("a worker spawn retains a bounded structured failure diagnostic", () => {
    reset();
    const message = `shared placement rejected ${"🧪".repeat(600)}`;
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", {
        id: "call-1",
        name: "session_create",
        arguments: JSON.stringify({ initialMessage: "Run the drift check on prod" }),
      }),
      event("agent.toolCall.output", {
        id: "call-1",
        output: {
          isError: true,
          structuredContent: {
            error: { code: "session_create_rejected", message },
          },
          content: [{ type: "text", text: "legacy fallback text" }],
        },
      }),
    ]);
    const item = items[0] as WorkerItem;
    expect(item.kind).toBe("worker");
    expect(item.status).toBe("failed");
    expect(item.failure?.code).toBe("session_create_rejected");
    expect(item.failure?.message).toStartWith("shared placement rejected");
    expect(item.failure?.message).not.toContain("�");
    expect(new TextEncoder().encode(item.failure?.message ?? "").byteLength).toBeLessThanOrEqual(
      1_024,
    );
  });

  test("a worker message retains structured failure from MCP text JSON", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", {
        id: "call-1",
        name: "session_send_message",
        arguments: JSON.stringify({
          sessionId: "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d",
          message: "go",
        }),
      }),
      event("agent.toolCall.output", {
        id: "call-1",
        output: {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: {
                  code: "session_send_message_conflict",
                  message: "The target session no longer accepts this update.",
                },
              }),
            },
          ],
        },
      }),
    ]);
    const item = items[0] as WorkerItem;
    expect(item.status).toBe("failed");
    expect(item.failure).toEqual({
      code: "session_send_message_conflict",
      message: "The target session no longer accepts this update.",
    });
  });

  // The earlier name stays in older sessions' history and renders the same way.
  for (const name of ["opengeni__session_queue_message", "session_send_message"]) {
    test(`${name} becomes a worker message item targeting the session in the arguments`, () => {
      reset();
      const items = buildTimeline(englishText, [
        event("agent.toolCall.created", {
          id: "call-1",
          name,
          arguments: { sessionId: "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d", text: "Status?" },
        }),
      ]);
      const item = items[0] as WorkerItem;
      expect(item.kind).toBe("worker");
      expect(item.action).toBe("message");
      expect(item.workerSessionId).toBe("7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d");
      expect(item.prompt).toBe("Status?");
    });
  }

  test("groups sandbox operations by name and appends command output deltas", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("sandbox.operation.started", { name: "exec", command: "terraform apply" }),
      event("sandbox.command.output.delta", { text: "Applying…\n" }),
      event("sandbox.command.output.delta", { text: "Done." }),
      event("sandbox.operation.completed", { name: "exec" }),
    ]);
    expect(items).toHaveLength(1);
    const sandbox = items[0] as SandboxItem;
    expect(sandbox.command).toBe("terraform apply");
    expect(sandbox.output).toBe("Applying…\nDone.");
    expect(sandbox.status).toBe("complete");
  });

  test("preserves whether sandbox establishment created, restored, or reattached the box", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("sandbox.operation.started", { name: "sandbox.provision" }),
      event("sandbox.operation.completed", { name: "sandbox.provision", origin: "resumed" }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "startup-phase",
      phase: "sandbox",
      outcome: "resumed",
      status: "complete",
      durationMs: 1_000,
    });
  });

  test("shows an expected sandbox lifecycle transition as superseded rather than failed", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("sandbox.operation.started", {
        name: "sandbox.provision",
        provisionId: "11111111-1111-4111-8111-111111111111",
      }),
      event("sandbox.operation.failed", {
        name: "sandbox.provision",
        provisionId: "11111111-1111-4111-8111-111111111111",
        expectedTransition: true,
        failureCategory: "lease_superseded",
        failureStage: "lease_admission",
        failureCode: "lease_superseded",
      }),
    ]);
    expect(items).toHaveLength(1);
    expect((items[0] as SandboxItem).status).toBe("cancelled");
  });

  test("preserves the rotation wait reason in sandbox startup", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("sandbox.operation.started", { name: "sandbox.provision" }),
      event("sandbox.operation.failed", {
        name: "sandbox.provision",
        expectedTransition: true,
        failureCode: "rotation_in_progress",
      }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "startup-phase",
      status: "cancelled",
      blockedReason: "rotation_in_progress",
    });
  });

  test("expected rotation waits through preparation and becomes successful after recovery", () => {
    reset();
    const first = {
      turnId: "c70c65ea-2798-4a76-888c-c99e71f98f96",
      turnAttemptId: "5732e7a3-67de-45d8-ace5-5ddbb49914f4",
    };
    const recovered = {
      turnId: first.turnId,
      turnAttemptId: "8d927168-de88-4c42-8269-243aa02c279f",
    };
    const waiting = [
      event("turn.startup.phase.started", { phase: "model_preparation" }, first),
      event("sandbox.operation.started", { name: "sandbox.provision" }, first),
      event(
        "sandbox.operation.failed",
        {
          name: "sandbox.provision",
          retryable: true,
          failureCode: "rotation_in_progress",
          failureStage: "lifecycle_wait",
          failureCategory: "drain_capture_wait",
          expectedTransition: true,
        },
        first,
      ),
      // Older preparation receipts omit the sandbox lifecycle diagnostic.
      event("turn.startup.phase.failed", { phase: "model_preparation", durationMs: 3_000 }, first),
    ];
    const diagnostics = JSON.stringify(waiting);
    expect(buildTimeline(englishText, waiting)).toEqual([
      expect.objectContaining({
        phase: "model_preparation",
        status: "cancelled",
        blockedReason: "rotation_in_progress",
        durationMs: 3_000,
      }),
      expect.objectContaining({
        phase: "sandbox",
        status: "cancelled",
        blockedReason: "rotation_in_progress",
      }),
    ]);
    expect(
      buildTimeline(
        englishText,
        waiting.map(({ turnAttemptId: _attemptId, ...receipt }) => receipt),
      )[0],
    ).toMatchObject({ status: "cancelled", blockedReason: "rotation_in_progress" });
    const phases = buildTimeline(englishText, [
      ...waiting,
      event("turn.recovery.requested", { reason: "sandbox_deadline_rotation" }, first),
      event("turn.started", {}, recovered),
      event("turn.startup.phase.started", { phase: "model_preparation" }, recovered),
      event("sandbox.operation.started", { name: "sandbox.provision" }, recovered),
      event(
        "sandbox.operation.completed",
        { name: "sandbox.provision", origin: "resumed" },
        recovered,
      ),
      event(
        "turn.startup.phase.completed",
        { phase: "model_preparation", durationMs: 500 },
        recovered,
      ),
      event("agent.model.request", { phase: "started" }, recovered),
      event("agent.model.request", { phase: "first_byte", durationMs: 125 }, recovered),
      event("turn.completed", { output: "Ready." }, recovered),
    ]).filter((item): item is StartupPhaseItem => item.kind === "startup-phase");
    expect(phases).toHaveLength(3);
    expect(phases.every((phase) => phase.status === "complete")).toBe(true);
    expect(phases.every((phase) => phase.blockedReason === undefined)).toBe(true);
    expect(JSON.stringify(waiting)).toBe(diagnostics);
  });

  test("explicit lifecycle preparation diagnostics work without the sandbox event page", () => {
    for (const failureCode of [
      "rotation_in_progress",
      "capture_in_progress",
      "provider_recovery_in_progress",
    ]) {
      reset();
      expect(
        buildTimeline(englishText, [
          event("turn.startup.phase.failed", {
            phase: "model_preparation",
            durationMs: 750,
            retryable: true,
            failureCode,
            failureStage: "lifecycle_wait",
            failureCategory: "drain_capture_wait",
            expectedTransition: true,
          }),
        ]),
      ).toEqual([
        expect.objectContaining({
          phase: "model_preparation",
          status: "cancelled",
          blockedReason: failureCode,
          durationMs: 750,
        }),
      ]);
    }
  });

  test("rotation waits cannot hide real preparation or provider failures", () => {
    const first = {
      turnId: "8957c2bb-8219-4d38-8d48-867a2e6f38f3",
      turnAttemptId: "205fa41a-8631-4f8a-86d3-471c5b9b1c15",
    };
    const failures: Array<{
      turnId: string;
      turnAttemptId: string | null;
      expectedTransition?: boolean;
    }> = [
      { ...first, turnId: "a82e371e-4dc7-463d-8145-17ed492a8d28" },
      { ...first, turnAttemptId: "a979e120-b829-4b05-81d0-e3edcb9f14a3" },
      { ...first, turnAttemptId: null },
      { ...first, expectedTransition: false },
    ];
    for (const failure of failures) {
      reset();
      const phases = buildTimeline(englishText, [
        event(
          "sandbox.operation.failed",
          {
            name: "sandbox.provision",
            expectedTransition: true,
            failureCode: "rotation_in_progress",
            failureStage: "lifecycle_wait",
            failureCategory: "drain_capture_wait",
          },
          first,
        ),
        event("turn.startup.phase.started", { phase: "model_preparation" }, failure),
        event(
          "turn.startup.phase.failed",
          {
            phase: "model_preparation",
            ...(failure.expectedTransition === false ? { expectedTransition: false } : {}),
          },
          failure,
        ),
        event("agent.model.request", { phase: "started" }, failure),
        event("agent.model.request", { phase: "failed", durationMs: 250 }, failure),
      ]).filter((item): item is StartupPhaseItem => item.kind === "startup-phase");
      expect(phases.find((phase) => phase.phase === "model_preparation")).toMatchObject({
        status: "failed",
        blockedReason: undefined,
      });
      expect(phases.find((phase) => phase.phase === "provider_first_byte")).toMatchObject({
        status: "failed",
        blockedReason: undefined,
      });
    }

    reset();
    const phases = buildTimeline(englishText, [
      event("sandbox.operation.failed", {
        name: "sandbox.provision",
        expectedTransition: true,
        failureCode: "rotation_in_progress",
      }),
      event("turn.recovery.requested", { reason: "sandbox_deadline_rotation" }),
      event("turn.startup.phase.failed", { phase: "model_preparation" }),
    ]).filter((item): item is StartupPhaseItem => item.kind === "startup-phase");
    expect(phases.find((phase) => phase.phase === "model_preparation")?.status).toBe("failed");
  });

  test("keeps every context compaction visible with its before and after size", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("session.context.compacted", {
        estimatedTokensBefore: 288_000,
        estimatedTokensAfter: 23_091,
        trigger: "auto",
      }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "context-compaction",
      phase: "compacted",
      trigger: "auto",
      estimatedTokensBefore: 288_000,
      estimatedTokensAfter: 23_091,
    });
  });

  test("settles a started compaction landmark into the finish event", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("session.context.compaction.started", {
        trigger: "auto",
        estimatedTokensBefore: 288_000,
      }),
      event("session.context.compacted", {
        trigger: "auto",
        estimatedTokensBefore: 288_000,
        estimatedTokensAfter: 23_091,
        implementation: "responses_compaction_v2",
      }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "context-compaction",
      phase: "compacted",
      estimatedTokensAfter: 23_091,
      implementation: "responses_compaction_v2",
    });
  });

  test("projects operator requested as a live started landmark until finish", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("session.context.compaction.requested", { trigger: "operator" }),
    ]);
    expect(items).toEqual([
      expect.objectContaining({
        kind: "context-compaction",
        phase: "started",
        trigger: "operator",
      }),
    ]);
  });

  test("renders standalone compaction as maintenance, not an extra chat turn", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("session.context.compacted", {
        estimatedTokensBefore: 288_000,
        estimatedTokensAfter: 23_091,
      }),
      event("turn.completed", {
        maintenance: "context_compaction",
        result: "compacted",
      }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "context-compaction", phase: "compacted" });
    expect(items.some((item) => item.kind === "turn-end")).toBe(false);
  });

  test("keeps mid-turn compaction outside the folded turn body", () => {
    reset();
    const turn = { turnId: "turn-compact" };
    const events = [
      event("turn.started", {}, turn),
      event(
        "agent.toolCall.created",
        { id: "c1", name: "exec_command", arguments: { cmd: "before" } },
        turn,
      ),
      event("agent.toolCall.output", { id: "c1", output: "ok" }, turn),
      event("session.context.compaction.started", { trigger: "auto" }, turn),
      event(
        "session.context.compacted",
        { trigger: "auto", estimatedTokensBefore: 100_000, estimatedTokensAfter: 40_000 },
        turn,
      ),
      event(
        "agent.toolCall.created",
        { id: "c2", name: "exec_command", arguments: { cmd: "after" } },
        turn,
      ),
      event("agent.toolCall.output", { id: "c2", output: "ok" }, turn),
      event("turn.completed", {}, turn),
    ];
    const items = buildTimeline(englishText, events);
    const groups = groupTimeline(englishText, items);
    expect(items.some((item) => item.kind === "context-compaction")).toBe(true);
    const topLevelCompaction = groups.find(
      (group) => group.kind === "item" && group.item.kind === "context-compaction",
    );
    expect(topLevelCompaction).toBeDefined();
    for (const group of groups) {
      if (group.kind !== "turn") continue;
      expect(
        group.groups.some(
          (child) => child.kind === "item" && child.item.kind === "context-compaction",
        ),
      ).toBe(false);
    }
  });

  test("shows why an operator compaction request was skipped", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("session.context.compaction.skipped", { reason: "replacement_not_smaller" }),
      event("turn.completed", {
        maintenance: "context_compaction",
        result: "replacement_not_smaller",
      }),
    ]);
    expect(items).toEqual([
      expect.objectContaining({
        kind: "context-compaction",
        phase: "skipped",
        skipReason: "replacement_not_smaller",
      }),
    ]);
  });

  test("explains a checkpoint that cannot fit the selected model", () => {
    expect(compactionSkipSubtitle(englishText, "replacement_exceeds_model_budget")).toContain(
      "Chat history is unchanged",
    );
  });

  test("settles an interrupted compaction as a retryable non-failure", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("session.context.compaction.started", {
        trigger: "proactive",
        implementation: "responses_compaction_v2",
      }),
      event("session.context.compaction.skipped", { reason: "interrupted" }),
    ]);
    expect(items).toEqual([
      expect.objectContaining({
        kind: "context-compaction",
        phase: "skipped",
        trigger: "proactive",
        skipReason: "interrupted",
        providerRejection: null,
      }),
    ]);
    const projected = items[0];
    if (projected?.kind !== "context-compaction") throw new Error("expected a compaction item");
    expect(compactionSkipTitle(englishText, projected.skipReason)).toBe("Compaction interrupted");
    expect(compactionSkipSubtitle(englishText, projected.skipReason)).toBe(
      "It will retry if still needed. Chat history is unchanged.",
    );
    expect(compactionFailureDetails(englishText, projected)).toBeNull();
    expect(compactionSkipTitle(englishText, "summarization_failed")).toBe(
      "Couldn’t compact conversation history",
    );
  });

  test("settles an idle checkpoint dropped for capacity as postponed, not failed", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("session.context.compaction.requested", { trigger: "proactive" }),
      event("session.context.compaction.skipped", {
        reason: "capacity_unavailable",
        trigger: "proactive",
      }),
    ]);
    expect(items).toEqual([
      expect.objectContaining({
        kind: "context-compaction",
        phase: "skipped",
        trigger: "proactive",
        skipReason: "capacity_unavailable",
      }),
    ]);
    const projected = items[0];
    if (projected?.kind !== "context-compaction") throw new Error("expected a compaction item");
    expect(compactionSkipTitle(englishText, projected.skipReason)).toBe("Compaction postponed");
    expect(compactionSkipSubtitle(englishText, projected.skipReason)).toBe(
      "No subscription capacity right now. It runs with your next message if still needed.",
    );
    expect(compactionFailureDetails(englishText, projected)).toBeNull();
  });

  test("shows a terminal compaction-summary failure without claiming history changed", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("session.context.compaction.skipped", { reason: "summarization_failed" }),
    ]);
    expect(items).toEqual([
      expect.objectContaining({
        kind: "context-compaction",
        phase: "skipped",
        skipReason: "summarization_failed",
        providerRejection: null,
      }),
    ]);
  });

  test("carries a definitive provider rejection on the compaction failure landmark", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("session.context.compaction.skipped", {
        reason: "summarization_failed",
        providerRejection: {
          httpStatus: 400,
          type: "invalid_request_error",
          code: null,
          param: "input[12].encrypted_content",
          requestId: "e63ad2c3-fab4-44e4-b458-3f5008f3c18f",
          message: "must never be projected",
        },
      }),
    ]);
    expect(items).toEqual([
      expect.objectContaining({
        kind: "context-compaction",
        phase: "skipped",
        skipReason: "summarization_failed",
        providerRejection: {
          httpStatus: 400,
          type: "invalid_request_error",
          code: null,
          param: "input[12].encrypted_content",
          requestId: "e63ad2c3-fab4-44e4-b458-3f5008f3c18f",
        },
      }),
    ]);
    expect(JSON.stringify(items)).not.toContain("must never be projected");
    const projected = items[0];
    if (projected?.kind !== "context-compaction") throw new Error("expected a compaction item");
    expect(
      compactionSkipSubtitle(englishText, "summarization_failed", projected.providerRejection),
    ).toBe("Chat history is unchanged. If your next message fails too, start a new session.");
    // Identifiers move behind Details instead of the subtitle.
    expect(compactionFailureDetails(englishText, projected)).toEqual({
      note: "The provider rejects this request the same way until the conversation changes.",
      facts: [
        { label: "Response", value: "HTTP 400 · invalid_request_error" },
        { label: "Parameter", value: "input[12].encrypted_content" },
        { label: "Request ID", value: "e63ad2c3-fab4-44e4-b458-3f5008f3c18f" },
      ],
    });
    expect(compactionSkipSubtitle(englishText, "summarization_failed", null)).toBe(
      "Request it again to retry. Chat history is unchanged.",
    );
    for (const trigger of ["operator", "overflow"] as const) {
      expect(compactionSkipSubtitle(englishText, "summarization_failed", null, trigger)).toBe(
        "Request it again to retry. Chat history is unchanged.",
      );
    }
    // Nobody requested an automatic compaction, so it is not offered again.
    for (const trigger of ["proactive", "auto"] as const) {
      expect(compactionSkipSubtitle(englishText, "summarization_failed", null, trigger)).toBe(
        "Chat history is unchanged.",
      );
    }
    // A failed idle checkpoint: the skipped event has no trigger of its own and
    // keeps the one its request opened the landmark with.
    reset();
    const checkpoint = buildTimeline(englishText, [
      event("session.context.compaction.requested", { trigger: "proactive" }, { turnId: null }),
      event("turn.started", {}, { turnId: "turn-c" }),
      event(
        "session.context.compaction.skipped",
        { reason: "summarization_failed" },
        { turnId: "turn-c" },
      ),
      event(
        "turn.failed",
        { error: "compaction summarization failed", code: "context_compaction_failed" },
        { turnId: "turn-c" },
      ),
    ]);
    const landmarks = checkpoint.filter((item) => item.kind === "context-compaction");
    expect(landmarks).toHaveLength(1);
    const landmark = landmarks[0]!;
    if (landmark.kind !== "context-compaction") throw new Error("expected a compaction item");
    expect(landmark).toMatchObject({ phase: "skipped", trigger: "proactive" });
    expect(compactionSkipSubtitle(englishText, landmark.skipReason, null, landmark.trigger)).toBe(
      "Chat history is unchanged.",
    );
    reset();
    expect(
      compactionFailureDetails(englishText, { ...projected, providerRejection: null }),
    ).toBeNull();
    // Any other failure shows the turn's recorded text instead.
    expect(
      compactionFailureDetails(englishText, {
        ...projected,
        providerRejection: null,
        failureDetail: "compaction summarization failed: timeout",
      }),
    ).toEqual({
      note: null,
      facts: [{ label: "Error", value: "compaction summarization failed: timeout" }],
    });
    // A malformed record without a numeric status is not a rejection.
    const malformed = buildTimeline(englishText, [
      event("session.context.compaction.skipped", {
        reason: "summarization_failed",
        providerRejection: { httpStatus: "400", param: "input[0]" },
      }),
    ]);
    expect(malformed[0]).toMatchObject({ providerRejection: null });
  });

  test("a checkpoint that trimmed history names it and keeps the provider's reason behind Details", () => {
    reset();
    const providerRejection = {
      httpStatus: 400,
      type: "invalid_request_error",
      code: "invalid_request_error",
      param: null,
      requestId: "req_trimmed",
    };
    const items = buildTimeline(englishText, [
      event("session.context.compaction.started", { trigger: "auto" }, { turnId: "turn-t" }),
      event(
        "session.context.compacted",
        {
          trigger: "auto",
          implementation: "deterministic_trim",
          estimatedTokensBefore: 900_000,
          estimatedTokensAfter: 12_000,
          fallback: {
            reason: "provider_rejected",
            providerRejection,
            providerMessage: "max_tokens is too large",
          },
        },
        { turnId: "turn-t" },
      ),
    ]);
    const landmarks = items.filter((item) => item.kind === "context-compaction");
    expect(landmarks).toHaveLength(1);
    const landmark = landmarks[0]!;
    if (landmark.kind !== "context-compaction") throw new Error("expected a compaction item");
    expect(landmark).toMatchObject({
      phase: "compacted",
      implementation: "deterministic_trim",
      providerRejection: { ...providerRejection, code: "invalid_request_error" },
      providerMessage: "max_tokens is too large",
    });
    expect(isTrimmedCompaction(landmark)).toBe(true);
    expect(COMPACTION_TRIMMED_TITLE(englishText)).toBe("Older messages trimmed");
    expect(COMPACTION_TRIMMED_SUBTITLE(englishText)).toBe(
      "The model couldn’t summarize them. Chat history above is unchanged.",
    );
    // The trim already recovered, so the repeat warning is not shown.
    expect(compactionFailureDetails(englishText, landmark)).toEqual({
      note: null,
      facts: [
        { label: "Response", value: "HTTP 400 · invalid_request_error" },
        { label: "Request ID", value: "req_trimmed" },
        { label: "Provider message", value: "max_tokens is too large" },
      ],
    });
    // Without a rejection, the provider's message alone; without either, no Details.
    expect(compactionFailureDetails(englishText, { ...landmark, providerRejection: null })).toEqual(
      { note: null, facts: [{ label: "Provider message", value: "max_tokens is too large" }] },
    );
    const { providerMessage: _message, ...withoutMessage } = landmark;
    expect(
      compactionFailureDetails(englishText, { ...withoutMessage, providerRejection: null }),
    ).toBeNull();
    // An ordinary checkpoint is not a trimmed one.
    expect(isTrimmedCompaction({ phase: "compacted", implementation: null })).toBe(false);
  });

  test("a compaction failure landmark lists the provider's message after its identifiers", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("session.context.compaction.skipped", {
        reason: "summarization_failed",
        providerRejection: {
          httpStatus: 422,
          type: null,
          code: null,
          param: null,
          requestId: null,
        },
        providerMessage: "Unprocessable request",
      }),
    ]);
    const landmark = items[0];
    if (landmark?.kind !== "context-compaction") throw new Error("expected a compaction item");
    expect(landmark.providerMessage).toBe("Unprocessable request");
    expect(compactionFailureDetails(englishText, landmark)).toEqual({
      note: "The provider rejects this request the same way until the conversation changes.",
      facts: [
        { label: "Response", value: "HTTP 422" },
        { label: "Provider message", value: "Unprocessable request" },
      ],
    });
  });

  test("names a compaction turn failure and keeps the recorded text as detail", () => {
    const recorded =
      "compaction summarization failed: 400 Missing required parameter: 'input[116].status'.";
    expect(presentTurnFailureText(englishText, recorded)).toEqual({
      summary: "Couldn’t compact conversation history",
      detail: recorded,
      compaction: true,
    });
    // Copy written for people passes through as-is.
    expect(presentTurnFailureText(englishText, "Model request rejected")).toEqual({
      summary: "Model request rejected",
    });
    // A diagnostic names the given outcome and keeps its text as detail.
    expect(
      presentTurnFailureText(
        englishText,
        "connect ECONNREFUSED 10.0.0.1:443",
        "Sandbox didn’t start",
      ),
    ).toEqual({ summary: "Sandbox didn’t start", detail: "connect ECONNREFUSED 10.0.0.1:443" });
    expect(presentTurnFailureText(englishText, "  ")).toBeNull();
    expect(presentTurnFailureText(englishText, undefined)).toBeNull();
  });

  test("a sandbox that didn't start names that outcome and keeps operator text behind Details", () => {
    reset();
    const operatorText =
      "This compute sandbox's agent is too old: it does not support releasing command output (capabilities.op_release). Rebuild the sandbox image.";
    const events = [
      event("turn.started", {}),
      event("turn.startup.phase.started", { phase: "model_preparation" }),
      event("sandbox.operation.started", { name: "sandbox.provision" }),
      event("sandbox.operation.failed", {
        name: "sandbox.provision",
        error: operatorText,
        failureCategory: "unknown",
        failureCode: "unknown",
        durationMs: 1_000,
      }),
      // The lazy start failed inside model preparation, which fails after it.
      event("turn.startup.phase.failed", { phase: "model_preparation", error: operatorText }),
      event("turn.failed", { error: operatorText }),
    ];
    const stored = JSON.stringify(events);
    const items = buildTimeline(englishText, events);
    expect(items.find((item) => item.kind === "turn-end")).toMatchObject({
      outcome: "failed",
      failureText: "Sandbox didn’t start",
      failureDetail: operatorText,
    });
    expect(
      items.find((item) => item.kind === "startup-phase" && item.phase === "sandbox"),
    ).toMatchObject({ status: "failed", detail: operatorText });
    // The turn had visible startup activity: no separate notice repeats it.
    expect(items.some((item) => item.kind === "notice")).toBe(false);
    expect(JSON.stringify(events)).toBe(stored);
  });

  test("copy written for people stays the failure headline; diagnostic codes do not", () => {
    reset();
    const authored = buildTimeline(englishText, [
      event("sandbox.operation.started", { name: "sandbox.provision" }),
      event("sandbox.operation.failed", { name: "sandbox.provision", error: "quota" }),
      event("turn.failed", {
        code: "mcp_server_unavailable",
        error: "The GitHub connection is unavailable. Reconnect it and try again.",
      }),
    ]);
    expect(authored.find((item) => item.kind === "turn-end")).toEqual(
      expect.objectContaining({
        failureText: "The GitHub connection is unavailable. Reconnect it and try again.",
      }),
    );
    expect(authored.find((item) => item.kind === "turn-end")).not.toHaveProperty("failureDetail");
    reset();
    const recorded = "Responses stream ended without a terminal event (response.in_progress).";
    const diagnostic = buildTimeline(englishText, [
      event("turn.failed", { code: "invalid_sse_terminal", error: recorded }),
    ]);
    expect(diagnostic.find((item) => item.kind === "turn-end")).toMatchObject({
      failureText: "The turn stopped unexpectedly",
      failureDetail: recorded,
    });
    expect(diagnostic.find((item) => item.kind === "notice")).toMatchObject({
      text: "The turn stopped unexpectedly",
      details: { label: "Details", value: recorded },
    });
  });

  test("a retried attempt is not named by the previous attempt's failed sandbox start", () => {
    reset();
    const first = { turnAttemptId: "attempt-1" };
    const second = { turnAttemptId: "attempt-2" };
    const items = buildTimeline(englishText, [
      event("turn.started", {}, first),
      event("sandbox.operation.started", { name: "sandbox.provision" }, first),
      event("sandbox.operation.failed", { name: "sandbox.provision", error: "boom" }, first),
      event("turn.failed", { error: "boom" }, first),
      event("turn.started", {}, second),
      event("turn.failed", { error: "worker lost its lease" }, second),
    ]);
    const ends = items.filter((item): item is TurnEndItem => item.kind === "turn-end");
    expect(ends.map(({ failureText, failureDetail }) => ({ failureText, failureDetail }))).toEqual([
      { failureText: "Sandbox didn’t start", failureDetail: "boom" },
      { failureText: "The turn stopped unexpectedly", failureDetail: "worker lost its lease" },
    ]);
  });

  test("a capacity-recovery failure reads in the host's language in the timeline", () => {
    reset();
    const stored =
      "Automatic capacity recovery stopped after 10 resumptions returned immediately to unavailable capacity. Use Retry or send Continue after checking subscription capacity.";
    const norwegian = createOpenGeniText({
      locale: "nb",
      messages: { "lib.format.capacityRecoveryExhausted": "Abonnementet er tomt for kapasitet." },
    });
    const items = buildTimeline(norwegian, [
      event("turn.failed", {
        error: stored,
        code: "codex_capacity_recovery_exhausted",
        recovery: "user_message",
        recoveryExhausted: true,
        retryable: false,
      }),
    ]);
    const rendered = JSON.stringify(items);
    expect(rendered).toContain("Abonnementet er tomt for kapasitet.");
    expect(rendered).not.toContain("Automatic capacity recovery stopped");
  });

  test("a compaction turn failure is shown once, on its own landmark", () => {
    reset();
    const recorded = "compaction summarization failed: 400 Missing required parameter.";
    const failed = { error: recorded, code: "context_compaction_failed" };
    // Its own landmark names the failure and receives the recorded text.
    const withLandmark = buildTimeline(englishText, [
      event("session.context.compaction.skipped", { reason: "summarization_failed" }),
      event("turn.failed", failed),
    ]);
    expect(withLandmark.filter((item) => item.kind === "notice")).toEqual([]);
    expect(withLandmark.find((item) => item.kind === "context-compaction")).toMatchObject({
      phase: "skipped",
      failureDetail: recorded,
    });
    // Another turn's landmark is not this failure.
    reset();
    const otherTurn = buildTimeline(englishText, [
      event(
        "session.context.compaction.skipped",
        { reason: "summarization_failed" },
        { turnId: "turn-0" },
      ),
      event("turn.failed", failed),
    ]);
    expect(otherTurn.find((item) => item.kind === "context-compaction")).not.toHaveProperty(
      "failureDetail",
    );
    expect(otherTurn.find((item) => item.kind === "notice")).toMatchObject({
      id: "evt-2",
      text: "Couldn’t compact conversation history",
    });
    // Without one, the notice is short and keeps the recorded text as details.
    reset();
    const alone = buildTimeline(englishText, [event("turn.failed", failed)]);
    expect(alone.find((item) => item.kind === "notice")).toMatchObject({
      tone: "failed",
      text: "Couldn’t compact conversation history",
      details: { label: "Details", value: recorded },
    });
    // Retry reopens the turn: an earlier attempt's landmark never owns a newer
    // failure, which keeps its own notice.
    reset();
    const newer = "compaction summarization failed: 500 upstream";
    const retried = buildTimeline(englishText, [
      event("session.context.compaction.skipped", { reason: "summarization_failed" }),
      event("turn.failed", failed),
      event("turn.recovery.requested", { reason: "human_retry" }),
      event("turn.failed", { ...failed, error: newer }),
    ]);
    expect(retried.find((item) => item.kind === "context-compaction")).toMatchObject({
      failureDetail: recorded,
    });
    expect(retried.filter((item) => item.kind === "notice")).toMatchObject([
      { id: "evt-4", details: { label: "Details", value: newer } },
    ]);
  });

  test("hides same-turn recovery control evidence from the user timeline", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("turn.recovery.requested", { reason: "worker_shutdown" }),
    ]);
    expect(items).toEqual([]);
  });

  test("hides workspace recovery control evidence from the user timeline", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("turn.recovery.requested", { reason: "workspace_pause" }),
    ]);
    expect(items).toEqual([]);
  });

  test("hides all rejected attempt evidence from the user timeline", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("turn.event.rejected_late", {
        rejectedType: "agent.toolCall.output",
        rejectedPayload: { id: "call-1", output: "finished too late" },
        reason: "attempt_changed",
      }),
      event("turn.event.rejected_late", {
        rejectedType: "agent.model.usage",
        rejectedPayload: { inputTokens: 10, outputTokens: 5 },
        reason: "session_paused",
      }),
    ]);
    expect(items).toEqual([]);
  });

  test("hides rejected workspace revision bookkeeping from the user timeline", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("turn.event.rejected_late", {
        rejectedType: "workspace.revision.captured",
        rejectedPayload: { revision: 3 },
        reason: "active_turn_changed",
      }),
      event("turn.event.rejected_late", {
        rejectedType: "workspace.revision.degraded",
        rejectedPayload: { revision: 4 },
        reason: "active_turn_changed",
      }),
    ]);
    expect(items).toEqual([]);
  });

  test("hides rejected late reasoning fragments from the user timeline", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("turn.event.rejected_late", {
        rejectedType: "agent.reasoning.delta",
        rejectedPayload: { text: "**internal discarded fragment**" },
        reason: "workspace_paused",
      }),
    ]);
    expect(items).toEqual([]);
  });

  test("repository preparation keeps its exact durable duration", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("sandbox.operation.started", { name: "repository-clone" }),
      event("sandbox.operation.completed", { name: "repository-clone" }),
    ]);
    expect(items).toEqual([
      expect.objectContaining({
        kind: "startup-phase",
        phase: "repository",
        status: "complete",
        durationMs: 1_000,
      }),
    ]);
  });

  test("failed repository-clone operations still surface loudly", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("sandbox.operation.started", { name: "repository-clone" }),
      event("sandbox.operation.failed", {
        name: "repository-clone",
        error: "authentication failed",
      }),
    ]);
    const phase = items.find((item): item is StartupPhaseItem => item.kind === "startup-phase");
    expect(phase).toMatchObject({ phase: "repository", status: "failed", durationMs: 1_000 });
  });

  test("a skipped optional repository report adds no transcript row", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("sandbox.operation.completed", {
        name: "optional-repository-access",
        repositoryCount: 2,
        skippedOptionalRepositories: ["repos/github.com/example-org/removed"],
      }),
    ]);
    expect(items).toEqual([]);
  });

  test("file materialization is a distinct settled startup span", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("sandbox.operation.started", {
        name: "file-resource-download",
        fileId: "f1",
        path: "files/photo.png",
      }),
      event("sandbox.operation.completed", {
        name: "file-resource-download",
        fileId: "f1",
        path: "files/photo.png",
      }),
    ]);
    expect(items).toEqual([
      expect.objectContaining({
        kind: "startup-phase",
        phase: "files",
        status: "complete",
        durationMs: 1_000,
      }),
    ]);
  });

  test("failed file-resource-download operations still surface loudly", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("sandbox.operation.started", { name: "file-resource-download", fileId: "f1" }),
      event("sandbox.operation.failed", {
        name: "file-resource-download",
        fileId: "f1",
        error: "signed URL expired",
      }),
    ]);
    const phase = items.find((item): item is StartupPhaseItem => item.kind === "startup-phase");
    expect(phase).toMatchObject({ phase: "files", status: "failed", durationMs: 1_000 });
  });

  test("reconstructs queue through provider first byte without conflating startup phases", () => {
    reset();
    const turn = { turnId: "turn-startup" };
    const events = [
      event("turn.queued", { turnId: "turn-startup", triggerEventId: "prompt-1" }, turn),
      event("turn.started", { triggerEventId: "prompt-1" }, turn),
      event("sandbox.operation.started", { name: "sandbox.provision" }, turn),
      event("sandbox.operation.completed", { name: "sandbox.provision", origin: "created" }, turn),
      event("rig.setup.started", {}, turn),
      event("rig.setup.completed", {}, turn),
      event("sandbox.operation.started", { name: "repository-clone" }, turn),
      event("sandbox.operation.completed", { name: "repository-clone" }, turn),
      event("sandbox.operation.started", { name: "file-resource-download" }, turn),
      event("sandbox.operation.completed", { name: "file-resource-download" }, turn),
      event("turn.startup.phase.started", { phase: "tools" }, turn),
      event("turn.startup.phase.completed", { phase: "tools", durationMs: 350 }, turn),
      event("turn.startup.phase.started", { phase: "history" }, turn),
      event("turn.startup.phase.completed", { phase: "history", durationMs: 2_400 }, turn),
      event("turn.startup.phase.started", { phase: "model_preparation" }, turn),
      event("turn.startup.phase.completed", { phase: "model_preparation", durationMs: 420 }, turn),
      event("agent.model.request", { phase: "started" }, turn),
      event("agent.model.request", { phase: "first_byte", durationMs: 1_250 }, turn),
    ];
    const phases = buildTimeline(englishText, events).filter(
      (item): item is StartupPhaseItem => item.kind === "startup-phase",
    );

    expect(phases.map((phase) => phase.phase)).toEqual([
      "queue",
      "sandbox",
      "rig",
      "repository",
      "files",
      "tools",
      "history",
      "model_preparation",
      "provider_first_byte",
    ]);
    expect(phases.every((phase) => phase.status === "complete")).toBe(true);
    expect(phases.find((phase) => phase.phase === "tools")?.durationMs).toBe(350);
    expect(phases.find((phase) => phase.phase === "history")?.durationMs).toBe(2_400);
    expect(phases.find((phase) => phase.phase === "provider_first_byte")?.durationMs).toBe(1_250);
  });

  test("post-provision completion-only intervals preserve overlap and failure after replay", () => {
    reset();
    const names: StartupPhaseItem["phase"][] = [
      "credential_resolution",
      "credential_mint",
      "credential_materialization",
      "client_publication",
      "client_readiness",
      "credential_seed",
      "credential_hooks",
      "artifact_runtime",
    ];
    const completedAt = "2026-01-01T00:00:05.000Z";
    const events = names.map((phase, index) => ({
      ...event(
        index === 4 ? "turn.startup.phase.failed" : "turn.startup.phase.completed",
        { phase, durationMs: 2000 },
        { turnId: "startup" },
      ),
      occurredAt: completedAt,
    }));
    const phases = buildTimeline(englishText, JSON.parse(JSON.stringify(events))).filter(
      (item): item is StartupPhaseItem => item.kind === "startup-phase",
    );
    expect(phases.map((phase) => phase.phase)).toEqual(names);
    expect(
      phases.every(
        (phase) => phase.startedAt === "2026-01-01T00:00:03.000Z" && phase.durationMs === 2000,
      ),
    ).toBe(true);
    expect(phases[4]!.status).toBe("failed");
  });

  test("recovery replaces an abandoned startup attempt without leaving a stale duplicate", () => {
    reset();
    const turnId = "turn-recovered-tools";
    const firstAttemptId = "11111111-1111-4111-8111-111111111111";
    const recoveredAttemptId = "22222222-2222-4222-8222-222222222222";
    const firstStarted = event(
      "turn.startup.phase.started",
      { phase: "tools" },
      { turnId, turnAttemptId: firstAttemptId },
    );
    const recoveryRequested = event(
      "turn.recovery.requested",
      { reason: "worker_shutdown" },
      { turnId, turnAttemptId: firstAttemptId },
    );
    const recoveredTurnStarted = event(
      "turn.started",
      { triggerEventId: "prompt-recovery" },
      { turnId, turnAttemptId: recoveredAttemptId },
    );
    const recoveredStarted = event(
      "turn.startup.phase.started",
      { phase: "tools" },
      { turnId, turnAttemptId: recoveredAttemptId },
    );
    const recoveredCompleted = event(
      "turn.startup.phase.completed",
      { phase: "tools", durationMs: 650 },
      { turnId, turnAttemptId: recoveredAttemptId },
    );

    const phases = buildTimeline(englishText, [
      firstStarted,
      recoveryRequested,
      recoveredTurnStarted,
      recoveredStarted,
      recoveredCompleted,
    ]).filter(
      (item): item is StartupPhaseItem => item.kind === "startup-phase" && item.phase === "tools",
    );

    expect(phases).toHaveLength(1);
    expect(phases[0]).toMatchObject({
      id: recoveredStarted.id,
      status: "complete",
      startedAt: recoveredStarted.occurredAt,
      completedAt: recoveredCompleted.occurredAt,
      durationMs: 650,
    });
  });

  test("a successful recovered provider attempt replaces the earlier failed wait", () => {
    reset();
    const turnId = "turn-recovered-provider";
    const firstAttemptId = "33333333-3333-4333-8333-333333333333";
    const recoveredAttemptId = "44444444-4444-4444-8444-444444444444";
    const firstStarted = event(
      "agent.model.request",
      { phase: "started", attemptId: firstAttemptId },
      { turnId, turnAttemptId: firstAttemptId },
    );
    const firstFailed = event(
      "agent.model.request",
      { phase: "failed", attemptId: firstAttemptId, durationMs: 900 },
      { turnId, turnAttemptId: firstAttemptId },
    );
    const recoveryRequested = event(
      "turn.recovery.requested",
      { reason: "provider_recovery" },
      { turnId, turnAttemptId: firstAttemptId },
    );
    const recoveredStarted = event(
      "agent.model.request",
      { phase: "started", attemptId: recoveredAttemptId },
      { turnId, turnAttemptId: recoveredAttemptId },
    );
    const recoveredFirstByte = event(
      "agent.model.request",
      { phase: "first_byte", attemptId: recoveredAttemptId, durationMs: 425 },
      { turnId, turnAttemptId: recoveredAttemptId },
    );

    const phases = buildTimeline(englishText, [
      firstStarted,
      firstFailed,
      recoveryRequested,
      recoveredStarted,
      recoveredFirstByte,
    ]).filter(
      (item): item is StartupPhaseItem =>
        item.kind === "startup-phase" && item.phase === "provider_first_byte",
    );

    expect(phases).toHaveLength(1);
    expect(phases[0]).toMatchObject({
      id: recoveredStarted.id,
      status: "complete",
      startedAt: recoveredStarted.occurredAt,
      completedAt: recoveredFirstByte.occurredAt,
      durationMs: 425,
    });
  });

  test("recovery preserves a provider first byte already completed by the logical turn", () => {
    reset();
    const turnId = "turn-provider-already-started";
    const firstAttemptId = "55555555-5555-4555-8555-555555555555";
    const recoveredAttemptId = "66666666-6666-4666-8666-666666666666";
    const firstStarted = event(
      "agent.model.request",
      { phase: "started", attemptId: firstAttemptId },
      { turnId, turnAttemptId: firstAttemptId },
    );
    const firstByte = event(
      "agent.model.request",
      { phase: "first_byte", attemptId: firstAttemptId, durationMs: 300 },
      { turnId, turnAttemptId: firstAttemptId },
    );
    const recoveryRequested = event(
      "turn.recovery.requested",
      { reason: "worker_shutdown" },
      { turnId, turnAttemptId: firstAttemptId },
    );
    const recoveredStarted = event(
      "agent.model.request",
      { phase: "started", attemptId: recoveredAttemptId },
      { turnId, turnAttemptId: recoveredAttemptId },
    );
    const recoveredFirstByte = event(
      "agent.model.request",
      { phase: "first_byte", attemptId: recoveredAttemptId, durationMs: 700 },
      { turnId, turnAttemptId: recoveredAttemptId },
    );

    const phases = buildTimeline(englishText, [
      firstStarted,
      firstByte,
      recoveryRequested,
      recoveredStarted,
      recoveredFirstByte,
    ]).filter(
      (item): item is StartupPhaseItem =>
        item.kind === "startup-phase" && item.phase === "provider_first_byte",
    );

    expect(phases).toHaveLength(1);
    expect(phases[0]).toMatchObject({
      id: firstStarted.id,
      status: "complete",
      startedAt: firstStarted.occurredAt,
      completedAt: firstByte.occurredAt,
      durationMs: 300,
    });
  });

  test("a lazy chat-only path never claims that a sandbox was started", () => {
    reset();
    const turn = { turnId: "turn-chat-only" };
    const phases = buildTimeline(englishText, [
      event("turn.queued", { turnId: "turn-chat-only", triggerEventId: "prompt-chat" }, turn),
      event("turn.started", { triggerEventId: "prompt-chat" }, turn),
      event("turn.startup.phase.started", { phase: "tools" }, turn),
      event("turn.startup.phase.completed", { phase: "tools" }, turn),
      event("turn.startup.phase.started", { phase: "model_preparation" }, turn),
      event("turn.startup.phase.completed", { phase: "model_preparation" }, turn),
      event("agent.model.request", { phase: "started" }, turn),
      event("agent.model.request", { phase: "first_event" }, turn),
    ]).filter((item): item is StartupPhaseItem => item.kind === "startup-phase");

    expect(phases.map((phase) => phase.phase)).toEqual([
      "queue",
      "tools",
      "model_preparation",
      "provider_first_byte",
    ]);
    expect(phases.some((phase) => phase.phase === "sandbox")).toBe(false);
  });

  test("a first-tool lazy provision starts a later sandbox span without relabeling model wait", () => {
    reset();
    const turn = { turnId: "turn-first-tool" };
    const phases = buildTimeline(englishText, [
      event("turn.queued", { turnId: "turn-first-tool", triggerEventId: "prompt-tool" }, turn),
      event("turn.started", { triggerEventId: "prompt-tool" }, turn),
      event("turn.startup.phase.started", { phase: "model_preparation" }, turn),
      event("turn.startup.phase.completed", { phase: "model_preparation" }, turn),
      event("agent.model.request", { phase: "started" }, turn),
      event("agent.model.request", { phase: "first_byte" }, turn),
      event("sandbox.operation.started", { name: "sandbox.provision" }, turn),
      event("sandbox.operation.completed", { name: "sandbox.provision", origin: "created" }, turn),
      event("rig.setup.started", {}, turn),
      event("rig.setup.completed", {}, turn),
    ]).filter((item): item is StartupPhaseItem => item.kind === "startup-phase");

    expect(phases.map((phase) => phase.phase)).toEqual([
      "queue",
      "model_preparation",
      "provider_first_byte",
      "sandbox",
      "rig",
    ]);
    expect(phases.find((phase) => phase.phase === "sandbox")?.outcome).toBe("created");
  });

  test("a setup step keeps the name of the Sandbox Environment it sets up", () => {
    reset();
    const turn = { turnId: "turn-named-setup" };
    const setup = { rigId: "rig-1", versionId: "version-1", rigName: " cloudgeni " };
    const running = buildTimeline(englishText, [event("rig.setup.started", setup, turn)]).find(
      (item): item is StartupPhaseItem => item.kind === "startup-phase",
    );
    expect(running).toMatchObject({ phase: "rig", status: "running", subject: "cloudgeni" });

    const settled = buildTimeline(englishText, [
      event("rig.setup.started", setup, turn),
      event("rig.setup.completed", setup, turn),
    ]).find((item): item is StartupPhaseItem => item.kind === "startup-phase");
    expect(settled).toMatchObject({ phase: "rig", status: "complete", subject: "cloudgeni" });

    const unnamed = buildTimeline(englishText, [event("rig.setup.started", {}, turn)]).find(
      (item): item is StartupPhaseItem => item.kind === "startup-phase",
    );
    expect(unnamed?.subject).toBeUndefined();

    // A later attempt replaces the failed one's row, name included.
    const retried = buildTimeline(englishText, [
      event("rig.setup.started", { ...setup, attemptId: "attempt-1" }, turn),
      event("rig.setup.failed", { ...setup, attemptId: "attempt-1" }, turn),
      event("rig.setup.started", { attemptId: "attempt-2" }, turn),
    ]).filter((item): item is StartupPhaseItem => item.kind === "startup-phase");
    expect(retried).toHaveLength(1);
    expect(retried[0]).toMatchObject({ phase: "rig", status: "running" });
    expect(retried[0]?.subject).toBeUndefined();
  });

  test("warm reuse and setup failure retain their distinct outcomes", () => {
    reset();
    const warmTurn = { turnId: "turn-warm" };
    const failedTurn = { turnId: "turn-startup-failed" };
    const phases = buildTimeline(englishText, [
      event("sandbox.operation.started", { name: "sandbox.provision" }, warmTurn),
      event(
        "sandbox.operation.completed",
        { name: "sandbox.provision", origin: "resumed" },
        warmTurn,
      ),
      event("rig.setup.skipped", { durationMs: 0 }, warmTurn),
      event("turn.startup.phase.started", { phase: "tools" }, failedTurn),
      event(
        "turn.startup.phase.failed",
        { phase: "tools", durationMs: 275, error: "required MCP unavailable" },
        failedTurn,
      ),
    ]).filter((item): item is StartupPhaseItem => item.kind === "startup-phase");

    expect(phases).toEqual([
      expect.objectContaining({ phase: "sandbox", status: "complete", outcome: "resumed" }),
      expect.objectContaining({ phase: "rig", status: "complete", outcome: "skipped" }),
      expect.objectContaining({ phase: "tools", status: "failed", durationMs: 275 }),
    ]);
  });

  test("sandbox durability lifecycle events are ignored by the projection", () => {
    // sandbox.box.* / sandbox.env.drift are observability spine events —
    // tolerant reader: they must never render or disturb the timeline.
    reset();
    const items = buildTimeline(englishText, [
      event("sandbox.box.created", { hydrated: "archive" }),
      event("sandbox.box.lost", { sandboxId: "sb-x" }),
      event("sandbox.box.terminated", { actor: "reaper", persisted: true }),
      event("sandbox.box.snapshot", { trigger: "turn-end" }),
      event("sandbox.env.drift", { added: ["A"], removed: [], changed: [] }),
    ]);
    expect(items).toHaveLength(0);
  });

  test("named output deltas route to their own operation among concurrent ones", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("sandbox.operation.started", { name: "build", command: "docker build ." }),
      event("sandbox.operation.started", { name: "test", command: "bun test" }),
      event("sandbox.command.output.delta", { name: "build", text: "Step 1/4\n" }),
      event("sandbox.command.output.delta", { name: "test", text: "3 pass\n" }),
    ]);
    const build = items.find(
      (item): item is SandboxItem => item.kind === "sandbox" && item.name === "build",
    );
    const test_ = items.find(
      (item): item is SandboxItem => item.kind === "sandbox" && item.name === "test",
    );
    expect(build?.output).toBe("Step 1/4\n");
    expect(test_?.output).toBe("3 pass\n");
  });

  test("failed sandbox operations carry the error message", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("sandbox.operation.started", { name: "exec", command: "kubectl apply" }),
      event("sandbox.operation.failed", { name: "exec", error: "connection refused" }),
    ]);
    const sandbox = items[0] as SandboxItem;
    expect(sandbox.status).toBe("failed");
    expect(sandbox.output).toContain("connection refused");
  });

  test("only attention statuses project dividers; repeats collapse; failure/interrupt notices surface", () => {
    reset();
    const items = buildTimeline(englishText, [
      // Machinery telemetry — the header pill owns these; no timeline rows.
      event("session.status.changed", { status: "queued" }),
      event("session.status.changed", { status: "running" }),
      event("session.status.changed", { status: "idle" }),
      // Attention statuses earn a divider, collapsed on repeat.
      event("session.status.changed", { status: "requires_action" }),
      event("session.status.changed", { status: "requires_action" }),
      event("turn.started", { triggerEventId: "evt-start" }),
      event("turn.failed", { code: "provider_unavailable", error: "model provider unavailable" }),
      event("turn.cancelled", {}),
    ]);
    expect(items.map((item) => item.kind)).toEqual([
      "session-status",
      "turn-end",
      "notice",
      "turn-end",
      "notice",
    ]);
    expect(items[0]).toMatchObject({ kind: "session-status", status: "requires_action" });
    expect(items[1]).toMatchObject({
      outcome: "failed",
      failureText: "model provider unavailable",
    });
    expect(items[2]).toMatchObject({ tone: "failed", text: "model provider unavailable" });
    expect(items[3]).toMatchObject({ outcome: "cancelled", failureText: null });
    expect(items[4]).toMatchObject({ tone: "cancelled" });
  });

  test("turn.completed finalizes the turn's streaming and running items", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", { id: "call-1", name: "exec", arguments: {} }),
      event("agent.message.delta", { text: "Wrapping up." }),
      event("turn.completed", {}),
    ]);
    expect((items[0] as ToolCallItem).status).toBe("complete");
    expect((items[1] as AgentMessageItem).streaming).toBe(false);
  });

  test("turn lifecycle events emit turn-end items with their outcome metadata", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("turn.completed", {}, { turnId: "turn-complete" }),
      event(
        "turn.failed",
        { code: "provider_unavailable", error: "model provider unavailable" },
        { turnId: "turn-failed" },
      ),
      event("turn.started", { triggerEventId: "evt-cancelled" }, { turnId: "turn-cancelled" }),
      event("turn.cancelled", {}, { turnId: "turn-cancelled" }),
    ]);
    const turnEnds = items.filter((item): item is TurnEndItem => item.kind === "turn-end");
    expect(
      turnEnds.map(({ turnId, outcome, failureText }) => ({ turnId, outcome, failureText })),
    ).toEqual([
      { turnId: "turn-complete", outcome: "complete", failureText: null },
      { turnId: "turn-failed", outcome: "failed", failureText: "model provider unavailable" },
      { turnId: "turn-cancelled", outcome: "cancelled", failureText: null },
    ]);
  });

  test("failed turns with activity fold the failure into turn-end instead of emitting a duplicate notice", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "make build" },
      }),
      event("turn.failed", { error: "model provider unavailable" }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["tool-call", "turn-end"]);
    // Unclassified text is a diagnostic: the chip names the outcome and keeps
    // the recorded text as its detail.
    expect(items[1]).toMatchObject({
      outcome: "failed",
      failureText: "The turn stopped unexpectedly",
      failureDetail: "model provider unavailable",
    });
  });

  test("failed turns without activity keep the failure notice", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("turn.failed", { error: "model provider unavailable" }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["turn-end", "notice"]);
    expect(items[1]).toMatchObject({
      tone: "failed",
      text: "The turn stopped unexpectedly",
      details: { label: "Details", value: "model provider unavailable" },
    });
  });

  test("cancelled turns with activity fold interruption into turn-end instead of emitting a duplicate notice", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "make test" },
      }),
      event("turn.cancelled", {}),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["tool-call", "turn-end"]);
    expect(items[1]).toMatchObject({ outcome: "cancelled", failureText: null });
  });

  test("cancelled turns without activity keep the interruption notice", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("turn.started", { triggerEventId: "evt-start" }),
      event("turn.cancelled", {}),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["turn-end", "notice"]);
    expect(items[1]).toMatchObject({ tone: "cancelled", text: "Interrupted." });
  });

  test("null-turn failures use activity since the last turn boundary for notice suppression", () => {
    reset();
    const withActivity = buildTimeline(englishText, [
      event(
        "agent.toolCall.created",
        { id: "call-1", name: "exec_command", arguments: { cmd: "make build" } },
        { turnId: null },
      ),
      event("turn.failed", { error: "boom" }, { turnId: null }),
    ]);
    expect(withActivity.map((item) => item.kind)).toEqual(["tool-call", "turn-end"]);

    reset();
    const afterUserBoundary = buildTimeline(englishText, [
      event(
        "agent.toolCall.created",
        { id: "call-1", name: "exec_command", arguments: { cmd: "make build" } },
        { turnId: null },
      ),
      event("user.message", { text: "new turn" }),
      event("turn.failed", { error: "boom" }, { turnId: null }),
    ]);
    expect(afterUserBoundary.map((item) => item.kind)).toEqual([
      "tool-call",
      "user-message",
      "turn-end",
      "notice",
    ]);
  });

  // Chip doctrine: the TURN failed — items caught mid-flight did not. Red is
  // spent once (the turn-level outcome); interrupted items read as calm
  // "cancelled"/interrupted, never as their own failure.
  test("turn.failed marks in-flight tool calls as interrupted (not failed, not complete)", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "make build" },
      }),
      event("turn.failed", { error: "model provider unavailable" }),
    ]);
    expect((items[0] as ToolCallItem).status).toBe("cancelled");
  });

  test("turn.cancelled marks in-flight tool calls as cancelled (not failed, not complete)", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", {
        id: "call-1",
        name: "exec_command",
        arguments: { cmd: "make test" },
      }),
      event("turn.cancelled", {}),
    ]);
    expect((items[0] as ToolCallItem).status).toBe("cancelled");
  });

  test("turn.failed marks in-flight sandbox operations as interrupted", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("sandbox.operation.started", { name: "exec", command: "terraform apply" }),
      event("turn.failed", { error: "storage error" }),
    ]);
    expect((items[0] as SandboxItem).status).toBe("cancelled");
  });

  test("turn.cancelled marks in-flight sandbox operations as cancelled (not failed)", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("sandbox.operation.started", { name: "exec", command: "kubectl logs -f" }),
      event("turn.cancelled", {}),
    ]);
    expect((items[0] as SandboxItem).status).toBe("cancelled");
  });

  test("turn.cancelled marks in-flight worker items as cancelled (not failed)", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", {
        id: "call-1",
        name: "session_create",
        arguments: JSON.stringify({ initialMessage: "go" }),
      }),
      event("turn.cancelled", {}),
    ]);
    expect((items[0] as WorkerItem).status).toBe("cancelled");
  });

  test("goal events become goal markers with text", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("goal.set", { goal: { text: "Keep staging green" } }),
    ]);
    expect(items[0]).toMatchObject({ kind: "goal", action: "set", text: "Keep staging green" });
  });

  test("agent goal tool stays in the activity cluster; landmark is suppressed", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.toolCall.created", {
          id: "call-mem",
          name: "opengeni__memory_search",
          arguments: { query: "tokens" },
        }),
        event("agent.toolCall.output", { id: "call-mem", output: "ok" }),
        event("agent.toolCall.created", {
          id: "call-goal",
          name: "opengeni__goal_set",
          arguments: { text: "Explain the MCP token flow" },
        }),
        event("agent.toolCall.output", { id: "call-goal", output: "ok" }),
        event("goal.set", {
          goalId: "goal-1",
          text: "Explain the MCP token flow",
          actor: "agent",
          version: 1,
        }),
        event("agent.toolCall.created", {
          id: "call-box",
          name: "opengeni__sandboxes_list",
          arguments: {},
        }),
        event("agent.toolCall.output", { id: "call-box", output: "[]" }),
      ]),
    );
    expect(groups.filter((group) => group.kind === "item")).toHaveLength(0);
    const activities = collectActivityGroups(groups);
    expect(activities).toHaveLength(1);
    expect(activities[0]!.items.map((item) => item.kind)).toEqual([
      "tool-call",
      "tool-call",
      "tool-call",
    ]);
    expect(
      activities[0]!.items
        .filter((item): item is ToolCallItem => item.kind === "tool-call")
        .map((item) => item.name),
    ).toEqual(["opengeni__memory_search", "opengeni__goal_set", "opengeni__sandboxes_list"]);
  });

  test("non-agent goal.set still renders a landmark (API / create-session)", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("goal.set", {
        goalId: "goal-1",
        text: "Keep staging green",
        actor: "api",
        version: 1,
      }),
    ]);
    expect(items[0]).toMatchObject({ kind: "goal", action: "set", text: "Keep staging green" });
  });

  test("system goal.paused still renders a landmark", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("goal.paused", {
        goalId: "goal-1",
        actor: "system",
        reason: "no_progress",
      }),
    ]);
    expect(items[0]).toMatchObject({ kind: "goal", action: "paused" });
  });

  test("agent session.wait.started is suppressed beside the wait tool", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.toolCall.created", {
          id: "call-wait",
          name: "opengeni__wait_for_input",
          arguments: { reason: "two children still running", timeoutSeconds: 900 },
        }),
        event("agent.toolCall.output", { id: "call-wait", output: "ok" }),
        event("session.wait.started", {
          waitTurnId: "turn-1",
          deadlineAt: "2026-09-03T23:15:00.000Z",
          reason: "two children still running",
          actor: "agent",
        }),
      ]),
    );
    expect(groups.filter((group) => group.kind === "item")).toHaveLength(0);
    const activities = collectActivityGroups(groups);
    expect(activities).toHaveLength(1);
    expect(
      activities[0]!.items
        .filter((item): item is ToolCallItem => item.kind === "tool-call")
        .map((item) => item.name),
    ).toEqual(["opengeni__wait_for_input"]);
  });

  test("non-agent goal.held renders a held landmark with its reason", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("goal.held", {
        goalId: "goal-1",
        turnId: "turn-1",
        untilAt: "2026-01-01T00:15:00.000Z",
        reason: "waiting for the nightly build",
      }),
    ]);
    expect(items[0]).toMatchObject({
      kind: "goal",
      action: "held",
      text: "waiting for the nightly build",
    });
  });

  test("goal.continuation still renders a landmark", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("goal.continuation", { text: "still working toward the goal" }),
    ]);
    expect(items[0]).toMatchObject({
      kind: "goal",
      action: "continuation",
      text: "still working toward the goal",
    });
  });

  test("solo goal_continuation machine-input batches are suppressed (GoalRow owns the tick)", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("goal.continuation", { text: "Extract the realtime controller" }),
      event("system.update.delivered", {
        historyItemId: "history-1",
        count: 1,
        members: [
          {
            id: "update-1",
            kind: "goal_continuation",
            classification: "info",
            sourceId: "goal-1",
            summary: "The session goal is not done. Goal: Extract the realtime controller",
          },
        ],
      }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "goal",
      action: "continuation",
      text: "Extract the realtime controller",
    });
  });

  test("mixed batches that include goal_continuation still render as machine-input", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("goal.continuation", { text: "keep going" }),
      event("system.update.delivered", {
        historyItemId: "history-2",
        count: 2,
        members: [
          {
            id: "update-1",
            kind: "goal_continuation",
            classification: "info",
            sourceId: "goal-1",
            summary: "The session goal is not done.",
          },
          {
            id: "update-2",
            kind: "child_terminal_result",
            classification: "success",
            sourceId: "child-1",
            summary: "Child finished.",
          },
        ],
      }),
    ]);
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "goal", action: "continuation" }),
        expect.objectContaining({
          kind: "machine-input-batch",
          members: expect.arrayContaining([
            expect.objectContaining({ kind: "goal_continuation" }),
            expect.objectContaining({ kind: "child_terminal_result" }),
          ]),
        }),
      ]),
    );
  });

  test("goal.cleared is tolerated as a goal landmark", () => {
    reset();
    const items = buildTimeline(englishText, [event("goal.cleared", { goalId: "goal-1" })]);
    expect(items[0]).toMatchObject({ kind: "goal", action: "cleared", text: null });
  });

  test("session.requiresAction becomes a waiting notice", () => {
    reset();
    const items = buildTimeline(englishText, [event("session.requiresAction", { approvals: [] })]);
    expect(items[0]).toMatchObject({ kind: "notice", tone: "waiting" });
  });

  test("tool.auth_needed becomes a structured auth-needed item carrying the full payload", () => {
    reset();
    const items = buildTimeline(englishText, [
      event(
        "tool.auth_needed",
        {
          serverId: "mcp-linear",
          toolName: "create_issue",
          providerDomain: "linear.app",
          connectionId: "conn-1",
          authoritySource: "host",
          reason: "unsupported_auth",
          hostReason: "refresh_failed",
          scopes: ["issues:write"],
          resource: "https://mcp.linear.app/sse",
          authorizationUrl: "https://linear.app/oauth/authorize",
        },
        { turnId: "turn-1" },
      ),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "auth-needed",
      turnId: "turn-1",
      serverId: "mcp-linear",
      providerDomain: "linear.app",
      connectionId: "conn-1",
      authoritySource: "host",
      reason: "refresh_failed",
      scopes: ["issues:write"],
      resource: "https://mcp.linear.app/sse",
      toolName: "create_issue",
      authorizationUrl: "https://linear.app/oauth/authorize",
    });
  });

  test("host auth without a recovery URL stays unavailable despite its exact host reason", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("tool.auth_needed", {
        serverId: "host-tools",
        toolName: "deploy",
        providerDomain: "host.example.test",
        connectionId: "host:connection:42",
        authoritySource: "host",
        reason: "unsupported_auth",
        hostReason: "refresh_failed",
      }),
    ]);
    expect(items[0]).toMatchObject({
      kind: "auth-needed",
      authoritySource: "host",
      reason: "unsupported_auth",
      authorizationUrl: null,
    });
  });

  test("a fixed-access account's notice carries its exact account reason", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("tool.auth_needed", {
        serverId: "gmail",
        toolName: "create_draft",
        providerDomain: "gmailmcp.googleapis.com",
        connectionId: "conn-nango",
        reason: "unsupported_auth",
        accountReason: "account_scope_fixed",
        scopes: ["https://www.googleapis.com/auth/gmail.compose"],
      }),
    ]);
    expect(items[0]).toMatchObject({
      kind: "auth-needed",
      reason: "account_scope_fixed",
      connectionId: "conn-nango",
      toolName: "create_draft",
    });
  });

  test("agent capability recommendations stay explicit human authorization requests", () => {
    reset();
    const items = buildTimeline(englishText, [
      event(
        "tool.auth_needed",
        {
          serverId: "opengeni",
          toolName: "capability_authorization_request",
          providerDomain: "github.com",
          reason: "missing_connection",
          capability: {
            id: "api:github-app",
            name: "GitHub App",
            kind: "api",
            source: "built_in",
            action: "connect",
            rationale: "This lets me inspect the repositories you asked about.",
            requiredVariables: [],
          },
        },
        { turnId: "turn-1" },
      ),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "auth-needed",
      source: "capability",
      providerDomain: "github.com",
      capability: {
        id: "api:github-app",
        action: "connect",
        rationale: "This lets me inspect the repositories you asked about.",
      },
    });
  });

  test("only the newest Connected Machine card for the same request stays a full card", () => {
    reset();
    const machineCard = (turnId: string, requestedSandboxId?: string) =>
      event(
        "tool.auth_needed",
        {
          serverId: "opengeni",
          toolName: "sandbox_swap",
          providerDomain: "opengeni.ai",
          reason: "missing_connection",
          capability: {
            id: "api:connected-machine",
            name: "Connected Machine",
            kind: "api",
            source: "built_in",
            action: "connect",
            rationale: "Allow this chat to use your computer.",
            requiredVariables: [],
          },
          ...(requestedSandboxId ? { requestedSandboxId } : {}),
        },
        { turnId },
      );
    const items = buildTimeline(englishText, [
      machineCard("turn-1", "11111111-1111-4111-8111-111111111111"),
      machineCard("turn-2", "22222222-2222-4222-8222-222222222222"),
      machineCard("turn-3", "11111111-1111-4111-8111-111111111111"),
      machineCard("turn-4"),
      machineCard("turn-5"),
    ]).filter((item) => item.kind === "auth-needed");
    expect(
      items.map((item) => [item.turnId, item.requestedSandboxId, item.askedAgainLater ?? false]),
    ).toEqual([
      ["turn-1", "11111111-1111-4111-8111-111111111111", true],
      ["turn-2", "22222222-2222-4222-8222-222222222222", false],
      ["turn-3", "11111111-1111-4111-8111-111111111111", false],
      ["turn-4", null, true],
      ["turn-5", null, false],
    ]);
  });

  test("the same request for more access shows one card, finished once the person allows it", () => {
    reset();
    const modify = "https://www.googleapis.com/auth/gmail.modify";
    const stepUp = (turnId: string, scopes = [modify], connectionId = "conn-1") =>
      event(
        "tool.auth_needed",
        {
          serverId: "gmail",
          toolName: "batch_modify_messages",
          providerDomain: "gmailmcp.googleapis.com",
          reason: "insufficient_scope",
          connectionId,
          scopes,
        },
        { turnId },
      );
    const first = stepUp("turn-1");
    const retried = stepUp("turn-1");
    const otherAccess = stepUp("turn-1", ["https://www.googleapis.com/auth/gmail.compose"]);
    const otherAccount = stepUp("turn-1", [modify], "conn-2");
    const askedAgain = stepUp("turn-2");
    const cards = (events: SessionEvent[]) =>
      buildTimeline(englishText, events)
        .filter((item) => item.kind === "auth-needed")
        .map((item) => [item.id, item.askedAgainLater ?? false, item.setupFinished ?? false]);
    // Only the latest copy of the same ask stays a card; other access or
    // another account is a separate request.
    expect(cards([first, retried, otherAccess, otherAccount, askedAgain])).toEqual([
      [otherAccess.id, false, false],
      [otherAccount.id, false, false],
      [askedAgain.id, false, false],
    ]);
    // The person allowed it from the latest card: that card is finished; the
    // other requests are not.
    const finishedFrom = (card: SessionEvent) =>
      event(
        "system.update.delivered",
        {
          historyItemId: "history-1",
          count: 1,
          members: [
            {
              id: "update-1",
              kind: "capability_setup_completed",
              classification: "success",
              sourceId: card.id,
              summary: "The person finished setting up Gmail from your request.",
            },
          ],
        },
        { turnId: "turn-3" },
      );
    const finished = finishedFrom(askedAgain);
    expect(cards([first, retried, otherAccess, otherAccount, askedAgain, finished])).toEqual([
      [otherAccess.id, false, false],
      [otherAccount.id, false, false],
      [askedAgain.id, false, true],
    ]);
    // Asked again after that (the access is still missing): the new card is live.
    const later = stepUp("turn-4");
    expect(cards([first, askedAgain, finished, later])).toEqual([[later.id, false, false]]);
    // Finished from the only card there was: it stays, saying so.
    expect(cards([first, finishedFrom(first)])).toEqual([[first.id, false, true]]);
  });

  test("only the newest card for the same connection stays a full card; a turn shows it once", () => {
    reset();
    const card = (turnId: string, id: string, name: string, rationale: string) =>
      event(
        "tool.auth_needed",
        {
          serverId: "opengeni",
          toolName: "capability_authorization_request",
          providerDomain: "opengeni.ai",
          reason: "missing_connection",
          capability: {
            id,
            name,
            kind: "mcp",
            source: "library",
            action: "connect",
            rationale,
            requiredVariables: [],
          },
        },
        { turnId },
      );
    const items = buildTimeline(englishText, [
      card("turn-1", "mcp:slack", "Slack", "Read the report."),
      card("turn-1", "mcp:linear", "Linear", "Update the issue."),
      card("turn-1", "mcp:slack", "Slack", "Search for duplicates."),
      card("turn-2", "mcp:slack", "Slack", "Annotate the report."),
      card("turn-3", "mcp:linear", "Linear", "Label the issue."),
      card("turn-3", "mcp:linear", "Linear", "Set its priority."),
    ]).filter((item) => item.kind === "auth-needed");
    expect(
      items.map((item) => [item.turnId, item.capability?.rationale, item.askedAgainLater ?? false]),
    ).toEqual([
      ["turn-1", "Update the issue.", true],
      ["turn-1", "Search for duplicates.", true],
      ["turn-2", "Annotate the report.", false],
      ["turn-3", "Set its priority.", false],
    ]);
  });

  test("connection cards with inputs are never folded", () => {
    reset();
    const card = (turnId: string, rationale: string) =>
      event(
        "tool.auth_needed",
        {
          serverId: "opengeni",
          toolName: "capability_authorization_request",
          providerDomain: "opengeni.ai",
          reason: "missing_connection",
          capability: {
            id: "mcp:jira",
            name: "Jira",
            kind: "mcp",
            source: "library",
            action: "connect",
            rationale,
            requiredVariables: [],
            inputs: [{ id: "site", label: "Site" }],
          },
        },
        { turnId },
      );
    const items = buildTimeline(englishText, [
      card("turn-1", "Connect the first site."),
      card("turn-1", "Connect the second site."),
      card("turn-2", "Connect the third site."),
    ]).filter((item) => item.kind === "auth-needed");
    expect(
      items.map((item) => [item.capability?.rationale, item.askedAgainLater ?? false]),
    ).toEqual([
      ["Connect the first site.", false],
      ["Connect the second site.", false],
      ["Connect the third site.", false],
    ]);
  });

  test("a Chrome setup card keeps its purpose and repeats separately from machine requests", () => {
    reset();
    const card = (turnId: string, purpose?: "chrome") =>
      event(
        "tool.auth_needed",
        {
          serverId: "opengeni",
          toolName: purpose ? "browser_open" : "sandbox_swap",
          providerDomain: "opengeni.ai",
          reason: "missing_connection",
          capability: {
            id: "api:connected-machine",
            name: "Connected Machine",
            kind: "api",
            source: "built_in",
            action: "connect",
            rationale: "Connect your Chrome so the agent can use it.",
            requiredVariables: [],
          },
          ...(purpose ? { purpose } : {}),
        },
        { turnId },
      );
    const items = buildTimeline(englishText, [
      card("turn-1", "chrome"),
      card("turn-2"),
      card("turn-3", "chrome"),
      card("turn-4"),
    ]).filter((item) => item.kind === "auth-needed");
    expect(
      items.map((item) => [item.turnId, item.purpose ?? null, item.askedAgainLater ?? false]),
    ).toEqual([
      ["turn-1", "chrome", true],
      ["turn-2", null, true],
      ["turn-3", "chrome", false],
      ["turn-4", null, false],
    ]);
  });

  test("agent-proposed MCP setup stays distinct from an installed catalog capability", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("tool.auth_needed", {
        serverId: "opengeni",
        toolName: "custom_mcp_setup_request",
        providerDomain: "mcp.example.test",
        reason: "missing_connection",
        setupRequest: {
          kind: "mcp",
          name: "Records MCP",
          endpointUrl: "https://mcp.example.test/mcp",
          rationale: "Find the requested records.",
        },
      }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "auth-needed",
      source: "capability",
      capability: null,
      setupRequest: {
        endpointUrl: "https://mcp.example.test/mcp",
        rationale: "Find the requested records.",
      },
    });
  });

  test("prepared key cards retain exact scope and mappings across timeline reconstruction", () => {
    reset();
    const mcpSetup = {
      name: "Records MCP",
      endpointUrl: "https://mcp.example.test/mcp",
      headers: [{ name: "X-API-Key", secret: "key" }],
      secretFields: [{ id: "key", label: "API key" }],
    };
    const items = buildTimeline(englishText, [
      event("tool.auth_needed", {
        serverId: "opengeni",
        toolName: "custom_mcp_setup_request",
        providerDomain: "mcp.example.test",
        reason: "missing_connection",
        setupRequest: {
          kind: "mcp",
          name: mcpSetup.name,
          endpointUrl: mcpSetup.endpointUrl,
          rationale: "Find records.",
          ownership: "personal",
          mcpSetup,
        },
      }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ setupRequest: { ownership: "personal", mcpSetup } });
  });

  test("historical tool.auth_needed without a concrete tool call stays out of chat", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("tool.auth_needed", { providerDomain: "supabase.com", reason: "who_knows" }),
    ]);
    expect(items).toEqual([]);
  });

  test("Codex Apps setup auth remains actionable without a concrete tool name", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("tool.auth_needed", {
        serverId: "codex_apps",
        providerDomain: "chatgpt.com",
        reason: "refresh_failed",
      }),
    ]);
    expect(items[0]).toMatchObject({
      kind: "auth-needed",
      serverId: "codex_apps",
      providerDomain: "chatgpt.com",
      toolName: null,
      reason: "refresh_failed",
    });
  });

  test("credential.auth_needed reuses the reconnect card without inventing a tool", () => {
    reset();
    const items = buildTimeline(englishText, [
      event(
        "credential.auth_needed",
        {
          credentialClass: "run",
          providerDomain: "cloud.example",
          connectionId: "host:connection:1",
          reason: "expired",
          authorizationUrl: "https://cloud.example/connect",
        },
        { turnId: "turn-1" },
      ),
    ]);
    expect(items[0]).toMatchObject({
      kind: "auth-needed",
      turnId: "turn-1",
      providerDomain: "cloud.example",
      connectionId: "host:connection:1",
      reason: "expired",
      toolName: null,
    });
  });

  test("unknown event types are ignored, keeping the projection forward-compatible", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("user.message", { text: "hi" }),
      event("billing.snapshot.created", { amount: 1 }),
    ]);
    expect(items).toHaveLength(1);
  });

  test("is order-insensitive on input (sorts by sequence)", () => {
    reset();
    const ordered = [
      event("user.message", { text: "hi" }),
      event("agent.message.delta", { text: "a" }),
      event("agent.message.delta", { text: "b" }),
    ];
    const shuffled = [ordered[2]!, ordered[0]!, ordered[1]!];
    const items = buildTimeline(englishText, shuffled);
    expect((items[1] as AgentMessageItem).text).toBe("ab");
  });
});

describe("groupTimeline", () => {
  test("clusters consecutive activity between messages", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("user.message", { text: "go" }),
      event("agent.reasoning.delta", { text: "thinking" }),
      event("agent.toolCall.created", { id: "c1", name: "exec", arguments: {} }),
      event("agent.toolCall.output", { id: "c1", output: "done" }),
      event("agent.message.delta", { text: "All done." }),
    ]);
    const groups = groupTimeline(englishText, items);
    expect(groups.map((group) => group.kind)).toEqual(["item", "activity", "item"]);
    const activity = groups[1];
    if (activity?.kind !== "activity") {
      throw new Error("expected activity group");
    }
    expect(activity.items.map((item) => item.kind)).toEqual(["reasoning", "tool-call"]);
  });

  test("settled activity groups carry outcome and failure text", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.toolCall.created", {
          id: "call-1",
          name: "exec_command",
          arguments: { cmd: "make build" },
        }),
        event("turn.failed", { error: "model provider unavailable" }),
      ]),
    );
    const [activity] = activityGroups(groups);
    // The in-flight call was interrupted BY the failure — the cluster reads
    // calm interrupted; the turn-level fold carries the red + failure text.
    expect(activity?.outcome).toBe("cancelled");
    expect(activity?.failureText).toBeUndefined();
  });

  test("a settled turn folds the full span and leaves the final agent message after it", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("user.message", { text: "ship it" }, { turnId: null }),
        event("agent.reasoning.delta", { text: "checking" }, { turnId: "turn-fold" }),
        event(
          "agent.message.completed",
          { text: "The tests need one patch first." },
          { turnId: "turn-fold" },
        ),
        event(
          "agent.toolCall.created",
          { id: "call-1", name: "exec_command", arguments: { cmd: "bun test" } },
          { turnId: "turn-fold" },
        ),
        event("agent.toolCall.output", { id: "call-1", output: "ok" }, { turnId: "turn-fold" }),
        event(
          "agent.message.completed",
          { text: "Final answer: tests are green." },
          { turnId: "turn-fold" },
        ),
        event("turn.completed", {}, { turnId: "turn-fold" }),
      ]),
    );
    expect(groups.map((group) => group.kind)).toEqual(["item", "turn", "item"]);
    const [turn] = turnGroups(groups);
    expect(turn?.id).toBe("turn-turn-fold");
    expect(turn?.outcome).toBe("complete");
    expect(turn?.groups.map((group) => group.kind)).toEqual(["activity", "item", "activity"]);
    const final = groups[2];
    expect(final?.kind).toBe("item");
    expect(final?.kind === "item" ? final.item : null).toMatchObject({
      kind: "agent-message",
      text: "Final answer: tests are green.",
    });
  });

  test("worker-shaped phased messages classify live commentary and fold it at settlement", () => {
    reset();
    // The worker streams phase on deltas, one identified completion per
    // message, and no phase-less copy when the final message already landed.
    const live = [
      event("agent.message.delta", {
        text: "Checking the ",
        messageId: "msg_note",
        phase: "commentary",
      }),
      event("agent.message.delta", { text: "logs.", messageId: "msg_note", phase: "commentary" }),
    ];
    const streaming = buildTimeline(englishText, live);
    expect(streaming).toEqual([
      expect.objectContaining({
        kind: "agent-message",
        text: "Checking the logs.",
        phase: "commentary",
        streaming: true,
      }),
    ]);

    const settled = [
      ...live,
      event("agent.message.completed", {
        text: "Checking the logs.",
        messageId: "msg_note",
        phase: "commentary",
      }),
      event("agent.toolCall.created", {
        id: "call-logs",
        name: "exec_command",
        arguments: { cmd: "tail app.log" },
      }),
      event("agent.toolCall.output", { id: "call-logs", output: "ok" }),
      event("agent.message.delta", {
        text: "The logs are clean.",
        messageId: "msg_answer",
        phase: "final_answer",
      }),
      event("agent.message.completed", {
        text: "The logs are clean.",
        messageId: "msg_answer",
        phase: "final_answer",
      }),
      event("turn.completed", { output: "The logs are clean." }),
    ];
    const items = buildTimeline(englishText, settled);
    expect(
      items
        .filter((item): item is AgentMessageItem => item.kind === "agent-message")
        .map((item) => [item.text, item.phase]),
    ).toEqual([
      ["Checking the logs.", "commentary"],
      ["The logs are clean.", "final_answer"],
    ]);
    const groups = groupTimeline(englishText, items);
    expect(groups.map((group) => group.kind)).toEqual(["turn", "item"]);
    expect(groups[1]?.kind === "item" ? groups[1].item : null).toMatchObject({
      kind: "agent-message",
      text: "The logs are clean.",
      phase: "final_answer",
      streaming: false,
    });
  });

  test("does not promote commentary when the turn has an ordinary final reply", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.message.completed", { text: "Checking now.", phase: "commentary" }),
        event("agent.toolCall.created", {
          id: "call-1",
          name: "exec_command",
          arguments: { cmd: "bun test" },
        }),
        event("agent.toolCall.output", { id: "call-1", output: "ok" }),
        event("agent.message.completed", { text: "Checks passed.", phase: "final_answer" }),
        event("turn.completed", {}),
      ]),
    );

    expect(groups.map((group) => group.kind)).toEqual(["turn", "item"]);
    expect(groups[1]?.kind === "item" ? groups[1].item : null).toMatchObject({
      kind: "agent-message",
      text: "Checks passed.",
      phase: "final_answer",
    });
    expect(
      groups.filter(
        (group) =>
          group.kind === "item" &&
          group.item.kind === "agent-message" &&
          group.item.text === "Checking now.",
      ),
    ).toHaveLength(0);
  });

  test.each(["authoritative", "ordinary", "foreign", "user-boundary"])(
    "wait answer promotion preserves %s precedence and boundaries",
    (scenario) => {
      reset();
      const answer = "Exact streamed answer.\nSecond line.";
      const events = [
        event("agent.message.delta", { text: answer }),
        ...(scenario === "foreign"
          ? [event("agent.message.delta", { text: "Another turn's answer." }, { turnId: "other" })]
          : scenario === "user-boundary"
            ? [event("user.message", { text: "New direction" }, { turnId: "other" })]
            : []),
        event("agent.toolCall.created", { id: "wait", name: "wait_for_input", arguments: {} }),
        ...(scenario === "ordinary"
          ? []
          : [event("session.wait.started", { actor: "agent", reason: "Awaiting result" })]),
        event("agent.toolCall.output", { id: "wait", output: { status: "waiting_for_input" } }),
        event("turn.completed", {
          output: scenario === "authoritative" ? "Authoritative final." : "",
        }),
      ];
      const items = buildTimeline(englishText, events);
      const groups = groupTimeline(englishText, items);
      const foldIndex = groups.findIndex(
        (group) => group.kind === "turn" && group.id === "turn-turn-1",
      );
      const lifted = groups
        .slice(foldIndex + 1)
        .filter((group) => group.kind === "item" && group.item.kind === "agent-message");
      expect(
        lifted.map((group) =>
          group.kind === "item" && group.item.kind === "agent-message" ? group.item.text : null,
        ),
      ).toEqual(scenario === "authoritative" ? ["Authoritative final."] : []);
      expect(
        items.filter((item) => item.kind === "agent-message" && item.text === answer),
      ).toHaveLength(1);
    },
  );

  test("promotes the latest completed commentary when a tool turn settles without a final", () => {
    reset();
    const events = [
      event("agent.message.delta", { text: "I am checking the worker." }),
      event("agent.message.completed", {
        text: "I am checking the worker.",
        phase: "commentary",
      }),
      event("agent.toolCall.created", {
        id: "call-1",
        name: "session_wait",
        arguments: { sessionId: "child-1" },
      }),
      event("agent.toolCall.output", { id: "call-1", output: { timedOut: true } }),
      event("agent.message.completed", {
        text: "The child is still running; I will wait for its result.",
        phase: "commentary",
      }),
      // The worker also records its final-output receipt without SDK phase
      // metadata. It must not erase the explicit commentary classification.
      event("agent.message.completed", {
        text: "The child is still running; I will wait for its result.",
      }),
      event("agent.toolCall.created", {
        id: "call-2",
        name: "wait_for_input",
        arguments: { reason: "child still running", timeoutSeconds: 900 },
      }),
      event("session.wait.started", { actor: "agent", reason: "child still running" }),
      event("agent.toolCall.output", { id: "call-2", output: { status: "waiting_for_input" } }),
      event("turn.completed", {}),
    ];
    const items = buildTimeline(englishText, events);
    const groups = groupTimeline(englishText, items);

    expect((items[0] as AgentMessageItem).streaming).toBe(false);
    expect((items[0] as AgentMessageItem).phase).toBe("commentary");
    expect(groups.map((group) => group.kind)).toEqual(["turn", "item", "item"]);
    const visible = groups[1]?.kind === "item" ? groups[1].item : null;
    expect(visible).toMatchObject({
      kind: "agent-message",
      text: "The child is still running; I will wait for its result.",
      phase: "commentary",
      streaming: false,
    });
    const [turn] = turnGroups(groups);
    expect(
      turn?.groups.filter(
        (group) =>
          group.kind === "item" &&
          group.item.kind === "agent-message" &&
          group.item.text === "The child is still running; I will wait for its result.",
      ),
    ).toHaveLength(0);
    expect(
      turn?.groups.some(
        (group) =>
          group.kind === "item" &&
          group.item.kind === "agent-message" &&
          group.item.text === "I am checking the worker.",
      ),
    ).toBe(true);
    expect(groups[2]?.kind === "item" ? groups[2].item : null).toMatchObject({
      kind: "notice",
      tone: "waiting",
      text: "Waiting: child still running",
    });

    expect(groupTimeline(englishText, buildTimeline(englishText, events))).toEqual(groups);
  });

  test("promotes completed commentary after ordinary tools without a goal hold", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.message.completed", {
          text: "The requested checks completed successfully.",
          phase: "commentary",
        }),
        event("agent.toolCall.created", {
          id: "call-1",
          name: "exec_command",
          arguments: { cmd: "git status --short" },
        }),
        event("agent.toolCall.output", { id: "call-1", output: "clean" }),
        event("turn.completed", {}),
      ]),
    );

    expect(groups.map((group) => group.kind)).toEqual(["turn", "item"]);
    expect(groups[1]?.kind === "item" ? groups[1].item : null).toMatchObject({
      kind: "agent-message",
      text: "The requested checks completed successfully.",
      phase: "commentary",
    });
  });

  test("surfaces a session wait reason when an empty turn has no assistant response", () => {
    reset();
    const reason = "Two delegated reviews are still running.";
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.toolCall.created", {
          id: "wait-1",
          name: "wait_for_input",
          arguments: { reason, timeoutSeconds: 3600 },
        }),
        event("session.wait.started", {
          actor: "agent",
          waitTurnId: "turn-1",
          deadlineAt: "2026-06-10T13:00:00.000Z",
          reason,
        }),
        event("agent.toolCall.output", {
          id: "wait-1",
          output: { status: "waiting_for_input" },
        }),
        event("agent.message.completed", { text: "" }),
        event("turn.completed", { output: "" }),
      ]),
    );

    expect(groups.map((group) => group.kind)).toEqual(["turn", "item"]);
    expect(groups[1]?.kind === "item" ? groups[1].item : null).toMatchObject({
      kind: "notice",
      tone: "waiting",
      text: `Waiting: ${reason}`,
    });
  });

  test("repairs legacy agent goal holds without duplicating the hidden tool row", () => {
    reset();
    const reason = "PR review and CI are still in flight.";
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("goal.held", {
          actor: "agent",
          goalId: "goal-1",
          reason,
          turnId: "turn-1",
          untilAt: "2026-06-10T13:00:00.000Z",
        }),
        event("agent.toolCall.created", {
          id: "wait-legacy",
          name: "goal_wait",
          arguments: { reason, untilSeconds: 3600 },
        }),
        event("agent.toolCall.output", {
          id: "wait-legacy",
          output: { status: "held" },
        }),
        event("agent.message.completed", { text: "" }),
        event("turn.completed", { output: "" }),
      ]),
    );

    expect(groups.map((group) => group.kind)).toEqual(["turn", "item"]);
    expect(groups[1]?.kind === "item" ? groups[1].item : null).toMatchObject({
      kind: "notice",
      tone: "waiting",
      text: `Waiting: ${reason}`,
    });
    const [turn] = turnGroups(groups);
    expect(turn?.groups.some((group) => group.kind === "item" && group.item.kind === "goal")).toBe(
      false,
    );
  });

  test("keeps the terminal wait reason visible beside earlier commentary", () => {
    reset();
    const reason = "Two reviews are still running.";
    const commentary = "Checking the reviewers now.";
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.message.completed", {
          text: commentary,
          phase: "commentary",
        }),
        event("agent.toolCall.created", {
          id: "wait-1",
          name: "wait_for_input",
          arguments: { reason, timeoutSeconds: 3600 },
        }),
        event("session.wait.started", {
          actor: "agent",
          waitTurnId: "turn-1",
          deadlineAt: "2026-06-10T13:00:00.000Z",
          reason,
        }),
        event("agent.toolCall.output", {
          id: "wait-1",
          output: { status: "waiting_for_input" },
        }),
        // The worker mirrors the stream's final output without phase metadata.
        // A commentary echo is not a final answer and must not hide the wait.
        event("agent.message.completed", { text: commentary }),
        event("turn.completed", { output: commentary }),
      ]),
    );

    expect(groups.map((group) => group.kind)).toEqual(["turn", "item", "item"]);
    expect(groups[1]?.kind === "item" ? groups[1].item : null).toMatchObject({
      kind: "agent-message",
      text: commentary,
      phase: "commentary",
    });
    expect(groups[2]?.kind === "item" ? groups[2].item : null).toMatchObject({
      kind: "notice",
      tone: "waiting",
      text: `Waiting: ${reason}`,
    });
  });

  test("shows a status reply recorded on a wait-ended turn once, outside the work", () => {
    reset();
    const reason = "Eight reviews are still running.";
    const status = "Two of the ten reviews are done; the rest are still running.";
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.message.completed", {
          text: status,
          messageId: "msg_status",
          phase: "commentary",
        }),
        event("agent.toolCall.created", {
          id: "wait-1",
          name: "wait_for_input",
          arguments: { reason, timeoutSeconds: 3600 },
        }),
        event("session.wait.started", {
          actor: "agent",
          waitTurnId: "turn-1",
          deadlineAt: "2026-06-10T13:00:00.000Z",
          reason,
        }),
        event("agent.toolCall.output", {
          id: "wait-1",
          output: { status: "waiting_for_input" },
        }),
        event("turn.completed", { output: "", reply: status }),
      ]),
    );

    expect(groups.map((group) => group.kind)).toEqual(["turn", "item", "item"]);
    expect(groups[1]?.kind === "item" ? groups[1].item : null).toMatchObject({
      kind: "agent-message",
      text: status,
    });
    expect(
      groups.filter(
        (group) =>
          group.kind === "item" &&
          group.item.kind === "agent-message" &&
          group.item.text === status,
      ),
    ).toHaveLength(1);
  });

  test.each([
    ["an explicit final answer", "final_answer"],
    ["a phase-less legacy final answer", undefined],
  ] as const)("does not append a wait outcome after %s", (_label, phase) => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("session.wait.started", {
          actor: "agent",
          waitTurnId: "turn-1",
          reason: "Waiting on stale work.",
        }),
        event("agent.toolCall.created", {
          id: "wait-1",
          name: "wait_for_input",
          arguments: { reason: "Waiting on stale work.", timeoutSeconds: 3600 },
        }),
        event("agent.toolCall.output", {
          id: "wait-1",
          output: { status: "waiting_for_input" },
        }),
        event("agent.message.completed", {
          text: "The work is complete.",
          ...(phase ? { phase } : {}),
        }),
        event("turn.completed", { output: "" }),
      ]),
    );

    expect(groups.map((group) => group.kind)).toEqual(["turn", "item"]);
    expect(groups[1]?.kind === "item" ? groups[1].item : null).toMatchObject({
      kind: "agent-message",
      text: "The work is complete.",
      streaming: false,
    });
    expect(
      groups.some(
        (group) =>
          group.kind === "item" && group.item.kind === "notice" && group.item.tone === "waiting",
      ),
    ).toBe(false);
  });

  test.each([
    ["the completed agent message", ""],
    ["the retained turn output", "citeopaque-handle"],
  ] as const)(
    "keeps the wait outcome when only an opaque citation remains in %s",
    (_label, output) => {
      reset();
      const reason = "A child review is still running.";
      const events = [
        event("session.wait.started", {
          actor: "agent",
          waitTurnId: "turn-1",
          reason,
        }),
        event("agent.toolCall.created", {
          id: "wait-1",
          name: "wait_for_input",
          arguments: { reason, timeoutSeconds: 3600 },
        }),
        event("agent.toolCall.output", {
          id: "wait-1",
          output: { status: "waiting_for_input" },
        }),
      ];
      if (!output) {
        events.push(
          event("agent.message.completed", {
            text: "citeopaque-handle",
            phase: "final_answer",
          }),
        );
      }
      events.push(event("turn.completed", { output }));

      const groups = groupTimeline(englishText, buildTimeline(englishText, events));
      const waitingNotices = groups.flatMap((group) =>
        group.kind === "item" && group.item.kind === "notice" && group.item.tone === "waiting"
          ? [group.item]
          : [],
      );

      expect(waitingNotices).toHaveLength(1);
      expect(waitingNotices[0]).toMatchObject({
        text: `Waiting: ${reason}`,
      });
    },
  );

  test("recovers a retained terminal output when its message event is absent", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.toolCall.created", {
          id: "call-1",
          name: "exec_command",
          arguments: { cmd: "bun test" },
        }),
        event("agent.toolCall.output", { id: "call-1", output: "ok" }),
        event("turn.completed", { output: "All checks passed." }),
      ]),
    );

    expect(groups.map((group) => group.kind)).toEqual(["turn", "item"]);
    expect(groups[1]?.kind === "item" ? groups[1].item : null).toMatchObject({
      kind: "agent-message",
      text: "All checks passed.",
      streaming: false,
    });
  });

  test("completes a retained partial delta from the authoritative terminal output", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.message.delta", { text: "All checks" }),
        event("agent.toolCall.created", {
          id: "call-1",
          name: "exec_command",
          arguments: { cmd: "bun test" },
        }),
        event("agent.toolCall.output", { id: "call-1", output: "ok" }),
        event("turn.completed", { output: "All checks passed." }),
      ]),
    );

    expect(groups.map((group) => group.kind)).toEqual(["turn", "item"]);
    expect(groups[1]?.kind === "item" ? groups[1].item : null).toMatchObject({
      kind: "agent-message",
      text: "All checks passed.",
      streaming: false,
    });
  });

  test("promotes an exact retained delta when its completion event is absent", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.message.delta", { text: "All checks passed." }),
        event("agent.toolCall.created", {
          id: "call-1",
          name: "exec_command",
          arguments: { cmd: "bun test" },
        }),
        event("agent.toolCall.output", { id: "call-1", output: "ok" }),
        event("turn.completed", { output: "All checks passed." }),
      ]),
    );

    expect(groups.map((group) => group.kind)).toEqual(["turn", "item"]);
    expect(groups[1]?.kind === "item" ? groups[1].item : null).toMatchObject({
      kind: "agent-message",
      text: "All checks passed.",
      streaming: false,
    });
  });

  test("does not leak a discarded wait reason into a later turn", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event(
          "session.wait.started",
          { actor: "agent", reason: "Waiting on an obsolete worker." },
          { turnId: "turn-failed" },
        ),
        event("turn.failed", { error: "worker failed" }, { turnId: "turn-failed" }),
        event(
          "agent.toolCall.created",
          { id: "call-1", name: "exec_command", arguments: { cmd: "retry" } },
          { turnId: "turn-retry" },
        ),
        event("agent.toolCall.output", { id: "call-1", output: "ok" }, { turnId: "turn-retry" }),
        event("turn.completed", { output: "" }, { turnId: "turn-retry" }),
      ]),
    );

    expect(
      groups.some(
        (group) =>
          group.kind === "item" && group.item.kind === "notice" && group.item.tone === "waiting",
      ),
    ).toBe(false);
  });

  test("does not carry unscoped legacy response state across a new user boundary", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.message.completed", { text: "Old partial result." }, { turnId: null }),
        event(
          "session.wait.started",
          { actor: "agent", reason: "Waiting on obsolete work." },
          { turnId: null },
        ),
        event("user.message", { text: "Start fresh." }, { turnId: null }),
        event(
          "agent.toolCall.created",
          { id: "call-1", name: "exec_command", arguments: { cmd: "retry" } },
          { turnId: "turn-retry" },
        ),
        event("agent.toolCall.output", { id: "call-1", output: "ok" }, { turnId: "turn-retry" }),
        event("turn.completed", { output: "Fresh final result." }, { turnId: "turn-retry" }),
      ]),
    );

    expect(
      groups.some(
        (group) =>
          group.kind === "item" &&
          group.item.kind === "agent-message" &&
          group.item.text === "Fresh final result.",
      ),
    ).toBe(true);
    expect(
      groups.some(
        (group) =>
          group.kind === "item" && group.item.kind === "notice" && group.item.tone === "waiting",
      ),
    ).toBe(false);
  });

  test("keeps a resumed continuation separate from the prior held-turn fallback", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event(
          "agent.message.completed",
          { text: "Waiting on CI.", phase: "commentary" },
          { turnId: "turn-held" },
        ),
        event(
          "agent.toolCall.created",
          { id: "wait-1", name: "wait_for_input", arguments: { timeoutSeconds: 900 } },
          { turnId: "turn-held" },
        ),
        event(
          "agent.toolCall.output",
          { id: "wait-1", output: { status: "waiting_for_input" } },
          { turnId: "turn-held" },
        ),
        event("turn.completed", {}, { turnId: "turn-held" }),
        event(
          "agent.toolCall.created",
          { id: "check-1", name: "exec_command", arguments: { cmd: "gh run view" } },
          { turnId: "turn-resumed" },
        ),
        event(
          "agent.toolCall.output",
          { id: "check-1", output: "success" },
          { turnId: "turn-resumed" },
        ),
        event(
          "agent.message.completed",
          { text: "CI passed.", phase: "final_answer" },
          { turnId: "turn-resumed" },
        ),
        event("turn.completed", {}, { turnId: "turn-resumed" }),
      ]),
    );

    expect(
      groups.map((group) =>
        group.kind === "item" && group.item.kind === "agent-message"
          ? `message:${group.item.text}`
          : group.kind === "turn"
            ? group.id
            : group.kind,
      ),
    ).toEqual([
      "turn-turn-held",
      "message:Waiting on CI.",
      "turn-turn-resumed",
      "message:CI passed.",
    ]);
  });

  test("keeps a durable generated-video result outside the settled turn fold", () => {
    reset();
    const operationId = "66666666-6666-4666-8666-666666666666";
    const artifactId = "55555555-5555-4555-8555-555555555555";
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("user.message", { text: "make a video" }, { turnId: null }),
        event(
          "system.update.delivered",
          {
            members: [
              {
                id: "video-update-1",
                kind: "media_generation_result",
                classification: "success",
                sourceId: operationId,
                summary: "The requested video is ready.",
                result: {
                  type: "media_generation_result",
                  schemaVersion: 1,
                  status: "ready",
                  operationId,
                  receipt: {
                    type: "generated_video",
                    schemaVersion: 1,
                    operationId,
                    artifact: {
                      available: true,
                      artifactId,
                      kind: "generated_video",
                      contentType: "video/mp4",
                      originalBytes: 2_000_000,
                      sha256: "a".repeat(64),
                      retainedAt: "2026-08-10T10:00:00.000Z",
                      dimensions: { width: 480, height: 480 },
                      retention: { policy: "workspace_file", expiresAt: null },
                      retrieval: {
                        method: "GET",
                        path: `/v1/workspaces/11111111-1111-4111-8111-111111111111/artifacts/${artifactId}/content`,
                        acceptRanges: "bytes",
                        maxRangeBytes: 1024 * 1024,
                      },
                    },
                    video: {
                      durationSeconds: 4,
                      width: 480,
                      height: 480,
                      fps: 24,
                      hasAudio: true,
                      videoCodec: "h264",
                      audioCodec: "aac",
                    },
                    sandboxPath: `/workspace/generated-videos/generated-video-${artifactId}.mp4`,
                  },
                },
              },
            ],
          },
          { turnId: "turn-video-ready" },
        ),
        event(
          "agent.reasoning.delta",
          { text: "checking the artifact" },
          { turnId: "turn-video-ready" },
        ),
        event(
          "agent.message.completed",
          { text: "The video is ready." },
          { turnId: "turn-video-ready" },
        ),
        event("turn.completed", {}, { turnId: "turn-video-ready" }),
      ]),
    );

    expect(groups.map((group) => group.kind)).toEqual(["item", "item", "turn", "item"]);
    const media = groups[1];
    expect(media?.kind === "item" ? media.item : null).toMatchObject({
      kind: "machine-input-batch",
      members: [expect.objectContaining({ kind: "media_generation_result" })],
    });
    expect(turnGroups(groups)[0]?.groups).toEqual([expect.objectContaining({ kind: "activity" })]);
  });

  test("a turn that ends on activity folds everything and extracts nothing", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("user.message", { text: "run it" }, { turnId: null }),
        event(
          "agent.message.completed",
          { text: "Starting with the build." },
          { turnId: "turn-activity-end" },
        ),
        event(
          "agent.toolCall.created",
          { id: "call-1", name: "exec_command", arguments: { cmd: "make build" } },
          { turnId: "turn-activity-end" },
        ),
        event(
          "agent.toolCall.output",
          { id: "call-1", output: "ok" },
          { turnId: "turn-activity-end" },
        ),
        event("turn.completed", {}, { turnId: "turn-activity-end" }),
      ]),
    );
    expect(groups.map((group) => group.kind)).toEqual(["item", "turn"]);
    const [turn] = turnGroups(groups);
    expect(turn?.groups.map((group) => group.kind)).toEqual(["item", "activity"]);
  });

  test("a steering user message bounds the turn walk-back", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("user.message", { text: "first request" }, { turnId: null }),
        event(
          "agent.toolCall.created",
          { id: "call-1", name: "exec_command", arguments: { cmd: "setup" } },
          { turnId: "turn-steer" },
        ),
        event("user.message", { text: "actually run tests only" }, { turnId: null }),
        event(
          "agent.toolCall.created",
          { id: "call-2", name: "exec_command", arguments: { cmd: "bun test" } },
          { turnId: "turn-steer" },
        ),
        event(
          "agent.message.completed",
          { text: "Final answer after steering." },
          { turnId: "turn-steer" },
        ),
        event("turn.completed", {}, { turnId: "turn-steer" }),
      ]),
    );
    expect(groups.map((group) => group.kind)).toEqual(["item", "activity", "item", "turn", "item"]);
    const [turn] = turnGroups(groups);
    expect(turn?.groups.map((group) => group.kind)).toEqual(["activity"]);
    expect(activityGroups(turn?.groups ?? [])[0]?.items[0]?.id).toBe("evt-4");
  });

  test("sequential turns fold independently and leave between-turn dividers top-level", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("user.message", { text: "setup" }, { turnId: null }),
        event(
          "agent.toolCall.created",
          { id: "call-1", name: "exec_command", arguments: { cmd: "setup" } },
          { turnId: "turn-1" },
        ),
        event("agent.message.completed", { text: "Setup complete." }, { turnId: "turn-1" }),
        event("turn.completed", {}, { turnId: "turn-1" }),
        event("session.status.changed", { status: "idle" }, { turnId: null }),
        event("user.message", { text: "deploy" }, { turnId: null }),
        event("session.status.changed", { status: "running" }, { turnId: null }),
        event(
          "agent.toolCall.created",
          { id: "call-2", name: "exec_command", arguments: { cmd: "deploy" } },
          { turnId: "turn-2" },
        ),
        event("agent.message.completed", { text: "Deploy failed." }, { turnId: "turn-2" }),
        event("turn.failed", { error: "deploy failed" }, { turnId: "turn-2" }),
      ]),
    );
    // The idle/running ticks between and inside turns project no rows at all —
    // the shape is purely user → turn → answer, twice.
    expect(groups.map((group) => group.kind)).toEqual([
      "item",
      "turn",
      "item",
      "item",
      "turn",
      "item",
    ]);
    const turns = turnGroups(groups);
    expect(turns.map((turn) => turn.id)).toEqual(["turn-turn-1", "turn-turn-2"]);
    expect(turns[0]?.groups.map((group) => group.kind)).toEqual(["activity"]);
    expect(turns[1]?.groups.map((group) => group.kind)).toEqual(["activity"]);
  });

  test("sequential turns without a user boundary do not absorb the previous final message", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event(
          "agent.toolCall.created",
          { id: "call-1", name: "exec_command", arguments: { cmd: "setup" } },
          { turnId: "turn-1" },
        ),
        event("agent.message.completed", { text: "Setup complete." }, { turnId: "turn-1" }),
        event("turn.completed", {}, { turnId: "turn-1" }),
        event("session.status.changed", { status: "idle" }, { turnId: null }),
        event(
          "agent.toolCall.created",
          { id: "call-2", name: "exec_command", arguments: { cmd: "deploy" } },
          { turnId: "turn-2" },
        ),
        event("agent.message.completed", { text: "Deploy complete." }, { turnId: "turn-2" }),
        event("turn.completed", {}, { turnId: "turn-2" }),
      ]),
    );
    // No divider row separates the turns anymore; the foreign-turn guard alone
    // keeps turn-2's walk-back from absorbing turn-1's final message.
    expect(
      groups.map((group) =>
        group.kind === "item" ? `${group.kind}:${group.item.kind}` : group.kind,
      ),
    ).toEqual(["turn", "item:agent-message", "turn", "item:agent-message"]);
    const turns = turnGroups(groups);
    expect(turns.map((turn) => turn.groups.map((group) => group.kind))).toEqual([
      ["activity"],
      ["activity"],
    ]);
  });

  test("activity-less turns create no turn group and keep their notice", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [event("turn.failed", { error: "model provider unavailable" })]),
    );
    expect(groups.map((group) => group.kind)).toEqual(["item"]);
    expect(groups[0]?.kind === "item" ? groups[0].item : null).toMatchObject({
      kind: "notice",
      tone: "failed",
    });
  });

  test("machinery status ticks vanish; attention statuses inside a settled turn fold into the body", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("user.message", { text: "run checks" }, { turnId: null }),
        event("session.status.changed", { status: "running" }, { turnId: null }),
        event("session.status.changed", { status: "requires_action" }, { turnId: null }),
        event(
          "agent.toolCall.created",
          { id: "call-1", name: "exec_command", arguments: { cmd: "bun test" } },
          { turnId: "turn-status" },
        ),
        event("agent.message.completed", { text: "Checks passed." }, { turnId: "turn-status" }),
        event("turn.completed", {}, { turnId: "turn-status" }),
      ]),
    );
    expect(groups.map((group) => group.kind)).toEqual(["item", "turn", "item"]);
    const [turn] = turnGroups(groups);
    // The running tick projected nothing; the requires_action divider folds.
    expect(
      turn?.groups.map((group) => (group.kind === "item" ? group.item.kind : group.kind)),
    ).toEqual(["session-status", "activity"]);
    const folded = turn?.groups[0];
    expect(folded?.kind === "item" ? folded.item : null).toMatchObject({
      kind: "session-status",
      status: "requires_action",
    });
  });

  test("live activity groups have no turn outcome", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.toolCall.created", {
          id: "call-1",
          name: "exec_command",
          arguments: { cmd: "make build" },
        }),
      ]),
    );
    const [activity] = activityGroups(groups);
    expect(activity?.outcome).toBeUndefined();
    expect(activity?.failureText).toBeUndefined();
  });

  test("a turn split by an interleaved agent message stamps both activity clusters", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.reasoning.delta", { text: "thinking" }, { turnId: "turn-split" }),
        event(
          "agent.message.completed",
          { text: "Checking this first." },
          { turnId: "turn-split" },
        ),
        event(
          "agent.toolCall.created",
          { id: "call-1", name: "exec_command", arguments: { cmd: "make build" } },
          { turnId: "turn-split" },
        ),
        event("turn.failed", { error: "compiler exploded" }, { turnId: "turn-split" }),
      ]),
    );
    const activities = activityGroups(groups);
    expect(groups.map((group) => group.kind)).toEqual(["turn"]);
    const [turn] = turnGroups(groups);
    expect(turn?.groups.map((group) => group.kind)).toEqual(["activity", "item", "activity"]);
    expect(activities).toHaveLength(2);
    // Cluster outcomes are their own: the first (reasoning, settled) reads
    // complete; the second held the interrupted in-flight call.
    expect(activities.map((group) => group.outcome)).toEqual(["complete", "cancelled"]);
    expect(activities.map((group) => group.failureText)).toEqual([undefined, undefined]);
  });

  test("sequential settled turns stamp only their own activity groups", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event(
          "agent.toolCall.created",
          { id: "call-1", name: "exec_command", arguments: { cmd: "setup" } },
          { turnId: "turn-1" },
        ),
        event("turn.completed", {}, { turnId: "turn-1" }),
        event(
          "agent.toolCall.created",
          { id: "call-2", name: "exec_command", arguments: { cmd: "deploy" } },
          { turnId: "turn-2" },
        ),
        event("turn.failed", { error: "deploy failed" }, { turnId: "turn-2" }),
      ]),
    );
    const activities = activityGroups(groups);
    expect(groups.map((group) => group.kind)).toEqual(["turn", "turn"]);
    expect(activities).toHaveLength(2);
    expect(activities.map((group) => group.outcome)).toEqual(["complete", "cancelled"]);
    expect(activities.map((group) => group.items.map((item) => item.turnId))).toEqual([
      ["turn-1"],
      ["turn-2"],
    ]);
    expect(activities[0]?.failureText).toBeUndefined();
    expect(activities[1]?.failureText).toBeUndefined();
  });

  test("a null-turn failure stamps the trailing activity group", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event(
          "agent.toolCall.created",
          { id: "call-1", name: "exec_command", arguments: { cmd: "tail logs" } },
          { turnId: null },
        ),
        event("turn.failed", { error: "tail failed" }, { turnId: null }),
      ]),
    );
    const [activity] = activityGroups(groups);
    expect(activity?.outcome).toBe("cancelled");
  });

  test("a null-turn cancellation keeps the legacy finalize path (not a queued retraction)", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event(
          "agent.toolCall.created",
          { id: "call-1", name: "exec_command", arguments: { cmd: "tail logs" } },
          { turnId: null },
        ),
        event("turn.cancelled", {}, { turnId: null }),
      ]),
    );
    const [activity] = activityGroups(groups);
    // Null turnId proves nothing about queued-turn retraction; the trailing
    // group still settles as cancelled exactly as before.
    expect(activity?.outcome).toBe("cancelled");
    expect(activity?.items[0]).toMatchObject({ status: "cancelled" });
  });
});

describe("sessionStatusFromEvents", () => {
  test("returns the latest status and null when absent", () => {
    reset();
    const events = [
      event("session.status.changed", { status: "running" }),
      event("session.status.changed", { status: "idle" }),
    ];
    expect(sessionStatusFromEvents(events)).toBe("idle");
    expect(sessionStatusFromEvents([event("user.message", { text: "x" })])).toBeNull();
  });

  test("accepts durable capacity wait and recovery statuses", () => {
    reset();
    expect(
      sessionStatusFromEvents([event("session.status.changed", { status: "waiting_capacity" })]),
    ).toBe("waiting_capacity");
    expect(
      sessionStatusFromEvents([
        event("session.status.changed", { status: "waiting_capacity" }),
        event("session.status.changed", { status: "recovering" }),
      ]),
    ).toBe("recovering");
  });
});

describe("extractSessionRef", () => {
  const id = "3f6e1a2b-4c5d-4e6f-8a9b-0c1d2e3f4a5b";

  test("finds ids in raw objects, json strings, and MCP content wrappers", () => {
    expect(extractSessionRef({ sessionId: id })).toBe(id);
    expect(extractSessionRef({ id, status: "queued" })).toBe(id);
    expect(extractSessionRef(JSON.stringify({ session: { id, workspaceId: "ws" } }))).toBe(id);
    expect(
      extractSessionRef({
        content: [{ type: "text", text: JSON.stringify({ id, status: "queued" }) }],
      }),
    ).toBe(id);
    expect(extractSessionRef({ structuredContent: { sessionId: id } })).toBe(id);
    expect(
      extractSessionRef({
        receiptVersion: "mcp-mutation-receipt.v1",
        resource: { type: "session", id, state: "queued" },
      }),
    ).toBe(id);
  });

  test("rejects non-uuid ids and unrelated payloads", () => {
    expect(extractSessionRef({ id: "not-a-uuid", status: "queued" })).toBeNull();
    expect(extractSessionRef("plain text output")).toBeNull();
    expect(extractSessionRef(null)).toBeNull();
  });
});

describe("cluster outcomes inside a failed turn", () => {
  // The user-reported case: a turn fails at its LAST step; the earlier
  // sub-clusters all completed. Only the turn-level fold may show failed —
  // completed clusters stay calm.
  test("completed sub-clusters keep outcome complete when the turn fails later", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", { id: "c1", name: "exec_command", arguments: { cmd: "ls" } }),
      event("agent.toolCall.output", { id: "c1", output: "ok" }),
      event("agent.message.completed", { text: "Narration between clusters." }),
      event("agent.toolCall.created", {
        id: "c2",
        name: "exec_command",
        arguments: { cmd: "pwd" },
      }),
      event("agent.toolCall.output", { id: "c2", output: "/workspace" }),
      event("turn.failed", { error: "context overflow" }),
    ]);
    const groups = groupTimeline(englishText, items);
    const turnGroup = groups.find((group) => group.kind === "turn");
    expect(turnGroup?.outcome).toBe("failed");
    const activity = collectActivityGroups(groups);
    expect(activity.length).toBeGreaterThan(0);
    for (const cluster of activity) {
      expect(cluster.outcome).toBe("complete");
    }
  });

  test("only the cluster containing a genuinely failed item shows failed", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", { id: "c1", name: "exec_command", arguments: { cmd: "ls" } }),
      event("agent.toolCall.output", { id: "c1", output: "ok" }),
      event("agent.message.completed", { text: "Narration." }),
      event("agent.toolCall.created", {
        id: "c2",
        name: "exec_command",
        arguments: { cmd: "boom" },
      }),
      event("agent.toolCall.output", { id: "c2", output: "exit 1", error: true }),
      event("turn.failed", { error: "tool failed" }),
    ]);
    const groups = groupTimeline(englishText, items);
    const activity = collectActivityGroups(groups);
    const outcomes = activity.map((cluster) => cluster.outcome);
    expect(outcomes).toContain("failed");
    expect(outcomes.filter((outcome) => outcome === "failed").length).toBe(1);
  });
});

describe("credit exhaustion", () => {
  // Case (b), the worst one: the engine ends a budget-exhausted turn as a
  // NOMINALLY completed turn. It must project as a failure, never as a clean
  // "complete" chip on an otherwise healthy-looking idle session.
  test("turn.completed with budget_exhausted projects as a failed turn-end plus a failed notice", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("user.message", { text: "keep going" }),
      event("agent.message.delta", { text: "Working…" }),
      event("turn.completed", {
        detail: "insufficient Opengeni credits",
        segmentLimit: "budget_exhausted",
      }),
    ]);
    expect(items.map((item) => item.kind)).toEqual([
      "user-message",
      "agent-message",
      "turn-end",
      "notice",
    ]);
    expect(items[2]).toMatchObject({
      kind: "turn-end",
      outcome: "failed",
      failureText: CREDIT_EXHAUSTION_MESSAGE(englishText),
    });
    expect(items[3]).toMatchObject({
      kind: "notice",
      tone: "failed",
      text: CREDIT_EXHAUSTION_MESSAGE(englishText),
    });
  });

  test("turn.completed with only the detail text (no segmentLimit) still projects as failed", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("turn.completed", { detail: "insufficient Opengeni credits" }),
    ]);
    expect(items[0]).toMatchObject({
      kind: "turn-end",
      outcome: "failed",
      failureText: CREDIT_EXHAUSTION_MESSAGE(englishText),
    });
    expect(items[1]).toMatchObject({ kind: "notice", tone: "failed" });
  });

  test("an own-key or API credit stop keeps its own sentence on the turn and the notice", () => {
    for (const [payload, text] of [
      [
        { type: "turn.failed", error: "Activity task failed: Add credits to use your own key." },
        "Add credits to use your own key. The conversation is preserved.",
      ],
      [
        {
          type: "turn.completed",
          detail: "API usage uses credits, not your plan credit.",
          segmentLimit: "budget_exhausted",
        },
        "API usage uses credits, not your plan credit. Add credits to continue. The conversation is preserved.",
      ],
    ] as const) {
      reset();
      const { type, ...rest } = payload;
      const items = buildTimeline(englishText, [event(type, rest)]);
      expect(items.find((item) => item.kind === "turn-end")).toMatchObject({
        outcome: "failed",
        failureText: text,
      });
      expect(items.find((item) => item.kind === "notice")).toMatchObject({ tone: "failed", text });
      expect(creditExhaustedFromEvents([event(type, rest)])).toBe(true);
    }
  });

  test("ordinary turn.completed is untouched — complete turn-end, no notice", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("turn.completed", { detail: "all good", segmentLimit: "max_turns" }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["turn-end"]);
    expect(items[0]).toMatchObject({ outcome: "complete", failureText: null });
  });

  // Case (a): turn.failed carrying the raw engine error (bare or wrapped in
  // "Activity task failed") maps to the same canonical sentence.
  test("turn.failed with the credit error renders the canonical message", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("turn.failed", { error: "Activity task failed: insufficient Opengeni credits" }),
    ]);
    expect(items[0]).toMatchObject({
      kind: "turn-end",
      outcome: "failed",
      failureText: CREDIT_EXHAUSTION_MESSAGE(englishText),
    });
    expect(items[1]).toMatchObject({
      kind: "notice",
      tone: "failed",
      text: CREDIT_EXHAUSTION_MESSAGE(englishText),
    });
  });

  test("legacy safety refusal is visible in both turn summary and notice", () => {
    reset();
    const detail =
      "This request was blocked by our safety systems. Reason: Potentially unintended activity.";
    const items = buildTimeline(englishText, [
      event("turn.failed", {
        error: "Upstream unavailable. Send a message to retry.",
        lastRetryableError: detail,
      }),
    ]);
    expect(items[0]).toMatchObject({
      kind: "turn-end",
      failureText: `The model provider blocked this request. ${detail}`,
    });
    expect(items[1]).toMatchObject({
      kind: "notice",
      text: `The model provider blocked this request. ${detail}`,
    });
  });

  test("groupTimeline folds a credit-exhausted turn as failed", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.toolCall.created", {
          id: "c1",
          name: "exec_command",
          arguments: { cmd: "ls" },
        }),
        event("agent.toolCall.output", { id: "c1", output: "ok" }),
        event("turn.completed", {
          detail: "insufficient Opengeni credits",
          segmentLimit: "budget_exhausted",
        }),
      ]),
    );
    const turnGroup = groups.find((group) => group.kind === "turn");
    expect(turnGroup?.outcome).toBe("failed");
    // The credit notice tells it once; the folded turn keeps only its outcome.
    expect(turnGroup?.failureText).toBeUndefined();
    expect(
      groups.some(
        (group) =>
          group.kind === "item" &&
          group.item.kind === "notice" &&
          group.item.text === CREDIT_EXHAUSTION_MESSAGE(englishText),
      ),
    ).toBe(true);
  });
});

describe("creditRefusalFromEvents", () => {
  test("names the one fix of a stop between model calls from the last turn end", () => {
    reset();
    const stop = (detail: string, turnId: string) =>
      event("turn.completed", { detail, segmentLimit: "budget_exhausted" }, { turnId });
    expect(creditRefusalFromEvents([stop("Add credits to use your own key.", "turn-1")])).toBe(
      "byok_paid_credit_required",
    );
    reset();
    expect(creditRefusalFromEvents([stop("Upgrade to Pro to use your own key.", "turn-1")])).toBe(
      "byok_upgrade_required",
    );
    reset();
    expect(
      creditRefusalFromEvents([stop("API usage uses credits, not your plan credit.", "turn-1")]),
    ).toBe("api_credits_required");
  });

  test("an older refusal never names the latest stop's fix", () => {
    reset();
    expect(
      creditRefusalFromEvents([
        event(
          "turn.failed",
          { error: "Upgrade to Pro to use your own key." },
          { turnId: "turn-1" },
        ),
        event(
          "turn.completed",
          { detail: "insufficient Opengeni credits", segmentLimit: "budget_exhausted" },
          { turnId: "turn-2" },
        ),
      ]),
    ).toBeNull();
    reset();
    expect(
      creditRefusalFromEvents([
        event("turn.failed", { error: "Add credits to use your own key." }, { turnId: "turn-1" }),
        event("turn.completed", {}, { turnId: "turn-2" }),
      ]),
    ).toBeNull();
    expect(creditRefusalFromEvents([])).toBeNull();
  });
});

describe("creditExhaustedFromEvents", () => {
  test("true when the LAST turn-end is credit exhaustion (either payload shape)", () => {
    reset();
    expect(
      creditExhaustedFromEvents([
        event("turn.completed", {}, { turnId: "turn-1" }),
        event(
          "turn.completed",
          { detail: "insufficient Opengeni credits", segmentLimit: "budget_exhausted" },
          { turnId: "turn-2" },
        ),
      ]),
    ).toBe(true);
    reset();
    expect(
      creditExhaustedFromEvents([
        event("turn.failed", { error: "Activity task failed: insufficient Opengeni credits" }),
      ]),
    ).toBe(true);
  });

  test("false when a later turn settles any other way, or with no turn ends", () => {
    reset();
    expect(
      creditExhaustedFromEvents([
        event(
          "turn.completed",
          { detail: "insufficient Opengeni credits", segmentLimit: "budget_exhausted" },
          { turnId: "turn-1" },
        ),
        event("turn.completed", {}, { turnId: "turn-2" }),
      ]),
    ).toBe(false);
    reset();
    expect(
      creditExhaustedFromEvents([
        event("user.message", { text: "hello" }),
        event("agent.message.delta", { text: "hi" }),
      ]),
    ).toBe(false);
    expect(creditExhaustedFromEvents([])).toBe(false);
  });

  test("orders by sequence, not array order", () => {
    reset();
    expect(
      creditExhaustedFromEvents([
        eventAt(20, "turn.completed", { segmentLimit: "budget_exhausted" }, { turnId: "turn-2" }),
        eventAt(10, "turn.completed", {}, { turnId: "turn-1" }),
      ]),
    ).toBe(true);
  });
});

function collectActivityGroups(groups: ReturnType<typeof groupTimeline>) {
  const out: Array<Extract<ReturnType<typeof groupTimeline>[number], { kind: "activity" }>> = [];
  for (const group of groups) {
    if (group.kind === "activity") out.push(group);
    if (group.kind === "turn") {
      for (const inner of group.groups) {
        if (inner.kind === "activity") out.push(inner);
      }
    }
  }
  return out;
}

describe("buildTimeline — memory writes", () => {
  test("projects memory.saved into a neutral MemoryItem carrying id, kind, preview", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("memory.saved", {
        memoryId: "mem-1",
        kind: "preference",
        preview: "Prefers concise prose over bullet lists.",
        deduped: false,
      }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["memory"]);
    const memory = items[0] as MemoryItem;
    expect(memory.variant).toBe("saved");
    expect(memory.memoryKind).toBe("preference");
    expect(memory.preview).toBe("Prefers concise prose over bullet lists.");
    expect(memory.memoryId).toBe("mem-1");
    expect(memory.deduped).toBeUndefined();
    expect(memory.replacementPreview).toBeUndefined();
  });

  test("carries a deduped flag through only when the save collapsed into an existing memory", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("memory.saved", {
        memoryId: "mem-2",
        kind: "semantic",
        preview: "Ships on Fridays.",
        deduped: true,
      }),
    ]);
    expect((items[0] as MemoryItem).deduped).toBe(true);
  });

  test("projects memory.corrected supersede into a MemoryItem with old preview, new replacement, and both ids", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("memory.corrected", {
        memoryId: "mem-old",
        kind: "decision",
        preview: "Deploy from the release branch.",
        action: "superseded",
        replacementMemoryId: "mem-new",
        replacementPreview: "Deploy from main after a green staging run.",
      }),
    ]);
    const memory = items[0] as MemoryItem;
    expect(memory.kind).toBe("memory");
    expect(memory.variant).toBe("corrected");
    expect(memory.preview).toBe("Deploy from the release branch.");
    expect(memory.replacementPreview).toBe("Deploy from main after a green staging run.");
    expect(memory.memoryId).toBe("mem-old");
    expect(memory.replacementMemoryId).toBe("mem-new");
  });

  test("projects an archive (corrected, no replacement) carrying the archived action", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("memory.corrected", {
        memoryId: "mem-3",
        kind: "episodic",
        preview: "Tried the beta once.",
        action: "archived",
      }),
    ]);
    const memory = items[0] as MemoryItem;
    expect(memory.variant).toBe("corrected");
    expect(memory.action).toBe("archived");
    expect(memory.replacementPreview).toBeUndefined();
    expect(memory.replacementMemoryId).toBeUndefined();
  });

  test("projects an in-place update (corrected, no replacement) carrying the updated action", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("memory.corrected", {
        memoryId: "mem-4",
        kind: "preference",
        preview: "Prefers dark mode.",
        action: "updated",
      }),
    ]);
    const memory = items[0] as MemoryItem;
    expect(memory.variant).toBe("corrected");
    expect(memory.action).toBe("updated");
    expect(memory.replacementPreview).toBeUndefined();
  });

  test("drops a malformed memory event with no memory id rather than rendering a blank row", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("memory.saved", { kind: "preference", preview: "no id here" }),
    ]);
    expect(items).toEqual([]);
  });

  test("memory_save tool calls are suppressed; the memory.* landmark owns the row", () => {
    reset();
    const groups = groupTimeline(
      englishText,
      buildTimeline(englishText, [
        event("agent.toolCall.created", {
          id: "call-1",
          name: "opengeni__memory_save",
          arguments: {},
        }),
        event("agent.toolCall.output", { id: "call-1", output: "ok" }),
        event("memory.saved", { memoryId: "mem-1", kind: "preference", preview: "A preference." }),
      ]),
    );
    const activities = collectActivityGroups(groups);
    expect(activities).toHaveLength(1);
    expect(activities[0]!.items.map((item) => item.kind)).toEqual(["memory"]);
  });

  test("prefixed opengeni__session_create projects as a worker item", () => {
    reset();
    const worker = {
      id: "0b3ba745-1111-4222-8333-9c76ad9e0000",
      workspaceId: "ws-1",
      status: "queued",
    };
    const items = buildTimeline(englishText, [
      event("agent.toolCall.created", {
        id: "call-1",
        name: "opengeni__session_create",
        arguments: JSON.stringify({ initialMessage: "Run the drift check on prod" }),
      }),
      event("agent.toolCall.output", {
        id: "call-1",
        output: { content: [{ type: "text", text: JSON.stringify(worker) }] },
      }),
    ]);
    expect(items).toHaveLength(1);
    expect((items[0] as WorkerItem).kind).toBe("worker");
    expect((items[0] as WorkerItem).workerSessionId).toBe(worker.id);
  });
});

describe("delivered-input landmarks", () => {
  test("command-only delivery does not split an in-flight agent message", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("agent.message.delta", { text: "Checking " }),
      event("system.update.delivered", {
        members: [
          {
            id: "command",
            kind: "background_command_result",
            sourceId: "command-1",
            summary: "execCommand: completed successfully.",
            classification: "success",
          },
        ],
      }),
      event("agent.message.delta", { text: "the result." }),
    ]);
    expect(items).toMatchObject([
      { kind: "agent-message", text: "Checking the result.", streaming: true },
    ]);
  });

  test("omits background command receipts, including failed results, from the chat timeline", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("system.update.delivered", {
        members: [
          {
            id: "success",
            kind: "background_command_result",
            sourceId: "command-1",
            summary: "execCommand: completed successfully.",
            classification: "success",
          },
          {
            id: "failure",
            kind: "background_command_result",
            sourceId: "command-2",
            summary: "execCommand: failed.",
            classification: "failure",
          },
        ],
      }),
    ]);
    expect(items).toEqual([]);
  });

  test("keeps other updates in a batch without showing its command receipts", () => {
    reset();
    const items = buildTimeline(englishText, [
      event("system.update.delivered", {
        members: [
          {
            id: "command",
            kind: "background_command_result",
            sourceId: "command-1",
            summary: "execCommand: completed successfully.",
            classification: "success",
          },
          {
            id: "agent",
            kind: "agent_message",
            sourceId: "agent-1",
            summary: "Verification finished.",
            classification: "info",
          },
        ],
      }),
    ]);
    expect(items).toMatchObject([
      { kind: "machine-input-batch", members: [{ id: "agent", kind: "agent_message" }] },
    ]);
  });

  for (const kind of [
    "session_wait_timeout",
    "agent_message",
    "child_terminal_result",
    "child_progress",
  ] as const) {
    test(`${kind} stays visible between steps of the same completed turn`, () => {
      const groups = groupTimeline(
        englishText,
        buildTimeline(englishText, [
          event("agent.toolCall.created", {
            id: "before",
            name: "exec_command",
            arguments: { cmd: "bun run check" },
          }),
          event("agent.toolCall.output", { id: "before", output: "ok" }),
          event("system.update.delivered", {
            members: [
              {
                id: "update",
                kind,
                sourceId: "source",
                summary: "Result received",
                classification: "info",
              },
            ],
          }),
          event("agent.toolCall.created", {
            id: "after",
            name: "exec_command",
            arguments: { cmd: "bun run check" },
          }),
          event("agent.toolCall.output", { id: "after", output: "ok" }),
          event("agent.message.completed", { text: "Checked the result." }),
          event("turn.completed", {}),
        ]),
      );
      const boundary = groups.findIndex(
        (group) => group.kind === "item" && group.item.kind === "machine-input-batch",
      );
      expect(boundary).toBeGreaterThan(0);
      expect(groups.slice(boundary + 1).some((group) => group.kind === "turn")).toBe(true);
      expect(groups.filter((group) => group.kind === "turn")).toHaveLength(1);
    });
  }
});
