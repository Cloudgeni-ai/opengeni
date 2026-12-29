import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Each tab is a link: draw where it goes.
mock.module("@tanstack/react-router", () => ({
  Link: ({ children, to, search }: { children: ReactNode; to: string; search?: object }) => (
    <a data-to={to} data-search={JSON.stringify(search ?? {})}>
      {children}
    </a>
  ),
}));
const { SetupTabs } = await import("./setup-tabs");

const tabs = (markup: string) =>
  [...markup.matchAll(/<a data-to="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map(([, to, label]) => ({
    to,
    label,
  }));

describe("the Capabilities tabs", () => {
  test("Automations is the last tab where asked, and goes to its own page", () => {
    const markup = renderToStaticMarkup(
      <SetupTabs workspaceId="w" active="automations" search={{ q: "", owner: "" }} automations />,
    );
    expect(tabs(markup)).toEqual([
      { to: "/workspaces/$workspaceId/plugins", label: "Connections" },
      { to: "/workspaces/$workspaceId/plugins", label: "Skills" },
      { to: "/workspaces/$workspaceId/plugins", label: "Ready-made" },
      { to: "/workspaces/$workspaceId/automations", label: "Automations" },
    ]);
  });

  test("without it, the three tabs of Capabilities", () => {
    const markup = renderToStaticMarkup(
      <SetupTabs workspaceId="w" active="skills" search={{ q: "", owner: "" }} />,
    );
    expect(tabs(markup).map((tab) => tab.label)).toEqual(["Connections", "Skills", "Ready-made"]);
  });
});
