import { afterEach, describe, expect, test } from "bun:test";
import type { SessionTurn, TimelineAnnotation } from "@opengeni/sdk";
import { act } from "react";

import { SessionChrome } from "../src/components/session-chrome";
import {
  sessionChromeGoalPillExplanation,
  sessionChromeGoalPillLabel,
  sessionChromeGoalPillState,
  sessionChromeInitialActive,
  sessionChromeShouldOfferQueue,
} from "../src/components/session-chrome/goal-pill";
import { sessionChromeNeedsYouPresentation } from "../src/components/session-chrome/needs-you";
import { sessionChromeWaitPresentation } from "../src/components/session-chrome/waiting";
import { formatClockTime } from "../src/lib/clock-time";
import { sessionInputWait } from "../src/session-list-model";
import type { ComposerOptimisticMessage } from "../src/hooks/use-composer/operation-memory";
import type { ComposerState } from "../src/hooks/use-composer/types";
import type { UseGoalResult } from "../src/hooks/use-goal";
import type { UseTurnQueueResult } from "../src/hooks/use-turn-queue";
import { fakeTurn } from "./fake-client";
import { flush, registerDom, renderComponent, type RenderedComponent } from "./render-hook";
import { createOpenGeniText, OpenGeniMessagesProvider } from "../src/messages/runtime";

const englishText = createOpenGeniText();

registerDom();

let mounted: RenderedComponent | null = null;

test("queue navigation opens and focuses once, without stealing focus on refresh or reopening dismissal", async () => {
  const value = queue();
  const target = { turnId: value.queue[1]!.id, requestId: 1 };
  mounted = await renderComponent(<SessionChrome queue={value} queueFocusTarget={target} />);
  await flush(80);
  expect((document.activeElement as HTMLElement)?.dataset.queueTurnId).toBe(target.turnId);
  const other = document.createElement("button");
  document.body.append(other);
  other.focus();
  await mounted.rerender(
    <SessionChrome
      queue={{ ...value, queue: [...value.queue] }}
      queueFocusTarget={{ ...target }}
    />,
  );
  expect(document.activeElement).toBe(other);
  const chip = mounted.container.querySelector<HTMLButtonElement>(
    '[data-og-session-chrome-signal="queue"]',
  )!;
  await act(async () => chip.click());
  await flush(50);
  expectChromeCollapsed(mounted.container);
  await mounted.rerender(
    <SessionChrome queue={value} queueFocusTarget={{ ...target, requestId: 2 }} />,
  );
  await flush(80);
  expect((document.activeElement as HTMLElement)?.dataset.queueTurnId).toBe(target.turnId);
});

/** Collapsed chrome. Do not require the queue panel node to unmount — AnimatePresence may keep an exiting frame. */
function expectChromeCollapsed(container: HTMLElement) {
  expect(container.querySelector('[data-og-session-chrome-open="true"]')).toBeNull();
  expect(container.querySelector('[data-og-session-chrome-open="false"]')).not.toBeNull();
  const queueChip = container.querySelector('[data-og-session-chrome-signal="queue"]');
  if (queueChip) expect(queueChip.getAttribute("aria-expanded")).toBe("false");
}

afterEach(async () => {
  if (mounted) {
    const current = mounted;
    mounted = null;
    await current.unmount();
  }
  document.body.replaceChildren();
});

function composer(overrides: Partial<ComposerState> = {}): ComposerState {
  return {
    value: "",
    setValue: () => {},
    send: async () => true,
    steer: async () => true,
    sending: false,
    canSend: false,
    hasDraftContent: () => false,
    pause: async () => {},
    pausing: false,
    resume: async () => {},
    resumeScope: async () => {},
    resuming: false,
    draft: null,
    draftRevision: 0,
    draftLoading: false,
    draftSaving: false,
    draftConflict: null,
    applyDraft: () => {},
    reloadDraft: async () => {},
    resolveDraftConflict: async () => {},
    restoredResources: [],
    removeRestoredResource: () => {},
    error: null,
    clearError: () => {},
    ...overrides,
  };
}

function queue(overrides: Partial<UseTurnQueueResult> = {}): UseTurnQueueResult {
  return {
    snapshot: null,
    queue: [
      fakeTurn({
        id: "11111111-1111-4111-8111-111111111111",
        prompt: "first queued prompt",
      }),
      fakeTurn({
        id: "22222222-2222-4222-8222-222222222222",
        prompt: "second queued prompt",
      }),
    ],
    pendingInputs: [],
    pendingInputAttachment: null,
    effectiveControl: null,
    stoppingPreviousAttempt: false,
    loading: false,
    error: null,
    refresh: async () => {},
    moveTurn: async () => true,
    editTurn: async () => null,
    steerTurn: async () => true,
    removeTurn: async () => true,
    pendingByTurn: {},
    mutationFor: () => null,
    mutating: false,
    mutationError: null,
    clearMutationError: () => {},
    ...overrides,
    activePersonalConnections: overrides.activePersonalConnections ?? [],
  };
}

function pausedEffectiveControl(): NonNullable<UseTurnQueueResult["effectiveControl"]> {
  return {
    state: "paused",
    controlVersion: 4,
    controlEtag: "control-4",
    directState: "paused",
    primaryBlocker: null,
    additionalBlockerCount: 0,
    blockers: [],
    resumeOptions: [],
    override: null,
    settlement: {
      state: "stopping",
      attemptCount: 1,
      interruptionPendingCount: 0,
      quiescencePendingCount: 1,
    },
  };
}

function pendingInput(): UseTurnQueueResult["pendingInputs"][number] {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    sessionId: "44444444-4444-4444-8444-444444444444",
    kind: "agent_message",
    classification: "info",
    sourceId: "55555555-5555-4555-8555-555555555555",
    summary: "Child finished Linear sync",
    createdAt: "2026-07-31T11:00:00.000Z",
  };
}

function goal(overrides: Partial<UseGoalResult["goal"]> = {}): UseGoalResult {
  const record = {
    id: "66666666-6666-4666-8666-666666666666",
    accountId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    workspaceId: "11111111-1111-4111-8111-111111111111",
    sessionId: "22222222-2222-4222-8222-222222222222",
    status: "active" as const,
    text: "Ship the session chrome",
    successCriteria: "Production uses SessionChrome",
    evidence: null,
    rationale: null,
    pausedReason: null,
    createdBy: "api" as const,
    version: 1,
    objectiveRevision: 1,
    mutationPolicy: "preserve_intent" as const,
    autoContinuations: 2,
    noProgressStreak: 0,
    maxAutoContinuations: null,
    metadata: {},
    continuation: {
      state: "running" as const,
      reason: "goal_turn_running" as const,
      wakeRevision: 1,
      observedRevision: 1,
      nextAttemptAt: null,
      lastError: null,
    },
    createdAt: "2026-07-31T06:00:00.000Z",
    updatedAt: "2026-07-31T12:00:00.000Z",
    ...overrides,
    rootConstraints: overrides?.rootConstraints ?? [],
  };
  return {
    goal: record,
    isActive: record.status === "active",
    isPaused: record.status === "paused",
    isCompleted: record.status === "completed",
    loading: false,
    error: null,
    refresh: async () => {},
    pause: async () => record,
    resume: async () => record,
    clearGoal: async () => {},
    deleteGoal: async () => {},
    updating: false,
    mutationError: null,
    clearMutationError: () => {},
  };
}

describe("sessionChromeGoalPillState", () => {
  test("waits for other session work while preserving goal and session blockers", () => {
    const continuation = {
      state: "blocked" as const,
      reason: "system_work_pending" as const,
      wakeRevision: 2,
      observedRevision: 1,
      nextAttemptAt: null,
      lastError: null,
    };
    expect(sessionChromeGoalPillState("active", continuation, "running")).toBe("waiting");
    expect(sessionChromeGoalPillState("active", { ...continuation, state: "scheduled" })).toBe(
      "scheduled",
    );
    expect(sessionChromeGoalPillState("completed", continuation, "running")).toBe("completed");
    expect(sessionChromeGoalPillState("paused", continuation, "running")).toBe("paused");
    expect(sessionChromeGoalPillState("active", continuation, "failed")).toBe("session_failed");
    // A failure pause in a chat that failure stopped continues through the
    // chat, not goal Resume; other pauses keep their own state.
    expect(
      sessionChromeGoalPillState("paused", continuation, "failed", "continuation_failed"),
    ).toBe("session_failed");
    expect(sessionChromeGoalPillState("paused", continuation, "failed", "user_pause")).toBe(
      "paused",
    );
    expect(sessionChromeGoalPillState("paused", continuation, "idle", "continuation_failed")).toBe(
      "paused",
    );
    for (const reason of [
      "approval_required",
      "provider_backpressure",
      "session_cancelled",
    ] as const) {
      expect(sessionChromeGoalPillState("active", { ...continuation, reason })).toBe("blocked");
    }
    expect(
      sessionChromeGoalPillState("active", {
        ...continuation,
        state: "invariant_broken",
        reason: "missing_obligation",
      }),
    ).toBe("invariant_broken");
  });

  test("maps continuation projection to pill states", () => {
    expect(sessionChromeGoalPillState("completed", null)).toBe("completed");
    expect(sessionChromeGoalPillState("paused", null)).toBe("paused");
    expect(sessionChromeGoalPillState("active", null)).toBe("invariant_broken");
    expect(
      sessionChromeGoalPillState("active", {
        state: "running",
        reason: "goal_turn_running",
        wakeRevision: 1,
        observedRevision: 1,
        nextAttemptAt: null,
        lastError: null,
      }),
    ).toBe("pursuing");
    expect(
      sessionChromeGoalPillState("active", {
        state: "running",
        reason: "human_turn_running",
        wakeRevision: 1,
        observedRevision: 1,
        nextAttemptAt: null,
        lastError: null,
      }),
    ).toBe("waiting");
    expect(
      sessionChromeGoalPillState("active", {
        state: "blocked",
        reason: "human_turn_running",
        wakeRevision: 1,
        observedRevision: 1,
        nextAttemptAt: null,
        lastError: null,
      }),
    ).toBe("waiting");
    expect(
      sessionChromeGoalPillState("active", {
        state: "blocked",
        reason: "workstream_paused",
        wakeRevision: 1,
        observedRevision: 1,
        nextAttemptAt: null,
        lastError: null,
      }),
    ).toBe("held");
    // An agent-declared wait_for_input hold shares the Held pill: the goal is
    // deliberately waiting for child results / external input until a deadline.
    expect(
      sessionChromeGoalPillState("active", {
        state: "blocked",
        reason: "held_for_input",
        wakeRevision: 2,
        observedRevision: 1,
        nextAttemptAt: "2026-01-01T00:00:00.000Z",
        lastError: null,
      }),
    ).toBe("held");
    // Idle backoff between consecutive no-input continuations is ordinary
    // scheduled work with a known next-attempt time, not a blocked goal.
    expect(
      sessionChromeGoalPillState("active", {
        state: "scheduled",
        reason: "backoff_pending",
        wakeRevision: 2,
        observedRevision: 1,
        nextAttemptAt: "2026-01-01T00:00:00.000Z",
        lastError: null,
      }),
    ).toBe("scheduled");
  });
});

describe("session chrome idle queue offer", () => {
  test("opens an authoritative idle queue on first paint", () => {
    expect(
      sessionChromeInitialActive({
        defaultActive: null,
        authoritativeQueuedCount: 1,
      }),
    ).toBe("queue");
  });

  test("keeps first paint closed without an authoritative queue", () => {
    expect(
      sessionChromeInitialActive({
        defaultActive: null,
        authoritativeQueuedCount: 0,
      }),
    ).toBeNull();
  });

  test("does not steal a host-chosen default segment", () => {
    expect(
      sessionChromeInitialActive({
        defaultActive: "goal",
        authoritativeQueuedCount: 2,
      }),
    ).toBe("goal");
  });

  test("offers when idle, uncontrolled, and occupied", () => {
    expect(
      sessionChromeShouldOfferQueue({
        controlled: false,
        active: null,
        activityOpen: false,
        authoritativeQueuedCount: 1,
        suppressed: false,
      }),
    ).toBe(true);
  });

  test("does not steal an already-open segment", () => {
    expect(
      sessionChromeShouldOfferQueue({
        controlled: false,
        active: "goal",
        activityOpen: false,
        authoritativeQueuedCount: 1,
        suppressed: false,
      }),
    ).toBe(false);
  });

  test("does not re-offer after an explicit queue close", () => {
    expect(
      sessionChromeShouldOfferQueue({
        controlled: false,
        active: null,
        activityOpen: false,
        authoritativeQueuedCount: 1,
        suppressed: true,
      }),
    ).toBe(false);
  });

  test("does not offer when the host controls the segment", () => {
    expect(
      sessionChromeShouldOfferQueue({
        controlled: true,
        active: null,
        activityOpen: false,
        authoritativeQueuedCount: 1,
        suppressed: false,
      }),
    ).toBe(false);
  });
});

