import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { KeyboardShortcutSettings } from "@opengeni/contracts/keyboard-shortcut-settings";
import type { CustomShortcuts } from "@opengeni/react/app/lib/custom-shortcuts-context";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { KeyboardShortcutsClient } from "./keyboard-shortcuts-account";

let subject: typeof import("./keyboard-shortcuts-account");
let context: typeof import("@opengeni/react/app/lib/custom-shortcuts-context");
let roots: Root[] = [];

const J = [{ code: "KeyJ", mod: true }];
const L = [{ code: "KeyL", mod: true, alt: true }];

beforeAll(async () => {
  GlobalRegistrator.register({ url: "https://app.example.com/" });
  Object.defineProperty(navigator, "platform", { value: "Win32", configurable: true });
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  subject = await import("./keyboard-shortcuts-account");
  context = await import("@opengeni/react/app/lib/custom-shortcuts-context");
});
afterAll(() => GlobalRegistrator.unregister());
beforeEach(() => localStorage.clear());
afterEach(async () => {
  await act(async () => {
    for (const root of roots) root.unmount();
  });
  roots = [];
});

/** The account as the server keeps it. `failure` answers every request with that error. */
function account(start: KeyboardShortcutSettings = { mac: {}, other: {} }) {
  const state = { shortcuts: start, failure: null as Error | null, puts: 0, gets: 0 };
  const answer = () => ({ shortcuts: state.shortcuts, updatedAt: null }) as never;
  const client: KeyboardShortcutsClient = {
    getKeyboardShortcuts: async () => {
      state.gets++;
      if (state.failure) throw state.failure;
      return answer();
    },
    updateKeyboardShortcuts: async (request) => {
      state.puts++;
      if (state.failure) throw state.failure;
      state.shortcuts = { ...state.shortcuts, [request.platform]: request.shortcuts };
      return answer();
    },
  };
  return { state, client };
}

async function open(client: KeyboardShortcutsClient, accountId: string | null = "person-1") {
  const seen: { current: CustomShortcuts | null; first: CustomShortcuts | null } = {
    current: null,
    first: null,
  };
  function Probe() {
    seen.current = context.useCustomShortcuts();
    seen.first ??= seen.current;
    return null;
  }
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  const render = (id: string | null) =>
    act(async () => {
      root.render(
        <subject.KeyboardShortcutsAccount client={client} accountId={id}>
          <Probe />
        </subject.KeyboardShortcutsAccount>,
      );
    });
  await render(accountId);
  return { seen, render };
}

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
const online = () =>
  act(async () => {
    window.dispatchEvent(new Event("online"));
    await new Promise((resolve) => setTimeout(resolve, 5));
  });

describe("keyboard shortcuts follow the person", () => {
  test("another browser has them, and has them from the first render the next time", async () => {
    const { client } = account();
    const here = await open(client);
    expect(here.seen.current?.changes).toEqual({});
    await act(async () => here.seen.current!.save({ "chat.new": J }));
    expect(here.seen.current?.changes).toEqual({ "chat.new": J });
    await settle();
    localStorage.clear();
    const there = await open(client);
    expect(there.seen.current?.changes).toEqual({ "chat.new": J });
    const again = await open(client);
    expect(again.seen.first?.changes).toEqual({ "chat.new": J });
  });

  test("a change on Windows leaves the Mac keys alone", async () => {
    const { state, client } = account({ mac: { "chat.pin": L }, other: {} });
    const { seen } = await open(client);
    expect(seen.current?.changes).toEqual({});
    await act(async () => seen.current!.save({ "chat.new": J }));
    await settle();
    expect(state.shortcuts).toEqual({ mac: { "chat.pin": L }, other: { "chat.new": J } });
  });

  test("a change that can't be saved works here, says so, and is saved later", async () => {
    const { state, client } = account();
    const { seen } = await open(client);
    state.failure = new TypeError("Failed to fetch");
    await act(async () => seen.current!.save({ "chat.new": J }));
    await settle();
    expect(seen.current?.changes).toEqual({ "chat.new": J });
    expect(seen.current?.saveFailed).toBe(true);
    // Opened again before it is saved: the account's older keys don't win.
    const reopened = await open(client);
    expect(reopened.seen.current?.changes).toEqual({ "chat.new": J });
    state.failure = null;
    await online();
    expect(state.shortcuts.other).toEqual({ "chat.new": J });
    expect(seen.current?.saveFailed).toBe(false);
  });

  test("the last of several quick changes is the one kept", async () => {
    const { state, client } = account();
    const { seen } = await open(client);
    await act(async () => {
      seen.current!.save({ "chat.new": J });
      seen.current!.save({ "chat.new": L });
    });
    await settle();
    expect(state.shortcuts.other).toEqual({ "chat.new": L });
    expect(seen.current?.changes).toEqual({ "chat.new": L });
  });

  for (const status of [403, 404]) {
    test(`a server that answers ${status} keeps them in this browser`, async () => {
      const { state, client } = account();
      state.failure = Object.assign(new Error("no"), { status });
      const { seen } = await open(client);
      expect(seen.current?.keptIn).toBe("browser");
      const { puts, gets } = state;
      await act(async () => seen.current!.save({ "chat.new": J }));
      await online();
      expect(seen.current).toMatchObject({ changes: { "chat.new": J }, saveFailed: false });
      expect(state).toMatchObject({ puts, gets });
    });
  }

  test("without accounts nothing is asked of the server", async () => {
    const { state, client } = account();
    const { seen } = await open(client, null);
    await act(async () => seen.current!.save({ "chat.new": J }));
    await settle();
    expect(seen.current).toMatchObject({ keptIn: "browser", changes: { "chat.new": J } });
    expect(state).toMatchObject({ puts: 0, gets: 0 });
    expect((await open(client, null)).seen.first?.changes).toEqual({ "chat.new": J });
  });

  test("someone else signing in on the same page has their own keys from the first render", async () => {
    const accounts = { "person-1": account(), "person-2": account() };
    let signedIn: keyof typeof accounts = "person-1";
    const client: KeyboardShortcutsClient = {
      getKeyboardShortcuts: () => accounts[signedIn].client.getKeyboardShortcuts(),
      updateKeyboardShortcuts: (request) =>
        accounts[signedIn].client.updateKeyboardShortcuts(request),
    };
    const { seen, render } = await open(client);
    await act(async () => seen.current!.save({ "chat.new": J }));
    await settle();
    signedIn = "person-2";
    await render("person-2");
    expect(seen.current?.changes).toEqual({});
    expect(accounts["person-2"].state.puts).toBe(0);
    signedIn = "person-1";
    await render("person-1");
    expect(seen.current?.changes).toEqual({ "chat.new": J });
  });
});
