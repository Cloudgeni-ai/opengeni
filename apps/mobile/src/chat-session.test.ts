import { expect, mock, test } from "bun:test";
import * as React from "../../../packages/react/node_modules/react";
import * as JsxDevRuntime from "../../../packages/react/node_modules/react/jsx-dev-runtime";
import * as JsxRuntime from "../../../packages/react/node_modules/react/jsx-runtime";
import { registerDom, renderHook } from "../../../packages/react/test/render-hook";

/*
 * The app's chat sends the way the workspace's "Send while the agent works"
 * setting says, as the web console does, with the other choice beside Send.
 */
mock.module("react", () => React);
mock.module("react/jsx-dev-runtime", () => JsxDevRuntime);
mock.module("react/jsx-runtime", () => JsxRuntime);

type Workspace = { id: string; settings: Record<string, unknown> };
let workspaces: Workspace[] = [];
mock.module("@/account", () => ({ useAccount: () => ({ workspaces }) }));
const sessions: Array<Record<string, unknown>> = [];
mock.module("@opengeni/react-native", () => ({
  useOpenGeniNativeSession: (input: Record<string, unknown>) => {
    sessions.push(input);
    return { input };
  },
}));

registerDom();
const { useChatSession } = await import("./chat-session");

const client = {} as Parameters<typeof useChatSession>[0]["client"];

async function openChat(workspaceId: string) {
  sessions.length = 0;
  const chat = await renderHook(
    (props: { workspaceId: string }) =>
      useChatSession({ client, sessionId: "s1", workspaceId: props.workspaceId, readThrough: 7 }),
    { workspaceId },
  );
  return { chat, options: () => sessions.at(-1) };
}

test("a workspace set to have the agent read messages at once makes Send steer, with Queue beside it", async () => {
  workspaces = [{ id: "w1", settings: { busySend: "steer" } }];
  const { chat, options } = await openChat("w1");
  expect(options()).toMatchObject({ busySend: "steer", offerQueue: true });
  await chat.unmount();
});

test("a workspace without the setting queues Send, with Steer beside it", async () => {
  workspaces = [{ id: "w1", settings: {} }];
  const { chat, options } = await openChat("w1");
  expect(options()).toMatchObject({ busySend: "queue", offerQueue: true });
  await chat.unmount();
});

test("a chat opened from another workspace follows that workspace's setting", async () => {
  workspaces = [
    { id: "w1", settings: {} },
    { id: "w2", settings: { busySend: "steer" } },
  ];
  const { chat, options } = await openChat("w2");
  expect(options()).toMatchObject({ workspaceId: "w2", busySend: "steer" });
  await chat.unmount();
});

test("a changed setting reaches an open chat once the account has refreshed", async () => {
  workspaces = [{ id: "w1", settings: {} }];
  const { chat, options } = await openChat("w1");
  expect(options()).toMatchObject({ busySend: "queue" });
  workspaces = [{ id: "w1", settings: { busySend: "steer" } }];
  await chat.rerender();
  expect(options()).toMatchObject({ busySend: "steer" });
  await chat.unmount();
});

test("the chat keeps its offline sends and read marker", async () => {
  workspaces = [{ id: "w1", settings: {} }];
  const { chat, options } = await openChat("w1");
  expect(options()).toMatchObject({
    client,
    sessionId: "s1",
    workspaceId: "w1",
    offlineSendQueue: true,
    readThrough: 7,
  });
  await chat.unmount();
});
