import { describe, expect, test } from "bun:test";
import {
  capacityWaitAgentNoticeNeedsRestating,
  capacityWaitAttention,
  capacityWaitNoticeMarker,
  capacityWaitNotificationPayload,
  capacityWaitParentExplanation,
  capacityWaitPersonNoticeNeedsRestating,
  capacityWaitToldReset,
  readCapacityWaitNotice,
} from "../src/capacity-wait-attention";

const turnId = "00000000-0000-4000-8000-000000000001";

describe("the person's capacity-wait notification", () => {
  test("an unclassified Codex wait does not claim the accounts are busy", () => {
    const payload = capacityWaitNotificationPayload({
      turnId,
      provider: "codex",
      resetsAt: new Date("2026-11-11T21:35:31.000Z"),
      waitReason: "no_eligible_capacity",
    });
    expect(payload.title).toBe("Chat waiting for Codex capacity");
    expect(payload.body).toBe(
      "No Codex subscription can serve this turn right now. Your message will be answered as soon as one has room, expected around 2026-11-11 21:35 UTC. To continue sooner, switch the chat to another model; its waiting turn continues on that model.",
    );
  });

  test("an unknown earliest time names no date", () => {
    const payload = capacityWaitNotificationPayload({ turnId, provider: "codex", resetsAt: null });
    expect(payload.body).toBe(
      "No Codex subscription can serve this turn right now. Your message will be answered as soon as one has room. To continue sooner, switch the chat to another model; its waiting turn continues on that model.",
    );
  });

  test.each([
    [
      "codex_relogin_required",
      "The Codex account “Primary” needs a new sign-in. An admin must reconnect it.",
      null,
    ],
    [
      "codex_plan_no_capacity",
      "The ChatGPT plans available to this chat don’t provide Codex capacity for this model.",
      null,
    ],
    [
      "codex_rate_limited",
      "Codex is rate-limited. This turn continues automatically when an account has capacity again. Expected around 2026-11-11 21:35 UTC.",
      new Date("2026-11-11T21:35:31.000Z"),
    ],
  ] as const)("explains %s without treating it as a busy pool", (waitReason, text, resetsAt) => {
    const { body } = capacityWaitNotificationPayload({
      turnId,
      provider: "codex",
      resetsAt,
      waitReason,
      waitAccount: { label: "“Primary”", personal: false },
    });
    expect(body).toStartWith(text);
    expect(body).not.toContain("busy");
  });

  test("a chat pinned to an account names it and offers automatic account choice, not a model", () => {
    const pinned = capacityWaitNotificationPayload({
      turnId,
      provider: "claude",
      resetsAt: new Date("2026-11-28T18:00:00.000Z"),
      waitReason: "pinned_account_unavailable",
      waitAccount: { label: "“Team Max”", personal: false },
    });
    expect(pinned.title).toBe("Chat waiting for its pinned Claude account");
    expect(pinned.body).toBe(
      "This chat is pinned to the Claude account “Team Max”, which has no capacity until about 2026-11-28 18:00 UTC. It continues by itself then, or sooner on another account once the chat is switched back to automatic account choice.",
    );
    expect(pinned.body).not.toContain("model");
    // Unnamed (no label, or only an email) and with no known reset.
    const unnamed = capacityWaitNotificationPayload({
      turnId,
      provider: "codex",
      resetsAt: null,
      waitReason: "pinned_account_unavailable",
    });
    expect(unnamed.body).toBe(
      "This chat is pinned to the Codex account, which has no capacity right now. It continues by itself when that account has room again, or sooner on another account once the chat is switched back to automatic account choice.",
    );
  });

  test("a wait with another reason keeps its own explanation", () => {
    // A wait only a person can end says how, and promises nothing by itself.
    const disabled = capacityWaitNotificationPayload({
      turnId,
      provider: "codex",
      resetsAt: null,
      waitReason: "pinned_account_disabled",
    });
    expect(disabled.body).toBe(
      "The Codex account pinned to this chat is turned off. Turn it back on, choose another account, or switch the chat to automatic. Waiting alone will not fix this.",
    );
    expect(disabled.title).toBe("Chat waiting for its pinned Codex account");
  });

  test("a model the workspace does not allow names the way to continue and no time", () => {
    const payload = capacityWaitNotificationPayload({
      turnId,
      provider: "codex",
      // Even when handed one, a wait only a person can end names no time.
      resetsAt: new Date("2026-12-19T22:36:00.000Z"),
      waitReason: "model_not_allowed",
    });
    expect(payload.title).toBe("Chat's model isn't allowed here");
    expect(payload.body).toBe(
      "This model is not allowed for the Codex subscriptions available here. This turn continues if that changes. To continue, switch the chat to another model, or ask a workspace admin to allow this model here; its waiting turn continues on the model it can use.",
    );
    expect(payload.origin.facts).toMatchObject({ resetsAt: null, actionRequired: true });
  });

  test("records a platform origin with the facts its text is built from", () => {
    const pinned = capacityWaitNotificationPayload({
      turnId,
      provider: "claude",
      resetsAt: new Date("2026-11-28T18:00:00.000Z"),
      waitReason: "pinned_account_unavailable",
      waitAccount: { label: "Team Max", personal: false },
    });
    expect(pinned.origin).toEqual({
      kind: "platform",
      type: "capacity_wait",
      facts: {
        turnId,
        provider: "claude",
        reason: "pinned_account_unavailable",
        resetsAt: "2026-11-28T18:00:00.000Z",
        actionRequired: false,
        pinnedAccount: true,
        accountLabel: "Team Max",
        accountPersonal: false,
      },
    });
    const busy = capacityWaitNotificationPayload({ turnId, provider: "codex", resetsAt: null });
    expect(busy.origin).toEqual({
      kind: "platform",
      type: "capacity_wait",
      facts: {
        turnId,
        provider: "codex",
        reason: "no_eligible_capacity",
        resetsAt: null,
        actionRequired: false,
        pinnedAccount: false,
      },
    });
  });
});

