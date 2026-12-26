import type { ChatClient } from "@opengeni/sdk";
import type { AppShotCapture, FileAsset, FileResourceRef } from "@opengeni/sdk";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  useEmbeddedFileAttachments,
  type EmbeddedFileAttachmentClientOverride,
} from "../session-context";
import { useErrorMessage } from "../lib/error-message";
import { useOpenGeniText } from "../messages/runtime";
import { readStoredFilePreviewUrl } from "../stored-file-preview";
import { keepPastes, pastesToken, takePastes } from "./pastes-left-uploading";

export type UseFileAttachmentsOptions = EmbeddedFileAttachmentClientOverride<ChatClient> & {
  /**
   * Only files matching this predicate are accepted by {@link
   * UseFileAttachmentsResult.addFromPaste} (the clipboard path). Defaults to
   * `image/*` — the console's historical paste filter. {@link
   * UseFileAttachmentsResult.addFiles} (the explicit picker / drop path)
   * bypasses it.
   */
  /** Retain original uploads in the chat owner’s personal scope when private. */
  scope?: "workspace" | "personal" | undefined;
  pasteFilter?: ((file: File) => boolean) | undefined;
  /**
   * The draft these attachments belong to, such as the chat's id. A pasted
   * text still uploading when this closes or the key changes (the person opens
   * another chat) is kept on the page and comes back as its chip when the same
   * key opens again with the same client, so the paste is never lost the way
   * typed text never is.
   */
  draftKey?: string | undefined;
  /**
   * `false` while who can see the draft's chat is not yet confirmed. A kept
   * paste that comes back meanwhile shows as its chip but waits to upload,
   * then uploads to the more private of its earlier and the confirmed scope.
   * `"unavailable"` when that can't be confirmed on this visit (reading it
   * failed): such a paste fails without uploading, so the composer puts its
   * text back in the box. Defaults to `true`.
   */
  pasteUploadsReady?: boolean | "unavailable" | undefined;
};

type UploadScope = "workspace" | "personal" | undefined;

/** The more private of two upload scopes; "personal" wins. */
function morePrivate(first: UploadScope, second: UploadScope): UploadScope {
  return first === "personal" || second === "personal" ? "personal" : (first ?? second);
}

export type FileAttachment = {
  id: string;
  name: string;
  contentType: string;
  sizeBytes: number;
  status: "uploading" | "ready" | "failed";
  /** The SDK `FileAsset` once the upload finishes. */
  file?: FileAsset | undefined;
  /** Object-URL for an inline preview; minted for `image/*` files only. */
  previewUrl?: string | undefined;
  /**
   * Stable failure code for UI behavior that must not parse error copy. They
   * all mark failures that Retry can't fix: `audience_unconfirmed` is a kept
   * paste whose chat audience couldn't be confirmed, `empty_file` a file with
   * nothing in it, which is never uploaded.
   */
  errorCode?: "secure_context_required" | "audience_unconfirmed" | "empty_file" | undefined;
  error?: string | undefined;
  /** Original diagnostic failure; presentation copy is kept separately in `error`. */
  errorCause?: unknown;
  /**
   * An app-shot: a screenshot of another app's window with the window it
   * shows and the text it exposed, sent to the agent with the image.
   */
  appShot?: AppShotCapture | undefined;
  /**
   * Long text the person pasted, kept as a file so the message stays readable.
   * The chip reads "Pasted text" with its line count.
   */
  pastedText?: { lines: number } | undefined;
  /**
   * Brought back with a saved draft (`restoreReadyFiles`) rather than added
   * by the person just now.
   */
  restored?: true | undefined;
};