describe("SessionChrome", () => {
  test("hides when there are no signals", async () => {
    mounted = await renderComponent(<SessionChrome queue={queue({ queue: [] })} />);
    expect(mounted.container.querySelector("[data-og-session-chrome]")).toBeNull();
  });

  test("groups incoming and agents behind activity while queue and goal remain visible", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ pendingInputs: [pendingInput()] })}
        composer={composer()}
        goal={goal()}
        agentsSignal={{ count: 2, detail: "1 running", tone: "running" }}
        agentsPanel={<div data-testid="agents-body">agents</div>}
      />,
    );
    const root = mounted.container.querySelector("[data-og-session-chrome]");
    expect(root).not.toBeNull();
    expect(
      mounted.container.querySelector('[data-og-session-chrome-signal="incoming"]'),
    ).toBeNull();
    expect(
      mounted.container.querySelector('[data-og-session-chrome-signal="queue"]'),
    ).not.toBeNull();
    expect(
      mounted.container.querySelector('[data-og-session-chrome-signal="goal"]'),
    ).not.toBeNull();
    expect(mounted.container.querySelector('[data-og-session-chrome-signal="agents"]')).toBeNull();
    expect(mounted.container.querySelector('[aria-label="Session activity"]')).not.toBeNull();
  });

  test("presents queued realtime work as voice instead of leaking agent context", async () => {
    const transcript = "Find the LangFuse repository";
    const prompt = [
      "<realtime_delegation>",
      `  <input>${transcript}</input>`,
      "  <transcript_delta>user: please do that too</transcript_delta>",
      "</realtime_delegation>",
    ].join("\n");
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({
          queue: [
            fakeTurn({
              prompt,
              metadata: {
                realtimeDelegation: { inputTranscript: transcript },
              },
            }),
          ],
        })}
        composer={composer()}
      />,
    );

    const queueChip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="queue"]',
    );
    expect(queueChip?.textContent).toContain("1\u00a0queued");
    expect(queueChip?.textContent).not.toContain("realtime_delegation");
    expect(queueChip?.querySelector(".lucide-audio-lines")).not.toBeNull();

    const panel = mounted.container.querySelector('[data-og-session-chrome-panel="queue"]');
    expect(panel?.textContent).toContain(transcript);
    expect(panel?.textContent).not.toContain("realtime_delegation");
  });

  test("host queue read-only hides edits, removal and reordering without disabling Steer", async () => {
    const steered: string[] = [];
    mounted = await renderComponent(
      <SessionChrome
        queueReadOnly
        queue={queue({
          steerTurn: async (id) => {
            steered.push(id);
            return true;
          },
        })}
        composer={composer()}
      />,
    );
    await flush(250);
    const panel = mounted.container.querySelector('[data-og-session-chrome-panel="queue"]')!;
    expect(panel.textContent).toContain("second queued prompt");
    const rows = panel.querySelectorAll("[data-queue-turn-id]");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const buttons = [...row.querySelectorAll<HTMLButtonElement>("button")];
      expect(buttons.map((button) => button.dataset.analyticsAction)).toEqual(["steer"]);
    }
    const first = rows[0]!;
    const steer = first.querySelector<HTMLButtonElement>('button[data-analytics-action="steer"]')!;
    expect(steer.disabled).toBe(false);
    await act(async () => steer.click());
    expect(steered).toEqual([first.getAttribute("data-queue-turn-id")!]);
  });

  test("keeps accepted Steer out of queue chrome", async () => {
    const steeringTurn = fakeTurn({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      prompt: "Focus on the authentication failure first",
      position: 0,
      metadata: { delivery: "steer" },
    });
    const laterTurn = fakeTurn({
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      prompt: "Then update the documentation",
      position: 1,
    });
    mounted = await renderComponent(
      <SessionChrome queue={queue({ queue: [steeringTurn, laterTurn] })} composer={composer()} />,
    );

    const queueChip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="queue"]',
    );
    expect(
      mounted.container.querySelector('[data-og-session-chrome-signal="steering"]'),
    ).toBeNull();
    expect(queueChip?.textContent).toContain("1\u00a0queued");
    const queuePanel = mounted.container.querySelector('[data-og-session-chrome-panel="queue"]');
    expect(queuePanel?.textContent).toContain("Then update the documentation");
    expect(queuePanel?.textContent).not.toContain("Focus on the authentication failure first");
  });

  test("does not manufacture chrome for an optimistic Steer", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [] })}
        composer={composer({
          sending: true,
          steering: {
            phase: "submitting",
            text: "Use the smaller patch",
            clientEventId: "client-steer-1",
            triggerEventId: null,
            turnId: null,
          },
        })}
      />,
    );

    expect(
      mounted.container.querySelector('[data-og-session-chrome-signal="steering"]'),
    ).toBeNull();
    expect(mounted.container.querySelector('[data-og-session-chrome-signal="queue"]')).toBeNull();
  });

  test("one Send: waiting messages without Queue or Steer words or Steer actions", async () => {
    // The prompts are the person's own words; only the chrome must avoid the queue and Steer.
    const words = (root: HTMLElement) =>
      [
        root.textContent ?? "",
        ...[...root.querySelectorAll("*")].flatMap((node) =>
          ["aria-label", "title", "data-og-tip"].map((name) => node.getAttribute(name) ?? ""),
        ),
      ]
        .join(" ")
        .replaceAll("first queued prompt", "")
        .replaceAll("second queued prompt", "");
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ effectiveControl: { ...pausedEffectiveControl(), settlement: null } })}
        composer={composer({ busySend: "steer", singleSend: true })}
      />,
    );
    const chip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="queue"]',
    )!;
    expect(chip.textContent).toContain("2\u00a0waiting");
    expect(mounted.container.querySelector('[data-analytics-action="steer"]')).toBeNull();
    expect(words(mounted.container)).not.toMatch(/queue|steer/i);
    await act(async () => chip.click());
    await flush(50);
    expect(mounted.container.textContent).toContain("second queued prompt");
    expect(mounted.container.querySelector('[data-analytics-action="steer"]')).toBeNull();
    expect(words(mounted.container)).not.toMatch(/queue|steer/i);
  });

  test("lands an optimistic Send in the queue instead of chat chrome", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [] })}
        composer={composer({
          optimisticMessages: [
            {
              clientEventId: "client-send-queued-1",
              delivery: "send",
              destination: "queue",
              text: "Run this after the current task",
              annotations: [],
              resources: [],
              occurredAt: new Date().toISOString(),
              state: "sending",
            },
          ],
        })}
      />,
    );

    expect(
      mounted.container.querySelector('[data-og-session-chrome-signal="queue"]')?.textContent,
    ).toContain("1\u00a0queued");
    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="queue"]')
        ?.click();
    });
    expect(
      mounted.container.querySelector("[data-optimistic-queue-message]")?.textContent,
    ).toContain("Run this after the current task");
    expect(
      mounted.container.querySelector('[data-og-session-chrome-signal="steering"]'),
    ).toBeNull();
  });

  test("a live queued Send marks the stable queue chip without opening or moving the drawer", async () => {
    mounted = await renderComponent(
      <SessionChrome queue={queue({ queue: [] })} composer={composer()} />,
    );

    await mounted.rerender(
      <SessionChrome
        queue={queue({ queue: [] })}
        composer={composer({
          optimisticMessages: [
            {
              clientEventId: "client-send-arrival-1",
              delivery: "send",
              destination: "queue",
              text: "Run after the active turn",
              annotations: [],
              resources: [],
              occurredAt: new Date().toISOString(),
              state: "sending",
            },
          ],
        })}
      />,
    );

    expect(
      mounted.container.querySelector('[data-og-session-chrome-signal="queue"]')?.textContent,
    ).toContain("1\u00a0queued");
    expect(mounted.container.querySelector('[data-og-session-chrome-open="false"]')).not.toBeNull();
    expect(mounted.container.querySelector('[data-og-session-chrome-panel="queue"]')).toBeNull();
    expect(
      mounted.container.querySelector('[data-testid="session-chrome-queue-arrival"]'),
    ).not.toBeNull();
  });

  test("stops animating once an optimistic queue placement is confirmed", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [] })}
        composer={composer({
          optimisticMessages: [
            {
              clientEventId: "client-send-confirmed-1",
              delivery: "send",
              destination: "queue",
              text: "Confirmed queued work",
              annotations: [],
              resources: [],
              occurredAt: new Date().toISOString(),
              state: "queued",
            },
          ],
        })}
      />,
    );

    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="queue"]')
        ?.click();
    });
    const row = mounted.container.querySelector("[data-optimistic-queue-message]");
    expect(row?.textContent).toContain("Queued");
    expect(row?.querySelector(".animate-og-spin")).toBeNull();
  });

  test("surfaces and retries an empty authoritative queue load failure", async () => {
    let refreshCalls = 0;
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({
          queue: [],
          error: new Error("gateway timeout"),
          refresh: async () => {
            refreshCalls += 1;
          },
        })}
        composer={composer()}
      />,
    );

    const chip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="queue"]',
    );
    expect(chip?.textContent).toContain("Queue needs attention");
    await act(async () => chip?.click());
    const panel = mounted.container.querySelector('[data-og-session-chrome-panel="queue"]');
    expect(panel?.textContent).toContain("Queue unavailable");
    await act(async () => {
      Array.from(panel?.querySelectorAll("button") ?? [])
        .find((button) => button.textContent === "Retry")
        ?.click();
    });
    expect(refreshCalls).toBe(1);
  });

  test("keeps an empty queue mutation failure visible until dismissed", async () => {
    let dismissed = 0;
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({
          queue: [],
          mutationError: new Error("outcome unknown"),
          clearMutationError: () => {
            dismissed += 1;
          },
        })}
        composer={composer()}
      />,
    );

    const chip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="queue"]',
    );
    expect(chip?.textContent).toContain("Queue needs attention");
    await act(async () => chip?.click());
    const panel = mounted.container.querySelector('[data-og-session-chrome-panel="queue"]');
    expect(panel?.textContent).toContain("Not confirmed");
    await act(async () => {
      Array.from(panel?.querySelectorAll("button") ?? [])
        .find((button) => button.textContent === "Dismiss")
        ?.click();
    });
    expect(dismissed).toBe(1);
  });

  test("retires the optimistic queue row once an authoritative snapshot passes its receipt", async () => {
    const effectiveControl = pausedEffectiveControl();
    const optimisticMessages: NonNullable<ComposerState["optimisticMessages"]> = [
      {
        clientEventId: "client-send-started-1",
        delivery: "send",
        destination: "queue",
        turnId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        appliedQueueVersion: 4,
        text: "This turn has already started",
        annotations: [],
        resources: [],
        occurredAt: new Date().toISOString(),
        state: "queued",
      },
    ];
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [], effectiveControl })}
        composer={composer({ optimisticMessages })}
      />,
    );
    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="queue"]')
        ?.click();
    });
    expect(mounted.container.querySelector("[data-optimistic-queue-message]")).not.toBeNull();

    await mounted.rerender(
      <SessionChrome
        queue={queue({
          snapshot: {
            version: 4,
            effectiveControl,
            stoppingPreviousAttempt: false,
            items: [],
            pendingInputs: [],
            pendingInputAttachment: null,
            activePersonalConnections: [],
          },
          queue: [],
          effectiveControl,
        })}
        composer={composer({ optimisticMessages })}
      />,
    );

    expect(mounted.container.querySelector('[data-og-session-chrome-signal="queue"]')).toBeNull();
    expect(mounted.container.querySelector("[data-optimistic-queue-message]")).toBeNull();
  });

  test("shows accepted Steer as stopping while physical quiescence is pending", async () => {
    const steeringTurn = fakeTurn({
      prompt: "Use the corrected digest",
      metadata: { delivery: "steer" },
    });
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [steeringTurn], stoppingPreviousAttempt: true })}
        composer={composer()}
      />,
    );

    expect(
      mounted.container.querySelector('[data-og-session-chrome-signal="steering"]'),
    ).toBeNull();
    expect(
      mounted.container.querySelector('[data-testid="session-chrome-stopping"]')?.textContent,
    ).toContain("Previous work stopping");
    expect(mounted.container.querySelector('[data-og-session-chrome-panel="steering"]')).toBeNull();
  });

  test("shows an accepted composer Steer receipt before the queue refresh arrives", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [], stoppingPreviousAttempt: false })}
        composer={composer({
          stoppingAttempt: "previous",
          steering: {
            phase: "accepted",
            text: "Use the corrected digest",
            clientEventId: "client-steer-2",
            triggerEventId: "event-steer-2",
            turnId: "11111111-1111-4111-8111-111111111111",
            stoppingPreviousAttempt: true,
          },
        })}
      />,
    );

    expect(
      mounted.container.querySelector('[data-testid="session-chrome-stopping"]')?.textContent,
    ).toContain("Previous work stopping");
    expect(
      mounted.container.querySelector('[data-og-session-chrome-signal="steering"]'),
    ).toBeNull();
  });

  test("shows a Pause receipt as stopping current work before the queue refresh arrives", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [], stoppingPreviousAttempt: false })}
        composer={composer({ stoppingAttempt: "current" })}
      />,
    );

    expect(
      mounted.container.querySelector('[data-testid="session-chrome-stopping"]')?.textContent,
    ).toContain("Current work stopping");
    expect(mounted.container.querySelector('[data-og-session-chrome-panel="steering"]')).toBeNull();
  });

  test("keeps the stopping status on one line beside Activity at the rail's end", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [] })}
        composer={composer({ stoppingAttempt: "current" })}
        commandsCount={2}
        commandsPanel={<div />}
      />,
    );

    const stopping = mounted.container.querySelector<HTMLElement>(
      '[data-testid="session-chrome-stopping"]',
    )!;
    const activity = mounted.container.querySelector<HTMLElement>(
      '[aria-label="Session activity"]',
    )!;
    // A crowded rail clips its end, and wrapping would grow the row: the status
    // takes the free space just before Activity and truncates instead of wrapping.
    expect(stopping.nextElementSibling).toBe(activity);
    expect(stopping.className).toContain("ml-auto");
    expect(stopping.className).toContain("whitespace-nowrap");
    expect(stopping.getAttribute("title")).toBe("Current work stopping");
    expect(activity.className).not.toContain("ml-auto");
  });

  test("shows stopping even when no Steer is queued", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({
          queue: [],
          stoppingPreviousAttempt: true,
          effectiveControl: pausedEffectiveControl(),
        })}
      />,
    );

    expect(
      mounted.container.querySelector('[data-testid="session-chrome-stopping"]')?.textContent,
    ).toContain("Current work stopping");
    expect(mounted.container.querySelector('[data-og-session-chrome-panel="steering"]')).toBeNull();
  });

  test.each([
    { replace: false, succeeds: true },
    { replace: true, succeeds: true },
    { replace: false, succeeds: false },
    { replace: true, succeeds: false },
  ])(
    "queue actions hand focus back only after successful checkout: %j",
    async ({ replace, succeeds }) => {
      const calls: string[] = [];
      const appliedDrafts: Array<NonNullable<ComposerState["draft"]>> = [];
      const checkedOut: NonNullable<ComposerState["draft"]> = {
        revision: 3,
        text: "first queued prompt",
        resources: [],
        model: "model-x",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sourceTurnId: "11111111-1111-4111-8111-111111111111",
        sourceTurnVersion: 1,
        updatedAt: new Date().toISOString(),
      };
      const q = queue({
        removeTurn: async (turnId) => {
          calls.push(`remove:${turnId}`);
          return true;
        },
        steerTurn: async (turnId) => {
          calls.push(`steer:${turnId}`);
          return true;
        },
        moveTurn: async (turnId, before) => {
          calls.push(`move:${turnId}:${before ?? "null"}`);
          return true;
        },
        editTurn: async (turnId) => {
          calls.push(`edit:${turnId}`);
          return succeeds ? checkedOut : null;
        },
      });
      mounted = await renderComponent(
        <SessionChrome
          queue={q}
          composer={composer({
            hasDraftContent: () => replace,
            applyDraft: (draft) => {
              appliedDrafts.push(draft);
              calls.push("apply-draft");
            },
          })}
          onComposerFocus={() => calls.push("focus-composer")}
        />,
      );

      const queueChip = mounted.container.querySelector<HTMLButtonElement>(
        '[data-og-session-chrome-signal="queue"]',
      );
      expect(queueChip).not.toBeNull();
      expect(
        mounted.container.querySelector('[data-og-session-chrome-panel="queue"]'),
      ).not.toBeNull();
      expect(
        mounted.container.querySelector('[data-og-session-chrome-open="true"]'),
      ).not.toBeNull();

      const remove = mounted.container.querySelector<HTMLButtonElement>(
        '[aria-label="Remove queued prompt 1"]',
      );
      const steer = mounted.container.querySelector<HTMLButtonElement>(
        '[aria-label="Steer queued prompt 1"]',
      );
      const edit = mounted.container.querySelector<HTMLButtonElement>(
        '[aria-label="Edit queued prompt 1"]',
      );
      const moveDown = mounted.container.querySelector<HTMLButtonElement>(
        '[aria-label="Move queued prompt 1\u00a0down"]',
      );
      expect(remove).not.toBeNull();
      expect(steer).not.toBeNull();
      expect(edit).not.toBeNull();
      expect(moveDown).not.toBeNull();
      expect(steer?.disabled).toBe(true);

      // The optimistic→authoritative row handoff must settle before pointer
      // actions become available; otherwise a press can be lost on DOM replace.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 260));
      });
      expect(steer?.disabled).toBe(false);

      await act(async () => {
        steer?.click();
        remove?.click();
        edit?.click();
        moveDown?.click();
      });
      if (replace) {
        expect(calls).not.toContain("focus-composer");
        expect(calls).not.toContain("apply-draft");
        const keep = Array.from(mounted.container.querySelectorAll("button")).find(
          (button) => button.textContent === "Keep current draft",
        );
        await act(async () => keep!.click());
        expect(calls).not.toContain("focus-composer");
        await act(async () => edit!.click());
        const confirm = Array.from(mounted.container.querySelectorAll("button")).find(
          (button) => button.textContent === "Replace and edit",
        );
        await act(async () => confirm!.click());
      }
      expect(calls).toContain("steer:11111111-1111-4111-8111-111111111111");
      expect(calls).toContain("remove:11111111-1111-4111-8111-111111111111");
      expect(calls).toContain("edit:11111111-1111-4111-8111-111111111111");
      expect(appliedDrafts).toEqual(succeeds ? [checkedOut] : []);
      if (succeeds) expect(calls.slice(-2)).toEqual(["apply-draft", "focus-composer"]);
      else expect(calls).not.toContain("focus-composer");
      expect(
        calls.some((entry) => entry.startsWith("move:11111111-1111-4111-8111-111111111111:")),
      ).toBe(true);
    },
  );

  test("explains pending child receipts and opens only their typed source", async () => {
    const childId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const opened: string[] = [];
    const inputs = [
      {
        ...pendingInput(),
        id: "pending-1",
        kind: "child_terminal_result" as const,
        sourceId: childId,
        summary: "Waiting for CI.",
      },
      {
        ...pendingInput(),
        id: "pending-2",
        kind: "child_terminal_result" as const,
        sourceId: childId,
        summary: "PR merged; parent has not consumed this result.",
      },
      { ...pendingInput(), id: "pending-3", sourceId: childId },
      {
        ...pendingInput(),
        id: "pending-4",
        kind: "child_terminal_result" as const,
        sourceId: "invalid",
      },
    ];
    mounted = await renderComponent(
      <SessionChrome
        readOnly
        defaultActive="incoming"
        queue={queue({ queue: [], pendingInputs: inputs })}
        onOpenSession={(id) => opened.push(id)}
      />,
    );
    expect(mounted.container.textContent).toContain("Waiting to be included in an agent turn.");
    const panel = mounted.container.querySelector('[data-og-session-chrome-panel="incoming"]')!;
    const links = [...panel.querySelectorAll("button")].filter(
      (button) => button.textContent === "View session",
    );
    // Typed child receipts and the agent message (sent by that session) link;
    // an untyped source never does.
    expect(links).toHaveLength(3);
    await act(async () => {
      for (const link of links) link.click();
    });
    expect(opened).toEqual([childId, childId, childId]);
    expect(panel.textContent).toContain(inputs[1]!.summary);
    expect(panel.querySelectorAll("li")).toHaveLength(4);
  });

  test("background command results arrive as one incoming row", async () => {
    const dismissed: string[] = [];
    const lost = (index: number) => ({
      ...pendingInput(),
      id: `lost-${index}`,
      kind: "background_command_result" as const,
      classification: "failure" as const,
      summary: `\`job-${index}\` is no longer running because its sandbox was shut down or lost; whether it finished is unknown. Check its effects before running it again.`,
    });
    const inputs = [pendingInput(), ...Array.from({ length: 35 }, (_, index) => lost(index))];
    mounted = await renderComponent(
      <SessionChrome
        defaultActive="incoming"
        queue={queue({ queue: [], pendingInputs: inputs })}
        onDismissIncoming={(id) => {
          dismissed.push(id);
        }}
      />,
    );
    const panel = mounted.container.querySelector('[data-og-session-chrome-panel="incoming"]')!;
    expect(panel.querySelectorAll("li")).toHaveLength(2);
    expect(panel.textContent).toContain(
      "35\u00a0background commands are no longer running because their sandbox was shut down or lost.",
    );
    expect(panel.textContent).not.toContain("job-3");
    const dismissAll = panel.querySelector<HTMLButtonElement>(
      '[aria-label="Dismiss incoming command results"]',
    );
    await act(async () => {
      dismissAll?.click();
    });
    expect(dismissed).toHaveLength(35);
  });

  test("ordinary command results keep their own rows", async () => {
    const result = (index: number, summary: string) => ({
      ...pendingInput(),
      id: `result-${index}`,
      kind: "background_command_result" as const,
      classification: "failure" as const,
      summary,
    });
    mounted = await renderComponent(
      <SessionChrome
        defaultActive="incoming"
        queue={queue({
          queue: [],
          pendingInputs: [
            result(1, "bun test: exited with code 1."),
            result(2, "bun build: completed successfully."),
          ],
        })}
      />,
    );
    const panel = mounted.container.querySelector('[data-og-session-chrome-panel="incoming"]')!;
    expect(panel.querySelectorAll("li")).toHaveLength(2);
    expect(panel.textContent).toContain("bun test: exited with code 1.");
  });

  test("inbox dismiss action appears when onDismissIncoming is provided", async () => {
    const dismissed: string[] = [];
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [], pendingInputs: [pendingInput()] })}
        onDismissIncoming={(id) => {
          dismissed.push(id);
        }}
      />,
    );
    const chip = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Session activity"]',
    );
    await act(async () => {
      chip?.click();
    });
    const dismiss = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Dismiss incoming Update"]',
    );
    expect(dismiss).not.toBeNull();
    await act(async () => {
      dismiss?.click();
    });
    expect(dismissed).toEqual(["33333333-3333-4333-8333-333333333333"]);
  });

  test("a worker that can't start is not labelled as one with a question", async () => {
    const asks = { ...pendingInput(), kind: "child_requires_action" as const };
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({
          queue: [],
          pendingInputs: [
            { ...asks, id: "asks", summary: "Worker w is blocked and needs input." },
            { ...asks, id: "blocked", summary: "Worker w can't start: it needs approval." },
          ],
        })}
      />,
    );
    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[aria-label="Session activity"]')
        ?.click();
    });
    const rows = [...mounted.container.querySelectorAll("li")].map((row) => row.textContent);
    expect(rows[0]).toStartWith("Child needs input");
    expect(rows[1]).toStartWith("Child can't start");
  });

  test("segment switches keep the panel shell and drop native title tooltips", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ pendingInputs: [pendingInput()] })}
        composer={composer()}
        goal={goal()}
        agentsSignal={{ count: 1, detail: "running" }}
        agentsPanel={<div data-testid="agents-body">agents</div>}
      />,
    );

    const goalChip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="goal"]',
    );
    const queueChip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="queue"]',
    );
    expect(goalChip).not.toBeNull();
    expect(queueChip).not.toBeNull();

    await act(async () => {
      goalChip?.click();
    });
    const shell = mounted.container.querySelector("[data-og-session-chrome-panel-shell]");
    expect(shell).not.toBeNull();
    expect(mounted.container.querySelector('[data-og-session-chrome-panel="goal"]')).not.toBeNull();
    expect(mounted.container.querySelector('[data-og-session-chrome-open="true"]')).not.toBeNull();

    await act(async () => {
      queueChip?.click();
    });
    expect(mounted.container.querySelector("[data-og-session-chrome-panel-shell]")).toBe(shell);
    expect(
      mounted.container.querySelector('[data-og-session-chrome-panel="queue"]'),
    ).not.toBeNull();
    expect(mounted.container.querySelector('[data-og-session-chrome-open="true"]')).not.toBeNull();

    const remove = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Remove queued prompt 1"]',
    );
    expect(remove).not.toBeNull();
    expect(remove?.getAttribute("title")).toBeNull();
    expect(remove?.getAttribute("data-slot")).toBe("tooltip-trigger");

    const steer = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Steer queued prompt 1"]',
    );
    expect(steer).not.toBeNull();
    expect(steer?.getAttribute("data-slot")).toBe("tooltip-trigger");

    // Truncated prompt / signal chips stay tip-free; only icon actions use Tooltip.
    const prompt = mounted.container.querySelector('[data-og-session-chrome-panel="queue"] p');
    expect(prompt?.closest('[data-slot="tooltip-trigger"]')).toBeNull();
    expect(queueChip?.getAttribute("data-slot")).not.toBe("tooltip-trigger");
  });

  test("the activity button closes the expanded agents panel", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({
          queue: [
            fakeTurn({
              prompt: "Queued prompt that should wrap on a narrow rail",
            }),
          ],
        })}
        composer={composer()}
        goal={goal()}
        agentsSignal={{ count: 15, detail: "Idle" }}
        defaultActive="agents"
      />,
    );
    const activity = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Session activity"]',
    );
    expect(activity?.getAttribute("aria-expanded")).toBe("true");
    await act(async () => activity?.click());
    expect(activity?.getAttribute("aria-expanded")).toBe("false");
    // Other chips stay free of a close glyph.
    const queueChip = mounted.container.querySelector('[data-og-session-chrome-signal="queue"]');
    expect(queueChip?.querySelector('[data-testid="session-chrome-close"]')).toBeNull();
  });

  test("caps expanded panel height so long agents/queue lists scroll inside", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [] })}
        agentsSignal={{ count: 29, detail: "5 paused", tone: "waiting" }}
        agentsPanel={
          <ul data-testid="agents-body">
            {Array.from({ length: 29 }, (_, index) => (
              <li key={index}>agent {index + 1}</li>
            ))}
          </ul>
        }
      />,
    );
    const agentsChip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="agents"]',
    );
    await act(async () => {
      agentsChip?.click();
    });
    const body = mounted.container.querySelector<HTMLElement>(
      "[data-og-session-chrome-panel-shell] > div > div",
    );
    expect(body).not.toBeNull();
    expect(body?.style.maxHeight).toBe("var(--og-session-chrome-panel-max-height)");
    expect(body?.className).toContain("overflow-y-auto");
  });
});

