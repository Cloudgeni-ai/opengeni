import type { EffectiveSessionControl } from "@opengeni/sdk";
import { FileIcon, XIcon } from "lucide-react";
import { useMemo, useRef } from "react";
import type { ChatComposerMessages } from "../../composer-messages";
import type { ComposerState } from "../../hooks/use-composer/types";
import { restoredImageKey } from "../../lib/image-markers";
import { useOpenGeniText } from "../../messages/runtime";
import { readStoredFilePreviewUrl, useStoredFiles } from "../../stored-file-preview";
import { AttachmentChips, ImageTagLabel, storedFileAttachment } from "../attachment-chips";
import { useComposerController } from "./context";
import type { ComposerControlLinks } from "./types";

export function RestoredResources() {
  const controller = useComposerController();
  const resources = controller.restoredResources;
  const onRemove = controller.removeRestoredResource;
  const fileSource = controller.fileSource;
  // A file still tracked as this composer's own upload already shows there.
  const uploadedFileIds = new Set(
    controller.attachments?.attachments.flatMap((attachment) =>
      attachment.file ? [attachment.file.id] : [],
    ) ?? [],
  );
  const restoredFiles = resources.flatMap((resource, index) =>
    resource.kind === "file" && !uploadedFileIds.has(resource.fileId)
      ? [{ fileId: resource.fileId, index }]
      : [],
  );
  const stored = useStoredFiles(
    fileSource,
    restoredFiles.map((file) => file.fileId),
  );
  const fileIdByIdRef = useRef(new Map<string, string>());
  const previewClient = fileSource?.client;
  const previewWorkspaceId = fileSource?.workspaceId;
  const previewSessionId = fileSource?.sessionId;
  // Stable across renders: the chips abort an open preview when it changes.
  const loadPreview = useMemo(
    () =>
      previewClient &&
      previewWorkspaceId !== undefined &&
      typeof previewClient.createFileDownloadUrl === "function"
        ? async (id: string, _signal?: AbortSignal, options?: { refresh: boolean }) => {
            const fileId = fileIdByIdRef.current.get(id);
            return fileId
              ? await readStoredFilePreviewUrl(
                  {
                    client: previewClient,
                    workspaceId: previewWorkspaceId,
                    sessionId: previewSessionId,
                  },
                  fileId,
                  options,
                )
              : undefined;
          }
        : undefined,
    [previewClient, previewSessionId, previewWorkspaceId],
  );
  if (resources.length === 0 || !onRemove) return null;
  // Restored files show exactly like files attached here: a stored image
  // loads its picture from the server on every device and after a reload.
  const fileEntries = stored.ready
    ? restoredFiles.flatMap(({ fileId, index }) => {
        const file = stored.files.get(fileId);
        return file
          ? [
              {
                index,
                attachment: storedFileAttachment(`restored-resource:${index}:${file.id}`, file),
              },
            ]
          : [];
      })
    : [];
  const shownFileIds = new Set(fileEntries.map((entry) => entry.attachment.file.id));
  const otherEntries = resources.flatMap((resource, index) =>
    resource.kind !== "file" ||
    (stored.ready && !uploadedFileIds.has(resource.fileId) && !shownFileIds.has(resource.fileId))
      ? [{ resource, index }]
      : [],
  );
  const indexById = new Map(fileEntries.map((entry) => [entry.attachment.id, entry.index]));
  fileIdByIdRef.current = new Map(
    fileEntries.map((entry) => [entry.attachment.id, entry.attachment.file.id]),
  );
  // Image tags number restored images by file; these chips are keyed by attachment.
  const imageNumbers = controller.imageNumbers;
  const restoredImageNumbers = imageNumbers
    ? new Map(
        fileEntries.flatMap((entry) => {
          const number = imageNumbers.get(restoredImageKey(entry.attachment.file.id));
          return number === undefined ? [] : [[entry.attachment.id, number] as const];
        }),
      )
    : undefined;
  return (
    <>
      {fileEntries.length > 0 ? (
        <AttachmentChips
          className={ATTACHMENT_CHIPS_PADDING}
          attachments={fileEntries.map((entry) => entry.attachment)}
          messages={controller.messages}
          disabled={controller.disabled}
          onRemove={(id) => {
            const index = indexById.get(id);
            if (index !== undefined) onRemove(index);
          }}
          onLoadPreview={loadPreview}
          imageNumbers={restoredImageNumbers}
        />
      ) : null}
      {otherEntries.length > 0 ? (
        <RestoredResourceChips
          entries={otherEntries}
          messages={controller.messages}
          onRemove={onRemove}
          imageNumbers={controller.imageNumbers}
        />
      ) : null}
    </>
  );
}

