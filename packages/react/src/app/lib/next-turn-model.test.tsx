import { afterEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";

import { useNextTurnModel, usePublishNextTurnModel } from "./next-turn-model";
import { subscriptionAccountProvider } from "./subscription-provider";

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

function Composer(props: { chat: string; model: string | null | undefined }) {
  usePublishNextTurnModel(props.chat, props.model);
  return null;
}
// The header's account menu, for a chat whose last run was on Claude.
function Accounts() {
  const model = useNextTurnModel("chat-1", "claude/claude-opus-5-6");
  return <p>{model === null ? "loading" : subscriptionAccountProvider(model, null)}</p>;
}

test("the account menu follows the model of the next message, not the last run", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const show = async (chat: string | null, model?: string | null) => {
    await act(async () =>
      root!.render(
        <>
          <Accounts />
          {chat ? <Composer chat={chat} model={model} /> : null}
        </>,
      ),
    );
    return container.textContent;
  };
  // No composer (a read-only chat), or one with no choice: the last run's.
  expect(await show(null)).toBe("claude");
  expect(await show("chat-1", undefined)).toBe("claude");
  // Its draft is loading: no account is named yet.
  expect(await show("chat-1", null)).toBe("loading");
  expect(await show("chat-1", "codex/gpt-6-astra")).toBe("codex");
  expect(await show("chat-1", "claude/claude-opus-5-6")).toBe("claude");
  // Another chat's composer says nothing about this one.
  expect(await show("chat-2", "codex/gpt-6-astra")).toBe("claude");
  expect(await show("chat-1", "codex/gpt-6-astra")).toBe("codex");
  expect(await show(null)).toBe("claude");
});

test("closing one of a chat's two composers keeps the other's model", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const show = async (second: boolean) => {
    await act(async () =>
      root!.render(
        <>
          <Accounts />
          <Composer chat="chat-1" model="codex/gpt-6-astra" />
          {second ? <Composer key="second" chat="chat-1" model="codex/gpt-6-sol" /> : null}
        </>,
      ),
    );
    return container.textContent;
  };
  expect(await show(true)).toBe("codex");
  expect(await show(false)).toBe("codex");
});