export type UseFileAttachmentsResult = {
  attachments: FileAttachment[];
  /**
   * `FileResourceRef[]` for every attachment that finished uploading — feed
   * straight into `useComposer`'s `sendExtras.resources`.
   */
  readyResources: FileResourceRef[];
  /** True while any attachment is still uploading (drives progress UI). */
  uploading: boolean;
  /**
   * True while any attachment still needs an explicit outcome: wait for an
   * upload, retry a failure, or remove it. This is the loss-prevention send
   * gate; failed cards must never be silently omitted from a message.
   */
  hasUnresolved: boolean;
  /** Explicit picker / drop path — uploads every file, no filter. */
  addFiles: (files: Iterable<File>, options?: { pastedText?: { lines: number } }) => void;
  /**
   * Attach a window screenshot as an app-shot: the image plus the window it
   * shows and the text it exposed, stored with the file. Optional so custom
   * attachment stores written before app-shots keep satisfying this type.
   */
  addAppShot?: ((image: File, appShot: AppShotCapture) => void) | undefined;
  /** Clipboard path — applies `pasteFilter` (default `image/*`) then uploads. */
  addFromPaste: (event: { clipboardData: DataTransfer | null }) => void;
  /** Restore already-ready server assets without recreating browser-local bytes. */
  restoreReadyFiles: (files: Iterable<FileAsset>) => void;
  /**
   * Resolve a ready image's short-lived server preview URL on demand: how a
   * restored draft, another device or a broken local preview still shows the
   * picture. Optional for upload-only embedded clients; local object-URL
   * previews remain usable without it.
   */
  loadPreview?:
    | ((
        id: string,
        signal?: AbortSignal,
        /** `refresh` signs a new link, because the last one stopped loading. */
        options?: { refresh: boolean },
      ) => Promise<string | undefined>)
    | undefined;
  /**
   * Look up a workspace file's content type by its file id, for files a
   * restored draft names without their metadata. Optional: present when the
   * client can read file metadata.
   */
  loadFileContentType?:
    | ((fileId: string, signal?: AbortSignal) => Promise<string | undefined>)
    | undefined;
  /**
   * Re-run the upload for a `failed` attachment, in place (same id, same
   * source file). No-op for an id that isn't a known failed upload.
   */
  retry: (id: string) => void;
  /**
   * Keep an attachment's object-URL alive for a consumer that outlives its
   * queue entry (for example, an open route-level lightbox). The returned
   * release is idempotent; pending revocation finishes after the last holder
   * releases. Returns `undefined` when the attachment has no local preview.
   */
  retainPreview: (id: string) => (() => void) | undefined;
  /** Remove one attachment; revokes its object-URL after retained users finish. */
  remove: (id: string) => void;
  /**
   * The text of an attachment made from a long paste, while this page still
   * holds it, so the composer can put it back in the message as text.
   */
  pastedTextFile?: ((id: string) => File | undefined) | undefined;
  /**
   * `true` lets the composer make a new long paste a file. A file uploads
   * before Send, so a host sets it only once it knows who will see the chat
   * (`usePasteChips` does this); otherwise the paste stays text in the box.
   * Chips already made can still be put back as text through `pastedTextFile`.
   */
  pasteAsFile?: boolean | undefined;
  /**
   * Remove only finalized files whose durable ids were accepted by a send.
   * Attachments added while that request was in flight remain queued for the
   * next message.
   */
  removeReadyFiles: (fileIds: Iterable<string>) => void;
  /** Remove all attachments and revoke every unretained object-URL. */
  clear: () => void;
};

const isImage = (file: File): boolean => file.type.startsWith("image/");

/**
 * Where an attachment for this chat is stored: Only me (`personal`) in a private
 * chat or one with personal memory, otherwise the workspace. `undefined` while
 * the chat is unknown, so the server (or a session proxy's `chats` setting)
 * decides instead of the browser guessing.
 */
export function uploadScopeForSession(
  session:
    | {
        tenancy?: { visibility?: string | undefined } | null | undefined;
        memoryScope?: string | null | undefined;
      }
    | null
    | undefined,
): "workspace" | "personal" | undefined {
  if (!session) return undefined;
  return session.tenancy?.visibility === "private" || session.memoryScope === "user"
    ? "personal"
    : "workspace";
}

let fallbackAttachmentId = 0;

/**
 * `files` for a composer, where a long paste becomes a file only when
 * `pasteChips` is true (who can see the chat is known). Otherwise the paste
 * goes into the box as text, as it always did. A chip already made can still
 * be put back as text either way, so a failed one is never stuck.
 */
export function usePasteChips(
  files: UseFileAttachmentsResult,
  pasteChips: boolean,
): UseFileAttachmentsResult {
  return useMemo(() => ({ ...files, pasteAsFile: pasteChips }), [files, pasteChips]);
}

