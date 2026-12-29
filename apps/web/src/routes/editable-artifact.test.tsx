import "@/navigation-host";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { OpenGeniApiError } from "@opengeni/sdk";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";

let state = "ready";
let modality = "document";
let exportFormats: string[] | undefined;
let importLeftOut: string[] | undefined;
let importFormulaValues: object | undefined;
let loadError: unknown = new Error("Fixture unavailable");
const workspaceId = "5d929faa-c755-4146-9d60-e55f42251f0d";
const fromSession = "cf39f8d3-673f-43c0-9f98-c2787fdcf84e";
const artifactId = "d10307ab68064d36855af499c9e3ccc7";
const context: {
  accessKeyVersion: number;
  accessContext: object;
  workspaces: never[];
  clientConfig: { artifactExport?: boolean };
} = { accessKeyVersion: 0, accessContext: {}, workspaces: [], clientConfig: {} };
mock.module("@opengeni/react/app/app-context", () => ({ useAppContext: () => context }));
mock.module("@/lib/editable-artifact-browser", () => ({
  createConsoleEditableArtifactAuthority: async () => ({}),
  createConsoleEditableArtifactReplicaId: () => "1234567890abcdef",
  resolveConsoleEditableArtifactWorkerUrl: () => "https://example.test/worker.js",
}));
mock.module("@/lib/editable-artifact-client", () => ({
  editableArtifactClient: {
    getEditableArtifact: async () => {
      if (state === "loading") return new Promise(() => {});
      if (state === "error") throw loadError;
      return {
        modality,
        title: `Native ${modality}`,
        ...(exportFormats ? { exportFormats } : {}),
        ...(importLeftOut ? { importLeftOut } : {}),
        ...(importFormulaValues ? { importFormulaValues } : {}),
      };
    },
  },
}));
mock.module("@opengeni/sdk/editable-artifacts/worker?worker&url", () => ({ default: "worker.js" }));
// The shared view owns loading/error states; only the live editor is replaced.
const workbenchModule = new URL(
  "../../../../packages/react/src/components/artifacts/editable-artifact-workbench.tsx",
  import.meta.url,
).pathname;
const actualWorkbench = await import(workbenchModule);
mock.module(workbenchModule, () => ({
  ...actualWorkbench,
  EditableArtifactWorkbenchHost: ({
    document,
    spreadsheet,
    presentation,
  }: {
    document: { title: string; showHeader: boolean; download?: unknown; downloadPdf?: unknown };
    spreadsheet: { showHeader: boolean; download?: unknown };
    presentation: {
      showHeader: boolean;
      download?: unknown;
      downloadPdf?: unknown;
      display?: string;
    };
  }) => (
    <h1
      data-downloads={[document, spreadsheet, presentation]
        .map((surface) => (surface.download ? "yes" : "no"))
        .join(",")}
      data-pdf={[document, presentation]
        .map((surface) => (surface.downloadPdf ? "yes" : "no"))
        .join(",")}
      data-document-header={String(document.showHeader)}
      data-spreadsheet-header={String(spreadsheet.showHeader)}
      data-presentation-header={String(presentation.showHeader)}
      data-presentation-display={presentation.display ?? "editor"}
    >
      {document.title}
    </h1>
  ),
}));
beforeAll(() => {
  GlobalRegistrator.register({ url: "https://example.test" });
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(() => GlobalRegistrator.unregister());

for (const kind of ["document", "spreadsheet", "presentation"]) {
  for (const loadState of ["ready", "loading", "error"]) {
    for (const embedded of [false, true]) {
      test(`${kind} ${loadState} ${embedded ? "embedded" : "full-page"} navigation`, async () => {
        modality = kind;
        state = loadState;
        const { EditableArtifactRoute } = await import("./editable-artifact");
        const route = createRootRoute({
          component: () => (
            <EditableArtifactRoute
              workspaceId={workspaceId}
              artifactId={artifactId}
              fromSession={fromSession}
              embedded={embedded}
            />
          ),
        });
        const router = createRouter({
          routeTree: route,
          history: createMemoryHistory({ initialEntries: ["/"] }),
        });
        const container = document.createElement("div");
        document.body.append(container);
        const root = createRoot(container);
        try {
          await act(async () => {
            await router.load();
            root.render(<RouterProvider router={router} />);
          });
          const links = [...container.querySelectorAll("a")];
          expect(links.map((link) => link.textContent)).toEqual(
            embedded ? [] : ["Artifacts", "Back to session"],
          );
          if (!embedded) {
            expect(links[0]!.getAttribute("href")).toBe(
              `/workspaces/${workspaceId}/artifacts?fromSession=${fromSession}`,
            );
            expect(links[1]!.getAttribute("href")).toBe(
              `/workspaces/${workspaceId}/sessions/${fromSession}`,
            );
          }
          expect(container.textContent).toContain(
            loadState === "ready"
              ? `Native ${kind}`
              : loadState === "loading"
                ? "Opening artifact"
                : "Could not open this artifact",
          );
          if (loadState === "ready") {
            const workbench = container.querySelector("h1")!;
            for (const attribute of [
              "data-document-header",
              "data-spreadsheet-header",
              "data-presentation-header",
            ]) {
              expect(workbench.getAttribute(attribute)).toBe(String(!embedded));
            }
            // The chat panel and library viewer embed it too: they keep the editor.
            expect(workbench.getAttribute("data-presentation-display")).toBe("editor");
          }
          if (loadState === "error" && !embedded) {
            expect(container.textContent).toContain("Try again");
            expect(container.textContent).not.toMatch(/Opengeni API/i);
            expect(container.textContent).not.toContain("Fixture unavailable");
          }
        } finally {
          await act(async () => root.unmount());
          container.remove();
        }
      });
    }
  }
}

// Older servers do not say whether they export, so only an explicit "no" hides Download.
test("the phone app's view looks through a presentation slide by slide", async () => {
  modality = "presentation";
  state = "ready";
  const { EditableArtifactRoute } = await import("./editable-artifact");
  const route = createRootRoute({
    component: () => (
      <EditableArtifactRoute
        workspaceId={workspaceId}
        artifactId={artifactId}
        embedded
        presentationDisplay="slides"
      />
    ),
  });
  const router = createRouter({
    routeTree: route,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      await router.load();
      root.render(<RouterProvider router={router} />);
    });
    expect(container.querySelector("h1")!.getAttribute("data-presentation-display")).toBe("slides");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

for (const [artifactExport, downloads] of [
  [undefined, "yes,yes,yes"],
  [true, "yes,yes,yes"],
  [false, "no,no,no"],
] as const) {
  test(`offers Download when the deployment reports export ${String(artifactExport)}`, async () => {
    modality = "document";
    state = "ready";
    context.clientConfig = artifactExport === undefined ? {} : { artifactExport };
    const { EditableArtifactRoute } = await import("./editable-artifact");
    const route = createRootRoute({
      component: () => (
        <EditableArtifactRoute workspaceId={workspaceId} artifactId={artifactId} embedded />
      ),
    });
    const router = createRouter({
      routeTree: route,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        await router.load();
        root.render(<RouterProvider router={router} />);
      });
      expect(container.querySelector("h1")!.getAttribute("data-downloads")).toBe(downloads);
      // A server that lists no formats is older than PDF export: no PDF.
      expect(container.querySelector("h1")!.getAttribute("data-pdf")).toBe("no,no");
    } finally {
      context.clientConfig = {};
      await act(async () => root.unmount());
      container.remove();
    }
  });
}

// A newer server can name kinds this console has no words for; those are skipped.
for (const [codes, line, formulas] of [
  [
    ["comments", "charts", "merged_cells"],
    "Left out on import: comments, charts, and merged cells.",
  ],
  [["charts", "from_a_newer_server"], "Left out on import: charts."],
  // Hidden content is imported, so it must not be reported as left out.
  [["hidden_state"], "Hidden rows, columns and sheets are now visible."],
  [
    ["charts", "hidden_state"],
    "Left out on import: charts. Hidden rows, columns and sheets are now visible.",
  ],
  [
    ["formulas"],
    "Left out on import: some formulas. These cells show the value saved in the file and don't update: Budget!D2:D50, Budget!F2, and 3\u00a0more. These cells are empty because the file had no saved value for their formula: Budget!E2.",
    {
      saved: { cells: ["Budget!D2:D50", "Budget!F2"], more: 3 },
      empty: { cells: ["Budget!E2"], more: 0 },
    },
  ],
  [
    undefined,
    "These cells hold a date as text because the file doesn't write it clearly: Budget!G2.",
    {
      saved: { cells: [], more: 0 },
      empty: { cells: [], more: 0 },
      dates: { cells: ["Budget!G2"], more: 0 },
    },
  ],
  [["from_a_newer_server"], null],
  [undefined, null],
] as const) {
  test(`an imported file ${codes ? `without ${codes.join(", ")}` : "that kept everything"} says ${line ?? "nothing"}`, async () => {
    modality = "spreadsheet";
    state = "ready";
    importLeftOut = codes ? [...codes] : undefined;
    importFormulaValues = formulas;
    const { EditableArtifactRoute } = await import("./editable-artifact");
    const route = createRootRoute({
      component: () => (
        <EditableArtifactRoute workspaceId={workspaceId} artifactId={artifactId} embedded />
      ),
    });
    const router = createRouter({
      routeTree: route,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        await router.load();
        root.render(<RouterProvider router={router} />);
      });
      expect(container.querySelector("h1")).not.toBeNull();
      expect(container.querySelector("p")?.textContent ?? null).toBe(line);
    } finally {
      importLeftOut = undefined;
      importFormulaValues = undefined;
      await act(async () => root.unmount());
      container.remove();
    }
  });
}

// Servers that report their export formats are believed, per artifact type.
for (const [kind, formats, downloads, pdf] of [
  ["document", ["docx"], "yes,yes,yes", "no,no"],
  ["presentation", ["pptx"], "yes,yes,yes", "no,no"],
  ["spreadsheet", ["xlsx"], "yes,yes,yes", "no,no"],
  ["document", [], "no,no,no", "no,no"],
  ["presentation", ["xlsx"], "no,no,no", "no,no"],
  ["document", ["docx", "pdf"], "yes,yes,yes", "yes,yes"],
  ["presentation", ["pptx", "pdf"], "yes,yes,yes", "yes,yes"],
] as const) {
  test(`offers ${kind} Download only when the server reports ${formats.join(",") || "nothing"}`, async () => {
    modality = kind;
    state = "ready";
    exportFormats = [...formats];
    const { EditableArtifactRoute } = await import("./editable-artifact");
    const route = createRootRoute({
      component: () => (
        <EditableArtifactRoute workspaceId={workspaceId} artifactId={artifactId} embedded />
      ),
    });
    const router = createRouter({
      routeTree: route,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        await router.load();
        root.render(<RouterProvider router={router} />);
      });
      expect(container.querySelector("h1")!.getAttribute("data-downloads")).toBe(downloads);
      expect(container.querySelector("h1")!.getAttribute("data-pdf")).toBe(pdf);
    } finally {
      exportFormats = undefined;
      await act(async () => root.unmount());
      container.remove();
    }
  });
}

for (const [status, title, retry] of [
  [404, "This artifact isn't available", false],
  [403, "You can't open this artifact", false],
  [422, "This artifact link isn't valid", false],
  [503, "Could not open this artifact", true],
] as const) {
  test(`full-page ${status} uses friendly copy without leaking API status`, async () => {
    state = "error";
    loadError = new OpenGeniApiError(status, "", {
      ...(status === 503 ? { retryable: true, correlationId: "req_edit-1" } : {}),
    });
    const { EditableArtifactRoute } = await import("./editable-artifact");
    const route = createRootRoute({
      component: () => (
        <EditableArtifactRoute
          workspaceId={workspaceId}
          artifactId={artifactId}
          fromSession={fromSession}
        />
      ),
    });
    const router = createRouter({
      routeTree: route,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        await router.load();
        root.render(<RouterProvider router={router} />);
      });
      expect(container.textContent).toContain(title);
      expect(container.textContent?.includes("Try again")).toBe(retry);
      expect(container.textContent).not.toMatch(/Opengeni API/i);
      expect(container.textContent).not.toContain(String(status));
      if (status === 503) expect(container.textContent).toContain("Reference: req_edit-1");
      // A permission refusal explains the missing access instead of "may have been removed".
      expect(container.textContent?.includes("Ask a workspace admin")).toBe(status === 403);
      expect(container.textContent?.includes("may have been removed")).toBe(status === 404);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
}
