/* ----------------------------------------------------------------------------
   Rendered-hook tests for useFileAttachments — the SDK-owned client-side upload
   layer: object-URL preview lifecycle, the image/* paste filter, the
   uploading->ready/failed status machine, the FileResourceRef projection, and
   distinct progress (`uploading`) and loss-prevention (`hasUnresolved`) gates.
   -------------------------------------------------------------------------- */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  formatErrorMessage,
  OpenGeniSecureContextRequiredError,
  type FileAsset,
} from "@opengeni/sdk";
import {
  act,
  startTransition,
  Suspense,
  useCallback,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { AttachmentChips, storedFileAttachment } from "../src/components/attachment-chips";
import { useDraftAttachments } from "../src/app/components/Composer";
import { newChatVisibilityFromDraft } from "../src/app/lib/session-create";
import {
  useDeselectMissingProject,
  useOnlyMeProjectAudience,
} from "../src/app/lib/only-me-project-audience";
import { createOpenGeniText, OpenGeniProvider } from "../src";
import { defaultChatComposerMessages } from "../src/composer-messages";
import {
  newChatPasteUploadsGate,
  newChatProjectAudience,
  newChatSavedDraftStatus,
  newChatUploadScopeKnown,
  pasteUploadsGate,
  sessionUploadScopeCurrent,
  useFileAttachments,
  usePasteChips,
  type NewChatSavedDraftStatus,
} from "../src/hooks/use-file-attachments";
import { useChannels } from "../src/hooks/use-channels";
import { useNewSessionDraft } from "../src/hooks/use-new-session-draft";
import { forgetSignedOutBrowserData } from "../src/sign-out-browser-data";
import { fakeClient, WORKSPACE_ID } from "./fake-client";
import { flush, registerDom, renderComponent, renderHook } from "./render-hook";

registerDom();

describe("sessionUploadScopeCurrent", () => {
  const read = { session: { id: "chat-a", lastSequence: 10 }, ownReadRevision: 1 };
  test("only this visit's own read of the chat counts", () => {
    expect(sessionUploadScopeCurrent("chat-a", read, [])).toBe(true);
    // A copy kept from an earlier visit, or a read started on hover before
    // the open (no read of this visit's own yet).
    expect(sessionUploadScopeCurrent("chat-a", { ...read, ownReadRevision: 0 }, [])).toBe(false);
    // Another chat's detail, still showing after an in-place switch.
    expect(sessionUploadScopeCurrent("chat-b", read, [])).toBe(false);
    expect(sessionUploadScopeCurrent("chat-a", { session: null, ownReadRevision: 1 }, [])).toBe(
      false,
    );
    expect(sessionUploadScopeCurrent(null, read, [])).toBe(false);
  });

  test("a visibility change after that read waits for the next read", () => {
    const changed = (sequence: number) => [{ type: "session.visibility.changed", sequence }];
    expect(sessionUploadScopeCurrent("chat-a", read, changed(11))).toBe(false);
    expect(sessionUploadScopeCurrent("chat-a", read, changed(10))).toBe(true);
    expect(
      sessionUploadScopeCurrent("chat-a", read, [{ type: "user.message", sequence: 12 }]),
    ).toBe(true);
  });
});

describe("usePasteChips", () => {
  test("a long paste stays text until who can see the chat is known", async () => {
    const client = fakeClient({});
    const hook = await renderHook(
      ({ known }: { known: boolean }) => {
        const files = useFileAttachments({ client, workspaceId: WORKSPACE_ID });
        return { files, composer: usePasteChips(files, known) };
      },
      { known: false },
    );
    expect(hook.result.current.composer.pasteAsFile).toBe(false);
    // A chip already made can always go back into the box as text.
    expect(hook.result.current.composer.pastedTextFile).toBe(
      hook.result.current.files.pastedTextFile,
    );
    expect(hook.result.current.composer.addFiles).toBe(hook.result.current.files.addFiles);

    await hook.rerender({ known: true });
    expect(hook.result.current.composer.pasteAsFile).toBe(true);
    expect(hook.result.current.composer.addFiles).toBe(hook.result.current.files.addFiles);
    await hook.unmount();
  });

  test("New Chat keeps a long paste as text until its audience loads, and when loading it failed", () => {
    expect(newChatUploadScopeKnown(null)).toBe(false);
    // A failed read falls back to a guessed audience: never a shared file.
    expect(newChatUploadScopeKnown({ reason: "unavailable" })).toBe(false);
    expect(newChatUploadScopeKnown({ reason: "available" })).toBe(true);
    expect(newChatUploadScopeKnown({ reason: "not_activated" })).toBe(true);
    expect(newChatUploadScopeKnown({ reason: "managed_session_required" })).toBe(true);
  });
});

/** Run a callback inside act-flushed microtasks so state updates settle. */
async function flushing(run: () => Promise<void> | void): Promise<void> {
  await act(async () => {
    await run();
  });
}

function fakeAsset(overrides: Partial<FileAsset> = {}): FileAsset {
  return {
    id: crypto.randomUUID(),
    workspaceId: WORKSPACE_ID,
    status: "ready",
    filename: "asset.png",
    safeFilename: "asset.png",
    contentType: "image/png",
    sizeBytes: 1234,
    sha256: null,
    bucket: "b",
    objectKey: "k",
    createdAt: "2026-06-12T00:00:00.000Z",
    updatedAt: "2026-06-12T00:00:00.000Z",
    ...overrides,
  };
}

function imageFile(name = "shot.png"): File {
  return new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" });
}

function textFile(name = "notes.txt"): File {
  return new File([new Uint8Array([1, 2, 3])], name, { type: "text/plain" });
}

const NEW_CHAT_VALUE = {
  text: "",
  resources: [],
  tools: [],
  toolsProvided: false,
  model: "gpt-5.6-sol",
  reasoningEffort: "medium",
  latencyMode: "standard",
  options: {},
} as never;
const NEW_CHAT_RETRY = { delaysMs: [], reconnectIntervalMs: 20 };

function savedNewChatDraft(revision: number, options: Record<string, unknown>) {
  return {
    revision,
    text: "",
    resources: [],
    tools: [],
    toolsProvided: false,
    model: "gpt-5.6-sol",
    reasoningEffort: "medium",
    latencyMode: "standard",
    options,
    selectionHistory: { projects: [] },
    updatedAt: null,
  };
}

/**
 * New Chat's paste wiring (`sessions-index.tsx`): the workspace's default for
 * who can see a new chat has loaded as `defaultVisibility`; the saved draft
 * can change it, and pastes upload on their own only once it has been read.
 */
function useNewChat(
  client: ReturnType<typeof fakeClient>,
  defaultVisibility: "private" | "workspace",
) {
  const [visibility, setVisibility] = useState(defaultVisibility);
  const [value, setValue] = useState(NEW_CHAT_VALUE);
  const [settled, setSettled] = useState(false);
  const [status, setStatus] = useState<NewChatSavedDraftStatus>("loading");
  const ready = newChatPasteUploadsGate({ reason: "available" }, status);
  const files = useFileAttachments({
    client,
    workspaceId: WORKSPACE_ID,
    scope: visibility === "private" ? "personal" : "workspace",
    draftKey: "new-chat",
    pasteUploadsReady: ready,
  });
  const applyRemote = useCallback(
    (remote: { options: { visibility?: "private" | "workspace" | undefined } }) => {
      setVisibility((current) => newChatVisibilityFromDraft(remote.options.visibility, current));
      setSettled(true);
    },
    [],
  );
  const draft = useNewSessionDraft({
    client: client as never,
    workspaceId: WORKSPACE_ID,
    value,
    onApplyRemote: applyRemote,
    restoreReadyFiles: files.restoreReadyFiles,
    transientRetry: NEW_CHAT_RETRY,
  });
  const failed = draft.error !== null;
  useEffect(
    () =>
      setStatus((previous) =>
        newChatSavedDraftStatus(previous, { loading: draft.loading, read: settled, failed }),
      ),
    [draft.loading, settled, failed],
  );
  const type = useCallback(
    (text: string) => setValue((current) => ({ ...(current as object), text }) as never),
    [],
  );
  const chooseAudience = useCallback((next: "private" | "workspace") => {
    setVisibility(next);
    setSettled(true);
  }, []);
  return { files, ready, visibility, savedDraft: draft.draft, type, chooseAudience };
}

/** Leave a paste uploading on an earlier visit to New Chat, shared by default. */
async function parkNewChatPaste(client: ReturnType<typeof fakeClient>): Promise<void> {
  const parked = await renderHook(
    () => useFileAttachments({ client, workspaceId: WORKSPACE_ID, draftKey: "new-chat" }),
    undefined,
  );
  await flushing(() =>
    parked.result.current.addFiles([textFile("Pasted text.txt")], { pastedText: { lines: 31 } }),
  );
  await parked.unmount();
}

// Spy on the object-URL lifecycle. happy-dom may or may not provide these; we
// fully replace them so create/revoke calls are deterministically counted.
let created: string[] = [];
let revoked: string[] = [];
let originalCreate: typeof URL.createObjectURL | undefined;
let originalRevoke: typeof URL.revokeObjectURL | undefined;
let urlCounter = 0;

beforeEach(() => {
  created = [];
  revoked = [];
  urlCounter = 0;
  originalCreate = URL.createObjectURL;
  originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = ((_obj: unknown) => {
    const url = `blob:mock/${urlCounter++}`;
    created.push(url);
    return url;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((url: string) => {
    revoked.push(url);
  }) as typeof URL.revokeObjectURL;
});

afterEach(() => {
  if (originalCreate) {
    URL.createObjectURL = originalCreate;
  }
  if (originalRevoke) {
    URL.revokeObjectURL = originalRevoke;
  }
});

describe("useFileAttachments", () => {
  test("an image/* file mints exactly one object-URL preview", async () => {
    const client = fakeClient({ uploadFile: async () => fakeAsset() });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([imageFile()]));
    expect(created.length).toBe(1);
    expect(hook.result.current.attachments).toHaveLength(1);
    expect(hook.result.current.attachments[0]?.previewUrl).toBe(created[0]);
    await hook.unmount();
  });

  test("a non-image file mints NO object-URL (previewUrl undefined)", async () => {
    const client = fakeClient({ uploadFile: async () => fakeAsset({ contentType: "text/plain" }) });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([textFile()]));
    expect(created.length).toBe(0);
    expect(hook.result.current.attachments[0]?.previewUrl).toBeUndefined();
    await hook.unmount();
  });

  test("an app-shot uploads its capture with the screenshot and keeps it on the chip", async () => {
    const uploads: unknown[] = [];
    const client = fakeClient({
      uploadFile: async (_workspaceId: string, input: unknown) => {
        uploads.push(input);
        return fakeAsset({ filename: "Safari - Example Domain.png" });
      },
    });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    const capture = {
      app: "Safari",
      title: "Example Domain",
      capturedAt: "2026-10-20T09:15:00.000Z",
      platform: "macos" as const,
      text: "Example Domain",
    };

    await flushing(() =>
      hook.result.current.addAppShot?.(imageFile("Safari - Example Domain.png"), capture),
    );
    expect(uploads).toHaveLength(1);
    expect((uploads[0] as { appShot?: unknown }).appShot).toEqual(capture);
    expect(created).toHaveLength(1);
    const attachment = hook.result.current.attachments[0]!;
    expect(attachment.status).toBe("ready");
    expect(attachment.appShot).toEqual(capture);
    expect(attachment.previewUrl).toBe(created[0]);
    await hook.unmount();
  });

  test("a pasted text uploads its line count and keeps it on the chip and on restore", async () => {
    const uploads: unknown[] = [];
    const stored = fakeAsset({
      filename: "Pasted text.txt",
      contentType: "text/plain",
      pastedText: { lines: 31 },
    });
    const client = fakeClient({
      uploadFile: async (_workspaceId: string, input: unknown) => {
        uploads.push(input);
        return stored;
      },
    });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() =>
      hook.result.current.addFiles([textFile("Pasted text.txt")], { pastedText: { lines: 31 } }),
    );
    expect(uploads).toHaveLength(1);
    expect((uploads[0] as { pastedText?: unknown }).pastedText).toEqual({ lines: 31 });
    expect(hook.result.current.attachments[0]).toMatchObject({
      status: "ready",
      pastedText: { lines: 31 },
    });
    // The page holds the pasted text, so the composer can put it back in the box.
    const pastedId = hook.result.current.attachments[0]!.id;
    expect(hook.result.current.pastedTextFile?.(pastedId)?.name).toBe("Pasted text.txt");

    // A plain file carries no line count.
    await flushing(() => hook.result.current.addFiles([textFile()]));
    expect("pastedText" in (uploads[1] as object)).toBe(false);
    expect(hook.result.current.pastedTextFile?.(hook.result.current.attachments[1]!.id)).toBe(
      undefined,
    );

    await flushing(() => hook.result.current.clear());
    await flushing(() => hook.result.current.restoreReadyFiles([stored]));
    expect(hook.result.current.attachments[0]?.pastedText).toEqual({ lines: 31 });
    // A restored draft's chip has no text at hand.
    expect(hook.result.current.pastedTextFile?.(hook.result.current.attachments[0]!.id)).toBe(
      undefined,
    );
    expect(storedFileAttachment("sent", stored).pastedText).toEqual({ lines: 31 });
    await hook.unmount();
  });

  test("a pasted text still uploading when its chat closes comes back when the chat opens again", async () => {
    let uploads = 0;
    const client = fakeClient({
      uploadFile: () => {
        uploads += 1;
        return new Promise<FileAsset>(() => {});
      },
    });
    const open = async (draftKey: string) =>
      await renderHook(
        () => useFileAttachments({ client, workspaceId: WORKSPACE_ID, draftKey }),
        undefined,
      );
    const first = await open("chat-a");
    await flushing(() =>
      first.result.current.addFiles([textFile("Pasted text.txt")], { pastedText: { lines: 31 } }),
    );
    await flushing(() => first.result.current.addFiles([textFile("notes.txt")]));
    // The person opens another chat before the upload finishes.
    await first.unmount();
    const other = await open("chat-b");
    await flush();
    expect(other.result.current.attachments).toEqual([]);
    await other.unmount();
    // Back in the first chat: the paste is there again, uploading afresh.
    const again = await open("chat-a");
    await flush();
    expect(again.result.current.attachments).toHaveLength(1);
    expect(again.result.current.attachments[0]).toMatchObject({
      name: "Pasted text.txt",
      status: "uploading",
      pastedText: { lines: 31 },
    });
    expect(uploads).toBe(3);
    await again.unmount();
    // Still uploading when closed again, it comes back once, not twice.
    const later = await open("chat-a");
    await flush();
    expect(later.result.current.attachments).toHaveLength(1);
    await later.unmount();
    // Signing out forgets it, also when the chat closes after the sign-out.
    const open2 = await open("chat-a");
    await flush();
    expect(open2.result.current.attachments).toHaveLength(1);
    forgetSignedOutBrowserData();
    await open2.unmount();
    const nextPerson = await open("chat-a");
    await flush();
    expect(nextPerson.result.current.attachments).toEqual([]);
    await nextPerson.unmount();
  });

  test("a pasted text kept by one signed-in account never reaches another", async () => {
    const uploads = { first: 0, second: 0 };
    const firstAccount = fakeClient({
      uploadFile: () => {
        uploads.first += 1;
        return new Promise<FileAsset>(() => {});
      },
    });
    const secondAccount = fakeClient({
      uploadFile: () => {
        uploads.second += 1;
        return new Promise<FileAsset>(() => {});
      },
    });
    const open = async (client: typeof firstAccount) =>
      await renderHook(
        () => useFileAttachments({ client, workspaceId: WORKSPACE_ID, draftKey: "chat-a" }),
        undefined,
      );
    const first = await open(firstAccount);
    await flushing(() =>
      first.result.current.addFiles([textFile("Pasted text.txt")], { pastedText: { lines: 31 } }),
    );
    await first.unmount();
    // The person switches accounts in the same tab, without signing out, and
    // the other account opens the same shared chat.
    const second = await open(secondAccount);
    await flush();
    expect(second.result.current.attachments).toEqual([]);
    expect(uploads.second).toBe(0);
    await second.unmount();
    // Kept for the account that pasted it.
    const back = await open(firstAccount);
    await flush();
    expect(back.result.current.attachments).toHaveLength(1);
    expect(uploads.first).toBe(2);
    await back.unmount();
  });

  test("a pasted text uploading when the draft changes in place comes back with its draft", async () => {
    const client = fakeClient({ uploadFile: () => new Promise<FileAsset>(() => {}) });
    const hook = await renderHook(
      ({ draftKey }: { draftKey: string }) =>
        useFileAttachments({ client, workspaceId: WORKSPACE_ID, draftKey }),
      { draftKey: "chat-a" },
    );
    await flushing(() =>
      hook.result.current.addFiles([textFile("Pasted text.txt")], { pastedText: { lines: 31 } }),
    );
    await flushing(() => hook.result.current.addFiles([textFile("notes.txt")]));
    await hook.rerender({ draftKey: "chat-b" });
    await flush();
    // The paste goes with its draft; other files are the host's to clear.
    expect(hook.result.current.attachments.map((attachment) => attachment.name)).toEqual([
      "notes.txt",
    ]);
    await hook.rerender({ draftKey: "chat-a" });
    await flush();
    expect(hook.result.current.attachments.map((attachment) => attachment.name)).toEqual([
      "notes.txt",
      "Pasted text.txt",
    ]);
    expect(hook.result.current.attachments[1]).toMatchObject({
      status: "uploading",
      pastedText: { lines: 31 },
    });
    await hook.unmount();
  });

  test("New Chat gets back a paste left uploading when the person opened a chat", async () => {
    const client = fakeClient({ uploadFile: () => new Promise<FileAsset>(() => {}) });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <OpenGeniProvider client={client} workspaceId={WORKSPACE_ID}>
        {children}
      </OpenGeniProvider>
    );
    const newChat = async () =>
      await renderHook(() => useDraftAttachments(WORKSPACE_ID), undefined, { wrapper });
    const first = await newChat();
    await flushing(() =>
      first.result.current.addFiles([textFile("Pasted text.txt")], { pastedText: { lines: 31 } }),
    );
    await first.unmount();
    // An existing chat opens meanwhile; it doesn't get New Chat's paste.
    const chat = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID, draftKey: "chat-a" }),
      undefined,
    );
    await flush();
    expect(chat.result.current.attachments).toEqual([]);
    await chat.unmount();
    const again = await newChat();
    await flush();
    expect(again.result.current.attachments).toHaveLength(1);
    expect(again.result.current.attachments[0]).toMatchObject({ pastedText: { lines: 31 } });
    await again.unmount();
  });

  test("a private paste stays private when it comes back before the chat's visibility is known", async () => {
    const scopes: unknown[] = [];
    const client = fakeClient({
      uploadFile: (_workspaceId: string, input: { scope?: string }) => {
        scopes.push(input.scope);
        return new Promise<FileAsset>(() => {});
      },
    });
    type Props = { draftKey: string; scope: "workspace" | "personal" | undefined };
    const hook = await renderHook(
      ({ draftKey, scope }: Props) =>
        useFileAttachments({ client, workspaceId: WORKSPACE_ID, draftKey, scope }),
      { draftKey: "chat-a", scope: "personal" } as Props,
    );
    await flushing(() =>
      hook.result.current.addFiles([textFile("Pasted text.txt")], { pastedText: { lines: 31 } }),
    );
    // Another chat, then back to the private one while its visibility loads.
    await hook.rerender({ draftKey: "chat-b", scope: undefined });
    await flush();
    await hook.rerender({ draftKey: "chat-a", scope: undefined });
    await flush();
    expect(hook.result.current.attachments).toHaveLength(1);
    expect(scopes).toEqual(["personal", "personal"]);
    await hook.unmount();
  });

  test("a kept paste waits to upload again until the chat's audience is confirmed, then goes to the more private scope", async () => {
    const scopes: unknown[] = [];
    const client = fakeClient({
      uploadFile: (_workspaceId: string, input: { scope?: string }) => {
        scopes.push(input.scope);
        return new Promise<FileAsset>(() => {});
      },
    });
    type Props = {
      draftKey: string;
      scope: "workspace" | "personal" | undefined;
      ready: boolean;
    };
    const hook = await renderHook(
      ({ draftKey, scope, ready }: Props) =>
        useFileAttachments({
          client,
          workspaceId: WORKSPACE_ID,
          draftKey,
          scope,
          pasteUploadsReady: ready,
        }),
      { draftKey: "chat-a", scope: "workspace", ready: true } as Props,
    );
    await flushing(() =>
      hook.result.current.addFiles([textFile("Pasted text.txt")], { pastedText: { lines: 31 } }),
    );
    // Away, and back while the chat (made Only me meanwhile) is read again: the
    // stale shared scope must not upload, though the chip is back at once.
    await hook.rerender({ draftKey: "chat-b", scope: undefined, ready: false });
    await flush();
    await hook.rerender({ draftKey: "chat-a", scope: "workspace", ready: false });
    await flush();
    expect(hook.result.current.attachments).toHaveLength(1);
    expect(hook.result.current.attachments[0]).toMatchObject({
      status: "uploading",
      pastedText: { lines: 31 },
    });
    expect(scopes).toEqual(["workspace"]);
    // This visit's read confirms the chat is now Only me.
    await hook.rerender({ draftKey: "chat-a", scope: "personal", ready: true });
    await flush();
    expect(scopes).toEqual(["workspace", "personal"]);
    // Confirmed once: no second upload on later renders.
    await hook.rerender({ draftKey: "chat-a", scope: "personal", ready: true });
    await flush();
    expect(scopes).toEqual(["workspace", "personal"]);
    await hook.unmount();
  });

  test("a waiting kept paste removed before confirmation never uploads", async () => {
    let uploads = 0;
    const client = fakeClient({
      uploadFile: () => {
        uploads += 1;
        return new Promise<FileAsset>(() => {});
      },
    });
    type Props = { draftKey: string; ready: boolean };
    const hook = await renderHook(
      ({ draftKey, ready }: Props) =>
        useFileAttachments({
          client,
          workspaceId: WORKSPACE_ID,
          draftKey,
          pasteUploadsReady: ready,
        }),
      { draftKey: "chat-a", ready: true } as Props,
    );
    await flushing(() =>
      hook.result.current.addFiles([textFile("Pasted text.txt")], { pastedText: { lines: 31 } }),
    );
    await hook.rerender({ draftKey: "chat-b", ready: false });
    await flush();
    await hook.rerender({ draftKey: "chat-a", ready: false });
    await flush();
    const [chip] = hook.result.current.attachments;
    await flushing(() => hook.result.current.remove(chip!.id));
    await hook.rerender({ draftKey: "chat-a", ready: true });
    await flush();
    expect(uploads).toBe(1);
    expect(hook.result.current.attachments).toEqual([]);
    await hook.unmount();
  });

  test("a kept paste whose chat audience can't be confirmed fails without uploading, its text kept", async () => {
    let uploads = 0;
    const client = fakeClient({
      uploadFile: () => {
        uploads += 1;
        return new Promise<FileAsset>(() => {});
      },
    });
    type Props = { draftKey: string; ready: boolean | "unavailable" };
    const hook = await renderHook(
      ({ draftKey, ready }: Props) =>
        useFileAttachments({
          client,
          workspaceId: WORKSPACE_ID,
          draftKey,
          pasteUploadsReady: ready,
        }),
      { draftKey: "chat-a", ready: true } as Props,
    );
    await flushing(() =>
      hook.result.current.addFiles([textFile("Pasted text.txt")], { pastedText: { lines: 31 } }),
    );
    await flushing(() =>
      hook.result.current.addFiles([textFile("Second.txt")], { pastedText: { lines: 40 } }),
    );
    // Back while waiting, then reading the chat fails: the waiting paste fails.
    await hook.rerender({ draftKey: "chat-b", ready: false });
    await flush();
    await hook.rerender({ draftKey: "chat-a", ready: false });
    await flush();
    await hook.rerender({ draftKey: "chat-a", ready: "unavailable" });
    await flush();
    expect(uploads).toBe(2);
    expect(hook.result.current.attachments.map((attachment) => attachment.status)).toEqual([
      "failed",
      "failed",
    ]);
    // Away again and back while the read is already failing: failed at once.
    await hook.rerender({ draftKey: "chat-b", ready: false });
    await flush();
    await hook.rerender({ draftKey: "chat-a", ready: "unavailable" });
    await flush();
    expect(uploads).toBe(2);
    expect(hook.result.current.attachments.map((attachment) => attachment.status)).toEqual([
      "failed",
      "failed",
    ]);
    const [first] = hook.result.current.attachments;
    expect(first).toMatchObject({ errorCode: "audience_unconfirmed" });
    expect(hook.result.current.pastedTextFile?.(first!.id)).toBeInstanceOf(File);
    // Not retryable while unconfirmed: retry does nothing.
    await flushing(() => hook.result.current.retry(first!.id));
    expect(uploads).toBe(2);
    await hook.unmount();
  });

  test("pasteUploadsGate: confirmed, waiting, or unavailable after a failed read", () => {
    expect(pasteUploadsGate(true, true)).toBe(true);
    expect(pasteUploadsGate(false, false)).toBe(false);
    expect(pasteUploadsGate(false, true)).toBe("unavailable");
  });

  test("New Chat: a kept paste whose upload finishes at once survives the saved draft loading late", async () => {
    let resolveDraft!: (draft: unknown) => void;
    let uploads = 0;
    const client = fakeClient({
      // The earlier visit's upload never finishes; the resumed one at once.
      uploadFile: () =>
        ++uploads === 1
          ? new Promise<FileAsset>(() => {})
          : Promise.resolve(fakeAsset({ id: "pasted-asset", filename: "Pasted text.txt" })),
      getNewSessionDraft: () =>
        new Promise((resolve) => {
          resolveDraft = resolve;
        }),
    } as never);
    await parkNewChatPaste(client);
    const hook = await renderHook(() => useNewChat(client, "workspace").files, undefined);
    await flush();
    // Back as its chip, waiting: the saved draft hasn't loaded.
    expect(hook.result.current.attachments).toHaveLength(1);
    expect(hook.result.current.attachments[0]!.status).toBe("uploading");
    await flushing(() => resolveDraft({ ...savedNewChatDraft(3, {}), text: "Saved words" }));
    await flush();
    await flush();
    // The draft's files are restored first; then the paste uploads and stays.
    expect(hook.result.current.attachments.map((attachment) => attachment.status)).toEqual([
      "ready",
    ]);
    expect(hook.result.current.attachments[0]!.file?.id).toBe("pasted-asset");
    await hook.unmount();
  });

  test("New Chat: in an Only me workspace a first-time draft keeps Only me, so pastes upload privately", async () => {
    let resolveDraft!: (draft: unknown) => void;
    const scopes: unknown[] = [];
    const client = fakeClient({
      uploadFile: (_workspaceId: string, input: { scope?: string }) => {
        scopes.push(input.scope);
        return scopes.length === 1
          ? new Promise<FileAsset>(() => {})
          : Promise.resolve(fakeAsset({ filename: "Pasted text.txt" }));
      },
      getNewSessionDraft: () =>
        new Promise((resolve) => {
          resolveDraft = resolve;
        }),
    } as never);
    await parkNewChatPaste(client);
    const hook = await renderHook(() => useNewChat(client, "private"), undefined);
    await flush();
    expect(hook.result.current.ready).toBe(false);
    // Never saved: the draft says nothing about who can see the chat.
    await flushing(() => resolveDraft(savedNewChatDraft(0, {})));
    await flush();
    await flush();
    expect(hook.result.current.visibility).toBe("private");
    expect(hook.result.current.ready).toBe(true);
    await flushing(() =>
      hook.result.current.files.addFiles([textFile("Pasted text 2.txt")], {
        pastedText: { lines: 40 },
      }),
    );
    await flush();
    // The kept paste and the new one both upload as Only me.
    expect(scopes.slice(1)).toEqual(["personal", "personal"]);
    await hook.unmount();
  });

  test("New Chat: a failed first draft read keeps pastes off the shared default until the Only me draft is read", async () => {
    let reads = 0;
    const scopes: unknown[] = [];
    const client = fakeClient({
      uploadFile: (_workspaceId: string, input: { scope?: string }) => {
        scopes.push(input.scope);
        return scopes.length === 1
          ? new Promise<FileAsset>(() => {})
          : Promise.resolve(fakeAsset({ filename: "Pasted text.txt" }));
      },
      getNewSessionDraft: () =>
        ++reads === 1
          ? Promise.reject(new TypeError("Failed to fetch"))
          : Promise.resolve(savedNewChatDraft(4, { visibility: "private" })),
    } as never);
    await parkNewChatPaste(client);
    // The workspace shares new chats by default; the saved draft is Only me.
    const hook = await renderHook(() => useNewChat(client, "workspace"), undefined);
    await flush();
    await flush();
    // The read failed: the kept paste fails without uploading, its text kept,
    // and new long pastes stay text.
    expect(hook.result.current.ready).toBe("unavailable");
    expect(hook.result.current.files.attachments).toHaveLength(1);
    expect(hook.result.current.files.attachments[0]).toMatchObject({
      status: "failed",
      errorCode: "audience_unconfirmed",
    });
    expect(scopes).toHaveLength(1);
    // The background reconnect reads the Only me draft.
    await flushing(() => new Promise<void>((resolve) => setTimeout(resolve, 60)));
    await flush();
    expect(reads).toBeGreaterThan(1);
    expect(hook.result.current.visibility).toBe("private");
    expect(hook.result.current.ready).toBe(true);
    await flushing(() =>
      hook.result.current.files.addFiles([textFile("Pasted text 2.txt")], {
        pastedText: { lines: 40 },
      }),
    );
    await flush();
    expect(scopes.slice(1)).toEqual(["personal"]);
    await hook.unmount();
  });

  test("New Chat: a reconnect that keeps text typed offline doesn't settle the audience; the person's pick does", async () => {
    let reads = 0;
    const scopes: unknown[] = [];
    const client = fakeClient({
      uploadFile: (_workspaceId: string, input: { scope?: string }) => {
        scopes.push(input.scope);
        return Promise.resolve(fakeAsset({ filename: "Pasted text.txt" }));
      },
      getNewSessionDraft: () =>
        ++reads === 1
          ? Promise.reject(new TypeError("Failed to fetch"))
          : Promise.resolve({
              ...savedNewChatDraft(4, { visibility: "private" }),
              text: "Saved words",
            }),
      putNewSessionDraft: () => Promise.reject(new TypeError("Failed to fetch")),
    } as never);
    const hook = await renderHook(() => useNewChat(client, "workspace"), undefined);
    await flush();
    await flush();
    expect(hook.result.current.ready).toBe("unavailable");
    // Typed while the draft couldn't be read; the reconnect then keeps this
    // text and takes the Only me draft only as a base for saving.
    await flushing(() => hook.result.current.type("Typed offline"));
    await flushing(() => new Promise<void>((resolve) => setTimeout(resolve, 60)));
    await flush();
    expect(reads).toBeGreaterThan(1);
    expect(hook.result.current.savedDraft).not.toBeNull();
    expect(hook.result.current.visibility).toBe("workspace");
    expect(hook.result.current.ready).toBe("unavailable");
    expect(scopes).toEqual([]);
    // The person picks who can see the chat: pastes become files for that.
    await flushing(() => hook.result.current.chooseAudience("private"));
    await flush();
    expect(hook.result.current.ready).toBe(true);
    await flushing(() =>
      hook.result.current.files.addFiles([textFile("Pasted text.txt")], {
        pastedText: { lines: 40 },
      }),
    );
    await flush();
    expect(scopes).toEqual(["personal"]);
    await hook.unmount();
  });

  test("New Chat's saved draft: read stays read, a failed first read waits for a reconnect", () => {
    const loading = { loading: true, read: false, failed: false };
    expect(newChatSavedDraftStatus("loading", loading)).toBe("loading");
    expect(newChatSavedDraftStatus("loading", { loading: false, read: true, failed: false })).toBe(
      "read",
    );
    expect(newChatSavedDraftStatus("loading", { loading: false, read: false, failed: true })).toBe(
      "failed",
    );
    expect(newChatSavedDraftStatus("failed", { loading: false, read: true, failed: false })).toBe(
      "read",
    );
    // A sent chat uses the draft up, or a later save fails: still read.
    expect(newChatSavedDraftStatus("read", { loading: false, read: false, failed: true })).toBe(
      "read",
    );
    expect(newChatSavedDraftStatus("read", loading)).toBe("loading");
    expect(newChatPasteUploadsGate(null, "read")).toBe(false);
    expect(newChatPasteUploadsGate({ reason: "available" }, "loading")).toBe(false);
    expect(newChatPasteUploadsGate({ reason: "available" }, "failed")).toBe("unavailable");
    expect(newChatPasteUploadsGate({ reason: "unavailable" }, "read")).toBe("unavailable");
    expect(newChatPasteUploadsGate({ reason: "available" }, "read")).toBe(true);
    expect(newChatVisibilityFromDraft(undefined, "private")).toBe("private");
    expect(newChatVisibilityFromDraft("workspace", "private")).toBe("workspace");
  });

  test("New Chat: a paste waits for a chosen Only me project's list to load, then uploads Only me", async () => {
    let releaseChannels: () => void = () => {};
    let channelReads = 0;
    const scopes: unknown[] = [];
    const projectId = "cccccccc-cccc-4ccc-8ccc-000000000001";
    const client = fakeClient({
      uploadFile: (_workspaceId: string, input: { scope?: string }) => {
        scopes.push(input.scope);
        return scopes.length === 1
          ? new Promise<FileAsset>(() => {})
          : Promise.resolve(fakeAsset({ filename: "Pasted text.txt" }));
      },
      // An earlier read (another page) didn't have the project yet; New
      // Chat's own read is held.
      listChannels: () =>
        ++channelReads === 1
          ? Promise.resolve([])
          : new Promise((resolve) => {
              releaseChannels = () =>
                resolve([{ id: projectId, name: "Private notes", visibility: "private" }]);
            }),
    } as never);
    await parkNewChatPaste(client);
    // The list cache is warm, read moments ago (within the reuse window that
    // other pages share) and without the project.
    const earlier = await renderHook(
      () => useChannels({ client: client as never, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush();
    expect(earlier.result.current.listed).toBe(true);
    await earlier.unmount();
    // As New Chat wires it: a shared default, its saved draft read, an Only
    // me project chosen from the launch link, and the route's own project
    // rules (fresh read, deselect a deleted one, Only me).
    function useNewChatProject() {
      const [visibility, setVisibility] = useState<"private" | "workspace">("workspace");
      const [selected, setSelected] = useState<string | null>(projectId);
      const channels = useChannels({
        client: client as never,
        workspaceId: WORKSPACE_ID,
        freshRead: true,
      });
      useDeselectMissingProject({
        selectedProjectId: selected,
        listed: channels.listed,
        projects: channels.channels,
        deselectProject: () => setSelected(null),
      });
      const project = channels.channels.find((channel) => channel.id === selected);
      const onlyMe = project?.visibility === "private";
      useOnlyMeProjectAudience({
        projectOnlyMe: onlyMe,
        capabilitiesKnown: true,
        canCreatePrivate: true,
        visibility,
        setVisibility,
        deselectProject: () => setSelected(null),
      });
      const ready = newChatPasteUploadsGate(
        { reason: "available" },
        "read",
        newChatProjectAudience({
          projectChosen: selected !== null,
          found: project !== undefined,
          listed: channels.listed,
          failed: channels.error !== null,
          onlyMe,
          visibility,
        }),
      );
      const files = useFileAttachments({
        client,
        workspaceId: WORKSPACE_ID,
        scope: visibility === "private" ? "personal" : "workspace",
        draftKey: "new-chat",
        pasteUploadsReady: ready,
      });
      return { files, ready, selected };
    }
    const hook = await renderHook(() => useNewChatProject(), undefined);
    await flush();
    expect(channelReads).toBe(2);
    // Only the cached list is known, which doesn't have the project: it isn't
    // taken as deleted, so it stays chosen. The kept paste waits, nothing
    // uploads.
    expect(hook.result.current.selected).toBe(projectId);
    expect(hook.result.current.ready).toBe(false);
    expect(hook.result.current.files.attachments.map((file) => file.status)).toEqual(["uploading"]);
    expect(scopes).toHaveLength(1);
    // It loads, the project is Only me: the chat turns Only me and the paste
    // uploads that way.
    await flushing(() => releaseChannels());
    await flush();
    await flush();
    expect(hook.result.current.ready).toBe(true);
    expect(scopes.slice(1)).toEqual(["personal"]);
    expect(hook.result.current.files.attachments.map((file) => file.status)).toEqual(["ready"]);
    await hook.unmount();
  });

  test("New Chat: a saved shared draft restored after an Only me project has loaded stays Only me", async () => {
    let resolveDraft!: (draft: unknown) => void;
    const scopes: unknown[] = [];
    const projectId = "cccccccc-cccc-4ccc-8ccc-000000000002";
    const client = fakeClient({
      uploadFile: (_workspaceId: string, input: { scope?: string }) => {
        scopes.push(input.scope);
        return scopes.length === 1
          ? new Promise<FileAsset>(() => {})
          : Promise.resolve(fakeAsset({ filename: "Pasted text.txt" }));
      },
      listChannels: () =>
        Promise.resolve([{ id: projectId, name: "Private notes", visibility: "private" }]),
      getNewSessionDraft: () =>
        new Promise((resolve) => {
          resolveDraft = resolve;
        }),
    } as never);
    await parkNewChatPaste(client);
    // As New Chat wires it: the Only me project from the launch link loads
    // first, then the saved draft says Workspace.
    function useNewChatProjectDraft() {
      const [visibility, setVisibility] = useState<"private" | "workspace">("workspace");
      const [settled, setSettled] = useState(false);
      const [status, setStatus] = useState<NewChatSavedDraftStatus>("loading");
      const channels = useChannels({ client: client as never, workspaceId: WORKSPACE_ID });
      const project = channels.channels.find((channel) => channel.id === projectId);
      const onlyMe = project?.visibility === "private";
      // New Chat's own Only me project rule.
      useOnlyMeProjectAudience({
        projectOnlyMe: onlyMe,
        capabilitiesKnown: true,
        canCreatePrivate: true,
        visibility,
        setVisibility,
        deselectProject: () => {},
      });
      const ready = newChatPasteUploadsGate(
        { reason: "available" },
        status,
        newChatProjectAudience({
          projectChosen: true,
          found: project !== undefined,
          listed: channels.listed,
          failed: channels.error !== null,
          onlyMe,
          visibility,
        }),
      );
      const files = useFileAttachments({
        client,
        workspaceId: WORKSPACE_ID,
        scope: visibility === "private" ? "personal" : "workspace",
        draftKey: "new-chat",
        pasteUploadsReady: ready,
      });
      const applyRemote = useCallback(
        (remote: { options: { visibility?: "private" | "workspace" | undefined } }) => {
          setVisibility((current) =>
            newChatVisibilityFromDraft(remote.options.visibility, current),
          );
          setSettled(true);
        },
        [],
      );
      const draft = useNewSessionDraft({
        client: client as never,
        workspaceId: WORKSPACE_ID,
        value: NEW_CHAT_VALUE,
        onApplyRemote: applyRemote,
        restoreReadyFiles: files.restoreReadyFiles,
        transientRetry: NEW_CHAT_RETRY,
      });
      const failed = draft.error !== null;
      useEffect(
        () =>
          setStatus((previous) =>
            newChatSavedDraftStatus(previous, { loading: draft.loading, read: settled, failed }),
          ),
        [draft.loading, settled, failed],
      );
      return { files, ready, visibility };
    }
    const hook = await renderHook(() => useNewChatProjectDraft(), undefined);
    await flush();
    await flush();
    expect(hook.result.current.visibility).toBe("private");
    expect(hook.result.current.ready).toBe(false);
    await flushing(() => resolveDraft(savedNewChatDraft(5, { visibility: "workspace" })));
    await flush();
    await flush();
    // The project keeps the chat Only me, and the kept paste uploads that way.
    expect(hook.result.current.visibility).toBe("private");
    expect(hook.result.current.ready).toBe(true);
    expect(scopes.slice(1)).toEqual(["personal"]);
    expect(hook.result.current.files.attachments.map((file) => file.status)).toEqual(["ready"]);
    await hook.unmount();
  });

  test("New Chat's paste gate follows the chosen project", () => {
    const base = {
      projectChosen: true,
      found: true,
      listed: true,
      failed: false,
      onlyMe: false,
      visibility: "workspace" as const,
    };
    expect(newChatProjectAudience({ ...base, projectChosen: false, found: false })).toBe("settled");
    // Not read on this visit yet: a cached list doesn't count, found or not.
    expect(newChatProjectAudience({ ...base, found: false, listed: false })).toBe("waiting");
    expect(newChatProjectAudience({ ...base, listed: false })).toBe("waiting");
    expect(newChatProjectAudience({ ...base, listed: false, failed: true })).toBe("failed");
    // Read, and the project is gone: none applies.
    expect(newChatProjectAudience({ ...base, found: false })).toBe("settled");
    expect(newChatProjectAudience({ ...base, onlyMe: true })).toBe("waiting");
    expect(newChatProjectAudience({ ...base, onlyMe: true, visibility: "private" })).toBe(
      "settled",
    );
    expect(newChatProjectAudience(base)).toBe("settled");
    expect(newChatPasteUploadsGate({ reason: "available" }, "read", "settled", "waiting")).toBe(
      false,
    );
    expect(newChatPasteUploadsGate({ reason: "available" }, "read", "waiting", "failed")).toBe(
      "unavailable",
    );
  });

  test("remove(id) revokes the attachment's object-URL", async () => {
    const client = fakeClient({ uploadFile: async () => fakeAsset() });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([imageFile()]));
    const id = hook.result.current.attachments[0]!.id;
    const url = hook.result.current.attachments[0]!.previewUrl!;

    await flushing(() => hook.result.current.remove(id));
    expect(hook.result.current.attachments).toHaveLength(0);
    expect(revoked).toContain(url);
    await hook.unmount();
    expect(revoked.filter((candidate) => candidate === url)).toHaveLength(1);
  });

  test("clear() revokes every outstanding object-URL", async () => {
    const client = fakeClient({ uploadFile: async () => fakeAsset() });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([imageFile("a.png"), imageFile("b.png")]));
    expect(created.length).toBe(2);

    await flushing(() => hook.result.current.clear());
    expect(hook.result.current.attachments).toHaveLength(0);
    expect(revoked.sort()).toEqual(created.slice().sort());
    await hook.unmount();
    expect(
      created.every((url) => revoked.filter((candidate) => candidate === url).length === 1),
    ).toBe(true);
  });

  test("same-batch addFiles plus unmount revokes a preview before state commits", async () => {
    const client = fakeClient({ uploadFile: () => new Promise<FileAsset>(() => {}) });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    let result!: ReturnType<typeof useFileAttachments>;

    function Harness() {
      result = useFileAttachments({ client, workspaceId: WORKSPACE_ID });
      return null;
    }

    await act(async () => root.render(<Harness />));
    await act(async () => {
      result.addFiles([imageFile()]);
      root.unmount();
    });
    container.remove();

    expect(created).toHaveLength(1);
    expect(revoked).toEqual(created);
  });

  test("unmount revokes outstanding previews and ignores a late upload settlement", async () => {
    let resolveUpload!: (asset: FileAsset) => void;
    const client = fakeClient({
      uploadFile: () =>
        new Promise<FileAsset>((resolve) => {
          resolveUpload = resolve;
        }),
    });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([imageFile()]));
    const preview = hook.result.current.attachments[0]!.previewUrl!;
    await hook.unmount();
    expect(revoked).toContain(preview);

    await flushing(() => resolveUpload(fakeAsset()));
    expect(revoked.filter((url) => url === preview)).toHaveLength(1);
  });

  test("workspace changes clear attachments and fence the previous upload", async () => {
    let resolveUpload!: (asset: FileAsset) => void;
    const client = fakeClient({
      uploadFile: () =>
        new Promise<FileAsset>((resolve) => {
          resolveUpload = resolve;
        }),
    });
    const hook = await renderHook(
      ({ workspaceId }: { workspaceId: string }) => useFileAttachments({ client, workspaceId }),
      { workspaceId: WORKSPACE_ID },
    );

    await flushing(() => hook.result.current.addFiles([imageFile()]));
    const preview = hook.result.current.attachments[0]!.previewUrl!;
    await hook.rerender({ workspaceId: "workspace-next" });

    expect(hook.result.current.attachments).toEqual([]);
    expect(hook.result.current.readyResources).toEqual([]);
    expect(revoked).toContain(preview);

    await flushing(() =>
      resolveUpload(fakeAsset({ id: "old-workspace-file", workspaceId: WORKSPACE_ID })),
    );
    expect(hook.result.current.attachments).toEqual([]);
    expect(hook.result.current.readyResources).toEqual([]);
    await hook.unmount();
    expect(revoked.filter((url) => url === preview)).toHaveLength(1);
  });

  test("client changes clear attachments and fence the previous upload", async () => {
    let resolveUpload!: (asset: FileAsset) => void;
    const previousClient = fakeClient({
      uploadFile: () =>
        new Promise<FileAsset>((resolve) => {
          resolveUpload = resolve;
        }),
    });
    const nextClient = fakeClient({ uploadFile: async () => fakeAsset() });
    const hook = await renderHook(
      ({ client }: { client: typeof previousClient }) =>
        useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      { client: previousClient },
    );

    await flushing(() => hook.result.current.addFiles([imageFile()]));
    const preview = hook.result.current.attachments[0]!.previewUrl!;
    await hook.rerender({ client: nextClient });

    expect(hook.result.current.attachments).toEqual([]);
    expect(hook.result.current.readyResources).toEqual([]);
    expect(revoked).toContain(preview);

    await flushing(() => resolveUpload(fakeAsset({ id: "old-client-file" })));
    expect(hook.result.current.attachments).toEqual([]);
    expect(hook.result.current.readyResources).toEqual([]);
    await hook.unmount();
    expect(revoked.filter((url) => url === preview)).toHaveLength(1);
  });

  test("removeReadyFiles clears only the accepted snapshot and preserves later attachments", async () => {
    let upload = 0;
    const client = fakeClient({
      uploadFile: async () => {
        upload += 1;
        return fakeAsset({ id: upload === 1 ? "accepted-file" : "later-file" });
      },
    });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([imageFile("accepted.png")]));
    await flush();
    const acceptedIds = hook.result.current.readyResources.map((resource) => resource.fileId);
    const acceptedPreview = hook.result.current.attachments[0]!.previewUrl!;

    // This attachment was not part of the already-dispatched request and must
    // remain available for the next message after that request succeeds.
    await flushing(() => hook.result.current.addFiles([imageFile("later.png")]));
    await flush();
    const laterPreview = hook.result.current.attachments[1]!.previewUrl!;
    await flushing(() => hook.result.current.removeReadyFiles(acceptedIds));

    expect(hook.result.current.readyResources).toEqual([{ kind: "file", fileId: "later-file" }]);
    expect(hook.result.current.attachments.map((attachment) => attachment.name)).toEqual([
      "asset.png",
    ]);
    expect(revoked).toContain(acceptedPreview);
    expect(revoked).not.toContain(laterPreview);
    await hook.unmount();
  });

  test("send removal keeps an open preview URL alive until its lease releases", async () => {
    const asset = fakeAsset({ id: "sent-file" });
    const client = fakeClient({ uploadFile: async () => asset });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([imageFile("sent.png")]));
    await flush();
    const attachment = hook.result.current.attachments[0]!;
    const previewUrl = attachment.previewUrl!;
    const releasePreview = hook.result.current.retainPreview(attachment.id);

    expect(releasePreview).toBeFunction();
    await flushing(() => hook.result.current.removeReadyFiles([asset.id]));
    expect(hook.result.current.attachments).toEqual([]);
    expect(revoked).not.toContain(previewUrl);

    releasePreview?.();
    releasePreview?.();
    expect(revoked.filter((url) => url === previewUrl)).toHaveLength(1);
    await hook.unmount();
    expect(revoked.filter((url) => url === previewUrl)).toHaveLength(1);
  });

  test("explicit attachment removal keeps an open preview alive until close", async () => {
    const client = fakeClient({ uploadFile: async () => fakeAsset() });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([imageFile("removed.png")]));
    const attachment = hook.result.current.attachments[0]!;
    const previewUrl = attachment.previewUrl!;
    const releasePreview = hook.result.current.retainPreview(attachment.id);

    await flushing(() => hook.result.current.remove(attachment.id));
    expect(hook.result.current.attachments).toEqual([]);
    expect(revoked).not.toContain(previewUrl);

    releasePreview?.();
    expect(revoked.filter((url) => url === previewUrl)).toHaveLength(1);
    await hook.unmount();
  });

  test("clear and hook unmount defer retained preview cleanup until every holder releases", async () => {
    const client = fakeClient({ uploadFile: async () => fakeAsset() });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([imageFile("retained.png")]));
    const attachment = hook.result.current.attachments[0]!;
    const previewUrl = attachment.previewUrl!;
    const releaseFirst = hook.result.current.retainPreview(attachment.id);
    const releaseSecond = hook.result.current.retainPreview(attachment.id);

    await flushing(() => hook.result.current.clear());
    expect(hook.result.current.attachments).toEqual([]);
    expect(revoked).not.toContain(previewUrl);

    releaseFirst?.();
    expect(revoked).not.toContain(previewUrl);
    await hook.unmount();
    expect(revoked).not.toContain(previewUrl);

    releaseSecond?.();
    expect(revoked.filter((url) => url === previewUrl)).toHaveLength(1);
  });

  for (const operation of ["restoreReadyFiles", "removeReadyFiles"] as const) {
    test(`${operation} does not revoke a committed preview from an abandoned render`, async () => {
      const asset = fakeAsset({ id: `${operation}-ready` });
      const client = fakeClient({ uploadFile: async () => asset });
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      const suspended = new Promise<never>(() => {});
      const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
      globalThis.IS_REACT_ACT_ENVIRONMENT = false;
      let blockEmpty = false;
      let renderedRemoval = false;
      let unmounted = false;
      let result!: ReturnType<typeof useFileAttachments>;

      function Harness() {
        result = useFileAttachments({ client, workspaceId: WORKSPACE_ID });
        if (blockEmpty && result.attachments.length === 0) {
          renderedRemoval = true;
          throw suspended;
        }
        const previewUrl = result.attachments[0]?.previewUrl;
        return previewUrl ? <img alt="preview" src={previewUrl} /> : null;
      }

      try {
        flushSync(() => {
          root.render(
            <Suspense fallback={null}>
              <Harness />
            </Suspense>,
          );
        });
        flushSync(() => result.addFiles([imageFile()]));
        await new Promise((resolve) => setTimeout(resolve, 30));

        const previewUrl = result.attachments[0]!.previewUrl!;
        expect(result.readyResources).toEqual([{ kind: "file", fileId: asset.id }]);
        expect(container.querySelector("img")?.getAttribute("src")).toBe(previewUrl);

        blockEmpty = true;
        startTransition(() => {
          if (operation === "restoreReadyFiles") {
            result.restoreReadyFiles([]);
          } else {
            result.removeReadyFiles([asset.id]);
          }
        });
        await new Promise((resolve) => setTimeout(resolve, 30));

        expect(renderedRemoval).toBe(true);
        expect(container.querySelector("img")?.getAttribute("src")).toBe(previewUrl);
        expect(revoked).not.toContain(previewUrl);

        flushSync(() => root.unmount());
        unmounted = true;
        expect(revoked.filter((url) => url === previewUrl)).toHaveLength(1);
      } finally {
        if (!unmounted) flushSync(() => root.unmount());
        container.remove();
        globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
      }
    });
  }

  test("addFromPaste applies the default image/* filter — only the image is enqueued", async () => {
    const asset = fakeAsset();
    const client = fakeClient({ uploadFile: async () => asset });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    const clipboardData = {
      files: [imageFile("pasted.png"), textFile("pasted.txt")],
    } as unknown as DataTransfer;
    await flushing(() => hook.result.current.addFromPaste({ clipboardData }));
    expect(hook.result.current.attachments).toHaveLength(1);
    expect(hook.result.current.attachments[0]?.contentType).toBe("image/png");
    expect(hook.result.current.readyResources).toEqual([{ kind: "file", fileId: asset.id }]);
    await hook.unmount();
  });

  test("a custom pasteFilter governs instead of the image/* default", async () => {
    const client = fakeClient({ uploadFile: async () => fakeAsset({ contentType: "text/plain" }) });
    const hook = await renderHook(
      () =>
        useFileAttachments({
          client,
          workspaceId: WORKSPACE_ID,
          pasteFilter: (f) => f.type === "text/plain",
        }),
      undefined,
    );

    const clipboardData = {
      files: [imageFile("pasted.png"), textFile("pasted.txt")],
    } as unknown as DataTransfer;
    await flushing(() => hook.result.current.addFromPaste({ clipboardData }));
    expect(hook.result.current.attachments).toHaveLength(1);
    expect(hook.result.current.attachments[0]?.contentType).toBe("text/plain");
    await hook.unmount();
  });

  test("a ready upload flips status->ready and projects into readyResources", async () => {
    const asset = fakeAsset({ filename: "uploaded.png", sizeBytes: 9999 });
    const client = fakeClient({ uploadFile: async () => asset });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([imageFile()]));
    // Let the upload promise settle.
    await flush();
    const attachment = hook.result.current.attachments[0]!;
    expect(attachment.status).toBe("ready");
    expect(attachment.name).toBe("uploaded.png");
    expect(attachment.sizeBytes).toBe(9999);
    expect(hook.result.current.readyResources).toEqual([{ kind: "file", fileId: asset.id }]);
    expect(hook.result.current.uploading).toBe(false);
    expect(hook.result.current.hasUnresolved).toBe(false);
    await hook.unmount();
  });

  test("drops retry source bytes once an upload finalizes", async () => {
    let calls = 0;
    const client = fakeClient({
      uploadFile: async () => {
        calls += 1;
        return fakeAsset();
      },
    });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([imageFile()]));
    await flush();
    await flushing(() => hook.result.current.retry(hook.result.current.attachments[0]!.id));
    await flush();
    expect(calls).toBe(1);
    await hook.unmount();
  });

  test("restores only same-workspace ready assets without previews or duplicate ids", async () => {
    let resolveUpload!: (asset: FileAsset) => void;
    const client = {
      uploadFile: () =>
        new Promise<FileAsset>((resolve) => {
          resolveUpload = resolve;
        }),
    };
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flushing(() => hook.result.current.addFiles([imageFile("still-uploading.png")]));
    const ready = fakeAsset({ id: "restored-ready", filename: "restored.png" });

    await flushing(() =>
      hook.result.current.restoreReadyFiles([
        ready,
        { ...ready },
        fakeAsset({ id: "not-ready", status: "failed" }),
        fakeAsset({ id: "foreign", workspaceId: "other-workspace" }),
      ]),
    );

    expect(hook.result.current.attachments).toHaveLength(2);
    expect(hook.result.current.attachments[0]).toMatchObject({
      name: "still-uploading.png",
      status: "uploading",
    });
    expect(hook.result.current.attachments[1]).toEqual({
      id: "restored:restored-ready",
      name: "restored.png",
      contentType: ready.contentType,
      sizeBytes: ready.sizeBytes,
      status: "ready",
      file: ready,
      restored: true,
    });
    expect(hook.result.current.attachments[1]?.previewUrl).toBeUndefined();
    expect(hook.result.current.uploading).toBe(true);
    expect(hook.result.current.readyResources).toEqual([
      { kind: "file", fileId: "restored-ready" },
    ]);
    expect(hook.result.current.loadPreview).toBeUndefined();

    await flushing(() => resolveUpload(fakeAsset({ id: "local-ready" })));
    await hook.unmount();
  });

  test("loads a restored image preview only after the user requests it", async () => {
    const ready = fakeAsset({
      id: "33333333-3333-4333-8333-333333333333",
      filename: "restored-preview.png",
    });
    const requested: Array<{
      workspaceId: string;
      fileId: string;
    }> = [];
    const client = fakeClient({
      uploadFile: async () => ready,
      createFileDownloadUrl: async (workspaceId, fileId) => {
        requested.push({ workspaceId, fileId });
        return { url: "https://files.example/restored-preview", expiresAt: "2026-09-05T01:00:00Z" };
      },
    });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.restoreReadyFiles([ready]));
    const restored = hook.result.current.attachments[0]!;
    expect(restored.previewUrl).toBeUndefined();
    expect(created).toEqual([]);
    expect(requested).toEqual([]);

    const controller = new AbortController();
    const url = await hook.result.current.loadPreview?.(restored.id, controller.signal);
    expect(url).toBe("https://files.example/restored-preview");
    expect(requested).toEqual([{ workspaceId: WORKSPACE_ID, fileId: ready.id }]);
    expect(created).toEqual([]);
    await hook.unmount();
  });

  test("marks restored files as restored and looks up a file's content type on request", async () => {
    const ready = fakeAsset({
      id: "44444444-4444-4444-8444-444444444444",
      filename: "restored.png",
    });
    const looked: Array<{ workspaceId: string; fileId: string }> = [];
    const client = fakeClient({
      uploadFile: async () => ready,
      getFile: async (workspaceId, fileId) => {
        looked.push({ workspaceId, fileId });
        return fakeAsset({ id: fileId, contentType: "application/pdf" });
      },
    });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flushing(() => hook.result.current.restoreReadyFiles([ready]));
    expect(hook.result.current.attachments[0]?.restored).toBe(true);
    await flushing(() => hook.result.current.addFiles([imageFile("new.png")]));
    expect(hook.result.current.attachments[1]?.restored).toBeUndefined();
    expect(await hook.result.current.loadFileContentType?.("file-doc")).toBe("application/pdf");
    expect(looked).toEqual([{ workspaceId: WORKSPACE_ID, fileId: "file-doc" }]);
    await hook.unmount();
  });

  test("rejects a signed preview minted by a previous client scope", async () => {
    const ready = fakeAsset({
      id: "33333333-3333-4333-8333-333333333333",
      filename: "restored-preview.png",
    });
    let resolvePreviousPreview!: (value: { url: string; expiresAt: string }) => void;
    const previousClient = fakeClient({
      uploadFile: async () => ready,
      createFileDownloadUrl: () =>
        new Promise((resolve) => {
          resolvePreviousPreview = resolve;
        }),
    });
    const nextClient = fakeClient({
      uploadFile: async () => ready,
      createFileDownloadUrl: async () => ({
        url: "https://files.example/next-client-preview",
        expiresAt: "2026-09-05T01:00:00Z",
      }),
    });
    const hook = await renderHook(
      ({ client }: { client: typeof previousClient }) =>
        useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      { client: previousClient },
    );

    await flushing(() => hook.result.current.restoreReadyFiles([ready]));
    const previousPreview = hook.result.current.loadPreview?.(
      hook.result.current.attachments[0]!.id,
    );

    await hook.rerender({ client: nextClient });
    await flushing(() => hook.result.current.restoreReadyFiles([ready]));
    resolvePreviousPreview({
      url: "https://files.example/previous-client-preview",
      expiresAt: "2026-09-05T01:00:00Z",
    });

    expect(await previousPreview).toBeUndefined();
    expect(await hook.result.current.loadPreview?.(hook.result.current.attachments[0]!.id)).toBe(
      "https://files.example/next-client-preview",
    );
    await hook.unmount();
  });

  test("a later server restoration replaces the ready set but preserves unresolved uploads", async () => {
    let resolveUpload!: (asset: FileAsset) => void;
    const client = fakeClient({
      uploadFile: () =>
        new Promise<FileAsset>((resolve) => {
          resolveUpload = resolve;
        }),
    });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flushing(() => hook.result.current.addFiles([imageFile("pending.png")]));
    const first = fakeAsset({ id: "first-ready", filename: "first.txt" });
    const second = fakeAsset({ id: "second-ready", filename: "second.txt" });
    await flushing(() => hook.result.current.restoreReadyFiles([first]));
    await flushing(() => hook.result.current.restoreReadyFiles([second]));
    expect(hook.result.current.attachments.map((attachment) => attachment.status)).toEqual([
      "uploading",
      "ready",
    ]);
    expect(hook.result.current.readyResources).toEqual([{ kind: "file", fileId: "second-ready" }]);

    await flushing(() => hook.result.current.restoreReadyFiles([]));
    expect(hook.result.current.attachments).toHaveLength(1);
    expect(hook.result.current.attachments[0]?.status).toBe("uploading");
    await flushing(() => resolveUpload(fakeAsset({ id: "local-ready" })));
    await hook.unmount();
  });

  test("a rejected upload flips status->failed, sets error, and is excluded from readyResources", async () => {
    const client = fakeClient({
      uploadFile: async () => {
        throw new Error("blob storage exploded");
      },
    });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([imageFile()]));
    await flush();
    const attachment = hook.result.current.attachments[0]!;
    expect(attachment.status).toBe("failed");
    expect(attachment.error).toBe("The request could not be completed.");
    expect((attachment.errorCause as Error).message).toBe("blob storage exploded");
    expect(hook.result.current.readyResources).toEqual([]);
    expect(hook.result.current.uploading).toBe(false);
    expect(hook.result.current.hasUnresolved).toBe(true);

    await flushing(() => hook.result.current.remove(attachment.id));
    expect(hook.result.current.attachments).toEqual([]);
    expect(hook.result.current.hasUnresolved).toBe(false);
    await hook.unmount();
  });

  test("classifies a typed secure-context upload failure for the attachment card", async () => {
    const failure = new OpenGeniSecureContextRequiredError("insecure_context");
    const client = fakeClient({
      uploadFile: async () => {
        throw failure;
      },
    });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([imageFile("dragged.png")]));
    await flush();

    expect(hook.result.current.attachments[0]).toMatchObject({
      name: "dragged.png",
      status: "failed",
      errorCode: "secure_context_required",
      error: formatErrorMessage(failure),
      errorCause: failure,
    });
    expect(hook.result.current.hasUnresolved).toBe(true);
    await hook.unmount();
  });

  test("tracks the failed attachment when insecure HTTP withholds crypto.randomUUID", async () => {
    const randomUuidDescriptor = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID");
    Object.defineProperty(globalThis.crypto, "randomUUID", {
      configurable: true,
      value: undefined,
    });
    const failure = new OpenGeniSecureContextRequiredError("insecure_context");
    let uploads = 0;
    const client = fakeClient({
      uploadFile: async () => {
        uploads += 1;
        throw failure;
      },
    });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    try {
      await flushing(() => hook.result.current.addFiles([imageFile("http.png")]));
      await flush();

      expect(uploads).toBe(1);
      expect(hook.result.current.attachments).toHaveLength(1);
      expect(hook.result.current.attachments[0]).toMatchObject({
        name: "http.png",
        status: "failed",
        errorCode: "secure_context_required",
        error: formatErrorMessage(failure),
        errorCause: failure,
      });
      expect(hook.result.current.hasUnresolved).toBe(true);
    } finally {
      await hook.unmount();
      if (randomUuidDescriptor) {
        Object.defineProperty(globalThis.crypto, "randomUUID", randomUuidDescriptor);
      } else {
        Reflect.deleteProperty(globalThis.crypto, "randomUUID");
      }
    }
  });

  test("classifies the stable secure-context code from a structurally compatible client", async () => {
    const failure = Object.assign(new Error("Use HTTPS"), {
      code: "secure_context_required" as const,
      retryable: false,
    });
    const client = fakeClient({
      uploadFile: async () => {
        throw failure;
      },
    });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([imageFile("embedded.png")]));
    await flush();

    expect(hook.result.current.attachments[0]).toMatchObject({
      name: "embedded.png",
      status: "failed",
      errorCode: "secure_context_required",
      error: "Attachments require secure browser cryptography. Use a supported browser over HTTPS.",
      errorCause: failure,
    });
    await hook.unmount();
  });

  test("retry(id) re-uploads a failed attachment in place -> ready, clearing its error", async () => {
    let calls = 0;
    let resolveRetry!: (value: FileAsset) => void;
    const retryResult = new Promise<FileAsset>((resolve) => {
      resolveRetry = resolve;
    });
    const asset = fakeAsset({ id: "recovered", filename: "recovered.png" });
    const client = fakeClient({
      uploadFile: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("transient network error");
        }
        return await retryResult;
      },
    });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([imageFile()]));
    await flush();
    const id = hook.result.current.attachments[0]!.id;
    expect(hook.result.current.attachments[0]!.status).toBe("failed");
    expect(hook.result.current.attachments[0]!.error).toBe("The request could not be completed.");

    await flushing(() => hook.result.current.retry(id));
    expect(hook.result.current.attachments[0]!.status).toBe("uploading");
    expect(hook.result.current.uploading).toBe(true);
    expect(hook.result.current.hasUnresolved).toBe(true);

    await flushing(() => resolveRetry(asset));
    await flush();
    const attachment = hook.result.current.attachments[0]!;
    expect(attachment.status).toBe("ready");
    expect(attachment.error).toBeUndefined();
    expect(attachment.errorCause).toBeUndefined();
    expect(hook.result.current.readyResources).toEqual([{ kind: "file", fileId: asset.id }]);
    expect(hook.result.current.hasUnresolved).toBe(false);
    expect(calls).toBe(2);
    await hook.unmount();
  });

  test("retry(id) is a no-op for an unknown / already-removed id", async () => {
    const client = fakeClient({ uploadFile: async () => fakeAsset() });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.retry("nope"));
    await flush();
    expect(hook.result.current.attachments).toHaveLength(0);
    await hook.unmount();
  });

  test("uploading is true while an upload is pending and flips false once it resolves", async () => {
    let resolveUpload!: (asset: FileAsset) => void;
    const pending = new Promise<FileAsset>((resolve) => {
      resolveUpload = resolve;
    });
    const client = fakeClient({ uploadFile: () => pending });
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    await flushing(() => hook.result.current.addFiles([imageFile()]));
    expect(hook.result.current.uploading).toBe(true);
    expect(hook.result.current.hasUnresolved).toBe(true);

    await flushing(() => resolveUpload(fakeAsset()));
    expect(hook.result.current.uploading).toBe(false);
    expect(hook.result.current.hasUnresolved).toBe(false);
    await hook.unmount();
  });
});