/**
 * Whether New Chat knows who will see the chat, so a long paste may become a
 * file before Send. Not while the workspace's default is loading, and not when
 * reading it failed: the fallback audience is a guess, and an Only me default
 * must never get a shared file. The paste then stays text in the box.
 */
export function newChatUploadScopeKnown(capabilities: { reason: string } | null): boolean {
  return capabilities !== null && capabilities.reason !== "unavailable";
}

/**
 * `useFileAttachments`' `pasteUploadsReady` from whether who can see the chat
 * is confirmed and whether reading it failed on this visit.
 */
export function pasteUploadsGate(confirmed: boolean, readFailed: boolean): boolean | "unavailable" {
  if (confirmed) return true;
  return readFailed ? "unavailable" : false;
}

/** What New Chat knows about its saved draft on this visit. */
export type NewChatSavedDraftStatus = "loading" | "read" | "failed";

/**
 * Whether New Chat's saved draft has been read on this visit, so who can see
 * the chat is settled: the draft was shown in the form, or the person picked
 * the audience themselves. Once read it stays read: a later save error, or a
 * sent chat using the draft up, doesn't change that. A first read that failed
 * stays "failed" until a reconnect shows the draft or the person picks.
 */
export function newChatSavedDraftStatus(
  previous: NewChatSavedDraftStatus,
  current: { loading: boolean; read: boolean; failed: boolean },
): NewChatSavedDraftStatus {
  if (current.loading) return "loading";
  if (current.read || previous === "read") return "read";
  return current.failed ? "failed" : previous;
}

/**
 * Whether the agent chosen for a new chat leaves its audience settled. An
 * Only me agent makes the chat Only me once it has loaded, so until then, and
 * until the form shows Only me, a paste waits. If the agent can't be used,
 * a waiting paste goes back to text.
 */
export function newChatAgentAudience(agent: {
  agentChosen: boolean;
  loading: boolean;
  failed: boolean;
  onlyMe: boolean;
  visibility: "private" | "workspace";
}): "settled" | "waiting" | "failed" {
  if (!agent.agentChosen) return "settled";
  if (agent.loading) return "waiting";
  if (agent.failed) return "failed";
  return agent.onlyMe && agent.visibility !== "private" ? "waiting" : "settled";
}

/**
 * Whether the project chosen for a new chat leaves its audience settled. An
 * Only me project makes the chat Only me, known only from a read of the
 * project list on this visit (a list cached from earlier may be out of date).
 * Until then, and until the form shows Only me, a paste waits. If that read
 * fails, a waiting paste goes back to text.
 */
export function newChatProjectAudience(project: {
  projectChosen: boolean;
  /** Whether the project list read on this visit holds the chosen project. */
  found: boolean;
  /** Whether the project list has been read on this visit. */
  listed: boolean;
  failed: boolean;
  onlyMe: boolean;
  visibility: "private" | "workspace";
}): "settled" | "waiting" | "failed" {
  if (!project.projectChosen) return "settled";
  if (!project.listed) return project.failed ? "failed" : "waiting";
  // Read, and the project isn't there (it was deleted): none applies.
  if (!project.found) return "settled";
  return project.onlyMe && project.visibility !== "private" ? "waiting" : "settled";
}

/**
 * New Chat's `pasteUploadsReady`. Who can see a new chat is settled once the
 * workspace's default (Only me or shared) has loaded and the saved draft,
 * which can change it, has been read, and once a chosen agent has loaded and
 * applied its audience. If any of these failed, a paste waiting to upload
 * goes back to text instead of uploading to a guessed audience.
 */
export function newChatPasteUploadsGate(
  capabilities: { reason: string } | null,
  savedDraft: NewChatSavedDraftStatus,
  ...chosen: ("settled" | "waiting" | "failed")[]
): boolean | "unavailable" {
  return pasteUploadsGate(
    newChatUploadScopeKnown(capabilities) &&
      savedDraft === "read" &&
      chosen.every((audience) => audience === "settled"),
    capabilities?.reason === "unavailable" || savedDraft === "failed" || chosen.includes("failed"),
  );
}

/**
 * Whether a chat's upload scope can be trusted for an upload nobody asked for
 * (a long paste becoming a file): its detail is a read this visit started
 * itself, not a copy kept from an earlier visit or a read started on hover
 * before the open, and no visibility change has happened since that read.
 * Until then a long paste stays text.
 */
