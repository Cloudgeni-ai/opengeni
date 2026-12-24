import { GlobalRegistrator } from "@happy-dom/global-registrator";
// Radix picks its layout effect when it loads, so the DOM exists first.
if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register();
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";

import {
  INTEGRATION_LOCKED_SENTENCE,
  type IntegrationViewModel,
} from "@opengeni/react/app/components/capabilities/integration-view-model";

let IntegrationPage: typeof import("./integration-page").IntegrationPage;
let integrationDisclosureElementId: typeof import("./integration-page").integrationDisclosureElementId;

beforeAll(async () => {
  ({ IntegrationPage, integrationDisclosureElementId } = await import("./integration-page"));
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

function model(overrides: Partial<IntegrationViewModel> = {}): IntegrationViewModel {
  return {
    id: "slack",
    name: "Slack",
    description: "Chat with Opengeni and start work from Slack.",
    mark: { monogram: "S" },
    chip: { label: "Connected", tone: "ok" },
    connection: [{ label: "Slack workspace", value: "Acme HQ" }],
    options: [],
    footer: { kind: "connected", onReconnect: () => {}, onDisconnect: () => {} },
    ...overrides,
  };
}

async function withPage(
  overrides: Partial<IntegrationViewModel>,
  check: (container: HTMLElement) => Promise<void> | void,
  props: { compactSettings?: boolean } = {},
) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(<IntegrationPage model={model(overrides)} onBack={() => {}} {...props} />),
  );
  try {
    await check(container);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

function button(scope: ParentNode, label: string): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
}

async function click(node: HTMLElement) {
  await act(async () => node.click());
}

/** Opens a ⋯ menu; its items render outside the page. */
async function openMenu(container: HTMLElement, label: string): Promise<HTMLElement[]> {
  const trigger = container.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!;
  await act(async () => {
    trigger.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }),
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}

describe("IntegrationPage", () => {
  test("named sections render their copy, state and single action", async () => {
    const choose = mock(() => {});
    await withPage(
      {
        footer: { kind: "actions" },
        sections: [
          {
            id: "github-personal",
            title: "Your GitHub",
            description: "Work appears under your name.",
            status: "Connected as @octocat · 0 repos",
            action: { label: "Choose repos", onClick: choose, primary: true },
          },
          {
            id: "github-app",
            title: "Opengeni app",
            description: "Work appears as the Opengeni bot, shared with the workspace.",
            action: { label: "Install on another account", onClick: () => {}, busy: true },
          },
        ],
      },
      async (page) => {
        expect(page.textContent).toContain("Your GitHub");
        expect(page.textContent).toContain("Work appears under your name.");
        expect(page.textContent).toContain("Connected as @octocat · 0 repos");
        const action = (id: string) =>
          page.querySelector<HTMLButtonElement>(`[data-integration-section-action="${id}"]`)!;
        expect(action("github-personal").textContent).toBe("Choose repos");
        await click(action("github-personal"));
        expect(choose).toHaveBeenCalledTimes(1);
        expect(action("github-app").disabled).toBe(true);
      },
    );
  });

  test("an integration that isn't connected offers one setup action", async () => {
    const onSetup = mock(() => {});
    await withPage(
      {
        name: "Jira & Confluence",
        chip: { label: "Not connected", tone: "idle" },
        footer: { kind: "setup", onSetup },
      },
      async (page) => {
        await click(button(page, "Connect Jira & Confluence")!);
        expect(onSetup).toHaveBeenCalledTimes(1);
        expect(page.querySelector('button[aria-label^="More actions"]')).toBeNull();
      },
    );
  });

  test("a locked integration says who can set it up and offers no action", async () => {
    await withPage({ footer: { kind: "locked" } }, (page) => {
      expect(page.textContent).toContain(INTEGRATION_LOCKED_SENTENCE);
      expect(button(page, "Connect Slack")).toBeUndefined();
      expect(page.querySelector('button[aria-label^="More actions"]')).toBeNull();
    });
    await withPage(
      { footer: { kind: "locked", message: "Connection management permission is required." } },
      (page) => {
        expect(page.textContent).toContain("Connection management permission is required.");
        expect(page.textContent).not.toContain(INTEGRATION_LOCKED_SENTENCE);
      },
    );
  });

  test("Reconnect and Disconnect live in the menu, and Reconnect surfaces when repair is needed", async () => {
    const onReconnect = mock(() => {});
    const onDisconnect = mock(() => {});
    await withPage({ footer: { kind: "connected", onReconnect, onDisconnect } }, async (page) => {
      expect(button(page, "Reconnect")).toBeUndefined();
      const items = await openMenu(page, "More actions for Slack");
      expect(items.map((item) => item.textContent)).toEqual(["Reconnect", "Disconnect"]);
      await click(items[1]!);
      expect(onDisconnect).toHaveBeenCalledTimes(1);
      expect(onReconnect).not.toHaveBeenCalled();
    });
    await withPage({ footer: { kind: "repair", onReconnect, onDisconnect } }, async (page) => {
      await click(button(page, "Reconnect")!);
      expect(onReconnect).toHaveBeenCalledTimes(1);
      const items = await openMenu(page, "More actions for Slack");
      expect(items.map((item) => item.textContent)).toEqual(["Disconnect"]);
    });
  });

  test("adapter actions run, and an unavailable one says why", async () => {
    const onUpdate = mock(() => {});
    const onRemove = mock(() => {});
    await withPage(
      {
        footer: {
          kind: "actions",
          primary: { label: "Check for update", onClick: onUpdate },
          secondary: { label: "Remove", onClick: onRemove, destructive: true },
        },
      },
      async (page) => {
        await click(button(page, "Check for update")!);
        expect(onUpdate).toHaveBeenCalledTimes(1);
        const items = await openMenu(page, "More actions for Slack");
        expect(items.map((item) => item.textContent)).toEqual(["Remove"]);
        await click(items[0]!);
        expect(onRemove).toHaveBeenCalledTimes(1);
      },
    );
    await withPage(
      {
        footer: {
          kind: "actions",
          primary: {
            label: "Review update",
            onClick: onUpdate,
            disabled: true,
            unavailableReason: "This installed Plugin did not retain a source URL.",
          },
        },
      },
      (page) => {
        const review = button(page, "Review update")!;
        expect(review.disabled).toBe(true);
        expect(review.title).toBe("This installed Plugin did not retain a source URL.");
      },
    );
    await withPage(
      {
        footer: {
          kind: "actions",
          primary: { label: "Check for update", onClick: onUpdate },
          secondary: { label: "Share", onClick: () => {} },
          busy: true,
        },
      },
      (page) => {
        expect(button(page, "Check for update")!.disabled).toBe(true);
        expect(button(page, "Share")!.disabled).toBe(true);
      },
    );
  });

  test("disclosures render in a fixed place and affordances point at them", async () => {
    await withPage(
      {
        options: [
          {
            kind: "toggle",
            id: "publish",
            label: "Publish finished documents",
            checked: false,
            disclosureId: "example-publishing",
            onChange: () => {},
          },
        ],
        footer: { kind: "setup", onSetup: () => {}, disclosureId: "example-access" },
        disclosures: [
          { id: "example-access", text: "Read-only access limited-use disclosure." },
          { id: "example-publishing", text: "Publishing consent disclosure." },
        ],
      },
      (page) => {
        const access = integrationDisclosureElementId("example-access");
        const publishing = integrationDisclosureElementId("example-publishing");
        expect(page.querySelector(`#${access}`)?.textContent).toBe(
          "Read-only access limited-use disclosure.",
        );
        expect(page.querySelector(`#${publishing}`)?.textContent).toBe(
          "Publishing consent disclosure.",
        );
        expect(button(page, "Connect Slack")!.getAttribute("aria-describedby")).toBe(access);
        expect(page.querySelector('[role="switch"]')!.getAttribute("aria-describedby")).toBe(
          publishing,
        );
      },
    );
  });

  test("toggle options report the next value and link options run their own action", async () => {
    const onChange = mock((_checked: boolean) => {});
    const first = mock(() => {});
    const second = mock(() => {});
    await withPage(
      {
        options: [
          { kind: "toggle", id: "sync", label: "Keep folders in sync", checked: false, onChange },
          {
            kind: "link",
            id: "install-a",
            label: "acme-org",
            action: { label: "Change repositories", onClick: first },
          },
          {
            kind: "link",
            id: "install-b",
            label: "second-org",
            action: { label: "Change repositories", onClick: second },
          },
        ],
      },
      async (page) => {
        await click(page.querySelector<HTMLButtonElement>('[role="switch"]')!);
        expect(onChange).toHaveBeenCalledWith(true);
        const actions = [...page.querySelectorAll("button")].filter(
          (node) => node.textContent?.trim() === "Change repositories",
        );
        expect(actions).toHaveLength(2);
        await click(actions[1]!);
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(1);
      },
    );
  });

  test("compact settings fold the options behind More settings", async () => {
    const options: IntegrationViewModel["options"] = [
      {
        kind: "toggle",
        id: "sync",
        label: "Keep folders in sync",
        checked: true,
        onChange: () => {},
      },
    ];
    await withPage({ options }, (page) => {
      expect(button(page, "More settings")).toBeUndefined();
      expect(page.querySelector('[role="switch"]')).not.toBeNull();
    });
    await withPage({ options }, (page) => expect(button(page, "More settings")).toBeDefined(), {
      compactSettings: true,
    });
  });

  test("connected accounts show their own actions and the list's single edit action", async () => {
    const onReconnect = mock(() => {});
    const onEdit = mock(() => {});
    await withPage(
      {
        access: {
          title: "Connected accounts",
          editLabel: "Add account",
          onEdit,
          items: [
            { name: "ana@acme.com", status: "ok" },
            {
              name: "ben@acme.com",
              status: "warn",
              meta: "Needs attention",
              actions: [{ label: "Reconnect", onClick: onReconnect }],
            },
          ],
        },
      },
      async (page) => {
        const account = (name: string) =>
          page.querySelector(`[data-integration-access-item="${name}"]`)!;
        expect(account("ana@acme.com").querySelector("button")).toBeNull();
        expect(account("ben@acme.com").textContent).toContain("Needs attention");
        await click(button(account("ben@acme.com"), "Reconnect")!);
        expect(onReconnect).toHaveBeenCalledTimes(1);
        await click(button(page, "Add account")!);
        expect(onEdit).toHaveBeenCalledTimes(1);
      },
    );
  });

  test("tool names stay behind Technical details, which is left out when there are none", async () => {
    await withPage({ tools: { tools: ["mail.read", "mail.send"] } }, async (page) => {
      const details = [...page.querySelectorAll("button")].find((node) =>
        node.textContent?.includes("Technical details"),
      )!;
      expect(details.textContent).toContain("2 tools");
      if (!page.textContent?.includes("mail.read, mail.send")) await click(details);
      expect(page.textContent).toContain("mail.read, mail.send");
    });
    await withPage({ tools: { tools: [] } }, (page) => {
      expect(page.textContent).not.toContain("Technical details");
    });
  });
});