const ATTACHMENT_CHIPS_PADDING = "px-3 pt-2 pb-0.5";

export function Attachments() {
  const controller = useComposerController();
  if (!controller.attachments || controller.attachments.attachments.length === 0) return null;
  return (
    <AttachmentChips
      className={ATTACHMENT_CHIPS_PADDING}
      attachments={controller.attachments.attachments}
      messages={controller.messages}
      disabled={controller.disabled}
      onRemove={controller.attachments.remove}
      onRetry={controller.attachments.retry}
      editPastedText={(id) =>
        controller.attachments?.pastedTextFile?.(id)
          ? () => void controller.editPastedText(id)
          : undefined
      }
      onRetainPreview={controller.attachments.retainPreview}
      onLoadPreview={controller.attachments.loadPreview}
      imageNumbers={controller.imageNumbers}
    />
  );
}

export type OwnedInputProps =
  | "value"
  | "defaultValue"
  | "onChange"
  | "onKeyDown"
  | "onPaste"
  | "disabled"
  | "aria-autocomplete"
  | "aria-controls"
  | "aria-activedescendant"
  | "aria-keyshortcuts";

export function blockerHref(
  blocker: EffectiveSessionControl["blockers"][number],
  links: ComposerControlLinks | undefined,
): string | undefined {
  if (blocker.kind === "workspace") return links?.workspaceHref;
  return blocker.sessionId ? links?.sessionHref?.(blocker.sessionId) : undefined;
}

function RestoredResourceChips({
  entries,
  messages,
  onRemove,
  imageNumbers,
}: {
  entries: Array<{ resource: ComposerState["restoredResources"][number]; index: number }>;
  messages: ChatComposerMessages;
  onRemove: (index: number) => void;
  /** With image tags on, the number each restored image's tag carries. */
  imageNumbers?: ReadonlyMap<string, number> | undefined;
}) {
  const t = useOpenGeniText();
  return (
    <div
      className="flex flex-wrap gap-1.5 border-b border-og-border px-3 py-2"
      aria-label={messages.restoredResourcesLabel}
    >
      {entries.map(({ resource, index }) => (
        <span
          key={`${resource.kind}-${resource.kind === "file" ? resource.fileId : resource.uri}`}
          className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-og-md border border-og-border bg-og-surface-2 px-2 py-1 text-og-xs text-og-fg-muted"
        >
          <FileIcon className="size-3 shrink-0" />
          {resource.kind === "file" && imageNumbers?.has(restoredImageKey(resource.fileId)) ? (
            <ImageTagLabel>
              {t("composer.imageTag", {
                number: imageNumbers.get(restoredImageKey(resource.fileId))!,
              })}
            </ImageTagLabel>
          ) : null}
          <span className="truncate">
            {resource.kind === "file" ? messages.restoredFile(resource.fileId) : resource.uri}
          </span>
          <button
            type="button"
            className="shrink-0 hover:text-og-fg"
            onClick={() => onRemove(index)}
            aria-label={messages.removeRestoredResource(index)}
          >
            <XIcon className="size-3" />
          </button>
        </span>
      ))}
    </div>
  );
}

/** How long after it shows the confirmation ignores its Stop, so a double-pressed Stop can't confirm itself. */
export const STOP_CONFIRM_ARM_MS = 350;