export function sessionUploadScopeCurrent(
  sessionId: string | null | undefined,
  detail: { session: { id: string; lastSequence: number } | null; ownReadRevision: number },
  events: readonly { type: string; sequence: number }[] | undefined,
): boolean {
  const session = detail.session;
  if (!sessionId || !session || session.id !== sessionId || detail.ownReadRevision === 0) {
    return false;
  }
  return !(events ?? []).some(
    (event) => event.type === "session.visibility.changed" && event.sequence > session.lastSequence,
  );
}

function createAttachmentId(): string {
  const cryptoSource = globalThis.crypto;
  if (typeof cryptoSource?.randomUUID === "function") return cryptoSource.randomUUID();
  fallbackAttachmentId += 1;
  // This id is only a browser-local React key and retry lookup, never durable
  // authority. Keep attachment tracking usable when HTTP withholds randomUUID
  // or Web Crypto is unavailable so the SDK's typed failure reaches the card.
  return `attachment:${Date.now().toString(36)}:${fallbackAttachmentId.toString(36)}`;
}

function secureContextRequiredErrorCode(error: unknown): "secure_context_required" | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "secure_context_required"
    ? error.code
    : undefined;
}

/**
 * Upload-and-track state for files attached to the next message. Owns the
 * full client-side upload layer: a per-file `uploading | ready | failed`
 * status machine driven by the SDK's `client.uploadFile`, object-URL image
 * previews with create/revoke lifecycle, the `image/*` clipboard paste filter,
 * and a `FileResourceRef[]` projection that drops straight into a message's
 * `resources`. Workspace-scoped, so it resolves both client and workspace from
 * the {@link OpenGeniProvider} (or a per-call `{ client, workspaceId }`).
 */
