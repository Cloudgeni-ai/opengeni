// Opening a chat reads the session header's last started turn (and its serving
// model account) once. The shared event feed mounts empty and then receives
// the chat's historical tail while that first read is in flight; the tail's
// turn.started for the turn the read already shows, and the account selection
// serving it, must not read again. Any other turn or selection still does.
import type { SessionEvent, SessionTurn } from "@opengeni/sdk";
import { afterEach, describe, expect, test } from "bun:test";

import { useLastStartedTurnPolicy } from "../src/hooks/use-last-started-turn-policy";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import { flush, registerDom, renderHook } from "./render-hook";

registerDom();

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

function turnStarted(sequence: number, turnId: string): SessionEvent {
  return {
    sequence,
    type: "turn.started",
    turnId,
    sessionId: SESSION_ID,
    workspaceId: WORKSPACE_ID,
    payload: {},
  } as unknown as SessionEvent;
}

function accountSelected(
  sequence: number,
  turnId: string,
  modelId: string,
  reasoningEffort = "medium",
): SessionEvent {
  return {
    sequence,
    type: "subscription.account.selected",
    turnId,
    sessionId: SESSION_ID,
    workspaceId: WORKSPACE_ID,
    payload: {
      provider: "codex",
      connectionId: null,
      modelId,
      preferredModelId: "model-x",
      reasoningEffort,
      latencyMode: "standard",
    },
  } as unknown as SessionEvent;
}

function policyClient() {
  type Serving = { turnId: string; modelId: string; reasoningEffort: string } | null;
  let latest = "turn-1";
  let turnReads = 0;
  let accountReads = 0;
  // The serving model the latest account selection reports, or null.
  let serving: Serving = null;
  let held: Array<() => void> | null = null;
  // What the read in progress saw: the account read reports the selection
  // current when the read started, as a read that crossed a switch would.
  let servingAtRead: Serving = null;
  const client = fakeClient({
    listTurns: async () => {
      turnReads += 1;
      const seen = latest;
      servingAtRead = serving;
      if (held) await new Promise<void>((resolve) => held?.push(resolve));
      return [
        {
          id: seen,
          model: "model-x",
          reasoningEffort: "medium",
          latencyMode: "standard",
        } as unknown as SessionTurn,
      ];
    },
    getSessionModelAccount: async () => {
      accountReads += 1;
      return {
        serving: servingAtRead && {
          ...servingAtRead,
          provider: "codex",
          connectionId: null,
          preferredModelId: "model-x",
          latencyMode: "standard",
        },
      } as never;
    },
  } as never);
  return {
    client,
    turnReads: () => turnReads,
    accountReads: () => accountReads,
    serve: (next: typeof serving) => {
      serving = next;
    },
    startTurn: (turnId: string) => {
      latest = turnId;
    },
    hold: () => {
      held = [];
    },
    release: () => {
      const waiting = held ?? [];
      held = null;
      for (const resolve of waiting) resolve();
    },
  };
}

async function renderPolicy(client: ReturnType<typeof policyClient>["client"]) {
  const hook = await renderHook(
    ({ events }: { events: SessionEvent[] }) =>
      useLastStartedTurnPolicy(SESSION_ID, {
        client,
        workspaceId: WORKSPACE_ID,
        events,
        includeServingModel: true,
      }),
    { events: [] as SessionEvent[] },
  );
  cleanup = hook.unmount;
  return hook;
}

