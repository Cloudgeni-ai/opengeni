/**
 * A meeting's images on the phone: one line per image at its moment (its
 * time, what it shows and the picture), opening full screen. Photos taken on
 * this phone show at once, marked as uploading until the meeting has them,
 * or as failed, to try again or remove, when the server refuses them.
 */
import type { RecordingImage } from "@opengeni/contracts";
import { useOpenGeniText } from "@opengeni/react/messages";
import { formatClock, meetingImageCaption } from "@opengeni/react/recordings";
import { useCallback } from "react";
import { Alert, Image, Pressable, Text, View } from "react-native";
import { Button, fontStyle, Icon, useNativeTimelineTheme, withAlpha } from "../timeline";
import type { NativeViewerImage } from "../timeline/image-viewer";
import { useKeptPicture } from "../timeline/picture-store";
import type { PendingMeetingPhoto } from "./meeting-photo-queue";

/** An image of the meeting, or a photo from this phone on its way to it. */
export type MeetingViewImage =
  | { kind: "image"; image: RecordingImage; positionMilliseconds: number }
  | { kind: "photo"; photo: PendingMeetingPhoto; positionMilliseconds: number };

/** The meeting's images and this phone's waiting photos for it, in recorded order. */
export function meetingViewImages(
  images: readonly RecordingImage[],
  photos: readonly PendingMeetingPhoto[],
  recordingId: string,
): MeetingViewImage[] {
  const added = new Set(images.map((image) => image.id));
  return [
    ...images.map((image) => ({
      kind: "image" as const,
      image,
      positionMilliseconds: image.positionMilliseconds,
    })),
    ...photos
      .filter((photo) => photo.recordingId === recordingId && !added.has(photo.imageId))
      .map((photo) => ({
        kind: "photo" as const,
        photo,
        positionMilliseconds: photo.positionMilliseconds,
      })),
  ].sort((a, b) => a.positionMilliseconds - b.positionMilliseconds);
}

/** A photo keeps its id when the meeting gets it. */
const imageIdOf = (entry: MeetingViewImage): string =>
  entry.kind === "image" ? entry.image.id : entry.photo.imageId;

/** An image's link is asked for again when it has less than this left. */
const LINK_MARGIN_MS = 60_000;

/**
 * What the full-screen viewer pages through: every image of the meeting.
 * `readImages` reads the meeting's images again, for a link that ran out.
 */
export function meetingViewerImages(
  entries: readonly MeetingViewImage[],
  options: {
    label: (entry: MeetingViewImage) => string;
    pictureId: (imageId: string) => string;
    readImages: () => Promise<readonly RecordingImage[]>;
  },
): (NativeViewerImage & { id: string })[] {
  return entries.map((entry) => ({
    url: (entry.kind === "image" ? entry.image.url : entry.photo.uri) ?? "",
    alt: options.label(entry),
    id: options.pictureId(imageIdOf(entry)),
    link: async ({ refresh }) => {
      if (entry.kind === "photo") return entry.photo.uri;
      const { id, url, urlExpiresAt } = entry.image;
      const left = urlExpiresAt ? Date.parse(urlExpiresAt) - Date.now() : Infinity;
      if (url && !refresh && left > LINK_MARGIN_MS) return url;
      const fresh = (await options.readImages()).find((image) => image.id === id)?.url;
      if (!fresh) throw new Error("This image is no longer in the meeting.");
      return fresh;
    },
  }));
}

export function useMeetingImageLabel(): (entry: MeetingViewImage) => string {
  const msg = useOpenGeniText();
  return useCallback(
    (entry) => {
      const time = formatClock(entry.positionMilliseconds);
      const caption = entry.kind === "image" ? meetingImageCaption(entry.image.context) : null;
      return caption
        ? msg("meetings.images.imageAtTimeOfCaption", { time, caption })
        : entry.kind === "photo" || entry.image.source === "camera"
          ? msg("native.meetings.photos.photoAtTime", { time })
          : msg("meetings.images.imageAtTime", { time });
    },
    [msg],
  );
}

/** Pictures are at most this wide on the phone, and never taller than this. */
const MAX_WIDTH = 280;
const MAX_HEIGHT = 220;

