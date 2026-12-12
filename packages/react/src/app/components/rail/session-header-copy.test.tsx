import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactNode } from "react";

import type { AppContextValue } from "../../app-context";
import type { Session } from "../../types";

// The real menus: Radix reads the DOM when it loads, so everything that
// renders is imported once the DOM exists.
let React: typeof import("react");
let createReactRoot: typeof import("react-dom/client").createRoot;
let AppContext: typeof import("../../app-context").AppContext;
let SessionHeader: typeof import("./session-header").SessionHeader;
let SessionUiFeaturesProvider: typeof import("../../lib/session-ui-features").SessionUiFeaturesProvider;
let ownsDom = false;
let copied: string[] = [];
let clipboard: PropertyDescriptor | undefined;

beforeAll(async () => {
  ownsDom = !GlobalRegistrator.isRegistered;
  if (ownsDom) GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  React = await import("react");
  ({ createRoot: createReactRoot } = await import("react-dom/client"));
  ({ AppContext } = await import("../../app-context"));
  ({ SessionHeader } = await import("./session-header"));
  ({ SessionUiFeaturesProvider } = await import("../../lib/session-ui-features"));
  clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => void copied.push(text) },
  });
});

afterAll(() => {
  if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
  if (ownsDom) GlobalRegistrator.unregister();
});

afterEach(() => {
  copied = [];
  document.body.innerHTML = "";
});

// None of these actions reads the app context; any read fails loudly.
const appContext = new Proxy({} as AppContextValue, {
  get(_target, key) {
    throw new Error(`The SessionHeader copy test's app context has no ${String(key)}`);
  },
});

const session = {
  id: "session-1",
  workspaceId: "workspace-1",
  initialMessage: "Run the usage report.",
  title: "Quarterly usage review",
  titleSource: "user",
  parentSessionId: null,
  model: "codex/gpt-5.6-sol",
  reasoningEffort: "high",
  latencyMode: "standard",
  metadata: {},
  status: "idle",
  pinned: false,
  effectiveControl: {
    state: "active",
    directState: "active",
    primaryBlocker: null,
    additionalBlockerCount: 0,
  },
} as Session;

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/** Waits, a frame at a time, for what the UI does after a menu has closed. */
async function waitForElement<T extends Element>(find: () => T | null): Promise<T | null> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const found = find();
    if (found) return found;
    await React.act(settle);
  }
  return find();
}

async function renderHeader(options?: {
  calm?: boolean;
  accessSlot?: ReactNode;
  sandboxSlot?: ReactNode;
  accountSlot?: ReactNode;
  billingClass?: "claude_subscription";
  keyAuthRequired?: boolean;
}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createReactRoot(container);
  const node: ReactNode = (
    <AppContext.Provider value={appContext}>
      <SessionUiFeaturesProvider preset="app" features={{ workbench: options?.calm ?? false }}>
        <SessionHeader
          session={session}
          ancestors={[]}
          connectionState="live"
          status="idle"
          keyAuthRequired={options?.keyAuthRequired ?? false}
          onForgetAccessKey={() => undefined}
          inspectorOpen={false}
          onToggleInspector={() => undefined}
          onRename={async () => null}
          onPin={async () => null}
          accessSlot={options?.accessSlot}
          sandboxSlot={options?.sandboxSlot}
          accountSlot={options?.accountSlot}
          billingClass={options?.billingClass}
        />
      </SessionUiFeaturesProvider>
    </AppContext.Provider>
  );
  await React.act(async () => root.render(node));
  return {
    container,
    unmount: () => React.act(async () => root.unmount()),
  };
}

const menuItems = (selector: string) => [
  ...document.querySelectorAll<HTMLElement>(`${selector} [role='menuitem']`),
];
const click = (element: HTMLElement) =>
  React.act(async () => {
    element.click();
    await settle();
  });

test("right-clicking the title copies it, copies the chat's link or renames it", async () => {
  const { container, unmount } = await renderHeader();
  const openMenu = () =>
    React.act(async () => {
      container.querySelector("[data-session-title-text]")!.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 20,
          clientY: 20,
        }),
      );
      await settle();
    });
  try {
    await openMenu();
    const items = menuItems("[data-session-title-menu]");
    expect(items.map((item) => item.textContent)).toEqual(["Copy title", "Copy link", "Rename"]);
    await click(items[0]!);
    expect(copied).toEqual(["Quarterly usage review"]);
    expect(document.querySelector("[data-session-title-menu]")).toBeNull();

    // Rename opens the field once the menu has closed, with the title in it.
    await openMenu();
    await click(menuItems("[data-session-title-menu]")[2]!);
    const field = await waitForElement(() => container.querySelector<HTMLInputElement>("input"));
    expect(field?.value).toBe("Quarterly usage review");
  } finally {
    await unmount();
  }
});