describe("the session header's last started turn", () => {
  test("the feed's tail arriving during the first read does not read again", async () => {
    const reads = policyClient();
    reads.hold();
    const hook = await renderPolicy(reads.client);
    await flush();
    expect(reads.turnReads()).toBe(1);

    // The historical tail lands while the first read is in flight.
    await hook.rerender({ events: [turnStarted(1, "user-turn"), turnStarted(7, "turn-1")] });
    await flush();
    reads.release();
    await flush();
    await flush();
    expect(hook.result.current.policy?.turnId).toBe("turn-1");
    expect(reads.turnReads()).toBe(1);
    expect(reads.accountReads()).toBe(1);
  });

  test("a turn the first read predates reads again once it lands", async () => {
    const reads = policyClient();
    reads.hold();
    const hook = await renderPolicy(reads.client);
    await flush();
    await hook.rerender({ events: [turnStarted(7, "turn-1")] });
    await flush();
    // A newer turn starts while the first read (which saw turn-1) is in flight.
    reads.startTurn("turn-2");
    await hook.rerender({ events: [turnStarted(7, "turn-1"), turnStarted(8, "turn-2")] });
    await flush();
    reads.release();
    await flush();
    await flush();
    expect(reads.turnReads()).toBe(2);
    expect(hook.result.current.policy?.turnId).toBe("turn-2");
  });

  test("a live turn.started for a new turn reads again", async () => {
    const reads = policyClient();
    const hook = await renderPolicy(reads.client);
    await flush();
    await hook.rerender({ events: [turnStarted(7, "turn-1")] });
    await flush();
    expect(reads.turnReads()).toBe(1);

    reads.startTurn("turn-2");
    await hook.rerender({ events: [turnStarted(7, "turn-1"), turnStarted(8, "turn-2")] });
    await flush();
    await flush();
    expect(reads.turnReads()).toBe(2);
    expect(reads.accountReads()).toBe(2);
    expect(hook.result.current.policy?.turnId).toBe("turn-2");
  });

  test("a subscription chat's tail selection already served does not read again", async () => {
    const reads = policyClient();
    reads.serve({ turnId: "turn-1", modelId: "model-served", reasoningEffort: "medium" });
    reads.hold();
    const hook = await renderPolicy(reads.client);
    await flush();
    await hook.rerender({
      events: [turnStarted(7, "turn-1"), accountSelected(8, "turn-1", "model-served")],
    });
    await flush();
    reads.release();
    await flush();
    await flush();
    expect(hook.result.current.policy?.model).toBe("model-served");
    expect(reads.turnReads()).toBe(1);
    expect(reads.accountReads()).toBe(1);
  });

  test("a selection serving another model reads again", async () => {
    const reads = policyClient();
    reads.serve({ turnId: "turn-1", modelId: "model-served", reasoningEffort: "medium" });
    const hook = await renderPolicy(reads.client);
    await flush();
    await hook.rerender({
      events: [turnStarted(7, "turn-1"), accountSelected(8, "turn-1", "model-served")],
    });
    await flush();
    expect(reads.accountReads()).toBe(1);

    // The turn switches account and model mid-turn.
    reads.serve({ turnId: "turn-1", modelId: "model-fallback", reasoningEffort: "medium" });
    await hook.rerender({
      events: [
        turnStarted(7, "turn-1"),
        accountSelected(8, "turn-1", "model-served"),
        accountSelected(9, "turn-1", "model-fallback"),
      ],
    });
    await flush();
    await flush();
    expect(reads.accountReads()).toBe(2);
    expect(hook.result.current.policy?.model).toBe("model-fallback");
  });

  test("switching back while the re-read for a switch is in flight reads again", async () => {
    const reads = policyClient();
    reads.serve({ turnId: "turn-1", modelId: "model-a", reasoningEffort: "medium" });
    const hook = await renderPolicy(reads.client);
    await flush();
    const shown = [turnStarted(7, "turn-1"), accountSelected(8, "turn-1", "model-a")];
    await hook.rerender({ events: shown });
    await flush();
    expect(hook.result.current.policy?.model).toBe("model-a");

    // A → B: the re-read sees B and is still in flight…
    reads.hold();
    reads.serve({ turnId: "turn-1", modelId: "model-b", reasoningEffort: "medium" });
    const toB = [...shown, accountSelected(9, "turn-1", "model-b")];
    await hook.rerender({ events: toB });
    await flush();
    // …when the turn switches back to A, which matches the finished read.
    reads.serve({ turnId: "turn-1", modelId: "model-a", reasoningEffort: "medium" });
    await hook.rerender({ events: [...toB, accountSelected(10, "turn-1", "model-a")] });
    await flush();
    reads.release();
    await flush();
    await flush();
    await flush();
    expect(hook.result.current.policy?.model).toBe("model-a");
    expect(reads.accountReads()).toBe(3);
  });
});