describe("an empty file", () => {
  test("is never uploaded, says why, and offers Remove but no Retry", async () => {
    const uploads: string[] = [];
    const client = fakeClient({
      uploadFile: async (_workspaceId: string, input: { filename: string }) => {
        uploads.push(input.filename);
        return fakeAsset({ filename: input.filename });
      },
    } as never);
    const hook = await renderHook(
      () => useFileAttachments({ client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flushing(() =>
      hook.result.current.addFiles([new File([], "empty.csv", { type: "text/csv" }), textFile()]),
    );
    await flush();
    const [empty, notes] = hook.result.current.attachments;
    expect(uploads).toEqual(["notes.txt"]);
    expect(notes!.status).toBe("ready");
    expect(empty).toMatchObject({
      name: "empty.csv",
      status: "failed",
      errorCode: "empty_file",
      error: "File is empty",
    });

    const chips = await renderComponent(
      <AttachmentChips
        attachments={hook.result.current.attachments}
        onRemove={hook.result.current.remove}
        onRetry={hook.result.current.retry}
        onLoadPreview={hook.result.current.loadPreview}
        messages={defaultChatComposerMessages(createOpenGeniText())}
      />,
    );
    const labels = [...chips.container.querySelectorAll("button")].map(
      (button) => button.getAttribute("aria-label") ?? button.textContent ?? "",
    );
    expect(chips.container.textContent).toContain("File is empty");
    expect(labels.some((label) => /retry/i.test(label))).toBe(false);
    expect(labels.some((label) => /remove/i.test(label) && label.includes("empty.csv"))).toBe(true);
    await chips.unmount();
    await hook.unmount();
  });
});
