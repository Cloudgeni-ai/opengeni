import { describe, expect, test } from "bun:test";
import type { ReactNode } from "react";
import * as Sdk from "@opengeni/sdk";
import { formatErrorMessage, OpenGeniApiError } from "@opengeni/sdk";
import { OpenGeniProvider } from "../src/provider";
import { OpenGeniMessagesProvider, createOpenGeniText } from "../src/messages/runtime";
import { useErrorMessage } from "../src/lib/error-message";
import { errorMessageText } from "../src/lib/error-message-text";
import {
  useFileAttachments,
  type UseFileAttachmentsResult,
} from "../src/hooks/use-file-attachments";
import { fakeClient, WORKSPACE_ID } from "./fake-client";
import { actRun, flush, registerDom, renderComponent, renderHook } from "./render-hook";
import { errorMessageFixtures } from "../../sdk/test/error-message-fixtures";

registerDom();

const NOT_ACCEPTED_NB = "Forespørselen ble ikke godtatt. Sjekk det du skrev, og prøv igjen.";

function client() {
  return fakeClient({
    getWorkspace: async () => ({ inferenceControl: { revision: 0 } }) as never,
    streamWorkspaceLiveEvents: async function* () {},
    getWorkspaceModelCatalog: async () => ({ models: [] }) as never,
  });
}

describe("error copy in the host's words", () => {
  test("English catalog copy is byte-identical to formatErrorMessage", () => {
    const t = createOpenGeniText();
    for (const [name, error] of errorMessageFixtures(Sdk)) {
      expect([name, errorMessageText(t, error)]).toEqual([name, formatErrorMessage(error)]);
      expect([name, errorMessageText(t, error, "Custom fallback.")]).toEqual([
        name,
        formatErrorMessage(error, "Custom fallback."),
      ]);
    }
  });

  test("a hook above OpenGeniProvider words its errors with the outer provider's formatError", async () => {
    // The host keeps the conversation (and its attachments) above the panel's
    // OpenGeniProvider, under its own messages provider.
    const sdk = client();
    sdk.uploadFile = async () => {
      throw new OpenGeniApiError(422, "", { correlationId: "req_upload" });
    };
    let uploads!: UseFileAttachmentsResult;
    function Outer({ children }: { children?: ReactNode }) {
      uploads = useFileAttachments({ client: sdk, workspaceId: WORKSPACE_ID });
      return <>{children}</>;
    }
    const seen: unknown[] = [];
    const view = await renderComponent(
      <OpenGeniMessagesProvider
        locale="nb"
        messages={{ "errorMessage.notAccepted": NOT_ACCEPTED_NB }}
        formatError={(cause, message) => {
          seen.push(cause);
          return `Vert: ${message}`;
        }}
      >
        <Outer>
          <OpenGeniProvider client={sdk} workspaceId={WORKSPACE_ID}>
            <span />
          </OpenGeniProvider>
        </Outer>
      </OpenGeniMessagesProvider>,
    );
    try {
      await actRun(() =>
        uploads.addFiles([new File(["notes"], "notes.txt", { type: "text/plain" })]),
      );
      await flush(30);
      expect(uploads.attachments[0]).toMatchObject({
        status: "failed",
        error: `Vert: ${NOT_ACCEPTED_NB}`,
      });
      expect(seen[0]).toBeInstanceOf(OpenGeniApiError);
    } finally {
      await view.unmount();
    }
  });

  test("without a formatter the generic copy comes from the catalog, with its reference", async () => {
    const hook = await renderHook(() => useErrorMessage(), undefined, {
      wrapper: ({ children }) => (
        <OpenGeniMessagesProvider
          messages={{
            "errorMessage.notAccepted": NOT_ACCEPTED_NB,
            "errorMessage.serviceTemporarilyUnavailable": "Tjenesten er midlertidig utilgjengelig.",
            "errorMessage.requestNotCompleted": "Forespørselen ble ikke fullført.",
            "lib.format.messageReferenceCorrelationid": "{message} Referanse: {correlationId}.",
          }}
        >
          {children}
        </OpenGeniMessagesProvider>
      ),
    });
    try {
      const format = hook.result.current;
      expect(format(new OpenGeniApiError(400, ""))).toBe(NOT_ACCEPTED_NB);
      expect(
        format(new OpenGeniApiError(503, "", { retryable: true, correlationId: "req_1" })),
      ).toBe("Tjenesten er midlertidig utilgjengelig. Referanse: req_1.");
      expect(format(new TypeError("diagnostic"))).toBe("Forespørselen ble ikke fullført.");
      // A caller's own fallback still replaces the default copy.
      expect(format(new TypeError("diagnostic"), "Kunne ikke laste.")).toBe("Kunne ikke laste.");
    } finally {
      await hook.unmount();
    }
  });

  test("a formatter that returns nothing or throws falls back to the catalog copy", async () => {
    let mode: "empty" | "throw" = "empty";
    const hook = await renderHook(() => useErrorMessage(), undefined, {
      wrapper: ({ children }) => (
        <OpenGeniMessagesProvider
          messages={{ "errorMessage.notAccepted": NOT_ACCEPTED_NB }}
          formatError={() => {
            if (mode === "throw") throw new Error("host bug");
            return "";
          }}
        >
          {children}
        </OpenGeniMessagesProvider>
      ),
    });
    try {
      expect(hook.result.current(new OpenGeniApiError(422, ""))).toBe(NOT_ACCEPTED_NB);
      mode = "throw";
      expect(hook.result.current(new OpenGeniApiError(422, ""))).toBe(NOT_ACCEPTED_NB);
    } finally {
      await hook.unmount();
    }
  });

  test("the nearest formatError wins; a provider without one keeps the outer formatter", async () => {
    const error = new OpenGeniApiError(409, "");
    const outer = (_: unknown, message: string) => `outer: ${message}`;
    const inner = (_: unknown, message: string) => `inner: ${message}`;
    const results: string[] = [];
    function Probe() {
      results.push(useErrorMessage()(error));
      return null;
    }
    const sdk = client();
    const view = await renderComponent(
      <OpenGeniMessagesProvider formatError={outer}>
        <Probe />
        <OpenGeniMessagesProvider messages={{ "errorMessage.conflict": "Konflikt." }}>
          <Probe />
        </OpenGeniMessagesProvider>
        <OpenGeniProvider client={sdk} workspaceId={WORKSPACE_ID}>
          <Probe />
        </OpenGeniProvider>
        <OpenGeniProvider client={sdk} workspaceId={WORKSPACE_ID} formatError={inner}>
          <Probe />
        </OpenGeniProvider>
      </OpenGeniMessagesProvider>,
    );
    try {
      const conflict = formatErrorMessage(error);
      expect(results.slice(0, 4)).toEqual([
        `outer: ${conflict}`,
        "outer: Konflikt.",
        `outer: ${conflict}`,
        `inner: ${conflict}`,
      ]);
    } finally {
      await view.unmount();
    }
  });
});
