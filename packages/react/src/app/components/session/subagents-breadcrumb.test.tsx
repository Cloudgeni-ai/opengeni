import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatSession as SessionSummary } from "@opengeni/sdk";

const workspaceId = "11111111-1111-4111-8111-111111111111";

mock.module("../../lib/navigation", () => ({
  Link: ({
    children,
    to: _to,
    params,
    ...props
  }: {
    children: ReactNode;
    to: string;
    params: { sessionId: string };
    [attribute: string]: unknown;
  }) => (
    <a href="#" data-to-session={params.sessionId} {...props}>
      {children}
    </a>
  ),
}));

let module: typeof import("./subagents");
let ownsDom = false;
beforeAll(async () => {
  ownsDom = !GlobalRegistrator.isRegistered;
  if (ownsDom) GlobalRegistrator.register({ url: "https://example.test" });
  module = await import("./subagents");
});
afterAll(async () => {
  if (ownsDom) await GlobalRegistrator.unregister();
});

const summary = (id: string, title: string) => ({ id, title }) as unknown as SessionSummary;

test("on touch the breadcrumb takes a tap only on its links and menu button", () => {
  // The title row's 44px boxes reach up into this line: its separators and
  // empty space must pass a tap through to them.
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(
    <module.SessionAncestryBreadcrumb
      workspaceId={workspaceId}
      parentSessionId="33333333-3333-4333-8333-333333333333"
      ancestors={[
        summary("22222222-2222-4222-8222-222222222222", "Root"),
        summary("33333333-3333-4333-8333-333333333333", "Parent"),
      ]}
      hideOnPhones
    />,
  );
  const nav = container.querySelector("nav")!;
  expect(nav.className.split(" ")).toContain("pointer-events-none");
  // The chat header has the back icon in the title row instead.
  expect(nav.className.split(" ")).toContain("max-sm:hidden");
  const words = [...nav.querySelectorAll("a, button")];
  // The narrow header's link, the earlier-sessions button and the wide parent link.
  expect(words.map((element) => element.tagName)).toEqual(["A", "BUTTON", "A"]);
  for (const word of words) {
    expect(word.className.split(" ")).toContain("pointer-events-auto");
  }
  // Any class that turns taps back on, with or without a variant prefix
  // (`*:pointer-events-auto` on the line would re-enable its separators).
  const takesTaps = [nav, ...nav.querySelectorAll("*")].filter((element) =>
    (element.getAttribute("class") ?? "")
      .split(" ")
      .some((token) => /(^|:)pointer-events-auto$/.test(token)),
  );
  const name = (element: Element) => `${element.tagName} ${element.textContent ?? ""}`;
  expect(takesTaps.map(name)).toEqual(words.map(name));
});

test("the breadcrumb line shows on phones unless its header asks otherwise", () => {
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(
    <module.SessionAncestryBreadcrumb
      workspaceId={workspaceId}
      parentSessionId="33333333-3333-4333-8333-333333333333"
      ancestors={[summary("33333333-3333-4333-8333-333333333333", "Parent")]}
    />,
  );
  const nav = container.querySelector("nav")!;
  expect(nav.className.split(" ")).not.toContain("max-sm:hidden");
  expect(nav.className.split(" ")).toContain("pointer-events-none");
});

function renderBack(props: Omit<Parameters<typeof module.SessionBackButton>[0], "workspaceId">) {
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(
    <module.SessionBackButton workspaceId={workspaceId} {...props} />,
  );
  return container.querySelector("a");
}

test("on phones a child chat's way back is one 44px back icon naming its parent", () => {
  const back = renderBack({
    parentSessionId: "33333333-3333-4333-8333-333333333333",
    ancestors: [
      summary("22222222-2222-4222-8222-222222222222", "Root"),
      summary("33333333-3333-4333-8333-333333333333", "Parent"),
    ],
  })!;
  expect(back.getAttribute("aria-label")).toBe("Back to Parent");
  expect(back.getAttribute("title")).toBe("Parent");
  expect(back.getAttribute("data-to-session")).toBe("33333333-3333-4333-8333-333333333333");
  expect(back.className.split(" ")).toEqual(expect.arrayContaining(["size-11", "sm:hidden"]));
  // An icon, no words.
  expect(back.textContent).toBe("");
  expect(back.querySelector("svg")).not.toBeNull();
});

test("the back icon leads to the parent while its ancestry loads or fails", () => {
  const parentSessionId = "33333333-3333-4333-8333-333333333333";
  const loading = renderBack({ parentSessionId, ancestors: [], loading: true })!;
  expect(loading.getAttribute("aria-label")).toBe("Back to parent session; ancestry loading");
  expect(loading.getAttribute("data-to-session")).toBe(parentSessionId);
  const failed = renderBack({ parentSessionId, ancestors: [], error: new Error("lost") })!;
  expect(failed.getAttribute("aria-label")).toBe("Back to parent session; ancestry unavailable");
  expect(failed.className.split(" ")).toContain("text-og-status-failed");
  expect(loading.className.split(" ")).not.toContain("text-og-status-failed");
  // Nowhere to go back to: nothing to tap.
  expect(renderBack({ parentSessionId: null, ancestors: [], error: new Error("lost") })).toBeNull();
  expect(renderBack({ parentSessionId: null, ancestors: [] })).toBeNull();
});

test("with no room in the row, the way back is the first item in the header's menu", async () => {
  const { DropdownMenu } = await import("../../../ui/dropdown-menu");
  const { DropdownMenu: Primitive } = await import("radix-ui");
  const parentSessionId = "33333333-3333-4333-8333-333333333333";
  const render = (props: Omit<Parameters<typeof module.SessionBackMenuItem>[0], "workspaceId">) => {
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      <DropdownMenu open>
        <Primitive.Content forceMount>
          <module.SessionBackMenuItem workspaceId={workspaceId} {...props} />
        </Primitive.Content>
      </DropdownMenu>,
    );
    return container;
  };
  const item = render({
    parentSessionId,
    ancestors: [summary(parentSessionId, "Parent")],
  }).querySelector("[data-session-back-menu]");
  expect(item).not.toBeNull();
  expect(item!.getAttribute("aria-label")).toBe("Back to Parent");
  expect(item!.getAttribute("data-to-session")).toBe(parentSessionId);
  expect(item!.textContent).toBe("Back to Parent");
  expect(item!.className.split(" ")).toContain("sm:hidden");
  expect(
    render({ parentSessionId: null, ancestors: [] }).querySelector("[data-session-back-menu]"),
  ).toBeNull();
});
