import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { ScheduledTaskAccountPlan } from "@opengeni/react/app/types";

beforeAll(() => {
  GlobalRegistrator.register();
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

const { ScheduleAccounts, scheduleAccountRowText, scheduleAccountsDescription } =
  await import("./schedule-accounts");

const billing = "11111111-1111-4111-8111-111111111111";
const revoked = "22222222-2222-4222-8222-222222222222";
const slack = "33333333-3333-4333-8333-333333333333";

const plan: ScheduledTaskAccountPlan = {
  connectors: [
    {
      id: "slack",
      name: "Slack",
      mode: "default",
      accounts: [{ connectionId: slack, label: "ana@example.com · Only me", scope: "personal" }],
      unavailablePins: [],
    },
    {
      id: "gmail",
      name: "Gmail",
      mode: "pinned",
      accounts: [],
      unavailablePins: [{ connectionId: revoked }],
    },
    {
      id: "billing",
      name: "Billing",
      mode: "pinned",
      accounts: [{ connectionId: billing, label: "billing@example.com", scope: "shared" }],
      unavailablePins: [],
    },
    { id: "notion", name: "Notion", mode: "default", accounts: [], unavailablePins: [] },
  ],
};

async function render(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  return {
    container,
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("schedule accounts", () => {
  test("shows what each connector would use now and offers to unpin a stale pin", async () => {
    const onUseCurrentAccounts = mock((_connectorId: string) => undefined);
    const view = await render(
      <ScheduleAccounts
        plan={plan}
        skipsRuns={false}
        canEdit
        busy={false}
        onUseCurrentAccounts={onUseCurrentAccounts}
      />,
    );
    try {
      const text = view.container.textContent ?? "";
      expect(text).toContain("ana@example.com · Only me");
      expect(text).toContain("Your current accounts");
      expect(text).toContain("The pinned account can no longer be used. Runs go without Gmail.");
      expect(text).toContain("No account connected. Runs go without Notion.");
      expect(text).toContain("billing@example.comPinned");
      // Only the stale pin offers a reset (a working pin changes in the editor), and the reset names it.
      const buttons = [...view.container.querySelectorAll("button")];
      expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
        "Use your current Gmail accounts",
      ]);
      await act(async () => buttons[0]!.click());
      expect(onUseCurrentAccounts).toHaveBeenCalledWith("gmail");
    } finally {
      await view.cleanup();
    }
  });

  test("a person who cannot edit sees the plan without actions", async () => {
    const view = await render(
      <ScheduleAccounts
        plan={plan}
        skipsRuns={false}
        canEdit={false}
        busy={false}
        onUseCurrentAccounts={() => undefined}
      />,
    );
    try {
      expect(view.container.querySelectorAll("button")).toHaveLength(0);
    } finally {
      await view.cleanup();
    }
  });

  test("says when a stale pin skips runs and when only some pins are gone", () => {
    expect(scheduleAccountRowText(plan.connectors[1]!, { skipsRuns: true }).note).toBe(
      "The pinned account can no longer be used. Runs are skipped until you change it.",
    );
    expect(
      scheduleAccountRowText(
        {
          id: "gmail",
          name: "Gmail",
          mode: "pinned",
          accounts: [{ connectionId: billing, label: "billing@example.com", scope: "shared" }],
          unavailablePins: [{ connectionId: revoked }],
        },
        { skipsRuns: false },
      ),
    ).toEqual({
      accounts: ["billing@example.com"],
      note: "Pinned. One pinned account can no longer be used.",
      stale: true,
    });
  });

  test("explains Default for chat schedules and schedules with and without pins", () => {
    expect(scheduleAccountsDescription({ runMode: "existing_session" }, plan)).toBe(
      "Runs use the chat's connectors with your current accounts.",
    );
    expect(scheduleAccountsDescription({ runMode: "new_session_per_run" }, plan)).toContain(
      "Pinned connectors use only the accounts you chose.",
    );
    expect(
      scheduleAccountsDescription(
        { runMode: "reusable_session" },
        { connectors: [plan.connectors[0]!] },
      ),
    ).toBe(
      "Each run uses your current accounts, so connecting or removing one counts from the next run.",
    );
  });

  test("two connectors of one service differ by address, and a signed-out one says so once with Reconnect", async () => {
    const jorgen = "44444444-4444-4444-8444-444444444444";
    const dynamics: ScheduledTaskAccountPlan = {
      connectors: [
        {
          id: "dynamics-sales",
          name: "Microsoft Dynamics",
          address: "contoso.crm4.dynamics.com",
          state: "signed_out",
          mode: "default",
          accounts: [],
          unavailablePins: [],
          signedOutAccounts: [
            {
              connectionId: jorgen,
              label: "jorgen@contoso.com",
              scope: "personal",
              status: "needs_reauth",
            },
          ],
        },
        {
          id: "dynamics-service",
          name: "Microsoft Dynamics",
          address: "contoso-service.crm4.dynamics.com",
          state: "ready",
          mode: "default",
          accounts: [{ connectionId: slack, label: "ana@contoso.com", scope: "personal" }],
          unavailablePins: [],
          signedOutAccounts: [],
        },
      ],
    };
    const onReconnect = mock((_connectorId: string) => undefined);
    const view = await render(
      <ScheduleAccounts
        plan={dynamics}
        skipsRuns={false}
        canEdit
        busy={false}
        onUseCurrentAccounts={() => undefined}
        onReconnect={onReconnect}
      />,
    );
    try {
      const text = view.container.textContent ?? "";
      expect(text).toContain("Microsoft Dynamics · contoso.crm4.dynamics.com");
      expect(text).toContain("Microsoft Dynamics · contoso-service.crm4.dynamics.com");
      expect(text).toContain("jorgen@contoso.comSigned out. Runs go without Microsoft Dynamics.");
      expect(text).not.toContain("No account connected");
      expect(text.match(/Signed out/gu)).toHaveLength(1);
      const buttons = [...view.container.querySelectorAll("button")];
      expect(buttons.map((button) => button.textContent)).toEqual(["Reconnect"]);
      expect(buttons[0]!.getAttribute("aria-label")).toBe(
        "Reconnect Microsoft Dynamics · contoso.crm4.dynamics.com",
      );
      await act(async () => buttons[0]!.click());
      expect(onReconnect).toHaveBeenCalledWith("dynamics-sales");
    } finally {
      await view.cleanup();
    }
  });

  test("the address shows only when another connector has the same name", async () => {
    const gmail = {
      id: "gmail",
      name: "Gmail",
      address: "gmailmcp.googleapis.com",
      state: "ready" as const,
      mode: "default" as const,
      accounts: [{ connectionId: slack, label: "ana@example.com", scope: "personal" as const }],
      unavailablePins: [],
    };
    const view = await render(
      <ScheduleAccounts
        plan={{ connectors: [gmail] }}
        skipsRuns={false}
        canEdit
        busy={false}
        onUseCurrentAccounts={() => undefined}
      />,
    );
    try {
      expect(view.container.textContent ?? "").not.toContain("gmailmcp.googleapis.com");
    } finally {
      await view.cleanup();
    }
  });

  test("a signed-out pin offers Reconnect and, to its editor, going back to current accounts", async () => {
    const pinned: ScheduledTaskAccountPlan = {
      connectors: [
        {
          id: "gmail",
          name: "Gmail",
          state: "signed_out",
          mode: "pinned",
          accounts: [],
          unavailablePins: [{ connectionId: revoked }],
          signedOutAccounts: [
            {
              connectionId: revoked,
              label: "ana@example.com",
              scope: "personal",
              status: "needs_reauth",
            },
          ],
        },
      ],
    };
    const onUseCurrentAccounts = mock((_connectorId: string) => undefined);
    const labels = async (canEdit: boolean) => {
      const view = await render(
        <ScheduleAccounts
          plan={pinned}
          skipsRuns
          canEdit={canEdit}
          busy={false}
          onUseCurrentAccounts={onUseCurrentAccounts}
          onReconnect={() => undefined}
        />,
      );
      try {
        const buttons = [...view.container.querySelectorAll("button")];
        await act(async () => buttons.at(-1)!.click());
        return buttons.map((button) => button.textContent);
      } finally {
        await view.cleanup();
      }
    };
    expect(await labels(true)).toEqual(["Reconnect", "Use current accounts"]);
    expect(onUseCurrentAccounts).toHaveBeenCalledWith("gmail");
    expect(await labels(false)).toEqual(["Reconnect"]);
  });

  test("a signed-out shared account offers Reconnect only to someone who manages connections", async () => {
    const shared: ScheduledTaskAccountPlan = {
      connectors: [
        {
          id: "crm",
          name: "CRM",
          state: "signed_out",
          mode: "default",
          accounts: [],
          unavailablePins: [],
          signedOutAccounts: [
            {
              connectionId: billing,
              label: "ops@example.com",
              scope: "shared",
              status: "needs_reauth",
            },
          ],
        },
      ],
    };
    const buttons = async (canReconnectShared: boolean) => {
      const view = await render(
        <ScheduleAccounts
          plan={shared}
          skipsRuns={false}
          canEdit
          busy={false}
          onUseCurrentAccounts={() => undefined}
          onReconnect={() => undefined}
          canReconnectShared={canReconnectShared}
        />,
      );
      try {
        return [...view.container.querySelectorAll("button")].map((button) => button.textContent);
      } finally {
        await view.cleanup();
      }
    };
    expect(await buttons(true)).toEqual(["Reconnect"]);
    expect(await buttons(false)).toEqual([]);
  });

  test("a pinned account that is signed out names it, and an older server's plan reads as before", () => {
    expect(
      scheduleAccountRowText(
        {
          id: "gmail",
          name: "Gmail",
          state: "signed_out",
          mode: "pinned",
          accounts: [{ connectionId: billing, label: "billing@example.com", scope: "shared" }],
          unavailablePins: [{ connectionId: revoked }],
          signedOutAccounts: [
            {
              connectionId: revoked,
              label: "ana@example.com",
              scope: "personal",
              status: "needs_reauth",
            },
          ],
        },
        { skipsRuns: false },
      ),
    ).toEqual({
      accounts: ["billing@example.com"],
      note: "Pinned. ana@example.com is signed out.",
      stale: true,
      reconnect: true,
    });
    // Another pin gone for another reason is named too.
    expect(
      scheduleAccountRowText(
        {
          id: "gmail",
          name: "Gmail",
          state: "signed_out",
          mode: "pinned",
          accounts: [],
          unavailablePins: [{ connectionId: revoked }, { connectionId: slack }],
          signedOutAccounts: [
            {
              connectionId: revoked,
              label: "ana@example.com",
              scope: "personal",
              status: "needs_reauth",
            },
          ],
        },
        { skipsRuns: true },
      ).note,
    ).toBe(
      "Signed out. Another pinned account can no longer be used. Runs are skipped until you change it.",
    );
    // No `state`: the plan of a server that predates it.
    expect(scheduleAccountRowText(plan.connectors[3]!, { skipsRuns: false }).note).toBe(
      "No account connected. Runs go without Notion.",
    );
  });
});
