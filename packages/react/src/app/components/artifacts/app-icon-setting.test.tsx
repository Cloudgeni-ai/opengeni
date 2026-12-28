import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { SessionAvatar, WorkspaceArtifact } from "@opengeni/sdk";

// Imported once the DOM exists.
let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let AppContext: typeof import("../../app-context").AppContext;
let AppIconSetting: typeof import("./app-icon-setting").AppIconSetting;
let useAppChanges: typeof import("../../lib/app-pins").useAppChanges;
let ownsDom = false;

beforeAll(async () => {
  ownsDom = !GlobalRegistrator.isRegistered;
  if (ownsDom) GlobalRegistrator.register({ url: "https://app.example.test/" });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  React = await import("react");
  ({ createRoot } = await import("react-dom/client"));
  ({ AppContext } = await import("../../app-context"));
  ({ AppIconSetting } = await import("./app-icon-setting"));
  ({ useAppChanges } = await import("../../lib/app-pins"));
}, 20_000);

afterAll(() => {
  if (ownsDom) GlobalRegistrator.unregister();
});

afterEach(() => {
  document.body.innerHTML = "";
});

const emoji = { kind: "emoji", emoji: "📊", hue: 210 } as const;

async function renderSetting(save: (avatar: SessionAvatar | null) => Promise<void>) {
  const requests: (SessionAvatar | null)[] = [];
  const heard: string[] = [];
  const client = {
    updateWorkspaceArtifactAvatar: async (
      _workspaceId: string,
      _appId: string,
      { avatar }: { avatar: SessionAvatar | null },
    ) => {
      requests.push(avatar);
      await save(avatar);
      const { avatar: _old, ...rest } = artifact;
      return { artifact: avatar ? { ...rest, avatar } : rest };
    },
  };
  const artifact = { id: "app-1", title: "Release board", avatar: emoji } as WorkspaceArtifact;
  const context = { client } as never;
  function Setting() {
    const [current, setCurrent] = React.useState(artifact);
    // Another open view of the same app.
    useAppChanges("ws", ({ appId }) => heard.push(appId));
    return <AppIconSetting workspaceId="ws" artifact={current} onChanged={setCurrent} />;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await React.act(async () =>
    root.render(
      React.createElement(AppContext.Provider, { value: context }, React.createElement(Setting)),
    ),
  );
  const press = (find: () => HTMLElement | null | undefined) =>
    React.act(async () => {
      find()!.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  const trigger = () => container.querySelector<HTMLElement>('[aria-label="Change icon"]');
  const button = (text: string) =>
    [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === text);
  return { container, requests, heard, press, trigger, button, unmount: () => root.unmount() };
}

test("the icon is saved once, when the picker closes, and other open views hear of it", async () => {
  const view = await renderSetting(async () => undefined);
  expect(view.container.textContent).toContain("📊");
  await view.press(view.trigger);
  await view.press(() => view.button("No icon"));
  expect(view.requests).toEqual([]);
  await view.press(view.trigger);
  expect(view.requests).toEqual([null]);
  expect(view.heard).toEqual(["app-1"]);
  expect(view.container.textContent).not.toContain("📊");
  await React.act(async () => view.unmount());
});

test("closing without a change saves nothing; a failed save shows the icon the app has", async () => {
  const view = await renderSetting(async () => {
    throw new Error("offline");
  });
  await view.press(view.trigger);
  await view.press(view.trigger);
  expect(view.requests).toEqual([]);
  await view.press(view.trigger);
  await view.press(() => view.button("No icon"));
  await view.press(view.trigger);
  expect(view.requests).toEqual([null]);
  expect(view.heard).toEqual([]);
  expect(view.container.textContent).toContain("📊");
  await React.act(async () => view.unmount());
});