test("the header's menu copies the chat's title, after its link", async () => {
  const { container, unmount } = await renderHeader();
  try {
    await React.act(async () => {
      container
        .querySelector('[aria-label="More session actions"]')!
        .dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }),
        );
      await settle();
    });
    const items = menuItems("[role='menu']");
    const labels = items.map((item) => item.textContent?.trim() ?? "");
    const copyTitle = labels.indexOf("Copy title");
    expect(copyTitle).toBeGreaterThan(0);
    expect(labels[copyTitle - 1]).toStartWith("Copy link");
    await click(items[copyTitle]!);
    expect(copied).toEqual(["Quarterly usage review"]);
  } finally {
    await unmount();
  }
});

test("the calm header's Share is a panel of link actions; who can see it sits beside the title", async () => {
  const { container, unmount } = await renderHeader({
    calm: true,
    accessSlot: (
      <button type="button" data-testid="session-access-control">
        Only me
      </button>
    ),
  });
  try {
    // Who can see it is in the title row, not behind Share.
    expect(
      container.querySelector("[data-session-title-row] [data-testid='session-access-control']"),
    ).not.toBeNull();
    await click(container.querySelector<HTMLElement>("[data-session-share-trigger]")!);
    const panel = document.querySelector<HTMLElement>("[data-session-share-panel]");
    expect(panel).not.toBeNull();
    expect(panel!.getAttribute("role")).not.toBe("menu");
    expect(panel!.querySelector("[data-session-share-access]")).toBeNull();
    expect(panel!.querySelector("[data-testid='session-access-control']")).toBeNull();
    const tabbable = [...panel!.querySelectorAll<HTMLElement>("button")].filter(
      (button) => button.tabIndex >= 0 && !button.hasAttribute("disabled"),
    );
    const names = tabbable.map((button) => button.textContent?.trim() ?? "");
    expect(names[0]).toStartWith("Copy link");
    await click(tabbable[0]!);
    expect(copied.length).toBe(1);
    expect(document.querySelector("[data-session-share-panel]")).toBeNull();
  } finally {
    await unmount();
  }
});

test("the calm header's … holds actions only: no model, account, machine or access rows", async () => {
  const { container, unmount } = await renderHeader({
    calm: true,
    // A subscription chat: its account control is at the top right, not in "…".
    billingClass: "claude_subscription",
    accountSlot: <button type="button" data-testid="account-control" />,
    accessSlot: (
      <button type="button" data-testid="session-access-control">
        Only me
      </button>
    ),
    sandboxSlot: <span data-testid="session-machine">on Studio Mac</span>,
  });
  try {
    await React.act(async () => {
      container
        .querySelector('[aria-label="More session actions"]')!
        .dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }),
        );
      await settle();
    });
    const menu = document.querySelector<HTMLElement>("[role='menu']");
    expect(menu).not.toBeNull();
    // The model, who can see it and the machine are information, not actions.
    expect(menu!.querySelector("[data-session-header-model]")).toBeNull();
    expect(menu!.querySelector("[data-session-menu-access]")).toBeNull();
    expect(menu!.querySelector("[data-session-menu-account]")).toBeNull();
    expect(menu!.querySelector("[data-testid='account-control']")).toBeNull();
    expect(
      container.querySelector("[data-session-header-account] [data-testid='account-control']"),
    ).not.toBeNull();
    expect(menu!.querySelector("[data-testid='session-access-control']")).toBeNull();
    expect(menu!.querySelector("[data-testid='session-machine']")).toBeNull();
    expect(menu!.textContent).not.toContain("High");
    // Every row is an action.
    const rows = [...menu!.children].filter((child) => child.getAttribute("role") !== "separator");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.getAttribute("role")).toBe("menuitem");
  } finally {
    await unmount();
  }
});

test("the calm header clears a saved access key from …, with a key: the bar's only lock is who can see it", async () => {
  const { container, unmount } = await renderHeader({ calm: true, keyAuthRequired: true });
  try {
    const header = container.querySelector("header")!;
    expect(header.querySelector('[aria-label="Clear access key"]')).toBeNull();
    expect(header.querySelector(".lucide-lock")).toBeNull();
    await React.act(async () => {
      container
        .querySelector('[aria-label="More session actions"]')!
        .dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }),
        );
      await settle();
    });
    const item = menuItems("[role='menu']").find((row) =>
      row.textContent?.includes("Clear access key"),
    );
    expect(item).toBeDefined();
    expect(item!.querySelector(".lucide-key-round")).not.toBeNull();
    expect(item!.querySelector(".lucide-lock")).toBeNull();
  } finally {
    await unmount();
  }
});

/**
 * "…" with one row that holds its own control (MenuControlRow): the header
 * uses it for the subscription account and, in a squeezed embedded header,
 * for who can see the chat.
 */
