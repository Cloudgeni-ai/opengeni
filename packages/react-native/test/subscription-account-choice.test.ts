import { afterEach, describe, expect, test } from "bun:test";
import { createOpenGeniText } from "@opengeni/react/messages";
import type {
  ChatClient,
  CodexAccount,
  ModelAccountChoiceOption,
  SessionModelAccountChoiceResponse,
} from "@opengeni/sdk";
import type { SubscriptionAccountState } from "@opengeni/react/subscription-account-model";
import { actRun, flush, registerDom, renderHook } from "../../react/test/render-hook";

/*
 * The chat's subscription account on the phone: the web header's state and
 * rules, shown as one quiet row in the model sheet only when there is
 * something to switch, and choosing through the same endpoints.
 */
registerDom();

const { subscriptionAccountChoiceView, useSubscriptionAccountChoice } =
  await import("../src/timeline/subscription-account");

const t = createOpenGeniText();
const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const LATER = "2026-12-20T15:00:00.000Z";

function account(
  id: string,
  label: string,
  usedPercent: number | null,
  extra: Partial<SubscriptionAccountState["accounts"][number]> = {},
): SubscriptionAccountState["accounts"][number] {
  return {
    id,
    label,
    email: null,
    plan: null,
    source: "workspace",
    status: "active",
    refusal: null,
    choosable: true,
    usage:
      usedPercent === null
        ? null
        : {
            observedAt: null,
            windows: [{ id: "five_hour", usedPercent, resetsAt: LATER, status: "ok" }],
            exhaustedUntil: null,
            exhaustedKind: null,
          },
    ...extra,
  };
}

function state(overrides: Partial<SubscriptionAccountState> = {}): SubscriptionAccountState {
  return {
    provider: "claude",
    loading: false,
    unavailable: false,
    accounts: [account("a", "Team 1", 36), account("b", "Team 2", 80)],
    current: null,
    currentHidden: false,
    serving: false,
    automatic: true,
    chosenId: null,
    waiting: false,
    usageCheck: "idle",
    choosing: false,
    choosingTarget: undefined,
    appliedTo: null,
    mutationError: null,
    ...overrides,
  };
}

describe("the account row", () => {
  test("stays hidden while loading, after a failed read, and with one account on Automatic", () => {
    expect(subscriptionAccountChoiceView(state({ loading: true }), t, NOW)).toBeNull();
    expect(subscriptionAccountChoiceView(state({ unavailable: true }), t, NOW)).toBeNull();
    expect(
      subscriptionAccountChoiceView(state({ accounts: [account("a", "Team 1", 36)] }), t, NOW),
    ).toBeNull();
  });

  test("with two accounts, offers Automatic and each account with what it has left", () => {
    const view = subscriptionAccountChoiceView(state(), t, NOW)!;
    expect(view.label).toBe("Account");
    expect(view.value).toBe("Automatic");
    expect(view.attention).toBe(false);
    expect(view.title).toBe("Use for next turn");
    expect(view.options).toEqual([
      { id: null, title: "Automatic", checked: true, disabled: false },
      { id: "a", title: "Team 1 · 64% left", checked: false, disabled: false },
      { id: "b", title: "Team 2 · 20% left", checked: false, disabled: false },
    ]);
    expect(view.receipt).toBeNull();
  });

  test("a single chosen account still shows, so the chat can return to Automatic", () => {
    const only = account("a", "Team 1", 36);
    const view = subscriptionAccountChoiceView(
      state({ accounts: [only], current: only, automatic: false, chosenId: "a" }),
      t,
      NOW,
    )!;
    expect(view.value).toBe("Team 1 · 64% left");
    expect(view.options.map((option) => [option.title, option.checked])).toEqual([
      ["Automatic", false],
      ["Team 1 · 64% left", true],
    ]);
  });

  test("a turn waiting on an exhausted pinned account reads as limited and retries on a pick", () => {
    const spent = account("a", "Team 1", 100);
    const view = subscriptionAccountChoiceView(
      state({
        provider: "codex",
        accounts: [spent, account("b", "Team 2", 10)],
        current: spent,
        serving: true,
        automatic: false,
        chosenId: "a",
        waiting: true,
      }),
      t,
      NOW,
    )!;
    expect(view.value).toBe("Team 1 · Limit reached");
    expect(view.attention).toBe(true);
    expect(view.title).toBe("Retry with");
    expect(view.options[2]).toEqual({
      id: "b",
      title: "Team 2 · 90% left",
      checked: false,
      disabled: false,
    });
  });

  test("an account that can't be chosen says why and can't be picked; nothing is picked mid-switch", () => {
    const view = subscriptionAccountChoiceView(
      state({
        accounts: [
          account("a", "Team 1", 36),
          account("b", "Team 2", null, { status: "needs_relogin", choosable: false }),
        ],
        choosing: true,
        choosingTarget: "a",
      }),
      t,
      NOW,
    )!;
    expect(view.options[2]).toEqual({
      id: "b",
      title: "Team 2 · Needs reconnect",
      checked: false,
      disabled: true,
    });
    expect(view.options.every((option) => option.disabled)).toBe(true);
    expect(view.choosing).toBe(true);
  });

  test("the receipt says whether the waiting turn or the next turn uses the choice", () => {
    expect(
      subscriptionAccountChoiceView(state({ appliedTo: "waiting_turn" }), t, NOW)!.receipt,
    ).toBe("Selection saved. Capacity is being rechecked.");
    expect(subscriptionAccountChoiceView(state({ appliedTo: "next_turn" }), t, NOW)!.receipt).toBe(
      "Selection saved for the next turn.",
    );
    expect(
      subscriptionAccountChoiceView(state({ mutationError: "Not allowed" }), t, NOW)!.error,
    ).toBe("Couldn't switch: Not allowed");
  });

  test("the host's words replace the built-in English", () => {
    const norwegian = createOpenGeniText({
      messages: {
        "native.timeline.subscriptionAccount.label": "Konto",
        "subscriptionAccount.automatic": "Automatisk",
        "native.timeline.subscriptionAccount.left": "{percent} % igjen",
      },
    });
    const view = subscriptionAccountChoiceView(state(), norwegian, NOW)!;
    expect([view.label, view.value, view.options[1]!.title]).toEqual([
      "Konto",
      "Automatisk",
      // A number keeps its unit on its line.
      "Team 1 · 64\u00a0% igjen",
    ]);
  });
});

