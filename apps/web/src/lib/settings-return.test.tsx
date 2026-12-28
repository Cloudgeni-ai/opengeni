import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  type NavigateOptions,
  Outlet,
  RouterProvider,
  useNavigate,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";

GlobalRegistrator.register({ url: "https://example.test" });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const {
  isSettingsPath,
  pageBeforeSettings,
  rememberPageBeforeSettings,
  showOrLeaveSettings,
  useRememberPageBeforeSettings,
  useSettingsLeave,
} = await import("./settings-return");
const { FormDialog } = await import("@opengeni/react/ui/form-dialog");

afterAll(() => GlobalRegistrator.unregister());
beforeEach(() => {
  window.sessionStorage.clear();
  document.body.replaceChildren();
});

const me = "user:alex";
const at = (path: string) => {
  const url = new URL(path, "https://example.test");
  return { pathname: url.pathname, searchStr: url.search };
};
const go = (from: string, to: string, subject = me) =>
  rememberPageBeforeSettings(subject, at(from), at(to));

describe("the page Settings was opened from", () => {
  test("knows workspace, organization and personal settings from other pages", () => {
    for (const path of [
      "/workspaces/w1/settings",
      "/workspaces/w1/organization",
      "/workspaces/w1/insights",
      "/workspaces/w1/secrets",
      "/settings/security",
    ])
      expect([path, isSettingsPath(path)]).toEqual([path, true]);
    for (const path of [
      "/",
      "/workspaces/w1/sessions",
      "/workspaces/w1/sessions/s1",
      "/workspaces/w1/inbox",
      "/workspaces/w1/artifacts",
    ])
      expect([path, isSettingsPath(path)]).toEqual([path, false]);
  });

  test("stays the same however many settings pages are opened", () => {
    go("/workspaces/w1/sessions/s1?at=12", "/workspaces/w1/settings");
    go("/workspaces/w1/settings", "/workspaces/w1/organization?tab=billing");
    go("/workspaces/w1/organization?tab=billing", "/settings/security");
    expect(pageBeforeSettings(me, "w1")).toEqual({
      label: "Back to sessions",
      target: {
        to: "/workspaces/w1/sessions/s1",
        search: { at: 12 },
        state: { restoredSessionId: "s1" },
      },
    });
  });

  test("is the latest one, also when it is no chat", () => {
    go("/workspaces/w1/sessions/s1", "/workspaces/w1/settings");
    go("/workspaces/w1/settings", "/workspaces/w1/inbox");
    go("/workspaces/w1/inbox?view=unread", "/settings/security");
    expect(pageBeforeSettings(me)).toEqual({
      label: "Back",
      target: { to: "/workspaces/w1/inbox", search: { view: "unread" } },
    });
  });

  test("is unknown when Settings was opened directly", () => {
    rememberPageBeforeSettings(me, undefined, at("/workspaces/w1/settings"));
    expect(pageBeforeSettings(me, "w1")).toBeNull();
    // A page outside the workspaces, such as sign-in, is no place to return to.
    go("/workspaces/w1/sessions/s1", "/workspaces/w1/settings");
    go("/login", "/workspaces/w1/settings");
    expect(pageBeforeSettings(me, "w1")).toBeNull();
  });

  test("belongs to one person and to the workspace it is in", () => {
    go("/workspaces/w1/sessions/s1", "/workspaces/w1/settings");
    expect(pageBeforeSettings("user:sam", "w1")).toBeNull();
    expect(pageBeforeSettings(me, "w2")).toBeNull();
    expect(pageBeforeSettings(me, "w1")).not.toBeNull();
  });

  test("never comes from a tampered value", () => {
    for (const value of [
      "https://evil.example/workspaces/w1/inbox",
      "//evil.example",
      "/login",
      "/workspaces/w1/settings",
    ]) {
      window.sessionStorage.setItem(`og.settings.return:v1:${encodeURIComponent(me)}`, value);
      expect([value, pageBeforeSettings(me)]).toEqual([value, null]);
    }
  });
});

