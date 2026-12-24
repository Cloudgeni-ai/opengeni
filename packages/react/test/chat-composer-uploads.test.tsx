/* ----------------------------------------------------------------------------
   ChatComposer's opt-in `attachments` prop: the built-in attach button, the
   attachment-chips strip, the paste->addFromPaste wiring, and the send-gate
   that blocks BOTH the button and Enter while files are unresolved.
   -------------------------------------------------------------------------- */
import { afterEach, describe, expect, test } from "bun:test";
import { OpenGeniApiError, OpenGeniSecureContextRequiredError } from "@opengeni/sdk";
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ChatComposer } from "../src/components/chat-composer";
import type { ComposerState } from "../src/hooks/use-composer/types";
import type { FileAttachment, UseFileAttachmentsResult } from "../src/hooks/use-file-attachments";
import { COMPOSER_PAYMENT_REQUIRED_MESSAGE } from "../src/lib/format";
import { LightboxProvider, useLightboxOptional } from "../src/timeline/screenshot-lightbox";
import { registerDom } from "./render-hook";
import { createOpenGeniText } from "../src/messages/runtime";

const englishText = createOpenGeniText();

registerDom();

let mounted: { root: Root; container: HTMLElement } | null = null;

afterEach(async () => {
  if (mounted) {
    const current = mounted;
    mounted = null;
    await act(async () => {
      current.root.unmount();
    });
    current.container.remove();
  }
});

function makeComposer(overrides: Partial<ComposerState> = {}): ComposerState {
  return {
    value: "hello there",
    setValue: () => {},
    hasDraftContent: () => true,
    send: async () => true,
    steer: async () => true,
    sending: false,
    canSend: true,
    pause: async () => {},
    pausing: false,
    resume: async () => {},
    resumeScope: async () => {},
    resuming: false,
    draft: null,
    draftRevision: 0,
    draftLoading: false,
    draftSaving: false,
    draftConflict: null,
    applyDraft: () => {},
    reloadDraft: async () => {},
    resolveDraftConflict: async () => {},
    restoredResources: [],
    removeRestoredResource: () => {},
    error: null,
    clearError: () => {},
    ...overrides,
  };
}

function makeAttachments(
  overrides: Partial<UseFileAttachmentsResult> = {},
): UseFileAttachmentsResult {
  return {
    attachments: [],
    readyResources: [],
    uploading: false,
    hasUnresolved: false,
    addFiles: () => {},
    addFromPaste: () => {},
    restoreReadyFiles: () => {},
    retry: () => {},
    retainPreview: () => undefined,
    remove: () => {},
    removeReadyFiles: () => {},
    clear: () => {},
    ...overrides,
  };
}

function readyChip(name: string): FileAttachment {
  return {
    id: crypto.randomUUID(),
    name,
    contentType: "image/png",
    sizeBytes: 2048,
    status: "ready",
  };
}

function readyPreviewChip(name: string): FileAttachment {
  return {
    ...readyChip(name),
    previewUrl: `blob:${name}`,
  };
}

function restoredPreviewChip(name: string): FileAttachment {
  return {
    ...readyChip(name),
    file: {
      id: crypto.randomUUID(),
      workspaceId: "workspace-id",
      status: "ready",
      filename: name,
      safeFilename: name,
      contentType: "image/png",
      sizeBytes: 2048,
      sha256: null,
      bucket: "private",
      objectKey: "private",
      createdAt: "2026-09-04T00:00:00.000Z",
      updatedAt: "2026-09-04T00:00:00.000Z",
    },
  };
}

type LightboxOpen = NonNullable<ReturnType<typeof useLightboxOptional>>["open"];

function LightboxOpenSpy({ onOpen }: { onOpen: LightboxOpen }) {
  const lightbox = useLightboxOptional();
  useEffect(() => {
    if (!lightbox) return;
    const original = lightbox.open;
    lightbox.open = onOpen;
    return () => {
      lightbox.open = original;
    };
  }, [lightbox, onOpen]);
  return null;
}

async function mount(node: React.ReactElement): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(node);
  });
  mounted = { root, container };
  return container;
}

function sendButton(container: HTMLElement): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(
    (b) => b.getAttribute("aria-label") === "Send message",
  ) as HTMLButtonElement | undefined;
}

/**
 * Dispatch a synthetic drag/drop event on `target`. Browsers report dragged
 * files via `dataTransfer.types` including the literal "Files"; we mirror that
 * (happy-dom's DragEvent leaves `dataTransfer` undefined, so we attach our own).
 */
function fireDrag(
  target: HTMLElement,
  type: "dragover" | "dragleave" | "drop",
  options: { files?: File[]; types?: string[] } = {},
): DragEvent {
  const files = options.files ?? [];
  const types = options.types ?? (files.length > 0 ? ["Files"] : []);
  const fileList = {
    ...files,
    length: files.length,
    item: (i: number) => files[i] ?? null,
    [Symbol.iterator]: () => files[Symbol.iterator](),
  } as unknown as FileList;
  const dataTransfer = { types, files: fileList } as unknown as DataTransfer;
  const event = new DragEvent(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer, configurable: true });
  target.dispatchEvent(event);
  return event;
}

