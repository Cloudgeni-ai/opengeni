import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatSession as SessionSummary } from "@opengeni/sdk";

const workspaceId = "11111111-1111-4111-8111-111111111111";

mock.module("../../lib/navigation", () => ({
  Link: ({ children, className }: { children: ReactNode; className?: string }) => (
    <a href="#" className={className}>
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
    />,
  );
  const nav = container.querySelector("nav")!;
  expect(nav.className.split(" ")).toContain("pointer-events-none");
  const words = [...nav.querySelectorAll("a, button")];
  // The phone link, the earlier-sessions button and the wide parent link.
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