/*
 * On a phone (11 Dec 2026) the Goal chip and Activity took a row of their own
 * above the composer. With `floatingSignals` they float as pills over the
 * conversation's bottom edge; the wait, the queue and every panel stay in the
 * row.
 */
describe("SessionChrome on a phone", () => {
  const agentsSignal = { count: 46, detail: "3 running", tone: "running" as const };
  const lane = (container: HTMLElement) =>
    container.querySelector<HTMLElement>("[data-og-session-chrome-floating]");

  test("the goal and Activity float over the conversation while the queue keeps its row", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue()}
        composer={composer()}
        goal={goal()}
        agentsSignal={agentsSignal}
        agentsPanel={<div data-testid="agents-body">agents</div>}
        floatingSignals
      />,
    );
    const floating = lane(mounted.container)!;
    expect(floating).not.toBeNull();
    // Out of the row's flow, just above it, and only the pills take touches.
    // 7px up: where the chips sat in their own row, never higher.
    expect(floating.className).toContain("absolute");
    expect(floating.className).toContain("bottom-full");
    expect(floating.className.split(" ")).toContain("mb-1.75");
    expect(floating.className).toContain("pointer-events-none");
    const goalChip = floating.querySelector<HTMLElement>('[data-og-session-chrome-signal="goal"]');
    const activity = floating.querySelector<HTMLElement>('[aria-label="Session activity"]');
    expect(goalChip).not.toBeNull();
    expect(activity).not.toBeNull();
    expect(goalChip!.closest('[role="group"]')!.className).toContain("pointer-events-auto");
    expect(activity!.className).toContain("pointer-events-auto");
    // 32px pills like the jump buttons (the goal's 30px button inside its 1px
    // pill border), with 7px of invisible margin: 44px targets.
    expect(goalChip!.className).toContain("min-h-7.5");
    expect(goalChip!.className).not.toContain("min-h-8");
    expect(goalChip!.className).toContain("pointer-coarse:before:-inset-y-[7px]");
    expect(goalChip!.closest('[role="group"]')!.className).toContain("border");
    expect(activity!.className).toContain("min-h-8");
    expect(activity!.className).toContain("min-w-8");
    expect(activity!.className).toContain("pointer-coarse:before:-inset-[7px]");
    // A circle like the jump buttons, not a wider oval on touch screens.
    expect(activity!.className).not.toContain("pointer-coarse:min-w-11");
    // Both show keyboard focus on their pill.
    expect(goalChip!.className).toContain("focus-visible:ring-2");
    expect(activity!.className).toContain("focus-visible:ring-2");

    const rail = mounted.container.querySelector<HTMLElement>("[data-og-session-chrome-rail]")!;
    expect(rail).not.toBeNull();
    expect(rail.querySelector('[data-og-session-chrome-signal="queue"]')).not.toBeNull();
    expect(rail.querySelector('[data-og-session-chrome-signal="goal"]')).toBeNull();
    expect(rail.querySelector('[aria-label="Session activity"]')).toBeNull();
    expect(
      mounted.container.querySelectorAll('[data-og-session-chrome-signal="goal"]'),
    ).toHaveLength(1);
  });

  test("a long floating goal truncates instead of pushing Activity onto the jump buttons", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [] })}
        goal={goal()}
        agentsSignal={agentsSignal}
        floatingSignals
      />,
    );
    const floating = lane(mounted.container)!;
    // The lane stops short of the jump buttons' column...
    expect(floating.className).toContain("max-w-[calc(100%-3.5rem)]");
    const group = floating
      .querySelector('[data-og-session-chrome-signal="goal"]')!
      .closest<HTMLElement>('[role="group"]')!;
    // ...and the goal gives way inside it while Activity keeps its size.
    expect(group.className.split(" ")).toContain("shrink");
    expect(group.className.split(" ")).not.toContain("shrink-0");
    expect(group.className.split(" ")).toContain("min-w-0");
    const activity = floating.querySelector<HTMLElement>('[aria-label="Session activity"]')!;
    expect(activity.className.split(" ")).toContain("shrink-0");
  });

  test("in the row the goal keeps its size", async () => {
    mounted = await renderComponent(
      <SessionChrome queue={queue({ queue: [] })} goal={goal()} agentsSignal={agentsSignal} />,
    );
    const group = mounted.container
      .querySelector('[data-og-session-chrome-signal="goal"]')!
      .closest<HTMLElement>('[role="group"]')!;
    expect(group.className.split(" ")).toContain("shrink-0");
  });

  test("with only the goal and Activity the row reserves no room", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [] })}
        goal={goal()}
        agentsSignal={agentsSignal}
        floatingSignals
      />,
    );
    expect(lane(mounted.container)).not.toBeNull();
    expect(mounted.container.querySelector("[data-og-session-chrome-rail]")).toBeNull();
    const frame = mounted.container.querySelector<HTMLElement>(
      "[data-og-session-chrome] > div.overflow-hidden",
    )!;
    expect(frame.className.split(" ")).not.toContain("border");
  });

  test("a floating chip opens its panel in the row, below the chips", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [] })}
        goal={goal()}
        agentsSignal={agentsSignal}
        agentsPanel={<div data-testid="agents-body">agents</div>}
        floatingSignals
      />,
    );
    const floating = lane(mounted.container)!;
    const goalChip = floating.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="goal"]',
    )!;
    await act(async () => goalChip.click());
    await flush(50);
    expect(goalChip.getAttribute("aria-expanded")).toBe("true");
    const panel = mounted.container.querySelector('[data-og-session-chrome-panel="goal"]');
    expect(panel).not.toBeNull();
    expect(floating.contains(panel)).toBe(false);

    const activity = floating.querySelector<HTMLButtonElement>('[aria-label="Session activity"]')!;
    await act(async () => activity.click());
    await flush(50);
    expect(activity.getAttribute("aria-expanded")).toBe("true");
    const agents = mounted.container.querySelector('[data-testid="agents-body"]');
    expect(agents).not.toBeNull();
    expect(floating.contains(agents)).toBe(false);
  });

  test("off by default: everything stays in the row", async () => {
    mounted = await renderComponent(
      <SessionChrome queue={queue({ queue: [] })} goal={goal()} agentsSignal={agentsSignal} />,
    );
    expect(lane(mounted.container)).toBeNull();
    const rail = mounted.container.querySelector<HTMLElement>("[data-og-session-chrome-rail]")!;
    expect(rail.querySelector('[data-og-session-chrome-signal="goal"]')).not.toBeNull();
    expect(rail.querySelector('[aria-label="Session activity"]')).not.toBeNull();
  });

  test("a rail only Goal and Activity keep is marked as given back when they float", async () => {
    const rail = () =>
      mounted!.container.querySelector<HTMLElement>("[data-og-session-chrome-rail]");
    mounted = await renderComponent(
      <SessionChrome queue={queue({ queue: [] })} goal={goal()} agentsSignal={agentsSignal} />,
    );
    expect(rail()!.hasAttribute("data-og-floating-release")).toBe(true);
    await mounted.unmount();
    // The queue keeps the rail whether or not they float.
    mounted = await renderComponent(
      <SessionChrome
        queue={queue()}
        composer={composer()}
        goal={goal()}
        agentsSignal={agentsSignal}
      />,
    );
    expect(rail()!.hasAttribute("data-og-floating-release")).toBe(false);
    await mounted.rerender(
      <SessionChrome
        queue={queue()}
        composer={composer()}
        goal={goal()}
        agentsSignal={agentsSignal}
        floatingSignals
      />,
    );
    expect(rail()!.hasAttribute("data-og-floating-release")).toBe(false);
  });

  test("focus follows Goal and Activity between the floating lane and the row", async () => {
    const chrome = (floating: boolean) => (
      <SessionChrome
        queue={queue({ queue: [] })}
        goal={goal()}
        agentsSignal={agentsSignal}
        floatingSignals={floating}
      />
    );
    mounted = await renderComponent(chrome(true));
    const activity = () =>
      mounted!.container.querySelector<HTMLButtonElement>('[aria-label="Session activity"]')!;
    const goalChip = () =>
      mounted!.container.querySelector<HTMLButtonElement>(
        '[data-og-session-chrome-signal="goal"]',
      )!;
    await act(async () => activity().focus());
    const floatingActivity = activity();
    expect(lane(mounted.container)!.contains(floatingActivity)).toBe(true);
    await mounted.rerender(chrome(false));
    expect(activity()).not.toBe(floatingActivity);
    expect(document.activeElement).toBe(activity());

    await act(async () => goalChip().focus());
    await mounted.rerender(chrome(true));
    expect(lane(mounted.container)!.contains(goalChip())).toBe(true);
    expect(document.activeElement).toBe(goalChip());

    // Focus that left on its own isn't pulled back.
    await act(async () => goalChip().blur());
    await flush(10);
    await mounted.rerender(chrome(false));
    expect(document.activeElement).not.toBe(goalChip());
  });
});