export function useFileAttachments(
  options: UseFileAttachmentsOptions = {},
): UseFileAttachmentsResult {
  const { client, workspaceId } = useEmbeddedFileAttachments(options);
  const formatError = useErrorMessage();
  const t = useOpenGeniText();
  const pasteFilter = options.pasteFilter ?? isImage;
  const [attachments, setAttachments] = useState<FileAttachment[]>([]);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  // Keep the source File per attachment id so a failed upload can be retried
  // in place. Cleared on remove/clear so it never outlives its attachment.
  const sources = useRef<Map<string, File>>(new Map());
  const appShots = useRef<Map<string, AppShotCapture>>(new Map());
  // A pasted text's line count, sent with its upload and stored with the file.
  const pastedTexts = useRef<Map<string, { lines: number }>>(new Map());
  // The scope a pasted text has uploaded to. Its uploads never get less
  // private, even when the host's scope is briefly unknown (a chat whose
  // visibility is still loading) or the paste comes back in a reopened draft.
  const pasteScopes = useRef<Map<string, UploadScope>>(new Map());
  // The person's own pasted text, kept after upload so the composer can put it
  // back in the box. Never used to upload or retry.
  const pastedTextFiles = useRef<Map<string, File>>(new Map());
  // Kept pastes that came back before the chat's audience was confirmed: their
  // upload starts once `pasteUploadsReady` is true.
  const heldPasteUploads = useRef<Map<string, File>>(new Map());
  const pasteUploadsReady = options.pasteUploadsReady ?? true;
  const pasteUploadsReadyRef = useRef(pasteUploadsReady);
  pasteUploadsReadyRef.current = pasteUploadsReady;
  const draftKey = options.draftKey ? `${workspaceId}\u0000${options.draftKey}` : null;
  // Object URLs must be owned synchronously: React may discard an attachment
  // state update when its component unmounts in the same batch that minted the
  // preview. The registry remains available to cleanup even before a render.
  const previewUrls = useRef<Map<string, string>>(new Map());
  const previewRetainers = useRef<Map<string, number>>(new Map());
  const pendingPreviewRevocations = useRef<Set<string>>(new Set());
  const revokePreview = useCallback((id: string) => {
    const previewUrl = previewUrls.current.get(id);
    if (!previewUrl) return;
    if ((previewRetainers.current.get(id) ?? 0) > 0) {
      pendingPreviewRevocations.current.add(id);
      return;
    }
    previewUrls.current.delete(id);
    pendingPreviewRevocations.current.delete(id);
    URL.revokeObjectURL(previewUrl);
  }, []);
  const revokeAllPreviews = useCallback(() => {
    for (const id of previewUrls.current.keys()) revokePreview(id);
  }, [revokePreview]);
  const retainPreview = useCallback(
    (id: string): (() => void) | undefined => {
      if (!previewUrls.current.has(id)) return undefined;
      previewRetainers.current.set(id, (previewRetainers.current.get(id) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const remaining = (previewRetainers.current.get(id) ?? 1) - 1;
        if (remaining > 0) {
          previewRetainers.current.set(id, remaining);
          return;
        }
        previewRetainers.current.delete(id);
        if (pendingPreviewRevocations.current.has(id)) revokePreview(id);
      };
    },
    [revokePreview],
  );
  // Ready-file reconciliation uses functional state updaters, which React may
  // evaluate during a concurrent render that later suspends or is abandoned.
  // Diff only committed attachment sets here so URL revocation cannot run from
  // render-phase code while the previously committed DOM still uses a preview.
  const committedAttachmentIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    const currentIds = new Set(attachments.map((attachment) => attachment.id));
    for (const id of committedAttachmentIds.current) {
      if (!currentIds.has(id)) revokePreview(id);
    }
    committedAttachmentIds.current = currentIds;
  }, [attachments, revokePreview]);
  // Upload promises are not cancellable at this layer. Fence their settlements
  // when the hook changes client/workspace or unmounts so an old tenant/session
  // cannot mutate the next attachment queue (or an already-unmounted component).
  const scopeGeneration = useRef(0);
  const previousScope = useRef({ client, workspaceId });

  useEffect(() => {
    const previous = previousScope.current;
    if (previous.client === client && previous.workspaceId === workspaceId) return;
    previousScope.current = { client, workspaceId };
    scopeGeneration.current += 1;
    sources.current.clear();
    appShots.current.clear();
    pastedTexts.current.clear();
    pasteScopes.current.clear();
    pastedTextFiles.current.clear();
    heldPasteUploads.current.clear();
    revokeAllPreviews();
    setAttachments([]);
  }, [client, revokeAllPreviews, workspaceId]);

  // A pasted text not yet uploaded is not in the saved draft: when its draft
  // closes or changes, keep it for that draft (it comes back below), and take
  // it out of this one. A layout cleanup, so it runs before a host's own
  // layout effect clears the list on the same change.
  useLayoutEffect(() => {
    if (!draftKey) return;
    const openedWith = pastesToken(true);
    // These maps live as long as the hook; only their entries change.
    const sourceFiles = sources.current;
    const pasteLines = pastedTexts.current;
    const scopes = pasteScopes.current;
    const pasteFiles = pastedTextFiles.current;
    const held = heldPasteUploads.current;
    return () => {
      const left = attachmentsRef.current.flatMap((attachment) => {
        const file = pasteFiles.get(attachment.id);
        return attachment.pastedText && attachment.status !== "ready" && file
          ? [
              {
                id: attachment.id,
                file,
                lines: attachment.pastedText.lines,
                scope: scopes.get(attachment.id),
              },
            ]
          : [];
      });
      keepPastes(
        client,
        draftKey,
        openedWith,
        left.map(({ file, lines, scope }) => ({ file, lines, scope })),
      );
      if (left.length === 0) return;
      const gone = new Set(left.map(({ id }) => id));
      for (const id of gone) {
        sourceFiles.delete(id);
        pasteLines.delete(id);
        scopes.delete(id);
        pasteFiles.delete(id);
        held.delete(id);
      }
      setAttachments((current) => current.filter((attachment) => !gone.has(attachment.id)));
    };
  }, [client, draftKey]);

  useEffect(
    () => () => {
      scopeGeneration.current += 1;
      sources.current.clear();
      pastedTextFiles.current.clear();
      heldPasteUploads.current.clear();
      revokeAllPreviews();
    },
    [revokeAllPreviews],
  );
  // A sent or removed chip's pasted text goes with it.
  useEffect(() => {
    const live = new Set(attachments.map((attachment) => attachment.id));
    for (const id of pastedTextFiles.current.keys()) {
      if (!live.has(id)) pastedTextFiles.current.delete(id);
    }
  }, [attachments]);

  // Run (or re-run) the upload for one already-tracked attachment id. Sets it
  // back to `uploading`, then resolves to `ready` (with the asset) or `failed`
  // (with the error message).
  const startUpload = useCallback(
    (id: string, file: File) => {
      const generation = scopeGeneration.current;
      const pasted = pastedTexts.current.has(id);
      const scope = pasted
        ? morePrivate(pasteScopes.current.get(id), options.scope)
        : options.scope;
      if (pasted) pasteScopes.current.set(id, scope);
      void client
        .uploadFile(workspaceId, {
          filename: file.name || "file",
          contentType: file.type || "application/octet-stream",
          data: file,
          ...(scope ? { scope } : {}),
          ...(appShots.current.has(id) ? { appShot: appShots.current.get(id) } : {}),
          ...(pastedTexts.current.has(id) ? { pastedText: pastedTexts.current.get(id) } : {}),
        })
        .then((asset) => {
          if (scopeGeneration.current !== generation) return;
          // Retry bytes are useful only until durable finalization succeeds.
          // Drop the source File immediately; restored/ready attachments must
          // never retain browser-local byte authority.
          sources.current.delete(id);
          appShots.current.delete(id);
          pastedTexts.current.delete(id);
          pasteScopes.current.delete(id);
          setAttachments((current) =>
            current.map((attachment) =>
              attachment.id === id
                ? {
                    ...attachment,
                    status: "ready",
                    file: asset,
                    name: asset.filename,
                    contentType: asset.contentType,
                    sizeBytes: asset.sizeBytes,
                    ...((asset.pastedText ?? attachment.pastedText)
                      ? { pastedText: asset.pastedText ?? attachment.pastedText }
                      : {}),
                    errorCode: undefined,
                    error: undefined,
                    errorCause: undefined,
                  }
                : attachment,
            ),
          );
        })
        .catch((error: unknown) => {
          if (scopeGeneration.current !== generation) return;
          setAttachments((current) =>
            current.map((attachment) =>
              attachment.id === id
                ? {
                    ...attachment,
                    status: "failed",
                    errorCode: secureContextRequiredErrorCode(error),
                    error: formatError(error),
                    errorCause: error,
                  }
                : attachment,
            ),
          );
        });
    },
    [client, workspaceId, options.scope, formatError],
  );

  // Kept pastes whose chat audience can't be confirmed: failed, never
  // uploaded, and not retryable here (no source), so a host shows them as
  // failed and the composer puts their text back in the box.
  const failPasteUploads = useCallback(
    (ids: readonly string[]) => {
      if (ids.length === 0) return;
      const failed = new Set(ids);
      for (const id of failed) sources.current.delete(id);
      setAttachments((current) =>
        current.map((attachment) =>
          failed.has(attachment.id)
            ? {
                ...attachment,
                status: "failed",
                errorCode: "audience_unconfirmed",
                error: t("composerMessages.uploadFailed"),
              }
            : attachment,
        ),
      );
    },
    [t],
  );

  const addFilesIn = useCallback(
    (
      files: Iterable<File>,
      addOptions: { pastedText?: { lines: number } } | undefined,
      kept: { scope: UploadScope } | undefined,
    ) => {
      for (const file of files) {
        const id = createAttachmentId();
        if (file.size === 0) {
          setAttachments((current) => [
            ...current,
            {
              id,
              name: file.name || "file",
              contentType: file.type || "application/octet-stream",
              sizeBytes: 0,
              status: "failed",
              errorCode: "empty_file",
              error: t("composerMessages.emptyFile"),
            },
          ]);
          continue;
        }
        sources.current.set(id, file);
        if (addOptions?.pastedText) {
          pastedTexts.current.set(id, addOptions.pastedText);
          pastedTextFiles.current.set(id, file);
          if (kept?.scope) pasteScopes.current.set(id, kept.scope);
        }
        const previewUrl = isImage(file) ? URL.createObjectURL(file) : undefined;
        if (previewUrl) previewUrls.current.set(id, previewUrl);
        setAttachments((current) => [
          ...current,
          {
            id,
            name: file.name || "image",
            contentType: file.type || "application/octet-stream",
            sizeBytes: file.size,
            status: "uploading",
            ...(previewUrl ? { previewUrl } : {}),
            ...(addOptions?.pastedText ? { pastedText: addOptions.pastedText } : {}),
          },
        ]);
        if (!kept || pasteUploadsReadyRef.current === true) startUpload(id, file);
        else if (pasteUploadsReadyRef.current === false) heldPasteUploads.current.set(id, file);
        else failPasteUploads([id]);
      }
    },
    [failPasteUploads, startUpload, t],
  );
  const addFiles = useCallback(
    (files: Iterable<File>, addOptions?: { pastedText?: { lines: number } }) =>
      addFilesIn(files, addOptions, undefined),
    [addFilesIn],
  );

  // The draft opens again: its pastes left uploading come back as chips. After
  // layout effects, so a host clearing the list on this change keeps them. A
  // paste that was uploading privately stays private, and none uploads again
  // before the host has confirmed who can see the reopened chat.
  const addFilesRef = useRef(addFilesIn);
  addFilesRef.current = addFilesIn;
  useEffect(() => {
    if (!draftKey) return;
    for (const { file, lines, scope } of takePastes(client, draftKey)) {
      addFilesRef.current([file], { pastedText: { lines } }, { scope });
    }
  }, [client, draftKey]);
  // Confirmed: the waiting pastes upload, to the more private of their earlier
  // and the confirmed scope (`startUpload`). Unconfirmable: they fail without
  // uploading, so their text goes back in the box.
  useEffect(() => {
    if (pasteUploadsReady === false) return;
    const waiting = [...heldPasteUploads.current];
    heldPasteUploads.current.clear();
    if (pasteUploadsReady === "unavailable") {
      failPasteUploads(waiting.map(([id]) => id));
      return;
    }
    for (const [id, file] of waiting) {
      if (sources.current.has(id)) startUpload(id, file);
    }
  }, [failPasteUploads, pasteUploadsReady, startUpload]);

  const addAppShot = useCallback(
    (image: File, appShot: AppShotCapture) => {
      const id = createAttachmentId();
      sources.current.set(id, image);
      appShots.current.set(id, appShot);
      const previewUrl = URL.createObjectURL(image);
      previewUrls.current.set(id, previewUrl);
      setAttachments((current) => [
        ...current,
        {
          id,
          name: image.name || `${appShot.app}.png`,
          contentType: image.type || "image/png",
          sizeBytes: image.size,
          status: "uploading",
          previewUrl,
          appShot,
        },
      ]);
      startUpload(id, image);
    },
    [startUpload],
  );

  const retry = useCallback(
    (id: string) => {
      const file = sources.current.get(id);
      if (!file) {
        return;
      }
      setAttachments((current) =>
        current.map((attachment) =>
          attachment.id === id
            ? {
                ...attachment,
                status: "uploading",
                errorCode: undefined,
                error: undefined,
                errorCause: undefined,
              }
            : attachment,
        ),
      );
      startUpload(id, file);
    },
    [startUpload],
  );

  const addFromPaste = useCallback(
    (event: { clipboardData: DataTransfer | null }) => {
      const clipboardFiles = event.clipboardData?.files;
      if (!clipboardFiles) {
        return;
      }
      const files = [...clipboardFiles].filter(pasteFilter);
      if (files.length > 0) {
        addFiles(files);
      }
    },
    [addFiles, pasteFilter],
  );

  const restoreReadyFiles = useCallback(
    (files: Iterable<FileAsset>) => {
      const incoming = new Map<string, FileAsset>();
      for (const file of files) {
        if (file.status === "ready" && file.workspaceId === workspaceId) {
          incoming.set(file.id, file);
        }
      }
      setAttachments((current) => {
        const unresolved = current.filter((attachment) => attachment.status !== "ready");
        const existingReady = new Map(
          current.flatMap((attachment) =>
            attachment.status === "ready" && attachment.file
              ? ([[attachment.file.id, attachment]] as const)
              : [],
          ),
        );
        const restored = [...incoming.values()].map((file): FileAttachment => {
          const existing = existingReady.get(file.id);
          return existing
            ? {
                ...existing,
                name: file.filename,
                contentType: file.contentType,
                sizeBytes: file.sizeBytes,
                status: "ready",
                file,
                appShot: file.appShot ?? existing.appShot,
                pastedText: file.pastedText ?? existing.pastedText,
                errorCode: undefined,
                error: undefined,
                errorCause: undefined,
              }
            : {
                id: `restored:${file.id}`,
                name: file.filename,
                contentType: file.contentType,
                sizeBytes: file.sizeBytes,
                status: "ready",
                file,
                restored: true,
                ...(file.appShot ? { appShot: file.appShot } : {}),
                ...(file.pastedText ? { pastedText: file.pastedText } : {}),
                // No source File and no object URL: server metadata is the
                // only authority restored across page/device boundaries.
              };
        });
        // A server restoration is authoritative for finalized assets, but an
        // upload that has not finalized still belongs to the local actor. Keep
        // those unresolved entries while replacing the ready set exactly.
        return [...unresolved, ...restored];
      });
    },
    [workspaceId],
  );

  const loadPreview = useCallback(
    async (
      id: string,
      signal?: AbortSignal,
      linkOptions?: { refresh: boolean },
    ): Promise<string | undefined> => {
      const generation = scopeGeneration.current;
      const attachment = attachmentsRef.current.find((candidate) => candidate.id === id);
      if (
        !attachment ||
        attachment.status !== "ready" ||
        !attachment.file ||
        !attachment.contentType.startsWith("image/") ||
        typeof client.createFileDownloadUrl !== "function" ||
        signal?.aborted
      ) {
        return undefined;
      }
      const fileId = attachment.file.id;
      // One shared, cached read for every surface showing this file; an abort
      // only discards this caller's result.
      const url = await readStoredFilePreviewUrl({ client, workspaceId }, fileId, linkOptions);
      if (scopeGeneration.current !== generation || signal?.aborted) return undefined;
      const current = attachmentsRef.current.find((candidate) => candidate.id === id);
      if (current?.status !== "ready" || current.file?.id !== fileId) return undefined;
      return url;
    },
    [client, workspaceId],
  );

  const loadFileContentType = useCallback(
    async (fileId: string, signal?: AbortSignal): Promise<string | undefined> => {
      const getFile = client.getFile;
      if (typeof getFile !== "function") return undefined;
      const file = await getFile.call(client, workspaceId, fileId, { signal });
      return file.contentType;
    },
    [client, workspaceId],
  );

  const remove = useCallback(
    (id: string) => {
      sources.current.delete(id);
      appShots.current.delete(id);
      pastedTexts.current.delete(id);
      pasteScopes.current.delete(id);
      pastedTextFiles.current.delete(id);
      heldPasteUploads.current.delete(id);
      revokePreview(id);
      setAttachments((current) => current.filter((attachment) => attachment.id !== id));
    },
    [revokePreview],
  );

  const removeReadyFiles = useCallback((fileIds: Iterable<string>) => {
    const accepted = new Set(fileIds);
    if (accepted.size === 0) return;
    setAttachments((current) =>
      current.filter((attachment) => {
        return !(
          attachment.status === "ready" &&
          attachment.file !== undefined &&
          accepted.has(attachment.file.id)
        );
      }),
    );
  }, []);

  const clear = useCallback(() => {
    sources.current.clear();
    appShots.current.clear();
    pastedTexts.current.clear();
    pasteScopes.current.clear();
    pastedTextFiles.current.clear();
    heldPasteUploads.current.clear();
    revokeAllPreviews();
    setAttachments([]);
  }, [revokeAllPreviews]);

  const pastedTextFile = useCallback((id: string) => pastedTextFiles.current.get(id), []);

  return {
    attachments,
    readyResources: attachments.flatMap((attachment): FileResourceRef[] =>
      attachment.status === "ready" && attachment.file
        ? [{ kind: "file", fileId: attachment.file.id }]
        : [],
    ),
    uploading: attachments.some((attachment) => attachment.status === "uploading"),
    hasUnresolved: attachments.some((attachment) => attachment.status !== "ready"),
    addFiles,
    addAppShot,
    addFromPaste,
    restoreReadyFiles,
    ...(typeof client.createFileDownloadUrl === "function" ? { loadPreview } : {}),
    ...(typeof client.getFile === "function" ? { loadFileContentType } : {}),
    retry,
    retainPreview,
    remove,
    removeReadyFiles,
    clear,
    pastedTextFile,
  };
}
