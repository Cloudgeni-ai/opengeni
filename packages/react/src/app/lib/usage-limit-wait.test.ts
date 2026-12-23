import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";

import {
  currentCapacityWait,
  usageLimitHeadline,
  usageLimitWait,
  waitEventProvider,
  waitsForCodex,
} from "./usage-limit-wait";

const resetsAt = "2026-12-16T18:00:00.000Z";
const chat = { status: "waiting_capacity" as const, activeTurnId: "turn-1" };

function event(
  type: string,
  sequence: number,
  payload: Record<string, unknown> = {},
  turnId: string | null = "turn-1",
): SessionEvent {
  return { type, sequence, turnId, payload } as unknown as SessionEvent;
}
const limited = { waitReason: "no_eligible_capacity", resetsAt };
const claudeWait = (sequence: number, extra: Record<string, unknown> = {}, turnId = "turn-1") =>
  event(
    "turn.capacity_waiting",
    sequence,
    { provider: "claude-subscription", ...limited, ...extra },
    turnId,
  );
const codexWait = (sequence: number, extra: Record<string, unknown> = {}, turnId = "turn-1") =>
  event("codex.capacity.waiting", sequence, { ...limited, ...extra }, turnId);

describe("usage-limit wait", () => {
  test("names the waiting turn's provider, whatever the chat was switched to", () => {
    // Switched from Claude to Codex while an older run waits for Claude.
    const claude = usageLimitWait(chat, [claudeWait(3)])!;
    expect(claude).toEqual({ provider: "claude", resetsAt, scheduled: false });
    expect(usageLimitHeadline(claude, "codex")).toBe("Earlier run: Claude usage limit reached.");
    expect(usageLimitHeadline(claude, "claude")).toBe("Claude usage limit reached.");
    // And the other way round.
    const codex = usageLimitWait(chat, [codexWait(3)])!;
    expect(codex.provider).toBe("codex");
    expect(usageLimitHeadline(codex, "claude")).toBe("Earlier run: Codex usage limit reached.");
    expect(usageLimitHeadline(codex, "codex")).toBe("Codex usage limit reached.");
  });

  test("says when a schedule started the waiting turn", () => {
    const queued = (turnId: string) =>
      event("turn.queued", 1, { source: "scheduled_task", turnId }, null);
    const wait = usageLimitWait(chat, [queued("turn-1"), claudeWait(3)])!;
    expect(usageLimitHeadline(wait, "codex")).toBe(
      "Earlier scheduled run: Claude usage limit reached.",
    );
    expect(usageLimitWait(chat, [queued("turn-0"), claudeWait(3)])?.scheduled).toBe(false);
  });

  test("a wait that ended is not current, and a newer one replaces it", () => {
    for (const type of [
      "codex.capacity.superseded",
      "codex.capacity.resumed",
      "turn.started",
      "turn.completed",
      "turn.superseded",
      "turn.cancelled",
      "turn.failed",
    ]) {
      expect(usageLimitWait(chat, [codexWait(3), event(type, 4)])).toBeNull();
      expect(usageLimitWait(chat, [codexWait(3), event(type, 4), claudeWait(5)])?.provider).toBe(
        "claude",
      );
    }
    // Loaded newest-first answers the same.
    expect(currentCapacityWait(chat, [claudeWait(5), codexWait(3)])?.sequence).toBe(5);
  });

  test("a chat waits for Codex unless a loaded wait of its turn says otherwise", () => {
    expect(waitsForCodex(chat, [codexWait(3)])).toBe(true);
    expect(waitsForCodex(chat, [claudeWait(3)])).toBe(false);
    expect(waitsForCodex(chat, [codexWait(3), event("turn.superseded", 4)])).toBe(false);
    // Find or a message link can leave the wait out of the loaded events.
    expect(waitsForCodex(chat, [])).toBe(true);
    expect(waitsForCodex(chat, [claudeWait(3, {}, "turn-0")])).toBe(true);
    expect(waitsForCodex({ ...chat, status: "idle" }, [codexWait(3)])).toBe(false);
  });

  test("another turn's wait or ending is ignored", () => {
    expect(usageLimitWait(chat, [codexWait(9, {}, "turn-0")])).toBeNull();
    expect(usageLimitWait(chat, [claudeWait(3), codexWait(9, {}, "turn-0")])?.provider).toBe(
      "claude",
    );
    expect(
      usageLimitWait(chat, [claudeWait(3), event("turn.completed", 4, {}, "turn-0")])?.provider,
    ).toBe("claude");
  });

  test("only a waiting chat on a usage limit with a known reset counts", () => {
    expect(usageLimitWait({ ...chat, status: "idle" }, [claudeWait(3)])).toBeNull();
    expect(usageLimitWait(chat, [])).toBeNull();
    // No plan can serve the chat (for example it was disconnected).
    expect(usageLimitWait(chat, [codexWait(3, { resetsAt: null })])).toBeNull();
    // A turned-off or ineligible account needs a person, not a reset.
    expect(usageLimitWait(chat, [codexWait(3, { actionRequired: true })])).toBeNull();
    // The chat's own pinned account has its own notice.
    expect(
      usageLimitWait(chat, [claudeWait(3, { waitReason: "pinned_account_unavailable" })]),
    ).toBeNull();
    // An API key has no subscription to name.
    expect(usageLimitWait(chat, [claudeWait(3, { provider: "anthropic" })])).toBeNull();
    // Only older Codex waits left their reason out.
    expect(usageLimitWait(chat, [codexWait(3, { waitReason: undefined })])?.provider).toBe("codex");
    expect(usageLimitWait(chat, [claudeWait(3, { waitReason: undefined })])).toBeNull();
  });

  test("maps every subscription", () => {
    const provider = (id: string) =>
      waitEventProvider(event("turn.capacity_waiting", 1, { provider: id }));
    expect(provider("claude-subscription")).toBe("claude");
    expect(provider("supergrok-subscription")).toBe("xai");
    expect(provider("antigravity-subscription")).toBe("antigravity");
    expect(provider("openai")).toBeNull();
    expect(waitEventProvider(codexWait(1))).toBe("codex");
  });
});
