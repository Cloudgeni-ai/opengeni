import type { StoredFileSource } from "@opengeni/react/session";
import type { ResourceRef } from "@opengeni/sdk";
import { ScrollView, Text, View } from "react-native";
import type { NativeFileAttachmentsResult } from "../attachments";
import type { OpenGeniNativeLabels, OpenGeniNativeTheme } from "../presentation";
import { StoredFileImage, useNativeComposerAttachments } from "../stored-file-image";
import { ActionButton, formatBytes } from "./action-button";
import { styles } from "./styles";
import { NO_RESTORED_RESOURCES } from "./types";

export function OpenGeniNativeAttachmentStrip({
  attachments,
  labels,
  onRemoveRestoredResource,
  restoredResources = NO_RESTORED_RESOURCES,
  fileSource,
  theme,
}: {
  attachments: NativeFileAttachmentsResult;
  labels: OpenGeniNativeLabels;
  onRemoveRestoredResource?: ((index: number) => void) | undefined;
  restoredResources?: readonly unknown[] | undefined;
  /** Where stored files are read from; defaults to the attachments' own chat. */
  fileSource?: StoredFileSource | undefined;
  theme: OpenGeniNativeTheme;
}) {
  const error = attachments.error;
  const source = fileSource ?? attachments.fileSource;
  // Restored files show as the files they are (images as pictures); other
  // restored references keep a plain chip.
  const restoredFiles = restoredResources.filter(isRestoredFileResource);
  const items = useNativeComposerAttachments(source, attachments.attachments, restoredFiles);
  const restoredFileIndexes = restoredResources.flatMap((resource, index) =>
    isRestoredFileResource(resource) ? [index] : [],
  );
  const otherRestored = restoredResources.flatMap((resource, index) =>
    isRestoredFileResource(resource) ? [] : [index],
  );
  if (items.length === 0 && otherRestored.length === 0 && !error) return null;

  return (
    <ScrollView
      contentContainerStyle={styles.attachmentStrip}
      horizontal
      keyboardShouldPersistTaps="handled"
      showsHorizontalScrollIndicator={false}
    >
      {error ? (
        <View
          style={[
            styles.attachmentChip,
            { backgroundColor: theme.colors.dangerSurface, borderColor: theme.colors.danger },
          ]}
        >
          <Text style={[styles.attachmentName, { color: theme.colors.danger }]}>
            {labels.attachmentError}
          </Text>
          <ActionButton
            label={labels.dismiss}
            onPress={() => attachments.clearError()}
            theme={theme}
            variant="quiet"
          />
        </View>
      ) : null}
      {items.map((attachment) => {
        const restoredIndex =
          attachment.restoredIndex === undefined
            ? undefined
            : restoredFileIndexes[attachment.restoredIndex];
        return (
          <View
            key={attachment.id}
            style={[
              styles.attachmentChip,
              { backgroundColor: theme.colors.elevated, borderColor: theme.colors.border },
            ]}
          >
            {attachment.kind === "image" && (attachment.previewUri || attachment.file) ? (
              <StoredFileImage
                source={source}
                file={attachment.file}
                localUri={attachment.previewUri}
                style={[styles.attachmentThumbnail, { borderColor: theme.colors.border }]}
                fallback={
                  <View
                    style={[
                      styles.attachmentThumbnail,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.background,
                      },
                    ]}
                  />
                }
              />
            ) : null}
            <Text numberOfLines={1} style={[styles.attachmentName, { color: theme.colors.text }]}>
              {attachment.name}
            </Text>
            <Text
              style={[
                styles.helpText,
                {
                  color:
                    attachment.status === "failed" ? theme.colors.danger : theme.colors.mutedText,
                },
              ]}
            >
              {attachment.status === "preparing"
                ? labels.preparingAttachment
                : attachment.status === "uploading"
                  ? attachment.progress === undefined
                    ? labels.uploading
                    : `${labels.uploading} ${Math.round(attachment.progress * 100)}%`
                  : attachment.status === "failed"
                    ? labels.uploadFailed
                    : formatBytes(attachment.sizeBytes)}
            </Text>
            <View style={styles.buttonRow}>
              {attachment.status === "failed" ? (
                <ActionButton
                  label={labels.retryUpload}
                  onPress={() => void attachments.retry(attachment.id)}
                  theme={theme}
                  variant="quiet"
                />
              ) : null}
              <ActionButton
                label={labels.removeAttachment}
                onPress={() =>
                  restoredIndex === undefined
                    ? attachments.remove(attachment.id)
                    : onRemoveRestoredResource?.(restoredIndex)
                }
                theme={theme}
                variant="quiet"
                disabled={restoredIndex !== undefined && !onRemoveRestoredResource}
              />
            </View>
          </View>
        );
      })}
      {otherRestored.map((index) => (
        <View
          // oxlint-disable-next-line react/no-array-index-key -- restored refs are opaque and positional
          key={`restored-${index}`}
          style={[
            styles.attachmentChip,
            { backgroundColor: theme.colors.elevated, borderColor: theme.colors.border },
          ]}
        >
          <Text style={[styles.attachmentName, { color: theme.colors.text }]}>
            {labels.restoredAttachment}
          </Text>
          <ActionButton
            label={labels.removeAttachment}
            onPress={() => onRemoveRestoredResource?.(index)}
            theme={theme}
            variant="quiet"
            disabled={!onRemoveRestoredResource}
          />
        </View>
      ))}
    </ScrollView>
  );
}

function isRestoredFileResource(
  resource: unknown,
): resource is Extract<ResourceRef, { kind: "file" }> {
  return (
    typeof resource === "object" &&
    resource !== null &&
    (resource as { kind?: unknown }).kind === "file" &&
    typeof (resource as { fileId?: unknown }).fileId === "string"
  );
}
