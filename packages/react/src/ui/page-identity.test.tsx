import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactNode } from "react";

// The macOS window bar names where a page is ("Agents › Meeting preparation"),
// not only its title, and a detail page keeps its own heading.
let ownsDom = false;
let previousActEnvironment: PropertyDescriptor | undefined;
let React: typeof import("react");
let ReactDomClient: typeof import("react-dom/client");
let windowBar: typeof import("../app/components/window-bar");
let detail: typeof import("./detail-page");
let pageHeader: typeof import("./page-header");
beforeAll(async () => {
  ownsDom = !GlobalRegistrator.isRegistered;
  if (ownsDom) GlobalRegistrator.register({ url: "https://example.test" });
  previousActEnvironment = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  ReactDomClient = await import("react-dom/client");
  windowBar = await import("../app/components/window-bar");
  detail = await import("./detail-page");
  pageHeader = await import("./page-header");
});
afterAll(async () => {
  if (ownsDom) await GlobalRegistrator.unregister();
  if (previousActEnvironment)
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
  else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

async function mount(node: ReactNode, check: (host: HTMLElement) => void | Promise<void>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = ReactDomClient.createRoot(host);
  try {
    await React.act(async () => root.render(node));
    await check(host);
  } finally {
    await React.act(async () => root.unmount());
    host.remove();
  }
}

const crumbs = (host: HTMLElement) =>
  [...host.querySelectorAll('[data-window-bar-title] nav[aria-label="Location"] > span')].map(
    (each) => each.textContent,
  );
const BACK_LINK = '[data-slot="detail-page"] > a, [data-slot="detail-page"] > button';
const barTitle = (host: HTMLElement) =>
  host.querySelector("[data-window-bar-title-text]")?.textContent ?? null;

describe("windowBarTrail", () => {
  test("puts the section, then the list, before the title", () => {
    expect(
      windowBar
        .windowBarTrail("Meeting preparation", { label: "Knowledge" }, { label: "Library" })
        .map((crumb) => crumb.label),
    ).toEqual(["Knowledge", "Library"]);
  });

  test("skips a step that repeats the section or the title", () => {
    expect(
      windowBar
        .windowBarTrail("Meeting preparation", { label: "Knowledge" }, { label: "knowledge" })
        .map((crumb) => crumb.label),
    ).toEqual(["Knowledge"]);
    expect(windowBar.windowBarTrail("Agents", { label: "Agents" }, null)).toEqual([]);
  });

  test("a section named like the page's list goes where the page's back link does", () => {
    const section = { label: "Knowledge", href: "/state", onClick: () => {} };
    const list = { label: "Knowledge", href: "/state?q=deploy", onClick: () => {} };
    const [crumb, ...rest] = windowBar.windowBarTrail("Meeting preparation", section, list);
    expect(rest).toEqual([]);
    expect(crumb?.label).toBe("Knowledge");
    expect(crumb?.href).toBe("/state?q=deploy");
    expect(crumb?.onClick).toBe(list.onClick);
  });

  test("a page whose section is its list keeps that crumb, so the bar carries its back link", () => {
    const crumb = { label: "Artifacts", href: "/artifacts?q=deploy", onClick: () => {} };
    const trail = windowBar.windowBarTrail("Release notes", crumb, crumb);
    expect(trail).toEqual([crumb]);
    expect(trail.includes(crumb)).toBe(true);
  });
});

describe("page identity in the window bar", () => {
  test("a detail page's bar reads section › list › title, and the page keeps its title", async () => {
    await mount(
      <windowBar.WindowBarPageTitle enabled section={{ label: "Knowledge" }}>
        <detail.DetailPage
          back={{ label: "Meeting preparation", onClick: () => {} }}
          section={{ label: "Agents", onClick: () => {} }}
        >
          <detail.DetailPageHeader title="Memory" />
        </detail.DetailPage>
      </windowBar.WindowBarPageTitle>,
      (host) => {
        expect(crumbs(host)).toEqual(["Agents", "Meeting preparation"]);
        expect(barTitle(host)).toBe("Memory");
        const heading = host.querySelector('[data-slot="detail-page-title"]');
        expect(heading?.textContent).toBe("Memory");
        expect(heading?.className ?? "").not.toContain("sr-only");
        // The back link is the bar's trail now, not drawn twice.
        expect(host.querySelector(BACK_LINK)).toBeNull();
      },
    );
  });

  test("a section crumb that goes where the page's back link does navigates in the app", async () => {
    let backs = 0;
    await mount(
      <windowBar.WindowBarPageTitle enabled section={{ label: "Artifacts", href: "/artifacts" }}>
        <detail.DetailPage
          back={{ label: "Artifacts", href: "/artifacts?q=deploy", onClick: () => void backs++ }}
        >
          <detail.DetailPageHeader title="Release notes" />
        </detail.DetailPage>
      </windowBar.WindowBarPageTitle>,
      async (host) => {
        const crumb = host.querySelector<HTMLAnchorElement>(
          '[data-window-bar-title] nav[aria-label="Location"] a',
        )!;
        expect(crumb.getAttribute("href")).toBe("/artifacts?q=deploy");
        const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
        await React.act(async () => void crumb.dispatchEvent(click));
        expect(backs).toBe(1);
        // No page load: that would lose the tab's remembered searches.
        expect(click.defaultPrevented).toBe(true);
        const opened = new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          button: 0,
          metaKey: true,
        });
        await React.act(async () => void crumb.dispatchEvent(opened));
        expect(backs).toBe(1);
        expect(opened.defaultPrevented).toBe(false);
      },
    );
  });

  test("a back link the trail can't carry (it repeats the section) stays on the page", async () => {
    await mount(
      <windowBar.WindowBarPageTitle enabled section={{ label: "Workspace settings" }}>
        <detail.DetailPage back={{ label: "Workspace settings", onClick: () => {} }}>
          <detail.DetailPageHeader title="Secrets" />
        </detail.DetailPage>
      </windowBar.WindowBarPageTitle>,
      (host) => {
        expect(crumbs(host)).toEqual(["Workspace settings"]);
        expect(host.querySelector(BACK_LINK)?.textContent).toContain("Workspace settings");
      },
    );
  });

  test("without the bar (the web app), the detail page keeps its back link", async () => {
    await mount(
      <windowBar.WindowBarPageTitle enabled={false}>
        <detail.DetailPage back={{ label: "Library", onClick: () => {} }}>
          <detail.DetailPageHeader title="Meeting preparation" />
        </detail.DetailPage>
      </windowBar.WindowBarPageTitle>,
      (host) => {
        expect(host.querySelector("[data-window-bar-title]")).toBeNull();
        expect(host.querySelector(BACK_LINK)?.textContent).toContain("Library");
      },
    );
  });

  test("a section page shows its section in the bar and hides its duplicate title", async () => {
    await mount(
      <windowBar.WindowBarPageTitle enabled section={{ label: "Agents" }}>
        <pageHeader.PageHeader title="Agents" />
      </windowBar.WindowBarPageTitle>,
      (host) => {
        expect(crumbs(host)).toEqual([]);
        expect(barTitle(host)).toBe("Agents");
        expect(host.querySelector('[data-slot="page-header"]')?.className ?? "").toContain(
          "sr-only",
        );
      },
    );
  });

  test("a page header inside a detail page keeps its title on the page", async () => {
    await mount(
      <windowBar.WindowBarPageTitle enabled section={{ label: "Settings" }}>
        <detail.DetailPage back={{ label: "Integrations", onClick: () => {} }}>
          <pageHeader.PageHeader title="Gmail" />
        </detail.DetailPage>
      </windowBar.WindowBarPageTitle>,
      (host) => {
        expect(crumbs(host)).toEqual(["Settings", "Integrations"]);
        expect(host.querySelector('[data-slot="page-header"]')?.className ?? "").not.toContain(
          "sr-only",
        );
      },
    );
  });
});