/** A small app with the real router: chats, an inbox and three settings pages. */
async function app(start: string) {
  function Settings({ name }: { name: string }) {
    const navigate = useNavigate();
    const target = pageBeforeSettings(me)?.target ?? { to: "/workspaces/w1/sessions", search: {} };
    useSettingsLeave(() => void navigate(target as NavigateOptions));
    return (
      <main>
        <h1>{name}</h1>
        <Link {...(target as { to: string })}>Back</Link>
      </main>
    );
  }
  const rootRoute = createRootRoute({
    component: function Root() {
      useRememberPageBeforeSettings(me);
      return <Outlet />;
    },
  });
  const page = (path: string, component: () => React.ReactNode) =>
    createRoute({ getParentRoute: () => rootRoute, path, component });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      page("/workspaces/w1/sessions", () => <h1>New session</h1>),
      page("/workspaces/w1/sessions/$sessionId", () => <h1>Chat</h1>),
      page("/workspaces/w1/inbox", () => <h1>Inbox</h1>),
      page("/workspaces/w1/settings", () => <Settings name="Workspace" />),
      page("/workspaces/w1/organization", () => <Settings name="Organization" />),
      page("/settings/security", () => <Settings name="Account" />),
    ]),
    history: createMemoryHistory({ initialEntries: [start] }),
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    await router.load();
    root.render(<RouterProvider router={router} />);
  });
  const settle = async () => {
    for (let turn = 0; turn < 5; turn += 1)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
  };
  const send = (toggle = true) =>
    showOrLeaveSettings({
      pathname: router.latestLocation.pathname,
      shownPathname: router.state.resolvedLocation?.pathname,
      path: "/workspaces/w1/settings",
      toggle,
      navigate: (path) => router.history.push(path),
      goBack: () => router.history.back(),
    });
  return {
    router,
    container,
    /** The desktop shortcut, as the app shell calls it. */
    press: async (toggle = true) => {
      await act(async () => send(toggle));
      await settle();
    },
    pressTwiceAtOnce: async () => {
      await act(async () => {
        send();
        send();
      });
      await settle();
    },
    open: async (path: string) => {
      await act(async () => router.history.push(path));
      await settle();
    },
    title: () => container.querySelector("h1")?.textContent,
    path: () => router.state.location.pathname + router.state.location.searchStr,
    unmount: async () => {
      await act(async () => root.unmount());
    },
  };
}

describe("the desktop app's Settings shortcut", () => {
  test("opens Settings and returns to the same page, again and again", async () => {
    const view = await app("/workspaces/w1/sessions/s1?at=12");
    for (let round = 0; round < 2; round += 1) {
      await view.press();
      expect(view.path()).toBe("/workspaces/w1/settings");
      await view.press();
      expect(view.path()).toBe("/workspaces/w1/sessions/s1?at=12");
      expect(view.router.state.location.state).toMatchObject({ restoredSessionId: "s1" });
    }
    await view.unmount();
  });

  test("returns there from any settings page, where the back link goes too", async () => {
    const view = await app("/workspaces/w1/inbox");
    await view.press();
    await view.open("/workspaces/w1/organization");
    await view.open("/settings/security");
    expect(view.title()).toBe("Account");
    expect(view.container.querySelector("a")?.getAttribute("href")).toBe("/workspaces/w1/inbox");
    await view.press();
    expect(view.title()).toBe("Inbox");
    await view.unmount();
  });

  test("goes where the back link goes when Settings was opened directly", async () => {
    const view = await app("/workspaces/w1/organization");
    const back = view.container.querySelector("a")?.getAttribute("href");
    await view.press();
    expect(view.path()).toBe(back!);
    expect(view.title()).toBe("New session");
    await view.unmount();
  });

  test("never closes Settings unseen, and keeps the settings page that is open", async () => {
    const view = await app("/workspaces/w1/sessions/s1");
    await view.press(false);
    expect(view.path()).toBe("/workspaces/w1/settings");
    await view.open("/workspaces/w1/organization");
    await view.press(false);
    expect(view.title()).toBe("Organization");
    await view.press();
    expect(view.title()).toBe("Chat");
    await view.unmount();
  });

  test("pressed twice before Settings shows, stays on the page", async () => {
    const view = await app("/workspaces/w1/sessions/s1");
    await view.pressTwiceAtOnce();
    expect(view.path()).toBe("/workspaces/w1/sessions/s1");
    expect(view.title()).toBe("Chat");
    await view.unmount();
  });

  test("an open dialog keeps Settings; a popover or the settings menu on a narrow window doesn't", async () => {
    const view = await app("/workspaces/w1/sessions/s1");
    await view.press();
    const host = document.createElement("div");
    document.body.append(host);
    const over = createRoot(host);
    await act(async () =>
      over.render(
        <FormDialog
          open
          onOpenChange={() => {}}
          title="Rename"
          submitLabel="Rename"
          onSubmit={() => {}}
        >
          <input defaultValue="Half typed" />
        </FormDialog>,
      ),
    );
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await view.press();
    expect(view.title()).toBe("Workspace");
    expect(document.querySelector<HTMLInputElement>('[role="dialog"] input')?.value).toBe(
      "Half typed",
    );
    await act(async () => over.unmount());

    const open = (dialog: Record<string, string>, around: Record<string, string> = {}) => {
      const [outer, inner] = [around, { role: "dialog", "data-state": "open", ...dialog }].map(
        (attributes) => {
          const element = document.createElement("div");
          for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
          return element;
        },
      );
      outer!.append(inner!);
      document.body.append(outer!);
      return outer!;
    };
    const sheet = open({ "data-slot": "sheet-content" });
    await view.press();
    expect(view.title()).toBe("Workspace");
    sheet.remove();
    open({ "data-slot": "sheet-content", "data-settings-menu": "" });
    open({}, { "data-radix-popper-content-wrapper": "" });
    await view.press();
    expect(view.title()).toBe("Chat");
    await view.unmount();
  });
});