describe("SessionChrome goal pill reasons", () => {
  const paused = (pausedReason: string | null) =>
    goal({
      status: "paused",
      pausedReason,
      continuation: {
        state: "inactive",
        reason: "goal_inactive",
        wakeRevision: 1,
        observedRevision: 1,
        nextAttemptAt: null,
        lastError: null,
      },
    });

  test("renders waiting for other session work without changing the active goal", async () => {
    const value = goal({
      continuation: {
        state: "blocked",
        reason: "system_work_pending",
        wakeRevision: 2,
        observedRevision: 1,
        nextAttemptAt: null,
        lastError: null,
      },
    });
    const originalGoal = structuredClone(value.goal);
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [] })}
        composer={composer()}
        goal={value}
        sessionStatus="running"
      />,
    );
    const chip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="goal"]',
    );
    expect(chip?.textContent).toContain("Waiting");
    expect(chip?.textContent).not.toContain("Blocked");
    const explanation =
      "Waiting for other session work to finish before the goal continues automatically.";
    expect(chip?.getAttribute("title")).toBe(explanation);
    await act(async () => chip?.click());
    const panel = mounted.container.querySelector('[data-og-session-chrome-panel="goal"]');
    expect(panel?.querySelector("[data-og-session-chrome-goal-explanation]")?.textContent).toBe(
      explanation,
    );
    expect(panel?.textContent).toContain("Pause");
    expect(value.goal).toEqual(originalGoal);
  });

  test("spells out why a goal is paused", () => {
    expect(
      sessionChromeGoalPillLabel(englishText, "paused", paused("max_auto_continuations").goal),
    ).toBe("Paused · cap");
    expect(sessionChromeGoalPillLabel(englishText, "paused", paused("limits").goal)).toBe(
      "Paused · limits",
    );
    for (const [reason, label] of [
      ["model_unavailable", "model"],
      ["model_policy", "policy"],
      ["model_plan", "plan"],
      ["continuation_failed", "failed"],
      ["continuation_failure_limit", "repeated failures"],
      ["credits", "credits"],
      ["budget", "budget"],
      ["usage_limit", "usage limit"],
      ["usage_policy", "limits"],
      ["allowance", "allowance"],
    ]) {
      expect(sessionChromeGoalPillLabel(englishText, "paused", paused(reason!).goal)).toBe(
        `Paused · ${label}`,
      );
    }
    expect(sessionChromeGoalPillLabel(englishText, "paused", paused("user_pause").goal)).toBe(
      "Paused · manually",
    );
    expect(sessionChromeGoalPillLabel(englishText, "paused", paused("api").goal)).toBe(
      "Paused · manually",
    );
    expect(sessionChromeGoalPillLabel(englishText, "paused", paused("agent").goal)).toBe(
      "Paused · agent",
    );
    // Unknown/legacy reasons and missing records keep the bare label.
    expect(sessionChromeGoalPillLabel(englishText, "paused", paused("something_else").goal)).toBe(
      "Paused",
    );
    expect(sessionChromeGoalPillLabel(englishText, "paused", paused(null).goal)).toBe("Paused");
    expect(sessionChromeGoalPillLabel(englishText, "paused", null)).toBe("Paused");
    expect(sessionChromeGoalPillLabel(englishText, "pursuing", goal().goal)).toBe("Pursuing");
    expect(
      sessionChromeGoalPillExplanation(
        englishText,
        "paused",
        paused("max_auto_continuations").goal,
      ),
    ).toContain("continuation cap");
    expect(
      sessionChromeGoalPillExplanation(englishText, "paused", paused("limits").goal),
    ).toContain("admission limit");
    expect(sessionChromeGoalPillExplanation(englishText, "paused", paused("agent").goal)).toContain(
      "human decision",
    );
    expect(
      sessionChromeGoalPillExplanation(englishText, "paused", paused("model_plan").goal),
    ).toContain("then resume");
    expect(
      sessionChromeGoalPillExplanation(englishText, "paused", paused("continuation_failed").goal),
    ).toContain("Send a message or resume the goal");
    expect(
      sessionChromeGoalPillExplanation(
        englishText,
        "paused",
        paused("continuation_failure_limit").goal,
      ),
    ).toContain("kept failing");
    // The server's own rationale, as the pause stores it, leads with Resume too.
    const serverRationale =
      "None of the Codex subscriptions available to this goal can run GPT-6 Astra. Choose another model or connect a subscription whose plan includes it, then resume the goal.";
    expect(
      sessionChromeGoalPillExplanation(englishText, "paused", {
        status: "paused",
        pausedReason: "model_plan",
        rationale: serverRationale,
      }),
    ).toBe(serverRationale);
    expect(sessionChromeGoalPillExplanation(englishText, "pursuing", goal().goal)).toBeNull();
  });

  test("a host's catalog translates every pause reason in the pill", async () => {
    const norwegian = createOpenGeniText({
      locale: "nb",
      messages: {
        "sessionChrome.pausedSuffix": "Satt på pause · {suffix}",
        "sessionChrome.pausedReasonAgent": "venter på deg",
        "sessionChrome.pausedReasonAllowance": "kvote brukt opp",
        "sessionChrome.pausedReasonBudget": "budsjett",
        "sessionChrome.pausedReasonCap": "maks nådd",
        "sessionChrome.pausedReasonCredits": "kreditt",
        "sessionChrome.pausedReasonLimits": "grense",
        "sessionChrome.pausedReasonManually": "manuelt",
        "sessionChrome.pausedReasonModel": "modell",
        "sessionChrome.pausedReasonPolicy": "regler",
        "sessionChrome.usageLimit": "bruksgrense",
      },
    });
    for (const [reason, label] of [
      ["agent", "venter på deg"],
      ["allowance", "kvote brukt opp"],
      ["budget", "budsjett"],
      ["max_auto_continuations", "maks nådd"],
      ["credits", "kreditt"],
      ["limits", "grense"],
      ["usage_policy", "grense"],
      ["user_pause", "manuelt"],
      ["api", "manuelt"],
      ["model_unavailable", "modell"],
      ["model_policy", "regler"],
      ["usage_limit", "bruksgrense"],
      ["session_usage_limit", "bruksgrense"],
    ]) {
      expect(sessionChromeGoalPillLabel(norwegian, "paused", paused(reason!).goal)).toBe(
        `Satt på pause · ${label}`,
      );
    }
    // The rendered pill reads the provider's catalog too.
    mounted = await renderComponent(
      <OpenGeniMessagesProvider
        locale="nb"
        messages={{
          "sessionChrome.pausedSuffix": "Satt på pause · {suffix}",
          "sessionChrome.pausedReasonAgent": "venter på deg",
        }}
      >
        <SessionChrome queue={queue({ queue: [] })} composer={composer()} goal={paused("agent")} />
      </OpenGeniMessagesProvider>,
    );
    const chip = mounted.container.querySelector('[data-og-session-chrome-signal="goal"]');
    expect(chip?.textContent).toContain("Satt på pause · venter på deg");
    expect(chip?.textContent).not.toContain("agent");
  });

  test("explains idle backoff as the next goal check time", () => {
    const record = goal({
      continuation: {
        state: "scheduled",
        reason: "backoff_pending",
        wakeRevision: 2,
        observedRevision: 1,
        nextAttemptAt: "2026-08-22T14:05:00.000Z",
        lastError: null,
      },
    }).goal;
    expect(sessionChromeGoalPillLabel(englishText, "scheduled", record)).toBe("Waiting");
    expect(sessionChromeGoalPillExplanation(englishText, "scheduled", record)).toBe(
      `Continues at ${formatClockTime(englishText, "2026-08-22T14:05:00.000Z")}.`,
    );
  });

  test("explains a goal held by a failed context compaction", () => {
    const record = goal({
      continuation: {
        state: "blocked",
        reason: "compaction_failed",
        wakeRevision: 2,
        observedRevision: 1,
        nextAttemptAt: null,
        lastError: null,
      },
    }).goal;
    expect(sessionChromeGoalPillState("active", record!.continuation, "idle")).toBe("blocked");
    expect(sessionChromeGoalPillExplanation(englishText, "blocked", record)).toBe(
      "Stopped because the conversation history could not be compacted. Send a message or run Compact to continue.",
    );
  });

  test("explains an agent wait_for_input hold with its reason and deadline", () => {
    const record = goal({
      continuation: {
        state: "blocked",
        reason: "held_for_input",
        wakeRevision: 2,
        observedRevision: 1,
        nextAttemptAt: "2026-08-22T18:00:00.000Z",
        lastError: null,
        holdReason: "waiting for two child sessions to report",
      },
    }).goal;
    expect(sessionChromeGoalPillLabel(englishText, "held", record)).toBe("Held");
    const explanation = sessionChromeGoalPillExplanation(englishText, "held", record);
    expect(explanation).toContain("Waiting for input: waiting for two child sessions to report");
    expect(explanation).toContain(
      `until ${formatClockTime(englishText, "2026-08-22T18:00:00.000Z")}`,
    );
    // Older servers omit holdReason; the hold still explains itself.
    const legacy = goal({
      continuation: { ...record!.continuation!, holdReason: undefined },
    }).goal;
    expect(sessionChromeGoalPillExplanation(englishText, "held", legacy)).toContain(
      "Waiting for input until",
    );
  });

  test("renders the pause reason on the chip and in the panel", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [] })}
        composer={composer()}
        goal={paused("max_auto_continuations")}
      />,
    );
    const chip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="goal"]',
    );
    expect(chip?.textContent).toContain("Paused · cap");
    expect(chip?.getAttribute("title")).toContain("continuation cap");
    await act(async () => {
      chip?.click();
    });
    const panel = mounted.container.querySelector('[data-og-session-chrome-panel="goal"]');
    expect(panel?.textContent).toContain("Paused · cap");
    expect(
      panel?.querySelector("[data-og-session-chrome-goal-explanation]")?.textContent,
    ).toContain("New input");
  });

  test("shows the actual pause rationale in the existing tooltip and goal panel", async () => {
    const rationale =
      "The selected model is unavailable. Choose an available model before resuming.";
    const value = goal({ status: "paused", pausedReason: "model_unavailable", rationale });
    mounted = await renderComponent(
      <SessionChrome queue={queue({ queue: [] })} composer={composer()} goal={value} />,
    );
    const chip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="goal"]',
    );
    expect(chip?.textContent).toContain("Paused · model");
    expect(chip?.getAttribute("title")).toBe(rationale);
    await act(async () => chip?.click());
    expect(
      mounted.container.querySelector("[data-og-session-chrome-goal-explanation]")?.textContent,
    ).toBe(rationale);
    expect(mounted.container.textContent).not.toContain("budget");
    // Older servers used the limits bucket for model failures. Preserve their explanation.
    expect(
      sessionChromeGoalPillExplanation(englishText, "paused", {
        status: "paused",
        pausedReason: "limits",
        rationale,
      }),
    ).toBe(rationale);
  });
});