export function MeetingImageRow({
  entry,
  pictureId,
  label,
  heading = formatClock(entry.positionMilliseconds),
  onOpen,
  onRetry,
  onRemove,
}: {
  entry: MeetingViewImage;
  /** What its picture is kept under on the phone. */
  pictureId: string;
  label: string;
  /** Above the picture; its time in the meeting by default. */
  heading?: string;
  onOpen: (() => void) | null;
  /** Send a failed photo again; without it that isn't offered. */
  onRetry?: ((imageId: string) => void) | undefined;
  /** Delete a failed photo from the phone; without it that isn't offered. */
  onRemove?: ((imageId: string) => void) | undefined;
}) {
  const msg = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const failed = entry.kind === "photo" && entry.photo.failed ? entry.photo : null;
  const uploading = entry.kind === "photo" && !failed;
  const { url, onError } = useKeptPicture(
    pictureId,
    (entry.kind === "image" ? entry.image.url : entry.photo.uri) ?? undefined,
  );
  const width = (entry.kind === "image" ? entry.image.width : entry.photo.width) ?? 4;
  const height = (entry.kind === "image" ? entry.image.height : entry.photo.height) ?? 3;
  const scale = Math.min(MAX_WIDTH / width, MAX_HEIGHT / height);
  const caption = entry.kind === "image" ? meetingImageCaption(entry.image.context) : null;
  const askToRemove = (imageId: string, remove: (imageId: string) => void) =>
    Alert.alert(
      msg("native.meetings.photos.removeThisPhoto"),
      msg("native.meetings.photos.itIsOnlyOnThisPhone"),
      [
        { text: msg("meetings.recorderPanel.cancel"), style: "cancel" },
        {
          text: msg("native.presentation.remove"),
          style: "destructive",
          onPress: () => remove(imageId),
        },
      ],
    );
  return (
    <View style={{ marginVertical: 10, gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name={entry.kind === "photo" ? "camera" : "image"} size={14} color={c["fg-subtle"]} />
        <Text
          style={{
            ...fontStyle(theme, 500),
            fontSize: 13,
            color: c["fg-muted"],
            fontVariant: ["tabular-nums"],
          }}
        >
          {heading}
        </Text>
        {caption ? (
          <Text
            numberOfLines={1}
            style={{ ...fontStyle(theme), fontSize: 13, color: c["fg-muted"], flexShrink: 1 }}
          >
            {caption}
          </Text>
        ) : null}
      </View>
      <Pressable
        accessibilityRole={onOpen ? "imagebutton" : "image"}
        accessibilityLabel={failed ? `${label}. ${msg("native.presentation.uploadFailed")}` : label}
        accessibilityState={{ busy: uploading }}
        disabled={!onOpen}
        onPress={onOpen ?? undefined}
        style={({ pressed }) => ({
          alignSelf: "flex-start",
          width: Math.round(width * scale),
          height: Math.round(height * scale),
          borderRadius: theme.radius.md,
          borderWidth: 1,
          borderColor: c.border,
          overflow: "hidden",
          backgroundColor: c["surface-2"],
          opacity: pressed ? 0.85 : 1,
        })}
      >
        {url ? (
          <Image
            source={{ uri: url }}
            resizeMode="cover"
            onError={onError}
            style={{ width: "100%", height: "100%", opacity: uploading ? 0.6 : 1 }}
          />
        ) : null}
        {uploading || failed ? (
          <View
            style={{
              position: "absolute",
              left: 8,
              bottom: 8,
              paddingHorizontal: 8,
              paddingVertical: 3,
              borderRadius: 999,
              backgroundColor: withAlpha(c.bg, 0.85),
            }}
          >
            <Text
              style={{ ...fontStyle(theme, 500), fontSize: 12, color: failed ? c.danger : c.fg }}
            >
              {msg(
                failed ? "native.presentation.uploadFailed" : "native.meetings.photos.uploading",
              )}
            </Text>
          </View>
        ) : null}
      </Pressable>
      {failed && (onRetry || onRemove) ? (
        <View style={{ flexDirection: "row", gap: 8 }}>
          {onRetry && !failed.unreadable ? (
            <Button
              label={msg("native.timeline.messages.retry")}
              accessibilityLabel={`${msg("native.timeline.messages.retry")}: ${label}`}
              onPress={() => onRetry(failed.imageId)}
            />
          ) : null}
          {onRemove ? (
            <Button
              label={msg("native.presentation.remove")}
              accessibilityLabel={`${msg("native.presentation.remove")}: ${label}`}
              variant="ghost"
              onPress={() => askToRemove(failed.imageId, onRemove)}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