async function renderMenuRow(control: ReactNode) {
  const { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } =
    await import("../../../ui/dropdown-menu");
  const { MenuControlRow } = await import("./menu-control-row");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createReactRoot(container);
  await React.act(async () =>
    root.render(
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" aria-label="More session actions">
            More
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Rename</DropdownMenuItem>
          <MenuControlRow data-session-menu-access="" className="justify-between">
            Access
            {control}
          </MenuControlRow>
        </DropdownMenuContent>
      </DropdownMenu>,
    ),
  );
  return {
    container,
    unmount: () => React.act(async () => root.unmount()),
  };
}

test("a … row holding a control is a menu item whose choice opens that control", async () => {
  let opened = 0;
  const { container, unmount } = await renderMenuRow(
    <button
      type="button"
      data-testid="session-access-control"
      onKeyDown={(event) => {
        if (event.key === "ArrowDown") opened++;
      }}
    >
      Private
    </button>,
  );
  try {
    await React.act(async () => {
      container
        .querySelector('[aria-label="More session actions"]')!
        .dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }),
        );
      await settle();
    });
    // Arrow keys move among menu items only, so the row must be one.
    const row = document.querySelector<HTMLElement>("[role='menu'] [data-session-menu-access]");
    expect(row?.getAttribute("role")).toBe("menuitem");
    await click(row!);
    expect(opened).toBe(1);
    // The menu stays open under the control's own.
    expect(document.querySelector("[role='menu']")).not.toBeNull();
    // When the control's menu closes it gives focus back to its trigger; the
    // row takes it, so the arrow keys keep moving through "…".
    await React.act(async () => {
      document.querySelector<HTMLElement>("[data-testid='session-access-control']")!.focus();
      await settle();
    });
    expect(document.activeElement).toBe(row);
  } finally {
    await unmount();
  }
});

test("in a … row, the control's own menu keeps its clicks and focus", async () => {
  const { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } =
    await import("../../../ui/dropdown-menu");
  let opened = 0;
  let chosen = 0;
  const { container, unmount } = await renderMenuRow(
    <DropdownMenu onOpenChange={(open) => void (open && opened++)}>
      <DropdownMenuTrigger asChild>
        <button type="button" data-testid="session-access-control">
          Private
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem data-testid="access-share">Share with workspace</DropdownMenuItem>
        <DropdownMenuItem data-testid="access-fork" onSelect={() => chosen++}>
          Fork session
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  try {
    await React.act(async () => {
      container
        .querySelector('[aria-label="More session actions"]')!
        .dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }),
        );
      await settle();
    });
    const row = document.querySelector<HTMLElement>("[role='menu'] [data-session-menu-access]");
    await click(row!);
    const fork = await waitForElement(() =>
      document.querySelector<HTMLElement>("[data-testid='access-fork']"),
    );
    expect(opened).toBe(1);
    // Focus moving inside the control's open menu stays there.
    await React.act(async () => {
      fork!.focus();
      await settle();
    });
    expect(document.activeElement).toBe(fork);
    // Choosing in that menu doesn't choose the row again (reopening the control).
    await React.act(async () => {
      fork!.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }),
      );
      fork!.click();
      await settle();
    });
    expect(chosen).toBe(1);
    expect(opened).toBe(1);
    // And one tap outside still closes ⋯.
    await React.act(async () => {
      document.body.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }),
      );
      await settle();
    });
    expect(document.querySelector("[role='menu']")).toBeNull();
  } finally {
    await unmount();
  }
});

test("a … row with a read-only label is inert, so the arrow keys skip it", async () => {
  const { container, unmount } = await renderMenuRow(
    <span data-testid="session-access-control">Private</span>,
  );
  try {
    await React.act(async () => {
      container
        .querySelector('[aria-label="More session actions"]')!
        .dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }),
        );
      await settle();
    });
    const row = document.querySelector<HTMLElement>("[role='menu'] [data-session-menu-access]");
    expect(row?.textContent).toContain("Private");
    // Nothing to open: inert, so the arrow keys skip it.
    expect(row?.getAttribute("aria-disabled")).toBe("true");
  } finally {
    await unmount();
  }
});

test("a … row's control busy with its own work stays mounted", async () => {
  let mounts = 0;
  function BusyAccess() {
    const [busy, setBusy] = React.useState(false);
    React.useEffect(() => {
      mounts++;
    }, []);
    return (
      <button
        type="button"
        data-testid="session-access-control"
        disabled={busy}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") setBusy(true);
        }}
      >
        Private
      </button>
    );
  }
  const { container, unmount } = await renderMenuRow(<BusyAccess />);
  try {
    await React.act(async () => {
      container
        .querySelector('[aria-label="More session actions"]')!
        .dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }),
        );
      await settle();
    });
    const row = document.querySelector<HTMLElement>("[role='menu'] [data-session-menu-access]");
    await click(row!);
    await React.act(settle);
    // The control went busy (disabled); the row turns inert around it, no remount.
    expect(row?.getAttribute("aria-disabled")).toBe("true");
    expect(mounts).toBe(1);
  } finally {
    await unmount();
  }
});