function claudeOption(connectionId: string, label: string): ModelAccountChoiceOption {
  return {
    provider: "claude",
    connectionId,
    label,
    accountEmail: null,
    planType: null,
    status: "active",
    personal: false,
    source: "organization",
    allowedModelIds: null,
    choosable: true,
    refusal: null,
  } as ModelAccountChoiceOption;
}

function choice(): SessionModelAccountChoiceResponse {
  return {
    binding: null,
    bindings: [],
    accounts: [claudeOption("a", "Team 1"), claudeOption("b", "Team 2")],
  } as unknown as SessionModelAccountChoiceResponse;
}

const unmounts: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (unmounts.length > 0) await unmounts.pop()!();
});

describe("choosing", () => {
  test("a shared-core account is set through the session's model account, with its receipt", async () => {
    const requests: unknown[] = [];
    let appliedTo: "waiting_turn" | "next_turn" = "waiting_turn";
    const client = {
      getSessionModelAccount: async () => choice(),
      setSessionModelAccount: async (_w: string, _s: string, request: unknown) => {
        requests.push(request);
        return { appliedTo };
      },
    } as unknown as ChatClient;
    const hook = await renderHook(useSubscriptionAccountChoice, {
      client,
      workspaceId: "w",
      sessionId: "s",
      provider: "claude",
      events: [],
    });
    unmounts.push(hook.unmount);
    await flush();
    // Automatic is already in use: nothing to send.
    await actRun(() => hook.result.current.choose(null));
    await flush();
    expect(requests).toEqual([]);

    await actRun(() => hook.result.current.choose("b"));
    await flush();
    expect(requests).toEqual([{ connectionId: "b", provider: "claude" }]);
    expect(subscriptionAccountChoiceView(hook.result.current.state, t, NOW)!.receipt).toBe(
      "Selection saved. Capacity is being rechecked.",
    );

    appliedTo = "next_turn";
    await actRun(() => hook.result.current.choose("a"));
    await flush();
    expect(subscriptionAccountChoiceView(hook.result.current.state, t, NOW)!.receipt).toBe(
      "Selection saved for the next turn.",
    );
  });

  test("Codex pins through its session endpoint, and Automatic is its `auto` target", async () => {
    const pins: string[] = [];
    const codexAccount = (id: string, label: string) =>
      ({ id, label, status: "active", source: "organization" }) as CodexAccount;
    let pinned: string | null = "a";
    const client = {
      listSessionCodexAccounts: async () => ({
        accounts: [codexAccount("a", "Team 1"), codexAccount("b", "Team 2")],
        activeAccountId: null,
        settings: { rotationEnabled: false, rotationStrategy: "sharded", activeCredentialId: null },
        pinnedAccountId: pinned,
        lastAccountId: null,
        currentSelection: null,
        currentAccount: null,
      }),
      pinSessionCodexAccount: async (_w: string, _s: string, target: string) => {
        pins.push(target);
        pinned = target === "auto" ? null : target;
        return { pinned: target, appliedTo: "next_turn" };
      },
    } as unknown as ChatClient;
    const hook = await renderHook(useSubscriptionAccountChoice, {
      client,
      workspaceId: "w",
      sessionId: "s",
      provider: "codex",
      events: [],
    });
    unmounts.push(hook.unmount);
    await flush();
    expect(hook.result.current.state.chosenId).toBe("a");
    await actRun(() => hook.result.current.choose("a"));
    await actRun(() => hook.result.current.choose(null));
    await flush();
    expect(pins).toEqual(["auto"]);
    expect(subscriptionAccountChoiceView(hook.result.current.state, t, NOW)!.receipt).toBe(
      "Selection saved for the next turn.",
    );
  });
});
