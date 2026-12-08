import { expect, mock, test } from "bun:test";
import * as React from "../../../packages/react/node_modules/react";
import * as JsxDevRuntime from "../../../packages/react/node_modules/react/jsx-dev-runtime";
import * as JsxRuntime from "../../../packages/react/node_modules/react/jsx-runtime";
import { registerDom, renderComponent } from "../../../packages/react/test/render-hook";

/*
 * The app-icon badge follows the shared inbox wherever the person is: a live
 * read (a note read on the web) moves it while the Inbox screen isn't open.
 */
mock.module("react", () => React);
mock.module("react/jsx-dev-runtime", () => JsxDevRuntime);
mock.module("react/jsx-runtime", () => JsxRuntime);

type Data = { items: Array<{ id: string }>; notices: never[] };
let data: Data | null = null;
let status = "ready";
const synced: Array<Data> = [];
mock.module("@opengeni/react-native/timeline", () => ({
  useNativeInbox: () => ({ data, error: null, loading: false, refresh: async () => {} }),
}));
mock.module("@/account", () => ({
  useAccount: () => ({ client: {}, status, workspaceId: "workspace" }),
}));
mock.module("@/notifications", () => ({
  syncInboxBadge: async (inbox: Data) => {
    synced.push(inbox);
  },
}));
const { AppInboxProvider } = await import("./inbox-store");
registerDom();

test("each inbox read moves the app-icon badge with no Inbox screen mounted", async () => {
  const { createElement } = React;
  const tree = () => createElement(AppInboxProvider, null, createElement("main"));
  const view = await renderComponent(tree());
  try {
    expect(synced).toEqual([]);
    const first: Data = { items: [{ id: "a" }, { id: "b" }], notices: [] };
    data = first;
    await view.rerender(tree());
    // A live hint's re-read after the note was read elsewhere.
    const afterRead: Data = { items: [{ id: "b" }], notices: [] };
    data = afterRead;
    await view.rerender(tree());
    await view.rerender(tree());
    expect(synced).toEqual([first, afterRead]);

    // A signed-out account leaves the badge alone.
    status = "signIn";
    data = { items: [], notices: [] };
    await view.rerender(tree());
    expect(synced).toHaveLength(2);
  } finally {
    await view.unmount();
  }
});
