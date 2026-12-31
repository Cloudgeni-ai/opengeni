import { afterAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type {
  EditableArtifactSession,
  EditableArtifactSyncView,
} from "@opengeni/sdk/editable-artifacts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { translateLikeAPageTranslator } from "./translate-like-a-page-translator";

// Radix decides at import time whether a DOM exists, so register it first.
{
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
}
const { EditableArtifactDownloadButton, downloadFileName } =
  await import("../src/components/artifacts/artifact-download");
afterAll(() => GlobalRegistrator.unregister());

test("a download is named after the artifact with one extension", () => {
  expect(downloadFileName("Report.docx", "pdf", "Document")).toBe("Report.pdf");
  expect(downloadFileName("Deck.PPTX", "pptx", "Presentation")).toBe("Deck.pptx");
  expect(downloadFileName("Q3 plan", "pdf", "Document")).toBe("Q3 plan.pdf");
  expect(downloadFileName(" .pdf ", "pdf", "Document")).toBe("Document.pdf");
});

const LIVE: EditableArtifactSyncView = {
  artifactId: "a".repeat(32),
  modality: "presentation",
  state: "live",
  cursor: 1,
  headSequence: 1,
  writable: true,
  pendingTransactions: 0,
  blockedPending: [],
  queuedMessages: 0,
  reconnectAttempt: 0,
  lastError: null,
};
const session = {
  getView: () => LIVE,
  subscribe: () => () => {},
} as unknown as EditableArtifactSession;

async function render(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  return {
    container,
    buttons: () => [...container.querySelectorAll("button")],
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function captureSaves() {
  const saved: string[] = [];
  const oldCreate = URL.createObjectURL;
  const oldRevoke = URL.revokeObjectURL;
  const oldClick = HTMLAnchorElement.prototype.click;
  URL.createObjectURL = () => "blob:test";
  URL.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = function () {
    saved.push(this.download);
  };
  return {
    saved,
    restore() {
      URL.createObjectURL = oldCreate;
      URL.revokeObjectURL = oldRevoke;
      HTMLAnchorElement.prototype.click = oldClick;
    },
  };
}

test("Download stays one click when the server lists no PDF", async () => {
  const saves = captureSaves();
  const calls: string[] = [];
  const rendered = await render(
    <EditableArtifactDownloadButton
      session={session}
      title="Q3 review"
      format="pptx"
      download={async () => {
        calls.push("pptx");
        return new Blob(["pptx"]);
      }}
    />,
  );
  try {
    const [button] = rendered.buttons();
    expect(rendered.buttons()).toHaveLength(1);
    expect(button!.title).toBe("Download presentation as PPTX");
    await act(async () => button!.click());
    expect(calls).toEqual(["pptx"]);
    expect(saves.saved).toEqual(["Q3 review.pptx"]);
    expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(0);
  } finally {
    await rendered.unmount();
    saves.restore();
  }
});

test("Download opens a PPTX or PDF menu when the server lists PDF", async () => {
  const saves = captureSaves();
  const calls: string[] = [];
  const rendered = await render(
    <EditableArtifactDownloadButton
      session={session}
      title="Q3 review.pdf"
      format="pptx"
      download={async () => {
        calls.push("pptx");
        return new Blob(["pptx"]);
      }}
      pdf={async () => {
        calls.push("pdf");
        return new Blob(["%PDF-"], { type: "application/pdf" });
      }}
    />,
  );
  const open = async () => {
    const [trigger] = rendered.buttons();
    await act(async () =>
      trigger!.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }),
      ),
    );
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  };
  try {
    // One visible action; the formats sit behind it.
    expect(rendered.buttons()).toHaveLength(1);
    expect(rendered.buttons()[0]!.title).toBe("Download presentation as PPTX or PDF");
    const items = await open();
    expect(items.map((item) => item.textContent)).toEqual(["PPTX", "PDF"]);
    await act(async () => items[1]!.click());
    expect(calls).toEqual(["pdf"]);
    expect(saves.saved).toEqual(["Q3 review.pdf"]);

    const again = await open();
    await act(async () => again[0]!.click());
    expect(calls).toEqual(["pdf", "pptx"]);
    expect(saves.saved).toEqual(["Q3 review.pdf", "Q3 review.pptx"]);
  } finally {
    await rendered.unmount();
    saves.restore();
  }
});

test("Download keeps working after something outside React replaced its text", async () => {
  const saves = captureSaves();
  let finish = (_: Blob) => {};
  const rendered = await render(
    <EditableArtifactDownloadButton
      session={session}
      title="Q3 review"
      format="pptx"
      download={() => new Promise<Blob>((resolve) => (finish = resolve))}
      pdf={async () => new Blob(["%PDF-"], { type: "application/pdf" })}
    />,
  );
  try {
    const [button] = rendered.buttons();
    translateLikeAPageTranslator(button!);
    await act(async () =>
      button!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })),
    );
    await act(async () => document.querySelector<HTMLElement>('[role="menuitem"]')!.click());
    expect(rendered.buttons()).toEqual([button!]);
    expect(button!.disabled).toBe(true);
    expect(button!.querySelectorAll("svg")).toHaveLength(1);
    await act(async () => finish(new Blob(["pptx"])));
    expect(saves.saved).toEqual(["Q3 review.pptx"]);
    expect(button!.disabled).toBe(false);
  } finally {
    await rendered.unmount();
    saves.restore();
  }
});