describe("SessionChrome compact actions", () => {
  test("visibly identifies the goal when its continuation needs attention", async () => {
    mounted = await renderComponent(
      <SessionChrome queue={queue({ queue: [] })} goal={goal({ continuation: undefined })} />,
    );
    const chip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="goal"]',
    );
    expect(chip?.textContent).toBe("Goal · Needs attention");
    expect(chip?.getAttribute("aria-label")).toBe("Goal · Needs attention");
  });

  test("opens an idle authoritative queue without a click", async () => {
    mounted = await renderComponent(<SessionChrome queue={queue()} composer={composer()} />);
    expect(mounted.container.querySelector('[data-og-session-chrome-open="true"]')).not.toBeNull();
    expect(
      mounted.container.querySelector('[data-og-session-chrome-panel="queue"]'),
    ).not.toBeNull();
    expect(
      mounted.container.querySelector('[data-og-session-chrome-panel="queue"]')?.textContent,
    ).toContain("first queued prompt");
  });

  test("keeps the compact queue closed after the operator dismisses it", async () => {
    mounted = await renderComponent(<SessionChrome queue={queue()} composer={composer()} />);
    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="queue"]')
        ?.click();
    });
    expectChromeCollapsed(mounted.container);
    await mounted.rerender(<SessionChrome queue={queue()} composer={composer()} />);
    expectChromeCollapsed(mounted.container);
  });

  test("opens the compact queue after a default-open goal is closed", async () => {
    mounted = await renderComponent(
      <SessionChrome defaultActive="goal" queue={queue()} composer={composer()} goal={goal()} />,
    );
    expect(mounted.container.querySelector('[data-og-session-chrome-panel="goal"]')).not.toBeNull();
    expect(mounted.container.querySelector('[data-og-session-chrome-panel="queue"]')).toBeNull();

    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="goal"]')
        ?.click();
    });
    expect(
      mounted.container.querySelector('[data-og-session-chrome-panel="queue"]'),
    ).not.toBeNull();
    expect(mounted.container.querySelector('[data-og-session-chrome-open="true"]')).not.toBeNull();
  });

  test("does not re-offer the queue after a dismiss and a later goal close", async () => {
    mounted = await renderComponent(
      <SessionChrome queue={queue()} composer={composer()} goal={goal()} />,
    );
    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="queue"]')
        ?.click();
    });
    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="goal"]')
        ?.click();
    });
    expect(mounted.container.querySelector('[data-og-session-chrome-panel="goal"]')).not.toBeNull();
    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="goal"]')
        ?.click();
    });
    expectChromeCollapsed(mounted.container);
  });

  test("keeps a live Send collapsed after the optimistic row becomes authoritative", async () => {
    mounted = await renderComponent(
      <SessionChrome queue={queue({ queue: [] })} composer={composer()} />,
    );
    await mounted.rerender(
      <SessionChrome
        queue={queue({ queue: [] })}
        composer={composer({
          optimisticMessages: [
            {
              clientEventId: "client-send-live-1",
              delivery: "send",
              destination: "queue",
              text: "live send",
              annotations: [],
              resources: [],
              occurredAt: new Date().toISOString(),
              state: "sending",
            },
          ],
        })}
      />,
    );
    expect(mounted.container.querySelector('[data-og-session-chrome-open="false"]')).not.toBeNull();

    await mounted.rerender(
      <SessionChrome
        queue={queue({
          queue: [fakeTurn({ id: "turn-live-1", prompt: "live send" })],
        })}
        composer={composer()}
      />,
    );
    expect(mounted.container.querySelector('[data-og-session-chrome-open="false"]')).not.toBeNull();
    expect(mounted.container.querySelector('[data-og-session-chrome-panel="queue"]')).toBeNull();
  });

  test("leaves a controlled collapsed queue closed even when occupancy exists", async () => {
    mounted = await renderComponent(
      <SessionChrome active={null} queue={queue()} composer={composer()} />,
    );
    expect(mounted.container.querySelector('[data-og-session-chrome-open="false"]')).not.toBeNull();
    expect(mounted.container.querySelector('[data-og-session-chrome-panel="queue"]')).toBeNull();
  });

  test("offers the next authoritative wave after the previous occupancy drains", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [fakeTurn({ id: "wave-1", prompt: "first wave" })] })}
        composer={composer()}
      />,
    );
    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="queue"]')
        ?.click();
    });
    expect(mounted.container.querySelector('[data-og-session-chrome-open="false"]')).not.toBeNull();

    await mounted.rerender(<SessionChrome queue={queue({ queue: [] })} composer={composer()} />);
    await mounted.rerender(
      <SessionChrome
        queue={queue({
          queue: [fakeTurn({ id: "wave-2", prompt: "later wave" })],
        })}
        composer={composer()}
      />,
    );
    expect(mounted.container.querySelector('[data-og-session-chrome-open="true"]')).not.toBeNull();
    expect(
      mounted.container.querySelector('[data-og-session-chrome-panel="queue"]')?.textContent,
    ).toContain("later wave");
  });

  test("re-offers after a dismiss when a different session occupies the same chrome", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({
          queue: [
            fakeTurn({
              id: "session-a-turn",
              sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              prompt: "session a",
            }),
          ],
        })}
        composer={composer()}
      />,
    );
    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="queue"]')
        ?.click();
    });
    expect(mounted.container.querySelector('[data-og-session-chrome-open="false"]')).not.toBeNull();

    await mounted.rerender(
      <SessionChrome
        queue={queue({
          queue: [
            fakeTurn({
              id: "session-b-turn",
              sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
              prompt: "session b",
            }),
          ],
        })}
        composer={composer()}
      />,
    );
    expect(mounted.container.querySelector('[data-og-session-chrome-open="true"]')).not.toBeNull();
    expect(
      mounted.container.querySelector('[data-og-session-chrome-panel="queue"]')?.textContent,
    ).toContain("session b");

    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="queue"]')
        ?.click();
    });
    await mounted.rerender(
      <SessionChrome
        queue={queue({
          queue: [
            fakeTurn({
              id: "session-a-turn",
              sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              prompt: "session a",
            }),
          ],
        })}
        composer={composer()}
      />,
    );
    expectChromeCollapsed(mounted.container);
  });

  test("the chip's Steer sends every queued message, in order, in one command", async () => {
    const one: string[] = [];
    const batches: string[][] = [];
    mounted = await renderComponent(
      <SessionChrome
        composer={composer()}
        queue={queue({
          steerTurn: async (id) => {
            one.push(id);
            return true;
          },
          steerTurns: async (ids) => {
            batches.push([...ids]);
            return true;
          },
        })}
      />,
    );
    const queueChip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="queue"]',
    );
    expect(mounted.container.querySelector('[data-og-session-chrome-open="true"]')).not.toBeNull();
    await act(async () => queueChip?.click());
    expect(mounted.container.querySelector('[data-og-session-chrome-open="false"]')).not.toBeNull();
    const action = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Steer 2\u00a0queued messages"]',
    )!;
    expect(action.closest("button")).toBe(action);
    expect(action.getAttribute("data-analytics-action")).toBe("steer");
    expect(action.textContent).toBe("Steer 2");
    await act(async () => action.click());
    expect(batches).toEqual([
      ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"],
    ]);
    expect(one).toEqual([]);
    expect(mounted.container.querySelector('[data-og-session-chrome-open="false"]')).not.toBeNull();
  });

  test("the chip's Steer on a single queued message steers just that one", async () => {
    const one: string[] = [];
    const batches: string[][] = [];
    mounted = await renderComponent(
      <SessionChrome
        composer={composer()}
        queue={queue({
          queue: [fakeTurn({ id: "22222222-2222-4222-8222-222222222222", prompt: "only" })],
          steerTurn: async (id) => {
            one.push(id);
            return true;
          },
          steerTurns: async (ids) => {
            batches.push([...ids]);
            return true;
          },
        })}
      />,
    );
    await act(async () =>
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="queue"]')
        ?.click(),
    );
    const action = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Steer latest queued message"]',
    )!;
    expect(action.textContent).toBe("Steer");
    await act(async () => action.click());
    expect(one).toEqual(["22222222-2222-4222-8222-222222222222"]);
    expect(batches).toEqual([]);
  });

  test("a row's Steer in the opened queue still steers only that message", async () => {
    const one: string[] = [];
    const batches: string[][] = [];
    mounted = await renderComponent(
      <SessionChrome
        composer={composer()}
        queue={queue({
          steerTurn: async (id) => {
            one.push(id);
            return true;
          },
          steerTurns: async (ids) => {
            batches.push([...ids]);
            return true;
          },
        })}
      />,
    );
    const rowSteer = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Steer queued prompt 1"]',
    )!;
    // Row actions settle after the optimistic-to-authoritative handoff.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260));
    });
    await act(async () => rowSteer.click());
    expect(one).toEqual(["11111111-1111-4111-8111-111111111111"]);
    expect(batches).toEqual([]);
  });

  test("the collapsed queue chip previews the latest queued message", async () => {
    mounted = await renderComponent(<SessionChrome composer={composer()} queue={queue()} />);
    const queueChip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="queue"]',
    );
    // Opened by default: the list carries the text, so the chip does not repeat it.
    expect(mounted.container.querySelector('[data-testid="session-chrome-queue-peek"]')).toBeNull();
    expect(
      mounted.container.querySelector('[aria-label="Steer latest queued message"]'),
    ).toBeNull();
    await act(async () => queueChip?.click());
    expect(
      mounted.container.querySelector('[data-testid="session-chrome-queue-peek"]')?.textContent,
    ).toBe("second queued prompt");
    expect(queueChip?.textContent).toContain("2\u00a0queued");
  });

  test("open queue rows keep Steer visible outside the hover-revealed actions", async () => {
    mounted = await renderComponent(<SessionChrome composer={composer()} queue={queue()} />);
    const steer = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Steer queued prompt 1"]',
    )!;
    const edit = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Edit queued prompt 1"]',
    )!;
    expect(steer.closest(".opacity-0")).toBeNull();
    expect(edit.closest(".opacity-0")).not.toBeNull();
  });

  test("goal pause/resume and clear live in the goal panel, not on the compact chip", async () => {
    const calls: string[] = [];
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [] })}
        goal={{
          ...goal({ status: "paused" }),
          resume: async () => {
            calls.push("resume");
            return null;
          },
          deleteGoal: async () => {
            calls.push("clear");
          },
        }}
      />,
    );
    expect(mounted.container.querySelector('[aria-label="Resume goal"]')).toBeNull();
    expect(mounted.container.querySelector('[aria-label="Clear goal"]')).toBeNull();
    await act(async () =>
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="goal"]')!
        .click(),
    );
    await flush(50);
    const panel = mounted.container.querySelector('[data-og-session-chrome-panel="goal"]')!;
    const button = (label: string) =>
      Array.from(panel.querySelectorAll<HTMLButtonElement>("button")).find(
        (candidate) => candidate.textContent?.trim() === label,
      )!;
    expect(button("Resume").getAttribute("aria-label")).toBe("Resume goal");
    expect(button("Clear").getAttribute("aria-label")).toBe("Clear goal");
    await act(async () => button("Resume").click());
    await act(async () => button("Clear").click());
    expect(calls).toEqual(["resume", "clear"]);
  });

  test("read-only chrome has no compact mutation actions", async () => {
    mounted = await renderComponent(
      <SessionChrome queue={queue()} composer={composer()} goal={goal()} readOnly />,
    );
    expect(mounted.container.querySelector('[aria-label="Pause goal"]')).toBeNull();
    expect(mounted.container.querySelector('[aria-label="Clear goal"]')).toBeNull();
    expect(mounted.container.querySelector('[aria-label="Steer first queued message"]')).toBeNull();
  });

  test("command body mounts only while opened", async () => {
    let mounts = 0;
    function Body() {
      mounts += 1;
      return <p>Active command details</p>;
    }
    mounted = await renderComponent(
      <SessionChrome queue={queue({ queue: [] })} commandsCount={2} commandsPanel={<Body />} />,
    );
    expect(mounts).toBe(0);
    await act(async () =>
      mounted!.container
        .querySelector<HTMLButtonElement>('[aria-label="Session activity"]')!
        .click(),
    );
    expect(mounts).toBeGreaterThan(0);
    expect(mounted.container.textContent).toContain("Active command details");
    await act(async () =>
      mounted!.container
        .querySelector<HTMLButtonElement>('[aria-label="Session activity"]')!
        .click(),
    );
    expect(mounted.container.textContent).not.toContain("Active command details");
  });
});

