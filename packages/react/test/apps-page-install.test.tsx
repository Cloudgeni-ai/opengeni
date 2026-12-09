import { afterAll, afterEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Root } from "react-dom/client";

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AppsRoute } = await import("../src/app/routes/apps");
const { TooltipProvider } = await import("../src/ui/tooltip");
const { WORKSPACE_ID, appContext, fakeAgentsClient, AgentsTestHost } =
  await import("./agents-test-kit");

afterAll(() => GlobalRegistrator.unregister());

let mounted: { root: Root; container: HTMLElement } | null = null;
afterEach(async () => {
  if (!mounted) return;
  const current = mounted;
  await act(async () => current.root.unmount());
  current.container.remove();
  mounted = null;
});

async function flush() {
  for (let round = 0; round < 5; round++) {
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
  }
}

const PACKAGE = {
  format: "opengeni.app-package",
  version: 1,
  packageId: "6f1d4c2a-8b3e-8d71-9a05-3c2e7b4f1a90",
  packageVersion: "1.0.0",
  app: { title: "Issue tracker", html: "<h1>Issues</h1>" },
};

function context(client: object) {
  return appContext(client, {
    accessContext: {
      subjectId: "user-me",
      subjectLabel: "Maja",
      workspaceGrants: [
        {
          workspaceId: WORKSPACE_ID,
          subjectId: "user-me",
          principalKind: "human_session",
          permissions: ["sessions:read", "sessions:create", "artifacts:read", "artifacts:publish"],
        },
      ],
      accountGrants: [],
    },
  });
}

test("a catalog refresh on the empty Apps page keeps the install dialog open", async () => {
  let hold = false;
  let requests = 0;
  let release: () => void = () => undefined;
  const client = Object.assign(fakeAgentsClient([]), {
    async listArtifactCatalog() {
      requests++;
      if (hold) await new Promise<void>((resolve) => (release = resolve));
      return { items: [], nextCursor: null };
    },
    async listAppPackageStatus() {
      return [];
    },
    async listAppTemplates() {
      return [];
    },
    async installAppPackage() {
      throw new Error("not in this test");
    },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted = { root, container };
  await act(async () =>
    root.render(
      <AgentsTestHost context={context(client)} path={`/workspaces/${WORKSPACE_ID}/apps`}>
        <TooltipProvider>
          <AppsRoute workspaceId={WORKSPACE_ID} />
        </TooltipProvider>
      </AgentsTestHost>,
    ),
  );
  await flush();
  // First run: the empty state holds New app, and the header offers nothing.
  expect(container.textContent).toContain("No apps yet");
  const header = container.querySelector("header")!;
  expect(header.textContent).not.toContain("New app");
  expect(
    [...container.querySelectorAll("button")].some((b) => b.textContent?.includes("New app")),
  ).toBe(true);
  // Choose a package file: the confirm dialog opens.
  const input = document.querySelector<HTMLInputElement>("[data-install-app-file]")!;
  const file = new File([JSON.stringify(PACKAGE)], "issue-tracker.json", {
    type: "application/json",
  });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  await flush();
  const dialogText = () => document.querySelector("[role='dialog']")?.textContent ?? "";
  expect(dialogText()).toContain("Issue tracker");
  // The catalog goes stale and the window regains focus: a refresh starts and is held.
  const now = Date.now;
  Date.now = () => now() + 60_000;
  try {
    hold = true;
    const before = requests;
    await act(async () => window.dispatchEvent(new Event("focus")));
    await flush();
    expect(requests).toBe(before + 1);
    expect(container.querySelector("[aria-label='Loading artifacts']")).not.toBeNull();
    expect(dialogText()).toContain("Issue tracker");
    await act(async () => release());
    await flush();
    expect(dialogText()).toContain("Issue tracker");
  } finally {
    Date.now = now;
  }
});
