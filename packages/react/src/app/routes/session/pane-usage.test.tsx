import { expect, mock, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";
import { actRun, registerDom, renderHook } from "../../../../test/render-hook";

registerDom();
const { usePaneUsage } = await import("./pane-usage");
type Input = Parameters<typeof usePaneUsage>[0];

const resetsAt = "2026-12-16T18:00:00.000Z";
const wait = (type: string, payload: Record<string, unknown>) =>
  ({
    id: "wait",
    type,
    sequence: 3,
    turnId: "turn-1",
    payload: { waitReason: "no_eligible_capacity", resetsAt, ...payload },
  }) as unknown as SessionEvent;

/** A chat on Codex waiting for capacity; the person then picks a Claude model. */
async function pickClaude(events: SessionEvent[]) {
  const steerMessage = mock(async () => ({}));
  const input = (model: string) =>
    ({
      tools: { connectionAccounts: {}, readChatSendContext: () => ({ blocked: null, extras: {} }) },
      sending: { workspace: null, composer: {} },
      modelChoice: { model, reasoningEffort: "high", latencyMode: "standard" },
      delivery: { admissionControl: { state: "running" }, timelineWithStartup: [] },
      props: {
        session: {
          id: "chat-1",
          workspaceId: "workspace-1",
          model: "codex/gpt-6-astra",
          status: "waiting_capacity",
          activeTurnId: "turn-1",
        },
        events,
        queue: { effectiveControl: { state: "running" }, refresh: async () => {} },
        onReloadSession: async () => {},
      },
      context: {
        accessContext: {
          subjectId: "user:1",
          workspaceGrants: [{ workspaceId: "workspace-1", permissions: ["sessions:control"] }],
        },
        client: { steerMessage },
      },
      readOnlyArchive: null,
      terminal: false,
      setModelPickerSession: () => {},
    }) as unknown as Input;
  const hook = await renderHook(usePaneUsage, input("codex/gpt-6-astra"));
  const headline = hook.result.current.codexUsageChoice?.headline;
  await actRun(() => hook.result.current.usageModelSwitch.modelPicked("claude/claude-opus-5-6"));
  await hook.rerender(input("claude/claude-opus-5-6"));
  await hook.unmount();
  return { headline, steered: steerMessage.mock.calls.length };
}

test("picking another model continues a chat that waits for Codex", async () => {
  expect(await pickClaude([wait("codex.capacity.waiting", {})])).toEqual({
    headline: "Codex usage limit reached.",
    steered: 1,
  });
});

test("it still continues when the wait is not among the loaded events", async () => {
  expect(await pickClaude([])).toEqual({ headline: undefined, steered: 1 });
});

test("an earlier run waiting for Claude is named and is not replaced by the pick", async () => {
  expect(
    await pickClaude([wait("turn.capacity_waiting", { provider: "claude-subscription" })]),
  ).toEqual({ headline: "Earlier run: Claude usage limit reached.", steered: 0 });
});
