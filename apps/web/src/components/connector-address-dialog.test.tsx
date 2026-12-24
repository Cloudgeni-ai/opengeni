import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

// Radix portals decide at import time whether a DOM exists.
GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
afterAll(() => GlobalRegistrator.unregister());

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ChangeConnectorAddressDialog, connectorAddressNeedsChoice } =
  await import("./connector-address-dialog");
type Props = Parameters<typeof ChangeConnectorAddressDialog>[0];

const OLD = "https://old.example.com/mcp";
let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
});

async function open(signIn: Props["signIn"]) {
  const saved: Parameters<Props["onSave"]>[0][] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ChangeConnectorAddressDialog
        open
        onOpenChange={() => {}}
        name="Notes"
        endpointUrl={OLD}
        signIn={signIn}
        onSave={async (request) => {
          saved.push(request);
        }}
      />,
    ),
  );
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return saved;
}

async function type(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function choose(title: string) {
  const radio = [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((each) =>
    each.textContent?.trim().startsWith(title),
  )!;
  await act(async () => radio.click());
}

async function submit() {
  await act(async () => {
    document
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

describe("change a connector's address", () => {
  test("a saved key is never sent to another host without a choice", async () => {
    const saved = await open("key");
    await type('input[type="url"]', "https://new.example.com/mcp");
    await submit();
    expect(saved).toEqual([]);
    expect(document.body.textContent).toContain("Choose how it signs in at the new address.");

    await choose("The saved key");
    // Another address is another decision.
    await type('input[type="url"]', "https://other.example.com/mcp");
    await submit();
    expect(saved).toEqual([]);

    await choose("The saved key");
    await submit();
    expect(saved).toEqual([
      {
        currentEndpointUrl: OLD,
        endpointUrl: "https://other.example.com/mcp",
        keepSavedSignIn: true,
      },
    ]);
  });

  test("a new key replaces the saved one", async () => {
    const saved = await open(async () => "key");
    await type('input[type="url"]', "https://new.example.com/mcp");
    await choose("A new key");
    await submit();
    expect(saved).toEqual([]);
    await type('input[type="password"]', "Bearer new");
    await submit();
    expect(saved).toEqual([
      {
        currentEndpointUrl: OLD,
        endpointUrl: "https://new.example.com/mcp",
        headers: { Authorization: "Bearer new" },
      },
    ]);
  });

  test("a new path on the same server asks nothing about its key", async () => {
    const saved = await open("key");
    await type('input[type="url"]', "https://old.example.com/v2/mcp");
    expect(document.querySelectorAll('[role="radio"]')).toHaveLength(0);
    await submit();
    expect(saved).toEqual([
      { currentEndpointUrl: OLD, endpointUrl: "https://old.example.com/v2/mcp" },
    ]);
  });

  test("a shared account is asked about on every move, a personal one never", () => {
    const path = "https://old.example.com/v2/mcp";
    const host = "https://new.example.com/mcp";
    expect(connectorAddressNeedsChoice("shared_account", OLD, path)).toBe(true);
    expect(connectorAddressNeedsChoice("shared_account", OLD, OLD)).toBe(false);
    expect(connectorAddressNeedsChoice("personal", OLD, host)).toBe(false);
    expect(connectorAddressNeedsChoice("none", OLD, host)).toBe(false);
    // Another scheme or port is another server.
    expect(connectorAddressNeedsChoice("key", OLD, "http://old.example.com/mcp")).toBe(true);
    expect(connectorAddressNeedsChoice("key", OLD, "https://old.example.com:8443/mcp")).toBe(true);
  });
});