describe("compact activity navigation", () => {
  test("the collapsed activity button shows a neutral pulsing command count and opens commands first", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [], pendingInputs: [pendingInput()] })}
        agentsSignal={{ count: 2 }}
        agentsPanel={<div>Agent body</div>}
        commandsCount={1}
        commandsPanel={<div>Command body</div>}
      />,
    );
    const activity = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Session activity"]',
    )!;
    expect(activity.getAttribute("aria-expanded")).toBe("false");
    expect(activity.textContent).toContain("1\u00a0command");
    expect(activity.textContent).not.toContain("1\u00a0commands");
    const description = document.getElementById(activity.getAttribute("aria-describedby")!);
    expect(description?.textContent).toBe("1\u00a0command");
    const dot = activity.querySelector(".animate-og-pulse");
    expect(dot?.classList.contains("bg-og-fg-muted")).toBe(true);
    expect(dot?.classList.contains("motion-reduce:animate-none")).toBe(true);
    expect(dot?.getAttribute("aria-hidden")).toBe("true");
    expect(activity.querySelector(".bg-og-accent")).not.toBeNull();
    expect(mounted.container.textContent).not.toContain("Command body");
    await act(async () => activity.click());
    expect(mounted.container.textContent).toContain("Command body");
    expect(mounted.container.textContent).not.toContain("Agent body");
  });

  test("command count updates and clears without hiding other session activity", async () => {
    const render = (commandsCount: number) => (
      <SessionChrome
        queue={queue({ queue: [] })}
        agentsSignal={{ count: 1 }}
        commandsCount={commandsCount}
        commandsPanel={<div>Command body</div>}
      />
    );
    mounted = await renderComponent(render(2));
    const activity = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Session activity"]',
    )!;
    expect(activity.textContent).toContain("2\u00a0commands");
    await mounted.rerender(render(0));
    expect(activity.textContent).not.toContain("command");
    expect(activity.querySelector(".animate-og-pulse")).toBeNull();
    expect(activity.hasAttribute("aria-describedby")).toBe(false);
    expect(activity.isConnected).toBe(true);
  });

  test("activity opens content, selected tab stays open, and queue hides activity navigation", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [fakeTurn()] })}
        commandsCount={1}
        commandsPanel={<div>Command body</div>}
      />,
    );
    const activity = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Session activity"]',
    )!;
    await act(async () => activity.click());
    expect(activity.getAttribute("aria-expanded")).toBe("true");
    expect(mounted.container.textContent).toContain("Command body");
    const tab = Array.from(mounted.container.querySelectorAll("button")).find(
      (button) => button !== activity && button.textContent?.includes("1\u00a0command"),
    )!;
    await act(async () => tab.click());
    expect(tab.getAttribute("aria-expanded")).toBe("true");
    await act(async () =>
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-testid="session-chrome-queue"]')!
        .click(),
    );
    expect(activity.getAttribute("aria-expanded")).toBe("false");
    expect(mounted.container.textContent).not.toContain("Command body");
  });
  test("default command panel includes its navigation", async () => {
    mounted = await renderComponent(
      <SessionChrome
        defaultActive="commands"
        queue={queue({ queue: [] })}
        commandsCount={1}
        commandsPanel={<div>Command body</div>}
      />,
    );
    expect(
      mounted.container
        .querySelector('[aria-label="Session activity"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(mounted.container.textContent).toContain("Command body");
  });
});

test("controlled compact command selection exposes activity navigation", async () => {
  mounted = await renderComponent(
    <SessionChrome
      active="commands"
      queue={queue({ queue: [] })}
      commandsCount={1}
      commandsPanel={<div>Controlled command body</div>}
    />,
  );
  expect(
    mounted.container
      .querySelector('[aria-label="Session activity"]')
      ?.getAttribute("aria-expanded"),
  ).toBe("true");
  expect(mounted.container.textContent).toContain("Controlled command body");
});

test("a failed session blocks only active goal presentation", () => {
  const continuation = goal().goal!.continuation;
  const failedState = sessionChromeGoalPillState("active", continuation, "failed");
  expect(sessionChromeGoalPillLabel(englishText, failedState, goal().goal)).toBe(
    "Blocked by session failure",
  );
  expect(sessionChromeGoalPillExplanation(englishText, failedState, goal().goal)).toContain(
    "Retry",
  );
  expect(sessionChromeGoalPillState("completed", continuation, "failed")).toBe("completed");
  expect(sessionChromeGoalPillState("paused", continuation, "failed")).toBe("paused");
  expect(sessionChromeGoalPillState("active", continuation, "idle")).toBe(
    sessionChromeGoalPillState("active", continuation),
  );
});

test("failed-session goal chip and panel explain the block without changing the goal", async () => {
  const activeGoal = goal({
    continuation: {
      state: "scheduled",
      reason: "wake_pending",
      wakeRevision: 3,
      observedRevision: 2,
      nextAttemptAt: null,
      lastError: null,
    },
  });
  mounted = await renderComponent(
    <SessionChrome
      sessionStatus="failed"
      queue={queue({ queue: [] })}
      goal={activeGoal}
      defaultActive="goal"
    />,
  );
  expect(mounted.container.textContent).toContain("Goal · Blocked by session failure");
  expect(
    mounted.container.querySelector("[data-og-session-chrome-goal-explanation]")?.textContent,
  ).toContain("Send a message or use Retry");
  expect(mounted.container.textContent).not.toContain("Waiting to continue automatically");
  expect(activeGoal.goal?.status).toBe("active");
});