describe("the reset a person and agents are told", () => {
  const now = new Date("2026-12-19T22:00:00.000Z");
  const retry = new Date("2026-12-19T22:02:00.000Z");
  const reset = new Date("2026-12-19T23:30:00.000Z");

  test("is a real reset still ahead, never a recheck time", () => {
    // A recheck time still makes the wait long or short, but no one is told it.
    expect(
      capacityWaitAttention({
        waitReason: "no_eligible_capacity",
        earliestResetAt: null,
        healthRetryAt: new Date("2026-12-19T22:30:00.000Z"),
        now,
      }),
    ).toEqual({ resetsAt: null });
    expect(
      capacityWaitAttention({
        waitReason: "no_eligible_capacity",
        earliestResetAt: null,
        healthRetryAt: retry,
        now,
      }),
    ).toBeNull();
    expect(
      capacityWaitAttention({
        waitReason: "no_eligible_capacity",
        earliestResetAt: reset,
        healthRetryAt: retry,
        now,
      }),
    ).toEqual({ resetsAt: reset });
    // A reset that passed without capacity no longer says when.
    expect(
      capacityWaitToldReset("codex_rate_limited", new Date("2026-12-19T21:00:00.000Z"), now),
    ).toBeNull();
  });

  test("is none, for a person and agents alike, when only a person can end the wait", () => {
    expect(
      capacityWaitAttention({
        waitReason: "model_not_allowed",
        earliestResetAt: null,
        healthRetryAt: retry,
        now,
      }),
    ).toEqual({ resetsAt: null });
    expect(
      capacityWaitAttention({
        waitReason: "pinned_account_disabled",
        earliestResetAt: reset,
        healthRetryAt: null,
        now,
      }),
    ).toEqual({ resetsAt: null });
  });
});

describe("telling agents again", () => {
  const now = new Date("2026-12-19T22:00:00.000Z");
  const told = (resetsAt: Date | null) =>
    readCapacityWaitNotice(
      {
        capacityWaitParentNoticeV1: capacityWaitNoticeMarker(
          "child-waiting-capacity:c:w",
          resetsAt,
        ),
      },
      "capacityWaitParentNoticeV1",
    )!;
  const ahead = new Date("2026-12-19T23:30:00.000Z");
  const passed = new Date("2026-12-19T21:30:00.000Z");

  test("follows a real reset that becomes known, binds later or passes", () => {
    expect(capacityWaitAgentNoticeNeedsRestating(told(null), ahead, now)).toBe(true);
    expect(
      capacityWaitAgentNoticeNeedsRestating(told(ahead), new Date("2026-12-20T02:00:00.000Z"), now),
    ).toBe(true);
    expect(capacityWaitAgentNoticeNeedsRestating(told(passed), null, now)).toBe(true);
    expect(capacityWaitAgentNoticeNeedsRestating(told(passed), ahead, now)).toBe(true);
  });

  test("stays quiet otherwise", () => {
    // Still unknown, unchanged, the same minute, or sooner.
    expect(capacityWaitAgentNoticeNeedsRestating(told(null), null, now)).toBe(false);
    expect(capacityWaitAgentNoticeNeedsRestating(told(ahead), ahead, now)).toBe(false);
    expect(
      capacityWaitAgentNoticeNeedsRestating(told(ahead), new Date("2026-12-19T23:30:40.000Z"), now),
    ).toBe(false);
    expect(
      capacityWaitAgentNoticeNeedsRestating(told(ahead), new Date("2026-12-19T22:45:00.000Z"), now),
    ).toBe(false);
    // A check that finds no reset for now leaves a told reset that still lies ahead.
    expect(capacityWaitAgentNoticeNeedsRestating(told(ahead), null, now)).toBe(false);
  });

  test("a marker that does not record what it told is restated", () => {
    const legacy = readCapacityWaitNotice(
      { capacityWaitParentNoticeV1: { key: "child-waiting-capacity:c:w" } },
      "capacityWaitParentNoticeV1",
    )!;
    expect(capacityWaitAgentNoticeNeedsRestating(legacy, null, now)).toBe(true);
  });
});