function fieldWrapper(container: HTMLElement): HTMLElement {
  // The field-chrome div (direct parent of the textarea) owns the drop handlers.
  return container.querySelector("textarea")!.parentElement as HTMLElement;
}

describe("ChatComposer attachments", () => {
  test("with no attachments prop, no attach button renders (backward compatible)", async () => {
    const container = await mount(<ChatComposer composer={makeComposer()} />);
    const attach = [...container.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === "Attach files",
    );
    expect(attach).toBeUndefined();
  });

  test("the attach button and hidden file input render in controlsStart when attachments is present", async () => {
    const added: File[][] = [];
    const container = await mount(
      <ChatComposer
        composer={makeComposer()}
        attachments={makeAttachments({
          addFiles: (files) => {
            added.push([...files]);
          },
        })}
      />,
    );
    const attach = [...container.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === "Attach files",
    );
    expect(attach).toBeTruthy();
    const input = container.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    expect(input?.getAttribute("multiple")).not.toBeNull();
    const image = new File(["image"], "chosen.png", { type: "image/png" });
    Object.defineProperty(input, "files", { configurable: true, value: [image] });
    await act(async () => {
      input?.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(added).toHaveLength(1);
    expect(added[0]!.map((file) => file.name)).toEqual(["chosen.png"]);
  });

  test("attachment chips render above the textarea when files are attached", async () => {
    const attachments = makeAttachments({ attachments: [readyChip("screenshot.png")] });
    const container = await mount(
      <ChatComposer composer={makeComposer()} attachments={attachments} />,
    );
    expect(container.textContent ?? "").toContain("screenshot.png");
    // The remove control for the chip is present.
    const remove = [...container.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === "Remove screenshot.png",
    );
    expect(remove).toBeTruthy();
  });

  test("a ready file chip reads on one line while a failure keeps its two-line card", async () => {
    const attachments = makeAttachments({
      attachments: [
        readyChip("screenshot.png"),
        { ...readyChip("broken.png"), status: "failed", error: "storage unavailable" },
      ],
    });
    const container = await mount(
      <ChatComposer composer={makeComposer()} attachments={attachments} />,
    );
    const remove = (name: string) =>
      container.querySelector<HTMLButtonElement>(`[aria-label="Remove ${name}"]`)!;
    const ready = remove("screenshot.png").parentElement!;
    const name = [...ready.querySelectorAll("span")].find(
      (node) => node.textContent === "screenshot.png",
    )!;
    // Name and size share one row.
    expect(name.nextElementSibling?.textContent).toBe("2.0 KB");
    expect(name.parentElement!.className).toContain("items-baseline");
    // Its remove button keeps a 44px touch target through an invisible hit area.
    expect(remove("screenshot.png").className).toContain("pointer-coarse:before:-inset-2");
    const failed = remove("broken.png").parentElement!;
    expect(failed.textContent).toContain("storage unavailable");
    expect(failed.className).toContain("py-1.5");
    expect(remove("broken.png").className).toContain("pointer-coarse:size-10");
  });

  test("renders an image attachment as a shared-lightbox preview trigger", async () => {
    const attachment = readyPreviewChip("screenshot.png");
    const retained: string[] = [];
    const container = await mount(
      <LightboxProvider>
        <ChatComposer
          composer={makeComposer()}
          attachments={makeAttachments({
            attachments: [attachment],
            retainPreview: (id) => {
              retained.push(id);
              return () => {};
            },
          })}
        />
      </LightboxProvider>,
    );

    const preview = container.querySelector<HTMLButtonElement>(
      '[aria-label="Preview screenshot.png"]',
    );
    expect(preview).not.toBeNull();
    expect(preview?.querySelector('img[src="blob:screenshot.png"]')).not.toBeNull();
    await act(async () => {
      preview?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(retained).toEqual([attachment.id]);
  });

  test("shows a restored image's stored thumbnail and opens it without loading again", async () => {
    const attachment = restoredPreviewChip("restored.png");
    const requested: string[] = [];
    const opened: Parameters<LightboxOpen>[] = [];
    const container = await mount(
      <LightboxProvider>
        <LightboxOpenSpy onOpen={(...args) => opened.push(args)} />
        <ChatComposer
          composer={makeComposer()}
          attachments={makeAttachments({
            attachments: [attachment],
            loadPreview: async (id) => {
              requested.push(id);
              return "https://files.example/restored.png";
            },
          })}
        />
      </LightboxProvider>,
    );

    const preview = container.querySelector<HTMLButtonElement>(
      '[aria-label="Preview restored.png"]',
    );
    expect(preview).not.toBeNull();
    // The thumbnail loads on its own, so restored drafts show their images.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(requested).toEqual([attachment.id]);
    expect(preview?.querySelector("img")?.getAttribute("src")).toBe(
      "https://files.example/restored.png",
    );
    await act(async () => {
      preview?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(requested).toEqual([attachment.id]);
    expect(opened[0]?.[0]).toBe("https://files.example/restored.png");
  });

  test("a broken local preview falls back to the stored copy", async () => {
    const attachment = { ...restoredPreviewChip("broken.png"), previewUrl: "blob:broken" };
    const requested: string[] = [];
    const container = await mount(
      <LightboxProvider>
        <ChatComposer
          composer={makeComposer()}
          attachments={makeAttachments({
            attachments: [attachment],
            loadPreview: async (id) => {
              requested.push(id);
              return "https://files.example/broken.png";
            },
          })}
        />
      </LightboxProvider>,
    );
    const image = container.querySelector<HTMLImageElement>(
      '[aria-label="Preview broken.png"] img',
    );
    expect(image?.getAttribute("src")).toBe("blob:broken");
    expect(requested).toEqual([]);
    await act(async () => {
      image?.dispatchEvent(new Event("error"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(requested).toEqual([attachment.id]);
    expect(
      container
        .querySelector<HTMLImageElement>('[aria-label="Preview broken.png"] img')
        ?.getAttribute("src"),
    ).toBe("https://files.example/broken.png");
  });

  test("replaces a stale unretained blob preview with the durable ready-file source", async () => {
    const attachment = {
      ...restoredPreviewChip("cached.png"),
      previewUrl: "blob:revoked-cached-preview",
    };
    const requested: string[] = [];
    const opened: Parameters<LightboxOpen>[] = [];
    const container = await mount(
      <LightboxProvider>
        <LightboxOpenSpy onOpen={(...args) => opened.push(args)} />
        <ChatComposer
          composer={makeComposer()}
          attachments={makeAttachments({
            attachments: [attachment],
            retainPreview: () => undefined,
            loadPreview: async (id) => {
              requested.push(id);
              return "https://files.example/cached.png";
            },
          })}
        />
      </LightboxProvider>,
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="Preview cached.png"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(requested).toEqual([attachment.id]);
    expect(opened[0]?.[0]).toBe("https://files.example/cached.png");
  });

  test("a newer local preview aborts and wins over a pending restored preview", async () => {
    const restored = restoredPreviewChip("restored.png");
    const local = readyPreviewChip("local.png");
    let previewSignal: AbortSignal | undefined;
    let resolvePreview!: (src: string) => void;
    const opened: Parameters<LightboxOpen>[] = [];
    const container = await mount(
      <LightboxProvider>
        <LightboxOpenSpy onOpen={(...args) => opened.push(args)} />
        <ChatComposer
          composer={makeComposer()}
          attachments={makeAttachments({
            attachments: [restored, local],
            loadPreview: async (_id, signal) => {
              previewSignal = signal;
              return await new Promise<string>((resolve) => {
                resolvePreview = resolve;
              });
            },
          })}
        />
      </LightboxProvider>,
    );

    const restoredPreview = container.querySelector<HTMLButtonElement>(
      '[aria-label="Preview restored.png"]',
    );
    await act(async () => {
      restoredPreview?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(restoredPreview?.disabled).toBe(true);
    expect(restoredPreview?.getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="Preview local.png"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    expect(previewSignal?.aborted).toBe(true);
    expect(opened.map(([src]) => src)).toEqual(["blob:local.png"]);

    await act(async () => {
      resolvePreview("https://files.example/restored.png");
      await Promise.resolve();
    });
    expect(opened.map(([src]) => src)).toEqual(["blob:local.png"]);
  });

  test("uses composer message overrides for all attachment preview accessible names", async () => {
    const opened: Parameters<LightboxOpen>[] = [];
    const container = await mount(
      <LightboxProvider>
        <LightboxOpenSpy onOpen={(...args) => opened.push(args)} />
        <ChatComposer
          composer={makeComposer()}
          attachments={makeAttachments({ attachments: [readyPreviewChip("screenshot.png")] })}
          messages={{
            previewAttachment: (name) => `Vista previa de ${name}`,
            attachmentPreviewLabel: "Vista previa del archivo adjunto",
            downloadAttachment: (name) => `Descargar ${name}`,
            closeAttachmentPreview: "Cerrar",
          }}
        />
      </LightboxProvider>,
    );

    const preview = container.querySelector<HTMLButtonElement>(
      '[aria-label="Vista previa de screenshot.png"]',
    );
    expect(preview).not.toBeNull();
    expect(container.querySelector('[aria-label="Preview screenshot.png"]')).toBeNull();
    await act(async () => {
      preview?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(opened[0]?.[3]).toBe("Vista previa del archivo adjunto");
    expect(opened[0]?.[5]).toEqual({
      download: "Descargar screenshot.png",
      close: "Cerrar",
    });
  });

  test("degrades an image attachment to a non-interactive thumbnail without a lightbox host", async () => {
    const container = await mount(
      <ChatComposer
        composer={makeComposer()}
        attachments={makeAttachments({ attachments: [readyPreviewChip("screenshot.png")] })}
      />,
    );

    expect(container.querySelector('[aria-label="Preview screenshot.png"]')).toBeNull();
    expect(container.querySelector('img[src="blob:screenshot.png"]')).not.toBeNull();
  });

  test("a managed-credit rejection is actionable and keeps the ready attachment visible", async () => {
    const error = new OpenGeniApiError(
      402,
      JSON.stringify({
        error: {
          status: 402,
          code: "payment_required",
          message: "insufficient Opengeni credits",
          retryable: false,
        },
      }),
      { mutation: true },
    );
    const container = await mount(
      <ChatComposer
        composer={makeComposer({ error })}
        attachments={makeAttachments({
          attachments: [readyChip("preserved.png")],
          readyResources: [{ kind: "file", fileId: "preserved-file" }],
        })}
      />,
    );

    expect(container.textContent ?? "").toContain(COMPOSER_PAYMENT_REQUIRED_MESSAGE(englishText));
    expect(container.textContent ?? "").toContain("preserved.png");
    expect(container.querySelector('[aria-label="Remove preserved.png"]')).not.toBeNull();
    expect(sendButton(container)?.disabled).toBe(false);
  });

  test("while uploading, the send button is disabled and Enter does not call send", async () => {
    let sent = 0;
    const composer = makeComposer({
      send: async () => {
        sent += 1;
        return true;
      },
    });
    const attachments = makeAttachments({
      uploading: true,
      hasUnresolved: true,
      attachments: [{ ...readyChip("a.png"), status: "uploading" }],
    });
    const container = await mount(<ChatComposer composer={composer} attachments={attachments} />);

    expect(sendButton(container)!.disabled).toBe(true);

    const textarea = container.querySelector("textarea")!;
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(sent).toBe(0);
    await act(async () => {
      sendButton(container)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(sent).toBe(0);
  });

  test("a failed attachment blocks the send button and Enter instead of being silently omitted", async () => {
    let sent = 0;
    const composer = makeComposer({
      send: async () => {
        sent += 1;
        return true;
      },
    });
    const attachments = makeAttachments({
      hasUnresolved: true,
      attachments: [
        {
          ...readyChip("failed.png"),
          status: "failed",
          error: "storage unavailable",
        },
      ],
    });
    const container = await mount(<ChatComposer composer={composer} attachments={attachments} />);

    expect(sendButton(container)!.disabled).toBe(true);
    expect(container.querySelector('[aria-label="Retry failed.png"]')).not.toBeNull();
    const textarea = container.querySelector("textarea")!;
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      sendButton(container)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(sent).toBe(0);
  });

  test("shows secure-context guidance directly on the failed card without a futile retry", async () => {
    const failure = new OpenGeniSecureContextRequiredError("insecure_context");
    const attachments = makeAttachments({
      hasUnresolved: true,
      attachments: [
        {
          ...readyChip("dragged.png"),
          status: "failed",
          errorCode: failure.code,
          error: failure.message,
        },
      ],
    });
    const container = await mount(
      <ChatComposer composer={makeComposer()} attachments={attachments} />,
    );

    expect(container.textContent ?? "").toContain(
      "Couldn’t attach this file because this page is open over HTTP.",
    );
    expect(container.textContent ?? "").toContain(
      "Open the secure site or configure HTTPS for this deployment.",
    );
    expect(container.querySelector('[aria-label="Retry dragged.png"]')).toBeNull();
    expect(container.querySelector('[aria-label="Remove dragged.png"]')).not.toBeNull();
    expect(sendButton(container)?.disabled).toBe(true);
  });

  test("removing the failed attachment unblocks send without dropping the typed prompt", async () => {
    let sent = 0;
    function Harness() {
      const [failed, setFailed] = useState(true);
      return (
        <ChatComposer
          composer={makeComposer({
            send: async () => {
              sent += 1;
              return true;
            },
          })}
          attachments={makeAttachments({
            hasUnresolved: failed,
            attachments: failed
              ? [{ ...readyChip("failed.png"), status: "failed", error: "try again" }]
              : [],
            remove: () => setFailed(false),
          })}
        />
      );
    }
    const container = await mount(<Harness />);
    expect(sendButton(container)!.disabled).toBe(true);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="Remove failed.png"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(sendButton(container)!.disabled).toBe(false);

    await act(async () => {
      container
        .querySelector("textarea")!
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
      await Promise.resolve();
    });
    expect(sent).toBe(1);
  });

  test("with uploads settled, Enter sends and the button is enabled", async () => {
    let sent = 0;
    const composer = makeComposer({
      send: async () => {
        sent += 1;
        return true;
      },
    });
    const attachments = makeAttachments({
      uploading: false,
      attachments: [readyChip("a.png")],
      readyResources: [{ kind: "file", fileId: "f1" }],
    });
    const container = await mount(<ChatComposer composer={composer} attachments={attachments} />);

    expect(sendButton(container)!.disabled).toBe(false);
    const textarea = container.querySelector("textarea")!;
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(sent).toBe(1);
  });

  test("send is ENABLED with a ready attachment even when the draft is empty (file-only message)", async () => {
    // The delivery owner includes ready resources in canSend after checking
    // account, policy and draft readiness (as useComposer and the create route do).
    const composer = makeComposer({ value: "", canSend: true });
    const attachments = makeAttachments({
      attachments: [readyChip("a.png")],
      readyResources: [{ kind: "file", fileId: "f1" }],
    });
    const container = await mount(<ChatComposer composer={composer} attachments={attachments} />);
    expect(sendButton(container)!.disabled).toBe(false);
  });

  test("a ready PDF cannot override a blocked delivery for clicks, Enter or steer", async () => {
    let calls = 0;
    const composer = makeComposer({
      value: "Read this paper",
      canSend: false,
      send: async () => {
        calls++;
        return false;
      },
      steer: async () => {
        calls++;
        return false;
      },
    });
    const attachments = makeAttachments({
      attachments: [readyChip("paper.pdf")],
      readyResources: [{ kind: "file", fileId: "f1" }],
    });
    const container = await mount(<ChatComposer composer={composer} attachments={attachments} />);
    expect(sendButton(container)!.disabled).toBe(true);
    await act(async () => {
      sendButton(container)!.click();
      for (const ctrlKey of [false, true]) {
        container.querySelector("textarea")!.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            ctrlKey,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
    });
    expect(calls).toBe(0);
    expect(container.querySelector("textarea")!.value).toBe("Read this paper");
  });

  test("send stays DISABLED with an empty draft and no attachment", async () => {
    const composer = makeComposer({ value: "", canSend: false });
    const attachments = makeAttachments(); // no ready resources
    const container = await mount(<ChatComposer composer={composer} attachments={attachments} />);
    expect(sendButton(container)!.disabled).toBe(true);
  });

  test("send stays BLOCKED while an attachment is still uploading, even with a ready one alongside", async () => {
    const composer = makeComposer({ value: "", canSend: false });
    const attachments = makeAttachments({
      uploading: true,
      hasUnresolved: true,
      attachments: [readyChip("ready.png"), { ...readyChip("pending.png"), status: "uploading" }],
      readyResources: [{ kind: "file", fileId: "f1" }],
    });
    const container = await mount(<ChatComposer composer={composer} attachments={attachments} />);
    expect(sendButton(container)!.disabled).toBe(true);
  });

  test("pasting into the textarea routes the clipboard through addFromPaste (and still calls host onPaste)", async () => {
    let pastedThroughHook = 0;
    let hostPaste = 0;
    const attachments = makeAttachments({
      addFromPaste: () => {
        pastedThroughHook += 1;
      },
    });
    const container = await mount(
      <ChatComposer
        composer={makeComposer()}
        attachments={attachments}
        onPaste={() => {
          hostPaste += 1;
        }}
      />,
    );
    const textarea = container.querySelector("textarea")!;
    await act(async () => {
      textarea.focus();
      // happy-dom's ClipboardEvent carries a clipboardData the React handler reads.
      textarea.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(pastedThroughHook).toBe(1);
    expect(hostPaste).toBe(1);
  });

  test("a long pasted text becomes one Pasted text chip; a short one goes into the box", async () => {
    const added: Array<{ files: File[]; pastedText?: { lines: number } | undefined }> = [];
    let pastedThroughHook = 0;
    const attachments = makeAttachments({
      addFiles: (files, addOptions) => {
        added.push({ files: [...files], pastedText: addOptions?.pastedText });
      },
      addFromPaste: () => {
        pastedThroughHook += 1;
      },
      pastedTextFile: () => undefined,
      // The host knows who will see the chat.
      pasteAsFile: true,
    });
    const container = await mount(
      <ChatComposer composer={makeComposer()} attachments={attachments} />,
    );
    const textarea = container.querySelector("textarea")!;
    const paste = async (text: string) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData });
      await act(async () => {
        textarea.focus();
        textarea.dispatchEvent(event);
        await Promise.resolve();
      });
      return event.defaultPrevented;
    };
    const log = Array.from({ length: 31 }, (_, line) => `line ${line + 1}`).join("\n");
    expect(await paste(`${log}\n`)).toBe(true);
    expect(added).toHaveLength(1);
    expect(added[0]!.pastedText).toEqual({ lines: 31 });
    expect(added[0]!.files[0]!.name).toBe("Pasted text.txt");
    expect(added[0]!.files[0]!.type).toBe("text/plain");
    expect(await added[0]!.files[0]!.text()).toBe(`${log}\n`);
    expect(pastedThroughHook).toBe(0);
    // Twenty lines or 2,000 characters still go into the box as typed text.
    const twenty = Array.from({ length: 20 }, () => "x").join("\n");
    expect(await paste(twenty)).toBe(false);
    expect(await paste("y".repeat(2_000))).toBe(false);
    // One long line counts by its characters.
    expect(await paste("z".repeat(2_001))).toBe(true);
    expect(added.map((entry) => entry.pastedText)).toEqual([{ lines: 31 }, { lines: 1 }]);
    expect(pastedThroughHook).toBe(2);
  });

  test("an attachment adapter that can't give a paste back keeps the native paste", async () => {
    const added: File[][] = [];
    const attachments = makeAttachments({ addFiles: (files) => added.push([...files]) });
    const container = await mount(
      <ChatComposer composer={makeComposer()} attachments={attachments} />,
    );
    const textarea = container.querySelector("textarea")!;
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/plain",
      Array.from({ length: 31 }, (_, line) => `line ${line + 1}`).join("\n"),
    );
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData });
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(event);
      await Promise.resolve();
    });
    expect(event.defaultPrevented).toBe(false);
    expect(added).toEqual([]);
  });

  test("while the host keeps pastes as text, a new long paste goes into the box and a kept chip still comes back", async () => {
    const log = Array.from({ length: 31 }, (_, line) => `line ${line + 1}`).join("\n");
    const added: File[][] = [];
    const values: string[] = [];
    const removed: string[] = [];
    const container = await mount(
      <ChatComposer
        composer={makeComposer({ value: "Why? ", setValue: (next) => values.push(next) })}
        attachments={makeAttachments({
          // A paste kept from before, whose restarted upload failed.
          attachments: [
            {
              id: "pasted-1",
              name: "Pasted text.txt",
              contentType: "text/plain",
              sizeBytes: log.length,
              status: "failed",
              pastedText: { lines: 31 },
            },
          ],
          addFiles: (files) => added.push([...files]),
          remove: (id) => removed.push(id),
          pastedTextFile: (id) =>
            id === "pasted-1"
              ? new File([log], "Pasted text.txt", { type: "text/plain" })
              : undefined,
          pasteAsFile: false,
        })}
      />,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(removed).toEqual(["pasted-1"]);
    expect(values.at(-1)).toBe(`Why? ${log}`);

    const textarea = container.querySelector("textarea")!;
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", log);
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData });
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(event);
      await Promise.resolve();
    });
    expect(event.defaultPrevented).toBe(false);
    expect(added).toEqual([]);
  });

  describe("a Pasted text chip goes back into the box as text", () => {
    const log = Array.from({ length: 31 }, (_, line) => `line ${line + 1}`).join("\n");
    function pastedChip(status: FileAttachment["status"], lines = 31): FileAttachment {
      return {
        id: "pasted-1",
        name: "Pasted text.txt",
        contentType: "text/plain",
        sizeBytes: log.length,
        status,
        pastedText: { lines },
      };
    }
    async function setup(status: FileAttachment["status"], heldText = true) {
      const values: string[] = [];
      const removed: string[] = [];
      const container = await mount(
        <ChatComposer
          composer={makeComposer({ value: "Why? ", setValue: (next) => values.push(next) })}
          attachments={makeAttachments({
            attachments: [pastedChip(status)],
            remove: (id) => removed.push(id),
            pastedTextFile: (id) =>
              heldText && id === "pasted-1"
                ? new File([log], "Pasted text.txt", { type: "text/plain" })
                : undefined,
          })}
        />,
      );
      return { container, values, removed };
    }
    const editButton = (container: HTMLElement) =>
      container.querySelector<HTMLButtonElement>('[aria-label="Edit as text: Pasted text"]');

    test("tapping the chip puts its text where it was pasted, to edit", async () => {
      const { container, values, removed } = await setup("ready");
      expect(container.textContent).toMatch(/31\slines/u);
      await act(async () => {
        editButton(container)!.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(removed).toEqual(["pasted-1"]);
      expect(values.at(-1)).toBe(`Why? ${log}`);
    });

    test("a failed upload puts it back on its own, so the paste is never stuck", async () => {
      const { values, removed, container } = await setup("failed");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(removed).toEqual(["pasted-1"]);
      expect(values.at(-1)).toBe(`Why? ${log}`);
      // On its own, it doesn't open a phone's keyboard.
      expect(document.activeElement).not.toBe(container.querySelector("textarea"));
    });

    test("a failed paste the host can't read yet comes back once it can", async () => {
      const values: string[] = [];
      const removed: string[] = [];
      const render = (readable: boolean) => (
        <ChatComposer
          composer={makeComposer({ value: "Why? ", setValue: (next) => values.push(next) })}
          attachments={makeAttachments({
            attachments: [pastedChip("failed")],
            remove: (id) => removed.push(id),
            ...(readable
              ? {
                  pastedTextFile: () => new File([log], "Pasted text.txt", { type: "text/plain" }),
                }
              : {}),
          })}
        />
      );
      await mount(render(false));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(values).toEqual([]);
      await act(async () => {
        mounted!.root.render(render(true));
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(removed).toEqual(["pasted-1"]);
      expect(values.at(-1)).toBe(`Why? ${log}`);
    });

    test("a failed paste waits for the saved draft to load, then goes after its text", async () => {
      const values: string[] = [];
      const removed: string[] = [];
      const render = (draftLoading: boolean, value: string) => (
        <ChatComposer
          composer={makeComposer({ value, draftLoading, setValue: (next) => values.push(next) })}
          attachments={makeAttachments({
            attachments: [pastedChip("failed")],
            remove: (id) => removed.push(id),
            pastedTextFile: () => new File([log], "Pasted text.txt", { type: "text/plain" }),
          })}
        />
      );
      // The saved draft is still loading: its text would replace the paste.
      await mount(render(true, ""));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(values).toEqual([]);
      expect(removed).toEqual([]);
      // The draft lands with its text; then the paste goes after it.
      await act(async () => {
        mounted!.root.render(render(false, "Saved words "));
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(removed).toEqual(["pasted-1"]);
      expect(values.at(-1)).toBe(`Saved words ${log}`);
    });

    test("a failed upload never replaces words the person has selected", async () => {
      const values: string[] = [];
      let release = () => {};
      const slowText = new Promise<string>((resolve) => {
        release = () => resolve(log);
      });
      const container = await mount(
        <ChatComposer
          composer={makeComposer({ value: "Why? ", setValue: (next) => values.push(next) })}
          attachments={makeAttachments({
            attachments: [pastedChip("failed")],
            remove: () => {},
            pastedTextFile: () =>
              Object.assign(new File([log], "Pasted text.txt", { type: "text/plain" }), {
                text: () => slowText,
              }),
          })}
        />,
      );
      const textarea = container.querySelector("textarea")!;
      await act(async () => {
        textarea.focus();
        textarea.setSelectionRange(0, 3);
        release();
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(values.at(-1)).toBe(`Why? ${log}`);
      // Their selection stays where it was.
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([0, 3]);
    });

    test("a restore that finishes after the composer closed changes nothing", async () => {
      const values: string[] = [];
      const removed: string[] = [];
      let release = () => {};
      const slowText = new Promise<string>((resolve) => {
        release = () => resolve(log);
      });
      const container = await mount(
        <ChatComposer
          composer={makeComposer({ value: "Why? ", setValue: (next) => values.push(next) })}
          attachments={makeAttachments({
            attachments: [pastedChip("ready")],
            remove: (id) => removed.push(id),
            pastedTextFile: () =>
              Object.assign(new File([log], "Pasted text.txt", { type: "text/plain" }), {
                text: () => slowText,
              }),
          })}
        />,
      );
      await act(async () => {
        editButton(container)!.click();
        await Promise.resolve();
      });
      // Another chat opens.
      await act(async () => mounted!.root.unmount());
      mounted = null;
      container.remove();
      await act(async () => {
        release();
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(removed).toEqual([]);
      expect(values.filter((value) => value.includes("line 31"))).toEqual([]);
    });

    test("Edit as text and a failed upload at the same moment put the text back once", async () => {
      const values: string[] = [];
      const removed: string[] = [];
      let release = () => {};
      const slowText = new Promise<string>((resolve) => {
        release = () => resolve(log);
      });
      const file = Object.assign(new File([log], "Pasted text.txt", { type: "text/plain" }), {
        text: () => slowText,
      });
      const render = (status: FileAttachment["status"]) => (
        <ChatComposer
          composer={makeComposer({ value: "Why? ", setValue: (next) => values.push(next) })}
          attachments={makeAttachments({
            attachments: [pastedChip(status)],
            remove: (id) => removed.push(id),
            pastedTextFile: () => file,
          })}
        />
      );
      const container = await mount(render("uploading"));
      await act(async () => {
        editButton(container)!.click();
        await Promise.resolve();
      });
      await act(async () => {
        mounted!.root.render(render("failed"));
      });
      await act(async () => {
        release();
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(removed).toEqual(["pasted-1"]);
      expect(values.filter((value) => value.includes("line 31"))).toEqual([`Why? ${log}`]);
    });

    test("Windows line endings come back as the box's own, with focus and the caret after them", async () => {
      const crlf = log.replaceAll("\n", "\r\n");
      const values: string[] = [];
      function Harness() {
        const [value, setValue] = useState("Why? ");
        return (
          <ChatComposer
            composer={makeComposer({
              value,
              setValue: (next) => {
                values.push(next);
                setValue(next);
              },
            })}
            attachments={makeAttachments({
              attachments: [pastedChip("ready")],
              pastedTextFile: () => new File([crlf], "Pasted text.txt", { type: "text/plain" }),
            })}
          />
        );
      }
      const container = await mount(<Harness />);
      const textarea = container.querySelector("textarea")!;
      await act(async () => {
        textarea.focus();
        textarea.setSelectionRange(5, 5);
        editButton(container)!.click();
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(values.at(-1)).toBe(`Why? ${log}`);
      expect(textarea.value).toBe(`Why? ${log}`);
      expect(document.activeElement).toBe(textarea);
      expect(textarea.selectionStart).toBe(`Why? ${log}`.length);
    });

    test("a chip whose text this page no longer holds (a restored draft) is plain", async () => {
      const { container } = await setup("ready", false);
      expect(editButton(container)).toBeNull();
    });

    test("one long line reads 1 line", async () => {
      const container = await mount(
        <ChatComposer
          composer={makeComposer()}
          attachments={makeAttachments({ attachments: [pastedChip("ready", 1)] })}
        />,
      );
      expect(container.textContent).toMatch(/1\sline(?!s)/u);
    });
  });

  test("dropping files onto the composer routes them through addFiles (the all-files picker path)", async () => {
    const added: File[][] = [];
    const attachments = makeAttachments({
      addFiles: (files) => {
        added.push([...files]);
      },
    });
    const container = await mount(
      <ChatComposer composer={makeComposer()} attachments={attachments} />,
    );
    const field = fieldWrapper(container);
    const pdf = new File(["%PDF"], "doc.pdf", { type: "application/pdf" });
    await act(async () => {
      // A dragover sets the dragging state; the drop enqueues the files.
      fireDrag(field, "dragover", { files: [pdf] });
      fireDrag(field, "drop", { files: [pdf] });
      await Promise.resolve();
    });
    expect(added).toHaveLength(1);
    expect(added[0]!.map((f) => f.name)).toEqual(["doc.pdf"]);
  });

  test("disabled composer rejects file drops without letting the browser open the file", async () => {
    const added: File[][] = [];
    const attachments = makeAttachments({ addFiles: (files) => added.push([...files]) });
    const container = await mount(
      <ChatComposer
        composer={makeComposer({ sending: true })}
        attachments={attachments}
        disabled
      />,
    );
    const field = fieldWrapper(container);
    const pdf = new File(["%PDF"], "later.pdf", { type: "application/pdf" });
    await act(async () => {
      fireDrag(field, "dragover", { files: [pdf] });
      const dropped = fireDrag(field, "drop", { files: [pdf] });
      expect(dropped.defaultPrevented).toBe(true);
    });
    expect(added).toHaveLength(0);
    expect(container.textContent ?? "").not.toContain("Drop files to attach");
    expect(container.querySelector("textarea")?.disabled).toBe(true);
    expect(container.querySelector('[aria-label="Attach files"]')?.hasAttribute("disabled")).toBe(
      true,
    );
  });

  test("ready attachments cannot be removed while a new-session send is pending", async () => {
    const attachment = readyChip("sent.png");
    const removed: string[] = [];
    let completeCreate!: () => void;
    const createPending = new Promise<void>((resolve) => {
      completeCreate = resolve;
    });
    function Harness() {
      const [creating, setCreating] = useState(false);
      return (
        <ChatComposer
          composer={makeComposer({
            sending: creating,
            send: async () => {
              setCreating(true);
              await createPending;
              setCreating(false);
              return true;
            },
          })}
          attachments={makeAttachments({
            attachments: [attachment],
            remove: (id) => removed.push(id),
          })}
          disabled={creating}
        />
      );
    }
    const container = await mount(<Harness />);
    const remove = container.querySelector<HTMLButtonElement>('[aria-label="Remove sent.png"]');
    expect(remove?.disabled).toBe(false);
    await act(async () => {
      sendButton(container)?.click();
      await Promise.resolve();
    });
    expect(remove?.disabled).toBe(true);
    await act(async () => {
      remove?.click();
    });
    expect(removed).toEqual([]);
    await act(async () => {
      completeCreate();
      await createPending;
    });
    expect(remove?.disabled).toBe(false);
    await act(async () => {
      remove?.click();
    });
    expect(removed).toEqual([attachment.id]);
  });

  test("a drag that carries no files is ignored (does not enqueue or show the overlay)", async () => {
    let addCalls = 0;
    const attachments = makeAttachments({
      addFiles: () => {
        addCalls += 1;
      },
    });
    const container = await mount(
      <ChatComposer composer={makeComposer()} attachments={attachments} />,
    );
    const field = fieldWrapper(container);
    await act(async () => {
      // A text drag: types is ["text/plain"], no "Files" entry.
      fireDrag(field, "dragover", { types: ["text/plain"] });
      fireDrag(field, "drop", { types: ["text/plain"] });
      await Promise.resolve();
    });
    expect(addCalls).toBe(0);
    expect(container.textContent ?? "").not.toContain("Drop files to attach");
  });

  test("the drop overlay appears on a files-dragover and clears on drop", async () => {
    const attachments = makeAttachments();
    const container = await mount(
      <ChatComposer composer={makeComposer()} attachments={attachments} />,
    );
    const field = fieldWrapper(container);
    const img = new File(["x"], "shot.png", { type: "image/png" });
    await act(async () => {
      fireDrag(field, "dragover", { files: [img] });
      await Promise.resolve();
    });
    expect(container.textContent ?? "").toContain("Drop files to attach");
    await act(async () => {
      fireDrag(field, "drop", { files: [img] });
      await Promise.resolve();
    });
    expect(container.textContent ?? "").not.toContain("Drop files to attach");
  });

  test("a ChatComposer WITHOUT the attachments prop is not a drop target (dropped files are ignored)", async () => {
    // No attachments prop at all → no addFiles to call; the drop must be inert
    // and must not throw. We assert no overlay and that the textarea still works.
    const container = await mount(<ChatComposer composer={makeComposer()} />);
    const field = fieldWrapper(container);
    const file = new File(["x"], "x.png", { type: "image/png" });
    await act(async () => {
      const event = fireDrag(field, "drop", { files: [file] });
      // Without attachments wired, the handler is not attached, so the event is
      // not preventDefaulted by the composer.
      expect(event.defaultPrevented).toBe(false);
      await Promise.resolve();
    });
    expect(container.textContent ?? "").not.toContain("Drop files to attach");
  });
});