describe("SessionChrome compact queue annotations", () => {
  function sentAnnotation(id: string, quote: string, note: string): TimelineAnnotation {
    return {
      id,
      ordinal: 1,
      source: {
        kind: "assistant_message",
        eventId: "00000000-0000-4000-8000-000000000901",
        eventType: "agent.message.completed",
        sequence: 4,
        turnId: null,
        startOffset: 0,
        endOffset: quote.length,
        contextBefore: "",
        contextAfter: "",
      },
      quote,
      note,
    };
  }

  async function waitFor(condition: () => boolean, message: string): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!condition()) {
      if (Date.now() >= deadline) throw new Error(message);
      await flush(10);
    }
  }

  function queueRow(container: HTMLElement, turnId: string): HTMLElement {
    return container.querySelector<HTMLElement>(`[data-queue-turn-id="${turnId}"]`)!;
  }

  test("shows annotation-only confirmed rows and reviews them read-only", async () => {
    await import("../src/components/timeline-annotations-dialog");
    const firstId = "11111111-1111-4111-8111-111111111111";
    const secondId = "22222222-2222-4222-8222-222222222222";
    const annotation = sentAnnotation(
      "00000000-0000-4000-8000-000000000911",
      "retry the flaky test",
      "Only on the Linux runner.",
    );
    const checkedOut: NonNullable<ComposerState["draft"]> = {
      revision: 1,
      text: "",
      annotations: [annotation],
      resources: [],
      model: "model-x",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sourceTurnId: firstId,
      sourceTurnVersion: 1,
      updatedAt: new Date().toISOString(),
    };
    const calls: string[] = [];
    const appliedDrafts: Array<NonNullable<ComposerState["draft"]>> = [];
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({
          queue: [
            fakeTurn({ id: firstId, prompt: "", annotations: [annotation] }),
            fakeTurn({
              id: secondId,
              prompt: "",
              annotations: [
                sentAnnotation("00000000-0000-4000-8000-000000000912", "a", "first"),
                {
                  ...sentAnnotation("00000000-0000-4000-8000-000000000913", "b", "second"),
                  ordinal: 2,
                },
              ],
            }),
          ],
          editTurn: async (turnId) => {
            calls.push(`edit:${turnId}`);
            return checkedOut;
          },
          removeTurn: async (turnId) => {
            calls.push(`remove:${turnId}`);
            return true;
          },
        })}
        composer={composer({
          send: async () => {
            calls.push("send");
            return true;
          },
          applyDraft: (draft) => appliedDrafts.push(draft),
        })}
      />,
    );

    const first = queueRow(mounted.container, firstId);
    const second = queueRow(mounted.container, secondId);
    expect(first.textContent).toContain("1");
    expect(first.textContent).toContain("1\u00a0annotation");
    expect(second.textContent).toContain("2\u00a0annotations");
    const review = first.querySelector<HTMLButtonElement>(
      'button[aria-label="Review 1\u00a0annotation"]',
    )!;
    expect(review).not.toBeNull();
    expect(second.querySelector('button[aria-label="Review 2\u00a0annotations"]')).not.toBeNull();

    await act(async () => {
      review.focus();
      review.click();
    });
    await waitFor(
      () => document.body.querySelector('[role="dialog"]') !== null,
      "annotation review did not open",
    );
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("retry the flaky test");
    expect(dialog.textContent).toContain("Only on the Linux runner.");
    expect(dialog.querySelector("textarea")).toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await waitFor(
      () => document.body.querySelector('[role="dialog"]') === null,
      "Escape did not close the annotation review",
    );
    expect(document.activeElement).toBe(review);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260));
    });
    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[aria-label="Remove queued prompt 2"]')!
        .click();
      mounted!.container
        .querySelector<HTMLButtonElement>('[aria-label="Edit queued prompt 1"]')!
        .click();
    });
    expect(calls).toEqual([`remove:${secondId}`, `edit:${firstId}`]);
    expect(appliedDrafts).toEqual([checkedOut]);
    expect(appliedDrafts[0]?.annotations).toEqual([annotation]);
  });

  test("shows the prompt preview alongside the annotation chip", async () => {
    const turnId = "11111111-1111-4111-8111-111111111111";
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({
          queue: [
            fakeTurn({
              id: turnId,
              prompt: "Fix the flaky test",
              annotations: [
                sentAnnotation("00000000-0000-4000-8000-000000000921", "flaky", "See CI."),
              ],
            }),
          ],
        })}
        composer={composer()}
      />,
    );

    const row = queueRow(mounted.container, turnId);
    expect(row.textContent).toContain("Fix the flaky test");
    expect(row.querySelector('button[aria-label="Review 1\u00a0annotation"]')).not.toBeNull();
    for (const action of ["Steer", "Edit", "Remove"]) {
      expect(row.querySelector(`[aria-label="${action} queued prompt 1"]`)).not.toBeNull();
    }
    expect(row.textContent).not.toContain("Content unavailable");
  });

  test.each([
    { state: "sending" as const, status: "Placing in queue" },
    { state: "queued" as const, status: "Queued" },
    { state: "failed" as const, status: "Message not sent" },
  ])("labels an annotation-only optimistic row while $state", async ({ state, status }) => {
    const retried: string[] = [];
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [] })}
        composer={composer({
          optimisticMessages: [
            {
              clientEventId: "client-send-annotation-only",
              delivery: "send",
              destination: "queue",
              text: "",
              annotations: [
                {
                  id: "00000000-0000-4000-8000-000000000931",
                  source: sentAnnotation("00000000-0000-4000-8000-000000000931", "x", "y").source,
                  quote: "keep this",
                  note: "as-is",
                },
              ],
              resources: [],
              occurredAt: new Date().toISOString(),
              state,
            },
          ],
          retryOptimisticMessage: (clientEventId) => retried.push(clientEventId),
        })}
      />,
    );
    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="queue"]')
        ?.click();
    });

    const row = mounted.container.querySelector("[data-optimistic-queue-message]")!;
    expect(row.textContent).toContain("1\u00a0annotation");
    expect(row.textContent).toContain(status);
    expect(row.querySelector('button[aria-label="Review 1\u00a0annotation"]')).not.toBeNull();
    if (state === "failed") {
      const retry = Array.from(row.querySelectorAll("button")).find(
        (button) => button.textContent === "Retry",
      );
      await act(async () => retry!.click());
      expect(retried).toEqual(["client-send-annotation-only"]);
    }
  });

  test("a refused queued message exposes its credit remedy and Edit without Retry", async () => {
    const edited: string[] = [];
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [] })}
        composer={composer({
          optimisticMessages: [
            {
              clientEventId: "refused-queue-credit",
              delivery: "send",
              destination: "queue",
              text: "Run the report later",
              annotations: [],
              resources: [],
              occurredAt: new Date().toISOString(),
              state: "failed",
              retryable: false,
              outcomeUnknown: false,
              error: "Insufficient Opengeni credits. Add credits before sending again.",
            },
          ],
          retryOptimisticMessage: () => {
            throw new Error("unchanged retry must not be offered");
          },
          restoreOptimisticMessage: (id) => edited.push(id),
        })}
        defaultActive="queue"
      />,
    );
    const row = mounted.container.querySelector("[data-optimistic-queue-message]")!;
    expect(row.textContent).toContain("Insufficient Opengeni credits. Add credits");
    expect(row.textContent).not.toContain("Not confirmed");
    expect(
      Array.from(row.querySelectorAll("button")).some((button) => button.textContent === "Retry"),
    ).toBe(false);
    await act(async () => {
      Array.from(row.querySelectorAll("button"))
        .find((button) => button.textContent === "Edit message")!
        .click();
    });
    expect(edited).toEqual(["refused-queue-credit"]);
  });

  test("shows an explicit fallback for a row with neither prompt nor annotations", async () => {
    const turnId = "11111111-1111-4111-8111-111111111111";
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [fakeTurn({ id: turnId, prompt: "" })] })}
        composer={composer()}
      />,
    );

    const row = queueRow(mounted.container, turnId);
    expect(row.textContent).toContain("Content unavailable");
    expect(row.querySelector('button[aria-label^="Review"]')).toBeNull();
    expect(row.querySelector('[aria-label="Edit queued prompt 1"]')).not.toBeNull();
  });
});

describe("SessionChrome wait status", () => {
  const deadlineAt = new Date(Date.now() + 47 * 60_000).toISOString();
  const reason = "Waiting for the Site sidebar and Site panel workers to finish.";

  test("leads the single row with the reason and the next check time", async () => {
    mounted = await renderComponent(
      <SessionChrome queue={queue({ queue: [] })} wait={{ reason, deadlineAt }} />,
    );
    const chip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="wait"]',
    )!;
    const view = sessionChromeWaitPresentation(englishText, { reason, deadlineAt }, Date.now());
    expect(chip.textContent).toBe(`${reason}${view.clock}`);
    const label = `${reason.slice(0, -1)}. Checks again at ${view.clock} · resumes sooner if an update arrives`;
    expect(view.label).toBe(label);
    expect(chip.getAttribute("aria-label")).toBe(label);
    expect(chip.getAttribute("title")).toBe(label);
    // The chip is a button, so a polite live region announces the wait.
    expect(
      mounted.container.querySelector('[role="status"][aria-live="polite"]')?.textContent,
    ).toBe(label);
    expect(chip.closest('[role="group"]')?.getAttribute("aria-label")).toBe("Wait status");
    await act(async () => chip.click());
    await flush(50);
    const panel = mounted.container.querySelector('[data-og-session-chrome-panel="wait"]')!;
    expect(panel.textContent).toContain(reason);
    expect(panel.textContent).toContain(`Checks again at ${view.clock}`);
  });

  test("the goal chip only names itself while the wait explains the hold", async () => {
    const held = goal({
      continuation: {
        state: "blocked",
        reason: "held_for_input",
        wakeRevision: 2,
        observedRevision: 1,
        nextAttemptAt: deadlineAt,
        lastError: null,
        holdReason: reason,
      },
    });
    mounted = await renderComponent(
      <SessionChrome queue={queue({ queue: [] })} goal={held} wait={{ reason, deadlineAt }} />,
    );
    const chip = mounted.container.querySelector('[data-og-session-chrome-signal="goal"]')!;
    expect(chip.textContent).toBe("Goal");
    expect(chip.getAttribute("aria-label")).toBe("Goal · Held");
    await mounted.rerender(<SessionChrome queue={queue({ queue: [] })} goal={held} />);
    expect(
      mounted.container.querySelector('[data-og-session-chrome-signal="goal"]')!.textContent,
    ).toBe("Goal · Held");
  });

  test("keeps verbose legacy notes in the panel disclosure and reports a due recheck", () => {
    const verbose = `Internal note for 0f8a3c2e-1111-4111-8111-111111111111\nwith details`;
    const view = sessionChromeWaitPresentation(
      englishText,
      { reason: verbose, deadlineAt: new Date(Date.now() - 1_000).toISOString() },
      Date.now(),
    );
    expect(view.headline).toBe("Waiting for work in progress");
    expect(view.verboseReason).toBe(verbose);
    expect(view.due).toBe(true);
    expect(view.detail).toBe("Recheck due · waiting to resume");
  });

  test("a due recheck shows Due on the chip and the full state in its name", async () => {
    const wait = {
      reason: "Waiting for CI",
      deadlineAt: new Date(Date.now() - 60_000).toISOString(),
    };
    mounted = await renderComponent(<SessionChrome queue={queue({ queue: [] })} wait={wait} />);
    const chip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="wait"]',
    )!;
    expect(chip.textContent).toBe("Waiting for CIDue");
    expect(chip.getAttribute("aria-label")).toBe("Waiting for CI. Recheck due · waiting to resume");
  });

  test("the panel keeps a verbose legacy note behind a closed disclosure", async () => {
    const verbose = "Raw internal bookkeeping ".repeat(20).trim();
    mounted = await renderComponent(
      <SessionChrome queue={queue({ queue: [] })} wait={{ reason: verbose, deadlineAt }} />,
    );
    const chip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="wait"]',
    )!;
    expect(chip.textContent).toContain("Waiting for work in progress");
    expect(chip.textContent).not.toContain("bookkeeping");
    await act(async () => chip.click());
    await flush(50);
    const panel = mounted.container.querySelector('[data-og-session-chrome-panel="wait"]')!;
    const details = panel.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain(verbose);
  });

  test("only an idle, active session's declared wait reaches the chip", () => {
    const base = {
      status: "idle" as const,
      effectiveControl: { state: "active" as const },
      inputWait: { reason, deadlineAt },
    };
    expect(sessionInputWait(base as never)).toEqual(base.inputWait);
    for (const next of [
      { ...base, status: "queued" as const, inputWait: null },
      { ...base, status: "running" as const },
      { ...base, inputWait: null },
      { ...base, effectiveControl: { state: "paused" as const } },
    ]) {
      expect(sessionInputWait(next as never)).toBeNull();
    }
  });

  test("shows the date with the time when the next check is not today", () => {
    const now = Date.parse("2026-10-23T09:00:00");
    const view = sessionChromeWaitPresentation(
      englishText,
      { reason, deadlineAt: new Date(Date.parse("2026-10-25T09:30:00")).toISOString() },
      now,
    );
    expect(view.clock).toContain("25");
    expect(view.due).toBe(false);
  });

  test("chips keep a 44px coarse-pointer target without a taller row", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue({ queue: [] })}
        wait={{ reason, deadlineAt }}
        goal={goal()}
        commandsCount={1}
        commandsPanel={<div />}
      />,
    );
    const targets = [
      ...mounted.container.querySelectorAll<HTMLElement>("[data-og-session-chrome-signal]"),
      mounted.container.querySelector<HTMLElement>('[aria-label="Session activity"]')!,
    ];
    expect(targets).toHaveLength(3);
    // The clipped frame leaves room for the hit areas above and below the chips.
    expect(targets[0]!.closest(".pointer-coarse\\:py-1\\.5")).not.toBeNull();
    for (const target of targets) {
      expect(target.className).toContain("pointer-coarse:before:-inset-y-1.5");
      expect(target.className).toContain("pointer-coarse:min-h-8");
      expect(target.className).not.toContain("pointer-coarse:min-h-11");
    }
  });
});

