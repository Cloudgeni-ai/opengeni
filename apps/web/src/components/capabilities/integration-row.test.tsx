import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { IntegrationRow } from "./integration-row";
import { type IntegrationViewModel } from "@opengeni/react/app/components/capabilities/integration-view-model";

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

function model(overrides: Partial<IntegrationViewModel> = {}): IntegrationViewModel {
  return {
    id: "slack",
    name: "Slack",
    description: "Chat with Opengeni and start work from Slack.",
    mark: { monogram: "S" },
    chip: { label: "Connected", tone: "ok" },
    connection: [
      { label: "Slack workspace", value: "Acme HQ" },
      { label: "Installed", value: "12 Aug 2026" },
    ],
    access: {
      title: "What Opengeni can see",
      items: [
        { name: "All public channels", meta: "searchable without joining" },
        { name: "#engineering", meta: "invited" },
      ],
    },
    options: [
      {
        kind: "toggle",
        id: "reaction",
        label: "Start work with a reaction",
        description: "React with :genie: on any message Opengeni can see.",
        checked: true,
        onChange: () => {},
      },
    ],
    footer: { kind: "connected", onReconnect: () => {}, onDisconnect: () => {} },
    ...overrides,
  };
}

async function render(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("IntegrationRow", () => {
  test("uses provider logos when available and the shared monogram fallback otherwise", async () => {
    const rendered = await render(
      <>
        <IntegrationRow
          model={model({
            id: "github",
            name: "GitHub",
            mark: { logoSrc: "https://example.test/github.svg", monogram: "G" },
          })}
          onOpen={() => {}}
        />
        <IntegrationRow
          model={model({ id: "outlook-mail", name: "Outlook Mail", mark: { monogram: "OM" } })}
          onOpen={() => {}}
        />
      </>,
    );
    try {
      const rows = [...rendered.container.querySelectorAll("[data-integration-row]")];
      expect(rows[0]!.className).toContain("og-capability-catalog-row");
      expect(rows[0]!.querySelector("button")).toBeNull();
      const logo = rows[0]!.querySelector("img");
      expect(logo?.getAttribute("src")).toBe("https://example.test/github.svg");
      expect(rows[1]!.querySelector("img")).toBeNull();
      expect(rows[1]!.textContent).toContain("OM");

      await act(async () => logo!.dispatchEvent(new Event("error")));
      expect(rows[0]!.querySelector("img")).toBeNull();
      expect(rows[0]!.textContent).toContain("G");
    } finally {
      await rendered.unmount();
    }
  });

  test("renders every integration through the same single-button row shape", async () => {
    const onOpen = mock(() => {});
    const rendered = await render(
      <>
        <IntegrationRow model={model()} onOpen={onOpen} />
        <IntegrationRow
          model={model({
            id: "github",
            name: "GitHub",
            description: "Read code and open pull requests.",
            mark: { logoSrc: "https://example.test/github.svg", monogram: "G" },
            chip: { label: "Not connected", tone: "idle" },
          })}
          onOpen={onOpen}
        />
        <IntegrationRow
          model={model({
            id: "google-drive",
            name: "Google Drive",
            chip: { label: "Set up by an admin", tone: "plain" },
          })}
          onOpen={onOpen}
        />
      </>,
    );
    try {
      const rowContainers = [...rendered.container.querySelectorAll("[data-integration-row]")];
      expect(rowContainers).toHaveLength(3);
      // The row is the sole button, including its decorative state glyph.
      for (const row of rowContainers) {
        expect(row.tagName).toBe("BUTTON");
        expect(row.querySelector("button")).toBeNull();
      }
      expect(rowContainers[0]?.getAttribute("aria-label")).toBe("Slack. Connected");
      expect(rowContainers[1]?.getAttribute("aria-label")).toBe("GitHub. Not connected");
      expect(rowContainers[2]?.getAttribute("aria-label")).toBe("Google Drive. Set up by an admin");
      // The indicator itself is decorative, so each row still exposes its state
      // as text for assistive tech and forced-colours users.
      expect(rowContainers[0]?.textContent).toContain("Connected");
      expect(rowContainers[2]?.textContent).toContain("Set up by an admin");
      for (const row of rowContainers) {
        expect(row.textContent).not.toContain("scope");
      }
      await act(async () => (rowContainers[1] as HTMLButtonElement).click());
      expect(onOpen).toHaveBeenCalledTimes(1);
    } finally {
      await rendered.unmount();
    }
  });

  // The row's aria-label replaces its contents, so a caller with a fact that
  // must be heard supplies it as one opaque string; the row branches on nothing.
  test("an optional accessible detail is spoken between the name and the state", async () => {
    const rendered = await render(
      <>
        <IntegrationRow
          model={model({
            id: "skill:infra-ops",
            name: "Infrastructure operations",
            chip: { label: "Not installed", tone: "idle" },
            accessibleDetail: "Skill, curated by Opengeni",
          })}
          onOpen={() => {}}
        />
        <IntegrationRow
          model={model({ id: "blank-detail", accessibleDetail: "   " })}
          onOpen={() => {}}
        />
      </>,
    );
    try {
      expect(
        rendered.container
          .querySelector('button[data-integration-row="skill:infra-ops"]')
          ?.getAttribute("aria-label"),
      ).toBe("Infrastructure operations. Skill, curated by Opengeni. Not installed");
      // Nothing meaningful to add: the name reads exactly as it did before.
      expect(
        rendered.container
          .querySelector('button[data-integration-row="blank-detail"]')
          ?.getAttribute("aria-label"),
      ).toBe("Slack. Connected");
    } finally {
      await rendered.unmount();
    }
  });

  test("clicking the plus uses the same setup action", async () => {
    const onOpen = mock(() => {});
    const rendered = await render(
      <>
        <IntegrationRow model={model()} onOpen={onOpen} />
        <IntegrationRow
          model={model({
            id: "github",
            chip: { label: "Not connected", tone: "idle" },
          })}
          onOpen={onOpen}
        />
      </>,
    );
    try {
      const rows = [...rendered.container.querySelectorAll("[data-integration-row]")];
      expect(rows[0]!.querySelectorAll("button")).toHaveLength(0);
      expect(rows[1]!.querySelectorAll("button")).toHaveLength(0);
      const plus = rows[1]!.querySelector(".lucide-plus")!;
      await act(async () => plus.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(onOpen).toHaveBeenCalledTimes(1);
    } finally {
      await rendered.unmount();
    }
  });

  test("available connections still show a plus when setup requires a dialog", async () => {
    const rendered = await render(
      <IntegrationRow
        model={model({ chip: { label: "Not connected", tone: "idle" } })}
        onOpen={() => {}}
      />,
    );
    try {
      const row = rendered.container.querySelector("[data-integration-row]")!;
      expect(row.tagName).toBe("BUTTON");
      expect(row.querySelectorAll("button")).toHaveLength(0);
      expect(row.querySelector(".lucide-plus")).not.toBeNull();
    } finally {
      await rendered.unmount();
    }
  });
});