describe("what a worker's parent is told the wait is about", () => {
  test("the wait's own explanation, or the reason of a wait only a person can end", () => {
    expect(capacityWaitParentExplanation("model_not_allowed", "Codex")).toBe(
      "This model is not allowed for the Codex subscriptions available here. This turn continues if that changes.",
    );
    expect(
      capacityWaitParentExplanation("codex_relogin_required", "Codex", {
        label: "“Primary”",
        personal: false,
      }),
    ).toBe("The Codex account “Primary” needs a new sign-in. An admin must reconnect it.");
    expect(capacityWaitParentExplanation("accepted_authority_unavailable", "Codex")).toBe(
      "This work was accepted before the account move and its account access could not be carried. Send it again to continue.",
    );
    expect(capacityWaitParentExplanation("pinned_account_disabled", "Codex")).toContain(
      "Waiting alone will not fix this.",
    );
    expect(capacityWaitParentExplanation("no_eligible_capacity", "Codex")).toBeUndefined();
    expect(capacityWaitParentExplanation("compaction_provider_locked", "Codex")).toBeUndefined();
  });
});

describe("updating the person's open notification", () => {
  const key = "capacity-wait:turn";
  const now = new Date("2026-12-19T22:10:00.000Z");
  const told = (reason: string, shown: Date | null, explanation?: string) =>
    readCapacityWaitNotice({
      capacityWaitNoticeV1: capacityWaitNoticeMarker(
        key,
        new Date("2026-12-19T22:02:00.000Z"),
        explanation,
        { reason, resetsAt: shown },
      ),
    })!;

  test("waits for its meaning to change", () => {
    const reset = new Date("2026-12-19T23:30:00.000Z");
    const marker = told("no_eligible_capacity", reset);
    expect(marker).toMatchObject({
      shownReason: "no_eligible_capacity",
      shownResetsAt: reset.toISOString(),
    });
    // Same reason and reset (to the minute it shows), or an earlier reset.
    for (const next of [reset, new Date("2026-12-19T23:30:40.000Z"), new Date(0)]) {
      expect(
        capacityWaitPersonNoticeNeedsRestating(
          marker,
          {
            reason: "no_eligible_capacity",
            shownResetsAt: next,
          },
          now,
        ),
      ).toBe(false);
    }
    // A check that finds no reset while the shown one still lies ahead keeps
    // it, by the same rule as agents: an account's reset can be hidden and
    // shown again between checks as its model list expires and is re-read.
    expect(
      capacityWaitPersonNoticeNeedsRestating(
        marker,
        { reason: "no_eligible_capacity", shownResetsAt: null },
        now,
      ),
    ).toBe(false);
    // A later reset, a shown reset that passed, another reason or explanation.
    expect(
      capacityWaitPersonNoticeNeedsRestating(
        marker,
        {
          reason: "no_eligible_capacity",
          shownResetsAt: new Date("2026-12-19T23:45:00.000Z"),
        },
        now,
      ),
    ).toBe(true);
    expect(
      capacityWaitPersonNoticeNeedsRestating(
        marker,
        { reason: "no_eligible_capacity", shownResetsAt: null },
        new Date("2026-12-19T23:30:00.000Z"),
      ),
    ).toBe(true);
    expect(
      capacityWaitPersonNoticeNeedsRestating(
        marker,
        {
          reason: "model_not_allowed",
          shownResetsAt: null,
        },
        now,
      ),
    ).toBe(true);
    expect(
      capacityWaitPersonNoticeNeedsRestating(
        marker,
        {
          reason: "no_eligible_capacity",
          shownResetsAt: reset,
          explanation: "Something else.",
        },
        now,
      ),
    ).toBe(true);
    // No time shown stays unchanged until a real reset appears.
    const blocked = told("model_not_allowed", null);
    expect(
      capacityWaitPersonNoticeNeedsRestating(
        blocked,
        {
          reason: "model_not_allowed",
          shownResetsAt: null,
        },
        now,
      ),
    ).toBe(false);
  });

  test("a notification that did not record what it shows is updated once", () => {
    const legacy = readCapacityWaitNotice({
      capacityWaitNoticeV1: { key, resetsAt: "2026-12-19T22:02:00.000Z" },
    })!;
    expect(legacy.shownReason).toBeUndefined();
    expect(
      capacityWaitPersonNoticeNeedsRestating(
        legacy,
        {
          reason: "model_not_allowed",
          shownResetsAt: null,
        },
        now,
      ),
    ).toBe(true);
  });
});