describe("Steer on a just-sent queued message", () => {
  const SENT_TURN_ID = "33333333-3333-4333-8333-333333333333";
  const sentTurn = fakeTurn({ id: SENT_TURN_ID, prompt: "Also check the models page" });

  function sent(overrides: Partial<ComposerOptimisticMessage> = {}): ComposerOptimisticMessage {
    return {
      clientEventId: "client-send-steer-1",
      delivery: "send",
      destination: "queue",
      text: "Also check the models page",
      annotations: [],
      resources: [],
      occurredAt: new Date().toISOString(),
      state: "sending",
      ...overrides,
    };
  }

  function steerButton(): HTMLButtonElement {
    return mounted!.container.querySelector<HTMLButtonElement>('[data-analytics-action="steer"]')!;
  }

  /** A waiting message opens the queue; its chip Steer shows once collapsed. */
  async function collapse() {
    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="queue"]')
        ?.click();
    });
    expect(
      mounted!.container.querySelector('[data-og-session-chrome-open="false"]'),
    ).not.toBeNull();
  }

  function render(
    message: ComposerOptimisticMessage | ComposerOptimisticMessage[],
    turns: SessionTurn[],
    steered: string[],
    version = 1,
    extra: Partial<UseTurnQueueResult> = {},
  ) {
    return (
      <SessionChrome
        queue={queue({
          queue: turns,
          snapshot: { version } as UseTurnQueueResult["snapshot"],
          steerTurn: async (turnId) => {
            steered.push(turnId);
            return true;
          },
          steerTurns: async (turnIds) => {
            steered.push(turnIds.join("+"));
            return true;
          },
          ...extra,
        })}
        composer={composer({ optimisticMessages: Array.isArray(message) ? message : [message] })}
      />
    );
  }

  test("is usable as soon as the message shows as queued, and steers it once it lands", async () => {
    const steered: string[] = [];
    mounted = await renderComponent(render(sent(), [], steered));
    expect(
      mounted.container.querySelector('[data-og-session-chrome-signal="queue"]')?.textContent,
    ).toContain("1\u00a0queued");
    expect(steerButton().disabled).toBe(false);
    await act(async () => steerButton().click());
    // Taken at once: the chip shows it is working, but nothing is sent yet.
    expect(steerButton().querySelector(".animate-og-spin")).not.toBeNull();
    expect(steered).toEqual([]);
    // Accepted by the server, but the queue read has not caught up.
    await mounted.rerender(
      render(sent({ state: "queued", turnId: SENT_TURN_ID, appliedQueueVersion: 2 }), [], steered),
    );
    expect(steered).toEqual([]);
    await mounted.rerender(
      render(
        sent({ state: "queued", turnId: SENT_TURN_ID, appliedQueueVersion: 2 }),
        [sentTurn],
        steered,
        2,
      ),
    );
    await flush();
    expect(steered).toEqual([SENT_TURN_ID]);
    // Never twice, even as the queue keeps re-rendering.
    await mounted.rerender(
      render(
        sent({ state: "queued", turnId: SENT_TURN_ID, appliedQueueVersion: 2 }),
        [sentTurn],
        steered,
        2,
      ),
    );
    await flush();
    expect(steered).toEqual([SENT_TURN_ID]);
  });

  test("a send that fails is never steered", async () => {
    const steered: string[] = [];
    mounted = await renderComponent(render(sent(), [], steered));
    await act(async () => steerButton().click());
    await mounted.rerender(render(sent({ state: "failed", error: "Not sent" }), [], steered));
    await flush();
    expect(steered).toEqual([]);
    await act(async () => {
      mounted!.container
        .querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="queue"]')
        ?.click();
    });
    expect(
      mounted.container.querySelector("[data-optimistic-queue-message]")?.textContent,
    ).toContain("Not sent");
  });

  test("a failed send offers no Steer", async () => {
    const steered: string[] = [];
    mounted = await renderComponent(render(sent({ state: "failed" }), [], steered));
    expect(steerButton().disabled).toBe(true);
  });

  test("a message the agent started first is not steered; the others waiting still are", async () => {
    const steered: string[] = [];
    const older = fakeTurn({
      id: "44444444-4444-4444-8444-444444444444",
      prompt: "older queued prompt",
    });
    mounted = await renderComponent(render(sent(), [older], steered));
    await collapse();
    await act(async () => steerButton().click());
    // Nothing is sent while the just-sent message is still landing.
    expect(steered).toEqual([]);
    // The queue read at version 2 no longer has it: the agent took it.
    await mounted.rerender(
      render(
        sent({ state: "queued", turnId: SENT_TURN_ID, appliedQueueVersion: 2 }),
        [older],
        steered,
        2,
      ),
    );
    await flush();
    expect(steered).toEqual([older.id]);
    expect(steerButton().querySelector(".animate-og-spin")).toBeNull();
  });

  test("a message the agent started directly is not steered", async () => {
    const steered: string[] = [];
    mounted = await renderComponent(render(sent(), [], steered));
    await act(async () => steerButton().click());
    // The agent was free, so the send went straight into the chat and runs.
    await mounted.rerender(
      render([sent({ destination: "chat", state: "queued", turnId: SENT_TURN_ID })], [], steered),
    );
    await flush();
    expect(steered).toEqual([]);
    expect(steerButton()).toBeNull();
  });

  test("waiting and just-sent messages are steered together, in order, once all have landed", async () => {
    const steered: string[] = [];
    const older = fakeTurn({
      id: "44444444-4444-4444-8444-444444444444",
      prompt: "older queued prompt",
    });
    const NEXT_TURN_ID = "55555555-5555-4555-8555-555555555555";
    const nextTurn = fakeTurn({ id: NEXT_TURN_ID, prompt: "And the pricing page" });
    const next = (overrides: Partial<ComposerOptimisticMessage> = {}) =>
      sent({ clientEventId: "client-send-steer-2", text: "And the pricing page", ...overrides });
    mounted = await renderComponent(render([sent(), next()], [older], steered));
    await collapse();
    expect(steerButton().textContent).toBe("Steer 3");
    await act(async () => steerButton().click());
    expect(steerButton().disabled).toBe(true);
    expect(steered).toEqual([]);
    // One has landed; the other is still on its way.
    await mounted.rerender(
      render(
        [sent({ state: "queued", turnId: SENT_TURN_ID, appliedQueueVersion: 2 }), next()],
        [older, sentTurn],
        steered,
        2,
      ),
    );
    await flush();
    expect(steered).toEqual([]);
    await mounted.rerender(
      render(
        [
          sent({ state: "queued", turnId: SENT_TURN_ID, appliedQueueVersion: 2 }),
          next({ state: "queued", turnId: NEXT_TURN_ID, appliedQueueVersion: 3 }),
        ],
        [older, sentTurn, nextTurn],
        steered,
        3,
      ),
    );
    await flush();
    expect(steered).toEqual([`${older.id}+${SENT_TURN_ID}+${NEXT_TURN_ID}`]);
    // Never twice, even as the queue keeps re-rendering.
    await mounted.rerender(
      render(
        [
          sent({ state: "queued", turnId: SENT_TURN_ID, appliedQueueVersion: 2 }),
          next({ state: "queued", turnId: NEXT_TURN_ID, appliedQueueVersion: 3 }),
        ],
        [older, sentTurn, nextTurn],
        steered,
        3,
      ),
    );
    await flush();
    expect(steered).toHaveLength(1);
  });

  test("a message something else already acts on is left to that action", async () => {
    const steered: string[] = [];
    mounted = await renderComponent(render(sent(), [], steered));
    await act(async () => steerButton().click());
    // An Up recall (the queue's Edit) on this message is already in flight.
    await mounted.rerender(
      render(
        sent({ state: "queued", turnId: SENT_TURN_ID, appliedQueueVersion: 2 }),
        [sentTurn],
        steered,
        2,
        {
          mutating: true,
          mutationFor: (turnId) => (turnId === SENT_TURN_ID ? "edit" : null),
        },
      ),
    );
    await flush();
    await mounted.rerender(
      render(
        sent({ state: "queued", turnId: SENT_TURN_ID, appliedQueueVersion: 2 }),
        [sentTurn],
        steered,
        2,
      ),
    );
    await flush();
    expect(steered).toEqual([]);
  });

  test("waits for another queue change to apply, then steers", async () => {
    const steered: string[] = [];
    mounted = await renderComponent(render(sent(), [], steered));
    await act(async () => steerButton().click());
    const landed = sent({ state: "queued", turnId: SENT_TURN_ID, appliedQueueVersion: 2 });
    await mounted.rerender(render(landed, [sentTurn], steered, 2, { mutating: true }));
    await flush();
    expect(steered).toEqual([]);
    await mounted.rerender(render(landed, [sentTurn], steered, 2));
    await flush();
    expect(steered).toEqual([SENT_TURN_ID]);
  });
});

describe("SessionChrome needs you", () => {
  test("says what the waiting approval asks and opens its card, with no panel", async () => {
    const opened: string[] = [];
    mounted = await renderComponent(
      <SessionChrome
        sessionStatus="requires_action"
        queue={queue({ queue: [] })}
        needsYou={{
          kind: "approval",
          title: "Attach acme/api to this chat",
          count: 1,
          onOpen: () => opened.push("card"),
        }}
      />,
    );
    const chip = mounted.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="needs"]',
    )!;
    expect(chip).not.toBeNull();
    expect(chip.textContent).toBe("Needs your approvalAttach acme/api to this chat");
    expect(chip.getAttribute("aria-label")).toBe(
      "Needs your approval: Attach acme/api to this chat",
    );
    expect(chip.hasAttribute("aria-expanded")).toBe(false);
    await act(async () => chip.click());
    await flush(50);
    expect(opened).toEqual(["card"]);
    expect(mounted.container.querySelector('[data-og-session-chrome-open="true"]')).toBeNull();
  });

  test("names several approvals and an open question in their own words", () => {
    // Worded as the session list's waiting reason, not as if all were the first.
    const several = sessionChromeNeedsYouPresentation(englishText, {
      kind: "approval",
      title: "Send a message",
      count: 3,
    });
    expect(several.label).toBe("Needs your approval");
    expect(several.title).toBe(
      englishText("sessionChrome.needsYouMore", { title: "Send a message", count: 2 }),
    );
    expect(several.title).toMatch(/^Send a message \(\+2\smore\)$/u);
    expect(several.accessibleLabel).toBe(`Needs your approval: ${several.title}`);
    expect(
      sessionChromeNeedsYouPresentation(englishText, {
        kind: "question",
        title: "Which\nregion?",
        count: 1,
      }),
    ).toEqual({
      label: "Needs your answer",
      title: "Which region?",
      accessibleLabel: "Needs your answer: Which region?",
    });
  });
});

describe("SessionChrome waiting cards", () => {
  const cardsChip = (within: ParentNode) =>
    within.querySelector<HTMLButtonElement>('[data-og-session-chrome-signal="cards"]');

  test("the chip leads the row, says how many wait and opens them, with no panel", async () => {
    const opened: string[] = [];
    mounted = await renderComponent(
      <SessionChrome
        queue={queue()}
        composer={composer()}
        goal={goal()}
        waitingCards={{ count: 3, onOpen: () => opened.push("cards") }}
      />,
    );
    const chip = cardsChip(mounted.container)!;
    expect(chip.textContent).toMatch(/^3\scards$/u);
    expect(chip.getAttribute("aria-label")).toMatch(/^3\scards are waiting for you\. Show them$/u);
    expect(chip.hasAttribute("aria-expanded")).toBe(false);
    expect(mounted.container.querySelector("[data-og-session-chrome-signal]")).toBe(chip);
    // It keeps its size; the goal's state gives way before how much is queued does.
    const group = (id: string) =>
      mounted!.container
        .querySelector(`[data-og-session-chrome-signal="${id}"]`)!
        .closest('[role="group"]')!
        .className.split(" ");
    expect(group("cards")).toContain("shrink-0");
    expect(group("goal")).toContain("shrink");
    expect(group("queue")).toContain("shrink-[9999]");
    // What is open under the row stays as it is.
    const panel = () =>
      mounted!.container
        .querySelector("[data-og-session-chrome-open]")!
        .getAttribute("data-og-session-chrome-open") +
      [...mounted!.container.querySelectorAll('[aria-expanded="true"]')]
        .map((each) => each.getAttribute("aria-label"))
        .join();
    const before = panel();
    await act(async () => chip.click());
    await flush(50);
    expect(opened).toEqual(["cards"]);
    expect(panel()).toBe(before);
  });

  test("on a phone it floats first, beside the goal, and the row keeps the queue", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue()}
        composer={composer()}
        goal={goal()}
        waitingCards={{ count: 1, onOpen: () => undefined }}
        floatingSignals
      />,
    );
    const lane = mounted.container.querySelector("[data-og-session-chrome-floating]")!;
    expect(
      [...lane.querySelectorAll<HTMLElement>("[data-og-session-chrome-signal]")].map(
        (each) => each.dataset.ogSessionChromeSignal,
      ),
    ).toEqual(["cards", "goal"]);
    expect(cardsChip(lane)!.textContent).toMatch(/^1\scard$/u);
    const rail = mounted.container.querySelector("[data-og-session-chrome-rail]")!;
    expect(cardsChip(rail)).toBeNull();
  });

  test("nothing shows while no card waits, and the row is as it was", async () => {
    mounted = await renderComponent(
      <SessionChrome
        queue={queue()}
        composer={composer()}
        goal={goal()}
        waitingCards={{ count: 0, onOpen: () => undefined }}
      />,
    );
    expect(cardsChip(mounted.container)).toBeNull();
    expect(
      mounted.container
        .querySelector('[data-og-session-chrome-signal="goal"]')!
        .closest('[role="group"]')!
        .className.split(" "),
    ).toContain("shrink-0");
  });
});
